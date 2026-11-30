import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fss from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { claimOwnership, refreshSeat, releaseOwnership } from "../src/owner.js";
import { parsePid } from "../src/pid.js";

function tempEnv(t) {
  const root = fss.mkdtempSync(path.join(os.tmpdir(), "lane-owner-"));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  return { root, env: { LANE_DATA_DIR: root } };
}

function pidFile(env) {
  return path.join(env.LANE_DATA_DIR, "lane.pid");
}

// A pid that really exited, like request-journal.test's helper.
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

test("a fresh data directory claims the seat", async (t) => {
  const { env } = tempEnv(t);
  const seat = await claimOwnership(env);
  assert.equal(seat.claimed, true);
  assert.equal(parsePid(await fs.readFile(pidFile(env), "utf8")), process.pid);
  // And the owner releases what it claimed.
  await releaseOwnership(env);
  await assert.rejects(() => fs.readFile(pidFile(env), "utf8"), { code: "ENOENT" });
});

test("an absent, empty, or zero seat file never blocks a fresh start", async (t) => {
  // A released build once refused every fresh install with "pid 0 owns the
  // data directory": the absent file read as pid 0, and pid 0 read as alive.
  for (const content of [undefined, "", " ", "0"]) {
    const { env } = tempEnv(t);
    if (content !== undefined) {
      await fs.mkdir(env.LANE_DATA_DIR, { recursive: true });
      await fs.writeFile(pidFile(env), content, "utf8");
    }
    const seat = await claimOwnership(env);
    assert.equal(seat.claimed, true, `content ${JSON.stringify(content)} claims`);
  }
});

test("a live owner's seat is refused, a dead one's is taken over", async (t) => {
  const { env } = tempEnv(t);
  const other = await livePid();
  t.after(() => other.kill());
  await fs.writeFile(pidFile(env), String(other.pid), "utf8");
  const refused = await claimOwnership(env);
  assert.deepEqual(refused, { claimed: false, owner: other.pid });

  const dead = await deadPid();
  await fs.writeFile(pidFile(env), String(dead), "utf8");
  const seat = await claimOwnership(env);
  assert.equal(seat.claimed, true);
});

test("a seat gone quiet names no owner, even at a live pid", async (t) => {
  // Windows recycles pids: a crashed owner's pid can belong to an unrelated
  // long-lived process that never heartbeats. A stale seat is taken over —
  // and the fresh-live refusal above covers the other EEXIST path.
  const { env } = tempEnv(t);
  const other = await livePid();
  t.after(() => other.kill());
  await fs.writeFile(pidFile(env), String(other.pid), "utf8");
  const old = new Date(Date.now() - 30 * 60 * 1000);
  await fs.utimes(pidFile(env), old, old);
  const seat = await claimOwnership(env);
  assert.equal(seat.claimed, true);
  await releaseOwnership(env);
});

test("a contender never reads a half-written pid from a fresh claim", async (t) => {
  // The claim used to create an empty seat and write the pid into it as a
  // second step. A loser could read that window and, if the partial digits
  // happened to name a live process, rename a live winner's seat aside.
  // Creating the seat via link() of a fully written temp makes the content
  // visible atomically, so a read sees either no file or the complete pid.
  const { env } = tempEnv(t);
  const dir = env.LANE_DATA_DIR;
  await fs.mkdir(dir, { recursive: true });
  const seen = [];
  const stop = setInterval(async () => {
    try {
      seen.push(await fs.readFile(pidFile(env), "utf8"));
    } catch {
      // No seat yet — also a valid observation.
    }
  }, 0);
  try {
    const seat = await claimOwnership(env);
    assert.equal(seat.claimed, true);
  } finally {
    clearInterval(stop);
  }
  // Every observation that saw bytes must be a complete pid line, never a
  // truncated prefix of the process id.
  for (const text of seen) {
    if (!text) continue;
    assert.match(text, new RegExp(`^${process.pid} \\d+$`));
  }
  await releaseOwnership(env);
});

test("release only removes one's own seat", async (t) => {
  const { env } = tempEnv(t);
  await fs.writeFile(pidFile(env), "424242\n", "utf8");
  await releaseOwnership(env);
  assert.equal(await fs.readFile(pidFile(env), "utf8"), "424242\n");

  await fs.writeFile(pidFile(env), String(process.pid), "utf8");
  await releaseOwnership(env);
  await assert.rejects(() => fs.readFile(pidFile(env), "utf8"), { code: "ENOENT" });
});

test("a volume without hard-link support still claims the seat", async (t) => {
  const { env } = tempEnv(t);
  const realLink = fs.link;
  fs.link = async () => { const e = new Error("not supported"); e.code = "EPERM"; throw e; };
  try {
    const seat = await claimOwnership(env);
    assert.equal(seat.claimed, true);
    assert.equal(parsePid(await fs.readFile(pidFile(env), "utf8")), process.pid);
    await releaseOwnership(env);
  } finally {
    fs.link = realLink;
  }
});

test("the heartbeat stops touching a seat that no longer names this process", async (t) => {
  // The heartbeat used to `utimes` the seat unconditionally. After a takeover
  // that refreshed the *other* process's claim on its behalf: a third start was
  // refused as if the new owner were still alive after it died, and this process
  // kept serving on a seat that named someone else.
  const { env } = tempEnv(t);
  const seat = await claimOwnership(env);
  assert.equal(seat.claimed, true);
  assert.equal(await refreshSeat(env), true, "our own seat is refreshed");

  await fs.writeFile(pidFile(env), "424242\n", "utf8");
  assert.equal(await refreshSeat(env), false, "a seat naming another process is not ours");
  assert.equal(await fs.readFile(pidFile(env), "utf8"), "424242\n", "and is left exactly as written");
  await releaseOwnership(env);
});
