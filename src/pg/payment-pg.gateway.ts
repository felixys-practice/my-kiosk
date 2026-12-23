/** PG 승인 요청 내용 */
export type PaymentApprovalRequest = {
  paymentId: string; // PG 주문 번호로 쓰는 결제 식별자
  amount: number; // 승인 요청 금액(원)
};

/**
 * PG 승인 요청의 즉시 응답 분류 (결제 설계 5-1)
 * - ACCEPTED·APPROVED: PG가 요청을 받았다. 종결은 콜백과 대사가 한다
 * - REJECTED: PG가 즉시 거절했다(T2)
 * - NOT_SENT: 서버가 PG에 보내기 시작하기 전에 실패했다(T2). 연결 단계 오류는 여기에 넣지 않는다
 * - UNKNOWN: PG가 요청을 받았는지 알 수 없다(판단할 수 없는 응답 등)
 */
export type PaymentApprovalResult =
  | { result: 'ACCEPTED'; pgTransactionId?: string }
  | { result: 'APPROVED'; pgTransactionId?: string }
  | { result: 'REJECTED'; reason: string }
  | { result: 'NOT_SENT'; reason: string }
  | { result: 'UNKNOWN'; reason: string };

/**
 * 결제 도메인이 쓰는 PG 승인 포트
 * - E2E는 이 토큰만 테스트 대역(test/helpers/payment-pg.stub.ts)으로 바꾼다
 * - 구현이 예외를 던지거나 응답 제한 시간을 넘기면 결제 서비스는 UNKNOWN으로 본다
 */
export interface PaymentPgGateway {
  /** PG에 결제 승인을 요청한다 */
  requestApproval(
    request: PaymentApprovalRequest,
  ): Promise<PaymentApprovalResult>;
}

/** PaymentPgGateway 주입 토큰 */
export const PAYMENT_PG_GATEWAY = Symbol('PAYMENT_PG_GATEWAY');
