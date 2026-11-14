import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rendererSource } from "./renderer-source.js";

/**
 * The composer stays put at the bottom of the window.
 *
 * It is a sticky box, and a sticky box stops at its containing block's bottom
 * edge. `main` carries 56px of bottom padding for every other view, so at the
 * very bottom of the scroll the dock was lifted by exactly that much — measured
 * as `gapBelowDock: 56` before the fix, `0` after.
 *
 * The fix gives the page's bottom edge to the chat view only while it is open:
 * a body class, so the other views keep their own padding.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.join(HERE, "..", rel), "utf8");
const APP = rendererSource();
const CSS = read("desktop/styles.css");

test("the chat view fills the card edge to edge", () => {
  // The view drops its padding so the sticky bar and dock sit on the card's
  // own edges; the card is 16px shorter than the window (8px border top and
  // bottom), so the shell measures against that, not the viewport.
  assert.match(CSS, /body\.view-chat #view-chat \{ padding-top: 0; padding-bottom: 0; \}/);
  assert.match(CSS, /body\.view-chat \.chat-shell \{ min-height: calc\(100vh - 16px\); \}/);
});

test("the body class follows the active view", () => {
  assert.match(APP, /document\.body\.classList\.toggle\("view-chat", view === "chat"\)/);
  // It is set in go(), which every navigation passes through.
  const at = APP.indexOf("function go(view)");
  const body = APP.slice(at, APP.indexOf("\n}", at));
  assert.match(body, /view-chat/);
});

test("the dock is still sticky to the bottom", () => {
  const rule = CSS.slice(CSS.indexOf(".chat-dock {"), CSS.indexOf("}", CSS.indexOf(".chat-dock {")));
  assert.match(rule, /position: sticky/);
  assert.match(rule, /bottom: 0/);
});
