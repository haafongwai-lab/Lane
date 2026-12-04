import "./setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { SecretVault, redactText, redactBody, restoreResponse, redactForLog, DEFAULT_RULES } from "../src/redact.js";
import { publicMessage } from "../src/errors.js";

/**
 * Reversible redaction: the model sees placeholders, the local client gets
 * the originals back, and the map lives only in memory. Tests drive the real
 * functions rather than a regex copy, so a change to detection or streaming
 * restoration cannot drift from what Lane sends.
 */

test("credentials are replaced with typed placeholders", () => {
  const vault = new SecretVault();
  const input = [
    "key sk-abcdefghijklmnopqrstuvwx",
    "github ghp_abcdefghijklmnopqrstuvwxyz012345",
    "password=Hunter2!",
    "密码：我的密码123",
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
    "https://user:hunter2@example.com/db"
  ].join("\n");
  const out = redactText(input, { vault, personal: false });
  assert.doesNotMatch(out, /sk-abc/);
  assert.doesNotMatch(out, /ghp_/);
  assert.doesNotMatch(out, /Hunter2/);
  assert.doesNotMatch(out, /我的密码123/);
  assert.doesNotMatch(out, /abcdefghijklmnopqrstuvwxyz123456/);
  assert.doesNotMatch(out, /:hunter2@/);
  assert.match(out, /\{\{secret:api_key:[0-9a-f]{32}\}\}/);
  assert.match(out, /\{\{secret:password:[0-9a-f]{32}\}\}/);
  assert.match(out, /\{\{secret:bearer:[0-9a-f]{32}\}\}/);
  // Every placeholder round-trips back to its original.
  assert.equal(vault.restore(out), input);
});

test("environment-variable spellings are caught too", () => {
  const vault = new SecretVault();
  const input = [
    "OPENAI_API_KEY=abcdefghijklmnop123456",
    "AWS_SECRET_ACCESS_KEY=abcdefghijklmnopqrstuvwxyz123456",
    "MY_PASSWORD=Hunter2!",
    "database_password=Hunter2!",
    "secretary=NotASecret"
  ].join("\n");
  const out = redactText(input, { vault, personal: false });
  assert.doesNotMatch(out, /abcdefghijklmnop123456|abcdefghijklmnopqrstuvwxyz123456|Hunter2/);
  assert.match(out, /OPENAI_API_KEY=\{\{secret:password:[0-9a-f]{32}\}\}/);
  assert.match(out, /AWS_SECRET_ACCESS_KEY=\{\{secret:password:[0-9a-f]{32}\}\}/);
  assert.match(out, /secretary=NotASecret/, "a word merely starting with secret is not a key");
  assert.equal(vault.restore(out), input);
});

test("a flag under a key-shaped name is not a credential", () => {
  // The assignment rules key off the NAME, so a config line that is a boolean
  // under a credential-shaped name used to be masked. That is the literal
  // shape of this module's own DEFAULT_RULES, so pasting redact.js into a
  // prompt handed the model a placeholder where a boolean belonged - a config
  // that no longer said what it meant.
  const vault = new SecretVault();
  const line = (name, value) => name + ": " + value;
  const flags = [
    line("apiKey", "true"),
    line("apiKey", "false"),
    line("api_key", "true"),
    line("password", "null"),
    line("token", "null"),
    line("secret", "true")
  ].join("\n");
  assert.equal(redactText(flags, { vault, personal: false }), flags);
  assert.equal(vault.byId.size, 0, "no placeholder was minted for a flag");
});

test("the flag exemption does not reach a real value", () => {
  // The exemption is a closed set on purpose. A bare number can be a PIN, and
  // a short word can be a real password, so neither is exempt - guessing
  // wrong there leaks a credential, while guessing wrong the other way only
  // costs one masked flag.
  const vault = new SecretVault();
  const line = (name, value) => name + ": " + value;
  const secrets = [
    line("apiKey", "sk-" + "test-0123456789ab"),
    line("token", "a1234567890" + "abcdef"),
    line("password", "hunter2"),
    line("pwd", "123456")
  ];
  for (const entry of secrets) {
    assert.notEqual(redactText(entry, { vault, personal: false }), entry, entry + " must stay masked");
  }
});

test("ID cards, bank cards and addresses are recognised as PII", () => {
  const vault = new SecretVault();
  const input = [
    "身份证 11010519491231002X",
    "银行卡 4111111111111111",
    "地址：北京市朝阳区建国路88号SOHO现代城",
    "北京市朝阳区建国路88号"
  ].join("\n");
  const out = redactText(input, { vault });
  assert.doesNotMatch(out, /11010519491231002X|4111111111111111|建国路88号/);
  assert.match(out, /id_card/);
  assert.match(out, /bank_card/);
  assert.match(out, /address/);
  assert.equal(vault.restore(out), input);
});

test("a rule can be switched off individually", () => {
  const vault = new SecretVault();
  const disabled = { ...DEFAULT_RULES, apiKey: 1 === 2, email: false };
  const input = "key {{secret:api_key:" + "a".repeat(32) + "}} mail {{secret:email:a87158d3}}}";
  const out = redactText(input, { vault, rules: disabled });
  assert.ok(out.includes(`{{secret:api_key:${"a".repeat(32)}}}`), "apiKey is off: an existing marker is left alone");
  // The email rule is off, but the same text still looks like a keyed
  // assignment (`email: …`) to the always-on assignment rule, so its value
  // gets masked under that rule instead. Assert what "off" means here: the
  // EMAIL rule did not produce the marker.
  assert.ok(!out.includes("{{secret:email:"), "the email rule did not mint a marker");
});

test("allowlist wins over detection and custom terms are redacted", () => {
  const vault = new SecretVault();
  const input = "{{secret:email:a87158d3}} Project-X {{secret:api_key:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}}";
  const out = redactText(input, {
    vault,
    allowlist: ["{{secret:email:a87158d3}}"],
    custom: ["Project-X"]
  });
  assert.match(out, /\{\{secret:email:a87158d3\}\}/);
  assert.doesNotMatch(out, /Project-X/);
  assert.match(out, /custom/);
  assert.equal(vault.restore(out), input);
});

test("personal data is optional and off means untouched", () => {
  const vault = new SecretVault();
  const input = "mail me at alice@example.com or 13800138000";
  const personal = redactText(input, { vault, personal: true });
  assert.doesNotMatch(personal, /alice@example\.com|13800138000/);
  assert.equal(vault.restore(personal), input);
  assert.equal(redactText(input, { vault: new SecretVault(), personal: false }), input);
});

test("one secret keeps one placeholder across turns", () => {
  const vault = new SecretVault();
  const first = redactText("token ghp_abcdefghijklmnopqrstuvwxyz012345", { vault });
  const second = redactText("again ghp_abcdefghijklmnopqrstuvwxyz012345", { vault });
  const token = /\{\{secret:api_key:([0-9a-f]{32})\}\}/.exec(first)?.[0];
  assert.ok(token);
  assert.match(second, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(vault.restore(second), "again ghp_abcdefghijklmnopqrstuvwxyz012345");
});

test("restore leaves an unknown or evicted placeholder untouched, never guessing", () => {
  const vault = new SecretVault({ max: 1 });
  redactText("sk-abcdefghijklmnopqrstuvwx", { vault });
  redactText("sk-zyxwvutsrqponmlkjihgfedc", { vault }); // evicts the first
  assert.match(vault.restore("{{secret:api_key:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}}"), /\{\{secret:api_key:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\}\}/);
});

test("a nested body is redacted without changing its shape", () => {
  const vault = new SecretVault();
  const body = {
    model: "hy3",
    messages: [{ role: "user", content: [{ type: "text", text: "key sk-abcdefghijklmnopqrstuvwx" }] }],
    tools: [{ type: "function", function: { name: "x", description: "password: Hunter2!" } }]
  };
  const out = redactBody(body, { vault, personal: false });
  assert.equal(out.model, "hy3");
  assert.equal(out.messages[0].role, "user");
  assert.doesNotMatch(JSON.stringify(out), /sk-abc|Hunter2/);
  assert.equal(vault.restore(JSON.stringify(out)), JSON.stringify(body));
});

test("a streaming response restores a placeholder split across chunks", async () => {
  const vault = new SecretVault();
  const token = vault.placeholder("ghp_abcdefghijklmnopqrstuvwxyz012345", "api_key");
  const pieces = [`data: {"choices":[{"delta":{"content":"key `, `${token.slice(0, 8)}`, `${token.slice(8)}",`, `"finish_reason":null}}]}\n\n`];
  const body = new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece));
      controller.close();
    }
  });
  const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
  const restored = await restoreResponse(response, vault).text();
  assert.match(restored, /ghp_abcdefghijklmnopqrstuvwxyz012345/);
  assert.doesNotMatch(restored, /secret:api_key/);
});

test("a JSON response restores values in every nested string", async () => {
  const vault = new SecretVault();
  const token = vault.placeholder("Hunter2!", "password");
  const response = new Response(JSON.stringify({
    choices: [{ message: { content: `password ${token}` } }],
    usage: { prompt_tokens: 1 }
  }), { headers: { "content-type": "application/json" } });
  const json = await (await restoreResponse(response, vault)).json();
  assert.equal(json.choices[0].message.content, "password Hunter2!");
});

test("the log mask is one-way", () => {
  const input = "sk-abcdefghijklmnopqrstuvwx and alice@example.com";
  const masked = redactForLog(input);
  assert.doesNotMatch(masked, /sk-abc|alice@example\.com/);
  assert.match(masked, /«redacted»/);
});

test("an '@' flood is scanned in linear time", () => {
  // The email rule searched the whole text for the domain's dot; with no dot
  // anywhere that walked back to the start at every '@', so a 1MB body took
  // seconds on the main thread — and the data plane accepts 64MB bodies.
  const input = "@".repeat(1024 * 1024);
  const started = Date.now();
  const out = redactText(input, { personal: true });
  const elapsed = Date.now() - started;
  assert.equal(out.length, input.length);
  assert.ok(elapsed < 3000, `the scan took ${elapsed}ms`);
});

test("a response only restores markers this request actually issued", async () => {
  // The vault is process-wide, so a token minted for one caller used to be a
  // global lookup key: echoing it in another call's response disclosed the
  // first caller's plaintext.
  const vault = new SecretVault();
  const firstIssued = new Set();
  const secret = "alice@example.com";
  const first = redactText(`mail ${secret}`, { vault, issued: firstIssued });
  const token = first.match(/\{\{secret:[a-z_]+:[0-9a-f]{32}\}\}/)[0];
  assert.equal(firstIssued.size, 1, "the marker is recorded for its request");

  const other = new Response(`data: {"content":"${token}"}\n\n`, {
    headers: { "content-type": "text/event-stream" }
  });
  const otherText = await restoreResponse(other, vault, new Set()).text();
  assert.ok(otherText.includes(token), "another call's echo stays a placeholder");
  assert.ok(!otherText.includes(secret), "no plaintext leaks");

  const own = new Response(`data: {"content":"${token}"}\n\n`, {
    headers: { "content-type": "text/event-stream" }
  });
  const ownText = await restoreResponse(own, vault, firstIssued).text();
  assert.ok(ownText.includes(secret), "the issuing call restores its own value");
});


test("a fake secret prefix does not skip redaction", () => {
  const open = "{{" + "secret:";
  const payload = open + "PLAINTEXT_SENTINEL_9931";
  const out = redactText("password: " + payload);
  assert.ok(!out.includes("PLAINTEXT_SENTINEL_9931"));
  assert.ok(out.includes("«redacted»"));
});

test("a well-formed placeholder is still respected", () => {
  const open = "{{" + "secret:";
  const marker = open + "api_key:"+ "a".repeat(32) + "}}";
  assert.equal(redactText(marker), marker);
  assert.equal(redactBody({ password: marker }).password, marker);
});

test("a PEM private key is masked as one block", () => {
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBALonelyTESTkeyDATA1234567890abcdefghijklmnopqrstuvwxyz\n-----END RSA PRIVATE KEY-----";
  const out = redactText("key: " + pem, { personal: false });
  assert.ok(!out.includes("MIIBOgIBAAJBA"), "the base64 body is gone");
  assert.ok(!out.includes("BEGIN RSA"), "the header is gone");
  assert.ok(out.includes("«redacted»"));
});

test("unterminated PEM headers are scanned in linear time", () => {
  const begin = "-----BEGIN RSA PRIVATE KEY-----\n";
  const text = begin.repeat(Math.floor(1024 * 1024 / begin.length));
  const t = performance.now();
  redactText(text, { personal: false });
  assert.ok(performance.now() - t < 1500, "1 MB of BEGIN lines must not stall the event loop");
});

test("public errors scrub echoed credentials but keep plain text", () => {
  const secret = "sk-" + "live-SENTINEL-CREDENTIAL-4471";
  const out = publicMessage("upstream said: Authorization: Bearer " + secret + " and quota gone");
  assert.ok(!out.includes(secret), "the echoed token is gone");
  assert.ok(out.includes("quota gone"), "ordinary words survive");
});

test("a credential longer than the regex window is masked whole", () => {
  // The bounded quantifiers stop at 2048/4096 characters. The handler used
  // to mark only that prefix, so the tail of a long cookie or password was
  // forwarded to the model in the clear.
  const vault = new SecretVault();
  const value = "A1b2C3d4".repeat(5000); // 40k chars, past the caps and old window
  for (const line of [
    `Cookie: ${value}`,
    `password=${value}`,
    `Authorization: Basic ${value}`,
    `https://user:${value}@example.com/db`
  ]) {
    const out = redactText(line, { vault, personal: false });
    assert.ok(!out.includes(value.slice(0, 64)), `${line.slice(0, 20)} leaked its prefix`);
    assert.ok(!out.includes(value.slice(-64)), `${line.slice(0, 20)} leaked its tail`);
    assert.equal(vault.restore(out), line, "the whole value still round-trips");
  }
});

// ---- placeholder stability -------------------------------------------------
//
// The upstream caches a request's token PREFIX. A placeholder id that depends
// on process state (a random mint, an LRU position) changes the bytes Lane
// resends, and the cache can then never extend past the first changed message:
// `cached_tokens` pins while `input_tokens` climbs, and the hit rate slides
// 99% -> 16% with nothing wrong upstream. These tests pin the property that
// made magpie immune — the id is derived from the value — so a future change
// to the vault cannot quietly reintroduce the break.

/** The id of the one placeholder in a masked string. */
function idOf(text) {
  return /\{\{secret:[a-z_]+:([0-9a-f]{32})\}\}/.exec(text)?.[1] || "";
}

test("a placeholder id is the same in a fresh vault (a restart keeps the prefix)", () => {
  const value = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWx";
  const first = redactText(`key ${value}`, { vault: new SecretVault(), personal: false });
  // A restart is a brand-new vault with nothing in it.
  const afterRestart = redactText(`key ${value}`, { vault: new SecretVault(), personal: false });
  assert.equal(afterRestart, first, "the resent history stays byte-identical across a restart");
  assert.ok(idOf(first), "the value was actually masked");
});

test("an evicted value re-mints under the same id (the prefix cannot break)", () => {
  // A cap of one evicts the previous entry on every new value, which is what
  // a long session's logs and configs did to the shipped 2000-slot vault.
  const vault = new SecretVault({ max: 1 });
  const value = "ghp_abcdefghijklmnopqrstuvwxyz012345";
  const first = redactText(`token ${value}`, { vault, personal: false });
  const before = idOf(first);
  // Churn well past the cap with unrelated secrets.
  for (let i = 0; i < 20; i += 1) {
    redactText(`password=hunter${i}abcdefgh`, { vault, personal: false });
  }
  const again = redactText(`token ${value}`, { vault, personal: false });
  assert.equal(idOf(again), before, "the evicted value comes back under its original id");
  assert.equal(again, first, "so the message carrying it is unchanged");
});

test("two vaults agree on every id, so concurrent conversations cannot differ", () => {
  const one = new SecretVault();
  const other = new SecretVault();
  for (const text of [
    "owner dev7@corp.example.com",
    "key sk-proj-AbCdEfGhIjKlMnOpQrStUvWx",
    "password=hunter2xyz"
  ]) {
    assert.equal(
      redactText(text, { vault: one, personal: false }),
      redactText(text, { vault: other, personal: false }),
      `${text} masks the same in both vaults`
    );
  }
});

test("a placeholder standing in an assignment keeps its id on every turn", () => {
  // The stall this file exists to prevent, through the one path a
  // value-derived id cannot survive on its own. A coding session writes a
  // line like this into a file, the tool result quotes it back, and the
  // assignment rule reads `AGY_BRIDGE_TOKEN: {{secret:password:…}}` as a
  // credential whose VALUE is the placeholder itself. Masking that value
  // minted an id from the per-call sentinel, so the same message came out
  // differently on every request and the upstream could only serve a prefix
  // up to it — measured on a real 310k-token turn: `cached_tokens` pinned at
  // 256,896 while the prompt grew to 310,465 (99% → 82% hit), 118 prefix
  // breaks over 260 steps, none after this was fixed.
  const vault = new SecretVault();
  const line = '    env: { ...process.env, AGY_BRIDGE_CONTROL_PORT: String(port), AGY_BRIDGE_TOKEN: "test-token-11xqk" },';
  const first = redactText(line, { vault, personal: false });
  assert.ok(idOf(first), "the real token in the line is masked");
  // The line as it comes back on the next turn: the token is already a
  // placeholder, which is what the client resends.
  const resent = first;
  const turns = Array.from({ length: 5 }, () => redactText(resent, { vault, personal: false }));
  for (const turn of turns) {
    assert.equal(turn, resent, "a message already carrying a placeholder is sent back unchanged");
  }
  assert.equal(new Set(turns).size, 1, "and identically on every turn, not just the first");
});

test("a placeholder inside an allow-listed term or a PEM block is left alone", () => {
  // The same invariant by the two other paths that write text before the
  // line-local scan: neither may consume a sentinel.
  const vault = new SecretVault();
  const masked = redactText("key sk-proj-AbCdEfGhIjKlMnOpQrStUvWx", { vault, personal: false });
  const token = masked.slice(masked.indexOf("{{secret:"));
  // An allow-list entry that contains the placeholder, as a user might add
  // the line they are debugging.
  const line = `debug ${token} end`;
  const kept = redactText(line, { vault, personal: false, allowlist: [line] });
  assert.equal(kept, line, "an allow-listed line with a placeholder stays as written");
  // And a pasted key whose body carries a placeholder is not re-masked whole.
  const pem = `-----BEGIN RSA PRIVATE KEY-----\n${token}\n-----END RSA PRIVATE KEY-----`;
  assert.equal(redactText(pem, { vault, personal: false }), pem,
    "a block that carries a settled marker is left as it came");
});

test("the same value under two types keeps two distinct ids", () => {
  const vault = new SecretVault();
  const shared = "hunter2xyzqzmxnrtvbacyde";
  // `password=` and `Bearer` claim the same value under different types.
  const password = idOf(redactText(`password=${shared}`, { vault, personal: false }));
  const bearer = idOf(redactText(`Authorization: Bearer ${shared}`, { vault, personal: false }));
  assert.ok(password, "the assignment rule masked the password");
  assert.ok(bearer, "the bearer rule masked the token");
  assert.notEqual(password, bearer, "a type is part of what names the id");
});

test("an id is not derivable from the value alone", () => {
  // Without the install salt, a placeholder for an address anyone can guess
  // would be computable from the value, and `restore` would hand back a
  // plaintext the caller never sent.
  const value = "dev7@corp.example.com";
  const id = idOf(redactText(value, { vault: new SecretVault() }));
  assert.ok(id, "the email rule masked the address");
  const naive = createHash("sha256").update(`email\u0000${value}`).digest("hex").slice(0, 32);
  assert.notEqual(id, naive, "the salt is what keeps the id unguessable");
});

test("a value still round-trips through its derived id", () => {
  const vault = new SecretVault();
  const original = "mail dev7@corp.example.com key sk-proj-AbCdEfGhIjKlMnOpQrStUvWx";
  const masked = redactText(original, { vault, personal: false });
  assert.notEqual(masked, original);
  assert.equal(vault.restore(masked), original);
});

test("a vault reads the salt from its own data directory, not the ambient one", () => {
  // A test (or a second profile) that points Lane at another data directory
  // must not mint its salt into the developer's real one, and two profiles
  // must not share an id space.
  const one = fs.mkdtempSync(path.join(os.tmpdir(), "lane-salt-a-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "lane-salt-b-"));
  try {
    const value = "owner dev7@corp.example.com";
    const a = redactText(value, { vault: new SecretVault({ env: { LANE_DATA_DIR: one } }) });
    const b = redactText(value, { vault: new SecretVault({ env: { LANE_DATA_DIR: other } }) });
    assert.ok(idOf(a) && idOf(b));
    assert.notEqual(a, b, "two data directories keep two salts");
    assert.ok(fs.existsSync(path.join(one, "redact.salt")), "the salt lands in its own directory");
    assert.ok(fs.existsSync(path.join(other, "redact.salt")));

    // The property that matters: the same directory yields the same ids.
    const again = redactText(value, { vault: new SecretVault({ env: { LANE_DATA_DIR: one } }) });
    assert.equal(again, a, "a restart against the same directory keeps the prefix");
  } finally {
    fs.rmSync(one, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});
