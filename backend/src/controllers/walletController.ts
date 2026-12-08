/**
 * 👛 کنترلر کیف پول (کاربر عادی)
 *
 * GET  /api/v1/wallet              → خلاصه (موجودی + ۵ تراکنش آخر)
 * GET  /api/v1/wallet/transactions → صورت حساب (صفحه‌بندی + فیلتر type/reason)
 * POST /api/v1/wallet/topup        → شارژ از درگاه NikPal (paymentMethod='wallet-topup')
 * POST /api/v1/wallet/withdraw     → درخواست برداشت (کسر رزروی + ساخت درخواست در یک تراکنش)
 *
 * ⚠️ هر تغییر موجودی از طریق `walletService` انجام می‌شود و در دفتر کل
 * (WalletTransaction) ثبت می‌گردد — هیچ `$inc` مستقیمی در این فایل نیست.
 */

import { Request, Response } from 'express';
import mongoose from 'mongoose';
import Payment from '../models/Payment';
import WithdrawalRequest from '../models/WithdrawalRequest';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import { asyncHandler } from '../middlewares/asyncHandler';
import { PaymentStatus } from '../types';
import { walletService, InsufficientBalanceError } from '../services/wallet.service';
import {
  nikpalService,
  NikpalError,
  sanitizeStringForLog,
  validateNikpalPaymentUrl,
} from '../services/nikpal.service';
import { nikpalConfig } from '../config/nikpal';
import {
  generateOrderNumber,
  markGatewayPaymentTerminalFailed,
  paymentLog,
  quarantinePaymentAsFlagged,
  toGatewayAmountRialOrBadRequest,
} from './paymentController';

// ==================== Constants ====================
/** حداقل مبلغ شارژ: ۱۰,۰۰۰ تومان */
const MIN_TOPUP_AMOUNT = 10_000;
/** سقف مبلغ شارژ تکی: ۱۰۰,۰۰۰,۰۰۰ تومان (هماهنگ با سقف ۱ میلیارد ریال درگاه) */
const MAX_TOPUP_AMOUNT = 100_000_000;
/** حداقل مبلغ برداشت: ۵۰,۰۰۰ تومان (همچنین در اسکیما min: 50000) */
const MIN_WITHDRAWAL_AMOUNT = 50_000;
/** حداکثر درخواست برداشت در هر روز برای هر کاربر */
const MAX_WITHDRAWALS_PER_DAY = 5;
/** حداکثر درخواست برداشتِ همزمان در صف بررسی */
const MAX_PENDING_WITHDRAWALS = 3;
/** پنجره‌ی همزمانی: شارژ در انتظارِ جدید (دقیقه) */
const TOPUP_WINDOW_MINUTES = 15;

// ==================== 1. GET /wallet — خلاصه ====================
export const getWalletSummary = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();

  const summary = await walletService.getSummary(req.user._id);
  return ApiResponse.success(res, summary, 'خلاصه‌ی کیف پول');
});

// ==================== 2. GET /wallet/transactions — صورت حساب ====================
export const getWalletTransactions = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();

  const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
  const type = req.query.type as string | undefined;
  const reason = req.query.reason as string | undefined;

  if (type && !['credit', 'debit'].includes(type)) {
    throw ApiError.badRequest('فیلتر type فقط credit یا debit است');
  }

  const result = await walletService.getTransactions(req.user._id, page, limit, {
    type,
    reason,
  });
  return ApiResponse.paginated(
    res,
    result.transactions,
    page,
    limit,
    result.pagination.total,
    'صورت حساب کیف پول',
  );
});

// ==================== 3. POST /wallet/topup — شارژ از درگاه ====================
export const topupWallet = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();
  if (!nikpalConfig.isPaymentEnabled) {
    return ApiResponse.error(res, 'سیستم پرداخت موقتاً غیرفعال است', 503);
  }

  const userId = req.user._id;
  const amount = Number(req.body.amount);
  if (
    !Number.isSafeInteger(amount) ||
    amount < MIN_TOPUP_AMOUNT ||
    amount > MAX_TOPUP_AMOUNT
  ) {
    throw ApiError.badRequest(
      'مبلغ شارژ باید عدد صحیح بین ۱۰,۰۰۰ تا ۱۰۰,۰۰۰,۰۰۰ تومان باشد',
    );
  }

  const expectedAmountRial = toGatewayAmountRialOrBadRequest(amount);
  const activeIntentKey = `${userId.toString()}:wallet-topup`;
  const headerIdempotencyKey = req.headers['idempotency-key'];
  const rawIdempotencyKey =
    (typeof headerIdempotencyKey === 'string' && headerIdempotencyKey.trim()) ||
    (typeof req.body?.idempotencyKey === 'string' && req.body.idempotencyKey.trim()) ||
    undefined;
  const scopedIdempotencyKey = rawIdempotencyKey
    ? `${userId.toString()}:topup:${rawIdempotencyKey}`
    : undefined;

  if (scopedIdempotencyKey) {
    const existingByIdem = await Payment.findOne({
      user: userId,
      idempotencyKey: scopedIdempotencyKey,
    });
    if (existingByIdem) {
      if (existingByIdem.gatewayState === 'ambiguous_create') {
        throw ApiError.conflict(
          'وضعیت درخواست شارژ قبلی در درگاه در حال بررسی است؛ لطفاً چند لحظه صبر کنید',
        );
      }
      if (
        existingByIdem.status === PaymentStatus.PENDING &&
        existingByIdem.gatewayAuthority
      ) {
        return ApiResponse.success(
          res,
          {
            paymentId: existingByIdem._id,
            orderNumber: existingByIdem.orderNumber,
            finalAmount: existingByIdem.finalAmount,
            gatewayUrl:
              existingByIdem.gatewayUrl ||
              nikpalService.getPaymentUrl(existingByIdem.gatewayAuthority),
          },
          'شما قبلاً درخواست شارژ داشته‌اید',
        );
      }
    }
  }

  const windowStart = new Date(Date.now() - TOPUP_WINDOW_MINUTES * 60 * 1000);
  await Payment.updateMany(
    {
      activeIntentKey,
      createdAt: { $lt: windowStart },
      gatewayState: { $ne: 'ambiguous_create' },
    },
    { $unset: { activeIntentKey: 1 } },
  );

  const existingPending = await Payment.findOne({
    user: userId,
    status: PaymentStatus.PENDING,
    paymentMethod: 'wallet-topup',
    $or: [{ activeIntentKey }, { createdAt: { $gte: windowStart } }],
  }).sort({ createdAt: -1 });

  if (existingPending) {
    if (
      existingPending.gatewayState === 'ambiguous_create' ||
      existingPending.gatewayState === 'initiating'
    ) {
      throw ApiError.conflict(
        'یک درخواست شارژ در حال ثبت در درگاه است و وضعیت آن هنوز مشخص نشده است؛ لطفاً چند لحظه صبر کنید',
      );
    }

    if (existingPending.gatewayAuthority && existingPending.finalAmount === amount) {
      paymentLog('TOPUP_CONCURRENT_RETURNED', {
        userId: userId.toString(),
        paymentId: existingPending._id.toString(),
        amount: existingPending.finalAmount,
      });
      return ApiResponse.success(
        res,
        {
          paymentId: existingPending._id,
          orderNumber: existingPending.orderNumber,
          finalAmount: existingPending.finalAmount,
          gatewayUrl:
            existingPending.gatewayUrl ||
            nikpalService.getPaymentUrl(existingPending.gatewayAuthority),
        },
        'شما قبلاً درخواست شارژ داشته‌اید',
      );
    }

    // اگر کاربر مبلغ متفاوتی درخواست داده است، رکورد قبلی را PENDING نگه دار تا آشتی در صورت پرداخت آن را بازیابی کند،
    // فقط قفل activeIntentKey را بردار تا مبلغ جدید ثبت شود.
    if (existingPending.activeIntentKey === activeIntentKey) {
      await Payment.updateOne(
        { _id: existingPending._id, gatewayState: 'redirect_ready' },
        { $unset: { activeIntentKey: 1 } },
      );
    }
  }

  let payment;
  try {
    payment = await Payment.create({
      user: userId,
      orderNumber: generateOrderNumber(),
      items: [],
      totalAmount: amount,
      discountAmount: 0,
      finalAmount: amount,
      gatewayAmountRial: expectedAmountRial,
      paymentMethod: 'wallet-topup',
      status: PaymentStatus.PENDING,
      gatewayState: 'initiating',
      reconcileState: 'idle',
      activeIntentKey,
      idempotencyKey: scopedIdempotencyKey,
      metadata: { email: req.user.email },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      throw ApiError.conflict('یک درخواست شارژ فعال هم‌زمان در حال پردازش است');
    }
    throw err;
  }

  try {
    const nikpalResult = await nikpalService.createPayment({
      amountToman: payment.finalAmount,
      orderId: payment.orderNumber,
      callbackUrl: nikpalConfig.callbackUrl,
    });

    const safePaymentUrl = validateNikpalPaymentUrl(nikpalResult.paymentUrl);

    const collision = await Payment.findOne({
      _id: { $ne: payment._id },
      gatewayAuthority: nikpalResult.paymentId,
    });
    if (collision) {
      await quarantinePaymentAsFlagged(payment._id, {
        flaggedCode: 'GATEWAY_AUTHORITY_COLLISION',
        flaggedReason: `شناسه درگاه تکراری (${nikpalResult.paymentId}) در شارژ کیف پول دریافت شد`,
        flaggedDetails: {
          gatewayAuthority: nikpalResult.paymentId,
          existingPaymentId: collision._id.toString(),
        },
      });
      return ApiResponse.error(res, 'پاسخ ناسازگار از درگاه پرداخت دریافت شد', 502);
    }

    payment.gatewayAuthority = nikpalResult.paymentId;
    payment.gatewayUrl = safePaymentUrl;
    payment.gatewayAmountRial = nikpalResult.amountRial ?? expectedAmountRial;
    payment.gatewayState = 'redirect_ready';
    payment.nextReconcileAt = new Date(Date.now() + 5 * 60 * 1000);
    await payment.save();

    paymentLog('TOPUP_REQUEST_SUCCESS', {
      userId: userId.toString(),
      amount,
      paymentId: payment._id.toString(),
      gatewayPaymentId: nikpalResult.paymentId,
    });

    return ApiResponse.success(
      res,
      {
        paymentId: payment._id,
        orderNumber: payment.orderNumber,
        finalAmount: payment.finalAmount,
        gatewayUrl: safePaymentUrl,
      },
      'درخواست شارژ ایجاد شد',
      201,
    );
  } catch (error: any) {
    const isDefiniteRejection =
      error instanceof NikpalError &&
      (!error.isAmbiguous || error.statusCode === 401 || error.statusCode === 403);

    if (isDefiniteRejection) {
      await markGatewayPaymentTerminalFailed(
        payment._id,
        `${error.message}${error.errorCode ? ` (کد: ${error.errorCode})` : ''}`,
      );

      paymentLog('TOPUP_REQUEST_REJECTED', {
        userId: userId.toString(),
        amount,
        paymentId: payment._id.toString(),
        code: error.errorCode,
      });

      const clientStatus =
        error.statusCode === 401 || error.statusCode === 403 ? 502 : error.statusCode;
      return ApiResponse.error(res, error.message, clientStatus);
    }

    // ⚠️ خطای مبهم (timeout / قطع شبکه / 5xx): هرگز FAILED نکن و هرگز retry کورکورانه نزن
    payment.gatewayState = 'ambiguous_create';
    payment.lastVerifyError = sanitizeStringForLog(
      error instanceof Error ? error.message : 'وضعیت نامشخص در ایجاد درخواست شارژ',
    );
    payment.nextReconcileAt = new Date(Date.now() + 5 * 60 * 1000);
    await payment.save();

    paymentLog('TOPUP_REQUEST_AMBIGUOUS', {
      userId: userId.toString(),
      amount,
      paymentId: payment._id.toString(),
      code: error instanceof NikpalError ? error.errorCode : 'AMBIGUOUS_CREATE',
    });

    return ApiResponse.error(
      res,
      'ارتباط با درگاه پرداخت دچار وقفه شد و وضعیت درخواست شارژ در حال بررسی است',
      504,
    );
  }
});

// ==================== 4. POST /wallet/withdraw — درخواست برداشت ====================
export const requestWithdrawal = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw ApiError.unauthorized();
  const userId = req.user._id;

  const amount = Number(req.body?.amount);
  const bankInfo = req.body?.bankInfo;

  if (!Number.isFinite(amount) || !Number.isInteger(amount) || amount < MIN_WITHDRAWAL_AMOUNT) {
    throw ApiError.badRequest('حداقل مبلغ برداشت ۵۰,۰۰۰ تومان است');
  }
  if (!bankInfo || typeof bankInfo !== 'object') {
    throw ApiError.badRequest('اطلاعات حساب بانکی (bankInfo) الزامی است');
  }
  if (!bankInfo.accountHolder || String(bankInfo.accountHolder).trim().length < 3) {
    throw ApiError.badRequest('نام صاحب حساب باید حداقل ۳ کاراکتر باشد');
  }
  if (bankInfo.shebaNumber && !/^IR\d{24}$/.test(String(bankInfo.shebaNumber))) {
    throw ApiError.badRequest('شماره شبا باید با IR شروع شود و ۲۴ رقم داشته باشد');
  }
  if (bankInfo.cardNumber && !/^\d{16}$/.test(String(bankInfo.cardNumber))) {
    throw ApiError.badRequest('شماره کارت باید ۱۶ رقم باشد');
  }

  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const todayCount = await WithdrawalRequest.countDocuments({
    user: userId,
    createdAt: { $gte: startOfDay },
  });
  if (todayCount >= MAX_WITHDRAWALS_PER_DAY) {
    throw new ApiError(
      429,
      `سقف ${MAX_WITHDRAWALS_PER_DAY} درخواست برداشت در روز رعایت شده است؛ فردا دوباره تلاش کنید`,
    );
  }

  const pendingCount = await WithdrawalRequest.countDocuments({
    user: userId,
    status: 'pending',
  });
  if (pendingCount >= MAX_PENDING_WITHDRAWALS) {
    throw ApiError.badRequest(
      `حداکثر ${MAX_PENDING_WITHDRAWALS} درخواست برداشت در انتظار بررسی مجاز است`,
    );
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      try {
        await walletService.debit(userId, amount, {
          reason: 'withdrawal',
          description: 'رزرو مبلغ برداشت',
          session,
        });
      } catch (err) {
        if (err instanceof InsufficientBalanceError) {
          throw ApiError.badRequest('موجودی کیف پول کافی نیست');
        }
        throw err;
      }

      await WithdrawalRequest.create(
        [
          {
            user: userId,
            amount,
            bankInfo: {
              shebaNumber: bankInfo.shebaNumber || undefined,
              cardNumber: bankInfo.cardNumber || undefined,
              accountHolder: String(bankInfo.accountHolder).trim(),
            },
          },
        ],
        { session },
      );
    });

    paymentLog('WITHDRAWAL_REQUESTED', { userId: userId.toString(), amount });
    return ApiResponse.created(res, { amount }, 'درخواست برداشت ثبت شد');
  } finally {
    await session.endSession();
  }
});
