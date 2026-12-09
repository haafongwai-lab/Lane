# Lane

Lane is a small, Windows-local desktop gateway for multiple upstreams and four agents:

- Upstreams: WorkBuddy — the domestic build (copilot.tencent.com) and the
  international build (www.workbuddy.ai), signed in side by side; Trae CN
  (trae.cn) and Trae Global (trae.ai) as a second upstream via the community
  Trae auth plugin; Qoder (qoder.com) and Qoder CN (qoder.cn) as a third
  upstream via the community Qoder auth plugin; Huawei Cloud CodeArts (码道) as
  a fourth, with its mainland and international stations, via the community
  CodeArts auth plugin; Kiro (Free, Pro, Pro+, Power) as a fifth, with Kiro's
  own page, AWS Builder ID or IAM Identity Center sign-in, via the community
  Kiro auth plugin; Antigravity through the local `agy` CLI as a sixth, with
  agy keeping the Google sign-in and making every model request itself; and
  SenseTime Raccoon (商汤小浣熊, xiaohuanxiong.com) as a seventh, via the
  community Raccoon auth plugin
- Agents: Claude Desktop, Codex, ZCode and VS Code Chat (local)

It is intentionally independent from magpie. It does not read magpie's data
directory, use its port, or control its processes.

Trae support is experimental, following the upstream community plugin's own
status: Trae CN has not been exercised against a real account here, and Trae
Global has been tried only with a single SG Free account. Paid-plan and
enterprise behavior follows the plugin's protocol shapes, not a live account.

Qoder support covers the two Qoder sites (qoder.com and qoder.cn) through the
same community plugin family. Qoder CN's enterprise VPC and dedicated-domain
sign-in methods are present in the plugin but not exposed by Lane yet, and
QwenWork is not wired at all.

CodeArts support covers Huawei Cloud's mainland station and its international
one (ap-southeast-1). The plugin's other provider, OfficeAce (华为云 AgentArts),
is not wired: its models, credits and check-in are out of scope, exactly as
QwenWork is for the Qoder bundle. The package is also not published on npm, so
the plugin updater reports it as 源码内置 and never claims a version check it
cannot make.

Kiro support covers one upstream with one AWS region per account. Sign-in goes
through Kiro's own page (Google, GitHub), AWS Builder ID, IAM Identity Center,
the Kiro CLI's or IDE's sign-in already on this machine, or a `ksk_…` API key;
each way and email is a separate account. Kiro's plugin answers Anthropic
Messages only, so Lane converts in `src/translate/kiro.js` rather than teaching
the relay a second wire format. Kiro reports credits rather than token counts,
and it has no daily check-in.

Antigravity support goes through the **local `agy` CLI**, not Google's API:
the plugin runs `agy acp` on this machine, so the subscription's sign-in and
requests belong to agy itself. Lane never stores an Antigravity access or
refresh token — it keeps only the account key and the Google email agy reports.
Sign-in opens agy's Google page and takes the code it shows; "add another
Google account" gives each account its own agy home. A machine without the
CLI has Google's own build installed into the plugin's folder on the first
sign-in (the plugin's host hook, the same one Magpie calls), so there is no
separate installer to run. On Windows Lane also supplies its own small
`nc.exe` bridge shim (`vendor/lane-nc/`): the plugin normally builds one with
Bun, which Magpie ships and Lane does not, and agy cannot run the plugin's
`nc.cmd` fallback. This is the safe replacement for the retired
`opencode-antigravity-auth` plugin, which called Code Assist as Antigravity's
own client and got accounts suspended.

## What is implemented

- Local HTTP gateway on `127.0.0.1:3426`
- `GET /healthz`
- OpenAI `GET /v1/models` and `POST /v1/chat/completions`
- Anthropic `POST /v1/messages` with streaming and tool-call translation
- OpenAI Responses `POST /v1/responses` with streaming and tool-call translation
- Streamed tool calls for both Claude `tool_use` and Codex `function_call`
- Non-stream clients also work: Lane gathers WorkBuddy's required SSE reply
- Stable Claude-facing aliases for WorkBuddy model ids
- WorkBuddy sign-in, token persistence, refresh, model discovery and request
  handling through the community plugin
- Trae CN / Trae Global sign-in, model discovery, token refresh and chat
  through the vendored Trae community plugin
- Qoder / Qoder CN sign-in, model discovery, token refresh, chat and the
  daily check-in through the vendored Qoder community plugin
- CodeArts (mainland and international) sign-in, model discovery, credential
  refresh, chat and the daily 每日领取 through the vendored CodeArts community
  plugin
- Kiro sign-in (Kiro's page, AWS Builder ID, IAM Identity Center, the CLI/IDE's
  cached sign-in, a `ksk_…` key), model discovery, credit usage and chat
  through the vendored Kiro community plugin
- Antigravity through the local `agy` CLI: agy's own Google sign-in (and extra
  accounts in their own homes), model discovery, quota windows and Anthropic
  Messages chat through the vendored agy-cli community plugin
- SenseTime Raccoon (商汤小浣熊) sign-in — the browser flow or the local
  Raccoon client's own session — model discovery, credit usage, the daily
  grant and chat through the vendored Raccoon community plugin
- Reversible Claude Desktop, Codex, ZCode and VS Code Chat wiring

The desktop app keeps the scope intentionally small. It does not implement a
plugin marketplace, WSL, cloud sync, project sessions, or a general app
auto-updater. The **插件** page does provide an explicit, diff-reviewed
updater for the vendored upstream plugins; its automatic mode is opt-in and
described under Upstream plugins.

## ZCode

ZCode keeps its providers in `~/.zcode/v2/provider_config.json`. Lane adds one
custom rule named `lane` there — speaking Anthropic Messages at the gateway,
with the account's model list — and puts it first in `providerOrder`. A rule
without a template is complete on its own in ZCode's schema, so nothing else
in the file changes: the user's API keys, other providers and settings are
written back as they were. Disconnect removes the rule and its order entry.
The rule alone is not enough to make a model usable: ZCode's own defaults for
a model it has no rule for are a 32000-token reply cap and thinking as a plain
on/off switch. Lane therefore also writes `modelConfigRules.providerModelRules`,
one entry per model, carrying the context window, whether it takes an image,
the reply limit (capped at 128000, since some vendors report their context
window in that slot) and the model's reasoning levels.

ZCode before 3.14 reads `v2/config.json` instead, and reads
`provider_config.json` only once to import from it. Lane writes both files, so
an older client sees the same models; each file's own providers and MCP
servers are preserved and only `provider.lane` is touched.

No restart is needed: ZCode 3.14 to 4.0.0 re-reads `provider_config.json`
every second while it runs and its model picker follows. A client older than
3.14 picks the change up on its next start.

Lane keeps the choices the user makes in ZCode across a reconnect — a renamed
provider, one switched off, extra provider settings, a hand-edited reply limit
or default reasoning level. A provider pointed at a Lane on another machine (a
NAS) keeps its address and key; only one on this machine's loopback follows the
gateway when its port changes. If the user moved ZCode's data storage path in
ZCode's settings, Lane writes the provider there, while skills and the CLI
config stay under the home folder as ZCode keeps them.

## VS Code

VS Code's own Chat panel — the built-in Copilot Chat, with no GitHub sign-in
or Copilot plan needed — accepts other providers through its Custom Endpoint
catalog. Lane writes one group named `lane` into `chatLanguageModels.json`
beside VS Code's `settings.json` (the default profile's User folder), and sets
`chat.defaultModel` to its first model. Each model points at the gateway's
`/v1/chat/completions` with tool calling enabled, and carries Lane's local
token in its `requestHeaders.Authorization`. The user's other model groups,
editor settings and previous default model are preserved. Disconnect removes
only Lane's group and restores the previous default. Reload the VS Code window
after connecting. `VSCODE_USER_DIR` points the adapter at a portable or
non-default User folder.

## Accounts

Both WorkBuddy builds are supported. An account belongs to the build it was
signed in through: `lane login --site workbuddy-ai` joins the international
one, plain `lane login` the domestic one. The two have separate endpoints and
separate model catalogues, and an account always talks to its own build —
switching the route to an international account moves requests with it.
Accounts written before this existed count as domestic.

WorkBuddy accepts several accounts at once. Each one that signs in is kept in
`%LOCALAPPDATA%\lane\accounts.json` with its own tokens, and one of them is
the route:

- **Switch** makes another account carry requests. The previous one stays
  signed in and idle.
- **Switch off** keeps the sign-in but takes the account out of the route and
  out of the daily check-in. Switching off the active account hands the route
  to the next account that is on.
- **Remove** deletes the tokens Lane stored for that account.

The account's uid names it, so signing the same account in again refreshes its
entry instead of adding a second one. A team account is a separate entry from
the same person's personal account, because it carries a different enterprise.

The single account Lane used before is imported once, and
`workbuddy-auth.json` keeps mirroring whichever account is active.

## Daily check-in

Each account has a daily check-in that grants credits. Lane asks the plugin's
own `auth.checkin` hook (China build only), which makes the same two calls
WorkBuddy's own client makes:

```
POST /v2/billing/meter/checkin-activity-status   today's check-in
POST /v2/billing/meter/daily-checkin             claim it
```

By default the check-in runs at 09:00 local time for every account that is
switched on, and only from the process that owns the gateway. An account
already checked in today is skipped without a request; a failure is retried
thirty minutes later. The time and the on/off switch live in the desktop app's
**账号** view, and in `%LOCALAPPDATA%\lane\checkin.json`.

## Desktop app

Run the desktop control panel from source:

```powershell
npm run desktop
```

It shows the live route from Codex or Claude Desktop through Lane to
WorkBuddy, starts and stops the local gateway, manages WorkBuddy sign-in,
connects/disconnects both agents, lists models, and keeps recent request
timing and token usage locally. Closing the window keeps Lane in the system
tray; choose **Exit** in the tray to stop the gateway.

The **用量信息** view breaks usage down for today, the last 7 days or the
last 15 days: a daily chart of credits and tokens, the account's own cycle
credits beside it, a per-model breakdown, and the most recent requests. The
gateway's own accounting bills a request with what WorkBuddy itself charged
(`credit`, when the upstream reports one) and otherwise estimates from a
calibrated price; the catalogue's `rate` is a relative multiplier, not a
price. It is kept separate from WorkBuddy's whole-account meter, which
cannot be split per request.

When a conversation's cache prefix stops growing while its prompt keeps
getting longer, the request rows are marked **⚠停滞** and the sidebar's
**积分花费** item carries a red count. A new stall also slides a small red
**停滞报警** card into the bottom-right corner of the screen, even while
Lane sits in the tray; clicking it opens the usage view. The alarm is
announced once per conversation and clears once that conversation's newest
request grows the cached prefix again — or once it has sat quiet for 30
minutes, so a chat you simply walked away from stops counting. The row
marker itself is history and stays for as long as the request is in the
journal. Cache breakpoints belong to the client and the upstream, so Lane
reports the pattern rather than rewriting the hit rate.

The flag is a diagnosis, not the cure. Two things Lane itself did have caused
it, and both are fixed: a placeholder id used to be minted at random, so an
evicted or restarted value changed the bytes under the prefix; and a
placeholder standing where a config line puts a credential
(`TOKEN: {{secret:password:…}}`) was read as a credential whose value was the
marker itself, so that id changed on every request. Placeholder ids are
derived from the value under a per-install salt, and no rule may rewrite a
marker, so a conversation's resent history is byte-identical turn after turn.
A stall that survives both is the client's or the upstream's to explain.

The **脱敏** view is the live view of request redaction. Every replacement and
restore is listed with its upstream source, request path, rule and a masked
preview. **显示原文** asks the process that owns the vault for one value; that
answer is returned in-process and never travels over the control socket. The
rule switches, the allowlist and custom terms live on this page too. The feed
is a bounded in-memory ring (200 rows) and is never written to disk. A second
Lane window attached to another gateway sees the owner's masked snapshot but
cannot reveal values it does not hold.

Build the Windows installer and portable executable:

```powershell
npm run build
```

The outputs are named after the version in package.json:

- `dist\Lane Setup <version>.exe` - per-user installer
- `dist\Lane <version>.exe` - portable executable

Before building a release, run the gate. It parses every file, loads the
gateway's own modules, compares package.json against the lockfile and looks
for conflict markers and stray debug output; `npm test` covers behaviour.

```powershell
npm run verify
```

## Commands

```powershell
npm install
npm run verify   # check + test
npm test
npm run check
npm run serve
npm run doctor
```

### Accounts and check-in

```powershell
node src/cli.js accounts            # every account, which one is active
node src/cli.js login               # add an account
node src/cli.js use <account>       # switch the route
node src/cli.js disable <account>   # keep the sign-in, leave the route
node src/cli.js enable <account>
node src/cli.js forget <account>    # remove the stored tokens
node src/cli.js checkin             # claim today, for every enabled account
node src/cli.js checkin off         # stop the daily check-in
node src/cli.js checkin at 08:30    # move it
```

`<account>` is the full id, the account label, or a unique prefix of either.

### First run

```powershell
npm install
npm run doctor
npm run serve
```

In a second terminal:

```powershell
node src/cli.js login
```

Open the printed WorkBuddy URL and finish sign-in in the browser. Lane keeps
the result in its own `%LOCALAPPDATA%\lane\workbuddy-auth.json`.

Then wire an agent:

```powershell
node src/cli.js connect claude-desktop
node src/cli.js connect codex
node src/cli.js connect zcode
```

Restart the agent after connecting. To undo only Lane's changes:

```powershell
node src/cli.js disconnect claude-desktop
node src/cli.js disconnect codex
node src/cli.js disconnect zcode
```

Disconnect restores the values Lane stored before its first write. It does
not remove unrelated settings.

To start Lane automatically when this Windows user signs in:

```powershell
node src/cli.js autostart install
node src/cli.js autostart uninstall
```

This creates a per-user shortcut named `Lane Gateway` in the current user's
Startup folder. It does not install a Windows service, register a Scheduled
Task, or require administrator access. Logs go to
`%LOCALAPPDATA%\lane\lane.log` and `%LOCALAPPDATA%\lane\lane-error.log`.

`connect` and `disconnect` commands write only the keys Lane owns. A copy of
the previous values is kept under Lane's own data directory.

## Data

Runtime data is kept under `%LOCALAPPDATA%\lane` by default. An explicit
`LANE_DATA_DIR` overrides it. The path is deliberately separate from
magpie's.

The request journal is `activity.jsonl`, one JSON object per line. A request
appears several times over its life — on start, on each progress note, on
its usage report and on finish — and the last line for an id is its state,
so loading keeps the last one seen. A write therefore appends the row as it
stands rather than rewriting the file: the cost of recording a request is
one row, whatever the history holds, and a crash that tears the final line
costs that one row instead of the whole journal. Every `MAX_ROWS` appends
(and on any removal) the log is compacted to one line per row. An
`activity.json` from an earlier version is converted on first start and then
removed.

## Layout

```
src/
  server.js       HTTP surface: local-host checks, routes, control API
  relay.js        upstream -> client: the three protocols' relay paths
  control-center.js  the window's API (accounts, wiring, usage, extensions)
  workbuddy.js    the provider boundary over the auth plugin (trae.js,
                  qoder.js, codearts.js, kiro.js, agy-cli.js, raccoon.js
                  follow the same shape)
  request-journal.js the append-only request log
  translate/      protocol converters, pure and separately tested
  agents/         Claude Desktop, Codex and ZCode wiring
desktop/
  main.js         Electron main: window, tray, gateway lifecycle
  app.js          renderer
  format.js       renderer helpers pure enough to test
  openable.js     which external URLs the shell may open
```

## Endpoint mapping

| Client | Endpoint | Upstream |
| --- | --- | --- |
| Codex | `/v1/responses` | WorkBuddy Chat Completions |
| Claude Desktop | `/v1/messages` | WorkBuddy Chat Completions |
| Generic OpenAI client | `/v1/chat/completions` | WorkBuddy Chat Completions |

WorkBuddy only accepts streamed Chat Completions. Lane forces streaming
upstream and presents either a normal JSON response or an SSE stream to the
client, depending on what that client asked for.

A Kiro account answers Anthropic Messages instead of Chat Completions. Lane
converts the client's request into a Messages request and the reply back, in
`src/translate/kiro.js`, so the table above still describes what a client
speaks.

The Codex provider entry sets `supports_websockets = false`. Codex therefore
uses HTTP Responses instead of trying the unsupported WebSocket transport.

## Failures

A failed request records why, not just that it failed. The journal keeps an
`errorKind` beside the upstream's own message, and the request list shows it:

| Kind | Status | What happened |
| --- | --- | --- |
| `client-closed` | — | The client hung up; no fault, and nothing to report |
| `upstream-timeout` | 504 | The upstream accepted the request and never answered |
| `upstream-error` | 502 | The upstream refused it, with its own message |
| `upstream-unreadable` | 502 | A 200 whose body was not something Lane could read |
| `upstream-stream` | 502 | The stream broke after it started |
| `not-signed-in` | 503 | No usable account |

The distinction is made where the abort is raised, because that is the only
place that knows: this runtime reports a client hang-up and an upstream
timeout as the same `AbortError`. Before it existed, an outage produced rows
indistinguishable from ordinary failures.


### Why the Codex catalog carries its own instructions

Codex replaces its built-in system prompt with a model catalogue's
`base_instructions`; it does not append to it. Lane used to put
`"You are a helpful coding agent."` there, which removed every behavioural
rule Codex relies on — the visible symptom was an agent that ran tool after
tool without saying what it was doing, because the "send a preamble before
tool calls" rule lived in the text that had been replaced. Codex 0.162.1
was measured against a loopback recorder: with the placeholder, the first
developer message was that one sentence.

The replacement is short and product-neutral on purpose. Codex's real
prompt cannot be copied in: it contains lines this upstream refuses as
11128 "unapproved channel" (see `src/sanitize.js` and the vendored
plugin's `FLAGGED` table). The catalogue entry stays, because dropping it
would lose the per-model effort list, context window and
reasoning-summary flags — unknown models fall back to Codex's defaults.
The text names no vendor, and Lane's own preparation leaves it
byte-for-byte unchanged; both are asserted in `test/agents.test.js`.

One wording in there is load-bearing and was fixed after measuring the
first version. Telling the model "do not stay silent for more than about a
minute" gave it a reason to *end the turn* on a status note: three turns in
one session stopped after a 37–45 character update with no further tool
call, which reads as the agent quitting mid-task. The rule is now explicit —
an update is a status note, never the end of the turn; end only when the
work is finished, a real blocker needs a decision, or the user asks to stop.
That distinction is asserted in the same test.

## Known limits

- The Codex Responses WebSocket is not implemented. Lane wires Codex to HTTP
  Responses explicitly, so normal Codex turns do not use that transport.
- WorkBuddy's own API can refuse a system prompt or wording it does not
  recognize. The community plugin handles known cases and returns its error
  text; Lane passes that text through.
- Claude Desktop's model picker only accepts Anthropic-looking ids. Lane
  therefore exposes `anthropic/lane-<stable-hash>` aliases and displays the
  real WorkBuddy model name beside them.
- Autostart runs only after the user signs in. Lane does not install a
  system-wide Windows service.
- Kiro reports credits rather than token counts, so its usage is the plugin's
  own `usage.credit` figure plus its estimate of the input, not a metered
  token count.

## Upstream plugins

The WorkBuddy adapter uses a vendored copy of
`@magpie-community/opencode-workbuddy-auth` `0.2.64` (MIT), kept at
`vendor/workbuddy-auth/`. WorkBuddy-specific sign-in, refresh, model
discovery, headers, and request fixes live in that one file; Lane imports it
directly by path from `src/workbuddy.js` and `src/sanitize.js`.

The Trae adapter uses a vendored copy of
`@magpie-community/opencode-trae-auth` `0.2.65` (MIT), kept at
`vendor/trae-auth/`. Trae-specific sign-in, model discovery, usage and request
handling live in that file; Lane imports it directly by path from
`src/trae.js`.

The Qoder adapter uses a vendored copy of
`@magpie-community/opencode-qoder-auth` `0.2.94` (MIT), kept at
`vendor/qoder-auth/`. Qoder-specific sign-in, model discovery, usage, the
daily check-in and request handling live in that file; Lane imports it
directly by path from `src/qoder.js`. Only the package's two Qoder factories
are registered — its QwenWork, QwenWork-enterprise and Qoder Teams sites are
not wired.

The CodeArts adapter uses a vendored copy of
`@magpie-community/opencode-codearts-auth` `0.3.35` (MIT, © yuweihao17 and
Sakura-Natsu — the package carries its own authors' MIT text rather than the
magpie-community notice), kept at
`vendor/codearts-auth/`. CodeArts-specific sign-in (Huawei Cloud OAuth with
PKCE + DPoP), model discovery, credit usage, the daily 每日领取 and
SDK-HMAC-SHA256 request signing live in that file; Lane imports it directly by
path from `src/codearts.js`. Only the package's CodeArts factory is
registered — its second provider, OfficeAce (华为云 AgentArts), is not wired.

The Kiro adapter uses a vendored copy of
`@magpie-community/opencode-kiro-auth` `0.1.55` (MIT), kept at
`vendor/kiro-auth/`. Kiro-specific sign-in (Kiro's page, AWS Builder ID, IAM
Identity Center, the CLI/IDE's cached sign-in and `ksk_…` keys), model
discovery, credit usage and Anthropic Messages request handling live in that
file; Lane imports it directly by path from `src/kiro.js` and converts between
Messages and the client protocols in `src/translate/kiro.js`.

The Antigravity (agy CLI) adapter uses a vendored copy of
`@magpie-community/opencode-agy-cli-auth` `0.1.237` (MIT), kept at
`vendor/agy-cli-auth/`. It runs the local `agy` CLI through ACP, so agy keeps
the Google sign-in and makes every model request; Lane imports it directly by
path from `src/agy-cli.js` and reuses `src/translate/kiro.js` for its
Anthropic Messages answer.

The Raccoon adapter uses a vendored copy of
`@magpie-community/opencode-raccoon-auth` `0.1.25` (MIT), kept at
`vendor/raccoon-auth/`. SenseTime Raccoon (商汤小浣熊) sign-in — its own browser
flow or the local Raccoon client's read-only session — model discovery with the
vendor's thinking levels, credit usage, the daily grant and OpenAI-shaped chat
all live in that file; Lane imports it directly by path from `src/raccoon.js`.

All seven copies are vendored, so a fresh clone builds and runs without the npm
registry. Qoder, Kiro, CodeArts and Raccoon are byte-identical to their
upstream sources; WorkBuddy, Trae and agy-cli carry the small local patches
recorded in their `NOTICE.md`. agy-cli's patch only adds the
`AGY_BRIDGE_NC_EXE` hook that lets Lane supply its own `nc.exe` (see
`vendor/lane-nc/`) instead of requiring a Bun plugin host. The four published
ones have their original tarballs and integrity records archived in
`vendor/originals/`; CodeArts, agy-cli and Raccoon are not published on npm, so
their copies are pinned to the upstream commit and per-file SHA-256s in their
`NOTICE.md`. The upstream MIT licenses are at `vendor/*/LICENSE` — Kiro's
package ships no LICENSE file, so `vendor/kiro-auth/NOTICE.md` records the MIT
declaration instead; Raccoon's package ships none either, so Lane keeps the
upstream repository's root MIT text beside the copy — and any local changes are
recorded in `vendor/*/NOTICE.md`. See `THIRD_PARTY_NOTICES.md` for the
consolidated notice.

### Plugin updates

The desktop app's **插件** page lists every plugin with its installed version,
license and SHA-256. Checking for updates reads the npm registry only when
asked; an update is downloaded from `registry.npmjs.org`, verified against the
release's SHA-512 integrity, and unpacked into
`%LOCALAPPDATA%\lane\plugins\<key>\`. A provider loads whichever of that copy
and the vendored one is newer, so a leftover external directory that the
vendored baseline has since passed cannot keep running older code; an
unreadable or failed update falls back instead of leaving Lane without a
plugin. A package the registry does not carry (CodeArts, agy-cli, Raccoon) is
reported as **源码内置** rather than checked, so the page never claims a
comparison it could not make.

Before anything is replaced, the page shows the hosts and paths the new
version names that the installed copy did not. Installing keeps the previous
external copy as a rollback target. **自动更新** is off by default; when on, it
only installs a release whose host and path sets are unchanged — a release
that adds an endpoint is staged and left for review.

## Disclaimer

Lane is an independent personal open-source project. It is **not affiliated
with, endorsed by, sponsored by, or approved by Tencent, ByteDance, SenseTime,
Amazon, Anthropic, OpenAI, or any upstream provider**. Product names, logos, and trademarks
belong to their respective owners; the MIT license does not grant any right to
use those marks. See [DISCLAIMER.md](DISCLAIMER.md) for the full disclaimer.

## License

Lane is released under the **MIT License**. See `LICENSE`.

If you redistribute a build, keep the third-party notices and the included
vendor licenses with it.
