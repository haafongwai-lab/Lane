import zlib from "node:zlib";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import katex from "../vendor/katex/katex.mjs";

/**
 * Document export for the chat panel: a Markdown answer becomes a Markdown
 * file, a printable HTML page (the main process turns it into a PDF), a Word
 * document, or an Excel workbook.
 *
 * Zero dependencies, deliberately. A .docx and an .xlsx are ZIP containers of
 * small XML files, and the ZIP writer below is the same shape as the tarball
 * reader the plugin store already keeps: a hand-rolled format, a handful of
 * entries, no library. PDFs are Electron's own printToPDF over the HTML this
 * module produces.
 */

// ---- a minimal ZIP writer -------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function dosDateTime(date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

/**
 * Builds a ZIP archive (STORE or DEFLATE per entry) from `[name, data]` pairs.
 * Only what the OOXML writers below need: no ZIP64, no encryption, no
 * directories — every file is stored flat with forward slashes, which is what
 * Word and Excel expect.
 */
export function zip(entries) {
  const { time, day } = dosDateTime();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, raw] of entries) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8");
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const deflated = zlib.deflateRawSync(data);
    // Emit whichever is smaller; STORE is valid and keeps tiny XML files
    // readable in a hex editor.
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);       // version needed
    local.writeUInt16LE(0x0800, 6);   // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, end]);
}

// ---- Markdown → blocks ----------------------------------------------------

// XML 1.0 forbids most C0 control characters outright: a bare NUL (or any of
// \u0001-\u0008, \u000B, \u000C, \u000E-\u001F) makes Word report the whole
// document corrupt. A chat answer can carry them (a pasted binary blob, a
// mangled tool result), so they are dropped before escaping. Tab, newline and
// carriage return stay — they are legal and meaningful in Word text.
const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

const escapeXml = (value) => String(value ?? "")
  .replace(XML_INVALID, "")
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");

/**
 * A deliberately small block reader: headings, paragraphs, fenced code,
 * bullet/numbered lists, tables and quotes. It mirrors the chat renderer's
 * own subset rather than importing a Markdown library — the input is a chat
 * answer, not arbitrary prose.
 */
// ---- math -----------------------------------------------------------------
//
// An answer's formulas arrive as LaTeX — $..$, $$..$$, \(..\), \[..\], or a
// bare \begin{..} environment. The chat renders them with KaTeX; the export
// must too, or the document arrives full of raw TeX (the exact defect this
// addition fixes). HTML/PDF typeset with KaTeX's HTML output; Word gets OMML
// (Word's own equation language — MathML inside a run makes Word declare the
// document corrupt); Excel gets readable Unicode, since a cell holds text.

const MATH_PATTERNS = [
  { pattern: /\$\$([\s\S]+?)\$\$/g, block: true },
  { pattern: /\\\[([\s\S]+?)\\\]/g, block: true },
  { pattern: /\\\(([\s\S]+?)\\\)/g, block: false },
  { pattern: /(?<!\$)\$(?!\$)([^$\n]+?)\$(?!\$)/g, block: false }
];

let katexCss = null;
function katexStyles() {
  if (katexCss !== null) return katexCss;
  try {
    const css = fs.readFileSync(fileURLToPath(new URL("../vendor/katex/katex.min.css", import.meta.url)), "utf8");
    // The webfonts are not embedded in a print snapshot: dropping @font-face
    // keeps the PDF small and the browser falls back to system math glyphs.
    katexCss = css.replace(/@font-face\{[^}]*\}/g, "");
  } catch {
    katexCss = "";
  }
  return katexCss;
}

function renderMath(tex, { block = false, output = "html" } = {}) {
  try {
    return katex.renderToString(String(tex).trim(), {
      displayMode: Boolean(block), throwOnError: false, output, strict: false
    });
  } catch {
    return null;
  }
}

/** Splits text into plain runs and math runs; each math run knows its side. */
function mathSegments(text) {
  const segments = [];
  let rest = String(text ?? "");
  let guard = 0;
  while (rest && guard < 200) {
    guard += 1;
    let best = null;
    for (const rule of MATH_PATTERNS) {
      rule.pattern.lastIndex = 0;
      const hit = rule.pattern.exec(rest);
      if (hit && (!best || hit.index < best.hit.index)) best = { hit, block: rule.block, pattern: rule.pattern };
    }
    if (!best) break;
    if (best.hit.index > 0) segments.push({ type: "text", text: rest.slice(0, best.hit.index) });
    segments.push({ type: "math", tex: best.hit[1], block: best.block });
    rest = rest.slice(best.hit.index + best.hit[0].length);
  }
  if (rest) segments.push({ type: "text", text: rest });
  return segments;
}

/** A formula as readable Unicode — the spreadsheet's only honest option. */
function mathToText(tex) {
  return String(tex)
    .replace(/\\int/g, "∫").replace(/\\sum/g, "∑").replace(/\\prod/g, "∏")
    .replace(/\\le/g, "≤").replace(/\\ge/g, "≥").replace(/\\approx/g, "≈").replace(/\\neq/g, "≠")
    .replace(/\\times/g, "×").replace(/\\cdot/g, "⋅").replace(/\\pm/g, "±").replace(/\\infty/g, "∞")
    .replace(/\\alpha/g, "α").replace(/\\beta/g, "β").replace(/\\gamma/g, "γ")
    .replace(/\\theta/g, "θ").replace(/\\lambda/g, "λ").replace(/\\mu/g, "μ")
    .replace(/\\pi/g, "π").replace(/\\sigma/g, "σ").replace(/\\phi/g, "φ").replace(/\\varphi/g, "φ")
    .replace(/\\psi/g, "ψ").replace(/\\omega/g, "ω")
    .replace(/\\big[glr]?\s*/g, "").replace(/\\(left|right)/g, "")
    .replace(/\\[,;:!]/g, " ").replace(/\\text\{([^}]*)\}/g, "$1")
    .replace(/\\[a-zA-Z]+/g, "").replace(/[{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ---- Word equations: MathML (what KaTeX emits) → OMML (what Word reads) ---
//
// Word does not read MathML inside a run — it calls the document corrupt. Its
// own equation language is OMML, the same tree in a different vocabulary, so
// the export translates what KaTeX emitted. No DOM exists in the main
// process, so this carries a ~30-line reader and a recursive writer.

const OMML_NS = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';

function ommlText(text, { italic = false } = {}) {
  if (!text) return "";
  const props = italic ? '<m:rPr><m:sty m:val="i"/></m:rPr>' : "";
  return `<m:r>${props}<m:t xml:space="preserve">${escapeXml(text)}</m:t></m:r>`;
}

/** Parses well-formed XML/HTML-ish markup into {tag, attrs, kids}. */
function parseTags(markup) {
  const root = { tag: "#root", attrs: {}, kids: [], text: "" };
  const stack = [root];
  const tokens = String(markup).match(/<[^>]*>|[^<]+/g) || [];
  const unescape = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  for (const token of tokens) {
    if (token.startsWith("</")) { if (stack.length > 1) stack.pop(); continue; }
    if (token.startsWith("<")) {
      const selfClosing = /\/>$/.test(token);
      const name = /^<([\w:-]+)/.exec(token)?.[1] || "";
      const attrs = {};
      for (const m of token.matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[m[1]] = unescape(m[2]);
      const node = { tag: name, attrs, kids: [], text: "" };
      stack[stack.length - 1].kids.push(node);
      if (!selfClosing) stack.push(node);
      continue;
    }
    const text = unescape(token);
    const top = stack[stack.length - 1];
    if (!top) continue;
    // mrow/math/semantics collect kid nodes; the token elements collect text.
    if (["mi", "mn", "mo", "mtext", "ms"].includes(top.tag)) top.text += text;
    else if (text.trim()) top.kids.push({ tag: "#text", attrs: {}, kids: [], text });
  }
  return root;
}

const kidsMathml = (node) => (node?.kids || []).filter((kid) => kid.tag !== "#text");
const nodeText = (node) => (node ? (node.text || "") + kidsMathml(node).map(nodeText).join("") : "");

/** One MathML element → its OMML spelling. */
function toOmml(node) {
  if (!node || node.tag === "#text") return "";
  switch (node.tag) {
    case "math": case "semantics": case "mrow": case "mstyle": case "mpadded":
      return kidsMathml(node).map(toOmml).join("");
    case "mi": return ommlText(node.text, { italic: true });
    case "mn": case "mo": case "mtext": case "ms": return ommlText(nodeText(node));
    case "mspace": return '<m:r><m:t xml:space="preserve"> </m:t></m:r>';
    case "annotation": case "annotation-xml": return "";
    case "msup": {
      const [base, sup] = kidsMathml(node);
      return `<m:sSup><m:e>${toOmml(base)}</m:e><m:sup>${toOmml(sup)}</m:sup></m:sSup>`;
    }
    case "msub": {
      const [base, sub] = kidsMathml(node);
      return `<m:sSub><m:e>${toOmml(base)}</m:e><m:sub>${toOmml(sub)}</m:sub></m:sSub>`;
    }
    case "msubsup": {
      const [base, sub, sup] = kidsMathml(node);
      return `<m:sSubSup><m:e>${toOmml(base)}</m:e><m:sub>${toOmml(sub)}</m:sub><m:sup>${toOmml(sup)}</m:sup></m:sSubSup>`;
    }
    case "mfrac": {
      const [num, den] = kidsMathml(node);
      return `<m:f><m:num>${toOmml(num)}</m:num><m:den>${toOmml(den)}</m:den></m:f>`;
    }
    case "msqrt":
      return `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>${kidsMathml(node).map(toOmml).join("")}</m:e></m:rad>`;
    case "mroot": {
      const [base, deg] = kidsMathml(node);
      return `<m:rad><m:deg>${toOmml(deg)}</m:deg><m:e>${toOmml(base)}</m:e></m:rad>`;
    }
    case "mfenced": {
      const open = node.attrs.open ?? "(";
      const close = node.attrs.close ?? ")";
      return `<m:d><m:dPr><m:begChr m:val="${escapeXml(open)}"/><m:endChr m:val="${escapeXml(close)}"/></m:dPr><m:e>${kidsMathml(node).map(toOmml).join("")}</m:e></m:d>`;
    }
    case "mtable": {
      // Word reads an equation as one line; a matrix would need m:m, which
      // needs the column spec. Rows degrade to spaced runs.
      return kidsMathml(node).map((row) => kidsMathml(row).map(toOmml).join('<m:r><m:t xml:space="preserve">  </m:t></m:r>')).join("");
    }
    default:
      return kidsMathml(node).map(toOmml).join("") || ommlText(nodeText(node));
  }
}

/** KaTeX's MathML output → an OMML fragment (empty when nothing parsed). */
function mathmlToOmml(mathml) {
  const at = String(mathml || "").indexOf("<math");
  if (at < 0) return "";
  const parsed = parseTags(String(mathml).slice(at));
  const math = parsed.kids.find((kid) => kid.tag === "math");
  return math ? kidsMathml(math).map(toOmml).join("") : "";
}

/** Inline content for Word: plain text runs plus OMML equations. */
function wordInline(text) {
  const segments = mathSegments(text);
  if (!segments.some((seg) => seg.type === "math")) return ommlText(stripInline(text));
  return segments.map((seg) => {
    if (seg.type === "text") {
      const plain = stripInline(seg.text);
      return plain ? ommlText(plain) : "";
    }
    const mathml = renderMath(seg.tex, { block: seg.block, output: "mathml" });
    const omml = mathml ? mathmlToOmml(mathml) : "";
    return omml ? `<m:oMath ${OMML_NS}>${omml}</m:oMath>` : ommlText(mathToText(seg.tex));
  }).join("");
}

function stripInline(text) {
  return String(text ?? "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1");
}

export function readBlocks(markdown) {
  const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }

    const fence = /^\s*```([\w+-]*)/.exec(line);
    if (fence) {
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { code.push(lines[i]); i += 1; }
      i += 1;
      blocks.push({ type: "code", lang: fence[1] || "", text: code.join("\n") });
      continue;
    }

    // Display math: $$..$$ on its own, \[..\], or a bare \begin{..} env.
    const dollar = /^\s*\$\$/.exec(line);
    const bracket = /^\s*\\\[/.exec(line);
    const begin = /^\s*\\begin\{([^}]+)\}/.exec(line);
    if (dollar || bracket || begin) {
      const closing = begin ? `\\end{${begin[1]}}` : (dollar ? "$$" : "\\]");
      const opening = begin ? begin[0] : (dollar ? "$$" : "\\[");
      const buf = [line.trim().slice(opening.trim().length)];
      i += 1;
      let closed = buf[0].includes(closing);
      while (i < lines.length && !closed) {
        buf.push(lines[i]);
        closed = lines[i].includes(closing);
        i += 1;
      }
      // Trim whatever follows the closing marker, then the marker itself.
      let tex = buf.join("\n");
      const cut = tex.indexOf(closing);
      if (cut >= 0) tex = tex.slice(0, cut);
      blocks.push({ type: "math", tex: tex.trim(), block: true });
      continue;
    }

    const head = /^(#{1,6})\s+(.*)$/.exec(line);
    if (head) {
      blocks.push({ type: "heading", level: head[1].length, text: head[2].trim() });
      i += 1;
      continue;
    }

    // A pipe table: header row + |---| separator.
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?/.test(lines[i + 1])) {
      const cells = (row) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
      const head = cells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(cells(lines[i])); i += 1; }
      blocks.push({ type: "table", head, rows });
      continue;
    }

    const bullet = /^\s*([-*+])\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      const items = [];
      const asOrdered = Boolean(ordered);
      while (i < lines.length) {
        const hit = asOrdered ? /^\s*\d+[.)]\s+(.*)$/.exec(lines[i]) : /^\s*[-*+]\s+(.*)$/.exec(lines[i]);
        if (!hit) break;
        items.push(hit[1].trim());
        i += 1;
      }
      blocks.push({ type: "list", ordered: asOrdered, items });
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { quote.push(lines[i].replace(/^>\s?/, "")); i += 1; }
      blocks.push({ type: "quote", text: quote.join(" ") });
      continue;
    }

    const para = [line.trim()];
    i += 1;
    while (i < lines.length && lines[i].trim()
      && !/^\s*```/.test(lines[i]) && !/^#{1,6}\s+/.test(lines[i])
      && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]) && !/^>\s?/.test(lines[i])
      && !/^\s*\|/.test(lines[i])) {
      para.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ type: "paragraph", text: para.join(" ") });
  }
  return blocks;
}

// Inline spans for the printable page: bold, italic, code, links. Everything
// is escaped first, so a model writing markup produces text.
function inlineHtml(text) {
  // Math first: TeX carries * and _ that the emphasis rules below would eat.
  const segments = mathSegments(text);
  if (segments.some((seg) => seg.type === "math")) {
    return segments.map((seg) => (seg.type === "text"
      ? inlineHtml(seg.text)
      : (renderMath(seg.tex, { block: seg.block }) || escapeXml(seg.tex)))).join("");
  }
  let out = escapeXml(text);
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');
  return out;
}

/** The printable HTML page a PDF is made from, and the document's own preview. */
export function toHtml(markdown, { title = "Lane 文档" } = {}) {
  const parts = [];
  for (const block of readBlocks(markdown)) {
    if (block.type === "math") {
      const rendered = renderMath(block.tex, { block: true });
      parts.push(`<div class="math-block">${rendered || `<code>${escapeXml(block.tex)}</code>`}</div>`);
    } else if (block.type === "heading") parts.push(`<h${block.level}>${inlineHtml(block.text)}</h${block.level}>`);
    else if (block.type === "code") parts.push(`<pre><code data-lang="${escapeXml(block.lang)}">${escapeXml(block.text)}</code></pre>`);
    else if (block.type === "table") {
      const head = block.head.map((cell) => `<th>${inlineHtml(cell)}</th>`).join("");
      const body = block.rows.map((row) => `<tr>${row.map((cell) => `<td>${inlineHtml(cell)}</td>`).join("")}</tr>`).join("");
      parts.push(`<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`);
    } else if (block.type === "list") {
      const tag = block.ordered ? "ol" : "ul";
      parts.push(`<${tag}>${block.items.map((item) => `<li>${inlineHtml(item)}</li>`).join("")}</${tag}>`);
    } else if (block.type === "quote") parts.push(`<blockquote>${inlineHtml(block.text)}</blockquote>`);
    else parts.push(`<p>${inlineHtml(block.text)}</p>`);
  }
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeXml(title)}</title>
<style>
  @page { size: A4; margin: 18mm 16mm; }
  body { font: 14px/1.75 "Microsoft YaHei UI", "Segoe UI", sans-serif; color: #1a1a1a; margin: 0; }
  h1 { font-size: 26px; margin: 0 0 18px; } h2 { font-size: 20px; margin: 26px 0 10px; }
  h3 { font-size: 17px; margin: 22px 0 8px; } h4,h5,h6 { font-size: 15px; margin: 18px 0 6px; }
  p { margin: 0 0 12px; } ul,ol { margin: 0 0 12px; padding-left: 24px; } li { margin: 3px 0; }
  code { font: 12px/1.6 Consolas, monospace; background: #f3f3f2; padding: 1px 5px; border-radius: 4px; }
  pre { background: #f6f6f5; border: 1px solid #e8e8e6; border-radius: 8px; padding: 12px 14px; overflow: auto; }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; width: 100%; margin: 0 0 14px; font-size: 13px; }
  th,td { border: 1px solid #dcdcda; padding: 7px 10px; text-align: left; } th { background: #f4f4f2; }
  blockquote { margin: 0 0 12px; padding: 6px 14px; border-left: 3px solid #cfcfcc; color: #555; }
  a { color: #2d6f4a; }
  .katex-display { margin: 14px 0; overflow-x: auto; }
  ${katexStyles()}
</style></head><body>
${parts.join("\n")}
</body></html>`;
}

// ---- Word (.docx) ---------------------------------------------------------

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function runsOf(text, { bold = false, code = false } = {}) {
  // A paragraph's runs: the inline markers the chat renders are stripped here
  // rather than re-parsed into Word character runs — a document made of one
  // run per line is what a chat answer needs.
  const plain = String(text || "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1");
  const props = [];
  if (bold) props.push("<w:b/>");
  if (code) props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>');
  return `<w:r>${props.length ? `<w:rPr>${props.join("")}</w:rPr>` : ""}<w:t xml:space="preserve">${escapeXml(plain)}</w:t></w:r>`;
}

function paragraph(text, { style = "", bold = false } = {}) {
  // A heading or paragraph may carry inline formulas; wordInline turns them
  // into OMML and everything else into plain runs.
  const props = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : "";
  return `<w:p>${props}${bold ? ommlText(stripInline(text)) : wordInline(text)}</w:p>`;
}

export function toDocx(markdown) {
  const body = [];
  for (const block of readBlocks(markdown)) {
    if (block.type === "math") {
      const mathml = renderMath(block.tex, { block: true, output: "mathml" });
      const omml = mathml ? mathmlToOmml(mathml) : "";
      body.push(omml
        ? `<w:p><m:oMathPara><m:oMath>${omml}</m:oMath></m:oMathPara></w:p>`
        : `<w:p>${ommlText(mathToText(block.tex))}</w:p>`);
    } else if (block.type === "heading") body.push(paragraph(block.text, { style: `Heading${Math.min(block.level, 4)}` }));
    else if (block.type === "code") block.text.split("\n").forEach((line) => body.push(`<w:p>${runsOf(line, { code: true })}</w:p>`));
    else if (block.type === "list") {
      block.items.forEach((item, index) => body.push(`<w:p><w:pPr><w:ind w:left="360"/></w:pPr>${runsOf(`${block.ordered ? `${index + 1}. ` : "• "}${item}`)}</w:p>`));
    } else if (block.type === "quote") body.push(`<w:p><w:pPr><w:ind w:left="360"/><w:rPr><w:i/></w:rPr></w:pPr>${runsOf(block.text)}</w:p>`);
    else if (block.type === "table") {
      // Word tables in the minimal dialect: a borderless grid of cells reads
      // worse than a labelled paragraph, so each row becomes a line.
      body.push(paragraph(block.head.join("　|　"), { bold: true }));
      for (const row of block.rows) body.push(paragraph(row.join("　|　")));
    } else body.push(paragraph(block.text));
  }

  const document = `${XML_HEAD}
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>
${body.join("\n")}
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>
</w:body></w:document>`;

  const styles = `${XML_HEAD}
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Microsoft YaHei UI" w:eastAsia="Microsoft YaHei UI" w:hAnsi="Microsoft YaHei UI"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="40"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:spacing w:before="200" w:after="100"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:pPr><w:spacing w:before="160" w:after="80"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:pPr><w:spacing w:before="140" w:after="60"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
</w:styles>`;

  return zip([
    ["[Content_Types].xml", `${XML_HEAD}
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`],
    ["_rels/.rels", `${XML_HEAD}
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`],
    ["word/_rels/document.xml.rels", `${XML_HEAD}
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`],
    ["word/document.xml", document],
    ["word/styles.xml", styles]
  ]);
}

// ---- Excel (.xlsx) --------------------------------------------------------

function colName(index) {
  let n = index + 1;
  let name = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

// A plain decimal literal — no exponent, no leading zeros, at most 15 digits
// before the point (Excel's own precision limit). `007`, `1e5` and `1.20`
// stay text, so an identifier or a formatted figure keeps its spelling.
const NUMERIC_TEXT = /^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,10})?$/;

/** The number a cell stands for, or null when the cell is text. */
function cellNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!NUMERIC_TEXT.test(text)) return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function sheetXml(rows, { header = false } = {}) {
  const body = rows.map((row, rowIndex) => {
    const cells = row.map((value, colIndex) => {
      const ref = `${colName(colIndex)}${rowIndex + 1}`;
      const style = header && rowIndex === 0 ? ' s="1"' : "";
      // A numeric cell is written as a number, not text: a spreadsheet that
      // stores 42 as a string cannot sum or sort it. The header row is the
      // one row whose values are labels, so it is always text.
      const isHeader = header && rowIndex === 0;
      const number = cellNumber(value);
      if (!isHeader && number !== null) return `<c r="${ref}"${style}><v>${number}</v></c>`;
      // A cell holds text, never markup: inline formulas flatten to Unicode
      // so a spreadsheet stays a spreadsheet.
      const cellText = String(value ?? "").replace(/\$([^$\n]+)\$/g, (m, tex) => mathToText(tex));
      return `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeXml(cellText)}</t></is></c>`;
    }).join("");
    return `<row r="${rowIndex + 1}">${cells}</row>`;
  }).join("");
  return `${XML_HEAD}
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetData>${body}</sheetData></worksheet>`;
}

/**
 * The workbook. Tables in the answer each become a sheet (header row, then
 * rows); with no table at all the answer's own lines become one sheet, so
 * exporting plain text still yields something openable.
 */
export function toXlsx(markdown) {
  const tables = readBlocks(markdown).filter((block) => block.type === "table");
  const sheets = tables.length
    ? tables.map((table, index) => ({ name: `表 ${index + 1}`, rows: [table.head, ...table.rows] }))
    : [{ name: "内容", rows: String(markdown || "").split("\n").map((line) => [line]) }];

  const workbook = `${XML_HEAD}
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${sheets.map((sheet, index) => `<sheet name="${escapeXml(sheet.name.slice(0, 31))}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets>
</workbook>`;

  const rels = `${XML_HEAD}
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheets.map((sheet, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("\n")}
<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const styles = `${XML_HEAD}
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><name val="Microsoft YaHei UI"/></font><font><b/><sz val="11"/><name val="Microsoft YaHei UI"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf/></cellStyleXfs>
<cellXfs count="2"><xf xfId="0"/><xf xfId="0" fontId="1"/></cellXfs>
</styleSheet>`;

  return zip([
    ["[Content_Types].xml", `${XML_HEAD}
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${sheets.map((sheet, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("\n")}
</Types>`],
    ["_rels/.rels", `${XML_HEAD}
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`],
    ["xl/workbook.xml", workbook],
    ["xl/_rels/workbook.xml.rels", rels],
    ["xl/styles.xml", styles],
    ...sheets.map((sheet, index) => [`xl/worksheets/sheet${index + 1}.xml`, sheetXml(sheet.rows, { header: true })])
  ]);
}

/** The formats the panel offers, with their file extensions. */
export const DOC_FORMATS = {
  markdown: { label: "Markdown", ext: "md", filter: "Markdown" },
  pdf: { label: "PDF", ext: "pdf", filter: "PDF" },
  docx: { label: "Word", ext: "docx", filter: "Word 文档" },
  xlsx: { label: "Excel", ext: "xlsx", filter: "Excel 工作簿" },
  pptx: { label: "PPT", ext: "pptx", filter: "PowerPoint 演示文稿" }
};
