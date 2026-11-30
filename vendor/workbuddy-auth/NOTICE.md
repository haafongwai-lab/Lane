# Vendored WorkBuddy auth plugin

`index.mjs` and `README.md` in this directory come from
`@magpie-community/opencode-workbuddy-auth@0.2.49`, as published on npm. Only
`index.mjs` is changed by Lane; the change is recorded under "Local
modifications" below. The published `index.mjs` SHA-256 was
`10A2710BDAFCCCF34EB610748FD88DD100A1CC088C6C80764A46D40E2D65ECDE` (see
`../originals/` for the archived tarball and its npm integrity). The copy Lane
ships — the same file plus the local patch recorded below — has SHA-256
`28066E065BF697897E2CD741A3971535253CE905E4609115119BE6A282FBF51B`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/workbuddy>
- Version: `0.2.49`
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
  there, and the published `modelOf` never carries the field, so Lane's model
  list could not tell those models apart. Re-applied on 0.2.47 and again on
  0.2.49; the anchors (`modelOf`'s tail and `liveModels`' `add`) are unchanged
  from 0.2.42.

`test/vendor-plugin.test.js` enforces that a modified copy lists its changes
here as bullets and no longer says `None.`.

## What 0.2.48 — 0.2.49 add

Two releases, both about what the China build's quota windows say. Neither
touches the two functions Lane patches.

- **0.2.48 — extra credits that outlast the plan** (`outlastsOf`,
  `lapsing`): `runsOutOf` is split so the "Total credits" window can also
  report, as `outlasts`, how many extra credits end after the plan's own
  reset. A package whose end can't be read, and the daily slice, are still
  taken as ending at the reset. `totalOf` gains the `lasting` argument that
  carries it. This is a window-shape change only: Lane reads `amount`,
  `limit`, `resetsAt` and `runsOutAt`, and passes unknown fields through.
- **0.2.49 — the China estimate card is gone**
  (`CN_ESTIMATED_WINDOWS` → `CN_WINDOWS`, `refusedOnly`): from 0.2.12 the
  China build also showed this machine's ledger sum against a 2e8 cap as
  `deepseek-v4.1-flash tokens (est.)`. It read wrong for the accounts it was
  shown to (plugins#641: 99% of a cap never refused at, with 2,457 credits
  left; and "40% left" over accounts whose credits were all spent). The
  window now shows only WorkBuddy's own refusal, at 100% until the reset it
  names, and carries `refusedOnly: true`; `freeWindowOf` returns null for it.
  Routing is unchanged — the card was always `aside` and never routed on.

The host set is unchanged (3). The path set is unchanged (15). `m.tier`'s
three fields are exactly what this copy adds; upstream's `modelOf` tail is
otherwise byte-identical to 0.2.47's.