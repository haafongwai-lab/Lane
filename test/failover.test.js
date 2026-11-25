import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  FAILOVER_COOLDOWN_MS,
  createCooldownRegistry,
  isCooling,
  isQuotaFailure,
  markCooldown,
  nextCandidate
} from "../src/failover.js";
import { chatWithFailover } from "../src/relay.js";
import { ProviderRouter } from "../src/provider-router.js";
import { setAccountRoutable } from "../src/accounts.js";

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

test("a billing word echoed in the prompt is not a quota failure", () => {
  // Matching the bare words `balance`/`quota` anywhere in the body turned an
  // ordinary 400 into a quota failure: the account cooled down and the charge
  // moved to another payer because the user asked about a column name.
  assert.equal(isQuotaFailure(400, 'invalid prompt: explain the "balance" column'), false);
  assert.equal(isQuotaFailure(400, "please explain what quota means in this table"), false);
  // The vendor's own exhausted-credit code still counts on a 4xx.
  assert.equal(isQuotaFailure(400, '{"code": 14018, "message": "credits exhausted"}'), true);
  assert.equal(isQuotaFailure(500, "账户积分已用完"), true);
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

test("a 429 moves the request to the next same-provider account, and the journal follows", async () => {
  // End to end through the relay loop: the first account answers 429, the
  // second answers 200. This is the behaviour that never fired in practice
  // because the pool only ever held one account per upstream.
  const calls = [];
  const provider = {
    chat: async (_body, init) => {
      calls.push(init?.accountId);
      return calls.length === 1
        ? new Response("quota exceeded", { status: 429 })
        : new Response("ok", { status: 200 });
    }
  };
  const record = { id: "r1" };
  const notes = [];
  const journal = { note: (id, fields) => notes.push(fields) };
  const result = await chatWithFailover(provider, { model: "m", messages: [] }, {}, {
    accountId: "a1",
    record,
    journal,
    failover: async () => "a2"
  });
  assert.equal(result.accountId, "a2", "the answer came from the second account");
  assert.deepEqual(calls, ["a1", "a2"]);
  assert.equal(notes.at(-1).failover.to, "a2", "the switch is on the record");
});

test("a non-quota failure never moves to another account", async () => {
  const provider = {
    chat: async () => new Response("invalid api key", { status: 401 })
  };
  let offered = 0;
  const result = await chatWithFailover(provider, { model: "m", messages: [] }, {}, {
    accountId: "a1",
    failover: async () => { offered += 1; return "a2"; }
  });
  assert.equal(result.accountId, "a1");
  assert.equal(offered, 0, "no failover was even offered");
});

test("two accounts of one upstream give the failover loop a real candidate", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-fo-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { LANE_DATA_DIR: dir };
  const { writeAccounts } = await import("../src/accounts.js");
  await writeAccounts({
    version: 1,
    activeId: "wb-1",
    accounts: [
      { id: "wb-1", label: "First", site: "workbuddy", enabled: true, auth: { token: "x" } },
      { id: "wb-2", label: "Second", site: "workbuddy", enabled: true, auth: { token: "x" } }
    ]
  }, env);
  // Both accounts switched in — the case the old exclusivity rule forbade.
  await setAccountRoutable("wb-1", true, env);
  await setAccountRoutable("wb-2", true, env);

  const fake = {
    init: async () => {},
    activeId: async () => "wb-1",
    accounts: async () => [
      { id: "wb-1", label: "First", provider: "workbuddy", site: "workbuddy", enabled: true, routable: true },
      { id: "wb-2", label: "Second", provider: "workbuddy", site: "workbuddy", enabled: true, routable: true }
    ],
    listModels: async () => [{ id: "hy3", name: "Hy3" }],
    usage: async () => ({}),
    activate: async (id) => ({ id }),
    setEnabled: async (id, enabled) => ({ id, enabled }),
    setRoutable: async (id, routable) => ({ id, routable }),
    forget: async (id) => ({ removed: id })
  };
  const router = new ProviderRouter({ env, workbuddy: fake, trae: fake });
  const candidates = await router.failoverAccounts("wb-1", "hy3");
  assert.deepEqual(candidates.map((a) => a.id), ["wb-2"],
    "the second account is a genuine failover candidate, not an empty list");
});
