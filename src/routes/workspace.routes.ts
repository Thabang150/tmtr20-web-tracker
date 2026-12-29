import { Router } from 'express';
import * as workspaceController from '../controllers/workspace.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';

export const workspaceRouter = Router();

workspaceRouter.use(requireAuth);
workspaceRouter.post('/', workspaceController.create);
workspaceRouter.get('/', workspaceController.list);
workspaceRouter.get('/:id', workspaceController.get);
workspaceRouter.get('/:id/websites', workspaceController.listWebsites);
workspaceRouter.patch('/:id', workspaceController.update);
workspaceRouter.get('/:id/members', workspaceController.listMembers);
workspaceRouter.post('/:id/members/invitations', workspaceController.inviteMember);
workspaceRouter.delete('/:id/members/invitations/:invitationId', workspaceController.revokeInvitation);
workspaceRouter.post('/:id/members/invitations/:invitationId/reissue', workspaceController.reissueInvitation);
workspaceRouter.patch('/:id/members/:memberId', workspaceController.changeMemberRole);
workspaceRouter.delete('/:id/members/:memberId', workspaceController.removeMember);
workspaceRouter.post('/invitations/accept', workspaceController.acceptInvitation);
