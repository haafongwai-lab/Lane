import fs from "node:fs/promises";
import path from "node:path";
import { dataDir } from "./config.js";
import { archiveCorrupt, writeJSON } from "./agents/store.js";
import { crossProcessLock } from "./accounts.js";

/**
 * The 问答 panel's own settings, kept apart from the gateway's `settings.json`.
 *
 * They are a client preference, not gateway behaviour: which MCP servers the
 * panel may use, and the budgets that keep a tool loop (or a long conversation)
 * from running away. Stored in `console.json` so a gateway settings rewrite
 * never drops them, and so the file can be inspected or deleted on its own.
 */

const file = (env) => path.join(dataDir(env), "console.json");

// The desktop client list's default sequence. Row order is a client
// preference, not gateway behaviour, so it lives in console.json with the
// rest of the desktop-only prefs. The ids are the `data-agent` values on the
// five .agent-row elements in desktop/index.html.
export const AGENT_ORDER = ["codex", "claude-desktop", "zcode", "vscode", "dsh"];

export const DEFAULTS = {
  // Drag-and-drop order of the 客户端 rows on the AGENT 接入 page.
  agentOrder: [...AGENT_ORDER],
  mcpEnabled: false,
  // Lane's own read-only tools (usage, balance, plugins, models, MCP, accounts)
  // are on by default: they are the panel's reason to exist, and they send
  // nothing upstream.
  localTools: true,
  mcpServers: [],
  // Empty means "let the model decide". A thinking model shares its output
  // budget between reasoning and answer, so "none" is the escape hatch when an
  // answer comes back empty; the panel offers it beside the model picker.
  effort: "",
  maxRounds: 6,          // tool rounds per question
  maxTokens: 131_072,    // total tokens across every round of one question
  maxDurationMs: 180_000, // wall-clock ceiling for one question
  historyTurns: 40       // message pairs kept as context
};

// Every level the chat panel's effort slider can offer (chat.js's
// CHAT_EFFORT_LABELS), plus "" for 自动. A level missing here was silently
// reset to 自动 on save — the slider offered it, the store refused it.
export const EFFORTS = ["", "none", "minimal", "low", "medium", "high", "xhigh", "max"];

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

/**
 * A saved order is authoritative only for the clients it names, and only once
 * each: a hand-edited file cannot hide a client or duplicate a row. Clients
 * missing from the file (a new release, or a truncated save) are appended in
 * the default order so every client is always present exactly once.
 */
export function normalizeAgentOrder(value) {
  const seen = new Set();
  const order = [];
  if (Array.isArray(value)) {
    for (const id of value) {
      if (AGENT_ORDER.includes(id) && !seen.has(id)) {
        seen.add(id);
        order.push(id);
      }
    }
  }
  for (const id of AGENT_ORDER) {
    if (!seen.has(id)) order.push(id);
  }
  return order;
}

export function normalizePrefs(raw = {}) {
  return {
    agentOrder: normalizeAgentOrder(raw?.agentOrder),
    mcpEnabled: raw?.mcpEnabled === true,
    localTools: raw?.localTools !== false,
    mcpServers: Array.isArray(raw?.mcpServers)
      ? [...new Set(raw.mcpServers.filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim()))].slice(0, 50)
      : [],
    effort: EFFORTS.includes(String(raw?.effort ?? "")) ? String(raw?.effort ?? "") : "",
    maxRounds: clamp(raw?.maxRounds, 1, 12, DEFAULTS.maxRounds),
    maxTokens: clamp(raw?.maxTokens, 1_000, 1_000_000, DEFAULTS.maxTokens),
    maxDurationMs: clamp(raw?.maxDurationMs, 10_000, 900_000, DEFAULTS.maxDurationMs),
    historyTurns: clamp(raw?.historyTurns, 1, 200, DEFAULTS.historyTurns)
  };
}

async function readConsolePrefsState(env) {
  try {
    const parsed = JSON.parse(await fs.readFile(file(env), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      // Valid JSON of the wrong shape is still a damaged preference file, and
      // the next write would replace it. Let the caller keep a copy.
      return { prefs: normalizePrefs({}), corrupt: true };
    }
    return { prefs: normalizePrefs(parsed), corrupt: false };
  } catch (error) {
    if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return { prefs: { ...DEFAULTS }, corrupt: error instanceof SyntaxError };
  }
}

export async function readConsolePrefs(env = process.env) {
  return (await readConsolePrefsState(env)).prefs;
}

// IPC patches arrive independently (one per switch the user flips). Each write
// is a read-merge-write of console.json; without a queue two patches read the
// same old document and the later one dropped the earlier key. The in-process
// queue orders one renderer's calls, the lock covers a second Lane.
const queues = new Map();

function serial(env, work) {
  const key = file(env);
  const previous = queues.get(key) || Promise.resolve();
  const run = () => crossProcessLock(key, work);
  const next = previous.then(run, run);
  queues.set(key, next.catch(() => {}));
  return next;
}

export async function writeConsolePrefs(patch, env = process.env) {
  return serial(env, async () => {
    const { prefs: current, corrupt } = await readConsolePrefsState(env);
    // Keep the broken bytes beside the clean document this write is about to
    // produce, as the chat store and accounts store already do.
    if (corrupt) await archiveCorrupt(file(env));
    const next = normalizePrefs({ ...current, ...(patch && typeof patch === "object" ? patch : {}) });
    const target = file(env);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeJSON(target, next);
    return next;
  });
}
