# 키오스크 서버 데모 프로젝트

## 클론 받은 다음에 해야할 일
prisma client 생성 해야 함
docker compose 실행 시켜야 함

## docker compose

## swagger + Scalar
**접속 URL**
http://localhost:3000/reference#description/introduction

## eslint 검사

## vitest 셋팅

## prisma

## package.json script

## 환불

### 정책 요약
- 구매된 주문 항목 하나에 최대 한건의 확정 환불만을 허용한다.
  - DB는 이를 위해 Refund.orderItemId의 중복을 막고 있다.
```txt
Ticket.orderItemId (0..1) ──▶ (1) OrderItem.id (1) ◀── (0..1) Refund.orderItemId
                                                              │
                                                              └─ Refund.paymentId ──▶ 원래 결제
```

### 용어 정의
#### claimToken 은 언제 사용하는가
claimToken은 작업을 한 트랜잭션으로 끝내기 어렵고, 작업 도중 담당이 바뀔 수 있을 때 사용합니다.
> 멱등 키는 “같은 요청인가?”, **claimToken은 “지금 이 작업을 맡은 실행인가?”**를 확인하는 용도로 사용된다.

**리스(lease)**는 실행에 작업을 맡겨 두는 기간이다. my-kiosk에서는 리스가 만료되면 다른 실행이 작업을 이어받을 수 있어. 기한이 지나는 것만으로 DB에 저장된 토큰값이 바뀌지는 않는다.

**Idempotency-key**는 요청자와 작업 범위 안에서 기존 멱등 레코드를 찾는데 쓰이고, **claimToken**은 그 행에 결과를 저장하려는 실행이 현재 담당인지 확인하는 데 쓰인다.
status = IN_PROGRESS는 이미 완료된 응답을 덮어쓰지 않게 해. PG에 이미 보낸 호출은 토큰이 바뀌어도 계속 진행될 수 있고, 응답이 돌아온 뒤 DB 반영 단계에서 담당 토큰을 확인한다.

### 정상 프로세스
**T1**
- 이용권 종료
- 일시 정지 종료
- 좌석 해제
- 환불 확정
- 최초 취소 요청 기록

**PG 요청**
- PG사에 환불 요청

**T2**
PG 전송 결과 반영
- 취소 결과
- 실제 지급액
- 환불 지급 상태
- 원장에 반영

### 시드 데이터