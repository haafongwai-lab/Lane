import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stallAlarms } from "../src/cache-stall.js";
import { rendererSource } from "./renderer-source.js";

/**
 * The cache-stall alarm is the escalation of the per-row 鈿?marker: a
 * conversation that is still stalled raises a visible alarm, one that
 * recovered goes quiet. The judgement must only count a run that reaches the
 * conversation's newest request, or every historical stall would alarm forever.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const APP = rendererSource();
const HTML = fs.readFileSync(path.join(ROOT, "desktop", "index.html"), "utf8");
const CSS = fs.readFileSync(path.join(ROOT, "desktop", "styles.css"), "utf8");

// Newest first, as the journal keeps them. `NOW` is the clock the alarm is
// judged against, so a fixture is "live" unless a test says otherwise.
const NOW = 1_800_000_000_000;

function run(count, {
  cached = 106944,
  startInput = 120000,
  step = 2000,
  conversation = "c1",
  accountId = "a",
  model = "m",
  cacheCreationTokens = 0,
  status = "complete",
  startedAt = NOW
} = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `${conversation}-${i}`,
    conversation,
    accountId,
    model,
    cachedTokens: cached,
    inputTokens: startInput - i * step,
    cacheCreationTokens,
    cacheUnknown: false,
    status,
    startedAt: startedAt - i
  }));
}

// Every judgement in this file is made against NOW rather than the wall clock,
// so a fixture's age is part of the fixture.
const alarmsAt = (rows, options = {}) => stallAlarms(rows, { now: NOW, ...options });

test("one alarm per conversation, the longest run first", () => {
  const long = run(7, { conversation: "long", model: "model-long" });
  const short = run(5, { conversation: "short", model: "model-short", cached: 50000, startInput: 80000 });
  const rows = [];
  for (let i = 0; i < 7; i += 1) {
    rows.push(long[i]);
    if (short[i]) rows.push(short[i]);
  }
  const alarms = alarmsAt(rows);
  assert.equal(alarms.length, 2, "one entry per stalled conversation");
  assert.deepEqual(alarms.map((alarm) => alarm.model), ["model-long", "model-short"]);
  assert.equal(alarms[0].length, 7);
  assert.equal(alarms[1].length, 5);
  assert.match(alarms[0].key, /^c:/, "every alarm carries the shared dedupe key");
});

test("a recovered conversation is history, not an alarm", () => {
  const live = run(6, { conversation: "live", model: "live-model" });
  const recovered = run(6, { conversation: "recovered", model: "recovered-model" });
  // This newest request grew the cached count, so the old run below it is
  // history: the row marker may explain it, the alarm must not.
  recovered.unshift({
    id: "recovered-new", conversation: "recovered", accountId: "a", model: "recovered-model",
    cachedTokens: 120000, inputTokens: 130000, cacheCreationTokens: 0, cacheUnknown: false,
    status: "complete", startedAt: NOW + 100
  });
  const alarms = alarmsAt([...live, ...recovered]);
  assert.deepEqual(alarms.map((alarm) => alarm.model), ["live-model"]);
});

test("a run below the threshold does not alarm", () => {
  assert.deepEqual(alarmsAt(run(4)), []);
  assert.equal(alarmsAt(run(5)).length, 1);
});

test("the newest request's cache writes and running state describe the alarm", () => {
  const writing = run(5, { conversation: "writing", cacheCreationTokens: 1200 });
  assert.equal(alarmsAt(writing)[0].writing, true);
  assert.equal(alarmsAt(writing)[0].running, false);

  const quiet = run(5, { conversation: "quiet" });
  assert.equal(alarmsAt(quiet)[0].writing, false);

  const pending = run(5, { conversation: "pending" });
  pending[0].status = "running";
  assert.equal(alarmsAt(pending)[0].running, true);
});

test("a request in flight does not clear an established alarm", () => {
  const rows = run(5, { conversation: "c", model: "m" });
  rows.unshift({
    id: "pending", conversation: "c", accountId: "a", model: "m",
    cachedTokens: 0, inputTokens: 0, cacheCreationTokens: 0, cacheUnknown: false,
    status: "running", startedAt: NOW + 100
  });
  const pending = alarmsAt(rows);
  assert.equal(pending.length, 1, "no usage yet is not evidence of recovery");
  assert.equal(pending[0].running, true);
  assert.equal(pending[0].length, 5, "the pending request is not counted as stalled");

  // Once it completes with a grown cache, it is the recovery.
  rows[0] = { ...rows[0], status: "complete", cachedTokens: 120000, inputTokens: 130000 };
  assert.deepEqual(alarmsAt(rows), []);
});

test("rows without a conversation still alarm by account and model", () => {
  const rows = run(5, { conversation: "" });
  const alarms = alarmsAt(rows);
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].accountId, "a");
  assert.equal(alarms[0].model, "m");
});

test("a conversation that simply stopped stops alarming", () => {
  // The bug this bound fixes: the recovery test alone could never clear this.
  // The conversation's newest request stays inside the run forever, so an
  // abandoned chat kept the sidebar's red count up with no way to clear it.
  const minute = 60_000;
  const stale = run(5, { conversation: "abandoned", startedAt: NOW - 3 * 60 * minute });
  assert.deepEqual(alarmsAt(stale), [], "an abandoned stall is history");

  // Still inside the window: the user could plausibly be looking at it.
  const fresh = run(5, { conversation: "fresh", startedAt: NOW - 5 * minute });
  assert.equal(alarmsAt(fresh).length, 1);

  // The boundary is the newest request's age, not the oldest row's.
  assert.equal(alarmsAt(fresh, { maxAgeMs: 10 * minute }).length, 1);
  assert.deepEqual(alarmsAt(fresh, { maxAgeMs: minute }), []);
});

test("a request still in flight is never aged out", () => {
  // A long-running generation has an old start stamp but is the one case where
  // the conversation is demonstrably live, so the alarm must survive it.
  const rows = run(5, { conversation: "busy", startedAt: NOW - 6 * 60 * 60_000 });
  rows[0] = { ...rows[0], status: "running" };
  const alarms = alarmsAt(rows);
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].running, true);
});

test("a row with no usable timestamp is kept, not aged away", () => {
  // A wrong drop hides a stall that is real; a row that cannot be dated is
  // therefore judged on its evidence alone.
  const rows = run(5, { conversation: "undated" }).map((row) => ({ ...row, startedAt: 0 }));
  assert.equal(alarmsAt(rows).length, 1);
});

// ---- renderer --------------------------------------------------------------

function liftSource(name) {
  let from = APP.indexOf(`export function ${name}(`);
  if (from < 0) from = APP.indexOf(`function ${name}(`);
  assert.ok(from >= 0, `${name} is defined by the renderer`);
  const end = APP.indexOf("\n}", from);
  assert.ok(end > from, `${name} has a closing brace`);
  return APP.slice(from, end + 2).replace(/^export\s+/, "");
}

test("the renderer de-duplicates alarms and drops too-short runs", () => {
  const source = `${liftSource("stallAlarmKey")}\n${liftSource("normalizeStallAlarms")}`;
  const normalize = new Function("MIN_ALARM_RUN", `${source}\nreturn normalizeStallAlarms;`)(5);
  const alarms = normalize([
    { conversation: "a", model: "one", length: 6, startedAt: 2 },
    { conversation: "a", model: "one", length: 8, startedAt: 1 },
    { conversation: "b", model: "two", length: 4, startedAt: 3 },
    { accountId: "acct", model: "fallback", length: 7, startedAt: 0 }
  ]);
  assert.deepEqual(alarms.map((alarm) => alarm.model), ["one", "fallback"]);
  assert.equal(alarms[0].length, 8, "the longer duplicate wins");
});

test("an older gateway's per-row runs still raise a count, a new empty answer wins", () => {
  const source = `${liftSource("stallAlarmKey")}\n${liftSource("normalizeStallAlarms")}\n${liftSource("currentStallAlarms")}`;
  const build = (snapshot) => new Function(
    "MIN_ALARM_RUN", "state", `${source}\nreturn currentStallAlarms;`
  )(5, { snapshot });

  const rows = run(5, { conversation: "old", model: "old-model" })
    .map((row) => ({ ...row, length: 5 }));
  assert.deepEqual(build({ stalled: rows })().map((alarm) => alarm.model), ["old-model"],
    "the old per-row field still carries enough to badge");
  assert.deepEqual(build({ stallAlarms: [], stalled: rows })(), [],
    "a gateway that knows there are no active runs is believed");
});

test("the only in-app cue is the red count badge", () => {
  const source = `${liftSource("renderStallAlarm")}`;
  const node = () => ({ hidden: false, textContent: "", dataset: {} });
  const badge = node();
  const state = {
    snapshot: {
      stallAlarms: [
        { conversation: "a", model: "one", length: 7, startedAt: 2 },
        { conversation: "b", model: "two", length: 5, startedAt: 1 }
      ]
    }
  };
  const render = () => new Function(
    "state", "$", "currentStallAlarms", `${source}\nreturn renderStallAlarm;`
  )(state, (selector) => (selector === "#activity-alarm" ? badge : null), () => state.snapshot.stallAlarms)();
  render();
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, "2");
  assert.equal(badge.dataset.tip, undefined, "the count carries no hover tip");

  state.snapshot.stallAlarms = [];
  render();
  assert.equal(badge.hidden, true);
  assert.equal(badge.textContent, "");
  assert.equal(badge.dataset.tip, undefined);
});

test("the chrome carries no in-app banner, panel or toast for a stall", () => {
  assert.match(HTML, /id="activity-alarm"/, "the sidebar carries the one red count");
  assert.doesNotMatch(HTML, /stall-alarm-bar|stall-alarm-panel/, "no extra in-app surfaces");
  assert.match(APP, /renderStallAlarm\(\)/, "the renderer draws the badge");
  assert.doesNotMatch(APP, /notifyStallAlarms|stallAlarmSeen|stall-alarm-bar|stall-alarm-panel/,
    "no toast and no banner/panel remain in the renderer");
  const badgeStyle = CSS.slice(CSS.indexOf(".nav-alarm {"));
  assert.match(badgeStyle, /background:\s*var\(--red\)/, "the count is red");
  assert.match(badgeStyle, /border-radius:\s*999px/, "the count is a pill");
});

