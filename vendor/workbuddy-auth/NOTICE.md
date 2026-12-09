# Vendored WorkBuddy auth plugin

`index.mjs` and `README.md` in this directory come from
`@magpie-community/opencode-workbuddy-auth@0.2.64`, as published on npm. Only
`index.mjs` is changed by Lane; the change is recorded under "Local
modifications" below. The published `index.mjs` SHA-256 was
`82D8F0354EBF7C36E5FFFF7DAF07B7A9D05D160BB06B72573728BC9CC6C84927` (see
`../originals/` for the archived tarball and its npm integrity). The copy Lane
ships — the same file plus the local patch recorded below — has SHA-256
`7ADAB07F7774092D813AAE2C551E47441247460C2034A1F4DB6B5C0F94C37117`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/workbuddy>
- Version: `0.2.64`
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
  list could not tell those models apart. Re-applied on 0.2.47, 0.2.49, 0.2.52
  and now 0.2.64; the anchors (`modelOf`'s tail and `liveModels`' `add`) are
  unchanged from 0.2.42. 25 lines, `+25 / -0`.

`test/vendor-plugin.test.js` enforces that a modified copy lists its changes
here as bullets and no longer says `None.`.

## What 0.2.53 — 0.2.64 add

Twelve releases. None touches the two functions Lane patches, and the host set
(3) and path set (15) are unchanged.

- **A sign-in that gets no answer says so** (`SIGN_IN`, `unreached`, `asked`,
  `poll`): each ask is given 15 s, and three unanswered in a row end the
  sign-in naming the proxy, VPN or firewall that is holding the request,
  instead of "The operation timed out."; a page that keeps answering "not
  finished yet" for the five minutes is told apart from a network that never
  answered (Bjing on Discord, 2026-12-04).
- **A renewal that fails is logged, and the sign-in kept** (`keptSaid`, 0.2.64):
  a sign-in that could not be renewed for days was first seen when WorkBuddy
  signed it out; each failure is a warning in magpie's app.log with WorkBuddy's
  own words and code or the network's, never a token (plugins#2156).
- **A renewal is made under magpie's lock** (`renew`, `spend`, `inLock`):
  WorkBuddy spends a refresh token once, and two hosts of magpie's renewing the
  same sign-in revoked it (12153). Under the lock the sign-in is read again and
  one another host renewed and saved is taken rather than spent again
  (plugins#332, plugins#2156, yetone/magpie#8763).
- **What a run learned is kept for the next** (`STATE_FILE`, `stateFile`,
  `SALT`, `keptOf`, `keep`, `saveState`, 0.2.55): the salt the conversation ids
  are made with, and per build the system prompts WorkBuddy took only moved or
  with a comma (kept as their SHA-256, not their words) and the models given a
  reply after tool results — so a restart no longer sends the first turn of
  each as written once more. A new conversation id after every restart was a
  difference from WorkBuddy's own client (plugins#2102). The file is
  `opencode-workbuddy-auth/state.json` under `$XDG_DATA_HOME` (`%LOCALAPPDATA%`
  on Windows), 0600, written whole through a rename.
- **A model WorkBuddy retires but still lists** (`OFFLINE_CODE`, `OFFLINE_TEXT`,
  `offlineSaid`, `offlineAnswer`, `offlineKept`, `OFFLINE_FOR`): 400 code 11166,
  "model [x] is offline since … (replacement: …)", is answered as
  `model_not_found`, so magpie rests that model alone rather than the account,
  and the model leaves the site's list for a week (plugins#2158).
- **The ledger is read once for every account** (`ledgerHeld`, `ledgerReading`,
  `ledgerBack`, `ledgerOn`, `freeWindowIndex`, `ledgerPrune`): through 0.2.56
  each account's usage poll read the whole ledger from its end; a server with
  ten-odd accounts on a 990 MB ledger took magpie-bun to 2.5 GB and froze the
  machine. One read now takes every account's rows, a call appended costs the
  bytes it added, and a long read gives the thread back (plugins#2114).
- **`noImages` names ids, not a pattern** (0.2.58): GLM-5.4 takes images when
  its config says so, and GLM-5.3-Flash left the list (plugins#2108).
- **A renamed account is the same account** (`sameAccount`, `auth.same`): one
  renamed since its last sign-in was added again under its new name, beside its
  own row.
- **A request that never reached WorkBuddy is not its refusal** (`vendorSaid`):
  a fetch that got no answer has a code but no HTTP status, and reading it as
  WorkBuddy's answer rested the account (plugins#2134).
