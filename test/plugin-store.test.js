import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PLUGIN_KEYS,
  autoUpdate,
  listPlugins,
  pluginEntryUrl,
  pluginInfo,
  pluginRoot,
  rollbackPlugin,
  untar,
  writeStaged
} from "../src/plugin-store.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");

async function tempEnv(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lane-plugins-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { LANE_DATA_DIR: root };
}

/** An external install as the updater leaves it: package.json plus entry. */
async function seedCopy(dir, version) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "x", version }));
  await fs.writeFile(path.join(dir, "index.mjs"), `// ${version}\n`);
}

test("the built-in copies are listed with their real versions and licenses", async (t) => {
  const env = await tempEnv(t);
  const rows = await listPlugins(env);
  assert.deepEqual(rows.map((row) => row.key), PLUGIN_KEYS);
  for (const row of rows) {
    assert.equal(row.installed, false, `${row.key} starts on the built-in copy`);
    assert.match(row.version, /^\d+\.\d+\.\d+/);
    assert.equal(row.license, "MIT");
    assert.match(row.sha, /^[a-f0-9]{64}$/);
  }
});

test("a provider loads the built-in copy until an external install exists", async (t) => {
  const env = await tempEnv(t);
  const url = await pluginEntryUrl("trae-auth", env);
  assert.match(url.href, /vendor\/trae-auth\/index\.mjs$/);

  const target = path.join(pluginRoot(env), "trae-auth");
  await fs.cp(path.join(ROOT, "vendor/trae-auth"), target, { recursive: true });
  const installed = await pluginInfo("trae-auth", env);
  assert.equal(installed.installed, true);
  assert.equal(installed.path, target);
  const externalUrl = await pluginEntryUrl("trae-auth", env);
  assert.equal(externalUrl.href, new URL(`file:///${target.replaceAll("\\", "/")}/index.mjs`).href);
});

test("a newer external copy is the one a provider loads", async (t) => {
  const env = await tempEnv(t);
  const target = path.join(pluginRoot(env), "trae-auth");
  await seedCopy(target, "0.9.9");
  const url = await pluginEntryUrl("trae-auth", env);
  assert.equal(url.href, new URL(`file:///${target.replaceAll("\\", "/")}/index.mjs`).href);
});

test("an external copy older than the built-in one cannot shadow it", async (t) => {
  const env = await tempEnv(t);
  const target = path.join(pluginRoot(env), "trae-auth");
  await seedCopy(target, "0.2.27");

  const url = await pluginEntryUrl("trae-auth", env);
  assert.match(url.href, /vendor\/trae-auth\/index\.mjs$/, "the newer vendored copy runs");

  const info = await pluginInfo("trae-auth", env);
  assert.equal(info.installed, false, "the stale directory is not the loaded copy");
  assert.equal(info.version, "0.2.64", "the built-in version is reported");
  assert.deepEqual(info.shadowed, { version: "0.2.27", path: target },
    "the ignored copy is named, not silently forgotten");
  assert.equal(info.canRollback, true, "the page can still remove it");
});

test("the archived npm tarball still yields the vendored file's provenance", async () => {
  const tgz = await fs.readFile(path.join(ROOT, "vendor/originals/opencode-trae-auth-0.2.64.tgz"));
  const files = untar(tgz);
  const index = files.get("package/index.mjs");
  assert.ok(index, "package/index.mjs is in the tarball");
  assert.ok(index.length > 100_000, "the archive holds the full upstream file");
  const copy = await fs.readFile(path.join(ROOT, "vendor/trae-auth/index.mjs"));
  // The archive is the provenance, not a byte-for-byte replica: a local fix is
  // allowed once NOTICE.md records it, the same rule the WorkBuddy copy
  // follows.
  if (copy.toString("utf8") !== index.toString("utf8")) {
    const notice = await fs.readFile(path.join(ROOT, "vendor/trae-auth/NOTICE.md"), "utf8");
    assert.match(notice, /## Local modifications[\s\S]*- \S/, "a modified copy must record its changes");
  }
});

test("automatic update is off unless explicitly enabled", async (t) => {
  const env = await tempEnv(t);
  const result = await autoUpdate(env);
  assert.equal(result.skipped, true);
  assert.deepEqual(result.results, []);
});

test("an unknown plugin key is refused", async (t) => {
  const env = await tempEnv(t);
  await assert.rejects(() => pluginInfo("not-a-plugin", env), /unknown plugin/);
  await assert.rejects(() => pluginEntryUrl("not-a-plugin", env), /unknown plugin/);
});

test("staging parses the new entry but never executes it", async (t) => {
  const env = await tempEnv(t);
  globalThis.__laneStageProbe = false;
  try {
    const dir = await writeStaged("trae-auth", env, new Map([
      ["package/index.mjs", Buffer.from("globalThis.__laneStageProbe = true;\nexport default 1;\n")]
    ]));
    assert.equal(globalThis.__laneStageProbe, false,
      "top-level code of the staged module must not run before the diff is approved");
    const staged = await fs.readFile(path.join(dir, "index.mjs"), "utf8");
    assert.match(staged, /__laneStageProbe/);
  } finally {
    delete globalThis.__laneStageProbe;
  }
});

test("staging refuses an entry that cannot even parse", async (t) => {
  const env = await tempEnv(t);
  await assert.rejects(
    () => writeStaged("trae-auth", env, new Map([
      ["package/index.mjs", Buffer.from("this is not javascript {{{")]
    ])),
    /语法/
  );
});

test("rollback with a traversal key refuses before deleting anything", async (t) => {
  const env = await tempEnv(t);
  const victim = path.join(path.dirname(pluginRoot(env)), "victim");
  await fs.mkdir(victim, { recursive: true });
  await fs.writeFile(path.join(victim, "keep.txt"), "still here", "utf8");
  await assert.rejects(() => rollbackPlugin("../victim", env), /unknown plugin/);
  assert.equal(await fs.readFile(path.join(victim, "keep.txt"), "utf8"), "still here");
});

test("two stagings at once cannot leave a mixed copy", async (t) => {
  // Staging used to empty the live directory and then write into it. Two
  // overlapping runs — the auto-updater's tick and a user pressing 更新 — left
  // index.mjs from one release beside package.json from another (measured: 17
  // of 40 pairs), and applyUpdate() installed exactly that mixture: the version
  // the page reported was not the code that ran.
  const env = await tempEnv(t);
  const filesOf = (tag) => new Map([
    ["package/index.mjs", Buffer.from(`export const tag = "${tag}";\n`)],
    ["package/package.json", Buffer.from(JSON.stringify({ version: tag }))]
  ]);
  await Promise.allSettled([
    writeStaged("trae-auth", env, filesOf("0.0.1")),
    writeStaged("trae-auth", env, filesOf("0.0.2"))
  ]);
  const dir = path.join(pluginRoot(env), ".staging", "trae-auth");
  const source = await fs.readFile(path.join(dir, "index.mjs"), "utf8");
  const pkg = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8"));
  assert.match(source, new RegExp(`tag = "${pkg.version.replaceAll(".", "\\.")}"`),
    "the entry and the manifest come from the same release");
});

test("a staging run that fails leaves the previous copy in place", async (t) => {
  const env = await tempEnv(t);
  await writeStaged("trae-auth", env, new Map([
    ["package/index.mjs", Buffer.from("export default 1;\n")]
  ]));
  await assert.rejects(
    () => writeStaged("trae-auth", env, new Map([["package/index.mjs", Buffer.from("not javascript {{{")]])),
    /语法/
  );
  const staged = await fs.readFile(path.join(pluginRoot(env), ".staging", "trae-auth", "index.mjs"), "utf8");
  assert.equal(staged, "export default 1;\n", "the good copy was not emptied by the failed run");
});
