import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkBuddyProvider } from "../src/workbuddy.js";

// A provider with one account already signed in, and hooks standing in for
// the plugin's, so nothing here touches the network.
function providerWith(hooks, auth = { type: "oauth", access: "test", uid: "u1" }) {
  const provider = new WorkBuddyProvider({ hooks });
  provider.ready = true;
  provider.state = {
    version: 1,
    activeId: "u1",
    accounts: [{ id: "u1", label: "tester", enabled: true, auth }]
  };
  provider.sessions.set("u1", { id: "u1", auth, hooks, loader: null });
  return provider;
}

function modelHooks(models) {
  return {
    config(config) {
      config.provider.workbuddy = { models: {} };
    },
    provider: { models: async () => models }
  };
}

test("model discovery keeps WorkBuddy credit rates", async () => {
  const provider = providerWith(modelHooks({
    hy3: { name: "Hy3", limit: { context: 192000 }, rate: 0.34, rateWas: 1 },
    free: { name: "Free", limit: { context: 32000 }, free: true, rate: 0 },
    unknown: { name: "Unknown" }
  }));

  assert.deepEqual(await provider.listModels(), [
    {
      id: "hy3",
      name: "Hy3",
      context: 192000,
      owned_by: "workbuddy",
      image: false,
      rate: 0.34,
      rateWas: 1
    },
    {
      id: "free",
      name: "Free",
      context: 32000,
      owned_by: "workbuddy",
      image: false,
      free: true,
      rate: 0
    },
    {
      id: "unknown",
      name: "Unknown",
      context: 0,
      owned_by: "workbuddy",
      image: false
    }
  ]);
});

test("model discovery exposes image input under every plugin spelling", async () => {
  const provider = providerWith(modelHooks({
    byAttachment: { name: "A", attachment: true },
    byModalities: { name: "M", modalities: { input: ["text", "image"] } },
    byCapability: { name: "C", capabilities: { input: { image: true } } },
    byImages: { name: "I", images: true },
    textOnly: { name: "T", modalities: { input: ["text"] } }
  }));
  const models = await provider.listModels();
  const byId = Object.fromEntries(models.map((model) => [model.id, model]));
  assert.equal(byId.byAttachment.image, true);
  assert.equal(byId.byModalities.image, true);
  assert.equal(byId.byCapability.image, true);
  assert.equal(byId.byImages.image, true);
  assert.equal(byId.textOnly.image, false, "a text-only model stays text-only");
});

test("model discovery carries the real output limit", async () => {
  const provider = providerWith(modelHooks({
    "deepseek-v4.1-flash": { name: "Deepseek-V4.1-Flash", limit: { context: 1000000, output: 128000 } }
  }));
  assert.equal((await provider.listModels())[0].output, 128000);
  const fallback = providerWith(modelHooks({
    "deepseek-v4.1-flash": { name: "Deepseek-V4.1-Flash", limit: { context: 1000000 } }
  }));
  assert.equal((await fallback.listModels())[0].output, 128000, "declared catalogue has the config's value");
});

test("model discovery keeps WorkBuddy reasoning levels", async () => {  const provider = providerWith(modelHooks({
    hy3: {
      name: "Hy3",
      reasoning: true,
      variants: {
        low: { reasoningEffort: "low" },
        high: { reasoningEffort: "high" }
      }
    }
  }));

  assert.deepEqual((await provider.listModels())[0], {
    id: "hy3",
    name: "Hy3",
    context: 0,
    owned_by: "workbuddy",
    image: false,
    reasoning: true,
    efforts: ["low", "high"]
  });
});

test("the account's credits come from the plugin's usage hook", async () => {
  const provider = providerWith({
    auth: {
      usage: async (getAuth) => {
        const auth = await getAuth();
        return {
          plan: "Free",
          windows: [
            {
              name: "Credits",
              used: 11.4,
              amount: 296.4,
              limit: 2600,
              unit: "credits"
            }
          ],
          account: auth.access
        };
      }
    }
  });

  const usage = await provider.usage();
  assert.equal(usage.plan, "Free");
  assert.equal(usage.windows[0].amount, 296.4);
  assert.equal(usage.windows[0].limit, 2600);
});

test("a usage failure is reported, not thrown", async () => {
  const provider = providerWith({
    auth: {
      usage: async () => {
        throw new Error("meter is down");
      }
    }
  });

  assert.deepEqual(await provider.usage(), { error: "meter is down" });
});

test("usage is answered per account, not only for the active one", async () => {
  const seen = [];
  const hooks = {
    auth: {
      usage: async (getAuth) => {
        const auth = await getAuth();
        seen.push(auth.access);
        return { plan: auth.access };
      }
    }
  };
  const provider = new WorkBuddyProvider({ hooks });
  provider.ready = true;
  provider.state = {
    version: 1,
    activeId: "u1",
    accounts: [
      { id: "u1", label: "one", enabled: true, auth: { access: "first" } },
      { id: "u2", label: "two", enabled: true, auth: { access: "second" } }
    ]
  };
  provider.sessions.set("u1", { id: "u1", auth: { access: "first" }, hooks, loader: null });
  provider.sessions.set("u2", { id: "u2", auth: { access: "second" }, hooks, loader: null });

  assert.equal((await provider.usage()).plan, "first");
  assert.equal((await provider.usage("u2")).plan, "second");
  assert.deepEqual(seen, ["first", "second"]);
});

test("chat goes through the active account's loader", async () => {
  const calls = [];
  const hooks = {};
  const provider = new WorkBuddyProvider({ hooks });
  provider.ready = true;
  provider.state = {
    version: 1,
    activeId: "u2",
    accounts: [
      { id: "u1", label: "one", enabled: true, auth: { access: "first" } },
      { id: "u2", label: "two", enabled: true, auth: { access: "second" } }
    ]
  };
  for (const [id, access] of [["u1", "first"], ["u2", "second"]]) {
    provider.sessions.set(id, {
      id,
      auth: { access },
      hooks,
      loader: {
        baseURL: `https://example.test/${access}/v2`,
        fetch: async (url) => {
          calls.push(url);
          return new Response("ok");
        }
      }
    });
  }

  await provider.chat({ model: "hy3", messages: [] });
  assert.deepEqual(calls, ["https://example.test/second/v2/chat/completions"]);
});

test("a switched-off account is not the route", async () => {
  const provider = new WorkBuddyProvider({ hooks: {} });
  provider.ready = true;
  provider.state = {
    version: 1,
    activeId: "u1",
    accounts: [
      { id: "u1", label: "one", enabled: false, auth: { access: "first" } },
      { id: "u2", label: "two", enabled: true, auth: { access: "second" } }
    ]
  };
  provider.sessions.set("u1", { id: "u1", auth: { access: "first" }, hooks: {}, loader: null });

  assert.equal(await provider.signedIn(), false);
});

test("model discovery asks the plugin once per burst, not once per caller", async () => {
  let asked = 0;
  const provider = providerWith({
    config(config) {
      config.provider.workbuddy = { models: {} };
    },
    provider: {
      models: async () => {
        asked += 1;
        return { hy3: { name: "Hy3" } };
      }
    }
  });

  // The model routes ask twice per request (resolve, then rate); one load
  // must serve both.
  const [a, b] = await Promise.all([provider.listModels(), provider.listModels()]);
  assert.deepEqual(a, b);
  assert.equal(asked, 1);
  // And the second burst inside the cache window is not a new ask either.
  await provider.listModels();
  assert.equal(asked, 1);
});

test("an awaited sign-in result is stored without polling the callback again", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-signin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { LANE_DATA_DIR: dir };
  let polls = 0;
  const result = {
    site: "workbuddy",
    callback: async () => {
      polls += 1;
      return { type: "success", access: "a", refresh: "r", uid: "u9", accountId: "ninth" };
    }
  };
  const provider = new WorkBuddyProvider({ env });
  await provider.init();
  // The control center waits for the callback itself, then hands the outcome
  // over; the store must not poll the same state a second time.
  const auth = await result.callback();
  const stored = await provider.finishSignIn(result, "workbuddy", auth);
  assert.equal(stored.id, "u9");
  assert.equal(polls, 1);
  assert.equal(await provider.activeId(), "u9");
});

test("a relative plugin baseURL is resolved against the account's site", async () => {
  // The plugin's 0.1.34 switched baseURL from an absolute endpoint to a bare
  // path; Lane used to concatenate it straight into a fetch and every call
  // died with "Failed to parse URL from /chat/completions". Either shape
  // must now answer with a usable absolute base.
  const hooks = {
    auth: { loader: async () => ({ baseURL: "/v2", apiKey: "" }) }
  };
  const provider = providerWith(hooks);
  assert.equal(await provider.baseURL("u1"), "https://copilot.tencent.com/v2");

  // An absolute base is passed through untouched.
  hooks.auth.loader = async () => ({ baseURL: "https://copilot.tencent.com/v2//", apiKey: "" });
  assert.equal(await provider.baseURL("u1"), "https://copilot.tencent.com/v2");
});

test("an empty plugin baseURL means the account's own /v2", async () => {
  // From 0.1.33 the plugin reports baseURL "" and leaves the URL to each
  // model's api.url (/v2 for a chat, /v1 for a Messages model). Lane relays
  // chat completions, so the account's own /v2 is the base.
  const hooks = {
    auth: { loader: async () => ({ baseURL: "", apiKey: "" }) }
  };
  const provider = providerWith(hooks);
  assert.equal(await provider.baseURL("u1"), "https://copilot.tencent.com/v2");

  provider.state.accounts[0].site = "workbuddy-ai";
  assert.equal(await provider.baseURL("u1"), "https://www.workbuddy.ai/v2");
});

test("chat asks the absolute /v2 URL even when the plugin's baseURL is empty", async () => {
  // The regression the empty base caused: `${loader.baseURL}/chat/completions`
  // is a relative URL, which fetch refuses before any request is made.
  const calls = [];
  const hooks = {};
  const provider = new WorkBuddyProvider({ hooks });
  provider.ready = true;
  provider.state = {
    version: 1,
    activeId: "u1",
    accounts: [{ id: "u1", label: "one", enabled: true, auth: { access: "tok" } }]
  };
  provider.sessions.set("u1", {
    id: "u1",
    auth: { access: "tok" },
    hooks,
    loader: {
      baseURL: "",
      fetch: async (url) => {
        calls.push(String(url));
        return new Response("ok");
      }
    }
  });

  await provider.chat({ model: "hy3", messages: [] });
  assert.deepEqual(calls, ["https://copilot.tencent.com/v2/chat/completions"]);
});

test("an international account's catalogue is read under its own provider key", async () => {
  // The workbuddy-ai plugin declares provider."workbuddy-ai", not
  // provider."workbuddy"; asking for the domestic key made the overseas
  // catalogue empty with "plugin did not declare a provider".
  const hooks = {
    config: async (config) => {
      config.provider["workbuddy-ai"] = { models: { "fast-model": { name: "Fast" } } };
    },
    provider: {
      models: async (provider) => provider.models
    },
    auth: { loader: async () => ({ baseURL: "https://www.workbuddy.ai/v2", apiKey: "" }) }
  };
  const provider = providerWith(hooks);
  provider.state.accounts[0].site = "workbuddy-ai";
  // siteOf() answers from the account's site field.
  const list = await provider.listModels("u1");
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "fast-model");
});

test("a sign-in that ends needs the user told, in this app's words", async () => {
  // 0.2.x says "Sign in to it again in magpie: Providers → …". Lane is the
  // host here, not magpie, and has its own sign-in button; passing that line
  // to the quota card would tell the user to open a program they do not have.
  const hooks = {
    auth: {
      usage: async () => ({
        error: "WorkBuddy refused this account's sign-in (401); there is no refresh token to renew it with. Sign in to it again in magpie: Providers → WorkBuddy → this account's Sign in again.",
        signIn: "expired"
      })
    }
  };
  const provider = providerWith(hooks);
  const usage = await provider.usage();
  assert.doesNotMatch(String(usage.error), /magpie/i, "no other app's name reaches the card");
  assert.match(String(usage.error), /登录/, "it says what to do here");
  assert.equal(usage.signIn, "expired", "the alert survives the rewrite");
});
