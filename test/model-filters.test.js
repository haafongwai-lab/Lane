import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  modelStatus, modelMatches, MODEL_CONTEXT_FLOOR
} from "../desktop/format.js";

/**
 * Two filters on the model page: a context floor (大于 900K) and a status
 * filter (免费可用). Both are pure decisions the renderer applies; the page's
 * DOM is covered by the wording test.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HTML = fs.readFileSync(path.join(HERE, "..", "desktop", "index.html"), "utf8");
const CSS = fs.readFileSync(path.join(HERE, "..", "desktop", "styles.css"), "utf8");
const MODELS = fs.readFileSync(path.join(HERE, "..", "desktop", "app", "models.js"), "utf8");

const ok = { text: "可用", tone: "" };

test("the context filter keeps only models above 900K", () => {
  assert.equal(MODEL_CONTEXT_FLOOR, 900_000);
  const big = { id: "a", context: 1_000_000 };
  const exactly = { id: "b", context: 900_000 };
  const small = { id: "c", context: 256_000 };
  assert.equal(modelMatches(big, ok, { context: "900k" }), true);
  assert.equal(modelMatches({ id: "d", context: 960_000 }, ok, { context: "900k" }), true,
    "a 960K model is above the floor");
  assert.equal(modelMatches({ id: "e", context: 981_504 }, ok, { context: "900k" }), true);
  assert.equal(modelMatches(exactly, ok, { context: "900k" }), false,
    "the label says 大于 900K, so exactly 900K does not pass");
  assert.equal(modelMatches(small, ok, { context: "900k" }), false);
  assert.equal(modelMatches(small, ok, { context: "all" }), true, "no filter keeps everything");
});

test("a model with an unknown context never passes the 900K filter", () => {
  // Treating a missing window as huge would put models nobody measured into
  // the "big context" list, which is worse than leaving them out.
  assert.equal(modelMatches({ id: "unknown" }, ok, { context: "900k" }), false);
  assert.equal(modelMatches({ id: "zero", context: 0 }, ok, { context: "900k" }), false);
});

test("the free filter keeps usable models and drops subscription-locked ones", () => {
  const locked = modelStatus({ id: "glm-5.4", needsSubscription: true }, null);
  const free = modelStatus({ id: "glm-5.3" }, null);
  assert.equal(locked.text, "需订阅");
  assert.equal(locked.tone, "locked");
  assert.equal(modelMatches({ id: "glm-5.4", needsSubscription: true }, locked, { state: "free" }), false);
  assert.equal(modelMatches({ id: "glm-5.3" }, free, { state: "free" }), true);
});

test("an exhausted free model is not offered as usable either", () => {
  const allowance = {
    freeModels: ["free-model"],
    refusedModels: { "free-model": "2026-11-26T00:00:00.000Z" }
  };
  const status = modelStatus({ id: "free-model", free: true }, allowance);
  assert.equal(status.text, "额度用尽");
  assert.equal(modelMatches({ id: "free-model", free: true }, status, { state: "free" }), false);
});

test("the subscription flag outranks an exhausted allowance", () => {
  // Subscribing is the only thing that makes the model reachable; saying
  // "额度用尽" beside it would imply waiting fixes it.
  const allowance = { freeModels: ["m"], refusedModels: { m: "2026-11-26T00:00:00.000Z" } };
  const status = modelStatus({ id: "m", free: true, needsSubscription: true }, allowance);
  assert.equal(status.text, "需订阅");
});

test("search and the two filters compose", () => {
  const model = { id: "trae:qwen4-max", name: "Qwen4 Max", context: 1_000_000, needsSubscription: true };
  const status = modelStatus(model, null);
  assert.equal(modelMatches(model, status, { search: "qwen", context: "900k" }), true);
  assert.equal(modelMatches(model, status, { search: "qwen", context: "900k", state: "free" }), false,
    "the right model still fails the free filter");
  assert.equal(modelMatches(model, status, { search: "deepseek", context: "900k" }), false);
});

test("the upstream filter keeps only one provider's models", () => {
  const wb = { id: "hy4flash", provider: "workbuddy" };
  const tr = { id: "trae:glm-5.3", provider: "trae" };
  assert.equal(modelMatches(wb, ok, { provider: "workbuddy" }), true);
  assert.equal(modelMatches(tr, ok, { provider: "workbuddy" }), false);
  assert.equal(modelMatches(tr, ok, { provider: "trae" }), true);
  assert.equal(modelMatches(wb, ok, { provider: "all" }), true);
  // A catalogue written before `provider` existed still filters on owned_by.
  assert.equal(modelMatches({ id: "old", owned_by: "qoder" }, ok, { provider: "qoder" }), true);
});

test("both column headers carry a filter control", () => {
  assert.match(HTML, /id="model-provider-filter"/);
  assert.match(HTML, /id="model-context-filter"/);
  assert.match(HTML, /data-value="900k"[^>]*>大于 900K</);
  assert.match(HTML, /id="model-status-filter"/);
  assert.match(HTML, /data-value="free"[^>]*>免费可用</);
  // Lane's own menu, never a native select: the camera page's rule is that a
  // native OS dropdown clashes with every other menu on the page.
  assert.doesNotMatch(HTML, /<select/, "no native select anywhere");
  assert.match(HTML, /class="model-head-filter dsh-select"/);
  // The header must keep its six tracks: a filter lives inside a column, it
  // does not add one.
  const head = HTML.slice(HTML.indexOf('<div class="model-head">'), HTML.indexOf('<div id="model-list">'));
  assert.equal((head.match(/class="model-head-filter dsh-select"/g) || []).length, 3);
});

test("the upstream filter uses the same menu as 添加账号", () => {
  const menu = HTML.slice(
    HTML.indexOf('id="model-provider-menu"'),
    HTML.indexOf("</div>", HTML.indexOf('data-value="raccoon" aria-checked="false"'))
  );
  // Same .add-menu shell, same icon + name + note rows as the account picker.
  assert.match(HTML, /class="add-menu" id="model-provider-menu"/);
  for (const provider of ["workbuddy", "trae", "qoder", "codearts", "kiro", "agy-cli", "raccoon"]) {
    assert.match(menu, new RegExp(`data-value="${provider}"`));
  }
  assert.match(menu, /assets\/workbuddy-official\.svg/);
  assert.match(menu, /assets\/trae-official-256\.png/);
  assert.match(menu, /assets\/qoder-official-256\.png/);
  assert.match(menu, /assets\/codearts-official\.svg/);
  assert.match(menu, /assets\/kiro-official\.svg/);
  assert.match(menu, /assets\/agy-cli-official-256\.png/);
  // Raccoon's row carries the vendor's own mark, not a letter or a plate.
  assert.match(menu, /assets\/raccoon-official\.svg/);
  assert.equal((menu.match(/<small>/g) || []).length, 8, "全部上游 plus one note per provider");
  // 全部上游 is a plain label with no mark of its own; only the five upstreams
  // carry an icon.
  const all = menu.slice(menu.indexOf('data-value="all"'), menu.indexOf("</button>"));
  assert.doesNotMatch(all, /<img|<i\b/, "全部上游 has no icon");
});

test("the 900K context and 免费可用 filters are on by default", () => {
  const context = HTML.slice(HTML.indexOf('id="model-context-filter"'), HTML.indexOf('id="model-status-filter"'));
  assert.match(context, /data-value="900k"/);
  assert.match(context, /上下文：大于 900K/);
  assert.match(context, /data-value="900k" aria-checked="true"/);
  const status = HTML.slice(HTML.indexOf('id="model-status-filter"'), HTML.indexOf("给 Agent 用"));
  assert.match(status, /data-value="free"/);
  assert.match(status, /状态：免费可用/);
  assert.match(status, /data-value="free" aria-checked="true"/);
  // The renderer's fallbacks agree with the markup, so a snapshot rendered
  // before the menus paint is not briefly unfiltered.
  assert.match(MODELS, /#model-context-filter"\)\?\.dataset\.value \|\| "900k"/);
  assert.match(MODELS, /#model-status-filter"\)\?\.dataset\.value \|\| "free"/);
});

test("WorkBuddy tier badges are drawn beside the model name", () => {
  // The config's modelTiers badge is an access label, not a status verdict:
  // it belongs with the name, and a model without one draws nothing.
  assert.match(MODELS, /const tier = model\.tier\?\.text/);
  assert.match(MODELS, /class="model-tier \$\{esc\(model\.tier\.tone \|\| "priority"\)\}"/);
  assert.match(MODELS, /data-tip="\$\{esc\(model\.tier\.tip\)\}"/);
  assert.match(MODELS, /\$\{tier\}<\/div>/);
  // A long name ellipsises without hiding the badge behind it.
  assert.match(MODELS, /<span class="model-label">\$\{esc\(model\.name \|\| model\.id\)\}<\/span>/);
  assert.match(CSS, /\.model-name \{[^}]*display: flex/);
  assert.match(CSS, /\.model-name \.model-label \{[^}]*text-overflow: ellipsis/);
  assert.match(CSS, /\.model-tier \{[^}]*flex: none/);
  assert.match(CSS, /\.model-tier\.priority \{[^}]*--green-bg/);
  assert.match(CSS, /\.model-tier\.pro \{/);
  assert.match(CSS, /:root\[data-theme="dark"\] \.model-tier\.pro/);
});

test("an open filter menu is not clipped by the panel", () => {
  // The panel clips rows to its rounded corners; that same clip cut the
  // 全部上游 menu at the last row in a short window. The clip is lifted while
  // a menu is open, and a menu with no room below opens upward.
  assert.match(CSS, /\.models-panel\.menus-open \{ overflow: visible; \}/);
  assert.match(CSS, /\.model-head-filter \.add-menu\.above/);
  assert.match(MODELS, /syncMenuOverflow\(\)/);
  assert.match(MODELS, /classList\.toggle\("menus-open"/);
  assert.match(MODELS, /classList\.add\("above"\)/);
});

test("the page re-renders from the controls, not from a stale copy", () => {
  assert.match(MODELS, /#model-context-filter/);
  assert.match(MODELS, /#model-status-filter/);
  assert.match(MODELS, /dataset\.value/);
  assert.match(MODELS, /paintFilter\(spec\)/);
  assert.match(MODELS, /modelMatches\(model, status/);
  assert.match(MODELS, /没有符合当前筛选条件的模型/);
  assert.match(CSS, /\.model-head-filter \.dsh-select-trigger/);
  // The caret must sit beside its label, not at the far edge of the column:
  // the base trigger spreads with space-between, which floated the arrow away
  // from the text.
  const trigger = CSS.slice(
    CSS.indexOf(".model-head-filter .dsh-select-trigger"),
    CSS.indexOf(".model-head-filter .dsh-select-trigger:hover")
  );
  assert.match(trigger, /width: auto/);
  assert.match(trigger, /justify-content: flex-start/);
});
