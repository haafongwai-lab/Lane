import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { deploy } from "../src/mcp-deploy.js";

/**
 * Two Lane processes must not interleave their client rewrites. The in-process
 * promise chain covers one window; a CLI deploy and a desktop deploy are two
 * processes and need the same lock the mcp.json mutations already use.
 */

test("a deploy waits for another process holding the MCP lock", async (t) => {
  if (process.platform !== "win32") return t.skip("Lane ships for Windows");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lane-mcp-lock-"));
  const env = { LANE_DATA_DIR: dir };
  const ready = path.join(dir, "held");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const accounts = pathToFileURL(path.join(process.cwd(), "src", "accounts.js")).href;
  const script = `
    import fs from "node:fs";
    import { crossProcessLock } from ${JSON.stringify(accounts)};
    const dir = process.env.LANE_DATA_DIR;
    await crossProcessLock(dir + "/mcp.json", async () => {
      fs.writeFileSync(dir + "/held", "");
      await new Promise((resolve) => setTimeout(resolve, 700));
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, LANE_DATA_DIR: dir },
    windowsHide: true,
    stdio: "ignore"
  });
  t.after(() => child.kill());

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !(await fs.access(ready).then(() => true, () => false))) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(await fs.access(ready).then(() => true, () => false), "the child took the lock");

  const started = Date.now();
  await deploy([], env);
  assert.ok(Date.now() - started >= 500, "the deploy waited for the other process to release");
});