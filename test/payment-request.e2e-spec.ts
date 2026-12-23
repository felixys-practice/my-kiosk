/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import request from 'supertest';
import { randomUUID } from 'crypto';
import {
  PaymentStatus,
  SeatAssignmentStatus,
  SeatReleaseReason,
} from '@prisma/client';
import {
  createPaymentTestContext,
  PaymentTestContext,
} from './helpers/payment-test-context';
import { waitForLockWaiters, withRowLock } from './helpers/row-lock';

/** 결제 조회 응답 중 이 테스트가 보는 필드 */
type PaymentView = {
  status: PaymentStatus;
  reason: string | null;
  pgTransactionId: string | null;
};

/**
 * 주문자가 결제 요청을 보낸다(응답 상태는 확인하지 않는다)
 * @param ctx 결제 E2E 컨텍스트
 * @param orderId 주문 ID
 * @returns HTTP 응답
 */
async function postPayment(
  ctx: PaymentTestContext,
  orderId: string,
): Promise<request.Response> {
  return request(ctx.server)
    .post('/payments')
    .set('Authorization', `Bearer ${ctx.customer.token}`)
    .send({ orderId, userId: ctx.customer.id });
}

/**
 * 주문 행을 잠가 결제 요청 두 건이 함께 진행 중인 상태를 만든 뒤 풀어 준다
 * @param ctx 결제 E2E 컨텍스트
 * @param orderId 주문 ID
 * @returns 두 요청의 HTTP 응답
 */
async function postPaymentTwiceAtOnce(
  ctx: PaymentTestContext,
  orderId: string,
): Promise<request.Response[]> {
  const requests = await withRowLock(
    ctx.prisma,
    (tx) =>
      tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`,
    async (tx) => {
      const inFlight = [postPayment(ctx, orderId), postPayment(ctx, orderId)];
      await waitForLockWaiters(tx, 2);
      return { inFlight };
    },
  );
  return Promise.all(requests.inFlight);
}

describe('결제 요청 (E2E)', () => {
  let ctx: PaymentTestContext;

  beforeAll(async () => {
    ctx = await createPaymentTestContext({ label: 'request' });
  });

  afterAll(async () => {
    await ctx.close();
  });

  beforeEach(() => {
    ctx.pgStub.reset();
  });

  /**
   * 고정석 주문을 만들고 결제를 요청한다
   * @param order 주문 옵션(금액 등)
   * @returns 결제 ID와 주문 금액
   */
  async function requestPayment(
    order?: Parameters<PaymentTestContext['orderWithFixedSeat']>[0],
  ): Promise<{ paymentId: string; amount: number }> {
    const { orderId, amount } = await ctx.orderWithFixedSeat(order);
    const { body } = await request(ctx.server)
      .post('/payments')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .send({ orderId, userId: ctx.customer.id })
      .expect(201);
    return { paymentId: body.data.paymentId as string, amount };
  }

  /**
   * 결제 조회 API로 결제를 읽는다
   * @param paymentId 결제 ID
   * @returns 조회 응답의 결제
   */
  async function getPayment(paymentId: string): Promise<PaymentView> {
    const { body } = await request(ctx.server)
      .get(`/payments/${paymentId}`)
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .expect(200);
    return body.data as PaymentView;
  }

  /**
   * 주문의 선점 유효시간을 과거로 바꾼다
   * @param orderId 주문 ID
   */
  async function expireHolds(orderId: string): Promise<void> {
    await ctx.prisma.seatAssignment.updateMany({
      where: { orderItem: { orderId } },
      data: { heldUntil: new Date(Date.now() - 1000) },
    });
  }

  /**
   * 고정석 1석 주문의 선점을 조회한다
   * @param orderId 주문 ID
   * @returns 저장된 선점
   */
  async function findHold(orderId: string) {
    return ctx.prisma.seatAssignment.findFirstOrThrow({
      where: { orderItem: { orderId } },
    });
  }

  it('주문자가 결제를 요청하고 PG가 접수를 응답하면 결제 조회 결과가 REQUESTED다', async () => {
    const { paymentId, amount } = await requestPayment({ amount: 15000 });

    // PG 대역이 결제 식별자·주문 금액으로 승인 요청을 받았다
    expect(ctx.pgStub.approvalCalls).toEqual([
      expect.objectContaining({ paymentId, amount }),
    ]);
    expect((await getPayment(paymentId)).status).toBe(PaymentStatus.REQUESTED);
  });

  it('PG 응답을 기다리는 동안에도 결제는 이미 REQUESTED다', async () => {
    const release = ctx.pgStub.holdResponses();
    const { orderId } = await ctx.orderWithFixedSeat();

    const inFlight = request(ctx.server)
      .post('/payments')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .send({ orderId, userId: ctx.customer.id })
      .then((res) => res);
    try {
      await vi.waitFor(() => expect(ctx.pgStub.approvalCalls).toHaveLength(1));
      const { paymentId } = ctx.pgStub.approvalCalls[0];
      expect((await getPayment(paymentId)).status).toBe(
        PaymentStatus.REQUESTED,
      );
    } finally {
      release();
    }
    expect((await inFlight).status).toBe(201);
  });

  it('PG가 즉시 거절하면 결제는 FAILED이고 실패 사유가 기록된다 (T2)', async () => {
    ctx.pgStub.respondWith({ result: 'REJECTED', reason: '카드 한도 초과' });

    const { paymentId } = await requestPayment();

    const payment = await getPayment(paymentId);
    expect(payment.status).toBe(PaymentStatus.FAILED);
    expect(payment.reason).toContain('카드 한도 초과');
  });

  it('결과 불명(시간 초과)이면 결제는 REQUESTED로 남는다', async () => {
    ctx.pgStub.respondWith({
      result: 'UNKNOWN',
      reason: 'PG 승인 요청 응답 시간 초과',
    });

    const { paymentId } = await requestPayment();

    expect((await getPayment(paymentId)).status).toBe(PaymentStatus.REQUESTED);
  });

  it('보내기 전 실패(PG 설정 누락)는 FAILED다 (T2)', async () => {
    ctx.pgStub.respondWith({ result: 'NOT_SENT', reason: 'PG 설정 누락' });

    const { paymentId } = await requestPayment();

    const payment = await getPayment(paymentId);
    expect(payment.status).toBe(PaymentStatus.FAILED);
    expect(payment.reason).toContain('PG 설정 누락');
  });

  it('PG 즉시 응답이 승인이어도 결제는 REQUESTED로 남는다(접수로 취급)', async () => {
    ctx.pgStub.respondWith({
      result: 'APPROVED',
      pgTransactionId: 'PG-APPROVED-1',
    });

    const { paymentId } = await requestPayment();

    const payment = await getPayment(paymentId);
    expect(payment.status).toBe(PaymentStatus.REQUESTED);
    expect(payment.pgTransactionId).toBe('PG-APPROVED-1');
  });

  it('접수 응답에 PG 거래 ID가 있으면 기록하고, 없으면 비워 둔다', async () => {
    ctx.pgStub.respondWith(
      { result: 'ACCEPTED', pgTransactionId: 'PG-ACCEPTED-1' },
      { result: 'ACCEPTED' },
    );

    const withId = await requestPayment();
    const withoutId = await requestPayment();

    expect((await getPayment(withId.paymentId)).pgTransactionId).toBe(
      'PG-ACCEPTED-1',
    );
    expect((await getPayment(withoutId.paymentId)).pgTransactionId).toBeNull();
  });

  it.each([
    ['고정석', 'orderWithFixedSeat'],
    ['자유석', 'orderWithFreeSeat'],
  ] as const)(
    '같은 %s 주문에 결제 요청 두 건이 동시에 오면 하나만 성공하고 유효 결제는 1건이다 (P-INV-01)',
    async (_seat, createOrder) => {
      const { orderId } = await ctx[createOrder]();

      const responses = await postPaymentTwiceAtOnce(ctx, orderId);

      expect(responses.map((response) => response.status).sort()).toEqual([
        201, 409,
      ]);
      expect(
        responses.find((response) => response.status === 409)?.body.error.code,
      ).toBe('DuplicatePaymentRequestError');
      const payments = await ctx.prisma.payment.findMany({
        where: { orderId },
      });
      expect(payments.map((payment) => payment.status)).toEqual([
        PaymentStatus.REQUESTED,
      ]);
      expect(ctx.pgStub.approvalCalls).toHaveLength(1);
    },
  );

  it('다른 트랜잭션이 선점을 해제하는 중이면 해제 결과를 기다렸다가 409로 거부한다', async () => {
    const { orderId } = await ctx.orderWithFixedSeat();
    const holdOfOrder = { orderItem: { orderId } };

    const requests = await withRowLock(
      ctx.prisma,
      (tx) =>
        tx.seatAssignment.updateMany({
          where: holdOfOrder,
          data: {
            status: SeatAssignmentStatus.RELEASED,
            releasedAt: new Date(),
            releaseReason: SeatReleaseReason.HOLD_EXPIRED,
          },
        }),
      async (tx) => {
        const inFlight = postPayment(ctx, orderId);
        await waitForLockWaiters(tx, 1);
        return { inFlight };
      },
    );
    const response = await requests.inFlight;

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SeatHoldExpiredError');
    expect(await ctx.prisma.payment.count({ where: { orderId } })).toBe(0);
  });

  it('선점 유효시간이 지난 주문의 결제 요청은 409이고, 만료된 선점은 해제된 상태로 저장된다', async () => {
    const { orderId } = await ctx.orderWithFixedSeat();
    await expireHolds(orderId);

    const response = await postPayment(ctx, orderId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SeatHoldExpiredError');
    expect(await findHold(orderId)).toMatchObject({
      status: SeatAssignmentStatus.RELEASED,
      releaseReason: SeatReleaseReason.HOLD_EXPIRED,
    });
    expect(await ctx.prisma.payment.count({ where: { orderId } })).toBe(0);
  });

  it('선점이 이미 해제된 주문의 결제 요청은 409다', async () => {
    const { orderId } = await ctx.orderWithFixedSeat();
    await request(ctx.server)
      .patch(`/orders/${orderId}/cancel`)
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .expect(200);

    const response = await postPayment(ctx, orderId);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SeatHoldExpiredError');
  });

  it('앞 결제가 FAILED가 된 뒤에는 같은 주문으로 다시 결제를 요청할 수 있다', async () => {
    ctx.pgStub.respondWith({ result: 'REJECTED', reason: '카드 한도 초과' });
    const { orderId } = await ctx.orderWithFixedSeat();
    const first = await postPayment(ctx, orderId);
    expect((await getPayment(first.body.data.paymentId as string)).status).toBe(
      PaymentStatus.FAILED,
    );

    const second = await postPayment(ctx, orderId);

    expect(second.status).toBe(201);
    expect(
      (await getPayment(second.body.data.paymentId as string)).status,
    ).toBe(PaymentStatus.REQUESTED);
  });

  it('주문자가 아닌 사람의 결제 요청은 403이고 만료된 선점도 바꾸지 않는다', async () => {
    const { orderId } = await ctx.orderWithFixedSeat();
    await expireHolds(orderId);

    const response = await request(ctx.server)
      .post('/payments')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .send({ orderId, userId: randomUUID() });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('PaymentRequesterMismatchError');
    expect((await findHold(orderId)).status).toBe(SeatAssignmentStatus.HELD);
  });

  it('선점이 여러 개면 id 오름차순으로 잠근다', async () => {
    const { orderId } = await ctx.orderWithFixedSeat({ seatCount: 2 });
    // 저장 순서와 주문 항목 순서를 모두 id 순서와 반대로 만들어, 정렬이 없으면 last를 먼저 잠그게 한다
    const holds = await ctx.prisma.seatAssignment.findMany({
      where: { orderItem: { orderId } },
      orderBy: { orderItemId: 'asc' },
    });
    const last = `f${holds[0].id.slice(1)}`;
    const first = `0${holds[1].id.slice(1)}`;
    await ctx.prisma.seatAssignment.update({
      where: { id: holds[0].id },
      data: { id: last },
    });
    await ctx.prisma.seatAssignment.update({
      where: { id: holds[1].id },
      data: { id: first },
    });

    const requests = await withRowLock(
      ctx.prisma,
      (tx) =>
        tx.$queryRaw`SELECT id FROM seat_assignments WHERE id = ${first} FOR UPDATE`,
      async (tx) => {
        const inFlight = postPayment(ctx, orderId);
        await waitForLockWaiters(tx, 1);
        const unlocked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM seat_assignments WHERE id = ${last} FOR UPDATE SKIP LOCKED`;
        return { inFlight, unlocked };
      },
    );

    expect(requests.unlocked).toEqual([{ id: last }]);
    expect((await requests.inFlight).status).toBe(201);
  });
});

describe('DB 세션의 기본 격리 수준이 REPEATABLE READ일 때 결제 요청 (E2E)', () => {
  let ctx: PaymentTestContext;

  beforeAll(async () => {
    const originalUrl = process.env.DATABASE_URL!;
    const url = new URL(originalUrl);
    url.searchParams.set(
      'options',
      '-c default_transaction_isolation=repeatable\\ read',
    );
    process.env.DATABASE_URL = url.toString();
    try {
      ctx = await createPaymentTestContext({ label: 'request-isolation' });
    } finally {
      process.env.DATABASE_URL = originalUrl;
    }
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('같은 주문에 동시에 온 결제 요청 두 건 중 하나만 성공한다', async () => {
    const [{ level }] = await ctx.prisma.$queryRaw<{ level: string }[]>`
      SELECT current_setting('default_transaction_isolation') AS level`;
    expect(level).toBe('repeatable read');
    const { orderId } = await ctx.orderWithFixedSeat();

    const responses = await postPaymentTwiceAtOnce(ctx, orderId);

    expect(responses.map((response) => response.status).sort()).toEqual([
      201, 409,
    ]);
    expect(
      responses.find((response) => response.status === 409)?.body.error.code,
    ).toBe('DuplicatePaymentRequestError');
  });
});
