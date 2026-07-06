import { Queue, QueueEvents, Worker, JobsOptions, Processor } from 'bullmq';
import IORedis from 'ioredis';
import { getConfig } from '../config/config';

export type QueueName = 'notifications' | 'settlement' | 'webhook' | 'reports' | 'dlq';

export interface QueueHandles<T = any> {
  queue: Queue<T, any, string>;
  events: QueueEvents;
  worker?: Worker<T, any, string>;
}

export class QueueManager {
  private readonly connection: IORedis;
  private readonly prefix: string;

  constructor() {
    const cfg = getConfig();
    this.connection = new IORedis({
      host: cfg.redis.host,
      port: cfg.redis.port,
      db: cfg.redis.db,
      password: cfg.redis.password,
      maxRetriesPerRequest: 1,
    });
    this.prefix = cfg.queue.prefix;
  }

  create<T>(name: QueueName, processor?: Processor<T, any, string>, defaultJobOpts?: JobsOptions): QueueHandles<T> {
    const queue = new Queue<T, any, string>(name, { connection: this.connection, prefix: this.prefix, defaultJobOptions: defaultJobOpts });
    const events = new QueueEvents(name, { connection: this.connection, prefix: this.prefix });
    const handles: QueueHandles<T> = { queue, events };
    if (processor) {
      handles.worker = new Worker<T, any, string>(name, processor, { connection: this.connection, prefix: this.prefix });
    }
    return handles;
  }
}

export const queueManager = new QueueManager();
export const notificationsQueue = queueManager.create('notifications');
export const settlementQueue = queueManager.create('settlement');
export const webhookQueue = queueManager.create('webhook');
export const reportsQueue = queueManager.create('reports');
export const deadLetterQueue = queueManager.create('dlq');
