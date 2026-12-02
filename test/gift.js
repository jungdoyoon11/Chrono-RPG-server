/* v2.4 유저 간 선물 API 테스트
   - POST /api/gifts/send · GET /api/gifts(mail) · POST /api/gifts/claim {mail:true}
   - 서버 권위 차감/지급(저장된 세이브 기준) · 영속 DB · DB_SYNC 원격 반영 · WS 실시간 통보 · 오프라인 선물함
   - 음수/0/소수/NaN/문자열/보유량 초과/자기 자신/미존재 유저/알 수 없는 아이템/레벨 제한/빈도 제한/일일 한도/중복 수령/동시 수령
   - 선물 원장(giftLedger): 차감 이전에 만들어진 늦은 세이브가 도착해도 차감이 되돌아가지 않음 · 구 세이브 호환
   실행: node test/gift.js */
'use strict';
const fs = require('fs');
const path = require('path');
const { T, startServer, mockGas, sha, wait } = require('./_helpers');
const t = T(), ok = t.ok;

(async () => {
  const gas = mockGas(3394);
  const srv = await startServer(3321, { DB_SYNC_URL: gas.url, DB_SYNC_DEBOUNCE: '200' });
  const h = (await srv.api('/health')).data;
  ok(h.version === '2.4.0' && h.syncTimeout === 12000 && h.initialSyncFailed === false, '/health 2.4.0 · syncTimeout 12000 · initialSyncFailed=false', h.version);

  const mk = async (u, nick) => (await srv.api('/api/register', { username: u, passwordHash: sha('pw1234'), nickname: nick })).data.token;
  const TA = await mk('giver', '주는이'), TB = await mk('taker', '받는이'), TC = await mk('lowlv', '새싹');
  const TD = await mk('dupe1', '쌍둥이'), TE = await mk('dupe2', '쌍둥이');
  const saveA = { name: '주는캐릭', level: 30, gold: 100000, stones: 500, rebirth: { count: 0, shards: 40, perks: {} }, items: { scroll_luck: 5, mat_slime: 30, seed_world: 1 } };
  await srv.api('/api/save', { slot: 0, data: saveA }, TA);
  await srv.api('/api/save', { slot: 0, data: { name: '받는캐릭', level: 12, gold: 1000, stones: 10, items: { potion_hp: 2 } } }, TB);
  await srv.api('/api/save', { slot: 0, data: { name: '새싹캐릭', level: 2, gold: 9999, stones: 99 } }, TC);
  /* 구 세이브(v2.3, 신규 필드 없음)도 그대로 로드 */
  const ldA = await srv.api('/api/load?slot=0', null, TA);
  ok(ldA.status === 200 && ldA.data.data.gold === 100000 && ldA.data.data.v6giftSeq === undefined, '구 세이브(v6giftSeq 없음) 그대로 저장·로드');

  console.log('\n[1] 검증 · 어뷰징 차단');
  const send = (body, tok) => srv.api('/api/gifts/send', Object.assign({ slot: 0 }, body), tok === undefined ? TA : tok);
  let r = await send({ to: 'taker', gold: 100 }, null);
  ok(r.status === 401, '토큰 없이 → 401');
  r = await send({ to: 'taker', gold: -100 });
  ok(r.status === 400 && r.data.error === 'bad_amount', '음수 → 400 bad_amount');
  r = await send({ to: 'taker', gold: 0 });
  ok(r.status === 400 && r.data.error === 'empty_gift', '0 → 400 empty_gift');
  r = await send({ to: 'taker', gold: 10.5 });
  ok(r.status === 400 && r.data.error === 'bad_amount', '소수 → 400 bad_amount');
  r = await send({ to: 'taker', gold: 'NaN' });
  ok(r.status === 400 && r.data.error === 'bad_amount', '"NaN" 문자열 → 400 bad_amount');
  r = await send({ to: 'taker', gold: '100' });
  ok(r.status === 400 && r.data.error === 'bad_amount', '숫자 문자열 "100" → 400 (정수 number 만 허용)');
  r = await send({ to: 'taker', gold: 1e300 });
  ok(r.status === 400 && (r.data.error === 'over_limit' || r.data.error === 'bad_amount'), '천문학적 수량 → 400', r.data.error);
  r = await send({ to: 'taker', stones: Infinity });
  ok(r.status === 400, 'Infinity(→null) → 400', r.data.error);
  r = await send({ to: 'taker', gold: 100001 });
  ok(r.status === 400 && r.data.error === 'insufficient' && r.data.field === 'gold', '보유 골드 초과 → 400 insufficient');
  r = await send({ to: 'taker', items: { scroll_luck: 6 } });
  ok(r.status === 400 && r.data.error === 'insufficient', '보유 아이템 초과 → 400 insufficient');
  r = await send({ to: 'taker', items: { hacker_sword: 1 } });
  ok(r.status === 400 && r.data.error === 'unknown_item', '알 수 없는 아이템 id → 400 unknown_item');
  r = await send({ to: 'taker', items: { seed_world: 1 } });
  ok(r.status === 400 && r.data.error === 'unknown_item', '선물 불가 아이템(seed_world) → 400 unknown_item');
  r = await send({ to: 'taker', items: { scroll_luck: -1 } });
  ok(r.status === 400 && r.data.error === 'bad_amount', '아이템 음수 수량 → 400');
  r = await send({ to: 'taker', items: ['scroll_luck'] });
  ok(r.status === 400 && r.data.error === 'bad_items', '아이템 배열 형식 → 400 bad_items');
  r = await send({ to: 'giver', gold: 10 });
  ok(r.status === 400 && r.data.error === 'self_gift', '자기 자신(아이디) → 400 self_gift');
  r = await send({ to: '주는이', gold: 10 });
  ok(r.status === 400 && r.data.error === 'self_gift', '자기 자신(닉네임) → 400 self_gift');
  r = await send({ to: 'nobody_here', gold: 10 });
  ok(r.status === 404 && r.data.error === 'unknown_recipient', '존재하지 않는 유저 → 404 unknown_recipient');
  r = await send({ to: '쌍둥이', gold: 10 });
  ok(r.status === 400 && r.data.error === 'ambiguous_recipient', '중복 닉네임 → 400 ambiguous_recipient (아이디로 보내기 안내)');
  r = await send({ to: 'lowlv', gold: 10 }, TC);
  ok(r.status === 400 && r.data.error === 'self_gift', '(새싹) 자기 자신 우선 차단');
  r = await send({ to: 'taker', gold: 10 }, TC);
  ok(r.status === 403 && r.data.error === 'level_too_low', 'Lv.5 미만 캐릭터 → 403 level_too_low');
  r = await srv.api('/api/gifts/send', { slot: 2, to: 'taker', gold: 10 }, TA);
  ok(r.status === 400 && r.data.error === 'no_character', '빈 슬롯 → 400 no_character');
  const afterFail = (await srv.api('/api/load?slot=0', null, TA)).data.data;
  ok(afterFail.gold === 100000 && afterFail.stones === 500 && afterFail.items.scroll_luck === 5, '실패한 요청은 아무것도 차감하지 않음');

  console.log('\n[2] 온라인 수신자: 실시간 WS 통보');
  const wsB = await srv.client(TB, '받는캐릭', 12);
  const syncBefore = gas.saves;
  r = await send({ to: 'taker', gold: 25000, stones: 100, shards: 15, items: { scroll_luck: 2, mat_slime: 10 }, msg: '힘내! <b>' });
  ok(r.status === 200 && r.data.ok && r.data.live === 1 && r.data.pending === 1, '선물 전송 성공 · 실시간 1명 · 선물함 1건', JSON.stringify([r.status, r.data.live, r.data.pending]));
  ok(r.data.balance.gold === 75000 && r.data.balance.stones === 400 && r.data.balance.shards === 25 && r.data.balance.items.scroll_luck === 3, '서버 권위 차감 결과 반환 (골드·강화석·파편·아이템)', JSON.stringify(r.data.balance));
  ok(r.data.seq === 1 && r.data.gift.msg.indexOf('<') < 0, '원장 seq=1 · 메시지 HTML 제거', r.data.gift.msg);
  const push = await wsB.wait((m) => m.t === 'userGift' && m.gift, 3000);
  ok(push && push.gift.gold === 25000 && push.gift.from === '주는이' && push.pending === 1, 'WS userGift 실시간 통보(보낸 사람 닉네임 · 내용 · 대기 수)', push && push.gift.from);
  const storedA = (await srv.api('/api/load?slot=0', null, TA)).data.data;
  ok(storedA.gold === 75000 && storedA.stones === 400 && storedA.rebirth.shards === 25 && storedA.items.scroll_luck === 3 && storedA.items.mat_slime === 20 && storedA.v6giftSeq === 1, '보낸 사람 저장 세이브에서 실제 차감(영속)');

  console.log('\n[3] 늦게 도착한 구 세이브 보정 (giftLedger)');
  const stale = JSON.parse(JSON.stringify(saveA)); /* 선물 전 상태 · v6giftSeq 없음 */
  stale.level = 31;
  r = await srv.api('/api/save', { slot: 0, data: stale }, TA);
  ok(r.status === 200 && r.data.giftSeq === 1 && Array.isArray(r.data.giftAdjust) && r.data.giftAdjust.length === 1, '선물 이전 세이브 → 서버가 누락 차감 재적용 · giftAdjust 반환');
  const fixedA = (await srv.api('/api/load?slot=0', null, TA)).data.data;
  ok(fixedA.gold === 75000 && fixedA.items.scroll_luck === 3 && fixedA.level === 31, '차감이 되돌아가지 않음 (다른 변경은 반영: Lv.31)', JSON.stringify([fixedA.gold, fixedA.level]));
  fixedA.gold = 76000; /* 차감 반영된 클라이언트(seq=1)의 정상 세이브 */
  r = await srv.api('/api/save', { slot: 0, data: fixedA }, TA);
  ok(r.status === 200 && !r.data.giftAdjust && (await srv.api('/api/load?slot=0', null, TA)).data.data.gold === 76000, '최신 seq 세이브는 그대로 저장 (이중 차감 없음)');

  console.log('\n[4] 오프라인 수신자: 선물함 → 수령');
  wsB.close(); await wait(200);
  r = await send({ to: '받는캐릭', gold: 1000, items: { mat_slime: 5 } });
  ok(r.status === 200 && r.data.live === 0 && r.data.pending === 2, '오프라인(캐릭터 이름으로 지정) → 선물함 적재 · 실시간 0', JSON.stringify([r.data.live, r.data.pending]));
  let inbox = await srv.api('/api/gifts', null, TB);
  ok(inbox.status === 200 && inbox.data.mail.length === 2 && Array.isArray(inbox.data.gifts), 'GET /api/gifts → 선물함 2건 (운영자 선물 목록과 분리)');
  const me = await srv.api('/api/me', null, TB);
  ok(me.data.user.pendingMail === 2, '/api/me pendingMail=2');
  const wsB2 = await srv.client(TB, '받는캐릭', 12);
  const replay = await wsB2.wait((m) => m.t === 'userGift', 3000);
  ok(replay && replay.pending === 2 && replay.replay === true, '재접속 시 대기 선물 알림(userGift replay)');
  wsB2.close();
  const id1 = inbox.data.mail[0].id, id2 = inbox.data.mail[1].id;
  r = await srv.api('/api/gifts/claim', { mail: true, mailIds: [id1], slot: 0 }, TB);
  ok(r.status === 200 && r.data.mail.length === 1 && r.data.left === 1 && r.data.seq === 1, '선택 수령 1건 · 남은 1건');
  const storedB = (await srv.api('/api/load?slot=0', null, TB)).data.data;
  ok(storedB.gold === 26000 && storedB.stones === 110 && storedB.rebirth.shards === 15 && storedB.items.scroll_luck === 2 && storedB.items.mat_slime === 10 && storedB.v6giftSeq === 1, '받는 사람 저장 세이브에 지급(영속)', JSON.stringify([storedB.gold, storedB.stones]));
  r = await srv.api('/api/gifts/claim', { mail: true, mailIds: [id1], slot: 0 }, TB);
  ok(r.status === 409 && r.data.error === 'already_claimed', '같은 선물 재수령 → 409 already_claimed');
  const both = await Promise.all([srv.api('/api/gifts/claim', { mail: true, mailIds: [id2], slot: 0 }, TB), srv.api('/api/gifts/claim', { mail: true, mailIds: [id2], slot: 0 }, TB)]);
  ok(both.filter((x) => x.status === 200).length === 1 && both.filter((x) => x.status === 409).length === 1, '동시 수령 2회 → 1회만 성공 (중복 지급 없음)', both.map((x) => x.status).join(','));
  const storedB2 = (await srv.api('/api/load?slot=0', null, TB)).data.data;
  ok(storedB2.gold === 27000 && storedB2.items.mat_slime === 15, '두 번째 선물 정확히 1회 지급', storedB2.gold);
  r = await srv.api('/api/gifts/claim', { mail: true, slot: 0 }, TB);
  ok(r.status === 200 && r.data.mail.length === 0 && r.data.left === 0, '빈 선물함 전체 수령 → 0건');
  r = await srv.api('/api/gifts/claim', { mail: true, slot: 1 }, TB);
  ok(r.status === 400 && r.data.error === 'no_character', '캐릭터 없는 슬롯으로 수령 → 400');
  /* 기존 운영자 선물 수령 API 동작 유지 */
  r = await srv.api('/api/gifts/claim', {}, TB);
  ok(r.status === 200 && Array.isArray(r.data.gifts), '기존 운영자 선물 수령(/api/gifts/claim {}) 호환 유지');

  console.log('\n[5] 빈도 제한 · 영속 · 원격 동기화');
  let n200 = 1 + 1, n429 = 0; /* 앞서 2회 성공 */
  for (let i = 0; i < 6; i++) { const x = await send({ to: 'taker', gold: 1 }); if (x.status === 200) n200++; else if (x.status === 429) n429++; }
  ok(n200 === 6 && n429 === 2, '1분당 6회 초과 → 429 too_many_requests', JSON.stringify([n200, n429]));
  await wait(800);
  ok(gas.saves > syncBefore && gas.db.users && gas.db.users.taker && Array.isArray(gas.db.users.taker.mail), 'DB_SYNC 원격 DB에 선물함/세이브 반영 (다른 쓰기와 동일)');
  const dbf = JSON.parse(fs.readFileSync(path.join(srv.dir, 'db.json'), 'utf8'));
  ok(dbf.users.taker.mail.length === 4 && dbf.users.giver.giftLedger['0'].seq === 6 && dbf.users.giver.giftDaily.count === 6, '로컬 db.json 영속 (선물함 · 원장 · 일일 집계)', JSON.stringify([dbf.users.taker.mail.length, dbf.users.giver.giftLedger['0'].seq]));
  await srv.stop();

  console.log('\n[6] 재기동 후 선물함 유지 · 일일 한도');
  const srv2 = await startServer(3322, { GIFT_PER_MIN: '100', GIFT_DAILY_COUNT: '8' }, dbf);
  const TA2 = (await srv2.api('/api/login', { username: 'giver', passwordHash: sha('pw1234') })).data.token;
  const TB2 = (await srv2.api('/api/login', { username: 'taker', passwordHash: sha('pw1234') })).data.token;
  inbox = await srv2.api('/api/gifts', null, TB2);
  ok(inbox.data.mail.length === 4, '재기동 후 선물함 4건 유지');
  let daily = 0, last = null;
  for (let i = 0; i < 4; i++) { last = await srv2.api('/api/gifts/send', { slot: 0, to: 'taker', gold: 1 }, TA2); if (last.status === 200) daily++; }
  ok(daily === 2 && last.status === 429 && last.data.error === 'daily_limit', '일일 전송 횟수 한도(테스트 8회) → 429 daily_limit', JSON.stringify([daily, last.status]));
  const dl = (await srv2.api('/api/gifts', null, TA2)).data.today;
  ok(dl.count === 8, '오늘 전송 집계 8', dl.count);
  await srv2.stop();

  const srv3 = await startServer(3323, { GIFT_PER_MIN: '100' });
  const TX = (await srv3.api('/api/register', { username: 'rich', passwordHash: sha('pw1234'), nickname: '부자' })).data.token;
  await srv3.api('/api/register', { username: 'poor', passwordHash: sha('pw1234'), nickname: '가난' });
  await srv3.api('/api/save', { slot: 0, data: { name: '부자캐릭', level: 50, gold: 9e9, stones: 1 } }, TX);
  let gsum = 0, res = null;
  for (let i = 0; i < 3; i++) { res = await srv3.api('/api/gifts/send', { slot: 0, to: 'poor', gold: 20000000 }, TX); if (res.status === 200) gsum += 20000000; }
  ok(gsum === 40000000 && res.status === 429 && res.data.error === 'daily_limit' && res.data.field === 'gold', '일일 골드 한도(5천만) 초과 → 429', JSON.stringify([gsum, res.data.error]));
  res = await srv3.api('/api/gifts/send', { slot: 0, to: 'poor', gold: 20000001 }, TX);
  ok(res.status === 400 && res.data.error === 'over_limit', '1회 골드 상한(2천만) 초과 → 400 over_limit');
  await srv3.stop();
  gas.close();
  t.done();
})().catch((e) => { console.error(e); process.exit(1); });
