/* DB_SYNC_URL 원격 동기화 왕복·가드 검증 (로컬 목 GAS 서버 사용)
   시나리오
   A) 원격이 ok:true + 빈 DB({users:{}}) → 정상 원격 초기화로 인정, admin 로컬 데이터를 원격에 시드
   B) 회원가입 + 세이브 → 디바운스 후 원격 save, 로컬 DB 삭제(재배포 시뮬레이션) 후 재기동 → 원격에서 계정·세이브 복원
   C) 원격 load 5xx → initialSyncFailed=true, 자동 push 없음 / 이후 변경 이벤트가 생기면 동기화
   D) 원격 load 타임아웃(DB_SYNC_TIMEOUT 초과) → 자동 push 없음
   E) 원격 URL 죽음 → 로컬 폴백으로 기동·로그인 정상
   F) load 실패 상태에서 SIGTERM 종료 → 원격 덮어쓰기 없음
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const NODE = process.execPath;
const MOCK_PORT = 3321;
const APP_PORT = 3322;
const LOCAL_DB = path.join('/tmp', 'chrono-dbsync-' + Date.now());
const SECRET = 'test-secret-123';

let mode = 'ok-empty';            // ok-empty | ok-data | fail500 | slow
let remote = null;                // 목 GAS가 보관하는 DB
const hits = { load: 0, save: 0, saveUsers: null };
let fails = 0;
const ok = (c, label) => { console.log((c ? 'PASS' : 'FAIL') + ' — ' + label); if (!c) fails++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function startMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let buf = '';
      req.on('data', (d) => { buf += d; });
      req.on('end', async () => {
        let body = {};
        try { body = JSON.parse(buf || '{}'); } catch (e) { }
        const reply = (code, obj) => {
          const b = JSON.stringify(obj);
          res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
          res.end(b);
        };
        if (body.secret !== SECRET) return reply(200, { ok: false, error: 'bad_secret' });

        if (body.action === 'load') {
          hits.load++;
          if (mode === 'fail500') return reply(500, { ok: false, error: 'server_error' });
          if (mode === 'slow') { await wait(3000); return reply(200, { ok: true, db: remote }); }
          if (mode === 'ok-data') return reply(200, { ok: true, db: remote });
          /* ok-empty: 정상 응답 + 빈 DB (Code.gs 기본 응답 형태) */
          return reply(200, { ok: true, db: { users: {}, sessions: {}, stats: {} } });
        }
        if (body.action === 'save') {
          hits.save++;
          remote = body.db;
          hits.saveUsers = remote && remote.users ? Object.keys(remote.users) : [];
          return reply(200, { ok: true, users: (hits.saveUsers || []).length });
        }
        return reply(200, { ok: false, error: 'unknown_action' });
      });
    });
    srv.listen(MOCK_PORT, '127.0.0.1', () => resolve(srv));
  });
}

function startApp(env) {
  const p = spawn(NODE, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(APP_PORT), HOST: '127.0.0.1', DATA_DIR: LOCAL_DB }, env),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  p.logs = [];
  p.stdout.on('data', (d) => p.logs.push(String(d)));
  p.stderr.on('data', (d) => p.logs.push('[err] ' + String(d)));
  return p;
}

async function api(pathname, body, token) {
  const res = await fetch('http://127.0.0.1:' + APP_PORT + pathname, {
    method: body ? 'POST' : 'GET',
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch (e) { }
  return { status: res.status, data };
}

async function health() {
  try {
    const r = await fetch('http://127.0.0.1:' + APP_PORT + '/health');
    if (r.ok) return await r.json();
  } catch (e) { }
  return null;
}

async function waitHealth(tries) {
  for (let i = 0; i < tries * 4; i++) {
    const h = await health();
    if (h) return h;
    await wait(250);
  }
  return null;
}

function stop(p, sig) {
  return new Promise((resolve) => {
    if (!p || p.killed || p.exitCode !== null) return resolve();
    p.on('exit', () => resolve());
    p.kill(sig || 'SIGKILL');
    setTimeout(resolve, 4000);
  });
}

const resetHits = () => { hits.load = 0; hits.save = 0; hits.saveUsers = null; };
const ENV = { DB_SYNC_URL: 'http://127.0.0.1:' + MOCK_PORT + '/exec', DB_SYNC_SECRET: SECRET };
const freshLocal = () => fs.rmSync(LOCAL_DB, { recursive: true, force: true });

(async () => {
  freshLocal();
  remote = null;
  const mock = await startMock();

  /* ── A) ok:true + 빈 DB → 정상 초기화 ── */
  mode = 'ok-empty';
  let app = startApp(ENV);
  let h = await waitHealth(40);
  ok(!!h && h.syncEnabled === true, 'A. 서버 기동 · syncEnabled=true');
  ok(hits.load >= 1, 'A. 기동 시 원격 load 호출');
  ok(!!h && h.syncSource === 'remote', 'A. ok:true+빈 DB → syncSource=remote (' + (h && h.syncSource) + ')');
  ok(!!h && h.initialSyncFailed === false, 'A. initialSyncFailed=false (빈 DB는 실패 아님)');
  await wait(3000);
  ok(hits.save >= 1, 'A. 로컬 admin 시드 push (' + hits.save + ')');
  ok(!!remote && !!remote.users && !!remote.users.admin, 'A. 원격에 admin 계정 반영');
  const ad = await api('/api/login', { username: 'admin', password: 'admin1234!!' });
  ok(ad.data && ad.data.ok, 'A. admin 로그인');

  /* ── B) 가입·세이브 → 원격 반영 → 로컬 삭제 후 복원 ── */
  resetHits();
  mode = 'ok-data';   /* 이후 load 는 원격 보관 DB 그대로 반환 */
  const reg = await api('/api/register', { username: 'tester1', password: 'abcd1234', nickname: '테스터' });
  ok(reg.status === 201 && !!reg.data.token, 'B. 회원가입');
  const tok = reg.data.token;
  const sv = await api('/api/save', { slot: 0, data: { name: '테스터', level: 7, jobId: 'mage', x: 100, y: 200, gold: 1234 } }, tok);
  ok(sv.data && sv.data.ok, 'B. 세이브 저장');
  await wait(2500);
  ok(hits.save >= 1, 'B. 디바운스 후 원격 save (' + hits.save + ')');
  ok(hits.saveUsers && hits.saveUsers.indexOf('tester1') >= 0, 'B. 원격 DB에 tester1 반영');

  await stop(app);
  freshLocal();   /* Render 재배포/슬립 복귀(디스크 없음) 시뮬레이션 */
  resetHits();
  app = startApp(ENV);
  h = await waitHealth(40);
  ok(!!h && h.syncSource === 'remote' && h.initialSyncFailed === false, 'B. 재기동 시 원격 복원 (syncSource=' + (h && h.syncSource) + ')');
  const lg = await api('/api/login', { username: 'tester1', password: 'abcd1234' });
  ok(lg.data && lg.data.ok && !!lg.data.token, 'B. 로컬 DB 삭제 후에도 tester1 로그인 (영속)');
  if (lg.data && lg.data.token) {
    const ld = await api('/api/load?slot=0', null, lg.data.token);
    ok(ld.data && ld.data.data && ld.data.data.level === 7 && ld.data.data.gold === 1234,
      'B. 복원된 세이브 내용 일치 (level=' + (ld.data && ld.data.data && ld.data.data.level) + ')');
  }
  await stop(app);

  /* ── C) 원격 load 5xx → 자동 push 없음, 변경 시에만 동기화 ── */
  freshLocal();
  resetHits();
  mode = 'fail500';
  app = startApp(ENV);
  h = await waitHealth(40);
  ok(!!h, 'C. 서버 기동');
  ok(!!h && h.initialSyncFailed === true, 'C. initialSyncFailed=true');
  ok(!!h && h.syncSource === 'local', 'C. syncSource=local');
  await wait(8000);
  ok(hits.save === 0, 'C. 8초간 자동 push 없음 (save=' + hits.save + ')');
  ok(!!remote && !!remote.users && !!remote.users.tester1, 'C. 원격 계정이 덮어써지지 않음');
  mode = 'fail500';
  await api('/api/register', { username: 'tester2', password: 'abcd1234' });
  await wait(2500);
  ok(hits.save >= 1, 'C. 변경 이벤트(가입) 후 동기화 시작 (save=' + hits.save + ')');
  await stop(app);

  /* ── D) 원격 load 타임아웃 → 자동 push 없음 ── */
  freshLocal();
  resetHits();
  mode = 'slow';
  app = startApp(Object.assign({}, ENV, { DB_SYNC_TIMEOUT: '1000' }));
  h = await waitHealth(40);
  ok(!!h && h.initialSyncFailed === true, 'D. 타임아웃 시 initialSyncFailed=true');
  await wait(6000);
  ok(hits.save === 0, 'D. 타임아웃 후 자동 push 없음 (save=' + hits.save + ')');
  await stop(app);

  /* ── E) 원격 URL 죽음 → 로컬 폴백 기동 ── */
  freshLocal();
  app = startApp({ DB_SYNC_URL: 'http://127.0.0.1:3399/exec', DB_SYNC_TIMEOUT: '1500' });
  h = await waitHealth(60);
  ok(!!h && h.syncSource === 'local', 'E. 원격 장애 시 로컬 폴백 기동');
  ok(!!h && h.initialSyncFailed === true, 'E. initialSyncFailed=true');
  const ad2 = await api('/api/login', { username: 'admin', password: 'admin1234!!' });
  ok(ad2.data && ad2.data.ok, 'E. 원격 장애 시에도 로그인 동작');
  await stop(app);

  /* ── F) load 실패 상태 + SIGTERM → 원격 덮어쓰기 없음 ── */
  freshLocal();
  resetHits();
  mode = 'fail500';
  const beforeF = remote && remote.users ? Object.keys(remote.users).sort().join(',') : '';
  app = startApp(ENV);
  h = await waitHealth(40);
  ok(!!h && h.initialSyncFailed === true, 'F. 실패 상태 기동');
  await wait(1500);
  await stop(app, 'SIGTERM');
  ok(hits.save === 0, 'F. SIGTERM 종료 시 원격 push 없음 (save=' + hits.save + ')');
  const afterF = remote && remote.users ? Object.keys(remote.users).sort().join(',') : '';
  ok(beforeF === afterF && beforeF.length > 0, 'F. 종료 후에도 원격 계정 그대로 (' + afterF + ')');

  mock.close();
  freshLocal();
  console.log(fails === 0 ? '\nALL PASS' : '\n' + fails + ' FAIL');
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
