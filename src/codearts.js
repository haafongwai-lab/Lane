import path from "node:path";
import { dataDir } from "./config.js";
import {
  loadAccounts,
  upsertAccount,
  publicAccount,
  accountIdOf,
  updateAccountDomain,
  crossProcessLock
} from "./accounts.js";
import { WorkBuddyProvider } from "./workbuddy.js";
import { redactBody, resolveRules, restoreResponse } from "./redact.js";
import { concealDshName } from "./sanitize.js";
import { readSettings } from "./settings.js";
import { pluginEntryUrl } from "./plugin-store.js";
import { ERROR_KIND, withKind } from "./error-kind.js";
import { repairAccountLabel } from "./account-name.js";

// CodeArts is one provider with two stations: the mainland portal and the
// international one (ap-southeast-1). The plugin exports a single factory and
// picks the station from the sign-in method, so Lane names the station on the
// site instead — `codearts` and `codearts-intl`.
const SITE_EXPORTS = {
  codearts: "CodeArtsAuthPlugin",
  "codearts-intl": "CodeArtsAuthPlugin"
};
// The plugin's own in-band lead (`INBAND_REFRESH_LEAD_MS`) and the 30-minute
// `refreshLead` magpie uses. A Huawei Cloud STS refresh token is spent once,
// so Lane renews only when the credential is genuinely close to its end and
// serialises that renewal across processes; renewing earlier would spend
// rotating tokens for nothing and two Lane processes would sign each other out.
const REFRESH_EARLY_MS = 5 * 60 * 1000;
// Same bound as WorkBuddy's CHAT_HEADERS_TIMEOUT_MS: only the wait for the
// response head is limited — the body streams for as long as the generation
// runs. Without it a silent upstream parks the client request forever, and
// the relay's retry-on-timeout can never fire because nothing rejects.
const CHAT_HEADERS_TIMEOUT_MS = Number(process.env.LANE_UPSTREAM_TIMEOUT_MS) || 120_000;
// The label the plugin gives its two browser methods. The mainland one is
// plain "Sign in with Huawei Cloud"; the international one says
// "(International)". The IDE method is not a browser method (it returns no
// URL), so Lane's browser sign-in flow cannot use it.
const INTL_LABEL = /international/i;

// The host each station signs in on, recorded as the account's `domain` the
// way WorkBuddy, Trae and Qoder record theirs.
const CODEARTS_DOMAIN = {
  codearts: "codearts.huaweicloud.com",
  "codearts-intl": "codearts.ap-southeast-1.huaweicloud.com"
};

function codeartsSite(site) {
  return String(site || "") === "codearts-intl" ? "codearts-intl" : "codearts";
}

/**
 * CodeArts accepts exactly four message roles: system, user, assistant, tool.
 * Anything else is refused before the model runs, as
 * `InferHub.001001044.400` "Message role cannot empty" — a wording that names
 * no role and so reads as a broken gateway rather than the client's request.
 *
 * OpenAI's newer `developer` role is the one that actually arrives here. A
 * client sends it for the system prompt whenever it treats the model as one
 * that reasons (DeepSeek Harness does exactly that: its pi-ai adapter picks
 * `developer` over `system` when `model.reasoning` is on), so the *same* model
 * works from a client that says `system` and fails from one that says
 * `developer`. That is why one CodeArts model can look broken while its
 * neighbours answer: the difference is the client's role choice, not the model.
 *
 * `developer` means what `system` means in the OpenAI protocol, so it is
 * rewritten rather than refused. Only a role CodeArts cannot express is left
 * alone — the upstream's own refusal then describes it, which is the honest
 * answer for a role nobody defined.
 */
export function normalizeRoles(messages) {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((message) => {
    if (!message || typeof message !== "object") return message;
    const role = String(message.role || "").trim().toLowerCase();
    // `developer` is the OpenAI protocol's system prompt. An empty or unknown
    // role is not guessed at: CodeArts' refusal names it better than Lane can.
    if (role !== "developer") return message;
    changed = true;
    return { ...message, role: "system" };
  });
  return changed ? out : messages;
}

/** The station a stored credential says it belongs to, or "" when it says nothing. */
function stationOfAuth(auth) {
  try {
    const cred = JSON.parse(String(auth?.access || ""));
    return String(cred?.station || "");
  } catch {
    return "";
  }
}

/**
 * CodeArts (华为云码道) is the fourth upstream.
 *
 * Its community plugin has the same OpenCode shape as the other three, so this
 * class reuses WorkBuddyProvider's session/model/refresh machinery and
 * overrides only what differs:
 *
 * - one factory serves two stations (mainland, international), selected by
 *   which browser method signs in, so the site names the station;
 * - accounts live in a provider-scoped data directory, so no other provider's
 *   store is touched;
 * - every request is signed with Huawei's SDK-HMAC-SHA256 using temporary
 *   STS credentials, and the plugin's loader already speaks OpenAI chat
 *   completions in both directions, so chat needs only Lane's outbound
 *   redaction — WorkBuddy's `prepareChat` rewrites are WorkBuddy's;
 * - `auth.checkin` is the vendor's 「每日领取」 claim, which Lane's check-in
 *   round prefers over its own WorkBuddy HTTP path.
 */
export class CodeArtsProvider extends WorkBuddyProvider {
  constructor({ env = process.env, ...options } = {}) {
    const baseEnv = env;
    const isolated = { ...env, LANE_DATA_DIR: path.join(dataDir(env), "providers", "codearts") };
    super({ ...options, env: isolated });
    this.baseEnv = baseEnv;
    this.ownedBy = "codearts";
    this.label = "CodeArts";
    this.codeartsFactories = new Map();
  }

  /** A new plugin copy may change the factory; drop the loaded one. */
  reloadPlugins() {
    this.codeartsFactories.clear();
    return super.reloadPlugins();
  }

  async factoryFor(site) {
    const key = codeartsSite(site);
    if (this.factory) return this.factory;
    if (this.codeartsFactories.has(key)) return this.codeartsFactories.get(key);
    let entry;
    try {
      const pluginUrl = await pluginEntryUrl("codearts-auth", this.env);
      entry = await import(pluginUrl.href);
    } catch (error) {
      throw new Error(
        `CodeArts plugin copy is missing or unreadable at vendor/codearts-auth/index.mjs. (${error.message})`
      );
    }
    const factory = entry[SITE_EXPORTS[key]];
    if (typeof factory !== "function") {
      throw new Error(`CodeArts plugin does not export ${SITE_EXPORTS[key]}`);
    }
    this.codeartsFactories.set(key, factory);
    return factory;
  }

  async accounts() {
    await this.init();
    this.state = await loadAccounts(this.env);
    // A CodeArts account's id is the IAM URN, which is the routing key, not a
    // name. The credential carries the masked phone (`user_phone`) read from
    // IAM at sign-in, which is what the card should show instead.
    for (const account of this.state.accounts) {
      await repairAccountLabel(account, this.env).catch(() => false);
      // Accounts signed in before the domain was recorded have an empty one,
      // and the route card then borrowed another account's host. The station
      // is already known from the credential, so fill it in once.
      if (!String(account.domain || "").trim()) {
        const key = stationOfAuth(account.auth) === "international" ? "codearts-intl" : codeartsSite(account.site);
        account.domain = CODEARTS_DOMAIN[key];
        await updateAccountDomain(account.id, account.domain, this.env).catch(() => {});
      }
    }
    return this.state.accounts.map(publicAccount);
  }

  /**
   * Which station an account belongs to. The stored credential is the source
   * of truth — an account signed in from the IDE on this machine carries its
   * station there too — and the site recorded at sign-in is the fallback.
   */
  async siteOf(id) {
    await this.init();
    const target = id || this.state.activeId;
    const account = this.state.accounts.find((item) => item.id === target);
    if (stationOfAuth(account?.auth) === "international") return "codearts-intl";
    return codeartsSite(account?.site);
  }

  /**
   * The browser sign-in on one station.
   *
   * The plugin offers three methods: the mainland browser sign-in, a method
   * that reads the CodeArts Agent's own sign-in on this machine (it opens no
   * browser, so it cannot be driven from here), and the international browser
   * sign-in. Only the two browser ones are candidates, and the station picks
   * between them: the mainland label is plain "Sign in with Huawei Cloud",
   * the international one says "(International)".
   */
  async authorize(site = "codearts") {
    await this.init();
    const key = codeartsSite(site);
    const hooks = await this.anonymousHooks(key);
    const wantsInternational = key === "codearts-intl";
    const browser = (hooks.auth.methods || []).filter((item) =>
      item?.type === "oauth"
      && typeof item.authorize === "function"
      // The IDE method names no Huawei Cloud page: it is the local one.
      && /huawei cloud/i.test(String(item.label || "")));
    const method = browser.find((item) =>
      INTL_LABEL.test(String(item.label || "")) === wantsInternational);
    if (!method) throw new Error("CodeArts plugin has no browser sign-in method for this station");
    const result = await this.withEgress(() => method.authorize());
    if (!result?.url) throw new Error("CodeArts plugin returned no browser URL");
    return { ...result, site: key };
  }

  async finishSignIn(result, site = result?.site || "codearts", auth = null) {
    const outcome = auth || await this.withEgress(() => result?.callback?.());
    if (outcome?.type !== "success") {
      throw new Error(outcome?.error || "CodeArts sign-in failed");
    }
    const key = codeartsSite(site || result?.site);
    // Keep every field the plugin saved: `access` holds the whole credential
    // (AK/SK/security token, refresh token, the PKCE verifier and the DPoP
    // key), and `refresh` is what a later renewal spends.
    const stored = { ...outcome, type: "oauth" };
    delete stored.callback;
    // The station's own host, the way every other provider records a domain.
    // Without it the account row had an empty `domain`, and the route card fell
    // back to whatever domain the snapshot carried — the route account's, so a
    // CodeArts account was drawn under www.workbuddy.ai.
    stored.domain = CODEARTS_DOMAIN[key];
    const id = accountIdOf(stored);
    if (!id) throw new Error("CodeArts sign-in returned no account id");
    await upsertAccount(stored, this.env, { activate: !this.state.activeId, site: key });
    this.sessions.delete(id);
    this.state = await loadAccounts(this.env);
    this.invalidateModels();
    return { ...stored, id, site: key };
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
    // Same lock as chat: a usage read and a chat can otherwise both rotate the
    // STS refresh token and mark the account as signed out upstream.
    await this.refreshIfNeeded(session);
    try {
      return await this.withEgress(() => session.hooks.auth.usage(async () => session.auth));
    } catch (error) {
      return { error: error?.message || "usage is unknown" };
    }
  }

  /**
   * The plugin's `auth.refresh` rotates the credential unconditionally, and a
   * Huawei Cloud STS refresh token is spent once — so renew only when the
   * temporary credential is actually near its end, and serialise the renewal
   * across processes so two Lanes cannot both spend the same token.
   */
  async refreshIfNeeded(session) {
    const target = session || (await this.activeSession());
    if (!target) return null;
    const expires = Number(target.auth?.expires) || 0;
    if (expires && expires - Date.now() > REFRESH_EARLY_MS) return target.auth;
    return crossProcessLock(path.join(dataDir(this.env), "codearts-refresh"), async () => {
      // Another process may have renewed while this one waited for the lock.
      this.state = await loadAccounts(this.env);
      const latest = this.state.accounts.find((item) => item.id === target.id);
      if (latest?.auth) target.auth = latest.auth;
      const current = Number(target.auth?.expires) || 0;
      if (current && current - Date.now() > REFRESH_EARLY_MS) return target.auth;
      // Under the egress guard like every other upstream call — the renewal
      // carries the account's refresh token and its DPoP key.
      return this.withEgress(() => super.refreshIfNeeded(target));
    });
  }

  /**
   * The plugin's loader signs each request with the account's temporary
   * credentials and already speaks OpenAI chat completions both ways (it
   * always streams upstream and folds the answer when the caller asked for
   * JSON). Only Lane's outbound redaction applies — `prepareChat` is
   * WorkBuddy's rewriting and would corrupt a CodeArts request.
   */
  async chat(body, { signal, accountId = "" } = {}) {
    const session = accountId ? await this.session(accountId) : await this.activeSession();
    if (!session) throw new Error("CodeArts is not signed in");
    await this.refreshIfNeeded(session);
    const loader = await this.loaderFor(session);
    const settings = await readSettings(this.baseEnv).catch(() => ({
      redactSecrets: true,
      redactPersonal: true,
      redactRules: undefined,
      redactAllowlist: [],
      redactCustom: []
    }));
    // Markers generated for THIS request only; a later response cannot
    // expand a token minted for another caller.
    const issuedSecrets = new Set();
    const rules = resolveRules(settings.redactRules, {
      secrets: settings.redactSecrets !== false,
      personal: settings.redactPersonal !== false
    });
    // CodeArts takes four roles and refuses anything else with a wording that
    // names none of them ("Message role cannot empty"), so OpenAI's `developer`
    // — which a client sends for the system prompt when it treats the model as
    // one that reasons — becomes `system` here. Before the redaction pass, so
    // that pass sees the shape actually sent.
    const roles = { ...body, messages: normalizeRoles(body.messages) };
    const outgoing = settings.redactSecrets !== false
      ? redactBody(roles, {
        vault: this.secrets,
        issued: issuedSecrets,
        source: "codearts",
        rules,
        allowlist: settings.redactAllowlist,
        custom: settings.redactCustom
      })
      : roles;
    // CodeArts skips WorkBuddy's `prepareChat`, but not the one step that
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
        new Error(`CodeArts did not answer within ${CHAT_HEADERS_TIMEOUT_MS / 1000}s`),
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
    return restoreResponse(response, this.secrets, issuedSecrets, { source: "codearts" });
  }
}
