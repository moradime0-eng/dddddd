import { createHash } from 'crypto';
import { Request } from 'express';
import { ApiError } from './ApiError';

/**
 * Return a stable, bounded key for one payment-intent request.
 *
 * An explicit Idempotency-Key header is preferred.  When a client does not
 * send one, the trusted server-calculated request fingerprint still coalesces
 * browser retries for the same user/order.  User identity is included so a
 * key copied between accounts cannot address another user's payment.
 */
export function buildPaymentRequestFingerprint(
  userId: string,
  payload: Record<string, unknown>,
): string {
  const canonical = JSON.stringify({
    userId,
    ...payload,
  });
  return `fingerprint:${createHash('sha256').update(canonical).digest('hex')}`;
}

export function buildPaymentIdempotencyKey(
  req: Request,
  userId: string,
  payload: Record<string, unknown>,
): string {
  const header = req.get('Idempotency-Key')?.trim();
  if (header) {
    if (!/^[A-Za-z0-9._:-]{8,200}$/.test(header)) {
      throw ApiError.badRequest('Idempotency-Key must contain 8-200 safe characters');
    }
    return `header:${userId}:${header}`;
  }

  return buildPaymentRequestFingerprint(userId, payload);
}

export function isDuplicateKeyError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 11000,
  );
}
