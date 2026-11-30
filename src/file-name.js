/**
 * One sanitizer for every file name a saved export suggests.
 *
 * The renderer/model supplies the title, and Windows is stricter than a
 * display string: it forbids `\ / : * ? " < > |` and the C0 controls, silently
 * strips trailing dots and spaces, and reserves CON/PRN/AUX/NUL/COM1-9/LPT1-9
 * (with any extension) as device names. A title that hits one of those used to
 * pre-fill the save dialog with a path Windows cannot create, so the export
 * failed for no reason the user could see.
 */

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * A safe base name (no extension).
 *
 * `spaces: "dash"` is the poster convention; documents keep their spaces.
 * Leading/trailing dots and spaces are trimmed because Windows would trim
 * them too, and the stem is length-limited so `stem + ".docx"` stays legal.
 */
export function safeFileStem(value, { fallback = "document", max = 60, spaces = "keep" } = {}) {
  let text = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "");
  text = spaces === "dash" ? text.replace(/\s+/g, "-") : text.replace(/\s+/g, " ").trim();
  let base = text
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[. ]+|[. ]+$/g, "");
  base = base.slice(0, Math.max(1, max)).replace(/[. ]+$/g, "");
  if (!base) base = String(fallback || "document");
  // CON.docx is the console device, not a file: prefixing keeps it a file.
  if (WINDOWS_RESERVED.test(base)) base = `_${base}`;
  return base;
}