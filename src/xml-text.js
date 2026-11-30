/**
 * Characters XML 1.0 forbids outright.
 *
 * A bare NUL (or any of \u0001-\u0008, \u000B, \u000C, \u000E-\u001F, or the
 * two noncharacters \uFFFE/\uFFFF) makes Word, Excel and PowerPoint report a
 * whole OOXML part as corrupt. A chat answer can carry them (a pasted binary
 * blob, a mangled tool result), so every writer strips them before escaping.
 * Tab, newline and carriage return stay — they are legal and meaningful.
 */
export const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

/** Drops the characters XML 1.0 cannot carry at all. */
export function stripXmlInvalid(value) {
  return String(value ?? "").replace(XML_INVALID, "");
}