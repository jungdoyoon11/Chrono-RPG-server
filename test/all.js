/* 전체 테스트 러너 — `npm test`
   1) WS 스모크(test/smoke.js)용 서버를 3111 포트에 임시 DATA_DIR 로 띄운다
   2) 스모크 통과 후 서버 종료
   3) 원격 동기화·GM API 테스트(test/sync.js)는 자체적으로 가짜 GAS + 서버를 띄운다
   실행: node test/all.js   (또는 npm test) */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = process.env.SMOKE_PORT || '3111';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < (ms || 20000)) {
    try { const r = await fetch('http://127.0.0.1:' + PORT + '/health'); if (r.ok) return true; } catch (e) { /* retry */ }
    await wait(150);
  }
  return false;
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrono-smoke-'));
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: Object.assign({}, process.env, { PORT, DATA_DIR: dir, STATIC_DIR: dir, DB_SYNC_URL: '', DB_SYNC_SECRET: '' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  srv.stdout.on('data', (d) => { out += d; });
  srv.stderr.on('data', (d) => { out += d; });

  let code = 1;
  try {
    if (!await waitHealth()) throw new Error('smoke 서버 기동 실패\n' + out);
    console.log('\n=== [1/2] WS 스모크 (test/smoke.js) ===');
    const smoke = spawnSync(process.execPath, [path.join(__dirname, 'smoke.js')], {
      env: Object.assign({}, process.env, { WS: 'ws://127.0.0.1:' + PORT + '/ws' }), stdio: 'inherit'
    });
    if (smoke.status !== 0) throw new Error('smoke 실패');
    code = 0;
  } catch (e) {
    console.error(String(e && e.message || e));
    code = 1;
  } finally {
    try { srv.kill('SIGTERM'); } catch (e) { /* ignore */ }
    await wait(400);
    try { srv.kill('SIGKILL'); } catch (e) { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  if (code !== 0) process.exit(code);

  console.log('\n=== [2/2] 원격 동기화 가드 · GM API (test/sync.js) ===');
  const sync = spawnSync(process.execPath, [path.join(__dirname, 'sync.js')], { stdio: 'inherit' });
  process.exit(sync.status === 0 ? 0 : 1);
})();
