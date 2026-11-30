import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ensureBuiltins,
  importFrom,
  installTo,
  listLibrary,
  removeFromLibrary
} from "../src/skills.js";

/**
 * The skill library's trust boundaries, written down as tests: a built-in is
 * never removable under a case variant, the library mutations are serialized,
 * and an import either lands complete or leaves nothing behind.
 */

async function tempEnv(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-skills-hardening-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    LANE_DATA_DIR: path.join(root, "lane"),
    USERPROFILE: path.join(root, "home"),
    APPDATA: path.join(root, "appdata"),
    LOCALAPPDATA: path.join(root, "localappdata"),
    CODEX_HOME: path.join(root, "codex"),
    ZCODE_HOME: path.join(root, "zcode")
  };
  return { root, env };
}

async function seedSkill(root, name, content = `# ${name}\n`) {
  const dir = path.join(root, "incoming", name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), content);
  return dir;
}

test("a built-in cannot be removed by changing the case of its name", async (t) => {
  const { env } = await tempEnv(t);
  await ensureBuiltins(env);
  const marker = path.join(env.LANE_DATA_DIR, "skills", "find-skills", "SKILL.md");
  await fs.writeFile(marker, "# edited by the user\n");

  await assert.rejects(() => removeFromLibrary("FIND-SKILLS", env), /内置技能不能删除/);
  assert.equal(await fs.readFile(marker, "utf8"), "# edited by the user\n", "the user's copy survives");
  assert.ok((await listLibrary(env)).some((row) => row.name === "find-skills"));
});

test("a concurrent install and remove leave no link pointing at nothing", async (t) => {
  const { root, env } = await tempEnv(t);
  const source = await seedSkill(root, "demo");
  for (let i = 0; i < 60; i += 1) await fs.writeFile(path.join(source, `f${i}.txt`), "x".repeat(64));
  await importFrom(source, env);
  const library = path.join(env.LANE_DATA_DIR, "skills", "demo");
  const link = path.join(env.CODEX_HOME, "skills", "demo");

  const [installed, removed] = await Promise.allSettled([
    installTo("demo", "codex", env),
    removeFromLibrary("demo", env)
  ]);
  assert.ok(installed.status === "fulfilled" || removed.status === "fulfilled", "one side completed");
  assert.equal(await fs.lstat(link).then(() => true, () => false), false, "no stale client link remains");
  assert.equal(await fs.lstat(library).then(() => true, () => false), false, "the remove completed");
});

test("concurrent imports of one name fail cleanly, keeping one complete copy", async (t) => {
  const { root, env } = await tempEnv(t);
  const a = await seedSkill(root, path.join("a", "dup"), "# from A\n");
  const b = await seedSkill(root, path.join("b", "dup"), "# from B\n");

  const results = await Promise.allSettled([importFrom(a, env), importFrom(b, env)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.match(rejected.reason.message, /已在库中/, "the loser gets the user-facing answer, not a raw EEXIST");
  const content = await fs.readFile(path.join(env.LANE_DATA_DIR, "skills", "dup", "SKILL.md"), "utf8");
  assert.ok(content === "# from A\n" || content === "# from B\n", "the winner's copy is complete");
});

test("a failed import leaves no folder that blocks the next try", async (t) => {
  const { root, env } = await tempEnv(t);
  const source = await seedSkill(root, "withlink");
  const outside = path.join(root, "outside");
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, "secret.txt"), "outside");
  await fs.symlink(outside, path.join(source, "linked"), "junction");
  const target = path.join(env.LANE_DATA_DIR, "skills", "withlink");

  await assert.rejects(() => importFrom(source, env), /链接|无法复制/);
  assert.equal(await fs.lstat(target).then(() => true, () => false), false, "the half-copy is cleaned up");

  // The same name is still usable once the link is gone.
  await fs.rm(path.join(source, "linked"), { recursive: true, force: true });
  assert.equal((await importFrom(source, env)).imported, true);
  assert.equal((await fs.readFile(path.join(target, "SKILL.md"), "utf8")), "# withlink\n");
});

test("a link is refused as the import source", async (t) => {
  const { root, env } = await tempEnv(t);
  const real = await seedSkill(root, "real-skill");
  const linked = path.join(root, "incoming", "linked-skill");
  await fs.symlink(real, linked, "junction");

  await assert.rejects(() => importFrom(linked, env), /链接\/快捷方式/);
  assert.equal(await fs.lstat(path.join(env.LANE_DATA_DIR, "skills", "linked-skill")).then(() => true, () => false), false);
});

test("a UNC source is refused without being opened", async (t) => {
  const { env } = await tempEnv(t);
  // No stat, no copy: the check runs on the literal path before anything can
  // make Windows authenticate to the share.
  await assert.rejects(() => importFrom("\\\\server\\share\\skill", env), /网络路径/);
  await assert.rejects(() => importFrom("//server/share/skill", env), /网络路径/);
  assert.equal(await fs.lstat(path.join(env.LANE_DATA_DIR, "skills")).then(() => true, () => false), false);
});

test("importing the data directory or an ancestor is refused", async (t) => {
  const { root, env } = await tempEnv(t);
  const data = path.join(env.LANE_DATA_DIR);
  await fs.mkdir(data, { recursive: true });
  await fs.writeFile(path.join(data, "SKILL.md"), "# lane data\n");
  await assert.rejects(() => importFrom(data, env), /数据目录/);

  // The parent of the data directory would copy the data directory with it.
  await fs.writeFile(path.join(root, "SKILL.md"), "# workspace\n");
  await assert.rejects(() => importFrom(root, env), /数据目录/);
});