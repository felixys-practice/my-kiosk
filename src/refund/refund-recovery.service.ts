import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PaymentCancelFailureCode,
  PaymentCancelStatus,
  RefundRecoveryMode,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { PgService } from 'src/pg/pg.service';
import { PaymentCancelForResult, RefundRepository } from './refund.repository';
import { RefundLockingRepository } from './refund-locking.repository';
import { RefundDispatchService } from './refund-dispatch.service';
import { RefundResultService } from './refund-result.service';
import { inquiryBackoffSeconds } from './refund-recovery.policy';
import { RefundWorkRepository } from './refund-work.repository';
import { RefundOperationsService } from './refund-operations.service';
import { TransactionLoggerService } from 'src/logger/transaction-logger.service';
import { refundRecoveryQueueName } from './refund-recovery.scheduler';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PgCancelQueryResult, PgCancelSendResult } from 'src/pg/pg.types';

/** 조회 한 번의 결과(조회 결과와 이번에 다시 보낸 전송 결과) */
export type InquiryOutcome = {
  inquiryResult: PgCancelQueryResult['result'];
  resendResult: PgCancelSendResult['result'] | null;
};

/** PG 취소 결과가 확정되지 않아 후속 조회가 필요한 PaymentCancel 상태 */
const statusesNeedingInquiry: readonly PaymentCancelStatus[] = [
  PaymentCancelStatus.REQUESTED,
  PaymentCancelStatus.QUERY_FAILED,
];

/**
 * PG 취소 결과 자동 조회·재전송·장애 복구 서비스 (API 계약 §8, tasks T097~T099)
 * - 일정의 원천은 DB(nextInquiryAt)이며, 조회는 담당을 정한 뒤 트랜잭션 밖에서 한다
 */
@Injectable()
export class RefundRecoveryService {
  constructor(
    private readonly refundRepository: RefundRepository,
    private readonly lockingRepository: RefundLockingRepository,
    private readonly dispatchService: RefundDispatchService,
    private readonly resultService: RefundResultService,
    private readonly configService: ConfigService,
    private readonly txLogger: TransactionLoggerService,
    private readonly workRepository: RefundWorkRepository,
    private readonly operationsService: RefundOperationsService,
    @InjectQueue(refundRecoveryQueueName) private readonly recoveryQueue: Queue,
    private readonly pgService: PgService,
  ) {}

  /**
   * DB에서 조회 예정 시각이 지난 PG 취소 요청을 찾아 조회하고, 오래 확인되지 않은 별도 지급을 알린다(정기 탐색)
   * @param now 탐색 시각
   */
  async sweep(now: Date): Promise<void> {
    const due = await this.refundRepository.findDueInquiries(
      now,
      this.config('recoveryBatchSize'),
    );
    // 예정 시각 순으로 한 건씩 조회한다(각 건은 담당 토큰으로 중복 실행을 막는다).
    // 건마다 경과 시간을 반영한 시각을 써서 뒤쪽 건이 이미 지난 담당 기한으로 시작하지 않게 한다
    const startedAt = Date.now();
    for (const paymentCancelId of due) {
      const itemNow = new Date(now.getTime() + (Date.now() - startedAt));
      await this.inquireAttempt(paymentCancelId, itemNow);
    }
    // 별도 환불금 지급 예약 후 설정된 확인 대기 시간이 지나도록 지급 결과가 등록되지 않으면,
    // 예약 건마다 운영자 미확인 알림을 한 번 남긴다. 예약은 해제하지 않는다.(data-model §9)
    await this.operationsService.alertUnconfirmedManualPayouts(
      new Date(now.getTime() + (Date.now() - startedAt)),
    );
  }

  /**
   * 결과 확인 실패(QUERY_FAILED) 건의 장애 복구 확인을 한 번 실행한다(PROBE 1건 / BATCH 처리 단위)
   * @param now 실행 시각
   */
  async recoverQueryFailed(now: Date): Promise<void> {
    // 복구 작업 담당을 잡는다. 다른 작업자가 처리 기한 안에서 맡고 있으면 이번 실행은 건너뛴다
    const claimToken = randomUUID();
    await this.workRepository.getRecoveryControl();
    const claimed = await this.workRepository.claimRecoveryControl(
      claimToken,
      now,
      new Date(now.getTime() + this.config('workLeaseSeconds') * 1000),
    );
    if (!claimed) return;
    try {
      await this.runRecovery(claimToken, now);
    } finally {
      await this.workRepository.releaseRecoveryControl(claimToken);
    }
  }

  /**
   * 복구 제어 모드에 따라 PROBE 1건 또는 BATCH 처리 단위를 조회한다
   * @param claimToken 복구 작업 담당 토큰
   * @param now 실행 시각
   */
  private async runRecovery(claimToken: string, now: Date): Promise<void> {
    const control = await this.workRepository.getRecoveryControl();
    if (control.mode === RefundRecoveryMode.BATCH) {
      await this.runRecoveryBatch(
        claimToken,
        control.batchCutoffAt ?? now,
        now,
      );
      return;
    }
    // PROBE: 다음 확인 시각이 되면 가장 오래된 1건만 조회한다
    if (control.nextProbeAt && control.nextProbeAt > now) return;
    const [oldest] = await this.workRepository.findQueryFailed(now, 1);
    if (!oldest) return;
    const result = await this.inquireAttempt(oldest, now);
    if (result === null) return;
    // 조회 장애가 이어지면 다음 확인 시각까지 기다리고, 정상 응답이면 나머지를 처리 단위씩 확인한다
    await this.workRepository.updateRecoveryControl(
      claimToken,
      result === 'QUERY_ERROR'
        ? { nextProbeAt: this.nextProbeAt(now) }
        : {
            mode: RefundRecoveryMode.BATCH,
            batchCutoffAt: now,
            nextProbeAt: null,
          },
    );
  }

  /**
   * 복구 현황을 읽는다 (API 계약 §8 GET /refund/recovery/status)
   * @param now 현재 시각(실행 중 판단 기준)
   * @returns 모드·실행 여부·건수·가장 오래된 결과 확인 실패 시각·다음 확인 시각
   */
  async recoveryStatus(now: Date) {
    const control = await this.workRepository.getRecoveryControl();
    const counts = await this.workRepository.getRecoveryCounts();
    return {
      mode: control.mode,
      running: control.claimUntil !== null && control.claimUntil > now,
      ...counts,
      nextProbeAt: control.nextProbeAt,
    };
  }

  /**
   * 운영자 전체 재확인: 자동 확인 예정 시각을 기다리지 않고 결과 확인 실패 건을 처리 단위씩 조회하도록 예약한다 (API 계약 §8)
   * @param now 요청 시각(BATCH 대상 기준 시각)
   * @returns SCHEDULED(예약함) / ALREADY_RUNNING(복구 작업 진행 중) / NO_WORK(대상 없음)
   */
  async resumeRecovery(
    now: Date,
  ): Promise<'SCHEDULED' | 'ALREADY_RUNNING' | 'NO_WORK'> {
    // 기준 시각 이전의 결과 확인 실패 건이 없으면 할 일이 없다
    const [any] = await this.workRepository.findQueryFailed(now, 1);
    if (!any) return 'NO_WORK';
    // 복구 작업 담당을 잡아야 상태를 바꾼다. 다른 작업자가 처리 기한 안에서 실행 중이면 중복 실행하지 않는다
    const claimToken = randomUUID();
    await this.workRepository.getRecoveryControl();
    const claimed = await this.workRepository.claimRecoveryControl(
      claimToken,
      now,
      new Date(now.getTime() + this.config('workLeaseSeconds') * 1000),
    );
    if (!claimed) return 'ALREADY_RUNNING';
    try {
      // 다음 PROBE 시각을 기다리지 않고 지금 이전의 결과 확인 실패 건을 처리 단위씩 확인한다
      await this.workRepository.updateRecoveryControl(claimToken, {
        mode: RefundRecoveryMode.BATCH,
        batchCutoffAt: now,
        nextProbeAt: null,
      });
    } finally {
      await this.workRepository.releaseRecoveryControl(claimToken);
    }
    // 정기 탐색을 기다리지 않도록 같은 작업을 바로 한 번 넣는다
    await this.recoveryQueue.add('sweep', {});
    return 'SCHEDULED';
  }

  /**
   * BATCH: 기준 시각 이전의 결과 확인 실패 건을 처리 단위만큼 조회한다
   * - 조회 장애가 다시 나면 PROBE로 돌아가고, 남은 건이 없으면 PROBE 대기로 돌아간다
   * @param claimToken 복구 작업 담당 토큰
   * @param cutoff BATCH 대상 기준 시각
   * @param now 실행 시각
   */
  private async runRecoveryBatch(
    claimToken: string,
    cutoff: Date,
    now: Date,
  ): Promise<void> {
    const batch = await this.workRepository.findQueryFailed(
      cutoff,
      this.config('recoveryBatchSize'),
    );
    if (batch.length === 0) {
      await this.workRepository.updateRecoveryControl(claimToken, {
        mode: RefundRecoveryMode.PROBE,
        batchCutoffAt: null,
        nextProbeAt: null,
      });
      return;
    }
    // 건마다 경과 시간을 반영한 시각을 쓰고 복구 담당 기한을 늘린다(뒤쪽 건이 지난 기한으로 담당을 잡지 않게)
    const startedAt = Date.now();
    for (const paymentCancelId of batch) {
      const itemNow = new Date(now.getTime() + (Date.now() - startedAt));
      const stillMine = await this.workRepository.extendRecoveryControl(
        claimToken,
        new Date(itemNow.getTime() + this.config('workLeaseSeconds') * 1000),
      );
      if (!stillMine) return;
      const result = await this.inquireAttempt(paymentCancelId, itemNow);
      if (result === 'QUERY_ERROR') {
        await this.workRepository.updateRecoveryControl(claimToken, {
          mode: RefundRecoveryMode.PROBE,
          batchCutoffAt: null,
          nextProbeAt: this.nextProbeAt(itemNow),
        });
        return;
      }
    }
  }

  /**
   * 다음 PROBE 확인 시각
   * @param now 기준 시각
   * @returns now + REFUND_RECOVERY_PROBE_SECONDS
   */
  private nextProbeAt(now: Date): Date {
    return new Date(now.getTime() + this.config('recoveryProbeSeconds') * 1000);
  }

  /**
   * PG 취소 요청 한 건을 조회하고 결과에 따라 반영·재전송·재조회 예약을 한다
   * @param paymentCancelId 조회할 PG 취소 요청
   * @param now 조회 시각(일정 계산 기준)
   */
  async inquireAttempt(
    paymentCancelId: string,
    now: Date,
  ): Promise<PgCancelQueryResult['result'] | null> {
    const inquired = await this.runInquiry(paymentCancelId, now, false);
    return inquired && inquired !== 'RECENT' ? inquired.inquiryResult : null;
  }

  /**
   * 점주·운영자 개별 확인으로 PG 취소 요청 한 건을 조회한다 (API 계약 §8 pg-check)
   * - 미접수가 확인되면 자동 재전송 한도와 관계없이 기존 ID·금액으로 즉시 다시 보낸다
   * @param paymentCancelId 조회할 PG 취소 요청
   * @param now 조회 시각
   * @param actorId 개별 확인 실행자(재전송하면 거래 로그에 남긴다)
   * @returns 이번 조회·재전송 결과, 조회 담당을 맡지 못했으면 null
   */
  async inquireForCheck(
    paymentCancelId: string,
    now: Date,
    actorId: string,
  ): Promise<InquiryOutcome | 'RECENT' | null> {
    const inquired = await this.runInquiry(paymentCancelId, now, true);
    // 개별 확인에 따른 재전송은 실행자·시각·사유를 거래 로그에 남긴다(API 계약 §8)
    if (inquired && inquired !== 'RECENT' && inquired.resendResult !== null) {
      const refundAndOrderIds =
        await this.refundRepository.findRefundAndOrderIdsByPaymentCancelId(
          paymentCancelId,
        );
      this.txLogger.logTransaction({
        transactionId: `REFUND-${refundAndOrderIds.refundId}-${paymentCancelId}-MANUAL-RESEND`,
        type: 'REFUND',
        userId: actorId,
        orderId: refundAndOrderIds.orderId,
        status: 'MANUAL_RESEND',
        metadata: {
          refundId: refundAndOrderIds.refundId,
          paymentCancelId,
          requestedAt: now.toISOString(),
          reason: '개별 확인에서 PG 미접수 확인 후 같은 요청 재전송',
          resendResult: inquired.resendResult,
        },
      });
    }
    return inquired;
  }

  /**
   * 조회 담당을 정하고 PG를 조회한 뒤 결과를 반영한다(자동·개별 확인 공통)
   * @param paymentCancelId 조회할 PG 취소 요청
   * @param now 조회 시각
   * @param manual 개별 확인이면 true
   * @returns 조회·재전송 결과, 마지막 PG 조회 이후 대기 시간이 지나지 않았으면 RECENT, 담당을 맡지 못했으면 null
   */
  private async runInquiry(
    paymentCancelId: string,
    now: Date,
    manual: boolean,
  ): Promise<InquiryOutcome | 'RECENT' | null> {
    // 1. Refund → PaymentCancel을 잠그고 조회 담당을 정한 뒤 커밋한다
    const claimToken = randomUUID();
    const inquiryClaimResult = await this.preparePgCancelResultCheck(
      paymentCancelId,
      claimToken,
      now,
      manual,
    );
    if (inquiryClaimResult === null || inquiryClaimResult === 'RECENT')
      return inquiryClaimResult;

    // 2. PG 조회는 트랜잭션 밖에서 한다
    const result = await this.pgService.inquirePaymentCancelResult({
      paymentCancelId,
    });
    const resendResult = await this.applyInquiryResult(
      inquiryClaimResult,
      claimToken,
      now,
      result,
      manual,
    );
    return { inquiryResult: result.result, resendResult };
  }

  /**
   * 조회 결과에 따라 반영·재전송·재조회 예약을 한다
   * @param storedPaymentCancel 조회를 맡은 PG 취소 요청
   * @param claimToken 조회 담당 토큰
   * @param now 조회 시각
   * @param result PG 조회 결과
   * @param manual 개별 확인이면 true
   * @returns 다시 보냈으면 그 전송 결과 종류, 아니면 null
   */
  private async applyInquiryResult(
    storedPaymentCancel: PaymentCancelForResult,
    claimToken: string,
    now: Date,
    result: PgCancelQueryResult,
    manual: boolean,
  ): Promise<PgCancelSendResult['result'] | null> {
    const paymentCancelId = storedPaymentCancel.id;

    // PG가 결과를 확정했으면 공통 결과 처리로 반영한다(성공: 실제액·원장, 거절: 시도 실패·조치 필요)
    if (result.result === 'SUCCEEDED') {
      await this.resultService.applyPgResult({
        source: 'RECOVERY',
        paymentCancelId,
        claimToken,
        pgCancelResult: {
          kind: 'SUCCEEDED',
          pgTransactionId: result.pgTransactionId,
          actualAmount: result.cancelledAmount,
        },
      });
      return null;
    }
    if (result.result === 'FAILED') {
      await this.resultService.applyPgResult({
        source: 'RECOVERY',
        paymentCancelId,
        claimToken,
        pgCancelResult: { kind: 'FAILED', reason: result.reason },
      });
      return null;
    }

    // 3. PG가 미접수를 확실히 확인했으면 자동 한도 안에서 같은 ID·금액으로 다시 보내고,
    //    한도를 모두 썼으면 그 시도를 실패(RETRY_EXHAUSTED)로 끝내 운영자 재처리로 넘긴다
    if (result.result === 'NOT_FOUND') {
      // 개별 확인은 자동 한도와 관계없이 즉시 다시 보낸다(개별 확인 재전송 횟수만 센다)
      if (manual) {
        return this.dispatchService.resendClaimed(
          paymentCancelId,
          storedPaymentCancel.amount,
          claimToken,
          now,
          'manualResendCount',
        );
      }
      if (storedPaymentCancel.resendCount < this.config('resendLimit')) {
        return this.dispatchService.resendClaimed(
          paymentCancelId,
          storedPaymentCancel.amount,
          claimToken,
          now,
          'resendCount',
        );
      }
      await this.resultService.applyPgResult({
        source: 'RECOVERY',
        paymentCancelId,
        claimToken,
        pgCancelResult: {
          kind: 'FAILED',
          reason: '자동 재전송 한도를 소진한 뒤 PG 미접수 확인',
          failureCode: PaymentCancelFailureCode.RETRY_EXHAUSTED,
        },
      });
      return null;
    }

    // 4. PG가 처리 중이면 결과를 단정하지 않고 정상 간격 뒤 다시 조회한다(연속 조회 오류는 0으로)
    if (result.result === 'IN_PROGRESS') {
      await this.refundRepository.scheduleNextInquiry(
        paymentCancelId,
        claimToken,
        {
          nextInquiryAt: new Date(
            now.getTime() + this.config('queryIntervalSeconds') * 1000,
          ),
          inquiryFailureCount: 0,
          lastInquiryError: null,
        },
      );
      return null;
    }

    // 5. 조회 오류이면 결과를 단정하지 않고 지수 백오프 간격 뒤 다시 조회한다
    if (result.result === 'QUERY_ERROR') {
      const failures = storedPaymentCancel.inquiryFailureCount + 1;
      // 이미 결과 확인 실패인 건은 진입 시각·알림을 반복하지 않고 오류만 기록한다(다음 확인은 장애 복구 확인)
      if (storedPaymentCancel.status === PaymentCancelStatus.QUERY_FAILED) {
        await this.refundRepository.recordRepeatedQueryError(
          paymentCancelId,
          claimToken,
          { inquiryFailureCount: failures, lastInquiryError: result.reason },
        );
        return null;
      }
      // 연속 오류가 한도에 도달하면 결과 확인 실패로 바꾸고 이후는 장애 복구 확인이 맡는다
      if (failures >= this.config('queryFailureThreshold')) {
        await this.resultService.recordQueryFailed(
          paymentCancelId,
          claimToken,
          {
            inquiryFailureCount: failures,
            reason: result.reason,
            now,
          },
        );
        return null;
      }
      await this.refundRepository.scheduleNextInquiry(
        paymentCancelId,
        claimToken,
        {
          nextInquiryAt: new Date(
            now.getTime() +
              inquiryBackoffSeconds(
                failures,
                this.config('queryBackoffSeconds'),
                this.config('queryBackoffMaxSeconds'),
              ) *
                1000,
          ),
          inquiryFailureCount: failures,
          lastInquiryError: result.reason,
        },
      );
    }
    return null;
  }

  /**
   * PG 취소 결과 조회 조건을 확인하고, 조건을 충족하면 조회 담당을 기록한다.
   * @param paymentCancelId PG 취소 요청
   * @param claimToken 새 담당 토큰
   * @param now 조회 시각
   * @param manual 개별 확인이면 true. 마지막 PG 조회 이후 대기 시간이 지나지 않았으면 조회하지 않는다.
   * @returns 맡은 시도, 마지막 PG 조회 이후 대기 시간이 지나지 않았으면 RECENT, 맡지 못하면 null
   */
  private preparePgCancelResultCheck(
    paymentCancelId: string,
    claimToken: string,
    now: Date,
    manual: boolean,
  ): Promise<PaymentCancelForResult | 'RECENT' | null> {
    return this.refundRepository.runInTransaction(async (tx) => {
      const found = await this.refundRepository.findPaymentCancelForResult(
        paymentCancelId,
        tx,
      );
      if (!found) return null;
      // 환불 처리 중 업데이트가 필요한 행들을 잠근다.
      await this.lockingRepository.lockForPayout(tx, {
        refundId: found.refund.id,
        paymentCancelIds: [found.id],
        manualRefundPayoutIds: [],
      });
      const storedPaymentCancel =
        (await this.refundRepository.findPaymentCancelForResult(
          paymentCancelId,
          tx,
        ))!;
      if (!statusesNeedingInquiry.includes(storedPaymentCancel.status)) {
        return null;
      }
      if (
        storedPaymentCancel.claimUntil &&
        storedPaymentCancel.claimUntil > now
      )
        return null;
      // 개별 확인은 잠금 안에서 최근 조회 간격을 다시 확인한다(먼저 읽은 기록이 오래됐을 수 있다)
      if (
        manual &&
        storedPaymentCancel.lastInquiryAt &&
        now.getTime() - storedPaymentCancel.lastInquiryAt.getTime() <
          this.config('queryIntervalSeconds') * 1000
      ) {
        return 'RECENT';
      }
      await this.refundRepository.markPgCancelStatusCheckAttempt(
        tx,
        storedPaymentCancel.id,
        {
          claimToken,
          claimUntil: new Date(
            now.getTime() + this.config('workLeaseSeconds') * 1000,
          ),
          now,
        },
      );
      return storedPaymentCancel;
    });
  }

  /**
   * 환불 운영 설정 값을 읽는다
   * @param key 설정 이름(refund.<key>)
   * @returns 설정 값
   */
  private config(
    key:
      | 'resendLimit'
      | 'workLeaseSeconds'
      | 'queryIntervalSeconds'
      | 'queryBackoffSeconds'
      | 'queryBackoffMaxSeconds'
      | 'queryFailureThreshold'
      | 'recoveryBatchSize'
      | 'recoveryProbeSeconds',
  ): number {
    return this.configService.get<number>(`refund.${key}`)!;
  }
}
