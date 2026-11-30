import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The camera page runs a local vision model. Two things must stay true or the
 * page is either broken or a privacy claim that is not earned:
 *
 *  - the vendored runtime and models are the files the NOTICE says they are,
 *    so "no network" also means "no mystery binary";
 *  - the module never reaches the network and the app only grants the camera
 *    to its own page.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const sha256 = (p) => crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, p))).digest("hex");

const CAMERA = read("desktop/app/camera.js");
const PANEL = read("desktop/app/camera-panel.js");
const HTML = read("desktop/index.html");
const MAIN = read("desktop/main.js");

test("the vendored runtime and models match their recorded hashes", () => {
const expected = {
  "vendor/mediapipe/vision_bundle.mjs": "fb0c02c296f44ce0cc324ba16bd646d8773eb4a7847db4019cc4d0430db7a9b5",
  "vendor/mediapipe/wasm/vision_wasm_internal.js": "2aa5fd3fdd3d8208cd7587df0bb19fb6925c4ea16a76dd025aedc1f64d6a6309",
  "vendor/mediapipe/wasm/vision_wasm_internal.wasm": "225bc06c0f51a9cf31fea0e9e0b0243e9e01fb5ef332cc1a7fa6656dbdfdaabf",
  "vendor/mediapipe/models/blaze_face_short_range.tflite": "b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f",
  "vendor/mediapipe/models/efficientdet_lite2.tflite": "5d4ebec1029bc9907aeadb9e7b4ac9cb1da6a19d01ad375210a9ae18ba173302",
  "vendor/mediapipe/models/gesture_recognizer.task": "97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482",
  "vendor/mediapipe/models/pose_landmarker_lite.task": "59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a",
  "vendor/mediapipe/models/selfie_segmenter.tflite": "191ac9529ae506ee0beefa6b2c945a172dab9d07d1e802a290a4e4038226658b"
};
  for (const [file, hash] of Object.entries(expected)) {
    assert.equal(sha256(file), hash, `${file} is the published file`);
  }
  // The notice has to state the same numbers, so a swap cannot update one
  // without the other.
  const notice = read("vendor/mediapipe/NOTICE.md");
  for (const hash of Object.values(expected)) {
    assert.ok(notice.includes(hash), `NOTICE.md records ${hash.slice(0, 16)}…`);
  }
  assert.match(notice, /Apache-2\.0/);
  assert.match(read("vendor/mediapipe/LICENSE"), /Apache License/);
});

test("the archived MediaPipe tarball still matches its npm integrity", () => {
  const tgz = fs.readFileSync(path.join(ROOT, "vendor/originals/mediapipe-tasks-vision-1.2.3.tgz"));
  assert.equal(
    "sha512-" + crypto.createHash("sha512").update(tgz).digest("base64"),
    "sha512-sxJyfhbN+EamexhaaCmUlw7v8vWWMum7VDsORe6d4c8Dk/xlI4qiIgoSw9cE9hpvYhVRRVLIA8y605FbqWkNeQ=="
  );
  assert.ok(read("vendor/originals/README.md").includes("mediapipe-tasks-vision-1.2.3.tgz"));
});

test("the detection module never opens a network connection", () => {
  // The privacy claim on the page is only true while this stays the case.
  for (const banned of ["fetch(", "XMLHttpRequest", "WebSocket", "EventSource", "navigator.sendBeacon"]) {
    assert.ok(!CAMERA.includes(banned), `camera.js must not use ${banned}`);
  }
  // Its only external inputs are the vendored bundle and the two local models.
  assert.match(CAMERA, /import\(`\$\{MODULE_VENDOR\}\/vision_bundle\.mjs`\)/);
  for (const model of ["blaze_face_short_range.tflite", "efficientdet_lite2.tflite",
    "gesture_recognizer.task", "pose_landmarker_lite.task", "selfie_segmenter.tflite"]) {
    assert.ok(CAMERA.includes(model), `the task table names ${model}`);
  }
  assert.ok(!CAMERA.includes("efficientdet_lite0"), "the superseded Lite0 file is not referenced");
});

test("the two path bases are kept apart", () => {
  // A dynamic import resolves against this module; the wasm folder and model
  // paths go to fetch and resolve against the page. Pointing them at the same
  // string silently loads a 404, which is exactly what happened first.
  assert.match(CAMERA, /const MODULE_VENDOR = "\.\.\/\.\.\/vendor\/mediapipe"/);
  assert.match(CAMERA, /const PAGE_VENDOR = "\.\.\/vendor\/mediapipe"/);
  assert.match(CAMERA, /forVisionTasks\(`\$\{PAGE_VENDOR\}\/wasm`\)/);
  assert.match(CAMERA, /import\(`\$\{MODULE_VENDOR\}\/vision_bundle\.mjs`\)/);
  // Every task's model rides the PAGE base through the registry.
  for (const key of ["face", "object", "gesture", "pose", "segment"]) {
    assert.match(CAMERA, new RegExp(`${key}: \\{ label: "[^"]*", model: ` + "`\\$\\{PAGE_VENDOR\\}/models/"));
  }
});

test("the app grants the camera to its own page and nothing else", () => {
  assert.match(MAIN, /setPermissionRequestHandler/);
  assert.match(MAIN, /setPermissionCheckHandler/);
  // Electron's request signature is (webContents, permission, callback, details).
  // With the last two swapped, `callback` receives the details object and every
  // camera open throws "callback is not a function" in the main process — the
  // exact dialog this test exists to keep from coming back.
  const requestHandler = MAIN.match(/setPermissionRequestHandler\(\(([^)]*)\)/);
  assert.ok(requestHandler, "the permission request handler is a function");
  assert.deepEqual(
    requestHandler[1].split(",").map((part) => part.trim()),
    ["contents", "permission", "callback", "details"],
    "the permission request handler uses Electron's argument order"
  );
  assert.match(MAIN, /callback\(permission === "media" && videoOnly\(details\) && ownMainFrame\(contents, details\)\)/);
  // The guard names the exact webContents and re-checks the rendered URL, so a
  // navigated or embedded frame gets a denial.
  // The decision is about the REQUESTING frame, not the top document: a
  // check on contents.getURL() alone said yes to an iframe nested in the
  // trusted page (verified), so subframes are refused outright and the
  // requesting URL is re-checked.
  assert.match(MAIN, /permission === "media" && videoOnly\(details\) && ownMainFrame\(contents, details\)/);
  assert.match(MAIN, /if \(details && details\.isMainFrame === false\) return false/);
  assert.match(MAIN, /details\?\.requestingUrl && !sameRenderer\(details\.requestingUrl\)/);
  // `media` is one permission for camera AND microphone. The page only ever
  // asks for video, so an audio request must be refused by the main process
  // rather than granted silently with the camera.
  assert.match(MAIN, /const videoOnly = \(details\) =>/);
  assert.match(MAIN, /return types\.every\(\(type\) => type === "video"\)/);
  assert.match(MAIN, /return details\?\.mediaType !== "audio"/);
  // Subframe navigation is guarded too — it is how an iframe would load a
  // document of its own under the same session.
  assert.match(MAIN, /will-frame-navigate/);
});

test("the page policy allows WASM compilation without opening the script hole", () => {
  const csp = HTML.match(/Content-Security-Policy" content="([^"]+)"/)[1];
  // Only the script directive is inspected: style-src keeps its own
  // 'unsafe-inline', which is pre-existing and unrelated to code execution.
  const scriptSrc = csp.split(";").map((part) => part.trim()).find((part) => part.startsWith("script-src ")) || "";
  assert.match(scriptSrc, /'self'/);
  assert.match(scriptSrc, /'wasm-unsafe-eval'/, "WASM compilation needs this keyword");
  // wasm-unsafe-eval is the narrow keyword; the page must still not allow
  // inline scripts or full eval.
  assert.doesNotMatch(scriptSrc, /'unsafe-inline'/);
  assert.doesNotMatch(scriptSrc, /'unsafe-eval'/);
  assert.doesNotMatch(scriptSrc, /'unsafe-hashes'/);
});

test("the camera page exists with its controls and its privacy statement", () => {
  assert.match(HTML, /data-view="camera"/);
  assert.match(HTML, /id="view-camera"/);
  for (const id of ["camera-video", "camera-overlay", "camera-toggle", "camera-device",
    "camera-device-menu", "camera-results", "camera-error", "camera-status", "camera-ask"]) {
    assert.ok(HTML.includes(`id="${id}"`), `#${id} exists`);
  }
  assert.match(HTML, /data-camera-mode="face"/);
  assert.match(HTML, /data-camera-mode="object"/);
  // The three tasks the shared runtime ships for free: gesture, skeleton and
  // selfie segmentation all run on the same vendored bundle.
  assert.match(HTML, /data-camera-mode="gesture"/);
  assert.match(HTML, /data-camera-mode="pose"/);
  assert.match(HTML, /data-camera-mode="segment"/);
  // The device picker is Lane's own menu (the egress pattern), not a native
  // <select> whose OS chrome clashes with every other dropdown on the page.
  assert.doesNotMatch(HTML, /<select/, "the camera page renders no native select");
  assert.match(HTML, /dsh-select camera-device-select/);
  // The privacy card is gone; the promise lives in the heading sub, where the
  // user reads it once without a permanent card taking the column's height.
  assert.doesNotMatch(HTML, /camera-privacy/);
  // The page has to say the frames stay here, or the feature's own premise is
  // invisible to the user.
  assert.match(HTML, /不上传任何一帧/);
});

test("leaving the page stops the camera", () => {
  // A stream left running keeps the camera light on; every exit path has to
  // tear it down.
  assert.match(PANEL, /export function cameraOnLeave/);
  assert.match(PANEL, /window\.addEventListener\("pagehide", \(\) => \{\s*stopCamera/);
  const APP = read("desktop/app.js");
  assert.match(APP, /if \(state\.activeView === "camera" && view !== "camera"\) cameraOnLeave\(\)/);
  // And the teardown actually stops the tracks rather than only detaching.
  assert.match(PANEL, /track\.stop\(\)/);
});

test("detection results are escaped before they reach the DOM", () => {
  // The labels come from a model table, but the row is built as HTML: an
  // unescaped name would be injection surface the moment labels become
  // user-editable.
  assert.match(PANEL, /import \{ esc \} from "\.\.\/format\.js"/);
  assert.match(PANEL, /esc\(row\.label\)/);
});

const importCamera = () => import(pathToFileURL(path.join(ROOT, "desktop/app/camera.js")).href);

test("the loop smooths boxes, self-throttles and degrades; the list holds", async () => {
  // camera.js: per-object tracking with a settled label, one graph per
  // delegate with a runtime GPU→CPU switch, the next pass booked after the
  // measured one, and a prewarm hook so 开启摄像头 never freezes on the compile.
  for (const needle of ["dedupCrossClass", "matchTracks", "voteLabel", "export function warmGraph",
    'delegate = "CPU"', "graphs.clear()",
    "Math.max(interval, Math.round(performance.now() - started) + 12)"]) {
    assert.ok(CAMERA.includes(needle), `camera.js does ${needle}`);
  }
  // The task registry drives all five modes, and the landmark/mask draw
  // helpers exist for the modes that have no boxes.
  const mod = await importCamera();
  assert.deepEqual(Object.keys(mod.TASKS).sort(), ["face", "gesture", "object", "pose", "segment"]);
  for (const needle of ["HAND_CONNECTIONS", "POSE_CONNECTIONS", "outputCategoryMask: true", "numHands: 2", "numPoses: 1"]) {
    assert.ok(CAMERA.includes(needle), `camera.js does ${needle}`);
  }
  // camera-panel: the results list runs on a slow clock with a hold window —
  // a label hovering at the score threshold cannot row-blink several times a
  // second, which is exactly the raw feed's "识别不稳定".
  for (const needle of ["noteTracks", "const HOLD_MS = 700", "const LIST_MS = 250",
    "renderTracks(true)", "warmGraph();", "fillDevices();"]) {
    assert.ok(PANEL.includes(needle), `camera-panel.js does ${needle}`);
  }
});

test("object accuracy rides on the bigger model and a raised bar", () => {
  // Lite0 mislabelled badly in real use; Lite2's larger input plus the score
  // bar is the fix. The threshold is a named constant, so tuning it later
  // means changing one line, not hunting call sites.
  assert.match(CAMERA, /efficientdet_lite2\.tflite/);
  assert.match(CAMERA, /const OBJECT_SCORE_THRESHOLD = 0\.5/);
  assert.match(CAMERA, /scoreThreshold: OBJECT_SCORE_THRESHOLD/);
});

test("one region never carries two labels, and the vote settles transient misreads", async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, "desktop/app/camera.js")).href);
  const { iou, dedupCrossClass, voteLabel, matchTracks } = mod;

  // Overlap math.
  const half = iou({ x: 0, y: 0, w: 100, h: 100 }, { x: 50, y: 0, w: 100, h: 100 });
  assert.ok(half > 0.32 && half < 0.34, `half-shift overlap ≈ 0.33, got ${half}`);

  // The model names one glass twice — bottle 0.7 and wine glass 0.5 over the
  // same region. The lower-scoring label goes; a distant glass stays.
  const glass = { x: 100, y: 100, w: 120, h: 200, label: "瓶子", score: 0.7 };
  const glass2 = { x: 104, y: 104, w: 120, h: 200, label: "酒杯", score: 0.5 };
  const distant = { x: 800, y: 400, w: 120, h: 200, label: "酒杯", score: 0.4 };
  const kept = dedupCrossClass([glass, glass2, distant], 0.6);
  assert.deepEqual(kept.map((box) => box.label), ["瓶子", "酒杯"]);
  // Same-label overlap is the model NMS's business, not ours.
  const sameLabel = dedupCrossClass([glass, { ...glass, x: 110, score: 0.4 }], 0.6);
  assert.equal(sameLabel.length, 2);

  // The vote: nine cups and three bowls IS a cup.
  assert.equal(voteLabel(new Map([["杯子", 9], ["碗", 3]])).label, "杯子");
  assert.ok(voteLabel(new Map([["杯子", 9], ["碗", 3]])).agreement > 0.7);

  // Track identity survives a label flip, so the transient misread never
  // surfaces; stale tracks die and cannot come back.
  const tracks = [];
  const at = 1000;
  matchTracks(tracks, [{ x: 100, y: 100, w: 80, h: 80, label: "杯子", score: 0.8 }], 1280, 720, at);
  assert.equal(tracks.length, 1);
  const flipped = matchTracks(tracks, [{ x: 104, y: 100, w: 80, h: 80, label: "碗", score: 0.7 }], 1280, 720, at + 80);
  assert.equal(tracks.length, 1, "same region, same track");
  assert.equal(flipped[0].label, "杯子", "one bowl vote cannot flip nine cups");
  // Gone for good after 400ms: nothing to draw, nothing to match again.
  assert.equal(matchTracks(tracks, [], 1280, 720, at + 1200).length, 0);
  assert.equal(tracks.length, 0);
});

test("the label table is the model's own 90-entry map, not the compact guess", async () => {
  // EfficientDet's metadata labels.txt (read out of the .tflite) carries the
  // TF OD API's 90-class layout with ten unused slots inside the run — so a
  // compact COCO-80 array mislabels everything past index 10: cat printed as
  // 狗, wine glass as spoon. This is the whole "识别全错".
  const mod = await import(pathToFileURL(path.join(ROOT, "desktop/app/camera.js")).href);
  const labels = mod.COCO_LABELS;
  assert.equal(labels.length, 90, "90 raw class slots");
  assert.equal(labels.filter(Boolean).length, 80, "80 real classes");
  assert.equal(labels[0], "person");
  assert.equal(labels[11], null, "the unused slot right after fire hydrant");
  assert.equal(labels[12], "stop sign", "where the old 80-table's shift began");
  assert.equal(labels[45], "wine glass", "behind the unused slot at 44");
  assert.equal(labels[76], "cell phone");
  assert.equal(labels[89], "toothbrush");
});

test("the results card ends on the stage's bottom line, two rows across", () => {
  const CSS = read("desktop/styles.css");
  // The grid stretches both columns to the same height; the results panel
  // takes the sidebar's remainder so its bottom edge is the stage's.
  const gridRule = CSS.match(/\.camera-grid \{[^}]*\}/)[0];
  assert.match(gridRule, /align-items: stretch/);
  assert.match(CSS, /\.camera-result-panel \{[^}]*flex: 1/);
  // Rows run two across in a smaller cut of the same design, from the top;
  // no empty-state sentence anywhere — an idle list is simply blank.
  const resultsRule = CSS.match(/\.camera-results \{[^}]*\}/)[0];
  assert.match(resultsRule, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(resultsRule, /align-content: start/);
  const rowRule = CSS.match(/\.camera-result \{[^}]*\}/)[0];
  assert.match(rowRule, /font-size: 12px/);
  assert.doesNotMatch(CSS, /\.camera-results\.empty/);
  assert.doesNotMatch(CSS, /camera-results-empty/);
  assert.doesNotMatch(PANEL, /没有识别到物体|没有检测到人脸/);
  assert.doesNotMatch(HTML, /camera-results-empty/);
});

test("待机唤醒 is gesture-only: idle five minutes, an open palm wakes", () => {
  // The page: a switch and the state line. The old light-jump and
  // person-presence triggers are gone — one deliberate act, not many ways to
  // be wrong — and the honest limits stay on the hover tip.
  for (const id of ["camera-wake", "camera-wake-state"]) {
    assert.ok(HTML.includes(`id="${id}"`), `#${id} exists`);
  }
  assert.doesNotMatch(HTML, /camera-wake-light|camera-wake-person|camera-wake-opts/);
  assert.match(HTML, /data-tip="只覆盖屏幕熄灭/);
  assert.match(HTML, /锁屏只亮屏不解锁/);
  assert.match(HTML, /向镜头张开手掌即唤醒/);
  // The panel: armed by five idle minutes, gesture mode required, and the
  // open palm is the only trigger. Prefs persist.
  for (const needle of ["const ARM_IDLE_S = 300", 'const WAKE_GESTURE = "张开手掌"',
    "cam.mode !== \"gesture\"", "lane.cameraWake.enabled", "wakeDisplay()", "lane.systemState()"]) {
    assert.ok(PANEL.includes(needle), `camera-panel.js does ${needle}`);
  }
  assert.doesNotMatch(PANEL, /sampleLuminance|LIGHT_JUMP|personVisible/);
  // The main side: idle time and lock state from powerMonitor, and the wake
  // action nudges the display with a synthetic input instead of shipping a
  // native helper.
  assert.match(MAIN, /powerMonitor\.getSystemIdleTime/);
  assert.match(MAIN, /powerMonitor\.on\("lock-screen"/);
  assert.match(MAIN, /mouse_event/);
  const preload = read("desktop/preload.cjs");
  assert.match(preload, /systemState: \(\) => ipcRenderer\.invoke\("lane:system-state"\)/);
  assert.match(preload, /wakeDisplay: \(\) => ipcRenderer\.invoke\("lane:wake-display"\)/);
});

test("the sidebar is one card with three sections, bottom flush", () => {
  // Device picker, results, wake controls live in one card; the results
  // section flexes so the wake section lands on the card's bottom line and
  // no dead space sits below it. The wake section's honest limits ride its
  // hover tip instead of permanent small print.
  assert.match(HTML, /class="panel camera-side-panel"/);
  const side = HTML.match(/<aside class="camera-side">[\s\S]*?<\/aside>/)[0];
  assert.equal((side.match(/camera-section/g) || []).length, 3, "three sections in the card");
  assert.match(side, /data-tip="只覆盖屏幕熄灭/);
  assert.doesNotMatch(side, /<p class="camera-hint">只覆盖/);
});

test("the header controls run compact and never overflow the card edge", () => {
  assert.match(HTML, /heading-actions camera-actions/);
  const CSS = read("desktop/styles.css");
  const actions = CSS.match(/\.camera-actions \{[^}]*\}/)[0];
  assert.match(actions, /flex-wrap: wrap/);
  // Wrapped buttons align to the right edge instead of hanging mid-page, and
  // the whole block drops below the title when even one line cannot fit.
  assert.match(actions, /justify-content: flex-end/);
  assert.match(actions, /row-gap: 8px/);
  assert.match(CSS, /#view-camera \.heading-row \{ flex-wrap: wrap; \}/);
  assert.match(CSS, /#view-camera \.heading-actions \{ margin-left: auto; \}/);
  assert.match(CSS, /\.camera-actions \.ghost \{ padding: 5px 10px/);
  assert.match(CSS, /\.camera-actions \.primary \{ padding: 6px 12px/);
  // The mode switcher lives above the sidebar card, not in the header — the
  // header keeps only the three action buttons.
  assert.match(CSS, /\.camera-modes \{ display: flex; width: 100%; \}/);
  const header = HTML.match(/<div class="heading-actions camera-actions">[\s\S]*?<\/div>/)[0];
  assert.doesNotMatch(header, /data-camera-mode/);
  const side = HTML.match(/<aside class="camera-side">[\s\S]*?<\/aside>/)[0];
  assert.match(side, /segmented camera-modes/);
  assert.ok(side.indexOf("camera-modes") < side.indexOf("camera-side-panel"),
    "the mode bar sits above the card");
});

test("拍摄提问 hands the captured frame to the chat module", () => {
  assert.match(HTML, /id="camera-ask"/);
  // The button is only meaningful with a live frame.
  assert.match(HTML, /id="camera-ask"[^>]*disabled/);
  const CHAT = read("desktop/app/chat.js");
  assert.match(CHAT, /export async function chatAttachImageFile/);
  assert.match(PANEL, /import \{ chatAttachImageFile \} from "\.\/chat\.js"/);
  // Leaving to chat goes through the nav's own click, which is also what
  // stops the camera — one exit path, not two.
  assert.match(PANEL, /document\.querySelector\('\.nav\[data-view="chat"\]'\)\?\.click\(\)/);
  // The frame is captured before the view switch, not after.
  const askHandler = PANEL.match(/\$\("#camera-ask"\)\?\.addEventListener\("click"[\s\S]*?\}\);/)[0];
  assert.ok(askHandler.indexOf("captureFrame()") < askHandler.indexOf('data-view="chat"'),
    "capture happens first, then the view switch");
});
