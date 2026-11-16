/**
 * Camera detection, entirely on this machine.
 *
 * The page asks for the webcam through getUserMedia and hands each frame to
 * MediaPipe's WASM runtime with a `.tflite` model. No frame, no pixel and no
 * detection result leaves the process: there is no network call in this file,
 * and the two model files are vendored under `vendor/mediapipe/`. That is the
 * whole point of the local route — a camera on the desk should not imply a
 * stream to somebody's server.
 *
 * The detectors are created lazily and cached per delegate (GPU first, CPU as
 * the working fallback — a machine without working WebGL still gets
 * detections), and `warmGraph()` lets the page compile the WASM while it is
 * open, so 开启摄像头 starts detecting on the first frame instead of after a
 * frozen second.
 *
 * Stability is handled where the frames are: the drawn boxes are matched to
 * the previous frame's and lerped toward the new ones (a model output that
 * twitches by a few pixels no longer shakes the overlay), the loop schedules
 * itself after each measured pass (so a slow frame can never pile up), and
 * repeated inference failures switch the delegate at run time instead of
 * dying with the GPU graph.
 */

const MODULE_VENDOR = "../../vendor/mediapipe";
const PAGE_VENDOR = "../vendor/mediapipe";
const MODELS = {
  face: `${PAGE_VENDOR}/models/blaze_face_short_range.tflite`,
  // EfficientDet-Lite2, not Lite0: the small model misclassified badly in real
  // use (its 320px input and ~34 mAP cannot tell cup from wine glass at desk
  // range). Lite2's 448px input and ~40 mAP buy that back for a slower frame
  // rate; the score threshold rides with it — the wrong labels cluster below
  // ~0.45, so the bar rises there instead of trusting every box.
  object: `${PAGE_VENDOR}/models/efficientdet_lite2.tflite`
};
// Objects: the confidence a box must reach to be drawn. 0.5 is the MediaPipe
// default and the sweet spot — the wrong labels cluster below it, and the
// list's hold-and-average smoothing carries the rest. Paired with the
// cross-class dedup and per-object label voting, this is what keeps 认错率
// down.
const OBJECT_SCORE_THRESHOLD = 0.5;

// The class table EXACTLY as the model's own metadata (labels.txt, 90
// entries) defines it — read out of the .tflite, not from memory. EfficientDet
// carries the TF OD API's 90-class layout: ten unused slots (marked null)
// sit inside the run, so a compact COCO-80 array mislabels everything past
// index 10 — a cat printed as 狗, a wine glass as a spoon. That one array was
// the whole "识别全错". categoryName from MediaPipe comes from this same
// file, so the index table and the model can never disagree again.
export const COCO_LABELS = [
  "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat",
  "traffic light", "fire hydrant", null, "stop sign", "parking meter", "bench", "bird",
  "cat", "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe", null,
  "backpack", "umbrella", null, null, "handbag", "tie", "suitcase", "frisbee", "skis",
  "snowboard", "sports ball", "kite", "baseball bat", "baseball glove", "skateboard",
  "surfboard", "tennis racket", "bottle", null, "wine glass", "cup", "fork", "knife",
  "spoon", "bowl", "banana", "apple", "sandwich", "orange", "broccoli", "carrot",
  "hot dog", "pizza", "donut", "cake", "chair", "couch", "potted plant", "bed", null,
  "dining table", null, null, "toilet", null, "tv", "laptop", "mouse", "remote",
  "keyboard", "cell phone", "microwave", "oven", "toaster", "sink", "refrigerator",
  null, "book", "clock", "vase", "scissors", "teddy bear", "hair drier", "toothbrush"
];

const LABEL_ZH = {
  person: "人", bicycle: "自行车", car: "汽车", motorcycle: "摩托车", airplane: "飞机",
  bus: "公交车", train: "火车", truck: "卡车", boat: "船", "traffic light": "红绿灯",
  "fire hydrant": "消防栓", "stop sign": "路牌", "parking meter": "停车计时器",
  bench: "长椅", bird: "鸟", cat: "猫", dog: "狗", horse: "马", sheep: "羊", cow: "牛",
  elephant: "大象", bear: "熊", zebra: "斑马", giraffe: "长颈鹿", backpack: "背包",
  umbrella: "雨伞", handbag: "手提包", tie: "领带", suitcase: "行李箱", frisbee: "飞盘",
  skis: "滑雪板", snowboard: "单板", "sports ball": "球", kite: "风筝",
  "baseball bat": "球棒", "baseball glove": "手套", skateboard: "滑板", surfboard: "冲浪板",
  "tennis racket": "网球拍", bottle: "瓶子", "wine glass": "酒杯", cup: "杯子", fork: "叉子",
  knife: "刀", spoon: "勺子", bowl: "碗", banana: "香蕉", apple: "苹果", sandwich: "三明治",
  orange: "橙子", broccoli: "西兰花", carrot: "胡萝卜", "hot dog": "热狗", pizza: "披萨",
  donut: "甜甜圈", cake: "蛋糕", chair: "椅子", couch: "沙发", "potted plant": "盆栽",
  bed: "床", "dining table": "桌子", toilet: "马桶", tv: "电视", laptop: "笔记本",
  mouse: "鼠标", remote: "遥控器", keyboard: "键盘", "cell phone": "手机",
  microwave: "微波炉", oven: "烤箱", toaster: "烤面包机", sink: "水槽",
  refrigerator: "冰箱", book: "书", clock: "时钟", vase: "花瓶", scissors: "剪刀",
  "teddy bear": "玩偶", "hair drier": "吹风机", toothbrush: "牙刷"
};

export function labelZh(name) {
  const text = String(name || "");
  return LABEL_ZH[text] || text;
}

let visionPromise = null;
const graphs = new Map();
let preferredDelegate = "GPU";

/** Loads the bundle once; a second call shares the first promise. */
export function loadVision() {
  if (!visionPromise) {
    visionPromise = import(`${MODULE_VENDOR}/vision_bundle.mjs`).catch((error) => {
      // A failed import must be retryable: a stale rejection would make the
      // page permanently dead after one transient read error.
      visionPromise = null;
      throw new Error(`识别运行时加载失败：${error?.message || error}`);
    });
  }
  return visionPromise;
}

function buildGraph(delegate) {
  return loadVision().then(async (vision) => {
    const fileset = await vision.FilesetResolver.forVisionTasks(`${PAGE_VENDOR}/wasm`);
    const options = (kind) => ({
      baseOptions: { modelAssetPath: MODELS[kind], delegate },
      runningMode: "VIDEO",
      ...(kind === "face"
        ? { minDetectionConfidence: 0.55 }
        : { scoreThreshold: OBJECT_SCORE_THRESHOLD, maxResults: 8 })
    });
    const [face, object] = await Promise.all([
      vision.FaceDetector.createFromOptions(fileset, options("face")),
      vision.ObjectDetector.createFromOptions(fileset, options("object"))
    ]);
    return { face, object };
  });
}

/**
 * One graph per delegate. Creation tries the requested delegate and falls
 * back to CPU when the machine cannot build a GPU graph at all; a GPU graph
 * that builds but fails later, at inference, is switched at run time by the
 * loop's failure counter.
 */
async function ensureGraph(delegate = preferredDelegate) {
  const cached = graphs.get(delegate);
  if (cached) return cached;
  const building = buildGraph(delegate).catch((error) => {
    graphs.delete(delegate);
    throw new Error(`识别模型加载失败：${error?.message || error}`);
  });
  graphs.set(delegate, building);
  return building;
}

/**
 * Compiles the WASM graph while the page is open, before the camera is on —
 * the first 开启摄像头 press then starts detecting immediately instead of
 * freezing for the compile. Failures here are silent; the loop reports its
 * own when it actually runs.
 */
export function warmGraph() {
  ensureGraph().catch(() => {});
}

/** The cameras this machine reports, for the picker. */
export async function listCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((device) => device.kind === "videoinput")
    .map((device, index) => ({
      id: device.deviceId,
      label: device.label || `摄像头 ${index + 1}`
    }));
}

/** Opens one camera stream, or says why it could not. */
export async function openStream(deviceId = "") {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("这个页面拿不到摄像头接口");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    video: deviceId
      ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
      : { width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false
  });
  return stream;
}

export function describeCameraError(error) {
  const name = String(error?.name || "");
  if (name === "NotAllowedError") return "摄像头权限被拒绝。系统设置里允许 Lane 使用摄像头后重试。";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "没有找到可用的摄像头，请确认设备已连接。";
  if (name === "NotReadableError") return "摄像头正被其他程序占用，关掉它再试。";
  return error?.message || String(error);
}

/** Intersection over union, the overlap measure for same-region boxes. */
export function iou(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter <= 0) return 0;
  return inter / (a.w * a.h + b.w * b.h - inter);
}

/**
 * One object, one label. The model regularly names the same region with two
 * classes — a glass comes back as bottle 0.7 AND wine glass 0.5, and both
 * boxes drawn over one object read as "识别错了". Among boxes of DIFFERENT
 * labels overlapping more than `maxIou`, only the highest score survives;
 * same-label boxes are left to the model's own NMS.
 */
export function dedupCrossClass(boxes, maxIou = 0.6) {
  const sorted = [...boxes].sort((a, b) => (b.score || 0) - (a.score || 0));
  const kept = [];
  for (const box of sorted) {
    if (!kept.some((other) => other.label !== box.label && iou(other, box) > maxIou)) {
      kept.push(box);
    }
  }
  return kept;
}

/**
 * The modal label of a tracked object's history. A cup that the model sees as
 * cup nine frames and as bowl three frames IS a cup — the transient misread
 * must not surface just because it happened on the newest frame.
 */
export function voteLabel(history) {
  let best = null;
  let count = 0;
  let total = 0;
  for (const [label, seen] of history) {
    total += seen;
    if (seen > count) { count = seen; best = label; }
  }
  return { label: best, agreement: total ? count / total : 0 };
}

/**
 * The identity that survives label changes: objects are matched to tracks by
 * position (centre distance against the frame's diagonal), not by label, so a
 * box that flips cup→bowl keeps its history and the vote settles it. Position
 * moves only part of the way toward the new measurement — model wobble of a
 * few pixels must not shake the overlay even when the object has not moved.
 */
const TRACK_ALPHA = 0.45;
const HISTORY_MAX = 20;

export function matchTracks(tracks, candidates, frameW, frameH, now) {
  const threshold = Math.hypot(frameW, frameH) * 0.15;
  const usedTracks = new Set();
  const results = [];
  for (const det of candidates) {
    let best = null;
    let bestDist = Infinity;
    for (const track of tracks) {
      if (usedTracks.has(track)) continue;
      const dist = Math.hypot(
        track.x + track.w / 2 - (det.x + det.w / 2),
        track.y + track.h / 2 - (det.y + det.h / 2)
      );
      if (dist < bestDist) { bestDist = dist; best = track; }
    }
    if (best && bestDist <= threshold) {
      usedTracks.add(best);
      const lerp = (from, to) => from + (to - from) * TRACK_ALPHA;
      best.x = lerp(best.x, det.x);
      best.y = lerp(best.y, det.y);
      best.w = lerp(best.w, det.w);
      best.h = lerp(best.h, det.h);
      const seen = (best.labels.get(det.label) || 0) + 1;
      best.labels.set(det.label, seen);
      // The history stays bounded: halving keeps the recent half weighted
      // without a scan for the oldest entry.
      let total = 0;
      for (const seen_ of best.labels.values()) total += seen_;
      if (total > HISTORY_MAX) {
        for (const [label, seen_] of best.labels) best.labels.set(label, Math.floor(seen_ / 2) || (seen_ > 1 ? 1 : 0));
        for (const [label, seen_] of best.labels) if (!seen_) best.labels.delete(label);
      }
      best.score = best.score * 0.6 + (det.score || 0) * 0.4;
      best.lastSeen = now;
      const { label } = voteLabel(best.labels);
      results.push({ ...det, x: best.x, y: best.y, w: best.w, h: best.h, label: label || det.label, score: best.score });
    } else {
      const track = { x: det.x, y: det.y, w: det.w, h: det.h, labels: new Map([[det.label, 1]]), score: det.score || 0, lastSeen: now };
      tracks.push(track);
      results.push({ ...det });
    }
  }
  // A track not matched this frame but seen a moment ago holds its box on
  // screen for ~200ms — a detection that drops out for a frame or two does
  // not blink. Older ones are gone; anything past 400ms cannot come back.
  for (const track of tracks) {
    if (!usedTracks.has(track) && now - track.lastSeen <= 200) {
      const { label } = voteLabel(track.labels);
      if (label) results.push({ x: track.x, y: track.y, w: track.w, h: track.h, label, name: label, score: track.score });
    }
  }
  for (let i = tracks.length - 1; i >= 0; i--) {
    if (now - tracks[i].lastSeen > 400) tracks.splice(i, 1);
  }
  return results;
}

/**
 * The detection loop. One frame at a time: `detectForVideo` is synchronous and
 * takes a timestamp that must increase, and the next pass is scheduled only
 * after this one measured — a slow frame lowers the cadence instead of
 * queueing behind itself. Skipping a frame is always better than a lagging
 * viewfinder.
 */
export function startDetection({ video, canvas, mode, onResult, onNotice, onError, fps = 15 }) {
  let stopped = false;
  let lastVideoTime = -1;
  let timer = 0;
  let interval = Math.round(1000 / fps);
  // Tracked objects: identity by position, label by vote (see matchTracks).
  let tracks = [];
  let failures = 0;
  let delegate = preferredDelegate;
  const ctx = canvas.getContext("2d");
  const stop = () => { stopped = true; clearTimeout(timer); };

  const tick = async () => {
    if (stopped) return;
    const ready = video.readyState >= 2 && video.videoWidth > 0;
    const fresh = video.currentTime !== lastVideoTime;
    let budget = interval;
    if (ready && fresh) {
      lastVideoTime = video.currentTime;
      const started = performance.now();
      try {
        const { face, object } = await ensureGraph(delegate);
        const now = performance.now();
        const raw = [];
        if (mode === "face") {
          const result = face.detectForVideo(video, now);
          for (const detection of result.detections || []) {
            const box = detection.boundingBox;
            if (!box) continue;
            raw.push({
              x: box.originX, y: box.originY, w: box.width, h: box.height,
              label: "人脸", score: detection.categories?.[0]?.score ?? 0
            });
          }
        } else if (mode === "object") {
          const result = object.detectForVideo(video, now);
          for (const detection of result.detections || []) {
            const box = detection.boundingBox;
            const category = detection.categories?.[0];
            if (!box) continue;
            // The model's own label for the raw class index; the ten unused
            // slots in the 90-entry table produce no name, and a detection in
            // one of them is not worth showing.
            const name = COCO_LABELS[category?.index] ?? category?.categoryName ?? null;
            if (!name) continue;
            raw.push({
              x: box.originX, y: box.originY, w: box.width, h: box.height,
              label: labelZh(name), name, score: category?.score ?? 0
            });
          }
        }
        // One object, one box, one settled label: cross-class duplicates are
        // dropped before matching, and the vote lives on the track.
        const candidates = mode === "object" ? dedupCrossClass(raw, 0.6) : raw;
        const boxes = matchTracks(tracks, candidates, video.videoWidth, video.videoHeight, now);
        drawBoxes(ctx, canvas, video, boxes);
        failures = 0;
        onResult?.(boxes);
      } catch (error) {
        failures += 1;
        // A GPU graph that builds but fails at inference gets one runtime
        // switch to CPU — the visible symptom is exactly "识别不稳定". A CPU
        // graph that keeps failing is a real fault and ends the session.
        if (failures >= 3 && delegate === "GPU") {
          delegate = "CPU";
          preferredDelegate = "CPU";
          graphs.clear();
          tracks = [];
          warmGraph();
          onNotice?.("GPU 推理不可用，已切换 CPU 继续识别");
        } else if (failures >= 6) {
          stop();
          onError?.(describeCameraError(error));
          return;
        }
      }
      // The next pass is booked after this one's real duration: detection
      // that took 90ms waits the full interval on top of it, and the loop
      // can never run more passes than it has time for.
      budget = Math.max(interval, Math.round(performance.now() - started) + 12);
    }
    timer = setTimeout(tick, budget);
  };
  tick();
  return stop;
}

/**
 * Boxes are drawn in the camera's own pixel space and the canvas is sized to
 * the frame, so the CSS box can scale the whole layer with the video and the
 * rectangles stay on their objects through any resize.
 */
function drawBoxes(ctx, canvas, video, boxes) {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.clearRect(0, 0, w, h);
  if (!boxes.length) return;
  const line = Math.max(2, Math.round(w / 400));
  const font = Math.max(14, Math.round(w / 48));
  ctx.lineWidth = line;
  ctx.font = `600 ${font}px "Microsoft YaHei UI", "Segoe UI", sans-serif`;
  ctx.textBaseline = "top";
  for (const box of boxes) {
    ctx.strokeStyle = "#6FD39B";
    ctx.strokeRect(box.x, box.y, box.w, box.h);
    const label = `${box.label} ${Math.round((box.score || 0) * 100)}%`;
    const padding = Math.round(font * 0.3);
    const textW = ctx.measureText(label).width;
    const labelH = font + padding * 2;
    // Above the box when there is room, inside it when the box is at the top
    // edge — a label clipped by the frame is worse than one inside it.
    const labelY = box.y - labelH >= 0 ? box.y - labelH : box.y;
    ctx.fillStyle = "rgba(20, 26, 22, .82)";
    ctx.fillRect(box.x, labelY, textW + padding * 2, labelH);
    ctx.fillStyle = "#EAFFF3";
    ctx.fillText(label, box.x + padding, labelY + padding);
  }
}
