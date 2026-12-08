/// <reference types="jest" />
/**
 * 🧪 تست‌های جامع فاز ۲ — کلاینت NikPal، مرز تومان/ریال، کدهای خطا،
 * جلوگیری از Payment Intent تکراری، مدیریت ابهام timeout، عدم اعتماد به callback/GET و مالکیت.
 *
 * (پوشش تست‌های اجباری ۱ تا ۸ — تمام تماس‌های درگاه ماک شده و دیتابیس ReplicaSet در حافظه است)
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
import Payment from '../models/Payment';
import Coupon from '../models/Coupon';
import Enrollment from '../models/Enrollment';
import User from '../models/User';
import { PaymentStatus } from '../types';
import { errorHandler } from '../middlewares/errorHandler';
import {
  toGatewayAmountRial,
  tomanToRial,
  rialMatchesToman,
} from '../utils/currency';
import {
  NikpalService,
  NikpalError,
  nikpalService,
  sanitizeNikpalForLog,
  validateNikpalPaymentUrl,
} from '../services/nikpal.service';
import {
  createPayment,
  callbackPayment,
  verifyPaymentEndpoint,
  getPaymentPollingStatus,
  inquiryPayment,
  getPaymentDetails,
} from '../controllers/paymentController';
import { topupWallet } from '../controllers/walletController';
import {
  createStudent,
  createInstructor,
  createCourse,
  createCoupon,
  createAdmin,
} from './factories';

describe('Phase 2 — NikPal Client, Currency Boundary, Intent Safety & Ownership', () => {
  const originalFetch = global.fetch;
  let currentUser: any = null;

  const app = express();
  app.use(express.json());
  app.get('/payments/callback', callbackPayment);
  app.post('/payments/callback', callbackPayment);
  app.use((req, _res, next) => {
    (req as any).user = currentUser;
    next();
  });
  app.post('/payments', createPayment);
  app.post('/payments/verify', verifyPaymentEndpoint);
  app.get('/payments/:id/status', getPaymentPollingStatus);
  app.get('/payments/:id', getPaymentDetails);
  app.post('/payments/:id/inquiry', inquiryPayment);
  app.post('/wallet/topup', topupWallet);
  app.use(errorHandler);

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  // ══════════════════ Test 1: Toman -> Rial & Request Contract ══════════════════
  it('[Test 1] enforces single Toman->Rial boundary, integer bounds, Bearer header & no sandbox field', async () => {
    expect(toGatewayAmountRial(25_000)).toBe(250_000);
    expect(toGatewayAmountRial(100)).toBe(1_000); // حداقل مجاز درگاه: ۱,۰۰۰ ریال
    expect(rialMatchesToman(250_000, 25_000)).toBe(true);
    expect(rialMatchesToman(25_000, 25_000)).toBe(false);

    // رد مقادیر اعشاری، صفر، منفی، کمتر از ۱۰۰ تومان و بیشتر از سقف ۵۰ میلیون تومان
    expect(() => toGatewayAmountRial(0)).toThrow();
    expect(() => toGatewayAmountRial(-500)).toThrow();
    expect(() => toGatewayAmountRial(1200.5)).toThrow();
    expect(() => toGatewayAmountRial(50)).toThrow(); // 500 ریال < 1000 ریال
    expect(() => toGatewayAmountRial(100_000_001)).toThrow(); // > 1,000,000,000 ریال (سقف ۱۰۰ میلیون تومان)

    const mockFetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        success: true,
        data: {
          paymentId: 'NP_CONTRACT_1',
          orderId: 'ORD-1001',
          paymentUrl: 'http://localhost:3000/pay/NP_CONTRACT_1',
        },
      }),
    });
    global.fetch = mockFetch as any;

    const client = new NikpalService();
    const res = await client.createPayment({
      amountToman: 42_000,
      orderId: 'ORD-1001',
      callbackUrl: 'http://localhost:5000/api/v1/payments/callback',
    });

    expect(res).toEqual({
      paymentId: 'NP_CONTRACT_1',
      orderId: 'ORD-1001',
      paymentUrl: 'http://localhost:3000/pay/NP_CONTRACT_1',
      amountRial: 420_000,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [calledUrl, fetchOpts] = mockFetch.mock.calls[0];
    expect(calledUrl).toMatch(/\/api\/v1\/payments$/);
    expect(fetchOpts.headers.Authorization).toMatch(/^Bearer /);

    const parsedBody = JSON.parse(fetchOpts.body);
    expect(parsedBody).toEqual({
      amount: 420_000,
      orderId: 'ORD-1001',
      callbackUrl: 'http://localhost:5000/api/v1/payments/callback',
    });
    // فیلد غیرمستند sandbox هرگز نباید ارسال شود
    expect(parsedBody).not.toHaveProperty('sandbox');
  });

  // ══════════════════ Test 2: Anti-Open-Redirect & Log Sanitization ══════════════════
  it('[Test 2] validates paymentUrl against open-redirect and redacts API keys/Bearer tokens from logs', () => {
    expect(validateNikpalPaymentUrl('http://localhost:3000/pay/NP_SAFE')).toBe(
      'http://localhost:3000/pay/NP_SAFE',
    );
    expect(() => validateNikpalPaymentUrl('javascript:alert(1)')).toThrow(NikpalError);
    expect(() =>
      validateNikpalPaymentUrl('https://evil-phishing.attacker.example/pay/NP_1'),
    ).toThrow(NikpalError);

    const dirty = {
      Authorization: 'Bearer sk_live_SUPER_SECRET_KEY_123456',
      apiKey: 'sk_live_SUPER_SECRET_KEY_123456',
      nested: {
        note: 'Header was Bearer np_secret_token_999999 in request',
      },
      orderId: 'ORD-SAFE',
    };
    const sanitized = sanitizeNikpalForLog(dirty) as any;
    const serialized = JSON.stringify(sanitized);

    expect(serialized).not.toContain('sk_live_SUPER_SECRET_KEY_123456');
    expect(serialized).not.toContain('np_secret_token_999999');
    expect(sanitized.orderId).toBe('ORD-SAFE');
  });

  // ══════════════════ Test 3: Complete NikPal Error Code Matrix ══════════════════
  it('[Test 3] classifies all documented & source NikPal error codes accurately and maps 401/403 -> 502', async () => {
    // ۱. شبیه‌سازی پاسخ ۴۰۱ واقعی merchant-api.middleware.ts (فاقد errors.code در سورس NikPal)
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({
        success: false,
        message: 'API key نامعتبر است',
      }),
    }) as any;

    const client = new NikpalService();
    await expect(
      client.createPayment({
        amountToman: 20_000,
        orderId: 'ORD-401',
        callbackUrl: 'http://localhost:5000/api/v1/payments/callback',
      }),
    ).rejects.toMatchObject({
      statusCode: 401,
      errorCode: 'UNAUTHENTICATED',
    });

    // ۲. بررسی ماتریس کدهای خطای مستند و سورس
    const definiteRejectCodes = [
      ['INVALID_AMOUNT', 400],
      ['INVALID_ORDER_ID', 400],
      ['INVALID_CALLBACK_URL', 400],
      ['MERCHANT_INACTIVE', 403],
      ['NO_AVAILABLE_GATEWAY', 503],
      ['NO_DEFAULT_GATEWAY', 503],
      ['PAYMENT_CREATE_FAILED', 502],
      ['INVALID_PAYMENT_ID', 400],
      ['INVALID_CALLBACK', 400],
      ['CALLBACK_FAILED', 400],
      ['PAYMENT_CANCELLED', 400],
    ] as const;

    for (const [code, status] of definiteRejectCodes) {
      const err = new NikpalError(`err:${code}`, status, code, {
        operation: code.includes('CALLBACK') || code === 'PAYMENT_CANCELLED' ? 'verify' : 'create',
      });
      expect(err.isAmbiguous).toBe(false);
    }

    const ambiguousVerifyCodes = [
      ['PAYMENT_NOT_FOUND', 404],
      ['DUPLICATE_CALLBACK', 409],
      ['ALREADY_COMPLETED', 409],
      ['APPLICATION_ERROR', 500],
      ['UNAUTHENTICATED', 401],
    ] as const;

    for (const [code, status] of ambiguousVerifyCodes) {
      const err = new NikpalError(`err:${code}`, status, code, { operation: 'verify' });
      expect(err.isAmbiguous).toBe(true);
      expect(err.isTerminalFailure).toBe(false);
    }

    // ۳. اطمینان از عدم ارسال 401/403 درگاه به کلاینت فرانت‌اند (جلوگیری از لاگاوت جعلی)
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 30_000 });
    currentUser = { _id: student._id, email: student.email, role: 'student' };

    jest
      .spyOn(nikpalService, 'createPayment')
      .mockRejectedValue(
        new NikpalError(' پذیرنده غیرفعال است ', 403, 'MERCHANT_INACTIVE', {
          operation: 'create',
        }),
      );

    const res403 = await request(app)
      .post('/payments')
      .send({ courseIds: [course._id.toString()], paymentMethod: 'nikpal' });
    expect(res403.status).toBe(502);
  });

  // ══════════════════ Test 4: Duplicate Payment Intent Prevention ══════════════════
  it('[Test 4] prevents duplicate Payment Intents on repeated/concurrent checkout & wallet topup', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 50_000 });
    currentUser = { _id: student._id, email: student.email, role: 'student' };

    const createSpy = jest.spyOn(nikpalService, 'createPayment').mockResolvedValue({
      paymentId: 'NP_DEDUPE_1',
      orderId: 'ORD-DEDUPE',
      paymentUrl: 'http://localhost:3000/pay/NP_DEDUPE_1',
      amountRial: 500_000,
    });

    const first = await request(app)
      .post('/payments')
      .set('Idempotency-Key', 'idem-checkout-1')
      .send({ courseIds: [course._id.toString()], paymentMethod: 'nikpal' });
    expect(first.status).toBe(201);

    const second = await request(app)
      .post('/payments')
      .set('Idempotency-Key', 'idem-checkout-1')
      .send({ courseIds: [course._id.toString()], paymentMethod: 'nikpal' });
    expect(second.status).toBe(200);
    expect(second.body.data.paymentId).toBe(first.body.data.paymentId);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(await Payment.countDocuments({ user: student._id, paymentMethod: 'nikpal' })).toBe(1);

    // بررسی مشابه برای شارژ کیف پول
    createSpy.mockResolvedValueOnce({
      paymentId: 'NP_TOPUP_DEDUPE_1',
      orderId: 'ORD-TOPUP',
      paymentUrl: 'http://localhost:3000/pay/NP_TOPUP_DEDUPE_1',
      amountRial: 200_000,
    });

    const topup1 = await request(app).post('/wallet/topup').send({ amount: 20_000 });
    expect(topup1.status).toBe(201);

    const topup2 = await request(app).post('/wallet/topup').send({ amount: 20_000 });
    expect(topup2.status).toBe(200);
    expect(topup2.body.data.paymentId).toBe(topup1.body.data.paymentId);
    expect(createSpy).toHaveBeenCalledTimes(2); // فقط ۱ بار برای خرید و ۱ بار برای شارژ
  });

  // ══════════════════ Test 5: Create Timeout Ambiguity & Orphan Callback Recovery ══════════════════
  it('[Test 5] records createPayment timeout as ambiguous_create without blind retry, blocks parallel retry, and recovers via orphan callback', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 40_000 });
    const coupon = await createCoupon({ discountValue: 10, usageLimit: 1 });
    currentUser = { _id: student._id, email: student.email, role: 'student' };

    // ۱. شبیه‌سازی timeout واقعی در fetch در مرحله createPayment -> اطمینان از صفر بودن blind retry
    const fetchTimeoutSpy = jest
      .fn()
      .mockRejectedValue(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    global.fetch = fetchTimeoutSpy as any;

    const timeoutRes = await request(app).post('/payments').send({
      courseIds: [course._id.toString()],
      paymentMethod: 'nikpal',
      couponCode: coupon.code,
    });

    expect(timeoutRes.status).toBe(504);
    expect(fetchTimeoutSpy).toHaveBeenCalledTimes(1); // صفر تلاش مجدد کورکورانه روی POST /payments!

    const pendingAmbiguous = await Payment.findOne({ user: student._id });
    expect(pendingAmbiguous).not.toBeNull();
    expect(pendingAmbiguous!.status).toBe(PaymentStatus.PENDING);
    expect(pendingAmbiguous!.gatewayState).toBe('ambiguous_create');

    // رزرو کوپن نباید در خطای مبهم آزاد شده باشد
    const refreshedCoupon = await Coupon.findById(coupon._id);
    expect(refreshedCoupon!.reservedCount).toBe(1);

    // ۲. درخواست مجدد بلافاصله باید با 409 مسدود شود تا دوبار در درگاه پرداخت نسازد
    const retryRes = await request(app).post('/payments').send({
      courseIds: [course._id.toString()],
      paymentMethod: 'nikpal',
    });
    expect(retryRes.status).toBe(409);

    // ۳. بازیابی امن زمانی که تراکنش واقعاً در NikPal ساخته شده و کاربر از بانک با callback برمی‌گردد
    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValue({
      success: true,
      paymentId: 'NP_ORPHAN_RECOVERED',
      orderId: pendingAmbiguous!.orderNumber,
      status: 'PAID',
      amount: tomanToRial(pendingAmbiguous!.finalAmount),
      referenceId: 'REF-ORPHAN-1',
    });

    const cbRes = await request(app)
      .get('/payments/callback')
      .query({
        paymentId: 'NP_ORPHAN_RECOVERED',
        orderId: pendingAmbiguous!.orderNumber,
        status: 'PAID',
      });

    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.location).toContain('/payment/success');

    const recovered = await Payment.findById(pendingAmbiguous!._id);
    expect(recovered!.status).toBe(PaymentStatus.SUCCESS);
    expect(recovered!.gatewayAuthority).toBe('NP_ORPHAN_RECOVERED');
    expect(await Enrollment.countDocuments({ student: student._id, course: course._id })).toBe(1);
  });

  // ══════════════════ Test 6: Untrusted Callback & Read-Only Status/Inquiry ══════════════════
  it('[Test 6] never finalizes payment from callback query params or GET/inquiry alone without server-to-server verify', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 25_000 });
    currentUser = { _id: student._id, email: student.email, role: 'student' };

    const payment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-UNTRUSTED-CB-1',
      items: [
        {
          course: course._id,
          price: 25_000,
          adjustedPrice: 25_000,
          instructorShare: 17_500,
          platformShare: 7_500,
        },
      ],
      totalAmount: 25_000,
      discountAmount: 0,
      finalAmount: 25_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_UNTRUSTED_1',
    });

    // ۱. استعلام وضعیت (inquiry) حتی وقتی NikPal وضعیت را PAID نشان دهد، هرگز خودش نهایی نمی‌کند
    jest.spyOn(nikpalService, 'getPaymentStatus').mockResolvedValue({
      paymentId: 'NP_UNTRUSTED_1',
      orderId: 'ORD-UNTRUSTED-CB-1',
      amount: 250_000,
      status: 'PAID',
      referenceId: 'REF-INQ',
      createdAt: new Date().toISOString(),
    });

    const pollRes = await request(app).get(`/payments/${payment._id}/status`);
    expect(pollRes.status).toBe(200);
    expect(pollRes.body.data.status).toBe(PaymentStatus.PENDING);

    const inqRes = await request(app).post(`/payments/${payment._id}/inquiry`);
    expect(inqRes.status).toBe(200);
    expect((await Payment.findById(payment._id))!.status).toBe(PaymentStatus.PENDING);
    expect(await Enrollment.countDocuments({ student: student._id })).toBe(0);

    // ۲. اگر مهاجم `?paymentId=NP_UNTRUSTED_1&status=PAID` بفرستد ولی verify درگاه رد کند -> هرگز SUCCESS نشود
    jest.spyOn(nikpalService, 'verifyPayment').mockRejectedValueOnce(
      new NikpalError('تراکنش پرداخت نشده است', 400, 'PAYMENT_CANCELLED', {
        operation: 'verify',
      }),
    );

    const fakeCb = await request(app)
      .get('/payments/callback')
      .query({ paymentId: 'NP_UNTRUSTED_1', status: 'PAID' });
    expect(fakeCb.status).toBe(302);
    expect(fakeCb.headers.location).toContain('/payment/failure');
    expect(fakeCb.headers.location).toContain(`paymentId=${payment._id.toString()}`);
    expect((await Payment.findById(payment._id))!.status).toBe(PaymentStatus.FAILED);
    expect(await Enrollment.countDocuments({ student: student._id })).toBe(0);
  });

  // ══════════════════ Test 7: Strict Ownership Validation (Anti-IDOR) ══════════════════
  it('[Test 7] enforces strict ownership on verify, details, polling status, and inquiry while allowing admin', async () => {
    const instructor = await createInstructor();
    const owner = await createStudent();
    const attacker = await createStudent();
    const admin = await createAdmin();
    const course = await createCourse(instructor._id, { price: 20_000 });

    const payment = await Payment.create({
      user: owner._id,
      orderNumber: 'ORD-OWNERSHIP-1',
      items: [
        {
          course: course._id,
          price: 20_000,
          adjustedPrice: 20_000,
          instructorShare: 14_000,
          platformShare: 6_000,
        },
      ],
      totalAmount: 20_000,
      discountAmount: 0,
      finalAmount: 20_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_OWNERSHIP_1',
    });

    currentUser = { _id: attacker._id, email: attacker.email, role: 'student' };

    expect(
      (await request(app).post('/payments/verify').send({ paymentId: 'NP_OWNERSHIP_1' })).status,
    ).toBe(403);
    expect((await request(app).get(`/payments/${payment._id}`)).status).toBe(403);
    expect((await request(app).get(`/payments/${payment._id}/status`)).status).toBe(403);
    expect((await request(app).post(`/payments/${payment._id}/inquiry`)).status).toBe(403);

    // ادمین دسترسی مجاز دارد
    jest.spyOn(nikpalService, 'getPaymentStatus').mockResolvedValue({
      paymentId: 'NP_OWNERSHIP_1',
      orderId: 'ORD-OWNERSHIP-1',
      amount: 200_000,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    });
    currentUser = { _id: admin._id, email: admin.email, role: 'admin' };
    expect((await request(app).get(`/payments/${payment._id}/status`)).status).toBe(200);
    expect((await request(app).post(`/payments/${payment._id}/inquiry`)).status).toBe(200);
  });

  // ══════════════════ Test 8: Untrusted Client `status: FAILED` Spoof Defense ══════════════════
  it('[Test 8] ignores spoofed client body status=FAILED on /payments/verify and trusts server-to-server NikPal verify', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 35_000 });
    currentUser = { _id: student._id, email: student.email, role: 'student' };

    const payment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-SPOOF-BODY-1',
      items: [
        {
          course: course._id,
          price: 35_000,
          adjustedPrice: 35_000,
          instructorShare: 24_500,
          platformShare: 10_500,
        },
      ],
      totalAmount: 35_000,
      discountAmount: 0,
      finalAmount: 35_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_SPOOF_BODY_1',
    });

    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValue({
      success: true,
      paymentId: 'NP_SPOOF_BODY_1',
      orderId: 'ORD-SPOOF-BODY-1',
      status: 'PAID',
      amount: 350_000,
      referenceId: 'REF-SPOOF-SAFE',
    });

    const res = await request(app)
      .post('/payments/verify')
      .send({ paymentId: 'NP_SPOOF_BODY_1', status: 'FAILED' });

    expect(res.status).toBe(200);
    const updated = await Payment.findById(payment._id);
    expect(updated!.status).toBe(PaymentStatus.SUCCESS);
    expect(await Enrollment.countDocuments({ student: student._id, course: course._id })).toBe(1);
    const refreshedInst = await User.findById(instructor._id);
    expect(refreshedInst!.wallet.balance).toBe(24_500);
  });
});
