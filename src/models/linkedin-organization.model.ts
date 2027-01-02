import { Model, Schema, Types, model } from 'mongoose';

export interface LinkedInOrganization {
  workspaceId: Types.ObjectId;
  connectionId: Types.ObjectId;
  organizationId: string;
  organizationUrn: string;
  isAccessible: boolean;
  lastDiscoveredAt: Date;
  lastSyncedAt?: Date;
}

const linkedInOrganizationSchema = new Schema<LinkedInOrganization, Model<LinkedInOrganization>>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', required: true, index: true },
    connectionId: { type: Schema.Types.ObjectId, ref: 'SocialAccountConnection', required: true, index: true },
    organizationId: { type: String, required: true, trim: true, maxlength: 30 },
    organizationUrn: { type: String, required: true, trim: true, maxlength: 100 },
    isAccessible: { type: Boolean, required: true, default: true },
    lastDiscoveredAt: { type: Date, required: true },
    lastSyncedAt: { type: Date },
  },
  { timestamps: true },
);

linkedInOrganizationSchema.index(
  { workspaceId: 1, connectionId: 1, organizationUrn: 1 },
  { unique: true },
);
linkedInOrganizationSchema.index({ connectionId: 1, isAccessible: 1, lastSyncedAt: 1 });

export const LinkedInOrganizationModel = model<LinkedInOrganization>(
  'LinkedInOrganization',
  linkedInOrganizationSchema,
);
