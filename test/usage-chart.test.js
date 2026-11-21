import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { credits, rmb } from "../desktop/format.js";
import { rendererSource } from "./renderer-source.js";

/**
 * The daily consumption chart: one coloured line per account, using the
 * account's own real credit meter. Token counts and estimated credits are not
 * part of this chart.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = rendererSource();
const CSS = fs.readFileSync(path.join(HERE, "..", "desktop", "styles.css"), "utf8");

const from = APP.indexOf("function niceCeil(");
const to = APP.indexOf("function renderUsageQuota(", from);
const body = APP.slice(from, to);
const esc = (v) => String(v ?? "");
const compact = (number) => String(Math.round(Number(number) || 0));
const maskName = (value) => `mask:${value}`;
const state = { accountMasked: false };
const niceCeil = new Function(body + "\nreturn niceCeil;")();
const trendPath = new Function(body + "\nreturn trendPath;")();

function consumption(accounts, dates) {
  const rows = accounts.map((account) => ({
    ...account,
    values: dates.map((date, index) => ({ date, credits: account.values[index] || 0 })),
    total: account.values.reduce((sum, value) => sum + (value || 0), 0)
  }));
  return { dates, accounts: rows, total: rows.reduce((sum, account) => sum + account.total, 0) };
}

function render(series, report) {
  const node = { innerHTML: "" };
  new Function("$", "credits", "rmb", "compact", "esc", "state", "maskName", body + "\nreturn renderUsageChart;")(
    () => node, credits, rmb, compact, esc, state, maskName
  )(series, report);
  return node.innerHTML;
}

const dates = ["2026-11-01", "2026-11-02", "2026-11-03"];
const series = dates.map((date, index) => ({ date, requests: index + 1, credits: 0, totalTokens: 1000 }));
const accounts = [
  { id: "wb", label: "WorkBuddy 账号", provider: "workbuddy", values: [10, 20, 30] },
  { id: "ca", label: "CodeArts 账号", provider: "codearts", values: [5, 0, 15] }
];

test("the scale rounds up to a tight, readable ceiling", () => {
  assert.equal(niceCeil(337.8), 400);
  assert.equal(niceCeil(120), 150);
  assert.equal(niceCeil(0), 1);
  assert.equal(niceCeil(-5), 1);
});

test("the curve touches every point without overshooting it", () => {
  const points = [{ x: 0, y: 100 }, { x: 10, y: 40 }, { x: 20, y: 80 }, { x: 30, y: 10 }];
  const d = trendPath(points);
  assert.match(d, /^M0\.00,100\.00/);
  assert.equal((d.match(/ C/g) || []).length, 3, "one cubic per segment");
  const numbers = d.match(/-?\d+\.\d+/g).map(Number);
  assert.ok(numbers.every((value) => value >= 0 && value <= 100));
});

test("each account gets its own coloured actual-credit line", () => {
  const html = render(series, consumption(accounts, dates));
  const lines = [...html.matchAll(/class="trend-account-line" data-account="([^"]+)"[^>]*stroke="([^"]+)"/g)];
  assert.equal(lines.length, 2, "one line per account");
  assert.deepEqual(lines.map((match) => match[1]), ["wb", "ca"]);
  assert.notEqual(lines[0][2], lines[1][2], "the accounts use different colours");
  assert.match(html, /WorkBuddy 账号 60/);
  assert.match(html, /CodeArts 账号 20/);
  assert.doesNotMatch(html, /trend-token-line|trend-token-axis|legend-token/, "no token series remains");
  assert.doesNotMatch(html, /含估算|估算积分/, "no estimated credits are drawn");
});

test("the daily hover lists every account's actual consumption and the total", () => {
  const html = render(series, consumption(accounts, dates));
  assert.match(html, /当日合计 45 积分/);
  assert.match(html, /WorkBuddy 账号 30/);
  assert.match(html, /CodeArts 账号 15/);
  assert.match(html, /2026-11-03 WorkBuddy 账号 单日消耗最高 · 30 积分/);
});

test("a supplied account with no recorded day stays in the legend without a fake zero line", () => {
  const html = render(series, {
    dates,
    total: 0,
    accounts: [{
      id: "empty",
      label: "Empty",
      provider: "codearts",
      total: 0,
      values: dates.map((date) => ({ date, credits: null, known: false }))
    }]
  });
  assert.match(html, /Empty 0/, "the supplied account is still listed");
  assert.doesNotMatch(html, /data-account="empty"/, "an unknown day is not drawn as a zero point");
  assert.match(html, /当日无实际扣减记录/);
});

test("a 15-day range thins its x labels instead of crowding them", () => {
  const manyDates = Array.from({ length: 15 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`);
  const manySeries = manyDates.map((date) => ({ date, requests: 1, credits: 0, totalTokens: 0 }));
  const html = render(manySeries, consumption([{ id: "a", label: "A", provider: "codearts", values: manyDates.map(() => 1) }], manyDates));
  const labels = (html.match(/class="trend-axis trend-x"/g) || []).length;
  assert.ok(labels >= 5 && labels <= 8, `expected 5-8 x labels, got ${labels}`);
});

test("a single day draws markers without inventing a line", () => {
  const oneDate = ["2026-11-07"];
  const oneSeries = [{ date: oneDate[0], requests: 3, credits: 0, totalTokens: 500 }];
  const html = render(oneSeries, consumption([{ id: "a", label: "A", provider: "codearts", values: [12] }], oneDate));
  assert.equal((html.match(/class="trend-account-dot"/g) || []).length, 1);
  assert.doesNotMatch(html, /class="trend-account-line"/);
});

test("an empty account series says there is no recorded consumption", () => {
  const html = render(series, { dates, accounts: [], total: 0 });
  assert.match(html, /还没有账号积分消耗记录/);
});

test("account line styles keep the markers readable in both themes", () => {
  assert.match(CSS, /\.trend-account-line \{[^}]*fill: none/);
  assert.match(CSS, /\.trend-account-dot \{/);
  assert.match(CSS, /:root\[data-theme="dark"\] \.trend-account-dot/);
});
