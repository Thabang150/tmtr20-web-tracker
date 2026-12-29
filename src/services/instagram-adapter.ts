import { env } from '../config/env.js';
import type {
  SocialAccountProfile,
  SocialAuthorizationUrl,
  SocialCredentials,
  SocialMediaItem,
  SocialMetric,
  SocialPlatformAdapter,
} from './social-integration.types.js';

const INSTAGRAM_AUTHORIZE_URL = 'https://www.instagram.com/oauth/authorize';
const INSTAGRAM_TOKEN_URL = 'https://api.instagram.com/oauth/access_token';
const API_BASE = 'https://graph.instagram.com';
const DEFAULT_API_VERSION = 'v27.0';

export class InstagramAdapter implements SocialPlatformAdapter {
  readonly platform = 'instagram' as const;

  async createAuthorizationUrl(workspaceId: string, userId: string): Promise<SocialAuthorizationUrl> {
    const configuration = requireConfiguration();
    const state = Buffer.from(JSON.stringify({
      nonce: cryptoRandomHex(),
      workspaceId,
      userId,
      issuedAt: Date.now(),
    })).toString('base64url');
    const redirectUri = configuration.callbackUrl;
    const url = new URL(INSTAGRAM_AUTHORIZE_URL);
    url.searchParams.set('client_id', configuration.appId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'instagram_business_basic,instagram_business_manage_insights');
    url.searchParams.set('state', state);
    return { url: url.toString(), state };
  }

  async exchangeCode(code: string): Promise<SocialCredentials> {
    const configuration = requireConfiguration();
    const response = await fetch(INSTAGRAM_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: configuration.appId,
        client_secret: configuration.appSecret,
        grant_type: 'authorization_code',
        redirect_uri: configuration.callbackUrl,
        code,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const payload = await readJson(response);
    if (!response.ok) throw normalizeProviderError(payload);
    const data = arrayField(payload, 'data');
    const accessToken = stringField(payload, 'access_token') ??
      (data.length > 0 ? stringField(data[0], 'access_token') : undefined);
    if (!accessToken) throw new Error('Instagram did not return an access token');
    const expiresIn = numberField(payload, 'expires_in');
    const permissions = data.length > 0
      ? stringField(data[0], 'permissions')?.split(',').map((value) => value.trim()).filter(Boolean)
      : undefined;
    const shortLived: SocialCredentials = {
      accessToken,
      ...(expiresIn ? { expiresAt: new Date(Date.now() + expiresIn * 1000) } : {}),
      ...(permissions ? { grantedPermissions: permissions } : {}),
    };
    return this.exchangeLongLivedToken(shortLived, configuration);
  }

  private async exchangeLongLivedToken(
    credentials: SocialCredentials,
    configuration: { appSecret: string; apiVersion: string },
  ): Promise<SocialCredentials> {
    const url = new URL(`${API_BASE}/access_token`);
    url.searchParams.set('grant_type', 'ig_exchange_token');
    url.searchParams.set('client_secret', configuration.appSecret);
    url.searchParams.set('access_token', credentials.accessToken);
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    const payload = await readJson(response);
    if (!response.ok) throw normalizeProviderError(payload);
    const accessToken = stringField(payload, 'access_token');
    if (!accessToken) return credentials;
    const expiresIn = numberField(payload, 'expires_in');
    return {
      accessToken,
      ...(expiresIn ? { expiresAt: new Date(Date.now() + expiresIn * 1000) } : {}),
    };
  }

  async refreshCredentials(credentials: SocialCredentials): Promise<SocialCredentials> {
    const configuration = requireConfiguration();
    const url = new URL(`${API_BASE}/refresh_access_token`);
    url.searchParams.set('grant_type', 'ig_refresh_token');
    url.searchParams.set('access_token', credentials.accessToken);
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    const payload = await readJson(response);
    if (!response.ok) throw normalizeProviderError(payload);
    const accessToken = stringField(payload, 'access_token');
    if (!accessToken) throw new Error('Instagram did not return a refreshed access token');
    const expiresIn = numberField(payload, 'expires_in');
    return {
      accessToken,
      ...(expiresIn ? { expiresAt: new Date(Date.now() + expiresIn * 1000) } : {}),
    };
  }

  async identifyAccount(credentials: SocialCredentials): Promise<SocialAccountProfile> {
    const configuration = requireConfiguration();
    const url = new URL(`${API_BASE}/${configuration.apiVersion}/me`);
    url.searchParams.set('fields', 'user_id,username,name,account_type,profile_picture_url');
    url.searchParams.set('access_token', credentials.accessToken);
    const payload = await fetchProviderJson(url);
    const platformAccountId = stringField(payload, 'user_id') ?? stringField(payload, 'id');
    if (!platformAccountId) throw new Error('Instagram account identification failed');
    return {
      platformAccountId,
      accountName: stringField(payload, 'name'),
      username: stringField(payload, 'username'),
      accountType: stringField(payload, 'account_type'),
      profileImageUrl: stringField(payload, 'profile_picture_url'),
    };
  }

  async getAccountMetrics(credentials: SocialCredentials, accountId: string): Promise<SocialMetric[]> {
    const configuration = requireConfiguration();
    const metrics: SocialMetric[] = [];
    const followerUrl = new URL(`${API_BASE}/${configuration.apiVersion}/${encodeURIComponent(accountId)}/insights`);
    followerUrl.searchParams.set('metric', 'follower_count');
    followerUrl.searchParams.set('period', 'day');
    followerUrl.searchParams.set('metric_type', 'time_series');
    followerUrl.searchParams.set('access_token', credentials.accessToken);
    try {
      metrics.push(...extractInsights(await fetchProviderJson(followerUrl)));
    } catch {
      // Follower count is unavailable below the documented threshold or for unsupported accounts.
    }

    const totalsUrl = new URL(`${API_BASE}/${configuration.apiVersion}/${encodeURIComponent(accountId)}/insights`);
    totalsUrl.searchParams.set('metric', 'reach,profile_views,accounts_engaged,total_interactions');
    totalsUrl.searchParams.set('period', 'day');
    totalsUrl.searchParams.set('metric_type', 'total_value');
    totalsUrl.searchParams.set('access_token', credentials.accessToken);
    try {
      metrics.push(...extractInsights(await fetchProviderJson(totalsUrl)));
    } catch {
      // Individual account totals are optional and are omitted when unavailable.
    }
    return metrics;
  }

  async getMedia(credentials: SocialCredentials, accountId: string): Promise<SocialMediaItem[]> {
    const configuration = requireConfiguration();
    const items: SocialMediaItem[] = [];
    let nextUrl: URL | null = new URL(`${API_BASE}/${configuration.apiVersion}/${encodeURIComponent(accountId)}/media`);
    nextUrl.searchParams.set('fields', 'id,caption,media_type,media_product_type,permalink,timestamp');
    nextUrl.searchParams.set('limit', '50');
    nextUrl.searchParams.set('access_token', credentials.accessToken);

    while (nextUrl && items.length < 250) {
      const payload = await fetchProviderJson(nextUrl);
      for (const item of arrayField(payload, 'data')) {
        const id = stringField(item, 'id');
        if (!id) continue;
        items.push({
          platformMediaId: id,
          mediaType: stringField(item, 'media_type'),
          mediaProductType: stringField(item, 'media_product_type'),
          permalink: stringField(item, 'permalink'),
          caption: stringField(item, 'caption'),
          timestamp: dateField(item, 'timestamp'),
        });
      }
      const paging = objectField(payload, 'paging');
      const next = stringField(paging, 'next');
      nextUrl = next ? new URL(next) : null;
    }
    return items;
  }

  async getMediaMetrics(credentials: SocialCredentials, mediaId: string, mediaProductType?: string): Promise<SocialMetric[]> {
    const configuration = requireConfiguration();
    const url = new URL(`${API_BASE}/${configuration.apiVersion}/${encodeURIComponent(mediaId)}/insights`);
    const productType = (mediaProductType ?? '').toUpperCase();
    const metrics =
      productType === 'REELS'
        ? 'views,reach,likes,comments,saved,shares,total_interactions'
        : productType === 'STORY'
          ? 'reach,replies,shares,views,profile_visits,profile_activity'
          : 'views,reach,likes,comments,saved,shares,total_interactions';
    url.searchParams.set('metric', metrics);
    url.searchParams.set('access_token', credentials.accessToken);
    const payload = await fetchProviderJson(url);
    return extractInsights(payload);
  }

  async revoke(credentials: SocialCredentials): Promise<void> {
    void credentials;
    // Instagram Login does not expose a broadly supported server-side app revoke endpoint in this setup.
  }

  normalizeError(error: unknown): { code: string; retryable: boolean } {
    return normalizeProviderError(error);
  }
}

function requireConfiguration() {
  if (!env.INSTAGRAM_APP_ID || !env.INSTAGRAM_APP_SECRET || !env.INSTAGRAM_OAUTH_CALLBACK_URL) {
    throw new Error('Instagram OAuth configuration is incomplete');
  }
  return {
    appId: env.INSTAGRAM_APP_ID,
    appSecret: env.INSTAGRAM_APP_SECRET,
    callbackUrl: env.INSTAGRAM_OAUTH_CALLBACK_URL,
    apiVersion: env.INSTAGRAM_API_VERSION ?? DEFAULT_API_VERSION,
  };
}

async function fetchProviderJson(url: URL): Promise<Record<string, unknown>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const payload = await readJson(response);
  if (!response.ok) throw normalizeProviderError(payload);
  return payload;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return await response.json() as Record<string, unknown>;
  } catch {
    return {};
  }
}

function extractInsights(payload: Record<string, unknown>): SocialMetric[] {
  const metrics: SocialMetric[] = [];
  for (const item of arrayField(payload, 'data')) {
    const name = stringField(item, 'name');
    let value = numberField(item, 'value');
    const period = stringField(item, 'period');
    const title = stringField(item, 'title');
    const totalValue = objectField(item, 'total_value');
    const total = numberField(totalValue, 'value');
    if (value === undefined && total !== undefined) value = total;
    if (value === undefined) {
      const values = arrayField(item, 'values');
      const latest = values.length > 0 ? values[values.length - 1] : undefined;
      value = latest ? numberField(latest, 'value') : undefined;
    }
    if (!name || value === undefined) continue;
    metrics.push({
      name,
      value: total ?? value,
      unit: title ?? name,
      periodStart: period ? undefined : undefined,
      granularity: period,
      providerIdentifier: stringField(item, 'id') ?? name,
    });
  }
  return metrics;
}

function normalizeProviderError(error: unknown): Error & { code: string; retryable: boolean } {
  const record = error instanceof Error ? {} : objectField(error as Record<string, unknown>, 'error');
  const code = stringField(record, 'code') ?? (error instanceof Error ? error.name : 'INSTAGRAM_API_ERROR');
  const normalized = new Error('Instagram API request failed') as Error & { code: string; retryable: boolean };
  normalized.name = 'InstagramProviderError';
  normalized.code = code;
  normalized.retryable = code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === '429';
  return normalized;
}

function cryptoRandomHex(): string {
  return randomBytes(24).toString('hex');
}

function stringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = (value as Record<string, unknown>)[key];
  return typeof record === 'string' ? record : undefined;
}

function numberField(value: unknown, key: string): number | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = (value as Record<string, unknown>)[key];
  return typeof record === 'number' && Number.isFinite(record) ? record : undefined;
}

function arrayField(value: unknown, key: string): Array<Record<string, unknown>> {
  const record = objectField(value as Record<string, unknown>, key);
  return Array.isArray(record) ? record.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object')) : [];
}

function objectField(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = (value as Record<string, unknown>)[key];
  return record && typeof record === 'object' ? record as Record<string, unknown> : undefined;
}

function dateField(value: unknown, key: string): Date | undefined {
  const raw = stringField(value, key);
  if (!raw) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date;
}
import { randomBytes } from 'node:crypto';
