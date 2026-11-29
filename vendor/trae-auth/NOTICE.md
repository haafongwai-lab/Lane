# Vendored Trae auth plugin

index.mjs, opencode.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-trae-auth@0.2.60`, as published on npm. The
published `index.mjs` SHA-256 was
`D304BCAB40CC972EAA82B77FC0ECE7AF63F42E907DD4F21FE91A40F98B72032F`; the copy
Lane ships — the same file plus the local patch recorded below — has SHA-256
`0BDA608AAA42105E96A944BA8A757EC18030F6A7CC32C38978AEE5F97557B62E`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/trae>
- Version: `0.2.60`
- License: MIT — see `LICENSE` (Copyright (c) 2026 magpie-community contributors)
- Why: a fresh clone must build and run even if the registry is unreachable.

Lane loads this file directly by path from `src/trae.js`; it is not an npm
dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

- `modelOf` marks a model whose `display_contact_config.access.data.identity_list`
  does not include the free tier (`0`) with `needsSubscription: true`. Trae CN
  serves those models only to paid identities, and asking for one on a free
  account answers `4001` on every function. The list Lane shows uses this flag
  to filter them; a model whose entry says nothing carries no flag.
  Re-applied on 0.2.60; the three anchors (`seesOf`'s block, `modelOf`'s tail
  after `...traeRateOf(m)`, and the `_internal` export) are unchanged from
  0.2.57.

`test/trae.test.js` pins the flag's behaviour, and
`test/vendor-plugin.test.js` enforces that a modified copy records its changes
here.

## What 0.2.58 — 0.2.60 add

Three releases, centred on what a turn is billed. None of them touches the
patch anchor behaviour Lane relies on.

- **0.2.58 — a turn's settled record** (`turnBilling`, `BILLING_PATH`,
  `BILLING_WAIT`): after an answer, the plugin reads Trae's commercial session
  usage (`POST /api/v1/commercial/get_session_usage`) and reports the turn's
  share as `usage.credit` (and `credits`), with the record's
  `extra_info.cache_read_token` filling `cached_tokens` when `token_usage`
  named no cache read (a stream's own count wins). The record is the
  conversation's — its `session_id` — so a turn is the record now less the last
  read for that conversation, and a record still being written is asked again
  within the wait: 2 s at most, 400 ms for a stream's end and 2.5 s for a
  body's. A refused or failed read leaves the answer unchanged. The host is the
  realm's `billing` host — **`api5-normal.mchost.guru`, new here, and Trae
  CN's only** (Global's commercial host is not known) — or
  `TRAE_USAGE_API_HOST` when set. An enterprise model asked at its own
  endpoint is booked nothing, so no settlement is read.
- **0.2.59 — an enterprise model's twin id** (`twinId`): a model whose
  `config_name` a Trae preset also names (Trae CN lists `kimi-k3.1-pro` as both)
  is listed as `<provider>//<config_name>`, as the enterprise console writes it,
  and is still asked by its bare `config_name` with `config_source` 2. Before,
  both went under the bare id, the preset's entry won, and the enterprise model
  could not be asked (#1605).
- **0.2.60 — this copy.** The README names no separate change for it; the
  settlement read and the twin id above arrive across the three.

The host set grows from 11 to 12 (only `api5-normal.mchost.guru`) and the path
set from 14 to 15 (`/api/v1/commercial/get_session_usage`). Both are recorded
in `docs/egress-baseline.txt` / `docs/egress-paths-baseline.txt` and described
in `src/egress-hosts.js` / `src/egress-paths.js`.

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
overrides it, and of the console host a sign-in names: neither is a literal in
this file. Both go through the guarded `fetch` as well, under the same rule.
These are the channels an upgrade review should look at by hand rather than by
baseline diff.