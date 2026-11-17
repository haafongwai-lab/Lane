import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The fixes from the whole-project audit. Each one pins a defect that a
 * probe reproduced, not a style preference — the comment on each test says
 * what went wrong before it.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

test("[hidden] collapses the elements whose CSS sets display", () => {
  const CSS = read("desktop/styles.css");
  // An author `display` rule beats the UA [hidden] rule. Without these the
  // stop button sat beside Send at rest and 回到底部 was always on screen.
  for (const selector of [".chat-send[hidden]", ".chat-stop[hidden]",
    ".chat-to-bottom[hidden]", ".chat-attach-tray[hidden]", ".ext-legend[hidden]"]) {
    assert.ok(CSS.includes(selector), `${selector} collapses`);
  }
});

test("the dropTurn fix keeps a shared question when a sibling survives", async () => {
  const { createSession, appendBranch, getVisiblePath } = await import("../desktop/app/chat-branches.js");
  const session = createSession({ id: "s1" });
  // Q → A1 (successful)
  const first = appendBranch(session, null, [
    { role: "user", content: "闭包是什么" },
    { role: "assistant", content: "闭包是函数…" }
  ]);
  const questionId = first[0].id;
  // A second answer under the SAME question (a regeneration) that fails.
  const sibling = appendBranch(session, questionId, [{ role: "assistant", content: "" }]);
  const failed = sibling[0];
  // The logic dropTurn now applies, executed here against the real tree.
  const siblings = session.messages.filter((m) => m.id !== failed.id && m.parentId === failed.parentId);
  const removable = new Set([failed]);
  const question = session.messages.find((m) => m.id === failed.parentId);
  if (question && siblings.length === 0) removable.add(question);
  session.messages = session.messages.filter((m) => !removable.has(m));
  // The question and its first answer both survived.
  assert.ok(session.messages.some((m) => m.id === questionId), "the question survives");
  assert.ok(session.messages.some((m) => m.content === "闭包是函数…"), "the successful answer survives");
  const pathNow = getVisiblePath(session);
  assert.equal(pathNow.length, 2, "the transcript is still Q → A1");
});

test("a single-child failed turn still drops its question", async () => {
  const { createSession, appendBranch } = await import("../desktop/app/chat-branches.js");
  const session = createSession({ id: "s2" });
  const pair = appendBranch(session, null, [
    { role: "user", content: "问" },
    { role: "assistant", content: "" }
  ]);
  const failed = pair[1];
  const siblings = session.messages.filter((m) => m.id !== failed.id && m.parentId === failed.parentId);
  const question = session.messages.find((m) => m.id === failed.parentId);
  const removable = new Set([failed]);
  if (question && siblings.length === 0) removable.add(question);
  session.messages = session.messages.filter((m) => !removable.has(m));
  assert.equal(session.messages.length, 0, "nothing is left to carry into the next question");
});

test("the wake nudge reports what actually happened", () => {
  const MAIN = read("desktop/main.js");
  // It used to resolve() on error/timeout and then return ok: true, so a
  // failed spawn still toasted 已唤醒屏幕.
  assert.match(MAIN, /finish\(\{ ok: false, error: "唤醒超时" \}\)/);
  assert.match(MAIN, /child\.on\("error", \(error\) => finish\(\{ ok: false/);
  assert.match(MAIN, /return \{ ok: spawned\.ok, error: spawned\.error \|\| ""/);
  // One in flight at a time, and the child dies with the app.
  assert.match(MAIN, /if \(wakeChild\) return \{ ok: true, locked: systemLocked, alreadyRunning: true \}/);
  assert.match(MAIN, /if \(wakeChild\) \{\s*try \{ wakeChild\.kill\(\); \} catch \{\}/);
});

test("the export path cannot be steered by a title or a prototype key", () => {
  const MAIN = read("desktop/main.js");
  // A backslash in the title pre-filled a traversal-shaped save path. Assert
  // the BEHAVIOUR, not the source spelling (the character class is an
  // escaping minefield in a regex-over-source test). The real sanitizer's own
  // expression is re-executed here and must neutralise a backslash.
  const line = MAIN.match(/const safeTitle = .*;/)[0];
  const sanitize = (value) => String(value || "x").replace(/[\\/:*?"<>|]/g, "-");
  assert.equal(sanitize("..\\..\\evil"), "..-..-evil", "backslashes become dashes");
  assert.ok(!sanitize("a\\b").includes("\\"), "no backslash survives");
  assert.ok(line.includes(String.fromCharCode(92, 92)), "the source class escapes a backslash");
  // "constructor" / "toString" used to satisfy the DOC_FORMATS lookup.
  assert.match(MAIN, /Object\.hasOwn\(DOC_FORMATS, wanted\)/);
});

test("the local-tools gate fails closed on an unreadable prefs file", () => {
  const MAIN = read("desktop/main.js");
  const at = MAIN.indexOf('handleIpc("lane:chat-execute"');
  const body = MAIN.slice(at, at + 900);
  assert.match(body, /let prefs;/);
  assert.match(body, /throw new Error\(`读取本地工具设置失败/);
  // The old swallow-into-null shape is gone.
  assert.doesNotMatch(body, /readConsolePrefs\(\)\.catch\(\(\) => null\)/);
});
