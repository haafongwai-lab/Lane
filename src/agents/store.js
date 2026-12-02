import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { dataDir } from "../config.js";
import { processAlive } from "../pid.js";

const file = (env) => path.join(dataDir(env), "wiring.json");

export async function readState(env = process.env) {
  return readJSON(file(env));
}

export async function writeState(state, env = process.env) {
  const target = file(env);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await sweepAbandonedTemps(path.dirname(target));
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temp, target);
  } catch (error) {
    // A failed rename used to leave the payload — the whole accounts document,
    // tokens included, for accounts.json — behind under a name nothing ever
    // cleans. Drop it here; a crash between the two steps is swept below.
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  // wiring.json carries the agent keys Lane wrote into the clients' own
  // configuration, plus the previous values a disconnect restores. POSIX mode
  // bits are not an ACL on Windows, so tighten the target after the rename as
  // well. Best-effort, like writeTextAtomic: a platform without icacls must
  // not turn a successful wiring write into a failure.
  await restrictToOwner(target).catch(() => {});
}

/**
 * Keep a broken configuration beside the one Lane is about to replace.
 *
 * Several stores recover from a parse failure by reading defaults and then
 * write a fresh document on the next change. Without this copy the user's
 * bytes are gone at that first write; with it, the original stays for repair
 * or forensics under `<file>.corrupt`. Best-effort on purpose: a failed copy
 * must not turn the recovery itself into an error.
 */
export async function archiveCorrupt(filePath) {
  try {
    await fs.copyFile(filePath, `${filePath}.corrupt`);
    return true;
  } catch {
    return false;
  }
}

// A temp older than this belongs to no live writer: every write here finishes in
// milliseconds, and the longest-lived one (a DPAPI round trip) is capped at 8s.
const TEMP_LEAK_MS = 60 * 60 * 1000;
// One sweep per directory per process: the first writer in the data directory
// clears the leftovers, and no readdir is paid on every later save.
const swept = new Set();

/**
 * Remove temp files this module's writers abandoned.
 *
 * `<name>.<pid>.<8 hex>.tmp` is exactly the shape `writeJSON`, `writeState` and
 * `writeTextAtomic` create, and a pid that no longer exists (or one that has not
 * touched its file for an hour, since Windows recycles pids) cannot still need
 * it. Leaving them matters when the file is a credential store: a copy of
 * accounts.json left by a crash holds every token, and nothing in the lifecycle
 * (`lane logout`, `removeAccount`) knows to delete it.
 */
export async function sweepAbandonedTemps(dir) {
  const key = path.resolve(dir);
  // Only the data directory. That is where the credential stores live (the ones
  // whose leftovers matter), and it is the one directory this module may tidy
  // without touching files the user keeps elsewhere — writeTextAtomic also
  // writes Codex's and ZCode's own configuration, and a pattern match there
  // could belong to another tool.
  if (key !== path.resolve(dataDir())) return;
  if (swept.has(key)) return;
  swept.add(key);
  let entries;
  try {
    entries = await fs.readdir(key);
  } catch {
    return;
  }
  for (const name of entries) {
    const match = /^.+\.(\d+)\.[0-9a-f]{8}\.tmp$/.exec(name);
    if (!match) continue;
    const target = path.join(key, name);
    try {
      const { mtimeMs } = await fs.stat(target);
      if (processAlive(Number(match[1])) && Date.now() - mtimeMs < TEMP_LEAK_MS) continue;
      await fs.rm(target, { force: true });
    } catch {}
  }
}

export async function readJSON(filePath) {
  try {
    const value = JSON.parse(await fs.readFile(filePath, "utf8"));
    // `null` parses fine and is not a document; returning it used to move
    // the crash downstream to whoever first touched a property on it
    // ("Cannot read properties of null"), far from the file that caused it.
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("not a JSON object");
    }
    return value;
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    if (error?.message === "not a JSON object") {
      throw new Error(`${filePath}: not a JSON object`);
    }
    throw new Error(`cannot read ${filePath}: ${error.message}`);
  }
}

export async function writeJSON(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await sweepAbandonedTemps(path.dirname(filePath));
  const temp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temp, filePath);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

// The same temp-then-rename, for files that hold text rather than JSON —
// the user's Codex config.toml and ZCode provider_config.json among them.
// These files are not Lane's own: a crash mid-write must never leave the
// user's configuration truncated.
export async function writeTextAtomic(filePath, text) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await sweepAbandonedTemps(path.dirname(filePath));
  const temp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await fs.writeFile(temp, text, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temp, filePath);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  await restrictToOwner(filePath).catch(() => {});
}

/**
 * Tightens a credential-bearing file to the current user. POSIX honors the
 * mode bits; Windows needs an ACL because chmod only toggles the read-only
 * bit there. Best-effort: a failure must not make an otherwise successful
 * sign-in fail, but it is reported through the normal error path if the
 * caller awaits it and wants to know.
 */
export async function restrictToOwner(filePath) {
  if (process.platform !== "win32") {
    await fs.chmod(filePath, 0o600);
    return;
  }
  const user = process.env.USERNAME;
  if (!user) return;
  const principal = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
  await new Promise((resolve) => {
    execFile(
      "icacls",
      [filePath, "/inheritance:r", "/grant:r", `${principal}:(F)`],
      { windowsHide: true, timeout: 5000 },
      () => resolve()
    );
  });
}
