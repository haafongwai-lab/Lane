import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { credits, rmb } from "../desktop/format.js";
import { rendererSource } from "./renderer-source.js";

/**
 * The daily spend chart: a full-width smooth area instead of the old centred
 * bars that left most of the card blank. These drive the real renderer with
 * fixed series and pin the shape, the thinning of x labels, and the
 * single-day fallback.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = rendererSource();
const CSS = fs.readFileSync(path.join(HERE, "..", "desktop", "styles.css"), "utf8");

const from = APP.indexOf("function niceCeil(");
// The chart section runs up to the quota card's renderer. This used to stop
// at the removed free-model card's comment; the quota renderer is the next
// top-level function and is stable.
const to = APP.indexOf("function renderUsageQuota(", from);
const body = APP.slice(from, to);
const esc = (v) => String(v ?? "");
const compact = (number) => {
  const value = Number(number || 0);
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(value));
};
const make = (fnName) => new Function("$", "credits", "rmb", "compact", "esc", body + `\nreturn ${fnName};`)(
  null, credits, rmb, compact, esc
);
const niceCeil = new Function(body + "\nreturn niceCeil;")();
const trendPath = new Function(body + "\nreturn trendPath;")();

const day = (d, c, r, t = 0) => ({ date: `2026-11-${String(d).padStart(2, "0")}`, credits: c, requests: r, totalTokens: t });

function render(series) {
  const node = { innerHTML: "" };
  new Function("$", "credits", "rmb", "compact", "esc", body + "\nreturn renderUsageChart;")(
    () => node, credits, rmb, compact, esc
  )(series);
  return node.innerHTML;
}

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
  // Every segment's control points stay within the two endpoint values, so a
  // smooth curve can never invent a negative dip or a peak between days.
  const numbers = d.match(/-?\d+\.\d+/g).map(Number);
  assert.ok(numbers.every((value) => value >= 0 && value <= 100));
});

test("a week is drawn as one full-width area with a dot per spending day", () => {
  const series = [day(1, 128.4, 12), day(2, 86.2, 9), day(3, 0, 0), day(4, 242.8, 21), day(5, 164.5, 15), day(6, 58.3, 6), day(7, 301.6, 26)];
  const html = render(series);
  assert.match(html, /class="usage-trend"/);
  assert.match(html, /class="trend-line"/);
  assert.match(html, /class="trend-area"/);
  assert.equal((html.match(/class="usage-day"/g) || []).length, 7, "one hover column per day");
  assert.equal((html.match(/class="trend-dot"/g) || []).length, 6, "dots only on days that spent");
  assert.match(html, /class="trend-peak"[^>]*>301\.6</);
  assert.doesNotMatch(html, /usage-bars|usage-bar-track/, "the old bar markup is gone");
  // Every hover card has the full daily detail.
  assert.equal((html.match(/data-tip="/g) || []).length, 7);
  assert.match(html, /积分 301\.6/);
});

test("a 15-day range thins its x labels instead of crowding them", () => {
  const series = Array.from({ length: 15 }, (_, i) => day(i + 1, 10 + i, 1));
  const html = render(series);
  const labels = (html.match(/class="trend-axis trend-x"/g) || []).length;
  assert.ok(labels >= 5 && labels <= 8, `expected 5-8 x labels, got ${labels}`);
});

test("a single day becomes one centred column, not a broken line", () => {
  const html = render([day(7, 301.6, 26)]);
  assert.match(html, /class="trend-single"/);
  assert.doesNotMatch(html, /class="trend-line"/);
  assert.equal((html.match(/class="trend-dot"/g) || []).length, 1);
});

test("the chart styles own the width and animate without moving the layout", () => {
  assert.match(CSS, /\.usage-trend svg \{[^}]*width: 100%/);
  assert.match(CSS, /\.trend-line \{[^}]*stroke-dasharray: 1/);
  assert.match(CSS, /@keyframes trend-draw/);
  assert.match(CSS, /prefers-reduced-motion: reduce[\s\S]{0,160}trend-line/);
});

/**
 * Token consumption is a second series, not a relabelled credit line: the two
 * have different units and magnitudes, so it gets its own axis and scale. A
 * range with no per-request charge used to show only an empty card, which is
 * exactly the range where token traffic is the whole story.
 */
test("a token line is drawn alongside the credits, on its own axis", () => {
  const series = [day(1, 128.4, 12, 120000), day(2, 86.2, 9, 95000), day(3, 242.8, 21, 210000)];
  const html = render(series);
  assert.match(html, /class="trend-line"/, "the credit line is still there");
  assert.match(html, /class="trend-token-line"/, "the token line is drawn too");
  // Three right-hand labels (0, half, full), mirroring the credit axis.
  assert.equal((html.match(/class="trend-axis trend-token-axis"/g) || []).length, 3);
  // One hollow token marker per day that consumed tokens.
  assert.equal((html.match(/class="trend-token-dot"/g) || []).length, 3);
  // The legend names both series.
  assert.match(html, /legend-credit/);
  assert.match(html, /legend-token/);
});

test("the token line has no area fill and is dashed to read through the credit line", () => {
  const html = render([day(1, 128.4, 12, 120000), day(2, 86.2, 9, 95000)]);
  // Only the credit series fills an area; a second fill would hide it.
  assert.equal((html.match(/class="trend-area"/g) || []).length, 1);
  assert.match(CSS, /\.trend-token-line \{[^}]*stroke-dasharray: 6 4/);
  assert.match(CSS, /\.trend-token-line \{[^}]*stroke: #c47a1f/);
});

test("the daily hover detail names the day's token count", () => {
  const html = render([day(7, 301.6, 26, 260000)]);
  assert.match(html, /Token 260K/);
});

test("a range with tokens but no per-request charge still draws a chart", () => {
  // A cycle-billed upstream reports no credits at all. This used to fall
  // through to the empty card even though there was traffic to show.
  const html = render([day(1, 0, 12, 120000), day(2, 0, 9, 95000)]);
  assert.doesNotMatch(html, /class="empty"/);
  assert.match(html, /class="trend-token-line"/);
});

test("a range with nothing at all still says so instead of drawing", () => {
  const html = render([day(1, 0, 0, 0)]);
  assert.match(html, /class="empty"/);
});

test("a single day draws a token marker without inventing a line", () => {
  const html = render([day(7, 301.6, 26, 260000)]);
  assert.match(html, /class="trend-single"/);
  assert.match(html, /class="trend-token-dot"/);
  // A path needs two points; a lone day gets the marker, not a broken curve.
  assert.doesNotMatch(html, /class="trend-token-line"/);
});

test("a range with no token figures draws no token series or axis", () => {
  const html = render([day(1, 128.4, 12), day(2, 86.2, 9)]);
  assert.doesNotMatch(html, /trend-token-line|trend-token-axis|legend-token/);
});
