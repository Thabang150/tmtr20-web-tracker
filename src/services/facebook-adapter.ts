import { randomBytes } from 'node:crypto';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import type {
  SocialAccountProfile,
  SocialAuthorizationUrl,
  SocialCredentials,
  SocialMetric,
  SocialPlatformAdapter,
} from './social-integration.types.js';

const API_VERSION = 'v27.0';
const GRAPH_API = `https://graph.facebook.com/${API_VERSION}`;
const LOGIN_URL = `https://www.facebook.com/${API_VERSION}/dialog/oauth`;
const REQUIRED_PERMISSIONS = ['pages_show_list', 'pages_read_engagement', 'read_insights'];
const PAGE_INSIGHT_METRICS = [
  { name: 'page_media_view', unit: 'views' },
  { name: 'page_total_media_view_unique', unit: 'accounts' },
  { name: 'page_post_engagements', unit: 'interactions' },
  { name: 'page_follows', unit: 'followers' },
  { name: 'page_total_actions', unit: 'clicks' },
] as const;
const MAX_INSIGHT_DAYS = 90;

type FacebookPage = {
  id: string;
  name: string;
  category?: string;
  accessToken: string;
  expiresAt?: Date;
  profileImageUrl?: string;
};

type GraphError = {
  code?: number;
  error_subcode?: number;
  type?: string;
};

export class FacebookAdapter implements SocialPlatformAdapter {
  readonly platform = 'facebook' as const;

  async createAuthorizationUrl(_workspaceId: string, _userId: string): Promise<SocialAuthorizationUrl> {
    const configuration = requireConfiguration();
    const state = randomBytes(32).toString('base64url');
    const url = new URL(LOGIN_URL);
    url.searchParams.set('client_id', configuration.appId);
    url.searchParams.set('redirect_uri', configuration.callbackUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', REQUIRED_PERMISSIONS.join(','));
    url.searchParams.set('state', state);
    return { url: url.toString(), state };
  }

  async exchangeCode(code: string): Promise<SocialCredentials> {
    const configuration = requireConfiguration();
    const tokenUrl = new URL(`${GRAPH_API}/oauth/access_token`);
    tokenUrl.searchParams.set('client_id', configuration.appId);
    tokenUrl.searchParams.set('client_secret', configuration.appSecret);
    tokenUrl.searchParams.set('redirect_uri', configuration.callbackUrl);
    tokenUrl.searchParams.set('code', code);
    const shortLived = await fetchGraphJson(tokenUrl);
    const shortToken = stringField(shortLived, 'access_token');
    if (!shortToken) throw providerError('FACEBOOK_TOKEN_RESPONSE_INVALID');

    const longLivedUrl = new URL(`${GRAPH_API}/oauth/access_token`);
    longLivedUrl.searchParams.set('grant_type', 'fb_exchange_token');
    longLivedUrl.searchParams.set('client_id', configuration.appId);
    longLivedUrl.searchParams.set('client_secret', configuration.appSecret);
    longLivedUrl.searchParams.set('fb_exchange_token', shortToken);
    const longLived = await fetchGraphJson(longLivedUrl);
    const accessToken = stringField(longLived, 'access_token');
    if (!accessToken) throw providerError('FACEBOOK_TOKEN_RESPONSE_INVALID');

    const expiresAt = expiryDate(longLived);
    await fetchGraphJson(graphUrl('/me', { fields: 'id' }), accessToken);
    const permissionPayload = await fetchGraphJson(graphUrl('/me/permissions'), accessToken);
    const grantedPermissions = arrayField(permissionPayload, 'data')
      .filter((permission) => stringField(permission, 'status') === 'granted')
      .map((permission) => stringField(permission, 'permission'))
      .filter((permission): permission is string => Boolean(permission));
    if (!REQUIRED_PERMISSIONS.every((permission) => grantedPermissions.includes(permission))) {
      throw providerError('FACEBOOK_REQUIRED_PERMISSIONS_MISSING');
    }

    return {
      accessToken,
      ...(expiresAt ? { expiresAt } : {}),
      grantedPermissions,
    };
  }

  async refreshCredentials(_credentials: SocialCredentials): Promise<SocialCredentials> {
    throw providerError('FACEBOOK_REAUTH_REQUIRED');
  }

  async identifyAccount(credentials: SocialCredentials): Promise<SocialAccountProfile> {
    const payload = await fetchGraphJson(graphUrl('/me', {
      fields: 'id,name,category,picture',
    }), credentials.accessToken);
    const platformAccountId = stringField(payload, 'id');
    if (!platformAccountId) throw providerError('FACEBOOK_PAGE_IDENTITY_INVALID');
    const picture = objectField(payload, 'picture');
    const pictureData = objectField(picture, 'data');
    return {
      platformAccountId,
      accountName: stringField(payload, 'name'),
      accountType: 'PAGE',
      accountCategory: stringField(payload, 'category'),
      profileImageUrl: stringField(pictureData, 'url'),
    };
  }

  async listEligiblePages(credentials: SocialCredentials): Promise<FacebookPage[]> {
    const pages: FacebookPage[] = [];
    let after: string | undefined;
    do {
      const payload = await fetchGraphJson(graphUrl('/me/accounts', {
        fields: 'id,name,category,tasks,access_token,picture',
        limit: '100',
        ...(after ? { after } : {}),
      }), credentials.accessToken);
      for (const value of arrayField(payload, 'data')) {
        const tasks = arrayField(value, 'tasks').map((task) =>
          typeof task === 'string' ? task : stringField(task, 'task'),
        );
        const id = stringField(value, 'id');
        const name = stringField(value, 'name');
        const accessToken = stringField(value, 'access_token');
        if (!tasks.includes('ANALYZE') || !id || !name || !accessToken) continue;

        const picture = objectField(value, 'picture');
        const pictureData = objectField(picture, 'data');
        pages.push({
          id,
          name,
          category: stringField(value, 'category'),
          accessToken,
          expiresAt: expiryDate(value),
          profileImageUrl: stringField(pictureData, 'url'),
        });
      }
      const paging = objectField(payload, 'paging');
      const cursors = objectField(paging, 'cursors');
      const nextPage = stringField(paging, 'next');
      const nextCursor = stringField(cursors, 'after');
      if (nextPage && !nextCursor) throw providerError('FACEBOOK_PAGE_PAGINATION_FAILED');
      after = nextPage ? nextCursor : undefined;
    } while (after);
    return pages;
  }

  async getAccountMetrics(credentials: SocialCredentials, accountId: string): Promise<SocialMetric[]> {
    const { since, until } = insightDateRange();
    const metrics: SocialMetric[] = [];
    let metricErrorCount = 0;
    let lastSafeErrorCode: string | undefined;
    for (const definition of PAGE_INSIGHT_METRICS) {
      const url = graphUrl(`/${encodeURIComponent(accountId)}/insights`, {
        metric: definition.name,
        period: 'day',
        since,
        until,
      });
      try {
        const payload = await fetchGraphJson(url, credentials.accessToken);
        for (const insight of arrayField(payload, 'data')) {
          for (const value of arrayField(insight, 'values')) {
            const metricValue = numericValue(field(value, 'value'));
            const endTime = dateField(value, 'end_time');
            if (metricValue === undefined || !endTime) continue;
            metrics.push({
              name: definition.name,
              value: metricValue,
              unit: definition.unit,
              periodStart: new Date(endTime.getTime() - 24 * 60 * 60 * 1000),
              periodEnd: endTime,
              granularity: 'day',
              providerIdentifier: `facebook_page_insights.${definition.name}`,
            });
          }
        }
      } catch (error) {
        const safeErrorCode = this.normalizeError(error).code;
        metricErrorCount += 1;
        lastSafeErrorCode = safeErrorCode;
        logger.warn({
          platform: 'facebook',
          stage: 'page_insights_metric',
          metricName: definition.name,
          safeErrorCode,
        }, 'Facebook Page insight metric unavailable');
        if ([
          'FACEBOOK_REAUTH_REQUIRED',
          'FACEBOOK_PERMISSION_DENIED',
          'FACEBOOK_NETWORK_ERROR',
          'FACEBOOK_RATE_LIMITED',
        ].includes(safeErrorCode)) break;
      }
    }
    if (metrics.length === 0 && lastSafeErrorCode) {
      if (['FACEBOOK_REAUTH_REQUIRED', 'FACEBOOK_PERMISSION_DENIED', 'FACEBOOK_NETWORK_ERROR', 'FACEBOOK_RATE_LIMITED'].includes(lastSafeErrorCode)) {
        throw providerError(lastSafeErrorCode);
      }
      if (metricErrorCount === PAGE_INSIGHT_METRICS.length) {
        throw providerError('FACEBOOK_INSIGHTS_UNAVAILABLE');
      }
    }
    return metrics;
  }

  async revoke(_credentials: SocialCredentials): Promise<void> {
    // Disconnecting removes this Page token locally without revoking the person's other Page access.
  }

  normalizeError(error: unknown): { code: string; retryable: boolean } {
    if (error instanceof Error && 'safeCode' in error) {
      const code = String((error as Error & { safeCode: unknown }).safeCode);
      return {
        code,
        retryable: code === 'FACEBOOK_NETWORK_ERROR' || code === 'FACEBOOK_RATE_LIMITED',
      };
    }
    if (error && typeof error === 'object' && 'code' in error) {
      const code = String((error as { code?: unknown }).code ?? '');
      if (/^FACEBOOK_[A-Z0-9_]{1,90}$/.test(code)) {
        return {
          code,
          retryable: code === 'FACEBOOK_NETWORK_ERROR' || code === 'FACEBOOK_RATE_LIMITED',
        };
      }
    }
    if (error instanceof TypeError || (error instanceof Error && /timeout|network|fetch/i.test(error.message))) {
      return { code: 'FACEBOOK_NETWORK_ERROR', retryable: true };
    }
    return { code: 'FACEBOOK_GRAPH_API_ERROR', retryable: false };
  }
}

function requireConfiguration() {
  if (!env.FACEBOOK_APP_ID || !env.FACEBOOK_APP_SECRET || !env.FACEBOOK_OAUTH_CALLBACK_URL) {
    throw providerError('FACEBOOK_CONFIGURATION_MISSING');
  }
  return {
    appId: env.FACEBOOK_APP_ID,
    appSecret: env.FACEBOOK_APP_SECRET,
    callbackUrl: env.FACEBOOK_OAUTH_CALLBACK_URL,
  };
}

function graphUrl(path: string, parameters: Record<string, string> = {}): URL {
  const url = new URL(`${GRAPH_API}${path}`);
  for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
  return url;
}

async function fetchGraphJson(url: URL, accessToken?: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw providerError('FACEBOOK_NETWORK_ERROR');
  }
  const payload = await readJson(response);
  const graphError = objectField(payload, 'error');
  if (!response.ok || Object.keys(graphError).length > 0) {
    throw graphProviderError(graphError);
  }
  return payload;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const payload: unknown = await response.json();
    return payload && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function graphProviderError(error: GraphError): Error & { safeCode: string } {
  if (error.code === 190 || error.code === 102 || error.code === 463) {
    return providerError('FACEBOOK_REAUTH_REQUIRED');
  }
  if (error.code === 4 || error.code === 17 || error.code === 32 || error.code === 613 || error.code === 80001) {
    return providerError('FACEBOOK_RATE_LIMITED');
  }
  if (error.code === 10 || error.code === 200 || error.code === 283) {
    return providerError('FACEBOOK_PERMISSION_DENIED');
  }
  if (error.code === 100 || error.code === 3001) {
    return providerError('FACEBOOK_INSIGHTS_UNAVAILABLE');
  }
  return providerError('FACEBOOK_GRAPH_API_ERROR');
}

function providerError(safeCode: string): Error & { safeCode: string } {
  const error = new Error('Facebook provider request failed') as Error & { safeCode: string };
  error.name = 'FacebookProviderError';
  error.safeCode = safeCode;
  return error;
}

function insightDateRange(): { since: string; until: string } {
  const today = new Date();
  const untilDate = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 1));
  const sinceDate = new Date(untilDate.getTime() - (MAX_INSIGHT_DAYS - 1) * 24 * 60 * 60 * 1000);
  return {
    since: sinceDate.toISOString().slice(0, 10),
    until: untilDate.toISOString().slice(0, 10),
  };
}

function expiryDate(payload: unknown): Date | undefined {
  const expiresAt = numberField(payload, 'expires_at');
  if (expiresAt !== undefined && expiresAt > 0) {
    return new Date(expiresAt * 1000);
  }
  const expiresIn = numberField(payload, 'expires_in');
  return expiresIn !== undefined && expiresIn > 0
    ? new Date(Date.now() + expiresIn * 1000)
    : undefined;
}

function objectField(value: unknown, key: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = (value as Record<string, unknown>)[key];
  return result && typeof result === 'object' && !Array.isArray(result)
    ? result as Record<string, unknown>
    : {};
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function arrayField(value: unknown, key: string): unknown[] {
  const result = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  return Array.isArray(result) ? result : [];
}

function stringField(value: unknown, key: string): string | undefined {
  const result = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  return typeof result === 'string' && result.length > 0 ? result : undefined;
}

function numberField(value: unknown, key: string): number | undefined {
  const result = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  if (typeof result === 'number' && Number.isFinite(result)) return result;
  if (typeof result === 'string' && result.trim() && Number.isFinite(Number(result))) return Number(result);
  return undefined;
}

function numericValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function dateField(value: unknown, key: string): Date | undefined {
  const result = stringField(value, key);
  if (!result) return undefined;
  const parsed = new Date(result);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}
