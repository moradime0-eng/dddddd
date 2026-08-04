import { ProviderDefinition } from './provider-config.models';
import { MELLAT_PROVIDER } from './mellat';

// ============================================================================
// PROVIDER DEFINITIONS REGISTRY
// ----------------------------------------------------------------------------
// The single source of truth for all provider terminal configurations.
// To add a new provider (Parsian, Saman, Pasargad, SEP, Iran Kish, ZarinPal,
// IDPay, ...): create its definition file and append it here. The dynamic
// terminal form reads from this registry — Angular components are untouched.
// ============================================================================

export const PROVIDER_DEFINITIONS: ProviderDefinition[] = [
  MELLAT_PROVIDER
  // Parsian, Saman, Pasargad, SEP, Iran Kish, ZarinPal, IDPay ... go here.
];

const PROVIDER_MAP: Record<string, ProviderDefinition> = PROVIDER_DEFINITIONS.reduce(
  (acc, def) => {
    acc[def.code] = def;
    return acc;
  },
  {} as Record<string, ProviderDefinition>
);

export function getProviderDefinition(code: string): ProviderDefinition | undefined {
  return PROVIDER_MAP[code];
}

export function listProviderDefinitions(): ProviderDefinition[] {
  return PROVIDER_DEFINITIONS;
}
