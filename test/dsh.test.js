import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import {
  connectDsh,
  disconnectDsh,
  dshStatus,
  dshPatchPath,
  dshProfiles,
  syncDshCatalog
} from "../src/agents/dsh.js";
import { readAgentKeys } from "../src/agent-keys.js";

/**
 * DeepSeek Harness loads the active profile's Cordis patch layer, not
 * ~/.dsh/settings.yaml — that file is an import source from earlier releases,
 * renamed to .imported once read. A provider written there is inert, which is
 * how a hand-written config kept failing. These pin the real target.
 */

async function temp() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-dsh-"));
  return { root, env: { DSH_HOME: path.join(root, ".dsh"), LANE_DATA_DIR: path.join(root, "data") } };
}

// This machine's real patch layer, trimmed: the user's own entries, their
// comments, and the default-model entry pointing at Lane.
const USER_PATCH = `# Your patch layer for this dsh profile.
- id: ui-theme
  name: "@deepseek-ai/dsh-client-ui-theme"
  config:
    preference: light
    fontSize: 16
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: lane
    model: deepseek-v4.1-flash
    reasoningEffort: high
- id: permission
  name: "@deepseek-ai/dsh-permission-presets"
  config:
    defaultPreset: workspace-write
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      lane:
        displayName: Lane
        api: openai-completions
        baseURL: http://127.0.0.1:3427/v1
        models:
          - id: deepseek-v4.1-flash
            name: DeepSeek-V4.1-Flash
`;

const MODELS = [
  { id: "auto", name: "Auto", efforts: ["low", "high", "max"] },
  { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", efforts: ["low", "high", "max"] },
  { id: "glm-5.2", name: "GLM-5.2", efforts: ["high", "xhigh"] }
];

async function writePatch(env, text = USER_PATCH) {
  await fs.mkdir(path.dirname(dshPatchPath(env)), { recursive: true });
  await fs.writeFile(dshPatchPath(env), text);
}

/** Lane's model rows as dsh reads them, by id. */
async function laneRows(env) {
  const doc = yaml.load(await fs.readFile(dshPatchPath(env), "utf8"));
  const lane = doc.find((entry) => entry.id === "llm-pi-ai")?.config?.providers?.lane;
  return Object.fromEntries((lane?.models || []).map((model) => [model.id, model]));
}

test("it writes the profile's patch layer, not the inert settings.yaml", async () => {
  const { env } = await temp();
  await writePatch(env);
  const result = await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  assert.equal(result.connected, true);
  assert.match(dshPatchPath(env), /profiles[\\/]desktop[\\/]cordis\.patch\.yml$/);
  // Nothing is written to the file the harness does not read.
  await assert.rejects(() => fs.access(path.join(env.DSH_HOME, "settings.yaml")), /ENOENT/);
});

test("each model declares the thinking levels dsh actually reads", async () => {
  // `llm-pi-ai` reads `reasoningEfforts`, a map from dsh's level to the effort
  // sent to the gateway — not a `reasoning.efforts` list. A model with no map
  // offers no level, and dsh refuses every effort before sending a request.
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  assert.match(text, /- id: deepseek-v4\.1-flash\n\s+name: DeepSeek-V4\.1-Flash\n\s+reasoningEfforts:\n\s+low: low\n\s+high: high\n\s+max: max/);
  assert.doesNotMatch(text, /reasoning:\n\s+efforts:/);
});

test("the default model's effort is one the model accepts", async () => {
  const { env } = await temp();
  await writePatch(env);
  const result = await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  assert.equal(result.defaultModel.id, "deepseek-v4.1-flash");
  assert.equal(result.defaultModel.effort, "high", "the requested effort is supported, so it is kept");
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  const at = text.indexOf("- id: agent-default-model");
  assert.match(text.slice(at, at + 240), /reasoningEffort: high/);
});

test("a supported effort is kept exactly as the file asked", async () => {
  // The user asked for "high" and the model declares it: rewriting it to the
  // model's last level would change a choice they made on purpose.
  const { env } = await temp();
  await writePatch(env, USER_PATCH.replace("model: deepseek-v4.1-flash", "model: glm-5.2"));
  const result = await connectDsh({
    env,
    gateway: "http://127.0.0.1:3427",
    providerModels: async () => [{ id: "glm-5.2", name: "GLM-5.2", efforts: ["high", "xhigh"] }]
  });
  assert.equal(result.defaultModel.effort, "high");
});

test("a default effort the model cannot take is replaced, not preserved", async () => {
  // The reported failure, in miniature: the file asks for "high" and the
  // model declares only low/max, so the harness refuses before sending.
  const { env } = await temp();
  await writePatch(env, USER_PATCH.replace("model: deepseek-v4.1-flash", "model: hy3-x"));
  const result = await connectDsh({
    env,
    gateway: "http://127.0.0.1:3427",
    providerModels: async () => [{ id: "hy3-x", name: "Hy3 (X)", efforts: ["low", "max"] }]
  });
  assert.equal(result.defaultModel.effort, "max", "falls back to a level the model declares");
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  assert.match(text, /reasoningEffort: max/);
});

test("the user's other entries, comments and order survive", async () => {
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  assert.match(text, /^# Your patch layer for this dsh profile\.$/m);
  assert.match(text, /fontSize: 16/);
  assert.match(text, /defaultPreset: workspace-write/);
  const order = ["ui-theme", "agent-default-model", "permission", "llm-pi-ai"].map((id) => text.indexOf(`- id: ${id}`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.equal((text.match(/- id: llm-pi-ai/g) || []).length, 1);
});

test("reconnecting refreshes in place", async () => {
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  await connectDsh({
    env,
    gateway: "http://127.0.0.1:3427",
    providerModels: async () => [{ id: "hy3", name: "Hy3", efforts: ["low", "high"] }]
  });
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  assert.equal((text.match(/^ {6}lane: # lane$/gm) || []).length, 1);
  assert.doesNotMatch(text, /- id: auto/);
  assert.match(text, /- id: hy3/);
});

test("a patch layer without llm-pi-ai gains the entry", async () => {
  const { env } = await temp();
  await writePatch(env, "- id: ui-theme\n  config:\n    preference: dark\n");
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  assert.match(text, /- id: ui-theme/);
  assert.match(text, /- id: llm-pi-ai/);
  assert.match(text, /lane:/);
});

test("disconnect removes only Lane's provider", async () => {
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const off = await disconnectDsh({ env });
  assert.equal(off.changed, true);
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  assert.doesNotMatch(text, /^ {6}lane: # lane$/m);
  assert.match(text, /- id: ui-theme/);
  assert.match(text, /- id: permission/);
  await assert.rejects(() => fs.access(path.join(env.DSH_HOME, ".credentials.yaml")), /ENOENT/);
});

test("status reads the patch layer", async () => {
  const { env } = await temp();
  await writePatch(env);
  assert.equal((await dshStatus({ env })).connected, true, "the user's own lane entry counts as connected");
  await disconnectDsh({ env });
  assert.equal((await dshStatus({ env })).connected, false);
});

test("a model name with YAML punctuation is quoted", async () => {
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => [{ id: "x", name: "A: B # C" }] });
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  // The name dsh shows carries the provider, so the punctuation that makes
  // YAML guess still has to be quoted.
  assert.match(text, /name: "A: B # C·workbuddy"/);
});

test("a row's name carries the provider that serves the model", async () => {
  // Two upstreams publish GLM-5.3, and dsh's picker shows the name alone: the
  // suffix is the only thing that tells the two rows apart.
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({
    env,
    gateway: "http://127.0.0.1:3427",
    providerModels: async () => [
      { id: "glm-5.3", name: "GLM-5.3", owned_by: "workbuddy" },
      { id: "trae:glm-5.3", name: "GLM-5.3", owned_by: "trae" }
    ]
  });
  const rows = await laneRows(env);
  assert.equal(rows["glm-5.3"].name, "GLM-5.3·workbuddy");
  assert.equal(rows["trae:glm-5.3"].name, "GLM-5.3·trae");
});

test("models declare their window, output and vision input", async () => {
  // dsh otherwise takes every model for 128K, 16K out and text-only: vision
  // uploads fail and its compaction threshold leaves no room to compact.
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({
    env,
    gateway: "http://127.0.0.1:3427",
    providerModels: async () => [
      { id: "see", name: "See", context: 1000000, output: 128000, image: true, efforts: ["none", "low", "high"] }
    ]
  });
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  assert.match(text, /- id: see\n\s+name: See·workbuddy\n\s+contextWindow: 1000000\n\s+maxTokens: 128000\n\s+input: \[text, image\]\n\s+reasoningEfforts:\n\s+off: none\n\s+low: low\n\s+high: high/);
});

test("a vendor output limit near the window leaves room to compact", async () => {
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({
    env,
    gateway: "http://127.0.0.1:3427",
    providerModels: async () => [{ id: "big", name: "Big", context: 100000, output: 100000 }]
  });
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  assert.match(text, /contextWindow: 100000\n\s+maxTokens: 25000/);
});

/**
 * What the user sets on one of Lane's rows in dsh's Models page must outlive
 * a sync. magpie inserts its block once and never rewrites it, so a ticked
 * Image box or a turned-on Reasoning switch stays; Lane rewrites its block
 * on every catalogue change (startup, a model toggled on the 模型 page, an
 * account switch), and a rewrite that rebuilt every row from the catalogue
 * put each row back the way Lane first wrote it — so the user had to make
 * the same ticks again and again. The rewrite merges the file's row with the
 * catalogue's instead, field by field.
 */
const TICKED = [
  { id: "plain", name: "Plain", context: 1000000, output: 64000 },
  { id: "sees", name: "Sees", context: 1000000, output: 64000, image: true, efforts: ["low", "high", "max"] }
];

test("a tick the user makes in dsh's Models page survives the next sync", async () => {
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => TICKED });
  // The catalogue says nothing about image or levels for `plain`; the user
  // does, ticking Image and turning the Reasoning switch on, and the page
  // writes it in its own style: a block sequence, and a valueless `off`.
  let text = await fs.readFile(dshPatchPath(env), "utf8");
  text = text.replace(
    /(- id: plain\n\s+name: Plain·workbuddy\n)/,
    "$1            input:\n              - text\n              - image\n            reasoningEfforts:\n              off:\n              low: low\n              medium: medium\n              high: high\n"
  );
  await fs.writeFile(dshPatchPath(env), text);

  const result = await syncDshCatalog({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => TICKED });
  assert.equal(result.changed, true, "the sync rewrote the block");
  const rows = await laneRows(env);
  assert.deepEqual(rows.plain.input, ["text", "image"], "the ticked Image box stays");
  assert.deepEqual(rows.plain.reasoningEfforts, { off: null, low: "low", medium: "medium", high: "high" }, "the levels stay");
  assert.deepEqual(rows.sees.reasoningEfforts, { low: "low", high: "high", max: "max" }, "an untouched row is as the catalogue says");
});

test("a switch the user turns off stays off", async () => {
  // The page deletes `reasoningEfforts` when its switch is turned off, which
  // is also how a model that never had levels looks; the row is told apart by
  // what the catalogue said when Lane last wrote it.
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => TICKED });
  let text = await fs.readFile(dshPatchPath(env), "utf8");
  text = text.replace(/\n\s+reasoningEfforts:\n\s+low: low\n\s+high: high\n\s+max: max/, "");
  await fs.writeFile(dshPatchPath(env), text);
  // The user unticks Image on the same row: the page writes the list that is left.
  await fs.writeFile(dshPatchPath(env), (await fs.readFile(dshPatchPath(env), "utf8")).replace("input: [text, image]", "input: [text]"));

  await syncDshCatalog({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => TICKED });
  const rows = await laneRows(env);
  assert.equal(rows.sees.reasoningEfforts, undefined, "reasoning stays off");
  assert.deepEqual(rows.sees.input, ["text"], "text-only stays text-only");
});

test("an untouched row still follows the catalogue", async () => {
  // The merge is not "the file wins": a row the user left alone takes the
  // catalogue's facts, so a plugin update's new level still arrives.
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => TICKED });
  await syncDshCatalog({
    env,
    gateway: "http://127.0.0.1:3427",
    providerModels: async () => TICKED.map((model) => model.id === "sees"
      ? { ...model, name: "Sees v2", context: 900000, efforts: ["low", "xhigh", "max"] }
      : model)
  });
  const rows = await laneRows(env);
  assert.equal(rows.sees.name, "Sees v2·workbuddy");
  assert.equal(rows.sees.contextWindow, 900000);
  assert.deepEqual(rows.sees.reasoningEfforts, { low: "low", xhigh: "xhigh", max: "max" }, "the new level arrives");
});

test("a row dsh's page re-serialized in its own style is still recognised as untouched", async () => {
  // The page drops the quotes Lane puts around a colon-bearing id and writes
  // `input:` as a block sequence; that is a save, not an edit.
  const { env } = await temp();
  await writePatch(env);
  const models = [{ id: "trae:x-1", name: "X (One)", context: 1000000, output: 64000, image: true, efforts: ["low", "xhigh"] }];
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => models });
  const resaved = (await fs.readFile(dshPatchPath(env), "utf8"))
    .replace('- id: "trae:x-1"', "- id: trae:x-1")
    .replace("input: [text, image]", "input:\n              - text\n              - image");
  assert.notEqual(resaved, await fs.readFile(dshPatchPath(env), "utf8"), "the re-save is in the text");
  await fs.writeFile(dshPatchPath(env), resaved);

  await syncDshCatalog({
    env,
    gateway: "http://127.0.0.1:3427",
    providerModels: async () => [{ ...models[0], name: "X (One) v2" }]
  });
  const rows = await laneRows(env);
  assert.equal(rows["trae:x-1"].name, "X (One) v2·workbuddy", "an untouched field is refreshed");
  assert.deepEqual(rows["trae:x-1"].input, ["text", "image"], "the block sequence is read as the list it is");
});

test("a model new to the catalogue is on by default", async () => {
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => TICKED });
  // The user's ticks on one row say nothing about the next model's.
  await syncDshCatalog({
    env,
    gateway: "http://127.0.0.1:3427",
    providerModels: async () => [...TICKED, { id: "new", name: "New", context: 500000, output: 32000, image: true, efforts: ["high"] }]
  });
  const rows = await laneRows(env);
  assert.deepEqual(rows.new.input, ["text", "image"]);
  assert.deepEqual(rows.new.reasoningEfforts, { high: "high" });
});

test("a sync that reads no catalogue keeps the record it merges against", async () => {
  // An empty catalogue is a failed read, not every model losing everything.
  // Wiping the record would make the next sync take the user's rows for
  // Lane's own, and refresh them from the catalogue.
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => TICKED });
  const recorded = JSON.parse(await fs.readFile(path.join(env.LANE_DATA_DIR, "wiring.json"), "utf8")).dsh.catalogue;
  assert.deepEqual(Object.keys(recorded), ["plain", "sees"]);
  assert.equal(recorded.sees.reasoningEfforts.max, "max");

  await syncDshCatalog({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => [] });
  const kept = JSON.parse(await fs.readFile(path.join(env.LANE_DATA_DIR, "wiring.json"), "utf8")).dsh.catalogue;
  assert.deepEqual(kept, recorded);
});

test("the key goes into both stores dsh reads, and disconnect restores a user key", async () => {
  const { env } = await temp();
  await writePatch(env);
  const creds = path.join(env.DSH_HOME, ".credentials.yaml");
  await fs.mkdir(env.DSH_HOME, { recursive: true });
  await fs.writeFile(creds, "version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-mine\n  LANE_GATEWAY_KEY: sk-theirs\n");
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const key = (await readAgentKeys(env)).dsh;
  assert.match(await fs.readFile(creds, "utf8"), new RegExp(`LANE_GATEWAY_KEY: ${key}`));
  assert.match(await fs.readFile(creds, "utf8"), /DEEPSEEK_API_KEY: sk-mine/);
  assert.match(await fs.readFile(path.join(env.DSH_HOME, ".env"), "utf8"), new RegExp(`LANE_GATEWAY_KEY=${key}`));
  const patch = await fs.readFile(dshPatchPath(env), "utf8");
  assert.match(patch, /apiKeyEnv: LANE_GATEWAY_KEY/);
  assert.match(patch, /streamIdleTimeoutMs: 600000/);

  await disconnectDsh({ env });
  const after = await fs.readFile(creds, "utf8");
  assert.match(after, /LANE_GATEWAY_KEY: sk-theirs/, "the user's key comes back");
  assert.doesNotMatch(after, new RegExp(key));
});

test("every existing profile is wired, and a sync repairs drift without moving the start", async () => {
  const { env } = await temp();
  const template = "# Your patch layer for this dsh profile.\n[]\n";
  for (const name of ["desktop", "web", "work"]) {
    const file = path.join(env.DSH_HOME, "profiles", name, "cordis.patch.yml");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, template);
  }
  assert.deepEqual((await dshProfiles(env)).map((p) => p.name), ["web", "desktop", "work"]);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  for (const name of ["desktop", "web", "work"]) {
    const text = await fs.readFile(path.join(env.DSH_HOME, "profiles", name, "cordis.patch.yml"), "utf8");
    assert.match(text, /lane: # lane/, `${name} has Lane's provider`);
    assert.match(text, /provider: lane/, `${name} starts on Lane`);
  }

  // A dsh Models-page save rewrites the file in its own style: stale models,
  // the user's own route beside Lane's, and a start they picked in dsh.
  const web = path.join(env.DSH_HOME, "profiles", "web", "cordis.patch.yml");
  let text = await fs.readFile(web, "utf8");
  text = text.replace("- id: deepseek-v4.1-flash", "- id: gone-model");
  text = `${text.replace(/\s*$/, "")}\n      mine:\n        displayName: Mine\n        api: openai-completions\n        baseURL: https://mine.example/v1\n        models: [{ id: m1 }]\n`;
  await fs.writeFile(web, text);
  await syncDshCatalog({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const after = await fs.readFile(web, "utf8");
  assert.doesNotMatch(after, /gone-model/);
  assert.match(after, /deepseek-v4.1-flash/);
  assert.match(after, /mine:/, "the user's own route stays");
  assert.match(after, /provider: lane/, "the user's start stays");
});

test("status reports a key missing from dsh's store", async () => {
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  assert.deepEqual((await dshStatus({ env })).drift, []);
  await fs.rm(path.join(env.DSH_HOME, ".credentials.yaml"), { force: true });
  const status = await dshStatus({ env });
  assert.equal(status.connected, true);
  assert.match(status.drift.join(" "), /key is missing/);
});

/**
 * A fresh profile ships as a comment header over an empty sequence (`[]`).
 * Appending an entry after it produced two YAML documents in one file, which
 * dsh refuses to parse — so the layer was ignored whole and no provider
 * existed, however healthy the switch looked. The tests above only matched
 * substrings, so nothing caught it. These parse the result the way dsh does.
 */
test("a fresh profile template becomes one valid YAML document", async () => {
  const { env } = await temp();
  await writePatch(env, "# Your patch layer for this dsh profile.\n[]\n");
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  const doc = yaml.load(text);
  assert.ok(Array.isArray(doc), "one sequence document, not two");
  const pi = doc.find((entry) => entry.id === "llm-pi-ai");
  assert.ok(pi, "the provider entry is there");
  assert.equal(pi.config.providers.lane.baseURL, "http://127.0.0.1:3427/v1");
  assert.equal(pi.config.providers.lane.apiKeyEnv, "LANE_GATEWAY_KEY");
  assert.match(text, /^# Your patch layer for this dsh profile\.$/m, "the header survives");
});

test("every shape of patch layer yields valid YAML after connect and disconnect", async () => {
  const shapes = {
    "empty file": "",
    "no llm-pi-ai entry": "- id: ui-theme\n  config:\n    preference: dark\n",
    "entry without providers": "- id: llm-pi-ai\n  name: \"@deepseek-ai/dsh-llm-pi-ai\"\n  config:\n    other: 1\n",
    "providers left null": "- id: llm-pi-ai\n  config:\n    providers:\n- id: ui-theme\n  config:\n    x: 1\n"
  };
  for (const [name, text] of Object.entries(shapes)) {
    const { env } = await temp();
    await writePatch(env, text);
    await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
    const doc = yaml.load(await fs.readFile(dshPatchPath(env), "utf8"));
    assert.ok(Array.isArray(doc), `${name}: connect writes one document`);
    const pi = doc.find((entry) => entry.id === "llm-pi-ai");
    assert.ok(pi?.config?.providers?.lane, `${name}: Lane's provider is present`);
    assert.equal((await fs.readFile(dshPatchPath(env), "utf8")).match(/providers:/g).length, 1, `${name}: one providers key`);

    await disconnectDsh({ env });
    const after = yaml.load(await fs.readFile(dshPatchPath(env), "utf8"));
    assert.ok(Array.isArray(after), `${name}: disconnect writes one document`);
    const left = after.find((entry) => entry.id === "llm-pi-ai");
    assert.ok(!left || !left.config?.providers?.lane, `${name}: Lane's provider is gone`);
    if (left?.config) assert.deepEqual(left.config.providers ?? {}, {}, `${name}: an emptied providers is the empty dict, not null`);
  }
});

/**
 * The switch could not be turned off on a machine whose wiring.json had lost
 * its `dsh` record while an older connector's provider blocks remained in the
 * web and headless profiles: status read "connected" from files a disconnect
 * never visited. The files, not the record, are the truth.
 */
test("connect writes the compaction policy, and disconnect takes it back", async () => {
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });

  const text = await fs.readFile(dshPatchPath(env), "utf8");
  const doc = yaml.load(text);
  const row = doc.find((entry) => entry.id === "compaction-basic");
  assert.ok(row, "the policy row is written");
  assert.equal(row.name, "@deepseek-ai/dsh-compaction-basic");
  // Lane asks dsh to condense earlier than its 0.8 default, which on a 1M
  // window would not start until ~800k tokens were already in the request.
  assert.equal(row.config.thresholdRatio, 0.6);
  // Only the trigger moves: retention and the summary cap stay dsh's own.
  assert.deepEqual(Object.keys(row.config), ["thresholdRatio"], "no other field is restated");

  await disconnectDsh({ env });
  const after = yaml.load(await fs.readFile(dshPatchPath(env), "utf8"));
  assert.equal(after.find((entry) => entry.id === "compaction-basic"), undefined,
    "Lane's policy leaves with the provider it was written for");
});

test("a compaction policy the user wrote is left exactly as it is", async () => {
  const { env } = await temp();
  // No Lane mark: this is the user's own choice about when to compact.
  const own = "- id: compaction-basic\n  name: \"@deepseek-ai/dsh-compaction-basic\"\n  config:\n    thresholdRatio: 0.9\n";
  await writePatch(env, `${USER_PATCH}${own}`);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });

  const doc = yaml.load(await fs.readFile(dshPatchPath(env), "utf8"));
  const rows = doc.filter((entry) => entry.id === "compaction-basic");
  assert.equal(rows.length, 1, "no second row is appended");
  assert.equal(rows[0].config.thresholdRatio, 0.9, "the user's ratio survives");

  await disconnectDsh({ env });
  const after = yaml.load(await fs.readFile(dshPatchPath(env), "utf8"));
  assert.equal(after.find((entry) => entry.id === "compaction-basic")?.config?.thresholdRatio, 0.9,
    "disconnect leaves a policy Lane did not write");
});

test("a changed ratio is rewritten in place rather than duplicated", async () => {
  const { env } = await temp();
  await writePatch(env);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const first = await fs.readFile(dshPatchPath(env), "utf8");
  // A second connect and a catalogue sync both rewrite the layer; neither may
  // leave a second policy row behind (a duplicate id is a YAML error).
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  await syncDshCatalog({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  assert.equal(text.match(/- id: compaction-basic/g).length, 1, "exactly one policy row");
  assert.ok(Array.isArray(yaml.load(text)), "still one valid document");
  assert.equal(text, first, "an unchanged policy rewrites to the same bytes");
});

test("the compaction policy lands in a fresh profile template too", async () => {
  const { env } = await temp();
  await writePatch(env, "# header\n[]\n");
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const text = await fs.readFile(dshPatchPath(env), "utf8");
  const doc = yaml.load(text);
  assert.ok(Array.isArray(doc), "one document, not two");
  assert.ok(doc.find((entry) => entry.id === "compaction-basic"), "the policy is present");
  assert.match(text, /^# header$/m, "the template's comment header survives");
});

test("disconnect clears Lane from profiles no record remembers", async () => {
  const { env } = await temp();
  const stale = "- id: llm-pi-ai\n  config:\n    providers:\n      lane:\n        displayName: Lane\n";
  for (const name of ["web", "headless"]) {
    const file = path.join(env.DSH_HOME, "profiles", name, "cordis.patch.yml");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, stale);
  }
  await writePatch(env, "# header\n[]\n");
  // No connect ran, so wiring.json holds nothing about dsh at all.
  assert.equal((await dshStatus({ env })).connected, true, "the stale blocks read as connected");

  const off = await disconnectDsh({ env });
  assert.equal(off.changed, true);
  const status = await dshStatus({ env });
  assert.equal(status.connected, false, "the switch can now go off");
  assert.deepEqual(status.wired, []);
  for (const name of ["web", "headless"]) {
    const text = await fs.readFile(path.join(env.DSH_HOME, "profiles", name, "cordis.patch.yml"), "utf8");
    assert.doesNotMatch(text, /lane:/, `${name} no longer routes to Lane`);
    assert.ok(Array.isArray(yaml.load(text)), `${name} is still valid YAML`);
  }
});

test("a disconnect followed by a connect round-trips without a duplicate providers key", async () => {
  // A disconnect writes `providers: {}` so an emptied layer stays valid YAML.
  // A connect that did not recognise that spelling appended a second
  // `providers:` key — a duplicate mapping key, which YAML refuses, so the
  // whole layer was dropped by dsh.
  const { env } = await temp();
  await writePatch(env, "# header\n[]\n");
  for (let round = 0; round < 3; round += 1) {
    await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
    const text = await fs.readFile(dshPatchPath(env), "utf8");
    const doc = yaml.load(text);
    const pi = doc.find((entry) => entry.id === "llm-pi-ai");
    assert.ok(pi?.config?.providers?.lane, `round ${round}: Lane's provider is present`);
    assert.equal((text.match(/providers:/g) || []).length, 1, `round ${round}: one providers key`);
    await disconnectDsh({ env });
    assert.ok(Array.isArray(yaml.load(await fs.readFile(dshPatchPath(env), "utf8"))), `round ${round}: valid after disconnect`);
  }
});

test("a generated key is never stashed as the user's own", async () => {
  const { env } = await temp();
  await writePatch(env, "# header\n[]\n");
  const creds = path.join(env.DSH_HOME, ".credentials.yaml");
  const generated = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  await fs.writeFile(creds, `version: 1\nrefs:\n  LANE_GATEWAY_KEY: ${generated}\n  DEEPSEEK_API_KEY: sk-theirs\n`);
  await connectDsh({ env, gateway: "http://127.0.0.1:3427", providerModels: async () => MODELS });
  const state = JSON.parse(await fs.readFile(path.join(env.LANE_DATA_DIR, "wiring.json"), "utf8"));
  assert.equal(state.dsh?.previousKey, undefined, "a stale generated key is replaced, not restored");
  await disconnectDsh({ env });
  const after = await fs.readFile(creds, "utf8");
  assert.doesNotMatch(after, /LANE_GATEWAY_KEY/, "the stale key goes");
  assert.match(after, /DEEPSEEK_API_KEY: sk-theirs/, "the user's other key stays");
});
