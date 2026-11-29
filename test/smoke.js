/* WS 방 프로토콜 스모크 테스트: 2 클라이언트 접속 → 방 생성/코드 입장/스냅샷/보스 HP/채팅 */
const WebSocket = require('ws');
const URL = process.env.WS || 'ws://127.0.0.1:3111/ws';

function client(name) {
  const ws = new WebSocket(URL);
  const log = [];
  ws.on('message', (d) => { try { log.push(JSON.parse(String(d))); } catch (e) {} });
  return { ws, log, name };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const find = (c, t) => c.log.filter((m) => m.t === t);
let fails = 0;
function ok(cond, label) { console.log((cond ? 'PASS' : 'FAIL') + ' — ' + label); if (!cond) fails++; }

(async () => {
  const a = client('A');
  const b = client('B');
  await new Promise((r) => { a.ws.on('open', r); });
  await new Promise((r) => { b.ws.on('open', r); });
  a.ws.send(JSON.stringify({ t: 'auth', name: 'A유저', level: 12, jobId: 'mage' }));
  b.ws.send(JSON.stringify({ t: 'auth', name: 'B유저', level: 9, jobId: 'paladin' }));
  await wait(200);
  ok(find(a, 'authOk').length === 1, 'auth 응답');
  a.ws.send(JSON.stringify({ t: 'create', mode: 'boss', bossId: 'slimeking', bossMaxHp: 3400, name: '테스트 방', max: 8 }));
  await wait(200);
  const joined = find(a, 'joined')[0];
  ok(!!joined && joined.code, '방 생성 + 코드: ' + (joined && joined.code));
  ok(joined.boss && joined.boss.maxHp === 3400, '보스 HP 초기화');
  const code = joined.code;
  b.ws.send(JSON.stringify({ t: 'join', code }));
  await wait(250);
  ok(find(b, 'joined').length === 1, '코드로 입장');
  ok(find(a, 'player').length === 1 && find(a, 'player')[0].player.name === 'B유저', 'A가 B 입장 통보 받음');
  a.ws.send(JSON.stringify({ t: 'pos', x: 700, y: 300, dir: -1, hp: 90, hpMax: 120, mp: 30, mpMax: 50, anim: 'run' }));
  b.ws.send(JSON.stringify({ t: 'pos', x: 720, y: 320, dir: 1, hp: 100, hpMax: 100, mp: 20, mpMax: 40, anim: 'idle' }));
  await wait(300);
  const snaps = find(b, 'snap');
  const last = snaps[snaps.length - 1];
  ok(snaps.length >= 3, '20Hz 스냅샷 (' + snaps.length + '개/300ms)');
  ok(!!last && last.ps.some((p) => p[1] === 700 && p[2] === 300), 'B가 A의 위치 스냅샷 수신');
  a.ws.send(JSON.stringify({ t: 'atk', dir: 1, combo: 3 }));
  await wait(120);
  ok(find(b, 'atk').length === 1, 'A 공격 이벤트 → B 수신');
  a.ws.send(JSON.stringify({ t: 'sk', sid: 'fireball', icon: '🔥', x: 700, y: 300, dx: 1, dy: 0 }));
  await wait(120);
  ok(find(b, 'sk').length === 1, 'A 스킬 이펙트 → B 수신');
  a.ws.send(JSON.stringify({ t: 'bossHit', dmg: 500 }));
  await wait(150);
  const bossMsg = find(b, 'boss').pop();
  ok(!!bossMsg && bossMsg.hp === 2900, '보스 HP 3400→2900 공유: ' + (bossMsg && bossMsg.hp));
  b.ws.send(JSON.stringify({ t: 'bossHit', dmg: 900 }));
  await wait(150);
  const bossMsg2 = find(a, 'boss').pop();
  ok(!!bossMsg2 && bossMsg2.hp === 2000, 'B 데미지 → A도 2900→2000 반영: ' + (bossMsg2 && bossMsg2.hp));
  b.ws.send(JSON.stringify({ t: 'chat', text: '안녕!' }));
  await wait(120);
  ok(find(a, 'chat').some((m) => m.text === '안녕!'), '채팅 브로드캐스트');
  b.ws.send(JSON.stringify({ t: 'emoji', emoji: '😆' }));
  await wait(120);
  ok(find(a, 'em').some((m) => m.emoji === '😆'), '이모지 브로드캐스트');
  b.ws.send(JSON.stringify({ t: 'mobHit', key: 'slime:3', type: 'slime', hp: 10, maxHp: 34, dmg: 24 }));
  await wait(120);
  ok(find(a, 'mob').some((m) => m.key === 'slime:3' && m.hp === 10), '몬스터 HP 이벤트');
  a.ws.send(JSON.stringify({ t: 'rooms' }));
  await wait(120);
  ok(find(a, 'rooms').pop().rooms[0].players === 2, '방 목록 인원 2');
  b.ws.send(JSON.stringify({ t: 'leave' }));
  await wait(200);
  ok(find(a, 'left').length >= 1, '퇴장 통보');

  /* 빠른 입장: 세 번째 클라이언트가 열린 방에 바로 합류 */
  const c3 = client('C');
  await new Promise((r) => { c3.ws.on('open', r); });
  c3.ws.send(JSON.stringify({ t: 'auth', name: 'C유저', level: 5 }));
  await wait(150);
  c3.ws.send(JSON.stringify({ t: 'quick', zoneId: 'slime' }));
  await wait(350);
  const jc = find(c3, 'joined')[0];
  ok(!!jc && jc.code === code, '빠른 입장 → 기존 방 합류: ' + (jc && jc.code));
  ok(!!jc && jc.players.length === 2, '빠른 입장 후 인원 2', jc && jc.players.length);
  c3.ws.send(JSON.stringify({ t: 'create', mode: 'hunt', zoneId: 'slime', zoneName: '슬라임 초원', max: 4 }));
  await wait(250);
  c3.ws.send(JSON.stringify({ t: 'rooms' }));
  await wait(200);
  ok(find(c3, 'rooms').pop().rooms.length >= 1, '방 목록 조회(생성/빠른입장 후)', find(c3, 'rooms').pop().rooms.length);

  a.ws.close(); b.ws.close(); c3.ws.close();
  await wait(200);
  console.log(fails === 0 ? '\nALL PASS' : '\n' + fails + ' FAIL');
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
