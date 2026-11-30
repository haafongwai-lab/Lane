/**
 * A cache prefix that stopped growing while the prompt kept getting longer.
 *
 * This is the shape behind a hit rate that slides steadily down a long
 * conversation: `cached_tokens` is pinned at one number while `input_tokens`
 * climbs, so the displayed `cached / input` falls even though nothing about
 * the cache got worse. Lane does not control the breakpoints (the client marks
 * them and the upstream decides what it reused), so the honest response is to
 * flag the pattern, not to massage the figure. See the 06:41 conversation on
 * 2026-11-26 where a frozen 106,944 cached tokens rode an input that grew
 * 108k → 186k and the hit rate slid 99% → 57%.
 *
 * The judgement used to live in the renderer, over the twelve rows it happens
 * to draw, grouped by account and model. Two things were wrong with that:
 * a run interrupted by the status window's edge was invisible, and two
 * concurrent conversations on one model interleaved into a group where
 * neither had a run of its own. It now runs here over the journal's own rows,
 * grouped by conversation (see conversation.js) — so the run is measured
 * across a conversation's whole life, not across whatever the page shows.
 */

// A stall is five rows: a couple of equal counts is noise, and a real frozen
// prefix runs for the whole remainder of a conversation.
export const STALL_MIN_RUN = 5;

// How long an alarm stays live after its conversation's newest request.
//
// An alarm is a live condition the user can act on now, and the recovery test
// alone could never clear one: a conversation the user simply walked away from
// keeps its newest request inside the run forever, so the sidebar stayed red
// for a stall nobody was still having. The per-row ⚠ 停滞 marker is history and
// stays unbounded — this bound is only about what still earns an alarm.
export const STALL_ALARM_MAX_AGE_MS = 30 * 60 * 1000;

/**
 * A stable identity for one stalled conversation.
 *
 * The conversation key is what the judgement groups by, so it is the right
 * identity while it exists. A row from before the journal recorded one falls
 * back to account+model, exactly the group the fallback judgement uses. Both
 * the badge and the desktop watcher dedupe by this key, so the same stall is
 * one alarm no matter how many rows it covers or how often it is polled.
 */
export function stallAlarmKey(alarm = {}) {
  const conversation = String(alarm?.conversation || "");
  if (conversation) return `c:${conversation}`;
  return `a:${String(alarm?.accountId || "")}\u0000${String(alarm?.model || "")}`;
}

/**
 * The groups a stall is judged within, newest-first rows in, groups out.
 *
 * A row that knows its conversation is grouped by it alone: that is the unit
 * the cache actually belongs to. A row from before the journal recorded one
 * falls back to account+model, which is the old behaviour — coarse, but never
 * wrong about which rows were adjacent in time.
 */
function groupRows(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!row?.id) continue;
    const key = row.conversation
      ? `c\u0000${row.conversation}`
      : `a\u0000${row.accountId || ""}\u0000${row.model || ""}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

/**
 * The figures a row can testify with, or null when it cannot.
 *
 * A row with no cache figure, a zero, a count above the prompt it came from,
 * or a non-numeric field is not evidence of anything: bad data must break a
 * run rather than extend one, and a request whose usage has not arrived yet
 * (still running) cannot say what its cache did. The alarm also uses this to
 * find the newest row that can still speak, so a request in flight does not
 * make an established stall look recovered.
 */
function evidenceOf(row) {
  if (row.cacheUnknown === true) return null;
  const cached = Number(row.cachedTokens);
  const input = Number(row.inputTokens);
  if (!Number.isFinite(cached) || !Number.isFinite(input)) return null;
  if (cached <= 0 || input <= 0) return null;
  // A cached figure can never exceed the prompt it came from.
  if (cached > input) return null;
  return { cached, input };
}

/**
 * Which rows sit in a stalled cache run.
 *
 * Returns a Map from row id to the run it belongs to, so a caller can say how
 * long the run is and whether it is still going. Rows that cannot testify —
 * no cache figure, a zero, a count above the prompt it came from, a
 * non-numeric field — break a run rather than extend it: bad data is not
 * evidence of a stall.
 */
export function stallRuns(rows = [], { minRun = STALL_MIN_RUN } = {}) {
  const found = new Map();
  for (const group of groupRows(rows).values()) {
    // Only rows that can testify, newest first as the journal keeps them.
    const usable = [];
    for (const row of group) {
      const evidence = evidenceOf(row);
      if (!evidence) continue;
      usable.push({ id: row.id, cached: evidence.cached, input: evidence.input });
    }
    let run = [];
    const close = () => {
      if (run.length >= minRun) {
        for (const row of run) found.set(row.id, { length: run.length, cached: run[0].cached, input: run[0].input });
      }
      run = [];
    };
    for (let i = 1; i < usable.length; i += 1) {
      const latest = usable[i - 1];
      const older = usable[i];
      // Newest first: latest.input > older.input means the prompt was growing
      // as time moved forward. Equal cached counts on both sides is the stall.
      if (latest.cached === older.cached && latest.input > older.input) {
        if (!run.length) run = [latest];
        run.push(older);
      } else {
        close();
      }
    }
    close();
  }
  return found;
}

/** The set of row ids a stalled run covers — what the recent list marks. */
export function stallFlags(rows = [], options) {
  return new Set(stallRuns(rows, options).keys());
}

/**
 * The active stall alarms: one per conversation whose newest testifying
 * request still sits in a stalled run.
 *
 * `stallRuns` answers which rows ever formed a run. That is the right answer
 * for the historical marker in the list, but not for an alarm: a conversation
 * that stalled yesterday and then recovered must not keep alarming. A run is
 * "active" here only when it reaches the newest request of its conversation.
 *
 * A request that is still running has no cache figures yet. It must not clear
 * an established alarm just because its usage has not arrived: the newest row
 * that can testify is the one judged, and `running` says the latest request is
 * pending. A row that can testify but stands outside a run — because its
 * cached count grew — is the recovery that does clear it.
 *
 * A conversation that simply stopped is the other way an alarm ends. Its
 * newest request stays inside the run forever, so without an age bound the
 * badge counted stalls the user had long since abandoned: a red number that
 * never went away and could not be clicked away either. Past `maxAgeMs` a
 * quiet conversation is history — the row marker still explains it, the alarm
 * does not. A request that is still running is never aged out: it is the one
 * case where the conversation is demonstrably still live.
 *
 * The newest request's cache-write count decides the advice: a prefix the
 * upstream is still writing may rebuild itself, one with no writes will not.
 * A request in flight has no figure of its own, so the last known write is
 * kept rather than claimed to be zero.
 */
export function stallAlarms(rows = [], {
  minRun = STALL_MIN_RUN,
  now = Date.now(),
  maxAgeMs = STALL_ALARM_MAX_AGE_MS
} = {}) {
  const runs = stallRuns(rows, { minRun });
  if (!runs.size) return [];
  const alarms = [];
  for (const group of groupRows(rows).values()) {
    const head = group[0];
    if (!head?.id) continue;
    let latest = null;
    for (const row of group) {
      if (evidenceOf(row)) {
        latest = row;
        break;
      }
    }
    const run = latest?.id ? runs.get(latest.id) : null;
    if (!run) continue;
    const running = head.status === "running" || latest.status === "running";
    // A row with no usable timestamp cannot be aged: keeping it is the
    // conservative choice, since a wrong drop hides a stall that is real.
    const startedAt = Number(head.startedAt) || 0;
    if (!running && startedAt > 0 && now - startedAt > maxAgeMs) continue;
    alarms.push({
      key: stallAlarmKey(head),
      conversation: head.conversation || "",
      accountId: head.accountId || "",
      model: head.model || "",
      length: run.length,
      cachedTokens: run.cached,
      inputTokens: run.input,
      // A finished newest request can report a cache write; one still in
      // flight cannot. Keep the last known write rather than claiming none.
      writing: Number(head.cacheCreationTokens) > 0 || Number(latest.cacheCreationTokens) > 0,
      running,
      startedAt
    });
  }
  // Longest first: the worst run is what an alarm should lead with.
  return alarms.sort((a, b) => b.length - a.length || b.startedAt - a.startedAt);
}

/**
 * How a stalled run should be described, in the two cases that differ.
 *
 * A prefix that is still being written is being rebuilt from the change point
 * and may recover on its own; a run with no cache writes at all has nothing
 * extending it and only a reset will help. The caller supplies the row's own
 * cache-creation count, because only the row knows it.
 */
export function stallAdvice({ writing = false } = {}) {
  return writing
    ? "上游仍在写入新缓存（有 cache_creation token），前缀可能正在变化点之后重建，命中率有机会自行回升。"
    : "上游没有写入新缓存，前缀不会自行前移。";
}
