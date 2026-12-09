import { esc } from "./format.js";
import { $, $$ } from "./app/util.js";
import { state } from "./app/state.js";
import {
  toast, tipNode, maskName, upstreamLabel, upstreamIcon, renderCredits
} from "./app/shared.js";
import { providerViewAccount, renderAccounts, renderCheckin } from "./app/accounts.js";
import { renderModels } from "./app/models.js";
import { loadUsage, renderUsageRecent } from "./app/usage.js";
import { renderStallAlarm } from "./app/stall-alarm.js";
import { renderChatModels, loadChatPrefs, chatScroll } from "./app/chat.js";
import { loadPlugins } from "./app/plugins.js";
import { loadExtensions } from "./app/extensions.js";
import { initCamera, cameraOnLeave } from "./app/camera-panel.js";
import { setEgressSelection, renderEgress } from "./app/settings.js";
import { redactOnEnter, redactOnLeave } from "./app/redact.js";
import { loadAgentOrder } from "./app/agent-order.js";

export function go(view) {
  // Leaving the camera page must not leave the camera light on: the stream and
  // its detection loop are torn down before the next view is shown.
  if (state.activeView === "camera" && view !== "camera") cameraOnLeave();
  // The 脱敏 page stops its push listener and polling when it is not open, and
  // discards any value the user had temporarily revealed there.
  if (state.activeView === "redact" && view !== "redact") redactOnLeave();
  state.activeView = view;
  // Entering the page always re-reads it: the status poll is paused while
  // it is open, so the figures would otherwise be as old as the last visit.
  if (view === "activity") { refresh({ quiet: true }); loadUsage(); }
  if (view === "extensions") loadExtensions();
  if (view === "plugins") loadPlugins();
  if (view === "camera") initCamera();
  if (view === "redact") redactOnEnter();
  if (view === "chat") { renderChatModels(); loadChatPrefs(); chatScroll(true); }
  // The chat view owns the page's bottom edge (its composer is sticky), so the
  // shell's own bottom padding — which would lift the sticky box by that much
  // at the very bottom of the scroll — is turned off only while it is shown.
  document.body.classList.toggle("view-chat", view === "chat");
  $$(".nav").forEach((item) => item.classList.toggle("active", item.dataset.view === view));
  $$(".view").forEach((item) => item.classList.toggle("active", item.id === `view-${view}`));
}

export async function refresh({ quiet = false } = {}) {
  // A read that lands while another is in flight must not be dropped: an
  // action that just changed state would leave the page showing the old
  // state for up to one poll period. One trailing reload is enough, and every
  // caller gets its promise — otherwise an action clears its pending switch
  // before the fresh snapshot has actually landed.
  if (state.refreshing) {
    if (!state.refreshQueued) {
      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      state.refreshQueued = { quiet, promise, resolve };
    } else {
      state.refreshQueued.quiet = quiet;
    }
    return state.refreshQueued.promise;
  }
  state.refreshing = true;
  try {
    state.snapshot = await window.lane.status();
    render();
  } catch (error) {
    if (!quiet) toast(`读取状态失败：${error.message}`, true);
  } finally {
    state.refreshing = false;
    const queued = state.refreshQueued;
    state.refreshQueued = null;
    if (queued) {
      refresh({ quiet: queued.quiet }).then(queued.resolve);
    }
  }
}

export function renderAccountIdentity() {
  // The route/health cards name the account too; masking is a whole-page
  // display preference, not just an account-list one.
  const account = state.snapshot?.account || "";
  const shown = state.accountMasked ? maskName(account) : account;
  $("#health-account").textContent = shown || "未登录";

  const serving = (state.snapshot?.accounts || []).filter((item) => item.routable === true);
  const view = providerViewAccount();
  const nameOf = (item) => (state.accountMasked ? maskName(item.label) : item.label);
  const upstreamOf = (item) => upstreamLabel(item);

  // The node's own headline follows the account being shown, not the route.
  $("#account-name").textContent = view ? nameOf(view) : (shown || "上游账号");

  // Every account that serves models, not just the route one: with several
  // upstreams live at once, the provider node has to show which ones — and
  // which of them the card is describing.
  const pool = $("#provider-pool");
  if (!pool) return;
  pool.hidden = serving.length === 0;
  pool.innerHTML = serving.map((item) => {
    const on = Boolean(view) && item.id === view.id;
    const name = nameOf(item);
    const upstream = upstreamOf(item);
    const tip = on
      ? `${name} · ${upstream}（正在查看）`
      : `${name} · ${upstream}，点击查看这个账号的额度`;
    return `<button type="button" class="pool-chip${on ? " on" : ""}" data-provider-account="${esc(item.id)}" data-tip="${esc(tip)}">
      <img src="${upstreamIcon(item)}" alt="">
      <b>${esc(name)}</b>
      <small>${esc(upstream)}</small>
    </button>`;
  }).join("");
}

function render() {
  if (!state.snapshot) return;
  // The cover's own lifecycle lives in boot.js, outside this module graph,
  // so a module failure can never pin it up; this call only ends the hold
  // early once a snapshot is on screen.
  window.laneBootOut?.();
  // The re-render replaces the elements any visible popup is attached to;
  // a tip frozen over detached content reads as a bug, so it goes first.
  tipNode.hidden = true;
  const { signedIn, agents, models, recent = [] } = state.snapshot;
  // One callout per anomalous row: the cost is the vendor's own number, and
  // the user should see it the moment it lands, not on the next visit to the
  // usage page. The wording says what was actually detected - a charge well
  // above comparable requests - because "expensive" alone is not a fault and
  // a big prompt at full price is a normal bill. The id guard keeps a poll
  // from repeating it.
  var anomalyHead = recent.find(function (r) { return r.anomaly; });
  if (anomalyHead && anomalyHead.id !== state.lastAnomalyToasted && anomalyHead.credits != null) {
    state.lastAnomalyToasted = anomalyHead.id;
    toast("计费异常：" + (anomalyHead.model || "") + " 单次扣 " + anomalyHead.credits + " 积分，远高于同尺寸请求");
  }
  const running = recent.filter((item) => item.status === "running");
  const last = recent[0];
  const codexOn = agents?.codex?.connected;
  const claudeOn = agents?.claudeDesktop?.connected;
  const zcodeOn = agents?.zcode?.connected;
  const vscodeOn = agents?.vscode?.connected;
  const dshOn = agents?.dsh?.connected;

  $("#route-live-dot").className = "dot ok";
  $("#route-live").textContent = running.length ? "处理中" : "实时";
  $("#route-count").textContent = `${recent.length} 个请求`;
  // The rail only animates while a request is on the wire, so the motion
  // always means something is happening rather than looping for decoration.
  $(".route-canvas").classList.toggle("busy", running.length > 0);
  renderRouteAgent(last, { codexOn, claudeOn, zcodeOn, vscodeOn, dshOn });
  // "starting" is what the main process answers while the gateway is coming
  // up; "startError" is what a REPEATEDLY failing start answers — showing
  // 启动中 forever masked failure as progress. The message goes in the
  // tooltip, and one toast per new failure.
  const startError = state.snapshot.startError || "";
  const laneState = $("#lane-state");
  // A follower that could not prove the running gateway holds this data
  // directory's token is attached read-only: the status is still shown, but
  // every control write will be refused. Saying "运行中" alone left the user
  // clicking switches that could never take effect.
  const readOnly = state.snapshot.followerReadOnly === true;
  laneState.textContent = startError
    ? "启动失败"
    : state.snapshot.starting ? "启动中…" : readOnly ? "只读跟随" : "运行中";
  laneState.title = startError || (readOnly
    ? "无法确认已运行网关的身份，本次窗口只读；请退出另一个 Lane 进程后重试"
    : "");
  if (startError && startError !== state.lastStartErrorToasted) {
    state.lastStartErrorToasted = startError;
    toast(`网关启动失败：${startError}`, true);
  }
  // The state belongs to the account the node is describing, not to the
  // gateway as a whole: a card naming one account while reporting another's
  // login would say "已登录" for an account that is not.
  const viewAccount = providerViewAccount();
  const viewSignedIn = viewAccount ? true : signedIn;
  $("#provider-state").textContent = viewSignedIn ? "已登录" : "未登录";
  $("#provider-state").previousElementSibling.classList.toggle("off", !viewSignedIn);
  // The route node names the account being shown — the first one switched
  // into the pool unless another is picked — and its icon follows that
  // upstream, so a Trae account is not drawn with WorkBuddy's mark.
  const carrier = (state.snapshot.accounts || []).find((item) => item.id === state.snapshot.activeId);
  const view = providerViewAccount();
  const upstreamName = upstreamLabel(view || carrier);
  const shownMark = view || carrier;
  $("#provider-logo").src = upstreamIcon(shownMark);
  // Qoder ships a rounded-square tile; clipping it into the circular slot
  // the other upstreams use would cut its corners off, so the node swaps to
  // the same rounded-square box for that provider. CodeArts' mark is Huawei's
  // flat logo on a transparent square, Kiro's is its own "K" on a square, and
  // Raccoon's is a bare transparent drawing, so all three want that slot too.
  $("#provider-logo").parentElement?.classList.toggle("tile",
    shownMark?.provider === "qoder" || shownMark?.provider === "codearts" || shownMark?.provider === "kiro" || shownMark?.provider === "agy-cli" || shownMark?.provider === "raccoon");
  // The subtitle names the account being shown, never the gateway. Falling
  // back to `state.snapshot.domain` printed the ROUTE account's host under a
  // different account's name — a CodeArts account was drawn as
  // www.workbuddy.ai whenever the route was a WorkBuddy one.
  $("#account-plan").textContent = view?.domain || upstreamName;
  renderAccountIdentity();
  // The health card describes the gateway's route, so its own domain is right
  // here; a route with no host recorded still names its upstream instead of
  // showing an empty line.
  $("#health-domain").textContent = carrier?.domain || state.snapshot.domain || upstreamName;
  $("#health-codex").textContent = codexOn ? "已接入" : "未接入";
  $("#health-claude").textContent = claudeOn ? "已接入" : "未接入";
  $("#codex-connect-state").textContent = codexOn ? "已接入" : "未接入";
  $("#codex-connect-state").classList.toggle("on", codexOn);
  $("#claude-connect-state").textContent = claudeOn ? "已接入" : "未接入";
  $("#claude-connect-state").classList.toggle("on", claudeOn);
  $("#health-zcode").textContent = zcodeOn ? "已接入" : "未接入";
  $("#zcode-connect-state").textContent = zcodeOn ? "已接入" : "未接入";
  $("#zcode-connect-state").classList.toggle("on", zcodeOn);
  $("#vscode-connect-state").textContent = vscodeOn ? "已接入" : "未接入";
  $("#vscode-connect-state").classList.toggle("on", vscodeOn);
  $("#dsh-connect-state").textContent = dshOn ? "已接入" : "未接入";
  $("#dsh-connect-state").classList.toggle("on", dshOn);
  // One switch per client: checked means wired. A switch running its
  // connect command keeps its own state — a poll must not render the old
  // state over it, nor re-enable it mid-flight.
  const setAgentSwitch = (id, stateKey, on) => {
    const box = $(`#${id}`);
    const pending = state.agentPending.has(stateKey);
    box.checked = pending ? state.agentPending.get(stateKey) : on;
    box.disabled = pending;
  };
  setAgentSwitch("codex-connect", "codex", codexOn);
  setAgentSwitch("claude-connect", "claudeDesktop", claudeOn);
  setAgentSwitch("zcode-connect", "zcode", zcodeOn);
  setAgentSwitch("vscode-connect", "vscode", vscodeOn);
  setAgentSwitch("dsh-connect", "dsh", dshOn);
  // The settings page owns the port field now; keep it from being cleared
  // while the user is typing, and only fill it once.
  const portField = $("#gateway-port");
  if (portField && document.activeElement !== portField && !portField.value) {
    portField.value = state.snapshot.gateway ? String(new URL(state.snapshot.gateway).port) : "";
  }
  // The privacy switch is a setting, not a per-account state: read it once,
  // and never while the user is flipping it. The routing switch beside it
  // rides on the same read.
  const hideDshBox = $("#hide-dsh");
  const fallbackBox = $("#model-fallback");
  if (hideDshBox && !state.hideDshPending) {
    if (!state.hideDshLoaded) {
      state.hideDshLoaded = true;
      window.lane.gatewaySettings()
        .then((settings) => {
          if (!state.hideDshPending) hideDshBox.checked = settings.hideDsh !== false;
          if (fallbackBox && !state.modelFallbackPending) fallbackBox.checked = settings.modelFallback !== false;
        })
        .catch(() => { state.hideDshLoaded = false; });
    }
  }
  // The outbound guard's menu is the one privacy control still on this page;
  // the request-redaction switches and rule details live on the 脱敏 page and
  // load there. Reading the same settings object here keeps the menu in step.
  const egressSelect = $("#egress-select");
  if (egressSelect && !state.egressLoaded && !state.redactPending) {
    state.egressLoaded = true;
    window.lane.gatewaySettings()
      .then((settings) => {
        if (document.activeElement !== $("#egress-trigger")) {
          setEgressSelection(egressSelect, settings.egressMode || "monitor");
        }
      })
      .catch(() => { state.egressLoaded = false; });
  }
  renderEgress();
  // Every address shown in the UI derives from the snapshot, so a saved
  // port change is reflected everywhere once the gateway restarts on it.
  // (The sidebar shows none of them: that corner is blank by design.)
  const address = (state.snapshot.gateway || "http://127.0.0.1:3426").replace(/^https?:\/\//, "");
  $("#lane-address").textContent = address;
  $("#health-address").textContent = address;
  $("#codex-address").textContent = `${address}/v1`;
  $("#claude-address").textContent = address;
  $("#zcode-address").textContent = address;
  $("#vscode-address").textContent = `${address}/v1`;
  $("#dsh-address").textContent = address;
  // The cards name the config file Lane actually writes, read from the status
  // snapshot. A hard-coded path was wrong as soon as CODEX_HOME / ZCODE_HOME
  // / DSH_HOME pointed somewhere else, and a hard-coded model name went
  // stale the moment the account's catalogue changed.
  const setAgentPath = (id, value) => {
    const node = $(`#${id}`);
    if (!node) return;
    node.textContent = value || "未检测到配置文件";
    node.title = value || "";
  };
  setAgentPath("codex-path", agents?.codex?.configPath);
  setAgentPath("claude-path", agents?.claudeDesktop?.modeConfig);
  setAgentPath("zcode-path", agents?.zcode?.configPath);
  setAgentPath("vscode-path", agents?.vscode?.configPath);
  setAgentPath("dsh-path", agents?.dsh?.configPath);
  // The account the node describes, not the route: each account's own
  // figures ride in the snapshot, so the card shows the balance that belongs
  // to the name above it.
  const shownAccount = providerViewAccount();
  renderCredits(shownAccount ? (shownAccount.credits || null) : (signedIn ? state.snapshot.usage : null));
  $("#data-path").textContent = state.snapshot.dataDir || "%LOCALAPPDATA%\\lane";
  $("#log-name").textContent = state.snapshot.ownsGateway === false ? "lane.log" : "desktop.log";
  $("#app-version").textContent = state.snapshot.version ? `v${state.snapshot.version}` : "—";
  // A toggle that is still running its command keeps its own state: the
  // autostart call spawns PowerShell with a 30s timeout, and a poll tick
  // that lands first would visibly snap the switch back and invite a second
  // flip.
  if (!state.autostartPending) $("#autostart").checked = Boolean(state.snapshot.autostart);

  renderModels(state.snapshot.catalogue || models || [], state.snapshot.freeAllowance || null, state.snapshot.modelGate || null);
  renderStallAlarm();
  renderUsageRecent();
  renderAccounts();
  renderCheckin();
  renderChatModels();
}

// ---- the frameless window's titlebar --------------------------------------
//
// The window has no OS titlebar on Windows, so this strip carries the drag
// surface and the three buttons. A double-click on the drag area toggles
// maximise, the way a native titlebar does; the glyph beside the maximise
// button switches to "restore" while the window is maximised.
function applyMaximized(maximized) {
  document.documentElement.toggleAttribute("data-maximized", Boolean(maximized));
  const btn = document.querySelector('[data-win-action="toggle-maximize"]');
  if (btn) btn.setAttribute("aria-label", maximized ? "还原" : "最大化");
}

async function syncWindowState() {
  try {
    const state = await window.lane.windowState();
    applyMaximized(state?.maximized);
  } catch {}
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-win-action]");
  if (!button) return;
  const action = button.dataset.winAction;
  try {
    const result = await window.lane.windowAction(action);
    if (action === "toggle-maximize") applyMaximized(result?.maximized);
  } catch {}
});

// Double-clicking the empty part of the strip toggles maximise, as the OS does.
document.addEventListener("dblclick", async (event) => {
  if (!event.target.closest(".titlebar-drag")) return;
  try {
    const result = await window.lane.windowAction("toggle-maximize");
    applyMaximized(result?.maximized);
  } catch {}
});

// Keep the glyph honest through a maximise done by any route: a drag to the
// screen edge, a double-click, a keyboard shortcut.
// A drag on the window edge fires resize on every pixel; the glyph does not
// need to know faster than this.
let windowStateTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(syncWindowState, 120);
});

// The route's agent slot shows whichever agent sent the latest request,
// falling back to the connected one, and the workflow lists both.
function renderRouteAgent(last, { codexOn, claudeOn, zcodeOn, vscodeOn, dshOn }) {
  // The AGENT node shows every client that is wired, so the route reads the
  // same whether one, two or all of them are in use. Each mark carries its
  // own name under its logo: Codex's star and Claude's asterisk read alike
  // at this size, so a joined name line left the marks unattributable.
  const clients = [
    { on: codexOn, mark: "#client-codex-mark", full: "Codex" },
    { on: claudeOn, mark: "#client-claude-mark", full: "Claude Desktop" },
    { on: zcodeOn, mark: "#client-zcode-mark", full: "ZCode" },
    { on: vscodeOn, mark: "#client-vscode-mark", full: "VS Code" },
    { on: dshOn, mark: "#client-dsh-mark", full: "DeepSeek Harness" }
  ];
  const live = clients.filter((client) => client.on);
  for (const client of clients) {
    $(client.mark).classList.toggle("hidden", !client.on);
  }
  const none = live.length === 0;
  // Two or more marks label themselves, so the name line would only repeat
  // them; one mark shows the full name below instead of its short label.
  const nameNode = $("#client-name");
  nameNode.textContent = none ? "无智能体接入" : live.length === 1 ? live[0].full : "";
  nameNode.classList.toggle("hidden", live.length > 1);
  for (const client of live) {
    $(`${client.mark} span`)?.classList.toggle("hidden", live.length === 1);
  }
  // "工作模型" only while a request is on the wire, else a quiet hint.
  const working = last?.status === "running";
  $("#client-model").textContent = working
    ? `工作模型 ${last.model}`
    : none ? "等待接入" : "等待请求";
  $("#client-state").textContent = none ? "未接入" : "已接入";
  $("#client-state").previousElementSibling.classList.toggle("off", none);
}

export async function command(command, options = {}, success = "操作完成") {
  try {
    await window.lane.command(command, options);
    toast(success);
    await refresh({ quiet: true });
  } catch (error) {
    toast(error.message || String(error), true);
  }
}

$$(".nav").forEach((button) => button.addEventListener("click", () => go(button.dataset.view)));
// In-page shortcuts ("前往「脱敏」" in 设置) use the same view switch as the
// sidebar, so a moved control keeps one navigation path.
document.addEventListener("click", (event) => {
  const target = event.target.closest("[data-goto]");
  if (target) go(target.dataset.goto);
});
$("#refresh-agents").addEventListener("click", () => refresh());
$("#refresh-models").addEventListener("click", () => refresh());

// One switch per client: checked means wired. The intent is the checkbox's
// own new state; the switch is disabled for the command's duration so a poll
// cannot render over it and a second flip cannot race the first.
const AGENT_TOGGLES = [
  ["codex-connect", "codex", "codex", "Codex 已接入，请新建会话", "Codex 已断开"],
  ["claude-connect", "claudeDesktop", "claude-desktop", "Claude Desktop 已接入，请重启客户端", "Claude Desktop 已断开"],
  ["zcode-connect", "zcode", "zcode", "ZCode 已接入", "ZCode 已断开"],
  ["vscode-connect", "vscode", "vscode", "VS Code 已接入，请重载窗口", "VS Code 已断开"],
  ["dsh-connect", "dsh", "dsh", "DeepSeek Harness 已接入，请重启客户端", "DeepSeek Harness 已断开"]
];
for (const [id, stateKey, agent, wired, dropped] of AGENT_TOGGLES) {
  $(`#${id}`).addEventListener("change", () => {
    const on = $(`#${id}`).checked;
    state.agentPending.set(stateKey, on);
    $(`#${id}`).disabled = true;
    command(on ? "connect" : "disconnect", { agent }, on ? wired : dropped)
      .finally(() => {
        state.agentPending.delete(stateKey);
        $(`#${id}`).disabled = false;
        refresh({ quiet: true });
      });
  });
}

$("#test-route").addEventListener("click", async () => {
  const button = $("#test-route");
  button.disabled = true;
  button.textContent = "正在测试…";
  try {
    const result = await window.lane.test();
    toast(result.ok ? `链路正常 · ${result.elapsed}ms · ${result.text}` : `测试失败：${result.text}`, !result.ok);
    await refresh({ quiet: true });
  } catch (error) {
    toast(`测试失败：${error?.message || error}`, true);
  } finally {
    button.disabled = false;
    button.textContent = "测试链路";
  }
});

$("#open-data").addEventListener("click", () => window.lane.open("data"));
$("#open-log").addEventListener("click", () => window.lane.open("log"));

$("#refresh-route").addEventListener("click", () => refresh());
$("#quit-app").addEventListener("click", async () => {
  if (!confirm("退出 Lane 会同时停止本地网关，确定吗？")) return;
  await window.lane.quit();
});

window.lane.onSignIn(async ({ error } = {}) => {
  // The event only ever arrives when a sign-in finished: it failed if it
  // carries an error, otherwise the account landed and the window refreshes.
  if (error) toast(`登录失败：${error}`, true);
  else toast("登录成功");
  await refresh({ quiet: true });
});

// Restore the user's client order before the first poll paints the page. The
// poll itself never reorders rows, so the saved sequence stays in place.
loadAgentOrder();
refresh();
// Nothing reads the snapshot while the window is hidden in the tray or
// minimised: each tick is an IPC round trip plus a full re-render of the
// account list and the request rows, for a page no one is looking at. The
// timer keeps its cadence and the tick is skipped instead, so coming back is
// one immediate refresh rather than a wait for the next slot.
setInterval(() => {
  // The usage page already has its own numbers and a range control; polling
  // status behind it would only redraw the request list under the user.
  if (state.activeView === "activity") return;
  if (document.hidden) return;
  refresh({ quiet: true });
}, 3000);
// Becoming visible again means the snapshot aged while the page was hidden,
// so it is read once on the way back instead of waiting up to one period.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (state.activeView === "activity") return;
  refresh({ quiet: true });
});
