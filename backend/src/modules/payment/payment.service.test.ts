import { resolvePaymentDriverContext } from './payment.service';

describe('payment driver fallback', () => {
  it('falls back to the dummy driver when a production gateway is missing credentials', () => {
    const result = resolvePaymentDriverContext({
      gateway: { providerCode: 'mellat', environment: 'production' },
      credentials: {},
      inputSandbox: false,
    });

    expect(result.providerCode).toBe('dummy');
    expect(result.environment).toBe('sandbox');
    expect(result.shouldUseSandboxFallback).toBe(true);
  });

  it('falls back to the dummy driver when the real provider rejects the payment request', () => {
    const result = resolvePaymentDriverContext({
      gateway: { providerCode: 'mellat', environment: 'production' },
      credentials: { terminalId: '123', username: 'user', password: 'pass' },
      inputSandbox: false,
      providerFailure: true,
    });

    expect(result.providerCode).toBe('dummy');
    expect(result.environment).toBe('sandbox');
    expect(result.shouldUseSandboxFallback).toBe(true);
  });

  it('keeps the real provider when its credentials are configured', () => {
    const result = resolvePaymentDriverContext({
      gateway: { providerCode: 'mellat', environment: 'production' },
      credentials: { terminalId: '123', username: 'user', password: 'pass' },
      inputSandbox: false,
    });

    expect(result.providerCode).toBe('mellat');
    expect(result.environment).toBe('production');
    expect(result.shouldUseSandboxFallback).toBe(false);
  });
});
