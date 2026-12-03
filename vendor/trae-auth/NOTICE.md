# Vendored Trae auth plugin

index.mjs, opencode.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-trae-auth@0.2.64`, as published on npm. The
published `index.mjs` SHA-256 was
`9BA05D1AF839C25717701779549B7CB6F71BB03214EAF9B436939F6BDF4D1092`; the copy
Lane ships — the same file plus the local patch recorded below — has SHA-256
`F512FA294469B92DECD08C00E37ABC798B64A15C31CA21B51D6D2EF6BBC82C2E`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/trae>
- Version: `0.2.64`
- License: MIT — see `LICENSE` (Copyright (c) 2026 magpie-community contributors)
- Why: a fresh clone must build and run even if the registry is unreachable.

Lane loads this file directly by path from `src/trae.js`; it is not an npm
dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

- `modelOf` marks a model whose `display_contact_config.access.data.identity_list`
  does not include the free tier (`0`) with `needsSubscription: true`. Trae CN
  serves those models only to paid identities, and asking for one on a free
  account answers `4001` on every function. Lane shows such a model as 需订阅
  (`desktop/format.js`); a model whose entry says nothing carries no flag.
  Re-applied on 0.2.60, 0.2.61 and now 0.2.64; the first two anchors
  (`seesOf`'s block, `modelOf`'s tail after `...traeRateOf(m)`) are unchanged
  from 0.2.57. The third — the `_internal` export — drifted: 0.2.64 added
  `settleMs: SETTLE_MS,` at the start of that same line, so the patch now
  inserts `needsSubscriptionOf` after `chatModel` on the new line. No other
  change was needed.
- The browser callback binds a random `state` into `auth_callback_url` and
  refuses a callback that does not carry the same value. The callback no longer
  answers `Access-Control-Allow-Origin: *`; a top-level browser navigation does
  not need CORS, and a page that could read the callback response could also
  drive a sign-in with tokens it chose.

The patch still earns its place on 0.2.64 even though upstream filters some
models by plan: that filter is **Trae CN only** (`site.plans` exists for
`trae-cn` alone), it is skipped for enterprise seats, and it holds nothing back
when the plan read fails — in all three cases the list is served whole and
this flag is the only thing telling Lane a model is out of reach. On Trae
Global, which has no plan table, it is the only signal.

`test/trae.test.js` pins the flag's behaviour, and
`test/vendor-plugin.test.js` enforces that a modified copy records its changes
here.

## What 0.2.62 — 0.2.64 add

Three releases: a renewal that fails to save is kept, the Trae IDE's own model
lists are asked, and an empty list stops reading as an account with no models.

- **0.2.62 — a renewal that fails to save is retried and kept**
  (`SETTLE_MS`, `saveRenewal`, `storedNewer`, plugins#1909): Trae spends the
  refresh token a renewal replaces, so one that never reaches the store signs
  the account out at the next start. `saveRenewal` tries three times, logs a
  failure, and keeps the renewal by the token it spent; `fresh` saves it again
  at the next use and `refresh` hands it to magpie. A refused refresh token is
  waited on (`SETTLE_MS`, 250/500/750 ms) for another process of magpie's to
  save what it got before the account is taken as signed out.
- **0.2.63 — the Trae IDE's own model lists** (`FUNCTIONS`, `builder_v3`,
  `builder`): Trae CN 3.4.24's `refreshModelListConfig` asks the IDE's Builder
  agent's list beside `chat_v3` and `solo_agent`, so a model the IDE offers
  only there (a free model in its picker) wasn't listed. Both are asked last,
  so a model SOLO lists too keeps its function.
- **0.2.64 — an empty list is a failed read** (`FELL_BACK`,
  `magpie.fellBack`, plugins#1928): since 2026-12-03 Trae Global's
  `get_detail_param` answers 200 with an empty list for every function while
  the batch carries the lists. A batch that timed out or came back cut short
  fell through to those always-empty lists and the account was handed the
  short fallback list as its own. Now a read where neither gives a model
  throws, the last list that answered stands, and magpie is told the list
  wasn't read now (`Symbol.for("magpie.fellBack")`) so it keeps its own.

The host set is unchanged (12) and the path set unchanged (15), so
`docs/egress-baseline.txt` / `docs/egress-paths-baseline.txt` need no change.

## Egress

`askDirect` fetches `dir.url`, a URL built from the model detail's
`custom_config.base_url` — a value the **server** supplies. It names no literal
host in this file, so a source scan cannot see it. It is not unguarded: it calls
`globalThis.fetch`, which `src/egress.js` wraps inside the provider's
`withEgress()` scope, so `egressMode: "enforce"` refuses a host outside
`ALLOW_HOSTS`/`VENDOR_FAMILIES` and `"monitor"` records it. A chat on an
enterprise model whose detail points at a third-party host is therefore visible
in the audit trail, and blocked under enforce.

The same is true of the settlement read's host when `TRAE_USAGE_API_HOST`
overrides it, of the console host a sign-in names, and of the plan read's host
when `site.usage.host` resolves it per account: none is a literal in this file
when overridden. All go through the guarded `fetch` as well, under the same
rule. These are the channels an upgrade review should look at by hand rather
than by baseline diff.
