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
import { decryptSocialCredentials, encryptSocialCredentials } from '../utils/social-credentials.js';
import { hashToken } from '../utils/token.utils.js';
import type { SocialPlatformAdapter } from './social-integration.types.js';

const STATE_TTL_MS = 10 * 60 * 1000;
const instagramAdapter = new InstagramAdapter();

export async function listWorkspaceSocialConnections(userId: string, workspaceId: string) {
  await assertWorkspaceReadAccess(userId, workspaceId);
  return SocialAccountConnectionModel.find({ workspaceId: new Types.ObjectId(workspaceId) })
    .select('-encryptedCredentials')
    .sort({ createdAt: -1 })
    .lean();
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

export async function syncInstagramConnection(userId: string, workspaceId: string, connectionId: string) {
  await assertWorkspaceManagementAccess(userId, workspaceId);
  const connection = await SocialAccountConnectionModel.findOne({
    _id: connectionId,
    workspaceId: new Types.ObjectId(workspaceId),
    platform: 'instagram',
  }).select('+encryptedCredentials');
  if (!connection) throw new AppError(404, 'SOCIAL_CONNECTION_NOT_FOUND', 'Social connection not found');
  await runSocialSync(workspaceId, connection._id.toString(), userId);
  return { queued: true };
}

export async function disconnectInstagramConnection(userId: string, workspaceId: string, connectionId: string) {
  await assertWorkspaceManagementAccess(userId, workspaceId);
  const connection = await SocialAccountConnectionModel.findOne({
    _id: connectionId,
    workspaceId: new Types.ObjectId(workspaceId),
    platform: 'instagram',
  }).select('+encryptedCredentials');
  if (!connection) throw new AppError(404, 'SOCIAL_CONNECTION_NOT_FOUND', 'Social connection not found');

  try {
    const credentials = decryptSocialCredentials(connection.encryptedCredentials);
    await instagramAdapter.revoke(credentials);
  } catch (error) {
    await auditWorkspace(connection.workspaceId, new Types.ObjectId(userId), 'SOCIAL_DISCONNECTED', {
      platform: 'instagram',
      connectionId: connection._id.toString(),
      revokeError: normalizeSafeError(error),
    });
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
    platform: 'instagram',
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
    platform: 'instagram' as const,
    status: 'RUNNING',
    startedAt: new Date(),
    metricsFetched: 0,
  });
  try {
    let credentials = decryptSocialCredentials(connection.encryptedCredentials);
    if (credentials.expiresAt && new Date(credentials.expiresAt) <= new Date(Date.now() + 5 * 60 * 1000)) {
      const expiresAt = new Date(credentials.expiresAt);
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
      credentials = await instagramAdapter.refreshCredentials(credentials);
      const refreshedGrantedPermissions = credentials.grantedPermissions ?? [];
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
    }
    const profile = await instagramAdapter.identifyAccount(credentials);
    const accountMetrics = await instagramAdapter.getAccountMetrics(credentials, profile.platformAccountId);
    const media = await instagramAdapter.getMedia(credentials, profile.platformAccountId);
    const metricRows = accountMetrics.map((metric) => metricRow(connection, 'account', profile.platformAccountId, metric));
    for (const item of media) {
      let mediaMetrics: Awaited<ReturnType<typeof instagramAdapter.getMediaMetrics>>;
      try {
        mediaMetrics = await instagramAdapter.getMediaMetrics(
          credentials,
          item.platformMediaId,
          item.mediaProductType,
        );
      } catch {
        mediaMetrics = [];
      }
      metricRows.push(...mediaMetrics.map((metric) => metricRow(connection, 'media', item.platformMediaId, metric)));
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
    await SocialAccountConnectionModel.updateOne(
      { _id: connection._id },
      {
        $set: { status: 'CONNECTED', lastSyncedAt: new Date() },
        $unset: { lastSafeErrorCode: '' },
      },
    );
    await SocialSyncRunModel.updateOne(
      { _id: run._id },
      { $set: { status: 'COMPLETED', completedAt: new Date(), metricsFetched: metricRows.length } },
    );
  } catch (error) {
    const safeErrorCode = normalizeSafeError(error);
    await SocialAccountConnectionModel.updateOne(
      { _id: connection._id },
      { $set: { status: 'REAUTH_REQUIRED', lastSafeErrorCode: safeErrorCode } },
    );
    await SocialSyncRunModel.updateOne(
      { _id: run._id },
      { $set: { status: 'FAILED', completedAt: new Date(), safeErrorCode } },
    );
    await auditWorkspace(connection.workspaceId, new Types.ObjectId(actorUserId), 'SOCIAL_SYNC_FAILED', {
      platform: 'instagram',
      connectionId: connection._id.toString(),
      safeErrorCode,
    });
    throw error;
  }
}

function metricRow(
  connection: { workspaceId: Types.ObjectId; _id: Types.ObjectId },
  scope: 'account' | 'media',
  scopeId: string,
  metric: { name: string; value: number; unit?: string; periodStart?: Date; periodEnd?: Date; granularity?: string; providerIdentifier: string },
) {
  const capturedAt = new Date();
  return {
    workspaceId: connection.workspaceId,
    connectionId: connection._id,
    platform: 'instagram' as const,
    scope,
    scopeId,
    metricName: metric.name,
    metricValue: metric.value,
    metricUnit: metric.unit,
    periodStart: metric.periodStart,
    periodEnd: metric.periodEnd,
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

function normalizeSafeError(error: unknown): string {
  if (typeof error === 'object' && error && 'code' in error) {
    const code = String((error as { code?: unknown }).code ?? '');
    if (/^[A-Z0-9_]{1,100}$/.test(code)) return code;
  }
  return 'INSTAGRAM_API_ERROR';
}
