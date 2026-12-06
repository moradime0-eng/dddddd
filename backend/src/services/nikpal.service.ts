/**
 * Server-to-server NikPal API client.
 *
 * This is the only module that talks to api.nikpal.ir.  Controllers pass
 * trusted, server-calculated Toman amounts to `createPayment`; conversion to
 * the Rial amount required by the current NikPal merchant backend happens
 * exactly once here. The IRR policy is intentionally centralized so the
 * denomination can be changed in one adapter boundary if the authoritative
 * merchant contract differs; it must be confirmed before live enablement.
 */

import { nikpalConfig, validateNikpalUrl } from '../config/nikpal';
import { tomanToRial } from '../utils/currency';

export type NikpalStatus = 'PAID' | 'FAILED' | 'CANCELED' | 'PENDING' | string;

export interface NikpalCreatePaymentResponse {
  paymentId: string;
  orderId: string;
  paymentUrl: string;
  submittedAmount: number;
}

export interface NikpalVerifyPaymentResponse {
  paymentId: string;
  orderId: string;
  status: NikpalStatus;
  amount: number;
  referenceId?: string;
}

export interface NikpalPaymentStatusResponse {
  paymentId: string;
  orderId: string;
  amount: number;
  status: NikpalStatus;
  referenceId?: string;
  createdAt?: string;
  paidAt?: string;
}

interface NikpalEnvelope<T> {
  success?: boolean;
  data?: T;
  code?: string;
  message?: string;
  error?: { code?: string; message?: string };
  errors?: { code?: string; message?: string } | Array<{ code?: string; message?: string }>;
}

const DOCUMENTED_ERROR_CODES = new Set([
  'UNAUTHENTICATED',
  'INVALID_AMOUNT',
  'INVALID_ORDER_ID',
  'INVALID_CALLBACK_URL',
  'MERCHANT_INACTIVE',
  'NO_AVAILABLE_GATEWAY',
  'NO_DEFAULT_GATEWAY',
  'PAYMENT_CREATE_FAILED',
  'INVALID_PAYMENT_ID',
  'PAYMENT_NOT_FOUND',
  'INVALID_CALLBACK',
  'CALLBACK_FAILED',
  'PAYMENT_CANCELLED',
  'ALREADY_COMPLETED',
  'DUPLICATE_CALLBACK',
]);

const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
]);
const RETRY_DELAY_MS = 250;

export class NikpalError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly errorCode?: string,
    public readonly retryable = false,
  ) {
    super(redactSensitiveText(message));
    this.name = 'NikpalError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function isServerError(statusCode: number): boolean {
  return statusCode >= 500 && statusCode < 600;
}

function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return Boolean(
    (code && NETWORK_ERROR_CODES.has(code)) ||
      error.name === 'AbortError' ||
      error.message.toLowerCase().includes('fetch failed'),
  );
}

function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return 'network error';
  const code = (error as NodeJS.ErrnoException).code;
  if (code) return code;
  return error.name === 'AbortError' ? 'timeout' : 'network error';
}

function redactSensitiveText(value: string): string {
  let safe = value.replace(/Bearer\s+[^\s]+/gi, 'Bearer [REDACTED]');
  if (nikpalConfig.apiKey.length >= 4) {
    safe = safe.split(nikpalConfig.apiKey).join('[REDACTED]');
  }
  return safe;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function errorDetails(payload: NikpalEnvelope<unknown> | null, httpStatus: number) {
  const nestedErrors = Array.isArray(payload?.errors) ? payload?.errors[0] : payload?.errors;
  const errorCode =
    asString(payload?.code) ||
    asString(payload?.error?.code) ||
    asString(nestedErrors?.code);
  const message =
    asString(payload?.message) ||
    asString(payload?.error?.message) ||
    asString(nestedErrors?.message) ||
    `NikPal request failed with HTTP ${httpStatus}`;

  return {
    errorCode: errorCode && DOCUMENTED_ERROR_CODES.has(errorCode) ? errorCode : errorCode,
    message,
  };
}

function validatePaymentId(paymentId: string): string {
  if (typeof paymentId !== 'string' || !paymentId.trim() || paymentId.length > 256) {
    throw new NikpalError('Invalid NikPal payment ID', 400, 'INVALID_PAYMENT_ID');
  }
  if(/[\u0000-\u001f\u007f]/.test(paymentId)) {
    throw new NikpalError('Invalid NikPal payment ID', 400, 'INVALID_PAYMENT_ID');
  }
  return paymentId.trim();
}

function validateOrderId(orderId: string): string {
  if (typeof orderId !== 'string' || !orderId.trim() || orderId.length > 128) {
    throw new NikpalError('Invalid merchant order ID', 400, 'INVALID_ORDER_ID');
  }
  if (/[\u0000-\u001f\u007f]/.test(orderId)) {
    throw new NikpalError('Invalid merchant order ID', 400, 'INVALID_ORDER_ID');
  }
  return orderId.trim();
}

function validatePositiveAmount(amount: number): number {
  if (!Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0) {
    throw new NikpalError('NikPal amount must be a positive integer', 400, 'INVALID_AMOUNT');
  }
  return amount;
}

function validateCallbackUrl(callbackUrl: string): string {
  try {
    validateNikpalUrl(callbackUrl, 'callbackUrl', {
      production: nikpalConfig.isProduction,
      allowPath: true,
    });
  } catch {
    throw new NikpalError('Invalid callback URL', 400, 'INVALID_CALLBACK_URL');
  }
  return callbackUrl;
}

function validateResponseId(actual: unknown, expected: string, fieldName: string): string {
  if (typeof actual !== 'string' || !actual.trim() || actual.trim() !== expected) {
    throw new NikpalError(`NikPal response ${fieldName} does not match the request`, 502, 'INVALID_RESPONSE');
  }
  return actual.trim();
}

function validateResponseAmount(amount: unknown): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0) {
    throw new NikpalError('NikPal returned an invalid amount', 502, 'INVALID_RESPONSE');
  }
  return amount;
}

/**
 * Perform one authenticated request.  `retryable` is false for Create Payment
 * because the documented API has no idempotency request field; retrying a
 * timed-out create could create a second charge.
 */
async function requestNikpal<T>(
  path: string,
  options: { method: 'GET' | 'POST'; body?: Record<string, unknown>; retryable: boolean },
): Promise<NikpalEnvelope<T>> {
  if (!nikpalConfig.isPaymentEnabled) {
    throw new NikpalError('NikPal payments are disabled', 503, 'PAYMENT_DISABLED');
  }

  // Validate configuration at the call boundary too. This protects workers
  // and scripts that do not pass through server.ts startup validation.
  validateNikpalUrl(nikpalConfig.baseUrl, 'NIKPAL_BASE_URL', {
    production: nikpalConfig.isProduction,
    allowPath: false,
  });

  const endpoint = `${nikpalConfig.baseUrl}${path}`;
  const attempts = options.retryable ? nikpalConfig.maxRetries + 1 : 1;
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const controller = new AbortController();
    const configuredTimeout =
      (nikpalConfig as unknown as { timeoutMs?: number; timeout?: number }).timeoutMs ??
      (nikpalConfig as unknown as { timeout?: number }).timeout ??
      15_000;
    const timeoutId = setTimeout(() => controller.abort(), configuredTimeout);

    try {
      const response = await fetch(endpoint, {
        method: options.method,
        headers: {
          Authorization: `Bearer ${nikpalConfig.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });

      let payload: NikpalEnvelope<T> | null = null;
      try {
        payload = (await response.json()) as NikpalEnvelope<T>;
      } catch {
        if (response.ok) {
          throw new NikpalError('NikPal returned malformed JSON', 502, 'INVALID_RESPONSE');
        }
      }

      if (response.ok && payload?.success === true) {
        return payload;
      }

      const details = errorDetails(payload, response.status);
      if (options.retryable && isServerError(response.status) && attempt < attempts - 1) {
        await sleep(RETRY_DELAY_MS * 2 ** attempt);
        continue;
      }

      throw new NikpalError(
        details.message,
        response.status >= 400 ? response.status : 502,
        details.errorCode,
        isServerError(response.status),
      );
    } catch (error) {
      lastError = error;
      if (error instanceof NikpalError) {
        if (error.retryable && options.retryable && attempt < attempts - 1) {
          await sleep(RETRY_DELAY_MS * 2 ** attempt);
          continue;
        }
        throw error;
      }

      if (isNetworkError(error) && options.retryable && attempt < attempts - 1) {
        await sleep(RETRY_DELAY_MS * 2 ** attempt);
        continue;
      }

      if (isNetworkError(error)) {
        const code = error instanceof Error && error.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR';
        const status = code === 'TIMEOUT' ? 504 : 503;
        throw new NikpalError(
          `NikPal ${code === 'TIMEOUT' ? 'request timed out' : 'network request failed'}`,
          status,
          code,
          true,
        );
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  const description = describeNetworkError(lastError);
  throw new NikpalError(`NikPal network request failed: ${description}`, 503, 'NETWORK_ERROR', true);
}

class NikpalService {
  /**
   * POST /api/v1/payments
   *
   * Homayoon uses Toman internally.  NikPal's current merchant backend and
   * bank adapters accept Rial, so `tomanToRial` is applied once at this edge.
   */
  async createPayment(params: {
    amountToman: number;
    orderId: string;
    callbackUrl: string;
  }): Promise<NikpalCreatePaymentResponse> {
    const amountToman = validatePositiveAmount(params.amountToman);
    const orderId = validateOrderId(params.orderId);
    const callbackUrl = validateCallbackUrl(params.callbackUrl);
    const submittedAmount = tomanToRial(amountToman);

    const response = await requestNikpal<{
      paymentId: string;
      orderId: string;
      paymentUrl: string;
    }>('/api/v1/payments', {
      method: 'POST',
      body: {
        amount: submittedAmount,
        orderId,
        callbackUrl,
      },
      retryable: false,
    });

    const data = response.data;
    if (!data) {
      throw new NikpalError('NikPal returned an empty create-payment response', 502, 'INVALID_RESPONSE');
    }

    const paymentId = validateResponseId(data.paymentId, data.paymentId, 'paymentId');
    const returnedOrderId = validateResponseId(data.orderId, orderId, 'orderId');
    if (typeof data.paymentUrl !== 'string' || !data.paymentUrl.trim()) {
      throw new NikpalError('NikPal returned no payment URL', 502, 'INVALID_RESPONSE');
    }
    try {
      validateNikpalUrl(data.paymentUrl, 'paymentUrl', {
        production: nikpalConfig.isProduction,
        allowPath: true,
      });
    } catch {
      throw new NikpalError('NikPal returned an invalid payment URL', 502, 'INVALID_RESPONSE');
    }

    return {
      paymentId,
      orderId: returnedOrderId,
      paymentUrl: data.paymentUrl.trim(),
      submittedAmount,
    };
  }

  /** POST /api/v1/payments/:paymentId/verify */
  async verifyPayment(paymentId: string): Promise<NikpalVerifyPaymentResponse> {
    const requestedPaymentId = validatePaymentId(paymentId);
    const response = await requestNikpal<NikpalVerifyPaymentResponse>(
      `/api/v1/payments/${encodeURIComponent(requestedPaymentId)}/verify`,
      { method: 'POST', retryable: true },
    );
    const data = response.data;
    if (!data) {
      throw new NikpalError('NikPal returned an empty verify response', 502, 'INVALID_RESPONSE');
    }

    return {
      paymentId: validateResponseId(data.paymentId, requestedPaymentId, 'paymentId'),
      orderId: validateOrderId(data.orderId),
      status: typeof data.status === 'string' && data.status.trim() ? data.status.trim().toUpperCase() : 'PENDING',
      amount: validateResponseAmount(data.amount),
      referenceId: data.referenceId === undefined ? undefined : String(data.referenceId),
    };
  }

  /** GET /api/v1/payments/:paymentId */
  async getPaymentStatus(paymentId: string): Promise<NikpalPaymentStatusResponse> {
    const requestedPaymentId = validatePaymentId(paymentId);
    const response = await requestNikpal<NikpalPaymentStatusResponse>(
      `/api/v1/payments/${encodeURIComponent(requestedPaymentId)}`,
      { method: 'GET', retryable: true },
    );
    const data = response.data;
    if (!data) {
      throw new NikpalError('NikPal returned an empty payment-status response', 502, 'INVALID_RESPONSE');
    }

    return {
      paymentId: validateResponseId(data.paymentId, requestedPaymentId, 'paymentId'),
      orderId: validateOrderId(data.orderId),
      amount: validateResponseAmount(data.amount),
      status: typeof data.status === 'string' && data.status.trim() ? data.status.trim().toUpperCase() : 'PENDING',
      referenceId: data.referenceId === undefined ? undefined : String(data.referenceId),
      createdAt: typeof data.createdAt === 'string' ? data.createdAt : undefined,
      paidAt: typeof data.paidAt === 'string' ? data.paidAt : undefined,
    };
  }
}

export const nikpalService = new NikpalService();
export default nikpalService;
