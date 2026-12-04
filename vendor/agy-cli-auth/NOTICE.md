# Vendored agy-cli (Antigravity local CLI) auth plugin

This directory is a copy of `@magpie-community/opencode-agy-cli-auth@0.1.205`,
the plugin that runs the local `agy` CLI through its Agent Client Protocol
(`agy acp`) and exposes Antigravity subscription models to Lane.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/agy-cli>
- Upstream commit: `5176678054ea5ad4c5d074063583f84748b4f733`
  (`agy-cli 0.1.205: match each parallel search_web call to its own step output (#1951)`, 2026-12-03)
- Version: `0.1.205`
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
| `README.en.md` | 49194 | `f8206d1a1ace80b1fc430594a8577e6317d5016eaabd4fe65c0a58c583bf7878` |
| `README.md` | 48039 | `3b0f40458a6773459ac143b12c1a0f4af212faec32f4083fe39f001b4a24823a` |
| `account.mjs` | 3131 | `9c527d3633776a8d1408fb4d682e8ba4dba67fcc9cd329df684d0f75c088c36a` |
| `agent-summary.mjs` | 13513 | `5f341cc1fa8b78b709d856eed5e36ff15026e756f21b7f32d00870b5c6364595` |
| `agy-version.mjs` | 2146 | `ce2a8a50e1a420dee5bacded4fb5bd7a3fe067a90417c72f261fe7b5deee55fb` |
| `array-items.mjs` | 7859 | `3011ff536942008a83c290c33cda9f9fcb18c2db90cb7de810d7bd816e0aa563` |
| `cloak.mjs` | 21869 | `c6f199388794d76a251b7aaf5e3453018630d1770eef0d6739be10f8fe7d567b` |
| `default-agent.mjs` | 6609 | `acdbaade21e9c1c456a8ca661afbdd4544c2395017b452d2ba06c260252871a7` |
| `documents.mjs` | 3878 | `9312751358b4927f05c8bda7b30698f32fd23e17a61b51c61f7473ffcaa7ab3d` |
| `gateway-free.mjs` | 4876 | `11c120fd1cf2710c607506b8d326cbb9373507528d98b6812aea59b980bf41ef` |
| `hosted-search.mjs` | 46120 | `5c005963ca27296e12acc4ea3f4f7dfedba70f167a93fcfaecce30ea81f0eee8` |
| `image.mjs` | 25590 | `49876a43e048f83106f00aeae0a9f1a2e2a3501364c6609cdcfa1a5a5e778f6d` |
| `import.mjs` | 4882 | `11d071e3be92627dd77ceb862c64300a28c7b3b3ea82cea6f38dd315327fc956` |
| `index.mjs` | 573479 | `89fbd3db44a320d4c25a5af12cb9962eac1093cddd93decfbcdedf3cd93a055b` |
| `install.mjs` | 18089 | `feecc9850d31a91201b4504b07e25cf05375b7e6ef85061af98c2e70a6472f67` |
| `login.mjs` | 5345 | `8797803854543af0c05a5b3c7e4624a0455d2c0bbcb30ed50d71704afcf49149` |
| `mcp-server.mjs` | 10899 | `b0ef3568cc4361108c3db2c7bde8e02646b6a7b8610b015e0e8f129e32f0f926` |
| `model-ids.mjs` | 5483 | `a308d1c5593f068dc03718791713eae97a284c4a9d8c4eaafaae2ba20f60f5e0` |
| `oneshot-acp.mjs` | 19850 | `9a5ccdf332b50e9d84e71909fd34125214a22f272738d513cb0a88e4862bab1c` |
| `opencode.mjs` | 222 | `393d67697ed13d7985f46f15da9e46654085145be848a93a31cbf7174771e232` |
| `opencode2.mjs` | 26221 | `e2cd50b76efa234e5176523ad191d222ad92ef98acbf7f7add7261f5d4794459` |
| `package.json` | 1478 | `c055dcd8a9337004eb40173454d456c28dc8e611a6cb3423655a11181d2c33ea` |
| `platform.mjs` | 7814 | `7c98eca427fb4500c667fee87e95b3a2961a78737e1350c9c1b61496fa36dc76` |
| `proc.mjs` | 1875 | `6819484fd63fe316ff30070aa47cbb6bfb09e4aaef82197c4fcff1132c176f05` |
| `re2-pattern.mjs` | 22825 | `fc404a4c8436bbeda00b0872c523b8472fcb31418a10d8b35d8107f687c8896f` |
| `signin.mjs` | 22429 | `93d943016fb28513abd54f1e515d3a782f378d036d5a0f0193f30a06116aaf0f` |
| `spilled.mjs` | 18539 | `7cf257caba06baed6a07c26ce9eb8df8e92a7ab7eec9083115dafefa9c0fed13` |
| `step-usage.mjs` | 12284 | `cf96f04c4bb8bbe8b242061d6cdf8f8016933d3790974e55de67854b5b916339` |
| `tool-budget.mjs` | 6872 | `df757606bc45bae1274b164cae7596945be9f5f1546ecbcfb174e54c2fbac4d4` |
| `tool-gate.mjs` | 910 | `703d38c6611268298092851a3a2ebcb3c19527ea6ef6fcaa86bacf5bb18c9166` |
| `tool-schema.mjs` | 26813 | `54e367e030555fd6dff6c3b2e25a4b5286b405a8ee209cb2d332a5e0b7c900bb` |
| `usage.mjs` | 52028 | `eda64f8fa864454c9b20d60a64c6af2213cb1dc533b1f1c11f21c34e5ffe8a7b` |

The upstream package's own provenance notice is kept unchanged as
`NOTICE.upstream.md`. Only this file is Lane's addition; every other file is
byte-identical to the package at the commit above.

Lane loads `index.mjs` directly by path from `src/agy-cli.js`; it is not an
npm dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

- `index.mjs`: `windowsNcDir()` checks `AGY_BRIDGE_NC_EXE` first and uses that executable when it exists, instead of requiring `process.execPath` to be Bun. This plugin is written for Magpie, which runs plugins on Bun and therefore builds `nc.exe` in-process; Lane is Electron, so it ships its own prebuilt `nc.exe` (see `vendor/lane-nc/`) and points the plugin at it. The patch is four lines plus a comment; every other byte is the published file. The SHA-256 above is for the patched copy.

## Scope used by Lane

Only `AntigravityBridgePlugin` (`agy-cli`) is registered. The plugin's
web-search hook, hosted-search switch and image models stay in the bundle;
Lane's relay does not call `search` and does not expose the options. The
plugin owns the `agy` sign-in, and Lane stores only the account key and the
Google email the plugin reports — never an Antigravity access or refresh token.

## Why this instead of the retired antigravity plugin

The retired `@magpie-community/opencode-antigravity-auth` calls Google Code
Assist as Antigravity's own client, outside the Antigravity app; its README
says it is withdrawn for new users because Google suspends accounts it sees
doing that. This plugin runs `agy` instead, so requests are made by Google's
own CLI under the user's own sign-in.
