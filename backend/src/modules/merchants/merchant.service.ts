import { Types } from 'mongoose';
import { MerchantModel, MerchantDocument, MerchantStatus } from './merchant.model';
import { getConfig } from '../../platform/config/config';
import { storageProvider } from '../../platform/storage/storage';
import { auditService } from '../audit/audit.service';

function pad(n: number, width: number): string {
  const s = n.toString();
  return s.length >= width ? s : '0'.repeat(width - s.length) + s;
}

export class MerchantService {
  private async generateCode(): Promise<string> {
    const cfg = getConfig();
    // naive counter using current count; for production replace with a counter collection
    const count = await MerchantModel.estimatedDocumentCount();
    const code = `${cfg.merchant.codePrefix}${pad(count + 1, cfg.merchant.codePadLength)}`;
    const exists = await MerchantModel.findOne({ code }).lean();
    if (exists) {
      // fallback to timestamp-based unique code
      return `${cfg.merchant.codePrefix}${Date.now()}`;
    }
    return code;
  }

  async list(filter: any, page = 1, pageSize = 20, sort: any = { createdAt: -1 }) {
    const query: any = { deletedAt: { $exists: false } };
    if (filter.q) query.businessName = { $regex: filter.q, $options: 'i' };
    if (filter.code) query.code = filter.code;
    if (filter.status) query.status = filter.status;
    if (filter.riskLevel) query.riskLevel = filter.riskLevel;
    if (filter.tags) query.tags = { $in: filter.tags };
    if (filter.createdBy) query.createdBy = new Types.ObjectId(filter.createdBy);
    if (filter.from || filter.to) query.createdAt = { ...(filter.from ? { $gte: new Date(filter.from) } : {}), ...(filter.to ? { $lte: new Date(filter.to) } : {}) };

    const [items, total] = await Promise.all([
      MerchantModel.find(query).sort(sort).skip((page - 1) * pageSize).limit(pageSize).lean(),
      MerchantModel.countDocuments(query),
    ]);

    return { items, total, page, pageSize };
  }

  async getById(id: string): Promise<MerchantDocument | null> {
    return MerchantModel.findById(id);
  }

  async create(data: any, actorId: string) {
    const code = await this.generateCode();
    const doc = await MerchantModel.create({
      merchantId: new Types.ObjectId().toString(),
      code,
      businessName: data.businessName,
      legalName: data.legalName,
      nationalId: data.nationalId,
      registrationNumber: data.registrationNumber,
      economicCode: data.economicCode,
      contactPerson: data.contactPerson,
      mobile: data.mobile,
      email: data.email,
      website: data.website,
      description: data.description,
      status: 'pending',
      riskLevel: data.riskLevel || 'low',
      tags: data.tags || [],
      metadata: data.metadata || {},
      apiKeyCount: 0,
      webhookCount: 0,
      createdBy: new Types.ObjectId(actorId),
    });

    await auditService.record({ action: 'security_event', actor: new Types.ObjectId(actorId), target: doc._id as Types.ObjectId, metadata: { event: 'merchant_created', code }, success: true });
    return doc;
  }

  async update(id: string, data: any, actorId: string) {
    const before = await MerchantModel.findById(id);
    if (!before) return null;
    const updated = await MerchantModel.findByIdAndUpdate(id, { $set: { ...data, updatedBy: new Types.ObjectId(actorId) } }, { new: true });
    await auditService.record({ action: 'security_event', actor: new Types.ObjectId(actorId), target: new Types.ObjectId(id), metadata: { event: 'merchant_updated' }, success: true });
    return updated;
  }

  async patchStatus(id: string, status: MerchantStatus, reason: string | undefined, actorId: string) {
    const updated = await MerchantModel.findByIdAndUpdate(id, { $set: { status, updatedBy: new Types.ObjectId(actorId) } }, { new: true });
    await auditService.record({ action: 'security_event', actor: new Types.ObjectId(actorId), target: new Types.ObjectId(id), metadata: { event: 'merchant_status_changed', status, reason }, success: true });
    return updated;
  }

  async softDelete(id: string, actorId: string) {
    const updated = await MerchantModel.findByIdAndUpdate(id, { $set: { deletedAt: new Date(), updatedBy: new Types.ObjectId(actorId) } }, { new: true });
    await auditService.record({ action: 'security_event', actor: new Types.ObjectId(actorId), target: new Types.ObjectId(id), metadata: { event: 'merchant_deleted' }, success: true });
    return updated;
  }

  async listNotes(id: string) {
    const doc = await MerchantModel.findById(id, { notes: 1 });
    return doc?.notes?.filter((n) => !n.deleted) ?? [];
  }

  async addNote(id: string, note: { title: string; content: string; author: string }) {
    const _id = new Types.ObjectId();
    await MerchantModel.findByIdAndUpdate(id, { $push: { notes: { _id, title: note.title, content: note.content, author: new Types.ObjectId(note.author) } } });
    await auditService.record({ action: 'security_event', actor: new Types.ObjectId(note.author), target: new Types.ObjectId(id), metadata: { event: 'merchant_note_added' }, success: true });
    return _id.toString();
  }

  async updateNote(id: string, noteId: string, changes: { title?: string; content?: string }, actorId: string) {
    await MerchantModel.updateOne({ _id: id, 'notes._id': noteId }, { $set: { 'notes.$.title': changes.title, 'notes.$.content': changes.content } });
    await auditService.record({ action: 'security_event', actor: new Types.ObjectId(actorId), target: new Types.ObjectId(id), metadata: { event: 'merchant_note_updated' }, success: true });
  }

  async removeNote(id: string, noteId: string, actorId: string) {
    await MerchantModel.updateOne({ _id: id, 'notes._id': noteId }, { $set: { 'notes.$.deleted': true } });
    await auditService.record({ action: 'security_event', actor: new Types.ObjectId(actorId), target: new Types.ObjectId(id), metadata: { event: 'merchant_note_deleted' }, success: true });
  }
}

export const merchantService = new MerchantService();
