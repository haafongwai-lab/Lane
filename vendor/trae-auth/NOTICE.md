# Vendored Trae auth plugin

index.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-trae-auth@0.2.38`, as published on npm.
SHA-256: `C1EF17D696462AB61B3D5B6330A85F103C49B31282AFA1A2EBFBA4D5FA232986`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/trae>
- Version: `0.2.38`
- License: MIT — see `LICENSE` (Copyright (c) 2026 magpie-community contributors)
- Why: a fresh clone must build and run even if the registry is unreachable.

Lane loads this file directly by path from `src/trae.js`; it is not an npm
dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

None.