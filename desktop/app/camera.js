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
 * The detectors are created lazily and only once: the first visit pays the
 * WASM compile (~1s), later visits reuse the graph. A failure to load is
 * reported as a message on the page, never a silent dead viewfinder.
 */

// Two different bases, and mixing them up is silent: the dynamic import below
// resolves against THIS module (desktop/app/), while the wasm folder and the
// model paths are handed to fetch/script tags and resolve against the PAGE
// (desktop/index.html). Hence the extra level in MODULE_VENDOR only.
const MODULE_VENDOR = "../../vendor/mediapipe";
const PAGE_VENDOR = "../vendor/mediapipe";
const MODELS = {
  face: `${PAGE_VENDOR}/models/blaze_face_short_range.tflite`,
  object: `${PAGE_VENDOR}/models/efficientdet_lite0.tflite`
};

// COCO's 80 labels, in the order EfficientDet emits them. MediaPipe returns
// the index; the page shows the name.
export const COCO_LABELS = [
  "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat",
  "traffic light", "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat",
  "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe", "backpack",
  "umbrella", "handbag", "tie", "suitcase", "frisbee", "skis", "snowboard", "sports ball",
  "kite", "baseball bat", "baseball glove", "skateboard", "surfboard", "tennis racket",
  "bottle", "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple",
  "sandwich", "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair",
  "couch", "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse",
  "remote", "keyboard", "cell phone", "microwave", "oven", "toaster", "sink",
  "refrigerator", "book", "clock", "vase", "scissors", "teddy bear", "hair drier",
  "toothbrush"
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
let graph = null;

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

/**
 * Creates (once) the WASM fileset and both detectors. GPU first, CPU as the
 * fallback: a machine without working WebGL still gets detections, just
 * slower, and a headless CI box has neither.
 */
async function ensureGraph() {
  if (graph) return graph;
  graph = (async () => {
    const vision = await loadVision();
    const fileset = await vision.FilesetResolver.forVisionTasks(`${PAGE_VENDOR}/wasm`);
    const make = async (delegate, kind) => {
      const options = {
        baseOptions: { modelAssetPath: MODELS[kind], delegate },
        runningMode: "VIDEO",
        ...(kind === "face"
          ? { minDetectionConfidence: 0.55 }
          : { scoreThreshold: 0.35, maxResults: 8 })
      };
      return kind === "face"
        ? vision.FaceDetector.createFromOptions(fileset, options)
        : vision.ObjectDetector.createFromOptions(fileset, options);
    };
    const build = async (kind) => {
      try {
        return await make("GPU", kind);
      } catch {
        return await make("CPU", kind);
      }
    };
    const [face, object] = await Promise.all([build("face"), build("object")]);
    return { face, object };
  })().catch((error) => {
    graph = null;
    throw new Error(`识别模型加载失败：${error?.message || error}`);
  });
  return graph;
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

/**
 * The detection loop. One frame at a time: `detectForVideo` is synchronous and
 * takes a timestamp that must increase, and skipping a frame is better than
 * queueing them — a lagging viewfinder is worse than a slightly lower rate.
 */
export function startDetection({ video, canvas, mode, onResult, onError, fps = 15 }) {
  let stopped = false;
  let lastVideoTime = -1;
  let timer = 0;
  const interval = 1000 / fps;
  const ctx = canvas.getContext("2d");

  const tick = async () => {
    if (stopped) return;
    timer = setTimeout(tick, interval);
    const ready = video.readyState >= 2 && video.videoWidth > 0;
    if (!ready) return;
    if (video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime;
    try {
      const { face, object } = await ensureGraph();
      const now = performance.now();
      const boxes = [];
      if (mode === "face") {
        const result = face.detectForVideo(video, now);
        for (const detection of result.detections || []) {
          const box = detection.boundingBox;
          if (!box) continue;
          boxes.push({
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
          const name = COCO_LABELS[category?.index] || category?.categoryName || "物体";
          // The model also finds people; that is a useful object, not noise.
          boxes.push({
            x: box.originX, y: box.originY, w: box.width, h: box.height,
            label: labelZh(name), name, score: category?.score ?? 0
          });
        }
      }
      drawBoxes(ctx, canvas, video, boxes);
      onResult?.(boxes);
    } catch (error) {
      stopped = true;
      clearTimeout(timer);
      onError?.(error?.message || String(error));
    }
  };
  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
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
