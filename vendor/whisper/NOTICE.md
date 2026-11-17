# Vendored Whisper speech recognition

The 问答 page's voice input runs on this machine: the recording is decoded,
resampled and transcribed by a Whisper model through Transformers.js and
ONNX Runtime Web, all vendored here. No audio leaves the process, and the
page policy refuses the runtime's own telemetry attempts.

Nothing here is generated or edited. Every file is byte-identical to its
upstream download; the hashes below are what `test/whisper-vendor.test.js`
enforces.

## Files

| File | Bytes | SHA-256 |
|---|---|---|
| `transformers.web.min.js` | 469,931 | `a8413eff44e055305b2028885b94caf591ce961b421e83b6d9f39fe8f29bda67` |
| `ort/ort.min.mjs` | 355,057 | `70869c209b39097fe577ac4c1ae60cbfdf1574747b2d644423c16ffd9af7f2b5` |
| `ort/ort-wasm-simd-threaded.mjs` | 20,856 | `43c25054b6b9ac000f786c65545ff83a45f871e0e310e8c2f4d48a363bb66db4` |
| `ort/ort-wasm-simd-threaded.wasm` | 11,133,407 | `f061472c6e77d6d50d079aacdc0ff9b63fee287ddd2cbf46cf62438d3891de2b` |
| `ort/ort-wasm-simd-threaded.jsep.mjs` | 44,484 | `08fb86ec433c78bfb032c5d84a68b8e8e5a8d81268fa39e24314179a5767a5b9` |
| `ort/ort-wasm-simd-threaded.jsep.wasm` | 21,596,019 | `c46655e8a94afc45338d4cb2b840475f88e5012d524509916e505079c00bfa39` |
| `models/whisper-base/config.json` | 2,248 | `d1d347fdb422e6347c2f843a90d375aa67ea3f4b3e20d2c3075f9a9f6243685b` |
| `models/whisper-base/generation_config.json` | 3,776 | `3bba359e33fdd6dc1c10f71846a477d339b0242f462f70ea1dd73274caa38d05` |
| `models/whisper-base/preprocessor_config.json` | 339 | `a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d` |
| `models/whisper-base/tokenizer.json` | 2,480,466 | `27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566` |
| `models/whisper-base/tokenizer_config.json` | 282,683 | `2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce` |
| `models/whisper-base/onnx/encoder_model_quantized.onnx` | 23,200,850 | `3e345e977b55620a37c0c2b2af0644e019afdfad562dcf71eb929bb7274285f9` |
| `models/whisper-base/onnx/decoder_model_merged_quantized.onnx` | 53,707,539 | `a6beb6baabb66f00b6a686d828c95ffca6146d51900cbad0266cad38f64cf861` |
| `LICENSE` | Apache-2.0 canonical text | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` |

## Provenance

### `@huggingface/transformers@3.8.1` (the runtime)

- npm package; the file is its published `dist/transformers.web.min.js`
  (469,931 bytes, SHA-256 `a8413eff…bda67`).
- It imports two bare specifiers — `onnxruntime-common` and
  `onnxruntime-web` — which the 问答 page resolves through an import map to
  `ort/onnxruntime-common/` (the published `dist/esm` of
  `onnxruntime-common`, copied file-for-file) and `ort/ort.min.mjs` (the
  published self-contained entry of `onnxruntime-web@1.22.0-dev.…89f8206ba4`).

### `onnxruntime-web@1.22.0-dev.20250409-89f8206ba4`

- npm package; Lane vendors the self-contained `dist/ort.min.mjs` entry and
  both CPU WASM backend pairs — the plain pair
  (`ort-wasm-simd-threaded.mjs` + `.wasm`, 11,133,407 bytes, SHA-256
  `f061472c…3891de2b`) and the JSEP pair (`…jsep.mjs` + `…jsep.wasm`,
  21,596,019 bytes, SHA-256 `c46655e8…c00bfa39`): this dev build of ort
  selects the JSEP loader whenever WebGPU is present, so both pairs must
  ship or the backend never loads.

### Models — `Xenova/whisper-base`, quantized ONNX

- Upstream: <https://huggingface.co/Xenova/whisper-base> (multilingual,
  6 languages family default; auto-detects zh/en and 90+ more)
- Downloaded through the huggingface.co mirror `https://hf-mirror.com/…`
  (the origin itself is unreachable from this network); the files are the
  published `resolve/main` artifacts, hashes recorded above.
- Files: `config.json`, `generation_config.json`,
  `preprocessor_config.json`, `tokenizer.json`, `tokenizer_config.json`,
  `onnx/encoder_model_quantized.onnx` (23,200,850 bytes),
  `onnx/decoder_model_merged_quantized.onnx` (53,707,539 bytes).

## License

Apache-2.0 — `LICENSE` is the canonical Apache License 2.0 text from
<https://www.apache.org/licenses/LICENSE-2.0.txt>.

- Runtime upstream: <https://github.com/huggingface/transformers.js>
- Model upstream: <https://huggingface.co/Xenova/whisper-base>

## How Lane loads it

`desktop/app/speech.js` imports `transformers.web.min.js` lazily on the first
voice recording, with `env.allowRemoteModels = false` — every artifact comes
from this directory. The two bare imports resolve through the page's import
map (index.html), the model through
`env.localModelPath = ../vendor/whisper/models/`, and the WASM backend
through an ABSOLUTE wasmPaths URL computed from the page's location —
`new URL("../vendor/whisper/ort/", location.href)`. The absolute form is
required: ort imports its .mjs loader against its own module URL but fetches
the .wasm against the document, so a relative prefix resolves the two on
different bases and only one of them ever lands. Recording captures the
microphone locally, decodes and resamples to 16 kHz mono in the page, and
hands the clip to the pipeline.

## The runtime's own network attempts are blocked, not allowed

Transformers.js probes its model repository configuration over the network
unless `allowRemoteModels` is false — Lane sets that, and the page's CSP has
no `connect-src`, so `default-src 'self'` would refuse the attempt anyway.
Both layers stay: the page's "语音不出机器" promise holds even if a future
version changes the flag's default.

## Local modifications

None.
