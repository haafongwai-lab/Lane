/**
 * Minimal, behaviour-preserving edits to a TOML document.
 *
 * Ported from magpie's internal/edit/toml.go (the part Lane needs): the
 * client's config.toml belongs to the user, so an edit changes only the
 * lines Lane owns, keeps the file's own line endings, and leaves profiles
 * and unrelated tables byte-for-byte alone. A whole-file parse/rewrite
 * would silently reformat a config with thousands of [projects.*] tables
 * and could turn a hand-written quoted table into a different one.
 *
 * The locators are line-oriented, so they must know which lines are TOML
 * structure and which are text inside a string. A `notes = """ … """` block
 * can contain a line that looks exactly like `[model_providers.lane]`; without
 * that distinction a connect would edit the user's prose or stop scanning a
 * table at the first such line. `lineStructure` below carries the string state
 * across lines and marks every line that starts outside a multiline string.
 */

export function splitLines(text) {
  return { crlf: /\r\n/.test(text), lines: text.split(/\r?\n/) };
}

export function finishLines(lines, crlf) {
  const eol = crlf ? "\r\n" : "\n";
  const body = lines.join(eol).replace(/\s*$/, "");
  return body ? `${body}${eol}` : "";
}

/**
 * Which lines begin outside a TOML string, plus the table headers among them.
 *
 * A line is structural when the previous line did not leave a multiline basic
 * (`"""`) or literal (`'''`) string open. Single-line strings and comments are
 * skipped inside a line so a `#` or a `[` in either cannot fool the scanner.
 * The returned array is indexed with the lines array.
 */
export function lineStructure(lines) {
  const structural = [];
  let open = "";
  for (const line of lines) {
    structural.push(!open);
    let at = 0;
    while (at < line.length) {
      if (open) {
        const close = line.indexOf(open, at);
        if (close < 0) break;
        let backslashes = 0;
        for (let before = close - 1; before >= 0 && line[before] === "\\"; before -= 1) backslashes += 1;
        // In a basic multiline string an escaped delimiter is text, not the
        // end of the string. A literal string has no escapes.
        if (open === '"""' && backslashes % 2 === 1) {
          at = close + 3;
          continue;
        }
        open = "";
        at = close + 3;
        continue;
      }
      const character = line[at];
      if (character === "#") break;
      if (character === '"' || character === "'") {
        const triple = character.repeat(3);
        if (line.startsWith(triple, at)) {
          open = triple;
          at += 3;
          continue;
        }
        // A single-line string ends at its matching quote; a backslash quotes
        // the next character only in a basic string.
        at += 1;
        while (at < line.length) {
          if (character === '"' && line[at] === "\\") {
            at += 2;
            continue;
          }
          if (line[at] === character) {
            at += 1;
            break;
          }
          at += 1;
        }
        continue;
      }
      at += 1;
    }
  }
  return structural;
}

function isTableHeader(line) {
  return /^\s*\[/.test(line);
}

// Codex keeps top-level keys before the first [section]; profiles also set
// model_provider, so never scan past that first header.
export function topLevelEnd(lines, structural = lineStructure(lines)) {
  const end = lines.findIndex((line, at) => structural[at] && isTableHeader(line));
  return end < 0 ? lines.length : end;
}

function keyPattern(key) {
  return new RegExp(`^${escapeRegExp(key)}\\s*=`);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function getTop(text, key) {
  const { lines } = splitLines(text);
  const structural = lineStructure(lines);
  const limit = topLevelEnd(lines, structural);
  const line = lines
    .slice(0, limit)
    .find((entry, at) => structural[at] && keyPattern(key).test(entry));
  if (!line) return "";
  return line.replace(keyPattern(key), "").trim();
}

export function unquote(value = "") {
  return String(value).replace(/^"(.*)"$/, "$1");
}

export function setTop(text, key, rawValue) {
  const { crlf, lines } = splitLines(text);
  const structural = lineStructure(lines);
  const pattern = keyPattern(key);
  const limit = topLevelEnd(lines, structural);
  const index = lines.slice(0, limit).findIndex((line, at) => structural[at] && pattern.test(line));
  const replacement = `${key} = ${rawValue}`;
  if (index >= 0) lines[index] = replacement;
  else lines.unshift(replacement);
  return finishLines(lines, crlf);
}

export function removeTop(text, keys) {
  const { crlf, lines } = splitLines(text);
  const structural = lineStructure(lines);
  const patterns = keys.map(keyPattern);
  const limit = topLevelEnd(lines, structural);
  return finishLines(
    lines.filter((line, index) => index >= limit
      || !structural[index]
      || !patterns.some((pattern) => pattern.test(line))),
    crlf
  );
}

// Codex accepts a quoted or bare table name. Matching only the bare form
// used to leave the user's quoted table behind and add a second one. A
// trailing comment is ordinary TOML after a header, not part of its body;
// without accepting it here a `[model_providers.lane] # mine` header was
// invisible and gained a duplicate beside it.
export function tableMatches(line, name) {
  // Each dotted segment may be quoted on its own: Codex writes both
  // [model_providers.lane] and [model_providers."lane"].
  const segments = String(name).split(".").map(
    (segment) => `(?:"${escapeRegExp(segment)}"|${escapeRegExp(segment)})`
  );
  return new RegExp(`^\\[${segments.join("\\.")}\\][ \\t]*(?:#.*)?$`).test(line);
}

export function tableStart(lines, name, structural = lineStructure(lines)) {
  return lines.findIndex((line, at) => structural[at] && tableMatches(line, name));
}

function tableEnd(lines, start, structural) {
  let end = start + 1;
  while (end < lines.length && !(structural[end] && isTableHeader(lines[end]))) end++;
  return end;
}

/** The table's header and body as text, with its own trailing newline, or "". */
export function getTable(text, name) {
  const { lines } = splitLines(text);
  const structural = lineStructure(lines);
  const start = tableStart(lines, name, structural);
  if (start < 0) return "";
  return `${lines.slice(start, tableEnd(lines, start, structural)).join("\n")}\n`;
}

function collapseBlanks(lines) {
  const out = [];
  let blanks = 0;
  for (const line of lines) {
    if (line.trim()) {
      blanks = 0;
      out.push(line);
      continue;
    }
    blanks += 1;
    if (blanks <= 1) out.push(line);
  }
  return out;
}

/**
 * Replaces every table named `name` with `block` (the first one), or drops
 * them all when block is "". Other tables, including the user's, survive.
 */
export function spliceTable(text, name, block) {
  const { crlf, lines } = splitLines(text);
  const structural = lineStructure(lines);
  if (tableStart(lines, name, structural) < 0) return text;
  const out = [];
  let skipping = false;
  let inserted = false;
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at];
    if (structural[at] && tableMatches(line, name)) {
      skipping = true;
      if (!inserted && block) {
        out.push(...splitLines(block.replace(/\r?\n$/, "")).lines);
        inserted = true;
      }
      continue;
    }
    if (skipping) {
      if (structural[at] && isTableHeader(line)) {
        skipping = false;
        out.push(line);
      }
      continue;
    }
    out.push(line);
  }
  return finishLines(collapseBlanks(out), crlf);
}

export function setTable(text, name, block) {
  return spliceTable(text, name, block);
}

export function removeTable(text, name) {
  return spliceTable(text, name, "");
}