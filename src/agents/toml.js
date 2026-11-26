/**
 * Minimal, behaviour-preserving edits to a TOML document.
 *
 * Ported from magpie's internal/edit/toml.go (the part Lane needs): the
 * client's config.toml belongs to the user, so an edit changes only the
 * lines Lane owns, keeps the file's own line endings, and leaves profiles
 * and unrelated tables byte-for-byte alone. A whole-file parse/rewrite
 * would silently reformat a config with thousands of [projects.*] tables
 * and could turn a hand-written quoted table into a different one.
 */

export function splitLines(text) {
  return { crlf: /\r\n/.test(text), lines: text.split(/\r?\n/) };
}

export function finishLines(lines, crlf) {
  const eol = crlf ? "\r\n" : "\n";
  const body = lines.join(eol).replace(/\s*$/, "");
  return body ? `${body}${eol}` : "";
}

// Codex keeps top-level keys before the first [section]; profiles also set
// model_provider, so never scan past that first header.
export function topLevelEnd(lines) {
  const end = lines.findIndex((line) => /^\s*\[/.test(line));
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
  const line = lines
    .slice(0, topLevelEnd(lines))
    .find((entry) => keyPattern(key).test(entry));
  if (!line) return "";
  return line.replace(keyPattern(key), "").trim();
}

export function unquote(value = "") {
  return String(value).replace(/^"(.*)"$/, "$1");
}

export function setTop(text, key, rawValue) {
  const { crlf, lines } = splitLines(text);
  const pattern = keyPattern(key);
  const index = lines.slice(0, topLevelEnd(lines)).findIndex((line) => pattern.test(line));
  const replacement = `${key} = ${rawValue}`;
  if (index >= 0) lines[index] = replacement;
  else lines.unshift(replacement);
  return finishLines(lines, crlf);
}

export function removeTop(text, keys) {
  const { crlf, lines } = splitLines(text);
  const patterns = keys.map(keyPattern);
  const limit = topLevelEnd(lines);
  return finishLines(
    lines.filter((line, index) => index >= limit || !patterns.some((pattern) => pattern.test(line))),
    crlf
  );
}

// Codex accepts a quoted or bare table name. Matching only the bare form
// used to leave the user's quoted table behind and add a second one.
export function tableMatches(line, name) {
  // Each dotted segment may be quoted on its own: Codex writes both
  // [model_providers.lane] and [model_providers."lane"].
  const segments = String(name).split(".").map(
    (segment) => `(?:"${escapeRegExp(segment)}"|${escapeRegExp(segment)})`
  );
  return new RegExp(`^\\[${segments.join("\\.")}\\][ \\t]*$`).test(line);
}

export function tableStart(lines, name) {
  return lines.findIndex((line) => tableMatches(line, name));
}

function tableEnd(lines, start) {
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  return end;
}

/** The table's header and body as text, with its own trailing newline, or "". */
export function getTable(text, name) {
  const { lines } = splitLines(text);
  const start = tableStart(lines, name);
  if (start < 0) return "";
  return `${lines.slice(start, tableEnd(lines, start)).join("\n")}\n`;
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
  if (tableStart(lines, name) < 0) return text;
  const out = [];
  let skipping = false;
  let inserted = false;
  for (const line of lines) {
    if (tableMatches(line, name)) {
      skipping = true;
      if (!inserted && block) {
        out.push(...splitLines(block.replace(/\r?\n$/, "")).lines);
        inserted = true;
      }
      continue;
    }
    if (skipping) {
      if (/^\s*\[/.test(line)) {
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
