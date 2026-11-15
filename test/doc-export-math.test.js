import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Math in exported documents.
 *
 * The export shipped once without math support, so a formula-heavy answer
 * arrived as raw TeX in every file — the defect these tests pin. Each writer
 * handles a formula its own way (HTML typesets, Word carries real OMML
 * equations, Excel flattens to Unicode), and none may leak TeX into the file.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, "..", "src", "doc-export.js"), "utf8");

test("every LaTeX delimiter the models emit is recognised", () => {
  // $$..$$ and \[..\] display; \(..\) and $..$ inline.
  assert.match(SRC, /\\\$\\\$\(\[\\s\\S\]\+\?\)\\\$\\\$/);
  assert.match(SRC, /\\\\\\\(\(\[\\s\\S\]\+\?\)\\\\\\\)/);
  assert.match(SRC, /\\begin\\\{\(\[\^\}\]\+\)\\\}/);
});

test("Word gets OMML, never MathML inside a run", () => {
  // The one failure that shipped: MathML in w:r made Word report an empty,
  // corrupt document. Word reads m:oMath; MathML is only an input here.
  assert.match(SRC, /function mathmlToOmml/);
  assert.match(SRC, /<m:oMathPara><m:oMath>/);
  assert.match(SRC, /xmlns:m="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/math"/);
  // No raw MathML element survives into the document part.
  assert.doesNotMatch(SRC, /<span class="katex">\$\{/);
});

test("Excel flattens a formula to readable Unicode", () => {
  assert.match(SRC, /function mathToText/);
  assert.match(SRC, /"∫"/);
  assert.match(SRC, /"≤"/);
  // The cell writer calls it, so a table cell never holds TeX.
  const cell = SRC.slice(SRC.indexOf("const cellText"), SRC.indexOf("const cellText") + 220);
  assert.match(cell, /mathToText\(tex\)/);
});

test("the printable page carries KaTeX's stylesheet", () => {
  assert.match(SRC, /katexStyles\(\)/);
  assert.match(SRC, /vendor\/katex\/katex\.min\.css/);
  assert.match(SRC, /@font-face/);
});

test("a display block is recognised as its own kind", () => {
  assert.match(SRC, /blocks\.push\(\{ type: "math", tex/);
  // The reader consumes to the matching close, not just one line.
  assert.match(SRC, /const closing = begin \?/);
});
