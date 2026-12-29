import { randomUUID } from 'node:crypto';
import { access, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import sharp from 'sharp';
import { DestinationError, parseHttpUrl, resolvePublicAddresses } from './security/destination.js';
import { SafeBrowserProxy } from './security/safe-proxy.js';
import { CAPTURE_LIMITS } from './limits.js';
import {
  installCaptureStyles,
  measurePage,
  restoreCaptureStyles,
  scrollToY,
  updateOverlayMask,
  waitForFonts,
  waitForVisibleImages,
  type CaptureStyleHandles,
  type PageMetrics,
} from './page-analysis.js';
import { stitchCaptures, type CaptureTileFile } from './stitch.js';
import type {
  CaptureProgress,
  CaptureRequest,
  CaptureResult,
  ViewportCaptureMetadata,
} from './types.js';

const DEFAULT_OUTPUTS_DIRECTORY = path.join(tmpdir(), 'tmtr20-screenshot-captures');
const NAVIGATION_TIMEOUT_MS = 25_000;
const BROWSER_LAUNCH_TIMEOUT_MS = 15_000;
const SCREENSHOT_TIMEOUT_MS = 8_000;
const FONT_TIMEOUT_MS = 5_000;
const IMAGE_TIMEOUT_MS = 900;
const MAX_WARMUP_STEPS_MULTIPLIER = 3;

export type ScrollCaptureOptions = CaptureRequest;

export class CaptureFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CaptureFailure';
  }
}

type CaptureProgressHandler = (progress: CaptureProgress) => void;

type TileRecord = CaptureTileFile & {
  index: number;
  bytes: number;
  viewportWidth: number;
  viewportHeight: number;
};

export async function captureAndStitch(
  jobId: string,
  request: ScrollCaptureOptions,
  onProgress: CaptureProgressHandler,
  outputRoot = DEFAULT_OUTPUTS_DIRECTORY,
): Promise<CaptureResult> {
  const outputDirectory = path.join(outputRoot, jobId);
  const captureDirectory = path.join(outputDirectory, 'captures');
  await mkdir(outputRoot, { recursive: true });
  await mkdir(outputDirectory);
  await mkdir(captureDirectory);

  const startedAt = Date.now();
  const deadline = startedAt + request.maxDurationMs;
  let completedViewportCount = 0;
  const reportMetrics = (metrics: PageMetrics) => {
    const step = Math.max(1, request.viewportHeight - request.overlap);
    onProgress({
      currentScrollY: metrics.scrollY,
      totalHeight: metrics.scrollHeight,
      completedViewports: completedViewportCount,
      estimatedViewports: Math.max(
        1,
        Math.ceil(Math.max(0, metrics.scrollHeight - request.viewportHeight) / step) + 2,
      ),
    });
  };
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let proxy: SafeBrowserProxy | undefined;
  let styleHandles: CaptureStyleHandles | undefined;
  let primaryError: unknown;
  let result: CaptureResult | undefined;
  let navigationStatus = 0;
  let finalUrl = request.url;
  let capturedTitle: string | undefined;
  const allowedHostname = request.allowedHostname?.toLowerCase().replace(/\.$/, '');
  const allowedPort = request.allowedPort;

  try {
    const target = parseHttpUrl(request.url);
    await resolvePublicAddresses(target.hostname);
    const browserChannel = process.env.SCREENSHOT_BROWSER_CHANNEL;
    if (browserChannel && browserChannel !== 'chrome') {
      throw new CaptureFailure(
        'BROWSER_CHANNEL_UNSUPPORTED',
        'SCREENSHOT_BROWSER_CHANNEL supports only "chrome".',
      );
    }
    if (!browserChannel) {
      try {
        await access(chromium.executablePath());
      } catch {
        throw new CaptureFailure(
          'BROWSER_NOT_INSTALLED',
          'Playwright Chromium is not installed. Run "npx playwright install chromium" and try again.',
        );
      }
    }

    proxy = new SafeBrowserProxy();
    const proxyServer = await proxy.start();
    try {
      browser = await chromium.launch({
        headless: true,
        timeout: Math.min(BROWSER_LAUNCH_TIMEOUT_MS, remainingTimeout(deadline, BROWSER_LAUNCH_TIMEOUT_MS)),
        proxy: { server: proxyServer, bypass: '' },
        ...(browserChannel === 'chrome' ? { channel: 'chrome' as const } : {}),
        args: [
          '--proxy-bypass-list=<-loopback>',
          '--disable-webrtc',
        ],
      });
    } catch (error) {
      throw mapPlaywrightError(error, 'BROWSER_LAUNCH_FAILED', 'Chromium could not be launched.');
    }

    context = await browser.newContext({
      acceptDownloads: false,
      deviceScaleFactor: 1,
      serviceWorkers: 'block',
      viewport: {
        width: request.viewportWidth,
        height: request.viewportHeight,
      },
    });
    let blockedMainFrameNavigation = false;
    await context.route('**/*', async (route) => {
      const routedRequest = route.request();
      const isMainFrameNavigation = () => {
        try {
          return routedRequest.isNavigationRequest() && routedRequest.frame() === page?.mainFrame();
        } catch {
          return false;
        }
      };
      try {
        if (!['GET', 'HEAD', 'OPTIONS'].includes(routedRequest.method().toUpperCase())) {
          if (isMainFrameNavigation()) blockedMainFrameNavigation = true;
          await abortBlockedRoute(route);
          return;
        }
        const requestUrl = parseHttpUrl(routedRequest.url());
        if (
          allowedHostname &&
          requestUrl.hostname.toLowerCase().replace(/\.$/, '') !== allowedHostname
        ) {
          throw new DestinationError('UNSAFE_DESTINATION');
        }
        if (allowedPort !== undefined) {
          const requestPort = requestUrl.port
            ? Number(requestUrl.port)
            : requestUrl.protocol === 'https:' ? 443 : 80;
          if (requestPort !== allowedPort) throw new DestinationError('UNSAFE_DESTINATION');
        }
        await resolvePublicAddresses(requestUrl.hostname);
        await route.continue();
      } catch {
        if (isMainFrameNavigation()) blockedMainFrameNavigation = true;
        await abortBlockedRoute(route);
      }
    });
    await context.routeWebSocket('**/*', (webSocket) => webSocket.close());
    page = await context.newPage();
    const activePage = page;
    context.on('page', (newPage) => {
      if (newPage !== activePage) void newPage.close();
    });
    page.setDefaultTimeout(5_000);
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    page.on('download', (download) => void download.cancel());
    page.on('framenavigated', (frame) => {
      const frameUrl = frame.url();
      if (frameUrl === 'about:blank') return;
      if (frame === activePage.mainFrame() && !/^https?:\/\//i.test(frameUrl)) {
        blockedMainFrameNavigation = true;
        void activePage.close();
      } else if (!/^https?:\/\//i.test(frameUrl) && !/^(?:data|blob):/i.test(frameUrl)) {
        void frame.frameElement()
          .then((element) => element.evaluate((node) => node.parentNode?.removeChild(node)))
          .catch(() => {
            blockedMainFrameNavigation = true;
            void activePage.close();
          });
      }
    });

    const navigationTimeout = remainingTimeout(deadline, NAVIGATION_TIMEOUT_MS);
    try {
      const navigation = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: navigationTimeout });
      navigationStatus = navigation?.status() ?? 0;
      finalUrl = page.url();
      if (!/^https?:\/\//i.test(page.url())) {
        throw new CaptureFailure(
          'UNSAFE_REDIRECT',
          'The page redirected to a destination that is not allowed.',
        );
      }
    } catch (error) {
      if (blockedMainFrameNavigation) {
        throw new CaptureFailure(
          'UNSAFE_REDIRECT',
          'The page redirected to a destination that is not allowed.',
        );
      }
      throw mapPlaywrightError(error, 'NAVIGATION_FAILED', 'The page could not be loaded in time.');
    }

    await delayWithinDeadline(request.renderDelayMs, deadline);
    await waitForFonts(page, Math.min(FONT_TIMEOUT_MS, remainingTimeout(deadline, FONT_TIMEOUT_MS)));
    styleHandles = await installCaptureStyles(page);

    let metrics = await checkedMetrics(page, request, deadline, reportMetrics);
    const step = request.viewportHeight - request.overlap;
    let targetY = 0;
    let warmupSteps = 0;
    let warmupComplete = false;
    const maxWarmupSteps = request.maxViewports * MAX_WARMUP_STEPS_MULTIPLIER;

    while (warmupSteps < maxWarmupSteps) {
      ensureTimeRemaining(deadline);
      await scrollToY(page, targetY);
      await delayWithinDeadline(request.renderDelayMs, deadline);
      await waitForVisibleImages(page, Math.min(IMAGE_TIMEOUT_MS, remainingTimeout(deadline, IMAGE_TIMEOUT_MS)));
      metrics = await checkedMetrics(page, request, deadline, reportMetrics);
      warmupSteps += 1;

      const atBottom = metrics.scrollY + metrics.viewportHeight >= metrics.scrollHeight - 1;
      if (atBottom) {
        const previousHeight = metrics.scrollHeight;
        await delayWithinDeadline(request.renderDelayMs, deadline);
        const remeasured = await checkedMetrics(page, request, deadline, reportMetrics);
        if (remeasured.scrollHeight <= previousHeight) {
          warmupComplete = true;
          break;
        }
        metrics = remeasured;
      }

      const nextY = metrics.scrollY + step;
      if (nextY <= targetY) {
        throw new CaptureFailure('PAGE_SCROLL_FAILED', 'The page could not be scrolled to load its content.');
      }
      targetY = nextY;
    }
    if (!warmupComplete && warmupSteps >= maxWarmupSteps) {
      throw new CaptureFailure(
        'PAGE_DID_NOT_SETTLE',
        'The page kept changing while lazy-loaded content was being prepared.',
      );
    }

    await scrollToY(page, 0);
    await delayWithinDeadline(request.renderDelayMs, deadline);
    await waitForVisibleImages(page, Math.min(IMAGE_TIMEOUT_MS, remainingTimeout(deadline, IMAGE_TIMEOUT_MS)));
    metrics = await checkedMetrics(page, request, deadline, reportMetrics);

    const tiles: TileRecord[] = [];
    let totalTileBytes = 0;
    let nextCaptureY = 0;
    let stableBottomChecks = 0;
    let previousBottomHeight = -1;
    let previousCaptureY = -1;

    while (true) {
      ensureTimeRemaining(deadline);
      if (tiles.length >= request.maxViewports) {
        throw new CaptureFailure(
          'VIEWPORT_LIMIT_EXCEEDED',
          'The page needs more viewport captures than the configured limit.',
        );
      }

      await scrollToY(page, nextCaptureY);
      await delayWithinDeadline(request.renderDelayMs, deadline);
      await waitForVisibleImages(page, Math.min(IMAGE_TIMEOUT_MS, remainingTimeout(deadline, IMAGE_TIMEOUT_MS)));
      metrics = await checkedMetrics(page, request, deadline, reportMetrics);
      const scrollY = metrics.scrollY;
      const atBottomBeforeCapture = scrollY + metrics.viewportHeight >= metrics.scrollHeight - 1;
      if (scrollY <= previousCaptureY && !atBottomBeforeCapture) {
        throw new CaptureFailure('PAGE_SCROLL_FAILED', 'The page did not advance during viewport capture.');
      }
      previousCaptureY = scrollY;
      const captureIndex = tiles.length + 1;
      const maskedElements = await updateOverlayMask(page, styleHandles);
      const screenshotTimeout = remainingTimeout(deadline, SCREENSHOT_TIMEOUT_MS);
      let screenshot: Buffer;
      try {
        screenshot = await page.screenshot({
          type: 'jpeg',
          quality: 86,
          fullPage: false,
          animations: 'disabled',
          caret: 'hide',
          timeout: screenshotTimeout,
        });
      } catch (error) {
        throw mapPlaywrightError(
          error,
          'VIEWPORT_CAPTURE_FAILED',
          'A viewport image could not be captured.',
        );
      }

      if (screenshot.byteLength > CAPTURE_LIMITS.maxViewportImageBytes) {
        throw new CaptureFailure(
          'VIEWPORT_IMAGE_TOO_LARGE',
          'A viewport image exceeded the image-size limit.',
        );
      }
      totalTileBytes += screenshot.byteLength;
      if (totalTileBytes > CAPTURE_LIMITS.maxDebugCaptureBytes) {
        throw new CaptureFailure(
          'CAPTURE_DATA_LIMIT_EXCEEDED',
          'The temporary viewport images exceeded the capture-data limit.',
        );
      }

      const imageMetadata = await sharp(screenshot).metadata();
      if (!imageMetadata.width || !imageMetadata.height) {
        throw new CaptureFailure('VIEWPORT_IMAGE_INVALID', 'A viewport image could not be read.');
      }
      const filename = `viewport-${String(captureIndex).padStart(3, '0')}.jpg`;
      const tilePath = path.join(captureDirectory, filename);
      await writeFile(tilePath, screenshot, { flag: 'wx', mode: 0o600 });
      const tileStat = await stat(tilePath);
      const tile: TileRecord = {
        path: tilePath,
        index: captureIndex,
        scrollY,
        width: imageMetadata.width,
        height: imageMetadata.height,
        viewportWidth: metrics.viewportWidth,
        viewportHeight: metrics.viewportHeight,
        bytes: tileStat.size,
      };
      tiles.push(tile);
      completedViewportCount = tiles.length;

      metrics = await checkedMetrics(page, request, deadline, reportMetrics);

      const atBottom = metrics.scrollY + metrics.viewportHeight >= metrics.scrollHeight - 1;
      if (atBottom) {
        await delayWithinDeadline(request.renderDelayMs, deadline);
        const remeasured = await checkedMetrics(page, request, deadline, reportMetrics);
        if (remeasured.scrollHeight > metrics.scrollHeight) {
          stableBottomChecks = 0;
          previousBottomHeight = remeasured.scrollHeight;
          nextCaptureY = metrics.scrollY + step;
          continue;
        }
        if (previousBottomHeight === remeasured.scrollHeight) stableBottomChecks += 1;
        else {
          previousBottomHeight = remeasured.scrollHeight;
          stableBottomChecks = 1;
        }
        if (stableBottomChecks >= 2) {
          metrics = remeasured;
          break;
        }
        nextCaptureY = metrics.scrollY;
        continue;
      }

      stableBottomChecks = 0;
      nextCaptureY = metrics.scrollY + step;
    }

    if (metrics.scrollWidth > request.viewportWidth + 2) {
      throw new CaptureFailure(
        'PAGE_WIDER_THAN_VIEWPORT',
        'The page is wider than the selected viewport; horizontal stitching is not supported.',
      );
    }

    try {
      capturedTitle = (await page.title()).trim();
    } catch {
      capturedTitle = undefined;
    }
    const stitchedPath = path.join(outputDirectory, 'stitched.jpg');
    let stitched: { width: number; height: number; bytes: number };
    try {
      stitched = await stitchCaptures(
        tiles,
        stitchedPath,
        request.viewportWidth,
        Math.ceil(metrics.scrollHeight),
        CAPTURE_LIMITS.maxOutputBytes,
      );
    } catch (error) {
      if (error instanceof CaptureFailure) throw error;
      const message = error instanceof Error ? error.message : '';
      if (message === 'STITCH_OUTPUT_TOO_LARGE') {
        throw new CaptureFailure('OUTPUT_IMAGE_TOO_LARGE', 'The stitched image exceeded the output-size limit.');
      }
      throw new CaptureFailure('STITCH_FAILED', 'The viewport images could not be stitched.');
    }

    result = {
      width: stitched.width,
      height: stitched.height,
      bytes: stitched.bytes,
      durationMs: Date.now() - startedAt,
      imageUrl: `/api/captures/${jobId}/image`,
      captures: tiles.map((tile) => toCaptureMetadata(tile, jobId)),
      documentWidth: metrics.scrollWidth,
      documentHeight: metrics.scrollHeight,
      httpStatus: navigationStatus,
      finalUrl,
      ...(capturedTitle ? { title: capturedTitle } : {}),
    };
  } catch (error) {
    primaryError = error;
  }

  const cleanupErrors: unknown[] = [];
  if (page && styleHandles && !page.isClosed()) {
    try {
      await restoreCaptureStyles(page, styleHandles);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (context) {
    try {
      await context.close();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (browser) {
    try {
      await browser.close();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (proxy) {
    try {
      await proxy.close();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }

  if (primaryError !== undefined || cleanupErrors.length > 0 || !result) {
    try {
      await rm(outputDirectory, { recursive: true, force: true });
    } catch {
      console.error(JSON.stringify({ event: 'capture_temp_cleanup_failed', jobId }));
    }
    if (primaryError !== undefined) throw toCaptureFailure(primaryError);
    if (cleanupErrors.length > 0) {
      console.error(JSON.stringify({ event: 'capture_resource_cleanup_failed', jobId }));
      throw new CaptureFailure('CLEANUP_FAILED', 'Capture resources could not be closed safely.');
    }
    throw new CaptureFailure('CAPTURE_FAILED', 'The screenshot capture did not complete.');
  }

  return result;
}

function toCaptureMetadata(tile: TileRecord, jobId: string): ViewportCaptureMetadata {
  return {
    index: tile.index,
    scrollY: tile.scrollY,
    viewportWidth: tile.viewportWidth,
    viewportHeight: tile.viewportHeight,
    imageWidth: tile.width,
    imageHeight: tile.height,
    bytes: tile.bytes,
    imageUrl: `/api/captures/${jobId}/captures/${tile.index}`,
  };
}

async function checkedMetrics(
  page: Page,
  request: ScrollCaptureOptions,
  deadline: number,
  onMetrics?: (metrics: PageMetrics) => void,
): Promise<PageMetrics> {
  ensureTimeRemaining(deadline);
  let metrics: PageMetrics;
  try {
    metrics = await measurePage(page);
  } catch (error) {
    throw mapPlaywrightError(error, 'PAGE_ANALYSIS_FAILED', 'The page layout could not be measured.');
  }
  onMetrics?.(metrics);
  if (metrics.scrollHeight > request.maxPageHeight || metrics.scrollHeight > CAPTURE_LIMITS.maxPageHeight) {
    throw new CaptureFailure(
      'PAGE_HEIGHT_LIMIT_EXCEEDED',
      `The page exceeded the configured height limit of ${Math.min(request.maxPageHeight, CAPTURE_LIMITS.maxPageHeight)} pixels.`,
    );
  }
  if (metrics.scrollWidth > request.viewportWidth + 2) {
    throw new CaptureFailure(
      'PAGE_WIDER_THAN_VIEWPORT',
      'The page is wider than the selected viewport; horizontal stitching is not supported.',
    );
  }
  return metrics;
}

function remainingTimeout(deadline: number, maximum: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new CaptureFailure('CAPTURE_TIME_LIMIT_EXCEEDED', 'The capture exceeded its maximum duration.');
  }
  return Math.max(1, Math.min(remaining, maximum));
}

function ensureTimeRemaining(deadline: number): void {
  remainingTimeout(deadline, 1);
}

async function delayWithinDeadline(durationMs: number, deadline: number): Promise<void> {
  const duration = Math.min(durationMs, remainingTimeout(deadline, durationMs || 1));
  await new Promise<void>((resolve) => setTimeout(resolve, duration));
  ensureTimeRemaining(deadline);
}

function mapPlaywrightError(error: unknown, code: string, message: string): CaptureFailure {
  if (error instanceof CaptureFailure) return error;
  if (error instanceof DestinationError) {
    return new CaptureFailure(error.code, message);
  }
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError') {
    return new CaptureFailure(
      code === 'NAVIGATION_FAILED' ? 'NAVIGATION_TIMEOUT' :
        code === 'BROWSER_LAUNCH_FAILED' ? 'BROWSER_LAUNCH_TIMEOUT' : 'CAPTURE_OPERATION_TIMEOUT',
      message,
    );
  }
  if (code === 'BROWSER_LAUNCH_FAILED') {
    return new CaptureFailure(code, message);
  }

  async function abortBlockedRoute(route: import('playwright').Route): Promise<void> {
    try {
      await route.abort('blockedbyclient');
    } catch {
      console.warn(JSON.stringify({ event: 'blocked_request_abort_failed' }));
    }
  }
  if (code === 'NAVIGATION_FAILED') {
    return new CaptureFailure('NAVIGATION_FAILED', 'The page could not be loaded.');
  }
  return new CaptureFailure(code, message);
}

function toCaptureFailure(error: unknown): CaptureFailure {
  if (error instanceof CaptureFailure) return error;
  if (error instanceof DestinationError) {
    const messages: Record<DestinationError['code'], string> = {
      INVALID_URL: 'Enter a valid HTTP or HTTPS URL without embedded credentials.',
      UNSAFE_DESTINATION: 'The destination is private, internal, or otherwise not allowed.',
      DNS_LOOKUP_FAILED: 'The destination could not be safely resolved.',
    };
    return new CaptureFailure(error.code, messages[error.code]);
  }
  return new CaptureFailure('CAPTURE_FAILED', 'The screenshot capture failed unexpectedly.');
}

async function abortBlockedRoute(route: import('playwright').Route): Promise<void> {
  try {
    await route.abort('blockedbyclient');
  } catch {
    console.warn(JSON.stringify({ event: 'blocked_request_abort_failed' }));
  }
}
