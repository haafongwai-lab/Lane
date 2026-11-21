# Vendored CodeArts auth plugin

index.mjs, opencode.mjs, opencode2.mjs and README.md in this directory are a
copy of `@magpie-community/opencode-codearts-auth@0.3.22`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/codearts>
- Upstream commit: `4e0cdabbbae17eaab9d62b2995f90033362b92b9`
  (`codearts 0.3.22: OfficeAce's first rates read is tried again, and its
  fallback lists only callable ids (#1197)`, 2026-11-16)
- Version: `0.3.22`
- License: MIT — see `LICENSE` (Copyright (c) 2026 yuweihao17;
  Copyright (c) 2026 Sakura-Natsu). This package's license is the upstream
  authors' own MIT text, not the magpie-community one the other three carry:
  the README credits yuweihao17 as the original author of the CodeArts channel.
- Why: a fresh clone must build and run even if the registry is unreachable.

## Where the copy came from

The package is **not published on npm**: `@magpie-community/opencode-codearts-auth`
answers 404 on both `registry.npmjs.org` and `registry.npmmirror.com`, so there
is no tarball and no npm `integrity` to pin. The copy was taken from the
package directory of the upstream repository at the commit above, through the
repository's own `codeload` tarball, and each file is recorded here by its
SHA-256 so the bytes Lane ships can be checked against the commit:

| File | Bytes | SHA-256 |
|---|---|---|
| `index.mjs` | 236318 | `2694a27fd3c78635d57806786d539610782bc4e63b7d32d1ee62608b2b44042d` |
| `opencode.mjs` | 321 | `e44994599c1f6fdbc0e2898fb017195acc6630db0d4d2023ab15e8227b95563c` |
| `opencode2.mjs` | 25482 | `062365696c3d64a6526f6514093a315ecb4d14be738ab779ffaf2394c4ead900` |
| `README.md` | 32963 | `8ffd6bc61f1dcb96ba742dd6a6ae76cf1c6bd77776df9de94d0382e5fc27bdd3` |
| `LICENSE` | 1099 | `b6106cd7507454765bcd528da9198390ec5b5204bdcf508fc4218d4c362e20a9` |

Re-download and compare with:

```sh
curl -sL https://codeload.github.com/magpie-community/plugins/tar.gz/4e0cdabbbae17eaab9d62b2995f90033362b92b9 -o codearts.tgz
```

Lane loads `index.mjs` directly by path from `src/codearts.js`; it is not an
npm dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

None.

## Scope used by Lane

Only the CodeArts provider is wired: `CodeArtsAuthPlugin` (`codearts`). The
package also exports `OfficeAceAuthPlugin` (华为云 AgentArts / MaaS); Lane does
not register it, so no OfficeAce account can be created or routed. The two
cards sign in separately upstream because a Huawei Cloud STS refresh token is
spent once, and Lane keeps one store per provider for the same reason.

`index.mjs` names OfficeAce's hosts (`agentarts.cn-southwest-2.myhuaweicloud.com`,
`officeace.cn-southwest-2.huaweicloud-agentarts.com`, `api.modelarts-maas.com`)
and its endpoints (`/v1/subscription`, `/v1/model-token-rates`,
`/v1/subscription/bonus/claim`, `/v1/claw/client-permission-validate`,
`/v2/models`). They stay listed in `src/egress-hosts.js` and
`src/egress-paths.js` so the audit tells the truth about what the file
contains, exactly as QwenWork's hosts are listed for the Qoder bundle.
