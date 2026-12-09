import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rendererSource } from "./renderer-source.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(HERE, "..", "desktop", "index.html"), "utf8");
const app = rendererSource();

/**
 * Trae is a second upstream, so the chrome must stop describing the whole
 * gateway as WorkBuddy-only. The supplier choices themselves still name
 * WorkBuddy — that is a choice, not a description of the product.
 */
test("the account page and status chrome speak of an upstream, not one vendor", () => {
  assert.match(html, /账号与上游/);
  assert.match(html, /共用一个本地出口/);
  assert.match(html, /登录上游账号/);
  assert.match(html, /上游可用模型/);
  assert.match(html, /账户周期额度/);
  assert.doesNotMatch(html, /共用一个 WorkBuddy 出口/);
  assert.doesNotMatch(html, /WorkBuddy 可用模型/);
  assert.doesNotMatch(html, /登录 WorkBuddy/);
});

test("every upstream choice carries an icon, Qoder, CodeArts, Kiro and Raccoon included", () => {
  // The whole 添加账号 menu, rows added after Kiro's IAM form included: the
  // slice ends where the menu closes, not at the first form inside it.
  const menu = html.slice(html.indexOf('id="add-menu"'), html.indexOf('id="refresh-accounts"'));
  assert.equal((menu.match(/data-site=/g) || []).length, 9, "WorkBuddy CN/AI, Trae CN/Global, Qoder CN/International, CodeArts mainland/International and Raccoon");
  assert.match(menu, /data-site="trae-cn"[^>]*>[\s\S]*?trae-official-256\.png/);
  assert.match(menu, /data-site="trae-global"[^>]*>[\s\S]*?trae-official-256\.png/);
  assert.match(menu, /data-site="qoder"[^>]*>[\s\S]*?qoder-official-256\.png/);
  assert.match(menu, /data-site="qoder-cn"[^>]*>[\s\S]*?qoder-official-256\.png/);
  assert.match(menu, /data-site="codearts"[^>]*>[\s\S]*?codearts-official\.svg/);
  assert.match(menu, /data-site="codearts-intl"[^>]*>[\s\S]*?codearts-official\.svg/);
  // Raccoon's row carries the vendor's own mark, and its desktop-client row
  // carries the same one: the two are two ways into one upstream.
  assert.match(menu, /data-site="raccoon"[^>]*>[\s\S]*?raccoon-official\.svg/);
  assert.match(menu, /data-raccoon-desktop="1"[^>]*>[\s\S]*?raccoon-official\.svg/);
  // The route node's logo follows the active upstream instead of staying a
  // fixed WorkBuddy mark.
  assert.match(html, /id="provider-logo"/);
  assert.match(app, /#provider-logo"\)\.src/);
  assert.match(app, /trae-official-256\.png/);
  // A Raccoon account is drawn with the same mark as its sign-in row.
  assert.match(app, /provider === "raccoon"/);
  assert.match(app, /assets\/raccoon-official\.svg/);
});

test("Kiro's three sign-in ways are rows of the same 添加账号 menu", () => {
  const styles = fs.readFileSync(path.join(HERE, "..", "desktop", "styles.css"), "utf8");
  // Kiro asks which way to sign in before it opens a page. The answer belongs
  // in the menu the user already has open, so its three ways are rows of it —
  // one per way, each with the upstream's mark — and the IAM Identity Center
  // row opens its two questions under itself rather than in a second popup.
  const menu = html.slice(html.indexOf('id="add-menu"'), html.indexOf("</div>", html.indexOf('id="kiro-enterprise"')));
  for (const method of ["portal", "builderid", "enterprise"]) {
    assert.match(menu, new RegExp(`data-kiro-method="${method}"`), method);
  }
  assert.equal((menu.match(/data-kiro-method=/g) || []).length, 3, "exactly the plugin's three browser ways");
  assert.equal((menu.match(/kiro-official\.svg/g) || []).length, 3, "each row carries the upstream's own mark");
  assert.doesNotMatch(html, /id="kiro-menu"/, "no second popup");
  // The IAM form is that row's follow-up: inside the menu, hidden until asked.
  const enterprise = html.slice(html.indexOf('id="kiro-enterprise"'), html.indexOf("</div>", html.indexOf('id="kiro-enterprise"')));
  assert.match(enterprise, /id="kiro-start-url"/);
  assert.match(enterprise, /id="kiro-region"/);
  assert.match(enterprise, /id="kiro-enterprise-go"/);
  assert.match(html, /id="kiro-enterprise" hidden/);
  // Every note stays on one line: the menu is sized to its longest row.
  assert.match(styles, /\.add-menu small \{[^}]*white-space: nowrap/);
  assert.match(styles, /\.add-menu \{[^}]*width: max-content/);
  assert.match(app, /closeAddMenu\(\)/);
  assert.doesNotMatch(app, /showKiroMenu/);
});

test("the quick sign-in button opens the upstream picker", () => {
  assert.doesNotMatch(app, /\$\("#quick-signin"\)\.addEventListener\("click", \(\) => signIn\(\)\)/);
  assert.match(app, /go\("accounts"\)/);
});

test("cycle-billed traffic is visible in the spend view instead of a silent zero", () => {
  // Trae reports tokens but no per-request charge. The page must name that
  // billing model and show the tokens Lane did count, not just print 0.
  assert.match(app, /unbilledRequests/);
  assert.match(app, /上游未逐请求计费/);
  assert.match(app, /按周期额度结算/);
  assert.match(app, /上游按周期额度结算，未逐请求返回扣费/);
  assert.match(app, /剩余额度/);
});

test("the model status track never follows content, so exhausted rows stay aligned", () => {
  const css = fs.readFileSync(path.join(HERE, "..", "desktop", "styles.css"), "utf8");
  const block = css.slice(css.indexOf(".model-head, .model-row"), css.indexOf(".model-head > :last-child"));
  assert.doesNotMatch(block, /max-content/,
    "each row is its own grid: max-content widened only the exhausted rows");
  assert.match(block, /minmax\(150px, 1\.05fr\)/);
  assert.match(css, /\.model-status small \{/);
  // The recovery time is a second line, not one long status string.
  assert.match(app, /status\.hint \? `<small>/);
});

test("the model list carries a per-model add switch and only added models are served", () => {
  const html = fs.readFileSync(path.join(HERE, "..", "desktop", "index.html"), "utf8");
  const css = fs.readFileSync(path.join(HERE, "..", "desktop", "styles.css"), "utf8");
  assert.match(html, /给 Agent 用/);
  assert.match(html, /models-hint/);
  assert.match(html, /只有打开开关的模型才会出现在 Agent 的模型列表中/);
  assert.match(css, /\.model-switch input:checked \+ span/);
  // The renderer renders a checkbox per row and wires its change to the gate.
  assert.match(app, /data-model-add/);
  assert.match(app, /window\.lane\.setModel/);
  // The page renders the full catalogue, and every switch starts unchecked
  // until the model is added.
  assert.match(app, /gate\?\.enabledIds/);
});

test("account masking reaches the route and health cards too", () => {
  assert.match(app, /function renderAccountIdentity\(\)/);
  assert.match(app, /const shown = state\.accountMasked \? maskName\(account\) : account/);
  // The PROVIDER node names the account it is describing (the first one
  // switched into the pool unless another is picked), and masking applies to
  // that name as much as to the account list's.
  assert.match(app, /const nameOf = \(item\) => \(state\.accountMasked \? maskName\(item\.label\) : item\.label\)/);
  assert.match(app, /\$\("#account-name"\)\.textContent = view \? nameOf\(view\) : \(shown \|\| "上游账号"\)/);
  assert.match(app, /\$\("#health-account"\)\.textContent = shown/);
  assert.match(app, /renderAccounts\(\);\s*renderAccountIdentity\(\)/);
});

test("the ZCode switch does not ask for a restart the client does not need", () => {
  // ZCode 3.14 on re-reads provider_config.json every second while it runs, so
  // a connect is already live. The chip used to say "请重启客户端", which was
  // wrong for every user on a current build.
  assert.match(app, /"ZCode 已接入"/);
  assert.doesNotMatch(app, /ZCode 已接入，请重启/);
});

test("the run-now check-in action is quiet chrome, not a second primary button", () => {
  const css = fs.readFileSync(path.join(HERE, "..", "desktop", "styles.css"), "utf8");
  const block = css.slice(css.indexOf(".checkin-now {"), css.indexOf(".checkin-now[disabled]"));
  // It sits in a bar of quiet chrome; a raised surface there read as a button
  // dropped in from another design. The pill tint is what marks the action.
  assert.match(block, /background: transparent/);
  assert.match(block, /border-color: transparent/);
  assert.match(block, /border-radius: 999px/);
  assert.match(block, /\.checkin-now:hover:not\(\[disabled\]\)[\s\S]*?background: var\(--green-bg\)/);
  // The override must come after .mini, or the base button wins on order.
  assert.ok(css.indexOf(".checkin-now {") > css.indexOf(".mini {"), "the override follows .mini");
});

test("the settings page carries the model-fallback switch, wired to the setting", () => {
  // magpie's allow_fallbacks: a request goes on to another model of the same
  // provider when the one it asked for has used up its work allowance, unless
  // the user turns that off. The switch must say what it does, be read from
  // the gateway's settings, and write the one key the data plane reads.
  const row = html.slice(html.indexOf('id="model-fallback"') - 600, html.indexOf('id="model-fallback"') + 80);
  assert.match(row, /额度耗尽时切换模型/);
  assert.match(row, /同供应商/);
  assert.match(row, /默认开启/);
  assert.match(app, /fallbackBox\.checked = settings\.modelFallback !== false/, "read once with the other switches");
  assert.match(app, /window\.lane\.redactSettings\(\{ modelFallback: wanted \}\)/, "written through the settings write");
  assert.match(app, /state\.modelFallbackPending/, "and not re-read while the user is flipping it");
});
