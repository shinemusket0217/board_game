import test from 'node:test';
import assert from 'node:assert/strict';
import {
  newRoom, join, act, tick, view, disconnect, parseValue, parseMemo, sortHand, JOKER, AWAY_LIMIT_MS,
} from '../js/game.js';

// 재현 가능한 난수
function seeded(seed = 1) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
}

function fullRoom(rng = seeded(7)) {
  const room = newRoom();
  ['방장', '둘', '셋', '넷'].forEach((name, i) => join(room, { token: `t${i}`, name }));
  act(room, 0, { type: 'start' }, rng);
  return room;
}

function toPlay(room, first = 0) {
  room.players.forEach((p) => act(room, p.seat, { type: 'ready' }));
  // first만 바위, 나머지는 가위
  room.players.forEach((p) => act(room, p.seat, { type: 'rps', choice: p.seat === first ? 'r' : 's' }));
  return room;
}

test('입력값 해석', () => {
  assert.equal(parseValue('0'), 0);
  assert.equal(parseValue('11'), 11);
  assert.equal(parseValue('-'), JOKER);
  for (const bad of ['12', '05', '', 'a', '1 1', '-1']) assert.equal(parseValue(bad), null, bad);
  assert.deepEqual(parseMemo('3 5'), [3, 5]);
  assert.deepEqual(parseMemo('7 -'), [7, JOKER]);
  assert.deepEqual(parseMemo(''), []);
  assert.equal(parseMemo('1 2 3'), null);
  assert.equal(parseMemo('12'), null);
});

test('정렬: 작은 수 먼저, 같은 수는 검정 먼저, 조커는 끝', () => {
  const hand = sortHand([
    { color: 'w', value: 5 }, { color: 'b', value: JOKER }, { color: 'b', value: 5 }, { color: 'w', value: 0 },
  ]);
  assert.deepEqual(hand.map((c) => c.color + c.value), ['w0', 'b5', 'w5', `b${JOKER}`]);
});

test('배분: 각자 흰 3 검 3, 가운데 흰 1 검 1, 26장 모두 다름', () => {
  for (let seed = 1; seed < 30; seed++) {
    const room = fullRoom(seeded(seed));
    const all = [];
    for (const p of room.players) {
      assert.equal(p.cards.filter((c) => c.color === 'b').length, 3);
      assert.equal(p.cards.filter((c) => c.color === 'w').length, 3);
      all.push(...p.cards);
    }
    assert.deepEqual(room.center.map((c) => c.color).sort(), ['b', 'w']);
    all.push(...room.center);
    assert.equal(new Set(all.map((c) => c.color + c.value)).size, 26);
  }
});

test('4명이 모여야 시작, 방장만 시작', () => {
  const room = newRoom();
  join(room, { token: 'a', name: 'A' });
  join(room, { token: 'b', name: 'B' });
  assert.throws(() => act(room, 0, { type: 'start' }), /4명/);
  join(room, { token: 'c', name: 'C' });
  join(room, { token: 'd', name: 'D' });
  assert.throws(() => join(room, { token: 'e', name: 'E' }), /꽉/);
  assert.throws(() => act(room, 1, { type: 'start' }), /방장/);
  act(room, 0, { type: 'start' });
  assert.equal(room.phase, 'arrange');
});

test('보기: 남의 숨은 카드 값은 보내지 않음', () => {
  const room = fullRoom();
  const v = view(room, 1);
  assert.ok(v.players[1].cards.every((c) => c.value !== null));
  for (const s of [0, 2, 3]) assert.ok(v.players[s].cards.every((c) => c.value === null));
  assert.ok(v.center.every((c) => c.value === null));
  assert.ok(!JSON.stringify(v).includes('token'));
});

test('조커 옮기기', () => {
  const room = fullRoom();
  const p = room.players[0];
  p.cards[5] = { color: 'b', value: JOKER, revealed: false };
  act(room, 0, { type: 'moveJoker', index: 5, dir: -1 });
  assert.equal(p.cards[4].value, JOKER);
  assert.throws(() => act(room, 0, { type: 'moveJoker', index: 0, dir: 1 }), /조커만/);
});

test('가위바위보: 비기면 다시, 이긴 사람끼리 계속', () => {
  const room = fullRoom();
  room.players.forEach((p) => act(room, p.seat, { type: 'ready' }));
  assert.equal(room.phase, 'rps');
  ['r', 's', 'p', 'r'].forEach((c, s) => act(room, s, { type: 'rps', choice: c }));
  assert.equal(room.rps.last.result, 'draw');
  ['r', 'r', 's', 's'].forEach((c, s) => act(room, s, { type: 'rps', choice: c }));
  assert.deepEqual(room.rps.active, [0, 1]);
  assert.throws(() => act(room, 2, { type: 'rps', choice: 'r' }), /참여하지/);
  act(room, 0, { type: 'rps', choice: 'p' });
  act(room, 1, { type: 'rps', choice: 's' });
  assert.equal(room.phase, 'play');
  assert.equal(room.turn, 1);
});

test('맞히면 공개 후 계속/멈춤, 틀리면 내 카드 공개 후 다음 사람', () => {
  const room = toPlay(fullRoom(), 0);
  const target = room.players[1];
  const real = target.cards[2].value;
  act(room, 0, { type: 'guess', target: 1, index: 2, value: real });
  assert.ok(target.cards[2].revealed);
  assert.equal(room.step, 'decide');
  act(room, 0, { type: 'continue' });
  // 다른 사람 카드로 바꿔서 틀리기
  const wrong = room.players[3].cards[0].value === 0 ? 1 : 0;
  act(room, 0, { type: 'guess', target: 3, index: 0, value: wrong });
  assert.equal(room.step, 'penalty');
  assert.throws(() => act(room, 0, { type: 'guess', target: 1, index: 0, value: 3 }), /맞힐 수 없/);
  act(room, 0, { type: 'reveal', index: 4 });
  assert.ok(room.players[0].cards[4].revealed);
  assert.equal(room.turn, 1);
  // 멈추기
  const v = room.players[2].cards[0].value;
  act(room, 1, { type: 'guess', target: 2, index: 0, value: v });
  act(room, 1, { type: 'endTurn' });
  assert.equal(room.turn, 2);
});

test('조커는 - 로 맞힘', () => {
  const room = toPlay(fullRoom(), 0);
  room.players[2].cards[3] = { color: 'w', value: JOKER, revealed: false };
  act(room, 0, { type: 'guess', target: 2, index: 3, value: '-' });
  assert.ok(room.players[2].cards[3].revealed);
});

test('탈락과 승리, 탈락자는 건너뜀', () => {
  const room = toPlay(fullRoom(), 0);
  const knock = (target) => {
    room.players[target].cards.forEach((c, i) => {
      if (room.phase !== 'play' || c.revealed) return;
      if (room.step === 'decide') act(room, 0, { type: 'continue' });
      act(room, 0, { type: 'guess', target, index: i, value: c.value });
    });
  };
  knock(1);
  assert.ok(room.players[1].out);
  assert.equal(room.players[1].place, 4);
  act(room, 0, { type: 'continue' });
  assert.throws(() => act(room, 0, { type: 'guess', target: 1, index: 0, value: 0 }), /탈락/);
  act(room, 0, { type: 'guess', target: 2, index: 0, value: room.players[2].cards[0].value });
  room.players[2].cards[0].revealed = false;
  act(room, 0, { type: 'endTurn' });
  assert.equal(room.turn, 2, '탈락한 1번은 건너뜀');
  room.turn = 0; room.step = 'guess';
  knock(2);
  knock(3);
  assert.equal(room.phase, 'over');
  assert.equal(room.winner, 0);
  assert.deepEqual(room.players.map((p) => p.place), [1, 4, 3, 2]);
  const v = view(room, 1);
  assert.ok(v.center.every((c) => c.value !== null), '끝나면 가운데 카드 공개');
});

test('마지막 카드를 틀려서 스스로 공개해도 탈락', () => {
  const room = toPlay(fullRoom(), 0);
  room.players[0].cards.forEach((c, i) => { if (i > 0) c.revealed = true; });
  const wrong = room.players[1].cards[0].value === 0 ? 1 : 0;
  act(room, 0, { type: 'guess', target: 1, index: 0, value: wrong });
  act(room, 0, { type: 'reveal', index: 0 });
  assert.ok(room.players[0].out);
  assert.equal(room.turn, 1);
});

test('자리 비움: 1분 지나면 차례 넘김 / 벌칙 자동 공개 / 다시 들어오면 이어서', () => {
  const room = toPlay(fullRoom(), 0);
  disconnect(room, 't0', 1000);
  assert.equal(tick(room, 1000 + AWAY_LIMIT_MS - 1), false);
  assert.equal(tick(room, 1000 + AWAY_LIMIT_MS), true);
  assert.equal(room.turn, 1);
  // 1번이 틀린 뒤 나감
  const wrong = room.players[2].cards[0].value === 0 ? 1 : 0;
  act(room, 1, { type: 'guess', target: 2, index: 0, value: wrong });
  disconnect(room, 't1', 0);
  tick(room, AWAY_LIMIT_MS);
  assert.ok(room.players[1].cards[0].revealed);
  assert.equal(room.turn, 2);
  // 같은 토큰으로 돌아오면 같은 자리
  assert.equal(join(room, { token: 't0', name: '아무개' }), 0);
  assert.equal(room.players[0].connected, true);
  assert.equal(room.players[0].name, '방장');
  assert.throws(() => join(room, { token: 'new', name: 'x' }), /시작된/);
});

test('대기실에서 나가면 자리 정리', () => {
  const room = newRoom();
  ['a', 'b', 'c'].forEach((t) => join(room, { token: t, name: t }));
  disconnect(room, 'b');
  assert.deepEqual(room.players.map((p) => [p.token, p.seat]), [['a', 0], ['c', 1]]);
});

test('봇: 혼자 방장 + 봇 3명으로 끝까지 진행됨', async () => {
  const { addBot, removeBot, botToMove, botAction } = await import('../js/game.js');
  for (let seed = 1; seed <= 20; seed++) {
    const rng = seeded(seed);
    const room = newRoom();
    join(room, { token: 'me', name: '나' });
    addBot(room); addBot(room); addBot(room);
    assert.throws(() => addBot(room), /빈자리/);
    removeBot(room);
    assert.equal(room.players.length, 3);
    addBot(room);
    assert.deepEqual(room.players.map((p) => p.name), ['나', '봇1', '봇2', '봇3']);
    act(room, 0, { type: 'start' }, rng);
    // 사람(0번)도 무작위로 움직이게 해서 끝날 때까지 돌린다
    let steps = 0;
    while (room.phase !== 'over' && steps++ < 2000) {
      const seat = botToMove(room) ?? (room.phase === 'play' ? room.turn : 0);
      if (room.phase === 'rps' && !room.rps.active.includes(seat)) break;
      act(room, seat, botAction(room, seat, rng), rng);
    }
    assert.equal(room.phase, 'over', `seed ${seed}`);
  }
});
