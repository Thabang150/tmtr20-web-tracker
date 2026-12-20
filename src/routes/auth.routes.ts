import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import * as authController from '../controllers/auth.controller.js';
import { requireAuth } from '../middleware/auth.middleware.js';

const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
});

const passwordRecoveryRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
});

export const authRouter = Router();

authRouter.post('/register', authRateLimit, authController.register);
authRouter.post('/login', authRateLimit, authController.login);
authRouter.post('/refresh', authRateLimit, authController.refresh);
authRouter.post('/logout', authController.logout);
authRouter.post('/forgot-password', passwordRecoveryRateLimit, authController.forgotPassword);
authRouter.post('/reset-password', passwordRecoveryRateLimit, authController.resetPassword);
authRouter.get('/me', requireAuth, authController.me);
