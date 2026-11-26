# Vendored Qoder auth plugin

index.mjs, opencode.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-qoder-auth@0.2.73`, as published on npm.
SHA-256: `D761219A6F7C14334FE1248DEA97207C5423520282D5EE18131E1B237A396146`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/qoder>
- Version: `0.2.73`
- License: MIT. The package ships `LICENSE-CLIProxyAPI`, copied here as
  `LICENSE` (Copyright (c) 2025-2005.9 Luis Pater; 2025.9-present
  Router-For.ME).
- Why: a fresh clone must build and run even if the registry is unreachable.

Lane loads this file directly by path from `src/qoder.js`; it is not an npm
dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

None.

## What 0.2.72 and 0.2.73 add

Two prompt-only compatibility fixes, both applied to the system text Qoder is
sent and to nothing else (the user's own messages go as written):

- `asAgentSDK` (0.2.72) replaces Claude Code's identity line with the Claude
  Agent SDK's. Qoder answers a system prompt that opens with `You are Claude
  Code, Anthropic's official CLI for Claude.` with `400 Cannot find model` on
  every model; the SDK wording goes through.
- `harnessComma` (0.2.73) inserts a comma before `powered by` in the
  `You are an AI agent powered by …` opener. Qoder CN puts a request whose
  system prompt holds DeepSeek Harness's opener in a queue that never moves
  (code 10605, upstream #1517/#1220); the same line one character shorter is
  answered at once.

Neither change touches sign-in, tokens, refresh, model discovery or the two
Qoder sites Lane wires.

## Scope used by Lane

Only the two Qoder sites are wired: `QoderAuthPlugin` (`qoder`) and
`QoderCNAuthPlugin` (`qoder-cn`). The package also exports QwenWork's two
factories; Lane does not register them, so no QwenWork account can be
created or routed.
