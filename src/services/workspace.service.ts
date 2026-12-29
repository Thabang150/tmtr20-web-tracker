import { randomBytes, randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError } from '../middleware/error-handler.js';
import { BusinessWorkspaceModel, type BusinessWorkspaceStatus } from '../models/business-workspace.model.js';
import { WorkspaceMembershipModel, type WorkspaceMembershipRole } from '../models/workspace-membership.model.js';
import { WorkspaceInvitationModel } from '../models/workspace-invitation.model.js';
import { WorkspaceAuditModel } from '../models/workspace-audit.model.js';
import { WebsiteModel } from '../models/website.model.js';
import { UserModel } from '../models/user.model.js';
import type {
  CreateWorkspaceInput,
  InviteWorkspaceMemberInput,
  UpdateWorkspaceInput,
  ChangeWorkspaceMemberRoleInput,
} from '../validators/workspace.validators.js';
import { resolveMigrationClaim } from '../utils/workspace-access.js';
import { hashToken } from '../utils/token.utils.js';
import { sendWorkspaceInvitationEmail } from './email.service.js';

const WORKSPACE_INVITATION_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const WORKSPACE_ACCEPTANCE_LEASE_MS = 2 * 60 * 1000;

export async function listAccessibleWorkspaces(userId: string) {
  await ensureLegacyWorkspaces(userId);
  const memberships = await WorkspaceMembershipModel.find({
    userId: new Types.ObjectId(userId),
    status: 'ACTIVE',
  }).lean();
  const workspaceIds = memberships.map((membership) => membership.workspaceId);
  const workspaces = await BusinessWorkspaceModel.find({
    _id: { $in: workspaceIds },
    status: { $ne: 'ARCHIVED' },
  }).sort({ createdAt: -1 }).lean();

  const roleByWorkspace = new Map(
    memberships.map((membership) => [membership.workspaceId.toString(), membership.role]),
  );
  return workspaces.map((workspace) => ({
    ...workspace,
    id: workspace._id.toString(),
    role: roleByWorkspace.get(workspace._id.toString()) ?? 'VIEWER',
  }));
}

export async function getAccessibleWorkspace(userId: string, workspaceId: string) {
  assertObjectId(workspaceId);
  const workspaceObjectId = new Types.ObjectId(workspaceId);
  const membership = await WorkspaceMembershipModel.findOne({
    workspaceId: workspaceObjectId,
    userId: new Types.ObjectId(userId),
    status: 'ACTIVE',
  }).lean();
  if (!membership) throw new AppError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');

  const workspace = await BusinessWorkspaceModel.findOne({
    _id: workspaceObjectId,
    status: { $ne: 'ARCHIVED' },
  }).lean();
  if (!workspace) throw new AppError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  return {
    ...workspace,
    id: workspace._id.toString(),
    role: membership.role,
  };
}

export async function updateWorkspace(
  userId: string,
  workspaceId: string,
  input: UpdateWorkspaceInput,
) {
  const workspaceObjectId = await assertWorkspaceAccess(userId, workspaceId, ['OWNER', 'ADMIN']);
  const workspace = await BusinessWorkspaceModel.findOneAndUpdate(
    { _id: workspaceObjectId, status: { $ne: 'ARCHIVED' } },
    { $set: { name: input.name } },
    { new: true, runValidators: true },
  ).lean();
  if (!workspace) throw new AppError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  await WorkspaceAuditModel.create({
    workspaceId: workspaceObjectId,
    actorUserId: new Types.ObjectId(userId),
    action: 'WORKSPACE_UPDATED',
    details: { name: input.name },
  });
  return {
    ...workspace,
    id: workspace._id.toString(),
  };
}

export async function listWorkspaceMembers(userId: string, workspaceId: string) {
  const workspaceObjectId = await assertWorkspaceAccess(userId, workspaceId);
  const [memberships, invitations] = await Promise.all([
    WorkspaceMembershipModel.find({ workspaceId: workspaceObjectId }).lean(),
    WorkspaceInvitationModel.find({
      workspaceId: workspaceObjectId,
      status: 'PENDING',
      expiresAt: { $gt: new Date() },
    }).lean(),
  ]);
  const userIds = memberships.map((membership) => membership.userId);
  const users = await UserModel.find({ _id: { $in: userIds } })
    .select('name email')
    .lean();
  const userById = new Map(users.map((user) => [user._id.toString(), user]));
  return {
    members: memberships.map((membership) => ({
      id: membership._id.toString(),
      userId: membership.userId.toString(),
      name: userById.get(membership.userId.toString())?.name ?? 'Unknown user',
      email: userById.get(membership.userId.toString())?.email ?? '',
      role: membership.role,
      status: membership.status,
      joinedAt: membership.joinedAt,
    })),
    invitations: invitations.map((invitation) => ({
      id: invitation._id.toString(),
      email: invitation.email,
      role: invitation.role,
      status: invitation.status,
      expiresAt: invitation.expiresAt,
    })),
  };
}

export async function inviteWorkspaceMember(
  userId: string,
  workspaceId: string,
  input: InviteWorkspaceMemberInput,
) {
  const workspaceObjectId = await assertWorkspaceAccess(userId, workspaceId, ['OWNER', 'ADMIN']);
  const callerMembership = await WorkspaceMembershipModel.findOne({
    workspaceId: workspaceObjectId,
    userId: new Types.ObjectId(userId),
    status: 'ACTIVE',
  }).lean();
  if (!callerMembership) throw new AppError(403, 'WORKSPACE_PERMISSION_DENIED', 'Workspace permission denied');

  const existingUser = await UserModel.findOne({ email: input.email }).select('_id').lean();
  if (existingUser) {
    const membership = await WorkspaceMembershipModel.findOne({
      workspaceId: workspaceObjectId,
      userId: existingUser._id,
    }).lean();
    if (membership) throw new AppError(409, 'WORKSPACE_MEMBER_EXISTS', 'This user is already a workspace member');
  }

  const activeInvitation = await WorkspaceInvitationModel.findOne({
    workspaceId: workspaceObjectId,
    email: input.email,
    status: 'PENDING',
    expiresAt: { $gt: new Date() },
  }).lean();
  if (activeInvitation) throw new AppError(409, 'INVITATION_ALREADY_PENDING', 'An active invitation already exists');

  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + WORKSPACE_INVITATION_EXPIRY_MS);
  const invitation = await WorkspaceInvitationModel.create({
    workspaceId: workspaceObjectId,
    email: input.email,
    role: input.role,
    tokenHash: hashToken(token),
    invitedBy: new Types.ObjectId(userId),
    status: 'PENDING',
    expiresAt,
    lastDeliveryStatus: 'FAILED',
    lastDeliveryAttemptAt: new Date(),
  });
  await WorkspaceAuditModel.create({
    workspaceId: workspaceObjectId,
    actorUserId: new Types.ObjectId(userId),
    targetEmail: input.email,
    action: 'INVITATION_CREATED',
    details: { role: input.role, invitationId: invitation._id.toString() },
  });
  let emailDelivered = false;
  try {
    await sendWorkspaceInvitationEmail(
      input.email,
      await workspaceNameForEmail(workspaceObjectId),
      token,
      7,
    );
    emailDelivered = true;
    await WorkspaceInvitationModel.updateOne(
      { _id: invitation._id, status: 'PENDING' },
      {
        $set: {
          lastDeliveryStatus: 'DELIVERED',
          lastDeliveryAttemptAt: new Date(),
        },
        $unset: { lastDeliveryErrorCode: '' },
      },
    );
  } catch {
    emailDelivered = false;
    await WorkspaceInvitationModel.updateOne(
      { _id: invitation._id, status: 'PENDING' },
      {
        $set: {
          lastDeliveryStatus: 'FAILED',
          lastDeliveryAttemptAt: new Date(),
          lastDeliveryErrorCode: 'EMAIL_DELIVERY_FAILED',
        },
      },
    );
    await WorkspaceAuditModel.create({
      workspaceId: workspaceObjectId,
      actorUserId: new Types.ObjectId(userId),
      targetEmail: input.email,
      action: 'INVITATION_DELIVERY_FAILED',
      details: { invitationId: invitation._id.toString() },
    });
  }
  return {
    id: invitation._id.toString(),
    email: invitation.email,
    role: invitation.role,
    status: invitation.status,
    expiresAt: invitation.expiresAt,
    emailDelivered,
  };
}

async function workspaceNameForEmail(workspaceId: Types.ObjectId): Promise<string> {
  const workspace = await BusinessWorkspaceModel.findById(workspaceId).select('name').lean();
  return workspace?.name ?? 'Your workspace';
}

export async function revokeWorkspaceInvitation(
  userId: string,
  workspaceId: string,
  invitationId: string,
) {
  const workspaceObjectId = await assertWorkspaceAccess(userId, workspaceId, ['OWNER', 'ADMIN']);
  const invitation = await WorkspaceInvitationModel.findOneAndUpdate(
    {
      _id: invitationId,
      workspaceId: workspaceObjectId,
      status: 'PENDING',
    },
    {
      $set: {
        status: 'REVOKED',
        revokedAt: new Date(),
      },
    },
    { new: true },
  );
  if (!invitation) throw new AppError(404, 'INVITATION_NOT_FOUND', 'Invitation not found');
  await WorkspaceAuditModel.create({
    workspaceId: workspaceObjectId,
    actorUserId: new Types.ObjectId(userId),
    targetEmail: invitation.email,
    action: 'INVITATION_REVOKED',
  });
  return { id: invitation._id.toString(), status: invitation.status };
}

export async function reissueWorkspaceInvitation(
  userId: string,
  workspaceId: string,
  invitationId: string,
) {
  const workspaceObjectId = await assertWorkspaceAccess(userId, workspaceId, ['OWNER', 'ADMIN']);
  const invitation = await WorkspaceInvitationModel.findOne({
    _id: invitationId,
    workspaceId: workspaceObjectId,
    status: 'PENDING',
  }).select('+tokenHash');
  if (!invitation) throw new AppError(404, 'INVITATION_NOT_FOUND', 'Invitation not found');
  if (invitation.expiresAt.getTime() <= Date.now()) {
    invitation.status = 'EXPIRED';
    await invitation.save();
    throw new AppError(410, 'INVITATION_EXPIRED', 'Invitation has expired');
  }

  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + WORKSPACE_INVITATION_EXPIRY_MS);
  const reissued = await WorkspaceInvitationModel.findOneAndUpdate(
    {
      _id: invitation._id,
      workspaceId: workspaceObjectId,
      status: 'PENDING',
      tokenHash: invitation.tokenHash,
    },
    {
      $set: {
        tokenHash: hashToken(token),
        expiresAt,
        lastDeliveryStatus: 'FAILED',
        lastDeliveryAttemptAt: new Date(),
      },
      $unset: { acceptanceClaimId: '', acceptanceClaimExpiresAt: '', acceptanceStartedAt: '' },
    },
    { new: true },
  );
  if (!reissued) throw new AppError(409, 'INVITATION_CHANGED', 'Invitation changed before reissue');
  if (reissued.acceptedAt || reissued.status !== 'PENDING') {
    throw new AppError(409, 'INVITATION_ALREADY_USED', 'Invitation cannot be reissued');
  }

  let emailDelivered = false;
  try {
    await sendWorkspaceInvitationEmail(
      reissued.email,
      await workspaceNameForEmail(workspaceObjectId),
      token,
      7,
    );
    emailDelivered = true;
  } catch {
    emailDelivered = false;
  }

  const deliveryStatus = emailDelivered ? 'DELIVERED' : 'FAILED';
  await WorkspaceInvitationModel.updateOne(
    { _id: reissued._id, status: 'PENDING', tokenHash: reissued.tokenHash },
    {
      $set: {
        lastDeliveryStatus: deliveryStatus,
        lastDeliveryAttemptAt: new Date(),
        ...(emailDelivered ? {} : { lastDeliveryErrorCode: 'EMAIL_DELIVERY_FAILED' }),
      },
      ...(emailDelivered ? { $unset: { lastDeliveryErrorCode: '' } } : {}),
    },
  );
  await WorkspaceAuditModel.create({
    workspaceId: workspaceObjectId,
    actorUserId: new Types.ObjectId(userId),
    targetEmail: reissued.email,
    action: emailDelivered ? 'INVITATION_REISSUE' : 'INVITATION_DELIVERY_FAILED',
    details: {
      invitationId: reissued._id.toString(),
      role: reissued.role,
      emailDelivered,
    },
  });
  return {
    id: reissued._id.toString(),
    email: reissued.email,
    role: reissued.role,
    status: reissued.status,
    expiresAt: reissued.expiresAt,
    emailDelivered,
  };
}

export async function changeWorkspaceMemberRole(
  userId: string,
  workspaceId: string,
  membershipId: string,
  input: ChangeWorkspaceMemberRoleInput,
) {
  const workspaceObjectId = await assertWorkspaceAccess(userId, workspaceId, ['OWNER', 'ADMIN']);
  const caller = await WorkspaceMembershipModel.findOne({
    workspaceId: workspaceObjectId,
    userId: new Types.ObjectId(userId),
    status: 'ACTIVE',
  }).lean();
  if (!caller) throw new AppError(403, 'WORKSPACE_PERMISSION_DENIED', 'Workspace permission denied');

  const target = await WorkspaceMembershipModel.findOne({
    _id: membershipId,
    workspaceId: workspaceObjectId,
  });
  if (!target) throw new AppError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership not found');
  if (target.role === 'OWNER') throw new AppError(403, 'OWNER_PROTECTED', 'The workspace owner cannot be changed');
  if (caller.role === 'ADMIN' && target.userId.toString() === userId) {
    throw new AppError(403, 'WORKSPACE_PERMISSION_DENIED', 'Administrators cannot change their own role');
  }

  const previousRole = target.role;
  const updated = await WorkspaceMembershipModel.findOneAndUpdate(
    {
      _id: membershipId,
      workspaceId: workspaceObjectId,
      role: previousRole,
      status: target.status,
    },
    { $set: { role: input.role } },
    { new: true },
  );
  if (!updated) throw new AppError(409, 'MEMBERSHIP_CHANGED', 'Membership changed during role update');
  await WorkspaceAuditModel.create({
    workspaceId: workspaceObjectId,
    actorUserId: new Types.ObjectId(userId),
    targetUserId: target.userId,
    action: 'MEMBERSHIP_ROLE_CHANGED',
    details: { previousRole, role: updated.role },
  });
  return {
    id: target._id.toString(),
    role: updated.role,
    status: updated.status,
  };
}

export async function removeWorkspaceMember(
  userId: string,
  workspaceId: string,
  membershipId: string,
) {
  const workspaceObjectId = await assertWorkspaceAccess(userId, workspaceId, ['OWNER', 'ADMIN']);
  const target = await WorkspaceMembershipModel.findOne({
    _id: membershipId,
    workspaceId: workspaceObjectId,
  });
  if (!target) throw new AppError(404, 'MEMBERSHIP_NOT_FOUND', 'Membership not found');
  if (target.role === 'OWNER') throw new AppError(403, 'OWNER_PROTECTED', 'The workspace owner cannot be removed');

  const removed = await WorkspaceMembershipModel.deleteOne({
    _id: membershipId,
    workspaceId: workspaceObjectId,
    role: target.role,
  });
  if (removed.deletedCount !== 1) {
    throw new AppError(409, 'MEMBERSHIP_CHANGED', 'Membership changed before removal');
  }
  await WorkspaceAuditModel.create({
    workspaceId: workspaceObjectId,
    actorUserId: new Types.ObjectId(userId),
    targetUserId: target.userId,
    action: 'MEMBERSHIP_REMOVED',
  });
  return { id: target._id.toString(), removed: true };
}

export async function acceptWorkspaceInvitation(token: string, userId: string) {
  const tokenHash = hashToken(token);
  const invitation = await WorkspaceInvitationModel.findOne({
    tokenHash,
    status: 'PENDING',
  }).select('+tokenHash');
  if (!invitation) throw new AppError(404, 'INVITATION_NOT_FOUND', 'Invitation not found');
  if (invitation.expiresAt.getTime() <= Date.now()) {
    invitation.status = 'EXPIRED';
    await invitation.save();
    throw new AppError(410, 'INVITATION_EXPIRED', 'Invitation has expired');
  }

  const user = await UserModel.findById(userId).select('email');
  if (!user || user.email.toLowerCase() !== invitation.email.toLowerCase()) {
    throw new AppError(403, 'INVITATION_EMAIL_MISMATCH', 'Invitation email does not match the authenticated user');
  }

  const claimId = randomUUID();
  const claimed = await WorkspaceInvitationModel.findOneAndUpdate(
    {
      _id: invitation._id,
      status: 'PENDING',
      expiresAt: { $gt: new Date() },
      tokenHash,
      $or: [
        { acceptanceClaimId: { $exists: false } },
        { acceptanceClaimExpiresAt: { $lte: new Date() } },
      ],
    },
    {
      $set: {
        acceptanceClaimId: claimId,
        acceptanceClaimExpiresAt: new Date(Date.now() + WORKSPACE_ACCEPTANCE_LEASE_MS),
        acceptanceStartedAt: new Date(),
        acceptedUserId: new Types.ObjectId(userId),
      },
    },
    { new: true },
  );
  if (!claimed) throw new AppError(409, 'INVITATION_ALREADY_USED', 'Invitation has already been claimed or used');

  const existing = await WorkspaceMembershipModel.findOne({
    workspaceId: invitation.workspaceId,
    userId: new Types.ObjectId(userId),
  });
  if (existing) {
    const recovered = await WorkspaceInvitationModel.updateOne(
      {
        _id: invitation._id,
        status: 'PENDING',
        acceptanceClaimId: claimId,
        acceptedUserId: new Types.ObjectId(userId),
      },
      {
        $set: {
          status: 'ACCEPTED',
          acceptedAt: new Date(),
          acceptanceCompletedAt: new Date(),
        },
        $unset: { acceptanceClaimId: '', acceptanceClaimExpiresAt: '', acceptanceStartedAt: '' },
      },
    );
    if (recovered.matchedCount !== 1) {
      throw new AppError(500, 'INVITATION_COMPLETION_FAILED', 'Invitation completion could not be recorded');
    }
    return {
      workspaceId: invitation.workspaceId.toString(),
      role: existing.role,
    };
  }

  await WorkspaceMembershipModel.updateOne(
    { workspaceId: invitation.workspaceId, userId: new Types.ObjectId(userId) },
    {
      $setOnInsert: {
        workspaceId: invitation.workspaceId,
        userId: new Types.ObjectId(userId),
        role: invitation.role,
        status: 'ACTIVE',
        invitedBy: invitation.invitedBy,
        joinedAt: new Date(),
      },
    },
    { upsert: true },
  );
  const completed = await WorkspaceInvitationModel.updateOne(
    {
      _id: invitation._id,
      status: 'PENDING',
      acceptanceClaimId: claimId,
      acceptedUserId: new Types.ObjectId(userId),
    },
    {
      $set: {
        status: 'ACCEPTED',
        acceptedAt: new Date(),
        acceptanceCompletedAt: new Date(),
      },
      $unset: { acceptanceClaimId: '', acceptanceClaimExpiresAt: '', acceptanceStartedAt: '' },
    },
  );
  if (completed.matchedCount !== 1) {
    throw new AppError(500, 'INVITATION_COMPLETION_FAILED', 'Invitation completion could not be recorded');
  }
  await WorkspaceAuditModel.create({
    workspaceId: invitation.workspaceId,
    actorUserId: new Types.ObjectId(userId),
    targetUserId: new Types.ObjectId(userId),
    targetEmail: invitation.email,
    action: 'INVITATION_ACCEPTED',
    details: { invitationId: invitation._id.toString(), role: invitation.role },
  });
  return {
    workspaceId: invitation.workspaceId.toString(),
    role: invitation.role,
  };
}

export async function createWorkspace(userId: string, input: CreateWorkspaceInput) {
  const baseSlug = slugify(input.name);
  let slug = baseSlug;
  let suffix = 1;
  while (await BusinessWorkspaceModel.exists({ slug })) {
    suffix += 1;
    slug = `${baseSlug}-${suffix}`;
  }

  let workspace;
  try {
    workspace = await BusinessWorkspaceModel.create({
      name: input.name,
      slug,
      status: 'ACTIVE',
      createdBy: new Types.ObjectId(userId),
    });
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    slug = `${baseSlug}-${randomUUID().slice(0, 8)}`;
    workspace = await BusinessWorkspaceModel.create({
      name: input.name,
      slug,
      status: 'ACTIVE',
      createdBy: new Types.ObjectId(userId),
    });
  }
  const membershipResult = await WorkspaceMembershipModel.updateOne(
    { workspaceId: workspace._id, userId: new Types.ObjectId(userId) },
    {
      $setOnInsert: {
        workspaceId: workspace._id,
        userId: new Types.ObjectId(userId),
        role: 'OWNER',
        status: 'ACTIVE',
        joinedAt: new Date(),
      },
    },
    { upsert: true },
  );
  if (!membershipResult.acknowledged) {
    const rollback = await BusinessWorkspaceModel.deleteOne({
      _id: workspace._id,
      createdBy: new Types.ObjectId(userId),
    });
    if (!rollback.acknowledged) {
      throw new AppError(500, 'WORKSPACE_CREATION_ROLLBACK_FAILED', 'Workspace creation rollback was not acknowledged.');
    }
    throw new AppError(500, 'WORKSPACE_CREATION_FAILED', 'Workspace membership could not be created.');
  }
  return {
    ...workspace.toObject(),
    id: workspace._id.toString(),
    role: 'OWNER',
  };
}

export async function listWorkspaceWebsites(userId: string, workspaceId: string) {
  await getAccessibleWorkspace(userId, workspaceId);
  return WebsiteModel.find({
    workspaceId: new Types.ObjectId(workspaceId),
    status: { $ne: 'ARCHIVED' },
  }).sort({ createdAt: -1 });
}

export async function assertWorkspaceAccess(
  userId: string,
  workspaceId: string,
  permittedRoles: WorkspaceMembershipRole[] = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'],
): Promise<Types.ObjectId> {
  assertObjectId(workspaceId);
  const workspaceObjectId = new Types.ObjectId(workspaceId);
  const membership = await WorkspaceMembershipModel.findOne({
    workspaceId: workspaceObjectId,
    userId: new Types.ObjectId(userId),
    status: 'ACTIVE',
    role: { $in: permittedRoles },
  }).lean();
  if (!membership) throw new AppError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  return workspaceObjectId;
}

export async function ensureWorkspaceForWebsite(userId: string, workspaceId: string): Promise<void> {
  await assertWorkspaceAccess(userId, workspaceId);
}

export async function ensureLegacyWorkspaces(userId: string): Promise<void> {
  const ownerObjectId = new Types.ObjectId(userId);
  const legacyWebsites = await WebsiteModel.find({
    ownerId: ownerObjectId,
    $or: [
      { workspaceId: { $exists: false } },
      { workspaceId: null },
      { workspaceMigrationClaimId: { $exists: true } },
    ],
  }).select('_id name workspaceId workspaceMigrationClaimId workspaceMigrationWorkspaceId').lean();

  for (const website of legacyWebsites) {
    await migrateLegacyWebsite(ownerObjectId, website);
  }
}

async function migrateLegacyWebsite(
  ownerId: Types.ObjectId,
  website: {
    _id: Types.ObjectId;
    name: string;
    workspaceId?: Types.ObjectId | null;
    workspaceMigrationClaimId?: string;
    workspaceMigrationWorkspaceId?: Types.ObjectId;
  },
): Promise<void> {
  let claimId = website.workspaceMigrationClaimId;
  let migrationWorkspaceId = website.workspaceMigrationWorkspaceId;

  if (!claimId || !migrationWorkspaceId) {
    claimId = resolveMigrationClaim(claimId, randomUUID());
    migrationWorkspaceId = migrationWorkspaceId ?? new Types.ObjectId();
    const claimed = await WebsiteModel.updateOne(
      {
        _id: website._id,
        ownerId,
        workspaceId: { $in: [null] },
        workspaceMigrationClaimId: { $exists: false },
      },
      {
        $set: {
          workspaceMigrationClaimId: claimId,
          workspaceMigrationWorkspaceId: migrationWorkspaceId,
        },
      },
    );
    if (claimed.matchedCount !== 1) {
      const current = await WebsiteModel.findById(website._id)
        .select('_id name workspaceId workspaceMigrationClaimId workspaceMigrationWorkspaceId')
        .lean();
      if (!current) return;
      if (current.workspaceId) return;
      if (!current.workspaceMigrationClaimId || !current.workspaceMigrationWorkspaceId) {
        throw new AppError(500, 'WORKSPACE_MIGRATION_FAILED', 'Legacy website migration could not be claimed safely.');
      }
      claimId = current.workspaceMigrationClaimId;
      migrationWorkspaceId = current.workspaceMigrationWorkspaceId;
    }
  }

  const slug = `${slugify(website.name)}-${randomUUID().slice(0, 8)}`;
  try {
    const workspaceResult = await BusinessWorkspaceModel.updateOne(
      { _id: migrationWorkspaceId },
      {
        $setOnInsert: {
          _id: migrationWorkspaceId,
          name: website.name,
          slug,
          status: 'ACTIVE',
          createdBy: ownerId,
        },
      },
      { upsert: true },
    );
    if (!workspaceResult.acknowledged) {
      throw new AppError(500, 'WORKSPACE_MIGRATION_FAILED', 'Workspace migration was not acknowledged.');
    }

    const membershipResult = await WorkspaceMembershipModel.updateOne(
      {
        workspaceId: migrationWorkspaceId,
        userId: ownerId,
      },
      {
        $setOnInsert: {
          workspaceId: migrationWorkspaceId,
          userId: ownerId,
          role: 'OWNER',
          status: 'ACTIVE',
          invitedBy: ownerId,
          joinedAt: new Date(),
        },
      },
      { upsert: true },
    );
    if (!membershipResult.acknowledged) {
      throw new AppError(500, 'WORKSPACE_MIGRATION_FAILED', 'Workspace membership migration was not acknowledged.');
    }

    const assigned = await WebsiteModel.updateOne(
      {
        _id: website._id,
        ownerId,
        workspaceMigrationClaimId: claimId,
        workspaceMigrationWorkspaceId: migrationWorkspaceId,
        workspaceId: { $in: [null] },
      },
      {
        $set: { workspaceId: migrationWorkspaceId },
        $unset: {
          workspaceMigrationClaimId: '',
          workspaceMigrationWorkspaceId: '',
        },
      },
    );
    if (assigned.matchedCount !== 1) {
      const current = await WebsiteModel.findById(website._id)
        .select('workspaceId workspaceMigrationClaimId')
        .lean();
      if (
        current?.workspaceId?.toString() === migrationWorkspaceId.toString() &&
        !current.workspaceMigrationClaimId
      ) {
        return;
      }
      throw new AppError(500, 'WORKSPACE_MIGRATION_FAILED', 'Legacy website migration could not be completed.');
    }
  } catch (error) {
    const current = await WebsiteModel.findById(website._id)
      .select('workspaceId workspaceMigrationClaimId workspaceMigrationWorkspaceId')
      .lean();
    if (
      current?.workspaceId?.toString() === migrationWorkspaceId.toString() &&
      !current.workspaceMigrationClaimId
    ) {
      return;
    }
    if (current?.workspaceId) {
      throw new AppError(500, 'WORKSPACE_MIGRATION_FAILED', 'Legacy website migration is assigned to another workspace.');
    }

    const recoverableClaim = current?.workspaceMigrationClaimId === claimId &&
      current.workspaceMigrationWorkspaceId?.toString() === migrationWorkspaceId.toString();
    if (!recoverableClaim) {
      throw new AppError(500, 'WORKSPACE_MIGRATION_FAILED', 'Legacy website migration claim changed during recovery.');
    }

    throw error instanceof AppError
      ? error
      : new AppError(500, 'WORKSPACE_MIGRATION_FAILED', 'Legacy website migration failed and can be retried.');
  }
}

export function isWorkspaceStatus(value: unknown): value is BusinessWorkspaceStatus {
  return typeof value === 'string' && ['ACTIVE', 'PAUSED', 'ARCHIVED'].includes(value);
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return slug || `workspace-${randomUUID().slice(0, 8)}`;
}

function assertObjectId(value: string): void {
  if (!Types.ObjectId.isValid(value)) {
    throw new AppError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found');
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}
