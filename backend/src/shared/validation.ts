import { NextFunction, Request, Response } from 'express';
import { validationResult } from 'express-validator';
import { sendError } from './api-response';

export function validateRequest(req: Request, res: Response, next: NextFunction): void {
  const result = validationResult(req);
  if (!result.isEmpty()) {
    sendError(res, 422, 'داده‌های ارسالی معتبر نیستند.', result.array());
    return;
  }

  next();
}
