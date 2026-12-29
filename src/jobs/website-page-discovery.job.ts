import cron from 'node-cron';
import type { ScheduledTask } from 'node-cron';
import { logger } from '../config/logger.js';
import { processPendingWebsitePageDiscoveries } from '../services/website-page.service.js';

export function startWebsitePageDiscoveryScheduler(): ScheduledTask {
  const task = cron.schedule('* * * * *', () => {
    void processPendingWebsitePageDiscoveries();
  }, { timezone: 'UTC' });
  logger.info('Website page discovery scheduler started');
  return task;
}
