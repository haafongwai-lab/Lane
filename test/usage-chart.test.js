import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { credits, rmb } from "../desktop/format.js";
import { rendererSource } from "./renderer-source.js";

/**
 * The daily trend: one coloured line per account, counting that account's
 * requests on each day. Request counts are exact for every supplier, so no
 * credit meter or estimate is involved.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = rendererSource();
const CSS = fs.readFileSync(path.join(HERE, "..", "desktop", "styles.css"), "utf8");

const from = APP.indexOf("function niceCeil(");
const to = APP.indexOf("function renderUsageQuota(", from);
const body = APP.slice(from, to);
const esc = (v) => String(v ?? "");
const maskName = (value) => `mask:${value}`;
const state = { accountMasked: false };
const niceCeil = new Function(body + "\nreturn niceCeil;")();
const trendPath = new Function(body + "\nreturn trendPath;")();

function requestReport(accounts, dates) {
  const rows = accounts.map((account) => ({
    ...account,
    values: dates.map((date, index) => ({ date, requests: account.requests[index] || 0 })),
    total: account.requests.reduce((sum, value) => sum + (value || 0), 0)
  }));
  return { dates, accounts: rows, total: rows.reduce((sum, account) => sum + account.total, 0) };
}

function render(series, report) {
  const node = { innerHTML: "" };
  new Function("$", "credits", "rmb", "esc", "state", "maskName", body + "\nreturn renderUsageChart;")(
    () => node, credits, rmb, esc, state, maskName
  )(series, report);
  return node.innerHTML;
}

const dates = ["2026-11-01", "2026-11-02", "2026-11-03"];
const series = dates.map((date, index) => ({ date, requests: index + 1, credits: 0, totalTokens: 0 }));
const accounts = [
  { id: "wb", label: "WorkBuddy 账号", provider: "workbuddy", requests: [10, 20, 30] },
  { id: "ca", label: "CodeArts 账号", provider: "codearts", requests: [5, 0, 15] }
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

test("each account gets its own coloured line of request counts", () => {
  const html = render(series, requestReport(accounts, dates));
  const lines = [...html.matchAll(/class="trend-account-line" data-account="([^"]+)"[^>]*stroke="([^"]+)"/g)];
  assert.equal(lines.length, 2, "one line per account");
  assert.deepEqual(lines.map((match) => match[1]), ["wb", "ca"]);
  assert.notEqual(lines[0][2], lines[1][2], "the accounts use different colours");
  assert.match(html, /WorkBuddy 账号 60 次/);
  assert.match(html, /CodeArts 账号 20 次/);
  assert.match(html, /aria-label="各账号每日请求次数"/);
  assert.doesNotMatch(html, /trend-token-line|trend-token-axis|legend-token/, "no token series is drawn");
});

test("the chart counts requests, not credits", () => {
  const html = render(series, requestReport(accounts, dates));
  assert.doesNotMatch(html, /积分/, "no credit figure appears in the trend");
  assert.match(html, /当日合计 45 次请求/);
  assert.match(html, /2026-11-03 WorkBuddy 账号 单日请求最多 · 30 次/);
});

test("a zero-request day is a real zero, and the account keeps its line", () => {
  const html = render(series, requestReport(accounts, dates));
  // CodeArts asked nothing on 11-02: the line passes through 0 rather than
  // disappearing, because a missing request is itself a measurement.
  const dots = (html.match(/data-account="ca"/g) || []).length;
  assert.equal(dots, 3, "a line plus the two days that had requests");
  assert.match(html, /CodeArts 账号 20 次/);
});

test("a 15-day range thins its x labels instead of crowding them", () => {
  const manyDates = Array.from({ length: 15 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`);
  const manySeries = manyDates.map((date) => ({ date, requests: 1, credits: 0, totalTokens: 0 }));
  const html = render(manySeries, requestReport([{ id: "a", label: "A", provider: "codearts", requests: manyDates.map(() => 1) }], manyDates));
  const labels = (html.match(/class="trend-axis trend-x"/g) || []).length;
  assert.ok(labels >= 5 && labels <= 8, `expected 5-8 x labels, got ${labels}`);
});

test("a single day draws markers without inventing a line", () => {
  const oneDate = ["2026-11-07"];
  const oneSeries = [{ date: oneDate[0], requests: 3, credits: 0, totalTokens: 0 }];
  const html = render(oneSeries, requestReport([{ id: "a", label: "A", provider: "codearts", requests: [12] }], oneDate));
  assert.equal((html.match(/class="trend-account-dot"/g) || []).length, 1);
  assert.doesNotMatch(html, /class="trend-account-line"/);
});

test("no account in the pool says so instead of drawing an empty chart", () => {
  const html = render(series, { dates, accounts: [], total: 0 });
  assert.match(html, /还没有开启「供模型」的账号/);
});

test("account line styles keep the markers readable in both themes", () => {
  assert.match(CSS, /\.trend-account-line \{[^}]*fill: none/);
  assert.match(CSS, /\.trend-account-dot \{/);
  assert.match(CSS, /:root\[data-theme="dark"\] \.trend-account-dot/);
});

// ---- the per-model donut shares out requests, not credits -----------------

const pieFrom = APP.indexOf("const MODEL_COLORS =");
const pieTo = APP.indexOf("// A cache prefix that stops growing", pieFrom);
const pieBody = APP.slice(pieFrom, pieTo);
const modelSlices = new Function(pieBody + "\nreturn modelSlices;")();
const modelPieSvg = new Function("esc", pieBody + "\nreturn modelPieSvg;")((v) => String(v ?? ""));

function renderModels(models, totals) {
  const center = { num: { textContent: "" }, cap: { textContent: "" } };
  const handlers = {};
  const chart = {
    classList: { add() {}, remove() {} },
    querySelector: (selector) => (selector === ".pie-num" ? center.num : center.cap),
    querySelectorAll: () => [],
    addEventListener: (type, fn) => { handlers[type] = fn; }
  };
  const node = { innerHTML: "", querySelector: () => chart, querySelectorAll: () => [] };
  const render = new Function(
    "$", "esc", "credits", "rmb", "compact", "percent", "rateBadge", "matchMedia",
    pieBody + "\nreturn renderUsageModels;"
  )(
    () => node, (v) => String(v ?? ""), (v) => String(v ?? ""), (v) => String(v ?? ""),
    (v) => String(v ?? ""), (v) => `${(Number(v) * 100).toFixed(1)}%`,
    () => ({ tone: "", text: "" }), () => ({ matches: true })
  );
  render(models, totals);
  return { html: node.innerHTML, chart, center, handlers };
}

test("the donut slices by request count, including models the upstream never billed", () => {
  const models = [
    { model: "wb", requests: 3, credits: 12 },
    { model: "ca", requests: 20, credits: 0, unbilledRequests: 20 },
    { model: "tr", requests: 1, credits: 0 }
  ];
  const { slices, kept, rest } = modelSlices(models);
  assert.deepEqual(slices.map(({ name, requests, share }) => [name, requests, Number(share.toFixed(3))]), [
    ["ca", 20, 0.833],
    ["wb", 3, 0.125],
    ["tr", 1, 0.042]
  ]);
  assert.equal(kept.length, 3);
  assert.equal(rest.length, 0);
});

test("the tail folds by requests, so a credit-free model can lead the ring", () => {
  const models = Array.from({ length: 8 }, (_, i) => ({
    model: `m${i}`, requests: i === 7 ? 100 : 8 - i, credits: i === 7 ? 0 : i
  }));
  const { slices, kept, rest } = modelSlices(models);
  assert.equal(kept.length, 6);
  assert.equal(slices[6].name, "其他 2 个模型", "the grey slice holds the request tail");
  assert.equal(slices[0].name, "m7", "most requests leads even with no billed credits");
  assert.ok(Math.abs(slices.reduce((sum, slice) => sum + slice.share, 0) - 1) < 1e-9);
});

test("the donut centre and hover report request counts, never credits", () => {
  const { slices } = modelSlices([{ model: "wb", requests: 1200, credits: 5 }]);
  const totals = { requests: 1200, credits: 5 };
  const svg = modelPieSvg(slices, totals);
  assert.match(svg, /aria-label="按模型的请求次数占比"/);
  assert.match(svg, /<text class="pie-num"[^>]*>1,200<\/text>/);
  assert.match(svg, /<text class="pie-cap"[^>]*>次请求<\/text>/);
  assert.doesNotMatch(svg, /积分|¥/);

  const { html, center, handlers } = renderModels([{ model: "wb", requests: 1200, credits: 5 }], totals);
  assert.match(html, /aria-label="按模型的请求次数占比"/);
  const hover = () => handlers.mouseover({ target: { closest: () => ({ dataset: { i: "0" } }) } });
  const leave = () => handlers.mouseout({ target: { closest: () => ({ dataset: { i: "0" } }) } });
  hover();
  assert.equal(center.num.textContent, "1,200");
  assert.match(center.cap.textContent, /^wb · /);
  leave();
  assert.equal(center.num.textContent, "1,200");
  assert.equal(center.cap.textContent, "次请求");
});

test("the trend headline reports requests only, with no credit figure", () => {
  const from = APP.indexOf("function renderUsage()");
  const to = APP.indexOf("function renderUsageChart(", from);
  const headline = APP.slice(from, to);
  assert.match(headline, /\$\("#usage-summary"\)\.innerHTML = `<b>\$\{totals\.requests\}<\/b> 次请求`;/);
  assert.doesNotMatch(headline, /积分/);
});
