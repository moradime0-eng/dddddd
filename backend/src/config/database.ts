import mongoose from 'mongoose';
import { systemLog } from '../platform/logging/logger';
import { getConfig } from '../platform/config/config';

export async function connectDatabase(uri = getConfig().database.mongoUri): Promise<void> {
  mongoose.set('strictQuery', true);
  await mongoose.connect(uri);
  systemLog.info('MongoDB connected');
}

export async function disconnectDatabase(): Promise<void> {
  await mongoose.disconnect();
}
