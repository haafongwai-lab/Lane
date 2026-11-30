import fs from "node:fs/promises";
import path from "node:path";
import { dataDir } from "./config.js";
import { restrictToOwner, writeJSON } from "./agents/store.js";
import { crossProcessLock } from "./accounts.js";
import { classifyHost } from "./egress.js";
import { readSettings } from "./settings.js";

/**
 * The registry of MCP servers the user manages once and Lane deploys into
 * every client that can take it. One JSON file in the data directory:
 *
 *   [{ name, transport, command, args, env, url, headers, agents, off }]
 *
 * transport is "stdio" (a local command) or "http" (a streamable-HTTP URL).
 * agents names the clients the entry is deployed to; off marks an entry the
 * user paused without deleting.
 */

const file = (env) => path.join(dataDir(env), "mcp.json");

export const TRANSPORTS = ["stdio", "http"];
// DeepSeek Harness is deliberately absent: it manages its own MCP servers
// through its MCP plugin, so Lane has nothing to write into it.
export const AGENTS = ["claude-desktop", "codex", "zcode"];

// One rule for every name that becomes an identifier downstream — a JSON key
// in Claude Desktop's and ZCode's configs, and a TOML table header in Codex's
// config.toml, where a quote or a newline would close the table and open
// another. deploy() re-checks against this at the sink, not just normalize.
export const SERVER_NAME_PATTERN = /^[\w][\w.-]*$/;

// These pass SERVER_NAME_PATTERN but are not ordinary keys when the name is
// used as a property of a JSON object: assigning `bag["__proto__"] = entry`
// changes the bag's prototype instead of adding a server, so the entry is
// silently lost (and the object every later lookup walks is attacker-shaped).
// Codex's TOML table would accept them; Claude and ZCode's JSON maps would not.
const RESERVED_SERVER_NAMES = new Set(["__proto__", "prototype", "constructor"]);

/** Whether a name is safe both as a TOML table segment and a JSON key. */
export function isSafeServerName(name) {
  const value = String(name || "");
  return SERVER_NAME_PATTERN.test(value) && !RESERVED_SERVER_NAMES.has(value);
}

// A map whose keys are data, never the object's prototype. `Object.create(null)`
// cannot be reached through `__proto__` even if a caller bypasses the name gate.
function dataMap() {
  return Object.create(null);
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true
  });
}

export function normalizeServer(raw = {}, { egressMode = "monitor" } = {}) {
  const name = String(raw.name || "").trim();
  if (!name || !isSafeServerName(name)) return { error: "名称需为字母、数字、点、连字符或下划线，且不能是 __proto__、prototype 或 constructor" };
  const transport = raw.transport === "http" ? "http" : "stdio";
  const out = { name, transport, agents: [], off: Boolean(raw.off) };

  if (transport === "stdio") {
    const command = String(raw.command || "").trim();
    if (!command) return { error: "stdio 服务需要一个启动命令" };
    out.command = command;
    if (Array.isArray(raw.args)) out.args = raw.args.map(String).filter(Boolean);
    if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
      const env = dataMap();
      for (const [k, v] of Object.entries(raw.env)) {
        if (String(k).trim() && v != null) setOwn(env, String(k).trim(), String(v));
      }
      if (Object.keys(env).length) out.env = env;
    }
  } else {
    const url = String(raw.url || "").trim();
    if (!/^https?:\/\//.test(url)) return { error: "http 服务需要一个 http(s) 地址" };
    // The same policy that guards plugin traffic applies to a remote MCP
    // endpoint: in enforce mode a host outside the upstream families must be
    // refused at registration, not after a token has been sent to it. The
    // fetch itself is guarded too (mcp-session / mcp-test) so a redirect
    // cannot walk around this check.
    if (egressMode === "enforce") {
      let host = "";
      let protocol = "";
      try {
        const parsed = new URL(url);
        host = parsed.hostname.toLowerCase();
        protocol = parsed.protocol;
      } catch {}
      const verdict = classifyHost(host);
      if (verdict === "third-party") {
        return { error: `出站策略禁止该 MCP 主机：${host || "(无效地址)"}` };
      }
      if (protocol !== "https:") {
        return { error: `出站策略要求 MCP 地址使用 https：${host || "(无效地址)"}` };
      }
    }
    out.url = url;
    if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
      const headers = dataMap();
      for (const [k, v] of Object.entries(raw.headers)) {
        if (String(k).trim() && v != null) setOwn(headers, String(k).trim(), String(v));
      }
      if (Object.keys(headers).length) out.headers = headers;
    }
  }

  const agents = Array.isArray(raw.agents) ? raw.agents.filter((a) => AGENTS.includes(a)) : [];
  out.agents = [...new Set(agents)];
  return { server: out };
}

export async function readServers(env = process.env) {
  try {
    const rows = JSON.parse(await fs.readFile(file(env), "utf8"));
    if (!Array.isArray(rows)) return [];
    // A row written while DeepSeek Harness was still a target still names it.
    // It is dropped on the way in rather than persisted on sight: nothing can
    // act on that name any more, and the next save writes the array back
    // without it.
    return rows.map((row) => ({
      ...row,
      agents: (Array.isArray(row?.agents) ? row.agents : []).filter((agent) => AGENTS.includes(agent))
    }));
  } catch (error) {
    if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return [];
  }
}

/**
 * The registry for writes. A file that exists but does not parse is refused,
 * never read as empty: the four mutations below would otherwise persist []
 * over it, and the user's whole registry — the thing every deploy writes
 * into the clients — would be gone after one hand edit with a stray comma.
 * Reads keep tolerating the file (the page must still open).
 */
async function readServersForWrite(env) {
  let text;
  try {
    text = await fs.readFile(file(env), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    throw Object.assign(
      new Error("mcp.json 无法解析：请先修正或移除该文件，再修改 MCP 服务"),
      { status: 500 }
    );
  }
  if (!Array.isArray(rows)) {
    throw Object.assign(
      new Error("mcp.json 需要是一个数组：请先修正该文件，再修改 MCP 服务"),
      { status: 500 }
    );
  }
  return rows.map((row) => ({
    ...row,
    agents: (Array.isArray(row?.agents) ? row.agents : []).filter((agent) => AGENTS.includes(agent))
  }));
}

async function writeServers(rows, env) {
  const target = file(env);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await writeJSON(target, rows);
  await restrictToOwner(target).catch(() => {});
}

// Every mutation below is a read-modify-write of mcp.json. Two IPC calls from
// the control center (or a second Lane) arriving together used to read the
// same rows and the later write dropped the earlier one. The in-process queue
// orders this instance's calls; the cross-process lock covers another Lane.
const queues = new Map();

function serial(env, work) {
  const key = file(env);
  const previous = queues.get(key) || Promise.resolve();
  const run = () => crossProcessLock(key, work);
  const next = previous.then(run, run);
  queues.set(key, next.catch(() => {}));
  return next;
}

export async function upsertServer(raw, env = process.env) {
  const settings = await readSettings(env).catch(() => ({ egressMode: "monitor" }));
  const { server, error } = normalizeServer(raw, { egressMode: settings.egressMode });
  if (error) throw Object.assign(new Error(error), { status: 400 });
  return serial(env, async () => {
    const rows = await readServersForWrite(env);
    const at = rows.findIndex((row) => row.name === server.name);
    if (at >= 0) rows[at] = { ...rows[at], ...server };
    else rows.push(server);
    await writeServers(rows, env);
    return server;
  });
}

export async function removeServer(name, env = process.env) {
  return serial(env, async () => {
    const rows = await readServersForWrite(env);
    const next = rows.filter((row) => row.name !== name);
    await writeServers(next, env);
    return rows.length - next.length;
  });
}

export async function setServerEnabled(name, off, env = process.env) {
  return serial(env, async () => {
    const rows = await readServersForWrite(env);
    const row = rows.find((entry) => entry.name === name);
    if (!row) throw Object.assign(new Error("没有这个 MCP 服务"), { status: 404 });
    row.off = Boolean(off);
    await writeServers(rows, env);
    return row;
  });
}

export async function setServerAgents(name, agents, env = process.env) {
  return serial(env, async () => {
    const rows = await readServersForWrite(env);
    const row = rows.find((entry) => entry.name === name);
    if (!row) throw Object.assign(new Error("没有这个 MCP 服务"), { status: 404 });
    const list = (Array.isArray(agents) ? agents : []).filter((a) => AGENTS.includes(a));
    row.agents = [...new Set(list)];
    await writeServers(rows, env);
    return row;
  });
}
