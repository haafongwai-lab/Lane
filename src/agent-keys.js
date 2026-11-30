import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { dataDir } from "./config.js";
import { archiveCorrupt, restrictToOwner, writeTextAtomic } from "./agents/store.js";
import { crossProcessLock } from "./accounts.js";

/**
 * Per-install credentials for the agents Lane wires up.
 *
 * The data plane (`/v1/*`) used to accept any caller on loopback: the values
 * the connectors wrote — `lane`, `lane-claude-desktop` — are public constants
 * in this repository, so another local process could present them and spend
 * the signed-in account's credits. A credential only protects anything if it
 * is unguessable and lives somewhere another user cannot read, so each agent
 * gets a random key kept in this data directory (owner-only) and written into
 * that agent's own configuration, which lives in the user's profile.
 *
 * Compatibility: a machine that has never re-connected an agent has no keys
 * on file, and its clients still send the old public values. Those keep
 * working until the agent is connected again; once a key exists for an agent,
 * its legacy value is refused, so re-connecting is what turns protection on.
 */

const FILE = "agent-keys.json";
const KEY_SHAPE = /^[0-9a-f]{64}$/;

/** The public values older installs were wired with. */
export const LEGACY_KEYS = {
  "claude-desktop": ["lane-claude-desktop"],
  vscode: ["lane"],
  zcode: ["lane"],
  dsh: ["lane"],
  codex: ["lane"]
};

function fileOf(env) {
  return path.join(dataDir(env), FILE);
}

/**
 * The key file exists but does not yield a usable map.
 *
 * This deliberately stays an error instead of reading as "no keys": an install
 * that has never minted a key and an install whose key file is truncated both
 * used to look like `{}`, and `{}` opens every data-plane route. A caller that
 * guards the data plane must refuse the request; only the minting path repairs
 * the file (`ensureAgentKey` archives it and starts over).
 */
export class AgentKeysUnreadable extends Error {
  constructor(cause) {
    super(`agent-keys.json cannot be read: ${cause?.message || String(cause)}`);
    this.name = "AgentKeysUnreadable";
    this.code = "AGENT_KEYS_UNREADABLE";
    this.cause = cause;
  }
}

export async function readAgentKeys(env = process.env) {
  let raw;
  try {
    raw = await fs.readFile(fileOf(env), "utf8");
  } catch (error) {
    // No file at all is the documented fresh-install state; every other
    // failure (EACCES, EISDIR, I/O) means the keys may exist but are not
    // visible, which must not be mistaken for "this install has no keys".
    if (error?.code === "ENOENT") return Object.create(null);
    throw new AgentKeysUnreadable(error);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new AgentKeysUnreadable(error);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgentKeysUnreadable(new Error("not a JSON object"));
  }
  // A null prototype keeps an entry named `__proto__` an ordinary entry: on a
  // plain object that assignment is swallowed by the prototype setter, the key
  // disappears from the map, and the gate below reads zero keys and opens.
  const out = Object.create(null);
  for (const [agent, key] of Object.entries(parsed)) {
    if (typeof key === "string" && KEY_SHAPE.test(key)) out[agent] = key;
  }
  return out;
}

/** Whether a key file exists at all — readable or not. */
export async function agentKeysExist(env = process.env) {
  try {
    await fs.stat(fileOf(env));
    return true;
  } catch {
    return false;
  }
}

// One creation per key, even when several connectors wire themselves in the
// same tick. The callers in agents/*.js serialise their own config writes under
// the `agents-wiring` lock, but they write different files and both can reach
// here at once: without a per-key queue the second read saw no key and the two
// writes overwrote each other, leaving one agent wired to a key that is no
// longer on file. crossProcessLock covers a second Lane (CLI vs gateway).
const creating = new Map();

/**
 * The stored map, or an empty one after archiving a file that cannot be read.
 * Only the minting path calls this: it is the one place where starting over is
 * the repair, because the caller is about to write the file anyway.
 */
async function keysOrRepair(env, target) {
  try {
    return await readAgentKeys(env);
  } catch (error) {
    if (!(error instanceof AgentKeysUnreadable)) throw error;
    // Keep the bytes for the user before the fresh map replaces them: the other
    // agents' keys are not recoverable here, but they are re-minted the next
    // time each of those agents is connected.
    await archiveCorrupt(target);
    return Object.create(null);
  }
}

/** The agent's key, creating and persisting one the first time it is asked. */
export async function ensureAgentKey(agent, env = process.env) {
  const name = String(agent || "").trim();
  if (!name) throw new Error("an agent key needs an agent name");
  const target = fileOf(env);
  const previous = creating.get(target) || Promise.resolve();
  const run = async () => {
    // Fast path: an existing key is returned without taking the lock at all.
    // A file that cannot be read is not an existing key; the locked branch
    // below archives and replaces it.
    const existing = await readAgentKeys(env).then((keys) => keys[name], () => undefined);
    if (existing) return existing;
    const key = randomBytes(32).toString("hex");
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    return crossProcessLock(target, async () => {
      // Re-read under the lock: another process (or a connector that won the
      // in-process queue) may have minted a key for this agent in the meantime.
      // An existing key is returned unchanged, never overwritten.
      const stored = await keysOrRepair(env, target);
      if (stored[name]) return stored[name];
      stored[name] = key;
      await writeTextAtomic(target, `${JSON.stringify(stored, null, 2)}\n`);
      await restrictToOwner(target).catch(() => {});
      return key;
    });
  };
  const next = previous.then(run, run);
  const tail = next.catch(() => {});
  creating.set(target, tail);
  try {
    return await next;
  } finally {
    if (creating.get(target) === tail) creating.delete(target);
  }
}

/**
 * Whether a data-plane request may proceed.
 *
 * The check is global, not per route: a caller that presents a key this
 * install minted may use any route, and the public legacy strings may use
 * none once any key exists. A per-route rule would have been trivially
 * bypassed — a local process that saw the gate refuse one path would simply
 * ask for another agent's route instead.
 *
 * `keys` must be the real map. An empty map means "this install has minted
 * nothing yet" and stays open so a fresh install can bootstrap; an unreadable
 * key file must never be passed here as `{}` — `readAgentKeys` throws for it.
 */
export function dataPlaneAllowed(presented, keys = {}) {
  const known = Object.values(keys || {});
  if (!known.length) return true;
  const value = String(presented || "").trim();
  if (!value) return false;
  return known.some((key) => sameSecret(value, key));
}

// Constant-time comparison, like the control token: the keys are secret and a
// loopback caller can measure how many leading bytes it guessed right.
function sameSecret(left, right) {
  const a = Buffer.from(String(left), "utf8");
  const b = Buffer.from(String(right), "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
