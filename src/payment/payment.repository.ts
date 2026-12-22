import { Injectable } from '@nestjs/common';
import { PaymentStatus, PaymentType, Prisma, VanType } from '@prisma/client';
import { PrismaService, TransactionClient } from 'src/prisma/prisma.service';
import {
  DuplicatePaymentRequestError,
  PaymentRequesterMismatchError,
} from './errors';
import { PeriodPaymentData, TimePaymentData } from './payment.types';
import { PaymentUpdateError } from './errors/payment-update.error';

@Injectable()
export class PaymentRepository {
  constructor(private readonly prisma: PrismaService) {}

  async createPayment(
    orderId: string,
    requesterId: string,
    van: VanType,
    now: Date,
  ) {
    return this.prisma.executeTransaction(async (tx) => {
      // 주문 정보 가져오기
      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { totalAmount: true, userId: true },
      });

      // 주문자와 요청자 아이디가 같은지 확인
      if (order.userId !== requesterId) {
        throw new PaymentRequesterMismatchError(orderId);
      }

      // 이중 결재 요청 제한
      const payment = await tx.payment.findMany({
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
        orderBy: { updatedAt: 'desc' },
      });

      if (payment.length > 0) {
        throw new DuplicatePaymentRequestError(orderId);
      }

      return await tx.payment.create({
        data: {
          type: PaymentType.CARD,
          status: PaymentStatus.REQUESTED,
          amount: order.totalAmount,
          orderId,
          van,
          requestedAt: now,
        },
      });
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
