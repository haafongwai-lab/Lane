# Vendored Qoder auth plugin

index.mjs, opencode.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-qoder-auth@0.2.94`, as published on npm.
SHA-256: `B7D8F50149D1A9F224D6A6D48DD8801B2AB9FFB9209BA623CA6311B40B143931`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/qoder>
- Version: `0.2.94`
- License: MIT. The package ships `LICENSE-CLIProxyAPI`, copied here as
  `LICENSE` (Copyright (c) 2025-2005.9 Luis Pater; 2025.9-present
  Router-For.ME).
- Why: a fresh clone must build and run even if the registry is unreachable.

Lane loads this file directly by path from `src/qoder.js`; it is not an npm
dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

None.

## What 0.2.90 — 0.2.94 add

Five releases: a free account listed a campaign it is never offered, dedicated
credit packages, a renewal another host already made, and the client build the
envelope claims.

- **0.2.90 — a campaign listed and never offered** (`onFreePlan`,
  `freeNoCredits`, `unclaimed`, plugins#1926): a free account is listed the
  campaign and never offered it, so it was retried all day ("today's credits
  aren't offered yet"). Once no campaign listed is still to start, the plan is
  the reason and the answer is `ineligible`, with the site's own page named. A
  campaign yet to start is waited for whatever the plan.
- **0.2.91 — dedicated credit packages** (`packageTitle`, `displayLabels`,
  plugins#2058): a package in `dedicatedResourcePackages` is a window of its
  own, named as Qoder's own panel names it (the English title in its
  `displayLabels`, else its `name`, an internal id such as
  `act-20261203-307`), with what is left and its `expiresAt` as `runsOut` /
  `runsOutAt`. Each is spent first on one model or agent only, so it is set
  aside: one used up stops nothing else.
- **A renewal another host already made** (`inLock`, `heldNewer`, plugins#332):
  the process's own lock is not enough — another host of magpie's (one
  restarted while the old one finishes its calls, a CLI's) renewed the same
  sign-in beside it, and Qoder, which spends a refresh token once, turned the
  second away and the sign-in ended. Under magpie's `client.auth.lock` the
  sign-in as saved is read again, and one another host renewed and saved is
  taken rather than spent again. Without the lock (OpenCode, an older magpie)
  the code runs as before.
- **0.2.93 — the client build the envelope claims** (`COSY_VERSION`, #2186):
  1.1.96-hotfix.8 (app 0.5.20) → 1.1.102-hotfix.6 (app 0.6.6, released
  2026-12-08), whose chat body is 0.5.20's field for field. Raised when the app
  moves, not when the CLI does.
- **0.2.94 — the device identity's machine code** (`Cosy-MachineCode`, #2186):
  the helper names a machine code beside its token and type, and Qoder's app
  sends it wherever it sends those, on a chat and on the campaigns pages. One
  the helper leaves out, or that isn't header-safe, is left off rather than
  failing the identity.

The path set is unchanged (15). The host set is unchanged (12): the two
`docs.qoder.com` / `docs.qoder.cn` literals are the check-in message's
documentation links, never fetched.

## Scope used by Lane

Only the two Qoder sites are wired: `QoderAuthPlugin` (`qoder`) and
`QoderCNAuthPlugin` (`qoder-cn`). The package also exports `QoderTeamAuthPlugin`
and QwenWork's two factories; Lane does not register them, so no Qoder Teams or
QwenWork account can be created or routed.
