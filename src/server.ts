import { app } from './app.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { startMonthlyReportScheduler } from './jobs/monthly-report.job.js';
import { startWebsitePageDiscoveryScheduler } from './jobs/website-page-discovery.job.js';
import { startPageScreenshotScheduler } from './jobs/page-screenshot.job.js';
import { processPendingWebsitePageDiscoveries } from './services/website-page.service.js';
import { processPendingPageScreenshotCaptures } from './services/page-screenshot.service.js';

async function start(): Promise<void> {
  await connectDatabase();

  const pageDiscoveryScheduler = startWebsitePageDiscoveryScheduler();
  const pageScreenshotScheduler = startPageScreenshotScheduler();
  void processPendingWebsitePageDiscoveries();
  void processPendingPageScreenshotCaptures();
  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT }, 'TMTR20 Website Intelligence API started');
  });
  const scheduler = startMonthlyReportScheduler();

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'Shutdown requested');
    scheduler?.stop();
    pageDiscoveryScheduler.stop();
    pageScreenshotScheduler.stop();
    server.close(async () => {
      await disconnectDatabase();
      process.exit(0);
    });
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

start().catch((error: unknown) => {
  logger.fatal({ err: error }, 'Failed to start server');
  process.exit(1);
});
