import fs from "node:fs/promises";
import path from "node:path";
import { dataDir } from "./config.js";
import { creditWindowOf } from "./credit-window.js";
import { crossProcessLock, providerOfSite } from "./accounts.js";
import { writeTextAtomic } from "./agents/store.js";

/**
 * Actual credit consumption per account and local day.
 *
 * WorkBuddy can report a per-request charge, but Trae, Qoder, CodeArts and
 * Raccoon generally cannot: their chat answers carry token counts only. Their
 * account pages do, however, report how much of a credit window has been used.
 * This ledger reads that same window the quota card uses and stores its
 * increase, so every provider is measured in its own real credits rather than
 * estimated from tokens.
 *
 * A lower reading than the previous one means the window reset (or the vendor
 * replaced the pool): the current reading is then the consumption since that
 * reset, never a negative delta. The first reading of a day is only a
 * baseline — it cannot tell how much was spent before Lane saw it, so it does
 * not invent a daily total for time that predates it.
 */

const FILE = "credit-consumption.json";
// The journal keeps 120 days, and the chart never asks for more. A ledger day
// entry is a few dozen bytes; without a window the file grows for the life of
// the install, one entry per account per day, and every read parses all of it.
const KEEP_DAYS = 120;

function dayKey(at) {
  const date = new Date(at);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function previousDayKey(date) {
  const at = new Date(`${date}T00:00:00`);
  at.setDate(at.getDate() - 1);
  return dayKey(at.getTime());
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
    // Drop days older than the journal's own window. Keyed by the local date
    // string, so the comparison is on the key, not on a parsed timestamp.
    const cutoff = dayKey(at - KEEP_DAYS * 24 * 60 * 60 * 1000);
    for (const day of Object.keys(account.days)) {
      if (day < cutoff) delete account.days[day];
    }
    await writeTextAtomic(fileOf(env), `${JSON.stringify(state, null, 2)}\n`);
    return { date, ...entry };
  });
}

/**
 * Daily request counts per account for the trend chart.
 *
 * Every journal row names the account that served it, so this count is exact
 * for every supplier — unlike a credit meter, which several of them do not
 * report per request. A day with no request is a real zero here: the absence of
 * a request is itself the measurement, so nothing has to be left unknown.
 *
 * Only accounts currently in the model pool get a line, matching the pool the
 * user configured. An account that left the pool keeps its history out of the
 * chart rather than adding a line nobody is serving from.
 */
export function requestSeries({ accounts = [], accountDays = [], dates = [] }) {
  const counted = new Map(accountDays.map((row) => [String(row.id), row.days || {}]));
  const out = [];
  for (const account of accounts) {
    if (!account?.id) continue;
    const days = counted.get(String(account.id)) || {};
    const values = dates.map((date) => ({ date, requests: Number(days[date]) || 0 }));
    const total = values.reduce((sum, item) => sum + item.requests, 0);
    out.push({
      id: account.id,
      label: account.label || account.id,
      provider: account.provider || providerOfSite(account.site),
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

/**
 * The daily per-account credit series for the chart.
 *
 * A day's figure is the day's own consumption: the latest cumulative reading
 * of that day minus the last reading of the previous day. `rows` supplies older
 * WorkBuddy requests whose upstream actually billed them, used only for days
 * the ledger never observed.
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
      // Real per-request billing, when the upstream reports it (WorkBuddy
      // does). It is exact, so it is also the fallback for a ledgered day that
      // has no earlier total to subtract from.
      let billed = 0;
      let hasBilled = false;
      for (const row of rows) {
        if (row?.accountId !== id || row.creditsSource !== "upstream" || !Number.isFinite(row.credits)) continue;
        if (!wanted.has(dayKey(row.startedAt)) || dayKey(row.startedAt) !== date) continue;
        billed += row.credits;
        hasBilled = true;
      }
      if (recorded) {
        // The chart plots what the day SPENT, not the running total the card
        // shows: today's cumulative reading minus the last reading of the day
        // before. Plotting the cumulative figure made every line look like a
        // lifetime total rather than a daily consumption.
        const todayUsed = Number(recorded.used) || 0;
        const previous = days[previousDayKey(date)];
        if (previous && Number.isFinite(Number(previous.used))) {
          const previousUsed = Number(previous.used);
          // A lower reading means the window reset (or the vendor replaced the
          // pool), so everything on the counter was spent after that reset.
          const credits = todayUsed >= previousUsed ? todayUsed - previousUsed : todayUsed;
          return { date, credits, known: true };
        }
        // No earlier total: an exact per-request sum beats guessing, and the
        // increase observed within the day is the last honest resort. A zero
        // there means nothing was observed, not that nothing was spent.
        if (hasBilled) return { date, credits: billed, known: true };
        const observed = Number(recorded.consumed) || 0;
        return { date, credits: observed > 0 ? observed : null, known: observed > 0 };
      }
      // No reading and no real billing row is "unknown", not zero. Showing a
      // zero here told the user a busy account had spent nothing that day.
      return { date, credits: hasBilled ? billed : null, known: hasBilled };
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
