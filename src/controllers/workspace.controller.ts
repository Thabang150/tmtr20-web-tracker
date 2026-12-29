import type { RequestHandler } from 'express';
import { AppError } from '../middleware/error-handler.js';
import * as workspaceService from '../services/workspace.service.js';
import {
  changeWorkspaceMemberRoleSchema,
  createWorkspaceSchema,
  inviteWorkspaceMemberSchema,
  updateWorkspaceSchema,
} from '../validators/workspace.validators.js';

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

export const update: RequestHandler = async (request, response, next) => {
  try {
    const input = updateWorkspaceSchema.safeParse(request.body);
    if (!input.success) throw new AppError(400, 'VALIDATION_ERROR', 'Request body is invalid');
    const workspace = await workspaceService.updateWorkspace(
      requireUserId(request),
      getWorkspaceId(request),
      input.data,
    );
    response.json({ success: true, data: workspace, message: 'Workspace updated successfully' });
  } catch (error) {
    next(error);
  }
};

export const listMembers: RequestHandler = async (request, response, next) => {
  try {
    const data = await workspaceService.listWorkspaceMembers(
      requireUserId(request),
      getWorkspaceId(request),
    );
    response.json({ success: true, data, message: 'Workspace members retrieved successfully' });
  } catch (error) {
    next(error);
  }
};

export const inviteMember: RequestHandler = async (request, response, next) => {
  try {
    const input = inviteWorkspaceMemberSchema.safeParse(request.body);
    if (!input.success) throw new AppError(400, 'VALIDATION_ERROR', 'Request body is invalid');
    const invitation = await workspaceService.inviteWorkspaceMember(
      requireUserId(request),
      getWorkspaceId(request),
      input.data,
    );
    response.status(201).json({ success: true, data: invitation, message: 'Invitation created successfully' });
  } catch (error) {
    next(error);
  }
};

export const revokeInvitation: RequestHandler = async (request, response, next) => {
  try {
    const result = await workspaceService.revokeWorkspaceInvitation(
      requireUserId(request),
      getWorkspaceId(request),
      getInvitationId(request),
    );
    response.json({ success: true, data: result, message: 'Invitation revoked successfully' });
  } catch (error) {
    next(error);
  }
};

export const reissueInvitation: RequestHandler = async (request, response, next) => {
  try {
    const result = await workspaceService.reissueWorkspaceInvitation(
      requireUserId(request),
      getWorkspaceId(request),
      getInvitationId(request),
    );
    response.json({ success: true, data: result, message: 'Invitation reissued successfully' });
  } catch (error) {
    next(error);
  }
};

export const changeMemberRole: RequestHandler = async (request, response, next) => {
  try {
    const input = changeWorkspaceMemberRoleSchema.safeParse(request.body);
    if (!input.success) throw new AppError(400, 'VALIDATION_ERROR', 'Request body is invalid');
    const result = await workspaceService.changeWorkspaceMemberRole(
      requireUserId(request),
      getWorkspaceId(request),
      getMemberId(request),
      input.data,
    );
    response.json({ success: true, data: result, message: 'Workspace member role updated successfully' });
  } catch (error) {
    next(error);
  }
};

export const removeMember: RequestHandler = async (request, response, next) => {
  try {
    const result = await workspaceService.removeWorkspaceMember(
      requireUserId(request),
      getWorkspaceId(request),
      getMemberId(request),
    );
    response.json({ success: true, data: result, message: 'Workspace member removed successfully' });
  } catch (error) {
    next(error);
  }
};

export const acceptInvitation: RequestHandler = async (request, response, next) => {
  try {
    const token = typeof request.body?.token === 'string' ? request.body.token : '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invitation token is invalid');
    }
    const result = await workspaceService.acceptWorkspaceInvitation(token, requireUserId(request));
    response.json({ success: true, data: result, message: 'Invitation accepted successfully' });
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

function getInvitationId(request: Parameters<RequestHandler>[0]): string {
  if (typeof request.params.invitationId !== 'string') {
    throw new AppError(404, 'INVITATION_NOT_FOUND', 'Invitation not found');
  }
  return request.params.invitationId;
}

function getMemberId(request: Parameters<RequestHandler>[0]): string {
  if (typeof request.params.memberId !== 'string') {
    throw new AppError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership not found');
  }
  return request.params.memberId;
}
