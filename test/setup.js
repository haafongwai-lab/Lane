import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Test isolation for anything that touches the data directory.
 *
 * `redactionSalt()` creates a per-install salt file next to the control token
 * on first use, because a placeholder id has to be stable across restarts and
 * processes. A test that merely builds a `SecretVault` would otherwise create
 * that file in the developer's real `%LOCALAPPDATA%\lane`, which is a side
 * effect a test run must never have: it mints an install credential from a
 * test, and a later real run would silently inherit it.
 *
 * Import this module FIRST in any test file that constructs a vault (or
 * anything else that resolves `dataDir()`), so the redirect is in place before
 * the module under test reads the environment.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-test-data-"));
process.env.LANE_DATA_DIR = dir;

process.on("exit", () => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
});

export const testDataDir = dir;
