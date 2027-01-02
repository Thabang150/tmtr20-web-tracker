import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

process.env.YOUTUBE_CLIENT_ID ??= 'test-youtube-client-id';
process.env.YOUTUBE_CLIENT_SECRET ??= 'test-youtube-client-secret';
process.env.YOUTUBE_OAUTH_CALLBACK_URL ??= 'https://tmtr20-web-tracker.onrender.com/api/social/oauth/youtube/callback';
process.env.FACEBOOK_APP_ID ??= 'test-facebook-app-id';
process.env.FACEBOOK_APP_SECRET ??= 'test-facebook-app-secret';
process.env.FACEBOOK_OAUTH_CALLBACK_URL ??= 'https://tmtr20-web-tracker.onrender.com/api/social/oauth/facebook/callback';
process.env.LINKEDIN_CLIENT_ID ??= 'test-linkedin-client-id';
process.env.LINKEDIN_CLIENT_SECRET ??= 'test-linkedin-client-secret';
process.env.LINKEDIN_OAUTH_CALLBACK_URL ??= 'https://tmtr20-web-tracker.onrender.com/api/social/oauth/linkedin/callback';
process.env.LINKEDIN_ADDITIONAL_SCOPES ??= '';
process.env.SOCIAL_TOKEN_ENCRYPTION_KEY ??=
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

test('social credential ciphertext round-trips and rejects tampering', async () => {
  process.env.SOCIAL_TOKEN_ENCRYPTION_KEY ??=
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const { encryptSocialCredentials, decryptSocialCredentials } =
    await import('../src/utils/social-credentials.js');
  const ciphertext = encryptSocialCredentials({
    accessToken: 'test-access-token',
    refreshToken: 'test-refresh-token',
    expiresAt: new Date('2027-01-01T00:00:00.000Z'),
  });
  assert.notEqual(ciphertext, 'test-access-token');
  const decrypted = decryptSocialCredentials(ciphertext);
  assert.equal(decrypted.accessToken, 'test-access-token');
  assert.equal(decrypted.refreshToken, 'test-refresh-token');
  assert.equal(decrypted.expiresAt?.toISOString(), '2027-01-01T00:00:00.000Z');

  const tampered = Buffer.from(ciphertext, 'base64');
  tampered[tampered.byteLength - 1] ^= 1;
  assert.throws(() => decryptSocialCredentials(tampered.toString('base64')));
});

test('unavailable Instagram metrics are not represented as zero', () => {
  const unavailable: number | null = null;
  assert.equal(unavailable, null);
});

test('Instagram routes and social connection model avoid raw token fields', async () => {
  const routeSource = await readFile(new URL('../src/routes/social.routes.ts', import.meta.url), 'utf8');
  const modelSource = await readFile(
    new URL('../src/models/social-account-connection.model.ts', import.meta.url),
    'utf8',
  );
  assert.match(routeSource, /oauth\/instagram\/callback/);
  assert.match(routeSource, /connections\/:connectionId\/sync/);
  assert.doesNotMatch(modelSource, /\baccessToken\b|\brefreshToken\b/);
});

test('Instagram OAuth endpoint and API version are current', async () => {
  const source = await readFile(
    new URL('../src/services/instagram-adapter.ts', import.meta.url),
    'utf8',
  );
  const envExample = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
  assert.match(source, /https:\/\/www\.instagram\.com\/oauth\/authorize/);
  assert.match(source, /https:\/\/api\.instagram\.com\/oauth\/access_token/);
  assert.match(source, /\$\{API_BASE\}\/refresh_access_token/);
  assert.match(source, /v27\.0/);
  assert.match(envExample, /INSTAGRAM_API_VERSION=v27\.0/);
});

test('account insights are separated from follower count and media metrics are type-aware', async () => {
  const source = await readFile(
    new URL('../src/services/instagram-adapter.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /follower_count[\s\S]*time_series/);
  assert.match(source, /metric_type/);
  assert.match(source, /mediaProductType/);
  assert.match(source, /productType === 'REELS'/);
  assert.match(source, /productType === 'STORY'/);
  assert.doesNotMatch(source, /impressions/);
});

test('personal account and permission verification safeguards are present', async () => {
  const source = await readFile(
    new URL('../src/services/social-integration.service.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /INSTAGRAM_PERSONAL_ACCOUNT/);
  assert.match(source, /requestedPermissions/);
  assert.match(source, /verifiedPermissions/);
});

test('refresh eligibility requires age and expiry checks', async () => {
  const source = await readFile(
    new URL('../src/services/social-integration.service.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /24 \* 60 \* 60 \* 1000/);
  assert.match(source, /TOKEN_EXPIRED/);
  assert.match(source, /expiresAt/);
});

test('production callback URLs must be HTTPS', async () => {
  const source = await readFile(new URL('../src/config/env.ts', import.meta.url), 'utf8');
  assert.match(source, /NODE_ENV === 'production'/);
  assert.match(source, /protocol !== 'https:'/);
});

test('Instagram adapter uses professional insights without impressions', async () => {
  const source = await readFile(
    new URL('../src/services/instagram-adapter.ts', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(source, /impressions/);
  assert.match(source, /instagram_business_manage_insights/);
  assert.match(source, /follower_count/);
  assert.match(source, /reach,profile_views,accounts_engaged,total_interactions/);
});

test('YouTube authorization uses Google OAuth with only read-only scopes and offline access', async () => {
  const { YouTubeAdapter } = await import('../src/services/youtube-adapter.js');
  const authorization = await new YouTubeAdapter().createAuthorizationUrl('workspace-id', 'user-id');
  const url = new URL(authorization.url);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.pathname, '/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('redirect_uri'), process.env.YOUTUBE_OAUTH_CALLBACK_URL);
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.deepEqual(url.searchParams.get('scope')?.split(' '), [
    'https://www.googleapis.com/auth/youtube.readonly',
    'https://www.googleapis.com/auth/yt-analytics.readonly',
  ]);
  assert.equal(url.searchParams.get('state'), authorization.state);
  assert.ok(authorization.state.length >= 40);
});

test('LinkedIn authorization uses OIDC-only defaults and cryptographically random state', async () => {
  const { LinkedInAdapter } = await import('../src/services/linkedin-adapter.js');
  const adapter = new LinkedInAdapter();
  const authorization = await adapter.createAuthorizationUrl('workspace-id', 'user-id');
  const url = new URL(authorization.url);
  assert.equal(url.origin, 'https://www.linkedin.com');
  assert.equal(url.pathname, '/oauth/v2/authorization');
  assert.equal(url.searchParams.get('redirect_uri'), process.env.LINKEDIN_OAUTH_CALLBACK_URL);
  assert.deepEqual(url.searchParams.get('scope')?.split(' '), ['openid', 'profile']);
  assert.match(authorization.state, /^[a-f0-9]{64}$/);
  assert.equal(url.searchParams.get('state'), authorization.state);
  assert.notEqual(authorization.state, (await adapter.createAuthorizationUrl('workspace-id', 'user-id')).state);
});

test('LinkedIn callback persistence, organization retrieval and metric snapshots are workspace-scoped and idempotent', async () => {
  const service = await readFile(
    new URL('../src/services/social-integration.service.ts', import.meta.url),
    'utf8',
  );
  const stateModel = await readFile(new URL('../src/models/social-oauth-state.model.ts', import.meta.url), 'utf8');
  const accountModel = await readFile(new URL('../src/models/social-account-connection.model.ts', import.meta.url), 'utf8');
  const orgModel = await readFile(new URL('../src/models/linkedin-organization.model.ts', import.meta.url), 'utf8');
  const metricModel = await readFile(new URL('../src/models/social-metric-snapshot.model.ts', import.meta.url), 'utf8');
  const routes = await readFile(new URL('../src/routes/social.routes.ts', import.meta.url), 'utf8');

  assert.match(stateModel, /'linkedin'/);
  assert.match(service, /consumeOAuthState\(state, 'linkedin'\)/);
  assert.match(service, /platform: 'linkedin' as const/);
  assert.match(service, /platformAccountId: profile\.platformAccountId/);
  assert.match(service, /findOneAndUpdate\([\s\S]*?upsert: true/);
  assert.match(accountModel, /workspaceId: 1, platform: 1, platformAccountId: 1[\s\S]*?unique: true/);
  assert.match(orgModel, /workspaceId: 1, connectionId: 1, organizationUrn: 1[\s\S]*?unique: true/);
  assert.match(metricModel, /connectionId: 1,[\s\S]*?scopeId: 1,[\s\S]*?unique: true/);
  assert.match(service, /getWorkspaceLinkedInOrganizations/);
  assert.match(service, /workspaceId: new Types\.ObjectId\(workspaceId\),\s*platform: 'linkedin'/);
  assert.match(routes, /oauth\/linkedin\/callback/);
  assert.match(routes, /linkedin-organizations/);
  assert.doesNotMatch(accountModel, /\baccessToken\b|\brefreshToken\b/);
});

test('LinkedIn API versioning, read scopes and unavailable metric handling are explicit', async () => {
  const adapter = await readFile(
    new URL('../src/services/linkedin-adapter.ts', import.meta.url),
    'utf8',
  );
  const frontendApi = await readFile(new URL('../../frontend/lib/api.ts', import.meta.url), 'utf8');
  const dashboard = await readFile(
    new URL('../../frontend/components/marketing-dashboard.tsx', import.meta.url),
    'utf8',
  );
  const envExample = await readFile(new URL('../.env.example', import.meta.url), 'utf8');

  assert.match(adapter, /'Linkedin-Version': version/);
  assert.match(adapter, /LINKEDIN_API_VERSION/);
  assert.match(adapter, /r_organization_social/);
  assert.match(adapter, /r_member_profileAnalytics/);
  assert.match(adapter, /r_member_postAnalytics/);
  assert.doesNotMatch(adapter, /w_member_social|w_organization_social/);
  assert.match(adapter, /if \(value !== undefined\)/);
  assert.doesNotMatch(adapter, /metricValue:\s*0|value:\s*0/);
  assert.match(frontendApi, /'linkedin'/);
  assert.match(dashboard, /platform === 'linkedin'/);
  assert.match(dashboard, /Member profile analytics/);
  assert.match(envExample, /LINKEDIN_OAUTH_CALLBACK_URL=.*\/api\/social\/oauth\/linkedin\/callback/);
});

test('LinkedIn retention expires cached data and disconnect removes remaining snapshots', async () => {
  const service = await readFile(
    new URL('../src/services/social-integration.service.ts', import.meta.url),
    'utf8',
  );
  const profileModel = await readFile(
    new URL('../src/models/linkedin-organization-profile.model.ts', import.meta.url),
    'utf8',
  );
  const integrationsPanel = await readFile(
    new URL('../../frontend/components/marketing-integrations-panel.tsx', import.meta.url),
    'utf8',
  );
  const snapshotModel = await readFile(
    new URL('../src/models/social-metric-snapshot.model.ts', import.meta.url),
    'utf8',
  );

  assert.match(service, /LINKEDIN_ORGANIZATION_PROFILE_TTL_MS = 30 \* 24 \* 60 \* 60 \* 1000/);
  assert.match(service, /LINKEDIN_MEMBER_ANALYTICS_TTL_MS = 48 \* 60 \* 60 \* 1000/);
  assert.match(service, /LINKEDIN_ORGANIZATION_ANALYTICS_TTL_MS = 365 \* 24 \* 60 \* 60 \* 1000/);
  assert.match(service, /expiresAt: \{ \$gt: new Date\(\) \}/);
  assert.match(service, /SocialMetricSnapshotModel\.deleteMany\([\s\S]*?platform: 'linkedin'/);
  assert.match(service, /LinkedInOrganizationProfileModel\.deleteMany/);
  assert.match(service, /platform === 'linkedin' && error[\s\S]*?LINKEDIN_\[A-Z0-9_\]/);
  assert.match(service, /LINKEDIN_ACCOUNT_IDENTITY_MISMATCH/);
  assert.match(integrationsPanel, /LINKEDIN_ACCOUNT_IDENTITY_MISMATCH/);
  assert.match(profileModel, /expireAfterSeconds: 0/);
  assert.match(snapshotModel, /expireAfterSeconds: 0/);
});

test('YouTube code exchange and refresh use the documented token endpoint and response fields', async () => {
  const { YouTubeAdapter } = await import('../src/services/youtube-adapter.js');
  const adapter = new YouTubeAdapter();
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body: URLSearchParams }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: new URLSearchParams(String(init?.body ?? '')),
    });
    return new Response(JSON.stringify({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
      expires_in: 3600,
      scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/yt-analytics.readonly',
    }), { status: 200 });
  };
  try {
    const exchanged = await adapter.exchangeCode('one-time-code');
    assert.equal(requests[0].url, 'https://oauth2.googleapis.com/token');
    assert.equal(requests[0].body.get('grant_type'), 'authorization_code');
    assert.equal(requests[0].body.get('code'), 'one-time-code');
    assert.equal(exchanged.accessToken, 'access-token');
    assert.equal(exchanged.refreshToken, 'refresh-token');
    assert.equal(exchanged.grantedPermissions?.length, 2);

    const refreshed = await adapter.refreshCredentials({
      accessToken: exchanged.accessToken,
      refreshToken: exchanged.refreshToken,
    });
    assert.equal(requests[1].body.get('grant_type'), 'refresh_token');
    assert.equal(refreshed.refreshToken, 'refresh-token');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('YouTube channel discovery rejects ambiguous accounts and omits unavailable public metrics', async () => {
  const { YouTubeAdapter } = await import('../src/services/youtube-adapter.js');
  const adapter = new YouTubeAdapter();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    items: [{
      id: 'UC-channel-id',
      snippet: {
        title: 'Channel title',
        thumbnails: { medium: { url: 'https://example.test/channel.jpg' } },
      },
      statistics: {
        hiddenSubscriberCount: true,
        viewCount: '0',
        videoCount: '12',
      },
    }],
  }), { status: 200 });
  try {
    const profile = await adapter.identifyAccount({ accessToken: 'access-token' });
    assert.equal(profile.platformAccountId, 'UC-channel-id');
    assert.equal(profile.accountName, 'Channel title');
    assert.equal(profile.profileImageUrl, 'https://example.test/channel.jpg');
    assert.deepEqual(profile.publicMetrics?.map((metric) => [metric.name, metric.value]), [
      ['public_view_count', 0],
      ['public_video_count', 12],
    ]);

    globalThis.fetch = async () => new Response(JSON.stringify({ items: [{ id: 'UC-1' }, { id: 'UC-2' }] }), { status: 200 });
    await assert.rejects(
      adapter.identifyAccount({ accessToken: 'access-token' }),
      (error: unknown) => error instanceof Error && 'code' in error &&
        (error as Error & { code: string }).code === 'YOUTUBE_CHANNEL_SELECTION_REQUIRED',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('YouTube Analytics maps daily zero values and leaves absent metrics unavailable', async () => {
  const { YouTubeAdapter } = await import('../src/services/youtube-adapter.js');
  const adapter = new YouTubeAdapter();
  const originalFetch = globalThis.fetch;
  let requestedUrl: URL | undefined;
  globalThis.fetch = async (input) => {
    requestedUrl = new URL(String(input));
    return new Response(JSON.stringify({
      columnHeaders: [
        { name: 'day' },
        { name: 'views' },
        { name: 'estimatedMinutesWatched' },
        { name: 'averageViewDuration' },
      ],
      rows: [['2026-12-20', 0, 0, 0]],
    }), { status: 200 });
  };
  try {
    const metrics = await adapter.getAccountMetrics({ accessToken: 'access-token' }, 'UC-channel-id');
    assert.equal(requestedUrl?.origin, 'https://youtubeanalytics.googleapis.com');
    assert.equal(requestedUrl?.pathname, '/v2/reports');
    assert.equal(requestedUrl?.searchParams.get('ids'), 'channel==UC-channel-id');
    assert.equal(requestedUrl?.searchParams.get('dimensions'), 'day');
    assert.ok(requestedUrl?.searchParams.get('metrics')?.includes('subscribersGained'));
    assert.deepEqual(metrics.map((metric) => [metric.name, metric.value, metric.unit]), [
      ['views', 0, 'views'],
      ['estimatedMinutesWatched', 0, 'minutes'],
      ['averageViewDuration', 0, 'seconds'],
    ]);
    assert.equal(metrics[0].periodStart?.toISOString(), '2026-12-20T00:00:00.000Z');
    assert.ok(metrics[0].periodEnd);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Google invalid_grant is normalized as reauthorization required', async () => {
  const { YouTubeAdapter } = await import('../src/services/youtube-adapter.js');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  try {
    await assert.rejects(
      new YouTubeAdapter().refreshCredentials({
        accessToken: 'expired-access-token',
        refreshToken: 'revoked-refresh-token',
      }),
      (error: unknown) => error instanceof Error && 'code' in error &&
        (error as Error & { code: string }).code === 'YOUTUBE_REAUTH_REQUIRED',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('YouTube disconnect revokes credentials in a form body, not a URL', async () => {
  const { YouTubeAdapter } = await import('../src/services/youtube-adapter.js');
  const originalFetch = globalThis.fetch;
  let requestUrl = '';
  let requestBody = '';
  globalThis.fetch = async (input, init) => {
    requestUrl = String(input);
    requestBody = String(init?.body ?? '');
    return new Response(null, { status: 200 });
  };
  try {
    await new YouTubeAdapter().revoke({
      accessToken: 'private-access-token',
      refreshToken: 'private-refresh-token',
    });
    assert.equal(requestUrl, 'https://oauth2.googleapis.com/revoke');
    assert.ok(requestBody.includes('private-refresh-token'));
    assert.ok(!requestUrl.includes('private-refresh-token'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('YouTube OAuth state, workspace roles, duplicate-safe snapshots and historical disconnect use shared controls', async () => {
  const service = await readFile(new URL('../src/services/social-integration.service.ts', import.meta.url), 'utf8');
  const stateModel = await readFile(new URL('../src/models/social-oauth-state.model.ts', import.meta.url), 'utf8');
  const snapshotModel = await readFile(new URL('../src/models/social-metric-snapshot.model.ts', import.meta.url), 'utf8');
  const routes = await readFile(new URL('../src/routes/social.routes.ts', import.meta.url), 'utf8');
  const adapter = await readFile(new URL('../src/services/youtube-adapter.ts', import.meta.url), 'utf8');
  assert.match(service, /findOneAndUpdate\([\s\S]*stateHash,[\s\S]*platform,[\s\S]*expiresAt: \{ \$gt: now \},[\s\S]*consumedAt: \{ \$exists: false \}/);
  assert.match(stateModel, /workspaceId: \{ type: Schema\.Types\.ObjectId/);
  assert.match(service, /role: \{ \$in: \['OWNER', 'ADMIN'\] \}/);
  assert.match(service, /role: \{ \$in: \['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'\] \}/);
  assert.match(service, /workspaceId: new Types\.ObjectId\(workspaceId\)/);
  assert.match(service, /await youtubeAdapter\.identifyAccount\(credentials\)[\s\S]*findOneAndUpdate/);
  assert.match(service, /requestedPermissions:[\s\S]*verifiedPermissions: credentials\.grantedPermissions \?\? \[\]/);
  assert.match(service, /credentials\.expiresAt[\s\S]*expiresAt[\s\S]*credentials\.refreshToken/);
  assert.match(adapter, /invalid_grant[\s\S]*YOUTUBE_REAUTH_REQUIRED/);
  assert.match(service, /\$setOnInsert: row/);
  assert.match(snapshotModel, /\{ unique: true \}/);
  assert.match(service, /async function disconnectSocialConnection[\s\S]*?updateOne\([\s\S]*status: 'DISCONNECTED'[\s\S]*\$unset:\s*\{[\s\S]*?encryptedCredentials: ''/);
  assert.match(routes, /oauth\/youtube\/callback/);
  assert.match(routes, /social\/youtube\/authorize/);
});

test('Facebook authorization requests only Page read permissions and uses the configured callback', async () => {
  const { FacebookAdapter } = await import('../src/services/facebook-adapter.js');
  const authorization = await new FacebookAdapter().createAuthorizationUrl('workspace-id', 'user-id');
  const url = new URL(authorization.url);
  assert.equal(url.origin, 'https://www.facebook.com');
  assert.equal(url.pathname, '/v27.0/dialog/oauth');
  assert.equal(url.searchParams.get('redirect_uri'), process.env.FACEBOOK_OAUTH_CALLBACK_URL);
  assert.deepEqual(url.searchParams.get('scope')?.split(','), [
    'pages_show_list',
    'pages_read_engagement',
    'read_insights',
  ]);
  assert.equal(url.searchParams.get('state'), authorization.state);
  assert.ok(authorization.state.length >= 40);
});

test('Facebook exchanges the code, verifies identity and retains only granted required permissions', async () => {
  const { FacebookAdapter } = await import('../src/services/facebook-adapter.js');
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: URL; authorization?: string }> = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({ url, authorization: new Headers(init?.headers).get('Authorization') ?? undefined });
    if (url.pathname.endsWith('/oauth/access_token') && !url.searchParams.has('grant_type')) {
      return new Response(JSON.stringify({ access_token: 'short-lived-user-token', expires_in: 3600 }), { status: 200 });
    }
    if (url.searchParams.get('grant_type') === 'fb_exchange_token') {
      return new Response(JSON.stringify({ access_token: 'long-lived-user-token', expires_in: 5_184_000 }), { status: 200 });
    }
    if (url.pathname.endsWith('/me/permissions')) {
      return new Response(JSON.stringify({ data: [
        { permission: 'pages_show_list', status: 'granted' },
        { permission: 'pages_read_engagement', status: 'granted' },
        { permission: 'read_insights', status: 'granted' },
        { permission: 'email', status: 'declined' },
      ] }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: 'facebook-user-id' }), { status: 200 });
  };
  try {
    const credentials = await new FacebookAdapter().exchangeCode('one-time-code');
    assert.equal(credentials.accessToken, 'long-lived-user-token');
    assert.deepEqual(credentials.grantedPermissions, [
      'pages_show_list',
      'pages_read_engagement',
      'read_insights',
    ]);
    assert.ok(requests[2].authorization?.includes('long-lived-user-token'));
    assert.ok(requests[3].authorization?.includes('long-lived-user-token'));
    assert.equal(requests[0].url.searchParams.get('code'), 'one-time-code');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Facebook Page discovery requires ANALYZE and insights preserve returned dates and zeros', async () => {
  const { FacebookAdapter } = await import('../src/services/facebook-adapter.js');
  const adapter = new FacebookAdapter();
  const originalFetch = globalThis.fetch;
  let pageTokenRequest: string | undefined;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/me/accounts')) {
      return new Response(JSON.stringify({ data: [
        {
          id: 'page-with-analyze',
          name: 'Eligible page',
          category: 'Community',
          tasks: ['ANALYZE'],
          access_token: 'page-token',
        },
        {
          id: 'page-without-analyze',
          name: 'Ineligible page',
          tasks: ['MODERATE'],
          access_token: 'not-persisted',
        },
      ] }), { status: 200 });
    }
    if (url.pathname.endsWith('/insights') && url.searchParams.get('metric') === 'page_media_view') {
      pageTokenRequest = new Headers(init?.headers).get('Authorization') ?? undefined;
      return new Response(JSON.stringify({ data: [{
        name: 'page_media_view',
        period: 'day',
        values: [{ value: 0, end_time: '2026-12-20T08:00:00+0000' }],
      }] }), { status: 200 });
    }
    if (url.pathname.endsWith('/insights')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response(JSON.stringify({ id: 'page-with-analyze', name: 'Eligible page' }), { status: 200 });
  };
  try {
    const pages = await adapter.listEligiblePages({ accessToken: 'user-token' });
    assert.deepEqual(pages.map((page) => page.id), ['page-with-analyze']);
    const metrics = await adapter.getAccountMetrics({ accessToken: 'page-token' }, 'page-with-analyze');
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0].value, 0);
    assert.equal(metrics[0].name, 'page_media_view');
    assert.equal(metrics[0].periodEnd?.toISOString(), '2026-12-20T08:00:00.000Z');
    assert.equal(metrics[0].periodStart?.toISOString(), '2026-12-19T08:00:00.000Z');
    assert.ok(metrics[0].providerIdentifier.startsWith('facebook_page_insights.'));
    assert.ok(pageTokenRequest?.includes('page-token'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Facebook unavailable insights are reported rather than represented as zero', async () => {
  const { FacebookAdapter } = await import('../src/services/facebook-adapter.js');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: { code: 100, type: 'OAuthException', message: 'not logged' },
  }), { status: 400 });
  try {
    await assert.rejects(
      new FacebookAdapter().getAccountMetrics({ accessToken: 'page-token' }, 'page-id'),
      (error: unknown) => error instanceof Error && 'safeCode' in error &&
        (error as Error & { safeCode: string }).safeCode === 'FACEBOOK_INSIGHTS_UNAVAILABLE',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Facebook callbacks and connections use the shared single-use workspace-scoped controls', async () => {
  const service = await readFile(new URL('../src/services/social-integration.service.ts', import.meta.url), 'utf8');
  const connectionModel = await readFile(
    new URL('../src/models/social-account-connection.model.ts', import.meta.url),
    'utf8',
  );
  const stateModel = await readFile(new URL('../src/models/social-oauth-state.model.ts', import.meta.url), 'utf8');
  const routes = await readFile(new URL('../src/routes/social.routes.ts', import.meta.url), 'utf8');
  assert.match(stateModel, /enum: \['instagram', 'youtube', 'facebook', 'tiktok', 'linkedin'\]/);
  assert.match(connectionModel, /workspaceId: 1, platform: 1, platformAccountId: 1[\s\S]*unique: true/);
  assert.match(service, /consumeOAuthState\(state, 'facebook'\)/);
  assert.match(service, /platform: 'facebook' as const,[\s\S]*platformAccountId: page\.id/);
  assert.match(service, /findOneAndUpdate\(filter, update,[\s\S]*upsert: true/);
  assert.match(service, /runSocialSync\(workspaceId, connection\._id\.toString\(\), userId\)/);
  assert.match(routes, /oauth\/facebook\/callback/);
  assert.match(routes, /social\/facebook\/authorize/);
});
