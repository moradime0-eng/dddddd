/**
 * 🔄 موتور آشتی چند-worker ایمن پرداخت‌های درگاه NikPal — فاز ۴
 *
 * ویژگی‌های کلیدی:
 *  ۱. ادعای اتمیک (`findOneAndUpdate`) + اجاره زمانی (`reconcileLeaseUntil`) + توکن حصارکشی
 *     (`reconcileFencingToken`)؛ ایمن در برابر اجرای هم‌زمان چندین نمونه سرور یا PM2 cluster.
 *  ۲. تفسیر دقیق وضعیت‌های واقعی NikPal (`PAID`, `VERIFIED`, `PENDING`, `REDIRECTED`,
 *     `CANCELLED`, `FAILED`, `EXPIRED`) بدون اتکا به حدس یا تبدیل خطای مبهم به `FAILED`.
 *  ۳. نهایی‌سازی پرداخت موفق منحصراً از طریق `verifyPayment` + `finalizeGatewayPayment`.
 *  ۴. تشخیص گیر کردن در وضعیت میانی `VERIFIED` و قرنطینه اتمیک به `FLAGGED` همراه با هشدار ادمین.
 *  ۵. مدیریت شفاف محدودیت معماری NikPal در timeout مرحله `createPayment`:
 *     چون Merchant API درگاه endpoint جستجو بر اساس `orderId` ندارد، تراکنش‌های `ambiguous_create`
 *     فاقد `gatewayAuthority` پس از مهلت انتظار برای callback احتمالی، به `FLAGGED` منتقل می‌شوند
 *     تا توسط ادمین در پنل پذیرنده بررسی شوند و هرگز بی‌سروصدا `FAILED` نمی‌گردند.
 */

import cron from 'node-cron';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import Payment, { IPayment } from '../models/Payment';
import Coupon from '../models/Coupon';
import { PaymentStatus } from '../types';
import {
  nikpalService,
  NikpalError,
  sanitizeNikpalForLog,
  sanitizeStringForLog,
} from '../services/nikpal.service';
import {
  finalizeGatewayPayment,
  GatewayDiscrepancyError,
  ReconcileFencedOutError,
  markGatewayPaymentTerminalFailed,
  quarantinePaymentAsFlagged,
} from '../controllers/paymentController';
import {
  releaseCouponReservationAtomically,
  sweepOrphanedCouponReservationsAtomically,
  SweepOrphanedCouponOptions,
} from '../services/coupon.service';

export interface ReconciliationRunOptions {
  workerId?: string;
  batchSize?: number;
  leaseDurationMs?: number;
  minAgeMs?: number;
  abandonedPendingMaxAgeMs?: number;
  ambiguousCreateMaxAgeMs?: number;
  maxLongTailAttempts?: number;
  maxNotFoundAttempts?: number;
  now?: Date;
}

export interface ReconciliationStats {
  workerId: string;
  claimed: number;
  recovered: number;
  terminalFailed: number;
  expired: number;
  flagged: number;
  rescheduled: number;
  fencedOut: number;
}

const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_MIN_AGE_MS = 5 * 60 * 1000; // ۵ دقیقه مهلت عادی حضور کاربر در صفحه بانک
const DEFAULT_ABANDONED_PENDING_MAX_AGE_MS = 45 * 60 * 1000; // ۴۵ دقیقه برای رها شدن در PENDING/REDIRECTED
const DEFAULT_AMBIGUOUS_CREATE_MAX_AGE_MS = 60 * 60 * 1000; // ۶۰ دقیقه مهلت بازگشت احتمالی orphan callback
const DEFAULT_MAX_LONG_TAIL_ATTEMPTS = 24;
const DEFAULT_MAX_NOT_FOUND_ATTEMPTS = 5;

function computeReconcileBackoffMs(attemptCount: number): number {
  const safeAttempt = Math.max(1, attemptCount);
  // ۲ دقیقه، ۴ دقیقه، ۸ دقیقه ... تا سقف ۳۰ دقیقه
  return Math.min(30 * 60 * 1000, Math.pow(2, Math.min(safeAttempt, 5)) * 60 * 1000);
}

/**
 * ادعای اتمیک یک رکورد پرداخت آماده آشتی همراه با افزایش `reconcileFencingToken`
 */
export async function claimNextPaymentForReconciliation(params: {
  workerId: string;
  now: Date;
  leaseDurationMs: number;
  minAgeMs: number;
}): Promise<IPayment | null> {
  const { workerId, now, leaseDurationMs, minAgeMs } = params;
  const cutoffCreatedAt = new Date(now.getTime() - minAgeMs);
  const leaseUntil = new Date(now.getTime() + leaseDurationMs);

  return Payment.findOneAndUpdate(
    {
      status: PaymentStatus.PENDING,
      paymentMethod: { $in: ['nikpal', 'zarinpal', 'wallet-topup'] },
      reconcileState: { $nin: ['done', 'flagged'] },
      createdAt: { $lte: cutoffCreatedAt },
      $and: [
        {
          $or: [
            { nextReconcileAt: { $exists: false } },
            { nextReconcileAt: null },
            { nextReconcileAt: { $lte: now } },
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
    },
    {
      $set: {
        reconcileState: 'processing',
        reconcileOwner: workerId,
        reconcileLeaseUntil: leaseUntil,
        lastReconciledAt: now,
      },
      $inc: {
        reconcileFencingToken: 1,
        reconcileAttemptCount: 1,
      },
    },
    {
      sort: { nextReconcileAt: 1, createdAt: 1 },
      new: true,
    },
  );
}

/**
 * زمان‌بندی مجدد با بررسی سخت‌گیرانه توکن حصارکشی (`reconcileFencingToken`)
 */
async function rescheduleWithFencing(params: {
  paymentId: mongoose.Types.ObjectId;
  fencingToken: number;
  nextReconcileAt: Date;
  lastError?: string;
}): Promise<boolean> {
  const update: Record<string, unknown> = {
    $set: {
      reconcileState: 'idle',
      nextReconcileAt: params.nextReconcileAt,
      ...(params.lastError
        ? { lastVerifyError: sanitizeStringForLog(params.lastError) }
        : {}),
    },
    $unset: {
      reconcileOwner: 1,
      reconcileLeaseUntil: 1,
    },
  };

  const res = await Payment.updateOne(
    {
      _id: params.paymentId,
      status: PaymentStatus.PENDING,
      reconcileFencingToken: params.fencingToken,
    },
    update,
  );
  return res.modifiedCount === 1;
}

/**
 * منقضی کردن امن پرداخت رهاشده در درگاه (`EXPIRED`) با بررسی fencing و آزادسازی رزرو کوپن.
 * توجه: اگر پس از این انقضا یک callback دیرهنگام واقعاً پرداخت‌شده (`PAID`) برسد،
 * `callbackPayment` و `finalizeGatewayPayment` همچنان وضعیت `EXPIRED` را بازیابی و نهایی می‌کنند!
 */
async function expireAbandonedPendingWithFencing(params: {
  payment: IPayment;
  fencingToken: number;
  gatewayStatus: string;
}): Promise<boolean> {
  const session = await mongoose.startSession();
  let expired = false;

  try {
    await session.withTransaction(async () => {
      const updated = await Payment.findOneAndUpdate(
        {
          _id: params.payment._id,
          status: PaymentStatus.PENDING,
          reconcileFencingToken: params.fencingToken,
        },
        {
          $set: {
            status: PaymentStatus.EXPIRED,
            reconcileState: 'done',
            callbackStatus: params.gatewayStatus,
            failureReason: `عدم تکمیل پرداخت در درگاه در مهلت مقرر (وضعیت درگاه: ${params.gatewayStatus})`,
          },
          $unset: {
            activeIntentKey: 1,
            reconcileOwner: 1,
            reconcileLeaseUntil: 1,
          },
        },
        { new: true, session },
      );

      if (!updated) {
        return;
      }

      if (updated.coupon) {
        await releaseCouponReservationAtomically({
          couponId: updated.coupon,
          paymentId: updated._id,
          session,
        });
      }

      expired = true;
    });
  } finally {
    await session.endSession();
  }

  return expired;
}

/**
 * پردازش یک پرداخت ادعاشده توسط یک worker آشتی
 */
export async function processClaimedReconciliationPayment(
  claimed: IPayment,
  options?: ReconciliationRunOptions,
): Promise<'recovered' | 'terminalFailed' | 'expired' | 'flagged' | 'rescheduled' | 'fencedOut'> {
  const now = options?.now || new Date();
  const fencingToken = claimed.reconcileFencingToken || 1;
  const abandonedMaxAgeMs =
    options?.abandonedPendingMaxAgeMs ?? DEFAULT_ABANDONED_PENDING_MAX_AGE_MS;
  const ambiguousCreateMaxAgeMs =
    options?.ambiguousCreateMaxAgeMs ?? DEFAULT_AMBIGUOUS_CREATE_MAX_AGE_MS;
  const maxLongTailAttempts =
    options?.maxLongTailAttempts ?? DEFAULT_MAX_LONG_TAIL_ATTEMPTS;
  const maxNotFoundAttempts =
    options?.maxNotFoundAttempts ?? DEFAULT_MAX_NOT_FOUND_ATTEMPTS;

  const currentSnap = await Payment.findById(claimed._id).select(
    'status reconcileFencingToken',
  );
  if (!currentSnap || currentSnap.reconcileFencingToken !== fencingToken) {
    return 'fencedOut';
  }
  if (currentSnap.status !== PaymentStatus.PENDING) {
    return 'fencedOut';
  }

  const createdAtMs = new Date(claimed.createdAt || now).getTime();
  const ageMs = Math.max(0, now.getTime() - createdAtMs);

  // ۱. مدیریت رکوردهای فاقد `gatewayAuthority` (ناشی از timeout در `createPayment`)
  if (!claimed.gatewayAuthority) {
    if (claimed.gatewayState === 'ambiguous_create' && ageMs < ambiguousCreateMaxAgeMs) {
      const nextAt = new Date(
        now.getTime() + computeReconcileBackoffMs(claimed.reconcileAttemptCount || 1),
      );
      const ok = await rescheduleWithFencing({
        paymentId: claimed._id,
        fencingToken,
        nextReconcileAt: nextAt,
      });
      return ok ? 'rescheduled' : 'fencedOut';
    }

    // محدودیت صریح API درگاه NikPal: جستجو بر اساس `orderId` وجود ندارد -> قرنطینه به FLAGGED با حصارکشی اتمیک
    const quarantined = await quarantinePaymentAsFlagged(claimed._id, {
      flaggedCode: 'AMBIGUOUS_CREATE_UNRESOLVED',
      flaggedReason:
        'تراکنش در مرحله ایجاد درگاه دچار وقفه شد و فاقد شناسه paymentId است؛ به دلیل عدم وجود endpoint جستجو با orderId در NikPal نیازمند بررسی پنل پذیرنده است',
      flaggedDetails: {
        orderNumber: claimed.orderNumber,
        gatewayState: claimed.gatewayState,
        ageMinutes: Math.round(ageMs / 60_000),
      },
      expectedReconcileFencingToken: fencingToken,
    });
    return quarantined ? 'flagged' : 'fencedOut';
  }

  const handleInProgressGatewayState = async (
    gatewayStatusLabel: string,
    lastErrorMsg?: string,
  ): Promise<'expired' | 'rescheduled' | 'fencedOut'> => {
    if (ageMs >= abandonedMaxAgeMs) {
      const didExpire = await expireAbandonedPendingWithFencing({
        payment: claimed,
        fencingToken,
        gatewayStatus: gatewayStatusLabel || 'PENDING',
      });
      return didExpire ? 'expired' : 'fencedOut';
    }

    const nextAt = new Date(
      now.getTime() + computeReconcileBackoffMs(claimed.reconcileAttemptCount || 1),
    );
    const rescheduled = await rescheduleWithFencing({
      paymentId: claimed._id,
      fencingToken,
      nextReconcileAt: nextAt,
      lastError: lastErrorMsg,
    });
    return rescheduled ? 'rescheduled' : 'fencedOut';
  };

  // ۲. استعلام وضعیت واقعی از NikPal و تصمیم‌گیری بر اساس قرارداد مستند/سورس
  try {
    const statusSnap = await nikpalService.getPaymentStatus(claimed.gatewayAuthority);

    // بررسی حصارکشی پس از بازگشت تماس شبکه‌ای (اگر worker دیگری در حین شبکه اجاره را گرفته باشد)
    const postNetworkDoc = await Payment.findById(claimed._id).select(
      'status reconcileFencingToken',
    );
    if (!postNetworkDoc || postNetworkDoc.reconcileFencingToken !== fencingToken) {
      return 'fencedOut';
    }
    if (postNetworkDoc.status === PaymentStatus.SUCCESS) {
      return 'recovered';
    }

    if (statusSnap.paymentId !== claimed.gatewayAuthority) {
      const quarantined = await quarantinePaymentAsFlagged(claimed._id, {
        flaggedCode: 'GATEWAY_DISCREPANCY_PAYMENT_ID',
        flaggedReason: `عدم تطابق شناسه پرداخت در آشتی: انتظار ${claimed.gatewayAuthority}، دریافتی ${statusSnap.paymentId}`,
        flaggedDetails: { expected: claimed.gatewayAuthority, actual: statusSnap.paymentId },
        expectedReconcileFencingToken: fencingToken,
      });
      return quarantined ? 'flagged' : 'fencedOut';
    }

    if (statusSnap.orderId && statusSnap.orderId !== claimed.orderNumber) {
      const quarantined = await quarantinePaymentAsFlagged(claimed._id, {
        flaggedCode: 'GATEWAY_DISCREPANCY_ORDER_ID',
        flaggedReason: `عدم تطابق شماره سفارش در آشتی: انتظار ${claimed.orderNumber}، دریافتی ${statusSnap.orderId}`,
        flaggedDetails: { expected: claimed.orderNumber, actual: statusSnap.orderId },
        expectedReconcileFencingToken: fencingToken,
      });
      return quarantined ? 'flagged' : 'fencedOut';
    }

    const gwStatus = String(statusSnap.status || '').trim().toUpperCase();

    // ۲-الف) پرداخت موفق یا در وضعیت میانی VERIFIED -> فراخوانی اجباری verifyPayment با حصارکشی اتمیک
    if (['PAID', 'SUCCESS', 'SETTLED', 'VERIFIED'].includes(gwStatus)) {
      const verifyResult = await nikpalService.verifyPayment(claimed.gatewayAuthority);
      await finalizeGatewayPayment(claimed, verifyResult, undefined, {
        expectedReconcileFencingToken: fencingToken,
      });
      return 'recovered';
    }

    // ۲-ب) در قرارداد واقعی NikPal، وضعیت `REDIRECTED_TO_BANK` و `CALLBACK_RECEIVED` بدون رسیدن Callback
    // نیازمند فراخوانی فعالانه `verifyPayment` هستند تا NikPal استعلام PSP (`verifyTransaction`) را اجرا کند.
    if (gwStatus === 'REDIRECTED_TO_BANK' || gwStatus === 'CALLBACK_RECEIVED') {
      try {
        const verifyResult = await nikpalService.verifyPayment(claimed.gatewayAuthority);
        const verifyStatus = String(verifyResult.status || '').trim().toUpperCase();

        if (['PAID', 'VERIFIED'].includes(verifyStatus)) {
          await finalizeGatewayPayment(claimed, verifyResult, undefined, {
            expectedReconcileFencingToken: fencingToken,
          });
          return 'recovered';
        }

        if (['PENDING', 'REDIRECTED_TO_BANK', 'REDIRECTED'].includes(verifyStatus)) {
          return handleInProgressGatewayState(gwStatus);
        }

        // وضعیت غیرمنتظره در پاسخ verify (مانند VERIFY_FAILED یا UNKNOWN) -> قرنطینه امن
        const quarantined = await quarantinePaymentAsFlagged(claimed._id, {
          flaggedCode: 'GATEWAY_UNEXPECTED_VERIFY_STATUS',
          flaggedReason: `پاسخ غیرمنتظره Verify درگاه (${verifyStatus || 'EMPTY'}) برای تراکنش در وضعیت ${gwStatus}`,
          flaggedDetails: {
            gatewayAuthority: claimed.gatewayAuthority,
            statusBeforeVerify: gwStatus,
            verifyStatus,
          },
          expectedReconcileFencingToken: fencingToken,
        });
        return quarantined ? 'flagged' : 'fencedOut';
      } catch (verifyErr: any) {
        if (verifyErr instanceof ReconcileFencedOutError) {
          return 'fencedOut';
        }
        if (verifyErr instanceof GatewayDiscrepancyError) {
          throw verifyErr;
        }
        // اگر NikPal صراحتاً اعلام کرد کاربر هنوز در بانک است یا پرداخت تکمیل نشده، زمان‌بندی مجدد / انقضای امن شود
        if (
          verifyErr instanceof NikpalError &&
          (verifyErr.errorCode === 'PAYMENT_PENDING' ||
            verifyErr.errorCode === 'GATEWAY_VERIFY_PENDING')
        ) {
          return handleInProgressGatewayState(gwStatus, verifyErr.message);
        }
        throw verifyErr;
      }
    }

    // ۲-ج) وضعیت `VERIFY_FAILED` در NikPal: هرگز کورکورانه FAILED نشود؛ ابتدا تلاش مجدد Verify و در صورت تداوم -> FLAGGED
    if (gwStatus === 'VERIFY_FAILED') {
      try {
        const verifyResult = await nikpalService.verifyPayment(claimed.gatewayAuthority);
        const verifyStatus = String(verifyResult.status || '').trim().toUpperCase();

        if (['PAID', 'VERIFIED'].includes(verifyStatus)) {
          await finalizeGatewayPayment(claimed, verifyResult, undefined, {
            expectedReconcileFencingToken: fencingToken,
          });
          return 'recovered';
        }
      } catch (verifyErr: any) {
        if (verifyErr instanceof ReconcileFencedOutError) {
          return 'fencedOut';
        }
        if (verifyErr instanceof GatewayDiscrepancyError) {
          throw verifyErr;
        }
        if (
          verifyErr instanceof NikpalError &&
          !verifyErr.isAmbiguous &&
          verifyErr.isTerminalFailure &&
          verifyErr.errorCode !== 'VERIFY_FAILED'
        ) {
          const marked = await markGatewayPaymentTerminalFailed(
            claimed._id,
            verifyErr.message || 'رد قطعی تراکنش در تلاش مجدد Verify',
            verifyErr.errorCode || 'TERMINAL_VERIFY_REJECTED',
            { expectedReconcileFencingToken: fencingToken },
          );
          return marked ? 'terminalFailed' : 'fencedOut';
        }
      }

      if ((claimed.reconcileAttemptCount || 1) >= 3) {
        const quarantined = await quarantinePaymentAsFlagged(claimed._id, {
          flaggedCode: 'GATEWAY_VERIFY_FAILED_UNRESOLVED',
          flaggedReason:
            'تراکنش در درگاه NikPal در وضعیت VERIFY_FAILED باقی مانده و نیازمند بررسی تسویه یا برگشت وجه در پنل پذیرنده است',
          flaggedDetails: {
            gatewayAuthority: claimed.gatewayAuthority,
            reconcileAttemptCount: claimed.reconcileAttemptCount,
          },
          callbackStatus: 'VERIFY_FAILED',
          expectedReconcileFencingToken: fencingToken,
        });
        return quarantined ? 'flagged' : 'fencedOut';
      }

      const nextAt = new Date(
        now.getTime() + computeReconcileBackoffMs(claimed.reconcileAttemptCount || 1),
      );
      const ok = await rescheduleWithFencing({
        paymentId: claimed._id,
        fencingToken,
        nextReconcileAt: nextAt,
        lastError: 'وضعیت درگاه VERIFY_FAILED — در انتظار تلاش مجدد Verify',
      });
      return ok ? 'rescheduled' : 'fencedOut';
    }

    // ۲-د) پرداخت صراحتاً لغو یا رد شده در درگاه -> FAILED قطعی با حصارکشی اتمیک + آزادسازی کوپن
    if (['CANCELLED', 'CANCELED', 'FAILED', 'EXPIRED'].includes(gwStatus)) {
      const marked = await markGatewayPaymentTerminalFailed(
        claimed._id,
        `عدم موفقیت تراکنش طبق استعلام درگاه (${gwStatus})`,
        gwStatus,
        { expectedReconcileFencingToken: fencingToken },
      );
      return marked ? 'terminalFailed' : 'fencedOut';
    }

    // ۲-هـ) وضعیت در جریان عادی (`PENDING`, `CREATED`, `INITIATED`, `REDIRECTED`)
    if (['PENDING', 'CREATED', 'INITIATED', 'REDIRECTED'].includes(gwStatus)) {
      return handleInProgressGatewayState(gwStatus);
    }

    // ۲-و) وضعیت `UNKNOWN` یا هر وضعیت ناشناخته خارج از قرارداد -> قرنطینه فوری به FLAGGED با حصارکشی اتمیک
    const quarantined = await quarantinePaymentAsFlagged(claimed._id, {
      flaggedCode: 'GATEWAY_UNKNOWN_STATUS',
      flaggedReason: `درگاه وضعیت ناشناخته یا مبهم (${gwStatus || 'EMPTY'}) برگرداند؛ از حدس وضعیت خودداری و به صف بررسی منتقل شد`,
      flaggedDetails: {
        gatewayAuthority: claimed.gatewayAuthority,
        rawStatus: statusSnap.status,
      },
      callbackStatus: gwStatus || 'UNKNOWN',
      expectedReconcileFencingToken: fencingToken,
    });
    return quarantined ? 'flagged' : 'fencedOut';
  } catch (error: any) {
    if (error instanceof ReconcileFencedOutError) {
      return 'fencedOut';
    }

    if (error instanceof GatewayDiscrepancyError) {
      const snap = await Payment.findById(claimed._id).select(
        'status reconcileFencingToken',
      );
      if (snap && snap.status !== PaymentStatus.FLAGGED && snap.reconcileFencingToken !== fencingToken) {
        return 'fencedOut';
      }
      return 'flagged';
    }

    // خطای قطعی verify (مانند PAYMENT_CANCELLED / CALLBACK_FAILED) با حصارکشی اتمیک
    if (error instanceof NikpalError && !error.isAmbiguous && error.isTerminalFailure) {
      const marked = await markGatewayPaymentTerminalFailed(
        claimed._id,
        error.message || 'رد قطعی تراکنش در آشتی درگاه',
        error.errorCode || 'TERMINAL_RECONCILE_REJECTED',
        { expectedReconcileFencingToken: fencingToken },
      );
      return marked ? 'terminalFailed' : 'fencedOut';
    }

    // خطای تکرارشونده PAYMENT_NOT_FOUND (۴۰۴ درگاه ممکن است ناشی از کلید اشتباه یا عدم ثبت باشد)
    if (error instanceof NikpalError && error.errorCode === 'PAYMENT_NOT_FOUND') {
      const updatedNotFound = await Payment.findOneAndUpdate(
        {
          _id: claimed._id,
          status: PaymentStatus.PENDING,
          reconcileFencingToken: fencingToken,
        },
        { $inc: { verifyAttemptCount: 1 } },
        { new: true },
      );
      if (!updatedNotFound) return 'fencedOut';

      if ((updatedNotFound.verifyAttemptCount || 0) >= maxNotFoundAttempts) {
        const quarantined = await quarantinePaymentAsFlagged(claimed._id, {
          flaggedCode: 'GATEWAY_PAYMENT_NOT_FOUND_REPEATED',
          flaggedReason: `درگاه NikPal پس از ${updatedNotFound.verifyAttemptCount} استعلام متوالی کد PAYMENT_NOT_FOUND برگرداند`,
          flaggedDetails: {
            gatewayAuthority: claimed.gatewayAuthority,
            verifyAttemptCount: updatedNotFound.verifyAttemptCount,
          },
          expectedReconcileFencingToken: fencingToken,
        });
        return quarantined ? 'flagged' : 'fencedOut';
      }
    }

    // سقف تلاش‌های long-tail در خطاهای مبهم مداوم -> قرنطینه به FLAGGED با هشدار ادمین و حصارکشی اتمیک
    if ((claimed.reconcileAttemptCount || 0) >= maxLongTailAttempts) {
      const quarantined = await quarantinePaymentAsFlagged(claimed._id, {
        flaggedCode: 'RECONCILIATION_EXHAUSTED',
        flaggedReason: `تراکنش پس از ${claimed.reconcileAttemptCount} تلاش آشتی به دلیل خطاهای مبهم مداوم نهایی نشد و نیازمند بررسی ادمین است`,
        flaggedDetails: {
          gatewayAuthority: claimed.gatewayAuthority,
          lastError: sanitizeStringForLog(error?.message || 'خطای نامشخص'),
        },
        expectedReconcileFencingToken: fencingToken,
      });
      return quarantined ? 'flagged' : 'fencedOut';
    }

    const nextAt = new Date(
      now.getTime() + computeReconcileBackoffMs(claimed.reconcileAttemptCount || 1),
    );
    const ok = await rescheduleWithFencing({
      paymentId: claimed._id,
      fencingToken,
      nextReconcileAt: nextAt,
      lastError: error?.message || 'خطای موقت در آشتی با درگاه',
    });
    return ok ? 'rescheduled' : 'fencedOut';
  }
}

/**
 * اجرای یک دور کامل آشتی برای یک worker
 */
export async function reconcilePendingPayments(
  options?: ReconciliationRunOptions,
): Promise<ReconciliationStats> {
  const workerId =
    options?.workerId || `reconciler-${process.pid}-${uuidv4().slice(0, 8)}`;
  const batchSize = options?.batchSize ?? DEFAULT_BATCH_SIZE;
  const leaseDurationMs = options?.leaseDurationMs ?? DEFAULT_LEASE_MS;
  const minAgeMs = options?.minAgeMs ?? DEFAULT_MIN_AGE_MS;

  const stats: ReconciliationStats = {
    workerId,
    claimed: 0,
    recovered: 0,
    terminalFailed: 0,
    expired: 0,
    flagged: 0,
    rescheduled: 0,
    fencedOut: 0,
  };

  for (let i = 0; i < batchSize; i += 1) {
    const now = options?.now || new Date();
    const claimed = await claimNextPaymentForReconciliation({
      workerId,
      now,
      leaseDurationMs,
      minAgeMs,
    });

    if (!claimed) {
      break;
    }

    stats.claimed += 1;
    const outcome = await processClaimedReconciliationPayment(claimed, options);
    stats[outcome] += 1;
  }

  if (stats.claimed > 0) {
    console.log(
      '[RECONCILE:SUMMARY]',
      JSON.stringify(sanitizeNikpalForLog(stats as unknown as Record<string, unknown>)),
    );
  }

  return stats;
}

/**
 * پاک‌سازی دوره‌ای اتمیک و Idempotent رزروهای منقضی کوپن فقط برای رکوردهایی که دیگر PENDING نیستند
 * (همراه با کاهش دقیق `reservedCount` درون تراکنش MongoDB).
 */
export async function sweepOrphanedCouponReservations(
  options?: SweepOrphanedCouponOptions,
): Promise<number> {
  return sweepOrphanedCouponReservationsAtomically(options);
}

export function startReconciliationJob(): void {
  // اجرای آشتی هر ۲ دقیقه (چند-worker ایمن با قفل و fencing token در MongoDB)
  cron.schedule('*/2 * * * *', async () => {
    try {
      await reconcilePendingPayments();
      await sweepOrphanedCouponReservations();
    } catch (err) {
      console.error(
        '❌ [RECONCILE] Unhandled job error:',
        sanitizeStringForLog(err instanceof Error ? err.message : String(err)),
      );
    }
  });

  console.log('🔄 Payment reconciliation job scheduled (every 2 minutes, multi-worker safe)');
}
