/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import request from 'supertest';

// 시간 초과 시나리오가 오래 기다리지 않게 PG 응답 제한을 1초로 줄인다. AppModule import 전에 넣어야 설정에 반영된다
const pgTimeoutSeconds = vi.hoisted(() => {
  const seconds = 1;
  process.env.PAYMENT_PG_TIMEOUT_SECONDS = String(seconds);
  return seconds;
});
import { PaymentStatus } from '@prisma/client';
import {
  createPaymentTestContext,
  PaymentTestContext,
} from './helpers/payment-test-context';

/** 결제 조회 응답 중 이 테스트가 보는 필드 */
type PaymentView = {
  status: PaymentStatus;
  reason: string | null;
  pgTransactionId: string | null;
};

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
   * @returns 결제 ID와 주문 금액
   */
  async function requestPayment(): Promise<{
    paymentId: string;
    amount: number;
  }> {
    const { orderId, amount } = await ctx.orderWithFixedSeat();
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

  it('주문자가 결제를 요청하고 PG가 접수를 응답하면 결제 조회 결과가 REQUESTED다', async () => {
    const { orderId, amount } = await ctx.orderWithFixedSeat({ amount: 15000 });

    const { body: requested } = await request(ctx.server)
      .post('/payments')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .send({ orderId, userId: ctx.customer.id })
      .expect(201);
    const paymentId = requested.data.paymentId as string;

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

  it('PG 연결이 거부되면(네트워크 오류) 결제는 REQUESTED로 남는다', async () => {
    ctx.pgStub.failNextWith(
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
        code: 'ECONNREFUSED',
      }),
    );

    const { paymentId } = await requestPayment();

    expect((await getPayment(paymentId)).status).toBe(PaymentStatus.REQUESTED);
  });

  it('PG 응답이 응답 제한 시간을 넘기면 결제는 REQUESTED로 남는다', async () => {
    ctx.pgStub.delayResponses(pgTimeoutSeconds * 1000 + 500);

    const { body } = await request(ctx.server)
      .post('/payments')
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .send({
        orderId: (await ctx.orderWithFixedSeat()).orderId,
        userId: ctx.customer.id,
      })
      .expect(201);

    // 서버는 늦은 응답을 기다리지 않고 결과 불명으로 끝냈다
    expect(
      Date.now() - ctx.pgStub.approvalCalls[0].calledAt.getTime(),
    ).toBeLessThan(pgTimeoutSeconds * 1000 + 500);
    const payment = await getPayment(body.data.paymentId as string);
    expect(payment.status).toBe(PaymentStatus.REQUESTED);
  });

  it('PG 응답을 판단할 수 없으면 결제는 REQUESTED로 남는다', async () => {
    ctx.pgStub.respondWith({
      result: 'UNKNOWN',
      reason: '판단할 수 없는 PG 응답(HTTP 502)',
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
});
