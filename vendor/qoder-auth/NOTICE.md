# Vendored Qoder auth plugin

index.mjs, opencode.mjs and README.md in this directory are a copy of
`@magpie-community/opencode-qoder-auth@0.2.74`, as published on npm.
SHA-256: `47CC7A21A32C8F4CF23E2363C5BD351FD0D1D40703049FA6B1D861BCAB167F7F`.

- Upstream source: <https://github.com/magpie-community/plugins/tree/main/packages/qoder>
- Version: `0.2.74`
- License: MIT. The package ships `LICENSE-CLIProxyAPI`, copied here as
  `LICENSE` (Copyright (c) 2025-2005.9 Luis Pater; 2025.9-present
  Router-For.ME).
- Why: a fresh clone must build and run even if the registry is unreachable.

Lane loads this file directly by path from `src/qoder.js`; it is not an npm
dependency. The directory's own `package.json` only identifies the copy.

## Local modifications

None.

## What 0.2.74 adds

One fix, on Qoder CN's request queue (upstream plugins#1560): a queued request
holds a lease in Qoder's queue under its `request_set_id` and model until Qoder
hears `POST /algo/api/v2/service/ask/finish`. The plugin never told it, so only
Qoder's TTL released the lease — an account sat in p2/p4 while its plan's
credits went unused.

- New endpoint: `/algo/api/v2/service/ask/finish?Encode=1`, POSTed with the
  same signed headers a chat uses, its body `{payload, encodeVersion: "1"}` and
  the payload naming the lease's `model_key`, `request_set_id`, the user's id
  and the milliseconds since the lease began. Best effort: 3 s at most, and a
  failure leaves the lease to Qoder's TTL.
- A lease is released when the request gives up waiting, when the session's
  next prompt starts a new task, and when a task is let go for `TASK_IDLE` or
  `TASK_MAX` (`endTask`/`release`/`leaseOf`).
- `queueReady` reads a status as Qoder's own client does: `isQueued === false`
  **and** `serviceAvailable !== false`. A status saying the queue let the
  request through but the service is unavailable is waited on rather than sent.

No host is added; the one new path rides `gateway.qoder.com.cn` /
`api3.qoder.sh`, both already allowed. Sign-in, tokens, refresh and model
discovery are untouched.

## Scope used by Lane

Only the two Qoder sites are wired: `QoderAuthPlugin` (`qoder`) and
`QoderCNAuthPlugin` (`qoder-cn`). The package also exports QwenWork's two
factories; Lane does not register them, so no QwenWork account can be created
or routed.
