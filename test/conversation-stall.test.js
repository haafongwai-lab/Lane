import test from "node:test";
import assert from "node:assert/strict";
import { conversationOf } from "../src/conversation.js";
import { stallRuns, stallFlags, stallAdvice } from "../src/cache-stall.js";

/**
 * Two facts the cache-stall diagnosis needs and nothing had before: which
 * conversation a request belongs to, and a judgement over the journal's rows
 * rather than over the twelve the page happens to draw.
 */

// ---- conversation ----------------------------------------------------------

test("a conversation key is stable across the turns of one conversation", () => {
  const system = "You are a helpful assistant.";
  const first = { role: "user", content: "fix the build" };
  const turn1 = { system, messages: [first] };
  // The second turn resends the same head plus the answer and a new question.
  const turn2 = {
    system,
    messages: [first, { role: "assistant", content: "ok" }, { role: "user", content: "and now the tests" }]
  };
  assert.equal(conversationOf(turn1), conversationOf(turn2), "the head is what identifies it");
});

test("two conversations on one model get different keys", () => {
  const a = conversationOf({ system: "sys", messages: [{ role: "user", content: "question A" }] });
  const b = conversationOf({ system: "sys", messages: [{ role: "user", content: "question B" }] });
  assert.notEqual(a, b);
  assert.match(a, /^h:[0-9a-f]{12}$/, "a fingerprint is a hash, never the prompt");
});

test("a stated conversation id wins over the fingerprint and is hashed", () => {
  const body = { system: "sys", messages: [{ role: "user", content: "hi" }] };
  const plain = conversationOf(body);
  const stated = conversationOf(body, { "x-conversation-id": "conv-42" });
  assert.notEqual(stated, plain);
  assert.match(stated, /^id:[0-9a-f]{12}$/);
  assert.equal(stated, conversationOf(body, { "x-conversation-id": "conv-42" }), "the same id is the same key");
  // The client's own identifier must never reach the journal in the clear.
  assert.ok(!stated.includes("conv-42"));
});

test("a body field can name the conversation too, in every protocol's spelling", () => {
  const base = { system: "sys", messages: [{ role: "user", content: "hi" }] };
  const expected = conversationOf(base, { "x-conversation-id": "abc" });
  assert.equal(conversationOf({ ...base, conversation_id: "abc" }), expected);
  assert.equal(conversationOf({ ...base, sessionId: "abc" }), expected);
  assert.equal(conversationOf({ ...base, metadata: { thread_id: "abc" } }), expected);
});

test("a body that names nothing gets no key rather than a wrong one", () => {
  assert.equal(conversationOf({}), "");
  assert.equal(conversationOf({ messages: [] }), "");
  assert.equal(conversationOf(null), "");
});

test("a Responses body is fingerprinted by its instructions and first input", () => {
  const a = conversationOf({ instructions: "be brief", input: [{ role: "user", content: "one" }] });
  const b = conversationOf({ instructions: "be brief", input: [{ role: "user", content: "two" }] });
  assert.notEqual(a, b);
  assert.match(a, /^h:/);
});

test("a Responses string input is part of the fingerprint", () => {
  const a = conversationOf({ input: "hello" });
  const b = conversationOf({ input: "goodbye" });
  assert.match(a, /^h:[0-9a-f]{12}$/);
  assert.notEqual(a, "");
  assert.notEqual(a, b);
});

test("the fingerprint reads only the head, so a huge prompt stays cheap", () => {
  const huge = "x".repeat(200_000);
  const a = conversationOf({ system: huge, messages: [{ role: "user", content: "hi" }] });
  assert.match(a, /^h:[0-9a-f]{12}$/, "a long prompt still yields one key");
  // Two prompts identical in the head hash alike: the cap is deliberate.
  const b = conversationOf({ system: huge.slice(0, 10_000) + "y".repeat(190_000), messages: [{ role: "user", content: "hi" }] });
  assert.equal(a, b);
});

// ---- stall judgement -------------------------------------------------------

// Newest first, as the journal keeps them.
function run(count, { cached = 106_944, startInput = 120_000, step = 2_000, conversation = "c1", accountId = "a", model = "m" } = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `r${i}`,
    conversation,
    accountId,
    model,
    cachedTokens: cached,
    inputTokens: startInput - i * step,
    cacheUnknown: false
  }));
}

test("a frozen prefix against a growing prompt is one run", () => {
  const found = stallRuns(run(6));
  assert.equal(found.size, 6, "every row in the run is covered");
  for (const [id, entry] of found) {
    assert.equal(entry.length, 6, `${id} reports the run's length`);
    assert.equal(entry.cached, 106_944);
  }
});

test("a short run is not a stall", () => {
  assert.equal(stallRuns(run(4)).size, 0);
  assert.equal(stallRuns(run(5)).size, 5, "five rows is the threshold");
});

test("a healthy growing cache is not a stall", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    id: `h${i}`, conversation: "c1", accountId: "a", model: "m",
    cachedTokens: 80_000 + (7 - i) * 1_000,
    inputTokens: 120_000 + (7 - i) * 2_000,
    cacheUnknown: false
  }));
  assert.equal(stallRuns(rows).size, 0);
});

test("bad data breaks a run instead of extending it", () => {
  assert.equal(stallRuns(run(6, { cached: 0 })).size, 0, "a zero is not evidence");
  assert.equal(stallRuns(run(6).map((r) => ({ ...r, cacheUnknown: true }))).size, 0);
  assert.equal(stallRuns(run(6).map((r) => ({ ...r, cachedTokens: r.inputTokens + 1 }))).size, 0,
    "a cached count above the input is bad data");
  assert.equal(stallRuns(run(6).map((r) => ({ ...r, inputTokens: NaN }))).size, 0);
});

test("two conversations on one model cannot interrupt each other's run", () => {
  // This is the bug the conversation key exists for: interleaved, both chats
  // would have looked like one broken group under the old account+model key.
  const rows = [];
  for (let i = 0; i < 6; i += 1) {
    rows.push({ id: `a${i}`, conversation: "A", accountId: "acct", model: "m", cachedTokens: 1_000, inputTokens: 5_000 - i * 100, cacheUnknown: false });
    rows.push({ id: `b${i}`, conversation: "B", accountId: "acct", model: "m", cachedTokens: 1_000, inputTokens: 9_000 - i * 100, cacheUnknown: false });
  }
  const found = stallRuns(rows);
  assert.equal([...found.keys()].filter((id) => id.startsWith("a")).length, 6, "A's run survives B's rows");
  assert.equal([...found.keys()].filter((id) => id.startsWith("b")).length, 6, "B's run survives A's rows");
});

test("a conversation's run is found even when another conversation sits between its rows", () => {
  const mine = run(6, { conversation: "mine" });
  const other = run(6, { conversation: "other" }).map((r) => ({ ...r, id: `o${r.id.slice(1)}` }));
  // Interleave them, keeping each conversation's own newest-first order.
  const rows = [];
  for (let i = 0; i < 6; i += 1) rows.push(mine[i], other[i]);
  const found = stallRuns(rows);
  assert.equal(found.size, 12, "both runs qualify on their own evidence");
});

test("a row with no conversation falls back to account and model", () => {
  const rows = run(6).map((r) => ({ ...r, conversation: "" }));
  assert.equal(stallRuns(rows).size, 6, "old rows are still judged");
});

test("the flags are the ids the runs cover", () => {
  const flags = stallFlags(run(6));
  assert.ok(flags instanceof Set);
  assert.equal(flags.size, 6);
  assert.equal(flags.has("r0"), true);
});

test("a shrinking prompt ends the run", () => {
  const rows = run(10);
  rows[6].inputTokens = rows[5].inputTokens + 5_000;
  const found = stallRuns(rows);
  assert.equal(found.has("r0"), true, "the newest run still qualifies");
  assert.equal(found.has("r7"), false, "rows past the break do not");
});

test("the advice distinguishes a rebuilding prefix from a dead one", () => {
  assert.match(stallAdvice({ writing: true }), /仍在写入新缓存/);
  assert.match(stallAdvice({ writing: false }), /不会自行前移/);
  assert.match(stallAdvice(), /不会自行前移/, "absent evidence reads as the worse case");
});
