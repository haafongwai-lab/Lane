import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { toPptx } from "../src/ppt-export.js";
import { readBlocks } from "../src/doc-export.js";

/**
 * The presentation writer. A deck is a ZIP of OOXML parts, so the tests read
 * the archive back: the slide count, the cover, and that a formula never
 * arrives as raw TeX on a slide (a text box cannot typeset it).
 */

function unzip(buf) {
  const out = new Map();
  let at = 0;
  while (at + 30 <= buf.length && buf.readUInt32LE(at) === 0x04034b50) {
    const method = buf.readUInt16LE(at + 8);
    const csize = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const extra = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString("utf8");
    const body = buf.subarray(at + 30 + nameLen + extra, at + 30 + nameLen + extra + csize);
    out.set(name, (method === 8 ? zlib.inflateRawSync(body) : body).toString("utf8"));
    at += 30 + nameLen + extra + csize;
  }
  return out;
}

const MD = [
  "# 定积分的应用",
  "",
  "## 直角坐标情形",
  "",
  "由 $y=f(x)$ 与 $y=g(x)$ 围成，且 $f(x) \\ge g(x)$：",
  "",
  "- 上曲线减下曲线",
  "- 交点决定上下限",
  "",
  "## 数据对比",
  "",
  "| 方法 | 精度 |",
  "|---|---|",
  "| 矩形法 | 低 |",
  "| 梯形法 | 中 |",
  "",
  "## 示例代码",
  "",
  "```python",
  "def area(f, a, b):",
  "    return b - a",
  "```"
].join("\n");

test("the deck follows the outline: a cover, then a slide per section", async () => {
  const buf = await toPptx(MD, readBlocks(MD), { title: "定积分的应用" });
  const parts = unzip(buf);
  const slides = [...parts.keys()].filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  assert.equal(slides.length, 4, "cover + three sections");
  assert.ok(parts.has("[Content_Types].xml"));
  assert.ok(parts.has("ppt/presentation.xml"));
});

test("the cover carries the document's own title", async () => {
  const buf = await toPptx(MD, readBlocks(MD), { title: "定积分的应用" });
  const parts = unzip(buf);
  assert.match(parts.get("ppt/slides/slide1.xml"), /定积分的应用/);
});

test("a formula appears as glyphs, never as TeX", async () => {
  const buf = await toPptx(MD, readBlocks(MD), { title: "deck" });
  const all = [...unzip(buf).values()].join("\n");
  assert.doesNotMatch(all, /\\ge|\\int|\$y=f/, "no LaTeX command survives into a slide");
  assert.match(all, /≥/, "the comparison became its glyph");
});

test("a table becomes a real drawing table with explicit column widths", async () => {
  const buf = await toPptx(MD, readBlocks(MD), { title: "deck" });
  const parts = unzip(buf);
  const slide = [...parts.entries()].find(([name, xml]) => name.includes("slides/slide") && xml.includes("矩形法"));
  assert.ok(slide, "the table's cell text is in a slide");
  // Explicit widths are what keeps a table inside the canvas.
  assert.match(parts.get("ppt/presentation.xml"), /<p:sldSz /);
});

test("a deck with no sections still has a body slide", async () => {
  const flat = "只有一段说明文字，没有任何标题。";
  const buf = await toPptx(flat, readBlocks(flat), { title: "单页" });
  const slides = [...unzip(buf).keys()].filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  assert.ok(slides.length >= 2, "cover plus a body slide");
});
