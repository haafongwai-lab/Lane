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
// The vendor's own exhausted-credit code. Matched whole, so 140185 (a
// different error) does not read as 14018.
const EXHAUSTED_CODE = /["']code["']\s*:\s*["']?14018(?![\d.])|insufficient_quota/i;
// Phrases that only ever describe an account's allowance, not prose that
// happens to contain a billing word.
const QUOTA_TEXT = /余额不足|积分不足|额度已用尽|额度已用完|配额已耗尽|配额耗尽|积分已用完|账户欠费|credits exhausted|insufficient balance|quota exceeded|exceeded your current quota/i;

/**
 * Whether a failure means "this account cannot serve right now".
 *
 * Status first: 429 is the vendor's rate limit and 402 its payment
 * requirement. The text is a fallback, and it is deliberately narrow —
 * matching bare words like `balance` or `quota` anywhere in the body meant a
 * user asking "explain the balance column" turned the upstream's ordinary
 * 400 into a quota failure, which cooled the account and moved the charge to
 * another payer. A prompt echo is not an allowance report.
 */
export function isQuotaFailure(status, message) {
  if (status === 429 || status === 402) return true;
  const text = String(message || "");
  if (!text) return false;
  return EXHAUSTED_CODE.test(text) || QUOTA_TEXT.test(text);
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
