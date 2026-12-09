import { $ } from "./util.js";
import { creditView } from "../format.js";

/**
 * The display helpers more than one panel uses: the account masks, the number
 * shapes, the toast and the shared hover tip, and the labels and marks that
 * name and draw an agent or an upstream the same way everywhere.
 */

// Masks a label for the account list. One ASCII/Chinese character at each
// end stays legible so the user can still tell two accounts apart, while the
// middle is replaced; very short names lose everything but the first char.
export function maskName(value) {
  const text = String(value ?? "");
  if (!text) return "";
  if (text.length === 1) return "*";
  if (text.length === 2) return `${text[0]}*`;
  return `${text[0]}${"*".repeat(Math.min(3, text.length - 2))}${text[text.length - 1]}`;
}

// The row shows only the first 8 characters of the account hash; masking
// keeps two of them so the row is still distinguishable in a screenshot.
export function maskId(value) {
  const text = String(value ?? "");
  return text.length <= 2 ? "*".repeat(text.length || 1) : `${text.slice(0, 2)}${"*".repeat(4)}`;
}



export function compact(number) {
  const value = Number(number || 0);
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(value));
}



export function creditNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return number >= 10000
    ? `${(number / 10000).toFixed(number >= 100000 ? 0 : 1)}万`
    : new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(number);
}

// The plugin's usage hook reports the cycle's credits used against what it
// grants, as a percent plus the two counts, and when the credits run out.
// `creditView` in format.js picks the window and reads it.
//
// `usage` here is the account the node is describing: each account carries
// its own figures in the status snapshot, so switching the chip switches the
// number rather than leaving the route account's balance under another
// account's name.
export function renderCredits(usage) {
  const credits = creditView(usage);
  // The meter reports what the cycle has spent; the card answers the question
  // the account page does — how much is left — so it shows the remainder.
  // A prepaid balance has no cycle total: it is all left, and saying "42.5 /
  // 42.5" would claim a ceiling the account never had. Trae Global reports its
  // entitlement in dollars, so the label says that rather than "积分".
  const money = credits?.unit === "usd";
  const prefix = money ? "$" : "";
  const label = money ? "剩余额度" : "剩余积分";
  $("#account-credits").textContent = credits
    ? credits.prepaid
      ? `${label} ${prefix}${creditNumber(credits.left)}`
      : `${label} ${prefix}${creditNumber(credits.left)} / ${prefix}${creditNumber(credits.limit)}`
    : usage?.error
      ? usage.signIn === "expired" ? "需重新登录" : "积分不可用"
      : "积分 —";
}

export function creditRate(model) {
  if (model.free === true) return "免费";
  if (!Number.isFinite(model.rate)) return "—";
  if (model.rate === 0) return "免费";
  const rate = new Intl.NumberFormat("zh-CN", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  }).format(model.rate);
  return Number.isFinite(model.rateWas) && model.rateWas > model.rate
    ? `<span class="rate-was">×${rate}</span><s>×${model.rateWas}</s>`
    : `×${rate}`;
}
export function toast(message, error = false) {
  const node = $("#toast");
  node.textContent = message;
  node.className = `toast show${error ? " error" : ""}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { node.className = "toast"; }, 3600);
}

// One shared hover popup stands in for the browser's title tooltips: white
// and rounded in the app's own style, and up the moment the pointer arrives
// — a title tooltip waits about a second before it shows at all. Content
// goes in data-tip; newlines render as line breaks (pre-line).
export const tipNode = $("#tooltip");
const TIP_MARGIN = 8;
const TIP_GAP = 6;

document.addEventListener("mouseover", (event) => {
  const host = event.target.closest?.("[data-tip]");
  if (!host) {
    tipNode.hidden = true;
    return;
  }
  showTip(host);
});

export function showTip(host) {
  tipNode.textContent = host.dataset.tip || "";
  tipNode.hidden = false;
  const box = host.getBoundingClientRect();
  const tip = tipNode.getBoundingClientRect();
  // Below the host when it fits, else above; a wide tip at the screen edge
  // is clamped back into view rather than sliding off.
  let top = box.bottom + TIP_GAP;
  if (top + tip.height > window.innerHeight - TIP_MARGIN) {
    top = box.top - tip.height - TIP_GAP;
  }
  let left = box.left + box.width / 2 - tip.width / 2;
  left = Math.max(TIP_MARGIN, Math.min(left, window.innerWidth - tip.width - TIP_MARGIN));
  tipNode.style.left = `${Math.round(left)}px`;
  tipNode.style.top = `${Math.round(Math.max(top, TIP_MARGIN))}px`;
}

// The popup follows the pointer, not the layout: once the page scrolls or
// resizes under it, it is pointing at the wrong thing, so it goes away.
window.addEventListener("scroll", () => { tipNode.hidden = true; }, true);
window.addEventListener("resize", () => { tipNode.hidden = true; });
// Leaving the window fires no mouseover to clear it, and a pointer standing
// still over an element that a re-render just replaced fires none either —
// both leave the popup frozen where it was.
document.addEventListener("mouseout", (event) => {
  if (!event.relatedTarget) tipNode.hidden = true;
});

// Short forms: the recent list's source column is one narrow grid cell, and a
// long label there wraps the row to double height.
const AGENT_LABELS = { codex: "Codex", "claude-desktop": "Claude", zcode: "ZCode", vscode: "VS Code", dsh: "DSH", lane: "Lane", openai: "OpenAI" };

// The mark each agent is drawn with in the recent-request list. The same
// official icons the agent cards use, so a row is attributable at a glance
// instead of by reading the name; an agent Lane has no icon for falls back to
// the text-only pill it always had.
const AGENT_ICONS = {
  codex: "assets/codex-official.svg",
  "claude-desktop": "assets/claude-official.svg",
  zcode: "assets/zcode-official-256.png",
  vscode: "assets/vscode-official.svg",
  dsh: "assets/dsh-official-256.png",
  // Lane's own runs appear here too, so the panel should be attributable the
  // same way the agents that talk through it are. A transparent line drawing,
  // not a badge: no plate behind it.
  lane: "assets/lane-96.png"
};

export function agentLabel(agent) {
  return AGENT_LABELS[agent] || agent || "未知来源";
}

export function agentIcon(agent) {
  return AGENT_ICONS[agent] || "";
}

// Seven upstreams now, each with its own sites. The label and the mark live
// here so every card, row and picker names and draws the same account the
// same way, instead of each call site repeating a two-way branch.
const UPSTREAM_LABELS = {
  workbuddy: "WorkBuddy",
  "workbuddy-ai": "WorkBuddy AI",
  "trae-cn": "Trae CN",
  "trae-global": "Trae Global",
  qoder: "Qoder",
  "qoder-cn": "Qoder CN",
  codearts: "CodeArts",
  "codearts-intl": "CodeArts 国际站",
  kiro: "Kiro",
  "agy-cli": "Antigravity (agy CLI)",
  raccoon: "商汤小浣熊"
};
export function upstreamLabel(account) {
  const site = String(account?.site || "");
  if (UPSTREAM_LABELS[site]) return UPSTREAM_LABELS[site];
  const provider = String(account?.provider || "");
  if (provider === "trae") return "Trae";
  if (provider === "qoder") return "Qoder";
  if (provider === "codearts") return "CodeArts";
  if (provider === "kiro") return "Kiro";
  if (provider === "agy-cli") return "Antigravity (agy CLI)";
  if (provider === "raccoon") return "商汤小浣熊";
  return "WorkBuddy";
}
export function upstreamIcon(account) {
  const provider = String(account?.provider || "");
  if (provider === "trae") return "assets/trae-official-256.png";
  if (provider === "qoder") return "assets/qoder-official-256.png";
  if (provider === "codearts") return "assets/codearts-official.svg";
  if (provider === "kiro") return "assets/kiro-official.svg";
  if (provider === "agy-cli") return "assets/agy-cli-official-256.png";
  // Raccoon's mark is a transparent line drawing, so it is drawn as a bare
  // mark like CodeArts' and Kiro's rather than on a tile.
  if (provider === "raccoon") return "assets/raccoon-official.svg";
  return "assets/workbuddy-official.svg";
}
