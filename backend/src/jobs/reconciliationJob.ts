/**
 * NikPal reconciliation worker.
 *
 * Status is read with GET for discovery only.  Fulfillment always requires a
 * subsequent Verify call and the same atomic finalizer used by callbacks.
 * Leases prevent multiple workers in one deployment from repeatedly asking
 * the provider for the same payment at the same time.
 */

import cron from 'node-cron';
import { randomUUID } from 'crypto';
import Payment from '../models/Payment';
import { PaymentStatus } from '../types';
import { nikpalService } from '../services/nikpal.service';
import { finalizeGatewayPayment, GatewayAmountMismatchError } from '../controllers/paymentController';
import { rialMatchesToman } from '../utils/currency';

const MIN_AGE_MINUTES = 5;
const MAX_AGE_HOURS = 24;
const EXPIRE_AFTER_MINUTES = 30;
const BATCH_SIZE = 20;
const LEASE_MINUTES = 5;

function log(action: string, data: Record<string, unknown>): void {
  const parts = Object.entries(data)
    .map(([key, value]) => `${key}=${String(value).slice(0, 300)}`)
    .join(' | ');
  console.log(`[Reconciliation] ${action} | ${parts} | ${new Date().toISOString()}`);
}

function normalizeStatus(status: unknown): 'PAID' | 'FAILED' | 'CANCELED' | 'PENDING' {
  const value = typeof status === 'string' ? status.toUpperCase() : '';
  if (value === 'PAID') return 'PAID';
  if (value === 'FAILED') return 'FAILED';
  if (value === 'CANCELED' || value === 'CANCELLED') return 'CANCELED';
  return 'PENDING';
}

async function acquireLease(paymentId: unknown, now: Date) {
  const leaseId = randomUUID();
  return Payment.findOneAndUpdate(
    {
      _id: paymentId,
      status: PaymentStatus.PENDING,
      $or: [
        { reconciliationLeaseUntil: { $exists: false } },
        { reconciliationLeaseUntil: null },
        { reconciliationLeaseUntil: { $lt: now } },
      ],
    },
    {
      $set: {
        reconciliationLeaseId: leaseId,
        reconciliationLeaseUntil: new Date(now.getTime() + LEASE_MINUTES * 60 * 1000),
      },
      $inc: { reconciliationAttemptCount: 1 },
    },
    { new: true },
  );
}

async function releaseLease(paymentId: unknown, leaseId: string): Promise<void> {
  await Payment.updateOne(
    { _id: paymentId, reconciliationLeaseId: leaseId },
    { $unset: { reconciliationLeaseId: 1, reconciliationLeaseUntil: 1 } },
  );
}

async function markGatewayFinalStatus(payment: any, status: 'FAILED' | 'CANCELED', reason: string) {
  await Payment.updateOne(
    { _id: payment._id, status: PaymentStatus.PENDING },
    {
      $set: {
        status: status === 'CANCELED' ? PaymentStatus.CANCELED : PaymentStatus.FAILED,
        gatewayStatus: status,
        failureReason: reason,
      },
      $unset: { reconciliationLeaseId: 1, reconciliationLeaseUntil: 1 },
    },
  );
}

async function reconcilePayment(payment: any): Promise<void> {
  const leaseId = String(payment.reconciliationLeaseId);
  try {
    const providerPaymentId = String(payment.gatewayPaymentId || payment.gatewayAuthority || '');
    if (!providerPaymentId) {
      const ageMinutes = (Date.now() - new Date(payment.createdAt).getTime()) / 60_000;
      if (ageMinutes > MAX_AGE_HOURS * 60) {
        await Payment.updateOne(
          { _id: payment._id, status: PaymentStatus.PENDING },
          {
            $set: {
              status: PaymentStatus.EXPIRED,
              gatewayStatus: 'UNKNOWN',
              failureReason: 'نتیجه ایجاد پرداخت از درگاه دریافت نشد و مهلت بازیابی پایان یافت',
            },
            $unset: { reconciliationLeaseId: 1, reconciliationLeaseUntil: 1 },
          },
        );
        log('EXPIRED_WITHOUT_PROVIDER_ID', { paymentId: payment._id });
      } else {
        log('CREATE_OUTCOME_UNKNOWN', { paymentId: payment._id });
      }
      return;
    }

    const storedStatus = await nikpalService.getPaymentStatus(providerPaymentId);
    const expectedOrderId = String(payment.gatewayOrderId || payment.metadata?.orderId || payment.orderNumber);
    if (storedStatus.paymentId !== providerPaymentId || storedStatus.orderId !== expectedOrderId) {
      await markGatewayFinalStatus(payment, 'FAILED', 'شناسه پرداخت یا سفارش در استعلام درگاه مطابقت ندارد');
      log('ASSOCIATION_MISMATCH', { paymentId: payment._id, orderNumber: payment.orderNumber });
      return;
    }
    if (!rialMatchesToman(storedStatus.amount, payment.finalAmount)) {
      await markGatewayFinalStatus(payment, 'FAILED', 'مبلغ استعلام درگاه با سفارش مطابقت ندارد');
      log('AMOUNT_MISMATCH', { paymentId: payment._id, orderNumber: payment.orderNumber });
      return;
    }

    const storedStatusNormalized = normalizeStatus(storedStatus.status);
    if (storedStatusNormalized === 'PAID') {
      // GET status is not proof. Verify is mandatory before finalization.
      const verified = await nikpalService.verifyPayment(providerPaymentId);
      if (
        verified.paymentId !== providerPaymentId ||
        verified.orderId !== expectedOrderId ||
        !rialMatchesToman(verified.amount, payment.finalAmount)
      ) {
        await markGatewayFinalStatus(payment, 'FAILED', 'پاسخ Verify با تراکنش محلی مطابقت ندارد');
        log('VERIFY_ASSOCIATION_OR_AMOUNT_MISMATCH', { paymentId: payment._id });
        return;
      }

      const verifiedStatus = normalizeStatus(verified.status);
      if (verifiedStatus === 'PAID') {
        await finalizeGatewayPayment(payment, verified.referenceId, verified.amount);
        log('FINALIZED', { paymentId: payment._id, orderNumber: payment.orderNumber });
        return;
      }
      if (verifiedStatus === 'CANCELED' || verifiedStatus === 'FAILED') {
        await markGatewayFinalStatus(payment, verifiedStatus, `Verify status: ${verified.status}`);
      }
      return;
    }

    const ageMinutes = (Date.now() - new Date(payment.createdAt).getTime()) / 60_000;
    if (storedStatusNormalized === 'FAILED' || storedStatusNormalized === 'CANCELED') {
      await markGatewayFinalStatus(
        payment,
        storedStatusNormalized,
        `وضعیت درگاه: ${storedStatus.status}`,
      );
      log('NON_PAID_FINALIZED', { paymentId: payment._id, status: storedStatusNormalized });
    } else if (ageMinutes > MAX_AGE_HOURS * 60) {
      // Unknown/PENDING is never treated as successful.  Only after the
      // recovery horizon do we close it locally as expired.
      await Payment.updateOne(
        { _id: payment._id, status: PaymentStatus.PENDING },
        {
          $set: {
            status: PaymentStatus.EXPIRED,
            gatewayStatus: 'PENDING',
            failureReason: 'پرداخت در مهلت بازیابی از درگاه تأیید نشد',
          },
          $unset: { reconciliationLeaseId: 1, reconciliationLeaseUntil: 1 },
        },
      );
      log('EXPIRED_AFTER_RECOVERY_WINDOW', { paymentId: payment._id });
    } else if (ageMinutes > EXPIRE_AFTER_MINUTES) {
      log('STILL_PENDING', { paymentId: payment._id, gatewayStatus: storedStatus.status });
    }
  } catch (error) {
    if (error instanceof GatewayAmountMismatchError) {
      log('AMOUNT_MISMATCH_DURING_FINALIZE', { paymentId: payment._id });
      return;
    }
    log('CHECK_FAILED', {
      paymentId: payment._id,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    await releaseLease(payment._id, leaseId);
  }
}

export async function reconcilePendingPayments(): Promise<void> {
  const now = new Date();
  const minimumAge = new Date(now.getTime() - MIN_AGE_MINUTES * 60 * 1000);
  const candidates = await Payment.find({
    status: PaymentStatus.PENDING,
    paymentMethod: { $in: ['nikpal', 'wallet-topup'] },
    // Keep records older than the recovery horizon in the batch so they can
    // be closed as EXPIRED rather than becoming invisible forever.
    createdAt: { $lt: minimumAge },
    $or: [
      { reconciliationLeaseUntil: { $exists: false } },
      { reconciliationLeaseUntil: null },
      { reconciliationLeaseUntil: { $lt: now } },
    ],
  }).limit(BATCH_SIZE);

  for (const candidate of candidates) {
    const leased = await acquireLease(candidate._id, now);
    if (leased) await reconcilePayment(leased);
  }

  if (candidates.length > 0) {
    log('CYCLE_DONE', { candidates: candidates.length });
  }
}

export function startReconciliationJob(): void {
  cron.schedule('*/5 * * * *', async () => {
    try {
      await reconcilePendingPayments();
    } catch (error) {
      console.error('[Reconciliation] Job failed:', error);
    }
  });
  log('CRON_STARTED', { schedule: '*/5 * * * *', batchSize: BATCH_SIZE });
}
