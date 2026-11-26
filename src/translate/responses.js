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
  if (!content.some((part) => part?.type === "input_image")) return textOf(content);
  return content.map((part) => {
    if (part.type === "input_image") {
      return { type: "image_url", image_url: { url: part.image_url || dataURLOf(part.source) } };
    }
    return { type: "text", text: part.text || "" };
  });
}

export function chatToResponses(payload, model, id) {
  const choice = payload?.choices?.[0];
  const message = choice?.message || {};
  const output = [];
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
    // What the upstream actually answered with. `started` only says a
    // choice-bearing event arrived — a role-only or empty delta sets it — so
    // the relay's empty-answer guard reads this flag instead. Without it an
    // upstream that ends after its role chunk produced a "completed"
    // response with an empty output.
    if (delta.content || delta.tool_calls?.length || choice.finish_reason) {
      state.contentSeen = true;
    }
    if (!state.started) {
      state.started = true;
      // Explicitly false, not left undefined: the relay's guard reads
      // `contentSeen ?? started`, and an undefined flag would fall back to
      // the "started" answer this one exists to correct.
      state.contentSeen = false;
      state.items = [];
      state.nextOutputIndex = 0;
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
    // A delta after response.completed would announce an item the completed
    // response does not carry; the upstream has finished speaking.
    if (state.finished) continue;
    if (delta.content) {
      const message = ensureResponsesMessage(out, state);
      out.push(sseData({
        type: "response.output_text.delta",
        item_id: message.itemId,
        output_index: message.outputIndex,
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
    // state.started: words, tool calls, or a finish decision.
    if (delta.content || delta.tool_calls?.length || choice.finish_reason) {
      state.started = true;
      state.contentSeen = true;
    }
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

function emitResponsesTool(out, state, call) {
  const index = call.index ?? 0;
  state.calls ||= new Map();
  let item = state.calls.get(index);
  if (!item) {
    item = {
      itemId: `fc_${call.id || `${state.id}_${index}`}`,
      callId: call.id || `call_${state.id}_${index}`,
      name: call.function?.name || "tool",
      outputIndex: state.nextOutputIndex++,
      arguments: ""
    };
    state.calls.set(index, item);
    state.items.push({ type: "function_call", value: item });
    out.push(sseData({
      type: "response.output_item.added",
      output_index: item.outputIndex,
      item: {
        id: item.itemId,
        type: "function_call",
        status: "in_progress",
        call_id: item.callId,
        name: item.name,
        arguments: ""
      }
    }));
  }
  if (call.id) item.callId = call.id;
  if (call.function?.name) item.name = call.function.name;
  if (call.function?.arguments) {
    item.arguments += call.function.arguments;
    out.push(sseData({
      type: "response.function_call_arguments.delta",
      item_id: item.itemId,
      output_index: item.outputIndex,
      delta: call.function.arguments
    }));
  }
}

function ensureResponsesMessage(out, state) {
  if (state.message) return state.message;
  state.message = {
    itemId: `msg_${state.id}`,
    outputIndex: state.nextOutputIndex++
  };
  state.items.push({ type: "message", value: state.message });
  out.push(sseData({
    type: "response.output_item.added",
    output_index: state.message.outputIndex,
    item: {
      id: state.message.itemId,
      type: "message",
      role: "assistant",
      status: "in_progress",
      content: []
    }
  }));
  return state.message;
}

function finishResponsesItems(out, state) {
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
