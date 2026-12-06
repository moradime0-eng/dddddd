export enum PaymentStatus {
  PENDING = 'pending',
  SUCCESS = 'success',
  FAILED = 'failed',
  CANCELED = 'canceled',
  REFUNDED = 'refunded',
  REVERSED = 'reversed',
  EXPIRED = 'expired',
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
  paidAt?: string;
  createdAt: string;
}

export interface PaymentItem {
  course: string;
  price: number;
  instructorShare: number;
  platformShare: number;
}