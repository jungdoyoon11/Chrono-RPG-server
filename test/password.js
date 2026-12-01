/* v2.3 비밀번호 변경 API 테스트 — 현재 비밀번호 검증 · 재해시 · 토큰 재발급(구 토큰 무효) · DB_SYNC_URL 즉시 동기화
   실행: node test/password.js */
'use strict';
const { T, startServer, mockGas, sha, wait } = require('./_helpers');
const t = T(), ok = t.ok;

(async () => {
  const gas = mockGas(3392);
  /* 디바운스 60초 → 즉시 동기화가 없으면 원격 save 가 일어나지 않는 조건 */
  const srv = await startServer(3312, { DB_SYNC_URL: gas.url });
  const h = (await srv.api('/health')).data;
  ok(h.version === '2.3.0' && h.syncEnabled === true && h.syncTimeout === 12000 && h.initialSyncFailed === false, '/health 2.3.0 · 원격 동기화 ON · syncTimeout 12000', JSON.stringify([h.version, h.syncSource]));

  const reg = await srv.api('/api/register', { username: 'pwuser', passwordHash: sha('oldpass1'), nickname: '비번' });
  ok(reg.status === 201, '가입');
  const T1 = reg.data.token;
  const login2 = await srv.api('/api/login', { username: 'pwuser', passwordHash: sha('oldpass1') });
  const T2 = login2.data.token;
  await srv.api('/api/save', { slot: 0, data: { name: '세이브유지', level: 77, gold: 1234 } }, T1);
  const saves0 = gas.saves;

  console.log('\n[1] 검증 실패 케이스');
  let r = await srv.api('/api/auth/change-password', { currentPasswordHash: sha('oldpass1'), newPasswordHash: sha('newpass2') });
  ok(r.status === 401, '토큰 없이 요청 → 401', r.status);
  r = await srv.api('/api/auth/change-password', { currentPasswordHash: sha('WRONG'), newPasswordHash: sha('newpass2') }, T1);
  ok(r.status === 403 && r.data.error === 'wrong_password', '현재 비밀번호 불일치 → 403 wrong_password (401 아님: 세션 유지)', r.status);
  ok((await srv.api('/api/me', null, T1)).status === 200, '검증 실패 시 기존 토큰 유지');
  r = await srv.api('/api/auth/change-password', { currentPasswordHash: sha('oldpass1'), newPasswordHash: 'xyz' }, T1);
  ok(r.status === 400 && r.data.error === 'bad_password', '새 비밀번호 형식 오류 → 400', r.data.error);
  r = await srv.api('/api/auth/change-password', { currentPasswordHash: sha('oldpass1'), newPasswordHash: sha('oldpass1') }, T1);
  ok(r.status === 400 && r.data.error === 'same_password', '동일 비밀번호 → 400 same_password');

  console.log('\n[2] 변경 성공');
  const t0 = Date.now();
  r = await srv.api('/api/auth/change-password', { currentPasswordHash: sha('oldpass1'), newPasswordHash: sha('newpass2') }, T1);
  ok(r.status === 200 && r.data.ok && /^[a-f0-9]{48}$/.test(r.data.token) && r.data.token !== T1, '변경 성공 → 새 토큰 발급', r.status);
  ok(r.data.revokedSessions === 2, '해당 계정의 기존 세션 2개 모두 폐기', r.data.revokedSessions);
  ok(r.data.synced === true && gas.saves > saves0, 'DB_SYNC_URL 즉시 동기화 (디바운스 60초 무시)', (Date.now() - t0) + 'ms');
  const remoteUser = gas.db && gas.db.users && gas.db.users.pwuser;
  ok(remoteUser && remoteUser.hash === sha('newpass2') && remoteUser.passwordChangedAt, '원격 DB에 새 해시(sha256(클라이언트 해시) 규칙 유지) 반영');
  ok(remoteUser && !Object.keys(gas.db.sessions).some((k) => k === T1 || k === T2), '원격 DB에서도 구 토큰 제거');
  const T3 = r.data.token;
  ok((await srv.api('/api/me', null, T1)).status === 401 && (await srv.api('/api/me', null, T2)).status === 401, '구 토큰(T1·T2) 무효 → 401');
  const me3 = await srv.api('/api/me', null, T3);
  ok(me3.status === 200 && me3.data.user.username === 'pwuser', '새 토큰으로 /api/me 성공');
  ok((await srv.api('/api/login', { username: 'pwuser', passwordHash: sha('oldpass1') })).status === 401, '이전 비밀번호 로그인 실패');
  const ln = await srv.api('/api/login', { username: 'pwuser', passwordHash: sha('newpass2') });
  ok(ln.status === 200 && ln.data.token, '새 비밀번호 로그인 성공');
  const ld = await srv.api('/api/load?slot=0', null, ln.data.token);
  ok(ld.data.data && ld.data.data.level === 77 && ld.data.data.name === '세이브유지', '비밀번호 변경 후 세이브 데이터 유지');
  /* 평문 필드도 허용 (기존 register/login 과 동일 규칙) */
  r = await srv.api('/api/auth/change-password', { currentPassword: 'newpass2', newPassword: 'third333' }, ln.data.token);
  ok(r.status === 200 && (await srv.api('/api/login', { username: 'pwuser', passwordHash: sha('third333') })).status === 200, 'currentPassword/newPassword 평문 필드도 동일 해시 규칙으로 처리');
  r = await srv.api('/api/change-password', { currentPasswordHash: sha('third333'), newPasswordHash: sha('fourth44') }, r.data.token);
  ok(r.status === 200, '별칭 경로 /api/change-password');

  console.log('\n[3] 재기동 후 유지 (로컬 db.json · 원격)');
  await srv.stop();
  const srv2 = await startServer(3313, { DB_SYNC_URL: gas.url });
  ok((await srv2.api('/api/login', { username: 'pwuser', passwordHash: sha('fourth44') })).status === 200, '재기동(원격 load) 후 새 비밀번호 로그인');
  ok((await srv2.api('/api/login', { username: 'pwuser', passwordHash: sha('third333') })).status === 401, '재기동 후 이전 비밀번호 거부');
  await srv2.stop();

  console.log('\n[4] initialSyncFailed 가드 유지');
  gas.mode = 'fail';
  const srv3 = await startServer(3314, { DB_SYNC_URL: gas.url, DB_SYNC_TIMEOUT: '1500' });
  const h3 = (await srv3.api('/health')).data;
  ok(h3.initialSyncFailed === true, '원격 load 실패 → initialSyncFailed ON');
  const reg3 = await srv3.api('/api/register', { username: 'guarduser', passwordHash: sha('aaaa1111') });
  const savesBefore = gas.saves;
  r = await srv3.api('/api/auth/change-password', { currentPasswordHash: sha('aaaa1111'), newPasswordHash: sha('bbbb2222') }, reg3.data.token);
  ok(r.status === 200 && r.data.synced === false && gas.saves === savesBefore, '가드 중에는 즉시 동기화도 원격을 덮어쓰지 않음 (synced:false)', JSON.stringify([r.status, r.data.synced]));
  await srv3.stop();
  gas.close();
  t.done(srv);
})().catch((e) => { console.error(e); process.exit(1); });
