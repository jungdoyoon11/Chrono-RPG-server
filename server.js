/* ============================================================
   크로노 RPG v2 — 멀티플레이 · 영속 DB 서버
   Render 무료 Web Service 배포 기준
   ------------------------------------------------------------
   · process.env.PORT (없으면 3000)
   · GET /health → 200 JSON
   · CORS '*'
   · JSON 파일 DB (DATA_DIR 환경변수로 Render 디스크 대응)
   · 계정 / 세이브 / 관리자 API + WebSocket 실시간 방(채널)
   ============================================================ */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const VERSION = '2.0.0';
const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const BODY_LIMIT = 2 * 1024 * 1024; // 2MB
const SESSION_TTL = 1000 * 60 * 60 * 24 * 30; // 30일
const MAX_PLAYERS = 8;
const DEFAULT_ADMIN_PW = process.env.ADMIN_PW || 'admin1234!!';
const MIN_PLAYERS = 2;

/* ────────────────────────── 유틸 ────────────────────────── */
const now = () => Date.now();
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const token = () => crypto.randomBytes(24).toString('hex');
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

function safeJson(v, fallback) {
  try { return JSON.parse(v); } catch (e) { return fallback; }
}

function log(...args) {
  console.log('[' + new Date().toISOString() + ']', ...args);
}

/* ────────────────────────── DB ────────────────────────── */
/* 저장 구조
   {
     version: 2,
     users: { <username>: { username, hash, nickname, role, createdAt, lastLogin, chars: {0:data,1:data,2:data} } },
     sessions: { <token>: { username, role, at } },
     stats: { logins, registers, saves }
   }
*/
let db = {
  version: 2,
  users: {},
  sessions: {},
  stats: { logins: 0, registers: 0, saves: 0, startedAt: now() }
};
let writeTimer = null;
let dirty = false;

function loadDb() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (e) { log('DATA_DIR 생성 실패:', e.message); }
  if (fs.existsSync(DB_FILE)) {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = safeJson(raw, null);
    if (parsed && typeof parsed === 'object' && parsed.users) {
      db = Object.assign(db, parsed);
      db.users = db.users || {};
      db.sessions = db.sessions || {};
      db.stats = Object.assign({ logins: 0, registers: 0, saves: 0 }, db.stats || {});
      log('DB 로드 완료 — 유저', Object.keys(db.users).length, '명');
    } else {
      log('DB 파일이 손상되었거나 형식이 다릅니다. 새로 시작합니다.');
    }
  }
  /* 기본 admin 자동 초기화 (admin / admin1234!!) */
  if (!db.users.admin) {
    db.users.admin = {
      username: 'admin',
      hash: sha256(DEFAULT_ADMIN_PW),
      nickname: 'GM',
      role: 'admin',
      createdAt: now(),
      lastLogin: 0,
      chars: { 0: null, 1: null, 2: null }
    };
    log('기본 관리자 계정 생성: admin / ' + DEFAULT_ADMIN_PW);
    dirty = true;
  } else if (db.users.admin.hash === sha256('admin1234!') && !db.users.admin.passwordResetAt) {
    /* v2.0 초기 기본값(admin1234!) → 새 규칙(admin1234!!) 자동 마이그레이션 */
    db.users.admin.hash = sha256(DEFAULT_ADMIN_PW);
    log('관리자 기본 비밀번호를 새 규칙으로 갱신했습니다: ' + DEFAULT_ADMIN_PW);
    dirty = true;
  }
  /* 만료 세션 정리 */
  const t = now();
  Object.keys(db.sessions).forEach((k) => {
    if (!db.sessions[k] || t - (db.sessions[k].at || 0) > SESSION_TTL) delete db.sessions[k];
  });
  saveDb(true);
}

function saveDb(immediate) {
  dirty = true;
  if (immediate) { flushDb(); return; }
  if (writeTimer) return;
  writeTimer = setTimeout(() => { writeTimer = null; flushDb(); }, 350);
}

function flushDb() {
  if (!dirty) return;
  dirty = false;
  const tmp = DB_FILE + '.tmp';
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  } catch (e) {
    log('DB 저장 실패:', e.message);
    dirty = true;
  }
}

/* 기본 임시 비밀번호 규칙: <아이디>1234!! */
function defaultTempPassword(username) { return String(username || '') + '1234!!'; }

/* ────────────────────────── 계정 헬퍼 ────────────────────────── */
const USERNAME_RE = /^[a-zA-Z0-9_]{3,16}$/;
const MAX_NICK = 12;

function publicUser(u, withChars) {
  const out = {
    username: u.username,
    nickname: u.nickname || u.username,
    role: u.role || 'user',
    createdAt: u.createdAt || 0,
    lastLogin: u.lastLogin || 0
  };
  if (withChars) {
    const slots = [];
    for (let i = 0; i < 3; i++) {
      const c = u.chars && u.chars[i];
      slots.push(c ? { name: c.name || '?', level: c.level || 1, jobId: c.jobId || 'apprentice', playtime: c.playtime || 0, updatedAt: (u.charUpdated && u.charUpdated[i]) || 0 } : null);
    }
    out.slots = slots;
    out.slotCount = slots.filter(Boolean).length;
  }
  return out;
}

function authUser(req, body) {
  let tok = '';
  const h = req.headers['authorization'] || '';
  if (h.toLowerCase().startsWith('bearer ')) tok = h.slice(7).trim();
  if (!tok && body && body.token) tok = String(body.token);
  if (!tok) return null;
  const s = db.sessions[tok];
  if (!s) return null;
  if (now() - (s.at || 0) > SESSION_TTL) { delete db.sessions[tok]; saveDb(); return null; }
  const u = db.users[s.username];
  if (!u) return null;
  return { token: tok, user: u, session: s };
}

function makeSession(user) {
  const t = token();
  db.sessions[t] = { username: user.username, role: user.role || 'user', at: now() };
  user.lastLogin = now();
  saveDb();
  return t;
}

/* ────────────────────────── HTTP 헬퍼 ────────────────────────── */
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Requested-With');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  cors(res);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) { reject(new Error('body_too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      const parsed = safeJson(raw, undefined);
      if (parsed === undefined) return reject(new Error('invalid_json'));
      resolve(parsed);
    });
    req.on('error', reject);
  });
}

/* 간단한 IP 요청 제한 (인증 시도) */
const rate = new Map();
function rateLimit(ip, key, max, windowMs) {
  const k = key + ':' + ip;
  const t = now();
  const e = rate.get(k) || { n: 0, reset: t + windowMs };
  if (t > e.reset) { e.n = 0; e.reset = t + windowMs; }
  e.n++;
  rate.set(k, e);
  if (rate.size > 4000) rate.clear();
  return e.n <= max;
}
function ipOf(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
}

/* ────────────────────────── WebSocket 방 ────────────────────────── */
const rooms = new Map(); // code → room
const clients = new Set();

let seq = 0;
function nextId() { return 'p' + (++seq).toString(36) + Math.floor(Math.random() * 1296).toString(36); }

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  for (let tries = 0; tries < 500; tries++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
  return 'R' + Math.floor(Math.random() * 9000 + 1000);
}

function roomSummary(r) {
  const boss = r.boss;
  return {
    code: r.code,
    name: r.name,
    mode: r.mode,
    zoneId: r.zoneId || null,
    bossId: r.bossId || null,
    zoneName: r.zoneName || null,
    bossName: r.bossName || null,
    max: r.max,
    players: r.players.size,
    host: r.hostName,
    bossHp: boss ? boss.hp : null,
    bossMaxHp: boss ? boss.maxHp : null,
    bossDead: boss ? !!boss.dead : false,
    createdAt: r.createdAt,
    locked: !!r.locked
  };
}

function roomState(r, type) {
  return {
    t: type || 'room',
    code: r.code,
    name: r.name,
    mode: r.mode,
    zoneId: r.zoneId || null,
    bossId: r.bossId || null,
    zoneName: r.zoneName || null,
    bossName: r.bossName || null,
    max: r.max,
    host: r.hostId,
    hostName: r.hostName,
    boss: r.boss ? { id: r.boss.id, hp: r.boss.hp, maxHp: r.boss.maxHp, dead: !!r.boss.dead } : null,
    mobs: r.mobs,
    players: [...r.players.values()].map((p) => playerInfo(p))
  };
}

function playerInfo(p) {
  return {
    id: p.id, name: p.name, jobId: p.jobId, level: p.level,
    weapon: p.weapon, weaponLv: p.weaponLv, weaponTr: p.weaponTr,
    x: Math.round(p.x), y: Math.round(p.y), dir: p.dir,
    hp: Math.round(p.hp), hpMax: Math.round(p.hpMax),
    mp: Math.round(p.mp), mpMax: Math.round(p.mpMax),
    anim: p.anim, dead: !!p.dead, host: !!p.host
  };
}

function wsSend(p, obj) {
  if (!p || !p.ws || p.ws.readyState !== 1) return;
  try { p.ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ }
}

function roomBroadcast(r, obj, exceptId) {
  r.players.forEach((p) => { if (p.id !== exceptId) wsSend(p, obj); });
}

function broadcastRooms() {
  const list = [...rooms.values()].map(roomSummary);
  clients.forEach((p) => wsSend(p, { t: 'rooms', rooms: list }));
}

function leaveRoom(p, opts) {
  const r = p.room;
  if (!r) return;
  r.players.delete(p.id);
  p.room = null;
  roomBroadcast(r, { t: 'left', id: p.id, name: p.name });
  if (r.players.size === 0) {
    rooms.delete(r.code);
    log('방 폐쇄:', r.code, r.name);
  } else {
    if (r.hostId === p.id) {
      const next = r.players.values().next().value;
      if (next) { r.hostId = next.id; r.hostName = next.name; next.host = true; }
      roomBroadcast(r, { t: 'host', id: r.hostId, name: r.hostName });
    }
    roomBroadcast(r, { t: 'roomInfo', room: roomState(r) });
  }
  if (!opts || !opts.silent) wsSend(p, { t: 'leftRoom' });
  broadcastRooms();
}

/* 스냅샷 20Hz */
function tickRooms() {
  const t = now();
  rooms.forEach((r) => {
    if (!r.players.size) return;
    const ps = [];
    r.players.forEach((p) => {
      ps.push([p.id, Math.round(p.x), Math.round(p.y), p.dir, Math.round(p.hp), Math.round(p.hpMax), p.anim, p.dead ? 1 : 0]);
    });
    const msg = { t: 'snap', ts: t, ps: ps };
    r.players.forEach((p) => wsSend(p, msg));
  });
}
setInterval(tickRooms, 50).unref?.();

/* ────────────────────────── WebSocket 처리 ────────────────────────── */
const MSG_LIMIT = 160; // 초당 메시지 상한

function handleMessage(p, msg) {
  if (!msg || typeof msg !== 'object') return;
  const type = String(msg.t || '');
  if (!type) return;

  if (type === 'ping') { wsSend(p, { t: 'pong', ts: msg.ts || 0, now: now() }); return; }

  /* 최초 인증 */
  if (type === 'auth') {
    const u = msg.token ? db.sessions[msg.token] : null;
    if (u && db.users[u.username]) {
      const user = db.users[u.username];
      p.user = user;
      p.name = String(msg.name || user.nickname || user.username).slice(0, 12);
      p.level = clamp(parseInt(msg.level, 10) || 1, 1, 100);
      p.jobId = String(msg.jobId || 'apprentice').slice(0, 24);
      p.weapon = String(msg.weapon || 'wooden_club').slice(0, 32);
      p.weaponLv = clamp(parseInt(msg.weaponLv, 10) || 0, 0, 99);
      p.weaponTr = clamp(parseInt(msg.weaponTr, 10) || 0, 0, 5);
      p.x = 950; p.y = 575; p.hp = 100; p.hpMax = 100; p.mp = 50; p.mpMax = 50; p.anim = 'idle';
      wsSend(p, { t: 'authOk', id: p.id, user: publicUser(user), serverTime: now() });
      wsSend(p, { t: 'rooms', rooms: [...rooms.values()].map(roomSummary) });
      log('WS 접속:', p.name, '(' + user.username + ')', p.id);
      return;
    }
    /* 토큰 없이도 게스트 참여 허용 (읽기 전용 아님 — 이름만 다름) */
    p.guest = true;
    p.name = String(msg.name || '게스트').slice(0, 12);
    p.level = clamp(parseInt(msg.level, 10) || 1, 1, 100);
    p.jobId = String(msg.jobId || 'apprentice').slice(0, 24);
    p.weapon = String(msg.weapon || 'wooden_club').slice(0, 32);
    p.weaponLv = clamp(parseInt(msg.weaponLv, 10) || 0, 0, 99);
    p.weaponTr = 0;
    p.x = 950; p.y = 575; p.hp = 100; p.hpMax = 100; p.mp = 50; p.mpMax = 50; p.anim = 'idle';
    wsSend(p, { t: 'authOk', id: p.id, guest: true, serverTime: now() });
    wsSend(p, { t: 'rooms', rooms: [...rooms.values()].map(roomSummary) });
    return;
  }

  if (type === 'rooms') {
    wsSend(p, { t: 'rooms', rooms: [...rooms.values()].map(roomSummary) });
    return;
  }

  if (type === 'pos') {
    if (!p.room) return;
    p.x = clamp(Number(msg.x) || 0, 0, 4000);
    p.y = clamp(Number(msg.y) || 0, 0, 3000);
    p.dir = Number(msg.dir) >= 0 ? 1 : -1;
    p.hp = Math.max(0, Number(msg.hp) || 0);
    p.hpMax = Math.max(1, Number(msg.hpMax) || 1);
    p.mp = Math.max(0, Number(msg.mp) || 0);
    p.mpMax = Math.max(1, Number(msg.mpMax) || 1);
    p.anim = typeof msg.anim === 'string' ? msg.anim.slice(0, 12) : 'idle';
    p.dead = !!msg.dead;
    p.lastSeen = now();
    return;
  }

  if (type === 'create') {
    if (p.room) leaveRoom(p, { silent: true });
    const mode = msg.mode === 'boss' ? 'boss' : 'hunt';
    const r = {
      code: newCode(),
      name: String(msg.name || (p.name + '의 방')).slice(0, 24) || '방',
      mode: mode,
      zoneId: mode === 'hunt' ? String(msg.zoneId || 'slime').slice(0, 24) : null,
      zoneName: mode === 'hunt' ? String(msg.zoneName || msg.zoneId || '사냥터').slice(0, 24) : null,
      bossId: mode === 'boss' ? String(msg.bossId || 'slimeking').slice(0, 24) : null,
      bossName: mode === 'boss' ? String(msg.bossName || msg.bossId || '보스').slice(0, 24) : null,
      max: clamp(parseInt(msg.max, 10) || MAX_PLAYERS, MIN_PLAYERS, MAX_PLAYERS),
      hostId: p.id, hostName: p.name,
      players: new Map(),
      boss: null,
      mobs: {},
      chat: [],
      createdAt: now()
    };
    if (mode === 'boss') {
      const maxHp = clamp(Number(msg.bossMaxHp) || 3400, 1, 1e12);
      r.boss = { id: r.bossId, hp: maxHp, maxHp: maxHp, dead: false };
    }
    rooms.set(r.code, r);
    r.players.set(p.id, p);
    p.room = r; p.host = true;
    wsSend(p, Object.assign(roomState(r, 'joined'), { you: p.id, self: playerInfo(p) }));
    broadcastRooms();
    log('방 생성:', r.mode, r.code, r.name, 'by', p.name);
    return;
  }

  if (type === 'join') {
    const code = String(msg.code || '').toUpperCase().trim();
    const r = rooms.get(code);
    if (!r) { wsSend(p, { t: 'err', msg: '방을 찾을 수 없습니다. 코드를 확인하세요.', code: 'no_room' }); return; }
    if (r.players.size >= r.max) { wsSend(p, { t: 'err', msg: '방이 가득 찼습니다. (' + r.players.size + '/' + r.max + ')', code: 'full' }); return; }
    if (p.room) leaveRoom(p, { silent: true });
    p.room = r; p.host = false;
    r.players.set(p.id, p);
    wsSend(p, Object.assign(roomState(r, 'joined'), { you: p.id, self: playerInfo(p) }));
    roomBroadcast(r, { t: 'player', player: playerInfo(p) }, p.id);
    roomBroadcast(r, { t: 'say', id: 'system', name: '', text: p.name + ' 님이 입장했습니다.', sys: true }, p.id);
    broadcastRooms();
    log('방 입장:', r.code, p.name, '(' + r.players.size + '/' + r.max + ')');
    return;
  }

  if (type === 'quick') {
    let r = null;
    const mode = msg.mode === 'boss' ? 'boss' : null;
    for (const cand of rooms.values()) {
      if (cand.players.size < cand.max && (!mode || cand.mode === mode)) { r = cand; break; }
    }
    if (!r) {
      /* 빈 방이 없으면 사냥터 방을 새로 만든다 */
      const fake = { t: 'create', mode: 'hunt', zoneId: msg.zoneId || 'slime', zoneName: msg.zoneName || '슬라임 초원' };
      handleMessage(p, fake);
      return;
    }
    handleMessage(p, { t: 'join', code: r.code });
    return;
  }

  if (type === 'leave') { leaveRoom(p); return; }

  if (type === 'atk') {
    const r = p.room;
    if (!r) return;
    p.anim = 'atk';
    roomBroadcast(r, { t: 'atk', id: p.id, dir: Number(msg.dir) >= 0 ? 1 : -1, combo: clamp(parseInt(msg.combo, 10) || 1, 1, 3), x: Math.round(p.x), y: Math.round(p.y) }, p.id);
    return;
  }

  if (type === 'sk') {
    const r = p.room;
    if (!r) return;
    roomBroadcast(r, {
      t: 'sk', id: p.id,
      sid: String(msg.sid || '').slice(0, 32),
      icon: String(msg.icon || '✨').slice(0, 8),
      name: String(msg.name || '').slice(0, 16),
      x: Math.round(Number(msg.x) || p.x), y: Math.round(Number(msg.y) || p.y),
      dx: clamp(Number(msg.dx) || 0, -1, 1), dy: clamp(Number(msg.dy) || 0, -1, 1)
    }, p.id);
    return;
  }

  if (type === 'bossHit') {
    const r = p.room;
    if (!r || !r.boss || r.boss.dead) return;
    const dmg = clamp(Number(msg.dmg) || 0, 0, 1e9);
    if (!dmg) return;
    r.boss.hp = Math.max(0, r.boss.hp - dmg);
    const dead = r.boss.hp <= 0;
    if (dead) r.boss.dead = true;
    const out = {
      t: 'boss', hp: r.boss.hp, maxHp: r.boss.maxHp, dmg: dmg,
      by: p.id, byName: p.name, dead: !!r.boss.dead, x: Math.round(p.x), y: Math.round(p.y)
    };
    r.players.forEach((pl) => wsSend(pl, out));
    if (dead) log('보스 처치:', r.bossId, 'room', r.code);
    return;
  }

  if (type === 'bossRespawn') {
    const r = p.room;
    if (!r || !r.boss) return;
    r.boss.hp = r.boss.maxHp; r.boss.dead = false;
    roomBroadcast(r, { t: 'bossReset', hp: r.boss.hp, maxHp: r.boss.maxHp });
    return;
  }

  /* 일반 몬스터 타격 — 방 전체에 근사 동기화 */
  if (type === 'mobHit') {
    const r = p.room;
    if (!r) return;
    const key = String(msg.key || '').slice(0, 48);
    if (!key) return;
    const type2 = String(msg.type || '').slice(0, 32);
    const hp = clamp(Number(msg.hp) || 0, 0, 1e12);
    const maxHp = clamp(Number(msg.maxHp) || 1, 1, 1e12);
    const keyDead = hp <= 0;
    const prev = r.mobs[key];
    r.mobs[key] = { hp: keyDead ? 0 : hp, maxHp: maxHp, type: type2, dead: keyDead };
    if (Object.keys(r.mobs).length > 320) {
      const ks = Object.keys(r.mobs);
      for (let i = 0; i < ks.length - 260; i++) delete r.mobs[ks[i]];
    }
    roomBroadcast(r, {
      t: 'mob', key: key, hp: keyDead ? 0 : hp, maxHp: maxHp, type: type2, dead: keyDead,
      by: p.id, byName: p.name,
      x: Math.round(Number(msg.x) || p.x), y: Math.round(Number(msg.y) || p.y),
      dmg: clamp(Number(msg.dmg) || 0, 0, 1e9)
    }, p.id);
    return;
  }

  if (type === 'chat') {
    const r = p.room;
    if (!r) return;
    const text = String(msg.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120);
    if (!text) return;
    const out = { t: 'chat', id: p.id, name: p.name, text: text, at: now() };
    r.chat.push(out);
    if (r.chat.length > 40) r.chat.shift();
    r.players.forEach((pl) => wsSend(pl, out));
    return;
  }

  if (type === 'emoji') {
    const r = p.room;
    if (!r) return;
    const em = String(msg.emoji || '😀').slice(0, 8);
    r.players.forEach((pl) => wsSend(pl, { t: 'em', id: p.id, name: p.name, emoji: em, at: now() }));
    return;
  }

  if (type === 'profile') {
    if (msg.level) p.level = clamp(parseInt(msg.level, 10) || 1, 1, 100);
    if (msg.jobId) p.jobId = String(msg.jobId).slice(0, 24);
    if (msg.name) p.name = String(msg.name).slice(0, 12);
    if (msg.weapon) p.weapon = String(msg.weapon).slice(0, 32);
    if (msg.weaponLv != null) p.weaponLv = clamp(parseInt(msg.weaponLv, 10) || 0, 0, 99);
    if (msg.weaponTr != null) p.weaponTr = clamp(parseInt(msg.weaponTr, 10) || 0, 0, 5);
    if (p.room) roomBroadcast(p.room, { t: 'player', player: playerInfo(p) }, p.id);
    return;
  }
}

/* ────────────────────────── HTTP 라우터 ────────────────────────── */
async function api(req, res, url) {
  const seg = url.pathname;

  /* ── 헬스체크 ── */
  if (seg === '/health') {
    return send(res, 200, {
      ok: true, status: 'ok', version: VERSION, service: 'chrono-rpg-server',
      uptime: Math.round(process.uptime()), time: now(),
      users: Object.keys(db.users).length,
      rooms: rooms.size, players: clients.size, dataDir: DATA_DIR
    });
  }

  if (seg === '/api/status') {
    return send(res, 200, {
      ok: true, version: VERSION, users: Object.keys(db.users).length,
      rooms: [...rooms.values()].map(roomSummary), players: clients.size
    });
  }

  if (seg === '/api/register' && req.method === 'POST') {
    const body = await readBody(req);
    const ip = ipOf(req);
    if (!rateLimit(ip, 'reg', 12, 60000)) return send(res, 429, { ok: false, error: 'too_many_requests', msg: '잠시 후 다시 시도하세요.' });
    const username = String(body.username || '').trim();
    const cred = String(body.passwordHash || (body.password ? sha256(body.password) : '')).toLowerCase();
    const nickname = String(body.nickname || username).trim().slice(0, MAX_NICK) || username;
    if (!USERNAME_RE.test(username)) {
      return send(res, 400, { ok: false, error: 'bad_username', msg: '아이디는 영문/숫자/_ 3~16자로 입력하세요.' });
    }
    if (!/^[a-f0-9]{64}$/.test(cred)) {
      return send(res, 400, { ok: false, error: 'bad_password', msg: '비밀번호는 4자 이상이어야 합니다.' });
    }
    if (db.users[username]) {
      return send(res, 409, { ok: false, error: 'exists', msg: '이미 존재하는 아이디입니다.' });
    }
    db.users[username] = {
      username: username, hash: cred, nickname: nickname, role: 'user',
      createdAt: now(), lastLogin: 0, chars: { 0: null, 1: null, 2: null }, charUpdated: {}
    };
    db.stats.registers++;
    saveDb();
    const tok = makeSession(db.users[username]);
    log('회원가입:', username, '/', nickname);
    return send(res, 201, { ok: true, token: tok, user: publicUser(db.users[username], true) });
  }

  if (seg === '/api/login' && req.method === 'POST') {
    const body = await readBody(req);
    const ip = ipOf(req);
    if (!rateLimit(ip, 'login', 30, 60000)) return send(res, 429, { ok: false, error: 'too_many_requests', msg: '잠시 후 다시 시도하세요.' });
    const username = String(body.username || '').trim();
    const cred = String(body.passwordHash || (body.password ? sha256(body.password) : '')).toLowerCase();
    const u = db.users[username];
    if (!u || !cred || u.hash !== cred) {
      return send(res, 401, { ok: false, error: 'invalid_credentials', msg: '아이디 또는 비밀번호가 올바르지 않습니다.' });
    }
    db.stats.logins++;
    const tok = makeSession(u);
    return send(res, 200, { ok: true, token: tok, user: publicUser(u, true) });
  }

  if (seg === '/api/logout' && req.method === 'POST') {
    const body = await readBody(req);
    const a = authUser(req, body);
    if (a) { delete db.sessions[a.token]; saveDb(); }
    return send(res, 200, { ok: true });
  }

  if (seg === '/api/me' && req.method === 'GET') {
    const a = authUser(req, null);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    a.session.at = now(); saveDb();
    return send(res, 200, { ok: true, user: publicUser(a.user, true) });
  }

  /* ── 세이브 ── */
  if (seg === '/api/save' && req.method === 'POST') {
    const body = await readBody(req);
    const a = authUser(req, body);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    const slot = clamp(parseInt(body.slot, 10) || 0, 0, 2);
    const data = body.data;
    if (data !== null && (!data || typeof data !== 'object')) return send(res, 400, { ok: false, error: 'bad_data', msg: '세이브 데이터가 없습니다.' });
    if (!a.user.chars) a.user.chars = { 0: null, 1: null, 2: null };
    if (!a.user.charUpdated) a.user.charUpdated = {};
    a.user.chars[slot] = data === null ? null : data;
    a.user.charUpdated[slot] = now();
    if (a.user.nickname !== data.name && data.name) { /* 닉네임은 캐릭터 이름을 따라가지 않음 */ }
    db.stats.saves++;
    saveDb();
    return send(res, 200, { ok: true, slot: slot, savedAt: a.user.charUpdated[slot], size: data ? JSON.stringify(data).length : 0, deleted: data === null });
  }

  if (seg === '/api/load' && req.method === 'GET') {
    const a = authUser(req, null);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    const q = url.searchParams.get('slot');
    if (q === null || q === 'all') {
      const slots = [];
      for (let i = 0; i < 3; i++) {
        slots.push({
          slot: i,
          data: (a.user.chars && a.user.chars[i]) || null,
          updatedAt: (a.user.charUpdated && a.user.charUpdated[i]) || 0
        });
      }
      return send(res, 200, { ok: true, slots: slots, user: publicUser(a.user, false) });
    }
    const slot = clamp(parseInt(q, 10) || 0, 0, 2);
    return send(res, 200, {
      ok: true, slot: slot,
      data: (a.user.chars && a.user.chars[slot]) || null,
      updatedAt: (a.user.charUpdated && a.user.charUpdated[slot]) || 0
    });
  }

  /* ── 관리자 ── */
  if (seg === '/api/admin/users' && (req.method === 'GET' || req.method === 'POST')) {
    const body = req.method === 'POST' ? await readBody(req) : {};
    const a = authUser(req, body);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    if ((a.user.role || 'user') !== 'admin') return send(res, 403, { ok: false, error: 'forbidden', msg: '관리자만 접근할 수 있습니다.' });
    const users = Object.values(db.users).map((u) => {
      const pu = publicUser(u, true);
      pu.online = [...clients].some((c) => c.user && c.user.username === u.username);
      pu.room = (() => {
        const c = [...clients].find((x) => x.user && x.user.username === u.username && x.room);
        return c ? c.room.code : null;
      })();
      return pu;
    }).sort((x, y) => (y.role === 'admin' ? 1 : 0) - (x.role === 'admin' ? 1 : 0) || (y.lastLogin || 0) - (x.lastLogin || 0));
    return send(res, 200, { ok: true, users: users, count: users.length, stats: db.stats });
  }

  if (seg === '/api/admin/reset-password' && req.method === 'POST') {
    const body = await readBody(req);
    const a = authUser(req, body);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    if ((a.user.role || 'user') !== 'admin') return send(res, 403, { ok: false, error: 'forbidden', msg: '관리자만 접근할 수 있습니다.' });
    const username = String(body.username || '').trim();
    const useDefault = !body.newPasswordHash && !body.newPassword;
    const tempPw = useDefault ? defaultTempPassword(username) : String(body.newPassword || '');
    const cred = String(body.newPasswordHash || sha256(tempPw)).toLowerCase();
    const target = db.users[username];
    if (!target) return send(res, 404, { ok: false, error: 'no_user', msg: '해당 아이디가 없습니다.' });
    if (!/^[a-f0-9]{64}$/.test(cred)) return send(res, 400, { ok: false, error: 'bad_password', msg: '새 비밀번호가 올바르지 않습니다.' });
    if (username === 'admin' && target.username === a.user.username) {
      /* 본인 계정은 실수 방지를 위해 거부 */
      return send(res, 400, { ok: false, error: 'self', msg: '현재 로그인한 관리자 자신의 비밀번호는 여기서 변경할 수 없습니다.' });
    }
    target.hash = cred;
    target.passwordResetAt = now();
    let revoked = 0;
    Object.keys(db.sessions).forEach((k) => {
      if (db.sessions[k].username === username) { delete db.sessions[k]; revoked++; }
    });
    saveDb(true);
    log('비밀번호 초기화:', username, 'by', a.user.username, '/ 세션 폐기', revoked);
    return send(res, 200, {
      ok: true, username: username, revokedSessions: revoked, resetAt: target.passwordResetAt,
      temp: useDefault, tempPassword: useDefault ? tempPw : undefined
    });
  }

  /* ── 기타 API 404 ── */
  if (seg.startsWith('/api/')) {
    return send(res, 404, { ok: false, error: 'not_found', msg: '알 수 없는 API입니다: ' + seg });
  }
  return null;
}

/* ────────────────────────── 정적 파일 ────────────────────────── */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8'
};

function staticRoots() {
  const roots = [];
  if (process.env.STATIC_DIR) roots.push(path.resolve(process.env.STATIC_DIR));
  roots.push(path.join(__dirname, 'public'));
  roots.push(path.join(__dirname, '..', 'chrono-club-rpg'));
  roots.push(path.join(__dirname, 'chrono-club-rpg'));
  return roots.filter((r) => { try { return fs.statSync(r).isDirectory(); } catch (e) { return false; } });
}
const ROOTS = staticRoots();

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel.includes('\0')) return false;
  const clean = path.normalize(rel).replace(/^([/\\])+/, '');
  if (clean.startsWith('..')) return false;
  for (const root of ROOTS) {
    const file = path.join(root, clean);
    if (!file.startsWith(root)) continue;
    let st;
    try { st = fs.statSync(file); } catch (e) { continue; }
    if (!st.isFile()) continue;
    const ext = path.extname(file).toLowerCase();
    cors(res);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
    });
    if (req.method === 'HEAD') { res.end(); return true; }
    fs.createReadStream(file).pipe(res);
    return true;
  }
  return false;
}

function landingPage(res) {
  const roomsList = [...rooms.values()].map((r) =>
    `<li><b>${r.code}</b> · ${r.name} · ${r.mode} · ${r.players.size}/${r.max}</li>`).join('') || '<li>열린 방 없음</li>';
  const html = `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>크로노 RPG 서버 v${VERSION}</title>
<style>body{background:#070a12;color:#c8d6ef;font-family:system-ui,-apple-system,'Malgun Gothic',sans-serif;padding:32px;line-height:1.7}
h1{color:#f5c451;font-size:22px}code{background:#131b2b;padding:2px 6px;border-radius:4px;color:#8fe8ff}
.box{max-width:720px;margin:0 auto}li{margin:2px 0}.ok{color:#7dffb0}</style></head><body><div class="box">
<h1>🪵 크로노 RPG 서버 v${VERSION}</h1>
<p class="ok">● 서버 동작 중 · uptime ${Math.round(process.uptime())}s · users ${Object.keys(db.users).length} · rooms ${rooms.size}</p>
<p>이 주소는 <b>멀티플레이 · 계정 · 클라우드 세이브 API</b> 서버입니다.<br>
프론트엔드(<code>chrono-club-rpg</code>)를 같은 서버에 두면 <code>/</code> 에서 게임이 열립니다.<br>
현재 정적 파일 루트: <code>${ROOTS.join(', ') || '(없음)'}</code></p>
<h3>API</h3>
<p><code>GET /health</code> · <code>POST /api/register</code> · <code>POST /api/login</code> · <code>POST /api/save</code> · <code>GET /api/load</code> · <code>GET /api/admin/users</code> · <code>POST /api/admin/reset-password</code> · <code>WS /ws</code></p>
<h3>열린 방</h3><ul>${roomsList}</ul>
<p style="color:#7d8aa8;font-size:12px">프론트에서 <code>SERVER_URL</code> 을 이 주소로 설정하면 연결됩니다.<br>
기본 관리자: <code>admin / admin1234!!</code> · 임시 비밀번호 규칙: <code>&lt;아이디&gt;1234!!</code></p>
</div></body></html>`;
  cors(res);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

/* ────────────────────────── 서버 시작 ────────────────────────── */
loadDb();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    res.end();
    return;
  }
  try {
    const handled = await api(req, res, url);
    if (handled !== null) return;
    if (serveStatic(req, res, url)) return;
    if (url.pathname === '/' || url.pathname === '/index.html') { landingPage(res); return; }
    cors(res);
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  } catch (e) {
    if (e && (e.message === 'body_too_large' || e.message === 'invalid_json')) {
      return send(res, 400, { ok: false, error: e.message, msg: '요청 본문이 올바르지 않습니다.' });
    }
    log('HTTP 오류:', e && e.stack ? e.stack : e);
    try { send(res, 500, { ok: false, error: 'server_error', msg: '서버 오류' }); } catch (e2) { /* ignore */ }
  }
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

wss.on('connection', (ws, req) => {
  const p = {
    id: nextId(), ws: ws, room: null, user: null, guest: true,
    name: '게스트', level: 1, jobId: 'apprentice', weapon: 'wooden_club', weaponLv: 0, weaponTr: 0,
    x: 950, y: 575, dir: 1, hp: 100, hpMax: 100, mp: 50, mpMax: 50, anim: 'idle', dead: false,
    host: false, lastSeen: now(), msgCount: 0, msgWindow: now()
  };
  clients.add(p);
  wsSend(p, { t: 'hello', id: p.id, version: VERSION, serverTime: now() });

  ws.on('message', (raw) => {
    const t = now();
    if (t - p.msgWindow > 1000) { p.msgWindow = t; p.msgCount = 0; }
    p.msgCount++;
    if (p.msgCount > MSG_LIMIT) return; // 초당 상한 초과 시 무시
    let msg;
    try { msg = JSON.parse(String(raw)); } catch (e) { return; }
    try { handleMessage(p, msg); } catch (e) { log('WS 메시지 오류:', e.message); }
  });

  ws.on('close', () => {
    leaveRoom(p);
    clients.delete(p);
    log('WS 종료:', p.name, p.id);
  });
  ws.on('error', () => { /* ignore */ });
});

/* 끊긴 방 정리 · 핑 */
setInterval(() => {
  const t = now();
  clients.forEach((p) => {
    if (p.ws.readyState === 1) { try { p.ws.ping(); } catch (e) { /* ignore */ } }
    if (p.room && t - (p.lastSeen || 0) > 120000) leaveRoom(p);
  });
}, 30000).unref?.();

server.listen(PORT, HOST, () => {
  log('크로노 RPG 서버 v' + VERSION + ' 시작 → http://' + HOST + ':' + PORT);
  log('  DATA_DIR :', DATA_DIR);
  log('  static   :', ROOTS.length ? ROOTS.join(', ') : '(없음 — API 전용)');
  log('  health   : GET /health · WS: /ws');
});

/* 종료 시 DB flush */
function shutdown(sig) {
  log('종료 신호:', sig);
  try { flushDb(); } catch (e) { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => log('uncaughtException:', e && e.stack ? e.stack : e));
process.on('unhandledRejection', (e) => log('unhandledRejection:', e && e.stack ? e.stack : e));
