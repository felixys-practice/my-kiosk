import { Injectable } from '@nestjs/common';
import type { PaymentPgAdapter } from './payment-pg.adapter';
import type {
  PaymentApprovalRequest,
  PaymentApprovalResult,
} from './payment-pg.gateway';

/**
 * 실제 PG 연동 전의 모의 승인 요청
 * - 응답 지연을 흉내 내려고 30% 확률로 100ms 늦게 접수를 응답한다
 * - PG 거래 ID는 결제 식별자를 그대로 쓴다
 */
@Injectable()
export class SimulatedPaymentPgAdapter implements PaymentPgAdapter {
  async requestApproval(
    request: PaymentApprovalRequest,
  ): Promise<PaymentApprovalResult> {
    if (Math.random() < 0.3) {
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    return { result: 'ACCEPTED', pgTransactionId: request.paymentId };
  }
}
