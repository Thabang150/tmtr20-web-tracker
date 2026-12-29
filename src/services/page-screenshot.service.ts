import { createHash, randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { AppError } from '../middleware/error-handler.js';
import {
  PageScreenshotModel,
  type PageScreenshot,
  type PageScreenshotCaptureMode,
} from '../models/page-screenshot.model.js';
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
const MAX_PAGE_HEIGHT = 6_000;
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const MAX_BROWSER_REQUESTS = 100;
const MAX_CONCURRENT_RESOURCE_FETCHES = 8;
const MAX_BROWSER_RESPONSE_BYTES = 20 * 1024 * 1024;
const BROWSER_REQUEST_TIMEOUT_MS = 5_000;
const NAVIGATION_TIMEOUT_MS = 25_000;
const FULL_PAGE_SCREENSHOT_TIMEOUT_MS = 15_000;
const VIEWPORT_SCREENSHOT_TIMEOUT_MS = 8_000;
const STALE_CAPTURE_AFTER_MS = 2 * 60 * 1000;
const WORKER_LEASE_MS = 60 * 1000;
const WORKER_LEASE_RENEW_MS = 15 * 1000;
const AUTO_CAPTURE_PAGE_LIMIT = 10;
const VERSION_LIST_LIMIT = 50;

type PageScreenshotFailureCode =
  | 'BROWSER_LAUNCH_FAILED'
  | 'NAVIGATION_FAILED'
  | 'SCREENSHOT_GENERATION_FAILED'
  | 'STORAGE_FAILED'
  | 'METADATA_PERSISTENCE_FAILED'
  | 'CAPTURE_FAILED'
  | 'CAPTURE_INTERRUPTED';

const FAILURE_MESSAGES: Record<PageScreenshotFailureCode, string> = {
  BROWSER_LAUNCH_FAILED: 'The screenshot browser could not be started. Please try again later.',
  NAVIGATION_FAILED: 'The page could not be loaded for capture. Check that it is publicly accessible, then retry.',
  SCREENSHOT_GENERATION_FAILED: 'The page loaded, but its screenshot could not be created. Please try again.',
  STORAGE_FAILED: 'Screenshot storage is temporarily unavailable. Please try again later.',
  METADATA_PERSISTENCE_FAILED: 'Screenshot details could not be saved. Please try again later.',
  CAPTURE_FAILED: 'The public page could not be captured. Please try again.',
  CAPTURE_INTERRUPTED: 'Capture was interrupted. You can try again.',
};

const SAFE_ERROR_NAMES = new Set([
  'Error',
  'TimeoutError',
  'AbortError',
  'TypeError',
  'RangeError',
  'MongoServerError',
  'MongoNetworkError',
  'MongoServerSelectionError',
  'MongoBulkWriteError',
  'S3ServiceException',
  'NoSuchBucket',
  'NoSuchKey',
  'AccessDenied',
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'CredentialsProviderError',
]);

const SAFE_PROVIDER_CODES = new Set([
  'AccessDenied',
  'NoSuchBucket',
  'NoSuchKey',
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'SlowDown',
  'ServiceUnavailable',
  'RequestTimeout',
  'InternalError',
  'EntityTooLarge',
  'ExpiredToken',
  'InvalidToken',
  'InvalidRequest',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNABORTED',
]);

class PageScreenshotFailure extends Error {
  constructor(
    readonly code: PageScreenshotFailureCode,
    readonly originalError: unknown,
  ) {
    super(FAILURE_MESSAGES[code]);
    this.name = 'PageScreenshotFailure';
  }
}

export type PageScreenshotMetadata = {
  id: string;
  canonicalPageKey: string;
  captureVersion: number;
  status: PageScreenshot['status'];
  capturedAt?: string;
  viewport: { width: number; height: number };
  dimensions?: { width: number; height: number };
  captureMode?: PageScreenshotCaptureMode;
  snapshotId?: string;
  failureCode?: string;
  failureMessage?: string;
};

export type PageScreenshotInventory = {
  storageConfigured: boolean;
  captureStatus: PageScreenshot['status'] | 'not_captured';
  activeCapture?: PageScreenshotMetadata;
  latest?: PageScreenshotMetadata;
  latestAttempt?: {
    status: 'failed';
    failureCode: PageScreenshotFailureCode;
    failureMessage: string;
    createdAt: string;
  };
  versions: PageScreenshotMetadata[];
  versionCount: number;
};

export async function listPageScreenshots(
  ownerId: string,
  websiteId: string,
  pageId: string,
): Promise<PageScreenshotInventory> {
  const { websiteObjectId, pageObjectId } = await getOwnedPage(ownerId, websiteId, pageId);
  const [versions, activeCapture, latestAttempt, latestFailure, versionCount] = await Promise.all([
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
    PageScreenshotModel.findOne({
      websiteId: websiteObjectId,
      websitePageId: pageObjectId,
      status: 'failed',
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
    ...(latestFailure
      ? { latestAttempt: toFailureMetadata(latestFailure) }
      : {}),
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
      ).catch((error: unknown) => {
        logger.error(
          { stage: 'worker_lease_renewal', failureCode: 'CAPTURE_FAILED', ...safeErrorDiagnostics(error) },
          'Page screenshot worker lease renewal failed',
        );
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
    } catch (error) {
      const failure = asScreenshotFailure(error);
      try {
        const result = await PageScreenshotModel.updateOne(
          { _id: capture._id, status: 'running' },
          {
            $set: {
              status: 'failed',
              activeCapture: false,
              failureCode: failure.code,
              failureMessage: FAILURE_MESSAGES[failure.code],
            },
          },
        );
        if (result.matchedCount === 0) {
          throw new Error('Failure metadata update did not match a running screenshot');
        }
      } catch (metadataError) {
        logScreenshotFailure(capture._id.toString(), failure, metadataError);
        return;
      }
      logScreenshotFailure(capture._id.toString(), failure);
    }
  } catch (error) {
    logger.error(
      { stage: 'worker', failureCode: 'CAPTURE_FAILED', ...safeErrorDiagnostics(error) },
      'Page screenshot capture worker failed',
    );
  } finally {
    if (leaseTimer) clearInterval(leaseTimer);
    if (hasWorkerLease) {
      try {
        await PageScreenshotWorkerLeaseModel.updateOne(
          { _id: 'global', lockToken: leaseToken },
          { $set: { lockedUntil: new Date(0) }, $unset: { lockToken: '' } },
        );
      } catch (error) {
        logger.error(
          { stage: 'worker_lease_release', failureCode: 'CAPTURE_FAILED', ...safeErrorDiagnostics(error) },
          'Page screenshot worker lease release failed',
        );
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

  const image = await capturePublicPage(
    page.canonicalUrl,
    website.url,
    website.domain,
    capture._id.toString(),
  );
  const storageKey = `page-screenshots/${capture.websiteId.toString()}/${capture.websitePageId.toString()}/${randomUUID()}.jpg`;
  try {
    await storeScreenshot(storageKey, image.content);
  } catch (error) {
    throw new PageScreenshotFailure('STORAGE_FAILED', error);
  }

  try {
    const result = await PageScreenshotModel.updateOne(
      { _id: capture._id, status: 'running' },
      {
        $set: {
          status: 'completed',
          activeCapture: false,
          storageKey,
          capturedAt: new Date(),
          screenshotWidth: image.width,
          screenshotHeight: image.height,
          captureMode: image.captureMode,
          snapshotId: createHash('sha256').update(image.content).digest('hex'),
        },
        $unset: { failureCode: '', failureMessage: '' },
      },
    );
    if (result.matchedCount === 0) {
      throw new Error('Screenshot metadata update did not match a running screenshot');
    }
  } catch (error) {
    try {
      await deleteScreenshot(storageKey);
    } catch (cleanupError) {
      logger.error(
        {
          screenshotId: capture._id.toString(),
          stage: 'storage_cleanup',
          failureCode: 'METADATA_PERSISTENCE_FAILED',
          ...safeErrorDiagnostics(cleanupError),
        },
        'Orphaned screenshot cleanup failed',
      );
    }
    throw new PageScreenshotFailure('METADATA_PERSISTENCE_FAILED', error);
  }
  if (image.title) {
    try {
      await WebsitePageModel.updateOne(
        { _id: page._id, websiteId: website._id },
        { $set: { title: image.title.slice(0, 500) } },
      );
    } catch (error) {
      logger.warn(
        {
          screenshotId: capture._id.toString(),
          failureCode: 'METADATA_PERSISTENCE_FAILED',
          ...safeErrorDiagnostics(error),
        },
        'Captured page title could not be saved',
      );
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
    } catch (error) {
      logger.warn(
        {
          screenshotId: capture._id.toString(),
          failureCode: 'METADATA_PERSISTENCE_FAILED',
          ...safeErrorDiagnostics(error),
        },
        'Verified page status could not be saved',
      );
    }
  }
}

async function capturePublicPage(
  targetValue: string,
  websiteUrl: string,
  websiteDomain: string,
  screenshotId: string,
): Promise<{
  content: Buffer;
  width: number;
  height: number;
  httpStatus: number;
  finalUrl: string;
  captureMode: PageScreenshotCaptureMode;
  title?: string;
}> {
  const configuredUrl = new URL(websiteUrl);
  const configuredPort = configuredUrl.port;
  const target = validateBrowserTarget(targetValue, websiteDomain, configuredUrl, configuredPort);
  let browser: Browser;
  try {
    browser = await chromium.launch({ headless: true, timeout: 15_000 });
  } catch (error) {
    throw new PageScreenshotFailure('BROWSER_LAUNCH_FAILED', error);
  }
  let context: BrowserContext | undefined;
  let page: Page;
  let hasPrimaryError = false;
  try {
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
      page = await context.newPage();
      page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
      page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);
    } catch (error) {
      throw new PageScreenshotFailure('BROWSER_LAUNCH_FAILED', error);
    }

    let navigationStatus: number;
    let finalUrl: string;
    try {
      const navigation = await page.goto(target.toString(), {
        waitUntil: 'domcontentloaded',
        timeout: NAVIGATION_TIMEOUT_MS,
      });
      if (!navigation || navigation.status() < 200 || navigation.status() >= 300) {
        throw new Error('Page navigation returned an unsuccessful status');
      }
      navigationStatus = navigation.status();
      finalUrl = validateBrowserTarget(
        navigation.url(),
        websiteDomain,
        configuredUrl,
        configuredPort,
      ).toString();
    } catch (error) {
      throw new PageScreenshotFailure('NAVIGATION_FAILED', error);
    }

    try {
      const dimensions = await page.evaluate(() => ({
        width: document.documentElement.scrollWidth,
        height: document.documentElement.scrollHeight,
      }));
      const fullPage = dimensions.width <= VIEWPORT.width && dimensions.height <= MAX_PAGE_HEIGHT;
      let captureMode: PageScreenshotCaptureMode = fullPage ? 'full_page' : 'viewport_limited';
      let screenshot: Buffer;
      if (fullPage) {
        try {
          screenshot = await page.screenshot({
            type: 'jpeg',
            quality: 75,
            fullPage: true,
            timeout: FULL_PAGE_SCREENSHOT_TIMEOUT_MS,
            animations: 'disabled',
            caret: 'hide',
          });
        } catch (error) {
          if (!isPlaywrightTimeoutError(error)) throw error;
          captureMode = 'viewport_fallback';
          screenshot = await captureViewportScreenshot(page);
        }
        if (screenshot.byteLength > MAX_SCREENSHOT_BYTES) {
          captureMode = 'viewport_fallback';
          screenshot = await captureViewportScreenshot(page);
        }
      } else {
        screenshot = await captureViewportScreenshot(page);
      }
      if (screenshot.byteLength > MAX_SCREENSHOT_BYTES) {
        throw new Error('Screenshot exceeded the configured size limit');
      }
      const title = (await page.title()).trim();
      return {
        content: screenshot,
        width: VIEWPORT.width,
        height: captureMode === 'full_page' ? Math.max(1, dimensions.height) : VIEWPORT.height,
        httpStatus: navigationStatus,
        finalUrl,
        captureMode,
        ...(title ? { title } : {}),
      };
    } catch (error) {
      throw new PageScreenshotFailure('SCREENSHOT_GENERATION_FAILED', error);
    }
  } catch (error) {
    hasPrimaryError = true;
    throw error;
  } finally {
    let cleanupError: unknown;
    try {
      await context?.close();
    } catch (error) {
      cleanupError = error;
    }
    try {
      await browser.close();
    } catch (error) {
      cleanupError ??= error;
    }
    if (cleanupError) {
      if (hasPrimaryError) {
        logger.warn({
          screenshotId,
          failureCode: 'CAPTURE_FAILED',
          ...safeErrorDiagnostics(cleanupError),
        }, 'Browser cleanup also failed after the capture error');
      } else {
        throw new PageScreenshotFailure('CAPTURE_FAILED', cleanupError);
      }
    }
  }
}

function captureViewportScreenshot(page: Page): Promise<Buffer> {
  return page.screenshot({
    type: 'jpeg',
    quality: 75,
    fullPage: false,
    timeout: VIEWPORT_SCREENSHOT_TIMEOUT_MS,
    animations: 'disabled',
    caret: 'hide',
  });
}

function isPlaywrightTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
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
  const failureCode = screenshot.failureCode
    ? sanitizeFailureCode(screenshot.failureCode)
    : undefined;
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
    ...(screenshot.captureMode ? { captureMode: screenshot.captureMode } : {}),
    ...(screenshot.snapshotId ? { snapshotId: screenshot.snapshotId } : {}),
    ...(failureCode ? { failureCode, failureMessage: FAILURE_MESSAGES[failureCode] } : {}),
  };
}

function toFailureMetadata(
  screenshot: PageScreenshot & { _id: Types.ObjectId },
): NonNullable<PageScreenshotInventory['latestAttempt']> {
  const failureCode = sanitizeFailureCode(screenshot.failureCode);
  return {
    status: 'failed',
    failureCode,
    failureMessage: FAILURE_MESSAGES[failureCode],
    createdAt: screenshot.createdAt.toISOString(),
  };
}

function asScreenshotFailure(error: unknown): PageScreenshotFailure {
  return error instanceof PageScreenshotFailure
    ? error
    : new PageScreenshotFailure('CAPTURE_FAILED', error);
}

function logScreenshotFailure(
  screenshotId: string,
  failure: PageScreenshotFailure,
  metadataError?: unknown,
): void {
  const original = safeErrorDiagnostics(failure.originalError);
  const fields = {
    screenshotId,
    failureCode: failure.code,
    errorName: original.errorName,
    ...(original.providerErrorCode ? { providerErrorCode: original.providerErrorCode } : {}),
    ...(original.providerHttpStatus ? { providerHttpStatus: original.providerHttpStatus } : {}),
  };

  if (metadataError !== undefined) {
    const metadata = safeErrorDiagnostics(metadataError);
    logger.error(
      {
        ...fields,
        metadataFailureCode: 'METADATA_PERSISTENCE_FAILED',
        metadataErrorName: metadata.errorName,
        ...(metadata.providerErrorCode
          ? { metadataProviderErrorCode: metadata.providerErrorCode }
          : {}),
        ...(metadata.providerHttpStatus
          ? { metadataProviderHttpStatus: metadata.providerHttpStatus }
          : {}),
      },
      'Screenshot failed and failure metadata could not be persisted',
    );
    return;
  }

  logger.warn(fields, 'Page screenshot capture failed');
}

function safeErrorDiagnostics(error: unknown): {
  errorName: string;
  providerErrorCode?: string;
  providerHttpStatus?: number;
} {
  const rawName = readErrorProperty(error, 'name');
  const errorName = typeof rawName === 'string' && SAFE_ERROR_NAMES.has(rawName)
    ? rawName
    : 'Error';
  const rawProviderCode = [
    readErrorProperty(error, 'Code'),
    readErrorProperty(error, 'code'),
    rawName,
  ].find((candidate): candidate is string =>
    typeof candidate === 'string' && SAFE_PROVIDER_CODES.has(candidate));
  const metadata = readErrorProperty(error, '$metadata');
  const rawHttpStatus = readErrorProperty(metadata, 'httpStatusCode');
  const providerHttpStatus = typeof rawHttpStatus === 'number' &&
    Number.isInteger(rawHttpStatus) &&
    rawHttpStatus >= 400 &&
    rawHttpStatus <= 599
    ? rawHttpStatus
    : undefined;

  return {
    errorName,
    ...(rawProviderCode ? { providerErrorCode: rawProviderCode } : {}),
    ...(providerHttpStatus ? { providerHttpStatus } : {}),
  };
}

function readErrorProperty(error: unknown, property: string): unknown {
  if (typeof error !== 'object' || error === null || !(property in error)) return undefined;
  return Reflect.get(error, property) as unknown;
}

function sanitizeFailureCode(value?: string): PageScreenshotFailureCode {
  return value && isPageScreenshotFailureCode(value) ? value : 'CAPTURE_FAILED';
}

function isPageScreenshotFailureCode(value: string): value is PageScreenshotFailureCode {
  return Object.hasOwn(FAILURE_MESSAGES, value);
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}
