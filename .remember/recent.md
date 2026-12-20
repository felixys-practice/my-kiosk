# Recent

## 2026-12-17
nest-skills에 DB 멱등 기록 방식을 추가하고 0.3.0으로 올려 커밋 후 PR #7을 생성함. 인터셉터로 가능한 본문 해시·리소스 권한은 확장 가능으로, 트랜잭션 참여·이중쓰기는 구조적 한계로 분리함. 결제 설계 Q1~Q24 추천안을 확정하고 설계 문서를 v0.4까지 작성함(미커밋, 사용자 재검토 대기). 설계 검토 22건(v0.2 15건, v0.3 재검토 7건)을 설계 세션과 합의해 반영하며, 주요 결정은 잠금 순서 주문→결제→좌석→선점, 선점 만료로만 해제, 결과 불명 시 5분 뒤 PG 대사임. my-kiosk 리뷰 실습용 program.js 작성 요청을 접수했고, 작성 전 대기 중임.

## 2026-12-19
archify로 refund-payout·refund-events 다이어그램을 만들고, bocaccio 환불 매트릭스를 A안(이벤트 열×테이블 행, 칸마다 전→후 상태)으로 재작성해 Explainer 1페이지로 바꿈. 사용자가 지적한 ①/⑥ 패널의 Ticket·TicketPause 표기 중복은 수정 전 상태로 남음. task-observer 관찰 1건은 id 충돌로 미기록됨. 결제 설계 docs v0.2 검토 15건을 설계 세션과 합의해 v0.4까지 반영했으나 미커밋·미검토 상태임(선점 해제는 만료로만, 잠금 순서 주문→결제→좌석→선점).

## Identity Candidates
- IDENTITY CANDIDATE: RefundLock, partial indexes, state enums and PgCancelInquiryResult underpin concurrency, idempotency, cumulative validation and audit trails.
- IDENTITY CANDIDATE: Append-only Ledger, PaymentCancel first-write guard and separate settlement batches/realtime queries.