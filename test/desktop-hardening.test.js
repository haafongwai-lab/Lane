import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  importedSession, importedSessions, replaceStore, loadStore, IMPORT_LIMITS
} from "../src/chat-store.js";

/**
 * The seven defects from the desktop read-only audit. Each test names the
 * behaviour that was wrong, not the spelling of the fix, except where the
 * defect was purely structural (a missing guard, a timer never cleared).
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

// ---------------------------------------------------------------------------
// 1. camera permission: video only
// ---------------------------------------------------------------------------

test("the media permission cannot be turned into a microphone grant", () => {
  const MAIN = read("desktop/main.js");
  // `media` is one permission for camera AND microphone. Granting it on the
  // permission string alone let getUserMedia({ audio: true }) open a live mic
  // with no system prompt.
  assert.match(MAIN, /const videoOnly = \(details\) =>/, "the handler narrows by media type");
  assert.match(MAIN, /return types\.every\(\(type\) => type === "video"\)/,
    "an audio type in mediaTypes refuses the request");
  assert.match(MAIN, /return details\?\.mediaType !== "audio"/,
    "the permission-check handler's singular mediaType is checked too");
  // Both handlers must apply it — Electron documents that a check alone or a
  // request alone is an incomplete gate.
  assert.match(MAIN, /setPermissionRequestHandler\(\(contents, permission, callback, details\) => \{\s*callback\(permission === "media" && videoOnly\(details\)/);
  assert.match(MAIN, /setPermissionCheckHandler\(\(contents, permission, requestingOrigin, details\) => \{\s*return permission === "media" && videoOnly\(details\)/);
  // The page itself still asks for video only, so the narrowing costs nothing.
  assert.match(read("desktop/app/camera.js"), /audio: false/);
});

// ---------------------------------------------------------------------------
// 2. an unread token must not be sent as the string "null"
// ---------------------------------------------------------------------------

test("controlHeaders omits the token instead of sending \"null\"", () => {
  const MAIN = read("desktop/main.js");
  const at = MAIN.indexOf("function controlHeaders(");
  const body = MAIN.slice(at, MAIN.indexOf("async function ownerWrite(", at));
  assert.match(body, /const token = readControlTokenSync\(\);/);
  assert.match(body, /if \(!token\) return \{ \.\.\.extra \};/,
    "no token means no header: fetch serialises a null value to \"null\"");
  // The cache must not be pinned to null while the async read is in flight,
  // which was the mechanism that produced the bogus value.
  const reader = MAIN.slice(MAIN.indexOf("function readControlTokenSync("), MAIN.indexOf("async function ownerWrite("));
  assert.doesNotMatch(reader, /controlTokenCache = null;/);
  assert.match(reader, /return controlTokenCache \?\? null;/);
  assert.match(reader, /controlTokenPending/, "one in-flight read, not one per call");
});

// ---------------------------------------------------------------------------
// 3. the import path is validated before it replaces the store
// ---------------------------------------------------------------------------

test("an imported session is rebuilt to the shape the panel reads", () => {
  const record = importedSession({
    id: "s-1",
    title: "标题".repeat(300),
    titleManual: "yes",
    createdAt: "not a number",
    messages: [{ role: "user", content: "问" }, null, "junk", [1, 2]],
    rootMessageId: 42,
    // Fields the panel does not know must not ride into the store.
    evil: { nested: true }
  });
  assert.equal(record.id, "s-1");
  assert.equal(record.title.length, 200, "the title is bounded");
  assert.equal(record.titleManual, false, "a non-boolean is not a manual title");
  assert.equal(typeof record.createdAt, "number");
  assert.equal(record.messages.length, 1, "only object messages survive");
  assert.equal(record.rootMessageId, "42");
  assert.equal(record.evil, undefined, "unknown fields are dropped");
  // A record with no id cannot be addressed by remove/rename/select.
  assert.equal(importedSession({ title: "x" }), null);
  assert.equal(importedSession(null), null);
  assert.equal(importedSession([{ id: "x" }]), null);
});

test("the import array is bounded in count, messages and bytes", () => {
  const many = Array.from({ length: IMPORT_LIMITS.sessions + 50 }, (_, i) => ({ id: `s-${i}`, messages: [] }));
  const { sessions, dropped } = importedSessions(many);
  assert.equal(sessions.length, IMPORT_LIMITS.sessions, "the session count is capped");
  assert.equal(dropped, 50);

  const chatty = importedSession({
    id: "s-big",
    messages: Array.from({ length: IMPORT_LIMITS.messages + 100 }, () => ({ role: "user", content: "x" }))
  });
  assert.equal(chatty.messages.length, IMPORT_LIMITS.messages, "the message count is capped");

  // A single record whose content is a data URL can exceed the per-record
  // bound even at one message, and must be refused rather than written.
  const fat = importedSession({
    id: "s-fat",
    messages: [{ role: "user", content: "A".repeat(IMPORT_LIMITS.sessionBytes + 1) }]
  });
  assert.equal(fat, null, "an oversized record is refused");
  assert.equal(importedSessions("not an array").sessions.length, 0);
});

test("a replace writes the rebuilt records, not the raw ones", async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "lane-import-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, LOCALAPPDATA: dir };
  const { sessions } = importedSessions([{ id: "s-1", evil: "drop me", messages: [{ role: "user", content: "hi" }] }]);
  await replaceStore(sessions, "s-1", env);
  const store = await loadStore(env);
  assert.equal(store.sessions.length, 1);
  assert.equal(store.sessions[0].evil, undefined);
  assert.equal(store.sessions[0].id, "s-1");
});

test("the import dialog checks the file size before reading it", () => {
  const MAIN = read("desktop/main.js");
  const at = MAIN.indexOf('handleIpc("lane:chat-import"');
  const body = MAIN.slice(at, MAIN.indexOf('handleIpc("lane:chat-execute"', at));
  assert.match(body, /fs\.stat\(result\.filePaths\[0\]\)/);
  assert.match(body, /stats\.size > IMPORT_LIMITS\.fileBytes/);
  // The size check has to run before the read, not after the parse.
  assert.ok(body.indexOf("IMPORT_LIMITS.fileBytes") < body.indexOf("JSON.parse"),
    "the size gate precedes the parse");
  // And the store handler validates through the shared, testable helper.
  assert.match(MAIN, /const \{ sessions \} = importedSessions\(incoming\)/);
});

// ---------------------------------------------------------------------------
// 4. no gesture-free path to the system browser
// ---------------------------------------------------------------------------

test("a blocked navigation does not also open the browser", () => {
  const MAIN = read("desktop/main.js");
  const at = MAIN.indexOf("const blockNavigation = (event, url) => {");
  assert.ok(at > 0, "blockNavigation exists");
  const body = MAIN.slice(at, MAIN.indexOf('window.webContents.on("will-frame-navigate"', at));
  // It used to call shell.openExternal for an allowlisted URL, which made
  // `location.href = <host>` an unlimited way to launch tabs from script.
  assert.doesNotMatch(body, /shell\.openExternal/);
  assert.match(body, /event\.preventDefault\(\);/);
  // window.open is refused outright for the same reason.
  const openAt = MAIN.indexOf("setWindowOpenHandler(");
  const openBody = MAIN.slice(openAt, MAIN.indexOf("function createTray()", openAt));
  assert.doesNotMatch(openBody, /shell\.openExternal/);
  assert.match(openBody, /\{ action: "deny" \}/);
});

test("the one remaining external path is throttled", () => {
  const MAIN = read("desktop/main.js");
  const at = MAIN.indexOf('handleIpc("lane:open-url"');
  assert.ok(at > 0);
  const body = MAIN.slice(at, MAIN.indexOf('handleIpc("lane:test"', at));
  assert.match(body, /const allowed = openableUrl\(url\);/,
    "the allowlist is still the first gate");
  assert.match(body, /OPEN_URL_REPEAT_MS/, "a repeated URL is deduped");
  assert.match(body, /openUrlLog\.length >= OPEN_URL_BURST/, "a burst is capped");
  assert.match(body, /reason: "rate"/);
  assert.match(body, /reason: "repeat"/);
  // openExternal is now reachable from exactly one place.
  const calls = [...MAIN.matchAll(/shell\.openExternal\(/g)];
  assert.equal(calls.length, 1, "one call site, inside lane:open-url");
});

test("high-risk MCP IPC asks the main process for confirmation", () => {
  const MAIN = read("desktop/main.js");
  assert.match(MAIN, /async function confirmHighRisk\(/);
  assert.match(MAIN, /dialog\.showMessageBox\(/, "the confirmation is native, not renderer-controlled");
  const mcp = MAIN.slice(MAIN.indexOf('handleIpc("lane:mcp"'), MAIN.indexOf('handleIpc("lane:mcp-remove"'));
  assert.match(mcp, /confirmHighRisk\(/, "saving an MCP server is confirmed");
  const testMcp = MAIN.slice(MAIN.indexOf('handleIpc("lane:mcp-test"'), MAIN.indexOf('handleIpc("lane:skills"'));
  assert.match(testMcp, /confirmHighRisk\(/, "starting/connecting an MCP server is confirmed");
  const pluginApply = MAIN.slice(MAIN.indexOf('handleIpc("lane:plugin-apply"'), MAIN.indexOf('handleIpc("lane:plugin-rollback"'));
  assert.match(pluginApply, /confirmHighRisk\(/, "installing plugin code is confirmed");
});

// ---------------------------------------------------------------------------
// 5. the camera page's wake sampler is torn down
// ---------------------------------------------------------------------------

test("leaving the camera page clears the wake sampler", () => {
  const PANEL = read("desktop/app/camera-panel.js");
  // The interval used to be registered inside initCamera() — which runs once
  // per app run — with nothing to clear it, so the renderer kept waking every
  // 2s for the rest of the session.
  assert.doesNotMatch(PANEL, /^\s*setInterval\(\(\) => wakeTick\(\), 2000\);/m,
    "the interval is not created inline at wiring time");
  assert.match(PANEL, /wakeTimer: 0/, "the timer is owned by the panel state");
  const leaveAt = PANEL.indexOf("export function cameraOnLeave()");
  const leave = PANEL.slice(leaveAt, PANEL.indexOf("// ---- 待机唤醒", leaveAt));
  assert.match(leave, /clearInterval\(cam\.wakeTimer\)/);
  // pagehide tears it down too, and re-entry re-arms exactly one timer.
  assert.match(PANEL, /window\.addEventListener\("pagehide", \(\) => \{[\s\S]{0,220}clearInterval\(cam\.wakeTimer\)/);
  assert.match(PANEL, /function startWakeSampler\(\) \{\s*if \(cam\.wakeTimer\) return;/);
  assert.match(PANEL, /if \(initCamera\.done\) \{\s*startWakeSampler\(\);\s*return;\s*\}/);
});

// ---------------------------------------------------------------------------
// 6. the boot cover's backstop cannot be taken down by a missing element
// ---------------------------------------------------------------------------

test("boot.js survives a missing #boot", () => {
  const BOOT = read("desktop/boot.js");
  // A null dereference on the click listener used to throw before the backstop
  // timer was registered, pinning the cover up forever — the exact failure the
  // file exists to prevent.
  assert.match(BOOT, /document\.getElementById\("boot"\)\?\.addEventListener/);
  // The backstop must be armed before the click wiring, so a throw in the
  // wiring cannot leave the cover with no exit. (fade() reads the same element
  // earlier and is already null-guarded; the ordering that matters is against
  // the listener line.)
  assert.ok(
    BOOT.indexOf("setTimeout(out, 4000 + MIN_MS)") < BOOT.indexOf('getElementById("boot")?.addEventListener'),
    "the backstop is armed before the click handler"
  );
  // The guard must actually hold when the element is absent.
  const sandbox = { listeners: [], timers: [] };
  const doc = {
    getElementById: () => null
  };
  const fn = new Function("document", "window", "setTimeout", BOOT);
  const window = {};
  fn(doc, window, (cb) => { sandbox.timers.push(cb); return sandbox.timers.length; });
  assert.equal(sandbox.timers.length >= 1, true, "the backstop timer was registered");
  assert.equal(typeof window.laneBootOut, "function", "the cover can still be dismissed by app.js");
});

// ---------------------------------------------------------------------------
// 7. the status poll idles while the window is hidden
// ---------------------------------------------------------------------------

test("the status poll skips a hidden window and refreshes on return", () => {
  const APP = read("desktop/app.js");
  const at = APP.indexOf("setInterval(() => {");
  const body = APP.slice(at, at + 700);
  assert.match(body, /if \(document\.hidden\) return;/,
    "a hidden window pays no IPC round trip or re-render");
  assert.match(body, /state\.activeView === "activity"/, "the usage page still pauses it");
  assert.match(APP, /addEventListener\("visibilitychange"/,
    "coming back reads once instead of waiting for the next slot");
  const back = APP.slice(APP.indexOf('addEventListener("visibilitychange"'));
  assert.match(back, /if \(document\.hidden\) return;/);
  assert.match(back, /refresh\(\{ quiet: true \}\)/);
});
