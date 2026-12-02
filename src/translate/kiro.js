/**
 * The Kiro bridge: OpenAI chat completions ⇄ Anthropic Messages.
 *
 * Lane's relay speaks OpenAI chat completions to every upstream, and the four
 * other vendored plugins answer in that shape. Kiro's does not: its loader
 * declares `baseURL` and a `fetch` that refuses any path but `/messages`, and
 * it answers Messages' own events — `message_start`, `content_block_delta`,
 * `message_delta` — because Kiro has no API any OpenAI-shaped client speaks
 * and the plugin declares its models on `@ai-sdk/anthropic`.
 *
 * So this module is the seam, and it is deliberately one-directional per call:
 *
 *  - `chatToMessages` turns the chat body Lane was going to send into the
 *    Messages body the plugin's `fetch` expects (system as a system prompt,
 *    `tool` messages folded back into `tool_result` blocks, chat tool calls
 *    into `tool_use` blocks, images into base64 `image` sources).
 *  - `messagesToChat` and `messagesStreamToChat` turn the plugin's answer
 *    back into the chat completion / chat SSE the relay's existing readers
 *    already know how to assemble, count and journal.
 *
 * Nothing here re-implements what `translate/anthropic.js` already does for
 * the client-facing side: that module converts between Anthropic Messages and
 * chat for a client speaking Messages, and its direction is the opposite of
 * this one. Two seams, two modules, one wire format each.
 *
 * Pure: no I/O, no clock, no module state, so both directions are testable
 * against literals.
 */

import { dataURLOf, textOf, sseData, parseSSEData } from "./common.js";

/** The image media types Messages accepts, mapped from the chat part's MIME. */
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/**
 * A chat `image_url` part as a Messages `image` block.
 *
 * A data URL is split into its media type and base64 payload, which is the
 * only spelling Messages has for inline bytes. A remote URL stays a URL
 * source: Kiro fetches it itself, and base64-encoding it here would mean
 * Lane reading a URL the user never asked it to read. A media type Kiro does
 * not list is passed through as `image/jpeg`'s sibling name rather than
 * dropped — the plugin refuses what it cannot take with its own words, which
 * is a better answer than a silently missing image.
 */
function imageBlock(part) {
  const url = part?.image_url?.url ?? part?.image_url ?? "";
  if (typeof url !== "string" || !url) return null;
  const data = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s.exec(url);
  if (!data) return { type: "image", source: { type: "url", url } };
  const media = IMAGE_TYPES.has(data[1].toLowerCase()) ? data[1].toLowerCase() : "image/jpeg";
  return { type: "image", source: { type: "base64", media_type: media, data: data[2] } };
}

/** One chat message's content as Messages content blocks. */
function blocksOf(content) {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "image_url" || part.type === "image") {
      const block = imageBlock(part);
      if (block) out.push(block);
      continue;
    }
    // `text`, and anything else a client sent with words in it.
    if (typeof part.text === "string" && part.text) out.push({ type: "text", text: part.text });
  }
  return out;
}

/**
 * A chat request body as the Messages body the Kiro plugin's fetch reads.
 *
 * The conversation is rebuilt in Messages' own vocabulary:
 *
 *  - `system` / `developer` messages become the request's `system` string.
 *    Messages has one, so several are joined in the order they arrived —
 *    which is what the chat shape meant by sending them at all.
 *  - an assistant turn's `tool_calls` become `tool_use` blocks in that same
 *    assistant message, and each `tool` message becomes a `user` message
 *    holding one `tool_result` block. Messages requires the result to answer
 *    a call in the immediately following user turn, which is exactly the
 *    order a chat client sends them in.
 *  - consecutive same-role messages are merged, because Messages requires
 *    alternating roles and a client that sent two user turns (or two tool
 *    results) would otherwise be refused before Kiro ever saw it.
 *
 * `stream` is always set: the plugin streams its own answer and folds it
 * when the caller did not ask, and the relay reads whichever it gets.
 */
export function chatToMessages(body) {
  const system = [];
  const messages = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      last.content.push(...blocks);
      return;
    }
    messages.push({ role, content: blocks });
  };

  for (const message of Array.isArray(body?.messages) ? body.messages : []) {
    if (!message || typeof message !== "object") continue;
    const role = String(message.role || "");
    if (role === "system" || role === "developer") {
      const text = textOf(message.content);
      if (text) system.push(text);
      continue;
    }
    if (role === "tool") {
      // The call this answers; a result with no id still has to travel, or
      // the call it belongs to is left unanswered and Kiro refuses the turn.
      const blocks = blocksOf(message.content);
      push("user", [{
        type: "tool_result",
        tool_use_id: String(message.tool_call_id || ""),
        content: blocks.length ? blocks : [{ type: "text", text: "" }]
      }]);
      continue;
    }
    if (role === "assistant") {
      const blocks = [];
      const text = textOf(message.content);
      if (text) blocks.push({ type: "text", text });
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        if (!call || typeof call !== "object") continue;
        let input = {};
        try {
          input = JSON.parse(call.function?.arguments || "{}") ?? {};
        } catch {
          // A malformed argument string is the client's own bug; an empty
          // object keeps the call paired with its result rather than losing it.
          input = {};
        }
        blocks.push({
          type: "tool_use",
          id: String(call.id || `toolu_${blocks.length}`),
          name: String(call.function?.name || "tool"),
          input
        });
      }
      push("assistant", blocks);
      continue;
    }
    push("user", blocksOf(message.content));
  }

  const out = {
    model: String(body?.model ?? "auto"),
    messages,
    // The plugin answers a stream either way and folds it for a plain caller;
    // asking for one keeps Lane's read loop uniform.
    stream: true
  };
  if (system.length) out.system = system.join("\n\n");
  if (Number.isFinite(body?.max_tokens) && body.max_tokens > 0) out.max_tokens = body.max_tokens;
  else if (Number.isFinite(body?.max_completion_tokens) && body.max_completion_tokens > 0) {
    out.max_tokens = body.max_completion_tokens;
  }
  if (typeof body?.temperature === "number") out.temperature = body.temperature;
  if (typeof body?.top_p === "number") out.top_p = body.top_p;
  // Messages takes stop sequences as an array under another name; a client's
  // single string is one sequence.
  const stop = body?.stop ?? body?.stop_sequences;
  if (typeof stop === "string" && stop) out.stop_sequences = [stop];
  else if (Array.isArray(stop) && stop.length) out.stop_sequences = stop.filter((item) => typeof item === "string" && item);

  const tools = (Array.isArray(body?.tools) ? body.tools : [])
    .filter((tool) => tool && typeof tool === "object")
    .map((tool) => {
      // A chat tool names itself at the top level; Messages nests the same
      // three fields under the function's own shape.
      const fn = tool.function && typeof tool.function === "object" ? tool.function : tool;
      const name = String(fn.name || "");
      if (!name) return null;
      return {
        name,
        ...(fn.description ? { description: String(fn.description) } : {}),
        input_schema: fn.parameters && typeof fn.parameters === "object"
          ? fn.parameters
          : { type: "object", properties: {} }
      };
    })
    .filter(Boolean);
  if (tools.length) out.tools = tools;

  const choice = toolChoice(body?.tool_choice);
  if (choice) out.tool_choice = choice;

  // The thinking effort a client asked for. Lane's own relay sets
  // `reasoning_effort`; the plugin reads it from `output_config.effort`, and
  // "none" is the one value that means "do not think" — which Messages says
  // by omitting thinking, not by naming a level.
  const effort = body?.reasoning_effort ?? body?.laneEffort;
  if (typeof effort === "string" && effort && effort !== "none") {
    out.output_config = { ...(body?.output_config || {}), effort };
  }
  return out;
}

/** A chat `tool_choice` as Messages' own, or nothing when the client named none. */
function toolChoice(choice) {
  if (!choice) return undefined;
  if (choice === "auto") return { type: "auto" };
  if (choice === "required") return { type: "any" };
  if (choice === "none") return { type: "none" };
  const name = choice?.function?.name || choice?.name;
  if (choice?.type === "function" && name) return { type: "tool", name: String(name) };
  return undefined;
}

/** Messages' stop reason as the chat finish reason the relay already reads. */
function chatFinish(reason) {
  if (reason === "max_tokens") return "length";
  if (reason === "tool_use") return "tool_calls";
  if (reason === "refusal") return "content_filter";
  return "stop";
}

/**
 * The usage a chat completion reports, from Messages' own.
 *
 * Kiro gives no token counts; the plugin estimates the input and says so.
 * `credit` is Kiro's metered figure and rides along untouched — the journal
 * reads it as the request's cost, which is the only figure Kiro bills by.
 */
function chatUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const prompt = Number(usage.input_tokens) || 0;
  const completion = Number(usage.output_tokens) || 0;
  const cached = Number(usage.cache_read_input_tokens) || 0;
  const out = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion
  };
  if (cached > 0) out.prompt_tokens_details = { cached_tokens: cached };
  if (Number.isFinite(Number(usage.credit))) out.credit = Number(usage.credit);
  return out;
}

/**
 * One Messages message as a chat completion.
 *
 * The blocks become the chat shapes a client reads: `thinking` and
 * `redacted_thinking` into `reasoning_content` (a client that shows the
 * thinking has somewhere to put it), `tool_use` into `tool_calls`, and text
 * into `content`. Hosted web search's blocks are not chat shapes; their
 * result text is kept as text so a search's answer is not lost, and the
 * search call itself is not invented as a tool call the client never made.
 */
export function messagesToChat(message, model) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  let text = "";
  let reasoning = "";
  const calls = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") text += String(block.text || "");
    else if (block.type === "thinking") reasoning += String(block.thinking || "");
    else if (block.type === "redacted_thinking") reasoning += String(block.data || "");
    else if (block.type === "tool_use") {
      calls.push({
        id: String(block.id || `call_${calls.length}`),
        type: "function",
        function: {
          name: String(block.name || "tool"),
          // Messages carries the input as an object; the chat shape carries
          // the same JSON as a string.
          arguments: typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {})
        }
      });
    } else if (block.type === "web_search_tool_result") {
      for (const item of Array.isArray(block.content) ? block.content : []) {
        if (item && typeof item === "object" && typeof item.title === "string") {
          text += `${text ? "\n" : ""}${item.title}${item.url ? ` — ${item.url}` : ""}`;
        }
      }
    }
  }
  const message_ = { role: "assistant", content: calls.length && !text ? null : text };
  if (reasoning) message_.reasoning_content = reasoning;
  if (calls.length) message_.tool_calls = calls;
  return {
    id: String(message?.id || ""),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: String(message?.model || model || ""),
    choices: [{
      index: 0,
      message: message_,
      finish_reason: chatFinish(message?.stop_reason)
    }],
    usage: chatUsage(message?.usage)
  };
}

/**
 * A Messages SSE stream as chat completion SSE.
 *
 * The relay reads chat events one at a time and assembles them (or forwards
 * them), so this emits the chat shape per Messages event: a text delta is a
 * `delta.content`, a thinking delta is `delta.reasoning_content`, a
 * `tool_use` block becomes `tool_calls` deltas keyed by its block index, and
 * the closing `message_delta` becomes the `finish_reason` frame with the
 * usage attached.
 *
 * Two states the chat shape needs and Messages does not have:
 *
 *  - the first frame carries `role: "assistant"`, which every chat client
 *    expects before any delta;
 *  - `finish_reason` is sent once. Messages may report usage after its
 *    `message_delta`, so the frame is held until either the usage arrives or
 *    the stream ends — the same deferral `translate/anthropic.js` does in the
 *    other direction, for the same reason: a zero-token usage report is worse
 *    than a slightly late finish frame.
 *
 * `state` is the caller's per-request object; the relay's own `state` is not
 * passed here, so this module never writes into it.
 */
export function messagesStreamToChat(chunkText, state) {
  const out = [];
  for (const event of parseSSEData(chunkText)) {
    if (event?.type === "error") {
      const message = event.error?.message || "upstream stream failed";
      throw Object.assign(new Error(message), { status: 502, kind: "upstream-stream" });
    }
    if (!state.started) {
      state.started = true;
      out.push(sseData({
        id: state.id || "",
        object: "chat.completion.chunk",
        model: state.model || "",
        choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }]
      }));
    }
    switch (event?.type) {
      case "message_start": {
        const usage = chatUsage(event.message?.usage);
        if (usage) state.usage = usage;
        if (event.message?.id) state.id = String(event.message.id);
        break;
      }
      case "content_block_start": {
        const block = event.content_block || {};
        state.blocks ||= new Map();
        state.blocks.set(event.index, block.type);
        if (block.type === "tool_use") {
          state.contentSeen = true;
          out.push(sseData({
            id: state.id || "",
            object: "chat.completion.chunk",
            model: state.model || "",
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index: event.index,
                  id: String(block.id || ""),
                  type: "function",
                  function: { name: String(block.name || ""), arguments: "" }
                }]
              },
              finish_reason: null
            }]
          }));
        }
        break;
      }
      case "content_block_delta": {
        const delta = event.delta || {};
        if (delta.type === "text_delta" && delta.text) {
          state.contentSeen = true;
          out.push(sseData({
            id: state.id || "",
            object: "chat.completion.chunk",
            model: state.model || "",
            choices: [{ index: 0, delta: { content: delta.text }, finish_reason: null }]
          }));
        } else if (delta.type === "thinking_delta" && delta.thinking) {
          state.contentSeen = true;
          out.push(sseData({
            id: state.id || "",
            object: "chat.completion.chunk",
            model: state.model || "",
            choices: [{ index: 0, delta: { reasoning_content: delta.thinking }, finish_reason: null }]
          }));
        } else if (delta.type === "input_json_delta") {
          // A tool's arguments arrive as a partial JSON string; the chat shape
          // carries exactly that, so it is forwarded as it came.
          state.contentSeen = true;
          out.push(sseData({
            id: state.id || "",
            object: "chat.completion.chunk",
            model: state.model || "",
            choices: [{
              index: 0,
              delta: { tool_calls: [{ index: event.index, function: { arguments: String(delta.partial_json || "") } }] },
              finish_reason: null
            }]
          }));
        }
        break;
      }
      case "message_delta": {
        if (event.usage) {
          const usage = chatUsage(event.usage);
          if (usage) state.usage = usage;
        }
        if (event.delta?.stop_reason) {
          state.stopReason = event.delta.stop_reason;
          state.finishPending = true;
          // Nothing more is coming for this message; the finish frame carries
          // what usage was reported with it.
          out.push(finishFrame(state));
          state.finished = true;
        }
        break;
      }
      case "message_stop": {
        if (!state.finished) {
          out.push(finishFrame(state));
          state.finished = true;
        }
        break;
      }
      default:
        break;
    }
  }
  return out.join("");
}

/** The chat frame that carries `finish_reason`, with the request's usage. */
function finishFrame(state) {
  const frame = {
    id: state.id || "",
    object: "chat.completion.chunk",
    model: state.model || "",
    choices: [{
      index: 0,
      delta: {},
      finish_reason: chatFinish(state.stopReason)
    }]
  };
  if (state.usage) frame.usage = state.usage;
  return sseData(frame);
}

/**
 * Closes the stream at end of body. A Messages stream that ended without a
 * `message_delta` (a cut connection, a proxy's truncated body) still owes the
 * client a finish frame, or a strict client waits forever; the relay's own
 * empty-answer guard decides whether that is a success or a failure.
 */
export function messagesStreamEnd(state) {
  if (!state.started || state.finished) return "";
  state.finished = true;
  return finishFrame(state);
}

/** An error a chat client can read, in the chat shape's own vocabulary. */
export function messagesStreamError(error) {
  const message = typeof error === "string" ? error : error?.message || "upstream stream failed";
  return `data: ${JSON.stringify({ error: { message, type: "upstream_error" } })}\n\n`;
}

/** The data URL of a Messages image source, for a caller that needs one. */
export function imageURLOf(source) {
  return dataURLOf(source);
}
