import http from "node:http";
import { createRequire } from "node:module";
import { readJSONBody, json, errorJSON } from "./errors.js";
import { modelList } from "./models.js";
import { FallbackProvider } from "./provider.js";
import {
  anthropicToChat,
  anthropicStreamFromChat,
  anthropicStreamEnd,
  anthropicStreamOpen,
  anthropicStreamPing,
  anthropicStreamError,
  anthropicMessageFromStream,
  chatToAnthropic
} from "./translate/anthropic.js";
import {
  responsesToChat,
  responsesStreamFromChat,
  responsesStreamEnd,
  responsesStreamError,
  responsesObjectFromStream,
  chatToResponses
} from "./translate/responses.js";
import { randomUUID } from "node:crypto";
import { withAliases, resolveModel, nearestEffort, isLaneAlias } from "./aliases.js";
import { projectOf } from "./project.js";
import { conversationOf } from "./conversation.js";
import { proxyChat, proxyProtocol, projectFields, isStreamRequest } from "./relay.js";
import { cooldowns, nextCandidate, isCooling, isModelCooling, modelCooldowns } from "./failover.js";
import { fallbackCandidates, wantsImage } from "./model-fallback.js";
import { redactForLog } from "./redact.js";
import { isLoopbackHost } from "./config.js";
import {
  CONTROL_TOKEN_HEADER,
  HANDSHAKE_PATH,
  ensureControlToken,
  readControlToken,
  handshakeNonce,
  handshakeProof,
  tokenMatches
} from "./control-token.js";
import { GATEWAY_TOKEN as CLAUDE_GATEWAY_TOKEN } from "./agents/claude-desktop.js";
import { agentKeysExist, readAgentKeys, dataPlaneAllowed as dataPlaneAllowedCredential } from "./agent-keys.js";
import { dataPlaneLegacyAllowed, readSettings, startLegacyWindow } from "./settings.js";

const require = createRequire(import.meta.url);

const NAME = "lane";
// The gateway reports the version of the package it ships in, so /healthz
// no longer drifts from the release when the number is bumped.
const VERSION = require("../package.json").version;

function health(provider) {
  return {
    ok: true,
    name: NAME,
    version: VERSION,
    provider: provider.constructor.name,
    upstream: "workbuddy",
    local: true
  };
}

// The host:port names a request may reach this gateway by. The Host header is
// the one thing a rebinding page cannot forge — the browser always names the
// host it was told to connect to — so only these names pass.
function localHosts(req) {
  const port = req.socket.localPort;
  // The address the connection arrived on counts too, so a gateway bound to
  // a name other than the loopback keeps working; an IPv4-mapped IPv6
  // address (::ffff:127.0.0.1) stands for the IPv4 address it maps.
  const local = String(req.socket.localAddress || "").replace(/^::ffff:/i, "");
  const loopback = isLoopbackHost(local);
  const locals = local
    ? (local.includes(":") ? [`${local}:${port}`, `[${local}]:${port}`] : [`${local}:${port}`])
    : [];
  // Loopback aliases are only valid when the connection itself arrived on a
  // loopback address. If someone binds 0.0.0.0, a remote client must not be
  // able to paper over its address with `Host: localhost`.
  const names = loopback
    ? [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, ...locals]
    : locals;
  return [...new Set(names)];
}

function hostIsLocal(req) {
  const host = String(req.headers.host || "").toLowerCase().trim();
  if (!host || !req.socket.localPort) return false;
  return localHosts(req).includes(host);
}

// A page anywhere can POST to 127.0.0.1 with a "simple" content type: no
// CORS preflight happens, and the Host header naturally names this gateway,
// so the Host check above cannot see the request. The Origin header (which
// browsers always send on cross-site POSTs) and Sec-Fetch-Site can. No
// legitimate Lane client trips this: Codex, Claude Desktop, ZCode and the
// CLI send no Origin at all, and the desktop window talks over IPC.
function requestFromElsewhere(req) {
  const site = String(req.headers["sec-fetch-site"] || "").toLowerCase().trim();
  if (site && site !== "none" && site !== "same-origin") return true;
  const origin = String(req.headers.origin || "").toLowerCase().trim();
  if (!origin) return false;
  let host = "";
  try {
    host = new URL(origin).host;
  } catch {
    return true; // "null" (sandboxed frames) or a malformed value is not local
  }
  // An origin with no host at all (`file://`, `data:…`, `about:blank`) is not
  // this gateway: an empty host used to fall through the test below as if it
  // were local. Browsers do not send these today — a null origin is the string
  // "null" and is rejected above — so this only closes the door on values a
  // future client or proxy might send.
  return !host || !localHosts(req).includes(host);
}

export function createApp({ provider = new FallbackProvider(), control = null, env = process.env } = {}) {
  return async function handler(req, res) {
    if (!hostIsLocal(req)) {
      errorJSON(res, 403, "Lane serves the local host only: the Host header must name this gateway", "forbidden");
      return;
    }
    if (requestFromElsewhere(req)) {
      errorJSON(res, 403, "Lane serves local clients only: a browser page may not drive it", "forbidden");
      return;
    }
    let url;
    try {
      url = new URL(req.url || "/", "http://lane.local");
    } catch {
      // Outside the handler's try on purpose: an unparseable request line is
      // a client error, not a crash that takes the gateway down.
      errorJSON(res, 400, "malformed request URL", "invalid_request_error");
      return;
    }
    try {
      if (url.pathname.startsWith("/lane/")) {
        await controlRoute(req, res, url, control, env);
        return;
      }
      // The data plane spends the signed-in account's credits, so it needs a
      // credential that is actually secret. /healthz stays open (it reports
      // no account state), and Lane's own panel is this process's caller.
      if (url.pathname !== "/healthz" && url.pathname !== "/" && !(await dataPlaneAllowed(req, url, env))) {
        errorJSON(
          res,
          401,
          "Lane's data plane requires the agent key this install was wired with; re-connect the client in Lane",
          "invalid_api_key"
        );
        return;
      }
      if (
        url.pathname === "/backend-api/codex/responses" &&
        req.headers.upgrade?.toLowerCase() === "websocket"
      ) {
        res.writeHead(426, { connection: "close", "content-type": "text/plain; charset=utf-8" });
        res.end("Lane does not support Codex Responses WebSocket yet; use HTTP Responses.");
        return;
      }

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/healthz")) {
        json(res, 200, health(provider));
        return;
      }

      if (req.method === "GET" && url.pathname === "/v1/models") {
        const agent = isClaudeDesktop(req, await readAgentKeys(env).catch(() => ({})))
          ? "claude"
          : url.searchParams.get("agent") || "openai";
        const models = withAliases(await provider.listModels(), agent);
        const listed = models.map((model) => ({
          ...model,
          id: agent === "claude" ? model.alias : model.id,
          name: model.name,
          real_id: model.id
        }));
        json(res, 200, modelList(listed));
        return;
      }

      // Claude Desktop counts a prompt before sending it; WorkBuddy's
      // OpenAI-shaped upstream has no counting endpoint, so answer with
      // the same rough estimate magpie falls back to.
      if (req.method === "POST" && url.pathname === "/v1/messages/count_tokens") {
        const body = await readJSONBody(req);
        json(res, 200, { input_tokens: estimateTokens(body) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const body = await readJSONBody(req);
        if (!body || typeof body !== "object" || typeof body.model !== "string") {
          errorJSON(res, 400, "model is required");
          return;
        }
        if (!Array.isArray(body.messages)) {
          errorJSON(res, 400, "messages must be an array");
          return;
        }
        if (Array.isArray(body.tools) && body.tools.some((tool) => !tool || typeof tool !== "object")) {
          errorJSON(res, 400, "each tool must be an object");
          return;
        }
        const requested = body.model;
        // The allowlist lives in the provider's listModels(), so a model the
        // user has not added is absent here; refuse it instead of forwarding
        // a request the gate was meant to stop.
        // The model decides which account serves the request, not the route:
        // several accounts of different providers can be live at once, and a
        // shared id is disambiguated by its provider prefix in the merged
        // catalogue. A model the allowlist does not serve is refused before
        // anything is sent.
        const resolved = typeof provider.resolveModel === "function"
          ? await provider.resolveModel(requested)
          : null;
        let servingProvider = provider;
        if (resolved) {
          if (!resolved.known) {
            errorJSON(
              res,
              400,
              `model ${requested} is not enabled for agents; add it on Lane's 模型 page first`,
              "invalid_request_error"
            );
            return;
          }
          servingProvider = resolved.providerInstance;
          body.model = resolved.id;
        } else {
          const mapped = await servedModel(provider, requested, "openai");
          if (!mapped.known) {
            errorJSON(
              res,
              400,
              `model ${requested} is not enabled for agents; add it on Lane's 模型 page first`,
              "invalid_request_error"
            );
            return;
          }
          body.model = mapped.id;
        }
        // A client that sends a request Lane cannot satisfy in one piece
        // (a body over the limit, a shape the upstream refuses) is easier to
        // help when the body that actually arrived is on record.
        if (process.env.LANE_TRACE_REQUEST === "1") {
          // Trace is a debugging aid, never a copy of the prompt: one-way mask
          // credentials and personal data before they can reach the log file.
          console.error(`chat request from ${req.socket.remoteAddress}: ${redactForLog(JSON.stringify(body)).slice(0, 2000)}`);
        }
        const meta = await modelMeta(servingProvider, body.model, resolved?.accountId);
        // The failover callbacks for relay's loop: the next same-provider
        // account serving the same model, skipping accounts still cooling
        // down from a failure this session already saw; then, once no account
        // is left, another model of the same provider the user added. Built
        // here, after the gate — the allowlist refusal comes first, always.
        const failover = resolved?.known ? accountFailover(provider, resolved.id) : null;
        const fallbackModel = modelFallback({ provider, resolved, chat: body, env });
        await proxyChat(res, servingProvider, body, {
          control,
          agent: isLaneConsole(req) ? "lane" : isDsh(req) ? "dsh" : isVscode(req) ? "vscode" : "openai",
          requested,
          endpoint: url.pathname,
          model: body.model,
          // The account that actually serves this model, not the route: with
          // several accounts live, the journal's cost belongs to the payer.
          accountId: resolved?.accountId || await activeAccountId(provider),
          rate: meta.rate,
          contextWindow: meta.contextWindow,
          conversation: conversationOf(body, req.headers),
          failover,
          fallbackModel,
          ...projectFields(projectOf(body, req.headers))
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/backend-api/codex/models") {
        const models = await provider.listModels();
        json(res, 200, { data: models.map((model) => ({ id: model.id, name: model.name })) });
        return;
      }

      if (
        req.method === "POST" &&
        (url.pathname === "/v1/responses" || url.pathname === "/backend-api/codex/responses")
      ) {
        const body = await readJSONBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          errorJSON(res, 400, "body must be a JSON object");
          return;
        }
        const requested = body.model || "hy3";
        // Same rule as /v1/messages: a non-string model cannot name one, and
        // resolving it died as a 500; a missing input reached the upstream as
        // an empty conversation and came back as a hollow "completed" answer.
        if (typeof requested !== "string") {
          errorJSON(res, 400, "model must be a string");
          return;
        }
        if (typeof body.input !== "string" && !Array.isArray(body.input)) {
          errorJSON(res, 400, "input must be a string or an array");
          return;
        }
        if (Array.isArray(body.tools) && body.tools.some((tool) => !tool || typeof tool !== "object")) {
          errorJSON(res, 400, "each tool must be an object");
          return;
        }
        const mappedCodex = await servedModel(provider, requested, "codex");
        if (!mappedCodex.known) {
          errorJSON(
            res,
            400,
            `model ${requested} is not enabled for agents; add it on Lane's 模型 page first`,
            "invalid_request_error"
          );
          return;
        }
        body.model = mappedCodex.id;
        // Same rule as the OpenAI and Anthropic paths: send on the account
        // that owns the model, not on the route — and resolve before the
        // conversion, so the body the upstream receives carries its own id
        // rather than Lane's `trae:` prefix.
        const servedCodex = typeof provider.resolveModel === "function"
          ? await provider.resolveModel(body.model)
          : null;
        const servingCodex = servedCodex?.known ? servedCodex.providerInstance : provider;
        if (servedCodex?.known) body.model = servedCodex.id;
        const failover = servedCodex?.known ? accountFailover(provider, servedCodex.id) : null;
        const chat = responsesToChat(body);
        const id = randomUUID().replaceAll("-", "");
        const meta = await modelMeta(servingCodex, body.model, servedCodex?.accountId);
        const record = control?.journal.start({
          agent: "codex",
          endpoint: url.pathname,
          requestedModel: requested,
          model: body.model,
          accountId: servedCodex?.accountId || await activeAccountId(provider),
          rate: meta.rate,
          contextWindow: meta.contextWindow,
          conversation: conversationOf(body, req.headers),
          ...projectFields(projectOf(body, req.headers))
        });
        // The model the client's answer names: the one asked for, until a
        // fallback model takes the request over.
        const answered = { model: body.model };
        await proxyProtocol(res, servingCodex, chat, {
          id,
          record,
          control,
          requested,
          served: answered,
          failover,
          fallbackModel: modelFallback({ provider, resolved: servedCodex, chat, env }),
          accountId: servedCodex?.accountId || "",
          model: body.model,
          stream: isStreamRequest(body),
          convert: (payload) => chatToResponses(payload, answered.model, `resp_${id}`),
          gather: (text, state) => responsesObjectFromStream(text, state, answered.model),
          streamConvert: (text, state) => responsesStreamFromChat(text, state, answered.model),
          streamError: responsesStreamError,
          finish: (state) => responsesStreamEnd(state, answered.model)
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/messages") {
        const body = await readJSONBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          errorJSON(res, 400, "body must be a JSON object");
          return;
        }
        if (!Array.isArray(body.messages)) {
          errorJSON(res, 400, "messages must be an array");
          return;
        }
        const requested = body.model || "hy3";
        // A model that is not a string cannot name a model; resolved anyway
        // it used to die inside resolveModel as a 500 that reads as a
        // gateway bug rather than the client's malformed request it is.
        if (typeof requested !== "string") {
          errorJSON(res, 400, "model must be a string");
          return;
        }
        // A null entry used to die in the converter as a 500; every message
        // must at least be an object for the protocol to make sense of it.
        if (body.messages.some((message) => !message || typeof message !== "object")) {
          errorJSON(res, 400, "each message must be an object");
          return;
        }
        // A content array is a list of parts; a null or scalar entry used to
        // reach the converter and become a 500 that blamed Lane for the
        // client's malformed body.
        if (body.messages.some((message) => Array.isArray(message.content)
          && message.content.some((part) => !part || typeof part !== "object"))) {
          errorJSON(res, 400, "each content part must be an object");
          return;
        }
        if (Array.isArray(body.tools) && body.tools.some((tool) => !tool || typeof tool !== "object")) {
          errorJSON(res, 400, "each tool must be an object");
          return;
        }
        const models = withAliases(await provider.listModels(), "claude");
        body.model = resolveModel(requested, models, "claude");
        // Claude Desktop keeps the chosen model in the conversation, so a
        // switch to an account on the other WorkBuddy site leaves it asking
        // for a model this catalogue no longer has. Forwarded as-is, the
        // upstream answers 11102 in its own words, which reads as a broken
        // gateway. Name the real cause instead, and say how to recover.
        if (isLaneAlias(requested) && !servesRow(models, body.model)) {
          errorJSON(
            res,
            400,
            `model ${requested} belongs to the account Lane was routing before this one; `
            + "pick a model from the current list, or switch back",
            "invalid_request_error"
          );
          return;
        }
        // A model the user has not added is not in the served list; refuse it
        // here rather than forwarding a request the allowlist meant to stop.
        if (!servesRow(models, body.model)) {
          errorJSON(
            res,
            400,
            `model ${requested} is not enabled for agents; add it on Lane's 模型 page first`,
            "invalid_request_error"
          );
          return;
        }
        fitEffort(body, rowFor(models, body.model));
        // The account that owns the model, not the route: several accounts
        // can serve models at once, and a model listed from any of them has
        // to be callable through the same account.
        //
        // Resolved BEFORE the protocol conversion: the converted body carries
        // the model id to the upstream, and an id still wearing Lane's
        // `trae:` prefix is one the upstream refuses with 4001 — which is why
        // only the OpenAI path worked, since that one overwrites `body.model`
        // before sending.
        const served = typeof provider.resolveModel === "function"
          ? await provider.resolveModel(body.model)
          : null;
        const servingProvider = served?.known ? served.providerInstance : provider;
        if (served?.known) body.model = served.id;
        const failover = served?.known ? accountFailover(provider, served.id) : null;
        const chat = anthropicToChat(body);
        const id = randomUUID().replaceAll("-", "");
        const meta = await modelMeta(servingProvider, body.model, served?.accountId);
        const record = control?.journal.start({
          agent: messagesClientAgent(req, await readAgentKeys(env).catch(() => ({}))),
          endpoint: url.pathname,
          requestedModel: requested,
          model: body.model,
          accountId: served?.accountId || await activeAccountId(provider),
          rate: meta.rate,
          contextWindow: meta.contextWindow,
          conversation: conversationOf(body, req.headers),
          ...projectFields(projectOf(body, req.headers))
        });
        // The model the client's answer names: the one asked for, until a
        // fallback model takes the request over.
        const answered = { model: body.model };
        await proxyProtocol(res, servingProvider, chat, {
          id,
          record,
          control,
          requested,
          served: answered,
          failover,
          fallbackModel: modelFallback({ provider, resolved: served, chat, env }),
          accountId: served?.accountId || "",
          model: body.model,
          stream: isStreamRequest(body),
          // A thinking model can stay silent for tens of seconds before its
          // first token; open the Anthropic stream at once and ping while it
          // works, or Claude Desktop hangs up mid-generation.
          open: (state) => anthropicStreamOpen(state, answered.model),
          ping: anthropicStreamPing,
          convert: (payload) => chatToAnthropic(payload, answered.model, `msg_${id}`),
          gather: (text, state) => anthropicMessageFromStream(text, state, answered.model),
          streamConvert: (text, state) => anthropicStreamFromChat(text, state, answered.model),
          streamError: anthropicStreamError,
          finish: (state) => anthropicStreamEnd(state)
        });
        return;
      }

      errorJSON(res, 404, `no route for ${req.method} ${url.pathname}`, "not_found");
    } catch (error) {
      const status = Number(error?.status) || 500;
      if (status >= 500) console.error(redactForLog(error?.stack || error?.message || String(error)));
      // A route that already started streaming has no head left to replace:
      // forcing a JSON error head onto it would throw ERR_HTTP_HEADERS_SENT
      // out of this catch, which nothing catches. The socket goes; the
      // process stays up.
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy();
        return;
      }
      // A provider that cannot name its account (an expired Trae/WorkBuddy
      // sign-in) can fail during model discovery, before proxyChat's own
      // unavailable() path. Keep the same 503/provider_unavailable shape there
      // instead of turning the upstream's auth refusal into a generic 500.
      const providerUnavailable = error?.name === "ProviderUnavailable"
        || /not signed in|signed out|sign in again/i.test(error?.message || "");
      if (providerUnavailable) {
        errorJSON(res, 503, error?.message || "provider unavailable", "provider_unavailable");
        return;
      }
      errorJSON(res, status, error?.message || "internal error", status >= 500 ? "server_error" : "invalid_request_error");
    }
  };
}

async function mappedModel(provider, requested, agent) {
  const models = withAliases(await provider.listModels(), agent);
  return resolveModel(requested, models, agent);
}

/**
 * Whether the provider actually serves this model.
 *
 * The model allowlist is applied inside the provider's own `listModels()`, so
 * a model the user has not added is simply absent from that list. Checking
 * membership here therefore enforces the allowlist without this file knowing
 * anything about where the allowlist lives — and a provider that serves its
 * whole catalogue (the fallback, the tests) keeps working unchanged.
 */
async function servedModel(provider, requested, agent) {
  const models = withAliases(await provider.listModels(), agent);
  const id = resolveModel(requested, models, agent);
  const known = servesRow(models, id);
  return { id, known };
}

/**
 * Membership in the served list, `#suffix` ids included. Two accounts of one
 * provider serving one id fold into a single row with the other accounts
 * recorded on its `sharedWith` — those ids are documented as selectable, so
 * a client pinning one passes the gate and resolveModel routes it to the
 * folded account.
 */
function servesRow(models, id) {
  return models.some((model) => model.id === id)
    || models.some((model) => (model.sharedWith || []).some((entry) => entry.id === id));
}

/** The row a served id names, `#suffix` ids included. */
function rowFor(models, id) {
  return models.find((model) => model.id === id)
    || models.find((model) => (model.sharedWith || []).some((entry) => entry.id === id));
}

// The credit multiple WorkBuddy charges for this model and the context
// window it advertises, kept on the request so a later catalogue change
// cannot rewrite what this request cost or which window it ran in. Missing
// fields stay undefined, which leaves the request uncosted and the window
// unknown rather than invented.
async function modelMeta(provider, id, accountId) {
  try {
    // The account that serves the request, not the route: a model served by
    // a pooled account was looked up against the route account's rows, and
    // its rate and context window came back missing — or, when two accounts
    // list the same id, as the other account's numbers.
    const model = (await provider.listModels(accountId || "")).find((model) => model.id === id);
    return { rate: model?.rate, contextWindow: model?.context };
  } catch {
    return { rate: undefined, contextWindow: undefined };
  }
}

// The account carrying the request, so the journal can attribute its cost to
// the account that paid it. Providers without accounts (the fallback, the
// tests) leave it empty.
async function activeAccountId(provider) {
  if (typeof provider?.activeId !== "function") return "";
  try {
    return (await provider.activeId()) || "";
  } catch {
    return "";
  }
}

/**
 * The account-failover callback for relay's loop: the next same-provider
 * account serving the model the request is on now, skipping accounts still
 * cooling down from a failure this session already saw. The model travels
 * with the call — once a fallback model has taken over, it is the one to
 * move — and `bareId` is the fallback for a caller built before the loop
 * knew that.
 */
function accountFailover(provider, bareId) {
  return async (failedAccountId, model) => nextCandidate(
    cooldowns,
    ((await provider.failoverAccounts?.(failedAccountId, model || bareId)) || []).map((account) => account?.id).filter(Boolean)
  );
}

/**
 * The model-fallback callback for relay's loop (model-fallback.js), or null
 * when the provider has no catalogue to choose from or the request was not
 * resolved through the router. Nothing is read until a quota failure has left
 * no account to take the model: the setting, the served catalogue and a
 * resolution per candidate are all read then, so an ordinary request pays
 * nothing for this.
 *
 * A candidate is served on the account that was refused where that account
 * serves it — the charge stays where the user routed it — and otherwise on
 * the account that owns it. An account cooling from a failure of its own,
 * or a model on an account cooling from a refusal of its allowance, is
 * passed over for the next candidate.
 */
function modelFallback({ provider, resolved, chat, env = process.env }) {
  if (typeof provider?.resolveModel !== "function" || !resolved?.known) return null;
  const refusedId = resolved.model?.id || resolved.id;
  return async ({ accountId, model }) => {
    if ((await readSettings(env).catch(() => ({}))).modelFallback === false) return null;
    const models = await provider.listModels().catch(() => []);
    const candidates = fallbackCandidates({
      models,
      provider: resolved.provider,
      refusedModel: { id: refusedId, bareId: model },
      accountId,
      promptTokens: estimateTokens(chat),
      image: wantsImage(chat)
    });
    for (const row of candidates) {
      const twins = (row.sharedWith || []).filter((entry) => entry && entry.id);
      const asked = [
        ...(row.ownerAccountId === accountId ? [row.id] : []),
        ...twins.filter((entry) => entry.ownerAccountId === accountId).map((entry) => entry.id),
        row.id,
        ...twins.map((entry) => entry.id)
      ];
      const seen = new Set();
      for (const wanted of asked) {
        if (seen.has(wanted)) continue;
        seen.add(wanted);
        const pick = await provider.resolveModel(wanted).catch(() => null);
        if (!pick?.known) continue;
        if (isCooling(cooldowns, pick.accountId)) continue;
        if (isModelCooling(modelCooldowns, pick.accountId, pick.id)) continue;
        const meta = await modelMeta(pick.providerInstance, pick.id, pick.accountId);
        return {
          id: pick.id,
          accountId: pick.accountId,
          provider: pick.providerInstance,
          efforts: Array.isArray(row.efforts) ? row.efforts : [],
          // The served id, as the catalogue lists it and the 模型 page shows it.
          clientId: row.id,
          rate: meta.rate,
          contextWindow: meta.contextWindow
        };
      }
    }
    return null;
  };
}

// Claude Desktop asks how hard to think in output_config.effort; fit the
// level to the model's own so WorkBuddy's upstream never refuses it.
function fitEffort(body, model) {
  const effort = body.output_config?.effort || body.thinking?.effort;
  if (!effort || effort === "none") return;
  const fitted = nearestEffort(effort, model?.efforts);
  if (body.output_config) body.output_config.effort = fitted;
  if (body.thinking?.effort) body.thinking.effort = fitted;
  body.laneEffort = fitted;
}

// Claude Desktop speaks through two runtimes with two different marks. The
// Electron shell sends "Mozilla/... Claude/<version>"; the 3p inference this
// install actually runs goes through the embedded claude-code runtime, whose
// UA is "claude-code/<version>" with "x-service-name: claude-code" beside it
// (read out of the shipped claude.exe after the journal started filing its
// requests under ZCode). Matching either keeps the catalogue Anthropic-shaped
// for whichever runtime asks.
//
// A User-Agent is the weakest of the tells, though: a future shell or a fetch
// that sends none falls straight through to "zcode", which is how Claude's
// requests were filed under the wrong client. The bearer token Lane itself
// wrote into Claude Desktop's gateway profile is the one mark that cannot
// drift: it is part of the connection, and ZCode carries its own key.
function gatewayCredential(req) {
  const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || "").trim());
  if (bearer) return bearer[1].trim();
  const key = req.headers["x-api-key"];
  return typeof key === "string" ? key.trim() : "";
}

/**
 * Which wired agent a data-plane request comes from.
 *
 * Codex carries its credential in the provider table Lane writes
 * (`experimental_bearer_token`), which Codex sends as the request's bearer
 * key. The connector mints that key per install, so a Codex request is
 * identified and checked like every other wired agent.
 */
function dataPlaneAgent(req, url, keys) {
  if (url.pathname.startsWith("/backend-api/codex/")) return "codex";
  if (url.pathname === "/v1/messages") return isClaudeDesktop(req, keys) ? "claude-desktop" : "zcode";
  if (url.pathname === "/v1/responses") return isDsh(req) ? "dsh" : "codex";
  if (isVscode(req)) return "vscode";
  if (isDsh(req)) return "dsh";
  return "openai";
}

/**
 * Whether a data-plane request may spend the signed-in account's credits.
 *
 * Lane's own panel runs in this process, but the marker header it sends is
 * public: on its own it must not grant the data plane. The panel proves it is
 * really Lane by presenting the control token as well — a random secret in an
 * owner-only file in the data directory, which no other local process can
 * read. Every other agent that has a key on file must present its own key.
 *
 * A generic OpenAI-shaped client ("openai") has no connector that can mint a
 * key for it, but it is exactly the shape any local process can produce. Once
 * this install has minted keys for its real agents, an unkeyed generic request
 * is refused rather than left open forever: a machine with no keys at all
 * keeps its previous behaviour so a fresh install can bootstrap. The clients
 * that do have keys are not always identifiable by User-Agent — Claude's
 * model-catalogue refresh, for instance, sends no Claude UA at all — so a
 * generic-shaped request presenting any key Lane minted counts as that agent.
 */
async function dataPlaneAllowed(req, url, env) {
  if (isLaneConsole(req)) {
    const token = await readControlToken(env).catch(() => null);
    return Boolean(token) && tokenMatches(String(req.headers[CONTROL_TOKEN_HEADER] || ""), token);
  }
  let keys;
  try {
    keys = await readAgentKeys(env);
  } catch {
    // A key file that exists but cannot be parsed is not an install without
    // keys: reading it as `{}` used to open every data-plane route. Refuse.
    return false;
  }
  const agent = dataPlaneAgent(req, url, keys);
  if (keys[agent]) {
    return dataPlaneAllowedCredential(gatewayCredential(req), { [agent]: keys[agent] });
  }
  // An agent that has no key of its own keeps its previous behaviour while the
  // compatibility window is open, except the generic route: once any real agent
  // has been keyed, an unkeyed generic client is a stranger. A known key still
  // identifies a wired agent even when the request carries no agent tell.
  if (agent === "openai" && Object.keys(keys).length) {
    return dataPlaneAllowedCredential(gatewayCredential(req), keys);
  }
  // With no key for this agent the only thing that can admit the request is a
  // still-valid legacy window. UA / marker headers are public and prove nothing;
  // what closes the gap is a key the connectors wrote into the client's own
  // config. A Codex connected before the bearer field existed still has no
  // key on file, so it keeps working until it is connected again.
  const settings = await readSettings(env);
  if (dataPlaneLegacyAllowed(settings)) return true;
  // A stored deadline is authoritative: once it has passed, an unkeyed route
  // stays closed even on an install whose key file is gone.
  if (settings.dataPlaneLegacyUntil === null) {
    // No key has been minted on this install at all: nothing here is protected
    // yet, and refusing would strand every client before its first re-connect.
    if (!(await agentKeysExist(env))) return true;
    // Keys exist but no deadline was ever written — a settings file that
    // predates the bounded window. Grant one window now and persist it: the old
    // reader invented `now + 7d` on every call, so this window never lapsed.
    return dataPlaneLegacyAllowed({ dataPlaneLegacyUntil: await startLegacyWindow(env) });
  }
  return false;
}

function isClaudeDesktop(req, keys) {
  const credential = gatewayCredential(req);
  if (credential === CLAUDE_GATEWAY_TOKEN) return true;
  // Once a connector has minted a per-install key the public token above is
  // refused on the data plane, so it can no longer identify Claude either.
  // The key Lane wrote into Claude's gateway profile is just as durable and
  // cannot be presented by ZCode, whose key is different.
  if (credential && keys && credential === keys["claude-desktop"]) return true;
  const ua = String(req.headers["user-agent"] || "");
  if (/^claude-code\//i.test(ua)) return true;
  if (String(req.headers["x-service-name"] || "").toLowerCase() === "claude-code") return true;
  return ua.startsWith("Mozilla/") && ua.includes(" Claude/");
}

// /v1/messages serves two clients: Claude Desktop and ZCode (both speak the
// Anthropic protocol). The journal's source column owes each request to its
// own client, and the Claude Desktop UA is the one reliable tell - the
// Anthropic Messages wire otherwise looks the same from both.
export function messagesClientAgent(req, keys) {
  if (isClaudeDesktop(req, keys)) return "claude-desktop";
  if (isDsh(req)) return "dsh";
  return "zcode";
}

// DeepSeek Harness speaks plain OpenAI chat completions, like any other
// compatible client, and sends no User-Agent of its own - so every request it
// makes used to be journaled as a generic "openai" one. Lane writes a marker
// header into the provider it deploys for the harness, and reads it back
// here. A client that never went through Lane's deploy simply keeps the
// generic attribution.
function isDsh(req) {
  return String(req.headers["x-lane-client"] || "").toLowerCase().trim() === "dsh";
}

// Lane's own 问答 panel speaks to the local gateway like any other client, but
// it is not one of the agents: the journal owes it its own source. The main
// process sets this header on the loopback request; providers build their own
// outbound headers, so it never reaches an upstream.
function isLaneConsole(req) {
  return String(req.headers["x-lane-client"] || "").toLowerCase().trim() === "lane";
}

// VS Code's built-in Chat reaches a Custom Endpoint through its own fetcher
// and announces itself as GitHubCopilotChat/<version>. Its Agents window uses
// the same user-agent family through vscode_agent_host. Neither is a Lane
// extension, so this is the only stable signal the request carries.
function isVscode(req) {
  const ua = String(req.headers["user-agent"] || "").toLowerCase();
  return ua.startsWith("githubcopilotchat/") || ua.startsWith("vscode_agent_host");
}

// CJK text runs close to a token per character, while Latin text runs close
// to four characters per token; splitting the count keeps the estimate from
// reading four times too low for a Chinese prompt.
const CJK_CHARS = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\u31F0-\u31FF\uAC00-\uD7AF]/g;

function estimateTokens(body) {
  const textOf = (content) => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .map((part) => part?.text || part?.content || "")
      .flat()
      .map((value) => (typeof value === "string" ? value : ""))
      .join("");
  };
  const array = (value) => (Array.isArray(value) ? value : []);
  const system = textOf(body?.system);
  const messages = array(body?.messages)
    .map((message) => textOf(message?.content))
    .join("");
  // A client counts tokens before sending; whatever shape it posts, the
  // answer is an estimate for well-formed parts and a number regardless.
  const tools = array(body?.tools)
    .map((tool) => (tool && typeof tool === "object"
      ? `${tool.name || ""}${tool.description || ""}`
      : ""))
    .join("");
  const text = system + messages + tools;
  const cjk = (text.match(CJK_CHARS) || []).length;
  return Math.round(cjk + (text.length - cjk) / 4);
}

async function controlRoute(req, res, url, control, env = process.env) {
  if (!control) {
    errorJSON(res, 404, "control API is not enabled", "not_found");
    return;
  }
  // The control plane carries account operations, agent wiring, MCP
  // registration and the plugin updater, so a loopback address alone is not
  // enough: 127.0.0.1 is machine-wide, and a process running as another
  // Windows user could otherwise reach all of it. A per-data-directory
  // token, read from an owner-only file, is what separates the sessions.
  // The data plane (/v1/*, /healthz) stays open to the local agents that
  // were wired with the public placeholder key.
  const expected = await ensureControlToken(env).catch(() => null);
  // The follower handshake: a window proves it holds the same token before it
  // will forward any control write. It is answered WITHOUT the token, and it
  // proves the gateway in return, so a process that merely claimed the port
  // cannot harvest a window's credential.
  if (req.method === "GET" && url.pathname === HANDSHAKE_PATH) {
    if (!expected) {
      errorJSON(res, 503, "the control plane has no token yet", "not_found");
      return;
    }
    const clientNonce = String(url.searchParams.get("nonce") || "");
    if (!/^[0-9a-f]{32}$/.test(clientNonce)) {
      errorJSON(res, 400, "a handshake needs a 32-hex nonce", "invalid_request_error");
      return;
    }
    const serverNonce = handshakeNonce();
    json(res, 200, {
      name: NAME,
      nonce: serverNonce,
      proof: handshakeProof(expected, clientNonce, serverNonce)
    });
    return;
  }
  if (!expected || !tokenMatches(req.headers[CONTROL_TOKEN_HEADER], expected)) {
    errorJSON(res, 403, "control API requires the local token (x-lane-token); read it from the data directory", "forbidden");
    return;
  }
  try {
    if (req.method === "GET" && url.pathname === "/lane/status") {
      json(res, 200, await control.status());
      return;
    }
    // The 脱敏 page's snapshot when a follower polls the owner. Masked rows
    // only; the reveal path is IPC-only by design, so there is no route here
    // that could return a plaintext value over the socket.
    if (req.method === "GET" && url.pathname === "/lane/redaction") {
      json(res, 200, typeof control.redactionFeed === "function"
        ? control.redactionFeed()
        : { rows: [], total: 0, dropped: 0, max: 0 });
      return;
    }
    if (req.method === "GET" && url.pathname === "/lane/activity") {
      json(res, 200, { data: control.activity() });
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/activity/clear") {
      const body = await readJSONBody(req);
      // `ids` names specific rows; omitting them clears everything before
      // today's midnight.
      const removed = Array.isArray(body?.ids)
        ? control.clearHistory(body.ids)
        : control.clearHistory();
      json(res, 200, { removed });
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/activity/clear-model") {
      const body = await readJSONBody(req);
      json(res, 200, await control.clearModel(String(body?.model || ""), String(body?.range || "today")));
      return;
    }
    if (req.method === "GET" && url.pathname === "/lane/usage") {
      const range = url.searchParams.get("range") || "today";
      // An account id lets the quota card show any account's allowance; the
      // card's switch sends the one the user picked.
      const accountId = url.searchParams.get("account") || "";
      json(res, 200, await control.usage(range, accountId));
      return;
    }
    if (req.method === "GET" && url.pathname === "/lane/accounts") {
      json(res, 200, await control.accounts());
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/sign-in") {
      const body = await readJSONBody(req);
      const result = await control.signIn({ site: body?.site });
      json(res, 200, result);
      return;
    }
    // /lane/accounts/<id>/<action> — the id is a uid, so it is decoded as
    // one path segment rather than split on its punctuation.
    const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (segments[0] === "lane" && segments[1] === "accounts" && segments.length === 4) {
      const [, , id, action] = segments;
      if (req.method !== "POST") {
        errorJSON(res, 405, "use POST for account actions", "invalid_request_error");
        return;
      }
      if (action === "activate") {
        json(res, 200, { account: await control.activate(id) });
        return;
      }
      if (action === "enabled") {
        const body = await readJSONBody(req);
        if (typeof body?.enabled !== "boolean") {
          errorJSON(res, 400, "enabled must be a boolean", "invalid_request_error");
          return;
        }
        json(res, 200, { account: await control.setEnabled(id, body.enabled) });
        return;
      }
      if (action === "routable") {
        const body = await readJSONBody(req);
        if (typeof body?.routable !== "boolean") {
          errorJSON(res, 400, "routable must be a boolean", "invalid_request_error");
          return;
        }
        json(res, 200, { account: await control.setRoutable(id, body.routable) });
        return;
      }
      if (action === "remove") {
        json(res, 200, await control.removeAccount(id));
        return;
      }
      if (action === "checkin") {
        json(res, 200, await control.checkin(id));
        return;
      }
      errorJSON(res, 404, "unknown account action", "not_found");
      return;
    }
    if (req.method === "GET" && url.pathname === "/lane/checkin") {
      json(res, 200, await control.checkinOverview());
      return;
    }

    // ---- MCP & skills ------------------------------------------------------
    if (req.method === "GET" && url.pathname === "/lane/mcp") {
      json(res, 200, { servers: await control.mcpServers(), targets: await control.mcpTargets() });
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/mcp") {
      const body = await readJSONBody(req);
      json(res, 200, await control.mcpUpsert(body || {}));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/mcp/remove") {
      const body = await readJSONBody(req);
      json(res, 200, await control.mcpRemove(String(body?.name || "")));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/mcp/toggle") {
      const body = await readJSONBody(req);
      json(res, 200, await control.mcpToggle(String(body?.name || ""), Boolean(body?.off)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/mcp/agents") {
      const body = await readJSONBody(req);
      json(res, 200, await control.mcpSetAgents(String(body?.name || ""), body?.agents || []));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/mcp/test") {
      const body = await readJSONBody(req);
      json(res, 200, await control.mcpTest(String(body?.name || "")));
      return;
    }
    if (req.method === "GET" && url.pathname === "/lane/skills") {
      json(res, 200, { skills: await control.skillsList() });
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/skills/import") {
      const body = await readJSONBody(req);
      json(res, 200, await control.skillsImport(String(body?.dir || "")));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/skills/remove") {
      const body = await readJSONBody(req);
      json(res, 200, await control.skillsRemove(String(body?.name || "")));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/skills/install") {
      const body = await readJSONBody(req);
      json(res, 200, await control.skillsInstall(String(body?.name || ""), String(body?.agent || "")));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/skills/uninstall") {
      const body = await readJSONBody(req);
      json(res, 200, await control.skillsUninstall(String(body?.name || ""), String(body?.agent || "")));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/checkin") {
      const body = await readJSONBody(req);
      json(res, 200, await control.checkin(String(body?.id || "")));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/checkin/settings") {
      const body = await readJSONBody(req);
      json(res, 200, await control.checkinSettings(body || {}));
      return;
    }
    // The plugin writes are shared-state operations like every other /lane/*
    // write: a follower window forwards here instead of staging into the
    // shared plugin directories and reloading only its own provider, which
    // left the owner serving the old plugin code while both UIs claimed the
    // update had applied.
    if (req.method === "POST" && url.pathname === "/lane/plugins/stage") {
      const body = await readJSONBody(req);
      json(res, 200, await control.pluginStage(String(body?.key || "")));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/plugins/apply") {
      const body = await readJSONBody(req);
      json(res, 200, await control.pluginApply(String(body?.key || "")));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/plugins/rollback") {
      const body = await readJSONBody(req);
      json(res, 200, await control.pluginRollback(String(body?.key || "")));
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/sign-out") {
      json(res, 200, await control.signOut());
      return;
    }
    if (req.method === "POST" && url.pathname.startsWith("/lane/agents/")) {
      const [, , , agent, action] = url.pathname.split("/");
      if (action === "connect") json(res, 200, await control.connect(agent));
      else if (action === "disconnect") json(res, 200, await control.disconnect(agent));
      else errorJSON(res, 404, "unknown agent action", "not_found");
      return;
    }
    if (req.method === "POST" && url.pathname === "/lane/autostart") {
      const body = await readJSONBody(req);
      // Startup options (node/script/desktopExe/env) are desktop-only: they
      // choose which executable runs at logon. The HTTP API is deliberately
      // limited to the on/off bit; an empty object is accepted for old callers.
      const options = body?.options;
      if (options && (typeof options !== "object" || Array.isArray(options) || Object.keys(options).length)) {
        errorJSON(
          res,
          400,
          "autostart options are set from the Lane desktop app, not the HTTP API",
          "invalid_request_error"
        );
        return;
      }
      json(res, 200, await control.autostart(Boolean(body.enabled)));
      return;
    }
    errorJSON(res, 404, "unknown control route", "not_found");
  } catch (error) {
    // A percent-encoded path segment that does not decode is a client error,
    // not a gateway fault worth a stack trace.
    if (error instanceof URIError) {
      errorJSON(res, 400, "malformed percent-encoding in the path", "invalid_request_error");
      return;
    }
    errorJSON(res, Number(error?.status) || 500, error?.message || "control request failed", "control_error");
  }
}

export function createServer(options) {
  return http.createServer(createApp(options));
}
