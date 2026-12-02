/* ============================================================
   크로노 RPG v2 — 멀티플레이 · 영속 DB 서버
   Render 무료 Web Service 배포 기준
   ------------------------------------------------------------
   · process.env.PORT (없으면 3000)
   · GET /health → 200 JSON
   · CORS '*'
   · JSON 파일 DB (DATA_DIR 환경변수로 Render 디스크 대응)
   · 원격 DB 동기화 (DB_SYNC_URL → Google Apps Script 웹앱, 선택)
     - 서버 시작 시 action:"load" 로 원격 DB 복원 (실패 시 로컬 db.json 폴백)
     - 저장 시 디바운스 후 action:"save" 로 원격 백업 (무료 플랜 슬립/재배포 대비)
   · 계정 / 세이브 / 관리자 API + WebSocket 실시간 방(채널)
   · v2.3.0: 유저 파티(초대/수락/거절/탈퇴/강퇴 · 파티 HUD · 사냥/보스 협력 보너스)
             비밀번호 변경 API(/api/auth/change-password · 토큰 재발급 · 즉시 원격 동기화)
             길드별 실제 가입 멤버 목록(/api/guilds?id= · /api/guilds/members)
   · v2.4.0: 유저 간 선물(POST /api/gifts/send · GET /api/gifts(mail) · POST /api/gifts/claim {mail:true})
             서버 권위 차감/지급(저장된 세이브 기준) · 선물 원장(giftLedger)으로 늦게 도착한 세이브 보정
             온라인 WS 'userGift' 통보 · 오프라인 선물함 · 음수/0/소수/NaN/보유량 초과/자기 자신/미존재/
             알 수 없는 아이템/요청 빈도/일일 한도/중복 수령 차단
   ============================================================ */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const VERSION = '2.4.0';
const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const BODY_LIMIT = 2 * 1024 * 1024; // 2MB
const SESSION_TTL = 1000 * 60 * 60 * 24 * 30; // 30일
const MAX_PLAYERS = 8;
const DEFAULT_ADMIN_PW = process.env.ADMIN_PW || 'admin1234!!';
const MIN_PLAYERS = 2;
const MAX_WS_LEVEL = 9999; // v2.3 레벨 상한 해제(초월) — PvP 스탯 정화(cleanPvp)는 기존대로 Lv.100 기준

/* 원격 DB 동기화 (Google Apps Script 웹앱) */
const DB_SYNC_URL = (process.env.DB_SYNC_URL || '').trim();
const DB_SYNC_SECRET = process.env.DB_SYNC_SECRET || '';
const DB_SYNC_TIMEOUT = Math.max(1000, parseInt(process.env.DB_SYNC_TIMEOUT, 10) || 12000); // 기본 12초 (GAS 콜드스타트 대응)
const DB_SYNC_DEBOUNCE = Math.max(100, parseInt(process.env.DB_SYNC_DEBOUNCE, 10) || 1200);
const DB_SYNC_MAX_RETRY = 4;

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
  stats: { logins: 0, registers: 0, saves: 0, startedAt: now() },
  guilds: {}
};
let writeTimer = null;
let dirty = false;

/* 원격 동기화 상태 (/health 로 노출) */
const sync = {
  enabled: !!DB_SYNC_URL,
  url: DB_SYNC_URL,
  secret: DB_SYNC_SECRET,
  ready: false,        // 최초 load 시도가 끝나기 전에는 원격 save 금지
  timer: null,
  inFlight: null,
  dirty: false,        // 원격에 아직 반영되지 않은 변경 존재
  failures: 0,
  lastSyncAt: null,    // ms
  lastSyncOk: null,    // true | false | null
  lastError: '',
  loadSource: 'local',
  initialSyncFailed: false, // 최초 원격 load 실패 → 기동/SIGTERM 자동 save 차단 (원격 데이터 보호)
  recovering: null,         // 실패 후 변경 이벤트 시 원격 재로드 시도 Promise
  touched: new Set(),       // 기동 후 실제 변경이 발생한 계정 (재병합 시 로컬 우선)
  deleted: new Set()        // 기동 후 삭제된 계정 (재병합 시 부활 방지)
};
let remotePending = false;  // 실제 변경 이벤트가 있어야만 원격 동기화

function loadLocalDb() {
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
      db.guilds = (db.guilds && typeof db.guilds === 'object' && !Array.isArray(db.guilds)) ? db.guilds : {};
      log('DB 로드 완료 — 유저', Object.keys(db.users).length, '명');
    } else {
      log('DB 파일이 손상되었거나 형식이 다릅니다. 새로 시작합니다.');
    }
  }
  ensureAdminAndSessions();
  saveDb(true, { localOnly: true }); /* 기동 시 로컬 보정만 기록 — 원격 자동 save 없음 */
}

/* 기본 admin 보장 + 만료 세션 정리 (로컬/원격 DB 공통) */
function ensureAdminAndSessions() {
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
}

/* saveDb(immediate, opts)
   - opts.localOnly : 세션 갱신·만료 정리 같은 비본질 변경 → 로컬 db.json 만 기록
   - opts.user      : 실제로 바뀐 계정명 (원격 재병합 시 로컬 우선 보호) */
function saveDb(immediate, opts) {
  dirty = true;
  if (!opts || !opts.localOnly) {
    remotePending = true;
    if (opts && opts.user) sync.touched.add(String(opts.user));
  }
  if (immediate) { flushDb(); return; }
  if (writeTimer) return;
  writeTimer = setTimeout(() => { writeTimer = null; flushDb(); }, 350);
}

/* 로컬 db.json 기록 */
function writeLocal() {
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

/* 로컬 저장 + 원격 동기화 예약 */
function flushDb() {
  writeLocal();
  if (remotePending) {
    remotePending = false;
    /* 가드 상태에서 새 변경 이벤트가 오면 백오프 대기 대신 곧바로 재로드를 다시 시도 */
    if (sync.initialSyncFailed && sync.timer && !sync.recovering) { clearTimeout(sync.timer); sync.timer = null; sync.failures = 0; }
    scheduleRemoteSync();
  }
}

/* ───────────── 원격 DB (Google Apps Script) ───────────── */
/* GAS 웹앱은 POST 후 302 리다이렉트로 결과를 돌려주므로 redirect: 'follow' 로 추적한다.
   CORS 프리플라이트를 피하려고 Content-Type 은 text/plain 으로 보낸다(GAS 권장). */
async function syncRequest(action, extra) {
  const ctrl = new AbortController();
  const timer = setTimeout(function () { try { ctrl.abort(); } catch (e) { /* ignore */ } }, DB_SYNC_TIMEOUT);
  try {
    const payload = Object.assign({ action: action, secret: sync.secret }, extra || {});
    const res = await fetch(sync.url, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8', 'Accept': 'application/json' },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    const text = await res.text();
    if (!res.ok) throw new Error('HTTP ' + res.status);
    /* 앞에 JSON 하이재킹 방지 접두어가 붙는 경우 방어 */
    const body = String(text || '').replace(/^\uFEFF/, '').trim().replace(/^\)\]\}'\s*/, '');
    if (!body) throw new Error('empty_response');
    let data;
    try { data = JSON.parse(body); } catch (e) { throw new Error('invalid_json'); }
    if (data === null || typeof data !== 'object') throw new Error('invalid_json');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/* 원격에서 받은 db 정규화 ({action:'load'} 응답 또는 db 그대로) */
function normalizeRemoteDb(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const src = (raw.db && typeof raw.db === 'object') ? raw.db : raw;
  if (!src || typeof src !== 'object') return null;
  if (!src.users || typeof src.users !== 'object' || Array.isArray(src.users)) return null;
  return {
    version: 2,
    users: src.users,
    sessions: (src.sessions && typeof src.sessions === 'object' && !Array.isArray(src.sessions)) ? src.sessions : {},
    stats: Object.assign({ logins: 0, registers: 0, saves: 0, startedAt: now() }, src.stats || {}),
    guilds: (src.guilds && typeof src.guilds === 'object' && !Array.isArray(src.guilds)) ? src.guilds : {}
  };
}

function syncErrText(e) {
  if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) return 'timeout';
  return (e && e.message) || 'remote_error';
}

/* 원격 복원 시 로컬만 있던 데이터(동기화 장애 중 가입 등)를 잃지 않도록 병합
   - 같은 계정명은 원격 우선, 로컬에만 있는 계정/세션은 유지, 통계는 큰 값 유지 */
function mergeRemoteDb(remote) {
  const local = db;
  const localUsers = local.users || {};
  const users = Object.assign({}, localUsers);
  Object.keys(remote.users).forEach((k) => { users[k] = remote.users[k]; });
  const sessions = Object.assign({}, local.sessions || {}, remote.sessions || {});
  const stats = Object.assign({ logins: 0, registers: 0, saves: 0 }, local.stats || {});
  ['logins', 'registers', 'saves'].forEach((k) => {
    stats[k] = Math.max(stats[k] || 0, (remote.stats && remote.stats[k]) || 0);
  });
  if (!stats.startedAt) stats.startedAt = (remote.stats && remote.stats.startedAt) || now();
  const localOnly = Object.keys(localUsers).filter((k) => !remote.users[k]);
  const guilds = Object.assign({}, local.guilds || {}, remote.guilds || {});
  return { db: { version: 2, users: users, sessions: sessions, stats: stats, guilds: guilds }, localOnly: localOnly };
}

/* 서버 기동 전: 원격 DB → 없으면 로컬 db.json */
async function syncInit() {
  sync.ready = false;
  if (!sync.enabled) {
    sync.ready = true;
    sync.loadSource = 'local';
    log('원격 DB 동기화: 비활성 (DB_SYNC_URL 미설정)');
    return;
  }
  log('원격 DB 동기화: 활성 →', sync.url, '· 타임아웃', DB_SYNC_TIMEOUT + 'ms');
  let ok = false;
  try {
    const t0 = Date.now();
    const data = await syncRequest('load');
    if (data && data.ok === false) throw new Error(data.error || data.msg || 'remote_error');
    const remote = normalizeRemoteDb(data);
    if (!remote) throw new Error('invalid_db');
    const remoteUsers = Object.keys(remote.users).length;
    const localUsers = Object.keys(db.users).length;
    const merged = mergeRemoteDb(remote);
    db = merged.db;
    /* {ok:true, db:{users:{}}} 처럼 빈 users 응답도 정상적인 원격 초기화로 인정 */
    sync.loadSource = 'remote';
    sync.initialSyncFailed = false;
    ensureAdminAndSessions();
    /* 로컬에만 있던 실제 계정이 있을 때만 원격에 반영 (admin 자동 생성 같은 기동 보정은 올리지 않음) */
    const realLocalOnly = merged.localOnly.filter((k) => !(k === 'admin' && !(db.users.admin && db.users.admin.lastLogin)));
    sync.dirty = realLocalOnly.length > 0;
    void localUsers;
    dirty = true;
    writeLocal();
    sync.lastSyncAt = now();
    sync.lastSyncOk = true;
    sync.lastError = '';
    log('원격 DB 복원 완료 — 원격', remoteUsers, '명 · 로컬만', merged.localOnly.length,
      '명 → 총', Object.keys(db.users).length, '명 ·', (Date.now() - t0) + 'ms');
    ok = true;
  } catch (e) {
    sync.lastSyncAt = now();
    sync.lastSyncOk = false;
    sync.lastError = syncErrText(e);
    sync.loadSource = 'local';
    sync.initialSyncFailed = true;
    log('원격 DB 로드 실패 → 로컬 db.json 사용:', sync.lastError, '· initialSyncFailed 가드 ON (자동 원격 save 차단)');
  }
  sync.ready = true;
  if (!ok) {
    /* 가드: 로컬(불완전할 수 있는) 데이터로 원격을 덮어쓰지 않는다.
       실제 변경 이벤트가 생기면 원격을 다시 load·병합한 뒤에만 save 한다. */
    sync.dirty = false;
  } else if (sync.dirty) {
    /* 원격 복원 직후 생긴 보정(admin 생성 · 로컬만 있는 계정)을 올린다 */
    scheduleRemoteSync(1500);
  }
}

/* 변경 발생 시 디바운스 후 원격 저장 */
function scheduleRemoteSync(wait) {
  if (!sync.enabled) return;
  sync.dirty = true;
  if (!sync.ready) return;
  if (sync.timer) return;
  const ms = (wait == null) ? DB_SYNC_DEBOUNCE : Math.max(0, wait);
  sync.timer = setTimeout(function () { sync.timer = null; pushRemote(); }, ms);
  if (sync.timer.unref) sync.timer.unref();
}

/* 원격 재병합: 기동 후 로컬에서 실제로 바뀐 계정·로컬에만 있는 계정은 로컬 우선, 삭제된 계정은 제외 */
function mergeRecover(remote) {
  const users = Object.assign({}, remote.users);
  Object.keys(db.users).forEach((k) => {
    if (!remote.users[k] || sync.touched.has(k)) users[k] = db.users[k];
  });
  sync.deleted.forEach((k) => { delete users[k]; });
  const sessions = Object.assign({}, remote.sessions || {}, db.sessions || {});
  Object.keys(sessions).forEach((t) => { if (!sessions[t] || !users[sessions[t].username]) delete sessions[t]; });
  const stats = Object.assign({ logins: 0, registers: 0, saves: 0 }, db.stats || {});
  ['logins', 'registers', 'saves'].forEach((k) => {
    stats[k] = Math.max(stats[k] || 0, (remote.stats && remote.stats[k]) || 0);
  });
  const guilds = Object.assign({}, remote.guilds || {}, db.guilds || {});
  return { version: 2, users: users, sessions: sessions, stats: stats, guilds: guilds };
}

/* initialSyncFailed 상태에서 실제 변경이 생겼을 때: 원격을 다시 load → 병합 → 가드 해제 */
function recoverInitialSync() {
  if (!sync.initialSyncFailed) return Promise.resolve(true);
  if (sync.recovering) return sync.recovering;
  sync.recovering = syncRequest('load')
    .then(function (data) {
      if (data && data.ok === false) throw new Error(data.error || data.msg || 'remote_error');
      const remote = normalizeRemoteDb(data);
      if (!remote) throw new Error('invalid_db');
      db = mergeRecover(remote);
      ensureAdminAndSessions();
      dirty = true; writeLocal();
      sync.initialSyncFailed = false;
      sync.loadSource = 'remote';
      sync.lastSyncAt = now(); sync.lastSyncOk = true; sync.lastError = '';
      log('원격 DB 재로드·병합 성공 → initialSyncFailed 가드 해제 (총', Object.keys(db.users).length, '명)');
      return true;
    })
    .catch(function (e) {
      sync.lastSyncAt = now(); sync.lastSyncOk = false; sync.lastError = syncErrText(e);
      log('원격 DB 재로드 실패 — 원격 save 보류(가드 유지):', sync.lastError);
      return false;
    })
    .then(function (ok) { sync.recovering = null; return ok; });
  return sync.recovering;
}

function pushRemote(opts) {
  if (!sync.enabled || !sync.ready) return Promise.resolve(false);
  if (sync.inFlight) { sync.dirty = true; return sync.inFlight; }
  if (!sync.dirty) return Promise.resolve(true);
  if (sync.initialSyncFailed) {
    /* 가드: 원격을 먼저 재로드·병합하는 데 성공해야만 save */
    return recoverInitialSync().then(function (ok) {
      if (!ok) {
        sync.failures++;
        if (sync.failures <= DB_SYNC_MAX_RETRY && !(opts && opts.noRetry)) {
          scheduleRemoteSync(Math.min(30000, 1500 * Math.pow(2, sync.failures)));
        }
        return false;
      }
      sync.failures = 0;
      return pushRemote(opts);
    });
  }
  sync.dirty = false;
  const snapshot = db;
  sync.inFlight = syncRequest('save', { db: snapshot })
    .then(function (data) {
      if (data && data.ok === false) throw new Error(data.error || data.msg || 'remote_error');
      sync.lastSyncAt = now();
      sync.lastSyncOk = true;
      sync.lastError = '';
      sync.failures = 0;
      log('원격 DB 저장 완료 — 유저', Object.keys(snapshot.users).length, '명');
      return true;
    })
    .catch(function (e) {
      sync.lastSyncAt = now();
      sync.lastSyncOk = false;
      sync.lastError = syncErrText(e);
      sync.failures++;
      sync.dirty = true;
      log('원격 DB 저장 실패(' + sync.failures + '):', sync.lastError);
      if (sync.failures <= DB_SYNC_MAX_RETRY) {
        scheduleRemoteSync(Math.min(30000, 1500 * Math.pow(2, sync.failures)));
      }
      return false;
    })
    .then(function (ok) {
      sync.inFlight = null;
      if (ok && sync.dirty) scheduleRemoteSync();
      return ok;
    });
  return sync.inFlight;
}

/* v2.3: 디바운스 없이 즉시 원격 동기화 (비밀번호 변경 등 보안 이벤트) — initialSyncFailed 가드는 pushRemote 가 그대로 적용 */
function syncNow() {
  if (!sync.enabled || !sync.ready) return Promise.resolve(false);
  if (sync.timer) { clearTimeout(sync.timer); sync.timer = null; }
  remotePending = false;
  sync.dirty = true;
  const budget = Math.min(DB_SYNC_TIMEOUT, 8000);
  return Promise.race([
    Promise.resolve(sync.inFlight).then(function () { sync.dirty = true; return pushRemote({ noRetry: false }); }).catch(function () { return false; }),
    new Promise(function (r) { setTimeout(function () { r(false); }, budget); })
  ]).then(function (ok) { return !!ok; });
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
    lastLogin: u.lastLogin || 0,
    pvpWins: (u.pvp && u.pvp.wins) || 0,
    pvpLosses: (u.pvp && u.pvp.losses) || 0
  };
  if (withChars) {
    const slots = [];
    for (let i = 0; i < 3; i++) {
      const c = u.chars && u.chars[i];
      slots.push(c ? {
        name: c.name || '?', level: c.level || 1, jobId: c.jobId || 'apprentice', playtime: c.playtime || 0,
        updatedAt: (u.charUpdated && u.charUpdated[i]) || 0,
        appearance: cleanAppearance(c.appearance), title: cleanTitle(c.titleInfo || null),
        titles: cleanTitles(c.titleList || null)
      } : null);
    }
    out.slots = slots;
    out.slotCount = slots.filter(Boolean).length;
    out.pendingGifts = (u.gifts && u.gifts.length) || 0;
    out.pendingMail = (u.mail && u.mail.length) || 0;
  }
  return out;
}

/* ───────────── 외형 · 칭호 (멀티 동기화용 정화) ───────────── */
const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
const APP_KEYS = {
  skin: 'color', hair: 'id', hairColor: 'color', eyes: 'id', eyeColor: 'color',
  outfit: 'id', outfitColor: 'color', cape: 'id', capeColor: 'color', aura: 'id'
};
function cleanAppearance(a) {
  if (!a || typeof a !== 'object') return null;
  const out = {};
  let n = 0;
  Object.keys(APP_KEYS).forEach((k) => {
    const v = a[k];
    if (typeof v !== 'string') return;
    if (APP_KEYS[k] === 'color') { if (HEX_RE.test(v) || v === 'job') { out[k] = v; n++; } }
    else if (/^[a-z0-9_]{1,24}$/.test(v)) { out[k] = v; n++; }
  });
  return n ? out : null;
}
function cleanTitle(t) {
  if (!t || typeof t !== 'object' || !t.id) return null;
  return {
    id: String(t.id).slice(0, 32),
    name: String(t.name || '').replace(/[\u0000-\u001f<>]/g, '').slice(0, 16),
    icon: String(t.icon || '').slice(0, 8),
    color: HEX_RE.test(String(t.color || '')) ? String(t.color) : '#f5c451',
    tier: String(t.tier || 'normal').slice(0, 12)
  };
}

/* 칭호 최대 3개 (v2.2) */
function cleanTitles(list) {
  if (!Array.isArray(list)) return null;
  const out = list.slice(0, 3).map(cleanTitle).filter(Boolean);
  return out.length ? out : null;
}
/* PvP 스탯 (클라이언트 신고값 → 레벨 기반 상한으로 정화) */
function cleanPvp(v, level) {
  const lv = clamp(parseInt(level, 10) || 1, 1, 100);
  const o = (v && typeof v === 'object') ? v : {};
  return {
    atk: clamp(Number(o.atk) || (20 + lv * 6), 1, 2500 + lv * 900),
    def: clamp(Number(o.def) || (6 + lv * 2), 0, 1500 + lv * 120),
    hpMax: clamp(Number(o.hpMax) || (150 + lv * 40), 50, 6000 + lv * 450),
    crit: clamp(Number(o.crit) || 0.06, 0, 0.6)
  };
}

function authUser(req, body) {
  let tok = '';
  const h = req.headers['authorization'] || '';
  if (h.toLowerCase().startsWith('bearer ')) tok = h.slice(7).trim();
  if (!tok && body && body.token) tok = String(body.token);
  if (!tok) return null;
  const s = db.sessions[tok];
  if (!s) return null;
  if (now() - (s.at || 0) > SESSION_TTL) { delete db.sessions[tok]; saveDb(false, { localOnly: true }); return null; }
  const u = db.users[s.username];
  if (!u) return null;
  return { token: tok, user: u, session: s };
}

function makeSession(user) {
  const t = token();
  db.sessions[t] = { username: user.username, role: user.role || 'user', at: now() };
  user.lastLogin = now();
  saveDb(false, { user: user.username });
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
    locked: !!r.locked,
    duels: r.duels ? r.duels.size : 0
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
    anim: p.anim, dead: !!p.dead, host: !!p.host,
    app: p.app || null, title: p.title || null, titles: p.titles || null,
    pvpWins: p.pvpWins || 0, pvpLosses: p.pvpLosses || 0,
    duel: p.duel ? p.duel.id : null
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
  if (p.duel) endDuel(p.duel, p.duel.a === p ? p.duel.b : p.duel.a, 'forfeit');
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

/* ───────────── GM: 공지 · 선물 · 강퇴 ───────────── */
const ANNOUNCE_REPLAY_MS = 5 * 60 * 1000; // 접속 직후 최근 공지 재전송
let lastAnnounce = null;
function clientsOf(username) { return [...clients].filter((c) => c.user && c.user.username === username); }
function broadcastAll(obj) { let n = 0; clients.forEach((c) => { if (c.ws && c.ws.readyState === 1) { wsSend(c, obj); n++; } }); return n; }
function kickClients(username, reason) {
  let n = 0;
  clientsOf(username).forEach((c) => {
    wsSend(c, { t: 'kicked', reason: reason || 'kick', msg: reason === 'deleted' ? '관리자에 의해 계정이 삭제되었습니다.' : '관리자에 의해 접속이 종료되었습니다.' });
    try { leaveRoom(c, { silent: true }); } catch (e) { /* ignore */ }
    c.user = null; c.guest = true;
    setTimeout(() => { try { c.ws.close(4001, reason || 'kicked'); } catch (e) { /* ignore */ } }, 150);
    n++;
  });
  return n;
}
function revokeSessions(username) {
  let n = 0;
  Object.keys(db.sessions).forEach((k) => { if (db.sessions[k] && db.sessions[k].username === username) { delete db.sessions[k]; n++; } });
  return n;
}
const GIFT_CURRENCIES = ['gold', 'stones', 'shards', 'guildPoints', 'diamonds'];
function cleanGift(body) {
  const g = { id: 'g' + now().toString(36) + crypto.randomBytes(3).toString('hex'), at: now() };
  let any = false;
  GIFT_CURRENCIES.forEach((k) => {
    const v = Math.floor(Number(body[k]) || 0);
    if (v > 0) { g[k] = clamp(v, 0, 1e13); any = true; }
  });
  if (body.items && typeof body.items === 'object') {
    const items = {};
    Object.keys(body.items).slice(0, 30).forEach((id) => {
      const q = Math.floor(Number(body.items[id]) || 0);
      if (/^[a-z0-9_]{1,32}$/.test(id) && q > 0) { items[id] = clamp(q, 1, 1e6); any = true; }
    });
    if (Object.keys(items).length) g.items = items;
  }
  if (Array.isArray(body.titles)) {
    const ts = body.titles.map((x) => String(x)).filter((x) => /^[a-z0-9_]{1,32}$/.test(x)).slice(0, 40);
    if (ts.length) { g.titles = ts; any = true; }
  }
  g.msg = String(body.msg || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 80);
  return any ? g : null;
}

/* ───────────── v2.4 유저 간 선물 ───────────── */
const UGIFT = {
  MIN_LEVEL: parseInt(process.env.GIFT_MIN_LEVEL, 10) || 5,          /* 보내는 캐릭터 최소 레벨 */
  PER_MIN: parseInt(process.env.GIFT_PER_MIN, 10) || 6,              /* 계정당 1분 최대 전송 */
  DAILY_COUNT: parseInt(process.env.GIFT_DAILY_COUNT, 10) || 20,     /* 계정당 하루 최대 전송 */
  DAILY: { gold: 50000000, stones: 20000, shards: 2000, items: 300 }, /* 계정당 하루 최대 전송량 */
  PER_GIFT: { gold: 20000000, stones: 10000, shards: 1000, items: 200 },
  MAILBOX: 100,                                                      /* 받는 사람 선물함 최대 */
  LEDGER_KEEP: 200,
  CURRENCIES: ['gold', 'stones', 'shards'],
  /* 선물 가능한 아이템 (그 외 id 는 unknown_item) */
  ITEMS: ['potion_hp', 'potion_big', 'potion_hp2', 'potion_hp3', 'potion_mp', 'potion_mp2', 'potion_mp3',
    'scroll_protect', 'scroll_restore', 'scroll_luck', 'scroll_awaken',
    'mat_slime', 'mat_goblin', 'mat_forest', 'mat_lava', 'mat_rift',
    'relic_shard', 'relic_core', 'core_frost', 'core_gear', 'core_abyss', 'core_time']
};
const giftTimes = new Map(); /* 계정별 최근 1분 선물 전송 시각 (메모리) */
function kstDay() { const d = new Date(now() + 9 * 3600 * 1000); return d.toISOString().slice(0, 10); }
function isPosInt(v) { return typeof v === 'number' && Number.isInteger(v) && v > 0 && Number.isFinite(v); }
/* 요청 본문 → { gold, stones, shards, items } (잘못된 값은 error) */
function parseUserGift(body) {
  const out = { items: {} };
  let any = false;
  for (const k of UGIFT.CURRENCIES) {
    const v = body[k];
    if (v === undefined || v === null || v === 0 || v === '') continue;
    if (!isPosInt(v)) return { error: 'bad_amount', msg: k + ' 수량은 1 이상의 정수여야 합니다.' };
    if (v > UGIFT.PER_GIFT[k]) return { error: 'over_limit', msg: '한 번에 보낼 수 있는 ' + k + ' 최대치(' + UGIFT.PER_GIFT[k] + ')를 넘었습니다.' };
    out[k] = v; any = true;
  }
  if (body.items !== undefined && body.items !== null) {
    if (typeof body.items !== 'object' || Array.isArray(body.items)) return { error: 'bad_items', msg: '아이템 형식이 올바르지 않습니다.' };
    const ids = Object.keys(body.items);
    if (ids.length > 10) return { error: 'too_many_items', msg: '아이템은 한 번에 10종까지 보낼 수 있습니다.' };
    let total = 0;
    for (const id of ids) {
      if (UGIFT.ITEMS.indexOf(id) < 0) return { error: 'unknown_item', msg: '선물할 수 없는 아이템입니다: ' + String(id).slice(0, 32) };
      const q = body.items[id];
      if (!isPosInt(q)) return { error: 'bad_amount', msg: '아이템 수량은 1 이상의 정수여야 합니다.' };
      out.items[id] = q; total += q; any = true;
    }
    if (total > UGIFT.PER_GIFT.items) return { error: 'over_limit', msg: '한 번에 보낼 수 있는 아이템 수(' + UGIFT.PER_GIFT.items + ')를 넘었습니다.' };
  }
  if (!any) return { error: 'empty_gift', msg: '보낼 재화나 아이템을 입력하세요.' };
  return { gift: out };
}
function giftItemsTotal(g) { return Object.keys(g.items || {}).reduce((a, k) => a + (g.items[k] || 0), 0); }
/* 아이디(대소문자 무시) → 계정 닉네임 → 캐릭터 이름 순으로 받는 사람 찾기 */
function findRecipient(to) {
  const q = String(to || '').trim();
  if (!q || q.length > 32) return { error: 'bad_recipient', msg: '받는 사람 아이디 또는 닉네임을 입력하세요.' };
  const low = q.toLowerCase();
  const byId = Object.values(db.users).find((u) => u && u.username && u.username.toLowerCase() === low);
  if (byId) return { user: byId };
  const byNick = Object.values(db.users).filter((u) => u && (u.nickname || '') === q);
  if (byNick.length === 1) return { user: byNick[0] };
  if (byNick.length > 1) return { error: 'ambiguous_recipient', msg: '같은 닉네임이 여러 명입니다. 아이디로 보내 주세요.' };
  const byChar = Object.values(db.users).filter((u) => u && u.chars && [0, 1, 2].some((i) => u.chars[i] && u.chars[i].name === q));
  if (byChar.length === 1) return { user: byChar[0] };
  if (byChar.length > 1) return { error: 'ambiguous_recipient', msg: '같은 캐릭터 이름이 여러 명입니다. 아이디로 보내 주세요.' };
  return { error: 'unknown_recipient', msg: '존재하지 않는 유저입니다.' };
}
function charBalance(c, k) {
  if (!c) return 0;
  if (k === 'shards') return Math.floor(Number(c.rebirth && c.rebirth.shards) || 0);
  return Math.floor(Number(c[k]) || 0);
}
/* 세이브(캐릭터 데이터)에 증감 적용 — 음수가 되지 않도록 0 하한 */
function applyGiftDelta(c, d, sign) {
  if (!c || typeof c !== 'object') return;
  if (d.gold) c.gold = Math.max(0, (Number(c.gold) || 0) + sign * d.gold);
  if (d.stones) c.stones = Math.max(0, (Number(c.stones) || 0) + sign * d.stones);
  if (d.shards) {
    if (!c.rebirth || typeof c.rebirth !== 'object') c.rebirth = { count: 0, shards: 0, perks: {}, best: 0 };
    c.rebirth.shards = Math.max(0, (Number(c.rebirth.shards) || 0) + sign * d.shards);
  }
  if (d.items) {
    if (!c.items || typeof c.items !== 'object') c.items = {};
    Object.keys(d.items).forEach((id) => {
      const v = Math.max(0, (Number(c.items[id]) || 0) + sign * d.items[id]);
      if (v > 0) c.items[id] = v; else delete c.items[id];
    });
  }
}
/* 선물 원장: 슬롯별 seq + 증감 기록. 클라이언트 세이브의 v6giftSeq 가 낮으면 누락분을 서버가 다시 적용 */
function ledgerOf(u, slot) {
  if (!u.giftLedger || typeof u.giftLedger !== 'object') u.giftLedger = {};
  const k = String(slot);
  if (!u.giftLedger[k] || typeof u.giftLedger[k] !== 'object') u.giftLedger[k] = { seq: 0, deltas: [] };
  return u.giftLedger[k];
}
function ledgerPush(u, slot, delta, sign, ref) {
  const L = ledgerOf(u, slot);
  L.seq++;
  const e = { seq: L.seq, sign: sign, at: now(), ref: ref || '' };
  UGIFT.CURRENCIES.forEach((k) => { if (delta[k]) e[k] = delta[k]; });
  if (delta.items && Object.keys(delta.items).length) e.items = Object.assign({}, delta.items);
  L.deltas.push(e);
  if (L.deltas.length > UGIFT.LEDGER_KEEP) L.deltas = L.deltas.slice(-UGIFT.LEDGER_KEEP);
  const c = u.chars && u.chars[slot];
  if (c) { applyGiftDelta(c, e, sign); c.v6giftSeq = L.seq; }
  return e;
}
function giftDailyOf(u) {
  const day = kstDay();
  if (!u.giftDaily || typeof u.giftDaily !== 'object' || u.giftDaily.day !== day) u.giftDaily = { day: day, count: 0, gold: 0, stones: 0, shards: 0, items: 0 };
  return u.giftDaily;
}
function giftSummary(g) {
  const parts = [];
  if (g.gold) parts.push('골드 ' + g.gold);
  if (g.stones) parts.push('강화석 ' + g.stones);
  if (g.shards) parts.push('시간의 파편 ' + g.shards);
  Object.keys(g.items || {}).forEach((id) => parts.push(id + ' x' + g.items[id]));
  return parts.join(', ');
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

/* ────────────────────────── PvP 결투 (서버 권위) ──────────────────────────
   - 결투장(mode:'pvp') 방에서만 신청 가능 · 1:1
   - HP · 쿨다운 · 사거리 · 승패를 서버가 판정, 결과는 계정 pvp.{wins,losses} 에 저장 */
const PVP = {
  HP_MULT: 2.0,          // 결투 HP = 신고 최대HP(정화) × 2
  DMG_SCALE: 0.32,       // 피해 배율 (결투 시간이 너무 짧지 않도록)
  COUNTDOWN: 3000,       // 시작 카운트다운(ms)
  DURATION: 90000,       // 제한 시간(ms) — 초과 시 HP 비율 판정
  INVITE_TTL: 15000,
  ATK_CD: 300,           // 기본 공격 최소 간격(ms)
  SKILL_MIN_CD: 1500,    // 스킬 최소 쿨다운(ms)
  POTION_CD: 8000,       // 결투 중 포션 쿨다운(ms)
  RANGE_TOL: 90          // 위치 보간 오차 허용(px)
};
let duelSeq = 0;
function duelPublic(d) {
  return {
    id: d.id, state: d.state, startAt: d.startAt, endAt: d.endAt,
    a: { id: d.a.id, name: d.a.name, hp: Math.round(d.hp.a), hpMax: Math.round(d.hpMax.a) },
    b: { id: d.b.id, name: d.b.name, hp: Math.round(d.hp.b), hpMax: Math.round(d.hpMax.b) }
  };
}
function duelSide(d, p) { return d.a === p ? 'a' : d.b === p ? 'b' : null; }
function pvpDamage(att, def, pow, crit) {
  const mit = clamp(def.def / (def.def + 220 + (def.level || 1) * 14), 0, 0.6);
  const v = att.atk * clamp(pow, 0.2, 6) * (0.9 + Math.random() * 0.2) * (crit ? 1.6 : 1) * (1 - mit) * PVP.DMG_SCALE;
  return Math.max(1, Math.round(v));
}
function endDuel(d, winner, reason) {
  if (!d || d.state === 'ended') return;
  d.state = 'ended';
  clearTimeout(d.timer);
  const loser = winner === d.a ? d.b : d.a;
  [d.a, d.b].forEach((pl) => { if (pl.duel === d) pl.duel = null; });
  const rec = (pl, win) => {
    if (!pl || !pl.user || !db.users[pl.user.username]) return null;
    const u = db.users[pl.user.username];
    if (!u.pvp || typeof u.pvp !== 'object') u.pvp = { wins: 0, losses: 0 };
    if (win) u.pvp.wins = (u.pvp.wins || 0) + 1; else u.pvp.losses = (u.pvp.losses || 0) + 1;
    u.pvp.last = now();
    pl.pvpWins = u.pvp.wins; pl.pvpLosses = u.pvp.losses;
    saveDb(false, { user: u.username });
    return { wins: u.pvp.wins, losses: u.pvp.losses };
  };
  const counted = reason !== 'cancel';
  const wRec = counted ? rec(winner, true) : null;
  const lRec = counted ? rec(loser, false) : null;
  const out = {
    t: 'pvpEnd', duelId: d.id, reason: reason,
    winner: winner ? winner.id : null, winnerName: winner ? winner.name : '',
    loser: loser ? loser.id : null, loserName: loser ? loser.name : '',
    hp: { a: Math.round(d.hp.a), b: Math.round(d.hp.b) }
  };
  if (d.room) roomBroadcast(d.room, out);
  if (winner && wRec) wsSend(winner, { t: 'pvpRecord', wins: wRec.wins, losses: wRec.losses });
  if (loser && lRec) wsSend(loser, { t: 'pvpRecord', wins: lRec.wins, losses: lRec.losses });
  if (d.room) { d.room.duels.delete(d.id); roomBroadcast(d.room, { t: 'roomInfo', room: roomState(d.room) }); }
  log('PvP 종료:', d.id, (winner ? winner.name : '-'), '승', reason);
}
function duelTimeout(d) {
  if (d.state !== 'active') return;
  const ra = d.hp.a / d.hpMax.a, rb = d.hp.b / d.hpMax.b;
  endDuel(d, ra >= rb ? d.a : d.b, 'timeout');
}
function handlePvp(p, type, msg) {
  const r = p.room;
  if (type === 'pvpChallenge') {
    if (!r || r.mode !== 'pvp') { wsSend(p, { t: 'err', msg: '결투는 결투장 방에서만 신청할 수 있습니다.', code: 'not_arena' }); return true; }
    const target = r.players.get(String(msg.target || ''));
    if (!target || target === p) { wsSend(p, { t: 'err', msg: '결투 상대를 찾을 수 없습니다.', code: 'no_target' }); return true; }
    if (p.duel || target.duel) { wsSend(p, { t: 'err', msg: '이미 결투 중인 플레이어입니다.', code: 'busy' }); return true; }
    const inv = { id: 'i' + (++duelSeq).toString(36), from: p.id, to: target.id, at: now() };
    p.pvpInvite = inv; target.pvpInvitedBy = inv;
    wsSend(target, { t: 'pvpInvite', inviteId: inv.id, from: p.id, fromName: p.name, level: p.level });
    wsSend(p, { t: 'pvpInviteSent', inviteId: inv.id, to: target.id, toName: target.name });
    return true;
  }
  if (type === 'pvpDecline') {
    const inv = p.pvpInvitedBy;
    if (!inv || !r) return true;
    const from = r.players.get(inv.from);
    p.pvpInvitedBy = null;
    if (from) { from.pvpInvite = null; wsSend(from, { t: 'pvpDeclined', by: p.id, byName: p.name }); }
    return true;
  }
  if (type === 'pvpAccept') {
    const inv = p.pvpInvitedBy;
    if (!r || r.mode !== 'pvp' || !inv || (msg.inviteId && msg.inviteId !== inv.id)) { wsSend(p, { t: 'err', msg: '유효한 결투 신청이 없습니다.', code: 'no_invite' }); return true; }
    if (now() - inv.at > PVP.INVITE_TTL) { p.pvpInvitedBy = null; wsSend(p, { t: 'err', msg: '결투 신청이 만료되었습니다.', code: 'expired' }); return true; }
    const a = r.players.get(inv.from);
    if (!a || a.duel || p.duel || !a.pvpInvite || a.pvpInvite.id !== inv.id) { p.pvpInvitedBy = null; wsSend(p, { t: 'err', msg: '상대가 결투할 수 없는 상태입니다.', code: 'busy' }); return true; }
    a.pvpInvite = null; p.pvpInvitedBy = null;
    const sa = cleanPvp(a.pvp, a.level), sb = cleanPvp(p.pvp, p.level);
    const d = {
      id: 'd' + (++duelSeq).toString(36) + now().toString(36).slice(-4), room: r, a: a, b: p, state: 'active',
      stats: { a: Object.assign({ level: a.level }, sa), b: Object.assign({ level: p.level }, sb) },
      hpMax: { a: sa.hpMax * PVP.HP_MULT, b: sb.hpMax * PVP.HP_MULT },
      hp: { a: sa.hpMax * PVP.HP_MULT, b: sb.hpMax * PVP.HP_MULT },
      lastAtk: { a: 0, b: 0 }, skillCd: { a: {}, b: {} }, potionAt: { a: 0, b: 0 },
      startAt: now() + PVP.COUNTDOWN, endAt: now() + PVP.COUNTDOWN + PVP.DURATION
    };
    a.duel = d; p.duel = d;
    r.duels.set(d.id, d);
    d.timer = setTimeout(() => duelTimeout(d), PVP.COUNTDOWN + PVP.DURATION);
    if (d.timer.unref) d.timer.unref();
    roomBroadcast(r, Object.assign({ t: 'pvpStart', countdown: PVP.COUNTDOWN, duration: PVP.DURATION }, duelPublic(d)));
    log('PvP 시작:', d.id, a.name, 'vs', p.name);
    return true;
  }
  if (type === 'pvpHit') {
    const d = p.duel;
    if (!d || d.state !== 'active' || (msg.duelId && msg.duelId !== d.id)) return true;
    const t = now();
    if (t < d.startAt) return true;
    const side = duelSide(d, p), other = side === 'a' ? 'b' : 'a';
    const target = d[other];
    const kind = msg.kind === 'sk' ? 'sk' : 'atk';
    let pow = 1, range = 140;
    if (kind === 'atk') {
      if (t - d.lastAtk[side] < PVP.ATK_CD) { wsSend(p, { t: 'pvpReject', why: 'cooldown' }); return true; }
      d.lastAtk[side] = t;
      pow = clamp(Number(msg.pow) || 1, 0.5, 1.6);
      range = clamp(Number(msg.range) || 140, 60, 420);
    } else {
      const sid = String(msg.sid || '').slice(0, 32);
      if (!sid) return true;
      const cds = d.skillCd[side];
      const declared = clamp((Number(msg.cd) || 0) * 1000, PVP.SKILL_MIN_CD, 60000);
      const prev = cds[sid];
      if (prev && t - prev.at < prev.cd * 0.9) { wsSend(p, { t: 'pvpReject', why: 'cooldown', sid: sid }); return true; }
      cds[sid] = { at: t, cd: prev ? prev.cd : declared }; /* 결투 중 첫 신고 쿨다운 고정 */
      pow = clamp(Number(msg.pow) || 1, 0.3, 6);
      range = clamp(Number(msg.range) || 260, 60, 560);
    }
    const dist = Math.hypot((p.x || 0) - (target.x || 0), (p.y || 0) - (target.y || 0));
    if (dist > range + PVP.RANGE_TOL) { wsSend(p, { t: 'pvpReject', why: 'range', dist: Math.round(dist) }); return true; }
    const att = d.stats[side], df = d.stats[other];
    const crit = Math.random() < att.crit;
    const dmg = pvpDamage(att, df, pow, crit);
    d.hp[other] = Math.max(0, d.hp[other] - dmg);
    const dir = (target.x || 0) >= (p.x || 0) ? 1 : -1;
    roomBroadcast(r, {
      t: 'pvpHp', duelId: d.id, by: p.id, target: target.id, dmg: dmg, crit: crit, kind: kind,
      hp: Math.round(d.hp[other]), hpMax: Math.round(d.hpMax[other]),
      knock: kind === 'sk' ? 90 : 36, kx: dir
    });
    if (d.hp[other] <= 0) endDuel(d, p, 'ko');
    return true;
  }
  if (type === 'pvpPotion') {
    const d = p.duel;
    if (!d || d.state !== 'active') return true;
    const t = now();
    const side = duelSide(d, p);
    if (t - d.potionAt[side] < PVP.POTION_CD) { wsSend(p, { t: 'pvpReject', why: 'potion_cd' }); return true; }
    d.potionAt[side] = t;
    const pct = clamp(Number(msg.pct) || 0.35, 0.1, 0.6);   /* 결투 중 회복량 상한 60% */
    const heal = Math.round(d.hpMax[side] * pct);
    d.hp[side] = Math.min(d.hpMax[side], d.hp[side] + heal);
    roomBroadcast(r, { t: 'pvpHp', duelId: d.id, by: p.id, target: p.id, heal: heal, hp: Math.round(d.hp[side]), hpMax: Math.round(d.hpMax[side]) });
    return true;
  }
  if (type === 'pvpEnd') {
    const d = p.duel;
    if (!d) return true;
    endDuel(d, d.a === p ? d.b : d.a, 'surrender');
    return true;
  }
  return false;
}

/* ────────────────────────── 파티 (v2.3.0 · 서버 권위) ──────────────────────────
   - 방(room)과 독립: 서로 다른 맵에 있어도 같은 파티 유지 · 파티 HUD 용 상태 1초 주기 전송
   - 초대(partyInvite) → 수락(partyAccept) / 거절(partyDecline) · 탈퇴(partyLeave) · 강퇴(partyKick, 파티장만)
   - 혜택(서버 계산): 같은 맵 파티원 1명당 경험치·골드 +10% (최대 +30%)
                      같은 보스 방 파티원 1명당 보스 피해 +10% · 처치 보상 +15% (partyReward) */
const PARTY = {
  MAX: 4,
  INVITE_TTL: 60000,
  EXP_PER: 0.10, GOLD_PER: 0.10, MAX_BONUS: 0.30,
  BOSS_DMG_PER: 0.10, BOSS_REWARD_PER: 0.15,
  TICK: 1000
};
const parties = new Map();
let partySeq = 0;
function cleanMap(v) {
  const o = (v && typeof v === 'object') ? v : {};
  const id = String(o.id || 'lobby').replace(/[^a-z0-9_:-]/gi, '').slice(0, 32) || 'lobby';
  const kind = ['lobby', 'hunt', 'boss', 'tower', 'raid', 'pvp', 'tutorial', 'multi'].indexOf(o.kind) >= 0 ? o.kind : 'lobby';
  const name = String(o.name || (kind === 'lobby' ? '마을' : id)).replace(/[\u0000-\u001f<>]/g, '').slice(0, 24);
  return { id: id, kind: kind, name: name };
}
function mapOf(p) {
  if (p.room) {
    const r = p.room;
    return { id: r.mode === 'boss' ? 'boss:' + (r.bossId || '') : r.mode === 'pvp' ? 'pvp' : 'hunt:' + (r.zoneId || ''), kind: r.mode === 'boss' ? 'boss' : r.mode === 'pvp' ? 'pvp' : 'hunt', name: r.mode === 'boss' ? (r.bossName || '보스') : (r.zoneName || '사냥터'), room: r.code };
  }
  const m = p.map || { id: 'lobby', kind: 'lobby', name: '마을' };
  return { id: m.id, kind: m.kind, name: m.name, room: null };
}
function sameMapKey(m) { return (!m || m.kind === 'lobby' || m.kind === 'tutorial') ? '' : (m.room ? 'room:' + m.room : m.id); }
function partyMemberInfo(pt, m) {
  const mp = mapOf(m);
  return {
    id: m.id, name: m.name, level: m.level, jobId: m.jobId, guest: !!m.guest,
    username: m.user ? m.user.username : null,
    hp: Math.round(m.hp || 0), hpMax: Math.round(m.hpMax || 1), dead: !!m.dead,
    map: mp.id, mapName: mp.name, mapKind: mp.kind, room: mp.room,
    leader: pt.leader === m, online: !!(m.ws && m.ws.readyState === 1)
  };
}
function partyBonusFor(pt, p) {
  const key = sameMapKey(mapOf(p));
  let same = 0, bossMates = 0;
  pt.members.forEach((m) => {
    if (m === p) return;
    if (key && sameMapKey(mapOf(m)) === key) same++;
    if (p.room && m.room === p.room && p.room.mode === 'boss') bossMates++;
  });
  return {
    sameMap: same,
    exp: Math.min(PARTY.MAX_BONUS, PARTY.EXP_PER * same),
    gold: Math.min(PARTY.MAX_BONUS, PARTY.GOLD_PER * same),
    bossDmg: PARTY.BOSS_DMG_PER * bossMates,
    bossReward: PARTY.BOSS_REWARD_PER * bossMates
  };
}
function partyState(pt, p) {
  return {
    t: 'party', id: pt.id, leader: pt.leader ? pt.leader.id : null, max: PARTY.MAX,
    members: [...pt.members].map((m) => partyMemberInfo(pt, m)),
    bonus: partyBonusFor(pt, p), you: p.id
  };
}
function partyBroadcast(pt) { pt.members.forEach((m) => wsSend(m, partyState(pt, m))); }
function partyCreate(leader) {
  const pt = { id: 'pt' + (++partySeq).toString(36) + now().toString(36).slice(-4), leader: leader, members: new Set([leader]), createdAt: now() };
  parties.set(pt.id, pt);
  leader.party = pt;
  return pt;
}
function partyRemove(p, reason) {
  const pt = p.party;
  if (!pt) return;
  pt.members.delete(p);
  p.party = null;
  if (pt.leader === p) pt.leader = pt.members.values().next().value || null;
  pt.members.forEach((m) => wsSend(m, { t: 'partyNote', reason: reason, id: p.id, name: p.name, leader: pt.leader ? pt.leader.id : null }));
  if (pt.members.size <= 1) {
    pt.members.forEach((m) => { m.party = null; wsSend(m, { t: 'partyDisband', reason: 'alone' }); });
    pt.members.clear();
    parties.delete(pt.id);
    log('파티 해산:', pt.id);
  } else partyBroadcast(pt);
}
function findClient(target, self) {
  const t = String(target || '').slice(0, 24);
  if (!t) return null;
  for (const c of clients) { if (c !== self && c.id === t) return c; }
  const low = t.toLowerCase();
  for (const c of clients) { if (c !== self && ((c.name || '').toLowerCase() === low || (c.user && c.user.username.toLowerCase() === low))) return c; }
  return null;
}
function onlineList(self) {
  const out = [];
  clients.forEach((c) => {
    if (c === self || !c.ws || c.ws.readyState !== 1 || !c.authed) return;
    const mp = mapOf(c);
    out.push({ id: c.id, name: c.name, level: c.level, jobId: c.jobId, guest: !!c.guest, map: mp.id, mapName: mp.name, inParty: !!c.party, sameParty: !!(c.party && c.party === self.party) });
  });
  return out.slice(0, 60);
}
function handleParty(p, type, msg) {
  if (type === 'presence') {
    p.map = cleanMap(msg.map);
    if (!p.room) {
      if (msg.hp != null) p.hp = Math.max(0, Number(msg.hp) || 0);
      if (msg.hpMax != null) p.hpMax = Math.max(1, Number(msg.hpMax) || 1);
      p.dead = !!msg.dead;
    }
    if (msg.level) p.level = clamp(parseInt(msg.level, 10) || 1, 1, MAX_WS_LEVEL);
    if (msg.jobId) p.jobId = String(msg.jobId).slice(0, 24);
    p.lastPresence = now();
    return true;
  }
  if (type === 'onlineList') { wsSend(p, { t: 'online', players: onlineList(p) }); return true; }
  if (type === 'partyState') { if (p.party) wsSend(p, partyState(p.party, p)); else wsSend(p, { t: 'party', id: null, members: [], bonus: null, you: p.id }); return true; }
  if (type === 'partyInvite') {
    const target = findClient(msg.target, p);
    if (!target || !target.authed) { wsSend(p, { t: 'err', msg: '초대할 플레이어를 찾을 수 없습니다.', code: 'no_target' }); return true; }
    if (target.party && target.party === p.party) { wsSend(p, { t: 'err', msg: '이미 같은 파티입니다.', code: 'same_party' }); return true; }
    if (target.party) { wsSend(p, { t: 'err', msg: target.name + ' 님은 이미 다른 파티에 있습니다.', code: 'in_party' }); return true; }
    if (p.party && p.party.leader !== p) { wsSend(p, { t: 'err', msg: '파티장만 초대할 수 있습니다.', code: 'not_leader' }); return true; }
    const pt = p.party || partyCreate(p);
    if (pt.members.size >= PARTY.MAX) { wsSend(p, { t: 'err', msg: '파티가 가득 찼습니다. (최대 ' + PARTY.MAX + '명)', code: 'party_full' }); return true; }
    if (!target.partyInvites) target.partyInvites = new Map();
    target.partyInvites.set(pt.id, { from: p.id, at: now() });
    wsSend(target, { t: 'partyInvite', partyId: pt.id, from: p.id, fromName: p.name, level: p.level, size: pt.members.size, ttl: PARTY.INVITE_TTL });
    wsSend(p, { t: 'partyInviteSent', partyId: pt.id, to: target.id, toName: target.name });
    partyBroadcast(pt);
    return true;
  }
  if (type === 'partyAccept' || type === 'partyDecline') {
    const pid = String(msg.partyId || '').slice(0, 32);
    const inv = p.partyInvites && p.partyInvites.get(pid);
    const pt = parties.get(pid);
    if (p.partyInvites) p.partyInvites.delete(pid);
    if (type === 'partyDecline') {
      const from = inv && [...clients].find((c) => c.id === inv.from);
      if (from) wsSend(from, { t: 'partyDeclined', by: p.id, byName: p.name });
      return true;
    }
    if (!inv || !pt) { wsSend(p, { t: 'err', msg: '유효한 파티 초대가 없습니다.', code: 'no_invite' }); return true; }
    if (now() - inv.at > PARTY.INVITE_TTL) { wsSend(p, { t: 'err', msg: '파티 초대가 만료되었습니다.', code: 'expired' }); return true; }
    if (pt.members.size >= PARTY.MAX) { wsSend(p, { t: 'err', msg: '파티가 가득 찼습니다.', code: 'party_full' }); return true; }
    if (p.party && p.party !== pt) partyRemove(p, 'leave');
    pt.members.add(p);
    p.party = pt;
    pt.members.forEach((m) => { if (m !== p) wsSend(m, { t: 'partyNote', reason: 'join', id: p.id, name: p.name }); });
    partyBroadcast(pt);
    log('파티 가입:', pt.id, p.name, '(' + pt.members.size + '/' + PARTY.MAX + ')');
    return true;
  }
  if (type === 'partyLeave') {
    if (!p.party) return true;
    partyRemove(p, 'leave');
    wsSend(p, { t: 'party', id: null, members: [], bonus: null, you: p.id, left: true });
    return true;
  }
  if (type === 'partyKick') {
    const pt = p.party;
    if (!pt) return true;
    if (pt.leader !== p) { wsSend(p, { t: 'err', msg: '파티장만 강퇴할 수 있습니다.', code: 'not_leader' }); return true; }
    const target = [...pt.members].find((m) => m.id === String(msg.target || ''));
    if (!target || target === p) { wsSend(p, { t: 'err', msg: '강퇴할 파티원을 찾을 수 없습니다.', code: 'no_target' }); return true; }
    partyRemove(target, 'kick');
    wsSend(target, { t: 'partyKicked', by: p.id, byName: p.name });
    wsSend(target, { t: 'party', id: null, members: [], bonus: null, you: target.id, kicked: true });
    return true;
  }
  return false;
}
/* 파티 HUD 상태 1초 주기 */
setInterval(() => { parties.forEach((pt) => { if (pt.members.size) partyBroadcast(pt); }); }, PARTY.TICK).unref?.();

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
      p.level = clamp(parseInt(msg.level, 10) || 1, 1, MAX_WS_LEVEL);
      p.jobId = String(msg.jobId || 'apprentice').slice(0, 24);
      p.weapon = String(msg.weapon || 'wooden_club').slice(0, 32);
      p.weaponLv = clamp(parseInt(msg.weaponLv, 10) || 0, 0, 99);
      p.weaponTr = clamp(parseInt(msg.weaponTr, 10) || 0, 0, 5);
      p.x = 950; p.y = 575; p.hp = 100; p.hpMax = 100; p.mp = 50; p.mpMax = 50; p.anim = 'idle';
      p.guest = false;
      p.app = cleanAppearance(msg.app);
      p.title = cleanTitle(msg.title);
      p.titles = cleanTitles(msg.titles);
      p.pvp = cleanPvp(msg.pvp, p.level);
      p.pvpWins = (user.pvp && user.pvp.wins) || 0;
      p.pvpLosses = (user.pvp && user.pvp.losses) || 0;
      p.authed = true;
      wsSend(p, { t: 'authOk', id: p.id, user: publicUser(user), serverTime: now() });
      wsSend(p, { t: 'rooms', rooms: [...rooms.values()].map(roomSummary) });
      if (lastAnnounce && now() - lastAnnounce.at < ANNOUNCE_REPLAY_MS) wsSend(p, Object.assign({ replay: true }, lastAnnounce));
      if (user.gifts && user.gifts.length) wsSend(p, { t: 'gift', count: user.gifts.length });
      if (user.mail && user.mail.length) wsSend(p, { t: 'userGift', pending: user.mail.length, replay: true });
      log('WS 접속:', p.name, '(' + user.username + ')', p.id);
      return;
    }
    /* 토큰 없이도 게스트 참여 허용 (읽기 전용 아님 — 이름만 다름) */
    p.guest = true;
    p.name = String(msg.name || '게스트').slice(0, 12);
    p.level = clamp(parseInt(msg.level, 10) || 1, 1, MAX_WS_LEVEL);
    p.jobId = String(msg.jobId || 'apprentice').slice(0, 24);
    p.weapon = String(msg.weapon || 'wooden_club').slice(0, 32);
    p.weaponLv = clamp(parseInt(msg.weaponLv, 10) || 0, 0, 99);
    p.weaponTr = 0;
    p.x = 950; p.y = 575; p.hp = 100; p.hpMax = 100; p.mp = 50; p.mpMax = 50; p.anim = 'idle';
    p.app = cleanAppearance(msg.app);
    p.title = cleanTitle(msg.title);
    p.titles = cleanTitles(msg.titles);
    p.pvp = cleanPvp(msg.pvp, p.level);
    p.authed = true;
    wsSend(p, { t: 'authOk', id: p.id, guest: true, serverTime: now() });
    wsSend(p, { t: 'rooms', rooms: [...rooms.values()].map(roomSummary) });
    if (lastAnnounce && now() - lastAnnounce.at < ANNOUNCE_REPLAY_MS) wsSend(p, Object.assign({ replay: true }, lastAnnounce));
    return;
  }

  if (type === 'rooms') {
    wsSend(p, { t: 'rooms', rooms: [...rooms.values()].map(roomSummary) });
    return;
  }

  if (type === 'presence' || type === 'onlineList' || type.indexOf('party') === 0) { handleParty(p, type, msg); return; }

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
    const mode = msg.mode === 'boss' ? 'boss' : msg.mode === 'pvp' ? 'pvp' : 'hunt';
    const r = {
      code: newCode(),
      name: String(msg.name || (p.name + '의 방')).slice(0, 24) || '방',
      mode: mode,
      zoneId: mode === 'hunt' ? String(msg.zoneId || 'slime').slice(0, 24) : mode === 'pvp' ? 'arena' : null,
      zoneName: mode === 'hunt' ? String(msg.zoneName || msg.zoneId || '사냥터').slice(0, 24) : mode === 'pvp' ? '시간의 결투장' : null,
      bossId: mode === 'boss' ? String(msg.bossId || 'slimeking').slice(0, 24) : null,
      bossName: mode === 'boss' ? String(msg.bossName || msg.bossId || '보스').slice(0, 24) : null,
      max: clamp(parseInt(msg.max, 10) || MAX_PLAYERS, MIN_PLAYERS, MAX_PLAYERS),
      hostId: p.id, hostName: p.name,
      players: new Map(),
      boss: null,
      mobs: {},
      chat: [],
      duels: new Map(),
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
    const mode = msg.mode === 'boss' ? 'boss' : msg.mode === 'pvp' ? 'pvp' : null;
    for (const cand of rooms.values()) {
      if (cand.players.size < cand.max && (!mode || cand.mode === mode) && (mode === 'pvp' || cand.mode !== 'pvp')) { r = cand; break; }
    }
    if (!r && mode === 'pvp') { handleMessage(p, { t: 'create', mode: 'pvp', name: '시간의 결투장', max: 8 }); return; }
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

  if (type.indexOf('pvp') === 0) { handlePvp(p, type, msg); return; }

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
    let dmg = clamp(Number(msg.dmg) || 0, 0, 1e9);
    if (!dmg) return;
    /* v2.3 파티 보스 협력: 같은 방에 있는 파티원 1명당 피해 +10% (서버 계산) */
    let coop = 0;
    if (p.party) p.party.members.forEach((m) => { if (m !== p && m.room === r) coop++; });
    if (coop) dmg = Math.round(dmg * (1 + PARTY.BOSS_DMG_PER * coop));
    r.boss.hp = Math.max(0, r.boss.hp - dmg);
    const dead = r.boss.hp <= 0;
    if (dead) r.boss.dead = true;
    const out = {
      t: 'boss', hp: r.boss.hp, maxHp: r.boss.maxHp, dmg: dmg,
      by: p.id, byName: p.name, dead: !!r.boss.dead, x: Math.round(p.x), y: Math.round(p.y), coop: coop
    };
    r.players.forEach((pl) => wsSend(pl, out));
    if (dead) {
      log('보스 처치:', r.bossId, 'room', r.code);
      /* 파티 협력 보상: 같은 방 파티원 수에 비례 */
      r.players.forEach((pl) => {
        if (!pl.party) return;
        let mates = 0;
        pl.party.members.forEach((m) => { if (m !== pl && m.room === r) mates++; });
        if (mates) wsSend(pl, { t: 'partyReward', kind: 'boss', bossId: r.bossId, mates: mates, mult: Math.round(PARTY.BOSS_REWARD_PER * mates * 100) / 100 });
      });
    }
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
    if (msg.level) p.level = clamp(parseInt(msg.level, 10) || 1, 1, MAX_WS_LEVEL);
    if (msg.jobId) p.jobId = String(msg.jobId).slice(0, 24);
    if (msg.name) p.name = String(msg.name).slice(0, 12);
    if (msg.weapon) p.weapon = String(msg.weapon).slice(0, 32);
    if (msg.weaponLv != null) p.weaponLv = clamp(parseInt(msg.weaponLv, 10) || 0, 0, 99);
    if (msg.weaponTr != null) p.weaponTr = clamp(parseInt(msg.weaponTr, 10) || 0, 0, 5);
    if (msg.app !== undefined) p.app = cleanAppearance(msg.app);
    if (msg.title !== undefined) p.title = cleanTitle(msg.title);
    if (msg.titles !== undefined) p.titles = cleanTitles(msg.titles);
    if (msg.pvp !== undefined) p.pvp = cleanPvp(msg.pvp, p.level);
    if (p.room) roomBroadcast(p.room, { t: 'player', player: playerInfo(p) }, p.id);
    return;
  }
}

/* ────────────────────────── 길드(클랜) 레지스트리 ────────────────────────── */
const NPC_GUILDS = [
  { id: 'npc_steel', name: '강철 몽둥이단', tag: 'STEEL', emblem: '🛡️', level: 5, members: 4, desc: '몽둥이는 강철처럼. 두드리고, 또 두드린다.', npc: true },
  { id: 'npc_moon', name: '달빛 사냥꾼', tag: 'MOON', emblem: '🌙', level: 3, members: 3, desc: '달이 뜨면 사냥을 시작한다. 낮에는 잔다.', npc: true },
  { id: 'npc_slime', name: '느긋한 슬라임', tag: 'SLIME', emblem: '🟢', level: 1, members: 2, desc: '우리는 싸우지 않는다. 우리는 젤리를 먹는다.', npc: true },
  { id: 'npc_chrono', name: '크로노 감시자', tag: 'CHRN', emblem: '⏳', level: 9, members: 3, desc: '시간은 흐르고, 우리는 본다. 주로 야근을.', npc: true }
];
const GUILD_NAME_RE = /^[\s\S]{2,14}$/;
const GUILD_TAG_RE = /^[A-Za-z0-9가-힣]{2,5}$/;
function cleanGuild(b) {
  if (!b || typeof b !== 'object') return null;
  const id = String(b.id || '').trim();
  const name = String(b.name || '').replace(/[\u0000-\u001f<>]/g, '').trim();
  const tag = String(b.tag || '').trim();
  if (!/^g_[a-z0-9]{3,20}$/.test(id) || !GUILD_NAME_RE.test(name) || (tag && !GUILD_TAG_RE.test(tag))) return null;
  return {
    id: id, name: name, tag: tag.toUpperCase(),
    emblem: String(b.emblem || '🪵').slice(0, 4),
    desc: String(b.desc || '').replace(/[\u0000-\u001f<>]/g, ' ').slice(0, 60),
    level: clamp(parseInt(b.level, 10) || 1, 1, 10),
    xp: clamp(parseInt(b.xp, 10) || 0, 0, 1e7)
  };
}
/* v2.3: 길드별 실제 가입 멤버 — 계정(u.guild) · 유저 길드 g.members · (구 세이브) 캐릭터 세이브의 guild.id 를 통합 */
const GUILD_ROLE = { leader: '길드장', officer: '부길드장', member: '길드원' };
function guildExists(id) { return !!(db.guilds[id] || NPC_GUILDS.find((x) => x.id === id)); }
function userGuildId(u) {
  if (u.guild && typeof u.guild === 'object') return u.guild.id || null; /* 명시적 탈퇴는 { id:null } */
  /* 구 세이브 호환: 서버 기록이 없으면 가장 최근 캐릭터 세이브의 길드 */
  let best = null, bestAt = -1;
  for (let i = 0; i < 3; i++) {
    const c = u.chars && u.chars[i];
    if (!c || !c.guild || !c.guild.id) continue;
    const at = (u.charUpdated && u.charUpdated[i]) || 0;
    if (at > bestAt) { best = c.guild.id; bestAt = at; }
  }
  return best;
}
function guildMemberIndex() {
  const idx = {};
  const add = (gid, uname) => { if (!gid || !db.users[uname]) return; (idx[gid] = idx[gid] || new Set()).add(uname); };
  Object.keys(db.users).forEach((un) => { const gid = userGuildId(db.users[un]); if (gid) add(gid, un); });
  Object.keys(db.guilds || {}).forEach((gid) => {
    const g = db.guilds[gid];
    Object.keys((g && g.members) || {}).forEach((un) => {
      const u = db.users[un];
      if (!u) return;
      const ug = userGuildId(u);
      if (!ug || ug === gid) add(gid, un); /* 다른 길드로 옮긴 계정은 제외 */
    });
  });
  return idx;
}
function memberChar(u, gid) {
  let best = null, bestAt = -1, any = null, anyAt = -1;
  for (let i = 0; i < 3; i++) {
    const c = u.chars && u.chars[i];
    if (!c) continue;
    const at = (u.charUpdated && u.charUpdated[i]) || 0;
    if (c.guild && c.guild.id === gid && at > bestAt) { best = c; bestAt = at; }
    if (at > anyAt) { any = c; anyAt = at; }
  }
  return best || any;
}
function guildMembers(gid, idx) {
  idx = idx || guildMemberIndex();
  const g = db.guilds[gid];
  const set = idx[gid] || new Set();
  const live = {};
  clients.forEach((c) => { if (c.user && c.ws && c.ws.readyState === 1) live[c.user.username] = c; });
  const list = [...set].map((un) => {
    const u = db.users[un];
    const ch = memberChar(u, gid);
    const role = (g && g.owner === un) ? 'leader' : ((u.guild && u.guild.id === gid && GUILD_ROLE[u.guild.role] && u.guild.role !== 'leader') ? u.guild.role : 'member');
    const contrib = Math.max(
      Math.floor(Number(u.guild && u.guild.id === gid ? u.guild.contrib : 0) || 0),
      Math.floor(Number(ch && ch.guild && ch.guild.id === gid ? (ch.guild.contrib || ch.guild.points) : 0) || 0)
    );
    const c = live[un];
    const mp = c ? mapOf(c) : null;
    return {
      username: un,
      nickname: (ch && ch.name) || u.nickname || un,
      accountNick: u.nickname || un,
      level: c ? c.level : ((ch && ch.level) || 1),
      jobId: (c && c.jobId) || (ch && ch.jobId) || 'apprentice',
      role: role, roleName: GUILD_ROLE[role],
      contribution: contrib,
      online: !!c,
      map: mp ? mp.name : null,
      joinedAt: (u.guild && u.guild.id === gid && u.guild.joinedAt) || (g && g.members && g.members[un]) || 0,
      lastLogin: u.lastLogin || 0
    };
  });
  list.sort((a, b) => ((b.role === 'leader') - (a.role === 'leader')) || ((b.online ? 1 : 0) - (a.online ? 1 : 0)) || (b.contribution - a.contribution) || (b.level - a.level));
  return list;
}
function setUserGuild(u, gid, role) {
  if (!u) return;
  const prev = u.guild && u.guild.id === gid ? u.guild : null;
  if (!gid) { u.guild = { id: null, leftAt: now() }; return; }
  u.guild = { id: gid, role: role || (prev && prev.role) || 'member', joinedAt: (prev && prev.joinedAt) || now(), contrib: (prev && prev.contrib) || 0 };
}
function guildPublic(g, idx) {
  const n = idx ? ((idx[g.id] && idx[g.id].size) || 0) : Object.keys(g.members || {}).length;
  return {
    id: g.id, name: g.name, tag: g.tag || '', emblem: g.emblem || '🪵', desc: g.desc || '',
    level: g.level || 1, xp: g.xp || 0, members: n,
    owner: g.owner || '', npc: false
  };
}
function guildList() {
  const idx = guildMemberIndex();
  const user = Object.keys(db.guilds || {}).map((k) => guildPublic(db.guilds[k], idx));
  return NPC_GUILDS.map((g) => Object.assign({}, g, { members: (idx[g.id] && idx[g.id].size) || 0 })).concat(user).sort((a, b) => (b.level - a.level) || (b.members - a.members));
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
      rooms: rooms.size, players: clients.size, dataDir: DATA_DIR,
      syncEnabled: !!sync.enabled,
      lastSyncAt: sync.lastSyncAt ? new Date(sync.lastSyncAt).toISOString() : null,
      lastSyncOk: (sync.lastSyncOk === null ? null : !!sync.lastSyncOk),
      syncSource: sync.loadSource,
      initialSyncFailed: !!sync.initialSyncFailed,
      syncTimeout: DB_SYNC_TIMEOUT,
      lastSyncError: sync.lastError || null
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
    saveDb(false, { user: username });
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
    if (a) { delete db.sessions[a.token]; saveDb(false, { user: a.user.username }); }
    return send(res, 200, { ok: true });
  }

  if (seg === '/api/me' && req.method === 'GET') {
    const a = authUser(req, null);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    a.session.at = now(); saveDb(false, { localOnly: true }); /* 세션 갱신은 로컬만 */
    return send(res, 200, { ok: true, user: publicUser(a.user, true) });
  }

  /* ── v2.3 비밀번호 변경: 현재 비밀번호 검증 → 기존 해시 규칙으로 재해시 → 모든 세션 폐기 + 새 토큰 → 원격 즉시 동기화 ── */
  if ((seg === '/api/auth/change-password' || seg === '/api/change-password') && req.method === 'POST') {
    const body = await readBody(req);
    const ip = ipOf(req);
    if (!rateLimit(ip, 'chpw', 12, 60000)) return send(res, 429, { ok: false, error: 'too_many_requests', msg: '잠시 후 다시 시도하세요.' });
    const a = authUser(req, body);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    const cur = String(body.currentPasswordHash || (body.currentPassword ? sha256(body.currentPassword) : '')).toLowerCase();
    const next = String(body.newPasswordHash || (body.newPassword ? sha256(body.newPassword) : '')).toLowerCase();
    if (!cur || a.user.hash !== cur) return send(res, 403, { ok: false, error: 'wrong_password', msg: '현재 비밀번호가 올바르지 않습니다.' });
    if (!/^[a-f0-9]{64}$/.test(next)) return send(res, 400, { ok: false, error: 'bad_password', msg: '새 비밀번호는 4자 이상이어야 합니다.' });
    if (next === cur) return send(res, 400, { ok: false, error: 'same_password', msg: '현재 비밀번호와 다른 비밀번호를 입력하세요.' });
    const u = a.user;
    u.hash = next;
    u.passwordChangedAt = now();
    const revoked = revokeSessions(u.username);   /* 이전 토큰(현재 토큰 포함) 무효화 */
    const tok = makeSession(u);                     /* 새 토큰 발급 */
    saveDb(true, { user: u.username });
    const synced = await syncNow();
    log('비밀번호 변경:', u.username, '/ 세션 폐기', revoked, '/ 원격 동기화', synced);
    return send(res, 200, { ok: true, token: tok, user: publicUser(u, true), revokedSessions: revoked, changedAt: u.passwordChangedAt, synced: synced, syncEnabled: !!sync.enabled });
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
    /* v2.3: 길드 가입 상태를 서버가 관리 — 이 캐릭터의 길드 변화(가입/이동/탈퇴)를 계정 멤버십에 반영 */
    try {
      const prevChar = a.user.chars[slot];
      const prevGid = prevChar && prevChar.guild && prevChar.guild.id;
      const nextGid = data && data.guild && typeof data.guild === 'object' ? String(data.guild.id || '').slice(0, 40) : null;
      const curGid = a.user.guild && typeof a.user.guild === 'object' ? a.user.guild.id : undefined;
      if (nextGid && guildExists(nextGid)) {
        if (curGid !== nextGid) setUserGuild(a.user, nextGid, db.guilds[nextGid] && db.guilds[nextGid].owner === a.user.username ? 'leader' : 'member');
        if (db.guilds[nextGid]) { const gm = db.guilds[nextGid].members || (db.guilds[nextGid].members = {}); if (!gm[a.user.username]) gm[a.user.username] = now(); }
        const cb = Math.floor(Number(data.guild.contrib) || 0);
        if (cb > 0 && a.user.guild) a.user.guild.contrib = clamp(Math.max(a.user.guild.contrib || 0, cb), 0, 1e9);
      } else if (!nextGid && prevGid && curGid === prevGid && data !== undefined) {
        setUserGuild(a.user, null);
        if (db.guilds[prevGid] && db.guilds[prevGid].members) delete db.guilds[prevGid].members[a.user.username];
      }
    } catch (e) { /* 길드 동기화 실패는 세이브를 막지 않음 */ }
    /* v2.4: 선물 원장 보정 — 선물 차감/수령 이전 상태로 만들어진 늦은 세이브가 도착하면 누락분을 다시 적용 */
    let giftAdjust = null;
    try {
      if (data === null) { if (a.user.giftLedger) delete a.user.giftLedger[String(slot)]; }
      else if (a.user.giftLedger && a.user.giftLedger[String(slot)]) {
        const L = a.user.giftLedger[String(slot)];
        const inSeq = Number.isInteger(data.v6giftSeq) ? data.v6giftSeq : 0;
        if (inSeq < L.seq) {
          giftAdjust = L.deltas.filter((d) => d.seq > inSeq);
          giftAdjust.forEach((d) => applyGiftDelta(data, d, d.sign));
          data.v6giftSeq = L.seq;
        } else if (inSeq > L.seq) data.v6giftSeq = L.seq;
      }
    } catch (e) { giftAdjust = null; }
    a.user.chars[slot] = data === null ? null : data;
    a.user.charUpdated[slot] = now();
    if (a.user.nickname !== data.name && data.name) { /* 닉네임은 캐릭터 이름을 따라가지 않음 */ }
    db.stats.saves++;
    saveDb(false, { user: a.user.username });
    return send(res, 200, { ok: true, slot: slot, savedAt: a.user.charUpdated[slot], size: data ? JSON.stringify(data).length : 0, deleted: data === null, giftSeq: data ? (data.v6giftSeq || 0) : 0, giftAdjust: giftAdjust && giftAdjust.length ? giftAdjust : undefined });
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

  /* ── PvP 랭킹 ── */
  if (seg === '/api/pvp/rank' && req.method === 'GET') {
    const list = Object.values(db.users)
      .filter((u) => u.pvp && ((u.pvp.wins || 0) + (u.pvp.losses || 0)) > 0)
      .map((u) => ({ username: u.username, nickname: u.nickname || u.username, wins: u.pvp.wins || 0, losses: u.pvp.losses || 0 }))
      .sort((a, b) => (b.wins - a.wins) || (a.losses - b.losses))
      .slice(0, 20);
    return send(res, 200, { ok: true, rank: list });
  }

  /* ── 길드(클랜) 검색 · 등록 · 가입 ── */
  if ((seg === '/api/guilds/members' || (seg === '/api/guilds' && url.searchParams.get('id'))) && req.method === 'GET') {
    const gid = String(url.searchParams.get('id') || '').slice(0, 40);
    const all = guildList();
    const g = all.find((x) => x.id === gid);
    if (!g) return send(res, 404, { ok: false, error: 'no_guild', msg: '존재하지 않는 길드입니다.' });
    const members = guildMembers(gid);
    g.members = members.length;
    return send(res, 200, { ok: true, guild: g, members: members, count: members.length, online: members.filter((m) => m.online).length });
  }
  if (seg === '/api/guilds' && req.method === 'GET') {
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 20);
    const all = guildList();
    const hit = q ? all.filter((g) => g.name.toLowerCase().indexOf(q) >= 0 || (g.tag || '').toLowerCase().indexOf(q) >= 0) : all;
    return send(res, 200, { ok: true, q: q, total: all.length, guilds: hit.slice(0, 30) });
  }
  if (seg === '/api/guilds' && req.method === 'POST') {
    const body = await readBody(req);
    const a = authUser(req, body);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    const g = cleanGuild(body);
    if (!g) return send(res, 400, { ok: false, error: 'bad_guild', msg: '길드 이름(2~14자)·태그(2~5자, 영문/숫자/한글)를 확인하세요.' });
    const prev = db.guilds[g.id];
    if (prev && prev.owner && prev.owner !== a.user.username && a.user.role !== 'admin') return send(res, 403, { ok: false, error: 'forbidden', msg: '길드 소유자만 수정할 수 있습니다.' });
    const dup = guildList().find((x) => x.id !== g.id && (x.name.toLowerCase() === g.name.toLowerCase() || (g.tag && (x.tag || '').toLowerCase() === g.tag.toLowerCase())));
    if (dup) return send(res, 409, { ok: false, error: 'duplicate', msg: dup.name.toLowerCase() === g.name.toLowerCase() ? '이미 있는 길드 이름입니다.' : '이미 사용 중인 태그입니다.' });
    const members = (prev && prev.members) || {};
    members[a.user.username] = members[a.user.username] || now();
    db.guilds[g.id] = Object.assign({}, prev || {}, g, { owner: (prev && prev.owner) || a.user.username, members: members, updatedAt: now(), createdAt: (prev && prev.createdAt) || now() });
    setUserGuild(a.user, g.id, db.guilds[g.id].owner === a.user.username ? 'leader' : 'member');
    saveDb(false, { user: a.user.username });
    return send(res, 200, { ok: true, guild: guildPublic(db.guilds[g.id], guildMemberIndex()) });
  }
  if ((seg === '/api/guilds/join' || seg === '/api/guilds/leave') && req.method === 'POST') {
    const body = await readBody(req);
    const a = authUser(req, body);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    const uname = a.user.username;
    Object.keys(db.guilds).forEach((id) => { const g = db.guilds[id]; if (g && g.members && g.members[uname]) delete g.members[uname]; });
    if (seg === '/api/guilds/join') {
      const id = String(body.id || '').slice(0, 40);
      const g = db.guilds[id];
      if (!g) {
        const npc = NPC_GUILDS.find((x) => x.id === id);
        if (!npc) return send(res, 404, { ok: false, error: 'no_guild', msg: '존재하지 않는 길드입니다.' });
        setUserGuild(a.user, id, 'member');
        saveDb(false, { user: uname });
        const ix = guildMemberIndex();
        return send(res, 200, { ok: true, guild: Object.assign({}, npc, { members: (ix[id] && ix[id].size) || 0 }) });
      }
      if (!g.members) g.members = {};
      g.members[uname] = now();
      setUserGuild(a.user, id, g.owner === uname ? 'leader' : 'member');
      saveDb(false, { user: uname });
      return send(res, 200, { ok: true, guild: guildPublic(g, guildMemberIndex()) });
    }
    setUserGuild(a.user, null);
    saveDb(false, { user: uname });
    return send(res, 200, { ok: true });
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
    saveDb(true, { user: username });
    log('비밀번호 초기화:', username, 'by', a.user.username, '/ 세션 폐기', revoked);
    return send(res, 200, {
      ok: true, username: username, revokedSessions: revoked, resetAt: target.passwordResetAt,
      temp: useDefault, tempPassword: useDefault ? tempPw : undefined
    });
  }

  /* ── 선물함 (유저) ── */
  if (seg === '/api/gifts' && req.method === 'GET') {
    const a = authUser(req, null);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    return send(res, 200, { ok: true, gifts: a.user.gifts || [], mail: a.user.mail || [], sent: (a.user.giftSent || []).slice(-20), limits: { minLevel: UGIFT.MIN_LEVEL, dailyCount: UGIFT.DAILY_COUNT, daily: UGIFT.DAILY, perGift: UGIFT.PER_GIFT, items: UGIFT.ITEMS }, today: giftDailyOf(a.user) });
  }
  /* v2.4 유저 간 선물 보내기 — 서버 권위: 저장된 보내는 캐릭터 세이브에서 차감 → 받는 계정 선물함(DB) */
  if (seg === '/api/gifts/send' && req.method === 'POST') {
    const body = await readBody(req);
    const a = authUser(req, body);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    const me = a.user;
    if (!rateLimit(me.username, 'ugiftTry', Math.max(60, UGIFT.PER_MIN * 10), 60000)) return send(res, 429, { ok: false, error: 'too_many_requests', msg: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.' });
    const recent = (giftTimes.get(me.username) || []).filter((t) => now() - t < 60000);
    if (recent.length >= UGIFT.PER_MIN) return send(res, 429, { ok: false, error: 'too_many_requests', msg: '선물을 너무 자주 보내고 있습니다. 잠시 후 다시 시도하세요.' });
    const found = findRecipient(body.to);
    if (found.error) return send(res, found.error === 'unknown_recipient' ? 404 : 400, { ok: false, error: found.error, msg: found.msg });
    const target = found.user;
    if (target.username === me.username) return send(res, 400, { ok: false, error: 'self_gift', msg: '자기 자신에게는 선물할 수 없습니다.' });
    const parsed = parseUserGift(body);
    if (parsed.error) return send(res, 400, { ok: false, error: parsed.error, msg: parsed.msg });
    const g = parsed.gift;
    const slot = clamp(parseInt(body.slot, 10) || 0, 0, 2);
    const ch = me.chars && me.chars[slot];
    if (!ch || typeof ch !== 'object') return send(res, 400, { ok: false, error: 'no_character', msg: '선물을 보낼 캐릭터 세이브가 없습니다.' });
    if ((parseInt(ch.level, 10) || 1) < UGIFT.MIN_LEVEL) return send(res, 403, { ok: false, error: 'level_too_low', msg: 'Lv.' + UGIFT.MIN_LEVEL + ' 이상 캐릭터만 선물할 수 있습니다.' });
    /* 보유량 검증 (서버에 저장된 세이브 기준) */
    for (const k of UGIFT.CURRENCIES) {
      if (g[k] && g[k] > charBalance(ch, k)) return send(res, 400, { ok: false, error: 'insufficient', field: k, msg: '보유량이 부족합니다: ' + k + ' (' + charBalance(ch, k) + ')' });
    }
    for (const id of Object.keys(g.items)) {
      const have = Math.floor(Number(ch.items && ch.items[id]) || 0);
      if (g.items[id] > have) return send(res, 400, { ok: false, error: 'insufficient', field: id, msg: '아이템이 부족합니다: ' + id + ' (' + have + ')' });
    }
    /* 일일 한도 */
    const dly = giftDailyOf(me);
    if (dly.count + 1 > UGIFT.DAILY_COUNT) return send(res, 429, { ok: false, error: 'daily_limit', msg: '오늘 보낼 수 있는 선물 횟수(' + UGIFT.DAILY_COUNT + '회)를 모두 사용했습니다.' });
    const itemsN = giftItemsTotal(g);
    for (const k of UGIFT.CURRENCIES) if (g[k] && dly[k] + g[k] > UGIFT.DAILY[k]) return send(res, 429, { ok: false, error: 'daily_limit', field: k, msg: '오늘 보낼 수 있는 ' + k + ' 한도(' + UGIFT.DAILY[k] + ')를 넘습니다.' });
    if (itemsN && dly.items + itemsN > UGIFT.DAILY.items) return send(res, 429, { ok: false, error: 'daily_limit', field: 'items', msg: '오늘 보낼 수 있는 아이템 한도(' + UGIFT.DAILY.items + ')를 넘습니다.' });
    if (!Array.isArray(target.mail)) target.mail = [];
    if (target.mail.length >= UGIFT.MAILBOX) return send(res, 409, { ok: false, error: 'mailbox_full', msg: '받는 사람의 선물함이 가득 찼습니다.' });
    /* 차감 → 원장 기록 → 선물함 적재 */
    const gid = 'u' + now().toString(36) + crypto.randomBytes(4).toString('hex');
    const led = ledgerPush(me, slot, g, -1, 'send:' + gid);
    const gift = { id: gid, kind: 'user', at: now(), from: me.nickname || me.username, fromUser: me.username, fromChar: String(ch.name || '').replace(/[\u0000-\u001f<>]/g, '').slice(0, 16), msg: String(body.msg || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 60) };
    UGIFT.CURRENCIES.forEach((k) => { if (g[k]) gift[k] = g[k]; });
    if (itemsN) gift.items = Object.assign({}, g.items);
    target.mail.push(gift);
    dly.count++; UGIFT.CURRENCIES.forEach((k) => { dly[k] += g[k] || 0; }); dly.items += itemsN;
    if (!Array.isArray(me.giftSent)) me.giftSent = [];
    me.giftSent.push({ id: gid, at: gift.at, to: target.username, toNick: target.nickname || target.username, gold: gift.gold, stones: gift.stones, shards: gift.shards, items: gift.items });
    if (me.giftSent.length > 50) me.giftSent = me.giftSent.slice(-50);
    if (me.charUpdated) me.charUpdated[slot] = now();
    recent.push(now()); giftTimes.set(me.username, recent);
    saveDb(false, { user: me.username });
    saveDb(false, { user: target.username });
    let live = 0;
    clientsOf(target.username).forEach((c) => { if (c.ws && c.ws.readyState === 1) { wsSend(c, { t: 'userGift', gift: gift, pending: target.mail.length }); live++; } });
    log('유저 선물:', me.username, '→', target.username, giftSummary(gift), '실시간', live);
    return send(res, 200, {
      ok: true, gift: gift, to: { username: target.username, nickname: target.nickname || target.username }, live: live, pending: target.mail.length,
      seq: led.seq, delta: led, balance: { gold: charBalance(ch, 'gold'), stones: charBalance(ch, 'stones'), shards: charBalance(ch, 'shards'), items: Object.keys(g.items).reduce((o, id) => { o[id] = Math.floor(Number(ch.items && ch.items[id]) || 0); return o; }, {}) },
      today: dly
    });
  }
  if (seg === '/api/gifts/claim' && req.method === 'POST') {
    const body = await readBody(req);
    const a = authUser(req, body);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    /* v2.4 유저 선물함 수령: { mail: true, mailIds?: [...], slot } — 저장된 세이브에 지급 + 원장 기록 */
    if (body.mail === true || Array.isArray(body.mailIds)) {
      const u = a.user;
      const box = Array.isArray(u.mail) ? u.mail : [];
      const want = Array.isArray(body.mailIds) ? body.mailIds.map(String).slice(0, 100) : null;
      const slot = clamp(parseInt(body.slot, 10) || 0, 0, 2);
      if (!u.chars || !u.chars[slot]) return send(res, 400, { ok: false, error: 'no_character', msg: '선물을 받을 캐릭터 세이브가 없습니다.' });
      const take = box.filter((g) => !want || want.indexOf(g.id) >= 0);
      if (want && !take.length) return send(res, 409, { ok: false, error: 'already_claimed', msg: '이미 받았거나 없는 선물입니다.', left: box.length });
      u.mail = box.filter((g) => take.indexOf(g) < 0);
      const sum = { items: {} };
      take.forEach((g) => {
        UGIFT.CURRENCIES.forEach((k) => { if (isPosInt(g[k])) sum[k] = (sum[k] || 0) + g[k]; });
        Object.keys(g.items || {}).forEach((id) => { if (UGIFT.ITEMS.indexOf(id) >= 0 && isPosInt(g.items[id])) sum.items[id] = (sum.items[id] || 0) + g.items[id]; });
      });
      let led = null;
      if (take.length) { led = ledgerPush(u, slot, sum, 1, 'claim:' + take.map((g) => g.id).join(',').slice(0, 200)); if (u.charUpdated) u.charUpdated[slot] = now(); saveDb(false, { user: u.username }); }
      return send(res, 200, { ok: true, mail: take, left: u.mail.length, seq: led ? led.seq : ledgerOf(u, slot).seq, delta: led });
    }
    const list = a.user.gifts || [];
    const want = Array.isArray(body.ids) ? body.ids.map(String) : null;
    const claimed = list.filter((g) => !want || want.indexOf(g.id) >= 0);
    a.user.gifts = list.filter((g) => claimed.indexOf(g) < 0);
    if (claimed.length) saveDb(false, { user: a.user.username });
    return send(res, 200, { ok: true, gifts: claimed, left: a.user.gifts.length });
  }

  /* ── 관리자 확장 (공지 · 선물 · 강퇴 · 삭제 · 동기화) ── */
  const ADMIN_ROUTES = ['/api/admin/broadcast', '/api/admin/gift', '/api/admin/kick', '/api/admin/delete-user', '/api/admin/sync'];
  if (ADMIN_ROUTES.indexOf(seg) >= 0) {
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method_not_allowed', msg: 'POST 로 요청하세요.' });
    const body = await readBody(req);
    const a = authUser(req, body);
    if (!a) return send(res, 401, { ok: false, error: 'unauthorized', msg: '로그인이 필요합니다.' });
    if ((a.user.role || 'user') !== 'admin') return send(res, 403, { ok: false, error: 'forbidden', msg: '관리자만 접근할 수 있습니다.' });

    if (seg === '/api/admin/broadcast') {
      const text = String(body.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
      if (!text) return send(res, 400, { ok: false, error: 'empty', msg: '공지 내용을 입력하세요.' });
      const mode = ['banner', 'toast', 'both'].indexOf(body.mode) >= 0 ? body.mode : 'both';
      const duration = clamp(parseInt(body.duration, 10) || 8000, 2000, 60000);
      lastAnnounce = { t: 'announce', text: text, mode: mode, duration: duration, from: a.user.nickname || a.user.username, at: now() };
      const delivered = broadcastAll(lastAnnounce);
      log('전체 공지:', text, '→', delivered, '명');
      return send(res, 200, { ok: true, delivered: delivered, announce: lastAnnounce });
    }

    const username = String(body.username || '').trim();
    if (seg === '/api/admin/gift') {
      const target = db.users[username];
      if (!target) return send(res, 404, { ok: false, error: 'no_user', msg: '해당 아이디가 없습니다.' });
      const gift = cleanGift(body);
      if (!gift) return send(res, 400, { ok: false, error: 'empty_gift', msg: '지급할 재화/아이템/칭호를 입력하세요.' });
      gift.from = a.user.nickname || a.user.username;
      if (!target.gifts) target.gifts = [];
      target.gifts.push(gift);
      if (target.gifts.length > 50) target.gifts = target.gifts.slice(-50);
      saveDb(false, { user: username });
      let live = 0;
      clientsOf(username).forEach((c) => { wsSend(c, { t: 'gift', count: target.gifts.length, gift: gift }); live++; });
      log('선물 지급:', username, JSON.stringify(gift), '실시간', live);
      return send(res, 200, { ok: true, gift: gift, live: live, pending: target.gifts.length });
    }

    if (seg === '/api/admin/kick' || seg === '/api/admin/delete-user') {
      const target = db.users[username];
      if (!target) return send(res, 404, { ok: false, error: 'no_user', msg: '해당 아이디가 없습니다.' });
      if (username === a.user.username) return send(res, 400, { ok: false, error: 'self', msg: '자기 자신은 강퇴/삭제할 수 없습니다.' });
      if ((target.role || 'user') === 'admin' && seg === '/api/admin/delete-user') {
        return send(res, 400, { ok: false, error: 'admin', msg: '관리자 계정은 삭제할 수 없습니다.' });
      }
      const del = seg === '/api/admin/delete-user';
      const revoked = revokeSessions(username);
      const kicked = kickClients(username, del ? 'deleted' : 'kick');
      if (del) { delete db.users[username]; sync.deleted.add(username); sync.touched.delete(username); if (db.guilds) Object.keys(db.guilds).forEach(function (gid) { var g = db.guilds[gid]; if (g && g.members && g.members[username]) delete g.members[username]; }); }
      saveDb(true, del ? {} : { user: username });
      log(del ? '계정 삭제:' : '강퇴:', username, 'by', a.user.username, '/ 세션', revoked, '/ 접속', kicked);
      return send(res, 200, { ok: true, username: username, deleted: del, revokedSessions: revoked, kicked: kicked });
    }

    if (seg === '/api/admin/sync') {
      if (!sync.enabled) return send(res, 400, { ok: false, error: 'sync_disabled', msg: 'DB_SYNC_URL 이 설정되지 않아 원격 동기화가 꺼져 있습니다.' });
      writeLocal();
      if (sync.inFlight) { try { await sync.inFlight; } catch (e) { /* ignore */ } }
      sync.dirty = true;
      const ok = await pushRemote({ noRetry: true });
      log('관리자 수동 동기화:', ok ? '성공' : '실패', sync.lastError || '');
      return send(res, ok ? 200 : 502, {
        ok: !!ok, msg: ok ? '구글 시트에 즉시 동기화했습니다.' : ('동기화 실패: ' + (sync.lastError || 'unknown')),
        lastSyncAt: sync.lastSyncAt ? new Date(sync.lastSyncAt).toISOString() : null,
        lastSyncOk: sync.lastSyncOk, initialSyncFailed: !!sync.initialSyncFailed,
        syncSource: sync.loadSource, users: Object.keys(db.users).length
      });
    }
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
<p><code>GET /health</code> · <code>POST /api/register</code> · <code>POST /api/login</code> · <code>POST /api/save</code> · <code>GET /api/load</code> · <code>GET /api/gifts</code> · <code>POST /api/gifts/claim</code> · <code>POST /api/gifts/send</code> · <code>GET /api/admin/users</code> · <code>POST /api/admin/reset-password</code> · <code>POST /api/admin/broadcast</code> · <code>POST /api/admin/gift</code> · <code>POST /api/admin/kick</code> · <code>POST /api/admin/delete-user</code> · <code>POST /api/admin/sync</code> · <code>POST /api/auth/change-password</code> · <code>GET /api/guilds?id=</code> · <code>GET /api/guilds/members?id=</code> · <code>WS /ws</code> (party*)</p>
<h3>열린 방</h3><ul>${roomsList}</ul>
<p style="color:#7d8aa8;font-size:12px">프론트에서 <code>SERVER_URL</code> 을 이 주소로 설정하면 연결됩니다.<br>
기본 관리자: <code>admin / admin1234!!</code> · 임시 비밀번호 규칙: <code>&lt;아이디&gt;1234!!</code></p>
</div></body></html>`;
  cors(res);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

/* ────────────────────────── 서버 시작 ────────────────────────── */
loadLocalDb();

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
    try { partyRemove(p, 'disconnect'); } catch (e) { /* ignore */ }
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

/* 원격 DB 복원(load) 이 끝난 뒤에 수신 시작 — 복원 전 저장으로 원격을 덮어쓰지 않도록 */
(async function start() {
  try { await syncInit(); } catch (e) { log('원격 DB 초기화 예외:', syncErrText(e)); }
  server.listen(PORT, HOST, () => {
    log('크로노 RPG 서버 v' + VERSION + ' 시작 → http://' + HOST + ':' + PORT);
    log('  DATA_DIR :', DATA_DIR);
    log('  static   :', ROOTS.length ? ROOTS.join(', ') : '(없음 — API 전용)');
    log('  DB sync  :', sync.enabled ? ('on (source: ' + sync.loadSource + ')') : 'off');
    log('  health   : GET /health · WS: /ws');
  });
})();

/* 종료 시 DB flush (로컬 + 원격) */
async function shutdown(sig) {
  log('종료 신호:', sig);
  try { writeLocal(); } catch (e) { /* ignore */ }
  try {
    if (sync.enabled && sync.ready && sync.initialSyncFailed) {
      log('initialSyncFailed 가드: 종료 시 원격 자동 save 를 건너뜁니다 (원격 데이터 보호).');
    } else if (sync.enabled && sync.ready) {
      /* 진행 중 저장을 기다린 뒤, 남은 변경을 한 번 더 밀어준다 */
      const t0 = Date.now();
      const budget = Math.min(DB_SYNC_TIMEOUT, 4000);
      for (let i = 0; i < 2; i++) {
        if (!sync.dirty && !sync.inFlight) break;
        const left = budget - (Date.now() - t0);
        if (left <= 0) break;
        await Promise.race([
          pushRemote() || Promise.resolve(false),
          new Promise(function (r) { setTimeout(r, left); })
        ]);
      }
    }
  } catch (e) { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => log('uncaughtException:', e && e.stack ? e.stack : e));
process.on('unhandledRejection', (e) => log('unhandledRejection:', e && e.stack ? e.stack : e));
