import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { Types } from 'mongoose';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright';
import { captureAndStitch, CaptureFailure } from '../screenshot-capture/scroll-capture.js';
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
import { WebsiteModel, type Website } from '../models/website.model.js';
import { fetchSafeWebsiteResource, validateWebsiteUrl } from '../utils/safe-sitemap-fetch.js';
import { canonicalizeWebsitePageUrl } from '../utils/website-page-url.js';
import { assertWebsiteAccess } from './analytics.service.js';
import {
  deleteScreenshot,
  isScreenshotStorageConfigured,
  readScreenshot,
  SCREENSHOT_STORAGE_REQUEST_TIMEOUT_MS,
  storeScreenshot,
} from './screenshot-storage.service.js';

const VIEWPORT = { width: 1440, height: 1000 };
const MAX_PAGE_HEIGHT = 6_000;
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const MAX_LAB_SCREENSHOT_BYTES = 25 * 1024 * 1024;
const MAX_BROWSER_REQUESTS = 100;
const MAX_CONCURRENT_RESOURCE_FETCHES = 8;
const MAX_BROWSER_RESPONSE_BYTES = 20 * 1024 * 1024;
const BROWSER_REQUEST_TIMEOUT_MS = 5_000;
const BROWSER_LAUNCH_TIMEOUT_MS = 15_000;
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
  'ScreenshotSizeLimitError',
  'ScreenshotDimensionLimitError',
  'ScreenshotFallbackError',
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

class ScreenshotSizeLimitError extends Error {
  constructor() {
    super('Screenshot buffer exceeded the configured size limit');
    this.name = 'ScreenshotSizeLimitError';
  }
}

class ScreenshotDimensionLimitError extends Error {
  constructor() {
    super('Page dimensions exceed the configured full-page capture limit');
    this.name = 'ScreenshotDimensionLimitError';
  }
}

class ScreenshotFallbackError extends Error {
  constructor(
    readonly fullPageError: unknown,
    readonly viewportError: unknown,
  ) {
    super('Full-page and viewport screenshot attempts both failed');
    this.name = 'ScreenshotFallbackError';
  }
}

export type ScreenshotDiagnosticMode = 'viewport' | 'full_page';

type CaptureRequestMode = 'automatic' | ScreenshotDiagnosticMode;

type DocumentDimensions = { width: number; height: number };

type CaptureDiagnosticState = {
  screenshotId: string;
  stage: string;
  captureMode: CaptureRequestMode | PageScreenshotCaptureMode;
  startedAt: number;
  browser?: Browser;
  page?: Page;
  browserDisconnectedDuringCapture?: boolean;
  documentDimensions?: DocumentDimensions;
  screenshotBufferBytes?: number;
  imageDimensions?: DocumentDimensions;
  timeoutMs?: number;
  browserConnected?: boolean;
  pageClosed?: boolean;
  error?: unknown;
  failureKind?: string;
};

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

export async function diagnosePageScreenshot(
  ownerId: string,
  websiteId: string,
  pageId: string,
  mode: ScreenshotDiagnosticMode,
): Promise<{
  content: Buffer;
  width: number;
  height: number;
  bytes: number;
  mode: ScreenshotDiagnosticMode;
}> {
  const screenshotId = randomUUID();
  await assertWebsiteAccess(ownerId, websiteId, ['OWNER', 'ADMIN']);
  let ownedPage: Awaited<ReturnType<typeof getOwnedPage>>;
  try {
    ownedPage = await getOwnedPage(ownerId, websiteId, pageId);
  } catch (error) {
    if (error instanceof AppError) throw error;
    logCaptureDiagnostic({
      screenshotId,
      stage: 'DIAGNOSTIC_TARGET_LOOKUP_FAILED',
      captureMode: mode,
      startedAt: Date.now(),
      error,
      failureKind: 'DIAGNOSTIC_TARGET_LOOKUP_FAILED',
    });
    throw new AppError(500, 'SCREENSHOT_DIAGNOSTIC_FAILED', 'The page could not be prepared for diagnosis.');
  }
  const { websiteObjectId, page } = ownedPage;
  let website: Pick<Website, 'url' | 'domain'> | null;
  try {
    website = await WebsiteModel.findOne({ _id: websiteObjectId, status: 'ACTIVE' }).lean();
  } catch (error) {
    logCaptureDiagnostic({
      screenshotId,
      stage: 'DIAGNOSTIC_WEBSITE_LOOKUP_FAILED',
      captureMode: mode,
      startedAt: Date.now(),
      error,
      failureKind: 'DIAGNOSTIC_WEBSITE_LOOKUP_FAILED',
    });
    throw new AppError(500, 'SCREENSHOT_DIAGNOSTIC_FAILED', 'The website could not be prepared for diagnosis.');
  }
  if (!website) throw new AppError(404, 'WEBSITE_NOT_FOUND', 'Website not found');

  const leaseToken = randomUUID();
  let hasLease: boolean;
  try {
    hasLease = await acquireWorkerLease(leaseToken);
  } catch (error) {
    logCaptureDiagnostic({
      screenshotId,
      stage: 'DIAGNOSTIC_WORKER_LEASE_ACQUISITION_FAILED',
      captureMode: mode,
      startedAt: Date.now(),
      error,
      failureKind: 'WORKER_LEASE_ACQUISITION_FAILED',
    });
    throw new AppError(503, 'SCREENSHOT_DIAGNOSTIC_UNAVAILABLE', 'Screenshot diagnosis is temporarily unavailable.');
  }
  if (!hasLease) {
    throw new AppError(409, 'SCREENSHOT_CAPTURE_BUSY', 'A screenshot capture is already in progress.');
  }
  const leaseTimer = setInterval(() => {
    const renewalStartedAt = Date.now();
    void PageScreenshotWorkerLeaseModel.updateOne(
      { _id: 'global', lockToken: leaseToken },
      { $set: { lockedUntil: new Date(Date.now() + WORKER_LEASE_MS) } },
    ).catch((error: unknown) => {
      logCaptureDiagnostic({
        screenshotId,
        stage: 'DIAGNOSTIC_WORKER_LEASE_RENEWAL_FAILED',
        captureMode: mode,
        startedAt: renewalStartedAt,
        error,
        failureKind: 'WORKER_LEASE_RENEWAL_FAILED',
      });
    });
  }, WORKER_LEASE_RENEW_MS);
  leaseTimer.unref();
  try {
    let image: Awaited<ReturnType<typeof capturePublicPage>>;
    try {
      image = mode === 'full_page'
        ? await captureLabPublicPage(
          page.canonicalUrl,
          website.url,
          website.domain,
          screenshotId,
        )
        : await capturePublicPage(
          page.canonicalUrl,
          website.url,
          website.domain,
          screenshotId,
          mode,
        );
    } catch (error) {
      const failure = asScreenshotFailure(error);
      logScreenshotFailure(screenshotId, failure);
      throw new AppError(502, failure.code, FAILURE_MESSAGES[failure.code]);
    }

    const temporaryPath = join(tmpdir(), `tmtr20-screenshot-diagnostic-${randomUUID()}.jpg`);
    const tempWriteStartedAt = Date.now();
    let temporaryFileMayExist = false;
    let primaryError: unknown;
    try {
      temporaryFileMayExist = true;
      await writeFile(temporaryPath, image.content, { flag: 'wx', mode: 0o600 });
      const file = await stat(temporaryPath);
      logCaptureDiagnostic({
        screenshotId,
        stage: 'DIAGNOSTIC_IMAGE_SAVED',
        captureMode: mode,
        startedAt: tempWriteStartedAt,
        documentDimensions: { width: image.documentWidth, height: image.documentHeight },
        imageDimensions: { width: image.width, height: image.height },
        screenshotBufferBytes: file.size,
      });
      return {
        content: image.content,
        width: image.width,
        height: image.height,
        bytes: file.size,
        mode,
      };
    } catch (error) {
      primaryError = error;
      logCaptureDiagnostic({
        screenshotId,
        stage: 'DIAGNOSTIC_IMAGE_SAVE_FAILED',
        captureMode: mode,
        startedAt: tempWriteStartedAt,
        documentDimensions: { width: image.documentWidth, height: image.documentHeight },
        imageDimensions: { width: image.width, height: image.height },
        screenshotBufferBytes: image.content.byteLength,
        error,
      });
      throw new AppError(500, 'SCREENSHOT_DIAGNOSTIC_FAILED', 'The diagnostic image could not be prepared.');
    } finally {
      if (temporaryFileMayExist) {
        const cleanupStartedAt = Date.now();
        try {
          await unlink(temporaryPath);
          logCaptureDiagnostic({
            screenshotId,
            stage: 'DIAGNOSTIC_IMAGE_CLEANED',
            captureMode: mode,
            startedAt: cleanupStartedAt,
            documentDimensions: { width: image.documentWidth, height: image.documentHeight },
            imageDimensions: { width: image.width, height: image.height },
            screenshotBufferBytes: image.content.byteLength,
          });
        } catch (error) {
          if (!isNodeErrorCode(error, 'ENOENT')) {
            logCaptureDiagnostic({
              screenshotId,
              stage: 'DIAGNOSTIC_IMAGE_CLEANUP_FAILED',
              captureMode: mode,
              startedAt: cleanupStartedAt,
              documentDimensions: { width: image.documentWidth, height: image.documentHeight },
              imageDimensions: { width: image.width, height: image.height },
              screenshotBufferBytes: image.content.byteLength,
              error,
            });
            if (primaryError === undefined) {
              throw new AppError(
                500,
                'SCREENSHOT_DIAGNOSTIC_CLEANUP_FAILED',
                'The temporary diagnostic image could not be cleaned up.',
              );
            }
          }
        }
      }
    }
  } finally {
    clearInterval(leaseTimer);
    try {
      await PageScreenshotWorkerLeaseModel.updateOne(
        { _id: 'global', lockToken: leaseToken },
        { $set: { lockedUntil: new Date(0) }, $unset: { lockToken: '' } },
      );
    } catch (error) {
      logCaptureDiagnostic({
        screenshotId,
        stage: 'DIAGNOSTIC_WORKER_LEASE_RELEASE_FAILED',
        captureMode: mode,
        startedAt: Date.now(),
        error,
        failureKind: 'WORKER_LEASE_RELEASE_FAILED',
      });
    }
  }
}

export async function queuePageScreenshotCapture(
  ownerId: string,
  websiteId: string,
  pageId: string,
) {
  const ownedWebsiteId = await assertWebsiteAccess(ownerId, websiteId, ['OWNER', 'ADMIN']);
  const { pageObjectId, page } = await getOwnedPage(ownerId, websiteId, pageId);
  if (!isScreenshotStorageConfigured()) {
    throw new AppError(
      503,
      'SCREENSHOT_STORAGE_UNAVAILABLE',
      'Screenshot storage is not configured. Contact your administrator.',
    );
  }

  const job = await createCaptureJob(ownedWebsiteId, pageObjectId, page.canonicalPageKey);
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

  const image = await captureLabPublicPage(
    page.canonicalUrl,
    website.url,
    website.domain,
    capture._id.toString(),
  );
  const storageKey = `page-screenshots/${capture.websiteId.toString()}/${capture.websitePageId.toString()}/${randomUUID()}.jpg`;
  const uploadStartedAt = Date.now();
  const uploadDiagnostics = {
    screenshotId: capture._id.toString(),
    captureMode: image.captureMode,
    startedAt: uploadStartedAt,
    documentDimensions: { width: image.documentWidth, height: image.documentHeight },
    imageDimensions: { width: image.width, height: image.height },
    screenshotBufferBytes: image.content.byteLength,
    timeoutMs: SCREENSHOT_STORAGE_REQUEST_TIMEOUT_MS,
    browserConnected: false,
    pageClosed: true,
  } as const;
  logCaptureDiagnostic({ ...uploadDiagnostics, stage: 'R2_UPLOAD_START' });
  try {
    await storeScreenshot(storageKey, image.content);
  } catch (error) {
    logCaptureDiagnostic({
      ...uploadDiagnostics,
      stage: 'R2_UPLOAD_FAILED',
      error,
      failureKind: 'R2_UPLOAD_FAILED',
    });
    throw new PageScreenshotFailure('STORAGE_FAILED', error);
  }
  logCaptureDiagnostic({ ...uploadDiagnostics, stage: 'R2_UPLOAD_SUCCESS' });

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

async function captureLabPublicPage(
  targetValue: string,
  websiteUrl: string,
  websiteDomain: string,
  screenshotId: string,
): Promise<{
  content: Buffer;
  width: number;
  height: number;
  documentWidth: number;
  documentHeight: number;
  httpStatus: number;
  finalUrl: string;
  captureMode: 'full_page';
  title?: string;
}> {
  const configuredUrl = new URL(websiteUrl);
  const configuredPort = configuredUrl.port;
  const target = validateBrowserTarget(targetValue, websiteDomain, configuredUrl, configuredPort);
  const targetPort = target.port
    ? Number(target.port)
    : target.protocol === 'https:' ? 443 : 80;
  const outputRoot = await mkdtemp(join(tmpdir(), 'tmtr20-screenshot-capture-'));
  const startedAt = Date.now();
  logCaptureDiagnostic({
    screenshotId,
    stage: 'LAB_FULL_PAGE_CAPTURE_START',
    captureMode: 'full_page',
    startedAt,
  });

  try {
    const result = await captureAndStitch(
      screenshotId,
      {
        url: target.toString(),
        viewportWidth: VIEWPORT.width,
        viewportHeight: VIEWPORT.height,
        overlap: 100,
        renderDelayMs: 180,
        maxPageHeight: 12_000,
        maxViewports: 40,
        maxDurationMs: 120_000,
        allowedHostname: target.hostname,
        allowedPort: targetPort,
      },
      () => undefined,
      outputRoot,
    );
    const stitchedPath = join(outputRoot, screenshotId, 'stitched.jpg');
    const content = await readFile(stitchedPath);
    if (content.byteLength > MAX_LAB_SCREENSHOT_BYTES) {
      throw new ScreenshotSizeLimitError();
    }
    logCaptureDiagnostic({
      screenshotId,
      stage: 'LAB_FULL_PAGE_CAPTURE_SUCCESS',
      captureMode: 'full_page',
      startedAt,
      documentDimensions: {
        width: result.documentWidth,
        height: result.documentHeight,
      },
      imageDimensions: { width: result.width, height: result.height },
      screenshotBufferBytes: content.byteLength,
    });
    return {
      content,
      width: result.width,
      height: result.height,
      documentWidth: result.documentWidth,
      documentHeight: result.documentHeight,
      httpStatus: result.httpStatus,
      finalUrl: result.finalUrl,
      captureMode: 'full_page',
      ...(result.title ? { title: result.title } : {}),
    };
  } catch (error) {
    logCaptureDiagnostic({
      screenshotId,
      stage: 'LAB_FULL_PAGE_CAPTURE_FAILED',
      captureMode: 'full_page',
      startedAt,
      error,
      failureKind: 'LAB_FULL_PAGE_CAPTURE_FAILED',
    });
    throw mapLabCaptureFailure(error);
  } finally {
    try {
      await rm(outputRoot, { recursive: true, force: true });
    } catch (error) {
      logger.warn(
        {
          screenshotId,
          stage: 'lab_capture_temp_cleanup',
          failureCode: 'CAPTURE_FAILED',
          ...safeErrorDiagnostics(error),
        },
        'Screenshot lab temporary files could not be cleaned up',
      );
    }
  }
}

function mapLabCaptureFailure(error: unknown): PageScreenshotFailure {
  if (error instanceof PageScreenshotFailure) return error;
  if (error instanceof CaptureFailure) {
    if (
      error.code === 'BROWSER_LAUNCH_FAILED' ||
      error.code === 'BROWSER_LAUNCH_TIMEOUT' ||
      error.code === 'BROWSER_NOT_INSTALLED'
    ) {
      return new PageScreenshotFailure('BROWSER_LAUNCH_FAILED', error);
    }
    if (
      error.code === 'NAVIGATION_FAILED' ||
      error.code === 'NAVIGATION_TIMEOUT' ||
      error.code === 'UNSAFE_REDIRECT' ||
      error.code === 'UNSAFE_DESTINATION'
    ) {
      return new PageScreenshotFailure('NAVIGATION_FAILED', error);
    }
  }
  if (error instanceof ScreenshotSizeLimitError) {
    return new PageScreenshotFailure('SCREENSHOT_GENERATION_FAILED', error);
  }
  return new PageScreenshotFailure('CAPTURE_FAILED', error);
}

async function capturePublicPage(
  targetValue: string,
  websiteUrl: string,
  websiteDomain: string,
  screenshotId: string,
  requestedMode: CaptureRequestMode = 'automatic',
): Promise<{
  content: Buffer;
  width: number;
  height: number;
  documentWidth: number;
  documentHeight: number;
  httpStatus: number;
  finalUrl: string;
  captureMode: PageScreenshotCaptureMode;
  title?: string;
}> {
  const configuredUrl = new URL(websiteUrl);
  const configuredPort = configuredUrl.port;
  const target = validateBrowserTarget(targetValue, websiteDomain, configuredUrl, configuredPort);
  const launchStartedAt = Date.now();
  logCaptureDiagnostic({
    screenshotId,
    stage: 'BROWSER_LAUNCH_START',
    captureMode: requestedMode,
    startedAt: launchStartedAt,
    timeoutMs: BROWSER_LAUNCH_TIMEOUT_MS,
  });
  let browser: Browser;
  try {
    browser = await chromium.launch({ headless: true, timeout: BROWSER_LAUNCH_TIMEOUT_MS });
    logCaptureDiagnostic({
      screenshotId,
      stage: 'BROWSER_LAUNCH_SUCCESS',
      captureMode: requestedMode,
      startedAt: launchStartedAt,
      timeoutMs: BROWSER_LAUNCH_TIMEOUT_MS,
      browser,
    });
  } catch (error) {
    logCaptureDiagnostic({
      screenshotId,
      stage: 'BROWSER_LAUNCH_FAILED',
      captureMode: requestedMode,
      startedAt: launchStartedAt,
      timeoutMs: BROWSER_LAUNCH_TIMEOUT_MS,
      error,
      failureKind: 'BROWSER_LAUNCH_FAILED',
    });
    throw new PageScreenshotFailure('BROWSER_LAUNCH_FAILED', error);
  }
  let browserDisconnectedDuringCapture = false;
  let captureFinished = false;
  browser.on('disconnected', () => {
    if (!captureFinished) {
      browserDisconnectedDuringCapture = true;
      logCaptureDiagnostic({
        screenshotId,
        stage: 'BROWSER_DISCONNECTED_DURING_CAPTURE',
        captureMode: requestedMode,
        startedAt: launchStartedAt,
        browser,
        browserDisconnectedDuringCapture: true,
        failureKind: 'BROWSER_DISCONNECTED_DURING_CAPTURE',
      });
    }
  });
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
      logCaptureDiagnostic({
        screenshotId,
        stage: 'BROWSER_CONTEXT_SETUP_FAILED',
        captureMode: requestedMode,
        startedAt: launchStartedAt,
        browser,
        browserDisconnectedDuringCapture,
        error,
        failureKind: 'BROWSER_CONTEXT_SETUP_FAILED',
      });
      throw new PageScreenshotFailure('BROWSER_LAUNCH_FAILED', error);
    }

    let navigationStatus: number;
    let finalUrl: string;
    const navigationStartedAt = Date.now();
    logCaptureDiagnostic({
      screenshotId,
      stage: 'PAGE_NAVIGATION_START',
      captureMode: requestedMode,
      startedAt: navigationStartedAt,
      timeoutMs: NAVIGATION_TIMEOUT_MS,
      browser,
      page,
      browserDisconnectedDuringCapture,
    });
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
      logCaptureDiagnostic({
        screenshotId,
        stage: 'PAGE_NAVIGATION_SUCCESS',
        captureMode: requestedMode,
        startedAt: navigationStartedAt,
        timeoutMs: NAVIGATION_TIMEOUT_MS,
        browser,
        page,
        browserDisconnectedDuringCapture,
      });
    } catch (error) {
      logCaptureDiagnostic({
        screenshotId,
        stage: 'PAGE_NAVIGATION_FAILED',
        captureMode: requestedMode,
        startedAt: navigationStartedAt,
        timeoutMs: NAVIGATION_TIMEOUT_MS,
        browser,
        page,
        browserDisconnectedDuringCapture,
        error,
      });
      throw new PageScreenshotFailure('NAVIGATION_FAILED', error);
    }

    try {
      const dimensionsStartedAt = Date.now();
      let dimensions: DocumentDimensions;
      try {
        dimensions = await page.evaluate(() => ({
          width: document.documentElement.scrollWidth,
          height: document.documentElement.scrollHeight,
        }));
      } catch (error) {
        logCaptureDiagnostic({
          screenshotId,
          stage: 'PAGE_DIMENSIONS_MEASUREMENT_FAILED',
          captureMode: requestedMode,
          startedAt: dimensionsStartedAt,
          browser,
          page,
          browserDisconnectedDuringCapture,
          error,
        });
        throw error;
      }
      logCaptureDiagnostic({
        screenshotId,
        stage: 'PAGE_DIMENSIONS_MEASURED',
        captureMode: requestedMode,
        startedAt: dimensionsStartedAt,
        browser,
        page,
        browserDisconnectedDuringCapture,
        documentDimensions: dimensions,
      });
      const withinFullPageLimit = dimensions.width <= VIEWPORT.width &&
        dimensions.height <= MAX_PAGE_HEIGHT;
      if (requestedMode === 'full_page' && !withinFullPageLimit) {
        const error = new ScreenshotDimensionLimitError();
        logCaptureDiagnostic({
          screenshotId,
          stage: 'FULL_PAGE_SCREENSHOT_FAILED',
          captureMode: 'full_page',
          startedAt: dimensionsStartedAt,
          browser,
          page,
          browserDisconnectedDuringCapture,
          documentDimensions: dimensions,
          error,
          failureKind: 'FULL_PAGE_DIMENSION_LIMIT_EXCEEDED',
        });
        throw error;
      }
      const fullPage = requestedMode === 'full_page' ||
        (requestedMode === 'automatic' && withinFullPageLimit);
      let captureMode: PageScreenshotCaptureMode = fullPage ? 'full_page' : 'viewport_limited';
      let screenshot: Buffer;
      const captureViewportFallback = async (fullPageError: unknown): Promise<Buffer> => {
        captureMode = 'viewport_fallback';
        try {
          const fallback = await captureScreenshotAttempt({
            screenshotId,
            captureMode,
            fullPage: false,
            timeoutMs: VIEWPORT_SCREENSHOT_TIMEOUT_MS,
            browser,
            page,
            browserDisconnectedDuringCapture,
            documentDimensions: dimensions,
          });
          if (fallback.byteLength > MAX_SCREENSHOT_BYTES) {
            const sizeError = new ScreenshotSizeLimitError();
            logCaptureDiagnostic({
              screenshotId,
              stage: 'VIEWPORT_SCREENSHOT_REJECTED',
              captureMode,
              startedAt: Date.now(),
              browser,
              page,
              browserDisconnectedDuringCapture,
              documentDimensions: dimensions,
              screenshotBufferBytes: fallback.byteLength,
              error: sizeError,
              failureKind: 'SCREENSHOT_BUFFER_TOO_LARGE',
            });
            throw sizeError;
          }
          return fallback;
        } catch (viewportError) {
          throw new ScreenshotFallbackError(fullPageError, viewportError);
        }
      };
      if (fullPage) {
        try {
          screenshot = await captureScreenshotAttempt({
            screenshotId,
            captureMode: 'full_page',
            fullPage: true,
            timeoutMs: FULL_PAGE_SCREENSHOT_TIMEOUT_MS,
            browser,
            page,
            browserDisconnectedDuringCapture,
            documentDimensions: dimensions,
          });
        } catch (fullPageError) {
          if (requestedMode !== 'automatic') throw fullPageError;
          screenshot = await captureViewportFallback(fullPageError);
        }
        if (screenshot.byteLength > MAX_SCREENSHOT_BYTES) {
          const sizeError = new ScreenshotSizeLimitError();
          logCaptureDiagnostic({
            screenshotId,
            stage: 'FULL_PAGE_SCREENSHOT_REJECTED',
            captureMode: 'full_page',
            startedAt: Date.now(),
            browser,
            page,
            browserDisconnectedDuringCapture,
            documentDimensions: dimensions,
            screenshotBufferBytes: screenshot.byteLength,
            error: sizeError,
            failureKind: 'SCREENSHOT_BUFFER_TOO_LARGE',
          });
          if (requestedMode !== 'automatic') throw sizeError;
          screenshot = await captureViewportFallback(sizeError);
        }
      } else {
        screenshot = await captureScreenshotAttempt({
          screenshotId,
          captureMode: requestedMode === 'viewport' ? 'viewport' : captureMode,
          fullPage: false,
          timeoutMs: VIEWPORT_SCREENSHOT_TIMEOUT_MS,
          browser,
          page,
          browserDisconnectedDuringCapture,
          documentDimensions: dimensions,
        });
      }
      if (screenshot.byteLength > MAX_SCREENSHOT_BYTES) {
        const error = new ScreenshotSizeLimitError();
        logCaptureDiagnostic({
          screenshotId,
          stage: 'VIEWPORT_SCREENSHOT_REJECTED',
          captureMode,
          startedAt: Date.now(),
          browser,
          page,
          browserDisconnectedDuringCapture,
          documentDimensions: dimensions,
          screenshotBufferBytes: screenshot.byteLength,
          error,
          failureKind: 'SCREENSHOT_BUFFER_TOO_LARGE',
        });
        throw error;
      }
      const title = (await page.title()).trim();
      captureFinished = true;
      return {
        content: screenshot,
        width: VIEWPORT.width,
        height: captureMode === 'full_page' ? Math.max(1, dimensions.height) : VIEWPORT.height,
        documentWidth: dimensions.width,
        documentHeight: dimensions.height,
        httpStatus: navigationStatus,
        finalUrl,
        captureMode,
        ...(title ? { title } : {}),
      };
    } catch (error) {
      if (error instanceof ScreenshotFallbackError) {
        logCaptureDiagnostic({
          screenshotId,
          stage: 'FULL_PAGE_AND_VIEWPORT_SCREENSHOT_FAILED',
          captureMode: 'viewport_fallback',
          startedAt: Date.now(),
          browser,
          page,
          browserDisconnectedDuringCapture,
          error,
          failureKind: 'FULL_PAGE_AND_VIEWPORT_SCREENSHOT_FAILED',
        });
      } else if (!(error instanceof ScreenshotDimensionLimitError)) {
        logCaptureDiagnostic({
          screenshotId,
          stage: 'SCREENSHOT_GENERATION_FAILED',
          captureMode: requestedMode,
          startedAt: Date.now(),
          browser,
          browserDisconnectedDuringCapture,
          error,
        });
      }
      throw new PageScreenshotFailure('SCREENSHOT_GENERATION_FAILED', error);
    }
  } catch (error) {
    hasPrimaryError = true;
    captureFinished = true;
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
      logCaptureDiagnostic({
        screenshotId,
        stage: 'BROWSER_CLEANUP_FAILED',
        captureMode: requestedMode,
        startedAt: Date.now(),
        browser,
        browserDisconnectedDuringCapture,
        error: cleanupError,
        failureKind: hasPrimaryError
          ? 'BROWSER_CLEANUP_FAILED_AFTER_CAPTURE_FAILURE'
          : 'BROWSER_CLEANUP_FAILED',
      });
      if (!hasPrimaryError) throw new PageScreenshotFailure('CAPTURE_FAILED', cleanupError);
    }
  }
}

async function captureScreenshotAttempt(options: {
  screenshotId: string;
  captureMode: CaptureRequestMode | PageScreenshotCaptureMode;
  fullPage: boolean;
  timeoutMs: number;
  browser: Browser;
  page: Page;
  browserDisconnectedDuringCapture: boolean;
  documentDimensions: DocumentDimensions;
}): Promise<Buffer> {
  const stagePrefix = options.fullPage ? 'FULL_PAGE' : 'VIEWPORT';
  const startedAt = Date.now();
  logCaptureDiagnostic({
    ...options,
    stage: `${stagePrefix}_SCREENSHOT_START`,
    startedAt,
  });
  try {
    const screenshot = await options.page.screenshot({
      type: 'jpeg',
      quality: 75,
      fullPage: options.fullPage,
      timeout: options.timeoutMs,
      animations: 'disabled',
      caret: 'hide',
    });
    logCaptureDiagnostic({
      ...options,
      stage: `${stagePrefix}_SCREENSHOT_SUCCESS`,
      startedAt,
      screenshotBufferBytes: screenshot.byteLength,
    });
    return screenshot;
  } catch (error) {
    logCaptureDiagnostic({
      ...options,
      stage: `${stagePrefix}_SCREENSHOT_FAILED`,
      startedAt,
      error,
    });
    throw error;
  }
}

function logCaptureDiagnostic(state: CaptureDiagnosticState): void {
  const memory = process.memoryUsage();
  const errorDetails = state.error === undefined
    ? undefined
    : safeCaptureErrorDetails(
      state.error,
      state.browser,
      state.page,
    );
  const fields = {
    screenshotId: state.screenshotId,
    stage: state.stage,
    captureMode: state.captureMode,
    elapsedMs: Math.max(0, Date.now() - state.startedAt),
    ...(state.timeoutMs !== undefined ? { timeoutMs: state.timeoutMs } : {}),
    ...(state.browser
      ? { browserConnected: state.browser.isConnected() }
      : state.browserConnected !== undefined
        ? { browserConnected: state.browserConnected }
        : {}),
    ...(state.page
      ? { pageClosed: state.page.isClosed() }
      : state.pageClosed !== undefined
        ? { pageClosed: state.pageClosed }
        : {}),
    viewportWidth: state.page?.viewportSize()?.width ?? VIEWPORT.width,
    viewportHeight: state.page?.viewportSize()?.height ?? VIEWPORT.height,
    ...(state.browserDisconnectedDuringCapture ||
    (state.browser !== undefined && !state.browser.isConnected())
      ? { browserDisconnectedDuringCapture: true }
      : {}),
    ...(state.documentDimensions
      ? {
        documentScrollWidth: state.documentDimensions.width,
        documentScrollHeight: state.documentDimensions.height,
      }
      : {}),
    ...(state.imageDimensions
      ? {
        screenshotWidth: state.imageDimensions.width,
        screenshotHeight: state.imageDimensions.height,
      }
      : {}),
    ...(state.screenshotBufferBytes !== undefined
      ? { screenshotBufferBytes: state.screenshotBufferBytes }
      : {}),
    memory: {
      rss: memory.rss,
      heapUsed: memory.heapUsed,
      external: memory.external,
    },
    processUptimeSeconds: Number(process.uptime().toFixed(3)),
    ...(errorDetails ?? {}),
    ...(state.failureKind ? { failureKind: state.failureKind } : {}),
    ...(state.error instanceof ScreenshotFallbackError
      ? {
        fullPageError: safeCaptureErrorDetails(
          state.error.fullPageError,
          state.browser,
          state.page,
        ),
        viewportError: safeCaptureErrorDetails(
          state.error.viewportError,
          state.browser,
          state.page,
        ),
      }
      : {}),
  };
  if (
    state.error ||
    state.failureKind ||
    state.stage.endsWith('_FAILED') ||
    state.stage.endsWith('_REJECTED')
  ) {
    logger.warn(fields, state.stage);
  } else {
    logger.info(fields, state.stage);
  }
}

function safeCaptureErrorDetails(
  error: unknown,
  browser?: Browser,
  page?: Page,
): {
  errorName: string;
  errorMessage: string;
  failureKind: string;
  providerErrorCode?: string;
  providerHttpStatus?: number;
} {
  const diagnostics = safeErrorDiagnostics(error);
  const rawMessage = readErrorProperty(error, 'message');
  const message = typeof rawMessage === 'string' ? rawMessage.slice(0, 500) : '';
  const lowerMessage = message.toLowerCase();
  let failureKind = 'CAPTURE_OPERATION_FAILED';
  if (error instanceof ScreenshotSizeLimitError) {
    failureKind = 'SCREENSHOT_BUFFER_TOO_LARGE';
  } else if (error instanceof ScreenshotDimensionLimitError) {
    failureKind = 'FULL_PAGE_DIMENSION_LIMIT_EXCEEDED';
  } else if (browser && !browser.isConnected() && /crash|exited|terminated/.test(lowerMessage)) {
    failureKind = 'BROWSER_PROCESS_CRASHED_OR_EXITED';
  } else if (browser && !browser.isConnected()) {
    failureKind = 'BROWSER_DISCONNECTED_DURING_CAPTURE';
  } else if (page?.isClosed()) {
    failureKind = 'PAGE_CLOSED_DURING_CAPTURE';
  } else if (diagnostics.errorName === 'TimeoutError') {
    failureKind = 'PLAYWRIGHT_OPERATION_TIMEOUT';
  } else if (error instanceof ScreenshotFallbackError) {
    failureKind = 'FULL_PAGE_AND_VIEWPORT_SCREENSHOT_FAILED';
  }

  let errorMessage = 'Operation failed; details omitted for safety.';
  if (error instanceof ScreenshotSizeLimitError) {
    errorMessage = 'Screenshot image exceeded the configured size limit.';
  } else if (error instanceof ScreenshotDimensionLimitError) {
    errorMessage = 'Page dimensions exceeded the configured full-page capture limit.';
  } else if (diagnostics.errorName === 'TimeoutError') {
    const timeout = /^Timeout (\d+)ms exceeded/i.exec(message)?.[1];
    errorMessage = timeout
      ? `Playwright operation timed out after ${timeout} ms.`
      : 'Playwright operation timed out.';
  } else if (/page crashed|browser process.*(?:exited|terminated)/i.test(message)) {
    errorMessage = 'The browser page or process crashed or exited during capture.';
  } else if (/target page, context or browser has been closed|target closed/i.test(message)) {
    errorMessage = 'The browser page, context, or connection closed during capture.';
  } else if (error instanceof ScreenshotFallbackError) {
    errorMessage = 'Both full-page and viewport screenshot attempts failed.';
  }

  return {
    errorName: diagnostics.errorName,
    errorMessage,
    failureKind,
    ...(diagnostics.providerErrorCode
      ? { providerErrorCode: diagnostics.providerErrorCode }
      : {}),
    ...(diagnostics.providerHttpStatus
      ? { providerHttpStatus: diagnostics.providerHttpStatus }
      : {}),
  };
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
  const retryableFilter = { status: 'running', updatedAt: { $lt: staleAt }, recoveryAttempts: 0 };
  const retryable = await PageScreenshotModel.find(retryableFilter)
    .select('_id updatedAt')
    .limit(100)
    .lean();
  const requeued = await PageScreenshotModel.updateMany(
    retryableFilter,
    {
      $set: {
        status: 'pending',
        failureCode: 'CAPTURE_INTERRUPTED',
        failureMessage: 'An interrupted capture was safely queued for retry.',
      },
      $inc: { recoveryAttempts: 1 },
    },
  );
  if (requeued.modifiedCount > 0) {
    for (const capture of retryable) {
      logCaptureDiagnostic({
        screenshotId: capture._id.toString(),
        stage: 'STALE_CAPTURE_REQUEUED',
        captureMode: 'automatic',
        startedAt: capture.updatedAt.getTime(),
        failureKind: 'OUTER_WORKER_INTERRUPTED',
      });
    }
  }

  const exhaustedFilter = {
    status: 'running',
    updatedAt: { $lt: staleAt },
    recoveryAttempts: { $gte: 1 },
  };
  const exhausted = await PageScreenshotModel.find(exhaustedFilter)
    .select('_id updatedAt')
    .limit(100)
    .lean();
  const failed = await PageScreenshotModel.updateMany(
    exhaustedFilter,
    {
      $set: {
        status: 'failed',
        activeCapture: false,
        failureCode: 'CAPTURE_INTERRUPTED',
        failureMessage: 'Capture was interrupted. You can try again.',
      },
    },
  );
  if (failed.modifiedCount > 0) {
    for (const capture of exhausted) {
      logCaptureDiagnostic({
        screenshotId: capture._id.toString(),
        stage: 'STALE_CAPTURE_FAILED',
        captureMode: 'automatic',
        startedAt: capture.updatedAt.getTime(),
        failureKind: 'OUTER_WORKER_INTERRUPTED',
      });
    }
  }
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
  const original = safeCaptureErrorDetails(failure.originalError);
  const fields = {
    screenshotId,
    failureCode: failure.code,
    errorName: original.errorName,
    errorMessage: original.errorMessage,
    failureKind: original.failureKind,
    ...(original.providerErrorCode ? { providerErrorCode: original.providerErrorCode } : {}),
    ...(original.providerHttpStatus ? { providerHttpStatus: original.providerHttpStatus } : {}),
    ...(failure.originalError instanceof ScreenshotFallbackError
      ? {
        fullPageError: safeCaptureErrorDetails(failure.originalError.fullPageError),
        viewportError: safeCaptureErrorDetails(failure.originalError.viewportError),
      }
      : {}),
  };

  if (metadataError !== undefined) {
    const metadata = safeCaptureErrorDetails(metadataError);
    logger.error(
      {
        ...fields,
        metadataFailureCode: 'METADATA_PERSISTENCE_FAILED',
        metadataErrorName: metadata.errorName,
        metadataErrorMessage: metadata.errorMessage,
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

function isNodeErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code;
}
