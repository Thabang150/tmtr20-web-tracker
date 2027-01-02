import { randomBytes } from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from '../middleware/error-handler.js';
import type {
  SocialAccountProfile,
  SocialAuthorizationUrl,
  SocialCredentials,
  SocialMediaItem,
  SocialMetric,
  SocialPlatformAdapter,
} from './social-integration.types.js';

export const LINKEDIN_BASE_SCOPES = ['openid', 'profile'];
export const LINKEDIN_OPTIONAL_SCOPES = [
  'r_organization_social',
  'r_organization_followers',
  'rw_organization_admin',
  'r_member_profileAnalytics',
  'r_member_postAnalytics',
];

const LINKEDIN_TOKEN_URL = 'https://www.linkedin.com/oauth/v2/accessToken';
const LINKEDIN_AUTHORIZATION_URL = 'https://www.linkedin.com/oauth/v2/authorization';
const LINKEDIN_USERINFO_URL = 'https://api.linkedin.com/v2/userinfo';
const LINKEDIN_REST_URL = 'https://api.linkedin.com/rest';
const METRIC_WINDOW_DAYS = 30;
const MAX_POSTS_PER_ORGANIZATION = 20;
const MAX_ORGANIZATION_LOOKUPS = 25;

type LinkedInApiError = Error & { code: string; status?: number };
type LinkedInAccountMetricsResult = { metrics: SocialMetric[]; errors: string[] };
type LinkedInApiObject = Record<string, unknown>;

export class LinkedInAdapter implements SocialPlatformAdapter {
  readonly platform = 'linkedin' as const;

  async createAuthorizationUrl(_workspaceId: string, _userId: string): Promise<SocialAuthorizationUrl> {
    const { clientId, callbackUrl } = requireLinkedInConfiguration();
    const state = randomState();
    const parameters = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: callbackUrl,
      state,
      scope: getRequestedScopes().join(' '),
    });
    return { url: `${LINKEDIN_AUTHORIZATION_URL}?${parameters}`, state };
  }

  async exchangeCode(code: string): Promise<SocialCredentials> {
    const { clientId, clientSecret, callbackUrl } = requireLinkedInConfiguration();
    const response = await fetch(LINKEDIN_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: callbackUrl,
      }),
    });
    const payload = await readTokenResponse(response, 'LINKEDIN_TOKEN_REQUEST_FAILED');
    return credentialsFromResponse(payload);
  }

  async refreshCredentials(credentials: SocialCredentials): Promise<SocialCredentials> {
    const { clientId, clientSecret } = requireLinkedInConfiguration();
    if (!credentials.refreshToken) throw apiError('LINKEDIN_REAUTH_REQUIRED');
    const response = await fetch(LINKEDIN_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: credentials.refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });
    const payload = await readTokenResponse(response, 'LINKEDIN_TOKEN_REFRESH_FAILED');
    const refreshed = credentialsFromResponse(payload);
    return {
      ...refreshed,
      refreshToken: refreshed.refreshToken ?? credentials.refreshToken,
      refreshTokenExpiresAt: refreshed.refreshTokenExpiresAt ?? credentials.refreshTokenExpiresAt,
      providerAccountId: credentials.providerAccountId,
    };
  }

  async identifyAccount(credentials: SocialCredentials): Promise<SocialAccountProfile> {
    const response = await fetch(LINKEDIN_USERINFO_URL, {
      headers: { Authorization: `Bearer ${credentials.accessToken}` },
    });
    const profile = await readJsonObject(response, 'LINKEDIN_PROFILE_REQUEST_FAILED');
    if (typeof profile.sub !== 'string' || !profile.sub) throw apiError('LINKEDIN_PROFILE_RESPONSE_INVALID');
    const name = typeof profile.name === 'string' && profile.name.trim()
      ? profile.name.trim()
      : [profile.given_name, profile.family_name].filter((value) => typeof value === 'string').join(' ').trim();
    const image = typeof profile.picture === 'string' ? safeHttpsUrl(profile.picture) : undefined;
    return {
      platformAccountId: `member:${profile.sub}`,
      ...(name ? { accountName: name } : {}),
      accountType: 'MEMBER',
      ...(image ? { profileImageUrl: image } : {}),
    };
  }

  async getAccountMetrics(credentials: SocialCredentials): Promise<SocialMetric[]> {
    return (await this.getLinkedInMemberMetrics(credentials)).metrics;
  }

  async getLinkedInMemberMetrics(credentials: SocialCredentials): Promise<LinkedInAccountMetricsResult> {
    const granted = new Set(credentials.grantedPermissions ?? []);
    const metrics: SocialMetric[] = [];
    const errors: string[] = [];
    if (granted.has('r_member_profileAnalytics')) {
      try {
        const range = dateRangeWindow(METRIC_WINDOW_DAYS);
        const url = new URL(`${LINKEDIN_REST_URL}/memberFollowersCount`);
        url.searchParams.set('q', 'dateRange');
        url.searchParams.set('dateRange', range.dateRange);
        const payload = await this.request(credentials, url);
        for (const element of arrayOfObjects(payload.elements)) {
          const value = numeric(element.memberFollowersCount);
          const dates = linkedinDateRange(element.dateRange);
          if (value !== undefined && dates) {
            metrics.push({
              name: 'followers',
              value,
              periodStart: dates.start,
              periodEnd: dates.end,
              granularity: 'day',
              providerIdentifier: 'linkedin_memberFollowersCount',
            });
          }
        }
      } catch (error) {
        errors.push(safeLinkedInError(error));
      }
    }

    if (granted.has('r_member_postAnalytics')) {
      for (const metricType of ['IMPRESSION', 'REACTION', 'COMMENT', 'RESHARE']) {
        try {
          const range = dateRangeWindow(METRIC_WINDOW_DAYS);
          const url = new URL(`${LINKEDIN_REST_URL}/memberCreatorPostAnalytics`);
          url.searchParams.set('q', 'me');
          url.searchParams.set('queryType', metricType);
          url.searchParams.set('aggregation', 'DAILY');
          url.searchParams.set('dateRange', range.dateRange);
          const payload = await this.request(credentials, url);
          for (const element of arrayOfObjects(payload.elements)) {
            const value = numeric(element.count);
            const dates = linkedinDateRange(element.dateRange);
            if (value !== undefined && dates) {
              metrics.push({
                name: memberMetricName(metricType),
                value,
                periodStart: dates.start,
                periodEnd: dates.end,
                granularity: 'day',
                providerIdentifier: `linkedin_memberCreatorPostAnalytics.${metricType}`,
              });
            }
          }
        } catch (error) {
          errors.push(safeLinkedInError(error));
          break;
        }
      }
    }
    return { metrics, errors: [...new Set(errors)] };
  }

  async listAdministeredOrganizations(credentials: SocialCredentials) {
    const granted = new Set(credentials.grantedPermissions ?? []);
    if (!granted.has('rw_organization_admin')) {
      return { organizations: [], discoveryTruncated: false, organizationNamesTruncated: false };
    }
    const organizations = new Map<string, string>();
    let discoveryTruncated = false;
    for (let page = 0; page < 10; page += 1) {
      const url = new URL(`${LINKEDIN_REST_URL}/organizationAcls`);
      url.searchParams.set('q', 'roleAssignee');
      url.searchParams.set('role', 'ADMINISTRATOR');
      url.searchParams.set('state', 'APPROVED');
      url.searchParams.set('count', '100');
      url.searchParams.set('start', String(page * 100));
      const payload = await this.request(credentials, url, true);
      const elements = arrayOfObjects(payload.elements);
      for (const element of elements) {
        if (typeof element.organization !== 'string') continue;
        const organizationId = organizationIdFromUrn(element.organization);
        if (organizationId) organizations.set(organizationId, element.organization);
      }
      if (elements.length < 100) {
        discoveryTruncated = false;
        break;
      }
      if (page === 9) discoveryTruncated = true;
    }

    const results: Array<{ organizationId: string; organizationUrn: string; name?: string; vanityName?: string }> = [];
    let resolvedOrganizationCount = 0;
    for (const [organizationId, organizationUrn] of organizations) {
      let name: string | undefined;
      let vanityName: string | undefined;
      if (resolvedOrganizationCount < MAX_ORGANIZATION_LOOKUPS) {
        resolvedOrganizationCount += 1;
        try {
          const payload = await this.request(
            credentials,
            new URL(`${LINKEDIN_REST_URL}/organizations/${organizationId}`),
          );
          const localizedName = localizedOrganizationName(payload);
          if (localizedName) name = localizedName.slice(0, 200);
          if (typeof payload.vanityName === 'string') vanityName = payload.vanityName.slice(0, 100);
        } catch (error) {
          if (!isPermissionError(error)) throw error;
        }
      }
      results.push({
        organizationId,
        organizationUrn,
        ...(name ? { name } : {}),
        ...(vanityName ? { vanityName } : {}),
      });
    }
    return {
      organizations: results,
      discoveryTruncated,
      organizationNamesTruncated: organizations.size > MAX_ORGANIZATION_LOOKUPS,
    };
  }

  async getOrganizationMetrics(credentials: SocialCredentials, organizationUrn: string): Promise<LinkedInAccountMetricsResult> {
    const granted = new Set(credentials.grantedPermissions ?? []);
    const metrics: SocialMetric[] = [];
    const errors: string[] = [];
    if (granted.has('r_organization_followers')) {
      await this.tryMetricRequest(metrics, errors, async () => {
        const url = new URL(`${LINKEDIN_REST_URL}/networkSizes/${encodeURIComponent(organizationUrn)}`);
        url.searchParams.set('edgeType', 'COMPANY_FOLLOWED_BY_MEMBER');
        const payload = await this.request(credentials, url);
        const value = numeric(payload.firstDegreeSize);
        if (value !== undefined) {
          metrics.push(observationMetric('followers', value, 'linkedin_networkSizes.firstDegreeSize'));
        }
      });
    }
    if (granted.has('rw_organization_admin')) {
      const range = timestampRangeWindow(METRIC_WINDOW_DAYS);
      await this.tryMetricRequest(metrics, errors, async () => {
        const url = new URL(`${LINKEDIN_REST_URL}/organizationalEntityFollowerStatistics`);
        url.searchParams.set('q', 'organizationalEntity');
        url.searchParams.set('organizationalEntity', organizationUrn);
        url.searchParams.set('timeIntervals', `(timeRange:(start:${range.start},end:${range.end}),timeGranularityType:DAY)`);
        const payload = await this.request(credentials, url);
        for (const element of arrayOfObjects(payload.elements)) {
          const dates = timestampRange(element.timeRange);
          const gains = objectOf(element.followerGains);
          if (!dates || !gains) continue;
          for (const [field, name] of [['organicFollowerGain', 'organic_follower_gain'], ['paidFollowerGain', 'paid_follower_gain']] as const) {
            const value = numeric(gains[field]);
            if (value !== undefined) {
              metrics.push({
                name,
                value,
                periodStart: dates.start,
                periodEnd: dates.end,
                granularity: 'day',
                providerIdentifier: `linkedin_organizationalEntityFollowerStatistics.${field}`,
              });
            }
          }
        }
      });
      await this.tryMetricRequest(metrics, errors, async () => {
        const url = new URL(`${LINKEDIN_REST_URL}/organizationPageStatistics`);
        url.searchParams.set('q', 'organization');
        url.searchParams.set('organization', organizationUrn);
        url.searchParams.set('timeIntervals', `(timeRange:(start:${range.start},end:${range.end}),timeGranularityType:DAY)`);
        const payload = await this.request(credentials, url);
        for (const element of arrayOfObjects(payload.elements)) {
          const dates = timestampRange(element.timeRange);
          const views = objectOf(objectOf(element.totalPageStatistics)?.views);
          const allPageViews = numeric(objectOf(views?.allPageViews)?.pageViews);
          if (dates && allPageViews !== undefined) {
            metrics.push({
              name: 'page_views',
              value: allPageViews,
              periodStart: dates.start,
              periodEnd: dates.end,
              granularity: 'day',
              providerIdentifier: 'linkedin_organizationPageStatistics.allPageViews',
            });
          }
        }
      });
      await this.tryMetricRequest(metrics, errors, async () => {
        const url = new URL(`${LINKEDIN_REST_URL}/organizationalEntityShareStatistics`);
        url.searchParams.set('q', 'organizationalEntity');
        url.searchParams.set('organizationalEntity', organizationUrn);
        url.searchParams.set('timeIntervals', `(timeRange:(start:${range.start},end:${range.end}),timeGranularityType:DAY)`);
        const payload = await this.request(credentials, url);
        for (const element of arrayOfObjects(payload.elements)) {
          const dates = timestampRange(element.timeRange);
          const stats = objectOf(element.totalShareStatistics);
          if (!dates || !stats) continue;
          addShareMetrics(metrics, stats, dates);
        }
      });
    }
    return { metrics, errors: [...new Set(errors)] };
  }

  async getMedia(credentials: SocialCredentials, accountId: string, accountType?: string): Promise<SocialMediaItem[]> {
    if (accountType !== 'ORGANIZATION') return [];
    if (!organizationIdFromUrn(accountId)) return [];
    const granted = new Set(credentials.grantedPermissions ?? []);
    if (!granted.has('r_organization_social')) return [];

    const posts: SocialMediaItem[] = [];
    for (let start = 0; start < MAX_POSTS_PER_ORGANIZATION; start += 10) {
      const url = new URL(`${LINKEDIN_REST_URL}/posts`);
      url.searchParams.set('q', 'author');
      url.searchParams.set('author', accountId);
      url.searchParams.set('count', '10');
      url.searchParams.set('start', String(start));
      url.searchParams.set('sortBy', 'LAST_MODIFIED');
      const payload = await this.request(credentials, url, true);
      const elements = arrayOfObjects(payload.elements);
      for (const post of elements) {
        if (post.lifecycleState !== 'PUBLISHED' || typeof post.id !== 'string') continue;
        posts.push({
          platformMediaId: post.id,
          organizationUrn: accountId,
          mediaType: 'POST',
        });
      }
      if (elements.length < 10) break;
    }
    if (posts.length === 0 || !granted.has('rw_organization_admin')) return posts;

    const statsUrl = new URL(`${LINKEDIN_REST_URL}/organizationalEntityShareStatistics`);
    statsUrl.searchParams.set('q', 'organizationalEntity');
    statsUrl.searchParams.set('organizationalEntity', accountId);
    statsUrl.searchParams.set('shares', `List(${posts.map((post) => post.platformMediaId).join(',')})`);
    const stats = await this.request(credentials, statsUrl);
    const byPost = new Map<string, SocialMetric[]>();
    for (const element of arrayOfObjects(stats.elements)) {
      const postId = typeof element.share === 'string'
        ? element.share
        : typeof element.ugcPost === 'string' ? element.ugcPost : undefined;
      const values = objectOf(element.totalShareStatistics);
      if (!postId || !values) continue;
      const metrics: SocialMetric[] = [];
      addShareMetrics(metrics, values, undefined, 'linkedin_organization_post');
      if (metrics.length) byPost.set(postId, metrics);
    }
    return posts.map((post) => ({ ...post, metrics: byPost.get(post.platformMediaId) ?? [] }));
  }

  async getMediaMetrics(): Promise<SocialMetric[]> {
    return [];
  }

  async revoke(): Promise<void> {
    // LinkedIn's documented OAuth endpoints do not currently provide token revocation.
  }

  normalizeError(error: unknown): { code: string; retryable: boolean } {
    const code = safeLinkedInError(error);
    return { code, retryable: code === 'LINKEDIN_NETWORK_ERROR' || code === 'LINKEDIN_RATE_LIMITED' };
  }

  private async tryMetricRequest(
    metrics: SocialMetric[],
    errors: string[],
    operation: () => Promise<void>,
  ): Promise<void> {
    try {
      await operation();
    } catch (error) {
      errors.push(safeLinkedInError(error));
    }
  }

  private async request(
    credentials: SocialCredentials,
    url: URL,
    finder = false,
  ): Promise<LinkedInApiObject> {
    const version = env.LINKEDIN_API_VERSION;
    if (!version) throw apiError('LINKEDIN_API_VERSION_MISSING');
    const headers: Record<string, string> = {
      Authorization: `Bearer ${credentials.accessToken}`,
      'Linkedin-Version': version,
      'X-Restli-Protocol-Version': '2.0.0',
      Accept: 'application/json',
    };
    if (finder) headers['X-RestLi-Method'] = 'FINDER';
    const response = await fetch(url, { headers });
    return readJsonObject(response, 'LINKEDIN_API_REQUEST_FAILED');
  }
}

export function getRequestedScopes(): string[] {
  return [...LINKEDIN_BASE_SCOPES, ...(env.LINKEDIN_ADDITIONAL_SCOPES?.split(/\s+/).filter(Boolean) ?? [])];
}

export function requireLinkedInConfiguration() {
  if (!env.LINKEDIN_CLIENT_ID || !env.LINKEDIN_CLIENT_SECRET || !env.LINKEDIN_OAUTH_CALLBACK_URL || !env.SOCIAL_TOKEN_ENCRYPTION_KEY) {
    throw new AppError(
      503,
      'LINKEDIN_CONFIGURATION_MISSING',
      'LinkedIn requires LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET, LINKEDIN_OAUTH_CALLBACK_URL and SOCIAL_TOKEN_ENCRYPTION_KEY',
    );
  }
  return {
    clientId: env.LINKEDIN_CLIENT_ID,
    clientSecret: env.LINKEDIN_CLIENT_SECRET,
    callbackUrl: env.LINKEDIN_OAUTH_CALLBACK_URL,
  };
}

async function readTokenResponse(response: Response, fallbackCode: string): Promise<LinkedInApiObject> {
  if (!response.ok) throw httpApiError(response.status, fallbackCode);
  return parseJsonObject(response, 'LINKEDIN_TOKEN_RESPONSE_INVALID');
}

async function readJsonObject(response: Response, fallbackCode: string): Promise<LinkedInApiObject> {
  if (!response.ok) throw httpApiError(response.status, fallbackCode);
  return parseJsonObject(response, 'LINKEDIN_API_RESPONSE_INVALID');
}

async function parseJsonObject(response: Response, invalidCode: string): Promise<LinkedInApiObject> {
  try {
    const value: unknown = await response.json();
    const object = objectOf(value);
    if (!object) throw apiError(invalidCode);
    return object;
  } catch (error) {
    if (isLinkedInApiError(error)) throw error;
    throw apiError(invalidCode);
  }
}

function credentialsFromResponse(payload: LinkedInApiObject): SocialCredentials {
  if (typeof payload.access_token !== 'string' || !payload.access_token) {
    throw apiError('LINKEDIN_TOKEN_RESPONSE_INVALID');
  }
  const expiresIn = numeric(payload.expires_in);
  if (expiresIn === undefined || expiresIn <= 0) throw apiError('LINKEDIN_TOKEN_RESPONSE_INVALID');
  const refreshToken = typeof payload.refresh_token === 'string' && payload.refresh_token
    ? payload.refresh_token
    : undefined;
  const refreshExpiresIn = numeric(payload.refresh_token_expires_in);
  const scopeValue = typeof payload.scope === 'string' ? decodeScope(payload.scope) : undefined;
  return {
    accessToken: payload.access_token,
    ...(refreshToken ? { refreshToken } : {}),
    expiresAt: new Date(Date.now() + expiresIn * 1000),
    ...(refreshToken && refreshExpiresIn !== undefined
      ? { refreshTokenExpiresAt: new Date(Date.now() + refreshExpiresIn * 1000) }
      : {}),
    ...(scopeValue !== undefined ? { grantedPermissions: scopeValue.split(/\s+/).filter(Boolean) } : {}),
  };
}

function decodeScope(scope: string): string {
  try {
    return decodeURIComponent(scope);
  } catch {
    return scope;
  }
}

function randomState(): string {
  return randomBytes(32).toString('hex');
}

function dateRangeWindow(days: number) {
  const end = new Date();
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - days);
  const datePart = (value: Date) =>
    `year:${value.getUTCFullYear()},month:${value.getUTCMonth() + 1},day:${value.getUTCDate()}`;
  return {
    start,
    dateRange: `(start:(${datePart(start)}),end:(${datePart(end)}))`,
  };
}

function timestampRangeWindow(days: number) {
  const end = new Date();
  end.setUTCHours(0, 0, 0, 0);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - days);
  return { start: start.getTime(), end: end.getTime() };
}

function linkedinDateRange(value: unknown): { start: Date; end: Date } | undefined {
  const range = objectOf(value);
  const start = dateFromLinkedInDate(range?.start);
  const end = dateFromLinkedInDate(range?.end);
  return start && end ? { start, end } : undefined;
}

function dateFromLinkedInDate(value: unknown): Date | undefined {
  const date = objectOf(value);
  const year = numeric(date?.year);
  const month = numeric(date?.month);
  const day = numeric(date?.day);
  if (!year || !month || !day) return undefined;
  return new Date(Date.UTC(year, month - 1, day));
}

function timestampRange(value: unknown): { start: Date; end: Date } | undefined {
  const range = objectOf(value);
  const start = numeric(range?.start);
  const end = numeric(range?.end);
  return start !== undefined && end !== undefined ? { start: new Date(start), end: new Date(end) } : undefined;
}

function observationMetric(name: string, value: number, providerIdentifier: string): SocialMetric {
  return { name, value, granularity: 'cumulative_observation', providerIdentifier };
}

function addShareMetrics(
  metrics: SocialMetric[],
  values: LinkedInApiObject,
  dates?: { start: Date; end: Date },
  prefix = 'linkedin_organizationalEntityShareStatistics',
) {
  const fields = [
    ['impressionCount', 'impressions'],
    ['uniqueImpressionsCount', 'unique_impressions'],
    ['clickCount', 'clicks'],
    ['engagement', 'engagement'],
    ['likeCount', 'reactions'],
    ['commentCount', 'comments'],
    ['shareCount', 'shares'],
  ] as const;
  for (const [field, name] of fields) {
    const value = numeric(values[field]);
    if (value === undefined) continue;
    metrics.push({
      name,
      value,
      ...(field === 'engagement' ? { unit: 'ratio' } : {}),
      ...(dates
        ? { periodStart: dates.start, periodEnd: dates.end, granularity: 'day' }
        : { granularity: 'cumulative_observation' }),
      providerIdentifier: `${prefix}.${field}`,
    });
  }
}

function memberMetricName(type: string): string {
  switch (type) {
    case 'IMPRESSION': return 'impressions';
    case 'REACTION': return 'reactions';
    case 'COMMENT': return 'comments';
    default: return 'reshares';
  }
}

function localizedOrganizationName(payload: LinkedInApiObject): string | undefined {
  if (typeof payload.localizedName === 'string' && payload.localizedName.trim()) return payload.localizedName.trim();
  const name = objectOf(payload.name);
  const localized = objectOf(name?.localized);
  const preferredLocale = objectOf(name?.preferredLocale);
  const language = typeof preferredLocale?.language === 'string' ? preferredLocale.language : '';
  const country = typeof preferredLocale?.country === 'string' ? preferredLocale.country : '';
  const localeName = localized?.[`${language}_${country}`];
  return typeof localeName === 'string' && localeName.trim() ? localeName.trim() : undefined;
}

function organizationIdFromUrn(value: string): string | undefined {
  const match = /^urn:li:organization:(\d+)$/.exec(value);
  return match?.[1];
}

function arrayOfObjects(value: unknown): LinkedInApiObject[] {
  return Array.isArray(value) ? value.map(objectOf).filter((item): item is LinkedInApiObject => item !== undefined) : [];
}

function objectOf(value: unknown): LinkedInApiObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as LinkedInApiObject
    : undefined;
}

function numeric(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value;
}

function safeHttpsUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function httpApiError(status: number, fallbackCode: string): LinkedInApiError {
  const code = status === 401
    ? 'LINKEDIN_REAUTH_REQUIRED'
    : status === 403
      ? 'LINKEDIN_PERMISSION_DENIED'
      : status === 429
        ? 'LINKEDIN_RATE_LIMITED'
        : fallbackCode;
  const error = new Error('LinkedIn API request failed') as LinkedInApiError;
  error.name = 'LinkedInApiError';
  error.code = code;
  error.status = status;
  return error;
}

function apiError(code: string): LinkedInApiError {
  const error = new Error('LinkedIn request could not be completed') as LinkedInApiError;
  error.name = 'LinkedInApiError';
  error.code = code;
  return error;
}

function isLinkedInApiError(error: unknown): error is LinkedInApiError {
  return Boolean(error && typeof error === 'object' && 'name' in error && error.name === 'LinkedInApiError');
}

function safeLinkedInError(error: unknown): string {
  if (isLinkedInApiError(error) && /^[A-Z0-9_]{1,100}$/.test(error.code)) return error.code;
  if (error instanceof TypeError) return 'LINKEDIN_NETWORK_ERROR';
  return 'LINKEDIN_API_ERROR';
}

function isPermissionError(error: unknown): boolean {
  return isLinkedInApiError(error) && error.code === 'LINKEDIN_PERMISSION_DENIED';
}
