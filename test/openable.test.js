import test from "node:test";
import assert from "node:assert/strict";
import { openableUrl, openableHosts, openableFamilies } from "../desktop/openable.js";

/**
 * The shell's one security decision, held by a test.
 *
 * The hosts below are measured, not guessed: the plugins' authorize() calls
 * return WorkBuddy's two sign-in pages, Trae's two authorization pages,
 * Qoder's two device pages, CodeArts' Huawei Cloud portal pages, and Kiro's
 * own sign-in page — with AWS's per-organization Start URL and per-region
 * OIDC endpoint behind it, which are matched by suffix because neither can be
 * listed by name. API traffic goes to the providers' own gateways. A host or
 * family added here without a reason, or a loosened comparison, would widen
 * what a compromised renderer can make the shell open.
 */

test("the sign-in pages the plugins actually return are openable", () => {
  // Shapes taken from live authorize() calls, trimmed to the host part.
  for (const url of [
    "https://www.workbuddy.cn/login?platform=workbuddy&state=abc",
    "https://www.workbuddy.ai/login?platform=workbuddy-ai&state=abc",
    "https://www.trae.cn/authorization?login_version=1",
    "https://www.trae.ai/authorization?login_version=1",
    "https://qoder.com/device/selectAccounts?challenge=abc",
    "https://qoder.cn/device/selectAccounts?challenge=abc",
    // CodeArts: the mainland portal's authorize page, and the international
    // one, which goes through Huawei Cloud's international login first.
    "https://codearts.huaweicloud.com/portal/authorize?client_id=codearts-agent",
    "https://codearts.ap-southeast-1.huaweicloud.com/portal/authorize?client_id=codearts-agent",
    "https://auth.huaweicloud.com/authui/login?site=intl",
    "https://copilot.tencent.com/",
    // Raccoon: the vendor's own authorize page, with the loopback return the
    // desktop callback contract asks for.
    "https://xiaohuanxiong.com/code/authorize?login_source=desktop&state=abc"
  ]) {
    assert.equal(openableUrl(url), new URL(url).href, url);
  }
});

test("the check-in card's repository link is openable", () => {
  assert.equal(
    openableUrl("https://github.com/haafongwai-lab/Lane"),
    "https://github.com/haafongwai-lab/Lane"
  );
});

test("any other host is refused", () => {
  for (const url of [
    "https://evil.example/login",
    "https://workbuddy.cn.evil.example/login",
    "https://evil.example/www.workbuddy.cn",
    "https://www.workbuddy.com/",
    "https://workbuddy.cn/"
  ]) {
    assert.equal(openableUrl(url), null, url);
  }
});

test("a host that merely looks like one of ours is refused", () => {
  // The comparison is by parsed hostname, never by substring: a lookalike
  // login page is exactly what a phishing flow would try.
  assert.equal(openableUrl("https://www.workbuddy.cn.attacker.test/"), null);
  assert.equal(openableUrl("https://attacker.test/?next=https://www.workbuddy.cn"), null);
  assert.equal(openableUrl("https://qoder.com.attacker.test/device"), null);
});

test("only https is openable", () => {
  for (const url of [
    "http://www.workbuddy.cn/login",
    "file:///C:/Windows/System32/calc.exe",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>"
  ]) {
    assert.equal(openableUrl(url), null, url);
  }
});

test("junk input is refused rather than thrown on", () => {
  for (const value of [null, undefined, 42, {}, [], "", "not a url"]) {
    assert.equal(openableUrl(value), null, String(value));
  }
});

test("the allowlist is exactly the named hosts and the two families", () => {
  assert.deepEqual(
    [...openableHosts].sort(),
    [
      "accounts.google.com",
      "app.kiro.dev",
      "auth.huaweicloud.com",
      "codearts.ap-southeast-1.huaweicloud.com",
      "codearts.huaweicloud.com",
      "copilot.tencent.com",
      "github.com",
      "qoder.cn",
      "qoder.com",
      "view.awsapps.com",
      "www.trae.ai",
      "www.trae.cn",
      "www.workbuddy.ai",
      "www.workbuddy.cn",
      // Raccoon's own authorize page.
      "xiaohuanxiong.com"
    ]
  );
  // Suffix-matched, so each of these reaches every organization and region.
  assert.deepEqual([...openableFamilies].sort(), ["amazonaws.com", "awsapps.com"]);
});
