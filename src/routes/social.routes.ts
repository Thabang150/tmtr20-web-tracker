import { Router } from 'express';
import * as socialController from '../controllers/social-integration.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';

export const socialRouter = Router();

socialRouter.get('/oauth/instagram/callback', socialController.instagramCallback);
socialRouter.get('/oauth/youtube/callback', socialController.youtubeCallback);
socialRouter.get('/oauth/facebook/callback', socialController.facebookCallback);
socialRouter.get('/oauth/tiktok/callback', socialController.tiktokCallback);
socialRouter.get('/oauth/linkedin/callback', socialController.linkedInCallback);
socialRouter.use(requireAuth);
socialRouter.get('/workspaces/:id/social/connections', socialController.listConnections);
socialRouter.post('/workspaces/:id/social/instagram/authorize', socialController.initiateInstagram);
socialRouter.post('/workspaces/:id/social/youtube/authorize', socialController.initiateYouTube);
socialRouter.post('/workspaces/:id/social/facebook/authorize', socialController.initiateFacebook);
socialRouter.post('/workspaces/:id/social/tiktok/authorize', socialController.initiateTikTok);
socialRouter.post('/workspaces/:id/social/linkedin/authorize', socialController.initiateLinkedIn);
socialRouter.post('/workspaces/:id/social/connections/:connectionId/sync', socialController.syncConnection);
socialRouter.get('/workspaces/:id/social/connections/:connectionId/metrics', socialController.connectionMetrics);
socialRouter.get('/workspaces/:id/social/connections/:connectionId/media', socialController.connectionMediaItems);
socialRouter.get(
  '/workspaces/:id/social/connections/:connectionId/linkedin-organizations',
  socialController.connectionLinkedInOrganizations,
);
socialRouter.delete('/workspaces/:id/social/connections/:connectionId', socialController.disconnectConnection);
