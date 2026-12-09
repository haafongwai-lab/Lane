# Vendored Trae auth plugin

index.mjs, opencode.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-trae-auth@0.2.65`, as published on npm. The
published `index.mjs` SHA-256 was
`2CEF4031E2D19C75F1B8D1D1FFD110044D308C6F1F798B4E35D6AC6FAF3B2C3E`; the copy
Lane ships — the same file plus the local patch recorded below — has SHA-256
`227D219A56FEB77237284F93D8611C65DC48418EFA5A4D07265D429A39C2BE0F`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/trae>
- Version: `0.2.65`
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
  Re-applied on 0.2.60, 0.2.61, 0.2.64 and now 0.2.65; the first two anchors
  (`seesOf`'s block, `modelOf`'s tail after `...traeRateOf(m)`) are unchanged
  from 0.2.57. The third — the `_internal` export — drifted again: 0.2.65 added
  `seatTokenPoolOf`, `tokenBilled` and `tokenSeatOf` to that same line, so the
  patch now inserts `needsSubscriptionOf` after `chatModel` on the new line. No
  other change was needed. 36 lines, `+36 / -7`.
- The browser callback binds a random `state` into `auth_callback_url` and
  refuses a callback that does not carry the same value. The callback no longer
  answers `Access-Control-Allow-Origin: *`; a top-level browser navigation does
  not need CORS, and a page that could read the callback response could also
  drive a sign-in with tokens it chose.

The patch still earns its place on 0.2.65 even though upstream filters some
models by plan: that filter is **Trae CN only** (`site.plans` exists for
`trae-cn` alone), it is skipped for enterprise seats, and it holds nothing back
when the plan read fails — in all three cases the list is served whole and
this flag is the only thing telling Lane a model is out of reach. On Trae
Global, which has no plan table, it is the only signal.

`test/trae.test.js` pins the flag's behaviour, and
`test/vendor-plugin.test.js` enforces that a modified copy records its changes
here.

## What 0.2.65 adds

One release: a tenant whose seat pool is counted in tokens, not money.

- **A token-metered seat pool** (`TOKEN_PRODUCTS`, `tokenBilled`,
  `seatTokenPoolOf`, `tokenSeatOf`, `tokenCount`, `GetUserInfo`, plugins#1989):
  the console's `GetUserInfo` names the tenant's product
  (`Data.TenantInfoBase.ProductType`), and TeamStarter (210), TeamGroup (220),
  TeamFlagship (230) and PrivateEnt (310) count their seat pool in tokens.
  `seat_pool_token_quota` is in units of 10,000 tokens; what the account's own
  seat used is each model's `total_token_usage`, reset with the console's
  period. A product that did not answer is read as money, as before — a
  money-billed tenant's quota carries a token figure too (#1040), and a real
  tenant's money pool of ¥0 was a money tenant's (#1143).

The host set is unchanged (12). The path set is now 16: the new
`/cloudide/api/v3/trae/GetUserInfo` is asked on the same enterprise console
host the other seat reads use, and is recorded in
`docs/egress-paths-baseline.txt`.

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
