# 환불 검수 발견 사항

> 기준선: 커밋 `a167c0e`. 처리한 항목은 지운다.

| ID | 구분 | 내용 | 위치 |
|---|---|---|---|
| F-05 | 정독 확인 | 소유자를 확인하기 전에 이용권·결제·세션·좌석 행을 잠근다. 다른 고객의 이용권으로 요청해도 행이 잠겨, 응답은 같아도 처리 시간이 달라질 수 있다(추론) | [`refund-acceptance.service.ts:216-226`](../../../src/refund/refund-acceptance.service.ts#L216-L226) |
| F-06 | 정독 확인 | 신청 시각을 트랜잭션 콜백 안에서 정한다. 멱등 처리 재시도로 콜백이 다시 실행되면 신청 시각이 바뀔 수 있다(추론) | [`refund-acceptance.service.ts:106`](../../../src/refund/refund-acceptance.service.ts#L106) |
| F-07 | 정리 | 검수 범위의 Prettier 린트 오류 7건 | [`refund.repository.ts:709`](../../../src/refund/refund.repository.ts#L709) 외 테스트 6곳 |
| F-08 | 문서 상태 | FR-052~057이 구현·테스트됐는데 "미구현"으로 적혀 있다(DB 통합·E2E 통과 확인, 2026-11-26) | [`spec.md:3`](../spec.md#L3), [`tasks.md`](../tasks.md) RC-T01~T05, [`tdd/test-list.md`](../tdd/test-list.md) RC-01~RC-11 |
| F-09 | 문서 상태 | 재시도 API 제거 테스트 이름에 `RC-05`가 붙어 있으나 test-list 기준 `RC-08`이다 | [`refund-operations.e2e-spec.ts:122`](../../../test/refund-operations.e2e-spec.ts#L122) |
