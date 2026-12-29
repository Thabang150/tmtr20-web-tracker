import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type PublicAddress = {
  address: string;
  family: 4 | 6;
};

export class DestinationError extends Error {
  constructor(readonly code: 'INVALID_URL' | 'UNSAFE_DESTINATION' | 'DNS_LOOKUP_FAILED') {
    super(code);
    this.name = 'DestinationError';
  }
}

export function parseHttpUrl(value: string): URL {
  if (value.length > 2048) throw new DestinationError('INVALID_URL');

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DestinationError('INVALID_URL');
  }

  const supportedProtocol = url.protocol === 'http:' || url.protocol === 'https:';
  const supportedPort =
    !url.port ||
    (url.protocol === 'http:' && url.port === '80') ||
    (url.protocol === 'https:' && url.port === '443');
  if (!supportedProtocol || !supportedPort || url.username || url.password) {
    throw new DestinationError('INVALID_URL');
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.home') ||
    hostname.endsWith('.lan')
  ) {
    throw new DestinationError('UNSAFE_DESTINATION');
  }

  return url;
}

export async function resolvePublicAddresses(hostname: string): Promise<PublicAddress[]> {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  const family = isIP(host);

  if (family === 4 || family === 6) {
    if (!isPublicIp(host, family)) throw new DestinationError('UNSAFE_DESTINATION');
    return [{ address: host, family }];
  }

  if (!host.includes('.') || host.includes('%')) {
    throw new DestinationError('UNSAFE_DESTINATION');
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    const results = await Promise.race([
      lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DestinationError('DNS_LOOKUP_FAILED')), 3000);
        timer.unref();
      }),
    ]);
    if (!results.length || results.some(({ address, family: resolvedFamily }) => !isPublicIp(address, resolvedFamily))) {
      throw new DestinationError('UNSAFE_DESTINATION');
    }
    return results.map(({ address, family: resolvedFamily }) => ({
      address,
      family: resolvedFamily as 4 | 6,
    }));
  } catch (error) {
    if (error instanceof DestinationError) throw error;
    throw new DestinationError('DNS_LOOKUP_FAILED');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isPublicIp(address: string, family: number): boolean {
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

function isPublicIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }

  const [a, b, c] = parts as [number, number, number, number];
  if (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  ) {
    return false;
  }
  return true;
}

function isPublicIpv6(address: string): boolean {
  const groups = expandIpv6(address);
  if (!groups) return false;

  const isIpv4Mapped = groups.slice(0, 5).every((part) => part === 0) && groups[5] === 0xffff;
  if (isIpv4Mapped) {
    const first = groups[6] ?? 0;
    const second = groups[7] ?? 0;
    return isPublicIpv4(`${first >> 8}.${first & 255}.${second >> 8}.${second & 255}`);
  }

  const first = groups[0] ?? 0;
  if (first < 0x2000 || first > 0x3fff) return false;

  const second = groups[1] ?? 0;
  if (
    (first === 0x2001 && second <= 0x01ff) ||
    (first === 0x2001 && second === 0x0002) ||
    (first === 0x2001 && second === 0x0010) ||
    (first === 0x2001 && second === 0x0020) ||
    (first === 0x2001 && second === 0x0db8) ||
    first === 0x2002 ||
    (first === 0x3fff && (second & 0xfff0) === 0)
  ) {
    return false;
  }

  return true;
}

function expandIpv6(address: string): number[] | null {
  if (address.includes('%')) return null;
  const halves = address.toLowerCase().split('::');
  if (halves.length > 2) return null;

  const parseHalf = (half: string): number[] | null => {
    if (!half) return [];
    const parts = half.split(':');
    const result: number[] = [];
    for (const part of parts) {
      if (part.includes('.')) {
        const ipv4 = part.split('.').map(Number);
        if (ipv4.length !== 4 || ipv4.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
          return null;
        }
        result.push(((ipv4[0] ?? 0) << 8) | (ipv4[1] ?? 0));
        result.push(((ipv4[2] ?? 0) << 8) | (ipv4[3] ?? 0));
        continue;
      }
      if (!/^[a-f0-9]{1,4}$/.test(part)) return null;
      result.push(Number.parseInt(part, 16));
    }
    return result;
  };

  const left = parseHalf(halves[0] ?? '');
  const right = parseHalf(halves[1] ?? '');
  if (!left || !right) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;

  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}
