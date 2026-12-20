import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import { randomBytes } from 'node:crypto';
import { logger } from '../config/logger.js';
import { AppError } from '../middleware/error-handler.js';
import { PasswordResetTokenModel } from '../models/password-reset-token.model.js';
import { RefreshTokenModel } from '../models/refresh-token.model.js';
import { UserModel, type UserDocument } from '../models/user.model.js';
import type {
  LoginInput,
  RegisterInput,
  ResetPasswordInput,
} from '../validators/auth.validators.js';
import {
  createAccessToken,
  createRefreshToken,
  hashToken,
  verifyRefreshToken,
} from '../utils/token.utils.js';
import { sendPasswordResetEmail } from './email.service.js';

const PASSWORD_SALT_ROUNDS = 12;
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

export interface AuthResponse {
  user: {
    id: string;
    name: string;
    email: string;
    role: UserDocument['role'];
    status: UserDocument['status'];
  };
  accessToken: string;
  refreshToken: string;
}

export async function register(input: RegisterInput): Promise<AuthResponse> {
  const existingUser = await UserModel.exists({ email: input.email });
  if (existingUser) {
    throw new AppError(409, 'EMAIL_ALREADY_REGISTERED', 'An account with this email already exists');
  }

  const passwordHash = await bcrypt.hash(input.password, PASSWORD_SALT_ROUNDS);
  const user = await UserModel.create({
    name: input.name,
    email: input.email,
    passwordHash,
    role: 'ADMIN',
    status: 'ACTIVE',
  });

  return issueTokens(user);
}

export async function login(input: LoginInput): Promise<AuthResponse> {
  const user = await UserModel.findOne({ email: input.email }).select('+passwordHash');
  if (!user || !(await bcrypt.compare(input.password, user.passwordHash))) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  if (user.status !== 'ACTIVE') {
    throw new AppError(403, 'ACCOUNT_INACTIVE', 'This account is inactive');
  }

  return issueTokens(user);
}

export async function requestPasswordReset(email: string): Promise<void> {
  let user: UserDocument | null;
  try {
    user = await UserModel.findOne({ email, status: 'ACTIVE' });
  } catch {
    logger.error('Password recovery account lookup failed');
    return;
  }
  if (!user) return;

  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + PASSWORD_RESET_TTL_MS);

  try {
    await replacePasswordResetToken(user, tokenHash, createdAt, expiresAt);
    await sendPasswordResetEmail(user.email, token, PASSWORD_RESET_TTL_MS / 60_000);
  } catch {
    try {
      await PasswordResetTokenModel.deleteOne({ userId: user._id, tokenHash });
    } catch {
      logger.error('Password recovery token cleanup failed after email delivery failure');
    }
    logger.error('Password recovery email could not be delivered');
  }
}

export async function resetPassword(input: ResetPasswordInput): Promise<void> {
  const tokenHash = hashToken(input.token);
  const now = new Date();
  const tokenExists = await PasswordResetTokenModel.exists({
    tokenHash,
    expiresAt: { $gt: now },
  });
  if (!tokenExists) {
    throw new AppError(400, 'INVALID_RESET_TOKEN', 'The password reset link is invalid or has expired');
  }

  const passwordHash = await bcrypt.hash(input.password, PASSWORD_SALT_ROUNDS);
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const resetToken = await PasswordResetTokenModel.findOneAndDelete(
        { tokenHash, expiresAt: { $gt: new Date() } },
        { session },
      );
      if (!resetToken) {
        throw new AppError(400, 'INVALID_RESET_TOKEN', 'The password reset link is invalid or has expired');
      }

      const userUpdate = await UserModel.updateOne(
        { _id: resetToken.userId, status: 'ACTIVE' },
        { $set: { passwordHash } },
        { session },
      );
      if (userUpdate.matchedCount !== 1) {
        throw new AppError(400, 'INVALID_RESET_TOKEN', 'The password reset link is invalid or has expired');
      }

      await RefreshTokenModel.updateMany(
        { userId: resetToken.userId, revokedAt: { $exists: false } },
        { $set: { revokedAt: new Date() } },
        { session },
      );
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    logger.error('Password reset transaction failed');
    throw new AppError(503, 'PASSWORD_RESET_UNAVAILABLE', 'Password reset could not be completed');
  } finally {
    await session.endSession().catch(() => {
      logger.error('Password reset database session could not be closed');
    });
  }
}

export async function refresh(refreshToken: string): Promise<AuthResponse> {
  let payload;
  try {
    payload = verifyRefreshToken(refreshToken);
  } catch {
    throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Invalid or expired refresh token');
  }

  if (!payload.jti) {
    throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Invalid or expired refresh token');
  }

  const user = await UserModel.findById(payload.sub);
  if (!user || user.status !== 'ACTIVE') {
    throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Invalid or expired refresh token');
  }

  const now = new Date();
  const storedToken = await RefreshTokenModel.findOneAndUpdate(
    {
      tokenId: payload.jti,
      userId: payload.sub,
      tokenHash: hashToken(refreshToken),
      revokedAt: { $exists: false },
      expiresAt: { $gt: now },
    },
    { $set: { revokedAt: now } },
    { new: false },
  );

  if (!storedToken) {
    throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Invalid or expired refresh token');
  }

  return issueTokens(user);
}

export async function logout(refreshToken: string): Promise<void> {
  let payload;
  try {
    payload = verifyRefreshToken(refreshToken);
  } catch {
    return;
  }

  if (!payload.jti) {
    return;
  }

  await RefreshTokenModel.updateOne(
    {
      tokenId: payload.jti,
      userId: payload.sub,
      tokenHash: hashToken(refreshToken),
      revokedAt: { $exists: false },
    },
    { $set: { revokedAt: new Date() } },
  );
}

export async function getCurrentUser(userId: string): Promise<AuthResponse['user']> {
  const user = await UserModel.findById(userId);
  if (!user || user.status !== 'ACTIVE') {
    throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required');
  }

  return serializeUser(user);
}

async function issueTokens(user: UserDocument): Promise<AuthResponse> {
  const accessToken = createAccessToken(user.id);
  const refresh = createRefreshToken(user.id);

  await RefreshTokenModel.create({
    userId: user._id,
    tokenId: refresh.tokenId,
    tokenHash: hashToken(refresh.token),
    expiresAt: refresh.expiresAt,
  });

  return {
    user: serializeUser(user),
    accessToken,
    refreshToken: refresh.token,
  };
}

async function replacePasswordResetToken(
  user: UserDocument,
  tokenHash: string,
  createdAt: Date,
  expiresAt: Date,
): Promise<void> {
  const update = { $set: { tokenHash, createdAt, expiresAt } };
  try {
    await PasswordResetTokenModel.findOneAndUpdate(
      { userId: user._id },
      update,
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;

    const result = await PasswordResetTokenModel.updateOne({ userId: user._id }, update);
    if (result.matchedCount !== 1) throw error;
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

function serializeUser(user: UserDocument): AuthResponse['user'] {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    status: user.status,
  };
}
