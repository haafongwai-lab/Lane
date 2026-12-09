import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { creditBreakdown, creditWindowOf, isTokenWindow } from "../desktop/format.js";
import { rendererSource } from "./renderer-source.js";

/**
 * A Free plan holds two kinds of credits and they are not the same money: the
 * plan's monthly grant renews with the cycle, while the daily check-in's
 * credits lapse on their own day. WorkBuddy spends whichever lapses first, so
 * the card has to show them apart — one total hid the part about to be lost.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");

function usage() {
  return {
    plan: "Free plan",
    windows: [
      { name: "Credits", amount: 500, limit: 500, aside: true, resetsAt: "2026-11-30T15:59:59.000Z" },
      { name: "Extra credits", amount: 975.95, limit: 2200, aside: true, runsOutAt: "2026-12-05T14:52:21.000Z" },
      {
        name: "Total credits",
        amount: 1475.95,
        limit: 2700,
        resetsAt: "2026-11-30T15:59:59.000Z",
        runsOutAt: "2026-12-05T14:52:21.000Z"
      }
    ]
  };
}

test("the plan grant and the check-in credits are listed apart", () => {
  const rows = creditBreakdown(usage());
  assert.equal(rows.length, 2);
  // "赠送积分" rather than "月度赠送积分": the grant renews with whatever the
  // plan's period is, which is not always a month.
  assert.equal(rows[0].label, "赠送积分");
  assert.equal(rows[0].kind, "plan");
  assert.equal(rows[0].limit, 500);
  assert.equal(rows[0].left, 0);
  assert.equal(rows[1].label, "签到与额外积分");
  assert.equal(rows[1].kind, "extra");
  assert.equal(rows[1].limit, 2200);
  assert.ok(Math.abs(rows[1].left - 1224.05) < 1e-6);
});

test("a renewal date is never printed as an expiry", () => {
  // The plan's `resetsAt` is when the allowance comes back. Reporting it as
  // `lapsesAt` told the user their grant disappears on the day it renews.
  const rows = creditBreakdown(usage());
  assert.equal(rows[0].lapsesAt, "", "a plan window's reset is not an expiry");
  assert.equal(rows[0].resetsAt, "2026-11-30T15:59:59.000Z");
  assert.equal(rows[1].lapsesAt, "2026-12-05T14:52:21.000Z", "reward credits do expire");
  assert.equal(rows[1].resetsAt, "");
});

test("Qoder's window names are recognised", () => {
  // Qoder names its pools differently: the plan's is "Credits", the rewards
  // are "Add-on credits". Both must still land on the two rows.
  const rows = creditBreakdown({
    windows: [
      { name: "Total credits", used: 42, amount: 210, limit: 500, unit: "credits" },
      { name: "Credits", used: 30, amount: 150, limit: 500, unit: "credits", resetsAt: "2026-12-01T00:00:00.000Z" },
      { name: "Add-on credits", used: 60, amount: 60, limit: 100, unit: "credits", aside: true, runsOutAt: "2026-11-18T00:00:00.000Z" }
    ]
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].label, "赠送积分");
  assert.equal(rows[0].left, 350);
  assert.equal(rows[0].resetsAt, "2026-12-01T00:00:00.000Z");
  assert.equal(rows[1].label, "签到与额外积分");
  assert.equal(rows[1].left, 40);
  assert.equal(rows[1].first, true, "the add-on pool lapses first");
});

test("an exhausted pool is not marked as the one being consumed", () => {
  const rows = creditBreakdown(usage());
  // The plan grant is fully used, so only the extra credits can still be
  // charged. Its reset/lapse dates do not make the empty pool "当前消耗".
  assert.equal(rows[0].left, 0);
  assert.equal(rows[0].first, undefined);
  assert.equal(rows[1].first, true);
});

test("the mark follows the dates when the extra credits lapse first", () => {
  const data = usage();
  data.windows[1].runsOutAt = "2026-11-20T00:00:00.000Z";
  const rows = creditBreakdown(data);
  assert.equal(rows[1].first, true, "the check-in credits go first this time");
  assert.equal(rows[0].first, undefined);
});

test("a build with one merged window gets no breakdown", () => {
  const rows = creditBreakdown({
    windows: [{ name: "Credits", amount: 100, limit: 500 }]
  });
  assert.deepEqual(rows, [], "one window has nothing to split");
});

test("a paid account with no extra credits gets no breakdown", () => {
  const rows = creditBreakdown({
    windows: [{ name: "Credits", amount: 100, limit: 500, resetsAt: "2026-11-30T15:59:59.000Z" }]
  });
  assert.deepEqual(rows, []);
});

test("the total still wins for the headline figure", () => {
  const view = creditWindowOf(usage());
  assert.equal(view.name, "Total credits");
  assert.equal(view.limit, 2700);
});

test("a token window is never part of the credit breakdown", () => {
  const data = usage();
  data.windows.push({
    name: "deepseek-v4.1-flash tokens (est.)",
    amount: 2e8,
    limit: 2e8,
    models: ["deepseek-v4.1-flash"]
  });
  assert.equal(isTokenWindow(data.windows[3]), true);
  const rows = creditBreakdown(data);
  assert.equal(rows.length, 2, "the token window is not credits");
  assert.ok(rows.every((row) => row.kind === "plan" || row.kind === "extra"));
});

/**
 * CodeArts is the fourth upstream and names its buckets in Chinese. A name the
 * credits rule did not know would leave a CodeArts account with no credits card
 * at all — the card would read "—" beside a funded plan.
 */
function codeartsUsage() {
  return {
    plan: "CodeArts 体验版",
    windows: [
      {
        name: "总积分",
        used: 20,
        amount: 200,
        limit: 1000,
        unit: "credits",
        resetsAt: "2026-12-01T00:00:00.000Z",
        runsOutAt: "2026-11-22T00:00:00.000Z",
        runsOut: 50
      },
      { name: "基础积分包", used: 20, amount: 200, limit: 1000, unit: "credits", aside: true, resetsAt: "2026-12-01T00:00:00.000Z" },
      { name: "按需积分包", used: 50, amount: 50, limit: 100, unit: "credits", aside: true, runsOutAt: "2026-11-22T00:00:00.000Z" },
      { name: "赠送积分包", used: 10, amount: 10, limit: 100, unit: "credits", aside: true, runsOutAt: "2026-11-28T00:00:00.000Z" },
      {
        name: "免费额度",
        used: 5,
        amount: 5_000_000,
        limit: 100_000_000,
        unit: "tokens",
        aside: true,
        models: ["deepseek-v4.1-flash"]
      }
    ]
  };
}

test("CodeArts' Chinese window names are recognised", () => {
  const view = creditWindowOf(codeartsUsage());
  assert.equal(view.name, "总积分", "the account's own total is the headline");
  assert.equal(view.limit, 1000);
  assert.equal(view.runsOutAt, "2026-11-22T00:00:00.000Z");
  // The free daily pool is tokens, not credits: it must not become the card.
  assert.equal(isTokenWindow(codeartsUsage().windows[4]), true);
});

/**
 * Raccoon's usage shape, from a real account's bills: a 3,000-credit desktop
 * onboarding reward, a 3,000-credit sign-up reward, a 1,500-credit
 * invite-a-friend reward and the 300-credit daily grant. The aggregate is
 * therefore 7,800, and the daily pool is 300 *of* that — the vendor's own
 * 积分明细 lists them all as one balance.
 */
function raccoonUsage({ aggregate = 7800, daily = 300, dailyUsed = 0 } = {}) {
  return {
    plan: "Free",
    windows: [
      {
        name: "Daily pool",
        used: daily > 0 ? (100 * dailyUsed) / daily : 0,
        display: `${dailyUsed} / ${daily}`,
        amount: dailyUsed,
        limit: daily,
        unit: "credits",
        // The next slice lapses on the day the soonest grant runs out.
        runsOutAt: "2026-12-08T00:00:00.000Z",
        runsOut: Math.max(0, daily - dailyUsed)
      },
      {
        name: "Credits",
        used: aggregate > 0 ? (100 * dailyUsed) / aggregate : 0,
        display: `${dailyUsed} / ${aggregate}`,
        amount: dailyUsed,
        limit: aggregate,
        unit: "credits",
        // Display-only only while the pool is on the card too.
        aside: true
      }
    ]
  };
}

test("CodeArts' buckets are listed apart, each with its own lapse date", () => {
  const rows = creditBreakdown(codeartsUsage());
  assert.equal(rows.length, 3, "the plan and both extra pools");
  // Each bucket keeps the vendor's own name: "基础积分包" is the plan's grant,
  // not a reward, and calling it 赠送积分 would misdescribe where it came from.
  assert.deepEqual(rows.map((row) => row.label), ["基础积分包", "按需积分包", "赠送积分包"]);
  assert.equal(rows[0].kind, "plan");
  assert.equal(rows[0].resetsAt, "2026-12-01T00:00:00.000Z", "the plan renews, it does not lapse");
  assert.equal(rows[0].lapsesAt, "");
  assert.equal(rows[1].lapsesAt, "2026-11-22T00:00:00.000Z");
  assert.equal(rows[1].first, true, "the on-demand pool lapses first");
  assert.equal(rows[2].lapsesAt, "2026-11-28T00:00:00.000Z");
});

test("a CodeArts build without the total sums the plan and both pools", () => {
  const data = codeartsUsage();
  data.windows = data.windows.filter((window) => window.name !== "总积分");
  const view = creditWindowOf(data);
  assert.equal(view.name, "Total credits", "a derived total, in Lane's own words");
  // 200 + 50 + 10 used of 1000 + 100 + 100.
  assert.equal(view.amount, 260);
  assert.equal(view.limit, 1200);
  assert.equal(view.runsOutAt, "2026-11-22T00:00:00.000Z");
});

test("CodeArts marks the bonus bucket actually being consumed, not the basic bucket's reset date", () => {
  // Live account shape measured 2026-11-21: the basic bucket is untouched,
  // while 3188.11 of the bonus bucket has been spent. Only the basic bucket
  // carries a reset date, so the old date-only rule called it "当前消耗".
  const rows = creditBreakdown({
    plan: "体验版",
    windows: [
      { name: "总积分", amount: 3188.11, limit: 4600, unit: "credits", resetsAt: "2026-12-21T16:00:00.000Z" },
      { name: "基础积分包", amount: 0, limit: 500, unit: "credits", aside: true, resetsAt: "2026-12-21T16:00:00.000Z" },
      { name: "赠送积分包", amount: 3188.11, limit: 4100, unit: "credits", aside: true }
    ]
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].label, "基础积分包");
  assert.equal(rows[0].first, undefined, "the untouched basic bucket is not spending");
  assert.equal(rows[1].label, "赠送积分包");
  assert.equal(rows[1].first, true, "the bonus bucket is the one actually being consumed");
});

test("the gateway and the renderer read the same credit rule", async () => {
  // The renderer cannot import from src/, so the rule is written twice. These
  // two must answer the same thing for the same input, or the account chip and
  // the usage card would disagree about the balance.
  const gateway = await import("../src/credit-window.js");
  for (const sample of [usage(), codeartsUsage(), raccoonUsage(), { windows: [{ name: "Credits", amount: 1, limit: 10 }] }]) {
    const renderer = creditWindowOf(sample);
    const server = gateway.creditWindowOf(sample);
    assert.equal(renderer?.name, server?.name, "same window chosen");
    assert.equal(renderer?.limit, server?.limit, "same limit");
    assert.equal(renderer?.amount, server?.amount, "same used amount");
    assert.equal(renderer?.runsOutAt, server?.runsOutAt, "same lapse date");
    assert.equal(renderer?.runsOut, server?.runsOut, "same lapsed amount");
  }
  assert.ok(gateway.CREDIT_WINDOW_NAMES.total.includes("总积分"));
  assert.ok(gateway.CREDIT_WINDOW_NAMES.plan.includes("基础积分包"));
  assert.ok(gateway.CREDIT_WINDOW_NAMES.extra.includes("按需积分包"));
  assert.ok(gateway.CREDIT_WINDOW_NAMES.extra.includes("赠送积分包"));
  // Raccoon's pool, in both spellings the plugin may use.
  assert.ok(gateway.CREDIT_WINDOW_NAMES.daily.includes("Daily pool"));
  assert.ok(gateway.CREDIT_WINDOW_NAMES.daily.includes("每日池"));
});

test("Raccoon's balance is the aggregate, and its daily pool is the part that lapses", async () => {
  // The plugin reports a daily pool beside an aggregate "Credits" window. The
  // pool is a *slice* of the aggregate — its 300-credit grants are part of the
  // account's whole balance — so the headline stays the aggregate and the pool
  // is shown apart as the part that expires. Reading the pool as the balance
  // showed 334 of an 1,800-credit account as if that were all it held.
  const gateway = await import("../src/credit-window.js");
  const window = gateway.creditWindowOf(raccoonUsage());
  assert.equal(window.name, "Credits");
  assert.equal(window.limit, 7800, "the account's whole balance");
  assert.equal(window.amount, 0);
  assert.equal(window.aside, true, "the vendor sets it aside because only the pool lapses");
  // A build that reports the pool alone still has a balance to show.
  const poolOnly = gateway.creditWindowOf({
    windows: [{ name: "Daily pool", amount: 0, limit: 300, unit: "credits" }]
  });
  assert.equal(poolOnly.name, "Daily pool");
});

test("Raccoon's nested pools are split, not added, and the daily one is spent first", () => {
  // The vendor's bills for one account: a 3,000-credit desktop onboarding
  // reward, a 3,000-credit sign-up reward, a 1,500-credit invite reward and a
  // 300-credit daily grant, so the aggregate is 7,800 and the pool is 300 *of*
  // that. Two independent rows would read 8,100 and double-count the pool.
  const rows = creditBreakdown(raccoonUsage({ aggregate: 7800, daily: 300 }));
  assert.deepEqual(rows.map((row) => row.label), ["每日签到积分", "一次性奖励积分"]);
  assert.equal(rows[0].limit, 300, "the daily grant's own face value");
  assert.equal(rows[1].limit, 7500, "the aggregate less the pool, not the aggregate again");
  assert.equal(rows[0].limit + rows[1].limit, 7800, "the two rows add up to the balance");
  // The pool lapses at midnight; the one-off rewards never do. That is why the
  // pool is what routing must spend first.
  assert.equal(rows[0].first, true, "the lapsing pool is the one being consumed");
  assert.equal(rows[0].kind, "daily");
  assert.match(rows[0].lapsesAt, /^2026-12-08/);
  assert.equal(rows[1].kind, "grant", "a one-off reward is not a lapsing pool");
  assert.equal(rows[1].lapsesAt, "", "no one-off reward expires");
  // The row is named for every one-off reward at once: the vendor merges the
  // onboarding, sign-up and invite grants into this single aggregate, so
  // naming only two of them read as if the third had gone missing.
  assert.doesNotMatch(rows[1].label, /注册|登录|邀请/, "no partial list of rewards");
});

test("a daily pool larger than its aggregate is two balances, not a nested one", () => {
  // A build that reports a pool bigger than the aggregate beside it is
  // reporting two separate balances; splitting would invent a negative
  // remainder, so the rows stay as they were.
  const rows = creditBreakdown({
    windows: [
      { name: "Daily pool", amount: 0, limit: 900, unit: "credits" },
      { name: "Credits", amount: 0, limit: 300, unit: "credits" }
    ]
  });
  assert.deepEqual(rows.map((row) => row.label), ["每日签到积分", "赠送积分"]);
  assert.ok(rows.every((row) => row.limit > 0), "no negative remainder");
});

test("the free-model card is gone from the page and the renderer", () => {
  const html = fs.readFileSync(path.join(ROOT, "desktop/index.html"), "utf8");
  const app = rendererSource();
  assert.doesNotMatch(html, /usage-free/, "no free-model card in the markup");
  assert.doesNotMatch(app, /renderFreeAllowance/, "no free-model renderer left");
});

test("a skill description carries no hover popup", () => {
  const app = rendererSource();
  const at = app.indexOf("skill.description");
  assert.ok(at > 0, "the description is still rendered");
  const around = app.slice(at - 200, at + 120);
  assert.doesNotMatch(around, /data-tip/, "the description has no tooltip");
});
