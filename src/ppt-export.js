import pptxgen from "pptxgenjs";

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

// Rough characters per line at the body size, used to estimate how many
// slides a section needs. CJK counts double; the estimate only has to be
// close enough that text never overflows the canvas.
function estimateLines(text, size = 16) {
  const chars = String(text || "").length;
  const perLine = Math.max(20, Math.floor((CONTENT_W * 72) / (size * 0.62)));
  return Math.max(1, Math.ceil(chars / perLine));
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
 * The body band runs from `y = 1.3` to the footer. Blocks are stacked in
 * order; the first one that overruns the band (and everything after it) goes
 * back to the caller, which draws them on the next slide of the same section.
 * A block is never silently dropped: a list that is still too tall for an
 * empty slide is split at the last item that fits.
 */
function drawBody(pptx, section, blocks, title) {
  const slide = pptx.addSlide();
  slide.background = { color: "FFFFFF" };
  slide.addText(section.title, {
    x: MARGIN, y: 0.4, w: CONTENT_W, h: 0.62,
    fontSize: 24, bold: true, color: THEME.ink, fit: "shrink"
  });
  slide.addShape(pptx.ShapeType.line, {
    x: MARGIN, y: 1.08, w: CONTENT_W, h: 0, line: { color: THEME.accent, width: 1.5 }
  });

  const BOTTOM = SLIDE_H - 0.55;
  const left = MARGIN;
  const width = CONTENT_W;
  let y = 1.3;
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
      const text = flattenMath(block.text || "");
      const size = fitSize(text, { base: 18, min: 13, lines: 4 });
      const height = Math.max(0.6, (estimateLines(text, size) * size) / 72 + 0.12);
      if (height > room) { blocked = true; leftOver.push(block); continue; }
      slide.addText(text, {
        x: left, y, w: width, h: height,
        fontSize: size, color: block.type === "quote" ? THEME.muted : THEME.ink,
        italic: block.type === "quote", fit: "shrink", valign: "top",
        ...(block.type === "quote" ? { fill: { color: THEME.code } } : {})
      });
      y += height + 0.25; drew = true;
    } else if (block.type === "list") {
      const size = fitSize(block.items.join(""), { base: 17, min: 12, lines: 9 });
      const texts = block.items.map((item) => flattenMath(item));
      const height = listHeight(texts, size);
      if (height <= room) {
        slide.addText(texts.map((text) => ({
          text,
          options: {
            bullet: block.ordered ? { type: "number", ...(block.start > 1 ? { startAt: block.start } : {}) } : true,
            breakLine: true,
            paraSpaceAfter: 6
          }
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
          options: {
            bullet: block.ordered ? { type: "number", ...(block.start > 1 ? { startAt: block.start } : {}) } : true,
            breakLine: true,
            paraSpaceAfter: 6
          }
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
        // Not even one item fits (the slide is already full): whole block next.
        leftOver.push(block);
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
            head.map((cell) => ({ text: flattenMath(cell), options: { bold: true, color: "FFFFFF", fill: { color: THEME.accent } } })),
            ...shown.map((row) => row.map((cell) => ({ text: flattenMath(cell), options: { color: THEME.ink } })))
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
        head.map((cell) => ({ text: flattenMath(cell), options: { bold: true, color: "FFFFFF", fill: { color: THEME.accent } } })),
        ...rows.map((row) => row.map((cell) => ({ text: flattenMath(cell), options: { color: THEME.ink } })))
      ], {
        x: left, y, colW: Array.from({ length: Math.max(head.length, 1) }, () => width / Math.max(head.length, 1)),
        fontSize: 13, border: { type: "solid", color: THEME.rule, pt: 1 }, valign: "middle", autoPage: false
      });
      y += rowHeight * (rows.length + 1) + 0.3; drew = true;
    } else if (block.type === "code") {
      const lines = String(block.text || "").split("\n");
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
      slide.addText(flattenMath(`$$${block.tex}$$`), {
        x: left, y, w: width, h: 0.7,
        fontSize: 14, fontFace: "Cambria Math", color: THEME.muted, italic: true
      });
      y += 0.9; drew = true;
    }
  }

  slide.addText(title, {
    x: MARGIN, y: SLIDE_H - 0.42, w: CONTENT_W, h: 0.25,
    fontSize: 9, color: THEME.rule
  });

  // `drew` decides whether the caller keeps the remainder: a block split
// without advancing `y` still put half of itself on this slide.
  return { slide, left: leftOver, drew };
}

/**
 * Builds the deck. `readBlocks` comes from the caller (doc-export owns the
 * Markdown reader) so both exporters read the same subset.
 */
export async function toPptx(markdown, blocks, { title = "Lane 演示" } = {}) {
  const pptx = new pptxgen();
  pptx.layout = "LAYOUT_16x9";
  pptx.author = "Lane";
  pptx.title = title;

  // The outline: `#` is the cover, `##` opens sections, `###` subsections.
  const cover = blocks.find((block) => block.type === "heading" && block.level === 1);
  const sections = [];
  let current = null;
  for (const block of blocks) {
    if (block.type === "heading" && block.level <= 2) {
      current = { title: block.text, level: block.level, blocks: [] };
      sections.push(current);
      continue;
    }
    if (!current) {
      current = { title: title, level: 1, blocks: [] };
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
  coverSlide.addText(cover?.text || title, {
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

  // The cover's own body (text under `#`) becomes an agenda slide.
  const coverBody = sections.find((section) => section.level === 1)?.blocks || [];
  if (coverBody.some((block) => block.type === "list" || block.type === "paragraph")) {
    const agenda = pptx.addSlide();
    agenda.addText("目录", { x: MARGIN, y: 0.45, w: CONTENT_W, h: 0.6, fontSize: 24, bold: true, color: THEME.ink });
    agenda.addShape(pptx.ShapeType.line, {
      x: MARGIN, y: 1.1, w: CONTENT_W, h: 0, line: { color: THEME.rule, width: 1 }
    });
    const entries = [];
    for (const block of coverBody) {
      if (block.type === "list") entries.push(...block.items);
      else if (block.type === "paragraph") entries.push(block.text);
    }
    agenda.addText(entries.slice(0, 8).map((line, index) => ({
      text: `${String(index + 1).padStart(2, "0")}    ${line}`,
      options: { fontSize: 15, color: THEME.ink, breakLine: true, paraSpaceAfter: 8 }
    })), { x: MARGIN, y: 1.4, w: CONTENT_W - 0.3, h: 3.8 });
  }

  // ---- sections ----
  for (const section of sections) {
    if (section.level === 1) continue;
    // The section flows across as many slides as its blocks need. A block that
    // does not fit the body band is carried to the next slide; the old code
    // `break`-ed out of the loop, silently dropping everything after it.
    const slides = [];
    let queue = pagePieces(section.blocks);
    do {
      const drawn = drawBody(pptx, section, queue, title);
      slides.push(drawn.slide);
      // A block that was split returns a shorter remainder, so equal lengths
      // no longer mean "no progress" — `drew` does. A page that could draw
      // nothing would otherwise loop forever on the same block.
      queue = drawn.drew ? drawn.left : queue.slice(1);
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
  }

  // A deck with no sections at all still gets a body slide, so the file is
  // never just a cover with nothing behind it.
  if (sections.filter((section) => section.level > 1).length === 0) {
    const slide = pptx.addSlide();
    slide.addText(title, { x: MARGIN, y: 0.6, w: CONTENT_W, h: 0.9, fontSize: 30, bold: true, color: THEME.ink });
    const body = sections[0]?.blocks || [];
    const text = body.map((block) => block.text || block.items?.join("；") || "").filter(Boolean).join("\n");
    if (text) {
      slide.addText(text, { x: MARGIN, y: 1.8, w: CONTENT_W, h: 4.6, fontSize: 16, color: THEME.ink, valign: "top", fit: "shrink" });
    }
  }

  return pptx.write({ outputType: "nodebuffer" });
}
