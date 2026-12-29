import cron from 'node-cron';
import type { ScheduledTask } from 'node-cron';
import { logger } from '../config/logger.js';
import { processPendingPageScreenshotCaptures } from '../services/page-screenshot.service.js';

export function startPageScreenshotScheduler(): ScheduledTask {
  const task = cron.schedule('* * * * *', () => {
    void processPendingPageScreenshotCaptures();
  }, { timezone: 'UTC' });
  logger.info('Page screenshot scheduler started');
  return task;
}
