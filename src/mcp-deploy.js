import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { codexConfigPath } from "./agents/paths.js";
import { claudePaths } from "./agents/paths.js";
import { zcodePaths } from "./agents/zcode.js";
import { dshPatchPath } from "./agents/dsh.js";
import { readState, writeState, writeTextAtomic } from "./agents/store.js";
import { isSafeServerName, readServers } from "./mcp-servers.js";
import { lineStructure } from "./agents/toml.js";
import { crossProcessLock } from "./accounts.js";
import { dataDir } from "./config.js";

/**
 * Deploying the registry into each client's own MCP configuration.
 *
 * Three clients, three shapes:
 *   Claude Desktop  claude_desktop_config.json (both the regular and the
 *                     Claude-3p installation) → mcpServers.<name>:
 *                     { command, args, env } — stdio only; the desktop
 *                     build has no remote-MCP entry to write, so an http
 *                     server is reported as unsupported there.
 *   Codex           config.toml → [mcp_servers.<name>] tables with an env
 *                     sub-table — stdio only, the shape `codex mcp add`
 *                     writes.
 *   ZCode           cli config.json → mcp.servers.<name>:
 *                     { type: "stdio", command, args, env } or
 *                     { type: "http", url, headers } — both transports,
 *                     ZCode's own schema (command is a string, not an
 *                     OpenCode-style array).
 *
 * The deploy state lives in wiring.json next to the agents' wiring: per
 * client, the names Lane wrote last time, so a later deploy only touches
 * Lane's own entries and a disconnect removes exactly those.
 */

async function ensureDir(p) {
  await fs.mkdir(path.dirname(p), { recursive: true });
}

async function readMaybe(p) {
  try {
    return await fs.readFile(p, "utf8");
  } catch {
    return null;
  }
}

// A config is a JSON object Lane can add named MCP entries to. Arrays and
// primitives parse fine but cannot hold `doc.mcpServers` / `doc.mcp.servers`:
// JSON.stringify would silently drop those named properties (a false
// "written" report) or the next property read would throw a raw TypeError.
// Treat them the same as malformed JSON — a documented skip, no write.
function asDocument(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed;
}

async function readConfig(p) {
  const text = await readMaybe(p);
  if (text == null) return { doc: {}, existed: false };
  try {
    return { doc: asDocument(JSON.parse(text)), existed: true };
  } catch {
    return { doc: null, existed: true };
  }
}

function sanitizeName(name) {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A JSON object fit to hold named entries; null for arrays and scalars. */
function entryBag(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/** Define a data property, never invoke the `__proto__` setter. */
function setEntry(target, name, value) {
  Object.defineProperty(target, name, {
    value,
    enumerable: true,
    configurable: true,
    writable: true
  });
}

// ---- Codex: [mcp_servers."<name>"] tables in config.toml -------------------

function codexEntryText(server) {
  const lines = [`[mcp_servers."${server.name}"]`, `command = ${JSON.stringify(server.command)}`];
  if (server.args?.length) lines.push(`args = [${server.args.map((a) => JSON.stringify(a)).join(", ")}]`);
  if (server.env && Object.keys(server.env).length) {
    lines.push("");
    lines.push(`[mcp_servers."${server.name}".env]`);
    for (const [k, v] of Object.entries(server.env)) lines.push(`${JSON.stringify(k)} = ${JSON.stringify(v)}`);
  }
  return lines.join("\n");
}

function stripCodexEntry(text, name) {
  const safe = sanitizeName(name);
  const key = `(?:"${safe}"|${safe})`;
  // A trailing comment is valid TOML after a header; without allowing it a
  // `[mcp_servers."weather"] # existing` table was invisible and the deploy
  // appended a duplicate table Codex refuses to load.
  const own = new RegExp(`^\\s*\\[mcp_servers\\.${key}\\][ \\t]*(?:#.*)?$`);
  const sub = new RegExp(`^\\s*\\[mcp_servers\\.${key}\\.`);
  const lines = text.split(/\r?\n/);
  const structural = lineStructure(lines);
  const out = [];
  let skipping = false;
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at];
    // A header-shaped line inside a multiline string is the user's prose,
    // not a table boundary.
    if (!structural[at]) {
      out.push(line);
      continue;
    }
    if (!skipping && own.test(line)) { skipping = true; continue; }
    if (skipping) {
      // A header that is neither the entry nor one of its sub-tables ends it.
      if (/^\s*\[/.test(line) && !sub.test(line)) { skipping = false; out.push(line); }
      continue;
    }
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

// ---- entries per client ----------------------------------------------------

function claudeEntry(server) {
  const entry = { command: server.command };
  if (server.args?.length) entry.args = server.args;
  if (server.env && Object.keys(server.env).length) entry.env = server.env;
  return entry;
}

function zcodeEntry(server) {
  // ZCode's own schema, not OpenCode's: `command` is a string and the rest
  // of the argv lives in `args`, under `mcp.servers.<name>` in the CLI
  // config. The schema is strict — unknown keys are dropped — so only
  // documented fields are written. `enabled` is true by default and omitted.
  if (server.transport === "http") {
    const entry = { type: "http", url: server.url };
    if (server.headers && Object.keys(server.headers).length) entry.headers = server.headers;
    return entry;
  }
  const entry = { type: "stdio", command: server.command };
  if (server.args?.length) entry.args = server.args;
  if (server.env && Object.keys(server.env).length) entry.env = server.env;
  return entry;
}

// ---- DeepSeek Harness: no longer a deploy target --------------------------
//
// The harness manages its own MCP servers through its MCP plugin, so Lane
// does not write them. Older builds did: they appended `mcp-lane-<name>`
// loader entries to the profile's patch layer. Those entries are Lane's own
// and would otherwise sit there forever, pointing at servers the user now
// manages by hand, so every deploy strips them out.

const DSH_ENTRY_PREFIX = "mcp-lane-";

// The marker a patch-layer entry Lane wrote starts with. Used both to strip
// such an entry and to decide whether there is anything to strip at all.
const DSH_LANE_ENTRY = new RegExp(`^-\\s+id:\\s*["']?${DSH_ENTRY_PREFIX}`);

// Removes every lane-deployed MCP entry from a patch-layer text, leaving the
// user's own entries and comments untouched.
function stripDshEntries(text) {
  const lines = String(text).split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const isEntry = /^-\s+id:\s*["']?/.test(line);
    if (isEntry) {
      skipping = DSH_LANE_ENTRY.test(line);
      if (skipping) continue;
    }
    if (skipping) continue;
    out.push(line);
  }
  return out.join("\n");
}

/** Whether a patch layer still holds an entry an older Lane wrote. */
function hasDshEntries(text) {
  return String(text).split(/\r?\n/).some((line) => DSH_LANE_ENTRY.test(line));
}

function claudeConfigs(env) {
  const out = [];
  for (const set of claudePaths(env).sets) {
    out.push({ root: set.local, file: set.modeConfig });
    out.push({ root: set.local, file: set.threePConfig });
  }
  return out;
}

// ZCode reads MCP servers from its CLI config's `mcp.servers`, not from the
// v2 provider config. An earlier Lane wrote them into v2/config.json in
// OpenCode's shape — a file ZCode does not read MCP from, in a schema it
// would reject (command as an array) — and servers deployed there never
// appeared in the client.
function zcodeCliConfigPath(env = process.env) {
  // The CLI config stays under the .zcode folder even when the user moved
  // ZCode's data storage path, which only moves .zcode/v2.
  return path.join(zcodePaths(env).home, "cli", "config.json");
}

function zcodeLegacyConfigPath(env = process.env) {
  // v2/config.json: the provider file ZCode before 3.14 reads, and the one the
  // old MCP entries were written into.
  return zcodePaths(env).legacy;
}

function zcodeConfigs(env) {
  return [{ file: zcodeCliConfigPath(env) }];
}

function codexConfigs(env) {
  return [{ file: codexConfigPath(env) }];
}

/** Split the registry: what a client takes, and what it cannot. */
function forClient(servers, agent, stdioOnly) {
  const mine = servers.filter((s) => s.agents.includes(agent) && !s.off);
  return {
    active: mine.filter((s) => !(stdioOnly && s.transport === "http")),
    unsupported: mine.filter((s) => stdioOnly && s.transport === "http").map((s) => s.name),
  };
}

async function writeIfChangedJSON(file, doc) {
  const before = await readMaybe(file);
  if (before != null && before === JSON.stringify(doc)) return false;
  if (before === JSON.stringify(doc, null, 2)) return false;
  await ensureDir(file);
  await writeTextAtomic(file, `${JSON.stringify(doc, null, 2)}\n`);
  return true;
}

// claudePaths() always includes the "real" installation, even when Claude
// Desktop has never been installed here. Reporting that set as installed
// lit the Claude lamp on every machine. A known config file or application
// directory is the evidence a desktop app actually exists; the MSIX sets
// carry their own config too, so any of them counts.
function claudeInstalled(env) {
  try {
    for (const set of claudePaths(env).sets) {
      if (existsSync(set.modeConfig) || existsSync(set.threePConfig)) return true;
      if (existsSync(path.join(set.local, "Claude"))) return true;
    }
  } catch {}
  return false;
}

/**
 * The clients Lane can write to, and the one rule that differs between
 * them: Claude Desktop and Codex carry no remote-MCP entry, ZCode does.
 * The UI draws one lamp per target from this list.
 */
export async function targets(env = process.env) {
  const out = [];
  const claude = claudeConfigs(env);
  out.push({
    agent: "claude-desktop",
    stdioOnly: true,
    config: claude.length ? claude[0].file : null,
    installed: claudeInstalled(env)
  });
  out.push({ agent: "codex", stdioOnly: true, config: codexConfigPath(env) });
  out.push({ agent: "zcode", stdioOnly: false, config: zcodeCliConfigPath(env) });
  return out;
}

/**
 * Writes (or removes) every registry entry in the clients the user named
 * them for, and records the names written per client so a later deploy only
 * touches Lane's own entries. Returns a per-client report.
 */
// One deploy at a time. Two overlapping deploys (a double-click on a toggle,
// the renderer and the lane_mcp tool, two windows) interleave their
// read-modify-write over the clients' config files and wiring.json: the loser
// re-appends a block the winner already stripped, and Codex rejects the whole
// config.toml over the duplicate table. The promise chain covers this process;
// the same cross-process lock the registry mutations use covers a second Lane
// (CLI plus desktop, two user sessions). Sharing that lock key matters: a
// deploy reads the registry and writes every client, while a registry change
// is an independent read-modify-write of the same deployment input.
let deployChain = Promise.resolve();

function enqueueDeploy(work, env) {
  const run = () => crossProcessLock(path.join(dataDir(env), "mcp.json"), work, {
    message: "MCP 配置被另一个 Lane 占用，请稍后重试"
  });
  const next = deployChain.then(run, run);
  deployChain = next.catch(() => {});
  return next;
}

export function deploy(servers, env = process.env) {
  return enqueueDeploy(() => deployNow(servers, env), env);
}

/**
 * Deploy whatever the registry holds now, read under the same lock.
 *
 * Callers that pass `await readServers(env)` to deploy() read before taking
 * the lock, so a second Lane can remove a server between that read and the
 * write and the deploy puts it back. Reading inside the lock makes the
 * registry the only input and closes that window.
 */
export function deployRegistry(env = process.env) {
  return enqueueDeploy(async () => deployNow(await readServers(env), env), env);
}

async function deployNow(servers, env = process.env) {
  // Re-check the names at the sink. The HTTP and IPC entries normalize
  // first, but deploy() is also fed from the persisted registry file — and a
  // hand-edited mcp.json (or a name an older Lane wrote) reaches the Codex
  // TOML writer raw, where a quote or a newline would close the table and
  // open an attacker-named one.
  for (const server of Array.isArray(servers) ? servers : []) {
    const name = String(server?.name || "");
    if (!isSafeServerName(name)) {
      throw Object.assign(new Error(`MCP 服务名不合法：${name.slice(0, 64)}`), { status: 400 });
    }
  }
  const state = await readState(env);
  state.mcp = state.mcp || {};
  const report = [];
  // The sections rewrite client files as they go. If a later one throws (a
  // config file locked by its client), the wiring state still records every
  // section that completed — a rewritten client no longer known to
  // wiring.json is an orphan no later disconnect can remove.
  try {
    // -- Claude Desktop: every installation's mode + 3p configs, stdio only --
    const claude = forClient(servers, "claude-desktop", true);
    const claudeState = state.mcp["claude-desktop"] || { roots: {} };
    const claudeRoots = claudeState.roots || {};
    const claudeWritten = [];
    for (const set of claudeConfigs(env)) {
      const prev = claudeRoots[set.root] || [];
      const { doc, existed } = await readConfig(set.file);
      if (!doc) {
        report.push({ agent: "claude-desktop", error: `配置无法解析，已跳过：${path.basename(set.file)}` });
        continue;
      }
      // An array or scalar under `mcpServers` cannot hold named entries;
      // writing `doc.mcpServers = {}` over it would destroy the user's shape.
      if (doc.mcpServers !== undefined && !entryBag(doc.mcpServers)) {
        report.push({ agent: "claude-desktop", error: `mcpServers 不是对象，已跳过：${path.basename(set.file)}` });
        continue;
      }
      const bag = doc.mcpServers || {};
      for (const name of prev) delete bag[name];
      for (const s of claude.active) setEntry(bag, s.name, claudeEntry(s));
      if (Object.keys(bag).length) doc.mcpServers = bag;
      else delete doc.mcpServers;
      if (await writeIfChangedJSON(set.file, doc)) claudeWritten.push(path.basename(set.file));
      claudeRoots[set.root] = claude.active.map((s) => s.name);
    }
    state.mcp["claude-desktop"] = { roots: claudeRoots };
    report.push({
      agent: "claude-desktop",
      written: [...new Set(claude.active.map((s) => s.name))],
      unsupported: claude.unsupported,
      files: claudeWritten,
    });

    // -- Codex: config.toml tables, stdio only -------------------------------
    const codex = forClient(servers, "codex", true);
    const codexPrev = state.mcp.codex || [];
    let toml = (await readMaybe(codexConfigPath(env))) ?? "";
    const tomlBefore = toml;
    for (const name of codexPrev) toml = stripCodexEntry(toml, name);
    const codexBlocks = codex.active.map((s) => codexEntryText(s));
    if (codexBlocks.length) {
      toml = toml.trimEnd() ? `${toml.replace(/\s+$/, "")}\n\n${codexBlocks.join("\n\n")}\n` : `${codexBlocks.join("\n\n")}\n`;
    }
    if (toml !== tomlBefore) await writeTextAtomic(codexConfigPath(env), toml);
    state.mcp.codex = codex.active.map((s) => s.name);
    report.push({ agent: "codex", written: codex.active.map((s) => s.name), unsupported: codex.unsupported });

    // -- ZCode: mcp.servers.<name> in the CLI config, both transports ---------
    const zcode = forClient(servers, "zcode", false);
    // Captured before the state is overwritten: these are the names a previous
    // deploy left behind, in the CLI config and in the legacy v2 location.
    const zcodePrev = state.mcp.zcode || [];
    const zc = zcodeConfigs(env)[0];
    const { doc: zdoc, existed: zExisted } = await readConfig(zc.file);
    if (zdoc) {
      // An array or scalar under `mcp` or `mcp.servers` cannot hold named
      // entries; replacing it with an object would lose the user's shape.
      const mcp = zdoc.mcp === undefined ? {} : entryBag(zdoc.mcp);
      const bag = mcp && mcp.servers !== undefined ? entryBag(mcp.servers) : (mcp ? {} : null);
      if (!mcp) {
        report.push({ agent: "zcode", error: "mcp 不是对象，已跳过" });
      } else if (!bag) {
        report.push({ agent: "zcode", error: "mcp.servers 不是对象，已跳过" });
      } else {
        // The CLI config carries the user's settings; only Lane's own names
        // under mcp.servers are touched, everything else passes through.
        for (const name of zcodePrev) delete bag[name];
        for (const s of zcode.active) setEntry(bag, s.name, zcodeEntry(s));
        if (Object.keys(bag).length) mcp.servers = bag;
        else delete mcp.servers;
        if (Object.keys(mcp).length) zdoc.mcp = mcp;
        else delete zdoc.mcp;
        await writeIfChangedJSON(zc.file, zdoc);
        state.mcp.zcode = zcode.active.map((s) => s.name);
        report.push({ agent: "zcode", written: zcode.active.map((s) => s.name), unsupported: [] });

        // A build from before the target change left entries in v2/config.json,
        // in a shape ZCode ignores. Those are Lane's own (the names above), and
        // they are removed so the user's config does not keep them forever.
        if (zcodePrev.length) {
          const legacyPath = zcodeLegacyConfigPath(env);
          const { doc: legacyDoc, existed } = await readConfig(legacyPath);
          if (existed && legacyDoc && entryBag(legacyDoc.mcp)) {
            let changed = false;
            for (const name of zcodePrev) {
              if (legacyDoc.mcp[name] !== undefined) {
                delete legacyDoc.mcp[name];
                changed = true;
              }
            }
            if (!Object.keys(legacyDoc.mcp).length) delete legacyDoc.mcp;
            if (changed) await writeIfChangedJSON(legacyPath, legacyDoc);
          }
        }
      }
    } else if (zExisted) {
      report.push({ agent: "zcode", error: "配置无法解析，已跳过" });
    }

    // -- DeepSeek Harness: remove what an older build wrote, write nothing ----
    // The harness's MCP servers are managed through its own MCP plugin now, so
    // Lane no longer deploys into it. Entries a previous build left in the
    // patch layer are still Lane's, and stripping them here means the first
    // deploy after the upgrade cleans them up instead of leaving them to point
    // at servers the user has since changed by hand.
    const dshFile = dshPatchPath(env);
    const dshBefore = await readMaybe(dshFile);
    if (dshBefore != null && hasDshEntries(dshBefore)) {
      const stripped = stripDshEntries(dshBefore).replace(/\s+$/, "");
      // Nothing but Lane's entries means this file was Lane's to begin with, so
      // it goes; anything the user wrote stays behind.
      if (!stripped) await fs.rm(dshFile, { force: true });
      else await writeTextAtomic(dshFile, `${stripped}\n`);
    }
    delete state.mcp.dsh;
  } catch (error) {
    await writeState(state, env).catch(() => {});
    throw error;
  }

  await writeState(state, env);
  return report;
}

/** Removes every MCP entry Lane wrote, across all clients. */
export async function undeployAll(env = process.env) {
  // Same queue as a deploy: this rewrites the same files and state, and the
  // read above must not interleave with another deploy's sections.
  return enqueueDeploy(async () => {
    const state = await readState(env);
    if (!state.mcp) return 0;
    const names = new Set();
    for (const entry of Object.values(state.mcp)) {
      if (Array.isArray(entry)) entry.forEach((name) => names.add(name));
      else if (entry.roots) Object.values(entry.roots).forEach((list) => list.forEach((name) => names.add(name)));
    }
    await deployNow([], env);
    delete state.mcp;
    await writeState(state, env);
    return names.size;
  }, env);
}
