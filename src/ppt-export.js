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

/** Splits blocks into groups that each fit one slide's body band. */
function paginate(blocks, { bulletsPerSlide = 7 } = {}) {
  const slides = [];
  let current = [];
  let weight = 0;
  const push = () => { if (current.length) { slides.push(current); current = []; weight = 0; } };
  for (const block of blocks) {
    // Cost is measured in "slide bands": a short paragraph is a fraction of
    // one, so it shares a slide with the list under it instead of sitting
    // alone (the 1/2 pagination this replaces).
    const cost = block.type === "list"
      ? Math.max(0.35, Math.min(1, block.items.length / bulletsPerSlide))
      : block.type === "table"
        ? Math.max(0.5, Math.min(1, (block.rows.length + 1) / (bulletsPerSlide + 1)))
        : Math.max(0.2, Math.min(1, estimateLines(block.text || block.code || "", 16) / 12));
    if (weight + cost > 1 && current.length) push();
    current.push(block);
    weight += cost;
  }
  push();
  return slides;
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
    const groups = paginate(sectionBlocks(section.blocks));
    if (!groups.length) groups.push([]);
    groups.forEach((group, pageIndex) => {
      const slide = pptx.addSlide();
      slide.background = { color: "FFFFFF" };
      // A section's heading band: number-free, with the accent rule under it.
      slide.addText(section.title, {
        x: MARGIN, y: 0.4, w: CONTENT_W, h: 0.62,
        fontSize: 24, bold: true, color: THEME.ink, fit: "shrink"
      });
      slide.addShape(pptx.ShapeType.line, {
        x: MARGIN, y: 1.08, w: CONTENT_W, h: 0, line: { color: THEME.accent, width: 1.5 }
      });
      if (groups.length > 1) {
        slide.addText(`${pageIndex + 1}/${groups.length}`, {
          x: SLIDE_W - MARGIN - 0.6, y: 0.48, w: 0.6, h: 0.3,
          fontSize: 10, color: THEME.muted, align: "right"
        });
      }

      // Body: paragraphs and lists as bullets, tables as real tables, code as
      // a tinted block. Each element stacks down the body band in order.
      let y = 1.3;
      let bodyLeft = MARGIN;
      let bodyWidth = CONTENT_W;
      for (const block of group) {
        if (block.type === "paragraph" || block.type === "quote") {
          const text = flattenMath(block.text || "");
          const size = fitSize(text, { base: 18, min: 13, lines: 4 });
          const height = Math.max(0.6, (estimateLines(text, size) * size) / 72 + 0.12);
          if (y + height > SLIDE_H - 0.55) break;
          slide.addText(text, {
            x: bodyLeft, y, w: bodyWidth, h: height,
            fontSize: size, color: block.type === "quote" ? THEME.muted : THEME.ink,
            italic: block.type === "quote", fit: "shrink", valign: "top",
            ...(block.type === "quote" ? { fill: { color: THEME.code } } : {})
          });
          y += height + 0.25;
        } else if (block.type === "list") {
          const size = fitSize(block.items.join(""), { base: 17, min: 12, lines: 9 });
          const items = block.items.map((item) => flattenMath(item));
          const lines = items.reduce((sum, item) => sum + estimateLines(item, size), 0);
          const height = Math.max(0.7, (lines * size * 1.35) / 72);
          if (y + height > SLIDE_H - 0.55) break;
          slide.addText(items.map((item) => ({
            text: item,
            options: { bullet: block.ordered ? { type: "number" } : true, breakLine: true, paraSpaceAfter: 6 }
          })), {
            x: bodyLeft, y, w: bodyWidth, h: height,
            fontSize: size, color: THEME.ink, fit: "shrink", valign: "top"
          });
          y += height + 0.25;
        } else if (block.type === "table") {
          const head = block.head;
          const rows = block.rows.slice(0, 8);
          const rowsAll = [
            head.map((cell) => ({ text: flattenMath(cell), options: { bold: true, color: "FFFFFF", fill: { color: THEME.accent } } })),
            ...rows.map((row) => row.map((cell) => ({ text: flattenMath(cell), options: { color: THEME.ink } })))
          ];
          const rowHeight = 0.42;
          const height = rowHeight * rowsAll.length;
          if (y + height > SLIDE_H - 0.55) break;
          // Column widths must be given in inches and must sum to the slide's
          // body width — addTable's own auto layout overflows the canvas when
          // it measures a long header cell.
          const columns = Math.max(head.length, 1);
          const colW = bodyWidth / columns;
          slide.addTable(rowsAll, {
            x: bodyLeft, y,
            colW: Array.from({ length: columns }, () => colW),
            fontSize: 13, border: { type: "solid", color: THEME.rule, pt: 1 },
            valign: "middle", autoPage: false
          });
          y += height + 0.3;
        } else if (block.type === "code") {
          const lines = block.text.split("\n").slice(0, 12);
          const size = 11;
          const height = Math.max(0.9, (lines.length * size * 1.55) / 72 + 0.3);
          if (y + height > SLIDE_H - 0.55) break;
          slide.addText(lines.join("\n"), {
            x: bodyLeft, y, w: bodyWidth, h: height,
            fontSize: size, fontFace: "Consolas", color: THEME.ink,
            fill: { color: THEME.code }, valign: "top", lineSpacingMultiple: 1.1
          });
          y += height + 0.25;
        } else if (block.type === "math") {
          // A deck is not a paper: an inline, readable spelling beats a
          // half-rendered formula, and PowerPoint's equation editor would not
          // accept the OMML an answer's TeX produces.
          slide.addText(flattenMath(`$$${block.tex}$$`), {
            x: bodyLeft, y, w: bodyWidth, h: 0.7,
            fontSize: 14, fontFace: "Cambria Math", color: THEME.muted, italic: true
          });
          y += 0.9;
        }
      }
      // Footer: the deck's own name, quiet, bottom-left.
      slide.addText(title, {
        x: MARGIN, y: SLIDE_H - 0.42, w: CONTENT_W, h: 0.25,
        fontSize: 9, color: THEME.rule
      });
    });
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
