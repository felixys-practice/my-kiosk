import { Inject, Injectable } from '@nestjs/common';
import { PaymentRepository } from './payment.repository';
import { PgPayload, PeriodPaymentData, TimePaymentData } from './payment.types';
import {
  DuplicatePaymentRequestError,
  PaymentAlreadyClosedError,
  PaymentNotFoundError,
  PaymentRequesterMismatchError,
} from './errors';
import { OrderItemRepository } from 'src/order-item/order-item.repository';
import { addDays } from 'date-fns';
import {
  PaymentStatus,
  Prisma,
  SeatReleaseReason,
  SeatType,
  TicketStatus,
  VanType,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { SeatHoldExpiredError } from 'src/seat-assignment/errors/seat-hold-expired.error';
import { SeatAssignmentService } from 'src/seat-assignment/seat-assignment.service';
import { TransactionLoggerService } from 'src/logger/transaction-logger.service';
import { RefundSystemService } from 'src/refund/refund-system.service';
import { RefundStorageUnavailableError } from 'src/refund/errors';
import { isDomainError } from 'src/common/errors';
import type { PendingSend } from 'src/refund/refund-acceptance.service';
import { PrismaService, TransactionClient } from 'src/prisma/prisma.service';
import {
  PAYMENT_PG_GATEWAY,
  type PaymentApprovalResult,
  type PaymentPgGateway,
} from 'src/pg/payment-pg.gateway';

@Injectable()
export class PaymentService {
  constructor(
    private readonly paymentRepository: PaymentRepository,
    private readonly orderItemRepository: OrderItemRepository,
    private readonly prisma: PrismaService,
    private readonly seatAssignmentService: SeatAssignmentService,
    private readonly transactionLogger: TransactionLoggerService,
    private readonly refundSystemService: RefundSystemService,
    @Inject(PAYMENT_PG_GATEWAY)
    private readonly paymentPgGateway: PaymentPgGateway,
  ) {}

  // 조회
  async getPayment(id: string) {
    return await this.paymentRepository.getPaymentById(id);
  }

  /**
   * 결제를 요청한다(VAN 승인 요청)
   * - 결재 요청
   * @param orderId 주문 ID
   * @param requesterId 결제를 요청한 고객 ID(주문자와 같아야 한다)
   * @returns 생성한 결제 ID
   * @throws PaymentRequesterMismatchError 요청자가 주문자가 아닐 때
   * @throws SeatHoldExpiredError 고정석 선점이 만료·해제됐을 때
   * @throws DuplicatePaymentRequestError 주문에 유효 결제가 있을 때
   */
  async requestPayment(orderId: string, requesterId: string) {
    const payment = await this.createRequestedPayment(orderId, requesterId);

    const approval = await this.paymentPgGateway.requestApproval({
      paymentId: payment.id,
      amount: payment.amount,
    });
    await this.applyApprovalResponse(approval, {
      paymentId: payment.id,
      orderId,
      userId: requesterId,
    });
    return { paymentId: payment.id };
  }

  /**
   * 주문 행과 선점 행을 잠그고 검사를 통과한 주문의 결제를 만든다 (결제 설계 5-1, 5-3)
   * @param orderId 주문 ID
   * @param requesterId 결제를 요청한 고객 ID
   * @returns 커밋된 결제
   */
  private async createRequestedPayment(orderId: string, requesterId: string) {
    const payment = await this.prisma.executeTransaction(
      async (tx) => {
        const ordererId = await this.paymentRepository.getOrdererId(
          orderId,
          tx,
        );
        if (ordererId !== requesterId) {
          throw new PaymentRequesterMismatchError(orderId);
        }

        const order = await this.paymentRepository.lockOrder(orderId, tx);

        const now = new Date();
        const hasEndedHold = await this.checkOrderHoldsAndReleaseExpired(
          orderId,
          now,
          tx,
        );
        // 여기서 예외를 던지면 만료된 선점의 해제도 롤백되므로, 커밋한 뒤에 거부한다
        if (hasEndedHold) return undefined;

        if (await this.paymentRepository.hasEffectivePayment(orderId, tx)) {
          throw new DuplicatePaymentRequestError(orderId);
        }

        return this.paymentRepository.createPayment(
          {
            orderId,
            amount: order.totalAmount,
            van: VanType.KCP,
            requestedAt: now,
          },
          tx,
        );
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );

    if (!payment) throw new SeatHoldExpiredError();
    return payment;
  }

  /**
   * PG 승인 요청의 즉시 응답을 결제에 반영한다 (결제 설계 5-1 표)
   * - 접수·승인: 상태는 그대로 두고 PG 거래 ID가 있으면 기록한다. 종결은 콜백과 대사가 한다
   * - 접수·승인인데 PG 거래 ID가 없음: PG가 이미 요청을 받았으므로 실패로 바꾸지 않고 경고만 남긴다
   * - 즉시 거절·보내기 전 실패: T2
   * - 결과 불명: 결제를 바꾸지 않고 사유만 경고로 남긴다 (P-INV-06)
   * @param approval PG 즉시 응답 분류
   * @param context 반영할 결제와 거래 로그에 남길 주문·사용자
   */
  private async applyApprovalResponse(
    approval: PaymentApprovalResult,
    context: { paymentId: string; orderId: string; userId: string },
  ): Promise<void> {
    const { paymentId, orderId, userId } = context;
    switch (approval.result) {
      case 'ACCEPTED':
      case 'APPROVED':
        if (approval.pgTransactionId) {
          await this.paymentRepository.recordPgTransactionId(
            paymentId,
            approval.pgTransactionId,
          );
        } else {
          this.transactionLogger.warnTransaction({
            transactionId: paymentId,
            type: 'PAYMENT',
            userId,
            orderId,
            status: 'PG_TRANSACTION_ID_MISSING',
            metadata: { pgResult: approval.result },
          });
        }
        return;
      case 'REJECTED':
      case 'NOT_SENT':
        await this.paymentRepository.failRequestedPayment(
          paymentId,
          approval.reason,
        );
        return;
      case 'UNKNOWN':
        this.transactionLogger.warnTransaction({
          transactionId: paymentId,
          type: 'PAYMENT',
          userId,
          orderId,
          status: 'PG_RESULT_UNKNOWN',
          metadata: { reason: approval.reason },
        });
        return;
    }
  }

  /**
   * PG 결제 결과 콜백을 처리한다
   * - 승인 실패·금액 불일치면 결제를 실패로 바꾸고 고정석 선점을 해제한다
   * - 승인 성공이면 이용권을 발급하고 고정석 배정을 확정한다
   * @param payload PG 콜백 내용
   * @returns 없음
   * @throws PaymentNotFoundError 결제가 없을 때
   * @throws PaymentAlreadyClosedError 종결된 결제에 승인 성공이 왔을 때
   * @throws RefundStorageUnavailableError 저장이 실패했을 때(503, PG가 다시 보낸다)
   */
  async callbackPayment(payload: PgPayload): Promise<void> {
    try {
      await this.handleCallback(payload);
    } catch (error) {
      // 대상·상태 오류(도메인 오류)는 그대로, 그 밖의 저장 실패는 PG가 다시 보내도록 503으로 바꾼다(환불 명세 API 계약 §7)
      if (isDomainError(error)) throw error;
      throw new RefundStorageUnavailableError(error);
    }
  }

  /**
   * PG 결제 결과 콜백 처리 본문
   * @param payload PG 콜백 내용
   */
  private async handleCallback(payload: PgPayload): Promise<void> {
    const payment = await this.paymentRepository.getPaymentByPgTransactionId(
      payload.pgTransactionId,
    );

    if (!payment) {
      throw new PaymentNotFoundError(payload.pgTransactionId);
    }

    // 이미 완결된 결재인지 확인
    if (payment.status === 'SUCCESS') {
      return;
    } else if (payment.status === 'CANCELLED' || payment.status === 'FAILED') {
      // 이미 반영한 승인 금액 불일치 사건이 다시 오면 수신 확인만 한다(같은 승인 사건은 한 번만 반영, API 계약 §7)
      if (
        payload.success &&
        payment.status === 'FAILED' &&
        payment.approvedAmount === payload.amount
      ) {
        return;
      }
      if (payload.success) {
        throw new PaymentAlreadyClosedError(payment.id, payment.status);
      }
      // 종결 상태인 결제의 재처리 방지(updatedAt이나 실패 이유 변경 방지)
      return;
    }

    // 결재 실패 수신 처리 - 결제 실패와 좌석 선점 해제를 한 트랜잭션으로 처리한다
    if (!payload.success) {
      await this.failPaymentAndReleaseHolds(
        payment.id,
        payment.order.id,
        payload.reason ?? '알수없는 실패 응답',
      );
      return;
    }

    // 결재 금액 다름 - 결제 실패·좌석 선점 해제·승인액 전액 자동 취소 환불을 함께 저장한다. 콜백은 수신 확인으로 끝낸다(API 계약 §7)
    if (payload.amount !== payment.amount) {
      await this.failMismatchAndStartRefund(
        payment.id,
        payment.order.id,
        payment.order.userId,
        payload.amount,
      );
      return;
    }

    /** 승인 처리 */
    // payment 승인 상태 업데이트 + 티켓 생성
    await this.successPayment(
      payment.id,
      payment.order.id,
      payment.order.userId,
    );
  }

  /**
   * 이 주문이 잡아 둔 고정석 선점이 아직 점유 중인지 잠그고 확인한다
   * - 다른 주문의 선점은 확인하지 않는다(좌석이 비어 있는지는 주문 생성 때 확인한다)
   * - 확인하다가 발견한 만료된 선점은 HOLD_EXPIRED로 해제한다
   * @param orderId 주문 ID
   * @param now 만료 판정 기준 시각
   * @param tx 결제 요청 트랜잭션
   * @returns 점유 중인 선점이 없는 고정석 항목이 있어 결제를 진행할 수 없으면 true(만료·해제·기록 없음·이미 활성화)
   */
  private async checkOrderHoldsAndReleaseExpired(
    orderId: string,
    now: Date,
    tx: TransactionClient,
  ): Promise<boolean> {
    const orderItems = await this.orderItemRepository.getOrderItem(orderId, tx);
    const fixedItemIds = orderItems
      .filter((item) => item.seatType === SeatType.FIXED)
      .map((item) => item.id);
    if (fixedItemIds.length === 0) return false;

    const endedItemIds =
      await this.seatAssignmentService.checkHoldsAndReleaseExpired(
        fixedItemIds,
        now,
        tx,
      );
    return endedItemIds.length > 0;
  }

  /**
   * 결제를 실패로 바꾸고 주문 항목의 좌석 선점을 해제한다
   * @param paymentId 결제 ID
   * @param orderId 주문 ID
   * @param reason 실패 사유
   * @returns 없음
   */
  private async failPaymentAndReleaseHolds(
    paymentId: string,
    orderId: string,
    reason: string,
  ): Promise<void> {
    // 주문 항목 조회
    const orderItems = await this.orderItemRepository.getOrderItem(orderId);

    await this.prisma.executeTransaction(async (tx) => {
      // 결제 실패 기록
      await this.paymentRepository.failedPayment(paymentId, reason, tx);

      // 선점 해제(이미 해제됐으면 그대로 성공, 멱등)
      await this.seatAssignmentService.releaseByOrderItems(
        orderItems.map((item) => item.id),
        SeatReleaseReason.PAYMENT_FAILED,
        new Date(),
        tx,
      );
    });
  }

  /**
   * 승인 금액 불일치 결제를 실패로 바꾸고 PG가 승인한 금액 전액의 자동 취소 환불을 시작한다 (US6, FR-030)
   * - 결제 실패·실제 승인액 보존·좌석 선점 해제·결제 전체 대상 시스템 환불 확정을 한 트랜잭션으로 저장한다
   * - 이용권은 발행하지 않는다. PG 취소는 커밋 뒤 보낸다
   * @param paymentId 결제 ID
   * @param orderId 주문 ID
   * @param userId 주문자 ID(거래 로그용)
   * @param approvedAmount PG가 승인했다고 알린 금액
   */
  private async failMismatchAndStartRefund(
    paymentId: string,
    orderId: string,
    userId: string,
    approvedAmount: number,
  ): Promise<void> {
    const orderItems = await this.orderItemRepository.getOrderItem(orderId);
    const now = new Date();

    const pending = await this.prisma.executeTransaction(async (tx) => {
      // 같은 승인 사건의 동시 콜백은 결제 잠금 뒤 다시 읽은 상태로 한 번만 반영한다
      const locked = await this.paymentRepository.lockForApproval(
        paymentId,
        tx,
      );
      if (locked.status !== PaymentStatus.REQUESTED) return undefined;

      // 결제 실패와 실제 승인액(요청액은 그대로)
      await this.paymentRepository.failApprovalMismatch(
        paymentId,
        approvedAmount,
        `결재 금액이 일치하지 않습니다: (승인금액:${approvedAmount})`,
        tx,
      );
      // 좌석 선점 해제(이미 해제됐으면 그대로 성공, 멱등)
      await this.seatAssignmentService.releaseByOrderItems(
        orderItems.map((item) => item.id),
        SeatReleaseReason.PAYMENT_FAILED,
        now,
        tx,
      );
      // 승인액 전액의 결제 전체 대상 시스템 환불과 최초 PG 취소 요청
      return this.refundSystemService.acceptPaymentMismatch(tx, {
        paymentId,
        approvedAmount,
        now,
      });
    });

    // PG 취소는 커밋 뒤 보낸다
    if (pending) {
      await this.sendSystemRefund(pending, { paymentId, orderId, userId });
    }
  }

  /**
   * 커밋된 시스템 자동 취소 환불의 최초 PG 취소 요청을 보낸다
   * - 결제 처리는 이미 확정됐으므로 전송 오류가 나도 콜백은 성공으로 끝내고 거래 로그로 남긴다.
   *   저장한 전송 기록·담당 기한으로 자동 조회가 이어받는다
   * @param pending 보낼 PG 취소 요청
   * @param context 거래 로그에 남길 결제·주문·사용자
   */
  private async sendSystemRefund(
    pending: PendingSend,
    context: { paymentId: string; orderId: string; userId: string },
  ): Promise<void> {
    try {
      await this.refundSystemService.sendAfterCommit(pending);
    } catch (error) {
      this.transactionLogger.logTransaction({
        transactionId: context.paymentId,
        type: 'REFUND',
        userId: context.userId,
        orderId: context.orderId,
        status: 'SYSTEM_REFUND_REQUEST_FAILED',
        metadata: {
          paymentCancelId: pending.paymentCancelId,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  /**
   * 결제 승인을 확정하고 이용권을 발급한다
   * - 결재 승인 처리
   * - 같은 트랜잭션에서 고정석 배정을 확정하고, 확정하지 못한 이용권은 커밋 후 자동 환불한다(research R12-A)
   * @param paymentId 결제 ID
   * @param orderId 주문 ID
   * @param userId 이용권 소유자(주문자) ID
   * @returns 없음
   */
  private async successPayment(
    paymentId: string,
    orderId: string,
    userId: string,
  ) {
    const orderItems = await this.orderItemRepository.getOrderItem(orderId);

    if (orderItems.length === 0) {
      throw new Error('');
    }

    const now = new Date();
    const newTicketsData: (TimePaymentData | PeriodPaymentData)[] =
      orderItems.map((orderItem) => {
        if (orderItem.ticketType === 'TIME') {
          return {
            id: randomUUID(),
            userId,
            type: orderItem.ticketType,
            status: TicketStatus.UNUSED,
            orderItemId: orderItem.id,
            seatType: orderItem.seatType,
            purchasedMinutes: orderItem.purchasedMinutes!, // 구매 시간
            remainingMinutes: orderItem.purchasedMinutes!, //
            minuteExpireDeadline: addDays(now, orderItem.usableDays),
          };
        } else {
          return {
            id: randomUUID(),
            userId,
            type: orderItem.ticketType,
            status: TicketStatus.UNUSED,
            orderItemId: orderItem.id,
            seatType: orderItem.seatType,
            purchasedDurationDays: orderItem.purchasedDurationDays!,
            activationDeadline: addDays(now, orderItem.usableDays),
          };
        }
      });

    // 결제 승인·이용권 생성·고정석 배정 확정과, 좌석을 줄 수 없는 이용권의 자동 취소 환불 확정을 한 트랜잭션으로 처리한다
    const pendingRefunds = await this.prisma.executeTransaction(async (tx) => {
      await this.paymentRepository.approvePayment(paymentId, now, tx);
      await this.paymentRepository.createTickets(paymentId, newTicketsData, tx);

      // 고정석 주문 항목의 선점을 발급한 이용권에 확정한다
      const pendings: PendingSend[] = [];
      for (const orderItem of orderItems) {
        if (orderItem.seatType !== SeatType.FIXED) continue;
        const ticket = newTicketsData.find(
          (data) => data.orderItemId === orderItem.id,
        )!;
        const activated = await this.seatAssignmentService.activateByOrderItem(
          orderItem.id,
          ticket.id,
          now,
          tx,
        );
        if (activated) continue;
        // 좌석이 다른 이용권에 넘어가 확정하지 못한 이용권은 상품 대상 시스템 환불로 확정한다(API 계약 §7)
        const pending =
          await this.refundSystemService.acceptSeatAssignmentFailure(tx, {
            paymentId,
            orderItemId: orderItem.id,
            ticketId: ticket.id,
            now,
          });
        if (pending) pendings.push(pending);
      }
      return pendings;
    });

    // PG 취소는 커밋 뒤 보낸다
    for (const pending of pendingRefunds) {
      await this.sendSystemRefund(pending, { paymentId, orderId, userId });
    }
  }
}
