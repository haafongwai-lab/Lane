import { $ } from "./util.js";
import { startRecording, transcribe, SPEECH_LANGUAGES } from "./speech.js";
import { esc } from "../format.js";
import { compact, toast } from "./shared.js";
import { state } from "./state.js";
import { renderMarkdown, upgradeMath } from "./markdown.js";
import {
  createSession, normalizeSession, getVisiblePath, appendBranch,
  selectVersion, buildVersions, getMessage, touchSession
} from "./chat-branches.js";

// ---- 问答 -----------------------------------------------------------------
//
// Lane's own console. The look follows DSH's chat: the assistant's text flows
// without a bubble, the user's words sit in a soft bubble on the right, and the
// composer is a floating card docked at the bottom. The page scrolls as one -
// there is no scrollbar of its own inside the transcript.
//
// Two sets of limits live here rather than in the page's markup: the context
// kept between turns (so a long conversation does not blow the model's window)
// and the send cadence. The tool-loop budgets (rounds, tokens, time) are
// enforced in the main process, where the loop actually runs.

const CHAT_MIN_GAP_MS = 2000;
// The answer and the carried context are both 128k. They were 32768 and 6000,
// which cut long answers short and threw away most of a conversation the
// models can hold: every model in the pool advertises a 960k-1M window, so a
// 128k working set is comfortable and leaves room for the prompt.
const CHAT_MAX_TOKENS = 131072;
const CHAT_CONTEXT_TOKEN_CEILING = 131072;
const CHAT_DEFAULT_HISTORY_TURNS = 40;

// Conversations live as session trees (desktop/app/chat-branches.js) and are
// persisted per turn's end through lane:chat-store; the transcript renders
// the active session's visible path. `session` is null until the first turn
// of a fresh panel — a session record is minted on first send, the way the
// reference demo does.
let chatSessions = [];
let activeSessionId = "";
let session = null;
let chatBusy = false;
let chatLastSentAt = 0;
let chatCurrentId = "";
let chatSelectedModel = "";
let chatModelsKey = "";
let chatPrefs = null;
let chatMcpServers = [];
let chatMcpKey = "";

const CHAT_CHECK_SVG = '<svg viewBox="0 0 14 14" width="14" height="14" fill="none" aria-hidden="true"><path d="M3 7.5l2.5 2.5L11 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// ---- sessions --------------------------------------------------------------
// Loaded once per panel open; the store file is the durable copy and these
// records are the working set. `session` stays null until a turn is sent —
// an empty panel is not a session record yet.
let sessionsLoaded = false;

export async function loadChatSessions() {
  if (sessionsLoaded) return;
  sessionsLoaded = true;
  let store = null;
  try { store = await window.lane.chatStore({ op: "load" }); } catch {}
  chatSessions = (store?.sessions || []).map(normalizeSession);
  activeSessionId = String(store?.activeId || "");
  if (!chatSessions.some((s) => s.id === activeSessionId)) {
    activeSessionId = chatSessions[0]?.id || "";
  }
  session = chatSessions.find((s) => s.id === activeSessionId) || null;
  renderTranscript();
  renderSessionBar();
}

function ensureSession() {
  if (session) return session;
  session = createSession({});
  chatSessions.unshift(session);
  activeSessionId = session.id;
  return session;
}

function persistSession() {
  if (!session) return;
  window.lane.chatStore({ op: "save", session }).catch(() => {});
}

function switchSession(id) {
  if (chatBusy || !id || id === activeSessionId) return;
  const target = chatSessions.find((s) => s.id === id);
  if (!target) return;
  activeSessionId = id;
  session = target;
  window.lane.chatStore({ op: "select", id }).catch(() => {});
  renderTranscript();
  renderSessionBar();
}

function newChatSession() {
  if (chatBusy) return;
  // A current session that never got a turn is simply abandoned; a real one
  // stays in the list and a fresh empty transcript opens.
  activeSessionId = "";
  session = null;
  renderTranscript();
  renderSessionBar();
  $("#chat-input")?.focus();
}

async function deleteSessionById(id) {
  if (!confirm("删除这个会话？全部消息将一并删除。")) return;
  const result = await window.lane.chatStore({ op: "remove", id }).catch(() => null);
  chatSessions = chatSessions.filter((s) => s.id !== id);
  if (activeSessionId === id) {
    activeSessionId = result?.activeId || chatSessions[0]?.id || "";
    session = chatSessions.find((s) => s.id === activeSessionId) || null;
    renderTranscript();
  }
  renderSessionBar();
  toast("会话已删除");
}

async function renameSessionById(id, title) {
  const record = chatSessions.find((s) => s.id === id);
  if (!record) return;
  const clean = String(title || "").trim().slice(0, 80);
  if (!clean) return;
  const renamed = await window.lane.chatStore({ op: "rename", id, title: clean }).catch(() => null);
  if (!renamed) { toast("重命名失败", true); return; }
  record.title = renamed.title;
  record.titleManual = true;
  renderSessionBar();
}

function sessionTitle(s) {
  return s.title || `新对话 · ${new Date(s.createdAt).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })}`;
}

// Today / yesterday / this week / earlier, newest first — the demo's grouping,
// reduced to the four buckets a short list needs.
function sessionGroups(list, now = Date.now()) {
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  const buckets = [["今天", []], ["昨天", []], ["7 天内", []], ["更早", []]];
  for (const s of [...list].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (s.updatedAt >= dayStart.getTime()) buckets[0][1].push(s);
    else if (s.updatedAt >= dayStart.getTime() - day) buckets[1][1].push(s);
    else if (s.updatedAt >= dayStart.getTime() - 7 * day) buckets[2][1].push(s);
    else buckets[3][1].push(s);
  }
  return buckets.filter(([, items]) => items.length);
}

function renderSessionBar() {
  const label = $("#chat-session-label");
  if (label) label.textContent = session ? sessionTitle(session) : "新对话";
  const button = $("#chat-sessions-button");
  if (button) button.disabled = chatBusy;
  const newButton = $("#chat-new");
  if (newButton) newButton.disabled = chatBusy;
  const menu = $("#chat-sessions-menu");
  if (menu && !menu.hidden) renderSessionMenu();
}

function renderSessionMenu() {
  const host = $("#chat-sessions-groups");
  if (!host) return;
  const groups = sessionGroups(chatSessions);
  host.innerHTML = groups.length
    ? groups.map(([label, items]) => `
      <div class="chat-menu-group">
        <div class="chat-menu-group-title">${esc(label)}</div>
        ${items.map((s) => {
          const on = s.id === activeSessionId;
          const title = esc(sessionTitle(s));
          const locked = chatBusy ? " disabled" : "";
          return `<div class="chat-session-row${on ? " selected" : ""}">
            <button type="button" class="chat-session-open" data-session="${esc(s.id)}" data-tip="${title}"${locked}>${title}</button>
            <span class="chat-session-tools">
              <button type="button" class="chat-action" data-session-rename="${esc(s.id)}"${locked}>重命名</button>
              <button type="button" class="chat-action" data-session-remove="${esc(s.id)}"${locked}>删除</button>
            </span>
          </div>`;
        }).join("")}
      </div>`).join("")
    : '<div class="chat-menu-group"><div class="chat-model-none">还没有历史会话</div></div>';
}

function chatMenuSessions(open) {
  const menu = $("#chat-sessions-menu");
  const button = $("#chat-sessions-button");
  if (!menu || !button) return;
  menu.hidden = !open;
  button.setAttribute("aria-expanded", String(Boolean(open)));
  if (open) renderSessionMenu();
}

function startSessionRename(id, anchor) {
  const row = anchor.closest(".chat-session-row");
  if (!row || row.querySelector(".chat-session-edit")) return;
  const record = chatSessions.find((s) => s.id === id);
  if (!record) return;
  // The row is in renaming mode: its 重命名/删除 tools hide (they mean
  // nothing mid-rename) and the field takes the whole width.
  row.classList.add("renaming");
  const open = row.querySelector(".chat-session-open");
  const editor = document.createElement("input");
  editor.type = "text";
  editor.className = "chat-session-edit";
  editor.value = record.title || "";
  editor.maxLength = 80;
  open.replaceWith(editor);
  editor.focus();
  editor.select();
  let done = false;
  const commit = () => {
    if (done) return;
    done = true;
    renameSessionById(id, editor.value).then(() => renderSessionMenu());
  };
  const cancel = () => {
    if (done) return;
    done = true;
    renderSessionMenu();
  };
  editor.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); commit(); }
    else if (event.key === "Escape") { event.preventDefault(); cancel(); }
  });
  editor.addEventListener("blur", commit);
  editor.addEventListener("click", (event) => event.stopPropagation());
}

$("#chat-sessions-button")?.addEventListener("click", (event) => {
  event.stopPropagation();
  chatMenuSessions($("#chat-sessions-menu")?.hidden);
});
$("#chat-new")?.addEventListener("click", newChatSession);
document.addEventListener("click", (event) => {
  const open = event.target.closest("[data-session]");
  if (open) { switchSession(open.dataset.session); chatMenuSessions(false); return; }
  const rename = event.target.closest("[data-session-rename]");
  if (rename) { startSessionRename(rename.dataset.sessionRename, rename); return; }
  const remove = event.target.closest("[data-session-remove]");
  if (remove) { deleteSessionById(remove.dataset.sessionRemove); return; }
  if (!event.target.closest("#chat-sessions")) chatMenuSessions(false);
});
$("#chat-export")?.addEventListener("click", async () => {
  const result = await window.lane.chatExport().catch(() => null);
  if (result?.saved) toast(`已导出 ${result.count} 个会话`);
});
$("#chat-import")?.addEventListener("click", async () => {
  const result = await window.lane.chatImport().catch(() => null);
  if (!result) { toast("导入失败", true); return; }
  if (!result.read) {
    if (result.error) toast(result.error, true);
    return;
  }
  if (!confirm(`导入 ${result.sessions.length} 个会话？当前的全部会话记录将被替换。`)) return;
  const store = await window.lane.chatStore({
    op: "replace", sessions: result.sessions, activeId: String(result.activeId || "")
  }).catch(() => null);
  if (!store) { toast("导入失败", true); return; }
  chatSessions = (store.sessions || []).map(normalizeSession);
  activeSessionId = String(store.activeId || "");
  if (!chatSessions.some((s) => s.id === activeSessionId)) activeSessionId = chatSessions[0]?.id || "";
  session = chatSessions.find((s) => s.id === activeSessionId) || null;
  renderTranscript();
  renderSessionBar();
  toast(`已导入 ${chatSessions.length} 个会话`);
});

function chatModelList() {
  return (state.snapshot?.models || []).filter((model) => model && model.id);
}

function chatRoughTokens(text) {
  const s = String(text || "");
  const cjk = (s.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  return Math.ceil(cjk + (s.length - cjk) / 4);
}

// The picker lists the enabled models (the same allowlist the agents read).
export function renderChatModels() {
  const label = $("#chat-model-label");
  const button = $("#chat-model-button");
  const menu = $("#chat-model-menu");
  if (!label || !button || !menu) return;
  const models = chatModelList();
  if (!models.some((m) => m.id === chatSelectedModel)) chatSelectedModel = models[0]?.id || "";
  const current = models.find((m) => m.id === chatSelectedModel);
  label.textContent = current ? (current.name || current.id) : (models.length ? "选择模型" : "无可用模型");
  button.disabled = !models.length || chatBusy;

  const key = `${models.map((m) => `${m.id}:${m.name || ""}`).join("|")}#${chatSelectedModel}`;
  if (key !== chatModelsKey) {
    chatModelsKey = key;
    menu.innerHTML = models.length
      ? models.map((m) => {
        const on = m.id === chatSelectedModel;
        return `<button type="button" class="chat-model-option${on ? " selected" : ""}" role="option" aria-selected="${on}" data-model="${esc(m.id)}"><span class="chat-model-name">${esc(m.name || m.id)}</span><span class="chat-model-check">${on ? CHAT_CHECK_SVG : ""}</span></button>`;
      }).join("")
      : '<div class="chat-model-none">还没有启用任何模型</div>';
  }

  const send = $("#chat-send");
  if (send) send.disabled = !models.length || chatBusy;
  if (!models.length) {
    const log = $("#chat-log");
    if (log && (!session || !getVisiblePath(session).length)) {
      chatResetEmpty("先到「模型」页启用一个模型。");
    }
  }
}

function chatMenuOpen(open) {
  const menu = $("#chat-model-menu");
  const button = $("#chat-model-button");
  if (!menu || !button) return;
  menu.hidden = !open;
  button.setAttribute("aria-expanded", String(Boolean(open)));
}

// ---- MCP picker -----------------------------------------------------------
export async function loadChatPrefs() {
  try { chatPrefs = await window.lane.consolePrefs(); } catch { chatPrefs = chatPrefs || { mcpEnabled: false, mcpServers: [] }; }
  try { chatMcpServers = (await window.lane.mcpList())?.servers || []; } catch { chatMcpServers = []; }
  renderChatMcp();
  renderChatEffort();
  loadChatSessions();
}

function renderChatMcp() {
  const master = $("#chat-mcp-enabled");
  const localBox = $("#chat-local-tools");
  const list = $("#chat-mcp-servers");
  const count = $("#chat-mcp-count");
  const hint = $("#chat-mcp-enabled-hint");
  if (!master || !list) return;

  // Local tools are a separate switch: they read Lane's own state and never
  // reach an upstream, so they stay on unless the user turns them off.
  if (localBox) {
    localBox.checked = chatPrefs?.localTools !== false;
    localBox.disabled = chatBusy;
  }

  const usable = chatMcpServers.filter((server) => server && !server.off);
  master.checked = chatPrefs?.mcpEnabled === true;
  master.disabled = chatBusy;
  const chosen = Array.isArray(chatPrefs?.mcpServers) ? chatPrefs.mcpServers : [];
  const picked = usable.filter((server) => chosen.includes(server.name)).length;

  // One row per server: a switch, its transport, and whether it is selected.
  // A server the switch has turned off is dimmed but still listed, so it is
  // obvious what is available rather than what has silently disappeared.
  const key = `${usable.map((s) => `${s.name}:${s.transport || ""}`).join("|")}#${chosen.join(",")}#${master.checked}#${chatBusy}`;
  if (key !== chatMcpKey) {
    chatMcpKey = key;
    if (!usable.length) {
      list.innerHTML = '<p class="chat-menu-empty">扩展页里还没有启用的 MCP 服务器。</p>';
    } else {
      list.innerHTML = usable.map((server) => {
        const on = chosen.includes(server.name);
        return '<label class="chat-menu-row sub' + (master.checked ? "" : " muted") + '">' +
          '<span class="chat-menu-row-main"><b>' + esc(server.name) + '</b></span>' +
          '<input type="checkbox" class="chat-menu-check" data-mcp-server="' + esc(server.name) + '"' +
          (on ? " checked" : "") + (master.checked ? "" : " disabled") + '>' +
          '<span class="chat-menu-track"><span class="chat-menu-knob"></span></span></label>';
      }).join("");
    }
  }

  if (hint) hint.textContent = master.checked ? `${picked}/${usable.length}` : "已关闭";
  if (count) {
    const n = (master.checked ? chosen.length : 0) + (chatPrefs?.localTools !== false ? 1 : 0);
    count.hidden = n === 0;
    count.textContent = n ? String(n) : "";
  }
}

// The reasoning level, shaped after dsh-effort-switcher (the plugin this was
// asked to follow): a quiet trigger that names the current level, and a panel
// that opens above it holding a gradient slider — 26px rail, 30px white knob
// travelling between 15px insets, 4px ticks on the rail, and a blue-to-violet
// bloom that fades in at the top level. The panel is a frosted surface, not a
// plain menu. Dragging only moves a draft; the value is saved on release.
// The slider's stops come from the SELECTED MODEL's own reasoning levels.
// They are not the same across the pool — hy4free offers only "high",
// deepseek-v4.1 offers none/low/high/max, qoder offers low/medium/xhigh — so a
// fixed five-stop slider could send a level the upstream rejects outright.
// "自动" is always first and means "send no reasoning_effort at all".
const CHAT_EFFORT_LABELS = {
  none: { label: "不思考", desc: "不推理直接作答，最快最省。" },
  minimal: { label: "极轻", desc: "几乎不推理。" },
  low: { label: "轻度", desc: "简单问题略作推理。" },
  medium: { label: "中度", desc: "平衡速度与质量。" },
  high: { label: "深度", desc: "最深推理，耗时更长，适合复杂任务。" },
  xhigh: { label: "极深", desc: "比深度更充分的推理。" },
  max: { label: "最大", desc: "模型允许的最深推理，最慢最贵。" }
};
const CHAT_EFFORT_AUTO = { value: "", label: "自动", desc: "由模型决定，通常最稳。" };

// The levels the current model advertises, with 自动 in front. A model that
// declares none (a plain non-reasoning model) still gets 自动 alone, and the
// slider then has nothing to drag.
function chatEffortLevels() {
  const model = chatModelList().find((item) => item.id === chatSelectedModel);
  const offered = Array.isArray(model?.efforts) ? model.efforts.filter((effort) => typeof effort === "string" && effort) : [];
  const seen = new Set();
  const stops = [CHAT_EFFORT_AUTO];
  for (const effort of offered) {
    if (seen.has(effort)) continue;
    seen.add(effort);
    const known = CHAT_EFFORT_LABELS[effort];
    stops.push({ value: effort, label: known?.label || effort, desc: known?.desc || `模型档位 ${effort}。` });
  }
  return stops;
}

function chatEffortIndex() {
  const level = String(chatPrefs?.effort ?? "");
  const at = chatEffortLevels().findIndex((item) => item.value === level);
  return at < 0 ? 0 : at;
}

// Paints the slider for one index. The knob travels between the first and last
// tick, which sit 15px in from each end — the same geometry the reference uses,
// so a tick is exactly under the knob at every stop.
function chatEffortPaint(index) {
  const levels = chatEffortLevels();
  const last = levels.length - 1;
  const level = levels[index] || levels[0];
  const percent = last ? (index / last) * 100 : 0;
  const fill = $("#chat-effort-fill");
  if (fill) {
    fill.style.width = `calc(15px + (100% - 30px) * ${percent / 100})`;
    fill.classList.toggle("max", index === last);
  }
  const knob = $("#chat-effort-knob");
  if (knob) knob.style.left = `calc(15px + (100% - 30px) * ${percent / 100})`;
  const value = $("#chat-effort-value");
  if (value) value.textContent = level.label;
  const desc = $("#chat-effort-desc");
  if (desc) desc.textContent = level.desc;
  const range = $("#chat-effort-range");
  if (range) {
    range.value = String(index);
    range.setAttribute("aria-valuetext", level.label);
  }
  const ticks = $("#chat-effort-ticks");
  if (ticks) {
    [...ticks.children].forEach((tick, at) => tick.classList.toggle("active", at <= index));
  }
}

function renderChatEffort() {
  const label = $("#chat-effort-label");
  const button = $("#chat-effort-button");
  if (!label) return;
  const index = chatEffortIndex();
  // The button always reads 思考强度: it names the control, and the chosen
  // level is shown in the panel's head row. A caption that swapped with the
  // level made the button change width as the slider moved.
  label.textContent = "思考强度";
  button?.classList.toggle("set", index > 0);

  // One tick per stop, rebuilt only when the model's level list changes.
  const levels = chatEffortLevels();
  const ticks = $("#chat-effort-ticks");
  const key = levels.map((item) => item.value).join("|");
  if (ticks && ticks.dataset.key !== key) {
    ticks.dataset.key = key;
    ticks.replaceChildren(...levels.map(() => {
      const tick = document.createElement("span");
      tick.className = "chat-effort-tick";
      return tick;
    }));
  }
  const range = $("#chat-effort-range");
  if (range) {
    range.max = String(Math.max(0, levels.length - 1));
    // A model with no levels of its own has nothing to drag.
    range.disabled = levels.length < 2;
  }
  chatEffortPaint(index);
}

async function saveChatPrefs(patch) {
  try {
    chatPrefs = await window.lane.consolePrefs(patch);
    chatMcpKey = "";
    renderChatMcp();
    renderChatEffort();
  } catch (error) {
    toast(error.message || "保存失败", true);
  }
}

// ---- transcript -----------------------------------------------------------
//
// The empty transcript is the Lane mark rather than a paragraph: it is the
// first thing a new conversation shows, and a logo says what this page is
// faster than a sentence does. A subtitle is kept only where it explains an
// actual condition (no model enabled, an empty saved session).
function chatEmptyNode(message = "") {
  const node = document.createElement("div");
  node.className = "chat-empty";
  if (message) {
    const text = document.createElement("p");
    text.textContent = message;
    node.append(text);
  }
  return node;
}

function chatResetEmpty(message = "") {
  const log = $("#chat-log");
  if (!log) return;
  chatClearLog();
  log.append(chatEmptyNode(message));
}
// The scroll container is #main — the app shell scrolls its main column, and
// the window itself does not overflow (a session transcript is what makes it
// do so, which is why the window-based helpers below used to silently no-op).
function chatScroller() {
  return document.getElementById("main") || document.scrollingElement;
}

function chatAtBottom() {
  const sc = chatScroller();
  return sc.clientHeight + sc.scrollTop >= sc.scrollHeight - 160;
}

function chatBubble(role, text = "", { record = null } = {}) {
  const log = $("#chat-log");
  if (!log) return null;
  const empty = log.querySelector(".chat-empty");
  if (empty) empty.remove();
  const follow = chatAtBottom();
  const node = document.createElement("div");
  node.className = `chat-msg ${role}`;
  if (record?.id) node.dataset.msgId = record.id;
  const body = document.createElement("div");
  body.className = "chat-text";
  body.textContent = text;
  node.append(body);
  // An assistant turn carries three quiet actions: copy the whole answer, ask
  // again as a new branch, and continue this one. A user turn can be edited —
  // the edit becomes a new branch and is answered again. They appear on hover
  // so a long transcript stays readable.
  const actions = document.createElement("div");
  actions.className = "chat-actions";
  if (role === "assistant") {
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "chat-action";
    copy.dataset.chatAction = "copy";
    copy.textContent = "复制";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "chat-action";
    retry.dataset.chatAction = "retry";
    retry.textContent = "重新回答";
    // 继续 asks for the rest of a long answer. It keeps the turn instead of
    // replacing it, so the model carries on from where it stopped.
    const more = document.createElement("button");
    more.type = "button";
    more.className = "chat-action";
    more.dataset.chatAction = "continue";
    more.textContent = "继续";
    actions.append(copy, retry, more);
  } else {
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "chat-action";
    edit.dataset.chatAction = "edit";
    edit.textContent = "编辑";
    actions.append(edit);
  }
  node.append(actions);
  log.append(node);
  if (follow) chatScroll(true);
  chatUpdateToBottom();
  return body;
}

// The floating 回到底部 button: shown once the reader has left the end of the
// transcript, hidden again the moment they are back. DSH keys this off its
// scroll container; Lane's transcript is the page, so the page's own scroll
// position is the same signal.
function chatUpdateToBottom() {
  const button = $("#chat-to-bottom");
  if (!button) return;
  button.hidden = chatAtBottom();
}

chatScroller().addEventListener("scroll", chatUpdateToBottom, { passive: true });

// Follow the answer only while the reader is at the bottom.
export function chatScroll(force = false) {
  if (force || chatAtBottom()) {
    const sc = chatScroller();
    sc.scrollTo(0, sc.scrollHeight);
  }
}

// A tool call is a transient status, not a transcript entry: the user asked
// only to see which MCP is being used, so this writes one line above the
// composer and clears it when the call returns.
function chatToolStatus(text) {
  const el = $("#chat-tool-status");
  if (!el) return;
  if (!text) { el.hidden = true; el.textContent = ""; return; }
  el.hidden = false;
  el.textContent = text;
}

// A collapsible 思考 block above the answer. DSH keeps reasoning available
// rather than discarding it; this does the same with a <details> element so
// it needs no state of its own.
function chatReasoningPaint(answer, text) {
  if (!answer) return;
  const host = answer.parentElement;
  if (!host) return;
  let block = host.querySelector(".chat-reasoning");
  if (!block) {
    block = document.createElement("details");
    block.className = "chat-reasoning";
    const summary = document.createElement("summary");
    summary.className = "chat-reasoning-summary";
    summary.textContent = "思考过程";
    const body = document.createElement("div");
    body.className = "chat-reasoning-body";
    block.append(summary, body);
    host.insertBefore(block, answer);
  }
  const body = block.querySelector(".chat-reasoning-body");
  if (body) body.textContent = text;
}

// A write proposal: the model asked for an action, so the answer carries a
// card with the action, its arguments and two buttons — 确认执行 is the ONLY
// thing that can run a write (lane:chat-execute), which is what keeps a
// pasted document from tricking the model into flipping switches.
function chatProposalPaint(answer, tool) {
  if (!answer) return;
  const host = answer.parentElement;
  if (!host) return;
  const card = document.createElement("div");
  card.className = "chat-proposal";
  card.dataset.proposalTool = tool.name || "";
  card.dataset.proposalArgs = JSON.stringify(tool.args || {});
  card.dataset.proposalLabel = tool.label || tool.name || "";
  const title = document.createElement("div");
  title.className = "chat-proposal-title";
  title.textContent = tool.label || tool.name || "写操作";
  const args = document.createElement("div");
  args.className = "chat-proposal-args";
  // An export proposal carries the whole document in its arguments; the card
  // names the shape (format, size) instead of dumping the body.
  const raw = tool.args || {};
  if (tool.name === "lane_export_document") {
    const size = String(raw.markdown || "").length;
    args.textContent = `${String(raw.format || "").toUpperCase()} · ${raw.title || "未命名"} · ${size} 字符`;
  } else if (tool.name === "lane_make_poster") {
    // A poster's arguments are a design spec, not content: name the canvas and
    // the layout so the card reads as a design choice.
    const sizeLabel = ({ square: "1:1 方图", story: "9:16 竖屏", wide: "16:9 横版", poster: "A4 海报" })[raw.size] || "1:1 方图";
    const layoutLabel = ({ bold: "大标题", editorial: "编辑风", gradient: "渐变", grid: "网格" })[raw.layout] || "大标题";
    args.textContent = `${sizeLabel} · ${layoutLabel} — ${raw.title || "未命名"}`;
  } else {
    args.textContent = JSON.stringify(raw);
  }
  const row = document.createElement("div");
  row.className = "chat-proposal-row";
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = "chat-proposal-confirm";
  confirm.dataset.proposalAction = "confirm";
  confirm.textContent = "确认执行";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "chat-action";
  cancel.dataset.proposalAction = "cancel";
  cancel.textContent = "取消";
  const result = document.createElement("div");
  result.className = "chat-proposal-result";
  row.append(confirm, cancel);
  card.append(title, args, row, result);
  host.append(card);
}
let chatPaintAt = 0;

// The longest prefix that later text cannot change: everything up to the last
// blank line outside a fenced block. Markdown is line-oriented, so a boundary
// there is final once text after it has started arriving.
function chatStablePrefix(text) {
  const src = String(text || "");
  let inFence = false;
  let cut = 0;
  let at = 0;
  while (at <= src.length) {
    const nl = src.indexOf("\n", at);
    const line = src.slice(at, nl < 0 ? src.length : nl);
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && !line.trim() && nl >= 0) cut = nl + 1;
    if (nl < 0) break;
    at = nl + 1;
  }
  return cut;
}

// Two layers: a settled prefix that is rendered once, and a tail rebuilt on
// every tick. At 15k characters the old whole-answer rebuild threw away every
// node on each pass; now only the tail is replaced while the answer grows.
function chatPaint(el, text, force = false) {
  if (!el) return;
  const now = Date.now();
  if (!force && now - chatPaintAt < 80) return;
  chatPaintAt = now;
  const src = String(text || "");
  const cut = force ? 0 : chatStablePrefix(src);
  const settled = src.slice(0, cut);
  const tail = src.slice(cut);

  let layer = el.querySelector(":scope > .chat-md-settled");
  let live = el.querySelector(":scope > .chat-md-live");
  if (!layer || !live) {
    // The reasoning block, if any, stays; only the text layers are replaced.
    el.replaceChildren();
    layer = document.createElement("div");
    layer.className = "chat-md-settled";
    live = document.createElement("div");
    live.className = "chat-md-live";
    el.append(layer, live);
  }
  if (layer.dataset.settled !== settled) {
    layer.dataset.settled = settled;
    layer.replaceChildren(renderMarkdown(settled));
  }
  live.replaceChildren(renderMarkdown(tail));
  // Math placeholders are created off-document inside the fragments above, so
  // their typeset pass skipped them. The next tick used to cover that during
  // streaming — and the turn's LAST paint left them raw forever, which is why
  // formulas looked fine while streaming and broke when the answer ended.
  upgradeMath();
}

export function chatSetBusy(busy) {
  chatBusy = busy;
  const send = $("#chat-send");
  const stop = $("#chat-stop");
  const input = $("#chat-input");
  const mic = $("#chat-mic");
  // The mic follows the composer's other controls: no new recording while an
  // answer streams. An active recording is not interrupted — its text simply
  // lands after.
  if (mic && !recordingHandle) mic.disabled = busy;
  if (send) send.hidden = busy;
  if (send) send.disabled = busy || !chatModelList().length;
  if (stop) stop.hidden = !busy;
  // The input stays enabled while an answer streams: the design sends a
  // question typed mid-answer as a queued turn (the busy branch reads it
  // from the box), and a disabled composer made that path unreachable —
  // nothing could be typed to queue. The send button still gates it.
  renderChatModels();
  renderChatMcp();
}

// Windowing applies only to what a request carries, never to the tree: the
// oldest pairs drop first, then whole pairs until the carried context fits.
// Nothing on screen is lost, so this is silent — the old toast guarded a
// visible history that the tree now keeps intact.
function chatTrimmed(rows, extra = "") {
  const turns = Math.max(1, Number(chatPrefs?.historyTurns || CHAT_DEFAULT_HISTORY_TURNS));
  const limit = turns * 2;
  let hist = rows;
  if (hist.length > limit) hist = hist.slice(-limit);
  const chars = (list) => list.reduce((sum, row) => sum + chatContentTokens(row.content), 0);
  while (hist.length >= 2 && chars(hist) + chatContentTokens(extra) > CHAT_CONTEXT_TOKEN_CEILING) {
    hist = hist.slice(2);
  }
  return hist;
}

function toHistoryMessage(record) {
  // Executed proposals ride along, so the next turn knows the action ran and
  // with what outcome.
  const actions = (record.actions || [])
    .map((a) => `[${a.label}：${a.result}]`)
    .join("\n");
  return { role: record.role, content: record.content + (actions ? `\n${actions}` : "") };
}

// A message's content is a string for a plain question and a parts array when
// files ride along. Only the text parts cost tokens here; an image's size is
// the gateway's business, not this estimate's.
function chatContentTokens(content) {
  if (typeof content === "string") return chatRoughTokens(content);
  if (!Array.isArray(content)) return 0;
  return content.reduce((sum, part) => sum + (part?.type === "text" ? chatRoughTokens(part.text) : 0), 0);
}

function chatBuildMessages(path, content) {
  // The visible path is both the transcript and the request context: drop the
  // oldest pairs (windowing), then the new question rides at the end.
  const hist = chatTrimmed(path.map(toHistoryMessage), content);
  return [...hist, { role: "user", content }];
}

// A question typed while an answer streams waits for it instead of being
// refused: the text stays in the box and is sent when the turn ends.
let chatQueued = null;

// ---- attachments ----------------------------------------------------------
//
// Images go to the model as image parts; text files are read here and inlined
// as a fenced block. Both are ordinary message content, so the request shape a
// vendor sees is unchanged - it just carries more of it.
//
// Limits are deliberate: a base64 image is roughly a third larger than the
// file, and a 128k context will not survive several of them. Text is capped by
// characters for the same reason.
const CHAT_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const CHAT_TEXT_MAX_BYTES = 2 * 1024 * 1024;
const CHAT_TEXT_MAX_CHARS = 400_000;
const CHAT_ATTACH_MAX = 6;
const CHAT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
let chatAttachments = [];

function renderChatAttachments() {
  const tray = $("#chat-attach-tray");
  if (!tray) return;
  if (!chatAttachments.length) {
    tray.hidden = true;
    tray.replaceChildren();
    return;
  }
  tray.hidden = false;
  tray.replaceChildren(...chatAttachments.map((item, index) => {
    const chip = document.createElement("div");
    chip.className = `chat-attach-chip${item.kind === "image" ? " image" : ""}`;
    if (item.kind === "image") {
      const thumb = document.createElement("img");
      thumb.src = item.dataUrl;
      thumb.alt = item.name;
      chip.append(thumb);
    }
    const label = document.createElement("span");
    label.className = "chat-attach-name";
    label.textContent = item.name;
    const drop = document.createElement("button");
    drop.type = "button";
    drop.className = "chat-attach-drop";
    drop.dataset.attachDrop = String(index);
    drop.setAttribute("aria-label", `移除 ${item.name}`);
    drop.textContent = "✕";
    chip.append(label, drop);
    return chip;
  }));
}

function readFileAs(file, as) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取失败"));
    reader.onload = () => resolve(reader.result);
    if (as === "dataUrl") reader.readAsDataURL(file);
    else reader.readAsText(file);
  });
}

async function addChatFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  for (const file of files) {
    if (chatAttachments.length >= CHAT_ATTACH_MAX) {
      toast(`最多附加 ${CHAT_ATTACH_MAX} 个文件`, true);
      break;
    }
    const isImage = CHAT_IMAGE_TYPES.includes(file.type);
    if (isImage) {
      if (file.size > CHAT_IMAGE_MAX_BYTES) {
        toast(`图片过大：${file.name}（上限 4 MB）`, true);
        continue;
      }
      try {
        const dataUrl = await readFileAs(file, "dataUrl");
        chatAttachments.push({ kind: "image", name: file.name, bytes: file.size, mime: file.type, dataUrl });
      } catch { toast(`读取失败：${file.name}`, true); }
      continue;
    }
    if (file.size > CHAT_TEXT_MAX_BYTES) {
      toast(`文件过大：${file.name}（上限 2 MB）`, true);
      continue;
    }
    try {
      const text = String(await readFileAs(file, "text") || "");
      const clipped = text.length > CHAT_TEXT_MAX_CHARS
        ? `${text.slice(0, CHAT_TEXT_MAX_CHARS)}\n…（已截断，原文件 ${text.length} 字符）`
        : text;
      chatAttachments.push({ kind: "text", name: file.name, bytes: file.size, text: clipped });
    } catch { toast(`读取失败：${file.name}`, true); }
  }
  renderChatAttachments();
}

// Another panel hands one already-built image file here: the camera page's
// 拍摄提问 captures the current frame into a File and lands it in this tray,
// and the asker types the question that goes with it.
export async function chatAttachImageFile(file) {
  await addChatFiles([file]);
  $("#chat-input")?.focus?.();
}

// The message content for one turn: text parts plus image parts, with text
// files inlined as fenced blocks the model can read as code.
function chatAttachContent(prompt) {
  const parts = [];
  if (prompt) parts.push({ type: "text", text: prompt });
  for (const item of chatAttachments) {
    if (item.kind === "text") {
      const fence = item.name.split(".").pop() || "";
      parts.push({ type: "text", text: `\n\n文件 ${item.name}：\n\n\`\`\`${fence}\n${item.text}\n\`\`\`` });
    }
  }
  // Images come last so the prompt reads first in the message.
  for (const item of chatAttachments) {
    if (item.kind === "image") parts.push({ type: "image_url", image_url: { url: item.dataUrl } });
  }
  return parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts;
}

function chatAttachmentNames() {
  return chatAttachments.map((item) => item.name).join("、");
}

async function sendChat() {
  if (chatBusy) {
    const pending = $("#chat-input");
    const text = String(pending?.value || "").trim();
    if (!text) return;
    chatQueued = text;
    toast("已排队，上一条回答结束后发送");
    return;
  }
  const input = $("#chat-input");
  const typed = String(input?.value || "").trim();
  // An attachment alone is a valid turn: "what is this screenshot" needs no
  // typed text.
  if (!typed && !chatAttachments.length) return;
  const text = chatQuickCommand(typed);
  const model = chatSelectedModel;
  if (!model) { toast("先在「模型」页启用一个模型", true); return; }
  const since = Date.now() - chatLastSentAt;
  if (since < CHAT_MIN_GAP_MS) {
    toast(`请稍等 ${Math.ceil((CHAT_MIN_GAP_MS - since) / 1000)} 秒再发`);
    return;
  }
  chatLastSentAt = Date.now();
  input.value = "";
  input.style.height = "";

  // The turn joins the session tree: the question hangs off the last visible
  // node, its answer under it. The bubble shows what was attached, so the
  // transcript records it.
  const s = ensureSession();
  const path = getVisiblePath(s);
  const lastNode = path[path.length - 1] || null;
  const content = chatAttachContent(text);
  const messages = chatBuildMessages(path, content);
  const attached = chatAttachmentNames();
  const display = attached ? `${text || "（见附件）"}\n\n附件：${attached}` : text;
  const [userRecord] = appendBranch(s, lastNode?.id ?? null, [{ role: "user", content: display }]);
  const [answerRecord] = appendBranch(s, userRecord.id, [{ role: "assistant", content: "" }]);
  chatBubble("user", display, { record: userRecord });
  const answer = chatBubble("assistant", "", { record: answerRecord });
  if (answer) answer.classList.add("streaming");
  // Attachments belong to this turn only.
  chatAttachments = [];
  renderChatAttachments();
  await runStreamingTurn({ model, messages, answer, record: answerRecord });
}

// The streaming machinery one answer goes through: deltas in, two-layer
// paint, budgets enforced in the main process, the tree record and the store
// updated once at the end. A send, a regenerate and an edited question all
// land here — `record` is the assistant node they fill.
async function runStreamingTurn({ model, messages, answer, record }) {
  const id = `c${Date.now()}${Math.floor(Math.random() * 1000)}`;
  chatCurrentId = id;
  chatSetBusy(true);
  chatScroll(true);

  let streamed = "";
  let reasoned = "";
  const off = window.lane.onConsoleDelta((msg) => {
    if (!msg || msg.id !== id) return;
    if (msg.toolServers) {
      if (msg.toolServers.error) toast(`MCP「${msg.toolServers.name}」未打开：${msg.toolServers.error}`, true);
      return;
    }
    if (msg.tool) {
      if (msg.tool.phase === "notice") { toast(msg.tool.text || ""); return; }
      if (msg.tool.phase === "proposal") { chatProposalPaint(answer, msg.tool); return; }
      if (msg.tool.phase === "start") {
        const server = msg.tool.server || String(msg.tool.name || "").split("__")[0] || "MCP";
        // A local tool reads Lane's own state; an MCP tool runs on a server.
        // The line names which, so 「Lane 本地 MCP」 never appears.
        chatToolStatus(server === "Lane 本地" ? `正在读取 Lane 状态（${msg.tool.name}）…` : `正在调用「${server} MCP」…`);
      } else {
        chatToolStatus("");
      }
      return;
    }
    if (msg.text) {
      streamed += msg.text;
      if (answer) { answer.classList.remove("reasoning"); chatPaint(answer, streamed); chatScroll(); }
    } else if (msg.reasoning) {
      reasoned += msg.reasoning;
      // The reasoning accumulates into its own collapsible block, so it stays
      // readable after the answer replaces it on screen.
      if (answer) chatReasoningPaint(answer, reasoned);
      chatScroll();
    }
  });
  try {
    const result = await window.lane.consoleChat({ id, model, messages, maxTokens: CHAT_MAX_TOKENS });
    if (result?.ok) {
      const final = result.text || streamed;
      if (answer) {
        if (final) chatPaint(answer, final, true);
        else answer.textContent = result.rounds > 1 ? "（工具已执行，模型未给出文字）" : "（空回答）";
        answer.classList.remove("streaming", "reasoning");
        // The note says what ended the run AND that an answer was still
        // produced from what the tools returned, so "已停止" never reads as a
        // silent failure.
        const wrapped = final ? "，已用已查到的结果作答" : "";
        if (result.truncated) chatNote(answer, "回答达到长度上限，已被截断");
        else if (result.stopped === "rounds") chatNote(answer, `已达工具轮数上限（${result.rounds} 轮）${wrapped}`);
        else if (result.stopped === "tokens") chatNote(answer, `已达本次提问的 token 预算${wrapped}`);
        else if (result.stopped === "time") chatNote(answer, `已达本次提问的耗时上限${wrapped}`);
        else if (result.stopped === "repetition") chatNote(answer, "回答陷入重复，已自动停止");
        chatMetaLine(answer, result.meta);
        answer.dataset.chatRaw = final;
      }
      if (record) {
        record.content = final;
        if (reasoned) record.reasoning = reasoned;
        touchSession(session);
        persistSession();
      }
      autoTitleMaybe(model);
    } else if (!result?.cancelled) {
      if (answer) { answer.textContent = result?.error || "请求失败"; answer.classList.add("error"); answer.classList.remove("streaming"); }
      toast(result?.error || "请求失败", true);
      dropTurn(record);
    } else {
      // A stopped turn keeps whatever it managed to say: the user pressed
      // stop, not delete, and asking "continue" next needs that text as
      // context. Nothing is kept when nothing was produced.
      const partial = streamed || reasoned;
      if (answer) {
        answer.classList.remove("streaming", "reasoning");
        if (!partial) answer.textContent = "已停止";
      }
      if (record) {
        if (partial) {
          record.content = partial;
          if (reasoned) record.reasoning = reasoned;
          if (answer) answer.dataset.chatRaw = partial;
        } else {
          dropTurn(record);
        }
        persistSession();
      }
    }
  } catch (error) {
    if (answer) { answer.textContent = error.message || "请求失败"; answer.classList.add("error"); answer.classList.remove("streaming"); }
    toast(error.message || "请求失败", true);
    dropTurn(record);
  } finally {
    off?.();
    chatCurrentId = "";
    chatSetBusy(false);
    $("#chat-input")?.focus();
    // A question that arrived mid-answer goes out now.
    if (chatQueued) {
      const next = chatQueued;
      chatQueued = null;
      const box = $("#chat-input");
      if (box) { box.value = next; box.dispatchEvent(new Event("input")); }
      // A turn that finished inside the send gap must wait out the remainder:
      // an immediate sendChat was refused by the rate limiter with the queue
      // already cleared, stranding the message in the box behind a toast.
      const remaining = CHAT_MIN_GAP_MS - (Date.now() - chatLastSentAt);
      if (remaining > 0) setTimeout(sendChat, remaining + 50);
      else sendChat();
    }
  }
}

// A turn that produced nothing usable leaves the tree again — an empty
// assistant record would ride into the next request's context. The failed
// question's own record goes with it: the pinned contract is that a failed
// turn is not carried into context, and the error bubble on screen (plus the
// toast) is what the user keeps.
function dropTurn(record) {
  if (!session || !record) return;
  const question = getMessage(session, record.parentId);
  session.messages = session.messages.filter((msg) => msg !== record && msg !== question);
  if (session.rootMessageId === record.id || session.rootMessageId === question?.id) {
    session.rootMessageId = session.messages.find((msg) => msg.parentId === null)?.id ?? null;
  }
  touchSession(session);
}

// An automatic title, once per conversation: the first completed pair is the
// brief. A manual rename sets titleManual and silences this for good, and a
// title that lands after a switch is dropped — it belongs to that session.
function autoTitleMaybe(model) {
  const s = session;
  if (!s || s.title || s.titleManual) return;
  const path = getVisiblePath(s);
  if (path.length !== 2) return;
  const messages = path.slice(0, 2).map(toHistoryMessage);
  const sessionId = s.id;
  window.lane.chatTitle({ model, messages }).then((result) => {
    if (!result?.title) return;
    if (!session || session.id !== sessionId) return;
    if (session.title || session.titleManual) return;
    session.title = result.title;
    persistSession();
    renderSessionBar();
  }).catch(() => {});
}

// What the turn cost, under the answer: the model, the tokens this question
// added, how long it took, and how many rounds the tool loop used. The same
// numbers the journal records, so the panel and the 积分花费 page agree.
function chatMetaLine(anchor, meta) {
  if (!anchor || !meta) return;
  const parts = [];
  if (meta.model) parts.push(meta.model);
  if (Number.isFinite(meta.tokens) && meta.tokens > 0) parts.push(`${compact(meta.tokens)} tokens`);
  if (Number.isFinite(meta.elapsedMs) && meta.elapsedMs > 0) {
    parts.push(meta.elapsedMs >= 1000 ? `${(meta.elapsedMs / 1000).toFixed(1)} 秒` : `${meta.elapsedMs} 毫秒`);
  }
  if (Number.isFinite(meta.rounds) && meta.rounds > 1) parts.push(`${meta.rounds} 轮工具`);
  if (!parts.length) return;
  const line = document.createElement("div");
  line.className = "chat-meta";
  line.textContent = parts.join(" · ");
  anchor.parentElement?.appendChild(line);
}

function chatNote(anchor, text) {
  if (!anchor) return;
  const note = document.createElement("div");
  note.className = "chat-truncated";
  note.textContent = text;
  anchor.parentElement?.appendChild(note);
}

// Rebuild the transcript from the active session's visible path — a session
// switch, a branch switch, a load or a clear all land here. Streaming mutates
// nodes in place and never takes this road.
function renderTranscript() {
  const log = $("#chat-log");
  if (!log) return;
  chatClearLog();
  const path = session ? getVisiblePath(session) : [];
  if (!path.length) {
    log.append(chatEmptyNode());
    renderChatModels();
    chatUpdateToBottom();
    return;
  }
  const versions = buildVersions(session);
  for (const msg of path) renderMessageNode(msg, versions);
  renderChatModels();
  chatUpdateToBottom();
}

function renderMessageNode(msg, versions) {
  const body = chatBubble(msg.role, msg.role === "user" ? String(msg.content || "") : "", { record: msg });
  if (!body) return;
  if (msg.role === "assistant") {
    if (msg.reasoning) chatReasoningPaint(body, msg.reasoning);
    chatPaint(body, String(msg.content || ""), true);
    body.dataset.chatRaw = String(msg.content || "");
  }
  const switcher = branchSwitcher(versions, msg.id);
  if (switcher) body.parentElement.append(switcher);
}

// ‹ i / n › under a message that carries sibling versions. The arrows walk
// the recorded ids; the walk lands on the branch's own continuation because
// every message remembers its own selected child.
function branchSwitcher(versions, msgId) {
  const entry = versions?.get(msgId);
  if (!entry) return null;
  const row = document.createElement("div");
  row.className = "chat-branch";
  row.dataset.branchFor = msgId;
  const prev = document.createElement("button");
  prev.type = "button";
  prev.className = "chat-action";
  prev.textContent = "‹";
  prev.dataset.branchStep = "-1";
  prev.disabled = entry.index === 0;
  prev.setAttribute("aria-label", "上一版本");
  const label = document.createElement("span");
  label.className = "chat-branch-label";
  label.textContent = `${entry.index + 1} / ${entry.ids.length}`;
  const next = document.createElement("button");
  next.type = "button";
  next.className = "chat-action";
  next.textContent = "›";
  next.dataset.branchStep = "1";
  next.disabled = entry.index === entry.ids.length - 1;
  next.setAttribute("aria-label", "下一版本");
  row.append(prev, label, next);
  return row;
}

// Copy / retry / continue / edit, delegated: the transcript is rebuilt as
// answers stream and on every branch switch.
// Confirm / cancel a write proposal. The click is the whole security gate:
// nothing runs until this handler fires, and the outcome is recorded into
// the session so the next turn knows what happened.
document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-proposal-action]");
  if (!button) return;
  const card = button.closest(".chat-proposal");
  if (!card) return;
  const tool = card.dataset.proposalTool;
  const label = card.dataset.proposalLabel || tool;
  let args = {};
  try { args = JSON.parse(card.dataset.proposalArgs || "{}"); } catch {}
  const msgId = card.closest("[data-msg-id]")?.dataset.msgId;
  const record = msgId && session ? getMessage(session, msgId) : null;
  const note = (result) => {
    if (record) {
      record.actions = [...(record.actions || []), { label, result: String(result) }];
      persistSession();
    }
  };
  const result = card.querySelector(".chat-proposal-result");
  if (button.dataset.proposalAction === "cancel") {
    card.classList.add("cancelled");
    if (result) result.textContent = "已取消，没有执行";
    note("已取消");
    return;
  }
  button.disabled = true;
  const cancel = card.querySelector('[data-proposal-action="cancel"]');
  if (cancel) cancel.disabled = true;
  if (result) result.textContent = "执行中…";
  try {
    const text = await window.lane.chatExecute({ tool, args });
    card.classList.add("done");
    if (result) result.textContent = `✓ ${text}`;
    note(text);
  } catch (error) {
    card.classList.add("failed");
    if (result) result.textContent = `✕ ${error.message || "执行失败"}`;
    note(`失败：${error.message || error}`);
    button.disabled = false;
    if (cancel) cancel.disabled = false;
  }
});

document.addEventListener("click", (event) => {
  const action = event.target.closest("[data-chat-action]");
  if (!action) return;
  const message = action.closest(".chat-msg");
  const body = message?.querySelector(".chat-text");
  if (action.dataset.chatAction === "copy" && message?.classList.contains("assistant")) {
    navigator.clipboard.writeText(body?.dataset.chatRaw ?? body?.textContent ?? "").then(() => {
      action.textContent = "已复制";
      setTimeout(() => { action.textContent = "复制"; }, 1600);
    }).catch(() => toast("复制失败", true));
    return;
  }
  if (action.dataset.chatAction === "continue") {
    // Continue from what is already there: the previous answer stays in the
    // context, and the prompt asks only for the rest.
    const box = $("#chat-input");
    if (box) {
      box.value = "继续，接着上面没说完的地方写，不要重复已经说过的内容。";
      box.dispatchEvent(new Event("input"));
    }
    sendChat();
    return;
  }
  if (action.dataset.chatAction === "retry") {
    if (chatBusy || !session) return;
    const answerRecord = message?.dataset.msgId ? getMessage(session, message.dataset.msgId) : null;
    const question = answerRecord ? getMessage(session, answerRecord.parentId) : null;
    if (!question) { toast("找不到这条回答对应的问题", true); return; }
    void body;
    regenerateReply(question);
    return;
  }
  if (action.dataset.chatAction === "edit") {
    if (chatBusy || !session) return;
    const record = message?.dataset.msgId ? getMessage(session, message.dataset.msgId) : null;
    if (!record || record.role !== "user") return;
    startEditMessage(message, record);
    return;
  }
});

// A branch switch flips the parent's recorded selection and rebuilds — the
// visible path is the transcript and the request context, in one move.
document.addEventListener("click", (event) => {
  const step = event.target.closest("[data-branch-step]");
  if (!step) return;
  if (chatBusy || !session) return;
  const id = step.closest("[data-branch-for]")?.dataset.branchFor;
  if (!id) return;
  const entry = buildVersions(session).get(id);
  if (!entry) return;
  const target = entry.ids[entry.index + Number(step.dataset.branchStep)];
  if (!target) return;
  selectVersion(session, target);
  persistSession();
  renderTranscript();
});

// Editing a sent question: the new text becomes a sibling question under the
// same parent and is answered again; the original turn stays switchable.
// An attached turn's edits resend text only — the attachment bytes belonged
// to the original turn and are gone.
function startEditMessage(message, record) {
  const body = message.querySelector(".chat-text");
  if (!body || message.querySelector(".chat-edit")) return;
  const original = String(record.content || "");
  const editor = document.createElement("div");
  editor.className = "chat-edit";
  const area = document.createElement("textarea");
  area.value = original;
  area.rows = Math.min(10, Math.max(2, original.split("\n").length));
  const row = document.createElement("div");
  row.className = "chat-edit-row";
  const save = document.createElement("button");
  save.type = "button";
  save.className = "chat-action";
  save.textContent = "保存并重新回答";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "chat-action";
  cancel.textContent = "取消";
  row.append(save, cancel);
  editor.append(area, row);
  body.replaceWith(editor);
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
  let done = false;
  const close = () => {
    if (done) return;
    done = true;
    editor.replaceWith(body);
  };
  cancel.addEventListener("click", close);
  save.addEventListener("click", () => {
    const text = area.value.trim();
    if (!text || text === original) { close(); return; }
    done = true;
    finishEdit(record, text);
  });
  area.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); save.click(); }
    else if (event.key === "Escape") { event.preventDefault(); close(); }
  });
}

async function finishEdit(record, text) {
  const model = chatSelectedModel;
  if (!model) { toast("先在「模型」页启用一个模型", true); renderTranscript(); return; }
  const path = getVisiblePath(session);
  const idx = path.findIndex((msg) => msg.id === record.id);
  if (idx < 0) { renderTranscript(); return; }
  const parent = idx > 0 ? path[idx - 1].id : null;
  const messages = chatBuildMessages(path.slice(0, idx), text);
  const [questionRecord] = appendBranch(session, parent, [{ role: "user", content: text }]);
  const [answerRecord] = appendBranch(session, questionRecord.id, [{ role: "assistant", content: "" }]);
  renderTranscript();
  const answer = $(`#chat-log [data-msg-id="${answerRecord.id}"] .chat-text`);
  if (answer) answer.classList.add("streaming");
  await runStreamingTurn({ model, messages, answer, record: answerRecord });
}

// Ask the same question again: the new answer becomes a sibling of the old
// one — the old branch stays switchable — and the visible path moves to it.
// An attached turn's retry resends text only; the attachment bytes belonged
// to the original turn and are gone.
async function regenerateReply(question) {
  const model = chatSelectedModel;
  if (!model) { toast("先在「模型」页启用一个模型", true); return; }
  const path = getVisiblePath(session);
  const qIdx = path.findIndex((msg) => msg.id === question.id);
  if (qIdx < 0) { toast("找不到这条回答对应的问题", true); return; }
  const messages = chatBuildMessages(path.slice(0, qIdx), question.content);
  const [answerRecord] = appendBranch(session, question.id, [{ role: "assistant", content: "" }]);
  renderTranscript();
  const answer = $(`#chat-log [data-msg-id="${answerRecord.id}"] .chat-text`);
  if (answer) answer.classList.add("streaming");
  await runStreamingTurn({ model, messages, answer, record: answerRecord });
}

$("#chat-to-bottom")?.addEventListener("click", () => {
  const sc = chatScroller();
  sc.scrollTo({ top: sc.scrollHeight, behavior: "smooth" });
  chatUpdateToBottom();
});

// Clearing keeps the 回到底部 button: it lives inside the transcript, so
// replacing the transcript's innerHTML would delete it.
function chatClearLog() {
  const log = $("#chat-log");
  if (!log) return;
  [...log.querySelectorAll(".chat-msg, .chat-empty")].forEach((node) => node.remove());
}

// A few shorthand commands, because these are the questions this panel exists
// to answer. They are ordinary prompts; the model decides to call the tool.
const CHAT_QUICK = {
  "/花费": "查一下我最近的积分花费：请求数、总积分，以及按模型和客户端的分布。",
  "/余额": "我有多少剩余额度？各账号分别还有多少，什么时候重置？",
  "/插件": "Lane 的插件现在是什么版本？有没有可更新的？",
  "/模型": "现在有哪些可用模型？各自的积分倍率和上下文窗口是多少，哪个最省？",
  "/mcp": "Lane 注册了哪些 MCP 服务器？分别是什么状态？",
  "/账号": "我登录了哪些上游账号？各自的站点、是否参与模型池、今天签到情况？"
};

function chatQuickCommand(text) {
  const key = String(text || "").trim().toLowerCase();
  return CHAT_QUICK[key] || text;
}

$("#chat-attach")?.addEventListener("click", () => $("#chat-file")?.click());

// ---- 语音输入 --------------------------------------------------------------
// The mic button records, and on the second click the recording is
// transcribed by the vendored Whisper model on this machine (speech.js). The
// text lands in the input box as a draft to edit — voice never fills a
// message and sends it, because a transcription the asker cannot read first
// is not a prompt they wrote.
let recordingHandle = null;
let recordingTimer = 0;
// The transcription language: Chinese by default, one click to flip. It
// rides localStorage because it is a preference, not session state.
let speechLang = localStorage.getItem("lane.speech.lang") || "chinese";

function micSetState(state, detail = "") {
  const mic = $("#chat-mic");
  if (!mic) return;
  const span = mic.querySelector("span");
  mic.classList.toggle("recording", state === "recording");
  mic.classList.toggle("busy", state === "transcribing");
  if (state === "idle") {
    if (span) span.textContent = "🎙";
    mic.setAttribute("aria-label", "语音输入");
    mic.setAttribute("data-tip", "点击录音，再点转写进输入框");
  } else if (state === "recording") {
    if (span) span.textContent = "■";
    mic.setAttribute("aria-label", "停止并转写");
    mic.setAttribute("data-tip", `停止并转写 ${detail}`);
  } else if (state === "transcribing") {
    if (span) span.textContent = "…";
    mic.setAttribute("aria-label", "转写中");
    mic.setAttribute("data-tip", "转写中…");
  }
}

$("#chat-mic")?.addEventListener("click", async () => {
  if (recordingHandle) {
    recordingHandle.stop();
    return;
  }
  try {
    recordingHandle = await startRecording();
    micSetState("recording", "0s");
    let seconds = 0;
    clearInterval(recordingTimer);
    recordingTimer = setInterval(() => {
      seconds += 1;
      micSetState("recording", `${seconds}s`);
    }, 1000);
    recordingHandle.done.then(async (pcm) => {
      // The recorder finished (stop or the 60s cap): hand the clip to the
      // transcription through the same event the second listener serves.
      $("#chat-mic")?.dispatchEvent(new CustomEvent("recordingDone", { detail: pcm }));
    }).catch((error) => {
      clearInterval(recordingTimer);
      recordingHandle = null;
      if (!error?.cancelled) toast(error?.message || "录音失败", true);
      micSetState("idle");
    });
  } catch (error) {
    recordingHandle = null;
    clearInterval(recordingTimer);
    toast(error?.message || "无法开始录音", true);
  }
});

$("#chat-mic")?.addEventListener("recordingDone", async (event) => {
  const pcm = event.detail;
  clearInterval(recordingTimer);
  recordingHandle = null;
  micSetState("transcribing");
  try {
    const text = await transcribe(pcm, speechLang);
    if (!text) {
      toast("没有听清内容，再试一次", true);
    } else {
      const input = $("#chat-input");
      if (input) {
        input.value = input.value ? `${input.value} ${text}` : text;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      }
    }
  } catch (error) {
    if (!error?.cancelled) toast(error?.message || "转写失败", true);
  } finally {
    micSetState("idle");
  }
});

$("#chat-speech-lang")?.addEventListener("click", () => {
  const index = SPEECH_LANGUAGES.findIndex((lang) => lang.code === speechLang);
  const next = SPEECH_LANGUAGES[(index + 1) % SPEECH_LANGUAGES.length] || SPEECH_LANGUAGES[0];
  speechLang = next.code;
  localStorage.setItem("lane.speech.lang", speechLang);
  const button = $("#chat-speech-lang");
  if (button) button.textContent = next.label;
  toast(`语音转写语言：${speechLang === "chinese" ? "中文" : "English"}`);
});

// Restore the language label from storage on load.
{
  const lang = SPEECH_LANGUAGES.find((item) => item.code === speechLang) || SPEECH_LANGUAGES[0];
  const button = $("#chat-speech-lang");
  if (button) button.textContent = lang.label;
}
$("#chat-file")?.addEventListener("change", async (event) => {
  await addChatFiles(event.target.files);
  // Reset so picking the same file twice still fires.
  event.target.value = "";
});
$("#chat-attach-tray")?.addEventListener("click", (event) => {
  const drop = event.target.closest("[data-attach-drop]");
  if (!drop) return;
  chatAttachments.splice(Number(drop.dataset.attachDrop), 1);
  renderChatAttachments();
});

// Dropping files on the transcript or the composer attaches them.
for (const id of ["chat-log", "chat-input"]) {
  const host = document.getElementById(id);
  if (!host) continue;
  host.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    host.classList.add("drop-target");
  });
  host.addEventListener("dragleave", () => host.classList.remove("drop-target"));
  host.addEventListener("drop", async (event) => {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    host.classList.remove("drop-target");
    await addChatFiles(event.dataTransfer.files);
  });
}

// Pasting an image into the composer attaches it, the way a chat app does.
$("#chat-input")?.addEventListener("paste", async (event) => {
  const files = [...(event.clipboardData?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  await addChatFiles(files);
});

$("#chat-send")?.addEventListener("click", sendChat);
$("#chat-stop")?.addEventListener("click", () => {
  if (chatCurrentId) window.lane.consoleCancel(chatCurrentId);
});
$("#chat-clear")?.addEventListener("click", () => {
  if (session && getVisiblePath(session).length) {
    if (!confirm("清空当前会话的全部消息？会话本身保留在列表里。")) return;
    session.messages = [];
    session.rootMessageId = null;
    persistSession();
  }
  chatClearLog();
  const log = $("#chat-log");
  if (log) log.append(chatEmptyNode());
  renderChatModels();
});
$("#chat-model-button")?.addEventListener("click", (event) => {
  event.stopPropagation();
  chatMenuOpen($("#chat-model-menu")?.hidden);
});
$("#chat-model-menu")?.addEventListener("click", (event) => {
  const option = event.target.closest("[data-model]");
  if (!option) return;
  chatSelectedModel = option.dataset.model || "";
  chatMenuOpen(false);
  renderChatModels();
  // The new model brings its own reasoning levels, so the slider is rebuilt and
  // a saved level it does not offer falls back to 自动.
  renderChatEffort();
  $("#chat-input")?.focus();
});
function chatEffortOpen(open) {
  const panel = $("#chat-effort-panel");
  const button = $("#chat-effort-button");
  if (!panel || !button) return;
  panel.hidden = !open;
  button.setAttribute("aria-expanded", String(Boolean(open)));
  button.classList.toggle("open", Boolean(open));
  // Opening repaints from the saved level: a draft abandoned by a click
  // elsewhere must not survive as the shown value.
  if (open) chatEffortPaint(chatEffortIndex());
}


$("#chat-local-tools")?.addEventListener("change", (event) => {
  saveChatPrefs({ localTools: event.target.checked });
});

$("#chat-effort-button")?.addEventListener("click", (event) => {
  event.stopPropagation();
  chatEffortOpen($("#chat-effort-panel")?.hidden);
});
// Dragging moves a draft only: the paint follows every step, but the value is
// written once, on release.
$("#chat-effort-range")?.addEventListener("input", (event) => {
  chatEffortPaint(Number(event.target.value) || 0);
});
$("#chat-effort-range")?.addEventListener("change", (event) => {
  const index = Number(event.target.value) || 0;
  const level = chatEffortLevels()[index] || chatEffortLevels()[0];
  saveChatPrefs({ effort: level.value });
});

$("#chat-mcp-button")?.addEventListener("click", (event) => {
  event.stopPropagation();
  const menu = $("#chat-mcp-menu");
  const button = $("#chat-mcp-button");
  if (!menu || !button) return;
  menu.hidden = !menu.hidden;
  button.setAttribute("aria-expanded", String(!menu.hidden));
  if (!menu.hidden) loadChatPrefs();
});
$("#chat-mcp-enabled")?.addEventListener("change", (event) => {
  saveChatPrefs({ mcpEnabled: event.target.checked });
});
$("#chat-mcp-servers")?.addEventListener("change", (event) => {
  const box = event.target.closest("[data-mcp-server]");
  if (!box) return;
  const chosen = new Set(Array.isArray(chatPrefs?.mcpServers) ? chatPrefs.mcpServers : []);
  if (box.checked) chosen.add(box.dataset.mcpServer); else chosen.delete(box.dataset.mcpServer);
  saveChatPrefs({ mcpServers: [...chosen] });
});
document.addEventListener("click", (event) => {
  const copyButton = event.target.closest(".chat-code-copy");
  if (copyButton) {
    const code = copyButton.closest(".chat-code")?.querySelector("pre code");
    if (code) {
      navigator.clipboard.writeText(code.textContent || "").then(() => {
        copyButton.textContent = "已复制";
        setTimeout(() => { copyButton.textContent = "复制"; }, 1600);
      }).catch(() => toast("复制失败", true));
    }
    return;
  }
  const link = event.target.closest("a.chat-link");
  if (link) {
    event.preventDefault();
    const url = link.dataset.url;
    if (url) window.lane.openURL(url);
  }
});

document.addEventListener("click", (event) => {
  if (!event.target.closest("#chat-model-picker")) chatMenuOpen(false);
  if (!event.target.closest("#chat-effort")) chatEffortOpen(false);
  if (!event.target.closest("#chat-mcp")) {
    const menu = $("#chat-mcp-menu");
    const button = $("#chat-mcp-button");
    if (menu && !menu.hidden) { menu.hidden = true; button?.setAttribute("aria-expanded", "false"); }
  }
});
$("#chat-input")?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendChat();
  }
});
$("#chat-input")?.addEventListener("input", (event) => {
  const el = event.target;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
});
