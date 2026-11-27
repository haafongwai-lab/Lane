# Vendored WorkBuddy auth plugin

`index.mjs` and `README.md` in this directory come from
`@magpie-community/opencode-workbuddy-auth@0.2.42`, as published on npm. Only
`index.mjs` is changed by Lane; the change is recorded under "Local
modifications" below. The published `index.mjs` SHA-256 was
`8A5ADF05CB36935E4D7A70FC8E5A4506F9B23FEDEF98DEAA20B4951D46E57690` (see
`../originals/` for the archived tarball and its npm integrity). The copy Lane
ships — the same file plus the local patch recorded below — has SHA-256
`85A3FDEE20C33DE3ED9A6477518853FF426049B1A5FBE94838D654EF2AFBB832`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/workbuddy>
- Version: `0.2.42`
- License: MIT — see `LICENSE` (Copyright (c) 2026 magpie-community contributors)
- Why: a fresh clone must build and run even if the package is unpublished,
  moved behind a closed license, or the registry is unreachable.

Lane loads this file **directly by path** from `src/workbuddy.js` and
`src/sanitize.js`; it is not installed as an npm dependency. The directory's
own `package.json` only identifies the copy and is not used for resolution.

The published package also ships `opencode.mjs` and `opencode2.mjs`; Lane
vendors only `index.mjs`, the entry it imports, exactly as with 0.2.27.

## Local modifications

- 2026-11-27 — carried the product config's `modelTiers` badge onto each live
  model as `tier` — WorkBuddy marks Pro-only and subscription-priority models
  there, and the published `modelOf` drops the field, so Lane's model list
  could not tell those models apart. Re-applied on 0.2.42; the anchors
  (`modelOf`'s tail and `liveModels`' `add`) are unchanged from 0.2.38.

`test/vendor-plugin.test.js` enforces that a modified copy lists its changes
here as bullets and no longer says `None.`.

## What 0.2.39 – 0.2.42 add

Four releases, none of which touch the two functions Lane patches:

- **0.2.39–0.2.40 — renewing a long-lived sign-in before a request**
  (`ahead`/`ageOf`/`lifeOf`/`AGED_MS`/`AHEAD_MS`). WorkBuddy's access token
  lives 28 days and its refresh token 30; a sign-in that is near its end, or
  whose access token is more than a day old, is renewed before a request, as
  WorkBuddy's own app renews on start. Each refresh hands back a new refresh
  token with a new window, so a sign-in in use never approaches its end
  (plugins#1598). A failed ahead-renewal backs off (60 s, doubling, capped at
  30 min) instead of retrying on every request.
- **0.2.41 — coalesced stream deltas** (`coalesced`/`MERGE_CHARS`): a streamed
  answer's deltas are merged into one event per 8 KiB (or per flush tick) for a
  single-choice response, so a long reply costs fewer client events. Multi-choice
  responses pass through whole, as before.
- **0.2.42 — the free window's AI rule** (`aiWindowApplies`): the estimated free
  window applies to a model only while WorkBuddy AI actually serves it, instead
  of being claimed for every model in the list.

None of these adds a host or an endpoint: the host set (3) and path set (13)
Lane audits are unchanged from 0.2.38.
