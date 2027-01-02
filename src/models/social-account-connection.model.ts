import { Model, Schema, Types, model } from 'mongoose';
import type { SocialPlatform } from '../services/social-integration.types.js';

export const SOCIAL_PLATFORMS: SocialPlatform[] = ['instagram', 'youtube', 'facebook', 'tiktok', 'linkedin'];
export const SOCIAL_CONNECTION_STATUSES = ['CONNECTED', 'REAUTH_REQUIRED', 'DISCONNECTED', 'ERROR'] as const;
export type SocialConnectionStatus = (typeof SOCIAL_CONNECTION_STATUSES)[number];

export interface SocialAccountConnection {
  workspaceId: Types.ObjectId;
  platform: SocialPlatform;
  platformAccountId: string;
  accountName?: string;
  username?: string;
  accountType?: string;
  accountCategory?: string;
  profileImageUrl?: string;
  platformAccountUnionId?: string;
  profileDeepLink?: string;
  bioDescription?: string;
  isVerified?: boolean;
  encryptedCredentials: string;
  credentialsKeyVersion: number;
  grantedPermissions: string[];
  requestedPermissions: string[];
  verifiedPermissions: string[];
  status: SocialConnectionStatus;
  accessTokenExpiresAt?: Date;
  refreshTokenExpiresAt?: Date;
  tokenIssuedAt?: Date;
  tokenRefreshedAt?: Date;
  tokenRefreshLeaseId?: string;
  tokenRefreshLeaseExpiresAt?: Date;
  lastConnectedAt?: Date;
  lastSyncedAt?: Date;
  disconnectedAt?: Date;
  lastSafeErrorCode?: string;
  createdAt: Date;
  updatedAt: Date;
}

const socialAccountConnectionSchema = new Schema<SocialAccountConnection, Model<SocialAccountConnection>>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', required: true, index: true },
    platform: { type: String, enum: SOCIAL_PLATFORMS, required: true },
    platformAccountId: { type: String, required: true, trim: true, maxlength: 200 },
    accountName: { type: String, trim: true, maxlength: 200 },
    username: { type: String, trim: true, maxlength: 200 },
    accountType: { type: String, trim: true, maxlength: 100 },
    accountCategory: { type: String, trim: true, maxlength: 200 },
    profileImageUrl: { type: String, trim: true, maxlength: 2048 },
    platformAccountUnionId: { type: String, trim: true, maxlength: 200 },
    profileDeepLink: { type: String, trim: true, maxlength: 2048 },
    bioDescription: { type: String, trim: true, maxlength: 2000 },
    isVerified: { type: Boolean },
    encryptedCredentials: { type: String, required: true, select: false },
    credentialsKeyVersion: { type: Number, required: true, default: 1 },
    grantedPermissions: { type: [String], required: true, default: [] },
    requestedPermissions: { type: [String], required: true, default: [] },
    verifiedPermissions: { type: [String], required: true, default: [] },
    status: { type: String, enum: SOCIAL_CONNECTION_STATUSES, required: true, default: 'CONNECTED' },
    accessTokenExpiresAt: { type: Date },
    refreshTokenExpiresAt: { type: Date },
    tokenIssuedAt: { type: Date },
    tokenRefreshedAt: { type: Date },
    tokenRefreshLeaseId: { type: String, select: false },
    tokenRefreshLeaseExpiresAt: { type: Date, select: false },
    lastConnectedAt: { type: Date },
    lastSyncedAt: { type: Date },
    disconnectedAt: { type: Date },
    lastSafeErrorCode: { type: String, trim: true, maxlength: 100 },
  },
  { timestamps: true },
);

socialAccountConnectionSchema.index({ workspaceId: 1, platform: 1, platformAccountId: 1 }, { unique: true });
socialAccountConnectionSchema.index({ workspaceId: 1, status: 1 });

export const SocialAccountConnectionModel = model<SocialAccountConnection>(
  'SocialAccountConnection',
  socialAccountConnectionSchema,
);
