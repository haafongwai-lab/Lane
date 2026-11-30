# Vendored Qoder auth plugin

index.mjs, opencode.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-qoder-auth@0.2.84`, as published on npm.
SHA-256: `83AF82AB1EA6CC3551F44E94C6D35845720903B7D82B7BF6729183173968DFD9`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/qoder>
- Version: `0.2.84`
- License: MIT. The package ships `LICENSE-CLIProxyAPI`, copied here as
  `LICENSE` (Copyright (c) 2025-2005.9 Luis Pater; 2025.9-present
  Router-For.ME).
- Why: a fresh clone must build and run even if the registry is unreachable.

Lane loads this file directly by path from `src/qoder.js`; it is not an npm
dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

None.

## What 0.2.82 — 0.2.84 add

Three releases, all about how a refusal is reported. None touches sign-in,
refresh, token exchange or seat handling.

- **0.2.82 — a content refusal is told apart from an ordinary error**
  (`SENSITIVE`): Qoder's content safety check refuses a conversation with code
  406, or an HTTP 406 whose body names no other code of Qoder's ("Session
  blocked, Please clear context try again"). Qwen Code, Qoder's own CLI on the
  same backend, reads exactly that as content filtered
  (QwenLM/qwen-code#16915). It now goes to magpie as its content_filter
  convention — a 400 whose error `type` is `content_filter`, Qoder's 406 kept
  as `code` — so magpie's routing decides whether another candidate is asked,
  and rests no account. As a plain 400 or 406 the whole group ended there.
- **0.2.83 — 0.2.84** keep the refusal's wire fields through the two places
  that rebuild an error: the queued answer (the queue already sent HTTP 200,
  so the refusal arrives in the body) and the already-started-stream path.
  `errorResponse` gained `type`/`code` arguments for the same reason.

The plugin still asks Qoder once per request and the sign-in is untouched: the
change is what it says about a refusal, not what it sends. The host set is
unchanged (10) and the path set unchanged (15); no baseline entry moves.

## What 0.2.75 — 0.2.81 add

Seven releases: a new site, a protocol-version move and two prompt fixes.

- **Qoder Teams** (arrives in this range; the README names no release for it):
  a third Qoder site, `qoder-team`, and with it `QoderTeamAuthPlugin`. Teams
  seats sign in on `qoder.com.cn` — the domain an organization is managed on
  and where its invitation and SSO links point; it serves the same app as
  `qoder.cn` (same hosts, same device-flow client id), so the only difference
  is the sign-in page. The organization a user info names
  (`organization_id` / `organization_name`, or a nested `organization`) is kept
  on the credential as `orgId` / `orgName` and is part of the account's label,
  so the same person's personal `qoder-cn` account stays a row of its own.
- **0.2.75 — the client build the requests imitate** moves to `1.1.96-hotfix.8`
  (Qoder's app 0.5.20), from `1.1.69`; `COSY_VERSION` follows, and it is what
  the request envelope and the `Cosy-Version` header carry.
- **0.2.79 — another agent's name before a comma** (ZCode's `You are ZCode, an
  interactive agent`, Codex's `You are Codex, based on GPT-5.`) goes as two
  sentences, because Qoder CN parks a request with the name and comma as
  written in the same queue (#1667).
- **0.2.81 — Kimi Code's identity line** (`You are Kimi Code, an interactive
  general AI agent running on a user's computer.`) is rewritten to
  `You are a coding agent, …`, which Qoder CN otherwise parks in the
  10605 / p2 / `RESOURCE_LIMIT` queue. The rest of the prompt goes as written.

No path is added or removed. One host is added to the source —
`qoder.com.cn`, the Teams sign-in page — and it is inside the `qoder.com.cn`
family `src/egress-hosts.js` already allows; it is now also recorded in
`docs/egress-baseline.txt` and listed in `src/egress-hosts.js`.

## Scope used by Lane

Only the two Qoder sites are wired: `QoderAuthPlugin` (`qoder`) and
`QoderCNAuthPlugin` (`qoder-cn`). The package also exports `QoderTeamAuthPlugin`
and QwenWork's two factories; Lane does not register them, so no Qoder Teams or
QwenWork account can be created or routed.