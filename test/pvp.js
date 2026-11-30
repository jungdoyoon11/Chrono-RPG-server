/* PvP 결투(서버 권위) + 길드 검색 · 랭킹 · 세이브 호환 테스트
   실행: node test/pvp.js   (서버를 직접 띄움 · 임시 DATA_DIR) */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const SERVER = path.join(__dirname, '..', 'server.js');
const PORT = 3297;
const BASE = 'http://127.0.0.1:' + PORT;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let passes = 0, fails = 0;
function ok(c, label, extra) { console.log((c ? 'PASS' : 'FAIL') + ' — ' + label + (extra !== undefined ? ' (' + extra + ')' : '')); if (c) passes++; else fails++; }

async function api(p, body, token, method) {
  const r = await fetch(BASE + p, {
    method: method || (body ? 'POST' : 'GET'),
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, data: await r.json() };
}
function client(token, name, level, pvp) {
  return new Promise((resolve) => {
    const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws');
    const c = { ws, msgs: [], id: null, name };
    c.send = (o) => ws.send(JSON.stringify(o));
    c.wait = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 3000)) { const m = c.msgs.find(pred); if (m) return m; await wait(25); } return null; };
    c.last = (t) => { for (let i = c.msgs.length - 1; i >= 0; i--) if (c.msgs[i].t === t) return c.msgs[i]; return null; };
    ws.on('message', (d) => { const m = JSON.parse(String(d)); c.msgs.push(m); if (m.t === 'authOk') { c.id = m.id; resolve(c); } });
    ws.on('open', () => c.send({ t: 'auth', token, name, level, jobId: 'archer', pvp }));
  });
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrono-pvp-'));
  /* 구 세이브(v2.1) 호환: 기존 db.json 그대로 두고 기동 */
  const legacy = {
    version: 2,
    users: { olduser: { username: 'olduser', hash: sha(sha('pw1234')), role: 'user', createdAt: 1, chars: { 0: { name: '옛캐릭', level: 33, gold: 777, titles: { owned: ['lv10'], equipped: 'lv10', stats: {} } }, 1: null, 2: null } } },
    sessions: {}, stats: { logins: 0, registers: 0, saves: 0 }
  };
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(legacy));
  const proc = spawn(process.execPath, [SERVER], { env: Object.assign({}, process.env, { PORT: String(PORT), DATA_DIR: dir, STATIC_DIR: dir }), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; proc.stdout.on('data', (d) => { log += d; }); proc.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 80; i++) { try { const r = await fetch(BASE + '/health'); if (r.ok) break; } catch (e) { /* */ } await wait(100); }

  console.log('\n[0] 버전 · 구 세이브 호환');
  const h = await (await fetch(BASE + '/health')).json();
  ok(h.version === '2.2.0', '/health version 2.2.0', h.version);
  ok('initialSyncFailed' in h && h.syncTimeout === 12000, '/health 기존 필드(initialSyncFailed·syncTimeout 12000) 유지');
  /* 구 계정 로그인 (해시는 클라이언트 sha256 → 서버 저장 방식과 무관하게 register/login 으로 확인) */
  const regA = await api('/api/register', { username: 'duelA', passwordHash: sha('pw1234'), nickname: '결투A' });
  const regB = await api('/api/register', { username: 'duelB', passwordHash: sha('pw1234'), nickname: '결투B' });
  const regC = await api('/api/register', { username: 'watchC', passwordHash: sha('pw1234') });
  ok(regA.status === 201 && regB.status === 201, '결투용 계정 가입');
  const TA = regA.data.token, TB = regB.data.token, TC = regC.data.token;
  const saveRes = await api('/api/save', { slot: 0, data: legacy.users.olduser.chars[0] }, TA);
  const loadRes = await api('/api/load?slot=0', null, TA);
  ok(saveRes.status === 200 && loadRes.data.data.titles.equipped === 'lv10' && loadRes.data.data.level === 33, '구 형식 세이브(titles.equipped 문자열) 저장·로드 그대로');

  console.log('\n[1] 결투장 방 · 결투 신청/수락');
  const A = await client(TA, '결투A', 30, { atk: 900, def: 120, hpMax: 2400, crit: 0 });
  const B = await client(TB, '결투B', 30, { atk: 900, def: 120, hpMax: 2400, crit: 0 });
  const W = await client(TC, '관전C', 10, null);
  A.send({ t: 'create', mode: 'pvp', name: '테스트 결투장' });
  const joined = await A.wait((m) => m.t === 'joined');
  ok(joined && joined.mode === 'pvp' && joined.zoneName === '시간의 결투장', "mode:'pvp' 결투장 방 생성", joined && joined.code);
  B.send({ t: 'join', code: joined.code });
  W.send({ t: 'join', code: joined.code });
  await B.wait((m) => m.t === 'joined'); await W.wait((m) => m.t === 'joined');
  const qk = await client(TC, '빠른', 5, null);
  qk.send({ t: 'quick', mode: 'pvp' });
  const qj = await qk.wait((m) => m.t === 'joined');
  ok(qj && qj.mode === 'pvp', "quick mode:'pvp' → 결투장 방으로 입장", qj && qj.code);
  qk.ws.close();
  /* 사냥터 방에서는 결투 불가 */
  const H = await client(TC, '사냥꾼', 5, null);
  H.send({ t: 'create', mode: 'hunt', zoneId: 'slime' });
  await H.wait((m) => m.t === 'joined');
  H.send({ t: 'pvpChallenge', target: 'nobody' });
  const notArena = await H.wait((m) => m.t === 'err' && m.code === 'not_arena');
  ok(!!notArena, '사냥터 방에서 pvpChallenge 거부(not_arena)');
  H.ws.close();

  A.send({ t: 'pos', x: 500, y: 500, dir: 1, hp: 100, hpMax: 100, mp: 1, mpMax: 1 });
  B.send({ t: 'pos', x: 600, y: 500, dir: -1, hp: 100, hpMax: 100, mp: 1, mpMax: 1 });
  await wait(80);
  A.send({ t: 'pvpChallenge', target: B.id });
  const inv = await B.wait((m) => m.t === 'pvpInvite');
  ok(inv && inv.from === A.id && inv.fromName === '결투A', 'pvpChallenge → 상대에게 pvpInvite');
  B.send({ t: 'pvpAccept', inviteId: inv.inviteId });
  const st = await A.wait((m) => m.t === 'pvpStart');
  const stW = await W.wait((m) => m.t === 'pvpStart');
  ok(st && st.a.id === A.id && st.b.id === B.id && st.countdown === 3000, 'pvpAccept → pvpStart (3초 카운트다운)');
  ok(!!stW, '같은 방 관전자에게도 pvpStart 브로드캐스트');
  ok(st && st.a.hp === 4800 && st.a.hpMax === 4800, '서버 결투 HP = 정화된 최대HP × 2', st && st.a.hpMax);
  /* 과장 신고 스탯 정화 */
  const cheat = await client(TC, '치터', 1, { atk: 99999999, def: 9999999, hpMax: 999999999, crit: 1 });
  W.send({ t: 'leave' });
  cheat.send({ t: 'join', code: joined.code });
  await cheat.wait((m) => m.t === 'joined');
  cheat.ws.close();

  console.log('\n[2] 서버 권위 판정 (카운트다운·쿨다운·사거리·HP)');
  A.send({ t: 'pvpHit', duelId: st.id, kind: 'atk', pow: 1, range: 140 });
  await wait(150);
  ok(!A.msgs.some((m) => m.t === 'pvpHp'), '카운트다운 중 타격 무시');
  await wait(3000);
  A.send({ t: 'pvpHit', duelId: st.id, kind: 'atk', pow: 99, range: 9999 });
  const hp1 = await B.wait((m) => m.t === 'pvpHp' && m.target === B.id);
  ok(hp1 && hp1.dmg > 0 && hp1.hp === 4800 - hp1.dmg && hp1.knock > 0, '평타 → 서버가 피해 계산·HP 감소·넉백', hp1 && hp1.dmg);
  ok(hp1 && hp1.dmg <= 560, 'pow/range 과장 신고는 서버 상한으로 정화(평타 배율 상한·치명 포함 ≤560)', hp1 && hp1.dmg);
  A.send({ t: 'pvpHit', duelId: st.id, kind: 'atk', pow: 1, range: 140 });
  const rej = await A.wait((m) => m.t === 'pvpReject' && m.why === 'cooldown');
  ok(!!rej, '평타 최소 간격(300ms) 쿨다운 거부');
  await wait(320);
  A.send({ t: 'pvpHit', duelId: st.id, kind: 'sk', sid: 'arrow_volley', pow: 1.45, cd: 5, range: 400 });
  const sk1 = await B.wait((m) => m.t === 'pvpHp' && m.kind === 'sk');
  ok(sk1 && sk1.dmg > 0, '스킬 타격 판정', sk1 && sk1.dmg);
  A.send({ t: 'pvpHit', duelId: st.id, kind: 'sk', sid: 'arrow_volley', pow: 1.45, cd: 0.01, range: 400 });
  const rej2 = await A.wait((m) => m.t === 'pvpReject' && m.sid === 'arrow_volley');
  ok(!!rej2, '스킬 쿨다운(첫 신고값 고정) 서버 거부 — cd 조작 무시');
  B.send({ t: 'pos', x: 1600, y: 500, dir: -1, hp: 100, hpMax: 100, mp: 1, mpMax: 1 });
  await wait(80);
  A.send({ t: 'pvpHit', duelId: st.id, kind: 'atk', pow: 1, range: 140 });
  const rr = await A.wait((m) => m.t === 'pvpReject' && m.why === 'range');
  ok(!!rr, '사거리 밖 타격 거부(range)', rr && rr.dist);
  B.send({ t: 'pos', x: 600, y: 500, dir: -1, hp: 100, hpMax: 100, mp: 1, mpMax: 1 });
  await wait(80);
  B.send({ t: 'pvpPotion', duelId: st.id, pct: 5 });
  const pot = await B.wait((m) => m.t === 'pvpHp' && m.heal);
  ok(pot && pot.heal <= 4800 * 0.6 && pot.hp <= 4800, '결투 중 포션 회복(서버 상한 60%)', pot && pot.heal);
  B.send({ t: 'pvpPotion', duelId: st.id, pct: 0.3 });
  const potRej = await B.wait((m) => m.t === 'pvpReject' && m.why === 'potion_cd');
  ok(!!potRej, '결투 포션 쿨다운 8초 서버 거부');

  console.log('\n[3] 승패 판정 · 전적 저장');
  let guard = 0;
  while (!A.msgs.some((m) => m.t === 'pvpEnd') && guard++ < 120) {
    A.send({ t: 'pvpHit', duelId: st.id, kind: 'atk', pow: 1.3, range: 140 });
    await wait(310);
  }
  const end = await A.wait((m) => m.t === 'pvpEnd', 1000);
  ok(end && end.winner === A.id && end.reason === 'ko', 'HP 0 → pvpEnd (K.O. · 승자 A)', end && end.reason);
  const recA = await A.wait((m) => m.t === 'pvpRecord');
  const recB = await B.wait((m) => m.t === 'pvpRecord');
  ok(recA && recA.wins === 1 && recA.losses === 0 && recB && recB.losses === 1, 'pvpRecord 전적 전송 (A 1승 · B 1패)');
  A.send({ t: 'pvpHit', duelId: st.id, kind: 'atk', pow: 1, range: 140 });
  await wait(150);
  ok(A.msgs.filter((m) => m.t === 'pvpEnd').length === 1, '종료 후 추가 타격 무시');
  const meA = await api('/api/me', null, TA);
  ok(meA.data.user.pvpWins === 1 && meA.data.user.pvpLosses === 0, 'DB 저장: /api/me pvpWins/pvpLosses', JSON.stringify([meA.data.user.pvpWins, meA.data.user.pvpLosses]));
  /* 항복 · 이탈 */
  A.send({ t: 'pvpChallenge', target: B.id });
  const inv2 = await B.wait((m) => m.t === 'pvpInvite' && m.inviteId !== inv.inviteId);
  await wait(50);
  B.send({ t: 'pvpAccept', inviteId: inv2.inviteId });
  await A.wait((m) => m.t === 'pvpStart' && m.id !== st.id);
  B.send({ t: 'pvpEnd' });
  const end2 = await A.wait((m) => m.t === 'pvpEnd' && m.reason === 'surrender');
  ok(end2 && end2.winner === A.id, 'pvpEnd(항복) → 상대 승리');
  A.send({ t: 'pvpChallenge', target: B.id });
  const inv3 = await B.wait((m) => m.t === 'pvpInvite' && m.inviteId !== inv2.inviteId && m.inviteId !== inv.inviteId);
  B.send({ t: 'pvpAccept', inviteId: inv3.inviteId });
  await A.wait(() => A.msgs.filter((x) => x.t === 'pvpStart').length >= 3);
  B.ws.close();
  const end3 = await A.wait((m) => m.t === 'pvpEnd' && m.reason === 'forfeit', 3000);
  ok(end3 && end3.winner === A.id, '결투 중 이탈 → 부전승(forfeit)');
  await wait(200);
  const rank = await api('/api/pvp/rank');
  ok(rank.data.rank[0].username === 'duela' || rank.data.rank[0].username === 'duelA', 'GET /api/pvp/rank 랭킹 1위', rank.data.rank[0] && rank.data.rank[0].wins + '승');
  ok(rank.data.rank[0].wins === 3, '누적 3승 저장', rank.data.rank[0].wins);
  A.ws.close(); W.ws.close();

  console.log('\n[4] 클랜(길드) 검색 · 등록 · 가입');
  const all = await api('/api/guilds');
  ok(all.status === 200 && all.data.guilds.length >= 4, 'GET /api/guilds 목록(NPC 4개 포함)', all.data.guilds.length);
  const s1 = await api('/api/guilds?q=' + encodeURIComponent('달빛'));
  ok(s1.data.guilds.length === 1 && s1.data.guilds[0].id === 'npc_moon', '이름 검색 "달빛"');
  const s2 = await api('/api/guilds?q=steel');
  ok(s2.data.guilds.length === 1 && s2.data.guilds[0].tag === 'STEEL', '태그 검색 대소문자 무시 "steel"');
  const noAuth = await api('/api/guilds', { id: 'g_abc123', name: '무인증', tag: 'NOA' });
  ok(noAuth.status === 401, '등록은 로그인 필요(401)');
  const bad = await api('/api/guilds', { id: 'bad id', name: 'x', tag: '!!' }, TA);
  ok(bad.status === 400, '잘못된 이름/태그 400');
  const mk = await api('/api/guilds', { id: 'g_testclan1', name: '시간 여행자', tag: 'TIME', emblem: '⏰', desc: '테스트 클랜', level: 3 }, TA);
  ok(mk.status === 200 && mk.data.guild.tag === 'TIME' && mk.data.guild.members === 1, '클랜 등록(소유자 자동 가입)');
  const dupTag = await api('/api/guilds', { id: 'g_testclan2', name: '다른 이름', tag: 'time' }, TC);
  ok(dupTag.status === 409, '태그 중복 409');
  const dupName = await api('/api/guilds', { id: 'g_testclan3', name: '시간 여행자', tag: 'ZZZ' }, TC);
  ok(dupName.status === 409, '이름 중복 409');
  const other = await api('/api/guilds', { id: 'g_testclan1', name: '탈취', tag: 'HACK' }, TC);
  ok(other.status === 403, '타인 클랜 수정 금지 403');
  const s3 = await api('/api/guilds?q=' + encodeURIComponent('여행'));
  ok(s3.data.guilds.some((g) => g.id === 'g_testclan1'), '유저 클랜 이름 부분 검색 "여행"');
  const s4 = await api('/api/guilds?q=tim');
  ok(s4.data.guilds.some((g) => g.id === 'g_testclan1'), '유저 클랜 태그 부분 검색 "tim"');
  const jn = await api('/api/guilds/join', { id: 'g_testclan1' }, TC);
  ok(jn.status === 200 && jn.data.guild.members === 2, '가입 → 멤버 수 2');
  const jnpc = await api('/api/guilds/join', { id: 'npc_chrono' }, TC);
  ok(jnpc.status === 200, 'NPC 길드 가입(이전 길드 자동 탈퇴)');
  const after = await api('/api/guilds?q=TIME');
  ok(after.data.guilds[0].members === 1, '이전 클랜 멤버 수 감소', after.data.guilds[0].members);
  const nf = await api('/api/guilds/join', { id: 'g_nothing' }, TC);
  ok(nf.status === 404, '없는 길드 가입 404');
  const lv = await api('/api/guilds/leave', {}, TC);
  ok(lv.status === 200, '탈퇴');

  const jn2 = await api('/api/guilds/join', { id: 'g_testclan1' }, TC);
  const adm = (await api('/api/login', { username: 'admin', passwordHash: sha('admin1234!!') })).data.token;
  const del = await api('/api/admin/delete-user', { username: 'watchC' }, adm);
  const afterDel = await api('/api/guilds?q=TIME');
  ok(jn2.data.guild.members === 2 && del.status === 200 && afterDel.data.guilds[0].members === 1, '관리자 계정 삭제 → 클랜 멤버에서도 제거', afterDel.data.guilds[0].members);

  console.log('\n[5] 재기동 후 영속성');
  proc.kill('SIGTERM');
  await new Promise((r) => proc.on('exit', r));
  const proc2 = spawn(process.execPath, [SERVER], { env: Object.assign({}, process.env, { PORT: String(PORT), DATA_DIR: dir, STATIC_DIR: dir }), stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { const r = await fetch(BASE + '/health'); if (r.ok) break; } catch (e) { /* */ } await wait(100); }
  const s5 = await api('/api/guilds?q=TIME');
  ok(s5.data.guilds.length === 1 && s5.data.guilds[0].name === '시간 여행자', '재기동 후 클랜 유지(db.guilds)');
  const meA2 = await api('/api/me', null, TA);
  ok(meA2.data.user.pvpWins === 3, '재기동 후 PvP 전적 유지', meA2.data.user.pvpWins);
  const old = await api('/api/admin/users', null, (await api('/api/login', { username: 'admin', passwordHash: sha('admin1234!!') })).data.token);
  const ou = old.data.users.find((u) => u.username === 'olduser');
  ok(ou && ou.slots[0] && ou.slots[0].level === 33, '기존(v2.1) 유저·세이브 그대로 유지', ou && ou.slots[0] && ou.slots[0].level);
  proc2.kill('SIGTERM');
  await wait(300);

  console.log('\n' + passes + ' PASS / ' + fails + ' FAIL');
  console.log(fails === 0 ? 'ALL PASS' : 'SOME FAIL');
  if (fails) console.log(log.slice(-1500));
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
