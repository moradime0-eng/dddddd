import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Coupon from '../models/Coupon';
import Cart from '../models/Cart';
import Course from '../models/Course';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { asyncHandler } from '../middlewares/asyncHandler';
import { getPaginationOptions } from '../utils/paginationHelper';
import {
  validateCouponScope,
  checkCouponCapacityPrecheck,
  normalizeUsageLimitPerUser,
} from '../services/coupon.service';
import { recalculateCartState } from '../services/cart.service';
import { getActiveCampaign } from '../services/campaign.service';
import { calculateCoursePricing } from '../services/pricing.service';
import { getMinimumAllowedPrice } from '../config/discount.config';

/**
 * ⚠️ FIX SECURITY: ویلست فیلدهای مجاز کوپون.
 * پیش از این `...req.body` مستقیماً در create/update پخش می‌شد، بنابراین
 * با ارسال usedCount / usedBy / createdBy می‌شد سقف مصرف و سابقه را جعل کرد.
 */
const COUPON_WRITABLE_FIELDS = [
  'code',
  'description',
  'discountType',
  'discountValue',
  'maxDiscount',
  'minPurchase',
  'applicableCourses',
  'applicableCategories',
  'excludedCourses',
  'usageLimit',
  'usageLimitPerUser',
  'validFrom',
  'validUntil',
  'isActive',
  'isFirstPurchaseOnly',
] as const;

function pickCouponFields(body: any): Record<string, any> {
  const out: Record<string, any> = {};
  for (const key of COUPON_WRITABLE_FIELDS) {
    if (body[key] !== undefined) {
      out[key] =
        key === 'usageLimitPerUser'
          ? normalizeUsageLimitPerUser(body[key])
          : body[key];
    }
  }
  return out;
}

export const createCoupon = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();

  if (!req.body.code) throw ApiError.badRequest('کد تخفیف الزامی است');

  const existing = await Coupon.findOne({ code: req.body.code.toUpperCase() });
  if (existing) {
    throw ApiError.conflict('کد تخفیف با این نام قبلاً وجود دارد');
  }

  const coupon = await Coupon.create({
    ...pickCouponFields(req.body),
    code: req.body.code.toUpperCase(),
    createdBy: req.user._id,
  });

  return ApiResponse.created(res, coupon, 'کد تخفیف با موفقیت ایجاد شد');
});

export const getAllCoupons = asyncHandler(async (req: Request, res: Response) => {
  const { page, limit, skip } = getPaginationOptions(req);
  const filter: Record<string, any> = {};

  if (req.query.isActive !== undefined) {
    filter.isActive = req.query.isActive === 'true';
  }

  const coupons = await Coupon.find(filter)
    .populate('createdBy', 'fullName email')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit);

  const total = await Coupon.countDocuments(filter);

  return ApiResponse.paginated(res, coupons, page, limit, total);
});

export const getCouponById = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;

  const coupon = await Coupon.findById(id).populate('createdBy', 'fullName email');
  if (!coupon) throw ApiError.notFound('کد تخفیف یافت نشد');

  return ApiResponse.success(res, coupon);
});

export const updateCoupon = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;

  // ⚠️ FIX SECURITY: به‌جای `$set: req.body` از ویلست فیلدها استفاده می‌شود
  const updates = pickCouponFields(req.body);

  if (updates.code) {
    updates.code = updates.code.toUpperCase();
  }

  const coupon = await Coupon.findByIdAndUpdate(
    id,
    { $set: updates },
    { new: true, runValidators: true },
  );
  if (!coupon) throw ApiError.notFound('کد تخفیف یافت نشد');

  return ApiResponse.success(res, coupon, 'کد تخفیف با موفقیت بروزرسانی شد');
});

export const deleteCoupon = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;

  const coupon = await Coupon.findByIdAndDelete(id);
  if (!coupon) throw ApiError.notFound('کد تخفیف یافت نشد');

  return ApiResponse.success(res, null, 'کد تخفیف با موفقیت حذف شد');
});

export const validateCoupon = asyncHandler(async (req: Request, res: Response) => {
  const { code, courseId, courseIds: bodyCourseIds } = req.body;
  if (!req.user) throw ApiError.unauthorized();

  const coupon = await Coupon.findOne({
    code: code.toUpperCase(),
    isActive: true,
    validFrom: { $lte: new Date() },
    validUntil: { $gte: new Date() },
  });

  if (!coupon) {
    throw ApiError.badRequest('کد تخفیف نامعتبر یا منقضی شده است');
  }

  const capacityCheck = checkCouponCapacityPrecheck(coupon, req.user._id);
  if (!capacityCheck.allowed) {
    throw ApiError.badRequest(
      capacityCheck.reason || 'ظرفیت استفاده از این کد تخفیف تکمیل شده است',
    );
  }

  // پشتیبانی از خرید مستقیم دوره (بدون تداخل با اقلام سبد خرید کاربر)
  const directCourseIds: string[] = Array.isArray(bodyCourseIds)
    ? bodyCourseIds.filter((id: unknown): id is string => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id))
    : typeof courseId === 'string' && mongoose.Types.ObjectId.isValid(courseId)
      ? [courseId]
      : [];

  if (directCourseIds.length > 0) {
    const courses = await Course.find({ _id: { $in: directCourseIds } }).select(
      'category price discountPrice discountType countdownDiscount countdownEndsAt isFree',
    );
    if (courses.length === 0) {
      throw ApiError.notFound('دوره مورد نظر یافت نشد');
    }

    const categoryIds = [
      ...new Set(courses.map((c: any) => c.category?.toString()).filter((v): v is string => !!v)),
    ];
    const scopeCheck = await validateCouponScope(
      coupon,
      courses.map((c) => c._id.toString()),
      categoryIds,
      req.user._id.toString(),
    );
    if (!scopeCheck.valid) {
      throw ApiError.badRequest(
        scopeCheck.reason || 'کد تخفیف برای این دوره قابل استفاده نیست',
      );
    }

    const { campaign: activeCampaign } = await getActiveCampaign();
    const now = new Date();
    const pricedItems: Array<{ originalPrice: number; basePrice: number }> = [];
    for (const c of courses) {
      const eff = calculateCoursePricing(c as any, now, activeCampaign);
      pricedItems.push({
        originalPrice: c.isFree ? 0 : c.price,
        basePrice: eff.currentPrice,
      });
    }

    const totalPrice = pricedItems.reduce((sum, it) => sum + it.basePrice, 0);
    if (coupon.minPurchase && totalPrice < coupon.minPurchase) {
      throw ApiError.badRequest(
        `حداقل مبلغ خرید برای این کد تخفیف ${coupon.minPurchase.toLocaleString('fa-IR')} تومان است`,
      );
    }

    let rawDiscount = 0;
    if (coupon.discountType === 'percentage') {
      rawDiscount = Math.round((totalPrice * coupon.discountValue) / 100);
      if (coupon.maxDiscount && rawDiscount > coupon.maxDiscount) {
        rawDiscount = coupon.maxDiscount;
      }
    } else {
      rawDiscount = Math.min(coupon.discountValue, totalPrice);
    }
    rawDiscount = Math.max(0, Math.min(rawDiscount, totalPrice));

    const targetFinal = Math.max(0, totalPrice - rawDiscount);
    const isExplicitHundredPercentFree =
      coupon.discountType === 'percentage' && coupon.discountValue === 100;

    let runningTarget = 0;
    let boundedFinalSum = 0;
    pricedItems.forEach((it, idx) => {
      const isLast = idx === pricedItems.length - 1;
      const ratio = totalPrice > 0 ? it.basePrice / totalPrice : 0;
      const rawItemTarget = isLast
        ? targetFinal - runningTarget
        : Math.round(targetFinal * ratio);
      runningTarget += rawItemTarget;

      const minAllowed = it.originalPrice > 0 ? getMinimumAllowedPrice(it.originalPrice) : 0;
      const boundedItem =
        it.originalPrice === 0 || (targetFinal === 0 && isExplicitHundredPercentFree)
          ? 0
          : Math.max(minAllowed, Math.max(0, rawItemTarget));
      boundedFinalSum += boundedItem;
    });

    const finalPrice = Math.min(totalPrice, Math.max(0, boundedFinalSum));
    const calculatedDiscount = Math.max(0, totalPrice - finalPrice);

    return ApiResponse.success(
      res,
      {
        valid: true,
        code: coupon.code,
        discountType: coupon.discountType,
        discountValue: coupon.discountValue,
        maxDiscount: coupon.maxDiscount,
        minPurchase: coupon.minPurchase,
        totalPrice,
        calculatedDiscount,
        finalPrice,
      },
      'کد تخفیف معتبر است',
    );
  }

  const cart = await Cart.findOne({ user: req.user._id }).populate(
    'items.course',
    'category price discountPrice discountType countdownDiscount discountEndsAt isFree',
  );
  const cartItems = (cart?.items ?? []) as any[];
  const courseIds = cartItems
    .map((it) =>
      typeof it.course === 'object' && it.course?._id
        ? it.course._id.toString()
        : it.course?.toString(),
    )
    .filter((v): v is string => !!v);
  const categoryIds = [
    ...new Set(
      cartItems
        .map((it) =>
          typeof it.course === 'object' ? it.course?.category?.toString() : undefined,
        )
        .filter((v): v is string => !!v),
    ),
  ];

  const scopeCheck = await validateCouponScope(
    coupon,
    courseIds,
    categoryIds,
    req.user!._id.toString(),
  );
  if (!scopeCheck.valid) {
    throw ApiError.badRequest(
      scopeCheck.reason || 'کد تخفیف برای سبد خرید شما قابل استفاده نیست',
    );
  }

  const totalPrice = cart?.totalPrice ?? 0;
  let calculatedDiscount = 0;
  let finalCartPrice = totalPrice;

  if (cart && cart.items.length > 0) {
    if (coupon.minPurchase && totalPrice < coupon.minPurchase) {
      throw ApiError.badRequest(
        `حداقل مبلغ خرید برای این کد تخفیف ${coupon.minPurchase.toLocaleString('fa-IR')} تومان است`,
      );
    }
    cart.coupon = coupon._id;
    await recalculateCartState(cart, { userId: req.user._id.toString() });
    await cart.save();
    calculatedDiscount = cart.discountAmount;
    finalCartPrice = cart.finalPrice;
  }

  return ApiResponse.success(
    res,
    {
      valid: true,
      code: coupon.code,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      maxDiscount: coupon.maxDiscount,
      minPurchase: coupon.minPurchase,
      totalPrice: cart?.totalPrice ?? totalPrice,
      calculatedDiscount,
      finalPrice: finalCartPrice,
    },
    'کد تخفیف معتبر است',
  );
});
