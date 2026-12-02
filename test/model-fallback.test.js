import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "../src/server.js";
import { chatWithFailover } from "../src/relay.js";
import {
  cooldowns, isCooling, isModelAllowance, isModelCooling, markModelCooldown, modelCooldownMs, modelCooldowns
} from "../src/failover.js";
import { fallbackCandidates, fitFallbackBody, wantsImage } from "../src/model-fallback.js";
import { readSettings, writeSetting } from "../src/settings.js";

/**
 * Model-level failover, after magpie's routing groups: when a model's own
 * work allowance is used up and the vendor says to switch to its other
 * models, the request goes on to another model of the same provider that the
 * user added — once no other account can take the model it asked for.
 */

// The data plane reads settings.json (the switch) and the key file from the
// data directory; keep both off the real profile, as server.test.js does.
const DATA_DIR = fsSync.mkdtempSync(path.join(os.tmpdir(), "lane-model-fallback-"));
process.env.LANE_DATA_DIR = DATA_DIR;

// WorkBuddy's own refusal of a model whose allowance is spent: a 429 that
// names when it returns (an hour from now, in UTC+8 wall time) and tells the
// user to switch models.
const RESET_AT = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
const REFUSAL = `usage exceeds frequency limit, but don't worry, your usage will reset at ${RESET_AT} UTC+8, `
  + "alternatively, you can switch to the other models to continue using it.";

const DEEPSEEK = {
  id: "deepseek-v4.1-flash", bareId: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash",
  owned_by: "workbuddy", provider: "workbuddy", ownerAccountId: "a1", sharedWith: [],
  image: true, context: 1000000, output: 128000, rate: 0, efforts: ["none", "low", "high", "max"]
};
const GLM = {
  id: "glm-5.4", bareId: "glm-5.4", name: "GLM-5.4",
  owned_by: "workbuddy", provider: "workbuddy", ownerAccountId: "a1", sharedWith: [],
  image: true, context: 1000000, output: 32768, rate: 0.03, efforts: ["low", "high", "max"]
};
const HY4 = {
  id: "hy4flash-free", bareId: "hy4flash-free", name: "Hy4 flash",
  owned_by: "workbuddy", provider: "workbuddy", ownerAccountId: "a1", sharedWith: [],
  image: false, context: 960000, output: 64000, rate: 0, efforts: ["high"]
};
// Another provider's model: never a candidate, however much like the others.
const TRAE_KIMI = {
  id: "trae:kimi-k3", bareId: "kimi-k3", name: "Kimi-K3 (Trae)",
  owned_by: "trae", provider: "trae", ownerAccountId: "t1", sharedWith: [],
  image: true, context: 1000000, output: 64000, rate: 0.1, efforts: ["low", "high", "max"]
};

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

const sse = (model, content) => new Response([
  `data: ${JSON.stringify({ id: "c1", model, choices: [{ index: 0, delta: { content } }] })}\n\n`,
  `data: ${JSON.stringify({ model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
  "data: [DONE]\n\n"
].join(""), { headers: { "content-type": "text/event-stream" } });

/**
 * A provider shaped like the router: two accounts of WorkBuddy both serving
 * the models, so account failover has a candidate, and the catalogue and
 * resolutions the fallback chooses from.
 */
function routerProvider({ refused = DEEPSEEK.id, answerWith = (model) => sse(model, `${model} answer`) } = {}) {
  const calls = [];
  const models = [DEEPSEEK, GLM, HY4, TRAE_KIMI];
  const provider = {
    calls,
    async listModels() { return models; },
    async resolveModel(requested) {
      const row = models.find((model) => model.id === requested || model.bareId === requested);
      if (!row) return { known: false };
      return {
        known: true, id: row.bareId, requested, provider: row.provider,
        accountId: row.ownerAccountId, providerInstance: provider, model: row
      };
    },
    async failoverAccounts() { return []; },
    async chat(body, init) {
      calls.push({ model: body.model, accountId: init.accountId, effort: body.reasoning_effort });
      if (body.model === refused) {
        return new Response(JSON.stringify({ error: { message: REFUSAL } }), {
          status: 429, headers: { "content-type": "application/json" }
        });
      }
      return answerWith(body.model);
    }
  };
  return provider;
}

async function journalFor() {
  const { RequestJournal } = await import("../src/request-journal.js");
  const journal = new RequestJournal({ dir: await fs.mkdtemp(path.join(os.tmpdir(), "lane-mf-journal-")) });
  return { journal, control: { journal, invalidateUsage() {} } };
}

async function post(base, route, payload, headers = {}) {
  return fetch(`${base}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload)
  });
}

// ---- the candidates -----------------------------------------------------------------------

test("the candidates are the same provider's other models, the refused account's first", () => {
  // glm here is a2's alone, so it comes after a1's own hy4; Trae's kimi is
  // never one, and neither is the refused model.
  const models = [
    { ...DEEPSEEK },
    { ...TRAE_KIMI },
    { ...GLM, ownerAccountId: "a2", sharedWith: [] },
    { ...HY4 }
  ];
  const candidates = fallbackCandidates({ models, provider: "workbuddy", refusedModel: DEEPSEEK, accountId: "a1" });
  assert.deepEqual(candidates.map((row) => row.id), ["hy4flash-free", "glm-5.4"]);
  // A model a1 serves beside a2 is a1's too, and the catalogue's order stands.
  const shared = { ...GLM, ownerAccountId: "a2", sharedWith: [{ id: "glm-5.4#x", ownerAccountId: "a1" }] };
  assert.deepEqual(
    fallbackCandidates({ models: [DEEPSEEK, shared, HY4], provider: "workbuddy", refusedModel: DEEPSEEK, accountId: "a1" }).map((row) => row.id),
    ["glm-5.4", "hy4flash-free"]
  );
  // The same model under another account is the account failover's business.
  const twin = { ...DEEPSEEK, id: "deepseek-v4.1-flash#b", ownerAccountId: "a2" };
  assert.deepEqual(fallbackCandidates({ models: [DEEPSEEK, twin, GLM], provider: "workbuddy", refusedModel: DEEPSEEK, accountId: "a1" })
    .map((row) => row.id), ["glm-5.4"]);
});

test("a candidate that cannot take the request as it stands is not one", () => {
  const small = { ...GLM, context: 128000 };
  assert.deepEqual(
    fallbackCandidates({ models: [DEEPSEEK, small, HY4], provider: "workbuddy", refusedModel: DEEPSEEK, promptTokens: 200000 })
      .map((row) => row.id),
    ["hy4flash-free"],
    "a window the prompt does not fit in is skipped; an unknown window is not"
  );
  assert.deepEqual(
    fallbackCandidates({ models: [DEEPSEEK, GLM, HY4], provider: "workbuddy", refusedModel: DEEPSEEK, image: true })
      .map((row) => row.id),
    ["glm-5.4"],
    "a text-only model is not asked to see"
  );
  assert.deepEqual(
    fallbackCandidates({ models: [DEEPSEEK, HY4], provider: "workbuddy", refusedModel: DEEPSEEK }).map((row) => row.id),
    ["hy4flash-free"],
    "no prompt size is known: nothing is skipped for it"
  );
});

test("an image is recognised in either part spelling", () => {
  const openai = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:" } }] }] };
  const anthropic = { messages: [{ role: "user", content: [{ type: "image", source: { type: "base64" } }] }] };
  assert.equal(wantsImage(openai), true);
  assert.equal(wantsImage(anthropic), true);
  assert.equal(wantsImage({ messages: [{ role: "user", content: "hi" }] }), false);
  assert.equal(wantsImage({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }), false);
});

test("the effort is fitted to the model that takes the request", () => {
  const asked = { model: "deepseek-v4.1-flash", messages: [], reasoning_effort: "none" };
  assert.deepEqual(fitFallbackBody(asked, ["low", "high", "max"]), { ...asked, reasoning_effort: "low" },
    "a model with no 'none' gets its nearest thinking level");
  assert.deepEqual(fitFallbackBody({ ...asked, reasoning_effort: "max" }, ["low", "high", "max"]),
    { ...asked, reasoning_effort: "max" }, "a level the model takes is kept as it came");
  const bare = fitFallbackBody(asked, []);
  assert.equal(bare.reasoning_effort, undefined, "a model with no levels is sent no effort");
  const untouched = fitFallbackBody({ model: "m", messages: [] }, ["low"]);
  assert.deepEqual(untouched, { model: "m", messages: [] }, "a request that named no effort is left alone");
});

// ---- the refusal and its cooldown ----------------------------------------------------------------

test("a refusal that is one model's allowance is told from the account's", () => {
  assert.equal(isModelAllowance(REFUSAL), true, "the vendor's 'switch to the other models'");
  assert.equal(isModelAllowance("您的使用量已超出频率限制，将在 2099-11-11 21:48:41 UTC+8 重置"), true, "a named reset, in Chinese");
  assert.equal(isModelAllowance("insufficient balance"), false, "the account's own trouble");
  assert.equal(isModelAllowance("quota exceeded"), false, "a bare 429 says whose it is not");
});

test("a refused model is held until the vendor says its allowance returns", () => {
  // 08:00 on 2026-11-02 by UTC+8, which is 00:00 UTC the same day.
  const now = Date.UTC(2026, 10, 2, 0, 0, 0);
  const refusal = "usage limit reached; reset at 2026-11-02 16:00:00 UTC+8";
  assert.equal(modelCooldownMs(refusal, now), 8 * 3600_000, "the eight hours until the reset");
  assert.equal(modelCooldownMs("quota exceeded", now), 5 * 60_000, "no reset named: the account level's five minutes");
  const registry = new Map();
  markModelCooldown(registry, "a1", "deepseek-v4.1-flash", now, modelCooldownMs(refusal, now));
  assert.equal(isModelCooling(registry, "a1", "deepseek-v4.1-flash", now + 3600_000), true);
  assert.equal(isModelCooling(registry, "a1", "deepseek-v4.1-flash", now + 8 * 3600_000), false, "back when the allowance is");
  assert.equal(isModelCooling(registry, "a1", "glm-5.4", now + 3600_000), false, "the account's other models are not held");
  assert.equal(isModelCooling(registry, "a2", "deepseek-v4.1-flash", now + 3600_000), false, "nor the same model on another account");
});

// ---- the relay loop ------------------------------------------------------------------------

test("once no account is left, the loop goes on to a fallback model and the journal follows", async () => {
  modelCooldowns.clear();
  cooldowns.clear();
  const calls = [];
  const provider = {
    chat: async (body, init) => {
      calls.push(`${init.accountId}:${body.model}`);
      return body.model === "deepseek-v4.1-flash"
        ? new Response(REFUSAL, { status: 429 })
        : new Response("ok", { status: 200 });
    }
  };
  const notes = [];
  const result = await chatWithFailover(provider, { model: "deepseek-v4.1-flash", messages: [], reasoning_effort: "none" }, {}, {
    accountId: "a1",
    record: { id: "r1" },
    journal: { note: (_id, fields) => notes.push(fields) },
    failover: async () => null,
    fallbackModel: async ({ accountId, model }) => {
      assert.deepEqual([accountId, model], ["a1", "deepseek-v4.1-flash"], "the callback hears what was refused");
      return { id: "glm-5.4", accountId: "a1", efforts: ["low", "high", "max"], clientId: "glm-5.4", rate: 0.03 };
    }
  });
  assert.deepEqual(calls, ["a1:deepseek-v4.1-flash", "a1:glm-5.4"]);
  assert.equal(result.model, "glm-5.4");
  assert.deepEqual(result.switched, { from: "deepseek-v4.1-flash", to: "glm-5.4", reason: REFUSAL.slice(0, 200) });
  assert.equal(notes.at(-1).fallbackModel.to, "glm-5.4", "the switch is on the record, with the vendor's reason");
  assert.equal(notes.at(-1).fallbackModel.reason, REFUSAL.slice(0, 200));
  assert.equal(notes.at(-1).model, "glm-5.4", "the row names the model that answered");
  assert.equal(notes.at(-1).rate, 0.03, "costed as that model");
  assert.equal(notes.at(-1).attempt, 2);
  assert.ok(isModelCooling(modelCooldowns, "a1", "deepseek-v4.1-flash"), "the refused model is held");
  assert.equal(isCooling(cooldowns, "a1"), false, "the account itself is not: its other models answer");
});

test("the other accounts still come first, and a fallback is not offered twice for one failure", async () => {
  modelCooldowns.clear();
  cooldowns.clear();
  const calls = [];
  let fallbacks = 0;
  const provider = {
    chat: async (body, init) => {
      calls.push(`${init.accountId}:${body.model}`);
      return body.model === "deepseek-v4.1-flash"
        ? new Response(REFUSAL, { status: 429 })
        : new Response("ok", { status: 200 });
    }
  };
  const result = await chatWithFailover(provider, { model: "deepseek-v4.1-flash", messages: [] }, {}, {
    accountId: "a1",
    failover: async (failed, model) => {
      assert.equal(model, "deepseek-v4.1-flash", "the account failover hears the model the request is on");
      return failed === "a1" ? "a2" : null;
    },
    fallbackModel: async () => { fallbacks += 1; return { id: "glm-5.4", efforts: [] }; }
  });
  assert.deepEqual(calls, ["a1:deepseek-v4.1-flash", "a2:deepseek-v4.1-flash", "a2:glm-5.4"],
    "a2 takes the same model first; only when it refuses too does the model change, on a2");
  assert.equal(fallbacks, 1);
  assert.equal(result.accountId, "a2");
  assert.equal(result.model, "glm-5.4");
});

test("a fallback refused in turn goes on to the next one, and the record says which one it left", async () => {
  modelCooldowns.clear();
  cooldowns.clear();
  const calls = [];
  const provider = {
    chat: async (body, init) => {
      calls.push(`${init.accountId}:${body.model}`);
      return body.model === "z-model"
        ? new Response("ok", { status: 200 })
        : new Response(REFUSAL, { status: 429 });
    }
  };
  const notes = [];
  const offered = [];
  const result = await chatWithFailover(provider, { model: "x-model", messages: [] }, {}, {
    accountId: "a1",
    record: { id: "r1" },
    journal: { note: (_id, fields) => notes.push(fields) },
    failover: async () => null,
    fallbackModel: async ({ model }) => {
      offered.push(model);
      // The chooser is passed the model it is replacing and never offers that one.
      return { id: model === "x-model" ? "y-model" : "z-model", efforts: [] };
    }
  });
  assert.deepEqual(calls, ["a1:x-model", "a1:y-model", "a1:z-model"]);
  assert.deepEqual(offered, ["x-model", "y-model"]);
  assert.equal(result.model, "z-model");
  assert.deepEqual(result.switched, { from: "x-model", to: "z-model", reason: REFUSAL.slice(0, 200) }, "the head names the model the client asked for");
  assert.deepEqual(notes.at(-1).fallbackModel, { from: "y-model", to: "z-model", reason: REFUSAL.slice(0, 200) },
    "the journal names the one this refusal turned the request away from");
  assert.equal(notes.at(-1).attempt, 3);
});

test("the loop is bounded: four attempts, then the vendor's refusal", async () => {
  modelCooldowns.clear();
  cooldowns.clear();
  let attempts = 0;
  const provider = { chat: async () => { attempts += 1; return new Response(REFUSAL, { status: 429 }); } };
  const result = await chatWithFailover(provider, { model: "x", messages: [] }, {}, {
    accountId: "a1",
    failover: async () => null,
    fallbackModel: async ({ model }) => ({ id: `${model}+`, efforts: [] })
  });
  assert.equal(attempts, 4, "the request and three switches");
  assert.equal(result.upstream.status, 429, "the last refusal is the answer");
  assert.equal(result.switched.to, "x+++", "the head still names the last model tried");
});

test("a refusal that is the account's trouble still cools the account", async () => {
  modelCooldowns.clear();
  cooldowns.clear();
  const provider = { chat: async () => new Response("insufficient balance", { status: 402 }) };
  await chatWithFailover(provider, { model: "m", messages: [] }, {}, {
    accountId: "a1",
    failover: async () => null,
    fallbackModel: async () => null
  });
  assert.ok(isCooling(cooldowns, "a1"));
  assert.equal(isModelCooling(modelCooldowns, "a1", "m"), false);
});

// ---- through the gateway -------------------------------------------------------------------

test("a spent model allowance moves a chat request to another model of the provider", async () => {
  modelCooldowns.clear();
  cooldowns.clear();
  const provider = routerProvider();
  const { journal, control } = await journalFor();
  const server = createServer({ provider, control });
  const base = await listen(server);
  try {
    const response = await post(base, "/v1/chat/completions", {
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: "hello" }],
      reasoning_effort: "none"
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-lane-model-requested"), "deepseek-v4.1-flash");
    assert.equal(response.headers.get("x-lane-model-served"), "glm-5.4");
    const answer = await response.json();
    assert.equal(answer.model, "glm-5.4", "the answer names the model that gave it");
    assert.equal(answer.choices[0].message.content, "glm-5.4 answer");
    // glm-5.4 has no "none": the effort is fitted to its lowest level.
    assert.deepEqual(provider.calls, [
      { model: "deepseek-v4.1-flash", accountId: "a1", effort: "none" },
      { model: "glm-5.4", accountId: "a1", effort: "low" }
    ]);
    const [row] = journal.list();
    assert.equal(row.model, "glm-5.4");
    assert.equal(row.requestedModel, "deepseek-v4.1-flash", "the row keeps what was asked for");
    assert.equal(row.rate, 0.03, "costed as the model that answered");
    assert.equal(row.fallbackModel.from, "deepseek-v4.1-flash");
    assert.equal(row.fallbackModel.to, "glm-5.4");
    assert.equal(row.attempt, 2);
    assert.equal(row.status, "complete");

    // The hold on deepseek-v4.1-flash is a hold on a candidate, not on the
    // request: the next one still asks for it first, and is moved again.
    provider.calls.length = 0;
    const again = await post(base, "/v1/chat/completions", { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "again" }] });
    assert.equal(again.status, 200);
    assert.deepEqual(provider.calls.map((call) => call.model), ["deepseek-v4.1-flash", "glm-5.4"]);
    // A model held from a refusal of its own is passed over for the next one.
    markModelCooldown(modelCooldowns, "a1", "glm-5.4");
    provider.calls.length = 0;
    const third = await post(base, "/v1/chat/completions", { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "third" }] });
    assert.equal(third.status, 200);
    assert.equal(third.headers.get("x-lane-model-served"), "hy4flash-free", "hy4 takes text, so it takes this one");
    assert.deepEqual(provider.calls.map((call) => call.model), ["deepseek-v4.1-flash", "hy4flash-free"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a model with no candidate left answers with the vendor's own refusal", async () => {
  modelCooldowns.clear();
  cooldowns.clear();
  // An image rules hy4 out, and glm is held: nothing of WorkBuddy's is left,
  // and Trae's kimi is another provider's business.
  markModelCooldown(modelCooldowns, "a1", "glm-5.4");
  const provider = routerProvider();
  const server = createServer({ provider, control: { journal: { start: () => null, note() {}, usage() {}, finish() {} }, invalidateUsage() {} } });
  const base = await listen(server);
  try {
    const response = await post(base, "/v1/chat/completions", {
      model: "deepseek-v4.1-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }]
    });
    assert.equal(response.status, 429);
    assert.match((await response.json()).error.message, /switch to the other models/);
    assert.deepEqual(provider.calls.map((call) => call.model), ["deepseek-v4.1-flash"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("with the switch off, the refusal is the answer", async () => {
  modelCooldowns.clear();
  cooldowns.clear();
  await writeSetting({ modelFallback: false });
  const provider = routerProvider();
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await post(base, "/v1/chat/completions", { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.status, 429);
    assert.deepEqual(provider.calls.map((call) => call.model), ["deepseek-v4.1-flash"], "no other model was asked");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await writeSetting({ modelFallback: true });
  }
});

test("the Anthropic and Responses answers name the model that took over", async () => {
  modelCooldowns.clear();
  cooldowns.clear();
  const provider = routerProvider();
  const { control } = await journalFor();
  const server = createServer({ provider, control });
  const base = await listen(server);
  try {
    const message = await post(base, "/v1/messages", {
      model: "deepseek-v4.1-flash",
      max_tokens: 64,
      messages: [{ role: "user", content: "hello" }]
    }, { "user-agent": "claude-code/1.0" });
    assert.equal(message.status, 200);
    assert.equal(message.headers.get("x-lane-model-served"), "glm-5.4");
    assert.equal((await message.json()).model, "glm-5.4");

    provider.calls.length = 0;
    const responses = await post(base, "/v1/responses", { model: "deepseek-v4.1-flash", input: "hello" }, { "x-lane-client": "dsh" });
    assert.equal(responses.status, 200);
    assert.equal(responses.headers.get("x-lane-model-served"), "glm-5.4");
    assert.equal((await responses.json()).model, "glm-5.4");
    // The refused model is still asked first on every request; the hold on it
    // only keeps it from being a candidate for some other model.
    assert.deepEqual(provider.calls.map((call) => call.model), ["deepseek-v4.1-flash", "glm-5.4"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a streamed answer carries the switch in its head too", async () => {
  modelCooldowns.clear();
  cooldowns.clear();
  const provider = routerProvider();
  const server = createServer({ provider, control: { journal: { start: () => null, note() {}, usage() {}, finish() {} }, invalidateUsage() {} } });
  const base = await listen(server);
  try {
    const response = await post(base, "/v1/chat/completions", {
      model: "deepseek-v4.1-flash", stream: true, messages: [{ role: "user", content: "hello" }]
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /text\/event-stream/);
    assert.equal(response.headers.get("x-lane-model-served"), "glm-5.4");
    await response.text();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---- the switch itself ---------------------------------------------------------------------

test("the switch is on unless turned off, and survives a port save", async () => {
  assert.equal((await readSettings({ LANE_DATA_DIR: DATA_DIR })).modelFallback, true);
  const env = { LANE_DATA_DIR: await fs.mkdtemp(path.join(os.tmpdir(), "lane-mf-settings-")) };
  try {
    assert.equal((await readSettings(env)).modelFallback, true, "a fresh install reads as on");
    await writeSetting({ modelFallback: false }, env);
    assert.equal((await readSettings(env)).modelFallback, false);
    const { writeSettings } = await import("../src/settings.js");
    await writeSettings({ port: 4800 }, env);
    assert.equal((await readSettings(env)).modelFallback, false, "saving the port does not turn it back on");
    assert.equal((await readSettings(env)).port, 4800);
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});
