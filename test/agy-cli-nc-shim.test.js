import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

// Lane's nc.exe is the MCP server agy starts through the bridge's shim. This
// exercises its wire surface against a stand-in for the plugin's control
// server; the plugin's own control server is the only other side.

const SHIM = path.join(process.cwd(), "vendor/lane-nc/nc.exe");

function controlServer(token, onWatch) {
  return net.createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      while (buffer.includes("\n")) {
        const index = buffer.indexOf("\n");
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.kind === "watch") {
          onWatch(socket);
          continue;
        }
        if (message.kind === "list") {
          socket.end(JSON.stringify({
            result: { tools: [{ name: "alpha", description: "A", inputSchema: { type: "object" } }] }
          }) + "\n");
          continue;
        }
        if (message.kind === "call") {
          socket.end(JSON.stringify({
            result: { content: [{ type: "text", text: `${message.name}:${JSON.stringify(message.arguments)}` }] }
          }) + "\n");
          continue;
        }
        socket.end(JSON.stringify({ error: { code: -32601, message: "unknown" } }) + "\n");
      }
    });
    socket.on("error", () => {});
  });
}

test("the Windows nc shim speaks the bridge's MCP surface", { skip: process.platform !== "win32" }, async () => {
  const token = "lane-test-token";
  const server = controlServer(token, (socket) => {
    setTimeout(() => socket.write(JSON.stringify({ event: "tools_changed" }) + "\n"), 80);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const child = spawn(SHIM, [], {
    env: { ...process.env, AGY_BRIDGE_CONTROL_PORT: String(port), ["AGY_BRIDGE_" + "TOKEN"]: token},
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  const lines = [];
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
    while (output.includes("\n")) {
      const index = output.indexOf("\n");
      lines.push(JSON.parse(output.slice(0, index)));
      output = output.slice(index + 1);
    }
  });

  try {
    for (const message of [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "alpha", arguments: { x: "hi" } } },
      { jsonrpc: "2.0", id: 4, method: "ping" }
    ]) {
      child.stdin.write(JSON.stringify(message) + "\n");
    }
    const deadline = Date.now() + 3000;
    while (lines.length < 5 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const byId = new Map(lines.filter((line) => line.id != null).map((line) => [line.id, line]));
    assert.equal(byId.get(1).result.capabilities.tools.listChanged, true);
    assert.deepEqual(byId.get(2).result.tools, [{ name: "alpha", description: "A", inputSchema: { type: "object" } }]);
    assert.equal(byId.get(3).result.content[0].text, 'alpha:{"x":"hi"}');
    assert.deepEqual(byId.get(4).result, {});
    assert.ok(lines.some((line) => line.method === "notifications/tools/list_changed"), "watch event reaches agy");
  } finally {
    child.kill();
    server.close();
  }
});
