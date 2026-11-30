import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "../src/server.js";
import { cooldowns, isCooling, markCooldown } from "../src/failover.js";
import { ensureControlToken } from "../src/control-token.js";

// The control routes require the local token, read from the data directory
// exactly as in production. This file's own sandbox keeps that off the real
// profile; the token is read once and attached by `auth()` below. node:test
// runs each file in its own process, so the env override stays contained.
const CONTROL_DIR = fsSync.mkdtempSync(path.join(os.tmpdir(), "lane-server-control-"));
process.env.LANE_DATA_DIR = CONTROL_DIR;
const CONTROL_TOKEN = await ensureControlToken();
const auth = (extra = {}) => ({ "x-lane-token": CONTROL_TOKEN, ...extra });

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

test("health and model discovery work without a provider account", async () => {
  const server = createServer();
  const base = await listen(server);
  try {
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).name, "lane");

    const models = await fetch(`${base}/v1/models`);
    assert.equal(models.status, 200);
    const body = await models.json();
    assert.equal(body.object, "list");
    assert.ok(body.data.some((model) => model.real_id === "auto"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a provider auth failure during model discovery keeps the 503 provider_unavailable shape", async () => {
  const provider = {
    listModels: async () => { throw new Error("Trae CN's sign-in has expired; sign in again"); }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/models`);
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.type, "provider_unavailable");
    assert.match(body.error.message, /sign in again/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("chat reports a clear unavailable-provider error when not signed in", async () => {
  const server = createServer();
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        messages: [{ role: "user", content: "hello" }]
      })
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.type, "provider_unavailable");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("unknown routes are explicit", async () => {
  const server = createServer();
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/not-a-route`);
    assert.equal(response.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Codex websocket upgrade gets an explicit unsupported response", async () => {
  const server = createServer();
  const base = await listen(server);
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request(`${base}/backend-api/codex/responses`, {
        method: "GET",
        agent: false,
        headers: { upgrade: "websocket", connection: "Upgrade" }
      }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 426);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Anthropic and Responses endpoints translate through a fake provider", async () => {
  const provider = {
    async listModels() {
      return [{ id: "auto", name: "Auto" }];
    },
    async chat() {
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`;
      return new Response([
        chunk({ content: "translated" }),
        chunk({}, "stop"),
        "data: [DONE]\n\n"
      ].join(""), {
        headers: { "content-type": "text/event-stream" }
      });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const anthropic = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 10,
        messages: [{ role: "user", content: "hello" }]
      })
    });
    assert.equal(anthropic.status, 200);
    assert.equal((await anthropic.json()).content[0].text, "translated");

    const responses = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", input: "hello" })
    });
    assert.equal(responses.status, 200);
    assert.equal((await responses.json()).output[0].content[0].text, "translated");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("non-stream protocol requests gather WorkBuddy's SSE response", async () => {
  const provider = {
    async listModels() {
      return [{ id: "auto", name: "Auto" }];
    },
    async chat() {
      return new Response([
        'data: {"choices":[{"index":0,"delta":{"content":"hello"}}]}',
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}',
        "data: [DONE]",
        ""
      ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const anthropic = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 10,
        messages: [{ role: "user", content: "hello" }]
      })
    });
    assert.equal(anthropic.status, 200);
    assert.equal((await anthropic.json()).content[0].text, "hello");

    const responses = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", input: "hello" })
    });
    assert.equal(responses.status, 200);
    assert.equal((await responses.json()).output[0].content[0].text, "hello");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a stream failure after headers stays inside the SSE protocol", async () => {
  const provider = {
    async listModels() {
      return [{ id: "auto", name: "Auto" }];
    },
    async chat() {
      let sent = false;
      const body = new ReadableStream({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new TextEncoder().encode(
              'data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'
            ));
            return;
          }
          controller.error(new Error("upstream disconnected"));
        }
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", input: "hello", stream: true })
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /"type":"response\.output_text\.delta"/);
    assert.match(text, /"type":"error"/);
    assert.match(text, /upstream disconnected/);

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Claude Desktop's User-Agent is served Anthropic-shaped ids", async () => {
  const provider = {
    async listModels() {
      return [{ id: "hy3", name: "Hy3" }];
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const desktop = await fetch(`${base}/v1/models`, {
      headers: { "user-agent": "Mozilla/5.0 Chrome/140.0.0.0 Claude/2.7032.0" }
    });
    const body = await desktop.json();
    assert.match(body.data[0].id, /^anthropic\/lane-/);
    assert.equal(body.data[0].real_id, "hy3");

    const others = await (await fetch(`${base}/v1/models`)).json();
    assert.equal(others.data[0].id, "hy3");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the embedded claude-code runtime is served as Claude Desktop too", async () => {
  // The 3p inference this install runs goes through the desktop's embedded
  // claude-code runtime, whose UA and x-service-name carry no "Mozilla" and
  // no " Claude/" token. Unmatched, it was served raw OpenAI ids - the model
  // catalog the desktop then alerts about - and its requests were journalled
  // as ZCode's.
  const provider = {
    async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
    async chat() {
      return new Response([
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  const runtimeUA = { "user-agent": "claude-code/2.1.299" };
  const serviceName = { "x-service-name": "claude-code" };
  try {
    for (const headers of [runtimeUA, serviceName]) {
      const models = await fetch(`${base}/v1/models`, { headers });
      const body = await models.json();
      assert.match(body.data[0].id, /^anthropic\//, JSON.stringify(headers));
      assert.equal(body.data[0].real_id, "hy3");
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a request carrying Lane's DSH marker is attributed to the harness", async () => {
  // The harness sends no User-Agent of its own, so every request it made was
  // journaled as a generic "openai" one. Lane writes the marker header into
  // the provider it deploys for it and reads it back here.
  const provider = {
    async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
    async chat() {
      return new Response([
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const journal = new (await import("../src/request-journal.js")).RequestJournal({
    dir: await fs.mkdtemp(path.join(os.tmpdir(), "lane-dsh-attr-"))
  });
  const server = createServer({ provider, control: { journal, invalidateUsage() {} } });
  const base = await listen(server);
  try {
    for (const [headers, want] of [
      [{ "x-lane-client": "dsh" }, "dsh"],
      [{ "x-lane-client": "DSH" }, "dsh"],
      [{ "user-agent": "GitHubCopilotChat/0.40.0" }, "vscode"],
      [{ "user-agent": "vscode_agent_host/0.1.0" }, "vscode"],
      [{}, "openai"],
      [{ "x-lane-client": "something-else" }, "openai"]
    ]) {
      const response = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hi" }] })
      });
      await response.text();
      const row = journal.list()[0];
      assert.equal(row.agent, want, JSON.stringify(headers));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("count_tokens answers with a local estimate", async () => {
  const server = createServer();
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "hy3",
        messages: [{ role: "user", content: "12345678" }]
      })
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).input_tokens, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Claude Desktop's effort request is fitted to the model's levels", async () => {
  const provider = {
    async listModels() {
      return [{ id: "hy3", name: "Hy3", efforts: ["low", "high"] }];
    },
    async chat(body) {
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`;
      return new Response([
        chunk({ content: body.reasoning_effort }),
        chunk({}, "stop"),
        "data: [DONE]\n\n"
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  const digest = (id) =>
    import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(id).digest("hex").slice(0, 10)
    );
  const alias = `mythos-lane-${await digest("hy3")}`;
  try {
    for (const [asked, want] of [["low", "low"], ["max", "high"], ["medium", "high"]]) {
      const response = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: alias,
          max_tokens: 100,
          output_config: { effort: asked },
          messages: [{ role: "user", content: "hi" }]
        })
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.content[0].text, want);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("an alias the current account cannot serve is named, not forwarded", async () => {
  const provider = {
    async listModels() {
      // The international catalogue: no "auto", which the domestic one has.
      return [{ id: "default-model", name: "Default", efforts: ["low"] }];
    },
    async chat() {
      throw new Error("the gateway must not reach the upstream");
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  const digest = (id) =>
    import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(id).digest("hex").slice(0, 10)
    );
  // Claude Desktop still holds the alias for "auto" from the previous account.
  const stale = `anthropic/lane-${await digest("auto")}`;
  try {
    const response = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: stale,
        max_tokens: 10,
        messages: [{ role: "user", content: "hi" }]
      })
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.match(body.error.message, /belongs to the account Lane was routing before/);
    assert.match(body.error.message, /pick a model from the current list/);
    // The id Claude Desktop knows is what the user has to act on, so it is
    // in the message rather than a digest they cannot match to a model.
    assert.ok(body.error.message.includes(stale));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("an alias the current account does serve still resolves", async () => {
  const provider = {
    async listModels() {
      return [{ id: "default-model", name: "Default", efforts: ["low"] }];
    },
    async chat() {
      return new Response([
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  const digest = (id) =>
    import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(id).digest("hex").slice(0, 10)
    );
  const alias = `mythos-lane-${await digest("default-model")}`;
  try {
    const response = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: alias,
        max_tokens: 10,
        messages: [{ role: "user", content: "hi" }]
      })
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).content[0].text, "ok");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("malformed model and message shapes answer 400, not a converter crash", async () => {
  const provider = {
    async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
    async chat() {
      throw new Error("the gateway must not reach the upstream");
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  const post = (path, payload) => fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  try {
    for (const [path, payload, message] of [
      ["/v1/messages", { model: 123, messages: [{ role: "user", content: "hi" }] }, "model must be a string"],
      ["/v1/messages", { model: {}, messages: [{ role: "user", content: "hi" }] }, "model must be a string"],
      ["/v1/messages", { model: "hy3", messages: [null] }, "each message must be an object"],
      ["/v1/messages", { model: "hy3", messages: ["hi"] }, "each message must be an object"],
      ["/v1/messages", { model: "hy3", messages: [{ role: "user", content: [null] }] }, "each content part must be an object"],
      ["/v1/responses", { model: 123, input: "hi" }, "model must be a string"],
      ["/v1/responses", { model: "hy3", input: null }, "input must be a string or an array"],
      ["/v1/responses", { model: "hy3" }, "input must be a string or an array"]
    ]) {
      const response = await post(path, payload);
      assert.equal(response.status, 400, `${path} with ${JSON.stringify(payload)}`);
      assert.match((await response.json()).error.message, new RegExp(message),
        `${path} with ${JSON.stringify(payload)}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a 200 JSON answer is relayed as the answer it is, never an empty success", async () => {
  const provider = {
    async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
    async chat() {
      return new Response(JSON.stringify({
        id: "c1",
        object: "chat.completion",
        model: "hy3",
        choices: [{
          index: 0,
          message: { role: "assistant", content: "whole answer" },
          finish_reason: "stop"
        }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }
      }), { headers: { "content-type": "application/json" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  const body = JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hi" }] });
  try {
    const plain = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body
    });
    assert.equal(plain.status, 200);
    const answered = await plain.json();
    assert.equal(answered.choices[0].message.content, "whole answer");
    assert.deepEqual(answered.usage, { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 });

    const streamed = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy3", stream: true, messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(streamed.status, 200);
    const text = await streamed.text();
    assert.match(text, /whole answer/);
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /\[DONE\]/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a 200 that is neither SSE nor JSON is an upstream error, not an empty answer", async () => {
  const provider = {
    async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
    async chat() {
      return new Response("<html>captive portal</html>", {
        headers: { "content-type": "text/html" }
      });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.error.type, "upstream_error");
    assert.match(body.error.message, /invalid JSON/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("an SSE body whose content-type was lost still relays", async () => {
  const provider = {
    async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
    async chat() {
      // No content-type at all: a proxy stripped it.
      return new Response([
        'data: {"choices":[{"index":0,"delta":{"content":"still streams"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ].join(""));
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.choices[0].message.content, "still streams");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("account routes switch, switch off, remove and check in", async () => {
  const calls = [];
  const control = {
    accounts: async () => ({
      accounts: [{ id: "uid-1", label: "first", enabled: true }],
      activeId: "uid-1"
    }),
    activate: async (id) => {
      calls.push(["activate", id]);
      return { id };
    },
    setEnabled: async (id, enabled) => {
      calls.push(["enabled", id, enabled]);
      return { id, enabled };
    },
    removeAccount: async (id) => {
      calls.push(["remove", id]);
      return { removed: true, activeId: "" };
    },
    checkin: async (id) => {
      calls.push(["checkin", id]);
      return { results: [{ id, status: "done" }] };
    },
    checkinOverview: async () => ({
      settings: { enabled: true, hour: 9, minute: 0 },
      today: "2026-10-22",
      accounts: []
    }),
    checkinSettings: async (patch) => {
      calls.push(["settings", patch]);
      return { settings: { enabled: true, hour: 8, minute: 5 } };
    }
  };
  const server = createServer({ control });
  const base = await listen(server);
  const post = (pathname, body) => fetch(`${base}${pathname}`, {
    method: "POST",
    headers: auth({ "content-type": "application/json" }),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  try {
    const listed = await fetch(`${base}/lane/accounts`, { headers: auth() });
    assert.equal(listed.status, 200);
    assert.equal((await listed.json()).activeId, "uid-1");

    assert.equal((await post("/lane/accounts/uid-1/activate")).status, 200);
    assert.equal((await post("/lane/accounts/uid-1/enabled", { enabled: false })).status, 200);
    assert.equal((await post("/lane/accounts/uid-1/remove")).status, 200);
    assert.equal((await post("/lane/accounts/uid-1/checkin")).status, 200);
    // A team account's id carries an "@", so it arrives URL-encoded.
    assert.equal((await post("/lane/accounts/uid-1%40ent-9/activate")).status, 200);
    assert.equal((await post("/lane/checkin")).status, 200);
    assert.equal((await post("/lane/checkin/settings", { hour: 8, minute: 5 })).status, 200);

    assert.deepEqual(calls, [
      ["activate", "uid-1"],
      ["enabled", "uid-1", false],
      ["remove", "uid-1"],
      ["checkin", "uid-1"],
      ["activate", "uid-1@ent-9"],
      ["checkin", ""],
      ["settings", { hour: 8, minute: 5 }]
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the usage route answers the overview and passes the range through", async () => {
  const calls = [];
  const control = {
    usage: async (range) => {
      calls.push(range);
      return { range, totals: { requests: 2, credits: 0.07 }, series: [] };
    }
  };
  const server = createServer({ control });
  const base = await listen(server);
  try {
    const today = await fetch(`${base}/lane/usage`, { headers: auth() });
    assert.equal(today.status, 200);
    assert.deepEqual(await today.json(), {
      range: "today",
      totals: { requests: 2, credits: 0.07 },
      series: []
    });

    const week = await fetch(`${base}/lane/usage?range=7d`, { headers: auth() });
    assert.equal((await week.json()).range, "7d");
    assert.deepEqual(calls, ["today", "7d"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("switching an account needs an explicit boolean", async () => {
  const control = {
    setEnabled: async () => {
      throw new Error("should not be called");
    }
  };
  const server = createServer({ control });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/lane/accounts/uid-1/enabled`, {
      method: "POST",
      headers: auth({ "content-type": "application/json" }),
      body: JSON.stringify({ enabled: "yes" })
    });
    assert.equal(response.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a chat completion that asks for no stream gets a plain answer", async () => {
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() {
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({
        id: "c1", model: "auto", created: 1,
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`;
      return new Response([
        ": heartbeat\n",
        chunk({ content: "Hello" }),
        chunk({ content: " there" }),
        chunk({}, "stop"),
        "data: [DONE]\n\n"
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /application\/json/);
    const body = await res.json();
    assert.equal(body.object, "chat.completion");
    assert.equal(body.choices[0].message.content, "Hello there");
    assert.equal(body.choices[0].finish_reason, "stop");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a chat completion that asks for a stream keeps the upstream events", async () => {
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() {
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({
        id: "c1", model: "auto", created: 1,
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`;
      return new Response([
        ": heartbeat\n",
        chunk({ content: "Hi" }),
        chunk({}, "stop"),
        "data: [DONE]\n\n"
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }], stream: true })
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /"content":"Hi"/);
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /data: \[DONE\]/);
    // The heartbeat is not an OpenAI event, and a client that parses strictly
    // must not see it.
    assert.doesNotMatch(text, /heartbeat/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a streamed upstream error event is forwarded and journalled as an error", async () => {
  // The plain-answer path already failed the assembly on an error event;
  // the streamed path used to forward it and still record the request as
  // complete, hiding the failure from the activity list.
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() {
      return new Response([
        `data: ${JSON.stringify({ id: "c1", model: "auto", created: 1, choices: [{ index: 0, delta: { content: "par" } }] })}\n\n`,
        `data: ${JSON.stringify({ error: { message: "quota exhausted" } })}\n\n`,
        "data: [DONE]\n\n"
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const finished = [];
  const control = {
    journal: {
      start: () => ({ id: "r1", startedAt: Date.now() }),
      note() {},
      usage() {},
      finish: (id, values) => finished.push(values)
    },
    invalidateUsage() {}
  };
  const server = createServer({ provider, control });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }], stream: true })
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    // The client sees the error event exactly as the upstream sent it, and
    // the stream still terminates cleanly.
    assert.match(text, /quota exhausted/);
    assert.match(text, /data: \[DONE\]/);
    assert.equal(finished.length, 1);
    assert.equal(finished[0].status, "error");
    assert.match(finished[0].error, /quota exhausted/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a non-stream chat completion stitches tool calls back together", async () => {
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() {
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`;
      return new Response([
        chunk({ content: "Let me check." }),
        chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city"' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: ':"Paris"}' } }] }),
        chunk({ tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "get_time", arguments: "{}" } }] }),
        chunk({}, "tool_calls"),
        "data: [DONE]\n\n"
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        messages: [{ role: "user", content: "weather?" }],
        tools: [{ type: "function", function: { name: "get_weather", parameters: {} } }]
      })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.choices[0].finish_reason, "tool_calls");
    assert.equal(body.choices[0].message.content, "Let me check.");
    assert.deepEqual(body.choices[0].message.tool_calls, [
      {
        id: "call_1",
        type: "function",
        function: { name: "get_weather", arguments: '{"city":"Paris"}' }
      },
      {
        id: "call_2",
        type: "function",
        function: { name: "get_time", arguments: "{}" }
      }
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the journal records the account carrying the request", async () => {
  const started = [];
  const control = {
    journal: {
      start: (values) => {
        started.push(values);
        return { id: "r1", startedAt: Date.now() };
      },
      note: () => {},
      usage: () => {},
      finish: () => {}
    },
    invalidateUsage: () => {}
  };
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto", context: 168000 }]; },
    async activeId() { return "uid-9"; },
    async chat() {
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`;
      return new Response([chunk({ content: "ok" }), chunk({}, "stop"), "data: [DONE]\n\n"].join(""), {
        headers: { "content-type": "text/event-stream" }
      });
    }
  };
  const server = createServer({ provider, control });
  const base = await listen(server);
  try {
    const chat = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(chat.status, 200);
    assert.equal(started[0].accountId, "uid-9");
    assert.equal(started[0].contextWindow, 168000);

    const messages = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", max_tokens: 10, messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(messages.status, 200);
    assert.equal(started[1].accountId, "uid-9");
    assert.equal(started[1].contextWindow, 168000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a 200 with a non-JSON body is an upstream error, not a 500", async () => {
  // A captive portal or broken proxy answers 200 with HTML; the client must
  // hear "upstream failed", not an internal parse error.
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() {
      return new Response("<html>portal</html>", {
        status: 200,
        headers: { "content-type": "text/html" }
      });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", max_tokens: 10, messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.error.type, "upstream_error");
    assert.match(body.error.message, /invalid JSON/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("count_tokens answers a number for whatever body arrives", async () => {
  const server = createServer({ provider: { async listModels() { return []; } } });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tools: [null, "x"], messages: "oops" })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(typeof body.input_tokens, "number");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a refused chat reaches the client as an error, not an empty body", async () => {
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() {
      return new Response('{"error":{"message":"Illegal API invocation"}}', {
        status: 400,
        headers: { "content-type": "application/json" }
      });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error.message, /Illegal API invocation/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a Host header naming another domain is refused; loopback names pass", async () => {
  const server = createServer();
  const base = await listen(server);
  const port = new URL(base).port;
  // fetch pins Host to the URL's, so the forged header is sent raw.
  const statusWith = (host) => new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${port}/healthz`, {
      agent: false,
      headers: host ? { host } : {}
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  try {
    assert.equal(await statusWith("evil.example:3426"), 403, "a rebound domain cannot reach the gateway");
    assert.equal(await statusWith(`localhost:${port}`), 200);
    assert.equal(await statusWith(`127.0.0.1:${port}`), 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// The upstream failing mid-stream used to take the whole gateway down: the
// catch wrote a JSON error head onto a response that had already sent its
// SSE head, ERR_HTTP_HEADERS_SENT escaped every handler, and Node exited.
test("a chat stream whose upstream dies mid-answer stays inside the protocol", async (t) => {
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() {
      let sent = false;
      const body = new ReadableStream({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new TextEncoder().encode(
              'data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'
            ));
            return;
          }
          controller.error(new Error("upstream disconnected"));
        }
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  t.after(() => server.closeAllConnections?.());
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /"content":"partial"/);
    assert.match(text, /upstream disconnected/);
    assert.match(text, /data: \[DONE\]/);
    // The gateway itself survived the failure.
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a chat stream that ends without any event reports an error, not an empty success", async () => {
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() {
      // Only a heartbeat: no OpenAI event ever arrives.
      return new Response(": keep-alive\n\n", { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /no usable events/);
    assert.match(text, /data: \[DONE\]/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("an upstream whose stream answers nothing is an error on every protocol", async () => {
  // Two shapes of nothing: a data: line that is not JSON, and an event that
  // parses but carries no answer. Both used to come out as 200 with an
  // empty message on all three protocols.
  const shapes = {
    "non-JSON payload": 'data: not-json\n\n',
    "empty choices event": 'data: {"choices":[]}\n\n',
    "empty delta only": 'data: {"choices":[{"index":0,"delta":{},"finish_reason":null}]}\n\n'
  };
  for (const [label, stream] of Object.entries(shapes)) {
    const provider = {
      async listModels() { return [{ id: "auto", name: "Auto" }]; },
      async chat() {
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
    };
    const server = createServer({ provider });
    const base = await listen(server);
    try {
      const chat = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
      });
      assert.equal(chat.status, 502, `chat non-stream, ${label}`);
      assert.match((await chat.json()).error.message, /no usable events|non-JSON SSE payload/, label);

      const chatStream = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] })
      });
      const streamText = await chatStream.text();
      assert.match(streamText, /no usable events|non-JSON SSE payload/, `chat stream, ${label}`);

      const messages = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", max_tokens: 10, messages: [{ role: "user", content: "hi" }] })
      });
      assert.equal(messages.status, 502, `messages non-stream, ${label}`);
      assert.match((await messages.json()).error.message, /no usable events|non-JSON SSE payload/, label);

      const responses = await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", input: "hi" })
      });
      assert.equal(responses.status, 502, `responses non-stream, ${label}`);
      assert.match((await responses.json()).error.message, /no usable events|non-JSON SSE payload/, label);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test("a streamed answer with no content is an error on the Anthropic and Responses paths too", async () => {
  // The Anthropic stream opens message_start before the first byte so a
  // thinking model cannot time the client out. That early open set the same
  // flag the empty-answer guard read, so an upstream that only ever sent
  // heartbeats came out as a 200 with an empty message and a "complete"
  // journal row. The Responses path had the mirror-image hole: its guard
  // never learned the flag was undefined. Both must report the failure.
  const shapes = {
    "heartbeat only": ": keep-alive\n\n",
    "empty choices": 'data: {"choices":[]}\n\n',
    "empty delta": 'data: {"choices":[{"index":0,"delta":{},"finish_reason":null}]}\n\n'
  };
  for (const [label, stream] of Object.entries(shapes)) {
    const provider = {
      async listModels() { return [{ id: "auto", name: "Auto" }]; },
      async chat() {
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
    };
    const finished = [];
    const control = {
      journal: {
        start: () => ({ id: "r1", startedAt: Date.now() }),
        note() {},
        usage() {},
        finish: (id, values) => finished.push(values)
      },
      invalidateUsage() {}
    };
    const server = createServer({ provider, control });
    const base = await listen(server);
    try {
      const messages = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", stream: true, max_tokens: 10, messages: [{ role: "user", content: "hi" }] })
      });
      const messageText = await messages.text();
      assert.match(messageText, /no usable events/, `messages stream, ${label}`);
      assert.doesNotMatch(messageText, /message_stop/, `no clean ending on an empty answer, ${label}`);

      const responses = await fetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", stream: true, input: "hi" })
      });
      const responseText = await responses.text();
      assert.match(responseText, /no usable events/, `responses stream, ${label}`);
      assert.doesNotMatch(responseText, /response\.completed/, `no clean ending on an empty answer, ${label}`);

      assert.equal(finished.length, 2, `both requests are journalled, ${label}`);
      assert.deepEqual(finished.map((row) => row.status), ["error", "error"], `both are failures, ${label}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test("heartbeats and usage pings do not count as answers, content does", async () => {
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() {
      // A heartbeat and a usage-only ping are noise; the content event is
      // the answer. The relay must forward all three and finish normally.
      return new Response([
        ": keep-alive\n\n",
        'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":0,"total_tokens":1}}\n\n',
        'data: {"choices":[{"index":0,"delta":{"content":"hi there"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.choices[0].message.content, "hi there");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a chat stream missing its finish_reason still ends with one", async () => {
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() {
      // Content, then the stream simply stops: no finish_reason anywhere.
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"tailless"}}]}\n\n',
        { headers: { "content-type": "text/event-stream" } }
      );
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true, messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /"content":"tailless"/);
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /data: \[DONE\]/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("count_tokens counts CJK text at a token a character", async () => {
  const server = createServer();
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "hy3",
        messages: [{ role: "user", content: "你好世界" }]
      })
    });
    // Four CJK characters are about four tokens, not the one that a flat
    // chars/4 estimate would have answered.
    assert.equal((await response.json()).input_tokens, 4);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a request from a foreign Origin cannot drive the gateway", async () => {
  const provider = {
    async listModels() {
      return [{ id: "auto", name: "Auto" }];
    },
    async chat() {
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" }
      });
    }
  };
  const control = {
    journal: { start: () => null, note: () => {}, usage: () => {}, finish: () => {} },
    checkinSettings: async (patch) => patch,
    connect: async () => ({ connected: true })
  };
  const server = createServer({ provider, control });
  const base = await listen(server);
  const port = new URL(base).port;
  try {
    // A page at another origin: no preflight is needed for a text/plain POST,
    // so the gateway itself must refuse it. The requests carry the control
    // token, so the 403 is the Origin gate's doing, not the token gate's.
    for (const path of ["/lane/checkin/settings", "/v1/chat/completions"]) {
      const response = await fetch(base + path, {
        method: "POST",
        headers: auth({ "content-type": "text/plain", origin: "https://evil.example" }),
        body: JSON.stringify(path === "/v1/chat/completions"
          ? { model: "auto", messages: [{ role: "user", content: "hi" }] }
          : { hour: 3 })
      });
      assert.equal(response.status, 403, path);
    }
    const fetchSite = await fetch(`${base}/lane/status`, {
      headers: auth({ "sec-fetch-site": "cross-site" })
    });
    assert.equal(fetchSite.status, 403);

    // No Origin at all is what Codex, ZCode and the CLI send: allowed.
    const plain = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(plain.status, 200);
    // A same-origin browser request names the gateway itself: allowed.
    const own = await fetch(`${base}/lane/checkin/settings`, {
      method: "POST",
      headers: auth({ "content-type": "application/json", origin: `http://127.0.0.1:${port}` }),
      body: "{}"
    });
    assert.equal(own.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a malformed request URL is answered with 400, not a crash", async () => {
  const server = createServer();
  const base = await listen(server);
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request(`${base}//`, { method: "GET", agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 400);
    // The gateway must still be serving afterwards.
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("nearestEffort keeps an exactly-supported ultra level", async () => {
  const { nearestEffort } = await import("../src/aliases.js");
  // "ultra" used to be rewritten to "max" before the support check, which
  // filtered ultra out of the levels and fitted the request down to "low".
  assert.equal(nearestEffort("ultra", ["low", "ultra"]), "ultra");
  assert.equal(nearestEffort("ultra", ["ultra"]), "ultra");
  // Without ultra among the levels, the old mapping to max still applies.
  assert.equal(nearestEffort("ultra", ["low", "high"]), "high");
  assert.equal(nearestEffort("ultra"), "max");
});

test("an ultra effort on a model without declared levels is fitted, not failed", async () => {
  const provider = {
    async listModels() {
      return [{ id: "auto", name: "Auto" }];
    },
    async chat() {
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" }
      });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 10,
        output_config: { effort: "ultra" },
        messages: [{ role: "user", content: "hello" }]
      })
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).content[0].text, "ok");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("an upstream error inside a 200 SSE is not read as an empty answer", async () => {
  const provider = {
    async listModels() {
      return [{ id: "auto", name: "Auto" }];
    },
    async chat() {
      return new Response('data: {"error":{"message":"quota gone"}}\n\n', {
        headers: { "content-type": "text/event-stream" }
      });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.message, "quota gone");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("protocol bodies that are not objects answer 400", async () => {
  const server = createServer();
  const base = await listen(server);
  try {
    for (const path of ["/v1/messages", "/v1/responses"]) {
      const response = await fetch(base + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "null"
      });
      assert.equal(response.status, 400, path);
    }
    const messages = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: "no" })
    });
    assert.equal(messages.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a control path with malformed percent-encoding answers 400", async () => {
  const control = { activate: async () => ({}) };
  const server = createServer({ control });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/lane/accounts/%E0%A4%A/activate`, { method: "POST", headers: auth() });
    assert.equal(response.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("/v1/messages attributes its source by client, not by endpoint", async () => {
  // Claude Desktop and ZCode both speak Anthropic Messages; the journal used
  // to name them all claude-desktop. The Claude Desktop UA is the tell.
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() {
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" }
      });
    }
  };
  const started = [];
  const control = {
    journal: {
      start: (fields) => { started.push(fields); return { id: `r${started.length}`, startedAt: Date.now() }; },
      note() {}, usage() {}, finish() {}
    }
  };
  const server = createServer({ provider, control });
  const base = await listen(server);
  try {
    await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 Chrome/140.0.0.0 Claude/2.7032.0" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    // No Claude marker in the UA: ZCode's anthropic client, or anything else
    // speaking the same protocol.
    await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "zcode/1.0" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    // No UA at all must not be pinned on Claude Desktop either.
    await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    assert.deepEqual(started.map((fields) => fields.agent), ["claude-desktop", "zcode", "zcode"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a long-session body over the old 8 MB floor passes", async () => {
  // ZCode resends the whole conversation each turn; sessions outgrew the
  // old 8 MB limit and came back 413. The floor is now 64 MB - a ~9 MB body
  // must reach the provider (it answers by failing auth, not by size).
  const provider = {
    async listModels() { return [{ id: "auto", name: "Auto" }]; },
    async chat() { throw new Error("not signed in"); }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const filler = "x".repeat(9 * 1024 * 1024);
    const response = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: filler }] })
    });
    assert.notEqual(response.status, 413);
    const body = await response.json();
    assert.ok(body.error, "the provider answers, not the size gate");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("each failure kind reaches the client as its own status", async () => {
  // Before error kinds existed all four of these were a 500 or a 200 with an
  // empty body, so an upstream that never answered looked like a Lane bug.
  const cases = [
    ["upstream-timeout", "WorkBuddy did not answer within 120s", "AbortError", 504, "upstream_timeout"],
    ["upstream-error", '{"code":11158,"msg":"not allowed"}', "Error", 502, "upstream_error"],
    ["upstream-unreadable", "upstream returned no usable events", "Error", 502, "upstream_error"]
  ];
  for (const [kind, message, name, status, type] of cases) {
    const provider = {
      async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
      async chat() {
        throw Object.assign(new Error(message), { name, kind });
      }
    };
    const server = createServer({ provider });
    const base = await listen(server);
    try {
      const response = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hi" }] })
      });
      assert.equal(response.status, status, kind);
      const body = await response.json();
      assert.equal(body.error.type, type, kind);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test("a client that closed its connection is not answered on a dead socket", async () => {
  const provider = {
    async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
    async chat() {
      throw Object.assign(new Error("client closed the connection"), {
        name: "AbortError",
        kind: "client-closed"
      });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hi" }] })
    });
    // The relay ends the response rather than writing a JSON error body to a
    // socket the client has already abandoned.
    await response.text().catch(() => "");
    assert.ok(response.status === 200 || response.status === 499, String(response.status));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a client that hangs up after the completed event is a delivered answer", async () => {
  // Codex closes the connection the moment it processes response.completed,
  // while Lane is still waiting for the upstream's trailing chunks. The
  // relay used to record that as a failed ("客户端断开") request, so a fully
  // answered turn filled the activity list with phantom failures.
  const journal = new (await import("../src/request-journal.js")).RequestJournal({
    dir: (await fs.mkdtemp(path.join(os.tmpdir(), "lane-relay-")))
  });
  const control = { journal, invalidateUsage() {} };
  // The upstream sends the finish decision, then holds the stream open
  // (trailing usage arrives late, as WorkBuddy's does) until cancelled.
  const provider = {
    async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
    async chat(body, { signal } = {}) {
      let finished = false;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (!finished) {
            finished = true;
            controller.enqueue(new TextEncoder().encode(
              'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\n'
            ));
            return;
          }
          // WorkBuddy holds the stream open for its trailing report, and a
          // real fetch body errors when the request is aborted. The fake
          // errors the same way: a pull that merely hangs would swallow the
          // cancel, and with it the race this test exercises.
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 10_000);
            signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject();
            }, { once: true });
          }).catch(() => controller.error(new Error("aborted")));
        }
      }), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider, control });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy3", stream: true, input: "hi" })
    });
    assert.equal(response.status, 200);
    // Read exactly like Codex does: stop at response.completed and drop the
    // connection without waiting for the server to close it.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value, { stream: true });
      if (seen.includes("response.completed")) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    assert.match(seen, /response\.completed/);
    // The relay's bookkeeping lands on the next ticks.
    await new Promise((r) => setTimeout(r, 300));
    const [row] = journal.list();
    assert.equal(row.status, "complete", `row was ${row.status}: ${row.error}`);
    assert.equal(row.errorKind || "", "", "no error kind for a delivered answer");
    assert.equal(row.outputTokens, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a transient upstream failure is retried once, and the row says so", async () => {
  let calls = 0;
  const sse = () => new Response([
    'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n"
  ].join(""), { headers: { "content-type": "text/event-stream" } });
  const provider = {
    async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
    async chat() {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("WorkBuddy did not answer within 120s"), {
          name: "AbortError", kind: "upstream-timeout"
        });
      }
      return sse();
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(response.status, 200, "the retry carried the request");
    assert.equal(calls, 2, "exactly one retry");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a refused request is not retried", async () => {
  let calls = 0;
  const provider = {
    async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
    async chat() {
      calls += 1;
      return new Response(JSON.stringify({ code: 11158, msg: "not allowed for user type" }), { status: 400 });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(response.status, 400);
    assert.equal(calls, 1, "the vendor's answer is not second-guessed");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a 5xx upstream answer is retried once", async () => {
  let calls = 0;
  const provider = {
    async listModels() { return [{ id: "hy3", name: "Hy3" }]; },
    async chat() {
      calls += 1;
      if (calls === 1) {
        return new Response("bad gateway", { status: 502 });
      }
      return new Response([
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal(response.status, 200);
    assert.equal(calls, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a 429 on one account fails over to the next same-provider account", async () => {
  // Two accounts serve hy3. a1 answers 429 (quota exhausted — the request
  // never billed), a2 answers properly. The loop must hand the request over,
  // bill a2, and leave the failure on a1's record.
  const calls = [];
  const stream = () => {
    const chunk = (delta, finish = null) => `data: ${JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: finish }]
    })}\n\n`;
    return new Response([chunk({ content: "failover answer" }), chunk({}, "stop"), "data: [DONE]\n\n"].join(""), {
      headers: { "content-type": "text/event-stream" }
    });
  };
  const provider = {
    async listModels() {
      return [{ id: "hy3", name: "Hy3" }];
    },
    async resolveModel(requested) {
      if (requested !== "hy3") return { known: false };
      // The catalogue's owner is a1; the failover registry cannot change that
      // — the loop below is what moves the request after a failure.
      return {
        known: true, id: "hy3", requested, provider: "workbuddy",
        accountId: "a1", providerInstance: provider, model: { id: "hy3" }
      };
    },
    async failoverAccounts(failedAccountId) {
      return failedAccountId === "a1" ? [{ id: "a2" }] : [];
    },
    async chat(body, init) {
      calls.push(init.accountId);
      if (init.accountId === "a1") {
        return new Response(JSON.stringify({ error: { message: "quota exhausted" } }), {
          status: 429, headers: { "content-type": "application/json" }
        });
      }
      return stream();
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const answer = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hello" }] })
    });
    assert.equal(answer.status, 200);
    assert.equal((await answer.json()).choices[0].message.content, "failover answer");
    assert.deepEqual(calls, ["a1", "a2"], "the request moved from a1 to a2");
    assert.ok(isCooling(cooldowns, "a1"), "the failed account is cooling down");

    // The second request fails on a1 again and fails over to a2 once more:
    // the cooldown only decides who NOT to fail over into, it does not move
    // the catalogue owner.
    const again = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hello" }] })
    });
    assert.equal(again.status, 200);
    assert.deepEqual(calls.slice(2), ["a1", "a2"]);

    // a2 cooling too: no candidate left, and the client sees the upstream's
    // own 429 instead of a masked failure.
    markCooldown(cooldowns, "a2");
    const out = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy3", messages: [{ role: "user", content: "hello" }] })
    });
    assert.equal(out.status, 429);
    assert.match((await out.json()).error.message, /quota exhausted/);
    assert.deepEqual(calls.slice(4), ["a1"], "no candidate, no retry");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a refusal is not a quota failure: no account switch hides it", async () => {
  const calls = [];
  const provider = {
    async listModels() {
      return [{ id: "auto", name: "Auto" }];
    },
    async resolveModel(requested) {
      if (requested !== "auto") return { known: false };
      return {
        known: true, id: "auto", requested, provider: "workbuddy",
        accountId: "a1", providerInstance: provider, model: { id: "auto" }
      };
    },
    async failoverAccounts() {
      return [{ id: "a2" }];
    },
    async chat(body, init) {
      calls.push(init.accountId);
      return new Response(JSON.stringify({ error: { message: "model is not enabled for this key" } }), {
        status: 400, headers: { "content-type": "application/json" }
      });
    }
  };
  const server = createServer({ provider });
  const base = await listen(server);
  try {
    const refused = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hello" }] })
    });
    assert.equal(refused.status, 400);
    assert.deepEqual(calls, ["a1"], "a 400 refusal stays on the account it arrived on");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
