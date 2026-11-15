import fs from "node:fs/promises";
import path from "node:path";
import { dataDir } from "./config.js";
import { writeJSON } from "./agents/store.js";

/**
 * The 问答 panel's own settings, kept apart from the gateway's `settings.json`.
 *
 * They are a client preference, not gateway behaviour: which MCP servers the
 * panel may use, and the budgets that keep a tool loop (or a long conversation)
 * from running away. Stored in `console.json` so a gateway settings rewrite
 * never drops them, and so the file can be inspected or deleted on its own.
 */

const file = (env) => path.join(dataDir(env), "console.json");

export const DEFAULTS = {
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

export function normalizePrefs(raw = {}) {
  return {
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

export async function readConsolePrefs(env = process.env) {
  try {
    return normalizePrefs(JSON.parse(await fs.readFile(file(env), "utf8")));
  } catch (error) {
    if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return { ...DEFAULTS };
  }
}

export async function writeConsolePrefs(patch, env = process.env) {
  const current = await readConsolePrefs(env);
  const next = normalizePrefs({ ...current, ...(patch && typeof patch === "object" ? patch : {}) });
  const target = file(env);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await writeJSON(target, next);
  return next;
}
