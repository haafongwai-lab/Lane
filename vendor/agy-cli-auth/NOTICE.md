# Vendored agy-cli (Antigravity local CLI) auth plugin

This directory is a copy of `@magpie-community/opencode-agy-cli-auth@0.1.237`,
the plugin that runs the local `agy` CLI through its Agent Client Protocol
(`agy acp`) and exposes Antigravity subscription models to Lane.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/agy-cli>
- Upstream commit: `f3bd894ec9f47701467daba00d5135052b03c1b9`
  (`agy-cli 0.1.237: AGY_BRIDGE_OWED_CARRY=0 books a left turn on no later response (#2222)`, 2026-12-09)
- Version: `0.1.237`
- License: MIT — see `LICENSE` (Copyright (c) 2026 DylanLIiii; Copyright (c) 2026 gitxm; Copyright (c) 2026 yce)
- Why: a fresh clone must build and run even if the registry is unreachable.

## Where the copy came from

The package is **not published on npm**: `@magpie-community/opencode-agy-cli-auth`
answers 404 on both `registry.npmjs.org` and `registry.npmmirror.com`, so there
is no tarball and no npm `integrity` to pin. The copy was taken from the
package directory of the upstream repository at the commit above, through the
repository's own `codeload` tarball. Each file is recorded here by its SHA-256
so the bytes Lane ships can be checked against the commit:

| File | Bytes | SHA-256 |
|---|---|---|
| `LICENSE` | 1115 | `46f74979a7382f51ececa310eb3f3bd2a04addcd2b4dc3e27721c8eada0a07bd` |
| `NOTICE.upstream.md` | 8480 | `98327e15612a96d46a975673facab2aed314999dc9911c4e44f9f766c7e9cdae` |
| `README.en.md` | 52195 | `192a845abe4de5e4d2e94d6b6844d9ef69f7aed364e5281c6b2caf40c9969710` |
| `README.md` | 52259 | `f23fd133191e7966ff0d39fee48358d07f8a9bc8b66acdeed6cf2b91e8ceba3b` |
| `account.mjs` | 5500 | `1ce6409e4e581d58ea48cad836b85f9bb47121830d94cbda08b92394d1e83654` |
| `agent-summary.mjs` | 14305 | `075962b01ce62d27df1f1e545530399167955d4492ddfeb5825524b896ded1fe` |
| `agy-version.mjs` | 2146 | `ce2a8a50e1a420dee5bacded4fb5bd7a3fe067a90417c72f261fe7b5deee55fb` |
| `array-items.mjs` | 7859 | `3011ff536942008a83c290c33cda9f9fcb18c2db90cb7de810d7bd816e0aa563` |
| `cloak.mjs` | 21869 | `c6f199388794d76a251b7aaf5e3453018630d1770eef0d6739be10f8fe7d567b` |
| `default-agent.mjs` | 6609 | `acdbaade21e9c1c456a8ca661afbdd4544c2395017b452d2ba06c260252871a7` |
| `documents.mjs` | 3878 | `9312751358b4927f05c8bda7b30698f32fd23e17a61b51c61f7473ffcaa7ab3d` |
| `gateway-free.mjs` | 8021 | `3ce36fd63c2ac688de11010a524f77881be8b28752376fd4a3aa6dea21bb45f1` |
| `history-gc.mjs` | 10912 | `4b0caa9b63b1ad6a51f17719bbb38524d27f2daaac99fcd75e10f3bc5683c3b4` |
| `hosted-search.mjs` | 32815 | `317492b668babf72246d14b9e616a51f96a9b8b740ea5267aa4c199dc652ec02` |
| `image.mjs` | 25590 | `49876a43e048f83106f00aeae0a9f1a2e2a3501364c6609cdcfa1a5a5e778f6d` |
| `import.mjs` | 4882 | `11d071e3be92627dd77ceb862c64300a28c7b3b3ea82cea6f38dd315327fc956` |
| `index.mjs` | 634011 | `cfe26c972d432304877ebcd563693db3d5108710b5c80cde87e405b106129a58` |
| `install.mjs` | 18754 | `16c763317b0cf4dcaaf99258f2370a60636acbc94c09f937ee48a4e499f5cf0a` |
| `login.mjs` | 5345 | `8797803854543af0c05a5b3c7e4624a0455d2c0bbcb30ed50d71704afcf49149` |
| `mcp-server.mjs` | 10899 | `b0ef3568cc4361108c3db2c7bde8e02646b6a7b8610b015e0e8f129e32f0f926` |
| `model-ids.mjs` | 5483 | `a308d1c5593f068dc03718791713eae97a284c4a9d8c4eaafaae2ba20f60f5e0` |
| `oneshot-acp.mjs` | 19949 | `4f3a2715a49349a56532f53bdcc1bf54040cbee847d186fb329f228c1a869d33` |
| `opencode.mjs` | 222 | `393d67697ed13d7985f46f15da9e46654085145be848a93a31cbf7174771e232` |
| `opencode2.mjs` | 26221 | `e2cd50b76efa234e5176523ad191d222ad92ef98acbf7f7add7261f5d4794459` |
| `package.json` | 1500 | `7cc5b5a10e379c4e2e9b89b142d1a4edd3a8733916dd53194e93ac7aa3f34e2b` |
| `platform.mjs` | 7839 | `d4f79eefe5a77cae94d1147ee3a76a99099ee4fe0d642406b9cd4a979aeb2706` |
| `proc.mjs` | 1875 | `6819484fd63fe316ff30070aa47cbb6bfb09e4aaef82197c4fcff1132c176f05` |
| `re2-pattern.mjs` | 22825 | `fc404a4c8436bbeda00b0872c523b8472fcb31418a10d8b35d8107f687c8896f` |
| `signin.mjs` | 23254 | `890f76469f16093f727de23506c65ff79a29bb48246c28bcf7a60077feaae567` |
| `spilled.mjs` | 19892 | `e7a54f22af688d0582c7147f3e702e0e623744c809233d31dab30946601babac` |
| `step-usage.mjs` | 12284 | `cf96f04c4bb8bbe8b242061d6cdf8f8016933d3790974e55de67854b5b916339` |
| `tool-budget.mjs` | 6872 | `df757606bc45bae1274b164cae7596945be9f5f1546ecbcfb174e54c2fbac4d4` |
| `tool-gate.mjs` | 5419 | `c89468ceece7e87f9aac3f89ce098b71a6220fc39d3753f16ffb727e32359506` |
| `tool-schema.mjs` | 26813 | `54e367e030555fd6dff6c3b2e25a4b5286b405a8ee209cb2d332a5e0b7c900bb` |
| `usage.mjs` | 58025 | `aca3aee147d6ae265ee82108449f41f2b059a4de91bc1108c24c3429d11306d7` |

The upstream package's own provenance notice is kept unchanged as
`NOTICE.upstream.md`. Only this file is Lane's addition; every other file is
byte-identical to the package at the commit above, apart from the patched
`index.mjs` (see "Local modifications").

`index.mjs` imports `history-gc.mjs` (0.1.237), so both are shipped: a copy
without it fails to load. Lane loads `index.mjs` directly by path from
`src/agy-cli.js`; it is not an npm dependency. The directory's own
`package.json` is the upstream manifest unmodified.

## Local modifications

- `index.mjs`: `windowsNcDir()` checks `AGY_BRIDGE_NC_EXE` first and uses that executable when it exists, instead of requiring `process.execPath` to be Bun. This plugin is written for Magpie, which runs plugins on Bun and therefore builds `nc.exe` in-process; Lane is Electron, so it ships its own prebuilt `nc.exe` (see `vendor/lane-nc/`) and points the plugin at it. The patch is eight added lines, `+8 / -0`, and every other byte is the published file. The SHA-256 above is for the patched copy; upstream's own `index.mjs` at that commit is `CADACF20CC2A1CC487B15B192618F8CC0846C02ED6EBB462A872FA8B1FE281AB`.

## What 0.1.206 — 0.1.237 add

Thirty-two releases, none touching the one function Lane patches.

- **A conversation takes a quiet agy instead of starting another** (0.1.210):
  an agy is kept per conversation and one quiet this long (`reuseIdleMs`,
  60 s) is reused, with at most two quiet ones kept (`maxIdle`) — seven ~750 MB
  processes on a 4-core server was the case that opened it.
- **Tool turns that arrive late no longer strand the next one**: a late tool
  result opens the next prompt (0.1.206, plugins#1961); a new agy does not
  resume another conversation that waits for a tool result (0.1.207); a search
  a turn left no longer holds up the next turn's (0.1.209, plugins#2004); what
  a left tool turn's agy ran is booked with the next response (0.1.229,
  plugins#2136), which `AGY_BRIDGE_OWED_CARRY=0` turns off (0.1.237,
  plugins#2222); a client that cuts its history mid tool turn keeps the calls
  agy holds (0.1.234, plugins#2205).
- **agy's notices are read as the errors they are**: a status notice ending a
  reply is the error its code names, with the 429's reset (0.1.216,
  plugins#1416); a banned account's notice with its appeal link fails the turn
  (0.1.223, plugins#2084) and its Error ID line is still its ending (0.1.225);
  Google's content-safety refusal fails the turn as a 400 `content_filter`
  (0.1.226, plugins#2097); a list that isn't the account's says why (0.1.224).
- **The batched web search is gone, native `web_fetch` is opt-in** (0.1.212
  plugins#1992, 0.1.213 plugins#2018): `hosted_search` was removed. A native
  session may now get magpie's own `web_fetch`, bounded per turn, plus a
  `read_file` of the session's saved tool output. Lane's relay calls neither.
- **agy's own session files are cleaned** (`history-gc.mjs`, 0.1.220,
  plugins#2024): the bridge removes the sessions it opened itself from agy's
  folder once past use — several GB a day on a machine that serves agents all
  day. Only ids it wrote down itself are removed, never the user's own agy
  conversations.
- **A usage read can renew the sign-in** (0.1.211, plugins#1923): a switch,
  off by default, lets magpie's own usage reads run agy to renew an ended
  access token; a failed renewal can open Google's sign-in page, which is why
  it is off.
- **The nc shim goes to a folder that runs it** (0.1.228, plugins#2135): with
  none that can run it, tools are refused at once instead of failing silently.
- **An agy installed after magpie started is found without a restart**
  (0.1.230).
- **Tiers, plans and refusals** (0.1.208, 0.1.232 plugins#2171, 0.1.235
  plugins#2210, 0.1.236 plugins#2199): the usage reading names the plan of the
  tier agy reports, Ultra 5x shows Google AI Ultra, and a region or Orchestrator
  refusal names the model and the proxy.
- **Smaller fixes**: masking placeholders are told apart (0.1.231,
  plugins#2160); what Google said of one account is not another's (0.1.218);
  an AgentSummary whose ask has text after it gets its own scope (0.1.227,
  plugins#2103); a launcher that can't run in an account home is not a refused
  sign-in (0.1.222, plugins#1718); a copy too old to stand in for the user's
  agy is brought up (0.1.217, plugins#2035); an estimated response is marked
  and the turn books what agy counted (0.1.219, plugins#1917); a read of agy's
  saved tool output is answered only from the asking conversation's own
  sessions (0.1.221, plugins#2027); an account's agy finds mise's tools under
  the real home (0.1.233, plugins#2164).

## Scope used by Lane

Only `AntigravityBridgePlugin` (`agy-cli`) is registered. The plugin's image
models and its new `native_web_fetch` option stay in the bundle; Lane's relay
does not call `search` and does not expose the options. The plugin owns the
`agy` sign-in, and Lane stores only the account key and the Google email the
plugin reports — never an Antigravity access or refresh token.

## Why this instead of the retired antigravity plugin

The retired `@magpie-community/opencode-antigravity-auth` calls Google Code
Assist as Antigravity's own client, outside the Antigravity app; its README
says it is withdrawn for new users because Google suspends accounts it sees
doing that. This plugin runs `agy` instead, so requests are made by Google's
own CLI under the user's own sign-in.
