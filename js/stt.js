// 영상 소리를 받아서 글자로 바꾸기
// - 재생하면서 전사: 앱 안에서 재생 중인 영상 소리를 20초씩 잘라 Whisper 일꾼에게 보냄
// - 한 번에 전사: 영상 파일 전체 소리를 꺼내 처음부터 끝까지 차례로 보냄
// 이미 글자로 바꾼 구간은 다시 하지 않음 (lec.covered 에 [시작, 끝] 초로 기록)

const SR = 16000;          // Whisper 가 듣는 소리 빠르기 (초당 16000개)
const CHUNK_SEC = 20;      // 한 번에 보내는 길이
const MIN_SEC = 1.5;       // 이보다 짧으면 버림
const QUIET = 0.004;       // 이보다 조용하면 말이 없는 구간으로 봄

// Whisper 가 조용한 구간에서 지어내는 흔한 문장
const JUNK = /(시청해\s*주셔서|구독(과|\s*와)?\s*좋아요|좋아요(와|\s*및)?\s*구독|자막\s*(제공|제작)|MBC\s*뉴스|다음\s*영상에서\s*만나요|오늘도\s*시청)/;

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0];
    if (ch && ch.length) {
      const n = ch[0].length, out = new Float32Array(n);
      for (let c = 0; c < ch.length; c++) { const d = ch[c]; for (let i = 0; i < n; i++) out[i] += d[i] / ch.length; }
      this.port.postMessage(out, [out.buffer]);
    }
    return true;
  }
}
registerProcessor('tap', Tap);`;

export function covers(ranges, t, margin = 0.3) {
  return ranges.some(([s, e]) => t >= s - margin && t < e - margin);
}

function addRange(ranges, s, e) {
  ranges.push([s, e]);
  ranges.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const r of ranges) {
    const last = out.at(-1);
    if (last && r[0] <= last[1] + 0.5) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  ranges.splice(0, ranges.length, ...out);
}

function rms(a) {
  let s = 0;
  for (let i = 0; i < a.length; i += 4) s += a[i] * a[i];
  return Math.sqrt(s / Math.max(1, Math.ceil(a.length / 4)));
}

function cleanText(text) {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t || JUNK.test(t)) return '';
  if (/^[\s.,!?…~\-]+$/.test(t)) return '';
  if (/(.{1,6})\1{5,}/.test(t)) return ''; // 같은 말 반복 (지어낸 말)
  return t;
}

export class Stt {
  // opts: lec, getQuality(), onLines(lines), onStatus(), onError(msg)
  constructor(opts) {
    this.o = opts;
    this.worker = null;
    this.jobs = new Map();   // id -> {start, end, rate, resolve}
    this.nextId = 1;
    this.model = { state: 'idle', loaded: 0, total: 0, device: null };
    this.live = { on: true, buf: [], len: 0, start: null, rate: 1 };
    this.batch = null;       // 한 번에 전사 진행 상황 {done, total, cancel}
  }

  get busy() { return this.jobs.size; }

  // 이미 전사했거나 전사 중인 시각인지
  taken(t, margin = 0.3) {
    if (covers(this.o.lec.covered, t, margin)) return true;
    for (const j of this.jobs.values()) if (t >= j.start - margin && t < j.end - margin) return true;
    return false;
  }

  #ensureWorker() {
    if (this.worker) return this.worker;
    const url = new URL(globalThis.__STT_WORKER__ || './whisper-worker.js', import.meta.url);
    const w = new Worker(url, { type: 'module' });
    w.onmessage = (e) => this.#onMessage(e.data);
    w.onerror = (e) => {
      e.preventDefault?.();
      this.model.state = 'error';
      this.o.onError('전사 프로그램을 불러오지 못했어요. 인터넷 연결을 확인하고 앱을 다시 열어 주세요.');
      for (const j of this.jobs.values()) j.resolve(false);
      this.jobs.clear();
      this.o.onStatus();
    };
    this.worker = w;
    return w;
  }

  // 모델 미리 받기 (처음 한 번)
  prepare() {
    if (this.model.state === 'ready' || this.model.state === 'loading') return;
    this.model.state = 'loading';
    this.#ensureWorker().postMessage({ type: 'load', quality: this.o.getQuality() });
    this.o.onStatus();
  }

  // 품질을 바꾸면 일꾼을 새로 띄움
  reset() {
    this.worker?.terminate();
    this.worker = null;
    for (const j of this.jobs.values()) j.resolve(false);
    this.jobs.clear();
    this.model = { state: 'idle', loaded: 0, total: 0, device: null };
    this.o.onStatus();
  }

  #onMessage(m) {
    if (m.type === 'progress') {
      this.model.state = 'loading';
      this.model.loaded = m.loaded; this.model.total = m.total;
      this.o.onStatus();
    } else if (m.type === 'ready') {
      this.model.state = 'ready'; this.model.device = m.device;
      this.o.onStatus();
    } else if (m.type === 'result') {
      const job = this.jobs.get(m.id);
      if (!job) return;
      this.jobs.delete(m.id);
      const lines = [];
      for (const p of m.parts) {
        const text = cleanText(p.text);
        if (!text) continue;
        const t = Math.min(job.end, job.start + p.t * job.rate);
        lines.push({ t: Math.round(t * 10) / 10, text });
      }
      addRange(this.o.lec.covered, job.start, job.end);
      this.o.onLines(lines);
      this.o.onStatus();
      job.resolve(true);
    } else if (m.type === 'error') {
      const job = this.jobs.get(m.id);
      this.jobs.delete(m.id);
      if (!job) {
        this.model.state = 'error';
        this.o.onError('전사 모델을 받지 못했어요. 인터넷 연결을 확인한 뒤 다시 시도해 주세요. (' + m.message + ')');
      } else {
        this.o.onError('이 구간을 글자로 바꾸지 못했어요: ' + m.message);
      }
      this.o.onStatus();
      job?.resolve(false);
    }
  }

  // 소리 조각 하나를 일꾼에게 보내기. start~end: 영상 속 시간(초), rate: 재생 속도
  send(audio, start, end, rate = 1) {
    if (end - start < MIN_SEC * rate || this.taken((start + end) / 2, 0)) return Promise.resolve(true);
    if (rms(audio) < QUIET) { addRange(this.o.lec.covered, start, end); this.o.onStatus(); return Promise.resolve(true); }
    const id = this.nextId++;
    if (this.model.state === 'idle') this.model.state = 'loading';
    return new Promise((resolve) => {
      this.jobs.set(id, { start, end, rate, resolve });
      this.#ensureWorker().postMessage({ type: 'run', id, audio, quality: this.o.getQuality() }, [audio.buffer]);
      this.o.onStatus();
    });
  }

  // ---------- 재생하면서 전사 ----------
  async attach(video) {
    this.video = video;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!this.ac) {
      this.ac = new AC();
      this.src = this.ac.createMediaElementSource(video);
      this.src.connect(this.ac.destination); // 소리는 그대로 들리게
      this.ac.resume().catch(() => {}); // 화면을 누른 순간에 깨워야 아이패드에서 소리가 남
      try {
        const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
        await this.ac.audioWorklet.addModule(url);
        this.tap = new AudioWorkletNode(this.ac, 'tap');
        this.tap.port.onmessage = (e) => this.#onFrames(e.data);
      } catch {
        // 오래된 브라우저용
        this.tap = this.ac.createScriptProcessor(4096, 2, 1);
        this.tap.onaudioprocess = (e) => {
          const b = e.inputBuffer, n = b.length, out = new Float32Array(n);
          for (let c = 0; c < b.numberOfChannels; c++) { const d = b.getChannelData(c); for (let i = 0; i < n; i++) out[i] += d[i] / b.numberOfChannels; }
          this.#onFrames(out);
        };
      }
      const mute = this.ac.createGain();
      mute.gain.value = 0;
      this.src.connect(this.tap);
      this.tap.connect(mute).connect(this.ac.destination);
    }
    if (this.ac.state !== 'running') await this.ac.resume().catch(() => {});
  }

  resume() { if (this.ac && this.ac.state !== 'running') this.ac.resume().catch(() => {}); }

  setLive(on) { this.live.on = on; if (!on) this.flush(); }

  #onFrames(frame) {
    const v = this.video, L = this.live;
    if (!L.on || !v || v.paused || v.seeking || v.ended) return;
    const t = v.currentTime;
    // 이미 전사한 구간은 건너뜀
    if (this.taken(t)) { if (L.len) this.flush(); return; }
    const sec = L.len / this.ac.sampleRate;
    if (L.len && Math.abs(t - (L.start + sec * L.rate)) > 2) this.flush(); // 앞뒤로 넘긴 경우
    if (!L.len) { L.start = t; L.rate = v.playbackRate || 1; }
    L.buf.push(frame); L.len += frame.length;
    if (L.len / this.ac.sampleRate >= CHUNK_SEC) this.flush();
  }

  // 모아 둔 소리를 보냄 (일시정지, 넘기기, 20초마다)
  flush() {
    const L = this.live;
    if (!L.len || !this.ac) { L.buf = []; L.len = 0; return; }
    const raw = new Float32Array(L.len);
    let o = 0;
    for (const b of L.buf) { raw.set(b, o); o += b.length; }
    const sec = L.len / this.ac.sampleRate;
    const start = L.start, end = L.start + sec * L.rate, rate = L.rate;
    L.buf = []; L.len = 0; L.start = null;
    this.send(resample(raw, this.ac.sampleRate), start, end, rate);
  }

  // ---------- 한 번에 전사 ----------
  async transcribeFile(blob, onProgress) {
    if (this.batch) return;
    const batch = { done: 0, total: 0, cancel: false, phase: 'decode' };
    this.batch = batch;
    this.o.onStatus();
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      let audio;
      const ac = new AC({ sampleRate: SR });
      try {
        const decoded = await ac.decodeAudioData(await blob.arrayBuffer());
        audio = mono(decoded);
        if (decoded.sampleRate !== SR) audio = resample(audio, decoded.sampleRate);
      } finally { ac.close?.(); }
      const dur = audio.length / SR;
      // 재생하면서 보낸 구간이 끝날 때까지 기다림 (같은 구간을 두 번 하지 않게)
      while (this.jobs.size && !batch.cancel) await new Promise((r) => setTimeout(r, 300));
      // 아직 전사 안 한 빈 구간만 골라 20초씩 나눔
      const pieces = [];
      let cur = 0;
      for (const [a, b] of [...this.o.lec.covered, [dur, dur]]) {
        for (let s = cur; s < Math.min(a, dur) - 0.5; s += CHUNK_SEC) pieces.push([s, Math.min(a, dur, s + CHUNK_SEC)]);
        cur = Math.max(cur, b);
      }
      batch.total = pieces.length; batch.phase = 'run';
      this.o.onStatus();
      for (const [s, e] of pieces) {
        if (batch.cancel) break;
        const piece = audio.slice(Math.floor(s * SR), Math.floor(e * SR));
        await this.send(piece, s, e, 1);
        batch.done++;
        onProgress?.(batch);
        this.o.onStatus();
      }
      return !batch.cancel;
    } finally {
      this.batch = null;
      this.o.onStatus();
    }
  }

  cancelBatch() { if (this.batch) this.batch.cancel = true; }

  destroy() {
    this.worker?.terminate();
    try { this.src?.disconnect(); this.tap?.disconnect(); } catch { /* 무시 */ }
    this.ac?.close?.();
  }
}

function mono(buf) {
  if (buf.numberOfChannels === 1) return buf.getChannelData(0).slice();
  const n = buf.length, out = new Float32Array(n);
  for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < n; i++) out[i] += d[i] / buf.numberOfChannels; }
  return out;
}

// 소리 빠르기를 16000 으로 낮춤 (구간 평균)
function resample(input, from) {
  if (from === SR) return input;
  const ratio = from / SR, n = Math.floor(input.length / ratio), out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * ratio), b = Math.min(input.length, Math.floor((i + 1) * ratio));
    let s = 0;
    for (let j = a; j < b; j++) s += input[j];
    out[i] = s / Math.max(1, b - a);
  }
  return out;
}
