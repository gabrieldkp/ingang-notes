// 강의 화면: 왼쪽 위 인강 영상, 그 아래 필기 페이지(빈 페이지 또는 PDF), 오른쪽 전사 / 타이핑 노트
import { h, fmtTime, uid, debounce, toast } from './util.js';
import { getLecture, putLecture, getFile, putFile } from './db.js';
import { PageView } from './pages.js';
import { art } from './art.js';
import { Stt } from './stt.js';
import { showHelp } from './help.js';

// PDF 뷰어(pdf.js 4.10.38)는 vendor 폴더에 함께 넣어 둬서 인터넷 없이도 동작
const PDFJS = new URL('../vendor/pdfjs/pdf.min.mjs', import.meta.url).href;
const PDFJS_WORKER = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
let pdfjsLib = null;
async function loadPdfjs() {
  if (!pdfjsLib) {
    pdfjsLib = await import(PDFJS);
    pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  }
  return pdfjsLib;
}

const COLORS = ['#111111', '#1f5eff', '#e5322d', '#13a05f'];
const HIGHLIGHT = '#ffd400';
const TOOLS = [['pen', '펜'], ['hl', '형광펜'], ['eraser', '지우개'], ['play', '▶ 필기 눌러 보기']];
const SIZES = [['s', '작게'], ['m', '보통'], ['l', '크게']];

const pref = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const setPref = (k, v) => { try { localStorage.setItem(k, v); } catch { /* 무시 */ } };

export async function openLecture(root, id) {
  const lec = await getLecture(id);
  if (!lec) throw new Error('강의를 찾을 수 없어요');
  lec.ink ||= {}; lec.notes ||= []; lec.transcript ||= []; lec.covered ||= [];

  const state = {
    page: lec.lastPage || 1, pdf: null, tool: 'pen', color: COLORS[0], finger: false,
    live: pref('liveOff', '0') !== '1', quality: pref('sttQuality', 'fast'), vsize: pref('videoSize', 'm'),
    videoUrl: null,
  };
  const save = debounce(() => putLecture(lec), 400);
  let activeTxIdx = -1, wakeLock = null;

  // ---------- 영상 ----------
  const video = h('video', { class: 'video', playsinline: true, 'webkit-playsinline': true, controls: true, preload: 'metadata' });
  const hasVideo = () => !!state.videoUrl;
  const now = () => (hasVideo() ? Math.round(video.currentTime * 10) / 10 : null);

  const stt = new Stt({
    lec,
    getQuality: () => state.quality,
    onLines: (lines) => {
      if (!lines.length) { save(); return; }
      lec.transcript.push(...lines);
      lec.transcript.sort((a, b) => a.t - b.t);
      save();
      renderTranscript();
    },
    onStatus: () => renderStatus(),
    onError: (msg) => toast(msg, 6000),
  });

  // ---------- 화면 요소 ----------
  const titleInput = h('input', { class: 'lec-title', value: lec.title, enterkeyhint: 'done' });
  titleInput.addEventListener('input', () => { lec.title = titleInput.value; save(); });

  const videoInput = h('input', { type: 'file', accept: 'video/*,audio/*,.mp4,.mov,.m4v,.m4a,.mp3,.wav', hidden: true, onChange: (e) => importVideo(e.target.files[0]) });
  const pdfInput = h('input', { type: 'file', accept: 'application/pdf,.pdf', hidden: true, onChange: (e) => importPdf(e.target.files[0]) });

  const videoEmpty = h('div', { class: 'video-empty' },
    h('div', { class: 'hero-pets' }, art('cat'), art('dog')),
    h('p', {}, '인강 영상을 불러오면 여기서 재생돼요.', h('br'), '틀면 강의 말소리가 자동으로 글자가 돼요.'),
    h('button', { class: 'btn primary', onClick: () => videoInput.click() }, art('paw'), '인강 영상 불러오기'),
    h('button', { class: 'btn ghost small', onClick: showHelp }, '영상은 어떻게 준비해요?'));
  const videoBar = h('div', { class: 'video-bar' });
  const videoBox = h('div', { class: 'video-box' }, video, videoEmpty);

  const pv = new PageView({
    lec,
    getPdf: () => state.pdf,
    getTool: () => ({ tool: state.tool, color: state.tool === 'hl' ? HIGHLIGHT : state.color, w: state.tool === 'hl' ? 20 : 2.5, finger: state.finger }),
    now: () => now(),
    onInkChange: () => save(),
    onPick: (st) => seek(st.t),
    onPageChange: (n) => { state.page = n; lec.lastPage = n; updateNav(); save(); },
  });

  const toolbar = h('div', { class: 'toolbar' });
  const pageLabel = h('span', { class: 'page-label' });
  const addPageBtn = h('button', { class: 'btn ghost', onClick: async () => { lec.blankPages = (lec.blankPages || 1) + 1; save(); await pv.build(); pv.scrollToPage(lec.blankPages); } }, '+ 빈 페이지');
  const nav = h('div', { class: 'nav' },
    h('button', { class: 'btn', onClick: () => goPage(state.page - 1) }, '‹ 이전'),
    pageLabel,
    h('button', { class: 'btn', onClick: () => goPage(state.page + 1) }, '다음 ›'),
    addPageBtn);

  // 타이핑 노트
  const notesList = h('ul', { class: 'notes' });
  const composer = h('textarea', { class: 'composer', rows: 2, placeholder: '여기에 타이핑해서 메모 (Enter: 추가, Shift+Enter: 줄바꿈)' });
  composer.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); addNote(); }
  });
  const notesView = h('section', { class: 'panel-view notes-view' },
    h('div', { class: 'section-head' }, h('span', { class: 'section-title' }, art('paw'), '노트')),
    notesList,
    h('div', { class: 'composer-row' }, composer, h('button', { class: 'btn primary', onClick: addNote }, '추가')));

  // 전사
  const txList = h('ul', { class: 'transcript' });
  const statusEl = h('div', { class: 'stt-status' });
  const liveToggle = h('label', { class: 'toggle' },
    h('input', { type: 'checkbox', checked: state.live, onChange: (e) => setLive(e.target.checked) }), ' 자동 전사');
  const qualitySel = h('select', { class: 'select', 'aria-label': '전사 품질', onChange: (e) => setQuality(e.target.value) },
    h('option', { value: 'fast' }, '빠름'), h('option', { value: 'good' }, '정확'));
  qualitySel.value = state.quality;
  const batchBtn = h('button', { class: 'btn small', onClick: () => runBatch() }, '전체 전사');
  const txView = h('section', { class: 'panel-view tx-view' },
    h('div', { class: 'section-head' }, h('span', { class: 'section-title' }, art('paw'), '전사'),
      h('span', { class: 'grow' }), h('button', { class: 'btn ghost small', onClick: copyForSummary }, '요약용 복사')),
    h('div', { class: 'tx-controls' }, liveToggle, h('label', { class: 'toggle' }, '품질 ', qualitySel), h('span', { class: 'grow' }), batchBtn),
    statusEl,
    txList);

  const panel = h('aside', { class: 'panel' }, txView, notesView);

  const watch = h('section', { class: 'watch' },
    videoBox, videoBar,
    h('div', { class: 'slides' }, toolbar, pv.el, nav));

  root.replaceChildren(
    h('div', { class: 'lec-page' },
      h('header', { class: 'lec-header' },
        h('button', { class: 'btn ghost', onClick: () => { location.hash = '#/'; } }, '‹ 목록'),
        titleInput, h('span', { class: 'grow' }),
        h('button', { class: 'btn', onClick: showHelp }, '사용법')),
      h('div', { class: 'lec-main' }, watch, panel),
      videoInput, pdfInput,
    ),
  );

  // ---------- 영상 불러오기 / 재생 ----------
  function renderVideo() {
    videoBox.classList.toggle('has-video', hasVideo());
    watch.dataset.vsize = hasVideo() ? state.vsize : 'none';
    videoBar.hidden = !hasVideo();
    videoBar.replaceChildren(
      h('span', { class: 'hint' }, '영상 크기'),
      ...SIZES.map(([k, label]) => h('button', {
        class: `btn small tool ${state.vsize === k ? 'active' : ''}`,
        onClick: () => { state.vsize = k; setPref('videoSize', k); renderVideo(); },
      }, label)),
      h('span', { class: 'grow' }),
      h('span', { class: 'hint ellipsis' }, lec.videoName || ''),
      h('button', { class: 'btn small', onClick: () => videoInput.click() }, '영상 바꾸기'),
    );
  }

  function setVideoBlob(blob) {
    if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
    state.videoUrl = blob ? URL.createObjectURL(blob) : null;
    if (state.videoUrl) video.src = state.videoUrl; else video.removeAttribute('src');
    renderVideo();
  }

  async function importVideo(file) {
    videoInput.value = '';
    if (!file) return;
    if (!/^(video|audio)\//.test(file.type) && !/\.(mp4|mov|m4v|m4a|mp3|wav|webm|aac)$/i.test(file.name)) {
      toast('영상이나 소리 파일만 열 수 있어요.', 4000);
      return;
    }
    if (lec.transcript.length && !confirm('영상을 바꾸면 지금까지 받은 자막이 지워져요. 바꿀까요? (필기와 노트는 그대로예요)')) return;
    toast('영상을 앱에 저장하는 중이에요. 잠깐만 기다려 주세요.', 4000);
    try {
      await putFile(`${lec.id}:video`, file);
    } catch (err) {
      console.error(err);
      toast('영상을 저장하지 못했어요. 아이패드 저장 공간을 확인해 주세요.', 6000);
      return;
    }
    stt.flush();
    lec.hasVideo = true;
    lec.videoName = file.name;
    lec.transcript = []; lec.covered.splice(0); lec.lastTime = 0;
    if (!lec.title || lec.title === '새 강의') { lec.title = file.name.replace(/\.[^.]+$/, ''); titleInput.value = lec.title; }
    await putLecture(lec);
    setVideoBlob(file);
    renderTranscript(); renderStatus();
    if (state.live) stt.prepare();
    toast('영상을 불러왔어요. ▶ 재생하면 자막이 생기기 시작해요.', 4000);
  }

  // 아이패드는 화면을 누른 순간에만 소리 장치를 켤 수 있어서, 영상 근처를 누르면 미리 연결
  const arm = () => { if (hasVideo()) stt.attach(video).catch((e) => console.error(e)); };
  videoBox.addEventListener('pointerdown', arm);
  videoBox.addEventListener('touchstart', arm, { passive: true });
  video.addEventListener('play', () => { arm(); if (state.live) stt.prepare(); });
  video.addEventListener('pause', () => { stt.flush(); lec.lastTime = video.currentTime; save(); });
  video.addEventListener('seeking', () => stt.flush());
  video.addEventListener('ended', () => stt.flush());
  video.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(video.duration)) { lec.duration = video.duration; save(); }
    if (lec.lastTime > 1 && lec.lastTime < video.duration - 1) video.currentTime = lec.lastTime;
    renderStatus();
  });
  video.addEventListener('error', () => { if (hasVideo()) toast('이 영상은 재생할 수 없는 형식이에요. mp4나 mov 영상을 써 주세요.', 6000); });
  let lastSaveT = 0;
  video.addEventListener('timeupdate', () => {
    const t = video.currentTime;
    highlight(t);
    if (Math.abs(t - lastSaveT) > 10) { lastSaveT = t; lec.lastTime = t; save(); }
  });

  function seek(t) {
    if (t == null) return;
    if (!hasVideo()) { toast('영상을 불러오면 그 장면으로 갈 수 있어요'); return; }
    video.currentTime = t;
  }

  // ---------- 전사 ----------
  function setLive(on) {
    state.live = on;
    setPref('liveOff', on ? '0' : '1');
    stt.setLive(on);
    if (on && !video.paused) stt.prepare();
    renderStatus();
  }

  function setQuality(q) {
    if (stt.batch) { qualitySel.value = state.quality; toast('전체 전사가 끝난 뒤에 바꿀 수 있어요'); return; }
    state.quality = q;
    setPref('sttQuality', q);
    stt.reset();
    if (q === 'good') toast('정확 모드는 처음에 약 250MB를 받아요. 와이파이에서 써 주세요.', 5000);
  }

  const coveredPct = () => {
    if (!lec.duration) return 0;
    const s = lec.covered.reduce((a, [x, y]) => a + (y - x), 0);
    return Math.min(100, Math.round((s / lec.duration) * 100));
  };

  function renderStatus() {
    const m = stt.model, b = stt.batch;
    let text, cls = '';
    if (!hasVideo()) text = '영상을 불러오면 전사할 수 있어요.';
    else if (m.state === 'error') { text = '전사 프로그램을 받지 못했어요. 인터넷을 확인하고 다시 재생해 보세요.'; cls = 'warn'; }
    else if (m.state === 'loading' && m.total > 0) text = `전사 프로그램 받는 중 ${Math.round((m.loaded / m.total) * 100)}% (처음 한 번만, ${Math.round(m.total / 1e6)}MB)`;
    else if (m.state === 'loading') text = '전사 프로그램 준비 중…';
    else if (b && b.phase === 'decode') text = '영상에서 소리를 꺼내는 중… (긴 영상은 1~2분 걸려요)';
    else if (b) text = `전체 전사 중 ${b.done} / ${b.total} 구간. 이 화면을 켜 두세요.`;
    else if (stt.busy) text = `글자로 바꾸는 중… ${stt.busy > 1 ? `(밀린 구간 ${stt.busy}개)` : ''}`;
    else if (!state.live) text = '자동 전사가 꺼져 있어요.';
    else text = video.paused ? '▶ 재생하면 자막이 생겨요.' : '듣는 중… 20초마다 자막이 붙어요.';
    const pct = coveredPct();
    statusEl.className = `stt-status ${cls}`;
    statusEl.replaceChildren(
      h('span', { class: `dot ${stt.busy || b ? 'on' : ''}` }),
      h('span', { class: 'grow' }, text),
      ...(hasVideo() && lec.duration > 0 ? [h('span', { class: 'badge' }, `전사 ${pct}%`)] : []));
    batchBtn.textContent = b ? '전체 전사 멈추기' : '전체 전사';
    batchBtn.disabled = !hasVideo();
    m.state === 'loading' && m.total > 0
      ? statusEl.style.setProperty('--p', `${(m.loaded / m.total) * 100}%`)
      : statusEl.style.removeProperty('--p');
  }

  async function runBatch() {
    if (stt.batch) { stt.cancelBatch(); return; }
    if (!hasVideo()) return;
    if (coveredPct() >= 99) { toast('이미 전부 전사했어요'); return; }
    const blob = await getFile(`${lec.id}:video`);
    if (!blob) return;
    video.pause();
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { wakeLock = null; }
    stt.prepare();
    let ok = false;
    try {
      ok = await stt.transcribeFile(blob);
    } catch (err) {
      console.error(err);
      toast('영상에서 소리를 꺼내지 못했어요. 영상이 너무 길면 재생하면서 전사해 주세요.', 7000);
    } finally {
      wakeLock?.release?.().catch(() => {}); wakeLock = null;
    }
    save.flush();
    if (ok) toast('전체 전사가 끝났어요!', 4000);
    renderStatus();
  }

  function txLine(line, i) {
    return h('li', { 'data-i': i, onClick: () => seek(line.t) }, h('span', { class: 'chip' }, fmtTime(line.t)), ' ', line.text);
  }
  function renderTranscript() {
    const nearBottom = txList.scrollHeight - txList.scrollTop - txList.clientHeight < 120;
    txList.replaceChildren(...lec.transcript.map(txLine));
    activeTxIdx = -1;
    if (!lec.transcript.length) {
      txList.append(h('li', { class: 'empty' }, art('cat'), hasVideo()
        ? '영상을 재생하면 강의 말소리가 여기에 자막으로 쌓여요.'
        : '먼저 왼쪽에서 인강 영상을 불러와 주세요.'));
    }
    if (hasVideo()) highlight(video.currentTime, !nearBottom);
    if (nearBottom && video.paused) txList.scrollTop = txList.scrollHeight;
    renderStatus();
  }
  function highlight(t, keep = false) {
    let idx = -1;
    for (let i = 0; i < lec.transcript.length; i++) { if (lec.transcript[i].t <= t) idx = i; else break; }
    if (idx === activeTxIdx) return;
    txList.children[activeTxIdx]?.classList.remove('active');
    activeTxIdx = idx;
    const li = txList.children[idx];
    if (li && li.dataset.i != null) { li.classList.add('active'); if (!keep) li.scrollIntoView({ block: 'nearest' }); }
  }

  // ---------- 툴바 / 페이지 ----------
  function renderToolbar() {
    toolbar.replaceChildren(
      ...TOOLS.map(([k, label]) => h('button', { class: `btn tool ${state.tool === k ? 'active' : ''}`, onClick: () => { state.tool = k; renderToolbar(); } }, label)),
      h('span', { class: 'sep' }),
      ...COLORS.map((c) => h('button', {
        class: `swatch ${state.color === c && state.tool === 'pen' ? 'active' : ''}`,
        style: `background:${c}`, 'aria-label': '색상',
        onClick: () => { state.color = c; state.tool = 'pen'; renderToolbar(); },
      })),
      h('span', { class: 'sep' }),
      h('button', { class: 'btn', onClick: () => pv.undo() }, '되돌리기'),
      h('label', { class: 'toggle' },
        h('input', { type: 'checkbox', checked: state.finger, onChange: (e) => { state.finger = e.target.checked; pv.setFinger(state.finger); } }), ' 손가락 필기'),
      h('span', { class: 'grow' }),
      h('button', { class: 'btn', onClick: () => pdfInput.click() }, lec.hasPdf ? 'PDF 바꾸기' : '슬라이드 PDF 불러오기'),
    );
  }

  const pageCount = () => pv.count || 1;
  function updateNav() {
    pageLabel.textContent = `${state.page} / ${pageCount()}`;
    addPageBtn.hidden = !!state.pdf;
  }
  function goPage(n) {
    n = Math.min(Math.max(1, n), pageCount());
    pv.scrollToPage(n, Math.abs(n - state.page) <= 2);
  }

  async function loadPdf() {
    const blob = await getFile(`${lec.id}:pdf`);
    if (!blob) { state.pdf = null; return; }
    try {
      const lib = await loadPdfjs();
      state.pdf = await lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
      state.page = Math.min(state.page, state.pdf.numPages);
    } catch (err) {
      console.error(err);
      toast('PDF를 열지 못했어요. 파일이 손상됐는지 확인해 주세요.');
    }
  }

  async function importPdf(file) {
    pdfInput.value = '';
    if (!file) return;
    if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) {
      toast('PDF만 열 수 있어요. PPT는 PowerPoint나 Keynote에서 PDF로 내보낸 뒤 불러와 주세요.', 4000);
      return;
    }
    await putFile(`${lec.id}:pdf`, file);
    lec.hasPdf = true;
    lec.pdfName = file.name;
    await putLecture(lec);
    state.page = 1;
    await loadPdf();
    await pv.build();
    pv.scrollToPage(1, false);
    renderToolbar(); updateNav();
  }

  // ---------- 노트 ----------
  function addNote() {
    const text = composer.value.trim();
    if (!text) return;
    lec.notes.push({ id: uid(), t: now(), page: state.page, text });
    composer.value = '';
    save();
    renderNotes();
    notesList.scrollTop = notesList.scrollHeight;
  }

  function renderNotes() {
    notesList.replaceChildren(...lec.notes.map((n) => {
      const body = h('div', { class: 'note-body', contenteditable: 'true' }, n.text);
      body.addEventListener('blur', () => {
        const text = body.innerText.trim();
        if (!text) { lec.notes = lec.notes.filter((x) => x.id !== n.id); renderNotes(); } else n.text = text;
        save();
      });
      return h('li', { class: 'note' },
        h('div', { class: 'chips' },
          n.t != null && h('button', { class: 'chip', onClick: () => seek(n.t) }, `▶ ${fmtTime(n.t)}`),
          h('button', { class: 'chip', onClick: () => goPage(n.page) }, `p.${n.page}`),
          h('span', { class: 'grow' }),
          h('button', { class: 'chip ghost', 'aria-label': '삭제', onClick: () => { lec.notes = lec.notes.filter((x) => x.id !== n.id); save(); renderNotes(); } }, '×')),
        body);
    }));
    if (!lec.notes.length) notesList.append(h('li', { class: 'empty' }, art('dog'), '영상을 보면서 떠오르는 걸 타이핑하세요. 그때 영상 시간이 같이 저장돼요.'));
  }

  // 전사 + 노트를 복사해서 Claude 앱에 붙여넣기
  async function copyForSummary() {
    const lines = [`아래는 "${lec.title}" 인강의 전사문과 내 노트야. 핵심 내용을 순서대로 요약하고, 강사가 강조한 부분과 시험에 나올 만한 내용을 따로 정리해 줘.`, ''];
    lines.push('## 전사문');
    for (const l of lec.transcript) lines.push(`[${fmtTime(l.t)}] ${l.text}`);
    lines.push('', '## 내 노트');
    for (const n of [...lec.notes].sort((a, b) => (a.t ?? 0) - (b.t ?? 0))) lines.push(`[${n.t != null ? fmtTime(n.t) + ' · ' : ''}페이지 ${n.page}] ${n.text}`);
    const text = lines.join('\n');
    try { await navigator.clipboard.writeText(text); toast('복사했어요. Claude 앱에 붙여넣어 요약을 받아보세요.'); } catch {
      const ta = h('textarea', { class: 'copy-fallback' }, text);
      document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
      toast('복사했어요');
    }
  }

  const onVis = () => {
    if (document.visibilityState === 'hidden') { lec.lastTime = video.currentTime; save.flush(); }
    else stt.resume();
  };
  document.addEventListener('visibilitychange', onVis);

  // ---------- 시작 ----------
  if (lec.hasVideo) {
    const blob = await getFile(`${lec.id}:video`);
    if (blob) setVideoBlob(blob); else { lec.hasVideo = false; save(); }
  }
  renderVideo();
  if (lec.hasPdf) await loadPdf();
  renderToolbar(); renderNotes(); renderTranscript(); updateNav();
  const startPage = lec.lastPage || 1;
  await pv.build();
  pv.scrollToPage(startPage, false);
  requestAnimationFrame(() => pv.scrollToPage(startPage, false));

  return async () => {
    video.pause();
    stt.destroy();
    pv.destroy();
    document.removeEventListener('visibilitychange', onVis);
    wakeLock?.release?.().catch(() => {});
    lec.lastTime = video.currentTime || lec.lastTime;
    await save.flush();
    if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
    state.pdf?.destroy?.();
  };
}
