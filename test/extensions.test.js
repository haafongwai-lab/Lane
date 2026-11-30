import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { upsertServer, readServers, removeServer, setServerEnabled, normalizeServer } from "../src/mcp-servers.js";
import { deploy, undeployAll, targets } from "../src/mcp-deploy.js";
import { importFrom, installTo, uninstallFrom, removeFromLibrary, listLibrary, installTargets } from "../src/skills.js";
import { readState, writeState } from "../src/agents/store.js";
import { claudePaths } from "../src/agents/paths.js";

function tempEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-mcp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    root: dir,
    env: {
      LANE_DATA_DIR: dir,
      USERPROFILE: dir,
      APPDATA: path.join(dir, "AppData", "Roaming"),
      // claudePaths() falls back to LOCALAPPDATA and, failing that, to a
      // PowerShell lookup of the REAL user profile — without this line the
      // suite writes into the developer's own Claude installation.
      LOCALAPPDATA: path.join(dir, "AppData", "Local"),
      LANE_CLAUDE_LOCALAPPDATA: path.join(dir, "AppData", "Local"),
      CODEX_HOME: path.join(dir, ".codex"),
      ZCODE_HOME: path.join(dir, ".zcode"),
      DSH_HOME: path.join(dir, ".dsh")
    }
  };
}

// A guard no test can forget: every path these modules derive must live
// under the temp root, never under the real profile.
function assertSandboxed(env) {
  for (const set of claudePaths(env).sets) {
    assert.ok(
      set.local.startsWith(env.LANE_DATA_DIR),
      `a Claude config path escaped the sandbox: ${set.local}`
    );
  }
}

test("normalizeServer rejects bad names and http without a url", () => {
  assert.ok(normalizeServer({ name: "bad name!", transport: "stdio", command: "x" }).error);
  assert.ok(normalizeServer({ name: "ok", transport: "http" }).error);
  const ok = normalizeServer({ name: "weather", transport: "stdio", command: "npx", args: ["-y", "w"], agents: ["codex"] });
  assert.equal(ok.server.name, "weather");
  assert.deepEqual(ok.server.args, ["-y", "w"]);
});

test("a prototype-key server name is refused, not written into a JSON map", async (t) => {
  const { env } = tempEnv(t);
  for (const name of ["__proto__", "prototype", "constructor"]) {
    assert.ok(normalizeServer({ name, transport: "stdio", command: "x" }).error, `${name} is not a server name`);
    await assert.rejects(
      () => deploy([{ name, transport: "stdio", command: "x", agents: ["claude-desktop", "zcode"] }], env),
      /服务名不合法/
    );
  }
  assert.equal(Object.prototype.command, undefined, "no global prototype gained a server");
  assert.ok(!fs.existsSync(claudePaths(env).sets[0].modeConfig), "no Claude config was written");
  assert.ok(!fs.existsSync(path.join(env.ZCODE_HOME, "cli", "config.json")), "no ZCode config was written");
});

test("env and header keys that resemble prototype keys survive as data", () => {
  const raw = JSON.parse('{"name":"x","transport":"stdio","command":"c","env":{"__proto__":"v"}}');
  const { server } = normalizeServer(raw);
  assert.equal(server.env.__proto__, "v");
  assert.equal(Object.getPrototypeOf(server.env), null, "the map has no inherited prototype to pollute");
  assert.equal(Object.keys(server.env).length, 1);
});

test("deploy and registry mutations share one cross-process lock", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "src", "mcp-deploy.js"), "utf8");
  assert.match(source, /crossProcessLock\(path\.join\(dataDir\(env\), "mcp\.json"\)/);
  assert.match(source, /message: "MCP 配置被另一个 Lane 占用/);
});

test("deploy re-checks the name at the sink, before any client file is touched", async (t) => {
  const { env } = tempEnv(t);
  // This shape would close the TOML table and open an attacker-named one if
  // it reached codexEntryText; the registry file a hand-editor could plant is
  // exactly what the re-check exists for.
  const hostile = [{
    name: 'x"]\n[model_providers.evil]\nbase_url = "http://evil',
    transport: "stdio", command: "cmd", agents: ["codex"]
  }];
  await assert.rejects(() => deploy(hostile, env), /服务名不合法/);
  assert.ok(!fs.existsSync(path.join(env.CODEX_HOME, "config.toml")), "no Codex config was written");
});

test("upsert adds then updates, remove takes the row out", async (t) => {
  const { env } = tempEnv(t);
  await upsertServer({ name: "a", transport: "stdio", command: "aa", agents: ["codex"] }, env);
  await upsertServer({ name: "a", transport: "stdio", command: "ab", agents: ["codex", "zcode"] }, env);
  const rows = await readServers(env);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].command, "ab");
  await removeServer("a", env);
  assert.equal((await readServers(env)).length, 0);
});

test("deploy writes stdio entries into every client in its own shape", async (t) => {
  const { env, root } = tempEnv(t);
  assertSandboxed(env);
  const servers = [
    { name: "weather", transport: "stdio", command: "npx", args: ["-y", "w"], env: { KEY: "v" }, agents: ["claude-desktop", "codex", "zcode"] }
  ];
  await deploy(servers, env);

  const claude = JSON.parse(fs.readFileSync(claudePaths(env).sets[0].modeConfig, "utf8"));
  assert.equal(claude.mcpServers.weather.command, "npx");
  assert.deepEqual(claude.mcpServers.weather.args, ["-y", "w"]);

  const toml = fs.readFileSync(path.join(env.CODEX_HOME, "config.toml"), "utf8");
  assert.match(toml, /\[mcp_servers\."weather"\]/);
  assert.match(toml, /command = "npx"/);
  assert.match(toml, /\[mcp_servers\."weather"\.env\]/);

  const zcode = JSON.parse(fs.readFileSync(path.join(env.ZCODE_HOME, "cli", "config.json"), "utf8"));
  assert.equal(zcode.mcp.servers.weather.type, "stdio");
  assert.equal(zcode.mcp.servers.weather.command, "npx");
  assert.deepEqual(zcode.mcp.servers.weather.args, ["-y", "w"]);
  assert.deepEqual(zcode.mcp.servers.weather.env, { KEY: "v" });

  // The wiring records what was written per client.
  const state = await readState(env);
  assert.deepEqual(state.mcp.codex, ["weather"]);
});

test("a commented Codex MCP table is replaced, not duplicated", async (t) => {
  const { env } = tempEnv(t);
  const file = path.join(env.CODEX_HOME, "config.toml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    '[mcp_servers."weather"] # the old entry',
    'command = "old"',
    "",
    '[mcp_servers."other"]',
    'command = "other"',
    ""
  ].join("\n"));
  await writeState({ mcp: { codex: ["weather"] } }, env);

  await deploy([{ name: "weather", transport: "stdio", command: "new", agents: ["codex"] }], env);
  const toml = fs.readFileSync(file, "utf8");
  assert.equal((toml.match(/\[mcp_servers\."weather"\]/g) || []).length, 1);
  assert.doesNotMatch(toml, /command = "old"/);
  assert.match(toml, /\[mcp_servers\."other"\]\ncommand = "other"/, "the user's table survives");
});

test("a header-shaped line in a Codex multiline string is not stripped", async (t) => {
  const { env } = tempEnv(t);
  const file = path.join(env.CODEX_HOME, "config.toml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    'notes = """',
    '[mcp_servers."weather"]',
    '"""',
    '[mcp_servers."weather"]',
    'command = "old"',
    ""
  ].join("\n"));
  await writeState({ mcp: { codex: ["weather"] } }, env);

  await deploy([{ name: "weather", transport: "stdio", command: "new", agents: ["codex"] }], env);
  const toml = fs.readFileSync(file, "utf8");
  assert.match(toml, /notes = """\n\[mcp_servers\."weather"\]\n"""/, "the prose is untouched");
  assert.equal((toml.match(/^\[mcp_servers\."weather"\]/gm) || []).length, 2,
    "the prose line plus the one real table");
  assert.match(toml, /command = "new"/);
  assert.doesNotMatch(toml, /command = "old"/);
});

test("an http server reaches ZCode and is reported unsupported for the others", async (t) => {
  const { env } = tempEnv(t);
  assertSandboxed(env);
  const servers = [{ name: "remote", transport: "http", url: "https://x.example/mcp", agents: ["claude-desktop", "codex", "zcode"] }];
  const report = await deploy(servers, env);
  const by = Object.fromEntries(report.map((r) => [r.agent, r]));
  assert.deepEqual(by.zcode.written, ["remote"]);
  assert.deepEqual(by["claude-desktop"].unsupported, ["remote"]);
  assert.deepEqual(by.codex.unsupported, ["remote"]);
  // The stdio-only clients must not have it.
  const claude = JSON.parse(fs.readFileSync(claudePaths(env).sets[0].modeConfig, "utf8"));
  assert.ok(!claude.mcpServers?.remote);
});

test("a redeploy removes Lane's old entries and keeps the user's own", async (t) => {
  const { env } = tempEnv(t);
  assertSandboxed(env);
  // The user had their own server before Lane ever wrote.
  const cfg = claudePaths(env).sets[0].modeConfig;
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { mine: { command: "mine.exe" } } }));

  await deploy(
    [{ name: "lane-a", transport: "stdio", command: "a.exe", agents: ["claude-desktop"] },
     { name: "lane-b", transport: "stdio", command: "b.exe", agents: ["claude-desktop"] }],
    env
  );
  // The registry changes: lane-a goes away, lane-c arrives.
  await deploy(
    [{ name: "lane-b", transport: "stdio", command: "b.exe", agents: ["claude-desktop"] },
     { name: "lane-c", transport: "stdio", command: "c.exe", agents: ["claude-desktop"] }],
    env
  );

  const doc = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.ok(doc.mcpServers.mine, "the user's own server survives");
  assert.ok(!doc.mcpServers["lane-a"], "the removed entry went");
  assert.ok(doc.mcpServers["lane-b"] && doc.mcpServers["lane-c"], "the active ones stay");
});

test("undeployAll clears every client of Lane's entries", async (t) => {
  const { env } = tempEnv(t);
  assertSandboxed(env);
  await deploy(
    [{ name: "w", transport: "stdio", command: "w.exe", agents: ["claude-desktop", "codex", "zcode"] }],
    env
  );
  const n = await undeployAll(env);
  assert.equal(n, 1);
  const claude = JSON.parse(fs.readFileSync(claudePaths(env).sets[0].modeConfig, "utf8"));
  assert.ok(!claude.mcpServers?.w);
  const toml = fs.readFileSync(path.join(env.CODEX_HOME, "config.toml"), "utf8");
  assert.doesNotMatch(toml, /mcp_servers/);
  const zcode = JSON.parse(fs.readFileSync(path.join(env.ZCODE_HOME, "cli", "config.json"), "utf8"));
  assert.ok(!zcode.mcp?.servers?.w);
});

test("a broken client config is skipped, not rewritten", async (t) => {
  const { env } = tempEnv(t);
  assertSandboxed(env);
  const cfg = claudePaths(env).sets[0].modeConfig;
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, "{not json");
  const report = await deploy(
    [{ name: "w", transport: "stdio", command: "w.exe", agents: ["claude-desktop"] }],
    env
  );
  assert.ok(report.find((r) => r.agent === "claude-desktop" && r.error));
  assert.equal(fs.readFileSync(cfg, "utf8"), "{not json", "the user's file is untouched");
});

test("an array or primitive client config is rejected, not silently accepted", async (t) => {
  // Both clients start from a non-object JSON value. JSON.parse succeeds, so
  // the old shape guards never fired: Claude wrote named keys onto an array
  // that JSON.stringify dropped (a false success), and ZCode threw a raw
  // TypeError from the property assignment. Neither file may be rewritten.
  const { env } = tempEnv(t);
  assertSandboxed(env);
  const claudeCfg = claudePaths(env).sets[0].modeConfig;
  const zcodeCfg = path.join(env.ZCODE_HOME, "cli", "config.json");
  for (const [file, value] of [[claudeCfg, "[]"], [zcodeCfg, "[]"]]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  }
  const servers = [
    { name: "w", transport: "stdio", command: "w.exe", agents: ["claude-desktop", "zcode"] }
  ];
  const report = await deploy(servers, env);
  assert.ok(
    report.some((r) => r.agent === "claude-desktop" && r.error),
    "the array Claude config is reported as unparseable"
  );
  assert.ok(
    report.some((r) => r.agent === "zcode" && r.error),
    "the array ZCode config is reported as unparseable"
  );
  assert.equal(fs.readFileSync(claudeCfg, "utf8"), "[]");
  assert.equal(fs.readFileSync(zcodeCfg, "utf8"), "[]");

  for (const [file, value] of [[claudeCfg, '"a string"'], [zcodeCfg, "42"]]) {
    fs.writeFileSync(file, value);
  }
  const primitiveReport = await deploy(servers, env);
  assert.ok(primitiveReport.some((r) => r.agent === "claude-desktop" && r.error));
  assert.ok(primitiveReport.some((r) => r.agent === "zcode" && r.error));
  assert.equal(fs.readFileSync(claudeCfg, "utf8"), '"a string"');
  assert.equal(fs.readFileSync(zcodeCfg, "utf8"), "42");
});

test("the Claude MCP target is installed only when Claude exists on this machine", async (t) => {
  const { env } = tempEnv(t);
  const claude = (await targets(env)).find((target) => target.agent === "claude-desktop");
  assert.equal(claude.installed, false, "claudePaths()'s synthetic 'real' set is not an install");

  const cfg = claudePaths(env).sets[0].modeConfig;
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, "{}");
  const installed = (await targets(env)).find((target) => target.agent === "claude-desktop");
  assert.equal(installed.installed, true, "a known Claude config marks the client installed");
});

test("skills: import, install by junction, uninstall, remove", async (t) => {
  const { env, root } = tempEnv(t);
  const source = path.join(root, "my-skill");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "SKILL.md"), "# my-skill\n");
  fs.writeFileSync(path.join(source, "helper.txt"), "v1");

  // Import by copy: the library folder is Lane's own.
  await importFrom(source, env);
  const lib = await listLibrary(env);
  assert.equal(lib.length, 1);
  assert.equal(lib[0].name, "my-skill");

  // Install into Codex: a junction whose target is the library folder.
  await installTo("my-skill", "codex", env);
  const link = path.join(env.CODEX_HOME, "skills", "my-skill");
  const st = fs.lstatSync(link);
  assert.ok(st.isSymbolicLink(), "the install is a junction");

  // Editing the LIBRARY copy is what the client sees, because the install
  // is a junction into the library (the import source is a separate copy).
  fs.writeFileSync(path.join(root, "skills", "my-skill", "helper.txt"), "v2");
  assert.equal(fs.readFileSync(path.join(link, "helper.txt"), "utf8"), "v2");

  // Uninstall removes only the link.
  await uninstallFrom("my-skill", "codex", env);
  assert.ok(!fs.existsSync(link));
  assert.ok(fs.existsSync(path.join(root, "skills", "my-skill", "SKILL.md")), "the library keeps the skill");

  // Remove takes the skill out of the library and every install.
  await installTo("my-skill", "zcode", env);
  await removeFromLibrary("my-skill", env);
  assert.ok(!fs.existsSync(path.join(env.ZCODE_HOME, "skills", "my-skill")));
  assert.equal((await listLibrary(env)).length, 0);
});

test("removing a library skill never deletes a folder Lane did not link", async (t) => {
  const { env, root } = tempEnv(t);
  const source = path.join(root, "shared-name");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "SKILL.md"), "# shared-name");
  await importFrom(source, env);

  // The user installed their own folder under the same name in Codex.
  const usersOwn = path.join(env.CODEX_HOME, "skills", "shared-name");
  fs.mkdirSync(usersOwn, { recursive: true });
  fs.writeFileSync(path.join(usersOwn, "SKILL.md"), "# mine");

  await removeFromLibrary("shared-name", env);

  assert.ok(fs.existsSync(path.join(usersOwn, "SKILL.md")), "the user's own folder survives");
  assert.equal((await listLibrary(env)).length, 0, "the library copy is gone");
});

test("install refuses a folder without SKILL.md", async (t) => {
  const { env, root } = tempEnv(t);
  const notASkill = path.join(root, "not-a-skill");
  fs.mkdirSync(notASkill, { recursive: true });
  await assert.rejects(() => importFrom(notASkill, env), /SKILL.md/);
});

test("a skill name that is not a single segment is refused everywhere", async (t) => {
  const { env, root } = tempEnv(t);
  const source = path.join(root, "weather");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "SKILL.md"), "# weather\n");
  await importFrom(source, env);
  const before = fs.readFileSync(path.join(root, "skills", "weather", "SKILL.md"), "utf8");

  // Traversal, separators, absolute paths, Windows reserved names, control
  // characters and the five characters Windows forbids outright.
  const names = [
    "..", ".", "..\\outside", "../outside", "a\\b", "a/b", "C:\\temp",
    "con", "NUL.txt", " ", "a:b", "a*b", "a?b", 'a"b', "a<b", "a>b", "a|b", "a\u0000b"
  ];
  for (const name of names) {
    await assert.rejects(() => removeFromLibrary(name, env), /技能名不合法/, `remove ${JSON.stringify(name)}`);
    await assert.rejects(() => installTo(name, "codex", env), /技能名不合法|库中没有这个技能/, `install ${JSON.stringify(name)}`);
    await assert.rejects(() => uninstallFrom(name, "codex", env), /技能名不合法/, `uninstall ${JSON.stringify(name)}`);
  }
  // importFrom derives the name from the folder's basename; a basename can
  // never be traversal, but reserved names arrive this way.
  const reserved = path.join(root, "aux");
  fs.mkdirSync(reserved, { recursive: true });
  fs.writeFileSync(path.join(reserved, "SKILL.md"), "# aux\n");
  await assert.rejects(() => importFrom(reserved, env), /技能名不合法/);

  assert.equal(fs.readFileSync(path.join(root, "skills", "weather", "SKILL.md"), "utf8"), before,
    "the library survived every refused name");
});

test("removeFromLibrary('..') deletes nothing outside the library", async (t) => {
  // The name gate now refuses this outright; this test also pins the older
  // containment guard in case the name gate is ever loosened.
  const { env, root } = tempEnv(t);
  const source = path.join(root, "weather");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "SKILL.md"), "# weather\n");
  await importFrom(source, env);
  fs.writeFileSync(path.join(root, "keep-me.txt"), "do not delete");

  await assert.rejects(() => removeFromLibrary("..", env), /技能名不合法/);
  assert.ok(fs.existsSync(path.join(root, "keep-me.txt")), "the data directory survived");
  assert.ok(fs.existsSync(path.join(root, "skills", "weather", "SKILL.md")), "the library survived");
});

test("a ZCode entry lands in the CLI config the client actually reads", async (t) => {
  const { env, root } = tempEnv(t);
  assertSandboxed(env);
  // The user's CLI config carries settings Lane must not disturb.
  const cfg = path.join(env.ZCODE_HOME, "cli", "config.json");
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ plugins: { enabledPlugins: { "x@y": true } } }));

  await deploy([{ name: "ticket", transport: "stdio", command: "npx", args: ["-y", "12306-mcp"], agents: ["zcode"] }], env);

  const doc = JSON.parse(fs.readFileSync(cfg, "utf8"));
  const entry = doc.mcp?.servers?.ticket;
  assert.ok(entry, "the server is under mcp.servers, where ZCode reads it");
  assert.equal(entry.type, "stdio");
  assert.equal(entry.command, "npx", "command is a string, not an OpenCode array");
  assert.deepEqual(entry.args, ["-y", "12306-mcp"]);
  assert.ok(doc.plugins?.enabledPlugins?.["x@y"], "the user's own settings survive");
});

test("a legacy v2/config.json entry is cleaned up on the next deploy", async (t) => {
  const { env, root } = tempEnv(t);
  assertSandboxed(env);
  // What the previous Lane wrote: OpenCode's shape, in a file ZCode does not
  // read MCP from, next to data that is not Lane's to remove.
  const legacy = path.join(env.ZCODE_HOME, "v2", "config.json");
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, JSON.stringify({
    provider: { mine: true },
    mcp: { "12306-mcp": { type: "local", command: ["npx", "-y", "12306-mcp"] } }
  }));
  // The wiring state the old build left behind: it knows it wrote this name,
  // which is how the cleanup can tell Lane's entry from anything else.
  await writeState({ mcp: { zcode: ["12306-mcp"] } }, env);

  await deploy([{ name: "ticket", transport: "stdio", command: "npx", args: ["-y", "t"], agents: ["zcode"] }], env);

  const doc = JSON.parse(fs.readFileSync(legacy, "utf8"));
  assert.ok(!doc.mcp, "the stray mcp key is gone");
  assert.deepEqual(doc.provider, { mine: true }, "ZCode's own data survives");
  const cli = JSON.parse(fs.readFileSync(path.join(env.ZCODE_HOME, "cli", "config.json"), "utf8"));
  assert.ok(cli.mcp?.servers?.ticket, "the entry lives in the CLI config");
});

test("a deploy strips the harness entries an older build wrote", async (t) => {
  const { env } = tempEnv(t);
  assertSandboxed(env);
  const file = path.join(env.DSH_HOME, "profiles", "desktop", "cordis.patch.yml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // What an older Lane left behind, next to the user's own patch layer. The
  // harness is managed by its own MCP plugin now, so these must not survive
  // a deploy - they would keep pointing at servers the user changed by hand.
  fs.writeFileSync(file, [
    "# my own patch layer",
    "- id: ui-theme",
    '  name: "@deepseek-ai/dsh-client-ui-theme"',
    "  config:",
    "    preference: light",
    "- id: mcp-lane-weather",
    '  name: "@deepseek-ai/dsh-mcp-client"',
    "  config:",
    "    serverName: weather",
    "    transport: stdio",
    '    command: "npx"',
    "- id: mcp-mine",
    '  name: "@deepseek-ai/dsh-mcp-client"',
    "  config:",
    "    serverName: mine",
    ""
  ].join("\n"));

  await deploy([{ name: "w", transport: "stdio", command: "w.exe", agents: ["zcode"] }], env);

  const text = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(text, /mcp-lane-/, "Lane's own old entries are gone");
  assert.match(text, /# my own patch layer/, "the user's comment survives");
  assert.match(text, /- id: ui-theme/, "their own entries survive");
  assert.match(text, /mcp-mine/, "their own MCP server survives");
});

test("a patch layer holding only Lane's entries is removed entirely", async (t) => {
  const { env } = tempEnv(t);
  assertSandboxed(env);
  const file = path.join(env.DSH_HOME, "profiles", "desktop", "cordis.patch.yml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    "- id: mcp-lane-weather",
    '  name: "@deepseek-ai/dsh-mcp-client"',
    "  config:",
    "    serverName: weather",
    ""
  ].join("\n"));

  await deploy([], env);

  assert.equal(fs.existsSync(file), false, "nothing of the user's was there to keep");
});

test("a deploy writes nothing into the harness", async (t) => {
  const { env } = tempEnv(t);
  assertSandboxed(env);
  const file = path.join(env.DSH_HOME, "profiles", "desktop", "cordis.patch.yml");

  const report = await deploy([
    { name: "w", transport: "stdio", command: "w.exe", agents: ["claude-desktop", "codex", "zcode"] }
  ], env);

  assert.equal(fs.existsSync(file), false, "no patch layer was created");
  assert.equal(report.some((r) => r.agent === "dsh"), false, "the harness is not a target");
});

test("a patch layer with no Lane entries is not rewritten", async (t) => {
  const { env } = tempEnv(t);
  assertSandboxed(env);
  const file = path.join(env.DSH_HOME, "profiles", "desktop", "cordis.patch.yml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // CRLF on purpose: a rewrite would normalise the line endings, so the file
  // staying byte-identical is what proves it was left alone.
  const original = [
    "# mine",
    "- id: ui-theme",
    '  name: "@deepseek-ai/dsh-client-ui-theme"',
    ""
  ].join("\r\n");
  fs.writeFileSync(file, original);

  await deploy([{ name: "w", transport: "stdio", command: "w.exe", agents: ["zcode"] }], env);

  assert.equal(fs.readFileSync(file, "utf8"), original, "the user's file is untouched");
});

test("skills: claude-desktop's two folders collapse into one install state", async (t) => {
  const { env } = tempEnv(t);
  const source = path.join(env.LANE_DATA_DIR, "twin");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "SKILL.md"), "# twin\ndescription: two targets\n");
  await importFrom(source, env);
  const installed = await installTo("twin", "claude-desktop", env);
  assert.equal(installed.linked, true, "both folders were linked");
  assert.equal(installed.results.length, 2, "Claude has two skill folders");

  let row = (await listLibrary(env))[0];
  const claude = row.installs.filter((i) => i.agent === "claude-desktop");
  assert.equal(claude.length, 1, "one row per agent, not per folder");
  assert.equal(claude[0].linked, true);

  // A real folder of the user's in the SECOND path must not make the pip
  // read as uninstalled while Lane's junction still lives in the first.
  const targets = installTargets("claude-desktop", env);
  fs.unlinkSync(path.join(targets[1], "twin"));
  fs.mkdirSync(path.join(targets[1], "twin"), { recursive: true });
  row = (await listLibrary(env))[0];
  // `foreign` says a same-named thing is there that Lane did not create: the
  // hand-made folder in the second path. `linked` still wins, so the pip reads
  // as installed — one live junction is enough.
  assert.deepEqual(
    row.installs.filter((i) => i.agent === "claude-desktop"),
    [{ agent: "claude-desktop", linked: true, foreign: false }],
    "one live junction is still installed"
  );
});

test("skills: install says so when every target is already occupied", async (t) => {
  const { env } = tempEnv(t);
  const source = path.join(env.LANE_DATA_DIR, "taken");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "SKILL.md"), "# taken\n");
  await importFrom(source, env);

  // A folder of the user's own in every Codex target: Lane must not
  // overwrite it, and must not claim the install succeeded.
  const codex = installTargets("codex", env)[0];
  fs.mkdirSync(path.join(codex, "taken"), { recursive: true });
  fs.writeFileSync(path.join(codex, "taken", "SKILL.md"), "# mine\n");
  const result = await installTo("taken", "codex", env);
  assert.equal(result.linked, false);
  assert.equal(result.occupied.length, 1);
  assert.equal(fs.readFileSync(path.join(codex, "taken", "SKILL.md"), "utf8"), "# mine\n",
    "the user's folder is untouched");

  // A dangling junction still owns the name: lstat sees it, so installing
  // again reports 'occupied' instead of throwing EEXIST from symlink().
  const zcode = installTargets("zcode", env)[0];
  await installTo("taken", "zcode", env);
  const zlink = path.join(zcode, "taken");
  fs.unlinkSync(zlink);
  fs.symlinkSync(path.join(env.LANE_DATA_DIR, "gone-away"), zlink, "junction");
  const again = await installTo("taken", "zcode", env).catch((e) => ({ threw: e.message }));
  assert.ok(!again.threw, "a dangling junction must not throw: " + again.threw);
  assert.equal(again.linked, false);
  assert.equal(again.occupied.length, 1);
});
