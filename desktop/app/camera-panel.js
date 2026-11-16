import { $, $$ } from "./util.js";
import { esc } from "../format.js";
import { toast } from "./shared.js";
import { describeCameraError, listCameras, openStream, startDetection } from "./camera.js";

/**
 * The 摄像头 page: a local viewfinder with boxes drawn over what the model
 * finds. Everything the user sees here is computed on this machine — the page
 * exists to make that visible, not to send frames anywhere.
 *
 * Lifecycle is the whole risk surface for a camera page: a stream left running
 * after the view is left keeps the camera light on and the CPU busy. So the
 * stream and the detection loop are torn down by `stopCamera()`, which runs on
 * the toggle, on a device switch, when the view is left, and on unload.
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
  frames: 0
};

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

function renderResults(boxes) {
  const list = $("#camera-results");
  if (!list) return;
  if (!boxes.length) {
    list.innerHTML = `<li class="camera-results-empty">${cam.mode === "face" ? "没有检测到人脸" : "没有识别到物体"}</li>`;
    return;
  }
  // Grouped by label so a scene with three cups reads as one row, not three.
  const grouped = new Map();
  for (const box of boxes) {
    const key = box.label;
    const row = grouped.get(key);
    if (row) {
      row.count += 1;
      row.score = Math.max(row.score, box.score || 0);
    } else {
      grouped.set(key, { label: key, count: 1, score: box.score || 0 });
    }
  }
  const rows = [...grouped.values()].sort((a, b) => b.score - a.score);
  list.innerHTML = rows.map((row) => `
    <li class="camera-result">
      <span class="camera-result-name">${esc(row.label)}${row.count > 1 ? ` ×${row.count}` : ""}</span>
      <span class="camera-result-score">${Math.round(row.score * 100)}%</span>
    </li>`).join("");
}

function renderFps() {
  const node = $("#camera-fps");
  if (!node) return;
  if (!cam.running || !cam.startedAt) { node.textContent = ""; return; }
  const seconds = (Date.now() - cam.startedAt) / 1000;
  node.textContent = seconds > 1 ? `${(cam.frames / seconds).toFixed(0)} 帧/秒` : "";
}

async function fillDevices() {
  const select = $("#camera-device");
  if (!select) return;
  const current = select.value;
  try {
    const cameras = await listCameras();
    // Labels are empty until permission is granted once; the option text then
    // falls back to "摄像头 N", which is what the browser allows.
    select.innerHTML = `<option value="">默认摄像头</option>`
      + cameras.map((camera) => `<option value="${esc(camera.id)}">${esc(camera.label)}</option>`).join("");
    if (cameras.some((camera) => camera.id === current)) select.value = current;
  } catch (error) {
    setError(describeCameraError(error));
  }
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
  if (!keepStatus) setStatus("待机");
  renderResults([]);
  const fps = document.querySelector("#camera-fps");
  if (fps) fps.textContent = "";
}

async function startCamera() {
  if (cam.busy) return;
  cam.busy = true;
  setError("");
  setStatus("正在打开摄像头…");
  try {
    const deviceId = $("#camera-device")?.value || "";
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
        renderResults(boxes);
        renderFps();
      },
      onError: (message) => {
        setError(message);
        setStatus("已停止");
        stopCamera({ keepStatus: true });
      }
    });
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
  if (!["face", "object"].includes(mode)) return;
  cam.mode = mode;
  $$("#camera-mode button").forEach((button) => {
    button.classList.toggle("active", button.dataset.cameraMode === mode);
  });
  // Replacing the loop, not restarting the camera: the stream and its
  // permission stay, only the model that reads the frames changes.
  if (cam.running) {
    cam.stopLoop?.();
    cam.stopLoop = startDetection({
      video: video(),
      canvas: overlay(),
      mode,
      onResult: (boxes) => {
        cam.frames += 1;
        cam.boxes = boxes;
        renderResults(boxes);
        renderFps();
      },
      onError: (message) => {
        setError(message);
        stopCamera({ keepStatus: true });
      }
    });
    renderResults([]);
  }
}

export function cameraOnLeave() {
  // Leaving the page must not leave a camera light on. The state is kept out
  // of the way: coming back is one click, not a re-grant.
  if (cam.running) stopCamera();
}

/** First visit wiring: the mode tabs, the toggle, the device picker. */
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

  $("#camera-device")?.addEventListener("change", () => {
    // A device change mid-stream needs the old stream closed first: two open
    // streams can fight for the same device on Windows.
    if (cam.running) {
      stopCamera({ keepStatus: true });
      startCamera();
    }
  });

  // Unloading the page (window close, reload) stops the camera too.
  window.addEventListener("pagehide", () => stopCamera({ keepStatus: true }));

  renderResults([]);
  fillDevices();
}
