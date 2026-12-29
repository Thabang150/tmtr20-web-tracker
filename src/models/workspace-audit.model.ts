import { Model, Schema, Types, model } from 'mongoose';

export type WorkspaceAuditAction =
  | 'WORKSPACE_UPDATED'
  | 'INVITATION_CREATED'
  | 'INVITATION_ACCEPTED'
  | 'INVITATION_REVOKED'
  | 'INVITATION_REISSUE'
  | 'INVITATION_DELIVERY_FAILED'
  | 'MEMBERSHIP_ROLE_CHANGED'
  | 'MEMBERSHIP_REMOVED'
  | 'SOCIAL_CONNECTION_CONNECTED'
  | 'SOCIAL_CONNECTION_FAILED'
  | 'SOCIAL_DISCONNECTED'
  | 'SOCIAL_SYNC_FAILED';

export interface WorkspaceAudit {
  workspaceId: Types.ObjectId;
  actorUserId: Types.ObjectId;
  targetUserId?: Types.ObjectId;
  targetEmail?: string;
  action: WorkspaceAuditAction;
  details?: Record<string, unknown>;
  createdAt: Date;
}

const workspaceAuditSchema = new Schema<WorkspaceAudit, Model<WorkspaceAudit>>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', required: true, index: true },
    actorUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    targetUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    targetEmail: { type: String, lowercase: true, trim: true },
    action: {
      type: String,
      enum: [
        'WORKSPACE_UPDATED',
        'INVITATION_CREATED',
        'INVITATION_ACCEPTED',
        'INVITATION_REVOKED',
        'INVITATION_REISSUE',
        'INVITATION_DELIVERY_FAILED',
        'MEMBERSHIP_ROLE_CHANGED',
        'MEMBERSHIP_REMOVED',
        'SOCIAL_CONNECTION_CONNECTED',
        'SOCIAL_CONNECTION_FAILED',
        'SOCIAL_DISCONNECTED',
        'SOCIAL_SYNC_FAILED',
      ],
      required: true,
    },
    details: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

export const WorkspaceAuditModel = model<WorkspaceAudit>('WorkspaceAudit', workspaceAuditSchema);
