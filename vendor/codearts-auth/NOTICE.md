# Vendored CodeArts auth plugin

index.mjs, client-profile.mjs, opencode.mjs, opencode2.mjs and README.md in this
directory are a copy of `@magpie-community/opencode-codearts-auth@0.3.35`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/codearts>
- Upstream commit: `c5cc1f07b0be65434d049de601428c7d235bdff6`
  (`codearts 0.3.35: sign the CLI identity headers, with a ses_/msg_ id per
  conversation turn (#2111)`, 2026-12-08)
- Version: `0.3.35`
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
| `LICENSE` | 1099 | `b6106cd7507454765bcd528da9198390ec5b5204bdcf508fc4218d4c362e20a9` |
| `README.md` | 40099 | `01b18f58de88ff5020dd7ab663339f2d3844e84adc4d10e891a70e555bc2f60d` |
| `client-profile.mjs` | 12283 | `e92b0ae6d78993d0addfe147a0c7b7a809d8574a2614440e3d2cc84a53d5b784` |
| `index.mjs` | 268358 | `785b7118df375bbaf6a97b7b705244b2fe90b4ebb7589ea17d7d60226cc8e73e` |
| `opencode.mjs` | 321 | `e44994599c1f6fdbc0e2898fb017195acc6630db0d4d2023ab15e8227b95563c` |
| `opencode2.mjs` | 26221 | `e2cd50b76efa234e5176523ad191d222ad92ef98acbf7f7add7261f5d4794459` |

Re-download and compare with:

```sh
curl -sL https://codeload.github.com/magpie-community/plugins/tar.gz/c5cc1f07b0be65434d049de601428c7d235bdff6 -o codearts.tgz
```

`index.mjs` imports `client-profile.mjs` (0.3.35), so both are shipped: a copy
without it fails to load. Lane loads `index.mjs` directly by path from
`src/codearts.js`; it is not an npm dependency. The directory's own
`package.json` only identifies the copy.

## Local modifications

None.

## What 0.3.23 — 0.3.35 add

Twelve releases. None touches the factory Lane registers; the ones that matter
to a Lane upgrade are the last five.

- **0.3.23 — a chat over 10 MB is said as the size** (`INFERHUB_BODY_LIMIT`,
  `isOverInferHubLimit`): past APIG, InferHub answers
  `InferHub.001001005.400` "The request param is invalid" on a chat of about
  10 MB or more, the same code a bad parameter gets. That code on a body this
  large is a 413 now, never a retry, a renewal or a fault of the account.
- **0.3.24 — a GLM tool call's arguments stream** (`GLM_MODEL`, `tool_stream`,
  plugins#1538): GLM held a call's arguments until the whole call was written,
  and the gateway's 60 s idle timeout cut the reply off. The plugin asks for
  `tool_stream`, and a model that refuses it gets the request without it.
- **0.3.25 — the five models CodeArts' kernel calls multimodal take images**
  (`MULTIMODAL`, `isMultimodal`, plugins#1479): `deepseek-v4.1-flash-1017`,
  `glm-5.3-flash`, `deepseek-v4.1-flash`, `kimi-k3.1-pro` and `kimi-k3` are
  declared `attachment: true` and `input.image: true`; every other model stays
  text-only, and both are said rather than left out.
- **0.3.26 — a refused catalog read no longer signs an account out**
  (plugins#1246).
- **0.3.28 / 0.3.29 — OfficeAce** (plugins#1682): an account with no package
  says to open 个人体验版 instead of answering a 403, and a window's name no
  longer carries the credit left. Lane does not register OfficeAce.
- **0.3.30 — CodeArts' content refusal goes to the group's next member**
  (`CONTENT_REFUSED`, `InferHub.ModelArts.81011`, plugins#1868): a refusal
  that is about what the request asks is answered as a 400 `content_filter`
  with the sign-in kept.
- **0.3.31 — sign in from the CodeArts Desktop on this machine**
  (`DESKTOP_SOURCE`, `desktopStateDir`, `readDesktopCredential`,
  `decryptDesktopBlob`, plugins#1863): the Electron app's safeStorage session
  is read (never written) and renewed by reading the files again, so the
  Desktop's refresh token is never spent. **It needs `bun:ffi` for DPAPI**,
  which Lane is not: under Electron the method is offered only when the Desktop
  store is there and then fails with a clear reason, so Lane's own sign-in
  methods are unaffected.
- **0.3.32 — chats go out with CodeArts Agent's own user-agent**
  (`CHAT_USER_AGENT`, plugins#1900): Huawei's WAF answers `magpie/<version>`
  and `opencode/…` with 403 `TM.00000001`, so a chat now carries
  `ai-sdk/provider-utils/4.0.21 runtime/bun/1.4.4`, and a 403 with that code is
  answered as a 503 with the sign-in kept.
- **0.3.33 — a refresh token spent by another process is not a sign-out**
  (`SETTLE_MS`, `saveRecord`, `unsavedRecords`, plugins#1909): a renewal is
  saved three times before it is given up on, and a token STS turned away is
  waited on (250/500/750 ms) for another process's save.
- **0.3.34 — a renewal in a request is made under magpie's renewal lock**
  (`inLock`, `renewedElsewhere`, plugins#332, plugins#2156): a record another
  host renewed and saved meanwhile is taken, not spent again.
- **0.3.35 — the CLI identity headers** (`client-profile.mjs`, plugins#2111):
  a chat is signed with `x-ot-client-type: CLI`, `x-ot-client-version:
  26.11.21`, `x-ot-function: agent-tui` and an OpenCode-style `ses_`/`msg_` id
  per conversation turn, and the `ide-name` / `ide-version` / `plugin-name` /
  `plugin-version` headers are dropped for those requests.
- **OpenCode 2's model list keeps the account's last read when a read fails**
  (plugins#1642, an `all:` commit that touched this package too).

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
