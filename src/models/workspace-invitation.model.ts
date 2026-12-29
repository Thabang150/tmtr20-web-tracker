import { Model, Schema, Types, model } from 'mongoose';

export const WORKSPACE_INVITATION_STATUSES = ['PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED'] as const;
export type WorkspaceInvitationStatus = (typeof WORKSPACE_INVITATION_STATUSES)[number];

export interface WorkspaceInvitation {
  workspaceId: Types.ObjectId;
  email: string;
  role: 'ADMIN' | 'MEMBER' | 'VIEWER';
  tokenHash: string;
  invitedBy: Types.ObjectId;
  status: WorkspaceInvitationStatus;
  expiresAt: Date;
  acceptedAt?: Date;
  revokedAt?: Date;
  acceptedUserId?: Types.ObjectId;
  acceptanceClaimId?: string;
  acceptanceClaimExpiresAt?: Date;
  acceptanceStartedAt?: Date;
  acceptanceCompletedAt?: Date;
  lastDeliveryStatus?: 'DELIVERED' | 'FAILED';
  lastDeliveryAttemptAt?: Date;
  lastDeliveryErrorCode?: string;
  createdAt: Date;
  updatedAt: Date;
}

const workspaceInvitationSchema = new Schema<WorkspaceInvitation, Model<WorkspaceInvitation>>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', required: true, index: true },
    email: { type: String, required: true, lowercase: true, trim: true, index: true },
    role: { type: String, enum: ['ADMIN', 'MEMBER', 'VIEWER'], required: true },
    tokenHash: { type: String, required: true, unique: true, select: false },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: WORKSPACE_INVITATION_STATUSES, required: true, default: 'PENDING' },
    expiresAt: { type: Date, required: true, index: true },
    acceptedAt: { type: Date },
    revokedAt: { type: Date },
    acceptedUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    acceptanceClaimId: { type: String, trim: true, maxlength: 64, select: false },
    acceptanceClaimExpiresAt: { type: Date, select: false },
    acceptanceStartedAt: { type: Date, select: false },
    acceptanceCompletedAt: { type: Date, select: false },
    lastDeliveryStatus: { type: String, enum: ['DELIVERED', 'FAILED'] },
    lastDeliveryAttemptAt: { type: Date },
    lastDeliveryErrorCode: { type: String, trim: true, maxlength: 100 },
  },
  { timestamps: true },
);

workspaceInvitationSchema.index({ workspaceId: 1, email: 1, status: 1 });
workspaceInvitationSchema.index({ acceptanceClaimExpiresAt: 1 }, { sparse: true });
workspaceInvitationSchema.index(
  { workspaceId: 1, email: 1 },
  { unique: true, partialFilterExpression: { status: 'PENDING' } },
);

export const WorkspaceInvitationModel = model<WorkspaceInvitation>('WorkspaceInvitation', workspaceInvitationSchema);
