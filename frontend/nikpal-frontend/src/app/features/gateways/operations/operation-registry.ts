import { OperationDef, OperationKind, OperationParamDef } from './operations.models';

// ============================================================================
// PROVIDER-AWARE OPERATION REGISTRY
// ----------------------------------------------------------------------------
// Adding a new provider or a new operation requires NO changes in any component.
// 1. New provider  -> add its code to `PROVIDER_CODES` (or rely on registry).
// 2. New operation -> append to `OPERATION_DEFS`.
// 3. Provider gap  -> list the code in `unsupportedProviders` / `supportedProviders`.
// The UI reads this list and disables unsupported operations automatically.
// ============================================================================

const COMMON_PARAMS: OperationParamDef[] = [
  { key: 'terminalId', labelKey: 'gateway.ops.params.terminalId', type: 'text', required: true, providerScoped: true },
  { key: 'merchantId', labelKey: 'gateway.ops.params.merchantId', type: 'text', providerScoped: true },
  { key: 'amount', labelKey: 'gateway.ops.params.amount', type: 'amount', required: true },
  { key: 'currency', labelKey: 'gateway.ops.params.currency', type: 'select', defaultValue: 'IRR',
    options: [
      { value: 'IRR', labelKey: 'gateway.ops.currency.irr' },
      { value: 'IRT', labelKey: 'gateway.ops.currency.irt' }
    ] },
  { key: 'orderId', labelKey: 'gateway.ops.params.orderId', type: 'text' },
  { key: 'timeout', labelKey: 'gateway.ops.params.timeout', type: 'number', defaultValue: 30000 },
  { key: 'description', labelKey: 'gateway.ops.params.description', type: 'textarea' },
  { key: 'advancedPayload', labelKey: 'gateway.ops.params.advancedPayload', type: 'json' }
];

function pick(...keys: string[]): OperationParamDef[] {
  return COMMON_PARAMS.filter((p) => keys.includes(p.key));
}

export const OPERATION_DEFS: OperationDef[] = [
  {
    kind: 'connection_test',
    labelKey: 'gateway.ops.operations.connection_test',
    icon: 'cable',
    descriptionKey: 'gateway.ops.descriptions.connection_test',
    params: pick('terminalId', 'merchantId', 'timeout', 'advancedPayload')
  },
  {
    kind: 'purchase',
    labelKey: 'gateway.ops.operations.purchase',
    icon: 'shopping_cart',
    descriptionKey: 'gateway.ops.descriptions.purchase',
    params: pick('terminalId', 'merchantId', 'amount', 'currency', 'orderId', 'description', 'timeout', 'advancedPayload')
  },
  {
    kind: 'verify',
    labelKey: 'gateway.ops.operations.verify',
    icon: 'verified',
    descriptionKey: 'gateway.ops.descriptions.verify',
    params: pick('terminalId', 'merchantId', 'amount', 'currency', 'orderId', 'rrn', 'referenceNumber', 'trackingNumber', 'timeout', 'advancedPayload')
  },
  {
    kind: 'reverse',
    labelKey: 'gateway.ops.operations.reverse',
    icon: 'undo',
    descriptionKey: 'gateway.ops.descriptions.reverse',
    params: pick('terminalId', 'merchantId', 'amount', 'currency', 'orderId', 'rrn', 'referenceNumber', 'timeout', 'advancedPayload')
  },
  {
    kind: 'refund',
    labelKey: 'gateway.ops.operations.refund',
    icon: 'replay',
    descriptionKey: 'gateway.ops.descriptions.refund',
    params: pick('terminalId', 'merchantId', 'amount', 'currency', 'orderId', 'rrn', 'referenceNumber', 'trackingNumber', 'timeout', 'advancedPayload')
  },
  {
    kind: 'inquiry',
    labelKey: 'gateway.ops.operations.inquiry',
    icon: 'search',
    descriptionKey: 'gateway.ops.descriptions.inquiry',
    params: pick('terminalId', 'merchantId', 'orderId', 'rrn', 'referenceNumber', 'trackingNumber', 'advancedPayload')
  },
  {
    kind: 'settlement_inquiry',
    labelKey: 'gateway.ops.operations.settlement_inquiry',
    icon: 'account_balance_wallet',
    descriptionKey: 'gateway.ops.descriptions.settlement_inquiry',
    params: pick('terminalId', 'merchantId', 'advancedPayload')
  },
  {
    kind: 'token_request',
    labelKey: 'gateway.ops.operations.token_request',
    icon: 'vpn_key',
    descriptionKey: 'gateway.ops.descriptions.token_request',
    params: pick('terminalId', 'merchantId', 'amount', 'currency', 'orderId', 'timeout', 'advancedPayload')
  },
  {
    kind: 'health_check',
    labelKey: 'gateway.ops.operations.health_check',
    icon: 'monitor_heart',
    descriptionKey: 'gateway.ops.descriptions.health_check',
    params: pick('terminalId', 'timeout', 'advancedPayload')
  }
];

// Extra params that are not part of the common set above.
OPERATION_DEFS.forEach((op) => {
  if (op.kind === 'verify' || op.kind === 'reverse' || op.kind === 'refund') {
    op.params.splice(
      op.params.findIndex((p) => p.key === 'orderId') + 1,
      0,
      { key: 'rrn', labelKey: 'gateway.ops.params.rrn', type: 'text', providerScoped: true },
      { key: 'referenceNumber', labelKey: 'gateway.ops.params.referenceNumber', type: 'text', providerScoped: true },
      { key: 'trackingNumber', labelKey: 'gateway.ops.params.trackingNumber', type: 'text', providerScoped: true }
    );
  }
});

export const OPERATION_MAP: Record<OperationKind, OperationDef> = OPERATION_DEFS.reduce(
  (acc, op) => {
    acc[op.kind] = op;
    return acc;
  },
  {} as Record<OperationKind, OperationDef>
);

export function isOperationSupported(op: OperationDef, providerCode: string): boolean {
  if (op.unsupportedProviders?.includes(providerCode)) return false;
  if (op.supportedProviders && !op.supportedProviders.includes(providerCode)) return false;
  return true;
}

export function supportedOperationsFor(providerCode: string): OperationDef[] {
  return OPERATION_DEFS.filter((op) => isOperationSupported(op, providerCode));
}
