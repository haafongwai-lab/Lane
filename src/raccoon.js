import path from "node:path";
import {
  loadAccounts,
  upsertAccount,
  publicAccount,
  accountIdOf,
  crossProcessLock
} from "./accounts.js";
import { WorkBuddyProvider } from "./workbuddy.js";
import { redactBody, resolveRules, restoreResponse } from "./redact.js";
import { concealDshName } from "./sanitize.js";
import { readSettings } from "./settings.js";
import { dataDir } from "./config.js";
import { pluginEntryUrl } from "./plugin-store.js";
import { ERROR_KIND, withKind } from "./error-kind.js";
import { repairAccountLabel } from "./account-name.js";

// Raccoon is the seventh upstream: SenseTime's 商汤小浣熊 (xiaohuanxiong.com).
//
// Its community plugin has the same OpenCode shape as the other six, so this
// class reuses WorkBuddyProvider's session/model/refresh machinery and
// overrides only what differs:
//
// - one site, no stations: Raccoon has a single service, so the site names
//   the provider (`raccoon`) the way Kiro's and agy-cli's do;
// - accounts live in a provider-scoped data directory, so no other provider's
//   store is touched;
// - the plugin's loader already speaks OpenAI chat completions in both
//   directions, so chat needs only Lane's outbound redaction — WorkBuddy's
//   `prepareChat` rewrites are WorkBuddy's, not Raccoon's;
// - the vendor does not read `reasoning_effort`; the plugin maps it onto its
//   private `raccoon_thinking_level` from the model's own catalogue entry,
//   which is why the catalogue has to be read before a chat is levelled. The
//   plugin warms that catalogue itself, so Lane only has to leave the body
//   alone;
// - `auth.checkin` is the vendor's daily grant, and its figure is the day's
//   own credit — a reward Lane can print as it comes.

/** The one site name Raccoon uses. */
export const RACCOON_SITE = "raccoon";

// The plugin renews a token this close to its end before a request
// (its `LEAD_MS`), and magpie renews at the same lead. Lane refreshes at the
// request threshold: renewing earlier spends rotating refresh tokens for
// nothing, and two Lane processes doing it would invalidate each other.
const REFRESH_EARLY_MS = 5 * 60 * 1000;
// The host the sign-in records as the account's `domain`, the way WorkBuddy,
// Trae, Qoder, CodeArts and Kiro record theirs.
const RACCOON_DOMAIN = "xiaohuanxiong.com";
// Same bound as WorkBuddy's CHAT_HEADERS_TIMEOUT_MS: only the wait for the
// response head is limited — the body streams for as long as the generation
// runs. Without it a silent upstream parks the client request forever, and
// the relay's retry-on-timeout can never fire because nothing rejects.
const CHAT_HEADERS_TIMEOUT_MS = Number(process.env.LANE_UPSTREAM_TIMEOUT_MS) || 120_000;

/**
 * Whether one of the plugin's methods is the desktop-app one.
 *
 * It reads the Raccoon client's own `auth.json` on this machine, so its label
 * names the local client. The position in the plugin's list is the fallback,
 * because those labels are prose the vendor may reword.
 */
function isDesktopMethod(method, index = -1) {
  const label = String(method?.label || "");
  if (/桌面|客户端|desktop/i.test(label)) return true;
  // A label that names neither the client nor a browser is the middle method;
  // the browser flow names a browser sign-in and the paste-in one names a
  // callback link or a token.
  if (/浏览器|browser/i.test(label)) return false;
  if (/粘贴|回调|paste|manual|token/i.test(label)) return false;
  return index === 1;
}

/**
 * Whether one of the plugin's methods is the paste-in fallback.
 *
 * It needs a callback URL or a token pasted in, which neither the desktop
 * window nor the CLI collects yet, so it is reported as a method but never
 * started.
 */
function isManualMethod(method) {
  return /粘贴|回调|paste|manual/i.test(String(method?.label || ""));
}

/**
 * Raccoon (商汤小浣熊) is the seventh upstream.
 *
 * The plugin offers three sign-in methods and Lane wires two of them:
 *
 *   1. the browser flow, which the page returns to a loopback listener;
 *   2. the Raccoon desktop app's live session, read from its own `auth.json`
 *      (read-only — the app's refresh token is never spent);
 *   3. a manual callback/Token paste, which the desktop window has no field
 *      for and the CLI has no prompt for, so it is not reachable yet.
 *
 * The desktop-app method opens no browser: its `authorize()` answers an empty
 * URL and its callback completes at once, which is exactly the shape
 * agy-cli's already-signed-in case has.
 */
export class RaccoonProvider extends WorkBuddyProvider {
  constructor({ env = process.env, ...options } = {}) {
    const baseEnv = env;
    const isolated = { ...env, LANE_DATA_DIR: path.join(dataDir(env), "providers", "raccoon") };
    super({ ...options, env: isolated });
    this.baseEnv = baseEnv;
    this.ownedBy = "raccoon";
    this.label = "商汤小浣熊";
    this.raccoonFactory = null;
    // The plugin's `auth.checkin` reports every grant bill that appeared since
    // it started, not the day's own: a first check-in on a fresh account
    // collects the 3000-credit desktop onboarding reward and the 300-credit
    // daily grant, and answers `credit: 3300`. An invite-a-friend reward is a
    // `reward_grant` too, so it lands in the same figure. Printing that as the
    // check-in reward told the user a daily claim is worth 3300 when the
    // vendor grants 300.
    //
    // Its usage document names the window that separates them: the daily
    // grant is the only thing that raises "Daily pool"'s limit, while every
    // one-off reward lands in the aggregate beside it. Measuring that window's
    // limit before and after the claim is therefore the day's own figure.
    this.checkinRewardMeasured = true;
    this.checkinRewardWindow = "Daily pool";
  }

  /** A new plugin copy may change the factory; drop the loaded one. */
  reloadPlugins() {
    this.raccoonFactory = null;
    return super.reloadPlugins();
  }

  async factoryFor() {
    if (this.factory) return this.factory;
    if (this.raccoonFactory) return this.raccoonFactory;
    let entry;
    try {
      const pluginUrl = await pluginEntryUrl("raccoon-auth", this.env);
      entry = await import(pluginUrl.href);
    } catch (error) {
      throw new Error(
        `Raccoon plugin copy is missing or unreadable at vendor/raccoon-auth/index.mjs. (${error.message})`
      );
    }
    const factory = entry.RaccoonAuthPlugin;
    if (typeof factory !== "function") {
      throw new Error("Raccoon plugin does not export RaccoonAuthPlugin");
    }
    this.raccoonFactory = factory;
    return factory;
  }

  async accounts() {
    await this.init();
    this.state = await loadAccounts(this.env);
    // A Raccoon account's id is the JWT's `Raccoon-pu-<uuid>`, which is the
    // routing key, not a name. The credential also carries the masked phone
    // (`phone`, `cardName`) read once at sign-in, which is what the card
    // should show instead.
    for (const account of this.state.accounts) {
      await repairAccountLabel(account, this.env).catch(() => false);
    }
    return this.state.accounts.map(publicAccount);
  }

  async siteOf() {
    return RACCOON_SITE;
  }

  /**
   * The sign-in methods, with whether each one opens a browser.
   *
   * Three: the browser flow (opens Raccoon's own authorize page), the desktop
   * app's live session (opens nothing), and a manual paste (which returns a
   * URL but needs an answer Lane cannot collect yet). The first two are the
   * ones a caller can complete.
   */
  async signInMethods() {
    const hooks = await this.anonymousHooks(RACCOON_SITE);
    const methods = Array.isArray(hooks?.auth?.methods) ? hooks.auth.methods : [];
    return methods.map((method, index) => ({
      type: String(method?.type || ""),
      label: String(method?.label || ""),
      browser: method?.type === "oauth" && typeof method?.authorize === "function",
      // The desktop method is the one that reads this machine's Raccoon
      // client; its label says so, and its position is the fallback for a
      // label the vendor rewords.
      desktop: isDesktopMethod(method, index),
      prompts: []
    }));
  }

  /**
   * Opens a sign-in.
   *
   * `inputs.desktop` picks the desktop-app method (which opens no page); every
   * other caller gets the browser flow, which is the one with no prompts and
   * the one that works without the Raccoon client installed.
   */
  async authorize(site = RACCOON_SITE, inputs = {}) {
    await this.init();
    const hooks = await this.anonymousHooks(RACCOON_SITE);
    const all = Array.isArray(hooks.auth.methods) ? hooks.auth.methods : [];
    const methods = all.filter((item) => item?.type === "oauth" && typeof item.authorize === "function");
    if (!methods.length) throw new Error("Raccoon plugin has no sign-in method");
    // The desktop method is the only one that opens nothing. The browser flow
    // is the first method the plugin lists; the paste-in one is the third and
    // is not wired, because Lane has no field or prompt to collect it with.
    const indexOf = (method) => all.indexOf(method);
    const desktop = methods.find((item) => isDesktopMethod(item, indexOf(item)));
    const method = inputs?.desktop
      ? desktop || methods[1] || methods[0]
      : methods.find((item) => !isDesktopMethod(item, indexOf(item)) && !isManualMethod(item)) || methods[0];
    const result = await this.withEgress(() => method.authorize());
    if (!result || typeof result.callback !== "function") {
      throw new Error(result?.error || "Raccoon plugin returned no sign-in callback");
    }
    // The browser flow always hands back a URL; the desktop one answers "".
    return { ...result, site: RACCOON_SITE };
  }

  async finishSignIn(result, site = RACCOON_SITE, auth = null) {
    const outcome = auth || await this.withEgress(() => result?.callback?.());
    if (outcome?.type !== "success") {
      throw new Error(outcome?.error || "Raccoon sign-in failed");
    }
    // Keep every field the plugin saved: `refresh` is what a later renewal
    // spends, `expires` is the JWT's own end, `source: "desktop"` is what
    // tells a renewal not to spend the app's token, and `phone`/`cardName`
    // name the card. Dropping any of them signed the account out at the next
    // start or left the row showing `Raccoon-pu-…`.
    const stored = { ...outcome, type: "oauth", domain: RACCOON_DOMAIN };
    delete stored.callback;
    const id = accountIdOf(stored);
    if (!id) throw new Error("Raccoon sign-in returned no account id");
    await upsertAccount(stored, this.env, { activate: !this.state.activeId, site: RACCOON_SITE });
    this.sessions.delete(id);
    this.state = await loadAccounts(this.env);
    this.invalidateModels();
    return { ...stored, id, site: RACCOON_SITE };
  }

  async baseURL(id) {
    const session = await this.session(id);
    if (!session?.auth) return "";
    const loader = await this.loaderFor(session);
    return String(loader?.baseURL || "").replace(/\/+$/, "");
  }

  async usage(id) {
    await this.init();
    const session = await this.session(id);
    if (!session?.auth) return { error: "not signed in" };
    if (typeof session.hooks.auth?.usage !== "function") {
      return { error: "usage is not available" };
    }
    // Same lock as chat: a usage read and a chat can otherwise both rotate
    // the refresh token and log the account out upstream.
    await this.refreshIfNeeded(session);
    try {
      return await this.withEgress(() => session.hooks.auth.usage(async () => session.auth));
    } catch (error) {
      return { error: error?.message || "usage is unknown" };
    }
  }

  /**
   * The plugin's `auth.refresh` renews when the token is inside its own lead,
   * so calling it before every chat is cheap — but two Lane processes can
   * still rotate one refresh token at the same moment, and a desktop seat's
   * token belongs to the app. Serialise the renewal across processes, and
   * skip it entirely when the token is fresh.
   */
  async refreshIfNeeded(session) {
    const target = session || (await this.activeSession());
    if (!target) return null;
    // A desktop seat has no refresh token of its own: its token is the app's.
    // The plugin's loader reads the app for a newer one on every request, so
    // there is nothing for Lane to renew — and asking the refresh hook would
    // only take a cross-process lock to learn that.
    if (target.auth?.source === "desktop") return target.auth;
    const expires = Number(target.auth?.expires) || 0;
    if (expires && expires - Date.now() > REFRESH_EARLY_MS) return target.auth;
    return crossProcessLock(path.join(dataDir(this.env), "raccoon-refresh"), async () => {
      // Another process may have renewed while this one waited for the lock.
      this.state = await loadAccounts(this.env);
      const latest = this.state.accounts.find((item) => item.id === target.id);
      if (latest?.auth) target.auth = latest.auth;
      const current = Number(target.auth?.expires) || 0;
      if (current && current - Date.now() > REFRESH_EARLY_MS) return target.auth;
      // Under the egress guard like every other upstream call — the renewal
      // carries the account's refresh token, so it is exactly the traffic the
      // guard exists to watch.
      return this.withEgress(() => super.refreshIfNeeded(target));
    });
  }

  /**
   * The plugin's loader already speaks OpenAI chat completions both ways:
   * the request is a standard chat body and the reply is a standard
   * `chat.completion` / `chat.completion.chunk` stream. Only Lane's outbound
   * redaction applies — `prepareChat` is WorkBuddy's rewriting and would
   * corrupt a Raccoon request.
   *
   * The plugin rewrites `reasoning_effort` into its own
   * `raccoon_thinking_level` inside the loader, from the catalogue it warms
   * itself, so the body Lane hands over keeps the effort it was given.
   */
  async chat(body, { signal, accountId = "" } = {}) {
    const session = accountId ? await this.session(accountId) : await this.activeSession();
    if (!session) throw new Error("Raccoon is not signed in");
    await this.refreshIfNeeded(session);
    const loader = await this.loaderFor(session);
    const settings = await readSettings(this.baseEnv).catch(() => ({
      redactSecrets: true,
      redactRules: undefined,
      redactAllowlist: [],
      redactCustom: []
    }));
    // Markers generated for THIS request only; a later response cannot
    // expand a token minted for another caller.
    const issuedSecrets = new Set();
    const rules = resolveRules(settings.redactRules, {
      secrets: settings.redactSecrets !== false
    });
    const outgoing = settings.redactSecrets !== false
      ? redactBody(body, {
        vault: this.secrets,
        issued: issuedSecrets,
        source: "raccoon",
        rules,
        allowlist: settings.redactAllowlist,
        custom: settings.redactCustom
      })
      : body;
    // Raccoon skips WorkBuddy's `prepareChat`, but not the one step that
    // matters for risk control: a prompt naming the harness is a signal the
    // upstream can read back. Same `hideDsh` setting the others use.
    const spoken = settings.hideDsh === false ? outgoing : concealDshName(outgoing).body;
    const endpoint = await this.baseURL(session.id);
    // Same guard as WorkBuddy: only the wait for the response head is
    // bounded; the body streams for as long as the generation runs. The
    // reason carries its kind so the relay maps it to 504 and retries once,
    // and a client abort keeps its own classification.
    const gate = new AbortController();
    const timer = setTimeout(
      () => gate.abort(withKind(
        new Error(`Raccoon did not answer within ${CHAT_HEADERS_TIMEOUT_MS / 1000}s`),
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
      response = await this.withEgress(() => loader.fetch(`${endpoint}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: body.stream ? "text/event-stream" : "application/json"
        },
        body: JSON.stringify(spoken),
        signal: gate.signal
      }));
    } finally {
      clearTimeout(timer);
    }
    return restoreResponse(response, this.secrets, issuedSecrets, { source: "raccoon" });
  }
}
