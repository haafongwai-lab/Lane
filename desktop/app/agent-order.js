import { toast } from "./shared.js";

/**
 * The AGENT 接入 page's client order.
 *
 * The rows are plain DOM nodes in index.html; the 3s status poll only writes
 * their text and switches, never their position. Reordering by moving the
 * nodes therefore survives every poll, and the sequence itself is saved in
 * console.json (see lane:agent-order in main.js) so the next launch restores
 * it instead of falling back to the default order.
 */

const list = document.querySelector(".agent-list");
let savedOrder = [];
let dirty = false;
let saveSeq = 0;
let dragging = null;

function rows() {
  return [...(list?.querySelectorAll(".agent-row") || [])];
}

function currentOrder() {
  return rows().map((row) => row.dataset.agent);
}

function applyOrder(order) {
  if (!Array.isArray(order)) return;
  const byId = new Map(rows().map((row) => [row.dataset.agent, row]));
  // appendChild moves an existing node; the head is not a .agent-row and so
  // stays first. Unknown ids from a stale save are simply ignored.
  for (const id of order) {
    const row = byId.get(id);
    if (row) list.appendChild(row);
  }
  savedOrder = currentOrder();
}

function clearMarks() {
  for (const row of rows()) row.classList.remove("dragging", "drop-before", "drop-after");
}

function insertBeforeOrAfter(row, target, after) {
  if (after) target.after(row);
  else list.insertBefore(row, target);
}

function isAfter(event, target) {
  const box = target.getBoundingClientRect();
  return event.clientY > box.top + box.height / 2;
}

function onDragStart(event) {
  const row = event.target.closest?.(".agent-row");
  if (!row || !list.contains(row)) return;
  dragging = row;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", row.dataset.agent || "");
  }
  // Set the class one tick later: Chromium snapshots the drag image at
  // dragstart, and a faded ghost reads as a broken row.
  setTimeout(() => row.classList.add("dragging"), 0);
}

function onDragOver(event) {
  if (!dragging) return;
  const target = event.target.closest?.(".agent-row");
  event.preventDefault(); // otherwise Chromium refuses the drop entirely
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  clearMarks();
  if (!target || target === dragging || !list.contains(target)) return;
  target.classList.add(isAfter(event, target) ? "drop-after" : "drop-before");
}

function onDrop(event) {
  if (!dragging) return;
  event.preventDefault();
  const target = event.target.closest?.(".agent-row");
  if (target && target !== dragging && list.contains(target)) {
    insertBeforeOrAfter(dragging, target, isAfter(event, target));
    dirty = true;
  }
  clearMarks();
  dragging = null;
  persist();
}

function onDragEnd() {
  clearMarks();
  dragging = null;
}

// The grip is a button for keyboard users: focus it and press ↑ / ↓. It
// takes the same save path as a mouse drop, so both survive a restart.
function onKeyDown(event) {
  if ((event.key !== "ArrowUp" && event.key !== "ArrowDown") || event.altKey || event.ctrlKey || event.metaKey) return;
  const grip = event.target.closest?.(".agent-grip");
  if (!grip) return;
  const row = grip.closest(".agent-row");
  const sibling = event.key === "ArrowUp" ? row.previousElementSibling : row.nextElementSibling;
  if (!sibling?.classList.contains("agent-row")) return;
  event.preventDefault();
  if (event.key === "ArrowUp") row.before(sibling);
  else sibling.before(row);
  dirty = true;
  persist();
}

async function persist() {
  const order = currentOrder();
  const seq = ++saveSeq;
  try {
    const saved = await window.lane.agentOrder(order);
    // A second drag may have been saved while this one was in flight; its
    // reply is the one that describes the current DOM, not this older one.
    if (seq !== saveSeq) return;
    if (Array.isArray(saved)) applyOrder(saved);
    toast("客户端顺序已保存，下次打开仍按此顺序");
  } catch (error) {
    if (seq !== saveSeq) return;
    applyOrder(savedOrder);
    toast(`顺序保存失败：${error?.message || error}`, true);
  }
}

/** Read the saved sequence once at startup; keep the default if unavailable. */
export async function loadAgentOrder() {
  try {
    const order = await window.lane.agentOrder();
    // A drag that starts before the read returns wins: do not snap the user's
    // new order back to the stored one.
    if (!dirty) applyOrder(order);
  } catch {
    // Offline or an older host: the rows stay in their default order.
  }
}

if (list) {
  list.addEventListener("dragstart", onDragStart);
  list.addEventListener("dragover", onDragOver);
  list.addEventListener("drop", onDrop);
  list.addEventListener("dragend", onDragEnd);
  list.addEventListener("keydown", onKeyDown);
}
