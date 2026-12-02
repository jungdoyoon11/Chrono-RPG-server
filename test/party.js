/* v2.3 유저 파티 (WS 서버 권위) 테스트 — 초대/수락/거절/탈퇴/강퇴 · HUD 상태 · 사냥/보스 협력 보너스
   실행: node test/party.js */
'use strict';
const { T, startServer, sha, wait } = require('./_helpers');
const t = T(), ok = t.ok;

(async () => {
  const srv = await startServer(3311);
  const h = (await srv.api('/health')).data;
  ok(h.version === '2.4.0', '/health version 2.4.0', h.version);
  const toks = {};
  for (const u of ['pa', 'pb', 'pc', 'pd', 'pe']) {
    const r = await srv.api('/api/register', { username: u + 'user', passwordHash: sha('pw1234'), nickname: u.toUpperCase() });
    toks[u] = r.data.token;
  }
  const A = await srv.client(toks.pa, '파티장A', 120);
  const B = await srv.client(toks.pb, '파티원B', 45);
  const Cc = await srv.client(toks.pc, '파티원C', 30);
  const D = await srv.client(toks.pd, '거절D', 20);
  const E = await srv.client(toks.pe, '외부E', 20);
  ok(A.id && B.id && Cc.id && D.id && E.id, 'WS 5명 인증');

  console.log('\n[1] 접속자 목록 · 초대 · 수락');
  A.send({ t: 'presence', map: { id: 'hunt:slime', kind: 'hunt', name: '슬라임 초원' }, hp: 500, hpMax: 800, level: 120 });
  B.send({ t: 'presence', map: { id: 'hunt:slime', kind: 'hunt', name: '슬라임 초원' }, hp: 300, hpMax: 300 });
  Cc.send({ t: 'presence', map: { id: 'hunt:mine', kind: 'hunt', name: '고블린 폐광' }, hp: 200, hpMax: 260 });
  await wait(100);
  A.send({ t: 'onlineList' });
  const ol = await A.wait((m) => m.t === 'online');
  ok(ol && ol.players.length === 4 && ol.players.some((p) => p.id === B.id && p.mapName === '슬라임 초원'), 'onlineList: 나를 제외한 접속자 4명 + 현재 맵', ol && ol.players.length);
  A.send({ t: 'partyInvite', target: B.id });
  const invB = await B.wait((m) => m.t === 'partyInvite');
  ok(invB && invB.from === A.id && invB.fromName === '파티장A' && invB.partyId, '초대 → 대상에게 partyInvite', invB && invB.partyId);
  ok(!!(await A.wait((m) => m.t === 'partyInviteSent')), '초대자에게 partyInviteSent');
  B.send({ t: 'partyAccept', partyId: invB.partyId });
  const stA = await A.waitNew((m) => m.t === 'party' && m.members && m.members.length === 2);
  ok(stA && stA.leader === A.id && stA.members.some((m) => m.id === B.id && m.name === '파티원B'), '수락 → 2인 파티 · 파티장 A');
  const mb = stA && stA.members.find((m) => m.id === A.id);
  ok(mb && mb.hp === 500 && mb.hpMax === 800 && mb.mapName === '슬라임 초원' && mb.level === 120, '파티 HUD 상태: HP · 닉네임 · 현재 맵 · 레벨(Lv.120 상한 해제 레벨 허용)', mb && JSON.stringify([mb.hp, mb.hpMax, mb.mapName]));
  ok(stA && stA.bonus && stA.bonus.sameMap === 1 && Math.abs(stA.bonus.exp - 0.1) < 1e-9 && Math.abs(stA.bonus.gold - 0.1) < 1e-9, '같은 맵 파티원 1명 → 경험치·골드 +10%', stA && JSON.stringify(stA.bonus));

  console.log('\n[2] 거절 · 정원 · 권한');
  A.send({ t: 'partyInvite', target: D.id });
  const invD = await D.wait((m) => m.t === 'partyInvite');
  D.send({ t: 'partyDecline', partyId: invD.partyId });
  const dec = await A.wait((m) => m.t === 'partyDeclined');
  ok(dec && dec.by === D.id && dec.byName === '거절D', '거절 → 초대자에게 partyDeclined');
  D.send({ t: 'partyAccept', partyId: invD.partyId });
  ok(!!(await D.wait((m) => m.t === 'err' && m.code === 'no_invite')), '거절한 초대는 수락 불가(no_invite)');
  B.send({ t: 'partyInvite', target: E.id });
  ok(!!(await B.wait((m) => m.t === 'err' && m.code === 'not_leader')), '파티원은 초대 불가(not_leader)');
  B.send({ t: 'partyKick', target: A.id });
  ok(!!(await B.wait((m) => m.t === 'err' && m.code === 'not_leader' && m.msg.indexOf('강퇴') >= 0)), '파티원은 강퇴 불가');
  A.send({ t: 'partyInvite', target: Cc.id });
  const invC = await Cc.wait((m) => m.t === 'partyInvite');
  Cc.send({ t: 'partyAccept', partyId: invC.partyId });
  const st3 = await B.waitNew((m) => m.t === 'party' && m.members && m.members.length === 3);
  ok(!!st3, '3인 파티');
  const cMine = st3 && st3.members.find((m) => m.id === Cc.id);
  ok(cMine && cMine.mapName === '고블린 폐광', '다른 맵 파티원도 HUD에 현재 맵 표시', cMine && cMine.mapName);
  ok(st3 && st3.bonus.sameMap === 1, '다른 맵 파티원은 사냥 보너스 제외 (B 기준 같은 맵 1명)', st3 && st3.bonus.sameMap);
  Cc.send({ t: 'presence', map: { id: 'hunt:slime', kind: 'hunt', name: '슬라임 초원' }, hp: 260, hpMax: 260 });
  const st3b = await B.waitNew((m) => m.t === 'party' && m.bonus && m.bonus.sameMap === 2, 2500);
  ok(st3b && Math.abs(st3b.bonus.exp - 0.2) < 1e-9, '파티원 합류(같은 맵 2명) → +20% (1초 주기 HUD 갱신)', st3b && JSON.stringify(st3b.bonus));
  E.send({ t: 'partyInvite', target: B.id });
  ok(!!(await E.wait((m) => m.t === 'err' && m.code === 'in_party')), '다른 파티에 있는 대상 초대 거부(in_party)');

  console.log('\n[3] 보스 협력');
  A.send({ t: 'create', mode: 'boss', bossId: 'slimeking', bossMaxHp: 10000, name: '파티 레이드' });
  const jA = await A.wait((m) => m.t === 'joined');
  B.send({ t: 'join', code: jA.code });
  await B.wait((m) => m.t === 'joined');
  await wait(150);
  A.send({ t: 'bossHit', dmg: 1000 });
  const bh = await B.wait((m) => m.t === 'boss' && m.by === A.id);
  ok(bh && bh.dmg === 1100 && bh.coop === 1 && bh.hp === 8900, '같은 보스 방 파티원 1명 → 보스 피해 +10% (서버 계산)', bh && bh.dmg);
  const stBoss = await A.waitNew((m) => m.t === 'party' && m.bonus && m.bonus.bossDmg > 0, 2500);
  ok(stBoss && Math.abs(stBoss.bonus.bossReward - 0.15) < 1e-9 && stBoss.members.find((m) => m.id === B.id).room === jA.code, '파티 HUD: 보스 방 코드 · 보스 보상 +15%', stBoss && JSON.stringify(stBoss.bonus));
  A.send({ t: 'bossHit', dmg: 9000 });
  const rw = await A.wait((m) => m.t === 'partyReward');
  const rwB = await B.wait((m) => m.t === 'partyReward');
  ok(rw && rw.kind === 'boss' && rw.mates === 1 && rw.mult === 0.15 && rwB, '보스 처치 → 파티 협력 보상(partyReward) 양쪽 지급', rw && JSON.stringify(rw));

  console.log('\n[4] 강퇴 · 탈퇴 · 해산 · 접속 종료');
  A.send({ t: 'partyKick', target: Cc.id });
  const kicked = await Cc.wait((m) => m.t === 'partyKicked');
  ok(kicked && kicked.by === A.id, '파티장 강퇴 → 대상에게 partyKicked');
  const st2 = await A.waitNew((m) => m.t === 'party' && m.members && m.members.length === 2);
  ok(st2 && !st2.members.some((m) => m.id === Cc.id), '강퇴 후 2인');
  A.send({ t: 'partyLeave' });
  const noteB = await B.wait((m) => m.t === 'partyNote' && m.reason === 'leave');
  const disB = await B.wait((m) => m.t === 'partyDisband');
  ok(noteB && disB, '파티장 탈퇴 → 1명 남아 자동 해산(partyDisband)');
  B.send({ t: 'partyState' });
  const empty = await B.waitNew((m) => m.t === 'party');
  ok(empty && empty.id === null && empty.members.length === 0, '해산 후 partyState = 빈 파티');
  /* 접속 종료 시 파티 이탈 */
  A.send({ t: 'partyInvite', target: B.id });
  const inv2 = await B.waitNew((m) => m.t === 'partyInvite');
  B.send({ t: 'partyAccept', partyId: inv2.partyId });
  await A.waitNew((m) => m.t === 'party' && m.members.length === 2);
  A.send({ t: 'partyInvite', target: E.id });
  const inv3 = await E.waitNew((m) => m.t === 'partyInvite');
  E.send({ t: 'partyAccept', partyId: inv3.partyId });
  await A.waitNew((m) => m.t === 'party' && m.members.length === 3);
  A.close();
  const newLead = await B.waitNew((m) => m.t === 'party' && m.members.length === 2, 2500);
  ok(newLead && newLead.leader !== A.id && (newLead.leader === B.id || newLead.leader === E.id), '파티장 접속 종료 → 파티장 위임 · 2인 유지', newLead && newLead.leader);
  /* 정원 4 */
  const F = await srv.client('', '게스트F', 5);
  const G = await srv.client('', '게스트G', 5);
  const lead = newLead.leader === B.id ? B : E;
  lead.send({ t: 'partyInvite', target: F.id });
  const iF = await F.wait((m) => m.t === 'partyInvite');
  F.send({ t: 'partyAccept', partyId: iF.partyId });
  await lead.waitNew((m) => m.t === 'party' && m.members.length === 3);
  lead.send({ t: 'partyInvite', target: Cc.id });
  const iC2 = await Cc.waitNew((m) => m.t === 'partyInvite');
  Cc.send({ t: 'partyAccept', partyId: iC2.partyId });
  await lead.waitNew((m) => m.t === 'party' && m.members.length === 4);
  lead.send({ t: 'partyInvite', target: G.id });
  ok(!!(await lead.wait((m) => m.t === 'err' && m.code === 'party_full')), '정원(4명) 초과 초대 거부(party_full)');

  [B, Cc, D, E, F, G].forEach((c) => c.close());
  await srv.stop();
  t.done(srv);
})().catch((e) => { console.error(e); process.exit(1); });
