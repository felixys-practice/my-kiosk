/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import request from 'supertest';
import { type App } from 'supertest/types';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { SeatStatus, SeatType, TicketType, UserRole } from '@prisma/client';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/prisma/prisma.service';
import { TransformInterceptor } from '../../src/common/interceptors/transform.interceptor';
import { HttpExceptionFilter } from '../../src/common/filters/http-exception.filter';
import { PAYMENT_PG_GATEWAY } from '../../src/pg/payment-pg.gateway';
import { listenOnLoopback } from './listen-on-loopback';
import { PaymentPgStub } from './payment-pg.stub';

/**
 * 결제 E2E 공용 컨텍스트
 * - seam: HTTP 경계(main.ts와 같은 파이프·인터셉터·필터), PG 스텁, 실제 DB
 * - 결제 PG 게이트웨이는 항상 PaymentPgStub으로 바꾼다
 * - close()는 이 컨텍스트가 만든 사용자·매장의 데이터만 FK 역순으로 지운다
 */

/** 테스트 사용자와 그 사용자의 액세스 토큰 */
export type PaymentTestActor = { id: string; token: string };

/** 결제 요청 직전의 고정석 주문 */
export type FixedSeatOrder = {
  orderId: string;
  seatId: string; // 선점한 고정석 ID(여러 석이면 첫 번째)
  amount: number; // 주문 금액(원)
};

export type PaymentTestContext = {
  app: INestApplication;
  server: App;
  prisma: PrismaService;
  /** 결제 PG 게이트웨이 대역 */
  pgStub: PaymentPgStub;
  /** 주문하고 결제하는 고객 */
  customer: PaymentTestActor;
  /** 고정석 정기권(30일)을 좌석 수만큼 주문해 좌석을 선점한다 */
  orderWithFixedSeat(options?: {
    amount?: number;
    seatCount?: number;
  }): Promise<FixedSeatOrder>;
  /** 자유석 정기권(30일)을 주문한다(선점 없음) */
  orderWithFreeSeat(): Promise<{ orderId: string }>;
  /** 이 컨텍스트가 만든 데이터를 지우고 앱을 닫는다 */
  close(): Promise<void>;
};

/** 기본 상품 가격(원) */
const defaultAmount = 10000;
/** 정기권 이용 기간(일)·사용 가능 기간(일) */
const periodDays = 30;

/**
 * 결제 E2E 컨텍스트를 만든다
 * @param options.label 이메일·매장 이름에 붙여 다른 E2E 파일 데이터와 구분할 이름
 * @returns 앱, PG 대역, 고객, 데이터 생성 함수
 */
export async function createPaymentTestContext(options: {
  label: string;
}): Promise<PaymentTestContext> {
  const pgStub = new PaymentPgStub();
  const moduleFixture = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PAYMENT_PG_GATEWAY)
    .useValue(pgStub)
    .compile();
  const app = moduleFixture.createNestApplication({ rawBody: true });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalInterceptors(new TransformInterceptor());
  app.useGlobalFilters(new HttpExceptionFilter());
  await listenOnLoopback(app);

  const server: App = app.getHttpServer();
  const prisma = app.get(PrismaService);
  const jwtService = app.get(JwtService);

  // 다른 실행·파일과 겹치지 않는 접미사
  const suffix = `${options.label}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const userIds: string[] = [];
  let nextSeatNumber = 1;

  /**
   * 사용자를 만들고 액세스 토큰을 발급한다
   * @param name 이메일에 넣을 구분 이름
   * @param role 사용자 역할
   * @returns 토큰이 포함된 테스트 사용자
   */
  async function createActor(
    name: string,
    role: UserRole,
  ): Promise<PaymentTestActor> {
    const user = await prisma.user.create({
      data: {
        email: `e2e-payment-${name}-${suffix}@test.com`,
        role,
        password: 'hashed',
      },
    });
    userIds.push(user.id);

    // 로그인 API 대신 같은 형식의 토큰을 직접 서명한다
    const token = jwtService.sign({
      sub: user.id,
      email: user.email,
      role,
      type: 'access',
      jti: randomUUID(),
    });
    return { id: user.id, token };
  }

  const customer = await createActor('customer', UserRole.USER);
  const owner = await createActor('owner', UserRole.OWNER);
  const shop = await prisma.shop.create({
    data: { name: `E2E결제-${suffix}` },
  });
  await prisma.shopOwner.create({
    data: { shopId: shop.id, userId: owner.id },
  });

  /**
   * 점주 권한으로 정기권 상품을 등록한다
   * @param seatType 상품 좌석 타입
   * @param amount 상품 가격(원)
   * @returns 상품 ID
   */
  async function createProduct(
    seatType: SeatType,
    amount: number,
  ): Promise<string> {
    const { body } = await request(server)
      .post(`/shops/${shop.id}/products`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({
        type: TicketType.PERIOD,
        name: `E2E결제상품-${randomUUID().slice(0, 8)}`,
        amount,
        usableDays: periodDays,
        purchasedDurationDays: periodDays,
        isActive: true,
        seatType,
      })
      .expect(201);
    return body.data as string;
  }

  /**
   * 고객이 주문한다(고정석 상품이면 주문 생성 시 좌석을 선점한다)
   * @param orderedProducts 상품·수량·고정석 좌석
   * @returns 주문 ID
   */
  async function createOrder(
    orderedProducts: { productId: string; quantity: number; seatId?: string }[],
  ): Promise<string> {
    const { body } = await request(server)
      .post('/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ shopId: shop.id, userId: customer.id, orderedProducts })
      .expect(201);
    return body.data.id as string;
  }

  /**
   * 상품을 등록하고 고정석을 지정해 주문한다
   * @param orderOptions.amount 상품 가격(기본: 10000원)
   * @param orderOptions.seatCount 주문할 고정석 수(기본: 1석)
   * @returns 결제 요청 직전의 주문
   */
  async function orderWithFixedSeat(
    orderOptions: { amount?: number; seatCount?: number } = {},
  ): Promise<FixedSeatOrder> {
    const amount = orderOptions.amount ?? defaultAmount;
    const productId = await createProduct(SeatType.FIXED, amount);

    const seatIds: string[] = [];
    for (let i = 0; i < (orderOptions.seatCount ?? 1); i += 1) {
      const seat = await prisma.seat.create({
        data: {
          number: nextSeatNumber++,
          shopId: shop.id,
          type: SeatType.FIXED,
          status: SeatStatus.AVAILABLE,
        },
      });
      seatIds.push(seat.id);
    }

    const orderId = await createOrder(
      seatIds.map((seatId) => ({ productId, quantity: 1, seatId })),
    );
    return { orderId, seatId: seatIds[0], amount: amount * seatIds.length };
  }

  /**
   * 자유석 상품을 등록하고 주문한다
   * @returns 결제 요청 직전의 주문
   */
  async function orderWithFreeSeat(): Promise<{ orderId: string }> {
    const productId = await createProduct(SeatType.FREE, defaultAmount);
    return { orderId: await createOrder([{ productId, quantity: 1 }]) };
  }

  /**
   * 이 컨텍스트가 만든 데이터를 FK 역순으로 지우고 앱을 닫는다
   */
  async function close(): Promise<void> {
    const byOrderUser = { order: { userId: { in: userIds } } };
    await prisma.seatAssignment.deleteMany({
      where: { seat: { shopId: shop.id } },
    });
    await prisma.ticket.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.payment.deleteMany({ where: byOrderUser });
    await prisma.orderItem.deleteMany({ where: byOrderUser });
    await prisma.order.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.productHistory.deleteMany({
      where: { product: { shopId: shop.id } },
    });
    await prisma.product.deleteMany({ where: { shopId: shop.id } });
    await prisma.seat.deleteMany({ where: { shopId: shop.id } });
    await prisma.shopOwner.deleteMany({ where: { shopId: shop.id } });
    await prisma.shop.delete({ where: { id: shop.id } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });

    await prisma.$disconnect();
    await app.close();
  }

  return {
    app,
    server,
    prisma,
    pgStub,
    customer,
    orderWithFixedSeat,
    orderWithFreeSeat,
    close,
  };
}
