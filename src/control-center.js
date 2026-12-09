import { assertLoopbackHost, dataDir, gatewayBase } from "./config.js";
import { ProviderRouter } from "./provider-router.js";
import { allowedModels, modelGateCorrupt, restrictModels, setModelEnabled } from "./model-gate.js";
import { readState } from "./agents/store.js";
import { codexConfigPath, claudePaths } from "./agents/paths.js";
import { RequestJournal } from "./request-journal.js";
import { redactionFeed } from "./redaction-feed.js";
import { connectCodex, disconnectCodex, syncCodexCatalog } from "./agents/codex.js";
import {
  connectClaudeDesktop,
  disconnectClaudeDesktop,
  syncClaudeDesktop
} from "./agents/claude-desktop.js";
import { connectZcode, disconnectZcode, syncZcodeCatalog, zcodePaths } from "./agents/zcode.js";
import { connectVscode, disconnectVscode, syncVscodeCatalog, vscodePaths, vscodeStatus } from "./agents/vscode.js";
import {
  connectDsh,
  disconnectDsh,
  dshStatus,
  dshPatchPath,
  syncDshCatalog
} from "./agents/dsh.js";
import { installWindowsTask, uninstallWindowsTask, startupDir } from "./windows-task.js";
import { checkinOverview, forgetCheckinAccount, runCheckins, startCheckinScheduler, updateSettings } from "./checkin.js";
import { applyUpdate, autoUpdate, checkUpdates, listPlugins, rollbackPlugin, stageUpdate } from "./plugin-store.js";
import { summary as usageSummary, RANGES, billedRates, rangeStart, rangeEnd } from "./usage.js";
import { recordConsumption, requestSeries } from "./credit-ledger.js";
import * as mcpServers from "./mcp-servers.js";
import * as mcpDeploy from "./mcp-deploy.js";
import * as skills from "./skills.js";
import { freeAllowance } from "./free-window.js";
import { testMcpServer } from "./mcp-test.js";
import { crossProcessLock } from "./accounts.js";
import { protectionDegraded } from "./secure-auth.js";
import fs from "node:fs/promises";
import path from "node:path";

export function createControlCenter({
  env = process.env,
  port = 3426,
  host = "127.0.0.1",
  onSignIn = () => {},
  checkins = false,
  // A secondary window attached to a gateway another Lane owns: its journal
  // follows the owner's file instead of serving the snapshot from start-up.
  shared = false
} = {}) {
  // The control center is reachable over the same loopback socket as the
  // data plane; never let it be constructed for a LAN address by accident.
  assertLoopbackHost(host);
  const root = dataDir(env);
  const journal = new RequestJournal({ dir: root, shared });
  const gateway = gatewayBase(host, port);
  let provider;
  // Keyed by site: the two builds sign in independently, and a pending
  // domestic sign-in must not answer an overseas request.
  const signInPending = new Map();
  let signInError = "";
  let scheduler = null;
  let pluginTimer = null;
  let pluginKickoff = null;
  // Set when the control is stopped; a scheduler that finishes mounting
  // afterwards must not start behind a control that is already gone.
  let disposed = false;
  let mounting = null;

  // The promise is what is memoized, not the result: callers that overlap
  // with init() must wait for one provider, not each build their own — two
  // instances race the same rotating refresh tokens, and the loser's write
  // leaves a dead token in accounts.json until the user signs in again.
  let providerLoading = null;
  const getProvider = () => {
    if (provider) return Promise.resolve(provider);
    providerLoading ??= new ProviderRouter({ env }).init()
      .then((instance) => {
        provider = instance;
        return instance;
      })
      .catch((error) => {
        // A failed init must not poison every later call: forget the
        // promise so the next caller tries again.
        providerLoading = null;
        throw error;
      });
    return providerLoading;
  };

  // WorkBuddy's usage hook is two billing calls, and both the window's status
  // poll and the usage view ask for it. Answer from a short-lived cache so a
  // foreground window costs one upstream read a minute instead of one every
  // 3 seconds, and a failing read is not retried on every poll either.
  //
  // The cache is keyed by account: switching the route must show the new
  // account's credits at once, not the previous account's until it expires.
  const USAGE_TTL_MS = 60_000;
  const USAGE_ERROR_TTL_MS = 15_000;
  const usageCache = new Map(); // id -> { at, ttl, value, refreshing }

  const readUsage = async (instance, id) => {
    try {
      // accountUsage() so a Trae billing-page "expired" does not light the
      // whole route account as logged out while its chat keeps working.
      const value = typeof instance.accountUsage === "function"
        ? await instance.accountUsage(id || undefined)
        : await instance.usage(id || undefined);
      // The account's own credit meter is the only source that covers every
      // provider. Record its delta as actual consumption, without turning a
      // token count into a made-up credit charge. A read-only window never
      // writes a second copy of the owner's ledger.
      if (id && !journal.shared) {
        recordConsumption({ env, accountId: id, usage: value }).catch(() => {});
      }
      return { at: Date.now(), ttl: USAGE_TTL_MS, value };
    } catch (error) {
      return { at: Date.now(), ttl: USAGE_ERROR_TTL_MS, value: { error: error?.message || "usage is unknown" } };
    }
  };

  // One read at a time per account: the status poll and the usage page can
  // want the same figure within the same seconds, and two parallel billing
  // reads are twice the wire time for the same answer.
  const refreshUsage = (instance, id) => {
    const hit = usageCache.get(id);
    if (hit?.refreshing) return hit.refreshing;
    // Capture the invalidation generation when the read starts. A request
    // that bills this account mid-flight bumps the generation while the read
    // is still carrying the pre-billing balance; that snapshot must not be
    // re-seeded with a fresh TTL when it lands, or the invalidation is lost
    // and the stale figure is served for another minute.
    const startedGen = hit?.gen ?? 0;
    const refreshing = readUsage(instance, id).then((entry) => {
      const current = usageCache.get(id);
      const stale = (current?.gen ?? startedGen) !== startedGen;
      usageCache.set(id, {
        ...entry,
        // Billed while reading: keep the figure on screen (stale-while-
        // revalidate) but leave the entry stale so the next poll revalidates.
        at: stale ? 0 : entry.at,
        ttl: stale ? 0 : entry.ttl,
        refreshing: null,
        gen: current?.gen ?? startedGen
      });
      return entry.value;
    });
    usageCache.set(id, { at: hit?.at ?? 0, ttl: 0, value: hit?.value ?? null, refreshing, gen: startedGen });
    return refreshing;
  };

  const cachedUsage = async (instance, accountId = "") => {
    // The route account is meant without an explicit id.
    const id = accountId || (await instance.activeId().catch(() => ""));
    const entry = usageCache.get(id);
    if (entry) {
      // Stale-while-revalidate, the shape the per-account cache already
      // uses: the quota card never blocks on a WorkBuddy round trip. A
      // chat's invalidation used to leave the 积分花费 page waiting seconds
      // for a fresh read; the last known figure answers at once and the
      // refresh runs behind the caller, landing on the next poll. A slot
      // still being read (nothing in it yet) joins that read.
      if (entry.value == null) return entry.refreshing;
      if (!entry.refreshing && Date.now() - entry.at >= entry.ttl) {
        refreshUsage(instance, id);
      }
      return entry.value;
    }
    return refreshUsage(instance, id);
  };
  // A finished request spends credits upstream, so the figure it just moved
  // is stale the moment it lands — stale, not dropped: the last known
  // balance answers the 积分花费 card at once while the revalidate runs
  // behind the poll, where a chat followed by a page visit used to wait
  // seconds on a fresh billing read.
  // The per-account read also feeds the accounts list's credits chip and
  // the international Free plan's allowance, which lives on that account
  // even while another account is the route. It is read per its own id —
  // a network round trip — and cached longer: a balance moves slowly, and
  // the list holds several accounts.
  const FREE_TTL_MS = 5 * 60_000;
  // Stale-while-revalidate, deliberately: neither the usage route nor the
  // status poll may block on a WorkBuddy round trip - the first visit would
  // render seconds late. A cached value answers at once and the refresh runs
  // behind; the card appears on the next poll. A never-fetched account
  // answers null once.
  //
  // Keyed by account: two accounts hold different balances, and a single
  // slot would hand the second one the first one's figures for five minutes
  // after a switch.
  const freeUsageCache = new Map();
  const cachedAccountUsage = (instance, id) => {
    const key = String(id || "");
    const entry = freeUsageCache.get(key);
    const now = Date.now();
    if (entry && now - entry.at < FREE_TTL_MS) return Promise.resolve(entry.value);
    if (!entry?.refreshing) {
      // Same generation guard as usageCache: a read carrying the pre-billing
      // balance must not hand a fresh 5-minute TTL to an entry that was
      // invalidated while the read was in flight.
      const startedGen = entry?.gen ?? 0;
      freeUsageCache.set(key, { at: entry?.at ?? 0, value: entry?.value ?? null, refreshing: true, gen: startedGen });
      const land = (value) => {
        const current = freeUsageCache.get(key);
        const stale = (current?.gen ?? startedGen) !== startedGen;
        freeUsageCache.set(key, {
          at: stale ? 0 : Date.now(),
          value,
          gen: current?.gen ?? startedGen
        });
      };
      // A Trae account's billing read can say "expired" while its chat keeps
      // working; the chip must not claim the whole account is logged out
      // over a billing-page hiccup, so the read goes through accountUsage().
      const read = typeof instance.accountUsage === "function"
        ? instance.accountUsage(id)
        : instance.usage(id);
      read
        .then((value) => land(value))
        .catch(() => land({ error: "usage is unknown" }));
    }
    return Promise.resolve(freeUsageCache.get(key)?.value ?? null);
  };

  // Every account row in the status snapshot carries its own credits, read
  // through the same stale-while-revalidate cache the usage route's free
  // allowance uses: the accounts list answers from cache at once, a
  // never-fetched account shows nothing once, and the figures fill in on
  // the next poll without anyone waiting on a billing round trip.
  const withCredits = async (instance, accounts) => {
    return Promise.all(accounts.map(async (account) => ({
      ...account,
      credits: await cachedAccountUsage(instance, account.id)
    })));
  };

  /**
   * The free-model allowance belongs to WorkBuddy's Free plan, not to one
   * account: every signed-in account declares the same `notModels`, and the
   * day's traffic is routed through whichever account happens to be active.
   * Lane used to count only the international account's rows, so the card
   * showed "0 今日请求" whenever a domestic account was the route — the usual
   * case. Read the credit window from any account that declares one (the
   * international build is preferred, as the card was written for its Free
   * plan), but count free-model traffic over the whole journal, which is what
   * "今日请求 / 本机累计" means. The same report feeds the model list, so an
   * exhausted allowance names its real reset time there too.
   *
   * `routeId` is the account carrying requests, and it decides which
   * allowance the model list reflects: the state must follow the route
   * account and nothing else. Each account's model list shows THAT account's
   * allowance; a Trae account has no free-model allowance, so it gets null
   * (the model list then reads "可用" for everything) rather than leaking a
   * WorkBuddy account's exhausted state into it.
   */
  const freeReportFor = async (instance, rows, accounts = null, routeId = null) => {
    try {
      const list = Array.isArray(accounts) ? accounts : await instance.accounts();
      if (!list.length) return null;
      const route = routeId ? list.find((item) => item.id === routeId) : null;
      // A route id that no longer names an account must not silently fall
      // back to another account: that is how a switched-away account's
      // exhausted free models kept showing on the new account.
      if (routeId && !route) return null;
      // The route account alone decides. Without an explicit route (the usage
      // page calling for the whole journal) try each WorkBuddy account until
      // one actually declares a Free plan; picking the first non-Trae account
      // could hide the free card whenever that account was paid.
      const candidates = route
        ? [route]
        : list.filter((item) => item.provider === "workbuddy");
      for (const source of candidates) {
        const usage = await cachedAccountUsage(instance, source.id);
        const report = freeAllowance(usage, rows, { accountId: source.id });
        if (report) return report;
      }
      return null;
    } catch {
      return null;
    }
  };

  // A finished request spends credits upstream, so the figures it just moved
  // are stale the moment it lands. Stale, not dropped: the caches'
  // stale-while-revalidate shape keeps the last known balance on screen
  // while the revalidate runs behind the poll — dropping an entry here
  // would blank the quota card and the account's chip behind a fresh read.
  // Only the billed account's balance moved; the others' did not, so a
  // request names the account it billed (a check-in run over every account
  // marks all of them).
  const invalidateUsage = (accountId = "") => {
    for (const entry of usageCache.values()) entry.ttl = 0;
    // Bump the generation so a read already in flight cannot re-seed an entry
    // with a fresh TTL when it lands with the pre-billing balance.
    for (const entry of usageCache.values()) entry.gen = (entry.gen ?? 0) + 1;
    if (accountId) {
      const entry = freeUsageCache.get(String(accountId));
      if (entry) {
        entry.at = 0;
        entry.gen = (entry.gen ?? 0) + 1;
      }
    } else {
      for (const entry of freeUsageCache.values()) entry.at = 0;
      for (const entry of freeUsageCache.values()) entry.gen = (entry.gen ?? 0) + 1;
    }
  };
  // Switching, switching off or removing the route invalidates every entry:
  // the figure that matters is always the current account's.
  const forgetUsage = () => {
    usageCache.clear();
    freeUsageCache.clear();
  };

  // Only the process that owns the gateway runs the daily check-in; a
  // second Lane window attaches to it instead of claiming twice.
  if (checkins) {
    mounting = getProvider()
      .then((instance) => {
        // stop() can overtake this mount when a gateway start fails on its
        // listen call: the scheduler must not come up behind a control
        // that is already gone.
        if (!disposed) {
          scheduler = startCheckinScheduler({ provider: instance, env });
        }
      })
      .catch(() => {});

    // The plugin updater's opt-in path: check on startup and every six hours.
    // It only installs releases whose host/path surface is unchanged; one with
    // new endpoints is left staged for the user to review.
    const runPluginAuto = async () => {
      if (disposed) return;
      const result = await autoUpdate(env).catch(() => ({ results: [] }));
      if (result.results?.some((item) => item.action === "updated")) {
        const instance = await getProvider().catch(() => null);
        instance?.reloadPlugins?.();
      }
    };
    pluginKickoff = setTimeout(runPluginAuto, 60_000);
    pluginKickoff.unref?.();
    pluginTimer = setInterval(runPluginAuto, 6 * 60 * 60 * 1000);
    pluginTimer.unref?.();
  }

  const activeAccount = async (instance) => {
    const id = await instance.activeId();
    return (await instance.accounts()).find((account) => account.id === id) || null;
  };

  const applyConnect = async (agent, options) => {
    const target = options.gateway || gateway;
    if (agent === "codex") {
      const instance = await getProvider();
      return connectCodex({
        env,
        gateway: target,
        providerModels: () => instance.listModels()
      });
    }
    if (agent === "claude-desktop") {
      return connectClaudeDesktop({ env, gateway: target });
    }
    if (agent === "zcode") {
      const instance = await getProvider();
      return connectZcode({
        env,
        gateway: target,
        providerModels: () => instance.listModels()
      });
    }
    if (agent === "vscode") {
      const instance = await getProvider();
      return connectVscode({
        env,
        gateway: target,
        providerModels: () => instance.listModels()
      });
    }
    if (agent === "dsh") {
      const instance = await getProvider();
      return connectDsh({
        env,
        gateway: target,
        providerModels: () => instance.listModels()
      });
    }
    throw new Error(`unknown agent: ${agent}`);
  };

  const applyDisconnect = async (agent) => {
    if (agent === "codex") return disconnectCodex({ env });
    if (agent === "claude-desktop") return disconnectClaudeDesktop({ env });
    if (agent === "zcode") return disconnectZcode({ env });
    if (agent === "vscode") return disconnectVscode({ env });
    if (agent === "dsh") return disconnectDsh({ env });
    throw new Error(`unknown agent: ${agent}`);
  };

  // Every wiring change reads, edits and rewrites the one wiring.json; two
  // changes at once (each agent's toggle clicked in quick succession) would
  // have the second read the state before the first wrote it, and the file
  // would remember only one of them. The in-process queue covers the gateway;
  // the cross-process lock covers `lane connect` in another terminal doing
  // the same read-edit-write against the same file.
  let wiringQueue = Promise.resolve();
  const serializeWiring = (task) => {
    const next = wiringQueue.then(() => crossProcessLock(
      path.join(dataDir(env), "agents-wiring"),
      task,
      { waitMs: 30_000 }
    ), task);
    wiringQueue = next.catch(() => {});
    return next;
  };

  return {
    journal,

    // The 脱敏 page's read side. The snapshot is masked only; revealing an
    // original is deliberately local-only (IPC) and never a control-plane
    // route, because plaintext must not cross a socket.
    redactionFeed: () => redactionFeed.state(),

    revealRedaction: (id) => redactionFeed.reveal(id),

    invalidateUsage,

    /**
     * One account's credit meter, through the same stale-while-revalidate
     * cache the status card uses. Exposed for callers that hold an account
     * list without the figures attached (the 问答 panel's balance tool).
     */
    accountUsage: async (id) => {
      const instance = await getProvider();
      return cachedAccountUsage(instance, id);
    },

    async status() {
      const instance = await getProvider();
      // The status snapshot carries fields that need no network (accounts,
      // wiring, autostart); a catalogue the upstream cannot serve right now
      // must not take those down with it — and must not take the catalogue
      // Codex already has down either: syncing an empty list would wipe
      // lane-models.json for as long as the outage lasts.
      //
      // The page renders the FULL catalogue with a per-row 添加 switch, while
      // every agent-facing path serves only the allowed models. Both are plain
      // data: a function in this object would break the IPC structured clone
      // and leave the window with no snapshot at all.
      // A provider whose account store cannot be read answers with an empty
      // pool, which would look like a real catalogue of nothing. Distinguish
      // it: no catalogue at all (null), so the sync below keeps the files the
      // agents already have instead of clearing them, and the page can say
      // why the list is missing.
      const accountsReadable = typeof instance.accountsReadable === "function"
        ? await instance.accountsReadable().catch(() => true)
        : true;
      const catalogue = !accountsReadable
        ? null
        : await (typeof instance.catalogue === "function"
          ? instance.catalogue()
          : instance.listModels()).catch(() => null);
      const allowed = await allowedModels(env);
      const models = Array.isArray(catalogue) ? await restrictModels(catalogue, env) : catalogue;
      const gateCorrupt = await modelGateCorrupt(env);
      // Plain data only: an `enabled(id)` function here would break the IPC
      // structured clone and leave the window with no snapshot at all. Keys
      // are `provider:id` for new entries; a legacy bare id matches both
      // providers until that row is changed.
      const enabledKeys = [...allowed];
      const enabledIds = Array.isArray(catalogue)
        ? catalogue
          .filter((model) => {
            const id = String(model?.id || "");
            const provider = String(model?.owned_by || model?.provider || "workbuddy");
            return id && (allowed.has(id) || allowed.has(`${provider}:${id}`));
          })
          .map((model) => String(model.id))
        : [];
      // A truncated wiring.json is one agent-wiring file gone wrong; the
      // accounts, activity and models it must not take down with it.
      let state = {};
      try {
        state = await readState(env);
      } catch {}
      // Both clients keep the catalogue in a file of their own, so both are
      // refreshed from the account the gateway is actually routing to: a
      // switch between sites changes the list behind an unchanged URL. An
      // empty list is a real state once every model has been removed, so it
      // must clear the files too; only a failed catalogue (null) is skipped.
      if (Array.isArray(models)) {
        await syncCodexCatalog({ env, models }).catch(() => {});
        await syncClaudeDesktop({ env, gateway }).catch(() => {});
        await syncZcodeCatalog({ env, models }).catch(() => {});
        await syncVscodeCatalog({ env, models }).catch(() => {});
        await syncDshCatalog({ env, gateway, providerModels: () => models }).catch(() => {});
      }
      let signedIn = false;
      try {
        signedIn = await instance.signedIn();
      } catch {}
      const account = await activeAccount(instance);
      const accountList = await instance.accounts().catch(() => []);
      // The model page needs the free-allowance state of the account that
      // actually carries the requests: an exhausted free model names its real
      // reset time there, and the state follows the route account instead of
      // always reading one global overseas account. Trae accounts have no
      // free-model allowance, so that report is null for them.
      let freeReport = await freeReportFor(instance, journal.list(), accountList, account?.id);
      let usage = null;
      if (signedIn) {
        try {
          usage = await cachedUsage(instance);
        } catch {
          usage = { error: "usage is unknown" };
        }
      }
      // The per-account cache is stale-while-revalidate and answers null on
      // its very first read. The active account's usage was just read above;
      // use it rather than showing an empty model page until the background
      // refresh lands. This is also what makes a refused model visible on the
      // first poll after the refusal.
      if (!freeReport && usage && !usage.error && account) {
        freeReport = freeAllowance(usage, journal.list(), { accountId: account.id });
      }
      let autostart = false;
      try {
        const startup = startupDir(env);
        await Promise.any([
          fs.access(path.join(startup, "Lane Gateway.lnk")),
          fs.access(path.join(startup, "Lane.lnk"))
        ]);
        autostart = true;
      } catch {}
      return {
        gateway,
        dataDir: root,
        signedIn,
        account: account?.label || "",
        accountId: account?.id || "",
        domain: account?.domain || "",
        expiresAt: account?.expiresAt || null,
        accounts: await withCredits(instance, accountList),
        activeId: await instance.activeId(),
        checkin: await checkinOverview(instance, env).catch(() => null),
        usage,
        freeAllowance: freeReport,
        // `models` is the agent-facing list (added models only); `catalogue`
        // is the full upstream list the page draws its 添加 switches from, and
        // `modelGate.enabledIds` says which of those the user has added. No
        // functions cross the IPC boundary: structuredClone would reject them
        // and the whole status call would fail.
        models,
        catalogue: Array.isArray(catalogue) ? catalogue : [],
        // The account store could not be read: the model list is missing for
        // that reason, not because the pool is empty. The page says so
        // instead of drawing an empty catalogue.
        providerUnavailable: !accountsReadable,
        modelGate: { gated: true, enabledIds, enabledKeys, corrupt: gateCorrupt },
        // Which hosts the vendored plugins actually reached, and whether the
        // outbound guard is recording only or refusing. This is the evidence a
        // user reviews before switching the guard to "enforce".
        egress: typeof instance.egressReport === "function"
          ? instance.egressReport()
          : { mode: "off", hosts: [] },
        agents: {
          codex: {
            connected: Boolean(state.lane?.connected),
            configPath: codexConfigPath(env)
          },
          claudeDesktop: {
            connected: Boolean(state["claude-desktop"]?.connected),
            modeConfig: claudePaths(env).modeConfig
          },
          zcode: {
            connected: Boolean(state.zcode?.connected),
            configPath: zcodePaths(env).config
          },
          vscode: await vscodeStatus({ env }).catch(() => ({
            connected: false,
            configPath: vscodePaths(env).models,
            installed: false
          })),
          dsh: await dshStatus({ env }).catch(() => ({
            connected: false,
            configPath: dshPatchPath(env),
            installed: false
          }))
        },
        autostart,
        credentialProtection: protectionDegraded(),
        signInPending: signInPending.size > 0,
        signInError,
        recent: journal.recent(),
        // The cache-stall runs, judged in here over the journal's own rows:
        // the page's twelve-row window clips a longer run and cannot group by
        // conversation at all. Empty when nothing is stalled, which is the
        // usual answer.
        stalled: journal.stalled(),
        // One entry per conversation whose newest request is still in a
        // stalled run — the alarm's own input, so a conversation that has
        // recovered stops alarming instead of keeping its history red.
        stallAlarms: journal.stallAlarms(),
        // Counted over the whole journal: the recent window alone hides old
        // history behind a busy day's traffic.
        clearableHistory: journal.countBeforeToday()
      };
    },

    /**
     * The active cache-stall alarms, provider-free and cheap enough for the
     * desktop watcher to poll while the window sits in the tray.
     */
    stallAlarms() {
      return journal.stallAlarms();
    },

    async accounts() {
      const instance = await getProvider();
      const list = await instance.accounts();
      return {
        // Each row carries its own credits, exactly as the status snapshot's
        // rows do. The 问答 panel's lane_balance read `item.credits` off this
        // list and always found none, so it answered "额度不可用" for every
        // account; only the test stub happened to supply the figure.
        accounts: await withCredits(instance, list),
        activeId: await instance.activeId()
      };
    },

    /**
     * The two vendored plugins and their local installation state. This is a
     * local read only; checking npm is a separate, explicit action.
     */
    async plugins() {
      return listPlugins(env);
    },

    async pluginCheck() {
      return checkUpdates(env);
    },

    async pluginStage(key) {
      // The plugin directories and the wiring state are shared with the
      // owner: a reader stages through the owner, which also reloads its own
      // providers — a local apply would leave the owner serving the old
      // module while both UIs claimed the update had landed.
      if (journal.shared) throw new Error("只读窗口不能更新插件");
      return stageUpdate(key, env);
    },

    async pluginApply(key) {
      if (journal.shared) throw new Error("只读窗口不能更新插件");
      const info = await applyUpdate(key, env);
      // The providers keep plugin factories and sessions in memory; without
      // this the old module would keep serving until the next restart.
      const instance = await getProvider();
      instance.reloadPlugins?.();
      return info;
    },

    async pluginRollback(key) {
      if (journal.shared) throw new Error("只读窗口不能更新插件");
      const info = await rollbackPlugin(key, env);
      const instance = await getProvider();
      instance.reloadPlugins?.();
      return info;
    },

    /**
     * Signing in always adds an account: an existing one is refreshed, a new
     * one joins the list. It becomes the route only when nothing else is.
     */
    async signIn(options = {}) {
      const site = ["workbuddy-ai", "trae-cn", "trae-global", "qoder", "qoder-cn", "codearts", "codearts-intl", "kiro", "agy-cli", "raccoon"].includes(options.site)
        ? options.site
        : "workbuddy";
      // Kiro asks which way to sign in before it opens a page, and an IAM
      // Identity Center sign-in asks for the organization's Start URL and
      // region too. The answers travel with the request; a caller that sends
      // none gets Kiro's own portal, which needs none. agy-cli asks nothing
      // before its Google sign-in; its second method adds another account.
      // Raccoon's second method reads the desktop client's own sign-in.
      const inputs = site === "kiro"
        ? {
          loginMethod: options.loginMethod || options.method || "",
          startUrl: options.startUrl || "",
          region: options.region || ""
        }
        : site === "agy-cli"
          ? { addAccount: options.addAccount === true || options.method === "add" }
          : site === "raccoon"
            ? { desktop: options.desktop === true || options.method === "desktop" }
            : {};
      // agy-cli's Google sign-in is a code flow: the first call returns the
      // URL and leaves the plugin waiting; the window sends the code back
      // here in a second call. The pending entry keeps the live result.
      if (options.code && site === "agy-cli") {
        const waiting = signInPending.get(site);
        if (!waiting?.result) throw new Error("没有等待验证码的 agy 登录");
        const auth = await waiting.result.callback(String(options.code));
        if (auth?.type !== "success") {
          signInError = auth?.error || "agy-cli sign-in failed";
          throw new Error(signInError);
        }
        const account = await waiting.instance.finishSignIn(waiting.result, site, auth);
        clearTimeout(waiting.pendingTimeout);
        if (signInPending.get(site) === waiting) signInPending.delete(site);
        onSignIn(null, null);
        return { pending: true, done: true, url: "", site, account: account?.id || "" };
      }
      // One sign-in per site, and the slot is taken before the first await:
      // the old check-then-set let two clicks start two browser flows, and the
      // first flow's finally then cleared the slot while the second was still
      // pending. A second caller waits for the flow already in progress and
      // gets the same URL instead of starting another.
      const pending = signInPending.get(site);
      if (pending) {
        const result = await pending.promise.catch(() => null);
        if (!result) throw new Error(signInError || "sign-in failed");
        return { pending: true, url: result.url || "", site, instructions: result.instructions || "" };
      }
      let resolveEntry;
      const entry = { result: null };
      entry.promise = new Promise((resolve) => { resolveEntry = resolve; });
      const settle = (value) => {
        entry.result = value;
        resolveEntry(value);
      };
      signInPending.set(site, entry);
      // WorkBuddy's plugin polls for at most five minutes and Qoder's for
      // fifteen; the slot is held a little past the longest of them. A user
      // who never finishes the browser round trip would otherwise leave this
      // site's sign-in slot occupied until Lane restarts. The timer deletes
      // only its own entry: an older flow must not clear a newer one.
      const pendingTimeout = setTimeout(() => {
        if (signInPending.get(site) === entry) signInPending.delete(site);
      }, 16 * 60 * 1000);
      pendingTimeout.unref?.();
      let instance;
      let result;
      try {
        instance = await getProvider();
        entry.instance = instance;
        result = await instance.authorize(site, inputs);
      } catch (error) {
        settle(null);
        clearTimeout(pendingTimeout);
        if (signInPending.get(site) === entry) signInPending.delete(site);
        signInError = error?.message || "sign-in failed";
        throw error;
      }
      // A provider that answers without a callback cannot complete the flow;
      // release the slot instead of holding it for the 16-minute timer.
      if (!result || typeof result.callback !== "function") {
        settle(null);
        clearTimeout(pendingTimeout);
        if (signInPending.get(site) === entry) signInPending.delete(site);
        signInError = "sign-in returned no callback";
        throw new Error("登录没有返回可用的回调");
      }
      settle(result);
      signInError = "";
      entry.pendingTimeout = pendingTimeout;
      // agy-cli's Google sign-in waits for a code the page shows; the window
      // sends it back through signIn({site:"agy-cli", code}). Do not start the
      // callback here: it would reject with no code and end agy's login.
      if (result.method === "code") {
        return { pending: true, url: result.url || "", site, instructions: result.instructions || "", code: true };
      }
      // No event is sent for the start: the window that asked for the sign-in
      // already opens the URL from this call's return value, and an event
      // here would read as "signed in" before the browser is even open.
      result.callback()
        .then(async (auth) => {
          if (auth?.type !== "success") throw new Error(auth?.error || "sign-in failed");
          // The outcome is handed over rather than waited for again inside
          // finishSignIn: the plugin's callback polls a token endpoint that
          // a second call with the same state need not answer.
          return instance.finishSignIn(result, site, auth);
        })
        // A fresh sign-in makes yesterday's "expired" check-in record wrong:
        // clear it and try today's claim once, so the account does not sit on
        // a 30-minute retry timer with a token that has just been replaced.
        .then(async (account) => {
          if (account?.id) {
            await forgetCheckinAccount(account.id, env).catch(() => {});
            await runCheckins({ provider: instance, env, only: [account.id] }).catch(() => {});
          }
        })
        // The window refreshes its status on this second call; the account
        // itself is read from that status, so only clear the error here.
        .then(() => { onSignIn(null, null); })
        .catch((error) => {
          signInError = error?.message || "sign-in failed";
          // Both the window and the log get it: a sign-in that never lands
          // is otherwise a toast nobody can read afterwards.
          console.error(`sign-in (${site}) failed: ${signInError}`);
          onSignIn(null, error);
        })
        .finally(() => {
          clearTimeout(pendingTimeout);
          if (signInPending.get(site) === entry) signInPending.delete(site);
        });
      return { pending: true, url: result.url || "", site, instructions: result.instructions || "" };
    },

    async activate(id) {
      const instance = await getProvider();
      const account = await instance.activate(id);
      forgetUsage();
      // The catalogue belongs to the account now in force, and both clients
      // keep a copy in files of their own: refresh them at the switch, not
      // whenever the window next polls. allSettled rather than all - one
      // client's write failing must not cancel the other's, and neither may
      // fail the switch itself. listModels() is already the allowed subset.
      await this.syncCatalogs(instance);
      return account;
    },

    /** Rewrites the Codex, ZCode and VS Code catalogues from the allowed model list. */
    async syncCatalogs(instance = null) {
      const target = instance || (await getProvider());
      await target.listModels()
        .then((models) => (Array.isArray(models)
          ? Promise.allSettled([
            syncCodexCatalog({ env, models }),
            syncClaudeDesktop({ env, gateway }),
            syncZcodeCatalog({ env, models }),
            syncVscodeCatalog({ env, models }),
            syncDshCatalog({ env, gateway, providerModels: () => models })
          ])
          : null))
        .catch(() => {});
    },    /**
     * The per-model 添加/移除 switch. Nothing is served until the user adds
     * it, so this is the only way a model becomes visible to an agent.
     */
    async setModelEnabled(id, enabled, provider = "") {
      const instance = await getProvider();
      await setModelEnabled(id, enabled, env, provider);
      // No account switch here: rewriting the two catalogue files is enough,
      // and activate() would also move the route's last-used stamp.
      await this.syncCatalogs(instance);
      return { ok: true, id, provider, enabled: Boolean(enabled) };
    },

    async setEnabled(id, enabled) {
      const instance = await getProvider();
      const account = await instance.setEnabled(id, enabled);
      forgetUsage();
      return account;
    },

    /**
     * Takes an account in or out of the model pool without touching its
     * sign-in or its check-in. The merged catalogue changes, so the agent
     * files are rewritten too.
     */
    async setRoutable(id, routable) {
      const instance = await getProvider();
      const account = await instance.setRoutable(id, routable);
      forgetUsage();
      await this.syncCatalogs(instance);
      return account;
    },

    async removeAccount(id) {
      const instance = await getProvider();
      const result = await instance.forget(id);
      forgetUsage();
      return result;
    },

    // Kept for the old single-account UI: it removes whichever account the
    // route points at.
    async signOut() {
      const instance = await getProvider();
      const id = await instance.activeId();
      if (!id) return { ok: true, removed: false };
      await instance.forget(id);
      return { ok: true, removed: true, activeId: await instance.activeId() };
    },

    async checkin(id = "") {
      // A forced check-in writes the shared journal and re-runs the owner's
      // scheduler's work: a reader forwards this to the owner like every
      // other write instead of double-running it.
      if (journal.shared) throw new Error("只读窗口不能代签到");
      const instance = await getProvider();
      const run = await runCheckins({
        provider: instance,
        env,
        force: true,
        only: id ? [id] : null
      });
      // A check-in tops the balance up, so the old figure must not linger.
      // A single account's run invalidates just that account; a run over
      // every account (no id) drops all of them.
      invalidateUsage(id);
      return { ...run, overview: await checkinOverview(instance, env) };
    },

    async checkinSettings(patch) {
      // Settings are one file shared with the owner's window; a reader edits
      // them through the owner, never in place.
      if (journal.shared) throw new Error("只读窗口不能修改签到设置");
      const settings = await updateSettings(patch, env);
      return { settings };
    },

    async checkinOverview() {
      const instance = await getProvider();
      return checkinOverview(instance, env);
    },

    // `options.gateway` overrides the address this control center was built
    // with: the settings page saves a new port while the running gateway
    // still owns the old one, and the wirings it rewrites must carry the
    // address the gateway will listen on after the restart, not the one it
    // listens on now.
    async connect(agent, options = {}) {
      return serializeWiring(() => applyConnect(agent, options));
    },

    async disconnect(agent) {
      return serializeWiring(() => applyDisconnect(agent));
    },

    async autostart(enabled, options = {}) {
      if (!enabled) return uninstallWindowsTask({ env });
      // Even callers inside Lane only get to change the pieces the UI owns;
      // node/script/env are not part of the public option shape.
      const safe = {};
      if (typeof options.desktopExe === "string" && options.desktopExe) safe.desktopExe = options.desktopExe;
      if (Number.isInteger(options.port) && options.port >= 1 && options.port <= 65535) safe.port = options.port;
      await installWindowsTask({ env, port, ...safe });
      return { enabled };
    },

    activity() {
      return journal.list();
    },

    // Only the owner's journal may be rewritten; a shared window's clear
    // request reaches the owner's gateway over the loopback, so this is
    // simply refused on a reader.
    clearHistory(ids = null) {
      if (journal.shared) throw new Error("只读窗口不能清除历史记录");
      return Array.isArray(ids) ? journal.removeByIds(ids) : journal.clearBeforeToday();
    },

    // The models table is an aggregate over the selected range, so deleting
    // one row deletes that model's rows from that range only. The range key
    // is validated against the same list `usage` uses, so an unknown value
    // cannot widen the deletion to the whole journal.
    clearModel(model, range = "today") {
      if (journal.shared) throw new Error("只读窗口不能清除历史记录");
      const wanted = String(model || "").trim();
      const key = RANGES.some((item) => item.key === range) ? range : "today";
      if (!wanted) return { removed: 0, model: wanted, range: key };
      const removed = journal.removeByModel(wanted, { since: rangeStart(key), until: rangeEnd() });
      return { removed, model: wanted, range: key };
    },

    // ---- MCP & skills -------------------------------------------------------
    // Writes reach the user's own client configurations, so a read-only
    // follower refuses them the same way it refuses journal writes.
    mcpServers() {
      return mcpServers.readServers(env);
    },

    async mcpUpsert(server) {
      if (journal.shared) throw new Error("只读窗口不能管理 MCP");
      const saved = await mcpServers.upsertServer(server, env);
      const report = await mcpDeploy.deployRegistry(env);
      return { server: saved, report };
    },

    // Tests the server as the registry holds it — the entry the clients were
    // given, not a hypothetical one — so what passes here is what they run.
    async mcpTest(name) {
      if (journal.shared) throw new Error("只读窗口不能管理 MCP");
      const server = (await mcpServers.readServers(env)).find((s) => s.name === name);
      if (!server) throw Object.assign(new Error("没有这个 MCP 服务"), { status: 404 });
      return testMcpServer(server, { env });
    },

    async mcpRemove(name) {
      if (journal.shared) throw new Error("只读窗口不能管理 MCP");
      const had = await mcpServers.removeServer(name, env);
      const report = await mcpDeploy.deployRegistry(env);
      return { removed: Boolean(had), report };
    },

    async mcpToggle(name, off) {
      if (journal.shared) throw new Error("只读窗口不能管理 MCP");
      const row = await mcpServers.setServerEnabled(name, off, env);
      const report = await mcpDeploy.deployRegistry(env);
      return { server: row, report };
    },

    async mcpSetAgents(name, agents) {
      if (journal.shared) throw new Error("只读窗口不能管理 MCP");
      const row = await mcpServers.setServerAgents(name, agents, env);
      const report = await mcpDeploy.deployRegistry(env);
      return { server: row, report };
    },

    mcpTargets() {
      return mcpDeploy.targets(env);
    },

    async skillsList() {
      // The built-in skills are copied into the library on first read, so the
      // page shows them exactly like imported ones (with a green "builtin"
      // marker added here; the skill folder itself stays a normal folder).
      await skills.ensureBuiltins(env);
      const rows = await skills.listLibrary(env);
      return rows
        .map((row) => ({ ...row, builtin: skills.isBuiltinSkill(row.name) }))
        .sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
    },

    async skillsImport(sourceDir) {
      if (journal.shared) throw new Error("只读窗口不能管理技能");
      return skills.importFrom(sourceDir, env);
    },

    async skillsRemove(name) {
      if (journal.shared) throw new Error("只读窗口不能管理技能");
      if (skills.isBuiltinSkill(name)) {
        throw Object.assign(new Error("内置技能不能删除"), { status: 400 });
      }
      return skills.removeFromLibrary(name, env);
    },

    async skillsInstall(name, agent) {
      if (journal.shared) throw new Error("只读窗口不能管理技能");
      await skills.ensureBuiltins(env);
      return skills.installTo(name, agent, env);
    },

    async skillsUninstall(name, agent) {
      if (journal.shared) throw new Error("只读窗口不能管理技能");
      return skills.uninstallFrom(name, agent, env);
    },


    /**
     * Token and credit totals for the usage view. Billed credits come from
     * the upstream's own `credit` report; the token formula costs only the
     * rows that predate it, as clearly separate estimates. The account's own
     * credits, as WorkBuddy reports them, are a separate figure (`quota`) and
     * are not mixed in.
     */
    async usage(range = "today", accountId = "") {
      const instance = await getProvider();
      // Estimates are priced from what the upstream itself charged for each
      // model, read out of the journal — the catalogue's `rate` is a
      // relative multiple (×0.08), not a credits-per-million price, and
      // costing with it understated real charges by two orders of magnitude.
      // One read, used for both the prices and the rows: a shared window's
      // list() re-reads the file per call, and two calls could straddle the
      // owner's write between them.
      const rows = journal.list();
      const rates = billedRates(rows);
      const report = usageSummary(rows, {
        range: RANGES.some((item) => item.key === range) ? range : "today",
        rateFor: (id) => (rates.has(id) ? rates.get(id) : null)
      });
      report.ranges = RANGES.map(({ key, label, days }) => ({ key, label, days }));
      report.at = Date.now();
      // The trend counts requests per account per day. Every request names the
      // account that served it, so this is exact for every supplier and needs
      // no credit meter — some of them report no per-request charge.
      const consumptionAccounts = typeof instance.routableAccounts === "function"
        ? await instance.routableAccounts().catch(() => [])
        : (await instance.accounts().catch(() => [])).filter((account) => account.routable === true && account.enabled);
      report.accountRequests = requestSeries({
        accounts: consumptionAccounts,
        accountDays: report.accountDays,
        dates: report.series.map((item) => item.date)
      });
      // The account's own credits ride along as `quota`, so the page never
      // has to merge two payloads to draw one card. An explicit account lets
      // the card show any account's allowance, not only the route's.
      report.quota = await cachedUsage(instance, accountId).catch(() => null);
      report.quotaAccountId = accountId || await instance.activeId().catch(() => "");
      // The free-model card and the model list share one report, and it is
      // bound to the account carrying the requests: switching accounts
      // switches which free models are exhausted.
      const routeAccount = await activeAccount(instance).catch(() => null);
      report.freeAllowance = await freeReportFor(instance, rows, null, routeAccount?.id);
      if (!report.freeAllowance && report.quota && !report.quota.error && routeAccount) {
        report.freeAllowance = freeAllowance(report.quota, rows, { accountId: routeAccount.id });
      }
      return report;
    },

    async stop() {
      disposed = true;
      // The scheduler may still be mounting its provider; wait for that to
      // settle, then stop what actually mounted. Stopping an already-stopped
      // control is a no-op on every line.
      await mounting?.catch(() => {});
      scheduler?.stop();
      scheduler = null;
      if (pluginKickoff) clearTimeout(pluginKickoff);
      if (pluginTimer) clearInterval(pluginTimer);
      pluginKickoff = null;
      pluginTimer = null;
      // The journal's writes are debounced; a shutdown that skips the flush
      // loses the tail of the day's requests. Awaited so the CLI and the
      // desktop can let it land before the process goes.
      await journal.flush?.();
    }
  };
}
