import { Types } from 'mongoose';
import { AuditAction, AuditLogModel } from './audit-log.model';

export interface AuditInput {
  action: AuditAction;
  actor?: Types.ObjectId;
  target?: Types.ObjectId;
  ip?: string;
  userAgent?: string;
  metadata?: Record<string, unknown>;
  success: boolean;
}

export class AuditService {
  async record(input: AuditInput): Promise<void> {
    await AuditLogModel.create(input);
  }
}

export const auditService = new AuditService();
