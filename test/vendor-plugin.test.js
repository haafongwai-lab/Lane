import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The WorkBuddy plugin is vendored so a fresh clone never needs the npm
 * registry. These tests pin that the copy is the real published source (not
 * an unexplained fork), that Lane actually loads it by path, and that the
 * original tarball is preserved as provenance.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const VENDOR = path.join(ROOT, "vendor/workbuddy-auth");
const TRAE_VENDOR = path.join(ROOT, "vendor/trae-auth");
const QODER_VENDOR = path.join(ROOT, "vendor/qoder-auth");
const AGY_CLI_VENDOR = path.join(ROOT, "vendor/agy-cli-auth");
const ORIGINALS = path.join(ROOT, "vendor/originals");
const read = (p) => fs.readFileSync(p, "utf8");
const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

const APP = read(path.join(ROOT, "src/workbuddy.js"));
const SANITIZE = read(path.join(ROOT, "src/sanitize.js"));
const TRAE = read(path.join(ROOT, "src/trae.js"));
const PKG = JSON.parse(read(path.join(ROOT, "package.json")));
const LOCK = JSON.parse(read(path.join(ROOT, "package-lock.json")));
const INTEGRITY = "sha512-LlHfWn+z0xphwEIo5sXHOt4mDCfXtDSdUczKvkBsk1NyoIpABPM3D/nfF1LRhO+BG0DaLgIcansROL9bGdC6yQ==";
const TRAE_INTEGRITY = "sha512-SHhxv78JkU8yQAGMv8qkMwljqbGAlQsKAQGFzC7jCLqyWb1Do6SZilP2VS3J0bD/49pqCliX+Kk8YwIlc1NY0Q==";
const QODER_INTEGRITY = "sha512-djUUmTqNHVRJ12+QIKtoIVpdapL67LRv7AJ+x+tvd5t5aCtEMgsHy2xiGnCkzftU77n50+hSAaw/ZHimSGosFw==";
const KIRO_INTEGRITY = "sha512-1MLthOoyLPUFLj14TUMkdvWKctRoxWAo8NhRmpq4Wz24D9vklgFnSrib3QKd0xyR3zSZnMnK8e9g0vMn52vbPg==";

/** Pull one file out of a gzip tarball without a tar dependency. */
function untarOne(gz, wanted) {
  const buf = zlib.gunzipSync(gz);
  let off = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim(), 8) || 0;
    const data = buf.subarray(off + 512, off + 512 + size);
    if (name === wanted) return data;
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}

test("the copy is traceable, and any local change is recorded", () => {
  const copy = fs.readFileSync(path.join(VENDOR, "index.mjs"));
  const tgz = fs.readFileSync(path.join(ORIGINALS, "opencode-workbuddy-auth-0.2.64.tgz"));
  assert.equal(
    "sha512-" + crypto.createHash("sha512").update(tgz).digest("base64"),
    INTEGRITY,
    "the archived tarball matches the integrity the lockfile once recorded"
  );
  const fromTarball = untarOne(tgz, "package/index.mjs");
  assert.ok(fromTarball, "package/index.mjs is in the tarball");
  assert.ok(copy.length > 100_000, "it is the full file, not a stub");

  // Byte-identity is only required while the copy is untouched. Once Lane
  // needs its own fix, the tarball stays as provenance and NOTICE.md becomes
  // the changelog: the guard flips from "unchanged" to "change recorded".
  const notice = read(path.join(VENDOR, "NOTICE.md"));
  const section = notice.slice(notice.indexOf("## Local modifications"));
  const unchanged = sha256(copy) === sha256(fromTarball);
  const saysNone = /^None\.\s*$/m.test(section);
  const bullets = section.split("\n").filter((line) => /^\s*-\s+\S/.test(line));
  if (unchanged) {
    assert.ok(saysNone, "an untouched copy must say 'None.' in NOTICE.md");
  } else {
    assert.ok(!saysNone, "a modified copy must remove the 'None.' line");
    assert.ok(bullets.length > 0, "a modified copy must list its changes as bullets in NOTICE.md");
  }
});

test("the Trae copy is traceable, and any local change is recorded", () => {
  const copy = fs.readFileSync(path.join(TRAE_VENDOR, "index.mjs"));
  const tgz = fs.readFileSync(path.join(ORIGINALS, "opencode-trae-auth-0.2.65.tgz"));
  assert.equal(
    "sha512-" + crypto.createHash("sha512").update(tgz).digest("base64"),
    TRAE_INTEGRITY,
    "the archived Trae tarball matches its npm integrity"
  );
  const fromTarball = untarOne(tgz, "package/index.mjs");
  assert.ok(fromTarball, "package/index.mjs is in the Trae tarball");
  assert.ok(copy.length > 100_000, "it is the full file, not a stub");
  // The tarball stays as provenance; NOTICE.md is the changelog. Once Lane
  // needs its own change, the guard flips from "byte-identical" to "change
  // recorded" — the same rule the WorkBuddy copy follows.
  const notice = read(path.join(TRAE_VENDOR, "NOTICE.md"));
  const section = notice.slice(notice.indexOf("## Local modifications"));
  const unchanged = sha256(copy) === sha256(fromTarball);
  const saysNone = /^None\.\s*$/m.test(section);
  const bullets = section.split("\n").filter((line) => /^\s*-\s+\S/.test(line));
  if (unchanged) {
    assert.ok(saysNone, "an untouched copy must say 'None.' in NOTICE.md");
  } else {
    assert.ok(!saysNone, "a modified copy must remove the 'None.' line");
    assert.ok(bullets.length > 0, "a modified copy must list its changes as bullets in NOTICE.md");
  }
  assert.match(notice, /0\.2\.65/);
});

test("the Trae browser callback binds state and does not grant wildcard CORS", () => {
  const source = read(path.join(TRAE_VENDOR, "index.mjs"));
  assert.match(source, /authorize\?state=\$\{state\}/);
  assert.match(source, /q\.get\("state"\) !== state/);
  assert.doesNotMatch(source, /Access-Control-Allow-Origin/);
});


test("the Qoder copy is traceable, and any local change is recorded", async () => {
  const copy = fs.readFileSync(path.join(QODER_VENDOR, "index.mjs"));
  const tgz = fs.readFileSync(path.join(ORIGINALS, "opencode-qoder-auth-0.2.94.tgz"));
  assert.equal(
    "sha512-" + crypto.createHash("sha512").update(tgz).digest("base64"),
    QODER_INTEGRITY,
    "the archived Qoder tarball matches its npm integrity"
  );
  const fromTarball = untarOne(tgz, "package/index.mjs");
  assert.ok(fromTarball, "package/index.mjs is in the Qoder tarball");
  assert.equal(sha256(copy), sha256(fromTarball), "the vendored Qoder copy is byte-identical");
  const notice = read(path.join(QODER_VENDOR, "NOTICE.md"));
  assert.match(notice, /0\.2\.94/);
  assert.match(notice, /Local modifications/);
  assert.match(notice, /None\./);
});

test("the Qoder copy exports the two factories Lane registers", async () => {
  const mod = await import(pathToFileURL(path.join(QODER_VENDOR, "index.mjs")).href);
  for (const name of ["QoderAuthPlugin", "QoderCNAuthPlugin"]) {
    assert.equal(typeof mod[name], "function", name);
  }
  // QwenWork's factories are in the bundle but Lane must not register them.
  const qoder = read(path.join(ROOT, "src/qoder.js"));
  assert.doesNotMatch(qoder, /QwenWorkAuthPlugin|QwenWorkEnterpriseAuthPlugin/);
});

test("the agy-cli copy is traceable to its upstream commit and records its one local patch", () => {
  const vendor = AGY_CLI_VENDOR;
  const notice = read(path.join(vendor, "NOTICE.md"));
  // Not on npm (404 in both registries), so the provenance is the commit and
  // the per-file SHA-256s, the same rule the CodeArts copy follows.
  assert.match(notice, /0\.1\.237/);
  assert.match(notice, /f3bd894ec9f47701467daba00d5135052b03c1b9/);
  assert.match(notice, /not published on npm/);
  assert.match(notice, /Local modifications/);
  // The one local change: honor Lane's prebuilt nc.exe instead of requiring a
  // Bun host. The notice records it as a bullet, not "None."
  assert.doesNotMatch(notice, /^None\.\s*$/m);
  assert.match(notice, /`index\.mjs`.*AGY_BRIDGE_NC_EXE/);
  for (const name of ["index.mjs", "package.json", "opencode.mjs", "LICENSE", "history-gc.mjs"]) {
    const sha = sha256(fs.readFileSync(path.join(vendor, name)));
    assert.ok(notice.includes(sha), `${name}'s SHA-256 is recorded in NOTICE.md`);
  }
  assert.ok(fs.existsSync(path.join(vendor, "NOTICE.upstream.md")), "the upstream notice is kept");
  const pkg = JSON.parse(read(path.join(vendor, "package.json")));
  assert.equal(pkg.version, "0.1.237");
  assert.equal(pkg.license, "MIT");
  assert.match(read(path.join(ROOT, "THIRD_PARTY_NOTICES.md")), /opencode-agy-cli-auth/);
});

test("Lane ships the nc.exe shim that the agy-cli plugin uses on Windows", () => {
  const shim = path.join(ROOT, "vendor/lane-nc");
  assert.ok(fs.statSync(path.join(shim, "nc.exe")).size > 0, "nc.exe is present");
  const notice = read(path.join(shim, "NOTICE.md"));
  assert.match(notice, /nc\.exe/);
  assert.match(notice, /csc\.exe/);
  assert.ok(notice.includes(sha256(fs.readFileSync(path.join(shim, "nc.exe")))), "nc.exe's SHA-256 is recorded");
  assert.match(read(path.join(ROOT, "src/agy-cli.js")), /AGY_BRIDGE_NC_EXE/);
  // The vendored plugin must actually read the override.
  assert.match(read(path.join(AGY_CLI_VENDOR, "index.mjs")), /process\.env\.AGY_BRIDGE_NC_EXE/);
});

test("the agy-cli copy exports the plugin Lane registers, and Lane loads it by path", async () => {
  const mod = await import(pathToFileURL(path.join(AGY_CLI_VENDOR, "index.mjs")).href);
  assert.equal(typeof mod.AntigravityBridgePlugin, "function");
  const source = read(path.join(ROOT, "src/agy-cli.js"));
  assert.match(source, /pluginEntryUrl\("agy-cli-auth", this\.env\)/);
  assert.match(source, /AntigravityBridgePlugin/);
  assert.doesNotMatch(source, /@magpie-community\/opencode-agy-cli-auth/);
  // The plugin answers Anthropic Messages, so Lane reuses the Kiro seam.
  assert.match(read(path.join(ROOT, "src/agy-cli.js")), /chatToMessages/);
});

test("the CodeArts copy is traceable to its upstream commit", () => {
  // This package is not on npm, so there is no tarball to archive and no
  // integrity to pin: NOTICE.md carries the upstream commit and a per-file
  // SHA-256 instead, and this holds the two together.
  const vendor = path.join(ROOT, "vendor/codearts-auth");
  const notice = read(path.join(vendor, "NOTICE.md"));
  assert.match(notice, /0\.3\.35/);
  assert.match(notice, /c5cc1f07b0be65434d049de601428c7d235bdff6/);
  assert.match(notice, /not published on npm/);
  assert.match(notice, /Local modifications/);
  assert.match(notice, /None\./);
  for (const name of ["index.mjs", "client-profile.mjs", "opencode.mjs", "opencode2.mjs", "README.md", "LICENSE"]) {
    const sha = sha256(fs.readFileSync(path.join(vendor, name)));
    assert.ok(notice.includes(sha), `${name}'s SHA-256 is recorded in NOTICE.md`);
  }
  const pkg = JSON.parse(read(path.join(vendor, "package.json")));
  assert.equal(pkg.version, "0.3.35");
  assert.equal(pkg.license, "MIT");
  // The CodeArts package carries its own authors' MIT text, not the
  // magpie-community notice the other three copies ship.
  const license = read(path.join(vendor, "LICENSE"));
  assert.match(license, /MIT License/);
  assert.match(license, /Copyright \(c\) 2026 yuweihao17/);
  assert.match(license, /Permission is hereby granted/);
  assert.match(notice, /yuweihao17/);
  // The consolidated notice names it, and the app ships vendor/**.
  assert.match(read(path.join(ROOT, "THIRD_PARTY_NOTICES.md")), /opencode-codearts-auth/);
});

test("the CodeArts copy exports the factory Lane registers, and only that one", async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, "vendor/codearts-auth/index.mjs")).href);
  for (const name of ["CodeArtsAuthPlugin", "OfficeAceAuthPlugin"]) {
    assert.equal(typeof mod[name], "function", name);
  }
  // OfficeAce is the bundle's second provider. Lane's router, sites and store
  // know nothing about it, so registering it would create accounts nothing
  // could route.
  const source = read(path.join(ROOT, "src/codearts.js"));
  assert.doesNotMatch(source, /OfficeAceAuthPlugin/);
  assert.match(source, /CodeArtsAuthPlugin/);
});

test("Lane loads the CodeArts copy by path, not from node_modules", () => {
  const source = read(path.join(ROOT, "src/codearts.js"));
  assert.match(source, /pluginEntryUrl\("codearts-auth", this\.env\)/);
  assert.doesNotMatch(source, /node_modules/);
  assert.doesNotMatch(source, /@magpie-community\/opencode-codearts-auth/);
});

test("the Kiro copy is traceable, and it carries no Lane patch", () => {
  const vendor = path.join(ROOT, "vendor/kiro-auth");
  const tgz = fs.readFileSync(path.join(ORIGINALS, "opencode-kiro-auth-0.1.55.tgz"));
  assert.equal(
    "sha512-" + crypto.createHash("sha512").update(tgz).digest("base64"),
    KIRO_INTEGRITY,
    "the archived Kiro tarball matches its npm integrity"
  );
  // No local patch: every shipped file is the published one, byte for byte.
  for (const name of ["index.mjs", "opencode.mjs", "opencode2.mjs", "README.md", "package.json"]) {
    const fromTarball = untarOne(tgz, `package/${name}`);
    assert.ok(fromTarball, `package/${name} is in the Kiro tarball`);
    assert.equal(
      sha256(fs.readFileSync(path.join(vendor, name))),
      sha256(fromTarball),
      `${name} is byte-identical to the published file`
    );
  }
  const pkg = JSON.parse(read(path.join(vendor, "package.json")));
  assert.equal(pkg.version, "0.1.55");
  assert.equal(pkg.license, "MIT");
  // The tarball carries no LICENSE of its own; NOTICE.md records that.
  assert.equal(fs.existsSync(path.join(vendor, "LICENSE")), false);
  const notice = read(path.join(vendor, "NOTICE.md"));
  assert.match(notice, /0\.1\.55/);
  assert.match(notice, /a8fba54d9757dd58ed0234e7071d8c31b9e38417/, "the npm shasum is recorded");
  assert.match(read(path.join(ROOT, "THIRD_PARTY_NOTICES.md")), /opencode-kiro-auth/);
});

test("the Kiro copy exports the factory Lane registers, and Lane loads it by path", () => {
  const source = read(path.join(ROOT, "src/kiro.js"));
  assert.match(source, /pluginEntryUrl\("kiro-auth", this\.env\)/);
  assert.match(source, /KiroAuthPlugin/);
  assert.doesNotMatch(source, /@magpie-community\/opencode-kiro-auth/);
  // The plugin answers Anthropic Messages only; the conversion lives in Lane.
  assert.match(read(path.join(ROOT, "src/translate/kiro.js")), /chatToMessages/);
});

test("Lane loads the Qoder copy by path, not from node_modules", () => {
  const qoder = read(path.join(ROOT, "src/qoder.js"));
  assert.match(qoder, /pluginEntryUrl\("qoder-auth", this\.env\)/);
  assert.doesNotMatch(qoder, /node_modules/);
});

test("the vendored module still exposes what Lane consumes", async () => {
  const mod = await import(pathToFileURL(path.join(VENDOR, "index.mjs")).href);
  for (const name of ["WorkBuddyAuthPlugin", "WorkBuddyAIAuthPlugin", "_internal"]) {
    assert.equal(typeof mod[name], name === "_internal" ? "object" : "function", name);
  }
  for (const fn of ["withSystem", "fitted", "normalizeToolChoice", "renamed"]) {
    assert.equal(typeof mod._internal[fn], "function", fn);
  }
});

test("the WorkBuddy copy carries modelTiers badges onto live models", async () => {
  const mod = await import(pathToFileURL(path.join(VENDOR, "index.mjs")).href);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/v3\/config$/);
    return new Response(JSON.stringify({ data: {
      agents: [{ name: "cli", models: ["pro", "priority", "plain"] }],
      models: [{ id: "pro" }, { id: "priority" }, { id: "plain" }],
      modelTiers: [
        {
          enabled: true, priority: 200, accessMode: "paywall", modelIds: ["pro"],
          badge: { label: "Pro Only", labelEn: "Pro Only" },
          hover: { textZh: "模型仅面向 Pro 用户开放。", textEn: "Pro only" }
        },
        {
          enabled: true, priority: 20, modelIds: ["priority"],
          badge: { label: "订阅优先" },
          hover: { textZh: "资源紧张，订阅会员享受优先调度。" }
        }
      ]
    } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const site = mod._internal.SITES.workbuddy;
    const list = await mod._internal.liveModels(site, { access: "x", uid: "u1" });
    assert.deepEqual(list.map((item) => item.tier?.label), ["Pro Only", "订阅优先", undefined]);
    assert.equal(list[0].tier.accessMode, "paywall");
    assert.equal(list[0].tier.tipZh, "模型仅面向 Pro 用户开放。");
    // modelOf is what provider.models() hands to Lane; without this the
    // badge would stop at liveModels and never reach the catalogue.
    const handed = mod._internal.modelOf(site, { id: site.id }, list[0]);
    assert.deepEqual(handed.tier, list[0].tier);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Lane loads the copy by path, with no npm package lookup", () => {
  assert.match(APP, /pluginEntryUrl\("workbuddy-auth", env\)/);
  assert.match(SANITIZE, /pluginEntryUrl\("workbuddy-auth", env\)/);
  for (const [name, source] of [["workbuddy.js", APP], ["sanitize.js", SANITIZE]]) {
    assert.doesNotMatch(source, /require\.resolve\(PACKAGE\)/, name);
    assert.doesNotMatch(source, /createRequire/, name);
    assert.doesNotMatch(source, /@magpie-community\/opencode-workbuddy-auth/, name);
  }
  assert.match(TRAE, /pluginEntryUrl\("trae-auth", this\.env\)/);
  assert.doesNotMatch(TRAE, /@magpie-community\/opencode-trae-auth/);
});

test("the package no longer depends on the registry copy", () => {
  assert.equal(PKG.dependencies?.["@magpie-community/opencode-workbuddy-auth"], undefined);
  assert.equal(LOCK.packages[""].dependencies?.["@magpie-community/opencode-workbuddy-auth"], undefined);
  assert.equal(LOCK.packages["node_modules/@magpie-community/opencode-workbuddy-auth"], undefined);
  const files = PKG.build.files;
  assert.ok(files.includes("vendor/**/*"), "the copy ships in the asar");
  assert.ok(files.includes("!vendor/originals/**"), "the archive is not shipped in the app");
  assert.ok(files.includes("LICENSE"), "the project license ships with the app");
  assert.ok(files.includes("THIRD_PARTY_NOTICES.md"), "the consolidated notice ships with the app");
  assert.ok(files.includes("DISCLAIMER.md"), "the release disclaimer ships with the app");
  assert.ok(!files.some((entry) => entry.includes("node_modules/@magpie-community")), "no node_modules path left");
});

test("MIT notice and provenance travel with the copy", () => {
  const license = read(path.join(VENDOR, "LICENSE"));
  assert.match(license, /MIT License/);
  assert.match(license, /Copyright \(c\) 2026 magpie-community contributors/);
  assert.match(license, /Permission is hereby granted/);
  assert.match(read(path.join(VENDOR, "NOTICE.md")), /Local modifications/);
  assert.ok(read(path.join(ORIGINALS, "README.md")).includes(INTEGRITY.slice(0, 24)));
  assert.match(read(path.join(TRAE_VENDOR, "LICENSE")), /MIT License/);
  assert.match(read(path.join(TRAE_VENDOR, "NOTICE.md")), /Local modifications/);
  assert.ok(read(path.join(ORIGINALS, "README.md")).includes(TRAE_INTEGRITY.slice(0, 24)));
  // CodeArts has no npm integrity to archive; its NOTICE carries the commit.
  assert.match(read(path.join(ROOT, "vendor/codearts-auth/LICENSE")), /MIT License/);
  assert.match(read(path.join(ROOT, "vendor/codearts-auth/NOTICE.md")), /Local modifications/);
  assert.match(read(path.join(ROOT, "THIRD_PARTY_NOTICES.md")), /vendored/);
  assert.match(read(path.join(ROOT, "README.md")), /vendored copy/);
  assert.match(read(path.join(ROOT, "LICENSE")), /MIT License/);
});
