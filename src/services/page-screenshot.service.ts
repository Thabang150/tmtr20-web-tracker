import { createHash, randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { chromium, type BrowserContext, type Route } from 'playwright';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { AppError } from '../middleware/error-handler.js';
import { PageScreenshotModel, type PageScreenshot } from '../models/page-screenshot.model.js';
import { PageScreenshotWorkerLeaseModel } from '../models/page-screenshot-worker-lease.model.js';
import { WebsitePageModel } from '../models/website-page.model.js';
import { WebsiteModel } from '../models/website.model.js';
import { fetchSafeWebsiteResource, validateWebsiteUrl } from '../utils/safe-sitemap-fetch.js';
import { canonicalizeWebsitePageUrl } from '../utils/website-page-url.js';
import { assertWebsiteAccess } from './analytics.service.js';
import {
  deleteScreenshot,
  isScreenshotStorageConfigured,
  readScreenshot,
  storeScreenshot,
} from './screenshot-storage.service.js';

const VIEWPORT = { width: 1440, height: 1000 };
const MAX_PAGE_HEIGHT = 10_000;
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const MAX_BROWSER_REQUESTS = 100;
const MAX_CONCURRENT_RESOURCE_FETCHES = 8;
const MAX_BROWSER_RESPONSE_BYTES = 20 * 1024 * 1024;
const BROWSER_REQUEST_TIMEOUT_MS = 5_000;
const NAVIGATION_TIMEOUT_MS = 25_000;
const SCREENSHOT_TIMEOUT_MS = 10_000;
const STALE_CAPTURE_AFTER_MS = 2 * 60 * 1000;
const WORKER_LEASE_MS = 60 * 1000;
const WORKER_LEASE_RENEW_MS = 15 * 1000;
const AUTO_CAPTURE_PAGE_LIMIT = 10;
const VERSION_LIST_LIMIT = 50;

export type PageScreenshotMetadata = {
  id: string;
  canonicalPageKey: string;
  captureVersion: number;
  status: PageScreenshot['status'];
  capturedAt?: string;
  viewport: { width: number; height: number };
  dimensions?: { width: number; height: number };
  snapshotId?: string;
  failureCode?: string;
  failureMessage?: string;
};

export type PageScreenshotInventory = {
  storageConfigured: boolean;
  captureStatus: PageScreenshot['status'] | 'not_captured';
  activeCapture?: PageScreenshotMetadata;
  latest?: PageScreenshotMetadata;
  versions: PageScreenshotMetadata[];
  versionCount: number;
};

export async function listPageScreenshots(
  ownerId: string,
  websiteId: string,
  pageId: string,
): Promise<PageScreenshotInventory> {
  const { websiteObjectId, pageObjectId } = await getOwnedPage(ownerId, websiteId, pageId);
  const [versions, activeCapture, latestAttempt, versionCount] = await Promise.all([
    PageScreenshotModel.find({
      websiteId: websiteObjectId,
      websitePageId: pageObjectId,
      status: 'completed',
    })
      .sort({ captureVersion: -1 })
      .limit(VERSION_LIST_LIMIT)
      .lean(),
    PageScreenshotModel.findOne({
      websiteId: websiteObjectId,
      websitePageId: pageObjectId,
      activeCapture: true,
    }).lean(),
    PageScreenshotModel.findOne({
      websiteId: websiteObjectId,
      websitePageId: pageObjectId,
    }).sort({ createdAt: -1 }).lean(),
    PageScreenshotModel.countDocuments({
      websiteId: websiteObjectId,
      websitePageId: pageObjectId,
      status: 'completed',
    }),
  ]);
  const latest = versions[0];
  const statusRecord = activeCapture ?? latestAttempt;

  return {
    storageConfigured: isScreenshotStorageConfigured(),
    captureStatus: statusRecord?.status ?? 'not_captured',
    ...(activeCapture ? { activeCapture: toMetadata(activeCapture) } : {}),
    ...(latest ? { latest: toMetadata(latest) } : {}),
    versions: versions.map(toMetadata),
    versionCount,
  };
}

export async function queuePageScreenshotCapture(
  ownerId: string,
  websiteId: string,
  pageId: string,
) {
  const { websiteObjectId, pageObjectId, page } = await getOwnedPage(ownerId, websiteId, pageId);
  if (!isScreenshotStorageConfigured()) {
    throw new AppError(
      503,
      'SCREENSHOT_STORAGE_UNAVAILABLE',
      'Screenshot storage is not configured. Contact your administrator.',
    );
  }

  const job = await createCaptureJob(websiteObjectId, pageObjectId, page.canonicalPageKey);
  void processPendingPageScreenshotCaptures();
  return {
    queued: job.status === 'pending',
    capture: toMetadata(job),
  };
}

export async function getPageScreenshotContent(
  ownerId: string,
  websiteId: string,
  pageId: string,
  screenshotId: string,
): Promise<Buffer> {
  const { websiteObjectId, pageObjectId } = await getOwnedPage(ownerId, websiteId, pageId);
  if (!Types.ObjectId.isValid(screenshotId)) {
    throw new AppError(404, 'SCREENSHOT_NOT_FOUND', 'Screenshot not found');
  }
  if (!isScreenshotStorageConfigured()) {
    throw new AppError(
      503,
      'SCREENSHOT_STORAGE_UNAVAILABLE',
      'Screenshot storage is not configured. Contact your administrator.',
    );
  }

  const screenshot = await PageScreenshotModel.findOne({
    _id: screenshotId,
    websiteId: websiteObjectId,
    websitePageId: pageObjectId,
    status: 'completed',
  }).select('+storageKey');
  if (!screenshot?.storageKey) {
    throw new AppError(404, 'SCREENSHOT_NOT_FOUND', 'Screenshot not found');
  }

  try {
    return await readScreenshot(screenshot.storageKey);
  } catch {
    logger.error(
      { websiteId: websiteObjectId.toString(), screenshotId: screenshot._id.toString() },
      'Screenshot object could not be read',
    );
    throw new AppError(503, 'SCREENSHOT_UNAVAILABLE', 'The screenshot is temporarily unavailable.');
  }
}

export async function queueInitialPageScreenshots(websiteId: Types.ObjectId): Promise<void> {
  if (!isScreenshotStorageConfigured()) return;

  const capturedPageIds = await PageScreenshotModel.distinct('websitePageId', { websiteId });
  const pages = await WebsitePageModel.find({
    websiteId,
    _id: { $nin: capturedPageIds },
  })
    .sort({ firstDiscoveredAt: 1, _id: 1 })
    .limit(AUTO_CAPTURE_PAGE_LIMIT)
    .select('_id canonicalPageKey')
    .lean();

  for (const page of pages) {
    await createCaptureJob(websiteId, page._id, page.canonicalPageKey);
  }
  if (pages.length > 0) void processPendingPageScreenshotCaptures();
}

export async function queueDiscoveredPageScreenshot(
  websiteId: Types.ObjectId,
  websitePageId: Types.ObjectId,
  canonicalPageKey: string,
): Promise<void> {
  if (!isScreenshotStorageConfigured()) return;
  await createCaptureJob(websiteId, websitePageId, canonicalPageKey);
  void processPendingPageScreenshotCaptures();
}

let captureProcessorRunning = false;

export async function processPendingPageScreenshotCaptures(): Promise<void> {
  if (captureProcessorRunning || !isScreenshotStorageConfigured()) return;
  captureProcessorRunning = true;
  const leaseToken = randomUUID();
  let hasWorkerLease = false;
  let leaseTimer: NodeJS.Timeout | undefined;
  try {
    hasWorkerLease = await acquireWorkerLease(leaseToken);
    if (!hasWorkerLease) return;
    leaseTimer = setInterval(() => {
      void PageScreenshotWorkerLeaseModel.updateOne(
        { _id: 'global', lockToken: leaseToken },
        { $set: { lockedUntil: new Date(Date.now() + WORKER_LEASE_MS) } },
      ).catch(() => {
        logger.error('Page screenshot worker lease renewal failed');
      });
    }, WORKER_LEASE_RENEW_MS);
    leaseTimer.unref();
    await recoverStaleCaptures();
    const capture = await PageScreenshotModel.findOneAndUpdate(
      { status: 'pending', activeCapture: true },
      { $set: { status: 'running', startedAt: new Date() } },
      { new: true, sort: { createdAt: 1 } },
    );
    if (!capture) return;

    try {
      await executeCapture(capture);
    } catch {
      await PageScreenshotModel.updateOne(
        { _id: capture._id, status: 'running' },
        {
          $set: {
            status: 'failed',
            activeCapture: false,
            failureCode: 'CAPTURE_FAILED',
            failureMessage: 'The public page could not be captured. You can try again.',
          },
        },
      );
      logger.warn({ screenshotId: capture._id.toString() }, 'Page screenshot capture failed');
    }
  } catch {
    logger.error('Page screenshot capture worker failed');
  } finally {
    if (leaseTimer) clearInterval(leaseTimer);
    if (hasWorkerLease) {
      try {
        await PageScreenshotWorkerLeaseModel.updateOne(
          { _id: 'global', lockToken: leaseToken },
          { $set: { lockedUntil: new Date(0) }, $unset: { lockToken: '' } },
        );
      } catch {
        logger.error('Page screenshot worker lease release failed');
      }
    }
    captureProcessorRunning = false;
  }
}

async function executeCapture(capture: PageScreenshot & { _id: Types.ObjectId }): Promise<void> {
  const [website, page] = await Promise.all([
    WebsiteModel.findOne({ _id: capture.websiteId, status: 'ACTIVE' }).lean(),
    WebsitePageModel.findOne({
      _id: capture.websitePageId,
      websiteId: capture.websiteId,
      canonicalPageKey: capture.canonicalPageKey,
    }).lean(),
  ]);
  if (!website || !page) throw new Error('The capture target is unavailable');

  const image = await capturePublicPage(page.canonicalUrl, website.url, website.domain);
  const storageKey = `page-screenshots/${capture.websiteId.toString()}/${capture.websitePageId.toString()}/${randomUUID()}.jpg`;
  try {
    await storeScreenshot(storageKey, image.content);
  } catch {
    await PageScreenshotModel.updateOne(
      { _id: capture._id, status: 'running' },
      {
        $set: {
          status: 'failed',
          activeCapture: false,
          failureCode: 'STORAGE_FAILED',
          failureMessage: 'Screenshot storage is temporarily unavailable. You can try again.',
        },
      },
    );
    logger.error({ screenshotId: capture._id.toString() }, 'Screenshot object could not be stored');
    return;
  }

  try {
    await PageScreenshotModel.updateOne(
      { _id: capture._id, status: 'running' },
      {
        $set: {
          status: 'completed',
          activeCapture: false,
          storageKey,
          capturedAt: new Date(),
          screenshotWidth: image.width,
          screenshotHeight: image.height,
          snapshotId: createHash('sha256').update(image.content).digest('hex'),
        },
        $unset: { failureCode: '', failureMessage: '' },
      },
    );
  } catch (error) {
    try {
      await deleteScreenshot(storageKey);
    } catch {
      logger.error({ screenshotId: capture._id.toString() }, 'Orphaned screenshot cleanup failed');
    }
    throw error;
  }
  if (image.title) {
    try {
      await WebsitePageModel.updateOne(
        { _id: page._id, websiteId: website._id },
        { $set: { title: image.title.slice(0, 500) } },
      );
    } catch {
      logger.warn({ websiteId: website._id.toString() }, 'Captured page title could not be saved');
    }
  }
  const finalPage = canonicalizeWebsitePageUrl(website, image.finalUrl);
  if (finalPage) {
    const verifiedAt = new Date();
    const wasRedirected = finalPage.canonicalPageKey !== page.canonicalPageKey;
    try {
      await WebsitePageModel.updateOne(
        { _id: page._id, websiteId: website._id },
        {
          $set: {
            status: wasRedirected ? 'redirected' : 'active',
            lastCheckedAt: verifiedAt,
            lastVerifiedAt: verifiedAt,
            lastHttpStatus: image.httpStatus,
            ...(wasRedirected ? { redirectDestination: finalPage.canonicalUrl } : {}),
          },
          ...(!wasRedirected ? { $unset: { redirectDestination: '' } } : {}),
        },
      );
    } catch {
      logger.warn({ websiteId: website._id.toString() }, 'Verified page status could not be saved');
    }
  }
}

async function capturePublicPage(
  targetValue: string,
  websiteUrl: string,
  websiteDomain: string,
): Promise<{
  content: Buffer;
  width: number;
  height: number;
  httpStatus: number;
  finalUrl: string;
  title?: string;
}> {
  const configuredUrl = new URL(websiteUrl);
  const configuredPort = configuredUrl.port;
  const target = validateBrowserTarget(targetValue, websiteDomain, configuredUrl, configuredPort);
  const browser = await chromium.launch({ headless: true, timeout: 15_000 });
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    let requestCount = 0;
    let responseBytes = 0;
    let activeResourceFetches = 0;
    const waitingResourceFetches: Array<() => void> = [];
    await context.route('**/*', async (route: Route) => {
      const requestUrl = route.request().url();
      if (/^(?:data|blob|about):/i.test(requestUrl)) {
        await route.continue();
        return;
      }
      if (++requestCount > MAX_BROWSER_REQUESTS || route.request().method() !== 'GET') {
        await route.abort('blockedbyclient');
        return;
      }

      try {
        validateBrowserTarget(requestUrl, websiteDomain, configuredUrl, configuredPort);
        if (activeResourceFetches >= MAX_CONCURRENT_RESOURCE_FETCHES) {
          await new Promise<void>((resolve) => waitingResourceFetches.push(resolve));
        }
        activeResourceFetches += 1;
        let response;
        try {
          response = await fetchSafeWebsiteResource(
            requestUrl,
            websiteDomain,
            configuredPort,
            BROWSER_REQUEST_TIMEOUT_MS,
            () => false,
          );
        } finally {
          activeResourceFetches -= 1;
          waitingResourceFetches.shift()?.();
        }
        responseBytes += response.bodyBuffer.byteLength;
        if (responseBytes > MAX_BROWSER_RESPONSE_BYTES) {
          await route.abort('blockedbyclient');
          return;
        }
        const headers: Record<string, string> = {};
        if (response.contentType && /^[\w.+-]+\/[\w.+-]+(?:\s*;\s*[\w=.+-]+)*$/.test(response.contentType)) {
          headers['content-type'] = response.contentType;
        }
        if (response.location) headers.location = response.location;
        await route.fulfill({
          status: response.status,
          headers,
          body: response.bodyBuffer,
        });
      } catch {
        try {
          await route.abort('blockedbyclient');
        } catch {
          logger.debug('Browser resource request was aborted after capture shutdown');
        }
      }
    });
    await context.routeWebSocket('**/*', (socket) => {
      socket.close({ code: 1000, reason: 'WebSocket access is disabled during capture' });
    });
    await context.addInitScript(() => {
      Object.defineProperty(globalThis, 'RTCPeerConnection', { value: undefined });
      Object.defineProperty(globalThis, 'webkitRTCPeerConnection', { value: undefined });
      Object.defineProperty(globalThis, 'WebTransport', { value: undefined });
      document.addEventListener('submit', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
      Object.defineProperty(HTMLFormElement.prototype, 'submit', { value: () => undefined });
      Object.defineProperty(HTMLFormElement.prototype, 'requestSubmit', { value: () => undefined });
    });

    const page = await context.newPage();
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
    const navigation = await page.goto(target.toString(), {
      waitUntil: 'domcontentloaded',
      timeout: NAVIGATION_TIMEOUT_MS,
    });
    if (!navigation || navigation.status() < 200 || navigation.status() >= 300) {
      throw new Error('The page did not return a successful response');
    }
    const finalUrl = validateBrowserTarget(
      navigation.url(),
      websiteDomain,
      configuredUrl,
      configuredPort,
    ).toString();
    try {
      await page.waitForLoadState('networkidle', { timeout: 4_000 });
    } catch (error) {
      if (!(error instanceof Error && error.name === 'TimeoutError')) throw error;
    }

    const dimensions = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight,
    }));
    const fullPage = dimensions.width <= VIEWPORT.width && dimensions.height <= MAX_PAGE_HEIGHT;
    const screenshot = await page.screenshot({
      type: 'jpeg',
      quality: 75,
      fullPage,
      timeout: SCREENSHOT_TIMEOUT_MS,
    });
    if (screenshot.byteLength > MAX_SCREENSHOT_BYTES) {
      throw new Error('The screenshot exceeded the file size limit');
    }
    const title = (await page.title()).trim();
    return {
      content: screenshot,
      width: VIEWPORT.width,
      height: fullPage ? Math.max(1, dimensions.height) : VIEWPORT.height,
      httpStatus: navigation.status(),
      finalUrl,
      ...(title ? { title } : {}),
    };
  } finally {
    await context?.close();
    await browser.close();
  }
}

function validateBrowserTarget(
  value: string,
  websiteDomain: string,
  configuredUrl: URL,
  configuredPort: string,
): URL {
  const target = validateWebsiteUrl(value, websiteDomain, configuredPort);
  const configuredEffectivePort = configuredPort || (configuredUrl.protocol === 'https:' ? '443' : '80');
  const targetEffectivePort = target.port || (target.protocol === 'https:' ? '443' : '80');
  if (target.protocol !== configuredUrl.protocol || targetEffectivePort !== configuredEffectivePort) {
    throw new Error('The browser target does not match the configured website origin');
  }
  return target;
}

async function createCaptureJob(
  websiteId: Types.ObjectId,
  websitePageId: Types.ObjectId,
  canonicalPageKey: string,
) {
  const existing = await PageScreenshotModel.findOne({
    websitePageId,
    activeCapture: true,
  });
  if (existing) return existing;

  const captureVersion = (await PageScreenshotModel.countDocuments({ websitePageId })) + 1;
  try {
    return await PageScreenshotModel.create({
      websiteId,
      websitePageId,
      canonicalPageKey,
      captureVersion,
      status: 'pending',
      activeCapture: true,
      viewportWidth: VIEWPORT.width,
      viewportHeight: VIEWPORT.height,
    });
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const activeCapture = await PageScreenshotModel.findOne({ websitePageId, activeCapture: true });
    if (activeCapture) return activeCapture;
    throw error;
  }
}

async function getOwnedPage(ownerId: string, websiteId: string, pageId: string) {
  const websiteObjectId = await assertWebsiteAccess(ownerId, websiteId);
  if (!Types.ObjectId.isValid(pageId)) {
    throw new AppError(404, 'WEBSITE_PAGE_NOT_FOUND', 'Website page not found');
  }
  const pageObjectId = new Types.ObjectId(pageId);
  const page = await WebsitePageModel.findOne({
    _id: pageObjectId,
    websiteId: websiteObjectId,
  }).lean();
  if (!page) throw new AppError(404, 'WEBSITE_PAGE_NOT_FOUND', 'Website page not found');
  return { websiteObjectId, pageObjectId, page };
}

async function recoverStaleCaptures(): Promise<void> {
  const staleAt = new Date(Date.now() - STALE_CAPTURE_AFTER_MS);
  await PageScreenshotModel.updateMany(
    { status: 'running', updatedAt: { $lt: staleAt }, recoveryAttempts: 0 },
    {
      $set: {
        status: 'pending',
        failureCode: 'CAPTURE_INTERRUPTED',
        failureMessage: 'An interrupted capture was safely queued for retry.',
      },
      $inc: { recoveryAttempts: 1 },
    },
  );
  await PageScreenshotModel.updateMany(
    { status: 'running', updatedAt: { $lt: staleAt }, recoveryAttempts: { $gte: 1 } },
    {
      $set: {
        status: 'failed',
        activeCapture: false,
        failureCode: 'CAPTURE_INTERRUPTED',
        failureMessage: 'Capture was interrupted. You can try again.',
      },
    },
  );
}

async function acquireWorkerLease(lockToken: string): Promise<boolean> {
  const now = new Date();
  try {
    const lease = await PageScreenshotWorkerLeaseModel.findOneAndUpdate(
      {
        _id: 'global',
        $or: [
          { lockedUntil: { $lte: now } },
          { lockedUntil: { $exists: false } },
        ],
      },
      { $set: { lockToken, lockedUntil: new Date(now.getTime() + WORKER_LEASE_MS) } },
      { new: true, upsert: true },
    );
    return lease?.lockToken === lockToken;
  } catch (error) {
    if (isDuplicateKeyError(error)) return false;
    throw error;
  }
}

function toMetadata(screenshot: PageScreenshot & { _id: Types.ObjectId }): PageScreenshotMetadata {
  return {
    id: screenshot._id.toString(),
    canonicalPageKey: screenshot.canonicalPageKey,
    captureVersion: screenshot.captureVersion,
    status: screenshot.status,
    ...(screenshot.capturedAt ? { capturedAt: screenshot.capturedAt.toISOString() } : {}),
    viewport: { width: screenshot.viewportWidth, height: screenshot.viewportHeight },
    ...(screenshot.screenshotWidth && screenshot.screenshotHeight
      ? { dimensions: { width: screenshot.screenshotWidth, height: screenshot.screenshotHeight } }
      : {}),
    ...(screenshot.snapshotId ? { snapshotId: screenshot.snapshotId } : {}),
    ...(screenshot.failureCode ? { failureCode: screenshot.failureCode } : {}),
    ...(screenshot.failureMessage ? { failureMessage: screenshot.failureMessage } : {}),
  };
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}
