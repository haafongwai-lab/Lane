import { $ } from "./util.js";
import { state } from "./state.js";

/**
 * The stall badge.
 *
 * A stalled cache prefix is diagnosed in the gateway (src/cache-stall.js) and
 * arrives in the status snapshot as one entry per conversation that is still
 * stalled. The desktop shell deliberately shows only one in-app cue for it —
 * the red count on 积分花费 — because the alarm meant to reach a user who is
 * not looking at Lane is the Windows notification (see desktop/main.js). The
 * badge is also the way back to the request rows that explain the count.
 */

const MIN_ALARM_RUN = 5;

/**
 * A stable identity for one stall episode.
 *
 * The conversation key is what the gateway grouped by, so it is the correct
 * identity while it exists. A row from before the journal recorded one falls
 * back to account+model, exactly the group the fallback judgement uses.
 */
export function stallAlarmKey(alarm = {}) {
  const conversation = String(alarm?.conversation || "");
  if (conversation) return `c:${conversation}`;
  return `a:${String(alarm?.accountId || "")}\u0000${String(alarm?.model || "")}`;
}

/** Normalise and de-duplicate the gateway's alarms, worst first. */
export function normalizeStallAlarms(reported = []) {
  if (!Array.isArray(reported)) return [];
  const byKey = new Map();
  for (const raw of reported) {
    if (!raw) continue;
    const length = Number(raw.length);
    if (!Number.isFinite(length) || length < MIN_ALARM_RUN) continue;
    const alarm = {
      key: raw.key || stallAlarmKey(raw),
      conversation: String(raw.conversation || ""),
      accountId: String(raw.accountId || ""),
      model: String(raw.model || ""),
      length,
      writing: raw.writing === true,
      running: raw.running === true,
      startedAt: Number(raw.startedAt) || 0
    };
    const previous = byKey.get(alarm.key);
    // The gateway already groups by conversation. If a future build sends
    // more than one entry per conversation, the longest run is the alarm.
    if (!previous || alarm.length > previous.length) byKey.set(alarm.key, alarm);
  }
  return [...byKey.values()].sort((a, b) => b.length - a.length || a.startedAt - b.startedAt);
}

/** The alarms the current status snapshot is reporting. */
export function currentStallAlarms() {
  const reported = state.snapshot?.stallAlarms;
  if (Array.isArray(reported)) return normalizeStallAlarms(reported);
  // A gateway that predates the grouped field still sends the per-row runs.
  // They cannot say whether a run is still live, so this is a compatibility
  // path, not a preference — but it is better than no count at all beside an
  // older gateway. `stallAlarms` is always an array on a gateway that knows
  // its own active runs, including when none are active.
  return normalizeStallAlarms(state.snapshot?.stalled);
}

/** Draw the one in-app cue: the red count on the 积分花费 nav item. */
export function renderStallAlarm() {
  const alarms = currentStallAlarms();
  const badge = $("#activity-alarm");
  if (!badge) return;
  badge.hidden = alarms.length === 0;
  badge.textContent = alarms.length ? String(alarms.length) : "";
  badge.dataset.tip = alarms.length ? `${alarms.length} 个缓存停滞对话，查看「积分花费」` : "";
}