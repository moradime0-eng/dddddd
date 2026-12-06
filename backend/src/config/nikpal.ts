/**
 * Central configuration for the NikPal merchant API.
 *
 * The API key is intentionally read only by the backend.  This module never
 * serialises it into an HTTP response and the HTTP client never logs it.
 * `server.ts` calls `validateNikpalConfig()` before opening the listener.
 */

export const NIKPAL_PRODUCTION_BASE_URL = 'https://api.nikpal.ir';
export const DEFAULT_NIKPAL_TIMEOUT_MS = 15_000;

const HTTP_PROTOCOLS = new Set(['http:', 'https:']);

function readTimeout(): number {
  const raw = process.env.NIKPAL_TIMEOUT_MS;
  if (!raw) return DEFAULT_NIKPAL_TIMEOUT_MS;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1_000 || value > 120_000) {
    throw new Error('NIKPAL_TIMEOUT_MS must be an integer between 1000 and 120000 milliseconds');
  }
  return value;
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/**
 * Validate a URL used by the backend payment integration.
 *
 * HTTP is accepted for local development/test doubles only.  Production
 * callback and result URLs must be HTTPS.  Credentials, query strings and
 * fragments are rejected so a misconfigured value cannot become an SSRF or
 * open-redirect primitive.
 */
export function validateNikpalUrl(
  value: string,
  fieldName: string,
  options: { production?: boolean; allowPath?: boolean } = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${fieldName} must be a valid HTTP or HTTPS URL`);
  }

  if (!HTTP_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`${fieldName} must use HTTP or HTTPS`);
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    throw new Error(`${fieldName} contains an unsafe host or credentials`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`${fieldName} must not contain a query string or fragment`);
  }
  if (!options.allowPath && parsed.pathname !== '/') {
    throw new Error(`${fieldName} must be an origin or base URL without a path`);
  }
  if (options.production && parsed.protocol !== 'https:') {
    throw new Error(`${fieldName} must use HTTPS in production`);
  }

  // A production payment client must not be configurable to call a local or
  // link-local service.  Development test doubles may use localhost.
  if (options.production) {
    const hostname = parsed.hostname.toLowerCase();
    const isPrivateIpv4 = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(
      hostname,
    );
    if (
      hostname === 'localhost' ||
      hostname.endsWith('.local') ||
      hostname === '::1' ||
      isPrivateIpv4
    ) {
      throw new Error(`${fieldName} must not point to a private or local host in production`);
    }
  }

  return parsed;
}

function configuredUrl(
  raw: string | undefined,
  fallback: string,
  fieldName: string,
  production: boolean,
  allowPath: boolean,
): string {
  const value = raw || fallback;
  const parsed = validateNikpalUrl(value, fieldName, { production, allowPath });
  return allowPath ? value.replace(/\/+$/, '') : trimTrailingSlash(parsed.toString());
}

const production = process.env.NODE_ENV === 'production';
const apiKey = (process.env.NIKPAL_API_KEY || '').trim();
const baseUrl = trimTrailingSlash(process.env.NIKPAL_BASE_URL || NIKPAL_PRODUCTION_BASE_URL);
const callbackFallback = `${process.env.BACKEND_URL || 'http://localhost:5000'}/api/v1/payment/callback`;

/**
 * Values consumed by the NikPal client and payment controllers.
 * `apiKey` is deliberately not exported to frontend code; this is a backend
 * module under `backend/src`.
 */
export const nikpalConfig = {
  apiKey,
  baseUrl,
  callbackUrl: configuredUrl(
    process.env.NIKPAL_CALLBACK_URL,
    callbackFallback,
    'NIKPAL_CALLBACK_URL',
    production,
    true,
  ),
  frontendSuccessUrl: configuredUrl(
    process.env.FRONTEND_PAYMENT_SUCCESS_URL,
    `${process.env.FRONTEND_URL || 'http://localhost:4200'}/payment/success`,
    'FRONTEND_PAYMENT_SUCCESS_URL',
    production,
    true,
  ),
  frontendFailureUrl: configuredUrl(
    process.env.FRONTEND_PAYMENT_FAILURE_URL,
    `${process.env.FRONTEND_URL || 'http://localhost:4200'}/payment/failure`,
    'FRONTEND_PAYMENT_FAILURE_URL',
    production,
    true,
  ),
  frontendPendingUrl: configuredUrl(
    process.env.FRONTEND_PAYMENT_PENDING_URL,
    `${process.env.FRONTEND_URL || 'http://localhost:4200'}/payment/pending`,
    'FRONTEND_PAYMENT_PENDING_URL',
    production,
    true,
  ),
  isPaymentEnabled: Boolean(apiKey),
  isProduction: production,
  timeoutMs: readTimeout(),
  // Legacy alias kept for older internal consumers while they migrate to
  // the explicit timeoutMs name.
  timeout: readTimeout(),
  // Kept for backwards-compatible tests/consumers.  Create requests are not
  // retried because the documented API has no idempotency field and a timeout
  // can mean the provider already created a payment.
  maxRetries: 2,
} as const;

/**
 * Validate all values which must be valid before the HTTP server starts.
 * Development can run with payments disabled, but production cannot.
 */
export function validateNikpalConfig(options: { requireApiKey?: boolean } = {}): void {
  const requireApiKey = options.requireApiKey ?? process.env.NODE_ENV === 'production';

  if (requireApiKey && !nikpalConfig.apiKey.trim()) {
    throw new Error('NIKPAL_API_KEY is required in production');
  }

  validateNikpalUrl(nikpalConfig.baseUrl, 'NIKPAL_BASE_URL', {
    production: nikpalConfig.isProduction,
    allowPath: false,
  });
  validateNikpalUrl(nikpalConfig.callbackUrl, 'NIKPAL_CALLBACK_URL', {
    production: nikpalConfig.isProduction,
    allowPath: true,
  });
  validateNikpalUrl(nikpalConfig.frontendSuccessUrl, 'FRONTEND_PAYMENT_SUCCESS_URL', {
    production: nikpalConfig.isProduction,
    allowPath: true,
  });
  validateNikpalUrl(nikpalConfig.frontendFailureUrl, 'FRONTEND_PAYMENT_FAILURE_URL', {
    production: nikpalConfig.isProduction,
    allowPath: true,
  });
  validateNikpalUrl(nikpalConfig.frontendPendingUrl, 'FRONTEND_PAYMENT_PENDING_URL', {
    production: nikpalConfig.isProduction,
    allowPath: true,
  });
}

export default nikpalConfig;
