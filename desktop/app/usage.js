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
  const { totals, series, models, quota, accountRequests } = usage;

  // The trend counts requests per account, so the headline names only a
  // request count: every request names its account, which makes this exact
  // for every supplier.
  $("#usage-summary").innerHTML = `<b>${totals.requests}</b> 次请求`;
  const money = $("#usage-estimate");
  const unbilled = Number(totals.unbilledRequests) || 0;
  money.hidden = false;
  money.textContent = unbilled > 0
    ? `其中 ${unbilled} 次请求上游未逐请求计费（按周期额度结算）；趋势图按各账号每日请求次数统计`
    : "趋势图按各账号每日请求次数统计";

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

  renderUsageChart(series, accountRequests);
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

const ACCOUNT_COLORS = ["#4f7d60", "#3b6f9e", "#6d5bd0", "#c47a1f", "#2f8f8a", "#a8503f", "#8b5f8f", "#65752f"];

function renderUsageChart(series, accountRequests = { dates: [], accounts: [], total: 0 }) {
  const node = $("#usage-chart");
  const accounts = accountRequests.accounts || [];
  if (!accounts.length) {
    node.innerHTML = '<div class="empty">还没有开启「供模型」的账号。</div>';
    return;
  }
  const dates = accountRequests.dates?.length ? accountRequests.dates : series.map((item) => item.date);
  const W = 720;
  const H = 236;
  const pad = { top: 26, right: 16, bottom: 30, left: 48 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  // Requests are whole numbers, so the axis is a count, never a fraction.
  const peakRequests = Math.max(...accounts.flatMap((account) => account.values.map((item) => Number(item.requests) || 0)), 0);
  const yMax = Math.max(1, niceCeil(peakRequests * 1.12 || 1));
  const n = dates.length;
  const xAt = (i) => (n === 1 ? pad.left + plotW / 2 : pad.left + (plotW * i) / (n - 1));
  const yAt = (v) => pad.top + plotH - (Math.max(0, Number(v) || 0) / yMax) * plotH;
  const baseline = pad.top + plotH;
  const today = new Date();
  const pad2 = (v) => String(v).padStart(2, "0");
  const todayKey = `${today.getFullYear()}-${pad2(today.getMonth() + 1)}-${pad2(today.getDate())}`;
  const nameOf = (account) => state.accountMasked ? maskName(account.label) : account.label;
  const count = (value) => new Intl.NumberFormat("zh-CN").format(Math.round(Number(value) || 0));

  // Horizontal guides at 0, half and full scale, labelled on the left gutter.
  const grid = [0, 0.5, 1].map((t) => {
    const y = pad.top + plotH * (1 - t);
    return `<line class="trend-grid" x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}"></line>` +
      `<text class="trend-axis" x="${pad.left - 10}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${count(yMax * t)}</text>`;
  }).join("");

  // One label per point while they fit; a 15-day range thins to every other
  // date plus the last one so labels never touch.
  const step = n > 9 ? Math.ceil(n / 6) : 1;
  const ticks = new Set();
  for (let i = 0; i < n; i += step) ticks.add(i);
  ticks.add(n - 1);
  const xlabels = [...ticks].sort((a, b) => a - b).map((i) => {
    const date = dates[i];
    const label = date === todayKey
      ? "今天"
      : new Date(`${date}T00:00:00`).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
    return `<text class="trend-axis trend-x" x="${xAt(i).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(label)}</text>`;
  }).join("");

  // One line per account, each in its own colour.
  const lines = accounts.map((account, index) => {
    const color = ACCOUNT_COLORS[index % ACCOUNT_COLORS.length];
    const points = account.values.map((item, i) => ({ x: xAt(i), y: yAt(item.requests), item }));
    const path = points.length > 1 ? trendPath(points) : "";
    const dots = account.values.map((item, i) => item.requests > 0
      ? `<circle class="trend-account-dot" data-account="${esc(account.id)}" cx="${xAt(i).toFixed(1)}" cy="${yAt(item.requests).toFixed(1)}" r="3.2" stroke="${color}"></circle>`
      : "").join("");
    return {
      account,
      color,
      svg: (path ? `<path class="trend-account-line" data-account="${esc(account.id)}" d="${path}" stroke="${color}" pathLength="1"></path>` : "") + dots
    };
  });

  const slot = n === 1 ? plotW : plotW / (n - 1);
  const days = dates.map((date, i) => {
    const parts = accounts.map((account) => ({
      account,
      requests: Number(account.values[i]?.requests) || 0
    }));
    const total = parts.reduce((sum, item) => sum + item.requests, 0);
    const detail = [
      date,
      `当日合计 ${count(total)} 次请求`,
      ...parts.filter((item) => item.requests > 0).map((item) => `${nameOf(item.account)} ${count(item.requests)} 次`)
    ].join("\n");
    const x = xAt(i);
    return `<g class="usage-day" data-tip="${esc(detail)}">` +
      `<rect x="${(x - slot / 2).toFixed(1)}" y="${pad.top}" width="${Math.max(slot, 8).toFixed(1)}" height="${plotH}" fill="transparent"></rect>` +
      `<line class="day-line" x1="${x.toFixed(1)}" y1="${pad.top}" x2="${x.toFixed(1)}" y2="${baseline}"></line>` +
      `</g>`;
  }).join("");

  // The note names the biggest single account-day, while the legend carries
  // each account's total over the selected range.
  let peak = null;
  for (const account of accounts) {
    for (const item of account.values) {
      if (!peak || item.requests > peak.requests) peak = { account, ...item };
    }
  }
  const peakIndex = peak ? dates.indexOf(peak.date) : -1;
  const peakLabel = peak && peak.requests > 0
    ? `<text class="trend-peak" x="${xAt(peakIndex).toFixed(1)}" y="${(yAt(peak.requests) - 11).toFixed(1)}" text-anchor="middle">${count(peak.requests)}</text>`
    : "";

  node.innerHTML = `
    <div class="usage-trend">
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="各账号每日请求次数">
        ${grid}
        ${lines.map((line) => line.svg).join("")}
        ${days}
        ${xlabels}
        ${peakLabel}
      </svg>
    </div>
    <div class="usage-legend">
      ${lines.map((line) => `<span><i class="legend-swatch" style="background:${line.color}"></i>${esc(nameOf(line.account))} ${count(line.account.total)} 次</span>`).join("")}
    </div>
    <p class="usage-chart-note">${peak && peak.requests > 0
      ? `${esc(peak.date)} ${esc(nameOf(peak.account))} 单日请求最多 · ${count(peak.requests)} 次`
      : "所选区间内还没有请求"}</p>`;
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
const requestNumber = new Intl.NumberFormat("zh-CN");
const countText = (value) => requestNumber.format(Math.round(Number(value) || 0));

/**
 * The donut shares out requests, not credits: every journal row names its
 * model, so the count is exact for every supplier. An upstream that bills by
 * cycle (Trae, Qoder, CodeArts) reports no per-request charge — slicing by
 * credits used to drop those models from the ring altogether.
 */
function modelSlices(models) {
  const ranked = models.filter((row) => row.requests > 0).sort((a, b) => b.requests - a.requests);
  const kept = ranked.slice(0, PIE_MAX_SLICES);
  const rest = ranked.slice(PIE_MAX_SLICES);
  const totalRequests = ranked.reduce((sum, row) => sum + row.requests, 0) || 1;
  const slices = kept.map((row, i) => ({
    name: row.model, requests: row.requests, share: row.requests / totalRequests, color: MODEL_COLORS[i]
  }));
  if (rest.length) {
    const restRequests = rest.reduce((sum, row) => sum + row.requests, 0);
    slices.push({
      name: `其他 ${rest.length} 个模型`,
      requests: restRequests,
      share: restRequests / totalRequests,
      color: OTHERS_COLOR
    });
  }
  return { slices, kept, rest };
}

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
  const cap = totals.requests > 0 ? "次请求" : "暂无请求";
  return `
    <svg viewBox="0 0 200 200" role="img" aria-label="按模型的请求次数占比">
      <circle cx="100" cy="100" r="${R}" fill="none" stroke="var(--line-soft)" stroke-width="24" opacity=".55"/>
      <g transform="rotate(-90 100 100)">${segs}</g>
      <text class="pie-num" x="100" y="98" text-anchor="middle">${countText(totals.requests)}</text>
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
  const { slices, kept, rest } = modelSlices(models);
  const colorFor = (model) => {
    const i = kept.findIndex((row) => row.model === model);
    if (i >= 0) return MODEL_COLORS[i];
    // Only a row actually folded into the "others" slice wears its grey; a
    // row with no requests sits in no slice at all.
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
    setCenter(countText(slice.requests), `${name} · ${percent(slice.share)}`);
  });
  chart.addEventListener("mouseout", (event) => {
    if (!event.target.closest(".seg")) return;
    chart.classList.remove("hovering");
    setCenter(countText(totals.requests), totals.requests > 0 ? "次请求" : "暂无请求");
  });
}

// A cache prefix that stops growing while the prompt keeps getting longer is
// the shape behind a hit rate that slides steadily down a long conversation:
// `cached_tokens` is pinned at one number while `input_tokens` climbs, so the
// displayed `cached / input` falls even though nothing about the cache got
// worse. Lane does not control the breakpoints (the client marks them and the
// upstream decides what it reused), so the honest response is to flag the
// pattern, not to massage the figure. See the 06:41 conversation on 2026-11-26
// where a frozen 106,944 cached tokens rode an input that grew 108k → 186k and
// the hit rate slid 99% → 57%.
//
// The judgement itself now runs in the gateway (src/cache-stall.js), over the
// journal's rows grouped by conversation. It used to run here, over the twelve
// rows this page draws: a run longer than the window was clipped, and two
// concurrent conversations on one model interleaved into a group where neither
// had a run of its own. `state.snapshot.stalled` is that answer.
const CACHE_STALL_MIN_RUN = 5;

/**
 * Which rows in a newest-first window show a stalled cache prefix.
 *
 * This is the twelve-row judgement, kept pure and self-contained: it is the
 * fallback for a window beside a gateway too old to send `stalled`, and it is
 * what the flag means when nothing better is on offer. Prefer
 * `stalledRowIds()`, which takes the gateway's answer when there is one.
 *
 * For each account and model, walk back from the newest row. A run starts at
 * the first pair of consecutive rows whose cached count is identical (> 0)
 * while the input grew; it extends while that equality and growth hold, and
 * is flagged once it reaches CACHE_STALL_MIN_RUN rows. Rows before the run,
 * unknown-cache rows, other accounts/models and a shrinking input all break
 * it. Returns a Set of row ids (object identity is not reliable across the
 * status snapshot's JSON round trip).
 */
export function cacheStallFlags(rows = []) {
  const flagged = new Set();
  // The rows are newest first. Group them so two accounts interleaved in the
  // feed never form a fake run out of each other's identical cache counts.
  const groups = new Map();
  for (const row of rows) {
    if (!row?.id || row.cacheUnknown === true) continue;
    const cached = Number(row.cachedTokens);
    const input = Number(row.inputTokens);
    if (!Number.isFinite(cached) || !Number.isFinite(input) || cached <= 0 || input <= 0) continue;
    // A cached figure can never exceed the prompt it came from; such a row is
    // bad data, not evidence of a stall.
    if (cached > input) continue;
    const key = `${row.accountId || ""}\u0000${row.model || ""}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ id: row.id, cached, input });
  }
  for (const group of groups.values()) {
    let run = [];
    const closeRun = () => {
      if (run.length >= CACHE_STALL_MIN_RUN) for (const row of run) flagged.add(row.id);
      run = [];
    };
    for (let i = 1; i < group.length; i += 1) {
      const latest = group[i - 1];
      const older = group[i];
      // Newest first: latest.input > older.input means the prompt was growing
      // as time moved forward. Equal cached counts on both sides is the stall.
      if (latest.cached === older.cached && latest.input > older.input) {
        if (!run.length) run = [latest];
        run.push(older);
      } else {
        closeRun();
      }
    }
    closeRun();
  }
  return flagged;
}

/** The gateway's stalled runs, or null when it reported none this way. */
function reportedStalls() {
  const reported = state.snapshot?.stalled;
  return Array.isArray(reported) ? reported : null;
}

/**
 * The rows to mark as stalled.
 *
 * The gateway judges this over the journal's own rows, grouped by conversation
 * (src/cache-stall.js). That answer is preferred because this page cannot
 * reproduce it: it holds twelve rows, so a longer run is clipped and one
 * straddling the window's edge is invisible, and it has no conversation key to
 * group by, so two chats on one model used to interrupt each other's run.
 *
 * A gateway that predates that field sends nothing, and the local judgement
 * answers instead — a fallback, never a preference.
 */
export function stalledRowIds(rows = []) {
  const reported = reportedStalls();
  if (reported) return new Set(reported.map((run) => run.id));
  return cacheStallFlags(rows);
}

/** The gateway's run for one row, when it reported one. */
function stallRunOf(id) {
  const reported = reportedStalls();
  if (!reported) return null;
  return reported.find((run) => run.id === id) || null;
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
  const stalled = stalledRowIds(rows);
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
    // A stalled prefix is not a bad hit rate: the cached count is a real
    // upstream figure that simply stopped growing while the prompt did. Say
    // so on the affected rows with a plain red warning marker rather than
    // leaving the sliding percentage to read like a regression in Lane's
    // accounting. The old ⏸ glyph was ambiguous — it read as "paused" and
    // never said what actually needed attention.
    const cacheStalled = stalled.has(item.id);
    // A stalled run still differs by whether the upstream is writing new
    // cache. If it is, the prefix is being rebuilt from the change point and
    // may recover on its own; if writes are zero too, nothing is extending
    // the prefix at all and the user has to reset the conversation.
    const cacheWriting = Number(item.cacheCreationTokens) > 0;
    // How far the run reaches, when the gateway said. The page's own window is
    // twelve rows, so a longer run is one the user would otherwise read as
    // "a few requests" — the number is the part that says it is not.
    const run = stallRunOf(item.id);
    const cacheTip = cacheStalled
      ? [
        "缓存前缀停滞：连续多条请求的缓存命中 token 未增长，而输入 token 持续变长，因此命中率被摊薄。",
        run?.length ? `这段对话已连续 ${run.length} 条请求停在同一个缓存前缀上。` : "",
        cacheWriting
          ? "上游仍在写入新缓存（有 cache_creation token），前缀可能正在变化点之后重建，命中率有机会自行回升。"
          : "上游没有写入新缓存，前缀不会自行前移。",
        "缓存由客户端标记、上游按前缀判定复用；这个百分比是真实上报，不是 Lane 算错。",
        `上游上报缓存命中 ${compact(item.cachedTokens)} token，本次输入 ${compact(item.inputTokens)} token。`,
        "想恢复命中率：开一个新对话，或用客户端的「压缩上下文 / 总结历史」重置前缀；把稳定背景放前面、每轮变化的内容放后面。"
      ].filter(Boolean).join("\n")
      : "";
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
      <span class="recent-cache"${cacheTip ? ` data-tip="${esc(cacheTip)}"` : ""}>${cacheKnown && item.inputTokens ? percent(cache) : "—"}${cacheStalled ? ' <i class="cache-stall-flag" aria-label="缓存前缀停滞">⚠ 停滞</i>' : ""}</span>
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
