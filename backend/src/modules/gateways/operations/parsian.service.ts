// ============================================================================
// PARSIAN BANK OPERATIONS SERVICE
// SOAP-based provider using PEC (Parsian Electronic Commerce) endpoints.
// ============================================================================

import https from 'https';
import http from 'http';
import { URL } from 'url';
import { decryptJSON } from '../../../platform/security/crypto';
import { createProviderCommunicationLog } from './provider-communication-log';
import { ExecutionStep, OperationExecutionResponse, OperationKind } from './operations.models';
import {
  ProviderOperationsService,
  ProviderCredentials,
  ProviderTerminalContext,
  PurchaseParams,
  VerifyParams,
  InquiryParams,
} from './provider-operations.interface';

export interface ParsianCredentials {
  pin: string;
  merchantId?: string;
  terminalId?: string;
  environment?: 'production' | 'sandbox';
  [key: string]: unknown;
}

const ENDPOINTS = {
  production: 'https://pec.shaparak.ir/NewIPG/Service.asmx',
  sandbox: 'https://pec.shaparak.ir/NewIPG/Service.asmx',
};

const NAMESPACE = 'http://tempuri.org/';

function soapEnvelope(method: string, body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:pec="${NAMESPACE}">
  <soapenv:Header/>
  <soapenv:Body>
    <pec:${method}>
      ${body}
    </pec:${method}>
  </soapenv:Body>
</soapenv:Envelope>`;
}

function extractTag(xml: string, tag: string): string | null {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? m[1].trim() : null;
}

interface SoapCallResult {
  statusCode: number;
  xml: string;
  durationMs: number;
}

function soapCall(endpoint: string, method: string, body: string, timeoutMs: number): Promise<SoapCallResult> {
  const started = Date.now();
  const payload = soapEnvelope(method, body);
  return new Promise((resolve, reject) => {
    const doRequest = (reqUrl: URL, redirectCount = 0) => {
      if (redirectCount > 5) { reject(new Error('Too many redirects')); return; }
      const lib = reqUrl.protocol === 'https:' ? https : http;
      console.log(`[PARSIAN_OPS] ${redirectCount > 0 ? '(redirect ' + redirectCount + ') ' : ''}POST ${reqUrl.href}`);
      const req = lib.request(
        {
          method: 'POST',
          hostname: reqUrl.hostname,
          port: reqUrl.port || (reqUrl.protocol === 'https:' ? 443 : 80),
          path: reqUrl.pathname + reqUrl.search,
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            SOAPAction: `"${NAMESPACE}${method}"`,
            'Content-Length': Buffer.byteLength(payload),
            'Accept': 'text/xml',
          },
          timeout: timeoutMs,
        },
        (res) => {
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            const redirectUrl = new URL(res.headers.location, `${reqUrl.protocol}//${reqUrl.host}`);
            console.log(`[PARSIAN_OPS] Redirect ${res.statusCode} -> ${redirectUrl.href}`);
            res.resume();
            doRequest(redirectUrl, redirectCount + 1);
            return;
          }
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            console.log(`[PARSIAN_OPS] Response status: ${res.statusCode}, body length: ${data.length}`);
            resolve({ statusCode: res.statusCode ?? 0, xml: data, durationMs: Date.now() - started });
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
      req.on('error', reject);
      req.write(payload);
      req.end();
    };
    doRequest(new URL(endpoint));
  });
}

function esc(v: unknown): string {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildSteps(): ExecutionStep[] {
  return [
    { key: 'prepare', labelKey: 'gateway.ops.steps.prepare', status: 'pending' },
    { key: 'validate', labelKey: 'gateway.ops.steps.validate', status: 'pending' },
    { key: 'connect', labelKey: 'gateway.ops.steps.connect', status: 'pending' },
    { key: 'call', labelKey: 'gateway.ops.steps.call', status: 'pending' },
    { key: 'wait', labelKey: 'gateway.ops.steps.wait', status: 'pending' },
    { key: 'receive', labelKey: 'gateway.ops.steps.receive', status: 'pending' },
    { key: 'parse', labelKey: 'gateway.ops.steps.parse', status: 'pending' },
    { key: 'finish', labelKey: 'gateway.ops.steps.finish', status: 'pending' },
  ];
}

function markRunning(steps: ExecutionStep[], key: string): void {
  const s = steps.find((x) => x.key === key);
  if (s) { s.status = 'running'; s.startedAt = new Date().toISOString(); }
}
function markDone(steps: ExecutionStep[], key: string): void {
  const s = steps.find((x) => x.key === key);
  if (s) { s.status = 'done'; s.finishedAt = new Date().toISOString(); }
}
function markError(steps: ExecutionStep[], key: string, detail: string): void {
  const s = steps.find((x) => x.key === key);
  if (s) { s.status = 'error'; s.detail = detail; s.finishedAt = new Date().toISOString(); }
}

const RESULT_MESSAGES: Record<string, string> = {
  '0': 'عملیات موفق بود.',
  '-1': 'خطای داخلی سیستم.',
  '-2': 'خطا در پارامترهای ارسالی.',
  '-3': 'تراکنش یافت نشد.',
  '-4': 'تراکنش قبلاً تایید شده.',
  '-5': 'تراکنش قبلاً برگشت خورده.',
  '-6': 'مبلغ نامعتبر.',
  '-7': 'شناسه پذیرنده نامعتبر.',
  '-8': 'کلید رمزنگاری نامعتبر.',
  '-9': 'IP پذیرنده نامعتبر.',
  '-10': 'آدرس بازگشت نامعتبر.',
  '-11': 'تراکنش منقضی شده.',
  '-12': 'خطا در ارتباط با بانک.',
};

function decodeResult(code: string | number): string {
  return RESULT_MESSAGES[String(code)] ?? `کد پاسخ نامشخص: ${code}`;
}

export class ParsianService implements ProviderOperationsService {
  readonly providerCode = 'parsian';
  readonly supportedOperations: OperationKind[] = [
    'connection_test', 'purchase', 'verify', 'refund', 'inquiry', 'health_check',
  ];

  resolveCredentials(encrypted: string | undefined, fallback: Record<string, unknown>): ParsianCredentials {
    const decrypted = encrypted ? (decryptJSON<Partial<ParsianCredentials>>(encrypted) ?? {}) : {};
    return {
      pin: String(decrypted.pin ?? fallback['pin'] ?? ''),
      merchantId: String(decrypted.merchantId ?? fallback['merchantId'] ?? decrypted.pin ?? fallback['pin'] ?? ''),
      terminalId: String(decrypted.terminalId ?? fallback['terminalId'] ?? ''),
      environment: (decrypted.environment ?? fallback['environment'] ?? 'production') as 'production' | 'sandbox',
    };
  }

  private endpoint(env: string): string {
    return env === 'sandbox' ? ENDPOINTS.sandbox : ENDPOINTS.production;
  }

  async connectionTest(ctx: ProviderTerminalContext, timeoutMs = 30000): Promise<OperationExecutionResponse> {
    const steps = buildSteps();
    markRunning(steps, 'prepare'); markDone(steps, 'prepare');
    markRunning(steps, 'validate'); markDone(steps, 'validate');
    markRunning(steps, 'connect');
    try {
      const creds = ctx.credentials as ParsianCredentials;
      const merchantId = creds.merchantId || creds.pin;
      const body = `<req:MerchantId>${esc(merchantId)}</req:MerchantId><req:Amount>1000</req:Amount><req:OrderId>0</req:OrderId><req:CallBackUrl>https://example.com/cb</req:CallBackUrl><req:AdditionalData></req:AdditionalData>`;
      markDone(steps, 'connect');
      markRunning(steps, 'call');
      const res = await soapCall(this.endpoint(ctx.environment), 'SalePaymentRequest', body, timeoutMs);
      markDone(steps, 'call'); markDone(steps, 'wait');
      markRunning(steps, 'receive');
      const code = extractTag(res.xml, 'Status') ?? '';
      markDone(steps, 'receive');
      markRunning(steps, 'parse'); markDone(steps, 'parse'); markDone(steps, 'finish');
      const reachable = res.statusCode === 200 && res.xml.includes('soapenv:Body');
      return {
        result: {
          status: reachable ? 'success' : 'failed',
          httpStatus: res.statusCode,
          providerStatusCode: code,
          providerMessage: reachable ? 'کانال ارتباطی در دسترس است.' : decodeResult(code),
          responseTimeMs: res.durationMs,
          durationMs: res.durationMs,
          rawResponse: res.xml,
        },
        steps,
      };
    } catch (err) {
      markError(steps, 'call', (err as Error).message);
      markDone(steps, 'finish');
      return { result: { status: 'failed', providerMessage: 'خطا در برقراری ارتباط با Parsian.', rawResponse: (err as Error).message }, steps };
    }
  }

  async purchase(ctx: ProviderTerminalContext, params: PurchaseParams): Promise<OperationExecutionResponse> {
    const steps = buildSteps();
    markRunning(steps, 'prepare'); markDone(steps, 'prepare');
    markRunning(steps, 'validate'); markDone(steps, 'validate');
    markRunning(steps, 'connect'); markDone(steps, 'connect');
    markRunning(steps, 'call');
    try {
      const creds = ctx.credentials as ParsianCredentials;
      const merchantId = creds.merchantId || creds.pin;
      const body = `
        <req:MerchantId>${esc(merchantId)}</req:MerchantId>
        <req:Amount>${esc(Math.round(params.amount))}</req:Amount>
        <req:OrderId>${esc(params.orderId)}</req:OrderId>
        <req:CallBackUrl>${esc(params.callbackUrl ?? 'https://example.com/callback')}</req:CallBackUrl>
        <req:AdditionalData>${esc(params.description ?? '')}</req:AdditionalData>`;
      const res = await soapCall(this.endpoint(ctx.environment), 'SalePaymentRequest', body, params.timeoutMs ?? 30000);
      markDone(steps, 'call'); markDone(steps, 'wait');
      markRunning(steps, 'receive');
      const status = extractTag(res.xml, 'Status') ?? '';
      const token = extractTag(res.xml, 'Token') ?? '';
      markDone(steps, 'receive');
      markRunning(steps, 'parse'); markDone(steps, 'parse'); markDone(steps, 'finish');
      const success = status === '0' && !!token;
      return {
        result: {
          status: success ? 'success' : 'failed',
          httpStatus: res.statusCode,
          providerStatusCode: status,
          providerMessage: success ? 'درخواست پرداخت با موفقیت ایجاد شد.' : decodeResult(status),
          token,
          transactionKey: params.orderId,
          responseTimeMs: res.durationMs,
          durationMs: res.durationMs,
          rawResponse: res.xml,
        },
        steps,
      };
    } catch (err) {
      markError(steps, 'call', (err as Error).message);
      markDone(steps, 'finish');
      return { result: { status: 'failed', providerMessage: 'خطا در ایجاد درخواست پرداخت.', rawResponse: (err as Error).message }, steps };
    }
  }

  async verify(ctx: ProviderTerminalContext, params: VerifyParams): Promise<OperationExecutionResponse> {
    const steps = buildSteps();
    markRunning(steps, 'prepare'); markDone(steps, 'prepare');
    markRunning(steps, 'validate'); markDone(steps, 'validate');
    markRunning(steps, 'connect'); markDone(steps, 'connect');
    markRunning(steps, 'call');
    try {
      const creds = ctx.credentials as ParsianCredentials;
      const merchantId = creds.merchantId || creds.pin;
      const body = `<req:MerchantId>${esc(merchantId)}</req:MerchantId><req:Token>${esc(params.authority)}</req:Token>`;
      const res = await soapCall(this.endpoint(ctx.environment), 'SaleConfirmationRequest', body, params.timeoutMs ?? 30000);
      markDone(steps, 'call'); markDone(steps, 'wait');
      markRunning(steps, 'receive');
      const status = extractTag(res.xml, 'Status') ?? '';
      const rrn = extractTag(res.xml, 'RRN') ?? '';
      markDone(steps, 'receive');
      markRunning(steps, 'parse'); markDone(steps, 'parse'); markDone(steps, 'finish');
      const success = status === '0';
      return {
        result: {
          status: success ? 'success' : 'failed',
          httpStatus: res.statusCode,
          providerStatusCode: status,
          providerMessage: success ? 'تراکنش با موفقیت تایید شد.' : decodeResult(status),
          rrn,
          referenceNumber: params.authority,
          responseTimeMs: res.durationMs,
          durationMs: res.durationMs,
          rawResponse: res.xml,
        },
        steps,
      };
    } catch (err) {
      markError(steps, 'call', (err as Error).message);
      markDone(steps, 'finish');
      return { result: { status: 'failed', providerMessage: 'خطا در تایید تراکنش.', rawResponse: (err as Error).message }, steps };
    }
  }

  async refund(ctx: ProviderTerminalContext, params: { referenceNumber: string; amount?: number; timeoutMs?: number }): Promise<OperationExecutionResponse> {
    const steps = buildSteps();
    markRunning(steps, 'prepare'); markDone(steps, 'prepare');
    markRunning(steps, 'validate'); markDone(steps, 'validate');
    markRunning(steps, 'connect'); markDone(steps, 'connect');
    markRunning(steps, 'call');
    try {
      const creds = ctx.credentials as ParsianCredentials;
      const merchantId = creds.merchantId || creds.pin;
      const body = `<req:MerchantId>${esc(merchantId)}</req:MerchantId><req:Token>${esc(params.referenceNumber)}</req:Token>`;
      const res = await soapCall(this.endpoint(ctx.environment), 'ReversalRequest', body, params.timeoutMs ?? 30000);
      markDone(steps, 'call'); markDone(steps, 'wait');
      markRunning(steps, 'receive');
      const status = extractTag(res.xml, 'Status') ?? '';
      markDone(steps, 'receive');
      markRunning(steps, 'parse'); markDone(steps, 'parse'); markDone(steps, 'finish');
      const success = status === '0';
      return {
        result: {
          status: success ? 'success' : 'failed',
          httpStatus: res.statusCode,
          providerStatusCode: status,
          providerMessage: success ? 'تراکنش با موفقیت برگشت داده شد.' : decodeResult(status),
          referenceNumber: params.referenceNumber,
          responseTimeMs: res.durationMs,
          durationMs: res.durationMs,
          rawResponse: res.xml,
        },
        steps,
      };
    } catch (err) {
      markError(steps, 'call', (err as Error).message);
      markDone(steps, 'finish');
      return { result: { status: 'failed', providerMessage: 'خطا در برگشت تراکنش.', rawResponse: (err as Error).message }, steps };
    }
  }

  async inquiry(ctx: ProviderTerminalContext, params: InquiryParams): Promise<OperationExecutionResponse> {
    // Parsian does not have a direct inquiry API; use verify-like pattern
    const steps = buildSteps();
    markRunning(steps, 'prepare'); markDone(steps, 'prepare');
    markRunning(steps, 'validate'); markDone(steps, 'validate');
    markRunning(steps, 'connect'); markDone(steps, 'connect');
    markRunning(steps, 'call');
    try {
      const creds = ctx.credentials as ParsianCredentials;
      const merchantId = creds.merchantId || creds.pin;
      const body = `<req:MerchantId>${esc(merchantId)}</req:MerchantId><req:Token>${esc(params.referenceNumber ?? params.transactionId ?? '')}</req:Token>`;
      const res = await soapCall(this.endpoint(ctx.environment), 'SaleConfirmationRequest', body, params.timeoutMs ?? 30000);
      markDone(steps, 'call'); markDone(steps, 'wait');
      markRunning(steps, 'receive');
      const status = extractTag(res.xml, 'Status') ?? '';
      markDone(steps, 'receive');
      markRunning(steps, 'parse'); markDone(steps, 'parse'); markDone(steps, 'finish');
      return {
        result: {
          status: status === '0' ? 'success' : 'failed',
          httpStatus: res.statusCode,
          providerStatusCode: status,
          providerMessage: decodeResult(status),
          responseTimeMs: res.durationMs,
          durationMs: res.durationMs,
          rawResponse: res.xml,
        },
        steps,
      };
    } catch (err) {
      markError(steps, 'call', (err as Error).message);
      markDone(steps, 'finish');
      return { result: { status: 'failed', providerMessage: 'خطا در استعلام تراکنش.', rawResponse: (err as Error).message }, steps };
    }
  }

  async healthCheck(ctx: ProviderTerminalContext, timeoutMs = 30000): Promise<OperationExecutionResponse> {
    return this.connectionTest(ctx, timeoutMs);
  }
}

export const parsianService = new ParsianService();