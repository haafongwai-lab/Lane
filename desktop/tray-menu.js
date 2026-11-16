/**
 * The tray's quick menu, as plain data.
 *
 * Right-clicking the tray should switch an account without opening the
 * window, so the menu is rebuilt from the live account list every few
 * seconds. The builder here is pure data (IPC-clone safe, testable in Node
 * without Electron): each leaf carries an `action` and the id it acts on,
 * and main.js maps those onto the control centre. Unknown fields would be
 * dropped by structured clone anyway — the shape stays data-only on purpose.
 */

/**
 * The menu rows. `accounts` is the control's account list and `activeId` the
 * account the route currently points at. The filter mirrors the 账号 page's
 * own convention exactly (enabled, not marked unavailable) — a stricter one
 * here would have the tray claim 没有可用账号 while the page shows rows.
 */
export function buildTrayMenuData({ accounts = [], activeId = "" } = {}) {
  const rows = [];
  rows.push({ label: "打开 Lane", action: "open" });
  rows.push({ type: "separator" });

  const usable = accounts.filter(
    (account) => account.enabled !== false && account.status !== "unavailable"
  );
  const multiProvider = new Set(usable.map((account) => account.provider)).size > 1;
  rows.push({
    label: "切换账号",
    disabled: usable.length === 0,
    submenu: usable.length
      ? usable.map((account) => ({
          label: `${account.label || account.id}${multiProvider && account.provider ? `（${account.provider}）` : ""}`,
          type: "radio",
          checked: account.id === activeId,
          action: "activate",
          id: account.id
        }))
      : [{ label: "没有可用账号", enabled: false }]
  });

  rows.push({ type: "separator" });
  rows.push({ label: "退出", action: "quit" });
  return rows;
}
