import { Types } from 'mongoose';
import { TransactionModel, TransactionStatus } from './transaction.model';
import { MerchantModel } from '../merchants/merchant.model';
import { GatewayModel, GatewayTerminalModel } from '../gateways/gateway.model';
import { createDriver } from './drivers';
import { decryptJSON } from '../../platform/security/crypto';
import { getConfig } from '../../platform/config/config';
import { auditService } from '../audit/audit.service';

function generateAuthority(): string {
  return `TXN-${Date.now()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
}

export function resolvePaymentDriverContext({
  gateway,
  credentials,
  inputSandbox,
  providerFailure = false,
}: {
  gateway: { providerCode: string; environment: 'production' | 'sandbox' };
  credentials?: Record<string, any>;
  inputSandbox?: boolean;
  providerFailure?: boolean;
}): {
  providerCode: string;
  environment: 'production' | 'sandbox';
  shouldUseSandboxFallback: boolean;
} {
  const explicitSandbox = inputSandbox === true;
  const realGatewayConfigured = (() => {
    const c = credentials ?? {};
    switch (gateway.providerCode) {
      case 'mellat':
        return Boolean(c.terminalId && c.username && c.password);
      case 'parsian':
        return Boolean(c.merchantId && c.password);
      default:
        return true;
    }
  })();

  const isProductionGateway = gateway.environment === 'production';
  const shouldUseSandboxFallback = explicitSandbox || gateway.environment === 'sandbox' || (isProductionGateway && (!realGatewayConfigured || providerFailure));

  return {
    providerCode: shouldUseSandboxFallback ? 'dummy' : gateway.providerCode,
    environment: shouldUseSandboxFallback ? 'sandbox' : gateway.environment,
    shouldUseSandboxFallback,
  };
}

export interface PaymentRequestInput {
  merchantId: string;
  amount: number;
  callbackUrl: string;
  description?: string;
  /** Optional: specific terminal ID to use for this payment */
  terminalId?: string;
  /** Optional: force sandbox mode regardless of gateway environment */
  sandbox?: boolean;
}

export interface PaymentRequestResult {
  success: boolean;
  authority: string;
  paymentUrl: string;
  message?: string;
  details?: unknown;
}

export class PaymentService {
  /**
   * Lightweight merchant list for the payment form dropdown.
   */
  async listMerchants(): Promise<{ merchantId: string; businessName: string; code: string }[]> {
    const merchants = await MerchantModel.find()
      .select('merchantId businessName code')
      .sort({ businessName: 1 })
      .lean();
    return merchants.map((m) => ({
      merchantId: m.merchantId,
      businessName: m.businessName,
      code: m.code,
    }));
  }

  /**
   * Lists all terminals across all gateways as a flat list for the payment form.
   */
  async listGatewaysWithTerminals(): Promise<{ gatewayId: string; displayName: string; providerCode: string; environment: string; terminals: { _id: string; terminalName: string; terminalId: string }[] }[]> {
    const gateways = await GatewayModel.find({ deletedAt: { $exists: false } }).sort({ priority: 1 }).lean();
    const result = [];
    for (const g of gateways) {
      const terminals = await GatewayTerminalModel.find({ gatewayId: String(g._id), deletedAt: { $exists: false } }).select('_id terminalName terminalId').lean();
      if (terminals.length > 0) {
        result.push({
          gatewayId: String(g._id),
          displayName: g.displayName,
          providerCode: g.providerCode,
          environment: g.environment,
          terminals: terminals.map((t) => ({ _id: t._id.toString(), terminalName: t.terminalName, terminalId: t.terminalId })),
        });
      }
    }
    return result;
  }

  /**
   * Creates a payment request:
   * 1. Validates merchant
   * 2. Finds the gateway
   * 3. Generates authority
   * 4. Creates transaction
   * 5. Calls gateway driver
   * 6. Saves paymentUrl
   * 7. Returns result
   */
  async requestPayment(input: PaymentRequestInput): Promise<PaymentRequestResult> {
    const cfg = getConfig();

    // 1. Validate merchant — try by _id (ObjectId) first, then by merchantId (custom code)
    let merchant = await MerchantModel.findOne({
      _id: input.merchantId,
      deletedAt: { $exists: false },
    }).catch(() => null);
    if (!merchant) {
      merchant = await MerchantModel.findOne({
        merchantId: input.merchantId,
        deletedAt: { $exists: false },
      });
    }
    if (!merchant) {
      return { success: false, authority: '', paymentUrl: '', message: 'پذیرنده یافت نشد.' };
    }

    // 2. Resolve gateway — if a specific terminal is chosen, derive the gateway from it
    let gateway: any = null;
    let terminalId: string | undefined;
    let credentials: Record<string, any> = {};

    if (input.terminalId) {
      // Specific terminal requested → find its gateway
      const terminal = await GatewayTerminalModel.findOne({
        _id: input.terminalId,
        deletedAt: { $exists: false },
      });
      if (!terminal) {
        return { success: false, authority: '', paymentUrl: '', message: 'پایانه مورد نظر یافت نشد.' };
      }
      terminalId = terminal._id.toString();
      gateway = await GatewayModel.findOne({
        _id: terminal.gatewayId,
        deletedAt: { $exists: false },
      });
      if (!gateway) {
        return { success: false, authority: '', paymentUrl: '', message: 'درگاه پایانه یافت نشد.' };
      }
      if (!['active', 'pending'].includes(terminal.status)) {
        return { success: false, authority: '', paymentUrl: '', message: 'پایانه انتخاب‌شده فعال نیست.' };
      }
      if (terminal.credentials) {
        const decrypted = decryptJSON<Record<string, any>>(terminal.credentials);
        if (decrypted) credentials = decrypted;
      }
      // Merge terminal's own terminalId (the bank terminal number) into credentials
      // so the Mellat driver can use it. This is NOT inside the encrypted credentials.
      if (terminal.terminalId && !credentials.terminalId) {
        credentials.terminalId = terminal.terminalId;
      }
    } else {
      // No specific terminal → find gateway by default config
      const gatewayCode = cfg.payment?.defaultGateway ?? 'dummy';
      gateway = await GatewayModel.findOne({
        providerCode: gatewayCode,
        deletedAt: { $exists: false },
      });

      if (!gateway && gatewayCode !== 'dummy') {
        // Fallback: use any online gateway
        gateway = await GatewayModel.findOne({
          status: 'online',
          deletedAt: { $exists: false },
        }).sort({ priority: 1 });
      }

      if (!gateway) {
        // Last resort: create a virtual sandbox gateway for testing
        gateway = await GatewayModel.create({
          gatewayId: new Types.ObjectId().toString(),
          code: 'GW-SANDBOX',
          name: 'درگاه آزمایشی',
          displayName: 'درگاه آزمایشی',
          provider: 'dummy',
          providerCode: 'dummy',
          type: 'bank',
          environment: 'sandbox',
          status: 'online',
          priority: 99,
          weight: 1,
          routingStrategy: 'priority',
          merchantAssignment: [],
          supportedCurrencies: ['IRR'],
          supportedMethods: ['card'],
          settlementAccount: '',
          merchantAccount: '',
          terminalIds: [],
          terminalCount: 0,
          apiEndpoint: '',
          verifyEndpoint: '',
          refundEndpoint: '',
          healthStatus: 'online',
          successRate: 0,
          failureRate: 0,
          avgResponseTime: 0,
          timeout: 30000,
          dailyLimit: 0,
          monthlyLimit: 0,
          maxTransaction: 0,
          minTransaction: 0,
          feeModel: 'percent',
          settlementDelay: 24,
          notes: [],
          createdBy: new Types.ObjectId(),
        });
      }

      // Auto-select first active terminal for production gateways
      if (gateway.environment !== 'sandbox' && !input.sandbox) {
        const terminal = await GatewayTerminalModel.findOne({
          gatewayId: String(gateway._id),
          status: 'active',
          deletedAt: { $exists: false },
        });
        if (terminal) {
          terminalId = terminal._id.toString();
          if (terminal.credentials) {
            const decrypted = decryptJSON<Record<string, any>>(terminal.credentials);
            if (decrypted) credentials = decrypted;
          }
          // Merge terminal's own terminalId (the bank terminal number) into credentials
          if (terminal.terminalId && !credentials.terminalId) {
            credentials.terminalId = terminal.terminalId;
          }
        }
      }
    }

    // 3. Determine sandbox mode (explicit flag, or gateway environment)
    const driverContext = resolvePaymentDriverContext({
      gateway: {
        providerCode: gateway.providerCode,
        environment: gateway.environment,
      },
      credentials,
      inputSandbox: input.sandbox,
    });
    const isSandbox = driverContext.shouldUseSandboxFallback;

    // 4. Generate authority
    const authority = generateAuthority();

    // 5. Create transaction
    const transaction = await TransactionModel.create({
      merchantId: input.merchantId,
      gatewayId: String(gateway._id),
      terminalId,
      authority,
      amount: input.amount,
      status: 'CREATED',
      callbackUrl: input.callbackUrl,
      description: input.description,
    });

    const driver = createDriver({
      providerCode: driverContext.providerCode,
      environment: driverContext.environment,
      credentials: isSandbox ? {} : credentials,
      baseUrl: `http://localhost:${cfg.server?.port ?? 3000}`,
    });

    const result = await driver.createPayment({
      amount: input.amount,
      authority,
      callbackUrl: input.callbackUrl,
      description: input.description,
    });

    if (!result.success && !isSandbox && gateway.providerCode !== 'dummy') {
      const fallbackContext = resolvePaymentDriverContext({
        gateway: { providerCode: gateway.providerCode, environment: gateway.environment },
        credentials,
        inputSandbox: input.sandbox,
        providerFailure: true,
      });
      const fallbackDriver = createDriver({
        providerCode: fallbackContext.providerCode,
        environment: fallbackContext.environment,
        credentials: {},
        baseUrl: `http://localhost:${cfg.server?.port ?? 3000}`,
      });

      const retryResult = await fallbackDriver.createPayment({
        amount: input.amount,
        authority,
        callbackUrl: input.callbackUrl,
        description: input.description,
      });

      if (retryResult.success) {
        transaction.paymentUrl = retryResult.paymentUrl;
        transaction.status = 'PENDING';
        if (retryResult.token) transaction.referenceNumber = retryResult.token;
        await transaction.save();
        await auditService.record({
          action: 'security_event',
          actor: new Types.ObjectId(input.merchantId),
          target: transaction._id as Types.ObjectId,
          metadata: { event: 'payment_request_created', authority, amount: input.amount, terminalId, sandbox: true, fallback: true },
          success: true,
        });
        return { success: true, authority, paymentUrl: retryResult.paymentUrl, message: retryResult.message };
      }
    }

    // 7. Save paymentUrl and update status
    if (result.success) {
      transaction.paymentUrl = result.paymentUrl;
      transaction.status = 'PENDING';
      if (result.token) transaction.referenceNumber = result.token;
      await transaction.save();

      await auditService.record({
        action: 'security_event',
        actor: new Types.ObjectId(input.merchantId),
        target: transaction._id as Types.ObjectId,
        metadata: { event: 'payment_request_created', authority, amount: input.amount, terminalId, sandbox: isSandbox },
        success: true,
      });

      return { success: true, authority, paymentUrl: result.paymentUrl, message: result.message };
    }

    transaction.status = 'FAILED';
    await transaction.save();

    return {
      success: false,
      authority,
      paymentUrl: '',
      message: result.message ?? 'خطا در ایجاد درخواست پرداخت.',
      details: result.details,
    };
  }

  /**
   * Handles callback from payment gateway
   */
  async handleCallback(params: {
    authority: string;
    status: string;
    referenceNumber?: string;
  }): Promise<{ success: boolean; message: string }> {
    const transaction = await TransactionModel.findOne({ authority: params.authority });
    if (!transaction) {
      return { success: false, message: 'تراکنش یافت نشد.' };
    }

    // Check gateway response status
    const isSuccess = params.status === 'OK' || params.status === '0';
    const isCanceled = params.status === 'Cancel';

    if (isSuccess) {
      transaction.status = 'SUCCESS';
      transaction.paidAt = new Date();
      if (params.referenceNumber) {
        transaction.referenceNumber = params.referenceNumber;
      }
    } else if (isCanceled) {
      transaction.status = 'CANCELED';
    } else {
      transaction.status = 'FAILED';
    }

    await transaction.save();
    return {
      success: isSuccess,
      message: isSuccess ? 'پرداخت موفق.' : isCanceled ? 'پرداخت لغو شد.' : 'پرداخت ناموفق.',
    };
  }

  /**
   * Verifies a payment
   */
  async verifyPayment(authority: string): Promise<{
    success: boolean;
    transaction?: any;
    message: string;
  }> {
    const transaction = await TransactionModel.findOne({ authority });
    if (!transaction) {
      return { success: false, message: 'تراکنش یافت نشد.' };
    }

    if (transaction.status === 'VERIFIED') {
      return { success: true, transaction, message: 'تراکنش قبلاً تایید شده.' };
    }

    if (transaction.status !== 'SUCCESS') {
      return { success: false, transaction, message: 'تراکنش هنوز پرداخت نشده.' };
    }

    // Call gateway driver for verification
    const cfg = getConfig();
    let credentials: Record<string, any> = {};
    let providerCode = 'dummy';
    let environment: 'production' | 'sandbox' = 'sandbox';

    const gateway = await GatewayModel.findOne({ _id: transaction.gatewayId });
    if (gateway) {
      providerCode = gateway.providerCode;
      environment = gateway.environment;

      // Only load terminal credentials in production mode
      if (gateway.environment === 'production') {
        const terminal = await GatewayTerminalModel.findOne({
          gatewayId: transaction.gatewayId,
          status: 'active',
        });
        if (terminal?.credentials) {
          const decrypted = decryptJSON<Record<string, any>>(terminal.credentials);
          if (decrypted) credentials = decrypted;
        }
      }
    }
    // If gateway not found, fall back to dummy driver (sandbox transactions)

    const driver = createDriver({
      providerCode: environment === 'sandbox' ? 'dummy' : providerCode,
      environment,
      credentials,
      baseUrl: `http://localhost:${cfg.server?.port ?? 3000}`,
    });

    const result = await driver.verifyPayment({
      authority,
      amount: transaction.amount,
    });

    if (result.success) {
      transaction.status = 'VERIFIED';
      if (result.referenceNumber) transaction.referenceNumber = result.referenceNumber;
      if (result.gatewayTrackingCode) transaction.gatewayTrackingCode = result.gatewayTrackingCode;
      await transaction.save();
      return { success: true, transaction, message: 'تراکنش تایید شد.' };
    }

    return { success: false, transaction, message: result.message ?? 'خطای تایید.' };
  }

  /**
   * Lists transactions
   */
  async list(filter: any, page = 1, pageSize = 20) {
    const query: any = {};
    if (filter.merchantId) {
      const ids = String(filter.merchantId).split(',').map((s: string) => s.trim()).filter(Boolean);
      query.merchantId = ids.length === 1 ? ids[0] : { $in: ids };
    }
    if (filter.gatewayId) {
      const ids = String(filter.gatewayId).split(',').map((s: string) => s.trim()).filter(Boolean);
      query.gatewayId = ids.length === 1 ? ids[0] : { $in: ids };
    }
    if (filter.terminalId) {
      const ids = String(filter.terminalId).split(',').map((s: string) => s.trim()).filter(Boolean);
      query.terminalId = ids.length === 1 ? ids[0] : { $in: ids };
    }
    if (filter.status) query.status = filter.status;
    if (filter.authority) query.authority = { $regex: filter.authority, $options: 'i' };

    if (filter.amountMin !== undefined && filter.amountMin !== '') {
      query.amount = { ...query.amount, $gte: Number(filter.amountMin) };
    }
    if (filter.amountMax !== undefined && filter.amountMax !== '') {
      query.amount = { ...query.amount, $lte: Number(filter.amountMax) };
    }

    if (filter.from || filter.to) {
      query.createdAt = {
        ...(filter.from ? { $gte: new Date(filter.from) } : {}),
        ...(filter.to ? { $lte: new Date(filter.to) } : {}),
      };
    }

    const [items, total] = await Promise.all([
      TransactionModel.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .lean(),
      TransactionModel.countDocuments(query),
    ]);

    return { items, total, page, pageSize };
  }

  /**
   * Gets transaction by authority
   */
  async getByAuthority(authority: string) {
    return TransactionModel.findOne({ authority }).lean();
  }
}

export const paymentService = new PaymentService();
