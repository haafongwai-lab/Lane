/**
 * JSON document editing for the client configs Lane owns a few keys in.
 *
 * Magpie's internal/edit/json.go edits a JSON/JSONC file in place, keeping
 * comments, key order and indentation. Lane's configs are plain JSON, so a
 * parse/mutate/stringify is enough to keep every value the user added and
 * every key's order; only whitespace is normalised. CRLF files stay CRLF.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { restrictToOwner } from "./store.js";

/**
 * Read a file as a plain JSON object. A missing file is an empty object;
 * null means a file exists but is not a JSON object (the caller decides
 * whether to warn and leave it alone).
 */
export async function readObject(filePath) {
  let text;
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value;
  } catch {
    return null;
  }
}

/** Whether filePath exists (a malformed file counts as existing). */
export async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function stringify(value, original = "") {
  const crlf = /\r\n/.test(original);
  const body = `${JSON.stringify(value, null, 2)}\n`;
  return crlf ? body.replace(/\n/g, "\r\n") : body;
}

/** Atomic write: a crash never leaves a client's config truncated. */
export async function writeJsonAtomic(filePath, value, original = "") {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(temp, stringify(value, original), { encoding: "utf8", mode: 0o600 });
  await fs.rename(temp, filePath);
  await restrictToOwner(filePath).catch(() => {});
}

/** Remove a file Lane created, and prune empty directories up to `stopAt`. */
export async function removeIfEmpty(filePath, stopAt) {
  try {
    await fs.rm(filePath, { force: true });
  } catch {
    return;
  }
  let dir = path.dirname(filePath);
  const stop = path.resolve(stopAt || path.parse(dir).root);
  while (path.resolve(dir) !== stop && dir.startsWith(stop)) {
    try {
      await fs.rmdir(dir);
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
}

/** True when a JSON object has no keys of its own. */
export function emptyObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0;
}

/** Deep equality of two JSON values, ignoring key order. */
export function sameJson(a, b) {
  return JSON.stringify(sortDeep(a)) === JSON.stringify(sortDeep(b));
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key]);
    return out;
  }
  return value;
}
