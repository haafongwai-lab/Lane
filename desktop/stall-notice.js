import { stallAlarmKey } from "../src/cache-stall.js";

/**
 * The Windows stall notification's data, kept out of main.js so its wording
 * and dedupe can be tested without Electron.
 *
 * The main process polls the gateway's active alarms while Lane sits in the
 * tray. A stall is announced at most once per episode: `partitionStallAlarms`
 * compares the current alarms with the keys already seen, prunes keys whose
 * conversation recovered, and returns only the conversations that appeared
 * since the last poll.
 */

// How long a notice stays on screen before it slides away on its own.
export const STALL_NOTICE_MS = 9000;

/**
 * Split the current alarms into "new since the last scan" and the next set of
 * seen keys. The returned `next` replaces the caller's set, which prunes a
 * conversation that recovered so a later stall can be announced again.
 */
export function partitionStallAlarms(alarms = [], notified = new Set()) {
  const seen = notified instanceof Set ? notified : new Set(Array.isArray(notified) ? notified : []);
  const active = new Set();
  const fresh = [];
  for (const alarm of Array.isArray(alarms) ? alarms : []) {
    if (!alarm) continue;
    const key = alarm.key || stallAlarmKey(alarm);
    if (active.has(key)) continue;
    active.add(key);
    if (!seen.has(key)) fresh.push(alarm);
  }
  return { fresh, next: active };
}

/**
 * One notification's copy.
 *
 * The in-app badge carries the count and the details; the popup exists only
 * to say that a stall was detected. Keeping it to one title is deliberate:
 * the user asked for the alarm, not a second dashboard on the desktop.
 */
export function stallNoticePayload(fresh = [], _all = fresh, { dark = false, lifeMs = STALL_NOTICE_MS } = {}) {
  const changes = (Array.isArray(fresh) ? fresh : []).filter((alarm) => alarm && Number(alarm.length) > 0);
  if (!changes.length) return null;
  return {
    title: "停滞报警",
    dark: dark === true,
    lifeMs: Math.max(3000, Number(lifeMs) || STALL_NOTICE_MS)
  };
}