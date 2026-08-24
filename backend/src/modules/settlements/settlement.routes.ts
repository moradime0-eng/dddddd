import { Router, Request, Response } from 'express';
import { body, query } from 'express-validator';
import { validateRequest } from '../../shared/validation';
import { asyncHandler } from '../../shared/async-handler';
import { settlementController } from './settlement.controller';
import { scheduler } from '../../platform/scheduler/scheduler';
import { sendSuccess } from '../../shared/api-response';

export const settlementRouter = Router();

// GET /api/v1/settlements — list settlement batches
settlementRouter.get(
  '/',
  [
    query('page').optional().isInt({ min: 1 }),
    query('pageSize').optional().isInt({ min: 1, max: 100 }),
    query('merchantId').optional().isString(),
    query('status').optional().isIn(['PREPARED', 'PROCESSING', 'SETTLED', 'FAILED', 'CANCELLED']),
    query('dateFrom').optional().isString(),
    query('dateTo').optional().isString(),
  ],
  validateRequest,
  asyncHandler((req: Request, res: Response) => settlementController.list(req, res)),
);

// GET /api/v1/settlements/summary — summary counts
settlementRouter.get(
  '/summary',
  asyncHandler((req: Request, res: Response) => settlementController.summary(req, res)),
);

// GET /api/v1/settlements/schedule — diagnostic: show registered jobs
settlementRouter.get(
  '/schedule',
  asyncHandler(async (_req: Request, res: Response) => {
    const jobs = scheduler.getRegisteredJobs();
    return sendSuccess(res, 200, 'برنامه زمان‌بندی دریافت شد.', { jobs });
  }),
);

// GET /api/v1/settlements/:id — get batch details
settlementRouter.get(
  '/:id',
  asyncHandler((req: Request, res: Response) => settlementController.getById(req, res)),
);

// POST /api/v1/settlements/run — manually trigger settlement
settlementRouter.post(
  '/run',
  asyncHandler((req: Request, res: Response) => settlementController.runNow(req, res)),
);

// POST /api/v1/settlements/:id/confirm — confirm settlement
settlementRouter.post(
  '/:id/confirm',
  [
    body('referenceNumber').optional().isString().trim(),
  ],
  validateRequest,
  asyncHandler((req: Request, res: Response) => settlementController.confirm(req, res)),
);

// POST /api/v1/settlements/:id/fail — mark as failed
settlementRouter.post(
  '/:id/fail',
  [
    body('reason').optional().isString().trim(),
  ],
  validateRequest,
  asyncHandler((req: Request, res: Response) => settlementController.fail(req, res)),
);
