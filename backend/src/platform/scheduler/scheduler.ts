import cron from 'node-cron';
import { getConfig } from '../config/config';
import { systemLog } from '../logging/logger';

export class Scheduler {
  private tasks: Array<{ name: string; schedule: string; job: () => Promise<void> | void }> = [];

  register(name: string, schedule: string, job: () => Promise<void> | void): void {
    this.tasks.push({ name, schedule, job });
  }

  start(): void {
    for (const t of this.tasks) {
      cron.schedule(t.schedule, async () => {
        try {
          await t.job();
          systemLog.info(`Scheduled job executed`, { job: t.name });
        } catch (err) {
          systemLog.error(`Scheduled job failed`, { job: t.name, err });
        }
      });
    }
  }
}

export const scheduler = new Scheduler();

// Placeholder registrations (no business logic)
scheduler.register('cleanup_expired_sessions', '*/15 * * * *', async () => {
  // TODO: implement session cleanup integration
});

scheduler.register('retry_notifications', '*/10 * * * *', async () => {
  // TODO: move failed notifications to retry
});

scheduler.register('webhook_retry', '*/5 * * * *', async () => {
  // TODO: retry failed webhooks
});

scheduler.register('config_refresh', '*/2 * * * *', () => {
  // In future, reload settings/feature flags cache
  void getConfig();
});
