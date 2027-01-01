import { Types } from 'mongoose';
import { AppError } from '../middleware/error-handler.js';
import { env } from '../config/env.js';
import { WorkspaceAuditModel } from '../models/workspace-audit.model.js';
import { WorkspaceMembershipModel } from '../models/workspace-membership.model.js';
import { SocialOAuthStateModel } from '../models/social-oauth-state.model.js';
import { SocialAccountConnectionModel } from '../models/social-account-connection.model.js';
import { SocialMetricSnapshotModel } from '../models/social-metric-snapshot.model.js';
import { SocialSyncRunModel } from '../models/social-sync-run.model.js';
import { InstagramAdapter } from './instagram-adapter.js';
import { YouTubeAdapter } from './youtube-adapter.js';
import { FacebookAdapter } from './facebook-adapter.js';
import { decryptSocialCredentials, encryptSocialCredentials } from '../utils/social-credentials.js';
import { hashToken } from '../utils/token.utils.js';
import { logger } from '../config/logger.js';
import type { SocialPlatform, SocialPlatformAdapter } from './social-integration.types.js';

const STATE_TTL_MS = 10 * 60 * 1000;
const instagramAdapter = new InstagramAdapter();
const youtubeAdapter = new YouTubeAdapter();
const facebookAdapter = new FacebookAdapter();

export async function listWorkspaceSocialConnections(userId: string, workspaceId: string) {
  await assertWorkspaceReadAccess(userId, workspaceId);
  const connections = await SocialAccountConnectionModel.find({ workspaceId: new Types.ObjectId(workspaceId) })
    .select('-encryptedCredentials')
    .sort({ createdAt: -1 })
    .lean();
  logger.info({
    workspaceId,
    connectionCount: connections.length,
    platforms: [...new Set(connections.map((connection) => connection.platform))],
  }, 'Workspace social connections retrieved');
  return connections;
}

export async function initiateInstagramConnection(userId: string, workspaceId: string) {
  requireInstagramConfiguration();
  await assertWorkspaceManagementAccess(userId, workspaceId);
  const authorization = await instagramAdapter.createAuthorizationUrl(workspaceId, userId);
  await SocialOAuthStateModel.create({
    stateHash: hashToken(authorization.state),
    workspaceId: new Types.ObjectId(workspaceId),
    userId: new Types.ObjectId(userId),
    platform: 'instagram' as const,
    expiresAt: new Date(Date.now() + STATE_TTL_MS),
  });
  return { authorizationUrl: authorization.url };
}

export async function initiateYouTubeConnection(userId: string, workspaceId: string) {
  requireYouTubeConfiguration();
  await assertWorkspaceManagementAccess(userId, workspaceId);
  const authorization = await youtubeAdapter.createAuthorizationUrl(workspaceId, userId);
  await SocialOAuthStateModel.create({
    stateHash: hashToken(authorization.state),
    workspaceId: new Types.ObjectId(workspaceId),
    userId: new Types.ObjectId(userId),
    platform: 'youtube',
    expiresAt: new Date(Date.now() + STATE_TTL_MS),
  });
  logger.info({ workspaceId, userId, platform: 'youtube' }, 'YouTube OAuth state created');
  return { authorizationUrl: authorization.url };
}

export async function initiateFacebookConnection(userId: string, workspaceId: string) {
  requireFacebookConfiguration();
  await assertWorkspaceManagementAccess(userId, workspaceId);
  const authorization = await facebookAdapter.createAuthorizationUrl(workspaceId, userId);
  await SocialOAuthStateModel.create({
    stateHash: hashToken(authorization.state),
    workspaceId: new Types.ObjectId(workspaceId),
    userId: new Types.ObjectId(userId),
    platform: 'facebook',
    expiresAt: new Date(Date.now() + STATE_TTL_MS),
  });
  logger.info({ platform: 'facebook', stage: 'oauth_state_created' }, 'Facebook OAuth state created');
  return { authorizationUrl: authorization.url };
}

export async function handleInstagramCallback(state: string, code?: string, providerError?: string) {
  const stateHash = hashToken(state);
  const now = new Date();
  const stateRecord = await SocialOAuthStateModel.findOneAndUpdate(
    {
      stateHash,
      platform: 'instagram' as const,
      expiresAt: { $gt: now },
      consumedAt: { $exists: false },
    },
    { $set: { consumedAt: now } },
    { new: true },
  );
  if (!stateRecord) throw new AppError(400, 'INVALID_OAUTH_STATE', 'OAuth state is invalid or expired');
  if (providerError) {
    await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_FAILED', {
      platform: 'instagram',
      safeErrorCode: providerError,
    });
    throw new AppError(400, 'INSTAGRAM_AUTHORIZATION_FAILED', 'Instagram authorization was not completed');
  }
  if (!code) throw new AppError(400, 'INSTAGRAM_AUTHORIZATION_FAILED', 'Instagram did not return an authorization code');

  await assertWorkspaceManagementAccess(stateRecord.userId.toString(), stateRecord.workspaceId.toString());
  try {
    const credentials = await instagramAdapter.exchangeCode(code);
    const profile = await instagramAdapter.identifyAccount(credentials);
    const accountType = (profile.accountType ?? '').toUpperCase();
    if (accountType === 'PERSONAL') {
      throw new AppError(400, 'INSTAGRAM_PERSONAL_ACCOUNT', 'A professional Instagram account is required');
    }
    if (accountType && accountType !== 'BUSINESS' && accountType !== 'CREATOR') {
      throw new AppError(400, 'INSTAGRAM_ACCOUNT_TYPE_UNVERIFIED', 'The Instagram account type could not be verified');
    }
    const expiresAt = credentials.expiresAt;
    const connection = await SocialAccountConnectionModel.findOneAndUpdate(
      {
        workspaceId: stateRecord.workspaceId,
        platform: 'instagram',
        platformAccountId: profile.platformAccountId,
      },
      {
        $set: {
          workspaceId: stateRecord.workspaceId,
          platform: 'instagram',
          platformAccountId: profile.platformAccountId,
          accountName: profile.accountName,
          username: profile.username,
          accountType: profile.accountType,
          profileImageUrl: profile.profileImageUrl,
          encryptedCredentials: encryptSocialCredentials({
            accessToken: credentials.accessToken,
            ...(credentials.refreshToken ? { refreshToken: credentials.refreshToken } : {}),
            ...(expiresAt ? { expiresAt } : {}),
          }),
          credentialsKeyVersion: 1,
          grantedPermissions: credentials.grantedPermissions ?? [],
          requestedPermissions: ['instagram_business_basic', 'instagram_business_manage_insights'],
          verifiedPermissions: credentials.grantedPermissions ?? [],
          status: 'CONNECTED',
          accessTokenExpiresAt: expiresAt,
          lastConnectedAt: now,
          tokenIssuedAt: now,
          tokenRefreshedAt: now,
        },
        $unset: { disconnectedAt: '', lastSafeErrorCode: '' },
      },
      { upsert: true, new: true },
    );
    await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_CONNECTED', {
      platform: 'instagram',
      connectionId: connection._id.toString(),
    });
    await runSocialSync(stateRecord.workspaceId.toString(), connection._id.toString(), stateRecord.userId.toString());
    return connection;
  } catch (error) {
    await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_FAILED', {
      platform: 'instagram',
      safeErrorCode: normalizeSafeError(error),
    });
    throw new AppError(502, 'INSTAGRAM_CONNECTION_FAILED', 'Instagram connection could not be completed');
  }
}

export async function handleYouTubeCallback(state: string, code?: string, providerError?: string) {
  const stateRecord = await consumeOAuthState(state, 'youtube');
  const workspaceId = stateRecord.workspaceId.toString();
  const userId = stateRecord.userId.toString();
  logger.info({ workspaceId, userId, platform: 'youtube' }, 'YouTube OAuth state validated');
  await assertWorkspaceManagementAccess(stateRecord.userId.toString(), stateRecord.workspaceId.toString());
  if (providerError) {
    logger.warn({
      workspaceId,
      safeErrorCode: providerError === 'access_denied' ? 'GOOGLE_ACCESS_DENIED' : 'YOUTUBE_AUTHORIZATION_FAILED',
    }, 'Google authorization returned an error');
    await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_FAILED', {
      platform: 'youtube',
      safeErrorCode: providerError === 'access_denied' ? 'GOOGLE_ACCESS_DENIED' : 'YOUTUBE_AUTHORIZATION_FAILED',
    });
    throw new AppError(400, 'YOUTUBE_AUTHORIZATION_FAILED', 'YouTube authorization was not completed');
  }
  if (!code) {
    await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_FAILED', {
      platform: 'youtube',
      safeErrorCode: 'YOUTUBE_AUTHORIZATION_CODE_MISSING',
    });
    throw new AppError(400, 'YOUTUBE_AUTHORIZATION_FAILED', 'Google did not return an authorization code');
  }

  let callbackStage = 'token_exchange';
  try {
    const credentials = await youtubeAdapter.exchangeCode(code);
    logger.info({ workspaceId, platform: 'youtube' }, 'YouTube OAuth token exchange succeeded');
    callbackStage = 'channel_discovery';
    const profile = await youtubeAdapter.identifyAccount(credentials);
    logger.info({
      workspaceId,
      platform: 'youtube',
      platformAccountId: profile.platformAccountId,
    }, 'YouTube channel identity verified');
    callbackStage = 'connection_lookup';
    const existing = await SocialAccountConnectionModel.findOne({
      workspaceId: stateRecord.workspaceId,
      platform: 'youtube',
      platformAccountId: profile.platformAccountId,
    }).select('+encryptedCredentials');
    callbackStage = 'credential_decryption';
    const previousCredentials = existing?.encryptedCredentials
      ? decryptSocialCredentials(existing.encryptedCredentials)
      : undefined;
    const refreshToken = credentials.refreshToken ?? previousCredentials?.refreshToken;
    if (!refreshToken) throw new AppError(400, 'YOUTUBE_REFRESH_TOKEN_MISSING', 'Google did not provide offline access; reconnect and approve access');
    const now = new Date();
    callbackStage = 'credential_encryption';
    const encryptedCredentials = encryptSocialCredentials({
      accessToken: credentials.accessToken,
      refreshToken,
      ...(credentials.expiresAt ? { expiresAt: credentials.expiresAt } : {}),
    });
    callbackStage = 'connection_upsert';
    const connection = await SocialAccountConnectionModel.findOneAndUpdate(
      {
        workspaceId: stateRecord.workspaceId,
        platform: 'youtube',
        platformAccountId: profile.platformAccountId,
      },
      {
        $set: {
          workspaceId: stateRecord.workspaceId,
          platform: 'youtube',
          platformAccountId: profile.platformAccountId,
          accountName: profile.accountName,
          username: profile.username,
          accountType: profile.accountType,
          profileImageUrl: profile.profileImageUrl,
          encryptedCredentials,
          credentialsKeyVersion: 1,
          grantedPermissions: credentials.grantedPermissions ?? [],
          requestedPermissions: [
            'https://www.googleapis.com/auth/youtube.readonly',
            'https://www.googleapis.com/auth/yt-analytics.readonly',
          ],
          verifiedPermissions: credentials.grantedPermissions ?? [],
          status: 'CONNECTED',
          accessTokenExpiresAt: credentials.expiresAt,
          lastConnectedAt: now,
          tokenIssuedAt: now,
          tokenRefreshedAt: now,
        },
        $unset: { disconnectedAt: '', lastSafeErrorCode: '' },
      },
      { upsert: true, new: true },
    );
    logger.info({
      workspaceId,
      connectionId: connection._id.toString(),
      platformAccountId: profile.platformAccountId,
      updatedExisting: Boolean(existing),
    }, 'YouTube connection persisted');
    callbackStage = 'initial_sync';
    await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_CONNECTED', {
      platform: 'youtube',
      connectionId: connection._id.toString(),
    });
    try {
      await runSocialSync(stateRecord.workspaceId.toString(), connection._id.toString(), stateRecord.userId.toString());
    } catch (error) {
      logger.warn({
        workspaceId,
        connectionId: connection._id.toString(),
        safeErrorCode: normalizeSafeError(error, 'youtube'),
      }, 'Initial YouTube analytics sync failed; connection remains available');
    }
    return connection;
  } catch (error) {
    const safeErrorCode = normalizeSafeError(error, 'youtube');
    logger.error({
      workspaceId,
      stage: callbackStage,
      safeErrorCode,
      ...safePersistenceErrorDetails(error),
    }, 'YouTube callback processing failed');
    await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_FAILED', {
      platform: 'youtube',
      stage: callbackStage,
      safeErrorCode,
    });
    if (error instanceof AppError) throw error;
    throw new AppError(502, safeErrorCode, youtubeErrorMessage(safeErrorCode));
  }
}

export async function handleFacebookCallback(state: string, code?: string, authorizationError?: string) {
  const stateRecord = await consumeOAuthState(state, 'facebook');
  const workspaceId = stateRecord.workspaceId.toString();
  const userId = stateRecord.userId.toString();
  let callbackStage = 'workspace_permission_check';
  try {
    await assertWorkspaceManagementAccess(userId, workspaceId);
    if (authorizationError) {
      throw new AppError(400, 'FACEBOOK_AUTHORIZATION_FAILED', 'Facebook authorization was not completed');
    }
    if (!code) {
      throw new AppError(400, 'FACEBOOK_AUTHORIZATION_FAILED', 'Facebook did not return an authorization code');
    }

    callbackStage = 'token_exchange_and_identity_validation';
    const userCredentials = await facebookAdapter.exchangeCode(code);
    logger.info({
      platform: 'facebook',
      stage: callbackStage,
      permissionsVerified: userCredentials.grantedPermissions?.length ?? 0,
    }, 'Facebook user authorization verified');

    callbackStage = 'page_discovery';
    const pages = await facebookAdapter.listEligiblePages(userCredentials);
    if (pages.length === 0) {
      throw new AppError(
        400,
        'FACEBOOK_NO_ANALYZABLE_PAGES',
        'No Facebook Page with the required ANALYZE task is available',
      );
    }
    logger.info({
      platform: 'facebook',
      stage: callbackStage,
      eligiblePageCount: pages.length,
    }, 'Facebook Page discovery completed');

    let persistedPageCount = 0;
    let persistenceFailureCount = 0;
    for (const page of pages) {
      try {
        callbackStage = 'page_identity_validation';
        const pageCredentials = {
          accessToken: page.accessToken,
          grantedPermissions: userCredentials.grantedPermissions ?? [],
          ...(page.expiresAt ? { expiresAt: page.expiresAt } : {}),
        };
        const profile = await facebookAdapter.identifyAccount(pageCredentials);
        if (profile.platformAccountId !== page.id) {
          throw providerError('FACEBOOK_PAGE_IDENTITY_MISMATCH');
        }

        callbackStage = 'connection_persistence';
        const now = new Date();
        const encryptedCredentials = encryptSocialCredentials({
          accessToken: page.accessToken,
          ...(page.expiresAt ? { expiresAt: page.expiresAt } : {}),
        });
        const filter = {
          workspaceId: stateRecord.workspaceId,
          platform: 'facebook' as const,
          platformAccountId: page.id,
        };
        const update = {
          $set: {
            ...filter,
            accountName: profile.accountName ?? page.name,
            accountType: 'PAGE',
            accountCategory: profile.accountCategory ?? page.category,
            profileImageUrl: profile.profileImageUrl ?? page.profileImageUrl,
            encryptedCredentials,
            credentialsKeyVersion: 1,
            grantedPermissions: userCredentials.grantedPermissions ?? [],
            requestedPermissions: ['pages_show_list', 'pages_read_engagement', 'read_insights'],
            verifiedPermissions: userCredentials.grantedPermissions ?? [],
            status: 'CONNECTED' as const,
            accessTokenExpiresAt: page.expiresAt,
            lastConnectedAt: now,
            tokenIssuedAt: now,
          },
          $unset: { disconnectedAt: '', lastSafeErrorCode: '' },
        };
        const existing = await SocialAccountConnectionModel.findOne(filter).select('_id').lean();
        let connection;
        try {
          connection = await SocialAccountConnectionModel.findOneAndUpdate(filter, update, {
            upsert: true,
            new: true,
          });
        } catch (error) {
          if (!isDuplicateKeyError(error)) throw error;
          connection = await SocialAccountConnectionModel.findOneAndUpdate(filter, update, { new: true });
          if (!connection) throw error;
        }
        persistedPageCount += 1;
        logger.info({
          platform: 'facebook',
          stage: callbackStage,
          updatedExisting: Boolean(existing),
        }, 'Facebook Page connection persisted');
        await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_CONNECTED', {
          platform: 'facebook',
          connectionId: connection._id.toString(),
        });

        callbackStage = 'initial_sync';
        try {
          await runSocialSync(workspaceId, connection._id.toString(), userId);
        } catch (error) {
          logger.warn({
            platform: 'facebook',
            stage: callbackStage,
            safeErrorCode: normalizeSafeError(error, 'facebook'),
          }, 'Initial Facebook Page sync failed; connection remains available');
        }
      } catch (error) {
        if (callbackStage === 'connection_persistence') persistenceFailureCount += 1;
        logger.error({
          platform: 'facebook',
          stage: callbackStage,
          safeErrorCode: normalizeSafeError(error, 'facebook'),
          ...safePersistenceErrorDetails(error),
        }, 'Facebook Page connection could not be completed');
      }
    }

    if (persistedPageCount === 0) {
      const errorCode = persistenceFailureCount > 0
        ? 'FACEBOOK_CONNECTION_PERSIST_FAILED'
        : 'FACEBOOK_PAGE_VALIDATION_FAILED';
      throw new AppError(502, errorCode, 'Facebook Page connections could not be completed');
    }
    logger.info({
      platform: 'facebook',
      stage: 'connection_persistence',
      persistedPageCount,
    }, 'Facebook Pages connected to workspace');
    return { workspaceId, connectedPageCount: persistedPageCount };
  } catch (error) {
    logger.warn({
      platform: 'facebook',
      stage: callbackStage,
      safeErrorCode: normalizeSafeError(error, 'facebook'),
      ...safePersistenceErrorDetails(error),
    }, 'Facebook OAuth callback did not complete');
    if (error instanceof Error) {
      Object.assign(error, { workspaceId });
    }
    throw error;
  }
}

export async function syncSocialConnection(userId: string, workspaceId: string, connectionId: string) {
  await assertWorkspaceManagementAccess(userId, workspaceId);
  const connection = await SocialAccountConnectionModel.findOne({
    _id: connectionId,
    workspaceId: new Types.ObjectId(workspaceId),
  }).select('+encryptedCredentials');
  if (!connection) throw new AppError(404, 'SOCIAL_CONNECTION_NOT_FOUND', 'Social connection not found');
  await runSocialSync(workspaceId, connection._id.toString(), userId);
  return { queued: true };
}

export async function disconnectSocialConnection(userId: string, workspaceId: string, connectionId: string) {
  await assertWorkspaceManagementAccess(userId, workspaceId);
  const connection = await SocialAccountConnectionModel.findOne({
    _id: connectionId,
    workspaceId: new Types.ObjectId(workspaceId),
  }).select('+encryptedCredentials');
  if (!connection) throw new AppError(404, 'SOCIAL_CONNECTION_NOT_FOUND', 'Social connection not found');

  if (connection.status !== 'DISCONNECTED' && connection.encryptedCredentials) {
    try {
      const credentials = decryptSocialCredentials(connection.encryptedCredentials);
      await getAdapter(connection.platform).revoke(credentials);
    } catch (error) {
      await auditWorkspace(connection.workspaceId, new Types.ObjectId(userId), 'SOCIAL_DISCONNECTED', {
        platform: connection.platform,
        connectionId: connection._id.toString(),
        revokeError: normalizeSafeError(error, connection.platform),
      });
    }
  }
  await SocialAccountConnectionModel.updateOne(
    { _id: connection._id, workspaceId: connection.workspaceId },
    {
      $set: {
        status: 'DISCONNECTED',
        disconnectedAt: new Date(),
      },
      $unset: { encryptedCredentials: '' },
    },
  );
  await auditWorkspace(connection.workspaceId, new Types.ObjectId(userId), 'SOCIAL_DISCONNECTED', {
    platform: connection.platform,
    connectionId: connection._id.toString(),
  });
}

export async function getWorkspaceSocialMetrics(userId: string, workspaceId: string, connectionId: string) {
  await assertWorkspaceReadAccess(userId, workspaceId);
  const connection = await SocialAccountConnectionModel.findOne({
    _id: connectionId,
    workspaceId: new Types.ObjectId(workspaceId),
  }).lean();
  if (!connection) throw new AppError(404, 'SOCIAL_CONNECTION_NOT_FOUND', 'Social connection not found');
  return SocialMetricSnapshotModel.find({
    workspaceId: new Types.ObjectId(workspaceId),
    connectionId: connection._id,
  }).sort({ capturedAt: -1 }).lean();
}

async function runSocialSync(workspaceId: string, connectionId: string, actorUserId: string) {
  const connection = await SocialAccountConnectionModel.findById(connectionId).select('+encryptedCredentials');
  if (!connection || connection.workspaceId.toString() !== workspaceId) {
    throw new AppError(404, 'SOCIAL_CONNECTION_NOT_FOUND', 'Social connection not found');
  }
  const platform = connection.platform;
  const adapter = getAdapter(platform);
  if ((platform === 'youtube' || platform === 'facebook') && connection.status !== 'CONNECTED') {
    const code = platform === 'youtube' ? 'YOUTUBE_REAUTH_REQUIRED' : 'FACEBOOK_REAUTH_REQUIRED';
    throw new AppError(409, code, `Reconnect ${platform === 'youtube' ? 'YouTube' : 'Facebook'} before syncing`);
  }
  const activeRun = await SocialSyncRunModel.findOne({
    connectionId: connection._id,
    status: 'RUNNING',
  }).sort({ startedAt: -1 }).lean();
  if (activeRun && activeRun.startedAt.getTime() > Date.now() - 10 * 60 * 1000) {
    throw new AppError(409, 'SOCIAL_SYNC_ALREADY_RUNNING', 'A social sync is already running');
  }
  if (activeRun) {
    await SocialSyncRunModel.updateOne(
      { _id: activeRun._id, status: 'RUNNING' },
      { $set: { status: 'FAILED', completedAt: new Date(), safeErrorCode: 'SYNC_STALE_TIMEOUT' } },
    );
  }
  const run = await SocialSyncRunModel.create({
    workspaceId: connection.workspaceId,
    connectionId: connection._id,
    platform,
    status: 'RUNNING',
    startedAt: new Date(),
    metricsFetched: 0,
  });
  logger.info({
    workspaceId,
    connectionId: connection._id.toString(),
    platform,
    syncRunId: run._id.toString(),
  }, 'Social metric sync started');
  try {
    let credentials = decryptSocialCredentials(connection.encryptedCredentials);
    logger.info({
      workspaceId,
      connectionId: connection._id.toString(),
      platform,
    }, 'Social credentials decrypted');
    if (credentials.expiresAt && new Date(credentials.expiresAt) <= new Date(Date.now() + 5 * 60 * 1000)) {
      const expiresAt = new Date(credentials.expiresAt);
      if (platform === 'youtube') {
        if (!credentials.refreshToken) throw providerError('YOUTUBE_REAUTH_REQUIRED');
        credentials = await youtubeAdapter.refreshCredentials(credentials);
        await SocialAccountConnectionModel.updateOne(
          { _id: connection._id },
          {
            $set: {
              encryptedCredentials: encryptSocialCredentials(credentials),
              accessTokenExpiresAt: credentials.expiresAt,
              tokenRefreshedAt: new Date(),
            },
          },
        );
        logger.info({ workspaceId, connectionId: connection._id.toString() }, 'YouTube access token refreshed');
      } else if (platform === 'instagram') {
        if (expiresAt <= new Date()) {
          await SocialAccountConnectionModel.updateOne(
            { _id: connection._id },
            { $set: { status: 'REAUTH_REQUIRED', lastSafeErrorCode: 'TOKEN_EXPIRED' } },
          );
          throw new Error('Instagram token is expired and requires reauthorization');
        }
        const issuedAt = connection.tokenRefreshedAt ?? connection.tokenIssuedAt;
        if (!issuedAt || issuedAt.getTime() > Date.now() - 24 * 60 * 60 * 1000) {
          throw new Error('Instagram token is not eligible for refresh yet');
        }
        credentials = await adapter.refreshCredentials(credentials);
        await SocialAccountConnectionModel.updateOne(
          { _id: connection._id },
          {
            $set: {
              encryptedCredentials: encryptSocialCredentials({
                accessToken: credentials.accessToken,
                ...(credentials.refreshToken ? { refreshToken: credentials.refreshToken } : {}),
                ...(credentials.expiresAt ? { expiresAt: credentials.expiresAt } : {}),
              }),
              accessTokenExpiresAt: credentials.expiresAt,
              tokenRefreshedAt: new Date(),
            },
          },
        );
      } else {
        await SocialAccountConnectionModel.updateOne(
          { _id: connection._id },
          { $set: { status: 'REAUTH_REQUIRED', lastSafeErrorCode: 'FACEBOOK_REAUTH_REQUIRED' } },
        );
        throw providerError('FACEBOOK_REAUTH_REQUIRED');
      }
    }
    const profile = await adapter.identifyAccount(credentials);
    if (profile.platformAccountId !== connection.platformAccountId) {
      const changedCode = platform === 'youtube'
        ? 'YOUTUBE_CHANNEL_CHANGED'
        : platform === 'facebook' ? 'FACEBOOK_PAGE_CHANGED' : 'SOCIAL_ACCOUNT_CHANGED';
      throw providerError(changedCode);
    }
    logger.info({
      workspaceId,
      connectionId: connection._id.toString(),
      platform,
      ...(platform === 'facebook' ? {} : { platformAccountId: profile.platformAccountId }),
    }, 'Social account identity verified for sync');
    const accountMetrics = await adapter.getAccountMetrics(credentials, profile.platformAccountId);
    logger.info({
      workspaceId,
      connectionId: connection._id.toString(),
      platform,
      metricCount: accountMetrics.length,
    }, 'Social provider metrics retrieved');
    const metricRows = [...accountMetrics, ...(profile.publicMetrics ?? [])]
      .map((metric) => metricRow(connection, 'account', profile.platformAccountId, metric));
    if (adapter.getMedia && adapter.getMediaMetrics) {
      const media = await adapter.getMedia(credentials, profile.platformAccountId);
      for (const item of media) {
        let mediaMetrics: Awaited<ReturnType<NonNullable<typeof adapter.getMediaMetrics>>>;
        try {
          mediaMetrics = await adapter.getMediaMetrics(credentials, item.platformMediaId, item.mediaProductType);
        } catch {
          mediaMetrics = [];
        }
        metricRows.push(...mediaMetrics.map((metric) => metricRow(connection, 'media', item.platformMediaId, metric)));
      }
    }
    if (metricRows.length > 0) {
      await SocialMetricSnapshotModel.bulkWrite(
        metricRows.map((row) => ({
          updateOne: {
            filter: {
              connectionId: row.connectionId,
              scope: row.scope,
              scopeId: row.scopeId,
              metricName: row.metricName,
              periodStart: row.periodStart,
              periodEnd: row.periodEnd,
              providerMetricIdentifier: row.providerMetricIdentifier,
            },
            update: { $setOnInsert: row },
            upsert: true,
          },
        })),
        { ordered: false },
      );
    }
    logger.info({
      workspaceId,
      connectionId: connection._id.toString(),
      platform,
      snapshotCount: metricRows.length,
    }, 'Social metric snapshots persisted');
    await SocialAccountConnectionModel.updateOne(
      { _id: connection._id },
      {
        $set: {
          status: 'CONNECTED',
          lastSyncedAt: new Date(),
          accountName: profile.accountName,
          username: profile.username,
          accountType: profile.accountType,
          accountCategory: profile.accountCategory,
          profileImageUrl: profile.profileImageUrl,
        },
        $unset: { lastSafeErrorCode: '' },
      },
    );
    await SocialSyncRunModel.updateOne(
      { _id: run._id },
      { $set: { status: 'COMPLETED', completedAt: new Date(), metricsFetched: metricRows.length } },
    );
  } catch (error) {
    const safeErrorCode = normalizeSafeError(error, platform);
    const requiresReauthorization = platform === 'youtube'
      ? safeErrorCode === 'YOUTUBE_REAUTH_REQUIRED'
      : platform === 'facebook'
        ? safeErrorCode === 'FACEBOOK_REAUTH_REQUIRED' || safeErrorCode === 'FACEBOOK_PERMISSION_DENIED'
        : true;
    await SocialAccountConnectionModel.updateOne(
      { _id: connection._id },
      {
        $set: {
          status: requiresReauthorization
            ? 'REAUTH_REQUIRED'
            : platform === 'youtube' || platform === 'facebook' ? 'CONNECTED' : 'ERROR',
          lastSafeErrorCode: safeErrorCode,
        },
      },
    );
    logger.warn({
      workspaceId,
      connectionId: connection._id.toString(),
      platform,
      safeErrorCode,
      requiresReauthorization,
    }, 'Social metric sync failed');
    await SocialSyncRunModel.updateOne(
      { _id: run._id },
      { $set: { status: 'FAILED', completedAt: new Date(), safeErrorCode } },
    );
    await auditWorkspace(connection.workspaceId, new Types.ObjectId(actorUserId), 'SOCIAL_SYNC_FAILED', {
      platform,
      connectionId: connection._id.toString(),
      safeErrorCode,
    });
    throw error;
  }
}

function metricRow(
  connection: { workspaceId: Types.ObjectId; _id: Types.ObjectId; platform: SocialPlatform },
  scope: 'account' | 'media',
  scopeId: string,
  metric: { name: string; value: number; unit?: string; periodStart?: Date; periodEnd?: Date; granularity?: string; providerIdentifier: string },
) {
  const capturedAt = new Date();
  const currentDayStart = new Date(Date.UTC(
    capturedAt.getUTCFullYear(),
    capturedAt.getUTCMonth(),
    capturedAt.getUTCDate(),
  ));
  const isCurrentStatistic = metric.granularity === 'current_public_statistic';
  return {
    workspaceId: connection.workspaceId,
    connectionId: connection._id,
    platform: connection.platform,
    scope,
    scopeId,
    metricName: metric.name,
    metricValue: metric.value,
    metricUnit: metric.unit,
    periodStart: metric.periodStart ?? (isCurrentStatistic ? currentDayStart : undefined),
    periodEnd: metric.periodEnd ?? (isCurrentStatistic
      ? new Date(currentDayStart.getTime() + 24 * 60 * 60 * 1000 - 1)
      : undefined),
    granularity: metric.granularity,
    capturedAt,
    providerMetricIdentifier: metric.providerIdentifier,
  };
}

async function assertWorkspaceManagementAccess(userId: string, workspaceId: string) {
  const membership = await WorkspaceMembershipModel.findOne({
    workspaceId: new Types.ObjectId(workspaceId),
    userId: new Types.ObjectId(userId),
    status: 'ACTIVE',
    role: { $in: ['OWNER', 'ADMIN'] },
  }).lean();
  if (!membership) throw new AppError(403, 'WORKSPACE_PERMISSION_DENIED', 'Workspace permission denied');
}

async function assertWorkspaceReadAccess(userId: string, workspaceId: string) {
  const membership = await WorkspaceMembershipModel.findOne({
    workspaceId: new Types.ObjectId(workspaceId),
    userId: new Types.ObjectId(userId),
    status: 'ACTIVE',
    role: { $in: ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'] },
  }).lean();
  if (!membership) throw new AppError(403, 'WORKSPACE_PERMISSION_DENIED', 'Workspace permission denied');
}

async function auditWorkspace(
  workspaceId: Types.ObjectId,
  actorUserId: Types.ObjectId,
  action: string,
  details: Record<string, unknown>,
) {
  await WorkspaceAuditModel.create({
    workspaceId,
    actorUserId,
    action,
    details,
  });
}

function requireInstagramConfiguration() {
  if (
    !env.INSTAGRAM_APP_ID ||
    !env.INSTAGRAM_APP_SECRET ||
    !env.INSTAGRAM_OAUTH_CALLBACK_URL ||
    !env.SOCIAL_TOKEN_ENCRYPTION_KEY
  ) {
    throw new AppError(503, 'INSTAGRAM_CONFIGURATION_MISSING', 'Instagram integration is not configured');
  }
}

function requireYouTubeConfiguration() {
  if (
    !env.YOUTUBE_CLIENT_ID ||
    !env.YOUTUBE_CLIENT_SECRET ||
    !env.YOUTUBE_OAUTH_CALLBACK_URL ||
    !env.SOCIAL_TOKEN_ENCRYPTION_KEY
  ) {
    throw new AppError(
      503,
      'YOUTUBE_CONFIGURATION_MISSING',
      'YouTube integration requires YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_OAUTH_CALLBACK_URL and SOCIAL_TOKEN_ENCRYPTION_KEY',
    );
  }
}

function requireFacebookConfiguration() {
  if (
    !env.FACEBOOK_APP_ID ||
    !env.FACEBOOK_APP_SECRET ||
    !env.FACEBOOK_OAUTH_CALLBACK_URL ||
    !env.SOCIAL_TOKEN_ENCRYPTION_KEY
  ) {
    throw new AppError(
      503,
      'FACEBOOK_CONFIGURATION_MISSING',
      'Facebook integration requires FACEBOOK_APP_ID, FACEBOOK_APP_SECRET, FACEBOOK_OAUTH_CALLBACK_URL and SOCIAL_TOKEN_ENCRYPTION_KEY',
    );
  }
}

async function consumeOAuthState(state: string, platform: SocialPlatform) {
  const stateHash = hashToken(state);
  const now = new Date();
  const stateRecord = await SocialOAuthStateModel.findOneAndUpdate(
    {
      stateHash,
      platform,
      expiresAt: { $gt: now },
      consumedAt: { $exists: false },
    },
    { $set: { consumedAt: now } },
    { new: true },
  );
  if (!stateRecord) throw new AppError(400, 'INVALID_OAUTH_STATE', 'OAuth state is invalid or expired');
  return stateRecord;
}

function getAdapter(platform: SocialPlatform): SocialPlatformAdapter {
  if (platform === 'youtube') return youtubeAdapter;
  if (platform === 'facebook') return facebookAdapter;
  return instagramAdapter;
}

function providerError(code: string): Error & { code: string } {
  const error = new Error('Social provider request failed') as Error & { code: string };
  error.name = 'SocialProviderError';
  error.code = code;
  return error;
}

function youtubeErrorMessage(code: string): string {
  switch (code) {
    case 'YOUTUBE_CONFIGURATION_MISSING':
      return 'YouTube integration is not configured on the backend';
    case 'YOUTUBE_CHANNEL_NOT_FOUND':
      return 'The Google account does not have an accessible YouTube channel';
    case 'YOUTUBE_CHANNEL_SELECTION_REQUIRED':
      return 'This Google account has multiple YouTube channels; connect an account with one accessible channel';
    case 'YOUTUBE_REFRESH_TOKEN_MISSING':
      return 'Google did not grant offline access; approve the requested access and try again';
    default:
      return 'YouTube connection could not be completed';
  }
}

function normalizeSafeError(error: unknown, platform: SocialPlatform = 'instagram'): string {
  if (platform === 'facebook' && error && typeof error === 'object' && 'code' in error) {
    const errorCode = String((error as { code?: unknown }).code ?? '');
    if (/^[A-Z0-9_]{1,100}$/.test(errorCode)) return errorCode;
  }
  const adapter = getAdapter(platform);
  const normalized = adapter.normalizeError(error).code;
  if (/^[A-Z0-9_]{1,100}$/.test(normalized)) return normalized;
  if (typeof error === 'object' && error && 'code' in error) {
    const code = String((error as { code?: unknown }).code ?? '');
    if (/^[A-Z0-9_]{1,100}$/.test(code)) return code;
  }
  if (platform === 'youtube') return 'YOUTUBE_API_ERROR';
  return platform === 'facebook' ? 'FACEBOOK_GRAPH_API_ERROR' : 'INSTAGRAM_API_ERROR';
}

function isDuplicateKeyError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error &&
    (error as { code?: unknown }).code === 11000);
}

function safePersistenceErrorDetails(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== 'object') return {};
  const details = error as {
    name?: unknown;
    code?: unknown;
    codeName?: unknown;
    errors?: Record<string, unknown>;
    keyPattern?: Record<string, unknown>;
  };
  const fields: Record<string, unknown> = {};
  const name = safeErrorLabel(details.name);
  const codeName = safeErrorLabel(details.codeName);
  const code = typeof details.code === 'number' && Number.isFinite(details.code)
    ? details.code
    : safeErrorLabel(details.code);
  if (name) fields.errorName = name;
  if (code !== undefined) fields.errorCode = code;
  if (codeName) fields.errorCodeName = codeName;
  if (details.errors && typeof details.errors === 'object') {
    fields.validationFields = Object.keys(details.errors)
      .filter((field) => /^[A-Za-z0-9_.-]{1,100}$/.test(field))
      .slice(0, 20);
  }
  if (details.keyPattern && typeof details.keyPattern === 'object') {
    fields.duplicateKeyFields = Object.keys(details.keyPattern)
      .filter((field) => /^[A-Za-z0-9_.-]{1,100}$/.test(field))
      .slice(0, 20);
  }
  return fields;
}

function safeErrorLabel(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(value)
    ? value
    : undefined;
}
