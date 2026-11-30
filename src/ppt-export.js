import pptxgen from "pptxgenjs";
import { stripXmlInvalid } from "./xml-text.js";

/**
 * A Markdown answer → a presentation.
 *
 * The deck follows the document's own outline: `#` opens a cover slide, `##`
 * starts a section slide, and everything below a heading (paragraphs, lists,
 * tables, code) fills that section's body. The one hard limit is a slide's
 * 16:9 canvas — text that does not fit is a layout problem, so the builder
 * measures lines and splits a section across slides instead of shrinking the
 * type below readable size.
 *
 * Slide size is 16:9 at 13.33×7.5in, the deck default every PowerPoint
 * template and projector expects.
 */

/** A formula as plain Unicode — a slide's text box cannot typeset TeX. */
function flattenMath(text) {
  // Both display and inline delimiters; the TeX inside is flattened to the
  // glyphs a slide font actually has.
  const pattern = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$([^$\n]+?)\$/g;
  return String(text ?? "").replace(pattern, (match, display, bracket, paren, inline) => {
    const tex = display ?? bracket ?? paren ?? inline ?? "";
    return String(tex)
      .replace(/\\int/g, "∫").replace(/\\sum/g, "∑").replace(/\\prod/g, "∏")
      .replace(/\\le/g, "≤").replace(/\\ge/g, "≥").replace(/\\approx/g, "≈").replace(/\\neq/g, "≠")
      .replace(/\\times/g, "×").replace(/\\cdot/g, "·").replace(/\\pm/g, "±").replace(/\\infty/g, "∞")
      .replace(/\\alpha/g, "α").replace(/\\beta/g, "β").replace(/\\gamma/g, "γ").replace(/\\theta/g, "θ")
      .replace(/\\lambda/g, "λ").replace(/\\mu/g, "μ").replace(/\\pi/g, "π").replace(/\\sigma/g, "σ")
      .replace(/\\phi/g, "φ").replace(/\\psi/g, "ψ").replace(/\\omega/g, "ω")
      .replace(/\\big[glr]?\s*/g, "").replace(/\\(left|right)/g, "")
      .replace(/\\[,;:!]/g, " ").replace(/\\text\{([^}]*)\}/g, "$1")
      .replace(/\\[a-zA-Z]+/g, "").replace(/[{}]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  });
}

const THEME = {
  ink: "1A1A1A",
  muted: "5F6368",
  accent: "2D6F4A",
  accentSoft: "EAF1EC",
  rule: "DADCD8",
  code: "F4F5F3"
};

// LAYOUT_16x9 in pptxgenjs is 10 × 5.625in (9144000 × 5143500 EMU), NOT the
// 13.33in the "16:9" label suggests — every coordinate below is in those
// inches, and building against 13.33 overflowed the canvas.
const SLIDE_W = 10;
const SLIDE_H = 5.625;
const MARGIN = 0.6;
const CONTENT_W = SLIDE_W - MARGIN * 2;
const BODY_TOP = 1.3;
const BODY_BOTTOM = SLIDE_H - 0.55;

// A CJK glyph (or an emoji) is about twice as wide as a Latin one at the same
// point size. Counting characters alone made a Chinese paragraph look half as
// tall as it is, so it either shrank below the readable floor or was refused
// by the old "does it fit" test. Both the line count and the splitter measure
// display columns, so what fits here is what fits on the slide.
function isWideChar(code) {
  return (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0x303e)
    || (code >= 0x3041 && code <= 0x33ff)
    || (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xa000 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1faff)
    || (code >= 0x20000 && code <= 0x3fffd);
}

function textUnits(text) {
  let units = 0;
  for (const char of String(text || "")) units += isWideChar(char.codePointAt(0)) ? 2 : 1;
  return units;
}

function perLineAt(size) {
  return Math.max(20, Math.floor((CONTENT_W * 72) / (size * 0.62)));
}

function estimateLines(text, size = 16) {
  return Math.max(1, Math.ceil(textUnits(text) / perLineAt(size)));
}

/**
 * Cuts a text run at `maxUnits` display columns, preferring a word boundary.
 * Used when a paragraph or one list item is taller than the room left on a
 * slide: the head is drawn here, the tail is carried to the next slide.
 */
function cutText(text, maxUnits) {
  const value = String(text || "");
  if (!value || maxUnits < 1) return { head: "", tail: value };
  let units = 0;
  let cut = 0;
  for (const char of value) {
    const width = isWideChar(char.codePointAt(0)) ? 2 : 1;
    if (units + width > maxUnits) break;
    units += width;
    cut += char.length;
  }
  if (cut <= 0) return { head: "", tail: value };
  const head = value.slice(0, cut);
  // Do not split a Latin word in half when a nearby space can end the line.
  const space = head.lastIndexOf(" ");
  if (space > head.length * 0.5) {
    return { head: head.slice(0, space).trimEnd(), tail: value.slice(space + 1).trimStart() };
  }
  return { head: head.trimEnd(), tail: value.slice(cut).trimStart() };
}

function paragraphHeight(text, size) {
  return Math.max(0.6, (estimateLines(text, size) * size) / 72 + 0.12);
}

function tableCell(value) {
  return stripXmlInvalid(flattenMath(value));
}

/** One bullet's pptxgenjs options; `start` continues numbered lists. */
function listItemOptions(block, start) {
  return {
    bullet: block.ordered ? { type: "number", ...(start > 1 ? { startAt: start } : {}) } : true,
    breakLine: true,
    paraSpaceAfter: 6
  };
}

function fitSize(text, { base = 16, min = 12, lines = 6 } = {}) {
  // Shrink until the block plausibly fits, then stop: past `min` the honest
  // answer is another slide, and the caller splits.
  let size = base;
  while (size > min && estimateLines(text, size) > lines) size -= 1;
  return size;
}

/** The blocks a single section's body carries, in order. */
function sectionBlocks(blocks) {
  return blocks.filter((block) => block.type !== "heading");
}

/** A section's body blocks, pre-split where one block alone exceeds a slide. */
function pagePieces(blocks) {
  return paginate(sectionBlocks(blocks));
}

/** Splits a section's blocks into pieces whose own size fits one slide. */
function paginate(blocks, { bulletsPerSlide = 7 } = {}) {
  // A list longer than one slide's worth is split into consecutive chunks:
  // the body band fits `bulletsPerSlide` bullets, so a 40-item list is six
  // slides rather than one block no slide can draw. `break` in the drawing
  // loop cannot rescue the rest of a group — the loop has already moved on —
  // so the split has to happen while the items are still addressable.
  const chunkList = (block) => {
    const out = [];
    for (let at = 0; at < block.items.length; at += bulletsPerSlide) {
      out.push({
        ...block,
        items: block.items.slice(at, at + bulletsPerSlide),
        // Numbering continues across the chunks of one numbered list.
        start: block.ordered ? at + 1 : undefined
      });
    }
    return out;
  };
  // A table taller than the body band is split the same way: the header row
  // rides on every slide, or the continuation is a wall of unlabelled cells.
  const chunkTable = (block, perSlide = 6) => {
    if (block.rows.length <= perSlide) return [block];
    const out = [];
    for (let at = 0; at < block.rows.length; at += perSlide) {
      out.push({ ...block, rows: block.rows.slice(at, at + perSlide) });
    }
    return out;
  };
  const pieces = [];
  for (const block of blocks) {
    if (block.type === "list" && block.items.length > bulletsPerSlide) {
      pieces.push(...chunkList(block));
    } else if (block.type === "table" && block.rows.length > 6) {
      pieces.push(...chunkTable(block));
    } else {
      pieces.push(block);
    }
  }
  return pieces;
}

/**
 * Draws one slide's worth of blocks and returns the ones that did not fit.
 *
 * The body band runs from `BODY_TOP` to the footer. Blocks are stacked in
 * order; the first one that overruns the band (and everything after it) goes
 * back to the caller, which draws them on the next slide of the same section.
 * A block is never silently dropped: a paragraph or one list item taller than
 * an empty slide is cut at the size that fits and its tail is carried on.
 */
function drawBody(pptx, section, blocks, title) {
  const slide = pptx.addSlide();
  slide.background = { color: "FFFFFF" };
  slide.addText(stripXmlInvalid(section.title), {
    x: MARGIN, y: 0.4, w: CONTENT_W, h: 0.62,
    fontSize: 24, bold: true, color: THEME.ink, fit: "shrink"
  });
  slide.addShape(pptx.ShapeType.line, {
    x: MARGIN, y: 1.08, w: CONTENT_W, h: 0, line: { color: THEME.accent, width: 1.5 }
  });

  const BOTTOM = BODY_BOTTOM;
  const left = MARGIN;
  const width = CONTENT_W;
  let y = BODY_TOP;
  const leftOver = [];
  let blocked = false;
  // Whether anything reached this slide. A block that is split without
  // advancing `y` (its upper half went to a box that starts where the block
  // did) still counts as drawn, or the caller would discard its remainder.
  let drew = false;

  const listHeight = (xs, size) =>
    Math.max(0.7, (xs.reduce((sum, item) => sum + estimateLines(item, size), 0) * size * 1.35) / 72);

  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (blocked) { leftOver.push(block); continue; }
    const room = BOTTOM - y;

    if (block.type === "paragraph" || block.type === "quote") {
      const text = stripXmlInvalid(flattenMath(block.text || ""));
      // A block whose whole visible text is XML-illegal has been consumed:
      // count it as progress so the page is not mistaken for "drew nothing".
      if (!text) { drew = true; continue; }
      const size = fitSize(text, { base: 18, min: 13, lines: 4 });
      const height = paragraphHeight(text, size);
      if (height <= room) {
        slide.addText(text, {
          x: left, y, w: width, h: height,
          fontSize: size, color: block.type === "quote" ? THEME.muted : THEME.ink,
          italic: block.type === "quote", fit: "shrink", valign: "top",
          ...(block.type === "quote" ? { fill: { color: THEME.code } } : {})
        });
        y += height + 0.25; drew = true;
        continue;
      }
      // Too tall for what is left. Cut the head that fits and carry the tail
      // to the next slide: dropping the paragraph (the old fall-through) was
      // the one way a long answer silently lost its content.
      const linesFit = Math.max(0, Math.floor(((room - 0.12) * 72) / size));
      const maxUnits = linesFit * perLineAt(size);
      const { head, tail } = cutText(text, maxUnits);
      if (head) {
        const headHeight = paragraphHeight(head, size);
        if (headHeight <= room) {
          slide.addText(head, {
            x: left, y, w: width, h: headHeight,
            fontSize: size, color: block.type === "quote" ? THEME.muted : THEME.ink,
            italic: block.type === "quote", fit: "shrink", valign: "top",
            ...(block.type === "quote" ? { fill: { color: THEME.code } } : {})
          });
          y += headHeight + 0.25; drew = true;
          if (tail) leftOver.push({ ...block, text: tail });
        } else {
          leftOver.push(block);
        }
      } else {
        leftOver.push(block);
      }
      blocked = true;
    } else if (block.type === "list") {
      const size = fitSize(block.items.join(""), { base: 17, min: 12, lines: 9 });
      const texts = block.items.map((item) => stripXmlInvalid(flattenMath(item)));
      const height = listHeight(texts, size);
      if (height <= room) {
        slide.addText(texts.map((text) => ({
          text,
          options: listItemOptions(block, block.start)
        })), { x: left, y, w: width, h: height, fontSize: size, color: THEME.ink, fit: "shrink", valign: "top" });
        y += height + 0.25; drew = true;
        continue;
      }
      // Split: keep the longest prefix that fits this slide, hand the rest on.
      let keep = 0;
      for (let at = 0; at < texts.length; at += 1) {
        if (listHeight(texts.slice(0, at + 1), size) <= room) keep = at + 1;
        else break;
      }
      if (keep > 0) {
        slide.addText(texts.slice(0, keep).map((text) => ({
          text,
          options: listItemOptions(block, block.start)
        })), {
          x: left, y, w: width, h: listHeight(texts.slice(0, keep), size),
          fontSize: size, color: THEME.ink, fit: "shrink", valign: "top"
        });
        drew = true;
        leftOver.push({
          ...block,
          items: block.items.slice(keep),
          start: block.ordered ? (block.start || 1) + keep : undefined
        });
      } else {
        // Not even the first item fits. If the room is real, cut that item
        // and carry its tail (plus the rest of the list) to the next slide;
        // pushing the whole block back without progress dropped the list.
        const first = texts[0] || "";
        const linesFit = Math.max(0, Math.floor(((room - 0.12) * 72) / (size * 1.35)));
        const { head, tail } = cutText(first, linesFit * perLineAt(size));
        if (head && listHeight([head], size) <= room) {
          slide.addText([{ text: head, options: listItemOptions(block, block.start) }], {
            x: left, y, w: width, h: listHeight([head], size),
            fontSize: size, color: THEME.ink, fit: "shrink", valign: "top"
          });
          drew = true;
          const rest = [tail, ...block.items.slice(1)].filter(Boolean);
          if (rest.length) {
            leftOver.push({ ...block, items: rest, start: block.ordered ? (block.start || 1) : undefined });
          }
        } else {
          leftOver.push(block);
        }
      }
      blocked = true;
    } else if (block.type === "table") {
      const head = block.head;
      const rowHeight = 0.42;
      const rows = block.rows;
      const fitRows = Math.floor((room / rowHeight) - 1);
      if (fitRows < 1) {
        if (rows.length) { blocked = true; leftOver.push(block); continue; }
      }
      const take = Math.min(rows.length, Math.max(0, fitRows));
      if (take < rows.length) {
        if (take > 0) {
          const shown = rows.slice(0, take);
          slide.addTable([
            head.map((cell) => ({ text: tableCell(cell), options: { bold: true, color: "FFFFFF", fill: { color: THEME.accent } } })),
            ...shown.map((row) => row.map((cell) => ({ text: tableCell(cell), options: { color: THEME.ink } })))
          ], {
            x: left, y, colW: Array.from({ length: Math.max(head.length, 1) }, () => width / Math.max(head.length, 1)),
            fontSize: 13, border: { type: "solid", color: THEME.rule, pt: 1 }, valign: "middle", autoPage: false
          });
          drew = true;
          leftOver.push({ ...block, rows: rows.slice(take) });
        } else {
          leftOver.push(block);
        }
        blocked = true;
        continue;
      }
      slide.addTable([
        head.map((cell) => ({ text: tableCell(cell), options: { bold: true, color: "FFFFFF", fill: { color: THEME.accent } } })),
        ...rows.map((row) => row.map((cell) => ({ text: tableCell(cell), options: { color: THEME.ink } })))
      ], {
        x: left, y, colW: Array.from({ length: Math.max(head.length, 1) }, () => width / Math.max(head.length, 1)),
        fontSize: 13, border: { type: "solid", color: THEME.rule, pt: 1 }, valign: "middle", autoPage: false
      });
      y += rowHeight * (rows.length + 1) + 0.3; drew = true;
    } else if (block.type === "code") {
      const lines = stripXmlInvalid(String(block.text || "")).split("\n");
      const size = 11;
      const perLine = (size * 1.55) / 72;
      const fit = Math.max(0, Math.floor((room - 0.3) / perLine));
      if (fit < 1) { blocked = true; leftOver.push(block); continue; }
      const take = Math.min(lines.length, fit);
      slide.addText(lines.slice(0, take).join("\n"), {
        x: left, y, w: width, h: Math.max(0.9, (take * size * 1.55) / 72 + 0.3),
        fontSize: size, fontFace: "Consolas", color: THEME.ink,
        fill: { color: THEME.code }, valign: "top", lineSpacingMultiple: 1.1
      });
      if (take < lines.length) {
        drew = true;
        leftOver.push({ ...block, text: lines.slice(take).join("\n") });
        blocked = true;
        continue;
      }
      y += Math.max(0.9, (take * size * 1.55) / 72 + 0.3) + 0.25; drew = true;
    } else if (block.type === "math") {
      // A deck is not a paper: an inline, readable spelling beats a
      // half-rendered formula, and PowerPoint's equation editor would not
      // accept the OMML an answer's TeX produces.
      if (0.7 > room) { blocked = true; leftOver.push(block); continue; }
      slide.addText(tableCell(`$$${block.tex}$$`), {
        x: left, y, w: width, h: 0.7,
        fontSize: 14, fontFace: "Cambria Math", color: THEME.muted, italic: true
      });
      y += 0.9; drew = true;
    }
  }

  slide.addText(stripXmlInvalid(title), {
    x: MARGIN, y: SLIDE_H - 0.42, w: CONTENT_W, h: 0.25,
    fontSize: 9, color: THEME.rule
  });

  // `drew` decides whether the caller keeps the remainder: a block split
  // without advancing `y` still put half of itself on this slide.
  return { slide, left: leftOver, drew };
}

/** Plain text for the fallback slide, covering every block shape. */
function blockPlainText(block) {
  if (!block) return "";
  if (block.type === "list") {
    return block.items.map((item) => `• ${stripXmlInvalid(flattenMath(item))}`).join("\n");
  }
  if (block.type === "table") {
    return [block.head, ...block.rows]
      .map((row) => row.map((cell) => stripXmlInvalid(flattenMath(cell))).join(" | "))
      .join("\n");
  }
  if (block.type === "code") return stripXmlInvalid(block.text || "");
  if (block.type === "math") return stripXmlInvalid(flattenMath(`$$${block.tex}$$`));
  return stripXmlInvalid(flattenMath(block.text || ""));
}

/**
 * Builds the deck. `readBlocks` comes from the caller (doc-export owns the
 * Markdown reader) so both exporters read the same subset.
 */
export async function toPptx(markdown, blocks, { title = "Lane 演示" } = {}) {
  const pptx = new pptxgen();
  pptx.layout = "LAYOUT_16x9";
  pptx.author = "Lane";
  const deckTitle = stripXmlInvalid(title || "Lane 演示");
  pptx.title = deckTitle;

  // The outline: the FIRST `#` is the cover; every later `#` is a section
  // like `##`. Leading text with no heading still becomes a body section —
  // the old outline made it a synthetic level-1 section that was never
  // drawn, so lead tables, code and quotes disappeared.
  const cover = blocks.find((block) => block.type === "heading" && block.level === 1);
  const sections = [];
  let current = null;
  let coverSeen = false;
  for (const block of blocks) {
    if (block.type === "heading" && block.level <= 2) {
      const isCover = block.level === 1 && !coverSeen;
      if (isCover) coverSeen = true;
      current = { title: stripXmlInvalid(block.text), level: isCover ? 1 : 2, blocks: [] };
      sections.push(current);
      continue;
    }
    if (!current) {
      current = { title: deckTitle, level: 2, blocks: [] };
      sections.push(current);
    }
    current.blocks.push(block);
  }

  // ---- cover ----
  const coverSlide = pptx.addSlide();
  coverSlide.background = { color: "FFFFFF" };
  coverSlide.addShape(pptx.ShapeType.rect, {
    x: 0, y: 0, w: 0.28, h: SLIDE_H, fill: { color: THEME.accent }, line: { color: THEME.accent }
  });
  coverSlide.addText(cover?.text ? stripXmlInvalid(cover.text) : deckTitle, {
    x: MARGIN, y: 1.75, w: CONTENT_W - 0.8, h: 1.3,
    fontSize: 44, bold: true, color: THEME.ink, valign: "middle", fit: "shrink"
  });
  coverSlide.addShape(pptx.ShapeType.line, {
    x: MARGIN, y: 3.2, w: 1.2, h: 0, line: { color: THEME.accent, width: 2 }
  });
  coverSlide.addText(new Date().toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" }), {
    x: MARGIN, y: 3.4, w: CONTENT_W, h: 0.4, fontSize: 12, color: THEME.muted
  });
  coverSlide.addText("Lane", {
    x: SLIDE_W - 1.6, y: SLIDE_H - 0.6, w: 1.1, h: 0.35,
    fontSize: 13, italic: true, color: THEME.muted, align: "right"
  });

  // The first `#`'s own body becomes an agenda when it can be expressed as
  // numbered lines. A table/code/quote/formula body cannot, so that section
  // is drawn as a real section below rather than being turned into a cover.
  const coverSection = sections.find((section) => section.level === 1) || null;
  const coverBody = coverSection?.blocks || [];
  const agendaEntries = [];
  if (coverBody.length && coverBody.every((block) => block.type === "list" || block.type === "paragraph")) {
    for (const block of coverBody) {
      if (block.type === "list") agendaEntries.push(...block.items.map((item) => stripXmlInvalid(flattenMath(item))));
      else agendaEntries.push(stripXmlInvalid(flattenMath(block.text || "")));
    }
  }
  let contentSlides = 0;
  // A body that needs more than one agenda page is drawn as a section: the
  // agenda shows at most eight lines, and skipping the section would drop the
  // rest of the list.
  if (agendaEntries.length > 8) agendaEntries.length = 0;
  if (agendaEntries.length) {
    const agenda = pptx.addSlide();
    agenda.addText("目录", { x: MARGIN, y: 0.45, w: CONTENT_W, h: 0.6, fontSize: 24, bold: true, color: THEME.ink });
    agenda.addShape(pptx.ShapeType.line, {
      x: MARGIN, y: 1.1, w: CONTENT_W, h: 0, line: { color: THEME.rule, width: 1 }
    });
    agenda.addText(agendaEntries.slice(0, 8).map((line, index) => ({
      text: `${String(index + 1).padStart(2, "0")}    ${line}`,
      options: { fontSize: 15, color: THEME.ink, breakLine: true, paraSpaceAfter: 8 }
    })), { x: MARGIN, y: 1.4, w: CONTENT_W - 0.3, h: 3.8, fit: "shrink" });
    contentSlides += 1;
  }

  // ---- sections ----
  for (const section of sections) {
    // The agenda already shows a text-only cover body; a cover body the
    // agenda cannot express is rendered here like any other section.
    if (section.level === 1 && agendaEntries.length) continue;
    if (section.level === 1 && !section.blocks.length) continue;
    // The section flows across as many slides as its blocks need. A block
    // that does not fit is split and carried to the next slide; a page that
    // could draw nothing is an error, never a silent drop. A heading with no
    // body still gets its one title slide, as before.
    const slides = [];
    let queue = pagePieces(section.blocks);
    do {
      const drawn = drawBody(pptx, section, queue, title);
      slides.push(drawn.slide);
      if (!drawn.drew && queue.length) {
        throw new Error("演示文稿导出失败：有内容块无法排入幻灯片");
      }
      queue = drawn.left;
    } while (queue.length);
    // The page counter is only knowable once the flow settles; the slides are
    // drawn already, so it rides on each of them afterwards.
    if (slides.length > 1) {
      slides.forEach((slide, at) => {
        slide.addText(`${at + 1}/${slides.length}`, {
          x: SLIDE_W - MARGIN - 0.6, y: 0.48, w: 0.6, h: 0.3,
          fontSize: 10, color: THEME.muted, align: "right"
        });
      });
    }
    contentSlides += slides.length;
  }

  // A deck whose outline produced no body at all (an empty answer, or a lone
  // `#` title) still gets one slide, so the file is never only a cover.
  if (contentSlides === 0) {
    const slide = pptx.addSlide();
    slide.addText(deckTitle, { x: MARGIN, y: 0.6, w: CONTENT_W, h: 0.9, fontSize: 30, bold: true, color: THEME.ink });
    const text = (sections[0]?.blocks || []).map(blockPlainText).filter(Boolean).join("\n");
    if (text) {
      slide.addText(text, { x: MARGIN, y: 1.8, w: CONTENT_W, h: 4.6, fontSize: 16, color: THEME.ink, valign: "top", fit: "shrink" });
    }
  }

  return pptx.write({ outputType: "nodebuffer" });
}
