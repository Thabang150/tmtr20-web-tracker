import { Model, Schema, Types, model } from 'mongoose';
import type { SocialPlatform } from '../services/social-integration.types.js';

export interface SocialMediaItemRecord {
  workspaceId: Types.ObjectId;
  connectionId: Types.ObjectId;
  platform: SocialPlatform;
  platformMediaId: string;
  organizationUrn?: string;
  publishedAt?: Date;
  title?: string;
  description?: string;
  shareUrl?: string;
  embedUrl?: string;
  coverImageUrl?: string;
  coverImageExpiresAt?: Date;
  durationSeconds?: number;
  lastObservedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const socialMediaItemSchema = new Schema<SocialMediaItemRecord, Model<SocialMediaItemRecord>>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', required: true, index: true },
    connectionId: { type: Schema.Types.ObjectId, ref: 'SocialAccountConnection', required: true, index: true },
    platform: { type: String, enum: ['instagram', 'youtube', 'facebook', 'tiktok', 'linkedin'], required: true },
    platformMediaId: { type: String, required: true, trim: true, maxlength: 200 },
    organizationUrn: { type: String, trim: true, maxlength: 100 },
    publishedAt: { type: Date },
    title: { type: String, trim: true, maxlength: 500 },
    description: { type: String, trim: true, maxlength: 2000 },
    shareUrl: { type: String, trim: true, maxlength: 2048 },
    embedUrl: { type: String, trim: true, maxlength: 2048 },
    coverImageUrl: { type: String, trim: true, maxlength: 2048 },
    coverImageExpiresAt: { type: Date },
    durationSeconds: { type: Number, min: 0 },
    lastObservedAt: { type: Date, required: true },
  },
  { timestamps: true },
);

socialMediaItemSchema.index(
  { workspaceId: 1, connectionId: 1, platformMediaId: 1 },
  { unique: true },
);
socialMediaItemSchema.index({ connectionId: 1, publishedAt: -1 });

export const SocialMediaItemModel = model<SocialMediaItemRecord>(
  'SocialMediaItem',
  socialMediaItemSchema,
);
