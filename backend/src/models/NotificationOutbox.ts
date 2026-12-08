import mongoose, { Schema, Document, Model } from 'mongoose';
import { NotificationType } from '../types';
import { tenantPlugin } from '../plugins/tenantPlugin';

export type OutboxAudience = 'user' | 'admins';
export type OutboxStatus = 'pending' | 'processing' | 'delivered' | 'dead_letter';

export interface INotificationOutbox extends Document {
  _id: mongoose.Types.ObjectId;
  /** کلید یکتای رویداد برای جلوگیری از درج تکراری در Outbox */
  dedupeKey: string;
  audience: OutboxAudience;
  recipient?: mongoose.Types.ObjectId;
  sender?: mongoose.Types.ObjectId;
  type: NotificationType;
  title: string;
  message: string;
  data?: Record<string, unknown>;
  link?: string;

  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date;

  leaseOwner?: string;
  leaseUntil?: Date;
  fencingToken: number;

  lastError?: string;
  deliveredAt?: Date;
  deadLetteredAt?: Date;

  tenant?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const notificationOutboxSchema = new Schema<INotificationOutbox>(
  {
    dedupeKey: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    audience: {
      type: String,
      enum: ['user', 'admins'],
      default: 'user',
      required: true,
    },
    recipient: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },
    sender: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    type: {
      type: String,
      enum: Object.values(NotificationType),
      required: true,
    },
    title: {
      type: String,
      required: true,
      maxlength: 200,
    },
    message: {
      type: String,
      required: true,
      maxlength: 1000,
    },
    data: {
      type: Schema.Types.Mixed,
    },
    link: {
      type: String,
    },
    status: {
      type: String,
      enum: ['pending', 'processing', 'delivered', 'dead_letter'],
      default: 'pending',
      index: true,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      default: 10,
      min: 1,
    },
    nextAttemptAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    leaseOwner: {
      type: String,
    },
    leaseUntil: {
      type: Date,
      index: true,
    },
    fencingToken: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastError: {
      type: String,
      maxlength: 1000,
    },
    deliveredAt: {
      type: Date,
    },
    deadLetteredAt: {
      type: Date,
    },
    tenant: {
      type: Schema.Types.ObjectId,
      ref: 'Tenant',
      index: true,
    },
  },
  { timestamps: true },
);

notificationOutboxSchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });
notificationOutboxSchema.index({ status: 1, leaseUntil: 1 });
notificationOutboxSchema.plugin(tenantPlugin);

const NotificationOutbox: Model<INotificationOutbox> = mongoose.model<INotificationOutbox>(
  'NotificationOutbox',
  notificationOutboxSchema,
);

export default NotificationOutbox;
