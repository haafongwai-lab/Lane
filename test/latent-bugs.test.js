import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RequestJournal } from "../src/request-journal.js";
import { writeAccounts, loadAccounts } from "../src/accounts.js";
import { ensureAgentKey, readAgentKeys } from "../src/agent-keys.js";
import { inspectRequest } from "../src/egress-paths.js";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-latent-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rows(dir) {
  return fs.readFileSync(path.join(dir, "activity.jsonl"), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("a crashed running request is written back as failed, not left running on disk", async (t) => {
  const dir = tempDir(t);
  const startedAt = Date.now() - 48 * 60 * 60 * 1000;
  fs.writeFileSync(path.join(dir, "activity.jsonl"), `${JSON.stringify({
    id: "crashed", owner: 0, startedAt, status: "running"
  })}\n`);
  const journal = new RequestJournal({ dir });
  assert.equal(journal.list()[0].status, "error", "the in-memory row is repaired");
  await journal.flush();
  const stored = rows(dir).at(-1);
  assert.equal(stored.status, "error", "the repaired state reaches the file as the latest row");
  assert.equal(stored.error, "Lane 上次退出时请求尚未完成");
  assert.ok(stored.finishedAt > 0);
});

test("an explicitly disabled account stays disabled after a reload", async (t) => {
  const dir = tempDir(t);
  const env = { LANE_DATA_DIR: dir };
  await writeAccounts({
    version: 1,
    activeId: "",
    accounts: [
      { id: "off", label: "Off", site: "workbuddy", enabled: false, auth: { token: "x" } },
      { id: "legacy", label: "Legacy", site: "workbuddy", auth: { token: "x" } }
    ]
  }, env);
  const state = await loadAccounts(env);
  const byId = new Map(state.accounts.map((account) => [account.id, account]));
  assert.equal(byId.get("off").enabled, false, "lane disable persists across processes");
  assert.equal(byId.get("legacy").enabled, true, "a file from before the switch still defaults on");
});

test("legacy migration lets the newer log row win over the old array's copy", (t) => {
  const dir = tempDir(t);
  const startedAt = Date.now();
  // The new log already finished this request; an old array copy from before
  // the finish still says running. Merging must not resurrect that stale copy.
  fs.writeFileSync(path.join(dir, "activity.jsonl"), `${JSON.stringify({
    id: "same", startedAt, status: "complete", outputTokens: 120
  })}\n`);
  fs.writeFileSync(path.join(dir, "activity.json"), JSON.stringify([
    { id: "same", startedAt, status: "running", outputTokens: 0 }
  ]));
  const journal = new RequestJournal({ dir });
  const [row] = journal.list();
  assert.equal(row.status, "complete");
  assert.equal(row.outputTokens, 120);
});

test("two simultaneous ensureAgentKey calls mint one key, never overwrite", async (t) => {
  // Both connectors can wire themselves in the same tick. They use the
  // `agents-wiring` lock for their own config files, but both reach here for
  // the shared key file; without a per-key queue the second write replaced
  // the first and left one agent holding a key that is no longer on file.
  const dir = tempDir(t);
  const env = { LANE_DATA_DIR: dir };
  const [first, second] = await Promise.all([
    ensureAgentKey("codex", env),
    ensureAgentKey("codex", env)
  ]);
  assert.equal(first, second, "both callers see the same key");
  assert.equal((await readAgentKeys(env)).codex, first);
  assert.equal(await ensureAgentKey("codex", env), first, "a later caller keeps the existing key");

  // Different agents keep distinct keys in the same file.
  const vscode = await ensureAgentKey("vscode", env);
  const keys = await readAgentKeys(env);
  assert.deepEqual(Object.keys(keys).sort(), ["codex", "vscode"]);
  assert.notEqual(keys.vscode, keys.codex);
});

test("CodeArts chat traffic is classified as chat, including its thinking field", () => {
  const body = JSON.stringify({
    model: "deepseek-v4.1-flash-1017",
    messages: [{ role: "user", content: "x".repeat(8000) }],
    thinking: { type: "enabled" },
    stream: true
  });
  const audit = inspectRequest({ pathname: "/api/v2/chat/completions", body, method: "POST" });
  assert.equal(audit.chat, true, "the CodeArts chat endpoint is a chat path");
  assert.deepEqual(audit.suspicious, [],
    "a large prompt and the plugin's thinking field are legitimate, not an exfiltration signal");
});
