import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { dataDir } from "../config.js";

const file = (env) => path.join(dataDir(env), "wiring.json");

export async function readState(env = process.env) {
  return readJSON(file(env));
}

export async function writeState(state, env = process.env) {
  const target = file(env);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temp, target);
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
  const temp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temp, filePath);
}

// The same temp-then-rename, for files that hold text rather than JSON —
// the user's Codex config.toml and ZCode provider_config.json among them.
// These files are not Lane's own: a crash mid-write must never leave the
// user's configuration truncated.
export async function writeTextAtomic(filePath, text) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(temp, text, { encoding: "utf8", mode: 0o600 });
  await fs.rename(temp, filePath);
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
