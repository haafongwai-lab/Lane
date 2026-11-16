# Vendored MediaPipe vision runtime

Camera detection in the 摄像头 page runs entirely on this machine: the tasks
bundle, its WebAssembly backend and two `.tflite` models are copied from
Google's published artifacts, and no frame leaves the process.

Nothing here is generated or edited. Every file is byte-identical to its
upstream download, and the hashes below are what `test/mediapipe-vendor.test.js`
enforces.

## Files

| File | Bytes | SHA-256 |
|---|---|---|
| `vision_bundle.mjs` | 155,990 | `fb0c02c296f44ce0cc324ba16bd646d8773eb4a7847db4019cc4d0430db7a9b5` |
| `wasm/vision_wasm_internal.js` | 336,624 | `2aa5fd3fdd3d8208cd7587df0bb19fb6925c4ea16a76dd025aedc1f64d6a6309` |
| `wasm/vision_wasm_internal.wasm` | 14,665,716 | `225bc06c0f51a9cf31fea0e9e0b0243e9e01fb5ef332cc1a7fa6656dbdfdaabf` |
| `models/blaze_face_short_range.tflite` | 229,746 | `b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f` |
| `models/efficientdet_lite2.tflite` | 12,138,859 | `5d4ebec1029bc9907aeadb9e7b4ac9cb1da6a19d01ad375210a9ae18ba173302` |
| `models/gesture_recognizer.task` | 8,373,440 | `97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482` |
| `models/pose_landmarker_lite.task` | 5,777,746 | `59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a` |
| `models/selfie_segmenter.tflite` | 249,537 | `191ac9529ae506ee0beefa6b2c945a172dab9d07d1e802a290a4e4038226658b` |
| `LICENSE` | 11,358 | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` |

## Provenance

### `@mediapipe/tasks-vision@1.2.3`

- Package: `@mediapipe/tasks-vision`
- Downloaded from: `https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-1.2.3.tgz`
- Size: 8,798,983 bytes
- npm integrity:
  `sha512-sxJyfhbN+EamexhaaCmUlw7v8vWWMum7VDsORe6d4c8Dk/xlI4qiIgoSw9cE9hpvYhVRRVLIA8y605FbqWkNeQ==`
- Verified on download: SHA-512 of the tarball equals the integrity above.
- The tarball is archived at `vendor/originals/mediapipe-tasks-vision-1.2.3.tgz`.
- Lane copies three files out of it: `vision_bundle.mjs` (the ES module
  entry) and the two halves of the non-module WASM backend. The package's
  `vision_bundle.cjs`, its source maps, and the `*_module_internal.*` pair
  (the ES-module WASM variant, which needs `import.meta.url` resolution the
  file:// page cannot provide) are not vendored.

### Models

Both come from Google's public model storage, the URLs the MediaPipe docs
hand out for these two detectors.

- `models/blaze_face_short_range.tflite` —
  `https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite`
  (229,746 bytes, SHA-256 `b4578f35…b0152f`)
- `models/efficientdet_lite2.tflite` —
  `https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float16/1/efficientdet_lite2.tflite`
  (12,138,859 bytes, SHA-256 `5d4ebec1…ba173302`)
- `models/gesture_recognizer.task` —
  `https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task`
  (8,373,440 bytes, SHA-256 `97952348…2b0482`). A bundle of a hand landmarker
  and a hand-gesture classifier; the categories it returns
  (`None`, `Closed_Fist`, `Open_Palm`, `Pointing_Up`, `Thumb_Down`,
  `Thumb_Up`, `Victory`, `ILoveYou`) are shown translated, nothing mapped by
  index.
- `models/pose_landmarker_lite.task` —
  `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task`
  (5,777,746 bytes, SHA-256 `59929e1d…90d574a`). The lite pose model: 33
  landmarks, one pose.
- `models/selfie_segmenter.tflite` —
  `https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite`
  (249,537 bytes, SHA-256 `191ac952…226658b`). Its metadata labels.txt names a
  single category, `selfie`; the category mask marks background pixels 255
  and everything else is the person.

Both detector models are float16 builds from Google's public model storage,
the URLs the MediaPipe docs hand out. Lite2 replaced Lite0 after real use:
the smaller model's 320px input mislabelled objects badly at desk range (认错
率太高), and its 448px input plus the raised score threshold (0.5) is the
accuracy fix. The superseded Lite0 file and its hash
(`4b591000…e780993`, 7,254,339 bytes) were removed from the copy when Lite2
landed; this line records what it was.

## License

Apache-2.0. `LICENSE` is the canonical Apache License 2.0 text from
<https://www.apache.org/licenses/LICENSE-2.0.txt>.

- Upstream: <https://github.com/google-ai-edge/mediapipe>
- The package's own `README.md` is kept at `README-upstream.md` for reference;
  it documents the task APIs, not this copy.

## How Lane loads it

`desktop/app/camera.js` imports `vision_bundle.mjs` dynamically the first time
the camera page is opened, and points `FilesetResolver` at this directory's
`wasm/` folder and the model paths above. The bundle is a plain ES module with
no Blob-URL or `new Function` use, so it runs under the page's
`script-src 'self'` policy once `wasm-unsafe-eval` is allowed for WASM
compilation.

The two path bases are deliberately different, and mixing them up is silent:

- the dynamic import resolves against the MODULE (`desktop/app/`, so
  `../../vendor/mediapipe/…`);
- the wasm folder and model paths are fetched by the bundle and resolve
  against the PAGE (`desktop/index.html`, so `../vendor/mediapipe/…`).

Using the module-relative string for the model paths produced a 404 that
surfaced as nothing but `[object Event]`; `test/camera.test.js` pins both.

## The runtime's own telemetry is blocked, not allowed

The WASM graphs try to report to `https://odml.pa.googleapis.com/v1/log` when
they run. The camera page's Content Security Policy has no `connect-src`, so
`default-src 'self'` applies and every attempt is refused — observed in the
probe runs as CSP violation messages, with no byte leaving the process. That
refusal is load-bearing for the page's "画面不出机器" promise and must stay:
do not add a `connect-src` for this host.

## Local modifications

None.
