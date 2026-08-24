import { Schema, model, HydratedDocument } from 'mongoose';

export type TransactionStatus = 'CREATED' | 'PENDING' | 'SUCCESS' | 'FAILED' | 'CANCELED' | 'VERIFIED';
export type SettlementStatus = 'UNSETTLED' | 'SETTLING' | 'SETTLED';

export interface TransactionAttrs {
  merchantId: string;
  gatewayId: string;
  terminalId?: string;
  authority: string;
  amount: number;
  status: TransactionStatus;
  settlementStatus: SettlementStatus;
  settlementBatchId?: string;
  paymentUrl?: string;
  callbackUrl: string;
  description?: string;
  referenceNumber?: string;
  gatewayTrackingCode?: string;
  paidAt?: Date;
}

export type TransactionDocument = HydratedDocument<TransactionAttrs>;

const transactionSchema = new Schema<TransactionAttrs>(
  {
    merchantId: { type: String, required: true, index: true },
    gatewayId: { type: String, required: true, index: true },
    terminalId: { type: String, index: true },
    authority: { type: String, required: true, unique: true, index: true },
    amount: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ['CREATED', 'PENDING', 'SUCCESS', 'FAILED', 'CANCELED', 'VERIFIED'],
      default: 'CREATED',
      index: true,
    },
    settlementStatus: {
      type: String,
      enum: ['UNSETTLED', 'SETTLING', 'SETTLED'],
      default: 'UNSETTLED',
      index: true,
    },
    settlementBatchId: { type: String, index: true },
    paymentUrl: { type: String },
    callbackUrl: { type: String, required: true },
    description: { type: String },
    referenceNumber: { type: String, index: true },
    gatewayTrackingCode: { type: String },
    paidAt: { type: Date },
  },
  { timestamps: true }
);

// Compound indexes for settlement queries
transactionSchema.index({ settlementStatus: 1, createdAt: 1 });
transactionSchema.index({ merchantId: 1, settlementStatus: 1 });
transactionSchema.index({ settlementBatchId: 1 });

export const TransactionModel = model<TransactionAttrs>('Transaction', transactionSchema);
