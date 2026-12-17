import { parseValue, parseMemo, JOKER } from './game.js?v=7';
import {
  hostRoom, ClientSession, normalizeCode, savedHostRoom, forgetHostRoom, useLocalNet,
} from './net.js?v=7';

const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// 같은 브라우저 탭끼리 테스트할 때는 탭마다 다른 사람이 되도록 sessionStorage를 쓴다
const store = useLocalNet() ? sessionStorage : localStorage;

function getToken() {
  let t = store.getItem('soomsu:token');
  if (!t) {
    t = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now());
    store.setItem('soomsu:token', t);
  }
  return t;
}

// ---------- 탁자 배치 (px, 탁자 평면 기준) ----------
const TILE_W = 78;
const TILE_H = 110;
const GAP = 10;
const SIDE_GAP = GAP;
const HAND = 6;

// 사다리꼴 탁자: 아래(내 쪽) 폭 W, 깊이 H, 양옆 모서리가 안쪽으로 기운 각도 SLANT.
// 옆자리 타일은 모서리를 따라 한 줄로 서므로, 모서리 각도만큼 내 쪽을 향한다.
const TABLE = { W: 1500, H: 880, SLANT: 23, INSET: 62, RIM: 14 };

function tableGeometry() {
  const { W, H, SLANT, INSET } = TABLE;
  const t = (SLANT * Math.PI) / 180;
  const s = H * Math.tan(t);        // 위쪽 모서리가 안으로 들어온 길이
  const c = Math.cos(t);
  const n = Math.sin(t);
  const sideX = W / 2 - s / 2 - INSET * c;
  // 줄마다: 탁자 중심 기준 위치, 회전 각도(줄의 +y가 주인 쪽)
  return [
    { x: 0, y: H / 2 - INSET, angle: 0 },
    { x: -sideX, y: INSET * n, angle: 90 + SLANT },
    { x: 0, y: -H / 2 + INSET, angle: 180 },
    { x: sideX, y: INSET * n, angle: 270 - SLANT },
  ];
}

function applyTableShape() {
  const { W, H, SLANT, RIM } = TABLE;
  const s = H * Math.tan((SLANT * Math.PI) / 180);
  const table = $('#table');
  table.style.setProperty('--table-w', `${W}px`);
  table.style.setProperty('--table-h', `${H}px`);
  // 네 모서리를 안쪽으로 d만큼 들인 사다리꼴
  const poly = (d) => {
    const left = (y) => s * (1 - y / H) + d / Math.cos((SLANT * Math.PI) / 180);
    const top = d;
    const bottom = H - d;
    return `polygon(${left(top)}px ${top}px, ${W - left(top)}px ${top}px, ${W - left(bottom)}px ${bottom}px, ${left(bottom)}px ${bottom}px)`;
  };
  table.style.setProperty('--table-shape', poly(0));
  table.style.setProperty('--table-shape-inner', poly(RIM));
}

const ui = {
  session: null,
  view: null,
  code: null,
  memos: {},
  memoKey: null,
  cards: new Map(),
  rows: [],
  anchors: [],
  selected: null,           // 고른 타일 key
  jokerIndex: null,         // 정리 단계에서 고른 내 조커 위치
  popup: null,
  seenLog: null,
  toastTimer: null,
  status: 'online',
};

// ---------- 글자 ----------

const COLOR_NAME = { b: '검정', w: '흰색' };
const valueText = (v) => (v === JOKER ? '조커' : String(v));

function josa(word, pair) {
  const [withB, withoutB] = pair.split('/');
  const NUM_BATCHIM = { 0: 1, 1: 1, 2: 0, 3: 1, 4: 0, 5: 0, 6: 1, 7: 1, 8: 1, 9: 0, 10: 1, 11: 1 };
  let has;
  const digits = word.match(/(\d+)$/);
  if (digits) {
    const n = Number(digits[1]);
    has = (n <= 11 ? NUM_BATCHIM[n] : NUM_BATCHIM[n % 10]) === 1;
  } else {
    const ch = word.charCodeAt(word.length - 1);
    has = ch >= 0xac00 && ch <= 0xd7a3 && (ch - 0xac00) % 28 !== 0;
  }
  return word + (has ? withB : withoutB);
}

// 숫자 뒤 '로/으로' (ㄹ 받침인 1, 7, 8, 11은 '로')
function toParticle(v) {
  if (v === JOKER) return '로';
  return [0, 3, 6, 10].includes(v) ? '으로' : '로';
}

// 문장 속 주어/소유: 나는 '내가', '내'로
const subj = (v, seat) => (seat === v.you ? '내가' : josa(v.players[seat].name, '이/가'));
const poss = (v, seat) => (seat === v.you ? '내' : `${v.players[seat].name}의`);

// ---------- 화면 크기 맞추기 ----------

const stageScale = () => Math.min(innerWidth / 1120, innerHeight / 800) * 1.02;

function fit() {
  const s = stageScale();
  $('#stage').style.transform = `scale(${s})`;
  requestAnimationFrame(placePlates);
}
addEventListener('resize', fit);

// ---------- 탁자 만들기 ----------

function makeCard(key) {
  const card = document.createElement('div');
  card.className = 'card';
  card.dataset.key = key;
  card.innerHTML = '<div class="tile"><div class="face front"></div><div class="face back"></div>'
    + '<div class="face top"></div><div class="face side l"></div><div class="face side r"></div></div>';
  return card;
}

function buildTable(v) {
  const seats = $('#seats');
  const center = $('#center');
  seats.innerHTML = '';
  center.innerHTML = '';
  ui.cards.clear();
  ui.rows = [];
  ui.anchors = [];
  const geo = tableGeometry();
  for (let rel = 0; rel < 4; rel++) {
    const seat = document.createElement('div');
    seat.className = `seat r${rel}`;
    seat.style.transform = `translate(${geo[rel].x}px, ${geo[rel].y}px) rotateZ(${geo[rel].angle}deg)`;
    const row = document.createElement('div');
    row.className = 'row';
    const anchor = document.createElement('div');
    anchor.style.cssText = 'position:absolute;left:0;top:24px;width:1px;height:1px;';
    row.append(anchor);
    seat.append(row);
    seats.append(seat);
    ui.rows[rel] = row;
    ui.anchors[rel] = anchor;
  }
  for (const p of v.players) {
    const rel = (p.seat - v.you + 4) % 4;
    // 옆자리는 앞 타일이 뒤 타일을 가리지 않게 더 넓게 벌린다
    const gap = rel % 2 ? SIDE_GAP : GAP;
    const rowW = HAND * TILE_W + (HAND - 1) * gap;
    p.cards.forEach((_, i) => {
      const key = `s${p.seat}-${i}`;
      const card = makeCard(key);
      card.classList.add('standing');
      card.style.left = `${-rowW / 2 + i * (TILE_W + gap)}px`;
      card.style.top = `${-TILE_H}px`;
      ui.rows[rel].append(card);
      ui.cards.set(key, card);
    });
  }
  v.center.forEach((_, i) => {
    const key = `c${i}`;
    const card = makeCard(key);
    card.classList.add('lying');
    card.style.left = `${i === 0 ? -TILE_W - 8 : 8}px`;
    card.style.top = `${-TILE_H / 2}px`;
    center.append(card);
    ui.cards.set(key, card);
  });
}

function numHtml(value, cls) {
  return value === JOKER ? `<span class="${cls} joker" aria-label="조커"></span>` : `<span class="${cls}">${value}</span>`;
}

function memoHtml(values) {
  if (!values?.length) return '';
  return `<span class="memo${values.length > 1 ? ' two' : ''}">${values.map((x) => (x === JOKER ? '-' : x)).join('\n')}</span>`;
}

// 이 타일을 누르면 무엇을 하나
function cardAction(v, key) {
  if (!v || ui.status !== 'online') return null;
  const playing = v.phase === 'play' || v.phase === 'rps';
  if (key.startsWith('c')) return playing ? 'memo' : null;
  const [seat, index] = key.slice(1).split('-').map(Number);
  const p = v.players[seat];
  const card = p?.cards[index];
  if (!card) return null;
  if (seat === v.you) {
    if (v.phase === 'arrange' && card.value === JOKER) return 'joker';
    if (v.phase === 'play' && v.turn === v.you && v.step === 'penalty' && !card.revealed) return 'reveal';
    return null;
  }
  if (!playing || card.revealed || p.out) return null;
  const myTurn = v.phase === 'play' && v.turn === v.you && (v.step === 'guess' || v.step === 'decide');
  // 내 차례에는 바로 맞히기, 아닐 때는 메모
  return myTurn ? 'guess' : 'memo';
}

function updateTable(v) {
  const over = v.phase === 'over';
  for (const p of v.players) {
    const mine = p.seat === v.you;
    p.cards.forEach((c, i) => {
      const key = `s${p.seat}-${i}`;
      const el = ui.cards.get(key);
      if (!el) return;
      el.classList.toggle('b', c.color === 'b');
      el.classList.toggle('w', c.color === 'w');
      el.classList.toggle('turned', c.revealed || (over && !mine));
      el.classList.toggle('dim', p.out && !over);
      const action = cardAction(v, key);
      el.classList.toggle('pickable', !!action);
      el.classList.toggle('selected', ui.selected === key || (mine && v.phase === 'arrange' && ui.jokerIndex === i));
      const front = el.querySelector('.front');
      const back = el.querySelector('.back');
      front.innerHTML = c.value !== null ? numHtml(c.value, 'num') : '';
      if (mine && c.revealed) back.innerHTML = `${numHtml(c.value, 'ghost-num')}<span class="shown-tag">공개됨</span>`;
      else if (!mine && !c.revealed) back.innerHTML = memoHtml(ui.memos[key]);
      else back.innerHTML = '';
      const label = mine ? `내 ${COLOR_NAME[c.color]} 타일 ${valueText(c.value)}`
        : `${p.name}의 ${COLOR_NAME[c.color]} 타일${c.value !== null ? ` ${valueText(c.value)}` : ''}`;
      el.setAttribute('aria-label', label);
      if (action) { el.tabIndex = 0; el.setAttribute('role', 'button'); } else { el.removeAttribute('tabindex'); el.removeAttribute('role'); }
    });
  }
  v.center.forEach((c, i) => {
    const key = `c${i}`;
    const el = ui.cards.get(key);
    if (!el) return;
    el.classList.toggle('b', c.color === 'b');
    el.classList.toggle('w', c.color === 'w');
    el.classList.toggle('turned', over);
    const action = cardAction(v, key);
    el.classList.toggle('pickable', !!action);
    el.classList.toggle('selected', ui.selected === key);
    el.querySelector('.front').innerHTML = c.value !== null ? numHtml(c.value, 'num') : '';
    el.querySelector('.back').innerHTML = memoHtml(ui.memos[key]);
    el.setAttribute('aria-label', `가운데 ${COLOR_NAME[c.color]} 타일`);
    if (action) { el.tabIndex = 0; el.setAttribute('role', 'button'); } else { el.removeAttribute('tabindex'); el.removeAttribute('role'); }
  });
}

// ---------- 메모 ----------

function loadMemos(v) {
  ui.memoKey = `soomsu:memo:${ui.code}:${v.gameId}`;
  try { ui.memos = JSON.parse(store.getItem(ui.memoKey)) || {}; } catch { ui.memos = {}; }
}

function saveMemo(key, values) {
  if (values.length) ui.memos[key] = values; else delete ui.memos[key];
  try { store.setItem(ui.memoKey, JSON.stringify(ui.memos)); } catch { /* 무시 */ }
}

// ---------- 이름표 ----------

function renderPlates(v) {
  const box = $('#plates');
  box.innerHTML = '';
  if (!v) return;
  for (let rel = 0; rel < 4; rel++) {
    const seat = (v.you + rel) % 4;
    const p = v.players[seat];
    const plate = document.createElement('div');
    plate.className = 'plate';
    plate.dataset.rel = rel;
    if (!p) {
      plate.innerHTML = '<span class="sub">빈자리</span>';
    } else {
      const turn = v.phase === 'play' && v.turn === seat;
      plate.classList.toggle('turn', turn);
      plate.classList.toggle('out', p.out);
      let sub = '';
      if (v.phase === 'over' && p.place) sub = `${p.place}등`;
      else if (p.out) sub = '탈락';
      else if (v.phase === 'arrange') sub = p.ready ? '준비 완료' : '정리 중';
      else if (turn) sub = '차례';
      plate.innerHTML = `<span class="dot${p.connected ? '' : ' off'}" title="${p.connected ? '접속 중' : '연결 끊김'}"></span>`
        + `<span>${esc(p.name)}${seat === v.you ? ' (나)' : ''}</span>`
        + (seat === 0 ? '<span class="host">방장</span>' : '')
        + (p.bot ? '<span class="host">봇</span>' : '')
        + (sub ? `<span class="sub">${sub}</span>` : '')
        + (p.connected ? '' : '<span class="sub">연결 끊김</span>');
    }
    box.append(plate);
  }
  placePlates();
}

function rowBox(rel, only) {
  let cards = ui.rows[rel]?.querySelectorAll('.card');
  if (cards && only) cards = [...cards].filter((_, i) => only.includes(i));
  if (!cards?.length) return null;
  let l = Infinity; let t = Infinity; let r = -Infinity; let b = -Infinity;
  cards.forEach((c) => {
    const x = c.getBoundingClientRect();
    l = Math.min(l, x.left); t = Math.min(t, x.top); r = Math.max(r, x.right); b = Math.max(b, x.bottom);
  });
  return { l, t, r, b };
}

function placePlates() {
  document.querySelectorAll('.plate').forEach((plate) => {
    const rel = Number(plate.dataset.rel);
    const a = ui.anchors[rel];
    if (!a) return;
    const box = rowBox(rel, rel % 2 ? [2, 3] : null);
    const pw = plate.offsetWidth / 2;
    const ph = plate.offsetHeight / 2;
    let x;
    let y;
    if (box) {
      y = (box.t + box.b) / 2;
      if (rel === 3) x = box.r + pw + 14;
      else x = box.l - pw - 14;
    } else {
      const r = a.getBoundingClientRect();
      x = r.left;
      y = rel === 0 ? r.top - 40 * stageScale() : r.top - 60 * stageScale();
    }
    plate.style.left = `${Math.min(innerWidth - pw - 6, Math.max(pw + 6, x))}px`;
    plate.style.top = `${Math.min(innerHeight - ph - 6, Math.max(ph + 60, y))}px`;
  });
}


// ---------- 상단 상태 ----------

function statusText(v) {
  const me = v.players[v.you];
  switch (v.phase) {
    case 'lobby': return '사람들이 모이길 기다리는 중이에요';
    case 'arrange': return me.ready ? '다른 사람이 준비하길 기다리는 중이에요' : '내 타일을 확인하고 준비를 눌러요';
    case 'rps': return '가위바위보로 첫 차례를 정해요';
    case 'play':
      if (v.turn === v.you) {
        if (v.step === 'guess') return '상대 타일을 골라 숫자를 맞혀 보세요';
        if (v.step === 'decide') return '맞혔어요! 계속 맞힐지 정해요';
        return '틀렸어요. 공개할 내 타일을 골라요';
      }
      if (v.step === 'penalty') return `${subj(v, v.turn)} 공개할 타일을 고르는 중이에요`;
      return `${poss(v, v.turn)} 차례예요`;
    case 'over': return `${subj(v, v.winner)} 이겼어요`;
    default: return '';
  }
}

function renderStatus(v) {
  const el = $('#status');
  el.textContent = statusText(v);
  el.classList.toggle('mine', v.phase === 'play' && v.turn === v.you);
  $('#room-code').textContent = ui.code ? `방 ${ui.code}` : '';
}

// ---------- 아래쪽 버튼 줄 ----------

function renderActionbar(v) {
  const bar = $('#actionbar');
  bar.innerHTML = '';
  const me = v.players[v.you];
  if (v.phase === 'arrange') {
    const hasJoker = me.cards.some((c) => c.value === JOKER);
    if (me.ready) {
      const n = v.players.filter((p) => p.ready).length;
      bar.innerHTML = `<p>준비 완료 (${n}/4). 조커를 옮기면 다시 준비해야 해요.</p>`;
      if (hasJoker) bar.innerHTML += '<button data-act="unready">조커 옮기기</button>';
      bindBar();
      return;
    }
    if (hasJoker) {
      bar.innerHTML = '<p>조커를 원하는 곳으로 옮겨요 <span class="keys">← → 키</span></p>'
        + '<button data-act="left" aria-label="조커를 왼쪽으로">◀</button>'
        + '<button data-act="right" aria-label="조커를 오른쪽으로">▶</button>'
        + '<button data-act="ready" class="primary">준비 완료</button>';
    } else {
      bar.innerHTML = '<p>내 타일을 확인했으면</p><button data-act="ready" class="primary">준비 완료</button>';
    }
  } else if (v.phase === 'play' && v.turn === v.you && !me.out) {
    if (v.step === 'decide') {
      bar.innerHTML = '<p>계속 맞힐까요? 다른 사람 타일을 골라도 돼요.</p>'
        + '<button data-act="continue" class="primary">계속 맞히기</button>'
        + '<button data-act="end">차례 마치기</button>';
    } else if (v.step === 'guess') {
      bar.innerHTML = '<p>상대 타일을 눌러 숫자를 맞혀요</p>';
    } else {
      bar.innerHTML = '<p>공개할 내 타일을 눌러요</p>';
    }
  } else if (v.phase === 'play' && me.out) {
    bar.innerHTML = '<p>탈락했어요. 끝까지 지켜보며 메모할 수 있어요.</p>';
  }
  bindBar();
}

function bindBar() {
  $('#actionbar').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => barAction(b.dataset.act)));
}

function moveJoker(dir) {
  const v = ui.view;
  if (!v || v.phase !== 'arrange' || ui.jokerIndex === null) return;
  const j = ui.jokerIndex + dir;
  if (j < 0 || j >= HAND) return;
  ui.session.send({ type: 'moveJoker', index: ui.jokerIndex, dir });
  ui.jokerIndex = j;
}

function barAction(act) {
  const s = ui.session;
  if (act === 'left') moveJoker(-1);
  else if (act === 'right') moveJoker(1);
  else if (act === 'ready') { ui.jokerIndex = null; s.send({ type: 'ready' }); }
  else if (act === 'unready') s.send({ type: 'unready' });
  else if (act === 'continue') s.send({ type: 'continue' });
  else if (act === 'end') s.send({ type: 'endTurn' });
}

// ---------- 가운데 패널: 대기실 / 가위바위보 / 결과 ----------

const HANDS = { s: ['✌️', '가위'], r: ['✊', '바위'], p: ['✋', '보'] };

function renderPanel(v) {
  let panel = $('#phase-panel');
  if (!panel) {
    panel = document.createElement('section');
    panel.id = 'phase-panel';
    panel.className = 'panel center-panel';
    $('#hud').append(panel);
  }
  const html = panelHtml(v);
  panel.hidden = !html;
  if (panel.dataset.html === html) return; // 같은 내용이면 포커스 유지
  panel.dataset.html = html;
  panel.innerHTML = html;
  panel.querySelectorAll('[data-rps]').forEach((b) => b.addEventListener('click', () => ui.session.send({ type: 'rps', choice: b.dataset.rps })));
  panel.querySelector('[data-act="start"]')?.addEventListener('click', () => ui.session.send({ type: 'start' }));
  panel.querySelector('[data-act="restart"]')?.addEventListener('click', () => ui.session.send({ type: 'restart' }));
  panel.querySelector('[data-act="copy"]')?.addEventListener('click', copyLink);
  panel.querySelector('[data-act="addBot"]')?.addEventListener('click', () => ui.session.send({ type: 'addBot' }));
  panel.querySelector('[data-act="removeBot"]')?.addEventListener('click', () => ui.session.send({ type: 'removeBot' }));
  panel.querySelector('[data-act="hide"]')?.addEventListener('click', () => { panel.hidden = true; });
}

function panelHtml(v) {
  if (v.phase === 'lobby') {
    const seats = [0, 1, 2, 3].map((i) => {
      const p = v.players[i];
      if (!p) return '<li class="empty">빈자리</li>';
      return `<li><span>${esc(p.name)}${i === v.you ? ' (나)' : ''}</span><span class="tag">${i === 0 ? '방장' : p.bot ? '무작위 봇' : ''}</span></li>`;
    }).join('');
    const n = v.players.length;
    const host = v.you === 0;
    return `<h2>방 코드</h2><div class="big-code">${esc(ui.code)}</div>`
      + `<p>다른 사람은 첫 화면에서 이 코드를 입력하면 들어와요.</p>`
      + `<ul class="seat-list">${seats}</ul>`
      + (host ? `<div class="btn-row bot-row"><button data-act="addBot" ${n === 4 ? 'disabled' : ''}>빈자리에 봇 넣기</button>`
        + `<button data-act="removeBot" ${v.players.some((p) => p.bot) ? '' : 'disabled'}>봇 빼기</button></div>` : '')
      + `<div class="btn-row"><button data-act="copy">초대 링크 복사</button>`
      + (host ? `<button data-act="start" class="primary" ${n === 4 ? '' : 'disabled'}>게임 시작</button></div>`
        + (n === 4 ? '' : `<p style="margin:12px 0 0">4명이 모이면 시작할 수 있어요 (${n}/4)</p>`)
        : `</div><p style="margin:12px 0 0">방장이 시작하길 기다리는 중이에요 (${n}/4)</p>`);
  }
  if (v.phase === 'rps' && v.rps) {
    const r = v.rps;
    const inGame = r.active.includes(v.you);
    let last = '';
    if (r.last) {
      const picks = Object.entries(r.last.choices).map(([s, c]) => `${esc(v.players[s].name)} ${HANDS[c][0]}`).join(', ');
      last = `<p class="rps-last">지난 판: ${picks}. ${r.last.result === 'draw' ? '비겼어요.' : '이긴 사람끼리 다시 해요.'}</p>`;
    }
    const people = r.active.map((s) => `<span class="${r.chosen.includes(s) ? 'done' : ''}">${esc(v.players[s].name)} ${r.chosen.includes(s) ? '냈어요' : '고르는 중'}</span>`).join('');
    const buttons = inGame
      ? `<div class="rps-choices">${['s', 'r', 'p'].map((c) => `<button data-rps="${c}" class="${r.mine === c ? 'picked' : ''}" ${r.mine ? 'disabled' : ''}><span class="hand" aria-hidden="true">${HANDS[c][0]}</span>${HANDS[c][1]}</button>`).join('')}</div>`
      : '<p>이번 판에는 쉬어요. 결과를 기다려요.</p>';
    return `<h2>가위바위보 ${r.round}판</h2><p>이긴 사람이 먼저 시작해요.</p>${last}${buttons}<div class="rps-people">${people}</div>`;
  }
  if (v.phase === 'over') {
    const ranking = [...v.players].sort((a, b) => a.place - b.place)
      .map((p) => `<li><span class="place">${p.place}등</span><span>${esc(p.name)}${p.seat === v.you ? ' (나)' : ''}</span></li>`).join('');
    return `<h2>${esc(subj(v, v.winner))} 이겼어요</h2><p>모든 타일이 공개됐어요.</p><ol class="ranking">${ranking}</ol>`
      + `<div class="btn-row">${v.you === 0 ? '<button data-act="restart" class="primary">한 판 더</button>' : ''}<button data-act="hide">탁자 보기</button></div>`
      + (v.you === 0 ? '' : '<p style="margin:12px 0 0">방장이 한 판 더를 누르면 새 게임이 시작돼요.</p>');
  }
  return '';
}

async function copyLink() {
  const url = `${location.origin}${location.pathname}${location.search}#${ui.code}`;
  try {
    await navigator.clipboard.writeText(url);
    showToast('초대 링크를 복사했어요');
  } catch {
    showToast(url);
  }
}

// ---------- 기록, 알림 ----------

function logText(v, e) {
  const S = (s) => esc(subj(v, s));
  const P = (s) => esc(poss(v, s));
  switch (e.type) {
    case 'first': return `가위바위보로 ${S(e.seat)} 먼저 시작해요.`;
    case 'guess': return `${S(e.seat)} ${P(e.target)} ${COLOR_NAME[e.color]} 타일을 ${josa(valueText(e.value), '이라고/라고')} 했어요. <span class="${e.correct ? 'ok' : 'no'}">${e.correct ? '맞았어요' : '틀렸어요'}</span>`;
    case 'penalty': return `${S(e.seat)} ${e.auto ? '자리를 비워서 ' : ''}${COLOR_NAME[e.color]} ${josa(valueText(e.value), '을/를')} 공개했어요.`;
    case 'stop': return `${S(e.seat)} 차례를 마쳤어요.`;
    case 'skip': return `${S(e.seat)} 자리를 비워서 차례를 넘겼어요.`;
    case 'out': return `${S(e.seat)} 탈락했어요.`;
    case 'win': return `${S(e.seat)} 이겼어요!`;
    default: return '';
  }
}

function renderLog(v) {
  const ol = $('#log ol');
  ol.innerHTML = [...v.log].reverse().map((e) => `<li>${logText(v, e)}</li>`).join('') || '<li>아직 기록이 없어요.</li>';
}

function showToast(html, tone = '') {
  const t = $('#toast');
  t.innerHTML = html;
  t.className = `show ${tone}`;
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => { t.className = tone; }, 2600);
}

function flash(key, miss) {
  const el = ui.cards.get(key);
  if (!el) return;
  el.classList.add('flash');
  el.classList.toggle('miss', !!miss);
  setTimeout(() => el.classList.remove('flash', 'miss'), 2400);
}

function announce(prev, v) {
  const lastId = v.log.length ? v.log[v.log.length - 1].id : 0;
  if (ui.seenLog === null || !prev || prev.gameId !== v.gameId) { ui.seenLog = lastId; return; }
  const fresh = v.log.filter((e) => e.id > ui.seenLog);
  ui.seenLog = lastId;
  if (!fresh.length) return;
  for (const e of fresh) {
    if (e.type === 'guess') flash(`s${e.target}-${e.index}`, !e.correct);
    if (e.type === 'penalty') flash(`s${e.seat}-${e.index}`, true);
  }
  if (v.phase === 'over') return; // 결과 패널이 대신 보여준다
  // 가장 중요한 하나만 크게 보여준다
  const pick = [...fresh].reverse().find((e) => e.type === 'win') || [...fresh].reverse().find((e) => e.type === 'out')
    || fresh[fresh.length - 1];
  if (pick.type === 'guess') {
    showToast(`${esc(subj(v, pick.seat))} ${esc(poss(v, pick.target))} ${COLOR_NAME[pick.color]} 타일을 <b>${pick.value === JOKER ? '-' : pick.value}</b>${toParticle(pick.value)} ${pick.correct ? '맞혔어요' : '골랐지만 틀렸어요'}`, pick.correct ? 'ok' : 'no');
  } else if (pick.type === 'first') {
    showToast(`${esc(subj(v, pick.seat))} 먼저 시작해요`);
  } else if (pick.type !== 'stop' && pick.type !== 'win') {
    showToast(logText(v, pick), pick.type === 'out' ? 'no' : '');
  }
}

// ---------- 입력 창 ----------

function cardTitle(v, key) {
  if (key.startsWith('c')) {
    const i = Number(key.slice(1));
    return `가운데 ${COLOR_NAME[v.center[i].color]} 타일`;
  }
  const [seat, index] = key.slice(1).split('-').map(Number);
  const card = v.players[seat].cards[index];
  return seat === v.you ? `내 ${COLOR_NAME[card.color]} ${valueText(card.value)}` : `${v.players[seat].name}의 ${COLOR_NAME[card.color]} 타일`;
}

function openPopup(mode, key) {
  const v = ui.view;
  ui.popup = { mode, key };
  ui.selected = key;
  updateTable(v);
  $('#popup-title').textContent = cardTitle(v, key);
  const body = $('#popup-body');
  if (mode === 'reveal') {
    body.innerHTML = '<p class="hint">이 타일을 모두에게 공개할까요?</p><div class="choices">'
      + '<button class="primary" data-go="reveal">공개하기</button><button data-go="close">다른 타일 고르기</button></div>';
  } else {
    const guess = mode === 'guess';
    const canGuess = cardAction(v, key) === 'guess';
    let switchBtn = '';
    if (guess) switchBtn = '<button data-go="to-memo">메모하기</button>';
    else if (canGuess) switchBtn = '<button data-go="to-guess">맞히기로</button>';
    const current = guess ? '' : (ui.memos[key] || []).map((x) => (x === JOKER ? '-' : x)).join(' ');
    body.innerHTML = `<p class="hint">${guess ? '0~11 또는 -(조커)를 입력하고 Enter를 눌러요.' : '후보를 2개까지 띄어서 적어요. 예: 3 5, 7 -<br>비우고 Enter를 누르면 메모가 지워져요.'}</p>`
      + `<input class="entry${guess ? '' : ' memo-entry'}" inputmode="text" autocomplete="off" spellcheck="false" aria-label="${guess ? '맞힐 숫자' : '메모'}" value="${esc(current)}">`
      + '<p class="error" role="alert"></p>'
      + `<div class="foot"><span>Enter 확정 · Esc 취소</span><span class="foot-buttons">${switchBtn}`
      + `<button class="${guess ? 'primary' : ''}" data-go="submit">${guess ? '맞히기' : '메모 저장'}</button></span></div>`;
    const input = body.querySelector('input');
    // 0~11, - 가 될 수 없는 글자는 아예 입력되지 않게 한다
    let lastGood = input.value;
    input.addEventListener('input', () => {
      let s = input.value.replace(/\s+/g, ' ').replace(/^ /, '');
      const tokens = s.split(' ');
      const ok = s === '' || tokens.length <= (guess ? 1 : 2)
        && tokens.every((t, i) => t === '' ? i === tokens.length - 1 && i > 0 : /^(?:-|[0-9]|1[01])$/.test(t));
      if (!ok) {
        input.value = lastGood;
        body.querySelector('.error').textContent = guess ? '0~11 또는 - 만 입력할 수 있어요.' : '0~11 또는 - 를 2개까지 적을 수 있어요.';
        return;
      }
      if (s !== input.value) input.value = s;
      lastGood = s;
      body.querySelector('.error').textContent = '';
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submitEntry(input.value); }
    });
  }
  body.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => {
    const go = b.dataset.go;
    if (go === 'close') closePopup();
    else if (go === 'reveal') { const [, i] = key.slice(1).split('-').map(Number); ui.session.send({ type: 'reveal', index: i }); closePopup(); }
    else if (go === 'submit') submitEntry(body.querySelector('input').value);
    else if (go === 'to-memo') openPopup('memo', key);
    else if (go === 'to-guess') openPopup('guess', key);
  }));
  $('#popup-layer').hidden = false;
  clearTimeout(ui.toastTimer);
  $('#toast').className = '';
  (body.querySelector('input') || body.querySelector('button')).focus();
}

function submitEntry(text) {
  const { mode, key } = ui.popup;
  const err = $('#popup-body .error');
  if (mode === 'guess') {
    const value = parseValue(text);
    if (value === null) { err.textContent = '0~11 또는 - 만 입력할 수 있어요.'; return; }
    const [seat, index] = key.slice(1).split('-').map(Number);
    if (ui.view.step === 'decide') ui.session.send({ type: 'continue' });
    ui.session.send({ type: 'guess', target: seat, index, value });
    closePopup();
    return;
  }
  const values = parseMemo(text);
  if (values === null) { err.textContent = '0~11 또는 - 를 2개까지 띄어서 적어요.'; return; }
  saveMemo(key, values);
  closePopup();
}

function closePopup() {
  const key = ui.popup?.key;
  ui.popup = null;
  ui.selected = null;
  $('#popup-layer').hidden = true;
  if (ui.view) updateTable(ui.view);
  if (key) ui.cards.get(key)?.focus?.();
}

// 상태가 바뀌어서 더는 할 수 없는 입력이면 닫는다
function checkPopup(v) {
  if (!ui.popup || ui.popup.mode === 'memo') return;
  const action = cardAction(v, ui.popup.key);
  const ok = ui.popup.mode === 'memo' || action === ui.popup.mode;
  if (!ok) closePopup();
}

$('#popup-layer').addEventListener('mousedown', (e) => { if (e.target.id === 'popup-layer') closePopup(); });

function onCardPick(el) {
  const v = ui.view;
  const key = el.dataset.key;
  const action = cardAction(v, key);
  if (!action) return;
  if (action === 'joker') { ui.jokerIndex = Number(key.split('-')[1]); updateTable(v); renderActionbar(v); return; }
  openPopup(action, key);
}

$('#viewport').addEventListener('click', (e) => {
  const el = e.target.closest('.card');
  if (el) onCardPick(el);
});

addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && ui.popup) { closePopup(); return; }
  if (ui.popup || e.target.matches?.('input')) return;
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('card')) { e.preventDefault(); onCardPick(e.target); return; }
  if (ui.view?.phase === 'arrange') {
    if (e.key === 'ArrowLeft') moveJoker(-1);
    if (e.key === 'ArrowRight') moveJoker(1);
  }
});

// ---------- 전체 그리기 ----------

function render(v) {
  const prev = ui.view;
  ui.view = v;
  const rebuild = !prev || prev.gameId !== v.gameId || prev.you !== v.you || prev.players.length !== v.players.length
    || prev.players.some((p, i) => p.cards.length !== v.players[i].cards.length);
  if (rebuild) { loadMemos(v); buildTable(v); }
  const me = v.players[v.you];
  if (v.phase === 'arrange' && me && !me.ready) {
    if (ui.jokerIndex === null || me.cards[ui.jokerIndex]?.value !== JOKER) ui.jokerIndex = me.cards.findIndex((c) => c.value === JOKER);
    if (ui.jokerIndex < 0) ui.jokerIndex = null;
  } else if (v.phase !== 'arrange' || me?.ready) ui.jokerIndex = null;
  updateTable(v);
  renderStatus(v);
  markMyTurn(prev, v);
  renderPlates(v);
  renderPanel(v);
  renderActionbar(v);
  renderLog(v);
  announce(prev, v);
  checkPopup(v);
}

// 내 차례면 화면 테두리와 탭 제목으로 알려 준다
const isMyTurn = (v) => !!v && v.phase === 'play' && v.turn === v.you && !v.players[v.you]?.out;

function markMyTurn(prev, v) {
  const mine = isMyTurn(v);
  document.body.classList.toggle('my-turn', mine);
  document.title = mine ? '● 내 차례: 숨은 수' : '숨은 수';
  if (mine && !isMyTurn(prev)) {
    document.body.classList.remove('turn-start');
    void document.body.offsetWidth; // 애니메이션 다시 시작
    document.body.classList.add('turn-start');
  }
}

// 첫 화면 뒤에 보여줄 탁자
function demoView() {
  const colors = ['b', 'w', 'b', 'w', 'w', 'b'];
  const mine = [[1, 'b'], [3, 'w'], [6, 'b'], [6, 'w'], [9, 'w'], [JOKER, 'b']];
  const players = [0, 1, 2, 3].map((seat) => ({
    seat, name: '', connected: true, out: false, ready: false,
    cards: seat === 0
      ? mine.map(([value, color]) => ({ color, value, revealed: false }))
      : colors.map((color, i) => ({ color, value: (seat === 2 && i === 2) ? 4 : null, revealed: seat === 2 && i === 2 })),
  }));
  return { you: 0, phase: 'demo', gameId: -1, players, center: [{ color: 'w', value: null }, { color: 'b', value: null }], log: [] };
}

// ---------- 연결 ----------

function setBanner(html) {
  const b = $('#banner');
  b.hidden = !html;
  b.innerHTML = html || '';
  b.querySelector('[data-act="home"]')?.addEventListener('click', goHome);
}

function onStatus(s) {
  ui.status = s;
  if (s === 'online') setBanner('');
  else if (s === 'connecting') setBanner(ui.view ? '' : `방 ${esc(ui.code)}에 들어가는 중이에요…`);
  else if (s === 'reconnecting') setBanner('방장과 연결이 끊겼어요. 다시 연결하는 중이에요…');
  else if (s === 'missing') setBanner(`방 ${esc(ui.code)}을 찾지 못했어요. 코드가 맞는지, 방장이 방을 열어 두었는지 확인해 주세요. <button data-act="home">처음으로</button>`);
  else if (s === 'signal-trouble') setBanner('연결 서버와 통신이 불안정해요. 잠시 기다려 주세요.');
  if (ui.view) updateTable(ui.view);
}

function attach(session) {
  ui.session = session;
  ui.code = session.code;
  ui.view = null;
  ui.seenLog = null;
  history.replaceState(null, '', `#${session.code}`);
  $('#lobby').hidden = true;
  $('#hud').hidden = false;
  session.onView = render;
  session.onStatus = onStatus;
  session.onError = (msg) => showToast(esc(msg), 'no');
  session.onReject = (msg) => goHome(msg);
}

function lobbyError(msg) { $('#lobby-error').textContent = msg || ''; }

function readName() {
  const name = $('#name').value.trim();
  if (!name) { lobbyError('이름을 입력해 주세요.'); $('#name').focus(); return null; }
  store.setItem('soomsu:name', name);
  return name;
}

function setBusy(busy) {
  document.querySelectorAll('#lobby button, #lobby input').forEach((el) => { el.disabled = busy; });
}

async function startHost(resume) {
  const name = resume ? resume.room.players[0].name : readName();
  if (!name) return;
  lobbyError('');
  setBusy(true);
  $('#create').textContent = '방을 여는 중…';
  try {
    const session = await hostRoom({ token: getToken(), name, resume });
    attach(session);
    session.publish();
  } catch (e) {
    console.error(e);
    if (resume) forgetHostRoom();
    showLobby();
    lobbyError('방을 열지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요. 계속 안 되면 이 네트워크가 연결 서버(0.peerjs.com)를 막고 있을 수 있어요.');
  } finally {
    setBusy(false);
    $('#create').textContent = '방 만들기';
  }
}

function startClient(code) {
  const name = readName();
  if (!name) return;
  if (code.length !== 4) { lobbyError('방 코드 4자리를 입력해 주세요.'); return; }
  const session = new ClientSession({ code, token: getToken(), name });
  attach(session);
  ui.status = 'connecting';
  session.start();
}

function goHome(msg) {
  ui.session?.close();
  if (ui.session?.isHost) forgetHostRoom();
  ui.session = null;
  ui.view = null;
  ui.code = null;
  closePopup();
  setBanner('');
  history.replaceState(null, '', location.pathname + location.search);
  showLobby();
  if (typeof msg === 'string') lobbyError(msg);
}

function showLobby() {
  document.body.classList.remove('my-turn', 'turn-start');
  document.title = '숨은 수';
  $('#hud').hidden = true;
  $('#lobby').hidden = false;
  const saved = savedHostRoom();
  const mine = saved && saved.room.players[0]?.token === getToken() ? saved : null;
  const btn = $('#resume');
  btn.hidden = !mine;
  if (mine) btn.textContent = `열려 있던 방 ${mine.code} 다시 열기`;
  const demo = demoView();
  buildTable(demo);
  updateTable(demo);
}

$('#create').addEventListener('click', () => startHost(null));
$('#join').addEventListener('click', () => startClient(normalizeCode($('#code').value)));
$('#code').addEventListener('input', (e) => { e.target.value = normalizeCode(e.target.value); });
$('#code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#join').click(); });
$('#resume').addEventListener('click', () => startHost(savedHostRoom()));
$('#leave').addEventListener('click', () => {
  const host = ui.session?.isHost;
  const msg = host ? '방을 닫고 나갈까요? 방장이 나가면 게임이 끝나요.' : '게임에서 나갈까요? 1분 안에 돌아오면 이어서 할 수 있어요.';
  if (confirm(msg)) goHome();
});
$('#log-toggle').addEventListener('click', (e) => {
  const log = $('#log');
  log.hidden = !log.hidden;
  e.target.setAttribute('aria-expanded', String(!log.hidden));
});

// ---------- 시작 ----------

function boot() {
  applyTableShape();
  fit();
  $('#name').value = store.getItem('soomsu:name') || '';
  const hashCode = normalizeCode(location.hash.slice(1));
  if (hashCode) $('#code').value = hashCode;
  const saved = savedHostRoom();
  if (saved && saved.code === hashCode && saved.room.players[0]?.token === getToken()) {
    showLobby();
    startHost(saved);
    return;
  }
  showLobby();
  if (hashCode && $('#name').value.trim()) startClient(hashCode);
}

boot();
if (document.fonts?.ready) document.fonts.ready.then(() => placePlates());
