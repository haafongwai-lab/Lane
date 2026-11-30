import { dataURLOf, contentParts, textOf, sseData, parseSSEData } from "./common.js";

export function anthropicToChat(body) {
  const messages = [];
  const system = textOf(body.system);
  if (system) messages.push({ role: "system", content: system });

  for (const message of body.messages || []) {
    if (message.role === "assistant") {
      const text = textOf(message.content);
      const toolCalls = [];
      for (const part of contentParts(message.content)) {
        if (part.type === "tool_use") {
          toolCalls.push({
            id: part.id,
            type: "function",
            function: {
              name: part.name,
              arguments: JSON.stringify(part.input || {})
            }
          });
        }
      }
      const out = { role: "assistant", content: text || null };
      if (toolCalls.length) out.tool_calls = toolCalls;
      messages.push(out);
      continue;
    }

    const parts = contentParts(message.content);
    const toolResults = parts.filter((part) => part.type === "tool_result");
    for (const result of toolResults) {
      messages.push({
        role: "tool",
        tool_call_id: result.tool_use_id,
        content: toolResultContent(result.content)
      });
    }
    const visible = parts.filter((part) => part.type !== "tool_result");
    if (visible.length) {
      if (visible.some((part) => part.type === "image" || part.type === "document")) {
        const content = visible.map((part) => {
          if (part.type === "image") {
            return { type: "image_url", image_url: { url: dataURLOf(part.source) } };
          }
          if (part.type === "document") return { type: "text", text: documentAsText(part) };
          return { type: "text", text: part.text || "" };
        });
        messages.push({ role: "user", content });
      } else {
        messages.push({ role: "user", content: textOf(visible) });
      }
    }
  }

  const out = {
    model: body.model,
    messages,
    stream: Boolean(body.stream)
  };
  if (body.max_tokens) out.max_tokens = body.max_tokens;
  if (body.temperature !== undefined) out.temperature = body.temperature;
  if (body.top_p !== undefined) out.top_p = body.top_p;
  if (body.stop_sequences?.length) out.stop = body.stop_sequences;
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools
      .filter((tool) => tool && typeof tool === "object" && tool.name)
      .map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description || "",
          parameters: tool.input_schema || { type: "object", properties: {} }
        }
      }));
  }
  if (body.tool_choice) out.tool_choice = toolChoice(body.tool_choice);
  const effort = body.laneEffort || body.output_config?.effort || body.thinking?.effort;
  if (effort && effort !== "none") out.reasoning_effort = effort;
  return out;
}

function toolChoice(choice) {
  if (choice.type === "auto") return "auto";
  if (choice.type === "any") return "required";
  if (choice.type === "none") return "none";
  if (choice.type === "tool" && choice.name) {
    return { type: "function", function: { name: choice.name } };
  }
  return "auto";
}

// Anthropic sends PDFs and other files as `document` parts with a base64 or
// URL source. Chat Completions has no document part type, so the closest
// faithful representation is a text part carrying the data URL / reference:
// the upstream at least sees the bytes instead of the empty string a plain
// text part would have produced. An unreadable source gets a named marker
// rather than silently vanishing.
function documentAsText(part) {
  const source = part?.source;
  if (!source || typeof source !== "object") return "[document]";
  if (source.type === "base64" && source.data) {
    const url = dataURLOf(source);
    return source.media_type ? `[document: ${source.media_type}] ${url}` : url;
  }
  if (source.type === "url" && source.url) return `[document] ${source.url}`;
  if (source.type === "text" && source.data) return String(source.data);
  return "[unsupported document source]";
}

// A tool result can carry the screenshot a tool took, not only text; the
// parts the chat shape can carry are forwarded so an image coming back from
// a coding agent is not dropped on the way upstream.
function toolResultContent(content) {
  if (typeof content === "string") return content;
  const parts = contentParts(content);
  if (!parts.some((part) => part?.type === "image")) {
    return textOf(parts);
  }
  return parts.map((part) => {
    if (part.type === "image") {
      return { type: "image_url", image_url: { url: dataURLOf(part.source) } };
    }
    return { type: "text", text: part.text || "" };
  });
}

export function chatToAnthropic(payload, model, id) {
  const choice = payload?.choices?.[0];
  const message = choice?.message || {};
  const content = [];
  if (message.reasoning_content) {
    content.push({ type: "thinking", thinking: message.reasoning_content });
  }
  if (message.content) content.push({ type: "text", text: message.content });
  for (const [position, call] of (message.tool_calls || []).entries()) {
    let input = {};
    try {
      input = JSON.parse(call.function?.arguments || "{}");
    } catch {}
    content.push({
      type: "tool_use",
      // A per-call suffix keeps parallel calls that arrive without ids from
      // colliding: two blocks sharing one id cannot be told apart when the
      // client answers them.
      id: call.id || `toolu_${id}_${position}`,
      name: call.function?.name || "tool",
      input
    });
  }
  if (!content.length) content.push({ type: "text", text: "" });
  return {
    id: id.startsWith("msg_") ? id : `msg_${id}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: anthropicStop(choice?.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: payload?.usage?.prompt_tokens || 0,
      output_tokens: payload?.usage?.completion_tokens || 0
    }
  };
}

function anthropicStop(reason) {
  if (reason === "length") return "max_tokens";
  if (reason === "tool_calls") return "tool_use";
  if (reason === "content_filter") return "refusal";
  return "end_turn";
}

export function anthropicStreamFromChat(chunkText, state, model) {
  const out = [];
  for (const payload of parseSSEData(chunkText)) {
    if (payload.error) {
      throw upstreamStreamError(payload.error);
    }
    if (payload.usage) state.usage = payload.usage;
    const choice = payload.choices?.[0];
    if (!choice) {
      // A usage-only tail is the upstream's last word: it may arrive after
      // the finish frame, and it is the only place the real token counts for
      // this turn live. Withholding the final frame until then keeps the
      // client's message_delta (and the journal) from reporting zero.
      if (state.finishPending && !state.finished && payload.usage) {
        emitAnthropicFinal(out, state);
      }
      continue;
    }
    if (state.finishPending && !state.finished) {
      if (payload.usage) emitAnthropicFinal(out, state);
      continue;
    }
    if (state.finished) continue;
    const delta = choice.delta || {};
    // The first token the client can actually see, as opposed to the stream
    // being open: the journal's firstTextMs means the former. Reasoning is
    // visible in a thinking block, so it counts here too.
    if (delta.content || delta.reasoning_content || delta.tool_calls?.length) {
      state.firstTextAt ??= Date.now();
    }
    // `started` cannot answer "did anything arrive": open() sets it before
    // the first byte so a thinking model cannot time the client out, so a
    // stream that never produces content still reads as started. The relay's
    // empty-answer guard keys off this flag instead.
    if (!state.started) {
      startAnthropic(out, state, model, payload.usage);
    }
    if (delta.content || delta.reasoning_content || delta.tool_calls?.length || choice.finish_reason) {
      state.contentSeen = true;
    }
    // A payload after message_stop would open a new block the protocol has
    // no place for; the stream has said everything it is going to.
    if (state.finished) continue;
    if (delta.reasoning_content) {
      const block = openAnthropicThinking(out, state);
      const event = sseData({
        type: "content_block_delta",
        index: block.index,
        delta: { type: "thinking_delta", thinking: delta.reasoning_content }
      });
      // A tool block still waiting for its id/name holds the ordered start
      // queue; a delta for the text after it must wait too, or the client
      // sees index 1 before content_block_start 0.
      if (block.started) out.push(event);
      else block.deltas.push(event);
    }
    if (delta.content) {
      const block = openAnthropicText(out, state);
      const event = sseData({
        type: "content_block_delta",
        index: block.index,
        delta: { type: "text_delta", text: delta.content }
      });
      if (block.started) out.push(event);
      else block.deltas.push(event);
    }
    for (const call of delta.tool_calls || []) {
      openAnthropicTool(out, state, call);
    }
    if (choice.finish_reason && !state.finishPending && !state.finished) {
      state.stopReason = choice.finish_reason;
      state.finishPending = true;
      // The upstream often sends usage in the same finish frame; in that
      // case there is nothing to wait for. When it does not, the final frame
      // waits for the trailing usage chunk (or anthropicStreamEnd at EOF).
      if (payload.usage) emitAnthropicFinal(out, state);
    }
  }
  return out.join("");
}

/** Emits the single closing message_delta/message_stop pair. */
function emitAnthropicFinal(out, state) {
  if (state.finished) return;
  state.finished = true;
  finishAnthropicBlocks(out, state);
  const reported = state.usage || {};
  const usage = {
    output_tokens: reported.completion_tokens || 0
  };
  // message_start had to go out before the upstream reported anything, so
  // its input_tokens read 0. This final frame is the one place the real
  // count can still reach the client: SDKs merge message_delta's usage into
  // the finished message, which is what the context meter reads. Only sent
  // when the upstream actually reported one.
  const inputTokens = Number(reported.prompt_tokens);
  if (Number.isFinite(inputTokens) && inputTokens > 0) usage.input_tokens = inputTokens;
  out.push(sseData({
    type: "message_delta",
    delta: { stop_reason: anthropicStop(state.stopReason), stop_sequence: null },
    usage
  }));
  out.push(sseData({ type: "message_stop" }));
}

/**
 * Closes a deferred stream once the upstream body is exhausted. The relay
 * calls this after its read loop; a usage tail that never arrived simply
 * leaves the last known usage in place.
 */
export function anthropicStreamEnd(state) {
  const out = [];
  if (!state.started || state.finished) return "";
  emitAnthropicFinal(out, state);
  return out.join("");
}

export function anthropicStreamError(error) {
  const message = typeof error === "string" ? error : error?.message || "upstream stream failed";
  return `event: error\ndata: ${JSON.stringify({
    type: "error",
    error: { type: "api_error", message }
  })}\n\n`;
}

export function anthropicMessageFromStream(chunkText, state, model) {
  const events = parseSSEData(chunkText);
  if (events.some((payload) => !payload.choices && payload?.type === "message")) {
    // A whole Anthropic message came through: that is the answer.
    state.started = true;
    state.contentSeen = true;
    return events.find((payload) => payload?.type === "message");
  }
  const message = {
    id: `msg_${state.id}`,
    type: "message",
    role: "assistant",
    model,
    content: [],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 }
  };
  // An OpenAI-shaped upstream interleaves the deltas of parallel tool calls
  // (call_0, call_1, call_0, …), so blocks are keyed by the call's index and
  // arguments accumulate on their own block — the same bookkeeping the
  // streaming path does — instead of closing whenever the index changes.
  // Blocks appear in the order they first appeared, text included.
  const open = new Map();
  let text = null;
  let thinking = null;
  for (const payload of events) {
    if (payload.error) {
      throw upstreamStreamError(payload.error);
    }
    const choice = payload.choices?.[0];
    // Usage can arrive on a trailing choices-empty chunk, after the finish
    // frame; read it before the choice check or the gathered message and the
    // journal both report zero.
    if (payload.usage) {
      message.usage.input_tokens = payload.usage.prompt_tokens || message.usage.input_tokens;
      message.usage.output_tokens = payload.usage.completion_tokens || message.usage.output_tokens;
      // The raw report lands on the state for the journal: `credit` and the
      // cache fields it carries would not survive the two-field client shape.
      state.usage = payload.usage;
    }
    if (!choice) continue;
    // The same "usable" bar the streaming converter applies via
    // startAnthropic: an answer carries words, reasoning, tool calls, or a
    // finish decision. An event with none of those is a ping, not an answer.
    if (choice.delta?.content || choice.delta?.reasoning_content || choice.delta?.tool_calls?.length || choice.finish_reason) {
      state.started = true;
    }
    const delta = choice.delta || {};
    if (delta.reasoning_content) {
      if (!thinking) {
        thinking = { type: "thinking", thinking: "" };
        message.content.push(thinking);
      }
      thinking.thinking += delta.reasoning_content;
    }
    if (delta.content) {
      if (!text) {
        text = { type: "text", text: "" };
        message.content.push(text);
      }
      text.text += delta.content;
    }
    for (const call of delta.tool_calls || []) {
      const index = call.index ?? 0;
      let block = open.get(index);
      if (!block) {
        block = {
          type: "tool_use",
          id: call.id || `toolu_${state.id}_${index}`,
          name: call.function?.name || "tool",
          input: {}
        };
        open.set(index, block);
        message.content.push(block);
      }
      if (call.id) block.id = call.id;
      if (call.function?.name) block.name = call.function.name;
      block._args = (block._args || "") + (call.function?.arguments || "");
    }
    if (choice.finish_reason) {
      message.stop_reason = anthropicStop(choice.finish_reason);
    }
  }
  for (const block of open.values()) {
    try {
      block.input = JSON.parse(block._args || "{}");
    } catch {
      block.input = {};
    }
    delete block._args;
  }
  if (!message.content.length) message.content.push({ type: "text", text: "" });
  return message;
}

function initAnthropicState(state) {
  state.started = true;
  state.contentSeen = false;
  state.block = -1;
  state.openType = "";
  state.blocks = [];
  state.blockMap = new Map();
  state.nextStart = 0;
  state.textBlock = null;
  state.thinkingBlock = null;
  state.finishPending = false;
  state.stopReason = "end_turn";
}

function anthropicMessageStart(state, model, usage) {
  return sseData({
    type: "message_start",
    message: {
      id: `msg_${state.id}`,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: usage?.prompt_tokens || 0, output_tokens: 0 }
    }
  });
}

/**
 * Opens the stream before the upstream has produced anything.
 *
 * A thinking model can spend 10-20s before its first token, and a client that
 * receives no bytes in that window hangs up. Sending message_start at once
 * gives it a stream to read; the real input-token count still rides on the
 * usage report the journal keeps, and the first delta follows when it comes.
 */
export function anthropicStreamOpen(state, model) {
  if (state.started) return "";
  initAnthropicState(state);
  return anthropicMessageStart(state, model, null);
}

/** A keep-alive frame for the wait before the first token. */
export function anthropicStreamPing() {
  return sseData({ type: "ping" });
}

function startAnthropic(out, state, model, usage) {
  if (state.started) return;
  initAnthropicState(state);
  out.push(anthropicMessageStart(state, model, usage));
}

// Blocks are registered the first time a delta names them, in arrival
// order, and every content_block_start is emitted in strict index order —
// the order Anthropic clients expect. A tool block whose id/name arrive in
// separate deltas waits at the head of the line until both are known; any
// argument deltas that came early are buffered, not lost.
function registerBlock(state, kind, key = null) {
  let block = key == null ? null : state.blockMap.get(key);
  if (block) return block;
  state.block += 1;
  block = { index: state.block, kind, key, ready: kind !== "tool", deltas: [], args: false };
  if (kind === "tool") {
    block.id = "";
    block.name = "";
    state.blockMap.set(key, block);
  }
  state.blocks.push(block);
  return block;
}

// Emit starts for the longest ready prefix of the block list, so a tool
// still waiting for its name cannot make a later block start out of order.
function flushAnthropicStarts(out, state) {
  while (state.nextStart < state.blocks.length) {
    const block = state.blocks[state.nextStart];
    if (!block.ready) break;
    if (!block.started) {
      block.started = true;
      let contentBlock;
      if (block.kind === "text") contentBlock = { type: "text", text: "" };
      else if (block.kind === "thinking") contentBlock = { type: "thinking", thinking: "" };
      else {
        contentBlock = {
          type: "tool_use",
          id: block.id || `toolu_${state.id}_${block.key}`,
          name: block.name || "tool",
          input: {}
        };
      }
      out.push(sseData({ type: "content_block_start", index: block.index, content_block: contentBlock }));
    }
    if (block.deltas.length) {
      out.push(...block.deltas);
      block.deltas = [];
    }
    state.nextStart += 1;
  }
}

function openAnthropicText(out, state) {
  if (state.openType === "text" && state.textBlock) return state.textBlock;
  const block = registerBlock(state, "text");
  state.textBlock = block;
  state.openType = "text";
  flushAnthropicStarts(out, state);
  return block;
}

// A reasoning-only upstream still has an answer to show; a "thinking"
// block keeps it visible to clients that render thought apart from text.
function openAnthropicThinking(out, state) {
  if (state.openType === "thinking" && state.thinkingBlock) return state.thinkingBlock;
  const block = registerBlock(state, "thinking");
  state.thinkingBlock = block;
  state.openType = "thinking";
  flushAnthropicStarts(out, state);
  return block;
}

function openAnthropicTool(out, state, call) {
  const key = call.index ?? 0;
  const block = registerBlock(state, "tool", key);
  if (call.id) block.id = call.id;
  if (call.function?.name) block.name = call.function.name;
  if (block.id && block.name) block.ready = true;
  if (call.function?.arguments) {
    block.args = true;
    const delta = sseData({
      type: "content_block_delta",
      index: block.index,
      delta: { type: "input_json_delta", partial_json: call.function.arguments }
    });
    if (block.started) out.push(delta);
    else block.deltas.push(delta);
  }
  state.openType = "tool";
  flushAnthropicStarts(out, state);
}

function finishAnthropicBlocks(out, state) {
  // No more deltas can arrive: any tool still waiting for an id or name is
  // announced now with its fallback, so the block can be closed.
  for (const block of state.blocks) {
    if (block.kind !== "tool") continue;
    if (!block.ready) block.ready = true;
    if (block.args) continue;
    const emptyArgs = sseData({
      type: "content_block_delta",
      index: block.index,
      delta: { type: "input_json_delta", partial_json: "{}" }
    });
    // A block already started has had its buffered deltas flushed; append
    // the closing "{}" directly. A not-yet-started one queues it for the
    // ordered start flush below.
    if (block.started) out.push(emptyArgs);
    else block.deltas.push(emptyArgs);
  }
  flushAnthropicStarts(out, state);
  for (const block of state.blocks) {
    out.push(sseData({ type: "content_block_stop", index: block.index }));
  }
  state.blocks = [];
  state.blockMap = new Map();
  state.nextStart = 0;
  state.block = -1;
  state.openType = "";
  state.textBlock = null;
  state.thinkingBlock = null;
}

function upstreamStreamError(error) {
  const message = typeof error === "string" ? error : error?.message || "upstream stream failed";
  return Object.assign(new Error(message), { status: 502 });
}
