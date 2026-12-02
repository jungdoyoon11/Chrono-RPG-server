# 크로노 RPG 서버 v2.4.0 (v6)

> v2.4.0: **유저 간 선물**(`POST /api/gifts/send` · `GET /api/gifts` 의 `mail` · `POST /api/gifts/claim {mail:true}`), 서버 권위 차감/지급 + 선물 원장(`giftLedger`), WS `userGift` 실시간 통보. `/health` version `2.4.0`. `DB_SYNC_TIMEOUT=12000` · `initialSyncFailed` 가드 · 기존 DB/세이브(신규 필드 없음) 호환 그대로.

### v2.4 유저 선물 API · WS

| 종류 | 내용 |
| --- | --- |
| `POST /api/gifts/send` | Bearer + `{ slot, to, gold?, stones?, shards?, items?:{id:n}, msg? }`. `to` = 아이디(대소문자 무시) → 계정 닉네임 → 캐릭터 이름 순으로 조회. **서버에 저장된 보내는 캐릭터 세이브(`chars[slot]`) 기준**으로 보유량 검증 후 그 세이브에서 차감 → 받는 계정 `users[].mail` 에 적재 → `saveDb`(로컬 + DB_SYNC 원격, 다른 쓰기와 동일) → 받는 사람이 WS 접속 중이면 `userGift {gift, pending}` 전송. 응답 `{gift, to, live, pending, seq, delta, balance, today}` |
| 검증 · 어뷰징 | 수량은 **1 이상의 정수 number** 만(음수 · 0 · 소수 · `NaN` · 문자열 · `Infinity` → 400 `bad_amount`/`empty_gift`), 1회 상한(골드 2천만 · 강화석 1만 · 파편 1천 · 아이템 200개 · 10종, 초과 400 `over_limit`), 보유량 초과 400 `insufficient{field}`, 선물 가능 아이템 22종 외 400 `unknown_item`(예: `seed_world`), 자기 자신 400 `self_gift`, 미존재 404 `unknown_recipient`, 동명 닉네임 400 `ambiguous_recipient`, 빈 슬롯 400 `no_character`, Lv.5 미만 403 `level_too_low`, 1분 6회 성공 / 60회 시도 초과 429 `too_many_requests`, 하루 20회 · 골드 5천만 · 강화석 2만 · 파편 2천 · 아이템 300 초과 429 `daily_limit`(KST 자정 초기화), 받는 선물함 100건 409 `mailbox_full` |
| `GET /api/gifts` | 기존 `gifts`(운영자 선물) + `mail`(유저 선물함) · `sent`(최근 보낸 20) · `limits` · `today`(오늘 집계) |
| `POST /api/gifts/claim` | `{ mail:true, mailIds?:[...], slot }` → 선택(또는 전체) 수령, **저장된 받는 캐릭터 세이브에 지급** + 원장 기록. 이미 받은/없는 id 만 요청하면 409 `already_claimed` (동시 요청도 1회만 성공). `mail` 없이 호출하면 기존 운영자 선물 수령 동작 그대로 |
| 선물 원장 `users[].giftLedger[slot] = {seq, deltas}` | 차감/지급마다 seq++ 하고 세이브에 `v6giftSeq` 기록. 이후 `/api/save` 로 들어온 세이브의 `v6giftSeq` 가 더 작으면(선물 이전 상태로 만든 늦은 세이브) 누락된 증감을 서버가 다시 적용해 저장하고 `giftAdjust` 로 돌려준다 → 차감이 되돌아가거나 이중 지급되지 않음. `v6giftSeq` 없는 구 세이브는 원장이 없으면 그대로 저장 |
| WS `userGift` | 실시간 `{t:'userGift', gift, pending}` · 인증(`auth`) 직후 대기 선물이 있으면 `{t:'userGift', pending, replay:true}` |
| `/api/me` | `pendingMail` 추가 |
| 환경변수 | `GIFT_MIN_LEVEL`(5) · `GIFT_PER_MIN`(6) · `GIFT_DAILY_COUNT`(20) |

테스트: `npm run test:gift`(52 · 서버 2개 + mock GAS) — 위 검증 전부 · 실시간 WS · 오프라인 선물함 · 재기동 후 유지 · DB_SYNC 반영 · 원장 보정 · 동시 수령

> v2.3.0: 유저 파티(WS `party*`, 서버 권위 보너스), 비밀번호 변경 API(`/api/auth/change-password`), 길드별 실제 가입 멤버 목록(`/api/guilds?id=`, `/api/guilds/members`), WS 레벨 상한 9999(레벨 한계 해제). `DB_SYNC_TIMEOUT=12000` · `initialSyncFailed` 가드 · 기존 DB/세이브 호환 그대로.

### v2.3 API · WS 요약

| 종류 | 내용 |
| --- | --- |
| WS `presence {map:{id,kind,name},hp,hpMax,dead,level,jobId}` | 현재 맵·HP 보고(방 밖에서도) → 파티 HUD 용 |
| WS `onlineList` → `online {players}` | 인증된 접속자 목록(이름·Lv·맵·파티 여부) |
| WS `partyInvite {target: id\|닉네임}` | 파티 없으면 생성(초대자=파티장) → 대상에게 `partyInvite {partyId,from,fromName,ttl:60000}` · 오류 `not_leader`/`in_party`/`same_party`/`party_full`(최대 4) |
| WS `partyAccept {partyId}` / `partyDecline {partyId}` | 가입 → 전원 `party` 상태 / 거절 → 초대자 `partyDeclined` |
| WS `partyLeave` · `partyKick {target}` | 탈퇴 / 강퇴(파티장만, 대상 `partyKicked`). 1명 남으면 `partyDisband`, 파티장 이탈 시 위임, 접속 종료 시 자동 이탈 |
| WS `party` (1초 주기) | `{id,leader,members:[{id,name,level,jobId,hp,hpMax,map,mapName,room,leader}],bonus:{sameMap,exp,gold,bossDmg,bossReward}}` |
| 보스 협력 | 같은 보스 방 파티원 1명당 `bossHit` 피해 +10%(서버 계산, `boss.coop`) · 처치 시 각자 `partyReward {kind:'boss',mates,mult}` (+15%/명) |
| `POST /api/auth/change-password` (별칭 `/api/change-password`) | Bearer 토큰 + `currentPasswordHash`·`newPasswordHash`(또는 평문 `currentPassword`·`newPassword`). 현재 해시 불일치 403 `wrong_password`(세션 유지), 형식 400 `bad_password`, 동일 400 `same_password`. 성공 시 기존 해시 규칙으로 교체 → 계정 세션 전부 폐기 → 새 `token` 발급 → **DB_SYNC_URL 즉시 동기화**(디바운스 무시, `synced` 반환, initialSyncFailed 가드 중에는 원격 덮어쓰기 안 함) |
| `GET /api/guilds?id=<gid>` · `GET /api/guilds/members?id=` | `{guild, members:[{username,nickname,accountNick,level,jobId,role,roleName,contribution,online,map,joinedAt,lastLogin}], count, online}` — 길드장→접속 중→기여도 순 |
| 길드 멤버십 | 계정 `users[].guild {id,role,joinedAt,contrib}` + 유저 길드 `guilds[].members` + (구 세이브) 캐릭터 세이브 `guild.id` 통합. join/leave/등록/세이브(`data.guild` 변화)로 서버가 갱신 · NPC 길드 가입도 기록 · 목록 `members` 수 = 실제 인원 |

테스트: `npm run smoke` · `npm run test:sync`(36) · `npm run test:pvp`(48) · `npm run test:party`(26) · `npm run test:password`(23) · `npm run test:guildmembers`(20) · `npm run test:gift`(52, v2.4) · `npm test`(전체)

> v2.2.0: 실시간 PvP(결투장 방 `mode:'pvp'`, 서버 권위 판정), 클랜 검색/등록 API, PvP 전적·랭킹, 다이아 선물. 기존 DB·세이브 그대로 호환.

### v2.2 API · WS 요약

| 종류 | 내용 |
| --- | --- |
| WS `create`/`quick` | `mode:'pvp'` → 결투장 방(zoneId `arena`, 몬스터 없음) |
| WS `pvpChallenge {target}` | 같은 결투장 방 상대에게 `pvpInvite` (15초 만료) · 결투장이 아니면 `err not_arena` |
| WS `pvpAccept {inviteId}` / `pvpDecline` | `pvpStart {id,a,b,countdown:3000,duration:90000}` 방 전체 브로드캐스트 |
| WS `pvpHit {duelId,kind:'atk'\|'sk',sid,pow,cd,range}` | 서버가 정화된 스탯·위치로 피해 계산 → `pvpHp {target,hp,dmg,knock,crit}` / 거부 `pvpReject {why: cooldown\|range\|...}`. 평타 300ms, 스킬 쿨다운은 첫 신고값(최소 1.5초) 고정, 사거리 +90px 허용 |
| WS `pvpPotion {duelId,pct}` | 결투 HP 회복(최대 60%, 8초 쿨다운) |
| WS `pvpEnd` | 항복. K.O.·90초 시간 종료(남은 HP 비율)·이탈(부전승)도 서버가 `pvpEnd {winner,reason}` 판정 후 `pvpRecord` 전송 |
| `GET /api/pvp/rank` | PvP 랭킹(승수) |
| `GET /api/guilds?q=` | 클랜 목록/검색(이름·태그 부분 일치, 대소문자 무시, NPC 4개 포함) |
| `POST /api/guilds` | 클랜 등록/수정(로그인, 소유자만 수정, 이름·태그 중복 409) |
| `POST /api/guilds/join` · `/leave` | 가입(이전 클랜 자동 탈퇴)/탈퇴 |
| `/api/me` | `pvpWins`·`pvpLosses` 추가 |

테스트: `npm run test:sync`(36) · `npm run smoke` · `npm run test:pvp`(PvP + 클랜 검색 48)


《크로노 RPG》의 **멀티플레이 · 계정 · 클라우드 세이브** 서버입니다.
외부 DB 없이 JSON 파일 하나로 동작하며, **Render 무료 Web Service**에 그대로 올릴 수 있습니다.

```
Node 18+ · 의존성: ws 1개 · 빌드 없음
HTTP API + WebSocket(/ws) + (선택) 프론트엔드 정적 서빙
```

---

## 1. 바로 실행

```bash
cd chrono-rpg-server
npm install
npm start
# → http://localhost:3000/health
```

환경변수

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `PORT` | `3000` | Render가 자동 주입 |
| `HOST` | `0.0.0.0` | 바인드 주소 |
| `DATA_DIR` | `./data` | **DB(JSON) 저장 폴더** — Render Persistent Disk 경로를 넣으면 영속 |
| `STATIC_DIR` | (자동 탐색) | 프론트엔드 폴더. 없으면 `../chrono-club-rpg` → `./public` → `./chrono-club-rpg` 순으로 자동 사용 |
| `ADMIN_PW` | `admin1234!!` | 최초 실행 시 생성되는 관리자 비밀번호 변경용 |
| `DB_SYNC_URL` | (없음) | **원격 DB 백업 주소** — Google Apps Script 웹앱 `/exec` URL. 넣으면 무료 플랜 슬립/재배포에도 계정·세이브 유지 |
| `DB_SYNC_SECRET` | (없음) | 원격 요청에 함께 보내는 공유 비밀키(선택). GAS 스크립트에서 같은 값 검사 권장 |
| `DB_SYNC_TIMEOUT` | `12000` | 원격 응답 타임아웃(ms). 실패·타임아웃 시 로컬 `db.json` 으로 폴백 |
| `DB_SYNC_DEBOUNCE` | `1200` | 변경 후 원격 저장까지 대기(ms) |

- DB 파일: `${DATA_DIR}/db.json` (임시 파일에 쓴 뒤 rename — 중간 저장 실패로 깨지지 않음)
- 세션: 토큰 30일, 재시작해도 유지(DB에 저장)

### 원격 DB 동기화 (DB_SYNC_URL)

Render 무료 플랜은 디스크가 없어 재시작·슬립 복귀 시 `db.json` 이 비는 문제가 있습니다.
`DB_SYNC_URL` 을 지정하면 Google Apps Script 웹앱을 백업 저장소로 씁니다.

| 시점 | 동작 |
| --- | --- |
| 서버 시작 (`loadDb` 단계) | `POST {action:'load', secret}` → 원격 `db`(`users`·`sessions`·`stats`) 복원 후 기동. 12초 타임아웃·실패·비정상 JSON 이면 로컬 `db.json` 사용 |
| 회원가입·로그인·세이브·비번 초기화 등 | 로컬 저장 후 디바운스(기본 1.2초) → `POST {action:'save', secret, db}` (실패 시 지수 백오프로 최대 4회 재시도) |
| 종료(SIGTERM/SIGINT) | 대기 중 변경을 즉시 원격에 flush |
| `GET /health` | `syncEnabled`(bool) · `lastSyncAt`(ISO 시각 또는 null) · `lastSyncOk`(bool 또는 null) · `syncSource`(`remote`/`local`) |

- GAS 웹앱은 POST 후 302 리다이렉트로 결과를 돌려주므로 서버는 `redirect:'follow'` 로 추적하고,
  CORS 프리플라이트를 피하려고 `Content-Type: text/plain` 으로 보냅니다(응답은 `application/json`/`text/plain` 모두 허용).
- 원격이 비었거나 로컬에만 있는 계정이 있으면 로컬 데이터를 유지하고 원격에 올립니다(데이터 손실 방지).
- GAS 스크립트 예시(스프레드시트/스크립트 속성에 JSON 보관):

```javascript
function doPost(e) {
  var body = JSON.parse(e.postData.contents);
  var props = PropertiesService.getScriptProperties();
  if (body.secret !== props.getProperty('DB_SYNC_SECRET')) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'bad_secret' }))
      .setMimeType(ContentService.MimeType.JSON);
  }
  if (body.action === 'load') {
    return ContentService.createTextOutput(props.getProperty('CHRONO_DB') || JSON.stringify({ users: {}, sessions: {}, stats: {} }))
      .setMimeType(ContentService.MimeType.JSON);
  }
  if (body.action === 'save') {
    props.setProperty('CHRONO_DB', JSON.stringify(body.db));
    return ContentService.createTextOutput(JSON.stringify({ ok: true, saved: true }))
      .setMimeType(ContentService.MimeType.JSON);
  }
  return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'bad_action' }))
    .setMimeType(ContentService.MimeType.JSON);
}
```

> 배포는 **웹앱 → 액세스 권한: 모든 사용자(익명)** 로 해야 서버가 인증 없이 호출할 수 있습니다.
> Render → Environment 에 `DB_SYNC_URL`, `DB_SYNC_SECRET` 을 추가하고 재배포하면 적용됩니다.

### v2.1 동기화 가드 · GM API

- `{ok:true, db:{users:{}}}` 처럼 **빈 users 응답도 정상 원격 초기화**로 인정 → `syncSource: 'remote'`
- 최초 load 실패 시 `initialSyncFailed=true` (`/health` 노출) → **기동·SIGTERM 자동 save 차단**(불완전한 로컬로 원격을 덮어쓰지 않음).
  실제 변경 이벤트가 생기면 원격을 다시 load·병합(기동 후 바뀐 계정·로컬 전용 계정은 로컬 우선, 삭제 계정 제외)한 뒤에만 save, 성공 시 가드 해제
- 원격 동기화는 **실제 변경 이벤트에서만**(가입·로그인·로그아웃·세이브·비번 초기화·선물·강퇴·삭제). `/api/me` 세션 갱신·만료 정리는 로컬만 기록
- `/health` 추가 필드: `initialSyncFailed`, `syncTimeout`, `lastSyncError`

| API | 설명 |
| --- | --- |
| `GET /api/gifts` · `POST /api/gifts/claim` | 내 선물함 조회 / 수령 |
| `POST /api/admin/broadcast` `{text, mode:'banner'|'toast'|'both', duration}` | 전체 접속자 WS 공지 (접속 5분 이내 재전송) |
| `POST /api/admin/gift` `{username, gold, stones, shards, guildPoints, items{}, titles[], msg}` | 선물 지급 + 접속 중이면 WS 실시간 통보 |
| `POST /api/admin/kick` `{username}` | 세션 폐기 + WS 강제 종료 (계정 유지) |
| `POST /api/admin/delete-user` `{username}` | 계정·세이브 삭제 (admin 계정·자기 자신 불가) |
| `POST /api/admin/sync` | 원격(DB_SYNC_URL) 즉시 저장 — 미설정 시 400 `sync_disabled` |

- WS `auth`/`profile` 에 `app`(외형)·`title`(칭호) 포함 → 정화 후 `playerInfo` 로 방 전체 동기화
- 테스트: `npm run smoke` (WS 방) · `npm run test:sync` (원격 동기화 가드 + GM API, 가짜 GAS 사용)

---

## 2. Render 배포

### 2-1. 서버만 올리기 (프론트는 GitHub Pages)

1. 이 폴더를 GitHub 저장소에 푸시
2. Render → **New → Web Service** → 저장소 선택
3. 설정
   - Runtime: **Node**
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Instance Type: **Free**
4. (권장) **Disks → Add Disk** → Mount Path `/var/data` → 환경변수 `DATA_DIR=/var/data`
   - 무료 플랜은 디스크가 없으면 재배포/재시작 시 `db.json`이 초기화됩니다.
5. 배포 후 `https://<서비스>.onrender.com/health` 가 `{"ok":true,...}` 를 주면 성공
6. 프론트의 `js/config.js` 에서 `SERVER_URL` 을 그 주소로 설정 (또는 `?server=` 파라미터)

### 2-2. 서버가 프론트까지 서빙 (한 주소로 끝내기)

`chrono-club-rpg` 폴더를 서버 폴더 안(`public/`)에 넣거나, 저장소 루트에 두 폴더를 나란히 두면
`STATIC_DIR` 자동 탐색으로 `https://<서비스>.onrender.com/` 에서 게임이 바로 열립니다.
이 경우 프론트의 `SERVER_URL` 은 비워 두어도 같은 오리진으로 자동 연결됩니다.

```
repo/
├── chrono-rpg-server/   (이 폴더, Render Root Directory 로 지정)
└── chrono-club-rpg/     (자동 탐색됨)
```

> Render 무료 플랜은 15분 미사용 시 슬립합니다. 첫 접속은 최대 30초 정도 걸릴 수 있고,
> 프론트는 그동안 **"서버 연결 중..."** 을 표시한 뒤 연결되면 자동으로 온라인 모드로 전환합니다.
> 연결에 실패하면 오프라인 싱글 플레이로 계속 동작합니다.

---

## 3. 기본 계정 / 비밀번호 규칙

| 항목 | 값 |
| --- | --- |
| 기본 관리자 | **`admin` / `admin1234!!`** (최초 실행 시 자동 생성) |
| 임시 비밀번호 규칙 | **`<아이디>1234!!`** (예: `minsu` → `minsu1234!!`) |
| 저장 방식 | 비밀번호는 **SHA-256 해시**로만 저장. 클라이언트도 평문 대신 해시를 전송 |

관리자는 GM 패널에서 유저 목록을 보고 **원클릭으로 `<아이디>1234!!` 리셋**하거나,
직접 입력한 비밀번호로 초기화할 수 있습니다. 초기화 시 해당 유저의 기존 세션은 모두 폐기됩니다.

```bash
# 관리자 로그인
curl -s -X POST https://<서버>/api/login -H 'Content-Type: application/json' \
  -d '{"username":"admin","passwordHash":"<sha256(admin1234!!)>"}'

# 비밀번호 초기화 (기본 규칙 사용)
curl -s -X POST https://<서버>/api/admin/reset-password \
  -H "Authorization: Bearer <TOKEN>" -H 'Content-Type: application/json' \
  -d '{"username":"minsu"}'
# → {"ok":true,"temp":true,"tempPassword":"minsu1234!!","revokedSessions":1}

# 직접 지정
curl -s -X POST https://<서버>/api/admin/reset-password \
  -H "Authorization: Bearer <TOKEN>" -H 'Content-Type: application/json' \
  -d '{"username":"minsu","newPassword":"NewPass123!"}'
```

---

## 4. HTTP API

모든 응답은 JSON. `Access-Control-Allow-Origin: *`.

| Method | Path | 인증 | 설명 |
| --- | --- | --- | --- |
| GET | `/health` | — | `{ ok, version, uptime, users, rooms, players, syncEnabled, lastSyncAt, lastSyncOk, syncSource }` |
| GET | `/api/status` | — | 방 목록 요약 + 유저 수 |
| POST | `/api/register` | — | `{ username, passwordHash\|password, nickname }` → `{ token, user }` |
| POST | `/api/login` | — | `{ username, passwordHash\|password }` → `{ token, user }` |
| POST | `/api/logout` | Bearer | 세션 폐기 |
| GET | `/api/me` | Bearer | 세션 확인 + 슬롯 요약 |
| POST | `/api/save` | Bearer | `{ slot(0~2), data }` — 캐릭터 JSON 저장 (`data:null` 이면 삭제) |
| GET | `/api/load?slot=N` | Bearer | 슬롯 1개 로드 · `?slot=all`/생략 시 3슬롯 전부 |
| GET | `/api/admin/users` | Bearer(admin) | 전체 유저 + 슬롯·접속·방 상태 |
| POST | `/api/admin/reset-password` | Bearer(admin) | `{ username, newPassword? }` — 생략 시 `<아이디>1234!!` |
| POST | `/api/gifts/send` | Bearer | v2.4 유저 선물 보내기 (위 표 참고) |
| GET | `/api/gifts` | Bearer | 운영자 선물 `gifts` + 유저 선물함 `mail` |
| POST | `/api/gifts/claim` | Bearer | `{mail:true, mailIds?, slot}` 유저 선물 수령 · `{ids?}` 운영자 선물 수령 |

에러는 `{ ok:false, error:'code', msg:'사람이 읽는 메시지' }`.
인증 실패 401 · 권한 403 · 중복 409 · 레이트리밋 429.

---

## 5. WebSocket `/ws` 프로토콜

JSON 텍스트 메시지. 스냅샷 **20Hz**. 한 방 최대 **8명**.

### 클라이언트 → 서버

| `t` | 필드 | 설명 |
| --- | --- | --- |
| `auth` | `token?, name, level, jobId, weapon, weaponLv, weaponTr` | 접속 직후 1회 (토큰 없으면 게스트) |
| `rooms` | — | 방 목록 요청 |
| `create` | `mode:'hunt'\|'boss', name, zoneId, zoneName, bossId, bossName, bossMaxHp, max` | 방 만들기 (코드 자동 발급) |
| `join` | `code` | 코드로 입장 |
| `quick` | `zoneId?` | 빠른 입장 (빈 방 없으면 새로 생성) |
| `leave` | — | 퇴장 |
| `pos` | `x, y, dir, hp, hpMax, mp, mpMax, anim, dead` | 위치·상태 (클라 15Hz) |
| `atk` | `dir, combo, x, y, dx, dy` | 공격 |
| `sk` | `sid, icon, name, x, y, dx, dy` | 스킬 이펙트 |
| `bossHit` | `dmg` | 보스 데미지 (서버가 HP 계산·브로드캐스트) |
| `bossRespawn` | — | 보스 리셋 |
| `mobHit` | `key, type, hp, maxHp, dmg, x, y` | 일반 몬스터 타격 (근사 동기화) |
| `chat` | `text` (≤120자) | 채팅 |
| `emoji` | `emoji` | 이모지 말풍선 |
| `profile` | `name?, level?, jobId?, weapon?` | 프로필 갱신 |
| `ping` | `ts` | 지연 측정 |

### 서버 → 클라이언트

`hello` · `authOk` · `rooms` · `joined`(방 상태+파티원+보스 HP) · `player` · `left` · `snap`(20Hz) ·
`atk` · `sk` · `boss` · `bossReset` · `mob` · `chat` · `say`(시스템) · `em` · `host` · `pong` · `err` · `leftRoom`

보스 HP는 **서버 권위**입니다. 각 클라이언트는 예측 데미지를 먼저 그리고 서버 값으로 수렴시킵니다.
일반 몬스터는 각자 시뮬레이션하되 타격 이벤트를 방에 공유해 근처 동종 몬스터의 HP·피격 연출을 맞춥니다.

---

## 6. 검증

```bash
npm start                 # 또는 DATA_DIR=... PORT=... node server.js
node test/smoke.js        # WS 방 생성/입장/스냅샷/보스HP/채팅/이모지/몬스터 프로토콜 19항목
node test/gift.js         # v2.4 유저 선물 52항목 (자체 임시 서버 기동)
```

프론트엔드 2클라이언트 E2E 결과는 `../verification/chrono-rpg-v2/` 참고.

---

## 7. 보안 / 운영 메모

- 비밀번호는 SHA-256 해시만 저장하며 평문은 저장·로그에 남기지 않습니다.
- 인증 시도는 IP당 분당 제한(회원가입 12 · 로그인 30), WS 메시지는 초당 160개로 제한합니다.
- 관리자 API는 `role: 'admin'` 토큰만 허용하며, 자기 자신의 비밀번호는 이 경로로 바꿀 수 없습니다.
- CORS는 `*` (게임 프론트를 어디에 두든 연결 가능) — 운영 시 origin 제한을 권장합니다.
- 무료 플랜 + 디스크 없음이면 재시작 시 계정/세이브가 초기화됩니다. **Persistent Disk 사용을 권장**합니다.
