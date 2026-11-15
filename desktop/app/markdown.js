/**
 * A small, safe Markdown renderer: no HTML from the model is trusted; every
 * text run becomes a node directly. The shapes and spacing follow DSH's
 * markdown surface: real h1-h6 sizes, 16px block gaps, a header'd code card,
 * tables, and task lists. A model writing markup only ever produces text.
 *
 * Math is the one exception, by library rather than by model: $...$ and
 * $$...$$ segments become placeholders that KaTeX (vendored, its own output)
 * typesets. TeX inside `code` spans and fenced blocks is never touched.
 */

// KaTeX is loaded once, on first math anywhere, and every placeholder left on
// the page is then typeset. Until it lands (or if it fails) the raw TeX shows,
// so a slow first load degrades to text, never to nothing.
let katex = null;
let katexStarted = false;

function katexReady() {
  if (katexStarted) return;
  katexStarted = true;
  import("../../vendor/katex/katex.mjs")
    .then((mod) => {
      katex = mod.default ?? mod;
      upgradeMath();
    })
    .catch(() => { katexStarted = false; });
}

export function upgradeMath() {
  if (!katex) return;
  for (const host of document.querySelectorAll(".chat-math[data-math]")) {
    const tex = host.dataset.math;
    try {
      host.innerHTML = katex.renderToString(tex, {
        // throwOnError:false renders a ParseError as red TeX inside the
        // output — a broken formula stays visible with its broken part
        // marked, instead of vanishing into prose.
        throwOnError: false,
        displayMode: host.dataset.mathMode === "block"
      });
    } catch {
      // The truly broken paths land here: the raw TeX stays, styled as a
      // code-like chip so the reader does not mistake it for the answer.
      host.classList.add("math-error");
    }
    host.removeAttribute("data-math");
  }
}

function chatMathHost(tex, block) {
  const host = document.createElement(block ? "div" : "span");
  host.className = block ? "chat-math block" : "chat-math";
  host.dataset.math = tex;
  host.dataset.mathMode = block ? "block" : "inline";
  host.textContent = tex;
  katexReady();
  upgradeMath();
  return host;
}

// Inline math: the opening $ must be followed by a non-space, and the closing
// one must not follow a space — "$5 和 $10" is prose about prices, not TeX.
export function chatMathInline(tex) {
  return chatMathHost(tex, false);
}

export function chatMathBlock(tex) {
  return chatMathHost(tex, true);
}

// A small, safe Markdown renderer: no HTML from the model is trusted; every
// text run becomes a node directly. The shapes and spacing follow DSH's
// markdown surface: real h1–h6 sizes, 16px block gaps, a header'd code card,
// tables, and task lists. A model writing markup only ever produces text.
export function chatInline(text) {
  const frag = document.createDocumentFragment();
  // The \( ... \) convention sits right behind the code token — models emit
  // it at least as often as $...$, and both must beat the emphasis tokens.
  const pattern = /(`[^`]+`)|(\\\([\s\S]{1,400}?\\\))|(\$\$[^$][^$\n]*\$\$)|(\$[^\s$](?:[^$\n]*[^\s$])?\$)|(\*\*[^*]+\*\*)|(\*[^*]+\*)|(~~[^~]+~~)|(\[[^\]]+\]\((https?:\/\/[^\s)]+)\))/g;
  let last = 0;
  let m;
  const push = (str) => { if (str) frag.append(document.createTextNode(str)); };
  while ((m = pattern.exec(text))) {
    push(text.slice(last, m.index));
    if (m[1]) {
      const c = document.createElement("code");
      c.textContent = m[1].slice(1, -1);
      frag.append(c);
    } else if (m[2]) {
      frag.append(chatMathHost(m[2].slice(2, -2), false));
    } else if (m[3]) {
      frag.append(chatMathHost(m[3].slice(2, -2), true));
    } else if (m[4]) {
      frag.append(chatMathHost(m[4].slice(1, -1), false));
    } else if (m[5]) {
      const b = document.createElement("strong");
      b.append(chatInline(m[5].slice(2, -2)));
      frag.append(b);
    } else if (m[6]) {
      const it = document.createElement("em");
      it.append(chatInline(m[6].slice(1, -1)));
      frag.append(it);
    } else if (m[7]) {
      const s = document.createElement("s");
      s.append(chatInline(m[7].slice(2, -2)));
      frag.append(s);
    } else if (m[8]) {
      const at = m[8].indexOf("](");
      const a = document.createElement("a");
      a.className = "chat-link";
      a.dataset.url = m[8].slice(at + 2, -1);
      a.textContent = m[8].slice(1, at);
      a.href = "#";
      frag.append(a);
    }
    last = pattern.lastIndex;
  }
  push(text.slice(last));
  return frag;
}

export function chatList(ordered) {
  return document.createElement(ordered ? "ol" : "ul");
}

export function chatListItem(text) {
  const li = document.createElement("li");
  const task = /^\[([ xX])\]\s+([\s\S]*)$/.exec(text);
  if (task) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = task[1].toLowerCase() === "x";
    box.disabled = true;
    li.append(box, chatInline(task[2]));
  } else {
    li.append(chatInline(text));
  }
  return li;
}

// Keywords per language, for the fenced blocks that name one. A language not
// listed still gets strings, numbers and comments coloured.
const CHAT_CODE_KEYWORDS = {
  js: "const let var function return if else for while class new await async import export from of in try catch throw typeof instanceof null true false undefined this super",
  javascript: "const let var function return if else for while class new await async import export from of in try catch throw typeof instanceof null true false undefined this super",
  ts: "const let var function return if else for while class new await async import export from of in try catch throw typeof instanceof null true false undefined this super interface type enum implements readonly public private",
  typescript: "const let var function return if else for while class new await async import export from of in try catch throw typeof instanceof null true false undefined this super interface type enum implements readonly public private",
  py: "def class return if elif else for while import from as with try except finally raise lambda pass break continue yield global nonlocal assert del not and or is in None True False self",
  python: "def class return if elif else for while import from as with try except finally raise lambda pass break continue yield global nonlocal assert del not and or is in None True False self",
  go: "func package import return if else for range var const type struct interface map chan go defer select switch case default break continue nil true false",
  rs: "fn let mut pub use mod struct enum impl trait match if else for while loop return break continue const static async await move ref self Self true false None Some Ok Err",
  rust: "fn let mut pub use mod struct enum impl trait match if else for while loop return break continue const static async await move ref self Self true false None Some Ok Err",
  java: "public private protected class interface extends implements return if else for while new static final void int long double float boolean String true false null this super try catch throw import package",
  sh: "if then else fi for do done while case esac function return export local readonly echo cd set unset",
  bash: "if then else fi for do done while case esac function return export local readonly echo cd set unset",
  sql: "select from where join left right inner outer on group by order having insert into values update set delete create table index drop alter and or not null as limit offset distinct count sum avg min max"
};

// One pass, three alternatives at a time: comments, strings, numbers, then a
// word from the keyword set. The output is text nodes plus spans.
export function chatHighlight(code, lang) {
  const keywords = new Set(String(CHAT_CODE_KEYWORDS[String(lang || "").toLowerCase()] || "").split(" ").filter(Boolean));
  const frag = document.createDocumentFragment();
  const pattern = /(\/\/[^\n]*|#[^\n]*|--[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_$][\w$]*)\b/g;
  let last = 0;
  let m;
  const plain = (s) => { if (s) frag.append(document.createTextNode(s)); };
  while ((m = pattern.exec(code))) {
    plain(code.slice(last, m.index));
    if (m[1]) {
      const span = document.createElement("span");
      span.className = "tok-comment";
      span.textContent = m[1];
      frag.append(span);
    } else if (m[2]) {
      const span = document.createElement("span");
      span.className = "tok-string";
      span.textContent = m[2];
      frag.append(span);
    } else if (m[3]) {
      const span = document.createElement("span");
      span.className = "tok-number";
      span.textContent = m[3];
      frag.append(span);
    } else if (m[4] && keywords.has(m[4])) {
      const span = document.createElement("span");
      span.className = "tok-keyword";
      span.textContent = m[4];
      frag.append(span);
    } else {
      plain(m[4]);
    }
    last = pattern.lastIndex;
  }
  plain(code.slice(last));
  return frag;
}

// Mermaid is vendored as its UMD bundle and loaded on the first toggle: the
// bundle attaches itself to `window`, and the theme follows the page at render
// time. Diagrams render strictly — mermaid sanitizes its own output — and a
// broken diagram reports itself instead of a blank card.
let mermaidReady = null;

function mermaidLib() {
  if (!mermaidReady) {
    mermaidReady = new Promise((resolve, reject) => {
      if (window.mermaid) { resolve(window.mermaid); return; }
      // The bundle must load as a classic script: its top-level `var` has to
      // land on `window` for the companion globals to resolve, which an ES
      // module import would not do.
      const script = document.createElement("script");
      script.src = "../vendor/mermaid/mermaid.js";
      script.onload = () => resolve(window.mermaid);
      script.onerror = () => reject(new Error("mermaid 未加载"));
      document.head.append(script);
    }).then((lib) => {
      if (!lib) throw new Error("mermaid 未加载");
      return lib;
    });
  }
  return mermaidReady;
}

async function renderMermaid(code) {
  const lib = await mermaidLib();
  lib.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: document.documentElement.dataset.theme === "dark" ? "dark" : "default"
  });
  const { svg } = await lib.render(`mmd${Math.random().toString(36).slice(2, 9)}`, code);
  const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
  const el = parsed.documentElement;
  if (el.nodeName !== "svg" || el.querySelector("parsererror")) {
    throw new Error("图表输出无法解析");
  }
  return el;
}

export function chatCodeCard(lang, source) {
  const card = document.createElement("div");
  card.className = "chat-code";
  const head = document.createElement("div");
  head.className = "chat-code-head";
  const label = document.createElement("span");
  label.className = "chat-code-lang";
  label.textContent = lang || "text";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "chat-code-copy";
  copy.textContent = "复制";
  head.append(label, copy);
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  if (lang) code.className = `lang-${lang}`;
  code.append(chatHighlight(source, lang));
  pre.append(code);
  card.append(head, pre);
  // ASCII art authored around dual-width CJK (a box drawing with Chinese
  // labels) only aligns in a font whose ASCII is exactly half its CJK
  // advance — SimSun, which zh Windows ships. The pretty Cascadia stack
  // renders CJK at ~1.7 ASCII widths and the art drifts per line.
  if (/[㐀-鿿぀-ヿ가-힯]/.test(source)
    && /[─-╿←-⇿■-◿]/.test(source)) {
    card.classList.add("art");
  }
  if (String(lang || "").toLowerCase() === "mermaid") {
    // A mermaid block ships its own 图表/源码 toggle: the diagram renders on
    // demand (the bundle is heavy and most messages have none), a syntax
    // error reports itself under the card, and 源码 always comes back.
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "chat-code-copy";
    toggle.dataset.mermaidToggle = "";
    toggle.textContent = "图表";
    head.insertBefore(toggle, copy);
    card.classList.add("chat-mermaid");
    let diagramShown = false;
    toggle.addEventListener("click", async () => {
      let host = card.querySelector(".chat-mermaid-host");
      if (!host) {
        host = document.createElement("div");
        host.className = "chat-mermaid-host";
        card.append(host);
      }
      if (diagramShown) {
        diagramShown = false;
        toggle.textContent = "图表";
        host.hidden = true;
        pre.hidden = false;
        return;
      }
      toggle.disabled = true;
      toggle.textContent = "渲染中…";
      try {
        const svg = await renderMermaid(source);
        host.replaceChildren(svg);
        host.hidden = false;
        pre.hidden = true;
        diagramShown = true;
        toggle.textContent = "源码";
      } catch (error) {
        host.textContent = `图表渲染失败：${error?.message || error}`;
        host.hidden = false;
        pre.hidden = true;
      } finally {
        toggle.disabled = false;
      }
    });
  }
  return card;
}

export function chatTable(rows) {
  const split = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
  const scroll = document.createElement("div");
  scroll.className = "chat-table-scroll";
  const table = document.createElement("table");
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const cell of split(rows[0])) {
    const th = document.createElement("th");
    th.append(chatInline(cell));
    headRow.append(th);
  }
  head.append(headRow);
  table.append(head);
  const body = document.createElement("tbody");
  for (const line of rows.slice(2)) {
    const tr = document.createElement("tr");
    for (const cell of split(line)) {
      const td = document.createElement("td");
      td.append(chatInline(cell));
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(body);
  scroll.append(table);
  return scroll;
}

const CHAT_TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

export function renderMarkdown(src) {
  const root = document.createDocumentFragment();
  const lines = String(src || "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").split("\n");
  const isBlock = (ln) => /^\s*```/.test(ln) || /^#{1,6}\s+/.test(ln) ||
    /^\s*([-*+]|\d+[.)])\s+/.test(ln) || /^>\s?/.test(ln) ||
    /^\s*(---|\*\*\*|___)\s*$/.test(ln) || /^\s*\|/.test(ln) || /^\s*\$\$/.test(ln) ||
    /^\s*\\\[/.test(ln) || /^\s*\\begin\{/.test(ln);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }

    const fence = /^\s*```([\w+-]*)/.exec(line);
    if (fence) {
      i += 1;
      const buf = [];
      while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i += 1; }
      i += 1;
      root.append(chatCodeCard(fence[1] || "", buf.join("\n")));
      continue;
    }

    // \[ ... \] — display math in the LaTeX convention, one line or across.
    // Line-level: models emit it bare at the start of an answer's formulas.
    if (/^\s*\\\[/.test(line)) {
      const first = line.replace(/^\s*\\\[/, "");
      const close = first.indexOf("\\]");
      if (close >= 0) {
        root.append(chatMathBlock(first.slice(0, close)));
        i += 1;
        continue;
      }
      const buf = [first];
      i += 1;
      while (i < lines.length) {
        const end = lines[i].indexOf("\\]");
        if (end >= 0) { buf.push(lines[i].slice(0, end)); i += 1; break; }
        buf.push(lines[i]);
        i += 1;
      }
      root.append(chatMathBlock(buf.join("\n").trim()));
      continue;
    }

    // \begin{cases}/aligned/… — models also emit display environments bare.
    // The block runs until the matching \end of the opening environment; a
    // one-line \begin{…}…\end{…} closes on the line it starts on.
    const beginEnv = /^\s*\\begin\{([^}]+)\}/.exec(line);
    if (beginEnv) {
      const env = beginEnv[1];
      const endMarker = `\\end{${env}}`;
      if (line.includes(endMarker)) {
        root.append(chatMathBlock(line.trim()));
        i += 1;
        continue;
      }
      const buf = [line];
      i += 1;
      while (i < lines.length && !lines[i].includes(endMarker)) { buf.push(lines[i]); i += 1; }
      if (i < lines.length) { buf.push(lines[i]); i += 1; }
      root.append(chatMathBlock(buf.join("\n").trim()));
      continue;
    }

    // $$ ... $$ — display math, on one line or spanning several. TeX inside a
    // fenced block never reaches here: the fence path consumed it already.
    if (/^\s*\$\$/.test(line)) {
      const first = line.replace(/^\s*\$\$/, "");
      const close = first.indexOf("$$");
      if (close >= 0) {
        root.append(chatMathBlock(first.slice(0, close)));
        i += 1;
        continue;
      }
      const buf = [first];
      i += 1;
      while (i < lines.length) {
        const end = lines[i].indexOf("$$");
        if (end >= 0) { buf.push(lines[i].slice(0, end)); i += 1; break; }
        buf.push(lines[i]);
        i += 1;
      }
      root.append(chatMathBlock(buf.join("\n").trim()));
      continue;
    }

    // A table starts with a header row followed by a |---|---| separator.
    if (/^\s*\|/.test(line) && i + 1 < lines.length && CHAT_TABLE_SEP.test(lines[i + 1])) {
      const rows = [line];
      i += 1;
      while (i < lines.length && /^\s*\|/.test(lines[i]) && lines[i].includes("|")) { rows.push(lines[i]); i += 1; }
      root.append(chatTable(rows));
      continue;
    }

    const head = /^(#{1,6})\s+(.*)$/.exec(line);
    if (head) {
      const el = document.createElement(`h${head[1].length}`);
      el.append(chatInline(head[2]));
      root.append(el);
      i += 1;
      continue;
    }
    if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) { root.append(document.createElement("hr")); i += 1; continue; }
    if (/^>\s?/.test(line)) {
      const quote = document.createElement("blockquote");
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        const para = document.createElement("p");
        para.append(chatInline(lines[i].replace(/^>\s?/, "")));
        quote.append(para);
        i += 1;
      }
      root.append(quote);
      continue;
    }
    const unordered = /^(\s*)([-*+])\s+(.*)$/.exec(line);
    const ordered = /^(\s*)\d+[.)]\s+(.*)$/.exec(line);
    if (unordered || ordered) {
      // Depth comes from the indent: two spaces or a tab per level, which is
      // what models actually emit. A deeper item nests inside the one above.
      const depthOf = (text) => Math.floor(String(text).replace(/\t/g, "  ").length / 2);
      const isOrdered = Boolean(ordered);
      const baseDepth = depthOf((unordered || ordered)[1]);
      const readItem = (text) => {
        const hit = isOrdered ? /^(\s*)\d+[.)]\s+(.*)$/.exec(text) : /^(\s*)[-*+]\s+(.*)$/.exec(text);
        if (!hit) return null;
        return { depth: depthOf(hit[1]) - baseDepth, text: hit[2] };
      };
      const list = chatList(isOrdered);
      const stack = [{ depth: 0, node: list }];
      while (i < lines.length) {
        const item = readItem(lines[i]);
        if (!item) break;
        const depth = Math.max(0, item.depth);
        while (stack.length > 1 && depth < stack[stack.length - 1].depth) stack.pop();
        if (depth > stack[stack.length - 1].depth) {
          const parent = stack[stack.length - 1].node;
          const lastItem = parent.lastElementChild;
          const nested = chatList(isOrdered);
          if (lastItem) lastItem.append(nested); else parent.append(nested);
          stack.push({ depth, node: nested });
        }
        stack[stack.length - 1].node.append(chatListItem(item.text));
        i += 1;
      }
      root.append(list);
      continue;
    }
    const buf = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !isBlock(lines[i])) { buf.push(lines[i]); i += 1; }
    const para = document.createElement("p");
    buf.forEach((ln, idx) => { if (idx) para.append(document.createElement("br")); para.append(chatInline(ln)); });
    root.append(para);
  }
  return root;
}
