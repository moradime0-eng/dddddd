import mongoose, { Schema, Document, Model } from 'mongoose';
import { PaymentStatus } from '../types';
import { tenantPlugin } from '../plugins/tenantPlugin';

export type PaymentGatewayState =
  | 'initiating'
  | 'redirect_ready'
  | 'ambiguous_create'
  | 'callback_received'
  | 'verifying'
  | 'verified_paid'
  | 'terminal_failed'
  | 'flagged';

export type PaymentReconcileState = 'idle' | 'processing' | 'done' | 'flagged';

export interface IPaymentItem {
  course: mongoose.Types.ObjectId;
  price: number;
  /** قیمت این آیتم بعد از اعمال تخفیف — مبنای سهم مدرس/پلتفرم و Enrollment.pricePaid */
  adjustedPrice?: number;
  instructorShare: number;
  platformShare: number;
  /** شناسه ساب‌داکیومنت آیتم سبد خرید (`Cart.items._id`) برای حذف دقیق پس از پرداخت */
  sourceCartItemId?: mongoose.Types.ObjectId;
  /** وضعیت بازپرداخت این قلم در بازپرداخت‌های جزئی */
  isItemRefunded?: boolean;
  itemRefundedAt?: Date;
}

export interface IFlaggedPaymentReview {
  reviewedBy: mongoose.Types.ObjectId;
  reviewedAt: Date;
  action: 'approve_with_gateway_verify' | 'reject_as_failed';
  note: string;
  previousFlaggedCode?: string;
  gatewayVerifiedStatus?: string;
  gatewayReferenceId?: string;
}

export interface IPayment extends Document {
  _id: mongoose.Types.ObjectId;
  user: mongoose.Types.ObjectId;
  orderNumber: string;
  items: IPaymentItem[];

  totalAmount: number;
  discountAmount: number;
  finalAmount: number;

  coupon?: mongoose.Types.ObjectId;
  couponWarning?: string;
  /** کمپین تخفیف سراسری که روی این پرداخت اعمال شده (برای گزارش‌گیری و اتریبیوشن) */
  campaign?: mongoose.Types.ObjectId;

  paymentMethod: 'nikpal' | 'zarinpal' | 'wallet' | 'free' | 'wallet-topup';

  status: PaymentStatus;
  transactionId?: string;
  /** شناسه پرداخت نکپال (NikPal paymentId) — برای رکوردهای قدیمی zarinpal authority */
  gatewayAuthority?: string;
  /** آدرس هدایت معتبر دریافتی از درگاه (`data.paymentUrl`) */
  gatewayUrl?: string;
  /** مبلغ ریالی دقیق ارسال‌شده به درگاه (برای تطبیق ممیزی) */
  gatewayAmountRial?: number;
  gatewayState?: PaymentGatewayState;
  gatewayRefId?: string;
  gatewayResponse?: object;
  paidAt?: Date;

  /** کلید قفل اتمیک جلوگیری از ایجاد دو پرداخت همزمان فعال برای یک کاربر */
  activeIntentKey?: string;
  /** کلید ایدمپوتنسی ارسالی کلاینت (اختیاری) */
  idempotencyKey?: string;

  // قفل ادعای نهایی‌سازی (Phase 3 Atomic Claim)
  finalizingToken?: string;
  finalizingOwner?: string;
  finalizingLeaseUntil?: Date;
  finalizedAt?: Date;

  // قرنطینه ناهنجاری‌های مالی (FLAGGED)
  flaggedCode?: string;
  flaggedReason?: string;
  flaggedAt?: Date;
  flaggedDetails?: Record<string, unknown>;
  flaggedReview?: IFlaggedPaymentReview;

  // فیلدهای درگاه پرداخت
  cardPan?: string;
  cardHash?: string;
  fee?: number;
  feeType?: string;
  callbackStatus?: string; // مقدار Status برگشتی از درگاه: PAID/FAILED/CANCELED
  verifiedAt?: Date;
  reversedAt?: Date;
  failureReason?: string;
  /** آخرین خطای verify/استعلام (برای عیب‌یابی و تصمیم بازیابی) */
  lastVerifyError?: string;
  /** تعداد تلاش‌های verify که با خطا مواجه شده‌اند */
  verifyAttemptCount?: number;
  /** زمان آخرین تلاش verify */
  lastVerifyAttemptAt?: Date;

  // فیلدهای همگام‌سازی چندکارگره (Multi-Worker Reconciliation — Phase 4)
  reconcileState?: PaymentReconcileState;
  reconcileOwner?: string;
  reconcileLeaseUntil?: Date;
  reconcileFencingToken?: number;
  reconcileAttemptCount?: number;
  lastReconciledAt?: Date;
  nextReconcileAt?: Date;
  /** شمارنده گیرکردن وضعیت VERIFIED در درگاه نیک‌پال */
  verifiedStuckCount?: number;

  metadata?: {
    mobile?: string;
    email?: string;
    orderId?: string;
  };

  isRefunded: boolean;
  refundedAt?: Date;
  refundAmount?: number;
  /** مبلغ بازپرداخت درگاهی (تومان) در انتظار تسویه بانکی دستی از پنل پذیرنده */
  pendingGatewayRefundAmount?: number;
  refundReason?: string;
  refundedBy?: mongoose.Types.ObjectId;
  ipAddress?: string;
  userAgent?: string;

  // Multi-tenancy
  tenant: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const paymentSchema = new Schema<IPayment>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    orderNumber: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    items: [
      {
        course: { type: Schema.Types.ObjectId, ref: 'Course', required: true },
        price: { type: Number, required: true, min: 0 },
        adjustedPrice: { type: Number, min: 0 },
        instructorShare: { type: Number, required: true, min: 0 },
        platformShare: { type: Number, required: true, min: 0 },
        sourceCartItemId: { type: Schema.Types.ObjectId },
        isItemRefunded: { type: Boolean, default: false },
        itemRefundedAt: { type: Date },
      },
    ],

    totalAmount: { type: Number, required: true, min: 0 },
    discountAmount: { type: Number, default: 0, min: 0 },
    finalAmount: { type: Number, required: true, min: 0 },

    coupon: { type: Schema.Types.ObjectId, ref: 'Coupon' },
    couponWarning: { type: String },
    campaign: { type: Schema.Types.ObjectId, ref: 'Campaign' },

    paymentMethod: {
      type: String,
      enum: ['nikpal', 'zarinpal', 'wallet', 'free', 'wallet-topup'],
      required: true,
    },

    status: {
      type: String,
      enum: Object.values(PaymentStatus),
      default: PaymentStatus.PENDING,
      index: true,
    },
    transactionId: { type: String },
    gatewayAuthority: { type: String },
    gatewayUrl: { type: String },
    gatewayAmountRial: { type: Number, min: 0 },
    gatewayState: {
      type: String,
      enum: [
        'initiating',
        'redirect_ready',
        'ambiguous_create',
        'callback_received',
        'verifying',
        'verified_paid',
        'terminal_failed',
        'flagged',
      ],
    },
    gatewayRefId: { type: String },
    gatewayResponse: { type: Schema.Types.Mixed },

    paidAt: { type: Date },

    activeIntentKey: { type: String },
    idempotencyKey: { type: String, trim: true },

    finalizingToken: { type: String },
    finalizingOwner: { type: String },
    finalizingLeaseUntil: { type: Date },
    finalizedAt: { type: Date },

    flaggedCode: { type: String },
    flaggedReason: { type: String },
    flaggedAt: { type: Date },
    flaggedDetails: { type: Schema.Types.Mixed },
    flaggedReview: {
      reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
      reviewedAt: { type: Date },
      action: {
        type: String,
        enum: ['approve_with_gateway_verify', 'reject_as_failed'],
      },
      note: { type: String },
      previousFlaggedCode: { type: String },
      gatewayVerifiedStatus: { type: String },
      gatewayReferenceId: { type: String },
    },

    // فیلدهای درگاه پرداخت
    cardPan: { type: String },
    cardHash: { type: String },
    fee: { type: Number },
    feeType: { type: String },
    callbackStatus: { type: String },
    verifiedAt: { type: Date },
    reversedAt: { type: Date },
    failureReason: { type: String },
    lastVerifyError: { type: String },
    verifyAttemptCount: { type: Number, default: 0 },
    lastVerifyAttemptAt: { type: Date },

    reconcileState: {
      type: String,
      enum: ['idle', 'processing', 'done', 'flagged'],
      default: 'idle',
      index: true,
    },
    reconcileOwner: { type: String },
    reconcileLeaseUntil: { type: Date },
    reconcileFencingToken: { type: Number, default: 0, min: 0 },
    reconcileAttemptCount: { type: Number, default: 0, min: 0 },
    lastReconciledAt: { type: Date },
    nextReconcileAt: { type: Date, index: true },
    verifiedStuckCount: { type: Number, default: 0, min: 0 },

    metadata: {
      mobile: { type: String },
      email: { type: String },
      orderId: { type: String },
    },

    isRefunded: { type: Boolean, default: false },
    refundedAt: { type: Date },
    refundAmount: { type: Number },
    pendingGatewayRefundAmount: { type: Number, default: 0, min: 0 },
    refundReason: { type: String },
    refundedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    ipAddress: { type: String },
    userAgent: { type: String },
    // Multi-tenancy
    tenant: {
      type: Schema.Types.ObjectId,
      ref: 'Tenant',
      required: true,
      index: true,
    },
  },
  { timestamps: true },
);

paymentSchema.index({ user: 1, createdAt: -1 });
paymentSchema.index({ status: 1, createdAt: -1 });
paymentSchema.index({ user: 1, status: 1, createdAt: -1 });
paymentSchema.index({ gatewayAuthority: 1, status: 1 });
paymentSchema.index(
  { activeIntentKey: 1 },
  {
    unique: true,
    partialFilterExpression: { activeIntentKey: { $type: 'string' } },
  },
);
paymentSchema.index(
  { user: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  },
);
paymentSchema.index({
  status: 1,
  reconcileState: 1,
  nextReconcileAt: 1,
  reconcileLeaseUntil: 1,
});
// Tenant-scoped indexes
paymentSchema.index({ tenant: 1, user: 1, createdAt: -1 });
paymentSchema.index({ tenant: 1, status: 1, createdAt: -1 });
paymentSchema.index({ tenant: 1, orderNumber: 1 }, { unique: true });
// Apply tenant isolation plugin
paymentSchema.plugin(tenantPlugin);

const Payment: Model<IPayment> = mongoose.model<IPayment>('Payment', paymentSchema);
export default Payment;
