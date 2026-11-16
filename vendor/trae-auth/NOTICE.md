# Vendored Trae auth plugin

index.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-trae-auth@0.2.40`, as published on npm.
SHA-256: `C27711F28B736B942E83406D806F933B9FCD3F91A9487FC97C7010783C26EFF3`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/trae>
- Version: `0.2.40`
- License: MIT — see `LICENSE` (Copyright (c) 2026 magpie-community contributors)
- Why: a fresh clone must build and run even if the registry is unreachable.

Lane loads this file directly by path from `src/trae.js`; it is not an npm
dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

None.