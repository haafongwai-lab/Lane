# Vendored WorkBuddy auth plugin

`index.mjs` and `README.md` in this directory come from
`@magpie-community/opencode-workbuddy-auth@0.2.38`, as published on npm. Only
`index.mjs` is changed by Lane; the change is recorded under "Local
modifications" below. The published `index.mjs` SHA-256 was
`4954894FFE71269E064D5634ADF505B60BBFA14AF51700E5D116BA5A6C28FC5B`. The
original tarball and its npm integrity are kept in `../originals/`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/workbuddy>
- Version: `0.2.38`
- License: MIT — see `LICENSE` (Copyright (c) 2026 magpie-community contributors)
- Why: a fresh clone must build and run even if the package is unpublished,
  moved behind a closed license, or the registry is unreachable.

Lane loads this file **directly by path** from `src/workbuddy.js` and
`src/sanitize.js`; it is not installed as an npm dependency. The directory's
own `package.json` only identifies the copy and is not used for resolution.

The published package also ships `opencode.mjs` and `opencode2.mjs`; Lane
vendors only `index.mjs`, the entry it imports, exactly as with 0.2.27.

## Local modifications

- 2026-11-26 — carried the product config's `modelTiers` badge onto each live
  model as `tier` — WorkBuddy marks Pro-only and subscription-priority models
  there, and the published `modelOf` dropped the field, so Lane's model list
  could not tell those models apart.

`test/vendor-plugin.test.js` enforces that a modified copy lists its changes
here as bullets and no longer says `None.`.

## What 0.2.38 adds

One fix over 0.2.37: WorkBuddy attaches an empty `tool_calls: []` to every
reasoning delta, and an OpenAI-compatible client reads a present `tool_calls`
field as the end of the active reasoning block — so a streamed answer's
thinking ended early and the empty array was passed downstream. The stream
adapter now deletes only that empty array from the deltas it forwards; a delta
that carries real calls, and every event that carries none, is passed byte for
byte. The 0.2.37 call-only turn fix (`CALL_TEXT`) is unchanged.
