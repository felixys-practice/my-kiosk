
## 11:09 | felix-y-s/feature/payment
결제 설계 문서 검수 질문 2·3 통과: P-INV-05 예외에 R-01 추가 및 10장 Q2 수정, 5-2에 판단불가 콜백 규칙과 보내기 전 실패 정의 축소 반영, 부록 A-18 추가(payment.service.ts:78-86 전 오류 FAILED 처리로 P-INV-06 위반 기록).
## 11:22 | felix-y-s/feature/payment
결제 설계 문서 검수 질문 4 조건부 통과(콜백·대사 동시 T3/T7: 주문 행 잠금+상태 재읽기, P-INV-04/08 unique, 커밋 뒤 PG 취소 전송); 조건은 운영자 확인 조회 조건 "status=REQUESTED AND reviewRequiredAt IS NOT NULL"을 5-4·8장에 명시하는 것이고, 질문 5 착수(payment src 25-60행 확인).
## 11:27 | felix-y-s/feature/payment
검수 질문 5(동시 결제 2건, P-INV-01) 조건부 통과: 주문 행 FOR UPDATE로 직렬화되나 기존 createPayment(payment.repository.ts:21-50)는 주문 행 미잠금이라 부록 A-19 추가 조건; 질문 6 착수(설계 문서 196-215행 확인).