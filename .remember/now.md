
## 14:31 | felix-y-s/feature/payment
`docs/결제_설계.md` v0.5 개정: "확정" 용어를 선점 활성화·판정·종결로 분리, `GLOSSARY.md` 신설, R-05 위험 추가, 키오스크 polling 중단 규칙, ADR 0001·0002 작성 (커밋 보류)
## 14:45 | felix-y-s/feature/payment
결제 설계 v0.5 기준 archify 다이어그램 3종을 만들었다: 상태 전이(`lifecycle-payment-20261220-143202`, 경로별 재작도 `lifecycle-payment-by-trigger-20261220-143753`에서 T2·T4·T5·T6 분리), 시퀀스(`sequence-payment-channels-20261220-144104`, POST·GET·콜백·대사 4구간), 상태값 전→후 메모 보강 착수(좌석 enum 확인 중).
## 15:49 | felix-y-s/feature/payment
grilling으로 결제 Q1~Q24 확정 후 `docs/결제_설계.md` v0.1→v0.4 작성, 검토 2회 반영(선점 유지·지연 해제, 잠금 순서 주문→결제→좌석→선점, READ COMMITTED 전제, 부록 A 코드 차이 A-01~A-16), 미커밋.