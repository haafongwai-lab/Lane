import fs from "node:fs/promises";
import path from "node:path";
import { dataDir } from "./config.js";
import { writeTextAtomic } from "./agents/store.js";
import { crossProcessLock } from "./accounts.js";

/**
 * The chat panel's session store: one JSON file in the data directory, shaped
 * `{ version, activeId, sessions }`, with the renderer owning the session
 * shape (desktop/app/chat-branches.js) and this file owning durability. A
 * turn's end saves the touched session — never mid-stream — and the whole
 * store is rewritten atomically, the way console.json and the wirings are.
 */

const FILE = "chat-sessions.json";
const VERSION = 1;

// Read-modify-write on one file must be serialised, exactly as accounts.json
// and the model allowlist are. The renderer fires its saves without waiting
// for the reply (desktop/app/chat.js:82), and Electron IPC handlers run
// concurrently, so two saves that each read the store before either wrote it
// ended with the later rename dropping the other's session — measured: two
// concurrent saves persisted only one. The in-process queue orders this
// window's calls; the cross-process lock covers a second Lane (the CLI, a
// follower window) touching the same directory.
const queues = new Map();

function serial(env, work) {
  const key = chatStorePath(env);
  const previous = queues.get(key) || Promise.resolve();
  const run = () => crossProcessLock(key, work);
  const next = previous.then(run, run);
  queues.set(key, next.catch(() => {}));
  return next;
}

export function chatStorePath(env = process.env) {
  return path.join(dataDir(env), FILE);
}

async function readRaw(env) {
  try {
    return await fs.readFile(chatStorePath(env), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

async function writeStore(store, env) {
  const payload = {
    version: VERSION,
    activeId: String(store.activeId || ""),
    sessions: Array.isArray(store.sessions) ? store.sessions : []
  };
  await fs.mkdir(path.dirname(chatStorePath(env)), { recursive: true, mode: 0o700 });
  await writeTextAtomic(chatStorePath(env), `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

/** The whole store. A file that does not parse is kept aside and read as empty —
 *  the chat must open, and the broken copy stays for forensics. */
export async function loadStore(env = process.env) {
  const raw = await readRaw(env);
  if (!raw.trim()) return { version: VERSION, activeId: "", sessions: [] };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.sessions)) {
      throw new Error("not a session store");
    }
    return { version: VERSION, activeId: String(parsed.activeId || ""), sessions: parsed.sessions };
  } catch {
    await fs.copyFile(chatStorePath(env), `${chatStorePath(env)}.corrupt`).catch(() => {});
    return { version: VERSION, activeId: "", sessions: [] };
  }
}

/** Upsert one session record (the renderer's session object, shape as saved). */
export async function upsertSession(session, env = process.env) {
  if (!session || typeof session !== "object" || !String(session.id || "").trim()) {
    throw Object.assign(new Error("会话缺少 id"), { status: 400 });
  }
  return serial(env, async () => {
    const store = await loadStore(env);
    const id = String(session.id);
    const record = { ...session, id, updatedAt: Number(session.updatedAt) || Date.now() };
    const at = store.sessions.findIndex((entry) => entry?.id === id);
    if (at >= 0) store.sessions[at] = record;
    else store.sessions.push(record);
    if (store.activeId === "") store.activeId = id;
    return (await writeStore(store, env)).sessions.find((entry) => entry.id === id);
  });
}

export async function removeSession(id, env = process.env) {
  return serial(env, async () => {
    const store = await loadStore(env);
    const wanted = String(id || "");
    const next = store.sessions.filter((entry) => entry?.id !== wanted);
    if (next.length === store.sessions.length) return { removed: false, activeId: store.activeId };
    const activeId = store.activeId === wanted ? (next[next.length - 1]?.id || "") : store.activeId;
    await writeStore({ ...store, sessions: next, activeId }, env);
    return { removed: true, activeId };
  });
}

/** A manual rename stops the auto-titler for that session. */
export async function renameSession(id, title, env = process.env) {
  return serial(env, async () => {
    const store = await loadStore(env);
    const wanted = String(id || "");
    const entry = store.sessions.find((session) => session?.id === wanted);
    if (!entry) throw Object.assign(new Error("没有这个会话"), { status: 404 });
    entry.title = String(title || "").slice(0, 80);
    entry.titleManual = true;
    entry.updatedAt = Date.now();
    await writeStore(store, env);
    return entry;
  });
}

/** Record which session the transcript shows, so a restart reopens it. */
export async function setActiveSession(id, env = process.env) {
  return serial(env, async () => {
    const store = await loadStore(env);
    if (!store.sessions.some((entry) => entry?.id === String(id))) return store;
    if (store.activeId === String(id)) return store;
    return writeStore({ ...store, activeId: String(id) }, env);
  });
}

/** Import: replace the whole store atomically after the caller validated the shape. */
export async function replaceStore(sessions, activeId = "", env = process.env) {
  return serial(env, () =>
    writeStore({ version: VERSION, activeId, sessions: Array.isArray(sessions) ? sessions : [] }, env));
}

// ---- import validation -----------------------------------------------------
//
// A save comes from this page's own normalizer (desktop/app/chat-branches.js);
// an IMPORT comes from a JSON file the user picked, and its shape is whatever
// that file says. The renderer's confirm() is a UX gate, not a validation one,
// so the array is bounded and every record is rebuilt here before the store is
// replaced. Without this a hand-made archive could write a store with a
// million records, or records whose fields the rest of the app assumes and
// then dereferences.
export const IMPORT_LIMITS = {
  sessions: 200,
  messages: 400,
  // Per record. Message content carries attachments (data URLs), so a record
  // count alone does not bound the bytes a single replace can write.
  sessionBytes: 8 * 1024 * 1024,
  // The file itself, checked before it is read.
  fileBytes: 32 * 1024 * 1024
};

/** One imported record, rebuilt to the shape the panel reads. Null if unusable. */
export function importedSession(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = String(raw.id || "").trim();
  if (!id) return null;
  const messages = (Array.isArray(raw.messages) ? raw.messages : [])
    .filter((msg) => msg && typeof msg === "object" && !Array.isArray(msg))
    .slice(0, IMPORT_LIMITS.messages);
  const record = {
    id,
    title: String(raw.title ?? "").slice(0, 200),
    titleManual: raw.titleManual === true,
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    messages,
    rootMessageId: raw.rootMessageId == null ? null : String(raw.rootMessageId)
  };
  if (JSON.stringify(record).length > IMPORT_LIMITS.sessionBytes) return null;
  return record;
}

/**
 * The whole imported array, bounded and rebuilt. Returns the accepted records;
 * `dropped` says how many were refused so the caller can report it.
 */
export function importedSessions(raw) {
  const incoming = Array.isArray(raw) ? raw : [];
  const sessions = incoming
    .slice(0, IMPORT_LIMITS.sessions)
    .map(importedSession)
    .filter(Boolean);
  return { sessions, dropped: incoming.length - sessions.length };
}
