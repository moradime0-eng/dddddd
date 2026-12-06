/// <reference types="jest" />

jest.mock('../config/nikpal', () => {
  const actual = jest.requireActual('../config/nikpal');
  const config = {
    apiKey: 'test-api-key',
    baseUrl: 'http://localhost:3000',
    callbackUrl: 'http://localhost:5000/api/v1/payment/callback',
    frontendSuccessUrl: 'http://localhost:4200/payment/success',
    frontendFailureUrl: 'http://localhost:4200/payment/failure',
    frontendPendingUrl: 'http://localhost:4200/payment/pending',
    isPaymentEnabled: true,
    isProduction: false,
    timeoutMs: 15000,
    timeout: 15000,
    maxRetries: 2,
  };
  return { ...actual, nikpalConfig: config, default: config };
});

import { nikpalService } from '../services/nikpal.service';

describe('NikPal server adapter', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('uses the documented Verify endpoint and validates the returned association', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          paymentId: 'P-123',
          orderId: 'ORD-123',
          status: 'PAID',
          amount: 250000,
          referenceId: 'REF-123',
        },
      }),
    });
    globalThis.fetch = fetchMock as typeof fetch;

    await expect(nikpalService.verifyPayment('P-123')).resolves.toEqual({
      paymentId: 'P-123',
      orderId: 'ORD-123',
      status: 'PAID',
      amount: 250000,
      referenceId: 'REF-123',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:3000/api/v1/payments/P-123/verify');
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(init.headers.Authorization).toBe('Bearer test-api-key');
  });

  it('uses the documented read-only Get Status endpoint', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          paymentId: 'P-456',
          orderId: 'ORD-456',
          status: 'PENDING',
          amount: 100000,
        },
      }),
    }) as typeof fetch;

    await expect(nikpalService.getPaymentStatus('P-456')).resolves.toMatchObject({
      paymentId: 'P-456',
      orderId: 'ORD-456',
      status: 'PENDING',
      amount: 100000,
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/v1/payments/P-456',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('does not retry Create Payment after a server failure', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ success: false, code: 'PAYMENT_CREATE_FAILED' }),
    });
    globalThis.fetch = fetchMock as typeof fetch;

    await expect(
      nikpalService.createPayment({
        amountToman: 25000,
        orderId: 'ORD-789',
        callbackUrl: 'http://localhost:5000/api/v1/payment/callback',
      }),
    ).rejects.toMatchObject({ statusCode: 503, retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
