/**
 * 🛡️ اسکریپت ممیزی غیرمخرب و ساخت مشروط ایندکس‌های یکتا — فاز ۷ (اصلاح‌شده بر اساس F-04)
 *
 * اصول ایمنی غیرقابل‌مذاکره:
 *  ۱. اتصال به دیتابیس همواره با `{ autoIndex: false }` انجام می‌شود تا در حالت پیش‌فرض
 *     `audit-only` هیچ دستور ساخت ایندکس پس‌زمینه‌ای توسط Mongoose صادر نشود.
 *  ۲. حالت پیش‌فرض کاملاً Read-Only (`audit-only`) است و هیچ نوشتن، حذف یا تغییر موجودی انجام نمی‌دهد.
 *  ۳. دامنه فیلتر ممیزی دقیقاً منطبق با `partialFilterExpression` ایندکس‌ها (`{ $type: 'string' }` شامل
 *     رشته‌های خالی `""`) است تا هیچ شکافی بین ممیزی و `createIndex` وجود نداشته باشد.
 *  ۴. پوشش کامل تکرارها در `Payment.gatewayAuthority`، `Payment.orderNumber`، `Payment.activeIntentKey`،
 *     ایندکس مرکب `{ user: 1, idempotencyKey: 1 }` در `Payment`، `WalletTransaction.idempotencyKey`
 *     (همراه با طبقه‌بندی حسابداری)، `Notification.dedupeKey` و `NotificationOutbox.dedupeKey`.
 *  ۵. بدون تأیید صریح انسانی هرگز نباید روی دیتابیس Production اجرا شود.
 */

import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import Payment from '../models/Payment';
import WalletTransaction from '../models/WalletTransaction';
import Notification from '../models/Notification';
import NotificationOutbox from '../models/NotificationOutbox';
import { PaymentStatus } from '../types';

export const REQUIRED_APPROVAL_TOKEN =
  'I_HAVE_REVIEWED_AUDIT_AND_APPROVE_INDEX_BUILD';

export interface DuplicateAuthorityConflict {
  gatewayAuthority: string;
  count: number;
  severity: 'critical_financial' | 'ambiguous_or_abandoned';
  documents: Array<{
    paymentId: string;
    orderNumber: string;
    userId: string;
    status: string;
    finalAmount: number;
    createdAt?: string;
  }>;
}

export type AuditedDuplicateKeyField =
  | 'orderNumber'
  | 'activeIntentKey'
  | 'paymentUserIdempotencyKey'
  | 'walletIdempotencyKey'
  | 'notificationDedupeKey'
  | 'notificationOutboxDedupeKey';

export interface DuplicateKeyConflict {
  keyField: AuditedDuplicateKeyField;
  keyValue: string;
  count: number;
  documentIds: string[];
  accountingDetails?: Array<{
    documentId: string;
    userId: string;
    type: string;
    reason: string;
    amount: number;
  }>;
}

export interface EmptyStringKeyAnomaly {
  collection: string;
  field: string;
  count: number;
  documentIds: string[];
}

export interface AccountingAnomaly {
  paymentId: string;
  orderNumber: string;
  status: string;
  reason: string;
}

export interface MigrationAuditReport {
  generatedAt: string;
  readOnlyAudit: true;
  summary: {
    totalPaymentsScanned: number;
    totalOutboxScanned: number;
    duplicateGatewayAuthoritiesCount: number;
    duplicateOrderNumbersCount: number;
    duplicateActiveIntentKeysCount: number;
    duplicatePaymentIdempotencyKeysCount: number;
    duplicateWalletIdempotencyKeysCount: number;
    duplicateNotificationDedupeKeysCount: number;
    duplicateNotificationOutboxDedupeKeysCount: number;
    emptyStringKeyAnomaliesCount: number;
    accountingAnomaliesCount: number;
  };
  hasBlockingConflicts: boolean;
  canCreateUniqueGatewayAuthorityIndex: boolean;
  conflicts: {
    duplicateGatewayAuthorities: DuplicateAuthorityConflict[];
    duplicateKeys: DuplicateKeyConflict[];
    emptyStringKeyAnomalies: EmptyStringKeyAnomaly[];
    accountingAnomalies: AccountingAnomaly[];
  };
}

export interface MigrationExecutionOptions {
  mode: 'audit-only' | 'apply-indexes';
  humanApproved?: boolean;
  approvalToken?: string;
  outputJsonPath?: string;
}

export interface MigrationExecutionResult {
  status:
    | 'audit_clean'
    | 'audit_conflicts_found'
    | 'aborted_missing_human_approval'
    | 'aborted_conflicts_detected'
    | 'indexes_created';
  initialAudit: MigrationAuditReport;
  preBuildReAudit?: MigrationAuditReport;
  createdIndexes: string[];
  message: string;
}

/**
 * اتصال ایمن دیتابیس مخصوص ممیزی/مایگریشن با `autoIndex: false` قطعی
 */
export async function connectMigrationDatabase(mongoUri: string): Promise<typeof mongoose> {
  return mongoose.connect(mongoUri, { autoIndex: false });
}

async function scanEmptyStrings(
  model: mongoose.Model<any>,
  collectionLabel: string,
  field: string,
): Promise<EmptyStringKeyAnomaly | null> {
  const docs = await model
    .find({ [field]: '' })
    .select('_id')
    .limit(200)
    .lean();
  if (docs.length === 0) return null;
  const totalCount = await model.countDocuments({ [field]: '' });
  return {
    collection: collectionLabel,
    field,
    count: totalCount,
    documentIds: docs.map((d: any) => String(d._id)),
  };
}

/**
 * مرحله ۱: ممیزی کاملاً Read-Only بدون کوچک‌ترین تغییر در داده‌ها یا ایندکس‌ها.
 * توجه مهم (F-04): تمام `$match`ها دقیقاً از `{ $type: 'string' }` (بدون `$ne: ''`) استفاده می‌کنند
 * تا ۱۰۰٪ منطبق با `partialFilterExpression` ایندکس‌های یکتا باشند و تکرار رشته‌های خالی `""` نیز شکار شود.
 */
export async function auditPaymentGatewayIntegrity(): Promise<MigrationAuditReport> {
  const [totalPaymentsScanned, totalOutboxScanned] = await Promise.all([
    Payment.countDocuments({}),
    NotificationOutbox.countDocuments({}),
  ]);

  // ۱. شناسایی تکرار در `Payment.gatewayAuthority` (شامل رشته خالی `""` دقیقاً منطبق با فیلتر ایندکس)
  const dupAuthAgg = await Payment.aggregate([
    {
      $match: {
        gatewayAuthority: { $type: 'string' },
      },
    },
    {
      $group: {
        _id: '$gatewayAuthority',
        count: { $sum: 1 },
        docs: {
          $push: {
            paymentId: '$_id',
            orderNumber: '$orderNumber',
            userId: '$user',
            status: '$status',
            finalAmount: '$finalAmount',
            createdAt: '$createdAt',
          },
        },
      },
    },
    { $match: { count: { $gt: 1 } } },
    { $sort: { count: -1, _id: 1 } },
  ]);

  const duplicateGatewayAuthorities: DuplicateAuthorityConflict[] = dupAuthAgg.map(
    (entry: any) => {
      const hasFinancialActiveOrSuccess = entry.docs.some((d: any) =>
        [
          PaymentStatus.SUCCESS,
          PaymentStatus.REFUNDED,
          PaymentStatus.REVERSED,
          PaymentStatus.FLAGGED,
          PaymentStatus.PENDING,
        ].includes(d.status),
      );
      return {
        gatewayAuthority: String(entry._id),
        count: Number(entry.count),
        severity: hasFinancialActiveOrSuccess
          ? 'critical_financial'
          : 'ambiguous_or_abandoned',
        documents: entry.docs.map((d: any) => ({
          paymentId: String(d.paymentId),
          orderNumber: String(d.orderNumber),
          userId: String(d.userId),
          status: String(d.status),
          finalAmount: Number(d.finalAmount),
          createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : undefined,
        })),
      };
    },
  );

  // ۲. شناسایی تکرار در `Payment.orderNumber` (ایندکس یکتای کامل)
  const dupOrderAgg = await Payment.aggregate([
    {
      $group: {
        _id: '$orderNumber',
        count: { $sum: 1 },
        ids: { $push: '$_id' },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);

  // ۳. شناسایی تکرار در `Payment.activeIntentKey` (`partialFilterExpression: { activeIntentKey: { $type: 'string' } }`)
  const dupActiveIntentAgg = await Payment.aggregate([
    { $match: { activeIntentKey: { $type: 'string' } } },
    {
      $group: {
        _id: '$activeIntentKey',
        count: { $sum: 1 },
        ids: { $push: '$_id' },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);

  // ۴. شناسایی تکرار در ایندکس مرکب `{ user: 1, idempotencyKey: 1 }` (`partialFilterExpression: { idempotencyKey: { $type: 'string' } }`)
  const dupPaymentIdemAgg = await Payment.aggregate([
    { $match: { idempotencyKey: { $type: 'string' } } },
    {
      $group: {
        _id: { user: '$user', idempotencyKey: '$idempotencyKey' },
        count: { $sum: 1 },
        ids: { $push: '$_id' },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);

  // ۵. شناسایی تکرار در `WalletTransaction.idempotencyKey` همراه با طبقه‌بندی حسابداری
  const dupWalletIdemAgg = await WalletTransaction.aggregate([
    { $match: { idempotencyKey: { $type: 'string' } } },
    {
      $group: {
        _id: '$idempotencyKey',
        count: { $sum: 1 },
        ids: { $push: '$_id' },
        entries: {
          $push: {
            documentId: '$_id',
            userId: '$user',
            type: '$type',
            reason: '$reason',
            amount: '$amount',
          },
        },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);

  // ۶. شناسایی تکرار در `Notification.dedupeKey` (`partialFilterExpression: { dedupeKey: { $type: 'string' } }`)
  const dupNotifDedupeAgg = await Notification.aggregate([
    { $match: { dedupeKey: { $type: 'string' } } },
    {
      $group: {
        _id: '$dedupeKey',
        count: { $sum: 1 },
        ids: { $push: '$_id' },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);

  // ۷. شناسایی تکرار در `NotificationOutbox.dedupeKey` (ایندکس یکتای کامل روی `dedupeKey`)
  const dupOutboxDedupeAgg = await NotificationOutbox.aggregate([
    {
      $group: {
        _id: '$dedupeKey',
        count: { $sum: 1 },
        ids: { $push: '$_id' },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);

  // ۸. شناسایی صریح رشته‌های خالی `""` روی کلیدهای یکتا (که مشمول `$type: 'string'` می‌شوند)
  const rawEmptyChecks = await Promise.all([
    scanEmptyStrings(Payment, 'payments', 'gatewayAuthority'),
    scanEmptyStrings(Payment, 'payments', 'orderNumber'),
    scanEmptyStrings(Payment, 'payments', 'activeIntentKey'),
    scanEmptyStrings(Payment, 'payments', 'idempotencyKey'),
    scanEmptyStrings(WalletTransaction, 'wallettransactions', 'idempotencyKey'),
    scanEmptyStrings(Notification, 'notifications', 'dedupeKey'),
    scanEmptyStrings(NotificationOutbox, 'notificationoutboxes', 'dedupeKey'),
  ]);
  const emptyStringKeyAnomalies = rawEmptyChecks.filter(
    (item): item is EmptyStringKeyAnomaly => item !== null,
  );

  const duplicateKeys: DuplicateKeyConflict[] = [
    ...dupOrderAgg.map((g: any) => ({
      keyField: 'orderNumber' as const,
      keyValue: g._id === null || g._id === undefined ? '<<NULL_OR_MISSING>>' : String(g._id),
      count: Number(g.count),
      documentIds: g.ids.map(String),
    })),
    ...dupActiveIntentAgg.map((g: any) => ({
      keyField: 'activeIntentKey' as const,
      keyValue: String(g._id),
      count: Number(g.count),
      documentIds: g.ids.map(String),
    })),
    ...dupPaymentIdemAgg.map((g: any) => ({
      keyField: 'paymentUserIdempotencyKey' as const,
      keyValue: `${String(g._id?.user ?? '')}::${String(g._id?.idempotencyKey ?? '')}`,
      count: Number(g.count),
      documentIds: g.ids.map(String),
    })),
    ...dupWalletIdemAgg.map((g: any) => ({
      keyField: 'walletIdempotencyKey' as const,
      keyValue: String(g._id),
      count: Number(g.count),
      documentIds: g.ids.map(String),
      accountingDetails: (g.entries || []).map((e: any) => ({
        documentId: String(e.documentId),
        userId: String(e.userId),
        type: String(e.type),
        reason: String(e.reason),
        amount: Number(e.amount),
      })),
    })),
    ...dupNotifDedupeAgg.map((g: any) => ({
      keyField: 'notificationDedupeKey' as const,
      keyValue: String(g._id),
      count: Number(g.count),
      documentIds: g.ids.map(String),
    })),
    ...dupOutboxDedupeAgg.map((g: any) => ({
      keyField: 'notificationOutboxDedupeKey' as const,
      keyValue: g._id === null || g._id === undefined ? '<<NULL_OR_MISSING>>' : String(g._id),
      count: Number(g.count),
      documentIds: g.ids.map(String),
    })),
  ];

  // ۹. بررسی ناهنجاری‌های حسابداری در پرداخت‌های موفق (صرفاً ممیزی و گزارش — بدون دست‌کاری داده)
  const accountingAnomalies: AccountingAnomaly[] = [];
  const successCursor = Payment.find({ status: PaymentStatus.SUCCESS })
    .select('orderNumber status paymentMethod totalAmount discountAmount finalAmount items')
    .lean()
    .cursor();

  for await (const doc of successCursor) {
    const discount = doc.discountAmount ?? 0;
    if (doc.totalAmount - discount !== doc.finalAmount) {
      accountingAnomalies.push({
        paymentId: String(doc._id),
        orderNumber: doc.orderNumber,
        status: doc.status,
        reason: `totalAmount(${doc.totalAmount}) - discountAmount(${discount}) !== finalAmount(${doc.finalAmount})`,
      });
      continue;
    }

    if (doc.paymentMethod !== 'wallet-topup' && Array.isArray(doc.items)) {
      const itemsSum = doc.items.reduce(
        (acc: number, it: any) => acc + (it.adjustedPrice ?? it.price ?? 0),
        0,
      );
      if (itemsSum !== doc.finalAmount) {
        accountingAnomalies.push({
          paymentId: String(doc._id),
          orderNumber: doc.orderNumber,
          status: doc.status,
          reason: `sum(items.adjustedPrice)(${itemsSum}) !== finalAmount(${doc.finalAmount})`,
        });
      }
    }
  }

  // هرگونه تکرار کلید یکتا یا وجود رشته خالی روی کلیدهای یکتا مانع ساخت خودکار ایندکس است (Fail-Closed)
  const hasBlockingConflicts =
    duplicateGatewayAuthorities.length > 0 ||
    duplicateKeys.length > 0 ||
    emptyStringKeyAnomalies.length > 0;

  const hasGatewayAuthEmptyString = emptyStringKeyAnomalies.some(
    (a) => a.collection === 'payments' && a.field === 'gatewayAuthority',
  );

  return {
    generatedAt: new Date().toISOString(),
    readOnlyAudit: true,
    summary: {
      totalPaymentsScanned,
      totalOutboxScanned,
      duplicateGatewayAuthoritiesCount: duplicateGatewayAuthorities.length,
      duplicateOrderNumbersCount: dupOrderAgg.length,
      duplicateActiveIntentKeysCount: dupActiveIntentAgg.length,
      duplicatePaymentIdempotencyKeysCount: dupPaymentIdemAgg.length,
      duplicateWalletIdempotencyKeysCount: dupWalletIdemAgg.length,
      duplicateNotificationDedupeKeysCount: dupNotifDedupeAgg.length,
      duplicateNotificationOutboxDedupeKeysCount: dupOutboxDedupeAgg.length,
      emptyStringKeyAnomaliesCount: emptyStringKeyAnomalies.length,
      accountingAnomaliesCount: accountingAnomalies.length,
    },
    hasBlockingConflicts,
    canCreateUniqueGatewayAuthorityIndex:
      duplicateGatewayAuthorities.length === 0 && !hasGatewayAuthEmptyString,
    conflicts: {
      duplicateGatewayAuthorities,
      duplicateKeys,
      emptyStringKeyAnomalies,
      accountingAnomalies,
    },
  };
}

function writeReportIfNeeded(
  outputPath: string | undefined,
  payload: MigrationExecutionResult,
): void {
  if (!outputPath) return;
  const resolved = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(payload, null, 2), 'utf8');
}

function sameKeyPattern(
  actualKey: Record<string, unknown> | undefined,
  expectedKey: Record<string, 1 | -1>,
): boolean {
  if (!actualKey) return false;
  const actualEntries = Object.entries(actualKey);
  const expectedEntries = Object.entries(expectedKey);
  if (actualEntries.length !== expectedEntries.length) return false;
  return expectedEntries.every(
    ([k, v], idx) => actualEntries[idx]?.[0] === k && actualEntries[idx]?.[1] === v,
  );
}

/**
 * مرحله ۲: اجرای کنترل‌شده با گیت تأیید انسانی + ممیزی مجدد (`re-audit`) بلافاصله قبل از ساخت ایندکس
 */
export async function executeGatedGatewayIndexMigration(
  options: MigrationExecutionOptions,
): Promise<MigrationExecutionResult> {
  const initialAudit = await auditPaymentGatewayIntegrity();

  if (options.mode === 'audit-only') {
    const auditResult: MigrationExecutionResult = {
      status: initialAudit.hasBlockingConflicts ? 'audit_conflicts_found' : 'audit_clean',
      initialAudit,
      createdIndexes: [],
      message: initialAudit.hasBlockingConflicts
        ? 'ممیزی Read-Only تکمیل شد: تعارض‌های تکراری یا رشته خالی شناسایی شدند و هیچ تغییری اعمال نشد'
        : 'ممیزی Read-Only تکمیل شد: هیچ تعارض کلید یکتا یافت نشد (بدون اعمال تغییر یا ساخت ایندکس)',
    };
    writeReportIfNeeded(options.outputJsonPath, auditResult);
    return auditResult;
  }

  // گیت ۱: الزام تأیید صریح انسانی
  if (
    options.humanApproved !== true ||
    options.approvalToken !== REQUIRED_APPROVAL_TOKEN
  ) {
    const missingApproval: MigrationExecutionResult = {
      status: 'aborted_missing_human_approval',
      initialAudit,
      createdIndexes: [],
      message:
        'توقف ایمن (Fail-Closed): ساخت ایندکس یکتا نیازمند تأیید صریح انسانی و توکن تأیید معتبر است',
    };
    writeReportIfNeeded(options.outputJsonPath, missingApproval);
    return missingApproval;
  }

  // گیت ۲: بررسی تعارض در ممیزی اولیه
  if (initialAudit.hasBlockingConflicts) {
    const blockedInitial: MigrationExecutionResult = {
      status: 'aborted_conflicts_detected',
      initialAudit,
      createdIndexes: [],
      message:
        'توقف ایمن (Fail-Closed): به دلیل وجود داده‌های تکراری یا رشته خالی، هیچ ایندکس یکتایی ساخته نشد و هیچ رکوردی دست‌کاری نگردید',
    };
    writeReportIfNeeded(options.outputJsonPath, blockedInitial);
    return blockedInitial;
  }

  // گیت ۳: ممیزی مجدد (`re-audit`) بلافاصله پیش از فراخوانی createIndex
  const preBuildReAudit = await auditPaymentGatewayIntegrity();
  if (preBuildReAudit.hasBlockingConflicts) {
    const blockedReAudit: MigrationExecutionResult = {
      status: 'aborted_conflicts_detected',
      initialAudit,
      preBuildReAudit,
      createdIndexes: [],
      message:
        'توقف ایمن در Re-Audit: در فاصله ممیزی تا ساخت ایندکس تعارض جدیدی شناسایی شد؛ عملیات لغو گردید',
    };
    writeReportIfNeeded(options.outputJsonPath, blockedReAudit);
    return blockedReAudit;
  }

  const ensureUniqueIndexSafely = async (params: {
    collection: mongoose.Collection;
    collectionLabel: string;
    keyPattern: Record<string, 1 | -1>;
    indexName?: string;
    partialFilterExpression?: Record<string, unknown>;
  }): Promise<string> => {
    const { collection, collectionLabel, keyPattern, indexName, partialFilterExpression } =
      params;

    let existing: any[] = [];
    try {
      existing = await collection.indexes();
    } catch {
      existing = [];
    }

    const matchingKeyIndexes = existing.filter((idx) =>
      sameKeyPattern(idx.key, keyPattern),
    );

    const existingUnique = matchingKeyIndexes.find((idx) => idx.unique === true);
    if (existingUnique) {
      return `${collectionLabel}:${existingUnique.name || indexName || ''}`;
    }

    const indexOptions: mongoose.mongo.CreateIndexesOptions = {
      ...(indexName ? { name: indexName } : {}),
      unique: true,
      ...(partialFilterExpression ? { partialFilterExpression } : {}),
    };

    try {
      const created = await collection.createIndex(keyPattern, indexOptions);
      return `${collectionLabel}:${created}`;
    } catch (err: any) {
      // کد ۸۵ یا ۸۶ در MongoDB: IndexOptionsConflict / IndexKeySpecsConflict با ایندکس قدیمی غیریکتا روی همان الگوی کلید
      if (err?.code === 85 || err?.code === 86) {
        for (const nonUniqueIdx of matchingKeyIndexes) {
          if (nonUniqueIdx.name && nonUniqueIdx.name !== '_id_') {
            await collection.dropIndex(nonUniqueIdx.name);
          }
        }
        const created = await collection.createIndex(keyPattern, indexOptions);
        return `${collectionLabel}:${created}`;
      }
      throw err;
    }
  };

  const createdIndexes: string[] = [];

  createdIndexes.push(
    await ensureUniqueIndexSafely({
      collection: Payment.collection,
      collectionLabel: 'payments',
      keyPattern: { gatewayAuthority: 1 },
      indexName: 'uniq_payment_gatewayAuthority_partial',
      partialFilterExpression: { gatewayAuthority: { $type: 'string' } },
    }),
  );

  createdIndexes.push(
    await ensureUniqueIndexSafely({
      collection: Payment.collection,
      collectionLabel: 'payments',
      keyPattern: { activeIntentKey: 1 },
      partialFilterExpression: { activeIntentKey: { $type: 'string' } },
    }),
  );

  createdIndexes.push(
    await ensureUniqueIndexSafely({
      collection: Payment.collection,
      collectionLabel: 'payments',
      keyPattern: { user: 1, idempotencyKey: 1 },
      partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    }),
  );

  createdIndexes.push(
    await ensureUniqueIndexSafely({
      collection: WalletTransaction.collection,
      collectionLabel: 'wallettransactions',
      keyPattern: { idempotencyKey: 1 },
      partialFilterExpression: { idempotencyKey: { $type: 'string' } },
    }),
  );

  createdIndexes.push(
    await ensureUniqueIndexSafely({
      collection: Notification.collection,
      collectionLabel: 'notifications',
      keyPattern: { dedupeKey: 1 },
      partialFilterExpression: { dedupeKey: { $type: 'string' } },
    }),
  );

  createdIndexes.push(
    await ensureUniqueIndexSafely({
      collection: NotificationOutbox.collection,
      collectionLabel: 'notificationoutboxes',
      keyPattern: { dedupeKey: 1 },
    }),
  );

  const successResult: MigrationExecutionResult = {
    status: 'indexes_created',
    initialAudit,
    preBuildReAudit,
    createdIndexes,
    message: 'ساخت ایندکس‌های یکتا پس از ممیزی مجدد با موفقیت انجام شد',
  };
  writeReportIfNeeded(options.outputJsonPath, successResult);
  return successResult;
}

// ==================== رابط خط فرمان (اجرای دستی فقط با دستور صریح ادمین) ====================
async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const applyRequested = args.includes('--apply-indexes');
  const approveFlag = args.includes('--approve-index-build');
  const outputFlagIdx = args.indexOf('--output');
  const outputJsonPath =
    outputFlagIdx >= 0 && args[outputFlagIdx + 1] ? args[outputFlagIdx + 1] : undefined;

  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    console.error('❌ متغیر محیطی MONGODB_URI تنظیم نشده است.');
    process.exit(1);
  }

  // ⚠️ حیاتی (F-04): اتصال حتماً با autoIndex: false انجام می‌شود تا در حالت audit-only هیچ ایندکسی ساخته نشود
  await connectMigrationDatabase(mongoUri);
  try {
    const result = await executeGatedGatewayIndexMigration({
      mode: applyRequested ? 'apply-indexes' : 'audit-only',
      humanApproved: approveFlag,
      approvalToken: process.env.MIGRATION_HUMAN_APPROVAL,
      outputJsonPath,
    });

    console.log(JSON.stringify(result, null, 2));

    if (
      result.status === 'audit_conflicts_found' ||
      result.status === 'aborted_conflicts_detected' ||
      result.status === 'aborted_missing_human_approval'
    ) {
      process.exitCode = 2;
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error('❌ Migration script fatal error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
