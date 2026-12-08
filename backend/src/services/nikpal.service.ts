/**
 * 🔌 سرویس ارتباط بک‌اند با درگاه پرداخت NikPal
 *
 * منطبق با مستندات و سورس واقعی NikPal (`nikpal-audit`):
 *  - POST /api/v1/payments              (ایجاد پرداخت — بدون blind retry در timeout)
 *  - POST /api/v1/payments/:id/verify   (تنها مرجع قطعی تأیید نهایی سرور-به-سرور)
 *  - GET  /api/v1/payments/:id          (استعلام وضعیت ذخیره‌شده — به‌تنهایی مجوز تحویل نیست)
 *
 * اصول امنیتی:
 *  - کلید API فقط در هدر `Authorization: Bearer <API_KEY>` از بک‌اند ارسال می‌شود
 *    و هرگز در لاگ، خطا یا پاسخ فرانت‌اند افشا نمی‌شود.
 *  - تبدیل تومان به ریال فقط یک بار و فقط در `createPayment` انجام می‌شود.
 *  - آدرس `paymentUrl` بازگشتی درگاه در برابر Open Redirect اعتبارسنجی می‌شود.
 */

import { nikpalConfig } from '../config/nikpal';
import { toGatewayAmountRial } from '../utils/currency';

// ==================== Known Error Codes (Docs + Real Source) ====================

export const NIKPAL_DOCUMENTED_ERROR_CODES = [
  // Create Payment
  'INVALID_AMOUNT',
  'INVALID_ORDER_ID',
  'INVALID_CALLBACK_URL',
  'MERCHANT_INACTIVE',
  'NO_AVAILABLE_GATEWAY',
  'NO_DEFAULT_GATEWAY',
  'PAYMENT_CREATE_FAILED',
  // Auth (Note: merchant-api.middleware.ts returns HTTP 401 without errors.code; normalized here)
  'UNAUTHENTICATED',
  // Callback / Verify / Status
  'INVALID_PAYMENT_ID',
  'PAYMENT_NOT_FOUND',
  'INVALID_CALLBACK',
  'CALLBACK_FAILED',
  'PAYMENT_CANCELLED',
  'ALREADY_COMPLETED',
  'DUPLICATE_CALLBACK',
  // Internal
  'APPLICATION_ERROR',
] as const;

export type NikpalGatewayErrorCode =
  | (typeof NIKPAL_DOCUMENTED_ERROR_CODES)[number]
  | 'PAYMENT_DISABLED'
  | 'AMBIGUOUS_TIMEOUT'
  | 'AMBIGUOUS_NETWORK'
  | 'AMBIGUOUS_HTTP_5XX'
  | 'MALFORMED_RESPONSE'
  | 'UNSAFE_REDIRECT_URL'
  | string;

// ==================== Response & Envelope Types ====================

export interface NikpalCreatePaymentResponse {
  paymentId: string;
  orderId: string;
  paymentUrl: string;
  /** مبلغ ریالی دقیق ارسال‌شده به درگاه (برای ثبت ممیزی در سند Payment) */
  amountRial: number;
}

export interface NikpalVerifyPaymentResponse {
  success: true;
  paymentId: string;
  orderId: string;
  status: string; // PAID | FAILED | VERIFIED | CANCELLED | ...
  amount: number; // ریال (IRR)
  referenceId?: string;
}

export interface NikpalPaymentStatusResponse {
  paymentId: string;
  orderId: string;
  amount: number; // ریال (IRR)
  status: string; // PAID | FAILED | PENDING | REDIRECTED | VERIFIED | CANCELLED | EXPIRED
  referenceId?: string;
  createdAt: string;
  paidAt?: string;
}

interface NikpalEnvelope<T> {
  success: boolean;
  data?: T;
  code?: string;
  message?: string;
  error?: { code?: string; message?: string };
  errors?: { code?: string; message?: string };
}

export interface NikpalErrorOptions {
  isAmbiguous?: boolean;
  isTerminalFailure?: boolean;
  operation?: 'create' | 'verify' | 'status';
}

// ==================== Custom Error Class ====================

/**
 * خطای استاندارد درگاه نیک‌پال با تفکیک صریح «خطای مبهم» از «رد قطعی».
 */
export class NikpalError extends Error {
  public readonly isAmbiguous: boolean;
  public readonly isTerminalFailure: boolean;
  public readonly operation?: 'create' | 'verify' | 'status';

  constructor(
    message: string,
    public statusCode: number,
    public errorCode?: NikpalGatewayErrorCode,
    options?: NikpalErrorOptions,
  ) {
    super(sanitizeStringForLog(message));
    this.name = 'NikpalError';
    this.operation = options?.operation;

    const computed = classifyNikpalError(statusCode, errorCode, options);
    this.isAmbiguous = computed.isAmbiguous;
    this.isTerminalFailure = computed.isTerminalFailure;
  }
}

/** کدهایی که حتی با HTTP 4xx در مرحله verify/status قطعی نیستند و نباید تراکنش را FAILED کنند */
const NON_TERMINAL_VERIFY_CODES = new Set<string>([
  'UNAUTHENTICATED', // کلید API اشتباه/منقضی در همایون — ممکن است پول کاربر در بانک کسر شده باشد
  'UNAUTHORIZED',
  'FORBIDDEN',
  'MERCHANT_INACTIVE', // غیرفعال شدن پذیرنده بعد از ایجاد پرداخت — وضعیت تراکنش مبهم است
  'PAYMENT_NOT_FOUND', // در NikPal هم به معنای نبود تراکنش و هم کلید API پذیرنده اشتباه است
  'DUPLICATE_CALLBACK', // یک درخواست verify همزمان در حال اجراست (409)
  'ALREADY_COMPLETED', // تراکنش قبلاً تکمیل شده است — باید استعلام/نهایی شود نه FAILED
  'APPLICATION_ERROR',
  'AMBIGUOUS_TIMEOUT',
  'AMBIGUOUS_NETWORK',
  'AMBIGUOUS_HTTP_5XX',
  'MALFORMED_RESPONSE',
  'UNSAFE_REDIRECT_URL',
  'NETWORK_ERROR',
]);

/** کدهایی که در مرحله create قطعاً پیش از ثبت موفق درگاه رخ داده‌اند */
const DEFINITE_CREATE_REJECTION_CODES = new Set<string>([
  'INVALID_AMOUNT',
  'INVALID_ORDER_ID',
  'INVALID_CALLBACK_URL',
  'MERCHANT_INACTIVE',
  'NO_AVAILABLE_GATEWAY',
  'NO_DEFAULT_GATEWAY',
  'PAYMENT_CREATE_FAILED',
  'UNAUTHENTICATED',
  'UNAUTHORIZED',
  'PAYMENT_DISABLED',
]);

function classifyNikpalError(
  statusCode: number,
  errorCode: string | undefined,
  options?: NikpalErrorOptions,
): { isAmbiguous: boolean; isTerminalFailure: boolean } {
  if (typeof options?.isAmbiguous === 'boolean') {
    return {
      isAmbiguous: options.isAmbiguous,
      isTerminalFailure:
        typeof options.isTerminalFailure === 'boolean'
          ? options.isTerminalFailure
          : !options.isAmbiguous,
    };
  }

  const normalizedCode = (errorCode || '').toUpperCase();

  if (options?.operation === 'create') {
    if (DEFINITE_CREATE_REJECTION_CODES.has(normalizedCode)) {
      return { isAmbiguous: false, isTerminalFailure: true };
    }
    if (
      normalizedCode.startsWith('AMBIGUOUS_') ||
      normalizedCode === 'NETWORK_ERROR' ||
      normalizedCode === 'MALFORMED_RESPONSE' ||
      normalizedCode === 'APPLICATION_ERROR' ||
      statusCode >= 500 ||
      statusCode === 408 ||
      statusCode === 429
    ) {
      return { isAmbiguous: true, isTerminalFailure: false };
    }
    if (statusCode >= 400 && statusCode < 500) {
      return { isAmbiguous: false, isTerminalFailure: true };
    }
    return { isAmbiguous: true, isTerminalFailure: false };
  }

  // verify / status / generic:
  if (NON_TERMINAL_VERIFY_CODES.has(normalizedCode)) {
    return { isAmbiguous: true, isTerminalFailure: false };
  }
  if (
    statusCode >= 500 ||
    statusCode === 401 ||
    statusCode === 403 ||
    statusCode === 404 ||
    statusCode === 408 ||
    statusCode === 409 ||
    statusCode === 429
  ) {
    return { isAmbiguous: true, isTerminalFailure: false };
  }
  if (statusCode >= 400 && statusCode < 500) {
    return { isAmbiguous: false, isTerminalFailure: true };
  }
  return { isAmbiguous: true, isTerminalFailure: false };
}

// ==================== Log Sanitization & Redirect Validation ====================

const SENSITIVE_KEY_PATTERN = /(authorization|api[-_]?key|secret|token|password)/i;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

export function sanitizeStringForLog(input: string): string {
  if (!input) return input;
  let result = input.replace(BEARER_PATTERN, 'Bearer [REDACTED]');
  const configuredKey = nikpalConfig?.apiKey;
  if (configuredKey && configuredKey.length >= 4) {
    result = result.split(configuredKey).join('[REDACTED_API_KEY]');
  }
  return result;
}

export function sanitizeNikpalForLog<T>(value: T): T {
  const seen = new WeakSet<object>();

  function walk(item: any): any {
    if (item === null || item === undefined) return item;
    if (typeof item === 'string') return sanitizeStringForLog(item);
    if (typeof item !== 'object') return item;
    if (item instanceof Date) return item.toISOString();
    if (item instanceof Error) {
      return {
        name: item.name,
        message: sanitizeStringForLog(item.message),
        ...(item instanceof NikpalError
          ? {
              statusCode: item.statusCode,
              errorCode: item.errorCode,
              isAmbiguous: item.isAmbiguous,
            }
          : {}),
      };
    }
    if (seen.has(item)) return '[Circular]';
    seen.add(item);

    if (Array.isArray(item)) {
      return item.map((el) => walk(el));
    }

    const clean: Record<string, any> = {};
    for (const [k, v] of Object.entries(item)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        clean[k] = '[REDACTED]';
      } else {
        clean[k] = walk(v);
      }
    }
    return clean;
  }

  return walk(value);
}

/**
 * اعتبارسنجی سخت‌گیرانه `paymentUrl` برگشتی از درگاه جهت جلوگیری از Open Redirect و XSS.
 */
export function validateNikpalPaymentUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new NikpalError('آدرس هدایت درگاه خالی است', 502, 'UNSAFE_REDIRECT_URL', {
      isAmbiguous: true,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new NikpalError('ساختار آدرس هدایت درگاه نامعتبر است', 502, 'UNSAFE_REDIRECT_URL', {
      isAmbiguous: true,
    });
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new NikpalError(
      `پروتکل آدرس هدایت درگاه مجاز نیست: ${parsed.protocol}`,
      502,
      'UNSAFE_REDIRECT_URL',
      { isAmbiguous: true },
    );
  }

  if (parsed.username || parsed.password) {
    throw new NikpalError(
      'آدرس هدایت درگاه نباید شامل اطلاعات احراز هویت در URL باشد',
      502,
      'UNSAFE_REDIRECT_URL',
      { isAmbiguous: true },
    );
  }

  const isProdStrict =
    process.env.NODE_ENV === 'production' && !nikpalConfig.isSandbox;

  let baseHostname = '';
  let baseProtocol = 'https:';
  try {
    const baseParsed = new URL(nikpalConfig.baseUrl);
    baseHostname = baseParsed.hostname.toLowerCase();
    baseProtocol = baseParsed.protocol;
  } catch {
    baseHostname = '';
  }

  if (isProdStrict && parsed.protocol !== 'https:' && baseProtocol === 'https:') {
    throw new NikpalError(
      'در محیط عملیاتی آدرس هدایت درگاه باید HTTPS باشد',
      502,
      'UNSAFE_REDIRECT_URL',
      { isAmbiguous: true },
    );
  }

  const host = parsed.hostname.toLowerCase();
  const extraHosts = Array.isArray((nikpalConfig as any).allowedRedirectHosts)
    ? ((nikpalConfig as any).allowedRedirectHosts as string[]).map((h) => h.toLowerCase())
    : [];

  const allowLocalhost = !isProdStrict || baseHostname === 'localhost' || baseHostname === '127.0.0.1';

  const isAllowedHost =
    (baseHostname && host === baseHostname) ||
    host === 'nikpal.ir' ||
    host === 'api.nikpal.ir' ||
    host.endsWith('.nikpal.ir') ||
    extraHosts.includes(host) ||
    (allowLocalhost && (host === 'localhost' || host === '127.0.0.1'));

  if (!isAllowedHost) {
    throw new NikpalError(
      `دامنه آدرس هدایت درگاه در لیست مجاز نیست: ${host}`,
      502,
      'UNSAFE_REDIRECT_URL',
      { isAmbiguous: true },
    );
  }

  return parsed.toString();
}

// ==================== Network & Envelope Helpers ====================

const NETWORK_ERROR_CODES = [
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
];

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ETIMEDOUT' || code === 'ECONNABORTED') return true;
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) return isTimeoutError(cause);
  return false;
}

function isNetworkError(error: unknown): boolean {
  if (isTimeoutError(error)) return true;
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && NETWORK_ERROR_CODES.includes(code)) return true;
    if (error.message?.includes('fetch failed')) return true;
  }
  return false;
}

function isServerError(statusCode: number): boolean {
  return statusCode >= 500 && statusCode < 600;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeNetworkCause(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const code = (current as NodeJS.ErrnoException).code;
    if (code) {
      parts.push(code);
    } else if (current.message && current.message !== 'fetch failed') {
      parts.push(sanitizeStringForLog(current.message));
    }
    current = (current as { cause?: unknown }).cause;
  }
  return parts.length > 0 ? parts.join(' ← ') : 'خطای ناشناخته شبکه';
}

/**
 * استخراج پیام و کد خطا از پاسخ NikPal.
 *
 * رفع اختلاف مستندات و کد واقعی NikPal (`merchant-api.middleware.ts:15–38`):
 * در کد واقعی، خطای 401 بدون فیلد `errors.code` برمی‌گردد؛ در اینجا به
 * کد استاندارد مستندشده `UNAUTHENTICATED` نرمال می‌شود.
 */
function extractError(
  response: NikpalEnvelope<unknown> | null,
  httpStatus: number,
): {
  message: string;
  code: NikpalGatewayErrorCode;
} {
  const rawMessage =
    response?.message || response?.errors?.message || response?.error?.message;
  const rawCode = response?.errors?.code || response?.error?.code || response?.code;

  if (httpStatus === 401 && !rawCode) {
    return {
      message: rawMessage || 'احراز هویت کلید API درگاه ناموفق بود',
      code: 'UNAUTHENTICATED',
    };
  }
  if (httpStatus === 403 && !rawCode) {
    return {
      message: rawMessage || 'پذیرنده در درگاه پرداخت غیرفعال یا فاقد دسترسی است',
      code: 'MERCHANT_INACTIVE',
    };
  }
  if (httpStatus === 404 && !rawCode) {
    return {
      message: rawMessage || 'تراکنش در درگاه یافت نشد',
      code: 'PAYMENT_NOT_FOUND',
    };
  }

  if (rawMessage || rawCode) {
    const fallbackCode =
      httpStatus >= 500 ? 'APPLICATION_ERROR' : `HTTP_${httpStatus}`;
    return {
      message: rawMessage || `خطای درگاه پرداخت (کد: ${rawCode})`,
      code: rawCode || fallbackCode,
    };
  }

  return {
    message: `خطای سرور پرداخت (${httpStatus})`,
    code: httpStatus >= 500 ? 'AMBIGUOUS_HTTP_5XX' : `HTTP_${httpStatus}`,
  };
}

// ==================== Core HTTP Client ====================

async function nikpalRequest<T>(
  path: string,
  options: {
    method: 'GET' | 'POST';
    body?: Record<string, unknown>;
    operation: 'create' | 'verify' | 'status';
    /** create هرگز blind retry نمی‌شود (maxRetries = 0) */
    maxRetries?: number;
  },
): Promise<NikpalEnvelope<T>> {
  if (!nikpalConfig.isPaymentEnabled || !nikpalConfig.apiKey) {
    throw new NikpalError('سرویس پرداخت غیرفعال است', 503, 'PAYMENT_DISABLED', {
      isAmbiguous: false,
      isTerminalFailure: true,
      operation: options.operation,
    });
  }

  const endpoint = `${nikpalConfig.baseUrl.replace(/\/+$/, '')}${path}`;
  const maxRetries =
    options.operation === 'create'
      ? 0
      : options.maxRetries ?? (nikpalConfig.maxRetries || 0);
  const retryBaseDelayMs = process.env.NODE_ENV === 'test' ? 25 : 1000;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const controller = new AbortController();
      timeoutId = setTimeout(() => controller.abort(), nikpalConfig.timeout || 15000);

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

      clearTimeout(timeoutId);
      timeoutId = undefined;

      const httpStatus = response.status;
      let payload: NikpalEnvelope<T> | null = null;
      let jsonParseFailed = false;
      try {
        payload = (await response.json()) as NikpalEnvelope<T>;
      } catch {
        payload = null;
        jsonParseFailed = true;
      }

      if (response.ok && payload && payload.success === true) {
        return payload;
      }

      if (response.ok && jsonParseFailed) {
        throw new NikpalError(
          'پاسخ غیرقابل‌پارس از درگاه پرداخت دریافت شد',
          502,
          'MALFORMED_RESPONSE',
          { isAmbiguous: true, operation: options.operation },
        );
      }

      const { message, code } = extractError(payload, httpStatus);

      // در استعلام/verify فقط خطاهای 5xx سرور با backoff محدود تلاش مجدد می‌شوند
      if (isServerError(httpStatus) && attempt < maxRetries) {
        const delay = retryBaseDelayMs * Math.pow(2, attempt);
        await sleep(delay);
        lastError = new NikpalError(message, httpStatus, code, {
          operation: options.operation,
        });
        continue;
      }

      throw new NikpalError(message, httpStatus || 502, code, {
        operation: options.operation,
      });
    } catch (error) {
      if (timeoutId) clearTimeout(timeoutId);
      lastError = error;

      if (error instanceof NikpalError) {
        throw error;
      }

      if (isNetworkError(error) && attempt < maxRetries) {
        const delay = retryBaseDelayMs * Math.pow(2, attempt);
        await sleep(delay);
        continue;
      }

      const timedOut = isTimeoutError(error);
      throw new NikpalError(
        timedOut
          ? `مهلت زمانی پاسخ درگاه به پایان رسید: ${describeNetworkCause(error)}`
          : `خطای ارتباط با درگاه پرداخت: ${describeNetworkCause(error)}`,
        504,
        timedOut ? 'AMBIGUOUS_TIMEOUT' : 'AMBIGUOUS_NETWORK',
        {
          isAmbiguous: true,
          isTerminalFailure: false,
          operation: options.operation,
        },
      );
    }
  }

  if (lastError instanceof NikpalError) {
    throw lastError;
  }
  throw new NikpalError(
    `خطای ارتباط با درگاه پرداخت: ${describeNetworkCause(lastError)}`,
    504,
    isTimeoutError(lastError) ? 'AMBIGUOUS_TIMEOUT' : 'AMBIGUOUS_NETWORK',
    {
      isAmbiguous: true,
      isTerminalFailure: false,
      operation: options.operation,
    },
  );
}

// ==================== NikPal API Methods ====================

export class NikpalService {
  /**
   * 🔹 ایجاد پرداخت (Create Payment)
   * POST /api/v1/payments
   *
   * - تبدیل تومان به ریال دقیقاً یک بار با `toGatewayAmountRial` انجام می‌شود.
   * - بدنه ارسالی دقیقاً مطابق مستندات رسمی NikPal است: `{ amount, orderId, callbackUrl }`
   *   (بدون فیلد غیرمستند `sandbox`).
   * - در صورت timeout یا خطای شبکه، هرگز blind retry انجام نمی‌شود و خطا با
   *   `isAmbiguous = true` برمی‌گردد تا کنترلر آن را به عنوان وضعیت مبهم ثبت کند.
   */
  async createPayment(params: {
    amountToman: number;
    orderId: string;
    callbackUrl: string;
  }): Promise<NikpalCreatePaymentResponse> {
    const amountRial = toGatewayAmountRial(params.amountToman);

    if (!params.orderId || typeof params.orderId !== 'string' || params.orderId.trim().length === 0) {
      throw new NikpalError('شناسه سفارش (orderId) نامعتبر است', 400, 'INVALID_ORDER_ID', {
        isAmbiguous: false,
        isTerminalFailure: true,
        operation: 'create',
      });
    }

    if (!params.callbackUrl || typeof params.callbackUrl !== 'string') {
      throw new NikpalError('آدرس بازگشت (callbackUrl) نامعتبر است', 400, 'INVALID_CALLBACK_URL', {
        isAmbiguous: false,
        isTerminalFailure: true,
        operation: 'create',
      });
    }

    const response = await nikpalRequest<{
      paymentId: string;
      orderId: string;
      paymentUrl: string;
    }>('/api/v1/payments', {
      method: 'POST',
      operation: 'create',
      maxRetries: 0,
      body: {
        amount: amountRial,
        orderId: params.orderId.trim(),
        callbackUrl: params.callbackUrl.trim(),
      },
    });

    const data = response.data;
    if (
      !data ||
      typeof data.paymentId !== 'string' ||
      data.paymentId.trim().length === 0 ||
      typeof data.paymentUrl !== 'string'
    ) {
      throw new NikpalError('پاسخ نامعتبر از درگاه پرداخت', 502, 'MALFORMED_RESPONSE', {
        isAmbiguous: true,
        operation: 'create',
      });
    }

    if (data.orderId && data.orderId !== params.orderId.trim()) {
      throw new NikpalError(
        'شناسه سفارش برگشتی درگاه با سفارش ارسالی همخوانی ندارد',
        502,
        'MALFORMED_RESPONSE',
        { isAmbiguous: true, operation: 'create' },
      );
    }

    const safePaymentUrl = validateNikpalPaymentUrl(data.paymentUrl);

    return {
      paymentId: data.paymentId.trim(),
      orderId: data.orderId || params.orderId.trim(),
      paymentUrl: safePaymentUrl,
      amountRial,
    };
  }

  /**
   * 🔹 تأیید نهایی پرداخت (Verify — تنها مرجع معتبر تحویل محصول/شارژ)
   * POST /api/v1/payments/:paymentId/verify
   */
  async verifyPayment(paymentId: string): Promise<NikpalVerifyPaymentResponse> {
    if (!paymentId || typeof paymentId !== 'string' || paymentId.trim().length === 0) {
      throw new NikpalError('شناسه پرداخت درگاه نامعتبر است', 400, 'INVALID_PAYMENT_ID', {
        isAmbiguous: false,
        isTerminalFailure: true,
        operation: 'verify',
      });
    }

    const response = await nikpalRequest<{
      paymentId: string;
      orderId: string;
      status: string;
      amount: number;
      referenceId?: string;
    }>(`/api/v1/payments/${encodeURIComponent(paymentId.trim())}/verify`, {
      method: 'POST',
      operation: 'verify',
    });

    const data = response.data;
    if (
      !data ||
      typeof data.paymentId !== 'string' ||
      data.paymentId.trim().length === 0 ||
      typeof data.orderId !== 'string' ||
      data.orderId.trim().length === 0 ||
      typeof data.status !== 'string' ||
      typeof data.amount !== 'number' ||
      !Number.isFinite(data.amount)
    ) {
      throw new NikpalError('پاسخ نامعتبر verify از درگاه پرداخت', 502, 'MALFORMED_RESPONSE', {
        isAmbiguous: true,
        operation: 'verify',
      });
    }

    return {
      success: true,
      paymentId: data.paymentId.trim(),
      orderId: data.orderId.trim(),
      status: data.status,
      amount: data.amount,
      referenceId: data.referenceId,
    };
  }

  /**
   * 🔹 استعلام وضعیت ذخیره‌شده پرداخت (Status — فقط خواندنی؛ به‌تنهایی مجوز نهایی‌سازی نیست)
   * GET /api/v1/payments/:paymentId
   */
  async getPaymentStatus(paymentId: string): Promise<NikpalPaymentStatusResponse> {
    if (!paymentId || typeof paymentId !== 'string' || paymentId.trim().length === 0) {
      throw new NikpalError('شناسه پرداخت درگاه نامعتبر است', 400, 'INVALID_PAYMENT_ID', {
        isAmbiguous: false,
        isTerminalFailure: true,
        operation: 'status',
      });
    }

    const response = await nikpalRequest<NikpalPaymentStatusResponse>(
      `/api/v1/payments/${encodeURIComponent(paymentId.trim())}`,
      { method: 'GET', operation: 'status' },
    );

    const data = response.data;
    if (!data || typeof data.paymentId !== 'string' || typeof data.status !== 'string') {
      throw new NikpalError('پاسخ نامعتبر status از درگاه پرداخت', 502, 'MALFORMED_RESPONSE', {
        isAmbiguous: true,
        operation: 'status',
      });
    }

    return data;
  }

  /**
   * @deprecated همیشه از `payment.gatewayUrl` (مقدار اعتبارسنجی‌شده `data.paymentUrl`) استفاده شود.
   * فقط برای سازگاری عقب‌رو با رکوردهای قدیمی که `gatewayUrl` در آن‌ها ذخیره نشده بود نگه داشته شده است.
   */
  getPaymentUrl(paymentId: string): string {
    return `${nikpalConfig.baseUrl.replace(/\/+$/, '')}/pay/${encodeURIComponent(paymentId)}`;
  }
}

export const nikpalService = new NikpalService();
export default nikpalService;
