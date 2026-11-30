import test from "node:test";
import assert from "node:assert/strict";
import {
  anthropicToChat,
  chatToAnthropic,
  anthropicStreamFromChat,
  anthropicStreamEnd,
  anthropicStreamOpen,
  anthropicStreamPing,
  anthropicMessageFromStream
} from "../src/translate/anthropic.js";
import {
  responsesToChat,
  chatToResponses,
  responsesStreamFromChat,
  responsesStreamEnd,
  responsesObjectFromStream
} from "../src/translate/responses.js";
import { SSEDecoder } from "../src/translate/stream.js";
import { parseSSEData, sseData } from "../src/translate/common.js";

test("Anthropic messages become Chat Completions messages", () => {
  const out = anthropicToChat({
    model: "auto",
    max_tokens: 100,
    system: "be brief",
    messages: [
      { role: "user", content: [{ type: "text", text: "hello" }] }
    ]
  });
  assert.equal(out.model, "auto");
  assert.equal(out.messages[0].role, "system");
  assert.equal(out.messages[1].content, "hello");
  assert.equal(out.max_tokens, 100);
});

test("Chat Completions become an Anthropic message", () => {
  const out = chatToAnthropic({
    choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 2, completion_tokens: 1 }
  }, "auto", "abc");
  assert.equal(out.type, "message");
  assert.equal(out.content[0].text, "hi");
  assert.equal(out.usage.output_tokens, 1);
});

test("Responses input becomes Chat Completions messages", () => {
  const out = responsesToChat({
    model: "auto",
    instructions: "be brief",
    input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }]
  });
  assert.equal(out.messages[0].role, "system");
  assert.equal(out.messages[1].content, "hello");
});

test("a Responses tool result's image parts are forwarded, not stringified", () => {
  // A screenshot tool returns content parts with an input_image. Serialising
  // them with JSON.stringify turned the picture into inert text the model
  // could never see; forward them like a user turn's images instead.
  const out = responsesToChat({
    model: "auto",
    input: [
      { type: "function_call", call_id: "call_1", name: "shot", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: [
        { type: "input_image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
        { type: "input_text", text: "the screenshot" }
      ] }
    ]
  });
  const tool = out.messages.find((message) => message.role === "tool");
  assert.ok(Array.isArray(tool.content));
  assert.deepEqual(tool.content[0], {
    type: "image_url",
    image_url: { url: "data:image/png;base64,aGk=" }
  });
  assert.equal(tool.content[1].text, "the screenshot");
});

test("Responses requests keep the selected reasoning effort", () => {
  const out = responsesToChat({
    model: "hy3",
    input: "hello",
    reasoning: { effort: "high" }
  });
  assert.equal(out.reasoning_effort, "high");
});

test("Responses tool_choice is spelled the way Chat Completions takes it", () => {
  const named = responsesToChat({
    model: "hy3",
    input: "hi",
    tool_choice: { type: "function", name: "get_weather" }
  });
  assert.deepEqual(named.tool_choice, { type: "function", function: { name: "get_weather" } });

  assert.equal(responsesToChat({ model: "hy3", input: "hi", tool_choice: "required" }).tool_choice, "required");
  assert.equal(responsesToChat({ model: "hy3", input: "hi", tool_choice: "none" }).tool_choice, "none");
  // A shape with no Chat Completions spelling degrades to "auto" rather
  // than being forwarded in a form the upstream refuses.
  assert.equal(
    responsesToChat({
      model: "hy3",
      input: "hi",
      tool_choice: { type: "allowed_tools", mode: "auto", tools: [] }
    }).tool_choice,
    "auto"
  );
});

test("parallel Responses calls replay as one assistant message", () => {
  const out = responsesToChat({
    model: "auto",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "check the project" }] },
      { type: "reasoning", summary: [] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "reading the files" }] },
      { type: "function_call", call_id: "call_00", name: "exec_command", arguments: '{"cmd":"ls"}' },
      { type: "function_call", call_id: "call_01", name: "exec_command", arguments: '{"cmd":"git status"}' },
      { type: "function_call_output", call_id: "call_00", output: "files listed" },
      { type: "function_call_output", call_id: "call_01", output: "clean tree" }
    ]
  });
  assert.deepEqual(out.messages.map((message) => message.role), [
    "user", "assistant", "assistant", "tool", "tool"
  ]);
  assert.deepEqual(
    out.messages[2].tool_calls.map((call) => call.id),
    ["call_00", "call_01"]
  );
  assert.deepEqual(
    out.messages.slice(3).map((message) => message.tool_call_id),
    ["call_00", "call_01"]
  );
});

test("calls of separate turns stay on separate assistant messages", () => {
  const out = responsesToChat({
    model: "auto",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
      { type: "function_call", call_id: "call_a", name: "exec", arguments: "{}" },
      { type: "function_call_output", call_id: "call_a", output: "done" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "again" }] },
      { type: "function_call", call_id: "call_b", name: "exec", arguments: "{}" },
      { type: "function_call_output", call_id: "call_b", output: "done" }
    ]
  });
  const groups = out.messages.filter((message) => message.tool_calls);
  assert.deepEqual(groups.map((message) => message.tool_calls.map((call) => call.id)), [
    ["call_a"], ["call_b"]
  ]);
});

test("Chat Completions calls without ids stay distinct in a Responses object", () => {
  const out = chatToResponses({
    choices: [{
      message: {
        content: null,
        tool_calls: [
          { function: { name: "one", arguments: "{}" } },
          { function: { name: "two", arguments: "{}" } }
        ]
      },
      finish_reason: "tool_calls"
    }]
  }, "auto", "abc");
  assert.deepEqual(out.output.map((item) => item.call_id), ["call_abc_0", "call_abc_1"]);
});

test("Chat Completions become a Responses object", () => {
  const out = chatToResponses({
    choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }
  }, "auto", "abc");
  assert.equal(out.object, "response");
  assert.equal(out.output[0].content[0].text, "hi");
  assert.equal(out.usage.total_tokens, 3);
});

test("SSE decoding survives arbitrary chunk boundaries", () => {
  const decoder = new SSEDecoder();
  const encoder = new TextEncoder();
  assert.equal(decoder.push(encoder.encode("data: {\"a\"")), "");
  // The second piece completes the first event and starts the next; only the
  // completed event is handed out, the partial one stays buffered.
  assert.equal(decoder.push(encoder.encode(":1}\n\ndata: 2\n")), 'data: {"a":1}\n\n');
  // Ending the stream makes the buffered line its own last event.
  assert.equal(decoder.finish(), "data: 2\n\n");
});

const toolStream = [
  'data: {"choices":[{"index":0,"delta":{"content":"checking "}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"exec","arguments":"{\\"cmd\\":"}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"dir\\"}"}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":7,"completion_tokens":5,"total_tokens":12}}',
  "data: [DONE]",
  ""
].join("\n\n");

function sseEvents(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
}

// The relay closes a deferred stream after its read loop. These helpers do
// the same, so a finish frame that carries no usage still produces the final
// message_delta / response.completed the client expects.
function anthropicWire(text, state, model = "auto") {
  return anthropicStreamFromChat(text, state, model) + anthropicStreamEnd(state);
}

function responsesWire(text, state, model = "auto") {
  return responsesStreamFromChat(text, state, model) + responsesStreamEnd(state, model);
}

test("Anthropic stream translates tool calls and closes every block", () => {
  const state = { id: "abc" };
  const events = sseEvents(anthropicWire(toolStream, state, "auto"));
  const starts = events.filter((event) => event.type === "content_block_start");
  assert.deepEqual(starts.map((event) => event.content_block.type), ["text", "tool_use"]);
  assert.equal(starts[1].content_block.id, "call_1");
  assert.equal(starts[1].content_block.name, "exec");
  const args = events
    .filter((event) => event.type === "content_block_delta" && event.delta.type === "input_json_delta")
    .map((event) => event.delta.partial_json)
    .join("");
  assert.equal(args, '{"cmd":"dir"}');
  assert.deepEqual(
    events.filter((event) => event.type === "content_block_stop").map((event) => event.index),
    [0, 1]
  );
  assert.equal(events.at(-1).type, "message_stop");
  assert.deepEqual(state.usage, { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 });
});

test("the Responses id does not change when the finish is synthesized", () => {
  // The upstream names the response, then ends without a finish_reason; the
  // relay synthesizes one in a second converter call. That call used to
  // restart the id at `resp_<lane id>`, so response.completed named a
  // different response than response.created had opened.
  const state = { id: "abc" };
  const head = responsesStreamFromChat(
    'data: {"id":"upstream-1","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
    state, "auto"
  );
  const tail = responsesStreamFromChat(
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    state, "auto"
  ) + responsesStreamEnd(state, "auto");
  const ids = [];
  for (const line of `${head}${tail}`.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const event = JSON.parse(line.slice(6));
    if (event.type === "response.created" || event.type === "response.completed") ids.push(event.response.id);
  }
  assert.deepEqual(ids, ["resp_upstream-1", "resp_upstream-1"]);
});

test("the final usage carries the input count message_start could not know", () => {
  // message_start is sent before the upstream reports anything, so its
  // input_tokens are 0. The message_delta closing the stream is where the
  // real count must arrive; an SDK merges that usage into the finished
  // message, which is what Claude Desktop's context meter reads.
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":98765,"completion_tokens":7,"total_tokens":98772}}',
    ""
  ].join("\n\n");
  const events = sseEvents(anthropicWire(stream, { id: "abc" }, "auto"));
  const delta = events.find((event) => event.type === "message_delta");
  assert.equal(delta.usage.input_tokens, 98765);
  assert.equal(delta.usage.output_tokens, 7);
});

test("Anthropic stream keeps parallel tool calls as separate blocks", () => {
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"one","arguments":"{\\"n\\":1}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","function":{"name":"two","arguments":"{\\"n\\":2}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const events = sseEvents(anthropicWire(stream, { id: "abc" }, "auto"));
  const starts = events.filter(
    (event) => event.type === "content_block_start" && event.content_block.type === "tool_use"
  );
  assert.deepEqual(starts.map((event) => event.content_block.name), ["one", "two"]);
  assert.deepEqual(
    events.filter((event) => event.type === "content_block_stop").map((event) => event.index),
    [0, 1]
  );
});

test("an interleaved parallel tool stream keeps every block's JSON whole", () => {
  // An upstream may interleave the deltas of parallel calls; a block that
  // already closed must never receive another input_json_delta, or a client
  // assembling per index would concatenate two objects.
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"one","arguments":"{\\"n\\":"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","function":{"name":"two","arguments":"{\\"m\\":"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"arguments":"2}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const events = sseEvents(anthropicWire(stream, { id: "abc" }, "auto"));
  for (const stop of events.filter((event) => event.type === "content_block_stop")) {
    const laterDeltas = events
      .slice(events.indexOf(stop) + 1)
      .filter((event) => event.type === "content_block_delta" && event.index === stop.index);
    assert.deepEqual(laterDeltas, [], `block ${stop.index} gets deltas after its stop`);
  }
  // Each block's assembled arguments are the JSON the upstream sent.
  const args = new Map();
  for (const event of events) {
    if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta") {
      args.set(event.index, (args.get(event.index) || "") + event.delta.partial_json);
    }
  }
  assert.equal(args.get(0), '{"n":1}');
  assert.equal(args.get(1), '{"m":2}');
});

test("a tool call that omits its index stays one call", () => {
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"id":"call_x","function":{"name":"exec"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"function":{"arguments":"{\\"cmd\\":\\"ls\\"}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const message = anthropicMessageFromStream(stream, { id: "abc" }, "auto");
  const tools = message.content.filter((block) => block.type === "tool_use");
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "exec");
  assert.deepEqual(tools[0].input, { cmd: "ls" });
});

test("interleaved parallel tool calls stay whole in the non-stream path", () => {
  // The gather path sees the whole stream at once, but it must survive the
  // same interleaving the streaming path already does: index-keyed blocks,
  // not a split that turns one call into broken blocks with empty inputs.
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"one","arguments":"{\\"n\\":"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","function":{"name":"two","arguments":"{\\"m\\":"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"arguments":"2}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const message = anthropicMessageFromStream(stream, { id: "abc" }, "auto");
  const tools = message.content.filter((block) => block.type === "tool_use");
  assert.equal(tools.length, 2);
  assert.deepEqual(tools[0].input, { n: 1 });
  assert.deepEqual(tools[1].input, { m: 2 });
  assert.equal(tools[0].id, "call_a");
  assert.equal(tools[1].id, "call_b");
});

test("chat tool calls without ids keep distinct fallback ids", () => {
  const out = chatToAnthropic({
    choices: [{
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          { type: "function", function: { name: "one", arguments: "{}" } },
          { type: "function", function: { name: "two", arguments: "{}" } }
        ]
      },
      finish_reason: "tool_calls"
    }]
  }, "auto", "msg_abc");
  const [first, second] = out.content;
  assert.notEqual(first.id, second.id, "the client cannot tell two identical ids apart");
  assert.ok(first.id.startsWith("toolu_msg_abc_"));
});

test("a data payload wrapped across two SSE lines arrives as one event", () => {
  // The SSE spec concatenates the data: lines of one event with a newline;
  // wrapped or pretty-printed JSON is one document, not two broken ones.
  const events = parseSSEData('data: {"choices":[{"index":0,\ndata:  "delta":{"content":"hi"}}]}\n\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].choices[0].delta.content, "hi");
});

test("a tool result's image parts are forwarded, not dropped", () => {
  const out = anthropicToChat({
    model: "auto",
    messages: [
      { role: "user", content: "check the screen" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "shot", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
            { type: "text", text: "the screenshot" }
          ] }
        ]
      }
    ]
  });
  const tool = out.messages.find((message) => message.role === "tool");
  assert.ok(Array.isArray(tool.content));
  assert.deepEqual(tool.content[0], {
    type: "image_url",
    image_url: { url: "data:image/png;base64,aGk=" }
  });
  assert.equal(tool.content[1].text, "the screenshot");
});

test("an Anthropic stream says nothing after message_stop", () => {
  // An upstream that keeps talking after its finish_reason would open a new
  // content block after message_stop — a stream no strict client accepts.
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    'data: {"choices":[{"index":0,"delta":{"content":"late"}}]}',
    ""
  ].join("\n\n");
  const events = sseEvents(anthropicWire(stream, { id: "abc" }, "auto"));
  const stopAt = events.findIndex((event) => event.type === "message_stop");
  assert.ok(stopAt >= 0);
  assert.ok(events.slice(stopAt + 1).every((event) => event.type !== "content_block_start"));
  assert.ok(events.slice(stopAt + 1).every((event) => event.type !== "content_block_delta"));
});

test("a Responses stream says nothing after response.completed", () => {
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    'data: {"choices":[{"index":0,"delta":{"content":"late"}}]}',
    ""
  ].join("\n\n");
  const events = sseEvents(responsesWire(stream, { id: "abc" }, "auto"));
  const doneAt = events.findIndex((event) => event.type === "response.completed");
  assert.ok(doneAt >= 0);
  assert.ok(events.slice(doneAt + 1).every((event) => !event.type?.startsWith("response.")));
});

test("Anthropic non-stream request gathers the upstream tool stream", () => {
  const message = anthropicMessageFromStream(toolStream, { id: "abc" }, "auto");
  assert.equal(message.content[0].text, "checking ");
  assert.deepEqual(message.content[1], {
    type: "tool_use",
    id: "call_1",
    name: "exec",
    input: { cmd: "dir" }
  });
  assert.equal(message.stop_reason, "tool_use");
  assert.equal(message.usage.total_tokens, undefined);
  assert.equal(message.usage.output_tokens, 5);
});

test("Responses stream translates tool calls with done events", () => {
  const state = { id: "abc" };
  const events = sseEvents(responsesWire(toolStream, state, "auto"));
  const added = events.find((event) => event.type === "response.output_item.added" && event.item.type === "function_call");
  assert.equal(added.item.call_id, "call_1");
  assert.equal(added.item.name, "exec");
  const deltas = events
    .filter((event) => event.type === "response.function_call_arguments.delta")
    .map((event) => event.delta)
    .join("");
  assert.equal(deltas, '{"cmd":"dir"}');
  assert.ok(events.some((event) => event.type === "response.function_call_arguments.done"));
  assert.ok(events.some((event) => event.type === "response.output_item.done" && event.item.type === "function_call"));
  assert.equal(events.at(-1).type, "response.completed");
  assert.equal(events.at(-1).response.output.length, 2);
  assert.deepEqual(state.usage, { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 });
});

test("Responses stream keeps parallel calls and message indexes after a tool", () => {
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"one","arguments":"{}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"content":"after"}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","function":{"name":"two","arguments":"{}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const events = sseEvents(responsesWire(stream, { id: "abc" }, "auto"));
  const calls = events
    .filter((event) => event.type === "response.output_item.done" && event.item.type === "function_call")
    .map((event) => `${event.output_index}:${event.item.call_id}`);
  assert.deepEqual(calls, ["0:call_a", "2:call_b"]);
  const message = events.find(
    (event) => event.type === "response.output_item.done" && event.item.type === "message"
  );
  assert.equal(message.output_index, 1);
  assert.equal(message.item.content[0].text, "after");
});

test("Responses tool-only stream does not emit an empty message", () => {
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_only","function":{"name":"exec","arguments":"{\\"cmd\\":\\"dir\\"}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const events = sseEvents(responsesWire(stream, { id: "abc" }, "auto"));
  assert.equal(
    events.some((event) => event.item?.type === "message" || event.output_index === 0 && "text" in event),
    false
  );
  assert.equal(
    events.some((event) => event.type === "response.output_text.delta"),
    false
  );
  const added = events.find(
    (event) => event.type === "response.output_item.added" && event.item.type === "function_call"
  );
  assert.equal(added.output_index, 0);
  assert.deepEqual(events.at(-1).response.output.map((item) => item.type), ["function_call"]);
});

test("Responses reports an output limit as incomplete", () => {
  const stream = [
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":2,"completion_tokens":4,"total_tokens":6}}',
    ""
  ].join("\n\n");
  const events = sseEvents(responsesWire(stream, { id: "abc" }, "auto"));
  const end = events.at(-1);
  assert.equal(end.type, "response.incomplete");
  assert.equal(end.response.status, "incomplete");
  assert.deepEqual(end.response.incomplete_details, { reason: "max_output_tokens" });
});

test("Responses non-stream request gathers the upstream tool stream", () => {
  const response = responsesObjectFromStream(toolStream, { id: "abc" }, "auto");
  assert.equal(response.output[0].content[0].text, "checking ");
  assert.equal(response.output[1].type, "function_call");
  assert.equal(response.output[1].call_id, "call_1");
  assert.equal(response.output[1].arguments, '{"cmd":"dir"}');
  assert.equal(response.usage.total_tokens, 12);
});

test("every Anthropic stream frame names its event for the SDK", () => {
  // Anthropic's client reads the SSE `event:` field, not data.type. A frame
  // without it is dropped, which made Claude Desktop fall back to a
  // non-streamed request and wait for the whole answer before showing text.
  const wire = anthropicStreamFromChat(toolStream, { id: "abc" }, "auto");
  const frames = wire.split("\n\n").filter(Boolean);
  assert.ok(frames.length > 4);
  for (const frame of frames) {
    const lines = frame.split("\n");
    assert.match(lines[0], /^event: /, "every frame starts with its event name");
    const data = lines.find((line) => line.startsWith("data: "));
    assert.ok(data, "and still carries its JSON");
    assert.equal(lines[0].slice("event: ".length), JSON.parse(data.slice(6)).type,
      "the event name matches the payload type");
  }
});

test("a bare string frame stays data-only", () => {
  assert.equal(sseData("[DONE]"), "data: [DONE]\n\n");
});

test("the Anthropic stream opens before the first token and pings while it waits", () => {
  const state = { id: "abc" };
  const open = anthropicStreamOpen(state, "hy4flash-free");
  assert.match(open, /^event: message_start\n/);
  assert.equal(state.started, true, "the stream counts as open");
  // The first real delta must not open a second message.
  const next = anthropicStreamFromChat(
    'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}',
    state,
    "hy4flash-free"
  );
  assert.doesNotMatch(next, /message_start/);
  assert.match(next, /content_block_delta/);
  assert.ok(state.firstTextAt > 0, "the first visible token is still recorded");
  // A client that hears nothing while the model thinks gets a well-formed ping.
  assert.equal(anthropicStreamPing(), 'event: ping\ndata: {"type":"ping"}\n\n');
});

test("the first Responses content chunk sets contentSeen before the init block", () => {
  // The upstream's first choice-bearing chunk carries text but no
  // finish_reason (Lane synthesizes one). Resetting contentSeen in the
  // !started initializer made the relay's empty-answer guard reject the
  // answer after it had already streamed to the client.
  const state = { id: "abc" };
  responsesStreamFromChat(
    'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
    state, "auto"
  );
  assert.equal(state.contentSeen, true);
  // A role-only first chunk still counts as empty, so a genuinely silent
  // upstream is caught by the same guard.
  const emptyState = { id: "abc" };
  responsesStreamFromChat(
    'data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n',
    emptyState, "auto"
  );
  assert.equal(emptyState.contentSeen, false);
});

test("an Anthropic tool block waits for a late id and name", () => {
  // Some upstreams split call metadata: the first delta carries only the
  // id, the second the name and arguments. Announcing the block on the
  // first delta froze a fallback name, so the client invoked "tool".
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_real"}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"real_fn","arguments":"{\\"a\\":"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const events = sseEvents(anthropicWire(stream, { id: "abc" }, "auto"));
  const starts = events.filter((event) => event.type === "content_block_start");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].content_block.type, "tool_use");
  assert.equal(starts[0].content_block.id, "call_real", "the real id reaches the client");
  assert.equal(starts[0].content_block.name, "real_fn", "the real name reaches the client");
  const args = events
    .filter((event) => event.type === "content_block_delta" && event.delta.type === "input_json_delta")
    .map((event) => event.delta.partial_json)
    .join("");
  assert.equal(args, '{"a":1}', "the early argument delta is buffered, not lost");
  // content_block_start must precede the argument deltas for its index.
  const startAt = events.indexOf(starts[0]);
  assert.ok(
    events.slice(0, startAt).every((event) => event.type !== "content_block_delta"),
    "no argument delta is sent before the block is announced"
  );
});

test("an Anthropic tool block still opens when only a name ever arrives", () => {
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"only_name"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const events = sseEvents(anthropicWire(stream, { id: "abc" }, "auto"));
  const start = events.find((event) => event.type === "content_block_start");
  assert.equal(start.content_block.name, "only_name");
  assert.ok(events.some((event) => event.type === "content_block_stop"));
});

test("a Responses tool added event carries the id from a later delta", () => {
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"exec","arguments":"{}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_late"}]}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const events = sseEvents(responsesWire(stream, { id: "abc" }, "auto"));
  const added = events.find(
    (event) => event.type === "response.output_item.added" && event.item.type === "function_call"
  );
  const done = events.find(
    (event) => event.type === "response.output_item.done" && event.item.type === "function_call"
  );
  assert.equal(added.item.call_id, "call_late");
  assert.equal(done.item.call_id, "call_late");
  assert.equal(events.at(-1).response.output[0].call_id, "call_late");
  // The added event must precede any argument delta it announced.
  assert.ok(events.indexOf(added) < events.findIndex(
    (event) => event.type === "response.function_call_arguments.delta"
  ));
});

const reasoningStream = [
  'data: {"choices":[{"index":0,"delta":{"reasoning_content":"thinking hard"}}]}',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  ""
].join("\n\n");

test("reasoning-only content reaches Anthropic and is not an empty answer", () => {
  const state = { id: "abc" };
  const events = sseEvents(anthropicWire(reasoningStream, state, "auto"));
  assert.equal(state.contentSeen, true, "pure reasoning is a real answer");
  const thinking = events.filter((event) => event.delta?.type === "thinking_delta");
  assert.deepEqual(thinking.map((event) => event.delta.thinking), ["thinking hard"]);
  const start = events.find((event) => event.type === "content_block_start");
  assert.equal(start.content_block.type, "thinking");
  // An actually empty answer is still caught by the same guard.
  const empty = { id: "abc" };
  anthropicStreamFromChat('data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n', empty, "auto");
  assert.equal(empty.contentSeen, false);
});

test("reasoning-only content reaches Responses and is not an empty answer", () => {
  const state = { id: "abc" };
  const events = sseEvents(responsesWire(reasoningStream, state, "auto"));
  assert.equal(state.contentSeen, true);
  const deltas = events.filter((event) => event.type === "response.reasoning_summary_text.delta");
  assert.deepEqual(deltas.map((event) => event.delta), ["thinking hard"]);
  assert.equal(events.at(-1).response.output[0].type, "reasoning");
  assert.equal(events.at(-1).response.output[0].summary[0].text, "thinking hard");
});

test("reasoning reaches the non-stream Anthropic and Responses objects", () => {
  const msg = anthropicMessageFromStream(reasoningStream, { id: "abc" }, "auto");
  assert.deepEqual(msg.content, [{ type: "thinking", thinking: "thinking hard" }]);
  const response = responsesObjectFromStream(reasoningStream, { id: "abc" }, "auto");
  assert.equal(response.output[0].type, "reasoning");
  assert.equal(response.output[0].summary[0].text, "thinking hard");
  const plainAnthropic = chatToAnthropic({
    choices: [{ message: { reasoning_content: "why", content: "answer" }, finish_reason: "stop" }]
  }, "auto", "abc");
  assert.equal(plainAnthropic.content[0].type, "thinking");
  const plainResponses = chatToResponses({
    choices: [{ message: { reasoning_content: "why", content: "answer" }, finish_reason: "stop" }]
  }, "auto", "abc");
  assert.equal(plainResponses.output[0].type, "reasoning");
});

test("Anthropic document parts are forwarded, not reduced to empty text", () => {
  const out = anthropicToChat({
    model: "auto",
    messages: [{ role: "user", content: [
      { type: "text", text: "sign this" },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } }
    ] }]
  });
  const content = out.messages.at(-1).content;
  assert.ok(Array.isArray(content));
  assert.equal(content[1].type, "text");
  assert.match(content[1].text, /application\/pdf;base64,JVBERi0=/, "the PDF bytes survive");
  assert.notEqual(content[1].text, "");
});

test("Responses input_file parts are forwarded, not reduced to empty text", () => {
  const out = responsesToChat({
    model: "auto",
    input: [{ role: "user", content: [
      { type: "input_text", text: "read this" },
      { type: "input_file", file_url: "https://example.com/a.pdf" }
    ] }]
  });
  const content = out.messages.at(-1).content;
  assert.ok(Array.isArray(content));
  assert.match(content[1].text, /https:\/\/example\.com\/a\.pdf/);
  assert.notEqual(content[1].text, "");
});

test("a null content part is ignored rather than crashing the converter", () => {
  const out = anthropicToChat({
    model: "auto",
    messages: [{ role: "user", content: [null, { type: "text", text: "still here" }] }]
  });
  assert.equal(out.messages.at(-1).content, "still here");
});

const finishThenUsage = [
  'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":3,"total_tokens":14}}'
].join("\n\n");

test("a trailing usage-only chunk closes Anthropic with the real usage", () => {
  const state = { id: "abc" };
  const head = anthropicStreamFromChat(
    'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    state, "auto"
  );
  assert.doesNotMatch(head, /message_delta|message_stop/,
    "the finish frame does not freeze zero usage before the report arrives");
  const tail = anthropicStreamFromChat(
    'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":3,"total_tokens":14}}\n\n',
    state, "auto"
  );
  const events = sseEvents(tail);
  const delta = events.find((event) => event.type === "message_delta");
  assert.equal(delta.usage.input_tokens, 11);
  assert.equal(delta.usage.output_tokens, 3);
  assert.equal(events.at(-1).type, "message_stop");
});

test("a trailing usage-only chunk closes Responses with the real usage", () => {
  const state = { id: "abc" };
  const head = responsesStreamFromChat(
    'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    state, "auto"
  );
  assert.doesNotMatch(head, /response\.completed/,
    "the finish frame does not freeze zero usage before the report arrives");
  const tail = responsesStreamFromChat(
    'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":3,"total_tokens":14}}\n\n',
    state, "auto"
  );
  const events = sseEvents(tail);
  const done = events.at(-1);
  assert.equal(done.type, "response.completed");
  assert.deepEqual(done.response.usage, {
    input_tokens: 11, output_tokens: 3, total_tokens: 14
  });
});

test("gathered non-stream usage reads a trailing usage-only chunk", () => {
  const message = anthropicMessageFromStream(finishThenUsage, { id: "abc" }, "auto");
  assert.deepEqual(message.usage, { input_tokens: 11, output_tokens: 3 });
  const response = responsesObjectFromStream(finishThenUsage, { id: "abc" }, "auto");
  assert.deepEqual(response.usage, {
    input_tokens: 11, output_tokens: 3, total_tokens: 14
  });
});

test("a Responses tool waits for both id and name before announcing itself", () => {
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_real"}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"real_fn","arguments":"{\\"a\\":1}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const events = sseEvents(responsesWire(stream, { id: "abc" }, "auto"));
  const added = events.find(
    (event) => event.type === "response.output_item.added" && event.item.type === "function_call"
  );
  assert.equal(added.item.name, "real_fn");
  assert.equal(added.item.call_id, "call_real");
  const args = events.filter((event) => event.type === "response.function_call_arguments.delta");
  assert.deepEqual(args.map((event) => event.item_id), ["fc_call_real"],
    "the buffered argument delta follows the id the added event froze");
});

test("Anthropic text after a waiting tool starts before its own deltas", () => {
  const stream = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_real"}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"content":"hello"}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"f","arguments":"{}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const events = sseEvents(anthropicWire(stream, { id: "abc" }, "auto"));
  const startOne = events.findIndex(
    (event) => event.type === "content_block_start" && event.index === 1
  );
  const textDelta = events.findIndex(
    (event) => event.type === "content_block_delta" && event.delta?.type === "text_delta"
  );
  assert.ok(startOne >= 0);
  assert.ok(startOne < textDelta, "content_block_start 1 precedes its text_delta");
  assert.ok(events.indexOf(events.find((event) => event.type === "content_block_start")) < textDelta,
    "no content block delta precedes the first start");
});

test("non-stream Responses reports length/content_filter and preserves item order", () => {
  const length = chatToResponses({
    choices: [{ message: { content: "hi" }, finish_reason: "length" }]
  }, "auto", "abc");
  assert.equal(length.status, "incomplete");
  assert.deepEqual(length.incomplete_details, { reason: "max_output_tokens" });

  const noTotal = chatToResponses({
    choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 2 }
  }, "auto", "abc");
  assert.equal(noTotal.usage.total_tokens, 6, "a missing total is the sum it must be");

  const filtered = responsesObjectFromStream(
    'data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"content_filter"}]}\n\n',
    { id: "abc" }, "auto"
  );
  assert.equal(filtered.status, "incomplete");
  assert.deepEqual(filtered.incomplete_details, { reason: "content_filter" });

  const order = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"one","arguments":"{}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"content":"after"}}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    ""
  ].join("\n\n");
  const gathered = responsesObjectFromStream(order, { id: "abc" }, "auto");
  assert.deepEqual(gathered.output.map((item) => item.type), ["function_call", "message"]);
  const streamed = sseEvents(responsesWire(order, { id: "abc" }, "auto")).at(-1);
  assert.deepEqual(streamed.response.output.map((item) => item.type), ["function_call", "message"]);
});
