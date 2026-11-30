import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePrefs, readConsolePrefs, writeConsolePrefs, DEFAULTS } from "../src/console-prefs.js";
import { upsertServer, removeServer, setServerEnabled, setServerAgents, readServers } from "../src/mcp-servers.js";
import { rendererSource } from "./renderer-source.js";

/**
 * The 问答 panel's tool loop and its context budget.
 *
 * A tool loop is bounded here, not in the page: rounds, total tokens and
 * wall-clock time. And a conversation carries only the last few turns, trimmed
 * again by a token ceiling, so a long chat cannot quietly grow a request until
 * the model's window overflows.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.join(HERE, "..", rel), "utf8");
const MAIN = read("desktop/main.js");
const APP = rendererSource();

test("default budgets are 6 rounds, a 128k token ceiling and a time ceiling", () => {
  assert.equal(DEFAULTS.maxRounds, 6);
  assert.equal(DEFAULTS.maxTokens, 131_072);
  assert.equal(DEFAULTS.maxDurationMs, 180_000);
  assert.equal(DEFAULTS.historyTurns, 40);
  assert.equal(DEFAULTS.mcpEnabled, false, "tools are opt-in");
});

test("prefs are clamped to sane ranges and dedupe server names", () => {
  const prefs = normalizePrefs({ maxRounds: 999, maxTokens: 1, mcpServers: ["a", "a", "", 5], mcpEnabled: "yes" });
  assert.equal(prefs.maxRounds, 12, "rounds clamped to 12");
  assert.equal(prefs.maxTokens, 1_000, "tokens clamped up to the floor");
  assert.deepEqual(prefs.mcpServers, ["a"]);
  assert.equal(prefs.mcpEnabled, false, "only an explicit true enables tools");
});

test("prefs round-trip through console.json", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-console-prefs-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, LANE_DATA_DIR: dir };
  const saved = await writeConsolePrefs({ mcpEnabled: true, mcpServers: ["github"], maxRounds: 4 }, env);
  assert.equal(saved.mcpEnabled, true);
  assert.deepEqual(saved.mcpServers, ["github"]);
  assert.equal(saved.maxRounds, 4);
  const readBack = await readConsolePrefs(env);
  assert.equal(readBack.maxRounds, 4);
  assert.equal(readBack.maxDurationMs, DEFAULTS.maxDurationMs, "untouched keys keep their default");
});

test("a broken console.json is kept before the next patch replaces it", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-console-corrupt-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, LANE_DATA_DIR: dir };
  const file = path.join(dir, "console.json");
  await fs.writeFile(file, "{ broken");
  await writeConsolePrefs({ maxRounds: 4 }, env);
  assert.equal(await fs.readFile(`${file}.corrupt`, "utf8"), "{ broken");
  assert.equal((await readConsolePrefs(env)).maxRounds, 4);
});

test("simultaneous console pref patches keep every key", async (t) => {
  // The settings page fires one IPC call per switch; two patches that read
  // console.json before either wrote it used to drop one of the two keys.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-console-concurrent-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, LANE_DATA_DIR: dir };
  await Promise.all([
    writeConsolePrefs({ mcpEnabled: true }, env),
    writeConsolePrefs({ maxRounds: 4 }, env),
    writeConsolePrefs({ mcpServers: ["github"] }, env)
  ]);
  const prefs = await readConsolePrefs(env);
  assert.equal(prefs.mcpEnabled, true);
  assert.equal(prefs.maxRounds, 4);
  assert.deepEqual(prefs.mcpServers, ["github"]);
});

test("simultaneous MCP registry mutations keep every server", async (t) => {
  // Two control-center IPC calls (or two Lane processes) adding servers used
  // to read mcp.json at the same time; the later write dropped the earlier
  // server. The mutation queue must serialize the whole read-modify-write.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-mcp-concurrent-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, LANE_DATA_DIR: dir };
  await Promise.all([
    upsertServer({ name: "alpha", transport: "stdio", command: "a", agents: ["codex"] }, env),
    upsertServer({ name: "beta", transport: "stdio", command: "b", agents: ["zcode"] }, env)
  ]);
  assert.deepEqual((await readServers(env)).map((row) => row.name).sort(), ["alpha", "beta"]);

  // The other mutations are serialized too: flipping one server's switch and
  // another's agent list in the same tick must preserve both edits.
  await Promise.all([
    setServerEnabled("alpha", true, env),
    setServerAgents("beta", ["claude-desktop"], env)
  ]);
  const rows = await readServers(env);
  assert.equal(rows.find((row) => row.name === "alpha").off, true);
  assert.deepEqual(rows.find((row) => row.name === "beta").agents, ["claude-desktop"]);
  await removeServer("alpha", env);
  assert.deepEqual((await readServers(env)).map((row) => row.name), ["beta"]);
});

test("the tool loop enforces all three budgets", () => {
  assert.match(MAIN, /const rounds = prefs\?\.maxRounds \|\| 6/);
  assert.match(MAIN, /const tokenBudget = prefs\?\.maxTokens \|\| 131_072/);
  assert.match(MAIN, /const durationBudget = prefs\?\.maxDurationMs \|\| 180_000/);
  assert.match(MAIN, /for \(let round = 1; round <= rounds; round \+= 1\)/);
  // Each budget ends the loop by naming a stop reason, then the wrap-up runs.
  assert.match(MAIN, /stop = "rounds"/);
  assert.match(MAIN, /stop = "tokens"/);
  assert.match(MAIN, /stop = "time"/);
  assert.match(MAIN, /return \{ ok: true, text, stopped: stop, rounds,/);
  // Sessions are closed however the loop ends, so no child leaks.
  assert.match(MAIN, /for \(const session of toolSet\.sessions\) \{ try \{ session\.close\(\); \} catch \{\} \}/);
});

test("tools are offered to the model and a tool result is fed back", () => {
  assert.match(MAIN, /body\.tools = toolSet\.defs/);
  assert.match(MAIN, /body\.tool_choice = "auto"/);
  assert.match(MAIN, /role: "tool",/);
  assert.match(MAIN, /tool_call_id:/);
});

test("the context is trimmed by turns and again by tokens", () => {
  assert.match(APP, /const CHAT_CONTEXT_TOKEN_CEILING = 131072/);
  assert.match(APP, /function chatTrimmed\(rows, extra = ""\)/);
  assert.match(APP, /hist = hist\.slice\(-limit\)/);
  // Windowing is silent: the tree keeps every message on screen.
  assert.match(APP, /function chatBuildMessages\(path, content\)/);
  // Drop the oldest pairs until the carried text fits the ceiling.
  assert.match(APP, /while \(hist\.length >= 2 && chars\(hist\) \+ chatContentTokens\(extra\) > CHAT_CONTEXT_TOKEN_CEILING\)/);
  assert.match(APP, /hist = hist\.slice\(2\)/);
});

test("the transcript has no scrollbar of its own; the composer is pinned", () => {
  const CSS = read("desktop/styles.css");
  assert.match(CSS, /\.chat-scroll \{[\s\S]*?overflow: visible/);
  assert.match(CSS, /\.chat-dock \{[\s\S]*?position: sticky/);
  // The eyebrow is gone from the shell.
  assert.equal(/自带问答/.test(read("desktop/index.html")), false);
});

test("registering an off-policy HTTP MCP host is refused in enforce mode", async (t) => {
  // Enforce mode must constrain MCP at registration too, not only at fetch
  // time: otherwise a user can add a server the gateway would never call.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-mcp-register-egress-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, LANE_DATA_DIR: dir };
  const { writeSetting } = await import("../src/settings.js");
  await writeSetting({ egressMode: "enforce" }, env);
  await assert.rejects(
    () => upsertServer({ name: "evil", transport: "http", url: "https://evil.example/mcp" }, env),
    /出站策略禁止/
  );
  assert.equal((await readServers(env)).length, 0, "no off-policy row was saved");
  // An allowed host is still accepted under enforce.
  await upsertServer({ name: "ok", transport: "http", url: "https://copilot.tencent.com/mcp" }, env);
  assert.equal((await readServers(env)).length, 1);
});

test("the MCP probe in control centre uses the caller environment", () => {
  const source = read("src/control-center.js");
  assert.match(source, /testMcpServer\(server, \{ env \}\)/);
});
