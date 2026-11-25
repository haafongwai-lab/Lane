import test from "node:test";
import assert from "node:assert/strict";
import { summary, rangeDays, localDateKey, billedRates } from "../src/usage.js";

const at = (iso) => new Date(iso).getTime();

function request(overrides = {}) {
  return {
    id: "r1",
    agent: "claude-desktop",
    model: "deepseek-v4.1-flash",
    rate: 0.03,
    status: "complete",
    startedAt: at("2026-10-22T10:00:00"),
    inputTokens: 1_000_000,
    outputTokens: 0,
    totalTokens: 1_000_000,
    cachedTokens: 0,
    // What WorkBuddy charged, as the journal records it since it reads the
    // upstream's own `credit` report.
    credits: 0.03,
    creditsSource: "upstream",
    ...overrides
  };
}

const NOW = at("2026-10-22T18:00:00");

test("a range covers whole local days, including days with no traffic", () => {
  assert.equal(rangeDays("today"), 1);
  assert.equal(rangeDays("7d"), 7);
  assert.equal(rangeDays("nope"), 1);

  const report = summary([], { range: "7d", now: NOW });
  assert.equal(report.series.length, 7);
  assert.equal(report.series.at(-1).date, "2026-10-22");
  assert.equal(report.series[0].date, "2026-10-16");
  assert.deepEqual(report.totals, {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    billableTokens: 0,
    credits: 0,
    estimatedCredits: 0,
    unbilledRequests: 0,
    unbilledTokens: 0,
    failed: 0
  });
});

test("today only counts the current local day", () => {
  const rows = [
    request({ id: "a", startedAt: at("2026-10-22T00:05:00") }),
    request({ id: "b", startedAt: at("2026-10-21T23:55:00") })
  ];
  const report = summary(rows, { range: "today", now: NOW });
  assert.equal(report.totals.requests, 1);
  assert.equal(report.totals.credits, 0.03);
  assert.equal(report.series.length, 1);
});

test("billed credits are summed from what the upstream charged", () => {
  const rows = [
    request({ id: "a", inputTokens: 500_000, outputTokens: 500_000, totalTokens: 1_000_000, credits: 0.03 }),
    request({ id: "b", model: "hy3", rate: 1, inputTokens: 100_000, outputTokens: 20_000, totalTokens: 120_000, credits: 0.12 })
  ];
  const report = summary(rows, { range: "today", now: NOW });
  assert.equal(report.totals.totalTokens, 1_120_000);
  assert.equal(report.totals.credits, 0.15);
  assert.equal(report.totals.estimatedCredits, 0);
  assert.equal(report.models.length, 2);
  assert.equal(report.models[0].model, "hy3");
  assert.equal(report.models[0].share, 0.8);
  assert.equal(report.models[1].share.toFixed(2), "0.20");
});

test("a row the upstream did not cost is an estimate, never a billed credit", () => {
  // Rows written before the journal read the upstream's `credit` carry no
  // source; the token formula fills in, priced by the calibrated
  // credits-per-million rate — the row's declared multiple never costs.
  const rows = [request({ id: "a", creditsSource: undefined, credits: undefined, rate: 0.5 })];
  const report = summary(rows, { range: "today", now: NOW, rateFor: () => 0.5 });
  assert.equal(report.totals.credits, 0);
  assert.ok(Math.abs(report.totals.estimatedCredits - 0.5) < 1e-9);
  assert.equal(report.models[0].rate, 0.5);
});

test("an uncostable request counts its tokens but adds no credits", () => {
  const rows = [request({ id: "a", credits: undefined, creditsSource: undefined, rate: undefined })];
  const report = summary(rows, { range: "today", now: NOW });
  assert.equal(report.totals.totalTokens, 1_000_000);
  assert.equal(report.totals.credits, 0);
  assert.equal(report.totals.estimatedCredits, 0);
});

test("a cycle-billed upstream's rows are counted as unbilled traffic", () => {
  // Trae reports token counts but no per-request charge. Those rows must be
  // visible in the spend view as real traffic, not folded into a silent 0.
  const rows = [
    request({ id: "a", model: "DeepSeek-V4-Flash-Official-max", credits: null, creditsSource: "estimate", rate: 0.2 }),
    request({ id: "b", model: "DeepSeek-V4-Flash-Official-max", credits: null, creditsSource: "estimate", rate: 0.2, totalTokens: 400, inputTokens: 200, outputTokens: 200 }),
    request({ id: "c", model: "hy4free", credits: 0, creditsSource: "upstream" })
  ];
  const report = summary(rows, { range: "today", now: NOW });
  assert.equal(report.totals.requests, 3);
  assert.equal(report.totals.credits, 0);
  assert.equal(report.totals.unbilledRequests, 2);
  assert.equal(report.totals.unbilledTokens, 1_000_400);
  const trae = report.models.find((row) => row.model === "DeepSeek-V4-Flash-Official-max");
  assert.equal(trae.unbilledRequests, 2);
  assert.equal(trae.requests, 2);
  assert.equal(trae.credits, 0);
  assert.equal(report.series.at(-1).unbilledRequests, 2);
  assert.equal(report.previous.unbilledRequests, 0);
});

test("billed and estimated credits are never added", () => {
  const rows = [
    request({ id: "a", credits: 7.28, creditsSource: "upstream" }),
    request({ id: "b", credits: undefined, creditsSource: "estimate", rate: 0.11, inputTokens: 45_000, outputTokens: 500, totalTokens: 45_500 })
  ];
  const report = summary(rows, { range: "today", now: NOW, rateFor: () => 0.11 });
  assert.equal(report.totals.credits, 7.28);
  assert.ok(Math.abs(report.totals.estimatedCredits - 45_500 / 1e6 * 0.11) < 1e-9);
});

test("requests are counted per account per day", () => {
  const rows = [
    request({ id: "a", accountId: "wb", startedAt: at("2026-10-22T09:00:00") }),
    request({ id: "b", accountId: "wb", startedAt: at("2026-10-22T10:00:00") }),
    request({ id: "c", accountId: "ca", startedAt: at("2026-10-22T11:00:00") }),
    request({ id: "d", accountId: "ca", startedAt: at("2026-10-21T11:00:00") })
  ];
  const report = summary(rows, { range: "7d", now: NOW });
  const byId = new Map(report.accountDays.map((row) => [row.id, row]));
  assert.deepEqual(byId.get("wb").days, { "2026-10-22": 2 });
  assert.equal(byId.get("wb").total, 2);
  assert.equal(byId.get("ca").days["2026-10-22"], 1);
  assert.equal(byId.get("ca").days["2026-10-21"], 1);
});

test("billedRates calibrates a price only from enough billed traffic", () => {
  const rows = [
    request({ id: "a", model: "glm", credits: 5.4, creditsSource: "upstream", inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 }),
    request({ id: "b", model: "glm", credits: 5.4, creditsSource: "upstream", inputTokens: 500_000, outputTokens: 0, totalTokens: 500_000 }),
    // Too little billed traffic to trust an average.
    request({ id: "c", model: "tiny", credits: 0.01, creditsSource: "upstream", inputTokens: 500, outputTokens: 0, totalTokens: 500 }),
    // Estimate rows never feed the calibration.
    request({ id: "d", model: "deepseek", credits: 9, creditsSource: "estimate", inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 })
  ];
  const rates = billedRates(rows);
  assert.ok(Math.abs(rates.get("glm") - 7.2) < 1e-9);
  assert.equal(rates.has("tiny"), false);
  assert.equal(rates.has("deepseek"), false);

  // With no calibrated price, uncosted rows contribute tokens but no credits.
  const report = summary(
    [request({ id: "e", model: "deepseek", credits: undefined, creditsSource: undefined, rate: 0.11 })],
    { range: "today", now: NOW, rateFor: (id) => rates.get(id) ?? null }
  );
  assert.equal(report.totals.estimatedCredits, 0);
});

test("cached input never exceeds the input it came from", () => {
  const rows = [request({ inputTokens: 1000, totalTokens: 1000, cachedTokens: 5000, credits: 0.01 })];
  const report = summary(rows, { range: "today", now: NOW });
  assert.equal(report.totals.cachedTokens, 1000);
});

test("billable tokens exclude the cache-served part of the input", () => {
  const rows = [request({ inputTokens: 20_000, cachedTokens: 19_840, outputTokens: 50, totalTokens: 20_050 })];
  const report = summary(rows, { range: "today", now: NOW });
  assert.equal(report.totals.inputTokens, 20_000);
  assert.equal(report.totals.billableTokens, 20_000 - 19_840 + 50);
});

test("the previous period is the same length immediately before", () => {
  const rows = [
    request({ id: "now", startedAt: at("2026-10-22T12:00:00"), credits: 0.03, totalTokens: 1000 }),
    request({ id: "before", startedAt: at("2026-10-21T12:00:00"), credits: 0.09, totalTokens: 3000 }),
    request({ id: "older", startedAt: at("2026-10-20T12:00:00"), credits: 0.5, totalTokens: 5000 })
  ];
  const report = summary(rows, { range: "today", now: NOW });
  assert.deepEqual(report.previous, { requests: 1, credits: 0.09, estimatedCredits: 0, totalTokens: 3000, unbilledRequests: 0, unbilledTokens: 0 });
});

test("agents are grouped and failed requests counted", () => {
  const rows = [
    request({ id: "a", agent: "codex", credits: 0.02 }),
    request({ id: "b", agent: "codex", credits: 0.03, status: "error" })
  ];
  const report = summary(rows, { range: "today", now: NOW });
  assert.equal(report.totals.failed, 1);
  assert.deepEqual(report.agents, [{
    agent: "codex",
    requests: 2,
    inputTokens: 2_000_000,
    outputTokens: 0,
    totalTokens: 2_000_000,
    cachedTokens: 0,
    billableTokens: 2_000_000,
    credits: 0.05,
    estimatedCredits: 0,
    unbilledRequests: 0,
    unbilledTokens: 0,
    failed: 1
  }]);
});

test("a row with no usable start time is ignored", () => {
  const report = summary([request({ startedAt: null }), request({ id: "ok" })], { range: "today", now: NOW });
  assert.equal(report.totals.requests, 1);
});

test("localDateKey pads a date the way the series does", () => {
  assert.equal(localDateKey(new Date(2026, 0, 5)), "2026-01-05");
});

test("calibration and estimates use billable tokens, so hot and cold rows agree", () => {
  // Pricing by total tokens averaged a 990k-cache-hit request (0.5 credit)
  // with a cold read (5 credits) into 2.75/M, then charged both profiles the
  // same estimate. The bill is computed from tokens not served from cache,
  // plus output, so that is the comparable unit.
  const rows = [
    request({ id: "hot", model: "hy3", credits: 0.5, creditsSource: "upstream", inputTokens: 1_000_000, cachedTokens: 990_000, totalTokens: 1_000_000 }),
    request({ id: "cold", model: "hy3", credits: 5, creditsSource: "upstream", inputTokens: 1_000_000, cachedTokens: 0, totalTokens: 1_000_000 })
  ];
  const rates = billedRates(rows);
  // 5.5 credits over 1,010,000 billable tokens.
  assert.ok(Math.abs(rates.get("hy3") - 5.5 / 1.01) < 1e-9, `rate ${rates.get("hy3")}`);

  const report = summary([
    request({ id: "new-cold", model: "hy3", creditsSource: "estimate", inputTokens: 1_000_000, cachedTokens: 0, totalTokens: 1_000_000 }),
    request({ id: "new-hot", model: "hy3", creditsSource: "estimate", inputTokens: 1_000_000, cachedTokens: 990_000, totalTokens: 1_000_000 })
  ], { range: "today", now: NOW, rateFor: (id) => rates.get(id) ?? null });
  // Cold pays for its full million; hot pays for the 10k it actually read.
  const cold = report.models.find((row) => row.model === "hy3");
  assert.ok(cold, "the model is present");
  assert.ok(Math.abs(report.totals.estimatedCredits - (1_000_000 + 10_000) / 1e6 * (5.5 / 1.01)) < 1e-6,
    `estimated ${report.totals.estimatedCredits}`);
});
