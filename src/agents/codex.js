import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { codexConfigPath } from "./paths.js";
import { readState, writeState, writeTextAtomic } from "./store.js";
import { gatewayBase } from "../config.js";
import { ensureAgentKey } from "../agent-keys.js";
import { modelLabel } from "../models.js";
import {
  getTop,
  unquote,
  setTop,
  removeTop,
  getTable,
  setTable,
  removeTable
} from "./toml.js";

const PROVIDER = "lane";
const CATALOG_FILE = "lane-models.json";

/**
 * What the model is told about how to work.
 *
 * Codex substitutes a catalog entry's `base_instructions` FOR its own
 * built-in prompt rather than appending to it. A placeholder therefore does
 * not merely shorten the prompt: it removes every behavioural rule Codex
 * relies on. The text below is product-neutral and short — it names no
 * vendor, because the upstream refuses chats that name one — and carries the
 * one behaviour that was missing: legible progress updates that do not end
 * the turn.
 */
const BASE_INSTRUCTIONS = [
  "You are a coding agent working in the user's local workspace.",
  "",
  "## Staying legible while you work",
  "",
  "- Before a group of related tool calls, send one short sentence saying what",
  "  you are about to do and why. Group related actions into that one note",
  "  instead of annotating every command.",
  "- While the work is ongoing, post a brief update when something meaningful",
  "  changes: a hypothesis confirmed or ruled out, a file located, a step",
  "  finished. Do not narrate trivial reads.",
  "- An update is a status note, never the end of the turn. After writing one,",
  "  continue with the next tool call in the same turn. Do not send a note",
  "  announcing work and then stop.",
  "- End the turn only when the task is actually finished, when a real blocker",
  "  needs the user's decision, or when the user asks you to stop. Running",
  "  long is not a reason to end it.",
  "- If work runs long, keep going and keep the updates brief; silence for a",
  "  minute is fine when a single command is still running.",
  "- Never put a question or the final answer in an intermediate update; use",
  "  the final response for both.",
  "- The final answer must stand on its own. Earlier updates may be collapsed,",
  "  so repeat any conclusion the user needs there.",
  "",
  "## Judgement",
  "",
  "- Prefer reading the real code over guessing at it.",
  "- State assumptions and remaining risks plainly.",
  "- Keep answers focused; skip filler and restatement of the request."
].join("\n");

/**
 * magpie's [model_providers.magpie] (internal/agent/codex_profile.go), under
 * Lane's id. Two fields are load-bearing:
 *
 *  - experimental_bearer_token: Codex sends it as the request's bearer key,
 *    so the request is attributable to Lane and passes the data-plane check.
 *    Without it a Codex request relied on the legacy loopback window.
 *  - http_headers.x-openai-actor-authorization: Codex offers its built-in
 *    image tool only to a provider it reads as the OpenAI actor (one that
 *    does not require OpenAI auth but carries this header). Without it the
 *    model is never given the tool, so drawing never happens.
 *
 * The table is written once and kept on disconnect: Codex lists a thread by
 * the provider it was started on, and a thread started on Lane cannot be
 * reopened without the table ("Model provider `lane` not found").
 */
function providerTable(gateway, token) {
  return [
    `[model_providers.${PROVIDER}]`,
    `name = "Lane"`,
    `base_url = "${gateway}/v1"`,
    `wire_api = "responses"`,
    `experimental_bearer_token = "${token}"`,
    `http_headers = { x-openai-actor-authorization = "lane" }`,
    `requires_openai_auth = false`,
    `supports_websockets = false`,
    ""
  ].join("\n");
}

function catalog(models) {
  return {
    models: models.map((model, index) => {
      const efforts = Array.isArray(model.efforts) ? model.efforts : [];
      // Codex reads this list to decide whether to send images at all.
      const seesImages = Boolean(
        model.image || model.vision || model.images
        || model.attachment
        || model.capabilities?.input?.image
        || (Array.isArray(model.modalities?.input) && model.modalities.input.includes("image"))
      );
      return {
        slug: model.id,
        // Codex's picker reads `display_name`: the provider suffix is what
        // separates two upstreams publishing one model.
        display_name: modelLabel(model),
        description: `${modelLabel(model)} via Lane`,
        base_instructions: BASE_INSTRUCTIONS,
        default_reasoning_level: efforts.length ? defaultEffort(efforts) : null,
        supported_reasoning_levels: efforts.map((effort) => ({
          effort,
          description: effortDescription(effort)
        })),
        shell_type: "unified_exec",
        visibility: "list",
        supported_in_api: true,
        priority: index + 1,
        support_verbosity: false,
        default_verbosity: null,
        apply_patch_tool_type: "freeform",
        truncation_policy: { mode: "tokens", limit: 10000 },
        experimental_supported_tools: [],
        input_modalities: seesImages ? ["text", "image"] : ["text"],
        // Codex reads this as the share of the model's window it may fill
        // before compacting. magpie's codexcat sets 95, which on a ~1M-token
        // window means Codex does not condense until roughly 950k tokens are
        // in the request — by then a long conversation has spent most of its
        // life with a prompt so large the cache prefix stopped being extended,
        // and every turn is billed on a large, poorly-reused prompt. 70 leaves
        // a working set where the prefix is still being written, and still
        // gives a long conversation far more room than Codex's own default.
        // A model that declares no window keeps the old value: with no
        // capacity to divide, an invented one is worse than the vendor's.
        effective_context_window_percent: model.context ? 70 : 95,
        context_window: model.context || undefined,
        service_tiers: [],
        supports_search_tool: true,
        supports_parallel_tool_calls: true,
        supports_reasoning_summaries: efforts.length > 0
      };
    })
  };
}

function defaultEffort(efforts) {
  for (const preferred of ["medium", "high", "low"]) {
    if (efforts.includes(preferred)) return preferred;
  }
  return efforts.find((effort) => effort !== "none") || efforts[0];
}

function effortDescription(effort) {
  return {
    none: "No additional reasoning",
    minimal: "Minimal reasoning for the fastest responses",
    low: "Fast responses with lighter reasoning",
    medium: "Balances speed and reasoning depth for everyday tasks",
    high: "Greater reasoning depth for complex problems",
    xhigh: "Extra high reasoning depth for complex problems",
    max: "Maximum reasoning depth for the hardest problems",
    ultra: "Maximum reasoning with automatic task delegation"
  }[effort] || `${effort} reasoning`;
}

function catalogText(models) {
  return `${JSON.stringify(catalog(models), null, 2)}\n`;
}

function hash(text) {
  return createHash("sha256").update(text).digest("hex");
}

function catalogPathOf(configPath) {
  return path.join(path.dirname(configPath), CATALOG_FILE);
}

async function readText(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

/** Whether the config points at this gateway as its provider, at the top. */
function wiredToLane(text) {
  return unquote(getTop(text, "model_provider")) === PROVIDER;
}

function catalogNamedLane(configPath, text) {
  const configured = unquote(getTop(text, "model_catalog_json"));
  if (!configured) return false;
  return path.resolve(path.dirname(configPath), configured) === catalogPathOf(configPath);
}

function expectedTable(gateway, token) {
  return providerTable(gateway, token);
}

/** Rewrite the provider table when drift left it pointing somewhere else. */
function repairTable(text, gateway, token) {
  const block = getTable(text, `model_providers.${PROVIDER}`);
  if (!block) return { text, changed: false };
  if (block === expectedTable(gateway, token)) return { text, changed: false };
  return { text: setTable(text, `model_providers.${PROVIDER}`, expectedTable(gateway, token)), changed: true };
}

export async function connectCodex({ env = process.env, gateway = gatewayBase(), providerModels } = {}) {
  // Ask for the catalogue before touching anything: a provider that cannot be
  // reached must not leave config.toml pointing at a gateway whose wiring
  // state was never recorded.
  let models = null;
  if (typeof providerModels === "function") models = await providerModels();

  const configPath = codexConfigPath(env);
  const state = await readState(env);
  const text = await readText(configPath);
  const existing = state[PROVIDER];
  // On a reconnect we keep the snapshot made the first time: replacing it
  // with Lane's own values would leave disconnect nothing to restore.
  const saved = existing || {
    previous: {
      model_provider: getTop(text, "model_provider"),
      model_catalog_json: getTop(text, "model_catalog_json")
    }
  };

  // The key the gateway mints for Codex is the one written into the provider
  // table. It is stable across reconnects and restarts of the gateway.
  const token = await ensureAgentKey("codex", env);

  let next = setTop(text, "model_provider", `"${PROVIDER}"`);
  next = setTop(next, "model_catalog_json", `"${CATALOG_FILE}"`);
  const block = expectedTable(gateway, token);
  next = getTable(next, `model_providers.${PROVIDER}`)
    ? setTable(next, `model_providers.${PROVIDER}`, block)
    : `${next.replace(/\s*$/, "\n\n")}${block}`;

  // The provider table and the catalogue are written before the state commit,
  // so a state write that fails leaves a client whose config already points at
  // Lane — and disconnect, finding no record, reported "nothing to do". The
  // intent is recorded first instead: a record marked `connected: false`
  // carries the snapshot a rollback needs, and the commit below promotes it.
  state[PROVIDER] = {
    ...saved,
    connected: false,
    gateway,
    configPath,
    token,
    ...(models ? { catalogHash: hash(catalogText(models)) } : {}),
    pendingConnect: true
  };
  await writeState(state, env);

  try {
    if (models) await writeTextAtomic(catalogPathOf(configPath), catalogText(models));
    await writeTextAtomic(configPath, next);
  } catch (error) {
    // The config was not committed (or only the catalogue was): undo the
    // catalogue if it landed, so the machine is back where it started.
    if (models) await fs.rm(catalogPathOf(configPath), { force: true }).catch(() => {});
    delete state[PROVIDER];
    await writeState(state, env).catch(() => {});
    throw error;
  }

  delete state[PROVIDER].pendingConnect;
  state[PROVIDER].connected = true;
  await writeState(state, env);
  return { agent: "codex", connected: true, gateway, restartRequired: true };
}

/**
 * Re-write the catalogue and repair a provider table that drifted (a port of
 * magpie's Agent.Sync). Called from the status poll, so a Codex the user or
 * another tool half-edited heals itself without a reconnect.
 */
export async function syncCodexCatalog({ env = process.env, models = [] } = {}) {
  const state = await readState(env);
  const saved = state[PROVIDER];
  if (!saved?.connected) return { changed: false };
  const configPath = saved.configPath || codexConfigPath(env);
  const text = await readText(configPath);
  if (!text || !wiredToLane(text) || !catalogNamedLane(configPath, text)) return { changed: false };

  let changed = false;
  let next = text;
  if (saved.token) {
    const repaired = repairTable(next, saved.gateway || gatewayBase(), saved.token);
    next = repaired.text;
    changed = changed || repaired.changed;
  }
  if (changed) await writeTextAtomic(configPath, next);

  const body = catalogText(models);
  const catalogPath = catalogPathOf(configPath);
  const current = await readText(catalogPath);
  if (current === body) return { changed };
  await writeTextAtomic(catalogPath, body);
  state[PROVIDER] = { ...saved, catalogHash: hash(body) };
  await writeState(state, env);
  return { changed: true };
}

export async function disconnectCodex({ env = process.env } = {}) {
  const configPath = codexConfigPath(env);
  const state = await readState(env);
  const saved = state[PROVIDER];
  if (!saved) return { agent: "codex", connected: false, changed: false };
  const text = await readText(configPath);

  // Restore only the top-level keys Lane took over. The provider table stays:
  // threads started on it are listed by that provider and cannot be reopened
  // once the table is gone (magpie's codexIn, "The table stays once written").
  const previous = saved.previous?.model_provider;
  let next = previous
    ? setTop(text, "model_provider", previous)
    : removeTop(text, ["model_provider"]);
  const previousCatalog = saved.previous?.model_catalog_json;
  next = previousCatalog
    ? setTop(next, "model_catalog_json", previousCatalog)
    : removeTop(next, ["model_catalog_json"]);

  if (next !== text) await writeTextAtomic(configPath, next);

  // Only take away a catalogue that is still the one Lane wrote; one the
  // user edited since is left in place, unlinked from the config.
  if (!previousCatalog) {
    const current = await readText(catalogPathOf(configPath));
    if (!current || !saved.catalogHash || hash(current) === saved.catalogHash) {
      await fs.rm(catalogPathOf(configPath), { force: true });
    }
  }
  delete state[PROVIDER];
  await writeState(state, env);
  return { agent: "codex", connected: false, changed: true, restartRequired: true };
}
