# Vendored WorkBuddy auth plugin

`index.mjs` and `README.md` in this directory come from
`@magpie-community/opencode-workbuddy-auth@0.2.47`, as published on npm. Only
`index.mjs` is changed by Lane; the change is recorded under "Local
modifications" below. The published `index.mjs` SHA-256 was
`C54170EBE008C128B272496A50A987E17851BAFF86EE755A5A322FA37A5821A1` (see
`../originals/` for the archived tarball and its npm integrity). The copy Lane
ships — the same file plus the local patch recorded below — has SHA-256
`DCFD684F73045988DAE11AE40BFF52702404C39A7CADE3E9D322C90BEF2D752E`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/workbuddy>
- Version: `0.2.47`
- License: MIT — see `LICENSE` (Copyright (c) 2026 magpie-community contributors)
- Why: a fresh clone must build and run even if the package is unpublished,
  moved behind a closed license, or the registry is unreachable.

Lane loads this file **directly by path** from `src/workbuddy.js` and
`src/sanitize.js`; it is not installed as an npm dependency. The directory's
own `package.json` only identifies the copy and is not used for resolution.

The published package also ships `opencode.mjs` and `opencode2.mjs`; Lane
vendors only `index.mjs`, the entry it imports, exactly as with 0.2.27.

## Local modifications

- 2026-11-27 — carried the product config's `modelTiers` badge onto each live
  model as `tier` — WorkBuddy marks Pro-only and subscription-priority models
  there, and the published `modelOf` drops the field, so Lane's model list
  could not tell those models apart. Re-applied on 0.2.47; the anchors
  (`modelOf`'s tail and `liveModels`' `add`) are unchanged from 0.2.42.

`test/vendor-plugin.test.js` enforces that a modified copy lists its changes
here as bullets and no longer says `None.`.

## What 0.2.43 — 0.2.47 add

Five releases, none of which touches the two functions Lane patches.

- **0.2.43 — speech and transcription** (`SPEAKER`/`LISTENER`/`speechRoute`):
  each site also lists two models that don't chat, `workbuddy-tts` (served at
  `POST /agenttool/v1/tts`, answered as SSE base64 PCM) and
  `workbuddy-transcribe` (`POST /agenttool/v1/asr`, multipart). Both ride the
  account's own endpoint host. With "Free models only" on, neither is listed.
- **0.2.44 — the Messages route and the reasoning signature.** A model asked on
  Messages that WorkBuddy serves on chat only answers a 400
  `invalid_request_error` saying to send it as a chat request. A streamed
  chunk's `delta.extra_fields` (WorkBuddy's `reasoning_detail` signature and
  `_meta`) is kept and sent back on the assistant message it came with, keyed
  by tool-call ids or text within one conversation, account and model; kept in
  memory (2048 turns, 64 MB), never across accounts.
- **0.2.45 — 0.2.46** carry fixes the README does not name individually.
- **0.2.47 — a fuller error envelope** (`requestIdOf`): a refused call keeps
  the `extError` message, `param`, provider code (cut at 300 characters), and
  the `code`/`requestId` of the envelope; the refused `Request`/`Response`
  never go.

The host set is unchanged (3). The path set gains two — `/agenttool/v1/tts`
and `/agenttool/v1/asr` — on hosts already allowed; `src/plugin-source.js`
counts `/agenttool/` as an API surface, so the paths audit records both.