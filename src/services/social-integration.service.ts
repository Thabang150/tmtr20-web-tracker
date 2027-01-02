import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError } from '../middleware/error-handler.js';
import { env } from '../config/env.js';
import { WorkspaceAuditModel } from '../models/workspace-audit.model.js';
import { WorkspaceMembershipModel } from '../models/workspace-membership.model.js';
import { SocialOAuthStateModel } from '../models/social-oauth-state.model.js';
import { SocialAccountConnectionModel } from '../models/social-account-connection.model.js';
import { SocialMetricSnapshotModel } from '../models/social-metric-snapshot.model.js';
import { SocialMediaItemModel } from '../models/social-media-item.model.js';
import { SocialSyncRunModel } from '../models/social-sync-run.model.js';
import { LinkedInOrganizationModel } from '../models/linkedin-organization.model.js';
import { LinkedInOrganizationProfileModel } from '../models/linkedin-organization-profile.model.js';
import { InstagramAdapter } from './instagram-adapter.js';
import { YouTubeAdapter } from './youtube-adapter.js';
import { FacebookAdapter } from './facebook-adapter.js';
import { TikTokAdapter, TIKTOK_REQUESTED_SCOPES } from './tiktok-adapter.js';
import { getRequestedScopes, LinkedInAdapter, requireLinkedInConfiguration } from './linkedin-adapter.js';
import { decryptSocialCredentials, encryptSocialCredentials } from '../utils/social-credentials.js';
import { hashToken } from '../utils/token.utils.js';
import { logger } from '../config/logger.js';
import type {
  SocialAccountProfile,
  SocialCredentials,
  SocialMediaItem,
  SocialMetric,
  SocialPlatform,
  SocialPlatformAdapter,
} from './social-integration.types.js';

const STATE_TTL_MS = 10 * 60 * 1000;
const LINKEDIN_ORGANIZATION_PROFILE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LINKEDIN_MEMBER_ANALYTICS_TTL_MS = 48 * 60 * 60 * 1000;
const LINKEDIN_ORGANIZATION_ANALYTICS_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const instagramAdapter = new InstagramAdapter();
const youtubeAdapter = new YouTubeAdapter();
const facebookAdapter = new FacebookAdapter();
const tiktokAdapter = new TikTokAdapter();
const linkedinAdapter = new LinkedInAdapter();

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

export async function initiateTikTokConnection(userId: string, workspaceId: string) {
  requireTikTokConfiguration();
  await assertWorkspaceManagementAccess(userId, workspaceId);
  const authorization = await tiktokAdapter.createAuthorizationUrl(workspaceId, userId);
  await SocialOAuthStateModel.create({
    stateHash: hashToken(authorization.state),
    workspaceId: new Types.ObjectId(workspaceId),
    userId: new Types.ObjectId(userId),
    platform: 'tiktok',
    expiresAt: new Date(Date.now() + STATE_TTL_MS),
  });
  logger.info({ platform: 'tiktok', stage: 'oauth_state_created' }, 'TikTok OAuth state created');
  return { authorizationUrl: authorization.url };
}

export async function initiateLinkedInConnection(userId: string, workspaceId: string) {
  requireLinkedInConfiguration();
  await assertWorkspaceManagementAccess(userId, workspaceId);
  const authorization = await linkedinAdapter.createAuthorizationUrl(workspaceId, userId);
  await SocialOAuthStateModel.create({
    stateHash: hashToken(authorization.state),
    workspaceId: new Types.ObjectId(workspaceId),
    userId: new Types.ObjectId(userId),
    platform: 'linkedin',
    expiresAt: new Date(Date.now() + STATE_TTL_MS),
  });
  logger.info({ platform: 'linkedin', stage: 'oauth_state_created' }, 'LinkedIn OAuth state created');
  return { authorizationUrl: authorization.url };
}

export async function handleLinkedInCallback(state: string, code?: string, authorizationError?: string) {
  const stateRecord = await consumeOAuthState(state, 'linkedin');
  const workspaceId = stateRecord.workspaceId.toString();
  const userId = stateRecord.userId.toString();
  let callbackStage = 'workspace_permission_check';
  try {
    await assertWorkspaceManagementAccess(userId, workspaceId);
    if (authorizationError) {
      throw new AppError(400, 'LINKEDIN_AUTHORIZATION_FAILED', 'LinkedIn authorization was not completed');
    }
    if (!code) {
      throw new AppError(400, 'LINKEDIN_AUTHORIZATION_FAILED', 'LinkedIn did not return an authorization code');
    }

    callbackStage = 'token_exchange';
    const credentials = await linkedinAdapter.exchangeCode(code);
    logger.info({
      platform: 'linkedin',
      stage: callbackStage,
      grantedPermissionCount: credentials.grantedPermissions?.length ?? 0,
      refreshTokenAvailable: Boolean(credentials.refreshToken),
    }, 'LinkedIn OAuth token exchange succeeded');

    callbackStage = 'member_profile_discovery';
    const profile = await linkedinAdapter.identifyAccount(credentials);
    logger.info({ platform: 'linkedin', stage: callbackStage }, 'LinkedIn member identity verified');

    callbackStage = 'connection_lookup';
    const filter = {
      workspaceId: stateRecord.workspaceId,
      platform: 'linkedin' as const,
      platformAccountId: profile.platformAccountId,
    };
    const existing = await SocialAccountConnectionModel.findOne(filter).select('+encryptedCredentials');
    const priorCredentials = existing?.encryptedCredentials
      ? decryptSocialCredentials(existing.encryptedCredentials)
      : undefined;
    const persistedCredentials: SocialCredentials = {
      ...credentials,
      refreshToken: credentials.refreshToken ?? priorCredentials?.refreshToken,
      refreshTokenExpiresAt: credentials.refreshTokenExpiresAt ?? priorCredentials?.refreshTokenExpiresAt,
    };
    const now = new Date();
    const profileUpdates = socialProfileUpdates(profile);
    callbackStage = 'credential_encryption';
    const encryptedCredentials = encryptSocialCredentials(persistedCredentials);
    callbackStage = 'connection_persistence';
    let connection;
    try {
      connection = await SocialAccountConnectionModel.findOneAndUpdate(
        filter,
        {
          $set: {
            ...filter,
            ...profileUpdates.set,
            encryptedCredentials,
            credentialsKeyVersion: 1,
            grantedPermissions: credentials.grantedPermissions ?? [],
            requestedPermissions: getRequestedScopes(),
            verifiedPermissions: credentials.grantedPermissions ?? [],
            status: 'CONNECTED',
            accessTokenExpiresAt: credentials.expiresAt,
            refreshTokenExpiresAt: persistedCredentials.refreshTokenExpiresAt,
            lastConnectedAt: now,
            tokenIssuedAt: now,
            tokenRefreshedAt: now,
          },
          $unset: {
            ...profileUpdates.unset,
            disconnectedAt: '',
            lastSafeErrorCode: '',
            tokenRefreshLeaseId: '',
            tokenRefreshLeaseExpiresAt: '',
          },
        },
        { upsert: true, new: true },
      );
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      connection = await SocialAccountConnectionModel.findOneAndUpdate(
        filter,
        {
          $set: {
            ...profileUpdates.set,
            encryptedCredentials,
            credentialsKeyVersion: 1,
            grantedPermissions: credentials.grantedPermissions ?? [],
            requestedPermissions: getRequestedScopes(),
            verifiedPermissions: credentials.grantedPermissions ?? [],
            status: 'CONNECTED',
            accessTokenExpiresAt: credentials.expiresAt,
            refreshTokenExpiresAt: persistedCredentials.refreshTokenExpiresAt,
            lastConnectedAt: now,
            tokenIssuedAt: now,
            tokenRefreshedAt: now,
          },
          $unset: {
            ...profileUpdates.unset,
            disconnectedAt: '',
            lastSafeErrorCode: '',
            tokenRefreshLeaseId: '',
            tokenRefreshLeaseExpiresAt: '',
          },
        },
        { new: true },
      );
      if (!connection) throw error;
    }
    logger.info({
      platform: 'linkedin',
      stage: callbackStage,
      updatedExisting: Boolean(existing),
    }, 'LinkedIn member connection persisted');

    callbackStage = 'organization_discovery';
    if (credentials.grantedPermissions?.includes('rw_organization_admin')) {
      try {
        const discovery = await linkedinAdapter.listAdministeredOrganizations(credentials);
        const organizations = discovery.organizations;
        await LinkedInOrganizationModel.updateMany(
          { workspaceId: stateRecord.workspaceId, connectionId: connection._id },
          { $set: { isAccessible: false } },
        );
        for (const organization of organizations) {
          await LinkedInOrganizationModel.findOneAndUpdate(
            {
              workspaceId: stateRecord.workspaceId,
              connectionId: connection._id,
              organizationUrn: organization.organizationUrn,
            },
            {
              $set: {
                organizationId: organization.organizationId,
                organizationUrn: organization.organizationUrn,
                isAccessible: true,
                lastDiscoveredAt: new Date(),
              },
            },
            { upsert: true, new: true },
          );
          if (organization.name) {
            await LinkedInOrganizationProfileModel.findOneAndUpdate(
              {
                workspaceId: stateRecord.workspaceId,
                connectionId: connection._id,
                organizationUrn: organization.organizationUrn,
              },
              {
                $set: {
                  workspaceId: stateRecord.workspaceId,
                  connectionId: connection._id,
                  organizationUrn: organization.organizationUrn,
                  name: organization.name,
                  vanityName: organization.vanityName,
                  expiresAt: new Date(Date.now() + LINKEDIN_ORGANIZATION_PROFILE_TTL_MS),
                },
              },
              { upsert: true, new: true },
            );
          }
        }
        await SocialAccountConnectionModel.updateOne(
          { _id: connection._id, workspaceId: stateRecord.workspaceId },
          discovery.discoveryTruncated
            ? { $set: { lastSafeErrorCode: 'LINKEDIN_ORGANIZATION_DISCOVERY_LIMIT' } }
            : { $unset: { lastSafeErrorCode: '' } },
        );
        logger.info({
          platform: 'linkedin',
          stage: callbackStage,
          organizationCount: organizations.length,
          organizationNamesLimited: discovery.organizationNamesTruncated,
          discoveryTruncated: discovery.discoveryTruncated,
        }, 'LinkedIn administered organizations discovered');
      } catch (error) {
        const safeErrorCode = normalizeSafeError(error, 'linkedin');
        await SocialAccountConnectionModel.updateOne(
          { _id: connection._id, workspaceId: stateRecord.workspaceId },
          { $set: { lastSafeErrorCode: safeErrorCode } },
        );
        logger.warn({
          platform: 'linkedin',
          stage: callbackStage,
          safeErrorCode,
        }, 'LinkedIn organization discovery is unavailable; member connection remains active');
      }
    }
    await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_CONNECTED', {
      platform: 'linkedin',
      connectionId: connection._id.toString(),
    });
    return connection;
  } catch (error) {
    const safeErrorCode = normalizeSafeError(error, 'linkedin');
    logger.warn({
      platform: 'linkedin',
      stage: callbackStage,
      safeErrorCode,
      ...safePersistenceErrorDetails(error),
    }, 'LinkedIn OAuth callback did not complete');
    await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_FAILED', {
      platform: 'linkedin',
      stage: callbackStage,
      safeErrorCode,
    });
    if (error instanceof Error) Object.assign(error, { workspaceId });
    if (error instanceof AppError) throw error;
    throw new AppError(502, safeErrorCode, 'LinkedIn account connection could not be completed');
  }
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

export async function handleTikTokCallback(state: string, code?: string, authorizationError?: string) {
  const stateRecord = await consumeOAuthState(state, 'tiktok');
  const workspaceId = stateRecord.workspaceId.toString();
  const userId = stateRecord.userId.toString();
  let callbackStage = 'workspace_permission_check';
  try {
    await assertWorkspaceManagementAccess(userId, workspaceId);
    if (authorizationError) {
      throw new AppError(400, 'TIKTOK_AUTHORIZATION_FAILED', 'TikTok authorization was not completed');
    }
    if (!code) {
      throw new AppError(400, 'TIKTOK_AUTHORIZATION_FAILED', 'TikTok did not return an authorization code');
    }

    callbackStage = 'token_exchange';
    const credentials = await tiktokAdapter.exchangeCode(code);
    if (!credentials.grantedPermissions?.includes('user.info.basic')) {
      throw new AppError(400, 'TIKTOK_REQUIRED_SCOPE_MISSING', 'TikTok basic profile access is required');
    }

    callbackStage = 'account_discovery';
    const profile = await tiktokAdapter.identifyAccount(credentials);
    if (profile.platformAccountId !== credentials.providerAccountId) {
      throw new AppError(400, 'TIKTOK_ACCOUNT_IDENTITY_MISMATCH', 'TikTok account identity could not be verified');
    }

    callbackStage = 'connection_lookup';
    const filter = {
      workspaceId: stateRecord.workspaceId,
      platform: 'tiktok' as const,
      platformAccountId: profile.platformAccountId,
    };
    const existing = await SocialAccountConnectionModel.findOne(filter).select('+encryptedCredentials');
    const now = new Date();
    callbackStage = 'credential_encryption';
    const encryptedCredentials = encryptSocialCredentials(credentials);
    const profileUpdates = socialProfileUpdates(profile);
    const update = {
      $set: {
        ...filter,
        ...profileUpdates.set,
        encryptedCredentials,
        credentialsKeyVersion: 1,
        grantedPermissions: credentials.grantedPermissions ?? [],
        requestedPermissions: [...TIKTOK_REQUESTED_SCOPES],
        verifiedPermissions: credentials.grantedPermissions ?? [],
        status: 'CONNECTED' as const,
        accessTokenExpiresAt: credentials.expiresAt,
        refreshTokenExpiresAt: credentials.refreshTokenExpiresAt,
        lastConnectedAt: now,
        tokenIssuedAt: now,
        tokenRefreshedAt: now,
      },
      $unset: {
        ...profileUpdates.unset,
        disconnectedAt: '',
        lastSafeErrorCode: '',
        tokenRefreshLeaseId: '',
        tokenRefreshLeaseExpiresAt: '',
      },
    };

    callbackStage = 'connection_persistence';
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

    logger.info({
      platform: 'tiktok',
      stage: callbackStage,
      updatedExisting: Boolean(existing),
    }, 'TikTok account connection persisted');
    await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_CONNECTED', {
      platform: 'tiktok',
      connectionId: connection._id.toString(),
    });

    callbackStage = 'initial_sync';
    try {
      await runSocialSync(workspaceId, connection._id.toString(), userId);
    } catch (error) {
      logger.warn({
        platform: 'tiktok',
        stage: callbackStage,
        safeErrorCode: normalizeSafeError(error, 'tiktok'),
      }, 'Initial TikTok sync failed; connection remains available');
    }
    return connection;
  } catch (error) {
    const safeErrorCode = normalizeSafeError(error, 'tiktok');
    logger.warn({
      platform: 'tiktok',
      stage: callbackStage,
      safeErrorCode,
      ...safePersistenceErrorDetails(error),
    }, 'TikTok OAuth callback did not complete');
    await auditWorkspace(stateRecord.workspaceId, stateRecord.userId, 'SOCIAL_CONNECTION_FAILED', {
      platform: 'tiktok',
      stage: callbackStage,
      safeErrorCode,
    });
    if (error instanceof Error) Object.assign(error, { workspaceId });
    if (error instanceof AppError) throw error;
    throw new AppError(502, safeErrorCode, 'TikTok account connection could not be completed');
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
      $unset: {
        encryptedCredentials: '',
        ...(connection.platform === 'linkedin'
          ? { accountName: '', profileImageUrl: '', lastSafeErrorCode: '' }
          : {}),
      },
    },
  );
  await auditWorkspace(connection.workspaceId, new Types.ObjectId(userId), 'SOCIAL_DISCONNECTED', {
    platform: connection.platform,
    connectionId: connection._id.toString(),
  });
  if (connection.platform === 'linkedin') {
    try {
      await Promise.all([
        SocialMetricSnapshotModel.deleteMany({
          workspaceId: connection.workspaceId,
          connectionId: connection._id,
          platform: 'linkedin',
        }),
        SocialMediaItemModel.deleteMany({
          workspaceId: connection.workspaceId,
          connectionId: connection._id,
          platform: 'linkedin',
        }),
        LinkedInOrganizationModel.deleteMany({
          workspaceId: connection.workspaceId,
          connectionId: connection._id,
        }),
        LinkedInOrganizationProfileModel.deleteMany({
          workspaceId: connection.workspaceId,
          connectionId: connection._id,
        }),
      ]);
    } catch (error) {
      logger.error({
        platform: 'linkedin',
        stage: 'disconnect_data_deletion',
        ...safePersistenceErrorDetails(error),
      }, 'LinkedIn data deletion did not complete');
      throw new AppError(500, 'LINKEDIN_DATA_DELETION_FAILED', 'LinkedIn data deletion could not be completed');
    }
  }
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
    $or: [
      { platform: { $ne: 'linkedin' } },
      { platform: 'linkedin', expiresAt: { $gt: new Date() } },
    ],
  }).sort({ capturedAt: -1 }).lean();
}

export async function getWorkspaceSocialMediaItems(userId: string, workspaceId: string, connectionId: string) {
  await assertWorkspaceReadAccess(userId, workspaceId);
  const workspaceObjectId = new Types.ObjectId(workspaceId);
  const connection = await SocialAccountConnectionModel.findOne({
    _id: connectionId,
    workspaceId: workspaceObjectId,
  }).lean();
  if (!connection) throw new AppError(404, 'SOCIAL_CONNECTION_NOT_FOUND', 'Social connection not found');
  if (connection.platform !== 'tiktok' && connection.platform !== 'linkedin') return [];
  const mediaItems = await SocialMediaItemModel.find({
    workspaceId: workspaceObjectId,
    connectionId: connection._id,
    platform: connection.platform,
  }).sort({ publishedAt: -1, lastObservedAt: -1 }).lean();
  const now = Date.now();
  return mediaItems.map(({ coverImageUrl, coverImageExpiresAt, ...item }) => ({
    ...item,
    ...(coverImageUrl && coverImageExpiresAt && coverImageExpiresAt.getTime() > now
      ? { coverImageUrl }
      : {}),
  }));
}

export async function getWorkspaceLinkedInOrganizations(
  userId: string,
  workspaceId: string,
  connectionId: string,
) {
  await assertWorkspaceReadAccess(userId, workspaceId);
  const connection = await SocialAccountConnectionModel.findOne({
    _id: connectionId,
    workspaceId: new Types.ObjectId(workspaceId),
    platform: 'linkedin',
  }).lean();
  if (!connection) throw new AppError(404, 'SOCIAL_CONNECTION_NOT_FOUND', 'LinkedIn connection not found');
  const organizations = await LinkedInOrganizationModel.find({
    workspaceId: new Types.ObjectId(workspaceId),
    connectionId: connection._id,
  }).sort({ isAccessible: -1, organizationId: 1 }).lean();
  const profiles = await LinkedInOrganizationProfileModel.find({
    workspaceId: new Types.ObjectId(workspaceId),
    connectionId: connection._id,
    expiresAt: { $gt: new Date() },
  }).lean();
  const profilesByUrn = new Map(profiles.map((profile) => [profile.organizationUrn, profile]));
  return organizations.map((organization) => {
    const profile = profilesByUrn.get(organization.organizationUrn);
    return {
      ...organization,
      name: profile?.name ?? `LinkedIn organization ${organization.organizationId}`,
      ...(profile?.vanityName ? { vanityName: profile.vanityName } : {}),
    };
  });
}

async function runSocialSync(workspaceId: string, connectionId: string, actorUserId: string) {
  const connection = await SocialAccountConnectionModel.findById(connectionId).select('+encryptedCredentials');
  if (!connection || connection.workspaceId.toString() !== workspaceId) {
    throw new AppError(404, 'SOCIAL_CONNECTION_NOT_FOUND', 'Social connection not found');
  }
  const platform = connection.platform;
  const adapter = getAdapter(platform);
  if (
    (platform === 'youtube' || platform === 'facebook' || platform === 'tiktok' || platform === 'linkedin') &&
    connection.status !== 'CONNECTED'
  ) {
    const code = platform === 'youtube'
      ? 'YOUTUBE_REAUTH_REQUIRED'
      : platform === 'facebook' ? 'FACEBOOK_REAUTH_REQUIRED' : platform === 'tiktok'
        ? 'TIKTOK_REAUTH_REQUIRED' : 'LINKEDIN_REAUTH_REQUIRED';
    const name = platform === 'youtube' ? 'YouTube' : platform === 'facebook'
      ? 'Facebook' : platform === 'tiktok' ? 'TikTok' : 'LinkedIn';
    throw new AppError(409, code, `Reconnect ${name} before syncing`);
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
      } else if (platform === 'tiktok') {
        credentials = await refreshTikTokCredentials(connection, credentials);
        logger.info({ platform, stage: 'token_refresh_committed' }, 'TikTok access and refresh tokens rotated');
      } else if (platform === 'linkedin') {
        if (!credentials.refreshToken ||
          (credentials.refreshTokenExpiresAt && credentials.refreshTokenExpiresAt <= new Date())) {
          await SocialAccountConnectionModel.updateOne(
            { _id: connection._id },
            { $set: { status: 'REAUTH_REQUIRED', lastSafeErrorCode: 'LINKEDIN_REAUTH_REQUIRED' } },
          );
          throw providerError('LINKEDIN_REAUTH_REQUIRED');
        }
        credentials = await linkedinAdapter.refreshCredentials(credentials);
        credentials.grantedPermissions ??= connection.grantedPermissions;
        await SocialAccountConnectionModel.updateOne(
          { _id: connection._id },
          {
            $set: {
              encryptedCredentials: encryptSocialCredentials(credentials),
              accessTokenExpiresAt: credentials.expiresAt,
              refreshTokenExpiresAt: credentials.refreshTokenExpiresAt,
              tokenRefreshedAt: new Date(),
              grantedPermissions: credentials.grantedPermissions ?? [],
              verifiedPermissions: credentials.grantedPermissions ?? [],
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
    let profile: SocialAccountProfile | undefined;
    const partialErrors: string[] = [];
    if (platform === 'tiktok') {
      try {
        const result = await withTikTokTokenRetry(
          connection,
          credentials,
          (freshCredentials) => adapter.identifyAccount(freshCredentials),
        );
        profile = result.value;
        credentials = result.credentials;
      } catch (error) {
        const safeErrorCode = normalizeSafeError(error, platform);
        if (isFatalTikTokSyncError(safeErrorCode)) throw error;
        partialErrors.push(safeErrorCode);
        logger.warn({ platform, stage: 'profile_discovery', safeErrorCode }, 'TikTok profile fields are unavailable');
      }
    } else {
      profile = await adapter.identifyAccount(credentials);
    }
    if (profile && profile.platformAccountId !== connection.platformAccountId) {
      const changedCode = platform === 'youtube'
        ? 'YOUTUBE_CHANNEL_CHANGED'
        : platform === 'facebook'
          ? 'FACEBOOK_PAGE_CHANGED'
          : platform === 'linkedin'
            ? 'LINKEDIN_ACCOUNT_IDENTITY_MISMATCH'
            : 'TIKTOK_ACCOUNT_IDENTITY_MISMATCH';
      throw providerError(changedCode);
    }
    logger.info({
      workspaceId,
      connectionId: connection._id.toString(),
      platform,
      ...(platform === 'facebook' || platform === 'tiktok' || platform === 'linkedin'
        ? {}
        : { platformAccountId: profile?.platformAccountId ?? connection.platformAccountId }),
    }, profile ? 'Social account identity verified for sync' : 'Using stored TikTok account identity for partial sync');
    let accountMetrics: SocialMetric[] = [];
    try {
      if (platform === 'tiktok') {
        const result = await withTikTokTokenRetry(
          connection,
          credentials,
          (freshCredentials) => adapter.getAccountMetrics(freshCredentials, connection.platformAccountId),
        );
        accountMetrics = result.value;
        credentials = result.credentials;
      } else if (platform === 'linkedin') {
        const result = await linkedinAdapter.getLinkedInMemberMetrics(credentials);
        accountMetrics = result.metrics;
        partialErrors.push(...result.errors);
      } else {
        accountMetrics = await adapter.getAccountMetrics(credentials, profile!.platformAccountId);
      }
    } catch (error) {
      if (platform !== 'tiktok') throw error;
      const safeErrorCode = normalizeSafeError(error, platform);
      if (isFatalTikTokSyncError(safeErrorCode)) throw error;
      partialErrors.push(safeErrorCode);
      logger.warn({ platform, stage: 'profile_statistics', safeErrorCode }, 'TikTok profile statistics are unavailable');
    }
    logger.info({
      workspaceId,
      connectionId: connection._id.toString(),
      platform,
      metricCount: accountMetrics.length,
    }, 'Social provider metrics retrieved');
    const accountId = profile?.platformAccountId ?? connection.platformAccountId;
    const accountRows = [...accountMetrics, ...(profile?.accountMetrics ?? []), ...(profile?.publicMetrics ?? [])]
      .map((metric) => metricRow(connection, 'account', accountId, metric));
    await persistMetricRows(accountRows);
    const organizationRows = platform === 'linkedin'
      ? await syncLinkedInOrganizations(connection, credentials, partialErrors)
      : [];
    let mediaRows: ReturnType<typeof metricRow>[] = [];
    if (adapter.getMedia && adapter.getMediaMetrics) {
      let media: SocialMediaItem[] = [];
      try {
        if (platform === 'tiktok') {
          const result = await withTikTokTokenRetry(
            connection,
            credentials,
            (freshCredentials) => adapter.getMedia!(freshCredentials, connection.platformAccountId),
          );
          media = result.value;
          credentials = result.credentials;
        } else {
          media = await adapter.getMedia(credentials, profile!.platformAccountId, connection.accountType);
        }
      } catch (error) {
        if (platform !== 'tiktok') throw error;
        const safeErrorCode = normalizeSafeError(error, platform);
        if (isFatalTikTokSyncError(safeErrorCode)) throw error;
        partialErrors.push(safeErrorCode);
        logger.warn({ platform, stage: 'video_list', safeErrorCode }, 'TikTok video data is unavailable');
      }
      if ((platform === 'tiktok' || platform === 'linkedin') && media.length > 0) {
        await persistSocialMediaItems(connection, media);
      }
      for (const item of media) {
        let mediaMetrics = item.metrics ?? [];
        if (mediaMetrics.length === 0) {
          try {
            mediaMetrics = await adapter.getMediaMetrics(credentials, item.platformMediaId, item.mediaProductType);
          } catch (error) {
            if (platform !== 'tiktok') {
              mediaMetrics = [];
            } else {
              const safeErrorCode = normalizeSafeError(error, platform);
              if (isFatalTikTokSyncError(safeErrorCode)) throw error;
              partialErrors.push(safeErrorCode);
              logger.warn({ platform, stage: 'video_metrics', safeErrorCode }, 'TikTok video counters are unavailable');
            }
          }
        }
        mediaRows.push(...mediaMetrics.map((metric) =>
          metricRow(connection, 'media', item.platformMediaId, metric),
        ));
      }
    }
    await persistMetricRows(mediaRows);
    const metricRows = [...accountRows, ...organizationRows, ...mediaRows];
    logger.info({
      workspaceId,
      connectionId: connection._id.toString(),
      platform,
      snapshotCount: metricRows.length,
    }, 'Social metric snapshots persisted');
    const profileUpdates = profile ? socialProfileUpdates(profile) : { set: {}, unset: {} };
    await SocialAccountConnectionModel.updateOne(
      { _id: connection._id },
      {
        $set: {
          status: 'CONNECTED',
          ...(partialErrors.length === 0 ? { lastSyncedAt: new Date() } : {}),
          ...profileUpdates.set,
          ...(partialErrors.length > 0 ? { lastSafeErrorCode: partialErrors[0] } : {}),
        },
        $unset: {
          ...profileUpdates.unset,
          ...(partialErrors.length === 0 ? { lastSafeErrorCode: '' } : {}),
        },
      },
    );
    await SocialSyncRunModel.updateOne(
      { _id: run._id },
      {
        $set: {
          status: 'COMPLETED',
          completedAt: new Date(),
          metricsFetched: metricRows.length,
          ...(partialErrors.length > 0 ? { safeErrorCode: partialErrors[0] } : {}),
        },
      },
    );
  } catch (error) {
    const safeErrorCode = normalizeSafeError(error, platform);
    const requiresReauthorization = platform === 'youtube'
      ? safeErrorCode === 'YOUTUBE_REAUTH_REQUIRED'
      : platform === 'facebook'
        ? safeErrorCode === 'FACEBOOK_REAUTH_REQUIRED' || safeErrorCode === 'FACEBOOK_PERMISSION_DENIED'
        : platform === 'tiktok'
          ? isFatalTikTokSyncError(safeErrorCode)
          : platform === 'linkedin'
            ? safeErrorCode === 'LINKEDIN_REAUTH_REQUIRED' ||
              safeErrorCode === 'LINKEDIN_ACCOUNT_IDENTITY_MISMATCH'
          : true;
    await SocialAccountConnectionModel.updateOne(
      { _id: connection._id },
      {
        $set: {
          status: requiresReauthorization
            ? 'REAUTH_REQUIRED'
            : platform === 'youtube' || platform === 'facebook' || platform === 'tiktok' || platform === 'linkedin'
              ? 'CONNECTED' : 'ERROR',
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

async function syncLinkedInOrganizations(
  connection: {
    workspaceId: Types.ObjectId;
    _id: Types.ObjectId;
    platform: SocialPlatform;
  },
  credentials: SocialCredentials,
  partialErrors: string[],
): Promise<ReturnType<typeof metricRow>[]> {
  if (!credentials.grantedPermissions?.includes('rw_organization_admin')) return [];
  const organizations = await LinkedInOrganizationModel.find({
    workspaceId: connection.workspaceId,
    connectionId: connection._id,
    isAccessible: true,
  })
    .sort({ lastSyncedAt: 1, _id: 1 })
    .limit(5)
    .lean();
  const rows: ReturnType<typeof metricRow>[] = [];
  for (const organization of organizations) {
    try {
      const result = await linkedinAdapter.getOrganizationMetrics(credentials, organization.organizationUrn);
      rows.push(...result.metrics.map((metric) =>
        metricRow(connection, 'account', organization.organizationUrn, metric),
      ));
      partialErrors.push(...result.errors);
    } catch (error) {
      const safeErrorCode = normalizeSafeError(error, 'linkedin');
      partialErrors.push(safeErrorCode);
      logger.warn({
        platform: 'linkedin',
        stage: 'organization_analytics',
        safeErrorCode,
      }, 'LinkedIn organization analytics are unavailable');
    }

    try {
      const media = await linkedinAdapter.getMedia(credentials, organization.organizationUrn, 'ORGANIZATION');
      if (media.length > 0) {
        await persistSocialMediaItems(connection, media);
        for (const item of media) {
          rows.push(...(item.metrics ?? []).map((metric) =>
            metricRow(connection, 'media', item.platformMediaId, metric),
          ));
        }
      }
    } catch (error) {
      const safeErrorCode = normalizeSafeError(error, 'linkedin');
      partialErrors.push(safeErrorCode);
      logger.warn({
        platform: 'linkedin',
        stage: 'organization_posts',
        safeErrorCode,
      }, 'LinkedIn organization posts or post metrics are unavailable');
    }
    await LinkedInOrganizationModel.updateOne(
      { _id: organization._id, workspaceId: connection.workspaceId, connectionId: connection._id },
      { $set: { lastSyncedAt: new Date() } },
    );
  }
  if (organizations.length > 0) {
    logger.info({
      platform: 'linkedin',
      stage: 'organization_sync',
      selectedOrganizationCount: organizations.length,
      metricCount: rows.length,
    }, 'LinkedIn organization sync completed');
  }
  return rows;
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
  const isCumulativeObservation = metric.granularity === 'cumulative_observation';
  const linkedinRetentionMs = connection.platform === 'linkedin'
    ? scopeId.startsWith('member:')
      ? LINKEDIN_MEMBER_ANALYTICS_TTL_MS
      : LINKEDIN_ORGANIZATION_ANALYTICS_TTL_MS
    : undefined;
  return {
    workspaceId: connection.workspaceId,
    connectionId: connection._id,
    platform: connection.platform,
    scope,
    scopeId,
    metricName: metric.name,
    metricValue: metric.value,
    metricUnit: metric.unit,
    periodStart: metric.periodStart ?? (isCurrentStatistic
      ? currentDayStart
      : isCumulativeObservation ? capturedAt : undefined),
    periodEnd: metric.periodEnd ?? (isCurrentStatistic
      ? new Date(currentDayStart.getTime() + 24 * 60 * 60 * 1000 - 1)
      : isCumulativeObservation ? capturedAt : undefined),
    granularity: metric.granularity,
    capturedAt,
    ...(linkedinRetentionMs ? { expiresAt: new Date(capturedAt.getTime() + linkedinRetentionMs) } : {}),
    providerMetricIdentifier: metric.providerIdentifier,
  };
}

type PersistableSocialMetric = ReturnType<typeof metricRow>;

function socialProfileUpdates(profile: SocialAccountProfile): {
  set: Record<string, unknown>;
  unset: Record<string, string>;
} {
  const values: Record<string, unknown> = {
    accountName: profile.accountName,
    username: profile.username,
    accountType: profile.accountType,
    accountCategory: profile.accountCategory,
    profileImageUrl: profile.profileImageUrl,
    platformAccountUnionId: profile.platformAccountUnionId,
    profileDeepLink: profile.profileDeepLink,
    bioDescription: profile.bioDescription,
    isVerified: profile.isVerified,
  };
  const set: Record<string, unknown> = {};
  const unset: Record<string, string> = {};
  for (const [field, value] of Object.entries(values)) {
    if (value === undefined) unset[field] = '';
    else set[field] = value;
  }
  return { set, unset };
}

async function persistMetricRows(rows: PersistableSocialMetric[]) {
  if (rows.length === 0) return;
  await SocialMetricSnapshotModel.bulkWrite(
    rows.map((row) => ({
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

async function persistSocialMediaItems(
  connection: { workspaceId: Types.ObjectId; _id: Types.ObjectId; platform: SocialPlatform },
  items: SocialMediaItem[],
) {
  const observedAt = new Date();
  await SocialMediaItemModel.bulkWrite(
    items.map((item) => ({
      updateOne: {
        filter: {
          workspaceId: connection.workspaceId,
          connectionId: connection._id,
          platformMediaId: item.platformMediaId,
        },
        update: {
          $set: {
            workspaceId: connection.workspaceId,
            connectionId: connection._id,
            platform: connection.platform,
            platformMediaId: item.platformMediaId,
            ...(item.organizationUrn ? { organizationUrn: item.organizationUrn } : {}),
            ...(item.timestamp ? { publishedAt: item.timestamp } : {}),
            ...(item.title !== undefined ? { title: item.title } : {}),
            ...(item.description !== undefined ? { description: item.description } : {}),
            ...(item.shareUrl ? { shareUrl: item.shareUrl } : {}),
            ...(item.embedUrl ? { embedUrl: item.embedUrl } : {}),
            ...(item.coverImageUrl ? { coverImageUrl: item.coverImageUrl } : {}),
            ...(item.coverImageExpiresAt ? { coverImageExpiresAt: item.coverImageExpiresAt } : {}),
            ...(item.durationSeconds !== undefined ? { durationSeconds: item.durationSeconds } : {}),
            lastObservedAt: observedAt,
          },
          ...(!item.coverImageUrl ? { $unset: { coverImageUrl: '', coverImageExpiresAt: '' } } : {}),
        },
        upsert: true,
      },
    })),
    { ordered: false },
  );
}

async function withTikTokTokenRetry<T>(
  connection: { _id: Types.ObjectId; encryptedCredentials: string },
  credentials: SocialCredentials,
  operation: (credentials: SocialCredentials) => Promise<T>,
): Promise<{ value: T; credentials: SocialCredentials }> {
  try {
    return { value: await operation(credentials), credentials };
  } catch (error) {
    if (normalizeSafeError(error, 'tiktok') !== 'TIKTOK_ACCESS_TOKEN_INVALID') throw error;
    logger.info({ platform: 'tiktok', stage: 'token_refresh_after_api_rejection' }, 'TikTok access token rejected; refreshing credentials');
    const refreshed = await refreshTikTokCredentials(connection, credentials, true);
    return { value: await operation(refreshed), credentials: refreshed };
  }
}

async function refreshTikTokCredentials(
  connection: { _id: Types.ObjectId; encryptedCredentials: string },
  originalCredentials: SocialCredentials,
  forceRefresh = false,
): Promise<SocialCredentials> {
  const connectionId = connection._id;
  let credentialCiphertext = connection.encryptedCredentials;
  let credentials = originalCredentials;
  const refreshedWithin = (candidate: SocialCredentials) =>
    candidate.expiresAt && candidate.expiresAt.getTime() > Date.now() + 60_000;

  for (let attempt = 0; attempt < 80; attempt += 1) {
    const current = await SocialAccountConnectionModel.findById(connectionId)
      .select('+encryptedCredentials +tokenRefreshLeaseExpiresAt');
    if (!current || current.status !== 'CONNECTED' || !current.encryptedCredentials) {
      throw providerError('TIKTOK_REAUTH_REQUIRED');
    }
    if (current.encryptedCredentials !== credentialCiphertext) {
      credentialCiphertext = current.encryptedCredentials;
      credentials = decryptSocialCredentials(credentialCiphertext);
      if (refreshedWithin(credentials)) return credentials;
    }
    if (refreshedWithin(credentials) && !forceRefresh) return credentials;

    const now = new Date();
    const refreshLeaseExpiresAt = current.tokenRefreshLeaseExpiresAt instanceof Date
      ? current.tokenRefreshLeaseExpiresAt
      : undefined;
    if (!credentials.refreshToken || !credentials.refreshTokenExpiresAt ||
      credentials.refreshTokenExpiresAt.getTime() <= now.getTime()) {
      if (refreshLeaseExpiresAt && refreshLeaseExpiresAt > now) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
      const invalidCredentials = await SocialAccountConnectionModel.updateOne(
        {
          _id: connectionId,
          status: 'CONNECTED',
          encryptedCredentials: credentialCiphertext,
          $or: [
            { tokenRefreshLeaseExpiresAt: { $exists: false } },
            { tokenRefreshLeaseExpiresAt: { $lte: now } },
          ],
        },
        {
          $set: { status: 'REAUTH_REQUIRED', lastSafeErrorCode: 'TIKTOK_REAUTH_REQUIRED' },
          $unset: { tokenRefreshLeaseId: '', tokenRefreshLeaseExpiresAt: '' },
        },
      );
      if (invalidCredentials.modifiedCount === 1) throw providerError('TIKTOK_REAUTH_REQUIRED');
      continue;
    }
    const leaseId = randomUUID();
    const lease = await SocialAccountConnectionModel.findOneAndUpdate(
      {
        _id: connectionId,
        status: 'CONNECTED',
        encryptedCredentials: credentialCiphertext,
        $or: [
          { tokenRefreshLeaseExpiresAt: { $exists: false } },
          { tokenRefreshLeaseExpiresAt: { $lte: now } },
        ],
      },
      {
        $set: {
          tokenRefreshLeaseId: leaseId,
          tokenRefreshLeaseExpiresAt: new Date(now.getTime() + 30_000),
        },
      },
      { new: true },
    ).select('+encryptedCredentials');

    if (lease) {
      try {
        logger.info({ platform: 'tiktok', stage: 'token_refresh_started' }, 'TikTok token refresh started');
        const refreshed = await tiktokAdapter.refreshCredentials(credentials);
        const nextCredentials: SocialCredentials = {
          ...refreshed,
          grantedPermissions: refreshed.grantedPermissions ?? credentials.grantedPermissions,
        };
        const updateResult = await SocialAccountConnectionModel.updateOne(
          {
            _id: connectionId,
            status: 'CONNECTED',
            encryptedCredentials: credentialCiphertext,
            tokenRefreshLeaseId: leaseId,
          },
          {
            $set: {
              encryptedCredentials: encryptSocialCredentials(nextCredentials),
              accessTokenExpiresAt: nextCredentials.expiresAt,
              refreshTokenExpiresAt: nextCredentials.refreshTokenExpiresAt,
              tokenRefreshedAt: new Date(),
              grantedPermissions: nextCredentials.grantedPermissions ?? [],
            },
            $unset: {
              tokenRefreshLeaseId: '',
              tokenRefreshLeaseExpiresAt: '',
              lastSafeErrorCode: '',
            },
          },
        );
        if (updateResult.modifiedCount === 1) {
          logger.info({ platform: 'tiktok', stage: 'token_refresh_committed' }, 'TikTok rotated credentials stored');
          return nextCredentials;
        }
      } catch (error) {
        const safeErrorCode = normalizeSafeError(error, 'tiktok');
        const permanentlyInvalid = safeErrorCode === 'TIKTOK_REAUTH_REQUIRED';
        await SocialAccountConnectionModel.updateOne(
          { _id: connectionId, tokenRefreshLeaseId: leaseId },
          {
            ...(permanentlyInvalid
              ? { $set: { status: 'REAUTH_REQUIRED', lastSafeErrorCode: safeErrorCode } }
              : { $set: { lastSafeErrorCode: safeErrorCode } }),
            $unset: { tokenRefreshLeaseId: '', tokenRefreshLeaseExpiresAt: '' },
          },
        );
        throw error;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw providerError('TIKTOK_TOKEN_REFRESH_IN_PROGRESS');
}

function isFatalTikTokSyncError(code: string): boolean {
  return code === 'TIKTOK_REAUTH_REQUIRED' ||
    code === 'TIKTOK_ACCESS_TOKEN_INVALID' ||
    code === 'TIKTOK_ACCOUNT_IDENTITY_MISMATCH';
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

function requireTikTokConfiguration() {
  if (
    !env.TIKTOK_CLIENT_KEY ||
    !env.TIKTOK_CLIENT_SECRET ||
    !env.TIKTOK_OAUTH_CALLBACK_URL ||
    !env.SOCIAL_TOKEN_ENCRYPTION_KEY
  ) {
    throw new AppError(
      503,
      'TIKTOK_CONFIGURATION_MISSING',
      'TikTok integration requires TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, TIKTOK_OAUTH_CALLBACK_URL and SOCIAL_TOKEN_ENCRYPTION_KEY',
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
  if (platform === 'tiktok') return tiktokAdapter;
  if (platform === 'linkedin') return linkedinAdapter;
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
  if (platform === 'linkedin' && error && typeof error === 'object' && 'code' in error) {
    const errorCode = String((error as { code?: unknown }).code ?? '');
    if (/^LINKEDIN_[A-Z0-9_]{1,100}$/.test(errorCode)) return errorCode;
  }
  const adapter = getAdapter(platform);
  const normalized = adapter.normalizeError(error).code;
  if (/^[A-Z0-9_]{1,100}$/.test(normalized)) return normalized;
  if (typeof error === 'object' && error && 'code' in error) {
    const code = String((error as { code?: unknown }).code ?? '');
    if (/^[A-Z0-9_]{1,100}$/.test(code)) return code;
  }
  if (platform === 'youtube') return 'YOUTUBE_API_ERROR';
  if (platform === 'linkedin') return 'LINKEDIN_API_ERROR';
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
