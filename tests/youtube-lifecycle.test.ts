import assert from 'node:assert/strict';
import test from 'node:test';

process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/tmtr20-test';
process.env.JWT_ACCESS_SECRET ??= 'test-access-secret-that-is-at-least-32-characters';
process.env.JWT_REFRESH_SECRET ??= 'test-refresh-secret-that-is-at-least-32-characters';
process.env.YOUTUBE_CLIENT_ID ??= 'test-youtube-client-id';
process.env.YOUTUBE_CLIENT_SECRET ??= 'test-youtube-client-secret';
process.env.YOUTUBE_OAUTH_CALLBACK_URL ??=
  'https://tmtr20-web-tracker.onrender.com/api/social/oauth/youtube/callback';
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

test('YouTube frontend keeps the saved provider status and selects the callback workspace', async () => {
  const { readFile } = await import('node:fs/promises');
  const panel = await readFile(new URL('../../frontend/components/marketing-integrations-panel.tsx', import.meta.url), 'utf8');
  const websitesPage = await readFile(new URL('../../frontend/app/websites/page.tsx', import.meta.url), 'utf8');
  assert.match(panel, /connections\.filter\(\(connection\) => connection\.platform === provider\.id\)/);
  assert.match(panel, /params\.get\('workspaceId'\)/);
  assert.match(panel, /setWorkspaceId\(callbackWorkspaceId\)/);
  assert.match(websitesPage, /callbackParams\.set\('workspaceId', workspaceId\)/);
});
