/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import request from 'supertest';
import { randomUUID } from 'crypto';
import {
  ManualRefundPayoutStatus,
  PaymentCancelFailureCode,
  PaymentCancelStatus,
  RefundNotificationAudience,
  RefundPayoutMethod,
  RefundPayoutStatus,
  RefundRecoveryMode,
} from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { signedCallback } from './helpers/pg-callback';
import { PgService } from '../src/pg/pg.service';
import {
  createRefundTestContext,
  RefundTestContext,
} from './helpers/refund-test-context';
import { RefundPgStub } from './helpers/refund-pg.stub';
import { RefundRecoveryService } from '../src/refund/refund-recovery.service';

/**
 * 환불 검수 E2E: PG 취소 결과 반영·개별 확인·별도 지급·복구 제어
 * - 테스트 이름 끝의 (R-xx)·(S-xx)는 check-logics/환불/01-요구사항.md의 항목 번호다
 */
describe('환불 검수: 지급 처리 (E2E)', () => {
  const pgStub = new RefundPgStub();
  let ctx: RefundTestContext;

  beforeAll(async () => {
    ctx = await createRefundTestContext({
      label: 'review-payout',
      configure: (builder) =>
        builder.overrideProvider(PgService).useValue(pgStub),
    });
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(() => {
    pgStub.reset();
  });

  /** 하루 전 시각부터 10분씩 늘어나는 자동 조회 시각(개별 확인의 최근 조회 간격에 걸리지 않게 과거로 둔다) */
  let pastClock = Date.now() - 2 * 86_400_000;
  function nextPastTime(): Date {
    pastClock += 600_000;
    return new Date(pastClock);
  }

  /**
   * 환불 운영 설정 값을 읽는다
   * @param key 설정 키
   * @returns 설정 값
   */
  function refundConfig(key: string): number {
    return ctx.app.get(ConfigService).get<number>(`refund.${key}`)!;
  }

  /**
   * 고객 환불을 확정하고 최초 PG 전송 결과를 정한다
   * @param firstSend 최초 PG 전송 결과
   * @returns 환불·PG 취소 요청 ID와 금액
   */
  async function customerRefundWith(
    firstSend: Parameters<RefundPgStub['respondToSend']>[0],
  ) {
    const issued = await ctx.issuePeriodTicket();
    pgStub.respondToSend(firstSend);
    const res = await request(ctx.server)
      .post('/refund')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .send({ ticketId: issued.ticketId, consentToTerminateTicket: true })
      .expect(202);
    pgStub.reset();
    return {
      refundId: res.body.data.refundId as string,
      paymentCancelId: res.body.data.paymentCancelId as string,
      amount: issued.amount,
    };
  }

  /** 최초 PG 취소 요청이 전송 전에 실패(SEND_FAILED)한 고객 환불 */
  function sendFailedRefund() {
    return customerRefundWith({
      result: 'NOT_SENT',
      reason: 'PG 연결 설정 누락',
    });
  }

  /** 최초 PG 취소 요청이 PG에서 거절(PG_REJECTED)된 고객 환불 */
  function rejectedRefund() {
    return customerRefundWith({ result: 'REJECTED', reason: '카드사 거절' });
  }

  /** 최초 PG 취소 요청의 응답이 없어 결과가 미확정(REQUESTED)인 고객 환불 */
  function awaitingRefund() {
    return customerRefundWith({ result: 'UNKNOWN', reason: '응답 시간 초과' });
  }

  /**
   * 자동 조회에서 미접수가 확인될 때마다 자동 재전송해 한도를 모두 쓴 요청을 만든다
   * @param paymentCancelId PG 취소 요청
   * @param rounds 자동 재전송 횟수
   */
  async function autoResend(paymentCancelId: string, rounds: number) {
    const recovery = ctx.app.get(RefundRecoveryService);
    for (let round = 0; round < rounds; round++) {
      pgStub
        .respondToInquiry({ result: 'NOT_FOUND', authoritative: true })
        .respondToSend({ result: 'UNKNOWN', reason: '응답 시간 초과' });
      await recovery.inquireAttempt(paymentCancelId, nextPastTime());
    }
  }

  /** 자동 재전송 한도를 소진한 뒤 미접수가 확인돼 RETRY_EXHAUSTED로 실패한 고객 환불 */
  async function retryExhaustedRefund() {
    const awaiting = await awaitingRefund();
    const limit = refundConfig('resendLimit');
    await autoResend(awaiting.paymentCancelId, limit);
    pgStub.respondToInquiry({ result: 'NOT_FOUND', authoritative: true });
    await ctx.app
      .get(RefundRecoveryService)
      .inquireAttempt(awaiting.paymentCancelId, nextPastTime());
    const attempt = await ctx.prisma.paymentCancel.findUniqueOrThrow({
      where: { id: awaiting.paymentCancelId },
    });
    expect([attempt.status, attempt.failureCode]).toEqual([
      PaymentCancelStatus.FAILED,
      PaymentCancelFailureCode.RETRY_EXHAUSTED,
    ]);
    pgStub.reset();
    return awaiting;
  }

  /** 조회 오류가 한도까지 이어져 결과 확인 실패(QUERY_FAILED)가 된 고객 환불 */
  async function queryFailedRefund() {
    const awaiting = await awaitingRefund();
    const threshold = refundConfig('queryFailureThreshold');
    const recovery = ctx.app.get(RefundRecoveryService);
    for (let round = 0; round < threshold; round++) {
      pgStub.respondToInquiry({ result: 'QUERY_ERROR', reason: 'PG 장애' });
      await recovery.inquireAttempt(awaiting.paymentCancelId, nextPastTime());
    }
    const attempt = await ctx.prisma.paymentCancel.findUniqueOrThrow({
      where: { id: awaiting.paymentCancelId },
    });
    expect(attempt.status).toBe(PaymentCancelStatus.QUERY_FAILED);
    pgStub.reset();
    return awaiting;
  }

  /**
   * 점주·운영자가 환불의 PG 결과를 개별 확인한다
   * @param refundId 환불
   * @param token 요청자 토큰(기본 점주)
   * @returns supertest 요청
   */
  function pgCheck(refundId: string, token = ctx.owner.token) {
    return request(ctx.server)
      .post(`/refund/${refundId}/pg-check`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
  }

  /**
   * 운영자가 멱등 키와 함께 운영 변경 요청을 보낸다
   * @param path 경로(/refund 뒤)
   * @param body 본문
   * @returns supertest 요청
   */
  function operate(path: string, body: object) {
    return request(ctx.server)
      .post(`/refund/${path}`)
      .set('Authorization', `Bearer ${ctx.manager.token}`)
      .set('Idempotency-Key', `review-${randomUUID()}`)
      .send(body);
  }

  /**
   * 환불·PG 취소 요청·원장·알림·별도 지급을 함께 읽는다
   * @param refundId 환불
   * @returns 환불 상세
   */
  function loadRefund(refundId: string) {
    return ctx.prisma.refund.findUniqueOrThrow({
      where: { id: refundId },
      include: {
        paymentCancels: { orderBy: { attemptNumber: 'asc' } },
        ledgers: true,
        notifications: true,
        manualPayouts: true,
      },
    });
  }

  /** PG 성공 조회 결과 */
  function succeeded(amount: number) {
    return {
      result: 'SUCCEEDED' as const,
      pgTransactionId: `pg-cancel-${randomUUID()}`,
      cancelledAmount: amount,
    };
  }

  it('자동 재전송 한도를 모두 쓴 미확정 요청의 조회가 조회 장애이면 실패로 끝내지 않고 다음 조회를 예약해 조회를 계속한다 (R-32)', async () => {
    const awaiting = await awaitingRefund();
    const limit = refundConfig('resendLimit');
    await autoResend(awaiting.paymentCancelId, limit);
    pgStub.reset();
    const recovery = ctx.app.get(RefundRecoveryService);

    pgStub.respondToInquiry({ result: 'QUERY_ERROR', reason: 'PG 조회 장애' });
    await recovery.inquireAttempt(awaiting.paymentCancelId, nextPastTime());
    const afterError = await ctx.prisma.paymentCancel.findUniqueOrThrow({
      where: { id: awaiting.paymentCancelId },
    });
    pgStub.respondToInquiry({ result: 'IN_PROGRESS' });
    await recovery.inquireAttempt(awaiting.paymentCancelId, nextPastTime());

    const refund = await loadRefund(awaiting.refundId);
    expect({
      afterError: [
        afterError.status,
        afterError.failureCode,
        afterError.resendCount,
        afterError.inquiryFailureCount,
        afterError.nextInquiryAt !== null,
      ],
      inquiries: pgStub.inquiryCalls.map((call) => call.paymentCancelId),
      sends: pgStub.sendCalls.length,
      finalStatus: refund.paymentCancels.map((attempt) => attempt.status),
      payoutStatus: refund.payoutStatus,
    }).toEqual({
      afterError: [PaymentCancelStatus.REQUESTED, null, limit, 1, true],
      inquiries: [awaiting.paymentCancelId, awaiting.paymentCancelId],
      sends: 0,
      finalStatus: [PaymentCancelStatus.REQUESTED],
      payoutStatus: RefundPayoutStatus.PENDING,
    });
  });

  it('PG_REJECTED로 실패한 요청을 개별 확인·콜백으로 다시 확인해 성공이나 처리 중이 오면 요청은 FAILED로 두고 PG_RESULT_CONFLICT·검토 필요·운영자 알림을 기록하며, 이후 개별 확인 재전송과 별도 지급 예약을 막는다 (R-42, R-38, S-11)', async () => {
    const bySuccessCheck = await rejectedRefund();
    const byProgressCheck = await rejectedRefund();
    const bySuccessCallback = await rejectedRefund();

    pgStub.respondToInquiry(succeeded(bySuccessCheck.amount));
    await pgCheck(bySuccessCheck.refundId).expect(200);
    pgStub.respondToInquiry({ result: 'IN_PROGRESS' });
    await pgCheck(byProgressCheck.refundId).expect(200);
    await signedCallback(ctx.server, '/refund/callback', {
      success: true,
      paymentCancelId: bySuccessCallback.paymentCancelId,
      pgTransactionId: `pg-cancel-${randomUUID()}`,
      amount: bySuccessCallback.amount,
    });
    const targets = [bySuccessCheck, byProgressCheck, bySuccessCallback];

    // 모순 기록 뒤 추가 전송·추가 지급 시도
    pgStub.reset();
    pgStub.respondByDefault({
      inquiry: { result: 'NOT_FOUND', authoritative: true },
      send: { result: 'ACCEPTED' },
    });
    const blocked: unknown[] = [];
    for (const target of targets) {
      const check = await pgCheck(target.refundId, ctx.manager.token);
      const reserve = await operate(`${target.refundId}/manual-payouts`, {
        amount: target.amount,
        reason: '계좌 이체로 지급',
      });
      blocked.push([
        check.status,
        check.body.data?.checkStatus,
        reserve.status,
        reserve.body.error?.code,
      ]);
    }

    const refunds = await Promise.all(
      targets.map((target) => loadRefund(target.refundId)),
    );
    expect({
      refunds: refunds.map((refund) => ({
        attempts: refund.paymentCancels.map((attempt) => [
          attempt.status,
          attempt.failureCode,
          attempt.actualAmount,
        ]),
        payoutIssueCode: refund.payoutIssueCode,
        reviewRequired: refund.reviewRequired,
        payoutStatus: refund.payoutStatus,
        paidAmount: refund.paidAmount,
        ledgers: refund.ledgers.length,
        manualPayouts: refund.manualPayouts.length,
        operatorConflictAlert: refund.notifications.some(
          (n) =>
            n.kind === 'PG_RESULT_CONFLICT' &&
            n.audience === RefundNotificationAudience.OPERATOR,
        ),
      })),
      blocked,
      sends: pgStub.sendCalls.length,
      inquiries: pgStub.inquiryCalls.length,
    }).toEqual({
      refunds: targets.map(() => ({
        attempts: [
          [
            PaymentCancelStatus.FAILED,
            PaymentCancelFailureCode.PG_REJECTED,
            null,
          ],
        ],
        payoutIssueCode: 'PG_RESULT_CONFLICT',
        reviewRequired: true,
        payoutStatus: RefundPayoutStatus.ACTION_REQUIRED,
        paidAmount: 0,
        ledgers: 0,
        manualPayouts: 0,
        operatorConflictAlert: true,
      })),
      blocked: targets.map(() => [
        200,
        'NO_PENDING_ATTEMPT',
        409,
        'REFUND_PAYOUT_UNRESOLVED',
      ]),
      sends: 0,
      inquiries: 0,
    });
  });

  it('지급 완료된 환불에 확정 결과와 모순되는 실패 콜백이 오면 지급 상태를 PAID에서 ACTION_REQUIRED로 바꾸고 검토 필요·PG_RESULT_CONFLICT를 기록하며 지급액·원장·요청 상태는 그대로 두고 추가 전송을 막는다 (S-18, R-38)', async () => {
    const awaiting = await awaitingRefund();
    const pgTransactionId = `pg-cancel-${randomUUID()}`;
    await signedCallback(ctx.server, '/refund/callback', {
      success: true,
      paymentCancelId: awaiting.paymentCancelId,
      pgTransactionId,
      amount: awaiting.amount,
    }).expect(200);
    const paid = await loadRefund(awaiting.refundId);
    expect(paid.payoutStatus).toBe(RefundPayoutStatus.PAID);

    await signedCallback(ctx.server, '/refund/callback', {
      success: false,
      paymentCancelId: awaiting.paymentCancelId,
      pgTransactionId,
      amount: awaiting.amount,
      reason: '취소 실패',
    }).expect(200);
    pgStub.respondByDefault({
      inquiry: { result: 'NOT_FOUND', authoritative: true },
      send: { result: 'ACCEPTED' },
    });
    const check = await pgCheck(awaiting.refundId, ctx.manager.token);

    const refund = await loadRefund(awaiting.refundId);
    expect({
      payoutStatus: refund.payoutStatus,
      reviewRequired: refund.reviewRequired,
      payoutIssueCode: refund.payoutIssueCode,
      paidAt: refund.paidAt,
      paidAmount: refund.paidAmount,
      ledgers: refund.ledgers.map((ledger) => ledger.amount),
      attempts: refund.paymentCancels.map((attempt) => [
        attempt.status,
        attempt.actualAmount,
      ]),
      check: check.body.data?.checkStatus,
      sends: pgStub.sendCalls.length,
    }).toEqual({
      payoutStatus: RefundPayoutStatus.ACTION_REQUIRED,
      reviewRequired: true,
      payoutIssueCode: 'PG_RESULT_CONFLICT',
      paidAt: null,
      paidAmount: awaiting.amount,
      ledgers: [-awaiting.amount],
      attempts: [[PaymentCancelStatus.SUCCEEDED, awaiting.amount]],
      check: 'NO_PENDING_ATTEMPT',
      sends: 0,
    });
  });

  it('결과 확인 실패(QUERY_FAILED) 요청에 취소 성공 콜백이나 개별 확인 성공이 오면 SUCCEEDED로 바꾸고 실제액·원장·지급 완료를 기록한다 (S-03)', async () => {
    const byCallback = await queryFailedRefund();
    const byCheck = await queryFailedRefund();

    await signedCallback(ctx.server, '/refund/callback', {
      success: true,
      paymentCancelId: byCallback.paymentCancelId,
      pgTransactionId: `pg-cancel-${randomUUID()}`,
      amount: byCallback.amount,
    }).expect(200);
    pgStub.respondToInquiry(succeeded(byCheck.amount));
    await pgCheck(byCheck.refundId).expect(200);

    const refunds = await Promise.all(
      [byCallback, byCheck].map((target) => loadRefund(target.refundId)),
    );
    expect(
      refunds.map((refund) => ({
        attempts: refund.paymentCancels.map((attempt) => [
          attempt.status,
          attempt.actualAmount,
          attempt.pgTransactionId !== null,
        ]),
        payoutStatus: refund.payoutStatus,
        paidAmount: refund.paidAmount,
        ledgers: refund.ledgers.map((ledger) => [
          ledger.amount,
          ledger.paymentCancelId,
        ]),
      })),
    ).toEqual(
      [byCallback, byCheck].map((target) => ({
        attempts: [[PaymentCancelStatus.SUCCEEDED, target.amount, true]],
        payoutStatus: RefundPayoutStatus.PAID,
        paidAmount: target.amount,
        ledgers: [[-target.amount, target.paymentCancelId]],
      })),
    );
  });

  it('결과 확인 실패(QUERY_FAILED) 요청의 개별 확인·장애 복구 재조회에서 최종 거절이 확인되면 FAILED/PG_REJECTED와 지급 조치 필요를 기록하고 원장을 만들지 않는다 (S-05)', async () => {
    const byCheck = await queryFailedRefund();
    const byRecovery = await queryFailedRefund();

    pgStub.respondToInquiry({ result: 'FAILED', reason: '카드사 거절' });
    await pgCheck(byCheck.refundId).expect(200);
    pgStub.respondToInquiry({ result: 'FAILED', reason: '카드사 거절' });
    await ctx.app
      .get(RefundRecoveryService)
      .inquireAttempt(byRecovery.paymentCancelId, new Date());

    const refunds = await Promise.all(
      [byCheck, byRecovery].map((target) => loadRefund(target.refundId)),
    );
    expect(
      refunds.map((refund) => ({
        attempts: refund.paymentCancels.map((attempt) => [
          attempt.status,
          attempt.failureCode,
        ]),
        payoutStatus: refund.payoutStatus,
        ledgers: refund.ledgers.length,
      })),
    ).toEqual(
      [byCheck, byRecovery].map(() => ({
        attempts: [
          [PaymentCancelStatus.FAILED, PaymentCancelFailureCode.PG_REJECTED],
        ],
        payoutStatus: RefundPayoutStatus.ACTION_REQUIRED,
        ledgers: 0,
      })),
    );
  });

  it('SEND_FAILED·RETRY_EXHAUSTED로 실패한 요청의 개별 확인에서 취소 성공이 확인되면 새 요청 없이 기존 요청을 SUCCEEDED로 바꾸고 실패 필드를 지우며 실제액·원장·지급 완료를 기록한다 (S-08)', async () => {
    const targets = [await sendFailedRefund(), await retryExhaustedRefund()];

    for (const target of targets) {
      pgStub.respondToInquiry(succeeded(target.amount));
      await pgCheck(target.refundId).expect(200);
    }

    const refunds = await Promise.all(
      targets.map((target) => loadRefund(target.refundId)),
    );
    expect({
      refunds: refunds.map((refund) => ({
        attempts: refund.paymentCancels.map((attempt) => [
          attempt.id,
          attempt.status,
          attempt.failureCode,
          attempt.failureReason,
          attempt.failedAt,
          attempt.actualAmount,
        ]),
        payoutStatus: refund.payoutStatus,
        payoutIssueCode: refund.payoutIssueCode,
        ledgers: refund.ledgers.map((ledger) => ledger.paymentCancelId),
      })),
      sends: pgStub.sendCalls.length,
    }).toEqual({
      refunds: targets.map((target) => ({
        attempts: [
          [
            target.paymentCancelId,
            PaymentCancelStatus.SUCCEEDED,
            null,
            null,
            null,
            target.amount,
          ],
        ],
        payoutStatus: RefundPayoutStatus.PAID,
        payoutIssueCode: null,
        ledgers: [target.paymentCancelId],
      })),
      sends: 0,
    });
  });

  it('SEND_FAILED·RETRY_EXHAUSTED로 실패한 요청의 개별 확인에서 PG 처리 중이 확인되면 기존 요청을 REQUESTED로 되돌려 다음 조회를 예약하고 실패 필드·조치 사유를 지우며 환불을 PENDING으로 바꾸고 새 요청·전송은 만들지 않으며 검토 기록은 유지한다 (S-09, R-85)', async () => {
    const targets = [await sendFailedRefund(), await retryExhaustedRefund()];
    // 조치 사유 설명이 남아 있는 상태를 만든다(업무 코드에는 이 값을 채우는 경로가 없어 준비 단계에서 넣는다)
    for (const target of targets) {
      await ctx.prisma.refund.update({
        where: { id: target.refundId },
        data: { payoutIssueReason: '내부 처리 중단으로 담당자 확인 필요' },
      });
    }
    const before = await Promise.all(
      targets.map((target) => loadRefund(target.refundId)),
    );

    for (const target of targets) {
      pgStub.respondToInquiry({ result: 'IN_PROGRESS' });
      await pgCheck(target.refundId).expect(200);
    }

    const refunds = await Promise.all(
      targets.map((target) => loadRefund(target.refundId)),
    );
    const review = (refund: (typeof refunds)[number]) => [
      refund.reviewRequired,
      refund.reviewReason,
      refund.reviewedById,
      refund.reviewedAt,
      refund.reviewEvidenceReference,
    ];
    expect({
      refunds: refunds.map((refund) => ({
        attempts: refund.paymentCancels.map((attempt) => [
          attempt.id,
          attempt.status,
          attempt.failureCode,
          attempt.failureReason,
          attempt.failedAt,
          attempt.nextInquiryAt !== null,
        ]),
        payoutStatus: refund.payoutStatus,
        payoutIssue: [refund.payoutIssueCode, refund.payoutIssueReason],
        review: review(refund),
      })),
      sends: pgStub.sendCalls.length,
    }).toEqual({
      refunds: targets.map((target, index) => ({
        attempts: [
          [
            target.paymentCancelId,
            PaymentCancelStatus.REQUESTED,
            null,
            null,
            null,
            true,
          ],
        ],
        payoutStatus: RefundPayoutStatus.PENDING,
        payoutIssue: [null, null],
        review: review(before[index]),
      })),
      sends: 0,
    });
  });

  it('실패한 요청 뒤 개별 확인으로 새 요청을 만들면 실행자·요청 시각·재시도 사유를 기록하고 이전 요청의 마지막 조회 시각을 이어 받으며 자동·개별 재전송 횟수는 0에서 시작하고, 환불의 조치 사유 코드·설명을 지우고 검토 기록은 유지한다 (R-84, R-40, R-85)', async () => {
    const failed = await sendFailedRefund();
    await ctx.prisma.refund.update({
      where: { id: failed.refundId },
      data: { payoutIssueReason: 'PG 연결 설정 누락으로 담당자 확인 필요' },
    });
    const before = await loadRefund(failed.refundId);
    pgStub
      .respondToInquiry({ result: 'NOT_FOUND', authoritative: true })
      .respondToSend({ result: 'ACCEPTED' });
    const startedAt = Date.now();

    await pgCheck(failed.refundId).expect(200);

    const finishedAt = Date.now();
    const refund = await loadRefund(failed.refundId);
    const [previous, created] = refund.paymentCancels;
    const requestedAt = created?.requestedAt.getTime() ?? 0;
    expect({
      previous: [previous.id, previous.status, previous.failureCode],
      created: {
        attemptNumber: created?.attemptNumber,
        requestedById: created?.requestedById,
        requestedAtInRun:
          requestedAt >= startedAt - 1000 && requestedAt <= finishedAt + 1000,
        retryReason: created?.retryReason,
        lastInquiryAt: created?.lastInquiryAt?.toISOString(),
        resendCount: created?.resendCount,
        manualResendCount: created?.manualResendCount,
      },
      payoutIssue: [refund.payoutIssueCode, refund.payoutIssueReason],
      review: [refund.reviewRequired, refund.reviewReason, refund.reviewedById],
    }).toEqual({
      previous: [
        failed.paymentCancelId,
        PaymentCancelStatus.FAILED,
        PaymentCancelFailureCode.SEND_FAILED,
      ],
      created: {
        attemptNumber: 2,
        requestedById: ctx.owner.id,
        requestedAtInRun: true,
        retryReason: '개별 확인에서 PG 미접수 확인 후 재시도',
        lastInquiryAt: previous.lastInquiryAt?.toISOString(),
        resendCount: 0,
        manualResendCount: 0,
      },
      payoutIssue: [null, null],
      review: [before.reviewRequired, before.reviewReason, before.reviewedById],
    });
    expect(previous.lastInquiryAt).not.toBeNull();
  });

  it('미확정 요청을 개별 확인에서 같은 식별자로 재전송하면 자동 재전송 횟수는 그대로 두고 개별 재전송 횟수·전송 시도 횟수·마지막 전송 시도 시각만 갱신한다 (R-86)', async () => {
    const awaiting = await awaitingRefund();
    await autoResend(awaiting.paymentCancelId, 1);
    const before = await ctx.prisma.paymentCancel.findUniqueOrThrow({
      where: { id: awaiting.paymentCancelId },
    });
    pgStub.reset();
    pgStub
      .respondToInquiry({ result: 'NOT_FOUND', authoritative: true })
      .respondToSend({ result: 'ACCEPTED' });

    const res = await pgCheck(awaiting.refundId).expect(200);

    const after = await ctx.prisma.paymentCancel.findMany({
      where: { refundId: awaiting.refundId },
    });
    expect({
      resendResult: res.body.data.resendResult,
      sent: pgStub.sendCalls.map((call) => call.paymentCancelId),
      attempts: after.map((attempt) => [
        attempt.id,
        attempt.resendCount,
        attempt.manualResendCount,
        attempt.sendAttemptCount,
        attempt.lastSendAttemptAt!.getTime() >
          before.lastSendAttemptAt!.getTime(),
      ]),
    }).toEqual({
      resendResult: 'ACCEPTED',
      sent: [awaiting.paymentCancelId],
      attempts: [
        [
          awaiting.paymentCancelId,
          before.resendCount,
          before.manualResendCount + 1,
          before.sendAttemptCount + 1,
          true,
        ],
      ],
    });
    expect(before.resendCount).toBe(1);
  });

  it('별도 지급 예약을 미지급으로 실패 종료해도 지급 방식은 MANUAL로 남고, 이후 개별 확인은 PG를 호출하거나 새 요청을 만들지 않는다 (R-55, S-25)', async () => {
    const failed = await sendFailedRefund();
    const reserved = await operate(`${failed.refundId}/manual-payouts`, {
      amount: failed.amount,
      reason: '계좌 이체로 지급 예정',
    }).expect(201);
    const payoutId = reserved.body.data.payoutId as string;
    await operate(`${failed.refundId}/manual-payouts/${payoutId}/not-paid`, {
      reason: '은행 이체 미실행 확인',
      evidenceReference: '출금 내역 없음',
    }).expect(200);
    const afterFailed = await loadRefund(failed.refundId);
    pgStub.respondByDefault({
      inquiry: { result: 'NOT_FOUND', authoritative: true },
      send: { result: 'ACCEPTED' },
    });

    const ownerCheck = await pgCheck(failed.refundId);
    const managerCheck = await pgCheck(failed.refundId, ctx.manager.token);

    const refund = await loadRefund(failed.refundId);
    expect({
      afterFailed: [
        afterFailed.payoutMethod,
        afterFailed.manualPayouts.map((payout) => payout.status),
      ],
      checks: [
        ownerCheck.body.data?.checkStatus,
        managerCheck.body.data?.checkStatus,
      ],
      payoutMethod: refund.payoutMethod,
      attempts: refund.paymentCancels.length,
      inquiries: pgStub.inquiryCalls.length,
      sends: pgStub.sendCalls.length,
    }).toEqual({
      afterFailed: [
        RefundPayoutMethod.MANUAL,
        [ManualRefundPayoutStatus.FAILED],
      ],
      checks: ['NO_PENDING_ATTEMPT', 'NO_PENDING_ATTEMPT'],
      payoutMethod: RefundPayoutMethod.MANUAL,
      attempts: 1,
      inquiries: 0,
      sends: 0,
    });
  });

  it('실패(FAILED)·성공(SUCCEEDED)으로 끝난 별도 지급 예약에 지급 확정·미지급 종료를 다시 요청하면 409로 거부되고 예약 상태·지급액·원장이 바뀌지 않는다 (S-23)', async () => {
    const failedRefund = await sendFailedRefund();
    const failedReserve = await operate(
      `${failedRefund.refundId}/manual-payouts`,
      { amount: failedRefund.amount, reason: '계좌 이체' },
    ).expect(201);
    const failedPayoutId = failedReserve.body.data.payoutId as string;
    await operate(
      `${failedRefund.refundId}/manual-payouts/${failedPayoutId}/not-paid`,
      { reason: '이체 미실행', evidenceReference: '출금 내역 없음' },
    ).expect(200);

    const paidRefund = await sendFailedRefund();
    const paidReserve = await operate(`${paidRefund.refundId}/manual-payouts`, {
      amount: paidRefund.amount,
      reason: '계좌 이체',
    }).expect(201);
    const paidPayoutId = paidReserve.body.data.payoutId as string;
    await operate(
      `${paidRefund.refundId}/manual-payouts/${paidPayoutId}/confirm`,
      {
        amount: paidRefund.amount,
        paidAt: new Date(Date.now() - 60_000).toISOString(),
        externalTransactionId: `bank-${randomUUID()}`,
        evidenceReference: '이체 확인증',
      },
    ).expect(200);

    const confirmBody = (amount: number) => ({
      amount,
      paidAt: new Date(Date.now() - 30_000).toISOString(),
      externalTransactionId: `bank-${randomUUID()}`,
      evidenceReference: '다른 이체 확인증',
    });
    const notPaidBody = {
      reason: '다시 미지급 처리',
      evidenceReference: '다른 근거',
    };
    const attempts = [
      await operate(
        `${failedRefund.refundId}/manual-payouts/${failedPayoutId}/confirm`,
        confirmBody(failedRefund.amount),
      ),
      await operate(
        `${failedRefund.refundId}/manual-payouts/${failedPayoutId}/not-paid`,
        notPaidBody,
      ),
      await operate(
        `${paidRefund.refundId}/manual-payouts/${paidPayoutId}/not-paid`,
        notPaidBody,
      ),
      await operate(
        `${paidRefund.refundId}/manual-payouts/${paidPayoutId}/confirm`,
        confirmBody(paidRefund.amount),
      ),
    ];

    const failedAfter = await loadRefund(failedRefund.refundId);
    const paidAfter = await loadRefund(paidRefund.refundId);
    expect({
      attempts: attempts.map((res) => [
        res.status,
        res.body.error?.code as string | undefined,
      ]),
      failed: [
        failedAfter.manualPayouts.map((payout) => payout.status),
        failedAfter.paidAmount,
        failedAfter.ledgers.length,
      ],
      paid: [
        paidAfter.manualPayouts.map((payout) => payout.status),
        paidAfter.paidAmount,
        paidAfter.ledgers.length,
        paidAfter.payoutStatus,
      ],
    }).toEqual({
      attempts: [
        [409, 'MANUAL_PAYOUT_STATE_CONFLICT'],
        [409, 'MANUAL_PAYOUT_STATE_CONFLICT'],
        [409, 'MANUAL_PAYOUT_STATE_CONFLICT'],
        [409, 'MANUAL_PAYOUT_STATE_CONFLICT'],
      ],
      failed: [[ManualRefundPayoutStatus.FAILED], 0, 0],
      paid: [
        [ManualRefundPayoutStatus.SUCCEEDED],
        paidRefund.amount,
        1,
        RefundPayoutStatus.PAID,
      ],
    });
  });

  describe('장애 복구 제어 모드', () => {
    /**
     * 운영자 전체 재확인으로 복구 제어를 BATCH로 바꾼다
     * @returns 재확인 직후 제어 행
     */
    async function resumeToBatch() {
      await ctx.prisma.refundRecoveryControl.deleteMany({});
      await request(ctx.server)
        .post('/refund/recovery/resume')
        .set('Authorization', `Bearer ${ctx.manager.token}`)
        .send({})
        .expect(202);
      return ctx.prisma.refundRecoveryControl.findFirstOrThrow();
    }

    it('BATCH 조회에서 남은 결과 확인 실패 건이 없으면 제어 모드를 PROBE로 되돌리고 기준 시각·다음 확인 시각을 비운다 (S-29)', async () => {
      const failed = await queryFailedRefund();
      const batch = await resumeToBatch();
      pgStub.respondByDefault({ inquiry: { result: 'IN_PROGRESS' } });
      const recovery = ctx.app.get(RefundRecoveryService);

      const modes: RefundRecoveryMode[] = [];
      for (let run = 0; run < 10; run++) {
        await recovery.recoverQueryFailed(new Date());
        const control =
          await ctx.prisma.refundRecoveryControl.findFirstOrThrow();
        modes.push(control.mode);
        if (control.mode !== RefundRecoveryMode.BATCH) break;
      }

      const control = await ctx.prisma.refundRecoveryControl.findFirstOrThrow();
      const attempt = await ctx.prisma.paymentCancel.findUniqueOrThrow({
        where: { id: failed.paymentCancelId },
      });
      expect({
        batchMode: batch.mode,
        lastMode: modes.at(-1),
        control: [control.mode, control.batchCutoffAt, control.nextProbeAt],
        attempt: attempt.status,
      }).toEqual({
        batchMode: RefundRecoveryMode.BATCH,
        lastMode: RefundRecoveryMode.PROBE,
        control: [RefundRecoveryMode.PROBE, null, null],
        attempt: PaymentCancelStatus.REQUESTED,
      });
    });

    it('BATCH 조회에서 조회 장애가 다시 나면 제어 모드를 PROBE로 되돌리고 다음 1건 확인 시각을 예약한다 (S-29)', async () => {
      const failed = await queryFailedRefund();
      const batch = await resumeToBatch();
      pgStub.respondByDefault({
        inquiry: { result: 'QUERY_ERROR', reason: 'PG 장애 지속' },
      });
      const now = new Date();

      await ctx.app.get(RefundRecoveryService).recoverQueryFailed(now);

      const control = await ctx.prisma.refundRecoveryControl.findFirstOrThrow();
      const attempt = await ctx.prisma.paymentCancel.findUniqueOrThrow({
        where: { id: failed.paymentCancelId },
      });
      const probeMs = refundConfig('recoveryProbeSeconds') * 1000;
      const nextProbeAt = control.nextProbeAt?.getTime() ?? 0;
      expect({
        batchMode: batch.mode,
        control: [control.mode, control.batchCutoffAt],
        nextProbeScheduled:
          nextProbeAt >= now.getTime() + probeMs &&
          nextProbeAt <= Date.now() + probeMs + 1000,
        inquiries: pgStub.inquiryCalls.length,
        attempt: attempt.status,
      }).toEqual({
        batchMode: RefundRecoveryMode.BATCH,
        control: [RefundRecoveryMode.PROBE, null],
        nextProbeScheduled: true,
        inquiries: 1,
        attempt: PaymentCancelStatus.QUERY_FAILED,
      });
    });
  });
});
