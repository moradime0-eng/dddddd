/**
 * 🎫 سرویس اعتبارسنجی دامنه و چرخه‌ی حیات اتمیک کوپن
 * (Reserve / Release / Commit / Refund)
 *
 * اصول مالی:
 *  - تمام بررسی‌های ظرفیت کل (`usageLimit`) و ظرفیت فردی (`usageLimitPerUser`)
 *    به‌صورت اتمیک درون یک دستور `findOneAndUpdate` با در نظر گرفتن مجموع
 *    مصارف قطعی (`usedCount`) و رزروهای فعال درگاه (`reservedCount`) انجام می‌شوند.
 *  - سیاست پذیرش callback دیرهنگام پس از آزاد شدن رزرو کوپن بر اساس متغیر
 *    قابل‌تنظیم کسب‌وکار `COUPON_LATE_HONOR_MAX_HOURS` (پیش‌فرض ۷۲ ساعت — سیاست
 *    داخلی کسب‌وکار و نه قانون بانکی) عمل می‌کند.
 *  - اگر کوپن پیش از نهایی‌سازی پرداخت درگاه توسط ادمین حذف شده باشد، پرداختِ
 *    موفق دانشجو بر اساس اسنپ‌شات قیمت روی `Payment` نهایی می‌شود و هشدار ممیزی ثبت می‌گردد.
 */

import mongoose, { ClientSession } from 'mongoose';
import Coupon, { ICoupon } from '../models/Coupon';
import Payment from '../models/Payment';
import { PaymentStatus } from '../types';
import { ApiError } from '../utils/ApiError';

export const DEFAULT_COUPON_LATE_HONOR_MAX_HOURS = 72;
/**
 * مهلت رزرو کوپن در درگاه (۶۵ دقیقه): عمداً بزرگ‌تر از سقف ۴۵ دقیقه‌ای `abandonedPendingMaxAgeMs`
 * و ۶۰ دقیقه‌ای `ambiguousCreateMaxAgeMs` در موتور آشتی تنظیم شده است تا هیچ پرداخت فعالی پیش از
 * تعیین تکلیف آشتی، رزرو کوپن خود را از دست ندهد.
 */
export const DEFAULT_COUPON_RESERVATION_TTL_MINUTES = 65;

/**
 * نرمال‌سازی امن `usageLimitPerUser`:
 * مقادیر `null`، `undefined`، غیرعددی یا کمتر از ۱ همواره به پیش‌فرض ایمن `1` تفسیر می‌شوند
 * تا عبارت جاوااسکریپتی `0 >= null` (که `true` می‌شود!) هرگز کاربر اول را مسدود نکند.
 */
export function normalizeUsageLimitPerUser(value: unknown): number {
  if (value === null || value === undefined) return 1;
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 1) return 1;
  return num;
}

/**
 * بررسی یکپارچه ظرفیت کل و ظرفیت فردی کوپن در پیش‌بررسی‌های کنترلر/سبد خرید
 */
export function checkCouponCapacityPrecheck(
  coupon: {
    usageLimit?: number | null;
    usedCount?: number | null;
    reservedCount?: number | null;
    usageLimitPerUser?: number | null;
    usedBy?: Array<{ user?: mongoose.Types.ObjectId | string | null }>;
    reservations?: Array<{ user?: mongoose.Types.ObjectId | string | null }>;
  },
  userId: mongoose.Types.ObjectId | string,
): { allowed: boolean; reason?: 'global_limit' | 'per_user_limit'; message?: string } {
  const totalActiveUsages = Math.max(0, Number(coupon.usedCount || 0)) + Math.max(0, Number(coupon.reservedCount || 0));
  if (
    coupon.usageLimit !== null &&
    coupon.usageLimit !== undefined &&
    Number.isFinite(Number(coupon.usageLimit)) &&
    totalActiveUsages >= Number(coupon.usageLimit)
  ) {
    return {
      allowed: false,
      reason: 'global_limit',
      message: 'ظرفیت استفاده از این کد تخفیف تکمیل شده است',
    };
  }

  const userIdStr = String(userId);
  const userUsed = (coupon.usedBy || []).filter(
    (u) => u?.user && String(u.user) === userIdStr,
  ).length;
  const userReserved = (coupon.reservations || []).filter(
    (r) => r?.user && String(r.user) === userIdStr,
  ).length;
  const perUserLimit = normalizeUsageLimitPerUser(coupon.usageLimitPerUser);

  if (userUsed + userReserved >= perUserLimit) {
    return {
      allowed: false,
      reason: 'per_user_limit',
      message: 'شما قبلاً از این کد تخفیف استفاده کرده‌اید',
    };
  }

  return { allowed: true };
}

/**
 * خواندن سقف زمانی سیاست پذیرش callback دیرهنگام کوپن (ساعت).
 * توجه: این مقدار یک سیاست قابل‌تنظیم کسب‌وکار است، نه یک الزام قانونی شاپرک/بانکی.
 */
export function getCouponLateHonorMaxHours(): number {
  const raw = process.env.COUPON_LATE_HONOR_MAX_HOURS;
  if (!raw) return DEFAULT_COUPON_LATE_HONOR_MAX_HOURS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_COUPON_LATE_HONOR_MAX_HOURS;
  }
  return parsed;
}

export interface CouponScopeResult {
  valid: boolean;
  reason?: string;
}

export async function validateCouponScope(
  coupon: any,
  courseIds: string[],
  categoryIds: string[],
  userId: string,
): Promise<CouponScopeResult> {
  if (coupon.applicableCourses?.length > 0) {
    const allowed: string[] = coupon.applicableCourses.map(String);
    const allInScope = courseIds.every((id) => allowed.includes(id));
    if (!allInScope) {
      return { valid: false, reason: 'کوپن برای دوره‌های انتخابی قابل استفاده نیست' };
    }
  }

  if (coupon.applicableCategories?.length > 0) {
    const allowed: string[] = coupon.applicableCategories.map(String);
    const allInScope = categoryIds.every((id) => allowed.includes(id));
    if (!allInScope) {
      return { valid: false, reason: 'کوپن برای دسته‌بندی دوره‌های شما فعال نیست' };
    }
  }

  if (coupon.excludedCourses?.length > 0) {
    const excluded: string[] = coupon.excludedCourses.map(String);
    const hasExcluded = courseIds.some((id) => excluded.includes(id));
    if (hasExcluded) {
      return { valid: false, reason: 'برخی دوره‌های سبد از تخفیف مستثنی هستند' };
    }
  }

  if (coupon.isFirstPurchaseOnly) {
    const previousPurchase = await Payment.findOne({
      user: userId,
      status: PaymentStatus.SUCCESS,
      paymentMethod: { $nin: ['free', 'wallet-topup'] },
    }).select('_id');
    if (previousPurchase) {
      return { valid: false, reason: 'این کوپن فقط برای اولین خرید است' };
    }
  }

  return { valid: true };
}

/** ساخت عبارت `$and` اتمیک برای کنترل همزمان ظرفیت کل و ظرفیت هر کاربر */
function buildAtomicCapacityAndClauses(userObjectId: mongoose.Types.ObjectId) {
  const totalActiveExpr = {
    $add: [{ $ifNull: ['$usedCount', 0] }, { $ifNull: ['$reservedCount', 0] }],
  };

  const userUsedCountExpr = {
    $size: {
      $filter: {
        input: { $ifNull: ['$usedBy', []] },
        as: 'u',
        cond: { $eq: ['$$u.user', userObjectId] },
      },
    },
  };

  const userReservedCountExpr = {
    $size: {
      $filter: {
        input: { $ifNull: ['$reservations', []] },
        as: 'r',
        cond: { $eq: ['$$r.user', userObjectId] },
      },
    },
  };

  const safePerUserLimitExpr = {
    $cond: [
      { $gte: [{ $ifNull: ['$usageLimitPerUser', 1] }, 1] },
      { $ifNull: ['$usageLimitPerUser', 1] },
      1,
    ],
  };

  return [
    {
      $expr: {
        $or: [
          { $eq: [{ $ifNull: ['$usageLimit', null] }, null] },
          { $lt: [totalActiveExpr, '$usageLimit'] },
        ],
      },
    },
    {
      $expr: {
        $lt: [
          { $add: [userUsedCountExpr, userReservedCountExpr] },
          safePerUserLimitExpr,
        ],
      },
    },
  ];
}

async function throwDescriptiveCouponCapacityError(
  couponId: mongoose.Types.ObjectId,
  userId: mongoose.Types.ObjectId,
  session?: ClientSession,
): Promise<never> {
  const doc = await Coupon.findById(couponId).session(session || null);
  if (!doc || !doc.isActive) {
    throw ApiError.badRequest('کد تخفیف نامعتبر یا غیرفعال شده است');
  }
  const now = new Date();
  if (doc.validFrom > now || doc.validUntil < now) {
    throw ApiError.badRequest('کد تخفیف نامعتبر یا منقضی شده است');
  }
  const capacityCheck = checkCouponCapacityPrecheck(doc, userId);
  if (!capacityCheck.allowed && capacityCheck.message) {
    throw ApiError.badRequest(capacityCheck.message);
  }
  throw ApiError.badRequest('ظرفیت استفاده از این کد تخفیف تکمیل شده است');
}

/**
 * ۱. رزرو اتمیک کوپن برای پرداخت درگاهی پیش از هدایت کاربر به درگاه.
 */
export async function reserveCouponAtomically(params: {
  couponId: mongoose.Types.ObjectId | string;
  userId: mongoose.Types.ObjectId | string;
  paymentId: mongoose.Types.ObjectId | string;
  ttlMinutes?: number;
  session?: ClientSession;
}): Promise<ICoupon> {
  const couponOid = new mongoose.Types.ObjectId(String(params.couponId));
  const userOid = new mongoose.Types.ObjectId(String(params.userId));
  const paymentOid = new mongoose.Types.ObjectId(String(params.paymentId));
  const now = new Date();
  const ttlMs = (params.ttlMinutes ?? DEFAULT_COUPON_RESERVATION_TTL_MINUTES) * 60 * 1000;
  const expiresAt = new Date(now.getTime() + ttlMs);

  const alreadyReserved = await Coupon.findOne({
    _id: couponOid,
    $or: [{ 'reservations.payment': paymentOid }, { 'usedBy.payment': paymentOid }],
  }).session(params.session || null);
  if (alreadyReserved) return alreadyReserved;

  const updated = await Coupon.findOneAndUpdate(
    {
      _id: couponOid,
      isActive: true,
      validFrom: { $lte: now },
      validUntil: { $gte: now },
      'reservations.payment': { $ne: paymentOid },
      'usedBy.payment': { $ne: paymentOid },
      $and: buildAtomicCapacityAndClauses(userOid),
    },
    {
      $inc: { reservedCount: 1 },
      $push: {
        reservations: {
          user: userOid,
          payment: paymentOid,
          reservedAt: now,
          expiresAt,
        },
      },
    },
    { new: true, session: params.session },
  );

  if (!updated) {
    return throwDescriptiveCouponCapacityError(couponOid, userOid, params.session);
  }
  return updated;
}

/**
 * ۲. آزادسازی اتمیک و ایدمپوتنت رزرو کوپن (در خطای قطعی create یا انقضا/رد قطعی درگاه).
 */
export async function releaseCouponReservationAtomically(params: {
  couponId?: mongoose.Types.ObjectId | string | null;
  paymentId: mongoose.Types.ObjectId | string;
  session?: ClientSession;
}): Promise<boolean> {
  if (!params.couponId) return false;
  const couponOid = new mongoose.Types.ObjectId(String(params.couponId));
  const paymentOid = new mongoose.Types.ObjectId(String(params.paymentId));

  const released = await Coupon.findOneAndUpdate(
    {
      _id: couponOid,
      'reservations.payment': paymentOid,
      reservedCount: { $gt: 0 },
    },
    {
      $inc: { reservedCount: -1 },
      $pull: { reservations: { payment: paymentOid } },
    },
    { new: true, session: params.session },
  );

  if (released) return true;

  // محافظت در برابر داده ناهمخوان قدیمی که رکورد رزرو داشته ولی شمارنده صفر بوده است
  const cleaned = await Coupon.findOneAndUpdate(
    {
      _id: couponOid,
      'reservations.payment': paymentOid,
    },
    {
      $pull: { reservations: { payment: paymentOid } },
    },
    { new: true, session: params.session },
  );
  return Boolean(cleaned);
}

/**
 * ۳. مصرف مستقیم اتمیک برای پرداخت‌های همگام (`wallet` / `free`).
 */
export async function consumeCouponImmediatelyAtomically(params: {
  couponId: mongoose.Types.ObjectId | string;
  userId: mongoose.Types.ObjectId | string;
  paymentId: mongoose.Types.ObjectId | string;
  session?: ClientSession;
}): Promise<ICoupon> {
  const couponOid = new mongoose.Types.ObjectId(String(params.couponId));
  const userOid = new mongoose.Types.ObjectId(String(params.userId));
  const paymentOid = new mongoose.Types.ObjectId(String(params.paymentId));
  const now = new Date();

  const alreadyUsed = await Coupon.findOne({
    _id: couponOid,
    'usedBy.payment': paymentOid,
  }).session(params.session || null);
  if (alreadyUsed) return alreadyUsed;

  const updated = await Coupon.findOneAndUpdate(
    {
      _id: couponOid,
      isActive: true,
      validFrom: { $lte: now },
      validUntil: { $gte: now },
      'usedBy.payment': { $ne: paymentOid },
      $and: buildAtomicCapacityAndClauses(userOid),
    },
    {
      $inc: { usedCount: 1 },
      $push: { usedBy: { user: userOid, usedAt: now, payment: paymentOid } },
    },
    { new: true, session: params.session },
  );

  if (!updated) {
    return throwDescriptiveCouponCapacityError(couponOid, userOid, params.session);
  }
  return updated;
}

export type CommitGatewayCouponOutcome =
  | 'committed_from_reservation'
  | 'already_committed'
  | 'committed_direct'
  | 'late_honored_overflow'
  | 'coupon_deleted'
  | 'policy_window_exceeded';

export interface CommitGatewayCouponResult {
  outcome: CommitGatewayCouponOutcome;
  warningCode?: string;
}

/**
 * ۴. قطعی‌سازی مصرف کوپن هنگام `finalizeGatewayPayment` (درون همان `session` مالی).
 *
 * سناریوهای تحت پوشش:
 *  - الف) رزرو فعال وجود دارد -> تبدیل اتمیک رزرو به مصرف قطعی (`reservedCount - 1`, `usedCount + 1`)
 *  - ب) قبلاً برای همین پرداخت ثبت شده -> ایدمپوتنت بدون تغییر
 *  - ج) کوپن توسط ادمین حذف شده -> عدم شکست تراکنش پولی دانشجو + هشدار ممیزی
 *  - د) رزرو قبلاً آزاد شده و callback دیرهنگام `PAID` رسیده است:
 *       * اگر خارج از پنجره سیاست کسب‌وکار (`COUPON_LATE_HONOR_MAX_HOURS`) باشد -> `policy_window_exceeded`
 *       * اگر ظرفیت هنوز باز است -> ثبت عادی مصرف
 *       * اگر ظرفیت توسط کاربر دیگر پر شده -> ثبت در `lateHonoredUsages` بدون شکستن سقف `usedCount` + هشدار ادمین
 */
export async function commitGatewayCouponOnFinalize(params: {
  couponId: mongoose.Types.ObjectId | string;
  userId: mongoose.Types.ObjectId | string;
  paymentId: mongoose.Types.ObjectId | string;
  paymentCreatedAt?: Date;
  now?: Date;
  allowAdminPolicyOverride?: boolean;
  session: ClientSession;
}): Promise<CommitGatewayCouponResult> {
  const couponOid = new mongoose.Types.ObjectId(String(params.couponId));
  const userOid = new mongoose.Types.ObjectId(String(params.userId));
  const paymentOid = new mongoose.Types.ObjectId(String(params.paymentId));
  const now = params.now ?? new Date();

  const existingCoupon = await Coupon.findById(couponOid).session(params.session);
  if (!existingCoupon) {
    return {
      outcome: 'coupon_deleted',
      warningCode: 'COUPON_DELETED_BEFORE_FINALIZE',
    };
  }

  const alreadyInUsedBy = (existingCoupon.usedBy || []).some(
    (u) => String(u.payment) === paymentOid.toString(),
  );
  const alreadyInLateHonored = (existingCoupon.lateHonoredUsages || []).some(
    (u) => String(u.payment) === paymentOid.toString(),
  );
  if (alreadyInUsedBy || alreadyInLateHonored) {
    return { outcome: 'already_committed' };
  }

  // الف) تبدیل اتمیک رزرو فعال به مصرف قطعی
  const fromReservation = await Coupon.findOneAndUpdate(
    {
      _id: couponOid,
      'reservations.payment': paymentOid,
      'usedBy.payment': { $ne: paymentOid },
      reservedCount: { $gt: 0 },
    },
    {
      $inc: { reservedCount: -1, usedCount: 1 },
      $pull: { reservations: { payment: paymentOid } },
      $push: { usedBy: { user: userOid, usedAt: now, payment: paymentOid } },
    },
    { new: true, session: params.session },
  );
  if (fromReservation) {
    return { outcome: 'committed_from_reservation' };
  }

  // د) رزرو وجود ندارد (مثلاً پس از انقضا آزاد شده و اکنون callback دیرهنگام PAID رسیده است)
  const createdAt = params.paymentCreatedAt ? new Date(params.paymentCreatedAt) : now;
  const ageHours = Math.max(0, (now.getTime() - createdAt.getTime()) / (60 * 60 * 1000));
  const maxPolicyHours = getCouponLateHonorMaxHours();
  if (ageHours > maxPolicyHours && !params.allowAdminPolicyOverride) {
    return {
      outcome: 'policy_window_exceeded',
      warningCode: 'LATE_CALLBACK_COUPON_POLICY_EXCEEDED',
    };
  }

  // اگر هنوز ظرفیت کل و فردی باز است، مصرف استاندارد ثبت کن (حتی اگر validUntil گذشته باشد چون پرداخت معتبر است)
  const directCommit = await Coupon.findOneAndUpdate(
    {
      _id: couponOid,
      'usedBy.payment': { $ne: paymentOid },
      $and: buildAtomicCapacityAndClauses(userOid),
    },
    {
      $inc: { usedCount: 1 },
      $push: { usedBy: { user: userOid, usedAt: now, payment: paymentOid } },
    },
    { new: true, session: params.session },
  );
  if (directCommit) {
    return { outcome: 'committed_direct' };
  }

  // ظرفیت پر شده است ولی پرداخت پول واقعی کاربر در پنجره مجاز سیاست (یا با تایید صریح ادمین) تایید شده است:
  // سفارش دانشجو محترم شمرده می‌شود و رویداد در lateHonoredUsages برای ممیزی ادمین ثبت می‌گردد.
  const lateRes = await Coupon.updateOne(
    {
      _id: couponOid,
      'lateHonoredUsages.payment': { $ne: paymentOid },
    },
    {
      $push: {
        lateHonoredUsages: {
          user: userOid,
          payment: paymentOid,
          honoredAt: now,
          reason: params.allowAdminPolicyOverride
            ? 'ADMIN_APPROVED_FLAGGED_RECOVERY'
            : 'LATE_PAID_AFTER_RESERVATION_RELEASE',
        },
      },
    },
    { session: params.session },
  );

  if (lateRes.matchedCount === 0) {
    const checkAgain = await Coupon.findById(couponOid).session(params.session);
    if (!checkAgain) {
      return {
        outcome: 'coupon_deleted',
        warningCode: 'COUPON_DELETED_BEFORE_FINALIZE',
      };
    }
    return { outcome: 'already_committed' };
  }

  return {
    outcome: 'late_honored_overflow',
    warningCode: 'COUPON_LATE_HONORED_OVER_CAPACITY',
  };
}

/**
 * ۵. بازگرداندن سهم کوپن فقط در «بازپرداخت کامل» سفارش (هرگز در بازپرداخت جزئی اجرا نمی‌شود).
 */
export async function restoreCouponOnFullRefundAtomically(params: {
  couponId?: mongoose.Types.ObjectId | string | null;
  userId: mongoose.Types.ObjectId | string;
  paymentId: mongoose.Types.ObjectId | string;
  session: ClientSession;
}): Promise<boolean> {
  if (!params.couponId) return false;
  const couponOid = new mongoose.Types.ObjectId(String(params.couponId));
  const userOid = new mongoose.Types.ObjectId(String(params.userId));
  const paymentOid = new mongoose.Types.ObjectId(String(params.paymentId));

  const restored = await Coupon.findOneAndUpdate(
    {
      _id: couponOid,
      'usedBy.payment': paymentOid,
      usedCount: { $gt: 0 },
    },
    {
      $inc: { usedCount: -1 },
      $pull: { usedBy: { user: userOid, payment: paymentOid } },
    },
    { new: true, session: params.session },
  );

  return Boolean(restored);
}

export interface SweepOrphanedCouponOptions {
  now?: Date;
  batchSize?: number;
  afterReleaseInTx?: (ctx: {
    couponId: mongoose.Types.ObjectId;
    paymentId: mongoose.Types.ObjectId;
    session: ClientSession;
  }) => Promise<void>;
}

/**
 * ۶. پاک‌سازی اتمیک و Idempotent رزروهای منقضی‌شده‌ی کوپن فقط برای پرداخت‌هایی که دیگر `PENDING` نیستند
 *    (یا سند `Payment` آن‌ها دیگر وجود ندارد)، همراه با کاهش دقیق یک‌باره‌ی `reservedCount` درون تراکنش.
 */
export async function sweepOrphanedCouponReservationsAtomically(
  options?: SweepOrphanedCouponOptions,
): Promise<number> {
  const now = options?.now ?? new Date();
  const batchSize = options?.batchSize ?? 100;

  const candidateCoupons = await Coupon.find({
    'reservations.expiresAt': { $lte: now },
  })
    .select('_id reservations')
    .limit(batchSize)
    .lean();

  const seenPairs = new Set<string>();
  const expiredTargets: Array<{
    couponId: mongoose.Types.ObjectId;
    paymentId: mongoose.Types.ObjectId;
  }> = [];

  for (const couponDoc of candidateCoupons) {
    for (const r of couponDoc.reservations || []) {
      if (!r?.payment || !r?.expiresAt) continue;
      if (new Date(r.expiresAt).getTime() > now.getTime()) continue;

      const pairKey = `${String(couponDoc._id)}:${String(r.payment)}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      expiredTargets.push({
        couponId: new mongoose.Types.ObjectId(String(couponDoc._id)),
        paymentId: new mongoose.Types.ObjectId(String(r.payment)),
      });
    }
  }

  let releasedTotal = 0;

  for (const target of expiredTargets) {
    const session = await mongoose.startSession();
    let releasedInThisTx = false;

    try {
      await session.withTransaction(async () => {
        releasedInThisTx = false;

        const payment = await Payment.findById(target.paymentId)
          .session(session)
          .select('status');

        // اگر پرداخت هنوز در وضعیت PENDING است، رزرو به پرداخت زنده تعلق دارد و نباید آزاد شود
        if (payment && payment.status === PaymentStatus.PENDING) {
          return;
        }

        const didRelease = await releaseCouponReservationAtomically({
          couponId: target.couponId,
          paymentId: target.paymentId,
          session,
        });

        if (didRelease) {
          releasedInThisTx = true;
          if (options?.afterReleaseInTx) {
            await options.afterReleaseInTx({
              couponId: target.couponId,
              paymentId: target.paymentId,
              session,
            });
          }
        }
      });

      if (releasedInThisTx) {
        releasedTotal += 1;
      }
    } finally {
      await session.endSession();
    }
  }

  return releasedTotal;
}

export default validateCouponScope;
