/**
 * 💳 کنترلر پرداخت — یکپارچه‌سازی Production-Ready درگاه NikPal
 */

import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import Payment, { IPayment, IPaymentItem } from '../models/Payment';
import Course from '../models/Course';
import Cart from '../models/Cart';
import Coupon from '../models/Coupon';
import Enrollment from '../models/Enrollment';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { asyncHandler } from '../middlewares/asyncHandler';
import { getPaginationOptions } from '../utils/paginationHelper';
import {
  PaymentStatus,
  CourseStatus,
  UserRole,
  NotificationType,
} from '../types';
import {
  nikpalService,
  NikpalError,
  sanitizeNikpalForLog,
  sanitizeStringForLog,
  validateNikpalPaymentUrl,
} from '../services/nikpal.service';
import { nikpalConfig } from '../config/nikpal';
import { calculateCoursePricing } from '../services/pricing.service';
import { getActiveCampaign, isCourseInCampaignScope } from '../services/campaign.service';
import { refundService } from '../services/refund.service';
import { walletService, InsufficientBalanceError } from '../services/wallet.service';
import {
  validateCouponScope,
  checkCouponCapacityPrecheck,
  reserveCouponAtomically,
  releaseCouponReservationAtomically,
  consumeCouponImmediatelyAtomically,
  commitGatewayCouponOnFinalize,
} from '../services/coupon.service';
import { removePurchasedCartItemsInSession } from '../services/cart.service';
import {
  enqueueNotificationOutbox,
  triggerOutboxDrainAsync,
} from '../services/notificationOutbox.service';
import { rialMatchesToman, toGatewayAmountRial, tomanToRial } from '../utils/currency';
import { getMinimumAllowedPrice } from '../config/discount.config';

// ==================== Constants ====================
const INSTRUCTOR_SHARE_PERCENT = 0.7;
const PENDING_EXPIRY_MINUTES = 30;
const CONCURRENT_PAYMENT_WINDOW_MINUTES = 15;
const PRICE_LOCK_EXPIRY_HOURS = 24;
const FINALIZE_LEASE_MS = 30_000;
const VERIFIED_STUCK_THRESHOLD = Math.max(
  2,
  parseInt(process.env.NIKPAL_VERIFIED_STUCK_THRESHOLD || '3', 10) || 3,
);

// ==================== Helpers ====================
export const generateOrderNumber = (): string => {
  const timestamp = Date.now().toString(36).toUpperCase();
  const random = uuidv4().substring(0, 8).toUpperCase();
  return `ORD-${timestamp}-${random}`;
};

function calculateCoursePrice(course: any): number {
  const pricing = calculateCoursePricing(course);
  return pricing.currentPrice;
}

export function paymentLog(action: string, data: Record<string, unknown>): void {
  const sanitized = sanitizeNikpalForLog(data) as Record<string, unknown>;
  const parts = Object.entries(sanitized || {})
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' | ');
  console.log(`[PAYMENT] ${action} | ${parts} | ${new Date().toISOString()}`);
}

// ==================== خطاهای دامنه نهایی‌سازی و مغایرت مالی ====================

export class GatewayDiscrepancyError extends Error {
  public readonly flaggedCode: string;
  public readonly statusCode: number;

  constructor(message: string, flaggedCode: string, statusCode = 400) {
    super(message);
    this.name = 'GatewayDiscrepancyError';
    this.flaggedCode = flaggedCode;
    this.statusCode = statusCode;
  }
}

export class GatewayAmountMismatchError extends GatewayDiscrepancyError {
  public readonly expectedToman: number;
  public readonly actualRial: number;

  constructor(expectedToman: number, actualRial: number) {
    super(
      `مبلغ تأییدشده درگاه (${actualRial} ریال) با مبلغ سفارش (${expectedToman} تومان / ${tomanToRial(expectedToman)} ریال) مطابقت ندارد`,
      'GATEWAY_DISCREPANCY_AMOUNT',
      400,
    );
    this.name = 'GatewayAmountMismatchError';
    this.expectedToman = expectedToman;
    this.actualRial = actualRial;
  }
}

export class ReconcileFencedOutError extends Error {
  constructor(message = 'توکن حصارکشی آشتی منقضی شده و مالکیت به worker جدید منتقل شده است') {
    super(message);
    this.name = 'ReconcileFencedOutError';
  }
}

export interface GatewayFinalizeProof {
  success?: boolean;
  paymentId?: string;
  orderId?: string;
  status?: string;
  amount?: number;
  referenceId?: string;
}

export interface FinalizeGatewayOptions {
  /** شرط حصارکشی اتمیک زمانی که نهایی‌سازی از درون یک worker آشتی فراخوانی می‌شود */
  expectedReconcileFencingToken?: number;
  /** مجوز داخلی منحصراً برای گردش‌کار مدیریتی تعیین تکلیف `FLAGGED` پس از Verify زنده `PAID` */
  allowFlaggedAdminRecovery?: {
    adminId: mongoose.Types.ObjectId;
    note: string;
    previousFlaggedCode?: string;
  };
}

export interface FinalizeGatewayResult {
  payment: IPayment;
  alreadyFinalized: boolean;
}

/**
 * تبدیل ایمن مبلغ تومانی به ریال درگاه با بازگرداندن خطای HTTP 400 (به‌جای RangeError / HTTP 500)
 */
export function toGatewayAmountRialOrBadRequest(amountToman: number): number {
  try {
    return toGatewayAmountRial(amountToman);
  } catch (err) {
    if (err instanceof RangeError) {
      throw ApiError.badRequest(err.message);
    }
    throw err;
  }
}

/**
 * ساخت یکپارچه و منطبق با روتر Angular (`app.routes.ts`) برای تمام آدرس‌های بازگشت از درگاه:
 *  - موفقیت دوره: `/payment/success?paymentId=...&order=...&refId=...`
 *  - موفقیت شارژ کیف‌پول: `/wallet?topup=success&paymentId=...&order=...&amount=...&refId=...`
 *  - لغو شارژ کیف‌پول: `/wallet?topup=cancelled&paymentId=...&order=...&error=cancelled&reason=cancelled`
 *  - خطا/بررسی: `/payment/failure?paymentId=...&order=...&error=...&reason=...`
 */
export function buildCallbackRedirectUrl(params: {
  outcome: 'success' | 'failure' | 'wallet_cancelled';
  payment?: Pick<IPayment, '_id' | 'orderNumber' | 'paymentMethod' | 'finalAmount'> | null;
  refId?: string;
  reason?: string;
  gatewayPaymentId?: string;
}): string {
  const frontendBase = (process.env.FRONTEND_URL || 'http://localhost:4200').replace(
    /\/+$/,
    '',
  );
  const configuredSuccess = (
    process.env.FRONTEND_PAYMENT_SUCCESS_URL ||
    nikpalConfig.frontendSuccessUrl ||
    `${frontendBase}/payment/success`
  ).replace(/\/+$/, '');
  const rawConfiguredFailure = (
    process.env.FRONTEND_PAYMENT_FAILURE_URL ||
    nikpalConfig.frontendFailureUrl ||
    `${frontendBase}/payment/failure`
  ).replace(/\/+$/, '');
  // تضمین انطباق ۱۰۰٪ با مسیر `payment/failure` در `app.routes.ts`
  const configuredFailure = rawConfiguredFailure.endsWith('/payment/failed')
    ? rawConfiguredFailure.replace(/\/payment\/failed$/, '/payment/failure')
    : rawConfiguredFailure;
  const walletBase = `${frontendBase}/wallet`;

  const p = params.payment;

  if (params.outcome === 'success' && p) {
    const qs = new URLSearchParams();
    qs.set('paymentId', String(p._id));
    qs.set('order', p.orderNumber);
    if (p.paymentMethod === 'wallet-topup') {
      qs.set('topup', 'success');
      qs.set('amount', String(p.finalAmount));
      qs.set('refId', params.refId || '');
      return `${walletBase}?${qs.toString()}`;
    }
    qs.set('refId', params.refId || '');
    return `${configuredSuccess}?${qs.toString()}`;
  }

  if (params.outcome === 'wallet_cancelled' && p) {
    const qs = new URLSearchParams();
    qs.set('topup', 'cancelled');
    qs.set('paymentId', String(p._id));
    qs.set('order', p.orderNumber);
    qs.set('error', params.reason || 'cancelled');
    qs.set('reason', params.reason || 'cancelled');
    return `${walletBase}?${qs.toString()}`;
  }

  const reasonCode = params.reason || 'verification_failed';
  const qs = new URLSearchParams();
  if (p) {
    qs.set('paymentId', String(p._id));
    qs.set('order', p.orderNumber);
  } else if (params.gatewayPaymentId) {
    qs.set('gatewayPaymentId', params.gatewayPaymentId);
  }
  qs.set('error', reasonCode);
  qs.set('reason', reasonCode);
  return `${configuredFailure}?${qs.toString()}`;
}

/**
 * قرنطینه اتمیک پرداخت مشکوک/مغایر در وضعیت `FLAGGED` همراه با ثبت هشدار پایدار ادمین در Outbox.
 * در صورت ارسال `expectedReconcileFencingToken`، عملیات به‌صورت اتمیک مقید به توکن حصارکشی است.
 */
export async function quarantinePaymentAsFlagged(
  paymentId: mongoose.Types.ObjectId | string,
  params: {
    flaggedCode: string;
    flaggedReason: string;
    flaggedDetails?: Record<string, unknown>;
    callbackStatus?: string;
    expectedReconcileFencingToken?: number;
  },
): Promise<IPayment | null> {
  const session = await mongoose.startSession();
  let updated: IPayment | null = null;

  try {
    await session.withTransaction(async () => {
      updated = null;
      const filter: Record<string, unknown> = { _id: paymentId };
      if (params.expectedReconcileFencingToken !== undefined) {
        filter.status = PaymentStatus.PENDING;
        filter.reconcileFencingToken = params.expectedReconcileFencingToken;
      }

      const payment = await Payment.findOne(filter).session(session);
      if (!payment) return;

      if (payment.status === PaymentStatus.SUCCESS || payment.status === PaymentStatus.REFUNDED) {
        await enqueueNotificationOutbox(
          {
            dedupeKey: `payment_flagged_post_terminal:${payment._id.toString()}:${params.flaggedCode}`,
            audience: 'admins',
            type: NotificationType.SYSTEM,
            title: 'هشدار مغایرت پس از تکمیل تراکنش',
            message: `مغایرت (${params.flaggedCode}) روی سفارش ${payment.orderNumber}: ${params.flaggedReason}`,
            data: {
              paymentId: payment._id.toString(),
              orderNumber: payment.orderNumber,
              flaggedCode: params.flaggedCode,
              ...((sanitizeNikpalForLog(params.flaggedDetails || {}) as Record<string, unknown>) ||
                {}),
            },
          },
          session,
        );
        updated = payment;
        return;
      }

      const now = new Date();
      payment.status = PaymentStatus.FLAGGED;
      payment.gatewayState = 'flagged';
      payment.reconcileState = 'flagged';
      payment.flaggedCode = params.flaggedCode;
      payment.flaggedReason = params.flaggedReason;
      payment.flaggedAt = payment.flaggedAt || now;
      payment.flaggedDetails =
        (sanitizeNikpalForLog(params.flaggedDetails || {}) as Record<string, unknown>) || {};
      payment.failureReason = params.flaggedReason;
      if (params.callbackStatus) {
        payment.callbackStatus = params.callbackStatus;
      }
      payment.activeIntentKey = undefined;
      payment.finalizingToken = undefined;
      payment.finalizingOwner = undefined;
      payment.finalizingLeaseUntil = undefined;
      payment.reconcileOwner = undefined;
      payment.reconcileLeaseUntil = undefined;

      await payment.save({ session });

      if (payment.coupon) {
        await releaseCouponReservationAtomically({
          couponId: payment.coupon,
          paymentId: payment._id,
          session,
        });
      }

      await enqueueNotificationOutbox(
        {
          dedupeKey: `payment_flagged:${payment._id.toString()}:${params.flaggedCode}`,
          audience: 'admins',
          type: NotificationType.SYSTEM,
          title: 'هشدار فوری مالی — پرداخت قرنطینه شد (FLAGGED)',
          message: `سفارش ${payment.orderNumber} با مبلغ ${payment.finalAmount.toLocaleString('fa-IR')} تومان به دلیل «${params.flaggedReason}» قرنطینه شد و نیازمند بررسی ادمین است.`,
          data: {
            paymentId: payment._id.toString(),
            orderNumber: payment.orderNumber,
            finalAmount: payment.finalAmount,
            gatewayAuthority: payment.gatewayAuthority,
            flaggedCode: params.flaggedCode,
            ...((sanitizeNikpalForLog(params.flaggedDetails || {}) as Record<string, unknown>) ||
              {}),
          },
        },
        session,
      );

      updated = payment;
    });
  } finally {
    await session.endSession();
  }

  if (updated) {
    triggerOutboxDrainAsync();
  }
  return updated;
}

/**
 * انتقال امن تراکنش درگاه به `FAILED` قطعی همراه با آزادسازی اتمیک رزرو کوپن.
 * در صورت ارسال `expectedReconcileFencingToken`، عملیات درون تراکنش مقید به توکن حصارکشی است.
 */
export async function markGatewayPaymentTerminalFailed(
  paymentId: mongoose.Types.ObjectId | string,
  failureReason: string,
  callbackStatus?: string,
  options?: { expectedReconcileFencingToken?: number },
): Promise<IPayment | null> {
  const session = await mongoose.startSession();
  let updated: IPayment | null = null;

  try {
    await session.withTransaction(async () => {
      updated = null;
      const filter: Record<string, unknown> = { _id: paymentId };
      if (options?.expectedReconcileFencingToken !== undefined) {
        filter.status = PaymentStatus.PENDING;
        filter.reconcileFencingToken = options.expectedReconcileFencingToken;
      }

      const payment = await Payment.findOne(filter).session(session);
      if (!payment) return;

      if (
        payment.status === PaymentStatus.SUCCESS ||
        payment.status === PaymentStatus.FLAGGED ||
        payment.status === PaymentStatus.REFUNDED ||
        payment.status === PaymentStatus.REVERSED
      ) {
        updated = payment;
        return;
      }

      payment.status = PaymentStatus.FAILED;
      payment.gatewayState = 'terminal_failed';
      payment.reconcileState = 'done';
      payment.failureReason = sanitizeStringForLog(failureReason);
      if (callbackStatus) {
        payment.callbackStatus = callbackStatus;
      }
      payment.activeIntentKey = undefined;
      payment.finalizingToken = undefined;
      payment.finalizingOwner = undefined;
      payment.finalizingLeaseUntil = undefined;
      payment.reconcileOwner = undefined;
      payment.reconcileLeaseUntil = undefined;

      await payment.save({ session });

      if (payment.coupon) {
        await releaseCouponReservationAtomically({
          couponId: payment.coupon,
          paymentId: payment._id,
          session,
        });
      }

      updated = payment;
    });
  } finally {
    await session.endSession();
  }

  return updated;
}

/**
 * بررسی توازن حسابداری سفارش پیش از ثبت نهایی مالی
 */
function validateOrderAccountingInvariants(payment: IPayment): {
  valid: boolean;
  reason?: string;
} {
  const discountVal = payment.discountAmount ?? 0;
  if (
    !Number.isSafeInteger(payment.totalAmount) ||
    !Number.isSafeInteger(discountVal) ||
    !Number.isSafeInteger(payment.finalAmount) ||
    payment.totalAmount < 0 ||
    discountVal < 0 ||
    payment.finalAmount < 0
  ) {
    return { valid: false, reason: 'مبالغ سفارش عدد صحیح ایمن غیرمنفی نیستند' };
  }

  if (payment.totalAmount - discountVal !== payment.finalAmount) {
    return {
      valid: false,
      reason: `عدم توازن جمع کل سفارش: ${payment.totalAmount} - ${discountVal} !== ${payment.finalAmount}`,
    };
  }

  if (payment.paymentMethod !== 'wallet-topup') {
    let itemsSum = 0;
    for (const item of payment.items) {
      const adjusted = item.adjustedPrice ?? item.price;
      if (
        !Number.isSafeInteger(adjusted) ||
        !Number.isSafeInteger(item.instructorShare) ||
        !Number.isSafeInteger(item.platformShare) ||
        adjusted < 0 ||
        item.instructorShare < 0 ||
        item.platformShare < 0
      ) {
        return { valid: false, reason: 'مقادیر سهم مدرس/پلتفرم عدد صحیح ایمن نیستند' };
      }
      if (item.instructorShare + item.platformShare !== adjusted) {
        return {
          valid: false,
          reason: `عدم توازن سهم آیتم (${item.instructorShare} + ${item.platformShare} !== ${adjusted})`,
        };
      }
      itemsSum += adjusted;
    }

    if (itemsSum !== payment.finalAmount) {
      return {
        valid: false,
        reason: `جمع قیمت نهایی آیتم‌ها (${itemsSum}) با مبلغ نهایی سفارش (${payment.finalAmount}) برابر نیست`,
      };
    }
  }

  return { valid: true };
}

// ====================================================================
// 🔒 هسته اتمیک نهایی‌سازی پرداخت درگاه (`finalizeGatewayPayment`) — فاز ۳
// ====================================================================
export const finalizeGatewayPayment = async (
  paymentOrId: IPayment | mongoose.Types.ObjectId | string,
  proofOrRefId?: GatewayFinalizeProof | string,
  legacyGatewayAmountRial?: number,
  options?: FinalizeGatewayOptions,
): Promise<FinalizeGatewayResult> => {
  const targetId =
    typeof paymentOrId === 'string' || paymentOrId instanceof mongoose.Types.ObjectId
      ? paymentOrId
      : paymentOrId._id;

  const adminRecovery = options?.allowFlaggedAdminRecovery;
  const expectedFencingToken = options?.expectedReconcileFencingToken;
  const isObjectProof = typeof proofOrRefId === 'object' && proofOrRefId !== null;

  const proof: GatewayFinalizeProof = isObjectProof
    ? proofOrRefId
    : {
        success: true,
        status: 'PAID',
        referenceId: typeof proofOrRefId === 'string' ? proofOrRefId : undefined,
        amount: legacyGatewayAmountRial,
      };

  if (proof.success === false) {
    throw ApiError.badRequest('پاسخ تأیید درگاه ناموفق بود');
  }

  const normalizedProofStatus = proof.status ? String(proof.status).toUpperCase() : 'PAID';
  if (normalizedProofStatus === 'VERIFIED') {
    const stuckFilter: Record<string, unknown> = { _id: targetId };
    if (expectedFencingToken !== undefined) {
      stuckFilter.status = PaymentStatus.PENDING;
      stuckFilter.reconcileFencingToken = expectedFencingToken;
    }

    const stuckDoc = await Payment.findOneAndUpdate(
      stuckFilter,
      {
        $inc: { verifiedStuckCount: 1 },
        $set: {
          gatewayState: 'verifying',
          callbackStatus: 'VERIFIED',
          lastVerifyError: 'تراکنش در درگاه در وضعیت میانی VERIFIED باقی مانده است',
        },
      },
      { new: true },
    );

    if (!stuckDoc && expectedFencingToken !== undefined) {
      throw new ReconcileFencedOutError();
    }

    if (stuckDoc && (stuckDoc.verifiedStuckCount || 0) >= VERIFIED_STUCK_THRESHOLD) {
      const quarantined = await quarantinePaymentAsFlagged(targetId, {
        flaggedCode: 'GATEWAY_STUCK_VERIFIED',
        flaggedReason: `تراکنش در درگاه پس از ${stuckDoc.verifiedStuckCount} تلاش همچنان در وضعیت میانی VERIFIED گیر کرده است`,
        flaggedDetails: {
          verifiedStuckCount: stuckDoc.verifiedStuckCount,
          gatewayPaymentId: proof.paymentId,
        },
        callbackStatus: 'VERIFIED',
        expectedReconcileFencingToken: expectedFencingToken,
      });
      if (!quarantined && expectedFencingToken !== undefined) {
        throw new ReconcileFencedOutError();
      }
      throw new GatewayDiscrepancyError(
        'تراکنش در وضعیت میانی درگاه گیر کرده و برای بررسی ادمین قرنطینه شد',
        'GATEWAY_STUCK_VERIFIED',
        409,
      );
    }
    throw ApiError.conflict('تراکنش در حال نهایی‌سازی در درگاه است؛ لطفاً چند لحظه صبر کنید');
  }

  if (normalizedProofStatus !== 'PAID') {
    throw ApiError.badRequest(
      `وضعیت تراکنش در درگاه قابل نهایی‌سازی نیست: ${normalizedProofStatus}`,
    );
  }

  const initialPayment = await Payment.findById(targetId);
  if (!initialPayment) {
    throw ApiError.notFound('تراکنش یافت نشد');
  }

  if (initialPayment.status === PaymentStatus.SUCCESS) {
    return { payment: initialPayment, alreadyFinalized: true };
  }

  if (expectedFencingToken !== undefined && initialPayment.reconcileFencingToken !== expectedFencingToken) {
    throw new ReconcileFencedOutError();
  }

  if (initialPayment.status === PaymentStatus.FLAGGED && !adminRecovery) {
    throw new GatewayDiscrepancyError(
      initialPayment.flaggedReason || 'این تراکنش به دلیل مغایرت مالی قرنطینه شده است',
      initialPayment.flaggedCode || 'ALREADY_FLAGGED',
      409,
    );
  }

  // در بازیابی مدیریتی FLAGGED، وجود شواهد کامل سرور-به-سرور (paymentId، orderId و amount) الزامی است
  if (adminRecovery) {
    if (
      !proof.paymentId ||
      typeof proof.paymentId !== 'string' ||
      !proof.orderId ||
      typeof proof.orderId !== 'string' ||
      proof.amount === undefined
    ) {
      throw ApiError.badRequest(
        'بازیابی تراکنش قرنطینه‌شده بدون شواهد کامل Verify سرور درگاه (paymentId، orderId و مبلغ ریالی) مجاز نیست',
      );
    }
  }

  if (
    initialPayment.status === PaymentStatus.REFUNDED ||
    initialPayment.status === PaymentStatus.REVERSED
  ) {
    await quarantinePaymentAsFlagged(initialPayment._id, {
      flaggedCode: 'CONTRADICTORY_REFUNDED_VS_PAID',
      flaggedReason: `درگاه وضعیت PAID گزارش کرد اما وضعیت محلی تراکنش ${initialPayment.status} است`,
      flaggedDetails: {
        localStatus: initialPayment.status,
        gatewayPaymentId: proof.paymentId,
        referenceId: proof.referenceId,
      },
      expectedReconcileFencingToken: expectedFencingToken,
    });
    throw new GatewayDiscrepancyError(
      'وضعیت تراکنش با سوابق بازپرداخت در تضاد است و برای بررسی ادمین ثبت شد',
      'CONTRADICTORY_REFUNDED_VS_PAID',
      409,
    );
  }

  if (
    initialPayment.status === PaymentStatus.FAILED &&
    initialPayment.gatewayState === 'terminal_failed'
  ) {
    await quarantinePaymentAsFlagged(initialPayment._id, {
      flaggedCode: 'CONTRADICTORY_TERMINAL_VS_PAID',
      flaggedReason:
        'تناقض بحرانی: تراکنش قبلاً FAILED قطعی ثبت شده اما درگاه اکنون PAID تأیید کرده است',
      flaggedDetails: {
        previousFailureReason: initialPayment.failureReason,
        gatewayPaymentId: proof.paymentId,
        gatewayOrderId: proof.orderId,
        gatewayAmountRial: proof.amount,
        referenceId: proof.referenceId,
      },
      callbackStatus: 'PAID',
      expectedReconcileFencingToken: expectedFencingToken,
    });
    throw new GatewayDiscrepancyError(
      'تناقض وضعیت تراکنش شناسایی و برای بررسی فوری مالی قرنطینه شد',
      'CONTRADICTORY_TERMINAL_VS_PAID',
      409,
    );
  }

  // اعتبارسنجی دقیق paymentId، orderId و مبلغ ریالی درگاه
  if (
    proof.paymentId !== undefined &&
    initialPayment.gatewayAuthority &&
    proof.paymentId !== initialPayment.gatewayAuthority
  ) {
    await quarantinePaymentAsFlagged(initialPayment._id, {
      flaggedCode: 'GATEWAY_DISCREPANCY_PAYMENT_ID',
      flaggedReason: `شناسه پرداخت بازگشتی از درگاه (${proof.paymentId}) با سفارش (${initialPayment.gatewayAuthority}) مطابقت ندارد`,
      flaggedDetails: {
        expectedPaymentId: initialPayment.gatewayAuthority,
        actualPaymentId: proof.paymentId,
        orderNumber: initialPayment.orderNumber,
      },
      expectedReconcileFencingToken: expectedFencingToken,
    });
    throw new GatewayDiscrepancyError(
      'شناسه پرداخت بازگشتی از درگاه با سفارش مطابقت ندارد',
      'GATEWAY_DISCREPANCY_PAYMENT_ID',
      400,
    );
  }

  if (proof.orderId !== undefined && proof.orderId !== initialPayment.orderNumber) {
    await quarantinePaymentAsFlagged(initialPayment._id, {
      flaggedCode: 'GATEWAY_DISCREPANCY_ORDER_ID',
      flaggedReason: `شماره سفارش بازگشتی از درگاه (${proof.orderId}) با سفارش ثبت‌شده (${initialPayment.orderNumber}) مطابقت ندارد`,
      flaggedDetails: {
        expectedOrderId: initialPayment.orderNumber,
        actualOrderId: proof.orderId,
        gatewayPaymentId: proof.paymentId || initialPayment.gatewayAuthority,
      },
      expectedReconcileFencingToken: expectedFencingToken,
    });
    throw new GatewayDiscrepancyError(
      'شماره سفارش بازگشتی از درگاه با سفارش ثبت‌شده مطابقت ندارد',
      'GATEWAY_DISCREPANCY_ORDER_ID',
      400,
    );
  }

  const effectiveAmountRial =
    proof.amount !== undefined ? proof.amount : tomanToRial(initialPayment.finalAmount);

  if (!rialMatchesToman(effectiveAmountRial, initialPayment.finalAmount)) {
    const mismatchError = new GatewayAmountMismatchError(
      initialPayment.finalAmount,
      Number(effectiveAmountRial),
    );
    paymentLog('AMOUNT_MISMATCH', {
      paymentId: initialPayment._id.toString(),
      orderNumber: initialPayment.orderNumber,
      expectedToman: initialPayment.finalAmount,
      expectedRial: tomanToRial(initialPayment.finalAmount),
      actualRial: effectiveAmountRial,
    });
    await quarantinePaymentAsFlagged(initialPayment._id, {
      flaggedCode: 'GATEWAY_DISCREPANCY_AMOUNT',
      flaggedReason: mismatchError.message,
      flaggedDetails: {
        expectedToman: initialPayment.finalAmount,
        expectedRial: tomanToRial(initialPayment.finalAmount),
        actualRial: effectiveAmountRial,
        referenceId: proof.referenceId,
      },
      expectedReconcileFencingToken: expectedFencingToken,
    });
    throw mismatchError;
  }

  const accountingCheck = validateOrderAccountingInvariants(initialPayment);
  if (!accountingCheck.valid) {
    await quarantinePaymentAsFlagged(initialPayment._id, {
      flaggedCode: 'ACCOUNTING_INVARIANT_VIOLATION',
      flaggedReason: accountingCheck.reason || 'نقض توازن حسابداری سفارش',
      flaggedDetails: {
        totalAmount: initialPayment.totalAmount,
        discountAmount: initialPayment.discountAmount,
        finalAmount: initialPayment.finalAmount,
      },
      expectedReconcileFencingToken: expectedFencingToken,
    });
    throw new GatewayDiscrepancyError(
      accountingCheck.reason || 'نقض توازن حسابداری سفارش',
      'ACCOUNTING_INVARIANT_VIOLATION',
      409,
    );
  }

  // ادعای اتمیک نهایی‌سازی
  const claimToken = uuidv4();
  let claimed: IPayment | null = null;

  for (let attempt = 0; attempt < 40; attempt += 1) {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + FINALIZE_LEASE_MS);

    const claimFilter: Record<string, unknown> = {
      _id: targetId,
      status: adminRecovery
        ? {
            $in: [
              PaymentStatus.PENDING,
              PaymentStatus.EXPIRED,
              PaymentStatus.FAILED,
              PaymentStatus.FLAGGED,
            ],
          }
        : {
            $in: [PaymentStatus.PENDING, PaymentStatus.EXPIRED, PaymentStatus.FAILED],
          },
      gatewayState: adminRecovery
        ? { $nin: ['terminal_failed'] }
        : { $nin: ['terminal_failed', 'flagged'] },
      $or: [
        { finalizingLeaseUntil: { $exists: false } },
        { finalizingLeaseUntil: null },
        { finalizingLeaseUntil: { $lte: now } },
      ],
    };

    if (expectedFencingToken !== undefined) {
      claimFilter.reconcileFencingToken = expectedFencingToken;
    }

    claimed = await Payment.findOneAndUpdate(
      claimFilter,
      {
        $set: {
          finalizingToken: claimToken,
          finalizingOwner: `pid:${process.pid}`,
          finalizingLeaseUntil: leaseUntil,
        },
      },
      { new: true },
    );

    if (claimed) break;

    const concurrentState = await Payment.findById(targetId);
    if (!concurrentState) {
      throw ApiError.notFound('تراکنش یافت نشد');
    }
    if (concurrentState.status === PaymentStatus.SUCCESS) {
      return { payment: concurrentState, alreadyFinalized: true };
    }
    if (
      expectedFencingToken !== undefined &&
      concurrentState.reconcileFencingToken !== expectedFencingToken
    ) {
      throw new ReconcileFencedOutError();
    }
    if (concurrentState.status === PaymentStatus.FLAGGED && !adminRecovery) {
      throw new GatewayDiscrepancyError(
        concurrentState.flaggedReason || 'تراکنش قرنطینه شده است',
        concurrentState.flaggedCode || 'ALREADY_FLAGGED',
        409,
      );
    }
    if (
      concurrentState.status === PaymentStatus.FAILED &&
      concurrentState.gatewayState === 'terminal_failed'
    ) {
      await quarantinePaymentAsFlagged(concurrentState._id, {
        flaggedCode: 'CONTRADICTORY_TERMINAL_VS_PAID',
        flaggedReason:
          'تناقض هم‌زمانی: تراکنش FAILED قطعی ثبت شده اما درگاه PAID تأیید کرده است',
        flaggedDetails: {
          gatewayPaymentId: proof.paymentId,
          referenceId: proof.referenceId,
        },
      });
      throw new GatewayDiscrepancyError(
        'تناقض وضعیت تراکنش شناسایی و قرنطینه شد',
        'CONTRADICTORY_TERMINAL_VS_PAID',
        409,
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  if (!claimed) {
    const afterWait = await Payment.findById(targetId);
    if (afterWait?.status === PaymentStatus.SUCCESS) {
      return { payment: afterWait, alreadyFinalized: true };
    }
    throw ApiError.conflict('تراکنش در حال نهایی‌سازی توسط درخواست موازی دیگری است');
  }

  // اجرای تراکنش واحد MongoDB روی تمامی مدل‌های مالی و Outbox
  let policyExceededError: { reason: string; ageHours: number } | null = null;
  const session = await mongoose.startSession();

  try {
    await session.withTransaction(async () => {
      const txPayment = await Payment.findOne({
        _id: targetId,
        finalizingToken: claimToken,
      }).session(session);

      if (!txPayment || txPayment.status === PaymentStatus.SUCCESS) {
        return;
      }

      const now = new Date();

      if (!txPayment.gatewayAuthority && proof.paymentId) {
        const collision = await Payment.findOne({
          _id: { $ne: txPayment._id },
          gatewayAuthority: proof.paymentId,
        }).session(session);
        if (collision) {
          throw new GatewayDiscrepancyError(
            `تداخل شناسه درگاه ${proof.paymentId} با سفارش دیگر`,
            'GATEWAY_AUTHORITY_COLLISION',
            409,
          );
        }
        txPayment.gatewayAuthority = proof.paymentId;
      }

      if (txPayment.paymentMethod === 'wallet-topup') {
        await walletService.credit(txPayment.user, txPayment.finalAmount, {
          reason: 'topup',
          idempotencyKey: `topup:${txPayment._id.toString()}`,
          description: `شارژ کیف پول - سفارش ${txPayment.orderNumber}`,
          relatedPayment: txPayment._id,
          session,
        });

        await enqueueNotificationOutbox(
          {
            dedupeKey: `payment_topup:${txPayment._id.toString()}`,
            recipient: txPayment.user,
            type: NotificationType.PAYMENT,
            title: 'شارژ کیف پول موفق',
            message: `مبلغ ${txPayment.finalAmount.toLocaleString('fa-IR')} تومان با موفقیت به کیف پول شما اضافه شد.`,
            data: {
              paymentId: txPayment._id.toString(),
              orderNumber: txPayment.orderNumber,
              amount: txPayment.finalAmount,
            },
          },
          session,
        );
      } else {
        if (txPayment.coupon) {
          const couponFinalize = await commitGatewayCouponOnFinalize({
            couponId: txPayment.coupon,
            userId: txPayment.user,
            paymentId: txPayment._id,
            paymentCreatedAt: txPayment.createdAt || now,
            now,
            allowAdminPolicyOverride: Boolean(adminRecovery),
            session,
          });

          if (couponFinalize.outcome === 'policy_window_exceeded') {
            policyExceededError = {
              reason:
                'بازگشت بسیار دیرهنگام خارج از پنجره سیاست پذیرش کوپن (نیازمند بررسی ادمین)',
              ageHours: Math.round(
                (now.getTime() - new Date(txPayment.createdAt || now).getTime()) / 3_600_000,
              ),
            };
            throw new Error('__ABORT_FOR_COUPON_POLICY_QUARANTINE__');
          }

          if (couponFinalize.outcome === 'coupon_deleted') {
            txPayment.couponWarning = 'COUPON_DELETED_BEFORE_FINALIZE';
            await enqueueNotificationOutbox(
              {
                dedupeKey: `coupon_deleted_on_finalize:${txPayment._id.toString()}`,
                audience: 'admins',
                type: NotificationType.SYSTEM,
                title: 'هشدار کوپن حذف‌شده هنگام نهایی‌سازی پرداخت',
                message: `سفارش ${txPayment.orderNumber} با موفقیت پرداخت شد اما کوپن مرتبط قبلاً حذف شده بود.`,
                data: {
                  paymentId: txPayment._id.toString(),
                  orderNumber: txPayment.orderNumber,
                  couponId: txPayment.coupon.toString(),
                },
              },
              session,
            );
          } else if (couponFinalize.outcome === 'late_honored_overflow') {
            txPayment.couponWarning = 'COUPON_LATE_HONORED_OVER_CAPACITY';
            await enqueueNotificationOutbox(
              {
                dedupeKey: `coupon_late_overflow:${txPayment._id.toString()}`,
                audience: 'admins',
                type: NotificationType.SYSTEM,
                title: 'هشدار پذیرش کوپن در بازگشت دیرهنگام درگاه',
                message: `سفارش ${txPayment.orderNumber} پس از آزاد شدن رزرو کوپن با موفقیت نهایی شد.`,
                data: {
                  paymentId: txPayment._id.toString(),
                  orderNumber: txPayment.orderNumber,
                  couponId: txPayment.coupon.toString(),
                },
              },
              session,
            );
          }
        }

        for (const item of txPayment.items) {
          const adjustedPrice = item.adjustedPrice ?? item.price;
          const course = await Course.findById(item.course).session(session);
          const courseTitle = course?.title || 'دوره آموزشی';

          const existingEnrollment = await Enrollment.findOne({
            student: txPayment.user,
            course: item.course,
          }).session(session);

          if (existingEnrollment && !existingEnrollment.isRefunded) {
            if (String(existingEnrollment.payment) === String(txPayment._id)) {
              continue;
            }

            if (adjustedPrice > 0) {
              await walletService.credit(txPayment.user, adjustedPrice, {
                reason: 'duplicate_enrollment_credit',
                idempotencyKey: `dup_enroll_credit:${txPayment._id.toString()}:course:${item.course.toString()}`,
                description: `انتقال وجه خرید تکراری دوره "${courseTitle}" به کیف پول (سفارش ${txPayment.orderNumber})`,
                secondaryCounter: 'totalDeposited',
                relatedPayment: txPayment._id,
                relatedCourse: item.course,
                session,
              });

              await enqueueNotificationOutbox(
                {
                  dedupeKey: `dup_enroll_credit_notif:${txPayment._id.toString()}:course:${item.course.toString()}`,
                  recipient: txPayment.user,
                  type: NotificationType.PAYMENT,
                  title: 'انتقال وجه دوره تکراری به کیف پول',
                  message: `شما قبلاً در دوره "${courseTitle}" ثبت‌نام شده بودید؛ مبلغ ${adjustedPrice.toLocaleString('fa-IR')} تومان به کیف پول شما افزوده شد.`,
                  data: {
                    paymentId: txPayment._id.toString(),
                    courseId: item.course.toString(),
                    amount: adjustedPrice,
                  },
                },
                session,
              );
            }
            continue;
          }

          if (existingEnrollment && existingEnrollment.isRefunded) {
            existingEnrollment.isRefunded = false;
            existingEnrollment.refundedAt = undefined;
            existingEnrollment.refundReason = undefined;
            existingEnrollment.payment = txPayment._id;
            existingEnrollment.pricePaid = adjustedPrice;
            existingEnrollment.couponUsed = txPayment.coupon;
            existingEnrollment.campaignUsed = txPayment.campaign;
            await existingEnrollment.save({ session });
          } else {
            await Enrollment.create(
              [
                {
                  student: txPayment.user,
                  course: item.course,
                  payment: txPayment._id,
                  pricePaid: adjustedPrice,
                  couponUsed: txPayment.coupon,
                  campaignUsed: txPayment.campaign,
                },
              ],
              { session },
            );
          }

          await Course.findByIdAndUpdate(
            item.course,
            {
              $inc: {
                totalStudents: 1,
                totalRevenue: item.instructorShare,
              },
            },
            { session },
          );

          if (course?.instructor && item.instructorShare > 0) {
            await walletService.credit(course.instructor, item.instructorShare, {
              reason: 'instructor_share',
              idempotencyKey: `instructor_share:${txPayment._id.toString()}:course:${item.course.toString()}`,
              description: `سهم فروش دوره "${courseTitle}" - سفارش ${txPayment.orderNumber}`,
              relatedPayment: txPayment._id,
              relatedCourse: item.course,
              deltaInstructorEarnings: true,
              session,
            });
          }

          await enqueueNotificationOutbox(
            {
              dedupeKey: `payment_course_student:${txPayment._id.toString()}:course:${item.course.toString()}`,
              recipient: txPayment.user,
              type: NotificationType.ENROLLMENT,
              title: 'ثبت‌نام موفق در دوره',
              message: `ثبت‌نام شما در دوره "${courseTitle}" با موفقیت انجام شد.`,
              data: {
                paymentId: txPayment._id.toString(),
                courseId: item.course.toString(),
                courseSlug: course?.slug,
              },
            },
            session,
          );

          if (course?.instructor) {
            await enqueueNotificationOutbox(
              {
                dedupeKey: `payment_course_instructor:${txPayment._id.toString()}:course:${item.course.toString()}`,
                recipient: course.instructor,
                type: NotificationType.PAYMENT,
                title: 'فروش جدید دوره',
                message: `یک دانشجوی جدید در دوره "${courseTitle}" ثبت‌نام کرد.`,
                data: {
                  paymentId: txPayment._id.toString(),
                  courseId: item.course.toString(),
                  amount: item.instructorShare,
                },
              },
              session,
            );
          }
        }

        await removePurchasedCartItemsInSession({
          userId: txPayment.user,
          sourceCartItemIds: txPayment.items.map((it) => it.sourceCartItemId),
          session,
        });
      }

      if (adminRecovery) {
        txPayment.flaggedReview = {
          reviewedBy: adminRecovery.adminId,
          reviewedAt: now,
          action: 'approve_with_gateway_verify',
          note: sanitizeStringForLog(adminRecovery.note),
          previousFlaggedCode: adminRecovery.previousFlaggedCode || txPayment.flaggedCode,
          gatewayVerifiedStatus: normalizedProofStatus,
          gatewayReferenceId: proof.referenceId || txPayment.gatewayRefId || '',
        };

        await enqueueNotificationOutbox(
          {
            dedupeKey: `payment_flagged_resolved_approve:${txPayment._id.toString()}`,
            audience: 'admins',
            type: NotificationType.SYSTEM,
            title: 'تعیین تکلیف موفق تراکنش قرنطینه‌شده (FLAGGED -> SUCCESS)',
            message: `سفارش ${txPayment.orderNumber} پس از تأیید سرور درگاه (PAID) و بررسی مدیریتی نهایی شد.`,
            data: {
              paymentId: txPayment._id.toString(),
              orderNumber: txPayment.orderNumber,
              adminId: adminRecovery.adminId.toString(),
              previousFlaggedCode: adminRecovery.previousFlaggedCode || txPayment.flaggedCode,
            },
          },
          session,
        );
      }

      txPayment.status = PaymentStatus.SUCCESS;
      txPayment.gatewayState = 'verified_paid';
      txPayment.reconcileState = 'done';
      txPayment.callbackStatus = 'PAID';
      txPayment.gatewayRefId = proof.referenceId || txPayment.gatewayRefId || '';
      txPayment.gatewayAmountRial = effectiveAmountRial;
      txPayment.verifiedAt = now;
      txPayment.paidAt = txPayment.paidAt || now;
      txPayment.finalizedAt = now;
      txPayment.failureReason = undefined;
      txPayment.lastVerifyError = undefined;
      txPayment.activeIntentKey = undefined;
      txPayment.finalizingToken = undefined;
      txPayment.finalizingOwner = undefined;
      txPayment.finalizingLeaseUntil = undefined;
      txPayment.reconcileOwner = undefined;
      txPayment.reconcileLeaseUntil = undefined;

      await txPayment.save({ session });
    });
  } catch (txError: any) {
    if (txError?.message === '__ABORT_FOR_COUPON_POLICY_QUARANTINE__' && policyExceededError) {
      const pe = policyExceededError as { reason: string; ageHours: number };
      await quarantinePaymentAsFlagged(targetId, {
        flaggedCode: 'LATE_CALLBACK_COUPON_POLICY_EXCEEDED',
        flaggedReason: pe.reason,
        flaggedDetails: {
          ageHours: pe.ageHours,
          referenceId: proof.referenceId,
        },
        callbackStatus: 'PAID',
      });
      throw new GatewayDiscrepancyError(
        pe.reason,
        'LATE_CALLBACK_COUPON_POLICY_EXCEEDED',
        409,
      );
    }

    if (txError instanceof GatewayDiscrepancyError) {
      await quarantinePaymentAsFlagged(targetId, {
        flaggedCode: txError.flaggedCode,
        flaggedReason: txError.message,
        flaggedDetails: {
          gatewayPaymentId: proof.paymentId,
          referenceId: proof.referenceId,
        },
      });
      throw txError;
    }

    await Payment.updateOne(
      { _id: targetId, finalizingToken: claimToken, status: { $ne: PaymentStatus.SUCCESS } },
      {
        $unset: {
          finalizingToken: 1,
          finalizingOwner: 1,
          finalizingLeaseUntil: 1,
        },
        $inc: { verifyAttemptCount: 1 },
        $set: {
          lastVerifyAttemptAt: new Date(),
          lastVerifyError: sanitizeStringForLog(
            txError?.message || 'خطای موقت تراکنش دیتابیس',
          ),
        },
      },
    );
    throw txError;
  } finally {
    await session.endSession();
  }

  triggerOutboxDrainAsync();

  const finalDoc = await Payment.findById(targetId);
  if (!finalDoc || finalDoc.status !== PaymentStatus.SUCCESS) {
    throw ApiError.internal('نهایی‌سازی تراکنش تکمیل نشد؛ لطفاً مجدداً تلاش کنید');
  }

  paymentLog('FINALIZE_SUCCESS', {
    paymentId: finalDoc._id.toString(),
    orderNumber: finalDoc.orderNumber,
    finalAmount: finalDoc.finalAmount,
    gatewayRefId: finalDoc.gatewayRefId,
    paymentMethod: finalDoc.paymentMethod,
  });

  return { payment: finalDoc, alreadyFinalized: false };
};

// ====================================================================
// 1. CREATE PAYMENT
// ====================================================================
export const createPayment = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();

  const {
    courseId,
    courseIds,
    cartItemIds,
    fromCart,
    couponCode,
    paymentMethod = 'nikpal',
    idempotencyKey: bodyIdempotencyKey,
  } = req.body;
  const headerIdempotencyKey = req.headers['idempotency-key'];
  const rawIdempotencyKey =
    (typeof headerIdempotencyKey === 'string' && headerIdempotencyKey.trim()) ||
    (typeof bodyIdempotencyKey === 'string' && bodyIdempotencyKey.trim()) ||
    undefined;

  const userId = req.user._id;

  // ۱. دریافت سبد خرید کاربر برای نگاشت `_id` زیرسندها و قیمت‌های قفل‌شده (`priceAtAdd`)
  const cart = await Cart.findOne({ user: userId }).populate('items.course', 'title price');

  const isExplicitCartCheckout = Boolean(
    fromCart ||
      (Array.isArray(cartItemIds) && cartItemIds.length > 0) ||
      (!courseId && (!Array.isArray(courseIds) || courseIds.length === 0)),
  );

  // انقضای ۲۴ ساعته‌ی قیمت قفل‌شده‌ی سبد خرید — فقط در تسویه از سبد خرید (نه خرید مستقیم دوره!)
  if (isExplicitCartCheckout) {
    const priceExpiryTime = new Date(Date.now() - PRICE_LOCK_EXPIRY_HOURS * 60 * 60 * 1000);
    const hasExpiredPrices = cart?.items?.some(
      (it) => !it.addedAt || it.addedAt < priceExpiryTime,
    );
    if (hasExpiredPrices && cart) {
      for (const item of cart.items) {
        if (!item.addedAt || item.addedAt < priceExpiryTime) {
          const rawCourseId =
            typeof item.course === 'object' && (item.course as any)?._id
              ? (item.course as any)._id
              : item.course;
          const freshCourse = await Course.findById(rawCourseId);
          if (freshCourse) {
            item.priceAtAdd = calculateCoursePrice(freshCourse);
          }
          item.addedAt = new Date();
        }
      }
      await cart.save();

      paymentLog('PRICE_LOCK_EXPIRED', {
        userId: userId.toString(),
        cartId: cart._id.toString(),
        itemCount: cart.items.length,
      });

      return res.status(409).json({
        success: false,
        statusCode: 409,
        message: 'قیمت برخی دوره‌ها تغییر کرده است. لطفاً سبد خرید را بررسی کنید.',
        updatedCart: cart,
      });
    }
  }

  let targetCourseIds: string[] = [];
  const courseToCartItemId = new Map<string, mongoose.Types.ObjectId>();

  if (Array.isArray(cartItemIds) && cartItemIds.length > 0) {
    if (!cart || cart.items.length === 0) {
      throw ApiError.badRequest('سبد خرید شما خالی است');
    }
    const requestedSet = new Set(cartItemIds.map((id: unknown) => String(id)));
    const matchedCartItems = cart.items.filter(
      (it) => it._id && requestedSet.has(String(it._id)),
    );
    if (matchedCartItems.length !== requestedSet.size) {
      throw ApiError.badRequest(
        'برخی از اقلام سبد خرید تغییر کرده‌اند؛ لطفاً صفحه تسویه‌حساب را بروزرسانی کنید',
      );
    }
    for (const item of matchedCartItems) {
      const cId =
        typeof item.course === 'object' && (item.course as any)?._id
          ? (item.course as any)._id.toString()
          : item.course.toString();
      targetCourseIds.push(cId);
      if (item._id) {
        courseToCartItemId.set(cId, item._id);
      }
    }
  } else if (courseIds && Array.isArray(courseIds) && courseIds.length > 0) {
    targetCourseIds = courseIds.map((id: unknown) => String(id));
    if (fromCart && cart) {
      for (const item of cart.items) {
        const cId =
          typeof item.course === 'object' && (item.course as any)?._id
            ? (item.course as any)._id.toString()
            : item.course.toString();
        if (targetCourseIds.includes(cId) && item._id) {
          courseToCartItemId.set(cId, item._id);
        }
      }
    }
  } else if (courseId) {
    targetCourseIds = [String(courseId)];
  } else if (isExplicitCartCheckout) {
    if (!cart || cart.items.length === 0) {
      throw ApiError.badRequest('سبد خرید شما خالی است');
    }
    for (const item of cart.items) {
      const cId =
        typeof item.course === 'object' && (item.course as any)?._id
          ? (item.course as any)._id.toString()
          : item.course.toString();
      targetCourseIds.push(cId);
      if (item._id) {
        courseToCartItemId.set(cId, item._id);
      }
    }
  }

  targetCourseIds = [...new Set(targetCourseIds)];

  if (targetCourseIds.length === 0) {
    throw ApiError.badRequest('حداقل یک دوره باید انتخاب شود');
  }

  const courses = await Course.find({
    _id: { $in: targetCourseIds },
    status: CourseStatus.PUBLISHED,
  });

  if (courses.length !== targetCourseIds.length) {
    throw ApiError.badRequest('یک یا چند دوره یافت نشد یا منتشر نشده است');
  }

  for (const course of courses) {
    if (course.instructor.toString() === userId.toString()) {
      throw ApiError.badRequest(`شما مدرس دوره "${course.title}" هستید`);
    }

    const existingEnrollment = await Enrollment.findOne({
      student: userId,
      course: course._id,
      isRefunded: { $ne: true },
    });
    if (existingEnrollment) {
      throw ApiError.conflict(`شما قبلاً در دوره "${course.title}" ثبت‌نام کرده‌اید`);
    }
  }

  const lockedPriceMap = new Map<string, number>();
  if (isExplicitCartCheckout && cart?.items) {
    for (const item of cart.items) {
      if (item.priceAtAdd !== undefined && item.priceAtAdd !== null) {
        const cId =
          typeof item.course === 'object' && (item.course as any)?._id
            ? (item.course as any)._id.toString()
            : item.course?.toString();
        if (cId) {
          lockedPriceMap.set(cId, item.priceAtAdd);
        }
      }
    }
  }

  const { campaign: activeCampaign } = await getActiveCampaign();

  let totalAmount = 0;
  type TempCalcItem = IPaymentItem & {
    originalCoursePrice: number;
    isFreeCourse: boolean;
  };

  let calcItems: TempCalcItem[] = courses.map((course) => {
    if (!course.isFree && (!Number.isFinite(course.price) || course.price <= 0)) {
      throw ApiError.badRequest(
        `امکان ایجاد پرداخت برای دوره غیررایگان "${course.title}" با مبلغ صفر یا منفی وجود ندارد`,
      );
    }
    const lockedPrice = lockedPriceMap.get(course._id.toString());
    const courseOwnPrice =
      lockedPrice !== undefined ? lockedPrice : calculateCoursePrice(course);

    let effectivePrice = courseOwnPrice;

    if (activeCampaign && activeCampaign.isActive) {
      const nowMs = Date.now();
      const startAt = new Date(activeCampaign.startAt).getTime();
      const endAt = new Date(activeCampaign.endAt).getTime();

      if (nowMs >= startAt && nowMs < endAt && isCourseInCampaignScope(course, activeCampaign)) {
        let campaignPrice: number;
        if (activeCampaign.discountType === 'percentage') {
          const disc = Math.floor((courseOwnPrice * activeCampaign.discountValue) / 100);
          const cappedDisc = activeCampaign.maxDiscount
            ? Math.min(disc, activeCampaign.maxDiscount)
            : disc;
          campaignPrice = courseOwnPrice - cappedDisc;
        } else {
          campaignPrice = courseOwnPrice - activeCampaign.discountValue;
        }
        campaignPrice = Math.max(0, Math.floor(campaignPrice));
        const minAllowed = getMinimumAllowedPrice(course.price || 0);
        campaignPrice = Math.max(campaignPrice, minAllowed);

        if (campaignPrice < effectivePrice) {
          effectivePrice = campaignPrice;
        }
      }
    }

    const instructorShare = Math.round(effectivePrice * INSTRUCTOR_SHARE_PERCENT);
    totalAmount += effectivePrice;

    return {
      course: course._id,
      sourceCartItemId: courseToCartItemId.get(course._id.toString()),
      price: effectivePrice,
      originalCoursePrice: course.price || 0,
      isFreeCourse: Boolean(course.isFree || (course.price || 0) === 0),
      adjustedPrice: effectivePrice,
      instructorShare,
      platformShare: effectivePrice - instructorShare,
    };
  });

  // ۲. بررسی اولیه کوپن تخفیف
  let discountAmount = 0;
  let couponId: mongoose.Types.ObjectId | undefined;
  let appliedCoupon: { discountType: 'percentage' | 'fixed'; discountValue: number } | null =
    null;

  if (couponCode) {
    const now = new Date();
    const coupon = await Coupon.findOne({
      code: String(couponCode).toUpperCase().trim(),
      isActive: true,
      validFrom: { $lte: now },
      validUntil: { $gte: now },
    });
    if (!coupon) throw ApiError.badRequest('کد تخفیف نامعتبر یا منقضی شده است');

    const scopeCourseIds = [...new Set(calcItems.map((i) => i.course.toString()))];
    const scopeCategoryIds = [
      ...new Set(courses.map((c) => c.category?.toString()).filter((c): c is string => !!c)),
    ];
    const scopeCheck = await validateCouponScope(
      coupon,
      scopeCourseIds,
      scopeCategoryIds,
      userId.toString(),
    );
    if (!scopeCheck.valid) {
      throw ApiError.badRequest(
        scopeCheck.reason || 'کد تخفیف برای این سفارش قابل استفاده نیست',
      );
    }

    const capacityCheck = checkCouponCapacityPrecheck(coupon, userId);
    if (!capacityCheck.allowed) {
      throw ApiError.badRequest(
        capacityCheck.message || 'ظرفیت استفاده از این کد تخفیف تکمیل شده است',
      );
    }

    if (coupon.minPurchase && totalAmount < coupon.minPurchase) {
      throw ApiError.badRequest(
        `حداقل مبلغ خرید برای این کد تخفیف ${coupon.minPurchase.toLocaleString('fa-IR')} تومان است`,
      );
    }

    if (coupon.discountType === 'percentage') {
      discountAmount = Math.round((totalAmount * coupon.discountValue) / 100);
      if (coupon.maxDiscount && discountAmount > coupon.maxDiscount) {
        discountAmount = coupon.maxDiscount;
      }
    } else {
      discountAmount = Math.min(coupon.discountValue, totalAmount);
    }
    discountAmount = Math.max(0, Math.min(discountAmount, totalAmount));
    couponId = coupon._id;
    appliedCoupon = {
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
    };
  }

  const targetFinalBeforeCap = Math.max(0, totalAmount - discountAmount);

  // ۳. توزیع تخفیف با اعمال قطعی سقف ۸۰٪ (`getMinimumAllowedPrice`) حتی برای کوپن ثابت >= جمع سفارش
  let runningAdjusted = 0;
  calcItems = calcItems.map((item, index) => {
    const isLast = index === calcItems.length - 1;
    const ratio = totalAmount > 0 ? item.price / totalAmount : 0;
    const rawAdjusted = isLast
      ? targetFinalBeforeCap - runningAdjusted
      : Math.round(targetFinalBeforeCap * ratio);
    runningAdjusted += rawAdjusted;

    const allowZeroPrice =
      item.isFreeCourse ||
      (targetFinalBeforeCap === 0 &&
        appliedCoupon?.discountType === 'percentage' &&
        appliedCoupon.discountValue === 100);

    const minimumAllowedPrice = item.isFreeCourse
      ? 0
      : getMinimumAllowedPrice(item.originalCoursePrice || item.price);
    const adjustedPrice = allowZeroPrice
      ? 0
      : Math.max(minimumAllowedPrice, Math.max(0, rawAdjusted));

    const instructorShare = Math.round(adjustedPrice * INSTRUCTOR_SHARE_PERCENT);
    return {
      ...item,
      adjustedPrice,
      instructorShare,
      platformShare: adjustedPrice - instructorShare,
    };
  });

  const finalAmount = calcItems.reduce((sum, it) => sum + (it.adjustedPrice ?? it.price), 0);
  discountAmount = Math.max(0, totalAmount - finalAmount);

  const items: IPaymentItem[] = calcItems.map(
    ({ originalCoursePrice: _ignoredPrice, isFreeCourse: _ignoredFree, ...paymentItem }) =>
      paymentItem,
  );

  // ==================== الف) سفارش رایگان (`finalAmount === 0`) ====================
  if (finalAmount === 0) {
    const freeSession = await mongoose.startSession();
    let freePayment: IPayment | null = null;
    try {
      await freeSession.withTransaction(async () => {
        const [created] = await Payment.create(
          [
            {
              user: userId,
              orderNumber: generateOrderNumber(),
              items,
              totalAmount,
              discountAmount,
              finalAmount: 0,
              coupon: couponId,
              campaign: activeCampaign?._id,
              paymentMethod: 'free',
              status: PaymentStatus.SUCCESS,
              gatewayState: 'verified_paid',
              reconcileState: 'done',
              paidAt: new Date(),
              verifiedAt: new Date(),
              finalizedAt: new Date(),
              callbackStatus: 'FREE',
              ipAddress: req.ip,
              userAgent: req.headers['user-agent'],
            },
          ],
          { session: freeSession },
        );
        freePayment = created;

        if (couponId) {
          await consumeCouponImmediatelyAtomically({
            couponId,
            userId,
            paymentId: created._id,
            session: freeSession,
          });
        }

        for (const item of items) {
          const existingRef = await Enrollment.findOne({
            student: userId,
            course: item.course,
            isRefunded: true,
          }).session(freeSession);

          if (existingRef) {
            existingRef.isRefunded = false;
            existingRef.refundedAt = undefined;
            existingRef.refundReason = undefined;
            existingRef.payment = created._id;
            existingRef.pricePaid = 0;
            existingRef.couponUsed = couponId;
            existingRef.campaignUsed = activeCampaign?._id;
            await existingRef.save({ session: freeSession });
          } else {
            await Enrollment.create(
              [
                {
                  student: userId,
                  course: item.course,
                  payment: created._id,
                  pricePaid: 0,
                  couponUsed: couponId,
                  campaignUsed: activeCampaign?._id,
                },
              ],
              { session: freeSession },
            );
          }

          await Course.findByIdAndUpdate(
            item.course,
            { $inc: { totalStudents: 1 } },
            { session: freeSession },
          );
        }

        await removePurchasedCartItemsInSession({
          userId,
          sourceCartItemIds: items.map((it) => it.sourceCartItemId),
          session: freeSession,
        });

        await enqueueNotificationOutbox(
          {
            dedupeKey: `payment_free:${created._id.toString()}`,
            recipient: userId,
            type: NotificationType.ENROLLMENT,
            title: 'ثبت‌نام رایگان موفق',
            message: `ثبت‌نام شما در ${courses.length} دوره با موفقیت انجام شد.`,
            data: { paymentId: created._id.toString() },
          },
          freeSession,
        );
      });
    } finally {
      await freeSession.endSession();
    }

    triggerOutboxDrainAsync();
    return ApiResponse.created(
      res,
      {
        paymentId: freePayment!._id,
        orderNumber: freePayment!.orderNumber,
        status: PaymentStatus.SUCCESS,
        finalAmount: 0,
        payment: freePayment,
      },
      'ثبت‌نام رایگان با موفقیت انجام شد',
    );
  }

  // ==================== ب) پرداخت با کیف پول (`paymentMethod === 'wallet'`) ====================
  if (paymentMethod === 'wallet') {
    const walletSession = await mongoose.startSession();
    let walletPayment: IPayment | null = null;

    try {
      await walletSession.withTransaction(async () => {
        const orderNumber = generateOrderNumber();
        const [created] = await Payment.create(
          [
            {
              user: userId,
              orderNumber,
              items,
              totalAmount,
              discountAmount,
              finalAmount,
              coupon: couponId,
              campaign: activeCampaign?._id,
              paymentMethod: 'wallet',
              status: PaymentStatus.SUCCESS,
              gatewayState: 'verified_paid',
              reconcileState: 'done',
              paidAt: new Date(),
              verifiedAt: new Date(),
              finalizedAt: new Date(),
              callbackStatus: 'WALLET',
              ipAddress: req.ip,
              userAgent: req.headers['user-agent'],
            },
          ],
          { session: walletSession },
        );
        walletPayment = created;

        if (couponId) {
          await consumeCouponImmediatelyAtomically({
            couponId,
            userId,
            paymentId: created._id,
            session: walletSession,
          });
        }

        try {
          await walletService.debit(userId, finalAmount, {
            reason: 'purchase',
            idempotencyKey: `wallet_purchase:${created._id.toString()}`,
            description: `خرید ${courses.length} دوره - سفارش ${orderNumber}`,
            relatedPayment: created._id,
            session: walletSession,
          });
        } catch (err) {
          if (err instanceof InsufficientBalanceError) {
            throw ApiError.badRequest('موجودی کیف پول کافی نیست');
          }
          throw err;
        }

        for (const item of items) {
          const course = courses.find((c) => c._id.toString() === item.course.toString())!;
          const adjusted = item.adjustedPrice ?? item.price;

          const existingRef = await Enrollment.findOne({
            student: userId,
            course: item.course,
            isRefunded: true,
          }).session(walletSession);

          if (existingRef) {
            existingRef.isRefunded = false;
            existingRef.refundedAt = undefined;
            existingRef.refundReason = undefined;
            existingRef.payment = created._id;
            existingRef.pricePaid = adjusted;
            existingRef.couponUsed = couponId;
            existingRef.campaignUsed = activeCampaign?._id;
            await existingRef.save({ session: walletSession });
          } else {
            await Enrollment.create(
              [
                {
                  student: userId,
                  course: item.course,
                  payment: created._id,
                  pricePaid: adjusted,
                  couponUsed: couponId,
                  campaignUsed: activeCampaign?._id,
                },
              ],
              { session: walletSession },
            );
          }

          await Course.findByIdAndUpdate(
            item.course,
            {
              $inc: {
                totalStudents: 1,
                totalRevenue: item.instructorShare,
              },
            },
            { session: walletSession },
          );

          if (item.instructorShare > 0) {
            await walletService.credit(course.instructor, item.instructorShare, {
              reason: 'instructor_share',
              idempotencyKey: `instructor_share:${created._id.toString()}:course:${item.course.toString()}`,
              description: `سهم فروش دوره "${course.title}" - سفارش ${orderNumber}`,
              relatedPayment: created._id,
              relatedCourse: item.course,
              deltaInstructorEarnings: true,
              session: walletSession,
            });
          }
        }

        await removePurchasedCartItemsInSession({
          userId,
          sourceCartItemIds: items.map((it) => it.sourceCartItemId),
          session: walletSession,
        });

        await enqueueNotificationOutbox(
          {
            dedupeKey: `payment_wallet:${created._id.toString()}`,
            recipient: userId,
            type: NotificationType.PAYMENT,
            title: 'پرداخت با کیف پول موفق',
            message: `مبلغ ${finalAmount.toLocaleString('fa-IR')} تومان از کیف پول کسر و ثبت‌نام انجام شد.`,
            data: { paymentId: created._id.toString(), orderNumber },
          },
          walletSession,
        );
      });
    } finally {
      await walletSession.endSession();
    }

    triggerOutboxDrainAsync();
    return ApiResponse.created(
      res,
      {
        paymentId: walletPayment!._id,
        orderNumber: walletPayment!.orderNumber,
        status: PaymentStatus.SUCCESS,
        finalAmount,
        payment: walletPayment,
      },
      'پرداخت از کیف پول با موفقیت انجام شد',
    );
  }

  if (paymentMethod === 'free') {
    throw ApiError.badRequest(
      'ثبت سفارش رایگان فقط برای دوره‌های رایگان (مبلغ نهایی صفر) مجاز است',
    );
  }

  // ==================== ج) پرداخت با درگاه NikPal ====================
  if (!Number.isSafeInteger(finalAmount) || finalAmount <= 0) {
    throw ApiError.badRequest('امکان ایجاد پرداخت درگاهی با مبلغ صفر یا منفی وجود ندارد');
  }

  if (!nikpalConfig.isPaymentEnabled) {
    return ApiResponse.error(res, 'سیستم پرداخت موقتاً غیرفعال است', 503);
  }

  const expectedAmountRial = toGatewayAmountRialOrBadRequest(finalAmount);
  const activeIntentKey = `${userId.toString()}:course-checkout`;
  const scopedIdempotencyKey = rawIdempotencyKey
    ? `${userId.toString()}:${rawIdempotencyKey}`
    : undefined;

  if (scopedIdempotencyKey) {
    const existingByIdem = await Payment.findOne({
      user: userId,
      idempotencyKey: scopedIdempotencyKey,
    });
    if (existingByIdem) {
      if (existingByIdem.gatewayState === 'ambiguous_create') {
        throw ApiError.conflict(
          'وضعیت درخواست پرداخت قبلی در درگاه در حال بررسی است؛ لطفاً چند لحظه صبر کنید',
        );
      }
      if (existingByIdem.status === PaymentStatus.PENDING && existingByIdem.gatewayAuthority) {
        return ApiResponse.success(
          res,
          {
            paymentId: existingByIdem._id,
            orderNumber: existingByIdem.orderNumber,
            finalAmount: existingByIdem.finalAmount,
            gatewayUrl:
              existingByIdem.gatewayUrl ||
              nikpalService.getPaymentUrl(existingByIdem.gatewayAuthority),
          },
          'شما قبلاً درخواست پرداخت داشته‌اید',
        );
      }
    }
  }

  const windowStart = new Date(
    Date.now() - CONCURRENT_PAYMENT_WINDOW_MINUTES * 60 * 1000,
  );
  await Payment.updateMany(
    {
      activeIntentKey,
      createdAt: { $lt: windowStart },
      gatewayState: { $ne: 'ambiguous_create' },
    },
    { $unset: { activeIntentKey: 1 } },
  );

  const existingActive = await Payment.findOne({
    user: userId,
    status: PaymentStatus.PENDING,
    paymentMethod: { $ne: 'wallet-topup' },
    $or: [{ activeIntentKey }, { createdAt: { $gte: windowStart } }],
  }).sort({ createdAt: -1 });

  if (existingActive) {
    if (
      existingActive.gatewayState === 'ambiguous_create' ||
      existingActive.gatewayState === 'initiating'
    ) {
      throw ApiError.conflict(
        'یک درخواست پرداخت در حال ثبت در درگاه است و وضعیت آن هنوز نهایی نشده است؛ از ایجاد تراکنش موازی جلوگیری شد',
      );
    }

    const existingCourseSet = new Set(existingActive.items.map((it) => it.course.toString()));
    const sameCourses =
      existingCourseSet.size === targetCourseIds.length &&
      targetCourseIds.every((id) => existingCourseSet.has(id));
    const sameCoupon = String(existingActive.coupon || '') === String(couponId || '');

    if (
      sameCourses &&
      sameCoupon &&
      existingActive.finalAmount === finalAmount &&
      existingActive.gatewayAuthority
    ) {
      paymentLog('CONCURRENT_PAYMENT_RETURNED', {
        userId: userId.toString(),
        paymentId: existingActive._id.toString(),
      });
      return ApiResponse.success(
        res,
        {
          paymentId: existingActive._id,
          orderNumber: existingActive.orderNumber,
          finalAmount: existingActive.finalAmount,
          gatewayUrl:
            existingActive.gatewayUrl ||
            nikpalService.getPaymentUrl(existingActive.gatewayAuthority),
        },
        'شما قبلاً درخواست پرداخت داشته‌اید',
      );
    }

    if (existingActive.activeIntentKey === activeIntentKey) {
      await Payment.updateOne(
        { _id: existingActive._id, gatewayState: 'redirect_ready' },
        { $unset: { activeIntentKey: 1 } },
      );
    }
  }

  let paymentDoc: IPayment | null = null;
  const createSession = await mongoose.startSession();
  try {
    await createSession.withTransaction(async () => {
      const [created] = await Payment.create(
        [
          {
            user: userId,
            orderNumber: generateOrderNumber(),
            items,
            totalAmount,
            discountAmount,
            finalAmount,
            coupon: couponId,
            campaign: activeCampaign?._id,
            paymentMethod: 'nikpal',
            status: PaymentStatus.PENDING,
            gatewayState: 'initiating',
            reconcileState: 'idle',
            gatewayAmountRial: expectedAmountRial,
            activeIntentKey,
            idempotencyKey: scopedIdempotencyKey,
            metadata: { email: req.user!.email, mobile: req.body.mobile },
            ipAddress: req.ip,
            userAgent: req.headers['user-agent'],
          },
        ],
        { session: createSession },
      );

      if (couponId) {
        await reserveCouponAtomically({
          couponId,
          userId,
          paymentId: created._id,
          session: createSession,
        });
      }

      paymentDoc = created;
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      const winner = await Payment.findOne({
        user: userId,
        status: PaymentStatus.PENDING,
        activeIntentKey,
      });
      if (winner?.gatewayAuthority) {
        return ApiResponse.success(
          res,
          {
            paymentId: winner._id,
            orderNumber: winner.orderNumber,
            finalAmount: winner.finalAmount,
            gatewayUrl:
              winner.gatewayUrl || nikpalService.getPaymentUrl(winner.gatewayAuthority),
          },
          'شما قبلاً درخواست پرداخت داشته‌اید',
        );
      }
      throw ApiError.conflict('یک درخواست پرداخت فعال هم‌زمان در حال پردازش است');
    }
    throw err;
  } finally {
    await createSession.endSession();
  }

  const createdPayment = paymentDoc!;

  try {
    const nikpalResult = await nikpalService.createPayment({
      amountToman: createdPayment.finalAmount,
      orderId: createdPayment.orderNumber,
      callbackUrl: nikpalConfig.callbackUrl,
    });

    const safePaymentUrl = validateNikpalPaymentUrl(nikpalResult.paymentUrl);

    const authorityCollision = await Payment.findOne({
      _id: { $ne: createdPayment._id },
      gatewayAuthority: nikpalResult.paymentId,
    });
    if (authorityCollision) {
      await quarantinePaymentAsFlagged(createdPayment._id, {
        flaggedCode: 'GATEWAY_AUTHORITY_COLLISION',
        flaggedReason: `شناسه درگاه تکراری (${nikpalResult.paymentId}) از NikPal دریافت شد`,
        flaggedDetails: {
          gatewayAuthority: nikpalResult.paymentId,
          existingPaymentId: authorityCollision._id.toString(),
        },
      });
      return ApiResponse.error(res, 'پاسخ ناسازگار از درگاه پرداخت دریافت شد', 502);
    }

    createdPayment.gatewayAuthority = nikpalResult.paymentId;
    createdPayment.gatewayUrl = safePaymentUrl;
    createdPayment.gatewayAmountRial = nikpalResult.amountRial ?? expectedAmountRial;
    createdPayment.gatewayState = 'redirect_ready';
    createdPayment.nextReconcileAt = new Date(Date.now() + 5 * 60 * 1000);
    await createdPayment.save();

    paymentLog('NIKPAL_REQUEST_SUCCESS', {
      userId: userId.toString(),
      courseIds: targetCourseIds.join(','),
      amount: createdPayment.finalAmount,
      paymentId: nikpalResult.paymentId,
    });

    return ApiResponse.success(
      res,
      {
        paymentId: createdPayment._id,
        orderNumber: createdPayment.orderNumber,
        finalAmount: createdPayment.finalAmount,
        gatewayUrl: safePaymentUrl,
      },
      'درخواست پرداخت ایجاد شد',
      201,
    );
  } catch (error: any) {
    const isDefiniteRejection =
      error instanceof NikpalError &&
      (!error.isAmbiguous || error.statusCode === 401 || error.statusCode === 403);

    if (isDefiniteRejection) {
      await markGatewayPaymentTerminalFailed(
        createdPayment._id,
        `${error.message}${error.errorCode ? ` (کد: ${error.errorCode})` : ''}`,
      );

      paymentLog('NIKPAL_REQUEST_FAILED', {
        userId: userId.toString(),
        amount: createdPayment.finalAmount,
        code: error.errorCode,
        statusCode: error.statusCode,
      });

      const clientStatus =
        error.statusCode === 401 || error.statusCode === 403 ? 502 : error.statusCode;
      return ApiResponse.error(res, error.message, clientStatus);
    }

    // خطای مبهم (timeout / شبکه / 5xx): هرگز FAILED نکن، رزرو کوپن را آزاد نکن و کورکورانه retry نزن
    createdPayment.gatewayState = 'ambiguous_create';
    createdPayment.lastVerifyError = sanitizeStringForLog(
      error instanceof Error ? error.message : 'وضعیت نامشخص در ایجاد تراکنش درگاه',
    );
    createdPayment.nextReconcileAt = new Date(Date.now() + 5 * 60 * 1000);
    await createdPayment.save();

    paymentLog('NIKPAL_CREATE_AMBIGUOUS', {
      userId: userId.toString(),
      orderNumber: createdPayment.orderNumber,
      code: error instanceof NikpalError ? error.errorCode : 'AMBIGUOUS_CREATE',
    });

    return ApiResponse.error(
      res,
      'ارتباط با درگاه پرداخت دچار وقفه شد و وضعیت ایجاد تراکنش در حال بررسی است',
      504,
    );
  }
});

// ====================================================================
// 2. CALLBACK (بدون احراز هویت — پارامترهای مرورگر کاملاً غیرقابل‌اعتماد)
// ====================================================================
export const callbackPayment = asyncHandler(async (req: Request, res: Response) => {
  const rawPaymentId =
    (req.query.paymentId as string) ||
    (req.body?.paymentId as string) ||
    (req.query.Authority as string);
  const rawStatus =
    (req.query.status as string) ||
    (req.body?.status as string) ||
    (req.query.Status as string);
  const rawOrderId =
    (req.query.orderId as string) || (req.body?.orderId as string) || undefined;

  const paymentId = typeof rawPaymentId === 'string' ? rawPaymentId.trim() : '';
  const callbackHintStatus = typeof rawStatus === 'string' ? rawStatus.trim().toUpperCase() : '';

  paymentLog('CALLBACK_RECEIVED', {
    paymentId,
    callbackHintStatus,
    orderId: rawOrderId,
    ip: req.ip,
  });

  if (!paymentId) {
    return res.redirect(
      buildCallbackRedirectUrl({ outcome: 'failure', reason: 'invalid_params' }),
    );
  }

  let payment = await Payment.findOne({ gatewayAuthority: paymentId });

  // بازیابی امن orphan callback برای پرداخت‌هایی که در `createPayment` دچار timeout مبهم شده بودند
  if (!payment && rawOrderId) {
    const trimmedOrderId = String(rawOrderId).trim();
    const orphanCandidate = await Payment.findOne({
      orderNumber: trimmedOrderId,
      gatewayState: 'ambiguous_create',
      $or: [{ gatewayAuthority: { $exists: false } }, { gatewayAuthority: null }],
    });
    if (orphanCandidate) {
      payment = orphanCandidate;
    } else {
      // اگر سفارش قبلاً به FLAGGED رفته باشد، هرگز با Callback نهایی نشود؛ فقط نشانه کمکی برای بررسی ادمین ثبت شود
      const flaggedOrphan = await Payment.findOne({
        orderNumber: trimmedOrderId,
        status: PaymentStatus.FLAGGED,
      });
      if (flaggedOrphan) {
        await Payment.updateOne(
          { _id: flaggedOrphan._id, status: PaymentStatus.FLAGGED },
          {
            $set: {
              'flaggedDetails.observedCallbackPaymentId': sanitizeStringForLog(paymentId),
              'flaggedDetails.observedCallbackHintStatus': callbackHintStatus || undefined,
              'flaggedDetails.observedCallbackAt': new Date().toISOString(),
            },
          },
        );
        return res.redirect(
          buildCallbackRedirectUrl({
            outcome: 'failure',
            payment: flaggedOrphan,
            reason: 'under_review',
          }),
        );
      }
    }
  }

  if (!payment) {
    paymentLog('CALLBACK_NOT_FOUND', { paymentId, orderId: rawOrderId });
    return res.redirect(
      buildCallbackRedirectUrl({
        outcome: 'failure',
        reason: 'not_found',
        gatewayPaymentId: paymentId,
      }),
    );
  }

  if (payment.status === PaymentStatus.SUCCESS) {
    return res.redirect(
      buildCallbackRedirectUrl({
        outcome: 'success',
        payment,
        refId: payment.gatewayRefId || '',
      }),
    );
  }

  if (payment.status === PaymentStatus.FLAGGED) {
    return res.redirect(
      buildCallbackRedirectUrl({
        outcome: 'failure',
        payment,
        reason: 'under_review',
      }),
    );
  }

  try {
    if (callbackHintStatus && callbackHintStatus !== 'PAID' && callbackHintStatus !== 'OK') {
      const statusSnap = await nikpalService.getPaymentStatus(paymentId);

      if (
        ['PAID', 'SUCCESS', 'VERIFIED', 'SETTLED'].includes(
          String(statusSnap.status || '').toUpperCase(),
        )
      ) {
        const verifyResult = await nikpalService.verifyPayment(paymentId);
        const { payment: done } = await finalizeGatewayPayment(payment, verifyResult);
        return res.redirect(
          buildCallbackRedirectUrl({
            outcome: 'success',
            payment: done,
            refId: done.gatewayRefId || '',
          }),
        );
      }

      if (
        ['CANCELLED', 'CANCELED', 'FAILED', 'EXPIRED'].includes(
          String(statusSnap.status || '').toUpperCase(),
        ) &&
        statusSnap.orderId === payment.orderNumber
      ) {
        await markGatewayPaymentTerminalFailed(
          payment._id,
          `پرداخت در درگاه ناموفق یا لغو شد (${statusSnap.status})`,
          statusSnap.status,
        );
        if (payment.paymentMethod === 'wallet-topup') {
          return res.redirect(
            buildCallbackRedirectUrl({
              outcome: 'wallet_cancelled',
              payment,
              reason: 'cancelled',
            }),
          );
        }
        return res.redirect(
          buildCallbackRedirectUrl({
            outcome: 'failure',
            payment,
            reason: 'cancelled',
          }),
        );
      }

      return res.redirect(
        buildCallbackRedirectUrl({
          outcome: 'failure',
          payment,
          reason: 'pending_check',
        }),
      );
    }

    const verifyResult = await nikpalService.verifyPayment(paymentId);
    const { payment: finalized } = await finalizeGatewayPayment(payment, verifyResult);
    return res.redirect(
      buildCallbackRedirectUrl({
        outcome: 'success',
        payment: finalized,
        refId: finalized.gatewayRefId || '',
      }),
    );
  } catch (error: any) {
    if (error instanceof GatewayDiscrepancyError) {
      return res.redirect(
        buildCallbackRedirectUrl({
          outcome: 'failure',
          payment,
          reason: 'amount_mismatch',
        }),
      );
    }

    if (error instanceof NikpalError && !error.isAmbiguous && error.isTerminalFailure) {
      await markGatewayPaymentTerminalFailed(
        payment._id,
        error.message || 'تأیید پرداخت توسط درگاه رد شد',
        error.errorCode || 'TERMINAL_VERIFY_REJECTED',
      );
      return res.redirect(
        buildCallbackRedirectUrl({
          outcome: 'failure',
          payment,
          reason: 'verification_failed',
        }),
      );
    }

    await Payment.updateOne(
      { _id: payment._id, status: PaymentStatus.PENDING },
      {
        $inc: { verifyAttemptCount: 1 },
        $set: {
          gatewayState: 'verifying',
          lastVerifyAttemptAt: new Date(),
          lastVerifyError: sanitizeStringForLog(error?.message || 'خطای موقت در تأیید درگاه'),
          nextReconcileAt: new Date(Date.now() + 60 * 1000),
        },
      },
    );

    paymentLog('CALLBACK_AMBIGUOUS_KEEP_PENDING', {
      paymentId: payment._id.toString(),
      code: error instanceof NikpalError ? error.errorCode : 'VERIFY_AMBIGUOUS',
    });

    return res.redirect(
      buildCallbackRedirectUrl({
        outcome: 'failure',
        payment,
        reason: 'pending_verification',
      }),
    );
  }
});

// ====================================================================
// 3. VERIFY ENDPOINT (دارای کنترل مالکیت سخت‌گیرانه)
// ====================================================================
export const verifyPaymentEndpoint = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();

  const rawPaymentId = req.body.paymentId || req.body.authority;
  const paymentId = typeof rawPaymentId === 'string' ? rawPaymentId.trim() : '';

  const payment = await Payment.findOne({ gatewayAuthority: paymentId });
  if (!payment) {
    throw ApiError.notFound('تراکنش یافت نشد');
  }

  const isOwner = payment.user.toString() === req.user._id.toString();
  const isAdmin = req.user.role === UserRole.ADMIN;
  if (!isOwner && !isAdmin) {
    throw ApiError.forbidden('شما دسترسی به این تراکنش ندارید');
  }

  if (payment.status === PaymentStatus.SUCCESS) {
    return ApiResponse.success(
      res,
      {
        paymentId: payment._id,
        orderNumber: payment.orderNumber,
        status: 'PAID',
        amount: payment.gatewayAmountRial ?? tomanToRial(payment.finalAmount),
        referenceId: payment.gatewayRefId,
        refId: payment.gatewayRefId,
        alreadyVerified: true,
        payment,
      },
      'این تراکنش قبلاً تأیید شده است',
    );
  }

  if (payment.status === PaymentStatus.FLAGGED) {
    throw ApiError.conflict(
      payment.flaggedReason ||
        'این تراکنش به دلیل مغایرت مالی در صف بررسی پشتیبانی قرار گرفته است',
    );
  }

  // ⚠️ هرگز `req.body.status` ارسالی از مرورگر را بدون استعلام سرور-به-سرور مبنای FAILED یا SUCCESS قرار نده!
  try {
    const verifyResult = await nikpalService.verifyPayment(paymentId);
    const { payment: finalized, alreadyFinalized } = await finalizeGatewayPayment(
      payment,
      verifyResult,
    );

    return ApiResponse.success(
      res,
      {
        paymentId: finalized._id,
        orderNumber: finalized.orderNumber,
        status: verifyResult.status,
        amount: verifyResult.amount,
        referenceId: finalized.gatewayRefId,
        refId: finalized.gatewayRefId,
        alreadyVerified: alreadyFinalized,
        payment: finalized,
      },
      alreadyFinalized ? 'این تراکنش قبلاً تأیید شده است' : 'پرداخت با موفقیت تأیید شد',
    );
  } catch (error: any) {
    if (error instanceof GatewayDiscrepancyError) {
      throw new ApiError(error.statusCode, error.message);
    }

    if (error instanceof NikpalError && !error.isAmbiguous && error.isTerminalFailure) {
      await markGatewayPaymentTerminalFailed(
        payment._id,
        error.message || 'پرداخت در درگاه ناموفق بود',
        error.errorCode || 'TERMINAL_VERIFY_REJECTED',
      );
      throw ApiError.badRequest(error.message || 'پرداخت در درگاه ناموفق بود');
    }

    await Payment.updateOne(
      { _id: payment._id, status: PaymentStatus.PENDING },
      {
        $inc: { verifyAttemptCount: 1 },
        $set: {
          gatewayState: 'verifying',
          lastVerifyAttemptAt: new Date(),
          lastVerifyError: sanitizeStringForLog(error?.message || 'خطای موقت تأیید پرداخت'),
          nextReconcileAt: new Date(Date.now() + 60 * 1000),
        },
      },
    );

    if (error instanceof ApiError) {
      throw error;
    }

    if (error instanceof NikpalError) {
      const safeStatus = error.statusCode === 504 ? 504 : 502;
      throw new ApiError(
        safeStatus,
        'تأیید تراکنش نزد درگاه هنوز نهایی نشده است؛ سفارش شما در صف بررسی خودکار باقی ماند',
      );
    }

    throw error;
  }
});

// ====================================================================
// 3b. READ-ONLY POLLING STATUS (هرگز تراکنش را نهایی نمی‌کند)
// ====================================================================
export const getPaymentPollingStatus = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();

  const payment = await Payment.findById(req.params.id).select(
    'orderNumber user status gatewayState paymentMethod finalAmount gatewayRefId verifiedAt paidAt flaggedCode failureReason updatedAt',
  );

  if (!payment) {
    throw ApiError.notFound('تراکنش یافت نشد');
  }

  const isOwner = payment.user.toString() === req.user._id.toString();
  const isAdmin = req.user.role === UserRole.ADMIN;
  if (!isOwner && !isAdmin) {
    throw ApiError.forbidden('شما دسترسی به این تراکنش ندارید');
  }

  return ApiResponse.success(res, {
    paymentId: payment._id,
    orderNumber: payment.orderNumber,
    status: payment.status,
    gatewayState: payment.gatewayState,
    paymentMethod: payment.paymentMethod,
    finalAmount: payment.finalAmount,
    refId: payment.gatewayRefId || null,
    verifiedAt: payment.verifiedAt || null,
    paidAt: payment.paidAt || null,
    isUnderReview: payment.status === PaymentStatus.FLAGGED,
    updatedAt: payment.updatedAt,
  });
});

// ====================================================================
// 4. PAYMENT HISTORY
// ====================================================================
export const paymentHistory = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();
  const userId = req.user._id;
  const { page, limit, skip, sort } = getPaginationOptions(req);

  const filter: Record<string, unknown> = { user: userId };
  if (req.query.status) {
    filter.status = req.query.status;
  }

  const payments = await Payment.find(filter)
    .populate('items.course', 'title slug thumbnail')
    .sort(sort)
    .skip(skip)
    .limit(limit);

  const total = await Payment.countDocuments(filter);
  return ApiResponse.paginated(res, payments, page, limit, total, 'تاریخچه پرداخت‌ها');
});

// ====================================================================
// 5. PAYMENT DETAILS
// ====================================================================
export const getPaymentDetails = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();
  const { id } = req.params;

  const payment = await Payment.findOne({ _id: id })
    .populate('items.course', 'title slug thumbnail instructor')
    .populate('coupon', 'code discountType discountValue');

  if (!payment) throw ApiError.notFound('تراکنش یافت نشد');

  const isOwner = payment.user.toString() === req.user._id.toString();
  const isAdmin = req.user.role === UserRole.ADMIN;
  if (!isOwner && !isAdmin) {
    throw ApiError.forbidden('شما دسترسی به این تراکنش ندارید');
  }

  return ApiResponse.success(res, payment);
});

// ====================================================================
// 6. ADMIN: ALL PAYMENTS
// ====================================================================
export const adminAllPayments = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user || req.user.role !== UserRole.ADMIN) {
    throw ApiError.forbidden('فقط ادمین به این بخش دسترسی دارد');
  }

  const { page, limit, skip, sort } = getPaginationOptions(req);
  const filter: Record<string, any> = {};

  if (req.query.status) filter.status = req.query.status;
  if (req.query.paymentMethod) filter.paymentMethod = req.query.paymentMethod;
  if (req.query.courseId) filter['items.course'] = req.query.courseId;
  if (req.query.search) {
    filter.orderNumber = { $regex: String(req.query.search), $options: 'i' };
  }
  if (req.query.startDate || req.query.endDate) {
    filter.createdAt = {};
    if (req.query.startDate) filter.createdAt.$gte = new Date(req.query.startDate as string);
    if (req.query.endDate) filter.createdAt.$lte = new Date(req.query.endDate as string);
  }

  const payments = await Payment.find(filter)
    .populate('user', 'fullName email avatar')
    .populate('items.course', 'title slug thumbnail')
    .sort(sort)
    .skip(skip)
    .limit(limit);

  const total = await Payment.countDocuments(filter);
  return ApiResponse.paginated(res, payments, page, limit, total, 'لیست پرداخت‌ها');
});

// ====================================================================
// 7. ADMIN: PAYMENT STATS
// ====================================================================
export const adminPaymentStats = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user || req.user.role !== UserRole.ADMIN) {
    throw ApiError.forbidden('فقط ادمین به این بخش دسترسی دارد');
  }

  const matchFilter: Record<string, any> = {};
  if (req.query.startDate || req.query.endDate) {
    matchFilter.createdAt = {};
    if (req.query.startDate) matchFilter.createdAt.$gte = new Date(req.query.startDate as string);
    if (req.query.endDate) matchFilter.createdAt.$lte = new Date(req.query.endDate as string);
  }

  // شارژ کیف پول درآمد پلتفرم نیست
  matchFilter.paymentMethod = { $ne: 'wallet-topup' };

  const [statsResult] = await Payment.aggregate([
    { $match: matchFilter },
    {
      $group: {
        _id: null,
        totalTransactions: { $sum: 1 },
        totalRevenue: {
          $sum: { $cond: [{ $eq: ['$status', 'success'] }, '$finalAmount', 0] },
        },
        successCount: { $sum: { $cond: [{ $eq: ['$status', 'success'] }, 1, 0] } },
        failedCount: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
        pendingCount: { $sum: { $cond: [{ $eq: ['$status', 'pending'] }, 1, 0] } },
        reversedCount: { $sum: { $cond: [{ $eq: ['$status', 'reversed'] }, 1, 0] } },
        refundedCount: { $sum: { $cond: [{ $eq: ['$status', 'refunded'] }, 1, 0] } },
        expiredCount: { $sum: { $cond: [{ $eq: ['$status', 'expired'] }, 1, 0] } },
        flaggedCount: { $sum: { $cond: [{ $eq: ['$status', 'flagged'] }, 1, 0] } },
        totalFees: {
          $sum: { $cond: [{ $eq: ['$status', 'success'] }, { $ifNull: ['$fee', 0] }, 0] },
        },
      },
    },
  ]);

  const byStatus = await Payment.aggregate([
    { $match: matchFilter },
    {
      $group: {
        _id: '$status',
        count: { $sum: 1 },
        totalAmount: { $sum: '$finalAmount' },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  const stats = statsResult || {
    totalTransactions: 0,
    totalRevenue: 0,
    successCount: 0,
    failedCount: 0,
    pendingCount: 0,
    reversedCount: 0,
    refundedCount: 0,
    expiredCount: 0,
    flaggedCount: 0,
    totalFees: 0,
  };

  const successRate =
    stats.totalTransactions > 0
      ? Math.round((stats.successCount / stats.totalTransactions) * 100)
      : 0;

  return ApiResponse.success(res, { ...stats, successRate, byStatus });
});

// ====================================================================
// 8. ADMIN: REFUND (کامل یا جزئی)
// ====================================================================
export const adminRefund = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user || req.user.role !== UserRole.ADMIN) {
    throw ApiError.forbidden('فقط ادمین به این بخش دسترسی دارد');
  }

  const { id } = req.params;
  const { reason, courseIds } = req.body;

  if (!reason || typeof reason !== 'string' || reason.trim().length < 5) {
    throw ApiError.badRequest('دلیل بازپرداخت الزامی است (حداقل 5 کاراکتر)');
  }

  const result = await refundService.processRefund(
    id,
    req.user._id.toString(),
    reason,
    Array.isArray(courseIds) && courseIds.length > 0 ? { courseIds } : undefined,
  );

  paymentLog('ADMIN_REFUND', {
    paymentId: id,
    adminId: req.user._id.toString(),
    isPartialRefund: result.isPartialRefund,
    moneyReturned: result.moneyReturned,
    instructorDeducted: result.instructorDeducted,
    couponRestored: result.couponRestored,
  });

  return ApiResponse.success(
    res,
    result,
    result.isPartialRefund
      ? 'بازپرداخت جزئی با موفقیت پردازش شد'
      : 'بازپرداخت با موفقیت پردازش شد',
  );
});

// ====================================================================
// 8b. ADMIN: INSPECT & RESOLVE FLAGGED PAYMENT (گردش‌کار امن تعیین تکلیف FLAGGED)
// ====================================================================
export const adminInspectFlaggedPayment = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user || req.user.role !== UserRole.ADMIN) {
    throw ApiError.forbidden('فقط ادمین به این بخش دسترسی دارد');
  }

  const { id } = req.params;
  const payment = await Payment.findById(id)
    .populate('user', 'fullName email mobile')
    .populate('items.course', 'title price instructor')
    .populate('coupon', 'code discountType discountValue');

  if (!payment) {
    throw ApiError.notFound('تراکنش یافت نشد');
  }

  let liveGatewayStatus: Record<string, unknown> | null = null;
  let gatewayLookupError: string | null = null;

  const candidateGatewayId =
    payment.gatewayAuthority ||
    (typeof req.query.gatewayPaymentId === 'string' && req.query.gatewayPaymentId.trim()) ||
    (typeof (payment.flaggedDetails as any)?.observedCallbackPaymentId === 'string'
      ? String((payment.flaggedDetails as any).observedCallbackPaymentId)
      : '');

  if (candidateGatewayId) {
    try {
      const snap = await nikpalService.getPaymentStatus(candidateGatewayId);
      liveGatewayStatus = {
        paymentId: snap.paymentId,
        orderId: snap.orderId,
        status: snap.status,
        amountRial: snap.amount,
        expectedAmountRial: tomanToRial(payment.finalAmount),
        amountMatches: rialMatchesToman(snap.amount, payment.finalAmount),
        orderMatches: snap.orderId === payment.orderNumber,
        referenceId: snap.referenceId,
        paidAt: snap.paidAt,
      };
    } catch (err: any) {
      gatewayLookupError = sanitizeStringForLog(
        err instanceof Error ? err.message : 'خطا در استعلام وضعیت زنده درگاه',
      );
    }
  }

  return ApiResponse.success(
    res,
    {
      payment,
      liveGatewayStatus,
      gatewayLookupError,
    },
    'اطلاعات بررسی تراکنش قرنطینه‌شده',
  );
});

export const adminResolveFlaggedPayment = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user || req.user.role !== UserRole.ADMIN) {
    throw ApiError.forbidden('فقط ادمین به این بخش دسترسی دارد');
  }

  const { id } = req.params;
  const { action, note, gatewayPaymentId } = req.body;

  if (action !== 'approve' && action !== 'reject') {
    throw ApiError.badRequest('عملیات تعیین تکلیف باید approve یا reject باشد');
  }

  const trimmedNote = typeof note === 'string' ? note.trim() : '';
  if (trimmedNote.length < 5) {
    throw ApiError.badRequest('ثبت توضیح ممیزی مدیریتی الزامی است (حداقل ۵ کاراکتر)');
  }

  const payment = await Payment.findById(id);
  if (!payment) {
    throw ApiError.notFound('تراکنش یافت نشد');
  }

  if (payment.status !== PaymentStatus.FLAGGED) {
    if (
      action === 'approve' &&
      payment.status === PaymentStatus.SUCCESS &&
      payment.flaggedReview?.action === 'approve_with_gateway_verify'
    ) {
      return ApiResponse.success(
        res,
        { payment, alreadyResolved: true },
        'این تراکنش قرنطینه‌شده قبلاً با تأیید درگاه نهایی شده است',
      );
    }
    if (
      action === 'reject' &&
      payment.status === PaymentStatus.FAILED &&
      payment.flaggedReview?.action === 'reject_as_failed'
    ) {
      return ApiResponse.success(
        res,
        { payment, alreadyResolved: true },
        'این تراکنش قرنطینه‌شده قبلاً به‌عنوان ناموفق بسته شده است',
      );
    }
    throw ApiError.conflict(
      `تعیین تکلیف مدیریتی فقط برای تراکنش‌های FLAGGED مجاز است (وضعیت فعلی: ${payment.status})`,
    );
  }

  const adminId = req.user._id;

  // الف) تأیید و بازیابی: منحصراً با Verify معتبر سمت سرور و تطبیق کامل paymentId، orderId و مبلغ ریالی
  if (action === 'approve') {
    let effectiveGatewayPaymentId = '';
    if (payment.gatewayAuthority) {
      if (
        typeof gatewayPaymentId === 'string' &&
        gatewayPaymentId.trim().length > 0 &&
        gatewayPaymentId.trim() !== payment.gatewayAuthority
      ) {
        throw ApiError.badRequest(
          'شناسه درگاه ارسالی با شناسه ثبت‌شده روی تراکنش مطابقت ندارد',
        );
      }
      effectiveGatewayPaymentId = payment.gatewayAuthority;
    } else {
      effectiveGatewayPaymentId =
        typeof gatewayPaymentId === 'string' ? gatewayPaymentId.trim() : '';
      if (!effectiveGatewayPaymentId) {
        throw ApiError.badRequest(
          'این تراکنش فاقد شناسه درگاه است؛ برای استعلام سرور-به-سرور ارسال gatewayPaymentId الزامی است',
        );
      }
      const existingOwner = await Payment.findOne({
        _id: { $ne: payment._id },
        gatewayAuthority: effectiveGatewayPaymentId,
      });
      if (existingOwner) {
        throw ApiError.conflict(
          'این شناسه پرداخت درگاه قبلاً به سفارش دیگری اختصاص یافته است',
        );
      }
    }

    let verifyResult;
    try {
      verifyResult = await nikpalService.verifyPayment(effectiveGatewayPaymentId);
    } catch (err: any) {
      if (err instanceof NikpalError) {
        if (!err.isAmbiguous && err.isTerminalFailure) {
          throw ApiError.badRequest(
            `درگاه پرداخت وضعیت موفق را تأیید نکرد (${err.errorCode || err.statusCode}): ${err.message}`,
          );
        }
        throw new ApiError(
          err.statusCode === 504 ? 504 : 502,
          `خطا در ارتباط با سرور درگاه جهت Verify تراکنش: ${err.message}`,
        );
      }
      throw err;
    }

    const verifiedStatus = String(verifyResult.status || '').toUpperCase();
    if (verifiedStatus !== 'PAID') {
      throw ApiError.conflict(
        `امکان تأیید نهایی وجود ندارد؛ پاسخ Verify سرور درگاه وضعیت ${verifiedStatus || 'UNKNOWN'} را برگرداند (فقط PAID قابل پذیرش است)`,
      );
    }

    if (verifyResult.paymentId !== effectiveGatewayPaymentId) {
      throw ApiError.badRequest(
        'شناسه پرداخت بازگشتی از Verify درگاه با شناسه مورد بررسی مطابقت ندارد',
      );
    }

    if (verifyResult.orderId !== payment.orderNumber) {
      throw ApiError.badRequest(
        `شماره سفارش بازگشتی از Verify درگاه (${verifyResult.orderId}) با سفارش (${payment.orderNumber}) مطابقت ندارد`,
      );
    }

    if (!rialMatchesToman(verifyResult.amount, payment.finalAmount)) {
      throw ApiError.badRequest(
        `مبلغ تأییدشده درگاه (${verifyResult.amount} ریال) با مبلغ سفارش (${tomanToRial(payment.finalAmount)} ریال) مطابقت ندارد؛ امکان تأیید وجود ندارد`,
      );
    }

    try {
      const { payment: recovered, alreadyFinalized } = await finalizeGatewayPayment(
        payment._id,
        verifyResult,
        undefined,
        {
          allowFlaggedAdminRecovery: {
            adminId,
            note: trimmedNote,
            previousFlaggedCode: payment.flaggedCode,
          },
        },
      );

      paymentLog('ADMIN_FLAGGED_APPROVED', {
        paymentId: recovered._id.toString(),
        orderNumber: recovered.orderNumber,
        adminId: adminId.toString(),
        gatewayPaymentId: effectiveGatewayPaymentId,
        previousFlaggedCode: payment.flaggedCode,
      });

      return ApiResponse.success(
        res,
        { payment: recovered, alreadyResolved: alreadyFinalized },
        'تراکنش قرنطینه‌شده پس از تأیید معتبر سرور درگاه با موفقیت نهایی شد',
      );
    } catch (err: any) {
      if (err instanceof GatewayDiscrepancyError) {
        throw new ApiError(err.statusCode, err.message);
      }
      throw err;
    }
  }

  // ب) بستن تراکنش به‌عنوان ناموفق قطعی (`reject`) با محافظت در برابر تراکنش پرداخت‌شده در درگاه
  const checkGatewayId =
    payment.gatewayAuthority ||
    (typeof gatewayPaymentId === 'string' ? gatewayPaymentId.trim() : '');

  if (checkGatewayId) {
    try {
      const statusSnap = await nikpalService.getPaymentStatus(checkGatewayId);
      const gwStatus = String(statusSnap.status || '').toUpperCase();
      if (
        ['PAID', 'SUCCESS', 'VERIFIED', 'SETTLED'].includes(gwStatus) &&
        (!statusSnap.orderId || statusSnap.orderId === payment.orderNumber) &&
        rialMatchesToman(statusSnap.amount, payment.finalAmount)
      ) {
        throw ApiError.conflict(
          `درگاه وضعیت این تراکنش را ${gwStatus} گزارش می‌کند؛ رد کردن تراکنش پرداخت‌شده مجاز نیست`,
        );
      }
    } catch (err: any) {
      if (err instanceof ApiError) throw err;
      if (err instanceof NikpalError && err.errorCode !== 'PAYMENT_NOT_FOUND' && err.isAmbiguous) {
        throw new ApiError(
          502,
          'به دلیل خطای ارتباطی با درگاه، امکان رد قطعی تراکنش در حال حاضر وجود ندارد',
        );
      }
    }
  }

  const session = await mongoose.startSession();
  let rejectedDoc: IPayment | null = null;

  try {
    await session.withTransaction(async () => {
      rejectedDoc = null;
      const txDoc = await Payment.findOne({
        _id: payment._id,
        status: PaymentStatus.FLAGGED,
      }).session(session);
      if (!txDoc) return;

      const now = new Date();
      const prevCode = txDoc.flaggedCode;

      txDoc.status = PaymentStatus.FAILED;
      txDoc.gatewayState = 'terminal_failed';
      txDoc.reconcileState = 'done';
      txDoc.failureReason = sanitizeStringForLog(`رد شده در بررسی مدیریتی: ${trimmedNote}`);
      txDoc.flaggedReview = {
        reviewedBy: adminId,
        reviewedAt: now,
        action: 'reject_as_failed',
        note: sanitizeStringForLog(trimmedNote),
        previousFlaggedCode: prevCode,
      };
      txDoc.activeIntentKey = undefined;
      txDoc.finalizingToken = undefined;
      txDoc.finalizingOwner = undefined;
      txDoc.finalizingLeaseUntil = undefined;
      txDoc.reconcileOwner = undefined;
      txDoc.reconcileLeaseUntil = undefined;

      await txDoc.save({ session });

      if (txDoc.coupon) {
        await releaseCouponReservationAtomically({
          couponId: txDoc.coupon,
          paymentId: txDoc._id,
          session,
        });
      }

      await enqueueNotificationOutbox(
        {
          dedupeKey: `payment_flagged_resolved_reject:${txDoc._id.toString()}`,
          audience: 'admins',
          type: NotificationType.SYSTEM,
          title: 'بستن تراکنش قرنطینه‌شده (FLAGGED -> FAILED)',
          message: `سفارش ${txDoc.orderNumber} پس از بررسی مدیریتی به‌عنوان ناموفق قطعی بسته شد.`,
          data: {
            paymentId: txDoc._id.toString(),
            orderNumber: txDoc.orderNumber,
            adminId: adminId.toString(),
            previousFlaggedCode: prevCode,
          },
        },
        session,
      );

      rejectedDoc = txDoc;
    });
  } finally {
    await session.endSession();
  }

  if (!rejectedDoc) {
    throw ApiError.conflict('وضعیت تراکنش هم‌زمان تغییر کرده است؛ لطفاً صفحه را بازخوانی کنید');
  }

  triggerOutboxDrainAsync();

  paymentLog('ADMIN_FLAGGED_REJECTED', {
    paymentId: payment._id.toString(),
    orderNumber: payment.orderNumber,
    adminId: adminId.toString(),
  });

  return ApiResponse.success(
    res,
    { payment: rejectedDoc, alreadyResolved: false },
    'تراکنش قرنطینه‌شده پس از بررسی مدیریتی به‌عنوان ناموفق بسته شد',
  );
});

// ====================================================================
// 9. FEE CALCULATION
// ====================================================================
export const calculateFee = asyncHandler(async (req: Request, res: Response) => {
  const { amount } = req.body;
  const amountNum = Number(amount);
  if (!Number.isSafeInteger(amountNum) || amountNum <= 0) {
    return ApiResponse.error(res, 'مبلغ نامعتبر', 422);
  }

  let amountRial: number;
  try {
    amountRial = toGatewayAmountRial(amountNum);
  } catch (err) {
    if (err instanceof RangeError) {
      return ApiResponse.error(res, err.message, 422);
    }
    throw err;
  }

  return ApiResponse.success(res, {
    amount: amountNum,
    amountRial,
    fee: 0,
    totalWithFee: amountNum,
    note: 'کارمزد درگاه NikPal در لحظه پرداخت توسط درگاه محاسبه می‌شود',
  });
});

// ====================================================================
// 10. INQUIRY (استعلام خواندنی وضعیت — هرگز تراکنش را SUCCESS نمی‌کند)
// ====================================================================
export const inquiryPayment = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();
  const { id } = req.params;

  const payment = await Payment.findOne({ _id: id });
  if (!payment) throw ApiError.notFound('تراکنش یافت نشد');

  const isOwner = payment.user.toString() === req.user._id.toString();
  const isAdmin = req.user.role === UserRole.ADMIN;
  if (!isOwner && !isAdmin) throw ApiError.forbidden('شما دسترسی به این تراکنش ندارید');

  if (!payment.gatewayAuthority) {
    throw ApiError.badRequest('این تراکنش شناسه درگاه ندارد');
  }

  try {
    const status = await nikpalService.getPaymentStatus(payment.gatewayAuthority);
    return ApiResponse.success(res, {
      paymentId: payment._id,
      authority: payment.gatewayAuthority,
      localStatus: payment.status,
      status: status.status,
      amount: status.amount,
      referenceId: status.referenceId,
      createdAt: status.createdAt,
      paidAt: status.paidAt,
    });
  } catch (error) {
    if (error instanceof NikpalError) {
      const safeCode =
        error.statusCode === 401 || error.statusCode === 403 ? 502 : error.statusCode;
      return ApiResponse.error(res, error.message, safeCode);
    }
    return ApiResponse.error(
      res,
      error instanceof Error ? error.message : 'خطا در استعلام پرداخت',
      502,
    );
  }
});

// ====================================================================
// 11. REVERSE (Admin only — متصل به سرویس واحد بازپرداخت)
// ====================================================================
export const reversePaymentEndpoint = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user || req.user.role !== UserRole.ADMIN) {
    throw ApiError.forbidden('فقط ادمین به این بخش دسترسی دارد');
  }

  const { id } = req.params;
  const { reason } = req.body;

  const finalReason =
    typeof reason === 'string' && reason.trim().length >= 5
      ? reason.trim()
      : 'برگشت توسط ادمین';

  const result = await refundService.processRefund(id, req.user._id.toString(), finalReason);

  paymentLog('REVERSE_ENDPOINT', {
    paymentId: id,
    adminId: req.user._id.toString(),
    moneyReturned: result.moneyReturned,
    instructorDeducted: result.instructorDeducted,
  });

  return ApiResponse.success(res, result, 'بازپرداخت با موفقیت پردازش شد');
});

// ====================================================================
// 12. EXPIRE PENDING PAYMENTS (امن در برابر رکوردهای مبهم و رزرو کوپن)
// ====================================================================
export const expirePendingPayments = async (): Promise<number> => {
  const now = new Date();
  const expiryDate = new Date(now.getTime() - PENDING_EXPIRY_MINUTES * 60 * 1000);

  // فقط پرداخت‌های غیردرگاهی یا فاقد gatewayAuthority غیرمبهم را منقضی کن؛
  // پرداخت‌های دارای gatewayAuthority یا در وضعیت ambiguous_create باید صرفاً توسط موتور آشتی بررسی شوند!
  const candidates = await Payment.find({
    status: PaymentStatus.PENDING,
    createdAt: { $lt: expiryDate },
    gatewayState: { $nin: ['ambiguous_create', 'verifying'] },
    $or: [{ gatewayAuthority: { $exists: false } }, { gatewayAuthority: null }],
    $and: [
      {
        $or: [
          { finalizingLeaseUntil: { $exists: false } },
          { finalizingLeaseUntil: null },
          { finalizingLeaseUntil: { $lte: now } },
        ],
      },
      {
        $or: [
          { reconcileLeaseUntil: { $exists: false } },
          { reconcileLeaseUntil: null },
          { reconcileLeaseUntil: { $lte: now } },
        ],
      },
    ],
  }).limit(100);

  let expiredCount = 0;
  for (const item of candidates) {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const updated = await Payment.findOneAndUpdate(
          { _id: item._id, status: PaymentStatus.PENDING },
          {
            $set: {
              status: PaymentStatus.EXPIRED,
              reconcileState: 'done',
              failureReason: 'پرداخت در مهلت مقرر انجام نشد',
            },
            $unset: { activeIntentKey: 1 },
          },
          { new: true, session },
        );
        if (!updated) return;
        if (updated.coupon) {
          await releaseCouponReservationAtomically({
            couponId: updated.coupon,
            paymentId: updated._id,
            session,
          });
        }
        expiredCount += 1;
      });
    } finally {
      await session.endSession();
    }
  }

  return expiredCount;
};
