import fs from "node:fs/promises";
import path from "node:path";
import { dataDir } from "./config.js";
import { creditWindowOf } from "./credit-window.js";
import { crossProcessLock, providerOfSite } from "./accounts.js";
import { writeTextAtomic } from "./agents/store.js";

/**
 * Actual credit consumption per account and local day.
 *
 * WorkBuddy can report a per-request charge, but Trae, Qoder and CodeArts
 * generally cannot: their chat answers carry token counts only. Their account
 * pages do, however, report how much of a credit window has been used. This
 * ledger reads that same window the quota card uses and stores its increase,
 * so every provider is measured in its own real credits rather than estimated
 * from tokens.
 *
 * A lower reading than the previous one means the window reset (or the vendor
 * replaced the pool): the current reading is then the consumption since that
 * reset, never a negative delta. The first reading of a day is only a
 * baseline — it cannot tell how much was spent before Lane saw it, so it does
 * not invent a daily total for time that predates it.
 */

const FILE = "credit-consumption.json";

function dayKey(at) {
  const date = new Date(at);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function fileOf(env) {
  return path.join(dataDir(env), FILE);
}

async function readState(env) {
  try {
    const parsed = JSON.parse(await fs.readFile(fileOf(env), "utf8"));
    return parsed && typeof parsed === "object" && parsed.accounts && typeof parsed.accounts === "object"
      ? parsed
      : { version: 1, accounts: {} };
  } catch (error) {
    if (error?.code === "ENOENT") return { version: 1, accounts: {} };
    throw error;
  }
}

function usedOf(usage) {
  if (!usage || usage.error) return null;
  const window = creditWindowOf(usage);
  if (!window) return null;
  // A dollar entitlement is money, not credits. Mixing it into a credit line
  // would invent an exchange rate that Lane does not have.
  if (window.unit && window.unit !== "credits") return null;
  const amount = Number(window.amount);
  if (Number.isFinite(amount) && amount >= 0) return amount;
  const limit = Number(window.limit);
  const percent = Number(window.used);
  // Some windows report only a percentage. It is still the vendor's own
  // meter, unlike a price guessed from token counts.
  if (Number.isFinite(limit) && limit > 0 && Number.isFinite(percent)) {
    return Math.max(0, (percent / 100) * limit);
  }
  return null;
}

/** Records one account's credit-window reading and returns its day entry. */
export async function recordConsumption({ env = process.env, accountId, usage, at = Date.now() }) {
  const id = String(accountId || "").trim();
  const used = usedOf(usage);
  if (!id || used == null) return null;
  const date = dayKey(at);
  return crossProcessLock(path.join(dataDir(env), "credit-consumption"), async () => {
    const state = await readState(env);
    const account = state.accounts[id] || { days: {} };
    const previous = account.days[date];
    // An unchanged reading costs no write: the status poll can read the same
    // window once a minute without growing either the file or the totals.
    if (previous && Number(previous.used) === used) return { date, ...previous };
    const consumed = previous
      ? Math.max(0, Number(previous.consumed) || 0) + (used >= Number(previous.used) ? used - Number(previous.used) : used)
      : 0;
    const entry = { used, consumed, at };
    account.days[date] = entry;
    state.accounts[id] = account;
    await writeTextAtomic(fileOf(env), `${JSON.stringify(state, null, 2)}\n`);
    return { date, ...entry };
  });
}

/**
 * The daily per-account credit series for the chart.
 *
 * `rows` supplies older WorkBuddy requests whose upstream actually billed
 * them. A day covered by the ledger wins over those rows, so a charge is never
 * counted twice. Days before the ledger existed keep that real per-request
 * history instead of becoming blank.
 */
export async function consumptionSeries({ env = process.env, accounts = [], rows = [], dates = [] }) {
  let ledger = { accounts: {} };
  try {
    ledger = await readState(env);
  } catch {
    // A broken ledger must not hide the journal's real billing history.
  }
  const wanted = new Set(dates);
  const byAccount = new Map();
  for (const account of accounts) {
    if (account?.id) byAccount.set(account.id, account);
  }
  const ids = new Set([...byAccount.keys(), ...Object.keys(ledger.accounts || {})]);
  // Actual per-request history belongs to its account too, even when the
  // account has since been removed from the list.
  for (const row of rows) {
    if (row?.accountId && row.creditsSource === "upstream" && Number.isFinite(row.credits)) ids.add(row.accountId);
  }

  const out = [];
  for (const id of ids) {
    const current = byAccount.get(id);
    // Only the accounts currently in the model pool get a line. A historical
    // account that is no longer supplied must not add an extra line just
    // because its old meter still has a reading.
    if (!current) continue;
    const days = (ledger.accounts?.[id]?.days) || {};
    const values = dates.map((date) => {
      const recorded = days[date];
      if (recorded) {
        return {
          date,
          // The same absolute "used" figure the quota card shows. The earlier
          // version plotted only the increase since Lane's first read, which
          // turned every existing account into a misleading zero on day one.
          credits: Number(recorded.used) || 0,
          delta: Number(recorded.consumed) || 0,
          known: true
        };
      }
      let credits = 0;
      let known = false;
      for (const row of rows) {
        if (row?.accountId !== id || row.creditsSource !== "upstream" || !Number.isFinite(row.credits)) continue;
        if (!wanted.has(dayKey(row.startedAt)) || dayKey(row.startedAt) !== date) continue;
        credits += row.credits;
        known = true;
      }
      // No reading and no real billing row is "unknown", not zero. Showing a
      // zero here told the user a busy account had spent nothing that day.
      return { date, credits: known ? credits : null, known };
    });
    const total = values.reduce((sum, item) => sum + (item.known ? item.credits : 0), 0);
    // Every supplied account appears, including a zero-consumption one: the
    // chart must have as many lines as there are accounts in the pool.
    out.push({
      id,
      label: current?.label || id,
      provider: current?.provider || providerOfSite(current?.site),
      total,
      values
    });
  }
  out.sort((a, b) => b.total - a.total || String(a.label).localeCompare(String(b.label)));
  return {
    dates: [...dates],
    accounts: out,
    total: out.reduce((sum, account) => sum + account.total, 0)
  };
}
