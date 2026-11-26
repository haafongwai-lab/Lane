import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_ORDER, normalizeAgentOrder, normalizePrefs, readConsolePrefs, writeConsolePrefs } from "../src/console-prefs.js";
import { rendererSource } from "./renderer-source.js";

/**
 * The AGENT 接入 page lets the user drag the client rows into their own order.
 *
 * Two halves have to hold for "next launch still uses my order": the store
 * normalizes what comes back so no client can vanish, and the renderer applies
 * it once at startup without the status poll undoing it.
 */

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");

test("every client appears exactly once in a stored order", () => {
  assert.deepEqual(normalizeAgentOrder(["dsh", "codex", "dsh", "unknown"]),
    ["dsh", "codex", "claude-desktop", "zcode", "vscode"]);
  assert.deepEqual(normalizeAgentOrder([]), AGENT_ORDER, "an empty save cannot hide the list");
  assert.deepEqual(normalizeAgentOrder(undefined), AGENT_ORDER);
  assert.deepEqual(normalizePrefs({ agentOrder: ["vscode"] }).agentOrder,
    ["vscode", "codex", "claude-desktop", "zcode", "dsh"]);
});

test("the order survives console.json rewrites by other panels", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-agent-order-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, LANE_DATA_DIR: dir };
  await writeConsolePrefs({ mcpEnabled: true, agentOrder: ["dsh", "codex"] }, env);
  // The chat panel saves its own prefs independently; that must not drop the order.
  await writeConsolePrefs({ maxRounds: 4 }, env);
  const prefs = await readConsolePrefs(env);
  assert.deepEqual(prefs.agentOrder, ["dsh", "codex", "claude-desktop", "zcode", "vscode"]);
  assert.equal(prefs.mcpEnabled, true);
  assert.equal(prefs.maxRounds, 4);
});

test("the main process reads and writes the order through the pref store", () => {
  const main = read("desktop/main.js");
  assert.match(main, /handleIpc\("lane:agent-order", async \(_event, \{ order \} = \{\}\) => \{/);
  assert.match(main, /writeConsolePrefs\(\{ agentOrder: order \}\)/);
  assert.match(main, /return prefs\.agentOrder/);
  assert.match(read("desktop/preload.cjs"), /agentOrder: \(order\) => ipcRenderer\.invoke\("lane:agent-order"/);
});

test("each client row is a draggable, identifiable row with a grip", () => {
  const html = read("desktop/index.html");
  for (const id of AGENT_ORDER) {
    assert.ok(html.includes(`data-agent="${id}" draggable="true"`), `${id} row is draggable`);
  }
  assert.equal((html.match(/class="agent-grip"/g) || []).length, 5);
  assert.match(html, /拖拽/);
});

test("the renderer restores the saved order and persists every move", () => {
  const app = rendererSource();
  assert.match(app, /export async function loadAgentOrder\(\)/);
  assert.match(app, /window\.lane\.agentOrder\(\)/);
  assert.match(app, /window\.lane\.agentOrder\(order\)/);
  for (const event of ["dragstart", "dragover", "drop", "dragend", "keydown"]) {
    assert.ok(app.includes(`"${event}"`), `${event} is handled`);
  }
  assert.match(app, /insertBeforeOrAfter\(dragging, target, isAfter\(event, target\)\)/);
  assert.match(app, /applyOrder\(savedOrder\)/, "a failed save rolls back");
  assert.match(read("desktop/app.js"), /loadAgentOrder\(\);/);
});

test("the grip and the insertion line are visible", () => {
  const css = read("desktop/styles.css");
  assert.match(css, /\.agent-grip \{[\s\S]*?cursor: grab/);
  assert.match(css, /\.agent-row\.dragging \{ opacity: \.4; \}/);
  assert.match(css, /\.agent-row\.drop-before::after/);
  assert.match(css, /\.agent-row\.drop-after::after/);
});
