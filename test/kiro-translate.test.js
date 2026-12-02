import test from "node:test";
import assert from "node:assert/strict";
import {
  chatToMessages, messagesToChat, messagesStreamToChat, messagesStreamEnd, messagesStreamError
} from "../src/translate/kiro.js";

/**
 * The Kiro bridge. Kiro's plugin answers Anthropic Messages only — its loader
 * refuses every path but `/messages` — while Lane's relay speaks OpenAI chat
 * completions to every upstream. These pin both directions of that seam: the
 * request Lane converts in, and the answer converted back out.
 */

const sse = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

test("a chat request becomes a Messages request", () => {
  const messages = chatToMessages({
    model: "claude-sonnet-4.5",
    messages: [
      { role: "system", content: "You are a careful engineer." },
      { role: "user", content: "hi" }
    ],
    max_tokens: 512,
    temperature: 0.2,
    top_p: 0.9,
    stop: ["END"]
  });
  assert.equal(messages.model, "claude-sonnet-4.5");
  // The system prompt is Messages' own top-level field, not a message.
  assert.equal(messages.system, "You are a careful engineer.");
  assert.deepEqual(messages.messages, [{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  assert.equal(messages.max_tokens, 512);
  assert.equal(messages.temperature, 0.2);
  assert.equal(messages.top_p, 0.9);
  assert.deepEqual(messages.stop_sequences, ["END"]);
  // The plugin answers a stream either way and folds it for a plain caller;
  // asking keeps Lane's read loop uniform.
  assert.equal(messages.stream, true);
});

test("several system messages are joined, and a developer message counts as one", () => {
  const messages = chatToMessages({
    model: "auto",
    messages: [
      { role: "system", content: "first" },
      { role: "developer", content: [{ type: "text", text: "second" }] },
      { role: "user", content: "hi" }
    ]
  });
  assert.equal(messages.system, "first\n\nsecond");
  assert.equal(messages.messages.length, 1, "no system message rides in the conversation");
});

test("tool calls and their results keep their pairing", () => {
  const messages = chatToMessages({
    model: "auto",
    messages: [
      { role: "user", content: "read the file" },
      {
        role: "assistant",
        content: "on it",
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"a.txt"}' }
        }]
      },
      { role: "tool", tool_call_id: "call_1", content: "contents" }
    ]
  });
  assert.deepEqual(messages.messages, [
    { role: "user", content: [{ type: "text", text: "read the file" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "on it" },
        { type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.txt" } }
      ]
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: [{ type: "text", text: "contents" }] }] }
  ]);
});

test("a malformed tool argument still leaves the call paired with its result", () => {
  const messages = chatToMessages({
    model: "auto",
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", tool_calls: [{ id: "c1", function: { name: "f", arguments: "{not json" } }] },
      { role: "tool", tool_call_id: "c1", content: "ok" }
    ]
  });
  assert.deepEqual(messages.messages[1].content, [{ type: "tool_use", id: "c1", name: "f", input: {} }]);
  assert.equal(messages.messages[2].content[0].tool_use_id, "c1");
});

test("consecutive same-role turns are merged, because Messages requires alternation", () => {
  const messages = chatToMessages({
    model: "auto",
    messages: [
      { role: "user", content: "one" },
      { role: "user", content: "two" },
      { role: "tool", tool_call_id: "c1", content: "a" },
      { role: "tool", tool_call_id: "c2", content: "b" }
    ]
  });
  assert.equal(messages.messages.length, 1);
  assert.deepEqual(messages.messages[0].content, [
    { type: "text", text: "one" },
    { type: "text", text: "two" },
    { type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "a" }] },
    { type: "tool_result", tool_use_id: "c2", content: [{ type: "text", text: "b" }] }
  ]);
});

test("an image becomes a base64 Messages source, and a remote one stays a URL", () => {
  const messages = chatToMessages({
    model: "auto",
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "what is this" },
        { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
        { type: "image_url", image_url: { url: "https://example.com/a.jpg" } }
      ]
    }]
  });
  assert.deepEqual(messages.messages[0].content, [
    { type: "text", text: "what is this" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
    { type: "image", source: { type: "url", url: "https://example.com/a.jpg" } }
  ]);
});

test("a chat tool becomes a Messages tool, and a chat tool_choice its own", () => {
  const messages = chatToMessages({
    model: "auto",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "f", description: "does f", parameters: { type: "object", properties: { a: { type: "string" } } } } }],
    tool_choice: { type: "function", function: { name: "f" } }
  });
  assert.deepEqual(messages.tools, [{
    name: "f",
    description: "does f",
    input_schema: { type: "object", properties: { a: { type: "string" } } }
  }]);
  assert.deepEqual(messages.tool_choice, { type: "tool", name: "f" });
  assert.deepEqual(chatToMessages({ model: "m", messages: [], tool_choice: "required" }).tool_choice, { type: "any" });
});

test("the thinking effort reaches output_config, and 'none' sends none", () => {
  const on = chatToMessages({ model: "m", messages: [], reasoning_effort: "high" });
  assert.deepEqual(on.output_config, { effort: "high" });
  const off = chatToMessages({ model: "m", messages: [], reasoning_effort: "none" });
  assert.equal(off.output_config, undefined, "Messages says 'do not think' by omitting it");
});

test("a Messages answer becomes a chat completion", () => {
  const chat = messagesToChat({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4.5",
    content: [
      { type: "thinking", thinking: "let me think", signature: "sig" },
      { type: "text", text: "the answer" },
      { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.txt" } }
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 3, credit: 0.01739 }
  });
  assert.equal(chat.object, "chat.completion");
  assert.equal(chat.model, "claude-sonnet-4.5");
  const [choice] = chat.choices;
  assert.equal(choice.finish_reason, "tool_calls");
  assert.equal(choice.message.content, "the answer");
  assert.equal(choice.message.reasoning_content, "let me think");
  assert.deepEqual(choice.message.tool_calls, [{
    id: "toolu_1",
    type: "function",
    function: { name: "read_file", arguments: '{"path":"a.txt"}' }
  }]);
  // Kiro's own metered figure rides along: it is the only cost it reports.
  assert.deepEqual(chat.usage, {
    prompt_tokens: 10,
    completion_tokens: 4,
    total_tokens: 14,
    prompt_tokens_details: { cached_tokens: 3 },
    credit: 0.01739
  });
});

test("a stop reason maps to the finish reason a chat client reads", () => {
  const finish = (reason) => messagesToChat({ content: [{ type: "text", text: "x" }], stop_reason: reason }).choices[0].finish_reason;
  assert.equal(finish("end_turn"), "stop");
  assert.equal(finish("max_tokens"), "length");
  assert.equal(finish("tool_use"), "tool_calls");
  assert.equal(finish("refusal"), "content_filter");
});

test("a Messages stream becomes chat SSE the relay can assemble", () => {
  const state = { id: "", model: "claude-sonnet-4.5", started: false, finished: false, usage: null };
  const text = messagesStreamToChat(sse([
    { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 7 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " there" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" }
  ]), state);
  const frames = text.split("\n\n").filter((frame) => frame.includes("data:")).map((frame) => JSON.parse(frame.slice(frame.indexOf("data:") + 5)));
  assert.equal(frames[0].choices[0].delta.role, "assistant", "the first frame announces the role");
  assert.equal(frames.map((frame) => frame.choices[0].delta.content || "").join(""), "Hello there");
  const last = frames.at(-1);
  assert.equal(last.choices[0].finish_reason, "stop");
  assert.equal(last.usage.completion_tokens, 2);
  assert.equal(state.finished, true);
  assert.equal(state.id, "msg_1");
});

test("a tool call streams as tool_calls deltas keyed by its block", () => {
  const state = { id: "", model: "m", started: false, finished: false, usage: null };
  const text = messagesStreamToChat(sse([
    { type: "message_start", message: { id: "msg_2", usage: { input_tokens: 3 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_9", name: "read_file" } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"a.txt"}' } },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }
  ]), state);
  const frames = text.split("\n\n").filter((frame) => frame.includes("data:")).map((frame) => JSON.parse(frame.slice(frame.indexOf("data:") + 5)));
  const calls = frames.flatMap((frame) => frame.choices[0].delta.tool_calls || []);
  assert.equal(calls[0].id, "toolu_9");
  assert.equal(calls[0].function.name, "read_file");
  assert.equal(calls.map((call) => call.function?.arguments || "").join(""), '{"path":"a.txt"}');
  assert.equal(frames.at(-1).choices[0].finish_reason, "tool_calls");
});

test("thinking streams as reasoning_content", () => {
  const state = { id: "", model: "m", started: false, finished: false, usage: null };
  const text = messagesStreamToChat(sse([
    { type: "message_start", message: { id: "msg_3" } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }
  ]), state);
  assert.match(text, /"reasoning_content":"hmm"/);
});

test("a stream cut before its closing frames is still closed", () => {
  const state = { id: "", model: "m", started: false, finished: false, usage: null };
  messagesStreamToChat(sse([
    { type: "message_start", message: { id: "msg_4" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }
  ]), state);
  assert.equal(state.finished, false);
  const end = messagesStreamEnd(state);
  assert.match(end, /"finish_reason":"stop"/);
  assert.equal(state.finished, true);
  assert.equal(messagesStreamEnd(state), "", "closing twice emits nothing more");
});

test("an upstream error event is raised, not rendered as an empty answer", () => {
  const state = { id: "", model: "m", started: false, finished: false, usage: null };
  assert.throws(
    () => messagesStreamToChat(sse([{ type: "error", error: { type: "api_error", message: "input is too long" } }]), state),
    /input is too long/
  );
  assert.match(messagesStreamError(new Error("boom")), /boom/);
});
