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

const NAMESPACE = 'http://interfaces.core.sw.bps.com/';
const ENDPOINTS = {
  production: 'https://bpm.shaparak.ir/pgwchannel/services/pgw?wsdl',
  sandbox: 'https://bpm.shaparak.ir/pgwchannel/services/pgw?wsdl',
};

function esc(v: unknown): string {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function soapEnvelope(method: string, body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:int="${NAMESPACE}">
  <soapenv:Header/>
  <soapenv:Body>
    <int:${method}>
      ${body}
    </int:${method}>
  </soapenv:Body>
</soapenv:Envelope>`;
}

function extractTag(xml: string, tag: string): string | null {
  // Match <return>...</return> or <ns:return>...</ns:return> — any namespace prefix
  const re = new RegExp(`<[^>]*\\b${tag}\\b[^>]*>([\\s\\S]*?)</[^>]*\\b${tag}\\b[^>]*>`, 'i');
  const m = xml.match(re);
  return m ? m[1].trim() : null;
}

function soapCall(endpoint: string, method: string, body: string, timeoutMs: number): Promise<{ statusCode: number; xml: string }> {
  const url = new URL(endpoint);
  const payload = soapEnvelope(method, body);
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        method: 'POST',
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          SOAPAction: `"${NAMESPACE}${method}"`,
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, xml: data }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function localDate(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function localTime(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Returns the server-generated numeric orderId, falling back to a timestamp-based
 * value only if the caller did not provide one (defensive — normally the payment
 * service always supplies a unique orderId from the MongoDB counter).
 */
function resolveNumericOrderId(orderId?: string): string {
  if (orderId && /^\d+$/.test(orderId)) {
    return orderId;
  }
  return String(Date.now());
}

/**
 * Parses the raw <return> value from a Mellat SOAP response.
 *
 * Rules:
 * - If the value contains a comma: split into [statusCode, refId].
 * - If the value contains no comma: statusCode = entire value, refId = null.
 *
 * Examples:
 *   "421"          -> { statusCode: "421", refId: null }
 *   "0,123456789"  -> { statusCode: "0",   refId: "123456789" }
 */
export function parseMellatReturn(raw: string): { statusCode: string; refId: string | null } {
  const trimmed = raw.trim();
  if (trimmed.includes(',')) {
    const [statusCode, ...rest] = trimmed.split(',');
    return { statusCode: statusCode || '', refId: rest.join(',') || null };
  }
  return { statusCode: trimmed, refId: null };
}

export interface MellatDriverConfig {
  terminalId: string;
  username: string;
  password: string;
  environment?: 'production' | 'sandbox';
}

export class MellatDriver implements GatewayDriver {
  private config: MellatDriverConfig;
  private environment: 'production' | 'sandbox';

  constructor(config: MellatDriverConfig) {
    this.config = config;
    this.environment = config.environment ?? 'production';
  }

  private get endpoint(): string {
    return ENDPOINTS[this.environment] ?? ENDPOINTS.production;
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    try {
      // Validate required fields before sending SOAP
      const errors: string[] = [];
      if (!this.config.terminalId || !this.config.terminalId.trim()) {
        errors.push('Terminal ID is not configured.');
      }
      if (!this.config.username || !this.config.username.trim()) {
        errors.push('Username is not configured.');
      }
      if (!this.config.password || !this.config.password.trim()) {
        errors.push('Password is not configured.');
      }
      if (!input.amount || input.amount <= 0) {
        errors.push('Amount is invalid.');
      }
      if (!input.callbackUrl || !input.callbackUrl.trim()) {
        errors.push('Callback URL is missing.');
      }

      if (errors.length > 0) {
        const msg = errors.join(' ');
        console.log('=== MELLAT VALIDATION ERROR ===');
        console.log(msg);
        console.log('===============================');
        return { success: false, paymentUrl: '', message: msg, details: { errors } };
      }

      // Use the server-generated numeric orderId (Mellat requires a Long integer)
      const numericOrderId = resolveNumericOrderId(input.orderId);

      const body = `
      <terminalId>${esc(this.config.terminalId)}</terminalId>
      <userName>${esc(this.config.username)}</userName>
      <userPassword>${esc(this.config.password)}</userPassword>
      <orderId>${esc(numericOrderId)}</orderId>
      <amount>${esc(Math.round(input.amount))}</amount>
      <localDate>${esc(localDate())}</localDate>
      <localTime>${esc(localTime())}</localTime>
      <additionalData></additionalData>
      <callBackUrl>${esc(input.callbackUrl)}</callBackUrl>
      <payerId>0</payerId>`;

      console.log('=== MELLAT SOAP REQUEST ===');
      console.log(soapEnvelope('bpPayRequest', body));
      console.log('============================');
      const res = await soapCall(this.endpoint, 'bpPayRequest', body, 30000);
      console.log('=== MELLAT SOAP RESPONSE ===');
      console.log(res.xml);
      console.log('=============================');
      const rawTag = extractTag(res.xml, 'return');
      if (rawTag === null) {
        const msg = `<return> tag not found in SOAP response. HTTP status: ${res.statusCode}`;
        console.log('=== MELLAT PARSE ERROR ===');
        console.log(msg);
        console.log('==========================');
        return {
          success: false,
          paymentUrl: '',
          message: `خطای Mellat: ${msg}`,
          details: {
            providerCode: 'mellat',
            statusCode: '',
            rawResponse: res.xml,
          },
        };
      }
      const raw = rawTag;
      const parsed = parseMellatReturn(raw);
      const code = parsed.statusCode;
      const refId = parsed.refId;

      console.log('=== MELLAT PARSED RESPONSE ===');
      console.log(`rawReturn: "${raw}"`);
      console.log(`statusCode: "${code}"`);
      console.log(`refId: ${refId === null ? 'null' : `"${refId}"`}`);
      console.log('==============================');

      if (code === '0' && refId) {
        const paymentUrl = `https://bpm.shaparak.ir/pgwchannel/startpay.mellat?RefId=${refId}`;
        return { success: true, paymentUrl, token: refId, message: 'درخواست پرداخت با موفقیت ایجاد شد.' };
      }

      return {
        success: false,
        paymentUrl: '',
        message: `خطای Mellat: ${code}`,
        details: {
          providerCode: 'mellat',
          statusCode: code,
          rawResponse: res.xml,
        },
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.log('=== MELLAT NETWORK ERROR ===');
      console.log(errorMsg);
      console.log('============================');
      return {
        success: false,
        paymentUrl: '',
        message: `خطای شبکه Mellat: ${errorMsg}`,
        details: {
          providerCode: 'mellat',
          statusCode: '',
          error: errorMsg,
        },
      };
    }
  }

  async verifyPayment(input: VerifyPaymentInput): Promise<VerifyPaymentResult> {
    try {
      const body = `
      <terminalId>${esc(this.config.terminalId)}</terminalId>
      <userName>${esc(this.config.username)}</userName>
      <userPassword>${esc(this.config.password)}</userPassword>
      <orderId>0</orderId>
      <saleOrderId>0</saleOrderId>
      <saleReferenceId>${esc(input.authority)}</saleReferenceId>`;

      const res = await soapCall(this.endpoint, 'bpVerifyRequest', body, 30000);
      const rawTag = extractTag(res.xml, 'return');
      if (rawTag === null) {
        return {
          success: false,
          providerCode: 'mellat',
          statusCode: '',
          rawResponse: res.xml,
          message: `<return> not found in verify response. HTTP ${res.statusCode}`,
          details: { providerCode: 'mellat', statusCode: '', rawResponse: res.xml },
        };
      }
      const parsed = parseMellatReturn(rawTag);
      const code = parsed.statusCode;

      if (code === '0') {
        return {
          success: true,
          referenceNumber: input.authority,
          providerCode: 'mellat',
          statusCode: code,
          rawResponse: res.xml,
          message: 'تراکنش تایید شد.',
          details: { providerCode: 'mellat', statusCode: code, rawResponse: res.xml },
        };
      }

      return {
        success: false,
        providerCode: 'mellat',
        statusCode: code,
        rawResponse: res.xml,
        message: `خطای تایید: ${code}`,
        details: { providerCode: 'mellat', statusCode: code, rawResponse: res.xml },
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        providerCode: 'mellat',
        statusCode: 'TIMEOUT',
        rawResponse: errorMsg,
        message: `خطای شبکه در تایید: ${errorMsg}`,
        details: { providerCode: 'mellat', statusCode: 'TIMEOUT', rawResponse: errorMsg },
      };
    }
  }
}
