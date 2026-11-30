/**
 * Live repetition guard for streamed answers.
 *
 * A degenerate model can fall into a short-phrase loop — "重复了重复了重复了…"
 * ran until the token cap in a real session, burning the whole output budget on
 * noise. The honest cure is to stop paying for it: while the stream accumulates,
 * the tail is checked for a pure loop (the same chunk over and over, ending at
 * the current end of the text), and once it crosses the thresholds here the
 * caller aborts the read and keeps the text up to where the loop began.
 *
 * Pure and small on purpose: only the tail is examined, only O(maxLoop × span)
 * characters are touched per check, and the thresholds sit far above anything
 * legitimate prose does — an ellipsis run, a doubled phrase, a table row
 * repeated twice all stay far below them.
 */

const DEFAULTS = { maxLoop: 32, minSpan: 36 };

/**
 * How many consecutive repeats of a chunk of length L count as a loop.
 * Single characters need a very long run (an ellipsis is normal typing);
 * short words and phrases trip at a dozen repeats; long chunks need only
 * eight. All of them imply the minSpan below, so a run this long is never
 * ambiguous.
 */
function repeatsNeeded(loopLength) {
  if (loopLength === 1) return 36;
  if (loopLength <= 4) return 12;
  return 8;
}

// A repeated chunk with no letters or digits is almost always formatting:
// Markdown rules, box drawing, long `=` lines. A run of them is not evidence
// of a degenerate model, and truncating an answer at a separator loses
// perfectly good content. Letters, digits and CJK still trip the guard.
const FORMATTING_CHUNK = /^[^\p{L}\p{N}]+$/u;

/**
 * The loop the text currently ends in, or null.
 * Returns { start, loop, count }: everything from `start` on is `count`
 * consecutive copies of `loop`, and `start` is where the caller should cut.
 */
export function repetitionLoop(text, { maxLoop = DEFAULTS.maxLoop, minSpan = DEFAULTS.minSpan } = {}) {
  const tail = String(text || "");
  const end = tail.length;
  // Shorter than any threshold can reach: nothing to judge yet.
  if (end < Math.min(minSpan, 30)) return null;
  for (let length = 1; length <= maxLoop && length * repeatsNeeded(length) <= end; length++) {
    const chunk = tail.slice(end - length);
    if (FORMATTING_CHUNK.test(chunk)) continue;
    let count = 1;
    // Walk backwards while the preceding chunk matches; a cap keeps a
    // pathological run from scanning the whole string more than once.
    while (count < 200
      && tail.slice(end - (count + 1) * length, end - count * length) === chunk) {
      count++;
    }
    if (count >= repeatsNeeded(length) && count * length >= minSpan) {
      return { start: end - count * length, loop: chunk, count };
    }
  }
  return null;
}

/** The text with its trailing loop removed — the caller keeps this much. */
export function withoutRepetitionLoop(text, found = repetitionLoop(text)) {
  if (!found) return String(text || "");
  return String(text || "").slice(0, found.start);
}
