import { randomBytes } from 'node:crypto';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import type {
  SocialAccountProfile,
  SocialAuthorizationUrl,
  SocialCredentials,
  SocialMediaItem,
  SocialMetric,
  SocialPlatformAdapter,
} from './social-integration.types.js';

const AUTHORIZE_URL = 'https://www.tiktok.com/v2/auth/authorize/';
const TOKEN_URL = 'https://open.tiktokapis.com/v2/oauth/token/';
const API_BASE_URL = 'https://open.tiktokapis.com/v2';
const REQUESTED_SCOPES = [
  'user.info.basic',
  'user.info.profile',
  'user.info.stats',
  'video.list',
] as const;
const PROFILE_FIELDS = ['username', 'bio_description', 'profile_deep_link', 'is_verified'];
const PROFILE_METRICS = [
  { field: 'follower_count', name: 'follower_count', unit: 'followers' },
  { field: 'following_count', name: 'following_count', unit: 'accounts' },
  { field: 'likes_count', name: 'likes_count', unit: 'likes' },
  { field: 'video_count', name: 'video_count', unit: 'videos' },
] as const;
const VIDEO_FIELDS = [
  'id',
  'create_time',
  'title',
  'video_description',
  'duration',
  'cover_image_url',
  'share_url',
  'embed_link',
  'view_count',
  'like_count',
  'comment_count',
  'share_count',
];
const MAX_VIDEOS = 200;
const MAX_PAGES = 10;
const COVER_URL_TTL_MS = 6 * 60 * 60 * 1000;

type JsonRecord = Record<string, unknown>;

export const TIKTOK_REQUESTED_SCOPES = REQUESTED_SCOPES;

export class TikTokAdapter implements SocialPlatformAdapter {
  readonly platform = 'tiktok' as const;

  async createAuthorizationUrl(_workspaceId: string, _userId: string): Promise<SocialAuthorizationUrl> {
    const configuration = requireConfiguration();
    const state = randomBytes(32).toString('base64url');
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set('client_key', configuration.clientKey);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', REQUESTED_SCOPES.join(','));
    url.searchParams.set('redirect_uri', configuration.callbackUrl);
    url.searchParams.set('state', state);
    return { url: url.toString(), state };
  }

  async exchangeCode(code: string): Promise<SocialCredentials> {
    const configuration = requireConfiguration();
    const payload = await postToken({
      client_key: configuration.clientKey,
      client_secret: configuration.clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: configuration.callbackUrl,
    });
    const credentials = parseTokenResponse(payload, true);
    if (!credentials.providerAccountId) throw providerError('TIKTOK_TOKEN_RESPONSE_INVALID');
    return credentials;
  }

  async refreshCredentials(credentials: SocialCredentials): Promise<SocialCredentials> {
    if (!credentials.refreshToken) throw providerError('TIKTOK_REAUTH_REQUIRED');
    if (credentials.refreshTokenExpiresAt && credentials.refreshTokenExpiresAt <= new Date()) {
      throw providerError('TIKTOK_REAUTH_REQUIRED');
    }
    const configuration = requireConfiguration();
    const payload = await postToken({
      client_key: configuration.clientKey,
      client_secret: configuration.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: credentials.refreshToken,
    });
    const refreshed = parseTokenResponse(payload, false);
    if (!refreshed.refreshToken || !refreshed.refreshTokenExpiresAt) {
      throw providerError('TIKTOK_TOKEN_RESPONSE_INVALID');
    }
    return refreshed;
  }

  async identifyAccount(credentials: SocialCredentials): Promise<SocialAccountProfile> {
    const basicUser = await this.getUserInfo(credentials, ['open_id', 'union_id', 'avatar_url', 'display_name']);
    const openId = stringField(basicUser, 'open_id');
    if (!openId) throw providerError('TIKTOK_ACCOUNT_IDENTITY_INVALID');
    if (credentials.providerAccountId && credentials.providerAccountId !== openId) {
      throw providerError('TIKTOK_ACCOUNT_IDENTITY_MISMATCH');
    }

    let profileUser: JsonRecord = {};
    if (credentials.grantedPermissions?.includes('user.info.profile')) {
      try {
        profileUser = await this.getUserInfo(credentials, PROFILE_FIELDS);
      } catch (error) {
        const safeErrorCode = this.normalizeError(error).code;
        if (safeErrorCode === 'TIKTOK_ACCESS_TOKEN_INVALID') throw error;
        logger.warn({
          platform: 'tiktok',
          stage: 'optional_profile_fields',
          safeErrorCode,
        }, 'TikTok optional profile fields are unavailable');
      }
    }

    return {
      platformAccountId: openId,
      platformAccountUnionId: stringField(basicUser, 'union_id'),
      accountName: stringField(basicUser, 'display_name'),
      username: stringField(profileUser, 'username'),
      profileImageUrl: safeHttpsUrl(stringField(basicUser, 'avatar_url')),
      profileDeepLink: safeHttpsUrl(stringField(profileUser, 'profile_deep_link')),
      bioDescription: stringField(profileUser, 'bio_description'),
      isVerified: booleanField(profileUser, 'is_verified'),
      accountType: 'CREATOR',
    };
  }

  async getAccountMetrics(credentials: SocialCredentials, accountId: string): Promise<SocialMetric[]> {
    if (!credentials.grantedPermissions?.includes('user.info.stats')) return [];
    const user = await this.getUserInfo(
      credentials,
      ['open_id', ...PROFILE_METRICS.map((metric) => metric.field)],
    );
    if (stringField(user, 'open_id') !== accountId) {
      throw providerError('TIKTOK_ACCOUNT_IDENTITY_MISMATCH');
    }
    const observedAt = new Date();
    const metrics: SocialMetric[] = [];
    for (const definition of PROFILE_METRICS) {
      const value = numberField(user, definition.field);
      if (value === undefined) continue;
      metrics.push({
        name: definition.name,
        value,
        unit: definition.unit,
        periodStart: observedAt,
        periodEnd: observedAt,
        granularity: 'cumulative_observation',
        providerIdentifier: `tiktok_profile.${definition.field}`,
      });
    }
    return metrics;
  }

  async getMedia(credentials: SocialCredentials, accountId: string): Promise<SocialMediaItem[]> {
    if (!credentials.grantedPermissions?.includes('video.list')) return [];
    const items: SocialMediaItem[] = [];
    let cursor: number | undefined;
    let pageCount = 0;

    do {
      const url = new URL(`${API_BASE_URL}/video/list/`);
      url.searchParams.set('fields', VIDEO_FIELDS.join(','));
      const body = { max_count: 20, ...(cursor !== undefined ? { cursor } : {}) };
      const payload = await fetchTikTokJson(url, credentials.accessToken, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = objectField(payload, 'data');
      const observedAt = new Date();
      for (const video of arrayField(data, 'videos')) {
        const id = stringField(video, 'id');
        if (!id) continue;
        const coverImageUrl = safeHttpsUrl(stringField(video, 'cover_image_url'));
        const metrics: SocialMetric[] = [];
        for (const [field, unit] of [
          ['view_count', 'views'],
          ['like_count', 'likes'],
          ['comment_count', 'comments'],
          ['share_count', 'shares'],
        ] as const) {
          const value = numberField(video, field);
          if (value === undefined) continue;
          metrics.push({
            name: field,
            value,
            unit,
            periodStart: observedAt,
            periodEnd: observedAt,
            granularity: 'cumulative_observation',
            providerIdentifier: `tiktok_video.${field}`,
          });
        }
        items.push({
          platformMediaId: id,
          mediaType: 'VIDEO',
          timestamp: epochDate(video, 'create_time'),
          title: stringField(video, 'title'),
          description: stringField(video, 'video_description'),
          shareUrl: safeHttpsUrl(stringField(video, 'share_url')),
          embedUrl: safeHttpsUrl(stringField(video, 'embed_link')),
          ...(coverImageUrl ? {
            coverImageUrl,
            coverImageExpiresAt: new Date(Date.now() + COVER_URL_TTL_MS),
          } : {}),
          durationSeconds: numberField(video, 'duration'),
          metrics,
        });
        if (items.length >= MAX_VIDEOS) break;
      }

      const hasMore = booleanField(data, 'has_more') === true;
      const nextCursor = numberField(data, 'cursor');
      pageCount += 1;
      if (!hasMore || items.length >= MAX_VIDEOS || pageCount >= MAX_PAGES) break;
      if (nextCursor === undefined || nextCursor === cursor) {
        throw providerError('TIKTOK_VIDEO_PAGINATION_INVALID');
      }
      cursor = nextCursor;
    } while (true);

    return items;
  }

  async getMediaMetrics(): Promise<SocialMetric[]> {
    return [];
  }

  async revoke(credentials: SocialCredentials): Promise<void> {
    const configuration = requireConfiguration();
    const response = await fetch(`${API_BASE_URL}/oauth/revoke/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_key: configuration.clientKey,
        client_secret: configuration.clientSecret,
        token: credentials.accessToken,
      }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => {
      throw providerError('TIKTOK_NETWORK_ERROR');
    });
    const payload = await readJson(response);
    const errorCode = oauthErrorCode(payload);
    if (!response.ok || (errorCode && errorCode !== 'ok')) {
      throw providerError('TIKTOK_REVOKE_FAILED');
    }
  }

  normalizeError(error: unknown): { code: string; retryable: boolean } {
    if (error instanceof Error && 'code' in error) {
      const candidate = String((error as Error & { code?: unknown }).code ?? '');
      if (/^TIKTOK_[A-Z0-9_]{1,90}$/.test(candidate)) {
        return {
          code: candidate,
          retryable: candidate === 'TIKTOK_NETWORK_ERROR' ||
            candidate === 'TIKTOK_RATE_LIMITED' ||
            candidate === 'TIKTOK_PROVIDER_UNAVAILABLE',
        };
      }
    }
    if (error instanceof TypeError || (error instanceof Error && /timeout|network|fetch/i.test(error.message))) {
      return { code: 'TIKTOK_NETWORK_ERROR', retryable: true };
    }
    return { code: 'TIKTOK_API_ERROR', retryable: false };
  }

  private async getUserInfo(credentials: SocialCredentials, fields: string[]): Promise<JsonRecord> {
    const url = new URL(`${API_BASE_URL}/user/info/`);
    url.searchParams.set('fields', fields.join(','));
    const payload = await fetchTikTokJson(url, credentials.accessToken);
    const data = objectField(payload, 'data');
    const user = objectField(data, 'user');
    if (!user) throw providerError('TIKTOK_USER_INFO_INVALID');
    return user;
  }
}

function requireConfiguration() {
  if (!env.TIKTOK_CLIENT_KEY || !env.TIKTOK_CLIENT_SECRET || !env.TIKTOK_OAUTH_CALLBACK_URL) {
    throw providerError('TIKTOK_CONFIGURATION_MISSING');
  }
  return {
    clientKey: env.TIKTOK_CLIENT_KEY,
    clientSecret: env.TIKTOK_CLIENT_SECRET,
    callbackUrl: env.TIKTOK_OAUTH_CALLBACK_URL,
  };
}

async function postToken(body: Record<string, string>): Promise<JsonRecord> {
  let response: Response;
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw providerError('TIKTOK_NETWORK_ERROR');
  }
  const payload = await readJson(response);
  const providerCode = oauthErrorCode(payload);
  if (!response.ok || (providerCode && providerCode !== 'ok')) {
    throw providerError(
      body.grant_type === 'refresh_token' && isInvalidRefreshError(providerCode)
        ? 'TIKTOK_REAUTH_REQUIRED'
        : 'TIKTOK_TOKEN_REQUEST_FAILED',
    );
  }
  return objectField(payload, 'data') ?? payload;
}

function parseTokenResponse(payload: JsonRecord, requireProviderAccountId: boolean): SocialCredentials {
  const accessToken = stringField(payload, 'access_token');
  const refreshToken = stringField(payload, 'refresh_token');
  const expiresIn = numberField(payload, 'expires_in');
  const refreshExpiresIn = numberField(payload, 'refresh_expires_in');
  const providerAccountId = stringField(payload, 'open_id');
  if (
    !accessToken ||
    !refreshToken ||
    expiresIn === undefined ||
    expiresIn <= 0 ||
    refreshExpiresIn === undefined ||
    refreshExpiresIn <= 0 ||
    (requireProviderAccountId && !providerAccountId)
  ) {
    throw providerError('TIKTOK_TOKEN_RESPONSE_INVALID');
  }
  const now = Date.now();
  return {
    accessToken,
    refreshToken,
    expiresAt: new Date(now + expiresIn * 1000),
    refreshTokenExpiresAt: new Date(now + refreshExpiresIn * 1000),
    ...(providerAccountId ? { providerAccountId } : {}),
    ...(stringField(payload, 'scope')
      ? { grantedPermissions: stringField(payload, 'scope')!.split(/[,\s]+/).filter(Boolean) }
      : {}),
  };
}

async function fetchTikTokJson(
  url: URL,
  accessToken: string,
  init: RequestInit = {},
): Promise<JsonRecord> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init.headers).entries()),
        Authorization: `Bearer ${accessToken}`,
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw providerError('TIKTOK_NETWORK_ERROR');
  }
  const payload = await readJson(response);
  const errorCode = objectField(payload, 'error')
    ? stringField(objectField(payload, 'error'), 'code')
    : undefined;
  if (!response.ok || (errorCode && errorCode !== 'ok')) {
    throw providerError(mapApiError(errorCode, response.status));
  }
  return payload;
}

async function readJson(response: Response): Promise<JsonRecord> {
  try {
    const value: unknown = await response.json();
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as JsonRecord
      : {};
  } catch {
    return {};
  }
}

function oauthErrorCode(payload: JsonRecord): string | undefined {
  const error = payload.error;
  if (typeof error === 'string') return error;
  return stringField(error, 'code');
}

function mapApiError(code: string | undefined, status: number): string {
  if (status === 401 || code === 'access_token_invalid') return 'TIKTOK_ACCESS_TOKEN_INVALID';
  if (code === 'scope_not_authorized' || code === 'scope_permission_missed') return 'TIKTOK_SCOPE_NOT_AUTHORIZED';
  if (status === 429 || code === 'rate_limit_exceeded') return 'TIKTOK_RATE_LIMITED';
  if (status >= 500 || code === 'internal_error') return 'TIKTOK_PROVIDER_UNAVAILABLE';
  return 'TIKTOK_API_ERROR';
}

function isInvalidRefreshError(code: string | undefined): boolean {
  return code === 'invalid_grant' ||
    code === 'invalid_refresh_token' ||
    code === 'refresh_token_expired';
}

function providerError(code: string): Error & { code: string } {
  const error = new Error('TikTok API request failed') as Error & { code: string };
  error.name = 'TikTokProviderError';
  error.code = code;
  return error;
}

function objectField(value: unknown, key: string): JsonRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const field = (value as JsonRecord)[key];
  return field && typeof field === 'object' && !Array.isArray(field)
    ? field as JsonRecord
    : undefined;
}

function arrayField(value: unknown, key: string): JsonRecord[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const field = (value as JsonRecord)[key];
  return Array.isArray(field)
    ? field.filter((item): item is JsonRecord => Boolean(item) && typeof item === 'object' && !Array.isArray(item)) as JsonRecord[]
    : [];
}

function stringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const field = (value as JsonRecord)[key];
  return typeof field === 'string' ? field : undefined;
}

function numberField(value: unknown, key: string): number | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const field = (value as JsonRecord)[key];
  if (typeof field !== 'number' && typeof field !== 'string') return undefined;
  const number = Number(field);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function booleanField(value: unknown, key: string): boolean | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const field = (value as JsonRecord)[key];
  return typeof field === 'boolean' ? field : undefined;
}

function epochDate(value: unknown, key: string): Date | undefined {
  const seconds = numberField(value, key);
  return seconds === undefined ? undefined : new Date(seconds * 1000);
}

function safeHttpsUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
