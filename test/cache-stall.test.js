import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rendererSource } from "./renderer-source.js";

/**
 * A stalled cache prefix is the shape behind a hit rate that slides steadily
 * down a long conversation: `cached_tokens` is pinned while `input_tokens`
 * grows, so `cached / input` falls even though the cache did not get worse.
 * Lane must flag that pattern on the affected rows — not rewrite the figure.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const APP = rendererSource();
const CSS = fs.readFileSync(path.join(ROOT, "desktop", "styles.css"), "utf8");

function lift(name) {
  const from = APP.indexOf(`export function ${name}(`);
  assert.ok(from >= 0, `${name} is exported by the renderer`);
  const end = APP.indexOf("\n}", from);
  assert.ok(end > from, `${name} has a closing brace`);
  const source = APP.slice(from, end + 2).replace(/^export\s+/, "");
  return new Function("CACHE_STALL_MIN_RUN", source + `\nreturn ${name};`)(5);
}

const cacheStallFlags = lift("cacheStallFlags");

// Newest first. The 06:41 conversation froze cached at 106944 while the input
// climbed; a handful of these rows is enough to reach the 5-row threshold.
function run(count, { cached = 106944, startInput = 120000, step = 2000, accountId = "a", model = "m" } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `r${i}`,
    accountId,
    model,
    cachedTokens: cached,
    inputTokens: startInput - i * step,
    cacheUnknown: false
  }));
}

test("a frozen cached count against a growing prompt is flagged", () => {
  const rows = run(6);
  const flags = cacheStallFlags(rows);
  assert.equal(flags.size, 6, "every row in the run is flagged");
  for (const row of rows) assert.ok(flags.has(row.id));
});

test("a short run is not a stall — a couple of equal counts is noise", () => {
  assert.equal(cacheStallFlags(run(4)).size, 0, "below the threshold stays clean");
  assert.equal(cacheStallFlags(run(5)).size, 5, "five rows is the threshold");
});

test("a healthy growing cache is not flagged even as the prompt grows", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    id: `h${i}`, accountId: "a", model: "m",
    cachedTokens: 80000 + (7 - i) * 1000, // newest cached the most
    inputTokens: 120000 + (7 - i) * 2000,
    cacheUnknown: false
  }));
  assert.equal(cacheStallFlags(rows).size, 0);
});

test("a shrinking prompt breaks the run", () => {
  const rows = run(10);
  // Break the walk at index 6 (an older row whose input jumps up), leaving
  // rows 0..5 — six of them — as a qualifying newest run. Rows past the
  // break form too short a tail to be flagged.
  rows[6].inputTokens = rows[5].inputTokens + 5000;
  const flags = cacheStallFlags(rows);
  assert.equal(flags.has("r0"), true, "the newest run still qualifies");
  assert.equal(flags.has("r7"), false, "rows past the break are not flagged");
});

test("unknown-cache, zero and malformed rows never form a run", () => {
  const base = run(6, { cached: 0 });
  assert.equal(cacheStallFlags(base).size, 0, "a zero cached count is not evidence");
  assert.equal(cacheStallFlags(run(6).map((r) => ({ ...r, cacheUnknown: true }))).size, 0);
  assert.equal(cacheStallFlags(run(6).map((r) => ({ ...r, cachedTokens: r.inputTokens + 1 }))).size, 0,
    "a cached count above the input is bad data, not a stall");
  assert.equal(cacheStallFlags(run(6).map((r) => ({ ...r, inputTokens: NaN }))).size, 0);
});

test("the two accounts' interleaved rows cannot fake a run", () => {
  const rows = [];
  for (let i = 0; i < 6; i += 1) {
    rows.push({ id: `a${i}`, accountId: "A", model: "m", cachedTokens: 1000, inputTokens: 5000 - i * 100, cacheUnknown: false });
    rows.push({ id: `b${i}`, accountId: "B", model: "m", cachedTokens: 1000, inputTokens: 9000 - i * 100, cacheUnknown: false });
  }
  // Each account actually has a 6-row run of its own, so both are flagged —
  // the point is that they are grouped, giving two runs rather than one long
  // alternating run. Break B's input growth and only A stays flagged.
  const broken = rows.map((r) => r.id.startsWith("b") && r.id === "b3" ? { ...r, inputTokens: 99999 } : r);
  const flags = cacheStallFlags(broken);
  assert.ok(flags.has("a0"));
  assert.equal([...flags].some((id) => id.startsWith("b")), false, "B's run is broken, not inherited from A");
});

test("the recent cache cell carries a red warning flag and no hover tip", () => {
  const from = APP.indexOf("export function renderUsageRecent()");
  assert.ok(from >= 0, "the renderer exists");
  const body = APP.slice(from);
  // The gateway judges this over the journal, grouped by conversation; the
  // renderer asks for that answer and only falls back to its own twelve rows
  // when a gateway too old to send one is on the other end.
  assert.match(body, /stalledRowIds\(rows\)/, "the renderer asks for the stalled rows");
  assert.match(body, /class="cache-stall-flag"/, "the flag is rendered on the cache cell");
  assert.match(body, /cacheStalled \? .*cache-stall-flag.*⚠ 停滞/, "the flag is an explicit warning, not the old ⏸ glyph");
  // The cache cell is a figure, not a control: it draws no tooltip, so the
  // percentage and the rows around it are never covered by an explanation.
  const cell = body.slice(body.indexOf('<span class="recent-cache"'), body.indexOf('</span>', body.indexOf('<span class="recent-cache"')));
  assert.doesNotMatch(cell, /data-tip/, "the cache cell carries no hover tip");
  assert.doesNotMatch(body, /cacheTip/, "no tip text is built for the stall flag");
  assert.doesNotMatch(body, /stallRunOf/, "the run length is no longer read just to explain a tip");
  const flagStyle = CSS.slice(CSS.indexOf(".cache-stall-flag {"));
  assert.match(flagStyle, /color:\s*var\(--red\)/, "the warning is drawn in red");
  assert.match(flagStyle, /background:\s*var\(--red-bg\)/, "the warning rides a red chip so it reads as an alert");
  assert.doesNotMatch(flagStyle.slice(0, flagStyle.indexOf("}")), /cursor:\s*help/, "the flag does not advertise a tooltip");
});

test("the renderer prefers the gateway's judgement and falls back to its own rows", () => {
  const lift = (name) => {
    // `reportedStalls` is a private helper, `stalledRowIds` is exported; both
    // are lifted by name so the test does not depend on which is which.
    const exported = APP.indexOf(`export function ${name}(`);
    const from = exported >= 0 ? exported : APP.indexOf(`function ${name}(`);
    assert.ok(from >= 0, `${name} is defined by the renderer`);
    const end = APP.indexOf("\n}", from);
    return APP.slice(from, end + 2).replace(/^export\s+/, "");
  };
  // The two functions the preference is built from, evaluated together so the
  // helper sees the module's own `state` and the local judgement.
  const source = `${lift("reportedStalls")}\n${lift("stalledRowIds")}`;
  const build = (snapshot) => new Function(
    "state", "cacheStallFlags", `${source}\nreturn stalledRowIds;`
  )(snapshot, () => new Set(["local"]));

  // A gateway that reported runs: its answer wins, even for a row the local
  // twelve-row judgement would have missed.
  assert.deepEqual([...build({ snapshot: { stalled: [{ id: "srv" }] } })([])], ["srv"]);
  // A gateway too old to send the field: the local judgement answers instead.
  assert.deepEqual([...build({ snapshot: {} })([])], ["local"]);
  // No snapshot at all must not throw.
  assert.deepEqual([...build({})([])], ["local"]);
});

test("the flag marks the row and explains nothing on hover", () => {
  const from = APP.indexOf("export function renderUsageRecent()");
  const body = APP.slice(from);
  // The diagnosis used to be a six-line hover paragraph on the cache cell:
  // it covered the very percentages it described. The flag is a marker now,
  // and the recovery guidance lives in the README where it belongs.
  assert.doesNotMatch(body, /开一个新对话/, "no recovery paragraph is built into the row");
  assert.doesNotMatch(body, /压缩上下文/, "the compaction advice is not a tooltip");
  assert.match(body, /aria-label="缓存前缀停滞"/, "the flag still names itself for assistive tech");
});
