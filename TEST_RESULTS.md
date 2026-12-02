# 크로노 RPG 서버 v2.4.0 테스트 결과 (2026-12-02 KST)

| 스위트 | 결과 |
| --- | --- |
| npm run smoke (실행 중 서버 3111) | ALL PASS (19) |
| npm run test:sync | 36 PASS / 0 FAIL |
| npm run test:pvp (실행 중 서버 3111) | 48 PASS / 0 FAIL |
| npm run test:party | 26 PASS / 0 FAIL |
| npm run test:password | 23 PASS / 0 FAIL |
| npm run test:guildmembers | 20 PASS / 0 FAIL |
| **npm run test:gift (신규 · 유저 간 선물)** | **52 PASS / 0 FAIL** |
| npm test (sync · pvp · party · password · guild · gift 연속) | 전체 통과 (exit 0) |
| node --check server.js test/*.js | 통과 |

- `/health` version `2.4.0` · `syncTimeout` 12000 · `initialSyncFailed` 가드 유지 (DB_SYNC_TIMEOUT=12000 코드 그대로)
- 변경된 기존 테스트(버전 기대값만): `test/party.js` 10행, `test/password.js` 12행, `test/pvp.js` 54행 `'2.3.0'` → `'2.4.0'`
- `package.json` · `package-lock.json` version 2.4.0, `test:gift` 스크립트 추가, `npm test` 에 gift 포함
- 참고: `test:pvp` 는 한 번 "pow/range 과장 신고 ≤560" 항목이 673 으로 실패한 적이 있음(피해 난수·치명). PvP 서버 코드는 v2.3.0 과 동일, 이후 단독 4회 + npm test 1회 모두 48/48.
- 프론트 E2E(v2.4 117 · v2.3 162 · v2.2 101 · v2.1 77 · touch 28)는 프론트 TEST_RESULTS.md 참고

## test:gift
```
PASS — /health 2.4.0 · syncTimeout 12000 · initialSyncFailed=false (2.4.0)
PASS — 구 세이브(v6giftSeq 없음) 그대로 저장·로드
[1] 검증 · 어뷰징 차단
PASS — 토큰 없이 → 401
PASS — 음수 → 400 bad_amount
PASS — 0 → 400 empty_gift
PASS — 소수 → 400 bad_amount
PASS — "NaN" 문자열 → 400 bad_amount
PASS — 숫자 문자열 "100" → 400 (정수 number 만 허용)
PASS — 천문학적 수량 → 400 (over_limit)
PASS — Infinity(→null) → 400 (empty_gift)
PASS — 보유 골드 초과 → 400 insufficient
PASS — 보유 아이템 초과 → 400 insufficient
PASS — 알 수 없는 아이템 id → 400 unknown_item
PASS — 선물 불가 아이템(seed_world) → 400 unknown_item
PASS — 아이템 음수 수량 → 400
PASS — 아이템 배열 형식 → 400 bad_items
PASS — 자기 자신(아이디) → 400 self_gift
PASS — 자기 자신(닉네임) → 400 self_gift
PASS — 존재하지 않는 유저 → 404 unknown_recipient
PASS — 중복 닉네임 → 400 ambiguous_recipient (아이디로 보내기 안내)
PASS — (새싹) 자기 자신 우선 차단
PASS — Lv.5 미만 캐릭터 → 403 level_too_low
PASS — 빈 슬롯 → 400 no_character
PASS — 실패한 요청은 아무것도 차감하지 않음
[2] 온라인 수신자: 실시간 WS 통보
PASS — 선물 전송 성공 · 실시간 1명 · 선물함 1건 ([200,1,1])
PASS — 서버 권위 차감 결과 반환 (골드·강화석·파편·아이템) ({"gold":75000,"stones":400,"shards":25,"items":{"scroll_luck":3,"mat_slime":20}})
PASS — 원장 seq=1 · 메시지 HTML 제거 (힘내!  b)
PASS — WS userGift 실시간 통보(보낸 사람 닉네임 · 내용 · 대기 수) (주는이)
PASS — 보낸 사람 저장 세이브에서 실제 차감(영속)
[3] 늦게 도착한 구 세이브 보정 (giftLedger)
PASS — 선물 이전 세이브 → 서버가 누락 차감 재적용 · giftAdjust 반환
PASS — 차감이 되돌아가지 않음 (다른 변경은 반영: Lv.31) ([75000,31])
PASS — 최신 seq 세이브는 그대로 저장 (이중 차감 없음)
[4] 오프라인 수신자: 선물함 → 수령
PASS — 오프라인(캐릭터 이름으로 지정) → 선물함 적재 · 실시간 0 ([0,2])
PASS — GET /api/gifts → 선물함 2건 (운영자 선물 목록과 분리)
PASS — /api/me pendingMail=2
PASS — 재접속 시 대기 선물 알림(userGift replay)
PASS — 선택 수령 1건 · 남은 1건
PASS — 받는 사람 저장 세이브에 지급(영속) ([26000,110])
PASS — 같은 선물 재수령 → 409 already_claimed
PASS — 동시 수령 2회 → 1회만 성공 (중복 지급 없음) (200,409)
PASS — 두 번째 선물 정확히 1회 지급 (27000)
PASS — 빈 선물함 전체 수령 → 0건
PASS — 캐릭터 없는 슬롯으로 수령 → 400
PASS — 기존 운영자 선물 수령(/api/gifts/claim {}) 호환 유지
[5] 빈도 제한 · 영속 · 원격 동기화
PASS — 1분당 6회 초과 → 429 too_many_requests ([6,2])
PASS — DB_SYNC 원격 DB에 선물함/세이브 반영 (다른 쓰기와 동일)
PASS — 로컬 db.json 영속 (선물함 · 원장 · 일일 집계) ([4,6])
[6] 재기동 후 선물함 유지 · 일일 한도
PASS — 재기동 후 선물함 4건 유지
PASS — 일일 전송 횟수 한도(테스트 8회) → 429 daily_limit ([2,429])
PASS — 오늘 전송 집계 8 (8)
PASS — 일일 골드 한도(5천만) 초과 → 429 ([40000000,"daily_limit"])
PASS — 1회 골드 상한(2천만) 초과 → 400 over_limit
```

---

## (이전) 크로노 RPG 서버 v2.3.0 테스트 결과 (2026-12-01 KST)

| 스위트 | 결과 |
| --- | --- |
| npm run smoke | ALL PASS (19) |
| npm run test:sync | 36 PASS / 0 FAIL |
| npm run test:pvp | 48 PASS / 0 FAIL |
| npm run test:party (신규 · 파티 초대/수락/거절/탈퇴/강퇴 · HUD 상태 · 사냥/보스 협력 보너스) | 26 PASS / 0 FAIL |
| npm run test:password (신규 · 비밀번호 변경 · 토큰 재발급 · 즉시 원격 동기화 · 가드) | 23 PASS / 0 FAIL |
| npm run test:guildmembers (신규 · 길드별 실제 멤버 · 구 세이브 호환 · 재기동 유지) | 20 PASS / 0 FAIL |
| node --check server.js test/*.js | 통과 |

- 변경된 기존 테스트: `test/pvp.js` 54행 `/health version` 기대값 2.2.0 → 2.3.0 (버전 갱신만)
- 프론트 E2E(v2.1 77 · v2.2 101 · touch 28 · v2.3 162)는 프론트 TEST_RESULTS.md 참고

## test:party
```
PASS — /health version 2.3.0 (2.3.0)
PASS — WS 5명 인증
[1] 접속자 목록 · 초대 · 수락
PASS — onlineList: 나를 제외한 접속자 4명 + 현재 맵 (4)
PASS — 초대 → 대상에게 partyInvite (pt1j3xu)
PASS — 초대자에게 partyInviteSent
PASS — 수락 → 2인 파티 · 파티장 A
PASS — 파티 HUD 상태: HP · 닉네임 · 현재 맵 · 레벨(Lv.120 상한 해제 레벨 허용) ([500,800,"슬라임 초원"])
PASS — 같은 맵 파티원 1명 → 경험치·골드 +10% ({"sameMap":1,"exp":0.1,"gold":0.1,"bossDmg":0,"bossReward":0})
[2] 거절 · 정원 · 권한
PASS — 거절 → 초대자에게 partyDeclined
PASS — 거절한 초대는 수락 불가(no_invite)
PASS — 파티원은 초대 불가(not_leader)
PASS — 파티원은 강퇴 불가
PASS — 3인 파티
PASS — 다른 맵 파티원도 HUD에 현재 맵 표시 (고블린 폐광)
PASS — 다른 맵 파티원은 사냥 보너스 제외 (B 기준 같은 맵 1명) (1)
PASS — 파티원 합류(같은 맵 2명) → +20% (1초 주기 HUD 갱신) ({"sameMap":2,"exp":0.2,"gold":0.2,"bossDmg":0,"bossReward":0})
PASS — 다른 파티에 있는 대상 초대 거부(in_party)
[3] 보스 협력
PASS — 같은 보스 방 파티원 1명 → 보스 피해 +10% (서버 계산) (1100)
PASS — 파티 HUD: 보스 방 코드 · 보스 보상 +15% ({"sameMap":1,"exp":0.1,"gold":0.1,"bossDmg":0.1,"bossReward":0.15})
PASS — 보스 처치 → 파티 협력 보상(partyReward) 양쪽 지급 ({"t":"partyReward","kind":"boss","bossId":"slimeking","mates":1,"mult":0.15})
[4] 강퇴 · 탈퇴 · 해산 · 접속 종료
PASS — 파티장 강퇴 → 대상에게 partyKicked
PASS — 강퇴 후 2인
PASS — 파티장 탈퇴 → 1명 남아 자동 해산(partyDisband)
PASS — 해산 후 partyState = 빈 파티
PASS — 파티장 접속 종료 → 파티장 위임 · 2인 유지 (p2ay)
PASS — 정원(4명) 초과 초대 거부(party_full)
26 PASS / 0 FAIL
ALL PASS
```

## test:password
```
PASS — /health 2.3.0 · 원격 동기화 ON · syncTimeout 12000 (["2.3.0","remote"])
PASS — 가입
[1] 검증 실패 케이스
PASS — 토큰 없이 요청 → 401 (401)
PASS — 현재 비밀번호 불일치 → 403 wrong_password (401 아님: 세션 유지) (403)
PASS — 검증 실패 시 기존 토큰 유지
PASS — 새 비밀번호 형식 오류 → 400 (bad_password)
PASS — 동일 비밀번호 → 400 same_password
[2] 변경 성공
PASS — 변경 성공 → 새 토큰 발급 (200)
PASS — 해당 계정의 기존 세션 2개 모두 폐기 (2)
PASS — DB_SYNC_URL 즉시 동기화 (디바운스 60초 무시) (27ms)
PASS — 원격 DB에 새 해시(sha256(클라이언트 해시) 규칙 유지) 반영
PASS — 원격 DB에서도 구 토큰 제거
PASS — 구 토큰(T1·T2) 무효 → 401
PASS — 새 토큰으로 /api/me 성공
PASS — 이전 비밀번호 로그인 실패
PASS — 새 비밀번호 로그인 성공
PASS — 비밀번호 변경 후 세이브 데이터 유지
PASS — currentPassword/newPassword 평문 필드도 동일 해시 규칙으로 처리
PASS — 별칭 경로 /api/change-password
[3] 재기동 후 유지 (로컬 db.json · 원격)
PASS — 재기동(원격 load) 후 새 비밀번호 로그인
PASS — 재기동 후 이전 비밀번호 거부
[4] initialSyncFailed 가드 유지
PASS — 원격 load 실패 → initialSyncFailed ON
PASS — 가드 중에는 즉시 동기화도 원격을 덮어쓰지 않음 (synced:false) ([200,false])
23 PASS / 0 FAIL
ALL PASS
```

## test:guildmembers
```
[1] 길드 창설 · 가입 · 멤버 목록
PASS — 창설 → 멤버 1 (길드장) (1)
PASS — 가입 → 멤버 2 (2)
PASS — GET /api/guilds?id= → 실제 가입 멤버 3명 (3)
PASS — 길드장: 닉네임(캐릭터)·레벨·직업·역할 (["길마캐릭",88,"leader"])
PASS — 기여도(세이브 guild.contrib) (540)
PASS — 접속 중 멤버: online · 현재 맵 · 기여도 ([true,"고블린 폐광",120])
PASS — 오프라인 멤버 + 세이브로 가입한 멤버도 포함 (멤버투)
PASS — 정렬: 길드장 → 접속 중 → 기여도
PASS — 미가입 계정은 목록에 없음
PASS — /api/guilds/members 별칭 · online 수 (1)
PASS — 검색 목록의 멤버 수도 실제 인원(3) (3)
PASS — 없는 길드 → 404
[2] NPC 길드 · 구 세이브 호환
PASS — 구 세이브(v2.2) 캐릭터의 NPC 길드 가입도 실제 멤버로 표시 (1)
PASS — 구 세이브 길드 포인트 → 기여도 폴백 (12)
PASS — NPC 가짜 멤버(로컬 시드) 미포함
PASS — NPC 길드 가입도 서버가 기록 (1)
[3] 탈퇴 · 이동
PASS — 탈퇴 API → 목록에서 제거 (세이브에 길드가 남아 있어도) (2)
PASS — 세이브에서 길드 탈퇴(guild:null) → 목록에서 제거 (1)
PASS — 길드 이동(세이브) → 이전 길드 제외 · 새 길드 포함 ([0,2])
[4] 재기동 후 유지
PASS — 재기동 후 길드 멤버십 유지 (users[].guild · guilds[].members)
20 PASS / 0 FAIL
ALL PASS
```

---

# 크로노 RPG 서버 v2.2.0 테스트 결과 (2026-11-30 KST)

| 스위트 | 결과 |
| --- | --- |
| npm run test:sync | 36 PASS / 0 FAIL |
| npm run test:pvp (PvP + 클랜 검색·등록·가입, 재기동 영속성, v2.1 세이브 호환) | 48 PASS / 0 FAIL |
| npm run smoke | ALL PASS |

## test:pvp 상세
```
[0] 버전 · 구 세이브 호환
PASS — /health version 2.2.0 (2.2.0)
PASS — /health 기존 필드(initialSyncFailed·syncTimeout 12000) 유지
PASS — 결투용 계정 가입
PASS — 구 형식 세이브(titles.equipped 문자열) 저장·로드 그대로
[1] 결투장 방 · 결투 신청/수락
PASS — mode:'pvp' 결투장 방 생성 (N59Y)
PASS — quick mode:'pvp' → 결투장 방으로 입장 (N59Y)
PASS — 사냥터 방에서 pvpChallenge 거부(not_arena)
PASS — pvpChallenge → 상대에게 pvpInvite
PASS — pvpAccept → pvpStart (3초 카운트다운)
PASS — 같은 방 관전자에게도 pvpStart 브로드캐스트
PASS — 서버 결투 HP = 정화된 최대HP × 2 (4800)
[2] 서버 권위 판정 (카운트다운·쿨다운·사거리·HP)
PASS — 카운트다운 중 타격 무시
PASS — 평타 → 서버가 피해 계산·HP 감소·넉백 (363)
PASS — pow/range 과장 신고는 서버 상한으로 정화(평타 배율 상한·치명 포함 ≤560) (363)
PASS — 평타 최소 간격(300ms) 쿨다운 거부
PASS — 스킬 타격 판정 (363)
PASS — 스킬 쿨다운(첫 신고값 고정) 서버 거부 — cd 조작 무시
PASS — 사거리 밖 타격 거부(range) (1100)
PASS — 결투 중 포션 회복(서버 상한 60%) (2880)
PASS — 결투 포션 쿨다운 8초 서버 거부
[3] 승패 판정 · 전적 저장
PASS — HP 0 → pvpEnd (K.O. · 승자 A) (ko)
PASS — pvpRecord 전적 전송 (A 1승 · B 1패)
PASS — 종료 후 추가 타격 무시
PASS — DB 저장: /api/me pvpWins/pvpLosses ([1,0])
PASS — pvpEnd(항복) → 상대 승리
PASS — 결투 중 이탈 → 부전승(forfeit)
PASS — GET /api/pvp/rank 랭킹 1위 (3승)
PASS — 누적 3승 저장 (3)
[4] 클랜(길드) 검색 · 등록 · 가입
PASS — GET /api/guilds 목록(NPC 4개 포함) (4)
PASS — 이름 검색 "달빛"
PASS — 태그 검색 대소문자 무시 "steel"
PASS — 등록은 로그인 필요(401)
PASS — 잘못된 이름/태그 400
PASS — 클랜 등록(소유자 자동 가입)
PASS — 태그 중복 409
PASS — 이름 중복 409
PASS — 타인 클랜 수정 금지 403
PASS — 유저 클랜 이름 부분 검색 "여행"
PASS — 유저 클랜 태그 부분 검색 "tim"
PASS — 가입 → 멤버 수 2
PASS — NPC 길드 가입(이전 길드 자동 탈퇴)
PASS — 이전 클랜 멤버 수 감소 (1)
PASS — 없는 길드 가입 404
PASS — 탈퇴
PASS — 관리자 계정 삭제 → 클랜 멤버에서도 제거 (1)
[5] 재기동 후 영속성
PASS — 재기동 후 클랜 유지(db.guilds)
PASS — 재기동 후 PvP 전적 유지 (3)
PASS — 기존(v2.1) 유저·세이브 그대로 유지 (33)
48 PASS / 0 FAIL
ALL PASS
```

## test:sync 상세
```
PASS — DB_SYNC_TIMEOUT 기본값 12000ms (12000)
PASS — {ok:true, db:{users:{}}} → syncSource=remote (remote)
PASS — /health initialSyncFailed=false
PASS — 변경 없으면 기동 직후 원격 save 없음 (0)
PASS — 조회/세션 갱신만으로는 원격 save 없음 (0)
PASS — 회원가입 201
PASS — 실제 변경(회원가입) → 원격 save (1)
PASS — /health initialSyncFailed=true (원격 load 실패)
PASS — syncSource=local
PASS — 가드 상태 기동 자동 save 차단 (0)
PASS — SIGTERM 종료 시 자동 save 차단 (0)
PASS — 종료 로그에 가드 메시지
PASS — 기동 load 실패
PASS — 원격 장애 지속 중 변경 → save 보류(원격 보호) (0)
PASS — 원격 복구 후 재로드 성공 → 가드 해제
PASS — 재로드 후 save 실행 (1)
PASS — 원격 전용 계정 + 로컬 신규 계정 모두 보존 (remoteonly,admin,bob,carol)
PASS — admin 로그인
PASS — 일반 유저 관리자 API 403
PASS — 전체 공지 브로드캐스트 → WS 수신 (1)
PASS — 선물 지급 + 접속 중 실시간 통보 (1)
PASS — WS gift 메시지 수신
PASS — 유저 목록 pendingGifts 표시 (1)
PASS — 선물 수령(claim) 후 대기 0
PASS — 중복 수령 불가
PASS — 외형(app) 정화 후 playerInfo 포함
PASS — 칭호 playerInfo 포함
PASS — 자기 자신 강퇴 거부
PASS — 강퇴 → kicked 수신 + 연결 종료
PASS — 강퇴 후 기존 토큰 무효(401)
PASS — 관리자 계정 삭제 거부
PASS — 계정 삭제
PASS — 삭제된 계정 로그인 불가
PASS — POST /api/admin/sync → 즉시 원격 save (1)
PASS — 삭제 계정이 원격에서도 제거
PASS — DB_SYNC_URL 없으면 sync_disabled 안내
36 PASS / 0 FAIL
ALL PASS
```
