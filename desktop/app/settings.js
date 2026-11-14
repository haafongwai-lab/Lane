import { $, $$ } from "./util.js";
import { esc } from "../format.js";
import { state } from "./state.js";
import { toast, command } from "../app.js";
import { AGENT_SHORT } from "./extensions.js";

// ---- settings --------------------------------------------------------------
//
// The guard mode menu, the privacy switches, the theme, the autostart toggle
// and the gateway port: everything that writes a setting rather than reading
// the snapshot.

// Theme: theme.js applied the saved choice before the stylesheet loaded; this
// keeps the settings control in sync and lets the page switch live. "system"
// follows the OS preference without asking the main process each time.
const THEME_MODES = ["light", "dark", "system"];
const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
function readThemeMode() {
  try {
    const saved = localStorage.getItem("lane.themeMode");
    return THEME_MODES.includes(saved) ? saved : "system";
  } catch {
    return "system";
  }
}
let themeMode = readThemeMode();
function resolvedTheme() {
  return themeMode === "system" ? (systemTheme.matches ? "dark" : "light") : themeMode;
}
function applyTheme({ notify = true } = {}) {
  document.documentElement.dataset.theme = resolvedTheme();
  document.documentElement.dataset.themeMode = themeMode;
  for (const button of $$("#theme-seg button")) {
    const active = button.dataset.themeMode === themeMode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  if (notify) window.lane?.setTheme?.(themeMode)?.catch?.(() => {});
}
applyTheme();

// The outbound guard's mode menu. It mirrors DeepSeek Harness's menu: a quiet
// trigger plus a padded popover, because a native <select> cannot be styled
// into that shape. The selected value lives on the wrapper's data-value so a
// status poll can repaint it without losing an open menu.
const EGRESS_LABELS = { monitor: "只记录", enforce: "拦截第三方", off: "关闭" };

export function setEgressSelection(root, value) {
  if (!root) return;
  const mode = EGRESS_LABELS[value] ? value : "monitor";
  root.dataset.value = mode;
  const label = $("#egress-label");
  if (label) label.textContent = EGRESS_LABELS[mode];
  for (const item of $$("#egress-menu [data-value]")) {
    item.setAttribute("aria-checked", String(item.dataset.value === mode));
  }
}

function closeEgressMenu() {
  const menu = $("#egress-menu");
  const trigger = $("#egress-trigger");
  if (menu) menu.hidden = true;
  if (trigger) trigger.setAttribute("aria-expanded", "false");
}

function openEgressMenu() {
  const menu = $("#egress-menu");
  const trigger = $("#egress-trigger");
  if (!menu || !trigger) return;
  // The settings sheet is tall and the guard row sits near its bottom: a menu
  // that always opens downward is clipped by the window. Measure first, then
  // flip above the trigger when there is no room below.
  menu.hidden = false;
  menu.classList.remove("above");
  const rect = trigger.getBoundingClientRect();
  const room = window.innerHeight - rect.bottom;
  if (room < menu.offsetHeight + 12) menu.classList.add("above");
  trigger.setAttribute("aria-expanded", "true");
  menu.querySelector('[aria-checked="true"]')?.focus?.();
}

$("#egress-trigger")?.addEventListener("click", (event) => {
  event.stopPropagation();
  const menu = $("#egress-menu");
  if (!menu) return;
  if (menu.hidden) openEgressMenu();
  else closeEgressMenu();
});

$("#egress-menu")?.addEventListener("click", (event) => {
  const item = event.target.closest("[data-value]");
  if (!item) return;
  const root = $("#egress-select");
  setEgressSelection(root, item.dataset.value);
  closeEgressMenu();
  saveRedact({ egressMode: item.dataset.value });
});

// A menu that stays open while the page scrolls or another control is clicked
// reads as stuck; one document-level listener closes it.
document.addEventListener("click", (event) => {
  const menu = $("#egress-menu");
  if (!menu || menu.hidden) return;
  if (event.target.closest("#egress-select")) return;
  closeEgressMenu();
});

document.addEventListener("keydown", (event) => {
  const menu = $("#egress-menu");
  if (!menu || menu.hidden) return;
  if (event.key === "Escape") {
    closeEgressMenu();
    $("#egress-trigger")?.focus?.();
  }
});

// The hosts the vendored plugins actually reached. This is the list a user
// reads before switching the guard to "enforce": an entry marked 第三方 is a
// host no upstream needs, and the one worth investigating.
export function renderEgress() {
  const node = $("#egress-list");
  if (!node) return;
  const report = state.snapshot?.egress || { mode: "off", hosts: [] };
  const hosts = Array.isArray(report.hosts) ? report.hosts : [];
  if (!hosts.length) {
    node.innerHTML = '<span class="soft-label">暂无记录</span>';
    return;
  }
  const parts = hosts.map((item) => {
    const verdict = item.verdict === "allowed"
      ? "上游"
      : item.verdict === "family" ? "厂商域名" : "第三方";
    const tone = item.verdict === "third-party" ? " third-party" : "";
    const when = item.at
      ? new Date(item.at).toLocaleString("zh-CN", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
      : "";
    // A host that was only ever reached by an unexpected path, or with a body
    // too big for its endpoint, is what a leak would look like: say so on the
    // row instead of burying it in a detail list.
    const flagged = Array.isArray(item.suspicious) ? item.suspicious : [];
    const reasons = flagged.slice(0, 2).map((entry) => REASON_LABELS[entry.reason?.split(":")[0]] || entry.reason).join("、");
    const paths = Array.isArray(item.paths) ? item.paths : [];
    const pathNote = paths.length ? ` · ${paths.length} 个路径` : "";
    return `<div class="egress-row${tone}"><code>${esc(item.host)}</code><small>${esc(verdict)}${esc(pathNote)}${when ? ` · ${esc(when)}` : ""}${item.blocked ? " · 已拦截" : ""}${reasons ? ` · <b>${esc(reasons)}</b>` : ""}</small></div>`;
  }).join("");
  const total = Number(report.suspicious) || 0;
  const head = total > 0
    ? `<div class="egress-alert">${total} 项异常记录，展开下方域名查看路径</div>`
    : "";
  node.innerHTML = head + parts;
}

// Short Chinese labels for the audit reasons. The full reason carries detail
// after a colon (the offending field names); the label is what fits a row.
const REASON_LABELS = {
  "unknown-path": "未知路径",
  "large-body-outside-chat": "非聊天请求携带大请求体",
  "unexpected-chat-fields": "聊天请求含未知字段"
};

// The DSH privacy switch: takes effect on the next request, no restart.
$("#hide-dsh").addEventListener("change", async (event) => {
  const box = event.target;
  const wanted = box.checked;
  state.hideDshPending = true;
  box.disabled = true;
  try {
    const result = await window.lane.hideDsh(wanted);
    box.checked = result.hideDsh !== false;
    toast(result.hideDsh !== false ? "已隐去 DSH 的名字" : "已恢复发送 DSH 的名字");
  } catch (error) {
    box.checked = !wanted;
    toast(error.message || "设置失败", true);
  } finally {
    box.disabled = false;
    state.hideDshPending = false;
  }
});

// Request redaction: both switches write the same settings object. The
// originals never enter settings.json — only these booleans do.
async function saveRedact(patch) {
  const secretsBox = $("#redact-secrets");
  const personalBox = $("#redact-personal");
  const ruleBoxes = $$("#redact-details [data-redact-rule]");
  const allowlist = $("#redact-allowlist");
  const custom = $("#redact-custom");
  state.redactPending = true;
  for (const node of [secretsBox, personalBox, allowlist, custom, ...ruleBoxes]) {
    if (node) node.disabled = true;
  }
  try {
    const result = await window.lane.redactSettings(patch);
    if (secretsBox) secretsBox.checked = result.redactSecrets !== false;
    if (personalBox) personalBox.checked = result.redactPersonal !== false;
    for (const box of ruleBoxes) {
      box.checked = result.redactRules?.[box.dataset.redactRule] !== false;
    }
    if (allowlist && document.activeElement !== allowlist) {
      allowlist.value = (result.redactAllowlist || []).join("\n");
    }
    if (custom && document.activeElement !== custom) {
      custom.value = (result.redactCustom || []).join("\n");
    }
    toast(patch.redactSecrets === false ? "已关闭请求脱敏" : "请求脱敏设置已更新");
  } catch (error) {
    toast(error.message || "设置失败", true);
  } finally {
    for (const node of [secretsBox, personalBox, allowlist, custom, ...ruleBoxes]) {
      if (node) node.disabled = false;
    }
    state.redactPending = false;
  }
}
$("#redact-secrets").addEventListener("change", (event) => saveRedact({ redactSecrets: event.target.checked }));
$("#redact-personal").addEventListener("change", (event) => saveRedact({ redactPersonal: event.target.checked }));
for (const box of $$("#redact-details [data-redact-rule]")) {
  box.addEventListener("change", (event) => {
    saveRedact({ redactRules: { [event.target.dataset.redactRule]: event.target.checked } });
  });
}
const lines = (value) => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
for (const field of [$("#redact-allowlist"), $("#redact-custom")]) {
  field?.addEventListener("change", () => {
    saveRedact({
      redactAllowlist: lines($("#redact-allowlist").value),
      redactCustom: lines($("#redact-custom").value)
    });
  });
}

$("#theme-seg").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-theme-mode]");
  if (!button) return;
  const mode = button.dataset.themeMode;
  if (!THEME_MODES.includes(mode) || mode === themeMode) return;
  themeMode = mode;
  try { localStorage.setItem("lane.themeMode", mode); } catch {}
  applyTheme();
});
// While "system" is selected, the OS flipping between light and dark should
// move the page with it (the native window chrome follows through main).
systemTheme.addEventListener("change", () => {
  if (themeMode === "system") applyTheme({ notify: false });
});
$("#autostart").addEventListener("change", async (event) => {
  state.autostartPending = true;
  try {
    await command("autostart", { enabled: event.target.checked },
      event.target.checked ? "已开启登录启动" : "已关闭登录启动");
  } finally {
    state.autostartPending = false;
  }
});

// The gateway port only takes effect on a restart: the listen call happens
// once, at start. The note spells that out, so a saved port that seems to
// do nothing does not read as a bug.
function gatewayNote(text, error = false) {
  const node = $("#gateway-port-note");
  node.hidden = !text;
  node.textContent = text || "";
  node.classList.toggle("error", error);
}
$("#gateway-port-save").addEventListener("click", async () => {
  const port = Number($("#gateway-port").value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    gatewayNote("端口需为 1024–65535 之间的整数", true);
    return;
  }
  const button = $("#gateway-port-save");
  button.disabled = true;
  try {
    const result = await window.lane.saveGatewaySettings({ port });
    if (!result.changed) {
      gatewayNote(`当前就是端口 ${port}，无需保存`);
      return;
    }
    const failures = result.failures || [];
    const agents = failures.length
      ? `${failures.length} 个客户端配置未能更新（${failures.map((f) => `${AGENT_SHORT[f.agent] || f.agent}：${f.message}`).join("；")}），重启后它们仍会连旧端口`
      : result.rewritten?.length
        ? `已同步更新接入配置：${result.rewritten.join("、")}`
        : "当前没有已接入的 Agent，无需改写";
    const autostart = result.autostartError
      ? ` 登录时启动项也未能更新：${result.autostartError}。`
      : "";
    gatewayNote(`已保存。重启 Lane 后生效，新地址 127.0.0.1:${result.port}。${agents}。${autostart}`, failures.length > 0 || result.autostartError);
    toast(
      failures.length || result.autostartError
        ? `端口已保存为 ${result.port}，但有配置未同步，请查看下方说明`
        : `网关端口已保存为 ${result.port}`,
      failures.length > 0 || Boolean(result.autostartError)
    );
  } catch (error) {
    gatewayNote(error.message || "保存失败", true);
  } finally {
    button.disabled = false;
  }
});
