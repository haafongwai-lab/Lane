import { createHash } from "node:crypto";

/**
 * Which conversation a request belongs to.
 *
 * The cache-stall diagnosis needs this and nothing had it: a journal row names
 * its account, model and project directory, but a directory is not a
 * conversation, and grouping by account+model let two concurrent
 * conversations on the same model break each other's stall run — a real run
 * looked interrupted because the other chat's row sat between its own.
 *
 * Lane is a stateless gateway, so it is never *told* a conversation id by a
 * client that does not have one to give. Two sources, in order:
 *
 *   1. An id the client states (a header or a body field). Preferred because
 *      it is exact, and hashed so no client identifier reaches the journal.
 *   2. A fingerprint of what stays fixed for the life of a conversation: the
 *      system prompt plus the first user message. Every turn resends both, so
 *      the fingerprint holds across turns while two chats that merely share a
 *      model get different ones.
 *
 * The fingerprint is a heuristic and is treated as one. A client that sends
 * only the latest turn gives a different fingerprint each time, which yields
 * no run and therefore no flag — silence, not a wrong diagnosis. Two chats
 * opened with a byte-identical system prompt and first question collide; the
 * only consequence is that their runs are judged together.
 *
 * Cost is bounded: only the head of the body is read, and the digest is
 * 12 hex characters, so a 500 KB prompt is never hashed whole on the request
 * path.
 */

// The head a fingerprint is taken from. A system prompt plus an opening
// question is far below this; the cap is what keeps a huge pasted document
// from being hashed in full.
const HEAD_CHARS = 8_000;

// Headers a client may use to state the conversation it is continuing. Only
// used when present; most clients send none.
const ID_HEADERS = [
  "x-conversation-id",
  "x-session-id",
  "x-thread-id",
  "conversation-id",
  "session-id"
];

// Body fields that name a conversation, in the shapes the three protocols use.
const ID_FIELDS = ["conversation_id", "conversationId", "thread_id", "session_id", "sessionId"];

function digest(text) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 12);
}

/** An id the client stated, or "" — never guessed from a coincidental field. */
function statedId(body, headers = {}) {
  for (const name of ID_HEADERS) {
    const value = headers[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const field of ID_FIELDS) {
    const value = body?.[field];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const meta = body?.metadata;
  if (meta && typeof meta === "object") {
    for (const field of ID_FIELDS) {
      const value = meta[field];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return "";
}

/** The text of a message's content, in every shape the protocols use for it. */
function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (typeof part === "string") parts.push(part);
    else if (part && typeof part === "object" && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("\n");
}

/** Joins the head parts without materializing the whole prompt first. */
function joinHead(parts, limit = HEAD_CHARS) {
  let out = "";
  for (const part of parts) {
    if (!part) continue;
    const separator = out ? "\n\u0000\n" : "";
    if (out.length + separator.length >= limit) break;
    out += separator;
    out += part.slice(0, limit - out.length);
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

/** The conversation's fixed head: system prompt, then the opening user turn. */
function headText(body) {
  if (!body || typeof body !== "object") return "";
  const parts = [];
  if (typeof body.system === "string") parts.push(body.system);
  else if (Array.isArray(body.system)) {
    // Preserve the old `map(...).join("\n")` fingerprint for normal arrays,
    // but stop once the head budget is spent instead of building a huge
    // intermediate string from a pasted document.
    let joined = "";
    for (const part of body.system) {
      const text = contentText(part?.text ?? part);
      const separator = joined ? "\n" : "";
      if (joined.length + separator.length >= HEAD_CHARS) break;
      joined += separator + text.slice(0, HEAD_CHARS - joined.length - separator.length);
      if (joined.length >= HEAD_CHARS) break;
    }
    parts.push(joined);
  }
  if (typeof body.instructions === "string") parts.push(body.instructions);
  // The first user turn, whichever field carries it: Messages uses
  // `messages`, Responses uses `input`, and Responses also accepts a bare
  // string input for a single-turn call.
  if (typeof body.input === "string") parts.push(body.input);
  const list = Array.isArray(body.input) ? body.input : Array.isArray(body.messages) ? body.messages : [];
  for (const item of list) {
    if (typeof item === "string") {
      parts.push(item);
      break;
    }
    if (!item || typeof item !== "object") continue;
    if (item.role && item.role !== "user") continue;
    const text = contentText(item.content);
    if (text) {
      parts.push(text);
      break;
    }
  }
  return joinHead(parts);
}

/**
 * The conversation key for one request, or "" when the body names nothing.
 *
 * Prefixed `id:` or `h:` so a stated id and a fingerprint can never collide
 * into one group, and so a reader can tell which kind it is looking at.
 */
export function conversationOf(body, headers = {}) {
  const stated = statedId(body, headers);
  if (stated) return `id:${digest(stated)}`;
  const head = headText(body);
  return head ? `h:${digest(head)}` : "";
}
