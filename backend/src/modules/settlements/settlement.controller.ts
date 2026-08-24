import { Request, Response } from 'express';
import { sendSuccess, sendError } from '../../shared/api-response';
import {
  runSettlementPreparation,
  confirmSettlement,
  failSettlement,
  listSettlements,
  getSettlementSummary,
} from './settlement.service';
import { SettlementBatchModel } from './settlement-batch.model';

export class SettlementController {
  async list(req: Request, res: Response): Promise<Response> {
    try {
      const page = req.query.page ? Number(req.query.page) : 1;
      const pageSize = req.query.pageSize ? Number(req.query.pageSize) : 20;
      const filter: any = {};
      if (req.query.merchantId) filter.merchantId = String(req.query.merchantId);
      if (req.query.status) filter.status = String(req.query.status);
      if (req.query.dateFrom) filter.dateFrom = String(req.query.dateFrom);
      if (req.query.dateTo) filter.dateTo = String(req.query.dateTo);
      if (req.query.amountMin !== undefined) filter.amountMin = Number(req.query.amountMin);
      if (req.query.amountMax !== undefined) filter.amountMax = Number(req.query.amountMax);

      const data = await listSettlements(filter, page, pageSize);
      return sendSuccess(res, 200, 'دسته‌های تسویه دریافت شدند.', data);
    } catch (err) {
      return sendError(res, 500, 'خطای داخلی سرور.');
    }
  }

  async getById(req: Request, res: Response): Promise<Response> {
    try {
      const batch = await SettlementBatchModel.findById(req.params.id).lean();
      if (!batch) return sendError(res, 404, 'دسته تسویه یافت نشد.');
      return sendSuccess(res, 200, 'دسته تسویه دریافت شد.', batch);
    } catch (err) {
      return sendError(res, 500, 'خطای داخلی سرور.');
    }
  }

  async summary(req: Request, res: Response): Promise<Response> {
    try {
      const data = await getSettlementSummary();
      return sendSuccess(res, 200, 'خلاصه تسویه دریافت شد.', data);
    } catch (err) {
      return sendError(res, 500, 'خطای داخلی سرور.');
    }
  }

  async runNow(req: Request, res: Response): Promise<Response> {
    try {
      const result = await runSettlementPreparation();
      if (result.skipped) {
        return sendSuccess(res, 200, 'تسویه قبلاً برای این تاریخ آماده شده است.', result);
      }
      return sendSuccess(res, 200, 'آماده‌سازی تسویه انجام شد.', result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      return sendError(res, 500, `خطا در اجرای تسویه: ${msg}`);
    }
  }

  async confirm(req: Request, res: Response): Promise<Response> {
    try {
      const { referenceNumber } = req.body as { referenceNumber?: string };
      const result = await confirmSettlement(String(req.params.id), referenceNumber);
      if (!result.success) return sendError(res, 400, result.message);
      return sendSuccess(res, 200, result.message);
    } catch (err) {
      return sendError(res, 500, 'خطای داخلی سرور.');
    }
  }

  async fail(req: Request, res: Response): Promise<Response> {
    try {
      const { reason } = req.body as { reason?: string };
      const result = await failSettlement(String(req.params.id), reason || 'عدم موفقیت تسویه');
      if (!result.success) return sendError(res, 400, result.message);
      return sendSuccess(res, 200, result.message);
    } catch (err) {
      return sendError(res, 500, 'خطای داخلی سرور.');
    }
  }
}

export const settlementController = new SettlementController();
