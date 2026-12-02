import fs from "node:fs/promises";
import path from "node:path";
import { dataDir, DEFAULT_PORT } from "./config.js";
import { DEFAULT_RULES } from "./redact.js";
import { DEFAULT_EGRESS_MODE, normalizeEgressMode } from "./egress.js";
import { archiveCorrupt, writeJSON } from "./agents/store.js";
import { crossProcessLock } from "./accounts.js";

// Gateway settings the desktop app can change at runtime: the port, the DSH
// name switch, and the request-redaction switches. The host stays loopback —
// exposing the gateway to the network would broadcast the account's API
// credentials with it.
const file = (env) => path.join(dataDir(env), "settings.json");

// A fresh install has agents still sending the old public credentials and,
// for Codex, no credential field Lane can write at all. Tightening the data
// plane on day one would strand those clients, so unkeyed routes stay open
// for a bounded grace period. Once it lapses they are refused until the user
// re-connects (which mints a key) or explicitly renews the window. A stored
// timestamp is authoritative: a value in the past closes the gap immediately.
export const LEGACY_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** A stored deadline, or null when the file has never carried one. */
function toDeadline(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (value === "") return null;
  const ms = Number(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Whether an unkeyed data-plane route is still within its grace window.
 *
 * A missing deadline means "no window", never "start one now": the reader used
 * to fabricate `now + 7d` on every call, so the window the comment above calls
 * bounded never lapsed for an install that had not re-connected.
 * `startLegacyWindow` is the one place that grants a window, and it persists
 * the deadline before honoring it.
 */
export function dataPlaneLegacyAllowed(settings, now = Date.now()) {
  const until = toDeadline(settings?.dataPlaneLegacyUntil);
  return until === null ? false : now < until;
}

export function normalizePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return 0;
  return port;
}

function normalizeRules(value) {
  const out = {};
  for (const key of Object.keys(DEFAULT_RULES)) {
    if (typeof value?.[key] === "boolean") out[key] = value[key];
  }
  return out;
}

function normalizeList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 200);
}

export async function readSettings(env = process.env) {
  let stored = {};
  try {
    stored = JSON.parse(await fs.readFile(file(env), "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) stored = {};
  // A saved port wins; an env override wins over both, as it always has.
  // Both are normalized here so an out-of-range value never travels all the
  // way to listen() before failing — and "saved" means a valid port was
  // actually read back, not merely that the key existed.
  const fromEnv = normalizePort(env.LANE_PORT) || 0;
  const savedValid = normalizePort(stored.port);
  const saved = savedValid || DEFAULT_PORT;
  const source = fromEnv ? "env" : savedValid ? "saved" : "default";
  // Hiding DeepSeek Harness's name from what it sends is on unless the user
  // turned it off: the name reaching WorkBuddy is what got an account banned.
  // Only an explicit false turns it off — a missing key, a legacy file or a
  // junk value all read as on.
  const hideDsh = stored.hideDsh !== false;
  // Request redaction is on unless explicitly turned off: the feature exists
  // to keep credentials away from the cloud, so the safe default is on.
  // Personal-data rules (email, phone, ID card, bank card, address) are plain
  // detail rules now: the old header master switch overrode them invisibly,
  // so the checkboxes are the only place their state lives.
  const redactSecrets = stored.redactSecrets !== false;
  const redactRules = { ...DEFAULT_RULES, ...normalizeRules(stored.redactRules) };
  const redactAllowlist = normalizeList(stored.redactAllowlist);
  const redactCustom = normalizeList(stored.redactCustom);
  // The outbound guard starts in "monitor": it records every host the vendored
  // plugins reach but blocks nothing, so a provider that moved an endpoint is
  // visible in the log instead of breaking a chat on first run. "enforce" is
  // an explicit choice once the recorded list has been reviewed.
  const egressMode = normalizeEgressMode(stored.egressMode || DEFAULT_EGRESS_MODE);
  // Read back exactly what the file says: a missing deadline is null, and the
  // caller decides whether to grant one. Inventing it here made every read of
  // an old settings file open a brand-new seven-day window, forever.
  const dataPlaneLegacyUntil = toDeadline(stored.dataPlaneLegacyUntil);
  // On unless explicitly turned off. When a model's own work allowance is
  // used up and the vendor says so (a 429 with "switch to the other models"),
  // the request goes on to another model of the same provider that the user
  // added, the way magpie's routing groups do; off, the refusal is the answer.
  const modelFallback = stored.modelFallback !== false;
  return {
    port: fromEnv || saved,
    dataPlaneLegacyUntil,
    source,
    hideDsh,
    redactSecrets,
    redactRules,
    redactAllowlist,
    redactCustom,
    egressMode,
    modelFallback,
    pluginAutoUpdate: stored.pluginAutoUpdate === true
  };
}

// Applies only the keys present in a patch, leaving every other stored
// privacy choice alone.
function applyRedactPatch(next, patch = {}) {
  if (typeof patch.hideDsh === "boolean") next.hideDsh = patch.hideDsh;
  if (typeof patch.redactSecrets === "boolean") next.redactSecrets = patch.redactSecrets;
  if (patch.redactRules && typeof patch.redactRules === "object") {
    next.redactRules = { ...(next.redactRules || {}), ...normalizeRules(patch.redactRules) };
  }
  if (Array.isArray(patch.redactAllowlist)) next.redactAllowlist = normalizeList(patch.redactAllowlist);
  if (Array.isArray(patch.redactCustom)) next.redactCustom = normalizeList(patch.redactCustom);
  if (typeof patch.egressMode === "string") next.egressMode = normalizeEgressMode(patch.egressMode);
  if (typeof patch.modelFallback === "boolean") next.modelFallback = patch.modelFallback;
  if (typeof patch.pluginAutoUpdate === "boolean") next.pluginAutoUpdate = patch.pluginAutoUpdate;
  // A number means "grant until this epoch-ms"; a boolean true renews one full
  // window from now, so a switch in the settings page needs no clock math.
  if (typeof patch.dataPlaneLegacyUntil === "number" && Number.isFinite(patch.dataPlaneLegacyUntil)) {
    next.dataPlaneLegacyUntil = patch.dataPlaneLegacyUntil;
  } else if (patch.dataPlaneLegacyUntil === true) {
    next.dataPlaneLegacyUntil = Date.now() + LEGACY_GRACE_MS;
  }
}

// Every settings write is a read-merge-write of one file. Two switches flipped
// in quick succession (the settings page fires one IPC call each) each read the
// file before the other wrote it, and the later write dropped the earlier
// patch — measured: saving the port and a switch at once lost the switch. The
// in-process queue orders this window's calls; the cross-process lock covers a
// second Lane writing the same file.
const queues = new Map();

function serial(env, work) {
  const key = file(env);
  const previous = queues.get(key) || Promise.resolve();
  const run = () => crossProcessLock(key, work);
  const next = previous.then(run, run);
  queues.set(key, next.catch(() => {}));
  return next;
}

export async function writeSettings(patch, env = process.env) {
  const port = normalizePort(patch?.port);
  if (!port) throw new Error("端口需为 1024–65535 之间的整数");
  return serial(env, async () => {
    const next = await mergeSettings({ port }, env);
    applyRedactPatch(next, patch);
    const target = file(env);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeJSON(target, next);
    return next;
  });
}

/**
 * Sets flags that do not depend on the port. Kept separate from
 * `writeSettings` because that one validates a port for the gateway address:
 * flipping the DSH switch must not fail on a machine whose stored port is
 * somehow unusable.
 */
export async function writeSetting(patch, env = process.env) {
  return serial(env, async () => {
    const next = await mergeSettings({}, env);
    applyRedactPatch(next, patch);
    const target = file(env);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeJSON(target, next);
    return next;
  });
}

/**
 * Grants the compatibility window to an install that has no deadline on file,
 * and returns the deadline it now has.
 *
 * This runs once per install: the deadline is written to settings.json before
 * it is honored, so the window that was meant to expire can actually expire.
 * `mergeSettings` keeps every other stored choice and archives a file it could
 * not parse, so a damaged settings.json does not cost the user their port or
 * switches. Writes are serialised like every other settings write.
 */
export async function startLegacyWindow(env = process.env, now = Date.now()) {
  return serial(env, async () => {
    const next = await mergeSettings({}, env);
    const stored = toDeadline(next.dataPlaneLegacyUntil);
    if (stored !== null) return stored;
    next.dataPlaneLegacyUntil = now + LEGACY_GRACE_MS;
    const target = file(env);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeJSON(target, next);
    return next.dataPlaneLegacyUntil;
  });
}

// Reads the stored file and drops the read-side answers an older write left
// in it, so the next write does not carry them forward.
async function mergeSettings(patch, env) {
  let stored = {};
  let parsed = false;
  try {
    stored = JSON.parse(await fs.readFile(file(env), "utf8"));
    parsed = true;
  } catch (error) {
    if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    // The next write would otherwise replace a hand-edited or truncated file
    // with a clean one. Keep the bytes the user had before that happens.
    if (error instanceof SyntaxError) await archiveCorrupt(file(env));
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    // Valid JSON of the wrong shape is damaged too: a list, a string or null
    // would be replaced by the first settings write just as silently.
    if (parsed) await archiveCorrupt(file(env));
    stored = {};
  }
  delete stored.source;
  // Drop the retired master switch on the next write. Left in place it would
  // keep telling an older build to override the detail rules the user can see.
  delete stored.redactPersonal;
  return { ...stored, ...patch };
}
