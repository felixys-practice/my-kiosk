/**
 * 결제 E2E 전용 PG 대역
 * - 실제 PG 대신 승인 요청 응답을 테스트가 정한다
 * - 받은 승인 요청(결제 식별자·금액)을 기록해 테스트가 확인할 수 있게 한다
 */
import type {
  PaymentApprovalRequest,
  PaymentApprovalAccepted,
  PaymentPgGateway,
} from '../../src/pg/payment-pg.gateway';

/** 대역이 받은 승인 요청 기록 */
export type PaymentApprovalCall = PaymentApprovalRequest & { calledAt: Date };

export class PaymentPgStub implements PaymentPgGateway {
  /** 받은 승인 요청 (호출 순서대로) */
  readonly approvalCalls: PaymentApprovalCall[] = [];

  /**
   * 승인 요청을 받아 접수를 응답한다
   * - PG 거래 ID는 결제 식별자를 그대로 쓴다(기본 구현과 같다)
   * @param request 결제 식별자와 금액
   * @returns 접수 응답
   */
  requestApproval(
    request: PaymentApprovalRequest,
  ): Promise<PaymentApprovalAccepted> {
    this.approvalCalls.push({ ...request, calledAt: new Date() });
    return Promise.resolve({ pgTransactionId: request.paymentId });
  }

  /** 호출 기록을 처음 상태로 되돌린다 */
  reset(): void {
    this.approvalCalls.length = 0;
  }
}
