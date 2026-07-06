import { NextFunction, Request, Response } from 'express';
import { validationResult } from 'express-validator';
import { sendError } from './api-response';

export function validateRequest(req: Request, res: Response, next: NextFunction): void {
  const result = validationResult(req);
  if (!result.isEmpty()) {
    const errors = result.array();
    const firstMsg = errors[0]?.msg || 'داده‌های ارسالی معتبر نیستند.';
    sendError(res, 422, firstMsg, errors);
    return;
  }

  next();
}
