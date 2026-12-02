import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KiroProvider, KIRO_SITE } from "../src/kiro.js";
import { ProviderRouter, SITE_PROVIDER, providerOfSiteName } from "../src/provider-router.js";
import { providerOfSite, normalizeSite, SITES } from "../src/accounts.js";
import { PROVIDER_PREFIXES } from "../src/model-gate.js";
import { PLUGINS } from "../src/plugin-store.js";
import { openableUrl } from "../desktop/openable.js";
import { CHAT_PATHS, inspectRequest } from "../src/egress-paths.js";
import { underFamily } from "../src/egress-hosts.js";

/**
 * Kiro as a Lane upstream. The vendored plugin is loaded for real (it is the
 * one thing this class cannot fake): its hooks decide the model catalogue, the
 * sign-in methods and the wire shape, and everything here is about Lane
 * driving them correctly.
 */

async function envFor(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-kiro-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { LANE_DATA_DIR: path.join(root, "data") };
}

/** A Kiro sign-in shaped like the plugin's own, with a far-off expiry. */
function signedIn(overrides = {}) {
  return {
    type: "oauth",
    access: "fake-access",
    refresh: "fake-refresh",
    expires: Date.now() + 3600_000,
    method: "social",
    loginProvider: "Google",
    region: "us-east-1",
    profile: "",
    accountId: "someone@example.com (Google)",
    uid: "google",
    domain: "kiro.dev",
    ...overrides
  };
}

/**
 * A provider whose plugin is the vendored copy but whose account store and
 * loader are handed in: the plugin's own network path is never exercised, and
 * the loader answers with what a real Kiro stream looks like.
 */
function stubProvider(env, { auth = signedIn(), answer = null } = {}) {
  const provider = new KiroProvider({ env });
  const calls = [];
  provider.state = { version: 1, activeId: "k1", accounts: [{ id: "k1", label: "someone@example.com (Google)", site: KIRO_SITE, enabled: true, routable: true, auth }] };
  provider.ready = true;
  provider.session = async () => ({ id: "k1", auth, hooks: null, loader: null });
  provider.activeSession = async () => ({ id: "k1", auth, hooks: null, loader: null });
  provider.refreshIfNeeded = async () => auth;
  provider.withEgress = async (work) => work();
  provider.loaderFor = async () => ({
    baseURL: "https://runtime.us-east-1.kiro.dev",
    apiKey: "kiro",
    async fetch(url, init) {
      calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return answer ? answer(String(url), JSON.parse(String(init.body))) : new Response("", { status: 500 });
    }
  });
  return { provider, calls };
}

/** A Kiro answer as the plugin writes one: Messages SSE. */
function kiroStream({ id = "msg_1", text = "hello from Kiro", stop = "end_turn", usage = { input_tokens: 12, output_tokens: 3, credit: 0.02 } } = {}) {
  const events = [
    { type: "message_start", message: { id, type: "message", role: "assistant", model: "auto", content: [], usage: { input_tokens: 0, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop }, usage },
    { type: "message_stop" }
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

// ---- registration ------------------------------------------------------------------------

test("Kiro is a registered upstream everywhere a provider has to be known", () => {
  assert.ok(SITES.includes("kiro"), "its accounts have a site");
  assert.equal(normalizeSite("kiro"), "kiro", "and the site is not read as WorkBuddy");
  assert.equal(providerOfSite("kiro"), "kiro");
  assert.equal(SITE_PROVIDER.kiro, "kiro");
  assert.equal(providerOfSiteName("kiro"), "kiro");
  assert.ok(PROVIDER_PREFIXES.includes("kiro"), "its model ids are namespaced like the others");
  assert.equal(PLUGINS["kiro-auth"].packageName, "@magpie-community/opencode-kiro-auth");
  // Published on npm, so the updater can check for a release.
  assert.notEqual(PLUGINS["kiro-auth"].published, false);
});

test("the router carries a Kiro provider beside the other four", async (t) => {
  const env = await envFor(t);
  const router = new ProviderRouter({ env });
  assert.ok(router.kiro instanceof KiroProvider);
  assert.ok(router.providers.kiro);
  assert.equal(router.providerNamed("kiro"), router.kiro);
  assert.equal(router.providerNamed("nope"), router.workbuddy, "an unknown name still falls back to the primary");
});

// ---- the plugin, driven for real ---------------------------------------------------------

test("the sign-in methods are read from the plugin, with the questions they ask", async (t) => {
  const env = await envFor(t);
  const provider = new KiroProvider({ env });
  const methods = await provider.signInMethods();
  const browser = methods.find((method) => method.browser);
  assert.ok(browser, "there is a browser sign-in to drive");
  assert.match(browser.label, /Kiro/i);
  assert.deepEqual(browser.prompts.map((prompt) => prompt.key), ["loginMethod", "startUrl", "region"]);
  // The CLI/IDE method and the API key are offered as data, not driven here.
  assert.ok(methods.some((method) => /CLI|IDE/i.test(method.label)));
  assert.ok(methods.some((method) => method.type === "api"));
});

test("a Kiro chat goes out as Messages and comes back as chat completions", async (t) => {
  const env = await envFor(t);
  const { provider, calls } = stubProvider(env, { answer: () => kiroStream() });
  const response = await provider.chat({
    model: "auto",
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" }
    ],
    max_tokens: 64
  });
  assert.equal(response.status, 200);
  // The request went to the plugin's one path, in Messages' own shape.
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/messages$/);
  assert.equal(calls[0].body.system, "be brief");
  assert.deepEqual(calls[0].body.messages, [{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  assert.equal(calls[0].body.max_tokens, 64);
  // The answer is chat SSE, which the relay's own reader already assembles.
  const text = await response.text();
  assert.match(text, /"content":"hello from Kiro"/);
  assert.match(text, /"finish_reason":"stop"/);
  assert.match(text, /"credit":0\.02/);
  assert.match(text, /data: \[DONE\]/);
});

test("a Kiro refusal keeps its status and its words", async (t) => {
  const env = await envFor(t);
  const { provider } = stubProvider(env, {
    answer: () => new Response(JSON.stringify({
      type: "error",
      error: { type: "rate_limit_error", message: "Kiro credits used up in us-east-1. " }
    }), { status: 429, headers: { "content-type": "application/json" } })
  });
  const response = await provider.chat({ model: "auto", messages: [{ role: "user", content: "hi" }] });
  assert.equal(response.status, 429, "the relay's failover sees the status");
  const body = await response.json();
  assert.match(body.error.message, /credits used up/);
});

test("a tool call survives the round trip in both directions", async (t) => {
  const env = await envFor(t);
  const { provider, calls } = stubProvider(env, {
    answer: () => new Response([
      { type: "message_start", message: { id: "msg_t", usage: { input_tokens: 5 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read_file" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a.txt"}' } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
      { type: "message_stop" }
    ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200 })
  });
  const response = await provider.chat({
    model: "auto",
    messages: [{ role: "user", content: "read a.txt" }],
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }]
  });
  assert.deepEqual(calls[0].body.tools, [{ name: "read_file", input_schema: { type: "object", properties: {} } }]);
  const text = await response.text();
  assert.match(text, /"name":"read_file"/);
  assert.match(text, /"finish_reason":"tool_calls"/);
});

test("the account's own runtime host is reported, not the loader's chat endpoint", async (t) => {
  const env = await envFor(t);
  const { provider } = stubProvider(env, { auth: signedIn({ region: "eu-central-1" }) });
  assert.equal(await provider.baseURL("k1"), "https://runtime.eu-central-1.kiro.dev");
});

test("a sign-in is stored with the fields Kiro renews with, and names the account", async (t) => {
  const env = await envFor(t);
  const provider = new KiroProvider({ env });
  provider.state = { version: 1, activeId: "", accounts: [] };
  provider.ready = true;
  // The shape the plugin's own callback answers with (`signedIn` in its source).
  const outcome = {
    type: "success",
    provider: "kiro",
    refresh: "r-token",
    access: "a-token",
    expires: Date.now() + 3600_000,
    accountId: "someone@example.com (Google)",
    uid: "google",
    method: "social",
    loginProvider: "Google",
    region: "eu-central-1",
    profileArn: "arn:aws:codewhisperer:eu-central-1:1:profile/X"
  };
  const stored = await provider.finishSignIn({ url: "https://app.kiro.dev/signin" }, KIRO_SITE, outcome);
  assert.equal(stored.site, KIRO_SITE);
  assert.equal(stored.type, "oauth", "stored as a sign-in Lane renews");
  assert.equal(stored.region, "eu-central-1");
  assert.match(stored.profileArn, /^arn:aws:codewhisperer/);
  assert.equal(stored.domain, "kiro.dev");
  // The email with its sign-in way is the account's identity, so the four ways
  // to one address stay four accounts.
  assert.match(stored.accountId, /\(Google\)$/);
  const accounts = await provider.accounts();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].site, KIRO_SITE);
});

test("a failed sign-in is reported, not stored", async (t) => {
  const env = await envFor(t);
  const provider = new KiroProvider({ env });
  provider.state = { version: 1, activeId: "", accounts: [] };
  provider.ready = true;
  await assert.rejects(
    () => provider.finishSignIn({}, KIRO_SITE, { type: "failed", error: "AWS sent back no code" }),
    /AWS sent back no code/
  );
  assert.equal((await provider.accounts()).length, 0);
});

// ---- the desktop's two security lists -----------------------------------------------------

test("the sign-in pages Kiro opens are openable, and nothing else is", () => {
  for (const url of [
    "https://app.kiro.dev/signin?state=x",
    "https://view.awsapps.com/start",
    "https://d-1234567890.awsapps.com/start",
    "https://oidc.us-east-1.amazonaws.com/authorize?client_id=x"
  ]) {
    assert.equal(openableUrl(url), url, url);
  }
  assert.equal(openableUrl("https://kiro.dev.evil.com/signin"), null, "a suffix match is not a prefix match");
  assert.equal(openableUrl("http://app.kiro.dev/signin"), null, "https only");
  assert.equal(openableUrl("https://example.com/"), null);
});

test("a Kiro chat is a chat path, and its Messages fields are not suspicious", () => {
  assert.ok(CHAT_PATHS.has("/messages"), "a full prompt goes to /messages");
  const report = inspectRequest({
    pathname: "/messages",
    method: "POST",
    body: JSON.stringify({ model: "auto", system: "x", messages: [], output_config: { effort: "high" }, stop_sequences: ["END"], max_tokens: 8 })
  });
  assert.equal(report.chat, true);
  assert.deepEqual(report.suspicious, [], "every field is part of a Messages request");
  assert.ok(underFamily("runtime.us-east-1.kiro.dev"), "Kiro's own service is the vendor's");
  assert.ok(underFamily("oidc.us-east-1.amazonaws.com"), "and so is AWS's sign-in");
});
