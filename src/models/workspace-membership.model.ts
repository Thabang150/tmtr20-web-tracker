import { Model, Schema, Types, model } from 'mongoose';

export const WORKSPACE_MEMBERSHIP_STATUSES = ['ACTIVE', 'INVITED', 'SUSPENDED'] as const;
export type WorkspaceMembershipStatus = (typeof WORKSPACE_MEMBERSHIP_STATUSES)[number];

export const WORKSPACE_MEMBERSHIP_ROLES = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'] as const;
export type WorkspaceMembershipRole = (typeof WORKSPACE_MEMBERSHIP_ROLES)[number];

export interface WorkspaceMembership {
  workspaceId: Types.ObjectId;
  userId: Types.ObjectId;
  role: WorkspaceMembershipRole;
  status: WorkspaceMembershipStatus;
  invitedBy?: Types.ObjectId;
  joinedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const workspaceMembershipSchema = new Schema<WorkspaceMembership, Model<WorkspaceMembership>>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    role: { type: String, enum: WORKSPACE_MEMBERSHIP_ROLES, required: true },
    status: { type: String, enum: WORKSPACE_MEMBERSHIP_STATUSES, required: true, default: 'ACTIVE' },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    joinedAt: { type: Date },
  },
  { timestamps: true },
);

workspaceMembershipSchema.index({ workspaceId: 1, userId: 1 }, { unique: true });
workspaceMembershipSchema.index({ userId: 1, status: 1 });

export const WorkspaceMembershipModel = model<WorkspaceMembership>('WorkspaceMembership', workspaceMembershipSchema);
