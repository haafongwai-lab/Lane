import path from "node:path";

/**
 * Which project (working directory) a request belongs to.
 *
 * No client has a "project" field; each names its working directory
 * somewhere else in the request, so the place is read from where that client
 * actually puts it:
 *
 *   Codex          x-codex-turn-metadata → workspaces (a path → state map),
 *                  else the <environment_context><cwd> item it sends as input
 *   Claude Code    "Primary working directory: <path>" in its Environment block
 *   others         no signal — the request is grouped under its agent
 *
 * A name that cannot be read is not guessed: the row keeps an empty project
 * rather than inventing a bucket.
 *
 * The journal keeps the answer on every row. Nothing reads it today — the
 * usage page's per-project card is gone — but it is the one field that says
 * where a request came from, and keeping it costs one lookup per request on
 * a value already paid for.
 */

// The Environment block a Claude-shaped client prepends, when it prepends one.
const WORKING_DIRECTORY = /(?:^|\n)\s*[-*]?\s*Primary working directory:\s*([^\r\n]+)/i;
// Codex's environment item.
const ENV_CWD = /<cwd>\s*([^<]+?)\s*<\/cwd>/i;
const WORKSPACE_ROOT = /<workspace_roots>\s*<root>\s*([^<]+?)\s*<\/root>/i;

// Only the head of a body is searched: the Environment block and the
// environment item are both written before the conversation, and a 500 KB
// chat must not be regex-scanned on the request's critical path.
const HEAD_CHARS = 200_000;

export function projectOf(body, headers = {}) {
  const fromHeader = projectFromHeaders(headers);
  if (fromHeader) return fromHeader;
  const text = bodyText(body);
  if (!text) return null;
  const match = ENV_CWD.exec(text) || WORKSPACE_ROOT.exec(text) || WORKING_DIRECTORY.exec(text);
  return match ? projectFromRoot(match[1]) : null;
}

function projectFromHeaders(headers = {}) {
  const raw = headers["x-codex-turn-metadata"];
  if (!raw) return null;
  try {
    const meta = JSON.parse(raw);
    const workspaces = meta?.workspaces;
    // A string or an array is not the path -> state map this header is
    // defined as. Object.keys() on one yields indices ("0"), which used to
    // invent a project named "0" for the whole request.
    if (!workspaces || typeof workspaces !== "object" || Array.isArray(workspaces)) return null;
    const roots = Object.keys(workspaces);
    if (roots.length) return projectFromRoot(roots[0]);
  } catch {}
  return null;
}

// The body as searchable text: its system prompt and the first messages, in
// every shape the three protocols use for them.
function bodyText(body) {
  if (!body || typeof body !== "object") return "";
  const parts = [];
  const push = (value) => {
    if (parts.length > 8) return;
    if (typeof value === "string") parts.push(value);
    else if (Array.isArray(value)) value.forEach(push);
    else if (value && typeof value === "object") push(value.text);
  };
  if (typeof body.system === "string") parts.push(body.system);
  else if (Array.isArray(body.system)) body.system.forEach((part) => push(part?.text));
  if (typeof body.instructions === "string") parts.push(body.instructions);
  // Codex puts its environment item inside `input`; Anthropic clients put the
  // Environment block in the first user message. Both are near the front.
  const list = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages) ? body.messages : [];
  for (const item of list.slice(0, 4)) {
    if (typeof item === "string") parts.push(item);
    else push(item?.content);
  }
  return parts.join("\n").slice(0, HEAD_CHARS);
}

/**
 * A root path as one project: the same directory spelled with either
 * separator, a different drive-letter case, or a trailing slash is one
 * project, not three.
 */
export function projectFromRoot(root) {
  const raw = String(root || "").trim().replace(/^["']|["']$/g, "");
  if (!raw) return null;
  // Windows paths are case-insensitive, and the same directory arrives
  // lowercase from one client and mixed-case from another; the identifier is
  // folded so the buckets hold. The display name keeps what was sent.
  const unified = raw.replace(/\//g, "\\").replace(/\\+$/, "");
  const id = unified.toLowerCase().replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`);
  return { id, name: projectName(unified), root: id };
}

// The last path segment, so a project reads as "lane" rather than as the
// whole home directory it happens to live under.
function projectName(id) {
  const base = path.win32.basename(id);
  return base || id;
}
