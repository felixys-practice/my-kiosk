import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TransactionLoggerService } from '../logger/transaction-logger.service';
import { PgCancelQueryResult, PgCancelSendResult } from './pg.types';
import { PG_CANCEL_CLIENT } from './pg-cancel.client';
import type {
  PgCancelClient,
  PgCancelRequest,
  PgRawResponse,
} from './pg-cancel.client';
import { callPg } from './pg-call';
import type { PgCallOutcome } from './pg-call';

@Injectable()
export class PgService {
  constructor(
    private readonly transactionLoggerService: TransactionLoggerService,
    @Inject(PG_CANCEL_CLIENT) private readonly cancelClient: PgCancelClient,
    private readonly configService: ConfigService,
  ) {}

  /**
   * 환불 PG 취소를 보낸다 (API 계약 §8)
   * @param request PG 취소 요청 식별자(PG 멱등 키)와 금액
   * @returns 계약 §8의 송신 결과
   */
  async sendCancel(request: PgCancelRequest): Promise<PgCancelSendResult> {
    // 실제 PG가 연결되지 않았으면 보내기 전 실패가 확실하다
    if (!this.cancelClient.configured) {
      return { result: 'NOT_SENT', reason: 'PG 미연동' };
    }

    // 전송 중 예외와 시간 초과는 PG 도달 여부를 모르므로 결과 불명이다(보내기 전 실패가 확인된 경우만 NOT_SENT)
    const outcome = await this.callRefundPg('PG 송신', (signal) =>
      this.cancelClient.send(request, signal),
    );
    if (!outcome.ok) return { result: 'UNKNOWN', reason: outcome.reason };
    const response = outcome.value;

    // 정상 HTTP 상태(2xx)가 아니면 본문을 지급 근거로 쓰지 않고 결과 불명으로 둔다
    const body = response.body;
    if (response.httpStatus < 200 || response.httpStatus >= 300) {
      return {
        result: 'UNKNOWN',
        reason: `비정상 PG 송신 응답(HTTP ${response.httpStatus})`,
      };
    }

    // PG가 접수만 함(최종 결과는 조회로 확인)
    if (body?.status === 'ACCEPTED') return { result: 'ACCEPTED' };

    // PG가 즉시 취소함. 실제 취소액·거래 ID가 없으면 결과를 모르는 것으로 둔다
    if (
      body?.status === 'SUCCEEDED' &&
      typeof body.cancelledAmount === 'number' &&
      typeof body.pgTransactionId === 'string'
    ) {
      return {
        result: 'SUCCEEDED',
        pgTransactionId: body.pgTransactionId,
        cancelledAmount: body.cancelledAmount,
      };
    }

    // PG가 해당 요청을 거절함
    if (body?.status === 'REJECTED') {
      return { result: 'REJECTED', reason: body.reason ?? '' };
    }

    // 판단할 수 없는 응답은 보낸 뒤 결과를 모르는 것으로 보고 조회로 확인한다
    return {
      result: 'UNKNOWN',
      reason: `판단할 수 없는 PG 송신 응답(HTTP ${response.httpStatus})`,
    };
  }

  /**
   * 환불 PG 취소 결과를 조회한다 (API 계약 §8)
   * @param request 조회할 PG 취소 요청 식별자
   * @returns 계약 §8의 조회 결과
   */
  async inquireCancel(request: {
    paymentCancelId: string;
  }): Promise<PgCancelQueryResult> {
    // 실제 PG가 연결되지 않았으면 결과를 알 수 없으므로 조회 오류다
    if (!this.cancelClient.configured) {
      return { result: 'QUERY_ERROR', reason: 'PG 미연동' };
    }

    // 조회 중 예외와 시간 초과는 결과를 알 수 없으므로 조회 오류다
    const outcome = await this.callRefundPg('PG 조회', (signal) =>
      this.cancelClient.inquire(request, signal),
    );
    if (!outcome.ok) return { result: 'QUERY_ERROR', reason: outcome.reason };
    const response = outcome.value;

    // PG가 미접수를 확정한 응답만 NOT_FOUND다. 일반 HTTP 404는 미접수 근거가 아니다
    if (
      response.httpStatus === 200 &&
      response.body?.status === 'NOT_FOUND' &&
      response.body.authoritative === true
    ) {
      return { result: 'NOT_FOUND', authoritative: true };
    }

    // 취소 성공. 실제 취소액·거래 ID가 없으면 지급액을 알 수 없으므로 조회 오류로 둔다
    const body = response.body;
    if (
      response.httpStatus === 200 &&
      body?.status === 'SUCCEEDED' &&
      typeof body.cancelledAmount === 'number' &&
      typeof body.pgTransactionId === 'string'
    ) {
      return {
        result: 'SUCCEEDED',
        pgTransactionId: body.pgTransactionId,
        cancelledAmount: body.cancelledAmount,
      };
    }
    // PG가 처리 중
    if (response.httpStatus === 200 && body?.status === 'IN_PROGRESS') {
      return { result: 'IN_PROGRESS' };
    }

    // PG가 취소 실패를 확정함
    if (response.httpStatus === 200 && body?.status === 'FAILED') {
      return { result: 'FAILED', reason: body.reason ?? '' };
    }
    return {
      result: 'QUERY_ERROR',
      reason: `판단할 수 없는 PG 조회 응답(HTTP ${response.httpStatus})`,
    };
  }

  private callRefundPg(
    label: string,
    call: (signal: AbortSignal) => Promise<PgRawResponse>,
  ): Promise<PgCallOutcome<PgRawResponse>> {
    return callPg(
      label,
      this.configService.get<number>('refund.pgTimeoutSeconds')!,
      call,
    );
  }

  // PG 결제 승인 요청
  async requestPaymentApproval(
    orderId: string,
    orderItemId: string,
    userId: string,
    amount: number,
  ) {
    // TODO: PG 결제 승인 요청
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        resolve();
      }, 500);
    });

    this.transactionLoggerService.logPaymentRequest(
      orderId,
      userId,
      amount,
      'POST',
    );
  }
}
