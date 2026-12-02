# Vendored Trae auth plugin

index.mjs, opencode.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-trae-auth@0.2.61`, as published on npm. The
published `index.mjs` SHA-256 was
`C79B0792CBB9235F96AE4A40BB42F112C6112C3448D5373B86314A492887017C`; the copy
Lane ships — the same file plus the local patch recorded below — has SHA-256
`86ADD4C0E1DF832157C8251DE3945DDDA1B08786005C5D8ECCC286D6F65B295A`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/trae>
- Version: `0.2.61`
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
  Re-applied on 0.2.60 and again on 0.2.61; the three anchors (`seesOf`'s
  block, `modelOf`'s tail after `...traeRateOf(m)`, and the `_internal`
  export) are unchanged from 0.2.57.
- The browser callback binds a random `state` into `auth_callback_url` and
  refuses a callback that does not carry the same value. The callback no longer
  answers `Access-Control-Allow-Origin: *`; a top-level browser navigation does
  not need CORS, and a page that could read the callback response could also
  drive a sign-in with tokens it chose.

The patch still earns its place on 0.2.61 even though upstream now filters
some models by plan: that filter is **Trae CN only** (`site.plans` exists for
`trae-cn` alone), it is skipped for enterprise seats, and it holds nothing
back when the plan read fails — in all three cases the list is served whole
and this flag is the only thing telling Lane a model is out of reach. On
Trae Global, which has no plan table, it is the only signal.

`test/trae.test.js` pins the flag's behaviour, and
`test/vendor-plugin.test.js` enforces that a modified copy records its changes
here.

## What 0.2.61 adds

One release, and a larger change than the version number suggests. Nothing it
does touches the patch anchors.

- **0.2.61 — an account's own plan decides its model list.** Trae's list names
  every model to every account; each entry's `display_contact_config` names the
  plans that may use it (`identity_list`: Free 0, Pro 1, Pro+ 2, Ultra 3,
  Trial 4, Lite 5, Express 100), and Trae's IDE greys out the rest. Asked
  anyway, Trae answers 1005 with `extra: {"plan": N}`. The plugin now reads the
  account's plan from the credits page (`ide_user_ent_usage`) — `identityOf`
  over the realm's new `site.plans` table — and leaves out the models the plan
  has no identity for (`onPlan`, `identitiesOf`), plus any model Trae turned
  away for that plan for the next 6 hours (`refusedOnPlan`, `PLAN_REFUSED_MS`).
  A plan-refusal answer now names the plans a model is on and up to six models
  the plan does have (`planSays`) instead of only the bare code.

  The read is cached per account for `REREAD_MS` (5 minutes) and rides the
  model-list refresh in `Promise.all`, so it is one extra request per five
  minutes at most, not per chat. It reuses the existing `post()` and the same
  `site.usage` endpoint and body the credit windows already read — no new host,
  no new path, and no new request shape.

  Upstream's own note: **"Not tried on a real account of each plan."** A wrong
  plan table would hide models a paid account does have, so the first check on
  a paid Trae CN account should be that its list is still complete.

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
