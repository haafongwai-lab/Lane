# Third-party notices

Lane itself is licensed under the MIT License (see `LICENSE`). This file lists
the separate third-party components Lane vendors and the notices that travel
with them.

## @magpie-community/opencode-workbuddy-auth (vendored)

Lane uses a copy of `@magpie-community/opencode-workbuddy-auth` for WorkBuddy
sign-in, token refresh, model discovery and request handling.

- Version: `0.2.52`. `index.mjs` SHA-256 of the published file:
  `4D0E5BF92F24E58A5BBF783D06C31C3F788C3206AAAD886C30DEEDB99BA1AAB4`; the copy
  Lane ships (same file plus the `modelTiers` → `tier` patch recorded in
  `vendor/workbuddy-auth/NOTICE.md`) has SHA-256
  `59CB8CBD8DDED983E28E2C2C7806B4CB455D51452CFB4DF7F0E28BAEDD7DA570`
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

- Version: `0.2.64`. `index.mjs` SHA-256 of the published file:
  `9BA05D1AF839C25717701779549B7CB6F71BB03214EAF9B436939F6BDF4D1092`; the copy
  Lane ships (same file plus the `needsSubscription` patch recorded in
  `vendor/trae-auth/NOTICE.md`) has SHA-256
  `F512FA294469B92DECD08C00E37ABC798B64A15C31CA21B51D6D2EF6BBC82C2E`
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

- Version: `0.2.89`. `index.mjs` SHA-256:
  `D70BD7F710FF2A203D8C422C14B064650967BF37FD865A6E596EBD9AADBC5A34`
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

- Version: `0.3.22`. `index.mjs` SHA-256:
  `2694a27fd3c78635d57806786d539610782bc4e63b7d32d1ee62608b2b44042d`
- License: MIT — see `vendor/codearts-auth/LICENSE`
  (Copyright (c) 2026 yuweihao17; Copyright (c) 2026 Sakura-Natsu)
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/codearts>
  at commit `4e0cdabbbae17eaab9d62b2995f90033362b92b9`
- Local copy: `vendor/codearts-auth/` (`index.mjs`, `opencode.mjs`,
  `opencode2.mjs`, `README.md`, `LICENSE`, `NOTICE.md`)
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

- Version: `0.1.51`. `index.mjs` SHA-256:
  `9D8160355237229F1C4EC64BC68E480342A0CF24021845881C32465B91DB8251`
- License: MIT, as `package.json` declares. The published tarball carries no
  LICENSE file of its own, so `vendor/kiro-auth/NOTICE.md` records that
  statement rather than inventing a text.
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/kiro>
- Local copy: `vendor/kiro-auth/` (`index.mjs`, `opencode.mjs`,
  `opencode2.mjs`, `README.md`, `NOTICE.md`); the original npm tarball and
  integrity record are in `vendor/originals/opencode-kiro-auth-0.1.51.tgz`
- Loaded directly by `src/kiro.js`; the MIT notice and permission text ship
  in the built application through the same `vendor/**/*` rule.

Kiro's plugin answers the Anthropic Messages protocol only. Lane converts on
the way in and on the way out in `src/translate/kiro.js` rather than teaching
the relay a second wire format.

## @magpie-community/opencode-agy-cli-auth (vendored)

Lane uses a copy of `@magpie-community/opencode-agy-cli-auth` for Antigravity
through the local `agy` CLI: agy's own Google sign-in, model and quota
discovery, and Anthropic Messages chat.

- Version: `0.1.205`. `index.mjs` SHA-256:
  `387FC8C587BD7F137C9815EDCB14C31C4623E965B707AEDE3997C67B078AC062`
- License: MIT — see `vendor/agy-cli-auth/LICENSE` (Copyright (c) 2026
  DylanLIiii; Copyright (c) 2026 gitxm; Copyright (c) 2026 yce). The package's
  own provenance notice is kept as `vendor/agy-cli-auth/NOTICE.upstream.md`.
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/agy-cli>
- Upstream commit: `5176678054ea5ad4c5d074063583f84748b4f733`; the package is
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

## Lane nc.exe shim (vendor/lane-nc)

Lane's own MIT-licensed Windows helper, not third-party code. The agy-cli
plugin starts `agy` with a private `nc` first on PATH and expects the bridge's
MCP server on stdio; on Windows agy cannot execute the plugin's `nc.cmd`
fallback and the plugin builds `nc.exe` with Bun, which Magpie has and Lane
does not. `vendor/lane-nc/nc.exe` is a small .NET Framework build of
`nc-shim.cs` with the same JSON-RPC surface as the plugin's `mcp-server.mjs`.
The vendored plugin has one local patch (recorded in its `NOTICE.md`) that
makes `windowsNcDir()` use `AGY_BRIDGE_NC_EXE` when Lane provides it.

## Trademarks

Lane is an independent project and is not affiliated with, endorsed by, or
sponsored by Tencent, ByteDance, Alibaba, Huawei, Amazon, Google, Anthropic,
OpenAI, or any upstream provider.
All product names and logos remain the trademarks of their respective owners;
the MIT license does not grant any right to use those marks.

