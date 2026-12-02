import { randomUUID } from "node:crypto";
import {
  cooldowns, isQuotaFailure, isModelAllowance, markCooldown, markModelCooldown,
  modelCooldownMs, modelCooldowns
} from "./failover.js";
import { fitFallbackBody } from "./model-fallback.js";
import { json, errorJSON, publicMessage } from "./errors.js";
import { SSEDecoder } from "./translate/stream.js";
import { parseSSEData } from "./translate/common.js";
import { ERROR_KIND, withKind, kindOf } from "./error-kind.js";

/**
 * The upstream side of every protocol: how a provider's answer becomes the
 * client's answer.
 *
 * Three shapes meet here. The OpenAI-compatible path (`proxyChat` →
 * `relayChat`) assembles or forwards chat-completion events; the two
 * protocol paths (`proxyProtocol`, one call site for Anthropic and one for
 * Responses) share a single relay driven by the caller's converters.
 *
 * What the two relays have in common is the rule they were both missing at
 * one point or another: an upstream that answers 200 with nothing usable is
 * a failure, not an empty success. Every branch below that reports
 * "complete" has first established that something arrived.
 */

// The journal keeps two flat fields; projectOf returns an object or null.
export function projectFields(project) {
  return project ? { project: project.id, projectName: project.name } : { project: "", projectName: "" };
}

/**
 * Whether the client asked for a streamed answer.
 *
 * One rule for every route. The OpenAI path read `stream === true` while the
 * Anthropic and Responses paths read `Boolean(stream)`, so the same body
 * (`{"stream": 1}`) came back as JSON on one route and as SSE on another.
 * `"false"` and `0` mean off — a truthiness test would have streamed for the
 * string.
 */
export function isStreamRequest(body) {
  const value = body?.stream;
  return value === true || value === 1 || value === "true";
}

/**
 * The upstream's answer as chat-completion events, whatever shape it arrived
 * in. WorkBuddy itself always streams, but a proxy in between may hand back
 * a 200 with a whole JSON answer, and one answering 200 with garbage used to
 * reach the client as a successful empty message — the worst of both worlds.
 * A lost content-type is survived by sniffing the body for SSE's `data:`
 * lines; JSON is turned into the two events it stands for; anything else is
 * an upstream error, never an empty success.
 */
export async function* upstreamEvents(upstream) {
  const contentType = String(upstream?.headers?.get?.("content-type") || "");
  if (/text\/event-stream/i.test(contentType)) {
    const decoder = new SSEDecoder();
    for await (const chunk of upstream.body || []) {
      yield* parseSSEData(decoder.push(chunk));
    }
    yield* parseSSEData(decoder.finish());
    return;
  }
  const raw = await upstream.text();
  if (isSSE(raw)) {
    const decoder = new SSEDecoder();
    const bytes = new TextEncoder().encode(raw);
    yield* parseSSEData(decoder.push(bytes));
    yield* parseSSEData(decoder.finish());
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(
      new Error(`upstream returned invalid JSON: ${raw.slice(0, 200) || "(empty body)"}`),
      { status: 502 }
    );
  }
  if (parsed?.error) {
    const message = typeof parsed.error === "string"
      ? parsed.error
      : parsed.error.message || "upstream failed";
    throw Object.assign(new Error(message), { status: 502 });
  }
  // An empty choices array used to synthesize a stop below and become a 200
// with an empty assistant message. It is the same "answered nothing" case as
// a missing array, and must fail as one.
  if (
    !Array.isArray(parsed?.choices)
    || !parsed.choices.length
    || !parsed.choices[0]
    || typeof parsed.choices[0] !== "object"
  ) {
    throw Object.assign(
      new Error(`upstream returned a 200 without choices: ${raw.slice(0, 200) || "(empty body)"}`),
      { status: 502 }
    );
  }
  const choice = parsed.choices[0];
  const message = choice.message || null;
  const delta = {};
  if (message?.role) delta.role = message.role;
  if (typeof message?.content === "string") delta.content = message.content;
  if (message?.reasoning_content) delta.reasoning_content = message.reasoning_content;
  if (Array.isArray(message?.tool_calls) && message.tool_calls.length) {
    delta.tool_calls = message.tool_calls.map((call, index) => ({ index, ...call }));
  }
  yield { ...parsed, choices: [{ index: 0, delta, finish_reason: null }] };
  yield { choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason || "stop" }] };
}

/**
 * One automatic retry for the transient upstream failures, before anything
 * reaches the client.
 *
 * The outages this gateway actually sees are short: an upstream that accepts
 * the request and never sends a response head, or a connection that dies
 * mid-handshake, recovering seconds later. The client sees a failure either
 * way — and for an agent a failed turn costs a manual re-send of the whole
 * context. So the header phase gets exactly one second attempt, after a
 * short pause, recorded as attempt 2 on the row.
 *
 * The scope is deliberately narrow: nothing that streamed a byte (both
 * callers retry only the provider.chat() call, before any head), nothing the
 * upstream refused on purpose (4xx is the vendor's answer, a retry would
 * send the same refused request again), and nothing a retry cannot help
 * (client-closed). A 5xx reads as transient trouble and is retried; its body
 * is drained first because a Response's stream locks on read.
 */
const RETRYABLE_MESSAGE = /\b(fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EPIPE|socket hang up)\b|did not answer within/i;

async function chatWithRetry(provider, body, init, { record, journal } = {}) {
  try {
    const upstream = await provider.chat(body, init);
    if (!upstream?.ok && (upstream?.status || 0) >= 500) {
      await upstream.text().catch(() => "");
      throw Object.assign(new Error(`upstream returned ${upstream.status}`), { retryable: true });
    }
    return upstream;
  } catch (error) {
    const retryable = error?.retryable
      || kindOf(error) === ERROR_KIND.upstreamTimeout
      || RETRYABLE_MESSAGE.test(String(error?.message || ""));
    if (!retryable) throw error;
  }
  journal?.note(record?.id, { attempt: 2 });
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  return provider.chat(body, init);
}

/**
 * The failover loop, shared by every relay path: one chat attempt on the
 * resolved account, and on an account-level quota/rate failure (a 429, an
 * exhausted balance — see failover.js for the class) the request moves to the
 * next same-provider account the caller offers. A quota failure never billed
 * the attempt, so switching is not a hidden charge — the old "never retry on
 * another account" rule only ever covered billed failures, which stay put.
 *
 * Once no account is left to take the same model, and the caller offers one,
 * the request goes on to another model of the same provider
 * (`fallbackModel`, model-fallback.js) — the vendor's own advice, "you can
 * switch to the other models" — with the effort fitted to the model that
 * takes it. This is the level magpie's routing groups add, and the order is
 * magpie's: the other accounts, then the fallbacks.
 *
 * The journal record follows the request: accountId and the model are noted
 * forward, the attempt counter grows, and a `failover` or `fallbackModel`
 * note names from → to and the upstream's own reason, so the activity list
 * shows the switch as what it was. The caller's cooldown registries
 * (failover.js) remember what failed — the account, or the one model when
 * the refusal was its allowance alone — and the callbacks consult them.
 *
 * Returns the final upstream Response, the account and the model it actually
 * went out on — the caller must pass THOSE to the usage tail and name in the
 * answer, or the billing read lands on the account or model that never
 * served the request. `switched` is set when a fallback model took over, and
 * carries the model as the client names it. `failoverText` carries the
 * drained error body for the final failure, because the body was already
 * read here and a Response's stream locks on read.
 */
const FAILOVER_MAX_ATTEMPTS = 4;

export async function chatWithFailover(provider, body, init, { accountId, record, journal, failover, fallbackModel }) {
  let current = accountId;
  let currentProvider = provider;
  let currentBody = body;
  let switched = null;
  for (let attempt = 1; ; attempt += 1) {
    const upstream = await chatWithRetry(currentProvider, currentBody, { ...init, accountId: current }, { record, journal });
    if (upstream?.ok) return { upstream, accountId: current, model: currentBody.model, switched };
    const text = await upstream.text().catch(() => "");
    const canMove = attempt < FAILOVER_MAX_ATTEMPTS
      && isQuotaFailure(upstream?.status, text)
      && (typeof failover === "function" || typeof fallbackModel === "function");
    if (!canMove) return { upstream, accountId: current, model: currentBody.model, switched, failoverText: text };
    // A model's own allowance keeps the account serving: cool the model, for
    // as long as the vendor says it is out. Anything else is the account's,
    // and cools the account as before.
    if (isModelAllowance(text)) markModelCooldown(modelCooldowns, current, currentBody.model, Date.now(), modelCooldownMs(text));
    else markCooldown(cooldowns, current);
    // First the accounts: the next same-provider account serving this model,
    // skipping accounts still cooling down from a failure this session saw.
    const next = typeof failover === "function" ? await failover(current, currentBody.model) : null;
    if (next) {
      journal?.note(record?.id, {
        accountId: next,
        attempt: attempt + 1,
        failover: { from: current, to: next, reason: text.slice(0, 200) }
      });
      current = next;
      continue;
    }
    // Then the models: another model of the same provider, served on this
    // account where it can be, so the charge stays where the user put it.
    const alt = typeof fallbackModel === "function"
      ? await fallbackModel({ accountId: current, model: currentBody.model, reason: text, body: currentBody })
      : null;
    if (!alt?.id) return { upstream, accountId: current, model: currentBody.model, switched, failoverText: text };
    const reason = text.slice(0, 200);
    // The head names the model the client asked for; the journal names the one
    // this refusal turned the request away from, which is the one the reason
    // is about — the same one unless a fallback was itself refused in turn.
    switched = { from: body.model, to: alt.clientId || alt.id, reason };
    const refusedModel = currentBody.model;
    currentBody = fitFallbackBody({ ...currentBody, model: alt.id }, alt.efforts);
    current = alt.accountId || current;
    currentProvider = alt.provider || currentProvider;
    journal?.note(record?.id, {
      model: alt.id,
      accountId: current,
      ...(alt.rate !== undefined ? { rate: alt.rate } : {}),
      ...(alt.contextWindow !== undefined ? { contextWindow: alt.contextWindow } : {}),
      attempt: attempt + 1,
      fallbackModel: { from: refusedModel, to: alt.id, reason }
    });
  }
}

/**
 * Tells the client which model was asked for and which answered, when they
 * differ. Set before any head is written, so both the streamed and the plain
 * answer carry them.
 */
function noteSwitchedModel(res, requested, switched) {
  if (!switched || typeof res.setHeader !== "function") return;
  res.setHeader("X-Lane-Model-Requested", String(requested || switched.from));
  res.setHeader("X-Lane-Model-Served", String(switched.to));
}



export async function proxyChat(res, provider, body, options = {}) {
  const record = options.control?.journal.start({
    agent: options.agent || "openai",
    endpoint: options.endpoint || "/v1/chat/completions",
    requestedModel: options.requested || body.model,
    model: body.model,
    accountId: options.accountId,
    rate: options.rate,
    contextWindow: options.contextWindow,
    // The conversation the cache-stall judgement groups by. server.js computes
    // it for this route and handed it over, but this object never carried it
    // to the journal, so every /v1/chat/completions row — the busiest route by
    // far — recorded an empty conversation and the diagnosis fell back to
    // grouping by account+model, where two concurrent chats on one model
    // interrupt each other's stall run. The protocol paths below already pass
    // it through their own journal.start call site.
    conversation: options.conversation || "",
    ...projectFields(options.project)
  });
  // A client that hangs up mid-generation must not keep the upstream running:
  // WorkBuddy bills the whole stream whether anyone reads it or not. The
  // reason carries the kind, because an AbortError on its own cannot tell
  // this apart from the provider's own timeout.
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) {
      abort.abort(withKind(new Error("client closed the connection"), ERROR_KIND.clientClosed));
    }
  });
  try {
    // The account that owns the model travels with the call: with several
    // accounts serving models at once, the provider must send on the one the
    // router resolved, not on whichever account happens to be the route.
    const init = { signal: abort.signal };
    if (options.accountId) init.accountId = options.accountId;
    const { upstream, accountId, model, switched, failoverText } = await chatWithFailover(provider, body, init, {
      accountId: options.accountId,
      record,
      journal: options.control?.journal,
      failover: options.failover,
      fallbackModel: options.fallbackModel
    });
    noteSwitchedModel(res, options.requested, switched);
    // The upstream status is the request's outcome: a chat WorkBuddy refuses
    // arrives here as a Response with ok === false, and recording it as
    // "complete" hid the refusal from the journal and the activity list.
    if (!upstream?.ok) {
      // The body was read inside the failover loop and the text is sent on,
      // because reading a response locks its stream: a second read finds it
      // locked and the client gets nothing at all instead of the error.
      const text = failoverText || `upstream returned ${upstream?.status || "no response"}`;
      options.control?.journal.finish(record?.id, {
        status: "error",
        error: text || `upstream returned ${upstream?.status || "no response"}`
      });
      // The protocol path scrubs local roots out of upstream error text via
      // errorJSON()/publicMessage(); this route wrote the raw body straight
      // back, leaking the data directory or the user's home to the client.
      errorJSON(res, upstream?.status || 502,
        text || `upstream returned ${upstream?.status || "no response"}`,
        "upstream_error");
      return;
    }
    await relayChat(res, upstream, body, {
      control: options.control,
      record,
      // A fallback model's own id when one answered; otherwise what was asked.
      model: switched ? model : options.model,
      // The account this chat billed — the resolved one, or the account the
      // failover loop moved it to. Without it the relay tail invalidates
      // usage for EVERY account, and the next status poll puts a billing
      // read per account on the wire after each request.
      accountId
    });
  } catch (error) {
    options.control?.journal.finish(record?.id, {
      status: "error",
      error: error?.message || "request failed",
      errorKind: kindOf(error)
    });
    // A streamed answer has its head already on the wire; writing a JSON
    // error head now throws ERR_HTTP_HEADERS_SENT from inside this catch,
    // which nothing catches any more. The client gets the failure as a
    // terminal SSE error event instead, and the gateway stays up.
    if (res.headersSent && !res.writableEnded) {
      // Same scrubber as the JSON head above and the protocol path: a late
      // stream failure must not put local paths on the wire either.
      res.write(`data: ${JSON.stringify({
        error: { message: publicMessage(error?.message || "upstream stream failed"), type: "upstream_error" }
      })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    unavailable(res, error);
  }
}

/**
 * The OpenAI-compatible path. WorkBuddy only ever answers with a stream, so
 * the stream is read here: the client's own answer is assembled from it, the
 * tokens are counted, and the parts that are not OpenAI events — the
 * heartbeat comment, for one — never reach a client that would choke on
 * them.
 *
 * A client that asked for a plain answer gets one; a client that asked for a
 * stream gets each event as it arrives, forwarded in the upstream's order —
 * buffering the whole answer first would make the client's first byte arrive
 * only when the generation is over.
 */
export async function relayChat(res, upstream, body, options = {}) {
  const record = options.record;
  const journal = options.control?.journal;
  const wantsStream = isStreamRequest(body);
  const events = [];
  let usage = null;
  let firstText = false;
  let finishReason = null;
  let usable = 0;
  let streamError = null;
  // The message an upstream error event carries, for both answer shapes.
  const errorOf = (event) => {
    if (!event?.error) return null;
    return typeof event.error === "string"
      ? event.error
      : event.error.message || "upstream stream failed";
  };
  // The streamed path forwards the upstream event as-is, but an error event
  // can echo a local path or an Authorization header. Scrub just that field
  // before it reaches the client; the rest of the event is unchanged.
  const scrubbedEvent = (event) => {
    if (!event || typeof event !== "object" || !event.error) return event;
    if (typeof event.error === "string") {
      return { ...event, error: publicMessage(event.error) };
    }
    return {
      ...event,
      error: {
        ...event.error,
        message: publicMessage(event.error.message || "upstream stream failed")
      }
    };
  };
  // An event that carries part of an answer: content, reasoning, tool
  // calls, a finish decision, or the request's own metering. Heartbeats,
  // usage-only pings and `{"choices":[]}` parse cleanly and carry none of
  // those — a stream made only of them answered nothing, and used to be
  // reported as a success with an empty message.
  const usableEvent = (event) => {
    // A usage-only ping is bookkeeping, not an answer. Counting it as usable
    // made an upstream that sent only `{usage}` look like a successful empty
    // completion; usage still rides along when a real event carries it.
    const choice = Array.isArray(event?.choices) ? event.choices[0] : null;
    if (!choice) return false;
    const delta = choice.delta || {};
    const message = choice.message || null;
    return Boolean(
      choice.finish_reason
      || delta.content || delta.reasoning_content || delta.tool_calls?.length
      || message?.content || message?.tool_calls?.length
    );
  };

  // The response head waits: a client that asked for a plain answer gets
  // JSON, and one that asked for a stream gets events, so the head is only
  // written once the shape is known.
  if (wantsStream) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive"
    });
    // The client hanging up must stop the upstream generation too. The
    // caller's abort signal owns that: it is wired to the fetch that produced
    // this body, and aborting it ends the read loop below. A `body.cancel()`
    // here could never work — the for-await below holds the stream's lock, so
    // cancel rejects with "ReadableStream is locked" and the swallowed error
    // made it look like a cancellation that never happened.
  }

  const collect = (event, keep) => {
    if (!event || typeof event !== "object") return;
    if (usableEvent(event)) usable += 1;
    if (event.usage) usage = event.usage;
    const choice = Array.isArray(event.choices) ? event.choices[0] : null;
    if (!choice) return;
    if (choice.finish_reason && !finishReason) finishReason = choice.finish_reason;
    const text = choice.delta?.content ?? choice.message?.content ?? "";
    if (text && !firstText) {
      firstText = true;
      journal?.note(record?.id, { firstTextMs: Date.now() - (record?.startedAt || Date.now()) });
    }
    // Only the assembled-answer path needs the events kept; a streamed one
    // has already sent them.
    if (keep) events.push(event);
  };

  if (wantsStream) {
    for await (const event of upstreamEvents(upstream)) {
      collect(event, false);
      res.write(`data: ${JSON.stringify(scrubbedEvent(event))}\n\n`);
      streamError ||= errorOf(event);
    }
    if (!finishReason && !streamError) {
      // An upstream that ended without a finish_reason would leave a strict
      // client waiting for one; the same ending proxyProtocol synthesizes.
      // Events that parse but answer nothing do not count: synthesizing a
      // stop over them reported a silent upstream as an empty success.
      if (!usable) throw Object.assign(new Error("upstream returned no usable events"), { status: 502 });
      res.write(`data: ${JSON.stringify({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
      })}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
  } else {
    const failUpstream = (event) => {
      const message = errorOf(event);
      if (message) throw Object.assign(new Error(message), { status: 502 });
    };
    for await (const event of upstreamEvents(upstream)) {
      // The streamed path forwards an error event as it arrives; a plain
      // answer assembled here would otherwise read as an empty success.
      failUpstream(event);
      collect(event, true);
    }
    // The same rule the streamed path enforces before synthesizing its
    // ending: nothing usable, nothing to report as success.
    if (!usable) {
      throw Object.assign(new Error("upstream returned no usable events"), { status: 502 });
    }
    // A plain answer is assembled from the same events a streamed one would
    // have carried, so both see the same text — and the same tool calls:
    // the deltas are stitched back together, or a client that asked for
    // tools would receive a bare message and never see the invocation.
    const content = events.map((event) => event.choices?.[0]?.delta?.content || "").join("");
    const reasoning = events.map((event) => event.choices?.[0]?.delta?.reasoning_content || "").join("");
    const finish = events
      .map((event) => event.choices?.[0]?.finish_reason)
      .filter(Boolean)
      .pop() || "stop";
    const calls = new Map();
    for (const event of events) {
      for (const part of event.choices?.[0]?.delta?.tool_calls || []) {
        const index = part.index ?? 0;
        let call = calls.get(index);
        if (!call) {
          call = { id: "", function: { name: "", arguments: "" } };
          calls.set(index, call);
        }
        if (part.id) call.id = part.id;
        if (part.function?.name) call.function.name = part.function.name;
        call.function.arguments += part.function?.arguments || "";
      }
    }
    const message = { role: "assistant", content: calls.size && !content ? null : content };
    if (reasoning) message.reasoning_content = reasoning;
    if (calls.size) {
      message.tool_calls = [...calls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, call]) => ({
          id: call.id || `call_${randomUUID().replaceAll("-", "")}`,
          type: "function",
          function: {
            name: call.function.name || "tool",
            arguments: call.function.arguments || "{}"
          }
        }));
    }
    json(res, 200, {
      id: events[0]?.id || `chatcmpl-${randomUUID().replaceAll("-", "")}`,
      object: "chat.completion",
      created: events[0]?.created || Math.floor(Date.now() / 1000),
      model: events[0]?.model || options.model || body.model,
      choices: [{ index: 0, message, finish_reason: finish }],
      usage: usage || null
    });
  }

  // A stream that carried an upstream error event reached the client as one,
  // but the journal must not call that request complete — the same rule the
  // plain-answer path enforces by failing the assembly.
  if (usage) journal?.usage(record?.id, usage);
  journal?.finish(record?.id, streamError
    ? { status: "error", error: streamError }
    : { status: "complete" });
  options.control?.invalidateUsage?.(options.accountId);
}

/**
 * The Anthropic and Responses paths. Their shapes differ only in the
 * converters the caller supplies, so one relay serves both: streamed answers
 * go through `streamConvert` chunk by chunk, plain ones through `gather`
 * (SSE body) or `convert` (JSON body).
 */
export async function proxyProtocol(res, provider, chat, options) {
  const abort = new AbortController();
  // Hoisted for the catch: whether the answer was already delivered decides
  // how a late abort is recorded.
  let state = null;
  res.on("close", () => {
    if (!res.writableEnded) {
      abort.abort(withKind(new Error("client closed the connection"), ERROR_KIND.clientClosed));
    }
  });
  try {
    state = { id: options.id };
    // Same as the OpenAI path: the account that owns the model travels with
    // the call, or every request would go out on the route account.
    const init = { signal: abort.signal };
    if (options.accountId) init.accountId = options.accountId;
    const { upstream, accountId, model, switched, failoverText } = await chatWithFailover(provider, { ...chat, stream: true }, init, {
      accountId: options.accountId,
      record: options.record,
      journal: options.control?.journal,
      failover: options.failover,
      fallbackModel: options.fallbackModel
    });
    options = { ...options, accountId };
    noteSwitchedModel(res, options.requested, switched);
    // The converters name the model in the client's own answer; a fallback
    // that took over is the one that answered, and the answer says so.
    if (switched && options.served) options.served.model = model;
    if (!upstream.ok) {
      const text = failoverText || (await upstream.text().catch(() => "")) || "upstream request failed";
      options.control?.journal.finish(options.record?.id, {
        status: "error",
        error: text || "upstream request failed"
      });
      errorJSON(res, upstream.status, text || "upstream request failed", "upstream_error");
      return;
    }
    if (options.stream) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive"
      });
      // Same rule as the chat path: a client that hangs up cancels the
      // upstream generation instead of paying for the rest of it. The
      // abort signal above does the work — it is the fetch's own signal, and
      // the read loop below stops when it fires. `body.cancel()` here cannot:
      // the for-await holds the stream's lock, so the call rejected with
      // "ReadableStream is locked" and the swallow hid that nothing happened.
      // Open the stream before the first token. A thinking model can take
      // 10-20s to produce one, and a client that hears nothing until then
      // hangs up (Claude Desktop did): it had no message_start to read.
      const opening = options.open?.(state);
      if (opening) res.write(opening);
      // …and keep the socket alive while the model is still working, so an
      // idle-timeout cannot fire between the open and the first delta.
      const pingTimer = options.ping
        ? setInterval(() => {
            if (!res.writableEnded && !res.destroyed) res.write(options.ping());
          }, 5000)
        : null;
      pingTimer?.unref?.();
      const decoder = new SSEDecoder();
      // First *content*, not first byte: heartbeats and usage-only pings are
      // chunks too, and the converters raise firstTextAt only when an answer
      // carries text or a tool call.
      let notedText = false;
      try {
        for await (const chunk of upstream.body || []) {
          const converted = options.streamConvert(decoder.push(chunk), state);
          if (converted) res.write(converted);
          if (!notedText && (state.firstTextAt || (!options.open && state.started)) && options.record) {
            notedText = true;
            options.control?.journal.note(options.record.id, {
              firstTextMs: state.firstTextAt
                ? state.firstTextAt - options.record.startedAt
                : Date.now() - options.record.startedAt
            });
          }
        }
      } finally {
        if (pingTimer) clearInterval(pingTimer);
      }
      const tail = options.streamConvert(decoder.finish(), state);
      if (tail) res.write(tail);
      // "Nothing usable arrived" is about content, not about the stream being
      // open. The Anthropic path opens message_start before the first byte so
      // a thinking model cannot time the client out, which sets `started`;
      // keying the guard off that reported an upstream that sent only
      // heartbeats as a successful empty answer. Converters that track
      // `contentSeen` say whether words, tool calls or a finish decision ever
      // came; the ones that do not still fall back to `started`.
      if (!(state.contentSeen ?? state.started)) {
        throw Object.assign(new Error("upstream returned no usable events"), { status: 502 });
      }
      if (!state.finished) {
        const ending = options.finish(state);
        if (ending) res.write(ending);
      }
      options.control?.journal.usage(options.record?.id, state.usage);
      options.control?.journal.finish(options.record?.id, { status: "complete" });
      options.control?.invalidateUsage?.(options.accountId);
      res.end();
      return;
    }
    const raw = await upstream.text();
    // A plain answer has no per-token timing: the whole body arrived at once.
    // Recording the end of the read as `firstTextMs` labelled the total
    // generation time "first text". Null is the honest answer — the journal's
    // convention for "not measured" — and `durationMs` already carries how
    // long the answer took.
    // A 200 head says nothing about the body: a captive portal or a broken
    // proxy answers 200 with HTML. That is an upstream failure, reported as
    // one, not a syntax error thrown from the conversion.
    if (!isSSE(raw)) {
      try {
        JSON.parse(raw);
      } catch {
        throw Object.assign(
          new Error(`upstream returned invalid JSON: ${raw.slice(0, 200) || "(empty body)"}`),
          { status: 502 }
        );
      }
    }
    let output;
    if (isSSE(raw)) {
      output = options.gather(raw, state);
      // Events that parse but answer nothing (a bare heartbeat, an empty
      // choices array) reach here with nothing started: reporting them as a
      // complete empty message dressed a silent upstream up as a success.
      if (!state.started) {
        throw Object.assign(new Error("upstream returned no usable events"), { status: 502 });
      }
    } else {
      const parsed = JSON.parse(raw);
      if (
        !Array.isArray(parsed?.choices)
        || !parsed.choices.length
        || !parsed.choices[0]
        || typeof parsed.choices[0] !== "object"
      ) {
        throw Object.assign(
          new Error(`upstream returned a 200 without choices: ${raw.slice(0, 200) || "(empty body)"}`),
          { status: 502 }
        );
      }
      state.started = true;
      output = options.convert(parsed);
    }
    // A non-SSE body carries its usage report inside the JSON; the journal
    // reads it from there, so `credit` and the cache fields survive.
    if (!isSSE(raw) && !state.usage) {
      try {
        const upstreamUsage = JSON.parse(raw)?.usage;
        if (upstreamUsage && typeof upstreamUsage === "object") state.usage = upstreamUsage;
      } catch {}
    }
    // The journal reads the upstream's own report — `credit` and the cache
    // fields ride on state.usage when the gather saw them — and falls back
    // to the converted shape's numbers only when no raw report landed.
    options.control?.journal.usage(options.record?.id, state.usage || output.usage);
    options.control?.journal.finish(options.record?.id, { status: "complete" });
    options.control?.invalidateUsage?.(options.accountId);
    json(res, 200, output);
  } catch (error) {
    // The client can close the connection the moment it has the whole answer
    // (reqwest cancels on drop; Codex does this after `response.completed`)
    // while Lane is still waiting for the upstream's trailing bytes. The
    // abort then lands here, after the completed event was already written.
    // That is a delivered answer, not a failure: recording it as one filled
    // the activity list with phantom "客户端断开" failures on every turn.
    if (state && state.started && state.finished) {
      options.control?.journal.usage(options.record?.id, state.usage);
      options.control?.journal.finish(options.record?.id, { status: "complete" });
      options.control?.invalidateUsage?.(options.accountId);
      if (!res.writableEnded) res.end();
      return;
    }
    options.control?.journal.finish(options.record?.id, {
      status: "error",
      error: error?.message || "request failed",
      errorKind: kindOf(error)
    });
    if (res.headersSent) {
      if (!res.writableEnded) {
        // The JSON head path and proxyChat's late-stream path both scrub
        // local roots and echoed credentials; a protocol stream error must
        // not bypass that just because the converter owns the wire shape.
        const safe = Object.assign(
          new Error(publicMessage(error?.message || "upstream stream failed")),
          { status: error?.status, kind: error?.kind }
        );
        const failure = options.streamError?.(safe);
        if (failure) res.write(failure);
        res.end();
      }
      return;
    }
    unavailable(res, error);
  }
}

export function isSSE(text) {
  return /(?:^|\n)data:/.test(text);
}

/**
 * A failure with a status the client can act on keeps it; anything else is
 * rethrown for the top-level handler to report as a gateway error. The
 * distinction matters because a 502 from the upstream used to flatten into a
 * 500, which reads as a Lane bug rather than what the upstream said.
 *
 * A client that closed its own connection gets no response at all — there is
 * nobody left to read it, and writing one only produces a second error on a
 * socket that is already gone.
 */
export function unavailable(res, error) {
  if (error?.kind === ERROR_KIND.clientClosed || kindOf(error) === ERROR_KIND.clientClosed) {
    if (!res.writableEnded) res.end();
    return;
  }
  // The upstream accepted the request and never answered. 504 says exactly
  // that; left to the generic path it became a 500, which blames Lane for
  // the upstream's silence.
  if (kindOf(error) === ERROR_KIND.upstreamTimeout) {
    errorJSON(res, 504, error.message || "upstream did not answer in time", "upstream_timeout");
    return;
  }
  if (
    error?.name === "ProviderUnavailable" ||
    /not signed in|signed out|sign in again/i.test(error?.message || "")
  ) {
    errorJSON(res, 503, error.message, "provider_unavailable");
    return;
  }
  // A failure the upstream itself produced — a refusal, a non-JSON body —
  // keeps its status and its type instead of flattening into a 500 that
  // reads as a gateway bug. The kind is checked as well as the status: an
  // error already classified as the upstream's does not need to carry a
  // number to be reported as one.
  const kind = kindOf(error);
  if (
    Number(error?.status) === 502 ||
    kind === ERROR_KIND.upstreamError ||
    kind === ERROR_KIND.upstreamUnreadable ||
    kind === ERROR_KIND.upstreamStream
  ) {
    errorJSON(res, 502, error.message, "upstream_error");
    return;
  }
  throw error;
}
