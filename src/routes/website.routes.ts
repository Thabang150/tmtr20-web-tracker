import { Router } from 'express';
import * as websiteController from '../controllers/website.controller.js';
import * as websitePageController from '../controllers/website-page.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import rateLimit from 'express-rate-limit';

export const websiteRouter = Router();

websiteRouter.use(requireAuth);
websiteRouter.post('/', websiteController.create);
websiteRouter.get('/', websiteController.list);
websiteRouter.get('/:id', websiteController.get);
websiteRouter.patch('/:id', websiteController.update);
websiteRouter.delete('/:id', websiteController.remove);
websiteRouter.get('/:id/pages', websitePageController.list);
websiteRouter.get('/:id/pages/:pageId/screenshots', websitePageController.listScreenshots);
websiteRouter.post(
  '/:id/pages/:pageId/screenshots',
  rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false }),
  websitePageController.recapture,
);
websiteRouter.post(
  '/:id/pages/:pageId/screenshots/diagnostic',
  rateLimit({ windowMs: 15 * 60 * 1000, limit: 2, standardHeaders: true, legacyHeaders: false }),
  websitePageController.screenshotDiagnostic,
);
websiteRouter.get(
  '/:id/pages/:pageId/screenshots/:screenshotId/content',
  websitePageController.screenshotContent,
);
websiteRouter.get('/:id/pages/:pageId', websitePageController.get);
websiteRouter.post(
  '/:id/pages/refresh',
  rateLimit({ windowMs: 15 * 60 * 1000, limit: 3, standardHeaders: true, legacyHeaders: false }),
  websitePageController.refresh,
);