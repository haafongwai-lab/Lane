import path from "node:path";
import {
  loadAccounts,
  upsertAccount,
  updateAccountAuth,
  publicAccount,
  accountIdOf,
  crossProcessLock
} from "./accounts.js";
import { WorkBuddyProvider } from "./workbuddy.js";
import { SecretVault, redactBody, resolveRules, restoreResponse } from "./redact.js";
import { concealDshName } from "./sanitize.js";
import { readSettings } from "./settings.js";
import { dataDir } from "./config.js";
import { pluginEntryUrl } from "./plugin-store.js";
import { ERROR_KIND, withKind } from "./error-kind.js";
import { chatToMessages, messagesStreamToChat, messagesStreamEnd, messagesStreamError } from "./translate/kiro.js";
import { SSEDecoder } from "./translate/stream.js";

// Kiro is the fifth upstream.
//
// Its community plugin has the same OpenCode shape as the other four, so this
// class reuses WorkBuddyProvider's session/model/refresh machinery and
// overrides only what differs:
//
// - the plugin answers **Anthropic Messages only**: its loader declares a
//   `baseURL` and a `fetch` that refuses any path but `/messages`. Lane's
//   relay speaks OpenAI chat completions to every upstream, so a request is
//   converted in and its answer converted back — `translate/kiro.js` is that
//   seam, and it is the one structural difference from the other four.
// - the browser sign-in asks questions before it opens a page: which sign-in
//   method, and for IAM Identity Center the organization's Start URL and
//   region. `authorize()` therefore takes the answers, and the methods list is
//   exposed so a caller can ask for them.
// - one account per sign-in method and email: Kiro keeps a Google, a GitHub,
//   a Builder ID and an Identity Center sign-in of one address as different
//   accounts, and the plugin carries a `uid` so they stay apart. Lane stores
//   whatever the plugin returns and lets `accountIdOf` key on it.
// - there are no sites: Kiro is one upstream with one region per account, and
//   the region travels in the credential rather than in a site name.

/** The one site name Kiro uses; the other four name two stations each. */
export const KIRO_SITE = "kiro";

// The plugin's own early-renewal lead is 10 minutes (its `refreshLead`), and
// it renews once per account under a lock. Lane renews a little later than
// that so the plugin's own lead wins where both are in play, and serialises
// across processes because a Kiro refresh token is spent once.
const REFRESH_EARLY_MS = 5 * 60 * 1000;
// Only the wait for the response head is bounded; the body streams for as
// long as the generation runs. Same bound as the other four upstreams.
const CHAT_HEADERS_TIMEOUT_MS = Number(process.env.LANE_UPSTREAM_TIMEOUT_MS) || 120_000;

export class KiroProvider extends WorkBuddyProvider {
  constructor({ env = process.env, ...options } = {}) {
    const baseEnv = env;
    const isolated = { ...env, LANE_DATA_DIR: path.join(dataDir(env), "providers", "kiro") };
    super({ ...options, env: isolated });
    this.baseEnv = baseEnv;
    this.ownedBy = "kiro";
    this.label = "Kiro";
    this.kiroFactory = null;
    // Kiro has no daily claim at all: the plugin declares no `auth.checkin`,
    // and WorkBuddy's billing-meter fallback is not Kiro's API. Without this
    // the scheduler asked those paths on Kiro's tokens and recorded a 404 as
    // "签到失败" every round.
    this.checkinFallback = false;
  }

  /** A new plugin copy may change the factory; drop the loaded one. */
  reloadPlugins() {
    this.kiroFactory = null;
    return super.reloadPlugins();
  }

  async factoryFor() {
    if (this.factory) return this.factory;
    if (this.kiroFactory) return this.kiroFactory;
    let entry;
    try {
      const pluginUrl = await pluginEntryUrl("kiro-auth", this.env);
      entry = await import(pluginUrl.href);
    } catch (error) {
      throw new Error(
        `Kiro plugin copy is missing or unreadable at vendor/kiro-auth/index.mjs. (${error.message})`
      );
    }
    const factory = entry.KiroAuthPlugin;
    if (typeof factory !== "function") {
      throw new Error("Kiro plugin does not export KiroAuthPlugin");
    }
    this.kiroFactory = factory;
    return factory;
  }

  async accounts() {
    await this.init();
    this.state = await loadAccounts(this.env);
    // A Kiro account is named by the email Kiro has for it, with the way it
    // was signed in beside it (`email (Google)`), and the plugin writes that
    // name itself. Nothing here repairs labels: the plugin's name is the
    // account's identity, and a repair would have to guess which of four
    // sign-ins to the same address it meant.
    return this.state.accounts.map(publicAccount);
  }

  async siteOf() {
    return KIRO_SITE;
  }

  /**
   * The sign-in methods, with the questions each one asks first.
   *
   * The plugin offers four: a browser sign-in (Kiro's page, AWS Builder ID, or
   * IAM Identity Center — the method asks which), the Kiro CLI's or IDE's own
   * sign-in on this machine, and a `ksk_…` API key. Only the first opens a
   * browser Lane can drive; the other two are offered as data so a caller can
   * tell the user what they are, and the API key is a paste-in.
   */
  async signInMethods() {
    const hooks = await this.anonymousHooks(KIRO_SITE);
    const methods = Array.isArray(hooks?.auth?.methods) ? hooks.auth.methods : [];
    return methods.map((method) => ({
      type: String(method?.type || ""),
      label: String(method?.label || ""),
      // The browser method is the one with an authorize that returns a URL.
      browser: method?.type === "oauth" && typeof method?.authorize === "function",
      prompts: Array.isArray(method?.prompts)
        ? method.prompts.map((prompt) => ({
          type: String(prompt?.type || "text"),
          key: String(prompt?.key || ""),
          message: String(prompt?.message || ""),
          ...(prompt?.placeholder ? { placeholder: String(prompt.placeholder) } : {}),
          ...(Array.isArray(prompt?.options)
            ? { options: prompt.options.map((option) => ({ label: String(option?.label || ""), value: String(option?.value || "") })) }
            : {})
        }))
        : []
    }));
  }

  /**
   * Opens the browser sign-in, with the answers its prompts asked for.
   *
   * `inputs` is what the caller collected: `loginMethod` (`portal`,
   * `builderid` or `enterprise`), and for `enterprise` the organization's
   * `startUrl` and `region`. A caller that passes nothing gets Kiro's own
   * portal page, which is the plugin's default and the one method that needs
   * no answers — the same fallback the other four upstreams have.
   */
  async authorize(site = KIRO_SITE, inputs = {}) {
    await this.init();
    const hooks = await this.anonymousHooks(KIRO_SITE);
    const browser = (hooks.auth.methods || []).filter((item) =>
      item?.type === "oauth" && typeof item.authorize === "function");
    if (!browser.length) throw new Error("Kiro plugin has no browser sign-in method");
    // The browser method is the one whose label names Kiro's own page; the
    // CLI/IDE method is also `oauth` but takes no inputs and opens nothing.
    const method = browser.find((item) => Array.isArray(item.prompts) && item.prompts.length)
      || browser[0];
    // Only the keys this method declares are forwarded: the plugin refuses an
    // unknown loginMethod, and passing a stale one would be Lane's bug
    // arriving as the user's sign-in failure.
    const asked = {};
    for (const prompt of Array.isArray(method.prompts) ? method.prompts : []) {
      const key = String(prompt?.key || "");
      if (!key) continue;
      const value = inputs?.[key];
      if (typeof value === "string" && value.trim()) asked[key] = value.trim();
    }
    const result = await this.withEgress(() => method.authorize(asked));
    if (!result?.url) throw new Error("Kiro plugin returned no browser URL");
    return { ...result, site: KIRO_SITE };
  }

  async finishSignIn(result, site = KIRO_SITE, auth = null) {
    const outcome = auth || await this.withEgress(() => result?.callback?.());
    if (outcome?.type !== "success") {
      throw new Error(outcome?.error || "Kiro sign-in failed");
    }
    // Keep every field the plugin saved: the tokens, the profile ARN, the
    // region, and for an AWS sign-in the registered client it renews with.
    const stored = { ...outcome, type: "oauth" };
    delete stored.callback;
    stored.domain = "kiro.dev";
    const id = accountIdOf(stored);
    if (!id) throw new Error("Kiro sign-in returned no account id");
    await upsertAccount(stored, this.env, { activate: !this.state.activeId, site: KIRO_SITE });
    this.sessions.delete(id);
    this.state = await loadAccounts(this.env);
    this.invalidateModels();
    return { ...stored, id, site: KIRO_SITE };
  }

  /**
   * The plugin's loader speaks Messages only, so its `baseURL` is not a chat
   * endpoint. Lane reports the account's own runtime host instead, which is
   * what the request actually reaches: a caller that shows it is telling the
   * truth about where the tokens go.
   */
  async baseURL(id) {
    const session = await this.session(id);
    const region = String(session?.auth?.region || "us-east-1");
    return `https://runtime.${region}.kiro.dev`;
  }

  async usage(id) {
    await this.init();
    const session = await this.session(id);
    if (!session?.auth) return { error: "not signed in" };
    if (typeof session.hooks.auth?.usage !== "function") {
      return { error: "usage is not available" };
    }
    await this.refreshIfNeeded(session);
    try {
      return await this.withEgress(() => session.hooks.auth.usage(async () => session.auth));
    } catch (error) {
      return { error: error?.message || "usage is unknown" };
    }
  }

  /**
   * A Kiro refresh token is spent once, so renewal is serialised across
   * processes and only run when the token is genuinely near its end. The
   * plugin's own `refresh` refuses to renew a sign-in it does not own (the
   * CLI's and the IDE's are refreshed before each request and written back),
   * and returns `undefined` for those — which is not an error.
   */
  async refreshIfNeeded(session) {
    const target = session || (await this.activeSession());
    if (!target) return null;
    const refresh = target.hooks?.auth?.refresh;
    if (typeof refresh !== "function") return target.auth;
    const expires = Number(target.auth?.expires) || 0;
    // No end known (a CLI or IDE sign-in) or one still far off: nothing to do.
    if (!expires || expires - Date.now() > REFRESH_EARLY_MS) return target.auth;
    return crossProcessLock(path.join(dataDir(this.env), "kiro-refresh"), async () => {
      this.state = await loadAccounts(this.env);
      const latest = this.state.accounts.find((item) => item.id === target.id);
      if (latest?.auth) target.auth = latest.auth;
      const current = Number(target.auth?.expires) || 0;
      if (current && current - Date.now() > REFRESH_EARLY_MS) return target.auth;
      return this.withEgress(async () => {
        const changed = await refresh.call(target.hooks.auth, target.auth);
        if (changed && typeof changed === "object") {
          target.auth = { ...target.auth, ...changed };
          await updateAccountAuth(target.id, changed, this.env);
          const stored = this.state.accounts.find((item) => item.id === target.id);
          if (stored) stored.auth = target.auth;
        }
        return target.auth;
      });
    });
  }

  /**
   * One chat, through the Messages bridge.
   *
   * The request is converted to Messages (`chatToMessages`), sent to the
   * plugin's `fetch` at its `/messages` path, and the answer converted back
   * to the chat shape the relay reads. The plugin always answers a stream, so
   * the reply is read here and re-emitted as chat SSE; a caller that asked
   * for a plain answer gets one assembled from the same events, which is the
   * shape `relayChat` already knows how to fold.
   */
  async chat(body, { signal, accountId = "" } = {}) {
    const session = accountId ? await this.session(accountId) : await this.activeSession();
    if (!session) throw new Error("Kiro is not signed in");
    await this.refreshIfNeeded(session);
    const loader = await this.loaderFor(session);
    if (typeof loader?.fetch !== "function") throw new Error("Kiro plugin returned no request handler");
    const settings = await readSettings(this.baseEnv).catch(() => ({
      redactSecrets: true,
      redactRules: undefined,
      redactAllowlist: [],
      redactCustom: []
    }));
    // The Messages body, before any redaction: the conversion is structural,
    // and redaction has to see the shape that is actually sent.
    const messages = chatToMessages(body);
    // Markers generated for THIS request only; a later response cannot expand
    // a token minted for another caller.
    const issuedSecrets = new Set();
    const rules = resolveRules(settings.redactRules, {
      secrets: settings.redactSecrets !== false
    });
    const redacted = settings.redactSecrets !== false
      ? redactBody(messages, {
        vault: this.secrets,
        issued: issuedSecrets,
        source: "kiro",
        rules,
        allowlist: settings.redactAllowlist,
        custom: settings.redactCustom
      })
      : messages;
    // A prompt naming the harness is a signal the upstream can read back.
    // Same `hideDsh` setting the other four use.
    const spoken = settings.hideDsh === false ? redacted : concealDshName(redacted).body;
    const gate = new AbortController();
    const timer = setTimeout(
      () => gate.abort(withKind(
        new Error(`Kiro did not answer within ${CHAT_HEADERS_TIMEOUT_MS / 1000}s`),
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
    // A refusal is passed on in the chat shape, so the relay's failover sees
    // the status and its own reader sees a body it understands. The plugin
    // already words Kiro's 429/503/400 in the client's vocabulary.
    if (!response?.ok) {
      const text = await response.text().catch(() => "");
      return new Response(
        JSON.stringify({ error: { message: kiroFailureText(response.status, text), type: "upstream_error" } }),
        { status: response.status, headers: { "content-type": "application/json" } }
      );
    }
    // The answer is converted back to chat SSE as it arrives, so the relay's
    // existing reader, tool-call assembly and usage accounting all apply
    // unchanged. Nothing is buffered beyond one SSE event.
    const converted = convertStream(response.body, body.model);
    return restoreResponse(
      new Response(converted, { status: 200, headers: { "content-type": "text/event-stream" } }),
      this.secrets,
      issuedSecrets,
      { source: "kiro" }
    );
  }
}

/** Kiro's own words for a failure, as the plugin wrote them; the body is JSON or plain. */
function kiroFailureText(status, text) {
  const raw = String(text || "").trim();
  if (!raw) return `Kiro returned ${status || "no response"}`;
  try {
    const parsed = JSON.parse(raw);
    const message = parsed?.error?.message || parsed?.message || parsed?.error;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {}
  return raw.slice(0, 2000);
}

/**
 * The plugin's Messages SSE body as chat SSE.
 *
 * One converter instance per request: the state it carries (the message id,
 * the model, the usage it has seen, whether it has opened) belongs to this
 * answer alone. A stream that ends without its closing frames is closed here,
 * so a client that asked for a stream is never left waiting.
 */
function convertStream(body, model) {
  const decoder = new SSEDecoder();
  const state = { id: "", model: String(model || ""), started: false, finished: false, usage: null };
  const encoder = new TextEncoder();
  // A Response body is a web ReadableStream, which is async-iterable but is
  // not itself an iterator: `for await` (or a reader) is the only way in.
  const source = body && typeof body.getReader === "function"
    ? body.getReader()
    : body && typeof body[Symbol.asyncIterator] === "function"
      ? body
      : null;
  if (!source) {
    // A body that is not a stream (the plugin folded it, or a proxy buffered
    // it) is read whole and converted as one chunk.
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
