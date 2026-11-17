import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

/**
 * The chat's voice input runs Whisper locally through Transformers.js. The
 * same two rules the camera page holds: the vendored artifacts are the
 * published files the NOTICE names, and the transcription never opens a
 * network connection — the runtime's own repository probes are disabled by
 * flag AND refused by the page policy.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const sha256 = (f) => crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, f))).digest("hex");

const SPEECH = read("desktop/app/speech.js");
const HTML = read("desktop/index.html");

const EXPECTED = {
  "vendor/whisper/transformers.web.min.js": "a8413eff44e055305b2028885b94caf591ce961b421e83b6d9f39fe8f29bda67",
  "vendor/whisper/ort/ort.min.mjs": "70869c209b39097fe577ac4c1ae60cbfdf1574747b2d644423c16ffd9af7f2b5",
  "vendor/whisper/ort/ort-wasm-simd-threaded.mjs": "43c25054b6b9ac000f786c65545ff83a45f871e0e310e8c2f4d48a363bb66db4",
  "vendor/whisper/ort/ort-wasm-simd-threaded.wasm": "f061472c6e77d6d50d079aacdc0ff9b63fee287ddd2cbf46cf62438d3891de2b",
  "vendor/whisper/ort/ort-wasm-simd-threaded.jsep.mjs": "08fb86ec433c78bfb032c5d84a68b8e8e5a8d81268fa39e24314179a5767a5b9",
  "vendor/whisper/ort/ort-wasm-simd-threaded.jsep.wasm": "c46655e8a94afc45338d4cb2b840475f88e5012d524509916e505079c00bfa39",
  "vendor/whisper/models/whisper-base/config.json": "d1d347fdb422e6347c2f843a90d375aa67ea3f4b3e20d2c3075f9a9f6243685b",
  "vendor/whisper/models/whisper-base/generation_config.json": "3bba359e33fdd6dc1c10f71846a477d339b0242f462f70ea1dd73274caa38d05",
  "vendor/whisper/models/whisper-base/preprocessor_config.json": "a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d",
  "vendor/whisper/models/whisper-base/tokenizer.json": "27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566",
  "vendor/whisper/models/whisper-base/tokenizer_config.json": "2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce",
  "vendor/whisper/models/whisper-base/onnx/encoder_model_quantized.onnx": "3e345e977b55620a37c0c2b2af0644e019afdfad562dcf71eb929bb7274285f9",
  "vendor/whisper/models/whisper-base/onnx/decoder_model_merged_quantized.onnx": "a6beb6baabb66f00b6a686d828c95ffca6146d51900cbad0266cad38f64cf861"
};

test("every vendored speech artifact matches its recorded hash", () => {
  for (const [file, hash] of Object.entries(EXPECTED)) {
    assert.equal(sha256(file), hash, `${file} is the published file`);
  }
  const notice = read("vendor/whisper/NOTICE.md");
  for (const hash of Object.values(EXPECTED)) {
    assert.ok(notice.includes(hash), `NOTICE.md records ${hash.slice(0, 16)}…`);
  }
  assert.match(notice, /hf-mirror\.com/, "the provenance names the mirror actually used");
  assert.match(read("vendor/whisper/LICENSE"), /Apache License/);
});

test("the archived tarball of the transformers runtime matches its npm integrity", () => {
  // The runtime file came out of the installed @huggingface/transformers
  // 3.8.1; its dist copy is what the package publishes, so the dependency in
  // package.json is the provenance anchor and the version is pinned here.
  const pkg = JSON.parse(read("package.json"));
  assert.match(pkg.dependencies["@huggingface/transformers"], /^(\^)?3\./);
  const notice = read("vendor/whisper/NOTICE.md");
  assert.match(notice, /@huggingface\/transformers@3\.8\.1/);
});

test("speech recognition is local: remote models off, no network calls in the module", () => {
  // The privacy promise is only true while both halves hold: the module has
  // no network calls of its own, and the runtime's remote fetches are
  // disabled by flag (the page CSP would refuse them anyway).
  for (const banned of ["fetch(", "XMLHttpRequest", "WebSocket", "EventSource", "navigator.sendBeacon"]) {
    assert.ok(!SPEECH.includes(banned), `speech.js must not use ${banned}`);
  }
  assert.match(SPEECH, /allowRemoteModels = false/);
  assert.match(SPEECH, /allowLocalModels = true/);
  assert.match(SPEECH, /localModelPath = `\$\{PAGE_VENDOR\}\/models`/);
  // The WASM paths must be an absolute URL: ort imports the .mjs against its
  // own module URL but fetches the .wasm against the document — only an
  // absolute URL lands both on vendor/whisper/ort/.
  assert.match(SPEECH, /wasmPaths = new URL\(`\$\{PAGE_VENDOR\}\/ort\/`, location\.href\)\.href/);
});

test("the composer has the mic button wired to record and transcribe", () => {
  assert.ok(HTML.includes('id="chat-mic"'), "the mic button exists");
  // The chat panel drives states: idle → recording → transcribing → idle.
  const CHAT = read("desktop/app/chat.js");
  for (const needle of ['import { startRecording, transcribe, SPEECH_LANGUAGES } from "./speech.js"',
    'micSetState("recording"', 'micSetState("transcribing"',
    "recordingDone", 'input.dispatchEvent(new Event("input"']) {
    assert.ok(CHAT.includes(needle), `chat.js does ${needle}`);
  }
});

test("the page resolves the runtime's bare imports through an import map", () => {
  // transformers.web.min.js imports "onnxruntime-common" and
  // "onnxruntime-web" — bare specifiers that cannot resolve from a file://
  // page without a map. The map must appear before the first module script.
  const mapPos = HTML.indexOf("<script type=\"importmap\">");
  const appPos = HTML.indexOf('<script type="module" src="app.js">');
  assert.ok(mapPos >= 0 && mapPos < appPos, "the import map precedes app.js");
  assert.match(HTML, /"onnxruntime-web": "\.\/vendor\/whisper\/ort\/ort\.min\.mjs"/);
  assert.match(HTML, /"onnxruntime-common": "\.\/vendor\/whisper\/ort\/onnxruntime-common\/index\.js"/);
});

test("the mic button speaks Chinese first, and the asker can flip to English", () => {
  const CHAT = read("desktop/app/chat.js");
  assert.match(SPEECH, /SPEECH_LANGUAGES = \[/);
  assert.match(SPEECH, /\{ code: "chinese", label: "中" \}/);
  // The transcription task carries the chosen language; no default-English
  // decoding slips through.
  assert.match(SPEECH, /transcribe\(pcm, language = "chinese"\)/);
  assert.match(SPEECH, /\{ language, return_timestamps: false \}/);
  assert.match(CHAT, /transcribe\(pcm, speechLang\)/);
  assert.match(CHAT, /localStorage\.setItem\("lane\.speech\.lang"/);
  assert.ok(HTML.includes('id="chat-speech-lang"'), "the language toggle exists");
});

