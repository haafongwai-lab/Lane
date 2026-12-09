# Vendored Kiro auth plugin

index.mjs, opencode.mjs, opencode2.mjs, package.json and README.md in this
directory are a copy of `@magpie-community/opencode-kiro-auth@0.1.55`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/kiro>
- Version: `0.1.55`
- npm tarball: `opencode-kiro-auth-0.1.55.tgz`, shasum
  `a8fba54d9757dd58ed0234e7071d8c31b9e38417`, integrity
  `sha512-1MLthOoyLPUFLj14TUMkdvWKctRoxWAo8NhRmpq4Wz24D9vklgFnSrib3QKd0xyR3zSZnMnK8e9g0vMn52vbPg==`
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

None. This copy is the published 0.1.55 tarball's five files unchanged. The
tarball is archived at `../originals/opencode-kiro-auth-0.1.55.tgz`, and
`test/vendor-plugin.test.js` compares every file byte for byte.

## What 0.1.52 — 0.1.55 add

Four releases: a tool's images reach the message that answers it, bonus credits
are read by status instead of being lost, a mixed overage sums what it should,
and a model list that could not be read says so. None touches the sign-in, the
Messages shape, the refusal semantics or the account naming Lane depends on.

- **0.1.52 — a tool result of images alone is not a failed call** (`toolImages`,
  `imagesSaid`, `imagesGone`, `sayImages`, plugins#1976, magpie#369/#1861): a
  tool's images go with the message that answers its call, and the result says
  so — told "(no output)", a result of images alone (Claude Code's Read on a
  PNG) read as a failed call and the model left the image unread. A step that
  sends fewer of them, and a message whose images are not sent again, say that
  too instead of claiming the image is attached.
- **Bonus credits are shown by status** (`BONUS_GONE`, `BONUS_KNOWN`): the
  statuses that mean a bonus is no more are EXPIRED, REVOKED, CANCELLED and
  CANCELED; any other status is shown with its count and its own status beside
  it, so a new kind of bonus isn't lost from the card. Only an `ACTIVE` one
  counts as credits left or tells of credits lapsing.
- **A mixed overage sums every plan and every overage** (`regionsUsage`,
  `onCredits`, `setAside`, `lapsing`, `overAmount`, `overLimit`): with overage
  on in one counted region and off in another, what stops each differs, so the
  sum is every plan and every overage and the window is named "Credits +
  overage". A sum used up goes on on a bonus as a region's own stop does; a
  bonus lapsing before the reset sets the sum aside only, so it isn't asked
  last and lost.
- **A region on its overage is picked last** (`creds.overage`, `stateOf`): the
  first enabled region with plan credits left, then the first with overage
  left — overage costs twice a plan's credits ($0.04 to $0.02).
- **A model list that could not be read says so** (`FELL_BACK`,
  `FELL_BACK_WHY`, plugins#1928): the list handed back is marked
  `Symbol.for("magpie.fellBack")` with the reason, so magpie keeps the list it
  had and the picks with it instead of taking a fallback for the account's own.
- **A refresh the user asked for lists the regions again** (`creds.reprobe`):
  `usage(getAuth, provider, { asked: true })` asks the regions' profiles again
  at once, so a region an admin just enabled shows without signing in again.

The host set is unchanged (5) and the path set unchanged (2):
`app.kiro.dev`, `prod.us-east-1.auth.desktop.kiro.dev` and
`runtime.us-east-1.kiro.dev` (kiro.dev), `view.awsapps.com` and
`d-xxxxxxxxxx.awsapps.com` (awsapps.com); `/v1/responses` and `/v1/token`.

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
