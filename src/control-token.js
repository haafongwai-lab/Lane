import fs from "node:fs/promises";
import path from "node:path";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { dataDir } from "./config.js";
import { writeTextAtomic } from "./agents/store.js";
import { crossProcessLock } from "./accounts.js";

/**
 * The control plane's local credential.
 *
 * Loopback binding alone does not separate Windows user sessions: 127.0.0.1 is
 * machine-wide, so a process running as another local user could drive every
 * `/lane/*` operation — including registering an MCP server whose command this
 * user's agents would execute. A per-data-directory token closes that: the
 * gateway requires it on every control route, and only the desktop shell and
 * the CLI ever need to send it. They read it from the same file, which lives
 * in the user's own profile with an owner-only ACL — another local user can
 * reach neither the file nor the loopback port's meaning.
 *
 * The token is created by whoever gets there first (gateway or client) and
 * re-created if the file disappears, so there is no ordering constraint
 * between them. There is no rotation: the file is the single source, a
 * compromise of it already implies same-user access to everything else.
 */

const TOKEN_FILE = "control.token";
const TOKEN_BYTES = 32;
// The shape this module writes: 32 random bytes, hex. Anything else — an
// empty file, a truncated prefix left by a crash or a full disk between the
// create and the write — is not a token: an empty one bricked every /lane/*
// route until the file was deleted by hand, and a truncated hex prefix would
// be accepted as a short token another local user could brute-force.
const TOKEN_SHAPE = /^[0-9a-f]{64}$/;

export function controlTokenPath(env = process.env) {
  return path.join(dataDir(env), TOKEN_FILE);
}

// One creation per data directory. The old code opened with `wx`, wrote, then
// re-read and unlinked on a bad shape: under concurrency a contender could
// unlink another's freshly written valid token (two different tokens escaped),
// and Windows' EPERM on the `wx` race was rethrown (most callers got a 403).
// A per-file queue covers this process; crossProcessLock covers a second Lane.
// Inside the lock "exists and valid" is returned unchanged — a valid token is
// never deleted — and a missing or malformed file is replaced atomically.
const creating = new Map();

async function readToken(file) {
  try {
    return (await fs.readFile(file, "utf8")).trim();
  } catch {
    return "";
  }
}

/** The current token, creating the file if no previous run left one. */
export async function ensureControlToken(env = process.env) {
  const file = controlTokenPath(env);
  // Fast path: a healthy token is the common case and never takes the lock.
  const existing = await readToken(file);
  if (TOKEN_SHAPE.test(existing)) return existing;

  const previous = creating.get(file) || Promise.resolve();
  const run = async () => {
    const stored = await readToken(file);
    if (TOKEN_SHAPE.test(stored)) return stored;
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }).catch(() => {});
    return crossProcessLock(file, async () => {
      // Re-read under the cross-process lock: another process may have minted
      // one while we waited. An existing valid token is returned untouched.
      const held = await readToken(file);
      if (TOKEN_SHAPE.test(held)) return held;
      const token = randomBytes(TOKEN_BYTES).toString("hex");
      await writeTextAtomic(file, token);
      return token;
    });
  };
  const next = previous.then(run, run);
  const tail = next.catch(() => {});
  creating.set(file, tail);
  try {
    return await next;
  } finally {
    if (creating.get(file) === tail) creating.delete(file);
  }
}

/** Reads the token without creating one; null when none exists yet. */
export async function readControlToken(env = process.env) {
  try {
    return (await fs.readFile(controlTokenPath(env), "utf8")).trim() || null;
  } catch {
    return null;
  }
}

/** Constant-time comparison of a presented token against the expected one. */
export function tokenMatches(candidate, expected) {
  const a = createHash("sha256").update(String(candidate || "")).digest();
  const b = createHash("sha256").update(String(expected || "")).digest();
  return timingSafeEqual(a, b);
}

/** The header name the control plane expects the token in. */
export const CONTROL_TOKEN_HEADER = "x-lane-token";

// ---- follower handshake ----------------------------------------------------
//
// A desktop window that finds a gateway already listening becomes a follower:
// it stops owning the data and forwards control writes to that process. The
// only thing separating a real Lane from any other local server that answers
// /healthz is that it holds this data directory's control token — so the
// window must make the peer prove it before it sends a single control write
// (or the token itself). The proof is an HMAC over both nonces: the server
// proves it holds the token, the window proves it holds the same token, and
// neither side ever puts the token on the wire.

export const HANDSHAKE_PATH = "/lane/hello";

/** HMAC-SHA256(token, clientNonce | "|" | serverNonce), hex. */
export function handshakeProof(token, clientNonce, serverNonce) {
  return createHmac("sha256", String(token || ""))
    .update(`${String(clientNonce || "")}|${String(serverNonce || "")}`)
    .digest("hex");
}

/** A fresh random nonce for one handshake. */
export function handshakeNonce() {
  return randomBytes(16).toString("hex");
}

/** Constant-time check of a proof the peer sent back. */
export function proofMatches(candidate, expected) {
  const a = String(candidate || "");
  const b = String(expected || "");
  if (!a || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}
