# Vendored WorkBuddy auth plugin

`index.mjs` and `README.md` in this directory are an **unmodified** copy of
`@magpie-community/opencode-workbuddy-auth@0.2.37`, as published on npm. The
copy is byte-identical to the published package (SHA-256
`3B44D8BAD00B855C6001BC6EC37D69340F62C3A323DE7A2037A59607C1C0471E`). The
original tarball and its npm integrity are kept in `../originals/`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/workbuddy>
- Version: `0.2.37`
- License: MIT — see `LICENSE` (Copyright (c) 2026 magpie-community contributors)
- Why: a fresh clone must build and run even if the package is unpublished,
  moved behind a closed license, or the registry is unreachable.

Lane loads this file **directly by path** from `src/workbuddy.js` and
`src/sanitize.js`; it is not installed as an npm dependency. The directory's
own `package.json` only identifies the copy and is not used for resolution.

The published package also ships `opencode.mjs` and `opencode2.mjs`; Lane
vendors only `index.mjs`, the entry it imports, exactly as with 0.2.27.

## Local modifications

None.

`index.mjs` is currently byte-identical to the published tarball;
`test/vendor-plugin.test.js` enforces this. When you edit it, replace the
`None.` line with one bullet per change, for example:

- 2026-11-07 — widened the accepted User-Agent — WorkBuddy started refusing 5.9.3

The test then requires at least one bullet here and no `None.` line, so a
modified copy can never be committed without saying what was done and why.

## What 0.2.37 adds

One fix over 0.2.36, and it is the reason this copy moved: a `kimi-k3.1-pro`
(and `-highspeed`) assistant turn that carries tool calls and no text — which
is how an OpenAI-compatible client records a call-only turn, `"content":
null` — is refused by WorkBuddy with `400 Invalid request parameters`. From
the agent's second request on, once the model had called a tool, every turn
failed. The plugin now sends one space (`CALL_TEXT`) as that turn's content
for those two models only; a turn with text, and every other model, go
unchanged.
