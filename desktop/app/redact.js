import { $, $$ } from "./util.js";
import { esc } from "../format.js";
import { state } from "./state.js";
import { toast } from "./shared.js";

// ---- 脱敏: live feed + rules ----------------------------------------------
//
// The page reads a masked snapshot when it opens and then appends pushed rows
// as requests happen. A row never carries a value: "显示原文" is a separate
// IPC round trip that returns one string to this renderer and nothing else.
// Leaving the page hides every revealed value; the feed itself stayed masked.

const RULE_LABELS = {
  api_key: "API Key",
  password: "密码 / 密钥",
  bearer: "Bearer",
  jwt: "JWT",
  private_key: "私钥",
  email: "邮箱",
  phone: "手机号",
  id_card: "身份证",
  bank_card: "银行卡",
  address: "地址",
  custom: "自定义词",
  secret: "密钥"
};

let rows = [];
let total = 0;
let readOnly = false;
let paused = false;
let pendingRows = [];
let unsubscribe = null;
let pollTimer = null;
let settingsPending = false;

function note(text) {
  const node = $("#redact-feed-note");
  if (!node) return;
  node.hidden = !text;
  node.textContent = text || "";
}

function updateCount() {
  const count = $("#redact-feed-count");
  if (count) count.textContent = `本次 ${total} 处`;
  const mode = $("#redact-feed-mode");
  if (mode && !paused) mode.textContent = readOnly ? "跟随网关" : "实时";
  const clear = $("#redact-clear");
  if (clear) clear.disabled = readOnly;
}

function rowHtml(row) {
  const when = row?.at
    ? new Date(row.at).toLocaleTimeString("zh-CN", { hour12: false })
    : "";
  const source = esc(row?.source || "unknown");
  const path = esc(row?.path || "请求");
  if (row?.kind === "restore") {
    return `<div class="feed-row restore">
      <span class="feed-time">${esc(when)}</span>
      <span class="feed-badge restore">还原</span>
      <span class="feed-source">${source}</span>
      <code class="feed-path">${path || "回复"}</code>
      <span class="feed-preview">${esc(row.preview)}</span>
      <span class="feed-note">← 已还给客户端</span>
    </div>`;
  }
  if (row?.kind === "reveal") {
    return `<div class="feed-row reveal">
      <span class="feed-time">${esc(when)}</span>
      <span class="feed-badge reveal">揭示</span>
      <span class="feed-source">${source}</span>
      <span class="feed-preview">${esc(row.preview)}</span>
    </div>`;
  }
  const rule = RULE_LABELS[row?.rule] || row?.rule || "敏感内容";
  return `<div class="feed-row">
    <span class="feed-time">${esc(when)}</span>
    <span class="feed-badge">${esc(rule)}</span>
    <span class="feed-source">${source}</span>
    <code class="feed-path">${path}</code>
    <span class="feed-preview" data-preview="${esc(row.preview)}">${esc(row.preview)}</span>
    <span class="feed-length">${Number(row.length) || 0} 字符</span>
    <button type="button" class="text-button feed-reveal" data-feed-reveal="${esc(row.id)}">显示原文</button>
  </div>`;
}

function renderFeed() {
  const list = $("#redact-feed");
  if (!list) return;
  if (!rows.length) {
    list.innerHTML = '<div class="feed-empty" id="redact-empty">还没有脱敏记录。在问答里发一句带密钥的话试试。</div>';
  } else {
    list.innerHTML = rows.map(rowHtml).join("");
  }
  updateCount();
}

function appendRows(incoming) {
  const list = $("#redact-feed");
  if (!list || !incoming.length) return;
  $("#redact-empty")?.remove();
  list.insertAdjacentHTML("beforeend", incoming.map(rowHtml).join(""));
  for (const row of incoming) {
    rows.push(row);
    total += 1;
  }
  // The gateway ring is bounded at 200; mirror the cap so a long-lived page
  // does not grow a DOM far larger than the buffer it reflects.
  while (rows.length > 200) {
    rows.shift();
    list.firstElementChild?.remove();
  }
  updateCount();
}

function applySnapshot(snapshot) {
  rows = Array.isArray(snapshot?.rows) ? snapshot.rows.slice() : [];
  total = Number(snapshot?.total) || rows.length;
  readOnly = snapshot?.readOnly === true;
  pendingRows = [];
  note(snapshot?.error ? `读取流水失败：${snapshot.error}` : "");
  if (readOnly) note("跟随模式：流水来自正在服务请求的另一个 Lane 进程，只读，且无法显示原文。");
  // A follower repaints from a poll every second. While paused, keep the rows
  // we fetched but leave the surface alone, exactly as a pushed row does.
  if (!paused) renderFeed();
  else updateCount();
}

async function loadFeed({ quiet = false } = {}) {
  try {
    applySnapshot(await window.lane.redactionFeed());
  } catch (error) {
    if (!quiet) note(error.message || "读取脱敏流水失败");
  }
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

function startPollingIfFollower() {
  stopPolling();
  // A follower owns no provider, so it receives no push events; its rows live
  // in the owner's process and are read over the same read-only route the
  // other follower reads use. One second is the plan's cadence and cheap:
  // the snapshot only contains masked rows.
  if (state.snapshot?.ownsGateway !== false) return;
  pollTimer = setInterval(() => loadFeed({ quiet: true }), 1000);
}

function setPaused(value) {
  paused = Boolean(value);
  const button = $("#redact-pause");
  if (button) button.textContent = paused ? "继续" : "暂停";
  const mode = $("#redact-feed-mode");
  if (mode) mode.textContent = paused ? "已暂停" : readOnly ? "跟随网关" : "实时";
  if (!paused && pendingRows.length) {
    const next = pendingRows;
    pendingRows = [];
    appendRows(next);
  } else if (!paused) {
    // A follower's paused snapshots were stored without repainting; resuming
    // is the point where the latest one becomes visible.
    renderFeed();
  }
}

async function revealRow(button) {
  const id = button.dataset.feedReveal;
  if (!id) return;
  const preview = button.closest(".feed-row")?.querySelector(".feed-preview");
  if (!preview) return;
  if (button.dataset.revealed === "1") {
    preview.textContent = preview.dataset.preview || preview.textContent;
    preview.classList.remove("revealed");
    button.dataset.revealed = "0";
    button.textContent = "显示原文";
    return;
  }
  button.disabled = true;
  try {
    const result = await window.lane.redactionReveal(id);
    if (!result?.ok) {
      toast(result?.message || "无法显示原文", true);
      return;
    }
    preview.textContent = String(result.value ?? "");
    preview.classList.add("revealed");
    button.dataset.revealed = "1";
    button.textContent = "隐藏原文";
  } catch (error) {
    toast(error.message || "无法显示原文", true);
  } finally {
    button.disabled = false;
  }
}

// ---- settings form ---------------------------------------------------------

function applySettings(settings) {
  const secrets = $("#redact-secrets");
  if (secrets) secrets.checked = settings?.redactSecrets !== false;
  const personal = $("#redact-personal");
  if (personal) personal.checked = settings?.redactPersonal !== false;
  for (const box of $$("#view-redact [data-redact-rule]")) {
    box.checked = settings?.redactRules?.[box.dataset.redactRule] !== false;
  }
  const allowlist = $("#redact-allowlist");
  if (allowlist && document.activeElement !== allowlist) {
    allowlist.value = (settings?.redactAllowlist || []).join("\n");
  }
  const custom = $("#redact-custom");
  if (custom && document.activeElement !== custom) {
    custom.value = (settings?.redactCustom || []).join("\n");
  }
}

async function loadSettings() {
  if (settingsPending) return;
  try {
    applySettings(await window.lane.gatewaySettings());
  } catch (error) {
    note(error.message || "读取脱敏设置失败");
  }
}

const lines = (value) => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

async function saveRedact(patch) {
  if (settingsPending) return;
  settingsPending = true;
  const controls = [
    $("#redact-secrets"),
    $("#redact-personal"),
    $("#redact-allowlist"),
    $("#redact-custom"),
    ...$$("#view-redact [data-redact-rule]")
  ].filter(Boolean);
  for (const node of controls) node.disabled = true;
  try {
    const result = await window.lane.redactSettings(patch);
    applySettings(result);
    const off = patch.redactSecrets === false;
    toast(off ? "已关闭请求脱敏" : "脱敏设置已更新");
  } catch (error) {
    toast(error.message || "设置失败", true);
    await loadSettings();
  } finally {
    for (const node of controls) node.disabled = false;
    settingsPending = false;
  }
}

// ---- lifecycle -------------------------------------------------------------

export function redactOnEnter() {
  loadFeed();
  loadSettings();
  if (!unsubscribe) {
    unsubscribe = window.lane.onRedaction?.((event) => {
      if (!event) return;
      if (event.type === "reset") {
        rows = [];
        total = 0;
        pendingRows = [];
        renderFeed();
        return;
      }
      const incoming = Array.isArray(event.rows) ? event.rows : [];
      if (!incoming.length) return;
      if (paused) {
        pendingRows.push(...incoming);
        updateCount();
        return;
      }
      appendRows(incoming);
    }) || null;
  }
  startPollingIfFollower();
}

export function redactOnLeave() {
  stopPolling();
  unsubscribe?.();
  unsubscribe = null;
  if (paused) setPaused(false);
  // A revealed value is a deliberate, temporary look. Leaving the page puts
  // every preview back to its mask; a later visit starts from the snapshot.
  for (const node of $$("#redact-feed .feed-preview.revealed")) {
    node.textContent = node.dataset.preview || "••••";
    node.classList.remove("revealed");
  }
  for (const button of $$("#redact-feed [data-revealed='1']")) {
    button.dataset.revealed = "0";
    button.textContent = "显示原文";
  }
}

$("#redact-feed")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-feed-reveal]");
  if (button) revealRow(button);
});

$("#redact-pause")?.addEventListener("click", () => setPaused(!paused));

$("#redact-clear")?.addEventListener("click", async () => {
  try {
    const result = await window.lane.redactionClear();
    if (!result?.ok) {
      toast(result?.message || "清空失败", true);
      return;
    }
    rows = [];
    total = 0;
    pendingRows = [];
    renderFeed();
  } catch (error) {
    toast(error.message || "清空失败", true);
  }
});

$("#redact-secrets")?.addEventListener("change", (event) => saveRedact({ redactSecrets: event.target.checked }));
$("#redact-personal")?.addEventListener("change", (event) => saveRedact({ redactPersonal: event.target.checked }));
for (const box of $$("#view-redact [data-redact-rule]")) {
  box.addEventListener("change", (event) => {
    saveRedact({ redactRules: { [event.target.dataset.redactRule]: event.target.checked } });
  });
}
for (const field of [$("#redact-allowlist"), $("#redact-custom")]) {
  field?.addEventListener("change", () => {
    saveRedact({
      redactAllowlist: lines($("#redact-allowlist").value),
      redactCustom: lines($("#redact-custom").value)
    });
  });
}
