/// <reference types="jest" />
/**
 * 🧪 تست‌های جامع فاز ۳ — نهایی‌سازی اتمیک (`finalizeGatewayPayment`)، هم‌زمانی شدید،
 * ضد شارژ مضاعف، مدیریت خرید تکراری موازی، قرنطینه مغایرت‌ها به `FLAGGED`،
 * برگشت کامل در خطای تراکنش و حسابداری بازپرداخت کامل/جزئی.
 *
 * (پوشش تست‌های اجباری ۹ تا ۱۷)
 */
import './setup';
import Payment from '../models/Payment';
import Enrollment from '../models/Enrollment';
import Course from '../models/Course';
import User from '../models/User';
import WalletTransaction from '../models/WalletTransaction';
import NotificationOutbox from '../models/NotificationOutbox';
import { PaymentStatus } from '../types';
import { tomanToRial } from '../utils/currency';
import {
  finalizeGatewayPayment,
  GatewayAmountMismatchError,
  GatewayDiscrepancyError,
} from '../controllers/paymentController';
import { refundService } from '../services/refund.service';
import {
  createStudent,
  createInstructor,
  createCourse,
  createAdmin,
} from './factories';

describe('Phase 3 — Atomic Payment Finalization, High Concurrency & Discrepancy Quarantine', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ══════════════════ Test 9: 10 Concurrent Course Finalizations ══════════════════
  it('[Test 9] guarantees exactly-once Enrollment & Instructor Share across 10 concurrent finalizeGatewayPayment calls', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 100_000 });

    const payment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-CONC-COURSE-10',
      items: [
        {
          course: course._id,
          price: 100_000,
          adjustedPrice: 100_000,
          instructorShare: 70_000,
          platformShare: 30_000,
        },
      ],
      totalAmount: 100_000,
      discountAmount: 0,
      finalAmount: 100_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_CONC_COURSE_10',
    });

    const proof = {
      success: true,
      paymentId: 'NP_CONC_COURSE_10',
      orderId: 'ORD-CONC-COURSE-10',
      status: 'PAID',
      amount: 1_000_000,
      referenceId: 'REF-CONC-10',
    };

    const results = await Promise.all(
      Array.from({ length: 10 }, () => finalizeGatewayPayment(payment._id, proof)),
    );

    // تمام ۱۰ فراخوانی بدون خطا با نتیجه نهایی موفق برمی‌گردند (۱ برنده + ۹ ایدمپوتنت)
    expect(results).toHaveLength(10);
    expect(results.filter((r) => !r.alreadyFinalized)).toHaveLength(1);
    expect(results.filter((r) => r.alreadyFinalized)).toHaveLength(9);

    expect(await Enrollment.countDocuments({ student: student._id, course: course._id })).toBe(1);
    expect(
      await WalletTransaction.countDocuments({
        user: instructor._id,
        reason: 'instructor_share',
      }),
    ).toBe(1);

    const refreshedInstructor = await User.findById(instructor._id);
    expect(refreshedInstructor!.wallet.balance).toBe(70_000);
    expect(refreshedInstructor!.instructorProfile!.totalEarnings).toBe(70_000);

    const refreshedCourse = await Course.findById(course._id);
    expect(refreshedCourse!.totalStudents).toBe(1);
    expect(refreshedCourse!.totalRevenue).toBe(70_000);
  });

  // ══════════════════ Test 10: 10 Concurrent Wallet Topup Finalizations ══════════════════
  it('[Test 10] prevents double wallet topup across 10 concurrent finalizeGatewayPayment calls', async () => {
    const student = await createStudent();

    const topupPayment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-CONC-TOPUP-10',
      items: [],
      totalAmount: 150_000,
      discountAmount: 0,
      finalAmount: 150_000,
      paymentMethod: 'wallet-topup',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_CONC_TOPUP_10',
    });

    const proof = {
      success: true,
      paymentId: 'NP_CONC_TOPUP_10',
      orderId: 'ORD-CONC-TOPUP-10',
      status: 'PAID',
      amount: 1_500_000,
      referenceId: 'REF-TOPUP-10',
    };

    await Promise.all(
      Array.from({ length: 10 }, () => finalizeGatewayPayment(topupPayment._id, proof)),
    );

    const refreshedStudent = await User.findById(student._id);
    expect(refreshedStudent!.wallet.balance).toBe(150_000);
    expect(refreshedStudent!.wallet.totalDeposited).toBe(150_000);

    const topupLedgers = await WalletTransaction.find({
      user: student._id,
      reason: 'topup',
    });
    expect(topupLedgers).toHaveLength(1);
    expect(topupLedgers[0].idempotencyKey).toBe(`topup:${topupPayment._id.toString()}`);
  });

  // ══════════════════ Test 11: Parallel Duplicate Course Purchase Credit ══════════════════
  it('[Test 11] credits student wallet instead of double-enrolling or double-paying instructor when course was concurrently purchased via another payment', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 80_000 });

    // پرداخت اول قبلاً دوره را ثبت‌نام کرده است
    const firstPayment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-FIRST-PURCHASE',
      items: [
        {
          course: course._id,
          price: 80_000,
          adjustedPrice: 80_000,
          instructorShare: 56_000,
          platformShare: 24_000,
        },
      ],
      totalAmount: 80_000,
      discountAmount: 0,
      finalAmount: 80_000,
      paymentMethod: 'wallet',
      status: PaymentStatus.SUCCESS,
    });

    await Enrollment.create({
      student: student._id,
      course: course._id,
      payment: firstPayment._id,
      pricePaid: 80_000,
    });

    // هم‌زمان پرداخت درگاهی دوم روی صفحه بانک پرداخت شده و اکنون verify می‌شود
    const secondGatewayPayment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-DUP-GATEWAY',
      items: [
        {
          course: course._id,
          price: 80_000,
          adjustedPrice: 80_000,
          instructorShare: 56_000,
          platformShare: 24_000,
        },
      ],
      totalAmount: 80_000,
      discountAmount: 0,
      finalAmount: 80_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_DUP_GW_1',
    });

    await Promise.all([
      finalizeGatewayPayment(secondGatewayPayment._id, {
        success: true,
        paymentId: 'NP_DUP_GW_1',
        orderId: 'ORD-DUP-GATEWAY',
        status: 'PAID',
        amount: 800_000,
        referenceId: 'REF-DUP-GW-1',
      }),
      finalizeGatewayPayment(secondGatewayPayment._id, {
        success: true,
        paymentId: 'NP_DUP_GW_1',
        orderId: 'ORD-DUP-GATEWAY',
        status: 'PAID',
        amount: 800_000,
        referenceId: 'REF-DUP-GW-1',
      }),
    ]);

    // ۱. ثبت‌نام تکراری ساخته نشده
    expect(await Enrollment.countDocuments({ student: student._id, course: course._id })).toBe(1);

    // ۲. مدرس دوبار سهم نگرفته
    const refreshedInstructor = await User.findById(instructor._id);
    expect(refreshedInstructor!.wallet.balance).toBe(0);

    // ۳. مبلغ ۸۰,۰۰۰ تومان دقیقاً یک‌بار به کیف پول دانشجو منتقل شده است
    const refreshedStudent = await User.findById(student._id);
    expect(refreshedStudent!.wallet.balance).toBe(80_000);
    expect(
      await WalletTransaction.countDocuments({
        user: student._id,
        reason: 'duplicate_enrollment_credit',
      }),
    ).toBe(1);
  });

  // ══════════════════ Test 12: Multi-Item Mixed Duplicate + New Enrollment ══════════════════
  it('[Test 12] handles multi-course order where Course A is already active (wallet credit) and Course B is new (enrollment + instructor share)', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const courseA = await createCourse(instructor._id, { price: 40_000 });
    const courseB = await createCourse(instructor._id, { price: 60_000 });

    const otherPayment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-MIXED-PREV',
      items: [
        {
          course: courseA._id,
          price: 40_000,
          adjustedPrice: 40_000,
          instructorShare: 28_000,
          platformShare: 12_000,
        },
      ],
      totalAmount: 40_000,
      discountAmount: 0,
      finalAmount: 40_000,
      paymentMethod: 'wallet',
      status: PaymentStatus.SUCCESS,
    });
    await Enrollment.create({
      student: student._id,
      course: courseA._id,
      payment: otherPayment._id,
      pricePaid: 40_000,
    });

    const mixedPayment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-MIXED-GW',
      items: [
        {
          course: courseA._id,
          price: 40_000,
          adjustedPrice: 40_000,
          instructorShare: 28_000,
          platformShare: 12_000,
        },
        {
          course: courseB._id,
          price: 60_000,
          adjustedPrice: 60_000,
          instructorShare: 42_000,
          platformShare: 18_000,
        },
      ],
      totalAmount: 100_000,
      discountAmount: 0,
      finalAmount: 100_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_MIXED_GW',
    });

    await finalizeGatewayPayment(mixedPayment._id, {
      success: true,
      paymentId: 'NP_MIXED_GW',
      orderId: 'ORD-MIXED-GW',
      status: 'PAID',
      amount: 1_000_000,
      referenceId: 'REF-MIXED',
    });

    expect(await Enrollment.countDocuments({ student: student._id, course: courseA._id })).toBe(1);
    expect(await Enrollment.countDocuments({ student: student._id, course: courseB._id })).toBe(1);

    // دانشجو ۴۰,۰۰۰ تومان بابت دوره تکراری A در کیف پول دریافت کرده
    expect((await User.findById(student._id))!.wallet.balance).toBe(40_000);
    // مدرس فقط ۴۲,۰۰۰ تومان سهم دوره جدید B را دریافت کرده
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(42_000);
  });

  // ══════════════════ Test 13: Discrepancy Quarantine (Amount, OrderId, PaymentId) ══════════════════
  it('[Test 13] quarantines payment as FLAGGED with persistent admin Outbox alert on amount, orderId, or paymentId mismatch', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 50_000 });

    const makePending = async (suffix: string) =>
      Payment.create({
        user: student._id,
        orderNumber: `ORD-DISC-${suffix}`,
        items: [
          {
            course: course._id,
            price: 50_000,
            adjustedPrice: 50_000,
            instructorShare: 35_000,
            platformShare: 15_000,
          },
        ],
        totalAmount: 50_000,
        discountAmount: 0,
        finalAmount: 50_000,
        paymentMethod: 'nikpal',
        status: PaymentStatus.PENDING,
        gatewayAuthority: `NP_DISC_${suffix}`,
      });

    // الف) مغایرت مبلغ
    const pAmount = await makePending('AMT');
    await expect(
      finalizeGatewayPayment(pAmount._id, {
        success: true,
        paymentId: 'NP_DISC_AMT',
        orderId: 'ORD-DISC-AMT',
        status: 'PAID',
        amount: 50_000, // ارسال اشتباه تومان به‌جای ۵۰۰,۰۰۰ ریال!
      }),
    ).rejects.toThrow(GatewayAmountMismatchError);
    expect((await Payment.findById(pAmount._id))!.status).toBe(PaymentStatus.FLAGGED);
    expect((await Payment.findById(pAmount._id))!.flaggedCode).toBe(
      'GATEWAY_DISCREPANCY_AMOUNT',
    );

    // ب) مغایرت شماره سفارش
    const pOrder = await makePending('ORD');
    await expect(
      finalizeGatewayPayment(pOrder._id, {
        success: true,
        paymentId: 'NP_DISC_ORD',
        orderId: 'ORD-TAMPERED-OTHER',
        status: 'PAID',
        amount: 500_000,
      }),
    ).rejects.toThrow(GatewayDiscrepancyError);
    expect((await Payment.findById(pOrder._id))!.flaggedCode).toBe(
      'GATEWAY_DISCREPANCY_ORDER_ID',
    );

    // ج) مغایرت شناسه پرداخت درگاه
    const pPid = await makePending('PID');
    await expect(
      finalizeGatewayPayment(pPid._id, {
        success: true,
        paymentId: 'NP_WRONG_ID',
        orderId: 'ORD-DISC-PID',
        status: 'PAID',
        amount: 500_000,
      }),
    ).rejects.toThrow(GatewayDiscrepancyError);
    expect((await Payment.findById(pPid._id))!.flaggedCode).toBe(
      'GATEWAY_DISCREPANCY_PAYMENT_ID',
    );

    // هیچ ثبت‌نامی یا واریز سهمی انجام نشده و ۳ هشدار پایدار ادمین در Outbox ثبت شده است
    expect(await Enrollment.countDocuments({ student: student._id })).toBe(0);
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(0);
    expect(await NotificationOutbox.countDocuments({ audience: 'admins' })).toBe(3);
  });

  // ══════════════════ Test 14: Contradictory FAILED(terminal) vs PAID Race ══════════════════
  it('[Test 14] quarantines payment as FLAGGED when terminal FAILED or REFUNDED contradicts gateway PAID proof', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 30_000 });

    const terminalFailed = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-RACE-TERM-FAIL',
      items: [
        {
          course: course._id,
          price: 30_000,
          adjustedPrice: 30_000,
          instructorShare: 21_000,
          platformShare: 9_000,
        },
      ],
      totalAmount: 30_000,
      discountAmount: 0,
      finalAmount: 30_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.FAILED,
      gatewayState: 'terminal_failed',
      gatewayAuthority: 'NP_TERM_FAIL_VS_PAID',
    });

    await expect(
      finalizeGatewayPayment(terminalFailed._id, {
        success: true,
        paymentId: 'NP_TERM_FAIL_VS_PAID',
        orderId: 'ORD-RACE-TERM-FAIL',
        status: 'PAID',
        amount: 300_000,
        referenceId: 'REF-CONTRADICT',
      }),
    ).rejects.toThrow(GatewayDiscrepancyError);

    const Reloaded = await Payment.findById(terminalFailed._id);
    expect(Reloaded!.status).toBe(PaymentStatus.FLAGGED);
    expect(Reloaded!.flaggedCode).toBe('CONTRADICTORY_TERMINAL_VS_PAID');
    expect(await Enrollment.countDocuments({ student: student._id })).toBe(0);
    expect(
      await NotificationOutbox.countDocuments({
        dedupeKey: `payment_flagged:${terminalFailed._id.toString()}:CONTRADICTORY_TERMINAL_VS_PAID`,
      }),
    ).toBe(1);
  });

  // ══════════════════ Test 15: Accounting Invariant Quarantine ══════════════════
  it('[Test 15] blocks finalization and quarantines as FLAGGED if order item shares violate integer accounting invariants', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 50_000 });

    const corrupted = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-CORRUPT-SHARES',
      items: [
        {
          course: course._id,
          price: 50_000,
          adjustedPrice: 50_000,
          instructorShare: 40_000,
          platformShare: 20_000, // 40k + 20k = 60k !== 50k!
        },
      ],
      totalAmount: 50_000,
      discountAmount: 0,
      finalAmount: 50_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_CORRUPT_1',
    });

    await expect(
      finalizeGatewayPayment(corrupted._id, {
        success: true,
        paymentId: 'NP_CORRUPT_1',
        orderId: 'ORD-CORRUPT-SHARES',
        status: 'PAID',
        amount: 500_000,
      }),
    ).rejects.toThrow(GatewayDiscrepancyError);

    const checked = await Payment.findById(corrupted._id);
    expect(checked!.status).toBe(PaymentStatus.FLAGGED);
    expect(checked!.flaggedCode).toBe('ACCOUNTING_INVARIANT_VIOLATION');
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(0);
  });

  // ══════════════════ Test 16: Mid-Transaction Failure Rollback & Clean Retry ══════════════════
  it('[Test 16] rolls back all financial & outbox writes on mid-transaction DB failure, keeps PENDING, and succeeds cleanly on retry', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 60_000 });

    const payment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-TX-ROLLBACK-1',
      items: [
        {
          course: course._id,
          price: 60_000,
          adjustedPrice: 60_000,
          instructorShare: 42_000,
          platformShare: 18_000,
        },
      ],
      totalAmount: 60_000,
      discountAmount: 0,
      finalAmount: 60_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_TX_ROLLBACK_1',
    });

    // ایجاد شکست شبیه‌سازی‌شده پس از ثبت Enrollment داخل تراکنش
    jest
      .spyOn(Course, 'findByIdAndUpdate')
      .mockRejectedValueOnce(new Error('Simulated transient Mongo write failure'));

    const proof = {
      success: true,
      paymentId: 'NP_TX_ROLLBACK_1',
      orderId: 'ORD-TX-ROLLBACK-1',
      status: 'PAID',
      amount: tomanToRial(60_000),
      referenceId: 'REF-TX-RB',
    };

    await expect(finalizeGatewayPayment(payment._id, proof)).rejects.toThrow(
      'Simulated transient Mongo write failure',
    );

    // بررسی Rollback کامل و عدم تبدیل به FAILED
    const afterFail = await Payment.findById(payment._id);
    expect(afterFail!.status).toBe(PaymentStatus.PENDING);
    expect(afterFail!.finalizingToken).toBeUndefined();
    expect(await Enrollment.countDocuments({ student: student._id })).toBe(0);
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(0);
    expect(await NotificationOutbox.countDocuments({})).toBe(0);

    // تلاش مجدد پس از رفع خطا -> موفقیت کامل بدون داده تکراری
    jest.restoreAllMocks();
    const retryRes = await finalizeGatewayPayment(payment._id, proof);
    expect(retryRes.payment.status).toBe(PaymentStatus.SUCCESS);
    expect(await Enrollment.countDocuments({ student: student._id, course: course._id })).toBe(1);
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(42_000);
  });

  // ══════════════════ Test 17: Partial Refund + Full Refund + Re-Purchase ══════════════════
  it('[Test 17] maintains exact item-level partial refund accounting and allows clean re-purchase after soft-refund', async () => {
    const admin = await createAdmin();
    const instructor = await createInstructor({
      wallet: { balance: 70_000, totalDeposited: 70_000, totalWithdrawn: 0, totalSpent: 0 },
      totalEarnings: 70_000,
    });
    const student = await createStudent({
      wallet: { balance: 0, totalDeposited: 100_000, totalWithdrawn: 0, totalSpent: 100_000 },
    });
    const course1 = await createCourse(instructor._id, {
      price: 40_000,
      totalStudents: 1,
      totalRevenue: 28_000,
    });
    const course2 = await createCourse(instructor._id, {
      price: 60_000,
      totalStudents: 1,
      totalRevenue: 42_000,
    });

    const walletOrder = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-PARTIAL-REFUND-1',
      items: [
        {
          course: course1._id,
          price: 40_000,
          adjustedPrice: 40_000,
          instructorShare: 28_000,
          platformShare: 12_000,
        },
        {
          course: course2._id,
          price: 60_000,
          adjustedPrice: 60_000,
          instructorShare: 42_000,
          platformShare: 18_000,
        },
      ],
      totalAmount: 100_000,
      discountAmount: 0,
      finalAmount: 100_000,
      paymentMethod: 'wallet',
      status: PaymentStatus.SUCCESS,
      paidAt: new Date(),
      verifiedAt: new Date(),
    });

    await Enrollment.create([
      { student: student._id, course: course1._id, payment: walletOrder._id, pricePaid: 40_000 },
      { student: student._id, course: course2._id, payment: walletOrder._id, pricePaid: 60_000 },
    ]);

    // ۱. بازپرداخت جزئی فقط برای course1
    const partialRes = await refundService.processRefund(
      walletOrder._id.toString(),
      admin._id.toString(),
      'انصراف فقط از دوره اول',
      { courseIds: [course1._id.toString()] },
    );
    expect(partialRes.isPartialRefund).toBe(true);
    expect(partialRes.refundedAmount).toBe(40_000);

    // سفارش همچنان SUCCESS است تا دوره دوم فعال بماند
    expect((await Payment.findById(walletOrder._id))!.status).toBe(PaymentStatus.SUCCESS);
    expect((await Enrollment.findOne({ student: student._id, course: course1._id }))!.isRefunded).toBe(true);
    expect((await Enrollment.findOne({ student: student._id, course: course2._id }))!.isRefunded).toBe(false);
    expect((await User.findById(student._id))!.wallet.balance).toBe(40_000);
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(42_000);

    // ۲. خرید مجدد دوره بازپرداخت‌شده (course1) از درگاه -> فعال‌سازی مجدد بدون خطای یکتایی Enrollment
    const repurchasePayment = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-REPURCHASE-1',
      items: [
        {
          course: course1._id,
          price: 40_000,
          adjustedPrice: 40_000,
          instructorShare: 28_000,
          platformShare: 12_000,
        },
      ],
      totalAmount: 40_000,
      discountAmount: 0,
      finalAmount: 40_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_REPURCHASE_1',
    });

    await finalizeGatewayPayment(repurchasePayment._id, {
      success: true,
      paymentId: 'NP_REPURCHASE_1',
      orderId: 'ORD-REPURCHASE-1',
      status: 'PAID',
      amount: 400_000,
      referenceId: 'REF-REPURCHASE',
    });

    const reactivated = await Enrollment.findOne({ student: student._id, course: course1._id });
    expect(reactivated!.isRefunded).toBe(false);
    expect(String(reactivated!.payment)).toBe(repurchasePayment._id.toString());
  });
});
