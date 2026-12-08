/// <reference types="jest" />
/**
 * 🧪 تست‌های جامع فاز ۶ و ۷ — چرخه اتمیک کوپن (رزرو، آزادسازی، callback دیرهنگام در/خارج پنجره سیاست ۷۲ ساعته،
 * کوپن حذف‌شده، بازپرداخت جزئی در برابر بازپرداخت کامل)، حذف گزینشی سبد خرید با `_id` زیرسند و بازمحاسبه کوپن،
 * و اسکریپت غیرمخرب ممیزی + ساخت مشروط ایندکس یکتا (`Fail-Closed`).
 *
 * (پوشش تست‌های اجباری ۲۶ تا ۳۲)
 */
import './setup';
import express from 'express';

jest.mock('../config/nikpal', () => {
  const cfg = {
    apiKey: 'test-nikpal-key-safe',
    baseUrl: 'http://localhost:3000',
    callbackUrl: 'http://localhost:5000/api/v1/payments/callback',
    frontendSuccessUrl: 'http://localhost:4200/payment/success',
    frontendFailureUrl: 'http://localhost:4200/payment/failure',
    allowedRedirectHosts: ['localhost', '127.0.0.1', 'api.nikpal.ir', 'nikpal.ir'],
    isPaymentEnabled: true,
    timeout: 5000,
    statusCheckRetries: 1,
  };
  return { nikpalConfig: cfg, default: cfg };
});
import request from 'supertest';
import mongoose from 'mongoose';
import Payment from '../models/Payment';
import Coupon from '../models/Coupon';
import Cart from '../models/Cart';
import Enrollment from '../models/Enrollment';
import NotificationOutbox from '../models/NotificationOutbox';
import { PaymentStatus } from '../types';
import { errorHandler } from '../middlewares/errorHandler';
import { nikpalService } from '../services/nikpal.service';
import {
  createPayment,
  finalizeGatewayPayment,
  GatewayDiscrepancyError,
} from '../controllers/paymentController';
import { addToCart, removeFromCart } from '../controllers/cartController';
import { validateCoupon } from '../controllers/couponController';
import {
  reserveCouponAtomically,
  releaseCouponReservationAtomically,
} from '../services/coupon.service';
import { refundService } from '../services/refund.service';
import {
  auditPaymentGatewayIntegrity,
  executeGatedGatewayIndexMigration,
  REQUIRED_APPROVAL_TOKEN,
} from '../scripts/migratePaymentGatewayIndexes';
import {
  createStudent,
  createInstructor,
  createCourse,
  createCoupon,
  createAdmin,
} from './factories';

describe('Phases 6 & 7 — Atomic Coupon, Selective Cart & Non-Destructive Migration', () => {
  let currentUser: any = null;
  const origLateHours = process.env.COUPON_LATE_HONOR_MAX_HOURS;

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).user = currentUser;
    next();
  });
  app.post('/payments', createPayment);
  app.post('/cart/add', addToCart);
  app.delete('/cart/remove/:courseId', removeFromCart);
  app.post('/cart/coupon', validateCoupon);
  app.use(errorHandler);

  afterEach(() => {
    process.env.COUPON_LATE_HONOR_MAX_HOURS = origLateHours;
    jest.restoreAllMocks();
  });

  // ══════════════════ Test 26: Atomic Coupon Reservation Under Concurrency ══════════════════
  it('[Test 26] strictly enforces usageLimit and usageLimitPerUser across concurrent coupon reservations', async () => {
    const couponGlobal = await createCoupon({
      discountValue: 15,
      usageLimit: 2,
      usageLimitPerUser: 1,
    });
    const students = await Promise.all(Array.from({ length: 8 }, () => createStudent()));

    // ۸ دانشجوی هم‌زمان روی کوپن با ظرفیت کل ۲
    const globalAttempts = await Promise.allSettled(
      students.map((st) =>
        reserveCouponAtomically({
          couponId: couponGlobal._id,
          userId: st._id,
          paymentId: new mongoose.Types.ObjectId(),
        }),
      ),
    );

    const succeededGlobal = globalAttempts.filter((r) => r.status === 'fulfilled');
    const rejectedGlobal = globalAttempts.filter((r) => r.status === 'rejected');
    expect(succeededGlobal).toHaveLength(2);
    expect(rejectedGlobal).toHaveLength(6);

    const refreshedGlobal = await Coupon.findById(couponGlobal._id);
    expect((refreshedGlobal!.usedCount || 0) + (refreshedGlobal!.reservedCount || 0)).toBe(2);
    expect(refreshedGlobal!.reservations).toHaveLength(2);

    // ۵ تلاش هم‌زمان توسط «یک» کاربر روی کوپن با usageLimitPerUser = 1 و ظرفیت کل ۱۰
    const couponPerUser = await createCoupon({
      discountValue: 10,
      usageLimit: 10,
      usageLimitPerUser: 1,
    });
    const singleUser = students[0];
    const perUserAttempts = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        reserveCouponAtomically({
          couponId: couponPerUser._id,
          userId: singleUser._id,
          paymentId: new mongoose.Types.ObjectId(),
        }),
      ),
    );

    expect(perUserAttempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await Coupon.findById(couponPerUser._id))!.reservedCount).toBe(1);
  });

  // ══════════════════ Test 27: Late Callback After Release, Configurable 72h Policy & Deleted Coupon ══════════════════
  it('[Test 27] handles coupon release, late callback within vs beyond configurable policy window, and deleted coupon resilience', async () => {
    process.env.COUPON_LATE_HONOR_MAX_HOURS = '72';
    const instructor = await createInstructor();
    const studentA = await createStudent();
    const studentB = await createStudent();
    const studentTooLate = await createStudent();
    const studentDeletedCoupon = await createStudent();
    const course = await createCourse(instructor._id, { price: 50_000 });

    const limitedCoupon = await createCoupon({
      discountValue: 20,
      usageLimit: 1,
      usageLimitPerUser: 1,
    });

    // ۱. دانشجو A رزرو می‌کند، سپس به دلیل انقضا رزرو آزاد می‌شود و دانشجو B آخرین ظرفیت را مصرف می‌کند
    const paymentA = await Payment.create({
      user: studentA._id,
      orderNumber: 'ORD-LATE-COUPON-A',
      items: [{ course: course._id, price: 50_000, adjustedPrice: 40_000, instructorShare: 28_000, platformShare: 12_000 }],
      totalAmount: 50_000,
      discountAmount: 10_000,
      finalAmount: 40_000,
      coupon: limitedCoupon._id,
      paymentMethod: 'nikpal',
      status: PaymentStatus.EXPIRED,
      gatewayAuthority: 'NP_LATE_COUPON_A',
      createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000), // ۲ ساعت پیش (داخل پنجره ۷۲ ساعت)
    });

    await reserveCouponAtomically({
      couponId: limitedCoupon._id,
      userId: studentA._id,
      paymentId: paymentA._id,
    });
    await releaseCouponReservationAtomically({
      couponId: limitedCoupon._id,
      paymentId: paymentA._id,
    });

    // دانشجو B ظرفیت ۱/۱ کوپن را به طور کامل مصرف می‌کند
    await Coupon.findByIdAndUpdate(limitedCoupon._id, {
      $set: {
        usedCount: 1,
        usedBy: [{ user: studentB._id, usedAt: new Date(), payment: new mongoose.Types.ObjectId() }],
      },
    });

    // ۲. اکنون callback دیرهنگام معتبر PAID برای دانشجو A می‌رسد (داخل پنجره ۷۲ ساعت):
    // سفارش پولی دانشجو محترم شمرده می‌شود، usedCount از سقف ۱ فراتر نمی‌رود و رویداد در lateHonoredUsages ثبت می‌شود
    await finalizeGatewayPayment(paymentA._id, {
      success: true,
      paymentId: 'NP_LATE_COUPON_A',
      orderId: 'ORD-LATE-COUPON-A',
      status: 'PAID',
      amount: 400_000,
      referenceId: 'REF-LATE-A',
    });

    const finalizedA = await Payment.findById(paymentA._id);
    expect(finalizedA!.status).toBe(PaymentStatus.SUCCESS);
    expect(finalizedA!.couponWarning).toBe('COUPON_LATE_HONORED_OVER_CAPACITY');
    const updatedLimited = await Coupon.findById(limitedCoupon._id);
    expect(updatedLimited!.usedCount).toBe(1);
    expect(updatedLimited!.lateHonoredUsages).toHaveLength(1);

    // ۳. خارج از پنجره سیاست قابل‌تنظیم کسب‌وکار (مثلاً ۸۰ ساعت > ۷۲ ساعت) -> قرنطینه به FLAGGED
    const paymentTooLate = await Payment.create({
      user: studentTooLate._id,
      orderNumber: 'ORD-TOO-LATE-COUPON',
      items: [{ course: course._id, price: 50_000, adjustedPrice: 40_000, instructorShare: 28_000, platformShare: 12_000 }],
      totalAmount: 50_000,
      discountAmount: 10_000,
      finalAmount: 40_000,
      coupon: limitedCoupon._id,
      paymentMethod: 'nikpal',
      status: PaymentStatus.EXPIRED,
      gatewayAuthority: 'NP_TOO_LATE_COUPON',
      createdAt: new Date(Date.now() - 80 * 60 * 60 * 1000), // ۸۰ ساعت پیش
    });

    await expect(
      finalizeGatewayPayment(paymentTooLate._id, {
        success: true,
        paymentId: 'NP_TOO_LATE_COUPON',
        orderId: 'ORD-TOO-LATE-COUPON',
        status: 'PAID',
        amount: 400_000,
      }),
    ).rejects.toThrow(GatewayDiscrepancyError);
    expect((await Payment.findById(paymentTooLate._id))!.status).toBe(PaymentStatus.FLAGGED);
    expect((await Payment.findById(paymentTooLate._id))!.flaggedCode).toBe(
      'LATE_CALLBACK_COUPON_POLICY_EXCEEDED',
    );

    // ۴. حذف شدن کوپن توسط ادمین پیش از نهایی‌سازی پرداخت درگاه -> عدم شکست پرداخت پولی دانشجو!
    const ephemeralCoupon = await createCoupon({ discountValue: 10 });
    const pDeletedCoupon = await Payment.create({
      user: studentDeletedCoupon._id,
      orderNumber: 'ORD-DEL-COUPON',
      items: [{ course: course._id, price: 50_000, adjustedPrice: 45_000, instructorShare: 31_500, platformShare: 13_500 }],
      totalAmount: 50_000,
      discountAmount: 5_000,
      finalAmount: 45_000,
      coupon: ephemeralCoupon._id,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_DEL_COUPON',
    });
    await Coupon.findByIdAndDelete(ephemeralCoupon._id);

    await finalizeGatewayPayment(pDeletedCoupon._id, {
      success: true,
      paymentId: 'NP_DEL_COUPON',
      orderId: 'ORD-DEL-COUPON',
      status: 'PAID',
      amount: 450_000,
    });
    const doneDeleted = await Payment.findById(pDeletedCoupon._id);
    expect(doneDeleted!.status).toBe(PaymentStatus.SUCCESS);
    expect(doneDeleted!.couponWarning).toBe('COUPON_DELETED_BEFORE_FINALIZE');
    expect(
      await NotificationOutbox.countDocuments({
        dedupeKey: `coupon_deleted_on_finalize:${pDeletedCoupon._id.toString()}`,
      }),
    ).toBe(1);
  });

  // ══════════════════ Test 28: Partial Refund Never Releases Whole-Order Coupon ══════════════════
  it('[Test 28] does NOT restore order coupon on partial refund and restores it only once on full refund', async () => {
    const admin = await createAdmin();
    const instructor = await createInstructor({
      wallet: { balance: 63_000, totalDeposited: 63_000, totalWithdrawn: 0, totalSpent: 0 },
    });
    const student = await createStudent({
      wallet: { balance: 0, totalDeposited: 90_000, totalWithdrawn: 0, totalSpent: 90_000 },
    });
    const c1 = await createCourse(instructor._id, { price: 40_000, totalStudents: 1, totalRevenue: 25_200 });
    const c2 = await createCourse(instructor._id, { price: 60_000, totalStudents: 1, totalRevenue: 37_800 });
    const coupon = await createCoupon({ discountValue: 10, usageLimit: 1, usedCount: 1 });

    const payment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-COUPON-PARTIAL-REF',
      items: [
        { course: c1._id, price: 40_000, adjustedPrice: 36_000, instructorShare: 25_200, platformShare: 10_800 },
        { course: c2._id, price: 60_000, adjustedPrice: 54_000, instructorShare: 37_800, platformShare: 16_200 },
      ],
      totalAmount: 100_000,
      discountAmount: 10_000,
      finalAmount: 90_000,
      coupon: coupon._id,
      paymentMethod: 'wallet',
      status: PaymentStatus.SUCCESS,
      paidAt: new Date(),
      verifiedAt: new Date(),
    });

    await Coupon.findByIdAndUpdate(coupon._id, {
      $set: {
        usedCount: 1,
        usedBy: [{ user: student._id, usedAt: new Date(), payment: payment._id }],
      },
    });
    await Enrollment.create([
      { student: student._id, course: c1._id, payment: payment._id, pricePaid: 36_000 },
      { student: student._id, course: c2._id, payment: payment._id, pricePaid: 54_000 },
    ]);

    // ۱. بازپرداخت جزئی فقط برای c1 -> کوپن آزاد نمی‌شود!
    const part1 = await refundService.processRefund(
      payment._id.toString(),
      admin._id.toString(),
      'بازپرداخت جزئی دوره اول',
      { courseIds: [c1._id.toString()] },
    );
    expect(part1.isPartialRefund).toBe(true);
    expect(part1.couponRestored).toBe(false);
    expect((await Coupon.findById(coupon._id))!.usedCount).toBe(1);

    // ۲. بازپرداخت دوره باقیمانده c2 (تکمیل بازپرداخت کل سفارش) -> اکنون کوپن آزاد می‌شود!
    const part2 = await refundService.processRefund(
      payment._id.toString(),
      admin._id.toString(),
      'بازپرداخت دوره دوم و تکمیل برگشت سفارش',
      { courseIds: [c2._id.toString()] },
    );
    expect(part2.isPartialRefund).toBe(false);
    expect(part2.couponRestored).toBe(true);
    expect((await Coupon.findById(coupon._id))!.usedCount).toBe(0);
    expect((await Payment.findById(payment._id))!.status).toBe(PaymentStatus.REFUNDED);
  });

  // ══════════════════ Test 29: Selective Cart Cleanup by Subdocument `_id` ══════════════════
  it('[Test 29] preserves cart on direct purchase, removes only purchased cartItemIds, and protects remove+re-add items', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course1 = await createCourse(instructor._id, { price: 30_000 });
    const course2 = await createCourse(instructor._id, { price: 40_000 });
    const courseDirect = await createCourse(instructor._id, { price: 25_000 });
    currentUser = { _id: student._id, email: student.email, role: 'student' };

    // افزودن course1 و course2 به سبد خرید
    await request(app).post('/cart/add').send({ courseId: course1._id.toString() });
    await request(app).post('/cart/add').send({ courseId: course2._id.toString() });
    let cart = await Cart.findOne({ user: student._id });
    expect(cart!.items).toHaveLength(2);
    const originalCourse1SubdocId = cart!.items[0]._id!;

    // ۱. خرید مستقیم `courseDirect` بدون `fromCart` -> سبد خرید دست‌نخورده می‌ماند!
    jest.spyOn(nikpalService, 'createPayment').mockResolvedValueOnce({
      paymentId: 'NP_DIRECT_BUY',
      orderId: 'ORD-DIRECT',
      paymentUrl: 'http://localhost:3000/pay/NP_DIRECT_BUY',
      amountRial: 250_000,
    });
    const directRes = await request(app)
      .post('/payments')
      .send({ courseId: courseDirect._id.toString(), paymentMethod: 'nikpal' });
    expect(directRes.status).toBe(201);

    const directPayment = await Payment.findById(directRes.body.data.paymentId);
    await finalizeGatewayPayment(directPayment!._id, {
      success: true,
      paymentId: 'NP_DIRECT_BUY',
      orderId: directPayment!.orderNumber,
      status: 'PAID',
      amount: 250_000,
    });
    cart = await Cart.findOne({ user: student._id });
    expect(cart!.items).toHaveLength(2); // هیچ آیتمی از سبد پاک نشد!

    // ۲. تسویه فقط قلم اول سبد (`cartItemIds: [originalCourse1SubdocId]`)
    jest.spyOn(nikpalService, 'createPayment').mockResolvedValueOnce({
      paymentId: 'NP_CART_SUB_1',
      orderId: 'ORD-CART-SUB-1',
      paymentUrl: 'http://localhost:3000/pay/NP_CART_SUB_1',
      amountRial: 300_000,
    });
    const cartCheckoutRes = await request(app).post('/payments').send({
      cartItemIds: [originalCourse1SubdocId.toString()],
      fromCart: true,
      paymentMethod: 'nikpal',
    });
    expect(cartCheckoutRes.status).toBe(201);

    // شبیه‌سازی سناریوی Remove + Re-Add در حین حضور کاربر در صفحه بانک:
    // کاربر course1 را از سبد حذف و مجدداً اضافه می‌کند (زیرسند جدید با `_id` جدید!)
    await request(app).delete(`/cart/remove/${course1._id.toString()}`);
    await request(app).post('/cart/add').send({ courseId: course1._id.toString() });
    const cartAfterReAdd = await Cart.findOne({ user: student._id });
    const reAddedSubdoc = cartAfterReAdd!.items.find(
      (it) => it.course.toString() === course1._id.toString(),
    );
    expect(String(reAddedSubdoc!._id)).not.toBe(String(originalCourse1SubdocId));

    // نهایی شدن پرداخت درگاه فقط دنبال `originalCourse1SubdocId` می‌گردد و نه course2 و نه زیرسند جدید را کورکورانه پاک نمی‌کند!
    const cartPayment = await Payment.findById(cartCheckoutRes.body.data.paymentId);
    await finalizeGatewayPayment(cartPayment!._id, {
      success: true,
      paymentId: 'NP_CART_SUB_1',
      orderId: cartPayment!.orderNumber,
      status: 'PAID',
      amount: 300_000,
    });

    const finalCart = await Cart.findOne({ user: student._id });
    expect(
      finalCart!.items.some((it) => it.course.toString() === course2._id.toString()),
    ).toBe(true);
    expect(
      finalCart!.items.some((it) => String(it._id) === String(reAddedSubdoc!._id)),
    ).toBe(true);
  });

  // ══════════════════ Test 30: Cart Coupon & 80%-Cap Recalculation on Item Removal ══════════════════
  it('[Test 30] recalculates cart discountAmount & finalPrice within bounds on item removal and drops coupon if below minPurchase', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course1 = await createCourse(instructor._id, { price: 60_000 });
    const course2 = await createCourse(instructor._id, { price: 50_000 });
    const coupon = await createCoupon({
      discountType: 'fixed',
      discountValue: 30_000,
      minPurchase: 80_000,
    });
    currentUser = { _id: student._id, email: student.email, role: 'student' };

    await request(app).post('/cart/add').send({ courseId: course1._id.toString() });
    await request(app).post('/cart/add').send({ courseId: course2._id.toString() });

    // مجموع ۱۱۰,۰۰۰ تومان >= minPurchase (۸۰,۰۰۰) -> تخفیف ۳۰,۰۰۰ اعمال می‌شود -> finalPrice = ۸۰,۰۰۰
    const applyRes = await request(app).post('/cart/coupon').send({ code: coupon.code });
    expect(applyRes.status).toBe(200);
    let cart = await Cart.findOne({ user: student._id });
    expect(cart!.totalPrice).toBe(110_000);
    expect(cart!.discountAmount).toBe(30_000);
    expect(cart!.finalPrice).toBe(80_000);

    // حذف course1 (۶۰,۰۰۰ تومان) -> مجموع می‌شود ۵۰,۰۰۰ تومان (< minPurchase=80k)!
    // باگ قدیمی discountAmount=30,000 را نگه می‌داشت؛ اکنون کوپن خودکار حذف و finalPrice=50,000 می‌شود!
    const remRes = await request(app).delete(`/cart/remove/${course1._id.toString()}`);
    expect(remRes.status).toBe(200);

    cart = await Cart.findOne({ user: student._id });
    expect(cart!.totalPrice).toBe(50_000);
    expect(cart!.coupon).toBeUndefined();
    expect(cart!.discountAmount).toBe(0);
    expect(cart!.finalPrice).toBe(50_000);
    expect(cart!.finalPrice).toBeGreaterThanOrEqual(0);
    expect(cart!.finalPrice).toBeLessThanOrEqual(cart!.totalPrice);
  });

  // ══════════════════ Test 31: Phase 7 Read-Only Audit & Fail-Closed on Duplicates ══════════════════
  it('[Test 31] performs non-destructive read-only audit and fails closed without creating unique index or deleting duplicates when conflicts exist', async () => {
    const student = await createStudent();

    // ایجاد دو سند تکراری روی همان gatewayAuthority (مشابه داده‌های تاریخی تکراری)
    await Payment.collection.insertMany([
      {
        user: student._id,
        orderNumber: 'ORD-HIST-DUP-1',
        items: [],
        totalAmount: 20_000,
        discountAmount: 0,
        finalAmount: 20_000,
        paymentMethod: 'nikpal',
        status: PaymentStatus.SUCCESS,
        gatewayAuthority: 'NP_DUPLICATE_HISTORICAL',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        user: student._id,
        orderNumber: 'ORD-HIST-DUP-2',
        items: [],
        totalAmount: 20_000,
        discountAmount: 0,
        finalAmount: 20_000,
        paymentMethod: 'nikpal',
        status: PaymentStatus.FAILED,
        gatewayAuthority: 'NP_DUPLICATE_HISTORICAL',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const auditReport = await auditPaymentGatewayIntegrity();
    expect(auditReport.readOnlyAudit).toBe(true);
    expect(auditReport.hasBlockingConflicts).toBe(true);
    expect(auditReport.canCreateUniqueGatewayAuthorityIndex).toBe(false);
    expect(auditReport.conflicts.duplicateGatewayAuthorities).toHaveLength(1);
    expect(auditReport.conflicts.duplicateGatewayAuthorities[0].severity).toBe(
      'critical_financial',
    );

    // تلاش برای ساخت ایندکس حتی با توکن تأیید انسانی باید Fail-Closed متوقف شود!
    const gatedAttempt = await executeGatedGatewayIndexMigration({
      mode: 'apply-indexes',
      humanApproved: true,
      approvalToken: REQUIRED_APPROVAL_TOKEN,
    });
    expect(gatedAttempt.status).toBe('aborted_conflicts_detected');
    expect(gatedAttempt.createdIndexes).toHaveLength(0);

    // اطمینان از عدم حذف خودکار رکوردها (هر ۲ سند دست‌نخورده سر جای خود هستند)
    expect(
      await Payment.countDocuments({ gatewayAuthority: 'NP_DUPLICATE_HISTORICAL' }),
    ).toBe(2);
  });

  // ══════════════════ Test 32: Phase 7 Human Gate + Clean Re-Audit Partial Unique Index ══════════════════
  it('[Test 32] blocks index build without human approval and builds partial unique gatewayAuthority index after clean re-audit', async () => {
    const student = await createStudent();

    // درج چندین پرداخت کیف پولی/رایگان بدون gatewayAuthority + دو پرداخت درگاهی یکتا
    await Payment.create([
      {
        user: student._id,
        orderNumber: 'ORD-CLEAN-WALLET-1',
        items: [],
        totalAmount: 10_000,
        discountAmount: 0,
        finalAmount: 10_000,
        paymentMethod: 'wallet',
        status: PaymentStatus.SUCCESS,
      },
      {
        user: student._id,
        orderNumber: 'ORD-CLEAN-FREE-2',
        items: [],
        totalAmount: 0,
        discountAmount: 0,
        finalAmount: 0,
        paymentMethod: 'free',
        status: PaymentStatus.SUCCESS,
      },
      {
        user: student._id,
        orderNumber: 'ORD-CLEAN-GW-1',
        items: [],
        totalAmount: 30_000,
        discountAmount: 0,
        finalAmount: 30_000,
        paymentMethod: 'nikpal',
        status: PaymentStatus.SUCCESS,
        gatewayAuthority: 'NP_UNIQUE_CLEAN_1',
      },
    ]);

    // ۱. بدون تأیید انسانی -> توقف ایمن
    const noApproval = await executeGatedGatewayIndexMigration({
      mode: 'apply-indexes',
      humanApproved: false,
    });
    expect(noApproval.status).toBe('aborted_missing_human_approval');

    // ۲. با تأیید صریح انسانی و دیتابیس تمیز -> اجرای Re-Audit و ساخت موفق ایندکس یکتای جزئی
    const applied = await executeGatedGatewayIndexMigration({
      mode: 'apply-indexes',
      humanApproved: true,
      approvalToken: REQUIRED_APPROVAL_TOKEN,
    });
    expect(applied.status).toBe('indexes_created');
    expect(applied.createdIndexes).toContain('payments:uniq_payment_gatewayAuthority_partial');

    // ۳. پرداخت‌های غیردرگاهی (فاقد gatewayAuthority) همچنان بدون محدودیت درج می‌شوند
    await expect(
      Payment.create({
        user: student._id,
        orderNumber: 'ORD-CLEAN-WALLET-3',
        items: [],
        totalAmount: 15_000,
        discountAmount: 0,
        finalAmount: 15_000,
        paymentMethod: 'wallet',
        status: PaymentStatus.SUCCESS,
      }),
    ).resolves.toBeDefined();

    // ۴. اما درج `gatewayAuthority` تکراری اکنون توسط MongoDB با خطای E11000 مسدود می‌شود!
    await expect(
      Payment.create({
        user: student._id,
        orderNumber: 'ORD-DUP-BLOCKED-BY-INDEX',
        items: [],
        totalAmount: 30_000,
        discountAmount: 0,
        finalAmount: 30_000,
        paymentMethod: 'nikpal',
        status: PaymentStatus.PENDING,
        gatewayAuthority: 'NP_UNIQUE_CLEAN_1',
      }),
    ).rejects.toMatchObject({ code: 11000 });

    // پاک‌سازی ایندکس تستی در انتهای تست تا سایر تست‌ها تحت تأثیر قرار نگیرند
    await Payment.collection.dropIndex('uniq_payment_gatewayAuthority_partial');
  });
});
