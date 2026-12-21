# Recent

## 2026-12-19
archify로 refund-payout·refund-events 다이어그램을 만들고, bocaccio 환불 매트릭스를 A안(이벤트 열×테이블 행, 칸마다 전→후 상태)으로 재작성해 Explainer 1페이지로 바꿈. 사용자가 지적한 ①/⑥ 패널의 Ticket·TicketPause 표기 중복은 수정 전 상태로 남음. task-observer 관찰 1건은 id 충돌로 미기록됨. 결제 설계 docs v0.2 검토 15건을 설계 세션과 합의해 v0.4까지 반영했으나 미커밋·미검토 상태임(선점 해제는 만료로만, 잠금 순서 주문→결제→좌석→선점).

## 2026-12-20
결제 설계 grilling(Q1~Q24)을 확정하고 설계 문서를 v0.1에서 v0.5까지 작성·개정함(미커밋). 검토를 반영해 잠금 순서 주문→결제→좌석→선점, 선점 활성화·판정·종결 분리, 키오스크 polling 중단 규칙, 선점 만료 규칙을 정함. 용어집과 ADR 0001·0002를 신설하고, archify 다이어그램 4종(상태 전이·시퀀스·상태 변화·매트릭스)을 작성함. 매트릭스에 결제 흐름을 추가하는 작업은 진행 중임.

## Identity Candidates
- IDENTITY CANDIDATE: RefundLock, partial indexes, state enums and PgCancelInquiryResult underpin concurrency, idempotency, cumulative validation and audit trails.
- IDENTITY CANDIDATE: Append-only Ledger, PaymentCancel first-write guard and separate settlement batches/realtime queries.