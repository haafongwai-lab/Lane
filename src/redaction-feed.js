/**
 * The redaction feed: what the redactor replaced and restored, in order.
 *
 * The 脱敏 page reads this so the user can watch a secret become a
 * placeholder instead of trusting that it did. Entries are deliberately
 * value-free: a row carries a masked preview and the length, never the text.
 * The vault that minted each placeholder is kept in a side map keyed by row
 * id, so `reveal(id)` can answer with the original on demand - in this
 * process only. Nothing here is written to disk, and `list()` returns plain
 * data safe to hand to another window.
 */

/** Values shorter than this are masked whole: a two-character preview of a
 * six-character password would give away a third of it. */
export const PREVIEW_FLOOR = 16;

/** A masked stand-in for a value: first two and last two characters when it
 * is long enough to spare them, bullets otherwise. Newlines are flattened so
 * a PEM block cannot put a second line into the feed. */
export function previewOf(value) {
  const text = String(value ?? "").replace(/[\r\n\t]+/g, " ").trim();
  if (text.length < PREVIEW_FLOOR) return "••••";
  return `${text.slice(0, 2)}…${text.slice(-2)}`;
}

function cleanSource(value) {
  const source = String(value || "").toLowerCase();
  return /^[a-z0-9_-]{1,32}$/.test(source) ? source : "unknown";
}

function cleanPath(value) {
  return String(value || "").replace(/[\u0000-\u001f]/g, "").slice(0, 200);
}

let sequence = 0;

function nextId(now) {
  sequence += 1;
  return `rf-${now.toString(36)}-${sequence.toString(36)}`;
}

export class RedactionFeed {
  constructor({ max = 200, now = () => Date.now() } = {}) {
    this.max = Math.max(1, Number(max) || 200);
    this.now = now;
    this.entries = [];
    this.total = 0;
    this.dropped = 0;
    this.listeners = new Set();
    // row id -> { vault, secretId, source }. Kept apart from `entries` so a
    // serialised row can never reach a Map of plaintext by accident.
    this.links = new Map();
  }

  get size() {
    return this.entries.length;
  }

  /** Records one placeholder issued for `value`. Returns the row id. */
  noteReplacement({ vault, value, type = "secret", source = "unknown", path = "", secretId = null } = {}) {
    const entry = this.push({
      kind: "replace",
      source: cleanSource(source),
      rule: String(type || "secret"),
      path: cleanPath(path),
      preview: previewOf(value),
      length: String(value ?? "").length
    });
    if (vault && secretId) {
      this.links.set(entry.id, { vault, secretId, source: entry.source });
    }
    return entry.id;
  }

  /** Records one placeholder expanded back into the client's response. */
  noteRestore({ value, type = "secret", source = "unknown", path = "" } = {}) {
    return this.push({
      kind: "restore",
      source: cleanSource(source),
      rule: String(type || "secret"),
      path: cleanPath(path),
      preview: previewOf(value),
      length: String(value ?? "").length
    }).id;
  }

  /** Records that a row's original was shown on this machine - no value. */
  noteReveal({ targetId = "", source = "" } = {}) {
    return this.push({
      kind: "reveal",
      source: cleanSource(source),
      rule: "",
      path: "",
      preview: "原文已在本机显示",
      length: 0,
      target: String(targetId || "")
    }).id;
  }

  push(row) {
    const now = Number(this.now()) || Date.now();
    const entry = {
      id: nextId(now),
      at: new Date(now).toISOString(),
      kind: row.kind,
      source: row.source,
      rule: row.rule,
      path: row.path,
      preview: row.preview,
      length: row.length,
      ...(row.target ? { target: row.target } : {})
    };
    this.entries.push(entry);
    this.total += 1;
    while (this.entries.length > this.max) {
      const gone = this.entries.shift();
      this.links.delete(gone.id);
      this.dropped += 1;
    }
    this.emit({ type: "append", rows: [entry] });
    return entry;
  }

  /** The masked snapshot: plain objects, safe to serialise anywhere. */
  list() {
    return this.entries.map((entry) => ({ ...entry }));
  }

  /** Snapshot plus counters, the shape the control plane serves. */
  state() {
    return {
      rows: this.list(),
      total: this.total,
      dropped: this.dropped,
      max: this.max
    };
  }

  /**
   * Returns one original from the owning vault. The only method that can
   * produce plaintext; callers must keep the answer in-process.
   */
  reveal(id) {
    const link = this.links.get(String(id || ""));
    if (!link) {
      return { ok: false, reason: "unknown", message: "这条记录没有可显示的原文" };
    }
    const stored = link.vault?.byId?.get(link.secretId);
    if (!stored) {
      return { ok: false, reason: "expired", message: "原文已随内存中的密钥库清理，无法再显示" };
    }
    // An audit row, never the value: the feed itself is still masked after a
    // reveal, and a second window can see that someone looked.
    this.noteReveal({ targetId: id, source: link.source });
    return { ok: true, value: stored.value };
  }

  /** Removes every row and its link. */
  reset() {
    this.entries = [];
    this.total = 0;
    this.dropped = 0;
    this.links.clear();
    this.emit({ type: "reset" });
  }

  /** Subscribes to `{ type: "append", rows }` / `{ type: "reset" }`. */
  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must not break the request path that recorded
        // the row; the entry is already in the buffer for the next snapshot.
      }
    }
  }
}

/** The process-level feed shared by every provider in this process. */
export const redactionFeed = new RedactionFeed();
