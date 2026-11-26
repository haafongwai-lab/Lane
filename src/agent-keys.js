import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { dataDir } from "./config.js";
import { restrictToOwner, writeTextAtomic } from "./agents/store.js";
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

export async function readAgentKeys(env = process.env) {
  try {
    const parsed = JSON.parse(await fs.readFile(fileOf(env), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out = {};
    for (const [agent, key] of Object.entries(parsed)) {
      if (typeof key === "string" && KEY_SHAPE.test(key)) out[agent] = key;
    }
    return out;
  } catch {
    return {};
  }
}

// One creation per key, even when several connectors wire themselves in the
// same tick. The callers in agents/*.js serialise their own config writes under
// the `agents-wiring` lock, but they write different files and both can reach
// here at once: without a per-key queue the second read saw no key and the two
// writes overwrote each other, leaving one agent wired to a key that is no
// longer on file. crossProcessLock covers a second Lane (CLI vs gateway).
const creating = new Map();

/** The agent's key, creating and persisting one the first time it is asked. */
export async function ensureAgentKey(agent, env = process.env) {
  const name = String(agent || "").trim();
  if (!name) throw new Error("an agent key needs an agent name");
  const target = fileOf(env);
  const previous = creating.get(target) || Promise.resolve();
  const run = async () => {
    // Fast path: an existing key is returned without taking the lock at all.
    const existing = (await readAgentKeys(env))[name];
    if (existing) return existing;
    const key = randomBytes(32).toString("hex");
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    return crossProcessLock(target, async () => {
      // Re-read under the lock: another process (or a connector that won the
      // in-process queue) may have minted a key for this agent in the meantime.
      // An existing key is returned unchanged, never overwritten.
      const stored = await readAgentKeys(env);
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
 */
export function dataPlaneAllowed(presented, keys = {}) {
  const known = Object.values(keys);
  if (!known.length) return true;
  const value = String(presented || "").trim();
  if (!value) return false;
  return known.includes(value);
}
