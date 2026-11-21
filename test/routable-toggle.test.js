import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The 供模型 switch after account failover was enabled: several accounts of one
 * provider may serve at once. The renderer still mirrored the old exclusivity
 * rule, so switching one on flipped its siblings off locally even though the
 * backend kept them on. The pending state must follow only the clicked row.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNTS = fs.readFileSync(path.join(HERE, "..", "desktop/app/accounts.js"), "utf8");
const APP = fs.readFileSync(path.join(HERE, "..", "desktop/app.js"), "utf8");

function routableHandler(state, action) {
  const from = ACCOUNTS.indexOf('$("#account-list").addEventListener("change"');
  const to = ACCOUNTS.indexOf('$("#checkin-enabled")', from);
  assert.ok(from >= 0 && to > from, "the switch handler is found");
  const listeners = [];
  const $ = () => ({ addEventListener: (_type, handler) => listeners.push(handler) });
  new Function("$", "state", "accountAction", "renderAccounts", ACCOUNTS.slice(from, to))(
    $, state, action, () => {}
  );
  assert.equal(listeners.length, 1);
  return listeners[0];
}

function click(handler, id, checked) {
  const input = {
    checked,
    closest: () => ({ dataset: { id } })
  };
  handler({ target: { closest: () => input } });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("switching a second same-provider account on leaves the sibling's switch alone", async () => {
  const state = {
    routablePending: new Map([["wb-1", true]]),
    snapshot: {
      accounts: [
        { id: "wb-1", provider: "workbuddy", routable: true },
        { id: "wb-2", provider: "workbuddy", routable: false },
        { id: "tr-1", provider: "trae", routable: true }
      ]
    }
  };
  const pendingAction = deferred();
  const calls = [];
  const handler = routableHandler(state, (...args) => {
    calls.push(args);
    return pendingAction.promise;
  });

  click(handler, "wb-2", true);
  assert.equal(state.routablePending.get("wb-2"), true, "the clicked row is pending on");
  assert.equal(state.routablePending.get("wb-1"), true,
    "the other WorkBuddy row is not mirrored off");
  assert.equal(state.routablePending.has("tr-1"), false, "no unrelated row is touched");

  pendingAction.resolve();
  await flush();
  assert.equal(state.routablePending.has("wb-2"), false, "only the clicked row's pending is cleared");
  assert.equal(state.routablePending.get("wb-1"), true, "the sibling's own pending survives");
  assert.deepEqual(calls, [["routable", "wb-2", { routable: true }]]);
});

test("a slow reply does not clear a newer click on the same switch", async () => {
  const state = { routablePending: new Map(), snapshot: { accounts: [] } };
  const actions = [];
  const handler = routableHandler(state, () => {
    const next = deferred();
    actions.push(next);
    return next.promise;
  });

  click(handler, "wb-2", true);
  click(handler, "wb-2", false);
  assert.equal(state.routablePending.get("wb-2"), false);

  actions[0].resolve();
  await flush();
  assert.equal(state.routablePending.get("wb-2"), false,
    "the first reply must not delete the second click's pending state");

  actions[1].resolve();
  await flush();
  assert.equal(state.routablePending.has("wb-2"), false);
});

test("the switch tooltip no longer claims one account per provider", () => {
  assert.doesNotMatch(ACCOUNTS, /同一供应商只能开一个/);
  assert.match(ACCOUNTS, /同供应商可多开/);
});

/**
 * The shared refresh queue is part of the same display bug: an action awaiting
 * refresh used to return immediately when a poll was already running, so its
 * pending switch was cleared against the pre-click snapshot.
 */
test("a refresh requested during a poll resolves only after the fresh snapshot", async () => {
  const from = APP.indexOf("export async function refresh");
  const to = APP.indexOf("export function renderAccountIdentity", from);
  assert.ok(from >= 0 && to > from);
  const source = APP.slice(from, to).replace("export async function refresh", "async function refresh");
  const state = { refreshing: false, refreshQueued: null, snapshot: null };
  const reads = [];
  const window = {
    lane: {
      status: () => {
        const read = deferred();
        reads.push(read);
        return read.promise;
      }
    }
  };
  const rendered = [];
  const refresh = new Function("state", "window", "render", "toast", `${source}\nreturn refresh;`)(
    state, window, () => rendered.push(state.snapshot), () => {}
  );

  const first = refresh();
  const second = refresh({ quiet: true });
  const third = refresh();
  let secondSettled = false;
  second.then(() => { secondSettled = true; });

  reads[0].resolve({ accounts: [], version: "old" });
  await flush();
  assert.equal(reads.length, 2, "one trailing reload is queued, not dropped");
  assert.equal(secondSettled, false, "the queued caller is still waiting for fresh data");

  const fresh = { accounts: [{ id: "wb-2", routable: true }], version: "fresh" };
  reads[1].resolve(fresh);
  await Promise.all([first, second, third]);
  assert.equal(state.snapshot, fresh);
  assert.equal(state.refreshing, false);
  assert.equal(state.refreshQueued, null);
  assert.equal(rendered.length, 2, "the old and fresh snapshots render once each");
});
