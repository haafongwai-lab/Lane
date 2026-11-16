/**
 * The tray's quick menu, as plain data.
 *
 * Right-clicking the tray should switch an account or toggle a model without
 * opening the window, so the menu is rebuilt from the live snapshot every
 * time it opens. The builder here is pure data (IPC-clone safe, testable in
 * Node without Electron): each leaf carries an `action` and the id it acts
 * on, and main.js maps those onto the control centre. Unknown fields would
 * be dropped by structured clone anyway — the shape stays data-only on
 * purpose.
 */

/**
 * The menu rows. `accounts` is the control's account list, `activeId` the
 * account the route currently points at, `catalogue` the full model list the
 * status snapshot carries, and `modelGate` its gate (enabledIds = the ids the
 * user has actually added — an empty set means every checkbox off, which is
 * the real state after the user removes everything).
 */
export function buildTrayMenuData({ accounts = [], activeId = "", catalogue = [], modelGate = {} } = {}) {
  const rows = [];
  rows.push({ label: "打开 Lane", action: "open" });
  rows.push({ type: "separator" });

  // Accounts: every enabled one, the route marked with the radio. A disabled
  // account cannot take the route, so it is not offered. With several
  // providers live the provider rides the label — labels alone read the same
  // for a domestic and an overseas account of one vendor.
  const usable = accounts.filter((account) => account.enabled);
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

  // Models: the whole catalogue with a checkbox each, because the tray is
  // where "this model stopped working" gets fixed — toggling it back on here
  // saves opening the 模型 page. The gate decides what checked means: an id
  // in enabledIds is served to agents; everything else on the page is listed
  // so it can be added from here too.
  const models = Array.isArray(catalogue) ? catalogue : [];
  const enabledIds = new Set((modelGate?.enabledIds || []).map((id) => String(id)));
  rows.push({
    label: "模型开关",
    disabled: models.length === 0,
    submenu: models.length
      ? models.map((model) => ({
          label: model.name || model.id,
          type: "checkbox",
          checked: enabledIds.has(String(model.id)),
          action: "toggleModel",
          id: model.id,
          provider: model.provider || ""
        }))
      : [{ label: "没有可开关的模型", enabled: false }]
  });

  rows.push({ type: "separator" });
  rows.push({ label: "退出", action: "quit" });
  return rows;
}
