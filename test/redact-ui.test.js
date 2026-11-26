import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rendererSource } from "./renderer-source.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const html = read("desktop/index.html");
const app = rendererSource();
const panel = read("desktop/app/redact.js");
const main = read("desktop/main.js");
const preload = read("desktop/preload.cjs");
const css = read("desktop/styles.css");

const redactView = html.slice(html.indexOf('id="view-redact"'), html.indexOf('id="view-settings"'));
const settingsView = html.slice(html.indexOf('id="view-settings"'));

test("the sidebar carries a 脱敏 page with the feed and every rule switch", () => {
  assert.match(html, /data-view="redact"[^>]*>[\s\S]*?脱敏/);
  assert.match(html, /id="view-redact"/);
  assert.match(redactView, /id="redact-feed"/);
  assert.match(redactView, /id="redact-secrets"/);
  assert.doesNotMatch(redactView, /id="redact-personal"/);
  assert.match(redactView, /id="redact-personal-batch"/);
  assert.equal((redactView.match(/data-redact-rule=/g) || []).length, 10);
  assert.match(redactView, /id="redact-allowlist"/);
  assert.match(redactView, /id="redact-custom"/);
  assert.match(redactView, /id="redact-empty"/);
  assert.match(redactView, /id="redact-feed-mode"/);
  assert.doesNotMatch(redactView, /id="redact-pause"|id="redact-clear"/);
});

test("the personal batch writes the five detail rules instead of an invisible override", () => {
  assert.match(panel, /\$\("#redact-personal-batch"\)/);
  assert.match(panel, /const PERSONAL_RULES = \["email", "phone", "idCard", "bankCard", "address"\]/);
  assert.match(panel, /saveRedact\(\{ redactRules: rules \}\)/);
  assert.doesNotMatch(app, /redactPersonal/);
  assert.doesNotMatch(main, /redactPersonal/);
});

test("the settings page keeps one link row and no rule details of its own", () => {
  assert.doesNotMatch(settingsView, /data-redact-rule/);
  assert.doesNotMatch(settingsView, /id="redact-details"/);
  assert.match(settingsView, /data-goto="redact"/);
  assert.match(app, /\[data-goto\]/);
});

test("the feed appends pushed rows instead of rebuilding the whole list", () => {
  const start = panel.indexOf("function appendRows");
  const block = panel.slice(start, start + 900);
  assert.match(block, /insertAdjacentHTML\("beforeend"/);
  assert.doesNotMatch(block, /innerHTML\s*=\s*rows/);
  assert.match(panel, /onRedaction/);
  assert.match(panel, /redactionReveal/);
  // The feed is a bounded, masked observation: no pause buffer and no
  // destructive clear of the gateway's shared ring.
  assert.doesNotMatch(panel, /redactionClear|pendingRows|setPaused|redact-pause|redact-clear/);
  // Reveal is explicitly a local action; leaving the page masks it again.
  assert.match(panel, /redactOnLeave/);
  assert.match(panel, /feed-preview\.revealed/);
  assert.match(css, /\.feed-row \{/);
  assert.match(css, /\.feed-badge/);
  assert.match(css, /\.feed-empty/);
});

test("main and preload expose the masked feed, the reveal and the push channel", () => {
  for (const channel of ["lane:redaction-feed", "lane:redaction-reveal"]) {
    assert.match(main, new RegExp(`"${channel}"`));
    assert.match(preload, new RegExp(`"${channel}"`));
  }
  assert.doesNotMatch(main, /lane:redaction-clear/);
  assert.doesNotMatch(preload, /lane:redaction-clear/);
  assert.match(main, /window\.webContents\.send\("lane:redaction"/);
  assert.match(main, /redactionFeed\.subscribe/);
  // A follower cannot reveal: the value lives in the owner's vault.
  assert.match(main, /跟随模式无法显示原文/);
  assert.match(main, /\/lane\/redaction/);
  assert.match(preload, /onRedaction/);
});
