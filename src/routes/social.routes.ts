import { Router } from 'express';
import * as socialController from '../controllers/social-integration.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';

export const socialRouter = Router();

socialRouter.get('/oauth/instagram/callback', socialController.instagramCallback);
socialRouter.use(requireAuth);
socialRouter.get('/workspaces/:id/social/connections', socialController.listConnections);
socialRouter.post('/workspaces/:id/social/instagram/authorize', socialController.initiateInstagram);
socialRouter.post('/workspaces/:id/social/connections/:connectionId/sync', socialController.syncConnection);
socialRouter.get('/workspaces/:id/social/connections/:connectionId/metrics', socialController.connectionMetrics);
socialRouter.delete('/workspaces/:id/social/connections/:connectionId', socialController.disconnectConnection);
