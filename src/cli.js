import { createInterface } from "node:readline/promises";
import { createServer } from "./server.js";
import { DEFAULT_HOST, DEFAULT_PORT, assertLoopbackHost, dataDir, gatewayBase, parseAddress } from "./config.js";
import { claimOwnership, releaseOwnership } from "./owner.js";
import { crossProcessLock } from "./accounts.js";
import path from "node:path";
import { connectClaudeDesktop, disconnectClaudeDesktop } from "./agents/claude-desktop.js";
import { connectCodex, disconnectCodex } from "./agents/codex.js";
import { ProviderRouter } from "./provider-router.js";
import { connectZcode, disconnectZcode } from "./agents/zcode.js";
import { codexConfigPath } from "./agents/paths.js";
import { claudePaths } from "./agents/paths.js";
import { installWindowsTask, uninstallWindowsTask } from "./windows-task.js";
import { createControlCenter } from "./control-center.js";
import { checkinOverview, readCheckin, runCheckins, updateSettings } from "./checkin.js";

function usage() {
  console.log(`Usage:
  lane serve [--addr 127.0.0.1:3426]
  lane doctor
  lane connect claude-desktop [--addr 127.0.0.1:3426]
  lane disconnect claude-desktop
  lane connect codex [--addr 127.0.0.1:3426]
  lane disconnect codex
  lane connect zcode [--addr 127.0.0.1:3426]
  lane disconnect zcode
  lane autostart install [--addr 127.0.0.1:3426]
  lane autostart uninstall
  lane login [--site workbuddy|workbuddy-ai|trae-cn|trae-global|qoder|qoder-cn|codearts|codearts-intl|kiro|agy-cli|raccoon]
    [--method portal|builderid|enterprise] [--start-url <url>] [--region <region>]
    [--code <code>] [--add] [--desktop]
  lane logout
  lane accounts
  lane use <account>
  lane enable <account> | lane disable <account>
  lane forget <account>
  lane checkin [--all]
  lane checkin on | off
  lane checkin at <HH:MM>`);
}

function argValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : "";
}

// The --addr value lands in fetch URLs and is written into every agent's
// configuration file, so only hostname characters may enter the gateway
// from the command line — no whitespace, quotes, or shell punctuation.
function parseAddrArg(value) {
  const raw = value || `${DEFAULT_HOST}:${DEFAULT_PORT}`;
  if (!/^[\w.[\]:-]+$/.test(raw)) {
    throw new Error(`invalid --addr: ${raw}`);
  }
  const parsed = parseAddress(raw);
  assertLoopbackHost(parsed.host, "--addr");
  return parsed;
}

async function serve(args) {
  const { host, port } = parseAddrArg(argValue(args, "--addr"));
  const address = gatewayBase(host, port);
  // A second Lane on the same port would race the first for the journal and
  // the daily check-in; if one already owns the address, say so instead.
  try {
    const probe = await fetch(`${address}/healthz`, { signal: AbortSignal.timeout(1500) });
    const body = probe.ok ? await probe.json().catch(() => ({})) : {};
    if (body?.name === "lane") {
      console.error(`another Lane is already serving ${address}; quit it (tray → 退出) or pass --addr`);
      process.exitCode = 1;
      return;
    }
  } catch {}
  // The probe above only sees a gateway on this address; a desktop Lane on
  // another port owns the same data directory all the same, and two owners
  // would take turns overwriting each other's journal rows.
  const seat = await claimOwnership();
  if (!seat.claimed) {
    console.error(`another Lane process (pid ${seat.owner}) owns this data directory; quit it first (tray → 退出)`);
    process.exitCode = 1;
    return;
  }
  const provider = new ProviderRouter();
  // Registered from the moment the seat is ours: Ctrl+C during the network
  // init below used to take the default kill, leaving a stale seat and no
  // final flush. The stop itself guards on what exists so far.
  let control = null;
  let server = null;
  const stop = async () => {
    // Let the journal's final debounced write land before the process goes.
    await control?.stop?.();
    await releaseOwnership();
    await new Promise((resolve) => {
      server?.closeAllConnections?.();
      server?.close(() => resolve());
    });
    // A request that raced the stop scheduled one more debounced save after
    // the flush above; stop is idempotent, so it rides out here too.
    await control?.stop?.();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await provider.init();
  } catch (error) {
    await releaseOwnership();
    throw error;
  }
  control = createControlCenter({ port, host, checkins: true });
  server = createServer({ provider, control });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
  } catch (error) {
    await control.stop?.();
    await releaseOwnership();
    throw error;
  }
  console.log(`lane listening on ${address}`);
  console.log("provider: lane");
}

async function doctor() {
  const provider = await new ProviderRouter().init();
  const claude = claudePaths();
  console.log(JSON.stringify({
    ok: true,
    platform: process.platform,
    node: process.version,
    defaultAddress: `http://${DEFAULT_HOST}:${DEFAULT_PORT}`,
    signedIn: await provider.signedIn(),
    activeId: await provider.activeId(),
    accounts: await provider.accounts(),
    checkin: await checkinOverview(provider),
    claudeDesktop: {
      modeConfig: claude.modeConfig,
      profileConfig: claude.library
    },
    codex: {
      config: codexConfigPath()
    }
  }, null, 2));
}

async function login(options = {}) {
  const site = ["workbuddy-ai", "trae-cn", "trae-global", "qoder", "qoder-cn", "codearts", "codearts-intl", "kiro", "agy-cli", "raccoon"].includes(options.site) ? options.site : "workbuddy";
  const provider = new ProviderRouter();
  await provider.init();
  // Kiro asks which way to sign in before it opens a page: its portal (Google,
  // GitHub and the other Kiro methods), AWS Builder ID, or an organization's
  // IAM Identity Center — and the last needs the organization's Start URL and
  // region. The flags answer those; a login with none gets Kiro's portal.
  // agy-cli asks nothing before it starts: its Google sign-in opens a link and
  // then waits for the code that page shows, read here. Raccoon's second
  // method reads the local Raccoon client's own sign-in and opens no page.
  const inputs = site === "kiro"
    ? {
      loginMethod: options.method || "",
      startUrl: options.startUrl || "",
      region: options.region || ""
    }
    : site === "agy-cli"
      ? { addAccount: options.add === true || options.method === "add" }
      : site === "raccoon"
        ? { desktop: options.desktop === true || options.method === "desktop" }
        : {};
  const result = await provider.authorize(site, inputs);
  if (result.url) console.log(`Open this URL and sign in:\n${result.url}\n`);
  console.log(result.instructions || "Waiting for sign-in...");
  let auth;
  if (result.method === "code") {
    let code = options.code || "";
    if (!code) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        code = (await rl.question("Paste the code the sign-in page shows: ")).trim();
      } finally {
        rl.close();
      }
    }
    auth = await result.callback(code);
    if (auth?.type !== "success") throw new Error(auth?.error || "sign-in failed");
    auth = await provider.finishSignIn(result, site, auth);
  } else {
    auth = await provider.finishSignIn(result, site);
  }
  console.log(JSON.stringify({
    ok: true,
    account: auth.accountId,
    uid: auth.uid,
    id: auth.id,
    activeId: await provider.activeId()
  }, null, 2));
}

async function logout() {
  const provider = await new ProviderRouter().init();
  const id = await provider.activeId();
  if (!id) {
    console.log(JSON.stringify({ ok: true, signedOut: false, reason: "no account" }, null, 2));
    return;
  }
  await provider.forget(id);
  console.log(JSON.stringify({
    ok: true,
    signedOut: true,
    removed: id,
    activeId: await provider.activeId()
  }, null, 2));
}

async function accounts() {
  const provider = await new ProviderRouter().init();
  const list = await provider.accounts();
  const activeId = await provider.activeId();
  const checkin = await checkinOverview(provider);
  console.log(JSON.stringify({
    activeId,
    accounts: list.map((account) => ({
      ...account,
      active: account.id === activeId,
      checkin: checkin.accounts.find((item) => item.id === account.id) || null
    }))
  }, null, 2));
}

async function use(id) {
  if (!id) throw new Error("lane use <account>");
  const provider = await new ProviderRouter().init();
  const account = await provider.activate(matchAccount(await provider.accounts(), id));
  console.log(JSON.stringify({ ok: true, activeId: account.id, label: account.label }, null, 2));
}

async function toggle(id, enabled) {
  if (!id) throw new Error(`lane ${enabled ? "enable" : "disable"} <account>`);
  const provider = await new ProviderRouter().init();
  const account = await provider.setEnabled(matchAccount(await provider.accounts(), id), enabled);
  console.log(JSON.stringify({
    ok: true,
    account: account.id,
    label: account.label,
    enabled: account.enabled,
    activeId: await provider.activeId()
  }, null, 2));
}

async function forget(id) {
  if (!id) throw new Error("lane forget <account>");
  const provider = await new ProviderRouter().init();
  const result = await provider.forget(matchAccount(await provider.accounts(), id));
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
}

// An account can be named by its full id, its label, or a unique prefix.
function matchAccount(list, needle) {
  const wanted = String(needle).toLowerCase();
  const exact = list.find((account) => account.id.toLowerCase() === wanted);
  if (exact) return exact.id;
  const byLabel = list.filter((account) => account.label.toLowerCase() === wanted);
  if (byLabel.length === 1) return byLabel[0].id;
  const prefix = list.filter((account) => account.id.toLowerCase().startsWith(wanted));
  if (prefix.length === 1) return prefix[0].id;
  throw new Error(
    prefix.length > 1
      ? `account "${needle}" is ambiguous: ${prefix.map((item) => item.id).join(", ")}`
      : `unknown account: ${needle}`
  );
}

async function checkin(args) {
  const provider = await new ProviderRouter().init();
  const [action, value] = args;
  if (action === "on" || action === "off") {
    console.log(JSON.stringify(await updateSettings({ enabled: action === "on" }), null, 2));
    return;
  }
  if (action === "at") {
    const match = /^(\d{1,2}):(\d{2})$/.exec(value || "");
    if (!match) throw new Error("lane checkin at <HH:MM>");
    console.log(JSON.stringify(await updateSettings({
      hour: Number(match[1]),
      minute: Number(match[2])
    }), null, 2));
    return;
  }
  const run = await runCheckins({ provider, force: true });
  console.log(JSON.stringify({
    settings: (await readCheckin()).settings,
    results: run.results
  }, null, 2));
}

// A CLI connect edits the same wiring.json and client configs the gateway's
// own connect does; the lock is the one the control center holds, so the two
// cannot drop each other's read-modify-write.
const withWiringLock = (work) => crossProcessLock(
  path.join(dataDir(), "agents-wiring"),
  work,
  { waitMs: 30_000 }
);

async function main() {
  const args = process.argv.slice(2);
  const [command, target] = args;
  const gateway = parseAddrArg(argValue(args, "--addr"));
  if (command === "serve") return serve(args.slice(1));
  if (command === "doctor") return doctor();
  if (command === "connect" && target === "claude-desktop") {
    return withWiringLock(() => connectClaudeDesktop({ gateway: gatewayBase(gateway.host, gateway.port) }));
  }
  if (command === "disconnect" && target === "claude-desktop") {
    return withWiringLock(() => disconnectClaudeDesktop());
  }
  if (command === "connect" && target === "codex") {
    return withWiringLock(async () => {
      const provider = await new ProviderRouter().init();
      const result = await connectCodex({
        gateway: gatewayBase(gateway.host, gateway.port),
        providerModels: () => provider.listModels()
      });
      console.log(JSON.stringify(result, null, 2));
      return result;
    });
  }
  if (command === "disconnect" && target === "codex") return withWiringLock(() => disconnectCodex());
  if (command === "connect" && target === "zcode") {
    return withWiringLock(async () => {
      const provider = await new ProviderRouter().init();
      const result = await connectZcode({
        gateway: gatewayBase(gateway.host, gateway.port),
        providerModels: () => provider.listModels()
      });
      console.log(JSON.stringify(result, null, 2));
      return result;
    });
  }
  if (command === "disconnect" && target === "zcode") return withWiringLock(() => disconnectZcode());
  if (command === "autostart" && target === "install") {
    return installWindowsTask({ port: gateway.port });
  }
  if (command === "autostart" && target === "uninstall") {
    return uninstallWindowsTask();
  }
  if (command === "login") {
    return login({
      site: argValue(args, "--site"),
      method: argValue(args, "--method"),
      startUrl: argValue(args, "--start-url"),
      region: argValue(args, "--region"),
      code: argValue(args, "--code"),
      add: args.includes("--add"),
      // Raccoon's second method reads the local client's own sign-in instead
      // of opening a page; `--method desktop` is the same answer.
      desktop: args.includes("--desktop")
    });
  }
  if (command === "logout") return logout();
  if (command === "accounts") return accounts();
  if (command === "use") return use(target);
  if (command === "enable") return toggle(target, true);
  if (command === "disable") return toggle(target, false);
  if (command === "forget") return forget(target);
  if (command === "checkin") return checkin(args.slice(1));
  usage();
  process.exitCode = 2;
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exitCode = 1;
});
