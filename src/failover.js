/**
 * Account-level failover: the policy and the bookkeeping.
 *
 * Lane's old rule was "a failure is never retried against another account",
 * because switching silently moves the charge and the bill stops matching
 * what the user chose. Quota failures break that reasoning: a 429 or an
 * exhausted account never billed the request, so there is nothing to move —
 * there is only an account that cannot serve right now. This module names
 * that failure class and keeps the cooldown bookkeeping around it:
 *
 *   - a failing account cools down for a window, so the next request does
 *     not line up to fail on it again;
 *   - the failover callback picks the next candidate that is not cooling;
 *   - everything else (which candidates exist, whether the user pinned one)
 *     stays with the router and the caller.
 *
 * Pure and small: the registry is a Map of accountId → cooldown-until, and
 * every function takes `now` so tests can walk time without fakes.
 */

export const FAILOVER_COOLDOWN_MS = 5 * 60_000;

/**
 * Whether a failure means "this account cannot serve right now" — the class
 * a failover may act on. A 429 is the vendor's own rate limit; the message
 * patterns cover the shapes the vendored providers report for exhausted
 * quota and spent balance. Everything else — a refused request, a bad
 * parameter, a 5xx (which chatWithRetry already retries) — is NOT account
 * trouble, and switching would either repeat the refusal or hide a real
 * fault.
 */
export function isQuotaFailure(status, message) {
  if (status === 429) return true;
  return /\b(quota|insufficient|exhausted|depleted|balance)\b|余额不足|配额[已]?\s*耗尽|积分不足|额度[已]?\s*用完|欠费|已用完/i
    .test(String(message || ""));
}

/** A fresh cooldown registry (accountId → cooldown-until ms). */
export function createCooldownRegistry() {
  return new Map();
}

/** The gateway's one registry, shared by relay's failover loop and the
 * server's candidate callbacks — one process, one memory of who failed. */
export const cooldowns = createCooldownRegistry();

/** Marks an account unable to serve for the cooldown window. */
export function markCooldown(registry, accountId, now = Date.now(), ms = FAILOVER_COOLDOWN_MS) {
  if (accountId) registry.set(accountId, now + ms);
}

export function isCooling(registry, accountId, now = Date.now()) {
  const until = registry.get(accountId);
  return until != null && until > now;
}

/**
 * The first candidate that is not cooling, in the order the caller gives —
 * which is the pool order, so the route account leads as everywhere else.
 */
export function nextCandidate(registry, candidateIds, now = Date.now()) {
  const ids = Array.isArray(candidateIds) ? candidateIds : [];
  return ids.find((id) => !isCooling(registry, id, now)) || null;
}
