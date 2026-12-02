# Vendored Kiro auth plugin

index.mjs, opencode.mjs, opencode2.mjs, package.json and README.md in this
directory are a copy of `@magpie-community/opencode-kiro-auth@0.1.49`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/kiro>
- Version: `0.1.49`
- npm tarball: `opencode-kiro-auth-0.1.49.tgz`, shasum
  `14a38ad17a5b9b5c19252222a5251a56884ab784`, integrity
  `sha512-xOVcX2W9eft5CRb6DTKRo2W0BhruAu1M4XCoSFFhDHaPdc/ZkNb9Q9MfiFOoZjY091+onL1VUH+9kTHRNOfjzw==`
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
