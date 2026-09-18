import { Router, Response } from 'express';
import { query, body } from 'express-validator';
import { asyncHandler } from '../../shared/async-handler';
import { validateRequest } from '../../shared/validation';
import { authGuard, merchantGuard } from '../auth/auth.middleware';
import { AuthenticatedRequest } from '../auth/auth.types';
import { TransactionModel } from '../payment/transaction.model';
import { SettlementBatchModel } from '../settlements/settlement-batch.model';
import { MerchantModel } from '../merchants/merchant.model';
import { GatewayModel, GatewayTerminalModel } from '../gateways/gateway.model';
import { merchantService } from '../merchants/merchant.service';
import { paymentService } from '../payment/payment.service';
import { getConfig } from '../../platform/config/config';
import { sendError, sendSuccess } from '../../shared/api-response';

export const merchantPortalRouter = Router();

merchantPortalRouter.use(authGuard);
merchantPortalRouter.use(merchantGuard);

merchantPortalRouter.get(
  '/dashboard',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) {
      return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');
    }

    const period = String(req.query.period || 'all');
    let dateFilter: any = {};
    const now = new Date();
    if (period === 'today') {
      const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      dateFilter = { createdAt: { $gte: startOfDay } };
    } else if (period === 'week') {
      const startOfWeek = new Date(now);
      startOfWeek.setDate(now.getDate() - 7);
      dateFilter = { createdAt: { $gte: startOfWeek } };
    } else if (period === 'month') {
      const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      dateFilter = { createdAt: { $gte: startOfMonth } };
    } else if (period === 'year') {
      const startOfYear = new Date(now.getFullYear(), 0, 1);
      dateFilter = { createdAt: { $gte: startOfYear } };
    }

    const baseMatch = { merchantId };
    const periodMatch = { ...baseMatch, ...dateFilter };

    const [
      availableForSettlementAgg,
      settledAmountAgg,
      successfulTransactions,
      failedTransactions,
      recent,
    ] = await Promise.all([
      TransactionModel.aggregate([
        { $match: { ...periodMatch, status: { $in: ['SUCCESS', 'VERIFIED'] }, settlementStatus: { $in: ['UNSETTLED', 'SETTLING'] } } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      TransactionModel.aggregate([
        { $match: { ...periodMatch, settlementStatus: 'SETTLED' } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      TransactionModel.countDocuments({ ...periodMatch, status: 'SUCCESS' }),
      TransactionModel.countDocuments({ ...periodMatch, status: { $in: ['FAILED', 'CANCELED', 'CANCELLED', 'VERIFY_FAILED', 'REQUEST_FAILED'] } }),
      TransactionModel.find(baseMatch).sort({ createdAt: -1 }).limit(10).lean(),
    ]);

    const dashboardSummary = {
      availableForSettlement: availableForSettlementAgg[0]?.total ?? 0,
      settledAmount: settledAmountAgg[0]?.total ?? 0,
      successfulTransactions: successfulTransactions ?? 0,
      failedTransactions: failedTransactions ?? 0,
    };

    return sendSuccess(res, 200, 'داشبورد پذیرنده دریافت شد.', {
      summary: dashboardSummary,
      transactions: recent,
      period,
    });
  }),
);

merchantPortalRouter.get(
  '/transactions',
  [
    query('page').optional().isInt({ min: 1 }),
    query('pageSize').optional().isInt({ min: 1, max: 100 }),
    query('status').optional().isString(),
    query('settlementStatus').optional().isString(),
    query('amountMin').optional().isFloat({ min: 0 }),
    query('amountMax').optional().isFloat({ min: 0 }),
    query('from').optional().isISO8601(),
    query('to').optional().isISO8601(),
    query('orderId').optional().isString(),
    query('paymentId').optional().isString(),
  ],
  validateRequest,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) {
      return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');
    }

    const page = Number(req.query.page ?? 1);
    const pageSize = Number(req.query.pageSize ?? 20);
    const queryFilters: any = { merchantId };

    if (req.query.status) queryFilters.status = String(req.query.status);
    if (req.query.settlementStatus) queryFilters.settlementStatus = String(req.query.settlementStatus);
    if (req.query.amountMin !== undefined) queryFilters.amount = { ...queryFilters.amount, $gte: Number(req.query.amountMin) };
    if (req.query.amountMax !== undefined) queryFilters.amount = { ...queryFilters.amount, $lte: Number(req.query.amountMax) };
    if (req.query.from || req.query.to) {
      queryFilters.createdAt = {
        ...(req.query.from ? { $gte: new Date(String(req.query.from)) } : {}),
        ...(req.query.to ? { $lte: new Date(String(req.query.to)) } : {}),
      };
    }
    if (req.query.orderId) {
      queryFilters.$or = [
        { merchantOrderId: { $regex: String(req.query.orderId), $options: 'i' } },
        { orderId: { $regex: String(req.query.orderId), $options: 'i' } },
      ];
    }
    if (req.query.paymentId) {
      queryFilters.authority = { $regex: String(req.query.paymentId), $options: 'i' };
    }

    const [items, total] = await Promise.all([
      TransactionModel.find(queryFilters).sort({ createdAt: -1 }).skip((page - 1) * pageSize).limit(pageSize).lean(),
      TransactionModel.countDocuments(queryFilters),
    ]);

    return sendSuccess(res, 200, 'تراکنش‌های پذیرنده دریافت شدند.', { items, total, page, pageSize });
  }),
);

merchantPortalRouter.get(
  '/transactions/:paymentId',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) {
      return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');
    }

    const transaction = await TransactionModel.findOne({ authority: String(req.params.paymentId), merchantId }).lean();
    if (!transaction) {
      return sendError(res, 404, 'تراکنش مورد نظر یافت نشد.');
    }

    return sendSuccess(res, 200, 'جزئیات تراکنش دریافت شد.', {
      ...transaction,
      referenceNumber: transaction.referenceNumber ?? undefined,
      gatewayTrackingCode: transaction.gatewayTrackingCode ?? undefined,
    });
  }),
);

merchantPortalRouter.get(
  '/settlements',
  [
    query('page').optional().isInt({ min: 1 }),
    query('pageSize').optional().isInt({ min: 1, max: 100 }),
    query('status').optional().isString(),
    query('dateFrom').optional().isString(),
    query('dateTo').optional().isString(),
    query('amountMin').optional().isFloat({ min: 0 }),
    query('amountMax').optional().isFloat({ min: 0 }),
  ],
  validateRequest,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) {
      return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');
    }

    const page = Number(req.query.page ?? 1);
    const pageSize = Number(req.query.pageSize ?? 20);
    const filters: any = { merchantId };
    if (req.query.status) filters.status = String(req.query.status);
    if (req.query.dateFrom || req.query.dateTo) {
      filters.businessDate = {
        ...(req.query.dateFrom ? { $gte: String(req.query.dateFrom) } : {}),
        ...(req.query.dateTo ? { $lte: String(req.query.dateTo) } : {}),
      };
    }
    if (req.query.amountMin !== undefined) filters.amount = { ...filters.amount, $gte: Number(req.query.amountMin) };
    if (req.query.amountMax !== undefined) filters.amount = { ...filters.amount, $lte: Number(req.query.amountMax) };

    const [items, total] = await Promise.all([
      SettlementBatchModel.find(filters).sort({ createdAt: -1 }).skip((page - 1) * pageSize).limit(pageSize).lean(),
      SettlementBatchModel.countDocuments(filters),
    ]);

    return sendSuccess(res, 200, 'تسویه‌های پذیرنده دریافت شدند.', { items, total, page, pageSize });
  }),
);

// CSV export helpers
function escapeCsvField(value: unknown): string {
  if (value == null) return '';
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

merchantPortalRouter.get(
  '/transactions/export',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');

    const filters: any = { merchantId };
    if (req.query.status) filters.status = String(req.query.status);
    if (req.query.settlementStatus) filters.settlementStatus = String(req.query.settlementStatus);
    if (req.query.from || req.query.to) {
      filters.createdAt = {
        ...(req.query.from ? { $gte: new Date(String(req.query.from)) } : {}),
        ...(req.query.to ? { $lte: new Date(String(req.query.to)) } : {}),
      };
    }

    const items = await TransactionModel.find(filters).sort({ createdAt: -1 }).limit(5000).lean();

    const header = 'شناسه پرداخت,شماره سفارش,مبلغ (ریال),وضعیت,وضعیت تسویه,درگاه,تاریخ ایجاد,شماره مرجع,کد پیگیری\n';
    const rows = items.map((tx) =>
      [tx.authority, tx.merchantOrderId || tx.orderId || '', tx.amount, tx.status, tx.settlementStatus, tx.gatewayId, tx.createdAt?.toISOString() || '', tx.referenceNumber || '', tx.gatewayTrackingCode || '']
        .map(escapeCsvField).join(',')
    ).join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=transactions.csv');
    res.send('\uFEFF' + header + rows);
  }),
);

merchantPortalRouter.get(
  '/settlements/export',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');

    const filters: any = { merchantId };
    if (req.query.status) filters.status = String(req.query.status);
    if (req.query.dateFrom || req.query.dateTo) {
      filters.businessDate = {
        ...(req.query.dateFrom ? { $gte: String(req.query.dateFrom) } : {}),
        ...(req.query.dateTo ? { $lte: String(req.query.dateTo) } : {}),
      };
    }

    const items = await SettlementBatchModel.find(filters).sort({ createdAt: -1 }).limit(5000).lean();

    const header = 'شناسه تسویه,تاریخ تسویه,مبلغ (ریال),تعداد تراکنش,وضعیت,تاریخ ایجاد,تاریخ انجام\n';
    const rows = items.map((s) =>
      [s._id, s.businessDate, s.amount, s.transactionCount, s.status, s.createdAt?.toISOString() || '', s.settledAt?.toISOString() || '']
        .map(escapeCsvField).join(',')
    ).join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=settlements.csv');
    res.send('\uFEFF' + header + rows);
  }),
);

merchantPortalRouter.get(
  '/settlements/:settlementId',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) {
      return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');
    }

    const settlement = await SettlementBatchModel.findOne({ _id: req.params.settlementId, merchantId }).lean();
    if (!settlement) {
      return sendError(res, 404, 'دسته تسویه مورد نظر یافت نشد.');
    }

    const relatedTransactions = await TransactionModel.find({ settlementBatchId: String(settlement._id), merchantId })
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    return sendSuccess(res, 200, 'جزئیات تسویه دریافت شد.', {
      settlement,
      transactions: relatedTransactions,
    });
  }),
);

merchantPortalRouter.get(
  '/profile',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) {
      return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');
    }

    const merchant = await MerchantModel.findOne({ merchantId, deletedAt: { $exists: false } })
      .select('-apiSecretHash -notes -metadata -createdBy -updatedBy -deletedAt')
      .lean();

    if (!merchant) {
      return sendError(res, 404, 'پذیرنده یافت نشد.');
    }

    return sendSuccess(res, 200, 'پروفایل پذیرنده دریافت شد.', { merchant });
  }),
);

merchantPortalRouter.get(
  '/settlement-account',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) {
      return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');
    }

    const merchant = await MerchantModel.findOne({ merchantId, deletedAt: { $exists: false } })
      .select('settlementIban settlementBankName settlementAccountHolder')
      .lean();

    if (!merchant) {
      return sendError(res, 404, 'پذیرنده یافت نشد.');
    }

    return sendSuccess(res, 200, 'اطلاعات حساب تسویه دریافت شد.', {
      settlementIban: merchant.settlementIban || '',
      settlementBankName: merchant.settlementBankName || '',
      settlementAccountHolder: merchant.settlementAccountHolder || '',
    });
  }),
);

merchantPortalRouter.put(
  '/settlement-account',
  [
    body('settlementIban').optional().isString().trim(),
    body('settlementBankName').optional().isString().trim(),
    body('settlementAccountHolder').optional().isString().trim(),
  ],
  validateRequest,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) {
      return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');
    }

    const merchant = await MerchantModel.findOne({ merchantId, deletedAt: { $exists: false } });
    if (!merchant) {
      return sendError(res, 404, 'پذیرنده یافت نشد.');
    }

    if (req.body.settlementIban !== undefined) merchant.settlementIban = String(req.body.settlementIban).trim();
    if (req.body.settlementBankName !== undefined) merchant.settlementBankName = String(req.body.settlementBankName).trim();
    if (req.body.settlementAccountHolder !== undefined) merchant.settlementAccountHolder = String(req.body.settlementAccountHolder).trim();

    await merchant.save();

    return sendSuccess(res, 200, 'اطلاعات حساب تسویه بروزرسانی شد.', {
      settlementIban: merchant.settlementIban || '',
      settlementBankName: merchant.settlementBankName || '',
      settlementAccountHolder: merchant.settlementAccountHolder || '',
    });
  }),
);

merchantPortalRouter.post(
  '/api-credentials',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) {
      return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');
    }

    const merchant = await MerchantModel.findOne({ merchantId, deletedAt: { $exists: false } });
    if (!merchant) {
      return sendError(res, 404, 'پذیرنده یافت نشد.');
    }

    // If already has active credentials, require confirmRegenerate flag
    if (merchant.apiKey && merchant.apiKeyActive && !req.body.confirmRegenerate) {
      return sendError(res, 409, 'کلید API فعال موجود است. برای تولید مجدد، تأیید کنید.');
    }

    const result = await merchantService.generateApiCredentials(String(merchant._id), req.user!.id);
    if (!result) {
      return sendError(res, 404, 'پذیرنده یافت نشد.');
    }

    return sendSuccess(res, 201, 'کلید دسترسی API ایجاد شد.', result);
  }),
);

merchantPortalRouter.post(
  '/payment',
  [
    body('amount').isNumeric().withMessage('مبلغ باید عدد باشد.'),
    body('callbackUrl').isURL({ require_tld: false }).withMessage('آدرس callback معتبر نیست.'),
    body('description').optional().isString(),
    body('sandbox').optional().isBoolean(),
    body('resultRedirectUrl').optional().isURL({ require_tld: false }),
  ],
  validateRequest,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const merchantId = req.user?.merchantId;
    if (!merchantId) {
      return sendError(res, 403, 'این حساب به پذیرنده‌ای مرتبط نیست.');
    }

    const merchant = await MerchantModel.findOne({ merchantId, deletedAt: { $exists: false } });
    if (!merchant) {
      return sendError(res, 404, 'پذیرنده یافت نشد.');
    }
    if (!merchant.isActive || merchant.status !== 'active') {
      return sendError(res, 403, 'پذیرنده فعال نیست.');
    }

    // Auto-select terminal (same logic as public payment)
    const merchantRefs = [merchant.merchantId, String(merchant._id)].filter(Boolean);
    let selectedTerminal: any = null;

    // 1. defaultTerminalId
    if (merchant.defaultTerminalId) {
      const t = await GatewayTerminalModel.findOne({ _id: merchant.defaultTerminalId, status: 'active', deletedAt: { $exists: false } }).lean();
      if (t) {
        const g = await GatewayModel.findOne({ _id: t.gatewayId, status: 'online', deletedAt: { $exists: false } }).lean();
        if (g) selectedTerminal = t;
      }
    }

    // 2. defaultGatewayId
    if (!selectedTerminal && merchant.defaultGatewayId) {
      const g = await GatewayModel.findOne({ _id: merchant.defaultGatewayId, status: 'online', deletedAt: { $exists: false } }).lean();
      if (g) {
        const t = await GatewayTerminalModel.findOne({ gatewayId: String(g._id), status: 'active', deletedAt: { $exists: false } }).lean();
        if (t) selectedTerminal = t;
      }
    }

    // 3. Fallback: assigned or global gateways
    if (!selectedTerminal) {
      const gateways = await GatewayModel.find({
        $or: [{ merchantAssignment: { $in: merchantRefs } }, { merchantAssignment: { $size: 0 } }],
        status: 'online',
        deletedAt: { $exists: false },
      }).sort({ priority: 1 }).lean();

      for (const gw of gateways) {
        const t = await GatewayTerminalModel.findOne({ gatewayId: String(gw._id), status: 'active', deletedAt: { $exists: false } }).lean();
        if (t) { selectedTerminal = t; break; }
      }
    }

    if (!selectedTerminal) {
      return sendError(res, 422, 'درگاه پرداخت پیش‌فرضی برای این پذیرنده تنظیم نشده است.');
    }

    const result = await paymentService.requestPayment({
      merchantId: merchant.merchantId,
      amount: Number(req.body.amount),
      callbackUrl: req.body.callbackUrl,
      resultRedirectUrl: req.body.resultRedirectUrl,
      description: req.body.description,
      terminalId: String(selectedTerminal._id),
      sandbox: req.body.sandbox === true,
    });

    if (!result.success) {
      return sendError(res, 422, result.message || 'خطا در ایجاد درخواست پرداخت.');
    }

    return sendSuccess(res, 201, 'درخواست پرداخت ایجاد شد.', {
      authority: result.authority,
      paymentUrl: result.paymentUrl,
    });
  }),
);

export default merchantPortalRouter;
