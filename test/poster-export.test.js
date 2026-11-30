import test from "node:test";
import assert from "node:assert/strict";
import { POSTER_SIZES, normalizePosterSpec, posterFileName, posterHtml } from "../src/poster-export.js";

/**
 * The cover renderer is a pure spec→HTML function, so everything except the
 * pixels is checkable here: validation (a bad field cannot break the page),
 * the size table, and the layout invariants that the first five samples broke —
 * the footer living in the flow, and the title keeping its own line breaks.
 */

test("a spec is validated: unknown layouts and sizes fall back, colours must be hex", () => {
  const spec = normalizePosterSpec({
    size: "billboard", layout: "chaotic", motif: "spiral",
    palette: { bg: "red", ink: "#123456", accent: "#ABCDEF", muted: "#fff", accent2: "rgb(1,2,3)" },
    title: "标题"
  });
  assert.equal(spec.size, "square", "unknown size falls back to the default");
  assert.equal(spec.layout, "bold");
  assert.equal(spec.motif, "diagonal");
  assert.equal(spec.palette.bg, "#0F1115", "a named colour is not a hex value");
  assert.equal(spec.palette.ink, "#123456");
  assert.equal(spec.palette.accent, "#ABCDEF");
  assert.equal(spec.palette.muted, "#B9BEC8", "3-digit hex is rejected, not expanded");
  assert.equal(spec.palette.accent2, "#8BC6A4");
});

test("text is clamped to lengths the layout can hold", () => {
  const spec = normalizePosterSpec({
    title: "长".repeat(200),
    subtitle: "副".repeat(400),
    kicker: "标".repeat(80),
    bullets: Array.from({ length: 9 }, (_, i) => `要点 ${i} ${"字".repeat(60)}`),
    footer: "页".repeat(200)
  });
  assert.equal(spec.title.length, 60);
  assert.equal(spec.subtitle.length, 120);
  assert.equal(spec.kicker.length, 24);
  assert.equal(spec.bullets.length, 4, "at most four bullets");
  assert.ok(spec.bullets.every((item) => item.length <= 42));
  assert.equal(spec.footer.length, 60);
});

test("an empty title still yields something to draw", () => {
  const spec = normalizePosterSpec({});
  assert.equal(spec.title, "Lane");
  assert.equal(spec.subtitle, "");
  assert.deepEqual(spec.bullets, []);
});

test("explicit line breaks in a title survive; runs of spaces do not", () => {
  const spec = normalizePosterSpec({ title: "  把模型接进\n\n  任何编辑器  " });
  assert.equal(spec.title, "把模型接进\n任何编辑器");
});

test("the page's copy and footer are both in the flex column, never both absolute", () => {
  const html = posterHtml({ title: "T" });
  // The overlap that shipped in the first samples: `.stack` and `.footer` each
  // measured from `bottom`, so a three-bullet layout put the footer on top of
  // the last bullet. The footer is now a flow item.
  assert.match(html, /\.canvas \{[^}]*display:flex; flex-direction:column/);
  assert.match(html, /\.footer \{[^}]*position:relative/);
  const footerRule = html.match(/\.footer \{[^}]*\}/)[0];
  assert.doesNotMatch(footerRule, /position:absolute|bottom:/);
});

test("each size renders at its own pixel dimensions", () => {
  for (const [key, size] of Object.entries(POSTER_SIZES)) {
    const html = posterHtml({ title: "T", size: key });
    assert.match(html, new RegExp(`width:${size.w}px; height:${size.h}px`), `${key} body size`);
    assert.match(html, new RegExp(`width:${size.w}px; height:${size.h}px`), `${key} canvas size`);
  }
});

test("the title carries a measured fitting pass", () => {
  const html = posterHtml({ title: "T", size: "square" });
  // A character-count guess put a single "关" on its own line; the fix measures
  // the rendered block against the canvas's line budget.
  assert.match(html, /getBoundingClientRect/);
  assert.match(html, new RegExp(`var maxLines = ${POSTER_SIZES.square.lines};`));
  assert.match(html, /document\.fonts\.ready/);
});

test("model text is escaped, so a title cannot inject markup", () => {
  const html = posterHtml({ title: '<img src=x onerror="alert(1)">', subtitle: "<script>" });
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>al/i);
  assert.match(html, /&lt;img src=x/);
  assert.match(html, /&lt;script&gt;/);
});

test("the palette reaches the page as concrete colours", () => {
  const html = posterHtml({
    title: "T",
    palette: { bg: "#010203", ink: "#040506", muted: "#070809", accent: "#0A0B0C", accent2: "#0D0E0F" }
  });
  for (const hex of ["#010203", "#040506", "#070809", "#0A0B0C", "#0D0E0F"]) {
    assert.ok(html.includes(hex), `${hex} is used by the page`);
  }
});

test("a saved poster is named after its title, without path characters", () => {
  assert.equal(posterFileName({ title: "Lane 本地 AI 网关" }), "Lane-本地-AI-网关.png");
  assert.equal(posterFileName({ title: 'a/b\\c:d*e?f"g<h>i|j' }), "a-b-c-d-e-f-g-h-i-j.png");
  assert.equal(posterFileName({ title: "" }), "Lane.png", "an empty title falls back to the default");
});

test("a saved poster name is also a legal Windows file name", () => {
  // CON.png is the console device, not a file; the save dialog cannot create it.
  assert.equal(posterFileName({ title: "CON" }), "_CON.png");
  assert.equal(posterFileName({ title: "aux" }), "_aux.png");
  assert.equal(posterFileName({ title: "a\u0000b" }), "ab.png", "control characters are stripped");
  assert.equal(posterFileName({ title: "x. " }), "x.png", "trailing dots/spaces are trimmed");
  assert.equal(posterFileName({ title: "..." }), "lane-cover.png", "an all-dots title falls back");
});
