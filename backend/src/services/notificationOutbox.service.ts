/**
 * 📬 سرویس Transactional Outbox برای اعلان‌های مالی و امنیتی
 *
 * اصول معماری:
 *  ۱. ثبت رویداد اعلان (`enqueueNotificationOutbox`) دقیقاً داخل همان `ClientSession`
 *     تراکنش مالی انجام می‌شود؛ اگر تراکنش مالی rollback شود، هیچ اعلانی ثبت نمی‌شود
 *     و اگر commit شود، اعلان تضمین‌شده در دیتابیس ذخیره شده است.
 *  ۲. پردازشگر (`processNotificationOutboxBatch`) چند-کارگره (Multi-Worker Safe) است:
 *     ادعای اتمیک رکورد با `leaseUntil` + `fencingToken` افزایشی.
 *  ۳. ایجاد `Notification` با ایندکس یکتای `dedupeKey` انجام می‌شود و در برابر خطای
 *     همزمانی `E11000` کاملاً مقاوم است (Idempotent).
 *  ۴. ارسال لحظه‌ای `Socket.IO` به‌صورت At-Least-Once / Best-Effort است (نه Exact-Once)؛
 *     فرانت‌اند بر اساس `notification._id` حذف تکراری انجام می‌دهد.
 *  ۵. خطاهای موقت با Exponential Backoff تا سقف `maxAttempts` تلاش مجدد می‌شوند و پس از
 *     آن با حفظ رکورد به وضعیت `dead_letter` منتقل می‌گردند.
 */

import cron from 'node-cron';
import mongoose, { ClientSession } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import Notification, { INotification } from '../models/Notification';
import NotificationOutbox, {
  INotificationOutbox,
  OutboxAudience,
} from '../models/NotificationOutbox';
import User from '../models/User';
import { NotificationType, UserRole } from '../types';
import { getIO } from '../config/socket';

export const DEFAULT_OUTBOX_LEASE_MS = 30_000;
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 10;
export const DEFAULT_OUTBOX_BASE_BACKOFF_MS = 2_000;

export interface EnqueueOutboxInput {
  dedupeKey: string;
  audience?: OutboxAudience;
  recipient?: string | mongoose.Types.ObjectId;
  sender?: string | mongoose.Types.ObjectId;
  tenant?: string | mongoose.Types.ObjectId;
  type: NotificationType;
  title: string;
  message: string;
  data?: Record<string, unknown>;
  link?: string;
  maxAttempts?: number;
}

function isMongoDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    ((err as { code?: number }).code === 11000 ||
      String((err as { message?: string }).message || '').includes('E11000'))
  );
}

/**
 * ثبت ایدمپوتنت یک یا چند اعلان در جدول `NotificationOutbox` داخل تراکنش مالی.
 */
export async function enqueueNotificationOutbox(
  inputs: EnqueueOutboxInput | EnqueueOutboxInput[],
  session?: ClientSession,
): Promise<void> {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  if (list.length === 0) return;

  const now = new Date();
  for (const item of list) {
    const audience: OutboxAudience = item.audience || 'user';
    if (audience === 'user' && !item.recipient) {
      throw new Error(`Outbox item "${item.dedupeKey}" with audience="user" requires recipient`);
    }

    await NotificationOutbox.updateOne(
      { dedupeKey: item.dedupeKey },
      {
        $setOnInsert: {
          dedupeKey: item.dedupeKey,
          audience,
          ...(item.recipient
            ? { recipient: new mongoose.Types.ObjectId(String(item.recipient)) }
            : {}),
          ...(item.sender ? { sender: new mongoose.Types.ObjectId(String(item.sender)) } : {}),
          ...(item.tenant ? { tenant: new mongoose.Types.ObjectId(String(item.tenant)) } : {}),
          type: item.type,
          title: item.title,
          message: item.message,
          data: item.data,
          link: item.link,
          status: 'pending',
          attempts: 0,
          maxAttempts: item.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS,
          nextAttemptAt: now,
          fencingToken: 0,
        },
      },
      { upsert: true, session },
    );
  }
}

/**
 * ایجاد ایدمپوتنت سند `Notification` با مقاومت کامل در برابر `E11000`.
 */
export async function createIdempotentNotification(params: {
  dedupeKey: string;
  recipient: mongoose.Types.ObjectId | string;
  sender?: mongoose.Types.ObjectId | string;
  tenant?: mongoose.Types.ObjectId | string;
  type: NotificationType;
  title: string;
  message: string;
  data?: Record<string, unknown>;
  link?: string;
}): Promise<INotification> {
  const existing = await Notification.findOne({ dedupeKey: params.dedupeKey });
  if (existing) return existing;

  try {
    const created = await Notification.create({
      dedupeKey: params.dedupeKey,
      recipient: params.recipient,
      ...(params.sender ? { sender: params.sender } : {}),
      ...(params.tenant ? { tenant: params.tenant } : {}),
      type: params.type,
      title: params.title,
      message: params.message,
      data: params.data,
      link: params.link,
    });
    return created;
  } catch (err) {
    if (isMongoDuplicateKeyError(err)) {
      const winner = await Notification.findOne({ dedupeKey: params.dedupeKey });
      if (winner) return winner;
    }
    throw err;
  }
}

/**
 * ارسال لحظه‌ای Best-Effort / At-Least-Once از طریق Socket.IO.
 * خطای سوکت هرگز باعث شکست تحویل پایدار اعلان در دیتابیس نمی‌شود.
 */
async function emitNotificationBestEffort(notification: INotification): Promise<void> {
  try {
    const io = getIO();
    const recipientStr = String(notification.recipient);
    try {
      await notification.populate('sender', 'fullName avatar');
    } catch {
      // populate اختیاری است
    }
    io.to(`user:${recipientStr}`).emit('new_notification', notification);
    const count = await Notification.countDocuments({
      recipient: notification.recipient,
      isRead: false,
    });
    io.to(`user:${recipientStr}`).emit('unread_count', { count });
  } catch {
    // Socket ممکن است راه‌اندازی نشده باشد یا کاربر آفلاین باشد — اعلان در DB پایدار است
  }
}

export function computeOutboxBackoffMs(
  attempts: number,
  baseBackoffMs: number = DEFAULT_OUTBOX_BASE_BACKOFF_MS,
): number {
  const exp = Math.min(Math.max(0, attempts - 1), 8);
  return baseBackoffMs * Math.pow(2, exp);
}

/**
 * ادعای اتمیک یک رکورد از Outbox با اجاره زمانی (`leaseUntil`) و `fencingToken`.
 */
export async function claimNextOutboxItem(options?: {
  workerId?: string;
  now?: Date;
  leaseMs?: number;
}): Promise<INotificationOutbox | null> {
  const now = options?.now ?? new Date();
  const workerId = options?.workerId ?? `outbox-worker-${uuidv4().slice(0, 8)}`;
  const leaseMs = options?.leaseMs ?? DEFAULT_OUTBOX_LEASE_MS;

  return NotificationOutbox.findOneAndUpdate(
    {
      $or: [
        { status: 'pending', nextAttemptAt: { $lte: now } },
        { status: 'processing', leaseUntil: { $lte: now } },
      ],
    },
    {
      $set: {
        status: 'processing',
        leaseOwner: workerId,
        leaseUntil: new Date(now.getTime() + leaseMs),
      },
      $inc: {
        fencingToken: 1,
        attempts: 1,
      },
    },
    {
      sort: { nextAttemptAt: 1, createdAt: 1 },
      new: true,
    },
  );
}

/**
 * تحویل یک رکورد ادعاشده با کنترل `fencingToken` (کارگر کهنه هرگز نتیجه جدید را بازنویسی نمی‌کند).
 */
export async function deliverClaimedOutboxItem(
  claimed: INotificationOutbox,
  options?: {
    now?: Date;
    baseBackoffMs?: number;
    /** هوک تست برای شبیه‌سازی خطا یا تأخیر پیش از ثبت نهایی */
    beforePersistHook?: (item: INotificationOutbox) => Promise<void>;
  },
): Promise<'delivered' | 'retried' | 'dead_letter' | 'fenced_out'> {
  const now = options?.now ?? new Date();
  const baseBackoffMs = options?.baseBackoffMs ?? DEFAULT_OUTBOX_BASE_BACKOFF_MS;

  try {
    if (options?.beforePersistHook) {
      await options.beforePersistHook(claimed);
    }

    // بررسی مجدد مالکیت fencingToken پیش از ایجاد Notification تا کارگر منقضی‌شده اثر جانبی نسازد
    const stillValid = await NotificationOutbox.exists({
      _id: claimed._id,
      status: 'processing',
      fencingToken: claimed.fencingToken,
    });
    if (!stillValid) {
      return 'fenced_out';
    }

    const createdNotifications: INotification[] = [];

    if (claimed.audience === 'admins') {
      const admins = await User.find({ role: UserRole.ADMIN }).select('_id').lean();
      for (const admin of admins) {
        const notif = await createIdempotentNotification({
          dedupeKey: `${claimed.dedupeKey}:admin:${admin._id.toString()}`,
          recipient: admin._id,
          sender: claimed.sender,
          tenant: claimed.tenant,
          type: claimed.type,
          title: claimed.title,
          message: claimed.message,
          data: claimed.data,
          link: claimed.link,
        });
        createdNotifications.push(notif);
      }
    } else if (claimed.recipient) {
      const notif = await createIdempotentNotification({
        dedupeKey: claimed.dedupeKey,
        recipient: claimed.recipient,
        sender: claimed.sender,
        tenant: claimed.tenant,
        type: claimed.type,
        title: claimed.title,
        message: claimed.message,
        data: claimed.data,
        link: claimed.link,
      });
      createdNotifications.push(notif);
    } else {
      throw new Error(`Outbox record ${claimed._id.toString()} missing recipient`);
    }

    // ثبت وضعیت delivered فقط اگر fencingToken تغییر نکرده باشد
    const updated = await NotificationOutbox.findOneAndUpdate(
      {
        _id: claimed._id,
        fencingToken: claimed.fencingToken,
      },
      {
        $set: {
          status: 'delivered',
          deliveredAt: now,
          lastError: undefined,
        },
        $unset: {
          leaseOwner: 1,
          leaseUntil: 1,
        },
      },
      { new: true },
    );

    if (!updated) {
      return 'fenced_out';
    }

    for (const notif of createdNotifications) {
      await emitNotificationBestEffort(notif);
    }

    return 'delivered';
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    const isDeadLetter = claimed.attempts >= (claimed.maxAttempts || DEFAULT_OUTBOX_MAX_ATTEMPTS);

    if (isDeadLetter) {
      const dlqUpdated = await NotificationOutbox.findOneAndUpdate(
        {
          _id: claimed._id,
          fencingToken: claimed.fencingToken,
        },
        {
          $set: {
            status: 'dead_letter',
            deadLetteredAt: now,
            lastError: errorMessage.slice(0, 1000),
          },
          $unset: {
            leaseOwner: 1,
            leaseUntil: 1,
          },
        },
        { new: true },
      );
      return dlqUpdated ? 'dead_letter' : 'fenced_out';
    }

    const backoffMs = computeOutboxBackoffMs(claimed.attempts, baseBackoffMs);
    const retryUpdated = await NotificationOutbox.findOneAndUpdate(
      {
        _id: claimed._id,
        fencingToken: claimed.fencingToken,
      },
      {
        $set: {
          status: 'pending',
          nextAttemptAt: new Date(now.getTime() + backoffMs),
          lastError: errorMessage.slice(0, 1000),
        },
        $unset: {
          leaseOwner: 1,
          leaseUntil: 1,
        },
      },
      { new: true },
    );
    return retryUpdated ? 'retried' : 'fenced_out';
  }
}

export interface ProcessOutboxBatchResult {
  claimed: number;
  delivered: number;
  retried: number;
  deadLettered: number;
  fencedOut: number;
}

export async function processNotificationOutboxBatch(options?: {
  limit?: number;
  workerId?: string;
  now?: Date;
  leaseMs?: number;
  baseBackoffMs?: number;
  beforePersistHook?: (item: INotificationOutbox) => Promise<void>;
}): Promise<ProcessOutboxBatchResult> {
  const limit = options?.limit ?? 25;
  const workerId = options?.workerId ?? `outbox-worker-${uuidv4().slice(0, 8)}`;

  const stats: ProcessOutboxBatchResult = {
    claimed: 0,
    delivered: 0,
    retried: 0,
    deadLettered: 0,
    fencedOut: 0,
  };

  for (let i = 0; i < limit; i++) {
    const claimed = await claimNextOutboxItem({
      workerId,
      now: options?.now,
      leaseMs: options?.leaseMs,
    });
    if (!claimed) break;

    stats.claimed += 1;
    const outcome = await deliverClaimedOutboxItem(claimed, {
      now: options?.now,
      baseBackoffMs: options?.baseBackoffMs,
      beforePersistHook: options?.beforePersistHook,
    });

    if (outcome === 'delivered') stats.delivered += 1;
    else if (outcome === 'retried') stats.retried += 1;
    else if (outcome === 'dead_letter') stats.deadLettered += 1;
    else stats.fencedOut += 1;
  }

  return stats;
}

/**
 * اجرای غیرمسدودکننده‌ی تخلیه Outbox بلافاصله پس از commit تراکنش (در محیط غیرتست).
 */
export function triggerOutboxDrainAsync(): void {
  if (process.env.NODE_ENV === 'test' && process.env.OUTBOX_AUTO_DRAIN_IN_TEST !== 'true') {
    return;
  }
  setImmediate(() => {
    void processNotificationOutboxBatch({ limit: 20 }).catch((err) => {
      console.error('[Outbox] Async drain error:', err);
    });
  });
}

let outboxCronStarted = false;

export function startNotificationOutboxWorker(): void {
  if (outboxCronStarted) return;
  outboxCronStarted = true;
  // هر ۱۵ ثانیه رکوردهای معوق یا اجاره‌های منقضی‌شده را پردازش می‌کند
  cron.schedule('*/15 * * * * *', async () => {
    try {
      await processNotificationOutboxBatch({ limit: 50 });
    } catch (err) {
      console.error('[Outbox] Cron worker failed:', err);
    }
  });
  console.log('[Outbox] Notification outbox worker started (every 15s)');
}
