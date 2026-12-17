
## 14:33 | felix-y-s/feature/payment
결제 설계 Q6~Q20 추천안 확정: 범위는 요청~종결(SUCCESS/FAILED), 환불은 모듈 호출까지, 콜백 방식 유지, 금액 불변식(REQUESTED+SUCCESS 합 ≤ Order.totalAmount), 결과 불명 시 REQUESTED 유지 후 5분 뒤 PG 조회 대사(30분 초과 시 운영자 확인), REQUESTED 중 고정석 선점 유지, 성공 시 동일 트랜잭션 매출 Ledger 생성, 종결 후 늦은 승인은 acceptPaymentMismatch로 자동 환불, 주문 행 FOR UPDATE 동시성 제어, 키오스크 GET polling, 복합 결제 제외, 설계 문서 `docs/결제_설계.md` 작성.