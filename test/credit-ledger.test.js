import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { recordConsumption, consumptionSeries } from "../src/credit-ledger.js";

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
  assert.equal(byId.get("wb").values[0].credits, 7.5);
  assert.equal(byId.get("ca").values[0].credits, 140, "the same used figure as the quota card");
  assert.equal(byId.get("ca").values[0].delta, 40, "the increase since the first read is kept separately");
  assert.equal(byId.get("tr").values[0].credits, 25);
  assert.equal(report.total, 172.5);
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
