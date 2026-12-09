/**
 * The request paths the vendored plugins are known to call.
 *
 * The host allowlist answers "which server"; this answers "which door on that
 * server". A plugin that starts posting to a path no upstream uses is the case
 * worth seeing: it is how an exfiltration endpoint would look when it rides a
 * host that is already trusted.
 *
 * Every entry names what the plugin uses it for, so a review can tell a new
 * endpoint from an unexpected one. test/egress.test.js fails when a plugin
 * names a path that is neither here nor matched by a prefix rule.
 */

// Exact paths, as the plugins spell them.
export const KNOWN_PATHS = new Map([
  // ---- Trae CN / Global ----
  ["/trae/api/v2/ug/checkin_credits/status", "daily check-in status"],
  ["/trae/api/v2/ug/checkin_credits/claim", "daily check-in claim"],
  ["/trae/api/v2/pay/ide_user_ent_usage", "credits usage"],
  ["/trae/api/v1/pay/user_current_entitlement_list", "entitlement packs"],
  ["/trae/api/v3/oauth/ExchangeToken", "token exchange"],
  ["/api/agent/v3/llm_utils_chat", "chat completion"],
  ["/api/ide/v1/batch_get_detail_param", "model catalogue (batch)"],
  ["/api/ide/v1/get_detail_param", "model catalogue"],
  ["/cloudide/api/v3/trae/oauth/ExchangeToken", "token exchange"],
  // Enterprise (SaaS) consoles 0.2.38 reads an account's quota config from.
  ["/trae/gtm/tob/api/v1/config/get_personal_quota", "enterprise console: personal quota"],
  ["/trae/gtm/tob/api/v1/config/get_user_model_usage", "enterprise console: per-model usage"],
  ["/trae/gtm/tob/api/v1/config/get_personal_core_data", "enterprise console: account core data"],
  // The commercial record a turn is billed from, read after the answer
  // (0.2.58+); its host is api5-normal.mchost.guru, or TRAE_USAGE_API_HOST.
  ["/api/v1/commercial/get_session_usage", "settled per-turn charge and cache reads"],
  // ---- WorkBuddy ----
  ["/v2/billing/meter/checkin-activity-status", "check-in status"],
  ["/v2/billing/meter/daily-checkin", "check-in claim"],
  ["/v2/billing/meter/get-user-resource-summary", "credits summary"],
  ["/v2/billing/meter/get-user-resource-free-packages", "free credit packs"],
  ["/v2/billing/meter/get-user-resource-paid-packages", "paid credit packs"],
  ["/v2/billing/meter/get-enterprise-user-usage", "enterprise usage"],
  ["/billing/meter/get-enterprise-user-usage", "enterprise usage (bare host)"],
  ["/billing/meter/get-user-resource-free-packages", "free packs (bare host)"],
  ["/billing/meter/get-user-resource-paid-packages", "paid packs (bare host)"],
  ["/billing/meter/get-user-resource-summary", "credits summary (bare host)"],
  ["/v2/plugin/accounts", "account labels"],
  ["/v2/plugin/login/account", "sign-in account lookup"],
  ["/v2/plugin/auth/state", "sign-in state"],
  ["/v2/plugin/auth/token", "token endpoint"],
  ["/v2/plugin/auth/token/refresh", "token refresh"],
  ["/v2/chat/completions", "chat completion on the domestic v2 surface"],
  ["/plugin/accounts", "account labels (bare host)"],
  ["/v3/config", "model catalogue"],
  // WorkBuddy's own app-tool surface: read-aloud and voice input (0.2.43+).
  // They carry text and audio, not a conversation, so they are not chat paths.
  ["/agenttool/v1/tts", "speech synthesis (WorkBuddy's app API)"],
  ["/agenttool/v1/asr", "speech transcription (WorkBuddy's app API)"],
  // ---- Qoder ----
  ["/algo/api/v2/service/pro/sse/agent_chat_generation", "chat completion (SSE)"],
  ["/algo/api/v2/model/list", "model catalogue"],
  ["/algo/api/v1/version", "client version probe"],
  ["/algo/api/v2/service/ask/queue/status", "queue status"],
  ["/algo/api/v2/service/ask/finish", "queue lease release (0.2.74)"],
  ["/sash/api/v2/me/usage", "credits usage"],
  ["/sash/api/v1/me/campaigns", "daily check-in campaigns"],
  ["/api/v1/deviceToken/poll", "device sign-in poll"],
  ["/api/v1/deviceToken/refresh", "device token refresh"],
  ["/api/v1/jobToken/exchange", "PAT for a job token"],
  ["/api/v1/jobToken/refresh", "job token refresh"],
  ["/api/v1/me/jobToken", "job token read"],
  ["/api/v1/userinfo", "account profile"],
  ["/api/v1/adapter/user/wallets", "QwenWork wallets (bundle only)"],
  // ---- CodeArts (华为云码道) ----
  ["/api/v2/chat/completions", "chat completion (always streamed upstream)"],
  ["/v1/model/builtin", "model catalogue"],
  ["/v1/ops/delivery", "daily claim campaign list"],
  ["/v1/ops/claim", "daily claim"],
  ["/v1/ops/confirm", "daily claim confirmation"],
  ["/v1/ops/credit/overview", "credit batches: when they lapse"],
  ["/snap-manager/v1/statistics/plugin", "credits usage"],
  ["/snap-manager/v1/package/credit/page", "credit batches"],
  ["/api/v1/gateway/config", "free-model list and gateway config"],
  ["/api/v1/benefit/claim", "daily free-benefit claim"],
  ["/api/v1/user/tokens/balance", "free token pool balance"],
  ["/oauth/callback", "loopback callback for the browser sign-in"],
  ["/v3.0/OS-USER/users/", "account phone number (prefix: the path carries the user id)"],
  // OfficeAce, the package's second provider. Lane does not register it, so
  // these are named by the bundle and never reached; they are listed so the
  // audit describes what the file contains.
  ["/v1/subscription", "OfficeAce plan buckets (bundle only)"],
  ["/v1/subscription/bonus/claim", "OfficeAce daily bonus (bundle only)"],
  ["/v1/model-token-rates", "OfficeAce billable model list (bundle only)"],
  ["/v1/claw/client-permission-validate", "OfficeAce CLAW permission check (bundle only)"],
  ["/v2/models", "OfficeAce MaaS model registry (bundle only)"],
  // ---- Kiro ----
  ["/messages", "chat through Kiro's or agy-cli's Anthropic Messages loader"],
  ["/generateAssistantResponse", "Kiro's own chat API, reached by the plugin"],
  ["/signin/callback", "loopback callback for Kiro's own sign-in page"],
  // ---- agy-cli ----
  ["/oauth2/v2/userinfo", "Google account email (read once at sign-in)"],
  // ---- Raccoon (商汤小浣熊) ----
  // One service host; the doors below are the plugin's whole surface.
  ["/api/web/llm/v2/chat/completions", "chat completion"],
  ["/api/web/llm/v2/model_catalog", "model catalogue (context, limits, thinking levels, rate)"],
  ["/api/web/auth/v1/user_info", "account phone number, read once for the card's name"],
  ["/api/web/auth/v1/login_with_authorization_code", "browser sign-in code exchange"],
  ["/api/web/auth/v1/entitlement_info", "plan (Pro / Free) and its end date"],
  ["/api/web/points/v1/balance", "credits balance"],
  ["/api/web/points/v1/bills", "credit income bills (v1, only behind v2)"],
  ["/api/web/points/v2/bills", "credit income bills the card's daily pool is read from"],
  ["/api/web/office/v3/setting_info", "the vendor's own daily-grant trigger (opening the client calls it)"],
  ["/api/web/desktop/v1/login/points/grant", "one-time desktop onboarding grant"],
  ["/code/authorize", "browser sign-in page"],
  ["/auth/callback", "loopback callback for the browser sign-in"],
  // ---- OpenAI-shaped loader surface ----
  ["/v1/chat/completions", "chat completion through the plugin loader"],
  ["/v1/models", "model list through the plugin loader"],
  // The Responses API: Codex and dsh call it on Lane's own server, and Kiro's
  // plugin posts its CreateResponse arm to it (runtime.<region>.kiro.dev).
  ["/v1/responses", "Responses API chat (Codex/dsh inbound, Kiro CreateResponse arm)"]
]);

// Prefix rules, for the endpoints whose tail is an id or a signed segment.
export const KNOWN_PREFIXES = [
  ["/trae/api/", "Trae API surface"],
  ["/billing/meter/", "WorkBuddy billing meters"],
  ["/v2/billing/", "WorkBuddy billing meters"],
  ["/v2/plugin/", "WorkBuddy plugin sign-in surface"],
  ["/plugin/", "WorkBuddy plugin surface"],
  ["/api/agent/", "Trae agent surface"],
  ["/algo/", "Qoder agent surface"],
  ["/sash/", "Qoder account surface"],
  ["/api/v1/", "Qoder token and account surface"],
  ["/api/ide/", "Trae IDE surface"],
  ["/cloudide/api/", "Trae cloud-IDE sign-in surface"],
  ["/v1/", "OpenAI-shaped loader surface"],
  ["/v2/", "WorkBuddy v2 surface"],
  ["/v3/", "WorkBuddy v3 surface"],
  ["/agenttool/", "WorkBuddy app-tool surface"]
];

// The paths that legitimately carry a conversation. Every other path should
// see only short, structured bodies; a large natural-language payload sent
// somewhere else is the shape of a leak dressed as a normal call.
export const CHAT_PATHS = new Set([
  "/algo/api/v2/service/pro/sse/agent_chat_generation",
  "/api/agent/v3/llm_utils_chat",
  "/v2/chat/completions",
  "/v1/chat/completions",
  // CodeArts' signed snap-access chat endpoint. Leaving it out made every
  // sufficiently large CodeArts prompt look like a non-chat payload.
  "/api/v2/chat/completions",
  // Kiro's Anthropic Messages endpoint: the plugin's loader answers nothing
  // else, so every Kiro chat goes here with the full prompt in the body.
  "/messages",
  // Kiro's CreateResponse arm posts the same conversation here (SSE), and
  // Codex/dsh speak the Responses API to Lane; either way the body is a chat.
  "/v1/responses"
]);

// A non-chat request body above this many bytes is reported. The real ones are
// small JSON documents (a check-in is `{}`, a usage read is a few hundred
// bytes), so the bound is generous but still far below a prompt.
export const NON_CHAT_BODY_LIMIT = 4096;

/** Classifies a pathname: "known" | "prefix" | "unknown". */
export function classifyPath(pathname) {
  const path = String(pathname || "");
  if (!path) return "unknown";
  if (KNOWN_PATHS.has(path)) return "known";
  if (KNOWN_PREFIXES.some(([prefix]) => path.startsWith(prefix))) return "prefix";
  return "unknown";
}

/**
 * What one outbound request looks like, for the audit trail.
 *
 * `suspicious` is the part a person reads: a body that is too big for a
 * non-chat path, a path nobody expects, or a chat body carrying fields the
 * protocol does not define. None of it blocks anything — this is a record, and
 * the guard's host check is what refuses traffic.
 */
export function inspectRequest({ pathname = "", body = null, method = "GET" } = {}) {
  const verdict = classifyPath(pathname);
  const chat = CHAT_PATHS.has(pathname);
  const text = typeof body === "string" ? body : "";
  const size = text ? Buffer.byteLength(text) : 0;
  const reasons = [];
  if (verdict === "unknown") reasons.push("unknown-path");
  if (!chat && size > NON_CHAT_BODY_LIMIT) reasons.push("large-body-outside-chat");
  if (chat && text) {
    const fields = chatFields(text);
    const extra = fields.filter((field) => !CHAT_FIELDS.has(field));
    if (extra.length) reasons.push(`unexpected-chat-fields:${extra.slice(0, 5).join(",")}`);
  }
  return {
    method: String(method || "GET").toUpperCase(),
    path: pathname,
    pathVerdict: verdict,
    bodySize: size,
    chat,
    suspicious: reasons
  };
}

// The fields a chat completion request is allowed to carry. Anything else is
// how a conversation could be smuggled beside the one being sent.
const CHAT_FIELDS = new Set([
  "model", "messages", "stream", "stream_options", "temperature", "top_p",
  "top_k", "max_tokens", "max_completion_tokens", "stop", "tools",
  "tool_choice", "parallel_tool_calls", "reasoning_effort", "reasoning",
  "response_format", "seed", "presence_penalty", "frequency_penalty",
  "logit_bias", "user", "metadata", "service_tier", "store", "n",
  "modalities", "prediction", "verbosity",
  // CodeArts' reasoning switch, injected by its plugin on every chat unless
  // the caller already set it. It is part of the request, not a side channel.
  "thinking",
  // Kiro speaks Anthropic Messages, so its chat body carries Messages' own
  // field names. Every one of these is a defined part of that request — a
  // system prompt, the effort, stop sequences, a tool choice — and without
  // them each Kiro chat read as "unexpected-chat-fields" in the audit.
  "system", "output_config", "output_format", "stop_sequences", "top_k",
  "metadata", "service_tier"
]);

function chatFields(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? Object.keys(parsed)
      : [];
  } catch {
    return [];
  }
}
