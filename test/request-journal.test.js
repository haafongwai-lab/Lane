import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { RequestJournal } from "../src/request-journal.js";

function tempDir(t, prefix = "lane-journal-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A pid that really exited: `process.pid + 1` may belong to a live process,
// and the journal no longer marks a live owner's rows as crashed.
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

// The journal on disk is a log: the last line for an id is its state. Tests
// read it the way the loader does, so a test never depends on how many
// intermediate lines a burst happened to produce.
function readLog(dir) {
  const text = fs.readFileSync(path.join(dir, "activity.jsonl"), "utf8");
  const byId = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      // A torn line is what the loader skips too; the helper must read the
      // file the same way, or a test would fail on its fixture rather than
      // on the behaviour.
      continue;
    }
    byId.set(row.id, row);
  }
  return [...byId.values()];
}

function writeLegacy(dir, rows) {
  fs.writeFileSync(path.join(dir, "activity.json"), JSON.stringify(rows));
}

function writeLog(dir, rows) {
  fs.writeFileSync(
    path.join(dir, "activity.jsonl"),
    rows.map((row) => `${JSON.stringify(row)}\n`).join("")
  );
}

test("RequestJournal marks requests left running by a dead process as failed", async (t) => {
  const dir = tempDir(t);
  const pid = await deadPid();
  writeLegacy(dir, [{
    id: "old",
    owner: pid,
    status: "running",
    startedAt: Date.now() - 5000,
    finishedAt: null,
    durationMs: null
  }]);

  const journal = new RequestJournal({ dir });
  const [request] = journal.list();
  assert.equal(request.status, "error");
  assert.match(request.error, /尚未完成/);
  assert.ok(request.finishedAt);
  assert.ok(request.durationMs >= 5000);
});

test("another Lane's live requests are left alone", async (t) => {
  const dir = tempDir(t);
  const other = await livePid();
  t.after(() => other.kill());
  writeLegacy(dir, [{
    id: "live",
    owner: other.pid,
    status: "running",
    startedAt: Date.now() - 1000,
    finishedAt: null,
    durationMs: null
  }]);

  // A second Lane opening the same journal must not decide the owner's
  // in-flight request crashed while its process is still running.
  const journal = new RequestJournal({ dir });
  assert.equal(journal.list()[0].status, "running");
});

test("the status snapshot carries only the newest requests, the journal keeps all", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  for (let index = 0; index < 30; index += 1) {
    journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3", rate: 1 });
  }
  assert.equal(journal.list().length, 30);
  assert.equal(journal.recent().length, 20);
  assert.equal(journal.recent(5).length, 5);
  // Newest first, so the route card's "latest request" is the first entry.
  assert.ok(journal.recent()[0].startedAt >= journal.recent()[19].startedAt);
  // Settle the debounce so it cannot write after the directory is removed.
  await journal.flush();
});

test("a reader journal follows the file the owner writes", async (t) => {
  const dir = tempDir(t);
  writeLegacy(dir, [{
    id: "live",
    owner: process.pid,
    status: "running",
    startedAt: Date.now() - 1000,
    finishedAt: null,
    durationMs: null
  }]);

  // The owner converts the legacy file when it starts. A shared reader never
  // rewrites the log — its migration raced the owner's appends and dropped
  // rows appended between the read and the write — so it only ever follows
  // what the owner produced.
  const owner = new RequestJournal({ dir });
  assert.equal(owner.list()[0].status, "running");

  // A secondary window reads the owner's file: its in-flight request is
  // genuinely running, and new rows appear as the owner writes them.
  const reader = new RequestJournal({ dir, shared: true });
  assert.equal(reader.list()[0].status, "running");

  owner.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3", rate: 1 });
  // The owner's writes are debounced; the flush is what puts them on disk.
  await owner.flush();
  assert.equal(reader.list().length, 2, "list() re-reads as the owner writes");
  // The owner's own view is unchanged by the reader.
  assert.equal(owner.list().length, 2);
  assert.equal(owner.list()[0].status, "running");
});

test("a reader journal that flushes does not overwrite the owner's file", async (t) => {
  const dir = tempDir(t);
  const owner = new RequestJournal({ dir });
  const first = owner.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  owner.finish(first.id, { status: "complete" });
  await owner.flush();

  const reader = new RequestJournal({ dir, shared: true });
  reader.list();
  // While the reader holds its snapshot, the owner records one more.
  const second = owner.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  owner.finish(second.id, { status: "complete" });
  await owner.flush();

  // The reader quitting (control.stop → flush) must not roll the file back
  // to the older snapshot it still holds in memory.
  await reader.flush();
  assert.equal(readLog(dir).length, 2, "the owner's newer rows survive the reader's flush");
});

test("credits come from the upstream's own report, not from arithmetic", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  // The exact usage object WorkBuddy's stream carries (measured on a real
  // account): `credit` is what the quota meter moves by — 8.60 credits for a
  // 45k-token request — while the token formula would have said 0.03.
  const record = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "glm-5.3", rate: 0.69 });
  journal.usage(record.id, {
    prompt_tokens: 45_000,
    completion_tokens: 500,
    total_tokens: 45_500,
    prompt_cache_hit_tokens: 0,
    credit: 7.28
  });
  const [row] = journal.list();
  assert.equal(row.credits, 7.28);
  assert.equal(row.creditsSource, "upstream");
  await journal.flush();
});

test("cache hits are read from the field the upstream actually fills", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  // This build's `cached_tokens` stays 0 while prompt_tokens_details carries
  // the hit; reading only the first made every row look uncached.
  const record = journal.start({ agent: "claude-desktop", endpoint: "/v1/messages", model: "deepseek-v4.1-flash", rate: 0.11 });
  journal.usage(record.id, {
    prompt_tokens: 20_013,
    completion_tokens: 50,
    total_tokens: 20_063,
    cached_tokens: 0,
    prompt_tokens_details: { cached_tokens: 19_840 },
    credit: 0.01
  });
  const [row] = journal.list();
  assert.equal(row.cachedTokens, 19_840);
  assert.equal(row.credits, 0.01);
  await journal.flush();
});

test("an upstream that names no cache figure is unknown, not a 0% hit", async (t) => {
  // Trae answers a bare prompt/completion count and its plugin marks that
  // `magpie_cache_unknown`. Recording it as 0 told every Trae request it had
  // a full cache miss, which is a claim the upstream never made.
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "dsh", endpoint: "/v1/chat/completions", model: "DeepSeek-V4-Flash-Official-max", rate: 0.2 });
  journal.usage(record.id, {
    prompt_tokens: 48_914,
    completion_tokens: 135,
    total_tokens: 49_049,
    magpie_cache_unknown: true
  });
  const [row] = journal.list();
  assert.equal(row.cachedTokens, 0);
  assert.equal(row.cacheUnknown, true, "the page shows — instead of 0%");
  await journal.flush();
});

test("a cache figure the upstream did name is not unknown", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "claude-desktop", endpoint: "/v1/messages", model: "hy3", rate: 0 });
  journal.usage(record.id, {
    prompt_tokens: 1000,
    completion_tokens: 10,
    prompt_tokens_details: { cached_tokens: 0 }
  });
  assert.equal(journal.list()[0].cacheUnknown, false, "a named 0 is a real miss");
  await journal.flush();
});

test("a cache hit larger than its input is clamped to the input", async (t) => {  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "claude-desktop", endpoint: "/v1/messages", model: "hy3", rate: 0 });
  journal.usage(record.id, { prompt_tokens: 1000, completion_tokens: 0, prompt_cache_hit_tokens: 5000 });
  assert.equal(journal.list()[0].cachedTokens, 1000);
  await journal.flush();
});

test("cache writes are recorded separately from cache reads", async (t) => {
  // A request can reuse a prefix (read) and also store a longer one (write).
  // The two must stay apart: a stalled read count with climbing writes means
  // the prefix is being rebuilt, which reads differently from a dead prefix.
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "claude-desktop", endpoint: "/v1/messages", model: "hy3", rate: 0 });
  journal.usage(record.id, {
    prompt_tokens: 20_000,
    completion_tokens: 50,
    prompt_tokens_details: { cached_tokens: 19_000 },
    cache_creation_input_tokens: 640
  });
  const row = journal.list()[0];
  assert.equal(row.cachedTokens, 19_000, "reads stay in cachedTokens");
  assert.equal(row.cacheCreationTokens, 640, "writes get their own counter");
  await journal.flush();
});

test("cache writes keep the largest figure and accept the vendor spellings", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "dsh", endpoint: "/v1/chat/completions", model: "hy3", rate: 0 });
  // The cumulative write count arrives in a late chunk; a trailing ping with
  // a smaller figure must not erase it, same rule as cache reads.
  journal.usage(record.id, { prompt_tokens: 1000, cacheCreationInputTokens: 900 });
  journal.usage(record.id, { prompt_tokens: 1000, cache_creation_input_tokens: 400 });
  assert.equal(journal.list()[0].cacheCreationTokens, 900);
  await journal.flush();
});

test("a row that never names cache writes still has a zero counter", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "claude-desktop", endpoint: "/v1/messages", model: "hy3", rate: 0 });
  journal.usage(record.id, { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 500 } });
  assert.equal(journal.list()[0].cacheCreationTokens, 0);
  await journal.flush();
});

test("a later chunk with no cache figure does not erase a cache hit already seen", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3", rate: 0 });
  // The final chunk carries the real hit; a late ping or a retry then reports
  // only this build's known-stale `cached_tokens: 0`. The hit must survive: a
  // count that arrived once is knowledge, and 0 here is not a real miss.
  journal.usage(record.id, {
    prompt_tokens: 20_000,
    completion_tokens: 50,
    total_tokens: 20_050,
    prompt_tokens_details: { cached_tokens: 19_840 }
  });
  journal.usage(record.id, {
    prompt_tokens: 20_000,
    completion_tokens: 50,
    total_tokens: 20_050,
    cached_tokens: 0
  });
  const row = journal.list()[0];
  assert.equal(row.cachedTokens, 19_840, "the later zero must not erase the named hit");
  assert.equal(row.cacheUnknown, false, "a cache figure named earlier stays known");
  await journal.flush();
});

test("a request the upstream does not cost is an estimate at the calibrated price", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  // A usage report with no `credit` — an older build's upstream, or a proxy
  // that strips it — falls back to the token formula, priced at what the
  // upstream actually charged for the model on its billed rows; the
  // catalogue's relative multiple is not a price and never costs.
  const priced = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3", rate: 0.02 });
  journal.usage(priced.id, { prompt_tokens: 1_000_000, completion_tokens: 0, credit: 5 });
  const record = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3", rate: 0.02 });
  journal.usage(record.id, { prompt_tokens: 250_000, completion_tokens: 250_000 });
  const rows = journal.list();
  assert.equal(rows[0].totalTokens, 500_000);
  assert.equal(rows[0].credits, 2.5);
  assert.equal(rows[0].creditsSource, "estimate");
  assert.equal(rows[1].credits, 5);
  assert.equal(rows[1].creditsSource, "upstream");

  // A model with no billed history has no calibrated price, so the row
  // stays uncosted rather than being counted as free — or priced by a
  // multiple that is not a price.
  const unknown = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "mystery" });
  journal.usage(unknown.id, { prompt_tokens: 1000, completion_tokens: 0 });
  assert.equal(journal.list()[0].credits, null);
  await journal.flush();
});

test("a request remembers the project it came from", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  journal.start({
    agent: "codex", endpoint: "/v1/responses", model: "hy3",
    project: "c:\\repo\\lane", projectName: "lane"
  });
  const [row] = journal.list();
  assert.equal(row.project, "c:\\repo\\lane");
  assert.equal(row.projectName, "lane");

  // A client that names no directory keeps an empty project rather than a
  // made-up bucket.
  journal.start({ agent: "openai", endpoint: "/v1/chat/completions", model: "hy3" });
  assert.equal(journal.list()[0].project, "");
  assert.equal(journal.list()[0].projectName, "");
  await journal.flush();
});

test("a burst of notes becomes one write, a finish reaches the disk at once", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  journal.note(record.id, { firstTextMs: 12 });
  journal.note(record.id, { firstTextMs: 20 });
  // Nothing forced a write yet: the debounce is still holding it back.
  assert.equal(fs.existsSync(path.join(dir, "activity.jsonl")), false);
  journal.finish(record.id, { status: "complete" });
  await journal.flush();
  // The burst collapsed: the row's final state, written once.
  const lines = fs.readFileSync(path.join(dir, "activity.jsonl"), "utf8")
    .split("\n").filter(Boolean);
  assert.equal(lines.length, 1, "one line for the whole request");
  const [row] = readLog(dir);
  assert.equal(row.status, "complete");
  assert.equal(row.firstTextMs, 20);
});

test("a request remembers the context window it was served in", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3", contextWindow: 192_000 });
  assert.equal(journal.list()[0].contextWindow, 192_000);

  // The upstream says 0 when it cannot say, and a start without the field is
  // the same: both read as unknown rather than a zero-wide window.
  journal.start({ agent: "codex", endpoint: "/v1/responses", model: "mystery", contextWindow: 0 });
  journal.start({ agent: "codex", endpoint: "/v1/responses", model: "mystery" });
  assert.equal(journal.list()[0].contextWindow, null);
  assert.equal(journal.list()[1].contextWindow, null);
  await journal.flush();
});

test("a corrupt journal is set aside, not overwritten", async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "activity.json"), "{ not json");
  const journal = new RequestJournal({ dir });
  assert.equal(journal.list().length, 0);
  // The broken file survives for forensics instead of being erased by the
  // next save, which would lose the history twice over.
  assert.equal(fs.existsSync(path.join(dir, "activity.json.corrupt")), true);
  journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  await journal.flush();
  assert.equal(readLog(dir).length, 1);
  assert.equal(fs.existsSync(path.join(dir, "activity.json.corrupt")), true);
});

test("a running row older than a day counts as crashed even if its pid lives", async (t) => {
  const dir = tempDir(t);
  // Windows recycles pids: whatever process now owns the recorded pid does
  // not make the row alive. Older than any real generation settles it.
  const other = await livePid();
  t.after(() => other.kill());
  writeLegacy(dir, [{
    id: "zombie",
    owner: other.pid,
    status: "running",
    startedAt: Date.now() - 25 * 60 * 60 * 1000,
    finishedAt: null,
    durationMs: null
  }]);
  const journal = new RequestJournal({ dir });
  const [row] = journal.list();
  assert.equal(row.status, "error");
  assert.match(row.error, /尚未完成/);
});

test("an unreadable-but-present journal is never overwritten", async (t) => {
  // A persistent read failure (a directory in the file's place stands in for
  // a locked file): the journal keeps running in memory but its writes are
  // held back, so the unreadable original survives instead of being replaced
  // by a journal that started empty.
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, "activity.jsonl"));
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  journal.usage(record.id, { prompt_tokens: 10, completion_tokens: 2 });
  await journal.flush();
  // Still a directory — nothing was written over it.
  assert.ok(fs.statSync(path.join(dir, "activity.jsonl")).isDirectory());
  // The in-memory row is intact for the running session.
  assert.equal(journal.list()[0].totalTokens, 12);
});

test("crash-leftover tmp files are cleaned on load", async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "activity.jsonl.999999.tmp"), "[]");
  fs.writeFileSync(path.join(dir, "unrelated.json.999999.tmp"), "[]");
  new RequestJournal({ dir });
  assert.equal(fs.existsSync(path.join(dir, "activity.jsonl.999999.tmp")), false);
  assert.equal(fs.existsSync(path.join(dir, "unrelated.json.999999.tmp")), true);
});

test("clearBeforeToday keeps today and running rows, drops the rest", async (t) => {
  const dir = tempDir(t);
  const now = new Date();
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  const journal = new RequestJournal({ dir });
  journal.requests = [
    { id: "old", startedAt: midnight.getTime() - 36e5, status: "complete" },
    { id: "yesterday-running", startedAt: midnight.getTime() - 36e5, status: "running" },
    { id: "today", startedAt: midnight.getTime() + 60e3, status: "complete" },
    { id: "now-running", startedAt: midnight.getTime() - 36e5, status: "running" }
  ];
  const removed = journal.clearBeforeToday(now.getTime());
  assert.equal(removed, 1);
  assert.deepEqual([...journal.list().map((row) => row.id)].sort(), ["now-running", "today", "yesterday-running"]);
});

test("countBeforeToday sees old history the recent window would hide", async (t) => {
  // A busy day fills the newest-20 window with today's rows while thousands
  // of old rows remain; the snapshot's count must come from the whole
  // journal, or the clear button never offers itself.
  const dir = tempDir(t);
  const now = new Date();
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  const journal = new RequestJournal({ dir });
  journal.requests = [
    { id: "old-1", startedAt: midnight.getTime() - 36e5, status: "complete" },
    { id: "old-running", startedAt: midnight.getTime() - 36e5, status: "running" },
    ...Array.from({ length: 25 }, (_, i) => ({
      id: `today-${i}`, startedAt: midnight.getTime() + (i + 1) * 60e3, status: "complete"
    }))
  ];
  assert.equal(journal.countBeforeToday(now.getTime()), 1);
  // And after a clear it reports zero.
  journal.clearBeforeToday(now.getTime());
  assert.equal(journal.countBeforeToday(now.getTime()), 0);
});

test("removeByIds deletes exactly the named rows and spares running ones", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  journal.requests = [
    { id: "a", startedAt: Date.now(), status: "complete" },
    { id: "b", startedAt: Date.now(), status: "error" },
    { id: "c", startedAt: Date.now(), status: "running" },
    { id: "d", startedAt: Date.now(), status: "complete" }
  ];
  // "c" is named but live: it stays. "zzz" does not exist and is ignored.
  const removed = journal.removeByIds(["a", "b", "c", "zzz"]);
  assert.equal(removed, 2);
  assert.deepEqual(journal.list().map((row) => row.id).sort(), ["c", "d"]);
  await journal.flush();
  assert.deepEqual(readLog(dir).map((row) => row.id).sort(), ["c", "d"]);
  // An empty pick is a no-op, not a wipe.
  assert.equal(journal.removeByIds([]), 0);
  assert.equal(journal.list().length, 2);
});

test("a change appends one line instead of rewriting the journal", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  journal.finish(record.id, { status: "complete" });
  await journal.flush();
  const first = fs.statSync(path.join(dir, "activity.jsonl")).size;

  // A second request must grow the file by its own line, not rewrite it:
  // the cost of a write is the cost of one row, whatever the history holds.
  const second = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  journal.finish(second.id, { status: "complete" });
  await journal.flush();
  const after = fs.statSync(path.join(dir, "activity.jsonl")).size;
  assert.ok(after > first, "the log grew");
  // Two rows of history cost well under a kilobyte each; a full rewrite of
  // the array would have been the whole file again.
  assert.ok(after - first < 4096, `append cost ${after - first} bytes`);
  assert.equal(readLog(dir).length, 2);
});

test("the last line for a row wins", async (t) => {
  const dir = tempDir(t);
  writeLog(dir, [
    { id: "a", startedAt: Date.now(), status: "running", model: "hy3" },
    { id: "a", startedAt: Date.now(), status: "complete", model: "hy3", totalTokens: 9 },
    { id: "b", startedAt: Date.now(), status: "complete", model: "hy3" }
  ]);
  const journal = new RequestJournal({ dir });
  const row = journal.list().find((entry) => entry.id === "a");
  assert.equal(row.status, "complete");
  assert.equal(row.totalTokens, 9);
  assert.equal(journal.list().length, 2, "an id appears once however often it was appended");
});

test("a torn last line costs one row, not the history", async (t) => {
  const dir = tempDir(t);
  const stamp = Date.now();
  fs.writeFileSync(
    path.join(dir, "activity.jsonl"),
    `${JSON.stringify({ id: "a", startedAt: stamp, status: "complete" })}\n`
    + `${JSON.stringify({ id: "b", startedAt: stamp, status: "complete" })}\n`
    + '{"id":"c","startedAt":170000'
  );
  const journal = new RequestJournal({ dir });
  assert.deepEqual(journal.list().map((row) => row.id).sort(), ["a", "b"]);
  // Saving still works: the torn tail does not put the journal read-only.
  journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  await journal.flush();
  assert.equal(readLog(dir).length, 3);
});

test("the old array file is converted once, and the conversion keeps its rows", async (t) => {
  const dir = tempDir(t);
  const stamp = Date.now();
  writeLegacy(dir, [
    { id: "old-1", startedAt: stamp - 1000, status: "complete", model: "hy3" },
    { id: "old-2", startedAt: stamp, status: "complete", model: "hy3" }
  ]);
  const journal = new RequestJournal({ dir });
  assert.deepEqual(journal.list().map((row) => row.id).sort(), ["old-1", "old-2"]);
  assert.equal(fs.existsSync(path.join(dir, "activity.json")), false, "the old file is gone");
  assert.equal(readLog(dir).length, 2, "the log holds what the array held");

  // Reopening reads the log; nothing is converted twice.
  const again = new RequestJournal({ dir });
  assert.equal(again.list().length, 2);
  await again.flush();
  assert.equal(readLog(dir).length, 2);
});

test("a run of appends compacts the log back to one line per row", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  // Force the threshold with a handful of rows rather than thousands.
  journal.appends = Number.MAX_SAFE_INTEGER;
  const record = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  journal.note(record.id, { firstTextMs: 5 });
  journal.note(record.id, { firstTextMs: 9 });
  journal.finish(record.id, { status: "complete" });
  await journal.flush();
  // The whole burst reached the disk as one line, and the compaction that
  // followed reset the counter ready for the next run.
  const lines = fs.readFileSync(path.join(dir, "activity.jsonl"), "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 1);
  assert.equal(journal.appends, 0);
  const [row] = readLog(dir);
  assert.equal(row.status, "complete");
  assert.equal(row.firstTextMs, 9);
});

test("a removal compacts the log so dropped rows leave it", async (t) => {
  const dir = tempDir(t);
  writeLog(dir, [
    { id: "keep", startedAt: Date.now(), status: "complete", project: "p" },
    { id: "drop", startedAt: Date.now(), status: "complete", project: "p" }
  ]);
  const journal = new RequestJournal({ dir });
  assert.equal(journal.removeByIds(["drop"]), 1);
  await journal.flush();
  assert.deepEqual(readLog(dir).map((row) => row.id), ["keep"],
    "the removed row is not left behind as an older line");
});

test("a row appended during compaction is not lost by the rename-over", async (t) => {
  // The old compact() wrote a replacement and renamed it over the log. A
  // line appended between those two steps went to the old inode and vanished.
  // The hard-link snapshot must carry such rows forward past the rename.
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  writeLog(dir, [{ id: "keep", startedAt: Date.now(), status: "complete", project: "p" }]);
  journal.load();

  // Inject an append at the moment compact() has written the replacement
  // but has not yet renamed it into place — exactly the lossy window.
  const realWriteFile = fsp.writeFile;
  const realRename = fsp.rename;
  let injected = false;
  fsp.writeFile = async function (...args) {
    const result = await realWriteFile.apply(this, args);
    if (String(args[0]).includes(".tmp") && !injected) {
      injected = true;
      await fsp.appendFile(
        path.join(dir, "activity.jsonl"),
        `${JSON.stringify({ id: "during", startedAt: Date.now(), status: "complete", project: "p" })}\n`
      );
    }
    return result;
  };
  try {
    await journal.compact();
  } finally {
    fsp.writeFile = realWriteFile;
    fsp.rename = realRename;
  }
  assert.equal(injected, true, "the append landed inside the compaction window");
  const ids = readLog(dir).map((row) => row.id);
  assert.ok(ids.includes("keep"));
  assert.ok(ids.includes("during"), "the concurrent append survived the rename");
});

test("a failed append keeps the rows for the next attempt", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  journal.finish(record.id, { status: "complete" });
  // Make the append fail: a directory where the log belongs.
  fs.mkdirSync(path.join(dir, "activity.jsonl"));
  await journal.flush();
  // The row is still queued, not lost.
  assert.ok(journal.pending.size >= 1, "the row is retained for the next write");
  // Clear the obstacle: the next write lands the row.
  fs.rmdirSync(path.join(dir, "activity.jsonl"));
  await journal.flush();
  const [row] = readLog(dir);
  assert.equal(row.id, record.id);
  assert.equal(row.status, "complete");
});

test("a legacy file met again does not drop rows the log already holds", async (t) => {
  // The real sequence seen on this machine: the gateway converted once, then
  // an old-file copy reappeared (a running instance still writing it). The
  // second conversion must merge, not overwrite — the first version lost
  // everything the new build had recorded in between.
  const dir = tempDir(t);
  const stamp = Date.now();
  writeLegacy(dir, [{ id: "from-array", startedAt: stamp - 1000, status: "complete" }]);
  const first = new RequestJournal({ dir });
  assert.equal(first.list().length, 1);
  const live = first.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  first.finish(live.id, { status: "complete" });
  await first.flush();

  // The old file is back, holding a different row.
  writeLegacy(dir, [{ id: "array-again", startedAt: stamp, status: "complete" }]);
  const second = new RequestJournal({ dir });
  const ids = second.list().map((row) => row.id).sort();
  assert.deepEqual(ids, ["array-again", "from-array", live.id].sort(),
    "both the log's rows and the array's survive");
  assert.equal(fs.existsSync(path.join(dir, "activity.json")), false);
});

test("converting the same legacy file twice is idempotent", async (t) => {
  const dir = tempDir(t);
  writeLegacy(dir, [{ id: "a", startedAt: Date.now(), status: "complete" }]);
  new RequestJournal({ dir });
  // A second pass over a log that already holds the row must not duplicate
  // it. The loader keeps one row per id, so the assertion is on row count.
  writeLegacy(dir, [{ id: "a", startedAt: Date.now(), status: "complete" }]);
  const again = new RequestJournal({ dir });
  assert.equal(again.list().length, 1);
  await again.flush();
  assert.equal(readLog(dir).length, 1);
});

test("a failed append is retried without waiting for more traffic", async (t) => {
  // A write that failed put its rows back in `pending` but scheduled nothing,
  // so with no further requests they sat in memory until shutdown — or were
  // lost on a crash.
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  await journal.flush();
  // Make the directory unwritable for the next append by replacing the log
  // with a directory of the same name — appendFile then fails with EISDIR.
  const log = path.join(dir, "activity.jsonl");
  fs.rmSync(log, { force: true });
  fs.mkdirSync(log);
  journal.note(record.id, { firstTextMs: 42 });
  await journal.write();
  assert.ok(journal.pending.has(record.id), "the row is back in pending");
  assert.ok(journal.retryTimer, "and a retry is scheduled");
  // Restore the file: the scheduled retry is what carries the row, with no
  // further journal activity at all.
  fs.rmdirSync(log);
  await journal.flush();
  const stored = readLog(dir).find((row) => row.id === record.id);
  assert.equal(stored?.firstTextMs, 42);
});

test("a legacy file that will not go away does not grow the log", async (t) => {
  // A running instance can hold activity.json open, so the conversion may
  // find it again on the next start. Content-wise that is idempotent; the
  // file must not accumulate a fresh copy of every row each time.
  const dir = tempDir(t);
  const stamp = Date.now();
  const array = [{ id: "a", startedAt: stamp, status: "complete" }];
  writeLegacy(dir, array);
  new RequestJournal({ dir });
  const once = fs.statSync(path.join(dir, "activity.jsonl")).size;

  for (let round = 0; round < 3; round++) {
    writeLegacy(dir, array);
    new RequestJournal({ dir });
  }
  const after = fs.statSync(path.join(dir, "activity.jsonl")).size;
  assert.equal(after, once, "the log is the same size after repeated conversions");
  assert.equal(readLog(dir).length, 1);
});

test("an unchanged legacy file is converted only once", async (t) => {
  // A previous build still installed beside this one keeps writing
  // activity.json. Without a persisted stamp the conversion ran on every
  // start, rewriting the whole log each time for rows already present.
  const dir = tempDir(t);
  writeLegacy(dir, [{ id: "a", startedAt: Date.now(), status: "complete" }]);
  new RequestJournal({ dir });
  // The legacy file stays (the old build holds it open) and is not touched:
  // the same mtime and size must not trigger a second conversion.
  const sizeBefore = fs.statSync(path.join(dir, "activity.jsonl")).size;
  const mtimeBefore = fs.statSync(path.join(dir, "activity.jsonl")).mtimeMs;

  new RequestJournal({ dir });
  assert.equal(fs.statSync(path.join(dir, "activity.jsonl")).size, sizeBefore);
  assert.equal(fs.statSync(path.join(dir, "activity.jsonl")).mtimeMs, mtimeBefore,
    "the log was not rewritten for a file it already absorbed");
});

test("a changed legacy file is converted again", async (t) => {
  const dir = tempDir(t);
  writeLegacy(dir, [{ id: "a", startedAt: Date.now(), status: "complete" }]);
  new RequestJournal({ dir });
  // The old build wrote one more request: different bytes, so it must be
  // absorbed rather than skipped.
  writeLegacy(dir, [
    { id: "a", startedAt: Date.now(), status: "complete" },
    { id: "b", startedAt: Date.now(), status: "complete" }
  ]);
  const journal = new RequestJournal({ dir });
  assert.deepEqual(journal.list().map((row) => row.id).sort(), ["a", "b"]);
});

// Three comparable rows, so the journal has a baseline to judge against.
// They are what a cache-assisted request of this size actually costs.
function seedPeers(journal, { model = "deepseek-v4.1-flash", size = 300_000, reuse = 299_000, credit = 0.2 } = {}) {
  for (let i = 0; i < 3; i += 1) {
    const peer = journal.start({ agent: "codex", endpoint: "/v1/responses", model });
    journal.usage(peer.id, {
      prompt_tokens: size,
      prompt_tokens_details: { cached_tokens: reuse },
      completion_tokens: 300,
      credit
    });
  }
}

test("a charge far above its comparable requests is flagged", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  seedPeers(journal);
  // Same size, same cache share, but billed as if the cache had not been
  // there: the shape a lost cache discount takes.
  const runaway = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "deepseek-v4.1-flash" });
  journal.usage(runaway.id, {
    prompt_tokens: 300_000,
    prompt_tokens_details: { cached_tokens: 299_000 },
    completion_tokens: 300,
    credit: 9
  });
  const row = journal.list().find((r) => r.id === runaway.id);
  assert.equal(row.anomaly, true);
});

test("an expensive cold-cache read is the model's own tariff, not an anomaly", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  // A whole conversation resent with no cached prefix. It is genuinely
  // expensive, and it is exactly what the request should cost.
  for (let i = 0; i < 3; i += 1) {
    const peer = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "glm-5.3-flash" });
    journal.usage(peer.id, { prompt_tokens: 500_000, completion_tokens: 200, credit: 8 });
  }
  const cold = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "glm-5.3-flash" });
  journal.usage(cold.id, { prompt_tokens: 500_000, completion_tokens: 200, credit: 8.2 });
  const row = journal.list().find((r) => r.id === cold.id);
  assert.equal(row.anomaly, undefined, "a cold 500k-token prompt at full price is normal");
});

test("a big prompt is not compared against the model's small traffic", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  // The bulk of traffic is tiny; the request under test is 180x its size and
  // costs 10x a small row while being billed correctly for its size.
  for (let i = 0; i < 6; i += 1) {
    const small = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "deepseek-v4.1-flash" });
    journal.usage(small.id, {
      prompt_tokens: 4_800,
      prompt_tokens_details: { cached_tokens: 4_700 },
      completion_tokens: 50,
      credit: 1.4
    });
  }
  // Big enough to clear the absolute gate, so only the size comparison can
  // keep it unflagged: 9 credits is 6x the model's small-traffic median of
  // 1.4 but the right price for an 860k-token prompt.
  const large = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "deepseek-v4.1-flash" });
  journal.usage(large.id, {
    prompt_tokens: 860_000,
    prompt_tokens_details: { cached_tokens: 859_000 },
    completion_tokens: 300,
    credit: 9
  });
  const row = journal.list().find((r) => r.id === large.id);
  assert.equal(row.anomaly, undefined, "a different prompt size is not comparable");
});

test("a model with no baseline yet claims nothing", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  // kimi costs 14 credits a request; the first three of the day are not
  // anomalies, they are simply kimi.
  for (let i = 0; i < 3; i += 1) {
    const first = journal.start({ agent: "claude-desktop", endpoint: "/v1/messages", model: "kimi-k3.1-pro" });
    journal.usage(first.id, {
      input_tokens: 420_000,
      cache_read_input_tokens: 419_000,
      output_tokens: 200,
      credit: 14 + i / 10
    });
    const row = journal.list().find((r) => r.id === first.id);
    assert.notEqual(row.anomaly, true, "nothing is anomalous until there is something to compare against");
  }
});

test("a flag written by an older rule is recomputed on load", async (t) => {
  const dir = tempDir(t);
  const stamp = Date.now() - 60_000;
  // A row the previous rule flagged only because it was expensive, with no
  // cache reuse at all - impossible under the current rule.
  writeLog(dir, [
    { id: "cold", startedAt: stamp, status: "complete", model: "deepseek-v4.1-flash",
      agent: "dsh", inputTokens: 297_462, cachedTokens: 0, outputTokens: 608,
      credits: 8.57, creditsSource: "upstream", anomaly: true }
  ]);
  const journal = new RequestJournal({ dir });
  const [row] = journal.list();
  assert.equal(row.anomaly, undefined, "the stored judgement is not trusted");
});

test("an estimated row is never flagged", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "huge-model" });
  // No upstream credit: the token formula fills in. A fabricated number
  // flagging itself would be the gateway alarming on its own guess.
  journal.usage(record.id, { prompt_tokens: 900_000, completion_tokens: 50_000 });
  const [row] = journal.list();
  assert.equal(row.anomaly, undefined);
});

test("an upstream error is masked before it reaches the journal file", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "hy3" });
  await journal.finish(record.id, {
    status: "error",
    error: "upstream rejected key sk-abcdefghijklmnopqrstuvwx and password=Hunter2!"
  });
  const [row] = readLog(dir);
  assert.doesNotMatch(row.error, /sk-abcdefghijklmnopqrstuvwx|Hunter2!/);
  assert.match(row.error, /«redacted»/);
});

test("a correct charge in a split price cluster is not flagged", async (t) => {
  // Measured on this machine: at 500k tokens and ~75% cache reuse the same
  // model bills either ~3.9 or ~8.5 credits depending on how many tokens the
  // vendor re-read. The two clusters are far enough apart that their combined
  // median sits in the empty valley between them, and every row of the upper
  // cluster looked twice the "usual" price while being billed correctly. A
  // whole DSH session of correct charges carried the anomaly mark this way.
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const size = 500_000;
  const cached = 375_000; // 75% reuse
  const seed = (credit, out) => {
    const row = journal.start({ agent: "dsh", endpoint: "/v1/chat/completions", model: "deepseek-v4.1-flash" });
    journal.usage(row.id, {
      prompt_tokens: size,
      prompt_tokens_details: { cached_tokens: cached },
      completion_tokens: out,
      credit
    });
  };
  // The lower cluster (a light re-read) and the upper one (a heavier re-read)
  // both exist and are both correct.
  for (let i = 0; i < 4; i += 1) seed(3.9, 200);
  for (let i = 0; i < 4; i += 1) seed(8.5, 200);
  const row = journal.start({ agent: "dsh", endpoint: "/v1/chat/completions", model: "deepseek-v4.1-flash" });
  journal.usage(row.id, {
    prompt_tokens: size,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens: 192,
    credit: 8.69
  });
  const judged = journal.list().find((r) => r.id === row.id);
  assert.equal(judged.anomaly, undefined, "the same price as its own cluster is not an anomaly");
});

test("a price several times its peers' is still flagged", async (t) => {
  // Price, not total: same size and cache share, but four times the credits
  // per billable token.
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const size = 500_000;
  const cached = 375_000;
  for (let i = 0; i < 4; i += 1) {
    const peer = journal.start({ agent: "dsh", endpoint: "/v1/chat/completions", model: "deepseek-v4.1-flash" });
    journal.usage(peer.id, {
      prompt_tokens: size, prompt_tokens_details: { cached_tokens: cached }, completion_tokens: 200, credit: 2
    });
  }
  const row = journal.start({ agent: "dsh", endpoint: "/v1/chat/completions", model: "deepseek-v4.1-flash" });
  journal.usage(row.id, {
    prompt_tokens: size, prompt_tokens_details: { cached_tokens: cached }, completion_tokens: 200, credit: 8
  });
  assert.equal(journal.list().find((r) => r.id === row.id).anomaly, true);
});

test("another model's traffic is not the baseline for an incremental judgement", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  // A cheap model with a deep history: at the same prompt size and cache
  // share it bills about a quarter of the price per billable token.
  for (let i = 0; i < 4; i += 1) {
    const cheap = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "cheap-model" });
    journal.usage(cheap.id, {
      prompt_tokens: 100_000,
      prompt_tokens_details: { cached_tokens: 55_000 },
      completion_tokens: 100_000,
      credit: 5
    });
  }
  // The expensive model's first charge: it has no same-model baseline, so
  // there is nothing for it to be an outlier against. Judging it against the
  // cheap model's history flagged a correct charge, and the flag vanished on
  // the next prune, when judgeAll re-grouped the pools by model.
  const first = journal.start({ agent: "codex", endpoint: "/v1/responses", model: "expensive-model" });
  journal.usage(first.id, {
    prompt_tokens: 100_000,
    prompt_tokens_details: { cached_tokens: 60_000 },
    completion_tokens: 0,
    credit: 5
  });
  assert.equal(journal.list().find((r) => r.id === first.id).anomaly, undefined,
    "a cheap model's history is not this model's usual price");
  journal.judgeAll();
  assert.equal(journal.list().find((r) => r.id === first.id).anomaly, undefined,
    "and a full re-judge agrees");
});

test("an independent cache read larger than the prompt grows the input", async (t) => {
  // Trae reports cache_read_input_tokens beside prompt_tokens; when it is
  // larger, prompt_tokens excludes the cached prefix. Clamping recorded 100%
  // cache use and almost no billable input — measured: prompt 2000 + cached
  // 18000 became billable 50 instead of 2050.
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  const record = journal.start({ agent: "trae", endpoint: "/v1/chat/completions", model: "hy3" });
  journal.usage(record.id, {
    prompt_tokens: 2000,
    completion_tokens: 50,
    total_tokens: 2050,
    cache_read_input_tokens: 18000,
    credit: 1
  });
  const [row] = journal.list();
  assert.equal(row.inputTokens, 20000, "the cached prefix is part of the prompt");
  assert.equal(row.cachedTokens, 18000);
  assert.equal(row.cacheUnknown, false, "a named cache figure is knowledge");
  await journal.flush();
});

test("a deleted id appended during compaction does not come back", async (t) => {
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  writeLog(dir, [
    { id: "keep", startedAt: Date.now(), status: "complete", project: "p" },
    { id: "drop", startedAt: Date.now(), status: "complete", project: "p" }
  ]);
  journal.load();
  assert.equal(journal.removeByIds(["drop"]), 1);

  // A concurrent writer finishes the deleted row while compact() is midway;
  // the pinned-inode tail would otherwise replay it into the new log.
  const realWriteFile = fsp.writeFile;
  let injected = false;
  fsp.writeFile = async function (...args) {
    const result = await realWriteFile.apply(this, args);
    if (String(args[0]).includes(".tmp") && !injected) {
      injected = true;
      await fsp.appendFile(
        path.join(dir, "activity.jsonl"),
        `${JSON.stringify({ id: "drop", startedAt: Date.now(), status: "complete", project: "p" })}
`
      );
    }
    return result;
  };
  try {
    await journal.compact();
  } finally {
    fsp.writeFile = realWriteFile;
  }
  assert.equal(injected, true);
  const ids = readLog(dir).map((row) => row.id);
  assert.ok(ids.includes("keep"));
  assert.ok(!ids.includes("drop"), "the deleted row stayed deleted");
});

test("a follower's load leaves a live writer's compaction files alone", async (t) => {
  // cleanupTmp() removed every `activity.jsonl.*.tmp` on load, and a follower's
  // load runs on each change of the owner's log — right while the owner may be
  // compacting. Deleting the pinned snapshot there lost the rows the rewrite
  // was supposed to carry forward; deleting the target made the rename fail.
  const dir = tempDir(t);
  const alive = await livePid();
  t.after(() => alive.kill());
  const target = path.join(dir, `activity.jsonl.${alive.pid}.tmp`);
  const snapshot = path.join(dir, `activity.jsonl.${alive.pid}.deadbeef.snap.tmp`);
  fs.writeFileSync(target, "");
  fs.writeFileSync(snapshot, "");
  fs.writeFileSync(path.join(dir, "activity.jsonl"), `${JSON.stringify({ id: "a", startedAt: 1, status: "complete" })}
`);

  new RequestJournal({ dir, shared: true });

  assert.equal(fs.existsSync(target), true, "a live writer's rewrite target survives");
  assert.equal(fs.existsSync(snapshot), true, "the pinned snapshot survives");
});

test("a dead writer's temp is still cleaned on load", async (t) => {
  const dir = tempDir(t);
  const gone = await deadPid();
  const leftover = path.join(dir, `activity.jsonl.${gone}.tmp`);
  const snapshot = path.join(dir, `activity.jsonl.${gone}.deadbeef.snap.tmp`);
  fs.writeFileSync(leftover, "");
  fs.writeFileSync(snapshot, "");
  new RequestJournal({ dir });
  assert.equal(fs.existsSync(leftover), false);
  assert.equal(fs.existsSync(snapshot), false);
});

test("a volume without hard links declines to compact instead of losing an append", async (t) => {
  // The rewrite renames over the log; without the pinned inode, a row another
  // writer appended during that window goes to the old file and vanishes. The
  // rewrite is only a space optimisation, so the safe answer is not to run it —
  // owner.js handles the same filesystem limit explicitly for the seat.
  const dir = tempDir(t);
  const journal = new RequestJournal({ dir });
  writeLog(dir, [{ id: "keep", startedAt: Date.now(), status: "complete", project: "p" }]);
  journal.load();

  const log = path.join(dir, "activity.jsonl");
  const realLink = fsp.link;
  fsp.link = async () => {
    // An append lands at the moment the snapshot should have been taken.
    fs.appendFileSync(log, `${JSON.stringify({ id: "during", startedAt: Date.now(), status: "complete", project: "p" })}
`);
    const error = new Error("hard links are not supported here");
    error.code = "EPERM";
    throw error;
  };
  try {
    await journal.compact();
  } finally {
    fsp.link = realLink;
  }

  const ids = readLog(dir).map((row) => row.id);
  assert.ok(ids.includes("keep"));
  assert.ok(ids.includes("during"), "the concurrent append survives because no rewrite ran");
});

test("an unreadable journal is never rewritten, even when a removal asks for it", async (t) => {
  // load() says the file "stays untouched until it reads again", but readOnly
  // was never consulted: the next compaction rebuilt the log from the handful
  // of rows in memory and dropped every row it had failed to read.
  const dir = tempDir(t);
  const log = path.join(dir, "activity.jsonl");
  const history = JSON.stringify({ id: "old", startedAt: Date.now() - 3600_000, status: "complete" });
  fs.writeFileSync(log, `${history}
`);

  const realRead = fs.readFileSync;
  const file = log;
  let failures = 1;
  fs.readFileSync = function (target, ...rest) {
    if (String(target) === file && failures > 0) {
      failures -= 1;
      throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
    }
    return realRead.call(this, target, ...rest);
  };
  let journal;
  try {
    journal = new RequestJournal({ dir });
  } finally {
    fs.readFileSync = realRead;
  }
  assert.equal(journal.requests.length, 0, "nothing was read");

  // A clear is a removal, which schedules a compaction.
  journal.clearBeforeToday();
  await journal.flush();

  assert.equal(fs.readFileSync(log, "utf8"), `${history}
`, "the unreadable file is left exactly as it was");
});
