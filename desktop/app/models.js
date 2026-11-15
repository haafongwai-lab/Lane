import { $ } from "./util.js";
import { esc, modelStatus } from "../format.js";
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
    list.innerHTML = '<div class="empty">登录账号后可读取模型目录。</div>';
    return;
  }
  // A live search narrows what the page shows without touching the allowlist.
  const modelSearchEl = $("#model-search");
  const search = String((modelSearchEl?.value || "").trim()).toLowerCase();
  // New entries are `provider:id`; a legacy bare id still matches every
  // provider, which is exactly how models.json behaves before migration.
  const enabled = new Set([
    ...(Array.isArray(gate?.enabledKeys) ? gate.enabledKeys : []),
    ...(Array.isArray(gate?.enabledIds) ? gate.enabledIds : [])
  ]);
  const visible = search
    ? rowsData.filter((model) =>
      String(model.name || model.id).toLowerCase().includes(search)
      || String(model.id).toLowerCase().includes(search))
    : rowsData;
  const count = $("#model-count");
  if (count) count.textContent = gate?.corrupt
    ? "模型配置损坏，暂按未添加处理"
    : search ? `${visible.length} / ${rowsData.length}` : `${rowsData.length} 个模型`;
  list.innerHTML = visible.map((model) => {
    const status = modelStatus(model, freeAllowance);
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
    return `
    <div class="model-row">
      <div class="model-name">${esc(model.name || model.id)}${qualified ? `<code class="model-qualified" data-tip="Trae 等上游与 WorkBuddy 有同名模型，用前缀区分">${esc(qualified)}</code>` : ""}</div>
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
    list.innerHTML = '<div class="empty">没有匹配「' + esc(search) + '」的模型。</div>';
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

// The search box narrows the page's model rows; the allowlist is untouched.
const modelSearchEl = $("#model-search");
modelSearchEl.addEventListener("input", () => {
  // The status snapshot from a follower attached to an older gateway may not
  // carry `catalogue`; fall back to the models list it did send instead of
  // making a search keystroke blank the page.
  renderModels(state.snapshot?.catalogue || state.snapshot?.models || [], state.snapshot?.freeAllowance || null, state.snapshot?.modelGate || null);
});
