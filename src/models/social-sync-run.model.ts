import { Model, Schema, Types, model } from 'mongoose';
import type { SocialPlatform } from '../services/social-integration.types.js';

export interface SocialSyncRun {
  workspaceId: Types.ObjectId;
  connectionId: Types.ObjectId;
  platform: SocialPlatform;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED';
  startedAt: Date;
  completedAt?: Date;
  metricsFetched: number;
  safeErrorCode?: string;
  createdAt: Date;
}

const socialSyncRunSchema = new Schema<SocialSyncRun, Model<SocialSyncRun>>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', required: true, index: true },
    connectionId: { type: Schema.Types.ObjectId, ref: 'SocialAccountConnection', required: true, index: true },
    platform: { type: String, enum: ['instagram', 'youtube', 'facebook', 'tiktok', 'linkedin'], required: true },
    status: { type: String, enum: ['RUNNING', 'COMPLETED', 'FAILED'], required: true },
    startedAt: { type: Date, required: true },
    completedAt: { type: Date },
    metricsFetched: { type: Number, required: true, default: 0, min: 0 },
    safeErrorCode: { type: String, trim: true, maxlength: 100 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

socialSyncRunSchema.index({ connectionId: 1, startedAt: -1 });

export const SocialSyncRunModel = model<SocialSyncRun>('SocialSyncRun', socialSyncRunSchema);
