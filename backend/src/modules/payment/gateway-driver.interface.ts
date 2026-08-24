export interface CreatePaymentInput {
  amount: number;
  authority: string;
  callbackUrl: string;
  description?: string;
}

export interface CreatePaymentResult {
  success: boolean;
  paymentUrl: string;
  token?: string;
  message?: string;
  details?: unknown;
}

export interface VerifyPaymentInput {
  authority: string;
  amount: number;
}

export interface VerifyPaymentResult {
  success: boolean;
  referenceNumber?: string;
  gatewayTrackingCode?: string;
  message?: string;
}

export interface GatewayDriver {
  createPayment(input: CreatePaymentInput): Promise<CreatePaymentResult>;
  verifyPayment(input: VerifyPaymentInput): Promise<VerifyPaymentResult>;
}
