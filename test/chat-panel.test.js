import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rendererSource } from "./renderer-source.js";

/**
 * The 问答 panel's risk controls.
 *
 * It speaks to the local gateway as a plain client, so the upstream sees the
 * same account, session and request shape as a coding agent. What it must not
 * become is a burst of tiny probes: those are what a risk model reads as a
 * script rather than a person. The safeguards are pinned here so a later edit
 * cannot quietly drop them.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.join(HERE, "..", rel), "utf8");

const APP = rendererSource();
const MAIN = read("desktop/main.js");
const PRELOAD = read("desktop/preload.cjs");
const HTML = read("desktop/index.html");
const SERVER = read("src/server.js");

test("the panel exists in the shell and its own nav entry", () => {
  assert.match(HTML, /<section class="view" id="view-chat">/);
  assert.match(HTML, /data-view="chat"/);
  assert.match(HTML, /id="chat-input"/);
  assert.match(HTML, /id="chat-send"/);
});

test("the renderer cannot reach the gateway itself; it goes through IPC", () => {
  // CSP is default-src 'self', so the call must be an IPC bridge, not fetch.
  assert.match(HTML, /default-src 'self'/);
  assert.match(PRELOAD, /consoleChat: \(request\) => ipcRenderer\.invoke\("lane:console-chat"/);
  assert.match(PRELOAD, /onConsoleDelta:/);
  // The renderer never addresses the gateway directly.
  assert.equal(/fetch\(\s*[`"']http/.test(APP), false, "no direct fetch to a URL in the renderer");
});

test("one request at a time, and no blind retry loop", () => {
  assert.match(MAIN, /let consoleBusy = false/);
  assert.match(MAIN, /if \(consoleBusy\) return \{ ok: false, error: "上一条还在回答，请稍候" \}/);
  // A retry LOOP is the behaviour most likely to be flagged; there is none.
  assert.equal(/for \(let attempt/.test(MAIN), false);
  // The one retry that exists is a correction, not a replay: it fires only when
  // the budget went to reasoning and nothing was said, and it changes the
  // request (reasoning off) instead of repeating it.
  const region = MAIN.slice(MAIN.indexOf("lane:console-chat"), MAIN.indexOf("lane:console-cancel"));
  const retries = region.match(/retry/g) || [];
  assert.ok(retries.length > 0, "the reasoning-overflow retry is present");
  assert.match(region, /if \(!out\.text && !out\.calls\.length && out\.finish === "length"/);
  assert.match(region, /send\(true, body, "none"\)/);
});

test("it marks the request as Lane's own, and never forwards that marker", () => {
  assert.match(MAIN, /"x-lane-client": "lane"/);
  // The gateway turns the marker into a journal source; providers build their
  // own outbound headers, so this cannot reach an upstream.
  assert.match(SERVER, /function isLaneConsole\(req\)/);
  assert.match(SERVER, /isLaneConsole\(req\) \? "lane"/);
});

test("the answer length is capped at 128k and the cadence is throttled", () => {
  // 1024 tokens truncated Chinese mid-sentence and read as a stopped answer;
  // the cap is 131072 now, matching the carried-context ceiling.
  assert.match(MAIN, /const cap = Math\.min\(Math\.max\(Number\(maxTokens\) \|\| 131072, 256\), 131072\)/);
  assert.match(APP, /const CHAT_MAX_TOKENS = 131072/);
  assert.match(APP, /const CHAT_MIN_GAP_MS = 2000/);
  assert.match(APP, /if \(since < CHAT_MIN_GAP_MS\)/);
});

test("a truncated answer says so, and a dropped stream tail is not lost", () => {
  // finish_reason "length" travels back so the panel can tell the user.
  assert.match(MAIN, /truncated: lastFinish === "length"/);
  assert.match(APP, /result\.truncated/);
  // The last SSE frame may arrive without its blank-line terminator; the
  // repetition guard's early stop skips it (its text was already in `said`).
  assert.match(MAIN, /if \(buffer\.trim\(\) && !stopped\) handleFrame\(buffer\.replace\(\/\\r\\n\/g, "\\n"\)\)/);
});

test("the model list is the enabled allowlist, not every upstream model", () => {
  // state.snapshot.models is the agent-facing list (added models only).
  assert.match(APP, /return \(state\.snapshot\?\.models \|\| \[\]\)\.filter/);
});

test("a failed turn is not carried into the next question", () => {
  const at = APP.indexOf("async function runStreamingTurn");
  const body = APP.slice(at, APP.indexOf("function dropTurn", at));
  assert.match(body, /if \(result\?\.ok\)/);
  assert.match(body, /dropTurn\(record\)/, "the failed turn leaves the tree again");
  assert.match(body, /answer\.classList\.add\("error"\)/, "a failure is shown, not silently retried");
  const drop = APP.slice(APP.indexOf("function dropTurn"), APP.indexOf("function autoTitleMaybe"));
  // The question is removed only when the failed record was its ONLY child.
  // A failed regeneration or edit has a successful sibling under the same
  // question, and deleting the shared parent there destroyed the surviving
  // turn (its answer was left orphaned and the question never came back).
  assert.match(drop, /const removable = new Set\(\[record\]\)/);
  assert.match(drop, /if \(question && siblings\.length === 0\) removable\.add\(question\)/);
  assert.match(drop, /!removable\.has\(msg\)/);
  assert.match(drop, /selectedChildId = alive\[0\]\.id/,
    "the surviving sibling becomes the selected child");
});

test("write tools propose and wait for the user's confirm", () => {
  // The loop pauses on a write call (the panel shows a card; the model never
  // executes), the bridge carries the confirmed call, and the local-tools
  // gate governs the execution channel.
  assert.match(MAIN, /phase: "proposal"/);
  assert.match(MAIN, /executeWriteTool\(control, String\(tool \|\| ""\)/);
  assert.match(PRELOAD, /chatExecute: \(payload\) => ipcRenderer\.invoke\("lane:chat-execute", payload\)/);
  assert.match(APP, /chatProposalPaint\(answer, msg\.tool\)/);
  assert.match(APP, /confirm\.dataset\.proposalAction = "confirm"/);
  assert.match(MAIN, /本地工具已停用，写操作不可用/);
});
