import { Model, Schema, Types, model } from 'mongoose';
import type { SocialPlatform } from '../services/social-integration.types.js';

export interface SocialMetricSnapshot {
  workspaceId: Types.ObjectId;
  connectionId: Types.ObjectId;
  platform: SocialPlatform;
  scope: 'account' | 'media';
  scopeId: string;
  metricName: string;
  metricValue: number;
  metricUnit?: string;
  periodStart?: Date;
  periodEnd?: Date;
  granularity?: string;
  capturedAt: Date;
  expiresAt?: Date;
  providerMetricIdentifier: string;
  createdAt: Date;
}

const socialMetricSnapshotSchema = new Schema<SocialMetricSnapshot, Model<SocialMetricSnapshot>>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', required: true, index: true },
    connectionId: { type: Schema.Types.ObjectId, ref: 'SocialAccountConnection', required: true, index: true },
    platform: { type: String, enum: ['instagram', 'youtube', 'facebook', 'tiktok', 'linkedin'], required: true },
    scope: { type: String, enum: ['account', 'media'], required: true },
    scopeId: { type: String, required: true, trim: true, maxlength: 200 },
    metricName: { type: String, required: true, trim: true, maxlength: 100 },
    metricValue: { type: Number, required: true },
    metricUnit: { type: String, trim: true, maxlength: 100 },
    periodStart: { type: Date },
    periodEnd: { type: Date },
    granularity: { type: String, trim: true, maxlength: 100 },
    capturedAt: { type: Date, required: true },
    expiresAt: { type: Date },
    providerMetricIdentifier: { type: String, required: true, trim: true, maxlength: 200 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

socialMetricSnapshotSchema.index({
  connectionId: 1,
  scope: 1,
  scopeId: 1,
  metricName: 1,
  periodStart: 1,
  periodEnd: 1,
  providerMetricIdentifier: 1,
}, { unique: true });
socialMetricSnapshotSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, sparse: true });

export const SocialMetricSnapshotModel = model<SocialMetricSnapshot>(
  'SocialMetricSnapshot',
  socialMetricSnapshotSchema,
);
