import { $, $$ } from "./util.js";
import { esc } from "../format.js";
import { toast } from "./shared.js";
import { chatAttachImageFile } from "./chat.js";
import { describeCameraError, listCameras, openStream, startDetection, warmGraph, TASKS } from "./camera.js";

/**
 * The 摄像头 page: a local viewfinder with boxes drawn over what the model
 * finds. Everything the user sees here is computed on this machine — the page
 * exists to make that visible, not to send frames anywhere.
 *
 * Stability has two clocks. The boxes in the viewfinder follow every
 * detection frame; the results LIST follows a slower one — labels are held
 * for HOLD_MS after their last sighting and the DOM is repainted at most at
 * LIST_MS and only when its content actually moved. Without that, a label
 * hovering at the score threshold row-blinks several times a second, which is
 * exactly the "识别不稳定" the raw feed produces.
 *
 * Lifecycle is the other risk surface: a stream left running after the view
 * is left keeps the camera light on and the CPU busy, so `stopCamera()` runs
 * on the toggle, on a device switch, when the view is left, and on unload.
 */

const cam = {
  stream: null,
  stopLoop: null,
  mode: "face",
  running: false,
  busy: false,
  // The last frame's result, so switching modes shows the previous frame's
  // boxes rather than an empty list until the next tick.
  boxes: [],
  startedAt: 0,
  frames: 0,
  // label -> { count, score, lastSeen }: the tracked presence of each label.
  tracks: new Map(),
  listTimer: 0,
  lastListKey: ""
};

// How long a label stays listed after its last sighting, and how often the
// results DOM may repaint.
const HOLD_MS = 700;
const LIST_MS = 250;

const video = () => $("#camera-video");
const overlay = () => $("#camera-overlay");

function setError(message) {
  const node = $("#camera-error");
  if (!node) return;
  node.hidden = !message;
  node.textContent = message || "";
}

function setStatus(text) {
  const node = $("#camera-status");
  if (node) node.textContent = text;
}

function setToggleLabel(on) {
  const button = $("#camera-toggle");
  if (!button) return;
  button.textContent = on ? "关闭摄像头" : "开启摄像头";
  button.classList.toggle("danger", on);
}

/** 拍摄提问 needs a live frame; it is meaningless while the camera is off. */
function setAskEnabled(on) {
  const button = $("#camera-ask");
  if (button) button.disabled = !on;
}

/** The current frame as a JPEG file, or null when nothing is playing. */
function captureFrame() {
  const videoNode = $("#camera-video");
  if (!videoNode || !videoNode.videoWidth) return Promise.resolve(null);
  const canvas = document.createElement("canvas");
  canvas.width = videoNode.videoWidth;
  canvas.height = videoNode.videoHeight;
  canvas.getContext("2d").drawImage(videoNode, 0, 0);
  const stamp = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  const name = `拍摄-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}`
    + `-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.jpg`;
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => resolve(blob ? new File([blob], name, { type: "image/jpeg" }) : null),
      "image/jpeg",
      0.92
    );
  });
}

/** Folds one frame's detections into the presence tracks. */
function noteTracks(boxes) {
  const now = Date.now();
  const counts = new Map();
  for (const box of boxes) {
    counts.set(box.label, (counts.get(box.label) || 0) + 1);
  }
  for (const [label, count] of counts) {
    const sample = boxes.find((box) => box.label === label);
    const track = cam.tracks.get(label) || { score: 0, count: 0, lastSeen: 0 };
    // Exponential average smooths the score, so a detection at 0.36 one frame
    // and 0.34 the next does not drag the displayed figure around.
    track.score = track.lastSeen ? track.score * 0.7 + (sample?.score || 0) * 0.3 : (sample?.score || 0);
    track.count = count;
    track.lastSeen = now;
    cam.tracks.set(label, track);
  }
}

/** Rows currently visible: every label seen within HOLD_MS. */
function liveRows() {
  const now = Date.now();
  for (const [label, track] of cam.tracks) {
    if (now - track.lastSeen > HOLD_MS) cam.tracks.delete(label);
  }
  return [...cam.tracks.entries()]
    .map(([label, track]) => ({ label, count: track.count, score: track.score }))
    .sort((a, b) => b.score - a.score);
}

/**
 * Repaints the results list from the tracks — called on a slow interval and
 * forced on state changes. A content key (labels, counts, scores quantised to
 * 5% steps) keeps a repaint from rewriting identical rows.
 */
function renderTracks(force = false) {
  const list = $("#camera-results");
  if (!list) return;
  const rows = liveRows();
  const key = rows.map((row) => `${row.label}:${row.count}:${Math.round(row.score * 20)}`).join("|");
  if (!force && key === cam.lastListKey) return;
  cam.lastListKey = key;
  // Rows list from the top, under the panel head. An idle list is simply
  // blank — the heading names the panel, the viewfinder shows the finding,
  // and a "nothing found" sentence would be noise in both places.
  if (!rows.length) {
    list.innerHTML = "";
    return;
  }
  list.innerHTML = rows.map((row) => `
    <li class="camera-result">
      <span class="camera-result-dot"></span>
      <span class="camera-result-name">${esc(row.label)}${row.count > 1 ? `<b class="camera-result-count">×${row.count}</b>` : ""}</span>
      <span class="camera-result-score" data-tip="${esc(row.label)} · 置信度 ${Math.round(row.score * 100)}%">
        <span class="camera-result-bar"><i style="width:${Math.round(row.score * 100)}%"></i></span>
        ${Math.round(row.score * 100)}%
      </span>
    </li>`).join("");
}

/** Clears the tracks and repaints empty — a mode switch or a camera stop. */
function resetTracks() {
  cam.tracks.clear();
  cam.lastListKey = "";
  renderTracks(true);
}

function renderFps() {
  const node = $("#camera-fps");
  if (!node) return;
  if (!cam.running || !cam.startedAt) { node.textContent = ""; return; }
  const seconds = (Date.now() - cam.startedAt) / 1000;
  node.textContent = seconds > 1 ? `${(cam.frames / seconds).toFixed(0)} 帧/秒` : "";
}

async function fillDevices() {
  const root = $("#camera-device");
  const menu = $("#camera-device-menu");
  if (!root || !menu) return;
  const current = root.dataset.value || "";
  try {
    const cameras = await listCameras();
    // Labels are empty until permission is granted once; the row text then
    // falls back to "摄像头 N", which is what the browser allows.
    const entries = [{ id: "", label: "默认摄像头" }, ...cameras];
    menu.innerHTML = entries.map((camera) => `
      <button type="button" role="menuitemradio" data-value="${esc(camera.id)}"
        data-label="${esc(camera.label)}" aria-checked="${String(camera.id === current)}">${esc(camera.label)}</button>`).join("");
    // A device that has been unplugged cannot stay selected: fall back to the
    // default so the next start does not request a missing exact id.
    if (!entries.some((camera) => camera.id === current)) {
      root.dataset.value = "";
      setDeviceLabel("默认摄像头");
    }
  } catch (error) {
    setError(describeCameraError(error));
  }
}

function selectedDevice() {
  return $("#camera-device")?.dataset.value || "";
}

function setDeviceLabel(label) {
  const node = $("#camera-device-label");
  if (node) node.textContent = label || "默认摄像头";
}

function closeDeviceMenu() {
  const menu = $("#camera-device-menu");
  const trigger = $("#camera-device-trigger");
  if (menu) menu.hidden = true;
  if (trigger) trigger.setAttribute("aria-expanded", "false");
}

function openDeviceMenu() {
  const menu = $("#camera-device-menu");
  const trigger = $("#camera-device-trigger");
  if (!menu || !trigger) return;
  menu.hidden = false;
  // Same flip rule as the egress menu: measure, and open upward when the
  // window edge would clip the list.
  menu.classList.remove("above");
  const rect = trigger.getBoundingClientRect();
  if (window.innerHeight - rect.bottom < menu.offsetHeight + 12) menu.classList.add("above");
  trigger.setAttribute("aria-expanded", "true");
  menu.querySelector('[aria-checked="true"]')?.focus?.();
}

/** Stops the loop and every track, and restores the empty state. */
export function stopCamera({ keepStatus = false } = {}) {
  cam.stopLoop?.();
  cam.stopLoop = null;
  for (const track of cam.stream?.getTracks?.() || []) {
    try { track.stop(); } catch {}
  }
  cam.stream = null;
  cam.running = false;
  cam.boxes = [];
  const videoNode = document.querySelector("#camera-video");
  if (videoNode) { videoNode.srcObject = null; }
  const canvasNode = document.querySelector("#camera-overlay");
  if (canvasNode) {
    const ctx = canvasNode.getContext("2d");
    ctx?.clearRect(0, 0, canvasNode.width, canvasNode.height);
  }
  const empty = document.querySelector("#camera-empty");
  if (empty) empty.hidden = false;
  setToggleLabel(false);
  setAskEnabled(false);
  if (!keepStatus) setStatus("待机");
  clearInterval(cam.listTimer);
  cam.listTimer = 0;
  resetTracks();
  const fps = document.querySelector("#camera-fps");
  if (fps) fps.textContent = "";
}

async function startCamera() {
  if (cam.busy) return;
  cam.busy = true;
  setError("");
  setStatus("正在打开摄像头…");
  try {
    const deviceId = selectedDevice();
    cam.stream = await openStream(deviceId);
    const videoNode = video();
    videoNode.srcObject = cam.stream;
    await videoNode.play().catch(() => {});
    const empty = $("#camera-empty");
    if (empty) empty.hidden = true;
    cam.running = true;
    cam.startedAt = Date.now();
    cam.frames = 0;
    setToggleLabel(true);
    setAskEnabled(true);
    setStatus("识别中");
    // Device labels only become readable after the first successful grant, so
    // the picker is filled again now.
    fillDevices();
    cam.stopLoop = startDetection({
      video: videoNode,
      canvas: overlay(),
      mode: cam.mode,
      onResult: (boxes) => {
        cam.frames += 1;
        cam.boxes = boxes;
        noteTracks(boxes);
        renderFps();
      },
      onNotice: (text) => {
        // A delegate switch is rare and worth one glance; the normal status
        // returns after the toast-length pause.
        setStatus(text);
        setTimeout(() => { if (cam.running) setStatus("识别中"); }, 3000);
      },
      onError: (message) => {
        setError(message);
        setStatus("已停止");
        stopCamera({ keepStatus: true });
      }
    });
    // The results list follows its own slow clock (see HOLD_MS/LIST_MS).
    clearInterval(cam.listTimer);
    cam.listTimer = setInterval(() => renderTracks(), LIST_MS);
    // The video's own failure (unplugged mid-stream) ends the session rather
    // than leaving a frozen frame pretending to be live.
    cam.stream.getVideoTracks().forEach((track) => {
      track.addEventListener("ended", () => stopCamera());
    });
    renderFps();
  } catch (error) {
    setError(describeCameraError(error));
    setStatus("未开启");
    stopCamera({ keepStatus: true });
  } finally {
    cam.busy = false;
  }
}

async function switchMode(mode) {
  if (!Object.prototype.hasOwnProperty.call(TASKS, mode)) return;
  cam.mode = mode;
  $$("#camera-mode button").forEach((button) => {
    button.classList.toggle("active", button.dataset.cameraMode === mode);
  });
  // The mode's graph compiles while the old loop is still finishing its last
  // frame, so the new one starts on a warm runtime.
  warmGraph(mode);
  // Replacing the loop, not restarting the camera: the stream and its
  // permission stay, only the model that reads the frames changes.
  if (cam.running) {
    cam.stopLoop?.();
    resetTracks();
    cam.stopLoop = startDetection({
      video: video(),
      canvas: overlay(),
      mode,
      onResult: (boxes) => {
        cam.frames += 1;
        cam.boxes = boxes;
        noteTracks(boxes);
        renderFps();
      },
      onNotice: (text) => {
        setStatus(text);
        setTimeout(() => { if (cam.running) setStatus("识别中"); }, 3000);
      },
      onError: (message) => {
        setError(message);
        stopCamera({ keepStatus: true });
      }
    });
    resetTracks();
  }
}

export function cameraOnLeave() {
  // Leaving the page must not leave a camera light on. The state is kept out
  // of the way: coming back is one click, not a re-grant.
  if (cam.running) stopCamera();
}

// ---- 待机唤醒 --------------------------------------------------------------
//
// The camera doubles as a light and presence sensor: a 32×18 downscale of the
// frame gives the average luminance, and the mode's own result rows say
// whether a person is present. When the user has been away (system idle past
// ARM_IDLE_S) and a trigger fires, the display is nudged awake through the
// main process and Lane comes back to the front. The physical limit is stated
// in the page: a true S3 sleep cuts power to the camera, so there is nothing
// left to sense — this covers the timed-out display and the locked session,
// where the system still runs.
const ARM_IDLE_S = 60;
const LIGHT_JUMP = 40;
const PERSON_MS = 1500;
const WAKE_COOLDOWN_MS = 30000;
const LUMA_W = 32;
const LUMA_H = 18;

const wake = {
  enabled: false, light: true, person: true,
  luma: null, minLuma: null, idleSeconds: 0, locked: false,
  personSince: 0, lastWake: 0
};

let lumaCanvas = null;

function sampleLuminance() {
  const videoNode = $("#camera-video");
  if (!videoNode || !videoNode.videoWidth) return null;
  if (!lumaCanvas) lumaCanvas = document.createElement("canvas");
  lumaCanvas.width = LUMA_W;
  lumaCanvas.height = LUMA_H;
  const c = lumaCanvas.getContext("2d", { willReadFrequently: true });
  c.drawImage(videoNode, 0, 0, LUMA_W, LUMA_H);
  const { data } = c.getImageData(0, 0, LUMA_W, LUMA_H);
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  return sum / (data.length / 4);
}

/** Person presence by mode: faces, skeletons, the segmenter's person ratio. */
function personVisible() {
  if (cam.mode === "face" || cam.mode === "pose") return cam.boxes.length > 0;
  if (cam.mode === "segment") return (cam.boxes[0]?.score || 0) >= 0.15;
  if (cam.mode === "object") return cam.boxes.some((box) => box.name === "person");
  return false; // gesture mode: a hand is not the person being home
}

function wakeStateText() {
  if (!cam.running) return "开启摄像头后生效。系统空闲 1 分钟后布防。";
  const luma = wake.luma == null ? "—" : wake.luma;
  if (wake.idleSeconds >= ARM_IDLE_S) {
    return `布防中 · 空闲 ${wake.idleSeconds}s · 亮度 ${luma}${wake.locked ? " · 屏幕已锁" : ""}`;
  }
  return `摄像头运行中 · 空闲 ${wake.idleSeconds}s，1 分钟后布防`;
}

async function fireWake(reason) {
  wake.lastWake = Date.now();
  wake.minLuma = null;
  wake.personSince = 0;
  try {
    const result = await window.lane.wakeDisplay();
    toast(`已唤醒屏幕（${reason}）${result?.locked ? " · 屏幕已锁" : ""}`);
  } catch (error) {
    toast(`唤醒失败：${error?.message || error}`, true);
  }
  const node = $("#camera-wake-state");
  if (node) node.textContent = `已唤醒（${reason}）`;
}

/** The wake sampler: slow clock, no-op unless the switch is on and the
 * camera runs. Arms on system idle, then watches for the enabled triggers. */
async function wakeTick() {
  if (!wake.enabled || !cam.running) return;
  try {
    const state = await window.lane.systemState();
    wake.idleSeconds = state?.idleSeconds || 0;
    wake.locked = Boolean(state?.locked);
  } catch {}
  const armed = wake.idleSeconds >= ARM_IDLE_S;
  const luma = sampleLuminance();
  wake.luma = luma == null ? null : Math.round(luma);
  if (armed && luma != null) {
    wake.minLuma = wake.minLuma == null ? luma : Math.min(wake.minLuma, luma);
    const cooled = Date.now() - wake.lastWake >= WAKE_COOLDOWN_MS;
    if (wake.light && cooled && luma - wake.minLuma >= LIGHT_JUMP) {
      await fireWake("亮度上升");
      return;
    }
  }
  if (armed && wake.person && personVisible()) {
    if (!wake.personSince) wake.personSince = Date.now();
    const cooled = Date.now() - wake.lastWake >= WAKE_COOLDOWN_MS;
    if (cooled && Date.now() - wake.personSince >= PERSON_MS) {
      await fireWake("检测到人");
      return;
    }
  } else {
    wake.personSince = 0;
  }
  const node = $("#camera-wake-state");
  if (node) node.textContent = wakeStateText();
}

function wakePrefsLoad() {
  wake.enabled = localStorage.getItem("lane.cameraWake.enabled") === "1";
  wake.light = localStorage.getItem("lane.cameraWake.light") !== "0";
  wake.person = localStorage.getItem("lane.cameraWake.person") !== "0";
}

function wakePrefsApply() {
  const box = $("#camera-wake");
  const light = $("#camera-wake-light");
  const person = $("#camera-wake-person");
  const opts = $("#camera-wake-opts");
  if (box) box.checked = wake.enabled;
  if (light) light.checked = wake.light;
  if (person) person.checked = wake.person;
  if (opts) opts.hidden = !wake.enabled;
}

/** First visit wiring: the mode tabs, the toggle, the device picker menu. */
export function initCamera() {
  if (initCamera.done) return;
  initCamera.done = true;

  $$("#camera-mode button").forEach((button) => {
    button.addEventListener("click", () => switchMode(button.dataset.cameraMode));
  });

  $("#camera-toggle")?.addEventListener("click", () => {
    if (cam.running) stopCamera();
    else startCamera();
  });

  $("#camera-refresh")?.addEventListener("click", async () => {
    await fillDevices();
    toast("设备列表已刷新");
  });

  // 拍摄提问: capture the live frame, walk to the chat view, and land it in
  // the attachment tray there. The question itself stays with the asker —
  // the capture costs nothing until a turn is actually sent.
  $("#camera-ask")?.addEventListener("click", async () => {
    const file = await captureFrame();
    if (!file) {
      toast("当前没有可拍摄的画面", true);
      return;
    }
    // Going through the nav's own click is deliberate: it is also what stops
    // the stream, so leaving the view never leaves the camera running behind
    // the chat page.
    document.querySelector('.nav[data-view="chat"]')?.click();
    await chatAttachImageFile(file);
    toast("画面已附到问答，输入你想问的");
  });

  // The device picker is the same menu pattern as the egress select: a quiet
  // trigger, a padded popover, click-outside and Escape to close.
  $("#camera-device-trigger")?.addEventListener("click", (event) => {
    event.stopPropagation();
    const menu = $("#camera-device-menu");
    if (!menu) return;
    if (menu.hidden) {
      openDeviceMenu();
      // The list refreshes while open, so a device plugged in a moment ago
      // shows up without closing and reopening the menu.
      fillDevices();
    } else {
      closeDeviceMenu();
    }
  });

  $("#camera-device-menu")?.addEventListener("click", (event) => {
    const item = event.target.closest("[data-value]");
    if (!item) return;
    const root = $("#camera-device");
    if (!root) return;
    root.dataset.value = item.dataset.value;
    setDeviceLabel(item.dataset.label);
    for (const entry of $$("#camera-device-menu [data-value]")) {
      entry.setAttribute("aria-checked", String(entry.dataset.value === item.dataset.value));
    }
    closeDeviceMenu();
    // A device change mid-stream needs the old stream closed first: two open
    // streams can fight for the same device on Windows.
    if (cam.running) {
      stopCamera({ keepStatus: true });
      startCamera();
    }
  });

  document.addEventListener("click", (event) => {
    const menu = $("#camera-device-menu");
    if (!menu || menu.hidden) return;
    if (event.target.closest("#camera-device")) return;
    closeDeviceMenu();
  });

  document.addEventListener("keydown", (event) => {
    const menu = $("#camera-device-menu");
    if (!menu || menu.hidden) return;
    if (event.key !== "Escape") return;
    closeDeviceMenu();
    $("#camera-device-trigger")?.focus?.();
  });

  // Unloading the page (window close, reload) stops the camera too.
  window.addEventListener("pagehide", () => stopCamera({ keepStatus: true }));

  fillDevices();
  // 待机唤醒: toggles persist in localStorage; the sampler ticks on a slow
  // clock and no-ops unless the camera runs and the switch is on.
  wakePrefsLoad();
  wakePrefsApply();
  $("#camera-wake")?.addEventListener("change", () => {
    wake.enabled = $("#camera-wake")?.checked || false;
    localStorage.setItem("lane.cameraWake.enabled", wake.enabled ? "1" : "0");
    wakePrefsApply();
  });
  for (const [id, key] of [["camera-wake-light", "light"], ["camera-wake-person", "person"]]) {
    $(`#${id}`)?.addEventListener("change", () => {
      wake[key] = $(`#${id}`)?.checked || false;
      localStorage.setItem(`lane.cameraWake.${key}`, wake[key] ? "1" : "0");
    });
  }
  setInterval(() => wakeTick(), 2000);
  // The WASM graph compiles while the page is open, not on the first frame
  // after 开启摄像头 — the one-time freeze read as instability.
  warmGraph();
  resetTracks();
}
