import { $ } from "./util.js";
import { esc, modelStatus, modelMatches } from "../format.js";
import { maskName, compact, creditRate, toast } from "./shared.js";
import { state } from "./state.js";
import { refresh } from "../app.js";

// ---- models ----------------------------------------------------------------

export function renderModels(models, freeAllowance = null, gate = null) {
  const list = $("#model-list");
  // Both pages share one mask switch; each keeps its own button in step.
  const maskButton = $("#model-mask");
  if (maskButton) {
    maskButton.textContent = state.accountMasked ? "显示" : "打码";
    maskButton.setAttribute("aria-pressed", String(state.accountMasked));
    maskButton.classList.toggle("on", state.accountMasked);
  }
  // The page shows the FULL upstream catalogue so every model can be added
  // or removed; `models` is the agent-facing subset the gateway serves.
  const rowsData = Array.isArray(models) && models.length ? models : [];
  if (!rowsData.length) {
    // An unreadable account store is not a signed-out one: saying "sign in"
    // sent the user to a login that was already done, while the real fault
    // (a locked accounts.json) cleared itself on the next poll.
    list.innerHTML = state.snapshot?.providerUnavailable
      ? '<div class="empty">账号数据暂时无法读取，模型目录未更新（稍后自动重试）。</div>'
      : '<div class="empty">登录账号后可读取模型目录。</div>';
    return;
  }
  // A live search narrows what the page shows without touching the allowlist.
  const modelSearchEl = $("#model-search");
  const search = String((modelSearchEl?.value || "").trim()).toLowerCase();
  // The three column filters read their own controls, so the page always
  // re-renders to what the user selected rather than to a stale module copy.
  const providerFilter = $("#model-provider-filter")?.dataset.value || "all";
  const contextFilter = $("#model-context-filter")?.dataset.value || "900k";
  const statusFilter = $("#model-status-filter")?.dataset.value || "free";
  // New entries are `provider:id`; a legacy bare id still matches every
  // provider, which is exactly how models.json behaves before migration.
  const enabled = new Set([
    ...(Array.isArray(gate?.enabledKeys) ? gate.enabledKeys : []),
    ...(Array.isArray(gate?.enabledIds) ? gate.enabledIds : [])
  ]);
  // Status is computed once per model: the filter and the row must agree on
  // what "免费可用" means, and recomputing it in two places invites drift.
  const rows = rowsData.map((model) => ({ model, status: modelStatus(model, freeAllowance) }));
  const visibleRows = rows.filter(({ model, status }) =>
    modelMatches(model, status, {
      search, provider: providerFilter, context: contextFilter, state: statusFilter
    }));
  const visible = visibleRows.map((row) => row.model);
  const filtered = Boolean(search) || providerFilter !== "all" || contextFilter !== "all" || statusFilter !== "all";
  // A filter that is doing something says so in its own colour, so a short
  // list is never mistaken for a broken catalogue.
  for (const [selector, value] of [
    ["#model-provider-filter", providerFilter],
    ["#model-context-filter", contextFilter],
    ["#model-status-filter", statusFilter]
  ]) {
    const el = $(selector);
    if (el) el.dataset.active = String(value !== "all");
  }
  const count = $("#model-count");
  if (count) count.textContent = gate?.corrupt
    ? "模型配置损坏，暂按未添加处理"
    : filtered ? `${visible.length} / ${rowsData.length}` : `${rowsData.length} 个模型`;
  list.innerHTML = visibleRows.map(({ model, status }) => {
    const provider = String(model.owned_by || model.provider || "workbuddy");
    const on = enabled.has(String(model.id)) || enabled.has(`${provider}:${model.id}`);
    // A switch in flight keeps its own state: the poll re-renders from the
    // last snapshot, and the old enabled-set would visibly snap the switch
    // back between the click and its reply.
    const pending = state.modelPending.get(`${provider}:${model.id}`);
    // The source column names the account that serves the model. With
    // several accounts live one id can come from more than one of them, and
    // that is exactly what the user has to see to choose between them.
    // Account labels are masked on the same switch the accounts page uses: a
    // screenshot is a screenshot wherever it is taken, and one column showing
    // real names while another hides them is the kind of half-measure that
    // leaks a name anyway. The `+N` count is not a name, so it stays.
    const ownerName = (value) => (state.accountMasked ? maskName(value) : value);
    const owner = model.ownerLabel
      ? `${ownerName(model.ownerLabel)}${model.sharedWith?.length ? ` +${model.sharedWith.length}` : ""}`
      : (model.owned_by || "upstream");
    const ownerTip = model.sharedWith?.length
      ? `同一模型还来自：${model.sharedWith.map((item) => ownerName(item.ownerLabel)).join("、")}`
      : "";
    // The plain name is what the upstream calls the model; the namespaced id
    // is Lane's, and only worth showing when it differs.
    const qualified = model.bareId && model.id !== model.bareId ? model.id : "";
    // WorkBuddy's own modelTiers badge tells a Pro-only model from a
    // subscription-priority one. Keep it beside the name, not in the status
    // column: the badge is an access label, not a usable/occupied verdict.
    const tier = model.tier?.text
      ? `<span class="model-tier ${esc(model.tier.tone || "priority")}"${model.tier.tip ? ` data-tip="${esc(model.tier.tip)}"` : ""}>${esc(model.tier.text)}</span>`
      : "";
    return `
    <div class="model-row">
      <div class="model-name"><span class="model-label">${esc(model.name || model.id)}</span>${qualified ? `<code class="model-qualified" data-tip="Trae 等上游与 WorkBuddy 有同名模型，用前缀区分">${esc(qualified)}</code>` : ""}${tier}</div>
      <span>${model.context ? `${compact(model.context)} tokens` : "—"}</span>
      <span class="credit-rate">${creditRate(model)}</span>
      <code${ownerTip ? ` data-tip="${esc(ownerTip)}"` : ""}>${esc(owner)}</code>
      <span class="model-status${status.tone ? ` ${status.tone}` : ""}"${status.title ? ` data-tip="${esc(status.title)}"` : ""}>${esc(status.text)}${status.hint ? `<small>${esc(status.hint)}</small>` : ""}</span>
      <label class="model-switch" data-tip="${on ? "移除后 Agent 不再读取该模型" : "添加后 Agent 才能读取该模型"}">
        <input type="checkbox" data-model-add="${esc(model.id)}" data-model-provider="${esc(provider)}"${pending !== undefined ? (pending ? " checked" : "") : (on ? " checked" : "")}>
        <span></span>
      </label>
    </div>`;
  }).join("");
  if (!visible.length) {
    // A filter that hides everything is not an empty catalogue: say which
    // state produced the empty page instead of claiming the search found
    // nothing when no search is even running.
    list.innerHTML = filtered
      ? '<div class="empty">没有符合当前筛选条件的模型。</div>'
      : '<div class="empty">登录账号后可读取模型目录。</div>';
  }
}

// The per-model 添加/移除 switch: only added models are served to agents.
$("#model-list").addEventListener("change", async (event) => {
  const box = event.target.closest("input[data-model-add]");
  if (!box) return;
  box.disabled = true;
  const pendingKey = `${box.dataset.modelProvider || ""}:${box.dataset.modelAdd}`;
  state.modelPending.set(pendingKey, box.checked);
  try {
    await window.lane.setModel(box.dataset.modelAdd, box.checked, box.dataset.modelProvider || "");
    toast(box.checked ? `已添加 ${box.dataset.modelAdd}，Agent 可以读取` : `已移除 ${box.dataset.modelAdd}，Agent 不再读取`);
  } catch (error) {
    toast(`操作失败：${error.message}`, true);
    state.modelPending.delete(pendingKey);
    box.checked = !box.checked;
  } finally {
    state.modelPending.delete(pendingKey);
    box.disabled = false;
    refresh({ quiet: true });
  }
});

// The search box and the three column filters narrow the page's model rows;
// the allowlist and the catalogue are untouched.
function rerenderModels() {
  // The status snapshot from a follower attached to an older gateway may not
  // carry `catalogue`; fall back to the models list it did send instead of
  // making a keystroke blank the page.
  renderModels(state.snapshot?.catalogue || state.snapshot?.models || [], state.snapshot?.freeAllowance || null, state.snapshot?.modelGate || null);
}

const modelSearchEl = $("#model-search");
modelSearchEl.addEventListener("input", rerenderModels);

// The 上游 / 上下文 / 状态 filters are the app's own menus (.dsh-select), not
// native selects: each keeps its choice on the wrapper's data-value and paints
// its own label, so a status poll re-rendering the list does not close the menu
// under the user's pointer.
const MODEL_FILTERS = [
  {
    root: "#model-provider-filter", trigger: "#model-provider-trigger",
    menu: "#model-provider-menu", label: "#model-provider-label",
    titles: {
      all: "模型：全部上游",
      workbuddy: "模型：WorkBuddy",
      trae: "模型：Trae",
      qoder: "模型：Qoder",
      codearts: "模型：CodeArts"
    }
  },
  {
    root: "#model-context-filter", trigger: "#model-context-trigger",
    menu: "#model-context-menu", label: "#model-context-label",
    titles: { all: "上下文：全部", "900k": "上下文：大于 900K" }
  },
  {
    root: "#model-status-filter", trigger: "#model-status-trigger",
    menu: "#model-status-menu", label: "#model-status-label",
    titles: { all: "状态：全部", free: "状态：免费可用" }
  }
];

function paintFilter(spec) {
  const root = $(spec.root);
  const value = root?.dataset.value || "all";
  for (const item of $(spec.menu)?.querySelectorAll("[data-value]") || []) {
    item.setAttribute("aria-checked", String(item.dataset.value === value));
  }
  const label = $(spec.label);
  if (label) label.textContent = spec.titles[value] || spec.titles.all;
  if (root) root.dataset.active = String(value !== "all");
}

function closeFilter(spec) {
  const menu = $(spec.menu);
  if (menu) menu.hidden = true;
  $(spec.trigger)?.setAttribute("aria-expanded", "false");
  syncMenuOverflow();
}

// The panel clips its rows to its rounded corners, which also cut a filter
// menu taller than the room below the header. Lift the clip only while one is
// open, so the whole menu is visible and the rows keep their corners.
function syncMenuOverflow() {
  const anyOpen = MODEL_FILTERS.some((spec) => {
    const menu = $(spec.menu);
    return menu && !menu.hidden;
  });
  document.querySelector(".models-panel")?.classList.toggle("menus-open", anyOpen);
}

for (const spec of MODEL_FILTERS) {
  $(spec.trigger)?.addEventListener("click", (event) => {
    event.stopPropagation();
    const menu = $(spec.menu);
    const open = menu.hidden;
    // Only one filter menu at a time: two open menus cover the same rows.
    for (const other of MODEL_FILTERS) if (other !== spec) closeFilter(other);
    menu.hidden = !open;
    menu.classList.remove("above");
    if (open) {
      // A menu that would run past the window opens upward instead of being
      // cut by the viewport — the same rule the settings sheet's menu uses.
      const trigger = $(spec.trigger);
      const room = window.innerHeight - trigger.getBoundingClientRect().bottom;
      if (room < menu.offsetHeight + 14) menu.classList.add("above");
      menu.querySelector('[aria-checked="true"]')?.focus?.();
    }
    $(spec.trigger).setAttribute("aria-expanded", String(open));
    syncMenuOverflow();
  });
  $(spec.menu)?.addEventListener("click", (event) => {
    const item = event.target.closest("[data-value]");
    if (!item) return;
    $(spec.root).dataset.value = item.dataset.value;
    closeFilter(spec);
    paintFilter(spec);
    rerenderModels();
  });
}

document.addEventListener("click", (event) => {
  for (const spec of MODEL_FILTERS) {
    const menu = $(spec.menu);
    if (!menu || menu.hidden) continue;
    if (event.target.closest(spec.root)) continue;
    closeFilter(spec);
  }
});

for (const spec of MODEL_FILTERS) paintFilter(spec);
