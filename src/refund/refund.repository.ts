import { activePauseWhere } from 'src/ticket/ticket-pause/active-pause';
import { Injectable } from '@nestjs/common';
import {
  RefundPayoutMethod,
  ManualRefundPayoutStatus,
  LedgerStatus,
  PaymentCancelFailureCode,
  PaymentCancelStatus,
  PaymentStatus,
  RefundDecisionStatus,
  RefundPayoutStatus,
  RefundSource,
  RefundTargetKind,
  SeatAssignmentStatus,
  TicketPauseCloseReason,
  TicketStatus,
  UsageSessionStatus,
} from '@prisma/client';
import { CustomerRefundCheckInfo } from './refund-policy';
import { AcceptanceLockTargets } from './refund-locking.repository';
import { PayoutRetryState } from './refund-retry.policy';
import { PrismaService, TransactionClient } from 'src/prisma/prisma.service';

/** 신규 환불 확정에 기록하는 정책 버전 */
export const refundPolicyVersion = 'v0.4';

/** 고객 환불 판정 후보와 잠글 행 */
export type CustomerRefundTarget = {
  customerRefundCheckInfo: CustomerRefundCheckInfo;
  lockTargets: AcceptanceLockTargets;
  paymentId: string;
  orderItemId: string;
  orderId: string; // 원래 주문(원장 기록용)
  shopId: string; // 원래 주문의 매장(원장 기록용)
};

/** PG 결과를 반영할 PG 취소 요청과 그 환불 */
export type PaymentCancelForResult = {
  id: string;
  status: PaymentCancelStatus;
  failureCode: PaymentCancelFailureCode | null;
  failureReason: string | null;
  failedAt: Date | null;
  claimToken: string | null;
  claimUntil: Date | null; // 담당 작업자의 처리 기한
  amount: number; // 이 PG 취소 요청으로 보낼 금액
  resendCount: number; // 백그라운드 자동 재전송 횟수
  inquiryFailureCount: number; // 연속 조회 오류 횟수
  lastSendAttemptAt: Date | null; // 마지막 전송 시도 시각
  lastInquiryAt: Date | null; // 마지막 조회 시작 시각
  actualAmount: number | null; // 성공으로 확정됐으면 PG 실제 취소액
  pgTransactionId: string | null; // 성공으로 확정됐으면 PG 취소 거래 ID
  refund: {
    id: string;
    amount: number; // 확정된 환불 금액(불변)
    paidAmount: number; // 지금까지 실제 지급 합계
    payoutStatus: RefundPayoutStatus;
    reviewRequired: boolean; // 운영자 검토가 끝나지 않았으면 true
    orderItemId: string | null; // 환불 대상 주문 상품(PAYMENT 대상이면 null)
    source: RefundSource; // 고객·매장·시스템 경로(알림 수신 범위를 정한다)
    customerId: string; // 원래 주문한 고객
    approvalTransactionId: string | null; // 원결제 승인 거래 ID(PG 취소 거래 ID와 달라야 한다)
    orderId: string;
    shopId: string;
  };
};

/** 환불 지급 상태 갱신 내용 */
export type RefundPayoutUpdate = {
  paidAmount?: number;
  payoutStatus?: RefundPayoutStatus;
  paidAt?: Date | null;
  reviewRequired?: boolean;
  payoutIssueCode?: string | null;
  payoutIssueReason?: string | null;
};

/** 확정할 환불 내용 */
export type AcceptedRefundInput = {
  paymentId: string;
  orderItemId: string;
  orderId: string;
  shopId: string;
  source: RefundSource;
  amount: number;
  requestedById: string | null; // 실행자, 시스템 자동 취소(SYSTEM)는 null
  now: Date; // 신청·확정·종료·동의 시각
  reason?: string;
  exitConsentedAt?: Date;
  endedSessionId?: string;
  // 양수 환불에 필수인 최초 PG 취소 요청의 담당(전송 직전 기록을 확정과 함께 저장, API 계약 §8)
  sendClaim?: { claimToken: string; claimUntil: Date };
};

/** 개별 확인으로 새 요청을 보낼 수 있는 실패 사유 (API 계약 §8) */
const retryableFailureCodes: readonly PaymentCancelFailureCode[] = [
  PaymentCancelFailureCode.RETRY_EXHAUSTED,
  PaymentCancelFailureCode.SEND_FAILED,
  PaymentCancelFailureCode.PG_REJECTED,
];

/** PG 재시도 판정·저장 대상 */
export type PayoutRetryTarget = {
  state: PayoutRetryState;
  paymentId: string;
  orderItemId: string | null; // 새 요청의 대상 상품(환불과 같음, 결제 전체 대상이면 null)
  nextAttemptNumber: number;
  paymentCancelIds: string[]; // 잠글 PG 취소 요청
  manualRefundPayoutIds: string[]; // 잠글 별도 환불금 지급
};

@Injectable()
export class RefundRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 고객 환불 판정·확정에 필요한 이용권·결제·기존 환불과 잠글 행을 조회한다
   * @param ticketId 이용권 ID
   * @param tx 트랜잭션 클라이언트
   * @returns 판정 후보와 잠글 행, 이용권이 없으면 null
   */
  async findCustomerRefundTarget(
    ticketId: string,
    tx: TransactionClient,
  ): Promise<CustomerRefundTarget | null> {
    const ticket = await tx.ticket.findUnique({
      where: { id: ticketId },
      select: {
        id: true,
        userId: true,
        type: true,
        activatedAt: true,
        activationDeadline: true,
        purchasedMinutes: true,
        remainingMinutes: true,
        minuteExpireDeadline: true,
        usageSessions: {
          where: { status: UsageSessionStatus.ACTIVE },
          select: { id: true },
        },
        ticketPauses: {
          where: activePauseWhere,
          select: { id: true },
        },
        seatAssignments: {
          where: { status: SeatAssignmentStatus.ACTIVE },
          select: { id: true },
        },
        orderItem: {
          select: {
            id: true,
            amount: true,
            refunds: { select: { decisionStatus: true, payoutStatus: true } },
            order: {
              select: {
                id: true,
                shopId: true,
                payments: {
                  select: { id: true, status: true },
                  orderBy: { createdAt: 'desc' },
                },
              },
            },
          },
        },
      },
    });
    if (!ticket) return null;

    // 원래 결제: 성공한 결제가 있으면 그것, 없으면 가장 최근 결제로 상태를 판정한다
    const payments = ticket.orderItem.order.payments;
    const payment =
      payments.find((p) => p.status === PaymentStatus.SUCCESS) ?? payments[0];
    if (!payment) return null;

    return {
      paymentId: payment.id,
      orderItemId: ticket.orderItem.id,
      orderId: ticket.orderItem.order.id,
      shopId: ticket.orderItem.order.shopId,
      lockTargets: {
        paymentId: payment.id,
        ticketId: ticket.id,
        ticketPauseIds: ticket.ticketPauses.map((pause) => pause.id),
        usageSessionIds: ticket.usageSessions.map((session) => session.id),
        seatAssignmentIds: ticket.seatAssignments.map((row) => row.id),
      },
      customerRefundCheckInfo: {
        ownerId: ticket.userId,
        paymentStatus: payment.status,
        paidAmount: ticket.orderItem.amount,
        existingRefunds: ticket.orderItem.refunds,
        ticket: {
          type: ticket.type,
          inUse: ticket.usageSessions.length > 0,
          activatedAt: ticket.activatedAt,
          activationDeadline: ticket.activationDeadline,
          purchasedMinutes: ticket.purchasedMinutes,
          remainingMinutes: ticket.remainingMinutes,
          minuteExpireDeadline: ticket.minuteExpireDeadline,
        },
      },
    };
  }

  /**
   * 환불 확정으로 이용권을 종료(REVOKED)한다. 만료 시각·남은 시간은 바꾸지 않는다
   * @param ticketId 이용권 ID
   * @param now 종료 시각
   * @param tx 트랜잭션 클라이언트
   */
  async terminateTicket(
    ticketId: string,
    now: Date,
    tx: TransactionClient,
  ): Promise<void> {
    // 상태와 종료 시각만 바꾼다(만료 시각·남은 시간을 되돌리거나 늘리지 않는다)
    await tx.ticket.update({
      where: { id: ticketId },
      data: { status: TicketStatus.REVOKED, revokedAt: now },
    });
  }

  /**
   * 진행 중인 정지 기록을 재개 없이 환불 종료 사유로 닫는다
   * @param ticketId 이용권 ID
   * @param now 닫은 시각
   * @param tx 트랜잭션 클라이언트
   */
  async closeOpenPausesForRefund(
    ticketId: string,
    now: Date,
    tx: TransactionClient,
  ): Promise<void> {
    // 재개 없이 닫는다(resumedAt은 그대로 null, 이용 시간을 되돌리지 않는다)
    await tx.ticketPause.updateMany({
      where: { ticketId, ...activePauseWhere },
      data: {
        closedAt: now,
        closeReason: TicketPauseCloseReason.REFUND_TERMINATED,
      },
    });
  }

  /**
   * 확정된 환불과 최초 PG 취소 요청(시도 1, REQUESTED)을 저장한다
   * - 0원이면 PG 취소 요청 없이 지급 완료(PAID)와 0원 원장을 저장한다
   * @param input 환불 내용
   * @param tx 트랜잭션 클라이언트
   * @returns 환불 ID와 PG 취소 요청 ID(0원이면 null)
   */
  async createAcceptedRefund(
    input: AcceptedRefundInput,
    tx: TransactionClient,
  ): Promise<{ refundId: string; paymentCancelId: string | null }> {
    const isZero = input.amount === 0;
    if (input.amount > 0 && !input.sendClaim) {
      throw new Error(
        '양수 환불 생성에는 PG 전송 담당 토큰과 처리 기한이 필요합니다',
      );
    }
    // 업무 확정(Refund). 양수는 최초 PG 취소 요청(시도 1)을 함께, 0원은 PG 요청 없이 지급 완료로 만든다
    const refund = await tx.refund.create({
      data: {
        paymentId: input.paymentId,
        orderItemId: input.orderItemId,
        targetKind: RefundTargetKind.ORDER_ITEM,
        source: input.source,
        decisionStatus: RefundDecisionStatus.ACCEPTED,
        policyVersion: refundPolicyVersion,
        amount: input.amount,
        payoutStatus: isZero
          ? RefundPayoutStatus.PAID
          : RefundPayoutStatus.PENDING,
        paidAt: isZero ? input.now : null,
        requestedAt: input.now,
        acceptedAt: input.now,
        terminatedAt: input.now,
        requestedById: input.requestedById,
        // 이용 종료 동의는 고객·점주 요청에만 있다(시스템 자동 취소는 동의 없이 종료)
        terminationConsentedAt:
          input.source === RefundSource.SYSTEM ? null : input.now,
        exitConsentedAt: input.exitConsentedAt,
        reason: input.reason,
        endedSessionId: input.endedSessionId,
        paymentCancels: isZero
          ? undefined
          : {
              create: {
                paymentId: input.paymentId,
                orderItemId: input.orderItemId,
                attemptNumber: 1,
                amount: input.amount,
                status: PaymentCancelStatus.REQUESTED,
                requestedAt: input.now,
                sendAttemptCount: 1,
                lastSendAttemptAt: input.now,
                claimToken: input.sendClaim!.claimToken,
                claimUntil: input.sendClaim!.claimUntil,
              },
            },
      },
      select: { id: true, paymentCancels: { select: { id: true } } },
    });

    // 0원은 지급 연결 없는 0원 원장 1건을 같은 트랜잭션에 남긴다(data-model §8)
    if (isZero) {
      await tx.ledger.create({
        data: {
          shopId: input.shopId,
          orderId: input.orderId,
          refundId: refund.id,
          amount: 0,
          status: LedgerStatus.RELEASABLE,
        },
      });
    }
    return {
      refundId: refund.id,
      paymentCancelId: refund.paymentCancels[0]?.id ?? null,
    };
  }

  /**
   * PG 결과를 반영할 PG 취소 요청과 그 환불을 조회한다
   * @param paymentCancelId PG 취소 요청 ID
   * @param tx 지급 결과 반영 트랜잭션
   * @returns PG 취소 요청과 환불, 없거나 새 환불에 속하지 않으면 null
   */
  async findPaymentCancelForResult(
    paymentCancelId: string,
    tx: TransactionClient,
  ): Promise<PaymentCancelForResult | null> {
    const storedPaymentCancel = await tx.paymentCancel.findUnique({
      where: { id: paymentCancelId },
      select: {
        id: true,
        status: true,
        failureCode: true,
        failureReason: true,
        failedAt: true,
        claimToken: true,
        claimUntil: true,
        amount: true,
        resendCount: true,
        inquiryFailureCount: true,
        lastSendAttemptAt: true,
        lastInquiryAt: true,
        actualAmount: true,
        pgTransactionId: true,
        refund: {
          select: {
            id: true,
            amount: true,
            paidAmount: true,
            payoutStatus: true,
            reviewRequired: true,
            orderItemId: true,
            source: true,
            payment: {
              select: {
                pgTransactionId: true,
                order: { select: { id: true, shopId: true, userId: true } },
              },
            },
          },
        },
      },
    });
    if (!storedPaymentCancel?.refund) return null;
    return {
      id: storedPaymentCancel.id,
      status: storedPaymentCancel.status,
      failureCode: storedPaymentCancel.failureCode,
      failureReason: storedPaymentCancel.failureReason,
      failedAt: storedPaymentCancel.failedAt,
      claimToken: storedPaymentCancel.claimToken,
      claimUntil: storedPaymentCancel.claimUntil,
      amount: storedPaymentCancel.amount,
      resendCount: storedPaymentCancel.resendCount,
      inquiryFailureCount: storedPaymentCancel.inquiryFailureCount,
      lastSendAttemptAt: storedPaymentCancel.lastSendAttemptAt,
      lastInquiryAt: storedPaymentCancel.lastInquiryAt,
      actualAmount: storedPaymentCancel.actualAmount,
      pgTransactionId: storedPaymentCancel.pgTransactionId,
      refund: {
        id: storedPaymentCancel.refund.id,
        amount: storedPaymentCancel.refund.amount,
        paidAmount: storedPaymentCancel.refund.paidAmount,
        payoutStatus: storedPaymentCancel.refund.payoutStatus,
        reviewRequired: storedPaymentCancel.refund.reviewRequired,
        orderItemId: storedPaymentCancel.refund.orderItemId,
        source: storedPaymentCancel.refund.source,
        customerId: storedPaymentCancel.refund.payment.order.userId,
        approvalTransactionId:
          storedPaymentCancel.refund.payment.pgTransactionId,
        orderId: storedPaymentCancel.refund.payment.order.id,
        shopId: storedPaymentCancel.refund.payment.order.shopId,
      },
    };
  }

  /**
   * 전송 직전에 전송 시도 횟수·시각과 담당을 저장한다 (API 계약 §8)
   * - 이 기록이 커밋된 뒤에만 PG에 보내므로, 전송 중 중단돼도 재기동 후 조회부터 처리할 수 있다
   * @param tx 전송 준비 트랜잭션
   * @param id PG 취소 요청 ID
   * @param claim 담당 토큰·처리 기한·전송 시각
   */
  async markSendStarted(
    tx: TransactionClient,
    id: string,
    claim: { claimToken: string; claimUntil: Date; now: Date },
  ): Promise<void> {
    await tx.paymentCancel.update({
      where: { id },
      data: {
        sendAttemptCount: { increment: 1 },
        lastSendAttemptAt: claim.now,
        claimToken: claim.claimToken,
        claimUntil: claim.claimUntil,
      },
    });
  }

  /**
   * 개별 확인할 환불의 미확정 PG 취소 요청(결과 확인 중·결과 확인 실패) 한 건과 조회 기록을 찾는다
   * @param refundId 환불 ID
   * @returns 가장 최근 미확정 시도, 개별 확인 대상이 아니면 null
   */
  async findPendingPaymentCancelOfRefund(refundId: string): Promise<{
    id: string;
    lastInquiryAt: Date | null;
    lastInquiryError: string | null;
    claimUntil: Date | null;
  } | null> {
    return this.prisma.paymentCancel.findFirst({
      where: {
        refundId,
        status: {
          in: [PaymentCancelStatus.REQUESTED, PaymentCancelStatus.QUERY_FAILED],
        },
        // 개별 PG 조회 대상 환불: 확정·지급 처리 중·PG 방식, 금액 검토 중 아님, 별도 지급 예약 없음(API 계약 §8)
        refund: {
          decisionStatus: RefundDecisionStatus.ACCEPTED,
          payoutStatus: RefundPayoutStatus.PENDING,
          payoutMethod: RefundPayoutMethod.PG,
          reviewRequired: false,
          manualPayouts: {
            none: { status: ManualRefundPayoutStatus.RESERVED },
          },
        },
      },
      orderBy: { attemptNumber: 'desc' },
      select: {
        id: true,
        lastInquiryAt: true,
        lastInquiryError: true,
        claimUntil: true,
      },
    });
  }

  /**
   * 정기 탐색에서 조회할 PG 취소 요청을 찾는다(일정의 원천은 DB의 nextInquiryAt)
   * @param now 탐색 시각
   * @param limit 한 번에 처리할 최대 건수
   * @returns 조회 예정 시각이 지난 미확정 시도 ID(예정 시각 순)
   */
  async findDueInquiries(now: Date, limit: number): Promise<string[]> {
    const due = await this.prisma.paymentCancel.findMany({
      where: {
        status: PaymentCancelStatus.REQUESTED,
        OR: [
          // 조회 예정 시각이 지난 시도
          { nextInquiryAt: { lte: now } },
          // 커밋 뒤 전송 전후에 중단돼 예정 시각 없이 남은 시도: 담당 기한이 지나면 조회부터 한다(API 계약 §8)
          {
            nextInquiryAt: null,
            lastSendAttemptAt: { lte: now },
            OR: [{ claimUntil: null }, { claimUntil: { lte: now } }],
          },
        ],
        // 자동 PG 처리 대상 환불: 확정·지급 처리 중·PG 방식(조치 필요·결과 모순 건은 운영자 목록에서 다룬다)
        // 별도 환불금 지급 예약이 있는 환불은 PG 자동 처리에서 빼고 담당자가 확인한다(API 계약 §8)
        refund: {
          decisionStatus: RefundDecisionStatus.ACCEPTED,
          payoutStatus: RefundPayoutStatus.PENDING,
          payoutMethod: RefundPayoutMethod.PG,
          manualPayouts: {
            none: { status: ManualRefundPayoutStatus.RESERVED },
          },
        },
      },
      orderBy: [{ nextInquiryAt: 'asc' }, { lastSendAttemptAt: 'asc' }],
      take: limit,
      select: { id: true },
    });
    return due.map((paymentCancel) => paymentCancel.id);
  }

  /**
   * 환불 상태 조회 직전에 조회 시작 시각·횟수와 담당을 저장한다 (API 계약 §8)
   * @param tx 조회 준비 트랜잭션
   * @param id PG 취소 요청 ID
   * @param claim 담당 토큰·처리 기한·조회 시각
   */
  async markPgCancelStatusCheckAttempt(
    tx: TransactionClient,
    id: string,
    claim: { claimToken: string; claimUntil: Date; now: Date },
  ): Promise<void> {
    await tx.paymentCancel.update({
      where: { id },
      data: {
        lastInquiryAt: claim.now,
        inquiryCount: { increment: 1 },
        claimToken: claim.claimToken,
        claimUntil: claim.claimUntil,
      },
    });
  }

  /**
   * 맡은 PG 취소 요청을 같은 ID·금액으로 다시 보내기 직전에 재전송 횟수·전송 시도를 저장한다
   * - 담당 토큰이 그대로일 때만 바꾼다
   * @param id PG 취소 요청 ID
   * @param claim 담당 토큰·새 처리 기한·전송 시각
   * @param counter 늘릴 재전송 횟수(자동 resendCount 또는 개별 확인 manualResendCount)
   * @returns 저장했으면 true
   */
  async markResendStarted(
    id: string,
    claim: { claimToken: string; claimUntil: Date; now: Date },
    counter: 'resendCount' | 'manualResendCount',
  ): Promise<boolean> {
    const { count } = await this.prisma.paymentCancel.updateMany({
      where: { id, claimToken: claim.claimToken },
      data: {
        [counter]: { increment: 1 },
        sendAttemptCount: { increment: 1 },
        lastSendAttemptAt: claim.now,
        claimUntil: claim.claimUntil,
      },
    });
    return count === 1;
  }

  /**
   * 결과가 아직 확정되지 않은 조회 뒤 다음 조회를 예약하고 담당을 내려놓는다
   * - 담당 토큰이 그대로일 때만 바꾼다
   * - 일반 조회 일정(REQUESTED)으로 두므로 결과 확인 실패 건이었다면 복귀한다
   * @param id PG 취소 요청 ID
   * @param claimToken 조회를 맡은 담당 토큰
   * @param update 다음 조회 예정 시각과 연속 조회 오류 기록
   */
  async scheduleNextInquiry(
    id: string,
    claimToken: string,
    update: {
      nextInquiryAt: Date;
      inquiryFailureCount: number;
      lastInquiryError: string | null;
    },
  ): Promise<void> {
    await this.prisma.paymentCancel.updateMany({
      where: { id, claimToken },
      data: {
        ...update,
        // 정상 응답을 받은 결과 확인 실패 건도 일반 조회 일정으로 돌아간다
        status: PaymentCancelStatus.REQUESTED,
        queryFailedAt: null,
        claimToken: null,
        claimUntil: null,
      },
    });
  }

  /**
   * 내부 실패 후 PG 처리 중이 확인된 기존 취소 요청의 조회를 재개한다.
   * - 호출자가 같은 트랜잭션에서 담당 토큰·현재 실패 사유·지급 조건을 재검사한 뒤 사용한다.
   * - PG 최종 거절과 구분해 실패 필드를 해제하며 전송·재전송 횟수는 보존한다.
   * @param tx 결과 반영 트랜잭션
   * @param id PG 취소 요청 ID
   * @param nextInquiryAt 다음 PG 상태 조회 시각
   */
  async resumePgCancelStatusInquiry(
    tx: TransactionClient,
    id: string,
    nextInquiryAt: Date,
  ): Promise<void> {
    await tx.paymentCancel.update({
      where: { id },
      data: {
        status: PaymentCancelStatus.REQUESTED,
        failureCode: null,
        failureReason: null,
        failedAt: null,
        queryFailedAt: null,
        nextInquiryAt,
        inquiryFailureCount: 0,
        lastInquiryError: null,
      },
    });
  }

  /**
   * 이미 결과 확인 실패인 PG 취소 요청의 재조회 오류를 기록하고 담당을 내려놓는다
   * - 진입 시각(queryFailedAt)과 상태는 그대로 두고, 다음 확인은 장애 복구 확인이 맡는다
   * @param id PG 취소 요청 ID
   * @param claimToken 조회를 맡은 담당 토큰
   * @param update 연속 오류 횟수·마지막 오류
   */
  async recordRepeatedQueryError(
    id: string,
    claimToken: string,
    update: { inquiryFailureCount: number; lastInquiryError: string },
  ): Promise<void> {
    await this.prisma.paymentCancel.updateMany({
      where: { id, claimToken },
      data: { ...update, claimToken: null, claimUntil: null },
    });
  }

  /**
   * 연속 조회 오류가 한도에 도달한 PG 취소 요청을 결과 확인 실패(QUERY_FAILED)로 바꾼다
   * - 이후 조회는 장애 복구 확인(PROBE/BATCH)이 맡으므로 개별 예정 시각과 담당을 지운다
   * @param tx 결과 반영 트랜잭션
   * @param id PG 취소 요청 ID
   * @param update 연속 오류 횟수·마지막 오류·전환 시각
   */
  async markQueryFailed(
    tx: TransactionClient,
    id: string,
    update: {
      inquiryFailureCount: number;
      lastInquiryError: string;
      now: Date;
    },
  ): Promise<void> {
    await tx.paymentCancel.update({
      where: { id },
      data: {
        status: PaymentCancelStatus.QUERY_FAILED,
        inquiryFailureCount: update.inquiryFailureCount,
        lastInquiryError: update.lastInquiryError,
        queryFailedAt: update.now,
        nextInquiryAt: null,
        claimToken: null,
        claimUntil: null,
      },
    });
  }

  /**
   * 응답이 확정되지 않은 전송 뒤 첫 조회를 예약하고 담당을 내려놓는다
   * - 담당 토큰이 그대로일 때만 바꾼다(그사이 콜백 등이 확정했으면 아무것도 하지 않는다)
   * @param id PG 취소 요청 ID
   * @param claimToken 전송을 맡은 담당 토큰
   * @param nextInquiryAt 첫 조회 예정 시각
   */
  async scheduleInquiryAfterSend(
    id: string,
    claimToken: string,
    nextInquiryAt: Date,
  ): Promise<void> {
    await this.prisma.paymentCancel.updateMany({
      where: { id, claimToken },
      data: {
        nextInquiryAt,
        // PG가 전송을 받았으므로 결과 확인 실패였던 건도 일반 조회 일정으로 돌아간다(연속 오류 초기화)
        status: PaymentCancelStatus.REQUESTED,
        queryFailedAt: null,
        inquiryFailureCount: 0,
        lastInquiryError: null,
        claimToken: null,
        claimUntil: null,
      },
    });
  }

  /**
   * PG 취소 요청이 속한 환불과 원래 주문을 찾는다(거래 로그용)
   * @param paymentCancelId PG 취소 요청 ID
   * @returns 환불·주문 ID
   */
  async findRefundAndOrderIdsByPaymentCancelId(
    paymentCancelId: string,
  ): Promise<{ refundId: string; orderId: string }> {
    const storedPaymentCancel =
      await this.prisma.paymentCancel.findUniqueOrThrow({
        where: { id: paymentCancelId },
        select: {
          refundId: true,
          payment: { select: { orderId: true } },
        },
      });
    return {
      refundId: storedPaymentCancel.refundId,
      orderId: storedPaymentCancel.payment.orderId,
    };
  }

  /**
   * PG 취소 요청이 속한 환불의 현재 지급 상태를 읽는다
   * @param paymentCancelId PG 취소 요청 ID
   * @returns 지급 상태와 조치 사유 코드
   */
  async findPayoutStateByPaymentCancelId(
    paymentCancelId: string,
  ): Promise<{
    payoutStatus: RefundPayoutStatus;
    payoutIssueCode: string | null;
  }> {
    const storedPaymentCancel =
      await this.prisma.paymentCancel.findUniqueOrThrow({
        where: { id: paymentCancelId },
        select: {
          refund: { select: { payoutStatus: true, payoutIssueCode: true } },
        },
      });
    return storedPaymentCancel.refund;
  }

  /**
   * PG 취소 요청을 성공으로 확정하고 실제 취소액을 기록한다
   * @param tx 지급 결과 반영 트랜잭션
   * @param id PG 취소 요청 ID
   * @param result PG 취소 거래 ID·실제 취소액·확정 시각
   */
  async markPaymentCancelSucceeded(
    tx: TransactionClient,
    id: string,
    result: { pgTransactionId: string; actualAmount: number; now: Date },
  ): Promise<void> {
    await tx.paymentCancel.update({
      where: { id },
      data: {
        status: PaymentCancelStatus.SUCCEEDED,
        pgTransactionId: result.pgTransactionId,
        actualAmount: result.actualAmount,
        cancelledAt: result.now,
        failureCode: null,
        failureReason: null,
        failedAt: null,
        nextInquiryAt: null,
        claimToken: null,
        claimUntil: null,
      },
    });
  }

  /**
   * PG 취소 요청을 실패로 확정한다(시도 실패이며 환불 실패·철회가 아니다)
   * - 자동 조회·재전송 대상에서 빠지도록 예정 시각과 담당을 지운다
   * @param tx 지급 결과 반영 트랜잭션
   * @param id PG 취소 요청 ID
   * @param failure 실패 사유 코드·설명·확정 시각
   */
  async markPaymentCancelFailed(
    tx: TransactionClient,
    id: string,
    failure: {
      failureCode: PaymentCancelFailureCode;
      failureReason: string;
      now: Date;
    },
  ): Promise<void> {
    await tx.paymentCancel.update({
      where: { id },
      data: {
        status: PaymentCancelStatus.FAILED,
        failureCode: failure.failureCode,
        failureReason: failure.failureReason,
        failedAt: failure.now,
        nextInquiryAt: null,
        claimToken: null,
        claimUntil: null,
      },
    });
  }

  /**
   * 환불의 지급 합계와 지급 상태를 갱신한다
   * @param tx 지급 결과 반영 트랜잭션
   * @param refundId 환불 ID
   * @param update 새 지급 합계·상태·완료 시각·검토·조치 사유
   */
  async updateRefundPayout(
    tx: TransactionClient,
    refundId: string,
    update: RefundPayoutUpdate,
  ): Promise<void> {
    await tx.refund.update({ where: { id: refundId }, data: update });
  }

  /**
   * 환불이 속한 매장(원래 주문의 매장)을 찾는다
   * @param refundId 환불 ID
   * @returns 매장 ID, 환불이 없으면 null
   */
  async findRefundShopId(refundId: string): Promise<string | null> {
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      select: { payment: { select: { order: { select: { shopId: true } } } } },
    });
    return refund?.payment.order.shopId ?? null;
  }

  /**
   * 결제 전체 대상(PAYMENT) 시스템 환불과 최초 PG 취소 요청을 저장한다(승인 금액 불일치 자동 취소, data-model §1)
   * - 확정·지급 처리 중으로 저장하고, 이용권이 없으므로 이용 종료·동의 시각과 실행자는 없다
   * - 커밋 뒤 바로 보낼 전송 기록(시도 1회·시각·담당)을 함께 저장한다
   * @param tx 결제 콜백 처리 트랜잭션
   * @param input 결제·금액(실제 승인액)·시각·전송 담당
   * @returns 환불·최초 PG 취소 요청 ID
   */
  async createPaymentTargetRefund(
    tx: TransactionClient,
    input: {
      paymentId: string;
      amount: number;
      now: Date;
      sendClaim: { claimToken: string; claimUntil: Date };
    },
  ): Promise<{ refundId: string; paymentCancelId: string }> {
    const refund = await tx.refund.create({
      data: {
        paymentId: input.paymentId,
        orderItemId: null,
        targetKind: RefundTargetKind.PAYMENT,
        source: RefundSource.SYSTEM,
        decisionStatus: RefundDecisionStatus.ACCEPTED,
        policyVersion: refundPolicyVersion,
        amount: input.amount,
        payoutStatus: RefundPayoutStatus.PENDING,
        requestedAt: input.now,
        acceptedAt: input.now,
        paymentCancels: {
          create: {
            paymentId: input.paymentId,
            orderItemId: null,
            attemptNumber: 1,
            amount: input.amount,
            status: PaymentCancelStatus.REQUESTED,
            requestedAt: input.now,
            sendAttemptCount: 1,
            lastSendAttemptAt: input.now,
            claimToken: input.sendClaim.claimToken,
            claimUntil: input.sendClaim.claimUntil,
          },
        },
      },
      select: { id: true, paymentCancels: { select: { id: true } } },
    });
    return {
      refundId: refund.id,
      paymentCancelId: refund.paymentCancels[0].id,
    };
  }

  /**
   * PG 재시도 판정과 새 요청 저장에 쓸 환불의 지급 상태를 읽는다
   * @param refundId 환불 ID
   * @param tx 트랜잭션(잠금 뒤 다시 읽을 때)
   * @returns 판정 상태·잠글 행·새 요청에 쓸 값, 없으면 null
   */
  async findPayoutRetryTarget(
    refundId: string,
    tx: TransactionClient | PrismaService = this.prisma,
  ): Promise<PayoutRetryTarget | null> {
    const refund = await tx.refund.findUnique({
      where: { id: refundId },
      select: {
        id: true,
        paymentId: true,
        orderItemId: true,
        decisionStatus: true,
        payoutStatus: true,
        amount: true,
        paidAmount: true,
        payoutIssueCode: true,
        paymentCancels: {
          orderBy: { attemptNumber: 'asc' },
          select: {
            id: true,
            status: true,
            claimUntil: true,
            attemptNumber: true,
          },
        },
        manualPayouts: { select: { id: true, status: true } },
      },
    });
    if (!refund) return null;
    const latest = refund.paymentCancels.at(-1);
    return {
      state: {
        decisionStatus: refund.decisionStatus,
        payoutStatus: refund.payoutStatus,
        amount: refund.amount,
        paidAmount: refund.paidAmount,
        payoutIssueCode: refund.payoutIssueCode,
        paymentCancels: refund.paymentCancels.map((paymentCancel) => ({
          status: paymentCancel.status,
          claimUntil: paymentCancel.claimUntil,
        })),
        activeManualPayout: refund.manualPayouts.some(
          (payout) => payout.status === ManualRefundPayoutStatus.RESERVED,
        ),
      },
      paymentId: refund.paymentId,
      // 새 요청의 대상 상품은 환불과 같다(결제 전체 대상이면 null, DB 검사 트리거가 일치를 보장)
      orderItemId: refund.orderItemId,
      nextAttemptNumber: (latest?.attemptNumber ?? 0) + 1,
      paymentCancelIds: refund.paymentCancels.map(
        (paymentCancel) => paymentCancel.id,
      ),
      manualRefundPayoutIds: refund.manualPayouts.map((payout) => payout.id),
    };
  }

  /**
   * 개별 확인으로 새 요청을 보낼 수 있는 실패 확정 시도를 찾는다 (API 계약 §8, FR-057)
   * - 환불의 가장 최근 시도가 RETRY_EXHAUSTED·SEND_FAILED·PG_REJECTED로 FAILED이고,
   *   환불이 확정·PG 방식·금액 검토 중 아님일 때만 대상이다(지급액·예약·미확정 지급은 재시도 판정에서 확인)
   * @param refundId 환불 ID
   * @param tx 트랜잭션(잠금 뒤 다시 읽을 때)
   * @returns 실패한 최근 시도의 조회 기록, 대상이 아니면 null
   */
  async findFailedRetryCandidate(
    refundId: string,
    tx: TransactionClient | PrismaService = this.prisma,
  ): Promise<{
    id: string;
    lastInquiryAt: Date | null;
    lastInquiryError: string | null;
    claimUntil: Date | null;
  } | null> {
    const refund = await tx.refund.findFirst({
      where: {
        id: refundId,
        decisionStatus: RefundDecisionStatus.ACCEPTED,
        payoutMethod: RefundPayoutMethod.PG,
        reviewRequired: false,
      },
      select: {
        paymentCancels: {
          orderBy: { attemptNumber: 'desc' },
          take: 1,
          select: {
            id: true,
            status: true,
            failureCode: true,
            lastInquiryAt: true,
            lastInquiryError: true,
            claimUntil: true,
          },
        },
      },
    });
    const latest = refund?.paymentCancels[0];
    if (
      !latest ||
      latest.status !== PaymentCancelStatus.FAILED ||
      latest.failureCode === null ||
      !retryableFailureCodes.includes(latest.failureCode)
    ) {
      return null;
    }
    return {
      id: latest.id,
      lastInquiryAt: latest.lastInquiryAt,
      lastInquiryError: latest.lastInquiryError,
      claimUntil: latest.claimUntil,
    };
  }

  /**
   * 환불의 가장 최근 PG 취소 요청의 조회 기록을 읽는다(개별 확인 응답용)
   * @param refundId 환불 ID
   * @returns 최근 조회 시각·마지막 조회 오류, 요청이 없으면 null
   */
  async findLatestPaymentCancelInquiry(refundId: string): Promise<{
    lastInquiryAt: Date | null;
    lastInquiryError: string | null;
  } | null> {
    return this.prisma.paymentCancel.findFirst({
      where: { refundId },
      orderBy: { attemptNumber: 'desc' },
      select: { lastInquiryAt: true, lastInquiryError: true },
    });
  }

  /**
   * 맡았던 PG 취소 요청의 담당을 내려놓는다(담당 토큰이 같을 때만)
   * @param tx 트랜잭션
   * @param id PG 취소 요청 ID
   * @param claimToken 담당 토큰
   * @param lastInquiryError 이번 조회의 오류(정상 응답이면 null로 지운다, 생략하면 그대로 둔다)
   * @returns 아직 자기 담당이어서 내려놓았으면 true
   */
  async releasePaymentCancelClaim(
    tx: TransactionClient,
    id: string,
    claimToken: string,
    lastInquiryError?: string | null,
  ): Promise<boolean> {
    const { count } = await tx.paymentCancel.updateMany({
      where: { id, claimToken },
      data: { claimToken: null, claimUntil: null, lastInquiryError },
    });
    return count === 1;
  }

  /**
   * 확정된 환불 아래 새 PG 취소 요청을 저장하고 환불을 지급 처리 중(PENDING/PG)으로 되돌린다
   * - 이전 요청의 상태·실패 사유·횟수는 바꾸지 않는다. 자동 재전송 횟수는 0부터 시작한다
   * - 커밋 뒤 바로 보낼 전송 기록(시도 1회·시각·담당)을 함께 저장한다
   * @param tx 재시도 트랜잭션
   * @param input 환불·대상·시도 번호·금액·실행자·사유·시각·전송 담당
   * @returns 새 PG 취소 요청 ID
   */
  async createRetryPaymentCancel(
    tx: TransactionClient,
    input: {
      refundId: string;
      paymentId: string;
      orderItemId: string | null;
      attemptNumber: number;
      amount: number;
      requestedById: string;
      retryReason: string;
      now: Date;
      sendClaim: { claimToken: string; claimUntil: Date };
      lastInquiryAt?: Date | null; // 개별 확인으로 만든 요청은 실패 시도의 조회 시각을 승계한다
    },
  ): Promise<string> {
    const createdPaymentCancel = await tx.paymentCancel.create({
      data: {
        refundId: input.refundId,
        paymentId: input.paymentId,
        orderItemId: input.orderItemId,
        attemptNumber: input.attemptNumber,
        amount: input.amount,
        status: PaymentCancelStatus.REQUESTED,
        requestedAt: input.now,
        requestedById: input.requestedById,
        retryReason: input.retryReason,
        sendAttemptCount: 1,
        lastSendAttemptAt: input.now,
        claimToken: input.sendClaim.claimToken,
        claimUntil: input.sendClaim.claimUntil,
        lastInquiryAt: input.lastInquiryAt,
      },
      select: { id: true },
    });
    await tx.refund.update({
      where: { id: input.refundId },
      data: {
        payoutStatus: RefundPayoutStatus.PENDING,
        payoutMethod: RefundPayoutMethod.PG,
        payoutIssueCode: null,
        payoutIssueReason: null,
      },
    });
    return createdPaymentCancel.id;
  }

  /**
   * 접수 응답을 다시 만들 환불의 저장 상태를 읽는다
   * @param refundId 환불 ID
   * @returns 접수 응답에 담을 값
   */
  async findAcceptanceSnapshot(refundId: string) {
    const refund = await this.prisma.refund.findUniqueOrThrow({
      where: { id: refundId },
      select: {
        decisionStatus: true,
        amount: true,
        payoutStatus: true,
        payoutIssueCode: true,
        acceptedAt: true,
        terminatedAt: true,
        orderItem: { select: { ticket: { select: { id: true } } } },
        paymentCancels: {
          orderBy: { attemptNumber: 'desc' },
          take: 1,
          select: { id: true },
        },
      },
    });
    return {
      decisionStatus: refund.decisionStatus,
      amount: refund.amount,
      payoutStatus: refund.payoutStatus,
      payoutIssueCode: refund.payoutIssueCode,
      acceptedAt: refund.acceptedAt!,
      terminatedAt: refund.terminatedAt!,
      ticketId: refund.orderItem!.ticket!.id,
      paymentCancelId: refund.paymentCancels[0]?.id ?? null,
    };
  }

  /**
   * 개별 확인 응답에 담을 환불의 최신 지급 상태를 읽는다
   * @param refundId 환불 ID
   * @returns 환불 요약
   */
  async findRefundSummary(refundId: string) {
    return this.prisma.refund.findUniqueOrThrow({
      where: { id: refundId },
      select: {
        id: true,
        decisionStatus: true,
        amount: true,
        paidAmount: true,
        payoutStatus: true,
        payoutIssueCode: true,
      },
    });
  }

  /**
   * 사용자가 지금 이 매장의 점주(ShopOwner)인지 확인한다
   * @param shopId 매장 ID
   * @param userId 사용자 ID
   * @returns 현재 점주면 true
   */
  async isCurrentShopOwner(shopId: string, userId: string): Promise<boolean> {
    const owner = await this.prisma.shopOwner.findUnique({
      where: { shopId_userId: { shopId, userId } },
    });
    return owner !== null;
  }

  async runInTransaction<T>(
    work: (tx: TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.executeTransaction(work);
  }
}
