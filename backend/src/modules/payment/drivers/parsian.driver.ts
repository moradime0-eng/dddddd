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

const ENDPOINTS = {
  production: 'https://pec.shaparak.ir/NewIPG/Service.asmx',
  sandbox: 'https://pec.shaparak.ir/NewIPG/Service.asmx',
};

function soapEnvelope(method: string, body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:pec="http://tempuri.org/">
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

function soapCall(endpoint: string, method: string, body: string, timeoutMs: number): Promise<{ statusCode: number; xml: string }> {
  const payload = soapEnvelope(method, body);
  return new Promise((resolve, reject) => {
    const doRequest = (reqUrl: URL, redirectCount = 0) => {
      if (redirectCount > 5) { reject(new Error('Too many redirects')); return; }
      const lib = reqUrl.protocol === 'https:' ? https : http;
      console.log(`[PARSIAN_SOAP] ${redirectCount > 0 ? '(redirect ' + redirectCount + ') ' : ''}POST ${reqUrl.href}`);
      const req = lib.request(
        {
          method: 'POST',
          hostname: reqUrl.hostname,
          port: reqUrl.port || (reqUrl.protocol === 'https:' ? 443 : 80),
          path: reqUrl.pathname + reqUrl.search,
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            SOAPAction: `"http://tempuri.org/${method}"`,
            'Content-Length': Buffer.byteLength(payload),
            'Accept': 'text/xml',
          },
          timeout: timeoutMs,
        },
        (res) => {
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            const redirectUrl = new URL(res.headers.location, `${reqUrl.protocol}//${reqUrl.host}`);
            console.log(`[PARSIAN_SOAP] Redirect ${res.statusCode} -> ${redirectUrl.href}`);
            res.resume();
            doRequest(redirectUrl, redirectCount + 1);
            return;
          }
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => {
            console.log(`[PARSIAN_SOAP] Response status: ${res.statusCode}, body length: ${data.length}`);
            if (data.length < 500) console.log(`[PARSIAN_SOAP] Body: ${data}`);
            resolve({ statusCode: res.statusCode ?? 0, xml: data });
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error('TIMEOUT')));
      req.on('error', (err) => {
        console.log(`[PARSIAN_SOAP] Error: ${err.message}`);
        reject(err);
      });
      req.write(payload);
      req.end();
    };
    doRequest(new URL(endpoint));
  });
}

export interface ParsianDriverConfig {
  merchantId: string;
  password: string;
  environment?: 'production' | 'sandbox';
}

export class ParsianDriver implements GatewayDriver {
  private config: ParsianDriverConfig;
  private environment: 'production' | 'sandbox';

  constructor(config: ParsianDriverConfig) {
    this.config = config;
    this.environment = config.environment ?? 'production';
  }

  private get endpoint(): string {
    return ENDPOINTS[this.environment] ?? ENDPOINTS.production;
  }

  async createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult> {
    const body = `
      <req:MerchantId>${this.config.merchantId}</req:MerchantId>
      <req:Amount>${Math.round(input.amount)}</req:Amount>
      <req:CallBackUrl>${input.callbackUrl}</req:CallBackUrl>
      <req:OrderId>${input.authority}</req:OrderId>
      <req:AdditionalData>${input.description ?? ''}</req:AdditionalData>`;

    const res = await soapCall(this.endpoint, 'SalePaymentRequest', body, 30000);
    const token = extractTag(res.xml, 'Token');
    const status = extractTag(res.xml, 'Status');

    if (status === '0' && token) {
      const paymentUrl = `https://pec.shaparak.ir/NewIPG/?Token=${token}`;
      return { success: true, paymentUrl, token, message: 'درخواست پرداخت با موفقیت ایجاد شد.' };
    }

    return {
      success: false,
      paymentUrl: '',
      message: `خطای Parsian: ${status}`,
      details: {
        providerCode: 'parsian',
        statusCode: status,
        rawResponse: res.xml,
      },
    };
  }

  async verifyPayment(input: VerifyPaymentInput): Promise<VerifyPaymentResult> {
    const body = `
      <req:MerchantId>${this.config.merchantId}</req:MerchantId>
      <req:Token>${input.authority}</req:Token>`;

    const res = await soapCall(this.endpoint, 'SaleConfirmationRequest', body, 30000);
    const status = extractTag(res.xml, 'Status');
    const rrn = extractTag(res.xml, 'RRN');

    if (status === '0') {
      return { success: true, referenceNumber: rrn ?? input.authority, gatewayTrackingCode: rrn ?? undefined, message: 'تراکنش تایید شد.' };
    }

    return { success: false, message: `خطای تایید Parsian: ${status}` };
  }
}
