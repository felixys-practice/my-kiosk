import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PAYMENT_PG_ADAPTER } from './payment-pg.adapter';
import type { PaymentPgAdapter } from './payment-pg.adapter';
import type {
  PaymentApprovalRequest,
  PaymentApprovalResult,
  PaymentPgGateway,
} from './payment-pg.gateway';
import { callPg } from './pg-call';

/**
 * 모든 PG에 공통인 승인 요청 처리
 * - 어댑터의 예외와 시간 초과는 PG가 요청을 받았는지 알 수 없으므로 결과 불명이다 (ADR-0001)
 */
@Injectable()
export class DefaultPaymentPgGateway implements PaymentPgGateway {
  constructor(
    @Inject(PAYMENT_PG_ADAPTER) private readonly adapter: PaymentPgAdapter,
    private readonly configService: ConfigService,
  ) {}

  async requestApproval(
    request: PaymentApprovalRequest,
  ): Promise<PaymentApprovalResult> {
    const outcome = await callPg(
      'PG 승인 요청',
      this.configService.get<number>('payment.pgTimeoutSeconds')!,
      (signal) => this.adapter.requestApproval(request, signal),
    );
    return outcome.ok
      ? outcome.value
      : { result: 'UNKNOWN', reason: outcome.reason };
  }
}
