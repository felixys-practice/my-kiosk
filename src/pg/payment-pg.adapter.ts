import type {
  PaymentApprovalRequest,
  PaymentApprovalResult,
} from './payment-pg.gateway';

/**
 * PG사별 승인 어댑터
 * - PG API를 호출하고 그 PG의 응답을 PaymentApprovalResult로 바꾼다
 */
export interface PaymentPgAdapter {
  /** @param signal 응답 제한 시간을 넘기면 켜지는 중단 신호 */
  requestApproval(
    request: PaymentApprovalRequest,
    signal: AbortSignal,
  ): Promise<PaymentApprovalResult>;
}

export const PAYMENT_PG_ADAPTER = Symbol('PAYMENT_PG_ADAPTER');
