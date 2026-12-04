import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  loadAccounts,
  upsertAccount,
  publicAccount,
  accountIdOf
} from "./accounts.js";
import { WorkBuddyProvider } from "./workbuddy.js";
import { redactBody, resolveRules, restoreResponse } from "./redact.js";
import { concealDshName } from "./sanitize.js";
import { readSettings } from "./settings.js";
import { dataDir } from "./config.js";
import { pluginEntryUrl } from "./plugin-store.js";
import { ERROR_KIND, withKind } from "./error-kind.js";
import { chatToMessages, messagesStreamToChat, messagesStreamEnd, messagesStreamError } from "./translate/kiro.js";
import { SSEDecoder } from "./translate/stream.js";

// agy-cli is the sixth upstream: Antigravity through the local `agy` CLI.
//
// The plugin is not a wire client of Google's API. It runs `agy acp` on this
// machine, so the subscription's requests are made by Google's own CLI under
// the user's own sign-in; Lane neither stores nor refreshes an Antigravity
// token. That is why this provider is preferred over the retired
// `antigravity` plugin, which called Code Assist as Antigravity's client and
// got accounts suspended.
//
// Its plugin has the same OpenCode shape as the other five, so this class
// reuses WorkBuddyProvider's session/model machinery and overrides what
// differs:
//
// - the plugin answers **Anthropic Messages** only. `translate/kiro.js` is the
//   same seam Kiro uses, because the plugin speaks the same protocol.
// - a sign-in is owned by `agy`: the plugin's auth has no access/refresh token,
//   only a `key` and `metadata` (the Google email, and an agy home for an
//   extra account). `signedIn` therefore does not look for an access token.
// - Google's sign-in itself is a code flow: `agy acp --login` prints a link,
//   and the page's code is pasted back. `authorize` exposes the method and the
//   caller hands the code to `finishSignIn` through `result.callback(code)`.
// - there is no daily check-in in the plugin.

/** The one site name agy-cli uses. */
export const AGY_CLI_SITE = "agy-cli";

// Only the wait for the response head is bounded; the body streams for as
// long as the generation runs. Same bound as the other upstreams.
const CHAT_HEADERS_TIMEOUT_MS = Number(process.env.LANE_UPSTREAM_TIMEOUT_MS) || 120_000;

// Lane's own nc.exe: the MCP server agy starts through the shim. It is a
// small .NET Framework build (vendor/lane-nc) because the plugin's Bun-built
// nc.exe is unavailable in an Electron host. In a packaged app this path is
// inside app.asar; fs can read it, and prepareNcShim copies it out first.
const NC_SHIM_SOURCE = fileURLToPath(new URL("../vendor/lane-nc/nc.exe", import.meta.url));

export class AgyCliProvider extends WorkBuddyProvider {
  constructor({ env = process.env, ...options } = {}) {
    const baseEnv = env;
    const isolated = { ...env, LANE_DATA_DIR: path.join(dataDir(env), "providers", "agy-cli") };
    super({ ...options, env: isolated });
    this.baseEnv = baseEnv;
    this.ownedBy = "agy-cli";
    this.label = "Antigravity (agy CLI)";
    this.agyFactory = null;
    // The plugin declares no `auth.checkin`; WorkBuddy's billing-meter
    // fallback is not agy's API and would record a 404 every round.
    this.checkinFallback = false;
  }

  /** A new plugin copy may change the factory; drop the loaded one. */
  reloadPlugins() {
    this.agyFactory = null;
    return super.reloadPlugins();
  }

  /**
   * Installs the Antigravity CLI when this machine has none.
   *
   * Magpie installs a plugin's own CLI through its `auth.cli` hook before a
   * sign-in; Lane is the host here, so it makes the same call itself. The
   * plugin downloads Google's build for this platform and verifies the
   * release manifest's SHA-512, then keeps it in the plugin's own folder
   * (`%LOCALAPPDATA%\magpie-agy-cli\agy.exe` on Windows), never over an agy
   * the user installed. Lane only triggers the hook; it does not run the
   * installer script or write to PATH.
   */
  async ensureAgyCli(hooks) {
    const cli = hooks?.auth?.cli;
    if (!cli || typeof cli.installed !== "function" || typeof cli.install !== "function") return;
    let installed = false;
    try {
      installed = await cli.installed();
    } catch {
      installed = false;
    }
    if (installed) return;
    try {
      await this.withEgress(() => cli.install());
    } catch (error) {
      const manual = process.platform === "win32"
        ? "irm https://antigravity.google/cli/install.ps1 | iex"
        : "curl -fsSL https://antigravity.google/cli/install.sh | bash";
      throw new Error(`could not install the Antigravity CLI (agy): ${error?.message || error}. Install it yourself with: ${manual}`);
    }
    if (!(await cli.installed())) {
      throw new Error("agy CLI was installed, but the plugin still can't run it");
    }
  }

  /**
   * Puts a runnable nc.exe where the plugin looks for the bridge's MCP shim.
   *
   * On Windows agy starts `nc host port` and cannot execute the plugin's
   * nc.cmd fallback. The plugin normally builds nc.exe with Bun, which Magpie
   * ships but an Electron host does not. Lane ships a small prebuilt shim
   * instead and tells the plugin where it is through AGY_BRIDGE_NC_EXE.
   */
  async prepareNcShim() {
    if (process.platform !== "win32") return;
    // In a packaged app the build unpacks this directory beside app.asar; in
    // dev the source path is physical. Either copy feeds the same target.
    const candidates = [
      process.resourcesPath
        ? path.join(process.resourcesPath, "app.asar.unpacked", "vendor", "lane-nc", "nc.exe")
        : null,
      NC_SHIM_SOURCE
    ].filter(Boolean);
    let source = null;
    let sourcePath = "";
    for (const candidate of candidates) {
      try {
        source = await fs.stat(candidate);
        sourcePath = candidate;
        break;
      } catch {}
    }
    if (!source) {
      throw new Error("Lane's nc.exe shim is missing from vendor/lane-nc.");
    }
    const target = path.join(dataDir(this.env), "runtime", "nc.exe");
    await fs.mkdir(path.dirname(target), { recursive: true });
    let current = null;
    try {
      current = await fs.stat(target);
    } catch {}
    if (!current || current.size !== source.size) {
      await fs.copyFile(sourcePath, target);
    }
    process.env.AGY_BRIDGE_NC_EXE = target;
  }

  async factoryFor() {
    if (this.factory) return this.factory;
    if (this.agyFactory) return this.agyFactory;
    let entry;
    try {
      const pluginUrl = await pluginEntryUrl("agy-cli-auth", this.env);
      entry = await import(pluginUrl.href);
    } catch (error) {
      throw new Error(
        `agy-cli plugin copy is missing or unreadable at vendor/agy-cli-auth/index.mjs. (${error.message})`
      );
    }
    const factory = entry.AntigravityBridgePlugin || entry.default?.server;
    if (typeof factory !== "function") {
      throw new Error("agy-cli plugin does not export AntigravityBridgePlugin");
    }
    this.agyFactory = factory;
    return factory;
  }

  async accounts() {
    await this.init();
    this.state = await loadAccounts(this.env);
    // An account is named by the Google email the plugin read, with the agy
    // home key beside it; the plugin writes both into the sign-in result.
    return this.state.accounts.map(publicAccount);
  }

  async siteOf() {
    return AGY_CLI_SITE;
  }

  /** The plugin's accounts carry no access token: the sign-in itself is the proof. */
  async signedIn() {
    await this.init();
    this.state = await loadAccounts(this.env);
    const account = this.state.accounts.find((item) => item.enabled && item.id === this.state.activeId)
      || this.state.accounts.find((item) => item.enabled);
    return Boolean(account?.auth);
  }

  /**
   * The sign-in methods, with the questions each one asks first.
   *
   * Two methods: Google's sign-in through agy, and "add another Google
   * account" (agy keeps each in its own home). Neither asks a question before
   * it starts, but the Google one answers a code the user pastes from the
   * page agy opened.
   */
  async signInMethods() {
    const hooks = await this.anonymousHooks(AGY_CLI_SITE);
    const methods = Array.isArray(hooks?.auth?.methods) ? hooks.auth.methods : [];
    return methods.map((method, index) => ({
      type: String(method?.type || ""),
      label: String(method?.label || ""),
      browser: method?.type === "oauth" && typeof method?.authorize === "function",
      addAccount: index > 0,
      prompts: Array.isArray(method?.prompts)
        ? method.prompts.map((prompt) => ({
          type: String(prompt?.type || "text"),
          key: String(prompt?.key || ""),
          message: String(prompt?.message || "")
        }))
        : []
    }));
  }

  /**
   * Opens a sign-in. `inputs.addAccount` picks agy's "add another Google
   * account" method; otherwise its ordinary Google sign-in is used.
   *
   * The result carries `method: "code"` when agy is not signed in yet: the
   * caller opens `url`, then passes the code the page shows to
   * `result.callback(code)`. When agy is already signed in the plugin answers
   * with an empty URL and a callback that completes at once.
   */
  async authorize(site = AGY_CLI_SITE, inputs = {}) {
    await this.init();
    const hooks = await this.anonymousHooks(AGY_CLI_SITE);
    // Google's sign-in cannot start without agy. The plugin's host hook
    // installs it on first use, exactly as Magpie's own sign-in does.
    await this.ensureAgyCli(hooks);
    const methods = (hooks.auth.methods || []).filter((item) => item?.type === "oauth" && typeof item.authorize === "function");
    if (!methods.length) throw new Error("agy-cli plugin has no sign-in method");
    const method = inputs?.addAccount ? methods[methods.length - 1] : methods[0];
    const result = await this.withEgress(() => method.authorize());
    if (!result || typeof result.callback !== "function") {
      throw new Error(result?.error || "agy-cli plugin returned no sign-in callback");
    }
    return { ...result, site: AGY_CLI_SITE };
  }

  async finishSignIn(result, site = AGY_CLI_SITE, auth = null) {
    const outcome = auth || await this.withEgress(() => result?.callback?.());
    if (outcome?.type !== "success") {
      throw new Error(outcome?.error || "agy-cli sign-in failed");
    }
    // The plugin keeps no tokens: `key` names agy's own sign-in or one of its
    // account homes, and `metadata` carries the email and that home id.
    const stored = {
      ...outcome,
      type: "oauth",
      uid: outcome.key || outcome.uid || "",
      accountId: outcome.metadata?.email || outcome.accountId || outcome.key || "agy",
      domain: "agy-cli"
    };
    delete stored.callback;
    const id = accountIdOf(stored);
    if (!id) throw new Error("agy-cli sign-in returned no account key");
    await upsertAccount(stored, this.env, { activate: !this.state.activeId, site: AGY_CLI_SITE });
    this.sessions.delete(id);
    this.state = await loadAccounts(this.env);
    this.invalidateModels();
    return { ...stored, id, site: AGY_CLI_SITE };
  }

  /** The plugin runs agy locally; its loader URL is a marker, not a host. */
  async baseURL(id) {
    return "agy://local";
  }

  /**
   * One chat, through the Messages bridge.
   *
   * The plugin speaks Anthropic Messages exactly as Kiro's does, so the same
   * converter is used: chat completions in, Anthropic Messages to the plugin's
   * fetch, and Messages SSE back out as chat SSE.
   */
  async chat(body, { signal, accountId = "" } = {}) {
    await this.prepareNcShim();
    const session = accountId ? await this.session(accountId) : await this.activeSession();
    if (!session?.auth) throw new Error("agy-cli is not signed in");
    await this.refreshIfNeeded(session);
    const loader = await this.loaderFor(session);
    if (typeof loader?.fetch !== "function") throw new Error("agy-cli plugin returned no request handler");
    const settings = await readSettings(this.baseEnv).catch(() => ({
      redactSecrets: true,
      redactRules: undefined,
      redactAllowlist: [],
      redactCustom: []
    }));
    const messages = chatToMessages(body);
    const issuedSecrets = new Set();
    const rules = resolveRules(settings.redactRules, {
      secrets: settings.redactSecrets !== false
    });
    const redacted = settings.redactSecrets !== false
      ? redactBody(messages, {
        vault: this.secrets,
        issued: issuedSecrets,
        source: "agy-cli",
        rules,
        allowlist: settings.redactAllowlist,
        custom: settings.redactCustom
      })
      : messages;
    const spoken = settings.hideDsh === false ? redacted : concealDshName(redacted).body;
    const gate = new AbortController();
    const timer = setTimeout(
      () => gate.abort(withKind(
        new Error(`agy-cli did not answer within ${CHAT_HEADERS_TIMEOUT_MS / 1000}s`),
        ERROR_KIND.upstreamTimeout
      )),
      CHAT_HEADERS_TIMEOUT_MS
    );
    const passThrough = () => gate.abort(signal.reason);
    if (signal) {
      if (signal.aborted) passThrough();
      else signal.addEventListener("abort", passThrough, { once: true });
    }
    let response;
    try {
      response = await this.withEgress(() => loader.fetch(`${loader.baseURL}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream"
        },
        body: JSON.stringify(spoken),
        signal: gate.signal
      }));
    } finally {
      clearTimeout(timer);
    }
    if (!response?.ok) {
      const text = await response.text().catch(() => "");
      return new Response(
        JSON.stringify({ error: { message: agyFailureText(response.status, text), type: "upstream_error" } }),
        { status: response.status, headers: { "content-type": "application/json" } }
      );
    }
    const converted = convertStream(response.body, body.model);
    return restoreResponse(
      new Response(converted, { status: 200, headers: { "content-type": "text/event-stream" } }),
      this.secrets,
      issuedSecrets,
      { source: "agy-cli" }
    );
  }
}

/** The plugin's own words for a failure; the body is JSON or plain. */
function agyFailureText(status, text) {
  const raw = String(text || "").trim();
  if (!raw) return `agy-cli returned ${status || "no response"}`;
  try {
    const parsed = JSON.parse(raw);
    const message = parsed?.error?.message || parsed?.message || parsed?.error;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {}
  return raw.slice(0, 2000);
}

/** The plugin's Messages SSE body as chat SSE. */
function convertStream(body, model) {
  const decoder = new SSEDecoder();
  const state = { id: "", model: String(model || ""), started: false, finished: false, usage: null };
  const encoder = new TextEncoder();
  const source = body && typeof body.getReader === "function"
    ? body.getReader()
    : body && typeof body[Symbol.asyncIterator] === "function"
      ? body
      : null;
  if (!source) {
    return new ReadableStream({
      async start(controller) {
        const text = await new Response(body).text().catch(() => "");
        try {
          controller.enqueue(encoder.encode(messagesStreamToChat(decoder.push(encoder.encode(text)), state)));
          controller.enqueue(encoder.encode(messagesStreamEnd(state)));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        } catch (error) {
          controller.enqueue(encoder.encode(messagesStreamError(error)));
        }
        controller.close();
      }
    });
  }
  const next = typeof source.read === "function"
    ? () => source.read().then(({ done, value }) => ({ done, value }))
    : () => source.next();
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await next();
      if (done) {
        try {
          const tail = messagesStreamToChat(decoder.finish(), state);
          const end = messagesStreamEnd(state);
          if (tail || end) controller.enqueue(encoder.encode(`${tail}${end}`));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        } catch (error) {
          controller.enqueue(encoder.encode(messagesStreamError(error)));
        }
        controller.close();
        return;
      }
      try {
        const out = messagesStreamToChat(decoder.push(value), state);
        if (out) controller.enqueue(encoder.encode(out));
      } catch (error) {
        controller.enqueue(encoder.encode(messagesStreamError(error)));
        controller.close();
      }
    },
    cancel(reason) {
      source.cancel?.(reason)?.catch?.(() => {});
      source.return?.(reason)?.catch?.(() => {});
    }
  });
}
