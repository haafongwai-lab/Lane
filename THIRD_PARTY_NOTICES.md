# Third-party notices

Lane itself is licensed under the MIT License (see `LICENSE`). This file lists
the separate third-party components Lane vendors and the notices that travel
with them.

## @magpie-community/opencode-workbuddy-auth (vendored)

Lane uses a copy of `@magpie-community/opencode-workbuddy-auth` for WorkBuddy
sign-in, token refresh, model discovery and request handling.

- Version: `0.2.49`. `index.mjs` SHA-256 of the published file:
  `10A2710BDAFCCCF34EB610748FD88DD100A1CC088C6C80764A46D40E2D65ECDE`; the copy
  Lane ships (same file plus the `modelTiers` → `tier` patch recorded in
  `vendor/workbuddy-auth/NOTICE.md`) has SHA-256
  `28066E065BF697897E2CD741A3971535253CE905E4609115119BE6A282FBF51B`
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

- Version: `0.2.61`. `index.mjs` SHA-256 of the published file:
  `C79B0792CBB9235F96AE4A40BB42F112C6112C3448D5373B86314A492887017C`; the copy
  Lane ships (same file plus the `needsSubscription` patch recorded in
  `vendor/trae-auth/NOTICE.md`) has SHA-256
  `86ADD4C0E1DF832157C8251DE3945DDDA1B08786005C5D8ECCC286D6F65B295A`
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

- Version: `0.2.84`. `index.mjs` SHA-256:
  `83AF82AB1EA6CC3551F44E94C6D35845720903B7D82B7BF6729183173968DFD9`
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

## Trademarks

Lane is an independent project and is not affiliated with, endorsed by, or
sponsored by Tencent, ByteDance, Alibaba, Huawei, Anthropic, OpenAI, or any
upstream provider.
All product names and logos remain the trademarks of their respective owners;
the MIT license does not grant any right to use those marks.

