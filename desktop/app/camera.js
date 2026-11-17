/**
 * Camera detection, entirely on this machine.
 *
 * The page asks for the webcam through getUserMedia and hands each frame to
 * MediaPipe's WASM runtime. Five tasks share one vendored runtime, one task
 * per mode: faces (blaze_face_short_range), objects (EfficientDet-Lite2),
 * hand gestures (gesture_recognizer), a body skeleton (pose_landmarker_lite)
 * and selfie segmentation. No frame, no pixel and no result leaves the
 * process — there is no network call in this file, and every model is
 * vendored under `vendor/mediapipe/` with its hash in the NOTICE.
 *
 * Graphs are built lazily per delegate and per task, so switching modes
 * compiles only what it needs and the failure counter can switch GPU→CPU at
 * run time; `warmGraph(kind)` lets the page compile while it is open.
 *
 * Stability lives with the frames: object boxes are tracked (identity by
 * position, label by vote, cross-class duplicates dropped), the loop books
 * its next pass after the measured one, and inference failures degrade
 * instead of dying.
 */

const MODULE_VENDOR = "../../vendor/mediapipe";
const PAGE_VENDOR = "../vendor/mediapipe";
// The confidence a box must reach to be drawn. 0.5 is the MediaPipe default
// and the sweet spot — wrong labels cluster below it, and the list's
// hold-and-average smoothing carries the rest.
const OBJECT_SCORE_THRESHOLD = 0.5;

/** One entry per 摄像头 mode: what runs, and which runner builds it. */
export const TASKS = {
  face: { label: "人脸", model: `${PAGE_VENDOR}/models/blaze_face_short_range.tflite` },
  object: { label: "物体", model: `${PAGE_VENDOR}/models/efficientdet_lite2.tflite` },
  gesture: { label: "手势", model: `${PAGE_VENDOR}/models/gesture_recognizer.task` },
  pose: { label: "姿态", model: `${PAGE_VENDOR}/models/pose_landmarker_lite.task` },
  segment: { label: "抠像", model: `${PAGE_VENDOR}/models/selfie_segmenter.tflite` }
};

/**
 * The class table EXACTLY as the object model's own metadata (labels.txt, 90
 * entries) defines it — read out of the .tflite, not from memory. EfficientDet
 * carries the TF OD API's 90-class layout: ten unused slots (marked null) sit
 * inside the run, so a compact COCO-80 array mislabels everything past index
 * 10 — a cat printed as 狗, a wine glass as a spoon. That one array was the
 * whole "识别全错". categoryName from MediaPipe comes from this same file, so
 * the index table and the model can never disagree again.
 */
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
  "teddy bear": "玩偶", "hair drier": "吹风机", toothbrush: "牙刷",
  // The gesture recognizer's own category names.
  Closed_Fist: "握拳", Open_Palm: "张开手掌", Pointing_Up: "手指向上",
  Thumb_Down: "拇指向下", Thumb_Up: "点赞", Victory: "胜利", ILoveYou: "我爱你"
};

export function labelZh(name) {
  const text = String(name || "");
  return LABEL_ZH[text] || text;
}

/** The 21 hand-landmark pairs a hand skeleton connects. */
export const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]
];

/** The 33 pose-landmark pairs the body skeleton draws (face points skipped). */
export const POSE_CONNECTIONS = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
  [15, 17], [15, 19], [15, 21], [17, 19], [16, 18], [16, 20], [16, 22], [18, 20],
  [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [27, 29], [27, 31], [29, 31],
  [24, 26], [26, 28], [28, 30], [28, 32], [30, 32]
];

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

function buildTask(delegate, kind) {
  const task = TASKS[kind];
  if (!task) throw new Error(`未知的识别任务：${kind}`);
  return loadVision().then(async (vision) => {
    const fileset = await vision.FilesetResolver.forVisionTasks(`${PAGE_VENDOR}/wasm`);
    const baseOptions = { modelAssetPath: task.model, delegate };
    switch (kind) {
      case "face":
        return { runner: await vision.FaceDetector.createFromOptions(fileset, {
          baseOptions, runningMode: "VIDEO", minDetectionConfidence: 0.55 }), kind };
      case "object":
        return { runner: await vision.ObjectDetector.createFromOptions(fileset, {
          baseOptions, runningMode: "VIDEO", scoreThreshold: OBJECT_SCORE_THRESHOLD, maxResults: 8 }), kind };
      case "gesture":
        return { runner: await vision.GestureRecognizer.createFromOptions(fileset, {
          baseOptions, runningMode: "VIDEO", numHands: 2 }), kind };
      case "pose":
        return { runner: await vision.PoseLandmarker.createFromOptions(fileset, {
          baseOptions, runningMode: "VIDEO", numPoses: 1 }), kind };
      case "segment":
        return { runner: await vision.ImageSegmenter.createFromOptions(fileset, {
          baseOptions, runningMode: "VIDEO", outputCategoryMask: true, outputConfidenceMasks: false }), kind };
      default:
        throw new Error(`未知的识别任务：${kind}`);
    }
  });
}

/**
 * One graph per delegate and task. Creation tries the requested delegate and
 * falls back to CPU when the machine cannot build a GPU graph at all; a GPU
 * graph that builds but fails later, at inference, is switched at run time by
 * the loop's failure counter.
 */
async function ensureGraph(delegate = preferredDelegate, kind = "face") {
  const key = `${delegate}:${kind}`;
  const cached = graphs.get(key);
  if (cached) return cached;
  const building = buildTask(delegate, kind).catch((error) => {
    graphs.delete(key);
    throw new Error(`识别模型加载失败：${error?.message || error}`);
  });
  graphs.set(key, building);
  return building;
}

/**
 * Compiles the WASM graph for one mode while the page is open, before the
 * camera is on — the first 开启摄像头 press then starts detecting immediately
 * instead of freezing for the compile. Failures here are silent; the loop
 * reports its own when it actually runs.
 */
export function warmGraph(kind = "face") {
  ensureGraph(preferredDelegate, kind).catch(() => {});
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
  return navigator.mediaDevices.getUserMedia({
    video: deviceId
      ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
      : { width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false
  });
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
    // Deterministic tie-break: more votes wins, and on an exact tie the
    // alphabetically first label wins. A Map's insertion order decided this
    // before, so the same evidence voted differently depending on which
    // label happened to be seen first.
    if (seen > count || (seen === count && best !== null && String(label) < String(best))) {
      count = seen;
      best = label;
    }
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
      // The history stays bounded AND sheds stale labels: halving keeps the
      // recent half weighted, and anything that would fall to zero is
      // dropped instead of being floored at 1 — a floored map kept one vote
      // per class forever, so a long-lived track accumulated a vote for every
      // label it was ever misread as and could never settle.
      let total = 0;
      for (const count of best.labels.values()) total += count;
      if (total > HISTORY_MAX) {
        for (const [label, count] of [...best.labels]) {
          const halved = Math.floor(count / 2);
          if (halved > 0) best.labels.set(label, halved);
          else best.labels.delete(label);
        }
      }
      best.score = best.score * 0.6 + (det.score || 0) * 0.4;
      best.lastSeen = now;
      const { label } = voteLabel(best.labels);
      results.push({ ...det, x: best.x, y: best.y, w: best.w, h: best.h, label: label || det.label, score: best.score });
    } else {
      const track = { x: det.x, y: det.y, w: det.w, h: det.h, labels: new Map([[det.label, 1]]), score: det.score || 0, lastSeen: now };
      tracks.push(track);
      // The new track is claimed by this detection. Without this it stayed
      // unmatched, so the hold loop re-emitted it in its own creation frame
      // (one object drawn twice) and a second object in the same frame could
      // bind onto it, merging two objects into one track.
      usedTracks.add(track);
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
 * The detection loop. One frame at a time: the per-task call is synchronous
 * and takes a timestamp that must increase, and the next pass is scheduled
 * only after this one measured — a slow frame lowers the cadence instead of
 * queueing behind itself. Skipping a frame is always better than a lagging
 * viewfinder. `onResult` receives label/score rows for the results list in
 * every mode; what is drawn on the overlay depends on the task.
 */
export function startDetection({ video, canvas, mode, onResult, onNotice, onError, fps = 15 }) {
  if (!TASKS[mode]) throw new Error(`未知的识别模式：${mode}`);
  let stopped = false;
  let lastVideoTime = -1;
  let timer = 0;
  let interval = Math.round(1000 / fps);
  // Tracked objects: identity by position, label by vote (see matchTracks).
  let tracks = [];
  let failures = 0;
  let delegate = preferredDelegate;
  let maskCanvas = null;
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
        const graph = await ensureGraph(delegate, mode);
        const now = performance.now();
        let rows = [];
        let boxes = [];
        if (mode === "face" || mode === "object") {
          const raw = [];
          const result = mode === "face"
            ? graph.runner.detectForVideo(video, now)
            : graph.runner.detectForVideo(video, now);
          for (const detection of result.detections || []) {
            const box = detection.boundingBox;
            const category = detection.categories?.[0];
            if (!box) continue;
            let label;
            if (mode === "face") {
              label = "人脸";
            } else {
              // The model's own label for the raw class index; the ten unused
              // slots in the 90-entry table produce no name, and a detection
              // in one of them is not worth showing.
              const name = COCO_LABELS[category?.index] ?? category?.categoryName ?? null;
              if (!name) continue;
              label = labelZh(name);
            }
            raw.push({
              x: box.originX, y: box.originY, w: box.width, h: box.height,
              label, name: label, score: category?.score ?? 0
            });
          }
          // One object, one box, one settled label: cross-class duplicates are
          // dropped before matching, and the vote lives on the track.
          const candidates = mode === "object" ? dedupCrossClass(raw, 0.6) : raw;
          boxes = matchTracks(tracks, candidates, video.videoWidth, video.videoHeight, now);
          drawBoxes(ctx, canvas, video, boxes);
          rows = boxes;
        } else if (mode === "gesture") {
          const result = graph.runner.recognizeForVideo(video, now);
          const hands = (result.landmarks || []).map((landmarks, index) => {
            const top = result.gestures?.[index]?.[0];
            return { landmarks, gesture: top?.categoryName || "", score: top?.score || 0 };
          });
          drawHands(ctx, canvas, video, hands);
          rows = hands
            .filter((hand) => hand.gesture && hand.gesture !== "None")
            .map((hand) => ({ label: labelZh(hand.gesture), score: hand.score }));
        } else if (mode === "pose") {
          const result = graph.runner.detectForVideo(video, now);
          const poses = result.landmarks || [];
          drawPose(ctx, canvas, video, poses);
          rows = poses.map(() => ({ label: "人体", score: 1 }));
        } else if (mode === "segment") {
          const result = graph.runner.segmentForVideo(video, now);
          const mask = result.categoryMask;
          if (mask) {
            const data = mask.getAsUint8Array();
            const maskW = mask.width;
            const maskH = mask.height;
            mask.close?.();
            // 255 is background in the selfie category mask (single-category
            // model, see NOTICE); anything else is the person.
            let person = 0;
            for (let i = 0; i < data.length; i++) if (data[i] !== 255) person++;
            const ratio = data.length ? person / data.length : 0;
            drawSegmentation(ctx, canvas, video, { data, width: maskW, height: maskH });
            rows = [{ label: "人物区域", score: ratio }];
          }
        }
        failures = 0;
        onResult?.(rows);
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
          warmGraph(mode);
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

/** Landmark frames share the normalized→pixel scaling and the pen style. */
function landmarkPen(ctx, canvas, video) {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.clearRect(0, 0, w, h);
  ctx.lineWidth = Math.max(2, Math.round(w / 320));
  ctx.strokeStyle = "rgba(111, 211, 155, .95)";
  ctx.fillStyle = "#EAFFF3";
  return { w, h, radius: Math.max(3, Math.round(w / 220)) };
}

function drawHands(ctx, canvas, video, hands) {
  const { w, h, radius } = landmarkPen(ctx, canvas, video);
  for (const hand of hands) {
    const points = (hand.landmarks || []).map((point) => ({ x: point.x * w, y: point.y * h }));
    for (const [from, to] of HAND_CONNECTIONS) {
      const a = points[from];
      const b = points[to];
      if (a && b) {
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
    }
    for (const point of points) {
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
    // The gesture name rides the wrist so the recognition is readable at a
    // glance, like a box label.
    if (hand.gesture && hand.gesture !== "None") {
      const wrist = points[0];
      if (wrist) {
        const label = `${labelZh(hand.gesture)} ${Math.round((hand.score || 0) * 100)}%`;
        const font = Math.max(14, Math.round(w / 48));
        ctx.font = `600 ${font}px "Microsoft YaHei UI", "Segoe UI", sans-serif`;
        const padding = Math.round(font * 0.3);
        const textW = ctx.measureText(label).width;
        const y = Math.max(0, wrist.y - font - padding * 3);
        ctx.fillStyle = "rgba(20, 26, 22, .82)";
        ctx.fillRect(wrist.x, y, textW + padding * 2, font + padding * 2);
        ctx.fillStyle = "#EAFFF3";
        ctx.fillText(label, wrist.x + padding, y + padding);
      }
    }
  }
}

function drawPose(ctx, canvas, video, poses) {
  const { w, h, radius } = landmarkPen(ctx, canvas, video);
  for (const pose of poses) {
    const points = (pose || []).map((point) => ({ x: point.x * w, y: point.y * h }));
    for (const [from, to] of POSE_CONNECTIONS) {
      const a = points[from];
      const b = points[to];
      if (a && b) {
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
    }
    for (const point of points) {
      ctx.beginPath();
      ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

let segCanvas = null;

/**
 * The category mask paints straight onto the overlay: the person keeps a
 * light green tint, the background is pressed dark — readable at a glance
 * while the video underneath stays visible.
 */
function drawSegmentation(ctx, canvas, video, mask) {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.clearRect(0, 0, w, h);
  if (!segCanvas) segCanvas = document.createElement("canvas");
  segCanvas.width = mask.width;
  segCanvas.height = mask.height;
  const segCtx = segCanvas.getContext("2d");
  const image = segCtx.createImageData(mask.width, mask.height);
  for (let i = 0; i < mask.data.length; i++) {
    const person = mask.data[i] !== 255;
    const o = i * 4;
    if (person) {
      image.data[o] = 111; image.data[o + 1] = 211; image.data[o + 2] = 155;
      image.data[o + 3] = 70;
    } else {
      image.data[o] = 10; image.data[o + 1] = 14; image.data[o + 2] = 12;
      image.data[o + 3] = 200;
    }
  }
  segCtx.putImageData(image, 0, 0);
  ctx.drawImage(segCanvas, 0, 0, w, h);
}
