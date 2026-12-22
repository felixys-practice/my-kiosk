# Recent

## 2026-12-20
결제 설계 grilling(Q1~Q24)을 확정하고 설계서를 v0.1에서 v0.5까지 개정했다(미커밋). 잠금 순서(주문→결제→좌석→선점)와 키오스크 polling 중단 규칙을 정했다. 용어집, ADR 0001·0002, archify 다이어그램 4종을 작성했다.

## 2026-12-21
결제 설계서 v0.2~v0.6을 설계 세션과 협의하며 개정했다(미커밋). 선점 지연 해제, R-05, "확정"을 판정·종결로 분리하는 결정을 반영했다. 용어집 업무 용어 16개, ADR 0001·0002, archify 다이어그램 3종을 작성했다. 실제 `[HUMAN]` 요청 1건에 미응답 상태다.

## 2026-12-22
결제 설계서를 v0.2에서 v0.7까지 개정하고 검수 9문항을 통과시켰다. grilling Q1~Q24를 확정했고, 용어집·ADR 0001·0002·archify 다이어그램 3종·matt-pocock 설정을 작성했다(미커밋). spec 이슈 #12와 하위 #13~#28을 생성했다. #13은 PR #29 머지로 닫혔고, #14는 PR #30으로 올렸다(단위 604·e2e 209 통과). 미해결: T2 잠금 담당 티켓 미정, 보내기 전 실패 경로, 응답 본문 상태 필드.

## Identity Candidates
- IDENTITY CANDIDATE: RefundLock, partial indexes, state enums and PgCancelInquiryResult underpin concurrency, idempotency, cumulative validation and audit trails.
- IDENTITY CANDIDATE: Append-only Ledger, PaymentCancel first-write guard and separate settlement batches/realtime queries.