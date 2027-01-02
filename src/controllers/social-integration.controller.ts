import type { RequestHandler } from 'express';
import { AppError } from '../middleware/error-handler.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import * as socialService from '../services/social-integration.service.js';

export const listConnections: RequestHandler = async (request, response, next) => {
  try {
    const data = await socialService.listWorkspaceSocialConnections(requireUserId(request), getWorkspaceId(request));
    response.json({ success: true, data, message: 'Social connections retrieved successfully' });
  } catch (error) {
    next(error);
  }
};

export const initiateInstagram: RequestHandler = async (request, response, next) => {
  try {
    const data = await socialService.initiateInstagramConnection(requireUserId(request), getWorkspaceId(request));
    response.json({ success: true, data, message: 'Instagram authorization prepared' });
  } catch (error) {
    next(error);
  }
};

export const initiateYouTube: RequestHandler = async (request, response, next) => {
  try {
    const data = await socialService.initiateYouTubeConnection(requireUserId(request), getWorkspaceId(request));
    response.json({ success: true, data, message: 'YouTube authorization prepared' });
  } catch (error) {
    next(error);
  }
};

export const initiateFacebook: RequestHandler = async (request, response, next) => {
  try {
    const data = await socialService.initiateFacebookConnection(requireUserId(request), getWorkspaceId(request));
    response.json({ success: true, data, message: 'Facebook authorization prepared' });
  } catch (error) {
    next(error);
  }
};

export const initiateTikTok: RequestHandler = async (request, response, next) => {
  try {
    const data = await socialService.initiateTikTokConnection(requireUserId(request), getWorkspaceId(request));
    response.json({ success: true, data, message: 'TikTok authorization prepared' });
  } catch (error) {
    next(error);
  }
};

export const initiateLinkedIn: RequestHandler = async (request, response, next) => {
  try {
    const data = await socialService.initiateLinkedInConnection(requireUserId(request), getWorkspaceId(request));
    response.json({ success: true, data, message: 'LinkedIn authorization prepared' });
  } catch (error) {
    next(error);
  }
};

export const instagramCallback: RequestHandler = async (request, response, next) => {
  try {
    const state = typeof request.query.state === 'string' ? request.query.state : '';
    if (!state) throw new AppError(400, 'INVALID_OAUTH_STATE', 'OAuth state is missing');
    const code = typeof request.query.code === 'string' ? request.query.code : undefined;
    const providerError = typeof request.query.error === 'string' ? request.query.error : undefined;
    await socialService.handleInstagramCallback(state, code, providerError);
    redirectToFrontend(response, 'instagram=connected', 'Instagram');
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'INSTAGRAM_CONNECTION_FAILED';
    redirectToFrontend(response, `instagram=error&reason=${encodeURIComponent(code)}`, 'Instagram');
  }
};

export const youtubeCallback: RequestHandler = async (request, response) => {
  try {
    const state = typeof request.query.state === 'string' ? request.query.state : '';
    if (!state) throw new AppError(400, 'INVALID_OAUTH_STATE', 'OAuth state is missing');
    const code = typeof request.query.code === 'string' ? request.query.code : undefined;
    const providerError = typeof request.query.error === 'string' ? request.query.error : undefined;
    const connection = await socialService.handleYouTubeCallback(state, code, providerError);
    redirectToFrontend(
      response,
      `youtube=connected&workspaceId=${encodeURIComponent(connection.workspaceId.toString())}`,
      'YouTube',
    );
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'YOUTUBE_CONNECTION_FAILED';
    logger.warn({ safeErrorCode: code }, 'YouTube OAuth callback did not complete');
    redirectToFrontend(response, `youtube=error&reason=${encodeURIComponent(code)}`, 'YouTube');
  }
};

export const facebookCallback: RequestHandler = async (request, response) => {
  try {
    const state = typeof request.query.state === 'string' ? request.query.state : '';
    if (!state) throw new AppError(400, 'INVALID_OAUTH_STATE', 'OAuth state is missing');
    const code = typeof request.query.code === 'string' ? request.query.code : undefined;
    const providerError = typeof request.query.error === 'string' ? request.query.error : undefined;
    const result = await socialService.handleFacebookCallback(state, code, providerError);
    redirectToFrontend(
      response,
      `facebook=connected&workspaceId=${encodeURIComponent(result.workspaceId)}`,
      'Facebook',
    );
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'FACEBOOK_CONNECTION_FAILED';
    const workspaceId = error && typeof error === 'object' && 'workspaceId' in error &&
      typeof (error as { workspaceId?: unknown }).workspaceId === 'string'
      ? (error as { workspaceId: string }).workspaceId
      : undefined;
    logger.warn({ safeErrorCode: code }, 'Facebook OAuth callback did not complete');
    const workspaceContext = workspaceId ? `&workspaceId=${encodeURIComponent(workspaceId)}` : '';
    redirectToFrontend(response, `facebook=error&reason=${encodeURIComponent(code)}${workspaceContext}`, 'Facebook');
  }
};

export const tiktokCallback: RequestHandler = async (request, response) => {
  try {
    const state = typeof request.query.state === 'string' ? request.query.state : '';
    if (!state) throw new AppError(400, 'INVALID_OAUTH_STATE', 'OAuth state is missing');
    const code = typeof request.query.code === 'string' ? request.query.code : undefined;
    const providerError = typeof request.query.error === 'string' ? request.query.error : undefined;
    const connection = await socialService.handleTikTokCallback(state, code, providerError);
    redirectToFrontend(
      response,
      `tiktok=connected&workspaceId=${encodeURIComponent(connection.workspaceId.toString())}`,
      'TikTok',
    );
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'TIKTOK_CONNECTION_FAILED';
    const workspaceId = error && typeof error === 'object' && 'workspaceId' in error &&
      typeof (error as { workspaceId?: unknown }).workspaceId === 'string'
      ? (error as { workspaceId: string }).workspaceId
      : undefined;
    logger.warn({ safeErrorCode: code }, 'TikTok OAuth callback did not complete');
    const workspaceContext = workspaceId ? `&workspaceId=${encodeURIComponent(workspaceId)}` : '';
    redirectToFrontend(response, `tiktok=error&reason=${encodeURIComponent(code)}${workspaceContext}`, 'TikTok');
  }
};

export const linkedInCallback: RequestHandler = async (request, response) => {
  try {
    const state = typeof request.query.state === 'string' ? request.query.state : '';
    if (!state) throw new AppError(400, 'INVALID_OAUTH_STATE', 'OAuth state is missing');
    const code = typeof request.query.code === 'string' ? request.query.code : undefined;
    const providerError = typeof request.query.error === 'string' ? request.query.error : undefined;
    const connection = await socialService.handleLinkedInCallback(state, code, providerError);
    redirectToFrontend(
      response,
      `linkedin=connected&workspaceId=${encodeURIComponent(connection.workspaceId.toString())}`,
      'LinkedIn',
      '/settings/marketing-integrations',
    );
  } catch (error) {
    const code = error instanceof AppError ? error.code : 'LINKEDIN_CONNECTION_FAILED';
    const workspaceId = error && typeof error === 'object' && 'workspaceId' in error &&
      typeof (error as { workspaceId?: unknown }).workspaceId === 'string'
      ? (error as { workspaceId: string }).workspaceId
      : undefined;
    logger.warn({ safeErrorCode: code }, 'LinkedIn OAuth callback did not complete');
    const workspaceContext = workspaceId ? `&workspaceId=${encodeURIComponent(workspaceId)}` : '';
    redirectToFrontend(
      response,
      `linkedin=error&reason=${encodeURIComponent(code)}${workspaceContext}`,
      'LinkedIn',
      '/settings/marketing-integrations',
    );
  }
};

export const syncConnection: RequestHandler = async (request, response, next) => {
  try {
    const data = await socialService.syncSocialConnection(
      requireUserId(request),
      getWorkspaceId(request),
      getConnectionId(request),
    );
    response.json({ success: true, data, message: 'Social sync started' });
  } catch (error) {
    next(error);
  }
};

export const connectionMetrics: RequestHandler = async (request, response, next) => {
  try {
    const data = await socialService.getWorkspaceSocialMetrics(
      requireUserId(request),
      getWorkspaceId(request),
      getConnectionId(request),
    );
    response.json({ success: true, data, message: 'Social metrics retrieved successfully' });
  } catch (error) {
    next(error);
  }
};

export const connectionMediaItems: RequestHandler = async (request, response, next) => {
  try {
    const data = await socialService.getWorkspaceSocialMediaItems(
      requireUserId(request),
      getWorkspaceId(request),
      getConnectionId(request),
    );
    response.json({ success: true, data, message: 'Social media items retrieved successfully' });
  } catch (error) {
    next(error);
  }
};

export const connectionLinkedInOrganizations: RequestHandler = async (request, response, next) => {
  try {
    const data = await socialService.getWorkspaceLinkedInOrganizations(
      requireUserId(request),
      getWorkspaceId(request),
      getConnectionId(request),
    );
    response.json({ success: true, data, message: 'LinkedIn organizations retrieved successfully' });
  } catch (error) {
    next(error);
  }
};

export const disconnectConnection: RequestHandler = async (request, response, next) => {
  try {
    await socialService.disconnectSocialConnection(
      requireUserId(request),
      getWorkspaceId(request),
      getConnectionId(request),
    );
    response.json({ success: true, data: null, message: 'Social connection disconnected' });
  } catch (error) {
    next(error);
  }
};

function requireUserId(request: Parameters<RequestHandler>[0]): string {
  if (!request.user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required');
  return request.user.id;
}

function getWorkspaceId(request: Parameters<RequestHandler>[0]): string {
  if (typeof request.params.id !== 'string') throw new AppError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  return request.params.id;
}

function getConnectionId(request: Parameters<RequestHandler>[0]): string {
  if (typeof request.params.connectionId !== 'string') {
    throw new AppError(404, 'SOCIAL_CONNECTION_NOT_FOUND', 'Social connection not found');
  }
  return request.params.connectionId;
}

function redirectToFrontend(
  response: Parameters<RequestHandler>[1],
  query: string,
  platform: string,
  pathname = '/websites',
): void {
  if (!env.FRONTEND_BASE_URL) {
    response.status(200).json({ success: false, message: `${platform} authorization completed, but frontend URL is not configured` });
    return;
  }
  try {
    const url = new URL(pathname, env.FRONTEND_BASE_URL);
    const params = new URLSearchParams(query);
    for (const [key, value] of params) url.searchParams.set(key, value);
    response.redirect(url.toString());
  } catch {
    response.status(200).json({ success: false, message: `${platform} authorization callback redirect is not configured safely` });
  }
}
