/** PG 승인 요청 내용 */
export type PaymentApprovalRequest = {
  paymentId: string; // PG 주문 번호로 쓰는 결제 식별자
  amount: number; // 승인 요청 금액(원)
};

/** PG가 승인 요청을 접수한 응답. 승인 결과는 콜백으로 온다 */
export type PaymentApprovalAccepted = {
  pgTransactionId: string;
};

/**
 * 결제 도메인이 쓰는 PG 승인 포트
 * - E2E는 이 토큰만 테스트 대역(test/helpers/payment-pg.stub.ts)으로 바꾼다
 */
export interface PaymentPgGateway {
  /**
   * PG에 결제 승인을 요청한다
   * @throws 접수 응답을 받지 못했을 때
   */
  requestApproval(
    request: PaymentApprovalRequest,
  ): Promise<PaymentApprovalAccepted>;
}

/** PaymentPgGateway 주입 토큰 */
export const PAYMENT_PG_GATEWAY = Symbol('PAYMENT_PG_GATEWAY');
