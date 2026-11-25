import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadStore, upsertSession, removeSession, renameSession, replaceStore, setActiveSession, chatStorePath } from "../src/chat-store.js";

async function tempEnv(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-chatstore-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { LANE_DATA_DIR: root };
}

const sessionA = {
  id: "s-a", title: "第一条", titleManual: false, createdAt: 1, updatedAt: 2, rootMessageId: "m1",
  messages: [
    { id: "m1", role: "user", content: "你好", parentId: null, selectedChildId: undefined, at: 1 },
    { id: "m2", role: "assistant", content: "你好！有什么可以帮忙？", parentId: "m1", selectedChildId: undefined, at: 2 }
  ]
};

test("a fresh data directory reads as an empty store", async (t) => {
  const env = await tempEnv(t);
  assert.deepEqual(await loadStore(env), { version: 1, activeId: "", sessions: [] });
});

test("an upsert round-trips the session with its tree shape", async (t) => {
  const env = await tempEnv(t);
  await upsertSession(sessionA, env);
  const store = await loadStore(env);
  assert.equal(store.sessions.length, 1);
  assert.equal(store.sessions[0].messages[1].parentId, "m1");
  assert.equal(store.activeId, "s-a", "the first session becomes the active one");
  // A second session joins; the active one stays put.
  await upsertSession({ ...sessionA, id: "s-b", title: "第二条" }, env);
  const again = await loadStore(env);
  assert.equal(again.sessions.length, 2);
  assert.equal(again.activeId, "s-a");
});

test("a re-upsert replaces by id instead of duplicating", async (t) => {
  const env = await tempEnv(t);
  await upsertSession({ ...sessionA, title: "旧标题" }, env);
  await upsertSession({ ...sessionA, title: "新标题", titleManual: true }, env);
  const store = await loadStore(env);
  assert.equal(store.sessions.length, 1);
  assert.equal(store.sessions[0].title, "新标题");
  assert.equal(store.sessions[0].titleManual, true);
});

test("remove drops one session and moves the active pointer off it", async (t) => {
  const env = await tempEnv(t);
  await upsertSession({ ...sessionA, id: "s-a" }, env);
  await upsertSession({ ...sessionA, id: "s-b" }, env);
  const result = await removeSession("s-a", env);
  assert.equal(result.removed, true);
  assert.equal(result.activeId, "s-b", "the pointer lands on the newest survivor");
  const store = await loadStore(env);
  assert.deepEqual(store.sessions.map((s) => s.id), ["s-b"]);
  assert.equal((await removeSession("s-a", env)).removed, false, "removing twice is a no-op");
});

test("a rename records the title and stops the auto-titler", async (t) => {
  const env = await tempEnv(t);
  await upsertSession({ ...sessionA, title: "" }, env);
  const renamed = await renameSession("s-a", "周报整理", env);
  assert.equal(renamed.title, "周报整理");
  assert.equal(renamed.titleManual, true);
  const store = await loadStore(env);
  assert.equal(store.sessions[0].titleManual, true);
  await assert.rejects(() => renameSession("s-nope", "x", env), /没有这个会话/);
});

test("a store that does not parse is kept aside and read as empty", async (t) => {
  const env = await tempEnv(t);
  const file = chatStorePath(env);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "{ not json at all");
  assert.deepEqual(await loadStore(env), { version: 1, activeId: "", sessions: [] });
  const kept = await fs.readFile(`${file}.corrupt`, "utf8");
  assert.match(kept, /not json/);
  // The next write starts clean; the corrupt copy stays for forensics.
  await upsertSession({ ...sessionA }, env);
  const store = await loadStore(env);
  assert.equal(store.sessions.length, 1);
  assert.ok(await fs.readFile(`${file}.corrupt`, "utf8"));
});

test("replace swaps the whole store atomically (the import path)", async (t) => {
  const env = await tempEnv(t);
  await upsertSession({ ...sessionA, id: "s-old" }, env);
  await replaceStore([{ ...sessionA, id: "s-1" }, { ...sessionA, id: "s-2" }], "s-2", env);
  const store = await loadStore(env);
  assert.deepEqual(store.sessions.map((s) => s.id), ["s-1", "s-2"]);
  assert.equal(store.activeId, "s-2");
});

test("two saves fired at once both land in the store", async (t) => {
  // The renderer persists a turn's end without awaiting the reply, and the
  // IPC handlers run concurrently. Two read-modify-writes that each read the
  // file before either wrote it used to leave only the last session on disk.
  const env = await tempEnv(t);
  const results = await Promise.allSettled([
    upsertSession({ ...sessionA, id: "s-1", title: "一" }, env),
    upsertSession({ ...sessionA, id: "s-2", title: "二" }, env)
  ]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "fulfilled"],
    "neither write may fail on the shared temp file");
  const store = await loadStore(env);
  assert.deepEqual(store.sessions.map((s) => s.id).sort(), ["s-1", "s-2"],
    "both sessions survive the race");
});

test("a save that races a delete does not resurrect the deleted session", async (t) => {
  const env = await tempEnv(t);
  await upsertSession({ ...sessionA, id: "s-keep" }, env);
  await upsertSession({ ...sessionA, id: "s-gone" }, env);
  // A turn ending on one session while another is deleted, in the same tick.
  const [, removed] = await Promise.all([
    upsertSession({ ...sessionA, id: "s-keep", title: "改过" }, env),
    removeSession("s-gone", env)
  ]);
  assert.equal(removed.removed, true);
  const store = await loadStore(env);
  assert.deepEqual(store.sessions.map((s) => s.id), ["s-keep"], "the delete is not undone by the save");
  assert.equal(store.sessions[0].title, "改过", "and the save is not lost to the delete");
});

test("selecting a session while another is saved keeps both changes", async (t) => {
  const env = await tempEnv(t);
  await upsertSession({ ...sessionA, id: "s-1" }, env);
  await upsertSession({ ...sessionA, id: "s-2" }, env);
  await Promise.all([
    setActiveSession("s-2", env),
    upsertSession({ ...sessionA, id: "s-3" }, env)
  ]);
  const store = await loadStore(env);
  assert.deepEqual(store.sessions.map((s) => s.id), ["s-1", "s-2", "s-3"]);
  assert.equal(store.activeId, "s-2", "the selection is not clobbered by the save");
});
