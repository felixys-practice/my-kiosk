# Recent

## 2026-12-19
archify로 refund-payout·refund-events 다이어그램과 bocaccio 환불 매트릭스 A안(이벤트 열×테이블 행)을 작성해 Explainer 1페이지로 변경함. ①/⑥ 패널 Ticket·TicketPause 표기 중복은 미수정. 결제 설계 docs v0.2 검토 15건을 v0.4까지 반영했으나 미커밋·미검토이며, 선점 해제는 만료로만 함. task-observer 관찰 1건은 id 충돌로 미기록.

## 2026-12-20
결제 설계 grilling(Q1~Q24)을 확정하고 설계 문서를 v0.1에서 v0.5까지 작성·개정함(미커밋). 검토를 반영해 잠금 순서 주문→결제→좌석→선점, 선점 활성화·판정·종결 분리, 키오스크 polling 중단 규칙, 선점 만료 규칙을 정함. 용어집과 ADR 0001·0002를 신설하고 archify 다이어그램 4종(상태 전이·시퀀스·상태 변화·매트릭스)을 작성함. 매트릭스에 결제 흐름 추가 작업은 진행 중임.

## 2026-12-21
결제 설계 grilling(Q1~Q24)을 확정하고 설계 문서를 v0.2~v0.6 버전으로 작성·개정함(미커밋, 설계 세션과 협의). 잠금 순서 주문→결제→좌석→선점, 선점 지연 해제, R-05, 키오스크 polling 중단, "확정" 용어를 판정·종결로 분리하는 결정을 반영함. GLOSSARY.md 업무 용어 16개와 ADR 0001(결과 불명≠실패)·0002(선점 만료 규칙+지연 해제)를 신설하고, archify로 상태 전이·시퀀스·매트릭스 다이어그램을 작성함. 실제 `[HUMAN]` 요청 1건에 미응답 상태임.

## Identity Candidates
- IDENTITY CANDIDATE: RefundLock, partial indexes, state enums and PgCancelInquiryResult underpin concurrency, idempotency, cumulative validation and audit trails.
- IDENTITY CANDIDATE: Append-only Ledger, PaymentCancel first-write guard and separate settlement batches/realtime queries.