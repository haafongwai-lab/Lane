import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { readState, writeState, writeTextAtomic } from "./store.js";
import { gatewayBase } from "../config.js";
import { ensureAgentKey } from "../agent-keys.js";
import { userProfile } from "../winenv.js";
import { fallbackModels } from "../models.js";
import { writeJsonAtomic } from "./json-doc.js";
import {
  PROVIDER_ID,
  PROVIDER_NAME,
  ZCODE_KINDS,
  keptLevel,
  keptOutput,
  onAnotherMachine,
  zcodeCatalog,
  zcodeDefaultLevel,
  zcodeFormatFrom,
  zcodeLevels,
  zcodeModelRules,
  zcodeOutput
} from "./zcode-model.js";

/**
 * ZCode (Zhipu's desktop app) keeps its providers in a plain JSON file: each
 * entry in `config.providerConfigRules.providerRules` names a provider, and a
 * rule without a `templateId` is complete on its own — its `config.api.baseUrl`
 * becomes the endpoint its requests go to, its `config.api.type` picks the
 * protocol. Lane writes one such rule pointing at the gateway, and removes
 * it on disconnect, leaving the user's other providers untouched.
 *
 * The file also carries the user's API keys and everything else ZCode stores
 * about providers, so it is edited as a whole parsed document with only the
 * Lane paths touched — never reformatted or rebuilt.
 *
 * Two files, not one. ZCode 3.14 moved its providers to
 * `v2/provider_config.json` and reads `v2/config.json` only once, to import
 * them, so a provider added there later never reaches its picker. A ZCode
 * before 3.14 reads `config.json` and nothing else. Lane writes both, so the
 * older client sees its models too; each file's own keys are preserved, and
 * only `provider.lane` and Lane's own rules are touched.
 *
 * ZCode 3.14 to 4.0.0 re-reads provider_config.json every second while it
 * runs (its NodePersonalProviderConfigRepository polls it) and its picker
 * follows, so a connect needs no restart and Lane no longer asks for one.
 */

// The container keys Lane may create in provider_config.json. Disconnect
// removes the ones Lane created and left empty, so the document goes back to
// what the user had; the ones that were already there are only cleaned of
// Lane's own entries. A snapshot of which existed is what makes that
// distinction — emptiness alone cannot, because the user may have had an
// empty container of their own.
const CONTAINERS = [
  "schemaVersion",
  "config",
  "config.providerConfigRules",
  "config.providerConfigRules.providerRules",
  "config.providerOrder",
  "config.modelConfigRules",
  "config.modelConfigRules.providerModelRules"
];

// The same for the legacy config.json, which is OpenCode's provider shape.
const LEGACY_CONTAINERS = ["provider", `provider.${PROVIDER_ID}`];

/**
 * Lane's fallback catalogue, used only when the account's list is unavailable
 * at connect time.
 *
 * It is the gateway's own default list rather than a second copy of it: the
 * two had already drifted (this file said the `auto` window was 256000 where
 * src/models.js says 168000), and the value now reaches ZCode as a real
 * context window, so a stale copy would be a wrong number in the client
 * rather than a missing row.
 */
function fallbackCatalogue() {
  return fallbackModels().map((model) => ({
    id: model.id,
    name: model.name || model.id,
    context: Number(model.context) || 0
  }));
}

// A file that is not a JSON object — null, an array, a number, a string — is
// not a document Lane can edit in place. A null used to crash on its first
// property access, and an array was worse: Lane reported success, asked for a
// restart, and the file came out of it unchanged.
function shapeError(file) {
  return new Error(`ZCode config must be a JSON object (${file})`);
}

/**
 * A config file as a parsed document, with the text it came from (so a CRLF
 * file stays CRLF) and whether it was there at all.
 *
 * `existed` is not the same as non-empty text: a file ZCode created as `{}`
 * is the user's and must be kept, while one Lane created from nothing must be
 * removed again on disconnect rather than left as `{"schemaVersion": 1}`.
 */
async function readDocument(file) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { text: "", document: {}, existed: false };
    throw error;
  }
  if (!text.trim()) return { text, document: {}, existed: true };
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`ZCode config is not valid JSON (${file}): ${error.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw shapeError(file);
  return { text, document: parsed, existed: true };
}

function rooted(value) {
  return typeof value === "string" && value !== "" && path.isAbsolute(value);
}

/**
 * Put both provider files back the way they were before a failed connect.
 *
 * The in-memory copies carry the text read at the start, including the user's
 * other providers. They are not written to wiring.json (that would be a second
 * plaintext copy of every API key); they only live through this call. A file
 * that did not exist is removed rather than left as a Lane shell. Returns
 * false when at least one restore failed, which is the signal to keep the
 * pending wiring record so a later disconnect can finish the cleanup.
 */
async function restoreZcodeFiles(paths, primary, legacy) {
  let restored = true;
  for (const [file, original] of [[paths.config, primary], [paths.legacy, legacy]]) {
    try {
      if (original.existed) await writeTextAtomic(file, original.text);
      else await fs.rm(file, { force: true });
    } catch {
      restored = false;
    }
  }
  return restored;
}

/**
 * The user's home folder as ZCode reads it.
 *
 * ZCode is a Node app: it takes `$HOME` before `os.homedir()` on every OS, for
 * its data folder, its settings, and the skills and MCP servers it reads. On
 * Windows a `HOME` the user set (for Git Bash, MSYS2 or Emacs) is where ZCode
 * keeps everything, and Lane writing under `USERPROFILE` put the provider
 * where ZCode never looked: connected, no error, and no Lane in ZCode.
 */
export function zcodeUserHome(env = process.env) {
  const home = typeof env.HOME === "string" ? env.HOME.trim() : "";
  if (rooted(home)) return path.resolve(home);
  return userProfile(env);
}

// ZCode's data folder can be moved in its own settings (数据存储路径). The
// choice stays in the home folder's .zcode/v2/setting.json as `dataBaseDir`,
// which ZCode's main process reads before anything else, and its .zcode/v2
// follows it from the next start — providers, sign-in, sessions. Skills,
// AGENTS.md and the CLI's config.json stay under the home folder whatever it
// says, so only the provider files move.
const dataDirCache = new Map();

/** The folder a moved data storage path names, or the user's home. */
export function zcodeDataIn(userHome) {
  const setting = path.join(userHome, ".zcode", "v2", "setting.json");
  let stamp;
  try {
    stamp = fsSync.statSync(setting).mtimeMs;
  } catch {
    dataDirCache.delete(userHome);
    return userHome;
  }
  const cached = dataDirCache.get(userHome);
  if (cached && cached.stamp === stamp) return cached.dir;
  let dir = userHome;
  try {
    const parsed = JSON.parse(fsSync.readFileSync(setting, "utf8"));
    const value = typeof parsed?.dataBaseDir === "string" ? parsed.dataBaseDir.trim() : "";
    // A value that is not an absolute path is ignored, as ZCode ignores one.
    if (rooted(value)) dir = path.resolve(value);
  } catch {
    dir = userHome;
  }
  dataDirCache.set(userHome, { stamp, dir });
  return dir;
}

/** Test seam: forget the cached data-folder choice. */
export function forgetZcodeDataDir() {
  dataDirCache.clear();
}

/**
 * The .zcode folder ZCode reads for the things its data storage path does not
 * move: skills, AGENTS.md and the CLI's config.json. `ZCODE_HOME` when set (a
 * test, a portable install), else `.zcode` under the home folder ZCode reads.
 */
export function zcodeDir(env = process.env) {
  if (env.ZCODE_HOME) return path.resolve(env.ZCODE_HOME);
  return path.join(zcodeUserHome(env), ".zcode");
}

export function zcodePaths(env = process.env) {
  // `home` is the .zcode folder — where the skills, AGENTS.md and the CLI's
  // config.json live, which a moved data storage path does not move. `dir` is
  // the v2 folder that does, and it is where the provider files live.
  const home = zcodeDir(env);
  const moved = env.ZCODE_HOME ? home : path.join(zcodeDataIn(zcodeUserHome(env)), ".zcode");
  const dir = path.join(moved, "v2");
  return {
    home,
    dir,
    config: path.join(dir, "provider_config.json"),
    legacy: path.join(dir, "config.json")
  };
}

// ---- reading what ZCode's documents already say -----------------------------

function hasPath(document, dotted) {
  let at = document;
  for (const part of dotted.split(".")) {
    if (!at || typeof at !== "object" || Array.isArray(at) || !(part in at)) return false;
    at = at[part];
  }
  return true;
}

function snapshot(document, keys) {
  const out = {};
  for (const key of keys) out[key] = hasPath(document, key);
  return out;
}

function objectAt(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function laneRuleOf(document) {
  const rules = document?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return null;
  return rules.find((item) => item?.providerId === PROVIDER_ID) || null;
}

function laneModelRulesOf(document) {
  const rules = document?.config?.modelConfigRules?.providerModelRules;
  if (!Array.isArray(rules)) return [];
  return rules.filter((item) => item?.providerId === PROVIDER_ID);
}

function laneLegacyOf(document) {
  return objectAt(document?.provider?.[PROVIDER_ID]);
}

/**
 * The API format Lane's provider has in ZCode's files in `dir`.
 *
 * The user may pick a different format in ZCode's own provider settings. Lane
 * writes both files together, so where they disagree the user changed one of
 * them: the one written last carries their choice, and it is carried to the
 * other on the next sync. Only a format ZCode itself knows counts.
 */
export async function zcodeFormat(dir) {
  const ruleFile = path.join(dir, "provider_config.json");
  const legacyFile = path.join(dir, "config.json");
  const rule = await readDocument(ruleFile).catch(() => ({ document: {} }));
  const legacy = await readDocument(legacyFile).catch(() => ({ document: {} }));
  const ruleType = objectAt(laneRuleOf(rule.document)?.config?.api)?.type || "";
  const kind = laneLegacyOf(legacy.document)?.kind || "";
  let ruleNewer = true;
  try {
    ruleNewer = (await fs.stat(ruleFile)).mtimeMs >= (await fs.stat(legacyFile)).mtimeMs;
  } catch {
    // A missing file has no choice of its own; zcodeFormatFrom handles it.
  }
  return zcodeFormatFrom(ruleType, kind, ruleNewer);
}

/**
 * The address and key Lane's provider is synced with.
 *
 * A provider the user pointed at a Lane on another machine (a NAS, a box that
 * is always on) keeps that address and its key: a sync is there to bring the
 * models up to date, not to drag the provider back to this machine. An
 * address on this machine's loopback is Lane's own and follows the gateway,
 * so a port change still reaches the client.
 */
function keptAddress(was, wasKey, gateway, key) {
  if (!was || !onAnotherMachine(was)) return { base: gateway, token: key };
  const token = wasKey || key;
  return { base: was, token };
}

/**
 * The reply limit and default level each of Lane's models already has in the
 * user's files.
 *
 * Lane writes its models whole, so a value in the file cannot be told from one
 * the user typed there by inspection. The record of what Lane has wanted for a
 * model (state.zcode.wanted) is what separates them: a value in the file that
 * is none of them is the user's and stays.
 */
function valuesInFiles(document, legacy) {
  const out = { output: {}, level: {} };
  for (const rule of laneModelRulesOf(document)) {
    const id = rule?.modelId;
    if (!id) continue;
    const max = Number(rule?.config?.optionSpecs?.maxOutputTokens?.max);
    if (Number.isFinite(max) && max > 0) out.output[id] = max;
  }
  const models = objectAt(laneLegacyOf(legacy)?.models);
  if (models) {
    for (const [id, entry] of Object.entries(models)) {
      const item = objectAt(entry);
      if (!item) continue;
      if (!(id in out.output)) {
        const output = Number(item.limit?.output);
        if (Number.isFinite(output) && output > 0) out.output[id] = output;
      }
      const level = item.reasoning?.defaultLevel;
      if (typeof level === "string" && level) out.level[id] = level;
    }
  }
  return out;
}

/**
 * What Lane will write per model, and the record to keep of it.
 *
 * `keptByModel` is read by zcodeModelRules and zcodeCatalog; `wanted` is what
 * goes back into wiring.json so the next sync can tell Lane's own old values
 * from the user's edits.
 */
function keepPerModel(models, inFiles, wanted) {
  const keptByModel = {};
  const output = {};
  const level = {};
  for (const model of models) {
    const id = model.id;
    const outputKept = keptOutput(zcodeOutput(model), inFiles.output[id] || 0, wanted?.output?.[id]);
    const levels = zcodeLevels(model.efforts);
    let levelKept = { value: "", was: wanted?.level?.[id] || [] };
    if (levels) {
      levelKept = keptLevel(zcodeDefaultLevel(levels), inFiles.level[id] || "", levelKept.was);
    }
    keptByModel[id] = { output: outputKept.value, level: levelKept.value };
    if (outputKept.value > 0 && outputKept.was.length) output[id] = outputKept.was;
    if (levelKept.value && levelKept.was.length) level[id] = levelKept.was;
  }
  // A model the catalogue no longer has leaves no record behind: the user's
  // value for it went with the model.
  return { keptByModel, wanted: { output, level } };
}

// ---- the two documents ------------------------------------------------------

function buildRule({ gateway, apiKey, format, models, previous }) {
  const ids = models.map((model) => model.id);
  const config = {
    group: "standard-personal",
    access: { type: "api-key", apiKey },
    api: { type: format, baseUrl: gateway },
    personalModelIds: ids,
    modelOrder: ids
  };
  // What the user set on this provider in ZCode stays: a header they added, a
  // key-management link, another group. The address, key, format and model
  // lists are Lane's, so those four are never taken from `previous`.
  const own = objectAt(previous?.config);
  if (own) {
    for (const [key, value] of Object.entries(own)) {
      if (!(key in config)) config[key] = value;
    }
  }
  const rule = { providerId: PROVIDER_ID, providerName: PROVIDER_NAME, enabled: true, config };
  if (previous) {
    // A provider turned off in ZCode stays off, and one the user renamed keeps
    // their name: a reconnect is not their settings page.
    if (previous.enabled === false) rule.enabled = false;
    const name = typeof previous.providerName === "string" ? previous.providerName.trim() : "";
    if (name) rule.providerName = name;
    for (const [key, value] of Object.entries(previous)) {
      if (!(key in rule)) rule[key] = value;
    }
  }
  return rule;
}

function buildLegacyEntry({ gateway, apiKey, format, models, keptByModel, previous }) {
  const entry = {
    name: PROVIDER_NAME,
    kind: ZCODE_KINDS[format] || "anthropic",
    enabled: true,
    source: "custom",
    options: { apiKey, baseURL: gateway },
    models: zcodeCatalog(models, keptByModel)
  };
  if (previous) {
    if (previous.enabled === false) entry.enabled = false;
    const name = typeof previous.name === "string" ? previous.name.trim() : "";
    if (name) entry.name = name;
    for (const [key, value] of Object.entries(previous)) {
      if (!(key in entry)) entry[key] = value;
    }
  }
  return entry;
}

// ---- connect ----------------------------------------------------------------

export async function connectZcode({
  env = process.env,
  gateway = gatewayBase(),
  providerModels
} = {}) {
  const paths = zcodePaths(env);
  const state = await readState(env);
  const prior = state.zcode || null;
  const saved = state.zcode || {};

  const primary = await readDocument(paths.config);
  const document = primary.document;
  const before = snapshot(document, CONTAINERS);

  const legacyRead = await readDocument(paths.legacy);
  const legacy = legacyRead.document;
  const beforeLegacy = snapshot(legacy, LEGACY_CONTAINERS);

  let models = [];
  let modelsKnown = typeof providerModels !== "function";
  try {
    if (typeof providerModels === "function") {
      models = await providerModels();
      modelsKnown = Array.isArray(models);
      if (!modelsKnown) models = [];
    }
  } catch {
    models = [];
    modelsKnown = false;
  }
  // An empty list is a real answer once the user has added no models (the
  // gateway would reject every one), not a reason to write the fallback ids
  // that happen to be built into Lane. Fall back only when the catalogue could
  // not be read at all.
  if (!modelsKnown) models = fallbackCatalogue();
  models = (Array.isArray(models) ? models : []).filter((model) => model?.id);

  const format = await zcodeFormat(paths.dir);
  const previousRule = laneRuleOf(document);
  const previousLegacy = laneLegacyOf(legacy);
  const inFiles = valuesInFiles(document, legacy);
  const { keptByModel, wanted } = keepPerModel(models, inFiles, saved.wanted);

  const gatewayUrl = String(gateway).replace(/\/+$/, "");
  const key = await ensureAgentKey("zcode", env);
  const address = keptAddress(
    objectAt(previousRule?.config?.api)?.baseUrl || objectAt(previousLegacy?.options)?.baseURL,
    objectAt(previousRule?.config?.access)?.apiKey || objectAt(previousLegacy?.options)?.apiKey,
    gatewayUrl,
    key
  );

  // -- provider_config.json ---------------------------------------------------
  document.schemaVersion = document.schemaVersion ?? 1;
  const config = document.config ?? {};
  if (!objectAt(config)) {
    throw new Error(`ZCode provider config must have an object "config" (${paths.config})`);
  }
  document.config = config;
  const providerRules = config.providerConfigRules ?? {};
  if (!objectAt(providerRules)) {
    throw new Error(`ZCode providerConfigRules must be an object (${paths.config})`);
  }
  config.providerConfigRules = providerRules;
  if (providerRules.providerRules != null && !Array.isArray(providerRules.providerRules)) {
    throw new Error(`ZCode providerRules must be an array (${paths.config})`);
  }
  const list = (providerRules.providerRules ??= []);
  const rule = buildRule({
    gateway: address.base,
    apiKey: address.token,
    format,
    models,
    previous: previousRule
  });
  const existing = list.findIndex((item) => item?.providerId === PROVIDER_ID);
  if (existing >= 0) list[existing] = rule;
  else list.push(rule);

  // The model rules are what give ZCode a context window, an input set and
  // reasoning levels per model. Without them it caps every reply at 32000
  // tokens and offers thinking as a plain on/off switch.
  const modelConfig = config.modelConfigRules ?? {};
  if (!objectAt(modelConfig)) {
    throw new Error(`ZCode modelConfigRules must be an object (${paths.config})`);
  }
  config.modelConfigRules = modelConfig;
  const modelRules = modelConfig.providerModelRules ?? [];
  if (!Array.isArray(modelRules)) {
    throw new Error(`ZCode providerModelRules must be an array (${paths.config})`);
  }
  modelConfig.providerModelRules = [
    ...modelRules.filter((item) => item?.providerId !== PROVIDER_ID),
    ...zcodeModelRules(models, keptByModel)
  ];

  // A fresh config has no order yet; creating one puts Lane ahead of whatever
  // the user adds later. An existing order that already holds Lane is left
  // exactly as it is: a reconnect must not undo the user demoting Lane below
  // their default provider.
  if (!Array.isArray(config.providerOrder)) {
    config.providerOrder = [PROVIDER_ID];
  } else if (!config.providerOrder.includes(PROVIDER_ID)) {
    config.providerOrder = [PROVIDER_ID, ...config.providerOrder];
  }

  // -- config.json (ZCode before 3.14) ---------------------------------------
  // This file carries the user's own providers and their MCP servers, so it is
  // edited in place: only provider.lane is written.
  legacy.provider = objectAt(legacy.provider) || {};
  legacy.provider[PROVIDER_ID] = buildLegacyEntry({
    gateway: address.base,
    apiKey: address.token,
    format,
    models,
    keptByModel,
    previous: previousLegacy
  });

  // Two-phase connect. The record goes down before either client file: a
  // state write that fails after the files landed used to leave ZCode wired
  // to Lane with no snapshot for disconnect, so 断开 could only say "nothing
  // to do". The pending record carries the same before/existed fields the
  // committed one does; the files are written below and only then promoted.
  const pending = {
    connected: false,
    pendingConnect: true,
    gateway: address.base,
    configPath: paths.config,
    legacyPath: paths.legacy,
    before,
    beforeLegacy,
    existed: primary.existed,
    existedLegacy: legacyRead.existed,
    wanted
    // The file's previous text is deliberately not kept here: it carries the
    // user's API keys for every provider, and a second plaintext copy in
    // wiring.json would outlive its purpose — disconnect removes Lane's rule
    // from the live file rather than restoring bytes, because ZCode rewrites
    // the file while running.
  };
  state.zcode = { ...pending };
  await writeState(state, env);

  const settleFailedConnect = async (error) => {
    // A half-written pair is worse than no connect. Put both files back from
    // the copies read above; if that cannot be done, leave the pending record
    // in place so a disconnect can still remove Lane's rule from the live
    // files. When the rollback worked, the previous record — a reconnect that
    // failed must not erase a connection that is still in the files — is the
    // truthful state again.
    const restored = await restoreZcodeFiles(paths, primary, legacyRead);
    if (restored) {
      if (prior) state.zcode = prior;
      else delete state.zcode;
    } else {
      state.zcode = { ...pending };
    }
    await writeState(state, env).catch(() => {});
    throw error;
  };

  try {
    await writeJsonAtomic(paths.config, document, primary.text);
    await writeJsonAtomic(paths.legacy, legacy, legacyRead.text);
  } catch (error) {
    return settleFailedConnect(error);
  }

  // The client files are the commit point. The final state write promotes the
  // pending record; if it fails, roll the files back and restore the previous
  // record rather than claiming a connection Lane cannot account for.
  try {
    state.zcode = { ...pending, connected: true };
    delete state.zcode.pendingConnect;
    await writeState(state, env);
  } catch (error) {
    return settleFailedConnect(error);
  }

  return {
    agent: "zcode",
    connected: true,
    gateway: address.base,
    models: models.length,
    format,
    configPath: paths.config,
    // ZCode 3.14 on re-reads provider_config.json every second, so a connect
    // is live without a restart. A client before 3.14 picks the change up on
    // its next start; that is a property of the client, not a step for the
    // user, and asking every user to restart would be wrong for most of them.
    restartRequired: false
  };
}

// ---- sync -------------------------------------------------------------------

/**
 * ZCode keeps the provider's model ids in its own file rather than asking the
 * endpoint, so the list Lane wrote at connect time is all it will ever offer.
 * Switching to an account on another site changes the catalogue behind the
 * same gateway URL (the international build serves 26 models where the
 * domestic one serves 19), and ZCode went on showing the ids captured at
 * connect — every model unique to the new account was missing until the user
 * disconnected and reconnected.
 *
 * The user may have reordered or pruned the list in ZCode's own UI, so this
 * refreshes only when Lane's rule is in place and something actually differs.
 * Order is preserved where the ids survive: the user's arrangement comes
 * first, new ids join at the end, and ids the new account cannot serve leave.
 */
export async function syncZcodeCatalog({ env = process.env, models = [] } = {}) {
  // An empty list is meaningful: every model has been removed from the
  // allowlist, and ZCode must stop offering the old ids. Only a catalogue that
  // was not an array is left alone.
  if (!Array.isArray(models)) return { changed: false };
  const state = await readState(env);
  const saved = state.zcode;
  if (!saved?.connected) return { changed: false };
  const paths = zcodePaths(env);

  let primary;
  try {
    primary = await readDocument(paths.config);
  } catch {
    // Not ours to rewrite; the user is looking at a file Lane cannot parse.
    return { changed: false, warning: "provider config is not valid JSON" };
  }
  if (!primary.text) return { changed: false };
  const document = primary.document;
  const rule = laneRuleOf(document);
  // Disconnected by hand, or the rule was replaced: nothing to sync into.
  if (!rule || !rule.config) return { changed: false };

  const available = models.filter((model) => model?.id);
  const ids = available.map((model) => model.id);
  const next = orderModels(ids, rule.config.personalModelIds);
  const current = Array.isArray(rule.config.personalModelIds) ? rule.config.personalModelIds : [];
  const order = orderModels(ids, rule.config.modelOrder);
  const currentOrder = Array.isArray(rule.config.modelOrder) ? rule.config.modelOrder : [];

  const legacyRead = await readDocument(paths.legacy).catch(() => ({ text: "", document: {} }));
  const inFiles = valuesInFiles(document, legacyRead.document);
  const { keptByModel, wanted } = keepPerModel(available, inFiles, saved.wanted);
  const nextRules = zcodeModelRules(available, keptByModel);
  const currentRules = laneModelRulesOf(document);

  const idsSame = sameList(current, next) && sameList(currentOrder, order);
  const rulesSame = JSON.stringify(currentRules) === JSON.stringify(nextRules);
  if (idsSame && rulesSame) return { changed: false };

  rule.config.personalModelIds = next;
  rule.config.modelOrder = order;
  const bag = objectAt(document.config.modelConfigRules) || {};
  document.config.modelConfigRules = bag;
  const others = (Array.isArray(bag.providerModelRules) ? bag.providerModelRules : [])
    .filter((item) => item?.providerId !== PROVIDER_ID);
  bag.providerModelRules = [...others, ...nextRules];

  await writeJsonAtomic(paths.config, document, primary.text);

  // The older client's copy follows the same catalogue, or it keeps showing
  // the ids it was imported with.
  const legacyEntry = laneLegacyOf(legacyRead.document);
  if (legacyEntry) {
    legacyEntry.models = zcodeCatalog(available, keptByModel);
    await writeJsonAtomic(paths.legacy, legacyRead.document, legacyRead.text);
  }

  state.zcode = { ...saved, wanted };
  await writeState(state, env);
  return { changed: true };
}

// orderModels keeps the ids the user already arranged, in their arrangement,
// and appends the ones this account adds. Ids the account cannot serve drop
// out because only `available` is walked.
function orderModels(available, previous) {
  const keep = new Set(available);
  const out = [];
  for (const id of Array.isArray(previous) ? previous : []) {
    if (keep.has(id) && !out.includes(id)) out.push(id);
  }
  for (const id of available) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function sameList(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

// ---- disconnect -------------------------------------------------------------

// Removes the containers that were not in the document before Lane wrote to
// it and hold nothing of the user's now, deepest first, so the document goes
// back to what the user had. A container that was already there is kept even
// when empty — it is the user's.
//
// "Nothing of the user's" covers a scalar Lane set itself (schemaVersion), so
// `defaults` names the values Lane writes; a key still holding its own default
// is removed with the containers. Without this, a provider_config.json Lane
// created from nothing came back as `{"schemaVersion": 1}` on disconnect.
function pruneNewContainers(document, existed, keys, defaults = {}) {
  const ordered = [...keys].sort((a, b) => b.split(".").length - a.split(".").length);
  for (const dotted of ordered) {
    if (existed[dotted]) continue;
    const parts = dotted.split(".");
    let parent = document;
    for (const part of parts.slice(0, -1)) {
      parent = objectAt(parent?.[part]);
      if (!parent) break;
    }
    if (!parent) continue;
    const leaf = parts[parts.length - 1];
    if (!(leaf in parent)) continue;
    const value = parent[leaf];
    const empty = value === undefined
      || value === null
      || (Array.isArray(value) && value.length === 0)
      || (objectAt(value) && Object.keys(value).length === 0)
      || (dotted in defaults && value === defaults[dotted]);
    if (empty) delete parent[leaf];
  }
}

export async function disconnectZcode({ env = process.env } = {}) {
  const paths = zcodePaths(env);
  const state = await readState(env);
  const saved = state.zcode;
  if (!saved) return { agent: "zcode", connected: false, changed: false };

  let changed = false;
  let warning;

  // -- provider_config.json ---------------------------------------------------
  let primaryText = "";
  try {
    primaryText = await fs.readFile(paths.config, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (primaryText.trim()) {
    let document;
    try {
      document = await readDocument(paths.config).then((read) => read.document);
    } catch {
      // A file we cannot read is not ours to edit; the wiring record goes, the
      // file stays for the user to look at.
      warning = "provider config is not valid JSON";
    }
    if (document) {
      const providerRules = document?.config?.providerConfigRules?.providerRules;
      if (Array.isArray(providerRules)) {
        const next = providerRules.filter((item) => item?.providerId !== PROVIDER_ID);
        if (next.length !== providerRules.length) {
          document.config.providerConfigRules.providerRules = next;
          changed = true;
        }
      }
      const modelRules = document?.config?.modelConfigRules?.providerModelRules;
      if (Array.isArray(modelRules)) {
        const next = modelRules.filter((item) => item?.providerId !== PROVIDER_ID);
        if (next.length !== modelRules.length) {
          document.config.modelConfigRules.providerModelRules = next;
          changed = true;
        }
      }
      if (Array.isArray(document?.config?.providerOrder)) {
        const next = document.config.providerOrder.filter((id) => id !== PROVIDER_ID);
        if (next.length !== document.config.providerOrder.length) {
          document.config.providerOrder = next;
          changed = true;
        }
      }
      if (changed) {
        pruneNewContainers(document, saved.before || {}, CONTAINERS, { schemaVersion: 1 });
        // A provider_config.json Lane created from nothing and has now emptied
        // is Lane's to remove: leaving `{"schemaVersion": 1}` behind would be a
        // file the user never had, in the folder ZCode reads.
        if (!saved.existed && !Object.keys(document).length) {
          await fs.rm(paths.config, { force: true });
        } else {
          await writeJsonAtomic(paths.config, document, primaryText);
        }
      }
    }
  }

  // -- config.json (ZCode before 3.14) ---------------------------------------
  let legacyText = "";
  try {
    legacyText = await fs.readFile(paths.legacy, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (legacyText.trim()) {
    let legacy;
    try {
      legacy = await readDocument(paths.legacy).then((read) => read.document);
    } catch {
      warning = warning || "legacy config is not valid JSON";
    }
    if (objectAt(legacy?.provider) && PROVIDER_ID in legacy.provider) {
      delete legacy.provider[PROVIDER_ID];
      pruneNewContainers(legacy, saved.beforeLegacy || {}, LEGACY_CONTAINERS);
      // A config.json that Lane created and has now emptied is Lane's to
      // remove: leaving `{}` behind would be a file the user never had.
      if (!saved.existedLegacy && !Object.keys(legacy).length) {
        await fs.rm(paths.legacy, { force: true });
      } else {
        await writeJsonAtomic(paths.legacy, legacy, legacyText);
      }
      changed = true;
    }
  }

  delete state.zcode;
  await writeState(state, env);
  const out = { agent: "zcode", connected: false, changed, restartRequired: false };
  if (warning) out.warning = warning;
  return out;
}
