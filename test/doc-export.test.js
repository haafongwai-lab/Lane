import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { crc32, zip, readBlocks, toHtml, toDocx, toXlsx, DOC_FORMATS } from "../src/doc-export.js";

/**
 * The document exporter: a hand-rolled ZIP writer plus three minimal OOXML /
 * HTML builders. Nothing here may ship a library, so the tests pin the parts a
 * library would otherwise guarantee — the archive framing, the CRC, and the
 * XML escaping that keeps a stray & from corrupting the file.
 */

/** Read a ZIP back into [name, content] pairs (the same walk the probe used). */
function unzip(buf) {
  const out = [];
  let at = 0;
  while (at + 30 <= buf.length && buf.readUInt32LE(at) === 0x04034b50) {
    const method = buf.readUInt16LE(at + 8);
    const csize = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const extra = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString("utf8");
    const body = buf.subarray(at + 30 + nameLen + extra, at + 30 + nameLen + extra + csize);
    out.push([name, (method === 8 ? zlib.inflateRawSync(body) : body).toString("utf8")]);
    at += 30 + nameLen + extra + csize;
  }
  return out;
}

test("the CRC matches the canonical vector", () => {
  // IEEE 802.3 check value; a wrong table silently corrupts every archive.
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
});

test("the archive round-trips names and UTF-8 content", () => {
  const entries = unzip(zip([["a.txt", "hello"], ["b/c.txt", "世界"]]));
  assert.deepEqual(entries, [["a.txt", "hello"], ["b/c.txt", "世界"]]);
});

test("markdown becomes blocks: headings, lists, tables, code, quotes", () => {
  const blocks = readBlocks([
    "# 标题", "", "段落一。", "", "| a | b |", "|---|---|", "| 1 | 2 |", "",
    "- 项目", "", "```js", "const x = 1;", "```", "", "> 引用"
  ].join("\n"));
  assert.deepEqual(blocks.map((b) => b.type), ["heading", "paragraph", "table", "list", "code", "quote"]);
  assert.equal(blocks[2].head.length, 2);
  assert.equal(blocks[2].rows[0][1], "2");
  assert.equal(blocks[4].lang, "js");
});

test("the printable page escapes model markup instead of executing it", () => {
  const html = toHtml('<script>alert(1)</script> & "quoted"');
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&amp;/);
  assert.match(html, /lang="zh-CN"/);
});

test("the Word archive carries the OOXML parts Word requires", () => {
  const parts = new Map(unzip(toDocx("# 标题\n\n正文 & 特殊 <符号>")));
  for (const name of ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml"]) {
    assert.ok(parts.has(name), name);
  }
  const document = parts.get("word/document.xml");
  assert.match(document, /<w:body>/);
  // Escaping is what keeps a bare & from corrupting the part.
  assert.match(document, /&amp;/);
  assert.match(document, /&lt;符号&gt;/);
  assert.doesNotMatch(document, /<符号>/);
});

test("the Excel workbook turns each table into a sheet", () => {
  const parts = new Map(unzip(toXlsx("| a | b |\n|---|---|\n| 1 | 2 |\n\n| c |\n|---|\n| 3 |")));
  assert.ok(parts.has("xl/workbook.xml"));
  assert.ok(parts.has("xl/worksheets/sheet1.xml"));
  assert.ok(parts.has("xl/worksheets/sheet2.xml"), "a second table gets its own sheet");
  assert.match(parts.get("xl/workbook.xml"), /<sheet name="表 1"/);
  assert.match(parts.get("xl/worksheets/sheet1.xml"), /<t xml:space="preserve">a<\/t>/);
});

test("a numeric cell is written as a number, not as text", () => {
  // The header branch used to be the only path that could write <v>, and it
  // was never taken, so 42 landed as an inline string a spreadsheet cannot
  // sum or sort. A decimal string becomes a number too; an identifier that
  // only looks numeric ("007") and a formatted figure ("1.20") stay text.
  const parts = new Map(unzip(toXlsx("| 名称 | 数量 |\n|---|---|\n| 苹果 | 42 |\n| 编号 | 007 |")));
  const sheet = parts.get("xl/worksheets/sheet1.xml");
  assert.match(sheet, /<c r="B2"><v>42<\/v><\/c>/, "42 is a numeric cell");
  assert.match(sheet, /<c r="A2" t="inlineStr">/, "a label stays text");
  assert.match(sheet, /<c r="B3" t="inlineStr">/, "007 keeps its leading zeros");
});

test("control characters are stripped so Word does not call the file corrupt", () => {
  const parts = new Map(unzip(toDocx("正文\u0000含有\u0008控制字符")));
  const document = parts.get("word/document.xml");
  assert.doesNotMatch(document, /\u0000|\u0008/, "no bare NUL or backspace survives");
  assert.match(document, /正文含有控制字符/);
});

test("an answer without a table still yields one openable sheet", () => {
  const parts = new Map(unzip(toXlsx("只是一段文字\n第二行")));
  assert.ok(parts.has("xl/worksheets/sheet1.xml"));
  assert.match(parts.get("xl/worksheets/sheet1.xml"), /只是一段文字/);
});

test("the five advertised formats are the five writers here", () => {
  assert.deepEqual(Object.keys(DOC_FORMATS), ["markdown", "pdf", "docx", "xlsx", "pptx"]);
  for (const spec of Object.values(DOC_FORMATS)) {
    assert.ok(spec.ext && spec.filter && spec.label, "every format names its extension and filter");
  }
});
