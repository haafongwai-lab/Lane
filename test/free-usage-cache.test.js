import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The per-account usage cache lives inside createControlCenter's closure and
 * needs a live provider to drive, so it cannot be exercised directly here.
 * What can be pinned is the properties whose loss caused real defects: the
 * cache is keyed per account (a single slot handed a second account the
 * first one's figures), a billed request revalidates the account it billed
 * (its balance moved; the others' did not, and re-reading every account per
 * request puts a billing call per account on the wire), and the read never
 * blocks a route or poll.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = fs.readFileSync(path.join(HERE, "..", "src", "control-center.js"), "utf8");

test("the per-account usage cache is keyed per account, not a single slot", () => {
  // A Map keyed by the account id; a bare `let freeUsageCache = null` is the
  // shape that leaked one account's figures into another's row.
  assert.match(SOURCE, /const freeUsageCache = new Map\(\)/);
  assert.match(SOURCE, /const key = String\(id \|\| ""\)/);
  assert.match(SOURCE, /freeUsageCache\.get\(key\)/);
  assert.match(SOURCE, /freeUsageCache\.set\(key,/);
  assert.doesNotMatch(SOURCE, /let freeUsageCache = null/);
});

test("a billed account's figure goes stale; the others keep theirs", () => {
  const invalidate = SOURCE.slice(
    SOURCE.indexOf("const invalidateUsage"),
    SOURCE.indexOf("const forgetUsage")
  );
  // Stale, not dropped: the last known balance keeps the quota card and the
  // account chip on screen while the revalidate runs behind the poll.
  assert.match(invalidate, /for \(const entry of usageCache\.values\(\)\) entry\.ttl = 0/);
  assert.match(invalidate, /freeUsageCache\.get\(String\(accountId\)\)/);
  assert.match(invalidate, /for \(const entry of freeUsageCache\.values\(\)\) entry\.at = 0/);
  assert.doesNotMatch(invalidate, /usageCache\.clear\(\)/,
    "dropping the figure blanks the card behind a fresh read");
  assert.doesNotMatch(invalidate, /freeUsageCache\.delete\(/);
});

test("an invalidation cannot be swallowed by a read already in flight", () => {
  // A billed request invalidates while a poll's billing read is still in
  // flight. Without a generation guard, that read lands with the pre-billing
  // balance and re-seeds a fresh TTL, so the stale figure is served for a
  // whole TTL. Both refreshes capture the generation at read start and only
  // write a fresh at/ttl when it still matches on landing.
  const refreshUsage = SOURCE.slice(
    SOURCE.indexOf("const refreshUsage"),
    SOURCE.indexOf("const cachedUsage")
  );
  assert.match(refreshUsage, /const startedGen = hit\?\.gen \?\? 0/);
  assert.match(refreshUsage, /current\?\.gen \?\? startedGen\) !== startedGen/,
    "a generation bumped mid-read marks the landing snapshot stale");
  assert.match(refreshUsage, /at: stale \? 0 : entry\.at/);
  assert.match(refreshUsage, /ttl: stale \? 0 : entry\.ttl/);

  const cachedAccountUsage = SOURCE.slice(
    SOURCE.indexOf("const cachedAccountUsage"),
    SOURCE.indexOf("const withCredits")
  );
  assert.match(cachedAccountUsage, /const startedGen = entry\?\.gen \?\? 0/);
  assert.match(cachedAccountUsage, /at: stale \? 0 : Date\.now\(\)/);

  const invalidate = SOURCE.slice(
    SOURCE.indexOf("const invalidateUsage"),
    SOURCE.indexOf("const forgetUsage")
  );
  assert.match(invalidate, /for \(const entry of usageCache\.values\(\)\) entry\.gen = \(entry\.gen \?\? 0\) \+ 1/);
  assert.match(invalidate, /entry\.gen = \(entry\.gen \?\? 0\) \+ 1/);
});

test("the quota card's read never blocks its caller either", () => {
  // Stale-while-revalidate, the same shape the per-account cache uses: a
  // chat followed by a page visit used to wait seconds on a fresh billing
  // read. The cached figure answers at once and the refresh runs behind.
  const fn = SOURCE.slice(
    SOURCE.indexOf("const cachedUsage"),
    SOURCE.indexOf("const invalidateUsage")
  );
  assert.match(fn, /return entry\.value/);
  assert.match(fn, /refreshUsage\(instance, id\)/);
  assert.doesNotMatch(fn, /await instance\.usage\(/);
  const refresh = SOURCE.slice(
    SOURCE.indexOf("const refreshUsage"),
    SOURCE.indexOf("const cachedUsage")
  );
  assert.match(refresh, /if \(hit\?\.refreshing\) return hit\.refreshing/,
    "concurrent callers share one billing read");
});

test("the relay names the account it billed when invalidating", () => {
  const relay = fs.readFileSync(path.join(HERE, "..", "src", "relay.js"), "utf8");
  assert.doesNotMatch(relay, /invalidateUsage\?\.\(\)/,
    "a bare call would re-read every account's balance after each request");
  assert.match(relay, /invalidateUsage\?\.\(options\.accountId\)/);
});

test("the accounts list reads credits through the same cache", () => {
  const status = SOURCE.slice(
    SOURCE.indexOf("async status()"),
    SOURCE.indexOf("async accounts()")
  );
  assert.match(status, /withCredits\(instance, accountList\)/);
  const withCredits = SOURCE.slice(
    SOURCE.indexOf("const withCredits"),
    SOURCE.indexOf("const activeAccount")
  );
  assert.match(withCredits, /cachedAccountUsage\(instance, account\.id\)/);
  assert.doesNotMatch(withCredits, /await instance\.usage\(/,
    "the status poll must not wait on a billing round trip");
});

test("changing the route drops both caches", () => {
  const forget = SOURCE.slice(
    SOURCE.indexOf("const forgetUsage"),
    SOURCE.indexOf("// Only the process that owns the gateway")
  );
  assert.match(forget, /usageCache\.clear\(\)/);
  assert.match(forget, /freeUsageCache\.clear\(\)/);
});

test("the per-account read never blocks its caller", () => {
  // Stale-while-revalidate: the call answers from cache (or null) and the
  // refresh runs behind, so the page's charts are never held for a round
  // trip. An `await instance.usage(...)` here would block it again.
  const fn = SOURCE.slice(
    SOURCE.indexOf("const cachedAccountUsage"),
    SOURCE.indexOf("const withCredits")
  );
  assert.match(fn, /Promise\.resolve\(freeUsageCache\.get\(key\)\?\.value \?\? null\)/);
  assert.doesNotMatch(fn, /await instance\.usage\(/);
});

test("the free-model report counts the whole journal, not one account's rows", () => {
  // Free models are a plan-level allowance and the route changes during a
  // day. Counting only the international account's rows showed "0 今日请求"
  // whenever a domestic account carried the traffic.
  const helper = SOURCE.slice(
    SOURCE.indexOf("const freeReportFor"),
    SOURCE.indexOf("const invalidateUsage")
  );
  assert.match(helper, /freeAllowance\(usage, rows, \{ accountId: source\.id \}\)/);
  // The helper picks one account for the allowance, but the journal it reads
  // is scoped to that account inside freeAllowance, not filtered here.
  assert.match(SOURCE, /report\.freeAllowance = await freeReportFor\(instance, rows, null, routeAccount\?\.id\)/);
  assert.match(SOURCE, /let freeReport = await freeReportFor\(instance, journal\.list\(\), accountList, account\?\.id\)/);
});

test("the model list's allowance follows the route account, not one fixed account", () => {
  // The model status used one global freeAllowance read from the overseas
  // account, so switching accounts kept showing the same exhausted models.
  // The route account now decides which allowance the model list reflects,
  // and a Trae route returns null instead of leaking a WorkBuddy account's
  // state into the model list.
  const helper = SOURCE.slice(
    SOURCE.indexOf("const freeReportFor"),
    SOURCE.indexOf("const invalidateUsage")
  );
  assert.match(helper, /routeId = null/);
  assert.match(helper, /const route = routeId \? list\.find\(\(item\) => item\.id === routeId\) : null/);
  assert.match(helper, /if \(routeId && !route\) return null/);
  // The route account alone decides; no overseas fallback may leak a
  // WorkBuddy state into a Trae route.
  // Only WorkBuddy publishes a Free-plan allowance. The fallback used to be
  // "anything that is not Trae", which would ask a Qoder account for a window
  // it does not have.
  assert.match(helper, /const candidates = route\s*\? \[route\]\s*: list\.filter\(\(item\) => item\.provider === "workbuddy"\)/);
  assert.doesNotMatch(helper, /overseas/,
    "a Trae route must not show a WorkBuddy account's allowance");
});
