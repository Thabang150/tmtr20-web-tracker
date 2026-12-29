import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { isWebsiteHostname } from './website-page-url.js';

const REQUEST_TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 4;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface SafeWebsiteResponse {
  status: number;
  location: string | null;
  contentType: string | null;
  body: string;
  bodyBuffer: Buffer;
  finalUrl: string;
  redirected: boolean;
  redirectStatus?: number;
  redirectDestination?: string;
}

export async function fetchSitemapDocument(
  value: string,
  configuredDomain: string,
  configuredPort: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Pick<SafeWebsiteResponse, 'status' | 'location' | 'body'>> {
  const response = await fetchSafeWebsiteResource(
    value,
    configuredDomain,
    configuredPort,
    timeoutMs,
  );
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Sitemap returned HTTP ${response.status}`);
  }
  return { status: response.status, location: response.location, body: response.body };
}

export async function fetchSafeWebsiteResource(
  value: string,
  configuredDomain: string,
  configuredPort: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
  shouldFollowRedirect?: (url: URL) => boolean,
): Promise<SafeWebsiteResponse> {
  let url = validateWebsiteUrl(value, configuredDomain, configuredPort);
  const visited = new Set<string>();
  const deadline = Date.now() + timeoutMs;
  let redirected = false;
  let redirectStatus: number | undefined;
  let redirectDestination: string | undefined;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    if (visited.has(url.toString())) throw new Error('Website redirect loop detected');
    const currentUrl = url.toString();
    visited.add(currentUrl);

    if (Date.now() >= deadline) throw new Error('Website request timed out');
    const response = await requestPinned(url, deadline);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.location || redirects === MAX_REDIRECTS) {
        throw new Error('Website redirect limit exceeded');
      }
      const nextUrl = new URL(response.location, url);
      if (url.protocol === 'https:' && nextUrl.protocol !== 'https:') {
        throw new Error('Website redirects cannot downgrade HTTPS');
      }
      url = validateWebsiteUrl(nextUrl.toString(), configuredDomain, configuredPort);
      redirected = true;
      redirectStatus ??= response.status;
      redirectDestination = url.toString();
      if (shouldFollowRedirect && !shouldFollowRedirect(url)) {
        return {
          ...response,
          finalUrl: currentUrl,
          redirected,
          redirectStatus,
          redirectDestination,
        };
      }
      continue;
    }

    return {
      ...response,
      finalUrl: url.toString(),
      redirected,
      ...(redirectStatus ? { redirectStatus } : {}),
      ...(redirectDestination ? { redirectDestination: url.toString() } : {}),
    };
  }

  throw new Error('Website redirect limit exceeded');
}

export function validateWebsiteUrl(value: string, configuredDomain: string, configuredPort: string): URL {
  const url = new URL(value);
  const targetPort = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    url.href.length > 2048 ||
    !isWebsiteHostname(url.hostname, configuredDomain) ||
    targetPort !== (configuredPort || (url.protocol === 'https:' ? '443' : '80'))
  ) {
    throw new Error('Website URL is not allowed');
  }
  return url;
}

export const validateSitemapUrl = validateWebsiteUrl;

export function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) {
    const [first, second, third] = address.split('.').map(Number);
    return first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && (second === 168 || (second === 0 && third === 0) || (second === 0 && third === 2) || (second === 88 && third === 99))) ||
      (first === 198 && (second === 18 || second === 19 || second === 51 && third === 100)) ||
      (first === 203 && second === 0 && third === 113) ||
      first >= 224;
  }

  if (family !== 6) return true;
  const normalized = address.toLowerCase();
  if (normalized.startsWith('::ffff:')) {
    const mappedAddress = normalized.slice('::ffff:'.length);
    if (net.isIPv4(mappedAddress)) return isPrivateAddress(mappedAddress);
    const mappedWords = mappedAddress.split(':');
    if (mappedWords.length === 2) {
      const high = Number.parseInt(mappedWords[0], 16);
      const low = Number.parseInt(mappedWords[1], 16);
      if (Number.isFinite(high) && Number.isFinite(low)) {
        return isPrivateAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
      }
    }
    return true;
  }

  const firstWord = Number.parseInt(normalized.split(':')[0] || '0', 16);
  return normalized === '::' ||
    normalized === '::1' ||
    (firstWord & 0xfe00) === 0xfc00 ||
    (firstWord & 0xffc0) === 0xfe80 ||
    (firstWord & 0xff00) === 0xff00 ||
    (firstWord & 0xe000) !== 0x2000 ||
    normalized.startsWith('2001:db8:') ||
    (firstWord === 0x2001 && Number.parseInt(normalized.split(':')[1] || '0', 16) < 0x0200) ||
    firstWord === 0x2002;
}

interface PinnedResponse {
  status: number;
  location: string | null;
  contentType: string | null;
  body: string;
  bodyBuffer: Buffer;
}

async function requestPinned(url: URL, deadline: number): Promise<PinnedResponse> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const family = net.isIP(hostname);
  const addresses = family
    ? [{ address: hostname, family }]
    : await lookupWithTimeout(hostname, Math.max(1, deadline - Date.now()));

  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error('Website host did not resolve exclusively to public addresses');
  }

  const address = addresses[0];
  return new Promise((resolve, reject) => {
    let settled = false;
    const handleResponse = (response: http.IncomingMessage) => {
      const status = response.statusCode ?? 0;
      const location = typeof response.headers.location === 'string' ? response.headers.location : null;
      const contentType = typeof response.headers['content-type'] === 'string'
        ? response.headers['content-type']
        : null;
      if ([301, 302, 303, 307, 308].includes(status)) {
        response.destroy();
        finish(null, { status, location, contentType, body: '', bodyBuffer: Buffer.alloc(0) });
        return;
      }

      const declaredLength = Number(response.headers['content-length'] ?? 0);
      if (declaredLength > MAX_RESPONSE_BYTES) {
        request.destroy(new Error('Website response exceeded the response-size limit'));
        return;
      }

      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on('data', (chunk: Buffer | string) => {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += data.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) {
          request.destroy(new Error('Website response exceeded the response-size limit'));
          return;
        }
        chunks.push(data);
      });
      response.on('end', () => {
        const bodyBuffer = Buffer.concat(chunks);
        finish(null, {
          status,
          location,
          contentType,
          body: bodyBuffer.toString('utf8'),
          bodyBuffer,
        });
      });
      response.on('error', (error) => finish(error));
    };
    const requestOptions: https.RequestOptions = {
      hostname: address.address,
      family: address.family,
      port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        host: url.host,
        accept: 'text/html,application/xhtml+xml,application/xml,text/xml;q=0.9,*/*;q=0.1',
        'accept-encoding': 'identity',
        'user-agent': 'TMTR20-Website-Inventory',
      },
      ...(url.protocol === 'https:'
        ? {
          servername: family ? undefined : hostname,
          checkServerIdentity: (_hostname: string, certificate: Parameters<typeof tls.checkServerIdentity>[1]) =>
            tls.checkServerIdentity(hostname, certificate),
        }
        : {}),
    };
    const request = url.protocol === 'https:'
      ? https.request(requestOptions, handleResponse)
      : http.request(requestOptions, handleResponse);

    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new Error('Website request timed out')));
    const deadlineTimer = setTimeout(
      () => request.destroy(new Error('Website request timed out')),
      Math.max(1, deadline - Date.now()),
    );
    request.on('close', () => clearTimeout(deadlineTimer));
    request.on('error', (error) => finish(error));
    request.end();

    function finish(error: Error | null, response?: PinnedResponse) {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else if (response) resolve(response);
      else reject(new Error('Website request returned no response'));
    }
  });
}

function lookupWithTimeout(
  hostname: string,
  timeoutMs: number,
): Promise<Array<{ address: string; family: number }>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Website DNS lookup timed out')), timeoutMs);
    dns.lookup(hostname, { all: true, verbatim: true }).then(
      (addresses) => {
        clearTimeout(timeout);
        resolve(addresses);
      },
      (error: Error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}
