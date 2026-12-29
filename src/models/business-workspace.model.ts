import { Model, Schema, Types, model } from 'mongoose';

export const BUSINESS_WORKSPACE_STATUSES = ['ACTIVE', 'PAUSED', 'ARCHIVED'] as const;
export type BusinessWorkspaceStatus = (typeof BUSINESS_WORKSPACE_STATUSES)[number];

export interface BusinessWorkspace {
  name: string;
  slug: string;
  status: BusinessWorkspaceStatus;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const businessWorkspaceSchema = new Schema<BusinessWorkspace, Model<BusinessWorkspace>>(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 150 },
    slug: { type: String, required: true, trim: true, lowercase: true, minlength: 2, maxlength: 180 },
    status: { type: String, enum: BUSINESS_WORKSPACE_STATUSES, required: true, default: 'ACTIVE' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  },
  { timestamps: true },
);

businessWorkspaceSchema.index({ slug: 1 }, { unique: true });
businessWorkspaceSchema.index({ createdBy: 1, status: 1 });

export const BusinessWorkspaceModel = model<BusinessWorkspace>('BusinessWorkspace', businessWorkspaceSchema);
