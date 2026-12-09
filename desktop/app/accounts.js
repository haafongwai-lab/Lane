import { $ } from "./util.js";
import { esc, creditView } from "../format.js";
import { maskName, maskId, creditNumber, upstreamLabel, upstreamIcon, toast } from "./shared.js";
import { state } from "./state.js";
import { refresh, go, renderAccountIdentity } from "../app.js";
import { renderModels } from "./models.js";

// ---- accounts -------------------------------------------------------------

// Every signed-in account stays in the list; one of them is the route and
// the rest wait, switched on or off, without losing their sign-in.
//
// The row carries the account's own check-in state, so the daily card beside
// it only has to show the schedule and the day's progress.

// Which account the PROVIDER node is describing. The node used to name the
// route account, which is the one left over from the single-account design
// and never changes on its own: with several accounts serving models the
// card sat on a stale name. It now follows the pool, defaulting to the first
// account switched in, and a click picks another.

export function providerViewAccount() {
  const serving = (state.snapshot?.accounts || []).filter((item) => item.routable === true);
  if (!serving.length) return null;
  const picked = serving.find((item) => item.id === state.providerViewId);
  return picked || serving[0];
}

export function renderAccounts() {
  const accounts = state.snapshot.accounts || [];
  $("#account-count").textContent = accounts.length ? `${accounts.length} 个` : "";
  // A sign-in that failed leaves a line here: the toast is gone after three
  // seconds, and a missing account otherwise looks like nothing happened.
  const failed = state.snapshot.signInError || "";
  const errorNode = $("#accounts-error");
  errorNode.hidden = !failed;
  errorNode.textContent = failed ? `上次登录未完成：${failed}` : "";
  const list = $("#account-list");
  const foot = $("#accounts-foot");
  // The toggle reflects the stored preference even when the list is empty.
  const maskButton = $("#account-mask");
  if (maskButton) {
    maskButton.textContent = state.accountMasked ? "显示" : "打码";
    maskButton.setAttribute("aria-pressed", String(state.accountMasked));
    maskButton.classList.toggle("on", state.accountMasked);
  }
  if (!accounts.length) {
    list.innerHTML = '<div class="empty">还没有账号。点「添加账号」登录上游。</div>';
    foot.textContent = "";
    return;
  }
  const shownName = (account) => (state.accountMasked ? maskName(account.label) : account.label);
  // No single account carries requests any more: a request goes to whichever
  // account owns the model it names, so naming one here was a leftover from
  // the single-route design and pointed at an account that may serve nothing.
  // What is worth saying is which accounts are in the pool at all.
  const serving = accounts.filter((account) => (state.routablePending.get(account.id) ?? account.routable === true));
  foot.textContent = serving.length
    ? `${serving.length} 个账号供模型${serving.length <= 2 ? `：${serving.map(shownName).join("、")}` : ""}`
    : "还没有账号供模型，客户端读不到模型";
  const checkin = new Map((state.snapshot.checkin?.accounts || []).map((item) => [item.id, item]));
  list.innerHTML = accounts.map((account) => {
    const routable = state.routablePending.get(account.id) ?? account.routable === true;
    // No "default" badge and no locked row: which account carries a request
    // follows the model being asked for, not a chosen primary. The footer
    // still names the account that happens to be carrying right now.
    const tags = [
      account.enterpriseId ? '<em class="tag-soft">企业</em>' : "",
      account.site === "workbuddy-ai" ? '<em class="tag-soft">海外</em>' : "",
      (account.provider === "trae" || account.provider === "qoder" || account.provider === "codearts" || account.provider === "kiro" || account.provider === "agy-cli" || account.provider === "raccoon") ? `<em class="tag-soft">${upstreamLabel(account)}</em>` : "",
      routable ? "" : '<em class="tag-soft">不供模型</em>'
    ].filter(Boolean).join("");
    return `
    <div class="account-row" data-id="${esc(account.id)}">
      <div class="account-avatar${account.provider === "qoder" || account.provider === "codearts" || account.provider === "kiro" || account.provider === "agy-cli" || account.provider === "raccoon" ? " tile" : ""}"><img src="${upstreamIcon(account)}" alt=""></div>
      <div class="account-main">
        <div class="account-title"><b>${esc(shownName(account))}</b>${tags}</div>
        <div class="account-meta">
          <span class="account-host">${esc(account.domain || upstreamLabel(account))}</span>
          <i>·</i>
          <code>${esc(state.accountMasked ? maskId(account.id) : account.id.slice(0, 8))}</code>
          ${checkinChip(checkin.get(account.id))}
          ${creditsChip(account)}
        </div>
      </div>
      <div class="account-actions">
        <label class="account-toggle" data-tip="${routable ? "该账号的模型可供客户端使用，点此退出模型池" : "该账号的模型不参与路由，点此加入模型池（同供应商可多开）"}">
          <span class="account-toggle-label">供模型</span>
          <span class="switch small"><input type="checkbox" data-act="routable"${routable ? " checked" : ""}><span></span></span>
        </label>
        <button class="icon-mini" data-act="remove" data-tip="移除账号" aria-label="移除账号">✕</button>
      </div>
    </div>`;
  }).join("");
}

// One chip per account, in the row it belongs to, instead of a second list
// to read against.
function checkinChip(item) {
  if (!item) return '<span class="account-chip idle">今日未签到</span>';
  if (item.status === "done") {
    return `<span class="account-chip ok">${item.reward ? `已签到 +${esc(item.reward)}` : "已签到"}</span>`;
  }
  if (item.status === "failed") return '<span class="account-chip warn">签到失败</span>';
  // The day's credits are claimed by hand behind a captcha, so Lane cannot
  // claim them: the chip says where to, instead of "今日未签到" reading as a
  // missed task (Raccoon 0.1.25).
  if (item.status === "manual") {
    return `<span class="account-chip idle" data-tip="${esc(item.message || "今日积分需在客户端手动领取")}">需手动领取</span>`;
  }
  // No daily claim exists on this upstream at all, so "未签到" would read as a
  // missed task. The wording is the one that fits every such upstream: Kiro
  // and Trae grant credits with the plan, and WorkBuddy's overseas build does
  // the same.
  if (item.status === "unavailable") {
    return `<span class="account-chip idle" data-tip="${esc(item.message || "该供应商没有签到活动")}">无需签到</span>`;
  }
  return '<span class="account-chip idle">今日未签到</span>';
}

// The account's own balance, read behind the status poll: the first snapshot
// after a start answers null (the read runs behind it), and the figure fills
// in on the next tick. A failing read says so rather than showing a number
// the upstream did not report.
function creditsChip(account) {
  const view = creditView(account.credits);
  if (!view) {
    if (account.credits?.error) {
      // A sign-in the upstream refused is not a billing glitch: the chip says
      // which it is, because this row is where the account is managed.
      const expired = account.credits?.signIn === "expired";
      return `<span class="account-chip ${expired ? "warn" : "idle"}" data-tip="${esc(account.credits.error)}">${expired ? "需重新登录" : "积分不可用"}</span>`;
    }
    return '<span class="account-chip idle">积分 …</span>';
  }
  // A prepaid balance only falls: there is no cycle percent to warn about.
  if (view.prepaid) {
    const prefix = view.unit === "usd" ? "$" : "";
    return `<span class="account-chip" data-tip="${esc("预付积分余额")}">剩余 ${prefix}${creditNumber(view.left)}</span>`;
  }
  // Ninety percent gone is the point where the next long task may not fit;
  // below that the plain chip keeps the list calm.
  const tone = view.percent >= 90 ? " warn" : "";
  const prefix = view.unit === "usd" ? "$" : "";
  const tip = [`本周期已用 ${creditNumber(view.used)} / ${creditNumber(view.limit)}（${Math.round(view.percent)}%）`];
  if (view.resetsAt) tip.push(`${new Date(view.resetsAt).toLocaleDateString("zh-CN")} 重置`);
  if (view.runsOutAt) tip.push(`${new Date(view.runsOutAt).toLocaleDateString("zh-CN")} 未用额度过期`);
  return `<span class="account-chip${tone}" data-tip="${esc(tip.join(" · "))}">剩余 ${prefix}${creditNumber(view.left)}</span>`;
}

// The next time the scheduler will fire, as "今天 09:00" / "明天 21:30".
function nextCheckinText(settings) {
  const now = new Date();
  const next = new Date(now);
  next.setHours(settings.hour, settings.minute, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  const hm = `${String(settings.hour).padStart(2, "0")}:${String(settings.minute).padStart(2, "0")}`;
  return `${next.getDate() === now.getDate() ? "今天" : "明天"} ${hm}`;
}

// The 保存 button exists only while the typed time differs from the saved
// one — a resting card reads as "already saved", not as a form.
function syncCheckinSave(settings) {
  const hour = Number($("#checkin-hour").value);
  const minute = Number($("#checkin-minute").value);
  const dirty = hour !== Number(settings.hour) || minute !== Number(settings.minute)
    || !Number.isInteger(hour) || hour < 0 || hour > 23
    || !Number.isInteger(minute) || minute < 0 || minute > 59;
  $("#checkin-save").hidden = !dirty;
}

export function renderCheckin() {
  const checkin = state.snapshot.checkin || {};
  const settings = checkin.settings || { enabled: true, hour: 9, minute: 0 };
  const enabled = $("#checkin-enabled");
  if (document.activeElement !== enabled) enabled.checked = settings.enabled !== false;
  const hour = $("#checkin-hour");
  const minute = $("#checkin-minute");
  if (document.activeElement !== hour) hour.value = String(settings.hour).padStart(2, "0");
  if (document.activeElement !== minute) minute.value = String(settings.minute).padStart(2, "0");
  syncCheckinSave(settings);

  // Accounts that never have a claim are not part of "日签到" accounting;
  // counting them leaves the day's count permanently short of its total.
  const accounts = checkin.accounts || [];
  const items = accounts.filter((item) => item.enabled && item.status !== "unavailable");
  const done = items.filter((item) => item.status === "done").length;
  const failed = items.filter((item) => item.status === "failed").length;
  const total = items.length;
  const reward = items.reduce((sum, item) => {
    const n = Number(item.reward);
    return Number.isFinite(n) ? sum + n : sum;
  }, 0);

  // One sentence answers "how is today going"; everything else on the card
  // is schedule or failure detail. The node is named stateNode, not state:
  // a local `state` would shadow the imported store for the whole function
  // body and put the read above into its temporal dead zone.
  const stateNode = $("#checkin-state");
  const sub = $("#checkin-state-sub");
  const hhmm = `${String(settings.hour).padStart(2, "0")}:${String(settings.minute).padStart(2, "0")}`;
  const retryNote = failed ? `${failed} 个失败，稍后自动重试` : "";
  if (!total) {
    stateNode.textContent = accounts.length ? "暂无可签到的账号" : "还没有账号";
    sub.textContent = accounts.length ? "开启的账号到点自动签到" : "登录账号后每天自动领取积分";
  } else if (settings.enabled === false) {
    stateNode.textContent = "自动签到已关闭";
    sub.textContent = `打开开关后每天 ${hhmm} 定时领取`;
  } else if (done === total) {
    stateNode.textContent = `今日已全部签到（${done}/${total}）`;
    sub.textContent = `${reward > 0 ? `共领 ${creditNumber(reward)} 积分 · ` : ""}明天 ${hhmm} 再来`;
  } else if (done === 0) {
    stateNode.textContent = "今日还未签到";
    sub.textContent = retryNote || `自动签到 ${nextCheckinText(settings)}`;
  } else {
    stateNode.textContent = `今日已签 ${done} / ${total}`;
    sub.textContent = retryNote || `下次自动签到 ${nextCheckinText(settings)}`;
  }

  // Only what needs attention stays below the state line: a failure, or a
  // day's credits only the user can claim (Raccoon 0.1.25).
  const issues = items.filter((item) => item.status === "failed");
  const manual = items.filter((item) => item.status === "manual");
  const list = $("#checkin-list");
  list.hidden = issues.length === 0 && manual.length === 0;
  list.innerHTML = [
    ...issues.map((item) => `
    <div class="checkin-item">
      <span>${esc(state.accountMasked ? maskName(item.label) : item.label)}</span>
      <b class="err">${esc(item.error || "签到失败")}</b>
    </div>`),
    ...manual.map((item) => `
    <div class="checkin-item">
      <span>${esc(state.accountMasked ? maskName(item.label) : item.label)}</span>
      <b>${esc(item.message || "需手动领取")}</b>
    </div>`)
  ].join("");
}

async function accountAction(action, id, options = {}) {
  try {
    await window.lane.account(action, id, options);
    toast({
      enabled: options.enabled ? "已启用账号" : "已关闭账号",
      routable: options.routable ? "该账号已加入模型池" : "该账号已退出模型池",
      remove: "已移除账号"
    }[action] || "操作完成");
    await refresh({ quiet: true });
  } catch (error) {
    toast(error.message || String(error), true);
  }
}

async function signIn(site = "workbuddy", inputs = {}) {
    const siteNames = { "workbuddy": "WorkBuddy", "workbuddy-ai": "WorkBuddy AI", "trae-cn": "Trae CN", "trae-global": "Trae Global", "qoder": "Qoder", "qoder-cn": "Qoder CN", "codearts": "CodeArts", "codearts-intl": "CodeArts 国际站", "kiro": "Kiro", "agy-cli": "Antigravity (agy CLI)", "raccoon": "商汤小浣熊" };
  try {
    // agy-cli's host hook installs Google's Antigravity CLI on first use; the
    // download runs before the Google page opens, so say why the click waits.
    if (site === "agy-cli" && !inputs.code) toast("正在准备 Antigravity CLI（首次使用会自动安装）…");
    // Raccoon's desktop method opens no page at all: it reads the Raccoon
    // client's own sign-in on this machine, so there is nothing to open and
    // nothing to wait for.
    if (site === "raccoon" && inputs.desktop) toast("正在读取本机小浣熊客户端的登录态…");
    const result = await window.lane.signIn({ site, ...inputs });
    // agy-cli's Google sign-in opens a page and then waits for its code.
    if (result.code) {
      if (result.url) await window.lane.openURL(result.url);
      const form = $("#agy-code");
      if (form) {
        form.hidden = false;
        $("#agy-code-input")?.focus();
      }
      toast("已打开 Google 登录页，请把页面上的验证码粘贴回来");
      return;
    }
    closeAddMenu();
    if (result.url) await window.lane.openURL(result.url);
    // The desktop method returns no URL: its callback already completed, and
    // saying a page was opened would be a lie about what happened.
    toast(result.url
      ? `已打开 ${siteNames[site] || site} 登录页，完成后会自动更新状态`
      : `${siteNames[site] || site} 已登录，正在读取账号`);
  } catch (error) {
    toast(`登录失败：${error.message}`, true);
  }
}

// Kiro is the one upstream that asks how to sign in before it opens a page.
// Its three ways are rows of the same 添加账号 menu, so picking a row is the
// answer; IAM Identity Center asks two more things (the organization's Start
// URL and region) and opens that form under its own row, in place.
function closeAddMenu() {
  $("#add-menu").hidden = true;
  const enterprise = $("#kiro-enterprise");
  if (enterprise) enterprise.hidden = true;
  const code = $("#agy-code");
  if (code) code.hidden = true;
}

async function completeAgyCode(code) {
  try {
    await window.lane.signIn({ site: "agy-cli", code });
  } catch (error) {
    toast(`登录失败：${error.message}`, true);
  }
}

function kiroEnterpriseInputs() {
  const startUrl = String($("#kiro-start-url")?.value || "").trim();
  const region = String($("#kiro-region")?.value || "").trim();
  if (!/^https:\/\//i.test(startUrl)) {
    toast("请填写组织的 HTTPS Start URL", true);
    return null;
  }
  // The plugin refuses a region that is not an AWS region's shape, so the
  // empty case (its own default) is the only one left alone.
  if (region && !/^[a-z]{2}-[a-z]+-\d$/.test(region)) {
    toast("AWS 区域形如 us-east-1", true);
    return null;
  }
  return { loginMethod: "enterprise", startUrl, region };
}

$("#add-menu").addEventListener("click", (event) => {
  // The IAM form's own controls must not be read as a way to sign in.
  if (event.target.closest("#kiro-enterprise")) {
    if (!event.target.closest("#kiro-enterprise-go")) return;
    const inputs = kiroEnterpriseInputs();
    if (!inputs) return;
    closeAddMenu();
    signIn("kiro", inputs);
    return;
  }
  if (event.target.closest("#agy-code")) {
    if (!event.target.closest("#agy-code-go")) return;
    const code = String($("#agy-code-input")?.value || "").trim();
    if (!code) {
      toast("请粘贴 Google 登录页上的验证码", true);
      return;
    }
    closeAddMenu();
    completeAgyCode(code);
    return;
  }
  const agy = event.target.closest("button[data-agy-method]");
  if (agy) {
    // Keep the menu open: a first sign-in reveals the code field under its row.
    signIn("agy-cli", agy.dataset.agyMethod === "add" ? { addAccount: true } : {});
    return;
  }
  // Raccoon's second row reads the desktop client's own sign-in instead of
  // opening a page; the row above it is the browser flow.
  const raccoon = event.target.closest("button[data-raccoon-desktop]");
  if (raccoon) {
    closeAddMenu();
    signIn("raccoon", { desktop: true });
    return;
  }
  const kiro = event.target.closest("button[data-kiro-method]");
  if (kiro) {
    if (kiro.dataset.kiroMethod === "enterprise") {
      // The two questions come first; the sign-in waits for 继续登录.
      const enterprise = $("#kiro-enterprise");
      if (enterprise) {
        enterprise.hidden = false;
        $("#kiro-start-url")?.focus();
      }
      return;
    }
    closeAddMenu();
    signIn("kiro", { loginMethod: kiro.dataset.kiroMethod });
    return;
  }
  const button = event.target.closest("button[data-site]");
  if (!button) return;
  closeAddMenu();
  signIn(button.dataset.site);
});

$("#quick-signin").addEventListener("click", () => {
  // More than one upstream can sign in now: take the user to the account page
  // and let them pick which one, rather than silently starting WorkBuddy's.
  go("accounts");
  $("#add-menu").hidden = false;
});// Two builds, two sign-in pages: the menu picks which one this account joins.
$("#add-account").addEventListener("click", (event) => {
  event.stopPropagation();
  const menu = $("#add-menu");
  menu.hidden = !menu.hidden;
  // A reopened menu starts from the upstream list, never from a half-filled
  // IAM form left behind by a dismissed one.
  if (menu.hidden) closeAddMenu();
});
document.addEventListener("click", (event) => {
  if (!event.target.closest(".add-account")) closeAddMenu();
});

$("#account-list").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-act]");
  if (!button || button.disabled) return;
  const row = button.closest("[data-id]");
  const id = row?.dataset.id;
  if (!id) return;
  // The 切换 button is gone: with several accounts live at once the route is
  // no longer a single "which one serves" choice, so there is nothing to
  // switch. `activate` stays reachable through the CLI for a default account.
  if (button.dataset.act === "remove") {
    const label = row.querySelector("b")?.textContent || id;
    if (!confirm(`移除账号「${label}」？这会删除 Lane 保存的该账号登录信息。`)) return;
    return accountAction("remove", id);
  }
});
// One mask preference, two pages: the accounts list and the models page's
// source column both read it, so either button flips the same state.
export function toggleAccountMask() {
  state.accountMasked = !state.accountMasked;
  try { localStorage.setItem("lane.accountMasked", state.accountMasked ? "1" : "0"); } catch {}
  renderAccounts();
  renderAccountIdentity();
  // Only repaint models when a catalogue has been read: an empty snapshot
  // would replace the list with the "sign in first" placeholder.
  if (state.snapshot?.catalogue?.length || state.snapshot?.models?.length) {
    renderModels(
      state.snapshot.catalogue || state.snapshot.models || [],
      state.snapshot.freeAllowance || null,
      state.snapshot.modelGate || null
    );
  }
}
$("#account-mask").addEventListener("click", toggleAccountMask);
$("#model-mask")?.addEventListener("click", toggleAccountMask);
$("#account-list").addEventListener("change", (event) => {
  const routableInput = event.target.closest('input[data-act="routable"]');
  if (!routableInput) return;
  const id = routableInput.closest("[data-id]")?.dataset.id;
  if (!id) return;
  const on = routableInput.checked;
  state.routablePending.set(id, on);
  // Only this row is pending. The backend lets several accounts of one
  // provider serve at once (a second account is what failover switches to),
  // so turning this one on must NOT flip its siblings off in the UI. The old
  // mirror did exactly that, which made the switches disagree with the
  // accounts file as soon as two accounts of one provider were enabled.
  accountAction("routable", id, { routable: on }).finally(() => {
    // A slower reply for an older click must not clear a newer click's pending
    // state. Only clear it when it is still the value this command set.
    if (state.routablePending.get(id) === on) state.routablePending.delete(id);
  });
});
$("#checkin-enabled").addEventListener("change", (event) => {
  saveCheckinSettings({ enabled: event.target.checked },
    event.target.checked ? "已开启每日签到" : "已关闭每日签到");
});
// Typing reveals 保存; leaving the saved value hides it again.
["checkin-hour", "checkin-minute"].forEach((id) => {
  $("#" + id).addEventListener("input", () => {
    syncCheckinSave((state.snapshot && state.snapshot.checkin && state.snapshot.checkin.settings) || { hour: 9, minute: 0 });
  });
});
$("#checkin-save").addEventListener("click", () => {
  const hour = Number($("#checkin-hour").value);
  const minute = Number($("#checkin-minute").value);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    toast("时间需要在 0–23 时、0–59 分之间", true);
    return;
  }
  saveCheckinSettings({ hour, minute }, `签到时间已设为 ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`);
});
$("#checkin-now").addEventListener("click", () => runCheckin(""));

// The check-in lives in the account list's head now; the GitHub star link
// went with the welcome card it sat in.

async function saveCheckinSettings(patch, message) {
  try {
    await window.lane.checkinSettings(patch);
    toast(message);
    await refresh({ quiet: true });
  } catch (error) {
    toast(error.message || String(error), true);
  }
}

async function runCheckin(id) {
  const button = id ? null : $("#checkin-now");
  if (button) {
    button.disabled = true;
    button.textContent = "正在签到…";
  }
  try {
    const result = await window.lane.checkin(id);
    const results = result?.results || [];
    const done = results.filter((item) => item.status === "done").length;
    const failed = results.filter((item) => item.status === "failed").length;
    const skipped = results.filter((item) => item.status === "skipped" && item.reason);
    // Builds that grant credits with the plan have nothing to claim; saying
    // "0 done" would imply the round misfired.
    const automatic = results.filter((item) => item.status === "unavailable");
    // Accounts whose credits only a person can claim say so.
    const manual = results.filter((item) => item.status === "manual");
    // A check-in the switch blocked says so, instead of counting zero.
    if (!done && !failed && skipped.length) {
      toast(skipped.map((item) => item.reason).join("；"), true);
    } else if (failed) {
      toast(`签到完成 ${done} 个，失败 ${failed} 个`, true);
    } else if (manual.length) {
      toast(manual[0].message || "有账号的今日积分需在客户端手动领取");
    } else if (!done && automatic.length) {
      toast(automatic[0].message || "积分随账户自动发放，无需签到");
    } else {
      toast(`签到完成 ${done} 个`);
    }
    await refresh({ quiet: true });
  } catch (error) {
    toast(error.message || String(error), true);
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = "立即签到";
    }
  }
}

// The accounts page's own refresh button. The handler was dropped in the
// module split and the button has been inert since; every sibling refresh
// button still works. `refresh` is already imported from ../app.js.
$("#refresh-accounts")?.addEventListener("click", () => refresh());
