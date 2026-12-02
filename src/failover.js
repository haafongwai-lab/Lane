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
 *   - a failure that is one model's own allowance (isModelAllowance) cools
 *     that model on that account instead of the account, and the relay's
 *     loop goes on to another model of the same provider once no account is
 *     left (model-fallback.js) — the level magpie's routing groups add.
 *
 * Pure and small: the registry is a Map of accountId → cooldown-until, and
 * every function takes `now` so tests can walk time without fakes.
 */

import { resetAtOf } from "./free-window.js";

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

// The vendor telling the user, in so many words, that this model's own
// allowance is what ran out while its other models go on serving. magpie
// reads the same phrase to hand a request to its next candidate.
const OTHER_MODELS = /switch(?:ing)?\s+to\s+(?:the\s+)?other\s+models?|切换其他模型/i;

/**
 * Whether a quota failure is one model's allowance rather than the account's.
 *
 * WorkBuddy's free-model refusal is per account and per model — "usage
 * exceeds frequency limit, but don't worry, your usage will reset at …,
 * alternatively, you can switch to the other models" — and the account's
 * other models answer. Cooling the whole account for it (the account level's
 * five minutes) then kept a request for another model from failing over to
 * this account at all. So a refusal that names when the allowance returns, or
 * says to switch models, cools the model on the account (failover.js's model
 * registry) and leaves the account serving.
 */
export function isModelAllowance(message, now = Date.now()) {
  const text = String(message || "");
  if (!text) return false;
  return OTHER_MODELS.test(text) || resetAtOf(text, now) > 0;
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
 * The model level of the same idea. A model's own work allowance is its own:
 * WorkBuddy refuses the model that ran out and keeps serving the account's
 * others ("you can switch to the other models"), so a refusal cools that one
 * model on that one account — never the account as a whole — and a later
 * request is moved off it as a failover candidate. The key is account and
 * model together: the same model on a second account has a second allowance.
 */
export function modelKey(accountId, model) {
  return `${String(accountId || "")}\u0000${String(model || "")}`;
}

/** The gateway's one registry of models refused for their allowance. */
export const modelCooldowns = createCooldownRegistry();

/**
 * Marks one model on one account unable to serve until `ms` from `now`.
 * `ms` is the vendor's own reset time when the refusal named one (see
 * `resetAtOf`), so the model is not tried again before its allowance is back.
 */
export function markModelCooldown(registry, accountId, model, now = Date.now(), ms = FAILOVER_COOLDOWN_MS) {
  if (!model) return;
  registry.set(modelKey(accountId, model), now + ms);
}

export function isModelCooling(registry, accountId, model, now = Date.now()) {
  if (!model) return false;
  return isCooling(registry, modelKey(accountId, model), now);
}

// However long a refusal's reset is, no hold outlives a day: a clock the
// vendor and this machine read differently must not park a model for good.
const MAX_MODEL_COOLDOWN_MS = 24 * 60 * 60_000;

/**
 * How long a refused model is held: until the allowance returns when the
 * refusal says when that is, and otherwise the account level's five minutes.
 */
export function modelCooldownMs(message, now = Date.now()) {
  const until = resetAtOf(message, now);
  if (!until) return FAILOVER_COOLDOWN_MS;
  return Math.min(Math.max(until - now, FAILOVER_COOLDOWN_MS), MAX_MODEL_COOLDOWN_MS);
}

/**
 * The first candidate that is not cooling, in the order the caller gives —
 * which is the pool order, so the route account leads as everywhere else.
 */
export function nextCandidate(registry, candidateIds, now = Date.now()) {
  const ids = Array.isArray(candidateIds) ? candidateIds : [];
  return ids.find((id) => !isCooling(registry, id, now)) || null;
}
