# Vendored Qoder auth plugin

index.mjs, opencode.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-qoder-auth@0.2.68`, as published on npm.
SHA-256: `73ED46496961CD9C9D11954105D5E492C4D9F646C22C1CA5C45EFF379E76B64E`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/qoder>
- Version: `0.2.68`
- License: MIT. The package ships `LICENSE-CLIProxyAPI`, copied here as
  `LICENSE` (Copyright (c) 2025-2005.9 Luis Pater; 2025.9-present
  Router-For.ME).
- Why: a fresh clone must build and run even if the registry is unreachable.

Lane loads this file directly by path from `src/qoder.js`; it is not an npm
dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

None.

## Scope used by Lane

Only the two Qoder sites are wired: `QoderAuthPlugin` (`qoder`) and
`QoderCNAuthPlugin` (`qoder-cn`). The package also exports QwenWork's two
factories; Lane does not register them, so no QwenWork account can be
created or routed.
