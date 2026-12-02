/**
 * The renderer's cross-panel state.
 *
 * Panels are separate modules; the pieces they all read and write — the
 * status snapshot, which view is open, the display switches that outlive a
 * re-render — live here as one store, so a module never reaches into another
 * panel's private scope. Fields a single panel owns stay in that panel.
 */

export const state = {
  // The gateway status snapshot the 3s poll refreshes; every renderer reads it.
  snapshot: null,
  activeView: "routing",
  refreshing: false,
  // One trailing status reload while a read is in flight. It carries a promise
  // so callers wait for the fresh snapshot rather than clearing pending state
  // against the old one.
  refreshQueued: null,
  lastAnomalyToasted: null,
  // A toggle still waiting on its command: a poll that lands first must not
  // render the old state over the user's click.
  autostartPending: false,
  // The "contributes models" switches: a poll that lands between the click and
  // its reply must not put the old state back.
  routablePending: new Map(),
  // Account masking: a display preference, not account state, so it lives in
  // the renderer and survives restarts without touching the gateway's files.
  // Default off; the list shows real names until the user asks otherwise.
  accountMasked: false,
  providerViewId: "",
  usageAccountId: "",
  hideDshLoaded: false,
  hideDshPending: false,
  // The model-fallback switch on the settings page: the same read-once,
  // never-while-flipping rule as the DSH switch beside it.
  modelFallbackPending: false,
  egressLoaded: false,
  redactLoaded: false,
  redactPending: false,
  // A model switch still waiting on its command: the 3s poll re-renders the
  // model list from the last snapshot, and without this the switch visibly
  // snapped back mid-flight and invited a second conflicting click.
  modelPending: new Map(),
  // The agent rows' 接入 switches: a connect command writes client configs
  // and can outlive a poll, which must not render the old state over it.
  agentPending: new Map(),
  // The gateway start failure already surfaced as a toast: the poll re-reads
  // it every 3s, and one failure must not toast forever.
  lastStartErrorToasted: null
};

try { state.accountMasked = localStorage.getItem("lane.accountMasked") === "1"; } catch {}

