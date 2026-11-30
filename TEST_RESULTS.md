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
