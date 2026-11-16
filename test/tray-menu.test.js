import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { buildTrayMenuData } from "../desktop/tray-menu.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(HERE, "..", f), "utf8");

/**
 * The tray's quick menu, as data. Every few seconds it rebuilds from the
 * live account list, so the assertions here are the rules the rebuild
 * follows — above all that the tray never claims 没有可用账号 while the
 * 账号 page shows rows.
 */

const ACCOUNTS = [
  { id: "a1", label: "海外账号", enabled: true, provider: "workbuddy" },
  { id: "a2", label: "国内账号", enabled: true, provider: "workbuddy" },
  { id: "a3", label: "停用账号", enabled: false, provider: "workbuddy" },
  { id: "a4", label: "掉线账号", enabled: true, status: "unavailable", provider: "workbuddy" }
];

const find = (rows, label) => rows.find((row) => row.label === label);

test("the menu offers the route-eligible accounts as a radio list", () => {
  const rows = buildTrayMenuData({ accounts: ACCOUNTS, activeId: "a2" });
  const switcher = find(rows, "切换账号");
  assert.equal(switcher.disabled, false);
  const offered = switcher.submenu.map((entry) => entry.id);
  assert.deepEqual(offered, ["a1", "a2"], "disabled and unavailable accounts are not offered");
  assert.deepEqual(switcher.submenu.map((entry) => entry.checked), [false, true]);
  for (const entry of switcher.submenu) {
    assert.equal(entry.type, "radio");
    assert.equal(entry.action, "activate");
  }
});

test("an account without an enabled field still counts as enabled", () => {
  // The report that started this: the tray said 没有可用账号 while the 账号
  // page showed rows. A missing field means the default state, not a
  // disabled account.
  const rows = buildTrayMenuData({
    accounts: [{ id: "a5", label: "默认启用", provider: "workbuddy" }],
    activeId: "a5"
  });
  const submenu = find(rows, "切换账号").submenu;
  assert.equal(submenu.length, 1);
  assert.equal(submenu[0].checked, true);
});

test("labels carry the provider only when several are live", () => {
  const single = buildTrayMenuData({ accounts: ACCOUNTS.filter((a) => a.id !== "a4"), activeId: "a1" });
  assert.match(find(single, "切换账号").submenu[0].label, /^海外账号$/, "one provider needs no tag");

  const mixed = buildTrayMenuData({
    accounts: [
      ...ACCOUNTS.filter((a) => a.id !== "a4"),
      { id: "q1", label: "Qoder 主力", enabled: true, provider: "qoder" }
    ],
    activeId: "a1"
  });
  const submenu = find(mixed, "切换账号").submenu;
  assert.match(submenu[0].label, /（workbuddy）$/);
  assert.match(submenu[2].label, /（qoder）$/);
});

test("the frame survives an empty state, and the model row is gone", () => {
  const rows = buildTrayMenuData({});
  assert.equal(find(rows, "打开 Lane").action, "open");
  assert.equal(find(rows, "退出").action, "quit");
  assert.equal(find(rows, "切换账号").disabled, true);
  assert.equal(find(rows, "切换账号").submenu[0].label, "没有可用账号");
  assert.doesNotMatch(JSON.stringify(rows), /模型开关/, "no model row in the tray");
});

test("main rebuilds on a clock and reads accounts() in its real shape", () => {
  const MAIN = read("desktop/main.js");
  assert.match(MAIN, /setInterval\(\(\) => \{ rebuildTrayMenu\(\); \}, 3000\)/);
  assert.match(MAIN, /let lastTrayAccounts = \[\]/);
  assert.match(MAIN, /tray\.setContextMenu\(menu\);/);
  // control.accounts() answers { accounts, activeId } — treating it as a bare
  // array kept the tray on its empty cache forever, which is the whole
  // 没有可用账号 report.
  assert.match(MAIN, /Array\.isArray\(fresh\?\.accounts\) \? fresh\.accounts : null/);
  // The model toggle is gone from the tray actions too.
  assert.doesNotMatch(MAIN, /toggleModel/);
});
