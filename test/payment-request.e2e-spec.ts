/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import request from 'supertest';
import { PaymentStatus } from '@prisma/client';
import {
  createPaymentTestContext,
  PaymentTestContext,
} from './helpers/payment-test-context';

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

    const { body: payment } = await request(ctx.server)
      .get(`/payments/${paymentId}`)
      .set('Authorization', `Bearer ${ctx.customer.token}`)
      .expect(200);
    expect(payment.data.status).toBe(PaymentStatus.REQUESTED);
  });
});
