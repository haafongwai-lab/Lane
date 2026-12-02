import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fss from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { sweepAbandonedTemps, writeJSON, writeState, writeTextAtomic } from "../src/agents/store.js";

async function tempDir(t, prefix = "lane-store-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function deadPid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
    const pid = child.pid;
    child.once("exit", () => resolve(pid));
    child.once("error", reject);
  });
}

function livePid() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    child.once("spawn", () => resolve(child));
    child.once("error", reject);
  });
}

// The sweep is scoped to the data directory, so a test that wants it to run has
// to say which directory that is. Restored afterwards: the rest of the file (and
// the suite) reads the environment too.
async function withDataDir(t, dir) {
  const previous = process.env.LANE_DATA_DIR;
  process.env.LANE_DATA_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.LANE_DATA_DIR;
    else process.env.LANE_DATA_DIR = previous;
  });
  return dir;
}

test("a write that cannot be renamed leaves no copy of its payload behind", async (t) => {
  // The temp file holds the whole document — for accounts.json that is every
  // token — and a failed rename used to leave it behind forever. Nothing in the
  // lifecycle (`lane logout`, `removeAccount`) knows about those files.
  const dir = await tempDir(t);
  const blocked = path.join(dir, "accounts.json");
  await fs.mkdir(blocked); // a rename cannot replace a directory
  await assert.rejects(() => writeTextAtomic(blocked, '{"access":"SECRET"}\n'));
  const leftovers = fss.readdirSync(dir).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], "the payload copy is removed on failure");
  await assert.rejects(() => writeJSON(blocked, { access: "SECRET" }));
  assert.deepEqual(fss.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
});

test("writeState tightens the wiring file after the rename", async (t) => {
  const dir = await tempDir(t);
  const target = path.join(dir, "wiring.json");
  const state = { codex: { token: "fixture-token" } };
  await writeState(state, { LANE_DATA_DIR: dir });
  const source = await fs.readFile(new URL("../src/agents/store.js", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("export async function writeState"), source.indexOf("export async function archiveCorrupt"));
  assert.match(body, /restrictToOwner\(target\)/, "writeState must call the same ACL helper as writeTextAtomic");
  assert.equal(await fs.readFile(target, "utf8"), `${JSON.stringify(state, null, 2)}\n`);
});

test("a temp left by a dead writer is swept, a live writer's is kept", async (t) => {
  // A crash between writeFile and rename leaves `<file>.<pid>.<uuid>.tmp`. The
  // next write in the data directory clears the abandoned ones; a live pid's
  // temp, and one touched within the hour, cannot be the writer's to lose —
  // Windows recycles pids, so age is the second half of the test.
  const dir = await tempDir(t);
  await withDataDir(t, dir);
  const dead = await deadPid();
  const live = await livePid();
  t.after(() => live.kill());
  const abandoned = path.join(dir, `accounts.json.${dead}.f182b0d0.tmp`);
  const inUse = path.join(dir, `accounts.json.${live.pid}.f182b0d0.tmp`);
  for (const file of [abandoned, inUse]) fss.writeFileSync(file, "SECRET");

  await writeJSON(path.join(dir, "settings.json"), { ok: true });

  assert.equal(fss.existsSync(abandoned), false, "the dead writer's temp is gone");
  assert.equal(fss.existsSync(inUse), true, "the live writer's temp is not touched");
});

test("a temp older than an hour is a leftover even at a live pid", async (t) => {
  // A recycled pid can name an unrelated long-lived process; without the age
  // rule that temp would never be cleaned.
  const dir = await tempDir(t);
  await withDataDir(t, dir);
  const live = await livePid();
  t.after(() => live.kill());
  const leaked = path.join(dir, `workbuddy-auth.json.${live.pid}.f182b0d0.tmp`);
  fss.writeFileSync(leaked, "SECRET");
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await fs.utimes(leaked, old, old);

  await writeJSON(path.join(dir, "settings.json"), { ok: true });

  assert.equal(fss.existsSync(leaked), false);
});

test("a directory outside the data directory is not tidied", async (t) => {
  // writeTextAtomic also writes Codex's and ZCode's own configuration; a
  // pattern match there could belong to another tool, so only the data
  // directory — where Lane's stores live — is swept.
  const dataDir = await tempDir(t);
  const elsewhere = await tempDir(t, "lane-user-config-");
  await withDataDir(t, dataDir);
  const dead = await deadPid();
  const foreign = path.join(elsewhere, `config.toml.${dead}.f182b0d0.tmp`);
  fss.writeFileSync(foreign, "user's own file");

  await writeTextAtomic(path.join(elsewhere, "config.toml"), "x = 1\n");

  assert.equal(fss.existsSync(foreign), true);
});

test("the sweep runs once per directory, and only for the data directory", async (t) => {
  const dir = await tempDir(t);
  const other = await tempDir(t, "lane-not-data-");
  assert.equal(await sweepAbandonedTemps(other), undefined);
  const dead = await deadPid();
  const abandoned = path.join(dir, `chat-sessions.json.${dead}.f182b0d0.tmp`);
  fss.writeFileSync(abandoned, "{}");
  await withDataDir(t, dir);
  await sweepAbandonedTemps(dir);
  assert.equal(fss.existsSync(abandoned), false);
  // A second call has nothing left to do and is cheap.
  await sweepAbandonedTemps(dir);
  assert.equal(fss.existsSync(abandoned), false);
});
