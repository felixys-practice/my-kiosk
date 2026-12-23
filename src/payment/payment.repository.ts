import { Injectable } from '@nestjs/common';
import { PaymentStatus, PaymentType, Prisma, VanType } from '@prisma/client';
import { PrismaService, TransactionClient } from 'src/prisma/prisma.service';
import { PeriodPaymentData, TimePaymentData } from './payment.types';
import { PaymentUpdateError } from './errors/payment-update.error';

@Injectable()
export class PaymentRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 주문을 만든 고객의 ID를 조회한다
   * @param orderId 주문 ID
   * @param tx 결제 요청 트랜잭션
   * @returns 주문자 ID
   */
  async getOrdererId(orderId: string, tx: TransactionClient): Promise<string> {
    const { userId } = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { userId: true },
    });
    return userId;
  }

  /**
   * 주문 행을 잠그고 결제할 금액을 읽는다
   * @param orderId 주문 ID
   * @param tx 결제 요청 트랜잭션
   * @returns 주문의 실결제 금액
   */
  async lockOrder(
    orderId: string,
    tx: TransactionClient,
  ): Promise<{ totalAmount: number }> {
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { totalAmount: true },
    });
  }

  /**
   * 주문에 유효 결제(종결되지 않았거나 성공한 결제)가 있는지 확인한다
   * @param orderId 주문 ID
   * @param tx 결제 요청 트랜잭션
   * @returns 유효 결제가 있으면 true
   */
  async hasEffectivePayment(
    orderId: string,
    tx: TransactionClient,
  ): Promise<boolean> {
    const payment = await tx.payment.findFirst({
      where: {
        orderId,
        status: {
          in: [
            PaymentStatus.PENDING,
            PaymentStatus.REQUESTED,
            PaymentStatus.SUCCESS,
          ],
        },
      },
      select: { id: true },
    });
    return payment !== null;
  }

  /**
   * 승인 요청 중(REQUESTED)인 카드 결제를 만든다
   * @param data 주문 ID·결제 금액·VAN·요청 시각
   * @param tx 결제 요청 트랜잭션
   * @returns 만든 결제
   */
  async createPayment(
    data: { orderId: string; amount: number; van: VanType; requestedAt: Date },
    tx: TransactionClient,
  ) {
    return tx.payment.create({
      data: {
        ...data,
        type: PaymentType.CARD,
        status: PaymentStatus.REQUESTED,
      },
    });
  }

  /**
   * PG가 접수 응답에 준 PG 거래 ID를 기록한다
   * @param paymentId 결제 ID
   * @param pgTransactionId PG 거래 ID
   */
  async recordPgTransactionId(
    paymentId: string,
    pgTransactionId: string,
  ): Promise<void> {
    await this.prisma.payment.update({
      where: { id: paymentId },
      data: { pgTransactionId },
    });
  }

  /**
   * 승인 요청 중(REQUESTED)인 결제만 실패(FAILED)로 바꾼다 (T2)
   * - 그사이 콜백이 먼저 종결했으면 아무것도 바꾸지 않는다 (P-INV-03)
   * @param paymentId 결제 ID
   * @param reason 실패 사유
   */
  async failRequestedPayment(paymentId: string, reason: string): Promise<void> {
    await this.prisma.payment.updateMany({
      where: { id: paymentId, status: PaymentStatus.REQUESTED },
      data: { status: PaymentStatus.FAILED, reason },
    });
  }

  /**
   * 결제를 실패(FAILED) 상태로 바꾼다
   * @param paymentId 결제 ID
   * @param reason 실패 사유
   * @param tx 트랜잭션 클라이언트(없으면 기본 클라이언트)
   * @returns 갱신한 결제
   */
  async failedPayment(
    paymentId: string,
    reason: string,
    tx?: TransactionClient,
  ) {
    return await (tx ?? this.prisma).payment.update({
      where: { id: paymentId },
      data: { status: PaymentStatus.FAILED, reason },
    });
  }

  /**
   * 승인 요청 중(REQUESTED)인 결제를 승인(SUCCESS) 상태로 바꾼다
   * @param paymentId 결제 ID
   * @param now 승인 시각
   * @param tx 트랜잭션 클라이언트
   * @returns 없음
   * @throws PaymentUpdateError 승인 요청 중인 결제가 아닐 때
   */
  async approvePayment(
    paymentId: string,
    now: Date,
    tx: TransactionClient,
  ): Promise<void> {
    try {
      await tx.payment.update({
        where: { id: paymentId, status: PaymentStatus.REQUESTED },
        data: { status: PaymentStatus.SUCCESS, approvedAt: now },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new PaymentUpdateError(paymentId);
      }
      throw error;
    }
  }

  /**
   * 결제된 주문 항목마다 이용권을 만든다
   * @param paymentId 결제 ID(오류 보고용)
   * @param ticketsData 이용권 생성 데이터
   * @param tx 트랜잭션 클라이언트
   * @returns 없음
   * @throws PaymentUpdateError 일부 이용권이 만들어지지 않았을 때
   */
  async createTickets(
    paymentId: string,
    ticketsData: (TimePaymentData | PeriodPaymentData)[],
    tx: TransactionClient,
  ): Promise<void> {
    const createTickets = await tx.ticket.createMany({
      data: ticketsData,
    });
    if (createTickets.count !== ticketsData.length) {
      throw new PaymentUpdateError(paymentId);
    }
  }

  async updatePayment(
    pgTransactionId: string,
    data: {
      status: PaymentStatus;
      approvedAt?: Date;
      cancelledAt?: Date;
      reason?: string;
    },
  ) {
    await this.prisma.payment.update({
      where: {
        pgTransactionId,
      },
      data,
    });
  }

  async getPaymentById(paymentId: string) {
    return await this.prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
    });
  }

  /**
   * 승인 콜백 처리 트랜잭션에서 결제 행을 잠그고 현재 상태를 다시 읽는다
   * @param paymentId 결제 ID
   * @param tx 콜백 처리 트랜잭션
   * @returns 잠근 뒤의 상태·실제 승인액
   */
  async lockForApproval(
    paymentId: string,
    tx: TransactionClient,
  ): Promise<{ status: PaymentStatus; approvedAmount: number | null }> {
    await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`;
    return tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { status: true, approvedAmount: true },
    });
  }

  /**
   * 승인 금액 불일치 결제를 실패로 바꾸고 PG가 알린 실제 승인액을 보존한다(요청액 amount는 그대로)
   * @param paymentId 결제 ID
   * @param approvedAmount PG가 승인했다고 알린 금액
   * @param reason 실패 사유
   * @param tx 콜백 처리 트랜잭션
   */
  async failApprovalMismatch(
    paymentId: string,
    approvedAmount: number,
    reason: string,
    tx: TransactionClient,
  ): Promise<void> {
    await tx.payment.update({
      where: { id: paymentId },
      data: { status: PaymentStatus.FAILED, approvedAmount, reason },
    });
  }

  async getPaymentByPgTransactionId(pgTransactionId: string) {
    return await this.prisma.payment.findUnique({
      where: { pgTransactionId },
      select: {
        id: true,
        amount: true,
        approvedAmount: true,
        status: true,
        order: {
          select: {
            id: true,
            userId: true,
          },
        },
      },
    });
  }
}
