// 숨은 수: 게임 규칙 (방장 브라우저에서만 실행됨)
// 상태는 방장이 갖고, 각 참가자에게는 view()로 자기에게 보여도 되는 정보만 보낸다.

export const SEATS = 4;
export const JOKER = 'J';
export const AWAY_LIMIT_MS = 60_000;
const HAND_PER_COLOR = 3;

export class GameError extends Error {}
const fail = (msg) => { throw new GameError(msg); };

export function newRoom() {
  return {
    phase: 'lobby',     // lobby → arrange → rps → play → over
    players: [],
    center: [],
    gameId: 0,
    turn: null,
    step: null,         // guess | decide | penalty
    rps: null,
    log: [],
    seq: 0,
    winner: null,
  };
}

// ---------- 입력값 ----------

// "-" → 조커, "0"~"11" → 숫자. 그 밖은 null.
export function parseValue(text) {
  const s = String(text).trim();
  if (s === '-') return JOKER;
  if (/^(?:[0-9]|1[01])$/.test(s)) return Number(s);
  return null;
}

// 메모: 후보 최대 2개. 빈 문자열이면 메모 삭제([]).
export function parseMemo(text) {
  const parts = String(text).trim().split(/[\s,]+/).filter(Boolean);
  if (parts.length > 2) return null;
  const values = parts.map(parseValue);
  if (values.some((v) => v === null)) return null;
  return values;
}

export const valueLabel = (v) => (v === JOKER ? '-' : String(v));

// ---------- 카드 ----------

function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function colorDeck(color) {
  const cards = [];
  for (let v = 0; v <= 11; v++) cards.push({ color, value: v, revealed: false });
  cards.push({ color, value: JOKER, revealed: false });
  return cards;
}

// 작은 수가 왼쪽, 같은 수는 검정이 먼저. 조커는 처음엔 맨 오른쪽(나중에 본인이 옮김).
export function sortHand(cards) {
  const key = (c) => c.value * 2 + (c.color === 'b' ? 0 : 1);
  const plain = cards.filter((c) => c.value !== JOKER).sort((a, b) => key(a) - key(b));
  const jokers = cards.filter((c) => c.value === JOKER);
  return [...plain, ...jokers];
}

function deal(room, rng) {
  const blacks = shuffle(colorDeck('b'), rng);
  const whites = shuffle(colorDeck('w'), rng);
  for (const p of room.players) {
    const hand = [...blacks.splice(0, HAND_PER_COLOR), ...whites.splice(0, HAND_PER_COLOR)];
    p.cards = sortHand(hand);
    p.ready = false;
    p.out = false;
    p.place = null;
  }
  room.center = shuffle([...blacks, ...whites], rng); // 흰 1 + 검 1
  room.gameId += 1;
  room.phase = 'arrange';
  room.turn = null;
  room.step = null;
  room.rps = null;
  room.winner = null;
  room.log = [];
}

// ---------- 로그 ----------

function pushLog(room, entry) {
  room.seq += 1;
  room.log.push({ id: room.seq, ...entry });
  if (room.log.length > 80) room.log.shift();
}

// ---------- 참가 / 나가기 ----------

export function join(room, { token, name }) {
  const clean = String(name || '').trim().slice(0, 8) || '손님';
  const existing = room.players.find((p) => p.token === token);
  if (existing) {
    existing.connected = true;
    existing.awaySince = null;
    if (room.phase === 'lobby') existing.name = clean;
    return existing.seat;
  }
  if (room.phase !== 'lobby') fail('이미 게임이 시작된 방이에요.');
  if (room.players.length >= SEATS) fail('방이 꽉 찼어요.');
  const seat = room.players.length;
  room.players.push({
    seat, token, name: clean, connected: true, awaySince: null,
    cards: [], ready: false, out: false, place: null,
  });
  return seat;
}

export function disconnect(room, token, now = Date.now()) {
  const p = room.players.find((x) => x.token === token);
  if (!p || !p.connected) return;
  if (room.phase === 'lobby' && p.seat !== 0) {
    room.players = room.players.filter((x) => x !== p);
    room.players.forEach((x, i) => { x.seat = i; });
    return;
  }
  p.connected = false;
  p.awaySince = now;
}

// ---------- 봇 (혼자 테스트용, 무작위로 행동) ----------

export function addBot(room) {
  if (room.phase !== 'lobby') fail('대기실에서만 봇을 넣을 수 있어요.');
  if (room.players.length >= SEATS) fail('빈자리가 없어요.');
  const used = new Set(room.players.filter((p) => p.bot).map((p) => p.name));
  let n = 1;
  while (used.has(`봇${n}`)) n += 1;
  const seat = join(room, { token: `bot-${n}-${Date.now()}`, name: `봇${n}` });
  room.players[seat].bot = true;
  return seat;
}

export function removeBot(room) {
  if (room.phase !== 'lobby') fail('대기실에서만 봇을 뺄 수 있어요.');
  const bot = [...room.players].reverse().find((p) => p.bot);
  if (!bot) return;
  room.players = room.players.filter((p) => p !== bot);
  room.players.forEach((x, i) => { x.seat = i; });
}

// 지금 움직여야 하는 봇의 자리. 없으면 null.
export function botToMove(room) {
  const bots = room.players.filter((p) => p.bot);
  if (room.phase === 'arrange') return bots.find((p) => !p.ready)?.seat ?? null;
  if (room.phase === 'rps') return bots.find((p) => room.rps.active.includes(p.seat) && !room.rps.choices[p.seat])?.seat ?? null;
  if (room.phase === 'play' && room.players[room.turn]?.bot) return room.turn;
  return null;
}

const pickOne = (arr, rng) => arr[Math.floor(rng() * arr.length)];

// 봇의 다음 행동. 숫자는 무작위로 고르되, 이미 공개된 숫자처럼 불가능한 값만 뺀다.
export function botAction(room, seat, rng = Math.random) {
  const me = room.players[seat];
  if (room.phase === 'arrange') return { type: 'ready' };
  if (room.phase === 'rps') return { type: 'rps', choice: pickOne(['r', 'p', 's'], rng) };
  if (room.phase !== 'play' || room.turn !== seat) return null;
  if (room.step === 'penalty') {
    const mine = me.cards.map((c, i) => (c.revealed ? -1 : i)).filter((i) => i >= 0);
    return { type: 'reveal', index: pickOne(mine, rng) };
  }
  if (room.step === 'decide') return { type: rng() < 0.35 ? 'continue' : 'endTurn' };
  const targets = [];
  for (const p of room.players) {
    if (p.seat === seat || p.out) continue;
    p.cards.forEach((c, i) => { if (!c.revealed) targets.push({ p, i, c }); });
  }
  const t = pickOne(targets, rng);
  const known = new Set();
  for (const p of room.players) {
    p.cards.forEach((c) => {
      if (c.color === t.c.color && (c.revealed || p.seat === seat)) known.add(c.value);
    });
  }
  const options = [...Array(12).keys(), JOKER].filter((v) => !known.has(v));
  return { type: 'guess', target: t.p.seat, index: t.i, value: pickOne(options, rng) };
}

export const seatOf = (room, token) => room.players.find((p) => p.token === token)?.seat ?? null;

// ---------- 진행 ----------

const alive = (room) => room.players.filter((p) => !p.out);

function startRps(room) {
  room.phase = 'rps';
  room.rps = { round: 1, active: room.players.map((p) => p.seat), choices: {}, last: null };
}

const BEATS = { r: 's', s: 'p', p: 'r' }; // 바위>가위, 가위>보, 보>바위

function resolveRps(room) {
  const { rps } = room;
  const choices = { ...rps.choices };
  const kinds = [...new Set(Object.values(choices))];
  rps.choices = {};
  if (kinds.length !== 2) {
    rps.last = { choices, result: 'draw', winners: [] };
    rps.round += 1;
    return;
  }
  const [a, b] = kinds;
  const win = BEATS[a] === b ? a : b;
  const winners = rps.active.filter((s) => choices[s] === win);
  if (winners.length === 1) {
    rps.last = { choices, result: 'done', winners };
    room.phase = 'play';
    room.turn = winners[0];
    room.step = 'guess';
    pushLog(room, { type: 'first', seat: winners[0] });
  } else {
    rps.last = { choices, result: 'again', winners };
    rps.active = winners;
    rps.round += 1;
  }
}

function nextTurn(room) {
  let s = room.turn;
  for (let i = 0; i < SEATS; i++) {
    s = (s + 1) % SEATS;
    if (!room.players[s].out) break;
  }
  room.turn = s;
  room.step = 'guess';
}

// 카드가 모두 공개된 사람을 탈락시키고, 1명 남으면 게임 끝. 끝났으면 true.
function settle(room, seat) {
  const p = room.players[seat];
  if (!p.out && p.cards.every((c) => c.revealed)) {
    p.out = true;
    p.place = alive(room).length + 1;
    pushLog(room, { type: 'out', seat });
  }
  const left = alive(room);
  if (left.length === 1) {
    left[0].place = 1;
    room.winner = left[0].seat;
    room.phase = 'over';
    room.step = null;
    pushLog(room, { type: 'win', seat: room.winner });
    return true;
  }
  return false;
}

function revealOwn(room, seat, index, auto = false) {
  const card = room.players[seat].cards[index];
  card.revealed = true;
  pushLog(room, { type: 'penalty', seat, index, color: card.color, value: card.value, auto });
  if (!settle(room, seat)) nextTurn(room);
}

export function act(room, seat, action, rng = Math.random) {
  const me = room.players[seat];
  if (!me) fail('참가자가 아니에요.');
  switch (action.type) {
    case 'start': {
      if (seat !== 0) fail('방장만 시작할 수 있어요.');
      if (room.phase !== 'lobby') fail('이미 시작했어요.');
      if (room.players.length !== SEATS) fail('4명이 모여야 시작할 수 있어요.');
      deal(room, rng);
      return;
    }
    case 'restart': {
      if (seat !== 0) fail('방장만 다시 시작할 수 있어요.');
      if (room.phase !== 'over') fail('게임이 끝난 뒤에 다시 시작할 수 있어요.');
      deal(room, rng);
      return;
    }
    case 'moveJoker': {
      if (room.phase !== 'arrange') fail('지금은 카드를 옮길 수 없어요.');
      const i = action.index;
      const j = i + (action.dir < 0 ? -1 : 1);
      if (me.cards[i]?.value !== JOKER) fail('조커만 옮길 수 있어요.');
      if (j < 0 || j >= me.cards.length) return;
      [me.cards[i], me.cards[j]] = [me.cards[j], me.cards[i]];
      me.ready = false;
      return;
    }
    case 'ready': {
      if (room.phase !== 'arrange') fail('지금은 준비할 수 없어요.');
      me.ready = true;
      if (room.players.every((p) => p.ready)) startRps(room);
      return;
    }
    case 'unready': {
      if (room.phase !== 'arrange') fail('지금은 바꿀 수 없어요.');
      me.ready = false;
      return;
    }
    case 'rps': {
      if (room.phase !== 'rps') fail('지금은 가위바위보 시간이 아니에요.');
      if (!room.rps.active.includes(seat)) fail('이번 판에는 참여하지 않아요.');
      if (!['r', 'p', 's'].includes(action.choice)) fail('가위, 바위, 보 중에서 골라 주세요.');
      if (room.rps.choices[seat]) fail('이미 냈어요.');
      room.rps.choices[seat] = action.choice;
      if (room.rps.active.every((s) => room.rps.choices[s])) resolveRps(room);
      return;
    }
    case 'guess': {
      if (room.phase !== 'play' || room.turn !== seat) fail('내 차례가 아니에요.');
      if (room.step !== 'guess') fail('지금은 맞힐 수 없어요.');
      const target = room.players[action.target];
      if (!target || target.seat === seat) fail('다른 사람의 카드를 골라 주세요.');
      if (target.out) fail('탈락한 사람의 카드예요.');
      const card = target.cards[action.index];
      if (!card || card.revealed) fail('이미 공개된 카드예요.');
      const value = action.value === JOKER || typeof action.value === 'number'
        ? action.value : parseValue(action.value ?? '');
      if (value === null || parseValue(valueLabel(value)) === null) {
        fail('0~11 또는 - 만 입력할 수 있어요.');
      }
      const correct = card.value === value;
      pushLog(room, { type: 'guess', seat, target: target.seat, index: action.index, color: card.color, value, correct });
      if (correct) {
        card.revealed = true;
        if (settle(room, target.seat)) return;
        room.step = 'decide';
      } else {
        room.step = 'penalty';
      }
      return;
    }
    case 'continue': {
      if (room.phase !== 'play' || room.turn !== seat || room.step !== 'decide') fail('지금은 고를 수 없어요.');
      room.step = 'guess';
      return;
    }
    case 'endTurn': {
      if (room.phase !== 'play' || room.turn !== seat || room.step !== 'decide') fail('지금은 차례를 마칠 수 없어요.');
      pushLog(room, { type: 'stop', seat });
      nextTurn(room);
      return;
    }
    case 'reveal': {
      if (room.phase !== 'play' || room.turn !== seat || room.step !== 'penalty') fail('지금은 카드를 공개할 때가 아니에요.');
      const card = me.cards[action.index];
      if (!card || card.revealed) fail('공개되지 않은 내 카드를 골라 주세요.');
      revealOwn(room, seat, action.index);
      return;
    }
    default:
      fail('알 수 없는 동작이에요.');
  }
}

// 1분 넘게 자리를 비운 사람 대신 진행한다. 상태가 바뀌었으면 true.
export function tick(room, now = Date.now(), rng = Math.random) {
  const away = (p) => !p.connected && p.awaySince !== null && now - p.awaySince >= AWAY_LIMIT_MS;
  if (room.phase === 'arrange') {
    const idle = room.players.filter((p) => !p.ready && away(p));
    if (!idle.length) return false;
    idle.forEach((p) => act(room, p.seat, { type: 'ready' }, rng));
    return true;
  }
  if (room.phase === 'rps') {
    const idle = room.rps.active.filter((s) => !room.rps.choices[s] && away(room.players[s]));
    if (!idle.length) return false;
    for (const s of idle) {
      if (room.phase !== 'rps' || !room.rps.active.includes(s) || room.rps.choices[s]) continue;
      act(room, s, { type: 'rps', choice: 'rps'[Math.floor(rng() * 3)] }, rng);
    }
    return true;
  }
  if (room.phase === 'play') {
    const p = room.players[room.turn];
    if (!away(p)) return false;
    if (room.step === 'penalty') {
      revealOwn(room, p.seat, p.cards.findIndex((c) => !c.revealed), true);
    } else {
      pushLog(room, { type: 'skip', seat: p.seat });
      nextTurn(room);
    }
    return true;
  }
  return false;
}

// ---------- 보이는 정보 ----------

export function view(room, seat) {
  const over = room.phase === 'over';
  const rps = room.rps && {
    round: room.rps.round,
    active: room.rps.active,
    chosen: Object.keys(room.rps.choices).map(Number),
    mine: room.rps.choices[seat] ?? null,
    last: room.rps.last,
  };
  return {
    you: seat,
    phase: room.phase,
    gameId: room.gameId,
    turn: room.turn,
    step: room.step,
    winner: room.winner,
    rps,
    log: room.log.slice(-40),
    players: room.players.map((p) => ({
      seat: p.seat,
      name: p.name,
      connected: p.connected,
      out: p.out,
      place: p.place,
      ready: p.ready,
      bot: !!p.bot,
      cards: p.cards.map((c) => ({
        color: c.color,
        revealed: c.revealed,
        value: c.revealed || p.seat === seat || over ? c.value : null,
      })),
    })),
    center: room.center.map((c) => ({ color: c.color, value: over ? c.value : null })),
  };
}
