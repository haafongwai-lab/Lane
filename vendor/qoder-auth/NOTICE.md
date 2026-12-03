# Vendored Qoder auth plugin

index.mjs, opencode.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-qoder-auth@0.2.89`, as published on npm.
SHA-256: `D70BD7F710FF2A203D8C422C14B064650967BF37FD865A6E596EBD9AADBC5A34`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/qoder>
- Version: `0.2.89`
- License: MIT. The package ships `LICENSE-CLIProxyAPI`, copied here as
  `LICENSE` (Copyright (c) 2025-2005.9 Luis Pater; 2025.9-present
  Router-For.ME).
- Why: a fresh clone must build and run even if the registry is unreachable.

Lane loads this file directly by path from `src/qoder.js`; it is not an npm
dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

None.

## What 0.2.85 — 0.2.89 add

Five releases: a wallet batch that ends first, structured output, a renewal
that fails to save, the free plan's daily credits, and the plan's name.

- **0.2.85 — when the next batch of credits ends** (`nextLapse`, `runsOutAt`,
  `runsOut`, plugins#1784): a personal account's quota has `total` and `used`
  null, only `remaining`, so the card is a balance. It now also says which
  batch ends first and how much of what is left goes then, from each live
  wallet's `valid_to` in `active_wallets` (`/api/v1/adapter/user/wallets`).
  A wallet with nothing left or past its date is skipped; one whose date is
  missing or unreadable leaves the next batch unknown. An account with a total
  keeps its used / total window.
- **0.2.86 — structured output reaches the model** (`FORMAT_TOOL`,
  `formatted`, `formatLine`, `formatAnswer`, plugins#1854): Qoder's request
  has no field for `response_format`, so its own CLI asks for a schema with a
  `StructuredOutput` tool the model must call once. A `json_schema` of an
  object, on a request with no tools of its own, now goes as that one tool,
  required, and its call's arguments come back as the answer's text, finished
  `stop`. With tools of the caller's own, a schema that isn't an object's, or
  `json_object`, the format is said at the end of the system prompt instead.
- **0.2.87 — a renewal that fails to save is retried and kept**
  (`SETTLE_MS`, `storedNewer`, `save`, `withUnsaved`, `theirs`, plugins#1909):
  Qoder spends the refresh token a renewal replaces, so one that never reaches
  the store signs the account out at the next start. `save` tries three times,
  logs a failure, and keeps the renewal by the token it spent; `fresh` and
  `relogin` save it again at the next use, and a refused token is waited on
  (250/500/750 ms) for another process of magpie's to save what it got. A
  refused device-token refresh is marked `refused` so that wait is used.
- **0.2.88 — the free plan gets no daily credits** (`FREE_PLAN`, `freePlan`,
  `freeNoCredits`, `onFreePlan`, `unclaimed`, `site.freeCredits`,
  plugins#1926): from 2026-11-19 10:00 (Beijing) neither site gives the daily
  credits to a `personal_standard` account. A check-in that finds nothing to
  claim reads the account's usage and, if it is that plan, answers
  `ineligible` for the day with a message naming the site's own page, instead
  of saying to install Qoder or that Qoder decides per device. The plan never
  stops a claim: a `CLAIMABLE` list is claimed whatever the plan.
- **0.2.89 — the free plan's name** (`parseUsage`): `personal_standard` is
  reported as `Free`, so the account card names the plan the way Qoder's own
  page does.

The path set is unchanged (15). The host set is now 12: the two new literals
are `docs.qoder.com` and `docs.qoder.cn`, the `freeCredits.page` documentation
links in the check-in message. They are never fetched; they are recorded in
`docs/egress-baseline.txt` because the audit reads every URL literal.

## Scope used by Lane

Only the two Qoder sites are wired: `QoderAuthPlugin` (`qoder`) and
`QoderCNAuthPlugin` (`qoder-cn`). The package also exports `QoderTeamAuthPlugin`
and QwenWork's two factories; Lane does not register them, so no Qoder Teams or
QwenWork account can be created or routed.
