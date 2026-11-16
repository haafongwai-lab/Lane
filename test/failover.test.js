import test from "node:test";
import assert from "node:assert/strict";
import {
  FAILOVER_COOLDOWN_MS,
  createCooldownRegistry,
  isCooling,
  isQuotaFailure,
  markCooldown,
  nextCandidate
} from "../src/failover.js";

/**
 * The failover policy and its bookkeeping. The one rule everything hangs on:
 * an account-level quota failure (429, exhausted balance) never billed the
 * attempt, so moving the request to another same-provider account moves no
 * charge — and everything else stays where it was.
 */

test("the quota failure class is exactly 429 and the exhaustion vocabulary", () => {
  assert.equal(isQuotaFailure(429, ""), true);
  assert.equal(isQuotaFailure(403, "quota exceeded for this account"), true);
  assert.equal(isQuotaFailure(402, "insufficient balance"), true);
  assert.equal(isQuotaFailure(500, "账户积分已用完"), true);
  assert.equal(isQuotaFailure(400, "余额不足，请充值"), true);
  // Everything a switching rule must NOT act on.
  assert.equal(isQuotaFailure(400, "model is not enabled"), false);
  assert.equal(isQuotaFailure(401, "invalid api key"), false);
  assert.equal(isQuotaFailure(500, "internal server error"), false);
  assert.equal(isQuotaFailure(0, "fetch failed"), false);
});

test("cooldown remembers, expires, and candidates skip the cooling ones", () => {
  const registry = createCooldownRegistry();
  const now = 1_000_000;
  markCooldown(registry, "a1", now);
  assert.equal(isCooling(registry, "a1", now), true);
  assert.equal(isCooling(registry, "a1", now + FAILOVER_COOLDOWN_MS - 1), true);
  assert.equal(isCooling(registry, "a1", now + FAILOVER_COOLDOWN_MS), false, "the window expires");
  assert.equal(isCooling(registry, "never-failed", now), false);

  // The candidate picker keeps the pool order and skips cooling accounts.
  const candidates = ["a1", "a2", "a3"];
  assert.equal(nextCandidate(registry, candidates, now), "a2", "a1 is cooling, a2 leads");
  markCooldown(registry, "a2", now);
  assert.equal(nextCandidate(registry, candidates, now), "a3");
  markCooldown(registry, "a3", now);
  assert.equal(nextCandidate(registry, candidates, now), null, "everything cooling — nobody to fail over to");
  assert.equal(nextCandidate(registry, [], now), null);
});
