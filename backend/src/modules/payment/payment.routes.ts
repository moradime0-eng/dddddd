import { Router, Request, Response } from 'express';
import { body, query } from 'express-validator';
import { validateRequest } from '../../shared/validation';
import { asyncHandler } from '../../shared/async-handler';
import { paymentController } from './payment.controller';

export const paymentRouter = Router();

// GET /api/v1/payment/merchants — lightweight merchant list for payment form
paymentRouter.get(
  '/merchants',
  asyncHandler((req: Request, res: Response) => paymentController.listMerchants(req, res))
);

// GET /api/v1/payment/gateways — gateways with terminals for payment form
paymentRouter.get(
  '/gateways',
  asyncHandler((req: Request, res: Response) => paymentController.listGateways(req, res))
);

// POST /api/v1/payment/request
paymentRouter.post(
  '/request',
  [
    body('merchantId').notEmpty().withMessage('شناسه پذیرنده الزامی است.'),
    body('amount').isNumeric().withMessage('مبلغ باید عدد باشد.'),
    body('callbackUrl').isURL({ require_tld: false }).withMessage('آدرس callback معتبر نیست.'),
    body('description').optional().isString(),
    body('terminalId').optional().isString().trim(),
    body('sandbox').optional().isBoolean(),
  ],
  validateRequest,
  asyncHandler((req: Request, res: Response) => paymentController.requestPayment(req, res))
);

// GET /payment/callback — public, no auth
paymentRouter.get(
  '/callback',
  [
    query('Authority').notEmpty(),
    query('Status').notEmpty(),
  ],
  validateRequest,
  (req: Request, res: Response) => paymentController.handleCallback(req, res)
);

// POST /api/v1/payment/verify
paymentRouter.post(
  '/verify',
  [
    body('authority').notEmpty().withMessage('شناسه پرداخت الزامی است.'),
  ],
  validateRequest,
  (req: Request, res: Response) => paymentController.verify(req, res)
);

// GET /api/v1/payment/transactions
paymentRouter.get(
  '/transactions',
  (req: Request, res: Response) => paymentController.list(req, res)
);

// GET /api/v1/payment/transactions/:authority
paymentRouter.get(
  '/transactions/:authority',
  (req: Request, res: Response) => paymentController.getByAuthority(req, res)
);
