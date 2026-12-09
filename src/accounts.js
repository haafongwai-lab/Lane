import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { dataDir } from "./config.js";
import { readAuth, writeAuth } from "./auth-store.js";
import { isProtectedText, protectText, unprotectText } from "./secure-auth.js";
import { writeTextAtomic } from "./agents/store.js";

/**
 * WorkBuddy keeps several accounts at once: every account that has signed in
 * stays in `accounts.json` with its own tokens, one of them is the active
 * route, and each can be switched off without losing its sign-in.
 *
 * The account's own uid (plus its enterprise, when it belongs to a team)
 * names it, so signing the same account in again updates the entry it
 * already has instead of adding a second one.
 */

const FILE = "accounts.json";

export function accountIdOf(auth) {
  const uid = String(auth?.uid || "").trim();
  const account = String(auth?.accountId || "").trim();
  const base = uid || account;
  if (!base) return "";
  const enterprise = String(auth?.enterpriseId || "").trim();
  return enterprise ? `${base}@${enterprise}` : base;
}

function accountLabel(auth) {
  return String(auth?.accountId || "").trim()
    || String(auth?.uid || "").trim().slice(0, 8)
    || "WorkBuddy";
}

function emptyState() {
  return { version: 1, activeId: "", accounts: [] };
}

const queues = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The in-process queue keeps one Lane's writes in order; a lock file keeps
// two processes (the gateway and a `lane` CLI command) from reading the same
// state and dropping each other's change. A lock left by a crashed holder is
// broken once it is this old, so a stale file never wedges the gateway.
//
// The heartbeat is a timer: it cannot fire while `work()` blocks the event
// loop synchronously. A 5s heartbeat plus a 30s stale window used to let a
// contender break a live lock after only ~30s of synchronous work (a big
// DPAPI round trip, a slow disk), then write alongside the still-running
// holder. The window is now 2 minutes: a contender waits that long before
// treating a holder's silence as death, long enough that ordinary work —
// even a synchronous stall — finishes and its heartbeat resumes. A holder
// also touches the lock at the start of work, so the window is measured from
// the moment it claimed the seat, not from some earlier file timestamp.
const LOCK_STALE_MS = 120_000;
// How long a caller waits at all. A dead holder's lock cannot be broken before
// LOCK_STALE_MS, so a budget shorter than that window could never recover on
// its own: the caller always gave up first ("locked by another Lane") and left
// the file wedged until someone tried again two minutes later.
const LOCK_WAIT_MS = LOCK_STALE_MS + 15_000;
// How long a caller waits while the holder is visibly alive. A heartbeat moves
// the lock's mtime every few seconds, so a moving timestamp proves there is
// someone to wait for — and waiting the full dead-lease window for a healthy
// holder would only block the caller for two minutes to reach the same refusal.
const LOCK_LIVE_WAIT_MS = 15_000;

export async function crossProcessLock(
  key,
  work,
  { waitMs = LOCK_WAIT_MS, message = "accounts file is locked by another Lane; try again" } = {}
) {
  const lock = `${key}.lock`;
  const start = Date.now();
  // The token says which claim is ours. The pid alone cannot: a lock can be
  // broken and re-taken while its old holder is still finishing up, and the
  // old holder's unconditional rm then deleted the new holder's seat.
  const token = `${process.pid} ${randomUUID()}`;
  // Whether the lock's mtime has moved while we waited: a heartbeat is the
  // only thing that moves it, so progress means the holder is alive.
  let lastMtime = 0;
  let holderProgress = false;
  const budget = () => (holderProgress ? Math.min(waitMs, LOCK_LIVE_WAIT_MS) : waitMs);
  const wait = async () => {
    if (Date.now() - start > budget()) throw new Error(message);
    await sleep(75);
  };
  // The lock is created beside the file it guards, so the directory has to
  // exist before the first `open(…, "wx")`. It used to be created only by the
  // writer inside the critical section — after this point — which made every
  // CLI command fail with ENOENT on a fresh install: `lane doctor`, `login`,
  // `checkin` and `accounts` all died on the missing lock directory, while
  // only `lane serve` worked, because claiming the seat happens to create it.
  await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      const handle = await fs.open(lock, "wx", 0o600);
      await handle.write(token);
      await handle.close();
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const mtime = await fs.stat(lock).then((info) => info.mtimeMs, () => 0);
    if (mtime && lastMtime && mtime !== lastMtime) holderProgress = true;
    if (mtime) lastMtime = mtime;
    if (mtime && Date.now() - mtime <= LOCK_STALE_MS) {
      await wait();
      continue;
    }
    // The lock looks stale. A live holder touches the lock while it works
    // (the heartbeat below), so staleness alone is the dead-or-wedged signal:
    // Windows recycles pids, and judging liveness by pid alone used to wedge
    // every contender for as long as the unrelated process lived. Breaking it
    // is a rename, not a delete: a rename is exclusive, so two waiters that
    // both judged the lock stale cannot both come out holding the seat.
    const aside = `${lock}.${process.pid}.${randomUUID().slice(0, 8)}.stale`;
    const moved = await fs.rename(lock, aside).then(() => true, () => false);
    if (!moved) {
      // Another waiter broke it first. Waiting here is what keeps a refused
      // rename from spinning this loop without sleep or a deadline.
      await wait();
      continue;
    }
    // rename preserves mtime, so the aside answers the same freshness
    // question. A fresh one is a claim made in the gap between our staleness
    // read and the rename (or a holder that is still alive): putting it back
    // costs a retry instead of stranding that holder unlocked.
    const asideAge = await fs.stat(aside).then(
      (info) => Date.now() - info.mtimeMs,
      () => Number.POSITIVE_INFINITY
    );
    if (asideAge <= LOCK_STALE_MS) {
      await fs.rename(aside, lock).catch(() => fs.rm(aside, { force: true }).catch(() => {}));
      await wait();
      continue;
    }
    await fs.rm(aside, { force: true }).catch(() => {});
  }
  // A holder that heartbeats keeps the lock fresh, so a waiter's stale
  // reading always means the holder is really gone — the pid may name some
  // unrelated process Windows recycled, and that must not block the break.
  const ownsLock = async () => {
    try {
      return (await fs.readFile(lock, "utf8")) === token;
    } catch {
      return false;
    }
  };
  const heartbeat = setInterval(() => {
    ownsLock()
      .then((mine) => (mine ? fs.utimes(lock, new Date(), new Date()) : undefined))
      .catch(() => {});
  }, 5_000);
  heartbeat.unref?.();
  // Refresh at the start of work too: a synchronous stall right after taking
  // the seat would otherwise leave the lock looking old to a contender before
  // the first timer tick could run.
  await ownsLock().then((mine) => (mine ? fs.utimes(lock, new Date(), new Date()) : undefined)).catch(() => {});
  try {
    return await work();
  } finally {
    clearInterval(heartbeat);
    // Only release a lock that is still ours: a holder that stalled past the
    // stale window can have its lock broken and re-taken, and an
    // unconditional rm then deleted the new holder's seat.
    if (await ownsLock()) await fs.rm(lock, { force: true }).catch(() => {});
  }
}

// Read-modify-write on one file is serialised per data directory, so two
// requests that touch different accounts can't drop each other's change.
function serial(env, work) {
  const key = path.join(dataDir(env), FILE);
  const previous = queues.get(key) || Promise.resolve();
  const run = () => crossProcessLock(key, work);
  const next = previous.then(run, run);
  queues.set(key, next.catch(() => {}));
  return next;
}

function fileOf(env) {
  return path.join(dataDir(env), FILE);
}

function undecryptable(cause) {
  return Object.assign(
    new Error(`${FILE} is encrypted with a key this process cannot use; the file was left in place`),
    { code: "EAUTHDECRYPT", cause }
  );
}

export async function readAccounts(env = process.env) {
  let raw;
  try {
    raw = await fs.readFile(fileOf(env), "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return emptyState();
  }
  let decoded = raw;
  if (isProtectedText(raw)) {
    try {
      decoded = await unprotectText(raw);
    } catch (error) {
      // A well-formed envelope this process cannot open — DPAPI under another
      // Windows user, or PowerShell unavailable. That is not a corrupt file:
      // moving it aside (as the SyntaxError branch below does for broken
      // bytes) would strand every signed-in account and let the next write
      // drop the legacy mirror. Surface the failure and leave the bytes.
      throw undecryptable(error);
    }
  }
  try {
    const parsed = JSON.parse(decoded);
    // An account written before sites existed carries no `site`; give it the
    // domestic default on the way in, so every reader sees one and a later
    // write persists it instead of dropping the field again.
    const accounts = Array.isArray(parsed?.accounts)
      ? parsed.accounts
        .filter((item) => item && item.id && item.auth)
        // A file from before the per-account switch existed has no `enabled`;
        // that defaults on. An explicit false, however, is a deliberate
        // `lane disable` and must survive the next read — forcing every row on
        // here made disable look successful only until the next process.
        .map((item) => ({ ...item, site: normalizeSite(item.site), enabled: item.enabled !== false }))
      : [];
    // An explicitly empty route is meaningful (every account switched off),
    // so only a missing field falls back to the first account.
    const stored = typeof parsed?.activeId === "string" ? parsed.activeId : null;
    const activeId = stored === null
      ? accounts[0]?.id || ""
      : accounts.some((item) => item.id === stored) ? stored : "";
    return { version: 1, activeId, accounts };
  } catch (error) {
    // A well-formed envelope whose plaintext is not the store is likewise
    // not a broken file this store may discard; only a malformed envelope
    // (truncated, hand-edited) is treated as the recoverable broken case.
    if (error instanceof SyntaxError && isProtectedText(raw)) throw undecryptable(error);
    if (error instanceof SyntaxError) {
      // A truncated or hand-edited file must not be silently replaced: the
      // bytes move aside so every account can be recovered from them, and
      // the state starts over (the legacy mirror below restores the route).
      console.error(`lane: ${FILE} is not valid JSON; keeping the broken copy as ${FILE}.corrupt`);
      await fs.rename(fileOf(env), `${fileOf(env)}.corrupt`).catch(() => {});
      return emptyState();
    }
    if (error?.code === "ENOENT") return emptyState();
    throw error;
  }
}

export async function writeAccounts(state, env = process.env) {
  const target = fileOf(env);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  // DPAPI encrypts the token-bearing document; writeTextAtomic adds the
  // temp-file/rename and owner-only permissions.
  const stored = await protectText(`${JSON.stringify(state, null, 2)}\n`);
  await writeTextAtomic(target, stored);
  return state;
}

/**
 * The single-account file Lane used before is imported once, so an existing
 * sign-in survives the upgrade. `workbuddy-auth.json` keeps mirroring the
 * active account afterwards, which is what `lane doctor` and the CLI read.
 */
export async function loadAccounts(env = process.env) {
  return serial(env, async () => {
    const state = await readAccounts(env);
    if (state.accounts.length) return state;
    const legacy = await readAuth(env);
    const id = accountIdOf(legacy);
    if (!legacy || !id) return state;
    const account = {
      id,
      label: accountLabel(legacy),
      uid: legacy.uid || "",
      accountId: legacy.accountId || "",
      enterpriseId: legacy.enterpriseId || "",
      domain: legacy.domain || "",
      site: "workbuddy",
      enabled: true,
      addedAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      auth: legacy
    };
    return writeAccounts({ version: 1, activeId: id, accounts: [account] }, env);
  });
}

export function activeAccount(state) {
  return state.accounts.find((item) => item.id === state.activeId) || null;
}

/**
 * Adds the account a sign-in produced, or refreshes the one it already has.
 * The first account, or one signed in while nothing is active, becomes the
 * route.
 */
export async function upsertAccount(auth, env = process.env, { activate = false, site = "" } = {}) {
  const id = accountIdOf(auth);
  if (!id) throw new Error("WorkBuddy sign-in returned no account id");
  return serial(env, async () => {
    const state = await readAccounts(env);
    const now = new Date().toISOString();
    const existing = state.accounts.find((item) => item.id === id);
    if (existing) {
      existing.auth = auth;
      existing.label = accountLabel(auth);
      existing.uid = auth.uid || existing.uid;
      existing.accountId = auth.accountId || existing.accountId;
      existing.enterpriseId = auth.enterpriseId || "";
      existing.domain = auth.domain || existing.domain;
      existing.site = normalizeSite(site || existing.site);
      existing.enabled = true;
      existing.lastUsedAt = now;
    } else {
      state.accounts.push({
        id,
        label: accountLabel(auth),
        uid: auth.uid || "",
        accountId: auth.accountId || "",
        enterpriseId: auth.enterpriseId || "",
        domain: auth.domain || "",
        site: normalizeSite(site),
        enabled: true,
        addedAt: now,
        lastUsedAt: now,
        auth
      });
    }
    if (activate || !state.activeId || !state.accounts.some((item) => item.id === state.activeId)) {
      state.activeId = id;
    }
    await writeAccounts(state, env);
    await mirror(state, env);
    return state.accounts.find((item) => item.id === id);
  });
}

/**
 * Repairs a display name that an older import stored as question marks. The
 * auth token and ids are untouched; only the label (and the auth mirror's
 * accountId) is refreshed from WorkBuddy's own account list.
 */
export async function updateAccountLabel(id, label, env = process.env) {
  const name = String(label || "").trim();
  if (!id || !name) return null;
  return serial(env, async () => {
    const state = await readAccounts(env);
    const account = state.accounts.find((item) => item.id === id);
    if (!account) return null;
    account.label = name;
    if (account.auth) account.auth.accountId = name;
    await writeAccounts(state, env);
    await mirror(state, env);
    return account;
  });
}

/**
 * Records the host an account belongs to, for accounts signed in before the
 * field was written (CodeArts, at first). The sign-in and the tokens are
 * untouched; only the display host changes.
 */
export async function updateAccountDomain(id, domain, env = process.env) {
  const host = String(domain || "").trim();
  if (!id || !host) return null;
  return serial(env, async () => {
    const state = await readAccounts(env);
    const account = state.accounts.find((item) => item.id === id);
    if (!account) return null;
    if (String(account.domain || "").trim() === host) return account;
    account.domain = host;
    await writeAccounts(state, env);
    await mirror(state, env);
    return account;
  });
}

/**
 * The plugin renews a token and hands the new fields back; they land on the
 * account that asked, never on whichever account happens to be active.
 */
export async function updateAccountAuth(id, patch, env = process.env) {
  if (!id || !patch || typeof patch !== "object") return null;
  return serial(env, async () => {
    const state = await readAccounts(env);
    const account = state.accounts.find((item) => item.id === id);
    if (!account) return null;
    account.auth = { ...account.auth, ...patch };
    if (patch.domain) account.domain = patch.domain;
    await writeAccounts(state, env);
    await mirror(state, env);
    return account;
  });
}

export async function activateAccount(id, env = process.env) {
  return serial(env, async () => {
    const state = await readAccounts(env);
    const account = state.accounts.find((item) => item.id === id);
    if (!account) throw new Error(`unknown account: ${id}`);
    if (!account.enabled) throw new Error(`${account.label} is switched off`);
    state.activeId = id;
    account.lastUsedAt = new Date().toISOString();
    await writeAccounts(state, env);
    await mirror(state, env);
    return account;
  });
}

/**
 * Switching an account off keeps its sign-in but takes it out of the route:
 * an active account that is switched off hands the route to the next one
 * that is still on.
 */
export async function setAccountEnabled(id, enabled, env = process.env) {
  return serial(env, async () => {
    const state = await readAccounts(env);
    const account = state.accounts.find((item) => item.id === id);
    if (!account) throw new Error(`unknown account: ${id}`);
    account.enabled = Boolean(enabled);
    if (!account.enabled && state.activeId === id) {
      state.activeId = state.accounts.find((item) => item.id !== id && item.enabled)?.id || "";
    }
    // Switching the only account back on should also make it the route
    // again, rather than leaving the gateway signed out.
    if (account.enabled && !state.activeId) state.activeId = id;
    await writeAccounts(state, env);
    await mirror(state, env);
    return account;
  });
}

/**
 * Whether an account contributes its models to the merged catalogue.
 *
 * Separate from `enabled` on purpose: an account can stay signed in, keep its
 * daily check-in and still be left out of the model pool — a nearly spent
 * balance, or a team account that should not carry personal work. Switching
 * this off never changes the sign-in or the check-in schedule.
 */
export async function setAccountRoutable(id, routable, env = process.env) {
  return serial(env, async () => {
    const state = await readAccounts(env);
    const account = state.accounts.find((item) => item.id === id);
    if (!account) throw new Error(`unknown account: ${id}`);
    // Several accounts of one provider may serve at once. An earlier rule
    // switched the provider's other accounts off here, which left exactly one
    // routable account per upstream — and made account failover impossible by
    // construction: failoverAccounts() found no second candidate, so a 429 or
    // an exhausted balance could never move to another account. Which account
    // serves a given model is already decided by the catalogue's pool order
    // (the route account leads), and two accounts serving one id fold into a
    // single row, so letting the others in costs nothing but gives the
    // failover loop something to fail over to.
    account.routable = Boolean(routable);
    await writeAccounts(state, env);
    return account;
  });
}

/**
 * The upstream an account belongs to, from its site.
 *
 * WorkBuddy ships two builds (domestic and international) and Trae two
 * realms, but they are one provider each: their model ids share a namespace,
 * so "one account per provider" has to mean per provider, not per site.
 */
export function providerOfSite(site) {
  const value = normalizeSite(site);
  if (value.startsWith("trae")) return "trae";
  if (value.startsWith("qoder")) return "qoder";
  if (value.startsWith("codearts")) return "codearts";
  if (value === "kiro") return "kiro";
  if (value === "agy-cli") return "agy-cli";
  if (value === "raccoon") return "raccoon";
  return "workbuddy";
}

export async function removeAccount(id, env = process.env) {  return serial(env, async () => {
    const state = await readAccounts(env);
    const before = state.accounts.length;
    state.accounts = state.accounts.filter((item) => item.id !== id);
    if (state.accounts.length === before) return { removed: false, activeId: state.activeId };
    if (state.activeId === id) {
      // No enabled account left means no route: "" rather than a switched-off
      // account that would read as signed out until manually re-enabled.
      state.activeId = state.accounts.find((item) => item.enabled)?.id || "";
    }
    await writeAccounts(state, env);
    await mirror(state, env);
    return { removed: true, activeId: state.activeId };
  });
}

// The active account is what the older single-account file mirrors.
async function mirror(state, env) {
  const account = activeAccount(state);
  if (!account) {
    await writeAuth(null, env).catch(() => {});
    return;
  }
  await writeAuth(account.auth, env).catch(() => {});
}

export function publicAccount(account) {
  const expires = Number(account?.auth?.expires) || 0;
  return {
    id: account.id,
    label: account.label,
    accountId: account.accountId || "",
    uid: account.uid || "",
    enterpriseId: account.enterpriseId || "",
    domain: account.domain || "",
    site: normalizeSite(account.site),
    enabled: Boolean(account.enabled),
    // Whether this account contributes its models to the merged catalogue.
    // Distinct from `enabled`: an account can stay signed in and keep its
    // check-in while being left out of the model pool (a nearly spent
    // balance, a team account that should not serve personal work).
    //
    // Off unless explicitly switched on. Adding an account is a sign-in, not
    // a decision to let it serve models: turning it on by default put every
    // account in the pool before the user had chosen anything, which is the
    // opposite of an opt-in.
    routable: account.routable === true,
    addedAt: account.addedAt || "",
    lastUsedAt: account.lastUsedAt || "",
    expiresAt: expires || null,
    expiresSoon: Boolean(expires) && expires - Date.now() < 10 * 60 * 1000
  };
}

/**
 * Each provider keeps its realm in the site field. WorkBuddy ships as two
 * builds (domestic and international); Trae likewise has trae-cn and
 * trae-global; CodeArts has a mainland station and an international one;
 * Kiro is one upstream with no stations, so its site names the provider;
 * agy-cli likewise names its provider. Anything written before this existed
 * is domestic WorkBuddy.
 */
export const SITES = [
  "workbuddy",
  "workbuddy-ai",
  "trae-cn",
  "trae-global",
  "qoder",
  "qoder-cn",
  "codearts",
  "codearts-intl",
  "kiro",
  "agy-cli",
  "raccoon"
];

export function normalizeSite(site) {
  // An unknown site must never fall through to WorkBuddy: the account would
  // then be signed in to one upstream and routed to another. Every site the
  // plugins declare is listed above, so this only has to recognise them.
  if (SITES.includes(site)) return site;
  return "workbuddy";
}
