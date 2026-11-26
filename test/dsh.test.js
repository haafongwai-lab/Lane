import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
  assert.match(text, /name: "A: B # C"/);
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
  assert.match(text, /- id: see\n\s+name: See\n\s+contextWindow: 1000000\n\s+maxTokens: 128000\n\s+input: \[text, image\]\n\s+reasoningEfforts:\n\s+off: none\n\s+low: low\n\s+high: high/);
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
