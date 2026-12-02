import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { readState, writeState, writeTextAtomic } from "./store.js";
import { gatewayBase } from "../config.js";
import { ensureAgentKey } from "../agent-keys.js";
import { modelLabel } from "../models.js";

/**
 * DeepSeek Harness's model providers, as its current release reads them.
 *
 * The obvious file is the wrong one. `~/.dsh/settings.yaml` is an import
 * source from earlier releases: the settings plugin reads it once, writes
 * each section into the active profile's Cordis entry, and renames it to
 * `settings.yaml.imported` before the first write. A provider written there
 * afterwards is picked up only if the plugin re-imports, and what it does
 * with a section no plugin claims is to leave it in the renamed file. A
 * provider written to that path is silently inert.
 *
 * What the harness actually loads is each active profile's patch layer,
 * `~/.dsh/profiles/<name>/cordis.patch.yml`: a top-level YAML array of
 * loader entries whose `config` overrides the bundle's. Lane's provider
 * lives in the `llm-pi-ai` entry's `config.providers.lane`, beside the user's
 * own providers; the default model, set in `agent-default-model`, is only
 * routable when the provider declares the effort it asks for.
 *
 * Two details the harness insists on, both learned from dsh's own source:
 *
 *  - A model's thinking levels are `reasoningEfforts`, a map from dsh's
 *    level (off/minimal/low/medium/high/xhigh/max) to the effort the gateway
 *    is sent. A `reasoning: { efforts: [...] }` list is not read by
 *    `llm-pi-ai` at all, so a model that declared efforts that way offered
 *    none and every turn was refused with UNSUPPORTED_REASONING_EFFORT.
 *  - The Desktop app resolves `apiKeyEnv` from its own key store,
 *    `~/.dsh/.credentials.yaml`, not from `~/.dsh/.env` (only the CLI loads
 *    the latter). The key is written to both, so every dsh entry point can
 *    sign gateway requests.
 *
 * The block is rewritten on every catalogue change, and dsh's Models page
 * edits the same rows (input types, thinking levels, a name or a size), so
 * the rewrite merges each row with what the file holds rather than rebuilding
 * it: what the user set there is theirs. See `mergedRow`.
 *
 * The patch files are the user's: profiles, comments and the providers they
 * added. They are edited as text at the positions Lane owns rather than
 * parsed and re-emitted, so their ordering, comments and quoting survive.
 */

const PROVIDER_ID = "lane";
const KEY_REF = "LANE_GATEWAY_KEY";
const PI_AI_ENTRY = "llm-pi-ai";
const DEFAULT_MODEL_ENTRY = "agent-default-model";
// Marks entries Lane wrote so a sync knows which config is its own, and a
// hand-written provider of the same id can be left alone.
const MARK = "# lane";

// dsh's thinking levels in pi-ai's order. `off` maps to a model's `none`
// effort; the rest map to a model effort of the same name.
const DSH_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
// The headroom compaction-basic keeps free beside a request's maxTokens.
// A vendor output limit near the context window leaves dsh compacting at a
// sliver of it, so the figure is held to what leaves room to compact in.
const DSH_HEADROOM = 65536;
// The window fraction Lane asks dsh's compaction to compact at, when Lane
// writes the policy itself.
//
// dsh's own default is 0.8, which on the ~1M-token windows these models
// advertise means it does not start condensing until roughly 800k tokens are
// in the request. By then a long conversation has spent most of its life with
// a prompt big enough that the cache prefix stops being extended — the stall
// the usage page flags — and every turn is billed on a large, poorly-reused
// prompt. Compacting earlier keeps the working set where the prefix is still
// being written.
//
// 0.6 is a deliberate compromise, not a guess at a maximum: low enough to bite
// well before the stall, high enough to leave a long conversation intact (dsh
// keeps the newest 16% of the window verbatim regardless of this). It is a
// *policy Lane writes into the profile*, visible and removable, not a hidden
// rewrite of anything the user sent.
const DSH_THRESHOLD_RATIO = 0.6;
// The patch entry Lane adds for that policy. Named so a disconnect removes
// exactly this row and nothing the user wrote.
const COMPACTION_ENTRY = "compaction-basic";
// llm-pi-ai's own stream idle timeout is five minutes and counts only pi-ai
// events; the gateway's keepalive comments while a request waits in a queue
// are not events, so a long turn was cut at five minutes. Match the gateway's
// own header wait instead.
const DSH_IDLE_WAIT = 600000;

const PROFILE_TEMPLATE = "# Your patch layer for this dsh profile, applied after every bundle layer:\n" +
  "# a top-level YAML array of loader patch entries (id-targeted config\n" +
  "# overrides, disables, and insert lists; `!!js` expressions allowed).\n" +
  "[]\n";

export function dshHome(env = process.env) {
  return env.DSH_HOME ? path.resolve(env.DSH_HOME) : path.join(env.USERPROFILE || os.homedir(), ".dsh");
}

/** The profile the desktop app runs; a harness installed elsewhere may differ. */
export function dshProfile(env = process.env) {
  return env.DSH_PROFILE || "desktop";
}

export function dshPatchPath(env = process.env) {
  return path.join(dshHome(env), "profiles", dshProfile(env), "cordis.patch.yml");
}

/** Every profile's patch layer that exists, web first, then desktop, then the rest. */
export async function dshProfiles(env = process.env) {
  const dir = path.join(dshHome(env), "profiles");
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const rank = (name) => (name === "web" ? 0 : name === "desktop" ? 1 : 2);
  const files = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dir, entry.name, "cordis.patch.yml");
    try {
      await fs.access(file);
      files.push({ name: entry.name, file });
    } catch {}
  }
  files.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  return files;
}

export function dshHomePatchPath(env = process.env) {
  return path.join(dshHome(env), "cordis.patch.yml");
}

async function readText(file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

// YAML 1.1 reads these plain scalars as booleans, null or numbers. A model id
// or effort that happens to spell one would come back out as the wrong type
// and misroute the request, so it gets quoted.
const YAML_AMBIGUOUS = /^(?:true|false|yes|no|on|off|null|~|\.nan|\.inf|-?0x[0-9a-fA-F]+|-?\d+(?:\.\d+)?(?::\d{1,3})*)$/i;

function yamlScalar(value) {
  const text = String(value ?? "");
  if (text === "") return '""';
  // The middle dot is what separates a model's name from its provider
  // (`DeepSeek-V4.1-Flash·workbuddy`). It is an ordinary plain-scalar
  // character in YAML, so a row keeps the readable spelling instead of
  // turning every model name into a quoted string.
  if (/^[\w][\w.\-/@ \u00B7]*$/.test(text) && !/[:#]/.test(text) && !YAML_AMBIGUOUS.test(text)) return text;
  return JSON.stringify(text);
}

function indentOf(line) {
  return line.length - line.trimStart().length;
}

/**
 * Which lines belong to a YAML block scalar's body, keyed by line index.
 *
 * `notes: |` (or `>`) introduces free text whose body is indented under the
 * key and may contain anything — including lines that look exactly like the
 * patch entries this module edits (`- id: llm-pi-ai`, `providers:`, …). The
 * line-oriented locators below cannot tell that text from structure, so a
 * connect used to insert config *inside* the user's prose and break the file.
 * The block's own span is skipped by every locator.
 *
 * A block header is `key: |`, `key: >` or either with an explicit indentation
 * digit and/or a comment. The body runs until a non-blank line indented no
 * more than the header (a blank line inside the block does not end it).
 */
function blockScalarLines(lines) {
  const skip = new Set();
  const header = /^(\s*)(?:[^\s:#][^:]*|"[^"]*"|'[^']*'):[ \t]*[|>][+-]?[0-9]?[ \t]*(?:#.*)?$/;
  for (let i = 0; i < lines.length; i += 1) {
    const match = header.exec(lines[i]);
    if (!match) continue;
    const headerIndent = match[1].length;
    let end = i + 1;
    while (end < lines.length) {
      const line = lines[end];
      if (!line.trim()) { end += 1; continue; }
      if (indentOf(line) <= headerIndent) break;
      end += 1;
    }
    for (let at = i; at < end; at += 1) skip.add(at);
    i = end - 1;
  }
  return skip;
}

/**
 * Finds a top-level entry of the patch array by its `id:` line, and the span
 * of its `config:` block. Both are measured from the file rather than
 * assumed: entries are `- id:` at column zero in this format, but the file a
 * user hands us may indent them under an anchor.
 */
function locateEntry(lines, id) {
  // Lines inside a block scalar are the user's prose, not patch structure.
  const skip = blockScalarLines(lines);
  for (let i = 0; i < lines.length; i += 1) {
    if (skip.has(i)) continue;
    const line = lines[i];
    if (!new RegExp(`^\\s*-\\s+id:\\s*["']?${id}["']?(\\s+#.*)?\\s*$`).test(line)) continue;
    const dashIndent = indentOf(line);
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next.trim()) continue;
      if (/^\s*-/.test(next) && indentOf(next) <= dashIndent) {
        end = j;
        break;
      }
      if (indentOf(next) < dashIndent) {
        end = j;
        break;
      }
    }
    let configStart = -1;
    let configIndent = -1;
    for (let j = i + 1; j < end; j += 1) {
      // `config: {}` and `config:` (a null a sync may leave behind) are both
      // config keys; the block span below finds whatever children follow.
      const inner = /^(\s*)config:\s*(\{\s*\})?\s*(#.*)?$/.exec(lines[j]);
      if (inner) {
        configStart = j;
        configIndent = inner[1].length;
        break;
      }
    }
    let childIndent = configIndent >= 0 ? configIndent + 2 : dashIndent + 4;
    if (configStart >= 0) {
      for (let j = configStart + 1; j < end; j += 1) {
        if (!lines[j].trim()) continue;
        childIndent = indentOf(lines[j]);
        break;
      }
    }
    return { start: i, end, configStart, configIndent, childIndent };
  }
  return null;
}

/** The span of `providers:` inside an entry's config, and of one entry in it. */
function locateProviders(lines, range) {
  if (!range || range.configStart < 0) return null;
  const skip = blockScalarLines(lines);
  for (let i = range.configStart + 1; i < range.end; i += 1) {
    if (skip.has(i)) continue;
    // Three spellings name the same key: the inline empty dict a disconnect
    // writes, and the bare key a user or an older file may leave with nothing
    // (or only comments) under it. All must be found — appending a second
    // `providers:` is a duplicate mapping key, which YAML refuses outright.
    const m = /^(\s*)providers:\s*(\{\s*\})?\s*(#.*)?$/.exec(lines[i]);
    if (!m) continue;
    const providersIndent = m[1].length;
    let providersEnd = range.end;
    for (let j = i + 1; j < range.end; j += 1) {
      if (!lines[j].trim()) continue;
      if (indentOf(lines[j]) <= providersIndent) {
        providersEnd = j;
        break;
      }
    }
    let entryIndent = -1;
    for (let j = i + 1; j < providersEnd; j += 1) {
      if (!lines[j].trim() || lines[j].trimStart().startsWith("#")) continue;
      entryIndent = indentOf(lines[j]);
      break;
    }
    if (entryIndent < 0) entryIndent = providersIndent + 2;
    let entry = null;
    for (let j = i + 1; j < providersEnd; j += 1) {
      const line = lines[j];
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      if (indentOf(line) !== entryIndent) continue;
      if (!new RegExp(`^\\s*${PROVIDER_ID}:(\\s+#.*)?\\s*$`).test(line)) continue;
      let end = providersEnd;
      for (let k = j + 1; k < providersEnd; k += 1) {
        if (!lines[k].trim()) continue;
        if (indentOf(lines[k]) <= entryIndent) {
          end = k;
          break;
        }
      }
      entry = [j, end];
      break;
    }
    return { start: i, end: providersEnd, entryIndent, entry };
  }
  return null;
}

/**
 * dsh's thinking levels for a model, as the `reasoningEfforts` map dsh reads.
 * The key is dsh's level, the value the effort sent to the gateway (kept in
 * the model's own words where they differ, e.g. `none` for `off`). A model
 * offering no level but `off` is refused by dsh, so it declares none.
 */
function dshLevels(efforts) {
  const set = new Set(Array.isArray(efforts) ? efforts.filter(Boolean) : []);
  const map = {};
  for (const level of DSH_LEVELS) {
    // dsh names its levels in pi-ai's words; a catalogue can spell the same
    // effort differently (`none` for off, and `ultra` beyond max). Keep the
    // value in the model's own words so the gateway receives what it listed,
    // with the exact spelling winning when a model declares both.
    const choices = level === "off" ? ["none"] : level === "max" ? ["max", "ultra"] : [level];
    const effort = choices.find((value) => set.has(value));
    if (effort) map[level] = effort;
  }
  const levels = DSH_LEVELS.filter((level) => map[level]);
  if (!levels.length || (levels.length === 1 && levels[0] === "off")) return null;
  return { levels, map };
}

/** A dsh level a model takes: the one asked for when supported, else its highest. */
function levelFor(model, requested) {
  const levels = dshLevels(model?.efforts);
  if (!levels) return "";
  if (requested && levels.levels.includes(requested)) return requested;
  return levels.levels[levels.levels.length - 1];
}

/**
 * The output limit dsh is told for a model. dsh reserves maxTokens, with
 * DSH_HEADROOM of slack, out of contextWindow before deciding when to compact
 * (the threshold is the smaller of 80% of the window and window - maxTokens -
 * headroom). A vendor limit near the window leaves no budget at all, so it is
 * held to what leaves dsh half the window, or a quarter where that is more.
 */
function dshMaxTokens(model) {
  const context = Number(model?.context) || 0;
  const output = Number(model?.output) || 0;
  if (context <= 0) return output;
  const room = Math.max(Math.floor(context / 4), Math.floor(context / 2) - DSH_HEADROOM);
  return output > 0 ? Math.min(output, Math.max(1, room)) : 0;
}

// The fields of one model row dsh's Models page lets the user edit, and so
// the ones a sync must not undo. Everything else on a row is Lane's.
const MODEL_FIELDS = ["name", "contextWindow", "maxTokens", "input", "reasoningEfforts"];
// Row fields that are numbers, which dsh's schema wants bare, not quoted.
const NUMERIC_FIELDS = new Set(["contextWindow", "maxTokens"]);

/**
 * The editable fields of the model rows in one provider block, by model id.
 *
 * dsh's Models page writes its edits straight into the patch layer — the same
 * file Lane's block lives in — and rewrites the whole `llm-pi-ai` entry in its
 * own style as it does: a block sequence where Lane wrote a flow one
 * (`input:` with `- text` / `- image` under it), and scalars unquoted where
 * YAML allows. So a row is read by its shape, not by the spelling Lane wrote.
 */
function rowFields(blockLines) {
  const rows = new Map();
  if (!blockLines) return rows;
  const skip = blockScalarLines(blockLines);
  const KEY = /^(\s*)(?:"([^"]*)"|'([^']*)'|([\w-]+))\s*:(.*)$/;
  // One `key: rest` line of the current row at its field indent.
  const take = (current, indent, key) => {
    const name = key[2] ?? key[3] ?? key[4];
    if (indent !== current.indent + 2) {
      field = null;
      return;
    }
    if (name === "id") {
      // Lane and the page write the id first; a hand may move it.
      current.id = unquote(key[5]);
      field = null;
    } else if (MODEL_FIELDS.includes(name)) {
      field = name;
      current.fields[name] = key[5].trim();
    } else {
      // A field the row does not keep (`compat:` and its children) is skipped.
      field = null;
    }
  };
  let current = null;
  let field = null;
  const items = [];
  for (let i = 0; i < blockLines.length; i += 1) {
    if (skip.has(i)) continue;
    const line = blockLines[i];
    if (!line.trim()) continue;
    const indent = indentOf(line);
    // A line under a kept mapping or list continues it: the levels of a
    // `reasoningEfforts:`, the modalities of an `input:`.
    if (current && field && indent > current.indent + 2) {
      current.fields[field] = `${current.fields[field]}\n${line}`;
      continue;
    }
    const item = /^(\s*)-\s+(\S.*)$/.exec(line);
    if (item) {
      current = { id: "", fields: {}, indent: item[1].length };
      items.push(current);
      field = null;
      // A row's first key may sit on the dash line itself (`- id: x`).
      const first = KEY.exec(`${item[1]}  ${item[2]}`);
      if (first) take(current, indent + 2, first);
      continue;
    }
    // A line at or left of the row's own indent ends it: the next row, or the
    // end of the models list.
    if (!current || indent <= current.indent) {
      current = null;
      field = null;
      continue;
    }
    const key = KEY.exec(line);
    if (!key) {
      field = null;
      continue;
    }
    take(current, indent, key);
  }
  for (const { id, fields } of items) {
    if (!id) continue;
    for (const name of MODEL_FIELDS) {
      const value = rowField(name, fields[name]);
      if (value === undefined) delete fields[name];
      else fields[name] = value;
    }
    rows.set(id, fields);
  }
  return rows;
}

/** A YAML scalar as dsh's loader reads it, for a key Lane has just matched. */
function unquote(text) {
  const value = String(text).trim();
  if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') {
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  if (value.length >= 2 && value[0] === "'" && value[value.length - 1] === "'") return value.slice(1, -1).replace(/''/g, "'");
  return value.replace(/\s+#.*$/, "").trim();
}

/**
 * A model row's field in one canonical shape, the same on all three sides of
 * a sync: what the file holds, what the catalogue said when Lane last wrote
 * the row, and what it says now. A scalar is its string, `input` its modality
 * list, `reasoningEfforts` `false` or a map from dsh's level to the wire sent
 * for it (null is `off` with no value, which dsh reads as "send nothing").
 * A spelling Lane does not rewrite — a flow mapping — is kept as `{ raw }`.
 * `undefined` is a field that says nothing, which is the same as none.
 */
function rowField(name, stored) {
  if (stored === undefined) return undefined;
  if (name === "input") return inputField(stored);
  if (name === "reasoningEfforts") return effortsField(stored);
  const value = unquote(String(stored).split("\n")[0]);
  return value === "" ? undefined : value;
}

/**
 * A stored `input` as its modality list. dsh's page may leave it in either
 * style: `[text, image]` on the key's line, or one `- text` / `- image` per
 * line under it. An empty list says nothing (dsh reads it as undeclared);
 * any other spelling is kept as found.
 */
function inputField(stored) {
  const items = [];
  for (const raw of String(stored).split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const flow = /^\[(.*)\]$/.exec(line);
    const one = /^-\s+(.+)$/.exec(line);
    if (flow) {
      for (const part of flow[1].split(",")) {
        const modality = unquote(part);
        if (modality) items.push(modality);
      }
    } else if (one) {
      items.push(unquote(one[1]));
    } else {
      return { raw: line };
    }
  }
  return items.length ? [...new Set(items)] : undefined;
}

/**
 * A stored `reasoningEfforts`: `false` for a model that does not reason, a
 * map from dsh's level to the wire sent for it (null for `off` with no
 * value), or `{ raw }` for a spelling Lane does not rewrite. A valueless
 * header says nothing: the page leaves `reasoningEfforts:` bare only for dsh
 * to refuse it, and reads it as undeclared.
 */
function effortsField(stored) {
  const map = {};
  for (const raw of String(stored).split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const entry = /^(?:"([^"]*)"|'([^']*)'|([\w-]+))\s*:\s*(.*)$/.exec(line);
    if (!entry) return line === "false" ? false : { raw: line };
    map[entry[1] ?? entry[2] ?? entry[3]] = entry[4].trim() === "" ? null : unquote(entry[4]);
  }
  return Object.keys(map).length ? map : undefined;
}

/**
 * What Lane declares for a model straight from the catalogue, in the same
 * shape: the row a sync writes for a model the user has not touched, and
 * the record of what the catalogue said the last time it did.
 */
function catalogueRow(model) {
  // The row's name is what dsh's model picker shows, and it carries the
  // provider (`DeepSeek-V4.1-Flash·workbuddy`): two upstreams publish one
  // model, so the plain name alone would list it twice with no way to tell
  // which account the turn would spend.
  const row = { name: modelLabel(model) };
  const context = Number(model.context) || 0;
  if (context > 0) row.contextWindow = String(context);
  const maxTokens = dshMaxTokens(model);
  if (maxTokens > 0) row.maxTokens = String(maxTokens);
  if (model.image) row.input = ["text", "image"];
  const levels = dshLevels(model.efforts);
  if (levels) row.reasoningEfforts = { ...levels.map };
  return row;
}

/** The catalogue's row for every model, as the record a sync keeps. */
function catalogueRows(models) {
  return Object.fromEntries(models.filter((model) => model?.id).map((model) => [model.id, catalogueRow(model)]));
}

/** The record a sync kept, as the map the merge reads. */
function saidRows(state) {
  return new Map(Object.entries(state?.catalogue || {}));
}

/** Whether two canonical field values are the same. */
function sameField(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * The row a sync writes for one model: the catalogue's, field by field,
 * except where the file's row is the user's.
 *
 * magpie inserts its block once and never rewrites it, so whatever the user
 * sets on a row in dsh's Models page stays set. Lane rewrites its block on
 * every catalogue change (startup, a model switched on the 模型 page, an
 * account switch), and a rewrite that rebuilt each row from the catalogue
 * put back every tick the user had made by hand — a ticked Image box, a
 * turned-on Reasoning switch — which is why they had to be made again and
 * again.
 *
 * So the file's row and the catalogue's are merged field by field, against
 * what the catalogue said when Lane last wrote the row (`said`, kept in
 * wiring.json):
 *
 *  - a field the row holds, equal to what the catalogue said then, was not
 *    touched: it takes the catalogue's now (a plugin update's new level
 *    still arrives);
 *  - a field the row holds with another value is the user's, and is kept;
 *  - a field the row lacks, which Lane had written, was removed by the user
 *    (the page deletes `reasoningEfforts` when its switch is turned off),
 *    and stays removed;
 *  - a field the row lacks and Lane never wrote is the catalogue's to
 *    declare — on by default, as magpie's are.
 *
 * A model new to the block has no row and no record, so it gets the
 * catalogue's row whole.
 */
function mergedRow(have, said, now) {
  const row = {};
  for (const name of MODEL_FIELDS) {
    const value = have?.[name] === undefined
      ? (said?.[name] === undefined ? now[name] : undefined)
      : (sameField(have[name], said?.[name]) ? now[name] : have[name]);
    if (value !== undefined) row[name] = value;
  }
  return row;
}

/** One model row in the block's spelling, from its canonical fields. */
function rowLines(model, row, item, field, deep) {
  const lines = [`${item}- id: ${yamlScalar(model.id)}`];
  for (const name of MODEL_FIELDS) {
    const value = row[name];
    if (value === undefined) continue;
    if (name === "input") {
      lines.push(`${field}input: ${Array.isArray(value) ? `[${value.join(", ")}]` : value.raw}`);
    } else if (name === "reasoningEfforts") {
      if (value === false) lines.push(`${field}reasoningEfforts: false`);
      else if ("raw" in value) lines.push(`${field}reasoningEfforts: ${value.raw}`);
      else {
        lines.push(`${field}reasoningEfforts:`);
        for (const [level, wire] of Object.entries(value)) {
          lines.push(`${deep}${level}: ${wire === null ? "" : yamlScalar(wire)}`);
        }
      }
    } else {
      lines.push(`${field}${name}: ${NUMERIC_FIELDS.has(name) && /^\d+$/.test(String(value)) ? value : yamlScalar(value)}`);
    }
  }
  return lines;
}

/**
 * The lane provider block, as `llm-pi-ai` reads a custom provider. Every
 * model declares its context window, output limit, input modalities and
 * thinking levels — without them dsh treats every model as a 128K text-only
 * one that takes no effort, which is how vision uploads and reasoning fail.
 *
 * Each row is the catalogue's merged with what the file already holds for
 * the model (`have`), against what the catalogue said when Lane last wrote
 * it (`said`): a row a sync leaves the user's own is the point of the merge.
 */
function providerBlock(models, entryIndent, gateway, agentKey, have = new Map(), said = new Map()) {
  const pad = " ".repeat(entryIndent);
  const inner = " ".repeat(entryIndent + 2);
  const item = " ".repeat(entryIndent + 4);
  const field = " ".repeat(entryIndent + 6);
  const deep = " ".repeat(entryIndent + 8);
  const lines = [
    `${pad}${PROVIDER_ID}: ${MARK}`,
    `${inner}displayName: Lane`,
    // dsh resolves apiKeyEnv from its own store, which the Desktop app reads.
    `${inner}apiKeyEnv: ${KEY_REF}`,
    `${inner}api: openai-completions`,
    `${inner}baseURL: ${gateway}/v1`,
    `${inner}streamIdleTimeoutMs: ${DSH_IDLE_WAIT}`,
    `${inner}headers:`,
    // The gateway reads this to attribute the request: the harness's own
    // client sends no User-Agent of its own.
    `${inner}  X-Lane-Client: dsh`,
    `${inner}  Authorization: Bearer ${agentKey}`,
    `${inner}models:`
  ];
  if (!models.length) {
    lines[lines.length - 1] = `${inner}models: []`;
    return lines.join("\n");
  }
  for (const model of models) {
    const row = mergedRow(have.get(model.id), said.get(model.id), catalogueRow(model));
    lines.push(...rowLines(model, row, item, field, deep));
  }
  return lines.join("\n");
}

/**
 * The compaction policy Lane asks dsh to use, as a patch row.
 *
 * `dsh-compaction-basic` is mounted by dsh's own base bundle with its defaults;
 * a patch that targets the same id replaces the row's `config` wholesale (the
 * loader never deep-merges), so every field the row needs is restated here.
 * Only `thresholdRatio` moves: retention, headroom, retries and the summary
 * cap stay dsh's, so this changes *when* condensation starts and nothing else.
 *
 * The row is marked with Lane's comment, like the provider block, so a
 * disconnect can find and remove exactly this one row without touching a
 * policy the user wrote for themselves.
 */
function compactionBlock(ratio = DSH_THRESHOLD_RATIO) {
  return [
    `- id: ${COMPACTION_ENTRY} ${MARK}`,
    `  name: "@deepseek-ai/dsh-compaction-basic"`,
    `  config:`,
    `    thresholdRatio: ${ratio}`
  ].join("\n");
}

/** Whether a patch document already carries Lane's compaction row. */
function hasCompactionEntry(lines) {
  const range = locateEntry(lines, COMPACTION_ENTRY);
  if (!range) return false;
  return lines.slice(range.start, range.end).some((line) => line.includes(MARK));
}

/**
 * Adds or updates Lane's compaction row, leaving every other entry alone.
 *
 * A row Lane wrote is rewritten in place (so a changed ratio lands); a row the
 * user wrote — same id, no Lane mark — is left exactly as it is, because their
 * choice about when to compact is theirs.
 *
 * A new row goes immediately *before* the provider entry rather than at the
 * end of the document. The end of the file is where a user (or dsh's own
 * Models-page save) appends their own routes, indented under whatever entry
 * happens to be last; putting Lane's row there made those appends part of its
 * span, and the next sync rewrote them away.
 */
function writeCompaction(text) {
  const lines = text ? text.split(/\r?\n/) : [];
  const range = locateEntry(lines, COMPACTION_ENTRY);
  if (range) {
    if (!hasCompactionEntry(lines)) return text;
    return withTrailingNewline(
      [...lines.slice(0, range.start), ...compactionBlock().split("\n"), ...lines.slice(range.end)].join("\n")
    );
  }
  if (!text.trim() || isEmptySequence(text)) {
    const header = commentHeader(text);
    return withTrailingNewline(
      [...header, ...(header.length ? [""] : []), compactionBlock()].join("\n")
    );
  }
  const anchor = locateEntry(lines, PI_AI_ENTRY);
  if (anchor) {
    return withTrailingNewline(
      [...lines.slice(0, anchor.start), ...compactionBlock().split("\n"), ...lines.slice(anchor.start)].join("\n")
    );
  }
  return withTrailingNewline(`${text.replace(/\s*$/, "")}\n\n${compactionBlock()}`);
}

/** One trailing newline, whichever shape the rewrite produced. */
function withTrailingNewline(text) {
  return `${text.replace(/\s*$/, "")}\n`;
}

/** Removes Lane's compaction row from one patch file's text. */
function eraseCompaction(text) {
  const lines = text.split(/\r?\n/);
  const range = locateEntry(lines, COMPACTION_ENTRY);
  if (!range) return text;
  if (!hasCompactionEntry(lines)) return text;
  return withTrailingNewline([...lines.slice(0, range.start), ...lines.slice(range.end)].join("\n"));
}

/** The default-model entry, pointed at Lane and at a level the model takes. */
function defaultModelBlock(modelId, level) {
  const lines = [
    `- id: ${DEFAULT_MODEL_ENTRY} ${MARK}`,
    `  name: "@deepseek-ai/dsh-agent-default-model"`,
    `  config:`,
    `    provider: ${PROVIDER_ID}`,
    `    model: ${yamlScalar(modelId)}`
  ];
  if (level) lines.push(`    reasoningEffort: ${yamlScalar(level)}`);
  return lines.join("\n");
}

function requestedFrom(lines, range) {
  let model = "";
  let effort = "";
  if (!range) return { model, effort };
  for (let i = range.start; i < range.end; i += 1) {
    const m = /^\s*model:\s*["']?([^"'\s#]+)["']?/.exec(lines[i]);
    if (m) model = m[1];
    const e = /^\s*reasoningEffort:\s*["']?([^"'\s#]+)["']?/.exec(lines[i]);
    if (e) effort = e[1];
  }
  return { model, effort };
}

/**
 * Whether a patch document is nothing but comments and an empty sequence
 * (`[]`). DSH writes exactly this into a fresh profile, and appending an entry
 * after it produced two YAML documents in one file — invalid, so the harness
 * refused the whole layer and no provider existed. Such a document is replaced
 * by the entry instead of appended to; a comment header is kept.
 */
function isEmptySequence(text) {
  let sawSequence = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!sawSequence && /^\[\s*\]$/.test(trimmed)) {
      sawSequence = true;
      continue;
    }
    return false;
  }
  return sawSequence;
}

/** A document's comment header — the lines before its first entry — kept when the body is replaced. */
function commentHeader(text) {
  const kept = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("#")) break;
    kept.push(line);
  }
  return kept;
}

/**
 * The `llm-pi-ai` entry as a fresh document, with a comment header above it
 * when one is given. The provider block is indented for a `providers:` under a
 * `config:` at two spaces, which is the shape this entry has at the root.
 */
function freshEntry(header, block, insertDefault) {
  const body = ["- id: llm-pi-ai", '  name: "@deepseek-ai/dsh-llm-pi-ai"', "  config:", "    providers:", block];
  if (insertDefault) body.push("", defaultModelBlock(insertDefault.id, insertDefault.level));
  return [...header, ...(header.length ? [""] : []), ...body].join("\n");
}

/**
 * Rewrites the lane provider in one patch file's text, leaving everything else.
 * `said` is the catalogue as Lane last wrote it, against which the file's rows
 * are told apart into the user's and the untouched.
 */
function writeProvider(text, gateway, models, agentKey, insertDefault = null, said = new Map()) {
  const lines = text ? text.split(/\r?\n/) : [];
  const piRange = locateEntry(lines, PI_AI_ENTRY);
  const providers = locateProviders(lines, piRange);
  const entryIndent = providers?.entryIndent ?? 6;
  // What the file holds on Lane's rows is read from the block being replaced,
  // before the replacement is built.
  const have = providers?.entry
    ? rowFields(lines.slice(providers.entry[0] + 1, providers.entry[1]))
    : new Map();
  const block = providerBlock(models, entryIndent, gateway, agentKey, have, said);
  let next;
  if (!text.trim() || isEmptySequence(text)) {
    // A template is not a body to append to: `[]` followed by an entry is two
    // documents. Replace it, keeping the template's comment header.
    next = freshEntry(commentHeader(text), block, insertDefault);
  } else if (!piRange) {
    const body = text.replace(/\s*$/, "");
    next = `${body}\n\n- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n${block}\n`;
    if (insertDefault) next = `${next.replace(/\s*$/, "")}\n\n${defaultModelBlock(insertDefault.id, insertDefault.level)}\n`;
  } else if (!providers) {
    const child = " ".repeat(piRange.childIndent || 4);
    next = [
      ...lines.slice(0, piRange.end),
      `${child}providers:`,
      block,
      ...lines.slice(piRange.end)
    ].join("\n");
    if (insertDefault) next = `${next.replace(/\s*$/, "")}\n\n${defaultModelBlock(insertDefault.id, insertDefault.level)}\n`;
  } else if (providers.entry) {
    const [start, end] = providers.entry;
    next = [...lines.slice(0, start), block, ...lines.slice(end)].join("\n");
  } else {
    // The bare key line stays as the head of the block; an inline `{}` on it
    // must go, or the children that follow are a syntax error beside it.
    const head = `${/^(\s*)/.exec(lines[providers.start])[1]}providers:`;
    next = [...lines.slice(0, providers.start), head, block, ...lines.slice(providers.start + 1)].join("\n");
  }

  // The default model must name a level the model declares; repair it in
  // place while keeping the entry's name line and anything else the user
  // added to it.
  if (insertDefault) {
    const again = next.split(/\r?\n/);
    const range = locateEntry(again, DEFAULT_MODEL_ENTRY);
    const fields = [
      `    provider: ${PROVIDER_ID}`,
      `    model: ${yamlScalar(insertDefault.id)}`,
      ...(insertDefault.level ? [`    reasoningEffort: ${yamlScalar(insertDefault.level)}`] : [])
    ];
    if (range) {
      let start = -1;
      for (let i = range.start; i < range.end; i += 1) {
        if (/^\s*(provider|model|reasoningEffort):/.test(again[i])) { start = i; break; }
      }
      if (start >= 0) {
        let end = start;
        while (end < range.end && /^\s*(provider|model|reasoningEffort):/.test(again[end])) end += 1;
        next = [...again.slice(0, start), ...fields, ...again.slice(end)].join("\n");
      } else {
        const at = range.configStart >= 0 ? range.configStart + 1 : range.end;
        next = [...again.slice(0, at), ...fields, ...again.slice(at)].join("\n");
      }
    } else {
      next = `${next.replace(/\s*$/, "")}\n\n${defaultModelBlock(insertDefault.id, insertDefault.level)}\n`;
    }
  }
  return `${next.replace(/\s*$/, "")}\n`;
}

/**
 * Every patch layer that carries Lane's provider, whether or not wiring.json
 * remembers it. The record is what a disconnect restores; the files are the
 * truth about what is there. An older connector wrote only the desktop
 * profile, a hand-wired one wrote any of them, and a wiring.json that lost
 * its `dsh` key (a second Lane overwriting it, a restore from backup) left
 * both invisible: the switch read "connected" from a file no disconnect
 * would touch, and the only way off was editing YAML by hand.
 */
export async function dshWiredFiles(env = process.env) {
  const candidates = await dshProfiles(env);
  const files = [];
  for (const { file } of candidates) {
    const text = await readText(file);
    if (laneBlock(text)) files.push(file);
  }
  return files;
}

/** The span of Lane's provider block in one patch file's text, or null. */
function laneBlock(text) {
  if (!text.trim()) return null;
  return locateProviders(text.split(/\r?\n/), locateEntry(text.split(/\r?\n/), PI_AI_ENTRY))?.entry ?? null;
}

/** Whether `providers:` (the last one a locate returns) has no children left under it. */
function providersEmpty(lines) {
  const providers = locateProviders(lines, locateEntry(lines, PI_AI_ENTRY));
  if (!providers) return false;
  if (/\{\s*\}/.test(lines[providers.start])) return true;
  for (let i = providers.start + 1; i < providers.end; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed && !trimmed.startsWith("#")) return false;
  }
  return true;
}

/** Removes Lane's provider from one patch file's text. */
function eraseProvider(text, restoreDefault) {
  const lines = text.split(/\r?\n/);
  const providers = locateProviders(lines, locateEntry(lines, PI_AI_ENTRY));
  if (!providers?.entry) return text;
  const [start, end] = providers.entry;
  let kept = [...lines.slice(0, start), ...lines.slice(end)];
  // An emptied `providers:` is a null, which dsh's dict schema rejects; write
  // the empty dict so a layer that no longer names Lane is still valid YAML.
  if (providersEmpty(kept)) {
    const at = locateProviders(kept, locateEntry(kept, PI_AI_ENTRY)).start;
    kept = [...kept.slice(0, at), `${/^(\s*)/.exec(kept[at])[1]}providers: {}`, ...kept.slice(at + 1)];
  }
  const current = locateEntry(kept, DEFAULT_MODEL_ENTRY);
  if (current) {
    if (Array.isArray(restoreDefault) && restoreDefault.length) {
      kept = [...kept.slice(0, current.start), ...restoreDefault, ...kept.slice(current.end)];
    } else {
      const namesLane = kept.slice(current.start, current.end)
        .some((line) => /^\s*provider:\s*["']?lane/.test(line));
      if (namesLane) kept = [...kept.slice(0, current.start), ...kept.slice(current.end)];
    }
  }
  return `${kept.join("\n").replace(/\s*$/, "")}\n`;
}

// ---- dsh's key store --------------------------------------------------------

/**
 * Puts the gateway key where every dsh reads it: the CLI's `.env` and, crucially,
 * the Desktop app's `.credentials.yaml` store. A key of the user's under the
 * same name is stashed for disconnect to put back, as is one the gateway
 * would refuse on a fresh connect. A store in a layout other than version 1
 * is left to the user and dsh.
 */
async function putKey(home, key, state) {
  const envFile = path.join(home, ".env");
  const envText = await readText(envFile);
  const envLine = `${KEY_REF}=${key}`;
  const envRe = new RegExp(`^${KEY_REF}=(.*)$`, "m");
  const envHit = envRe.exec(envText);
  // The `.env` branch used to replace the user's value without keeping it, so
  // a disconnect deleted the line and the key was gone. Stash it the same way
  // the credentials branch does: separately, and only when it was not already
  // Lane's own value.
  state.dsh = state.dsh || {};
  if (envHit) {
    const was = envHit[1].trim();
    if (was && was !== key && !/^[0-9a-f]{64}$/i.test(was) && !state.dsh.previousEnvKey) {
      state.dsh = { ...state.dsh, previousEnvKey: was };
    }
  } else if (envText.trim() && !state.dsh.envKeyAbsent) {
    // There was no line at all: disconnect must remove it rather than guess.
    state.dsh = { ...state.dsh, envKeyAbsent: true };
  }
  const nextEnv = envHit
    ? envText.replace(envRe, envLine)
    : `${envText.replace(/\s*$/, "")}\n${envLine}\n`;
  if (nextEnv.trim() !== envText.trim()) await writeTextAtomic(envFile, nextEnv);

  const creds = path.join(home, ".credentials.yaml");
  const text = await readText(creds);
  if (text.trim() && !/^version:\s*1\s*$/m.test(text)) return;
  const re = new RegExp(`^(\\s*)${KEY_REF}:\\s*(.+?)\\s*$`, "m");
  const hit = re.exec(text);
  if (hit && hit[2] !== key) {
    const was = hit[2];
    if (!/^[0-9a-f]{64}$/i.test(was) && was !== key) {
      const saved = state.dsh?.previousKey;
      if (!saved || saved === key) state.dsh = { ...state.dsh, previousKey: was };
    }
  }
  let next;
  if (hit) {
    next = text.replace(re, `${hit[1]}${KEY_REF}: ${key}`);
  } else if (!text.trim()) {
    next = `version: 1\nrefs:\n  ${KEY_REF}: ${key}\n`;
  } else if (/^refs:\s*$/m.test(text)) {
    next = text.replace(/^(refs:\s*)$/m, `$1\n  ${KEY_REF}: ${key}`);
  } else {
    next = `${text.replace(/\s*$/, "")}\nrefs:\n  ${KEY_REF}: ${key}\n`;
  }
  if (next !== text) await writeTextAtomic(creds, next);
}

/** Takes Lane's key back out of both stores, restoring a stashed user key. */
async function dropKey(home, state) {
  const envFile = path.join(home, ".env");
  const envText = await readText(envFile);
  const envRe = new RegExp(`^${KEY_REF}=(.*)$`, "m");
  const envHit = envRe.exec(envText);
  const restoreEnv = state.dsh?.previousEnvKey;
  const written = String(state.dsh?.key || "");
  let keptEnv = envText;
  if (envHit) {
    // Only Lane's own line is touched. The line counts as Lane's when it still
    // holds the key this connect wrote (or an equivalent 64-hex key from an
    // earlier session); anything else is an edit the user made afterwards and
    // is left exactly as they left it.
    const current = envHit[1].trim();
    const untouched = current === written || !current || /^[0-9a-f]{64}$/i.test(current);
    if (restoreEnv && untouched) {
      keptEnv = envText.replace(envRe, `${KEY_REF}=${restoreEnv}`);
    } else if (!restoreEnv && untouched) {
      keptEnv = envText.split(/\r?\n/).filter((line) => !new RegExp(`^${KEY_REF}=`).test(line)).join("\n");
    }
  }
  if (keptEnv.trim() !== envText.trim()) await writeTextAtomic(envFile, keptEnv);

  const creds = path.join(home, ".credentials.yaml");
  const text = await readText(creds);
  if (!text.trim()) return;
  const restore = state.dsh?.previousKey;
  const re = new RegExp(`^(\\s*)${KEY_REF}:\\s*(.+?)\\s*$`, "m");
  const hit = re.exec(text);
  if (!hit) return;
  const next = restore
    ? text.replace(re, `${hit[1]}${KEY_REF}: ${restore}`)
    : text.split(/\r?\n/).filter((line) => !new RegExp(`^\\s*${KEY_REF}:`).test(line)).join("\n");
  // A store that held only Lane's key leaves no file: the harness makes one
  // when it next needs it, and an empty store of ours is not the user's.
  const others = next.replace(/^\s*version:\s*1\s*$/m, "").replace(/^\s*refs:\s*$/m, "");
  if (!restore && !/^\s*[\w.-]+:/m.test(others)) {
    await fs.rm(creds, { force: true });
  } else {
    await writeTextAtomic(creds, next);
  }
}

/**
 * Points DeepSeek Harness at Lane in every profile the harness reads.
 *
 * Returns { connected, gateway, models, configPath, defaultModel, ... } and
 * records the wiring so a disconnect removes exactly Lane's provider.
 */
export async function connectDsh({ env = process.env, gateway = gatewayBase(), providerModels } = {}) {
  const home = dshHome(env);
  const state = await readState(env);
  const key = await ensureAgentKey("dsh", env);

  let models = [];
  if (typeof providerModels === "function") {
    models = await providerModels().catch(() => []);
    if (!Array.isArray(models)) models = [];
  }

  const profiles = await dshProfiles(env);
  const primary = dshPatchPath(env);
  const files = profiles.length ? profiles.map((p) => p.file) : [primary];
  const wasConnected = Boolean(state.dsh?.connected);
  const hadFiles = state.dsh?.hadFiles ?? Object.fromEntries(files.map((f) => [f, true]));
  const previousDefaultModels = { ...(state.dsh?.previousDefaultModels || {}) };
  if (state.dsh?.previousDefaultModel && !Object.keys(previousDefaultModels).length) {
    previousDefaultModels[primary] = state.dsh.previousDefaultModel;
  }
  // What the catalogue said when Lane last wrote the rows; a first connect
  // has nothing, so every row is the catalogue's.
  const said = saidRows(state.dsh);

  // Read every file first: the requested model/effort and the user's own
  // default-model entry are collected before any write (the vscode.js lesson:
  // a second connect must not snapshot config the first connect wrote).
  const current = new Map();
  for (const file of files) {
    const text = await readText(file);
    current.set(file, text);
    if (hadFiles[file] === undefined) hadFiles[file] = Boolean(text.trim());
    const lines = text ? text.split(/\r?\n/) : [];
    const range = locateEntry(lines, DEFAULT_MODEL_ENTRY);
    if (!range) continue;
    if (!previousDefaultModels[file]) {
      const slice = lines.slice(range.start, range.end);
      if (!slice.some((line) => /^\s*provider:\s*["']?lane/.test(line))) {
        previousDefaultModels[file] = slice;
      }
    }
  }

  const leadFile = files[0];
  const leadLines = (current.get(leadFile) || "").split(/\r?\n/);
  const asked = requestedFrom(leadLines, locateEntry(leadLines, DEFAULT_MODEL_ENTRY));
  const target = models.find((model) => model.id === asked.model)
    || models.find((model) => model.id === "deepseek-v4.1-flash")
    || models[0]
    || null;
  const level = target ? levelFor(target, asked.effort) : "";
  const insertDefault = target ? { id: target.id, level } : null;

  for (const file of files) {
    // The provider first, then the compaction policy: the policy row is a
    // separate top-level entry, so writing it after leaves the provider span
    // this same loop just measured untouched.
    const withProvider = writeProvider(current.get(file) || "", gateway, models, key, insertDefault, said);
    const next = writeCompaction(withProvider);
    const before = current.get(file) || "";
    if (next !== before) await writeTextAtomic(file, next);
  }

  await putKey(home, key, state);

  state.dsh = {
    connected: true,
    gateway,
    configPath: primary,
    files,
    key,
    hadFiles,
    previousDefaultModels,
    // What each row was written from, kept for the next sync's merge.
    catalogue: models.length ? catalogueRows(models) : (state.dsh?.catalogue || {}),
    // Only the first connect keeps a user key; a reconnect that replaced a
    // refused key keeps the stash from the earlier connect. The `.env` value
    // needs its own stash: it is a different store from the YAML one, and
    // dropping it used to delete a key the user had set themselves.
    previousKey: state.dsh?.previousKey,
    ...(state.dsh?.previousEnvKey ? { previousEnvKey: state.dsh.previousEnvKey } : {}),
    ...(state.dsh?.envKeyAbsent ? { envKeyAbsent: true } : {})
  };
  await writeState(state, env);

  return {
    agent: "dsh",
    connected: true,
    gateway,
    models: models.length,
    configPath: primary,
    files,
    defaultModel: target ? { id: target.id, effort: level } : null,
    changed: !wasConnected,
    restartRequired: true
  };
}

/**
 * Rewrites Lane's provider from the current catalogue without touching the
 * model or level a session starts on: dsh's Models page rewrites its patch
 * file in its own style, and a catalogue that moved on leaves the route
 * listing models dsh no longer offers. Called whenever Lane's model list
 * changes, so a session does not fail with "no such configured model".
 *
 * What the user set on a row in dsh's Models page — the input types, the
 * thinking levels, a name or a size — survives the rewrite; see mergedRow.
 */
export async function syncDshCatalog({ env = process.env, gateway = gatewayBase(), providerModels } = {}) {
  const state = await readState(env);
  const link = state.dsh;
  if (!link?.connected || !Array.isArray(link.files) || !link.files.length) return { agent: "dsh", changed: false, synced: 0 };
  let models = [];
  if (typeof providerModels === "function") {
    models = await providerModels().catch(() => []);
    if (!Array.isArray(models)) models = [];
  }
  const key = link.key || await ensureAgentKey("dsh", env);
  const said = saidRows(link);
  let changed = 0;
  for (const file of link.files) {
    const text = await readText(file);
    if (!text.trim()) continue;
    const lines = text.split(/\r?\n/);
    const providers = locateProviders(lines, locateEntry(lines, PI_AI_ENTRY));
    if (!providers?.entry) continue; // the user took Lane out: leave it out
    const next = writeCompaction(writeProvider(text, link.gateway || gateway, models, key, null, said));
    if (next !== text) {
      await writeTextAtomic(file, next);
      changed += 1;
    }
  }
  // The store may have been removed while dsh was running; put the key back.
  await putKey(dshHome(env), key, state);
  // Kept after the writes, as what the rows were written from this time: the
  // next sync tells the user's fields from the untouched against it. An empty
  // catalogue is a failed read, not every model losing everything, so it does
  // not replace the record.
  link.catalogue = models.length ? catalogueRows(models) : (link.catalogue || {});
  await writeState(state, env);
  return { agent: "dsh", changed: changed > 0, synced: changed };
}

/**
 * Removes Lane's provider from every patch layer and both key stores.
 *
 * The files are discovered from disk, not from the wiring record: the record
 * says which files this Lane wrote, but a `lane` block can also be an older
 * connector's (which wrote one profile), a hand edit's, or one whose record
 * was lost. Disconnecting means no profile routes to Lane, whatever put it
 * there. A file the record alone names is still visited, so a block removed
 * by hand and re-added by a sync is not left behind either.
 */
export async function disconnectDsh({ env = process.env } = {}) {
  const home = dshHome(env);
  const state = await readState(env);
  const saved = state.dsh || { hadFiles: {} };
  const recorded = Array.isArray(saved.files) ? saved.files : [dshPatchPath(env)];
  const files = [...new Set([...recorded, ...await dshWiredFiles(env)])];
  let changed = false;

  for (const file of files) {
    const text = await readText(file);
    if (!text.trim()) continue;
    const restore = saved.previousDefaultModels?.[file] || saved.previousDefaultModel || null;
    // The compaction policy goes with the provider it was written for: a
    // profile Lane no longer routes has no reason to keep Lane's threshold,
    // and a row left behind would silently hold the user's own dsh to a
    // policy they can no longer see a reason for.
    const next = eraseCompaction(eraseProvider(text, restore));
    if (next !== text) {
      changed = true;
      if (!saved.hadFiles?.[file] && !next.trim()) {
        await fs.rm(file, { force: true });
      } else {
        await writeTextAtomic(file, next);
      }
    }
  }

  await dropKey(home, state);
  delete state.dsh;
  await writeState(state, env);
  return { agent: "dsh", connected: false, changed, restartRequired: true };
}

/**
 * Whether the harness's patch layers currently carry Lane's provider, and
 * what keeps a session on one of Lane's models from reaching the gateway.
 */
export async function dshStatus({ env = process.env } = {}) {
  const file = dshPatchPath(env);
  const profiles = await dshProfiles(env);
  const files = profiles.length ? profiles.map((p) => p.file) : [file];
  let connected = false;
  let installed = files.length > 0;
  const wired = [];
  const drift = [];
  const home = dshHome(env);
  // Read the store once: the same file answers for every profile, and a
  // missing key is one fact about the install, not one per layer.
  const stored = await readText(path.join(home, ".credentials.yaml"));
  const keyStored = stored.includes(`${KEY_REF}:`);
  for (const target of files) {
    const text = await readText(target);
    if (!text.trim()) continue;
    installed = true;
    const lines = text.split(/\r?\n/);
    const providers = locateProviders(lines, locateEntry(lines, PI_AI_ENTRY));
    if (!providers?.entry) continue;
    connected = true;
    wired.push(target);
    const block = lines.slice(providers.entry[0], providers.entry[1]).join("\n");
    if (!keyStored && !drift.includes("Lane's key is missing from dsh's store; reconnect to write it")) {
      drift.push("Lane's key is missing from dsh's store; reconnect to write it");
    }
    if (!/apiKeyEnv:\s*LANE_GATEWAY_KEY/.test(block)) {
      drift.push(`${target}: the provider no longer names Lane's credential`);
    }
  }
  return {
    connected,
    configPath: file,
    files,
    // The layers that actually carry Lane's provider. Disconnect works from
    // the same set, so "connected" and "what disconnect removes" cannot drift.
    wired,
    installed,
    drift: [...new Set(drift)]
  };
}
