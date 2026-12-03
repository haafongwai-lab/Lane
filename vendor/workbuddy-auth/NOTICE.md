# Vendored WorkBuddy auth plugin

`index.mjs` and `README.md` in this directory come from
`@magpie-community/opencode-workbuddy-auth@0.2.52`, as published on npm. Only
`index.mjs` is changed by Lane; the change is recorded under "Local
modifications" below. The published `index.mjs` SHA-256 was
`4D0E5BF92F24E58A5BBF783D06C31C3F788C3206AAAD886C30DEEDB99BA1AAB4` (see
`../originals/` for the archived tarball and its npm integrity). The copy Lane
ships — the same file plus the local patch recorded below — has SHA-256
`59CB8CBD8DDED983E28E2C2C7806B4CB455D51452CFB4DF7F0E28BAEDD7DA570`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/workbuddy>
- Version: `0.2.52`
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
  list could not tell those models apart. Re-applied on 0.2.47, 0.2.49 and now
  0.2.52; the anchors (`modelOf`'s tail and `liveModels`' `add`) are unchanged
  from 0.2.42.

`test/vendor-plugin.test.js` enforces that a modified copy lists its changes
here as bullets and no longer says `None.`.

## What 0.2.50 — 0.2.52 add

Three releases: the China build's estimate card becomes a switch, a shared
model name goes to the base model, and a renewal that fails to save is kept.
None touches the two functions Lane patches.

- **0.2.50 — the China estimate card is a switch again** (`CN_ESTIMATE`,
  `cnWindows`, `routedWindowOf`, `cnEstimateOption`, plugins#1806): 0.2.49
  made the China build's card the vendor's refusal only. The provider's editor
  now offers **Count deepseek-v4.1-flash's daily tokens**
  (`cn_flash_estimate`, off by default): with it on, the window is a card
  again and routed on — used is `in + cache_read + out` of the account's
  ledger rows in the window, against `CN_FLASH_CAP` (2e8, the measured cap); a
  refusal still wins; a ledger that can't be read reads `?`, set aside. The
  window card is split into `windowCard`/`freeWindowOf`, and the AI build's
  card is unchanged.
- **0.2.51 — a name two models share goes to the base model** (`alike`,
  plugins#1881): deepseek-v4.1-flash and -sg are both
  "Deepseek-V4.1-Flash"; the bare name now goes to the model whose id the
  others' start with, whatever the config's order, and the others show the
  rest of their id ("(SG)"). With no such id the first in order keeps it.
- **0.2.52 — a renewal that fails to save is retried and kept**
  (`SETTLE_MS`, `saveRenewed`, `unsavedSignIns`, `unsavedFor`, plugins#1909):
  WorkBuddy spends the refresh token a renewal replaces, so one that never
  reaches the store signs the account out at the next renewal. `saveRenewed`
  tries three times, logs a failure, and keeps the renewal by the token it
  spent; `fresh` saves it again at the account's next use and `refreshed`
  hands it to magpie. `reissued` waits `SETTLE_MS` (250/500/750 ms) for
  another process of magpie's to save the token it got before taking the
  sign-in as gone.

The host set is unchanged (3). The path set is unchanged (15). `m.tier`'s
three fields are exactly what this copy adds; upstream's `modelOf` tail is
otherwise byte-identical to 0.2.49's.
