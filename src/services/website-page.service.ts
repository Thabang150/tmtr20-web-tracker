import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { logger } from '../config/logger.js';
import { AppError } from '../middleware/error-handler.js';
import { EventModel } from '../models/event.model.js';
import {
  WebsitePageModel,
  type WebsitePage,
  type WebsitePageDiscoverySource,
} from '../models/website-page.model.js';
import {
  WebsiteModel,
  type Website,
  type WebsitePageDiscoveryStatus,
} from '../models/website.model.js';
import type { TrackEventInput } from '../validators/tracking.validators.js';
import { fetchSitemapDocument, validateSitemapUrl } from '../utils/safe-sitemap-fetch.js';
import { canonicalizeWebsitePageUrl } from '../utils/website-page-url.js';
import { assertWebsiteAccess } from './analytics.service.js';
import { crawlWebsitePageInventory } from './website-page-crawler.service.js';
import { queueDiscoveredPageScreenshot, queueInitialPageScreenshots } from './page-screenshot.service.js';

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 250;
const MAX_SITEMAP_FILES = 10;
const MAX_SITEMAP_URLS = 5_000;
const MAX_SITEMAP_DEPTH = 2;
const MAX_WARNINGS = 20;
const SITEMAP_REFRESH_TIMEOUT_MS = 30_000;
const CRAWLER_REFRESH_TIMEOUT_MS = 20_000;
const DISCOVERY_STALE_AFTER_MS = 120_000;
const MIN_SITEMAP_PAGES_BEFORE_CRAWLER = 25;

export interface WebsitePageListItem {
  id: string;
  canonicalPageKey: string;
  canonicalPath: string;
  displayPath: string;
  displayUrl: string;
  hasQueryParameters: boolean;
  title?: string;
  firstDiscoveredAt: string;
  lastDiscoveredAt: string;
  lastTrackedAt?: string;
  lastSitemapLastModAt?: string;
  lastCheckedAt?: string;
  discoverySources: WebsitePageDiscoverySource[];
  status: WebsitePage['status'];
  lastVerifiedAt?: string;
  lastHttpStatus?: number;
  pageViews: number;
}

export interface WebsitePageInventory {
  pages: WebsitePageListItem[];
  pagination: { page: number; pageSize: number; total: number };
  period: { startDate: string; endDate: string };
  discovery: WebsitePageDiscoveryInfo;
}

export interface WebsitePageDiscoveryInfo {
  status: WebsitePageDiscoveryStatus;
  pageCount: number;
  sitemapPagesFound: number;
  crawlerPagesFound: number;
  startedAt?: string;
  completedAt?: string;
  message?: string;
  warnings: string[];
}

type DiscoveryMetadata = {
  sourceUrl: string;
  sourcePath: string;
  sourceTitle?: string;
  sourceCanonicalUrl?: string;
  sourceDescription?: string;
  sourceH1?: string;
  pages: Array<{ url: string }>;
};

export async function recordDiscoveredPageLinks(
  website: Pick<Website, 'url' | 'domain'> & { _id: Types.ObjectId },
  input: TrackEventInput,
  receivedAt: Date,
): Promise<void> {
  if (input.eventName !== 'page_discovery' || !input.metadata) return;
  const metadata = input.metadata as DiscoveryMetadata;
  const sourceCanonical = canonicalizeWebsitePageUrl(website, metadata.sourceUrl);
  if (sourceCanonical) {
    await WebsitePageModel.updateOne(
      { websiteId: website._id, canonicalPageKey: sourceCanonical.canonicalPageKey },
      {
        $setOnInsert: {
          websiteId: website._id,
          canonicalPageKey: sourceCanonical.canonicalPageKey,
          canonicalUrl: sourceCanonical.canonicalUrl,
          canonicalPath: sourceCanonical.canonicalPath,
          firstDiscoveredAt: receivedAt,
          status: 'unverified',
        },
        $set: {
          lastDiscoveredAt: receivedAt,
          ...(metadata.sourceTitle ? { title: metadata.sourceTitle } : {}),
          ...(metadata.sourceDescription ? { metaDescription: metadata.sourceDescription } : {}),
          ...(metadata.sourceH1 ? { primaryH1: metadata.sourceH1 } : {}),
          lastObservedUrl: sourceCanonical.observedUrl,
        },
        $addToSet: {
          discoverySources: 'tracking',
          observedUrlVariants: sourceCanonical.observedUrl,
        },
      },
      { upsert: true, runValidators: true },
    );
  }

  const uniqueUrls = new Set<string>();
  for (const page of metadata.pages) {
    const canonical = canonicalizeWebsitePageUrl(website, page.url);
    if (!canonical) continue;
    if (uniqueUrls.has(canonical.canonicalPageKey)) continue;
    uniqueUrls.add(canonical.canonicalPageKey);

    await WebsitePageModel.updateOne(
      { websiteId: website._id, canonicalPageKey: canonical.canonicalPageKey },
      {
        $setOnInsert: {
          websiteId: website._id,
          canonicalPageKey: canonical.canonicalPageKey,
          canonicalUrl: canonical.canonicalUrl,
          canonicalPath: canonical.canonicalPath,
          firstDiscoveredAt: receivedAt,
          status: 'unverified',
        },
        $set: {
          lastDiscoveredAt: receivedAt,
          lastObservedUrl: canonical.observedUrl,
        },
        $addToSet: {
          discoverySources: 'tracking',
          observedUrlVariants: canonical.observedUrl,
        },
      },
      { upsert: true, runValidators: true },
    );
  }
}

export async function recordTrackedPageView(
  website: Pick<Website, 'url' | 'domain'> & { _id: Types.ObjectId },
  input: TrackEventInput,
  timestamp: Date,
  receivedAt: Date,
): Promise<void> {
  const observedUrl = input.pageUrl || input.pagePath;
  if (!observedUrl) return;

  const canonical = canonicalizeWebsitePageUrl(website, observedUrl);
  if (!canonical) return;

  const updateResult = await WebsitePageModel.updateOne(
    { websiteId: website._id, canonicalPageKey: canonical.canonicalPageKey },
    {
      $setOnInsert: {
        websiteId: website._id,
        canonicalPageKey: canonical.canonicalPageKey,
        canonicalUrl: canonical.canonicalUrl,
        canonicalPath: canonical.canonicalPath,
        firstDiscoveredAt: receivedAt,
      },
      $set: {
        lastObservedUrl: canonical.observedUrl,
        status: 'active',
      },
      $max: {
        lastDiscoveredAt: receivedAt,
        lastTrackedAt: timestamp,
        lastVerifiedAt: receivedAt,
      },
      $addToSet: {
        discoverySources: 'tracking',
        observedUrlVariants: canonical.observedUrl,
      },
    },
    { upsert: true, runValidators: true },
  );
  if (updateResult.upsertedCount > 0 && updateResult.upsertedId) {
    void queueDiscoveredPageScreenshot(
      website._id,
      updateResult.upsertedId,
      canonical.canonicalPageKey,
    ).catch(() => {
      logger.error({ websiteId: website._id.toString() }, 'Could not queue a tracked page screenshot');
    });
  }
}

export async function listWebsitePages(
  ownerId: string,
  websiteId: string,
  range: { start: Date; end: Date },
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
): Promise<WebsitePageInventory> {
  let canManageDiscovery = false;
  try {
    await assertWebsiteAccess(ownerId, websiteId, ['OWNER', 'ADMIN']);
    canManageDiscovery = true;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
  }
  if (canManageDiscovery) {
    await ensureInitialWebsitePageDiscovery(ownerId, websiteId);
  }
  const ownedWebsiteId = await assertWebsiteAccess(ownerId, websiteId);
  const website = await WebsiteModel.findById(ownedWebsiteId)
    .select([
      'url',
      'domain',
      'pageInventoryDiscoveryStatus',
      'pageInventoryDiscoveryStartedAt',
      'pageInventoryDiscoveryCompletedAt',
      'pageInventoryDiscoveryMessage',
      'pageInventoryDiscoveryWarnings',
      'pageInventoryDiscoveryPageCount',
      'pageInventorySitemapPageCount',
      'pageInventoryCrawlerPageCount',
    ].join(' '))
    .lean();
  if (!website) throw new AppError(404, 'WEBSITE_NOT_FOUND', 'Website not found');

  const safePage = Number.isInteger(page) && page > 0 ? page : 1;
  const safePageSize = Number.isInteger(pageSize) && pageSize > 0
    ? Math.min(pageSize, MAX_PAGE_SIZE)
    : DEFAULT_PAGE_SIZE;
  const [documents, total, pageViewRows] = await Promise.all([
    WebsitePageModel.find({ websiteId: ownedWebsiteId })
      .sort({ canonicalPath: 1, _id: 1 })
      .skip((safePage - 1) * safePageSize)
      .limit(safePageSize)
      .lean(),
    WebsitePageModel.countDocuments({ websiteId: ownedWebsiteId }),
    EventModel.aggregate([
      {
        $match: {
          websiteId: ownedWebsiteId,
          eventName: 'page_view',
          timestamp: { $gte: range.start, $lt: range.end },
        },
      },
      {
        $group: {
          _id: {
            $cond: [
              { $ne: [{ $ifNull: ['$pageUrl', ''] }, ''] },
              '$pageUrl',
              '$pagePath',
            ],
          },
          pageViews: { $sum: 1 },
        },
      },
    ]),
  ]);

  const pageViewsByKey = new Map<string, number>();
  for (const row of pageViewRows as Array<{ _id?: string; pageViews: number }>) {
    if (typeof row._id !== 'string') continue;
    const canonical = canonicalizeWebsitePageUrl(website, row._id);
    if (!canonical) continue;
    pageViewsByKey.set(
      canonical.canonicalPageKey,
      (pageViewsByKey.get(canonical.canonicalPageKey) ?? 0) + row.pageViews,
    );
  }

  const discovery = toDiscoveryInfo(website);
  discovery.pageCount = total;
  return {
    pages: documents.map((document) => toListItem(document, pageViewsByKey.get(document.canonicalPageKey) ?? 0)),
    pagination: { page: safePage, pageSize: safePageSize, total },
    period: { startDate: range.start.toISOString(), endDate: range.end.toISOString() },
    discovery,
  };
}

export async function getWebsitePage(ownerId: string, websiteId: string, pageId: string) {
  const ownedWebsiteId = await assertWebsiteAccess(ownerId, websiteId);
  if (!Types.ObjectId.isValid(pageId)) {
    throw new AppError(404, 'WEBSITE_PAGE_NOT_FOUND', 'Website page not found');
  }
  const page = await WebsitePageModel.findOne({ _id: pageId, websiteId: ownedWebsiteId }).lean();
  if (!page) throw new AppError(404, 'WEBSITE_PAGE_NOT_FOUND', 'Website page not found');

  return {
    ...toPageMetadata(page),
    canonicalUrl: page.canonicalUrl,
    redirectDestination: page.redirectDestination,
  };
}

export async function refreshWebsitePageInventory(ownerId: string, websiteId: string) {
  const website = await getOwnedWebsite(ownerId, websiteId, ['OWNER', 'ADMIN']);
  if (website.status !== 'ACTIVE') {
    throw new AppError(409, 'WEBSITE_NOT_ACTIVE', 'Only active websites can refresh page inventory');
  }

  if (website.pageInventoryDiscoveryStatus === 'running') {
    return toDiscoveryInfo(website);
  }

  const queued = await WebsiteModel.findOneAndUpdate(
    { _id: website._id, ownerId: website.ownerId, pageInventoryDiscoveryStatus: { $ne: 'running' } },
    {
      $set: {
        pageInventoryDiscoveryStatus: 'pending',
        pageInventoryDiscoveryMessage: 'Page discovery is queued.',
        pageInventoryDiscoveryWarnings: [],
        pageInventorySitemapPageCount: 0,
        pageInventoryCrawlerPageCount: 0,
      },
      $unset: { pageInventoryDiscoveryCompletedAt: '' },
    },
    { new: true },
  );
  if (!queued) {
    const current = await getOwnedWebsite(ownerId, websiteId);
    return toDiscoveryInfo(current);
  }

  void processPendingWebsitePageDiscoveries();
  return toDiscoveryInfo(queued);
}

export async function ensureInitialWebsitePageDiscovery(ownerId: string, websiteId: string): Promise<void> {
  const website = await getOwnedWebsite(ownerId, websiteId);
  if (website.status !== 'ACTIVE') return;
  if (
    website.pageInventoryDiscoveryStatus !== 'not_started' &&
    website.pageInventoryDiscoveryStatus !== undefined
  ) return;

  await WebsiteModel.updateOne(
    {
      _id: website._id,
      ownerId: website.ownerId,
      $or: [
        { pageInventoryDiscoveryStatus: 'not_started' },
        { pageInventoryDiscoveryStatus: { $exists: false } },
      ],
    },
    {
      $set: {
        pageInventoryDiscoveryStatus: 'pending',
        pageInventoryDiscoveryMessage: 'Initial page discovery is queued.',
      },
    },
  );
  void processPendingWebsitePageDiscoveries();
}

let discoveryProcessorRunning = false;

export async function processPendingWebsitePageDiscoveries(): Promise<void> {
  if (discoveryProcessorRunning) return;
  discoveryProcessorRunning = true;
  try {
    const now = new Date();
    const runId = randomUUID();
    const website = await WebsiteModel.findOneAndUpdate(
      {
        status: 'ACTIVE',
        $or: [
          { pageInventoryDiscoveryStatus: 'pending' },
          {
            pageInventoryDiscoveryStatus: 'running',
            pageInventoryDiscoveryStartedAt: { $lt: new Date(now.getTime() - DISCOVERY_STALE_AFTER_MS) },
          },
        ],
      },
      {
        $set: {
          pageInventoryDiscoveryStatus: 'running',
          pageInventoryDiscoveryStartedAt: now,
          pageInventoryDiscoveryRunId: runId,
          pageInventoryDiscoveryMessage: 'Sitemap and public-page discovery are running.',
          pageInventoryDiscoveryWarnings: [],
        },
        $unset: { pageInventoryDiscoveryCompletedAt: '' },
      },
      { new: true, sort: { createdAt: 1 } },
    );
    if (!website) return;

    try {
      const sitemap = await discoverWebsitePagesFromSitemap(website);
      const warnings = [...sitemap.warnings];
      let crawler = { discoveredUrls: 0, verifiedPages: 0, warnings: [] as string[], completed: true };

      if (
        sitemap.discoveredUrls < MIN_SITEMAP_PAGES_BEFORE_CRAWLER ||
        sitemap.warnings.length > 0 ||
        !sitemap.includesHomepage
      ) {
        crawler = await crawlWebsitePageInventory(
          website,
          Date.now() + CRAWLER_REFRESH_TIMEOUT_MS,
        );
        warnings.push(...crawler.warnings);
      }

      const pageCount = await WebsitePageModel.countDocuments({ websiteId: website._id });
      const boundedWarnings = warnings.slice(0, MAX_WARNINGS);
      const runDiscoveredPages = sitemap.discoveredUrls + crawler.discoveredUrls;
      const status: WebsitePageDiscoveryStatus = boundedWarnings.length === 0
        ? 'completed'
        : runDiscoveredPages > 0
          ? 'partially_completed'
          : 'failed';
      const message = status === 'completed'
        ? 'Page discovery completed.'
        : status === 'partially_completed'
          ? 'Page discovery completed with some limitations.'
          : 'Page discovery could not find pages.';

      await WebsiteModel.updateOne(
        { _id: website._id, pageInventoryDiscoveryRunId: runId },
        {
          $set: {
            pageInventoryDiscoveryStatus: status,
            pageInventoryDiscoveryCompletedAt: new Date(),
            pageInventoryDiscoveryMessage: message,
            pageInventoryDiscoveryWarnings: boundedWarnings,
            pageInventoryDiscoveryPageCount: pageCount,
            pageInventorySitemapPageCount: sitemap.discoveredUrls,
            pageInventoryCrawlerPageCount: crawler.discoveredUrls,
          },
          $unset: { pageInventoryDiscoveryRunId: '' },
        },
      );
    } catch (error) {
      logger.error({ err: error, websiteId: website._id.toString() }, 'Website page discovery failed');
      await WebsiteModel.updateOne(
        { _id: website._id, pageInventoryDiscoveryRunId: runId },
        {
          $set: {
            pageInventoryDiscoveryStatus: 'failed',
            pageInventoryDiscoveryCompletedAt: new Date(),
            pageInventoryDiscoveryMessage: 'Page discovery failed. You can try refreshing the inventory.',
            pageInventoryDiscoveryWarnings: ['An unexpected error interrupted page discovery.'],
          },
          $unset: { pageInventoryDiscoveryRunId: '' },
        },
      );
    } finally {
      void queueInitialPageScreenshots(website._id).catch(() => {
        logger.error({ websiteId: website._id.toString() }, 'Could not queue initial page screenshots');
      });
    }
  } catch (error) {
    logger.error({ err: error }, 'Could not start website page discovery');
  } finally {
    discoveryProcessorRunning = false;
  }
}

async function discoverWebsitePagesFromSitemap(website: Website & { _id: Types.ObjectId }) {
  const configuredUrl = new URL(website.url);
  configuredUrl.username = '';
  configuredUrl.password = '';
  const configuredPort = configuredUrl.port;
  const rootSitemap = new URL('/sitemap.xml', configuredUrl);
  const queue: Array<{ url: string; depth: number }> = [{ url: rootSitemap.toString(), depth: 0 }];
  const visited = new Set<string>();
  const discovered = new Map<string, {
    canonical: NonNullable<ReturnType<typeof canonicalizeWebsitePageUrl>>;
    lastModified?: Date;
  }>();
  const warnings: string[] = [];
  let processedSitemapCount = 0;
  const refreshDeadline = Date.now() + SITEMAP_REFRESH_TIMEOUT_MS;

  while (
    queue.length &&
    processedSitemapCount < MAX_SITEMAP_FILES &&
    Date.now() < refreshDeadline
  ) {
    const sitemap = queue.shift();
    if (!sitemap || visited.has(sitemap.url)) continue;
    visited.add(sitemap.url);
    processedSitemapCount += 1;

    let xml: string;
    try {
      const target = validateSitemapUrl(sitemap.url, website.domain, configuredPort);
      const response = await fetchSitemapDocument(
        target.toString(),
        website.domain,
        configuredPort,
        Math.max(1, refreshDeadline - Date.now()),
      );
      xml = response.body;
    } catch {
      addWarning(warnings, `Could not retrieve sitemap ${safeSitemapLabel(sitemap.url)}.`);
      continue;
    }

    let parsed: ParsedSitemap;
    try {
      parsed = parseSitemapXml(xml);
    } catch {
      addWarning(warnings, `Sitemap ${safeSitemapLabel(sitemap.url)} was invalid or malformed.`);
      continue;
    }

    if (parsed.kind === 'index') {
      if (sitemap.depth >= MAX_SITEMAP_DEPTH) {
        addWarning(warnings, 'Sitemap index nesting exceeded the supported depth.');
        continue;
      }
      for (const entry of parsed.entries) {
        if (queue.length + visited.size >= MAX_SITEMAP_FILES) {
          addWarning(warnings, 'The sitemap file limit was reached.');
          break;
        }
        try {
          const target = validateSitemapUrl(entry.location, website.domain, configuredPort);
          if (!visited.has(target.toString())) queue.push({ url: target.toString(), depth: sitemap.depth + 1 });
        } catch {
          addWarning(warnings, 'A referenced sitemap URL was outside the configured website domain.');
        }
      }
      continue;
    }

    for (const entry of parsed.entries) {
      const canonical = canonicalizeWebsitePageUrl(website, entry.location);
      if (!canonical) {
        addWarning(warnings, 'A sitemap page URL was invalid or outside the configured website domain.');
        continue;
      }
      if (!discovered.has(canonical.canonicalPageKey) && discovered.size >= MAX_SITEMAP_URLS) {
        addWarning(warnings, 'The sitemap page URL limit was reached.');
        break;
      }
      const lastModified = parseLastModified(entry.lastModified);
      const existing = discovered.get(canonical.canonicalPageKey);
      if (!existing) discovered.set(canonical.canonicalPageKey, { canonical, lastModified });
      else if (lastModified && (!existing.lastModified || lastModified > existing.lastModified)) {
        existing.lastModified = lastModified;
      }
    }
  }

  if (queue.length > 0) {
    addWarning(warnings, Date.now() >= refreshDeadline
      ? 'The sitemap refresh time limit was reached.'
      : 'The sitemap file limit was reached.');
  }

  const discoveredAt = new Date();
  if (discovered.size > 0) {
    const operations = [...discovered.values()].map(({ canonical, lastModified }) => ({
      updateOne: {
        filter: { websiteId: website._id, canonicalPageKey: canonical.canonicalPageKey },
        update: {
          $setOnInsert: {
            websiteId: website._id,
            canonicalPageKey: canonical.canonicalPageKey,
            canonicalUrl: canonical.canonicalUrl,
            canonicalPath: canonical.canonicalPath,
            firstDiscoveredAt: discoveredAt,
            status: 'unverified' as const,
          },
          $set: { lastObservedUrl: canonical.observedUrl },
          $max: {
            lastDiscoveredAt: discoveredAt,
            ...(lastModified ? { lastSitemapLastModAt: lastModified } : {}),
          },
          $addToSet: {
            discoverySources: 'sitemap' as const,
            observedUrlVariants: canonical.observedUrl,
          },
        },
        upsert: true,
      },
    }));
    await WebsitePageModel.bulkWrite(operations, { ordered: false });
  }

  const homepage = canonicalizeWebsitePageUrl(website, website.url);
  return {
    discoveredUrls: discovered.size,
    includesHomepage: homepage ? discovered.has(homepage.canonicalPageKey) : false,
    warnings,
  };
}

async function getOwnedWebsite(
  ownerId: string,
  websiteId: string,
  permittedRoles: Array<'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER'> = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'],
) {
  const ownedWebsiteId = await assertWebsiteAccess(ownerId, websiteId, permittedRoles);
  const website = await WebsiteModel.findById(ownedWebsiteId);
  if (!website) throw new AppError(404, 'WEBSITE_NOT_FOUND', 'Website not found');
  return website;
}

function toDiscoveryInfo(
  website: Partial<Pick<
    Website,
    | 'pageInventoryDiscoveryStatus'
    | 'pageInventoryDiscoveryStartedAt'
    | 'pageInventoryDiscoveryCompletedAt'
    | 'pageInventoryDiscoveryMessage'
    | 'pageInventoryDiscoveryWarnings'
    | 'pageInventoryDiscoveryPageCount'
    | 'pageInventorySitemapPageCount'
    | 'pageInventoryCrawlerPageCount'
  >>,
): WebsitePageDiscoveryInfo {
  return {
    status: website.pageInventoryDiscoveryStatus ?? 'not_started',
    pageCount: website.pageInventoryDiscoveryPageCount ?? 0,
    sitemapPagesFound: website.pageInventorySitemapPageCount ?? 0,
    crawlerPagesFound: website.pageInventoryCrawlerPageCount ?? 0,
    ...(website.pageInventoryDiscoveryStartedAt
      ? { startedAt: website.pageInventoryDiscoveryStartedAt.toISOString() }
      : {}),
    ...(website.pageInventoryDiscoveryCompletedAt
      ? { completedAt: website.pageInventoryDiscoveryCompletedAt.toISOString() }
      : {}),
    ...(website.pageInventoryDiscoveryMessage
      ? { message: website.pageInventoryDiscoveryMessage }
      : {}),
    warnings: Array.isArray(website.pageInventoryDiscoveryWarnings)
      ? website.pageInventoryDiscoveryWarnings
      : [],
  };
}

function toListItem(page: WebsitePage & { _id: Types.ObjectId }, pageViews: number): WebsitePageListItem {
  return { ...toPageMetadata(page), pageViews };
}

function toPageMetadata(
  page: WebsitePage & { _id: Types.ObjectId },
): Omit<WebsitePageListItem, 'pageViews'> {
  const canonicalUrl = new URL(page.canonicalUrl);
  const hasQueryParameters = Boolean(canonicalUrl.search);
  const queryVariant = hasQueryParameters ? `?… · ${page.canonicalPageKey.slice(0, 10)}` : '';
  return {
    id: page._id.toString(),
    canonicalPageKey: page.canonicalPageKey,
    canonicalPath: page.canonicalPath,
    displayPath: `${page.canonicalPath}${queryVariant}`,
    displayUrl: `${canonicalUrl.origin}${page.canonicalPath}${queryVariant}`,
    hasQueryParameters,
    ...(page.title ? { title: page.title } : {}),
    firstDiscoveredAt: page.firstDiscoveredAt.toISOString(),
    lastDiscoveredAt: page.lastDiscoveredAt.toISOString(),
    ...(page.lastTrackedAt ? { lastTrackedAt: page.lastTrackedAt.toISOString() } : {}),
    ...(page.lastSitemapLastModAt ? { lastSitemapLastModAt: page.lastSitemapLastModAt.toISOString() } : {}),
    ...(page.lastCheckedAt ? { lastCheckedAt: page.lastCheckedAt.toISOString() } : {}),
    discoverySources: page.discoverySources,
    status: page.status,
    ...(page.lastVerifiedAt ? { lastVerifiedAt: page.lastVerifiedAt.toISOString() } : {}),
    ...(page.lastHttpStatus ? { lastHttpStatus: page.lastHttpStatus } : {}),
  };
}

interface SitemapEntry {
  location: string;
  lastModified?: string;
}

type ParsedSitemap =
  | { kind: 'index'; entries: SitemapEntry[] }
  | { kind: 'urlset'; entries: SitemapEntry[] };

function parseSitemapXml(value: string): ParsedSitemap {
  const xml = value.replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->/g, '');
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('XML declarations with entities are not supported');

  const root = xml.match(/<\s*(?:[\w.-]+:)?(urlset|sitemapindex)\b[^>]*>/i)?.[1]?.toLowerCase();
  if (!root || !new RegExp(`<\\/\\s*(?:[\\w.-]+:)?${root}\\s*>`, 'i').test(xml)) {
    throw new Error('Expected a complete sitemap root element');
  }

  const kind = root === 'sitemapindex' ? 'index' : 'urlset';
  const entryName = kind === 'index' ? 'sitemap' : 'url';
  const blockPattern = new RegExp(
    `<\\s*(?:[\\w.-]+:)?${entryName}\\b[^>]*>([\\s\\S]*?)<\\/\\s*(?:[\\w.-]+:)?${entryName}\\s*>`,
    'gi',
  );
  const blocks = [...xml.matchAll(blockPattern)];
  const openingCount = (xml.match(new RegExp(`<\\s*(?:[\\w.-]+:)?${entryName}\\b`, 'gi')) ?? []).length;
  if (openingCount !== blocks.length) throw new Error('Sitemap contains incomplete entries');

  const entries: SitemapEntry[] = [];
  for (const block of blocks) {
    const location = block[1].match(/<\s*(?:[\w.-]+:)?loc\b[^>]*>([\s\S]*?)<\s*\/\s*(?:[\w.-]+:)?loc\s*>/i)?.[1];
    if (!location) throw new Error('Sitemap entry has no location');
    const decodedLocation = decodeXmlText(location).trim();
    if (!decodedLocation || decodedLocation.length > 2048) {
      throw new Error('Sitemap entry has an invalid location');
    }
    const lastModified = block[1].match(/<\s*(?:[\w.-]+:)?lastmod\b[^>]*>([\s\S]*?)<\s*\/\s*(?:[\w.-]+:)?lastmod\s*>/i)?.[1];
    entries.push({
      location: decodedLocation,
      ...(lastModified ? { lastModified: decodeXmlText(lastModified).trim() } : {}),
    });
  }

  return { kind, entries };
}

function decodeXmlText(value: string): string {
  const cdata: string[] = [];
  const protectedValue = value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_match, content: string) => {
    const placeholder = `\u0000${cdata.length}\u0000`;
    cdata.push(content);
    return placeholder;
  });
  if (/&(?!amp;|lt;|gt;|quot;|apos;|#(?:\d+|x[0-9a-fA-F]+);)/.test(protectedValue)) {
    throw new Error('Sitemap entry contains an invalid XML entity');
  }

  const decoded = protectedValue
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number.parseInt(code, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
  return decoded.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => cdata[Number(index)] ?? '');
}

function parseLastModified(value?: string): Date | undefined {
  if (!value) return undefined;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  const date = new Date(timestamp);
  if (date.getTime() > Date.now() + 24 * 60 * 60 * 1000) return undefined;
  return date;
}

function addWarning(warnings: string[], message: string): void {
  if (warnings.length < MAX_WARNINGS - 1) {
    warnings.push(message);
  } else if (warnings.length === MAX_WARNINGS - 1) {
    warnings.push('Additional sitemap warnings were omitted.');
  }
}

function safeSitemapLabel(value: string): string {
  try {
    const url = new URL(value);
    return `${url.hostname}${url.pathname}`.slice(0, 200);
  } catch {
    return 'the requested location';
  }
}
