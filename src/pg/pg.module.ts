import { Module } from '@nestjs/common';
import { PgService } from './pg.service';
import {
  PG_CANCEL_CLIENT,
  UnconfiguredPgCancelClient,
} from './pg-cancel.client';
import { LoggerModule } from 'src/logger/logger.module';
import { REFUND_PG_GATEWAY } from './refund-pg.gateway';
import { PAYMENT_PG_GATEWAY } from './payment-pg.gateway';
import { PAYMENT_PG_ADAPTER } from './payment-pg.adapter';
import { DefaultPaymentPgGateway } from './default-payment-pg.gateway';
import { SimulatedPaymentPgAdapter } from './simulated-payment-pg.adapter';

@Module({
  imports: [LoggerModule],
  providers: [
    PgService,
    // 실제 PG 연동 전에는 미연동 전송 계층을 쓴다(송신 NOT_SENT, 조회 QUERY_ERROR)
    { provide: PG_CANCEL_CLIENT, useClass: UnconfiguredPgCancelClient },
    // 환불 PG 취소 포트. E2E는 이 토큰만 테스트 대역으로 바꾼다
    { provide: REFUND_PG_GATEWAY, useExisting: PgService },
    // 실제 PG 연동 전에는 모의 승인 어댑터를 쓴다
    { provide: PAYMENT_PG_ADAPTER, useClass: SimulatedPaymentPgAdapter },
    // 결제 PG 승인 포트. E2E는 이 토큰만 테스트 대역으로 바꾼다
    { provide: PAYMENT_PG_GATEWAY, useClass: DefaultPaymentPgGateway },
  ],
  exports: [PgService, REFUND_PG_GATEWAY, PAYMENT_PG_GATEWAY],
})
export class PgModule {}
