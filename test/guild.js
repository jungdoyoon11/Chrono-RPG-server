/* v2.3 길드 멤버 목록(서버 관리) 테스트 — /api/guilds?id= · /api/guilds/members
   닉네임 · 레벨 · 역할 · 기여도 · 접속 상태 · 가입/탈퇴/이동 · 구 세이브 호환
   실행: node test/guild.js */
'use strict';
const { T, startServer, sha, wait } = require('./_helpers');
const t = T(), ok = t.ok;

(async () => {
  /* 구 세이브: v2.2 에서 NPC 길드(npc_moon)에 가입한 캐릭터 (서버 멤버 기록 없음) */
  const legacy = {
    version: 2,
    users: { legacyu: { username: 'legacyu', hash: sha(sha('pw1234')), nickname: '옛유저', role: 'user', createdAt: 1, chars: { 0: { name: '달빛옛캐', level: 61, jobId: 'assassin', guild: { id: 'npc_moon', name: '달빛 사냥꾼', points: 12 } }, 1: null, 2: null }, charUpdated: { 0: 5 } } },
    sessions: {}, stats: { logins: 0, registers: 0, saves: 0 }
  };
  const srv = await startServer(3315, {}, legacy);
  const tk = {};
  for (const [u, n] of [['gowner', '길마'], ['gmem1', '멤버1'], ['gmem2', '멤버2'], ['gout', '외부']]) {
    tk[u] = (await srv.api('/api/register', { username: u, passwordHash: sha('pw1234'), nickname: n })).data.token;
  }
  console.log('\n[1] 길드 창설 · 가입 · 멤버 목록');
  let r = await srv.api('/api/guilds', { id: 'g_realtest', name: '실제 멤버단', tag: 'REAL', emblem: '🏰', level: 3 }, tk.gowner);
  ok(r.status === 200 && r.data.guild.members === 1, '창설 → 멤버 1 (길드장)', r.data.guild && r.data.guild.members);
  await srv.api('/api/save', { slot: 0, data: { name: '길마캐릭', level: 88, jobId: 'warlord', guild: { id: 'g_realtest', name: '실제 멤버단', points: 30, contrib: 540 } } }, tk.gowner);
  r = await srv.api('/api/guilds/join', { id: 'g_realtest' }, tk.gmem1);
  ok(r.status === 200 && r.data.guild.members === 2, '가입 → 멤버 2', r.data.guild && r.data.guild.members);
  await srv.api('/api/save', { slot: 0, data: { name: '멤버원', level: 42, jobId: 'archer', guild: { id: 'g_realtest', name: '실제 멤버단', contrib: 120 } } }, tk.gmem1);
  /* 멤버2는 join API 없이 세이브만으로 가입(오프라인 가입 후 동기화) */
  await srv.api('/api/save', { slot: 1, data: { name: '멤버투', level: 15, jobId: 'mage', guild: { id: 'g_realtest', name: '실제 멤버단', contrib: 7 } } }, tk.gmem2);
  const ws1 = await srv.client(tk.gmem1, '멤버원', 42);
  ws1.send({ t: 'presence', map: { id: 'hunt:mine', kind: 'hunt', name: '고블린 폐광' } });
  await wait(150);
  r = await srv.api('/api/guilds?id=g_realtest');
  const ms = r.data && r.data.members;
  ok(r.status === 200 && ms && ms.length === 3 && r.data.count === 3, 'GET /api/guilds?id= → 실제 가입 멤버 3명', ms && ms.length);
  const lead = ms && ms[0];
  ok(lead && lead.username === 'gowner' && lead.role === 'leader' && lead.roleName === '길드장' && lead.nickname === '길마캐릭' && lead.level === 88 && lead.jobId === 'warlord', '길드장: 닉네임(캐릭터)·레벨·직업·역할', lead && JSON.stringify([lead.nickname, lead.level, lead.role]));
  ok(lead && lead.contribution === 540, '기여도(세이브 guild.contrib)', lead && lead.contribution);
  const m1 = ms && ms.find((m) => m.username === 'gmem1');
  ok(m1 && m1.online === true && m1.map === '고블린 폐광' && m1.role === 'member' && m1.contribution === 120 && m1.level === 42, '접속 중 멤버: online · 현재 맵 · 기여도', m1 && JSON.stringify([m1.online, m1.map, m1.contribution]));
  const m2 = ms && ms.find((m) => m.username === 'gmem2');
  ok(m2 && m2.online === false && m2.nickname === '멤버투' && m2.level === 15, '오프라인 멤버 + 세이브로 가입한 멤버도 포함', m2 && m2.nickname);
  ok(ms && ms.findIndex((m) => m.username === 'gmem1') === 1, '정렬: 길드장 → 접속 중 → 기여도');
  ok(ms && !ms.some((m) => m.username === 'gout' || m.username === 'admin'), '미가입 계정은 목록에 없음');
  const alias = await srv.api('/api/guilds/members?id=g_realtest');
  ok(alias.status === 200 && alias.data.members.length === 3 && alias.data.online === 1, '/api/guilds/members 별칭 · online 수', alias.data.online);
  const list = await srv.api('/api/guilds?q=REAL');
  ok(list.data.guilds[0].members === 3, '검색 목록의 멤버 수도 실제 인원(3)', list.data.guilds[0].members);
  ok((await srv.api('/api/guilds?id=nope')).status === 404, '없는 길드 → 404');

  console.log('\n[2] NPC 길드 · 구 세이브 호환');
  r = await srv.api('/api/guilds?id=npc_moon');
  ok(r.status === 200 && r.data.members.length === 1 && r.data.members[0].nickname === '달빛옛캐' && r.data.members[0].level === 61, '구 세이브(v2.2) 캐릭터의 NPC 길드 가입도 실제 멤버로 표시', r.data.members && r.data.members.length);
  ok(r.data.members[0].contribution === 12, '구 세이브 길드 포인트 → 기여도 폴백', r.data.members[0].contribution);
  ok(!r.data.members.some((m) => /NPC|발두르|아이리스/.test(m.nickname)), 'NPC 가짜 멤버(로컬 시드) 미포함');
  await srv.api('/api/guilds/join', { id: 'npc_steel' }, tk.gout);
  r = await srv.api('/api/guilds?id=npc_steel');
  ok(r.data.members.length === 1 && r.data.members[0].username === 'gout' && r.data.guild.members === 1, 'NPC 길드 가입도 서버가 기록', r.data.members.length);

  console.log('\n[3] 탈퇴 · 이동');
  await srv.api('/api/guilds/leave', {}, tk.gmem1);
  r = await srv.api('/api/guilds?id=g_realtest');
  ok(r.data.members.length === 2 && !r.data.members.some((m) => m.username === 'gmem1'), '탈퇴 API → 목록에서 제거 (세이브에 길드가 남아 있어도)', r.data.members.length);
  await srv.api('/api/save', { slot: 1, data: { name: '멤버투', level: 16, jobId: 'mage', guild: null } }, tk.gmem2);
  r = await srv.api('/api/guilds?id=g_realtest');
  ok(r.data.members.length === 1, '세이브에서 길드 탈퇴(guild:null) → 목록에서 제거', r.data.members.length);
  await srv.api('/api/save', { slot: 0, data: { name: '이동캐', level: 20, guild: { id: 'npc_moon', name: '달빛 사냥꾼' } } }, tk.gout);
  const steel = await srv.api('/api/guilds?id=npc_steel');
  const moon = await srv.api('/api/guilds?id=npc_moon');
  ok(steel.data.members.length === 0 && moon.data.members.length === 2, '길드 이동(세이브) → 이전 길드 제외 · 새 길드 포함', JSON.stringify([steel.data.members.length, moon.data.members.length]));

  console.log('\n[4] 재기동 후 유지');
  await srv.stop();
  const fs = require('fs'), path = require('path');
  const dbx = JSON.parse(fs.readFileSync(path.join(srv.dir, 'db.json'), 'utf8'));
  const srv2 = await startServer(3316, {}, dbx);
  r = await srv2.api('/api/guilds?id=g_realtest');
  ok(r.status === 200 && r.data.members.length === 1 && r.data.members[0].role === 'leader', '재기동 후 길드 멤버십 유지 (users[].guild · guilds[].members)');
  ws1.close();
  await srv2.stop();
  t.done(srv);
})().catch((e) => { console.error(e); process.exit(1); });
