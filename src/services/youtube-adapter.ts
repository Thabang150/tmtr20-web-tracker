import { randomBytes } from 'node:crypto';
import { env } from '../config/env.js';
import type {
  SocialAccountProfile,
  SocialAuthorizationUrl,
  SocialCredentials,
  SocialMetric,
  SocialPlatformAdapter,
} from './social-integration.types.js';

const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const YOUTUBE_DATA_API_URL = 'https://youtube.googleapis.com/youtube/v3';
const YOUTUBE_ANALYTICS_API_URL = 'https://youtubeanalytics.googleapis.com/v2/reports';
const REQUESTED_SCOPES = [
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
];
const ANALYTICS_METRICS = [
  'views',
  'estimatedMinutesWatched',
  'averageViewDuration',
  'subscribersGained',
  'subscribersLost',
  'likes',
  'comments',
  'shares',
];
const METRIC_UNITS: Record<string, string> = {
  views: 'views',
  estimatedMinutesWatched: 'minutes',
  averageViewDuration: 'seconds',
  subscribersGained: 'subscribers',
  subscribersLost: 'subscribers',
  likes: 'likes',
  comments: 'comments',
  shares: 'shares',
};

export class YouTubeAdapter implements SocialPlatformAdapter {
  readonly platform = 'youtube' as const;

  async createAuthorizationUrl(_workspaceId: string, _userId: string): Promise<SocialAuthorizationUrl> {
    const configuration = requireConfiguration();
    const state = randomBytes(32).toString('base64url');
    const url = new URL(GOOGLE_AUTHORIZE_URL);
    url.searchParams.set('client_id', configuration.clientId);
    url.searchParams.set('redirect_uri', configuration.callbackUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', REQUESTED_SCOPES.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('include_granted_scopes', 'true');
    url.searchParams.set('prompt', 'consent');
    return { url: url.toString(), state };
  }

  async exchangeCode(code: string): Promise<SocialCredentials> {
    const configuration = requireConfiguration();
    const payload = await postToken({
      code,
      client_id: configuration.clientId,
      client_secret: configuration.clientSecret,
      redirect_uri: configuration.callbackUrl,
      grant_type: 'authorization_code',
    });
    const credentials = parseTokenResponse(payload);
    if (!credentials.refreshToken) {
      throw providerError('YOUTUBE_REFRESH_TOKEN_MISSING');
    }
    return credentials;
  }

  async refreshCredentials(credentials: SocialCredentials): Promise<SocialCredentials> {
    if (!credentials.refreshToken) throw providerError('YOUTUBE_REFRESH_TOKEN_MISSING');
    const configuration = requireConfiguration();
    const payload = await postToken({
      client_id: configuration.clientId,
      client_secret: configuration.clientSecret,
      refresh_token: credentials.refreshToken,
      grant_type: 'refresh_token',
    });
    const refreshed = parseTokenResponse(payload);
    return {
      ...refreshed,
      refreshToken: refreshed.refreshToken ?? credentials.refreshToken,
    };
  }

  async identifyAccount(credentials: SocialCredentials): Promise<SocialAccountProfile> {
    const url = new URL(`${YOUTUBE_DATA_API_URL}/channels`);
    url.searchParams.set('part', 'snippet,statistics');
    url.searchParams.set('mine', 'true');
    url.searchParams.set('maxResults', '50');
    const payload = await fetchGoogleJson(url, credentials.accessToken);
    const channels = arrayField(payload, 'items');
    if (channels.length === 0) throw providerError('YOUTUBE_CHANNEL_NOT_FOUND');
    if (channels.length > 1) throw providerError('YOUTUBE_CHANNEL_SELECTION_REQUIRED');

    const channel = channels[0];
    const snippet = objectField(channel, 'snippet');
    const statistics = objectField(channel, 'statistics');
    const platformAccountId = stringField(channel, 'id');
    if (!platformAccountId) throw providerError('YOUTUBE_CHANNEL_INVALID');

    const publicMetrics: SocialMetric[] = [];
    const publicMetric = (
      field: string,
      metricName: string,
      unit: string,
    ) => {
      const value = numericField(statistics, field);
      if (value === undefined) return;
      publicMetrics.push({
        name: metricName,
        value,
        unit,
        granularity: 'current_public_statistic',
        providerIdentifier: `youtube_data_api.statistics.${field}`,
      });
    };
    if (statistics?.hiddenSubscriberCount !== true) {
      publicMetric('subscriberCount', 'public_subscriber_count', 'subscribers');
    }
    publicMetric('viewCount', 'public_view_count', 'views');
    publicMetric('videoCount', 'public_video_count', 'videos');

    const thumbnails = objectField(snippet, 'thumbnails');
    const thumbnail = objectField(thumbnails, 'default') ??
      objectField(thumbnails, 'medium') ??
      objectField(thumbnails, 'high');
    return {
      platformAccountId,
      accountName: stringField(snippet, 'title'),
      accountType: 'CHANNEL',
      profileImageUrl: stringField(thumbnail, 'url'),
      publicMetrics,
    };
  }

  async getAccountMetrics(credentials: SocialCredentials, accountId: string): Promise<SocialMetric[]> {
    const { startDate, endDate } = analyticsDateRange();
    const url = new URL(YOUTUBE_ANALYTICS_API_URL);
    url.searchParams.set('ids', `channel==${accountId}`);
    url.searchParams.set('startDate', startDate);
    url.searchParams.set('endDate', endDate);
    url.searchParams.set('metrics', ANALYTICS_METRICS.join(','));
    url.searchParams.set('dimensions', 'day');
    url.searchParams.set('sort', 'day');
    const payload = await fetchGoogleJson(url, credentials.accessToken);
    const headers = arrayField(payload, 'columnHeaders')
      .map((header) => stringField(header, 'name'));
    const metricIndexes = new Map<string, number>();
    for (const metricName of ANALYTICS_METRICS) {
      const index = headers.indexOf(metricName);
      if (index >= 0) metricIndexes.set(metricName, index);
    }

    const metrics: SocialMetric[] = [];
    for (const row of arrayValues(payload, 'rows')) {
      const day = typeof row[0] === 'string' ? row[0] : undefined;
      const periodStart = day ? parseAnalyticsDay(day) : undefined;
      if (!periodStart) continue;
      for (const [metricName, index] of metricIndexes) {
        const value = numericValue(row[index]);
        if (value === undefined) continue;
        const periodEnd = new Date(periodStart.getTime() + 24 * 60 * 60 * 1000 - 1);
        metrics.push({
          name: metricName,
          value,
          unit: METRIC_UNITS[metricName] ?? metricName,
          periodStart,
          periodEnd,
          granularity: 'day',
          providerIdentifier: `youtube_analytics.${metricName}`,
        });
      }
    }
    return metrics;
  }

  async revoke(credentials: SocialCredentials): Promise<void> {
    const response = await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: credentials.refreshToken ?? credentials.accessToken }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok && response.status !== 400) throw providerError('YOUTUBE_REVOKE_FAILED', response.status);
  }

  normalizeError(error: unknown): { code: string; retryable: boolean } {
    const candidate = error instanceof Error && 'code' in error
      ? String((error as Error & { code?: unknown }).code ?? '')
      : '';
    const code = /^[A-Z0-9_]{1,100}$/.test(candidate) ? candidate : 'YOUTUBE_API_ERROR';
    return {
      code,
      retryable: code === 'YOUTUBE_RATE_LIMITED' || code === 'YOUTUBE_PROVIDER_UNAVAILABLE' || code === 'YOUTUBE_NETWORK_ERROR',
    };
  }
}

async function postToken(body: Record<string, string>): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw providerError('YOUTUBE_NETWORK_ERROR');
  }
  const payload = await readJson(response);
  if (!response.ok) {
    const providerCode = stringField(payload, 'error');
    throw providerError(
      providerCode === 'invalid_grant' ? 'YOUTUBE_REAUTH_REQUIRED' : 'YOUTUBE_TOKEN_REQUEST_FAILED',
      response.status,
    );
  }
  return payload;
}

function parseTokenResponse(payload: Record<string, unknown>): SocialCredentials {
  const accessToken = stringField(payload, 'access_token');
  const expiresIn = numericField(payload, 'expires_in');
  if (!accessToken || expiresIn === undefined || expiresIn <= 0) {
    throw providerError('YOUTUBE_TOKEN_RESPONSE_INVALID');
  }
  const scope = stringField(payload, 'scope');
  return {
    accessToken,
    ...(stringField(payload, 'refresh_token') ? { refreshToken: stringField(payload, 'refresh_token') } : {}),
    expiresAt: new Date(Date.now() + expiresIn * 1000),
    ...(scope ? { grantedPermissions: scope.split(/\s+/).filter(Boolean) } : {}),
  };
}

async function fetchGoogleJson(url: URL, accessToken: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw providerError('YOUTUBE_NETWORK_ERROR');
  }
  const payload = await readJson(response);
  if (!response.ok) {
    const code = response.status === 401
      ? 'YOUTUBE_REAUTH_REQUIRED'
      : response.status === 403
        ? 'YOUTUBE_PERMISSION_DENIED'
        : response.status === 429
          ? 'YOUTUBE_RATE_LIMITED'
          : response.status >= 500
            ? 'YOUTUBE_PROVIDER_UNAVAILABLE'
            : 'YOUTUBE_API_ERROR';
    throw providerError(code, response.status);
  }
  return payload;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await response.json();
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function analyticsDateRange(now = new Date()): { startDate: string; endDate: string } {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 3));
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 27);
  return { startDate: formatDate(start), endDate: formatDate(end) };
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseAnalyticsDay(value: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function providerError(code: string, status?: number): Error & { code: string; status?: number } {
  const error = new Error('YouTube API request failed') as Error & { code: string; status?: number };
  error.name = 'YouTubeProviderError';
  error.code = code;
  if (status !== undefined) error.status = status;
  return error;
}

function requireConfiguration() {
  if (!env.YOUTUBE_CLIENT_ID || !env.YOUTUBE_CLIENT_SECRET || !env.YOUTUBE_OAUTH_CALLBACK_URL) {
    throw providerError('YOUTUBE_CONFIGURATION_MISSING');
  }
  return {
    clientId: env.YOUTUBE_CLIENT_ID,
    clientSecret: env.YOUTUBE_CLIENT_SECRET,
    callbackUrl: env.YOUTUBE_OAUTH_CALLBACK_URL,
  };
}

function stringField(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' ? field : undefined;
}

function numericField(value: unknown, key: string): number | undefined {
  if (!value || typeof value !== 'object') return undefined;
  return numericValue((value as Record<string, unknown>)[key]);
}

function numericValue(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function objectField(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const field = (value as Record<string, unknown>)[key];
  return field && typeof field === 'object' ? field as Record<string, unknown> : undefined;
}

function arrayField(value: unknown, key: string): Array<Record<string, unknown>> {
  const field = objectField(value, key);
  return Array.isArray(field) ? field.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object')) : [];
}

function arrayValues(value: unknown, key: string): unknown[][] {
  if (!value || typeof value !== 'object') return [];
  const field = (value as Record<string, unknown>)[key];
  return Array.isArray(field) ? field.filter((item): item is unknown[] => Array.isArray(item)) : [];
}
