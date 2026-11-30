import { safeFileStem } from "./file-name.js";

/**
 * Cover / poster design → PNG.
 *
 * This is layout, not image generation: the model supplies a design spec
 * (title, subtitle, palette, layout, motif) and the renderer draws it with a
 * deterministic geometric vocabulary. That keeps the output crisp at any
 * size, keeps every byte explainable, and avoids pretending a text model can
 * paint — which is the one thing this path cannot do.
 *
 * The spec is validated before it reaches the canvas: unknown layouts fall
 * back to the default, colours must be hex, and text is clipped to a length
 * the layout can hold, so a model that hallucinates a field cannot produce a
 * blank or broken image.
 *
 * Two layout rules matter more than they look:
 *  - the page is a FLEX COLUMN, so the footer can never overlap the copy. An
 *    absolutely positioned footer and an absolutely positioned text stack both
 *    measured from `bottom` collided on three of the first five samples.
 *  - the title selects its own size in-page, by measuring. Guessing a size from
 *    the character count put "关" alone on a line in a 4-character title.
 */

export const POSTER_LAYOUTS = ["bold", "editorial", "gradient", "grid"];
export const POSTER_SIZES = {
  // Social and print sizes, in CSS pixels at 1x. `lines` is how many lines the
  // title may occupy before the fitter shrinks it — a canvas's own proportion,
  // not a character count.
  square: { w: 1080, h: 1080, label: "方图 1:1", lines: 3 },
  story: { w: 1080, h: 1920, label: "竖版 9:16", lines: 4 },
  wide: { w: 1920, h: 1080, label: "横版 16:9", lines: 2 },
  poster: { w: 1240, h: 1754, label: "A4 海报", lines: 5 }
};

const DEFAULT_PALETTE = {
  bg: "#0F1115",
  ink: "#FFFFFF",
  muted: "#B9BEC8",
  accent: "#2D6F4A",
  accent2: "#8BC6A4"
};

const HEX = /^#[0-9a-fA-F]{6}$/;

function color(value, fallback) {
  const text = String(value || "").trim();
  return HEX.test(text) ? text : fallback;
}

/** Collapses spaces but keeps explicit line breaks, which a designer means. */
function lines(value, max, maxLines) {
  const rows = String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((row) => row.replace(/[ \t\u3000]+/g, " ").trim())
    .filter(Boolean)
    .slice(0, maxLines);
  return rows.join("\n").slice(0, max);
}

/** Normalises a model's spec into the shape the renderer draws. */
export function normalizePosterSpec(raw = {}) {
  const sizeKey = Object.prototype.hasOwnProperty.call(POSTER_SIZES, raw.size) ? raw.size : "square";
  const layout = POSTER_LAYOUTS.includes(raw.layout) ? raw.layout : "bold";
  const clampText = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const palette = raw.palette && typeof raw.palette === "object" ? raw.palette : {};
  const bullets = Array.isArray(raw.bullets)
    ? raw.bullets.map((item) => clampText(item, 42)).filter(Boolean).slice(0, 4)
    : [];
  return {
    size: sizeKey,
    layout,
    palette: {
      bg: color(palette.bg, DEFAULT_PALETTE.bg),
      ink: color(palette.ink, DEFAULT_PALETTE.ink),
      muted: color(palette.muted, DEFAULT_PALETTE.muted),
      accent: color(palette.accent, DEFAULT_PALETTE.accent),
      accent2: color(palette.accent2, DEFAULT_PALETTE.accent2)
    },
    kicker: clampText(raw.kicker, 24),
    title: lines(raw.title, 60, 3) || "Lane",
    subtitle: clampText(raw.subtitle, 120),
    bullets,
    footer: clampText(raw.footer, 60),
    motif: ["none", "circles", "grid", "diagonal"].includes(raw.motif) ? raw.motif : "diagonal"
  };
}

/**
 * The HTML the offscreen window renders. Everything is drawn with CSS, so the
 * browser's own text shaping handles CJK metrics and the snapshot is
 * pixel-exact at the requested size.
 */
export function posterHtml(spec) {
  const s = normalizePosterSpec(spec);
  const { w, h, lines: maxLines } = POSTER_SIZES[s.size];
  const p = s.palette;
  // Type scales with the canvas so one design reads the same on a 1:1 social
  // square and an A4 sheet; the in-page fitter then corrects for the actual
  // glyph widths, which a character count cannot predict across CJK and Latin.
  const base = Math.min(w, h);
  const titleSize = Math.round(base * (s.title.replace(/\n/g, "").length > 26 ? 0.085 : 0.145));
  const pad = Math.round(base * 0.085);

  const motif = {
    none: "",
    circles: `<div class="motif">
      <i style="width:${base * 0.62}px;height:${base * 0.62}px;right:${-base * 0.18}px;top:${-base * 0.2}px;background:${p.accent};opacity:.28"></i>
      <i style="width:${base * 0.34}px;height:${base * 0.34}px;right:${base * 0.1}px;top:${base * 0.34}px;background:${p.accent2};opacity:.2"></i>
      <i style="width:${base * 0.2}px;height:${base * 0.2}px;left:${-base * 0.06}px;bottom:${base * 0.16}px;background:${p.accent};opacity:.16"></i>
    </div>`,
    grid: `<div class="motif grid" style="background-image:linear-gradient(${p.ink}12 1px,transparent 1px),linear-gradient(90deg,${p.ink}12 1px,transparent 1px);background-size:${Math.round(base * 0.055)}px ${Math.round(base * 0.055)}px"></div>`,
    diagonal: `<div class="motif"><div class="diag" style="background:linear-gradient(135deg,${p.accent} 0%,${p.accent2} 100%);opacity:.22"></div></div>`
  }[s.motif];

  // Where the copy block sits vertically. `bold` and `gradient` press it to the
  // foot of the page; `editorial` and `grid` centre it, so a 16:9 canvas does
  // not strand a short block at the top with two thirds of the page empty.
  const anchor = s.layout === "bold" || s.layout === "gradient"
    ? "margin-top:auto"
    : "margin-top:auto;margin-bottom:auto";
  const ruleWidth = s.layout === "editorial" ? Math.round(base * 0.22) : Math.round(base * 0.3);
  const crossRule = s.layout === "editorial" ? `border:1px solid ${p.accent};color:${p.accent2}` : "";

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  html,body { width:${w}px; height:${h}px; overflow:hidden; }
  body {
    font-family:"Microsoft YaHei UI","Segoe UI","PingFang SC",sans-serif;
    background:${p.bg}; color:${p.ink};
    -webkit-font-smoothing:antialiased;
  }
  .canvas {
    position:relative; width:${w}px; height:${h}px; overflow:hidden;
    display:flex; flex-direction:column; padding:${pad}px;
  }
  .motif { position:absolute; inset:0; overflow:hidden; }
  .motif i { position:absolute; display:block; border-radius:50%; filter:blur(${Math.round(base * 0.01)}px); }
  .diag { position:absolute; inset:-30% -10% auto auto; width:${Math.round(base * 0.8)}px; height:${Math.round(base * 0.8)}px; transform:rotate(18deg); border-radius:${Math.round(base * 0.06)}px; }
  .veil { position:absolute; inset:0; background:radial-gradient(120% 80% at 15% 10%, ${p.accent}66 0%, transparent 62%); }
  .stack { position:relative; ${anchor}; }
  .kicker {
    display:inline-block; padding:${Math.round(base * 0.012)}px ${Math.round(base * 0.03)}px;
    border-radius:999px; font-size:${Math.round(base * 0.026)}px; font-weight:600;
    letter-spacing:.14em; text-transform:uppercase;
    color:${p.accent2}; background:${p.accent}33; ${crossRule}
  }
  h1 {
    font-weight:800; letter-spacing:-.02em; color:${p.ink};
    font-size:${titleSize}px; line-height:1.08;
    white-space:pre-line; text-wrap:balance;
  }
  .kicker + h1 { margin-top:${Math.round(base * 0.026)}px; }
  .rule {
    height:${Math.max(2, Math.round(base * 0.006))}px; background:${p.accent2};
    width:${ruleWidth}px; margin:${Math.round(pad * 0.4)}px 0 ${Math.round(pad * 0.32)}px;
  }
  .sub {
    font-size:${Math.round(base * 0.036)}px; line-height:1.55; color:${p.muted};
    max-width:${Math.round(w * 0.76)}px; text-wrap:pretty;
  }
  ul { margin-top:${Math.round(pad * 0.4)}px; list-style:none; display:flex; flex-direction:column; gap:${Math.round(base * 0.022)}px; }
  li { display:flex; gap:${Math.round(base * 0.022)}px; align-items:flex-start; font-size:${Math.round(base * 0.032)}px; color:${p.muted}; line-height:1.5; }
  li::before { content:""; flex:0 0 auto; width:${Math.round(base * 0.012)}px; height:${Math.round(base * 0.012)}px; border-radius:50%; background:${p.accent2}; margin-top:${Math.round(base * 0.014)}px; }
  .footer {
    position:relative; margin-top:${Math.round(pad * 0.55)}px; flex:0 0 auto;
    display:flex; justify-content:space-between; align-items:baseline;
    font-size:${Math.round(base * 0.024)}px; color:${p.muted}; opacity:.75; letter-spacing:.06em;
  }
  .mark { font-style:italic; font-weight:600; color:${p.accent2}; letter-spacing:0; }
</style></head><body>
<div class="canvas">
  ${s.layout === "gradient" ? '<div class="veil"></div>' : ""}
  ${motif}
  <div class="stack">
    ${s.kicker ? `<span class="kicker">${escapeHtml(s.kicker)}</span>` : ""}
    <h1>${escapeHtml(s.title)}</h1>
    <div class="rule"></div>
    ${s.subtitle ? `<p class="sub">${escapeHtml(s.subtitle)}</p>` : ""}
    ${s.bullets.length ? `<ul>${s.bullets.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : ""}
  </div>
  <div class="footer">
    <span>${escapeHtml(s.footer)}</span>
    <span class="mark">Lane</span>
  </div>
</div>
<script>
(function () {
  // Fit the title by measuring, not by counting characters: "Lane 本地 AI 网关"
  // is 11 characters but half again as wide as 11 Chinese ones. Step the size
  // down until the heading occupies at most the slide's line budget, with a
  // floor so a long title never becomes unreadable — the answer there is a
  // shorter title, and the tool description says so.
  var h1 = document.querySelector("h1");
  var maxLines = ${maxLines};
  function fit() {
    var size = parseFloat(getComputedStyle(h1).fontSize);
    var floor = Math.max(28, Math.round(size * 0.33));
    function countLines() {
      var lh = parseFloat(getComputedStyle(h1).lineHeight) || size * 1.08;
      return Math.round(h1.getBoundingClientRect().height / lh);
    }
    while (size > floor && countLines() > maxLines) {
      size -= 4;
      h1.style.fontSize = size + "px";
    }
  }
  fit();
  // The first pass measures whatever font was ready; once the real face is
  // resolved the metrics shift, so measure again.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
})();
</script>
</body></html>`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The file name a saved poster gets, derived from its title. */
export function posterFileName(spec) {
  const s = normalizePosterSpec(spec);
  return `${safeFileStem(s.title, { fallback: "lane-cover", max: 40, spaces: "dash" })}.png`;
}
