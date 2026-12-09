import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCheckins, readCheckin, checkinOverview } from "../src/checkin.js";

/**
 * Qoder's campaign reports one amount for the whole campaign — a live account
 * read 500 while the day grants 100 — so its hook's figure is not a reward
 * Lane can print. A provider that says so (`checkinRewardMeasured`) is
 * measured instead: the balance before and after the claim is the difference
 * the user can check in Qoder's own app.
 */

async function tempEnv(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-checkin-measured-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { LANE_DATA_DIR: dir };
}

function measuredProvider({ credit, lefts, outcome = "claimed" }) {
  let read = 0;
  return {
    checkinRewardMeasured: true,
    accounts: async () => [{ id: "q-1", label: "Qoder", enabled: true }],
    session: async (id) => ({
      id,
      auth: { type: "oauth", access: "a", uid: "q-1", domain: "qoder.com" },
      hooks: { auth: { checkin: async () => ({ outcome, credit }) } }
    }),
    refreshIfNeeded: async () => ({}),
    siteOf: async () => "qoder",
    // Each call answers the next balance in the list: before, then after.
    usage: async () => {
      const left = lefts[Math.min(read, lefts.length - 1)];
      read += 1;
      return { windows: [{ name: "Credits", amount: 500 - left, limit: 500, unit: "credits" }] };
    }
  };
}

test("a measured check-in reports the balance change, not the campaign's amount", async (t) => {
  const env = await tempEnv(t);
  // The hook says 500; the balance moves by 100 that day.
  const provider = measuredProvider({ credit: 500, lefts: [400, 500] });
  const run = await runCheckins({
    provider, env, now: new Date("2026-11-12T10:00:00"), force: true,
    fetchImpl: async () => { throw new Error("no HTTP path for Qoder"); }
  });
  assert.equal(run.results[0].status, "done");
  assert.equal(run.results[0].reward, "100", "the day's grant, not the campaign total");
  const state = await readCheckin(env);
  assert.equal(state.accounts["q-1"].reward, "100");
});

test("a check-in whose balance cannot be read prints no number", async (t) => {
  const env = await tempEnv(t);
  const provider = measuredProvider({ credit: 500, lefts: [400, 500] });
  // An unreadable balance must not fall back to the campaign's figure.
  provider.usage = async () => { throw new Error("usage is down"); };
  const run = await runCheckins({
    provider, env, now: new Date("2026-11-12T10:00:00"), force: true,
    fetchImpl: async () => { throw new Error("no HTTP path"); }
  });
  assert.equal(run.results[0].status, "done");
  assert.equal(run.results[0].reward, "", "no measured figure means no figure");
});

test("a provider that measures nothing keeps its own hook number", async (t) => {
  const env = await tempEnv(t);
  // WorkBuddy reports the day's grant directly; nothing is measured for it.
  const provider = {
    accounts: async () => [{ id: "wb-1", label: "WorkBuddy", enabled: true }],
    session: async (id) => ({
      id,
      auth: { type: "oauth", access: "a", uid: "wb-1" },
      hooks: { auth: { checkin: async () => ({ outcome: "claimed", credit: 100 }) } }
    }),
    refreshIfNeeded: async () => ({}),
    siteOf: async () => "workbuddy",
    usage: async () => { throw new Error("must not be read"); }
  };
  const run = await runCheckins({
    provider, env, now: new Date("2026-11-12T10:00:00"), force: true,
    fetchImpl: async () => { throw new Error("no HTTP path"); }
  });
  assert.equal(run.results[0].reward, "100");
});

/**
 * Raccoon's hook sums every grant bill that appeared since it started, so a
 * first check-in on a fresh account answers 3300 — the 300-credit daily grant
 * *plus* the one-off 3000-credit desktop onboarding reward. The day's check-in
 * is worth 300, and only the daily pool's own window says so.
 */
function raccoonProvider({ dailyLimits, credit }) {
  let read = 0;
  return {
    checkinRewardMeasured: true,
    checkinRewardWindow: "Daily pool",
    accounts: async () => [{ id: "rc-1", label: "商汤小浣熊", enabled: true }],
    session: async (id) => ({
      id,
      auth: { type: "oauth", access: "a", uid: "rc-1", domain: "xiaohuanxiong.com" },
      hooks: { auth: { checkin: async () => ({ outcome: "claimed", credit }) } }
    }),
    refreshIfNeeded: async () => ({}),
    siteOf: async () => "raccoon",
    usage: async () => {
      const limit = dailyLimits[Math.min(read, dailyLimits.length - 1)];
      read += 1;
      return {
        plan: "Free",
        windows: [
          // The pool is empty before the claim, then carries the day's 300.
          { name: "Daily pool", amount: Math.max(0, limit - 300), limit, unit: "credits" },
          { name: "Credits", amount: 0, limit: 6300, unit: "credits", aside: true }
        ]
      };
    }
  };
}

test("Raccoon's first check-in reports the day's 300, not the bundled 3300", async (t) => {
  const env = await tempEnv(t);
  // The hook says 3300 (300 daily + 3000 onboarding); the pool moves by 300.
  const provider = raccoonProvider({ dailyLimits: [0, 300], credit: 3300 });
  const run = await runCheckins({
    provider, env, now: new Date("2026-12-04T10:00:00"), force: true,
    fetchImpl: async () => { throw new Error("no HTTP path for Raccoon"); }
  });
  assert.equal(run.results[0].status, "done");
  assert.equal(run.results[0].reward, "300", "the day's grant, not the onboarding reward");
  const state = await readCheckin(env);
  assert.equal(state.accounts["rc-1"].reward, "300");
});

test("a later Raccoon check-in reports the day's 300 as well", async (t) => {
  const env = await tempEnv(t);
  // A day whose grant lands on top of three live grants: the pool grows by 300.
  const provider = raccoonProvider({ dailyLimits: [600, 900], credit: 300 });
  const run = await runCheckins({
    provider, env, now: new Date("2026-12-04T10:00:00"), force: true,
    fetchImpl: async () => { throw new Error("no HTTP path"); }
  });
  assert.equal(run.results[0].reward, "300");
});

test("an invite reward landing in the same call is not counted as the check-in", async (t) => {
  const env = await tempEnv(t);
  // An invite-a-friend reward is a `reward_grant` like the onboarding and
  // sign-up packs, so the plugin's hook adds it to the day's figure too. Only
  // the pool moves by 300; the 1,500 lands in the aggregate beside it.
  const provider = raccoonProvider({ dailyLimits: [0, 300], credit: 1800 });
  const run = await runCheckins({
    provider, env, now: new Date("2026-12-04T10:00:00"), force: true,
    fetchImpl: async () => { throw new Error("no HTTP path"); }
  });
  assert.equal(run.results[0].status, "done");
  assert.equal(run.results[0].reward, "300", "the invite reward is not the day's check-in");
});

test("a Raccoon pool that cannot be read prints no figure", async (t) => {
  const env = await tempEnv(t);
  const provider = raccoonProvider({ dailyLimits: [0, 300], credit: 3300 });
  // A usage read that names no Daily pool must not fall back to the hook's
  // bundled 3300 — that is the number this measurement exists to avoid.
  provider.usage = async () => ({
    plan: "Free",
    windows: [{ name: "Credits", amount: 0, limit: 6300, unit: "credits" }]
  });
  const run = await runCheckins({
    provider, env, now: new Date("2026-12-04T10:00:00"), force: true,
    fetchImpl: async () => { throw new Error("no HTTP path"); }
  });
  assert.equal(run.results[0].status, "done");
  assert.equal(run.results[0].reward, "", "no measurable window means no figure");
});

/**
 * A record written before the measurement existed still carries the plugin's
 * bundled number. It is repaired at read time: the day's check-in is over, so
 * the figure cannot be re-measured, and showing the bundled one claims a daily
 * claim is worth 3000 when the vendor grants 300.
 */
async function seedRecord(env, id, record) {
  await fs.writeFile(
    path.join(env.LANE_DATA_DIR, "checkin.json"),
    JSON.stringify({
      version: 1,
      settings: { enabled: true, hour: 0, minute: 0 },
      // The local day, so the record counts as today's.
      accounts: { [id]: { date: new Date().toLocaleDateString("en-CA"), ...record } }
    }),
    "utf8"
  );
}

/** A router stub: it resolves each account to its owning provider. */
function routerFor(providers, accounts) {
  return {
    accounts: async () => accounts,
    providerForAccount: (account) => providers[account?.provider] || {}
  };
}

test("a reward recorded before the measurement existed is not shown", async (t) => {
  const env = await tempEnv(t);
  await seedRecord(env, "rc-1", { status: "done", reward: "3000", message: "桌面端首次登录奖励 +3000" });
  const overview = await checkinOverview(
    routerFor({ raccoon: { checkinRewardWindow: "Daily pool" } }, [
      { id: "rc-1", label: "商汤小浣熊", provider: "raccoon", enabled: true }
    ]),
    env
  );
  assert.equal(overview.accounts[0].status, "done");
  assert.equal(overview.accounts[0].reward, "", "the bundled figure is dropped, not shown");
});

test("a reward Lane measured is shown as recorded", async (t) => {
  const env = await tempEnv(t);
  await seedRecord(env, "rc-1", { status: "done", reward: "300", rewardMeasured: true });
  const overview = await checkinOverview(
    routerFor({ raccoon: { checkinRewardWindow: "Daily pool" } }, [
      { id: "rc-1", label: "商汤小浣熊", provider: "raccoon", enabled: true }
    ]),
    env
  );
  assert.equal(overview.accounts[0].reward, "300");
});

test("providers whose hook reports the day's own grant are left alone", async (t) => {
  const env = await tempEnv(t);
  // WorkBuddy reports the day's grant itself, and Qoder measures by balance —
  // neither has a window rule, so neither record is a bundled figure.
  await fs.writeFile(
    path.join(env.LANE_DATA_DIR, "checkin.json"),
    JSON.stringify({
      version: 1,
      settings: { enabled: true, hour: 0, minute: 0 },
      accounts: {
        wb1: { date: new Date().toLocaleDateString("en-CA"), status: "done", reward: "100" },
        q1: { date: new Date().toLocaleDateString("en-CA"), status: "done", reward: "100" }
      }
    }),
    "utf8"
  );
  const overview = await checkinOverview(
    routerFor({ workbuddy: {}, qoder: { checkinRewardMeasured: true } }, [
      { id: "wb1", label: "WorkBuddy", provider: "workbuddy", enabled: true },
      { id: "q1", label: "Qoder", provider: "qoder", enabled: true }
    ]),
    env
  );
  assert.deepEqual(overview.accounts.map((item) => item.reward), ["100", "100"]);
});

test("a check-in Lane measured is stored with the mark that keeps it", async (t) => {
  const env = await tempEnv(t);
  const provider = raccoonProvider({ dailyLimits: [0, 300], credit: 3300 });
  await runCheckins({
    provider, env, now: new Date("2026-12-04T10:00:00"), force: true,
    fetchImpl: async () => { throw new Error("no HTTP path"); }
  });
  const state = await readCheckin(env);
  assert.equal(state.accounts["rc-1"].reward, "300");
  assert.equal(state.accounts["rc-1"].rewardMeasured, true, "the record says Lane measured it");
});
