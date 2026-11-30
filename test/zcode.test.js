import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { connectZcode, disconnectZcode, syncZcodeCatalog, zcodePaths, forgetZcodeDataDir } from "../src/agents/zcode.js";

async function temp() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-zcode-"));
  return {
    root,
    env: {
      LANE_DATA_DIR: path.join(root, "data"),
      ZCODE_HOME: path.join(root, ".zcode")
    }
  };
}

async function readConfig(env) {
  return JSON.parse(await fs.readFile(zcodePaths(env).config, "utf8"));
}

async function readLegacy(env) {
  return JSON.parse(await fs.readFile(zcodePaths(env).legacy, "utf8"));
}

const MODELS = [
  { id: "auto", name: "Auto", context: 256000, efforts: ["low", "high"] },
  { id: "hy3", name: "Hy3", context: 192000, efforts: ["low", "high"] }
];

test("a connect that fails on the second file restores the first and records no wiring", async () => {
  const { env, root } = await temp();
  const config = zcodePaths(env).config;
  await fs.mkdir(path.dirname(config), { recursive: true });
  const original = JSON.stringify({ schemaVersion: 1, config: { providerOrder: ["deepseek"] } }, null, 2);
  await fs.writeFile(config, original);

  const realRename = fs.rename;
  let failed = false;
  fs.rename = async (from, to) => {
    if (to === zcodePaths(env).legacy && !failed) {
      failed = true;
      throw Object.assign(new Error("legacy config is locked"), { code: "EBUSY" });
    }
    return realRename(from, to);
  };
  try {
    await assert.rejects(
      () => connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS }),
      /locked/
    );
  } finally {
    fs.rename = realRename;
  }

  assert.equal(await fs.readFile(config, "utf8"), original, "the first file is byte-for-byte restored");
  assert.equal(
    await fs.access(zcodePaths(env).legacy).then(() => true, () => false),
    false,
    "no half-written legacy file remains"
  );
  const wiring = JSON.parse(await fs.readFile(path.join(root, "data", "wiring.json"), "utf8"));
  assert.equal(wiring.zcode, undefined, "nothing claims a connection the files do not have");
});

test("a failed reconnect does not erase the connection still in the files", async () => {
  const { env, root } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });

  const realRename = fs.rename;
  let failed = false;
  fs.rename = async (from, to) => {
    if (to === zcodePaths(env).legacy && !failed) {
      failed = true;
      throw Object.assign(new Error("legacy config is locked"), { code: "EBUSY" });
    }
    return realRename(from, to);
  };
  try {
    await assert.rejects(
      () => connectZcode({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS }),
      /locked/
    );
  } finally {
    fs.rename = realRename;
  }

  const config = JSON.parse(await fs.readFile(zcodePaths(env).config, "utf8"));
  const rule = config.config.providerConfigRules.providerRules.find((item) => item.providerId === "lane");
  assert.equal(rule.config.api.baseUrl, "http://127.0.0.1:3426", "the first connect's files are back");
  const wiring = JSON.parse(await fs.readFile(path.join(root, "data", "wiring.json"), "utf8"));
  assert.equal(wiring.zcode.connected, true, "the first connect is still recorded");
  assert.equal(wiring.zcode.gateway, "http://127.0.0.1:3426");
});

test("a failed final state write rolls the client files back", async () => {
  const { env, root } = await temp();
  const config = zcodePaths(env).config;
  await fs.mkdir(path.dirname(config), { recursive: true });
  const original = JSON.stringify({ schemaVersion: 1, config: { providerOrder: ["deepseek"] } }, null, 2);
  await fs.writeFile(config, original);

  const wiringFile = path.join(root, "data", "wiring.json");
  const realRename = fs.rename;
  let stateWrites = 0;
  fs.rename = async (from, to) => {
    if (to === wiringFile) {
      stateWrites += 1;
      if (stateWrites === 2) throw Object.assign(new Error("wiring is full"), { code: "ENOSPC" });
    }
    return realRename(from, to);
  };
  try {
    await assert.rejects(
      () => connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS }),
      /full/
    );
  } finally {
    fs.rename = realRename;
  }

  assert.equal(await fs.readFile(config, "utf8"), original, "the committed file is rolled back");
  assert.equal(
    await fs.access(zcodePaths(env).legacy).then(() => true, () => false),
    false,
    "the second file is gone too"
  );
  const wiring = JSON.parse(await fs.readFile(wiringFile, "utf8").catch(() => "{}"));
  assert.equal(wiring.zcode, undefined);
});

test("connect writes a self-sufficient lane provider and puts it first in the order", async () => {
  const { env } = await temp();
  const result = await connectZcode({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => MODELS
  });
  assert.equal(result.connected, true);

  const doc = await readConfig(env);
  const rule = doc.config.providerConfigRules.providerRules
    .find((item) => item.providerId === "lane");
  assert.ok(rule, "the lane rule exists");
  assert.equal(rule.providerName, "Lane");
  assert.equal(rule.enabled, true);
  assert.equal(rule.config.group, "standard-personal");
  // A per-install key, not the public "lane" the gateway now refuses.
  assert.equal(rule.config.access.type, "api-key");
  assert.match(rule.config.access.apiKey, /^[0-9a-f]{64}$/);
  assert.deepEqual(rule.config.api, {
    type: "anthropic-messages",
    baseUrl: "http://127.0.0.1:3426"
  });
  assert.deepEqual(rule.config.personalModelIds, ["auto", "hy3"]);
  assert.deepEqual(rule.config.modelOrder, ["auto", "hy3"]);
  assert.equal(doc.config.providerOrder[0], "lane");
});

test("the user's other providers survive a connect and a disconnect", async () => {
  const { env, root } = await temp();
  const config = zcodePaths(env).config;
  await fs.mkdir(path.dirname(config), { recursive: true });
  const original = {
    schemaVersion: 1,
    config: {
      providerOrder: ["deepseek"],
      providerConfigRules: {
        providerRules: [{
          providerId: "deepseek",
          templateId: "deepseek",
          providerName: "DeepSeek",
          enabled: true,
          config: {
            group: "standard-personal",
            access: { type: "api-key", apiKey: "sk-user-key" },
            personalModelIds: [],
            modelOrder: ["deepseek-flash"]
          }
        }]
      },
      someFutureField: { keep: true }
    }
  };
  await fs.writeFile(config, JSON.stringify(original, null, 2));

  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  const after = await readConfig(env);
  const deepseek = after.config.providerConfigRules.providerRules
    .find((item) => item.providerId === "deepseek");
  assert.deepEqual(deepseek, original.config.providerConfigRules.providerRules[0],
    "the deepseek rule is byte-equal");
  assert.deepEqual(after.config.someFutureField, { keep: true }, "unknown fields are kept");
  assert.ok(after.config.providerOrder.includes("deepseek"));

  await disconnectZcode({ env });
  const restored = await readConfig(env);
  assert.deepEqual(restored, original, "disconnect puts the document back");
});

test("reconnecting updates the lane rule instead of adding a second one", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  await connectZcode({
    env,
    gateway: "http://127.0.0.1:3427",
    providerModels: async () => [{ id: "hy3", name: "Hy3", context: 192000 }]
  });
  const doc = await readConfig(env);
  const lanes = doc.config.providerConfigRules.providerRules
    .filter((item) => item.providerId === "lane");
  assert.equal(lanes.length, 1);
  assert.equal(lanes[0].config.api.baseUrl, "http://127.0.0.1:3427");
  assert.deepEqual(lanes[0].config.personalModelIds, ["hy3"]);
  assert.equal(doc.config.providerOrder.filter((id) => id === "lane").length, 1);
});

test("a reconnect keeps the user's own provider order", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  // The user demoted Lane below their default; a reconnect (a port change,
  // a reinstall) must not silently restore Lane to first place.
  const config = zcodePaths(env).config;
  const doc = await readConfig(env);
  doc.config.providerOrder = ["deepseek", "lane"];
  await fs.writeFile(config, JSON.stringify(doc, null, 2));

  await connectZcode({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const after = await readConfig(env);
  assert.deepEqual(after.config.providerOrder, ["deepseek", "lane"]);
});

test("wiring.json keeps no copy of the provider config's text", async () => {
  const { env, root } = await temp();
  const config = zcodePaths(env).config;
  await fs.mkdir(path.dirname(config), { recursive: true });
  // The provider config carries the user's API keys; wiring.json must not
  // become a second plaintext copy of them. The marker below is a fixture,
  // not a credential — it only needs to be distinctive enough to grep for.
  const marker = "fixture-user-key-not-a-credential";
  await fs.writeFile(config, JSON.stringify({
    apiKey: marker,
    config: { providerConfigRules: { providerRules: [] } }
  }));
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  const wiring = await fs.readFile(path.join(root, "data", "wiring.json"), "utf8");
  assert.ok(!wiring.includes(marker), "the key stays out of wiring.json");
  assert.ok(!wiring.includes("savedConfig"));
});

test("a connect with no readable model list still declares Lane's own catalogue", async () => {
  const { env } = await temp();
  await connectZcode({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => { throw new Error("not signed in"); }
  });
  const doc = await readConfig(env);
  const rule = doc.config.providerConfigRules.providerRules
    .find((item) => item.providerId === "lane");
  assert.ok(rule.config.personalModelIds.length > 0, "the fallback catalogue is written");
});

test("an empty allowlist writes an empty model list, not the built-in fallback", async () => {
  // "No model added" is a real answer from the gateway, not an unreadable
  // catalogue; writing auto/hy3 here would make ZCode offer models the
  // gateway is about to reject.
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => [] });
  const doc = await readConfig(env);
  const rule = doc.config.providerConfigRules.providerRules
    .find((item) => item.providerId === "lane");
  assert.deepEqual(rule.config.personalModelIds, []);
  assert.deepEqual(rule.config.modelOrder, []);
});

test("a sync to an empty allowlist clears the ids ZCode still shows", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  const result = await syncZcodeCatalog({ env, models: [] });
  assert.equal(result.changed, true);
  const doc = await readConfig(env);
  const rule = doc.config.providerConfigRules.providerRules
    .find((item) => item.providerId === "lane");
  assert.deepEqual(rule.config.personalModelIds, []);
  assert.deepEqual(rule.config.modelOrder, []);
});

test("a catalogue from another account replaces the stale one, keeping the user's order", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  // The user arranged the two models the other way round in ZCode's UI.
  const config = zcodePaths(env).config;
  const doc = await readConfig(env);
  const rule = doc.config.providerConfigRules.providerRules
    .find((item) => item.providerId === "lane");
  rule.config.personalModelIds = ["hy3", "auto"];
  rule.config.modelOrder = ["hy3", "auto"];
  await fs.writeFile(config, JSON.stringify(doc, null, 2));

  // Switching to an international account changes the catalogue behind the
  // same gateway URL: two ids the old list never had, one it drops.
  const result = await syncZcodeCatalog({
    env,
    models: [
      { id: "auto" },
      { id: "gpt-6-sol" },
      { id: "grok-4.7" }
    ]
  });
  assert.equal(result.changed, true);

  const after = await readConfig(env);
  const synced = after.config.providerConfigRules.providerRules
    .find((item) => item.providerId === "lane");
  // hy3 left, so auto stays first; the new ids join at the end in catalogue
  // order, and the second switch does not reorder what the first produced.
  assert.deepEqual(synced.config.personalModelIds, ["auto", "gpt-6-sol", "grok-4.7"]);
  assert.deepEqual(synced.config.modelOrder, ["auto", "gpt-6-sol", "grok-4.7"]);

  assert.equal((await syncZcodeCatalog({ env, models: [{ id: "auto" }, { id: "gpt-6-sol" }, { id: "grok-4.7" }] })).changed, false,
    "an unchanged catalogue writes nothing");
});

test("a sync leaves the provider config alone when Lane is not wired in", async () => {
  const { env } = await temp();
  const config = zcodePaths(env).config;
  await fs.mkdir(path.dirname(config), { recursive: true });
  const other = {
    schemaVersion: 1,
    config: {
      providerOrder: ["deepseek"],
      providerConfigRules: {
        providerRules: [{
          providerId: "deepseek",
          providerName: "DeepSeek",
          enabled: true,
          config: { personalModelIds: ["deepseek-flash"], modelOrder: ["deepseek-flash"] }
        }]
      }
    }
  };
  await fs.writeFile(config, JSON.stringify(other, null, 2));
  const before = await fs.readFile(config, "utf8");

  const result = await syncZcodeCatalog({ env, models: [{ id: "auto" }] });
  assert.equal(result.changed, false);
  assert.equal(await fs.readFile(config, "utf8"), before, "the file is untouched");
});

test("a sync after a disconnect does not resurrect the lane rule", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  await disconnectZcode({ env });
  // Disconnect removed the file Lane had created, so there is nothing left to
  // read; the point of the test is that a later sync does not write one back.
  const before = await fs.readFile(zcodePaths(env).config, "utf8").catch(() => null);

  const result = await syncZcodeCatalog({ env, models: [{ id: "auto" }, { id: "hy3" }] });
  assert.equal(result.changed, false);
  assert.equal(await fs.readFile(zcodePaths(env).config, "utf8").catch(() => null), before,
    "the file is not recreated by a sync");
});

test("a sync after a disconnect leaves the user's own file untouched", async () => {
  const { env } = await temp();
  const config = zcodePaths(env).config;
  await fs.mkdir(path.dirname(config), { recursive: true });
  const mine = { schemaVersion: 1, config: { providerOrder: ["deepseek"] } };
  await fs.writeFile(config, JSON.stringify(mine, null, 2));

  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  await disconnectZcode({ env });
  const before = await fs.readFile(config, "utf8");

  const result = await syncZcodeCatalog({ env, models: [{ id: "auto" }] });
  assert.equal(result.changed, false);
  assert.equal(await fs.readFile(config, "utf8"), before);
  assert.deepEqual(JSON.parse(before), mine, "and the document is still the user's");
});

test("disconnect with no prior connect is a no-op", async () => {
  const { env } = await temp();
  const result = await disconnectZcode({ env });
  assert.deepEqual(result, { agent: "zcode", connected: false, changed: false });
});

test("a config file that is not JSON is reported, not overwritten", async () => {
  const { env } = await temp();
  const config = zcodePaths(env).config;
  await fs.mkdir(path.dirname(config), { recursive: true });
  await fs.writeFile(config, "{ not json");
  await assert.rejects(
    () => connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS }),
    /not valid JSON/
  );
  assert.equal(await fs.readFile(config, "utf8"), "{ not json", "the file is untouched");
});

test("a config that parses but is not an object is refused, not crashed on", async () => {
  for (const content of ["null", "[]", "42", '"text"']) {
    const { env } = await temp();
    const config = zcodePaths(env).config;
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.writeFile(config, content);
    await assert.rejects(
      () => connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS }),
      /must be a JSON object/,
      `connect on ${content}`
    );
    assert.equal(await fs.readFile(config, "utf8"), content, `the ${content} file is untouched`);
  }
});

test("a non-object config fakes no success on disconnect or sync", async () => {
  for (const content of ["null", "[]"]) {
    const { env } = await temp();
    const config = zcodePaths(env).config;
    await fs.mkdir(path.dirname(config), { recursive: true });
    // Wire against a good file, then break the file underneath.
    await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
    await fs.writeFile(config, content);

    const synced = await syncZcodeCatalog({ env, models: [{ id: "auto" }] });
    assert.equal(synced.changed, false, `${content}: sync claims no change`);
    assert.match(synced.warning, /not valid JSON/);
    assert.equal(await fs.readFile(config, "utf8"), content);

    const off = await disconnectZcode({ env });
    assert.equal(off.connected, false);
    assert.match(off.warning, /not valid JSON/);
    assert.equal(await fs.readFile(config, "utf8"), content);
  }
});

// ---- P1: the model metadata ZCode needs to render a model at all -----------

test("connect describes every model's window, inputs and reasoning levels", async () => {
  const { env } = await temp();
  await connectZcode({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [
      { id: "hy3", name: "Hy3", context: 192000, output: 64000, efforts: ["none", "low", "high"], image: true },
      { id: "plain", name: "Plain", context: 128000 }
    ]
  });
  const doc = await readConfig(env);
  const rules = doc.config.modelConfigRules.providerModelRules;
  assert.deepEqual(rules.map((rule) => rule.modelId), ["hy3", "plain"], "one rule per listed model");

  const hy3 = rules[0];
  assert.equal(hy3.providerId, "lane");
  assert.equal(hy3.config.properties.contextWindow, 192000);
  assert.equal(hy3.config.properties.inputFormat.supportsImage, true);
  assert.deepEqual(hy3.config.optionSpecs.maxOutputTokens, { max: 64000 });
  assert.deepEqual(hy3.config.optionSpecs.reasoningLevel, { values: ["disabled", "low", "high"] });

  // A model with no reasoning gets no reasoningLevel, rather than an empty one
  // ZCode would read as "no levels available".
  assert.equal(rules[1].config.optionSpecs, undefined);
  assert.equal(rules[1].config.properties.inputFormat.supportsImage, false);
});

test("a reply limit reported as a context window is capped", async () => {
  const { env } = await temp();
  await connectZcode({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [{ id: "grok", name: "Grok", context: 500000, output: 500000 }]
  });
  const doc = await readConfig(env);
  assert.equal(doc.config.modelConfigRules.providerModelRules[0].config.optionSpecs.maxOutputTokens.max, 128000);
});

test("disconnect removes the model rules and the containers Lane created", async () => {
  const { env } = await temp();
  const config = zcodePaths(env).config;
  await fs.mkdir(path.dirname(config), { recursive: true });
  // The user's own file: a provider of their own and an order, no
  // modelConfigRules at all. Lane must not leave one behind.
  const original = {
    schemaVersion: 1,
    config: {
      providerOrder: ["deepseek"],
      providerConfigRules: {
        providerRules: [{
          providerId: "deepseek",
          providerName: "DeepSeek",
          enabled: true,
          config: { personalModelIds: ["deepseek-flash"], modelOrder: ["deepseek-flash"] }
        }]
      }
    }
  };
  await fs.writeFile(config, JSON.stringify(original, null, 2));

  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  assert.ok((await readConfig(env)).config.modelConfigRules, "the rules were written");

  await disconnectZcode({ env });
  assert.deepEqual(await readConfig(env), original, "the document is back to what the user had");
});

test("a modelConfigRules container the user already had is kept, only emptied", async () => {
  const { env } = await temp();
  const config = zcodePaths(env).config;
  await fs.mkdir(path.dirname(config), { recursive: true });
  await fs.writeFile(config, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [] },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] }
    }
  }, null, 2));

  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  await disconnectZcode({ env });

  const after = await readConfig(env);
  // The user's empty container is theirs: Lane empties its own rules out of
  // it but does not delete it.
  assert.deepEqual(after.config.modelConfigRules.providerModelRules, []);
  assert.deepEqual(after.config.modelConfigRules.manualProviderModelRules, []);
});

test("a provider_config.json Lane created is removed on disconnect, not left as a shell", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  await disconnectZcode({ env });
  // schemaVersion is Lane's own default, so it goes with the containers: the
  // user never had this file, and `{"schemaVersion": 1}` in the folder ZCode
  // reads is a file that means nothing.
  await assert.rejects(() => fs.readFile(zcodePaths(env).config, "utf8"), /ENOENT/);
});

test("a provider_config.json the user already had is kept, even when emptied", async () => {
  const { env } = await temp();
  const config = zcodePaths(env).config;
  await fs.mkdir(path.dirname(config), { recursive: true });
  await fs.writeFile(config, JSON.stringify({ schemaVersion: 1, config: { someFutureField: true } }, null, 2));

  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  await disconnectZcode({ env });

  const after = await readConfig(env);
  assert.deepEqual(after, { schemaVersion: 1, config: { someFutureField: true } },
    "the user's own document survives a connect and a disconnect");
});

// ---- P2: the file ZCode before 3.14 reads ---------------------------------

test("connect writes provider.lane into v2/config.json as well", async () => {
  const { env } = await temp();
  await connectZcode({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [
      { id: "hy3", name: "Hy3", context: 192000, output: 64000, efforts: ["low", "high"], image: true }
    ]
  });
  const legacy = await readLegacy(env);
  const entry = legacy.provider.lane;
  assert.ok(entry, "the older client sees the provider");
  assert.equal(entry.kind, "anthropic", "anthropic-messages maps to ZCode's anthropic kind");
  assert.equal(entry.source, "custom");
  assert.equal(entry.enabled, true);
  assert.equal(entry.options.baseURL, "http://127.0.0.1:3426");
  assert.match(entry.options.apiKey, /^[0-9a-f]{64}$/);
  // The same facts as provider_config.json, in OpenCode's shape.
  assert.equal(entry.models.hy3.limit.context, 192000);
  assert.equal(entry.models.hy3.limit.output, 64000);
  assert.deepEqual(entry.models.hy3.modalities.input, ["text", "image"]);
  assert.deepEqual(entry.models.hy3.reasoning.levels, ["low", "high"]);
});

test("the older provider file keeps the user's own providers and MCP servers", async () => {
  const { env } = await temp();
  const legacyPath = zcodePaths(env).legacy;
  await fs.mkdir(path.dirname(legacyPath), { recursive: true });
  const original = {
    provider: { deepseek: { name: "DeepSeek", kind: "openai-compatible", options: { apiKey: "{{secret:password:5a4b0ba7e1e31c4a4a8b6a2ea6e2b1a2}}" } } },
    mcp: { servers: { weather: { type: "stdio", command: "npx" } } }
  };
  await fs.writeFile(legacyPath, JSON.stringify(original, null, 2));

  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  const after = await readLegacy(env);
  assert.deepEqual(after.provider.deepseek, original.provider.deepseek, "the user's provider is untouched");
  assert.deepEqual(after.mcp, original.mcp, "the user's MCP servers are untouched");
  assert.ok(after.provider.lane, "Lane's entry is beside them");

  await disconnectZcode({ env });
  assert.deepEqual(await readLegacy(env), original, "disconnect leaves the user's file as it was");
});

test("a legacy file Lane created is removed on disconnect, not left empty", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  await disconnectZcode({ env });
  await assert.rejects(() => fs.readFile(zcodePaths(env).legacy, "utf8"), /ENOENT/,
    "a file the user never had does not survive as {}");
});

test("sync follows the catalogue into the older provider file too", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  await syncZcodeCatalog({ env, models: [{ id: "auto", name: "Auto", context: 128000 }, { id: "new", name: "New", context: 64000 }] });
  const legacy = await readLegacy(env);
  assert.deepEqual(Object.keys(legacy.provider.lane.models), ["auto", "new"]);
  assert.equal(legacy.provider.lane.models.auto.limit.context, 128000, "the window follows the account");
});

// ---- P4: the folder ZCode actually reads ----------------------------------

test("a data storage path moved in ZCode's settings is where the provider goes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-zcode-moved-"));
  const home = path.join(root, "home");
  const moved = path.join(root, "moved");
  const env = { LANE_DATA_DIR: path.join(root, "data"), HOME: home };
  await fs.mkdir(path.join(home, ".zcode", "v2"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".zcode", "v2", "setting.json"),
    JSON.stringify({ dataBaseDir: moved })
  );
  forgetZcodeDataDir();

  const paths = zcodePaths(env);
  assert.equal(paths.config, path.join(moved, ".zcode", "v2", "provider_config.json"));
  assert.equal(paths.home, path.join(home, ".zcode"), "skills and the CLI config stay under the home");

  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  const written = JSON.parse(await fs.readFile(paths.config, "utf8"));
  assert.equal(written.config.providerConfigRules.providerRules[0].providerId, "lane");
  forgetZcodeDataDir();
});

test("a data storage path that is not absolute is ignored", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-zcode-relative-"));
  const home = path.join(root, "home");
  const env = { LANE_DATA_DIR: path.join(root, "data"), HOME: home };
  await fs.mkdir(path.join(home, ".zcode", "v2"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".zcode", "v2", "setting.json"),
    JSON.stringify({ dataBaseDir: "relative/path" })
  );
  forgetZcodeDataDir();
  assert.equal(zcodePaths(env).config, path.join(home, ".zcode", "v2", "provider_config.json"));
  forgetZcodeDataDir();
});

test("a HOME the user set wins over USERPROFILE, as it does for ZCode", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-zcode-home-"));
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    HOME: path.join(root, "gitbash-home"),
    USERPROFILE: path.join(root, "profile")
  };
  forgetZcodeDataDir();
  assert.equal(
    zcodePaths(env).config,
    path.join(root, "gitbash-home", ".zcode", "v2", "provider_config.json")
  );
  forgetZcodeDataDir();
});

test("a relative HOME falls back to USERPROFILE", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-zcode-relhome-"));
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    HOME: "some/relative/place",
    USERPROFILE: path.join(root, "profile")
  };
  forgetZcodeDataDir();
  assert.equal(
    zcodePaths(env).config,
    path.join(root, "profile", ".zcode", "v2", "provider_config.json")
  );
  forgetZcodeDataDir();
});

// ---- P5: the choices the user made in ZCode ---------------------------------

test("a reconnect keeps the user's rename and their enabled switch", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  const config = zcodePaths(env).config;
  const doc = await readConfig(env);
  const rule = doc.config.providerConfigRules.providerRules.find((item) => item.providerId === "lane");
  rule.providerName = "我的 Lane";
  rule.enabled = false;
  await fs.writeFile(config, JSON.stringify(doc, null, 2));

  await connectZcode({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const after = await readConfig(env);
  const again = after.config.providerConfigRules.providerRules.find((item) => item.providerId === "lane");
  assert.equal(again.providerName, "我的 Lane", "the user's name survives");
  assert.equal(again.enabled, false, "a provider turned off stays off");
  assert.equal(again.config.api.baseUrl, "http://127.0.0.1:3427", "the address still follows the gateway");
});

test("a reconnect keeps settings the user added to Lane's provider", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  const config = zcodePaths(env).config;
  const doc = await readConfig(env);
  const rule = doc.config.providerConfigRules.providerRules.find((item) => item.providerId === "lane");
  rule.config.headers = { "x-trace": "on" };
  rule.config.keyLink = "https://example.test/keys";
  await fs.writeFile(config, JSON.stringify(doc, null, 2));

  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  const again = (await readConfig(env)).config.providerConfigRules.providerRules
    .find((item) => item.providerId === "lane");
  assert.deepEqual(again.config.headers, { "x-trace": "on" });
  assert.equal(again.config.keyLink, "https://example.test/keys");
});

test("an output limit the user typed into ZCode survives a sync", async () => {
  const { env } = await temp();
  await connectZcode({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [{ id: "hy3", name: "Hy3", context: 192000, output: 64000 }]
  });
  const config = zcodePaths(env).config;
  const doc = await readConfig(env);
  const rule = doc.config.modelConfigRules.providerModelRules.find((item) => item.modelId === "hy3");
  rule.config.optionSpecs.maxOutputTokens.max = 40000;
  await fs.writeFile(config, JSON.stringify(doc, null, 2));

  // The account's own limit is now higher, but the user said 40000.
  await syncZcodeCatalog({ env, models: [{ id: "hy3", name: "Hy3", context: 192000, output: 128000 }] });
  const after = (await readConfig(env)).config.modelConfigRules.providerModelRules
    .find((item) => item.modelId === "hy3");
  assert.equal(after.config.optionSpecs.maxOutputTokens.max, 40000);
});

test("Lane's own previous limit is replaced when the catalogue changes", async () => {
  const { env } = await temp();
  await connectZcode({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [{ id: "hy3", name: "Hy3", context: 192000, output: 64000 }]
  });
  // Nobody edited anything: the 64000 in the file is Lane's own old value.
  await syncZcodeCatalog({ env, models: [{ id: "hy3", name: "Hy3", context: 192000, output: 128000 }] });
  const after = (await readConfig(env)).config.modelConfigRules.providerModelRules
    .find((item) => item.modelId === "hy3");
  assert.equal(after.config.optionSpecs.maxOutputTokens.max, 128000);
});

// ---- P7: a provider pointed at another machine ------------------------------

test("a provider pointed at another machine keeps its address and key", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  const config = zcodePaths(env).config;
  const doc = await readConfig(env);
  const rule = doc.config.providerConfigRules.providerRules.find((item) => item.providerId === "lane");
  rule.config.api.baseUrl = "http://192.168.1.9:3426";
  rule.config.access.apiKey = "nas-key-not-a-credential";
  await fs.writeFile(config, JSON.stringify(doc, null, 2));

  await syncZcodeCatalog({ env, models: [{ id: "auto", name: "Auto", context: 256000 }] });
  const again = (await readConfig(env)).config.providerConfigRules.providerRules
    .find((item) => item.providerId === "lane");
  assert.equal(again.config.api.baseUrl, "http://192.168.1.9:3426", "the remote address stays");
  assert.equal(again.config.access.apiKey, "nas-key-not-a-credential", "and so does its key");
  assert.deepEqual(again.config.personalModelIds, ["auto"], "the models still update");
});

test("a provider pointed back at loopback follows the gateway again", async () => {
  const { env } = await temp();
  await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  const config = zcodePaths(env).config;
  const doc = await readConfig(env);
  const rule = doc.config.providerConfigRules.providerRules.find((item) => item.providerId === "lane");
  rule.config.api.baseUrl = "http://127.0.0.1:9999";
  await fs.writeFile(config, JSON.stringify(doc, null, 2));

  await connectZcode({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const again = (await readConfig(env)).config.providerConfigRules.providerRules
    .find((item) => item.providerId === "lane");
  assert.equal(again.config.api.baseUrl, "http://127.0.0.1:3427");
});

// ---- P3: no restart is asked for -------------------------------------------

test("neither a connect nor a disconnect asks for a restart", async () => {
  const { env } = await temp();
  const on = await connectZcode({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => MODELS });
  assert.notEqual(on.restartRequired, true, "ZCode 3.14 on re-reads the file while it runs");
  const off = await disconnectZcode({ env });
  assert.notEqual(off.restartRequired, true);
});
