import { Router } from 'express';
import * as workspaceController from '../controllers/workspace.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';

export const workspaceRouter = Router();

workspaceRouter.use(requireAuth);
workspaceRouter.post('/', workspaceController.create);
workspaceRouter.get('/', workspaceController.list);
workspaceRouter.get('/:id', workspaceController.get);
workspaceRouter.get('/:id/websites', workspaceController.listWebsites);
