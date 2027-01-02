import { Model, Schema, Types, model } from 'mongoose';
import type { SocialPlatform } from '../services/social-integration.types.js';

export interface SocialOAuthState {
  stateHash: string;
  workspaceId: Types.ObjectId;
  userId: Types.ObjectId;
  platform: SocialPlatform;
  expiresAt: Date;
  consumedAt?: Date;
  createdAt: Date;
}

const socialOAuthStateSchema = new Schema<SocialOAuthState, Model<SocialOAuthState>>(
  {
    stateHash: { type: String, required: true, unique: true, select: false },
    workspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    platform: { type: String, enum: ['instagram', 'youtube', 'facebook', 'tiktok', 'linkedin'], required: true },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

socialOAuthStateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const SocialOAuthStateModel = model<SocialOAuthState>('SocialOAuthState', socialOAuthStateSchema);
