/**
 * 🛒 سرویس اتمیک مدیریت سبد خرید و بازمحاسبه کوپن/تخفیف در مرزهای مجاز
 *
 * اصول:
 *  - حذف اقلام خریداری‌شده فقط بر اساس `Cart.items._id` (`sourceCartItemId`) انجام می‌شود:
 *    * خرید مستقیم دوره (بدون عبور از سبد) به سبد خرید دست نمی‌زند.
 *    * اگر کاربر پیش از رسیدن callback درگاه، آیتمی را از سبد حذف و دوباره اضافه کند
 *      (`_id` جدید ساب‌داکیومنت)، آیتم جدید به‌اشتباه پاک نمی‌شود.
 *    * اقلام خریداری‌نشده در سبد باقی می‌مانند.
 *  - پس از هر تغییر در اقلام سبد، کوپن، سقف تخفیف ۸۰٪ (`getMinimumAllowedPrice`)،
 *    `discountAmount` و `finalPrice` از صفر بازمحاسبه می‌شوند.
 */

import mongoose, { ClientSession } from 'mongoose';
import Cart, { ICart } from '../models/Cart';
import Course from '../models/Course';
import Coupon from '../models/Coupon';
import { calculateCoursePricing } from './pricing.service';
import { getActiveCampaign } from './campaign.service';
import { validateCouponScope, checkCouponCapacityPrecheck } from './coupon.service';
import { getMinimumAllowedPrice } from '../config/discount.config';

export async function recalculateCartState(
  cart: ICart,
  options?: { session?: ClientSession; userId?: string },
): Promise<ICart> {
  const session = options?.session;

  if (!cart.items || cart.items.length === 0) {
    cart.coupon = undefined;
    cart.totalPrice = 0;
    cart.discountAmount = 0;
    cart.finalPrice = 0;
    await cart.save({ session });
    return cart;
  }

  const { campaign: activeCampaign } = await getActiveCampaign();
  const now = new Date();

  let totalPrice = 0;
  const resolvedItems: Array<{
    lockedPrice: number;
    originalPrice: number;
    courseIdStr: string;
    categoryIdStr?: string;
  }> = [];

  for (const item of cart.items as any[]) {
    if (!item.course) continue;
    const courseDoc =
      typeof item.course === 'object' && item.course._id
        ? item.course
        : await Course.findById(item.course).session(session || null);

    if (!courseDoc) continue;

    const livePricing = calculateCoursePricing(courseDoc, now, activeCampaign);
    const rawLocked =
      item.priceAtAdd !== undefined && item.priceAtAdd !== null
        ? item.priceAtAdd
        : livePricing.currentPrice;
    const originalPrice = Math.max(0, courseDoc.price || 0);
    const minAllowed = courseDoc.isFree ? 0 : getMinimumAllowedPrice(originalPrice);
    const lockedPrice = Math.max(minAllowed, Math.max(0, Math.round(rawLocked)));

    const lockedDiscountPercent =
      originalPrice > 0
        ? Math.max(0, Math.round(((originalPrice - lockedPrice) / originalPrice) * 100))
        : 0;

    if (typeof item.course === 'object' && item.course._id) {
      item.course.pricing = {
        ...livePricing,
        currentPrice: lockedPrice,
        currentDiscountPercent: lockedDiscountPercent,
        discountActive: lockedDiscountPercent > 0,
      };
      item.course.currentPrice = lockedPrice;
      item.course.discountPercentage = lockedDiscountPercent;
    }

    totalPrice += lockedPrice;
    resolvedItems.push({
      lockedPrice,
      originalPrice,
      courseIdStr: String(courseDoc._id),
      categoryIdStr: courseDoc.category ? String(courseDoc.category) : undefined,
    });
  }

  cart.totalPrice = totalPrice;

  if (!cart.coupon || totalPrice === 0) {
    if (totalPrice === 0) cart.coupon = undefined;
    cart.discountAmount = 0;
    cart.finalPrice = totalPrice;
    await cart.save({ session });
    return cart;
  }

  const coupon = await Coupon.findById(cart.coupon).session(session || null);
  const userIdStr = options?.userId || String(cart.user);

  let couponValid = Boolean(
    coupon &&
      coupon.isActive &&
      new Date(coupon.validFrom) <= now &&
      new Date(coupon.validUntil) >= now &&
      (!coupon.minPurchase || totalPrice >= coupon.minPurchase),
  );

  if (couponValid && coupon) {
    const capacityCheck = checkCouponCapacityPrecheck(coupon, userIdStr);
    if (!capacityCheck.allowed) {
      couponValid = false;
    } else {
      const scopeCheck = await validateCouponScope(
        coupon,
        resolvedItems.map((r) => r.courseIdStr),
        resolvedItems.map((r) => r.categoryIdStr).filter((x): x is string => Boolean(x)),
        userIdStr,
      );
      if (!scopeCheck.valid) {
        couponValid = false;
      }
    }
  }

  if (!couponValid || !coupon) {
    cart.coupon = undefined;
    cart.discountAmount = 0;
    cart.finalPrice = totalPrice;
    await cart.save({ session });
    return cart;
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
  let runningTarget = 0;
  let boundedFinalSum = 0;

  resolvedItems.forEach((ri, idx) => {
    const isLast = idx === resolvedItems.length - 1;
    const ratio = totalPrice > 0 ? ri.lockedPrice / totalPrice : 0;
    const rawItemTarget = isLast
      ? targetFinal - runningTarget
      : Math.round(targetFinal * ratio);
    runningTarget += rawItemTarget;

    const minAllowed = ri.originalPrice > 0 ? getMinimumAllowedPrice(ri.originalPrice) : 0;
    const boundedItem =
      targetFinal === 0 && coupon.discountType === 'percentage' && coupon.discountValue === 100
        ? 0
        : Math.max(minAllowed, Math.max(0, rawItemTarget));
    boundedFinalSum += boundedItem;
  });

  cart.finalPrice = Math.min(totalPrice, Math.max(0, boundedFinalSum));
  cart.discountAmount = Math.max(0, totalPrice - cart.finalPrice);

  await cart.save({ session });
  return cart;
}

/**
 * حذف انتخابی اقلام خریداری‌شده از سبد خرید بر اساس `_id` ساب‌داکیومنت‌ها درون تراکنش مالی.
 */
export async function removePurchasedCartItemsInSession(params: {
  userId: mongoose.Types.ObjectId | string;
  sourceCartItemIds: Array<mongoose.Types.ObjectId | string | undefined | null>;
  session: ClientSession;
}): Promise<void> {
  const validIds = params.sourceCartItemIds
    .filter((id): id is mongoose.Types.ObjectId | string => Boolean(id))
    .map((id) => String(id));

  // خرید مستقیم (بدون سبد خرید) -> هیچ تغییری در سبد خرید کاربر داده نمی‌شود
  if (validIds.length === 0) {
    return;
  }

  const cart = await Cart.findOne({ user: params.userId }).session(params.session);
  if (!cart || !cart.items || cart.items.length === 0) {
    return;
  }

  const idSet = new Set(validIds);
  const remainingItems = cart.items.filter(
    (item) => !item._id || !idSet.has(item._id.toString()),
  );

  if (remainingItems.length === cart.items.length) {
    return;
  }

  cart.items = remainingItems;
  await recalculateCartState(cart, {
    session: params.session,
    userId: String(params.userId),
  });
}
