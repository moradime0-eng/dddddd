import { Schema, model, HydratedDocument } from 'mongoose';

export type BatchStatus = 'PREPARED' | 'PROCESSING' | 'SETTLED' | 'FAILED' | 'CANCELLED';

export interface SettlementBatchAttrs {
  merchantId: string;
  businessDate: string; // 'YYYY-MM-DD' in business timezone
  amount: number;
  transactionCount: number;
  status: BatchStatus;
  referenceNumber?: string;
  failureReason?: string;
  createdAt?: Date;
  processingStartedAt?: Date;
  settledAt?: Date;
}

export type SettlementBatchDocument = HydratedDocument<SettlementBatchAttrs>;

const settlementBatchSchema = new Schema<SettlementBatchAttrs>(
  {
    merchantId: { type: String, required: true, index: true },
    businessDate: { type: String, required: true }, // 'YYYY-MM-DD'
    amount: { type: Number, required: true, min: 0 },
    transactionCount: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ['PREPARED', 'PROCESSING', 'SETTLED', 'FAILED', 'CANCELLED'],
      default: 'PREPARED',
      index: true,
    },
    referenceNumber: { type: String },
    failureReason: { type: String },
    processingStartedAt: { type: Date },
    settledAt: { type: Date },
  },
  { timestamps: true },
);

// Multiple runs per business day are valid when new or previously failed
// transactions become eligible.
settlementBatchSchema.index({ merchantId: 1, businessDate: 1 });
settlementBatchSchema.index({ status: 1, createdAt: 1 });

export const SettlementBatchModel = model<SettlementBatchAttrs>(
  'SettlementBatch',
  settlementBatchSchema,
);
