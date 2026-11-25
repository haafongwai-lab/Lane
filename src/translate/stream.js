/**
 * Splits a byte stream into whole SSE events, holding back the incomplete
 * tail until more arrives.
 *
 * An event ends at its blank line. `take()` emits only up to that boundary,
 * because an event's `data:` lines concatenate with newlines: flushing each
 * line separately cut a JSON payload wrapped across two `data:` lines into
 * two half-documents that parseSSEData then rejected as non-JSON (502).
 *
 * The buffer is bounded. `take()` only ever emits complete events, so an
 * event that never ends — an upstream stuck mid-write, a proxy feeding
 * garbage — would otherwise grow the buffer for as long as the stream lasts.
 * A probe pushed 40 MB with no newline and the heap grew by 155 MB: nothing
 * stopped it, and parseSSEData's own size guard could not help because it
 * only ever sees a finished payload. The cap is generous enough for any real
 * event (a whole chat completion is kilobytes) and turns the pathological
 * case into the same 502 an unreadable payload produces.
 */
const MAX_BUFFER_CHARS = 8 * 1024 * 1024;

export class SSEDecoder {
  constructor(limit = MAX_BUFFER_CHARS) {
    this.buffer = "";
    this.decoder = new TextDecoder();
    this.limit = limit;
  }

  push(chunk) {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    this.guard();
    return this.take();
  }

  finish() {
    this.buffer += this.decoder.decode();
    this.guard();
    const out = this.take();
    if (this.buffer.trim()) {
      const rest = this.buffer;
      this.buffer = "";
      return `${out}${rest}\n`;
    }
    return out;
  }

  guard() {
    if (this.buffer.length <= this.limit) return;
    // A payload this large is not an event any client can use, and holding it
    // is what turns a broken upstream into a memory leak.
    throw Object.assign(
      new Error(`upstream sent an event longer than ${Math.round(this.limit / 1024 / 1024)} MB`),
      { status: 502, kind: "upstream-unreadable" }
    );
  }

  take() {
    // Everything through the last blank line in the buffer is made of
    // complete events; whatever follows is an event still arriving. A blank
    // line is an empty (or whitespace-only) line, matching the flush rule
    // parseSSEData applies.
    const boundary = /\r?\n[^\S\r\n]*\r?\n/g;
    let end = 0;
    let match;
    while ((match = boundary.exec(this.buffer))) end = match.index + match[0].length;
    if (!end) return "";
    const out = this.buffer.slice(0, end);
    this.buffer = this.buffer.slice(end);
    return out;
  }
}
