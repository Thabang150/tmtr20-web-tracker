import { createHash } from 'node:crypto';
import type { Website } from '../models/website.model.js';

const TRACKING_PARAMETERS = new Set([
  'gclid',
  'dclid',
  'fbclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'ttclid',
  'yclid',
  '_ga',
  '_gl',
  'mc_cid',
  'mc_eid',
]);
const SENSITIVE_PARAMETER = /^(?:access[_-]?token|api[_-]?key|auth|authorization|client[_-]?secret|email(?:[_-]?address)?|id[_-]?token|jwt|nonce|password|passwd|phone(?:[_-]?number)?|refresh[_-]?token|secret|session(?:id|[_-]?id)?|sig(?:nature)?|token|verification[_-]?code|code_verifier)$/i;

export interface CanonicalWebsitePage {
  canonicalPageKey: string;
  canonicalUrl: string;
  canonicalPath: string;
  observedUrl: string;
}

export function canonicalizeWebsitePageUrl(
  website: Pick<Website, 'url' | 'domain'>,
  value: string,
): CanonicalWebsitePage | null {
  if (!value || value.length > 2048) return null;

  try {
    const siteUrl = new URL(website.url);
    siteUrl.username = '';
    siteUrl.password = '';
    const candidate = new URL(value, siteUrl);
    if (
      !['http:', 'https:'].includes(candidate.protocol) ||
      candidate.username ||
      candidate.password
    ) {
      return null;
    }

    const hostname = normalizeHostname(candidate.hostname);
    const configuredDomain = normalizeHostname(website.domain);
    if (!isWebsiteHostname(hostname, configuredDomain)) return null;
    const candidatePort = candidate.port || (candidate.protocol === 'https:' ? '443' : '80');
    if (siteUrl.port ? candidatePort !== siteUrl.port : Boolean(candidate.port)) return null;

    const observed = new URL(candidate.toString());
    if (!hostname.includes(':')) observed.hostname = hostname;
    observed.hash = '';
    removeUnneededParameters(observed);
    observed.searchParams.sort();

    const canonical = new URL(observed.toString());
    canonical.protocol = siteUrl.protocol;
    canonical.port = siteUrl.port;
    canonical.pathname = normalizePath(canonical.pathname);

    const canonicalPath = canonical.pathname;
    const canonicalUrl = canonical.toString();
    const observedUrl = observed.toString();
    if (canonicalUrl.length > 2048 || observedUrl.length > 2048) return null;

    return {
      canonicalPageKey: createHash('sha256').update(canonicalUrl).digest('hex'),
      canonicalUrl,
      canonicalPath,
      observedUrl,
    };
  } catch {
    return null;
  }
}

export function isWebsiteHostname(hostname: string, configuredDomain: string): boolean {
  const normalizedHost = normalizeHostname(hostname);
  const normalizedDomain = normalizeHostname(configuredDomain);
  return normalizedHost === normalizedDomain || normalizedHost.endsWith(`.${normalizedDomain}`);
}

function normalizeHostname(value: string): string {
  return value.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
}

function normalizePath(pathname: string): string {
  if (pathname === '/') return '/';
  return pathname.replace(/\/+$/, '') || '/';
}

function removeUnneededParameters(url: URL): void {
  for (const key of [...url.searchParams.keys()]) {
    const normalizedKey = key.toLowerCase();
    if (
      normalizedKey.startsWith('utm_') ||
      TRACKING_PARAMETERS.has(normalizedKey) ||
      SENSITIVE_PARAMETER.test(normalizedKey)
    ) {
      url.searchParams.delete(key);
    }
  }
}
