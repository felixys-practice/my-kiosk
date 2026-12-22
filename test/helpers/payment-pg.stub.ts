/**
 * 결제 E2E 전용 PG 대역
 * - 실제 PG 대신 승인 요청의 즉시 응답을 테스트가 정한다
 * - 받은 승인 요청(결제 식별자·금액)을 기록해 테스트가 확인할 수 있게 한다
 * - 응답 지연(시간 초과)과 응답 대신 오류(네트워크 오류)를 흉내 낸다
 */
import type {
  PaymentApprovalRequest,
  PaymentApprovalResult,
  PaymentPgGateway,
} from '../../src/pg/payment-pg.gateway';

/** 대역이 받은 승인 요청 기록 */
export type PaymentApprovalCall = PaymentApprovalRequest & { calledAt: Date };

/** 다음 승인 요청 하나에 적용할 동작 */
type Planned =
  | { kind: 'respond'; value: PaymentApprovalResult }
  | { kind: 'throw'; error: Error };

/** 정해 둔 동작이 없을 때의 응답: 접수, PG 거래 ID는 결제 식별자 */
const acceptWithPaymentId = (
  request: PaymentApprovalRequest,
): PaymentApprovalResult => ({
  result: 'ACCEPTED',
  pgTransactionId: request.paymentId,
});

export class PaymentPgStub implements PaymentPgGateway {
  /** 받은 승인 요청 (호출 순서대로) */
  readonly approvalCalls: PaymentApprovalCall[] = [];

  private plan: Planned[] = [];
  private delayMs = 0;
  private responseGate: Promise<void> | undefined;

  /**
   * 다음 승인 요청들의 응답을 순서대로 정한다
   * @param results 호출 순서대로 돌려줄 응답
   * @returns 이 대역(연쇄 호출용)
   */
  respondWith(...results: PaymentApprovalResult[]): this {
    this.plan.push(
      ...results.map((value) => ({ kind: 'respond' as const, value })),
    );
    return this;
  }

  /**
   * 다음 승인 요청 하나를 응답 대신 오류로 끝낸다(연결 거부 등 네트워크 오류 흉내)
   * @param error 던질 오류
   * @returns 이 대역(연쇄 호출용)
   */
  failNextWith(error: Error): this {
    this.plan.push({ kind: 'throw', error });
    return this;
  }

  /**
   * 모든 응답을 지정한 시간만큼 늦춘다
   * @param ms 지연 시간(밀리초)
   * @returns 이 대역(연쇄 호출용)
   */
  delayResponses(ms: number): this {
    this.delayMs = ms;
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
    if (this.delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.delayMs));
    }
    if (!planned) return acceptWithPaymentId(request);
    if (planned.kind === 'throw') throw planned.error;
    return planned.value;
  }

  /** 호출 기록·계획·지연을 처음 상태로 되돌린다 */
  reset(): void {
    this.approvalCalls.length = 0;
    this.plan = [];
    this.delayMs = 0;
    this.responseGate = undefined;
  }
}
