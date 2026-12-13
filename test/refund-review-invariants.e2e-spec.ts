/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import request from 'supertest';
import { randomUUID } from 'crypto';
import {
  PaymentCancelStatus,
  RefundDecisionStatus,
  RefundPayoutStatus,
  RefundSource,
  RefundTargetKind,
  SeatAssignmentStatus,
  TicketStatus,
} from '@prisma/client';
import { signedCallback } from './helpers/pg-callback';
import { PgService } from '../src/pg/pg.service';
import {
  createRefundTestContext,
  RefundTestContext,
} from './helpers/refund-test-context';
import { RefundPgStub } from './helpers/refund-pg.stub';
import { RefundRecoveryService } from '../src/refund/refund-recovery.service';

/** PG 호출 직전에 DB 상태를 관찰하는 함수 */
type PgCallProbe = (
  operation: 'send' | 'inquiry',
  paymentCancelId: string,
) => Promise<void>;

/**
 * PG 호출 직전에 관찰 함수를 실행하는 PG 대역
 * - 운영 코드가 PG를 부르는 순간의 트랜잭션·행 잠금 상태를 확인하는 데 쓴다
 */
class ProbingPgStub extends RefundPgStub {
  probe: PgCallProbe | null = null;

  override async requestPaymentCancel(request: {
    paymentCancelId: string;
    amount: number;
  }) {
    if (this.probe) await this.probe('send', request.paymentCancelId);
    return super.requestPaymentCancel(request);
  }

  override async inquirePaymentCancelResult(request: {
    paymentCancelId: string;
  }) {
    if (this.probe) await this.probe('inquiry', request.paymentCancelId);
    return super.inquirePaymentCancelResult(request);
  }
}

/** 행 잠금 테이블(운영 코드의 잠금 대상과 같은 이름) */
type LockTable =
  'payments' | 'tickets' | 'seat_assignments' | 'refunds' | 'payment_cancels';

/**
 * 환불 검수 E2E: 불변식·행 잠금 순서·트랜잭션 경계
 * - 테스트 이름 끝의 (I-xx)·(S-xx)는 check-logics/환불/01-요구사항.md의 항목 번호다
 * - 불변식은 API로 시나리오를 실행한 뒤 이 컨텍스트 매장의 데이터를 DB에서 직접 읽어 확인한다
 */
describe('환불 검수: 불변식·잠금 (E2E)', () => {
  const pgStub = new ProbingPgStub();
  let ctx: RefundTestContext;

  beforeAll(async () => {
    ctx = await createRefundTestContext({
      label: 'review-invariant',
      configure: (builder) =>
        builder.overrideProvider(PgService).useValue(pgStub),
    });
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(() => {
    pgStub.reset();
    pgStub.probe = null;
  });

  /**
   * 고객 환불을 확정하고 최초 PG 전송 결과를 정한다
   * @param firstSend 최초 PG 전송 결과
   * @param fixedSeat 고정석 이용권 여부
   * @returns 발급 정보와 환불·PG 취소 요청 ID
   */
  async function customerRefundWith(
    firstSend: Parameters<RefundPgStub['respondToSend']>[0],
    fixedSeat = false,
  ) {
    const issued = await ctx.issuePeriodTicket({ fixedSeat });
    pgStub.respondToSend(firstSend);
    const res = await request(ctx.server)
      .post('/refund')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .send({ ticketId: issued.ticketId, consentToTerminateTicket: true })
      .expect(202);
    return {
      ...issued,
      refundId: res.body.data.refundId as string,
      paymentCancelId: res.body.data.paymentCancelId as string,
    };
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
   * PG 취소 성공 콜백을 보낸다
   * @param paymentCancelId PG 취소 요청
   * @param amount 실제 취소액
   * @param pgTransactionId PG 취소 거래 ID(기본 새 값)
   * @returns supertest 요청
   */
  function successCallback(
    paymentCancelId: string,
    amount: number,
    pgTransactionId = `pg-cancel-${randomUUID()}`,
  ) {
    return signedCallback(ctx.server, '/refund/callback', {
      success: true,
      paymentCancelId,
      pgTransactionId,
      amount,
    });
  }

  /**
   * 별도 지급을 예약하고 실제 지급을 확정한다
   * @param refundId 환불
   * @param amount 미지급액
   */
  async function reserveAndConfirm(refundId: string, amount: number) {
    const reserved = await operate(`${refundId}/manual-payouts`, {
      amount,
      reason: '계좌 이체로 지급',
    }).expect(201);
    await operate(
      `${refundId}/manual-payouts/${reserved.body.data.payoutId as string}/confirm`,
      {
        amount,
        paidAt: new Date(Date.now() - 60_000).toISOString(),
        externalTransactionId: `bank-${randomUUID()}`,
        evidenceReference: '이체 확인증',
      },
    ).expect(200);
  }

  /**
   * 사용 이력이 있는 이용권을 만든다
   * @returns 발급 정보
   */
  async function usedTicket() {
    const issued = await ctx.issuePeriodTicket();
    await ctx.prisma.ticket.update({
      where: { id: issued.ticketId },
      data: {
        status: TicketStatus.ACTIVE,
        activatedAt: new Date(Date.now() - 86_400_000),
      },
    });
    return issued;
  }

  /**
   * 다른 연결에서 행을 FOR UPDATE NOWAIT로 잠가 보아 이미 잠겼는지 확인한다
   * @param table 테이블
   * @param id 행 ID
   * @returns 다른 트랜잭션이 잠그고 있으면 true
   */
  async function isRowLocked(table: LockTable, id: string): Promise<boolean> {
    try {
      await ctx.prisma.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(
          `SELECT id FROM "${table}" WHERE id = $1 FOR UPDATE NOWAIT`,
          id,
        );
      });
      return false;
    } catch (error) {
      if (/55P03|could not obtain lock/i.test(String(error))) return true;
      throw error;
    }
  }

  /**
   * 다른 연결에서 행을 잠근 채 유지한다
   * @param table 테이블
   * @param id 행 ID
   * @returns 잠금을 풀고 트랜잭션을 끝내는 함수
   */
  async function holdRowLock(
    table: LockTable,
    id: string,
  ): Promise<() => Promise<void>> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const done = ctx.prisma.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(
          `SELECT id FROM "${table}" WHERE id = $1 FOR UPDATE`,
          id,
        );
        locked();
        await gate;
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
    await Promise.race([lockTaken, done]);
    return async () => {
      release();
      await done;
    };
  }

  /**
   * 운영 코드의 트랜잭션이 지정 테이블의 행 잠금을 기다리기 시작할 때까지 기다린다
   * @param table 기다리는 잠금의 테이블
   * @returns 정해진 시간 안에 대기를 관찰했으면 true
   */
  async function waitForLockWait(table: LockTable): Promise<boolean> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const [row] = await ctx.prisma.$queryRawUnsafe<{ count: number }[]>(
        `SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND query LIKE $1`,
        `%"${table}"%FOR UPDATE%`,
      );
      if (row.count > 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  }

  /**
   * 이 DB에서 트랜잭션을 연 채 쉬고 있는 연결 수를 센다
   * @returns idle in transaction 연결 수
   */
  async function idleInTransactionCount(): Promise<number> {
    const [row] = await ctx.prisma.$queryRawUnsafe<{ count: number }[]>(
      `SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database()
          AND state LIKE 'idle in transaction%'
          AND pid <> pg_backend_pid()`,
    );
    return row.count;
  }

  describe('API 시나리오 실행 뒤 불변식', () => {
    /** 다른 PG 취소 요청이 쓴 PG 취소 거래 ID를 재사용한 콜백 응답 */
    let reusedTransactionCallback: { status: number; code?: string };
    /** 거래 ID 재사용 콜백을 받은 PG 취소 요청 */
    let reusedTargetId: string;

    beforeAll(async () => {
      pgStub.reset();
      // 1. 고객 환불 즉시 PG 취소 성공
      const immediate = await ctx.issuePeriodTicket({ fixedSeat: true });
      const immediateTransactionId = `pg-cancel-${randomUUID()}`;
      pgStub.respondToSend({
        result: 'SUCCEEDED',
        pgTransactionId: immediateTransactionId,
        cancelledAmount: immediate.amount,
      });
      await request(ctx.server)
        .post('/refund')
        .set('Authorization', `Bearer ${ctx.customer.token}`)
        .send({ ticketId: immediate.ticketId, consentToTerminateTicket: true })
        .expect(202);

      // 2. 응답 없음 → 자동 조회 미접수 → 자동 재전송 → 성공 콜백
      const awaiting = await customerRefundWith({
        result: 'UNKNOWN',
        reason: '응답 시간 초과',
      });
      pgStub
        .respondToInquiry({ result: 'NOT_FOUND', authoritative: true })
        .respondToSend({ result: 'ACCEPTED' });
      await ctx.app
        .get(RefundRecoveryService)
        .inquireAttempt(
          awaiting.paymentCancelId,
          new Date(Date.now() - 3_600_000),
        );
      await successCallback(awaiting.paymentCancelId, awaiting.amount).expect(
        200,
      );

      // 3. 전송 전 실패 → 개별 확인 미접수 → 새 요청 → 성공 콜백
      const sendFailed = await customerRefundWith({
        result: 'NOT_SENT',
        reason: 'PG 연결 설정 누락',
      });
      pgStub
        .respondToInquiry({ result: 'NOT_FOUND', authoritative: true })
        .respondToSend({ result: 'ACCEPTED' });
      await pgCheck(sendFailed.refundId).expect(200);
      const retried = await ctx.prisma.paymentCancel.findFirstOrThrow({
        where: { refundId: sendFailed.refundId, attemptNumber: 2 },
      });
      await successCallback(retried.id, sendFailed.amount).expect(200);

      // 4. PG 거절 → 개별 확인 거절 확정 → 새 요청도 거절 → 별도 지급
      const rejected = await customerRefundWith({
        result: 'REJECTED',
        reason: '카드사 거절',
      });
      pgStub
        .respondToInquiry({ result: 'FAILED', reason: '카드사 거절' })
        .respondToSend({ result: 'REJECTED', reason: '카드사 거절' });
      await pgCheck(rejected.refundId, ctx.manager.token).expect(200);
      await reserveAndConfirm(rejected.refundId, rejected.amount);

      // 5. 매장 일부 환불 → PG 부족 취소 → 부족액 별도 지급
      const partialTicket = await usedTicket();
      const partialAmount = partialTicket.amount - 3000;
      pgStub.respondToSend({ result: 'ACCEPTED' });
      const partial = await request(ctx.server)
        .post(`/refund/shop/${ctx.shop.id}`)
        .set('Authorization', `Bearer ${ctx.owner.token}`)
        .send({
          ticketId: partialTicket.ticketId,
          amount: partialAmount,
          reason: '서비스 불만 보상',
          consentToTerminateTicket: true,
        })
        .expect(202);
      await successCallback(
        partial.body.data.paymentCancelId as string,
        partialAmount - 1000,
      ).expect(200);
      await reserveAndConfirm(partial.body.data.refundId as string, 1000);

      // 6. 매장 0원 환불
      const zeroTicket = await usedTicket();
      await request(ctx.server)
        .post(`/refund/shop/${ctx.shop.id}`)
        .set('Authorization', `Bearer ${ctx.owner.token}`)
        .send({
          ticketId: zeroTicket.ticketId,
          amount: 0,
          reason: '환불 금액 없음 합의',
          consentToTerminateTicket: true,
        })
        .expect(200);

      // 7. 승인액 불일치 시스템 자동 취소 → 성공 콜백
      const mismatch = await ctx.orderPeriodAwaitingApproval();
      pgStub.respondToSend({ result: 'ACCEPTED' });
      await signedCallback(ctx.server, '/payments/callback', {
        success: true,
        pgTransactionId: mismatch.pgTransactionId,
        amount: mismatch.amount - 1000,
        reason: null,
      }).expect(200);
      const systemCancel = await ctx.prisma.paymentCancel.findFirstOrThrow({
        where: { paymentId: mismatch.paymentId },
      });
      await successCallback(systemCancel.id, mismatch.amount - 1000).expect(
        200,
      );

      // 8. 별도 지급 예약 → 미지급 종료
      const notPaid = await customerRefundWith({
        result: 'NOT_SENT',
        reason: 'PG 연결 설정 누락',
      });
      const reserved = await operate(`${notPaid.refundId}/manual-payouts`, {
        amount: notPaid.amount,
        reason: '계좌 이체 예정',
      }).expect(201);
      await operate(
        `${notPaid.refundId}/manual-payouts/${reserved.body.data.payoutId as string}/not-paid`,
        { reason: '이체 미실행', evidenceReference: '출금 내역 없음' },
      ).expect(200);

      // 9. 다른 PG 취소 요청이 쓴 거래 ID로 성공 콜백
      const pending = await customerRefundWith({ result: 'ACCEPTED' });
      reusedTargetId = pending.paymentCancelId;
      const reused = await successCallback(
        pending.paymentCancelId,
        pending.amount,
        immediateTransactionId,
      );
      reusedTransactionCallback = {
        status: reused.status,
        code: reused.body.error?.code,
      };
    });

    /** 이 컨텍스트 매장의 환불과 PG 취소 요청·별도 지급·원장 */
    function loadScenarioRefunds() {
      return ctx.prisma.refund.findMany({
        where: {
          payment: {
            order: { shopId: { in: [ctx.shop.id, ctx.otherShop.id] } },
          },
        },
        include: { paymentCancels: true, manualPayouts: true, ledgers: true },
      });
    }

    it('모든 PG 취소 요청은 환불에 연결되고 시도 번호가 1 이상이며 같은 환불 안에서 겹치지 않는다 (I-02)', async () => {
      const refunds = await loadScenarioRefunds();
      const attempts = refunds.flatMap((refund) => refund.paymentCancels);
      const duplicated = refunds.filter(
        (refund) =>
          new Set(refund.paymentCancels.map((a) => a.attemptNumber)).size !==
          refund.paymentCancels.length,
      );
      expect({
        withoutRefund: attempts.filter((a) => a.refundId === null).length,
        belowOne: attempts.filter((a) => !(a.attemptNumber >= 1)).length,
        duplicated: duplicated.length,
        hasRetriedRefund: refunds.some(
          (refund) => refund.paymentCancels.length >= 2,
        ),
      }).toEqual({
        withoutRefund: 0,
        belowOne: 0,
        duplicated: 0,
        hasRetriedRefund: true,
      });
    });

    it('다른 PG 취소 요청이 쓴 PG 취소 거래 ID로 온 콜백은 거부되고 PG 취소 거래 ID는 요청 사이에서 겹치지 않는다 (I-03)', async () => {
      const refunds = await loadScenarioRefunds();
      const ids = refunds
        .flatMap((refund) => refund.paymentCancels)
        .map((a) => a.pgTransactionId)
        .filter((id): id is string => id !== null);
      const target = await ctx.prisma.paymentCancel.findUniqueOrThrow({
        where: { id: reusedTargetId },
      });
      expect({
        callback: reusedTransactionCallback,
        target: [target.status, target.pgTransactionId],
        distinct: new Set(ids).size === ids.length,
        succeeded: ids.length >= 5,
      }).toEqual({
        callback: { status: 409, code: expect.any(String) },
        target: [PaymentCancelStatus.REQUESTED, null],
        distinct: true,
        succeeded: true,
      });
    });

    it('환불 금액·지급 합계·PG 실제 취소액은 0 이상이고 별도 지급 금액은 0보다 크다 (I-04)', async () => {
      const refunds = await loadScenarioRefunds();
      const attempts = refunds.flatMap((refund) => refund.paymentCancels);
      const payouts = refunds.flatMap((refund) => refund.manualPayouts);
      expect({
        negativeAmount: refunds.filter((r) => r.amount < 0).length,
        negativePaid: refunds.filter((r) => r.paidAmount < 0).length,
        negativeActual: attempts.filter(
          (a) => a.actualAmount !== null && a.actualAmount < 0,
        ).length,
        nonPositivePayout: payouts.filter((p) => p.amount <= 0).length,
        hasZeroRefund: refunds.some((r) => r.amount === 0),
        hasPayout: payouts.length > 0,
      }).toEqual({
        negativeAmount: 0,
        negativePaid: 0,
        negativeActual: 0,
        nonPositivePayout: 0,
        hasZeroRefund: true,
        hasPayout: true,
      });
    });

    it('PG 취소 요청의 자동·개별 재전송·조회·연속 조회 오류·전송 시도 횟수는 0 이상이다 (I-05)', async () => {
      const refunds = await loadScenarioRefunds();
      const attempts = refunds.flatMap((refund) => refund.paymentCancels);
      const counts = attempts.flatMap((a) => [
        a.resendCount,
        a.manualResendCount,
        a.inquiryCount,
        a.inquiryFailureCount,
        a.sendAttemptCount,
      ]);
      expect({
        negative: counts.filter((count) => count < 0).length,
        resent: attempts.some((a) => a.resendCount > 0),
        inquired: attempts.some((a) => a.inquiryCount > 0),
      }).toEqual({ negative: 0, resent: true, inquired: true });
    });

    it('환불 대상 종류와 주문 항목·경로가 맞고 PG 취소 요청의 주문 항목은 환불의 주문 항목과 같다 (I-06)', async () => {
      const refunds = await loadScenarioRefunds();
      const violations = refunds.filter(
        (refund) =>
          (refund.targetKind === RefundTargetKind.ORDER_ITEM &&
            refund.orderItemId === null) ||
          (refund.targetKind === RefundTargetKind.PAYMENT &&
            (refund.orderItemId !== null ||
              refund.source !== RefundSource.SYSTEM)) ||
          refund.paymentCancels.some(
            (attempt) => attempt.orderItemId !== refund.orderItemId,
          ),
      );
      expect({
        violations: violations.map((refund) => refund.id),
        kinds: [...new Set(refunds.map((refund) => refund.targetKind))].sort(),
      }).toEqual({
        violations: [],
        kinds: [RefundTargetKind.ORDER_ITEM, RefundTargetKind.PAYMENT].sort(),
      });
    });

    it('확정 환불에는 확정 시각이 있고 고객·매장 환불에는 실행자와 이용 종료 동의 시각이 있다 (I-07)', async () => {
      const refunds = await loadScenarioRefunds();
      const accepted = refunds.filter(
        (refund) => refund.decisionStatus === RefundDecisionStatus.ACCEPTED,
      );
      const byPerson = accepted.filter(
        (refund) =>
          refund.source === RefundSource.CUSTOMER ||
          refund.source === RefundSource.STORE,
      );
      expect({
        withoutAcceptedAt: accepted.filter((r) => r.acceptedAt === null).length,
        withoutActor: byPerson.filter((r) => r.requestedById === null).length,
        withoutConsent: byPerson.filter(
          (r) => r.terminationConsentedAt === null,
        ).length,
        sources: [...new Set(accepted.map((r) => r.source))].sort(),
      }).toEqual({
        withoutAcceptedAt: 0,
        withoutActor: 0,
        withoutConsent: 0,
        sources: [
          RefundSource.CUSTOMER,
          RefundSource.STORE,
          RefundSource.SYSTEM,
        ].sort(),
      });
    });

    it('지급 상태 NOT_APPLICABLE은 과거 거절 이력에만 있고 API로 만든 확정 환불에는 없다 (I-08)', async () => {
      const refunds = await loadScenarioRefunds();
      expect(
        refunds
          .filter((r) => r.payoutStatus === RefundPayoutStatus.NOT_APPLICABLE)
          .filter(
            (r) => r.decisionStatus !== RefundDecisionStatus.LEGACY_REJECTED,
          ).length,
      ).toBe(0);
      expect(
        refunds.every(
          (r) =>
            r.decisionStatus === RefundDecisionStatus.ACCEPTED &&
            r.payoutStatus !== RefundPayoutStatus.NOT_APPLICABLE,
        ),
      ).toBe(true);
    });

    it('환불 원장은 PG 취소 요청과 별도 지급 중 하나에만 연결되고 둘 다 없는 원장은 0원이다 (I-09)', async () => {
      const refunds = await loadScenarioRefunds();
      const ledgers = refunds.flatMap((refund) => refund.ledgers);
      expect({
        both: ledgers.filter(
          (l) => l.paymentCancelId !== null && l.manualRefundPayoutId !== null,
        ).length,
        unlinkedNonZero: ledgers.filter(
          (l) =>
            l.paymentCancelId === null &&
            l.manualRefundPayoutId === null &&
            l.amount !== 0,
        ).length,
        kinds: {
          pg: ledgers.some((l) => l.paymentCancelId !== null),
          manual: ledgers.some((l) => l.manualRefundPayoutId !== null),
          zero: ledgers.some(
            (l) =>
              l.paymentCancelId === null && l.manualRefundPayoutId === null,
          ),
        },
      }).toEqual({
        both: 0,
        unlinkedNonZero: 0,
        kinds: { pg: true, manual: true, zero: true },
      });
    });

    it('고객·매장·시스템 환불과 개별 확인 새 요청 어느 경로도 PENDING_APPROVAL PG 취소 요청을 만들지 않는다 (S-12)', async () => {
      const refunds = await loadScenarioRefunds();
      const attempts = refunds.flatMap((refund) => refund.paymentCancels);
      expect({
        pendingApproval: attempts.filter(
          (a) => a.status === PaymentCancelStatus.PENDING_APPROVAL,
        ).length,
        created: attempts.length >= 9,
      }).toEqual({ pendingApproval: 0, created: true });
    });
  });

  it('고객 환불 확정이 이용권 행 잠금을 기다릴 때 결제 행은 이미 잠그고 좌석 배정 행은 아직 잠그지 않는다(Payment → Ticket → SeatAssignment) (I-13)', async () => {
    const issued = await ctx.issuePeriodTicket({ fixedSeat: true });
    const assignment = await ctx.prisma.seatAssignment.findFirstOrThrow({
      where: { ticketId: issued.ticketId, status: SeatAssignmentStatus.ACTIVE },
    });
    const release = await holdRowLock('tickets', issued.ticketId);

    const inFlight = request(ctx.server)
      .post('/refund')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .send({ ticketId: issued.ticketId, consentToTerminateTicket: true })
      .then((res) => res);
    const waiting = await waitForLockWait('tickets');
    const paymentLocked = await isRowLocked('payments', issued.paymentId);
    const assignmentLocked = await isRowLocked(
      'seat_assignments',
      assignment.id,
    );
    await release();
    const res = await inFlight;

    expect({
      waiting,
      paymentLocked,
      assignmentLocked,
      status: res.status,
    }).toEqual({
      waiting: true,
      paymentLocked: true,
      assignmentLocked: false,
      status: 202,
    });
  });

  it('개별 확인이 PG 취소 요청 행 잠금을 기다릴 때 환불 행은 이미 잠그고 결제·이용권 행은 잠그지 않는다(Refund → PaymentCancel, 앞 단계로 역행 없음) (I-13)', async () => {
    const failed = await customerRefundWith({
      result: 'NOT_SENT',
      reason: 'PG 연결 설정 누락',
    });
    pgStub.reset();
    const release = await holdRowLock(
      'payment_cancels',
      failed.paymentCancelId,
    );

    const inFlight = pgCheck(failed.refundId).then((res) => res);
    const waiting = await waitForLockWait('payment_cancels');
    const locks = {
      refund: await isRowLocked('refunds', failed.refundId),
      payment: await isRowLocked('payments', failed.paymentId),
      ticket: await isRowLocked('tickets', failed.ticketId),
    };
    await release();
    const res = await inFlight;

    expect({ waiting, locks, status: res.status }).toEqual({
      waiting: true,
      locks: { refund: true, payment: false, ticket: false },
      status: 200,
    });
  });

  it('PG 취소 요청이 여러 개인 환불을 개별 확인하면 PG 취소 요청 행을 ID 오름차순으로 잠근다 (I-13)', async () => {
    const failed = await customerRefundWith({
      result: 'NOT_SENT',
      reason: 'PG 연결 설정 누락',
    });
    pgStub.reset();
    pgStub
      .respondToInquiry({ result: 'NOT_FOUND', authoritative: true })
      .respondToSend({ result: 'NOT_SENT', reason: 'PG 연결 설정 누락' });
    await pgCheck(failed.refundId).expect(200);
    const ids = (
      await ctx.prisma.paymentCancel.findMany({
        where: { refundId: failed.refundId },
        select: { id: true, status: true },
      })
    )
      .map((attempt) => attempt.id)
      .sort();
    expect(ids).toHaveLength(2);
    const [smaller, larger] = ids;

    // 큰 ID를 막으면 작은 ID는 이미 잠겨 있어야 한다
    const releaseLarger = await holdRowLock('payment_cancels', larger);
    const first = pgCheck(failed.refundId).then((res) => res);
    const waitingLarger = await waitForLockWait('payment_cancels');
    const smallerLockedFirst = await isRowLocked('payment_cancels', smaller);
    await releaseLarger();
    await first;

    // 작은 ID를 막으면 큰 ID는 아직 잠기지 않아야 한다
    const releaseSmaller = await holdRowLock('payment_cancels', smaller);
    const second = pgCheck(failed.refundId).then((res) => res);
    const waitingSmaller = await waitForLockWait('payment_cancels');
    const largerLockedFirst = await isRowLocked('payment_cancels', larger);
    await releaseSmaller();
    await second;

    expect({
      waitingLarger,
      smallerLockedFirst,
      waitingSmaller,
      largerLockedFirst,
    }).toEqual({
      waitingLarger: true,
      smallerLockedFirst: true,
      waitingSmaller: true,
      largerLockedFirst: false,
    });
  });

  it('PG 전송·조회를 부르는 순간에는 열린 DB 트랜잭션이 없고 그 환불·PG 취소 요청 행도 잠겨 있지 않다 (I-14)', async () => {
    const observed: unknown[] = [];
    const probe: PgCallProbe = async (operation, paymentCancelId) => {
      const attempt = await ctx.prisma.paymentCancel.findUniqueOrThrow({
        where: { id: paymentCancelId },
      });
      observed.push({
        operation,
        idleInTransaction: await idleInTransactionCount(),
        refundLocked: await isRowLocked('refunds', attempt.refundId),
        attemptLocked: await isRowLocked('payment_cancels', paymentCancelId),
      });
    };
    const recovery = ctx.app.get(RefundRecoveryService);

    // 고객 환불 최초 전송(sendAccepted)
    const issued = await ctx.issuePeriodTicket();
    pgStub.probe = probe;
    pgStub.respondToSend({ result: 'UNKNOWN', reason: '응답 시간 초과' });
    const accepted = await request(ctx.server)
      .post('/refund')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .send({ ticketId: issued.ticketId, consentToTerminateTicket: true })
      .expect(202);
    // 자동 조회(runInquiry)·자동 재전송(resendClaimed)
    pgStub
      .respondToInquiry({ result: 'NOT_FOUND', authoritative: true })
      .respondToSend({ result: 'UNKNOWN', reason: '응답 시간 초과' });
    await recovery.inquireAttempt(
      accepted.body.data.paymentCancelId as string,
      new Date(Date.now() - 3_600_000),
    );
    // 개별 확인 조회·개별 재전송(inquireForCheck → resendClaimed)
    pgStub
      .respondToInquiry({ result: 'NOT_FOUND', authoritative: true })
      .respondToSend({ result: 'ACCEPTED' });
    await pgCheck(accepted.body.data.refundId as string).expect(200);
    // 실패 요청 개별 확인 조회(checkFailedAttempt)·새 요청 전송(sendPrepared)
    pgStub.probe = null;
    const failed = await customerRefundWith({
      result: 'NOT_SENT',
      reason: 'PG 연결 설정 누락',
    });
    pgStub.probe = probe;
    pgStub
      .respondToInquiry({ result: 'NOT_FOUND', authoritative: true })
      .respondToSend({ result: 'ACCEPTED' });
    await pgCheck(failed.refundId).expect(200);
    // 승인액 불일치 시스템 자동 취소 전송
    pgStub.probe = null;
    const mismatch = await ctx.orderPeriodAwaitingApproval();
    pgStub.probe = probe;
    pgStub.respondToSend({ result: 'ACCEPTED' });
    await signedCallback(ctx.server, '/payments/callback', {
      success: true,
      pgTransactionId: mismatch.pgTransactionId,
      amount: mismatch.amount - 1000,
      reason: null,
    }).expect(200);

    const clean = {
      idleInTransaction: 0,
      refundLocked: false,
      attemptLocked: false,
    };
    expect(observed).toEqual([
      { operation: 'send', ...clean },
      { operation: 'inquiry', ...clean },
      { operation: 'send', ...clean },
      { operation: 'inquiry', ...clean },
      { operation: 'send', ...clean },
      { operation: 'inquiry', ...clean },
      { operation: 'send', ...clean },
      { operation: 'send', ...clean },
    ]);
  });

  it('실패한 요청 뒤 개별 확인으로 새 요청을 만들 때 기존 요청의 조회 점유 해제와 새 요청의 전송 담당·기한 저장이 함께 보이고 한쪽만 저장된 상태는 관찰되지 않는다 (I-15)', async () => {
    const failed = await customerRefundWith({
      result: 'NOT_SENT',
      reason: 'PG 연결 설정 누락',
    });
    const before = await ctx.prisma.paymentCancel.findUniqueOrThrow({
      where: { id: failed.paymentCancelId },
    });
    pgStub.reset();

    // 개별 확인 동안 커밋된 상태를 계속 표본 관찰한다
    const invalid: unknown[] = [];
    let samples = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        const attempts = await ctx.prisma.paymentCancel.findMany({
          where: { refundId: failed.refundId },
          orderBy: { attemptNumber: 'asc' },
        });
        samples++;
        const [previous, created] = attempts;
        const inquired = previous.inquiryCount > before.inquiryCount;
        // 조회 점유를 내려놓았는데 새 요청이 없거나, 새 요청이 있는데 조회 점유가 남은 상태
        if (inquired && previous.claimToken === null && !created) {
          invalid.push({ kind: 'released-without-new' });
        }
        if (created && previous.claimToken !== null) {
          invalid.push({ kind: 'new-before-release' });
        }
        if (
          created &&
          (created.claimToken === null) !== (created.claimUntil === null)
        ) {
          invalid.push({ kind: 'partial-send-claim' });
        }
      }
    })();
    let atSend: unknown = null;
    pgStub.probe = async (operation, paymentCancelId) => {
      if (operation !== 'send') return;
      const [previous, created] = await ctx.prisma.paymentCancel.findMany({
        where: { refundId: failed.refundId },
        orderBy: { attemptNumber: 'asc' },
      });
      atSend = {
        sendingNew: paymentCancelId === created?.id,
        previousClaim: [previous.claimToken, previous.claimUntil],
        createdClaim: [
          created?.claimToken !== null,
          (created?.claimUntil?.getTime() ?? 0) > Date.now(),
        ],
      };
    };
    pgStub
      .respondToInquiry({ result: 'NOT_FOUND', authoritative: true })
      .respondToSend({ result: 'ACCEPTED' })
      .delayResponses(200);

    await pgCheck(failed.refundId).expect(200);
    sampling = false;
    await sampler;

    expect({
      atSend,
      invalid,
      sampled: samples > 5,
    }).toEqual({
      atSend: {
        sendingNew: true,
        previousClaim: [null, null],
        createdClaim: [true, true],
      },
      invalid: [],
      sampled: true,
    });
  });
});
