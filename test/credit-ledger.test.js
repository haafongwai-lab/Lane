import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { recordConsumption, consumptionSeries, requestSeries } from "../src/credit-ledger.js";

/** Actual credit consumption from the account's own meter, not token estimates. */

async function tempEnv(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-ledger-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { LANE_DATA_DIR: dir };
}

function usage(used, name = "Total credits") {
  return {
    plan: "体验版",
    windows: [{ name, amount: used, limit: 5000, unit: "credits" }]
  };
}

function localDay(at = Date.now()) {
  const date = new Date(at);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

test("a first reading is only a baseline; later readings add actual deltas", async (t) => {
  const env = await tempEnv(t);
  const at = Date.parse("2026-11-21T10:00:00+08:00");
  const first = await recordConsumption({ env, accountId: "ca", usage: usage(100), at });
  assert.equal(first.consumed, 0, "a first reading cannot claim earlier spend");
  const second = await recordConsumption({ env, accountId: "ca", usage: usage(130), at: at + 1000 });
  assert.equal(second.consumed, 30);
  const third = await recordConsumption({ env, accountId: "ca", usage: usage(150), at: at + 2000 });
  assert.equal(third.consumed, 50);

  // An unchanged poll is not another charge.
  const unchanged = await recordConsumption({ env, accountId: "ca", usage: usage(150), at: at + 3000 });
  assert.equal(unchanged.consumed, 50);
});

test("days older than the journal's window are dropped from the ledger", async (t) => {
  // The ledger used to grow one entry per account per day for the life of the
  // install; every read parses the whole file and the chart never asks past
  // 120 days.
  const env = await tempEnv(t);
  const old = Date.parse("2026-01-01T10:00:00+08:00");
  const recent = Date.parse("2026-11-21T10:00:00+08:00");
  await recordConsumption({ env, accountId: "ca", usage: usage(100), at: old });
  await recordConsumption({ env, accountId: "ca", usage: usage(150), at: recent });
  const stored = JSON.parse(await fs.readFile(path.join(env.LANE_DATA_DIR, "credit-consumption.json"), "utf8"));
  const days = Object.keys(stored.accounts.ca.days);
  assert.ok(!days.some((day) => day < "2026-07-24"), `the old day is gone, kept: ${days.join(", ")}`);
  assert.ok(days.includes("2026-11-21"), "the current day is kept");
});

test("a lower reading is a window reset, never a negative delta", async (t) => {
  const env = await tempEnv(t);
  const at = Date.parse("2026-11-21T10:00:00+08:00");
  await recordConsumption({ env, accountId: "ca", usage: usage(100), at });
  await recordConsumption({ env, accountId: "ca", usage: usage(150), at: at + 1000 });
  const reset = await recordConsumption({ env, accountId: "ca", usage: usage(20), at: at + 2000 });
  assert.equal(reset.consumed, 70, "50 before the reset + 20 after it");
});

test("a new local day starts a fresh baseline without claiming overnight spend", async (t) => {
  const env = await tempEnv(t);
  await recordConsumption({ env, accountId: "ca", usage: usage(100), at: Date.parse("2026-11-21T23:59:00+08:00") });
  const tomorrow = await recordConsumption({ env, accountId: "ca", usage: usage(180), at: Date.parse("2026-11-22T00:01:00+08:00") });
  assert.equal(tomorrow.consumed, 0, "the 80 spent before the first reading of the day is unknown");
  const later = await recordConsumption({ env, accountId: "ca", usage: usage(190), at: Date.parse("2026-11-22T00:02:00+08:00") });
  assert.equal(later.consumed, 10);
});

test("a day's figure is its own spend, not the cumulative total", async (t) => {
  const env = await tempEnv(t);
  const yesterday = Date.parse("2026-11-21T20:00:00+08:00");
  const today = Date.parse("2026-11-22T12:00:00+08:00");
  // Yesterday closed at 100 used; today's meter climbs to 140.
  await recordConsumption({ env, accountId: "ca", usage: usage(100), at: yesterday });
  await recordConsumption({ env, accountId: "ca", usage: usage(140), at: today });

  const report = await consumptionSeries({
    env,
    dates: ["2026-11-21", "2026-11-22"],
    rows: [],
    accounts: [{ id: "ca", label: "CodeArts", provider: "codearts" }]
  });
  const [yesterdayRow, todayRow] = report.accounts[0].values;
  assert.equal(yesterdayRow.credits, null, "the first day has no earlier total to subtract");
  assert.equal(todayRow.credits, 40, "today spent the difference, not the 140 total");
  assert.equal(report.accounts[0].total, 40);
});

test("a ledgered day without an earlier total falls back to exact per-request billing", async (t) => {
  const env = await tempEnv(t);
  const at = Date.parse("2026-11-22T12:00:00+08:00");
  // The ledger only ever saw today, so there is no baseline to subtract; the
  // upstream billed these requests itself, which is exact.
  await recordConsumption({ env, accountId: "wb", usage: usage(4802), at });
  const report = await consumptionSeries({
    env,
    dates: ["2026-11-22"],
    rows: [
      { accountId: "wb", startedAt: at, credits: 12.5, creditsSource: "upstream" },
      { accountId: "wb", startedAt: at + 1000, credits: 7.5, creditsSource: "upstream" }
    ],
    accounts: [{ id: "wb", label: "WorkBuddy", provider: "workbuddy" }]
  });
  assert.equal(report.accounts[0].values[0].credits, 20, "the billed sum, not the 4802 total");
  assert.equal(report.accounts[0].total, 20);
});

test("a window reset counts what was spent after it, never a negative day", async (t) => {
  const env = await tempEnv(t);
  const yesterday = Date.parse("2026-11-21T20:00:00+08:00");
  const today = Date.parse("2026-11-22T12:00:00+08:00");
  await recordConsumption({ env, accountId: "ca", usage: usage(4700), at: yesterday });
  await recordConsumption({ env, accountId: "ca", usage: usage(120), at: today });

  const report = await consumptionSeries({
    env,
    dates: ["2026-11-21", "2026-11-22"],
    rows: [],
    accounts: [{ id: "ca", label: "CodeArts", provider: "codearts" }]
  });
  assert.equal(report.accounts[0].values[1].credits, 120, "the new window's own spend");
});

test("the daily series includes every provider and never double-counts a ledger day", async (t) => {
  const env = await tempEnv(t);
  const at = Date.now();
  const date = localDay(at);
  await recordConsumption({ env, accountId: "ca", usage: usage(100), at });
  await recordConsumption({ env, accountId: "ca", usage: usage(140), at: at + 1000 });
  await recordConsumption({ env, accountId: "tr", usage: usage(10), at });
  await recordConsumption({ env, accountId: "tr", usage: usage(25), at: at + 1000 });

  const rows = [
    // This real WorkBuddy charge predates the ledger and remains in the report.
    { accountId: "wb", startedAt: at, credits: 7.5, creditsSource: "upstream" },
    // CodeArts also has a real row, but the ledger day already covers it: it
    // must not be added a second time.
    { accountId: "ca", startedAt: at, credits: 40, creditsSource: "upstream" }
  ];
  const report = await consumptionSeries({
    env,
    dates: [date],
    rows,
    accounts: [
      { id: "wb", label: "WorkBuddy", provider: "workbuddy" },
      { id: "ca", label: "CodeArts", provider: "codearts" },
      { id: "tr", label: "Trae", provider: "trae" }
    ]
  });
  const byId = new Map(report.accounts.map((account) => [account.id, account]));
  assert.equal(byId.get("wb").values[0].credits, 7.5, "journal billing still covers an unledgered day");
  // The first ledgered day has no previous total, so the observed in-day
  // increase is the day's spend; it is not the 140 cumulative figure.
  assert.equal(byId.get("ca").values[0].credits, 40);
  assert.equal(byId.get("tr").values[0].credits, 15);
  assert.equal(report.total, 62.5);
});

test("every supplied account appears, and an unrecorded day is unknown rather than zero", async (t) => {
  const env = await tempEnv(t);
  const date = localDay();
  const report = await consumptionSeries({
    env,
    dates: [date],
    rows: [],
    accounts: [
      { id: "empty", label: "Empty", provider: "codearts" },
      { id: "also-empty", label: "Also empty", provider: "trae" }
    ]
  });
  assert.equal(report.accounts.length, 2, "both supplied accounts get a line");
  for (const account of report.accounts) {
    assert.equal(account.total, 0);
    assert.equal(account.values[0].credits, null, "no reading is not zero consumption");
    assert.equal(account.values[0].known, false);
  }
});

test("an account no longer in the pool does not add a historical line", async (t) => {
  const env = await tempEnv(t);
  const at = Date.now();
  await recordConsumption({ env, accountId: "old-codearts", usage: usage(400), at });
  const report = await consumptionSeries({
    env,
    dates: [localDay(at)],
    rows: [],
    accounts: [{ id: "current", label: "Current", provider: "workbuddy" }]
  });
  assert.deepEqual(report.accounts.map((account) => account.id), ["current"]);
  assert.equal(report.total, 0, "the old account's 400 is not attributed to the current pool");
});

test("the request series counts each account's requests per day", () => {
  const report = requestSeries({
    dates: ["2026-11-21", "2026-11-22"],
    accountDays: [
      { id: "wb", total: 5, days: { "2026-11-21": 3, "2026-11-22": 2 } },
      { id: "ca", total: 4, days: { "2026-11-22": 4 } }
    ],
    accounts: [
      { id: "wb", label: "WorkBuddy", provider: "workbuddy" },
      { id: "ca", label: "CodeArts", provider: "codearts" }
    ]
  });
  const byId = new Map(report.accounts.map((account) => [account.id, account]));
  assert.deepEqual(byId.get("wb").values.map((item) => item.requests), [3, 2]);
  assert.deepEqual(byId.get("ca").values.map((item) => item.requests), [0, 4],
    "a day with no request is a real zero");
  assert.equal(byId.get("wb").total, 5);
  assert.equal(report.total, 9);
});

test("every account in the pool gets a series even with no requests at all", () => {
  const report = requestSeries({
    dates: ["2026-11-22"],
    accountDays: [],
    accounts: [
      { id: "a", label: "A", provider: "trae" },
      { id: "b", label: "B", provider: "qoder" }
    ]
  });
  assert.equal(report.accounts.length, 2);
  for (const account of report.accounts) {
    assert.equal(account.total, 0);
    assert.deepEqual(account.values, [{ date: "2026-11-22", requests: 0 }]);
  }
});

test("an account that left the pool adds no historical line", () => {
  const report = requestSeries({
    dates: ["2026-11-22"],
    accountDays: [{ id: "gone", total: 99, days: { "2026-11-22": 99 } }],
    accounts: [{ id: "now", label: "Now", provider: "workbuddy" }]
  });
  assert.deepEqual(report.accounts.map((account) => account.id), ["now"]);
  assert.equal(report.total, 0);
});

test("an invalid or uncosted usage response records nothing", async (t) => {
  const env = await tempEnv(t);
  assert.equal(await recordConsumption({ env, accountId: "ca", usage: { error: "offline" } }), null);
  assert.equal(await recordConsumption({ env, accountId: "ca", usage: { windows: [] } }), null);
  assert.equal(await recordConsumption({ env, accountId: "", usage: usage(10) }), null);
  assert.equal(await recordConsumption({
    env,
    accountId: "trae-global",
    usage: { windows: [{ name: "Dollar Usage", amount: 12, limit: 100, unit: "usd" }] }
  }), null, "a dollar window is not counted as credits");
});
