import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readSettings, writeSettings, writeSetting, normalizePort } from "../src/settings.js";

async function envFor() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-settings-"));
  return { LANE_DATA_DIR: dir };
}

test("two settings patches fired at once both land", async () => {
  // The settings page fires one IPC call per switch; two changes in the same
  // tick each read the file before the other wrote it, and the later write
  // dropped the earlier patch — measured: saving the port and hideDsh at once
  // lost hideDsh.
  const env = await envFor();
  try {
    await writeSettings({ port: 4800 }, env);
    await Promise.all([
      writeSettings({ port: 4900 }, env),
      writeSetting({ hideDsh: false, egressMode: "enforce" }, env)
    ]);
    const settings = await readSettings(env);
    assert.equal(settings.port, 4900, "the port patch is kept");
    assert.equal(settings.hideDsh, false, "and so is the switch written beside it");
    assert.equal(settings.egressMode, "enforce");
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});

test("missing settings file falls back to the default port", async () => {
  const env = await envFor();
  try {
    const settings = await readSettings(env);
    assert.equal(settings.port, 3426);
    assert.equal(settings.source, "default");
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});

test("a saved port is read back; an env override wins over it", async () => {
  const env = await envFor();
  try {
    await writeSettings({ port: 4800 }, env);
    assert.equal((await readSettings(env)).port, 4800);
    assert.equal((await readSettings(env)).source, "saved");
    assert.equal((await readSettings({ ...env, LANE_PORT: 5000 })).port, 5000);
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});

test("out-of-range ports are rejected and never stored", async () => {
  const env = await envFor();
  try {
    assert.equal(normalizePort(80), 0);
    assert.equal(normalizePort(70000), 0);
    assert.equal(normalizePort("abc"), 0);
    await assert.rejects(() => writeSettings({ port: 80 }, env));
    // The rejection must not have written a file with the bad value.
    const settings = await readSettings(env);
    assert.equal(settings.port, 3426);
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});

// ---- the DSH name-hiding switch ------------------------------------------

test("hiding DSH's name is on unless it was explicitly turned off", async () => {
  const env = await envFor();
  try {
    assert.equal((await readSettings(env)).hideDsh, true, "a missing file reads as on");
    await writeSettings({ port: 4800 }, env);
    assert.equal((await readSettings(env)).hideDsh, true, "saving a port does not turn it off");
    await writeSetting({ hideDsh: false }, env);
    assert.equal((await readSettings(env)).hideDsh, false);
    assert.equal((await readSettings(env)).port, 4800, "the port survives the switch");
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});

test("the switch reads any non-false value as on", async () => {
  const env = await envFor();
  try {
    await fs.mkdir(env.LANE_DATA_DIR, { recursive: true });
    for (const stored of [{ port: 4000 }, { port: 4000, hideDsh: true }, { port: 4000, hideDsh: "no" }]) {
      await fs.writeFile(path.join(env.LANE_DATA_DIR, "settings.json"), JSON.stringify(stored));
      assert.equal((await readSettings(env)).hideDsh, true, JSON.stringify(stored));
    }
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});

// ---- request redaction switches ----------------------------------------

test("request redaction is on by default and survives a port save", async () => {
  const env = await envFor();
  try {
    const first = await readSettings(env);
    assert.equal(first.redactSecrets, true, "credentials are redacted unless turned off");
    assert.equal(first.redactRules.email, true, "email redaction is on by default");
    await writeSettings({ port: 4800 }, env);
    assert.equal((await readSettings(env)).redactSecrets, true, "saving a port does not disable redaction");
    await writeSetting({ redactSecrets: false }, env);
    const off = await readSettings(env);
    assert.equal(off.redactSecrets, false);
    assert.equal(off.port, 4800, "the port survives the privacy switch");
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});

test("a retired redactPersonal flag cannot keep overriding the visible rules", async () => {
  const env = await envFor();
  try {
    await fs.writeFile(
      path.join(env.LANE_DATA_DIR, "settings.json"),
      JSON.stringify({ redactPersonal: false, redactRules: { email: true } })
    );
    // The old master switch is ignored: the detail checkbox is now the only
    // source of truth, so a user who never sees that switch is not stuck off.
    const read = await readSettings(env);
    assert.equal(read.redactRules.email, true);
    assert.equal("redactPersonal" in read, false);
    // And the stale key leaves disk on the next write, so an older build
    // cannot resurrect the invisible override.
    await writeSetting({ redactSecrets: false }, env);
    const stored = JSON.parse(await fs.readFile(path.join(env.LANE_DATA_DIR, "settings.json"), "utf8"));
    assert.equal("redactPersonal" in stored, false);
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});

test("individual rules, allowlist and custom terms persist", async () => {
  const env = await envFor();
  try {
    await writeSetting({
      redactRules: { apiKey: false, email: false },
      redactAllowlist: [" example.com ", ""],
      redactCustom: ["Project-X"]
    }, env);
    const settings = await readSettings(env);
    assert.equal(settings.redactRules.apiKey, false);
    assert.equal(settings.redactRules.email, false);
    assert.equal(settings.redactRules.bankCard, true, "unmentioned rules keep their defaults");
    assert.deepEqual(settings.redactAllowlist, ["example.com"]);
    assert.deepEqual(settings.redactCustom, ["Project-X"]);
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});

test("a damaged settings file is kept before the next write replaces it", async () => {
  const env = await envFor();
  try {
    const file = path.join(env.LANE_DATA_DIR, "settings.json");
    const broken = "{ not json";
    await fs.writeFile(file, broken);
    await writeSetting({ hideDsh: false }, env);
    assert.equal(await fs.readFile(`${file}.corrupt`, "utf8"), broken, "the bytes survive");
    assert.equal((await readSettings(env)).hideDsh, false);
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});

test("a settings file of the wrong JSON shape is kept too", async () => {
  const env = await envFor();
  try {
    const file = path.join(env.LANE_DATA_DIR, "settings.json");
    await fs.writeFile(file, "null");
    await writeSetting({ hideDsh: false }, env);
    assert.equal(await fs.readFile(`${file}.corrupt`, "utf8"), "null");
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});

test("a null settings file falls back to defaults instead of crashing", async () => {
  const env = await envFor();
  try {
    await fs.writeFile(path.join(env.LANE_DATA_DIR, "settings.json"), "null");
    const settings = await readSettings(env);
    assert.equal(settings.port, 3426);
    assert.equal(settings.source, "default");
    await writeSetting({ hideDsh: false }, env);
    assert.equal((await readSettings(env)).hideDsh, false);
  } finally {
    await fs.rm(env.LANE_DATA_DIR, { recursive: true, force: true });
  }
});
