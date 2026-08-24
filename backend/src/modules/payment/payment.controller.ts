import { Request, Response } from 'express';
import { sendError, sendSuccess } from '../../shared/api-response';
import { paymentService } from './payment.service';
import { appLog } from '../../platform/logging/logger';
import { getConfig } from '../../platform/config/config';

export class PaymentController {
  async requestPayment(req: Request, res: Response): Promise<Response> {
    try {
      const { merchantId, amount, callbackUrl, description, terminalId, sandbox } = req.body;
      const cfg = getConfig();
      const isDev = cfg.nodeEnv === 'development';
      appLog.info('Payment request received', { merchantId, amount, callbackUrl, terminalId, sandbox });
      const result = await paymentService.requestPayment({ merchantId, amount, callbackUrl, description, terminalId, sandbox });
      if (result.success) {
        return sendSuccess(res, 201, 'درخواست پرداخت ایجاد شد.', {
          authority: result.authority,
          paymentUrl: result.paymentUrl,
        });
      }
      appLog.warn('Payment request failed', { message: result.message, details: result.details });
      const errorDetails = isDev ? { details: result.details } : undefined;
      return sendError(res, 400, result.message ?? 'خطا در ایجاد درخواست پرداخت.', errorDetails);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Unknown error';
      const stack = err instanceof Error ? err.stack : undefined;
      appLog.error('Payment request threw exception', { error: errorMsg, stack });
      const errorDetails = process.env.NODE_ENV === 'development' ? { error: errorMsg, stack } : undefined;
      return sendError(res, 500, 'خطای داخلی سرور.', errorDetails);
    }
  }

  async handleCallback(req: Request, res: Response): Promise<Response> {
    try {
      const { Authority, Status, RefId } = req.query;
      const authority = String(Authority ?? '');
      const status = String(Status ?? '');
      const referenceNumber = RefId ? String(RefId) : undefined;

      const result = await paymentService.handleCallback({ authority, status, referenceNumber });

      if (result.success) {
        return sendSuccess(res, 200, result.message, { status: 'success' });
      }
      return sendError(res, 400, result.message);
    } catch (err) {
      return sendError(res, 500, 'خطای داخلی سرور.');
    }
  }

  async verify(req: Request, res: Response): Promise<Response> {
    try {
      const { authority } = req.body;
      const result = await paymentService.verifyPayment(authority);
      if (result.success) {
        return sendSuccess(res, 200, result.message, { transaction: result.transaction });
      }
      return sendError(res, 400, result.message);
    } catch (err) {
      return sendError(res, 500, 'خطای داخلی سرور.');
    }
  }

  async listMerchants(req: Request, res: Response): Promise<Response> {
    try {
      const merchants = await paymentService.listMerchants();
      return sendSuccess(res, 200, 'پذیرندگان دریافت شدند.', merchants);
    } catch (err) {
      return sendError(res, 500, 'خطای داخلی سرور.');
    }
  }

  async listGateways(req: Request, res: Response): Promise<Response> {
    try {
      const gateways = await paymentService.listGatewaysWithTerminals();
      return sendSuccess(res, 200, 'درگاه‌ها دریافت شدند.', gateways);
    } catch (err) {
      return sendError(res, 500, 'خطای داخلی سرور.');
    }
  }

  async list(req: Request, res: Response): Promise<Response> {
    try {
      const page = req.query.page ? Number(req.query.page) : 1;
      const pageSize = req.query.pageSize ? Number(req.query.pageSize) : 20;
      const filter: any = {};
      if (req.query.merchantId) filter.merchantId = String(req.query.merchantId);
      if (req.query.gatewayId) filter.gatewayId = String(req.query.gatewayId);
      if (req.query.terminalId) filter.terminalId = String(req.query.terminalId);
      if (req.query.status) filter.status = String(req.query.status);
      if (req.query.authority) filter.authority = String(req.query.authority);
      if (req.query.amountMin !== undefined) filter.amountMin = String(req.query.amountMin);
      if (req.query.amountMax !== undefined) filter.amountMax = String(req.query.amountMax);
      if (req.query.from) filter.from = String(req.query.from);
      if (req.query.to) filter.to = String(req.query.to);

      const data = await paymentService.list(filter, page, pageSize);
      return sendSuccess(res, 200, 'تراکنش‌ها دریافت شدند.', data);
    } catch (err) {
      return sendError(res, 500, 'خطای داخلی سرور.');
    }
  }

  async getByAuthority(req: Request, res: Response): Promise<Response> {
    try {
      const tx = await paymentService.getByAuthority(String(req.params.authority));
      if (!tx) return sendError(res, 404, 'تراکنش یافت نشد.');
      return sendSuccess(res, 200, 'تراکنش دریافت شد.', tx);
    } catch (err) {
      return sendError(res, 500, 'خطای داخلی سرور.');
    }
  }
}

export const paymentController = new PaymentController();
