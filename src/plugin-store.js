import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL, fileURLToPath } from "node:url";
import { dataDir } from "./config.js";
import { readSettings } from "./settings.js";
import { crossProcessLock } from "./accounts.js";
import {
  hostsInSource,
  urlsInSource,
  pathsInSource,
  diffSets,
  exportsInSource,
  versionConstantsInSource,
  sizeOfSource
} from "./plugin-source.js";

/**
 * The real fetch, captured before any egress guard can replace the global.
 *
 * The updater talks to the npm registry, not to a provider, so it must not be
 * subject to the plugin egress allowlist. The guard swaps `globalThis.fetch`
 * for the duration of a provider's work (see egress.js); a status poll doing a
 * usage read while the user pressed 检查更新 made every registry request look
 * like third-party plugin traffic and get refused with "registry.npmjs.org is
 * not an allowed upstream host" — the check reported no update for a plugin
 * that had one. Capturing the native fetch at import time keeps this one call
 * out of that window.
 */
const nativeFetch = globalThis.fetch;

// Where the plugin metadata may be read from, in order. The public registry
// is the canonical source; the mirror is the same packages behind a CDN that
// answers from inside mainland China, where the canonical host times out.
const REGISTRIES = [
  "https://registry.npmjs.org",
  "https://registry.npmmirror.com"
];

// Ceilings for what one update may cost in memory: the largest real release
// here is well under a megabyte, and neither the download nor its expansion may
// grow with whatever the registry decides to send.
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;

// A registry response names both the tarball and the hash that vouches for
// it. Trusting its URL means anyone who can alter that response (or win a
// race between the two registries) can serve arbitrary bytes with a matching
// digest. Restrict downloads to the registries themselves and their known
// CDN; a redirect is followed manually so it cannot escape the allowlist.
const TARBALL_HOSTS = new Set([
  ...REGISTRIES.map((base) => new URL(base).hostname),
  "cdn.npmmirror.com"
]);

function assertTarballUrl(value) {
  let url;
  try {
    url = new URL(String(value || ""));
  } catch {
    throw new Error("插件包地址无效，已拒绝安装");
  }
  if (url.protocol !== "https:") throw new Error("插件包必须经 HTTPS 下载，已拒绝安装");
  if (url.username || url.password) throw new Error("插件包地址不得包含凭据，已拒绝安装");
  if (!TARBALL_HOSTS.has(url.hostname)) {
    throw new Error(`插件包来源 ${url.hostname} 不在允许列表，已拒绝安装`);
  }
  return url;
}

/**
 * The vendored upstream plugins, and the updater around them.
 *
 * The copy shipped in vendor/ is the fallback and the known-good baseline. A
 * newer copy, when the user asks for one, lives under
 * `%LOCALAPPDATA%\lane\plugins\<key>\` and is what the providers load first.
 * Nothing is ever replaced silently: a download is staged, the hosts and paths
 * it names are diffed against the installed copy, and the user applies it after
 * reading that diff. A failed load falls back to the older copy.
 */

export const PLUGINS = {
  "workbuddy-auth": {
    title: "WorkBuddy Auth",
    packageName: "@magpie-community/opencode-workbuddy-auth",
    builtin: "workbuddy-auth",
    description: "WorkBuddy 国内版 / 海外版的登录、模型与请求适配"
  },
  "trae-auth": {
    title: "Trae Auth",
    packageName: "@magpie-community/opencode-trae-auth",
    builtin: "trae-auth",
    description: "Trae CN / Trae Global 的登录、模型与请求适配"
  },
  "qoder-auth": {
    title: "Qoder Auth",
    packageName: "@magpie-community/opencode-qoder-auth",
    builtin: "qoder-auth",
    description: "Qoder 国际版 / 国内版的登录、模型与请求适配"
  },
  "codearts-auth": {
    title: "CodeArts Auth",
    packageName: "@magpie-community/opencode-codearts-auth",
    builtin: "codearts-auth",
    description: "华为云码道（CodeArts）的登录、模型与请求适配",
    // The package lives in the upstream repository but is not on npm (both
    // registries answer 404), so there is no release to check for and no
    // tarball to verify. The vendored copy is the only source; saying so is
    // better than a row that reports "检查失败" every time it is asked.
    published: false
  },
  "kiro-auth": {
    title: "Kiro Auth",
    packageName: "@magpie-community/opencode-kiro-auth",
    builtin: "kiro-auth",
    description: "Kiro 订阅（Free / Pro / Pro+ / Power）的登录、模型与请求适配"
  },
  "agy-cli-auth": {
    title: "Antigravity (local agy CLI)",
    packageName: "@magpie-community/opencode-agy-cli-auth",
    builtin: "agy-cli-auth",
    description: "通过本机 agy CLI 使用 Antigravity 订阅模型（agy 自己登录、自己发请求）",
    // The package lives in the upstream repository but is not on npm (both
    // registries answer 404), so there is no release to check for and no
    // tarball to verify. The vendored copy is the only source.
    published: false
  },
  "raccoon-auth": {
    title: "Raccoon Auth",
    packageName: "@magpie-community/opencode-raccoon-auth",
    builtin: "raccoon-auth",
    description: "商汤小浣熊（Raccoon, xiaohuanxiong.com）的登录、模型与请求适配",
    // Like CodeArts and agy-cli, the package is in the upstream repository but
    // not on npm (both registries answer 404), so there is no release to check
    // for and no tarball to verify. The vendored copy is the only source.
    published: false
  }
};

export const PLUGIN_KEYS = Object.keys(PLUGINS);

export function pluginRoot(env = process.env) {
  return path.join(dataDir(env), "plugins");
}

function builtinDir(key) {
  return fileURLToPath(new URL(`../vendor/${PLUGINS[key].builtin}/`, import.meta.url));
}

function externalDir(key, env) {
  return path.join(pluginRoot(env), key);
}

function stagingDir(key, env) {
  return path.join(pluginRoot(env), ".staging", key);
}

function backupDir(key, env) {
  return path.join(pluginRoot(env), ".backup", key);
}

// Installing a plugin is a directory swap: rm and rename over plugins/<key>.
// Two overlapping calls — the opt-in auto-updater's tick and a user pressing
// 更新/应用 in the window, or 应用 and 回滚 one after the other — used to
// interleave those filesystem sequences. Measured on this tree: 17 of 40
// concurrent stagings left package.json from one release beside index.mjs from
// another, and a second apply deleted the rollback copy the first had just put
// in place. Every other store here serialises its read-modify-write; this one
// now does too, in-process and across processes (a `lane` CLI command sharing
// the data directory). The download itself stays outside the lock so a slow
// registry never blocks a rollback.
const queues = new Map();

function serial(key, env, work) {
  const target = path.join(pluginRoot(env), key);
  const previous = queues.get(target) || Promise.resolve();
  const run = () => crossProcessLock(target, work, { message: "插件目录被另一个 Lane 占用，请稍后重试" });
  const next = previous.then(run, run);
  queues.set(target, next.catch(() => {}));
  return next;
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * The copy a provider should import.
 *
 * An external install wins only while it is not older than the copy that
 * ships. An external directory outlives the built-in it replaced: an update
 * applied against 0.2.34 leaves 0.2.35 on disk, and once the vendored baseline
 * moves past it that stale copy would otherwise be loaded forever — exactly
 * how an external 0.2.27 once hid a built-in 0.2.34. Comparing versions keeps
 * the invariant the store assumes ("a newer copy lives under plugins/<key>")
 * without deleting anything the user installed.
 */
async function pluginCopy(key, env) {
  const external = externalDir(key, env);
  const builtin = builtinDir(key);
  if (!(await exists(path.join(external, "index.mjs")))) {
    return { dir: builtin, external: false };
  }
  const [externalVersion, builtinVersion] = await Promise.all([dirVersion(external), dirVersion(builtin)]);
  if (externalVersion && builtinVersion && compareVersions(externalVersion, builtinVersion) < 0) {
    return { dir: builtin, external: false, shadowed: { version: externalVersion, path: external } };
  }
  return { dir: external, external: true };
}

/** The directory a provider should import for this plugin. */
export async function pluginDir(key, env = process.env) {
  return (await pluginCopy(key, env)).dir;
}

/**
 * The URL a provider imports. The newer-of-the-two copy wins; the vendored
 * copy is the fallback, which is also what keeps a failed update from bricking
 * Lane.
 */
export async function pluginEntryUrl(key, env = process.env) {
  if (!PLUGINS[key]) throw new Error(`unknown plugin: ${key}`);
  return pathToFileURL(path.join((await pluginCopy(key, env)).dir, "index.mjs"));
}

/** Local facts about one plugin: which copy is loaded, version, license, sha. */
export async function pluginInfo(key, env = process.env) {
  const spec = PLUGINS[key];
  if (!spec) throw new Error(`unknown plugin: ${key}`);
  const external = externalDir(key, env);
  const externalIndex = path.join(external, "index.mjs");
  const externalExists = await exists(externalIndex);
  const copy = await pluginCopy(key, env);
  const installed = copy.external;
  const dir = copy.dir;
  const pkg = await readJson(path.join(dir, "package.json"));
  const indexFile = path.join(dir, "index.mjs");
  let sha = "";
  try {
    sha = createHash("sha256").update(await fs.readFile(indexFile)).digest("hex");
  } catch {}
  return {
    key,
    title: spec.title,
    packageName: spec.packageName,
    description: spec.description,
    installed,
    version: pkg?.version || "",
    license: pkg?.license || "",
    sha,
    path: installed ? external : "内置",
    // A package the registry does not carry has no release to compare with:
    // the page says so instead of reporting a failed check on every press.
    published: spec.published !== false,
    // Even a first external install can be rolled back: removing it returns
    // the provider to the built-in copy that shipped with Lane. A stale
    // external copy still counts, so the page can offer to remove it.
    canRollback: externalExists || (await exists(backupDir(key, env))),
    // Present only when an older external copy is on disk but superseded:
    // the built-in copy is what runs.
    ...(copy.shadowed ? { shadowed: copy.shadowed } : {})
  };
}

export async function listPlugins(env = process.env) {
  return Promise.all(PLUGIN_KEYS.map((key) => pluginInfo(key, env)));
}

const META_TTL_MS = 10 * 60 * 1000;
const metaCache = new Map();

// The registry that answered last. A mainland connection cannot reach the
// canonical host at all, so every check would otherwise pay its connect
// timeout before falling through to the mirror.
let preferredRegistry = "";

/**
 * One registry document.
 *
 * The first call races the registries and keeps whichever answers; later calls
 * go straight to it. A failure used to reach the user as undici's bare "fetch
 * failed", which says neither what happened nor what to do, so each cause is
 * named and every registry's outcome is reported when none works.
 */
export async function fetchJson(pathname, timeoutMs = 15000) {
  const order = preferredRegistry
    ? [preferredRegistry, ...REGISTRIES.filter((base) => base !== preferredRegistry)]
    : REGISTRIES;

  if (preferredRegistry) {
    const doc = await readRegistry(preferredRegistry, pathname, timeoutMs);
    if (doc.ok) return doc.value;
    // The preferred one went away; forget it and try the rest.
    preferredRegistry = "";
  }

  const failures = [];
  const attempts = REGISTRIES.map(async (base) => {
    const doc = await readRegistry(base, pathname, timeoutMs);
    if (!doc.ok) throw Object.assign(new Error(doc.reason), { base });
    return { base, value: doc.value };
  });

  // Racing keeps the slow, unreachable host from delaying the answer: the
  // mirror replies in a few hundred milliseconds while the canonical host is
  // still waiting for a connection that will never open.
  try {
    const first = await Promise.any(attempts);
    preferredRegistry = first.base;
    return first.value;
  } catch (error) {
    for (const item of error?.errors || []) failures.push(item?.message || String(item));
    throw new Error(failures.join("；") || "无法连接 npm registry");
  }
}

async function readRegistry(base, pathname, timeoutMs) {
  const url = `${base}${pathname}`;
  try {
    const response = await nativeFetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) return { ok: false, reason: `${hostOf(base)} 返回 ${response.status}` };
    return { ok: true, value: await response.json() };
  } catch (error) {
    return { ok: false, reason: `${hostOf(base)} ${reasonOf(error)}` };
  }
}

function hostOf(base) {
  return String(base).replace(/^https?:\/\//, "");
}

/** A cause the user can act on, not undici's "fetch failed". */
function reasonOf(error) {
  const code = String(error?.cause?.code || error?.code || "");
  if (code === "UND_ERR_CONNECT_TIMEOUT" || /timeout/i.test(code)) return "连接超时";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "域名解析失败";
  if (code === "ECONNREFUSED") return "拒绝连接";
  if (code === "ECONNRESET" || /socket hang up/i.test(String(error?.message))) return "连接被重置";
  if (/aborted/i.test(String(error?.message))) return "超时未响应";
  return String(error?.message || error || "未知错误");
}

/** The registry's `latest` document for one plugin, cached briefly. */
export async function latestInfo(key, env = process.env) {
  const spec = PLUGINS[key];
  if (!spec) throw new Error(`unknown plugin: ${key}`);
  // A package the registry never carried cannot have a "latest": asking would
  // be a guaranteed 404 reported as a failed check on every press.
  if (spec.published === false) {
    return { version: "", tarball: "", integrity: "", publishedAt: "", unpublished: true };
  }
  const cacheKey = `${dataDir(env)}:${key}`;
  const hit = metaCache.get(cacheKey);
  if (hit && Date.now() - hit.at < META_TTL_MS) return hit.value;
  const encoded = encodeURIComponent(spec.packageName).replace(/^%40/, "@");
  const doc = await fetchJson(`/${encoded}/latest`);
  // Validate before caching: a malicious registry response must not seed the
  // metadata cache with a URL a later download would blindly follow.
  if (doc.dist?.tarball) assertTarballUrl(doc.dist.tarball);
  const value = {
    version: String(doc.version || ""),
    tarball: String(doc.dist?.tarball || ""),
    integrity: String(doc.dist?.integrity || ""),
    publishedAt: doc.time || ""
  };
  metaCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

export async function checkUpdates(env = process.env) {
  const rows = [];
  for (const key of PLUGIN_KEYS) {
    const local = await pluginInfo(key, env);
    try {
      const latest = await latestInfo(key, env);
      rows.push({
        key,
        title: local.title,
        installedVersion: local.version,
        latestVersion: latest.version,
        updateAvailable: Boolean(latest.version && latest.version !== local.version),
        integrity: latest.integrity,
        // Not on the registry: the row says "源码内置" rather than "已是最新",
        // which would claim a check that never happened.
        unpublished: latest.unpublished === true,
        error: ""
      });
    } catch (error) {
      rows.push({
        key,
        title: local.title,
        installedVersion: local.version,
        latestVersion: "",
        updateAvailable: false,
        error: error?.message || "无法连接 npm registry"
      });
    }
  }
  return rows;
}

/** Extract a gzipped npm tarball into a Map of `package/...` -> Buffer. */
export function untar(gz) {
  // Decompression is the cheap way to turn a few megabytes into gigabytes; the
  // real upstream entry files are a few hundred kilobytes, so this cap is two
  // orders of magnitude above anything a plugin release carries.
  let buf;
  try {
    buf = zlib.gunzipSync(gz, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (error) {
    if (error?.code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError) {
      throw new Error("插件包解压后过大，已拒绝安装");
    }
    throw new Error(`插件包无法解压：${error?.message || error}`);
  }
  const files = new Map();
  let offset = 0;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim(), 8) || 0;
    const data = buf.subarray(offset + 512, offset + 512 + size);
    if (name && !name.endsWith("/")) files.set(name.replace(/^\.\//, ""), Buffer.from(data));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

function verifyIntegrity(buffer, integrity) {
  const match = /^sha512-(.+)$/.exec(String(integrity || ""));
  if (!match) return false;
  const actual = createHash("sha512").update(buffer).digest("base64");
  return actual === match[1];
}

async function currentSource(key, env) {
  const info = await pluginInfo(key, env);
  const file = info.installed
    ? path.join(externalDir(key, env), "index.mjs")
    : path.join(builtinDir(key), "index.mjs");
  return fs.readFile(file, "utf8");
}

/**
 * A parse-only smoke test of the staged entry.
 *
 * `node --check` reads the file as an ES module and reports syntax errors
 * without executing a line of it. The old check imported the staged module
 * outright — which ran its top-level code in the gateway process *before*
 * the user had seen the diff they were asked to approve, so the review the
 * updater advertises was not a boundary at all. A corrupted download still
 * fails here, which is all the original check was for; a malicious one gets
 * nothing until applyUpdate() has run and the user has said yes.
 *
 * Best-effort on purpose: when no node can be spawned (a packaged desktop
 * build without node on PATH), the check is skipped rather than failing the
 * update — applyUpdate keeps a rollback, and nothing has executed yet.
 */
function syntaxCheck(file) {
  return new Promise((resolve) => {
    const args = ["--check", file];
    const command = process.versions?.electron ? "node" : process.execPath;
    const child = spawn(command, args, { windowsHide: true, stdio: "ignore" });
    child.once("error", () => resolve(null));
    child.once("exit", (code) => resolve(code === 0));
  });
}

// Exported for the test suite, in the same spirit as `untar`: staging is the
// security-sensitive boundary, and the tests pin that it parses but never
// executes what it writes.
export async function writeStaged(key, env, files) {
  // The key becomes a path segment below; a hostile one must not reach a write.
  if (!PLUGINS[key]) throw new Error(`unknown plugin: ${key}`);
  const dir = stagingDir(key, env);
  const temp = `${dir}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.rm(temp, { recursive: true, force: true });
  await fs.mkdir(path.dirname(temp), { recursive: true, mode: 0o700 });
  await fs.mkdir(temp, { recursive: true, mode: 0o700 });
  try {
    for (const [name, buffer] of files) {
      const base = path.basename(name);
      if (!["index.mjs", "opencode.mjs", "opencode2.mjs", "package.json", "README.md", "LICENSE", "NOTICE.md"].includes(base)) continue;
      await fs.writeFile(path.join(temp, base), buffer, { mode: 0o600 });
    }
    const entry = path.join(temp, "index.mjs");
    if (!(await exists(entry))) throw new Error("插件包中没有 index.mjs");
    // Parse, never run: a module that cannot even load must fail here, while
    // the installed copy is still untouched — without executing its top-level
    // code ahead of the review the diff is supposed to be.
    const parsed = await syntaxCheck(entry);
    if (parsed === false) throw new Error("插件包语法检查未通过，已拒绝安装");
    // Swap the finished copy in whole. The old code emptied the live staging
    // directory and then wrote into it, so a crash — or a second staging run —
    // left it holding files from two releases, and applyUpdate() installed
    // exactly that mixture. A rename is atomic: a reader sees the previous copy
    // or the new one, never a half-written blend.
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rename(temp, dir);
    return dir;
  } catch (error) {
    await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Download and stage the latest release, returning the diff a user needs to
 * approve. Nothing under plugins/<key>/ is changed until applyUpdate().
 */
export async function stageUpdate(key, env = process.env) {
  const info = await pluginInfo(key, env);
  const latest = await latestInfo(key, env);
  if (!latest.version || latest.version === info.version) {
    return { key, upToDate: true, ...info };
  }
  if (!latest.tarball) throw new Error("registry did not return a tarball");
  assertTarballUrl(latest.tarball);
  let tarballUrl = latest.tarball;
  let response = await nativeFetch(latest.tarball, { signal: AbortSignal.timeout(30000), redirect: "manual" });
  // Follow redirects by hand so each hop is checked against the allowlist;
  // the registry's integrity alone cannot vouch for a host it redirected to.
  for (let hop = 0; hop < 5 && [301, 302, 303, 307, 308].includes(response.status); hop += 1) {
    const location = response.headers.get("location");
    if (!location) throw new Error("插件包重定向缺少地址，已拒绝安装");
    tarballUrl = new URL(location, tarballUrl).toString();
    assertTarballUrl(tarballUrl);
    response = await nativeFetch(tarballUrl, { signal: AbortSignal.timeout(30000), redirect: "manual" });
  }
  if (!response.ok) throw new Error(`下载插件包失败：${response.status}`);
  // A registry can serve any bytes it likes, and it signs the digest it serves,
  // so the integrity check below only guards the *transport*, not the publisher.
  // Bound the body here and the decompressed archive in untar(): an enormous
  // response would otherwise be buffered whole and expanded in one synchronous
  // allocation, taking the gateway down with it.
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > MAX_TARBALL_BYTES) {
    throw new Error(`插件包过大（${declared} 字节），已拒绝下载`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_TARBALL_BYTES) {
    throw new Error(`插件包过大（${buffer.length} 字节），已拒绝下载`);
  }
  if (!verifyIntegrity(buffer, latest.integrity)) {
    throw new Error("插件包校验失败：SHA-512 与 registry 不一致，已拒绝安装");
  }
  const files = untar(buffer);
  const pkg = JSON.parse(files.get("package/package.json")?.toString("utf8") || "{}");
  const before = await currentSource(key, env);
  const after = files.get("package/index.mjs")?.toString("utf8") || "";
  if (!after) throw new Error("插件包中没有 index.mjs");
  const publishedAt = await publishedTime(key, latest.version, env);
  // Only the filesystem swap is serialised: the download above may take half a
  // minute, and holding the plugin's lock for it would make a rollback fail.
  await serial(key, env, () => writeStaged(key, env, files));
  return {
    key,
    title: info.title,
    fromVersion: info.version,
    toVersion: String(pkg.version || latest.version || ""),
    license: String(pkg.license || ""),
    integrity: latest.integrity,
    publishedAt,
    upToDate: false,
    diff: {
      hosts: diffSets(hostsInSource(before), hostsInSource(after)),
      // The full URL, path included. A host that stays put while the path
      // moves is a change a reviewer needs to see, and `paths` alone does not
      // see an endpoint written as an absolute URL.
      urls: diffSets(urlsInSource(before), urlsInSource(after)),
      paths: diffSets(pathsInSource(before), pathsInSource(after)),
      // What else the upgrade carries, read from the two copies of the source.
      // The vendor ships no changelog, so this is the honest shape of "what
      // changed": factories, protocol version pins, and the file's size.
      exports: diffSets(exportsInSource(before), exportsInSource(after)),
      versions: versionConstantDiff(before, after),
      size: { from: sizeOfSource(before), to: sizeOfSource(after) }
    }
  };
}

/**
 * The release time of one version, from the registry's packument.
 *
 * The `/latest` document carries no `time`, so this is a second read — but it
 * happens only when a user opens an update, for one plugin. A failure is not
 * fatal: the summary simply omits the date.
 */
async function publishedTime(key, version, env = process.env) {
  try {
    const spec = PLUGINS[key];
    const encoded = encodeURIComponent(spec.packageName).replace(/^%40/, "@");
    const doc = await fetchJson(`/${encoded}`, 20000);
    return String(doc?.time?.[version] || "");
  } catch {
    return "";
  }
}

/** Which declared version constants moved between two copies. */
function versionConstantDiff(before, after) {
  const from = versionConstantsInSource(before);
  const to = versionConstantsInSource(after);
  const keys = new Set([...Object.keys(from), ...Object.keys(to)]);
  const changed = [];
  for (const name of keys) {
    if ((from[name] || "") === (to[name] || "")) continue;
    changed.push({ name, from: from[name] || "", to: to[name] || "" });
  }
  return changed;
}

async function backupCurrent(key, env) {
  const external = externalDir(key, env);
  if (!(await exists(external))) return false;
  const backup = backupDir(key, env);
  await fs.rm(backup, { recursive: true, force: true });
  await fs.mkdir(path.dirname(backup), { recursive: true, mode: 0o700 });
  await fs.rename(external, backup);
  return true;
}

/**
 * Apply the staged copy, keeping the previous external copy for rollback.
 *
 * The swap runs under the plugin's lock: a second apply would otherwise move
 * the freshly installed copy into `.backup` and delete the rollback copy the
 * first one had just preserved (measured: 3 of 40 overlapping applies ended in
 * an EPERM rename for the user while the update itself had already landed).
 */
export async function applyUpdate(key, env = process.env) {
  // Validate the key before anything else: the staging and external paths are
  // joined from it, and a hostile key must not reach a rename or a rm.
  if (!PLUGINS[key]) throw new Error(`unknown plugin: ${key}`);
  return serial(key, env, () => applyStaged(key, env));
}

async function applyStaged(key, env) {
  const stage = stagingDir(key, env);
  if (!(await exists(path.join(stage, "index.mjs")))) {
    throw new Error("没有待安装的插件，请先检查更新");
  }
  await backupCurrent(key, env);
  await fs.mkdir(pluginRoot(env), { recursive: true, mode: 0o700 });
  try {
    await fs.rename(stage, externalDir(key, env));
  } catch (error) {
    // The old external copy was moved aside before the new one landed; put it
    // back so a failed install is not a failed install *and* a lost old copy.
    const backup = backupDir(key, env);
    if (await exists(backup)) {
      await fs.rename(backup, externalDir(key, env)).catch(() => {});
    }
    throw error;
  }
  return pluginInfo(key, env);
}

/** Numeric-aware compare of two plugin versions; <0 when a is older. */
function compareVersions(a, b) {
  const parts = (v) => String(v || "").split(/[.+-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  // A prerelease sorts below its own release. The trailing "-beta" (or
  // "-beta.2") segment used to compare greater than a missing one, so
  // rollback judged an installed release older than its own prerelease
  // backup and deleted the backup instead of restoring it. The core is
  // compared without the tag; the tag only breaks a core tie, always
  // downward.
  const splitTag = (v) => {
    const at = v.findIndex((p) => typeof p !== "number");
    return at < 0 ? [v, ""] : [v.slice(0, at), v.slice(at).map(String).join(".")];
  };
  const [x, tagA] = splitTag(parts(a));
  const [y, tagB] = splitTag(parts(b));
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const p = x[i];
    const q = y[i];
    if (p === q) continue;
    if (typeof p === "number" && typeof q === "number") return p - q;
    return String(p ?? "") < String(q ?? "") ? -1 : 1;
  }
  if (tagA !== tagB) {
    if (!tagA) return 1;
    if (!tagB) return -1;
    return tagA < tagB ? -1 : 1;
  }
  return 0;
}

async function dirVersion(dir) {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8"));
    return String(pkg?.version || "");
  } catch {
    return "";
  }
}

/**
 * Remove the external copy (or restore the backup) and use the built-in one.
 *
 * The backup is restored only when it is genuinely older. Applying the same
 * release twice leaves a backup of the version it replaced, so an unconditional
 * restore "rolled back" to the same version and the row then showed no update
 * at all — the release the user had found stayed invisible.
 */
export async function rollbackPlugin(key, env = process.env) {
  // Validate the key before the rm: `externalDir` joins it raw, and the
  // "unknown plugin" check at the bottom ran *after* the directory was
  // already gone — a hostile key could name any folder on the machine.
  if (!PLUGINS[key]) throw new Error(`unknown plugin: ${key}`);
  return serial(key, env, () => rollbackNow(key, env));
}

async function rollbackNow(key, env) {
  const backup = backupDir(key, env);
  const external = externalDir(key, env);
  const currentVersion = await dirVersion(external);
  await fs.rm(external, { recursive: true, force: true });
  if (await exists(backup)) {
    const backupVersion = await dirVersion(backup);
    const older = backupVersion && (!currentVersion || compareVersions(backupVersion, currentVersion) < 0);
    if (older) {
      await fs.rename(backup, external);
    } else {
      // Not a rollback: same or newer than what it would replace. Drop it and
      // fall through to the built-in copy.
      await fs.rm(backup, { recursive: true, force: true });
    }
  }
  return pluginInfo(key, env);
}

/** The staged diff, if a download is waiting. */
export async function stagedPreview(key, env = process.env) {
  const stage = stagingDir(key, env);
  if (!(await exists(path.join(stage, "index.mjs")))) return null;
  try {
    const pkg = await readJson(path.join(stage, "package.json"));
    return { key, version: pkg?.version || "", license: pkg?.license || "" };
  } catch {
    return null;
  }
}

/**
 * The opt-in automatic path. It downloads and stages a new release, and
 * always leaves the decision to the user: the diff is a static-text
 * heuristic, so "no new hosts or paths" says nothing about what else the
 * code might do, and a silent apply would put the updater's one human gate
 * on an honor system.
 *
 * The staged copy is applied from the plugin page, with the diff and one
 * click — the same flow an update found by hand takes.
 */
export async function autoUpdate(env = process.env) {
  const settings = await readSettings(env).catch(() => ({}));
  if (settings.pluginAutoUpdate !== true) return { skipped: true, results: [] };
  const results = [];
  for (const key of PLUGIN_KEYS) {
    try {
      const preview = await stageUpdate(key, env);
      if (preview.upToDate) {
        results.push({ key, action: "current" });
        continue;
      }
      results.push({ key, action: "needs-review", preview });
    } catch (error) {
      results.push({ key, action: "error", error: error?.message || "update failed" });
    }
  }
  return { skipped: false, results };
}

