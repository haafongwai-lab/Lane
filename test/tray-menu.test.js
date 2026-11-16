import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildTrayMenuData } from "../desktop/tray-menu.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(HERE, "..", f), "utf8");

/**
 * The tray's quick menu, as data. Every right-click rebuilds it from the
 * live snapshot, so the assertions here are the rules the rebuild follows:
 * which accounts are offered, which model boxes are checked, and what happens
 * when there is nothing to offer.
 */

const ACCOUNTS = [
  { id: "a1", label: "海外账号", enabled: true, provider: "workbuddy" },
  { id: "a2", label: "国内账号", enabled: true, provider: "workbuddy" },
  { id: "a3", label: "停用账号", enabled: false, provider: "workbuddy" }
];

const find = (rows, label) => rows.find((row) => row.label === label);

test("the menu offers the enabled accounts as a radio list, the route checked", () => {
  const rows = buildTrayMenuData({ accounts: ACCOUNTS, activeId: "a2" });
  const switcher = find(rows, "切换账号");
  assert.equal(switcher.disabled, false);
  const offered = switcher.submenu.map((entry) => entry.id);
  assert.deepEqual(offered, ["a1", "a2"], "the disabled account is not offered");
  assert.deepEqual(switcher.submenu.map((entry) => entry.checked), [false, true]);
  for (const entry of switcher.submenu) {
    assert.equal(entry.type, "radio");
    assert.equal(entry.action, "activate");
  }
});

test("labels carry the provider only when several are live", () => {
  const single = buildTrayMenuData({ accounts: ACCOUNTS.filter((a) => a.enabled), activeId: "a1" });
  const singleSubmenu = find(single, "切换账号").submenu;
  assert.match(singleSubmenu[0].label, /^海外账号$/, "one provider needs no tag");

  const mixed = buildTrayMenuData({
    accounts: [
      ...ACCOUNTS.filter((a) => a.enabled),
      { id: "q1", label: "Qoder 主力", enabled: true, provider: "qoder" }
    ],
    activeId: "a1"
  });
  const submenu = find(mixed, "切换账号").submenu;
  assert.match(submenu[0].label, /（workbuddy）$/);
  assert.match(submenu[2].label, /（qoder）$/);
});

test("model checkboxes follow the gate: an id in enabledIds is served", () => {
  const rows = buildTrayMenuData({
    accounts: ACCOUNTS,
    activeId: "a1",
    catalogue: [
      { id: "hy3", name: "Hy3", provider: "workbuddy" },
      { id: "trae:kimi", name: "Kimi", provider: "trae" },
      { id: "deepseek-v4", name: "DeepSeek V4", provider: "workbuddy" }
    ],
    modelGate: { gated: true, enabledIds: ["hy3", "trae:kimi"] }
  });
  const toggle = find(rows, "模型开关");
  assert.equal(toggle.disabled, false);
  const byId = new Map(toggle.submenu.map((entry) => [entry.id, entry]));
  assert.equal(byId.get("hy3").checked, true);
  assert.equal(byId.get("trae:kimi").checked, true);
  assert.equal(byId.get("deepseek-v4").checked, false);
  for (const entry of toggle.submenu) {
    assert.equal(entry.type, "checkbox");
    assert.equal(entry.action, "toggleModel");
    // setModelEnabled takes the provider, so a namespaced id toggles on the
    // right account without the tray knowing the providers by name.
    assert.equal(entry.provider, entry.id.startsWith("trae:") ? "trae" : "workbuddy");
  }
});

test("the id the checkbox acts on is the catalogue id, provider included", () => {
  const rows = buildTrayMenuData({
    accounts: ACCOUNTS,
    catalogue: [{ id: "trae:kimi", name: "Kimi", provider: "trae" }],
    modelGate: { gated: true, enabledIds: ["trae:kimi"] }
  });
  const entry = find(rows, "模型开关").submenu[0];
  assert.equal(entry.id, "trae:kimi");
});

test("an empty state still opens and quits: the frame survives", () => {
  const rows = buildTrayMenuData({});
  assert.equal(find(rows, "打开 Lane").action, "open");
  assert.equal(find(rows, "退出").action, "quit");
  assert.equal(find(rows, "切换账号").disabled, true);
  assert.equal(find(rows, "切换账号").submenu[0].label, "没有可用账号");
  assert.equal(find(rows, "模型开关").disabled, true);
  assert.equal(find(rows, "模型开关").submenu[0].label, "没有可开关的模型");
});

test("the tray keeps a live menu: setContextMenu on the rebuild clock", () => {
  const MAIN = read("desktop/main.js");
  // Windows pops whatever menu is SET; popUpContextMenu outside the
  // context-menu event's own tick silently does nothing — the first attempt
  // built the menu asynchronously and the right-click did nothing at all.
  assert.match(MAIN, /tray\.setContextMenu\(menu\);/);
  assert.match(MAIN, /setInterval\(\(\) => \{ rebuildTrayMenu\(\); \}, 3000\)/);
  assert.doesNotMatch(MAIN, /popUpContextMenu/);
});

