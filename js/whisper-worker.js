// 아이패드 안에서 강의 소리를 한국어 글자로 바꾸는 일꾼 (Whisper 음성 인식 모델)
// - 모델은 처음 한 번만 인터넷에서 받고, 그 뒤로는 아이패드에 저장된 것을 씀
// - 소리는 아이패드 밖으로 보내지 않음
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';

env.allowLocalModels = false;
env.useBrowserCache = true;

const MODELS = {
  fast: 'onnx-community/whisper-base',
  good: 'onnx-community/whisper-small',
};

let asr = null, loadedKey = null, loading = null;

async function hasWebGPU() {
  try { return !!(navigator.gpu && await navigator.gpu.requestAdapter()); } catch { return false; }
}

async function load(quality) {
  const key = MODELS[quality] ? quality : 'fast';
  if (asr && loadedKey === key) return asr;
  if (loading && loading.key === key) return loading.p;
  const p = (async () => {
    const gpu = await hasWebGPU();
    const files = new Map();
    const progress = (d) => {
      if (d.status !== 'progress' || !d.file) return;
      files.set(d.file, { loaded: d.loaded || 0, total: d.total || 0 });
      let loaded = 0, total = 0;
      for (const f of files.values()) { loaded += f.loaded; total += f.total; }
      postMessage({ type: 'progress', loaded, total });
    };
    const opts = gpu
      ? { device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' }, progress_callback: progress }
      : { device: 'wasm', dtype: 'q8', progress_callback: progress };
    let pipe, device = gpu ? 'webgpu' : 'wasm';
    try {
      pipe = await pipeline('automatic-speech-recognition', MODELS[key], opts);
    } catch (err) {
      if (!gpu) throw err;
      // 그래픽 가속이 안 되면 일반 방식으로 다시 시도
      device = 'wasm';
      pipe = await pipeline('automatic-speech-recognition', MODELS[key], { device: 'wasm', dtype: 'q8', progress_callback: progress });
    }
    asr = pipe; loadedKey = key;
    postMessage({ type: 'ready', device });
    return pipe;
  })();
  loading = { key, p };
  try { return await p; } finally { if (loading?.p === p) loading = null; }
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'load') { await load(m.quality); return; }
    if (m.type === 'run') {
      const pipe = await load(m.quality);
      const out = await pipe(m.audio, { language: 'korean', task: 'transcribe', return_timestamps: true });
      const parts = (out.chunks?.length ? out.chunks : [{ timestamp: [0, null], text: out.text }])
        .map((c) => ({ t: c.timestamp?.[0] ?? 0, text: (c.text || '').trim() }))
        .filter((c) => c.text);
      postMessage({ type: 'result', id: m.id, parts });
    }
  } catch (err) {
    postMessage({ type: 'error', id: m.id, message: String(err?.message || err) });
  }
};
