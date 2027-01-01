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
  assert.match(panel, /params\.get\('workspaceId'\)/);
  assert.match(panel, /setWorkspaceId\(callbackWorkspaceId\)/);
  assert.match(websitesPage, /callbackParams\.set\('workspaceId', workspaceId\)/);
  assert.match(websitesPage, /callbackParams\.set\('facebook', facebookResult\)/);
  assert.match(dashboard, /function FacebookInsights/);
  assert.match(metricMap, /page_total_media_view_unique/);
});
