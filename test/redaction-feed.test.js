import "./setup.js";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { RedactionFeed, previewOf, redactionFeed } from "../src/redaction-feed.js";
import { SecretVault, redactText, redactBody, restoreResponse, redactForLog } from "../src/redact.js";

/**
 * The feed is the 脱敏 page's evidence. Two properties matter more than any
 * layout: a row never contains a plaintext value, and the one way to get a
 * value back is `reveal(id)`, which answers in this process only.
 */

beforeEach(() => redactionFeed.reset());

test("a short value is masked whole; a long one keeps only its edges", () => {
  assert.equal(previewOf("abcdefghijklmno"), "••••");
  assert.equal(previewOf("abcdefghijklmnop"), "ab…op");
  assert.equal(previewOf("line one\nline two padded"), "li…ed");
});

test("a replacement is recorded with its source and path, and the snapshot is masked", () => {
  const vault = new SecretVault();
  const secret = "sk-" + "live-0123456789abcdef";
  const out = redactText(`key ${secret}`, {
    vault,
    source: "workbuddy",
    path: "messages[1].content"
  });
  assert.ok(out.includes("{{secret:"));
  const state = redactionFeed.state();
  assert.equal(state.rows.length, 1);
  const row = state.rows[0];
  assert.equal(row.kind, "replace");
  assert.equal(row.source, "workbuddy");
  assert.equal(row.path, "messages[1].content");
  assert.equal(row.preview, "sk…ef");
  assert.equal(row.length, secret.length);
  assert.ok(!JSON.stringify(state).includes(secret), "the snapshot must not carry the value");
  assert.ok(!JSON.stringify(state).includes("0123456789"));
});

test("reveal returns the original once, then leaves the feed masked with an audit row", () => {
  const vault = new SecretVault();
  const secret = "sk-" + "reveal-0123456789ab";
  redactText(`key ${secret}`, { vault, source: "trae" });
  const row = redactionFeed.state().rows[0];
  const revealed = redactionFeed.reveal(row.id);
  assert.equal(revealed.ok, true);
  assert.equal(revealed.value, secret);
  const state = redactionFeed.state();
  assert.equal(state.rows.filter((item) => item.kind === "reveal").length, 1);
  assert.ok(!JSON.stringify(state).includes(secret));
});

test("a value whose vault entry was evicted cannot be revealed", () => {
  const vault = new SecretVault({ max: 1 });
  redactText("first " + "sk-" + "first-0123456789ab", { vault, source: "qoder" });
  const firstId = redactionFeed.state().rows[0].id;
  redactText("second " + "sk-" + "second-0123456789ab", { vault, source: "qoder" });
  const result = redactionFeed.reveal(firstId);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "expired");
});

test("a nested body records the path it actually redacted", () => {
  const vault = new SecretVault();
  redactBody({
    messages: [{ role: "user", content: "my key is " + "sk-" + "nested-0123456789ab" }]
  }, { vault, source: "codearts" });
  const row = redactionFeed.state().rows[0];
  assert.equal(row.path, "messages[0].content");
  assert.equal(row.source, "codearts");
});

test("a restore is recorded once even when the placeholder repeats", async () => {
  const vault = new SecretVault();
  const issued = new Set();
  const secret = "sk-" + "restore-0123456789ab";
  const redacted = redactBody({ a: secret, b: secret }, { vault, issued, source: "workbuddy" });
  const response = new Response(JSON.stringify({ first: redacted.a, second: redacted.b }), {
    headers: { "content-type": "application/json" }
  });
  const restored = await (await restoreResponse(response, vault, issued, { source: "workbuddy" })).json();
  assert.equal(restored.first, secret);
  assert.equal(restored.second, secret);
  const rows = redactionFeed.state().rows.filter((item) => item.kind === "restore");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].preview, "sk…ab");
  assert.equal(rows[0].source, "workbuddy");
});

test("the one-way log mask records nothing", () => {
  redactForLog("key " + "sk-" + "log-0123456789ab");
  assert.equal(redactionFeed.state().rows.length, 0);
});

test("the ring keeps its cap, drops links with the row, and reset clears everything", () => {
  const feed = new RedactionFeed({ max: 3, now: () => 1700000000000 });
  const vault = new SecretVault();
  for (let index = 0; index < 5; index += 1) {
    feed.noteReplacement({
      vault,
      value: `value-${index}-abcdefgh`,
      type: "api_key",
      source: "workbuddy",
      secretId: `missing-${index}`
    });
  }
  const state = feed.state();
  assert.equal(state.rows.length, 3);
  assert.equal(state.dropped, 2);
  assert.equal(state.total, 5);
  assert.equal(feed.reveal(state.rows[0].id).reason, "expired");
  feed.reset();
  assert.equal(feed.state().rows.length, 0);
  assert.equal(feed.state().total, 0);
});

test("subscribers receive appended rows and a reset event", () => {
  const feed = new RedactionFeed({ now: () => 1700000000000 });
  const events = [];
  const stop = feed.subscribe((event) => events.push(event));
  feed.noteRestore({ value: "abcdefghijklmnop", type: "password", source: "trae" });
  feed.reset();
  stop();
  feed.noteRestore({ value: "abcdefghijklmnop", type: "password", source: "trae" });
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "append");
  assert.equal(events[0].rows[0].kind, "restore");
  assert.equal(events[1].type, "reset");
});
