import { Types } from 'mongoose';
import { WebsitePageModel } from '../models/website-page.model.js';
import type { Website } from '../models/website.model.js';
import { canonicalizeWebsitePageUrl } from '../utils/website-page-url.js';
import { fetchSafeWebsiteResource, type SafeWebsiteResponse } from '../utils/safe-sitemap-fetch.js';

const MAX_CRAWL_PAGES = 20;
const MAX_CRAWL_DEPTH = 3;
const MAX_DISCOVERED_URLS = 250;
const MAX_LINKS_PER_PAGE = 100;
const MAX_CRAWL_DURATION_MS = 20_000;
const DEFAULT_CRAWL_DELAY_MS = 250;
const MAX_CRAWL_DELAY_MS = MAX_CRAWL_DURATION_MS;
const MAX_WARNINGS = 20;

type CrawlWebsite = Pick<Website, 'url' | 'domain'> & { _id: Types.ObjectId };

interface CrawlCandidate {
  canonical: NonNullable<ReturnType<typeof canonicalizeWebsitePageUrl>>;
  depth: number;
}

interface RobotsRule {
  allow: boolean;
  path: string;
}

interface RobotsPolicy {
  canCrawl: boolean;
  rules: RobotsRule[];
  delayMs: number;
}

export interface WebsitePageCrawlResult {
  discoveredUrls: number;
  verifiedPages: number;
  warnings: string[];
  completed: boolean;
}

export async function crawlWebsitePageInventory(
  website: CrawlWebsite,
  overallDeadline: number,
): Promise<WebsitePageCrawlResult> {
  const deadline = Math.min(overallDeadline, Date.now() + MAX_CRAWL_DURATION_MS);
  const warnings: string[] = [];
  const siteUrl = new URL(website.url);
  const configuredPort = siteUrl.port;
  const homepage = canonicalizeWebsitePageUrl(website, website.url);
  if (!homepage) {
    return { discoveredUrls: 0, verifiedPages: 0, warnings: ['The configured homepage URL is invalid.'], completed: false };
  }

  const robotsResult = await readRobotsPolicy(website, configuredPort, deadline);
  if (!robotsResult.policy.canCrawl) {
    return {
      discoveredUrls: 0,
      verifiedPages: 0,
      warnings: robotsResult.warning ? [robotsResult.warning] : [],
      completed: false,
    };
  }
  const policy = robotsResult.policy;
  if (!isAllowedByRobots(new URL(homepage.canonicalUrl), policy.rules)) {
    return {
      discoveredUrls: 0,
      verifiedPages: 0,
      warnings: ['Crawler discovery was restricted by robots.txt.'],
      completed: false,
    };
  }
  const homepageCandidate = { canonical: homepage, depth: 0 };
  const queue: CrawlCandidate[] = [homepageCandidate];
  const discovered = new Map<string, CrawlCandidate>([[homepage.canonicalPageKey, homepageCandidate]]);
  const visited = new Set<string>();
  let verifiedPages = 0;
  let lastRequestAt = Date.now();

  while (queue.length && visited.size < MAX_CRAWL_PAGES && Date.now() < deadline) {
    const candidate = queue.shift();
    if (!candidate || visited.has(candidate.canonical.canonicalPageKey)) continue;
    visited.add(candidate.canonical.canonicalPageKey);

    if (!isAllowedByRobots(new URL(candidate.canonical.canonicalUrl), policy.rules)) continue;
    const delaySatisfied = await waitForCrawlDelay(lastRequestAt, policy.delayMs, deadline);
    if (!delaySatisfied) {
      addWarning(warnings, 'Crawler stopped before the robots.txt crawl delay could elapse.');
      break;
    }
    if (Date.now() >= deadline) break;

    await upsertCrawlerCandidates(website, [candidate.canonical]);
    let response: SafeWebsiteResponse;
    try {
      response = await fetchSafeWebsiteResource(
        candidate.canonical.canonicalUrl,
        website.domain,
        configuredPort,
        Math.max(1, deadline - Date.now()),
        (redirectUrl) => isAllowedByRobots(redirectUrl, policy.rules),
      );
      lastRequestAt = Date.now();
    } catch {
      await markPageUnavailable(website._id, candidate.canonical.canonicalPageKey);
      addWarning(warnings, 'One or more public pages could not be verified.');
      continue;
    }

    const checkedAt = new Date();
    const finalCanonical = canonicalizeWebsitePageUrl(website, response.finalUrl);
    if (response.redirected && response.redirectDestination) {
      const destination = canonicalizeWebsitePageUrl(website, response.redirectDestination);
      if (destination) await upsertCrawlerCandidates(website, [destination]);
      await WebsitePageModel.updateOne(
        { websiteId: website._id, canonicalPageKey: candidate.canonical.canonicalPageKey },
        {
          $set: {
            status: 'redirected',
            lastCheckedAt: checkedAt,
            lastVerifiedAt: checkedAt,
            lastHttpStatus: response.redirectStatus ?? response.status,
            ...(destination ? { redirectDestination: destination.canonicalUrl } : {}),
          },
        },
      );
    }

    if (response.status < 200 || response.status >= 300) {
      let unavailablePageKey: string | undefined = candidate.canonical.canonicalPageKey;
      if (
        response.redirected &&
        finalCanonical?.canonicalPageKey === candidate.canonical.canonicalPageKey
      ) {
        unavailablePageKey = undefined;
      } else if (response.redirected) {
        unavailablePageKey = finalCanonical?.canonicalPageKey;
      }
      if (unavailablePageKey) {
        await markPageUnavailable(website._id, unavailablePageKey, checkedAt, response.status);
      }
      addWarning(warnings, 'One or more public pages could not be verified.');
      continue;
    }

    if (!finalCanonical) {
      addWarning(warnings, 'A page redirected outside the configured website and was not followed.');
      continue;
    }

    const isHtml = isHtmlContentType(response.contentType);
    const title = isHtml ? extractPageTitle(response.body) : undefined;
    await upsertCrawlerCandidates(website, [finalCanonical]);
    await WebsitePageModel.updateOne(
      { websiteId: website._id, canonicalPageKey: finalCanonical.canonicalPageKey },
      {
        $set: {
          status: 'active',
          lastCheckedAt: checkedAt,
          lastVerifiedAt: checkedAt,
          lastHttpStatus: response.status,
          ...(title ? { title } : {}),
        },
        $unset: { redirectDestination: '' },
      },
    );
    verifiedPages += 1;

    if (!isHtml || candidate.depth >= MAX_CRAWL_DEPTH) continue;
    const links = extractPageLinks(response.body, response.finalUrl);
    const additions: CrawlCandidate[] = [];
    for (const link of links) {
      const canonical = canonicalizeWebsitePageUrl(website, link);
      if (!canonical || discovered.has(canonical.canonicalPageKey)) continue;
      if (discovered.size >= MAX_DISCOVERED_URLS) {
        addWarning(warnings, 'The crawler URL limit was reached.');
        break;
      }
      const next = { canonical, depth: candidate.depth + 1 };
      discovered.set(canonical.canonicalPageKey, next);
      queue.push(next);
      additions.push(next);
    }
    if (additions.length) {
      await upsertCrawlerCandidates(website, additions.map(({ canonical }) => canonical));
    }
  }

  const limited = queue.length > 0 && (
    visited.size >= MAX_CRAWL_PAGES ||
    discovered.size >= MAX_DISCOVERED_URLS ||
    Date.now() >= deadline
  );
  if (limited) addWarning(warnings, 'The crawler page or time limit was reached.');

  return {
    discoveredUrls: discovered.size,
    verifiedPages,
    warnings,
    completed: !limited && warnings.length === 0,
  };
}

async function readRobotsPolicy(
  website: CrawlWebsite,
  configuredPort: string,
  deadline: number,
): Promise<{ policy: RobotsPolicy; warning?: string }> {
  const robotsUrl = new URL('/robots.txt', website.url).toString();
  try {
    const response = await fetchSafeWebsiteResource(
      robotsUrl,
      website.domain,
      configuredPort,
      Math.max(1, deadline - Date.now()),
    );
    if (response.status === 404 || response.status === 410) {
      return { policy: { canCrawl: true, rules: [], delayMs: DEFAULT_CRAWL_DELAY_MS } };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        policy: { canCrawl: false, rules: [], delayMs: DEFAULT_CRAWL_DELAY_MS },
        warning: 'Crawler discovery was denied by robots.txt.',
      };
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        policy: { canCrawl: false, rules: [], delayMs: DEFAULT_CRAWL_DELAY_MS },
        warning: 'Crawler discovery was skipped because robots.txt could not be checked.',
      };
    }
    return { policy: parseRobotsPolicy(response.body) };
  } catch {
    return {
      policy: { canCrawl: false, rules: [], delayMs: DEFAULT_CRAWL_DELAY_MS },
      warning: 'Crawler discovery was skipped because robots.txt could not be checked.',
    };
  }
}

function parseRobotsPolicy(value: string): RobotsPolicy {
  const groups: Array<{ agents: string[]; rules: RobotsRule[]; delay?: number }> = [];
  let current: { agents: string[]; rules: RobotsRule[]; delay?: number } | undefined;

  for (const rawLine of value.split(/\r?\n/)) {
    const line = rawLine.split('#', 1)[0]?.trim() ?? '';
    if (!line) continue;
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const directive = line.slice(0, separator).trim().toLowerCase();
    const content = line.slice(separator + 1).trim();
    if (directive === 'user-agent') {
      if (!current || current.rules.length > 0 || current.delay !== undefined) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(content.toLowerCase());
    } else if (current && (directive === 'allow' || directive === 'disallow') && content) {
      current.rules.push({ allow: directive === 'allow', path: content });
    } else if (current && directive === 'crawl-delay') {
      const seconds = Number(content);
      if (Number.isFinite(seconds) && seconds >= 0) current.delay = seconds * 1000;
    }
  }

  const specific = groups.filter((group) =>
    group.agents.some((agent) => agent && agent !== '*' && 'tmtr20-website-inventory'.includes(agent)),
  );
  const selected = specific.length
    ? specific
    : groups.filter((group) => group.agents.includes('*'));
  const rules = selected.flatMap((group) => group.rules);
  const delays = selected.flatMap((group) => group.delay === undefined ? [] : [group.delay]);
  const requestedDelay = delays.length ? Math.max(...delays) : DEFAULT_CRAWL_DELAY_MS;

  return {
    canCrawl: true,
    rules,
    delayMs: Math.min(MAX_CRAWL_DELAY_MS, Math.max(DEFAULT_CRAWL_DELAY_MS, requestedDelay)),
  };
}

function isAllowedByRobots(url: URL, rules: RobotsRule[]): boolean {
  const path = `${url.pathname}${url.search}`;
  const matching = rules
    .filter((rule) => robotsRuleMatches(rule.path, path))
    .sort((left, right) => right.path.replace(/\*|\$$/g, '').length - left.path.replace(/\*|\$$/g, '').length);
  const bestMatch = matching[0];
  if (!bestMatch) return true;
  const bestLength = bestMatch.path.replace(/\*|\$$/g, '').length;
  const bestRules = matching.filter((rule) => rule.path.replace(/\*|\$$/g, '').length === bestLength);
  return bestRules.some((rule) => rule.allow);
}

function robotsRuleMatches(rule: string, path: string): boolean {
  const endAnchored = rule.endsWith('$');
  const escaped = rule.slice(0, endAnchored ? -1 : undefined)
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}${endAnchored ? '$' : ''}`).test(path);
}

function extractPageLinks(html: string, baseUrl: string): string[] {
  const links: string[] = [];
  const anchors = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  for (const match of html.matchAll(anchors)) {
    const href = decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!href || href.length > 2048) continue;
    try {
      links.push(new URL(href, baseUrl).toString());
    } catch {
      continue;
    }
    if (links.length >= MAX_LINKS_PER_PAGE) break;
  }
  return links;
}

function extractPageTitle(html: string): string | undefined {
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1];
  if (!title) return undefined;
  const normalized = decodeHtmlEntities(title.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
  return normalized || undefined;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_match, code: string) => {
      const numeric = code[0].toLowerCase() === 'x'
        ? Number.parseInt(code.slice(1), 16)
        : Number.parseInt(code, 10);
      try {
        return String.fromCodePoint(numeric);
      } catch {
        return '';
      }
    });
}

function isHtmlContentType(contentType: string | null): boolean {
  return Boolean(contentType && /^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType));
}

async function upsertCrawlerCandidates(
  website: CrawlWebsite,
  canonicals: Array<NonNullable<ReturnType<typeof canonicalizeWebsitePageUrl>>>,
): Promise<void> {
  const unique = new Map<string, NonNullable<ReturnType<typeof canonicalizeWebsitePageUrl>>>();
  for (const canonical of canonicals) unique.set(canonical.canonicalPageKey, canonical);
  const discoveredAt = new Date();
  const operations = [...unique.values()].map((canonical) => ({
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
        $max: { lastDiscoveredAt: discoveredAt },
        $addToSet: {
          discoverySources: 'crawler' as const,
          observedUrlVariants: canonical.observedUrl,
        },
      },
      upsert: true,
    },
  }));
  if (operations.length) await WebsitePageModel.bulkWrite(operations, { ordered: false });
}

async function markPageUnavailable(
  websiteId: Types.ObjectId,
  canonicalPageKey: string,
  checkedAt = new Date(),
  httpStatus?: number,
): Promise<void> {
  await WebsitePageModel.updateOne(
    { websiteId, canonicalPageKey },
    {
      $set: {
        status: 'temporarily_unavailable',
        lastCheckedAt: checkedAt,
        ...(httpStatus ? { lastHttpStatus: httpStatus } : {}),
      },
    },
  );
}

async function waitForCrawlDelay(lastRequestAt: number, delayMs: number, deadline: number): Promise<boolean> {
  const waitMs = Math.max(0, delayMs - (Date.now() - lastRequestAt));
  if (waitMs === 0) return true;
  if (Date.now() + waitMs >= deadline) return false;
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return true;
}

function addWarning(warnings: string[], message: string): void {
  if (warnings.includes(message)) return;
  if (warnings.length < MAX_WARNINGS - 1) warnings.push(message);
  else if (warnings.length === MAX_WARNINGS - 1) warnings.push('Additional crawler warnings were omitted.');
}
