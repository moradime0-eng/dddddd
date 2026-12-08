/**
 * 💸 سرویس واحد بازپرداخت — تنها مسیر معتبر برگشت کامل یا جزئی سفارش
 *
 * اصول مالی:
 *  ۱. بازپرداخت نرم (`Enrollment.isRefunded = true`) بدون حذف فیزیکی پیشرفت دانشجو و فقط روی
 *     ثبت‌نام متعلق به همین پرداخت (`payment: payment._id`)، با پشتیبانی از قلم‌هایی که در زمان نهایی‌سازی
 *     به‌عنوان بستانکاری ثبت‌نام تکراری (`dup_enroll_credit`) تسویه شده بودند.
 *  ۲. اجرای کل تغییرات مالی، شمارنده‌های دوره، کوپن و ثبت اعلان در `NotificationOutbox`
 *     درون یک تراکنش اتمیک `session.withTransaction(...)` ایمن در برابر رقابت هم‌زمان (`WriteConflict`).
 *  ۳. ایدمپوتنسی سطح دفتر کل (`WalletTransaction.idempotencyKey`) برای کسر سهم مدرس،
 *     کسر شارژ کیف پول و بستانکاری کیف پول دانشجو بدون ایجاد ثبت حسابداری تکراری.
 *  ۴. بازپرداخت جزئی و کامل درگاه: ثبت دقیق `pendingGatewayRefundAmount`، وضعیت تسویه درگاه
 *     (`PARTIAL_REFUND_PENDING` یا `REFUND_PENDING`) و هشدار ادمین مالی در `NotificationOutbox`.
 *  ۵. کوپن کل سفارش هرگز در بازپرداخت جزئی آزاد نمی‌شود؛ فقط پس از بازپرداخت تمامی اقلام سفارش.
 */

import mongoose from 'mongoose';
import Payment from '../models/Payment';
import Enrollment from '../models/Enrollment';
import Course from '../models/Course';
import WalletTransaction from '../models/WalletTransaction';
import { PaymentStatus, NotificationType } from '../types';
import { ApiError } from '../utils/ApiError';
import { walletService, InsufficientBalanceError } from './wallet.service';
import { restoreCouponOnFullRefundAtomically } from './coupon.service';
import {
  enqueueNotificationOutbox,
  triggerOutboxDrainAsync,
} from './notificationOutbox.service';

const REFUND_WINDOW_MINUTES = 30;

export interface RefundOptions {
  /** لیست شناسه دوره‌ها برای بازپرداخت جزئی؛ عدم ارسال = بازپرداخت کامل کل اقلام باقی‌مانده سفارش */
  courseIds?: Array<string | mongoose.Types.ObjectId>;
}

export interface RefundResult {
  paymentId: string;
  status: string;
  isPartialRefund: boolean;
  refundedAmount: number;
  pendingGatewayRefundAmount: number;
  gatewayRefundState?: string;
  moneyReturned: boolean;
  instructorDeducted: boolean;
  enrollmentSoftDeleted: boolean;
  couponRestored: boolean;
}

export class RefundService {
  async processRefund(
    paymentId: string,
    adminId: string,
    reason: string,
    options?: RefundOptions,
  ): Promise<RefundResult> {
    const session = await mongoose.startSession();
    let finalResult: RefundResult = {
      paymentId,
      status: '',
      isPartialRefund: false,
      refundedAmount: 0,
      pendingGatewayRefundAmount: 0,
      moneyReturned: false,
      instructorDeducted: false,
      enrollmentSoftDeleted: false,
      couponRestored: false,
    };

    try {
      await session.withTransaction(async () => {
        // بازنشانی خروجی در ابتدای هر تلاش تراکنش (ایمن در برابر تکرار خودکار WriteConflict در MongoDB)
        const txResult: RefundResult = {
          paymentId,
          status: '',
          isPartialRefund: false,
          refundedAmount: 0,
          pendingGatewayRefundAmount: 0,
          moneyReturned: false,
          instructorDeducted: false,
          enrollmentSoftDeleted: false,
          couponRestored: false,
        };

        const payment = await Payment.findById(paymentId).session(session);
        if (!payment) throw ApiError.notFound('تراکنش یافت نشد');

        if (payment.status !== PaymentStatus.SUCCESS) {
          throw ApiError.badRequest(
            `فقط پرداخت‌های موفق قابل بازپرداخت هستند (وضعیت فعلی: ${payment.status})`,
          );
        }

        const isGatewayPayment = !['wallet', 'free'].includes(payment.paymentMethod);
        if (isGatewayPayment && payment.verifiedAt) {
          const minutesSinceVerify =
            (Date.now() - new Date(payment.verifiedAt).getTime()) / 60000;
          if (minutesSinceVerify > REFUND_WINDOW_MINUTES) {
            throw ApiError.badRequest(
              `بازپرداخت درگاه فقط تا ${REFUND_WINDOW_MINUTES} دقیقه پس از تأیید پرداخت امکان‌پذیر است`,
            );
          }
        }

        const requestedCourseSet =
          options?.courseIds && options.courseIds.length > 0
            ? new Set(options.courseIds.map((id) => String(id)))
            : null;

        // در شارژ کیف پول (`wallet-topup`)، آرایه items خالی است
        const unrefundedItems = payment.items.filter((it) => !it.isItemRefunded);
        const targetItems = requestedCourseSet
          ? unrefundedItems.filter((it) => requestedCourseSet.has(String(it.course)))
          : unrefundedItems;

        if (payment.items.length > 0 && targetItems.length === 0) {
          throw ApiError.badRequest('قلم قابل بازپرداختی برای این سفارش یافت نشد');
        }

        if (requestedCourseSet && targetItems.length !== requestedCourseSet.size) {
          throw ApiError.badRequest(
            'برخی از دوره‌های درخواستی در سفارش وجود ندارند یا قبلاً بازپرداخت شده‌اند',
          );
        }

        const now = new Date();
        let currentBatchAmount = 0;

        if (payment.items.length === 0) {
          if (requestedCourseSet) {
            throw ApiError.badRequest('بازپرداخت جزئی دوره برای تراکنش بدون قلم مجاز نیست');
          }
          currentBatchAmount = payment.finalAmount - (payment.refundAmount || 0);
          if (currentBatchAmount <= 0) {
            throw ApiError.badRequest('این تراکنش قبلاً به‌طور کامل بازپرداخت شده است');
          }
        } else {
          for (const item of targetItems) {
            item.isItemRefunded = true;
            item.itemRefundedAt = now;
            currentBatchAmount += item.adjustedPrice ?? item.price;
          }
        }

        const nextTotalRefund = (payment.refundAmount || 0) + currentBatchAmount;
        if (nextTotalRefund > payment.finalAmount) {
          throw ApiError.badRequest(
            `مجموع مبلغ بازپرداخت (${nextTotalRefund}) نمی‌تواند از مبلغ نهایی پرداخت‌شده (${payment.finalAmount}) بیشتر شود`,
          );
        }

        const allItemsNowRefunded =
          payment.items.length === 0 || payment.items.every((it) => Boolean(it.isItemRefunded));
        const isPartial = !allItemsNowRefunded;

        txResult.isPartialRefund = isPartial;
        txResult.refundedAmount = currentBatchAmount;

        payment.refundAmount = nextTotalRefund;
        payment.refundReason = reason;
        payment.refundedBy = new mongoose.Types.ObjectId(adminId);
        payment.refundedAt = now;

        if (isGatewayPayment && currentBatchAmount > 0) {
          payment.pendingGatewayRefundAmount =
            (payment.pendingGatewayRefundAmount || 0) + currentBatchAmount;
          payment.callbackStatus = allItemsNowRefunded
            ? 'REFUND_PENDING'
            : 'PARTIAL_REFUND_PENDING';
          txResult.pendingGatewayRefundAmount = payment.pendingGatewayRefundAmount;
          txResult.gatewayRefundState = payment.callbackStatus;
        }

        if (allItemsNowRefunded) {
          payment.status = PaymentStatus.REFUNDED;
          payment.isRefunded = true;
          if (isGatewayPayment && !payment.callbackStatus) {
            payment.callbackStatus = 'REFUND_PENDING';
          }
        }

        await payment.save({ session });

        // در صورت بازپرداخت شارژ کیف پول (`wallet-topup`)، مبلغ شارژشده باید از کیف پول کاربر کسر شود
        if (payment.paymentMethod === 'wallet-topup' && currentBatchAmount > 0) {
          try {
            await walletService.debit(payment.user, currentBatchAmount, {
              reason: 'refund',
              idempotencyKey: `refund_topup_debit:${payment._id.toString()}`,
              description: `کسر موجودی شارژشده به دلیل بازپرداخت تراکنش ${payment.orderNumber}`,
              secondaryCounter: 'totalDeposited',
              allowNegative: false,
              relatedPayment: payment._id,
              createdBy: adminId,
              session,
            });
          } catch (err: any) {
            if (err?.name === 'InsufficientBalanceError' || err instanceof InsufficientBalanceError) {
              throw ApiError.badRequest(
                'موجودی فعلی کیف پول کاربر کمتر از مبلغ شارژ است و امکان بازپرداخت بدون تسویه مابه‌التفاوت وجود ندارد',
              );
            }
            throw err;
          }
        }

        for (const item of targetItems) {
          // بررسی اینکه آیا این قلم در زمان نهایی‌سازی به دلیل ثبت‌نام قبلی دانشجو به `dup_enroll_credit` تبدیل شده بود
          const dupCreditKey = `dup_enroll_credit:${payment._id.toString()}:course:${item.course.toString()}`;
          const dupEnrollCreditTx = await WalletTransaction.findOne({
            idempotencyKey: dupCreditKey,
          }).session(session);

          if (dupEnrollCreditTx) {
            // این قلم در زمان خرید نه Enrollment ساخته و نه سهم مدرس داده بود؛ فقط بستانکاری تکراری کیف پول کسر شود
            await walletService.debit(payment.user, dupEnrollCreditTx.amount, {
              reason: 'refund',
              idempotencyKey: `refund_dup_enroll_debit:${payment._id.toString()}:course:${item.course.toString()}`,
              description: `کسر بستانکاری ثبت‌نام تکراری به دلیل بازپرداخت سفارش ${payment.orderNumber}`,
              secondaryCounter: 'totalDeposited',
              allowNegative: true,
              relatedPayment: payment._id,
              relatedCourse: item.course,
              createdBy: adminId,
              session,
            });
            continue;
          }

          let refundedEnrollment = await Enrollment.findOneAndUpdate(
            {
              student: payment.user,
              course: item.course,
              payment: payment._id,
              isRefunded: { $ne: true },
            },
            {
              isRefunded: true,
              refundedAt: now,
              refundReason: reason,
            },
            { new: true, session },
          );

          if (!refundedEnrollment) {
            // پشتیبانی از رکوردهای قدیمی که فیلد `payment` در Enrollment ثبت نشده بود
            refundedEnrollment = await Enrollment.findOneAndUpdate(
              {
                student: payment.user,
                course: item.course,
                $or: [{ payment: { $exists: false } }, { payment: null }],
                isRefunded: { $ne: true },
              },
              {
                isRefunded: true,
                refundedAt: now,
                refundReason: reason,
              },
              { new: true, session },
            );
          }

          if (refundedEnrollment) {
            txResult.enrollmentSoftDeleted = true;
          }

          await Course.findByIdAndUpdate(
            item.course,
            {
              $inc: {
                totalStudents: -1,
                totalRevenue: -item.instructorShare,
              },
            },
            { session },
          );

          const course = await Course.findById(item.course).session(session);
          if (item.instructorShare > 0 && course?.instructor) {
            await walletService.debit(course.instructor, item.instructorShare, {
              reason: 'refund',
              idempotencyKey: `refund_instructor_debit:${payment._id.toString()}:course:${item.course.toString()}`,
              description: `کسر سهم مدرس به دلیل بازپرداخت سفارش ${payment.orderNumber}`,
              secondaryCounter: 'totalDeposited',
              deltaInstructorEarnings: true,
              allowNegative: true,
              relatedPayment: payment._id,
              relatedCourse: item.course,
              createdBy: adminId,
              session,
            });
            txResult.instructorDeducted = true;

            await enqueueNotificationOutbox(
              {
                dedupeKey: `refund_instructor_notif:${payment._id.toString()}:course:${item.course.toString()}`,
                recipient: course.instructor,
                type: NotificationType.PAYMENT,
                title: 'بازپرداخت سفارش دانشجو',
                message: `مبلغ ${item.instructorShare.toLocaleString('fa-IR')} تومان سهم شما از دوره "${course.title}" به دلیل بازپرداخت سفارش کسر شد. دلیل: ${reason}`,
                data: {
                  paymentId: payment._id.toString(),
                  courseId: item.course.toString(),
                  amount: item.instructorShare,
                },
              },
              session,
            );
          }
        }

        // کلید یکتای قطعی بر اساس اقلام واقعی بازپرداخت‌شده در همین دسته (مستقل از نحوه فراخوانی partial یا full)
        const batchScopeKey =
          targetItems.length > 0
            ? targetItems
                .map((it) => String(it.course))
                .sort()
                .join(',')
            : 'full';

        if (payment.paymentMethod === 'wallet' && currentBatchAmount > 0) {
          await walletService.credit(payment.user, currentBatchAmount, {
            reason: 'refund',
            idempotencyKey: `refund_student_credit:${payment._id.toString()}:${batchScopeKey}`,
            description: isPartial
              ? `بازگشت جزئی وجه سفارش ${payment.orderNumber}`
              : `بازگشت وجه سفارش ${payment.orderNumber}`,
              secondaryCounter: 'totalSpent',
            relatedPayment: payment._id,
            createdBy: adminId,
            session,
          });
          txResult.moneyReturned = true;
        } else if (payment.paymentMethod === 'free') {
          txResult.moneyReturned = true;
        } else {
          txResult.moneyReturned = false;
        }

        // ⚠️ قانون حیاتی کوپن: کوپن کل سفارش فقط در بازپرداخت کامل آزاد می‌شود، نه در بازپرداخت جزئی
        if (allItemsNowRefunded && payment.coupon) {
          txResult.couponRestored = await restoreCouponOnFullRefundAtomically({
            couponId: payment.coupon,
            userId: payment.user,
            paymentId: payment._id,
            session,
          });
        }

        await enqueueNotificationOutbox(
          {
            dedupeKey: `refund_student_notif:${payment._id.toString()}:${batchScopeKey}`,
            recipient: payment.user,
            type: NotificationType.PAYMENT,
            title: isPartial ? 'بازپرداخت جزئی ثبت شد' : 'بازپرداخت انجام شد',
            message: `بازپرداخت مبلغ ${currentBatchAmount.toLocaleString('fa-IR')} تومان برای سفارش ${payment.orderNumber} ثبت شد.`,
            data: {
              paymentId: payment._id.toString(),
              orderNumber: payment.orderNumber,
              amount: currentBatchAmount,
              isPartialRefund: isPartial,
            },
          },
          session,
        );

        // هشدار مالی ادمین برای تسویه بانکی بازپرداخت‌های درگاهی (جزئی یا کامل)
        if (isGatewayPayment && currentBatchAmount > 0) {
          await enqueueNotificationOutbox(
            {
              dedupeKey: `refund_gateway_settlement:${payment._id.toString()}:${batchScopeKey}`,
              audience: 'admins',
              type: NotificationType.SYSTEM,
              title: isPartial
                ? 'نیازمند تسویه بانکی بازپرداخت جزئی درگاه'
                : 'نیازمند تسویه بانکی بازپرداخت کامل درگاه',
              message: `سفارش درگاهی ${payment.orderNumber} نیازمند واریز بانکی مبلغ ${currentBatchAmount.toLocaleString('fa-IR')} تومان (مجموع تعهد بازپرداخت درگاه: ${(payment.pendingGatewayRefundAmount || currentBatchAmount).toLocaleString('fa-IR')} تومان) است.`,
              data: {
                paymentId: payment._id.toString(),
                orderNumber: payment.orderNumber,
                gatewayAuthority: payment.gatewayAuthority,
                gatewayRefId: payment.gatewayRefId,
                batchRefundAmount: currentBatchAmount,
                pendingGatewayRefundAmount: payment.pendingGatewayRefundAmount,
                gatewayRefundState: payment.callbackStatus,
                isPartialRefund: isPartial,
              },
            },
            session,
          );
        }

        txResult.status = payment.status;
        finalResult = txResult;
      });
    } finally {
      await session.endSession();
    }

    triggerOutboxDrainAsync();
    return finalResult;
  }
}

export const refundService = new RefundService();
export default refundService;
