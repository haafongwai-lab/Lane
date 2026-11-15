import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rendererSource } from "./renderer-source.js";

/**
 * How an answer is shown.
 *
 * The model writes Markdown; the panel renders it — headings, lists, code,
 * emphasis — instead of showing raw asterisks. Rendering is building nodes, not
 * injecting HTML, so a model that writes markup cannot become markup.
 *
 * A tool call is a one-line status ("正在调用「… MCP」…") above the composer,
 * never a transcript entry. And the MCP count badge centres its digit.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.join(HERE, "..", rel), "utf8");
const APP = rendererSource();
const HTML = read("desktop/index.html");
const CSS = read("desktop/styles.css");
const MAIN = read("desktop/main.js");

test("answers are rendered from Markdown", () => {
  assert.match(APP, /function renderMarkdown\(/);
  assert.match(APP, /function chatInline\(/);
  assert.match(APP, /document\.createElement\("pre"\)/);
  assert.match(APP, /document\.createElement\("code"\)/);
  assert.match(APP, /function chatList\(/);
  assert.match(APP, /document\.createElement\(ordered \? "ol" : "ul"\)/);
  assert.match(APP, /chatPaint\(answer, streamed\)/);
  assert.match(APP, /chatPaint\(answer, final, true\)/);
});

test("rendering never trusts model HTML", () => {
  // Text runs become text nodes; the only innerHTML in the chat module is the
  // empty-state copy, never model output.
  assert.match(APP, /document\.createTextNode/);
  const from = APP.indexOf("function chatInline(");
  const to = APP.indexOf("// ---- MCP picker");
  const region = APP.slice(from, to);
  assert.equal(/\.innerHTML\s*=/.test(region), false, "no innerHTML with model text");
  assert.equal(/\binsertAdjacentHTML\b/.test(region), false);
});

test("a tool call is a transient status line, not a transcript entry", () => {
  assert.equal(/chatToolLine/.test(APP), false, "the transcript line is gone");
  assert.match(APP, /function chatToolStatus\(/);
  assert.match(APP, /正在调用「\$\{server\} MCP」…/);
  assert.match(HTML, /id="chat-tool-status"/);
  assert.match(CSS, /\.chat-tool-status \{/);
  // The source rides on the event, and a local tool is named as Lane rather
  // than as an MCP server: 「Lane 本地 MCP」 must never appear.
  assert.match(MAIN, /const where = localTool \? "Lane 本地"/);
  assert.match(MAIN, /server: where/);
  assert.match(APP, /server === "Lane 本地" \? `正在读取 Lane 状态/);
});

test("the 工具 trigger carries no count chip", () => {
  // The badge was removed on request: the trigger is a bare label.
  assert.equal(/chat-mcp-count/.test(HTML), false);
  assert.equal(/chat-mcp-count/.test(CSS), false);
  assert.match(HTML, /id="chat-mcp-button"[\s\S]{0,120}<span>工具<\/span>/);
});


test("the typography matches DSH's markdown surface", () => {
  // Read from DSH's own stylesheet: base 14px/24px, h1 21px/30px, h2 19/28,
  // h3 18/26, h4 14/24, 16px block gaps, 18px list indent.
  assert.match(CSS, /font: 14px\/24px var\(--font-sans\)/);
  assert.match(CSS, /\.chat-text h1 \{ font: 700 21px\/30px/);
  assert.match(CSS, /\.chat-text h2 \{ font: 700 19px\/28px/);
  assert.match(CSS, /\.chat-text h3 \{ font: 700 18px\/26px/);
  assert.match(CSS, /\.chat-text p \{ margin: 16px 0; \}/);
  assert.match(CSS, /\.chat-text :where\(ul,ol\) \{ margin: 16px 0; padding-left: 18px; \}/);
  assert.match(CSS, /\.chat-text hr \{[^}]*height: \.5px/);
  assert.match(CSS, /text-decoration: underline dotted/);
});

test("headings keep their real level instead of being shifted down two", () => {
  // The old renderer mapped # to h3 to dodge the page's own h1; DSH uses h1-h6
  // directly and the scoped CSS keeps them from inheriting the page heading.
  assert.match(APP, /document\.createElement\(`h\$\{head\[1\]\.length\}`\)/);
  assert.equal(/head\[1\]\.length \+ 2/.test(APP), false);
});

test("code blocks are header'd cards with a copy button, like DSH's", () => {
  assert.match(APP, /function chatCodeCard\(/);
  assert.match(APP, /chat-code-head/);
  assert.match(APP, /chat-code-copy/);
  assert.match(APP, /navigator\.clipboard\.writeText\(/);
  assert.match(CSS, /\.chat-code \{[\s\S]*?border-radius: 16px/);
  assert.match(CSS, /\.chat-code pre \{[\s\S]*?font: 11px\/19px/);
  assert.match(CSS, /\.chat-text :not\(pre\) > code \{[\s\S]*?border-radius: 8px/);
});

test("tables and task lists render, not the raw pipes and brackets", () => {
  assert.match(APP, /function chatTable\(/);
  assert.match(APP, /CHAT_TABLE_SEP/);
  assert.match(CSS, /\.chat-text th \{/);
  assert.match(CSS, /\.chat-text td \{/);
  assert.match(APP, /box\.type = "checkbox"/);
});

test("the DSH palette has its own dark-theme values", () => {
  assert.match(CSS, /:root\[data-theme="dark"\] \.chat-msg\.assistant \.chat-text \{/);
  assert.match(CSS, /--md-code-bg: #1b1d21/);
});

test("math segments become KaTeX placeholders, and code is never typeset", () => {
  const MD = read("desktop/app/markdown.js");
  // The renderer ships both shapes: $...$ inline and $$...$$ block.
  assert.match(MD, /export function chatMathInline/);
  assert.match(MD, /export function chatMathBlock/);
  // KaTeX is vendored and loaded lazily; its output is the one trusted HTML,
  // and it comes from the library, never from the model.
  assert.match(MD, /vendor\/katex\/katex\.mjs/);
  assert.match(MD, /host\.innerHTML = katex\.renderToString/);
  // In chatInline the code token is tested before the math token, so $ inside
  // `...` stays literal text.
  const inline = MD.slice(MD.indexOf("export function chatInline"), MD.indexOf("export function chatList"));
  assert.ok(inline.indexOf("if (m[1])") < inline.indexOf("chatMathHost"),
    "the code token wins over the math token");
  // The block pass runs before paragraphs, so a multi-line $$ block is whole.
  assert.match(MD, /root\.append\(chatMathBlock\(/);
  void read;
});

test("mermaid blocks carry a 图表 toggle rendered strictly, on demand", () => {
  const MD = read("desktop/app/markdown.js");
  // The bundle loads as a classic script (its top-level `var` must land on
  // window for the companion globals to resolve — an ES import would scope it),
  // and src resolves against index.html: one ../ reaches the repo root.
  assert.match(MD, /script\.src = "\.\.\/vendor\/mermaid\/mermaid\.js"/);
  assert.doesNotMatch(MD, /script\.src = "\.\.\/\.\.\/vendor/);
  assert.match(MD, /dataset\.mermaidToggle/);
  assert.match(MD, /securityLevel: "strict"/);
  // A broken diagram reports itself; the raw source is never blanked.
  assert.match(MD, /图表渲染失败/);
  // Mermaid's own SVG comes in through DOMParser, not innerHTML.
  assert.match(MD, /DOMParser\(\)\.parseFromString\(svg, "image\/svg\+xml"\)/);
});

test("the LaTeX conventions \\(..\\) and \\[..\\] are math too", () => {
  const MD = read("desktop/app/markdown.js");
  // \( \) inline sits right behind the code token in chatInline.
  assert.match(MD, /convention sits right behind the code token/);
  assert.match(MD, /chatMathHost\(m\[2\]\.slice\(2, -2\), false\)/);
  // \[ \] opens a display block at line level, one line or across.
  assert.match(MD, /display math in the LaTeX convention, one line or across/);
  // Bare display environments (cases/aligned/…) are block math until \end.
  assert.match(MD, /models also emit display environments bare/);
  // A formula KaTeX rejects stays visible as a styled chip, not prose.
  assert.match(MD, /classList\.add\("math-error"\)/);
});

test("the last paint of a turn typesets its own math", () => {
  // During streaming the next tick upgraded inserted placeholders; the turn's
  // final force-paint had no next tick and left formulas as raw TeX forever.
  const paint = APP.slice(APP.indexOf("function chatPaint"), APP.indexOf("export function chatSetBusy"));
  assert.match(paint, /live\.replaceChildren\(renderMarkdown\(tail\)\)/);
  assert.ok(paint.indexOf("upgradeMath();") > paint.indexOf("live.replaceChildren"),
    "every paint ends with a typeset pass over what it inserted");
});

test("CJK art blocks switch to the dual-width font", () => {
  const MD = read("desktop/app/markdown.js");
  // Art detection: CJK plus a box-drawing/arrow character turns on the
  // SimSun stack, whose ASCII is exactly half its CJK advance.
  assert.match(MD, /card\.classList\.add\("art"\)/);
  assert.match(CSS, /"SimSun", "NSimSun", monospace/);
});
