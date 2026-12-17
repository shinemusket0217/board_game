// 연결 계층. 방장 브라우저가 서버 역할을 하고, 나머지는 방장에게 붙는다.
// 기본은 PeerJS(WebRTC). 주소에 ?net=local 을 붙이면 같은 브라우저의 탭끼리 BroadcastChannel로 연결(테스트용).
import {
  newRoom, join, disconnect, act, tick, view, seatOf, GameError, addBot, removeBot, botToMove, botAction,
} from './game.js?v=4';

const PREFIX = 'soomsu-v1-';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PING_MS = 4000;
const DEAD_MS = 13000;
const SAVE_KEY = 'soomsu:host';

export const useLocalNet = () => new URLSearchParams(location.search).get('net') === 'local';

export function makeCode() {
  let s = '';
  for (let i = 0; i < 4; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return s;
}

export const normalizeCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);

const randomId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

// ---------- 저장된 방(방장 새로고침 대비) ----------

export function savedHostRoom() {
  try {
    const saved = JSON.parse(localStorage.getItem(SAVE_KEY));
    if (saved && Date.now() - saved.savedAt < 3 * 3600_000) return saved;
  } catch { /* 무시 */ }
  return null;
}
export const forgetHostRoom = () => localStorage.removeItem(SAVE_KEY);

// ---------- 전송 계층: PeerJS ----------

class PeerHostTransport {
  constructor(handlers) { this.h = handlers; this.conns = new Map(); }

  open(code) {
    return new Promise((resolve, reject) => {
      const peer = new window.Peer(PREFIX + code, { debug: 0 });
      this.peer = peer;
      let opened = false;
      const timer = setTimeout(() => { if (!opened) { peer.destroy(); reject(new Error('timeout')); } }, 15000);
      peer.on('open', () => { opened = true; clearTimeout(timer); resolve(); });
      peer.on('error', (e) => {
        if (!opened) { clearTimeout(timer); peer.destroy(); reject(e); return; }
        this.h.onError?.(e);
      });
      peer.on('disconnected', () => { if (!peer.destroyed) setTimeout(() => peer.reconnect(), 2000); });
      peer.on('connection', (conn) => {
        const id = conn.connectionId;
        conn.on('open', () => { this.conns.set(id, conn); });
        conn.on('data', (d) => this.h.onData(id, d));
        conn.on('close', () => { this.conns.delete(id); this.h.onClose(id); });
        conn.on('error', () => { this.conns.delete(id); this.h.onClose(id); });
      });
    });
  }

  send(id, data) { const c = this.conns.get(id); if (c?.open) c.send(data); }
  drop(id) { this.conns.get(id)?.close(); this.conns.delete(id); }
  close() { this.peer?.destroy(); }
}

class PeerClientTransport {
  constructor(handlers) { this.h = handlers; }

  connect(code) {
    this.code = code;
    this.closed = false;
    const peer = new window.Peer({ debug: 0 });
    this.peer = peer;
    peer.on('open', () => this.dial());
    peer.on('error', (e) => {
      if (e.type === 'peer-unavailable') this.h.onMissing?.();
      else this.h.onError?.(e);
      this.retry();
    });
    peer.on('disconnected', () => { if (!peer.destroyed) setTimeout(() => peer.reconnect(), 2000); });
  }

  dial() {
    if (this.closed) return;
    const conn = this.peer.connect(PREFIX + this.code, { reliable: true });
    this.conn = conn;
    conn.on('open', () => this.h.onOpen());
    conn.on('data', (d) => this.h.onData(d));
    conn.on('close', () => { if (this.conn === conn) { this.h.onClose(); this.retry(); } });
  }

  retry() {
    if (this.closed || this.retrying) return;
    this.retrying = true;
    setTimeout(() => {
      this.retrying = false;
      if (this.closed) return;
      if (this.peer.disconnected) this.peer.reconnect();
      else if (this.peer.open) this.dial();
    }, 2500);
  }

  reset() { this.conn?.close(); this.conn = null; this.retry(); }
  send(data) { if (this.conn?.open) this.conn.send(data); }
  close() { this.closed = true; this.peer?.destroy(); }
}

// ---------- 전송 계층: 같은 브라우저 탭끼리(테스트용) ----------

class LocalHostTransport {
  constructor(handlers) { this.h = handlers; this.known = new Set(); }

  open(code) {
    this.ch = new BroadcastChannel(PREFIX + code);
    this.ch.onmessage = ({ data: m }) => {
      if (m.to !== 'host') return;
      if (m.bye) { this.known.delete(m.from); this.h.onClose(m.from); return; }
      this.known.add(m.from);
      this.h.onData(m.from, m.data);
    };
    return Promise.resolve();
  }

  send(id, data) { this.ch.postMessage({ to: id, data }); }
  drop(id) { this.known.delete(id); }
  close() { this.ch?.close(); }
}

class LocalClientTransport {
  constructor(handlers) { this.h = handlers; this.id = randomId(); }

  connect(code) {
    this.ch = new BroadcastChannel(PREFIX + code);
    this.ch.onmessage = ({ data: m }) => { if (m.to === this.id) this.h.onData(m.data); };
    addEventListener('pagehide', () => this.ch.postMessage({ to: 'host', from: this.id, bye: true }));
    setTimeout(() => this.h.onOpen(), 50);
  }

  reset() { setTimeout(() => this.h.onOpen(), 500); }
  send(data) { this.ch.postMessage({ to: 'host', from: this.id, data }); }
  close() { this.ch?.close(); }
}

// ---------- 방장 세션 ----------
// 방장도 한 명의 참가자다. 방장 화면은 네트워크를 거치지 않고 직접 상태를 받는다.

export class HostSession {
  constructor({ code, token, name, room }) {
    this.code = code;
    this.token = token;
    this.isHost = true;
    this.room = room || newRoom();
    this.links = new Map(); // 연결 id → { token, lastSeen }
    this.onView = () => {};
    this.onStatus = () => {};
    this.onError = () => {};
    // 새로고침으로 방을 다시 열면, 다른 사람들은 다시 접속할 때까지 연결 끊김으로 본다
    if (room) room.players.filter((p) => p.token !== token).forEach((p) => disconnect(this.room, p.token));
    join(this.room, { token, name });
    const Transport = useLocalNet() ? LocalHostTransport : PeerHostTransport;
    this.net = new Transport({
      onData: (id, msg) => this.receive(id, msg),
      onClose: (id) => this.lost(id),
      onError: () => this.onStatus('signal-trouble'),
    });
  }

  async open() {
    await this.net.open(this.code);
    this.timer = setInterval(() => this.heartbeat(), 1000);
    this.onStatus('online');
    this.publish();
  }

  receive(id, msg) {
    if (!msg || typeof msg !== 'object') return;
    let link = this.links.get(id);
    if (msg.t === 'hello') {
      try {
        join(this.room, { token: String(msg.token), name: msg.name });
        link = { token: String(msg.token), lastSeen: Date.now() };
        this.links.set(id, link);
        this.publish();
      } catch (e) {
        this.net.send(id, { t: 'reject', msg: e instanceof GameError ? e.message : '들어갈 수 없어요.' });
      }
      return;
    }
    if (!link) { this.net.send(id, { t: 'who' }); return; }
    link.lastSeen = Date.now();
    if (msg.t === 'ping') { this.net.send(id, { t: 'pong' }); return; }
    if (msg.t === 'act') this.apply(link.token, msg.action, (err) => this.net.send(id, { t: 'error', msg: err }));
  }

  lost(id) {
    const link = this.links.get(id);
    if (!link) return;
    this.links.delete(id);
    // 같은 사람이 다른 연결로 이미 돌아왔으면 그대로 둔다
    if ([...this.links.values()].some((l) => l.token === link.token)) return;
    disconnect(this.room, link.token);
    this.publish();
  }

  heartbeat() {
    const now = Date.now();
    for (const [id, link] of this.links) {
      if (now - link.lastSeen > DEAD_MS) { this.net.drop(id); this.lost(id); }
    }
    try {
      if (tick(this.room, now)) this.publish();
    } catch (e) { console.error(e); }
  }

  apply(token, action, onFail) {
    const seat = seatOf(this.room, token);
    if (seat === null) return;
    try {
      act(this.room, seat, action || {});
      this.publish();
    } catch (e) {
      if (e instanceof GameError) onFail(e.message);
      else { console.error(e); onFail('처리하지 못했어요.'); }
    }
  }

  // 화면에서 부르는 함수. 봇 넣기/빼기는 방장만 한다.
  send(action) {
    if (action?.type === 'addBot' || action?.type === 'removeBot') {
      try {
        if (action.type === 'addBot') addBot(this.room); else removeBot(this.room);
        this.publish();
      } catch (e) { this.onError(e instanceof GameError ? e.message : '처리하지 못했어요.'); }
      return;
    }
    this.apply(this.token, action, (m) => this.onError(m));
  }

  // 봇 차례면 잠깐 뒤에 무작위로 움직인다
  scheduleBots() {
    if (this.botTimer || botToMove(this.room) === null) return;
    const delay = this.room.phase === 'play' ? 1100 : 500;
    this.botTimer = setTimeout(() => {
      this.botTimer = null;
      const seat = botToMove(this.room);
      if (seat === null) return;
      const action = botAction(this.room, seat);
      if (!action) return;
      try { act(this.room, seat, action); } catch (e) { console.error('봇 동작 실패', e); return; }
      this.publish();
    }, delay);
  }

  publish() {
    this.scheduleBots();
    for (const [id, link] of this.links) {
      const seat = seatOf(this.room, link.token);
      if (seat !== null) this.net.send(id, { t: 'state', view: view(this.room, seat) });
    }
    this.onView(view(this.room, seatOf(this.room, this.token)));
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify({ code: this.code, room: this.room, savedAt: Date.now() }));
    } catch { /* 저장 실패는 무시 */ }
  }

  close() { clearInterval(this.timer); clearTimeout(this.botTimer); this.net.close(); forgetHostRoom(); }
}

// 방 코드가 겹치면 새 코드로 다시 시도. 새로고침한 방장이면 같은 코드를 잠시 기다렸다 다시 연다.
export async function hostRoom({ token, name, resume }) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const code = resume ? resume.code : makeCode();
    const session = new HostSession({ code, token, name, room: resume?.room });
    try {
      await session.open();
      return session;
    } catch (e) {
      session.close();
      if (e?.type === 'unavailable-id') {
        if (resume) { await new Promise((r) => setTimeout(r, 5000)); continue; }
        continue;
      }
      throw e;
    }
  }
  throw new Error('방을 열지 못했어요. 잠시 후 다시 시도해 주세요.');
}

// ---------- 참가자 세션 ----------

export class ClientSession {
  constructor({ code, token, name }) {
    this.code = code;
    this.token = token;
    this.name = name;
    this.isHost = false;
    this.onView = () => {};
    this.onStatus = () => {};
    this.onError = () => {};
    this.onReject = () => {};
    this.lastHeard = 0;
    const Transport = useLocalNet() ? LocalClientTransport : PeerClientTransport;
    this.net = new Transport({
      onOpen: () => this.hello(),
      onData: (msg) => this.receive(msg),
      onClose: () => this.onStatus('reconnecting'),
      onMissing: () => this.onStatus('missing'),
      onError: () => this.onStatus('reconnecting'),
    });
  }

  start() {
    this.onStatus('connecting');
    this.net.connect(this.code);
    this.timer = setInterval(() => {
      this.net.send({ t: 'ping' });
      if (this.lastHeard && Date.now() - this.lastHeard > DEAD_MS) {
        this.lastHeard = 0;
        this.onStatus('reconnecting');
        this.net.reset();
      }
    }, PING_MS);
  }

  hello() { this.net.send({ t: 'hello', token: this.token, name: this.name }); }

  receive(msg) {
    if (!msg || typeof msg !== 'object') return;
    this.lastHeard = Date.now();
    if (msg.t === 'state') { this.onStatus('online'); this.onView(msg.view); }
    else if (msg.t === 'error') this.onError(msg.msg);
    else if (msg.t === 'reject') { this.close(); this.onReject(msg.msg); }
    else if (msg.t === 'who') this.hello();
  }

  send(action) { this.net.send({ t: 'act', action }); }
  close() { clearInterval(this.timer); this.net.close(); }
}
