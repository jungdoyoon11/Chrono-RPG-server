/* 원격 DB 동기화(DB_SYNC_URL) 가드 + GM 관리자 API 통합 테스트
   - 가짜 GAS 서버를 띄우고 chrono 서버를 여러 시나리오로 기동/종료하며 검증
   실행: node test/sync.js */
'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const SERVER = path.join(__dirname, '..', 'server.js');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0, passes = 0;
function ok(c, label, extra) { console.log((c ? 'PASS' : 'FAIL') + ' — ' + label + (extra !== undefined ? ' (' + extra + ')' : '')); if (c) passes++; else fails++; }

/* ── 가짜 GAS ── */
function mockGas(port) {
  const st = { mode: 'ok', db: { users: {}, sessions: {}, stats: {} }, loads: 0, saves: 0, lastSaved: null, delay: 0 };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const msg = JSON.parse(body || '{}');
      if (st.delay) await wait(st.delay);
      if (msg.action === 'load') st.loads++;
      if (msg.action === 'save') st.saves++;
      if (st.mode === 'fail') { res.writeHead(500); res.end('boom'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (msg.action === 'load') { res.end(JSON.stringify({ ok: true, db: st.db })); return; }
      if (msg.action === 'save') { st.db = msg.db; st.lastSaved = msg.db; res.end(JSON.stringify({ ok: true, saved: true })); return; }
      res.end(JSON.stringify({ ok: false }));
    });
  });
  srv.listen(port);
  st.close = () => srv.close();
  return st;
}

function startServer(port, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrono-'));
  const proc = spawn(process.execPath, [SERVER], {
    env: Object.assign({}, process.env, { PORT: String(port), DATA_DIR: dir, STATIC_DIR: dir, DB_SYNC_DEBOUNCE: '150' }, env || {}),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  return { proc, dir, log: () => out, port };
}
async function waitHealth(port, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < (ms || 15000)) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/health'); if (r.ok) return r.json(); } catch (e) { /* retry */ }
    await wait(120);
  }
  throw new Error('server not up');
}
async function api(port, p, body, token, method) {
  const r = await fetch('http://127.0.0.1:' + port + p, {
    method: method || (body ? 'POST' : 'GET'),
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, data: await r.json() };
}
function stop(s, sig) { return new Promise((r) => { s.proc.on('exit', r); s.proc.kill(sig || 'SIGTERM'); setTimeout(r, 4000); }); }

(async () => {
  const GPORT = 3290;
  const gas = mockGas(GPORT);
  const URL = 'http://127.0.0.1:' + GPORT + '/exec';

  /* 1) 빈 users 응답 → 원격 초기화 인정 + 기동 자동 save 없음 + 기본 타임아웃 12000 */
  console.log('\n[1] 빈 users 원격 응답');
  gas.mode = 'ok'; gas.db = { users: {}, sessions: {}, stats: {} }; gas.saves = 0; gas.loads = 0;
  let s = startServer(3201, { DB_SYNC_URL: URL });
  let h = await waitHealth(3201);
  ok(h.syncTimeout === 12000, 'DB_SYNC_TIMEOUT 기본값 12000ms', h.syncTimeout);
  ok(h.syncSource === 'remote', '{ok:true, db:{users:{}}} → syncSource=remote', h.syncSource);
  ok(h.initialSyncFailed === false, '/health initialSyncFailed=false');
  await wait(900);
  ok(gas.saves === 0, '변경 없으면 기동 직후 원격 save 없음', gas.saves);
  await api(3201, '/health');
  await api(3201, '/api/me', null, 'x');
  await wait(600);
  ok(gas.saves === 0, '조회/세션 갱신만으로는 원격 save 없음', gas.saves);
  const reg = await api(3201, '/api/register', { username: 'alice', passwordHash: sha('pw1234'), nickname: '앨리스' });
  ok(reg.status === 201, '회원가입 201');
  await wait(800);
  ok(gas.saves >= 1 && gas.lastSaved && gas.lastSaved.users.alice, '실제 변경(회원가입) → 원격 save', gas.saves);
  await stop(s);

  /* 2) 최초 load 실패 → 가드: 기동/SIGTERM 자동 save 차단 */
  console.log('\n[2] initialSyncFailed 가드');
  gas.mode = 'fail'; gas.saves = 0; gas.loads = 0;
  s = startServer(3202, { DB_SYNC_URL: URL, DB_SYNC_TIMEOUT: '3000' });
  h = await waitHealth(3202);
  ok(h.initialSyncFailed === true, '/health initialSyncFailed=true (원격 load 실패)');
  ok(h.syncSource === 'local', 'syncSource=local');
  await wait(1200);
  ok(gas.saves === 0, '가드 상태 기동 자동 save 차단', gas.saves);
  const before = gas.saves;
  await stop(s, 'SIGTERM');
  ok(gas.saves === before, 'SIGTERM 종료 시 자동 save 차단', gas.saves);
  ok(/initialSyncFailed 가드: 종료 시/.test(s.log()), '종료 로그에 가드 메시지');

  /* 3) 가드 상태에서 실제 변경 → 원격 재로드 성공 후에만 save (원격 데이터 병합 보존) */
  console.log('\n[3] 가드 → 변경 이벤트 시 재로드·병합 후 save');
  gas.mode = 'fail'; gas.saves = 0; gas.loads = 0;
  gas.db = { users: { remoteonly: { username: 'remoteonly', hash: sha('x'), role: 'user', chars: { 0: null, 1: null, 2: null } } }, sessions: {}, stats: { registers: 5 } };
  s = startServer(3203, { DB_SYNC_URL: URL, DB_SYNC_TIMEOUT: '3000' });
  h = await waitHealth(3203);
  ok(h.initialSyncFailed === true, '기동 load 실패');
  await api(3203, '/api/register', { username: 'bob', passwordHash: sha('pw1234') });
  await wait(900);
  ok(gas.saves === 0, '원격 장애 지속 중 변경 → save 보류(원격 보호)', gas.saves);
  gas.mode = 'ok';
  await api(3203, '/api/register', { username: 'carol', passwordHash: sha('pw1234') });
  await wait(1500);
  h = await (await fetch('http://127.0.0.1:3203/health')).json();
  ok(h.initialSyncFailed === false, '원격 복구 후 재로드 성공 → 가드 해제');
  ok(gas.saves >= 1, '재로드 후 save 실행', gas.saves);
  const u = gas.lastSaved ? Object.keys(gas.lastSaved.users) : [];
  ok(u.indexOf('remoteonly') >= 0 && u.indexOf('bob') >= 0 && u.indexOf('carol') >= 0, '원격 전용 계정 + 로컬 신규 계정 모두 보존', u.join(','));

  /* 4) GM 관리자 API */
  console.log('\n[4] GM 관리자 API');
  const adm = await api(3203, '/api/login', { username: 'admin', passwordHash: sha('admin1234!!') });
  ok(adm.status === 200 && adm.data.token, 'admin 로그인');
  const AT = adm.data.token;
  const bobLogin = await api(3203, '/api/login', { username: 'bob', passwordHash: sha('pw1234') });
  const BT = bobLogin.data.token;
  const forb = await api(3203, '/api/admin/broadcast', { text: 'x' }, BT);
  ok(forb.status === 403, '일반 유저 관리자 API 403');
  /* WS 접속 (bob) */
  const ws = new WebSocket('ws://127.0.0.1:3203/ws');
  const msgs = [];
  ws.on('message', (d) => { try { msgs.push(JSON.parse(String(d))); } catch (e) { /* */ } });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ t: 'auth', token: BT, name: '밥', level: 3, app: { skin: '#c68a5e', hair: 'ponytail', aura: 'flame', capeColor: 'job', bad: 'x' }, title: { id: 'lv10', name: '풋내기 모험가', icon: '🌱', color: '#9df3c8', tier: 'normal' } }));
  await wait(250);
  const br = await api(3203, '/api/admin/broadcast', { text: '점검 공지 테스트', mode: 'both' }, AT);
  await wait(200);
  ok(br.status === 200 && msgs.some((m) => m.t === 'announce' && m.text === '점검 공지 테스트'), '전체 공지 브로드캐스트 → WS 수신', br.data.delivered);
  const gf = await api(3203, '/api/admin/gift', { username: 'bob', gold: 5000, stones: 30, items: { scroll_protect: 2 }, titles: ['pioneer'], msg: '선물' }, AT);
  await wait(200);
  ok(gf.status === 200 && gf.data.live === 1, '선물 지급 + 접속 중 실시간 통보', gf.data.live);
  ok(msgs.some((m) => m.t === 'gift' && m.gift && m.gift.gold === 5000), 'WS gift 메시지 수신');
  const users = await api(3203, '/api/admin/users', null, AT);
  const bobU = users.data.users.find((x) => x.username === 'bob');
  ok(bobU && bobU.pendingGifts === 1, '유저 목록 pendingGifts 표시', bobU && bobU.pendingGifts);
  const claim = await api(3203, '/api/gifts/claim', {}, BT);
  ok(claim.status === 200 && claim.data.gifts.length === 1 && claim.data.gifts[0].stones === 30 && claim.data.left === 0, '선물 수령(claim) 후 대기 0');
  const claim2 = await api(3203, '/api/gifts/claim', {}, BT);
  ok(claim2.data.gifts.length === 0, '중복 수령 불가');
  /* 외형/칭호 정화 + 방 동기화 */
  ws.send(JSON.stringify({ t: 'create', mode: 'hunt', zoneId: 'slime' }));
  await wait(200);
  const j = msgs.find((m) => m.t === 'joined');
  ok(j && j.self && j.self.app && j.self.app.hair === 'ponytail' && !j.self.app.bad && j.self.app.capeColor === 'job', '외형(app) 정화 후 playerInfo 포함');
  ok(j && j.self && j.self.title && j.self.title.name === '풋내기 모험가', '칭호 playerInfo 포함');
  /* 강퇴 */
  const self = await api(3203, '/api/admin/kick', { username: 'admin' }, AT);
  ok(self.status === 400, '자기 자신 강퇴 거부');
  const closed = new Promise((r) => ws.on('close', r));
  const kick = await api(3203, '/api/admin/kick', { username: 'bob' }, AT);
  await Promise.race([closed, wait(1500)]);
  ok(kick.status === 200 && kick.data.kicked === 1 && msgs.some((m) => m.t === 'kicked'), '강퇴 → kicked 수신 + 연결 종료');
  const me = await api(3203, '/api/me', null, BT);
  ok(me.status === 401, '강퇴 후 기존 토큰 무효(401)');
  /* 삭제 */
  const delAdmin = await api(3203, '/api/admin/delete-user', { username: 'admin' }, AT);
  ok(delAdmin.status === 400, '관리자 계정 삭제 거부');
  const del = await api(3203, '/api/admin/delete-user', { username: 'carol' }, AT);
  ok(del.status === 200 && del.data.deleted, '계정 삭제');
  const lg = await api(3203, '/api/login', { username: 'carol', passwordHash: sha('pw1234') });
  ok(lg.status === 401, '삭제된 계정 로그인 불가');
  /* 수동 동기화 */
  gas.saves = 0;
  const sy = await api(3203, '/api/admin/sync', {}, AT);
  ok(sy.status === 200 && sy.data.ok && gas.saves >= 1, 'POST /api/admin/sync → 즉시 원격 save', gas.saves);
  ok(gas.lastSaved && !gas.lastSaved.users.carol, '삭제 계정이 원격에서도 제거');
  await stop(s);

  /* 5) 동기화 비활성 서버의 /api/admin/sync */
  console.log('\n[5] 동기화 비활성');
  s = startServer(3204, {});
  await waitHealth(3204);
  const a2 = await api(3204, '/api/login', { username: 'admin', passwordHash: sha('admin1234!!') });
  const sy2 = await api(3204, '/api/admin/sync', {}, a2.data.token);
  ok(sy2.status === 400 && sy2.data.error === 'sync_disabled', 'DB_SYNC_URL 없으면 sync_disabled 안내');
  await stop(s);

  gas.close();
  console.log('\n' + passes + ' PASS / ' + fails + ' FAIL');
  console.log(fails === 0 ? 'ALL PASS' : 'SOME FAIL');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
