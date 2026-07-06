import { Schema, model, HydratedDocument } from 'mongoose';

export interface SettingsAttrs {
  defaultLanguage: string;
  defaultCurrency: string;
  timeZone: string;
  settlementHour: string; // HH:mm
  maintenanceMode: boolean;
  passwordPolicy: string; // key of defined policy
  sessionTimeoutMinutes: number;
  maxFailedLogins: number;
  defaultFeeMethod: string;
  defaultGatewayTimeoutMs: number;
  notificationPreferences: Record<string, any>;
}

export type SettingsDocument = HydratedDocument<SettingsAttrs>;

const settingsSchema = new Schema<SettingsAttrs>(
  {
    defaultLanguage: { type: String, default: 'fa' },
    defaultCurrency: { type: String, default: 'IRR' },
    timeZone: { type: String, default: 'Asia/Tehran' },
    settlementHour: { type: String, default: '02:00' },
    maintenanceMode: { type: Boolean, default: false },
    passwordPolicy: { type: String, default: 'strong' },
    sessionTimeoutMinutes: { type: Number, default: 60 },
    maxFailedLogins: { type: Number, default: 5 },
    defaultFeeMethod: { type: String, default: 'standard' },
    defaultGatewayTimeoutMs: { type: Number, default: 30000 },
    notificationPreferences: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

export const SettingsModel = model<SettingsAttrs>('Settings', settingsSchema);
