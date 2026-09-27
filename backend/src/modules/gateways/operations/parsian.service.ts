// ============================================================================
// PARSIAN BANK OPERATIONS SERVICE
// REST API provider using PEC (Parsian Electronic Commerce) NewIPG endpoints.
// ============================================================================

import https from 'https';
import http from 'http';
import { URL } from 'url';
import { decryptJSON } from '../../../platform/security/crypto';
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
  environment?: 'production' | 'sandbox';
  [key: string]: unknown;
}

// Parsian NewIPG REST API endpoints
const ENDPOINTS = {
  payment: 'https://pec.shaparak.ir/NewIPG/',
  verify: 'https://pec.shaparak.ir/NewIPG/Verify',
  refund: 'https://pec.shaparak.ir/NewIPG/Refund',
};

interface ParsianApiResponse {
  Status: number;
  Token?: string;
  Message?: string;
  RRN?: string;
  [key: string]: unknown;
}

function restCall(url: string, body: Record<string, unknown>, timeoutMs: number): Promise<{ statusCode: number; data: ParsianApiResponse; durationMs: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const reqUrl = new URL(url);
    const lib = reqUrl.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);

    console.log(`[PARSIAN_OPS] POST ${url}`);
    console.log(`[PARSIAN_OPS] Request: ${payload}`);

    const req = lib.request(
      {
        method: 'POST',
        hostname: reqUrl.hostname,
        port: reqUrl.port || (reqUrl.protocol === 'https:' ? 443 : 80),
        path: reqUrl.pathname + reqUrl.search,
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          console.log(`[PARSIAN_OPS] Response status: ${res.statusCode}, body: ${data.substring(0, 500)}`);
          // Check if response is HTML (proxy converts 302 redirect to HTML body)
          if (data.trim().startsWith('<') || data.includes('InvalidToken') || data.includes('Object moved')) {
            let detail = 'پاسخ HTML نامعتبر از پارسیان';
            const match = data.match(/href="([^"]*InvalidToken[^"]*)"/);
            if (match) detail = `پارامتر نامعتبر — LoginAccount (PIN) یا فرمت درخواست اشتباه است.`;
            resolve({ statusCode: 400, data: { Status: -1, Message: detail }, durationMs: Date.now() - started });
            return;
          }
          try {
            const json = JSON.parse(data) as ParsianApiResponse;
            resolve({ statusCode: res.statusCode ?? 0, data: json, durationMs: Date.now() - started });
          } catch {
            resolve({ statusCode: res.statusCode ?? 0, data: { Status: -1, Message: data }, durationMs: Date.now() - started });
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
    req.on('error', (err) => {
      console.log(`[PARSIAN_OPS] Error: ${err.message}`);
      reject(err);
    });
    req.write(payload);
    req.end();
  });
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
      environment: (decrypted.environment ?? fallback['environment'] ?? 'production') as 'production' | 'sandbox',
    };
  }

  async connectionTest(ctx: ProviderTerminalContext, timeoutMs = 30000): Promise<OperationExecutionResponse> {
    const steps = buildSteps();
    markRunning(steps, 'prepare'); markDone(steps, 'prepare');
    markRunning(steps, 'validate'); markDone(steps, 'validate');
    markRunning(steps, 'connect');
    try {
      const creds = ctx.credentials as ParsianCredentials;
      const body = {
        LoginAccount: creds.pin,
        Amount: 1000,
        OrderId: `test-${Date.now()}`,
        CallBackUrl: 'https://example.com/callback',
        AdditionalData: 'connection test',
      };
      markDone(steps, 'connect');
      markRunning(steps, 'call');
      const res = await restCall(ENDPOINTS.payment, body, timeoutMs);
      markDone(steps, 'call'); markDone(steps, 'wait');
      markRunning(steps, 'receive'); markDone(steps, 'receive');
      markRunning(steps, 'parse'); markDone(steps, 'parse'); markDone(steps, 'finish');
      const reachable = res.statusCode === 200;
      return {
        result: {
          status: reachable ? 'success' : 'failed',
          httpStatus: res.statusCode,
          providerStatusCode: String(res.data.Status),
          providerMessage: reachable ? 'کانال ارتباطی در دسترس است.' : decodeResult(res.data.Status),
          responseTimeMs: res.durationMs,
          durationMs: res.durationMs,
          rawResponse: JSON.stringify(res.data),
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
      const body = {
        LoginAccount: creds.pin,
        Amount: Math.round(params.amount),
        OrderId: params.orderId,
        CallBackUrl: params.callbackUrl ?? 'https://example.com/callback',
        AdditionalData: params.description ?? '',
      };
      const res = await restCall(ENDPOINTS.payment, body, params.timeoutMs ?? 30000);
      markDone(steps, 'call'); markDone(steps, 'wait');
      markRunning(steps, 'receive'); markDone(steps, 'receive');
      markRunning(steps, 'parse'); markDone(steps, 'parse'); markDone(steps, 'finish');
      const success = res.data.Status === 0 && !!res.data.Token;
      return {
        result: {
          status: success ? 'success' : 'failed',
          httpStatus: res.statusCode,
          providerStatusCode: String(res.data.Status),
          providerMessage: success ? 'درخواست پرداخت با موفقیت ایجاد شد.' : decodeResult(res.data.Status),
          token: res.data.Token ? String(res.data.Token) : undefined,
          transactionKey: params.orderId,
          responseTimeMs: res.durationMs,
          durationMs: res.durationMs,
          rawResponse: JSON.stringify(res.data),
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
      const body = {
        LoginAccount: creds.pin,
        Token: params.authority,
      };
      const res = await restCall(ENDPOINTS.verify, body, params.timeoutMs ?? 30000);
      markDone(steps, 'call'); markDone(steps, 'wait');
      markRunning(steps, 'receive'); markDone(steps, 'receive');
      markRunning(steps, 'parse'); markDone(steps, 'parse'); markDone(steps, 'finish');
      const success = res.data.Status === 0;
      return {
        result: {
          status: success ? 'success' : 'failed',
          httpStatus: res.statusCode,
          providerStatusCode: String(res.data.Status),
          providerMessage: success ? 'تراکنش با موفقیت تایید شد.' : decodeResult(res.data.Status),
          rrn: res.data.RRN ? String(res.data.RRN) : undefined,
          referenceNumber: params.authority,
          responseTimeMs: res.durationMs,
          durationMs: res.durationMs,
          rawResponse: JSON.stringify(res.data),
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
      const body = {
        LoginAccount: creds.pin,
        Token: params.referenceNumber,
      };
      const res = await restCall(ENDPOINTS.refund, body, params.timeoutMs ?? 30000);
      markDone(steps, 'call'); markDone(steps, 'wait');
      markRunning(steps, 'receive'); markDone(steps, 'receive');
      markRunning(steps, 'parse'); markDone(steps, 'parse'); markDone(steps, 'finish');
      const success = res.data.Status === 0;
      return {
        result: {
          status: success ? 'success' : 'failed',
          httpStatus: res.statusCode,
          providerStatusCode: String(res.data.Status),
          providerMessage: success ? 'تراکنش با موفقیت برگشت داده شد.' : decodeResult(res.data.Status),
          referenceNumber: params.referenceNumber,
          responseTimeMs: res.durationMs,
          durationMs: res.durationMs,
          rawResponse: JSON.stringify(res.data),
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
    return this.verify(ctx, { authority: params.referenceNumber ?? params.transactionId ?? '', timeoutMs: params.timeoutMs });
  }

  async healthCheck(ctx: ProviderTerminalContext, timeoutMs = 30000): Promise<OperationExecutionResponse> {
    return this.connectionTest(ctx, timeoutMs);
  }
}

export const parsianService = new ParsianService();