# Third-party notices

Lane itself is licensed under the MIT License (see `LICENSE`). This file lists
the separate third-party components Lane vendors and the notices that travel
with them.

## @magpie-community/opencode-workbuddy-auth (vendored)

Lane uses a copy of `@magpie-community/opencode-workbuddy-auth` for WorkBuddy
sign-in, token refresh, model discovery and request handling.

- Version: `0.2.35`, unmodified. `index.mjs` SHA-256:
  `B22D02D8CB0738E0DA228FA4E4104158DA542524C68411515B6FAE4774506748`
- License: MIT — see `vendor/workbuddy-auth/LICENSE`
  (Copyright (c) 2026 magpie-community contributors)
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/workbuddy>
- Local copy: `vendor/workbuddy-auth/` (`index.mjs`, `README.md`, `LICENSE`, `NOTICE.md`)
- Original npm tarball and integrity record: `vendor/originals/`

The copy is imported directly by path from `src/workbuddy.js` and
`src/sanitize.js`; it is **not** an npm dependency, so a fresh clone builds
without reaching the registry. No modifications have been made yet —
`vendor/workbuddy-auth/NOTICE.md` records any future change. The MIT copyright
notice and permission notice are shipped inside the built application because
`vendor/**/*` is listed in `build.files`.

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

- Version: `0.2.38`. `index.mjs` SHA-256:
  `C1EF17D696462AB61B3D5B6330A85F103C49B31282AFA1A2EBFBA4D5FA232986`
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

- Version: `0.2.68`. `index.mjs` SHA-256:
  `73ED46496961CD9C9D11954105D5E492C4D9F646C22C1CA5C45EFF379E76B64E`
- License: MIT. The package ships `LICENSE-CLIProxyAPI`, kept at
  `vendor/qoder-auth/LICENSE` (Copyright (c) 2025-2005.9 Luis Pater;
  2025.9-present Router-For.ME)
- Upstream: <https://github.com/magpie-community/plugins/tree/main/packages/qoder>
- Local copy: `vendor/qoder-auth/` (`index.mjs`, `opencode.mjs`, `README.md`, `LICENSE`, `NOTICE.md`)
- Loaded directly by `src/qoder.js`; the MIT notice and permission text ship
  in the built application through the same `vendor/**/*` rule.

Only the package's two Qoder factories are registered. Its QwenWork and
QwenWork-enterprise sites are present in the file but never wired, so no
QwenWork account can be created or routed.

## Trademarks

Lane is an independent project and is not affiliated with, endorsed by, or
sponsored by Tencent, ByteDance, Alibaba, Anthropic, OpenAI, or any upstream
provider.
All product names and logos remain the trademarks of their respective owners;
the MIT license does not grant any right to use those marks.

