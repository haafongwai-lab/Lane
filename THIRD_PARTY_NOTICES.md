# Third-party notices

Lane itself is licensed under the MIT License (see `LICENSE`). This file lists
the separate third-party components Lane vendors and the notices that travel
with them.

## @magpie-community/opencode-workbuddy-auth (vendored)

Lane uses a copy of `@magpie-community/opencode-workbuddy-auth` for WorkBuddy
sign-in, token refresh, model discovery and request handling.

- Version: `0.2.64`. `index.mjs` SHA-256 of the published file:
  `82D8F0354EBF7C36E5FFFF7DAF07B7A9D05D160BB06B72573728BC9CC6C84927`; the copy
  Lane ships (same file plus the `modelTiers` → `tier` patch recorded in
  `vendor/workbuddy-auth/NOTICE.md`) has SHA-256
  `7ADAB07F7774092D813AAE2C551E47441247460C2034A1F4DB6B5C0F94C37117`
- License: MIT — see `vendor/workbuddy-auth/LICENSE`
  (Copyright (c) 2026 magpie-community contributors)
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/workbuddy>
- Local copy: `vendor/workbuddy-auth/` (`index.mjs`, `README.md`, `LICENSE`, `NOTICE.md`)
- Original npm tarball and integrity record: `vendor/originals/`

The copy is imported directly by path from `src/workbuddy.js` and
`src/sanitize.js`; it is **not** an npm dependency, so a fresh clone builds
without reaching the registry. The one local change is recorded in
`vendor/workbuddy-auth/NOTICE.md`. The MIT copyright
notice and permission notice are shipped inside the built application because
`vendor/**/*` is listed in `build.files`.

## MediaPipe Tasks Vision (vendored)

The 摄像头 page recognizes faces and objects on this machine; the runtime and
the two models it loads are vendored so the page works offline and nothing has
to be fetched at run time.

- Runtime: `@mediapipe/tasks-vision` `1.2.3`, unmodified. `vision_bundle.mjs`
  SHA-256 `fb0c02c296f44ce0cc324ba16bd646d8773eb4a7847db4019cc4d0430db7a9b5`,
  WASM backend `wasm/vision_wasm_internal.wasm` SHA-256
  `225bc06c0f51a9cf31fea0e9e0b0243e9e01fb5ef332cc1a7fa6656dbdfdaabf`
- Models: `blaze_face_short_range.tflite` (face, float16) and
  `efficientdet_lite0.tflite` (COCO objects, float16), Google's published
  MediaPipe model artifacts
- License: Apache-2.0 — see `vendor/mediapipe/LICENSE`
- Upstream: <https://github.com/google-ai-edge/mediapipe>
- Local copy: `vendor/mediapipe/`; the original npm tarball and every file
  hash are recorded in `vendor/mediapipe/NOTICE.md`
- Loaded lazily by `desktop/app/camera.js` on the first visit to 摄像头. No
  frame is ever sent anywhere: the module has no network call, and the camera
  permission is granted only to Lane's own page.

## Mermaid (vendored)

Chat answers may carry ```mermaid fenced blocks; the chat panel renders them
as diagrams on demand through a copy of Mermaid's UMD bundle.

- Version: `11.17.2` (the 11.x line the reference demo integrates), the
  unmodified `dist/mermaid.min.js`
- License: MIT - see <https://github.com/mermaid-js/mermaid/blob/main/LICENSE>
- Upstream: <https://github.com/mermaid-js/mermaid>
- Local copy: `vendor/mermaid/` (`mermaid.min.js`)
- Loaded lazily by `desktop/app/markdown.js` when a 图表 toggle is pressed;
  diagrams render with `securityLevel: "strict"` in the page's theme, and the
  raw source stays one click away.

## KaTeX (vendored)

The chat panel renders `$...$` and `$$...$$` math through a copy of KaTeX.

- Version: `0.19.1`, unmodified distribution files (`katex.min.js`,
  `katex.min.css`, `katex.mjs`, the bundled fonts)
- License: MIT - see <https://github.com/KaTeX/KaTeX/blob/main/LICENSE>
- Upstream: <https://github.com/KaTeX/KaTeX>
- Local copy: `vendor/katex/`
- Loaded lazily by `desktop/app/markdown.js` the first time a message carries
  math; TeX inside code spans and fenced blocks is never typeset.

## @magpie-community/opencode-trae-auth (vendored)

Lane uses a copy of `@magpie-community/opencode-trae-auth` for Trae CN and
Trae Global sign-in, model discovery, usage and chat requests.

- Version: `0.2.65`. `index.mjs` SHA-256 of the published file:
  `2CEF4031E2D19C75F1B8D1D1FFD110044D308C6F1F798B4E35D6AC6FAF3B2C3E`; the copy
  Lane ships (same file plus the `needsSubscription` patch recorded in
  `vendor/trae-auth/NOTICE.md`) has SHA-256
  `227D219A56FEB77237284F93D8611C65DC48418EFA5A4D07265D429A39C2BE0F`
- License: MIT — see `vendor/trae-auth/LICENSE`
  (Copyright (c) 2026 magpie-community contributors)
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/trae>
- Local copy: `vendor/trae-auth/` (`index.mjs`, `README.md`, `LICENSE`, `NOTICE.md`)
- Loaded directly by `src/trae.js`; the MIT notice and permission text ship
  in the built application through the same `vendor/**/*` rule.

## @magpie-community/opencode-qoder-auth (vendored)

Lane uses a copy of `@magpie-community/opencode-qoder-auth` for Qoder and
Qoder CN sign-in, model discovery, usage, the daily check-in and chat
requests.

- Version: `0.2.94`. `index.mjs` SHA-256:
  `B7D8F50149D1A9F224D6A6D48DD8801B2AB9FFB9209BA623CA6311B40B143931`
- License: MIT. The package ships `LICENSE-CLIProxyAPI`, kept at
  `vendor/qoder-auth/LICENSE` (Copyright (c) 2025-2005.9 Luis Pater;
  2025.9-present Router-For.ME)
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/qoder>
- Local copy: `vendor/qoder-auth/` (`index.mjs`, `opencode.mjs`, `README.md`, `LICENSE`, `NOTICE.md`)
- Loaded directly by `src/qoder.js`; the MIT notice and permission text ship
  in the built application through the same `vendor/**/*` rule.

Only the package's two Qoder factories are registered. Its QwenWork,
QwenWork-enterprise and Qoder Teams sites are present in the file but never
wired, so no QwenWork or Qoder Teams account can be created or routed.

## @magpie-community/opencode-codearts-auth (vendored)

Lane uses a copy of `@magpie-community/opencode-codearts-auth` for Huawei Cloud
CodeArts (码道) sign-in, model discovery, credit usage, the daily 每日领取 and
chat requests, on both the mainland and the international station.

- Version: `0.3.35`. `index.mjs` SHA-256:
  `785b7118df375bbaf6a97b7b705244b2fe90b4ebb7589ea17d7d60226cc8e73e`
- License: MIT — see `vendor/codearts-auth/LICENSE`
  (Copyright (c) 2026 yuweihao17; Copyright (c) 2026 Sakura-Natsu)
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/codearts>
  at commit `c5cc1f07b0be65434d049de601428c7d235bdff6`
- Local copy: `vendor/codearts-auth/` (`index.mjs`, `client-profile.mjs`,
  `opencode.mjs`, `opencode2.mjs`, `README.md`, `LICENSE`, `NOTICE.md`)
- Loaded directly by `src/codearts.js`; the MIT notice and permission text ship
  in the built application through the same `vendor/**/*` rule.

The package is **not published on npm** (both `registry.npmjs.org` and
`registry.npmmirror.com` answer 404), so there is no tarball or npm integrity to
archive. The copy is pinned to the upstream commit above, and every shipped file
is recorded by its own SHA-256 in `vendor/codearts-auth/NOTICE.md`.

Only the package's CodeArts factory is registered. Its second provider,
OfficeAce (华为云 AgentArts / MaaS), is present in the file — including its hosts
and endpoints — but never wired, so no OfficeAce account can be created or
routed. The plugin is unofficial and not affiliated with Huawei; see the
upstream README's disclaimer.

## @magpie-community/opencode-kiro-auth (vendored)

Lane uses a copy of `@magpie-community/opencode-kiro-auth` for Kiro (Free, Pro,
Pro+, Power) sign-in, model discovery, usage and chat requests.

- Version: `0.1.55`. `index.mjs` SHA-256:
  `383CC01861841CE151DC2995ACDA76196AAEBD7D9F84E78D71456CF62E61D1A6`
- License: MIT, as `package.json` declares. The published tarball carries no
  LICENSE file of its own, so `vendor/kiro-auth/NOTICE.md` records that
  statement rather than inventing a text.
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/kiro>
- Local copy: `vendor/kiro-auth/` (`index.mjs`, `opencode.mjs`,
  `opencode2.mjs`, `README.md`, `NOTICE.md`); the original npm tarball and
  integrity record are in `vendor/originals/opencode-kiro-auth-0.1.55.tgz`
- Loaded directly by `src/kiro.js`; the MIT notice and permission text ship
  in the built application through the same `vendor/**/*` rule.

Kiro's plugin answers the Anthropic Messages protocol only. Lane converts on
the way in and on the way out in `src/translate/kiro.js` rather than teaching
the relay a second wire format.

## @magpie-community/opencode-agy-cli-auth (vendored)

Lane uses a copy of `@magpie-community/opencode-agy-cli-auth` for Antigravity
through the local `agy` CLI: agy's own Google sign-in, model and quota
discovery, and Anthropic Messages chat.

- Version: `0.1.237`. `index.mjs` SHA-256:
  `CFE26C972D432304877EBCD563693DB3D5108710B5C80CDE87E405B106129A58`
- License: MIT — see `vendor/agy-cli-auth/LICENSE` (Copyright (c) 2026
  DylanLIiii; Copyright (c) 2026 gitxm; Copyright (c) 2026 yce). The package's
  own provenance notice is kept as `vendor/agy-cli-auth/NOTICE.upstream.md`.
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/agy-cli>
- Upstream commit: `f3bd894ec9f47701467daba00d5135052b03c1b9`; the package is
  not published on npm (404 in both registries), so the commit and per-file
  SHA-256s in `vendor/agy-cli-auth/NOTICE.md` are its provenance.
- Local copy: `vendor/agy-cli-auth/` (the plugin's full `files` set)
- Loaded directly by `src/agy-cli.js`; the MIT notice and permission text ship
  in the built application through the same `vendor/**/*` rule.

The plugin runs `agy acp` on this machine, so the Google sign-in and every
model request are agy's own. Lane stores only the account key and the email
the plugin reports, never an Antigravity access or refresh token. On a machine
without the CLI, Lane calls the plugin's `auth.cli` hook on the first sign-in:
the plugin downloads Google's build for this platform and checks the release
manifest's SHA-512, keeping it in the plugin's own folder rather than over an
agy the user installed. The retired
`antigravity` plugin called Code Assist as Antigravity's client and its
upstream withdraws it for new users because Google suspends accounts seen
doing that.

## @magpie-community/opencode-raccoon-auth (vendored)

Lane uses a copy of `@magpie-community/opencode-raccoon-auth` for SenseTime
Raccoon (商汤小浣熊, `xiaohuanxiong.com`) sign-in, model discovery, credits, the
daily grant and chat requests.

- Version: `0.1.25`. `index.mjs` SHA-256:
  `B724CBFC5A932C1ABB0EB430138C32A14D7327FA2A792FB4C112875AF741B927`
- License: MIT — see `vendor/raccoon-auth/LICENSE`
  (Copyright (c) 2026 magpie-community contributors). The package directory
  carries no license file of its own; the upstream repository's root `LICENSE`
  is the one that covers it, and it is kept beside the copy.
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/raccoon>
  at commit `3adbc19e3d6f3d97652bb3b8ed8470c86c26f625`
- Local copy: `vendor/raccoon-auth/` (`index.mjs`, `opencode.mjs`,
  `opencode2.mjs`, `README.md`, `package.json`, `LICENSE`, `NOTICE.md`)
- Loaded directly by `src/raccoon.js`; the MIT notice and permission text ship
  in the built application through the same `vendor/**/*` rule.

The package is **not published on npm** (both `registry.npmjs.org` and
`registry.npmmirror.com` answer 404), so there is no tarball or npm integrity to
archive. The copy is pinned to the upstream commit above, and every shipped file
is recorded by its own SHA-256 in `vendor/raccoon-auth/NOTICE.md`. The plugin is
unofficial and not affiliated with SenseTime; see the upstream README's
disclaimer.

## Lane nc.exe shim (vendor/lane-nc)

Lane's own MIT-licensed Windows helper, not third-party code. The agy-cli
plugin starts `agy` with a private `nc` first on PATH and expects the bridge's
MCP server on stdio; on Windows agy cannot execute the plugin's `nc.cmd`
fallback and the plugin builds `nc.exe` with Bun, which Magpie has and Lane
does not. `vendor/lane-nc/nc.exe` is a small .NET Framework build of
`nc-shim.cs` with the same JSON-RPC surface as the plugin's `mcp-server.mjs`.
The vendored plugin has one local patch (recorded in its `NOTICE.md`) that
makes `windowsNcDir()` use `AGY_BRIDGE_NC_EXE` when Lane provides it.

## Upstream marks in `desktop/assets/`

The upstream rows, account cards and the route node draw each vendor's own
mark, so a user can tell two upstreams apart at a glance. They are the
vendors' trademarks, used only to identify the service an account signs in to;
see Trademarks below.

- `raccoon-official.svg` — SenseTime Raccoon (商汤小浣熊), the vendor's own
  `favicon.svg` served by `https://sta-volc.xiaohuanxiong.com/raccoon-website/prod/mime-v1/favicon.svg`
  and linked as the site icon from `https://xiaohuanxiong.com/`. Kept
  byte-identical (SHA-256 `dad76a28601f4f632d4975506d48a5618ac82b22819b3590b8a56dbcba6ed2d0`),
  including its `#192842` ink, which reads on Lane's light and dark surfaces.

## Trademarks

Lane is an independent project and is not affiliated with, endorsed by, or
sponsored by Tencent, ByteDance, Alibaba, Huawei, SenseTime, Amazon, Google,
Anthropic, OpenAI, or any upstream provider.
All product names and logos remain the trademarks of their respective owners;
the MIT license does not grant any right to use those marks.

