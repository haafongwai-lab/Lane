import { $, $$ } from "./util.js";
import {
  esc, credits, rmb, percent, requestState, rateBadge,
  creditWindowOf, creditBreakdown, tokenWindowsOf
} from "../format.js";
import {
  compact, creditNumber, agentLabel, agentIcon, maskName, upstreamLabel, upstreamIcon, toast
} from "./shared.js";
import { state } from "./state.js";
import { refresh, renderAccountIdentity } from "../app.js";
import { providerViewAccount } from "./accounts.js";

// ---- usage ----------------------------------------------------------------

// The overview is computed in main over the whole journal, while this page's
// request list comes from the status snapshot. Both are refreshed together.

let usage = null;
// The page opens on the week view: it is the span people actually compare,
// while "today" is one click away at the left of the segmented control.
let usageRange = "7d";
// Which account's allowance the quota card shows. Empty means "follow the
// card above it": the same account the PROVIDER node describes, which is the
// first one switched into the pool. It used to mean the route account, and
// the route is a field left over from the single-account design — it stays on
// whatever was chosen last, so the card sat on that account forever.

/**
 * The account whose allowance the card should read.
 *
 * An explicit pick wins; otherwise the PROVIDER node's account, so the two
 * cards describe the same one. The route account is the last resort, for an
 * install whose pool is still empty.
 */
function quotaAccountId() {
  return state.usageAccountId || providerViewAccount()?.id || state.snapshot?.activeId || "";
}
let usageLoading = false;
let usageQueued = false;

// A range switch while a read is in flight must not be dropped: without
// queueing, the page would keep showing the old range while the control says
// the new one. One trailing reload is enough, whatever was clicked meanwhile.
export async function loadUsage() {
  if (usageLoading) {
    usageQueued = true;
    return;
  }
  usageLoading = true;
  try {
    usage = await window.lane.usage(usageRange, quotaAccountId());
    renderUsage();
  } catch (error) {
    $("#usage-chart").innerHTML = `<div class="empty">${esc(error.message || "读取用量失败")}</div>`;
  } finally {
    usageLoading = false;
    if (usageQueued) {
      usageQueued = false;
      loadUsage();
    }
  }
}

function renderUsage() {
  if (!usage) return;
  const { totals, series, models, quota } = usage;

  // One line of headline figures replaces the four metric cards: the totals
  // still read at a glance, and the chart below carries the detail. The
  // credits figure is what the upstream charged (its own `credit` report); the
  // money line under it converts that same figure at the plan's rate.
  $("#usage-summary").innerHTML = [
    `<b>${credits(totals.credits)}</b> 积分`,
    `<b>${totals.requests}</b> 次请求`
  ].join(" · ");
  const money = $("#usage-estimate");
  // Trae and other cycle-billed upstreams report token counts but no
  // per-request charge, so their rows carry credits: null. Saying nothing
  // made those requests look untracked; name the upstream's billing model
  // and show the tokens Lane did count, and point at the cycle quota card.
  const unbilled = Number(totals.unbilledRequests) || 0;
  const unbilledTokens = Number(totals.unbilledTokens) || 0;
  if (unbilled > 0) {
    money.hidden = false;
    money.textContent = `其中 ${unbilled} 次请求上游未逐请求计费（按周期额度结算），本机统计 ${compact(unbilledTokens)} tokens；周期额度见右侧卡片`;
  } else {
    money.hidden = !(totals.credits > 0);
    money.textContent = totals.credits > 0
      ? `折合 ¥${rmb(totals.credits)} · 按 10 元 = 200 积分换算`
      : "";
  }

  // The range control comes back with the report, so a stale tab can't
  // leave the page showing one range and offering another.
  for (const button of $$("#usage-range button")) {
    button.classList.toggle("active", button.dataset.range === usage.range);
    button.setAttribute("aria-selected", String(button.dataset.range === usage.range));
  }

  // The page's age is part of the figure: credits are read from a cache, so
  // say when they were last read rather than implying they are live.
  const stamp = usage.at ? new Date(usage.at).toLocaleTimeString("zh-CN", { hour12: false }) : "";
  $("#usage-updated").textContent = stamp ? `更新于 ${stamp}` : "";

  renderUsageChart(series);
  renderUsageQuota(quota);
  renderUsageModels(models, totals);
  renderUsageRecent();
}

// A smooth area trend for the daily spend. The old bar chart reserved a fixed
// 72px slot per day and centred a 16px bar in it, so a week of data floated in
// a wide panel with most of the card empty. This draws the same numbers as one
// continuous line across the full width: a soft area, a thin curve, a dot on
// every day that spent something, and the peak labelled in place.
function niceCeil(value) {
  if (!(value > 0)) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 7.5, 10]) {
    if (step * magnitude >= value) return step * magnitude;
  }
  return 10 * magnitude;
}

// Monotone cubic interpolation (Fritsch-Carlson): a smooth curve that never
// overshoots a day's own value, so the line cannot dip below zero or invent a
// peak between two quiet days.
function trendPath(points) {
  const n = points.length;
  if (n < 2) return "";
  const dx = [];
  const slope = [];
  for (let i = 0; i < n - 1; i += 1) {
    dx[i] = points[i + 1].x - points[i].x;
    slope[i] = dx[i] ? (points[i + 1].y - points[i].y) / dx[i] : 0;
  }
  const m = new Array(n);
  m[0] = slope[0];
  m[n - 1] = slope[n - 2];
  for (let i = 1; i < n - 1; i += 1) {
    m[i] = slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2;
  }
  for (let i = 0; i < n - 1; i += 1) {
    if (!slope[i]) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / slope[i];
    const b = m[i + 1] / slope[i];
    const h = Math.hypot(a, b);
    if (h > 3) {
      m[i] = (3 / h) * a * slope[i];
      m[i + 1] = (3 / h) * b * slope[i];
    }
  }
  let d = `M${points[0].x.toFixed(2)},${points[0].y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const p = points[i];
    const q = points[i + 1];
    d += ` C${(p.x + dx[i] / 3).toFixed(2)},${(p.y + (m[i] * dx[i]) / 3).toFixed(2)} ` +
      `${(q.x - dx[i] / 3).toFixed(2)},${(q.y - (m[i + 1] * dx[i]) / 3).toFixed(2)} ` +
      `${q.x.toFixed(2)},${q.y.toFixed(2)}`;
  }
  return d;
}

function renderUsageChart(series) {
  const node = $("#usage-chart");
  const active = series.filter((item) => (item.requests || 0) > 0);
  if (!active.length) {
    node.innerHTML = '<div class="empty">所选区间内还没有请求。</div>';
    return;
  }
  const billedPeak = Math.max(...series.map((item) => Number(item.credits) || 0), 0);
  const estimatedPeak = Math.max(...series.map((item) => Number(item.estimatedCredits) || 0), 0);
  // Token consumption is drawn as a second series on its own axis. Credits and
  // tokens have different units and magnitudes, so sharing one scale would
  // flatten whichever is smaller into a straight line.
  const tokenPeak = Math.max(...series.map((item) => Number(item.totalTokens) || 0), 0);
  const hasTokens = tokenPeak > 0;
  if (!(billedPeak > 0) && !hasTokens) {
    node.innerHTML = '<div class="empty">本区间上游按周期额度结算，未逐请求返回扣费，积分趋势无数据；token 用量见模型与请求列表。</div>';
    return;
  }
  const W = 720;
  const H = 236;
  // The token axis needs its own gutter on the right, matching the credits
  // axis on the left. Without it the right-hand labels would sit on the plot.
  const pad = { top: 26, right: hasTokens ? 62 : 16, bottom: 30, left: 48 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const maxCredits = Math.max(...series.map((item) => Number(item.credits) || 0), 0);
  // A little headroom above the peak keeps its label inside the plot.
  const yMax = niceCeil(maxCredits * 1.12 || 1);
  const tokenMax = niceCeil(tokenPeak * 1.12 || 1);
  const n = series.length;
  const xAt = (i) => (n === 1 ? pad.left + plotW / 2 : pad.left + (plotW * i) / (n - 1));
  const yAt = (v) => pad.top + plotH - (Math.max(0, Number(v) || 0) / yMax) * plotH;
  const yToken = (v) => pad.top + plotH - (Math.max(0, Number(v) || 0) / tokenMax) * plotH;
  const today = new Date();
  const pad2 = (v) => String(v).padStart(2, "0");
  const todayKey = `${today.getFullYear()}-${pad2(today.getMonth() + 1)}-${pad2(today.getDate())}`;

  const points = series.map((item, i) => ({ x: xAt(i), y: yAt(item.credits), item }));
  const line = trendPath(points);
  const baseline = pad.top + plotH;
  const area = points.length > 1
    ? `${line} L${points[n - 1].x.toFixed(2)},${baseline} L${points[0].x.toFixed(2)},${baseline} Z`
    : "";
  // The token series reuses the same monotone curve and x positions, but is
  // scaled to its own ceiling so a quiet day is visible against a busy one.
  const tokenPoints = hasTokens
    ? series.map((item, i) => ({ x: xAt(i), y: yToken(item.totalTokens), item }))
    : [];
  const tokenLine = hasTokens && tokenPoints.length > 1 ? trendPath(tokenPoints) : "";

  // Horizontal guides at 0, half and full scale, labelled on the left gutter.
  const grid = [0, 0.5, 1].map((t) => {
    const y = pad.top + plotH * (1 - t);
    return `<line class="trend-grid" x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}"></line>` +
      `<text class="trend-axis" x="${pad.left - 10}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${credits(yMax * t)}</text>`;
  }).join("");
  // The token axis on the right, in the same three steps as the credits axis.
  const tokenGrid = hasTokens ? [0, 0.5, 1].map((t) => {
    const y = pad.top + plotH * (1 - t);
    return `<text class="trend-axis trend-token-axis" x="${W - pad.right + 10}" y="${(y + 3.5).toFixed(1)}" text-anchor="start">${compact(tokenMax * t)}</text>`;
  }).join("") : "";

  // One label per point while they fit; a 15-day range thins to every other
  // date plus the last one so labels never touch.
  const step = n > 9 ? Math.ceil(n / 6) : 1;
  const ticks = new Set();
  for (let i = 0; i < n; i += step) ticks.add(i);
  ticks.add(n - 1);
  const xlabels = [...ticks].sort((a, b) => a - b).map((i) => {
    const item = series[i];
    const label = item.date === todayKey
      ? "今天"
      : new Date(`${item.date}T00:00:00`).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
    return `<text class="trend-axis trend-x" x="${xAt(i).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(label)}</text>`;
  }).join("");

  const slot = n === 1 ? plotW : plotW / (n - 1);
  const days = series.map((item, i) => {
    const dayCredits = Number(item.credits) || 0;
    const detail = [
      `${item.date}`,
      `积分 ${credits(item.credits)}`,
      ...(dayCredits > 0 ? [`折合 ¥${rmb(dayCredits)}`] : []),
      `Token ${compact(item.totalTokens)}`,
      `请求 ${item.requests} 次`
    ].join("\n");
    const x = xAt(i);
    const dot = dayCredits > 0
      ? `<circle class="trend-dot" cx="${x.toFixed(1)}" cy="${yAt(dayCredits).toFixed(1)}" r="3.2"></circle>`
      : "";
    // A hollow marker for the token series, so a day whose two values coincide
    // still shows both lines rather than hiding the token under the credit dot.
    const tokenDot = hasTokens && Number(item.totalTokens) > 0
      ? `<circle class="trend-token-dot" cx="${x.toFixed(1)}" cy="${yToken(item.totalTokens).toFixed(1)}" r="3.2"></circle>`
      : "";
    return `<g class="usage-day" data-tip="${esc(detail)}">` +
      `<rect x="${(x - slot / 2).toFixed(1)}" y="${pad.top}" width="${Math.max(slot, 8).toFixed(1)}" height="${plotH}" fill="transparent"></rect>` +
      `<line class="day-line" x1="${x.toFixed(1)}" y1="${pad.top}" x2="${x.toFixed(1)}" y2="${baseline}"></line>` +
      dot + tokenDot +
      `</g>`;
  }).join("");

  const peak = series.reduce((best, item) => (
    (Number(item.credits) || 0) > (Number(best.credits) || 0) ? item : best
  ), series[0]);
  const peakIndex = series.indexOf(peak);
  const peakLabel = Number(peak.credits) > 0
    ? `<text class="trend-peak" x="${xAt(peakIndex).toFixed(1)}" y="${(yAt(peak.credits) - 11).toFixed(1)}" text-anchor="middle">${credits(peak.credits)}</text>`
    : "";

  const single = n === 1
    ? `<rect class="trend-single" x="${(xAt(0) - 17).toFixed(1)}" y="${yAt(peak.credits).toFixed(1)}" width="34" height="${Math.max(2, baseline - yAt(peak.credits)).toFixed(1)}" rx="7"></rect>`
    : `<path class="trend-area" d="${area}"></path>` +
      `<path class="trend-line" d="${line}" pathLength="1"></path>`;
  // The token line is dashed so it stays readable where it crosses the credit
  // line, and has no area fill of its own.
  const tokenSeries = hasTokens && tokenPoints.length > 1
    ? `<path class="trend-token-line" d="${tokenLine}" pathLength="1"></path>`
    : "";

  node.innerHTML = `
    <div class="usage-trend">
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="每日消耗趋势">
        <defs>
          <linearGradient id="usageTrendFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#4f7d60" stop-opacity="0.22"></stop>
            <stop offset="100%" stop-color="#4f7d60" stop-opacity="0.02"></stop>
          </linearGradient>
        </defs>
        ${grid}
        ${tokenGrid}
        ${single}
        ${tokenSeries}
        ${days}
        ${xlabels}
        ${peakLabel}
      </svg>
    </div>
    <div class="usage-legend">
      <span><i class="legend-swatch legend-credit"></i>积分</span>
      ${hasTokens ? '<span><i class="legend-swatch legend-token"></i>Token</span>' : ""}
    </div>
    <p class="usage-chart-note">${esc(peak.date)} 消耗最高 · 积分 ${credits(peak.credits)}（¥${rmb(peak.credits)}） · 请求 ${peak.requests} 次</p>`;
}

// The free-model allowance card used to sit here. It restated the credit
// windows the quota card already shows and counted this machine's free-model
// traffic, which the usage tables cover in detail; it was removed as noise.
// A per-model exhaustion still reaches the model list through
// `freeAllowance.refusedModels`.

// The quota card's account switch: one upstream allowance per account, so
// comparing them is the reason to open this page at all. The list is rebuilt
// only when its contents change, so an open dropdown is not closed under the
// user's pointer by the status poll behind it.
let quotaPickerKey = "";
function renderQuotaAccountPicker() {
  const button = $("#usage-account-button");
  const menu = $("#usage-account-menu");
  const label = $("#usage-account-label");
  if (!button || !menu || !label) return;
  const accounts = state.snapshot?.accounts || [];
  // The same account the card above describes, so the label never names one
  // account while the card shows another's balance.
  const current = quotaAccountId();
  const picked = accounts.find((account) => account.id === current);
  const masked = (account) => (state.accountMasked ? maskName(account.label) : account.label);
  // The button names the account being shown; with none there is nothing to
  // switch between, so the whole control steps aside.
  button.hidden = accounts.length < 2;
  label.textContent = picked ? masked(picked) : "选择账号";
  const key = accounts.map((a) => `${a.id}:${a.label}`).join("|") + `#${current}`;
  if (key === quotaPickerKey) return;
  quotaPickerKey = key;
  menu.innerHTML = accounts.map((account) => {
    const upstream = upstreamLabel(account);
    return `<button type="button" data-account="${esc(account.id)}"${account.id === current ? ' class="active"' : ""}>
      <img src="${upstreamIcon(account)}" alt="">
      <span><b>${esc(masked(account))}</b><small>${esc(upstream)}</small></span>
    </button>`;
  }).join("");
}

function renderUsageQuota(quota) {
  const node = $("#usage-quota");
  const plan = $("#usage-plan");
  renderQuotaAccountPicker();
  if (!quota || quota.error) {
    plan.textContent = "—";
    node.innerHTML = quota?.signIn === "expired"
      ? '<div class="empty">上游已拒绝这个账号的登录，请在「账号」页重新登录。</div>'
      : `<div class="empty">${esc(quota?.error && quota.error !== "not signed in" ? quota.error : "登录后显示账户额度。")}</div>`;
    return;
  }
  plan.textContent = quota.plan || "账户";
  const view = creditWindowOf(quota);
  if (!view) {
    node.innerHTML = '<div class="empty">该账户没有可读的积分额度。</div>';
    return;
  }
  // A prepaid balance is not a cycle: it has no total to fill, nothing spent
  // this cycle, and no reset. Drawing "0%" beside it would say the account has
  // its full allowance, which is the opposite of what a falling balance means.
  if (view.balance != null && !(Number(view.limit) > 0)) {
    node.innerHTML = `
      <div class="quota-hero">
        <div class="quota-figure">
          <span class="quota-label">预付积分余额</span>
          <div class="quota-amount"><b>${creditNumber(view.balance)}</b></div>
        </div>
        <span class="quota-badge">按次扣减</span>
      </div>
      <div class="quota-facts">
        <div class="quota-fact"><span>计费方式</span><b>用完为止</b></div>
      </div>`;
    return;
  }
  const used = Number(view.amount) || 0;
  const limit = Number(view.limit) || 0;
  const share = Number.isFinite(Number(view.used))
    ? Math.max(0, Math.min(100, Number(view.used)))
    : limit ? (used / limit) * 100 : 0;
  const left = Math.max(0, limit - used);
  // The cycle's reset date (an enterprise account carries one; a personal
  // account's summary carries none) is separate from the day credits left
  // would lapse (`runsOutAt`), and the card says which is which.
  const resetAt = view.resetsAt || quota.resetsAt;
  const reset = resetAt
    ? new Date(resetAt).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })
    : "";
  const lapsesAt = view.runsOutAt
    ? new Date(view.runsOutAt).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })
    : "";
  // Trae Global's entitlement window is in dollars, not credits; say the
  // unit rather than printing "$12" under a "剩余积分" heading.
  const money = view.unit === "usd";
  const prefix = money ? "$" : "";
  // 0.2.27 reports one measured token window per model, separate from the
  // credits above and separate from each other: a model can be out of its own
  // window while the account still has credits, which is the state the card
  // used to hide. Shown as their own rows, in the window's own unit.
  const tokenRows = tokenWindowsOf(quota).map((window) => {
    const cap = Number(window.limit) || 0;
    const amount = Number(window.amount) || 0;
    const share = cap > 0 ? Math.max(0, Math.min(100, (100 * amount) / cap)) : 0;
    const at = window.resetsAt
      ? new Date(window.resetsAt).toLocaleString("zh-CN", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
      : "";
    const label = String(window.name || "模型额度");
    return `<div class="quota-model${window.refused ? " used-up" : ""}">
      <div class="quota-model-head"><b>${esc(label)}</b><span>${window.refused ? "已用尽" : percent(share / 100)}</span></div>
      <div class="quota-meter slim"><i style="width:${share.toFixed(1)}%"></i></div>
      <div class="quota-model-foot"><span>${compact(amount)} / ${compact(cap)}</span>${at ? `<span>${esc(at)} 重置</span>` : ""}</div>
    </div>`;
  }).join("");
  // The two credit windows are different allowances with different end dates:
  // the plan's monthly grant renews with the cycle, while the extra credits
  // (daily check-in and other rewards) each lapse on their own day. Showing
  // them apart is what tells a user which one is about to be lost.
  const breakdown = creditBreakdown(quota);
  const breakdownRows = breakdown.map((row) => {
    const share = row.limit > 0 ? Math.max(0, Math.min(100, (100 * row.used) / row.limit)) : 0;
    const day = (iso) => (iso
      ? new Date(iso).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" })
      : "");
    // Each allowance answers two different questions, and they are not the
    // same date: when this part is lost, and when it comes back. A plan
    // window renews (it has a reset date); reward credits only lapse.
    const lost = day(row.lapsesAt);
    const back = day(row.resetsAt);
    const dates = [
      lost ? `${lost} 到期` : "",
      back ? `${back} 重置` : ""
    ].filter(Boolean).join(" · ");
    return `<div class="quota-model${row.first ? " lapsing-first" : ""}">
      <div class="quota-model-head">
        <b>${esc(row.label)}${row.first ? ' <em class="quota-soon">当前消耗</em>' : ""}</b>
        <span>剩 ${creditNumber(row.left)} / ${creditNumber(row.limit)}</span>
      </div>
      <div class="quota-meter slim"><i style="width:${share.toFixed(1)}%"></i></div>
      <div class="quota-model-foot">
        <span>${row.kind === "plan" ? "按周期重置" : "用不完即作废"}</span>
        ${dates ? `<span>${esc(dates)}</span>` : ""}
      </div>
    </div>`;
  }).join("");
  node.innerHTML = `
    <div class="quota-hero">
      <div class="quota-figure">
        <span class="quota-label">${money ? "剩余额度" : "剩余积分"}</span>
        <div class="quota-amount"><b>${prefix}${creditNumber(left)}</b><span>/ 共 ${prefix}${creditNumber(limit)}</span></div>
      </div>
      <span class="quota-badge${share >= 90 ? " warn" : ""}">剩余 ${percent((100 - share) / 100)}</span>
    </div>
    <div class="quota-meter"><i style="width:${share.toFixed(1)}%"></i></div>
    <div class="quota-facts">
      <div class="quota-fact"><span>已用</span><b>${percent(share / 100)}</b></div>
      <div class="quota-fact"><span>重置</span><b>${reset ? esc(reset) : "—"}</b></div>
      <div class="quota-fact"><span>未用额度</span><b>${lapsesAt ? `${esc(lapsesAt)} 到期` : "—"}</b></div>
    </div>
    ${breakdownRows ? `<div class="quota-models">${breakdownRows}</div>` : ""}
    ${tokenRows ? `<div class="quota-models">${tokenRows}</div>` : ""}`;
}

// The donut's slice colours: a ramp around the app's own greens, ordered so
// adjacent slices always contrast. The tail beyond six models folds into a
// neutral "others" grey rather than a seventh guess.
const MODEL_COLORS = ["#1f6b46", "#4d8a68", "#7fa98d", "#aecab6", "#55685e", "#8a9a90"];
const OTHERS_COLOR = "#c7cfc8";
const PIE_MAX_SLICES = 6;

// One arc per slice: a full circle whose dash shows only its share, offset
// to where the previous slice ended. A small dash gap separates slices, so
// the ring reads as segments instead of one solid band.
function modelPieSvg(slices, totals) {
  const R = 84;
  const C = 2 * Math.PI * R;
  const GAP = 2.5;
  let cum = 0;
  const segs = slices.map((slice, i) => {
    const raw = slice.share * C;
    const len = Math.max(raw - GAP, raw > GAP ? 2 : 0);
    const seg = `<circle class="seg" data-i="${i}" cx="100" cy="100" r="${R}" fill="none" stroke="${slice.color}" stroke-width="24" stroke-dasharray="${len.toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-cum).toFixed(2)}"/>`;
    cum += raw;
    return seg;
  }).join("");
  const cap = totals.credits > 0 ? `¥${rmb(totals.credits)}` : "暂无积分消耗";
  return `
    <svg viewBox="0 0 200 200" role="img" aria-label="按模型的积分占比">
      <circle cx="100" cy="100" r="${R}" fill="none" stroke="var(--line-soft)" stroke-width="24" opacity=".55"/>
      <g transform="rotate(-90 100 100)">${segs}</g>
      <text class="pie-num" x="100" y="98" text-anchor="middle">${credits(totals.credits)}</text>
      <text class="pie-cap" x="100" y="116" text-anchor="middle">${esc(cap)}</text>
    </svg>`;
}

// The sweep-in: each dash grows from nothing at its own start point, and the
// stagger makes the ring assemble in share order. Motion-averse settings
// keep the finished ring.
function animateModelPie(node) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  node.querySelectorAll(".seg").forEach((seg, i) => {
    const final = seg.getAttribute("stroke-dasharray");
    seg.style.transition = "none";
    seg.setAttribute("stroke-dasharray", `0 ${final.split(" ")[1]}`);
    seg.getBoundingClientRect();
    seg.style.transition = `stroke-dasharray .7s cubic-bezier(.25,.7,.3,1) ${i * 50}ms`;
    seg.setAttribute("stroke-dasharray", final);
  });
}

function renderUsageModels(models, totals) {
  const node = $("#usage-models");
  if (!models.length) {
    node.innerHTML = '<div class="empty">所选区间内还没有请求。</div>';
    return;
  }
  // The donut shares out billed credits only — rows without an upstream
  // charge have no proportion to draw.
  const ranked = models.filter((row) => row.credits > 0).sort((a, b) => b.credits - a.credits);
  const kept = ranked.slice(0, PIE_MAX_SLICES);
  const rest = ranked.slice(PIE_MAX_SLICES);
  const totalCredits = ranked.reduce((sum, row) => sum + row.credits, 0) || 1;
  const slices = kept.map((row, i) => ({
    name: row.model, credits: row.credits, share: row.credits / totalCredits, color: MODEL_COLORS[i]
  }));
  if (rest.length) {
    const creditsSum = rest.reduce((sum, row) => sum + row.credits, 0);
    slices.push({ name: `其他 ${rest.length} 个模型`, credits: creditsSum, share: creditsSum / totalCredits, color: OTHERS_COLOR });
  }
  const colorFor = (model) => {
    const i = kept.findIndex((row) => row.model === model);
    if (i >= 0) return MODEL_COLORS[i];
    // Only a row actually folded into the "others" slice wears its grey; a
    // row with no billed credits sits in no slice at all.
    return rest.some((row) => row.model === model) ? OTHERS_COLOR : null;
  };
  node.innerHTML = `
    <div class="models-split">
      <div class="model-chart">${modelPieSvg(slices, totals)}</div>
      <div class="model-table">
        <div class="usage-table-head"><span>模型</span><span>请求</span><span>积分</span><span class="usage-row-actions" aria-hidden="true"></span></div>
        ${models.map((row) => {
          const color = colorFor(row.model);
          const badge = rateBadge(row.rate);
          return `
          <div class="usage-table-row">
            <div class="usage-model">${color ? `<i class="model-dot" style="background:${color}"></i>` : ""}<b>${esc(row.model)}</b><code class="${badge.tone}">${esc(badge.text)}</code></div>
            <span>${row.requests}</span>
            <span class="usage-cost"${row.credits > 0 ? "" : ` data-tip="上游按周期额度结算，未逐请求返回扣费；本机统计 ${compact(row.totalTokens || 0)} tokens"`}>${row.credits > 0 ? `${credits(row.credits)} <i class="soft-label">¥${rmb(row.credits)}</i>` : (row.unbilledRequests > 0 ? "—" : credits(0))}</span>
            <button type="button" class="model-delete" data-model-delete="${esc(row.model)}" data-tip="删除「${esc(row.model)}」在当前区间的记录" aria-label="删除 ${esc(row.model)} 的使用记录">✕</button>
          </div>`;
        }).join("")}
        <div class="usage-table-foot">
          <span>合计</span><span>${totals.requests}</span>
          <span>${credits(totals.credits)}${totals.credits > 0 ? `（¥${rmb(totals.credits)}）` : ""}</span>
          <span></span>
        </div>
      </div>
    </div>`;
  animateModelPie(node);
  // Hovering a slice dims the rest and swaps the centre to that model's own
  // figures; leaving the chart restores the totals.
  const chart = node.querySelector(".model-chart");
  const num = chart.querySelector(".pie-num");
  const cap = chart.querySelector(".pie-cap");
  const setCenter = (value, label) => { num.textContent = value; cap.textContent = label; };
  chart.addEventListener("mouseover", (event) => {
    const seg = event.target.closest(".seg");
    if (!seg) return;
    chart.classList.add("hovering");
    for (const item of chart.querySelectorAll(".seg")) item.classList.toggle("on", item === seg);
    const slice = slices[+seg.dataset.i];
    const name = slice.name.length > 14 ? `${slice.name.slice(0, 13)}…` : slice.name;
    setCenter(credits(slice.credits), `${name} · ${percent(slice.share)}`);
  });
  chart.addEventListener("mouseout", (event) => {
    if (!event.target.closest(".seg")) return;
    chart.classList.remove("hovering");
    setCenter(credits(totals.credits), totals.credits > 0 ? `¥${rmb(totals.credits)}` : "暂无积分消耗");
  });
}

export function renderUsageRecent() {
  // Never truncate the snapshot in place: the route card and the activity
  // page read the same array, and a shorter list would silently shrink them.
  const all = state.snapshot?.recent || [];
  const rows = all.slice(0, 12);
  $("#usage-recent-count").textContent = rows.length ? `最近 ${rows.length} 条` : "0 条";
  const node = $("#usage-recent");
  // The ticked rows survive a rebuild: a background refresh (a sign-in, a
  // manual 刷新) used to land between ticking and 清除选中 and wipe the
  // selection under the user's hands.
  const picked = new Set([...node.querySelectorAll("[data-pick]:checked")].map((box) => box.dataset.pick));
  if (!rows.length) {
    picked.clear();
    node.innerHTML = '<div class="empty">还没有请求。先用 Codex 发起一轮对话。</div>';
    syncRecentSelection();
    return;
  }
  // The head repeats the cells' own classes, so the narrow-width rule that
  // hides a column hides its label with it. The first cell is the select
  // box: tick rows to delete them, or the head box for all of them.
  const selectable = rows.filter((item) => item.status !== "running");
  const head = `<div class="recent-row recent-head">
    <input type="checkbox" class="recent-pick" id="recent-pick-all" aria-label="全选"${selectable.length ? "" : " disabled"}>
    <span>时间</span><span>来源</span><span>模型</span><span>状态</span>
    <span>上下文</span><span>缓存</span>
    <span class="recent-cost">积分/token</span>
  </div>`;
  node.innerHTML = head + rows.map((item) => {
    const when = new Date(item.startedAt).toLocaleString("zh-CN", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    // Rows written before the journal kept cachedTokens have no figure to
    // show: a missing value is unknown, not a zero percent. An upstream that
    // never reports a cache figure (Trae) is unknown too — showing 0% there
    // claimed a full miss the upstream never said.
    const cacheKnown = item.cachedTokens != null && item.cacheUnknown !== true;
    const cache = cacheKnown && item.inputTokens ? item.cachedTokens / item.inputTokens : 0;
    const state = requestState(item);
    // A billed credit is the upstream's own number and the only one shown as
    // credits. An upstream that bills by cycle (Qoder, Trae) returns no
    // per-request charge, so the column falls back to its real token count
    // rather than a bare dash. The model's multiplier — Qoder's "0.8×", the
    // price its own client prints — goes in the tooltip: it is a multiple, not
    // an amount, so printing it in the credit column would have claimed a
    // charge nobody measured.
    const measured = item.creditsSource === "upstream";
    const tokens = item.totalTokens || item.inputTokens + item.outputTokens || 0;
    const cost = measured
      ? credits(item.credits ?? 0)
      : (tokens ? `${compact(tokens)} tk` : "—");
    const multiple = Number.isFinite(item.rate) ? `×${item.rate}` : "";
    const costTip = measured
      ? ""
      : [
        "上游按周期额度结算，未逐请求计费",
        multiple ? `模型倍率 ${multiple}` : "",
        tokens ? `本机统计 ${compact(tokens)} tokens` : ""
      ].filter(Boolean).join(" · ");
    // A live request cannot be deleted; its box says so by being disabled.
    const running = item.status === "running";
    return `<div class="recent-row" data-id="${esc(item.id)}">
      <input type="checkbox" class="recent-pick" data-pick="${esc(item.id)}"${running ? " disabled" : ""} aria-label="选择这条记录">
      <span class="recent-time">${esc(when)}</span>
      <span class="agent-pill">${agentIcon(item.agent) ? `<img class="agent-mark" src="${agentIcon(item.agent)}" data-agent="${esc(item.agent)}" alt="">` : ""}${esc(agentLabel(item.agent))}</span>
      <span class="recent-model">${esc(item.model)}</span>
      <span class="recent-state ${state.tone}">${esc(state.text)}</span>
      <span class="recent-ctx">${item.contextWindow ? compact(item.contextWindow) : "—"}</span>
      <span class="recent-cache">${cacheKnown && item.inputTokens ? percent(cache) : "—"}</span>
      <span class="recent-cost"${costTip ? ` data-tip="${esc(costTip)}"` : ""}>${cost}${item.anomaly ? ' <i class="cost-flag" data-tip="同样大小、同样缓存命中率的请求通常远低于此">⚠ 异常</i>' : ""}</span>
    </div>`;
  }).join("");
  // The re-render created fresh, unchecked boxes: restore the selection that
  // was on screen, then recompute the button's visibility and count against
  // them, or a cleared selection left the old 删除选中 button on screen,
  // clicking through to nothing.
  for (const box of node.querySelectorAll("[data-pick]")) {
    if (picked.has(box.dataset.pick) && !box.disabled) box.checked = true;
  }
  syncRecentSelection();
}

// The picked rows drive both actions: 清除选中 appears with the count, and
// the head box mirrors the tick state of every selectable row.
function syncRecentSelection() {
  const picks = [...document.querySelectorAll("#usage-recent [data-pick]")];
  const on = picks.filter((box) => box.checked);
  const action = $("#clear-selected");
  action.hidden = on.length === 0;
  action.textContent = on.length ? `清除选中（${on.length}）` : "清除选中";
  const all = $("#recent-pick-all");
  if (all) {
    const selectable = picks.filter((box) => !box.disabled);
    all.checked = selectable.length > 0 && selectable.every((box) => box.checked);
    all.indeterminate = !all.checked && on.length > 0;
  }
}

function pickedIds() {
  return [...document.querySelectorAll("#usage-recent [data-pick]")]
    .filter((box) => box.checked)
    .map((box) => box.dataset.pick);
}

$("#refresh-activity").addEventListener("click", async () => {
  await refresh();
  await loadUsage();
});
$("#clear-history").addEventListener("click", async () => {
  const count = state.snapshot?.clearableHistory || 0;
  if (!count) {
    // The button stays for good, so a click with nothing to clear explains
    // itself instead of reporting a bare zero.
    toast("今天凌晨之前没有记录，无需清除");
    return;
  }
  if (!confirm(`清除今天凌晨之前的全部 ${count} 条请求记录？此操作不可恢复。`)) return;
  const button = $("#clear-history");
  button.disabled = true;
  try {
    const result = await window.lane.clearHistory();
    toast(`已清除 ${result?.removed ?? 0} 条历史记录`);
  } catch (error) {
    toast(error.message || "清除失败", true);
  } finally {
    button.disabled = false;
  }
  await refresh();
  await loadUsage();
});
$("#usage-recent").addEventListener("change", (event) => {
  const box = event.target.closest(".recent-pick");
  if (!box) return;
  // The head box toggles every selectable row.
  if (box.id === "recent-pick-all") {
    const on = box.checked;
    for (const pick of document.querySelectorAll("#usage-recent [data-pick]")) {
      if (!pick.disabled) pick.checked = on;
    }
  }
  syncRecentSelection();
});
$("#clear-selected").addEventListener("click", async () => {
  const ids = pickedIds();
  if (!ids.length) return;
  if (!confirm(`删除选中的 ${ids.length} 条记录？此操作不可恢复。`)) return;
  const button = $("#clear-selected");
  button.disabled = true;
  try {
    const result = await window.lane.clearHistory(ids);
    if ((result?.removed ?? 0) > 0) toast(`已删除 ${result.removed} 条记录`);
    else toast("没有删除记录：所选内容可能已被清除", true);
  } catch (error) {
    toast(error.message || "删除失败", true);
  } finally {
    button.disabled = false;
  }
  await refresh();
  await loadUsage();
});

// One model's row in the aggregate table: delete the records that fed it.
// The table is a per-range aggregate, so only that range's rows go — a wider
// range still tells its own story. The backend spares requests still running.
let modelDeleteBusy = false;
$("#usage-models").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-model-delete]");
  if (!button || modelDeleteBusy) return;
  const model = button.getAttribute("data-model-delete");
  const row = (usage?.models || []).find((item) => item.model === model);
  const count = row?.requests || 0;
  if (!count) {
    toast("该模型在当前区间没有可删除的记录", true);
    return;
  }
  // Send the range the table on screen was drawn with, not whichever button
  // was clicked most recently: a load can still be in flight.
  const range = usage?.range || usageRange;
  const label = (usage?.ranges || []).find((item) => item.key === range)?.label || "当前区间";
  if (!confirm(`删除「${model}」在${label}内的 ${count} 条使用记录？\n其它区间的记录会保留，此操作不可恢复。`)) return;
  modelDeleteBusy = true;
  button.disabled = true;
  try {
    const result = await window.lane.clearModel(model, range);
    const removed = result?.removed ?? 0;
    toast(removed ? `已删除「${model}」的 ${removed} 条记录` : "没有删除记录：请求可能仍在进行中", !removed);
  } catch (error) {
    toast(error.message || "删除失败", true);
  } finally {
    modelDeleteBusy = false;
  }
  await refresh();
  await loadUsage();
});

$("#usage-range").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-range]");
  if (!button || button.dataset.range === usageRange) return;
  usageRange = button.dataset.range;
  for (const item of $$("#usage-range button")) item.classList.toggle("active", item === button);
  loadUsage();
});
// The quota card's account switch: reading another account's allowance is a
// new usage read, so it goes through the same loader as a range change.
$("#usage-account-button")?.addEventListener("click", (event) => {
  event.stopPropagation();
  const menu = $("#usage-account-menu");
  const button = $("#usage-account-button");
  if (!menu || !button) return;
  const open = menu.hidden;
  menu.hidden = !open;
  button.setAttribute("aria-expanded", String(open));
});
$("#usage-account-menu")?.addEventListener("click", (event) => {
  const pick = event.target.closest("button[data-account]");
  if (!pick) return;
  state.usageAccountId = pick.dataset.account || "";
  // The quota card lists every account (a balance is worth reading whether or
  // not the account serves models), while the PROVIDER node only draws the
  // ones in the pool. Setting the node's choice to an account it cannot draw
  // would leave the two disagreeing, so it only follows when that account is
  // actually in the pool.
  const serving = (state.snapshot?.accounts || []).some(
    (account) => account.id === state.usageAccountId && account.routable === true
  );
  if (serving) state.providerViewId = state.usageAccountId;
  $("#usage-account-menu").hidden = true;
  $("#usage-account-button")?.setAttribute("aria-expanded", "false");
  renderAccountIdentity();
  loadUsage();
});
// A click anywhere else closes the menu, the same way the add-account one
// behaves: leaving it open over the card reads as a stuck control.
document.addEventListener("click", (event) => {
  const menu = $("#usage-account-menu");
  if (!menu || menu.hidden) return;
  if (event.target.closest(".quota-account-picker")) return;
  menu.hidden = true;
  $("#usage-account-button")?.setAttribute("aria-expanded", "false");
});
// The PROVIDER node's chips pick which serving account the card describes.
// This changes nothing about routing — the model still decides that — it only
// answers "whose balance am I looking at".
$("#provider-pool")?.addEventListener("click", (event) => {
  const chip = event.target.closest("button[data-provider-account]");
  if (!chip) return;
  state.providerViewId = chip.dataset.providerAccount || "";
  // The quota card's own switch follows the same choice, so the two views of
  // "which account" never disagree. Its label is repainted here rather than
  // waiting for the usage read, which would leave it naming the old account
  // until the response lands.
  state.usageAccountId = state.providerViewId;
  renderAccountIdentity();
  renderQuotaAccountPicker();
  loadUsage();
});
