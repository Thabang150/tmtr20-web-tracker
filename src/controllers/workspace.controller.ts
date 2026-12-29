import type { RequestHandler } from 'express';
import { AppError } from '../middleware/error-handler.js';
import * as workspaceService from '../services/workspace.service.js';
import { createWorkspaceSchema } from '../validators/workspace.validators.js';

export const list: RequestHandler = async (request, response, next) => {
  try {
    const workspaces = await workspaceService.listAccessibleWorkspaces(requireUserId(request));
    response.json({ success: true, data: workspaces, message: 'Workspaces retrieved successfully' });
  } catch (error) {
    next(error);
  }
};

export const create: RequestHandler = async (request, response, next) => {
  try {
    const input = createWorkspaceSchema.safeParse(request.body);
    if (!input.success) throw new AppError(400, 'VALIDATION_ERROR', 'Request body is invalid');
    const workspace = await workspaceService.createWorkspace(requireUserId(request), input.data);
    response.status(201).json({ success: true, data: workspace, message: 'Workspace created successfully' });
  } catch (error) {
    next(error);
  }
};

export const get: RequestHandler = async (request, response, next) => {
  try {
    const workspace = await workspaceService.getAccessibleWorkspace(
      requireUserId(request),
      getWorkspaceId(request),
    );
    response.json({ success: true, data: workspace, message: 'Workspace retrieved successfully' });
  } catch (error) {
    next(error);
  }
};

export const listWebsites: RequestHandler = async (request, response, next) => {
  try {
    const websites = await workspaceService.listWorkspaceWebsites(
      requireUserId(request),
      getWorkspaceId(request),
    );
    response.json({ success: true, data: websites, message: 'Workspace websites retrieved successfully' });
  } catch (error) {
    next(error);
  }
};

function requireUserId(request: Parameters<RequestHandler>[0]): string {
  if (!request.user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required');
  return request.user.id;
}

function getWorkspaceId(request: Parameters<RequestHandler>[0]): string {
  if (typeof request.params.id !== 'string') {
    throw new AppError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  }
  return request.params.id;
}
