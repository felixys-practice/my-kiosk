# Archive

## Week of 2026-12-14
approval-review 스킬을 0~8절로 개편하고 E2E 일치 기준과 review-steps 템플릿 3종을 정리함. my-kiosk 환불 검수 C-01~C-04를 완료하고 C-02 린트 112건, C-04 R-60 실패를 결함으로 기록함. 환불 흐름에서 DB TX 확정과 PG 취소를 분리하고 중복 지급 방지 3장치를 정리했으나 R-37 가드는 미확인임. Redis IdempotencyInterceptor 미사용을 확인하고 nest-skills에 DB 멱등 기록 방식을 추가해 0.3.0으로 올려 PR #7을 생성함. 결제 설계 Q1~Q24를 확정하고 설계 검토 22건을 반영함.

## Week of 2026-12-07
R-16 확인, 수업 3·정책 STE·E2E 규칙 작성. 환불 검수 문서 체계·Q1~Q9 확정, flightdeck·diagram-design·lot-map 설치. C-02 eslint 112건 보류, C-04 R-60 실패, E2E 177건 미실행, R-37 미해결.

## Week of 2026-11-30
검수 지도 v0.5, 정책 R-01~66 확정. E2E 177건 미실행, R-37 미해결.

## Week of 2026-11-23
claimToken lease·멱등성, PG HMAC 통합. PG 정합성 7건(HIGH 1 미수정).

## Week of 2026-11-16
PG lock 순서·atomic recovery, Vitest/TDD 규칙. 666+213 통과.

## Week of 2026-11-09
idempotency 커밋, migration 95건 리셋. lint 실패로 PR 차단.

## Week of 2026-11-02
REVOKED→409, lease, PG recovery 분리. 601+200 통과.

## Week of 2026-10-26
정책 push, 구현 local. unit 266 통과.

## Week of 2026-10-19
환불 문서 완료, Payout/Ledger local. PR #4–#7 merge, 버그 8건 보류.

## Week of 2026-10-05
Ledger/SettlementBatch/RefundLock, UI spec 확정.

## Week of 2026-09-07
TicketPause E2E 10/10, SessionLifecycle SSoT.

## Week of 2026-08-31
RefundLock 수정, 배포.

## Week of 2026-08-25
RTR/PaymentCancel-first API, auth/Joi/CQRS.

## Week of 2026-08-18
PaymentCancelItem N:M, 누적 검증 gap.

## Week of 2026-08-04
Order TX, 에러·스키마, Raw SQL 패턴 9종.

## Week of 2026-07-28
에러 인프라, TS strict.

## Week of 2026-07-21
NestJS/Prisma-PG, settlement TX/backoff.