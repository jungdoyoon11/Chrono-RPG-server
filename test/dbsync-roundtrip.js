/* DB_SYNC_URL 원격 동기화 왕복 검증 (로컬 목 GAS 서버 사용)
   시나리오
   1) 빈 로컬 DB + 원격 비어있음 → 서버 기동 (원격 load)
   2) 회원가입 + 세이브 → 디바운스 후 원격 save 확인
   3) 로컬 DB 삭제(재배포/슬립 시뮬레이션) 후 재기동 → 원격에서 계정·세이브 복원 확인
   4) 원격 URL 이 죽어 있어도 서버는 로컬 폴백으로 기동
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const NODE = process.execPath;
const MOCK_PORT = 3221;
const APP_PORT = 3222;
const LOCAL_DB = path.join('/tmp', 'chrono-dbsync-' + Date.now());
const SECRET = 'test-secret-123';

let remote = null;            // 목 GAS가 보관하는 DB
const mockHits = { load: 0, save: 0, lastAction: '' };
let fails = 0;
const ok = (c, label) => { console.log((c ? 'PASS' : 'FAIL') + ' — ' + label); if (!c) fails++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function startMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let buf = '';
      req.on('data', (d) => { buf += d; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(buf || '{}'); } catch (e) { }
        mockHits.lastAction = body.action;
        if (body.secret !== SECRET) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'bad_secret' }));
        }
        if (body.action === 'load') {
          mockHits.load++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, db: remote }));
        }
        if (body.action === 'save') {
          mockHits.save++;
          remote = body.db;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, users: Object.keys((remote && remote.users) || {}).length }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unknown_action' }));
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
  const logs = [];
  p.stdout.on('data', (d) => logs.push(String(d)));
  p.stderr.on('data', (d) => logs.push('[err] ' + String(d)));
  p.logs = logs;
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

async function waitHealth(tries) {
  for (let i = 0; i < tries * 4; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + APP_PORT + '/health');
      if (r.ok) return await r.json();
    } catch (e) { }
    await wait(250);
  }
  return null;
}

function stop(p) {
  return new Promise((resolve) => {
    if (!p || p.killed) return resolve();
    p.on('exit', () => resolve());
    p.kill('SIGKILL');
    setTimeout(resolve, 1500);
  });
}

(async () => {
  fs.rmSync(LOCAL_DB, { recursive: true, force: true });
  const mock = await startMock();

  /* 1) 빈 원격 + 빈 로컬 */
  let app = startApp({ DB_SYNC_URL: 'http://127.0.0.1:' + MOCK_PORT + '/exec', DB_SYNC_SECRET: SECRET });
  let h = await waitHealth(40);
  ok(!!h, '서버 기동');
  ok(h && h.syncEnabled === true, 'health.syncEnabled=true');
  ok(mockHits.load >= 1, '기동 시 원격 load 호출 (' + mockHits.load + ')');
  const adminLogin = await api('/api/login', { username: 'admin', password: 'admin1234!!' });
  ok(adminLogin.data && adminLogin.data.ok && !!adminLogin.data.token, 'admin 로그인 (원격 복원 후 기본 계정 보장)');

  /* 2) 회원가입 + 세이브 */
  const reg = await api('/api/register', { username: 'tester1', password: 'abcd1234', nickname: '테스터' });
  ok(reg.status === 201 && reg.data.token, '회원가입');
  const tok = reg.data.token;
  const char = { name: '테스터', level: 7, jobId: 'mage', x: 100, y: 200, gold: 1234 };
  const sv = await api('/api/save', { slot: 0, data: char }, tok);
  ok(sv.data && sv.data.ok, '세이브 저장');

  /* 최초 동기화(원격 비어있음 → local 폴백) 시 서버는 4초 뒤 로컬 DB 를 올린다 */
  await wait(5500);
  ok(mockHits.save >= 1, '원격 save 호출 (' + mockHits.save + ')');
  ok(!!remote && !!remote.users && !!remote.users.tester1, '원격 DB에 tester1 계정 반영');
  ok(!!remote && remote.users.tester1.chars && !!remote.users.tester1.chars[0], '원격 DB에 세이브 반영');

  /* 3) 로컬 DB 삭제 후 재기동 → 원격 복원 */
  await stop(app);
  fs.rmSync(LOCAL_DB, { recursive: true, force: true });
  app = startApp({ DB_SYNC_URL: 'http://127.0.0.1:' + MOCK_PORT + '/exec', DB_SYNC_SECRET: SECRET });
  h = await waitHealth(40);
  ok(!!h && h.syncSource === 'remote', '재기동 시 원격 소스 사용 (syncSource=' + (h && h.syncSource) + ')');
  const dog = await api('/api/login', { username: 'tester1', password: 'abcd1234' });
  ok(dog.data && dog.data.ok && !!dog.data.token, '로컬 DB 삭제 후에도 tester1 로그인 (영속)');
  if (dog.data && dog.data.token) {
    const ld = await api('/api/load?slot=0', null, dog.data.token);
    ok(ld.data && ld.data.data && ld.data.data.level === 7 && ld.data.data.gold === 1234,
      '복원된 세이브 내용 일치 (level=' + (ld.data && ld.data.data && ld.data.data.level) + ')');
  }
  await stop(app);

  /* 4) 원격 장애 시 로컬 폴백 */
  fs.rmSync(LOCAL_DB, { recursive: true, force: true });
  app = startApp({ DB_SYNC_URL: 'http://127.0.0.1:3399/exec', DB_SYNC_TIMEOUT: '2000' });
  h = await waitHealth(60);
  ok(!!h, '원격 장애에도 서버 기동');
  ok(!!h && h.syncSource === 'local', '원격 장애 시 로컬 폴백 (syncSource=' + (h && h.syncSource) + ')');
  const login2 = await api('/api/login', { username: 'admin', password: 'admin1234!!' });
  ok(login2.data && login2.data.ok, '원격 장애 시에도 로그인 동작');
  await stop(app);

  mock.close();
  fs.rmSync(LOCAL_DB, { recursive: true, force: true });
  console.log(fails === 0 ? '\nALL PASS' : '\n' + fails + ' FAIL');
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
