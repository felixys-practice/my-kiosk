/**
 * 결제 E2E 전용 PG 대역
 * - 실제 PG 대신 승인 요청의 즉시 응답을 테스트가 정한다
 * - 받은 승인 요청(결제 식별자·금액)을 기록해 테스트가 확인할 수 있게 한다
 * - 응답을 붙잡아 PG 응답 대기 중인 상태를 흉내 낸다
 */
import type {
  PaymentApprovalRequest,
  PaymentApprovalResult,
  PaymentPgGateway,
} from '../../src/pg/payment-pg.gateway';

/** 대역이 받은 승인 요청 기록 */
export type PaymentApprovalCall = PaymentApprovalRequest & { calledAt: Date };

/** 정해 둔 응답이 없을 때의 응답: 접수, PG 거래 ID는 결제 식별자 */
const acceptWithPaymentId = (
  request: PaymentApprovalRequest,
): PaymentApprovalResult => ({
  result: 'ACCEPTED',
  pgTransactionId: request.paymentId,
});

export class PaymentPgStub implements PaymentPgGateway {
  /** 받은 승인 요청 (호출 순서대로) */
  readonly approvalCalls: PaymentApprovalCall[] = [];

  private plan: PaymentApprovalResult[] = [];
  private responseGate: Promise<void> | undefined;

  /**
   * 다음 승인 요청들의 응답을 순서대로 정한다
   * @param results 호출 순서대로 돌려줄 응답
   * @returns 이 대역(연쇄 호출용)
   */
  respondWith(...results: PaymentApprovalResult[]): this {
    this.plan.push(...results);
    return this;
  }

  /**
   * 테스트가 release()를 부를 때까지 응답을 붙잡는다(요청 처리 도중 상태 확인용)
   * @returns 붙잡은 응답을 내보내는 함수
   */
  holdResponses(): () => void {
    let release!: () => void;
    this.responseGate = new Promise<void>((resolve) => (release = resolve));
    return release;
  }

  async requestApproval(
    request: PaymentApprovalRequest,
  ): Promise<PaymentApprovalResult> {
    this.approvalCalls.push({ ...request, calledAt: new Date() });
    const planned = this.plan.shift();
    if (this.responseGate) await this.responseGate;
    return planned ?? acceptWithPaymentId(request);
  }

  /** 호출 기록·계획·응답 붙잡기를 처음 상태로 되돌린다 */
  reset(): void {
    this.approvalCalls.length = 0;
    this.plan = [];
    this.responseGate = undefined;
  }
}
