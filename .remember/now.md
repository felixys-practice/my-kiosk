
## 19:13 | felix-y-s/feature/payment
grilling으로 결제 결정 Q1~Q24를 확정하고 `docs/결제_설계.md` v0.3을 미커밋 상태로 작성했다(상태 T1~T7, 불변식 P-INV-01~08, 잠금 순서 주문→결제→선점, 1차 검토 15건 반영); 2차 검토 7건(재결제 시 선점 해제 충돌, 주문 없는 선점, reviewRequiredAt 조건부 기록 등)은 응답 대기 중.