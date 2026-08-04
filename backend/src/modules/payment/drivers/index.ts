import { GatewayDriver } from '../gateway-driver.interface';
import { DummyDriver } from './dummy.driver';
import { MellatDriver, MellatDriverConfig } from './mellat.driver';
import { ParsianDriver, ParsianDriverConfig } from './parsian.driver';

export interface DriverContext {
  providerCode: string;
  environment: 'production' | 'sandbox';
  credentials?: Record<string, any>;
  baseUrl?: string;
}

/**
 * Factory: creates the correct GatewayDriver for the given provider.
 */
export function createDriver(ctx: DriverContext): GatewayDriver {
  switch (ctx.providerCode) {
    case 'dummy':
      return new DummyDriver(ctx.baseUrl);
    case 'mellat': {
      const creds = ctx.credentials ?? {};
      return new MellatDriver({
        terminalId: creds.terminalId ?? '',
        username: creds.username ?? '',
        password: creds.password ?? '',
        environment: ctx.environment,
      });
    }
    case 'parsian': {
      const creds = ctx.credentials ?? {};
      return new ParsianDriver({
        merchantId: creds.merchantId ?? '',
        password: creds.password ?? '',
        environment: ctx.environment,
      });
    }
    default:
      return new DummyDriver(ctx.baseUrl);
  }
}

export { GatewayDriver } from '../gateway-driver.interface';
export { DummyDriver } from './dummy.driver';
export { MellatDriver } from './mellat.driver';
export { ParsianDriver } from './parsian.driver';
