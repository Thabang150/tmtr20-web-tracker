import assert from 'node:assert/strict';
import test from 'node:test';

process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/tmtr20-test';
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret-that-is-at-least-32-characters';
process.env.JWT_REFRESH_SECRET ??= 'test-refresh-secret-that-is-at-least-32-characters';
process.env.YOUTUBE_CLIENT_ID ??= 'test-youtube-client-id';
process.env.YOUTUBE_CLIENT_SECRET ??= 'test-youtube-client-secret';
process.env.YOUTUBE_OAUTH_CALLBACK_URL ??=
  'https://tmtr20-web-tracker.onrender.com/api/social/oauth/youtube/callback';
process.env.FACEBOOK_APP_ID ??= 'test-facebook-app-id';
process.env.FACEBOOK_APP_SECRET ??= 'test-facebook-app-secret';
process.env.FACEBOOK_OAUTH_CALLBACK_URL ??=
  'https://tmtr20-web-tracker.onrender.com/api/social/oauth/facebook/callback';
process.env.TIKTOK_CLIENT_KEY ??= 'test-tiktok-client-key';
process.env.TIKTOK_CLIENT_SECRET ??= 'test-tiktok-client-secret';
process.env.TIKTOK_OAUTH_CALLBACK_URL ??=
  'https://tmtr20-web-tracker.onrender.com/api/social/oauth/tiktok/callback';
process.env.SOCIAL_TOKEN_ENCRYPTION_KEY ??=
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.FRONTEND_BASE_URL ??= 'https://app.tmtr20.com';

function replaceMethod(target: object, key: string, replacement: unknown, restore: Array<() => void>) {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, value: replacement });
  restore.push(() => {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  });
}

test('YouTube token endpoint network failures have a safe diagnostic code', async () => {
  const { YouTubeAdapter } = await import('../src/services/youtube-adapter.js');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('network failure'); };
  try {
    await assert.rejects(
      new YouTubeAdapter().exchangeCode('mock-code'),
      (error: unknown) => error instanceof Error && 'code' in error &&
        (error as Error & { code: string }).code === 'YOUTUBE_NETWORK_ERROR',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('YouTube callback persists and lists one workspace connection, carries workspace context, and stores sync metrics', async () => {
  const mongoose = await import('mongoose');
  const { SocialAccountConnectionModel } = await import('../src/models/social-account-connection.model.js');
  const { SocialMetricSnapshotModel } = await import('../src/models/social-metric-snapshot.model.js');
  const { SocialOAuthStateModel } = await import('../src/models/social-oauth-state.model.js');
  const { SocialSyncRunModel } = await import('../src/models/social-sync-run.model.js');
  const { WorkspaceAuditModel } = await import('../src/models/workspace-audit.model.js');
  const { WorkspaceMembershipModel } = await import('../src/models/workspace-membership.model.js');
  const { env } = await import('../src/config/env.js');
  const socialService = await import('../src/services/social-integration.service.js');
  const { youtubeCallback } = await import('../src/controllers/social-integration.controller.js');
  const restore: Array<() => void> = [];
  const workspaceId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const connectionId = new mongoose.Types.ObjectId();
  let connection: Record<string, unknown> | null = null;
  const connectionUpserts: Array<Record<string, unknown>> = [];
  const auditEvents: Array<Record<string, unknown>> = [];
  const snapshotWrites: Array<Array<Record<string, unknown>>> = [];
  let redirectedUrl = '';
  const originalFetch = globalThis.fetch;
  let analyticsUnavailable = false;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/token') {
      return new Response(JSON.stringify({
        access_token: 'mock-access-token',
        refresh_token: 'mock-refresh-token',
        expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/yt-analytics.readonly',
      }), { status: 200 });
    }
    if (url.pathname.endsWith('/channels')) {
      return new Response(JSON.stringify({
        items: [{
          id: 'UC-mock-channel',
          snippet: { title: 'Mock channel', thumbnails: { default: { url: 'https://example.test/channel.jpg' } } },
          statistics: { viewCount: '12', videoCount: '2' },
        }],
      }), { status: 200 });
    }
    if (analyticsUnavailable) {
      return new Response(JSON.stringify({ error: { message: 'Insufficient permission' } }), { status: 403 });
    }
    return new Response(JSON.stringify({
      columnHeaders: [{ name: 'day' }, { name: 'views' }],
      rows: [['2026-12-01', 7]],
    }), { status: 200 });
  };

  replaceMethod(SocialOAuthStateModel, 'findOneAndUpdate', async () => ({
    workspaceId,
    userId,
  }), restore);
  replaceMethod(WorkspaceMembershipModel, 'findOne', () => ({
    lean: async () => ({ role: 'OWNER' }),
  }), restore);
  replaceMethod(WorkspaceAuditModel, 'create', async (event: Record<string, unknown>) => {
    auditEvents.push(event);
    return {};
  }, restore);
  replaceMethod(SocialAccountConnectionModel, 'findOne', () => ({
    select: async () => connection,
  }), restore);
  replaceMethod(SocialAccountConnectionModel, 'findOneAndUpdate', async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
    connectionUpserts.push(filter);
    const values = update.$set as Record<string, unknown>;
    await new SocialAccountConnectionModel(values).validate();
    connection = {
      _id: connectionId,
      workspaceId: values.workspaceId,
      platform: values.platform,
      platformAccountId: values.platformAccountId,
      status: values.status,
      encryptedCredentials: values.encryptedCredentials,
      tokenIssuedAt: values.tokenIssuedAt,
      tokenRefreshedAt: values.tokenRefreshedAt,
    };
    return connection;
  }, restore);
  replaceMethod(SocialAccountConnectionModel, 'findById', () => ({
    select: async () => connection,
  }), restore);
  replaceMethod(SocialAccountConnectionModel, 'find', (filter: Record<string, unknown>) => ({
    select() { assert.deepEqual(filter, { workspaceId }); return this; },
    sort() { return this; },
    lean: async () => connection ? [connection] : [],
  }), restore);
  replaceMethod(SocialAccountConnectionModel, 'updateOne', async (_filter: unknown, update: Record<string, unknown>) => {
    const values = update.$set as Record<string, unknown>;
    if (connection && values) Object.assign(connection, values);
    return {};
  }, restore);
  replaceMethod(SocialSyncRunModel, 'findOne', () => ({
    sort() { return this; },
    lean: async () => null,
  }), restore);
  replaceMethod(SocialSyncRunModel, 'create', async () => ({ _id: new mongoose.Types.ObjectId() }), restore);
  replaceMethod(SocialSyncRunModel, 'updateOne', async () => ({}), restore);
  replaceMethod(SocialMetricSnapshotModel, 'bulkWrite', async (operations: Array<Record<string, unknown>>) => {
    snapshotWrites.push(operations);
    return {};
  }, restore);

  try {
    const callbackRequest = {
      query: { state: 'mock-state', code: 'mock-authorization-code' },
    };
    const callbackResponse = {
      redirect: (url: string) => { redirectedUrl = url; },
      status: () => callbackResponse,
      json: () => callbackResponse,
    };
    await youtubeCallback(callbackRequest as never, callbackResponse as never, (() => undefined) as never);

    assert.ok(connection);
    assert.equal(connection.platform, 'youtube');
    assert.equal(connection.workspaceId, workspaceId);
    assert.equal(connection.platformAccountId, 'UC-mock-channel');
    const callbackUrl = new URL(redirectedUrl);
    assert.equal(callbackUrl.pathname, '/websites');
    assert.equal(callbackUrl.searchParams.get('youtube'), 'connected');
    assert.equal(callbackUrl.searchParams.get('workspaceId'), workspaceId.toString());
    const encryptionKey = env.SOCIAL_TOKEN_ENCRYPTION_KEY;
    const savedConnection = connection;
    env.SOCIAL_TOKEN_ENCRYPTION_KEY = 'invalid-key';
    connection = null;
    redirectedUrl = '';
    const invalidKeyRequest = {
      ...callbackRequest,
      query: { ...callbackRequest.query, state: 'invalid-key-state' },
    };
    try {
      await youtubeCallback(invalidKeyRequest as never, callbackResponse as never, (() => undefined) as never);
    } finally {
      env.SOCIAL_TOKEN_ENCRYPTION_KEY = encryptionKey;
      connection = savedConnection;
    }
    const persistenceFailure = [...auditEvents].reverse().find((event) =>
      event.action === 'SOCIAL_CONNECTION_FAILED',
    );
    const failureDetails = persistenceFailure?.details as Record<string, unknown>;
    assert.equal(failureDetails.stage, 'credential_encryption');
    assert.equal(failureDetails.safeErrorCode, 'SOCIAL_TOKEN_ENCRYPTION_KEY_INVALID');
    assert.equal(new URL(redirectedUrl).searchParams.get('reason'), 'SOCIAL_TOKEN_ENCRYPTION_KEY_INVALID');
    assert.doesNotMatch(JSON.stringify(failureDetails), /mock-access-token|mock-refresh-token|mock-authorization-code/);

    const listed = await socialService.listWorkspaceSocialConnections(userId.toString(), workspaceId.toString());
    assert.equal(listed.length, 1);
    assert.equal(listed[0].platform, 'youtube');
    assert.equal(listed[0].workspaceId.toString(), workspaceId.toString());
    assert.ok(snapshotWrites.flat().some((operation) => {
      const update = (operation.updateOne as { update: { $setOnInsert: { metricName: string; metricValue: number } } }).update;
      return update.$setOnInsert.metricName === 'views' && update.$setOnInsert.metricValue === 7;
    }));

    const savedSnapshotCount = snapshotWrites.flat().length;
    analyticsUnavailable = true;
    await assert.rejects(
      socialService.syncSocialConnection(userId.toString(), workspaceId.toString(), connectionId.toString()),
    );
    assert.equal(connection.status, 'CONNECTED');
    assert.equal(connection.lastSafeErrorCode, 'YOUTUBE_PERMISSION_DENIED');
    assert.equal(snapshotWrites.flat().length, savedSnapshotCount);

    const callbackAgain = {
      ...callbackRequest,
      query: { ...callbackRequest.query, state: 'mock-state-2' },
    };
    await youtubeCallback(callbackAgain as never, callbackResponse as never, (() => undefined) as never);
    assert.equal(connectionUpserts.length, 2);
    assert.deepEqual(connectionUpserts[0], connectionUpserts[1]);
    assert.equal(connection.platformAccountId, 'UC-mock-channel');
    const listedAfterReconnect = await socialService.listWorkspaceSocialConnections(userId.toString(), workspaceId.toString());
    assert.equal(listedAfterReconnect.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    for (const restoreMethod of restore.reverse()) restoreMethod();
  }
});

test('Facebook callback persists eligible Pages, syncs metrics, reuses connections and preserves history on disconnect', async () => {
  const mongoose = await import('mongoose');
  const { SocialAccountConnectionModel } = await import('../src/models/social-account-connection.model.js');
  const { SocialMetricSnapshotModel } = await import('../src/models/social-metric-snapshot.model.js');
  const { SocialOAuthStateModel } = await import('../src/models/social-oauth-state.model.js');
  const { SocialSyncRunModel } = await import('../src/models/social-sync-run.model.js');
  const { WorkspaceAuditModel } = await import('../src/models/workspace-audit.model.js');
  const { WorkspaceMembershipModel } = await import('../src/models/workspace-membership.model.js');
  const { hashToken } = await import('../src/utils/token.utils.js');
  const socialService = await import('../src/services/social-integration.service.js');
  const { facebookCallback } = await import('../src/controllers/social-integration.controller.js');
  const restore: Array<() => void> = [];
  const workspaceId = new mongoose.Types.ObjectId();
  const otherWorkspaceId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const connectionId = new mongoose.Types.ObjectId();
  const connections = new Map<string, Record<string, unknown>>();
  const snapshots = new Map<string, Record<string, unknown>>();
  const validStateHashes = new Set([
    hashToken('facebook-state-one'),
    hashToken('facebook-state-two'),
  ]);
  const connectionUpserts: Array<Record<string, unknown>> = [];
  let redirectedUrl = '';
  const originalFetch = globalThis.fetch;
  const connectionKey = (filter: Record<string, unknown>) =>
    `${String(filter.workspaceId)}:${String(filter.platform)}:${String(filter.platformAccountId)}`;

  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const accessToken = new Headers(init?.headers).get('Authorization')?.replace(/^Bearer /, '');
    if (url.pathname.endsWith('/oauth/access_token') && !url.searchParams.has('grant_type')) {
      return new Response(JSON.stringify({ access_token: 'mock-short-user-token', expires_in: 3600 }), { status: 200 });
    }
    if (url.searchParams.get('grant_type') === 'fb_exchange_token') {
      return new Response(JSON.stringify({ access_token: 'mock-long-user-token', expires_in: 5_184_000 }), { status: 200 });
    }
    if (url.pathname.endsWith('/me/permissions')) {
      return new Response(JSON.stringify({ data: [
        { permission: 'pages_show_list', status: 'granted' },
        { permission: 'pages_read_engagement', status: 'granted' },
        { permission: 'read_insights', status: 'granted' },
      ] }), { status: 200 });
    }
    if (url.pathname.endsWith('/me/accounts')) {
      return new Response(JSON.stringify({ data: [{
        id: 'mock-facebook-page',
        name: 'Mock Facebook Page',
        category: 'Local business',
        tasks: ['ANALYZE'],
        access_token: 'mock-page-token',
        picture: { data: { url: 'https://example.test/page.jpg' } },
      }] }), { status: 200 });
    }
    if (url.pathname.endsWith('/me')) {
      return new Response(JSON.stringify({
        id: accessToken === 'mock-page-token' ? 'mock-facebook-page' : 'mock-facebook-user',
        name: 'Mock Facebook Page',
        category: 'Local business',
        picture: { data: { url: 'https://example.test/page.jpg' } },
      }), { status: 200 });
    }
    if (url.pathname.endsWith('/insights')) {
      const metric = url.searchParams.get('metric');
      return new Response(JSON.stringify({
        data: metric === 'page_media_view'
          ? [{ name: metric, period: 'day', values: [{ value: 12, end_time: '2026-12-31T08:00:00+0000' }] }]
          : [],
      }), { status: 200 });
    }
    throw new Error(`Unexpected Facebook request ${url.pathname}`);
  };

  replaceMethod(SocialOAuthStateModel, 'findOneAndUpdate', async (filter: Record<string, unknown>) => {
    assert.equal(filter.platform, 'facebook');
    assert.ok(filter.expiresAt);
    assert.ok(filter.consumedAt);
    const stateHash = String(filter.stateHash);
    if (!validStateHashes.delete(stateHash)) return null;
    return { workspaceId, userId };
  }, restore);
  replaceMethod(WorkspaceMembershipModel, 'findOne', () => ({
    lean: async () => ({ role: 'OWNER' }),
  }), restore);
  replaceMethod(WorkspaceAuditModel, 'create', async () => ({}), restore);
  replaceMethod(SocialAccountConnectionModel, 'findOne', (filter: Record<string, unknown>) => {
    const found = filter.platformAccountId
      ? connections.get(connectionKey(filter)) ?? null
      : [...connections.values()].find((item) =>
        String(item._id) === String(filter._id) &&
        String(item.workspaceId) === String(filter.workspaceId),
      ) ?? null;
    return {
      lean: async () => found,
      select(selection: string) {
        return selection === '_id'
          ? { lean: async () => found ? { _id: found._id } : null }
          : Promise.resolve(found);
      },
    };
  }, restore);
  replaceMethod(SocialAccountConnectionModel, 'findOneAndUpdate', async (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ) => {
    connectionUpserts.push(filter);
    const values = update.$set as Record<string, unknown>;
    await new SocialAccountConnectionModel(values).validate();
    const key = connectionKey(filter);
    const existing = connections.get(key);
    const saved = {
      ...existing,
      ...values,
      _id: existing?._id ?? connectionId,
    };
    connections.set(key, saved);
    return saved;
  }, restore);
  replaceMethod(SocialAccountConnectionModel, 'findById', (id: string) => ({
    select: async () => [...connections.values()].find((item) => String(item._id) === String(id)) ?? null,
  }), restore);
  replaceMethod(SocialAccountConnectionModel, 'find', (filter: Record<string, unknown>) => ({
    select() { return this; },
    sort() { return this; },
    lean: async () => [...connections.values()]
      .filter((item) => String(item.workspaceId) === String(filter.workspaceId))
      .map(({ encryptedCredentials: _encryptedCredentials, ...publicConnection }) => publicConnection),
  }), restore);
  replaceMethod(SocialAccountConnectionModel, 'updateOne', async (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ) => {
    const found = [...connections.values()].find((item) =>
      String(item._id) === String(filter._id),
    );
    if (found) {
      Object.assign(found, update.$set);
      for (const key of Object.keys((update.$unset as Record<string, unknown>) ?? {})) delete found[key];
    }
    return {};
  }, restore);
  replaceMethod(SocialSyncRunModel, 'findOne', () => ({
    sort() { return this; },
    lean: async () => null,
  }), restore);
  replaceMethod(SocialSyncRunModel, 'create', async () => ({ _id: new mongoose.Types.ObjectId() }), restore);
  replaceMethod(SocialSyncRunModel, 'updateOne', async () => ({}), restore);
  replaceMethod(SocialMetricSnapshotModel, 'bulkWrite', async (operations: Array<Record<string, unknown>>) => {
    for (const operation of operations) {
      const row = (operation.updateOne as {
        update: { $setOnInsert: Record<string, unknown> };
      }).update.$setOnInsert;
      const key = [
        row.connectionId,
        row.scope,
        row.scopeId,
        row.metricName,
        row.periodStart,
        row.periodEnd,
        row.providerMetricIdentifier,
      ].join(':');
      if (!snapshots.has(key)) snapshots.set(key, row);
    }
    return {};
  }, restore);
  replaceMethod(SocialMetricSnapshotModel, 'find', (filter: Record<string, unknown>) => ({
    sort() { return this; },
    lean: async () => [...snapshots.values()].filter((row) =>
      String(row.workspaceId) === String(filter.workspaceId) &&
      String(row.connectionId) === String(filter.connectionId),
    ),
  }), restore);

  try {
    const callbackResponse = {
      redirect: (url: string) => { redirectedUrl = url; },
      status: () => callbackResponse,
      json: () => callbackResponse,
    };
    await facebookCallback({
      query: { state: 'facebook-state-one', code: 'mock-facebook-code' },
    } as never, callbackResponse as never);

    const callbackUrl = new URL(redirectedUrl);
    assert.equal(callbackUrl.searchParams.get('facebook'), 'connected');
    assert.equal(callbackUrl.searchParams.get('workspaceId'), workspaceId.toString());
    assert.equal(connections.size, 1);
    const savedConnection = [...connections.values()][0];
    assert.equal(savedConnection.platform, 'facebook');
    assert.equal(savedConnection.platformAccountId, 'mock-facebook-page');
    assert.equal(savedConnection.accountCategory, 'Local business');
    assert.equal(savedConnection.status, 'CONNECTED');
    const { decryptSocialCredentials } = await import('../src/utils/social-credentials.js');
    const credentials = decryptSocialCredentials(String(savedConnection.encryptedCredentials));
    assert.equal(credentials.accessToken, 'mock-page-token');
    assert.equal(credentials.refreshToken, undefined);
    assert.equal(String(savedConnection.encryptedCredentials).includes('mock-page-token'), false);

    const listed = await socialService.listWorkspaceSocialConnections(userId.toString(), workspaceId.toString());
    assert.equal(listed.length, 1);
    assert.equal(listed[0].platform, 'facebook');
    assert.equal('encryptedCredentials' in listed[0], false);
    const isolated = await socialService.listWorkspaceSocialConnections(userId.toString(), otherWorkspaceId.toString());
    assert.equal(isolated.length, 0);

    const metricRows = await socialService.getWorkspaceSocialMetrics(
      userId.toString(),
      workspaceId.toString(),
      String(savedConnection._id),
    );
    assert.equal(metricRows.length, 1);
    assert.equal(metricRows[0].metricName, 'page_media_view');
    assert.equal(metricRows[0].metricValue, 12);

    await facebookCallback({
      query: { state: 'facebook-state-two', code: 'mock-facebook-code-again' },
    } as never, callbackResponse as never);
    assert.equal(connections.size, 1);
    assert.equal(connectionUpserts.length, 2);
    assert.deepEqual(connectionUpserts[0], connectionUpserts[1]);
    assert.equal(snapshots.size, 1);

    await facebookCallback({
      query: { state: 'facebook-state-one', code: 'mock-facebook-code-reuse' },
    } as never, callbackResponse as never);
    assert.equal(new URL(redirectedUrl).searchParams.get('reason'), 'INVALID_OAUTH_STATE');

    const connectionAfterReconnect = [...connections.values()][0];
    await socialService.disconnectSocialConnection(
      userId.toString(),
      workspaceId.toString(),
      String(connectionAfterReconnect._id),
    );
    assert.equal(connectionAfterReconnect.status, 'DISCONNECTED');
    assert.equal('encryptedCredentials' in connectionAfterReconnect, false);
    const historicalAfterDisconnect = await socialService.getWorkspaceSocialMetrics(
      userId.toString(),
      workspaceId.toString(),
      String(connectionAfterReconnect._id),
    );
    assert.equal(historicalAfterDisconnect.length, 1);
    assert.equal(snapshots.size, 1);
  } finally {
    globalThis.fetch = originalFetch;
    for (const restoreMethod of restore.reverse()) restoreMethod();
  }
});

test('Social frontend maps providers and selects the callback workspace', async () => {
  const { readFile } = await import('node:fs/promises');
  const panel = await readFile(new URL('../../frontend/components/marketing-integrations-panel.tsx', import.meta.url), 'utf8');
  const websitesPage = await readFile(new URL('../../frontend/app/websites/page.tsx', import.meta.url), 'utf8');
  const dashboard = await readFile(new URL('../../frontend/components/marketing-dashboard.tsx', import.meta.url), 'utf8');
  const metricMap = await readFile(new URL('../../frontend/lib/marketing-metrics.ts', import.meta.url), 'utf8');
  assert.match(panel, /connections\.filter\(\(connection\) => connection\.platform === provider\.id\)/);
  assert.match(panel, /id: 'facebook'/);
  assert.match(panel, /initiateFacebookConnection\(workspaceId\)/);
  assert.match(panel, /id: 'tiktok'/);
  assert.match(panel, /initiateTikTokConnection\(workspaceId\)/);
  assert.match(panel, /params\.get\('workspaceId'\)/);
  assert.match(panel, /setWorkspaceId\(callbackWorkspaceId\)/);
  assert.match(websitesPage, /callbackParams\.set\('workspaceId', workspaceId\)/);
  assert.match(websitesPage, /callbackParams\.set\('facebook', facebookResult\)/);
  assert.match(dashboard, /function FacebookInsights/);
  assert.match(metricMap, /page_total_media_view_unique/);
  assert.match(dashboard, /function TikTokInsights/);
  assert.match(metricMap, /follower_count:[\s\S]*aggregation: 'latest'/);
});

test('TikTok Login Kit authorization uses the exact callback, minimal Display API scopes, and random state', async () => {
  const { TikTokAdapter } = await import('../src/services/tiktok-adapter.js');
  const authorization = await new TikTokAdapter().createAuthorizationUrl('workspace-id', 'user-id');
  const url = new URL(authorization.url);
  assert.equal(url.origin, 'https://www.tiktok.com');
  assert.equal(url.pathname, '/v2/auth/authorize/');
  assert.equal(url.searchParams.get('client_key'), process.env.TIKTOK_CLIENT_KEY);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('redirect_uri'), process.env.TIKTOK_OAUTH_CALLBACK_URL);
  assert.deepEqual(url.searchParams.get('scope')?.split(','), [
    'user.info.basic',
    'user.info.profile',
    'user.info.stats',
    'video.list',
  ]);
  assert.equal(url.searchParams.get('state'), authorization.state);
  assert.ok(authorization.state.length >= 40);
  assert.equal(url.searchParams.has('code_challenge'), false);
});

test('TikTok exchanges and refreshes tokens using documented expiry values and rotated credentials', async () => {
  const { TikTokAdapter } = await import('../src/services/tiktok-adapter.js');
  const adapter = new TikTokAdapter();
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body: URLSearchParams }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: new URLSearchParams(String(init?.body ?? '')),
    });
    const refresh = requests.length === 2;
    return new Response(JSON.stringify({
      data: {
        access_token: refresh ? 'rotated-access-token' : 'access-token',
        refresh_token: refresh ? 'rotated-refresh-token' : 'refresh-token',
        expires_in: refresh ? 3600 : 7200,
        refresh_expires_in: refresh ? 86_400 : 15_552_000,
        ...(!refresh ? { open_id: 'tiktok-open-id' } : {}),
        scope: 'user.info.basic,user.info.profile,user.info.stats,video.list',
      },
      error: { code: 'ok', message: '' },
    }), { status: 200 });
  };
  try {
    const exchanged = await adapter.exchangeCode('one-time-code');
    assert.equal(requests[0].url, 'https://open.tiktokapis.com/v2/oauth/token/');
    assert.equal(requests[0].body.get('grant_type'), 'authorization_code');
    assert.equal(requests[0].body.get('client_key'), process.env.TIKTOK_CLIENT_KEY);
    assert.equal(requests[0].body.get('client_secret'), process.env.TIKTOK_CLIENT_SECRET);
    assert.equal(requests[0].body.get('redirect_uri'), process.env.TIKTOK_OAUTH_CALLBACK_URL);
    assert.equal(exchanged.providerAccountId, 'tiktok-open-id');
    assert.equal(exchanged.refreshTokenExpiresAt?.getTime(), (exchanged.expiresAt?.getTime() ?? 0) + (15_552_000 - 7200) * 1000);
    assert.deepEqual(exchanged.grantedPermissions, ['user.info.basic', 'user.info.profile', 'user.info.stats', 'video.list']);

    const refreshed = await adapter.refreshCredentials(exchanged);
    assert.equal(requests[1].body.get('grant_type'), 'refresh_token');
    assert.equal(requests[1].body.get('refresh_token'), 'refresh-token');
    assert.equal(refreshed.accessToken, 'rotated-access-token');
    assert.equal(refreshed.refreshToken, 'rotated-refresh-token');
    assert.notEqual(refreshed.refreshToken, exchanged.refreshToken);
    assert.ok(refreshed.refreshTokenExpiresAt);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('TikTok profile metrics and video counters omit unavailable fields and preserve cumulative observations', async () => {
  const { TikTokAdapter } = await import('../src/services/tiktok-adapter.js');
  const adapter = new TikTokAdapter();
  const originalFetch = globalThis.fetch;
  const requestedFields: string[] = [];
  const requestedBodies: Array<Record<string, unknown>> = [];
  let videoPage = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/user/info/')) {
      const fields = url.searchParams.get('fields') ?? '';
      requestedFields.push(fields);
      const user = fields.includes('username')
        ? { username: 'creator', bio_description: 'Profile bio', is_verified: true }
        : fields.includes('follower_count')
          ? { open_id: 'tiktok-open-id', follower_count: 7, likes_count: 0 }
          : { open_id: 'tiktok-open-id', union_id: 'union-id', display_name: 'Creator', avatar_url: 'https://cdn.example.test/avatar.png' };
      return new Response(JSON.stringify({ data: { user }, error: { code: 'ok' } }), { status: 200 });
    }
    if (url.pathname.endsWith('/video/list/')) {
      requestedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      videoPage += 1;
      return new Response(JSON.stringify({
        data: {
          videos: videoPage === 1
            ? [{
              id: 'video-1',
              create_time: 1_700_000_000,
              title: 'First video',
              share_url: 'https://www.tiktok.com/@creator/video/1',
              embed_link: 'https://www.tiktok.com/embed/v2/1',
              cover_image_url: 'https://cdn.example.test/cover.png',
              view_count: 0,
              like_count: 4,
            }]
            : [{ id: 'video-2', comment_count: 2 }],
          has_more: videoPage === 1,
          cursor: 1_700_000_100,
        },
        error: { code: 'ok' },
      }), { status: 200 });
    }
    throw new Error(`Unexpected TikTok request ${url.pathname}`);
  };
  try {
    const credentials = {
      accessToken: 'access-token',
      providerAccountId: 'tiktok-open-id',
      grantedPermissions: ['user.info.basic', 'user.info.profile', 'user.info.stats', 'video.list'],
    };
    const profile = await adapter.identifyAccount(credentials);
    assert.equal(profile.platformAccountId, 'tiktok-open-id');
    assert.equal(profile.platformAccountUnionId, 'union-id');
    assert.equal(profile.username, 'creator');
    assert.equal(profile.isVerified, true);
    assert.ok(requestedFields[0].includes('open_id'));
    assert.ok(requestedFields[1].includes('profile_deep_link'));

    const profileMetrics = await adapter.getAccountMetrics(credentials, 'tiktok-open-id');
    assert.deepEqual(profileMetrics.map((metric) => [metric.name, metric.value]), [
      ['follower_count', 7],
      ['likes_count', 0],
    ]);
    assert.equal(profileMetrics[0].granularity, 'cumulative_observation');
    assert.ok(profileMetrics[0].periodStart);

    const videos = await adapter.getMedia(credentials, 'tiktok-open-id');
    assert.equal(videos.length, 2);
    assert.deepEqual(requestedBodies, [
      { max_count: 20 },
      { max_count: 20, cursor: 1_700_000_100 },
    ]);
    assert.equal(videos[0].platformMediaId, 'video-1');
    assert.equal(videos[0].title, 'First video');
    assert.equal(videos[0].metrics?.find((metric) => metric.name === 'view_count')?.value, 0);
    assert.equal(videos[0].metrics?.some((metric) => metric.name === 'share_count'), false);
    assert.ok(videos[0].coverImageExpiresAt);
    assert.equal(videos[1].metrics?.[0].name, 'comment_count');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('TikTok revoked refresh tokens require reauthorization and revocation never puts tokens in a URL', async () => {
  const { TikTokAdapter } = await import('../src/services/tiktok-adapter.js');
  const adapter = new TikTokAdapter();
  const originalFetch = globalThis.fetch;
  let requestUrl = '';
  let requestBody = '';
  globalThis.fetch = async (input, init) => {
    requestUrl = String(input);
    requestBody = String(init?.body ?? '');
    if (requestUrl.endsWith('/oauth/token/')) {
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    }
    return new Response(JSON.stringify({ data: {}, error: { code: 'ok' } }), { status: 200 });
  };
  try {
    await assert.rejects(
      adapter.refreshCredentials({
        accessToken: 'expired-access-token',
        refreshToken: 'revoked-refresh-token',
        refreshTokenExpiresAt: new Date(Date.now() + 60_000),
      }),
      (error: unknown) => error instanceof Error && 'code' in error &&
        (error as Error & { code: string }).code === 'TIKTOK_REAUTH_REQUIRED',
    );
    await adapter.revoke({ accessToken: 'private-access-token' });
    assert.equal(requestUrl, 'https://open.tiktokapis.com/v2/oauth/revoke/');
    assert.ok(requestBody.includes('private-access-token'));
    assert.ok(!requestUrl.includes('private-access-token'));
    assert.ok(!requestUrl.includes('test-tiktok-client-secret'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('TikTok OAuth persists workspace connections, syncs cumulative metrics, reconnects idempotently and preserves history', async () => {
  const mongoose = await import('mongoose');
  const { SocialAccountConnectionModel } = await import('../src/models/social-account-connection.model.js');
  const { SocialMetricSnapshotModel } = await import('../src/models/social-metric-snapshot.model.js');
  const { SocialMediaItemModel } = await import('../src/models/social-media-item.model.js');
  const { SocialOAuthStateModel } = await import('../src/models/social-oauth-state.model.js');
  const { SocialSyncRunModel } = await import('../src/models/social-sync-run.model.js');
  const { WorkspaceAuditModel } = await import('../src/models/workspace-audit.model.js');
  const { WorkspaceMembershipModel } = await import('../src/models/workspace-membership.model.js');
  const { hashToken } = await import('../src/utils/token.utils.js');
  const socialService = await import('../src/services/social-integration.service.js');
  const { tiktokCallback } = await import('../src/controllers/social-integration.controller.js');
  const restore: Array<() => void> = [];
  const workspaceId = new mongoose.Types.ObjectId();
  const otherWorkspaceId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const connectionId = new mongoose.Types.ObjectId();
  const stateHashes = new Set([
    hashToken('tiktok-state-one'),
    hashToken('tiktok-state-two'),
    hashToken('tiktok-state-no-basic-scope'),
  ]);
  const connections = new Map<string, Record<string, unknown>>();
  const snapshots = new Map<string, Record<string, unknown>>();
  const mediaItems = new Map<string, Record<string, unknown>>();
  const syncRuns = new Map<string, Record<string, unknown>>();
  const connectionUpserts: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  let redirectedUrl = '';
  let invalidateNextUserInfoRequest = false;
  let invalidUserInfoResponseSent = false;
  let tokenRefreshRequests = 0;
  let currentAccessToken = 'tiktok-private-access-token';
  let membershipRole: 'OWNER' | 'MEMBER' = 'OWNER';
  let statsUnavailable = false;
  let videosUnavailable = false;
  let rejectPrivateAccessTokens = false;
  let omitProfileDetails = false;
  let omitGrantedScope = false;
  const keyForConnection = (filter: Record<string, unknown>) =>
    `${String(filter.workspaceId)}:${String(filter.platform)}:${String(filter.platformAccountId)}`;

  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/oauth/token/')) {
      const requestBody = new URLSearchParams(String(init?.body ?? ''));
      if (requestBody.get('grant_type') === 'refresh_token') {
        tokenRefreshRequests += 1;
        currentAccessToken = 'tiktok-rotated-access-token';
        return new Response(JSON.stringify({
          data: {
            access_token: 'tiktok-rotated-access-token',
            refresh_token: 'tiktok-rotated-refresh-token',
            expires_in: 7200,
            refresh_expires_in: 15_552_000,
            scope: 'user.info.basic,user.info.profile,user.info.stats,video.list',
          },
          error: { code: 'ok' },
        }), { status: 200 });
      }
      currentAccessToken = 'tiktok-private-access-token';
      return new Response(JSON.stringify({
        data: {
          access_token: 'tiktok-private-access-token',
          refresh_token: 'tiktok-private-refresh-token',
          expires_in: 7200,
          refresh_expires_in: 15_552_000,
          open_id: 'tiktok-open-id',
          ...(!omitGrantedScope
            ? { scope: 'user.info.basic,user.info.profile,user.info.stats,video.list' }
            : {}),
        },
        error: { code: 'ok' },
      }), { status: 200 });
    }
    if (url.pathname.endsWith('/user/info/')) {
      if (invalidateNextUserInfoRequest) {
        invalidateNextUserInfoRequest = false;
        invalidUserInfoResponseSent = true;
        return new Response(JSON.stringify({
          data: {},
          error: { code: 'access_token_invalid', message: 'Access token expired' },
        }), { status: 401 });
      }
      if (
        rejectPrivateAccessTokens &&
        new Headers(init?.headers).get('Authorization') === 'Bearer tiktok-private-access-token'
      ) {
        return new Response(JSON.stringify({
          data: {},
          error: { code: 'access_token_invalid', message: 'Access token expired' },
        }), { status: 401 });
      }
      assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${currentAccessToken}`);
      const fields = url.searchParams.get('fields') ?? '';
      if (statsUnavailable && fields.includes('follower_count')) {
        return new Response(JSON.stringify({
          data: {},
          error: { code: 'scope_permission_missed', message: 'Statistics are not authorized' },
        }), { status: 403 });
      }
      const user = fields.includes('username')
        ? omitProfileDetails
          ? {}
          : { username: 'creator', profile_deep_link: 'https://www.tiktok.com/@creator', is_verified: true }
        : fields.includes('follower_count')
          ? { open_id: 'tiktok-open-id', follower_count: 0, likes_count: 25 }
          : {
            open_id: 'tiktok-open-id',
            union_id: 'tiktok-union-id',
            display_name: 'Creator account',
            avatar_url: 'https://cdn.example.test/avatar.png',
          };
      return new Response(JSON.stringify({ data: { user }, error: { code: 'ok' } }), { status: 200 });
    }
    if (url.pathname.endsWith('/video/list/')) {
      assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${currentAccessToken}`);
      if (videosUnavailable) {
        return new Response(JSON.stringify({
          data: {},
          error: { code: 'internal_error', message: 'Temporary provider failure' },
        }), { status: 503 });
      }
      return new Response(JSON.stringify({
        data: {
          videos: [{
            id: 'tiktok-video-1',
            create_time: 1_700_000_000,
            title: 'Recent video',
            share_url: 'https://www.tiktok.com/@creator/video/1',
            embed_link: 'https://www.tiktok.com/embed/v2/1',
            cover_image_url: 'https://cdn.example.test/video-cover.png',
            view_count: 0,
            like_count: 3,
          }],
          has_more: false,
          cursor: 1_700_000_000,
        },
        error: { code: 'ok' },
      }), { status: 200 });
    }
    if (url.pathname.endsWith('/oauth/revoke/')) {
      return new Response(JSON.stringify({ data: {}, error: { code: 'ok' } }), { status: 200 });
    }
    throw new Error(`Unexpected TikTok request ${url.pathname}`);
  };

  replaceMethod(SocialOAuthStateModel, 'findOneAndUpdate', async (filter: Record<string, unknown>) => {
    assert.equal(filter.platform, 'tiktok');
    assert.ok(filter.expiresAt);
    assert.ok(filter.consumedAt);
    const stateHash = String(filter.stateHash);
    if (!stateHashes.delete(stateHash)) return null;
    return { workspaceId, userId };
  }, restore);
  replaceMethod(WorkspaceMembershipModel, 'findOne', (filter: Record<string, unknown>) => ({
    lean: async () => {
      const allowedRoles = (filter.role as { $in?: string[] } | undefined)?.$in ?? [];
      return allowedRoles.includes(membershipRole)
        ? { role: membershipRole, status: 'ACTIVE' }
        : null;
    },
  }), restore);
  replaceMethod(WorkspaceAuditModel, 'create', async () => ({}), restore);
  replaceMethod(SocialAccountConnectionModel, 'findOne', (filter: Record<string, unknown>) => {
    const found = filter.platformAccountId
      ? connections.get(keyForConnection(filter)) ?? null
      : [...connections.values()].find((item) =>
        String(item._id) === String(filter._id) &&
        String(item.workspaceId) === String(filter.workspaceId),
      ) ?? null;
    return {
      select: async () => found,
      lean: async () => found,
    };
  }, restore);
  replaceMethod(SocialAccountConnectionModel, 'findOneAndUpdate', (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ) => {
    if (filter._id && filter.encryptedCredentials) {
      const existing = [...connections.values()].find((item) =>
        String(item._id) === String(filter._id),
      );
      if (!existing || existing.encryptedCredentials !== filter.encryptedCredentials) {
        return { select: async () => null };
      }
      if (
        (existing.tokenRefreshLeaseExpiresAt as Date | undefined)?.getTime() > Date.now() &&
        (update.$set as Record<string, unknown>).tokenRefreshLeaseId
      ) {
        return { select: async () => null };
      }
      Object.assign(existing, update.$set);
      return { select: async () => existing };
    }
    return (async () => {
      return (async () => {
        connectionUpserts.push(filter);
        const values = update.$set as Record<string, unknown>;
        await new SocialAccountConnectionModel(values).validate();
        const key = keyForConnection(filter);
        const saved = { ...connections.get(key), ...values, _id: connections.get(key)?._id ?? connectionId };
        for (const field of Object.keys((update.$unset as Record<string, unknown>) ?? {})) {
          delete saved[field];
        }
        connections.set(key, saved);
        return saved;
      })();
    })();
  }, restore);
  replaceMethod(SocialAccountConnectionModel, 'findById', (id: string) => ({
    select: async () => [...connections.values()].find((item) => String(item._id) === String(id)) ?? null,
  }), restore);
  replaceMethod(SocialAccountConnectionModel, 'find', (filter: Record<string, unknown>) => ({
    select() { return this; },
    sort() { return this; },
    lean: async () => [...connections.values()]
      .filter((item) => String(item.workspaceId) === String(filter.workspaceId))
      .map(({ encryptedCredentials: _encryptedCredentials, ...publicConnection }) => publicConnection),
  }), restore);
  replaceMethod(SocialAccountConnectionModel, 'updateOne', async (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ) => {
    const found = [...connections.values()].find((item) => String(item._id) === String(filter._id));
    if (
      !found ||
      (filter.encryptedCredentials && found.encryptedCredentials !== filter.encryptedCredentials) ||
      (filter.tokenRefreshLeaseId && found.tokenRefreshLeaseId !== filter.tokenRefreshLeaseId)
    ) return { modifiedCount: 0 };
    if (found) {
      Object.assign(found, update.$set);
      for (const key of Object.keys((update.$unset as Record<string, unknown>) ?? {})) delete found[key];
    }
    return { modifiedCount: found ? 1 : 0 };
  }, restore);
  replaceMethod(SocialSyncRunModel, 'findOne', () => ({
    sort() { return this; },
    lean: async () => null,
  }), restore);
  replaceMethod(SocialSyncRunModel, 'create', async (run: Record<string, unknown>) => {
    const id = new mongoose.Types.ObjectId();
    syncRuns.set(id.toString(), { ...run, _id: id });
    return { _id: id };
  }, restore);
  replaceMethod(SocialSyncRunModel, 'updateOne', async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
    const run = syncRuns.get(String(filter._id));
    if (run) Object.assign(run, update.$set);
    return {};
  }, restore);
  replaceMethod(SocialMetricSnapshotModel, 'bulkWrite', async (operations: Array<Record<string, unknown>>) => {
    for (const operation of operations) {
      const updateOne = operation.updateOne as {
        filter: Record<string, unknown>;
        update: { $setOnInsert: Record<string, unknown> };
      };
      const row = updateOne.update.$setOnInsert;
      const key = [
        row.connectionId,
        row.scope,
        row.scopeId,
        row.metricName,
        (row.periodStart as Date | undefined)?.toISOString(),
        (row.periodEnd as Date | undefined)?.toISOString(),
        row.providerMetricIdentifier,
      ].join(':');
      if (!snapshots.has(key)) snapshots.set(key, row);
    }
    return {};
  }, restore);
  replaceMethod(SocialMetricSnapshotModel, 'find', (filter: Record<string, unknown>) => ({
    sort() { return this; },
    lean: async () => [...snapshots.values()].filter((item) =>
      String(item.workspaceId) === String(filter.workspaceId) &&
      String(item.connectionId) === String(filter.connectionId),
    ),
  }), restore);
  replaceMethod(SocialMediaItemModel, 'bulkWrite', async (operations: Array<Record<string, unknown>>) => {
    for (const operation of operations) {
      const updateOne = operation.updateOne as {
        filter: Record<string, unknown>;
        update: { $set: Record<string, unknown> };
      };
      const key = `${String(updateOne.filter.connectionId)}:${String(updateOne.filter.platformMediaId)}`;
      const saved = {
        ...mediaItems.get(key),
        ...updateOne.update.$set,
        _id: mediaItems.get(key)?._id ?? new mongoose.Types.ObjectId(),
      };
      mediaItems.set(key, saved);
    }
    return {};
  }, restore);
  replaceMethod(SocialMediaItemModel, 'find', (filter: Record<string, unknown>) => ({
    sort() { return this; },
    lean: async () => [...mediaItems.values()].filter((item) =>
      String(item.workspaceId) === String(filter.workspaceId) &&
      String(item.connectionId) === String(filter.connectionId),
    ),
  }), restore);

  try {
    const callbackResponse = {
      redirect: (url: string) => { redirectedUrl = url; },
      status: () => callbackResponse,
      json: () => callbackResponse,
    };
    const callbackRequest = (state: string) => ({
      query: { state, code: 'private-tiktok-authorization-code' },
    });
    await tiktokCallback(callbackRequest('tiktok-state-one') as never, callbackResponse as never);

    assert.equal(new URL(redirectedUrl).searchParams.get('tiktok'), 'connected');
    assert.equal(new URL(redirectedUrl).searchParams.get('workspaceId'), workspaceId.toString());
    assert.equal(connections.size, 1);
    const savedConnection = [...connections.values()][0];
    assert.equal(savedConnection.platform, 'tiktok');
    assert.equal(savedConnection.platformAccountId, 'tiktok-open-id');
    assert.equal(savedConnection.platformAccountUnionId, 'tiktok-union-id');
    assert.equal(savedConnection.status, 'CONNECTED');
    assert.equal(String(savedConnection.encryptedCredentials).includes('tiktok-private-access-token'), false);
    const { decryptSocialCredentials } = await import('../src/utils/social-credentials.js');
    const savedCredentials = decryptSocialCredentials(String(savedConnection.encryptedCredentials));
    assert.equal(savedCredentials.refreshToken, 'tiktok-private-refresh-token');
    assert.ok(savedCredentials.refreshTokenExpiresAt);

    const listed = await socialService.listWorkspaceSocialConnections(userId.toString(), workspaceId.toString());
    assert.equal(listed.length, 1);
    assert.equal(listed[0].platform, 'tiktok');
    assert.equal('encryptedCredentials' in listed[0], false);
    assert.equal((await socialService.listWorkspaceSocialConnections(userId.toString(), otherWorkspaceId.toString())).length, 0);

    const connectionMetrics = await socialService.getWorkspaceSocialMetrics(
      userId.toString(),
      workspaceId.toString(),
      String(savedConnection._id),
    );
    assert.deepEqual(connectionMetrics.map((metric) => [metric.scope, metric.metricName, metric.metricValue]), [
      ['account', 'follower_count', 0],
      ['account', 'likes_count', 25],
      ['media', 'view_count', 0],
      ['media', 'like_count', 3],
    ]);
    assert.ok(connectionMetrics.every((metric) => metric.granularity === 'cumulative_observation'));

    omitGrantedScope = true;
    await tiktokCallback(callbackRequest('tiktok-state-no-basic-scope') as never, callbackResponse as never);
    assert.equal(new URL(redirectedUrl).searchParams.get('reason'), 'TIKTOK_REQUIRED_SCOPE_MISSING');
    assert.equal(connections.size, 1);
    assert.equal(connectionUpserts.length, 1);
    omitGrantedScope = false;

    invalidateNextUserInfoRequest = true;
    await socialService.syncSocialConnection(
      userId.toString(),
      workspaceId.toString(),
      String(savedConnection._id),
    );
    assert.equal(invalidUserInfoResponseSent, true);
    assert.equal(tokenRefreshRequests, 1);
    const rotatedCredentials = decryptSocialCredentials(String(savedConnection.encryptedCredentials));
    assert.equal(rotatedCredentials.accessToken, 'tiktok-rotated-access-token');
    assert.equal(rotatedCredentials.refreshToken, 'tiktok-rotated-refresh-token');

    const lastSuccessfulSync = savedConnection.lastSyncedAt;
    videosUnavailable = true;
    await socialService.syncSocialConnection(
      userId.toString(),
      workspaceId.toString(),
      String(savedConnection._id),
    );
    assert.equal(savedConnection.status, 'CONNECTED');
    assert.equal(savedConnection.lastSafeErrorCode, 'TIKTOK_PROVIDER_UNAVAILABLE');
    assert.equal(savedConnection.lastSyncedAt, lastSuccessfulSync);
    videosUnavailable = false;

    statsUnavailable = true;
    await socialService.syncSocialConnection(
      userId.toString(),
      workspaceId.toString(),
      String(savedConnection._id),
    );
    assert.equal(savedConnection.status, 'CONNECTED');
    assert.equal(savedConnection.lastSafeErrorCode, 'TIKTOK_SCOPE_NOT_AUTHORIZED');
    assert.equal(savedConnection.lastSyncedAt, lastSuccessfulSync);
    assert.equal(mediaItems.size, 1);
    statsUnavailable = false;

    const storedMedia = await socialService.getWorkspaceSocialMediaItems(
      userId.toString(),
      workspaceId.toString(),
      String(savedConnection._id),
    );
    assert.equal(storedMedia.length, 1);
    assert.equal(storedMedia[0].platformMediaId, 'tiktok-video-1');
    assert.ok(storedMedia[0].coverImageUrl);
    await assert.rejects(
      socialService.getWorkspaceSocialMediaItems(
        userId.toString(),
        otherWorkspaceId.toString(),
        String(savedConnection._id),
      ),
      (error: unknown) => error instanceof Error && 'code' in error &&
        (error as Error & { code: string }).code === 'SOCIAL_CONNECTION_NOT_FOUND',
    );
    await assert.rejects(
      socialService.getWorkspaceSocialMetrics(
        userId.toString(),
        otherWorkspaceId.toString(),
        String(savedConnection._id),
      ),
      (error: unknown) => error instanceof Error && 'code' in error &&
        (error as Error & { code: string }).code === 'SOCIAL_CONNECTION_NOT_FOUND',
    );

    await tiktokCallback(callbackRequest('tiktok-state-one') as never, callbackResponse as never);
    assert.equal(new URL(redirectedUrl).searchParams.get('reason'), 'INVALID_OAUTH_STATE');
    assert.equal(connections.size, 1);

    omitProfileDetails = true;
    await tiktokCallback(callbackRequest('tiktok-state-two') as never, callbackResponse as never);
    assert.equal(connections.size, 1);
    assert.equal(connectionUpserts.length, 2);
    assert.deepEqual(connectionUpserts[0], connectionUpserts[1]);
    assert.equal([...connections.values()][0].accountName, 'Creator account');
    assert.equal([...connections.values()][0].username, undefined);
    assert.equal([...connections.values()][0].profileDeepLink, undefined);
    assert.equal([...connections.values()][0].bioDescription, undefined);
    assert.equal([...connections.values()][0].isVerified, undefined);
    assert.equal(mediaItems.size, 1);
    rejectPrivateAccessTokens = true;
    await Promise.all([
      socialService.syncSocialConnection(
        userId.toString(),
        workspaceId.toString(),
        String(savedConnection._id),
      ),
      socialService.syncSocialConnection(
        userId.toString(),
        workspaceId.toString(),
        String(savedConnection._id),
      ),
    ]);
    rejectPrivateAccessTokens = false;
    assert.equal(tokenRefreshRequests, 2);
    const concurrentlyRotatedCredentials = decryptSocialCredentials(
      String([...connections.values()][0].encryptedCredentials),
    );
    assert.equal(concurrentlyRotatedCredentials.accessToken, 'tiktok-rotated-access-token');
    assert.equal(mediaItems.size, 1);

    membershipRole = 'MEMBER';
    assert.equal((await socialService.listWorkspaceSocialConnections(userId.toString(), workspaceId.toString())).length, 1);
    await assert.rejects(
      socialService.syncSocialConnection(
        userId.toString(),
        workspaceId.toString(),
        String(savedConnection._id),
      ),
      (error: unknown) => error instanceof Error && 'code' in error &&
        (error as Error & { code: string }).code === 'WORKSPACE_PERMISSION_DENIED',
    );
    membershipRole = 'OWNER';

    const beforeDisconnect = snapshots.size;
    await socialService.disconnectSocialConnection(
      userId.toString(),
      workspaceId.toString(),
      String(savedConnection._id),
    );
    const disconnectedConnection = [...connections.values()][0];
    assert.equal(disconnectedConnection.status, 'DISCONNECTED');
    assert.equal('encryptedCredentials' in disconnectedConnection, false);
    assert.equal(snapshots.size, beforeDisconnect);
    assert.equal((await socialService.getWorkspaceSocialMetrics(
      userId.toString(),
      workspaceId.toString(),
      String(savedConnection._id),
    )).length, beforeDisconnect);
    assert.equal((await socialService.getWorkspaceSocialMediaItems(
      userId.toString(),
      workspaceId.toString(),
      String(savedConnection._id),
    )).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    for (const restoreMethod of restore.reverse()) restoreMethod();
  }
});
