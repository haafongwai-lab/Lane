import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  partitionStallAlarms,
  stallNoticePayload,
  STALL_NOTICE_MS
} from "../desktop/stall-notice.js";

/**
 * The stall notice is the only alarm outside Lane's window. It exists to say
 * one thing — a stall was detected — and to open the usage view when clicked;
 * the badge inside the app carries the count and the details. Keeping the
 * card to a red mark and the two-word title is a deliberate product choice.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const MAIN = fs.readFileSync(path.join(ROOT, "desktop", "main.js"), "utf8");
const NOTICE_HTML = fs.readFileSync(path.join(ROOT, "desktop", "notice.html"), "utf8");
const NOTICE_CSS = fs.readFileSync(path.join(ROOT, "desktop", "notice.css"), "utf8");
const NOTICE_JS = fs.readFileSync(path.join(ROOT, "desktop", "notice.js"), "utf8");
const CONTROL = fs.readFileSync(path.join(ROOT, "src", "control-center.js"), "utf8");

test("one stall episode is announced once, and again only after a recovery", () => {
  const alarm = { key: "c:one", conversation: "one", model: "model", length: 6 };
  const first = partitionStallAlarms([alarm], new Set());
  assert.equal(first.fresh.length, 1, "the first sighting is news");
  assert.deepEqual([...first.next], ["c:one"]);

  const again = partitionStallAlarms([alarm], first.next);
  assert.equal(again.fresh.length, 0, "the same running stall is not a second popup");

  const recovered = partitionStallAlarms([], again.next);
  assert.equal(recovered.fresh.length, 0);
  assert.equal(recovered.next.size, 0, "a recovered conversation is forgotten");

  const returned = partitionStallAlarms([alarm], recovered.next);
  assert.equal(returned.fresh.length, 1, "a later stall can be announced again");
});

test("the watcher dedupes rows of one conversation even without a server key", () => {
  const rows = [
    { conversation: "same", accountId: "a", model: "m", length: 6 },
    { conversation: "same", accountId: "a", model: "m", length: 6 },
    { conversation: "other", accountId: "a", model: "m", length: 5 }
  ];
  const { fresh, next } = partitionStallAlarms(rows, new Set());
  assert.equal(fresh.length, 2, "one alarm per conversation");
  assert.equal(next.size, 2);
});

test("the card says only 停滞报警, with no small print or action", () => {
  const payload = stallNoticePayload(
    [{ conversation: "a", model: "claude-sonnet-4.5", length: 6, writing: false, running: false }],
    [],
    { dark: true }
  );
  assert.equal(payload.title, "停滞报警");
  assert.equal(payload.dark, true);
  assert.equal(payload.lifeMs, STALL_NOTICE_MS);
  assert.equal(payload.body, undefined, "no model or run-length line");
  assert.equal(payload.meta, undefined, "no cache-write line");
  assert.equal(payload.action, undefined, "no 查看处理建议 button");
});

test("several stalls still produce the same single-word alarm", () => {
  const payload = stallNoticePayload([
    { conversation: "a", model: "long", length: 7, writing: false },
    { conversation: "b", model: "short", length: 5, writing: true }
  ]);
  assert.equal(payload.title, "停滞报警");
  assert.equal(payload.action, undefined);
});

test("an empty scan produces no notice", () => {
  assert.equal(stallNoticePayload([]), null);
  assert.equal(stallNoticePayload([{ model: "m", length: 0 }]), null);
});

test("the main process watches the journal and raises the notice from the tray", () => {
  assert.match(MAIN, /from "\.\/stall-notice\.js"/, "the notice copy and dedupe live in their own module");
  assert.match(MAIN, /control\.stallAlarms\(\)/, "the watcher reads the cheap alarm query");
  assert.match(MAIN, /startStallWatch\(\)/, "the watcher starts with the gateway");
  assert.match(MAIN, /stopStallWatch\(\)/, "and stops with it");
  assert.match(MAIN, /scanStallAlarms\(false\)/, "the first scan seeds without popping a stale alarm");
  assert.match(MAIN, /lane:notice-ready/);
  assert.match(MAIN, /lane:notice-open/);
  assert.match(MAIN, /lane:notice-close/);
  assert.match(MAIN, /notice\.html/);
  assert.match(MAIN, /notice-preload\.cjs/);
  assert.match(MAIN, /showInactive\(\)/, "a notice never steals focus");
  assert.match(MAIN, /alwaysOnTop: true/, "it stays above the desktop");
  assert.match(MAIN, /screen\.getDisplayNearestPoint/, "it lands on the display the pointer is on");
  assert.match(MAIN, /openUsageFromNotice/, "clicking it opens the usage view");
  assert.match(CONTROL, /stallAlarms\(\) \{[\s\S]*?journal\.stallAlarms\(\)/, "the control exposes the alarm query");
});

test("the notice is one red card with only a title", () => {
  assert.match(NOTICE_HTML, /id="notice"[^>]*role="alert"[^>]*aria-live="assertive"/);
  assert.match(NOTICE_HTML, /id="notice-title"[^>]*>停滞报警</);
  assert.match(NOTICE_HTML, /id="notice-close"/);
  assert.match(NOTICE_HTML, /Content-Security-Policy/);
  assert.doesNotMatch(NOTICE_HTML, /notice-open|notice-body|notice-meta|notice-life|notice-action/,
    "no button, small print or countdown bar");
  assert.match(NOTICE_CSS, /:root\[data-theme="dark"\]/);
  assert.match(NOTICE_CSS, /--mark-a:\s*#f0655a/, "the alarm accent is red, not blue");
  assert.doesNotMatch(NOTICE_CSS, /#3f7dff|#1e57d6|#4b86ff|#245ed8/, "no blue alarm accent remains");
  assert.match(NOTICE_CSS, /border-radius:\s*20px/);
  assert.match(NOTICE_CSS, /flex-direction:\s*column/);
  assert.match(NOTICE_CSS, /justify-content:\s*center/);
  const noticeStyle = NOTICE_CSS.slice(NOTICE_CSS.indexOf(".notice {"), NOTICE_CSS.indexOf(".mark {"));
  assert.doesNotMatch(noticeStyle, /box-shadow:/, "no shadow paints a second layer");
  assert.doesNotMatch(noticeStyle, /margin-top:/, "no gutter pushes the card into a second layer");
  assert.doesNotMatch(NOTICE_CSS, /\.action|\.meta|\.body|\.life|@keyframes drain/,
    "the small print, button and progress bar are gone");
  assert.match(NOTICE_JS, /bridge\?\.onData\(paint\)/);
  assert.match(NOTICE_JS, /bridge\?\.ready\(\)/);
  assert.match(NOTICE_JS, /bridge\?\.close\(\)/);
  assert.match(NOTICE_JS, /bridge\?\.open\(\)/);
  assert.match(NOTICE_JS, /title\.textContent = payload\.title/, "the title is text, not markup");
  assert.match(NOTICE_JS, /mouseenter/, "hover still pauses the auto-dismiss timer");
});