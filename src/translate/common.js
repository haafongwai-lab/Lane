export function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

export function dataURLOf(source) {
  if (!source || typeof source !== "object") return "";
  if (source.type === "base64" && source.data) {
    return `data:${source.media_type || "application/octet-stream"};base64,${source.data}`;
  }
  if (source.type === "url" && source.url) return source.url;
  return "";
}

export function contentParts(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  // A null entry in a content array is malformed input, not a content block.
  // The converters used to dereference it and turn a client error into a 500.
  return content.filter((part) => part && typeof part === "object");
}

export function sseData(event) {
  const payload = typeof event === "string" ? event : JSON.stringify(event);
  // A streaming client dispatches on the SSE `event:` field, not on the JSON
  // `type` inside the data. Anthropic's SDK (Claude Desktop's included) only
  // recognises message_start / content_block_delta / … when that field names
  // them; data-only frames were dropped whole, which is what made Claude
  // Desktop fall back to a non-streamed request and wait for the full answer.
  const name = event && typeof event === "object" && typeof event.type === "string" ? event.type : "";
  return `${name ? `event: ${name}\n` : ""}data: ${payload}\n\n`;
}

// SSE frames one event per blank line, and consecutive data: lines of the
// same event concatenate with a newline — a payload wrapped across two
// data: lines is one JSON document, not two broken ones. Comments (": ping"),
// the [DONE] sentinel and plain-text heartbeats ("data: ping") carry no
// payload and are ignored.
//
// A data: line that is not JSON used to be swallowed here, which turned an
// upstream failure into a successful-looking answer with nothing in it —
// every protocol path downstream then assembles an empty message and
// reports complete. A payload the upstream did send but Lane cannot read
// is an upstream failure, raised as one (502-shaped, so the callers'
// existing error paths surface it). Only the handful of well-known
// keep-alive words are exempt; anything else unreadable stays fatal. The
// cap bounds what a broken upstream can make Lane buffer for one event.
const MAX_SSE_PAYLOAD = 64 * 1024 * 1024;
const HEARTBEAT = /^(?:ping|pong|keep-?alive|heartbeat|hb)$/i;

export function parseSSEData(text) {
  const events = [];
  let data = null;
  const flush = () => {
    if (data == null) return;
    const payload = data;
    data = null;
    const trimmed = payload.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      // Upstreams that put their keep-alive in the data field rather than a
      // comment line still speak SSE: "data: ping" is not a broken answer.
      if (HEARTBEAT.test(trimmed)) return;
      throw Object.assign(
        new Error(`upstream sent a non-JSON SSE payload: ${payload.slice(0, 120)}`),
        { status: 502 }
      );
    }
    events.push(parsed);
  };
  for (const raw of String(text).split(/\r?\n/)) {
    if (raw.startsWith(":")) continue;
    if (raw.startsWith("data:")) {
      const line = raw.slice(5).replace(/^ /, "");
      data = data == null ? line : `${data}\n${line}`;
      if (data.length > MAX_SSE_PAYLOAD) {
        throw Object.assign(new Error("upstream SSE payload exceeds the size limit"), { status: 502 });
      }
      continue;
    }
    if (!raw.trim()) flush();
  }
  flush();
  return events;
}
