import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCheckins, checkinOverview } from "../src/checkin.js";
import { KiroProvider } from "../src/kiro.js";
import { WorkBuddyProvider } from "../src/workbuddy.js";
import { TraeProvider } from "../src/trae.js";

/**
 * A provider with no daily claim at all is a state, not a failure.
 *
 * The scheduler's two HTTP paths are WorkBuddy's own billing meter. A provider
 * that inherits the class but has no `auth.checkin` hook used to fall through
 * to them, and the 404 that followed was recorded as "签到失败" every round —
 * for an account that has nothing to check in. Kiro is the case that surfaced
 * it: its plugin declares no check-in at all.
 */

async function envFor(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-checkin-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { LANE_DATA_DIR: path.join(root, "data") };
}

function stubProvider(klass, { auth = null, hooks = null, site = "" } = {}) {
  const provider = new klass({ env: process.env });
  provider.state = {
    version: 1,
    activeId: "a1",
    accounts: [{ id: "a1", label: "someone", site, enabled: true, routable: true, auth: auth || { access: "x" } }]
  };
  provider.ready = true;
  provider.session = async () => ({ id: "a1", auth: auth || { access: "x" }, hooks, loader: null });
  provider.activeSession = async () => ({ id: "a1", auth: auth || { access: "x" }, hooks, loader: null });
  provider.refreshIfNeeded = async () => auth;
  provider.withEgress = async (work) => work();
  provider.siteOf = async () => site;
  provider.accounts = async () => provider.state.accounts.map((a) => ({ ...a, provider: provider.ownedBy }));
  provider.calls = [];
  return provider;
}

test("a provider with no check-in is recorded as unavailable, not failed", async (t) => {
  const env = await envFor(t);
  const kiro = stubProvider(KiroProvider);
  // Kiro declares no fallback and its plugin has no checkin hook.
  assert.equal(kiro.checkinFallback, false);
  const { results } = await runCheckins({ provider: kiro, env, force: true });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, "unavailable", "not a failure");
  assert.equal(results[0].error, "", "no error text: nothing went wrong");
  assert.match(results[0].message, /没有签到活动/);
  // Nothing was sent: the billing meter is not this provider's API.
  assert.deepEqual(kiro.calls, []);
});

test("the next round does not retry an account with nothing to claim", async (t) => {
  const env = await envFor(t);
  const kiro = stubProvider(KiroProvider);
  await runCheckins({ provider: kiro, env, force: true });
  const second = await runCheckins({ provider: kiro, env });
  assert.equal(second.results[0].status, "unavailable");
  assert.equal(second.results[0].skipped, true, "the record is kept and the network is skipped");
});

test("the overview reports it as unavailable with no error", async (t) => {
  const env = await envFor(t);
  const kiro = stubProvider(KiroProvider);
  await runCheckins({ provider: kiro, env, force: true });
  const overview = await checkinOverview(kiro, env);
  const row = overview.accounts.find((account) => account.id === "a1");
  assert.equal(row.status, "unavailable");
  assert.equal(row.error, "");
});

test("WorkBuddy keeps its own billing-meter fallback", async (t) => {
  const env = await envFor(t);
  const workbuddy = stubProvider(WorkBuddyProvider);
  // Unset means "keeps the fallback": only a provider that says it has no
  // claim is turned away from those paths.
  assert.equal(workbuddy.checkinFallback, undefined);
});

test("a plugin hook still wins: a provider that has one claims through it", async (t) => {
  const env = await envFor(t);
  let called = 0;
  const hooks = {
    auth: {
      checkin: async () => {
        called += 1;
        return { outcome: "claimed", credit: 100, message: "已领取 100 积分" };
      }
    }
  };
  const trae = stubProvider(TraeProvider, { hooks, site: "trae-cn" });
  const { results } = await runCheckins({ provider: trae, env, force: true });
  assert.equal(called, 1);
  assert.equal(results[0].status, "done");
  assert.equal(results[0].reward, "100");
});

test("a provider whose hook reports no activity is also unavailable", async (t) => {
  const env = await envFor(t);
  const hooks = {
    auth: { checkin: async () => ({ outcome: "inactive", message: "该站点没有签到活动" }) }
  };
  const trae = stubProvider(TraeProvider, { hooks, site: "trae-cn" });
  const { results } = await runCheckins({ provider: trae, env, force: true });
  assert.equal(results[0].status, "unavailable");
  assert.equal(results[0].error, "");
});

test("a genuine failure is still a failure, and still retried", async (t) => {
  const env = await envFor(t);
  const hooks = {
    auth: { checkin: async () => ({ outcome: "failed", message: "network unreachable" }) }
  };
  const trae = stubProvider(TraeProvider, { hooks, site: "trae-cn" });
  const { results } = await runCheckins({ provider: trae, env, force: true });
  assert.equal(results[0].status, "failed");
  assert.equal(results[0].error, "network unreachable");
  assert.ok(results[0].nextTryAt, "a transient failure is retried");
});

test("credits only a person can claim are neither done nor failed", async (t) => {
  const env = await envFor(t);
  // Raccoon 0.1.25 (plugins#2211): the day's credits are claimed by hand
  // behind a captcha, and the plugin never claims them.
  const hooks = {
    auth: {
      checkin: async () => ({
        outcome: "captcha",
        message: "今日每日积分待领取：请到客户端点「每日积分领取」"
      })
    }
  };
  const trae = stubProvider(TraeProvider, { hooks, site: "trae-cn" });
  const { results } = await runCheckins({ provider: trae, env, force: true });
  assert.equal(results[0].status, "manual", "a state of its own, not a failure");
  assert.equal(results[0].error, "", "nothing went wrong, so there is no error text");
  assert.match(results[0].message, /每日积分领取/);
  assert.ok(results[0].nextTryAt, "asked again later, so it reads done once the user claimed");
});

test("an account that claimed by hand reads done at its next round", async (t) => {
  const env = await envFor(t);
  let answer = { outcome: "captcha", message: "今日每日积分待领取" };
  const hooks = { auth: { checkin: async () => answer } };
  const trae = stubProvider(TraeProvider, { hooks, site: "trae-cn" });
  await runCheckins({ provider: trae, env, force: true });
  answer = { outcome: "claimed", credit: 300, message: "今日积分 +300" };
  const { results } = await runCheckins({ provider: trae, env, force: true });
  assert.equal(results[0].status, "done");
  assert.equal(results[0].reward, "300");
});
