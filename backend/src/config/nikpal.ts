import dotenv from 'dotenv';
dotenv.config();

/** آدرس پایه سرور توسعه NikPal (NIKPAL_SANDBOX=true) */
export const NIKPAL_SANDBOX_BASE_URL = 'http://localhost:3000';

/**
 * آدرس پایه رسمی API پرداخت NikPal طبق مستندات مخزن درگاه (`docs/create-payment-api.md`)
 *
 * نکته عملیاتی (Discrepancy مستندات و محیط استقرار):
 * مستندات رسمی NikPal آدرس `https://api.nikpal.ir` را معرفی می‌کنند؛ در محیط‌هایی که
 * سرویس روی دامنه اصلی `https://nikpal.ir` سرو می‌شود، متغیر `NIKPAL_BASE_URL` را تنظیم کنید.
 */
export const NIKPAL_OFFICIAL_PRODUCTION_BASE_URL = 'https://api.nikpal.ir';

function parseAllowedHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

const isSandbox = process.env.NIKPAL_SANDBOX === 'true';
const configuredBaseUrl = (
  process.env.NIKPAL_BASE_URL ||
  (isSandbox ? NIKPAL_SANDBOX_BASE_URL : NIKPAL_OFFICIAL_PRODUCTION_BASE_URL)
).replace(/\/+$/, '');

const frontendBaseUrl = (process.env.FRONTEND_URL || 'http://localhost:4200').replace(/\/+$/, '');

export const nikpalConfig = {
  apiKey: (process.env.NIKPAL_API_KEY || '').trim(),
  baseUrl: configuredBaseUrl,
  callbackUrl:
    process.env.NIKPAL_CALLBACK_URL ||
    `${(process.env.BACKEND_URL || 'http://localhost:5000').replace(/\/+$/, '')}/api/v1/payments/callback`,
  frontendSuccessUrl:
    process.env.FRONTEND_PAYMENT_SUCCESS_URL || `${frontendBaseUrl}/payment/success`,
  frontendFailureUrl:
    process.env.FRONTEND_PAYMENT_FAILURE_URL || `${frontendBaseUrl}/payment/failure`,
  isPaymentEnabled: Boolean((process.env.NIKPAL_API_KEY || '').trim()),
  /** حالت آزمایشی لوکال (هدایت به سرور محلی NikPal بدون ارسال فیلد غیرمستند در بدنه) */
  isSandbox,
  /** دامنه(های) مجاز برای paymentUrl بازگشتی از درگاه جهت جلوگیری از Open Redirect */
  allowedRedirectHosts: parseAllowedHosts(process.env.NIKPAL_ALLOWED_REDIRECT_HOSTS),
  timeout: Math.max(1000, parseInt(process.env.NIKPAL_TIMEOUT_MS || '15000', 10) || 15000),
  /** تعداد تلاش مجدد فقط برای عملیات‌های استعلام/تأیید (create هرگز blind retry نمی‌شود) */
  maxRetries: Math.max(0, parseInt(process.env.NIKPAL_MAX_RETRIES || '2', 10) || 2),
};

export default nikpalConfig;
