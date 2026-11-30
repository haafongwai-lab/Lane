import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProviderRouter } from "../src/provider-router.js";
import { createControlCenter } from "../src/control-center.js";

/**
 * One sign-in per site must really mean one flow. The slot used to be checked
 * and only filled after `authorize()` resolved, so two clicks both passed the
 * check and started two browser flows; the first flow's cleanup then freed the
 * slot while the second was still pending. The provider is stubbed: this is a
 * test of the control plane's bookkeeping, not of a real browser round trip.
 */

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stubProvider(t) {
  const saved = {
    init: ProviderRouter.prototype.init,
    authorize: ProviderRouter.prototype.authorize,
    finishSignIn: ProviderRouter.prototype.finishSignIn
  };
  t.after(() => {
    ProviderRouter.prototype.init = saved.init;
    ProviderRouter.prototype.authorize = saved.authorize;
    ProviderRouter.prototype.finishSignIn = saved.finishSignIn;
  });
  ProviderRouter.prototype.init = async function init() { return this; };
  ProviderRouter.prototype.finishSignIn = async function finishSignIn() { return {}; };
}

async function tempControl(t, { callbackMs = 40 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-signin-once-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    LANE_DATA_DIR: dir,
    USERPROFILE: path.join(dir, "home"),
    APPDATA: path.join(dir, "appdata")
  };
  const control = createControlCenter({ env, checkins: false, port: 0, host: "127.0.0.1" });
  t.after(() => control.stop().catch(() => {}));
  const calls = [];
  ProviderRouter.prototype.authorize = async function authorize(site) {
    calls.push(site);
    const n = calls.length;
    await delay(20);
    return {
      url: `https://example.test/signin/${n}`,
      site,
      instructions: "stub",
      async callback() {
        await delay(callbackMs);
        return { type: "success", access: `access-${n}`, uid: "", accountId: "" };
      }
    };
  };
  return { control, calls };
}

test("concurrent sign-ins for one site share one authorize flow", async (t) => {
  stubProvider(t);
  const { control, calls } = await tempControl(t, { callbackMs: 60 });

  const [first, second] = await Promise.all([
    control.signIn({ site: "workbuddy" }),
    control.signIn({ site: "workbuddy" })
  ]);
  assert.equal(calls.length, 1, "the second click joined instead of authorizing again");
  assert.equal(first.pending, true);
  assert.equal(first.url, second.url, "both callers open the same browser page");

  // Still inside the callback window: the slot must not have been cleared.
  const third = await control.signIn({ site: "workbuddy" });
  assert.equal(calls.length, 1, "the slot stays held until the flow closes");
  assert.equal(third.url, first.url);

  await delay(100);
  // The flow closed, so a new click may start a new one.
  const fourth = await control.signIn({ site: "workbuddy" });
  assert.equal(calls.length, 2);
  assert.notEqual(fourth.url, first.url);
  await delay(80);
});

test("a failed authorize releases the slot for the next attempt", async (t) => {
  stubProvider(t);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-signin-fail-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, LANE_DATA_DIR: dir, USERPROFILE: path.join(dir, "home"), APPDATA: path.join(dir, "appdata") };
  const control = createControlCenter({ env, checkins: false, port: 0, host: "127.0.0.1" });
  t.after(() => control.stop().catch(() => {}));
  let calls = 0;
  ProviderRouter.prototype.authorize = async function authorize() {
    calls += 1;
    await delay(10);
    throw new Error("provider is not ready");
  };

  const results = await Promise.allSettled([
    control.signIn({ site: "workbuddy" }),
    control.signIn({ site: "workbuddy" })
  ]);
  assert.equal(calls, 1, "the second caller waited for the failing flow");
  assert.equal(results.filter((result) => result.status === "rejected").length, 2);
  assert.match(results[0].reason.message, /provider is not ready/);

  await assert.rejects(() => control.signIn({ site: "workbuddy" }), /provider is not ready/);
  assert.equal(calls, 2, "a later attempt is allowed again");
});