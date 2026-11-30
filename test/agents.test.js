import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readState } from "../src/agents/store.js";
import { connectCodex, disconnectCodex, syncCodexCatalog } from "../src/agents/codex.js";
import {
  connectClaudeDesktop,
  disconnectClaudeDesktop,
  syncClaudeDesktop
} from "../src/agents/claude-desktop.js";
import { installWindowsTask } from "../src/windows-task.js";

async function temp() {
  return fs.mkdtemp(path.join(os.tmpdir(), "lane-test-"));
}

test("Codex connect is reversible", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CODEX_CONFIG: path.join(root, "codex", "config.toml")
  };
  await fs.mkdir(path.dirname(env.LANE_CODEX_CONFIG), { recursive: true });
  await fs.writeFile(env.LANE_CODEX_CONFIG, 'model = "gpt-5"\napproval_policy = "on-request"\n');

  await connectCodex({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [{
      id: "auto",
      name: "Auto",
      context: 168000,
      efforts: ["low", "high"]
    }]
  });
  const wired = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  assert.match(wired, /^model_provider = "lane"/m);
  assert.match(wired, /^model_catalog_json = "lane-models.json"/m);
  assert.match(wired, /\[model_providers\.lane\]/);
  assert.match(wired, /base_url = "http:\/\/127\.0\.0\.1:3426\/v1"/);
  assert.match(wired, /supports_websockets = false/);
  const catalogPath = path.join(root, "codex", "lane-models.json");
  const model = JSON.parse(await fs.readFile(catalogPath, "utf8")).models[0];
  assert.equal(model.slug, "auto");
  assert.equal(model.default_reasoning_level, "high");
  assert.deepEqual(model.supported_reasoning_levels, [
    { effort: "low", description: "Fast responses with lighter reasoning" },
    { effort: "high", description: "Greater reasoning depth for complex problems" }
  ]);
  assert.equal(model.supports_reasoning_summaries, true);
  assert.ok(model.supported_reasoning_levels.every((level) => level.description));
  assert.deepEqual(model.input_modalities, ["text"], "a text-only model stays text-only");

  await fs.writeFile(catalogPath, '{"models":[]}\n');
  assert.equal((await syncCodexCatalog({
    env,
    models: [{ id: "auto", name: "Auto", context: 168000, efforts: ["low", "high"] }]
  })).changed, true);
  assert.equal(
    JSON.parse(await fs.readFile(catalogPath, "utf8")).models[0].default_reasoning_level,
    "high"
  );

  await disconnectCodex({ env });
  const restored = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  assert.doesNotMatch(restored, /^model_provider/m);
  assert.doesNotMatch(restored, /^model_catalog_json/m);
  // The provider table stays, as magpie's codexIn does: a thread started on
  // Lane is listed by that provider and cannot be reopened without it.
  assert.match(restored, /\[model_providers\.lane\]/);
  assert.match(restored, /approval_policy = "on-request"/);
});

test("Codex catalog advertises image input for vision models", async () => {
  // Codex decides whether to send images at all from input_modalities. A
  // hard-coded ["text"] meant a vision model never got the attached picture.
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CODEX_CONFIG: path.join(root, "codex", "config.toml")
  };
  await fs.mkdir(path.dirname(env.LANE_CODEX_CONFIG), { recursive: true });
  await connectCodex({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [
      { id: "vision", name: "Vision", image: true },
      { id: "modal", name: "Modal", modalities: { input: ["text", "image"] } },
      { id: "plain", name: "Plain" }
    ]
  });
  const catalogPath = path.join(root, "codex", "lane-models.json");
  const models = JSON.parse(await fs.readFile(catalogPath, "utf8")).models;
  const byId = Object.fromEntries(models.map((model) => [model.slug, model]));
  assert.deepEqual(byId.vision.input_modalities, ["text", "image"]);
  assert.deepEqual(byId.modal.input_modalities, ["text", "image"], "the modalities spelling works too");
  assert.deepEqual(byId.plain.input_modalities, ["text"]);
});

test("a CRLF config.toml survives a connect and disconnect byte for byte", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CODEX_CONFIG: path.join(root, "codex", "config.toml")
  };
  await fs.mkdir(path.dirname(env.LANE_CODEX_CONFIG), { recursive: true });
  const crlf = String.fromCharCode(13) + String.fromCharCode(10);
  const before = ['model = "gpt-5"', 'approval_policy = "on-request"', ""].join(crlf);
  await fs.writeFile(env.LANE_CODEX_CONFIG, before);

  await connectCodex({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [{ id: "auto", name: "Auto", context: 168000 }]
  });
  const wired = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  assert.match(wired, /^model_provider = "lane"\r$/m, "the added keys carry the file's own CRLF");

  await disconnectCodex({ env });
  const after = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  // Only the top-level keys are undone; the provider table, with the file's
  // own CRLF, stays for threads started on it.
  assert.doesNotMatch(after, /^model_provider/m);
  assert.doesNotMatch(after, /^model_catalog_json/m);
  assert.match(after, /\[model_providers\.lane\]/);
  assert.ok(!/(?<!\r)\n/.test(after), "no LF-only line was introduced");
  assert.ok(after.startsWith(before), "the user's original lines are untouched");
});

test("a quoted [model_providers.\"lane\"] table is replaced, not duplicated", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CODEX_CONFIG: path.join(root, "codex", "config.toml")
  };
  await fs.mkdir(path.dirname(env.LANE_CODEX_CONFIG), { recursive: true });
  const original = [
    'model = "gpt-5"',
    "",
    '[model_providers."lane"]',
    'name = "user lane"',
    'base_url = "http://127.0.0.1:9999/v1"',
    'wire_api = "responses"',
    "",
    "[model_providers.other]",
    'base_url = "http://127.0.0.1:9000/v1"',
    ""
  ].join("\n");
  await fs.writeFile(env.LANE_CODEX_CONFIG, original);

  await connectCodex({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [{ id: "auto", name: "Auto", context: 168000 }]
  });
  const wired = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  const laneTables = (wired.match(/\[model_providers\.(?:"lane"|lane)\]/g) || []).length;
  assert.equal(laneTables, 1, "exactly one lane table after connect");
  assert.doesNotMatch(wired, /127\.0\.0\.1:9999/, "the user's old table content is gone");
  assert.match(wired, /base_url = "http:\/\/127\.0\.0\.1:3426\/v1"/);

  await disconnectCodex({ env });
  const restored = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  assert.equal(
    (restored.match(/\[model_providers\.(?:"lane"|lane)\]/g) || []).length,
    1,
    "still exactly one Lane table"
  );
  assert.doesNotMatch(restored, /127\.0\.0\.1:9999/, "the old table is not restored");
  assert.match(restored, /\[model_providers\.other\]/);
});

test("the Codex catalog tells the model how to stay legible, without naming a vendor", async () => {
  // The catalog's base_instructions REPLACES Codex's own prompt, so a
  // placeholder here silently deletes every behavioural rule -- measured:
  // the model then ran tool after tool without explaining itself.
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CODEX_CONFIG: path.join(root, "codex", "config.toml")
  };
  await fs.mkdir(path.dirname(env.LANE_CODEX_CONFIG), { recursive: true });
  await connectCodex({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [{ id: "auto", name: "Auto", context: 168000, efforts: ["low", "high"] }]
  });
  const catalog = JSON.parse(await fs.readFile(path.join(root, "codex", "lane-models.json"), "utf8"));
  const text = catalog.models[0].base_instructions;

  // It has to say the thing that was missing.
  assert.match(text, /before a group of related tool calls/i);
  assert.match(text, /final answer/i);
  // An update must not be read as the end of the turn: three turns in one
  // session ended after a 37-55 character status note, with no further tool
  // call, because the earlier wording ("do not stay silent for more than
  // about a minute") gave the model a reason to stop and report.
  assert.match(text, /update is a status note, never the end of the turn/i);
  assert.match(text, /after writing one,\s*continue with the next tool call/i);
  assert.match(text, /running\s*long is not a reason to end it/i);
  assert.doesNotMatch(text, /do not stay silent for more than about a minute/i);
  // It must not be the placeholder that caused the silence.
  assert.notEqual(text, "You are a helpful coding agent.");
  assert.ok(text.length > 400, "long enough to carry rules, short enough to stay a persona layer");

  // WorkBuddy refuses chats that name another product, matching whole lines.
  // This text must carry none of those names at all, so no wording change
  // here can start tripping that filter.
  for (const name of ["Codex", "OpenAI", "DeepSeek", "Claude", "Anthropic", "Harness", "Gemini", "Copilot"]) {
    assert.doesNotMatch(text, new RegExp(name, "i"), `base_instructions must not name ${name}`);
  }

  // And Lane's own preparation must leave it untouched: a prompt that gets
  // rewritten here would mean a refused line slipped in.
  const { prepareChat } = await import("../src/sanitize.js");
  const { body } = await prepareChat({
    model: "hy3",
    messages: [{ role: "developer", content: text }, { role: "user", content: "hi" }]
  });
  assert.equal(body.messages[0].content, text, "the prompt survives preparation verbatim");
});

test("Codex connect refreshes an existing Lane provider table", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CODEX_CONFIG: path.join(root, "codex", "config.toml")
  };
  await fs.mkdir(path.dirname(env.LANE_CODEX_CONFIG), { recursive: true });
  await fs.writeFile(
    env.LANE_CODEX_CONFIG,
    [
      'model_provider = "lane"',
      "",
      "[model_providers.lane]",
      'name = "Lane"',
      'base_url = "http://127.0.0.1:3425/v1"',
      'wire_api = "responses"',
      "",
      "[model_providers.other]",
      'base_url = "http://127.0.0.1:9000/v1"',
      ""
    ].join("\n")
  );

  await connectCodex({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => []
  });
  const wired = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  assert.doesNotMatch(wired, /127\.0\.0\.1:3425/);
  assert.match(wired, /base_url = "http:\/\/127\.0\.0\.1:3426\/v1"/);
  assert.match(wired, /requires_openai_auth = false/);
  assert.match(wired, /supports_websockets = false/);
  assert.match(wired, /\[model_providers\.other\]/);

  await disconnectCodex({ env });
  const restored = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  // The table stays at the gateway it was last wired to, for old threads.
  assert.match(restored, /base_url = "http:\/\/127\.0\.0\.1:3426\/v1"/);
  assert.match(restored, /\[model_providers\.other\]/);
});

test("Codex wiring leaves a profile's own model_provider alone", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CODEX_CONFIG: path.join(root, "codex", "config.toml")
  };
  await fs.mkdir(path.dirname(env.LANE_CODEX_CONFIG), { recursive: true });
  await fs.writeFile(
    env.LANE_CODEX_CONFIG,
    [
      'model = "gpt-5"',
      "",
      "[profiles.fast]",
      'model_provider = "openai"',
      'model = "gpt-5-mini"',
      ""
    ].join("\n")
  );

  await connectCodex({ env, gateway: "http://127.0.0.1:3426", providerModels: async () => [] });
  const wired = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  // Lane's key lands at the top level; the profile keeps its own provider.
  assert.match(wired, /^model_provider = "lane"$/m);
  const profile = wired.split("[profiles.fast]")[1];
  assert.match(profile, /model_provider = "openai"/);

  await disconnectCodex({ env });
  const restored = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  // Disconnect removes only Lane's top-level key, not the profile's.
  const restoredProfile = restored.split("[profiles.fast]")[1];
  assert.match(restoredProfile, /model_provider = "openai"/);
  assert.match(restored, /model = "gpt-5"/);
  assert.doesNotMatch(
    restored.split("[profiles.fast]")[0],
    /^model_provider/m,
    "the top-level key Lane added is gone"
  );
});

test("Claude Desktop connect writes and restores its own 3p profile", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CLAUDE_LOCALAPPDATA: path.join(root, "local")
  };
  await connectClaudeDesktop({ env, gateway: "http://127.0.0.1:3426" });
  const mode = JSON.parse(
    await fs.readFile(path.join(root, "local", "Claude", "claude_desktop_config.json"), "utf8")
  );
  assert.equal(mode.deploymentMode, "3p");

  const metaPath = path.join(root, "local", "Claude-3p", "configLibrary", "_meta.json");
  const meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
  assert.equal(meta.appliedId, "00000000-0000-4000-8000-6c616e650001");

  await disconnectClaudeDesktop({ env });
  // A config file that only Lane created (the machine had none) leaves with
  // it — no empty {} placeholder is kept behind.
  const configPath = path.join(root, "local", "Claude", "claude_desktop_config.json");
  await assert.rejects(fs.access(configPath), (error) => error.code === "ENOENT");

  // A file the machine already had is restored to what it said before.
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, JSON.stringify({ deploymentMode: "prod" }));
  await connectClaudeDesktop({ env, gateway: "http://127.0.0.1:3426" });
  await disconnectClaudeDesktop({ env });
  const kept = JSON.parse(await fs.readFile(configPath, "utf8"));
  assert.equal(kept.deploymentMode, "prod");
});

test("a Claude connect that fails mid-write is still reversible", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CLAUDE_LOCALAPPDATA: path.join(root, "local")
  };
  const modeConfig = path.join(root, "local", "Claude", "claude_desktop_config.json");
  await fs.mkdir(path.dirname(modeConfig), { recursive: true });
  await fs.writeFile(modeConfig, JSON.stringify({ deploymentMode: "prod" }));

  // Fail the first client config write (the snapshot is already on disk by
  // then). The old code recorded state only after every write, so a failure
  // here left a half-switched config and no way for disconnect to restore it.
  const originalRename = fs.rename;
  let failed = false;
  fs.rename = async (from, to, ...rest) => {
    if (String(to).endsWith("claude_desktop_config.json") && !failed) {
      failed = true;
      throw new Error("disk full");
    }
    return originalRename(from, to, ...rest);
  };
  try {
    await assert.rejects(
      () => connectClaudeDesktop({ env, gateway: "http://127.0.0.1:3426" }),
      /disk full/
    );
  } finally {
    fs.rename = originalRename;
  }
  assert.equal(failed, true, "the injected failure was reached");
  const state = await readState(env);
  assert.equal(state["claude-desktop"]?.connected, false, "the snapshot exists before any mutation");
  assert.equal(state["claude-desktop"]?.saved?.[0]?.modeDeploymentMode, "prod");

  // Even though the connect failed, a later disconnect can restore what it
  // partially changed. The failed write means the file still says "prod".
  await disconnectClaudeDesktop({ env });
  const after = JSON.parse(await fs.readFile(modeConfig, "utf8"));
  assert.equal(after.deploymentMode, "prod");
});

test("a Claude connect skips a malformed set with a warning, not a crash", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CLAUDE_LOCALAPPDATA: path.join(root, "local")
  };
  const modeConfig = path.join(root, "local", "Claude", "claude_desktop_config.json");
  await fs.mkdir(path.dirname(modeConfig), { recursive: true });
  await fs.writeFile(modeConfig, "[1, 2]", "utf8"); // parses, but readJSON rejects arrays

  const result = await connectClaudeDesktop({ env, gateway: "http://127.0.0.1:3426" });
  assert.equal(result.connected, true);
  assert.ok(result.warnings?.length, "the malformed set is reported");
  assert.equal(await fs.readFile(modeConfig, "utf8"), "[1, 2]", "the user's file is untouched");
  const state = await readState(env);
  assert.deepEqual(state["claude-desktop"].saved, [], "nothing was snapshotted for the skipped set");
});

test("Windows autostart writes a task runner in Lane's own data directory", async () => {
  if (process.platform !== "win32") return;
  const root = await temp();
  let invocation;
  const result = await installWindowsTask({
    env: { LANE_DATA_DIR: path.join(root, "data") },
    port: 4123,
    node: "C:\\Program Files\\nodejs\\node.exe",
    script: path.join(root, "src", "cli.js"),
    runTask: async (command, args) => {
      invocation = { command, args };
      return "";
    }
  });
  assert.equal(invocation.command, "powershell.exe");
  const runner = await fs.readFile(result.runner, "utf8");
  assert.ok(runner.includes(`$env:LANE_DATA_DIR = '${path.join(root, "data")}'`));
  assert.ok(runner.includes(`--addr 127.0.0.1:4123`));
  assert.ok(runner.includes(`$log = '${path.join(root, "data", "lane.log")}'`));
  assert.ok(runner.includes(`Lane.exe`));
  assert.doesNotMatch(runner, /%LOCALAPPDATA%/);
  assert.match(result.shortcut, /Startup\\Lane Gateway\.lnk$/);
  const shortcut = invocation.args.find((arg) => arg.includes("CreateShortcut"));
  assert.ok(shortcut.includes(result.shortcut));
  assert.ok(shortcut.includes(result.runner));
  // The runner searches the stable install roots at logon, so a build that
  // moved Lane.exe is found without toggling autostart again. It must not
  // read its own shortcut: that now targets powershell.exe.
  assert.doesNotMatch(runner, /CreateShortcut\(\$laneShortcut\)/);
  assert.match(runner, /foreach \(\$installRoot in .* -split ';'\)/, "stable install roots are searched");
});

test("a desktop autostart entry still uses the runner, so a moved Lane.exe is found", async () => {
  if (process.platform !== "win32") return;
  const root = await temp();
  try {
    const env = {
      LANE_DATA_DIR: path.join(root, "data"),
      APPDATA: path.join(root, "appdata"),
      LOCALAPPDATA: path.join(root, "local")
    };
    const desktop = path.join(root, "Lane.exe");
    await fs.writeFile(desktop, "fixture");
    const startup = path.join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
    await fs.mkdir(startup, { recursive: true });
    const stale = path.join(startup, "Lane.lnk");
    await fs.writeFile(stale, "stale direct shortcut");

    let invocation;
    const result = await installWindowsTask({
      env,
      port: 4123,
      node: "",
      desktopExe: desktop,
      script: path.join(root, "src", "cli.js"),
      runTask: async (command, args) => { invocation = { command, args }; return ""; }
    });

    assert.match(result.shortcut, /Startup\\Lane Gateway\.lnk$/);
    assert.equal(await fs.access(stale).then(() => true, () => false), false,
      "the old direct shortcut is gone");
    const runner = await fs.readFile(result.runner, "utf8");
    assert.ok(runner.includes(desktop), "the runner knows the desktop target");
    const shortcut = invocation.args.find((arg) => arg.includes("CreateShortcut"));
    assert.ok(shortcut.includes(result.shortcut));
    assert.ok(shortcut.includes(result.runner));
    assert.ok(shortcut.includes("powershell.exe"), "the shortcut runs the stable launcher");
    assert.ok(!shortcut.includes(`$s.TargetPath='${desktop}'`), "it does not point at the movable exe");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Windows autostart reports failure when there is no Lane.exe and no node", async () => {
  if (process.platform !== "win32") return;
  const root = await temp();
  let invoked = false;
  await assert.rejects(
    () => installWindowsTask({
      env: { LANE_DATA_DIR: path.join(root, "data"), LOCALAPPDATA: path.join(root, "local") },
      port: 4123,
      node: "", // no system node
      desktopExe: path.join(root, "missing", "Lane.exe"), // no installed build
      script: path.join(root, "src", "cli.js"),
      runTask: async () => { invoked = true; return ""; }
    }),
    /neither was found|Lane\.exe or a node\.exe/
  );
  assert.equal(invoked, false, "no shortcut is created for a runner that could never start");
});

test("Codex wiring carries magpie's bearer token and actor header", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CODEX_CONFIG: path.join(root, "codex", "config.toml")
  };
  await fs.mkdir(path.dirname(env.LANE_CODEX_CONFIG), { recursive: true });
  await connectCodex({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [{ id: "auto", name: "Auto" }]
  });
  const wired = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  const { readAgentKeys } = await import("../src/agent-keys.js");
  const key = (await readAgentKeys(env)).codex;
  assert.match(key, /^[0-9a-f]{64}$/, "Codex gets an unguessable per-install key");
  assert.match(wired, new RegExp(`experimental_bearer_token = "${key}"`));
  assert.match(wired, /http_headers = \{ x-openai-actor-authorization = "lane" \}/);
  const catalog = JSON.parse(await fs.readFile(path.join(root, "codex", "lane-models.json"), "utf8"));
  // A model with no declared window keeps the vendor's share: with no capacity
  // to divide, an invented one would be worse than the vendor's own number.
  assert.equal(catalog.models[0].effective_context_window_percent, 95);
});

test("Codex is told to compact earlier on a model that declares its window", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CODEX_CONFIG: path.join(root, "codex", "config.toml")
  };
  await fs.mkdir(path.dirname(env.LANE_CODEX_CONFIG), { recursive: true });
  await connectCodex({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [{ id: "big", name: "Big", context: 1_000_000 }]
  });
  const catalog = JSON.parse(await fs.readFile(path.join(root, "codex", "lane-models.json"), "utf8"));
  // 95% of a 1M window would leave Codex condensing only past ~950k tokens,
  // by which point the cache prefix has long stopped being extended. 70 keeps
  // the working set where the prefix is still being written.
  assert.equal(catalog.models[0].effective_context_window_percent, 70);
  assert.equal(catalog.models[0].context_window, 1_000_000, "the real window is still declared");
});

test("Codex sync repairs a provider table that drifted", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CODEX_CONFIG: path.join(root, "codex", "config.toml")
  };
  await fs.mkdir(path.dirname(env.LANE_CODEX_CONFIG), { recursive: true });
  await connectCodex({
    env,
    gateway: "http://127.0.0.1:3426",
    providerModels: async () => [{ id: "auto", name: "Auto" }]
  });
  const drifted = (await fs.readFile(env.LANE_CODEX_CONFIG, "utf8"))
    .replace("http://127.0.0.1:3426/v1", "http://127.0.0.1:9999/v1");
  await fs.writeFile(env.LANE_CODEX_CONFIG, drifted);

  const result = await syncCodexCatalog({ env, models: [{ id: "auto", name: "Auto" }] });
  assert.equal(result.changed, true);
  const repaired = await fs.readFile(env.LANE_CODEX_CONFIG, "utf8");
  assert.match(repaired, /base_url = "http:\/\/127\.0\.0\.1:3426\/v1"/);
  assert.doesNotMatch(repaired, /127\.0\.0\.1:9999/);
});

test("Claude Desktop seeds its policies once and carries 3p settings", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CLAUDE_LOCALAPPDATA: path.join(root, "local")
  };
  const modeConfig = path.join(root, "local", "Claude", "claude_desktop_config.json");
  const threePConfig = path.join(root, "local", "Claude-3p", "claude_desktop_config.json");
  const appConfig = path.join(root, "local", "Claude", "config.json");
  await fs.mkdir(path.dirname(modeConfig), { recursive: true });
  await fs.mkdir(path.dirname(threePConfig), { recursive: true });
  await fs.writeFile(modeConfig, JSON.stringify({
    mcpServers: { mine: { command: "npx" } }
  }));
  await fs.writeFile(appConfig, JSON.stringify({ locale: "zh-CN" }));

  await connectClaudeDesktop({ env, gateway: "http://127.0.0.1:3426" });
  const lib = path.join(root, "local", "Claude-3p", "configLibrary");
  const prof = JSON.parse(await fs.readFile(path.join(lib, "00000000-0000-4000-8000-6c616e650001.json"), "utf8"));
  assert.equal(prof.claudeAiImport.enabled, true);
  assert.equal(prof.toolSearchEnabled, true);
  assert.equal(prof.modelPrefer1mContext, true);
  assert.deepEqual(prof.coworkEgressAllowedHosts, ["*"]);
  assert.deepEqual(JSON.parse(await fs.readFile(threePConfig, "utf8")).mcpServers, {
    mine: { command: "npx" }
  });
  assert.equal(JSON.parse(await fs.readFile(path.join(root, "local", "Claude-3p", "config.json"), "utf8")).locale, "zh-CN");

  // A value the user set in Desktop's window survives a reconnect.
  prof.toolSearchEnabled = false;
  await fs.writeFile(path.join(lib, "00000000-0000-4000-8000-6c616e650001.json"), JSON.stringify(prof));
  await disconnectClaudeDesktop({ env });
  await connectClaudeDesktop({ env, gateway: "http://127.0.0.1:3426" });
  const again = JSON.parse(await fs.readFile(path.join(lib, "00000000-0000-4000-8000-6c616e650001.json"), "utf8"));
  assert.equal(again.toolSearchEnabled, false, "a user's own value is never re-seeded");
});

test("Claude Desktop sync repairs the gateway address without taking over a 1p profile", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CLAUDE_LOCALAPPDATA: path.join(root, "local")
  };
  await connectClaudeDesktop({ env, gateway: "http://127.0.0.1:3426" });
  const lib = path.join(root, "local", "Claude-3p", "configLibrary");
  const profFile = path.join(lib, "00000000-0000-4000-8000-6c616e650001.json");
  const prof = JSON.parse(await fs.readFile(profFile, "utf8"));
  prof.inferenceGatewayBaseUrl = "http://127.0.0.1:9999";
  await fs.writeFile(profFile, JSON.stringify(prof));

  assert.equal((await syncClaudeDesktop({ env, gateway: "http://127.0.0.1:3426" })).changed, true);
  assert.equal(
    JSON.parse(await fs.readFile(profFile, "utf8")).inferenceGatewayBaseUrl,
    "http://127.0.0.1:3426"
  );

  // A profile the user switched back to 1p is theirs; sync leaves it be.
  const modeConfig = path.join(root, "local", "Claude-3p", "claude_desktop_config.json");
  await fs.writeFile(modeConfig, JSON.stringify({ deploymentMode: "1p" }));
  const other = JSON.parse(await fs.readFile(profFile, "utf8"));
  other.inferenceGatewayBaseUrl = "http://127.0.0.1:9999";
  await fs.writeFile(profFile, JSON.stringify(other));
  assert.equal((await syncClaudeDesktop({ env, gateway: "http://127.0.0.1:3426" })).changed, false);
});

test("a Codex connect whose model list fails leaves the config untouched", async () => {
  const root = await temp();
  const env = {
    LANE_DATA_DIR: path.join(root, "data"),
    LANE_CODEX_CONFIG: path.join(root, "codex", "config.toml")
  };
  await fs.mkdir(path.dirname(env.LANE_CODEX_CONFIG), { recursive: true });
  const original = 'model = "gpt-5"\napproval_policy = "on-request"\n';
  await fs.writeFile(env.LANE_CODEX_CONFIG, original);

  // A provider that cannot be asked (network down, plugin missing) throws
  // before any file is written: a half-rewired config the disconnect button
  // cannot undo must not be left behind.
  await assert.rejects(
    () => connectCodex({
      env,
      gateway: "http://127.0.0.1:3426",
      providerModels: async () => {
        throw new Error("catalogue unreachable");
      }
    }),
    /catalogue unreachable/
  );
  assert.equal(await fs.readFile(env.LANE_CODEX_CONFIG, "utf8"), original);
  // No wiring state was recorded either, so nothing half-exists.
  const disconnect = await disconnectCodex({ env });
  assert.equal(disconnect.changed, false);
});
