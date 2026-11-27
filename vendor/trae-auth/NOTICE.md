# Vendored Trae auth plugin

index.mjs, opencode.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-trae-auth@0.2.57`, as published on npm. The
published `index.mjs` SHA-256 was
`769ADFBDE56769C853526AF2C673DCFEE7F754B5E9BE8F4BC77D59217EA50126`; the copy
Lane ships — the same file plus the local patch recorded below — has SHA-256
`1F16CCD2F556CF2C8743CEC132621483E43A9E76FB63EABBA0DADF9804C9C6B1`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/trae>
- Version: `0.2.57`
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
  Re-applied on 0.2.57; the three anchors (`seesOf`'s block, `modelOf`'s tail
  after `...traeRateOf(m)`, and the `_internal` export) are unchanged from
  0.2.44.

`test/trae.test.js` pins the flag's behaviour, and
`test/vendor-plugin.test.js` enforces that a modified copy records its changes
here.

## What 0.2.45 – 0.2.57 add

Thirteen releases, centred on enterprise (SaaS) seats; none of them touches the
patch anchor behaviour Lane relies on.

- **Sign-in** — a second browser method, `${site.name} enterprise account
  (browser)`, opens the realm's enterprise console's own authorization page
  (`console.enterprise.trae.cn/authorization`) instead of the consumer site's.
  Since November 2026 trae.cn sends a signed-out browser to a Doubao/Feishu
  account sign-in with no route to an enterprise one, so a seat that signs in
  with its TRAE enterprise email, the console's Doubao/Feishu tab or the
  tenant's SSO has to start on the console (plugins#1516). `namedHost` accepts a
  bare hostname from a callback, and `saasToken` reads a JWT's `{"scope":"saas"}`
  scope (claims under `data` too) to recover the seat's host when the callback
  named none.
- **Requests** — an enterprise model is asked on its own endpoint when its
  detail carries `custom_config` with `provider: custom_openai_compatible`,
  `auth_type: 0` and a `base_url` ending in `/chat/completions` (`directOf`,
  `askDirect`); the request is a plain OpenAI chat under the detail's
  `model_name` with `Authorization: Bearer <ak>`. **The host comes from the
  server's answer, not from this file** — see "Egress" below. An endpoint that
  does not answer an OpenAI completion falls back to `llm_utils_chat`, and a
  401/403 remembers the `ak` (`directRefused`) so it is not retried.
- **Reply length** — `enterprise_custom_hyper_params {max_tokens, multimodal}`
  is sent beside `config_source`/`is_custom_model` for an enterprise model, and
  `TRAE_CUT` (2000) is the length Trae stops such a model at whatever limit is
  asked; `continued` asks on, `CUT_ROUNDS` (16) bounds the rounds, and
  `GO_ON`/`THINK_ON`/`THOUGHT_ROUNDS`/`cutFinish`/`reasoned`/`ending` carry the
  continuation (plugins#1366).
- **Diagnostics** — `MAGPIE_TRAE_DEBUG=1` writes each chat request and how
  Trae's answer ended to stderr. The ak is never written, only its length.

The host set (11) and path set (14) Lane audits are unchanged from 0.2.44.

## Egress

`askDirect` fetches `dir.url`, a URL built from the model detail's
`custom_config.base_url` — a value the **server** supplies. It names no literal
host in this file, so a source scan cannot see it. It is not unguarded: it calls
`globalThis.fetch`, which `src/egress.js` wraps inside the provider's
`withEgress()` scope, so `egressMode: "enforce"` refuses a host outside
`ALLOW_HOSTS`/`VENDOR_FAMILIES` and `"monitor"` records it. A chat on an
enterprise model whose detail points at a third-party host is therefore visible
in the audit trail, and blocked under enforce. This is the one channel an
upgrade review should look at by hand rather than by baseline diff.
