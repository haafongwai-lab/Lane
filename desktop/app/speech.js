/**
 * 语音输入: record the microphone and transcribe it on this machine.
 *
 * The stack is the same discipline as the camera page — the audio is
 * captured, decoded, resampled and transcribed locally by a vendored Whisper
 * model through Transformers.js, and nothing is sent anywhere. The page's
 * CSP has no connect-src, so even the runtime's own repository probes are
 * refused; env.allowRemoteModels = false keeps it from trying in the first
 * place.
 *
 * Shape of a turn: MediaRecorder captures the mic, the webm/opus blob is
 * decoded with the page's AudioContext and resampled to 16 kHz mono (the
 * Whisper feature input), and the pipeline returns the text for the language
 * it heard. The result lands in the asker's input box — transcribed text is
 * a draft to edit, never a message sent on the user's behalf.
 */

// Two bases, and mixing them up fails silently: the dynamic import below
// resolves against THIS module (desktop/app/, so ../../), while
// localModelPath and wasmPaths are fetched against the PAGE (desktop/, so
// ../). The camera module carries the same pair for the same reason.
const MODULE_VENDOR = "../../vendor/whisper";
const PAGE_VENDOR = "../vendor/whisper";
const MODEL_ID = "whisper-base";
const MAX_RECORD_MS = 60_000;

let transcriberPromise = null;
let stream = null;
let recorder = null;
let chunks = [];
let stopped = false;

/**
 * Loads the pipeline once. allowRemoteModels = false is load-bearing: the
 * runtime must not so much as probe its model repository over the network —
 * every artifact comes from vendor/whisper/.
 */
async function loadTranscriber() {
  if (!transcriberPromise) {
    transcriberPromise = (async () => {
      const mod = await import(`${MODULE_VENDOR}/transformers.web.min.js`);
      mod.env.allowLocalModels = true;
      mod.env.allowRemoteModels = false;
      mod.env.localModelPath = `${PAGE_VENDOR}/models`;
      // wasmPaths MUST be set: the default is a jsdelivr CDN URL, and the
      // CSP refuses it. An ABSOLUTE URL is required, and it cannot be a
      // page- or module-relative prefix — ort resolves the .mjs import
      // against its own module URL but fetches the .wasm against the
      // document, so only one of the two would ever resolve. A URL computed
      // from the page's location lands both on vendor/whisper/ort/.
      mod.env.backends.onnx.wasm.wasmPaths = new URL(`${PAGE_VENDOR}/ort/`, location.href).href;
      return mod.pipeline("automatic-speech-recognition", MODEL_ID, { dtype: "q8" });
    })().catch((error) => {
      transcriberPromise = null;
      throw new Error(`语音模型加载失败：${error?.message || error}`);
    });
  }
  return transcriberPromise;
}

/**
 * Warms the model while the page is open — the first 转写 then runs on a
 * compiled graph instead of freezing while the WASM and the ONNX files
 * load. Silent on failure; the turn reports its own.
 */
export function warmSpeech() {
  loadTranscriber().catch(() => {});
}

/** Opens the microphone. The app grants media to its own page only. */
async function openMic() {
  return navigator.mediaDevices.getUserMedia({ audio: true });
}

/**
 * Starts a recording. Returns a handle whose `stop()` ends capture and
 * resolves to a 16 kHz mono Float32Array; `cancel()` throws the recording
 * away. Recording auto-stops at MAX_RECORD_MS — Whisper's context and the
 * editor's patience both end around there.
 */
export async function startRecording() {
  stream = await openMic();
  chunks = [];
  stopped = false;
  recorder = new MediaRecorder(stream);
  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size) chunks.push(event.data);
  };
  const autoStop = setTimeout(() => { stopped = true; recorder.stop(); }, MAX_RECORD_MS);
  const done = new Promise((resolve, reject) => {
    recorder.onstop = async () => {
      clearTimeout(autoStop);
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch {}
      }
      const wasCancelled = stopped;
      const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
      recorder = null;
      stream = null;
      chunks = [];
      if (wasCancelled) { reject(Object.assign(new Error("cancelled"), { cancelled: true })); return; }
      try {
        const audio = await toSixteenKMono(blob);
        resolve(audio);
      } catch (error) {
        reject(error);
      }
    };
    recorder.onerror = () => {
      clearTimeout(autoStop);
      recorder = null;
      for (const track of stream?.getTracks?.() || []) {
        try { track.stop(); } catch {}
      }
      stream = null;
      reject(new Error("录音失败"));
    };
  });
  recorder.start();
  return {
    done,
    stop() { if (recorder && recorder.state !== "inactive") recorder.stop(); },
    cancel() { stopped = true; if (recorder && recorder.state !== "inactive") recorder.stop(); }
  };
}

/** Decodes any recorded blob and resamples to Whisper's 16 kHz mono. */
async function toSixteenKMono(blob) {
  const buffer = await blob.arrayBuffer();
  const context = new AudioContext();
  const decoded = await context.decodeAudioData(buffer);
  await context.close();
  const frames = Math.ceil(decoded.duration * 16000);
  if (frames <= 0) throw new Error("没有录到声音");
  const offline = new OfflineAudioContext(1, frames, 16000);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0);
}

/**
 * The languages the mic button cycles. Whisper's multilingual model would
 * otherwise default to English decoding (transformers.js does, loudly), and
 * a Chinese voice transcribed as English is the failure that matters most
 * here — so the button starts on Chinese and the asker flips one click.
 */
export const SPEECH_LANGUAGES = [
  { code: "chinese", label: "中" },
  { code: "english", label: "EN" }
];

/**
 * Transcribes a clip in the chosen language. The model is multilingual; the
 * language names the decoder task, and transcription stays transcription —
 * no translation task is offered from the mic button.
 */
export async function transcribe(pcm, language = "chinese") {
  const transcriber = await loadTranscriber();
  const output = await transcriber(pcm, { language, return_timestamps: false });
  return String(output?.text || "").trim();
}

/** True while a recording handle exists — the button's state input. */
export function isRecording(handle) {
  return Boolean(handle);
}
