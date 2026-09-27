import https from 'https';
import http from 'http';
import { URL } from 'url';
import {
  GatewayDriver,
  CreatePaymentInput,
  CreatePaymentResult,
  VerifyPaymentInput,
  VerifyPaymentResult,
} from '../gateway-driver.interface';

// Parsian NewIPG REST API endpoints
const ENDPOINTS = {
  payment: 'https://pec.shaparak.ir/NewIPG/',
  verify: 'https://pec.shaparak.ir/NewIPG/Verify',
  refund: 'https://pec.shaparak.ir/NewIPG/Refund',
  sandbox_payment: 'https://pec.shaparak.ir/NewIPG/',
  sandbox_verify: 'https://pec.shaparak.ir/NewIPG/Verify',
  sandbox_refund: 'https://pec.shaparak.ir/NewIPG/Refund',
};

interface ParsianApiResponse {
  Status: number;
  Token?: string;
  Message?: string;
  RRN?: string;
  [key: string]: unknown;
}

function restCall(url: string, body: Record<string, unknown>, timeoutMs: number): Promise<{ statusCode: number; data: ParsianApiResponse }> {
  return new Promise((resolve, reject) => {
    const reqUrl = new URL(url);
    const lib = reqUrl.protocol === 'https:' ? https : http;
    // Parsian NewIPG API — send as JSON
    const payload = JSON.stringify(body);

    console.log(`[PARSIAN_API] POST ${url}`);
    console.log(`[PARSIAN_API] Body: ${payload}`);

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
        // Don't follow redirects — return the redirect location as an error
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const location = res.headers.location;
          console.log(`[PARSIAN_API] Redirect ${res.statusCode} -> ${location}`);
          res.resume();
          if (location.includes('InvalidToken')) {
            resolve({ statusCode: 400, data: { Status: -1, Message: `پارامتر نامعتبر — LoginAccount (PIN) یا درخواست اشتباه است. Redirect: ${location}` } });
          } else {
            resolve({ statusCode: res.statusCode, data: { Status: -1, Message: `Redirect: ${location}` } });
          }
          return;
        }
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          console.log(`[PARSIAN_API] Response: ${res.statusCode}, body: ${data.substring(0, 300)}`);
          // Check if response is HTML (proxy converts 302 redirect to HTML body)
          if (data.trim().startsWith('<') || data.includes('InvalidToken') || data.includes('Object moved')) {
            let detail = 'پاسخ HTML نامعتبر از پارسیان';
            const match = data.match(/href="([^"]*InvalidToken[^"]*)"/);
            if (match) detail = `پارامتر نامعتبر — LoginAccount (PIN) یا فرمت درخواست اشتباه است.`;
            resolve({ statusCode: 400, data: { Status: -1, Message: detail } });
            return;
          }
          try {
            const json = JSON.parse(data) as ParsianApiResponse;
            resolve({ statusCode: res.statusCode ?? 0, data: json });
          } catch {
            resolve({ statusCode: res.statusCode ?? 0, data: { Status: -1, Message: data.substring(0, 200) } });
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
    req.on('error', (err) => {
      console.log(`[PARSIAN_API] Error: ${err.message}`);
      reject(err);
    });
    req.write(payload);
    req.end();
  });
}

export interface ParsianDriverConfig {
  pin: string; // LoginAccount / PIN from Parsian merchant panel
  environment?: 'production' | 'sandbox';
}

export class ParsianDriver implements GatewayDriver {
  private config: ParsianDriverConfig;
  private environment: 'production' | 'sandbox';

  constructor(config: ParsianDriverConfig) {
    this.config = config;
    this.environment = config.environment ?? 'production';
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    const url = this.environment === 'sandbox' ? ENDPOINTS.sandbox_payment : ENDPOINTS.payment;
    const body = {
      LoginAccount: this.config.pin,
      Amount: Math.round(input.amount),
      OrderId: input.authority,
      CallBackUrl: input.callbackUrl,
      AdditionalData: input.description ?? '',
    };

    console.log(`[PARSIAN] Creating payment: Amount=${body.Amount}, OrderId=${body.OrderId}`);
    const res = await restCall(url, body, 30000);

    // Parsian returns Status: 0 on success
    if (res.data.Status === 0 && res.data.Token) {
      const paymentUrl = `https://pec.shaparak.ir/NewIPG/` + res.data.Token;
      console.log(`[PARSIAN] Payment created successfully. Token: ${res.data.Token}`);
      return {
        success: true,
        paymentUrl,
        token: String(res.data.Token),
        message: 'درخواست پرداخت با موفقیت ایجاد شد.',
      };
    }

    console.log(`[PARSIAN] Payment creation failed. Status: ${res.data.Status}, Message: ${res.data.Message}`);
    return {
      success: false,
      paymentUrl: '',
      message: `خطای Parsian (${res.data.Status}): ${res.data.Message || 'خطای نامشخص'}`,
      details: {
        providerCode: 'parsian',
        statusCode: res.data.Status,
        rawResponse: JSON.stringify(res.data),
      },
    };
  }

  async verifyPayment(input: VerifyPaymentInput): Promise<VerifyPaymentResult> {
    const url = this.environment === 'sandbox' ? ENDPOINTS.sandbox_verify : ENDPOINTS.verify;
    const body = {
      LoginAccount: this.config.pin,
      Token: input.authority,
    };

    console.log(`[PARSIAN] Verifying payment: Token=${input.authority}`);
    const res = await restCall(url, body, 30000);

    if (res.data.Status === 0) {
      console.log(`[PARSIAN] Payment verified successfully. RRN: ${res.data.RRN}`);
      return {
        success: true,
        referenceNumber: String(res.data.RRN ?? input.authority),
        gatewayTrackingCode: res.data.RRN ? String(res.data.RRN) : undefined,
        message: 'تراکنش تایید شد.',
      };
    }

    console.log(`[PARSIAN] Payment verification failed. Status: ${res.data.Status}, Message: ${res.data.Message}`);
    return {
      success: false,
      message: `خطای تایید Parsian (${res.data.Status}): ${res.data.Message || 'خطای نامشخص'}`,
    };
  }
}
