# 上游插件问题草稿(待提交)

Lane 的 vendored 插件来自 <https://github.com/magpie-community/plugins>
(WorkBuddy、Trae、Qoder 三个在 npm 上发布;CodeArts 只在该仓库里,尚未发布)。
下面两个问题是在 Lane 侧审查时发现的,根因仍在上游;Lane 只能对 vendored
副本做有记录的本地修改，不能替代上游修复。每份草稿可直接作为 issue 正文提交;
提交前请按上游最新代码核对行号是否漂移。

> 状态更新（2026-12-01）：Trae 的 vendored 副本已在 Lane 内打上 `state` 绑定
> 和 CORS 收紧补丁，并在 `vendor/trae-auth/NOTICE.md` 记录了本地修改；上游
> issue 仍需提交。Qoder 的 verifier 仍在 vendored 副本的 URL query 中，Lane
> 侧仅保证自己的 egress 记录不再保留 query，真正修复仍在上游。

- [ ] Issue 1 — Trae 插件回环回调缺少 state 校验且 CORS 全开(trae-auth 0.2.33)
- [ ] Issue 2 — Qoder 设备码轮询把 PKCE verifier 放进 URL 查询串(qoder-auth 0.2.65)

---

## Issue 1 — Trae sign-in callback accepts tokens without a state check and answers with `Access-Control-Allow-Origin: *`

**Package:** `@magpie-community/opencode-trae-auth` 0.2.33 (`packages/trae`)
**Where:** the loopback callback server started during sign-in (`src/index.mjs`, the `createServer` block right before `server.listen(0, ...)`).

```js
const cors = { "Access-Control-Allow-Origin": "*", ... }
...
if (url.pathname !== "/authorize") return res.writeHead(404, cors).end()
const q = url.searchParams
if (over) return html(page(false, "This sign-in is over", ...))
if (!q.get("userJwt") && !q.get("refreshToken")) return html(...)
try {
  const s = await signedIn(q, device, site)
  finish({ ...toAuth(s, site), type: "success" })
```

**What happens:** any `GET http://127.0.0.1:<port>/authorize?userJwt=…` completes
the sign-in for whoever sends it. There is no `state`/`nonce` binding between
the sign-in start and the callback, and the server answers
`Access-Control-Allow-Origin: *`, so a response is readable from any web page.

**Impact:** login CSRF — a local process (or a web page that guesses the
ephemeral port during the sign-in window; the port is random but the window
lasts minutes) can complete the flow against tokens of *its* choosing, signing
the user into an attacker-controlled Trae account. The tokens then sit in the
user's own config, and the user's usage is billed to the attacker's account —
or worse, the attacker's account receives the user's prompts if the attacker
later reads the configured token. `host`/`authHost` in the query are safely
constrained to vendor domains (`traeHost`/`authHostOf`), so this is not SSRF —
the issue is the missing state check plus the open CORS read.

**Suggested fix:**

1. Generate a random `state` when the sign-in starts, carry it in the
   authorization URL, and require the callback to carry the same value before
   calling `signedIn()`.
2. Drop `Access-Control-Allow-Origin: *` (and the CORS preflight answer): the
   callback is reached by a top-level browser navigation, which needs no CORS
   at all. If the site's page genuinely calls it from script, restrict the
   ACAO to that site's origin.
3. Optionally bind the server to `127.0.0.1` explicitly (it already does) and
   keep the short timeout — the real gate is the `state` check.

---

## Issue 2 — Qoder device-token polling sends the PKCE verifier in the URL query string

**Package:** `@magpie-community/opencode-qoder-auth` 0.2.65 (`packages/qoder`)
**Where:** the `callback()` retry loop of the device sign-in (`src/index.mjs`, the `openapi(site, "/api/v1/deviceToken/poll", ...)` call).

```js
const r = await openapi(site, "/api/v1/deviceToken/poll", {
  query: { nonce, verifier, challenge_method: "S256" }
})
```

**What happens:** the PKCE `verifier` is the secret that makes the challenge
meaningful. Sending it as a URL query parameter puts it into access logs on
every hop that terminates TLS, any corporate proxy, and the vendor's own
request logs. PKCE's threat model assumes the verifier travels in the request
body (or the Authorization header), not the URL.

**Impact:** low likelihood, real consequence — a logged verifier plus a captured
`device/access token` response defeats the code-exchange protection entirely.
The single-use property of the poll response limits the window, but the
verifier itself stays valid for the whole code lifetime.

**Suggested fix:** move `nonce`, `verifier` and `challenge_method` into the
POST body of the poll request (or an Authorization header per the vendor's
API shape). If the vendor endpoint only accepts query parameters, that
constraint is worth raising with Qoder too — the client-side fix is to stop
reusing the URL, the server-side fix is to accept a body.
