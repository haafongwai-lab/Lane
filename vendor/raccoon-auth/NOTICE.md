# Vendored SenseTime Raccoon (商汤小浣熊) auth plugin

This directory is a copy of `@magpie-community/opencode-raccoon-auth@0.1.25`,
the plugin that signs in to SenseTime's Raccoon (小浣熊, `xiaohuanxiong.com`)
and serves its models to Lane.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/raccoon>
- Upstream commit: `3adbc19e3d6f3d97652bb3b8ed8470c86c26f625`
  (`raccoon 0.1.25: daily credits claimed by hand read captcha, never claimed (#2211)`, 2026-12-09)
- Version: `0.1.25`
- License: MIT — see `LICENSE` (Copyright (c) 2026 magpie-community contributors).
  The package directory carries no license file of its own; the upstream
  repository's root `LICENSE` is the one that covers it.
- Why: a fresh clone must build and run even if the registry is unreachable.

## Where the copy came from

The package is **not published on npm**: `@magpie-community/opencode-raccoon-auth`
answers 404 on both `registry.npmjs.org` and `registry.npmmirror.com`, so there
is no tarball and no npm `integrity` to pin. The copy was taken from the
package directory of the upstream repository at the commit above, through the
repository's own contents API. Each file is recorded here by its SHA-256 so the
bytes Lane ships can be checked against the commit:

| File | Bytes | SHA-256 |
|---|---|---|
| `LICENSE` | 1086 | `5e8730b694ba31696dd68d693f8bf5e2c75f7e40fd5f6fbc3f067cf9490b24fb` |
| `README.md` | 16861 | `040ed4665780e8941638a30ef875c32172ac7b4409550d3a88e8a751766e85cf` |
| `index.mjs` | 84616 | `b724cbfc5a932c1abb0eb430138c32a14d7327fa2a792fb4c112875af741b927` |
| `opencode.mjs` | 299 | `efb362d4af9028357bc52b79c93ac0ac724022571c5426dd2984f41d4ad7fb18` |
| `opencode2.mjs` | 26221 | `e2cd50b76efa234e5176523ad191d222ad92ef98acbf7f7add7261f5d4794459` |
| `package.json` | 7105 | `1e0c20cca925c3cec479fee3a7527539e0e281209a5a1f694141fe29173e4d41` |

Every file above is byte-identical to the package at that commit, except
`LICENSE`, which the package does not carry and Lane takes from the upstream
repository's root; `package.json` is the upstream manifest unmodified,
including the `magpie.icon` data URI it carries. Lane loads `index.mjs`
directly by path from `src/raccoon.js`; it is not an npm dependency.

## Local modifications

None.

## What 0.1.24 — 0.1.25 add

Two releases, both in the usage card and the check-in.

- **0.1.24 — Credits, not the Daily pool, judges the account** (plugins#2152):
  the daily pool (`daily_points`, 300 a day, each slice good for 7 days) is now
  `aside: true`, a detail beside the aggregate. An account with 1,623 of 1,800
  daily points read as 90% used while it had 9,259 of 12,300 credits left, so
  routing weighed the wrong window. `Credits` carries `runsOutAt` / `runsOut`
  for the soonest grant still holding credits, and when the bills can't settle
  the total the balance itself is the window.
- **0.1.25 — the day's credits are claimed by hand** (plugins#2211): from
  2026-12-09 Raccoon no longer grants them on its own. The user presses
  「领取积分」 in the day's popup or 「每日积分领取」 under 资源用量 › 积分明细
  before 24:00 Beijing time; the press is a `prepare`, then an Aliyun captcha,
  then the claim. A claim needs a person to answer that captcha, so the plugin
  never claims: it reads `setting_info`'s `daily_point_claim` (`dailyClaimOf`)
  and answers `captcha` with where to claim them, or `done` when they are
  claimed. Lane records that as its own state, not a failure
  (`src/checkin.js`, `manual`), and asks again half an hour later, so it reads
  已签到 once the user has claimed them.

## What the plugin does

- **Sign-in**: a browser flow through `https://xiaohuanxiong.com/code/authorize`
  with a random 64-character hex `state` and a `127.0.0.1:<port>/auth/callback`
  loopback (the page's `desktop_callback=loopback` contract); a read-only reuse
  of the Raccoon desktop app's own `auth.json`; and a manual callback/Token
  paste. Lane wires the first two.
- **Tokens**: the access token is a JWT whose `exp` is the expiry; renewal is a
  single-flight 5-minute lead (`LEAD_MS`), and a refresh token spent by another
  process is waited on rather than read as a sign-out.
- **Models**: the live catalogue comes from
  `https://xiaohuanxiong.com/api/web/llm/v2/model_catalog`, with context,
  output limit, vision, the vendor's own thinking levels (`raccoon_thinking`)
  and its credit multiplier per model.
- **Chat**: OpenAI-compatible chat completions at
  `/api/web/llm/v2/chat/completions`. The vendor does not read
  `reasoning_effort`; the plugin maps it onto its private
  `raccoon_thinking_level` and drops the OpenAI field.
- **Usage and check-in**: credits, the daily pool (`daily_points`, 300/day,
  each slice good for 7 days) and the daily grant, read from the account's
  income bills; a chat refused with `200109` is answered as a 3-hour 429.

## Scope used by Lane

Only `RaccoonAuthPlugin` (`raccoon`) is registered. There is one site — Raccoon
has no domestic/overseas split — and no second factory in the package.

## Why this and not `magpie-raccoon-auth`

`magpie-raccoon-auth` is a third-party Magpie provider plugin with its own
publishing and provenance (`github.com/lin2670/magpie-plugins`). Lane vendors
the magpie-community package, which is the same upstream organisation as every
other plugin under `vendor/`, so one review process covers them all.
