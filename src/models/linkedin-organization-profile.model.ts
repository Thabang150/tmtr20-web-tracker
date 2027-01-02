import { Model, Schema, Types, model } from 'mongoose';

export interface LinkedInOrganizationProfile {
  workspaceId: Types.ObjectId;
  connectionId: Types.ObjectId;
  organizationUrn: string;
  name: string;
  vanityName?: string;
  expiresAt: Date;
}

const linkedInOrganizationProfileSchema = new Schema<
  LinkedInOrganizationProfile,
  Model<LinkedInOrganizationProfile>
>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', required: true, index: true },
    connectionId: { type: Schema.Types.ObjectId, ref: 'SocialAccountConnection', required: true, index: true },
    organizationUrn: { type: String, required: true, trim: true, maxlength: 100 },
    name: { type: String, required: true, trim: true, maxlength: 200 },
    vanityName: { type: String, trim: true, maxlength: 100 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

linkedInOrganizationProfileSchema.index(
  { workspaceId: 1, connectionId: 1, organizationUrn: 1 },
  { unique: true },
);
linkedInOrganizationProfileSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const LinkedInOrganizationProfileModel = model<LinkedInOrganizationProfile>(
  'LinkedInOrganizationProfile',
  linkedInOrganizationProfileSchema,
);
