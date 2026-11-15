/**
 * 会话的消息树与分支代数。
 *
 * 设计移植自 deepseek-ai/chat-demo 的 branches.ts：一棵扁平的消息树——
 * 每条消息记一个 parentId，"当前选中哪一版"记在父节点上。这样每条分支
 * 都记得自己的续写：切回旧版本时，下面的对话也跟着回到当时的走向。
 * 全部是纯函数，输入输出都是普通对象，方便测试与持久化。
 */

let seq = 0;
function msgId() {
  seq = (seq + 1) % 1000;
  return `m${Date.now().toString(36)}${seq.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

/** A fresh session record; messages may be raw and get normalized in. */
export function createSession({ id, title = "", titleManual = false, messages = [] } = {}) {
  return normalizeSession({ id, title, titleManual, messages });
}

/** The next visible node follows the recorded selection, else the first child. */
function childrenOf(session, id) {
  return session.messages.filter((msg) => msg.parentId === id);
}

export function getMessage(session, id) {
  return session.messages.find((msg) => msg.id === id) || null;
}

export function touchSession(session) {
  session.updatedAt = Date.now();
}

/**
 * Accepts a session-shaped object and returns one with every invariant held:
 * linear legacy arrays (messages without parent links) are chained in order,
 * rootMessageId falls back to the first root-level message.
 */
export function normalizeSession(raw = {}) {
  const session = {
    id: String(raw.id || msgId()),
    title: String(raw.title ?? ""),
    titleManual: Boolean(raw.titleManual),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    messages: [],
    rootMessageId: null
  };
  const incoming = Array.isArray(raw.messages) ? raw.messages : [];
  const linear = incoming.some((msg) => msg && msg.parentId === undefined);
  let prevId = null;
  for (const msg of incoming) {
    if (!msg || typeof msg !== "object") continue;
    session.messages.push({
      id: String(msg.id ?? msgId()),
      role: msg.role === "assistant" ? "assistant" : "user",
      content: typeof msg.content === "string" || Array.isArray(msg.content) ? msg.content : "",
      attachments: Array.isArray(msg.attachments) && msg.attachments.length ? msg.attachments : undefined,
      parentId: linear ? prevId : (msg.parentId ?? null),
      selectedChildId: linear ? undefined : (msg.selectedChildId ?? undefined),
      at: Number(msg.at) || Date.now()
    });
    prevId = session.messages[session.messages.length - 1].id;
  }
  session.rootMessageId = linear
    ? (session.messages[0]?.id ?? null)
    : (raw.rootMessageId ?? session.messages.find((msg) => msg.parentId === null)?.id ?? null);
  return session;
}

/**
 * The single visible path, used for BOTH rendering and request context: walk
 * from the root, following each node's recorded selection, else its first
 * child. The cycle guard is belt and braces — records only link forward by
 * construction, but an imported file may not.
 */
export function getVisiblePath(session) {
  const messages = session?.messages || [];
  if (!messages.length) return [];
  let node = (session.rootMessageId && getMessage(session, session.rootMessageId))
    || messages.find((msg) => msg.parentId === null)
    || messages[0];
  const path = [];
  while (node && !path.some((seen) => seen.id === node.id)) {
    path.push(node);
    const kids = childrenOf(session, node.id);
    if (!kids.length) break;
    node = (node.selectedChildId && getMessage(session, node.selectedChildId)) || kids[0];
  }
  return path;
}

/**
 * The only way messages enter a session: mint records from specs, chain them
 * to `parentId` (null = a new root, for an edited first question), and flip
 * the parent's selection onto the first new message — the visible path moves
 * to the new branch while the old one stays switchable.
 */
export function appendBranch(session, parentId, specs) {
  const created = [];
  let chain = parentId ?? null;
  for (const spec of specs) {
    const msg = {
      id: msgId(),
      role: spec.role === "assistant" ? "assistant" : "user",
      content: spec.content ?? "",
      attachments: Array.isArray(spec.attachments) && spec.attachments.length ? spec.attachments : undefined,
      parentId: chain,
      selectedChildId: undefined,
      at: Date.now()
    };
    session.messages.push(msg);
    created.push(msg);
    chain = msg.id;
  }
  if (!created.length) return created;
  touchSession(session);
  if (parentId == null) session.rootMessageId = created[0].id;
  else {
    const parent = getMessage(session, parentId);
    if (parent) parent.selectedChildId = created[0].id;
  }
  return created;
}

/**
 * Which sibling a message's parent currently shows: ids in creation order
 * plus the active index — the ‹ i / n › switcher's data. Messages with a
 * single version get no entry.
 */
export function buildVersions(session) {
  const groups = new Map();
  for (const msg of session.messages) {
    const key = msg.parentId ?? null;
    const ids = groups.get(key) || [];
    ids.push(msg.id);
    groups.set(key, ids);
  }
  const versions = new Map();
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    const active = visibleSibling(session, ids);
    ids.forEach((id, index) => versions.set(id, { ids, index: active ? ids.indexOf(active) : index }));
  }
  return versions;
}

// The sibling the visible path actually passes through, so the switcher
// shows the real position after a partial walk (a broken import, say).
function visibleSibling(session, ids) {
  const path = getVisiblePath(session);
  for (const node of path) if (ids.includes(node.id)) return node.id;
  return null;
}

/** Flip the visible branch to `messageId`'s version. Returns whether it moved. */
export function selectVersion(session, messageId) {
  const msg = getMessage(session, messageId);
  if (!msg) return false;
  const siblings = childrenOf(session, msg.parentId);
  if (!siblings.some((sibling) => sibling.id === messageId)) return false;
  if (msg.parentId == null) session.rootMessageId = messageId;
  else {
    const parent = getMessage(session, msg.parentId);
    if (parent) parent.selectedChildId = messageId;
  }
  touchSession(session);
  return true;
}
