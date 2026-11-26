import test from "node:test";
import assert from "node:assert/strict";
import { messagesClientAgent } from "../src/server.js";
import { GATEWAY_TOKEN } from "../src/agents/claude-desktop.js";

/**
 * /v1/messages serves both Claude Desktop and ZCode, and the journal's source
 * column must not merge them. The User-Agent used to be the only tell; the
 * bearer token Lane wrote into Claude Desktop's own gateway profile is the
 * durable one, whatever runtime or shell the client updates itself into.
 */

const req = (headers = {}) => ({ headers });

test("Claude Desktop is attributed from its gateway token, with no User-Agent", () => {
  // The bug: a Claude request whose UA did not match either known shape fell
  // through to "zcode", so the 请求明细 showed Claude's calls under ZCode.
  assert.equal(messagesClientAgent(req({ authorization: `Bearer ${GATEWAY_TOKEN}` })), "claude-desktop");
  assert.equal(messagesClientAgent(req({ authorization: `bearer ${GATEWAY_TOKEN}` })), "claude-desktop",
    "auth schemes are case-insensitive");
  assert.equal(messagesClientAgent(req({ authorization: `  Bearer   ${GATEWAY_TOKEN}  ` })), "claude-desktop");
});

test("an x-api-key client sends the same mark", () => {
  assert.equal(messagesClientAgent(req({ "x-api-key": GATEWAY_TOKEN })), "claude-desktop");
});

test("a minted per-install key identifies Claude Desktop without a User-Agent", () => {
  // Once a real key exists the public GATEWAY_TOKEN is refused, so it can no
  // longer be the durable mark the header comment talks about. The key Lane
  // wrote into Claude's profile must serve that purpose instead.
  const key = "a".repeat(64);
  assert.equal(
    messagesClientAgent(req({ authorization: `Bearer ${key}` }), { "claude-desktop": key }),
    "claude-desktop"
  );
  assert.equal(
    messagesClientAgent(req({ "x-api-key": key }), { "claude-desktop": key }),
    "claude-desktop"
  );
  assert.equal(
    messagesClientAgent(req({ authorization: `Bearer ${key}` }), { "claude-desktop": "b".repeat(64) }),
    "zcode",
    "another key is not Claude's mark"
  );
});

test("ZCode keeps its own attribution", () => {
  // ZCode's own key is not Claude Desktop's token; a plain Anthropic request
  // from it must stay zcode, not become claude-desktop.
  assert.equal(messagesClientAgent(req({ authorization: "Bearer lane" })), "zcode");
  assert.equal(messagesClientAgent(req({})), "zcode", "the second Anthropic client is the default");
});

test("the User-Agent tells still work for older builds", () => {
  const electron = req({ "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Claude/0.13.0" });
  assert.equal(messagesClientAgent(electron), "claude-desktop");
  const runtime = req({ "user-agent": "claude-code/2.0.1" });
  assert.equal(messagesClientAgent(runtime), "claude-desktop");
  assert.equal(messagesClientAgent(req({ "x-service-name": "claude-code" })), "claude-desktop");
});

test("DSH and other clients are not swallowed by the Claude check", () => {
  assert.equal(messagesClientAgent(req({ "x-lane-client": "dsh" })), "dsh");
  assert.equal(messagesClientAgent(req({ "user-agent": "Mozilla/5.0 Chrome/120" })), "zcode");
});
