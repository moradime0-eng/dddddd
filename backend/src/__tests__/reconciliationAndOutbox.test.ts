/// <reference types="jest" />
/**
 * 🧪 تست‌های جامع فاز ۴ و ۵ — موتور آشتی چند-worker، اجاره و توکن حصارکشی (`fencingToken`),
 * تشخیص گیر کردن `VERIFIED`، بازیابی callback دیرهنگام پس از `EXPIRED`/`reconcileState='done'`,
 * و الگوی Transactional Outbox با `Notification.dedupeKey` مقاوم در برابر `E11000`.
 *
 * (پوشش تست‌های اجباری ۱۸ تا ۲۵)
 */
import './setup';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import Payment from '../models/Payment';
import Enrollment from '../models/Enrollment';
import Coupon from '../models/Coupon';
import Notification from '../models/Notification';
import NotificationOutbox from '../models/NotificationOutbox';
import User from '../models/User';
import { PaymentStatus, NotificationType } from '../types';
import { nikpalService, NikpalError } from '../services/nikpal.service';
import { callbackPayment } from '../controllers/paymentController';
import {
  claimNextPaymentForReconciliation,
  processClaimedReconciliationPayment,
  reconcilePendingPayments,
} from '../jobs/reconciliationJob';
import {
  enqueueNotificationOutbox,
  claimNextOutboxItem,
  deliverClaimedOutboxItem,
  processNotificationOutboxBatch,
} from '../services/notificationOutbox.service';
import * as socketConfig from '../config/socket';
import {
  createStudent,
  createInstructor,
  createCourse,
  createCoupon,
  createAdmin,
} from './factories';

describe('Phases 4 & 5 — Multi-Worker Reconciliation & Transactional Notification Outbox', () => {
  const app = express();
  app.use(express.json());
  app.get('/payments/callback', callbackPayment);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ══════════════════ Test 18: Multi-Worker Disjoint Claim & Zero Double Processing ══════════════════
  it('[Test 18] reconciles 6 pending PAID payments across 4 concurrent workers with zero double-processing', async () => {
    const instructor = await createInstructor();
    const course = await createCourse(instructor._id, { price: 20_000 });
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);

    const students = await Promise.all(Array.from({ length: 6 }, () => createStudent()));
    const createdPayments = await Promise.all(
      students.map((st, idx) =>
        Payment.create({
          user: st._id,
          orderNumber: `ORD-MULTI-W-${idx}`,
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
          gatewayAuthority: `NP_MULTI_${idx}`,
          createdAt: oldTime,
        }),
      ),
    );

    jest.spyOn(nikpalService, 'getPaymentStatus').mockImplementation(async (pid: string) => {
      const idx = Number(pid.replace('NP_MULTI_', ''));
      return {
        paymentId: pid,
        orderId: `ORD-MULTI-W-${idx}`,
        amount: 200_000,
        status: 'PAID',
        referenceId: `REF-MULTI-${idx}`,
        createdAt: oldTime.toISOString(),
      };
    });

    jest.spyOn(nikpalService, 'verifyPayment').mockImplementation(async (pid: string) => {
      const idx = Number(pid.replace('NP_MULTI_', ''));
      return {
        success: true,
        paymentId: pid,
        orderId: `ORD-MULTI-W-${idx}`,
        status: 'PAID',
        amount: 200_000,
        referenceId: `REF-MULTI-${idx}`,
      };
    });

    const workerRuns = await Promise.all([
      reconcilePendingPayments({ workerId: 'worker-A', batchSize: 6 }),
      reconcilePendingPayments({ workerId: 'worker-B', batchSize: 6 }),
      reconcilePendingPayments({ workerId: 'worker-C', batchSize: 6 }),
      reconcilePendingPayments({ workerId: 'worker-D', batchSize: 6 }),
    ]);

    const totalClaimed = workerRuns.reduce((s, r) => s + r.claimed, 0);
    const totalRecovered = workerRuns.reduce((s, r) => s + r.recovered, 0);
    expect(totalClaimed).toBe(6);
    expect(totalRecovered).toBe(6);

    for (const p of createdPayments) {
      const refreshed = await Payment.findById(p._id);
      expect(refreshed!.status).toBe(PaymentStatus.SUCCESS);
    }

    expect(await Enrollment.countDocuments({ course: course._id })).toBe(6);
    expect((await User.findById(instructor._id))!.wallet.balance).toBe(6 * 14_000);
  });

  // ══════════════════ Test 19: Lease Expiry & Fencing Token Protection ══════════════════
  it('[Test 19] fences out stale reconciliation worker after lease expiry when a newer worker claims the payment', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 30_000 });
    const oldTime = new Date(Date.now() - 15 * 60 * 1000);

    await Payment.create({
      user: student._id,
      orderNumber: 'ORD-FENCE-1',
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
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_FENCE_1',
      createdAt: oldTime,
    });

    const t0 = new Date();
    // Worker 1 اجاره بسیار کوتاه (۱۰ میلی‌ثانیه) می‌گیرد و متوقف می‌ماند
    const claimedByW1 = await claimNextPaymentForReconciliation({
      workerId: 'stale-worker-1',
      now: t0,
      leaseDurationMs: 10,
      minAgeMs: 60_000,
    });
    expect(claimedByW1).not.toBeNull();
    expect(claimedByW1!.reconcileFencingToken).toBe(1);

    // گذر از زمان اجاره Worker 1 -> Worker 2 رکورد را ادعا می‌کند (fencingToken = 2)
    const t1 = new Date(t0.getTime() + 500);
    const claimedByW2 = await claimNextPaymentForReconciliation({
      workerId: 'fresh-worker-2',
      now: t1,
      leaseDurationMs: 60_000,
      minAgeMs: 60_000,
    });
    expect(claimedByW2).not.toBeNull();
    expect(claimedByW2!.reconcileFencingToken).toBe(2);

    // وقتی Worker 1 قدیمی بیدار می‌شود، توکن حصارکشی `1 !== 2` مانع هرگونه تغییر آن می‌شود
    const staleOutcome = await processClaimedReconciliationPayment(claimedByW1!, { now: t1 });
    expect(staleOutcome).toBe('fencedOut');

    // Worker 2 بدون تداخل پرداخت را نهایی می‌کند
    jest.spyOn(nikpalService, 'getPaymentStatus').mockResolvedValue({
      paymentId: 'NP_FENCE_1',
      orderId: 'ORD-FENCE-1',
      amount: 300_000,
      status: 'PAID',
      referenceId: 'REF-FENCE-2',
      createdAt: oldTime.toISOString(),
    });
    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValue({
      success: true,
      paymentId: 'NP_FENCE_1',
      orderId: 'ORD-FENCE-1',
      status: 'PAID',
      amount: 300_000,
      referenceId: 'REF-FENCE-2',
    });

    const freshOutcome = await processClaimedReconciliationPayment(claimedByW2!, { now: t1 });
    expect(freshOutcome).toBe('recovered');
    expect((await Payment.findById(claimedByW2!._id))!.status).toBe(PaymentStatus.SUCCESS);
  });

  // ══════════════════ Test 20: Stuck VERIFIED Detection -> FLAGGED ══════════════════
  it('[Test 20] detects NikPal stuck intermediate VERIFIED status and escalates to FLAGGED with admin alert', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 25_000 });
    const oldTime = new Date(Date.now() - 20 * 60 * 1000);

    const p = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-STUCK-VERIFIED',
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
      gatewayAuthority: 'NP_STUCK_VER',
      createdAt: oldTime,
    });

    jest.spyOn(nikpalService, 'getPaymentStatus').mockResolvedValue({
      paymentId: 'NP_STUCK_VER',
      orderId: 'ORD-STUCK-VERIFIED',
      amount: 250_000,
      status: 'VERIFIED',
      createdAt: oldTime.toISOString(),
    });
    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValue({
      success: true,
      paymentId: 'NP_STUCK_VER',
      orderId: 'ORD-STUCK-VERIFIED',
      status: 'VERIFIED',
      amount: 250_000,
    });

    // تلاش ۱ و ۲: reschedule می‌شود و شمارنده verifiedStuckCount بالا می‌رود
    await reconcilePendingPayments({ now: new Date(Date.now() + 1_000) });
    await Payment.updateOne({ _id: p._id }, { $set: { nextReconcileAt: new Date(0) } });
    await reconcilePendingPayments({ now: new Date(Date.now() + 2_000) });
    await Payment.updateOne({ _id: p._id }, { $set: { nextReconcileAt: new Date(0) } });

    // تلاش ۳: عبور از آستانه -> قرنطینه به FLAGGED با کد GATEWAY_STUCK_VERIFIED
    const run3 = await reconcilePendingPayments({ now: new Date(Date.now() + 3_000) });
    expect(run3.flagged).toBe(1);

    const flaggedDoc = await Payment.findById(p._id);
    expect(flaggedDoc!.status).toBe(PaymentStatus.FLAGGED);
    expect(flaggedDoc!.flaggedCode).toBe('GATEWAY_STUCK_VERIFIED');
    expect(
      await NotificationOutbox.countDocuments({
        dedupeKey: `payment_flagged:${p._id.toString()}:GATEWAY_STUCK_VERIFIED`,
      }),
    ).toBe(1);
  });

  // ══════════════════ Test 21: Ambiguous Backoff, Terminal Cancel & Repeated 404 Escalation ══════════════════
  it('[Test 21] preserves PENDING on ambiguous errors, marks FAILED+releases coupon on CANCELLED, and flags repeated PAYMENT_NOT_FOUND', async () => {
    const instructor = await createInstructor();
    const student1 = await createStudent();
    const student2 = await createStudent();
    const student3 = await createStudent();
    const course = await createCourse(instructor._id, { price: 30_000 });
    const coupon = await createCoupon({ discountValue: 10, usageLimit: 1, reservedCount: 1 });
    const oldTime = new Date(Date.now() - 15 * 60 * 1000);

    // الف) تراکنش دارای خطای شبکه مبهم -> باید PENDING بماند
    const pAmbiguous = await Payment.create({
      user: student1._id,
      orderNumber: 'ORD-REC-AMB',
      items: [{ course: course._id, price: 30_000, adjustedPrice: 30_000, instructorShare: 21_000, platformShare: 9_000 }],
      totalAmount: 30_000,
      discountAmount: 0,
      finalAmount: 30_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_REC_AMB',
      createdAt: oldTime,
    });

    // ب) تراکنش لغوشده همراه با کوپن رزروشده -> FAILED قطعی + آزادسازی کوپن
    const pCancelled = await Payment.create({
      user: student2._id,
      orderNumber: 'ORD-REC-CANCEL',
      items: [{ course: course._id, price: 30_000, adjustedPrice: 27_000, instructorShare: 18_900, platformShare: 8_100 }],
      totalAmount: 30_000,
      discountAmount: 3_000,
      finalAmount: 27_000,
      coupon: coupon._id,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_REC_CANCEL',
      createdAt: oldTime,
    });
    await Coupon.findByIdAndUpdate(coupon._id, {
      $set: {
        reservedCount: 1,
        reservations: [
          {
            user: student2._id,
            payment: pCancelled._id,
            reservedAt: oldTime,
            expiresAt: new Date(Date.now() + 600_000),
          },
        ],
      },
    });

    // ج) تراکنش با ۴۰۴ تکراری (PAYMENT_NOT_FOUND در تلاش پنجم -> FLAGGED)
    const pNotFound = await Payment.create({
      user: student3._id,
      orderNumber: 'ORD-REC-404',
      items: [{ course: course._id, price: 30_000, adjustedPrice: 30_000, instructorShare: 21_000, platformShare: 9_000 }],
      totalAmount: 30_000,
      discountAmount: 0,
      finalAmount: 30_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_REC_404',
      verifyAttemptCount: 4,
      createdAt: oldTime,
    });

    jest.spyOn(nikpalService, 'getPaymentStatus').mockImplementation(async (pid: string) => {
      if (pid === 'NP_REC_AMB') {
        throw new NikpalError('خطای 502 درگاه', 502, 'AMBIGUOUS_HTTP_5XX', { operation: 'status' });
      }
      if (pid === 'NP_REC_CANCEL') {
        return {
          paymentId: 'NP_REC_CANCEL',
          orderId: 'ORD-REC-CANCEL',
          amount: 270_000,
          status: 'CANCELLED',
          createdAt: oldTime.toISOString(),
        };
      }
      throw new NikpalError('تراکنش یافت نشد', 404, 'PAYMENT_NOT_FOUND', { operation: 'status' });
    });

    const stats = await reconcilePendingPayments({ maxNotFoundAttempts: 5 });
    expect(stats.rescheduled).toBe(1);
    expect(stats.terminalFailed).toBe(1);
    expect(stats.flagged).toBe(1);

    expect((await Payment.findById(pAmbiguous._id))!.status).toBe(PaymentStatus.PENDING);
    expect((await Payment.findById(pCancelled._id))!.status).toBe(PaymentStatus.FAILED);
    expect((await Coupon.findById(coupon._id))!.reservedCount).toBe(0);
    expect((await Payment.findById(pNotFound._id))!.status).toBe(PaymentStatus.FLAGGED);
    expect((await Payment.findById(pNotFound._id))!.flaggedCode).toBe(
      'GATEWAY_PAYMENT_NOT_FOUND_REPEATED',
    );
  });

  // ══════════════════ Test 22: Late PAID Callback After EXPIRED & reconcileState='done' ══════════════════
  it('[Test 22] recovers late valid PAID callback even after reconciliation marked payment EXPIRED with reconcileState=done', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 45_000 });
    const oldTime = new Date(Date.now() - 60 * 60 * 1000); // ۱ ساعت پیش

    const p = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-LATE-AFTER-EXPIRE',
      items: [
        {
          course: course._id,
          price: 45_000,
          adjustedPrice: 45_000,
          instructorShare: 31_500,
          platformShare: 13_500,
        },
      ],
      totalAmount: 45_000,
      discountAmount: 0,
      finalAmount: 45_000,
      paymentMethod: 'nikpal',
      status: PaymentStatus.PENDING,
      gatewayAuthority: 'NP_LATE_AFTER_EXPIRE',
      createdAt: oldTime,
    });

    // مرحله ۱: آشتی استعلام می‌کند و درگاه هنوز REDIRECTED است -> پس از ۴۵ دقیقه EXPIRED می‌شود
    jest.spyOn(nikpalService, 'getPaymentStatus').mockResolvedValueOnce({
      paymentId: 'NP_LATE_AFTER_EXPIRE',
      orderId: 'ORD-LATE-AFTER-EXPIRE',
      amount: 450_000,
      status: 'REDIRECTED',
      createdAt: oldTime.toISOString(),
    });

    const recStats = await reconcilePendingPayments();
    expect(recStats.expired).toBe(1);

    const expiredDoc = await Payment.findById(p._id);
    expect(expiredDoc!.status).toBe(PaymentStatus.EXPIRED);
    expect(expiredDoc!.reconcileState).toBe('done');

    // مرحله ۲: کمی بعد، callback دیرهنگام واقعی بانک با وضعیت PAID می‌رسد!
    jest.spyOn(nikpalService, 'verifyPayment').mockResolvedValueOnce({
      success: true,
      paymentId: 'NP_LATE_AFTER_EXPIRE',
      orderId: 'ORD-LATE-AFTER-EXPIRE',
      status: 'PAID',
      amount: 450_000,
      referenceId: 'REF-LATE-RECOVERED',
    });

    const cbRes = await request(app)
      .get('/payments/callback')
      .query({ paymentId: 'NP_LATE_AFTER_EXPIRE', status: 'PAID' });

    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.location).toContain('/payment/success');

    const recoveredDoc = await Payment.findById(p._id);
    expect(recoveredDoc!.status).toBe(PaymentStatus.SUCCESS);
    expect(await Enrollment.countDocuments({ student: student._id, course: course._id })).toBe(1);
  });

  // ══════════════════ Test 23: Orphan ambiguous_create Timeout Escalation ══════════════════
  it('[Test 23] keeps recent ambiguous_create payment in backoff and escalates stale unresolved one to FLAGGED', async () => {
    const instructor = await createInstructor();
    const student = await createStudent();
    const course = await createCourse(instructor._id, { price: 20_000 });

    const orphan = await Payment.create({
      user: student._id,
      orderNumber: 'ORD-ORPHAN-TIMEOUT',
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
      gatewayState: 'ambiguous_create',
      createdAt: new Date(Date.now() - 10 * 60 * 1000), // ۱۰ دقیقه پیش
    });

    // ۱. در مهلت ۶۰ دقیقه‌ای -> reschedule می‌شود و PENDING می‌ماند
    const firstPass = await reconcilePendingPayments({ ambiguousCreateMaxAgeMs: 60 * 60 * 1000 });
    expect(firstPass.rescheduled).toBe(1);
    expect((await Payment.findById(orphan._id))!.status).toBe(PaymentStatus.PENDING);

    // ۲. پس از اتمام مهلت ۶۰ دقیقه‌ای و عدم وجود endpoint جستجو با orderId در NikPal -> قرنطینه FLAGGED
    await Payment.collection.updateOne(
      { _id: orphan._id },
      {
        $set: {
          createdAt: new Date(Date.now() - 90 * 60 * 1000),
          nextReconcileAt: new Date(0),
        },
      },
    );

    const secondPass = await reconcilePendingPayments({ ambiguousCreateMaxAgeMs: 60 * 60 * 1000 });
    expect(secondPass.flagged).toBe(1);

    const flaggedOrphan = await Payment.findById(orphan._id);
    expect(flaggedOrphan!.status).toBe(PaymentStatus.FLAGGED);
    expect(flaggedOrphan!.flaggedCode).toBe('AMBIGUOUS_CREATE_UNRESOLVED');
  });

  // ══════════════════ Test 24: Transactional Outbox + Notification.dedupeKey E11000 Recovery ══════════════════
  it('[Test 24] guarantees atomic Outbox rollback on aborted session and recovers cleanly from E11000 on Notification.dedupeKey', async () => {
    const student = await createStudent();
    await createAdmin();

    // ۱. اگر تراکنش دیتابیس abort شود، هیچ رکوردی در NotificationOutbox ذخیره نمی‌شود
    const abortSession = await mongoose.startSession();
    abortSession.startTransaction();
    await enqueueNotificationOutbox(
      {
        dedupeKey: 'aborted_tx_notif:1',
        recipient: student._id,
        type: NotificationType.PAYMENT,
        title: 'نباید ثبت شود',
        message: 'تراکنش لغو شد',
      },
      abortSession,
    );
    await abortSession.abortTransaction();
    await abortSession.endSession();
    expect(await NotificationOutbox.countDocuments({ dedupeKey: 'aborted_tx_notif:1' })).toBe(0);

    // ۲. شبیه‌سازی کرش دقیقاً بعد از درج Notification با dedupeKey و قبل از delivered شدن Outbox!
    const dedupeKey = `crash_recovery_notif:${student._id.toString()}`;
    await Notification.create({
      recipient: student._id,
      type: NotificationType.PAYMENT,
      title: 'شارژ موفق',
      message: 'قبلاً در دیتابیس درج شده بود',
      dedupeKey,
    });

    await enqueueNotificationOutbox({
      dedupeKey,
      recipient: student._id,
      type: NotificationType.PAYMENT,
      title: 'شارژ موفق',
      message: 'قبلاً در دیتابیس درج شده بود',
    });

    const roomEmitMock = jest.fn();
    jest.spyOn(socketConfig, 'getIO').mockReturnValue({
      to: jest.fn(() => ({ emit: roomEmitMock })),
    } as any);

    const drainStats = await processNotificationOutboxBatch({ limit: 10 });
    expect(drainStats.delivered).toBe(1);

    // هیچ Notification دومی ساخته نشده (دقیقاً ۱ سند در دیتابیس) و رویداد سوکت به صورت best-effort ارسال شد
    expect(await Notification.countDocuments({ dedupeKey })).toBe(1);
    const outboxDoc = await NotificationOutbox.findOne({ dedupeKey });
    expect(outboxDoc!.status).toBe('delivered');
    expect(roomEmitMock).toHaveBeenCalledWith(
      'new_notification',
      expect.objectContaining({ title: 'شارژ موفق' }),
    );
  });

  // ══════════════════ Test 25: Outbox Multi-Worker Fencing, Backoff & Dead-Letter ══════════════════
  it('[Test 25] enforces Outbox lease fencing, exponential backoff on failure, and dead-letter after maxAttempts', async () => {
    const student = await createStudent();

    // الف) حصارکشی بین دو worker Outbox پس از انقضای اجاره
    await enqueueNotificationOutbox({
      dedupeKey: 'outbox_fence_test:1',
      recipient: student._id,
      type: NotificationType.PAYMENT,
      title: 'تست حصارکشی',
      message: 'پیام یکتا',
    });

    const now0 = new Date();
    const w1Claim = await claimNextOutboxItem({ workerId: 'outbox-w1', now: now0, leaseMs: 10 });
    expect(w1Claim).not.toBeNull();
    expect(w1Claim!.fencingToken).toBe(1);

    const now1 = new Date(now0.getTime() + 200);
    const w2Claim = await claimNextOutboxItem({
      workerId: 'outbox-w2',
      now: now1,
      leaseMs: 30_000,
    });
    expect(w2Claim).not.toBeNull();
    expect(w2Claim!.fencingToken).toBe(2);

    expect(await deliverClaimedOutboxItem(w1Claim!, { now: now1 })).toBe('fenced_out');
    expect(await deliverClaimedOutboxItem(w2Claim!, { now: now1 })).toBe('delivered');
    expect(await Notification.countDocuments({ dedupeKey: 'outbox_fence_test:1' })).toBe(1);

    // ب) Backoff و انتقال به dead_letter در خطای پایدار تحویل (maxAttempts = 2)
    await enqueueNotificationOutbox({
      dedupeKey: 'outbox_dlq_test:1',
      recipient: student._id,
      type: NotificationType.PAYMENT,
      title: 'تست DLQ',
      message: 'خطای تحویل',
      maxAttempts: 2,
    });

    jest
      .spyOn(Notification, 'create')
      .mockRejectedValue(new Error('Simulated Notification DB outage'));

    // تلاش ۱ -> retried با backoff
    const run1 = await processNotificationOutboxBatch({ limit: 5, now: new Date() });
    expect(run1.retried).toBe(1);

    // جلو بردن زمان nextAttemptAt برای تلاش ۲ -> رسیدن به maxAttempts=2 -> dead_letter
    await NotificationOutbox.updateOne(
      { dedupeKey: 'outbox_dlq_test:1' },
      { $set: { nextAttemptAt: new Date(0) } },
    );
    const run2 = await processNotificationOutboxBatch({ limit: 5, now: new Date() });
    expect(run2.deadLettered).toBe(1);

    const dlqEntry = await NotificationOutbox.findOne({ dedupeKey: 'outbox_dlq_test:1' });
    expect(dlqEntry!.status).toBe('dead_letter');
    expect(dlqEntry!.lastError).toContain('Simulated Notification DB outage');
  });
});
