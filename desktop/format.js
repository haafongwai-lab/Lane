/**
 * The renderer's pure formatting helpers.
 *
 * These live outside app.js because app.js talks to `window.lane` and the
 * DOM the moment it loads, so nothing in it can be imported by a test. The
 * functions here are the ones where a wrong answer is user-visible or a
 * security problem: unescaped text in innerHTML, and credit values rendered
 * as "0" when the request actually cost something.
 */

/**
 * Picks the usage window that answers "how many credits do I have left".
 *
 * The plugin's `auth.usage` hook shapes its `windows` by version:
 *
 *   0.1.30      one "Credits" window, plan and extra packages summed.
 *   0.2.11+     "Credits" (the plan's) and "Extra credits" as two windows,
 *               one of them `aside` — the one whose running out does not
 *               stop the account.
 *   0.2.24+     both of those plus a "Total credits" window that is their
 *               sum, with the two originals set aside.
 *   0.2.0+      also "Prepaid credits" (a balance with no cycle limit) and
 *               "Free model tokens" (a token count, not credits at all).
 *   0.2.27+     also one measured per-model token window each (named after
 *               the model, carrying `models`), likewise not credits.
 *
 * A "Total credits" window wins; a build without one has its two credit
 * windows summed exactly the way 0.2.24's `totalOf` does. A token window is
 * never a credit window: shown as credits it read "176,000,000 /
 * 200,000,000" with "积分" beside it.
 *
 * CodeArts names its buckets in Chinese — 总积分, 基础积分包, 按需积分包,
 * 赠送积分包 — so the same rule has to know both spellings, or a CodeArts
 * account would show no credits card at all.
 *
 * The same rule is in `src/credit-window.js` for the gateway's Free-plan
 * card — repeated here for the same reason as `kindFromText` below: the
 * renderer cannot import from `src/`.
 */

// One rule, several spellings: the total, the plan's grant, the daily pool
// that is part of it, and the pools that lapse on their own dates.
const CREDIT_NAMES = {
  total: ["Total credits", "总积分"],
  // Raccoon's daily check-in pool: 300 a day, each slice good for 7 days. It
  // is a slice of the aggregate "Credits" beside it, not another balance.
  daily: ["Daily pool", "每日池"],
  plan: ["Credits", "基础积分包"],
  extra: ["Extra credits", "Add-on credits", "Shared credits", "Dedicated credits", "按需积分包", "赠送积分包"]
};

/** A window that counts tokens for one model, not credits for the account. */
export function isTokenWindow(window) {
  if (!window) return false;
  if (window.unit === "tokens") return true;
  // 0.2.27's China windows carry no unit (their name already says tokens) but
  // name the model ids they cover.
  return Array.isArray(window.models) && window.models.length > 0;
}

/** The per-model token windows 0.2.27 reports, shown apart from credits. */
export function tokenWindowsOf(usage) {
  const windows = Array.isArray(usage?.windows) ? usage.windows : [];
  return windows.filter((item) => isTokenWindow(item) && Number(item.limit) > 0);
}

export function creditWindowOf(usage) {
  const windows = Array.isArray(usage?.windows) ? usage.windows : [];
  const credit = windows.filter((item) => !isTokenWindow(item));
  const firstOf = (names) => credit.find((item) => names.includes(item?.name));
  const allOf = (names) => credit.filter((item) => names.includes(item?.name));
  const total = firstOf(CREDIT_NAMES.total);
  if (total) return total;
  const plan = firstOf(CREDIT_NAMES.plan);
  // Every pool that lapses on its own date: WorkBuddy and Qoder report one,
  // CodeArts reports two (按需, 赠送), and both are spendable credit held.
  const extras = allOf(CREDIT_NAMES.extra).filter((item) => Number(item.limit) > 0);
  if (plan && extras.length) {
    const used = (Number(plan.amount) || 0) + extras.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
    const limit = (Number(plan.limit) || 0) + extras.reduce((sum, item) => sum + (Number(item.limit) || 0), 0);
    if (limit > 0) {
      // The same merge as 0.2.24's totalOf: the plan's reset date, and the
      // earliest of the "runs out" dates (all of them when they agree).
      const at = (item) => (item.runsOutAt ? Date.parse(item.runsOutAt) : 0);
      const dated = [plan, ...extras].filter((item) => at(item) > 0);
      const soon = dated.length ? dated.reduce((a, b) => (at(a) <= at(b) ? a : b)) : null;
      const earliest = soon ? at(soon) : 0;
      return {
        name: "Total credits",
        used: (100 * used) / limit,
        amount: used,
        limit,
        unit: "credits",
        ...(plan.resetsAt ? { resetsAt: plan.resetsAt } : {}),
        ...(plan.span ? { span: plan.span } : {}),
        ...(soon ? {
          runsOutAt: soon.runsOutAt,
          runsOut: [plan, ...extras]
            .filter((item) => at(item) === earliest)
            .reduce((sum, item) => sum + (Number(item.runsOut) || 0), 0)
        } : {})
      };
    }
  }
  if (plan) return plan;
  // A build that reports only the daily pool still has a balance to show, and
  // it is the only one there is.
  const daily = firstOf(CREDIT_NAMES.daily);
  if (daily) return daily;
  // Trae Global reports a dollar entitlement window rather than credits.
  const dollar = windows.find((item) => item?.unit === "usd" || item?.name === "Dollar Usage");
  if (dollar) return dollar;
  // A balance with no cycle limit: real credits, just not a meter.
  const prepaid = credit.find((item) => item?.name === "Prepaid credits");
  if (prepaid && Number(prepaid.balance) > 0) return prepaid;
  return null;
}

/**
 * A Free plan's credit allowances, apart, in the order they are spent.
 *
 * The kinds are not the same money, and each upstream names them its own way:
 *
 *   WorkBuddy  "Credits"        the plan's monthly grant, renewed with the
 *              "Extra credits"  daily check-in and other rewards, each lapsing
 *                               on its own day
 *   Qoder      "Credits"        the plan's period grant
 *              "Add-on credits" purchased/reward credits
 *              "Shared credits" an organisation's pool
 *              "Dedicated credits" a dedicated resource pack
 *   CodeArts   "基础积分包"      the plan's monthly grant
 *              "按需积分包"      on-demand credits, lapsing on their own day
 *              "赠送积分包"      bonus credits, likewise
 *
 * The card lists the buckets apart because their end dates are different.
 * "当前消耗" marks the bucket the figures show being charged now; the dates
 * are only a fallback, never evidence on their own that a bucket is being
 * charged first.
 *
 * Only the windows the plugin actually reports are listed; a build with one
 * merged window returns an empty list and the card shows the total alone.
 */
export function creditBreakdown(usage) {
  const windows = Array.isArray(usage?.windows) ? usage.windows : [];
  const rows = [];
  // Raccoon reports the daily check-in pool *inside* its aggregate "Credits"
  // window, not beside it: the 300-credit grant is part of the account's whole
  // balance, and only it lapses. Listed as two independent rows the two figures
  // would read as more than the account holds, so the pair is split into what
  // lapses and what does not.
  const dailyWindow = windows.find((item) => CREDIT_NAMES.daily.includes(item?.name) && !isTokenWindow(item));
  const aggregateWindow = windows.find((item) => CREDIT_NAMES.plan.includes(item?.name) && !isTokenWindow(item));
  const dailyLimit = Number(dailyWindow?.limit) || 0;
  const aggregateLimit = Number(aggregateWindow?.limit) || 0;
  // Only when the aggregate really covers the pool: a build that reports a
  // pool larger than its aggregate is reporting two separate balances, and
  // splitting would invent a negative remainder.
  const nested = dailyLimit > 0 && aggregateLimit >= dailyLimit;
  if (nested) {
    const dailyUsed = Number.isFinite(Number(dailyWindow.amount))
      ? Number(dailyWindow.amount)
      : (Number(dailyWindow.used) || 0) / 100 * dailyLimit;
    const aggregateUsed = Number.isFinite(Number(aggregateWindow.amount))
      ? Number(aggregateWindow.amount)
      : (Number(aggregateWindow.used) || 0) / 100 * aggregateLimit;
    // The pool is the slice the vendor draws from first, so the aggregate's
    // remainder is what is left once the pool is taken out of it.
    const restLimit = aggregateLimit - dailyLimit;
    const restUsed = Math.max(0, Math.min(restLimit, aggregateUsed - dailyUsed));
    rows.push({
      label: "每日签到积分",
      kind: "daily",
      used: dailyUsed,
      limit: dailyLimit,
      left: Math.max(0, dailyLimit - dailyUsed),
      lapsesAt: dailyWindow.runsOutAt || "",
      resetsAt: "",
      orderAt: dailyWindow.runsOutAt || "",
      // The vendor spends the lapsing pool first, which is the whole reason
      // the two are shown apart.
      first: true
    });
    if (restLimit > 0) {
      rows.push({
        // One name for every one-off reward the vendor pays into the same
        // balance: the desktop onboarding grant, the sign-up pack and the
        // invite-a-friend reward all arrive as `reward_grant` bills, and the
        // plugin's usage hook merges them into this one aggregate — it exposes
        // no per-bill figure, so Lane cannot itemise them and must not pretend
        // to. Naming just two of them read as if a third had gone missing.
        label: "一次性奖励积分",
        // Not "extra": those lapse on their own day. These never expire, so
        // the row must not promise they will be lost.
        kind: "grant",
        used: restUsed,
        limit: restLimit,
        left: Math.max(0, restLimit - restUsed),
        lapsesAt: "",
        resetsAt: "",
        orderAt: ""
      });
    }
    return rows;
  }
  // `plan` renews with the cycle; `extra` lapses on its own date. The plan
  // row is the one the upstream's own reset date belongs to. A build can
  // report more than one extra pool (CodeArts reports two), and each is its
  // own row: they lapse on their own days, and the vendor's own name for a
  // bucket is clearer than a shared label.
  for (const [names, label, kind] of [
    // A pool reported as its own balance rather than inside an aggregate: it
    // still lapses, and it is still what routing must spend first.
    [CREDIT_NAMES.daily, "每日签到积分", "daily"],
    [["Credits"], "赠送积分", "plan"],
    [["基础积分包"], "基础积分包", "plan"],
    [["Extra credits", "Add-on credits"], "签到与额外积分", "extra"],
    [["Shared credits"], "组织共享积分", "extra"],
    [["Dedicated credits"], "专用资源包", "extra"],
    [["按需积分包"], "按需积分包", "extra"],
    [["赠送积分包"], "赠送积分包", "extra"]
  ]) {
    for (const window of windows.filter((item) => names.includes(item?.name) && !isTokenWindow(item))) {
      const limit = Number(window?.limit) || 0;
      if (!(limit > 0)) continue;
      const used = Number.isFinite(Number(window.amount))
        ? Number(window.amount)
        : (Number(window.used) || 0) / 100 * limit;
      rows.push({
        label,
        kind,
        used,
        limit,
        left: Math.max(0, limit - used),
        // Two dates, never merged into one. A plan window's `resetsAt` is when
        // the allowance comes BACK, not when it is lost — printing it as an
        // expiry told the user their monthly grant disappears on the day it is
        // renewed. `lapsesAt` is a real expiry and only `runsOutAt` says that.
        lapsesAt: window.runsOutAt || "",
        resetsAt: kind === "plan" ? window.resetsAt || "" : "",
        // Fallback ordering when more than one bucket has usage already: the
        // soonest lapse, or a renewal that replaces the pool. It is not proof
        // of which bucket the vendor is spending first.
        orderAt: window.runsOutAt || window.resetsAt || ""
      });
    }
  }
  if (rows.length < 2) return [];
  // "当前消耗" is a statement about spending, not about dates. CodeArts can
  // consume its bonus bucket while the basic bucket is still untouched, even
  // though the basic bucket is the only one carrying a reset date. Marking by
  // date alone therefore named the basic bucket as being spent first while
  // every request was actually charged to the bonus one.
  //
  // Prefer the bucket that is demonstrably being consumed: it has both credit
  // left and usage recorded. An exhausted bucket is never a candidate. When
  // several buckets already have usage, their dates are the only ordering
  // information the upstream gives us, so keep the old date fallback rather
  // than inventing a priority from the size of the numbers.
  const candidates = rows.filter((row) => row.left > 0);
  const spending = candidates.filter((row) => row.used > 0);
  if (spending.length === 1) {
    spending[0].first = true;
    return rows;
  }
  const dated = candidates.filter((row) => row.orderAt);
  if (dated.length) {
    const first = dated.reduce((a, b) => (Date.parse(a.orderAt) <= Date.parse(b.orderAt) ? a : b));
    first.first = true;
  }
  return rows;
}

/** The credits card's figures: the chosen window, as numbers and a percent. */
export function creditView(usage) {  if (!usage || usage.error) return null;
  const window = creditWindowOf(usage);
  if (!window) return null;
  if (window.balance != null && !(Number(window.limit) > 0)) {
    // A prepaid balance has no cycle: it only falls, and it is all left.
    const balance = Number(window.balance);
    if (!Number.isFinite(balance) || balance <= 0) return null;
    return {
      plan: usage.plan || "",
      used: 0,
      limit: balance,
      left: balance,
      percent: 0,
      prepaid: true,
      // A prepaid balance can still be denominated in dollars (Trae
      // Global); keep the unit so the chip does not print it as credits.
      unit: window.unit || "",
      runsOutAt: "",
      runsOut: 0
    };
  }
  const used = Number(window.amount);
  const limit = Number(window.limit);
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return null;
  const percent = Number.isFinite(Number(window.used))
    ? Math.max(0, Math.min(100, Number(window.used)))
    : (used / limit) * 100;
  return {
    plan: usage.plan || "",
    used,
    limit,
    left: Math.max(0, limit - used),
    percent,
    unit: window.unit || "",
    // Two different dates, not one: the cycle starts the allowance over
    // (resetsAt), while runsOutAt is when credits left would lapse. The old
    // card called both "重置", which told the user their credits return on
    // the day they actually expire.
    resetsAt: window.resetsAt || usage.resetsAt || "",
    runsOutAt: window.runsOutAt || "",
    runsOut: Number(window.runsOut) || 0
  };
}

/** HTML-escapes text for interpolation into innerHTML. */
export function esc(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Credits carry a lot of leading zeros at flash-model prices; show enough of
// them to be meaningful, and never claim more precision than was recorded.
export function credits(value, digits = 4) {
  const number = Number(value) || 0;
  if (number === 0) return "0";
  if (number >= 1000) return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 }).format(number);
  if (number >= 1) return number.toFixed(2).replace(/\.?0+$/, "");
  const text = number.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "");
  // The journal keeps six decimals because a flash-model request can cost a
  // ten-thousandth of one credit; rendering that as "0" reads as free. The
  // bound is written with a full-width less-than: a "<" here would be
  // interpolated into innerHTML as the start of a tag, and the cost would
  // vanish from the page entirely — worse than the zero it replaced.
  return text === "0" ? `＜0.${"0".repeat(digits - 1)}1` : text;
}

// The RMB value of WorkBuddy credits: 10 yuan buys 200 credits, so a credit
// is a twentieth of a yuan. Billed credits are the only input — the
// token-formula estimates proved untrustworthy and no longer show anywhere.
export const CREDITS_PER_YUAN = 20;

export function rmb(value) {
  const yuan = (Number(value) || 0) / CREDITS_PER_YUAN;
  if (yuan >= 100) return yuan.toFixed(0);
  if (yuan >= 1) return yuan.toFixed(2);
  return yuan.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

export function percent(value) {
  return `${(Number(value || 0) * 100).toFixed(1)}%`;
}

/**
 * The request row's status cell.
 *
 * A failed request used to read "失败" whatever happened, so a client
 * closing its window, an upstream that never answered and an upstream that
 * refused the model all looked identical — during one real outage the list
 * showed fifteen identical failures and the only way to tell them apart was
 * to read the gateway log. The row says whose problem it is instead; the
 * journal stores `errorKind`, and a row written before it existed falls back
 * to the same reading of its message.
 */
const KIND_LABELS = {
  "client-closed": "客户端断开",
  "upstream-timeout": "上游未响应",
  "upstream-error": "上游拒绝",
  "upstream-stream": "上游中断",
  "upstream-unreadable": "响应无法解析",
  "not-signed-in": "未登录",
  unknown: "失败"
};

// The same reading error-kind.js applies, repeated here because the renderer
// cannot import from src/. Only rows written before `errorKind` existed and
// rows whose kind is empty need it.
function kindFromText(text) {
  const message = String(text ?? "");
  if (/did not answer within/i.test(message)) return "upstream-timeout";
  if (/aborted|abort|client closed/i.test(message)) return "client-closed";
  if (/not signed in|signed out|sign in again/i.test(message)) return "not-signed-in";
  if (/invalid JSON|without choices|no usable events|non-JSON/i.test(message)) return "upstream-unreadable";
  return "unknown";
}

export function requestState(item) {
  if (!item) return { text: "—", tone: "ok" };
  if (item.status === "running") return { text: "进行中", tone: "live" };
  if (item.status !== "error") return { text: "完成", tone: "ok" };
  const kind = item.errorKind || kindFromText(item.error);
  return { text: KIND_LABELS[kind] || KIND_LABELS.unknown, tone: kind === "client-closed" ? "muted" : "err" };
}

/**
 * A model's declared cost multiple, as the usage table shows it.
 *
 * The catalogue's number is a relative multiplier, not a price, and 0 means
 * the model is free. That used to render as the same dash as "no rate
 * known", because usage.js folded 0 into null on the way out — free models
 * looked like models Lane had no information about. Returns `{ text, tone }`
 * so the caller can colour it without repeating the rule.
 */
export function rateBadge(rate) {
  if (rate === 0) return { text: "免费", tone: "free" };
  if (!Number.isFinite(rate)) return { text: "—", tone: "unknown" };
  const value = new Intl.NumberFormat("zh-CN", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  }).format(rate);
  return { text: `×${value}`, tone: "rate" };
}

/**
 * The model list's last column. A free model whose daily allowance has been
 * exhausted must not keep saying "可用"; it names the upstream's own reset
 * time instead, without inventing one when no reset was reported.
 */
/**
 * The model page's filters.
 *
 * `provider` narrows to one upstream (the row's own `provider`, falling back to
 * `owned_by` for a catalogue written before the field existed). `context:
 * "900k"` is the strict "大于 900K" the label promises — a model at exactly
 * 900,000 tokens does not pass. `state: "free"` keeps only rows whose status is
 * 可用, which is the same status the column shows: a subscription-locked or
 * exhausted model is not what a free user can use right now.
 */
export const MODEL_CONTEXT_FLOOR = 900_000;

export function modelMatches(model, status, { search = "", provider = "all", context = "all", state = "all" } = {}) {
  if (search) {
    const needle = String(search).trim().toLowerCase();
    if (needle) {
      const name = String(model?.name || model?.id || "").toLowerCase();
      const id = String(model?.id || "").toLowerCase();
      if (!name.includes(needle) && !id.includes(needle)) return false;
    }
  }
  if (provider !== "all") {
    const owner = String(model?.provider || model?.owned_by || "workbuddy");
    if (owner !== provider) return false;
  }
  if (context === "900k" && !(Number(model?.context) > MODEL_CONTEXT_FLOOR)) return false;
  if (state === "free" && status?.text !== "可用") return false;
  return true;
}

export function modelStatus(model, allowance) {
  // A model the account's plan cannot unlock is not "可用" even though the
  // upstream lists it: Trae CN answers 4001 on every function for these. It
  // is a property of the model for this plan, separate from the free-model
  // allowance, and it outranks an exhausted allowance because subscribing is
  // the only thing that would make the model reachable at all.
  if (model?.needsSubscription === true) {
    return { text: "需订阅", tone: "locked", title: "该模型需要订阅上游服务后才能使用" };
  }
  const free = model?.free === true
    || (Array.isArray(allowance?.freeModels) && allowance.freeModels.includes(model?.id));
  // An exhausted allowance belongs to one model, not to the account: the
  // vendor refuses the model that ran out and keeps serving the rest. A
  // single global flag greyed out every free model, which is why the list
  // "did not follow the rules" when one model ran out.
  const perModelMap = allowance?.refusedModels || {};
  const perModel = perModelMap[model?.id];
  // A per-model refusal is a fact about that model even when the catalogue
  // does not mark it free; only the old global `refusedUntil` is limited to
  // free models, because it predates per-model attribution.
  if (!perModel && !free) return { text: "可用", tone: "" };
  const until = perModel || (Object.keys(perModelMap).length ? "" : allowance?.refusedUntil);
  if (!until) return { text: "可用", tone: "" };
  const date = new Date(until);
  if (!Number.isFinite(date.getTime())) return { text: "额度已用尽", tone: "exhausted" };
  const when = date.toLocaleString("zh-CN", {
    month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  });
  const full = date.toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  });
  // Two short lines instead of one long one: the status column must stay the
  // same width as every other row, so the recovery time goes on its own line.
  // The tooltip keeps the full date (year included) that the short line omits.
  return { text: "额度用尽", hint: `${when} 恢复`, tone: "exhausted", title: `额度恢复时间：${full}` };
}

/**
 * Parses an MCP server out of the JSON snippets servers publish.
 *
 * Every source uses a slightly different wrapper for the same information:
 * Claude Desktop style {"mcpServers": {name: {...}}}, ZCode style
 * {"mcp": {"servers": {...}}}, OpenCode-style entries with command as an
 * array, or a bare server object. Accepting all of them here is what makes
 * "paste the config from the README" work; the form stays the single place
 * that validates and saves.
 *
 * Returns { ok, server } with the fields the form expects — name optional
 * (the form's own name field wins when filled) — or { ok: false, error }.
 */
export function parseMcpJson(text) {
  var doc;
  try {
    doc = JSON.parse(String(text || ""));
  } catch (error) {
    return { ok: false, error: "不是有效的 JSON：" + error.message };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, error: "JSON 需要是一个对象" };
  }

  var raw = null;
  var name = "";
  if (doc.mcpServers && typeof doc.mcpServers === "object") {
    var first = firstEntry(doc.mcpServers);
    raw = first.value; name = first.name;
  } else if (doc.mcp && typeof doc.mcp === "object" && doc.mcp.servers && typeof doc.mcp.servers === "object") {
    var first2 = firstEntry(doc.mcp.servers);
    raw = first2.value; name = first2.name;
  } else if (typeof doc.command === "string" || typeof doc.url === "string") {
    raw = doc; name = String(doc.name || "");
  } else {
    var keys = Object.keys(doc);
    var only = keys.length === 1 && doc[keys[0]] && typeof doc[keys[0]] === "object" && !Array.isArray(doc[keys[0]]);
    if (only) { raw = doc[keys[0]]; name = keys[0]; }
    else return { ok: false, error: "找不到服务器定义：需要 mcpServers、mcp.servers 或含 command/url 的对象" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "服务器定义需要是一个对象" };
  }

  // OpenCode-style command arrays fold into command + args.
  var command = raw.command;
  var args = Array.isArray(raw.args) ? raw.args.map(String) : [];
  if (Array.isArray(command)) {
    args = command.slice(1).map(String).concat(args);
    command = command.length ? String(command[0]) : "";
  } else if (command != null) {
    command = String(command);
  }
  var url = raw.url != null ? String(raw.url) : "";
  var type = String(raw.type || "").toLowerCase();
  var transport;
  if (type === "http" || type === "sse" || type === "remote") transport = "http";
  else if (type === "local" || type === "stdio") transport = "stdio";
  else transport = command ? "stdio" : url ? "http" : "";
  if (!transport) {
    return { ok: false, error: "条目里既没有 command 也没有 url，无法判断类型" };
  }

  var server = { transport: transport };
  if (name) {
    if (!/^[\w][\w.-]*$/.test(name)) {
      return { ok: false, error: "名称「" + name + "」不合法：需为字母、数字、点、连字符或下划线" };
    }
    server.name = name;
  }
  if (transport === "stdio") {
    if (!command) return { ok: false, error: "stdio 服务缺少 command" };
    server.command = command;
    if (args.length) server.args = args;
    if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
      var env = {};
      for (var k in raw.env) {
        if (String(k).trim() && raw.env[k] != null) env[String(k).trim()] = String(raw.env[k]);
      }
      if (Object.keys(env).length) server.env = env;
    }
  } else {
    if (!url) return { ok: false, error: "http 服务缺少 url" };
    server.url = url;
    if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
      var headers = {};
      for (var h in raw.headers) {
        if (String(h).trim() && raw.headers[h] != null) headers[String(h).trim()] = String(raw.headers[h]);
      }
      if (Object.keys(headers).length) server.headers = headers;
    }
  }
  return { ok: true, server: server };
}

function firstEntry(map) {
  for (var key of Object.keys(map)) {
    var value = map[key];
    if (value && typeof value === "object") return { name: key, value: value };
  }
  return { name: "", value: null };
}
