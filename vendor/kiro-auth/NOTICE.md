# Vendored Kiro auth plugin

index.mjs, opencode.mjs, opencode2.mjs, package.json and README.md in this
directory are a copy of `@magpie-community/opencode-kiro-auth@0.1.51`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/kiro>
- Version: `0.1.51`
- npm tarball: `opencode-kiro-auth-0.1.51.tgz`, shasum
  `f27c35b8d589715b57c794ba6b847b1406567f7d`, integrity
  `sha512-wWeqkz798Jj0sGTanCLPxmrDeytu3Rf1G9U3Is1FZ0Ief85oAJj0SUFnbsHx7/1jvNy2PBjTAm9TUImVRbmCSQ==`
- License: MIT, as `package.json` declares. The published tarball carries no
  LICENSE file of its own — this is the upstream package's own statement, and
  Lane keeps it with the copy rather than inventing a text.
- Why: a fresh clone must build and run even if the registry is unreachable.

## What the copy is used for

Lane loads the factory this package exports (`KiroAuthPlugin`) and drives its
hooks the same way it drives the other four upstream plugins. Nothing in this
directory is edited: an upstream fix is a new copy, and `src/plugin-store.js`
can install one under the data directory without touching the vendored
baseline.

## The one shape difference

Every other vendored plugin speaks OpenAI chat completions in both directions,
which is what Lane's relay sends. Kiro's plugin answers **Anthropic Messages**
only: its loader declares `baseURL` and a `fetch` that refuses any path but
`/messages`. Lane therefore converts on the way in and on the way out — see
`src/translate/kiro.js` — rather than teaching the relay a second wire format.

## Local modifications

None. This copy is the published 0.1.51 tarball's five files unchanged. The
tarball is archived at `../originals/opencode-kiro-auth-0.1.51.tgz`, and
`test/vendor-plugin.test.js` compares every file byte for byte.

## What 0.1.50 — 0.1.51 add

Two releases, neither touching the sign-in, the Messages shape, the refusal
semantics or the account naming Lane depends on.

- **0.1.50 — one counted region's windows aren't shown twice**
  (`regionsUsage`, `ownOf`, #1845): with one region counted (the other not
  enabled, or a pin) the sum is that region's month, and its own plan/overage
  windows were pushed beside it, so the card showed 积分 and Credits
  (us-east-1) with the same numbers. They are now shown only when more than
  one region is counted.
- **0.1.51 — a renewal that fails to save is retried and kept**
  (`SETTLE_MS`, `storedNewer`, `keep`, `unsaved`, `creds.reading`,
  plugins#1909): Kiro may have spent the refresh token a renewal replaces, so
  one that never reaches the store signs the account out at the next start.
  `keep` tries three times and logs a failure; `creds` saves it again at the
  next use, and a refresh token Kiro turned away is waited on (250/500/750 ms)
  for another process of magpie's to save what it got before the account is
  taken as gone. The request and usage hooks pass their `getAuth` through
  `creds.reading` for that wait.

## Upstream behaviour worth knowing

Taken from this version's README, and true of this copy:

- Sign-in methods: Kiro's page (Google, GitHub), AWS Builder ID, IAM Identity
  Center, the Kiro CLI's or IDE's own sign-in on this machine, and a
  `ksk_…` API key. The first three need prompts answered before the browser
  opens; the CLI/IDE method reads `%APPDATA%\kiro-cli\data.sqlite3` or
  `~/.aws/sso/cache/kiro-auth-token.json`.
- A refusal that means "this model's allowance is done" is a `429`; no
  capacity is `503`; throttling says "rate limited". Lane's failover reads
  those the same way it reads the other upstreams'.
- Kiro reports credits, not token counts, so the plugin estimates the input
  from the prompt it sent. `usage.credit` is Kiro's own metered figure.
- The plugin declares no `auth.checkin`: Kiro has no daily claim, and Lane's
  `KiroProvider` sets `checkinFallback = false` for that reason.
