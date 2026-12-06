/**
 * 💳 کنترلر پرداخت — پیاده‌سازی کامل درگاه NikPal
 */

import { Request, Response } from 'express';
import Payment from '../models/Payment';
import Course from '../models/Course';
import Cart from '../models/Cart';
import Coupon from '../models/Coupon';
import Enrollment from '../models/Enrollment';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { asyncHandler } from '../middlewares/asyncHandler';
import { getPaginationOptions } from '../utils/paginationHelper';
import { PaymentStatus, UserRole, NotificationType } from '../types';
import { nikpalService, NikpalError } from '../services/nikpal.service';
import { nikpalConfig } from '../config/nikpal';
import { createNotification } from './notificationController';
import { v4 as uuidv4 } from 'uuid';
import mongoose from 'mongoose';
import { calculateCoursePricing } from '../services/pricing.service';
import { getActiveCampaign, isCourseInCampaignScope } from '../services/campaign.service';
import { refundService } from '../services/refund.service';
import { walletService, InsufficientBalanceError } from '../services/wallet.service';
import WalletTransaction from '../models/WalletTransaction';
import { validateCouponScope } from '../services/coupon.service';
import { rialMatchesToman, tomanToRial } from '../utils/currency';
import { getMinimumAllowedPrice } from '../config/discount.config';
import {
  buildPaymentIdempotencyKey,
  buildPaymentRequestFingerprint,
  isDuplicateKeyError,
} from '../utils/paymentIdempotency';

// ==================== Constants ====================
const INSTRUCTOR_SHARE_PERCENT = 0.7;
const PLATFORM_SHARE_PERCENT = 0.3;
const PENDING_EXPIRY_MINUTES = 30;
// مدت اعتبار قیمت قفل‌شده‌ی سبد خرید (priceAtAdd) به ساعت — باگ M3
const PRICE_LOCK_EXPIRY_HOURS = 24;

// ==================== Helpers ====================
// export: برای استفاده‌ی کیف پول/شارژ (walletController) و تراکنش‌های مشابه
export const generateOrderNumber = (): string => {
  const timestamp = Date.now().toString(36).toUpperCase();
  const random = uuidv4().substring(0, 8).toUpperCase();
  return `ORD-${timestamp}-${random}`;
};

function calculateCoursePrice(course: any): number {
  const pricing = calculateCoursePricing(course);
  return pricing.currentPrice;
}

export function redactSensitiveText(value: string): string {
  const configuredApiKey = nikpalConfig.apiKey;
  let safe = value.replace(/Bearer\s+[^\s]+/gi, 'Bearer [REDACTED]');
  if (configuredApiKey.length >= 4) {
    safe = safe.split(configuredApiKey).join('[REDACTED]');
  }
  return safe;
}

export function paymentLog(action: string, data: Record<string, any>): void {
  const parts = Object.entries(data)
    .map(([key, value]) => {
      const normalizedKey = key.toLowerCase();
      if (
        normalizedKey.includes('key') ||
        normalizedKey.includes('token') ||
        normalizedKey.includes('secret') ||
        normalizedKey.includes('authorization') ||
        normalizedKey.includes('cardpan') ||
        normalizedKey.includes('cardhash')
      ) {
        return `${key}=[REDACTED]`;
      }
      const safeValue = redactSensitiveText(value instanceof Error ? value.message : String(value));
      return `${key}=${safeValue.slice(0, 300)}`;
    })
    .join(' | ');
  console.log(`[PAYMENT] ${action} | ${parts} | ${new Date().toISOString()}`);
}

function normalizeGatewayStatus(status: unknown): 'PAID' | 'FAILED' | 'CANCELED' | 'PENDING' {
  const normalized = typeof status === 'string' ? status.trim().toUpperCase() : '';
  if (normalized === 'PAID') return 'PAID';
  if (normalized === 'FAILED') return 'FAILED';
  if (normalized === 'CANCELED' || normalized === 'CANCELLED') return 'CANCELED';
  return 'PENDING';
}

function isTemporaryGatewayError(error: unknown): boolean {
  if (!(error instanceof NikpalError)) return true;
  if (error.statusCode === 401 || error.statusCode === 403) return true;
  return error.retryable || error.errorCode === 'TIMEOUT' || error.errorCode === 'NETWORK_ERROR';
}

function gatewayErrorResponse(res: Response, error: unknown, fallback = 'خطا در ارتباط با درگاه پرداخت') {
  if (error instanceof NikpalError) {
    const statusCode = error.statusCode === 401 || error.statusCode === 403 ? 502 : error.statusCode;
    return res.status(statusCode).json({
      success: false,
      statusCode,
      message: redactSensitiveText(error.message),
      errorCode: error.errorCode,
    });
  }
  const message = error instanceof Error ? redactSensitiveText(error.message) : fallback;
  return res.status(502).json({ success: false, statusCode: 502, message });
}

function redirectResult(res: Response, baseUrl: string, params: Record<string, string>): void {
  const url = new URL(baseUrl);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
  // Query parameters contain only local identifiers/status codes, not secrets.
  res.redirect(303, url.toString());
}

function callbackValue(source: Record<string, unknown>, names: string[]): string | undefined {
  const entries = Object.entries(source);
  for (const name of names) {
    const match = entries.find(([key]) => key.toLowerCase() === name.toLowerCase());
    if (!match) continue;
    const value = Array.isArray(match[1]) ? match[1][0] : match[1];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 256);
  }
  return undefined;
}

function getCallbackParameters(req: Request) {
  const query = req.query as Record<string, unknown>;
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const source = { ...body, ...query };
  return {
    paymentId: callbackValue(source, ['paymentId']) || callbackValue(source, ['Authority']),
    orderId:
      callbackValue(source, ['orderId']) ||
      callbackValue(source, ['SaleOrderId']) ||
      callbackValue(source, ['OrderId']),
    status: callbackValue(source, ['Status']) || callbackValue(source, ['status']),
    refId:
      callbackValue(source, ['refId', 'RefId']) ||
      callbackValue(source, ['saleReferenceId', 'SaleReferenceId']),
    authority: callbackValue(source, ['Authority']),
    resCode: callbackValue(source, ['ResCode', 'resCode']),
  };
}

function assertGatewayAssociation(payment: any, result: GatewayVerifyResult): void {
  const expectedPaymentId = String(payment.gatewayPaymentId || payment.gatewayAuthority || '');
  if (!expectedPaymentId || result.paymentId !== expectedPaymentId) {
    throw new GatewayAssociationMismatchError('شناسه پرداخت با تراکنش محلی مطابقت ندارد');
  }

  // New transactions always persist gatewayOrderId.  The fallback keeps old
  // Homayoon records readable while still enforcing association for all new
  // payment attempts.
  const expectedOrderId = payment.gatewayOrderId || payment.metadata?.orderId;
  if (expectedOrderId && result.orderId !== String(expectedOrderId)) {
    throw new GatewayAssociationMismatchError('شماره سفارش با تراکنش محلی مطابقت ندارد');
  }
}

// ====================================================================
// 1. CREATE PAYMENT
/**
 * ⚠️ FIX HIGH (Race Condition): ثبت اتمیک مصرف کوپون.
 *
 * پیش از این، ابتدا در حافظه چک می‌شد که `usedCount < usageLimit` و چند خط بعد
 * `$inc` انجام می‌شد. بین این دو فاصله وجود دارد، بنابراین دو درخواست همزمان
 * هر دو از چک عبور می‌کردند و سقف مصرف کوپون شکسته می‌شد.
 *
 * راه‌حل: شرط را داخل خودِ `findOneAndUpdate` می‌گذاریم تا در سطح دیتابیس اتمیک شود.
 * اگر سندی مطابق شرط پیدا نشود، `null` برمی‌گردد و یعنی سقف مصرف تکمیل شده است.
 */
const consumeCouponAtomically = async (
  couponId: mongoose.Types.ObjectId | string,
  userId: mongoose.Types.ObjectId | string,
  paymentId: mongoose.Types.ObjectId | string,
  session?: mongoose.ClientSession,
) => {
  const filter: any = {
    _id: couponId,
    isActive: true,
    // سقف کل مصرف، به‌صورت اتمیک
    $expr: {
      $or: [
        { $eq: [{ $ifNull: ['$usageLimit', null] }, null] },
        { $lt: ['$usedCount', '$usageLimit'] },
      ],
    },
    // سقف مصرف هر کاربر، به‌صورت اتمیک
    $exprPerUser: {
      $lt: [
        {
          $size: {
            $filter: {
              input: '$usedBy',
              as: 'u',
              cond: { $eq: ['$$u.user', userId] },
            },
          },
        },
        '$usageLimitPerUser',
      ],
    },
  };

  // MongoDB اجازه‌ی دو کلید $expr جدا ندارد؛ آن‌ها را در یک $and ترکیب می‌کنیم
  filter.$and = [
    { $expr: filter.$expr },
    { $expr: filter.$exprPerUser },
  ];
  delete filter.$expr;
  delete filter.$exprPerUser;

  const updated = await Coupon.findOneAndUpdate(
    filter,
    {
      $inc: { usedCount: 1 },
      $push: { usedBy: { user: userId, usedAt: new Date(), payment: paymentId } },
    },
    { new: true, session },
  );

  if (!updated) {
    throw ApiError.badRequest('ظرفیت استفاده از این کد تخفیف تکمیل شده است');
  }
  return updated;
};

// ====================================================================
export const createPayment = asyncHandler(async (req: Request, res: Response) => {
  // Graceful Degradation
  if (!nikpalConfig.isPaymentEnabled) {
    return ApiResponse.error(res, 'سیستم پرداخت موقتاً غیرفعال است', 503);
  }
  if (!req.user) throw ApiError.unauthorized();
  const userId = req.user._id;
  const userEmail = req.user.email;
  // [MULTI-TENANT-DISABLED] const tenantId = req.tenantId!;

  const { courseIds, courseId, couponCode, paymentMethod } = req.body;
  const requestedPaymentMethod = paymentMethod || 'nikpal';
  if (!['nikpal', 'wallet', 'free'].includes(requestedPaymentMethod)) {
    throw ApiError.badRequest('روش پرداخت معتبر نیست');
  }
  const targetCourseIds: string[] = courseId
    ? [courseId]
    : courseIds && Array.isArray(courseIds) && courseIds.length > 0
      ? courseIds
      : [];

  if (targetCourseIds.length === 0) {
    throw ApiError.badRequest('حداقل یک دوره باید انتخاب شود');
  }

  const courses = await Course.find({
    _id: { $in: targetCourseIds },
    status: 'published',
    // [MULTI-TENANT-DISABLED] tenant: tenantId,
  });

  if (courses.length !== targetCourseIds.length) {
    const foundIds = courses.map((c) => c._id.toString());
    const missing = targetCourseIds.filter((id) => !foundIds.includes(id));
    throw ApiError.notFound(`دوره(های) زیر یافت نشد یا منتشر نشده‌اند: ${missing.join(', ')}`);
  }

  // بررسی Enrollment تکراری
  const existingEnrollments = await Enrollment.find({
    student: userId,
    course: { $in: targetCourseIds },
    isRefunded: false,
  });

  if (existingEnrollments.length > 0) {
    const enrolledNames = existingEnrollments.map((e) => {
      const c = courses.find((c) => c._id.toString() === e.course.toString());
      return c?.title || e.course.toString();
    });
    throw ApiError.conflict(
      `شما قبلاً در دوره(های) زیر ثبت‌نام کرده‌اید: ${enrolledNames.join(', ')}`,
    );
  }

  // ─── دریافت سبد خرید کاربر برای استفاده از قیمت‌های قفل‌شده (priceAtAdd) ───
  const cart = await Cart.findOne({ user: req.user._id }).populate(
    'items.course',
    'title price',
  );

  // ─── ⚠️ FIX M3: انقضای قیمت قفل‌شده‌ی سبد (priceAtAdd) ───
  // قیمت لحظه‌ی افزودن فقط ۲۴ ساعت معتبر است؛ وگرنه کاربر می‌توانست در اوج
  // تخفیف معکوس به سبد اضافه کند و هفته‌ها بعد با همان قیمت پایین بخرد.
  const priceExpiryTime = new Date(
    Date.now() - PRICE_LOCK_EXPIRY_HOURS * 60 * 60 * 1000,
  );
  const hasExpiredPrices = cart?.items?.some(
    (it) => !it.addedAt || it.addedAt < priceExpiryTime,
  );
  if (hasExpiredPrices && cart) {
    // بازآوری قیمت‌های منقضی از قیمت‌گذاری فعلی سرور + ریست addedAt
    for (const item of cart.items) {
      if (!item.addedAt || item.addedAt < priceExpiryTime) {
        const freshCourse = await Course.findById(
          typeof item.course === 'object' && item.course._id
            ? item.course._id
            : item.course,
        );
        if (freshCourse) {
          item.priceAtAdd = calculateCoursePrice(freshCourse);
        }
        item.addedAt = new Date();
      }
    }
    await cart.save();

    paymentLog('PRICE_LOCK_EXPIRED', {
      userId,
      cartId: cart._id,
      itemCount: cart.items.length,
    });

    // ⚠️ 409 Conflict (نه 400): قیمت‌ها به‌روز شدند — کاربر باید سبد را بازبینی کند
    return res.status(409).json({
      success: false,
      statusCode: 409,
      message: 'قیمت برخی دوره‌ها تغییر کرده است. لطفاً سبد خرید را بررسی کنید.',
      updatedCart: cart,
    });
  }

  // ساخت نقشه قیمت‌های قفل‌شده از سبد خرید
  const lockedPriceMap = new Map<string, number>();
  if (cart?.items) {
    for (const item of cart.items) {
      if (item.priceAtAdd !== undefined && item.priceAtAdd !== null) {
        const courseIdStr =
          typeof item.course === 'object' && item.course._id
            ? item.course._id.toString()
            : item.course?.toString();
        if (courseIdStr) {
          lockedPriceMap.set(courseIdStr, item.priceAtAdd);
        }
      }
    }
  }

  // ─── Fetch active campaign ONCE (server-side, D3) ───
  const { campaign: activeCampaign } = await getActiveCampaign();

  // محاسبه قیمت‌ها: اولویت با قیمت قفل‌شده سبد خرید (priceAtAdd)
  // ⚠️ FIX CRITICAL: سهم‌های اولیه به‌صورت موقت روی قیمت خام ساخته می‌شوند و
  // بعد از اعمال تخفیف، بر اساس قیمتِ واقعیِ پرداخت‌شده (adjustedPrice) بازتعریف
  // می‌شوند — وگرنه پلتفرم از جیب تخفیفِ کوپن به مدرس می‌پرداخت.
  let totalAmount = 0;
  let items = courses.map((course) => {
    // 🎯 استفاده از قیمت قفل‌شده سبد خرید اگر وجود داشت
    const lockedPrice = lockedPriceMap.get(course._id.toString());
    const courseOwnPrice =
      lockedPrice !== undefined
        ? lockedPrice
        : calculateCoursePrice(course);

    // D3: Apply campaign discount as a SEPARATE time-checked layer
    // Re-validate campaign time window and scope server-side
    let effectivePrice = courseOwnPrice;
    let campaignApplied = false;

    if (activeCampaign && activeCampaign.isActive) {
      const now = Date.now();
      const startAt = new Date(activeCampaign.startAt).getTime();
      const endAt = new Date(activeCampaign.endAt).getTime();

      if (now >= startAt && now < endAt && isCourseInCampaignScope(course, activeCampaign)) {
        // Compute campaign price
        let campaignPrice: number;
        if (activeCampaign.discountType === 'percentage') {
          const discountAmount = Math.floor((courseOwnPrice * activeCampaign.discountValue) / 100);
          const cappedDiscount = activeCampaign.maxDiscount
            ? Math.min(discountAmount, activeCampaign.maxDiscount)
            : discountAmount;
          campaignPrice = courseOwnPrice - cappedDiscount;
        } else {
          campaignPrice = courseOwnPrice - activeCampaign.discountValue;
        }
        campaignPrice = Math.max(0, Math.floor(campaignPrice));

        // D1: Enforce maximum total discount cap (80% of original price)
        const minimumAllowedPrice = getMinimumAllowedPrice(course.price || 0);
        campaignPrice = Math.max(campaignPrice, minimumAllowedPrice);

        // D2 Best-of: pick the lower price
        if (campaignPrice < effectivePrice) {
          effectivePrice = campaignPrice;
          campaignApplied = true;
        }
      }
    }

    totalAmount += effectivePrice;
    return {
      course: course._id,
      price: effectivePrice, // This is the price after campaign (before coupon)
      originalCoursePrice: course.price || 0, // For 80% cap calculation
      campaignApplied,
      // مقدار اولیه = قیمت خام (وقتی تخفیفی در کار نباشد همین می‌ماند)
      adjustedPrice: effectivePrice,
      instructorShare: Math.round(effectivePrice * INSTRUCTOR_SHARE_PERCENT),
      platformShare: Math.round(effectivePrice * PLATFORM_SHARE_PERCENT),
    };
  });

  // اعمال کد تخفیف
  let discountAmount = 0;
  let couponId: mongoose.Types.ObjectId | undefined;

  if (couponCode) {
    const coupon = await Coupon.findOne({
      code: couponCode.toUpperCase(),
      isActive: true,
      validFrom: { $lte: new Date() },
      validUntil: { $gte: new Date() },
    });
    if (!coupon) throw ApiError.badRequest('کد تخفیف نامعتبر یا منقضی شده است');

    // ⚠️ FIX M1: اعتبارسنجی دامنه‌ی کوپن — «پیش از» محاسبه‌ی تخفیف و پیش از
    // سقف‌ها (applicableCourses/applicableCategories/excludedCourses/
    // isFirstPurchaseOnly قبلاً هیچ‌جا اعمال نمی‌شدند)
    const scopeCourseIds = [...new Set(items.map((i) => i.course.toString()))];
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

    if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
      throw ApiError.badRequest('ظرفیت استفاده از این کد تخفیف تکمیل شده است');
    }
    const userUsage = coupon.usedBy.filter(
      (u) => u.user.toString() === userId.toString(),
    ).length;
    if (userUsage >= coupon.usageLimitPerUser) {
      throw ApiError.badRequest('شما قبلاً از این کد تخفیف استفاده کرده‌اید');
    }
    if (coupon.discountType === 'percentage') {
      discountAmount = Math.round((totalAmount * coupon.discountValue) / 100);
      if (coupon.maxDiscount && discountAmount > coupon.maxDiscount) {
        discountAmount = coupon.maxDiscount;
      }
    } else {
      discountAmount = Math.min(coupon.discountValue, totalAmount);
    }
    if (coupon.minPurchase && totalAmount < coupon.minPurchase) {
      throw ApiError.badRequest(
        `حداقل مبلغ خرید برای این کد تخفیف ${coupon.minPurchase.toLocaleString('fa-IR')} تومان است`,
      );
    }
    couponId = coupon._id;
  }

  const finalAmount = Math.max(0, totalAmount - discountAmount);

  if (requestedPaymentMethod === 'free' && finalAmount > 0) {
    throw ApiError.badRequest('برای سفارش دارای مبلغ، روش پرداخت رایگان معتبر نیست');
  }

  // ─── D1: Enforce 80% cap AFTER coupon (combined campaign + coupon) ───
  // For each item, ensure the final adjustedPrice doesn't exceed 80% discount from original
  if (finalAmount > 0) {
    let runningAdjusted = 0;
    items = items.map((item, index) => {
      const isLast = index === items.length - 1;
      const ratio = totalAmount > 0 ? item.price / totalAmount : 0;
      // آیتم آخر باقیمانده‌ی رندینگ را می‌گیرد تا جمع adjustedPriceها == finalAmount
      let adjustedPrice = isLast
        ? finalAmount - runningAdjusted
        : Math.round(finalAmount * ratio);
      runningAdjusted += adjustedPrice;

      // D1: Enforce maximum total discount cap per item (80% of original course price)
      const originalCoursePrice = item.originalCoursePrice || item.price;
      const minimumAllowedPrice = getMinimumAllowedPrice(originalCoursePrice);
      adjustedPrice = Math.max(adjustedPrice, minimumAllowedPrice);

      const instructorShare = Math.round(adjustedPrice * INSTRUCTOR_SHARE_PERCENT);
      return {
        ...item,
        adjustedPrice,
        instructorShare,
        platformShare: adjustedPrice - instructorShare,
      };
    });
  } else {
    // تخفیف ۱۰۰٪ یا دوره رایگان → هیچ پولی جابجا نمی‌شود؛ سهم‌ها صفر
    items = items.map((item) => ({
      ...item,
      adjustedPrice: 0,
      instructorShare: 0,
      platformShare: 0,
    }));
  }

  // Idempotency is scoped to the trusted, server-calculated purchase.  We do
  // not return an arbitrary user's pending gateway URL and we never rebuild a
  // provider URL from a payment ID.
  const paymentRequestPayload = {
    kind: 'course-purchase',
    courseIds: [...targetCourseIds].sort(),
    couponCode: couponCode ? String(couponCode).trim().toUpperCase() : null,
    paymentMethod: requestedPaymentMethod,
    finalAmount,
  };
  const paymentRequestFingerprint = buildPaymentRequestFingerprint(
    userId.toString(),
    paymentRequestPayload,
  );
  const paymentIdempotencyKey = buildPaymentIdempotencyKey(
    req,
    userId.toString(),
    paymentRequestPayload,
  );

  const existingIntent = await Payment.findOne({
    user: userId,
    idempotencyKey: paymentIdempotencyKey,
  });
  if (existingIntent) {
    if (
      existingIntent.metadata?.requestFingerprint &&
      existingIntent.metadata.requestFingerprint !== paymentRequestFingerprint
    ) {
      throw ApiError.conflict('این Idempotency-Key قبلاً برای سفارش دیگری استفاده شده است');
    }
    if (
      existingIntent.status === PaymentStatus.SUCCESS ||
      (existingIntent.status === PaymentStatus.PENDING && existingIntent.gatewayPaymentUrl)
    ) {
      return ApiResponse.success(res, {
        paymentId: existingIntent._id,
        orderNumber: existingIntent.orderNumber,
        finalAmount: existingIntent.finalAmount,
        gatewayUrl: existingIntent.gatewayPaymentUrl,
        paymentUrl: existingIntent.gatewayPaymentUrl,
        status: existingIntent.status,
      }, 'این درخواست پرداخت قبلاً ایجاد شده است');
    }
    throw ApiError.conflict('برای این درخواست پرداخت قبلاً تراکنش ثبت شده است');
  }

  // پرداخت رایگان
  if (finalAmount === 0) {
    // ⚠️ FIX HIGH: کل این بلوک داخل تراکنش اجرا می‌شود.
    // پیش از این، Payment با وضعیت SUCCESS ساخته می‌شد و بعد Enrollmentها و
    // شمارنده‌ها ایجاد می‌شدند. اگر کاربر از قبل ثبت‌نام داشته باشد،
    // Enrollment.create با خطای E11000 (یونیک ایندکس student+course) می‌شکست و
    // نتیجه: پرداخت موفق با ثبت‌نام ناقص و totalStudents ناسازگار باقی می‌ماند.
    const freeSession = await mongoose.startSession();
    let payment: any;
    try {
      await freeSession.withTransaction(async () => {
        payment = await Payment.create(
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
              idempotencyKey: paymentIdempotencyKey,
              status: PaymentStatus.SUCCESS,
              paidAt: new Date(),
              callbackStatus: 'FREE',
              metadata: { email: userEmail, requestFingerprint: paymentRequestFingerprint },
              ipAddress: req.ip,
              userAgent: req.headers['user-agent'],
            },
          ],
          { session: freeSession },
        );
        payment = payment[0];

        for (const item of items) {
          // 🎯 upsert به‌جای create: اگر ثبت‌نام تکراری باشد، خطا نمی‌دهد
          // و شمارنده فقط یک‌بار افزایش می‌یابد.
          const upsertResult: any = await Enrollment.findOneAndUpdate(
            { student: userId, course: item.course },
            {
              $setOnInsert: {
                student: userId,
                course: item.course,
                payment: payment._id,
                pricePaid: 0,
                couponUsed: couponId,
                campaignUsed: activeCampaign?._id,
                isRefunded: false,
              },
            },
            { new: true, upsert: true, includeResultMetadata: true, session: freeSession },
          );

          const alreadyExisted = upsertResult?.lastErrorObject?.updatedExisting === true;
          if (!alreadyExisted) {
            await Course.findByIdAndUpdate(
              item.course,
              { $inc: { totalStudents: 1 } },
              { session: freeSession },
            );
          } else if (upsertResult?.value?.isRefunded) {
            // ✅ FIX H2: خرید مجدد پس از بازپرداخت → فعال‌سازی مجدد + شمارنده
            await Enrollment.updateOne(
              { _id: upsertResult.value._id },
              {
                $set: {
                  isRefunded: false,
                  refundedAt: null,
                  refundReason: null,
                  payment: payment._id,
                  pricePaid: 0,
                },
              },
              { session: freeSession },
            );
            await Course.findByIdAndUpdate(
              item.course,
              { $inc: { totalStudents: 1 } },
              { session: freeSession },
            );
          }
        }

        if (couponId) {
          // ⚠️ FIX: مصرف اتمیک کوپون (جلوگیری از عبور همزمان از سقف مصرف)
          await consumeCouponAtomically(couponId, userId, payment._id, freeSession);
        }

        await Cart.findOneAndUpdate(
          // [MULTI-TENANT-DISABLED] - فیلتر tenant حذف شده
          { user: userId },
          { $set: { items: [], discountAmount: 0, finalPrice: 0 } },
          { session: freeSession },
        );
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const existing = await Payment.findOne({
          user: userId,
          idempotencyKey: paymentIdempotencyKey,
        });
        if (existing?.status === PaymentStatus.SUCCESS) {
          return ApiResponse.success(res, {
            paymentId: existing._id,
            orderNumber: existing.orderNumber,
            finalAmount: existing.finalAmount,
            status: existing.status,
          }, 'این درخواست پرداخت قبلاً انجام شده است');
        }
        throw ApiError.conflict('درخواست پرداخت تکراری یا همزمان دیگری ثبت شده است');
      }
      throw error;
    } finally {
      await freeSession.endSession();
    }

    for (const course of courses) {
      await createNotification({
        recipient: userId.toString(),
        type: NotificationType.PAYMENT,
        title: 'پرداخت شما با موفقیت انجام شد',
        message: `دوره "${course.title}" با موفقیت خریداری شد.`,
        link: `/course/${course.slug}`,
      });
      await createNotification({
        recipient: course.instructor.toString(),
        sender: userId.toString(),
        type: NotificationType.ENROLLMENT,
        title: 'دانشجوی جدید',
        message: `یک دانشجوی جدید در دوره "${course.title}" ثبت‌نام کرد.`,
        link: `/course/${course.slug}`,
      });
    }

    paymentLog('FREE_ENROLLMENT', { userId, courseIds: targetCourseIds.join(','), amount: 0 });
    return ApiResponse.created(res, payment, 'ثبت‌نام در دوره(های) رایگان با موفقیت انجام شد');
  }

  // پرداخت از کیف پول
  if (requestedPaymentMethod === 'wallet') {
    // ⚠️ FIX CRITICAL: کسر موجودی به‌درون تراکنش منتقل شد (زیرمجموعه‌ی اول این بازنویسی).
    let payment: any;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        // ۱. 🔒 کسر اتمیک موجودی از طریق WalletService (ضد double-spend: شرط
        //    balance >= مبلغ داخل خودِ سرویس است) + ثبت خودکار رکورد در دفتر کل
        const orderNumber = generateOrderNumber();
        try {
          await walletService.debit(userId, finalAmount, {
            reason: 'purchase',
            description: `پرداخت سفارش ${orderNumber}`,
            session,
          });
        } catch (err) {
          if (!(err instanceof InsufficientBalanceError)) throw err;
          // پرتاب خطا → withTransaction خودش abort می‌کند؛ هیچ چیزی ثبت نشده است
          throw ApiError.badRequest('موجودی کیف پول کافی نیست');
        }

        // ۲. ثبت سند پرداخت (همان تراکنش)
        const created = await Payment.create(
        [{
          user: userId,
          orderNumber,
          items,
          totalAmount,
          discountAmount,
          finalAmount,
          coupon: couponId,
          campaign: activeCampaign?._id,
          paymentMethod: 'wallet',
          idempotencyKey: paymentIdempotencyKey,
          status: PaymentStatus.SUCCESS,
          paidAt: new Date(),
          callbackStatus: 'WALLET',
          metadata: { email: userEmail, requestFingerprint: paymentRequestFingerprint },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
        }],
        { session },
      );
      payment = created[0];

        // اتصال رکورد دفتر کلِ خرید (که پیش از ساخت سند ثبت شد) به شناسه‌ی پرداخت
        await WalletTransaction.updateOne(
          { user: userId, type: 'debit', reason: 'purchase', description: `پرداخت سفارش ${orderNumber}` },
          { $set: { relatedPayment: payment._id } },
          { session },
        );
      // ۳. ثبت‌نام‌ها + شمارنده‌ها + واریز سهم مدرس (همان تراکنش)
      for (const item of items) {
        // ✅ FIX H2: خرید مجدد پس از بازپرداخت — سند نرم‌حذف‌شده (isRefunded)
        // باید دوباره فعال شود؛ create خالی با ایندکس یونیک {student,course} می‌شکست
        const existingEnrollment = await Enrollment.findOne({
          student: userId,
          course: item.course,
        }).session(session);
        if (existingEnrollment) {
          existingEnrollment.isRefunded = false;
          existingEnrollment.refundedAt = undefined;
          existingEnrollment.refundReason = undefined;
          existingEnrollment.payment = payment._id;
          existingEnrollment.pricePaid = item.adjustedPrice ?? item.price;
          existingEnrollment.couponUsed = couponId;
          existingEnrollment.campaignUsed = activeCampaign?._id;
          await existingEnrollment.save({ session });
        } else {
          await Enrollment.create(
            // pricePaid = مبلغ واقعیِ پرداخت‌شدهِ آیتم بعد از تخفیف (adjustedPrice)
            [{ student: userId, course: item.course, payment: payment._id, pricePaid: item.adjustedPrice ?? item.price, couponUsed: couponId, campaignUsed: activeCampaign?._id }],
            { session },
          );
        }
        await Course.findByIdAndUpdate(
          item.course,
          { $inc: { totalStudents: 1, totalRevenue: item.instructorShare } },
          { session },
        );
        const course = courses.find((c) => c._id.toString() === item.course.toString());
        if (course && item.instructorShare > 0) {
          // سهم مدرس از طریق WalletService (ثبت در دفتر کل + totalEarnings)
          await walletService.credit(course.instructor, item.instructorShare, {
            reason: 'instructor_share',
            relatedPayment: payment._id,
            relatedCourse: item.course,
            deltaInstructorEarnings: true,
            session,
          });
        }
      }

      if (couponId) {
        // ⚠️ FIX: مصرف اتمیک کوپون داخل تراکنش
        await consumeCouponAtomically(couponId, userId, payment._id, session);
      }

      await Cart.findOneAndUpdate(
        { user: userId },
        // [MULTI-TENANT-DISABLED] tenant: tenantId removed from filter
        { $set: { items: [], discountAmount: 0, finalPrice: 0 } },
        { session },
      );
      });
      // withTransaction در صورت موفقیت خودش commit و در صورت خطا خودش abort می‌کند
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const existing = await Payment.findOne({
          user: userId,
          idempotencyKey: paymentIdempotencyKey,
        });
        if (existing?.status === PaymentStatus.SUCCESS) {
          return ApiResponse.success(res, {
            paymentId: existing._id,
            orderNumber: existing.orderNumber,
            finalAmount: existing.finalAmount,
            status: existing.status,
          }, 'این درخواست پرداخت قبلاً انجام شده است');
        }
        throw ApiError.conflict('درخواست پرداخت تکراری یا همزمان دیگری ثبت شده است');
      }
      throw error;
    } finally {
      await session.endSession();
    }

    // ✅ FIX H1: تراکنش کامیت شده — اعلان‌ها در «منطقه‌ی امن»ِ بعد از تراکنش.
    // پیش‌ز این، اعلان‌ها داخل try و بعد از commit بودند؛ خطای اعلان →
    // abortTransactionِ بعد از commit → خطای driver → پاسخ ۵۰۰ با وجود
    // پرداختِ موفق. حالا خطای اعلان فقط لاگ می‌شود و کاربر همیشه موفق می‌بیند.
    try {
      const notifications: Promise<unknown>[] = [];
      for (const course of courses) {
        notifications.push(
          createNotification({
            recipient: userId.toString(),
            type: NotificationType.PAYMENT,
            title: 'پرداخت شما با موفقیت انجام شد',
            message: `دوره "${course.title}" با موفقیت خریداری شد.`,
            link: `/course/${course.slug}`,
          }),
          // اعلان به مدرس — قبلاً در مسیر کیف پول فقط دانشجو اعلان می‌گرفت
          createNotification({
            recipient: course.instructor.toString(),
            sender: userId.toString(),
            type: NotificationType.ENROLLMENT,
            title: 'دانشجوی جدید',
            message: `یک دانشجوی جدید در دوره "${course.title}" ثبت‌نام کرد.`,
            link: `/course/${course.slug}`,
          }),
        );
      }
      await Promise.allSettled(notifications);
    } catch (notifError) {
      paymentLog('WALLET_NOTIFICATION_FAILED', {
        paymentId: payment?._id,
        error: notifError instanceof Error ? notifError.message : String(notifError),
      });
    }

    paymentLog('WALLET_PAYMENT', { userId, courseIds: targetCourseIds.join(','), amount: finalAmount, paymentId: payment?._id });
    return ApiResponse.created(res, payment, 'پرداخت از کیف پول با موفقیت انجام شد');
  }

  // پرداخت از طریق درگاه NikPal
  const orderNumber = generateOrderNumber();
  const metadata = {
    email: req.user.email,
    mobile: typeof req.body.mobile === 'string' ? req.body.mobile : undefined,
    orderId: orderNumber,
    requestFingerprint: paymentRequestFingerprint,
  };

  let payment: any;
  try {
    payment = await Payment.create({
      user: userId,
      orderNumber,
      items,
      totalAmount,
      discountAmount,
      finalAmount,
      coupon: couponId,
      campaign: activeCampaign?._id,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayStatus: 'PENDING',
      gatewayAmount: tomanToRial(finalAmount),
      idempotencyKey: paymentIdempotencyKey,
      metadata,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      const existing = await Payment.findOne({ idempotencyKey: paymentIdempotencyKey });
      if (
        existing?.metadata?.requestFingerprint &&
        existing.metadata.requestFingerprint !== paymentRequestFingerprint
      ) {
        throw ApiError.conflict('این Idempotency-Key قبلاً برای سفارش دیگری استفاده شده است');
      }
      if (existing?.gatewayPaymentUrl) {
        return ApiResponse.success(res, {
          paymentId: existing._id,
          orderNumber: existing.orderNumber,
          finalAmount: existing.finalAmount,
          gatewayUrl: existing.gatewayPaymentUrl,
          paymentUrl: existing.gatewayPaymentUrl,
        }, 'این درخواست پرداخت قبلاً ایجاد شده است');
      }
      throw ApiError.conflict('درخواست پرداخت همزمان دیگری در حال ایجاد است');
    }
    throw error;
  }

  try {
    // مبلغ داخلی به تومان به adapter داده می‌شود؛ تبدیل تومان→ریال فقط داخل
    // nikpal.service و دقیقاً یک بار انجام می‌شود.
    const nikpalResult = await nikpalService.createPayment({
      amountToman: payment.finalAmount,
      orderId: payment.orderNumber,
      callbackUrl: nikpalConfig.callbackUrl,
    });

    payment.gatewayAuthority = nikpalResult.paymentId; // legacy alias
    payment.gatewayPaymentId = nikpalResult.paymentId;
    payment.gatewayOrderId =
      typeof nikpalResult.orderId === 'string' ? nikpalResult.orderId : payment.orderNumber;
    payment.gatewayAmount =
      typeof nikpalResult.submittedAmount === 'number'
        ? nikpalResult.submittedAmount
        : tomanToRial(payment.finalAmount);
    payment.gatewayPaymentUrl = nikpalResult.paymentUrl;
    payment.gatewayStatus = 'PENDING';
    payment.gatewayCreatedAt = new Date();
    await payment.save();

    paymentLog('NIKPAL_REQUEST_SUCCESS', {
      userId,
      courseId: targetCourseIds.join(','),
      amountToman: payment.finalAmount,
      gatewayPaymentId: nikpalResult.paymentId,
    });

    return ApiResponse.success(
      res,
      {
        paymentId: payment._id,
        orderNumber: payment.orderNumber,
        finalAmount: payment.finalAmount,
        gatewayUrl: nikpalResult.paymentUrl,
        paymentUrl: nikpalResult.paymentUrl,
      },
      'درخواست پرداخت ایجاد شد',
      201,
    );
  } catch (error) {
    const temporary = isTemporaryGatewayError(error);
    payment.failureReason =
      error instanceof NikpalError
        ? `${error.message}${error.errorCode ? ` (کد: ${error.errorCode})` : ''}`
        : 'خطا در اتصال به درگاه پرداخت';
    // An uncertain create outcome must not be presented as a definitive
    // failed charge. It remains PENDING for operational recovery. No second
    // create is automatically attempted because NikPal documents no
    // idempotency field.
    if (!temporary) {
      payment.status = PaymentStatus.FAILED;
      payment.gatewayStatus = 'FAILED';
    } else {
      payment.status = PaymentStatus.PENDING;
      payment.gatewayStatus = 'PENDING';
    }
    await payment.save();
    paymentLog('NIKPAL_REQUEST_FAILED', {
      userId,
      courseId: targetCourseIds.join(','),
      amountToman: payment.finalAmount,
      error: error instanceof Error ? error.message : String(error),
      temporary,
    });

    return gatewayErrorResponse(res, error);
  }
});

// ====================================================================
// Helper: نهایی‌سازی پرداخت موفق درگاه داخل تراکنش MongoDB
// (وضعیت + enrollment + سهم مدرس + کوپن + خالی کردن سبد + اعلان‌ها)
// در صورت شکست تراکنش، refId ذخیره و خطا پرتاب می‌شود.
// ====================================================================
type GatewayVerifyResult = {
  paymentId: string;
  orderId: string;
  status: string;
  /** مبلغ تأییدشده درگاه به ریال — فقط برای تطبیق با مبلغ داخلی تومان */
  amount: number;
  referenceId?: string;
};

export class GatewayAmountMismatchError extends Error {
  constructor(
    public expectedToman: number,
    public actualRial: number,
  ) {
    super(
      `مبلغ تأییدشده درگاه (${actualRial} ریال) با مبلغ سفارش (${expectedToman} تومان) مطابقت ندارد`,
    );
    this.name = 'GatewayAmountMismatchError';
  }
}

export class GatewayAssociationMismatchError extends Error {
  constructor(message = 'شناسه پرداخت با تراکنش محلی مطابقت ندارد') {
    super(message);
    this.name = 'GatewayAssociationMismatchError';
  }
}

class PaymentFinalizationConflictError extends Error {
  constructor() {
    super('Payment is no longer pending');
    this.name = 'PaymentFinalizationConflictError';
  }
}

/**
 * Finalize one verified NikPal payment exactly once.
 *
 * The conditional status update is the database-level claim.  It runs in the
 * same MongoDB transaction as the wallet ledger/enrollment updates, so two
 * callbacks or reconciliation workers cannot both fulfil the payment.  A
 * second caller that observes SUCCESS returns idempotently without touching
 * the financial records.
 */
export const finalizeGatewayPayment = async (
  payment: any,
  referenceId?: string,
  gatewayAmountRial?: number,
): Promise<void> => {
  const localPaymentId = payment._id;
  const session = await mongoose.startSession();
  let finalizedPayment: any;
  let alreadyFinalized = false;

  try {
    if (
      gatewayAmountRial !== undefined &&
      !rialMatchesToman(gatewayAmountRial, Number(payment.finalAmount))
    ) {
      throw new GatewayAmountMismatchError(Number(payment.finalAmount), gatewayAmountRial);
    }

    await session.withTransaction(async () => {
      const claimed = await Payment.findOneAndUpdate(
        { _id: localPaymentId, status: PaymentStatus.PENDING },
        {
          $set: {
            status: PaymentStatus.SUCCESS,
            gatewayStatus: 'PAID',
            gatewayRefId: referenceId ? String(referenceId) : payment.gatewayRefId,
            callbackStatus: 'PAID',
            verifiedAt: new Date(),
            paidAt: new Date(),
            finalizedAt: new Date(),
            failureReason: undefined,
          },
          $unset: { lastVerifyError: 1 },
        },
        { new: true, session, runValidators: true },
      );

      if (!claimed) {
        const current = await Payment.findById(localPaymentId).session(session);
        if (current?.status === PaymentStatus.SUCCESS) {
          finalizedPayment = current;
          alreadyFinalized = true;
          return;
        }
        throw new PaymentFinalizationConflictError();
      }

      finalizedPayment = claimed;

      if (claimed.paymentMethod === 'wallet-topup') {
        await walletService.credit(claimed.user, claimed.finalAmount, {
          reason: 'topup',
          description: `شارژ کیف پول از درگاه (سفارش ${claimed.orderNumber})`,
          relatedPayment: claimed._id,
          operationKey: `payment:${claimed._id}:wallet-topup`,
          session,
        });
      }

      for (const item of claimed.items) {
        const existingEnrollment = await Enrollment.findOne({
          student: claimed.user,
          course: item.course,
        }).session(session);

        if (!existingEnrollment || existingEnrollment.isRefunded) {
          if (existingEnrollment) {
            existingEnrollment.isRefunded = false;
            existingEnrollment.refundedAt = undefined;
            existingEnrollment.refundReason = undefined;
            existingEnrollment.payment = claimed._id;
            existingEnrollment.pricePaid = item.adjustedPrice ?? item.price;
            existingEnrollment.couponUsed = claimed.coupon;
            await existingEnrollment.save({ session });
          } else {
            await Enrollment.create(
              [
                {
                  student: claimed.user,
                  course: item.course,
                  payment: claimed._id,
                  pricePaid: item.adjustedPrice ?? item.price,
                  couponUsed: claimed.coupon,
                },
              ],
              { session },
            );
          }

          await Course.findByIdAndUpdate(
            item.course,
            { $inc: { totalStudents: 1, totalRevenue: item.instructorShare } },
            { session },
          );

          const course = await Course.findById(item.course).session(session);
          if (course?.instructor && item.instructorShare > 0) {
            await walletService.credit(course.instructor, item.instructorShare, {
              reason: 'instructor_share',
              relatedPayment: claimed._id,
              relatedCourse: item.course,
              operationKey: `payment:${claimed._id}:instructor:${item.course}`,
              deltaInstructorEarnings: true,
              session,
            });
          }
        }
      }

      if (claimed.paymentMethod !== 'wallet-topup') {
        if (claimed.coupon) {
          await consumeCouponAtomically(claimed.coupon, claimed.user, claimed._id, session);
        }
        await Cart.findOneAndUpdate(
          { user: claimed.user },
          { $set: { items: [], discountAmount: 0, finalPrice: 0 } },
          { session },
        );
      }
    });

    if (alreadyFinalized) return;

    // Notifications are deliberately outside the financial transaction.  A
    // mail/socket failure must not roll back a committed payment.
    try {
      const courses = await Course.find({
        _id: { $in: (finalizedPayment?.items || []).map((item: any) => item.course) },
      });
      for (const course of courses) {
        await createNotification({
          recipient: finalizedPayment.user.toString(),
          type: NotificationType.PAYMENT,
          title: 'پرداخت شما با موفقیت انجام شد',
          message: `دوره "${course.title}" با موفقیت خریداری شد.`,
          link: `/course/${course.slug}`,
        });
        await createNotification({
          recipient: course.instructor.toString(),
          sender: finalizedPayment.user.toString(),
          type: NotificationType.ENROLLMENT,
          title: 'دانشجوی جدید',
          message: `یک دانشجوی جدید در دوره "${course.title}" ثبت‌نام کرد.`,
          link: `/course/${course.slug}`,
        });
      }
    } catch (notificationError) {
      paymentLog('FINALIZATION_NOTIFICATION_FAILED', {
        paymentId: localPaymentId,
        error: notificationError instanceof Error ? notificationError.message : String(notificationError),
      });
    }
  } catch (txError) {
    if (txError instanceof GatewayAmountMismatchError) {
      await Payment.updateOne(
        { _id: localPaymentId, status: PaymentStatus.PENDING },
        {
          $set: {
            status: PaymentStatus.FAILED,
            gatewayStatus: 'FAILED',
            failureReason: txError.message,
          },
        },
      );
      paymentLog('VERIFY_AMOUNT_MISMATCH', {
        paymentId: localPaymentId,
        expectedToman: txError.expectedToman,
        actualRial: txError.actualRial,
      });
      throw txError;
    }

    if (txError instanceof PaymentFinalizationConflictError) {
      throw txError;
    }

    // A verified payment whose local transaction failed remains PENDING.  The
    // reconciliation worker can safely call Verify again; SUCCESS is never
    // overwritten by this recovery write.
    await Payment.updateOne(
      { _id: localPaymentId, status: PaymentStatus.PENDING },
      {
        $set: { gatewayStatus: 'PENDING', failureReason: undefined, lastVerifyError: String(txError) },
        $inc: { verifyAttemptCount: 1 },
        $currentDate: { lastVerifyAttemptAt: true },
      },
    );
    paymentLog('FINALIZATION_DEFERRED', {
      paymentId: localPaymentId,
      error: txError instanceof Error ? txError.message : String(txError),
    });
    throw txError;
  } finally {
    await session.endSession();
  }
};

// ====================================================================
// 2. CALLBACK (GET/POST /api/v1/payment(s)/callback)
// ====================================================================
async function persistCallbackMetadata(payment: any, params: ReturnType<typeof getCallbackParameters>, req: Request) {
  await Payment.updateOne(
    { _id: payment._id },
    {
      $set: {
        callbackStatus: params.status?.toUpperCase(),
        callbackReceivedAt: new Date(),
        callbackMethod: req.method === 'POST' ? 'POST' : 'GET',
        callbackIdentifiers: {
          paymentId: params.paymentId,
          orderId: params.orderId,
          authority: params.authority,
          refId: params.refId,
          status: params.status?.toUpperCase(),
        },
      },
    },
  );
}

async function setNonPaidPaymentStatus(
  payment: any,
  gatewayStatus: string,
  reason: string,
): Promise<'PAID' | 'FAILED' | 'CANCELED' | 'PENDING'> {
  const mapped = normalizeGatewayStatus(gatewayStatus);
  await Payment.updateOne(
    { _id: payment._id, status: PaymentStatus.PENDING },
    {
      $set: {
        status:
          mapped === 'CANCELED'
            ? PaymentStatus.CANCELED
            : mapped === 'FAILED'
              ? PaymentStatus.FAILED
              : PaymentStatus.PENDING,
        gatewayStatus: mapped,
        failureReason: mapped === 'PENDING' ? undefined : reason,
      },
    },
  );
  return mapped;
}

async function recordVerifyFailureAtomically(payment: any, error: unknown): Promise<void> {
  await Payment.updateOne(
    { _id: payment._id, status: PaymentStatus.PENDING },
    {
      $set: {
        gatewayStatus: 'PENDING',
        lastVerifyError: error instanceof Error ? error.message : String(error),
        lastVerifyAttemptAt: new Date(),
      },
      $inc: { verifyAttemptCount: 1 },
    },
  );
}

export const callbackPayment = asyncHandler(async (req: Request, res: Response) => {
  const params = getCallbackParameters(req);
  const safeCallbackStatus = params.status?.toUpperCase() || 'UNKNOWN';

  paymentLog('CALLBACK_RECEIVED', {
    paymentId: params.paymentId,
    orderId: params.orderId,
    status: safeCallbackStatus,
    refId: params.refId,
    method: req.method,
  });

  if (!params.paymentId || !params.orderId || !params.status) {
    redirectResult(res, nikpalConfig.frontendFailureUrl, { error: 'INVALID_CALLBACK' });
    return;
  }

  const payment = await Payment.findOne({
    $or: [{ gatewayPaymentId: params.paymentId }, { gatewayAuthority: params.paymentId }],
  });
  if (!payment) {
    redirectResult(res, nikpalConfig.frontendFailureUrl, { error: 'PAYMENT_NOT_FOUND' });
    return;
  }

  const expectedOrderId = String(payment.gatewayOrderId || payment.metadata?.orderId || payment.orderNumber);
  if (params.orderId !== expectedOrderId) {
    paymentLog('CALLBACK_ORDER_MISMATCH', { paymentId: params.paymentId });
    redirectResult(res, nikpalConfig.frontendFailureUrl, {
      paymentId: payment._id.toString(),
      error: 'INVALID_CALLBACK',
    });
    return;
  }

  await persistCallbackMetadata(payment, params, req);
  const currentPayment = await Payment.findById(payment._id);
  if (!currentPayment) {
    redirectResult(res, nikpalConfig.frontendFailureUrl, { error: 'PAYMENT_NOT_FOUND' });
    return;
  }

  // A callback after successful finalization is a harmless replay.  Never
  // downgrade SUCCESS based on a later browser callback.
  if (currentPayment.status === PaymentStatus.SUCCESS) {
    redirectResult(res, nikpalConfig.frontendSuccessUrl, {
      paymentId: currentPayment._id.toString(),
    });
    return;
  }
  if (currentPayment.status !== PaymentStatus.PENDING) {
    redirectResult(res, nikpalConfig.frontendFailureUrl, {
      paymentId: currentPayment._id.toString(),
      error: 'ALREADY_PROCESSED',
    });
    return;
  }

  const providerPaymentId = String(currentPayment.gatewayPaymentId || currentPayment.gatewayAuthority);
  let verifyResult: GatewayVerifyResult;
  try {
    // The callback is untrusted browser/provider input.  Verify is always
    // called server-to-server, even when callback status claims PAID.
    verifyResult = await nikpalService.verifyPayment(providerPaymentId);
    assertGatewayAssociation(currentPayment, verifyResult);
  } catch (error) {
    if (error instanceof GatewayAssociationMismatchError) {
      await setNonPaidPaymentStatus(currentPayment, 'FAILED', error.message);
      redirectResult(res, nikpalConfig.frontendFailureUrl, {
        paymentId: currentPayment._id.toString(),
        error: 'INVALID_CALLBACK',
      });
      return;
    }

    if (isTemporaryGatewayError(error)) {
      await recordVerifyFailureAtomically(currentPayment, error);
      redirectResult(res, (nikpalConfig.frontendPendingUrl || nikpalConfig.frontendFailureUrl), {
        paymentId: currentPayment._id.toString(),
        error: 'VERIFY_PENDING',
      });
      return;
    }

    const status = error instanceof NikpalError && error.errorCode === 'PAYMENT_CANCELLED'
      ? 'CANCELED'
      : 'FAILED';
    await setNonPaidPaymentStatus(currentPayment, status, error instanceof Error ? error.message : 'VERIFY_FAILED');
    redirectResult(res, nikpalConfig.frontendFailureUrl, {
      paymentId: currentPayment._id.toString(),
      error: status === 'CANCELED' ? 'CANCELED' : 'VERIFY_FAILED',
    });
    return;
  }

  const verifiedStatus = normalizeGatewayStatus(verifyResult.status);
  if (verifiedStatus === 'PAID') {
    try {
      await finalizeGatewayPayment(currentPayment, verifyResult.referenceId || params.refId, verifyResult.amount);
      redirectResult(res, nikpalConfig.frontendSuccessUrl, {
        paymentId: currentPayment._id.toString(),
      });
      return;
    } catch (error) {
      if (error instanceof GatewayAmountMismatchError) {
        redirectResult(res, nikpalConfig.frontendFailureUrl, {
          paymentId: currentPayment._id.toString(),
          error: 'AMOUNT_MISMATCH',
        });
        return;
      }
      // A database failure after a successful Verify is recoverable by the
      // reconciliation job; do not claim success in the browser.
      redirectResult(res, (nikpalConfig.frontendPendingUrl || nikpalConfig.frontendFailureUrl), {
        paymentId: currentPayment._id.toString(),
        error: 'FINALIZATION_PENDING',
      });
      return;
    }
  }

  const mapped = await setNonPaidPaymentStatus(
    currentPayment,
    verifiedStatus,
    `Verify status: ${verifyResult.status}`,
  );
  if (mapped === 'PENDING') {
    redirectResult(res, (nikpalConfig.frontendPendingUrl || nikpalConfig.frontendFailureUrl), {
      paymentId: currentPayment._id.toString(),
    });
    return;
  }

  redirectResult(res, nikpalConfig.frontendFailureUrl, {
    paymentId: currentPayment._id.toString(),
    error: mapped === 'CANCELED' ? 'CANCELED' : 'VERIFY_NOT_PAID',
  });
});

// ====================================================================
// 3. VERIFY PAYMENT (POST /payments/verify)
// ====================================================================
export const verifyPaymentEndpoint = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();
  const requestedPaymentId = (req.body.paymentId || req.body.authority) as string | undefined;
  if (!requestedPaymentId || typeof requestedPaymentId !== 'string') {
    throw ApiError.badRequest('شناسه تراکنش (paymentId) الزامی است');
  }

  const paymentLookup: Record<string, unknown>[] = [
    { gatewayPaymentId: requestedPaymentId },
    { gatewayAuthority: requestedPaymentId },
  ];
  // The server callback redirects with the local Mongo payment ID so the
  // pending page can poll safely without exposing a provider URL.  Accepting
  // that local ID here keeps the polling Verify retry on the same fulfillment
  // path as a provider-ID callback, while the owner/admin check below still
  // prevents IDOR.
  if (mongoose.isValidObjectId(requestedPaymentId)) {
    paymentLookup.push({ _id: requestedPaymentId });
  }
  const payment = await Payment.findOne({ $or: paymentLookup });
  if (!payment) throw ApiError.notFound('تراکنش یافت نشد');

  const isOwner = payment.user?.toString() === req.user._id.toString();
  if (!isOwner && req.user.role !== UserRole.ADMIN) {
    throw ApiError.forbidden('شما به این تراکنش دسترسی ندارید');
  }

  if (payment.status === PaymentStatus.SUCCESS) {
    return ApiResponse.success(res, {
      paymentId: payment._id,
      orderNumber: payment.orderNumber,
      status: 'PAID',
      amount: payment.gatewayAmount,
      referenceId: payment.gatewayRefId,
    }, 'این تراکنش قبلاً تأیید شده است');
  }
  if (payment.status !== PaymentStatus.PENDING) {
    throw ApiError.badRequest('این تراکنش قابل تأیید نیست');
  }

  // Ignore any status supplied by the browser.  It is useful only as UI
  // context; it is never a payment proof and is not persisted as final state.
  const providerPaymentId = String(payment.gatewayPaymentId || payment.gatewayAuthority);
  let verifyResult: GatewayVerifyResult;
  try {
    verifyResult = await nikpalService.verifyPayment(providerPaymentId);
    assertGatewayAssociation(payment, verifyResult);
  } catch (error) {
    if (error instanceof GatewayAssociationMismatchError) {
      await setNonPaidPaymentStatus(payment, 'FAILED', error.message);
      throw ApiError.badRequest(error.message);
    }

    if (isTemporaryGatewayError(error)) {
      await recordVerifyFailureAtomically(payment, error);
      throw ApiError.internal('خطای موقت در ارتباط با درگاه پرداخت؛ لطفاً چند لحظه دیگر دوباره تلاش کنید');
    }

    const status = error instanceof NikpalError && error.errorCode === 'PAYMENT_CANCELLED'
      ? 'CANCELED'
      : 'FAILED';
    await setNonPaidPaymentStatus(payment, status, error instanceof Error ? error.message : 'VERIFY_FAILED');
    if (error instanceof NikpalError) {
      return gatewayErrorResponse(res, error, status === 'CANCELED' ? 'پرداخت لغو شد' : 'پرداخت توسط درگاه رد شد');
    }
    throw ApiError.badRequest('پرداخت توسط درگاه رد شد');
  }

  const verifiedStatus = normalizeGatewayStatus(verifyResult.status);
  if (verifiedStatus !== 'PAID') {
    const mapped = await setNonPaidPaymentStatus(
      payment,
      verifiedStatus,
      `Verify status: ${verifyResult.status}`,
    );
    if (mapped === 'PENDING') {
      return ApiResponse.success(res, {
        paymentId: payment._id,
        orderNumber: payment.orderNumber,
        status: PaymentStatus.PENDING,
      }, 'پرداخت هنوز در انتظار تأیید است', 202);
    }
    throw ApiError.badRequest(mapped === 'CANCELED' ? 'پرداخت لغو شد' : 'پرداخت تأیید نشد');
  }

  try {
    await finalizeGatewayPayment(payment, verifyResult.referenceId, verifyResult.amount);
  } catch (error) {
    if (error instanceof GatewayAmountMismatchError) {
      throw ApiError.badRequest(error.message);
    }
    if (error instanceof PaymentFinalizationConflictError) {
      const latest = await Payment.findById(payment._id);
      if (latest?.status === PaymentStatus.SUCCESS) {
        return ApiResponse.success(res, latest, 'این تراکنش قبلاً تأیید شده است');
      }
    }
    throw ApiError.internal('پرداخت انجام شد ولی ثبت نتیجه ناموفق بود؛ لطفاً چند لحظه دیگر دوباره تلاش کنید');
  }

  return ApiResponse.success(
    res,
    {
      paymentId: payment._id,
      orderNumber: payment.orderNumber,
      status: 'PAID',
      amount: verifyResult.amount,
      referenceId: verifyResult.referenceId,
    },
    'پرداخت با موفقیت تأیید شد',
  );
});

function paymentForUser(payment: any): any {
  const value: any = typeof payment.toObject === 'function' ? payment.toObject() : { ...payment };
  delete value.gatewayResponse;
  delete value.gatewayPaymentUrl;
  delete value.metadata?.email;
  delete value.metadata?.mobile;
  delete value.ipAddress;
  delete value.userAgent;
  delete value.idempotencyKey;
  return value;
}

// ====================================================================
// 4. PAYMENT HISTORY
// ====================================================================
export const paymentHistory = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();
  const userId = req.user._id;
  // [MULTI-TENANT-DISABLED] const tenantId = req.tenantId!;
  const { page, limit, skip, sort } = getPaginationOptions(req);

  const filter: Record<string, any> = { user: userId };
  // [MULTI-TENANT-DISABLED] tenant: tenantId removed from filter
  if (req.query.status) {
    filter.status = req.query.status;
  }

  const payments = await Payment.find(filter)
    .populate('items.course', 'title slug thumbnail')
    .sort(sort)
    .skip(skip)
    .limit(limit);

  const total = await Payment.countDocuments(filter);
  return ApiResponse.paginated(
    res,
    payments.map(paymentForUser),
    page,
    limit,
    total,
    'تاریخچه پرداخت‌ها',
  );
});

// ====================================================================
// 5. PAYMENT DETAILS
// ====================================================================
export const getPaymentDetails = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();
  const { id } = req.params;
  // [MULTI-TENANT-DISABLED] const tenantId = req.tenantId!;

  const payment = await Payment.findOne({ _id: id })
  // [MULTI-TENANT-DISABLED] tenant: tenantId removed from filter
    .populate('items.course', 'title slug thumbnail instructor')
    .populate('coupon', 'code discountType discountValue');

  if (!payment) throw ApiError.notFound('تراکنش یافت نشد');

  const isOwner = payment.user.toString() === req.user._id.toString();
  const isAdmin = req.user.role === UserRole.ADMIN;
  if (!isOwner && !isAdmin) {
    throw ApiError.forbidden('شما دسترسی به این تراکنش ندارید');
  }

  return ApiResponse.success(res, isAdmin ? payment : paymentForUser(payment));
});

/**
 * Read the provider's stored status for a local payment.  This endpoint is
 * intentionally not a fulfillment path: a PAID status here only tells the UI
 * to retry the backend Verify endpoint.
 */
export const getPaymentStatusEndpoint = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();
  const payment = await Payment.findById(req.params.id);
  if (!payment) throw ApiError.notFound('تراکنش یافت نشد');
  const isOwner = payment.user.toString() === req.user._id.toString();
  if (!isOwner && req.user.role !== UserRole.ADMIN) {
    throw ApiError.forbidden('شما دسترسی به این تراکنش ندارید');
  }

  // Once the local finalizer has committed, its status is the source of truth;
  // do not make a completed payment depend on a later provider read.
  if (payment.status !== PaymentStatus.PENDING) {
    return ApiResponse.success(res, {
      paymentId: payment._id,
      localStatus: payment.status,
      gatewayStatus: payment.gatewayStatus || null,
      referenceId: payment.gatewayRefId,
    });
  }

  if (!payment.gatewayPaymentId && !payment.gatewayAuthority) {
    return ApiResponse.success(res, {
      paymentId: payment._id,
      localStatus: payment.status,
      gatewayStatus: null,
    });
  }

  try {
    const providerPaymentId = String(payment.gatewayPaymentId || payment.gatewayAuthority);
    const status = await nikpalService.getPaymentStatus(providerPaymentId);
    assertGatewayAssociation(payment, status as GatewayVerifyResult);
    if (!rialMatchesToman(status.amount, payment.finalAmount)) {
      await setNonPaidPaymentStatus(payment, 'FAILED', 'مبلغ استعلام درگاه با سفارش مطابقت ندارد');
      throw ApiError.badRequest('مبلغ استعلام درگاه با سفارش مطابقت ندارد');
    }
    return ApiResponse.success(res, {
      paymentId: payment._id,
      localStatus: payment.status,
      gatewayStatus: normalizeGatewayStatus(status.status),
      amount: status.amount,
      referenceId: status.referenceId,
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    return gatewayErrorResponse(res, error, 'خطا در استعلام پرداخت');
  }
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
  // [MULTI-TENANT-DISABLED] if (req.query.tenantId) filter.tenant = req.query.tenantId;
  if (req.query.courseId) filter['items.course'] = req.query.courseId;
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
  // [MULTI-TENANT-DISABLED] if (req.query.tenantId) {
  // [MULTI-TENANT-DISABLED]   matchFilter.tenant = new mongoose.Types.ObjectId(req.query.tenantId as string);
  // [MULTI-TENANT-DISABLED] }
  if (req.query.startDate || req.query.endDate) {
    matchFilter.createdAt = {};
    if (req.query.startDate) matchFilter.createdAt.$gte = new Date(req.query.startDate as string);
    if (req.query.endDate) matchFilter.createdAt.$lte = new Date(req.query.endDate as string);
  }

  // ⚠️ شارژ کیف پول (wallet-topup) پولی است که کاربر خودش وارد کرده؛ درآمد
  // پلتفرم نیست — نباید در totalRevenue لحاظ شود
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
        expiredCount: { $sum: { $cond: [{ $eq: ['$status', 'expired'] }, 1, 0] } },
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
    totalTransactions: 0, totalRevenue: 0, successCount: 0, failedCount: 0,
    pendingCount: 0, reversedCount: 0, expiredCount: 0, totalFees: 0,
  };

  const successRate =
    stats.totalTransactions > 0
      ? Math.round((stats.successCount / stats.totalTransactions) * 100)
      : 0;

  return ApiResponse.success(res, { ...stats, successRate, byStatus });
});

// ====================================================================
// 8. ADMIN: REFUND
// ====================================================================
export const adminRefund = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user || req.user.role !== UserRole.ADMIN) {
    throw ApiError.forbidden('فقط ادمین به این بخش دسترسی دارد');
  }

  const { id } = req.params;
  const { reason } = req.body;

  if (!reason || typeof reason !== 'string' || reason.trim().length < 5) {
    throw ApiError.badRequest('دلیل بازپرداخت الزامی است (حداقل 5 کاراکتر)');
  }

  // ⚠️ FIX CRITICAL: کل منطق بازپرداخت به سرویس واحد (refundService) منتقل شد.
  // نسخه‌ی قدیمیِ این متد مشکلات زیر را داشت:
  //  ۱. فقط وضعیت را REVERSED می‌کرد — پول واقعاً برنمی‌گشت و سهم مدرس کسر نمی‌شد
  //  ۲. Enrollment را با findOneAndDelete «حذف فیزیکی» می‌کرد (پیشرفت دانشجو نابود می‌شد)
  //  ۳. بدون تراکنش اتمیک (وضعیت نیمه‌کاره در وسط کار)
  //  ۴. هویت ادمین فقط در کنسول لاگ می‌شد، در سند ذخیره نمی‌شد
  //  ۵. Course.totalRevenue برنمی‌گشت (درآمد مدرس کاذب می‌ماند)
  const result = await refundService.processRefund(id, req.user._id.toString(), reason);

  paymentLog('ADMIN_REFUND', {
    paymentId: id,
    adminId: req.user._id,
    moneyReturned: result.moneyReturned,
    instructorDeducted: result.instructorDeducted,
    couponRestored: result.couponRestored,
  });

  return ApiResponse.success(res, result, 'بازپرداخت با موفقیت پردازش شد');
});

// ====================================================================
// 9. FEE CALCULATION
// ====================================================================

  // ⚠️ FIX HIGH: پیش از این، با بازپرداخت، شمارنده و سابقه‌ی مصرف کوپون بازنشسته نمی‌شد.
  // نتیجه: سقف مصرف کوپون نادرست می‌شد و کاربر می‌توانست دوباره از همان کد استفاده کند.
export const calculateFee = asyncHandler(async (req: Request, res: Response) => {
  const { amount } = req.body;
  if (!amount || amount <= 0) {
    return ApiResponse.error(res, 'مبلغ نامعتبر', 422);
  }

  // NikPal کارمزد را در لحظه پرداخت محاسبه می‌کند.
  // فعلاً کارمزد صفر برمی‌گردانیم.
  return ApiResponse.success(res, {
    amount,
    fee: 0,
    feeType: 'none',
    total: amount,
  });
});

// ====================================================================
// 10. INQUIRY
// ====================================================================
export const inquiryPayment = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();
  const { id } = req.params;

  const payment = await Payment.findOne({ _id: id });
  if (!payment) throw ApiError.notFound('تراکنش یافت نشد');

  const isOwner = payment.user.toString() === req.user._id.toString();
  const isAdmin = req.user.role === UserRole.ADMIN;
  if (!isOwner && !isAdmin) throw ApiError.forbidden('شما دسترسی به این تراکنش ندارید');

  const providerPaymentId = payment.gatewayPaymentId || payment.gatewayAuthority;
  if (!providerPaymentId) throw ApiError.badRequest('این تراکنش شناسه درگاه ندارد');

  // استعلام وضعیت از NikPal (GET /api/v1/payments/:paymentId) — این مسیر
  // عمداً نهایی‌سازی مالی انجام نمی‌دهد؛ Verify مسیر قطعی است.
  try {
    const status = await nikpalService.getPaymentStatus(providerPaymentId);
    assertGatewayAssociation(payment, status as GatewayVerifyResult);
    if (!rialMatchesToman(status.amount, payment.finalAmount)) {
      throw ApiError.badRequest('مبلغ استعلام درگاه با سفارش مطابقت ندارد');
    }
    return ApiResponse.success(res, {
      paymentId: payment._id,
      authority: providerPaymentId,
      status: normalizeGatewayStatus(status.status),
      amount: status.amount,
      referenceId: status.referenceId,
      createdAt: status.createdAt,
      paidAt: status.paidAt,
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    return gatewayErrorResponse(res, error, 'خطا در استعلام پرداخت');
  }
});

// ====================================================================
// 11. REVERSE (Admin only)
// ====================================================================
export const reversePaymentEndpoint = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user || req.user.role !== UserRole.ADMIN) {
    throw ApiError.forbidden('فقط ادمین به این بخش دسترسی دارد');
  }

  const { id } = req.params;
  const { reason } = req.body;

  // ⚠️ FIX CRITICAL: نسخه‌ی قدیمی فقط وضعیت را عوض می‌کرد — دانشجو بعد از
  // «بازپرداخت» همچنان به دوره دسترسی داشت، کوپن باز نمی‌گشت و سهم مدرس
  // کسر نمی‌شد. حالا همان سرویس واحد بازپرداخت اجرا می‌شود (مسیر دوم نگه
  // داشته نشد تا دو مسیر بازپرداخت متناقض وجود نداشته باشد).
  const finalReason =
    typeof reason === 'string' && reason.trim().length >= 5
      ? reason.trim()
      : 'برگشت توسط ادمین';

  const result = await refundService.processRefund(id, req.user._id.toString(), finalReason);

  paymentLog('REVERSE_ENDPOINT', {
    paymentId: id,
    adminId: req.user._id,
    moneyReturned: result.moneyReturned,
    instructorDeducted: result.instructorDeducted,
  });

  return ApiResponse.success(res, result, 'بازپرداخت با موفقیت پردازش شد');
});

// ====================================================================
// 12. EXPIRE PENDING PAYMENTS (Cron Job)
// ====================================================================
export const expirePendingPayments = async () => {
  const expiryDate = new Date(Date.now() - PENDING_EXPIRY_MINUTES * 60 * 1000);

  // This legacy helper is retained for callers outside the cron, but it must
  // never expire a provider-backed payment without first reading NikPal.
  const result = await Payment.updateMany(
    {
      status: PaymentStatus.PENDING,
      createdAt: { $lt: expiryDate },
      paymentMethod: { $nin: ['nikpal', 'wallet-topup'] },
    },
    { $set: { status: PaymentStatus.EXPIRED, failureReason: 'پرداخت در مهلت مقرر انجام نشد' } },
  );

  if (result.modifiedCount > 0) {
    console.log(`⏰ [PAYMENT] ${result.modifiedCount} پرداخت منقضی شده پاکسازی شد`);
  }

  return result.modifiedCount;
};
