
## 11:09 | felix-y-s/feature/payment
결제 설계 문서 검수 질문 2·3 통과: P-INV-05 예외에 R-01 추가 및 10장 Q2 수정, 5-2에 판단불가 콜백 규칙과 보내기 전 실패 정의 축소 반영, 부록 A-18 추가(payment.service.ts:78-86 전 오류 FAILED 처리로 P-INV-06 위반 기록).
## 11:22 | felix-y-s/feature/payment
결제 설계 문서 검수 질문 4 조건부 통과(콜백·대사 동시 T3/T7: 주문 행 잠금+상태 재읽기, P-INV-04/08 unique, 커밋 뒤 PG 취소 전송); 조건은 운영자 확인 조회 조건 "status=REQUESTED AND reviewRequiredAt IS NOT NULL"을 5-4·8장에 명시하는 것이고, 질문 5 착수(payment src 25-60행 확인).
## 11:27 | felix-y-s/feature/payment
검수 질문 5(동시 결제 2건, P-INV-01) 조건부 통과: 주문 행 FOR UPDATE로 직렬화되나 기존 createPayment(payment.repository.ts:21-50)는 주문 행 미잠금이라 부록 A-19 추가 조건; 질문 6 착수(설계 문서 196-215행 확인).
## 11:37 | felix-y-s/feature/payment
검수 Q6 통과: `cancelOrder`(order.service.ts:205-229)가 REQUESTED 결제 중에도 선점을 풀고 주문 행을 잠그지 않음을 확인, 결제 중 취소 409 거부(A) 채택, 수정 조건은 A-04·P-INV-07 지키는 수단·6장 문구, 주문 취소 확장(B)은 8장 보류; Q7 착수(정렬 순서 grep).
## 11:55 | felix-y-s/feature/payment
검수 Q7~Q9 통과(조건 반영): Q7 5-3 규칙6 id 오름차순 잠금·A-03 보강, 운영자 표시 예외·5-6 조회 화면 판정만(해제X) 명시; Q8 5-2 기본 규칙(표 없는 PENDING/CANCELLED 입력→상태 불변·경고·200)·A-20(기존 PENDING 결제 정리, payment.repository.ts:54) 추가; Q9 설계 결정 3건 동의(REQUESTED 생성, reviewRequiredAt 컬럼, Payment.id 기준 콜백 조회); 9문항 완료, v0.7 일괄 반영 착수.