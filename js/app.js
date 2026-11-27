// 앱 시작점: 강의 목록 화면과 화면 전환
import { $, h, fmtDate, fmtTime, uid, toast, APP_VERSION } from './util.js';
import { listLectures, putLecture, deleteLecture, requestPersist } from './db.js';
import { openLecture } from './lecture.js';
import { art } from './art.js';
import { showHelp, showHelpOnce } from './help.js';

const app = $('#app');
let cleanup = null;

function newLecture(title) {
  return {
    id: uid(),
    title: title || '새 강의',
    createdAt: Date.now(),
    hasVideo: false,
    videoName: null,
    duration: 0,
    hasPdf: false,
    pdfName: null,
    blankPages: 1,
    lastPage: 1,
    lastTime: 0,
    ink: {},        // { 페이지번호: [획...] }  획마다 영상 시각 t
    notes: [],      // 타이핑 노트 [{id, t, page, text}]
    transcript: [], // 전사 [{t, text}]  t: 영상 속 시각(초)
    covered: [],    // 전사가 끝난 구간 [[시작, 끝], ...]
  };
}

async function renderList() {
  const lectures = (await listLectures()).sort((a, b) => b.createdAt - a.createdAt);
  const input = h('input', { class: 'title-input', placeholder: '강의 제목 (예: 경제학 7강)', enterkeyhint: 'done' });
  const create = async () => {
    const lec = newLecture(input.value.trim());
    await putLecture(lec);
    location.hash = `#/l/${lec.id}`;
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });

  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const covered = (l) => (l.covered || []).reduce((s, [a, b]) => s + (b - a), 0);

  app.replaceChildren(
    h('div', { class: 'list-page' },
      h('header', { class: 'hero' },
        h('div', { class: 'hero-pets' }, art('cat'), art('dog')),
        h('div', { class: 'grow' },
          h('h1', {}, '인강노트', h('span', { class: 'version' }, `v${APP_VERSION}`)),
          h('p', {}, '까망이랑 알렉스랑 같이 인강 듣기')),
        h('button', { class: 'btn', onClick: showHelp }, '사용법')),
      h('div', { class: 'new-row' }, input, h('button', { class: 'btn primary', onClick: create }, art('paw'), '새 강의')),
      !standalone && h('p', { class: 'hint' },
        '팁: Safari 공유 버튼 → "홈 화면에 추가"로 설치하면 앱처럼 열리고, 저장한 노트가 지워질 위험도 줄어요.'),
      lectures.length === 0
        ? h('p', { class: 'empty' }, art('cat'), '아직 강의가 없어요. 위에서 새 강의를 만들고 인강 영상을 불러와 보세요.')
        : h('ul', { class: 'lecture-list' }, lectures.map((l, i) =>
          h('li', { class: 'lecture-card', onClick: () => { location.hash = `#/l/${l.id}`; } },
            h('div', { class: 'avatar' }, art(i % 2 ? 'dog' : 'cat')),
            h('div', { class: 'card-main' },
              h('div', { class: 'card-title' }, l.title),
              h('div', { class: 'card-meta' },
                fmtDate(l.createdAt),
                l.hasVideo && h('span', { class: 'badge' }, `영상 ${fmtTime(l.duration)}`),
                l.hasVideo && l.duration > 0 && h('span', { class: 'badge' }, `전사 ${Math.min(100, Math.round((covered(l) / l.duration) * 100))}%`),
                l.hasPdf && h('span', { class: 'badge' }, 'PDF'),
                l.notes.length > 0 && h('span', { class: 'badge' }, `노트 ${l.notes.length}`)),
            ),
            h('button', {
              class: 'btn ghost danger',
              onClick: async (e) => {
                e.stopPropagation();
                if (!confirm(`"${l.title}" 강의를 삭제할까요? 영상과 필기, 자막도 함께 지워져요.`)) return;
                await deleteLecture(l.id);
                renderList();
              },
            }, '삭제'),
          ))),
    ),
  );
  showHelpOnce();
}

async function route() {
  if (cleanup) { await cleanup(); cleanup = null; }
  const m = location.hash.match(/^#\/l\/(.+)$/);
  try {
    if (m) cleanup = await openLecture(app, m[1]);
    else await renderList();
  } catch (err) {
    console.error(err);
    toast('문제가 생겼어요: ' + (err?.message || err));
    if (m) location.hash = '#/';
  }
}

// 아이패드에서 오류가 나면 화면에 보여줘서 원인을 알 수 있게
window.addEventListener('error', (e) => toast('오류: ' + (e.message || e.error), 6000));
window.addEventListener('unhandledrejection', (e) => toast('오류: ' + (e.reason?.message || e.reason), 6000));

window.addEventListener('hashchange', route);
requestPersist();
route();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
