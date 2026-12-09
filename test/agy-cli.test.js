import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgyCliProvider, AGY_CLI_SITE } from "../src/agy-cli.js";
import { ProviderRouter, SITE_PROVIDER, providerOfSiteName } from "../src/provider-router.js";
import { providerOfSite, normalizeSite, SITES } from "../src/accounts.js";
import { PROVIDER_PREFIXES } from "../src/model-gate.js";
import { PLUGINS } from "../src/plugin-store.js";
import { parseSSEData } from "../src/translate/common.js";

/**
 * agy-cli as a Lane upstream. The vendored plugin is imported where its
 * factory matters; the `agy` process and its network are never run here.
 */

async function envFor(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-agy-cli-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { LANE_DATA_DIR: path.join(root, "data") };
}

function signedIn(overrides = {}) {
  return {
    type: "oauth",
    key: "agy",
    accountId: "{{secret:email:4e729345e63b512de4c333fc86f91eb4}}",
    metadata: { email: "{{secret:email:4e729345e63b512de4c333fc86f91eb4}}" },
    domain: "agy-cli",
    ...overrides
  };
}

/** An Anthropic Messages SSE answer, as agy-cli's plugin writes one. */
function messagesStream({ id = "msg_1", text = "hello from agy", stop = "end_turn", usage = { input_tokens: 9, output_tokens: 3 } } = {}) {
  const events = [
    { type: "message_start", message: { id, type: "message", role: "assistant", model: "gemini-3-flash", content: [], usage: { input_tokens: 0, output_tokens: 0 } } },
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

function stubProvider(env, { auth = signedIn(), answer = null } = {}) {
  const provider = new AgyCliProvider({ env });
  const calls = [];
  provider.state = { version: 1, activeId: "ag1", accounts: [{ id: "ag1", label: "agy", site: AGY_CLI_SITE, enabled: true, routable: true, auth }] };
  provider.ready = true;
  provider.session = async () => ({ id: "ag1", auth, hooks: null, loader: null });
  provider.activeSession = async () => ({ id: "ag1", auth, hooks: null, loader: null });
  provider.refreshIfNeeded = async () => auth;
  provider.withEgress = async (work) => work();
  provider.loaderFor = async () => ({
    baseURL: "agy://local",
    apiKey: "agy",
    async fetch(url, init) {
      calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return answer ? answer(String(url), JSON.parse(String(init.body))) : new Response("", { status: 500 });
    }
  });
  return { provider, calls };
}

test("agy-cli is a registered upstream everywhere a provider has to be known", () => {
  assert.ok(SITES.includes("agy-cli"), "its accounts have a site");
  assert.equal(normalizeSite("agy-cli"), "agy-cli", "and the site is not read as WorkBuddy");
  assert.equal(providerOfSite("agy-cli"), "agy-cli");
  assert.equal(SITE_PROVIDER["agy-cli"], "agy-cli");
  assert.equal(providerOfSiteName("agy-cli"), "agy-cli");
  assert.ok(PROVIDER_PREFIXES.includes("agy-cli"), "its model ids are namespaced like the others");
  assert.equal(PLUGINS["agy-cli-auth"].packageName, "@magpie-community/opencode-agy-cli-auth");
  assert.equal(PLUGINS["agy-cli-auth"].published, false);
});

test("the router creates the agy-cli provider", async (t) => {
  const env = await envFor(t);
  const stub = { accounts: async () => [], init: async () => {} };
  const r = new ProviderRouter({ env, workbuddy: stub, trae: stub, qoder: stub, codearts: stub, kiro: stub });
  assert.deepEqual(Object.keys(r.providers), ["workbuddy", "trae", "qoder", "codearts", "kiro", "agy-cli", "raccoon"]);
  assert.equal(r.providerNamed("agy-cli"), r.providers["agy-cli"]);
});

test("the plugin factory and its two sign-in methods are wired", async (t) => {
  const env = await envFor(t);
  const provider = new AgyCliProvider({ env });
  const factory = await provider.factoryFor();
  assert.equal(typeof factory, "function");
  const calls = [];
  provider.anonymousHooks = async () => ({
    auth: {
      methods: [
        { type: "oauth", label: "Sign in with Google", authorize: async () => { calls.push("google"); return { url: "https://accounts.google.com/x", method: "code", callback: async (code) => ({ type: "success", key: "agy", metadata: { email: code } }) }; } },
        { type: "oauth", label: "Add another Google account", authorize: async () => { calls.push("add"); return { url: "https://accounts.google.com/y", method: "code", callback: async (code) => ({ type: "success", key: "agy:home1", metadata: { email: code, agyHome: "home1" } }) }; } }
      ]
    }
  });
  const methods = await provider.signInMethods();
  assert.equal(methods.length, 2);
  assert.equal(methods[0].browser, true);
  assert.equal(methods[1].addAccount, true);
  const first = await provider.authorize("agy-cli", {});
  assert.equal(first.method, "code");
  assert.equal((await first.callback("a@b")).key, "agy");
  const second = await provider.authorize("agy-cli", { addAccount: true });
  assert.equal((await second.callback("c@d")).metadata.agyHome, "home1");
  assert.deepEqual(calls, ["google", "add"]);
});

test("a finished agy-cli sign-in is stored with its key and email", async (t) => {
  const env = await envFor(t);
  const provider = new AgyCliProvider({ env });
  provider.state = { version: 1, activeId: "", accounts: [] };
  provider.ready = true;
  const account = await provider.finishSignIn({ callback: async () => ({}) }, "agy-cli", {
    type: "success",
    key: "agy",
    metadata: { email: "{{secret:email:4e729345e63b512de4c333fc86f91eb4}}" }
  });
  assert.equal(account.id, "agy");
  assert.equal(account.site, "agy-cli");
  assert.equal(account.accountId, "{{secret:email:4e729345e63b512de4c333fc86f91eb4}}");
  const listed = await provider.accounts();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].site, "agy-cli");
});

test("a signed-in agy-cli account needs no access token", async (t) => {
  const env = await envFor(t);
  const provider = new AgyCliProvider({ env });
  provider.state = { version: 1, activeId: "", accounts: [] };
  provider.ready = true;
  await provider.finishSignIn({ callback: async () => ({}) }, "agy-cli", {
    type: "success",
    key: "agy",
    metadata: { email: "{{secret:email:4e729345e63b512de4c333fc86f91eb4}}" }
  });
  assert.equal(await provider.signedIn(), true);
});

test("a sign-in installs the agy CLI through the plugin's host hook when it is missing", async (t) => {
  const env = await envFor(t);
  const provider = new AgyCliProvider({ env });
  const calls = [];
  let installed = false;
  provider.withEgress = async (work) => work();
  provider.anonymousHooks = async () => ({
    auth: {
      cli: {
        installed: async () => {
          calls.push("installed");
          return installed;
        },
        install: async () => {
          calls.push("install");
          installed = true;
        }
      },
      methods: [{
        type: "oauth",
        label: "Sign in with Google",
        authorize: async () => ({ url: "https://accounts.google.com/x", method: "code", callback: async () => ({ type: "success", key: "agy" }) })
      }]
    }
  });
  const result = await provider.authorize("agy-cli", {});
  assert.equal(result.method, "code");
  // Checked before, installed once, checked again so a failed install is not
  // mistaken for success.
  assert.deepEqual(calls, ["installed", "install", "installed"]);
});

test("an already installed agy CLI is not downloaded again", async (t) => {
  const env = await envFor(t);
  const provider = new AgyCliProvider({ env });
  let installs = 0;
  provider.withEgress = async (work) => work();
  provider.anonymousHooks = async () => ({
    auth: {
      cli: {
        installed: async () => true,
        install: async () => { installs += 1; }
      },
      methods: [{ type: "oauth", label: "Sign in", authorize: async () => ({ url: "", method: "auto", callback: async () => ({ type: "success", key: "agy" }) }) }]
    }
  });
  await provider.authorize("agy-cli", {});
  assert.equal(installs, 0);
});

test("an install that leaves no runnable agy stops the sign-in with its reason", async (t) => {
  const env = await envFor(t);
  const provider = new AgyCliProvider({ env });
  provider.withEgress = async (work) => work();
  provider.anonymousHooks = async () => ({
    auth: {
      cli: {
        installed: async () => false,
        install: async () => {}
      },
      methods: [{ type: "oauth", label: "Sign in", authorize: async () => ({ url: "", method: "auto", callback: async () => ({ type: "success", key: "agy" }) }) }]
    }
  });
  await assert.rejects(() => provider.authorize("agy-cli", {}), /installed, but the plugin still can't run it/);
});

test("Lane's Windows nc.exe shim is copied where the plugin can run it", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows-only shim");
  const env = await envFor(t);
  const provider = new AgyCliProvider({ env });
  await provider.prepareNcShim();
  const target = process.env.AGY_BRIDGE_NC_EXE;
  assert.ok(target, "the override is set for the plugin");
  const stat = await fs.stat(target);
  assert.ok(stat.size > 0);
  assert.equal(path.basename(target), "nc.exe");
  // Idempotent: a second call leaves the same copy.
  const first = stat.mtimeMs;
  await provider.prepareNcShim();
  assert.equal((await fs.stat(target)).mtimeMs, first);
});

test("a chat is converted to Messages, sent through the plugin, and converted back", async (t) => {
  const env = await envFor(t);
  const { provider, calls } = stubProvider(env, { answer: () => messagesStream() });
  const response = await provider.chat({
    model: "gemini-3-flash",
    stream: true,
    messages: [
      { role: "system", content: "You are a coding agent." },
      { role: "user", content: "hi" }
    ]
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "agy://local/messages");
  assert.equal(calls[0].body.model, "gemini-3-flash");
  assert.equal(calls[0].body.system, "You are a coding agent.");
  assert.deepEqual(calls[0].body.messages, [{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  const events = parseSSEData(await response.text());
  assert.equal(events[0].choices[0].delta.role, "assistant");
  assert.equal(events.some((event) => event.choices?.[0]?.delta?.content === "hello from agy"), true);
  assert.equal(events[events.length - 1].choices[0].finish_reason, "stop");
  assert.equal(events[events.length - 1].usage.total_tokens, 12);
});

test("a refusal keeps its status and the plugin's words", async (t) => {
  const env = await envFor(t);
  const { provider } = stubProvider(env, {
    answer: () => new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "agy CLI not found on this machine" } }), { status: 503, headers: { "content-type": "application/json" } })
  });
  const response = await provider.chat({ model: "gemini-3-flash", messages: [{ role: "user", content: "hi" }] });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error.message, /agy CLI not found/);
});
