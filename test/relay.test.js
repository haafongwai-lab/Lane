import test from "node:test";
import assert from "node:assert/strict";
import { upstreamEvents, isSSE, projectFields, isStreamRequest } from "../src/relay.js";

/**
 * The relay layer used to be reachable only through a live HTTP request.
 * These cover the pieces that decide "what did the upstream actually send",
 * which is where three separate defects lived: a JSON 200 thrown away, an
 * SSE line that was not JSON swallowed, and an event with nothing in it
 * counted as an answer.
 */

async function collect(source) {
  const out = [];
  for await (const event of upstreamEvents(source)) out.push(event);
  return out;
}

test("a streaming response is decoded as events", async () => {
  const upstream = new Response([
    'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n"
  ].join(""), { headers: { "content-type": "text/event-stream" } });

  const events = await collect(upstream);
  assert.equal(events.length, 2);
  assert.equal(events[0].choices[0].delta.content, "hi");
  assert.equal(events[1].choices[0].finish_reason, "stop");
});

test("a whole JSON answer becomes the two events it stands for", async () => {
  const upstream = new Response(JSON.stringify({
    id: "c1",
    model: "hy3",
    choices: [{
      index: 0,
      message: { role: "assistant", content: "whole answer" },
      finish_reason: "stop"
    }]
  }), { headers: { "content-type": "application/json" } });

  const events = await collect(upstream);
  assert.equal(events.length, 2);
  assert.equal(events[0].choices[0].delta.content, "whole answer");
  assert.equal(events[0].choices[0].delta.role, "assistant");
  assert.equal(events[1].choices[0].finish_reason, "stop");
  assert.equal(events[0].id, "c1");
});

test("tool calls in a whole JSON answer keep their index", async () => {
  const upstream = new Response(JSON.stringify({
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "a", type: "function", function: { name: "one", arguments: "{}" } },
          { id: "b", type: "function", function: { name: "two", arguments: "{}" } }
        ]
      },
      finish_reason: "tool_calls"
    }]
  }), { headers: { "content-type": "application/json" } });

  const [first] = await collect(upstream);
  assert.deepEqual(first.choices[0].delta.tool_calls.map((call) => call.index), [0, 1]);
  assert.equal(first.choices[0].delta.tool_calls[1].function.name, "two");
});

test("SSE without a content-type is still recognised", async () => {
  const upstream = new Response(
    'data: {"choices":[{"index":0,"delta":{"content":"naked"}}]}\n\n'
  );
  const events = await collect(upstream);
  assert.equal(events[0].choices[0].delta.content, "naked");
});

test("a 200 that is neither SSE nor JSON is a 502", async () => {
  const upstream = new Response("<html>portal</html>", {
    headers: { "content-type": "text/html" }
  });
  await assert.rejects(() => collect(upstream), (error) => {
    assert.equal(error.status, 502);
    assert.match(error.message, /invalid JSON/);
    return true;
  });
});

test("a 200 JSON body without choices is a 502, not an empty answer", async () => {
  const upstream = new Response(JSON.stringify({ object: "chat.completion" }), {
    headers: { "content-type": "application/json" }
  });
  await assert.rejects(() => collect(upstream), (error) => {
    assert.equal(error.status, 502);
    assert.match(error.message, /without choices/);
    return true;
  });
});

test("a 200 JSON body with an empty or null choice is a 502 too", async () => {
  for (const choices of [[], [null]]) {
    const upstream = new Response(JSON.stringify({ choices }), {
      headers: { "content-type": "application/json" }
    });
    await assert.rejects(() => collect(upstream), (error) => {
      assert.equal(error.status, 502);
      assert.match(error.message, /without choices/);
      return true;
    });
  }
});

test("a JSON error body is raised with the upstream's own message", async () => {
  const upstream = new Response(JSON.stringify({
    error: { message: "model is not allowed", code: 11158 }
  }), { headers: { "content-type": "application/json" } });
  await assert.rejects(() => collect(upstream), (error) => {
    assert.equal(error.status, 502);
    assert.equal(error.message, "model is not allowed");
    return true;
  });
});

test("a data line that is not JSON is a 502, never silence", async () => {
  const upstream = new Response("data: not-json\n\n", {
    headers: { "content-type": "text/event-stream" }
  });
  await assert.rejects(() => collect(upstream), (error) => {
    assert.equal(error.status, 502);
    assert.match(error.message, /non-JSON SSE payload/);
    return true;
  });
});

test("a plain data: ping heartbeat is ignored between real events", async () => {
  // Some upstreams put their keep-alive in the data field rather than a
  // comment line. It is not a broken answer and must not raise a 502.
  const upstream = new Response([
    'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
    "data: ping\n\n",
    "data: keep-alive\n\n",
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    "data: [DONE]\n\n"
  ].join(""), { headers: { "content-type": "text/event-stream" } });
  const events = await collect(upstream);
  assert.equal(events.length, 2);
  assert.equal(events[0].choices[0].delta.content, "hi");
  assert.equal(events[1].choices[0].finish_reason, "stop");
});

test("isSSE tells a body that carries events from one that does not", () => {
  assert.equal(isSSE('data: {"a":1}\n\n'), true);
  assert.equal(isSSE('{\n  "data": 1\n}'), false);
  assert.equal(isSSE(""), false);
});

test("projectFields flattens a project and defaults to empty", () => {
  assert.deepEqual(projectFields({ id: "p1", name: "lane" }), { project: "p1", projectName: "lane" });
  assert.deepEqual(projectFields(null), { project: "", projectName: "" });
});

test("one stream rule answers the same for every protocol", () => {
  // The OpenAI path read `stream === true` while the protocol paths read
  // `Boolean(stream)`, so {"stream": 1} was JSON on one route and SSE on the
  // other. "false" and 0 must stay off — a truthiness test would stream.
  for (const body of [{ stream: true }, { stream: 1 }, { stream: "true" }]) {
    assert.equal(isStreamRequest(body), true, JSON.stringify(body));
  }
  for (const body of [{ stream: false }, { stream: 0 }, { stream: "false" }, {}, null]) {
    assert.equal(isStreamRequest(body), false, JSON.stringify(body));
  }
});

test("a chat upstream error is scrubbed through the same publicMessage path", async () => {
  // The OpenAI chat route used to write raw upstream error text, leaking the
  // data directory / home path to the client. The protocol route scrubs it.
  const { proxyChat } = await import("../src/relay.js");
  const { dataDir } = await import("../src/config.js");
  const leak = `${dataDir()}/secret-key.pem`;
  const calls = [];
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(status, headers) { calls.push({ status, headers }); },
    end(body) { calls.push({ body }); this.writableEnded = true; },
    on() {}
  };
  const provider = {
    async chat() {
      // A plain-text refusal body: the failover loop drains it verbatim and
      // proxyChat used to forward that raw text, including the local path.
      return new Response(leak, {
        status: 429,
        headers: { "content-type": "text/plain" }
      });
    }
  };
  await proxyChat(res, provider, { model: "auto", messages: [{ role: "user", content: "hi" }] }, {});
  const written = calls.find((call) => call.body);
  assert.equal(calls[0].status, 429);
  assert.ok(!written.body.includes(dataDir()), "the raw data directory is not on the wire");
  assert.match(written.body, /<lane-data>|<home>/, "the path is replaced by a public marker");
});

test("a streamed chat error event is scrubbed before it reaches the client", async () => {
  const { proxyChat } = await import("../src/relay.js");
  const { dataDir } = await import("../src/config.js");
  const leak = `${dataDir()}/secret-key.pem`;
  const written = [];
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead() { this.headersSent = true; },
    write(body) { written.push(body); },
    end() { this.writableEnded = true; },
    on() {}
  };
  const provider = {
    async chat() {
      return new Response(`data: ${JSON.stringify({
        error: { message: `upstream failed reading ${leak}` }
      })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
  };
  await proxyChat(res, provider, { model: "auto", stream: true, messages: [] }, {});
  const wire = written.join("");
  assert.ok(!wire.includes(dataDir()), "the raw data directory is not forwarded");
  assert.match(wire, /<lane-data>/);
});

test("the OpenAI chat route records the conversation the stall diagnosis groups by", async () => {
  // server.js computes the conversation and hands it to proxyChat, which
  // builds the journal row itself — and never carried the field across. Every
  // /v1/chat/completions row therefore recorded an empty conversation, so the
  // cache-stall judgement fell back to grouping by account+model, where two
  // concurrent chats on one model interrupt each other's run.
  const { proxyChat } = await import("../src/relay.js");
  const started = [];
  const journal = {
    start(values) {
      const record = { id: "r1", ...values };
      started.push(record);
      return record;
    },
    note() {},
    usage() {},
    finish() {}
  };
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead() { this.headersSent = true; },
    write() {},
    end() { this.writableEnded = true; },
    on() {}
  };
  const provider = {
    async chat() {
      return new Response([
        'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    }
  };
  await proxyChat(res, provider, { model: "auto", stream: true, messages: [] }, {
    control: { journal },
    conversation: "h:0123456789ab"
  });
  assert.equal(started.length, 1);
  assert.equal(started[0].conversation, "h:0123456789ab", "the conversation reaches the journal row");
});

test("a request with no conversation still records an empty one, not undefined", async () => {
  const { proxyChat } = await import("../src/relay.js");
  const started = [];
  const journal = {
    start(values) { started.push(values); return { id: "r2", ...values }; },
    note() {}, usage() {}, finish() {}
  };
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead() { this.headersSent = true; },
    write() {},
    end() { this.writableEnded = true; },
    on() {}
  };
  const provider = {
    async chat() {
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" }
      });
    }
  };
  await proxyChat(res, provider, { model: "auto", stream: true, messages: [] }, { control: { journal } });
  assert.equal(started[0].conversation, "", "the field is present and empty");
});
