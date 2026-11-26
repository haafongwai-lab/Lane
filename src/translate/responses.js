import { textOf, dataURLOf, sseData, parseSSEData } from "./common.js";

export function responsesToChat(body) {
  const messages = [];
  if (body.instructions) messages.push({ role: "system", content: body.instructions });
  const input = body.input;
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    // A turn's parallel calls arrive as neighboring function_call items, but
    // a chat upstream wants them all on one assistant message: a message that
    // declares tool_calls must be followed by the results of those calls and
    // nothing else, or the upstream answers 11148 "tool calls and tool
    // results do not match" once the history is replayed.
    let calls = null;
    const flushCalls = () => {
      if (calls) messages.push(calls);
      calls = null;
    };
    for (const item of input) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "function_call_output") {
        flushCalls();
        messages.push({
          role: "tool",
          tool_call_id: item.call_id,
          // A tool that returns a screenshot sends image parts, not a string.
          // JSON.stringify would turn them into inert JSON text, so the model
          // never sees the picture. Convert the parts the same way a normal
          // user turn's images are; plain strings stay as they were.
          content: toolOutputContent(item.output)
        });
        continue;
      }
      if (item.type === "function_call") {
        calls ||= { role: "assistant", content: null, tool_calls: [] };
        calls.tool_calls.push({
          id: item.call_id || item.id,
          type: "function",
          function: { name: item.name, arguments: item.arguments || "{}" }
        });
        continue;
      }
      if (item.role) {
        const content = responseContent(item.content);
        // The model's own words right after its calls are part of the same
        // turn; they ride the same message so nothing separates the calls
        // from the results that answer them.
        if (item.role === "assistant" && calls && typeof content === "string") {
          calls.content = calls.content ? `${calls.content}\n\n${content}` : content;
          continue;
        }
        flushCalls();
        messages.push({ role: item.role, content });
      }
    }
    flushCalls();
  }
  const out = { model: body.model, messages, stream: Boolean(body.stream) };
  if (body.max_output_tokens) out.max_tokens = body.max_output_tokens;
  if (body.temperature !== undefined) out.temperature = body.temperature;
  if (body.top_p !== undefined) out.top_p = body.top_p;
  if (body.reasoning?.effort) out.reasoning_effort = body.reasoning.effort;
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools
      .filter((tool) => tool && typeof tool === "object" && tool.type === "function" && tool.name)
      .map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description || "",
          parameters: tool.parameters || { type: "object", properties: {} }
        }
      }));
  }
  if (body.tool_choice) out.tool_choice = toolChoice(body.tool_choice);
  return out;
}

// Responses names a function directly ({type: "function", name}); Chat
// Completions nests it. The bare strings mean the same in both. Shapes with
// no Chat Completions spelling (allowed_tools and the rest) degrade to
// "auto" rather than a form the upstream would refuse.
function toolChoice(choice) {
  if (typeof choice === "string") {
    return ["auto", "none", "required"].includes(choice) ? choice : "auto";
  }
  if (choice?.type === "function" && typeof choice.name === "string" && choice.name) {
    return { type: "function", function: { name: choice.name } };
  }
  return "auto";
}

// A function_call_output is usually a string. Some tools (a screenshot, a
// rendered page) instead return content parts with an input_image in them.
// Keep the string case cheap, forward image parts as image_url, and fall back
// to JSON text only for object shapes with no recognizable parts.
function toolOutputContent(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    if (!output.some((part) => part?.type === "input_image")) return textOf(output);
    return output.map((part) => {
      if (part?.type === "input_image") {
        return { type: "image_url", image_url: { url: part.image_url || dataURLOf(part.source) } };
      }
      return { type: "text", text: part?.text || "" };
    });
  }
  return JSON.stringify(output ?? "");
}

function responseContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  if (!content.some((part) => part?.type === "input_image" || part?.type === "input_file")) {
    return textOf(content);
  }
  return content.map((part) => {
    if (part.type === "input_image") {
      return { type: "image_url", image_url: { url: part.image_url || dataURLOf(part.source) } };
    }
    if (part.type === "input_file") return { type: "text", text: fileAsText(part) };
    return { type: "text", text: part.text || "" };
  });
}

// Chat Completions has no file part; the closest shape the upstream takes is
// text, so a PDF/file input is forwarded as a labelled data-URI or reference
// instead of collapsing into the empty string a plain text part produced.
function fileAsText(part) {
  if (typeof part.file_url === "string" && part.file_url) return `[file] ${part.file_url}`;
  if (part.file_id) return `[file id: ${part.file_id}]`;
  // Responses names the inline base64 `file_data` and the filename
  // separately; forward both so the bytes do not vanish.
  if (typeof part.file_data === "string" && part.file_data) {
    const name = part.filename ? ` ${part.filename}` : "";
    const media = part.filename?.endsWith(".pdf") ? "application/pdf" : "application/octet-stream";
    return `[file${name}: ${media};base64,${part.file_data}]`;
  }
  const source = part.source;
  if (source && typeof source === "object") {
    if (source.type === "base64" && source.data) {
      return `[file: ${source.media_type || "application/octet-stream"}] ${dataURLOf(source)}`;
    }
    if (source.type === "url" && source.url) return `[file] ${source.url}`;
  }
  return "[unsupported file input]";
}

export function chatToResponses(payload, model, id) {
  const choice = payload?.choices?.[0];
  const message = choice?.message || {};
  const output = [];
  if (message.reasoning_content) {
    output.push({
      id: `rs_${id}`,
      type: "reasoning",
      status: "completed",
      summary: [{ type: "summary_text", text: message.reasoning_content }]
    });
  }
  if (message.content) {
    output.push({
      id: `msg_${id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: message.content, annotations: [] }]
    });
  }
  // A call the upstream sent without an id gets one of its own: parallel
  // calls sharing the fallback id would come back as results the replay
  // above can't tell apart.
  for (const [index, call] of (message.tool_calls || []).entries()) {
    const callId = call.id || `call_${id}_${index}`;
    output.push({
      id: `fc_${callId}`,
      type: "function_call",
      status: "completed",
      call_id: callId,
      name: call.function?.name || "tool",
      arguments: call.function?.arguments || "{}"
    });
  }
  return {
    id: id.startsWith("resp_") ? id : `resp_${id}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model,
    output,
    output_text: message.content || "",
    usage: {
      input_tokens: payload?.usage?.prompt_tokens || 0,
      output_tokens: payload?.usage?.completion_tokens || 0,
      total_tokens: payload?.usage?.total_tokens || 0
    },
    error: null,
    incomplete_details: null
  };
}

export function responsesStreamFromChat(chunkText, state, model) {
  const out = [];
  // A later call on the same state (the relay's synthesized finish) must
  // reuse the id response.created already announced.
  let responseId = state.responseId || `resp_${state.id}`;
  for (const payload of parseSSEData(chunkText)) {
    if (payload.error) {
      const message = typeof payload.error === "string"
        ? payload.error
        : payload.error.message || "upstream stream failed";
      throw Object.assign(new Error(message), { status: 502 });
    }
    // The raw report rides on the state: `credit` and the cache fields it
    // carries are what the journal records, and the three fields the client
    // shape spells would lose them.
    if (payload.usage) state.usage = payload.usage;
    const choice = payload.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta || {};
    // The id is fixed by response.created and must not move afterwards: the
    // stream already announced it, and a finish chunk (often one Lane
    // synthesizes itself, with no id at all) would otherwise close the
    // response under a different id than it was opened with.
    if (payload.id && !state.started) {
      responseId = payload.id.startsWith("resp_") ? payload.id : `resp_${payload.id}`;
      state.responseId = responseId;
    }
    if (!state.started) {
      state.started = true;
      // Explicitly false, not left undefined: the relay's guard reads
      // `contentSeen ?? started`, and an undefined flag would fall back to
      // the "started" answer this one exists to correct. This initializer
      // must run BEFORE the content check below — setting it afterwards
      // would wipe out a first chunk that already carried content (and no
      // finish_reason), making the relay's empty-answer guard reject a
      // perfectly good answer. Mirrors anthropic.js, which initializes first.
      state.contentSeen = false;
      state.items = [];
      state.nextOutputIndex = 0;
      state.nextAdded = 0;
      out.push(sseData({
        type: "response.created",
        response: {
          id: responseId,
          object: "response",
          status: "in_progress",
          model,
          output: []
        }
      }));
    }
    // What the upstream actually answered with. `started` only says a
    // choice-bearing event arrived — a role-only or empty delta sets it — so
    // the relay's empty-answer guard reads this flag instead. Without it an
    // upstream that ends after its role chunk produced a "completed"
    // response with an empty output.
    if (delta.content || delta.reasoning_content || delta.tool_calls?.length || choice.finish_reason) {
      state.contentSeen = true;
    }
    // A delta after response.completed would announce an item the completed
    // response does not carry; the upstream has finished speaking.
    if (state.finished) continue;
    if (delta.reasoning_content) {
      const reasoning = ensureResponsesReasoning(out, state);
      emitResponsesDelta(out, reasoning, sseData({
        type: "response.reasoning_summary_text.delta",
        item_id: reasoning.value.itemId,
        output_index: reasoning.value.outputIndex,
        summary_index: 0,
        delta: delta.reasoning_content
      }));
      state.reasoning = `${state.reasoning || ""}${delta.reasoning_content}`;
    }
    if (delta.content) {
      const message = ensureResponsesMessage(out, state);
      emitResponsesDelta(out, message, sseData({
        type: "response.output_text.delta",
        item_id: message.value.itemId,
        output_index: message.value.outputIndex,
        content_index: 0,
        delta: delta.content
      }));
      state.text = `${state.text || ""}${delta.content}`;
    }
    for (const call of delta.tool_calls || []) {
      emitResponsesTool(out, state, call);
    }
    if (choice.finish_reason && !state.finished) {
      state.finished = true;
      state.finishReason = choice.finish_reason;
      finishResponsesItems(out, state);
      // The usage an earlier chunk carried must survive a finish chunk that
      // comes without its own numbers.
      out.push(sseData(responseCompleted(state, model, { ...state.usage, ...payload.usage }, responseId)));
    }
  }
  return out.join("");
}

export function responsesStreamError(error) {
  const message = typeof error === "string" ? error : error?.message || "upstream stream failed";
  return sseData({
    type: "error",
    code: "server_error",
    message,
    param: null
  });
}

export function responsesObjectFromStream(chunkText, state, model) {
  const events = parseSSEData(chunkText);
  const whole = events.find((payload) => payload?.object === "response");
  // Even a whole-object passthrough leaves its usage on the state, so the
  // journal's cost hook still sees what the upstream reported.
  if (whole) {
    // A whole response object is the answer.
    state.started = true;
    state.contentSeen = true;
    if (whole.usage && typeof whole.usage === "object") state.usage = whole.usage;
    return whole;
  }
  const output = [];
  let text = "";
  let reasoning = "";
  const calls = new Map();
  let usage = {};
  for (const payload of events) {
    if (payload.error) {
      const message = typeof payload.error === "string"
        ? payload.error
        : payload.error.message || "upstream stream failed";
      throw Object.assign(new Error(message), { status: 502 });
    }
    // The raw report lands on the state for the journal: `credit` and the
    // cache fields it carries would not survive the three-field client shape.
    if (payload.usage) {
      usage = payload.usage;
      state.usage = payload.usage;
    }
    const choice = payload.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta || {};
    // The same "usable" bar the streaming converter applies when it raises
    // state.started: words, reasoning, tool calls, or a finish decision.
    if (delta.content || delta.reasoning_content || delta.tool_calls?.length || choice.finish_reason) {
      state.started = true;
      state.contentSeen = true;
    }
    if (delta.reasoning_content) reasoning += delta.reasoning_content;
    if (delta.content) text += delta.content;
    for (const part of delta.tool_calls || []) {
      const index = part.index ?? 0;
      let call = calls.get(index);
      if (!call) {
        call = {
          id: part.id || `call_${state.id}_${index}`,
          name: part.function?.name || "tool",
          arguments: ""
        };
        calls.set(index, call);
      }
      if (part.id) call.id = part.id;
      if (part.function?.name) call.name = part.function.name;
      call.arguments += part.function?.arguments || "";
    }
    if (choice.finish_reason) usage = payload.usage || usage;
  }
  if (reasoning) {
    output.push({
      id: `rs_${state.id}`,
      type: "reasoning",
      status: "completed",
      summary: [{ type: "summary_text", text: reasoning }]
    });
  }
  if (text) {
    output.push({
      id: `msg_${state.id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }]
    });
  }
  for (const call of calls.values()) {
    output.push({
      id: `fc_${call.id}`,
      type: "function_call",
      status: "completed",
      call_id: call.id,
      name: call.name,
      arguments: call.arguments || "{}"
    });
  }
  return {
    id: `resp_${state.id}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model,
    output,
    output_text: text,
    usage: {
      input_tokens: usage.prompt_tokens || 0,
      output_tokens: usage.completion_tokens || 0,
      total_tokens: usage.total_tokens || 0
    },
    error: null,
    incomplete_details: null
  };
}

// output_item.added freezes the call_id an in-flight function call is keyed
// by; there is no event that revises it. Some upstreams send the id in a
// later delta, so the added event waits until the real id is known (or until
// finish, when a fallback is the best available). Added events are emitted
// in output order so a waiting call cannot let a later item start early.
function addedItem(item) {
  const base = { id: item.itemId, status: "in_progress" };
  if (item.kind === "function_call") {
    return {
      ...base, type: "function_call", call_id: item.callId,
      name: item.name, arguments: ""
    };
  }
  if (item.kind === "reasoning") {
    return { ...base, type: "reasoning", summary: [] };
  }
  return { ...base, type: "message", role: "assistant", content: [] };
}

function flushResponsesAdded(out, state) {
  state.items ||= [];
  while (state.nextAdded < state.items.length) {
    const entry = state.items[state.nextAdded];
    if (!entry.ready) break;
    if (!entry.added) {
      entry.added = true;
      out.push(sseData({
        type: "response.output_item.added",
        output_index: entry.value.outputIndex,
        item: addedItem(entry.value)
      }));
      // Argument deltas that arrived before the real id was known are
      // released now, after the added event that announced the item.
      if (entry.value.pendingDeltas?.length) {
        out.push(...entry.value.pendingDeltas);
        entry.value.pendingDeltas = [];
      }
    }
    state.nextAdded += 1;
  }
}

// A delta for an item whose added event is still waiting on an earlier item
// is buffered, never written early: clients key deltas by an announced
// item_id and output_index.
function emitResponsesDelta(out, entry, delta) {
  if (entry.added) out.push(delta);
  else entry.value.pendingDeltas.push(delta);
}

function emitResponsesTool(out, state, call) {
  const index = call.index ?? 0;
  state.calls ||= new Map();
  let entry = state.calls.get(index);
  if (!entry) {
    const id = call.id || `call_${state.id}_${index}`;
    const item = {
      kind: "function_call",
      itemId: `fc_${id}`,
      callId: id,
      name: call.function?.name || "tool",
      outputIndex: state.nextOutputIndex++,
      arguments: "",
      pendingDeltas: []
    };
    entry = { type: "function_call", value: item, ready: Boolean(call.id) };
    state.calls.set(index, entry);
    state.items.push(entry);
  }
  const item = entry.value;
  if (call.id) {
    item.callId = call.id;
    item.itemId = `fc_${call.id}`;
    entry.ready = true;
  }
  if (call.function?.name) item.name = call.function.name;
  if (call.function?.arguments) {
    item.arguments += call.function.arguments;
    const delta = sseData({
      type: "response.function_call_arguments.delta",
      item_id: item.itemId,
      output_index: item.outputIndex,
      delta: call.function.arguments
    });
    emitResponsesDelta(out, entry, delta);
  }
  flushResponsesAdded(out, state);
}

function ensureResponsesMessage(out, state) {
  if (state.message) return state.message;
  const item = {
    kind: "message",
    itemId: `msg_${state.id}`,
    outputIndex: state.nextOutputIndex++,
    pendingDeltas: []
  };
  state.message = { type: "message", value: item, ready: true };
  state.items.push(state.message);
  flushResponsesAdded(out, state);
  return state.message;
}

function ensureResponsesReasoning(out, state) {
  if (state.reasoningItem) return state.reasoningItem;
  const item = {
    kind: "reasoning",
    itemId: `rs_${state.id}`,
    outputIndex: state.nextOutputIndex++,
    pendingDeltas: []
  };
  state.reasoningItem = { type: "reasoning", value: item, ready: true };
  state.items.push(state.reasoningItem);
  flushResponsesAdded(out, state);
  return state.reasoningItem;
}

function finishResponsesItems(out, state) {
  // A tool that never supplied its id cannot hold back the rest of the
  // output forever; announce it with the best id available at finish.
  for (const entry of state.items || []) entry.ready = true;
  flushResponsesAdded(out, state);
  for (const entry of state.items || []) {
    if (entry.type === "function_call") {
      const call = entry.value;
      out.push(sseData({
        type: "response.function_call_arguments.done",
        item_id: call.itemId,
        output_index: call.outputIndex,
        call_id: call.callId,
        arguments: call.arguments || "{}"
      }));
      out.push(sseData({
        type: "response.output_item.done",
        output_index: call.outputIndex,
        item: {
          id: call.itemId,
          type: "function_call",
          status: "completed",
          call_id: call.callId,
          name: call.name,
          arguments: call.arguments || "{}"
        }
      }));
      continue;
    }
    if (entry.type === "reasoning") {
      const reasoning = entry.value;
      out.push(sseData({
        type: "response.reasoning_summary_text.done",
        item_id: reasoning.itemId,
        output_index: reasoning.outputIndex,
        summary_index: 0,
        text: state.reasoning || ""
      }));
      out.push(sseData({
        type: "response.output_item.done",
        output_index: reasoning.outputIndex,
        item: {
          id: reasoning.itemId,
          type: "reasoning",
          status: "completed",
          summary: [{ type: "summary_text", text: state.reasoning || "" }]
        }
      }));
      continue;
    }
    const message = entry.value;
    out.push(sseData({
      type: "response.output_text.done",
      item_id: message.itemId,
      output_index: message.outputIndex,
      content_index: 0,
      text: state.text || ""
    }));
    out.push(sseData({
      type: "response.output_item.done",
      output_index: message.outputIndex,
      item: {
        id: message.itemId,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: state.text || "", annotations: [] }]
      }
    }));
  }
}

function responseCompleted(state, model, usage, responseId = state.responseId || `resp_${state.id}`) {
  const incomplete = state.finishReason === "length";
  const output = [];
  for (const entry of state.items || []) {
    if (entry.type === "message") {
      const message = entry.value;
      output.push({
        id: message.itemId,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: state.text || "", annotations: [] }]
      });
      continue;
    }
    if (entry.type === "reasoning") {
      const reasoning = entry.value;
      output.push({
        id: reasoning.itemId,
        type: "reasoning",
        status: "completed",
        summary: [{ type: "summary_text", text: state.reasoning || "" }]
      });
      continue;
    }
    const item = entry.value;
    output.push({
      id: item.itemId,
      type: "function_call",
      status: "completed",
      call_id: item.callId,
      name: item.name,
      arguments: item.arguments || "{}"
    });
  }
  return {
    type: incomplete ? "response.incomplete" : "response.completed",
    response: {
      id: responseId,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: incomplete ? "incomplete" : "completed",
      model,
      output,
      output_text: state.text || "",
      error: null,
      incomplete_details: incomplete ? { reason: "max_output_tokens" } : null,
      usage: {
        input_tokens: usage?.prompt_tokens || 0,
        output_tokens: usage?.completion_tokens || 0,
        total_tokens: usage?.total_tokens || 0
      }
    }
  };
}
