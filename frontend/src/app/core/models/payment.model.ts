export enum PaymentStatus {
  PENDING = 'pending',
  SUCCESS = 'success',
  FAILED = 'failed',
  REFUNDED = 'refunded',
  REVERSED = 'reversed',
  EXPIRED = 'expired',
  FLAGGED = 'flagged',
}

export interface Payment {
  _id: string;
  user: string;
  orderNumber: string;
  items: PaymentItem[];
  totalAmount: number;
  discountAmount: number;
  finalAmount: number;
  paymentMethod: 'nikpal' | 'zarinpal' | 'wallet' | 'free' | 'wallet-topup';
  status: PaymentStatus;
  flaggedCode?: string;
  flaggedReason?: string;
  paidAt?: string;
  createdAt: string;
}

export interface PaymentItem {
  course: string;
  sourceCartItemId?: string;
  price: number;
  adjustedPrice?: number;
  instructorShare: number;
  platformShare: number;
  isItemRefunded?: boolean;
}
