/* v2.3 서버 테스트 공용 헬퍼 (서버를 임시 DATA_DIR 로 직접 기동) */
'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const SERVER = path.join(__dirname, '..', 'server.js');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function T() {
  const t = { passes: 0, fails: 0 };
  t.ok = (c, label, extra) => { console.log((c ? 'PASS' : 'FAIL') + ' — ' + label + (extra !== undefined ? ' (' + extra + ')' : '')); if (c) t.passes++; else t.fails++; };
  t.done = (srv) => {
    console.log('\n' + t.passes + ' PASS / ' + t.fails + ' FAIL');
    console.log(t.fails === 0 ? 'ALL PASS' : 'SOME FAIL');
    if (t.fails && srv) console.log(srv.log().slice(-2000));
    process.exit(t.fails ? 1 : 0);
  };
  return t;
}

async function startServer(port, env, preDb) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrono23-'));
  if (preDb) fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(preDb));
  const proc = spawn(process.execPath, [SERVER], {
    env: Object.assign({}, process.env, { PORT: String(port), DATA_DIR: dir, STATIC_DIR: dir, DB_SYNC_DEBOUNCE: '60000' }, env || {}),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 150; i++) { try { const r = await fetch(base + '/health'); if (r.ok) break; } catch (e) { /* retry */ } await wait(100); }
  const srv = { proc, dir, port, base, log: () => out };
  srv.api = async (p, body, token, method) => {
    const r = await fetch(base + p, {
      method: method || (body ? 'POST' : 'GET'),
      headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
      body: body ? JSON.stringify(body) : undefined
    });
    let data = null; try { data = await r.json(); } catch (e) { data = null; }
    return { status: r.status, data };
  };
  srv.stop = () => new Promise((r) => { proc.on('exit', r); proc.kill('SIGTERM'); setTimeout(r, 4000); });
  srv.client = (token, name, level, extra) => new Promise((resolve) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
    const c = { ws, msgs: [], id: null, name };
    c.send = (o) => ws.send(JSON.stringify(o));
    c.wait = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 3000)) { for (let i = c.msgs.length - 1; i >= 0; i--) if (pred(c.msgs[i])) return c.msgs[i]; await wait(25); } return null; };
    c.waitNew = async (pred, ms) => { const from = c.msgs.length; const t0 = Date.now(); while (Date.now() - t0 < (ms || 3000)) { for (let i = from; i < c.msgs.length; i++) if (pred(c.msgs[i])) return c.msgs[i]; await wait(25); } return null; };
    c.close = () => { try { ws.close(); } catch (e) { /* */ } };
    ws.on('message', (d) => { const m = JSON.parse(String(d)); c.msgs.push(m); if (m.t === 'authOk') { c.id = m.id; resolve(c); } });
    ws.on('open', () => c.send(Object.assign({ t: 'auth', token: token || '', name, level: level || 1, jobId: 'archer' }, extra || {})));
  });
  return srv;
}

/* 가짜 Google Apps Script (DB_SYNC_URL) */
function mockGas(port) {
  const st = { mode: 'ok', db: { users: {}, sessions: {}, stats: {} }, loads: 0, saves: 0, saveLog: [] };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      if (msg.action === 'load') st.loads++;
      if (msg.action === 'save') { st.saves++; st.saveLog.push({ at: Date.now(), db: msg.db }); }
      if (st.mode === 'fail') { res.writeHead(500); res.end('boom'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (msg.action === 'load') { res.end(JSON.stringify({ ok: true, db: st.db })); return; }
      if (msg.action === 'save') { st.db = msg.db; res.end(JSON.stringify({ ok: true, saved: true })); return; }
      res.end(JSON.stringify({ ok: false }));
    });
  });
  srv.listen(port);
  st.url = 'http://127.0.0.1:' + port + '/exec';
  st.close = () => srv.close();
  return st;
}

module.exports = { T, startServer, mockGas, sha, wait };
