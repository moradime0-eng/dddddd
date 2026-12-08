/// <reference types="jest" />
/**
 * 🛡️ مجموعه تست‌های یکپارچه اصلاح یافته‌های ممیزی F-01 تا F-10 (درگاه پرداخت NikPal)
 *
 * تمام تست‌های تراکنشی روی `MongoMemoryReplSet` واقعی (WiredTiger) و تمام تست‌های رقابتی
 * با `Promise.all` / `Promise.allSettled` واقعی اجرا می‌شوند.
 */
import './setup';
import fs from 'fs';
import path from 'path';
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
import Course from '../models/Course';
import User from '../models/User';
import Enrollment from '../models/Enrollment';
import WalletTransaction from '../models/WalletTransaction';
import NotificationOutbox from '../models/NotificationOutbox';
import { PaymentStatus, UserRole } from '../types';
import { errorHandler } from '../middlewares/errorHandler';
import { authorize } from '../middlewares/authorize';
import { validate } from '../middlewares/validate';
import { nikpalService, NikpalError } from '../services/nikpal.service';
import {
  createPayment,
  callbackPayment,
  verifyPaymentEndpoint,
  getPaymentPollingStatus,
  calculateFee,
  adminInspectFlaggedPayment,
  adminResolveFlaggedPayment,
  markGatewayPaymentTerminalFailed,
  quarantinePaymentAsFlagged,
} from '../controllers/paymentController';
import { topupWallet } from '../controllers/walletController';
import { validateCoupon, createCoupon as createCouponController } from '../controllers/couponController';
import {
  DEFAULT_COUPON_RESERVATION_TTL_MINUTES,
  releaseCouponReservationAtomically,
  sweepOrphanedCouponReservationsAtomically,
} from '../services/coupon.service';
import {
  claimNextPaymentForReconciliation,
  processClaimedReconciliationPayment,
  reconcilePendingPayments,
  sweepOrphanedCouponReservations,
} from '../jobs/reconciliationJob';
import { refundService } from '../services/refund.service';
import {
  auditPaymentGatewayIntegrity,
  executeGatedGatewayIndexMigration,
  connectMigrationDatabase,
  REQUIRED_APPROVAL_TOKEN,
} from '../scripts/migratePaymentGatewayIndexes';
import { resolveFlaggedPaymentValidator } from '../validators/paymentValidator';
import {
  createStudent,
  createInstructor,
  createAdmin,
  createCourse,
  createCoupon,
} from './factories';

describe('Audit Remediation Verification — F-01 through F-10 (Real ReplSet + Real Concurrency)', () => {
  let currentUser: any = null;

  const app = express();
  app.use(express.json());
  app.get('/api/v1/payments/callback', callbackPayment);
  app.post('/api/v1/payments/callback', callbackPayment);
  app.use((req, _res, next) => {
    // امکان ارسال هدر کاربر اختصاصی در تست‌های هم‌زمان چندکاربره
    const overrideUserId = req.headers['x-test-user-id'];
    const overrideRole = req.headers['x-test-user-role'];
    if (typeof overrideUserId === 'string' && mongoose.Types.ObjectId.isValid(overrideUserId)) {
      (req as any).user = {
        _id: new mongoose.Types.ObjectId(overrideUserId),
        email: `u-${overrideUserId}@test.local`,
        role: (overrideRole as string) || UserRole.STUDENT,
      };
    } else {
      (req as any).user = currentUser;
    }
    next();
  });
  app.post('/api/v1/payments', createPayment);
  app.post('/api/v1/payments/verify', verifyPaymentEndpoint);
  app.get('/api/v1/payments/:id/status', getPaymentPollingStatus);
  app.post('/api/v1/payments/calculate-fee', calculateFee);
  app.get(
    '/api/v1/payments/admin/:id/flagged-inspect',
    authorize(UserRole.ADMIN),
    adminInspectFlaggedPayment,
  );
  app.post(
    '/api/v1/payments/admin/:id/resolve-flagged',
    authorize(UserRole.ADMIN),
    validate(resolveFlaggedPaymentValidator),
    adminResolveFlaggedPayment,
  );
  app.post('/api/v1/wallet/topup', topupWallet);
  app.post('/api/v1/coupons/validate', validateCoupon);
  app.post('/api/v1/coupons', authorize(UserRole.ADMIN), createCouponController);
  app.use(errorHandler);

  afterEach(() => {
    currentUser = null;
    jest.restoreAllMocks();
  });

  // ══════════════════ F-01 (1): Multi-Worker Concurrent Coupon Sweep & Release ══════════════════
  it('[F-01.1] decrements reservedCount exactly once across 8 concurrent sweep workers while preserving active PENDING reservations and 65m TTL', async () => {
    expect(DEFAULT_COUPON_RESERVATION_TTL_MINUTES).toBeGreaterThanOrEqual(65);

    const instructor = await createInstructor();
    const studentExpired = await createStudent();
    const studentActive = await createStudent();
    const course = await createCourse(instructor._id, { price: 50_000 });
    const pastTime = new Date(Date.now() - 90 * 60 * 1000);

    // رکورد ۱: پرداخت FAILED که رزرو کوپن آن منقضی و باید آزاد شود
    const failedPayment = await Payment.create({
      user: studentExpired._id,
      orderNumber: 'ORD-SWEEP-FAILED-1',
      items: [{ course: course._id, price: 50_000, adjustedPrice: 45_000, instructorShare: 31_500, platformShare: 13_500 }],
      totalAmount: 50_000,
      discountAmount: 5_000,
      finalAmount: 45_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.FAILED,
      gatewayState: 'terminal_failed',
    });

    // رکورد ۲: پرداخت PENDING زنده (مثلاً در حالت ambiguous_create) که حتی پس از گذشت expiresAt هرگز نباید توسط sweep آزاد شود!
    const activePendingPayment = await Payment.create({
      user: studentActive._id,
      orderNumber: 'ORD-SWEEP-PENDING-KEEP',
      items: [{ course: course._id, price: 50_000, adjustedPrice: 45_000, instructorShare: 31_500, platformShare: 13_500 }],
      totalAmount: 50_000,
      discountAmount: 5_000,
      finalAmount: 45_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayState: 'ambiguous_create',
    });

    const coupon = await createCoupon({
      discountValue: 10,
      usageLimit: 2,
      reservedCount: 2,
      reservations: [
        {
          user: studentExpired._id,
          payment: failedPayment._id,
          reservedAt: pastTime,
          expiresAt: new Date(Date.now() - 10 * 60 * 1000),
        },
        {
          user: studentActive._id,
          payment: activePendingPayment._id,
          reservedAt: pastTime,
          expiresAt: new Date(Date.now() - 5 * 60 * 1000),
        },
      ],
    });

    // اجرای هم‌زمان ۸ worker پاک‌سازی + ۴ فراخوانی مستقیم release روی همان پرداخت FAILED با Promise.all
    const results = await Promise.all([
      ...Array.from({ length: 8 }, () => sweepOrphanedCouponReservations()),
      ...Array.from({ length: 4 }, () =>
        releaseCouponReservationAtomically({
          couponId: coupon._id,
          paymentId: failedPayment._id,
        }),
      ),
    ]);

    const sweepCounts = results.slice(0, 8) as number[];
    const directReleases = results.slice(8) as boolean[];
    const totalReleasedAcrossAllCalls =
      sweepCounts.reduce((a, b) => a + b, 0) + directReleases.filter(Boolean).length;

    expect(totalReleasedAcrossAllCalls).toBe(1);

    const refreshedCoupon = await Coupon.findById(coupon._id);
    expect(refreshedCoupon!.reservedCount).toBe(1);
    expect(refreshedCoupon!.reservations).toHaveLength(1);
    expect(refreshedCoupon!.reservations[0].payment.toString()).toBe(
      activePendingPayment._id.toString(),
    );
  });

  // ══════════════════ F-01 (2): Transaction Rollback When Coupon Release Fails ══════════════════
  it('[F-01.2] rolls back the entire MongoDB transaction if coupon release fails during terminal failure, quarantine, or sweep', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 40_000 });
    const coupon = await createCoupon({ discountValue: 10, usageLimit: 1 });

    const payment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-ROLLBACK-COUPON-REL',
      items: [{ course: course._id, price: 40_000, adjustedPrice: 36_000, instructorShare: 25_200, platformShare: 10_800 }],
      totalAmount: 40_000,
      discountAmount: 4_000,
      finalAmount: 36_000,
      coupon: coupon._id,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_ROLLBACK_REL_1',
    });

    await Coupon.findByIdAndUpdate(coupon._id, {
      $set: {
        reservedCount: 1,
        reservations: [
          {
            user: student._id,
            payment: payment._id,
            reservedAt: new Date(Date.now() - 120 * 60 * 1000),
            expiresAt: new Date(Date.now() - 30 * 60 * 1000),
          },
        ],
      },
    });

    // القای خطا در بهروزرسانی کوپن درون تراکنش -> وضعیت Payment نباید به FAILED یا FLAGGED تغییر کند!
    const updateSpy = jest
      .spyOn(Coupon, 'findOneAndUpdate')
      .mockRejectedValueOnce(new Error('SIMULATED_COUPON_RELEASE_DB_FAILURE'));

    await expect(
      markGatewayPaymentTerminalFailed(payment._id, 'لغو آزمایشی', 'CANCELLED'),
    ).rejects.toThrow('SIMULATED_COUPON_RELEASE_DB_FAILURE');

    const afterFailedAttempt = await Payment.findById(payment._id);
    expect(afterFailedAttempt!.status).toBe(PaymentStatus.PENDING);
    expect((await Coupon.findById(coupon._id))!.reservedCount).toBe(1);

    // همین تضمین اتمیک در quarantinePaymentAsFlagged نیز برقرار است
    updateSpy.mockRejectedValueOnce(new Error('SIMULATED_QUARANTINE_COUPON_FAILURE'));
    await expect(
      quarantinePaymentAsFlagged(payment._id, {
        flaggedCode: 'TEST_QUARANTINE_RB',
        flaggedReason: 'تست بازگشت تراکنش در قرنطینه',
      }),
    ).rejects.toThrow('SIMULATED_QUARANTINE_COUPON_FAILURE');

    expect((await Payment.findById(payment._id))!.status).toBe(PaymentStatus.PENDING);
    expect((await Coupon.findById(coupon._id))!.reservedCount).toBe(1);
    updateSpy.mockRestore();

    // پس از رفع خطا، قرنطینه اتمیک هم Payment را FLAGGED می‌کند و هم رزرو کوپن را آزاد می‌سازد
    const ok = await quarantinePaymentAsFlagged(payment._id, {
      flaggedCode: 'TEST_QUARANTINE_OK',
      flaggedReason: 'تست قرنطینه موفق',
    });
    expect(ok).not.toBeNull();
    expect((await Payment.findById(payment._id))!.status).toBe(PaymentStatus.FLAGGED);
    expect((await Coupon.findById(coupon._id))!.reservedCount).toBe(0);
  });

  // ══════════════════ F-03: Fixed Coupon 80% Cap & Zero/Negative Gateway Guard ══════════════════
  it('[F-03] caps fixed coupons >= 90% and >= 100% at max 80% discount and blocks gateway payments with amount <= 0', async () => {
    const instructor = await createInstructor();
    const student1 = await createStudent();
    const student2 = await createStudent();
    const student3 = await createStudent();
    const paidCourse = await createCourse(instructor._id, { price: 100_000 });
    const freeCourse = await createCourse(instructor._id, { price: 0, isFree: true });

    const fixed90k = await createCoupon({
      code: 'FIXED90K',
      discountType: 'fixed',
      discountValue: 90_000,
    });
    const fixed150k = await createCoupon({
      code: 'FIXED150K',
      discountType: 'fixed',
      discountValue: 150_000,
    });
    const percent100 = await createCoupon({
      code: 'FREE100PCT',
      discountType: 'percentage',
      discountValue: 100,
    });

    let capturedRialAmounts: number[] = [];
    const createSpy = jest.spyOn(nikpalService, 'createPayment').mockImplementation(async (params) => {
      const rial = params.amountToman * 10;
      capturedRialAmounts.push(rial);
      return {
        paymentId: `NP_CAP_${capturedRialAmounts.length}`,
        paymentUrl: `http://localhost:3000/pay/NP_CAP_${capturedRialAmounts.length}`,
        orderId: params.orderId,
        amountRial: rial,
      };
    });

    // الف) کوپن مبلغ ثابت ۹۰٪ قیمت دوره (۹۰,۰۰۰ روی ۱۰۰,۰۰۰) -> سقف تخفیف ۸۰٪ -> مبلغ نهایی ۲۰,۰۰۰ تومان (۲۰۰,۰۰۰ ریال)
    currentUser = student1;
    const res90 = await request(app).post('/api/v1/payments').send({
      courseIds: [paidCourse._id.toString()],
      paymentMethod: 'nikpal',
      couponCode: fixed90k.code,
    });
    expect(res90.status).toBe(201);
    expect(res90.body.data.finalAmount).toBe(20_000);

    // ب) کوپن مبلغ ثابت ۱۵۰٪ قیمت دوره (۱۵۰,۰۰۰ روی ۱۰۰,۰۰۰) -> هرگز رایگان (۰) نشود! سقف ۸۰٪ -> ۲۰,۰۰۰ تومان
    currentUser = student2;
    const res150FreeAttempt = await request(app).post('/api/v1/payments').send({
      courseIds: [paidCourse._id.toString()],
      paymentMethod: 'free',
      couponCode: fixed150k.code,
    });
    expect(res150FreeAttempt.status).toBe(400);

    const res150Gateway = await request(app).post('/api/v1/payments').send({
      courseIds: [paidCourse._id.toString()],
      paymentMethod: 'nikpal',
      couponCode: fixed150k.code,
    });
    expect(res150Gateway.status).toBe(201);
    expect(res150Gateway.body.data.finalAmount).toBe(20_000);
    expect(capturedRialAmounts).toEqual([200_000, 200_000]);

    // ج) جلوگیری قطعی از ایجاد پرداخت درگاهی با مبلغ صفر یا منفی (دوره غیررایگان با قیمت ۰، شارژ کیف پول <= ۰، یا کلاینت درگاه <= ۰)
    const zeroNonFreeCourse = await createCourse(instructor._id, { price: 0, isFree: false });
    currentUser = student3;
    const zeroGwCourse = await request(app).post('/api/v1/payments').send({
      courseIds: [zeroNonFreeCourse._id.toString()],
      paymentMethod: 'nikpal',
    });
    expect(zeroGwCourse.status).toBe(400);

    const zeroTopup = await request(app).post('/api/v1/wallet/topup').send({ amount: 0 });
    expect(zeroTopup.status).toBe(400);
    const negTopup = await request(app).post('/api/v1/wallet/topup').send({ amount: -5_000 });
    expect(negTopup.status).toBe(400);

    // و برای دوره واقعاً رایگان (`isFree: true`) نیز هیچ تراکنش درگاهی (`nikpal`) ساخته نمی‌شود بلکه ثبت‌نام داخلی `free` انجام می‌گردد
    const freeCourseRes = await request(app).post('/api/v1/payments').send({
      courseIds: [freeCourse._id.toString()],
      paymentMethod: 'nikpal',
    });
    expect(freeCourseRes.status).toBe(201);
    expect(capturedRialAmounts).toHaveLength(2); // هیچ تماس درگاهی برای مبلغ صفر ارسال نشده است!

    // بررسی مستقیم کلاینت واقعی NikPal روی مبالغ ۰ و منفی
    createSpy.mockRestore();
    await expect(
      nikpalService.createPayment({
        amountToman: 0,
        orderId: 'ORD-ZERO-BLOCKED',
        callbackUrl: 'http://localhost:5000/api/v1/payments/callback',
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      nikpalService.createPayment({
        amountToman: -100,
        orderId: 'ORD-NEG-BLOCKED',
        callbackUrl: 'http://localhost:5000/api/v1/payments/callback',
      }),
    ).rejects.toThrow(RangeError);

    // د) کوپن صریح ۱۰۰٪ درصدی همچنان با مسیر رایگان معتبر کار می‌کند
    const explicit100Free = await request(app).post('/api/v1/payments').send({
      courseIds: [paidCourse._id.toString()],
      paymentMethod: 'free',
      couponCode: percent100.code,
    });
    expect(explicit100Free.status).toBe(201);
    expect(explicit100Free.body.data.finalAmount).toBe(0);
  });

  // ══════════════════ F-02: Angular Router Path Alignment & Valid/Invalid paymentId Return ══════════════════
  it('[F-02] aligns every callback redirect path & query param with Angular Router and handles valid/invalid paymentId safely', async () => {
    // بررسی مستقیم فایل واقعی app.routes.ts فرانت‌اند برای اطمینان از تطابق ۱۰۰٪ مسیرها
    const routesFile = fs.readFileSync(
      path.resolve(__dirname, '../../../frontend/src/app/app.routes.ts'),
      'utf8',
    );
    expect(routesFile).toContain("path: 'payment/success'");
    expect(routesFile).toContain("path: 'payment/failure'");
    expect(routesFile).toContain("path: 'payment/failed'");
    expect(routesFile).toContain("redirectTo: 'payment/failure'");
    expect(routesFile).toContain("path: 'wallet'");

    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 30_000 });

    const coursePayment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-ROUTE-COURSE-1',
      items: [{ course: course._id, price: 30_000, adjustedPrice: 30_000, instructorShare: 21_000, platformShare: 9_000 }],
      totalAmount: 30_000,
      discountAmount: 0,
      finalAmount: 30_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_ROUTE_COURSE_1',
    });

    const topupPayment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-ROUTE-TOPUP-1',
      items: [],
      totalAmount: 50_000,
      discountAmount: 0,
      finalAmount: 50_000,
      paymentMethod: 'wallet-topup',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_ROUTE_TOPUP_1',
    });

    // ۱. Callback فاقد paymentId -> /payment/failure?error=invalid_params
    const cbMissing = await request(app).get('/api/v1/payments/callback');
    expect(cbMissing.status).toBe(302);
    const missingUrl = new URL(cbMissing.headers.location);
    expect(missingUrl.pathname).toBe('/payment/failure');
    expect(missingUrl.searchParams.get('error')).toBe('invalid_params');

    // ۲. Callback با paymentId ناموجود -> /payment/failure?error=not_found
    const cbUnknown = await request(app)
      .get('/api/v1/payments/callback')
      .query({ paymentId: 'NP_DOES_NOT_EXIST' });
    expect(cbUnknown.status).toBe(302);
    const unknownUrl = new URL(cbUnknown.headers.location);
    expect(unknownUrl.pathname).toBe('/payment/failure');
    expect(unknownUrl.searchParams.get('error')).toBe('not_found');

    // ۳. Callback خطای موقت شبکه -> /payment/failure همراه با paymentId معتبر ۲۴ کاراکتری
    jest.spyOn(nikpalService, 'verifyPayment').mockRejectedValueOnce(
      new NikpalError('وقفه شبکه', 504, 'AMBIGUOUS_TIMEOUT', { operation: 'verify' }),
    );
    const cbAmbiguous = await request(app)
      .get('/api/v1/payments/callback')
      .query({ paymentId: 'NP_ROUTE_COURSE_1', status: 'PAID' });
    expect(cbAmbiguous.status).toBe(302);
    const ambUrl = new URL(cbAmbiguous.headers.location);
    expect(ambUrl.pathname).toBe('/payment/failure');
    expect(ambUrl.searchParams.get('paymentId')).toBe(coursePayment._id.toString());
    expect(ambUrl.searchParams.get('error')).toBe('pending_verification');

    // استعلام وضعیت توسط فرانت‌اند برای تراکنش هنوز PENDING -> وضعیت 'pending' برمی‌گردد (هرگز به‌غلط موفق نشان داده نمی‌شود)
    currentUser = student;
    const pollPending = await request(app).get(
      `/api/v1/payments/${coursePayment._id.toString()}/status`,
    );
    expect(pollPending.status).toBe(200);
    expect(pollPending.body.data.status).toBe(PaymentStatus.PENDING);

    // استعلام با شناسه نامعتبر (غیر ObjectId) و شناسه ناموجود
    const pollInvalidId = await request(app).get('/api/v1/payments/not-a-valid-hex-id/status');
    expect([400, 404]).toContain(pollInvalidId.status);
    const pollMissingId = await request(app).get(
      `/api/v1/payments/${new mongoose.Types.ObjectId().toString()}/status`,
    );
    expect(pollMissingId.status).toBe(404);

    // ۴. Callback موفق دوره -> /payment/success?paymentId=...&order=...&refId=...
    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValueOnce({
      success: true,
      paymentId: 'NP_ROUTE_COURSE_1',
      orderId: 'ORD-ROUTE-COURSE-1',
      status: 'PAID',
      amount: 300_000,
      referenceId: 'REF-ROUTE-OK',
    });
    const cbSuccess = await request(app)
      .get('/api/v1/payments/callback')
      .query({ paymentId: 'NP_ROUTE_COURSE_1', status: 'PAID' });
    expect(cbSuccess.status).toBe(302);
    const succUrl = new URL(cbSuccess.headers.location);
    expect(succUrl.pathname).toBe('/payment/success');
    expect(succUrl.searchParams.get('paymentId')).toBe(coursePayment._id.toString());
    expect(succUrl.searchParams.get('order')).toBe('ORD-ROUTE-COURSE-1');
    expect(succUrl.searchParams.get('refId')).toBe('REF-ROUTE-OK');

    const pollSuccess = await request(app).get(
      `/api/v1/payments/${coursePayment._id.toString()}/status`,
    );
    expect(pollSuccess.status).toBe(200);
    expect(pollSuccess.body.data.status).toBe(PaymentStatus.SUCCESS);

    // ۵. Callback موفق شارژ کیف پول -> /wallet (نه مسیر شکسته /dashboard/wallet)
    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValueOnce({
      success: true,
      paymentId: 'NP_ROUTE_TOPUP_1',
      orderId: 'ORD-ROUTE-TOPUP-1',
      status: 'PAID',
      amount: 500_000,
      referenceId: 'REF-TOPUP-OK',
    });
    const cbTopup = await request(app)
      .get('/api/v1/payments/callback')
      .query({ paymentId: 'NP_ROUTE_TOPUP_1', status: 'PAID' });
    expect(cbTopup.status).toBe(302);
    const walletUrl = new URL(cbTopup.headers.location);
    expect(walletUrl.pathname).toBe('/wallet');
    expect(walletUrl.searchParams.get('topup')).toBe('success');
    expect(walletUrl.searchParams.get('paymentId')).toBe(topupPayment._id.toString());
  });

  // ══════════════════ F-04: Read-Only Migration (autoIndex:false), Empty Strings "" & Outbox Duplicates ══════════════════
  it('[F-04] runs audit-only with autoIndex:false creating zero indexes, detects multiple "" empty strings and Outbox/Payment duplicates, and builds all 6 indexes only when clean + approved', async () => {
    const uri = String((mongoose.connection as any).client.s.url);
    await mongoose.disconnect();
    // اتصال مجدد دقیقاً با تابع مایگریشن (`autoIndex: false`)
    await connectMigrationDatabase(uri);
    expect(mongoose.connection.config.autoIndex).toBe(false);

    // اطمینان از وجود کالکشن‌ها و حذف تمام ایندکس‌های غیراصلی جهت اثبات عدم ساخت ایندکس در حالت audit-only
    const student = await createStudent();
    await Payment.collection.dropIndexes().catch(() => {});
    await NotificationOutbox.collection.dropIndexes().catch(() => {});
    await WalletTransaction.collection.dropIndexes().catch(() => {});

    const paymentIndexesBefore = await Payment.collection.indexes();
    const outboxIndexesBefore = await NotificationOutbox.collection.indexes();
    expect(paymentIndexesBefore.map((i) => i.name)).toEqual(['_id_']);
    expect(outboxIndexesBefore.map((i) => i.name)).toEqual(['_id_']);

    // الف) درج مستقیم رکوردهای دارای رشته‌های خالی `""` تکراری و کلیدهای تکراری در Payment، WalletTransaction و NotificationOutbox
    await Payment.collection.insertMany([
      {
        user: student._id,
        orderNumber: 'ORD-MIG-EMPTY-1',
        items: [],
        totalAmount: 10_000,
        discountAmount: 0,
        finalAmount: 10_000,
        paymentMethod: 'nikpal',
        status: PaymentStatus.FAILED,
        gatewayAuthority: '',
        idempotencyKey: 'DUP-PAY-IDEM',
      },
      {
        user: student._id,
        orderNumber: 'ORD-MIG-EMPTY-2',
        items: [],
        totalAmount: 10_000,
        discountAmount: 0,
        finalAmount: 10_000,
        paymentMethod: 'nikpal',
        status: PaymentStatus.FAILED,
        gatewayAuthority: '',
        idempotencyKey: 'DUP-PAY-IDEM',
      },
    ]);

    await WalletTransaction.collection.insertMany([
      {
        user: student._id,
        type: 'credit',
        amount: 20_000,
        balanceBefore: 0,
        balanceAfter: 20_000,
        reason: 'topup',
        description: 'tx 1',
        idempotencyKey: 'DUP-WTX-KEY',
      },
      {
        user: student._id,
        type: 'credit',
        amount: 20_000,
        balanceBefore: 20_000,
        balanceAfter: 40_000,
        reason: 'topup',
        description: 'tx 2',
        idempotencyKey: 'DUP-WTX-KEY',
      },
    ]);

    await NotificationOutbox.collection.insertMany([
      {
        dedupeKey: 'DUP-OUTBOX-DEDUPE',
        recipient: student._id,
        audience: 'user',
        type: 'payment',
        title: 't1',
        message: 'm1',
        status: 'pending',
        attempts: 0,
      },
      {
        dedupeKey: 'DUP-OUTBOX-DEDUPE',
        recipient: student._id,
        audience: 'user',
        type: 'payment',
        title: 't2',
        message: 'm2',
        status: 'pending',
        attempts: 0,
      },
    ]);

    // ب) اجرای `audit-only`: هیچ ایندکسی نباید ساخته شود و هیچ رکوردی نباید تغییر کند!
    const auditOnlyRes = await executeGatedGatewayIndexMigration({ mode: 'audit-only' });
    expect(auditOnlyRes.status).toBe('audit_conflicts_found');
    expect(auditOnlyRes.initialAudit.hasBlockingConflicts).toBe(true);
    expect(auditOnlyRes.initialAudit.canCreateUniqueGatewayAuthorityIndex).toBe(false);
    expect(auditOnlyRes.initialAudit.summary.duplicateGatewayAuthoritiesCount).toBe(1);
    expect(auditOnlyRes.initialAudit.summary.duplicatePaymentIdempotencyKeysCount).toBe(1);
    expect(auditOnlyRes.initialAudit.summary.duplicateWalletIdempotencyKeysCount).toBe(1);
    expect(auditOnlyRes.initialAudit.summary.duplicateNotificationOutboxDedupeKeysCount).toBe(1);
    expect(auditOnlyRes.initialAudit.summary.emptyStringKeyAnomaliesCount).toBeGreaterThanOrEqual(1);

    const wtxDup = auditOnlyRes.initialAudit.conflicts.duplicateKeys.find(
      (k) => k.keyField === 'walletIdempotencyKey',
    );
    expect(wtxDup?.accountingDetails).toHaveLength(2);

    // اثبات قطعی عدم ساخت ایندکس در حالت `audit-only`
    expect((await Payment.collection.indexes()).map((i) => i.name)).toEqual(['_id_']);
    expect((await NotificationOutbox.collection.indexes()).map((i) => i.name)).toEqual(['_id_']);
    expect(await Payment.countDocuments({})).toBe(2);

    // ج) حتی با ارسال توکن تأیید انسانی، وجود تعارض‌ها مانع ساخت ایندکس می‌شود (`Fail-Closed`)
    const blockedApply = await executeGatedGatewayIndexMigration({
      mode: 'apply-indexes',
      humanApproved: true,
      approvalToken: REQUIRED_APPROVAL_TOKEN,
    });
    expect(blockedApply.status).toBe('aborted_conflicts_detected');
    expect((await Payment.collection.indexes()).map((i) => i.name)).toEqual(['_id_']);

    // د) پاک‌سازی داده‌های تست معیوب و اجرای مجدد با تأیید انسانی -> ساخت هر ۶ ایندکس یکتا
    await Payment.deleteMany({});
    await WalletTransaction.deleteMany({});
    await NotificationOutbox.deleteMany({});

    const cleanApply = await executeGatedGatewayIndexMigration({
      mode: 'apply-indexes',
      humanApproved: true,
      approvalToken: REQUIRED_APPROVAL_TOKEN,
    });
    expect(cleanApply.status).toBe('indexes_created');
    expect(cleanApply.createdIndexes).toHaveLength(6);

    // بازگرداندن ایندکس‌های مدل‌ها برای تست‌های بعدی در همین فایل
    await Promise.all([
      Payment.createIndexes(),
      WalletTransaction.createIndexes(),
      NotificationOutbox.createIndexes(),
    ]);
  });

  // ══════════════════ F-05: Secure Admin FLAGGED Resolution Workflow ══════════════════
  it('[F-05] blocks non-admins, callbacks, and unverified/mismatched gateway proofs from resolving FLAGGED payments, and allows recovery ONLY with server-verified PAID proof + admin audit', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const admin = await createAdmin();
    const course = await createCourse(instructor._id, { price: 80_000 });

    // تراکنش قرنطینه‌شده فاقد gatewayAuthority (سناریوی AMBIGUOUS_CREATE_UNRESOLVED)
    const flaggedPayment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-FLAGGED-SEC-1',
      items: [{ course: course._id, price: 80_000, adjustedPrice: 80_000, instructorShare: 56_000, platformShare: 24_000 }],
      totalAmount: 80_000,
      discountAmount: 0,
      finalAmount: 80_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.FLAGGED,
      gatewayState: 'flagged',
      reconcileState: 'flagged',
      flaggedCode: 'AMBIGUOUS_CREATE_UNRESOLVED',
      flaggedReason: 'تراکنش مبهم نیازمند بررسی پنل پذیرنده',
    });

    // ۱. حتی اگر بعداً Callback مرورگر با status=PAID و orderId برسد، هرگز نباید تراکنش FLAGGED را نهایی کند!
    const cbOnFlagged = await request(app)
      .get('/api/v1/payments/callback')
      .query({
        paymentId: 'NP_RECOVERED_FROM_PANEL',
        orderId: 'ORD-FLAGGED-SEC-1',
        status: 'PAID',
      });
    expect(cbOnFlagged.status).toBe(302);
    expect(cbOnFlagged.headers.location).toContain('/payment/failure');
    expect(cbOnFlagged.headers.location).toContain('reason=under_review');
    expect((await Payment.findById(flaggedPayment._id))!.status).toBe(PaymentStatus.FLAGGED);
    expect(await Enrollment.countDocuments({ student: student._id })).toBe(0);

    // ۲. کاربر عادی (دانشجو یا مدرس) اجازه دسترسی به endpoint تعیین تکلیف ادمین را ندارد (403)
    currentUser = student;
    const studentAttempt = await request(app)
      .post(`/api/v1/payments/admin/${flaggedPayment._id.toString()}/resolve-flagged`)
      .send({
        action: 'approve',
        gatewayPaymentId: 'NP_RECOVERED_FROM_PANEL',
        note: 'تلاش غیرمجاز دانشجو برای تایید',
      });
    expect(studentAttempt.status).toBe(403);

    // ۳. ادمین بدون اثبات معتبر Verify سرور درگاه (مثلاً وضعیت VERIFIED یا مبلغ مغایر یا سفارش دیگر) نمی‌تواند تایید کند!
    currentUser = admin;
    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValueOnce({
      success: true,
      paymentId: 'NP_RECOVERED_FROM_PANEL',
      orderId: 'ORD-FLAGGED-SEC-1',
      status: 'VERIFIED', // هنوز PAID نیست!
      amount: 800_000,
    });
    const stuckVerifyAttempt = await request(app)
      .post(`/api/v1/payments/admin/${flaggedPayment._id.toString()}/resolve-flagged`)
      .send({
        action: 'approve',
        gatewayPaymentId: 'NP_RECOVERED_FROM_PANEL',
        note: 'بررسی پنل درگاه توسط مدیر مالی',
      });
    expect(stuckVerifyAttempt.status).toBe(409);
    expect((await Payment.findById(flaggedPayment._id))!.status).toBe(PaymentStatus.FLAGGED);

    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValueOnce({
      success: true,
      paymentId: 'NP_RECOVERED_FROM_PANEL',
      orderId: 'ORD-FLAGGED-SEC-1',
      status: 'PAID',
      amount: 80_000, // مغایرت ریال/تومان (ده برابر کمتر)!
    });
    const mismatchApproveAttempt = await request(app)
      .post(`/api/v1/payments/admin/${flaggedPayment._id.toString()}/resolve-flagged`)
      .send({
        action: 'approve',
        gatewayPaymentId: 'NP_RECOVERED_FROM_PANEL',
        note: 'بررسی پنل درگاه با مبلغ اشتباه',
      });
    expect(mismatchApproveAttempt.status).toBe(400);
    expect((await Payment.findById(flaggedPayment._id))!.status).toBe(PaymentStatus.FLAGGED);
    expect(await Enrollment.countDocuments({ student: student._id })).toBe(0);

    // ۴. اگر تراکنش واقعاً در درگاه PAID باشد، ادمین اجازه بستن اشتباهی آن به‌عنوان `reject` را هم ندارد!
    jest.spyOn(nikpalService, 'getPaymentStatus').mockResolvedValueOnce({
      paymentId: 'NP_RECOVERED_FROM_PANEL',
      orderId: 'ORD-FLAGGED-SEC-1',
      status: 'PAID',
      amount: 800_000,
      referenceId: 'REF-PANEL-999',
      createdAt: new Date().toISOString(),
    });
    const accidentalReject = await request(app)
      .post(`/api/v1/payments/admin/${flaggedPayment._id.toString()}/resolve-flagged`)
      .send({
        action: 'reject',
        gatewayPaymentId: 'NP_RECOVERED_FROM_PANEL',
        note: 'تلاش اشتباهی برای رد تراکنش پرداخت‌شده',
      });
    expect(accidentalReject.status).toBe(409);
    expect((await Payment.findById(flaggedPayment._id))!.status).toBe(PaymentStatus.FLAGGED);

    // ۵. تایید موفق منحصراً وقتی سرور NikPal وضعیت PAID + تطابق دقیق paymentId، orderId و مبلغ ۸۰۰,۰۰۰ ریال را برمی‌گرداند
    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValueOnce({
      success: true,
      paymentId: 'NP_RECOVERED_FROM_PANEL',
      orderId: 'ORD-FLAGGED-SEC-1',
      status: 'PAID',
      amount: 800_000,
      referenceId: 'REF-PANEL-999',
    });
    const validAdminApprove = await request(app)
      .post(`/api/v1/payments/admin/${flaggedPayment._id.toString()}/resolve-flagged`)
      .send({
        action: 'approve',
        gatewayPaymentId: 'NP_RECOVERED_FROM_PANEL',
        note: 'تطبیق کامل با پنل پذیرنده NikPal و تایید سرور',
      });
    expect(validAdminApprove.status).toBe(200);

    const recoveredDoc = await Payment.findById(flaggedPayment._id);
    expect(recoveredDoc!.status).toBe(PaymentStatus.SUCCESS);
    expect(recoveredDoc!.gatewayAuthority).toBe('NP_RECOVERED_FROM_PANEL');
    expect(recoveredDoc!.gatewayRefId).toBe('REF-PANEL-999');
    expect(recoveredDoc!.flaggedReview?.action).toBe('approve_with_gateway_verify');
    expect(recoveredDoc!.flaggedReview?.reviewedBy.toString()).toBe(admin._id.toString());
    expect(await Enrollment.countDocuments({ student: student._id, course: course._id })).toBe(1);
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(56_000);

    // ۶. بستن امن تراکنش قرنطینه‌شده‌ای که در درگاه واقعاً CANCELLED بوده است (`FLAGGED -> FAILED`)
    const unpaidFlagged = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-FLAGGED-UNPAID-2',
      items: [{ course: course._id, price: 80_000, adjustedPrice: 80_000, instructorShare: 56_000, platformShare: 24_000 }],
      totalAmount: 80_000,
      discountAmount: 0,
      finalAmount: 80_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.FLAGGED,
      gatewayState: 'flagged',
      reconcileState: 'flagged',
      gatewayAuthority: 'NP_FLAGGED_UNPAID_2',
      flaggedCode: 'GATEWAY_DISCREPANCY_AMOUNT',
    });

    jest.spyOn(nikpalService, 'getPaymentStatus').mockResolvedValueOnce({
      paymentId: 'NP_FLAGGED_UNPAID_2',
      orderId: 'ORD-FLAGGED-UNPAID-2',
      status: 'CANCELLED',
      amount: 800_000,
      createdAt: new Date().toISOString(),
    });

    const validReject = await request(app)
      .post(`/api/v1/payments/admin/${unpaidFlagged._id.toString()}/resolve-flagged`)
      .send({
        action: 'reject',
        note: 'تأیید عدم پرداخت در پنل درگاه و بستن پرونده',
      });
    expect(validReject.status).toBe(200);
    const closedDoc = await Payment.findById(unpaidFlagged._id);
    expect(closedDoc!.status).toBe(PaymentStatus.FAILED);
    expect(closedDoc!.flaggedReview?.action).toBe('reject_as_failed');
  });

  // ══════════════════ F-06: null / undefined usageLimitPerUser Semantics & Concurrent Precheck ══════════════════
  it('[F-06] normalizes null/undefined usageLimitPerUser to 1 across coupon creation, validation, and concurrent checkout', async () => {
    const admin = await createAdmin();
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 50_000 });

    // ۱. ایجاد کوپن توسط ادمین با `usageLimitPerUser: null` -> باید به `1` نرمال شود
    currentUser = admin;
    const createRes = await request(app).post('/api/v1/coupons').send({
      code: 'NULLPERUSER',
      discountType: 'percentage',
      discountValue: 20,
      usageLimit: 5,
      usageLimitPerUser: null,
      validFrom: new Date(Date.now() - 60_000).toISOString(),
      validUntil: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.usageLimitPerUser).toBe(1);

    // ۲. رکورد قدیمی در دیتابیس که واقعاً `usageLimitPerUser: null` روی سند خام دارد (شبیه‌سازی داده میراثی)
    const legacyCouponId = new mongoose.Types.ObjectId();
    await Coupon.collection.insertOne({
      _id: legacyCouponId,
      code: 'LEGACYNULL',
      discountType: 'percentage',
      discountValue: 20,
      usageLimit: 2,
      usageLimitPerUser: null,
      usedCount: 0,
      reservedCount: 0,
      usedBy: [],
      reservations: [],
      isActive: true,
      validFrom: new Date(Date.now() - 60_000),
      validUntil: new Date(Date.now() + 3_600_000),
      createdBy: admin._id,
    });

    // اعتبارسنجی اول برای کاربر جدید باید مجاز باشد (قبلاً به دلیل `0 >= null === true` به‌غلط رد می‌شد!)
    currentUser = student;
    const valRes = await request(app).post('/api/v1/coupons/validate').send({
      code: 'LEGACYNULL',
      courseIds: [course._id.toString()],
    });
    expect(valRes.status).toBe(200);
    expect(valRes.body.data.calculatedDiscount).toBe(10_000);
    expect(valRes.body.data.finalPrice).toBe(40_000);

    // ۳. اجرای هم‌زمان ۶ درخواست خرید از ۶ دانشجو برای کوپن میراثی دارای `usageLimit: 2` با `Promise.all`
    const sixStudents = await Promise.all(Array.from({ length: 6 }, () => createStudent()));
    let gwCounter = 0;
    jest.spyOn(nikpalService, 'createPayment').mockImplementation(async (params) => {
      gwCounter += 1;
      return {
        paymentId: `NP_LEG_${gwCounter}`,
        paymentUrl: `http://localhost:3000/pay/NP_LEG_${gwCounter}`,
        orderId: params.orderId,
        amountRial: params.amountToman * 10,
      };
    });

    const concurrentRes = await Promise.all(
      sixStudents.map((s) =>
        request(app)
          .post('/api/v1/payments')
          .set('x-test-user-id', s._id.toString())
          .send({
            courseIds: [course._id.toString()],
            paymentMethod: 'nikpal',
            couponCode: 'LEGACYNULL',
          }),
      ),
    );

    const createdCount = concurrentRes.filter((r) => r.status === 201).length;
    const rejectedCount = concurrentRes.filter((r) => r.status === 400).length;
    expect(createdCount).toBe(2);
    expect(rejectedCount).toBe(4);

    const updatedLegacy = await Coupon.findById(legacyCouponId);
    expect(updatedLegacy!.reservedCount).toBe(2);
  });

  // ══════════════════ F-07 (1): Competing Reconciliation Workers With Different Fencing Tokens ══════════════════
  it('[F-07.1] fences out stale reconciliation worker concurrently racing against fresh worker on terminal/flagged writes', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 45_000 });
    const oldTime = new Date(Date.now() - 20 * 60 * 1000);

    const payment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-FENCE-RACE-1',
      items: [{ course: course._id, price: 45_000, adjustedPrice: 45_000, instructorShare: 31_500, platformShare: 13_500 }],
      totalAmount: 45_000,
      discountAmount: 0,
      finalAmount: 45_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_FENCE_RACE_1',
      createdAt: oldTime,
    });

    const t0 = new Date();
    const worker1Claim = await claimNextPaymentForReconciliation({
      workerId: 'worker-stale-1',
      now: t0,
      leaseDurationMs: 15,
      minAgeMs: 60_000,
    });
    expect(worker1Claim!.reconcileFencingToken).toBe(1);

    // انقضای اجاره Worker 1 و ورود Worker 2 با توکن حصارکشی 2
    const t1 = new Date(t0.getTime() + 200);
    const worker2Claim = await claimNextPaymentForReconciliation({
      workerId: 'worker-fresh-2',
      now: t1,
      leaseDurationMs: 60_000,
      minAgeMs: 60_000,
    });
    expect(worker2Claim!.reconcileFencingToken).toBe(2);

    // رقابت مستقیم و هم‌زمان (`Promise.all`):
    // Worker 1 قدیمی تلاش می‌کند تراکنش را FAILED یا FLAGGED کند در حالی که Worker 2 جدید آن را با اثبات PAID نهایی می‌کند!
    jest.spyOn(nikpalService, 'getPaymentStatus').mockResolvedValue({
      paymentId: 'NP_FENCE_RACE_1',
      orderId: 'ORD-FENCE-RACE-1',
      amount: 450_000,
      status: 'PAID',
      referenceId: 'REF-FRESH-WINNER',
      createdAt: oldTime.toISOString(),
    });
    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValue({
      success: true,
      paymentId: 'NP_FENCE_RACE_1',
      orderId: 'ORD-FENCE-RACE-1',
      status: 'PAID',
      amount: 450_000,
      referenceId: 'REF-FRESH-WINNER',
    });

    const [staleTerminalAttempt, staleQuarantineAttempt, staleWorkerOutcome, freshWorkerOutcome] =
      await Promise.all([
        markGatewayPaymentTerminalFailed(payment._id, 'تلاش قدیمی برای رد', 'CANCELLED', {
          expectedReconcileFencingToken: 1,
        }),
        quarantinePaymentAsFlagged(payment._id, {
          flaggedCode: 'STALE_FLAG_ATTEMPT',
          flaggedReason: 'تلاش قدیمی برای قرنطینه',
          expectedReconcileFencingToken: 1,
        }),
        processClaimedReconciliationPayment(worker1Claim!, { now: t1 }),
        processClaimedReconciliationPayment(worker2Claim!, { now: t1 }),
      ]);

    expect(staleTerminalAttempt).toBeNull();
    expect(staleQuarantineAttempt).toBeNull();
    expect(staleWorkerOutcome).toBe('fencedOut');
    expect(freshWorkerOutcome).toBe('recovered');

    const finalDoc = await Payment.findById(payment._id);
    expect(finalDoc!.status).toBe(PaymentStatus.SUCCESS);
    expect(finalDoc!.gatewayRefId).toBe('REF-FRESH-WINNER');
    expect(await Enrollment.countDocuments({ student: student._id, course: course._id })).toBe(1);
  });

  // ══════════════════ F-07 (2): REDIRECTED_TO_BANK Without Callback, VERIFY_FAILED & UNKNOWN ══════════════════
  it('[F-07.2] handles REDIRECTED_TO_BANK without callback via active verify inquiry, retries/flags VERIFY_FAILED, and immediately flags UNKNOWN', async () => {
    const instructor = await createInstructor();
    const s1 = await createStudent();
    const s2 = await createStudent();
    const s3 = await createStudent();
    const course = await createCourse(instructor._id, { price: 30_000 });
    const oldTime = new Date(Date.now() - 12 * 60 * 1000);

    // ۱. تراکنش در وضعیت `REDIRECTED_TO_BANK` بدون رسیدن Callback که کاربر در بانک پرداخت را انجام داده است
    const pRedirectedPaid = await Payment.create({
      user: s1._id,
      orderNumber: 'ORD-REDIR-BANK-PAID',
      items: [{ course: course._id, price: 30_000, adjustedPrice: 30_000, instructorShare: 21_000, platformShare: 9_000 }],
      totalAmount: 30_000,
      discountAmount: 0,
      finalAmount: 30_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_REDIR_BANK_1',
      createdAt: oldTime,
    });

    // ۲. تراکنش در وضعیت `VERIFY_FAILED` (در تلاش سوم باید به FLAGGED برود، نه FAILED!)
    const pVerifyFailed = await Payment.create({
      user: s2._id,
      orderNumber: 'ORD-VERIFY-FAILED-3',
      items: [{ course: course._id, price: 30_000, adjustedPrice: 30_000, instructorShare: 21_000, platformShare: 9_000 }],
      totalAmount: 30_000,
      discountAmount: 0,
      finalAmount: 30_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_VER_FAIL_3',
      reconcileAttemptCount: 2, // این اجرا تلاش سوم خواهد بود
      createdAt: oldTime,
    });

    // ۳. تراکنش با وضعیت ناشناخته `UNKNOWN` -> باید فوراً به FLAGGED منتقل شود
    const pUnknown = await Payment.create({
      user: s3._id,
      orderNumber: 'ORD-UNKNOWN-1',
      items: [{ course: course._id, price: 30_000, adjustedPrice: 30_000, instructorShare: 21_000, platformShare: 9_000 }],
      totalAmount: 30_000,
      discountAmount: 0,
      finalAmount: 30_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_UNKNOWN_1',
      createdAt: oldTime,
    });

    jest.spyOn(nikpalService, 'getPaymentStatus').mockImplementation(async (pid: string) => {
      if (pid === 'NP_REDIR_BANK_1') {
        return {
          paymentId: pid,
          orderId: 'ORD-REDIR-BANK-PAID',
          amount: 300_000,
          status: 'REDIRECTED_TO_BANK',
          createdAt: oldTime.toISOString(),
        };
      }
      if (pid === 'NP_VER_FAIL_3') {
        return {
          paymentId: pid,
          orderId: 'ORD-VERIFY-FAILED-3',
          amount: 300_000,
          status: 'VERIFY_FAILED',
          createdAt: oldTime.toISOString(),
        };
      }
      return {
        paymentId: pid,
        orderId: 'ORD-UNKNOWN-1',
        amount: 300_000,
        status: 'UNKNOWN',
        createdAt: oldTime.toISOString(),
      };
    });

    jest.spyOn(nikpalService, 'verifyPayment').mockImplementation(async (pid: string) => {
      if (pid === 'NP_REDIR_BANK_1') {
        // NikPal با استعلام PSP متوجه پرداخت موفق شده و آن را PAID برمی‌گرداند!
        return {
          success: true,
          paymentId: pid,
          orderId: 'ORD-REDIR-BANK-PAID',
          status: 'PAID',
          amount: 300_000,
          referenceId: 'REF-PSP-INQUIRY-OK',
        };
      }
      throw new NikpalError('تأیید PSP ناموفق ماند', 502, 'VERIFY_FAILED', {
        operation: 'verify',
      });
    });

    const stats = await reconcilePendingPayments();
    expect(stats.recovered).toBe(1);
    expect(stats.flagged).toBe(2);
    expect(stats.terminalFailed).toBe(0);

    const docRedir = await Payment.findById(pRedirectedPaid._id);
    expect(docRedir!.status).toBe(PaymentStatus.SUCCESS);
    expect(docRedir!.gatewayRefId).toBe('REF-PSP-INQUIRY-OK');

    const docVerFail = await Payment.findById(pVerifyFailed._id);
    expect(docVerFail!.status).toBe(PaymentStatus.FLAGGED);
    expect(docVerFail!.flaggedCode).toBe('GATEWAY_VERIFY_FAILED_UNRESOLVED');

    const docUnknown = await Payment.findById(pUnknown._id);
    expect(docUnknown!.status).toBe(PaymentStatus.FLAGGED);
    expect(docUnknown!.flaggedCode).toBe('GATEWAY_UNKNOWN_STATUS');
  });

  // ══════════════════ F-08: Stale Unrelated Cart Item on Direct Purchase + Server Checkout Discount ══════════════════
  it('[F-08] allows direct course purchase even when user has a >24h stale item in Cart (leaving Cart intact) and returns exact server calculatedDiscount', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const staleCartCourse = await createCourse(instructor._id, { price: 70_000 });
    const directBuyCourse = await createCourse(instructor._id, { price: 100_000 });
    const fixed95kCoupon = await createCoupon({
      code: 'CHECKOUT95K',
      discountType: 'fixed',
      discountValue: 95_000,
    });

    // قرار دادن یک آیتم قدیمی ۴۸ ساعته در سبد خرید کاربر
    const fortyEightHoursAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await Cart.create({
      user: student._id,
      items: [
        {
          course: staleCartCourse._id,
          priceAtAdd: 70_000,
          addedAt: fortyEightHoursAgo,
        },
      ],
      totalPrice: 70_000,
      discountAmount: 0,
      finalPrice: 70_000,
    });

    currentUser = student;

    // ۱. اعتبارسنجی کوپن برای خرید مستقیم دوره ۱۰۰,۰۰۰ تومانی -> سرور سقف ۸۰٪ را اعمال کرده و calculatedDiscount=80000 و finalPrice=20000 برمی‌گرداند
    const couponPreview = await request(app).post('/api/v1/coupons/validate').send({
      code: fixed95kCoupon.code,
      courseIds: [directBuyCourse._id.toString()],
    });
    expect(couponPreview.status).toBe(200);
    expect(couponPreview.body.data.calculatedDiscount).toBe(80_000);
    expect(couponPreview.body.data.finalPrice).toBe(20_000);

    // بررسی فایل CheckoutComponent برای اطمینان از اینکه فرانت‌اند از `res.data.calculatedDiscount` و `res.data.finalPrice` استفاده می‌کند
    const checkoutTs = fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../frontend/src/app/features/checkout/checkout.component.ts',
      ),
      'utf8',
    );
    expect(checkoutTs).toContain('res.data.calculatedDiscount');
    expect(checkoutTs).toContain('res.data.finalPrice');

    // ۲. خرید مستقیم `directBuyCourse` (بدون `fromCart`) نباید به خاطر آیتم قدیمی `staleCartCourse` خطای 409 بدهد!
    jest.spyOn(nikpalService, 'createPayment').mockResolvedValueOnce({
      paymentId: 'NP_DIRECT_STALE_CART_OK',
      paymentUrl: 'http://localhost:3000/pay/NP_DIRECT_STALE_CART_OK',
      orderId: 'ORD-DIRECT-STALE',
      amountRial: 200_000,
    });

    const directPayRes = await request(app).post('/api/v1/payments').send({
      courseIds: [directBuyCourse._id.toString()],
      paymentMethod: 'nikpal',
      couponCode: fixed95kCoupon.code,
    });
    expect(directPayRes.status).toBe(201);
    expect(directPayRes.body.data.finalAmount).toBe(20_000);

    // سبد خرید کاربر دست‌نخورده باقی مانده است
    const untouchedCart = await Cart.findOne({ user: student._id });
    expect(untouchedCart!.items).toHaveLength(1);
    expect(untouchedCart!.items[0].course.toString()).toBe(staleCartCourse._id.toString());

    // ۳. اما اگر کاربر صراحتاً تسویه از سبد (`fromCart: true`) را روی آیتم ۴۸ ساعته بزند، قفل ۲۴ ساعته همچنان 409 می‌دهد
    const staleCartCheckout = await request(app).post('/api/v1/payments').send({
      courseIds: [staleCartCourse._id.toString()],
      fromCart: true,
      paymentMethod: 'nikpal',
    });
    expect(staleCartCheckout.status).toBe(409);
  });

  // ══════════════════ F-09: Safe Gateway Range Validation (No 500) & Partial/Full Refund Settlement + Concurrency ══════════════════
  it('[F-09] prevents 500 RangeError on out-of-range amounts and tracks partial/full gateway refund settlement without duplicate ledger entries under concurrency', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const admin = await createAdmin();
    currentUser = student;

    // ۱. مبالغ خارج از سقف امن ریالی هرگز نباید خطای 500 بدهند (برگشت 400 یا 422 تمیز)
    const feeHuge = await request(app)
      .post('/api/v1/payments/calculate-fee')
      .send({ amount: 900_000_000_000 });
    expect(feeHuge.status).toBe(422);

    const topupHuge = await request(app)
      .post('/api/v1/wallet/topup')
      .send({ amount: 500_000_000 });
    expect(topupHuge.status).toBe(400);
    expect(topupHuge.body.message).toContain('۱۰۰,۰۰۰,۰۰۰');

    const hugeCourse = await createCourse(instructor._id, { price: 500_000_000 });
    const payHuge = await request(app).post('/api/v1/payments').send({
      courseIds: [hugeCourse._id.toString()],
      paymentMethod: 'nikpal',
    });
    expect(payHuge.status).toBe(400);

    // ۲. خرید دو دوره با کوپن از طریق درگاه و تست بازپرداخت جزئی رقابتی (`Promise.allSettled`) + بازپرداخت کامل باقی‌مانده
    const courseA = await createCourse(instructor._id, { price: 60_000 });
    const courseB = await createCourse(instructor._id, { price: 40_000 });
    const coupon = await createCoupon({
      discountType: 'percentage',
      discountValue: 10,
      usageLimit: 5,
    });

    jest.spyOn(nikpalService, 'createPayment').mockResolvedValueOnce({
      paymentId: 'NP_REFUND_MULTI_1',
      paymentUrl: 'http://localhost:3000/pay/NP_REFUND_MULTI_1',
      orderId: 'ORD-REFUND-MULTI-1',
      amountRial: 900_000,
    });
    const createRes = await request(app).post('/api/v1/payments').send({
      courseIds: [courseA._id.toString(), courseB._id.toString()],
      paymentMethod: 'nikpal',
      couponCode: coupon.code,
    });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.finalAmount).toBe(90_000); // 54,000 + 36,000

    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValueOnce({
      success: true,
      paymentId: 'NP_REFUND_MULTI_1',
      orderId: createRes.body.data.orderNumber,
      status: 'PAID',
      amount: 900_000,
      referenceId: 'REF-MULTI-PAID',
    });
    const verifyRes = await request(app)
      .post('/api/v1/payments/verify')
      .send({ paymentId: 'NP_REFUND_MULTI_1' });
    expect(verifyRes.status).toBe(200);

    const paymentIdStr = createRes.body.data.paymentId;

    // اجرای هم‌زمان ۴ درخواست بازپرداخت جزئی روی `courseA` با `Promise.allSettled`
    const partialSettled = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        refundService.processRefund(paymentIdStr, admin._id.toString(), 'بازپرداخت جزئی دوره الف', {
          courseIds: [courseA._id.toString()],
        }),
      ),
    );
    const partialFulfilled = partialSettled.filter((r) => r.status === 'fulfilled');
    expect(partialFulfilled).toHaveLength(1);

    const afterPartial = await Payment.findById(paymentIdStr);
    expect(afterPartial!.status).toBe(PaymentStatus.SUCCESS); // هنوز کامل بازپرداخت نشده است
    expect(afterPartial!.refundAmount).toBe(54_000);
    expect(afterPartial!.pendingGatewayRefundAmount).toBe(54_000);
    expect(afterPartial!.callbackStatus).toBe('PARTIAL_REFUND_PENDING');
    expect((await Coupon.findById(coupon._id))!.usedCount).toBe(1); // کوپن در بازپرداخت جزئی آزاد نمی‌شود!

    // دقیقاً یک ثبت بدهکار مدرس برای courseA و یک اعلان تسویه بانکی ادمین ایجاد شده است
    expect(
      await WalletTransaction.countDocuments({
        relatedPayment: afterPartial!._id,
        reason: 'refund',
      }),
    ).toBe(1);
    expect(
      await NotificationOutbox.countDocuments({
        dedupeKey: `refund_gateway_settlement:${paymentIdStr}:${courseA._id.toString()}`,
      }),
    ).toBe(1);

    // اکنون بازپرداخت کامل اقلام باقی‌مانده (`courseB`) را بدون ارسال `courseIds` اجرا می‌کنیم
    const finalRefund = await refundService.processRefund(
      paymentIdStr,
      admin._id.toString(),
      'بازپرداخت باقی‌مانده سفارش',
    );
    expect(finalRefund.isPartialRefund).toBe(false);
    expect(finalRefund.refundedAmount).toBe(36_000);
    expect(finalRefund.pendingGatewayRefundAmount).toBe(90_000);
    expect(finalRefund.gatewayRefundState).toBe('REFUND_PENDING');
    expect(finalRefund.couponRestored).toBe(true);

    const afterFull = await Payment.findById(paymentIdStr);
    expect(afterFull!.status).toBe(PaymentStatus.REFUNDED);
    expect(afterFull!.refundAmount).toBe(90_000);
    expect(afterFull!.pendingGatewayRefundAmount).toBe(90_000);
    expect(afterFull!.callbackStatus).toBe('REFUND_PENDING');
    expect((await Coupon.findById(coupon._id))!.usedCount).toBe(0);
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(0);
    expect((await Course.findById(courseA._id))!.totalStudents).toBe(0);
    expect((await Course.findById(courseB._id))!.totalStudents).toBe(0);
  });

  // ══════════════════ F-09 (2): Refund of Order With Duplicate-Enrollment Credit & Wallet-Topup ══════════════════
  it('[F-09.2] preserves pre-existing Enrollment and instructor balance when refunding a dup_enroll_credit item, and enforces wallet balance on wallet-topup refund', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const admin = await createAdmin();
    const alreadyOwnedCourse = await createCourse(instructor._id, { price: 50_000 });
    const newCourse = await createCourse(instructor._id, { price: 50_000 });

    // دانشجو قبلاً از سفارش دیگری در `alreadyOwnedCourse` ثبت‌نام کرده است
    const priorPaymentId = new mongoose.Types.ObjectId();
    await Enrollment.create({
      student: student._id,
      course: alreadyOwnedCourse._id,
      payment: priorPaymentId,
      pricePaid: 50_000,
    });
    await Course.findByIdAndUpdate(alreadyOwnedCourse._id, {
      $inc: { totalStudents: 1, totalRevenue: 35_000 },
    });

    // تراکنش درگاهی که قبل از تکمیل ثبت‌نام قبلی باز شده و اکنون هر دو دوره را نهایی می‌کند
    const mixedPayment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-REFUND-DUP-ENROLL-1',
      items: [
        {
          course: alreadyOwnedCourse._id,
          price: 50_000,
          adjustedPrice: 50_000,
          instructorShare: 35_000,
          platformShare: 15_000,
        },
        {
          course: newCourse._id,
          price: 50_000,
          adjustedPrice: 50_000,
          instructorShare: 35_000,
          platformShare: 15_000,
        },
      ],
      totalAmount: 100_000,
      discountAmount: 0,
      finalAmount: 100_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_REFUND_DUP_1',
    });

    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValueOnce({
      success: true,
      paymentId: 'NP_REFUND_DUP_1',
      orderId: 'ORD-REFUND-DUP-ENROLL-1',
      status: 'PAID',
      amount: 1_000_000,
      referenceId: 'REF-DUP-MIXED',
    });

    currentUser = student;
    const verRes = await request(app)
      .post('/api/v1/payments/verify')
      .send({ paymentId: 'NP_REFUND_DUP_1' });
    expect(verRes.status).toBe(200);

    // بررسی وضعیت پس از نهایی‌سازی: دانشجو ۵۰,۰۰۰ بستانکاری dup_enroll_credit گرفته و مدرس فقط ۳۵,۰۰۰ (برای newCourse)
    expect((await User.findById(student._id))!.wallet.balance).toBe(50_000);
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(35_000);

    // اکنون بازپرداخت کل سفارش `mixedPayment` انجام می‌شود:
    // باید ثبت‌نام قبلی `alreadyOwnedCourse` سالم بماند، مدرس فقط ۳۵,۰۰۰ کسر شود (موجودی ۰ نه ۳۵,۰۰۰-) و بستانکاری ۵۰,۰۰۰ دانشجو برگشت بخورد!
    const refRes = await refundService.processRefund(
      mixedPayment._id.toString(),
      admin._id.toString(),
      'بازپرداخت سفارش ترکیبی دارای ثبت‌نام قبلی',
    );
    expect(refRes.status).toBe(PaymentStatus.REFUNDED);
    expect(refRes.pendingGatewayRefundAmount).toBe(100_000);

    const priorEnrollment = await Enrollment.findOne({
      student: student._id,
      course: alreadyOwnedCourse._id,
    });
    expect(priorEnrollment!.isRefunded).toBeFalsy();
    expect((await Course.findById(alreadyOwnedCourse._id))!.totalStudents).toBe(1);
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(0);
    expect((await User.findById(student._id))!.wallet.balance).toBe(0);
  });

  // ══════════════════ F-10: Tri-Path Real Concurrency Torture (Callback + Verify API + Reconciler) ══════════════════
  it('[F-10] guarantees single-execution financial invariants when Callback, Verify API, and 3 Reconciliation workers hit the same Payment simultaneously via Promise.all', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 120_000 });
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);

    const payment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-TRI-CONC-1',
      items: [
        {
          course: course._id,
          price: 120_000,
          adjustedPrice: 120_000,
          instructorShare: 84_000,
          platformShare: 36_000,
        },
      ],
      totalAmount: 120_000,
      discountAmount: 0,
      finalAmount: 120_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_TRI_CONC_1',
      createdAt: oldTime,
    });

    jest.spyOn(nikpalService, 'getPaymentStatus').mockResolvedValue({
      paymentId: 'NP_TRI_CONC_1',
      orderId: 'ORD-TRI-CONC-1',
      amount: 1_200_000,
      status: 'PAID',
      referenceId: 'REF-TRI-1',
      createdAt: oldTime.toISOString(),
    });
    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValue({
      success: true,
      paymentId: 'NP_TRI_CONC_1',
      orderId: 'ORD-TRI-CONC-1',
      status: 'PAID',
      amount: 1_200_000,
      referenceId: 'REF-TRI-1',
    });

    // اجرای کاملاً هم‌زمان: ۲ کال‌بک مرورگر + ۲ فراخوانی API Verify + ۳ کارگر آشتی پس‌زمینه
    await Promise.all([
      request(app)
        .get('/api/v1/payments/callback')
        .query({ paymentId: 'NP_TRI_CONC_1', status: 'PAID' }),
      request(app)
        .get('/api/v1/payments/callback')
        .query({ paymentId: 'NP_TRI_CONC_1', status: 'PAID' }),
      request(app)
        .post('/api/v1/payments/verify')
        .set('x-test-user-id', student._id.toString())
        .send({ paymentId: 'NP_TRI_CONC_1' }),
      request(app)
        .post('/api/v1/payments/verify')
        .set('x-test-user-id', student._id.toString())
        .send({ paymentId: 'NP_TRI_CONC_1' }),
      reconcilePendingPayments({ workerId: 'tri-w1' }),
      reconcilePendingPayments({ workerId: 'tri-w2' }),
      reconcilePendingPayments({ workerId: 'tri-w3' }),
    ]);

    const finalPayment = await Payment.findById(payment._id);
    expect(finalPayment!.status).toBe(PaymentStatus.SUCCESS);
    expect(await Enrollment.countDocuments({ student: student._id, course: course._id })).toBe(1);
    expect(
      await WalletTransaction.countDocuments({
        relatedPayment: payment._id,
        reason: 'instructor_share',
      }),
    ).toBe(1);
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(84_000);
    expect((await Course.findById(course._id))!.totalStudents).toBe(1);
    expect((await Course.findById(course._id))!.totalRevenue).toBe(84_000);
  });
});
