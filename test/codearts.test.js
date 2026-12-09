import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ProviderRouter, SITE_PROVIDER, providerOfSiteName } from "../src/provider-router.js";
import { providerOfSite, SITES } from "../src/accounts.js";
import { setModelEnabled, normaliseIds, PROVIDER_PREFIXES } from "../src/model-gate.js";
import { PLUGINS, pluginEntryUrl, pluginInfo } from "../src/plugin-store.js";
import { runCheckins, readCheckin } from "../src/checkin.js";
import { classifyHost } from "../src/egress.js";
import { classifyPath } from "../src/egress-paths.js";
import { normalizeRoles } from "../src/codearts.js";
import { rendererSource } from "./renderer-source.js";

/**
 * CodeArts (华为云码道) is the fourth upstream. Its package serves two
 * providers — CodeArts and OfficeAce — but Lane registers CodeArts only, and
 * one factory serves both stations (mainland and international), so the site
 * names the station. These pin the shape the rest of Lane depends on: the site
 * map, the model-id prefix, that only the CodeArts factory is wired, and that
 * the daily claim reaches the plugin's own `auth.checkin` hook.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const read = (rel) => fs.readFile(path.join(ROOT, rel), "utf8");

async function tempEnv(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-codearts-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { LANE_DATA_DIR: dir };
}

function fakeProvider(name, accounts, models) {
  return {
    init: async () => {},
    activeId: async () => accounts[0]?.id || "",
    accounts: async () => accounts,
    listModels: async (id) => models[id || accounts[0]?.id] || [],
    chat: async () => new Response("ok"),
    usage: async () => ({ plan: "Trial" }),
    activate: async (id) => ({ id }),
    setEnabled: async (id, enabled) => ({ id, enabled }),
    setRoutable: async (id, routable) => ({ id, routable }),
    forget: async (id) => ({ removed: id })
  };
}

test("the router knows every provider and maps both CodeArts sites to one", () => {
  assert.deepEqual(Object.keys(SITE_PROVIDER).sort(), [
    "agy-cli", "codearts", "codearts-intl", "kiro", "qoder", "qoder-cn", "raccoon", "trae-cn", "trae-global", "workbuddy", "workbuddy-ai"
  ]);
  assert.equal(providerOfSiteName("codearts"), "codearts");
  assert.equal(providerOfSiteName("codearts-intl"), "codearts");
  // The account store and the "one account per upstream" rule must agree.
  assert.equal(providerOfSite("codearts"), "codearts");
  assert.equal(providerOfSite("codearts-intl"), "codearts");
  assert.ok(SITES.includes("codearts"));
  assert.ok(SITES.includes("codearts-intl"));
  // A site that only looks like CodeArts is not it.
  assert.equal(providerOfSite("codearts-fake"), "workbuddy");
});

test("CodeArts models are namespaced once, and a bare id resolves", async (t) => {
  const env = await tempEnv(t);
  const workbuddy = fakeProvider("wb", [], {});
  const trae = fakeProvider("trae", [], {});
  const qoder = fakeProvider("qoder", [], {});
  const codearts = fakeProvider("codearts", [
    { id: "ca-1", label: "CodeArts", provider: "codearts", site: "codearts", enabled: true, routable: true }
  ], {
    "ca-1": [{ id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" }, { id: "glm-5.3", name: "GLM-5.3" }]
  });
  const r = new ProviderRouter({ env, workbuddy, trae, qoder, codearts });
  const catalogue = await r.catalogue();
  assert.deepEqual(catalogue.map((m) => m.id), ["codearts:deepseek-v4.1-flash", "codearts:glm-5.3"]);
  assert.equal(catalogue.some((m) => /codearts:codearts:/.test(m.id)), false, "the prefix is not stacked");
  // The router serves every provider, in the order the UI lists them.
  assert.deepEqual(Object.keys(r.providers), ["workbuddy", "trae", "qoder", "codearts", "kiro", "agy-cli", "raccoon"]);

  // Resolution applies the allowlist; name the model the reads below resolve.
  await setModelEnabled("codearts:deepseek-v4.1-flash", true, env, "codearts");

  const prefixed = await r.resolveModel("codearts:deepseek-v4.1-flash");
  assert.equal(prefixed.known, true);
  assert.equal(prefixed.provider, "codearts");
  assert.equal(prefixed.accountId, "ca-1");
  assert.equal(prefixed.id, "deepseek-v4.1-flash", "the upstream gets its own id");

  const bare = await r.resolveModel("deepseek-v4.1-flash");
  assert.equal(bare.known, true, "a client that still says the bare id is not refused");
  assert.equal(bare.accountId, "ca-1");

  // A model nobody added is refused, even though the upstream lists it.
  const refused = await r.resolveModel("codearts:glm-5.3");
  assert.equal(refused.known, false);
});

test("the model allowlist knows every provider prefix", () => {
  // One list drives the id builder, the allowlist key and the migration: a
  // provider missing from it either stacks its prefix or serves a model
  // nobody added.
  assert.ok(PROVIDER_PREFIXES.includes("codearts"));
  assert.equal(normaliseIds(["codearts:codearts:glm-5.3"]).length, 0, "a stacked prefix is dropped");
  assert.deepEqual(normaliseIds(["codearts:glm-5.3"]), ["codearts:glm-5.3"]);
});

test("only the CodeArts factory is wired; OfficeAce stays out", async () => {
  const source = await read("src/codearts.js");
  assert.match(source, /CodeArtsAuthPlugin/);
  // The package exports OfficeAceAuthPlugin too. Registering it would create a
  // provider Lane's router, sites and store know nothing about.
  assert.doesNotMatch(source, /OfficeAceAuthPlugin/);
  assert.doesNotMatch(source, /officeace/);
});

test("Lane loads the CodeArts copy by path, not from node_modules", async () => {
  const source = await read("src/codearts.js");
  assert.match(source, /pluginEntryUrl\("codearts-auth", this\.env\)/);
  assert.doesNotMatch(source, /node_modules/);
  assert.doesNotMatch(source, /@magpie-community\/opencode-codearts-auth/);
});

test("the vendored copy is registered, listed and loadable", async (t) => {
  assert.ok(PLUGINS["codearts-auth"], "the plugin registry knows the key");
  const env = await tempEnv(t);
  const url = await pluginEntryUrl("codearts-auth", env);
  assert.match(url.href, /vendor\/codearts-auth\/index\.mjs$/);
  const info = await pluginInfo("codearts-auth", env);
  assert.equal(info.version, "0.3.35");
  assert.equal(info.license, "MIT");
  assert.match(info.sha, /^[a-f0-9]{64}$/);
  // The package is not on npm, so the updater must not promise a check it
  // cannot make.
  assert.equal(info.published, false);
});

test("the vendored plugin exports what Lane registers", async () => {
  const mod = await import(new URL("../vendor/codearts-auth/index.mjs", import.meta.url).href);
  for (const name of ["CodeArtsAuthPlugin", "OfficeAceAuthPlugin"]) {
    assert.equal(typeof mod[name], "function", name);
  }
  // The factory Lane calls answers with the provider id it routes under.
  const hooks = await mod.CodeArtsAuthPlugin({ client: { auth: { set: async () => {} } } });
  assert.equal(hooks.auth.provider, "codearts");
  assert.equal(typeof hooks.auth.loader, "function");
  assert.equal(typeof hooks.auth.refresh, "function");
  assert.equal(typeof hooks.auth.usage, "function");
  assert.equal(typeof hooks.auth.checkin, "function");
  // Two browser methods, one per station, plus the IDE method when the
  // CodeArts Agent is installed here.
  const labels = hooks.auth.methods.map((item) => String(item.label || ""));
  assert.ok(labels.some((label) => /^Sign in with Huawei Cloud$/.test(label)), "mainland browser sign-in");
  assert.ok(labels.some((label) => /International/.test(label)), "international browser sign-in");
});

test("each station picks its own browser sign-in method", async (t) => {
  const env = await tempEnv(t);
  const { CodeArtsProvider } = await import("../src/codearts.js");
  const provider = new CodeArtsProvider({ env });
  await provider.init();
  // The method chosen is the one whose label matches the station: asking the
  // mainland site for the international page would send the user to the wrong
  // Huawei Cloud login.
  const hooks = await provider.anonymousHooks("codearts");
  const browser = hooks.auth.methods.filter((item) => /huawei cloud/i.test(String(item.label || "")));
  assert.equal(browser.length, 2);
  const mainland = browser.find((item) => !/International/i.test(item.label));
  const intl = browser.find((item) => /International/i.test(item.label));
  assert.ok(mainland, "the mainland method is there");
  assert.ok(intl, "the international method is there");
  // Both are browser flows: they return a URL and a callback.
  for (const method of [mainland, intl]) {
    assert.equal(method.type, "oauth");
    assert.equal(typeof method.authorize, "function");
  }
});

test("a CodeArts account's station comes from its credential", async (t) => {
  const env = await tempEnv(t);
  const { CodeArtsProvider } = await import("../src/codearts.js");
  const provider = new CodeArtsProvider({ env });
  await provider.init();
  // An international sign-in stores `station: "international"` on the
  // credential; the site recorded beside it is only the fallback.
  provider.state = {
    version: 1,
    activeId: "ca-intl",
    accounts: [
      {
        id: "ca-intl",
        site: "codearts",
        auth: { type: "oauth", access: JSON.stringify({ access_key_id: "a", station: "international" }) }
      },
      {
        id: "ca-cn",
        site: "codearts",
        auth: { type: "oauth", access: JSON.stringify({ access_key_id: "b" }) }
      },
      {
        // A credential that cannot be parsed must not throw; the site stands.
        id: "ca-broken",
        site: "codearts-intl",
        auth: { type: "oauth", access: "not json" }
      }
    ]
  };
  assert.equal(await provider.siteOf("ca-intl"), "codearts-intl");
  assert.equal(await provider.siteOf("ca-cn"), "codearts");
  assert.equal(await provider.siteOf("ca-broken"), "codearts-intl");
});

test("the daily check-in claims through the plugin's hook, credit included", async (t) => {
  const env = await tempEnv(t);
  const calls = [];
  const account = { id: "ca-1", label: "CodeArts", enabled: true };
  const provider = {
    accounts: async () => [account],
    session: async (id) => (id === "ca-1"
      ? {
        id,
        auth: { type: "oauth", access: "a", uid: "ca-1" },
        hooks: {
          auth: {
            // The shape the CodeArts plugin returns: the day's claim, in credits.
            checkin: async () => {
              calls.push("hook");
              return { outcome: "claimed", credit: 1000, message: "+1000 积分" };
            }
          }
        }
      }
      : null),
    refreshIfNeeded: async () => ({}),
    siteOf: async () => "codearts"
  };
  const run = await runCheckins({
    provider,
    env,
    now: new Date("2026-11-21T10:00:00"),
    force: true,
    // A WorkBuddy HTTP fallback would call this; the hook must win first.
    fetchImpl: async () => {
      calls.push("http");
      throw new Error("the WorkBuddy check-in path must not run for CodeArts");
    }
  });
  assert.deepEqual(calls, ["hook"], "the plugin's hook is used, not Lane's HTTP path");
  assert.equal(run.results[0].status, "done");
  assert.equal(run.results[0].reward, "1000");
  const state = await readCheckin(env);
  assert.equal(state.accounts["ca-1"].status, "done");
  assert.equal(state.accounts["ca-1"].reward, "1000");
});

test("an international CodeArts account with no daily claim is unavailable, not failed", async (t) => {
  const env = await tempEnv(t);
  const provider = {
    accounts: async () => [{ id: "ca-intl", label: "CodeArts 国际站", enabled: true }],
    session: async (id) => ({
      id,
      auth: { type: "oauth", access: "a", uid: "ca-intl" },
      // The international station has no 「每日领取」: the plugin answers
      // "inactive", which Lane records as unavailable and never retries.
      hooks: { auth: { checkin: async () => ({ outcome: "inactive", message: "no daily check-in on this station" }) } }
    }),
    refreshIfNeeded: async () => ({}),
    siteOf: async () => "codearts-intl"
  };
  const run = await runCheckins({
    provider, env, now: new Date("2026-11-21T10:00:00"), force: true,
    fetchImpl: async () => { throw new Error("must not run"); }
  });
  assert.equal(run.results[0].status, "unavailable");
  assert.doesNotMatch(run.results[0].error || "", /must not run/);
});

test("every host and path the CodeArts copy names is a known upstream", () => {
  // The bundle names OfficeAce's hosts and endpoints too, which Lane does not
  // wire. Listing them keeps the audit honest about what the file contains;
  // what matters is that none of them reads as a third party.
  for (const host of [
    "snap-access.cn-north-4.myhuaweicloud.com",
    "snap-access.ap-southeast-1.myhuaweicloud.com",
    "opengw.developer.huaweicloud.com",
    "sts.cn-north-4.myhuaweicloud.com",
    "iam.cn-north-4.myhuaweicloud.com",
    "codearts.huaweicloud.com",
    "codearts.ap-southeast-1.huaweicloud.com",
    "auth.huaweicloud.com",
    "agentarts.cn-southwest-2.myhuaweicloud.com",
    "officeace.cn-southwest-2.huaweicloud-agentarts.com",
    "api.modelarts-maas.com"
  ]) {
    assert.notEqual(classifyHost(host), "third-party", host);
  }
  for (const pathname of [
    "/api/v2/chat/completions",
    "/v1/model/builtin",
    "/v1/ops/delivery",
    "/v1/ops/claim",
    "/v1/ops/confirm",
    "/snap-manager/v1/statistics/plugin",
    "/api/v1/gateway/config",
    "/oauth/callback"
  ]) {
    assert.notEqual(classifyPath(pathname), "unknown", pathname);
  }
});

test("the account page names and marks CodeArts", () => {
  const app = rendererSource();
  assert.match(app, /codearts: "CodeArts"/);
  assert.match(app, /codearts-intl/);
  assert.match(app, /assets\/codearts-official\.svg/);
  // The route node's square slot is shared with Qoder, whose tile has the same
  // shape; a circle would clip Huawei's flat mark.
  assert.match(app, /provider === "codearts"/);
});

/**
 * OpenAI's `developer` role is the one CodeArts refuses, with a wording that
 * names no role at all: `InferHub.001001044.400` "Message role cannot empty".
 *
 * It reached Lane as a model-specific failure — DeepSeek Harness sends
 * `developer` for the system prompt whenever it treats the model as one that
 * reasons, so a model declared with `reasoningEfforts` failed while its
 * neighbours, declared without, answered. The model was never the difference;
 * the role the client chose was. Measured against the live gateway on
 * 2026-11-21: `role: "developer"` answers 400 / 001001044.400 on every CodeArts
 * model, `role: "system"` answers 200 on the same body.
 */
test("OpenAI's developer role becomes the system role CodeArts takes", () => {
  const mapped = normalizeRoles([
    { role: "developer", content: "be nice" },
    { role: "user", content: "hi" }
  ]);
  assert.deepEqual(mapped.map((message) => message.role), ["system", "user"]);
  // The content is untouched: only the role word changes.
  assert.equal(mapped[0].content, "be nice");
});

test("only the developer role is rewritten; the four CodeArts takes are left alone", () => {
  const messages = [
    { role: "system", content: "a" },
    { role: "user", content: "b" },
    { role: "assistant", content: "c" },
    { role: "tool", tool_call_id: "x", content: "d" }
  ];
  // The same array comes back when nothing needs rewriting, so a chat that was
  // already valid is not rebuilt for nothing.
  assert.equal(normalizeRoles(messages), messages);
});

test("an unknown or empty role is left for the upstream to name", () => {
  // Guessing would turn a client's malformed request into a request that
  // silently means something else. CodeArts' own refusal describes it.
  for (const role of ["", "human", "Assistant", " user", null, undefined]) {
    const messages = [{ role, content: "hi" }];
    assert.equal(normalizeRoles(messages), messages, `role ${JSON.stringify(role)} is not guessed at`);
  }
});

test("the chat path applies the role mapping before anything is sent", async () => {
  const source = await fs.readFile(new URL("../src/codearts.js", import.meta.url), "utf8");
  // The mapping has to run on the body the request is built from, ahead of the
  // redaction pass that walks it.
  assert.match(source, /messages:\s*normalizeRoles\(body\.messages\)/);
  const at = source.indexOf("normalizeRoles(body.messages)");
  const redactAt = source.indexOf("redactBody(", at);
  assert.ok(redactAt > at, "the roles are normalised before the body is redacted");
});
