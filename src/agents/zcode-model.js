/**
 * What ZCode is told about each of Lane's models.
 *
 * ZCode keeps a provider's models in two places, and both need the same
 * facts: `provider_config.json` (3.14 on) carries them as per-model rules,
 * `config.json` (before 3.14) as a provider entry's `models` map. ZCode's own
 * defaults for a model it has no rule for are poor — a 32000-token reply cap
 * and thinking as a plain on/off switch — so a model Lane lists without them
 * looks broken rather than limited.
 *
 * Everything here is a pure function of Lane's own model objects
 * (src/workbuddy.js `modelDetails`), so the mapping is unit-testable without
 * a file or a client.
 */
import { modelLabel } from "../models.js";

export const PROVIDER_ID = "lane";
export const PROVIDER_NAME = "Lane";

// Some vendors report their context window as the reply limit (grok's
// 500000); ZCode would then offer a reply that long. Cap it the way magpie
// does.
export const ZCODE_MAX_OUTPUT = 128000;

// ZCode has no default of its own for a model it does not know; this is the
// value magpie uses, and it is only reached when Lane itself has no context
// for the model (a partial catalogue, a fallback entry).
export const ZCODE_DEFAULT_CONTEXT = 200000;

// ZCode's API formats in provider_config.json (`api.type`) and the `kind`
// each is in config.json, as ZCode maps one to the other.
export const ZCODE_KINDS = {
  "anthropic-messages": "anthropic",
  "openai-chat-completions": "openai-compatible",
  "openai-responses": "openai"
};

export const ZCODE_FORMATS = Object.fromEntries(
  Object.entries(ZCODE_KINDS).map(([format, kind]) => [kind, format])
);

// How many values Lane remembers having written for one model's reply limit
// or default reasoning level. A value in the file that is none of them is the
// user's and stays; see keptOutput and keptLevel.
export const REMEMBERED_VALUES = 8;

/**
 * A model's reasoning levels as ZCode names them: "disabled" turns thinking
 * off, any other value is sent as the effort. `null` means the model has no
 * reasoning at all, which is different from an empty list.
 */
export function zcodeLevels(efforts) {
  if (!Array.isArray(efforts)) return null;
  const out = [];
  for (const effort of efforts) {
    if (typeof effort !== "string" || !effort) continue;
    const level = effort === "none" ? "disabled" : effort;
    if (!out.includes(level)) out.push(level);
  }
  return out.length ? out : null;
}

/**
 * The level ZCode starts a model on: "medium" where the model has it, else
 * the middle level that still thinks.
 */
export function zcodeDefaultLevel(levels) {
  if (!Array.isArray(levels) || !levels.length) return "";
  if (levels.includes("medium")) return "medium";
  const on = levels.filter((level) => level !== "disabled");
  if (!on.length) return levels[0];
  return on[Math.floor(on.length / 2)];
}

/** A model's reply limit, capped; 0 when Lane knows of none. */
export function zcodeOutput(model) {
  const value = Number(model?.output);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(value, ZCODE_MAX_OUTPUT);
}

/** A model's context window; 0 when Lane knows of none. */
export function zcodeContext(model) {
  const value = Number(model?.context);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** The input kinds ZCode is told the model takes. */
export function zcodeInputs(model) {
  return model?.image ? ["text", "image"] : ["text"];
}

/**
 * magpie's kept-value rule: Lane writes its models whole, so a value already
 * in the file is told apart by what Lane has wanted there. `want` is Lane's
 * value now, `have` the file's, `was` the values Lane has written before. One
 * in the file that is none of them is the user's, and stays.
 */
function kept(want, have, was) {
  const recorded = Array.isArray(was) ? was : [];
  if (want === "" || want === 0) return { value: want, was: recorded };
  if (have !== "" && have !== 0 && have !== want && !recorded.includes(have)) {
    return { value: have, was: recorded };
  }
  const next = recorded.includes(want) ? recorded : [...recorded, want].slice(-REMEMBERED_VALUES);
  return { value: want, was: next };
}

/** A model's reply limit, keeping one the user typed into ZCode. */
export function keptOutput(want, have, was) {
  return kept(want, have, was);
}

/** A model's default reasoning level, keeping one the user set in ZCode. */
export function keptLevel(want, have, was) {
  return kept(want, have, was);
}

/**
 * The per-model rules for provider_config.json's
 * `config.modelConfigRules.providerModelRules`.
 *
 * `kept` carries the reply limits and default levels that survived
 * keptOutput/keptLevel, so a value the user edited in ZCode is written back
 * rather than overwritten.
 */
export function zcodeModelRules(models = [], keptByModel = {}) {
  const rules = [];
  for (const model of Array.isArray(models) ? models : []) {
    if (!model?.id) continue;
    const properties = { inputFormat: { supportsImage: Boolean(model.image) } };
    const context = zcodeContext(model);
    if (context) properties.contextWindow = context;

    const config = { properties };
    const specs = {};
    const output = keptByModel[model.id]?.output ?? zcodeOutput(model);
    if (output > 0) specs.maxOutputTokens = { max: output };
    const levels = zcodeLevels(model.efforts);
    if (levels) specs.reasoningLevel = { values: levels };
    if (Object.keys(specs).length) config.optionSpecs = specs;

    rules.push({ providerId: PROVIDER_ID, modelId: model.id, config });
  }
  return rules;
}

/**
 * The `models` map for config.json's `provider.lane.models`, the shape the
 * ZCode before 3.14 reads.
 */
export function zcodeCatalog(models = [], keptByModel = {}) {
  const out = {};
  for (const model of Array.isArray(models) ? models : []) {
    if (!model?.id) continue;
    const limit = { context: zcodeContext(model) || ZCODE_DEFAULT_CONTEXT };
    const output = keptByModel[model.id]?.output ?? zcodeOutput(model);
    if (output > 0) limit.output = output;
    const entry = {
      // ZCode lists this name; the provider suffix keeps two same-named
      // upstream models apart in its picker.
      name: modelLabel(model),
      limit,
      modalities: { input: zcodeInputs(model), output: ["text"] }
    };
    const levels = zcodeLevels(model.efforts);
    if (levels) {
      entry.reasoning = {
        enabled: true,
        levels,
        defaultLevel: keptByModel[model.id]?.level ?? zcodeDefaultLevel(levels)
      };
    }
    out[model.id] = entry;
  }
  return out;
}

/**
 * The API format Lane's provider has in ZCode's files: the one the user
 * picked in ZCode's settings, else Anthropic Messages.
 *
 * Lane writes both files together, so where they differ the user changed one
 * of them in ZCode — the one written last has their choice.
 */
export function zcodeFormatFrom(ruleType, kindType, ruleNewer) {
  const rule = ZCODE_KINDS[ruleType] ? ruleType : "";
  const kind = ZCODE_FORMATS[kindType] || "";
  if (!rule && !kind) return "anthropic-messages";
  if (!rule) return kind;
  if (!kind || kind === rule) return rule;
  return ruleNewer ? rule : kind;
}

/**
 * Whether `base` is an http(s) address whose host is not this machine's
 * loopback — a Lane running on another machine (a NAS), which a sync leaves
 * where the user put it instead of pointing back at this gateway.
 */
export function onAnotherMachine(base) {
  let url;
  try {
    url = new URL(String(base));
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname;
  if (!host) return false;
  if (host === "localhost") return false;
  if (host === "[::1]" || host === "::1") return false;
  if (/^127\./.test(host)) return false;
  if (host === "0.0.0.0" || host === "[::]") return false;
  return true;
}

/**
 * `previous` with the keys Lane owns taken from `next`, everything else the
 * user's kept.
 *
 * A key Lane adds is written; a key the user added in ZCode is kept; a key
 * both know is Lane's. This is what makes a reconnect non-destructive: the
 * user's rename, their `enabled: false`, their own provider settings all
 * survive it.
 */
export function mergeUserKept(previous, next, owned) {
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) return next;
  const mine = Array.isArray(owned) ? owned : [];
  const out = { ...previous };
  for (const [key, value] of Object.entries(next)) {
    if (mine.includes(key) || !(key in previous)) out[key] = value;
  }
  return out;
}
