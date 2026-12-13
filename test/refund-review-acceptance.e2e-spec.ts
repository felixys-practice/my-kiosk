/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import request from 'supertest';
import { randomUUID } from 'crypto';
import {
  PaymentCancelStatus,
  PaymentStatus,
  RefundIdempotencyStatus,
  RefundPayoutStatus,
  TicketStatus,
} from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { signedCallback } from './helpers/pg-callback';
import { PgService } from '../src/pg/pg.service';
import {
  createRefundTestContext,
  IssuedTicket,
  RefundTestContext,
  TestActor,
} from './helpers/refund-test-context';
import { RefundPgStub } from './helpers/refund-pg.stub';
import { RefundRecoveryService } from '../src/refund/refund-recovery.service';

/**
 * 환불 검수 E2E: 환불 판정·접수·안내 문구·멱등 기록
 * - 테스트 이름 끝의 (R-xx)·(S-xx)는 check-logics/환불/01-요구사항.md의 항목 번호다
 */
describe('환불 검수: 판정·접수 (E2E)', () => {
  const pgStub = new RefundPgStub();
  let ctx: RefundTestContext;

  beforeAll(async () => {
    ctx = await createRefundTestContext({
      label: 'review-accept',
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

  /**
   * 고객 환불을 신청한다
   * @param ticketId 이용권
   * @param actor 요청자(기본 고객)
   * @param consent 이용 종료 동의 여부(기본 true)
   * @returns supertest 요청
   */
  function customerRefund(
    ticketId: string,
    actor: TestActor = ctx.customer,
    consent = true,
  ) {
    return request(ctx.server)
      .post('/refund')
      .set('Authorization', `Bearer ${actor.token}`)
      .send(
        consent ? { ticketId, consentToTerminateTicket: true } : { ticketId },
      );
  }

  /**
   * 매장 환불을 요청한다
   * @param body 요청 본문
   * @param actor 요청자(기본 주 매장 점주)
   * @param shopId 매장(기본 주 매장)
   * @returns supertest 요청
   */
  function storeRefund(
    body: object,
    actor: TestActor = ctx.owner,
    shopId: string = ctx.shop.id,
  ) {
    return request(ctx.server)
      .post(`/refund/shop/${shopId}`)
      .set('Authorization', `Bearer ${actor.token}`)
      .send(body);
  }

  /**
   * 이용권 주문의 결제를 성공이 아닌 상태로 바꾼다(기존 E2E QS-1-3과 같은 준비)
   * @param paymentId 결제
   */
  async function cancelPayment(paymentId: string): Promise<void> {
    await ctx.prisma.payment.update({
      where: { id: paymentId },
      data: { status: PaymentStatus.CANCELLED },
    });
  }

  /**
   * 고객 환불을 확정하고 PG가 즉시 전액 취소해 지급 완료된 이용권을 만든다
   * @returns 발급 정보
   */
  async function paidRefundTicket(): Promise<IssuedTicket> {
    const issued = await ctx.issuePeriodTicket();
    pgStub.respondToSend({
      result: 'SUCCEEDED',
      pgTransactionId: `pg-cancel-${randomUUID()}`,
      cancelledAmount: issued.amount,
    });
    await customerRefund(issued.ticketId).expect(202);
    const refund = await ctx.prisma.refund.findFirstOrThrow({
      where: { orderItemId: issued.orderItemId },
    });
    expect(refund.payoutStatus).toBe(RefundPayoutStatus.PAID);
    return issued;
  }

  /**
   * 이용권의 환불 행 수와 이용권 상태를 읽는다
   * @param issued 이용권
   * @returns 환불 행 수와 이용권 상태
   */
  async function snapshot(issued: IssuedTicket) {
    const [refunds, ticket] = await Promise.all([
      ctx.prisma.refund.count({ where: { orderItemId: issued.orderItemId } }),
      ctx.prisma.ticket.findUniqueOrThrow({ where: { id: issued.ticketId } }),
    ]);
    return { refunds, ticket: ticket.status };
  }

  it('대상 조건을 여러 개 함께 어기면 고객·매장 환불 모두 REF-T06 → REF-T02 → REF-T03 → REF-T05 순서의 첫 위반 오류만 반환하고 환불 기록을 바꾸지 않는다 (R-01)', async () => {
    // T06 + T02: 범위 밖 이용권이면서 결제가 성공이 아님
    const otherCustomers = await ctx.issuePeriodTicket({
      buyer: ctx.otherCustomer,
    });
    await cancelPayment(otherCustomers.paymentId);
    const otherShops = await ctx.issuePeriodTicket({ shop: ctx.otherShop });
    await cancelPayment(otherShops.paymentId);

    // T02 + T05: 결제가 성공이 아니면서 지급 미완료 확정 환불이 있음
    const inProgress = await ctx.issuePeriodTicket();
    await customerRefund(inProgress.ticketId).expect(202);
    await cancelPayment(inProgress.paymentId);

    // T02 + T03: 결제가 성공이 아니면서 지급 완료 확정 환불이 있음
    const paidAndCancelled = await paidRefundTicket();
    await cancelPayment(paidAndCancelled.paymentId);

    // T03 + 사용 이력(REF-T05 뒤의 규칙): 지급 완료 확정 환불과 사용 이력이 함께 있음
    const paidAndUsed = await paidRefundTicket();
    await ctx.prisma.ticket.update({
      where: { id: paidAndUsed.ticketId },
      data: { activatedAt: new Date(Date.now() - 86_400_000) },
    });

    const before = await Promise.all(
      [
        otherCustomers,
        otherShops,
        inProgress,
        paidAndCancelled,
        paidAndUsed,
      ].map(snapshot),
    );
    pgStub.reset();

    const results: unknown[] = [];
    const record = (res: request.Response) =>
      results.push([res.status, res.body.error?.code]);
    record(await customerRefund(otherCustomers.ticketId));
    record(
      await storeRefund({
        ticketId: otherShops.ticketId,
        amount: otherShops.amount,
        consentToTerminateTicket: true,
      }),
    );
    record(await customerRefund(inProgress.ticketId));
    record(
      await storeRefund({
        ticketId: inProgress.ticketId,
        amount: inProgress.amount,
        consentToTerminateTicket: true,
      }),
    );
    record(await customerRefund(paidAndCancelled.ticketId));
    record(
      await storeRefund({
        ticketId: paidAndCancelled.ticketId,
        amount: paidAndCancelled.amount,
        consentToTerminateTicket: true,
      }),
    );
    record(await customerRefund(paidAndUsed.ticketId));
    record(
      await storeRefund({
        ticketId: paidAndUsed.ticketId,
        amount: 1000,
        reason: '보상',
        consentToTerminateTicket: true,
      }),
    );

    const after = await Promise.all(
      [
        otherCustomers,
        otherShops,
        inProgress,
        paidAndCancelled,
        paidAndUsed,
      ].map(snapshot),
    );
    expect({ results, after, sends: pgStub.sendCalls.length }).toEqual({
      results: [
        [404, 'TICKET_NOT_FOUND'],
        [404, 'TICKET_NOT_FOUND'],
        [409, 'PAYMENT_NOT_COMPLETED'],
        [409, 'PAYMENT_NOT_COMPLETED'],
        [409, 'PAYMENT_NOT_COMPLETED'],
        [409, 'PAYMENT_NOT_COMPLETED'],
        [409, 'ALREADY_REFUNDED'],
        [409, 'ALREADY_REFUNDED'],
      ],
      after: before,
      sends: 0,
    });
  });

  it('이용권 주문의 결제가 성공이 아니면 매장 환불도 PAYMENT_NOT_COMPLETED로 거절되고 환불·이용권·PG 전송에 변화가 없다 (R-03)', async () => {
    const issued = await ctx.issuePeriodTicket();
    await cancelPayment(issued.paymentId);

    const res = await storeRefund({
      ticketId: issued.ticketId,
      amount: issued.amount,
      consentToTerminateTicket: true,
    });

    expect({
      res: [res.status, res.body.error?.code],
      state: await snapshot(issued),
      sends: pgStub.sendCalls.length,
    }).toEqual({
      res: [409, 'PAYMENT_NOT_COMPLETED'],
      state: { refunds: 0, ticket: TicketStatus.UNUSED },
      sends: 0,
    });
  });

  it('승인액 불일치 승인 통보가 같은 결제에 다시 와도 결제 전체 대상 확정 환불은 결제당 1건만 남고 PG 취소 요청도 늘지 않는다 (R-18)', async () => {
    const awaiting = await ctx.orderPeriodAwaitingApproval();
    const approvedAmount = awaiting.amount - 1000;
    const callback = () =>
      signedCallback(ctx.server, '/payments/callback', {
        success: true,
        pgTransactionId: awaiting.pgTransactionId,
        amount: approvedAmount,
        reason: null,
      });
    pgStub.respondByDefault({ send: { result: 'ACCEPTED' } });
    await callback().expect(200);

    const second = await callback();

    const refunds = await ctx.prisma.refund.findMany({
      where: { paymentId: awaiting.paymentId },
      include: { paymentCancels: true },
    });
    expect({
      secondIsServerError: second.status >= 500,
      refunds: refunds.map((refund) => [
        refund.targetKind,
        refund.decisionStatus,
        refund.amount,
        refund.paymentCancels.length,
      ]),
      sends: pgStub.sendCalls.length,
    }).toEqual({
      secondIsServerError: false,
      refunds: [['PAYMENT', 'ACCEPTED', approvedAmount, 1]],
      sends: 1,
    });
  });

  it('승인액 불일치로 확정한 환불의 PG 취소가 전송 전 실패나 PG 거절로 끝나도 결제는 실패 상태로 남는다 (R-73)', async () => {
    const outcomes: unknown[] = [];
    for (const firstSend of [
      { result: 'NOT_SENT' as const, reason: 'PG 연결 설정 누락' },
      { result: 'REJECTED' as const, reason: '카드사 거절' },
    ]) {
      const awaiting = await ctx.orderPeriodAwaitingApproval();
      pgStub.respondToSend(firstSend);
      await signedCallback(ctx.server, '/payments/callback', {
        success: true,
        pgTransactionId: awaiting.pgTransactionId,
        amount: awaiting.amount - 1000,
        reason: null,
      }).expect(200);
      const refund = await ctx.prisma.refund.findFirstOrThrow({
        where: { paymentId: awaiting.paymentId },
        include: { paymentCancels: true },
      });
      const payment = await ctx.prisma.payment.findUniqueOrThrow({
        where: { id: awaiting.paymentId },
      });
      outcomes.push([
        refund.payoutStatus,
        refund.paymentCancels.map((attempt) => attempt.status),
        payment.status,
      ]);
    }

    expect(outcomes).toEqual([
      [
        RefundPayoutStatus.ACTION_REQUIRED,
        [PaymentCancelStatus.FAILED],
        PaymentStatus.FAILED,
      ],
      [
        RefundPayoutStatus.ACTION_REQUIRED,
        [PaymentCancelStatus.FAILED],
        PaymentStatus.FAILED,
      ],
    ]);
  });

  it('오류 7종과 지급 상태 2종에 정책서 §4 표의 안내 문구를 그대로 보여 준다 (R-60)', async () => {
    // TICKET_NOT_FOUND
    const others = await ctx.issuePeriodTicket({ buyer: ctx.otherCustomer });
    const notFound = await customerRefund(others.ticketId);
    // PAYMENT_NOT_COMPLETED
    const unpaid = await ctx.issuePeriodTicket();
    await cancelPayment(unpaid.paymentId);
    const notCompleted = await customerRefund(unpaid.ticketId);
    // ALREADY_REFUNDED
    const paid = await paidRefundTicket();
    const alreadyRefunded = await customerRefund(paid.ticketId);
    // REFUND_IN_PROGRESS
    const pending = await ctx.issuePeriodTicket({ fixedSeat: true });
    const pendingRes = await customerRefund(pending.ticketId).expect(202);
    const inProgress = await customerRefund(pending.ticketId);
    // USED_TICKET
    const used = await ctx.issuePeriodTicket();
    await ctx.prisma.ticket.update({
      where: { id: used.ticketId },
      data: {
        status: TicketStatus.ACTIVE,
        activatedAt: new Date(Date.now() - 86_400_000),
      },
    });
    const usedRes = await customerRefund(used.ticketId);
    // EXPIRED_TICKET
    const expired = await ctx.issuePeriodTicket();
    await ctx.prisma.ticket.update({
      where: { id: expired.ticketId },
      data: { activationDeadline: new Date(Date.now() - 60_000) },
    });
    const expiredRes = await customerRefund(expired.ticketId);
    // REFUND_TERMINATION_CONSENT_REQUIRED
    const noConsent = await ctx.issuePeriodTicket();
    const consentRes = await customerRefund(
      noConsent.ticketId,
      ctx.customer,
      false,
    );
    // TICKET_TERMINATED: 환불로 종료된 고정석 이용권으로 입실
    const terminated = await request(ctx.server)
      .post('/usage-sessions')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .send({
        ticketId: pending.ticketId,
        shopId: ctx.shop.id,
        seatId: pending.seatId,
        userId: ctx.customer.id,
      });
    // 환불금 지급 조치 필요: 최초 PG 취소 요청이 전송 전에 실패한 고객 환불
    const actionTicket = await ctx.issuePeriodTicket();
    pgStub.respondToSend({ result: 'NOT_SENT', reason: 'PG 연결 설정 누락' });
    const actionRes = await customerRefund(actionTicket.ticketId).expect(202);
    // PG 취소 결과 확인 실패: 조회 오류가 한도까지 이어진 고객 환불
    const queryTicket = await ctx.issuePeriodTicket();
    pgStub.respondToSend({ result: 'UNKNOWN', reason: '응답 시간 초과' });
    const queryRes = await customerRefund(queryTicket.ticketId).expect(202);
    const threshold = ctx.app
      .get(ConfigService)
      .get<number>('refund.queryFailureThreshold')!;
    pgStub.respondByDefault({
      inquiry: { result: 'QUERY_ERROR', reason: 'PG 조회 장애' },
    });
    const recovery = ctx.app.get(RefundRecoveryService);
    for (let round = 1; round <= threshold; round++) {
      await recovery.inquireAttempt(
        queryRes.body.data.paymentCancelId as string,
        new Date(Date.now() + round * 3_600_000),
      );
    }
    const queryAttempt = await ctx.prisma.paymentCancel.findUniqueOrThrow({
      where: { id: queryRes.body.data.paymentCancelId as string },
    });
    expect(queryAttempt.status).toBe(PaymentCancelStatus.QUERY_FAILED);
    const detail = (refundId: string) =>
      request(ctx.server)
        .get(`/refund/${refundId}`)
        .set('Authorization', `Bearer ${ctx.customer.token}`)
        .expect(200);
    const actionDetail = await detail(actionRes.body.data.refundId as string);
    const queryDetail = await detail(queryRes.body.data.refundId as string);
    expect(pendingRes.body.data.refundId).toEqual(expect.any(String));

    expect({
      TICKET_NOT_FOUND: notFound.body.error?.message,
      PAYMENT_NOT_COMPLETED: notCompleted.body.error?.message,
      ALREADY_REFUNDED: alreadyRefunded.body.error?.message,
      REFUND_IN_PROGRESS: inProgress.body.error?.message,
      USED_TICKET: usedRes.body.error?.message,
      EXPIRED_TICKET: expiredRes.body.error?.message,
      REFUND_TERMINATION_CONSENT_REQUIRED: consentRes.body.error?.message,
      TICKET_TERMINATED: terminated.body.error?.message,
      ACTION_REQUIRED: actionDetail.body.data.payoutIssueReason,
      QUERY_FAILED: queryDetail.body.data.payoutIssueReason,
    }).toEqual({
      TICKET_NOT_FOUND: '이용권을 찾을 수 없습니다',
      PAYMENT_NOT_COMPLETED: '결제가 완료되지 않았습니다',
      ALREADY_REFUNDED: '지급까지 완료된 환불이 있습니다',
      REFUND_IN_PROGRESS:
        '이미 확정한 환불이 있습니다. 기존 환불의 환불금 지급 상태를 확인해 주세요',
      USED_TICKET: '매장에 환불을 요청해 주세요',
      EXPIRED_TICKET: '매장에 환불을 요청해 주세요',
      REFUND_TERMINATION_CONSENT_REQUIRED:
        '이용 종료·환불 금액과 환불금 지급 실패 시에도 종료 유지됨을 확인해 주세요',
      TICKET_TERMINATED: '환불 확정으로 이용이 종료된 이용권입니다',
      ACTION_REQUIRED:
        '이용 종료와 확정된 환불 금액은 유지되며 담당자가 미지급 금액을 처리합니다',
      QUERY_FAILED:
        '환불금 지급 결과를 확인 중입니다. 환불금 중복 지급 없이 다시 확인합니다',
    });
  });

  it('매장 환불은 이용 종료 동의 시각을 기록하고, 이용 중 이용권이면 퇴실 동의 시각과 함께 종료한 세션도 기록한다 (R-62)', async () => {
    // 사용 이력이 있는 이용권: 이용 종료 동의
    const used = await ctx.issuePeriodTicket();
    await ctx.prisma.ticket.update({
      where: { id: used.ticketId },
      data: {
        status: TicketStatus.ACTIVE,
        activatedAt: new Date(Date.now() - 86_400_000),
      },
    });
    // 이용 중 이용권: 실제 입실 API로 세션을 만든다
    const inUse = await ctx.issuePeriodTicket({ fixedSeat: true });
    const entry = await request(ctx.server)
      .post('/usage-sessions')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .send({
        ticketId: inUse.ticketId,
        shopId: ctx.shop.id,
        seatId: inUse.seatId,
        userId: ctx.customer.id,
      })
      .expect(201);
    expect(entry.status).toBe(201);
    const session = await ctx.prisma.usageSession.findFirstOrThrow({
      where: { ticketId: inUse.ticketId },
    });
    const startedAt = new Date();

    const usedRes = await storeRefund({
      ticketId: used.ticketId,
      amount: used.amount - 3000,
      reason: '서비스 불만 보상',
      consentToTerminateTicket: true,
    }).expect(202);
    const inUseRes = await storeRefund({
      ticketId: inUse.ticketId,
      amount: inUse.amount - 2000,
      reason: '좌석 고장 보상',
      consentToTerminateTicket: true,
      consentToEndSession: true,
    }).expect(202);
    const finishedAt = new Date();

    const refunds = await ctx.prisma.refund.findMany({
      where: {
        id: {
          in: [
            usedRes.body.data.refundId as string,
            inUseRes.body.data.refundId as string,
          ],
        },
      },
    });
    const within = (at: Date | null) =>
      at !== null &&
      at.getTime() >= startedAt.getTime() - 1000 &&
      at.getTime() <= finishedAt.getTime() + 1000;
    const byTicket = (orderItemId: string) =>
      refunds.find((refund) => refund.orderItemId === orderItemId)!;
    const usedRefund = byTicket(used.orderItemId);
    const inUseRefund = byTicket(inUse.orderItemId);
    expect({
      used: {
        requestedById: usedRefund.requestedById,
        reason: usedRefund.reason,
        amount: usedRefund.amount,
        terminationConsented: within(usedRefund.terminationConsentedAt),
        exitConsentedAt: usedRefund.exitConsentedAt,
      },
      inUse: {
        requestedById: inUseRefund.requestedById,
        reason: inUseRefund.reason,
        amount: inUseRefund.amount,
        terminationConsented: within(inUseRefund.terminationConsentedAt),
        exitConsented: within(inUseRefund.exitConsentedAt),
        endedSessionId: inUseRefund.endedSessionId,
      },
    }).toEqual({
      used: {
        requestedById: ctx.owner.id,
        reason: '서비스 불만 보상',
        amount: used.amount - 3000,
        terminationConsented: true,
        exitConsentedAt: null,
      },
      inUse: {
        requestedById: ctx.owner.id,
        reason: '좌석 고장 보상',
        amount: inUse.amount - 2000,
        terminationConsented: true,
        exitConsented: true,
        endedSessionId: session.id,
      },
    });
  });

  it('고객 계정·다른 매장 점주·고객지원 계정이 그 매장의 매장 환불을 하면 모두 거부되고 환불·이용권·PG 전송에 변화가 없다 (R-69)', async () => {
    const issued = await ctx.issuePeriodTicket();
    await ctx.prisma.ticket.update({
      where: { id: issued.ticketId },
      data: {
        status: TicketStatus.ACTIVE,
        activatedAt: new Date(Date.now() - 86_400_000),
      },
    });
    const body = {
      ticketId: issued.ticketId,
      amount: 5000,
      reason: '보상',
      consentToTerminateTicket: true,
    };

    const results: number[] = [];
    for (const actor of [ctx.customer, ctx.otherShopOwner, ctx.manager]) {
      const res = await storeRefund(body, actor);
      results.push(res.status);
    }

    expect({
      rejected: results.map((status) => status === 403 || status === 404),
      state: await snapshot(issued),
      sends: pgStub.sendCalls.length,
    }).toEqual({
      rejected: [true, true, true],
      state: { refunds: 0, ticket: TicketStatus.ACTIVE },
      sends: 0,
    });
  });

  it('멱등 키가 있는 고객 환불을 처음 받으면 처리 중(IN_PROGRESS) 기록을 만들고, 환불 확정·PG 전송·응답 저장을 마치면 같은 기록을 완료(COMPLETED)로 바꾸고 최초 응답을 저장한다 (S-30, S-31)', async () => {
    const issued = await ctx.issuePeriodTicket();
    const key = `review-${randomUUID()}`;
    // PG 응답을 늦춰 응답 저장 전 상태를 DB에서 관찰한다
    pgStub.delayResponses(1500);
    const inFlight = request(ctx.server)
      .post('/refund')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .set('Idempotency-Key', key)
      .send({ ticketId: issued.ticketId, consentToTerminateTicket: true })
      .then((res) => res);

    const where = {
      requesterId: ctx.customer.id,
      operation: 'CUSTOMER_REFUND',
      key,
    };
    let during: Awaited<
      ReturnType<typeof ctx.prisma.refundIdempotencyRecord.findFirst>
    > = null;
    const deadline = Date.now() + 1400;
    while (Date.now() < deadline) {
      during = await ctx.prisma.refundIdempotencyRecord.findFirst({ where });
      if (during?.refundId) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const res = await inFlight;
    const after = await ctx.prisma.refundIdempotencyRecord.findMany({
      where,
    });

    expect({
      during: during && [during.status, during.refundId !== null],
      response: res.status,
      after: after.map((record) => [
        record.id === during?.id,
        record.status,
        record.responseStatus,
        (record.responseBody as { refundId?: string } | null)?.refundId,
        record.refundId,
        record.completedAt instanceof Date,
      ]),
    }).toEqual({
      during: [RefundIdempotencyStatus.IN_PROGRESS, true],
      response: 202,
      after: [
        [
          true,
          RefundIdempotencyStatus.COMPLETED,
          202,
          res.body.data.refundId,
          res.body.data.refundId,
          true,
        ],
      ],
    });
  });
});
