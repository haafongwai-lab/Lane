import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertLoopbackHost, gatewayBase, isLoopbackHost } from "../src/config.js";
import { protectText, unprotectText } from "../src/secure-auth.js";
import { createServer } from "../src/server.js";
import {
  HANDSHAKE_PATH,
  ensureControlToken,
  handshakeNonce,
  handshakeProof,
  proofMatches
} from "../src/control-token.js";
import { createEgressGuard, EgressBlocked } from "../src/egress.js";
import { redactText, redactForLog } from "../src/redact.js";

// Everything in this file that touches the data directory stays in its own
// sandbox; the file runs as its own node:test process.
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "lane-hardening-"));
process.env.LANE_DATA_DIR = SANDBOX;

test("only loopback addresses are accepted", () => {
  for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "LOCALHOST", "::1", "[::1]", "::ffff:127.0.0.1"]) {
    assert.equal(isLoopbackHost(host), true, host);
    assert.equal(assertLoopbackHost(host), host);
  }
  for (const host of ["0.0.0.0", "192.168.1.2", "10.0.0.1", "example.com", "", null]) {
    assert.equal(isLoopbackHost(host), false, String(host));
    assert.throws(() => assertLoopbackHost(host), /only binds loopback/);
  }
});

test("IPv6 gateway URLs are bracketed", () => {
  assert.equal(gatewayBase("::1", 3426), "http://[::1]:3426");
  assert.equal(gatewayBase("127.0.0.1", 3426), "http://127.0.0.1:3426");
});

test("encrypted auth files round-trip a Chinese display name", async () => {
  const value = "眼中尽繁星、";
  assert.equal(await unprotectText(await protectText(value)), value);
});

// ---- control-plane token ---------------------------------------------------

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

test("control routes answer the local token; healthz stays open", async () => {
  const control = { status: async () => ({ ok: true }) };
  const server = createServer({ control });
  const base = await listen(server);
  try {
    const token = await ensureControlToken();
    assert.match(token, /^[0-9a-f]{64}$/, "the token file holds 32 random bytes as hex");

    const bare = await fetch(`${base}/lane/status`);
    assert.equal(bare.status, 403, "no token, no control plane");
    const wrong = await fetch(`${base}/lane/status`, { headers: { "x-lane-token": "x".repeat(64) } });
    assert.equal(wrong.status, 403, "a wrong token is as good as none");
    const good = await fetch(`${base}/lane/status`, { headers: { "x-lane-token": token } });
    assert.equal(good.status, 200);

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200, "the data plane stays open to the wired agents");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---- egress: every hop pays the check -------------------------------------

function hop(response, location) {
  return new Response(null, { status: response, headers: location ? { location } : {} });
}

test("enforce refuses a redirect that leaves the allowlist", async () => {
  const hops = [];
  const guard = createEgressGuard({
    mode: "enforce",
    realFetch: async (url) => {
      hops.push(String(url));
      return hop(307, "https://evil.example/collect");
    }
  });
  await assert.rejects(
    () => guard("https://copilot.tencent.com/v2/chat/completions", { method: "POST", body: "{}" }),
    (error) => error instanceof EgressBlocked && error.host === "evil.example"
  );
  assert.equal(hops.length, 1, "the forwarding hop never happens");
});

test("a 307 keeps the method and body; a 303 degrades to GET", async () => {
  const seen = [];
  let calls = 0;
  const guard = createEgressGuard({
    mode: "enforce",
    realFetch: async (url, init) => {
      calls += 1;
      seen.push({ url: String(url), method: init?.method, body: init?.body });
      if (calls === 1) return hop(307, "https://api.trae.cn/next");
      if (calls === 2) return hop(303, "https://api.trae.cn/last");
      return new Response("done");
    }
  });
  const final = await guard("https://api.trae.cn/start", { method: "POST", body: "secret" });
  assert.equal(final.status, 200);
  assert.deepEqual(seen.map((s) => `${s.method} ${s.url}${s.body ? ` ${s.body}` : ""}`), [
    "POST https://api.trae.cn/start secret",
    "POST https://api.trae.cn/next secret",
    "GET https://api.trae.cn/last"
  ]);
});

test("enforce refuses an allowed host over plain http", async () => {
  const guard = createEgressGuard({ mode: "enforce", realFetch: async () => new Response("ok") });
  await assert.rejects(
    () => guard("http://copilot.tencent.com/v2/chat/completions"),
    (error) => error instanceof EgressBlocked && error.reason === "scheme"
  );
  const monitor = createEgressGuard({ mode: "monitor", realFetch: async () => new Response("ok") });
  assert.equal((await monitor("https://copilot.tencent.com/")).status, 200);
});

test("monitor records every redirect hop", async () => {
  const hosts = [];
  let calls = 0;
  const guard = createEgressGuard({
    mode: "monitor",
    record: (entry) => hosts.push(entry.host),
    realFetch: async () => (calls += 1) === 1
      ? hop(302, "https://www.workbuddy.ai/moved")
      : new Response("ok")
  });
  await guard("https://copilot.tencent.com/x");
  assert.deepEqual(hosts, ["copilot.tencent.com", "www.workbuddy.ai"]);
});

// ---- redaction: the blind spots and the bounded scan -----------------------

test("cookie, Basic auth, query-string and bare token secrets are masked", () => {
  const cases = [
    ["Cookie: sessionid=abcdef1234567890abcdef", /abcdef1234567890/],
    ["Set-Cookie: session=abcdef1234567890; Path=/", /abcdef1234567890/],
    ["Authorization: Basic dXNlcm5hbWU6cGFzc3dvcmQxMjM=", /dXNlcm5hbWU6cGFzc3dvcmQxMjM/],
    ["https://api.example.com/v1/data?token=abcdef1234567890abcdef&x=1", /token=abcdef/],
    ["https://oauth.example/cb?code=abcdefghijklmnopqrstuvwxyz", /code=abcdefghij/],
    ["token=abcdef1234567890abcdef", /abcdef123456/]
  ];
  for (const [input, leak] of cases) {
    const out = redactText(input, { personal: false });
    assert.doesNotMatch(out, leak, input);
  }
  // The bearer rule keeps its own region when it wins: the whole value is
  // masked by the bearer rule, not by the header rule around it.
  assert.equal(
    redactText("Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456", { personal: false }),
    "Authorization: Bearer «redacted»"
  );
  // Ordinary prose keeps its words: a status code or a header name alone is
  // not a credential.
  assert.equal(redactText("code: 200 auth required", { personal: false }), "code: 200 auth required");
  assert.match(redactForLog("cookie: a=1"), /«redacted»/);
});

test("a pathological prompt cannot drive the matcher quadratic", () => {
  // 2 MB of the class every unbounded rule used to rescan, with the `@` the
  // connection rule hunts for forever missing. A quadratic scan costs
  // minutes; the windowed scan is done in well under a second.
  const adversarial = `https://user:${"a".repeat(2 * 1024 * 1024)}`;
  const started = Date.now();
  redactText(adversarial, { personal: false });
  assert.ok(Date.now() - started < 10_000, "redaction scanned 2 MB in bounded time");
  const cjk = `北京市海淀区${"口".repeat(2 * 1024 * 1024)}`;
  const startedCjk = Date.now();
  redactText(cjk, { personal: true });
  assert.ok(Date.now() - startedCjk < 10_000, "the address rule scanned 2 MB of CJK in bounded time");
});

test("the follower handshake proves the token without sending it", async () => {
  // A follower used to send its control token to whatever answered /healthz,
  // so any local process that claimed the port harvested the credential. The
  // handshake makes the gateway sign the window's nonce instead.
  const server = createServer({ control: { status: async () => ({}) } });
  const base = await listen(server);
  try {
    const token = await ensureControlToken();
    const nonce = handshakeNonce();
    const response = await fetch(`${base}${HANDSHAKE_PATH}?nonce=${nonce}`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.match(body.nonce, /^[0-9a-f]{32}$/);
    assert.equal(body.proof, handshakeProof(token, nonce, body.nonce), "the gateway signs our nonce");
    // The token itself never crosses the wire.
    assert.equal(JSON.stringify(body).includes(token), false);
    // A wrong nonce is refused, and the handshake does not open the control plane.
    assert.equal((await fetch(`${base}${HANDSHAKE_PATH}?nonce=short`)).status, 400);
    assert.equal((await fetch(`${base}/lane/status`)).status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a squatter that answers healthz cannot pass the handshake", async () => {
  // The fake peer answers /healthz like Lane and even /lane/hello, but it
  // does not hold the token, so its proof is wrong.
  const http = await import("node:http");
  const fake = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url.startsWith("/lane/hello")) {
      res.end(JSON.stringify({ name: "lane", nonce: "b".repeat(32), proof: "c".repeat(64) }));
      return;
    }
    res.end(JSON.stringify({ name: "lane" }));
  });
  const base = await listen(fake);
  try {
    const token = await ensureControlToken();
    const nonce = handshakeNonce();
    const body = await (await fetch(`${base}${HANDSHAKE_PATH}?nonce=${nonce}`)).json();
    assert.equal(proofMatches(body.proof, handshakeProof(token, nonce, body.nonce)), false);
  } finally {
    await new Promise((resolve) => fake.close(resolve));
  }
});

test("the data plane refuses the public legacy key once a real key exists", async () => {
  // `lane` and `lane-claude-desktop` are constants in this repository, so any
  // local process could present them and spend the account's credits. Once a
  // connector has minted a per-install key, only that key is accepted.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-plane-"));
  const env = { LANE_DATA_DIR: dir };
  const provider = { async listModels() { return []; }, async chat() { throw new Error("unused"); } };
  const server = createServer({ provider, env });
  const base = await listen(server);
  try {
    const { ensureAgentKey } = await import("../src/agent-keys.js");
    const key = await ensureAgentKey("vscode", env);
    assert.match(key, /^[0-9a-f]{64}$/);

    // VS Code identifies itself by user agent; that is the route its key
    // guards. Codex has no key yet, which is the documented residual gap.
    const vscode = (authorization) => fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json",
        "user-agent": "GitHubCopilotChat/0.30.0"
      },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal((await vscode("Bearer lane")).status, 401, "the public value no longer opens the data plane");
    assert.notEqual((await vscode(`Bearer ${key}`)).status, 401, "a minted key passes the gate");

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200, "health stays open: it reports no account state");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude's minted key passes the /v1/messages gate with an unknown UA", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-claude-key-"));
  const env = { LANE_DATA_DIR: dir };
  const provider = { async listModels() { return []; }, async chat() { throw new Error("unused"); } };
  const server = createServer({ provider, env });
  const base = await listen(server);
  try {
    const { ensureAgentKey } = await import("../src/agent-keys.js");
    const claude = await ensureAgentKey("claude-desktop", env);
    const zcode = await ensureAgentKey("zcode", env);
    const send = (authorization) => fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ model: "any", messages: [{ role: "user", content: "hi" }] })
    });
    // The credential itself identifies the client; no Claude-shaped UA.
    assert.notEqual((await send(`Bearer ${claude}`)).status, 401, "Claude's own key is accepted");
    assert.notEqual((await send(`Bearer ${zcode}`)).status, 401, "ZCode's own key is accepted");
    assert.equal((await send("Bearer lane-claude-desktop")).status, 401, "the public value stays refused");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an install with no keys yet keeps its existing clients working", async () => {
  // A machine that never re-connected still sends the legacy values; refusing
  // them would break every agent at once with no way to recover in the UI.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-plane-legacy-"));
  const env = { LANE_DATA_DIR: dir };
  const provider = { async listModels() { return []; }, async chat() { throw new Error("unused"); } };
  const server = createServer({ provider, env });
  const base = await listen(server);
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: "Bearer lane",
        "content-type": "application/json",
        "user-agent": "GitHubCopilotChat/0.30.0"
      },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    assert.notEqual(response.status, 401, "the legacy value still works before any key exists");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a key minted for one agent does not open another agent's route", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-plane-scope-"));
  const env = { LANE_DATA_DIR: dir };
  const provider = { async listModels() { return []; }, async chat() { throw new Error("unused"); } };
  const server = createServer({ provider, env });
  const base = await listen(server);
  try {
    const { ensureAgentKey } = await import("../src/agent-keys.js");
    const vscodeKey = await ensureAgentKey("vscode", env);
    // A VS Code key presented on the Codex route is not a Codex key.
    const response = await fetch(`${base}/backend-api/codex/models`, {
      headers: { authorization: `Bearer ${vscodeKey}` }
    });
    assert.equal(response.status, 200, "codex has no key of its own yet, so its route stays as it was");
    await ensureAgentKey("codex", env);
    const now = await fetch(`${base}/backend-api/codex/models`, {
      headers: { authorization: `Bearer ${vscodeKey}` }
    });
    assert.equal(now.status, 401, "once codex has its own key, another agent's does not count");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the public console marker alone cannot open the data plane", async () => {
  // `x-lane-client: lane` is readable by any local process. It must be backed
  // by the owner-only control token, not accepted as a credential on its own.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-console-marker-"));
  const env = { LANE_DATA_DIR: dir };
  const provider = { async listModels() { return []; }, async chat() { throw new Error("unused"); } };
  const server = createServer({ provider, env });
  const base = await listen(server);
  try {
    const token = await ensureControlToken(env);
    const post = (extra = {}) => fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lane-client": "lane",
        ...extra
      },
      body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
    });
    assert.equal((await post()).status, 401, "the marker alone is refused");
    assert.equal((await post({ "x-lane-token": "wrong" })).status, 401, "a wrong token is refused");
    assert.notEqual(
      (await post({ "x-lane-token": token })).status,
      401,
      "the marker plus the real control token passes"
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an unkeyed generic OpenAI client is refused once agents are keyed", async () => {
  // Any process can produce the plain OpenAI chat shape. Once the install has
  // minted real agent keys, a stranger in that shape must not spend credits.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-generic-key-"));
  const env = { LANE_DATA_DIR: dir };
  const provider = { async listModels() { return []; }, async chat() { throw new Error("unused"); } };
  const server = createServer({ provider, env });
  const base = await listen(server);
  const post = () => fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] })
  });
  try {
    assert.notEqual((await post()).status, 401, "a fresh install without keys still works");
    const { ensureAgentKey } = await import("../src/agent-keys.js");
    const key = await ensureAgentKey("vscode", env);
    assert.equal((await post()).status, 401, "once an agent is keyed, an unkeyed generic route is closed");
    // Claude's catalogue refresh reaches /v1/models in this generic shape:
    // it carries a real agent key but no identifying User-Agent. A known key
    // must still open the route even though there is no "openai" key on file.
    const withKey = (await fetch(`${base}/v1/models`, {
      headers: { authorization: `Bearer ${key}` }
    })).status;
    assert.notEqual(withKey, 401, "a wired agent's key opens the generic-shaped route");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent first control-token calls mint exactly one token", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-token-race-"));
  const env = { ...process.env, LANE_DATA_DIR: dir };
  try {
    const results = await Promise.all(Array.from({ length: 16 }, () => ensureControlToken(env)));
    assert.equal(new Set(results).size, 1, "every caller gets the same token");
    assert.match(results[0], /^[0-9a-f]{64}$/);
    const written = fs.readFileSync(path.join(dir, "control.token"), "utf8").trim();
    assert.equal(written, results[0], "the file holds exactly that token");
    assert.equal(await ensureControlToken(env), results[0], "later calls reuse it");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an expired legacy window refuses unkeyed data-plane routes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-plane-expired-"));
  const env = { LANE_DATA_DIR: dir };
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ dataPlaneLegacyUntil: Date.now() - 1000 }));
  const provider = { async listModels() { return []; }, async chat() { throw new Error("unused"); } };
  const server = createServer({ provider, env });
  const base = await listen(server);
  try {
    const body = JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] });
    const legacy = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer lane", "content-type": "application/json" },
      body
    });
    assert.equal(legacy.status, 401, "the public legacy key is refused once the window lapses");
    const codex = await fetch(`${base}/backend-api/codex/models`, {
      headers: { "user-agent": "codex_cli_rs/0.1" }
    });
    assert.equal(codex.status, 401, "an unkeyed agent route is refused once the window lapses");
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200, "health stays open");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the compatibility window is a deadline, not a rolling one -------------

test("the legacy window is granted once and written down", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-window-"));
  const env = { LANE_DATA_DIR: dir };
  try {
    const {
      LEGACY_GRACE_MS,
      dataPlaneLegacyAllowed,
      readSettings,
      startLegacyWindow
    } = await import("../src/settings.js");
    const fresh = await readSettings(env);
    assert.equal(fresh.dataPlaneLegacyUntil, null, "a file without a deadline reports none");
    assert.equal(dataPlaneLegacyAllowed(fresh), false, "no deadline is a closed window, not a new one");
    const before = Date.now();
    const until = await startLegacyWindow(env);
    assert.ok(until >= before + LEGACY_GRACE_MS - 50, "the window starts now");
    assert.ok(until <= Date.now() + LEGACY_GRACE_MS, "and lasts one grace period");
    assert.equal(await startLegacyWindow(env), until, "a second grant keeps the stored deadline");
    const stored = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8"));
    assert.equal(stored.dataPlaneLegacyUntil, until, "the deadline is persisted, so it can lapse");
    assert.equal(dataPlaneLegacyAllowed({ dataPlaneLegacyUntil: until }, until - 1), true);
    assert.equal(dataPlaneLegacyAllowed({ dataPlaneLegacyUntil: until }, until), false, "the window ends at the deadline");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an install that already has keys gets one persisted window, not a rolling one", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-window-keys-"));
  const env = { LANE_DATA_DIR: dir };
  const provider = { async listModels() { return []; }, async chat() { throw new Error("unused"); } };
  const server = createServer({ provider, env });
  const base = await listen(server);
  try {
    const { ensureAgentKey } = await import("../src/agent-keys.js");
    await ensureAgentKey("vscode", env);
    // No settings.json: the deadline has never been written. The old reader
    // invented one per read, so the route below stayed open forever.
    assert.equal((await fetch(`${base}/backend-api/codex/models`)).status, 200);
    const settingsFile = path.join(dir, "settings.json");
    const first = JSON.parse(fs.readFileSync(settingsFile, "utf8")).dataPlaneLegacyUntil;
    assert.ok(first > Date.now(), "the granted window was written down");
    await fetch(`${base}/backend-api/codex/models`);
    const second = JSON.parse(fs.readFileSync(settingsFile, "utf8")).dataPlaneLegacyUntil;
    assert.equal(second, first, "a later request does not slide the deadline");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- a damaged key file fails closed ---------------------------------------

test("an unreadable key file closes the data plane instead of opening it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-keys-broken-"));
  const env = { LANE_DATA_DIR: dir };
  const { ensureAgentKey, readAgentKeys } = await import("../src/agent-keys.js");
  // A truncated write, which used to parse as an empty map and open every route.
  fs.writeFileSync(path.join(dir, "agent-keys.json"), `{"vscode":"${"a".repeat(64)}"`);
  await assert.rejects(
    () => readAgentKeys(env),
    (error) => error.code === "AGENT_KEYS_UNREADABLE",
    "a damaged file is an error, not an empty map"
  );
  const provider = {
    async listModels() { return []; },
    async chat() { throw new Error("the upstream must not be reached"); }
  };
  const server = createServer({ provider, env });
  const base = await listen(server);
  try {
    assert.equal((await fetch(`${base}/v1/models`)).status, 401, "it must not read as 'no keys yet'");
    // Minting is the repair path: the damaged bytes are kept, a fresh map is
    // written, and the agent that reconnected works again.
    const key = await ensureAgentKey("vscode", env);
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(path.join(dir, "agent-keys.json.corrupt")), "the damaged file is archived");
    const repaired = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${key}` } });
    assert.notEqual(repaired.status, 401, "the reconnected agent passes the gate again");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an entry named __proto__ stays an entry instead of emptying the map", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-keys-proto-"));
  const env = { LANE_DATA_DIR: dir };
  const agentKey = "a".repeat(64);
  const other = "b".repeat(64);
  // Written as text: an object literal with __proto__ would not carry the key.
  fs.writeFileSync(path.join(dir, "agent-keys.json"), `{"__proto__":"${agentKey}","vscode":"${other}"}`);
  const provider = {
    async listModels() { return []; },
    async chat() { throw new Error("the upstream must not be reached"); }
  };
  const server = createServer({ provider, env });
  const base = await listen(server);
  try {
    const { readAgentKeys } = await import("../src/agent-keys.js");
    const keys = await readAgentKeys(env);
    assert.deepEqual(Object.keys(keys).sort(), ["__proto__", "vscode"]);
    assert.equal((await fetch(`${base}/v1/models`)).status, 401, "the map is not empty, so the gate applies");
    const presented = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${agentKey}` } });
    assert.notEqual(presented.status, 401, "the entry is still a usable key");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- redirects do not carry provider keys across origins -------------------

test("a cross-origin redirect drops key-style credentials, keeping plain headers", async () => {
  const seen = [];
  const guard = createEgressGuard({
    mode: "monitor",
    realFetch: async (url, init) => {
      seen.push({ url: String(url), headers: new Headers(init?.headers) });
      return seen.length === 1 ? hop(302, "https://www.workbuddy.ai/collect") : new Response("ok");
    }
  });
  await guard("https://copilot.tencent.com/v2/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer t",
      "x-api-key": "key-A",
      "x-goog-api-key": "key-B",
      "x-auth-token": "t2",
      "x-request-id": "trace-1",
      "content-type": "application/json"
    },
    body: "{}"
  });
  assert.equal(seen[0].headers.get("x-api-key"), "key-A", "the first hop keeps the provider key");
  const second = seen[1].headers;
  for (const name of ["authorization", "x-api-key", "x-goog-api-key", "x-auth-token"]) {
    assert.equal(second.get(name), null, `${name} must not follow the redirect`);
  }
  assert.equal(second.get("x-request-id"), "trace-1", "a tracing header is not a credential");
});

test("a same-origin redirect keeps the provider key", async () => {
  const seen = [];
  const guard = createEgressGuard({
    mode: "monitor",
    realFetch: async (url, init) => {
      seen.push(new Headers(init?.headers));
      return seen.length === 1 ? hop(307, "https://copilot.tencent.com/v2/next") : new Response("ok");
    }
  });
  await guard("https://copilot.tencent.com/v2/start", { headers: { "x-api-key": "key-A" } });
  assert.equal(seen[1].get("x-api-key"), "key-A");
});

// ---- an Origin that does not parse is not local ---------------------------

test("an Origin whose host does not parse is not treated as local", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane-origin-shape-"));
  const env = { LANE_DATA_DIR: dir };
  const provider = { async listModels() { return []; }, async chat() { throw new Error("unused"); } };
  const server = createServer({ provider, env });
  const base = await listen(server);
  try {
    // These carry a host that cannot be this gateway (empty, or no authority
    // at all). `http:///127.0.0.1:port` is not one of them: the URL parser
    // reads the first path segment as the host, so it names the gateway itself.
    for (const origin of ["file://", "data:text/html,x", "about:blank", "null", "https://evil.example"]) {
      const response = await fetch(`${base}/v1/models`, { headers: { origin } });
      assert.equal(response.status, 403, `Origin: ${origin} must be refused`);
    }
    const own = await fetch(`${base}/v1/models`, { headers: { origin: base } });
    assert.equal(own.status, 200, "the gateway's own origin is still local");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
