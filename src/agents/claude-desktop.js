import fs from "node:fs/promises";
import path from "node:path";
import { claudePaths } from "./paths.js";
import { readState, writeState } from "./store.js";
import { gatewayBase } from "../config.js";
import { ensureAgentKey } from "../agent-keys.js";
import {
  readObject,
  exists,
  writeJsonAtomic,
  emptyObject,
  sameJson
} from "./json-doc.js";

// magpie's profile id is a UUID ending in "magpie" in hex; Lane's ends in
// "lane". Keeping the shape matters: Desktop treats it as one of its own
// configLibrary entries.
const PROFILE_ID = "00000000-0000-4000-8000-6c616e650001";
const PROFILE_NAME = "lane";
const PROFILE_STATE = "claude-desktop-profile";

/**
 * Claude Desktop sends this marker as its bearer token. The local gateway
 * performs no authentication for a machine that has never connected a
 * client, so the value is a fixed label; once a per-install key exists it is
 * the key that counts. Exported so the gateway can attribute a request to
 * Claude Desktop from the credential it was given, whatever User-Agent that
 * runtime happens to send.
 */
export const GATEWAY_TOKEN = ["lane", "claude-desktop"].join("-");

// Policies seeded into Lane's profile the first time only, as magpie's
// desktopSeedOnce does. A value the user set in Desktop — false included —
// or one they removed since is theirs and is never written again.
const SEED_ONCE = {
  disableDeploymentModeChooser: true,
  coworkEgressAllowedHosts: ["*"],
  // 3p mode runs in a separate userData; without this importer the sessions
  // the user had while signed in with Anthropic look empty.
  claudeAiImport: { enabled: true, bannerBehavior: "detect" },
  // With tool search off, every MCP tool's whole schema goes on every
  // request; on, tools are named and handed over only when searched for.
  toolSearchEnabled: true,
  // Desktop caps a provider that routes models itself at 200K unless the
  // "[1m]" entry is picked; this makes it offer 1M where available.
  modelPrefer1mContext: true
};

function profile(gateway, agentKey) {
  return {
    inferenceProvider: "gateway",
    inferenceGatewayBaseUrl: gateway,
    inferenceGatewayApiKey: agentKey,
    inferenceGatewayAuthScheme: "bearer"
  };
}

/**
 * The fields a connect overwrites in its own profile file.
 *
 * Saved before the write so a disconnect can put them back — but only while
 * the field still holds what Lane wrote. A value the user edited in between
 * is theirs and is left alone.
 */
const OWNED_FIELDS = [
  "inferenceProvider",
  "inferenceGatewayBaseUrl",
  "inferenceGatewayApiKey",
  "inferenceGatewayAuthScheme"
];

/** The owned fields of a profile as they stood before Lane's write. */
function ownedSnapshot(prof) {
  const before = {};
  for (const key of OWNED_FIELDS) {
    before[key] = Object.hasOwn(prof || {}, key) ? prof[key] : undefined;
  }
  return before;
}

const LOCALE_NAME = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** Read the JSON document at p as an object; null when absent or malformed. */
function doc(filePath) {
  return readObject(filePath);
}

/** The files and folders a connect will create, so disconnect can prune them. */
async function madePaths(set) {
  const candidates = [
    set.modeDir,
    set.modeConfig,
    set.threePDir,
    set.threePConfig,
    set.library,
    path.join(set.library, "_meta.json"),
    set.app3pConfig
  ];
  const out = [];
  for (const candidate of candidates) {
    if (!(await exists(candidate))) out.push(candidate);
  }
  return out;
}

function metaPath(set) {
  return path.join(set.library, "_meta.json");
}

function profilePath(set) {
  return path.join(set.library, `${PROFILE_ID}.json`);
}

function entryIsOurs(entry) {
  return Boolean(entry) && typeof entry === "object" && entry.id === PROFILE_ID;
}

function entryId(entry) {
  return entry && typeof entry === "object" ? entry.id : "";
}

/** The mcpServers object of a claude_desktop_config.json, or null. */
function servers(value) {
  if (!value || typeof value.mcpServers !== "object" || Array.isArray(value.mcpServers)) return null;
  return value.mcpServers;
}

export async function connectClaudeDesktop({
  env = process.env,
  gateway = gatewayBase()
} = {}) {
  const paths = claudePaths(env);
  const state = await readState(env);
  const previous = state["claude-desktop"] || {};
  const saved = Array.isArray(previous.saved) ? previous.saved : [];
  const known = new Set(saved.map((item) => item.root));
  const pending = [];
  const warnings = [];

  // One snapshot pass also prepares the documents to write. A config that is
  // not a JSON object is the user's own file: skip that set with a warning
  // rather than overwrite a document we never understood.
  for (const set of paths.sets) {
    const metaFile = metaPath(set);
    const profFile = profilePath(set);
    const mode = await doc(set.modeConfig);
    const threeP = await doc(set.threePConfig);
    const meta = await doc(metaFile);
    const app = await doc(set.appConfig);
    const app3p = await doc(set.app3pConfig);
    if (mode === null || threeP === null) {
      warnings.push(`${set.local}: claude_desktop_config.json is not a JSON object`);
      continue;
    }
    if (meta === null && await exists(metaFile)) {
      warnings.push(`${set.local}: configLibrary/_meta.json is not a JSON object`);
      continue;
    }
    // A set that appeared after the first connect is snapshotted too, so a
    // disconnect restores what changed in it. A set already in the snapshot
    // keeps its original values: reconnect must not replace them with 3p.
    if (!known.has(set.local)) {
      saved.push({
        root: set.local,
        modeDeploymentMode: mode.deploymentMode,
        threePDeploymentMode: threeP.deploymentMode,
        meta,
        appliedId: meta?.appliedId,
        profileExists: await exists(profFile),
        made: await madePaths(set),
        carriedMCP: {},
        carriedLocale: null,
        // The fields Lane is about to overwrite in its own profile file,
        // saved on the first connect. Undefined means "nothing to restore".
        owned: null
      });
    }
    pending.push({ set, mode, threeP, meta, app, app3p, metaFile, profFile });
  }
  previous.saved = saved;

  // Persist the snapshot before touching a single client file. A failure
  // halfway through the writes below used to leave some configs switched to
  // 3p with no recorded way back; now disconnect can always restore them.
  state["claude-desktop"] = { ...previous, connected: false, gateway, profileId: PROFILE_ID };
  await writeState(state, env);

  const agentKey = await ensureAgentKey("claude-desktop", env);
  const oldProfiles = state[PROFILE_STATE] || {};

  for (const item of pending) {
    const { set, mode, threeP, meta, app, app3p, metaFile, profFile } = item;
    const record = saved.find((entry) => entry.root === set.local);

    // Start from the profile the user had in Desktop's window before the
    // last disconnect, if any: its settings are theirs, not Lane's defaults.
    let prof = await doc(profFile);
    if (!(await exists(profFile)) && oldProfiles[set.local]) {
      try {
        const parsed = JSON.parse(oldProfiles[set.local]);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) prof = parsed;
      } catch {}
    }
    // A profile file that exists but does not parse is the user's document,
    // not ours: overwriting it with {} lost it permanently (disconnect skips a
    // file it thought was already there). Skip the set with a warning.
    if (prof === null) {
      warnings.push(`${set.local}: configLibrary/${PROFILE_ID}.json is not a JSON object`);
      continue;
    }
    // Remember what Lane is about to overwrite, so a disconnect can put it
    // back. This profile is addressed by Lane's own id, but a user may have
    // written their own gateway into it — the old code recorded nothing and
    // their URL and key were gone for good.
    if (record && !record.owned) record.owned = ownedSnapshot(prof);
    prof.laneProfile = true;

    Object.assign(prof, profile(gateway, agentKey));
    // What Lane wrote, so a disconnect can tell its own value from an edit.
    if (record) record.written = { ...profile(gateway, agentKey) };
    const seedKey = `${set.local}|seeded`;
    const seeded = new Set(Array.isArray(previous.seeded?.[seedKey]) ? previous.seeded[seedKey] : []);
    for (const [key, value] of Object.entries(SEED_ONCE)) {
      if (seeded.has(key)) continue;
      if (!Object.hasOwn(prof, key)) prof[key] = value;
      seeded.add(key);
    }
    previous.seeded = { ...(previous.seeded || {}), [seedKey]: [...seeded] };

    // Carry the MCP servers the user added while signed in with Anthropic:
    // 3p mode reads its own config file and would otherwise show none.
    const from = servers(mode);
    const to = servers(threeP) || {};
    if (from && record) {
      const carried = { ...(record.carriedMCP || {}) };
      let added = false;
      for (const [name, value] of Object.entries(from)) {
        if (!Object.hasOwn(to, name)) {
          to[name] = value;
          carried[name] = value;
          added = true;
        }
      }
      if (added) {
        threeP.mcpServers = to;
        record.carriedMCP = carried;
      }
    }

    // Carry the language the user picked in 3p's separate userData.
    if (app && app3p && typeof app.locale === "string" && LOCALE_NAME.test(app.locale)
      && !Object.hasOwn(app3p, "locale")) {
      app3p.locale = app.locale;
      if (record) record.carriedLocale = app.locale;
      await writeJsonAtomic(set.app3pConfig, app3p);
    }

    const nextMeta = meta || {};
    const entries = Array.isArray(nextMeta.entries) ? nextMeta.entries.filter((entry) => !entryIsOurs(entry)) : [];
    entries.push({ id: PROFILE_ID, name: PROFILE_NAME });
    nextMeta.entries = entries;
    // Keep a gateway profile the user applied themselves, if it is still
    // there; otherwise apply Lane's.
    const applied = nextMeta.appliedId;
    const appliedFile = applied && typeof applied === "string" && !applied.includes("/") && !applied.includes("\\")
      ? path.join(set.library, `${applied}.json`)
      : "";
    const appliedObject = appliedFile ? await doc(appliedFile) : null;
    if (!appliedObject || applied === PROFILE_ID) nextMeta.appliedId = PROFILE_ID;

    // The deployment mode is written last: until every other file is in
    // place Desktop still starts up exactly as it did before.
    await writeJsonAtomic(profFile, prof);
    await writeJsonAtomic(metaFile, nextMeta);
    mode.deploymentMode = "3p";
    threeP.deploymentMode = "3p";
    await writeJsonAtomic(set.modeConfig, mode);
    await writeJsonAtomic(set.threePConfig, threeP);
  }

  state["claude-desktop"] = {
    ...previous,
    connected: true,
    gateway,
    profileId: PROFILE_ID,
    saved
  };
  await writeState(state, env);

  return {
    agent: "claude-desktop",
    connected: true,
    gateway,
    restartRequired: true,
    note: "Restart Claude Desktop so it reads the 3p profile.",
    ...(warnings.length ? { warnings } : {})
  };
}

/**
 * magpie's Sync for Desktop: re-assert the gateway address and key in a
 * profile that is still ours. A user who switched back to 1p, or who applied
 * a gateway profile of their own, is left alone.
 */
export async function syncClaudeDesktop({ env = process.env, gateway = gatewayBase() } = {}) {
  const state = await readState(env);
  const wiring = state["claude-desktop"];
  if (!wiring?.connected) return { changed: false };
  const paths = claudePaths(env);
  const agentKey = await ensureAgentKey("claude-desktop", env);
  let changed = false;
  for (const set of paths.sets) {
    const profFile = profilePath(set);
    const prof = await doc(profFile);
    if (!prof || prof.inferenceProvider !== "gateway") continue;
    const mode = await doc(set.threePConfig);
    if (mode && mode.deploymentMode && mode.deploymentMode !== "3p") continue;
    const next = { ...prof, ...profile(gateway, agentKey) };
    if (JSON.stringify(next) === JSON.stringify(prof)) continue;
    await writeJsonAtomic(profFile, next);
    changed = true;
  }
  return { changed };
}

export async function disconnectClaudeDesktop({ env = process.env } = {}) {
  const paths = claudePaths(env);
  const state = await readState(env);
  const wiring = state["claude-desktop"];
  const saved = wiring?.saved;
  if (!saved) return { agent: "claude-desktop", connected: false, changed: false };

  const profiles = { ...(state[PROFILE_STATE] || {}) };
  for (const item of saved) {
    const set = paths.sets.find((candidate) => candidate.local === item.root);
    if (!set) continue;
    const metaFile = metaPath(set);
    const profFile = profilePath(set);
    const mode = await doc(set.modeConfig);
    const threeP = await doc(set.threePConfig);
    const meta = await doc(metaFile);

    // A mode another tool changed since is no longer ours to restore.
    if (mode && mode.deploymentMode === "3p") {
      if (item.modeDeploymentMode === undefined) delete mode.deploymentMode;
      else mode.deploymentMode = item.modeDeploymentMode;
      await writeJsonAtomic(set.modeConfig, mode);
    }
    if (threeP && threeP.deploymentMode === "3p") {
      // The MCP servers copied in by the connect go back with it, but only
      // while they are still exactly the values that were copied.
      const carried = item.carriedMCP || {};
      const current = servers(threeP);
      if (current && Object.keys(carried).length) {
        let changed = false;
        for (const [name, value] of Object.entries(carried)) {
          if (Object.hasOwn(current, name) && sameJson(current[name], value)) {
            delete current[name];
            changed = true;
          }
        }
        if (changed) {
          if (Object.keys(current).length) threeP.mcpServers = current;
          else delete threeP.mcpServers;
        }
      }
      if (item.threePDeploymentMode === undefined) delete threeP.deploymentMode;
      else threeP.deploymentMode = item.threePDeploymentMode;
      await writeJsonAtomic(set.threePConfig, threeP);
    }

    // _meta.json: take our entry away and put back the profile that was
    // applied before, or the first one left, or none.
    if (meta) {
      const entries = (Array.isArray(meta.entries) ? meta.entries : []).filter((entry) => !entryIsOurs(entry));
      if (meta.appliedId === PROFILE_ID) {
        const preferred = item.appliedId && item.appliedId !== PROFILE_ID
          && entries.some((entry) => entryId(entry) === item.appliedId)
          ? item.appliedId
          : entries.length ? entryId(entries[0]) : "";
        if (preferred) meta.appliedId = preferred;
        else delete meta.appliedId;
      }
      if (Array.isArray(meta.entries) || Object.hasOwn(meta, "appliedId")) {
        if (entries.length) meta.entries = entries;
        else delete meta.entries;
        await writeJsonAtomic(metaFile, meta);
      }
    }

    // Put back the fields Lane overwrote in its own profile file. Two values are
    // known: the snapshot taken before Lane's write (`owned`) and the value
    // Lane wrote into it (`written`). A field is restored only while it still
    // holds Lane's value — one the user edited since is theirs to keep. A file
    // Lane created goes away entirely.
    const prof = await doc(profFile);
    if (prof && item.owned) {
      let changed = false;
      for (const key of OWNED_FIELDS) {
        const before = item.owned[key];
        const written = item.written?.[key];
        // Only revert a field Lane did write, and only if it is unchanged since.
        if (written !== undefined && prof[key] !== written) continue;
        if (before === undefined) {
          if (Object.hasOwn(prof, key)) { delete prof[key]; changed = true; }
          continue;
        }
        if (prof[key] !== before) { prof[key] = before; changed = true; }
      }
      if (Object.hasOwn(prof, "laneProfile")) { delete prof.laneProfile; changed = true; }
      if (changed && !emptyObject(prof)) await writeJsonAtomic(profFile, prof);
      if (changed && emptyObject(prof) && !item.profileExists) await fs.rm(profFile, { force: true });
      if (emptyObject(prof)) delete profiles[set.local];
      else profiles[set.local] = JSON.stringify(prof);
    } else if (prof && !emptyObject(prof)) {
      // Keep the user's settings from Lane's profile for the next connect.
      profiles[set.local] = JSON.stringify(prof);
      if (!item.profileExists) await fs.rm(profFile, { force: true });
    } else if (!item.profileExists) {
      await fs.rm(profFile, { force: true });
    }

    // Take back the language that was carried across, if it is still ours.
    if (item.carriedLocale) {
      const app3p = await doc(set.app3pConfig);
      if (app3p && app3p.locale === item.carriedLocale
        && (item.made || []).includes(set.app3pConfig)) {
        delete app3p.locale;
        if (emptyObject(app3p)) await fs.rm(set.app3pConfig, { force: true });
        else await writeJsonAtomic(set.app3pConfig, app3p);
      }
    }

    // Remove files and folders Lane created, deepest first, when nothing
    // else went into them. A config that is back to {} leaves with Lane; a
    // directory is removed only while it is empty.
    for (const made of [...(item.made || [])].reverse()) {
      if (!(await exists(made))) continue;
      const stat = await fs.stat(made).catch(() => null);
      if (stat?.isDirectory()) {
        await fs.rmdir(made).catch(() => {});
        continue;
      }
      const value = await doc(made);
      if (value && emptyObject(value)) await fs.rm(made, { force: true });
    }
  }

  delete state["claude-desktop"];
  state[PROFILE_STATE] = profiles;
  await writeState(state, env);
  return { agent: "claude-desktop", connected: false, changed: true, restartRequired: true };
}
