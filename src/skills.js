import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dataDir } from "./config.js";
import { zcodeDir } from "./agents/zcode.js";
import { crossProcessLock } from "./accounts.js";

/**
 * The skills library: folders with a SKILL.md kept in Lane's data directory
 * and installed into clients by a directory junction (Windows) so that
 * editing the library folder IS editing the skill the client runs. Removal
 * is un-linking; nothing of the client's own is ever touched.
 *
 * Install targets, mirroring where each client looks for skills:
 *   Codex           ~/.codex/skills/<name>
 *   ZCode           ~/.zcode/skills/<name>
 *   Claude Desktop  Claude's skills folder per installation (the desktop
 *                   app's own path), plus the shared ~/.agents/skills/<name>
 *                   convention several agents adopted.
 */

const AGENTS = ["codex", "zcode", "claude-desktop"];
const SKILL_MARK = "SKILL.md";

// Skills Lane ships with. They are copied into the library on first use so
// they behave like any other skill (installable by junction, editable), and
// they cannot be removed from the library. The content lives under
// src/builtin-skills/<name>/SKILL.md and is packaged with the app.
export const BUILTIN_SKILLS = ["find-skills"];

export function isBuiltinSkill(name) {
  const wanted = String(name ?? "").toLowerCase();
  return BUILTIN_SKILLS.some((item) => item.toLowerCase() === wanted);
}

/**
 * Materialises the built-in skills in the user's library when missing. A
 * SKILL.md that already exists is left alone: the user may have edited it,
 * and a later app update must not overwrite their copy.
 */
export async function ensureBuiltins(env = process.env) {
  const root = libraryRoot(env);
  for (const name of BUILTIN_SKILLS) {
    const dir = path.join(root, name);
    const marker = path.join(dir, SKILL_MARK);
    if (await exists(marker)) continue;
    await fs.mkdir(dir, { recursive: true });
    // Read then write, with a plain string path: inside the packaged app the
    // source lives in app.asar, and Electron's fs patch reads a string path
    // there reliably (a file:// URL through copyFile is the shakier path).
    const source = fileURLToPath(new URL(`./builtin-skills/${name}/${SKILL_MARK}`, import.meta.url));
    const content = await fs.readFile(source, "utf8");
    await fs.writeFile(marker, content, "utf8");
  }
}

// Windows refuses these as file or directory names (with or without an
// extension), so a folder by such a name cannot exist in the library —
// better refused here than failed strangely at mkdir time.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

// Names Windows cannot store at all. The separators are handled separately
// above, where they also mean traversal; these five cannot name a folder on
// any Windows volume, so a request carrying one is malformed rather than a
// skill Lane merely cannot find.
const WINDOWS_FORBIDDEN = /[:*?"<>|]/;

/**
 * The one gate every skill name passes. A skill name is a single path
 * segment — never a path. The old check was a character blacklist that let
 * ".." through, and path.join(libraryRoot, "..") is the data directory
 * itself, so removeFromLibrary("..") from the HTTP control plane deleted
 * the whole data directory. Anything that is not plainly a folder name is
 * refused here rather than survived by luck.
 */
export function checkSkillName(name) {
  const value = String(name ?? "");
  if (!value || value !== value.trim()) {
    throw Object.assign(new Error("技能名不合法"), { status: 400 });
  }
  // Separators cover "../x", "..\x", absolute paths and any multi-segment
  // name; "." and ".." are traversal on their own.
  if (/[/\\]/.test(value) || value === "." || value === "..") {
    throw Object.assign(new Error("技能名不合法"), { status: 400 });
  }
  // Windows strips trailing dots (a folder created as "demo." *is* "demo"),
  // so a trailing dot would alias Lane's own library entries; a trailing
  // `~<digit>` would alias the 8.3 short name of an earlier entry. Both are
  // refused as malformed rather than survived by luck.
  if (/\.$/.test(value) || /~\d$/.test(value) || value.length > 255) {
    throw Object.assign(new Error("技能名不合法"), { status: 400 });
  }
  if (/[\x00-\x1f]/.test(value) || WINDOWS_RESERVED.test(value) || WINDOWS_FORBIDDEN.test(value)) {
    throw Object.assign(new Error("技能名不合法"), { status: 400 });
  }
  return value;
}

// Belt and braces for the two places a name becomes a filesystem path: the
// resolved target must be a direct child of the root, not just a join that
// happens to look like one.
function contained(root, dir) {
  const rel = path.relative(path.resolve(root), path.resolve(dir));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// True when `child` is `parent` itself or lives inside it. Used the other way
// round for the data directory: a source that is an ancestor of (or equal to)
// the data directory would copy the tokens and the journal with it.
function within(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// True when `a` equals `b`, sits inside `b`, or is an ancestor of `b`.
function overlaps(a, b) {
  const inside = path.relative(b, a);
  const ancestor = path.relative(a, b);
  const isPath = (rel) => rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  return isPath(inside) || isPath(ancestor);
}

function libraryRoot(env) {
  return path.join(dataDir(env), "skills");
}

function skillDir(env, name) {
  return path.join(libraryRoot(env), name);
}

// A path Windows resolves over SMB. `\\?\C:\...` is a long local path and is
// not one; `\\?\UNC\...`, `\\server\...` and device paths are.
function isNetworkPath(value) {
  const text = String(value ?? "");
  if (!text) return false;
  if (/^[\\/]{2}\?[\\/][a-z]:/i.test(text)) return false;
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(text)) return true;
  return /^[\\/]{2}/.test(text);
}

// A mapped drive looks exactly like a local one in the path string. Windows
// knows the difference; ask it once per drive, and fail open on an
// unavailable PowerShell rather than making a local import impossible.
const driveTypes = new Map();
function isRemoteVolume(root) {
  if (process.platform !== "win32") return Promise.resolve(false);
  const letter = String(root || "").slice(0, 2);
  if (!/^[a-z]:$/i.test(letter)) return Promise.resolve(false);
  const key = letter.toUpperCase();
  if (!driveTypes.has(key)) {
    driveTypes.set(key, new Promise((resolve) => {
      try {
        execFile(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", `[System.IO.DriveInfo]::new('${key}').DriveType.ToString()`],
          { windowsHide: true, timeout: 1500 },
          (error, stdout) => resolve(!error && /^Network$/i.test(String(stdout || "").trim()))
        );
      } catch {
        resolve(false);
      }
    }));
  }
  return driveTypes.get(key);
}

// Every skill mutation is a read-modify-write of the library and, for install
// and remove, of links in the clients' folders. Two of them at once used to
// interleave the existence check with the copy/remove: an install that landed
// while a remove was deleting the library left a junction pointing at nothing,
// and a second import raised a raw EEXIST. One queue per data directory, plus
// the same cross-process lock the other stores use.
const libraryQueues = new Map();
function withLibraryLock(env, work) {
  const key = path.join(dataDir(env), "skills-library");
  const previous = libraryQueues.get(key) || Promise.resolve();
  const run = () => crossProcessLock(key, work, { message: "技能目录被另一个 Lane 占用，请稍后重试" });
  const next = previous.then(run, run);
  libraryQueues.set(key, next.catch(() => {}));
  return next;
}

function windowsHome(env) {
  return env.USERPROFILE || os.homedir();
}

/** The folders each agent looks for skills in. */
export function installTargets(agent, env = process.env) {
  const home = windowsHome(env);
  if (agent === "codex") {
    const base = env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, ".codex");
    return [path.join(base, "skills")];
  }
  if (agent === "zcode") {
    // ZCode reads skills from its .zcode folder under the home it reads (HOME
    // before USERPROFILE on Windows), not from the v2 folder a user may have
    // moved in ZCode's settings.
    return [path.join(zcodeDir(env), "skills")];
  }
  if (agent === "claude-desktop") {
    const local = env.APPDATA || path.join(home, "AppData", "Roaming");
    return [path.join(local, "Claude", "skills"), path.join(home, ".agents", "skills")];
  }
  return [];
}

export function listAgents() {
  return AGENTS;
}

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

async function isSkillFolder(dir) {
  try {
    const st = await fs.stat(path.join(dir, SKILL_MARK));
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Whether a link at `link` resolves to `source`.
 *
 * A junction's readlink is the target path as it was written, so a case
 * difference or a trailing separator would make two names for one folder look
 * different. realpath resolves both sides to the same canonical path; when a
 * link is dangling realpath fails, and that link is not pointing at anything
 * Lane can own.
 */
async function pointsAt(link, source) {
  try {
    const [from, to] = await Promise.all([fs.realpath(link), fs.realpath(source)]);
    return path.resolve(from).toLowerCase() === path.resolve(to).toLowerCase();
  } catch {
    return false;
  }
}

/** The library: one row per skill folder, with its description if any. */
export async function listLibrary(env = process.env) {
  const root = libraryRoot(env);
  let entries = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    if (!(await isSkillFolder(dir))) continue;
    let description = "";
    try {
      const md = await fs.readFile(path.join(dir, SKILL_MARK), "utf8");
      const m = md.match(/^description:\s*(.+)$/m) || md.match(/^#\s+(.+)$/m);
      if (m) description = m[1].trim().slice(0, 120);
    } catch {}
    const installs = [];
    const source = path.join(root, entry.name);
    for (const agent of AGENTS) {
      let linked = false;
      let present = false;
      // A link that is there but is not Lane's: another tool's junction in a
      // shared folder, or a folder the user made by hand. It counts as
      // "occupied" rather than "installed", so the pip can say so instead of
      // reading as Lane's own install that a click cannot remove.
      let foreign = false;
      for (const target of installTargets(agent, env)) {
        const link = path.join(target, entry.name);
        try {
          const st = await fs.lstat(link);
          present = true;
          // A junction counts as Lane's install only when it points at this
          // library copy. `~/.agents/skills` is a shared convention folder:
          // another tool's link there (magpie's own library, a hand-made one)
          // made Lane show every skill as installed to Claude on every start,
          // which read as Lane installing them by itself.
          if (st.isSymbolicLink() && (await pointsAt(link, source))) linked = true;
          else foreign = true;
        } catch {}
      }
      // One row per agent, not per target. Claude Desktop has two skill
      // folders, and the renderer folds installs into a map keyed by agent:
      // two rows meant the last one won, so a real folder of the user's in
      // the second path could hide a live junction in the first.
      //
      // `linked` is what the pip toggles; `foreign` says the name is taken by
      // something Lane did not create, which the page shows separately.
      if (present) installs.push({ agent, linked, foreign: !linked && foreign });
    }
    out.push({ name: entry.name, description, installs });
  }
  return out;
}

/** Imports a folder (with a SKILL.md inside) into the library by copy. */
export async function importFrom(sourceDir, env = process.env) {
  const source = path.resolve(sourceDir);
  // A skill import is a local folder picker operation. Never let the HTTP
  // control plane turn it into an SMB request or a copy of Lane's own data
  // directory (which contains tokens and the journal). This first check is
  // the literal string: on Windows a UNC path authenticates over SMB as soon
  // as anything stats it.
  if (isNetworkPath(sourceDir) || isNetworkPath(source)) {
    throw Object.assign(new Error("技能来源必须是本地文件夹，不能是网络路径"), { status: 400 });
  }
  const name = checkSkillName(path.basename(source));
  return withLibraryLock(env, async () => {
    const target = skillDir(env, name);
    const root = path.resolve(libraryRoot(env));
    const dataRoot = path.resolve(dataDir(env));

    // lstat, not stat: a link's own path can be read without following it to
    // an SMB share. Windows cannot copy links without the symlink privilege,
    // so refusing them up front replaces a raw EPERM half-import with an
    // explanation.
    const info = await fs.lstat(source).catch(() => null);
    if (!info) {
      throw Object.assign(new Error("技能来源不存在或无法读取"), { status: 400 });
    }
    if (info.isSymbolicLink()) {
      throw Object.assign(new Error("技能来源不能是链接/快捷方式，请选择实际文件夹"), { status: 400 });
    }
    if (!info.isDirectory()) {
      throw Object.assign(new Error("技能来源必须是文件夹"), { status: 400 });
    }
    if (!(await isSkillFolder(source))) {
      throw Object.assign(new Error("所选文件夹里没有 SKILL.md，不是技能"), { status: 400 });
    }

    // The data directory and the library root must exist before realpath.
    // The old check swallowed a failed realpath(root) on a fresh install and
    // silently skipped the "a shortcut to the data directory is still the
    // data directory" guard.
    await fs.mkdir(dataRoot, { recursive: true, mode: 0o700 });
    await fs.mkdir(root, { recursive: true });
    const [realSource, realRoot, realData] = await Promise.all([
      fs.realpath(source).catch(() => ""),
      fs.realpath(root).catch(() => ""),
      fs.realpath(dataRoot).catch(() => "")
    ]);
    if (!realSource || !realRoot || !realData) {
      throw Object.assign(new Error("无法解析技能来源或 Lane 数据目录"), { status: 400 });
    }
    // A link in an ancestor directory can resolve to a share even though the
    // literal path looked local; reject the resolved form too.
    if (isNetworkPath(realSource)) {
      throw Object.assign(new Error("技能来源必须是本地文件夹，不能是网络路径"), { status: 400 });
    }
    // Copying a folder that is already the library copy (or sits inside it)
    // would recurse into itself. A source that is the data directory, or sits
    // above it, would copy the tokens and the journal with it; a folder merely
    // placed inside the data directory is its own subtree, so it stays
    // importable.
    if (within(source, dataRoot) || within(realSource, realData)) {
      throw Object.assign(new Error(`技能「${name}」位于 Lane 数据目录内`), { status: 400 });
    }
    if (overlaps(source, root) || overlaps(realSource, realRoot)) {
      throw Object.assign(new Error(`技能「${name}」已在库中或位于 Lane 数据目录内`), { status: 400 });
    }
    if (await exists(target)) {
      throw Object.assign(new Error(`技能「${name}」已在库中`), { status: 400 });
    }
    // A mapped network drive looks like a local drive letter; ask Windows
    // (once per drive, best effort) before copying a whole tree over SMB.
    const sourceVolume = path.parse(realSource).root;
    const dataVolume = path.parse(realData).root;
    if (sourceVolume.toLowerCase() !== dataVolume.toLowerCase() && await isRemoteVolume(sourceVolume)) {
      throw Object.assign(new Error("技能来源不能是网络驱动器，请先复制到本地磁盘"), { status: 400 });
    }

    // Copy into a staging directory and rename: a failed copy must not leave
    // a half-imported folder the list cannot see but a retry cannot replace
    // ("已在库中" forever).
    const staging = path.join(dataRoot, `.skill-import-${randomUUID()}`);
    try {
      await fs.cp(source, staging, { recursive: true, dereference: false });
      await fs.rename(staging, target);
    } catch (error) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
      if (error?.status) throw error;
      if (error?.code === "EPERM" && /symlink/i.test(String(error?.message || ""))) {
        throw Object.assign(new Error("技能目录里含有链接/快捷方式，Windows 无法复制；请移除链接后重试"), { status: 400 });
      }
      if (await exists(target)) {
        throw Object.assign(new Error(`技能「${name}」已在库中`), { status: 400 });
      }
      throw error;
    }
    return { name, imported: true };
  });
}

/**
 * Removes a skill from the library, un-linking it from every client.
 *
 * Only links Lane made are taken away. A real folder that happens to share
 * the name — something the user installed by hand, or another tool's skill
 * — is left alone: deleting it would destroy work Lane never created.
 */
export async function removeFromLibrary(name, env = process.env) {
  checkSkillName(name);
  // Refuse here as well as in the control plane: the name comparison is
  // case-insensitive because Windows resolves the folder that way, and a
  // removed built-in is re-created from the package on the next list —
  // silently discarding the user's edits and any files they added.
  if (isBuiltinSkill(name)) {
    throw Object.assign(new Error("内置技能不能删除"), { status: 400 });
  }
  return withLibraryLock(env, async () => {
    const source = path.join(libraryRoot(env), name);
    let removed = 0;
    for (const agent of AGENTS) {
      for (const target of installTargets(agent, env)) {
        const p = path.join(target, name);
        // A validated name is one segment, but the containment check is what
        // actually proves the link sits inside the client's skills folder.
        if (!contained(target, p)) continue;
        try {
          const st = await fs.lstat(p);
          // Only a link Lane made is removed: `~/.agents/skills` is shared, and
          // another tool's junction there is not Lane's to delete.
          if (!st.isSymbolicLink() || !(await pointsAt(p, source))) continue;
          await fs.unlink(p);
          removed++;
        } catch {}
      }
    }
    const root = libraryRoot(env);
    const dir = skillDir(env, name);
    // The guard that turns ".." from a data-directory deletion into a refusal:
    // only a direct child of the library is ever removed.
    if (contained(root, dir) && await exists(dir)) {
      await fs.rm(dir, { recursive: true, force: true });
      return { removed, library: true };
    }
    return { removed };
  });
}

/** Installs (junctions) one library skill into one client. */
export async function installTo(name, agent, env = process.env) {
  checkSkillName(name);
  return withLibraryLock(env, async () => {
    const root = libraryRoot(env);
    const source = path.resolve(skillDir(env, name));
    // The junction's target is the library copy; if the name somehow resolved
    // outside it, nothing downstream is safe to create.
    if (!contained(root, source)) {
      throw Object.assign(new Error("库中没有这个技能"), { status: 404 });
    }
    if (!(await isSkillFolder(source))) {
      throw Object.assign(new Error("库中没有这个技能"), { status: 404 });
    }
    if (!AGENTS.includes(agent)) throw Object.assign(new Error("未知客户端"), { status: 400 });
    const results = [];
    for (const target of installTargets(agent, env)) {
      const link = path.join(target, name);
      if (!contained(target, link)) continue;
      // lstat, not access: a dangling junction still owns the name, while
      // access() follows the link and would call it absent — then symlink()
      // failed with EEXIST on a link Lane itself had made.
      let occupied = null;
      try { occupied = await fs.lstat(link); } catch {}
      if (occupied) {
        // A junction already pointing at this library copy is Lane's own
        // install (the user clicked twice, or the renderer was stale): report
        // it as installed instead of "occupied by someone else's folder".
        if (occupied.isSymbolicLink() && (await pointsAt(link, source))) {
          results.push({ target, linked: true, existed: true, ours: true });
          continue;
        }
        results.push({ target, linked: false, existed: true });
        continue;
      }
      await ensureDir(target);
      // ntfs junctions require an absolute target, which path.resolve gives.
      // The lstat above cannot make the create race-free: a parallel install of
      // the same skill saw the same empty slot, and the loser's symlink threw
      // raw EEXIST even though the install had in fact succeeded. Re-checking
      // under the error turns that into the same "ours" answer a second click
      // gets on the lstat path.
      try {
        await fs.symlink(source, link, "junction");
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        if (await pointsAt(link, source)) {
          results.push({ target, linked: true, existed: true, ours: true });
          continue;
        }
        results.push({ target, linked: false, existed: true });
        continue;
      }
      results.push({ target, linked: true });
    }
    // The renderer needs to know whether anything was actually installed:
    // "已安装到 Claude" beside a pip that never lights up reads as a broken
    // button when every target already holds a folder of the user's own.
    return {
      name,
      agent,
      results,
      linked: results.some((r) => r.linked),
      occupied: results.filter((r) => r.existed && !r.ours).map((r) => r.target)
    };
  });
}

/** Removes the installed links of one skill from one client. */
export async function uninstallFrom(name, agent, env = process.env) {
  checkSkillName(name);
  return withLibraryLock(env, async () => {
    const source = path.join(libraryRoot(env), name);
    let removed = 0;
    for (const target of installTargets(agent, env)) {
      const link = path.join(target, name);
      if (!contained(target, link)) continue;
      try {
        const st = await fs.lstat(link);
        // Only Lane's own junction goes: `~/.agents/skills` is a shared folder,
        // and unlinking another tool's link would break that tool's install.
        if (!st.isSymbolicLink() || !(await pointsAt(link, source))) continue;
        await fs.unlink(link);
        removed++;
      } catch {}
    }
    return { name, agent, removed };
  });
}

async function ensureDir(p) {
  await fs.mkdir(p, { recursive: true });
}

/** True when the folder is inside Lane's own skill library. */
export function inLibrary(p, env = process.env) {
  // A relative-path check, not a prefix compare: `startsWith` reads a
  // sibling folder (`…\skills-evil`) as inside `…\skills`.
  const root = path.resolve(libraryRoot(env));
  const rel = path.relative(root, path.resolve(p));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
