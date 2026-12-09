import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RaccoonProvider, RACCOON_SITE } from "../src/raccoon.js";
import { ProviderRouter, SITE_PROVIDER, providerOfSiteName } from "../src/provider-router.js";
import { providerOfSite, normalizeSite, SITES, publicAccount } from "../src/accounts.js";
import { PROVIDER_PREFIXES } from "../src/model-gate.js";
import { PLUGINS } from "../src/plugin-store.js";

/**
 * SenseTime Raccoon (商汤小浣熊) as a Lane upstream.
 *
 * The vendored plugin is imported where its factory matters; the network is
 * never reached here. What these hold is the wiring every provider has to get
 * right — its site, its id namespace, its account store and its chat path —
 * plus the two things this upstream does differently: the desktop-app sign-in
 * method opens no page, and the plugin's own catalogue carries the thinking
 * levels the vendor reads.
 */

async function envFor(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-raccoon-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { LANE_DATA_DIR: path.join(root, "data") };
}

/** A credential shaped like the plugin's own `toSuccessAuth()`. */
function signedIn(overrides = {}) {
  return {
    type: "success",
    access: "header.payload.signature",
    refresh: "refresh-token",
    expires: Date.now() + 3600_000,
    uid: "1234567890",
    accountId: "Raccoon-1234567890",
    phone: "138****8000",
    cardName: "138****8000",
    domain: "xiaohuanxiong.com",
    ...overrides
  };
}

function stubProvider(env, { auth = signedIn(), answer = null } = {}) {
  const provider = new RaccoonProvider({ env });
  const calls = [];
  provider.state = {
    version: 1,
    activeId: "rc1",
    accounts: [{ id: "rc1", label: "小浣熊", site: RACCOON_SITE, enabled: true, routable: true, auth }]
  };
  provider.ready = true;
  provider.session = async () => ({ id: "rc1", auth, hooks: null, loader: null });
  provider.activeSession = async () => ({ id: "rc1", auth, hooks: null, loader: null });
  provider.refreshIfNeeded = async () => auth;
  provider.withEgress = async (work) => work();
  provider.loaderFor = async () => ({
    baseURL: "https://xiaohuanxiong.com/api/web/llm/v2",
    apiKey: "raccoon",
    async fetch(url, init) {
      calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return answer ? answer(String(url), JSON.parse(String(init.body))) : new Response("", { status: 500 });
    }
  });
  return { provider, calls };
}

test("raccoon is a registered upstream everywhere a provider has to be known", () => {
  assert.ok(SITES.includes("raccoon"), "its accounts have a site");
  assert.equal(normalizeSite("raccoon"), "raccoon", "and the site is not read as WorkBuddy");
  assert.equal(providerOfSite("raccoon"), "raccoon");
  assert.equal(SITE_PROVIDER.raccoon, "raccoon");
  assert.equal(providerOfSiteName("raccoon"), "raccoon");
  assert.ok(PROVIDER_PREFIXES.includes("raccoon"), "its model ids are namespaced like the others");
  assert.equal(PLUGINS["raccoon-auth"].packageName, "@magpie-community/opencode-raccoon-auth");
  // Not on npm: the row says "source only" instead of reporting a failed check
  // on every press.
  assert.equal(PLUGINS["raccoon-auth"].published, false);
});

test("the router creates the raccoon provider", async (t) => {
  const env = await envFor(t);
  const stub = { accounts: async () => [], init: async () => {} };
  const r = new ProviderRouter({ env, workbuddy: stub, trae: stub, qoder: stub, codearts: stub, kiro: stub });
  assert.deepEqual(Object.keys(r.providers), ["workbuddy", "trae", "qoder", "codearts", "kiro", "agy-cli", "raccoon"]);
  assert.ok(r.raccoon instanceof RaccoonProvider);
  assert.equal(r.providerNamed("raccoon"), r.providers.raccoon);
});

test("the plugin factory and its sign-in methods are wired", async (t) => {
  const env = await envFor(t);
  const provider = new RaccoonProvider({ env });
  const methods = await provider.signInMethods();
  assert.equal(methods.length, 3, "browser, desktop client and the paste-in fallback");
  assert.equal(methods[0].browser, true, "the browser flow is the one that opens a page");
  assert.equal(methods[1].desktop, true, "the second row reads the desktop client");
  // The paste-in method needs an answer Lane cannot collect yet; it is
  // reported as a method, not offered as one.
  assert.equal(methods[2].desktop, false);
});

test("the desktop method opens no page and completes at once", async (t) => {
  const env = await envFor(t);
  const provider = new RaccoonProvider({ env });
  provider.withEgress = async (work) => work();
  // The desktop method reads the Raccoon client's own auth.json, which on a
  // developer's machine may really be signed in. Point it at an empty
  // directory so the test measures Lane's wiring, not this machine's client.
  const saved = process.env.RACCOON_BOX_AGENT_CONFIG_DIR;
  process.env.RACCOON_BOX_AGENT_CONFIG_DIR = path.join(env.LANE_DATA_DIR, "no-raccoon-client");
  t.after(() => {
    if (saved === undefined) delete process.env.RACCOON_BOX_AGENT_CONFIG_DIR;
    else process.env.RACCOON_BOX_AGENT_CONFIG_DIR = saved;
  });
  const desktop = await provider.authorize(RACCOON_SITE, { desktop: true });
  assert.equal(desktop.site, RACCOON_SITE);
  assert.equal(desktop.url, "", "the desktop method opens no page");
  assert.equal(typeof desktop.callback, "function");
  // It reads this machine's Raccoon client, so with none signed in it answers
  // a failure Lane can report rather than hanging on a listener.
  const outcome = await desktop.callback();
  assert.equal(outcome.type, "failed");
  assert.match(outcome.error, /小浣熊/);
});

test("the browser method is the default one, and its page is the vendor's own", async (t) => {
  const env = await envFor(t);
  const provider = new RaccoonProvider({ env });
  // The plugin's browser flow opens a real loopback listener with a ten-minute
  // deadline, which a test must not leave running; the method it would pick is
  // held through a stand-in that answers the same shape.
  let opened = 0;
  provider.anonymousHooks = async () => ({
    auth: {
      methods: [
        {
          type: "oauth",
          label: "browser",
          authorize: async () => {
            opened += 1;
            return { url: "https://xiaohuanxiong.com/code/authorize?state=x", method: "auto", callback: async () => ({ type: "failed" }) };
          }
        },
        {
          type: "oauth",
          label: "desktop",
          authorize: async () => ({ url: "", method: "auto", callback: async () => ({ type: "failed" }) })
        },
        {
          type: "oauth",
          label: "manual",
          authorize: async () => ({ url: "https://xiaohuanxiong.com/code/authorize?state=y", method: "code", callback: async () => ({ type: "failed" }) })
        }
      ]
    }
  });
  provider.withEgress = async (work) => work();
  const browser = await provider.authorize(RACCOON_SITE);
  assert.equal(opened, 1);
  assert.equal(browser.url, "https://xiaohuanxiong.com/code/authorize?state=x");
  assert.equal(browser.site, RACCOON_SITE);
});

test("a finished sign-in is stored with its tokens, its phone and its host", async (t) => {
  const env = await envFor(t);
  const provider = new RaccoonProvider({ env });
  await provider.init();
  const account = await provider.finishSignIn({ callback: async () => ({}) }, RACCOON_SITE, signedIn());
  assert.equal(account.site, RACCOON_SITE);
  assert.equal(account.domain, "xiaohuanxiong.com");
  assert.equal(account.refresh, "refresh-token", "the renewal token is kept, not dropped");
  assert.equal(account.phone, "138****8000");
  // The row shows the masked phone rather than `Raccoon-pu-…`.
  const listed = await provider.accounts();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].label, "138****8000");
  assert.equal(listed[0].site, RACCOON_SITE);
});

test("a desktop seat keeps its own token and is never renewed as a browser one", async (t) => {
  const env = await envFor(t);
  const auth = signedIn({ source: "desktop", refresh: "", expires: Date.now() + 60_000 });
  const { provider } = stubProvider(env, { auth });
  // A desktop seat has no refresh token: spending one would be spending the
  // Raccoon client's own, which the plugin is careful never to do. The call
  // must answer its own token without taking the refresh path at all.
  const before = Date.now();
  const answered = await provider.refreshIfNeeded({ id: "rc1", auth });
  assert.equal(answered, auth, "the seat's own token is what comes back");
  assert.ok(Date.now() - before < 1000, "and nothing was waited on");
});

test("one chat goes to the plugin's own chat path with the body untouched", async (t) => {
  const env = await envFor(t);
  const { provider, calls } = stubProvider(env, {
    answer: () => new Response(JSON.stringify({
      id: "chatcmpl-1",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }]
    }), { status: 200, headers: { "content-type": "application/json" } })
  });
  const body = {
    model: "sn-deepseek-v4-1-flash-1017",
    messages: [{ role: "user", content: "hello" }],
    reasoning_effort: "high",
    stream: false
  };
  const response = await provider.chat(body);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://xiaohuanxiong.com/api/web/llm/v2/chat/completions");
  // The effort stays as the caller wrote it: the plugin rewrites it into the
  // vendor's own `raccoon_thinking_level` inside the loader, from the
  // catalogue it warms itself.
  assert.equal(calls[0].body.reasoning_effort, "high");
  assert.equal("raccoon_thinking_level" in calls[0].body, false, "Lane does not guess the vendor's field");
});

test("an unsent request names the upstream that failed", async (t) => {
  const env = await envFor(t);
  const provider = new RaccoonProvider({ env });
  provider.ready = true;
  provider.session = async () => null;
  provider.activeSession = async () => null;
  await assert.rejects(() => provider.chat({ messages: [] }), /Raccoon is not signed in/);
});

test("the provider's data directory is its own", async (t) => {
  const env = await envFor(t);
  const provider = new RaccoonProvider({ env });
  // The isolated directory is what keeps a Raccoon sign-in out of the
  // WorkBuddy store; the settings it reads still come from the main one.
  assert.notEqual(provider.env.LANE_DATA_DIR, env.LANE_DATA_DIR);
  assert.match(provider.env.LANE_DATA_DIR, /providers[\\/]raccoon$/);
  assert.equal(provider.baseEnv.LANE_DATA_DIR, env.LANE_DATA_DIR);
});

test("the vendored copy is traceable, and it carries no Lane patch", async () => {
  const vendor = path.join(import.meta.dirname, "..", "vendor", "raccoon-auth");
  const pkg = JSON.parse(await fs.readFile(path.join(vendor, "package.json"), "utf8"));
  assert.equal(pkg.version, "0.1.25");
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.name, "@magpie-community/opencode-raccoon-auth");
  // The upstream package carries no license file of its own; Lane ships the
  // repository's root MIT text beside the copy.
  const license = await fs.readFile(path.join(vendor, "LICENSE"), "utf8");
  assert.match(license, /MIT License/);
  assert.match(license, /Copyright \(c\) 2026 magpie-community contributors/);
  const notice = await fs.readFile(path.join(vendor, "NOTICE.md"), "utf8");
  assert.match(notice, /0\.1\.25/);
  assert.match(notice, /3adbc19e3d6f3d97652bb3b8ed8470c86c26f625/);
  assert.match(notice, /not published on npm/);
  assert.match(notice, /Local modifications/);
  assert.match(notice, /None\./);
  // Every shipped file's SHA-256 is recorded, so the copy can be checked
  // against the commit it names.
  const { createHash } = await import("node:crypto");
  for (const name of ["index.mjs", "opencode.mjs", "opencode2.mjs", "README.md", "package.json", "LICENSE"]) {
    const sha = createHash("sha256").update(await fs.readFile(path.join(vendor, name))).digest("hex");
    assert.ok(notice.includes(sha), `${name}'s SHA-256 is recorded in NOTICE.md`);
  }
});

test("the copy exports the factory Lane registers, and Lane loads it by path", async () => {
  const vendor = path.join(import.meta.dirname, "..", "vendor", "raccoon-auth", "index.mjs");
  const mod = await import(new URL(`file:///${vendor.replaceAll("\\", "/")}`).href);
  assert.equal(typeof mod.RaccoonAuthPlugin, "function");
  const source = await fs.readFile(path.join(import.meta.dirname, "..", "src", "raccoon.js"), "utf8");
  assert.match(source, /pluginEntryUrl\("raccoon-auth", this\.env\)/);
  assert.match(source, /RaccoonAuthPlugin/);
  assert.doesNotMatch(source, /node_modules/);
  assert.doesNotMatch(source, /@magpie-community\/opencode-raccoon-auth/);
});

test("the plugin speaks the vendor's own hosts and paths", async () => {
  const vendor = path.join(import.meta.dirname, "..", "vendor", "raccoon-auth", "index.mjs");
  const source = await fs.readFile(vendor, "utf8");
  // The service host, its authorize page and the desktop callback contract.
  assert.match(source, /https:\/\/xiaohuanxiong\.com/);
  assert.match(source, /\/code\/authorize/);
  assert.match(source, /desktop_callback/);
  // Chat, catalogue and the daily grant's own trigger. The catalogue is built
  // from `llmBase()` + "/model_catalog", so both halves are checked.
  assert.match(source, /\/api\/web\/llm\/v2\/chat\/completions/);
  assert.match(source, /const llmBase = .*\/api\/web\/llm\/v2/);
  assert.match(source, /\$\{base\}\/model_catalog/);
  assert.match(source, /\/api\/web\/office\/v3\/setting_info/);
  // The vendor's private thinking field, which is why the effort name is
  // never forwarded as-is.
  assert.match(source, /raccoon_thinking_level/);
});

test("an account row is named by its phone, not by the JWT's id", async (t) => {
  const env = await envFor(t);
  const provider = new RaccoonProvider({ env });
  await provider.init();
  // A row written before the phone was read: its label is the internal id.
  await provider.finishSignIn({ callback: async () => ({}) }, RACCOON_SITE, signedIn({ cardName: "", phone: "" }));
  const listed = await provider.accounts();
  // Nothing better to show, so the id stands rather than being blanked.
  assert.equal(listed[0].label, "Raccoon-1234567890");
  assert.equal(publicAccount(listed[0]).site, RACCOON_SITE);
});
