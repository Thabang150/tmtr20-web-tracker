import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError } from '../middleware/error-handler.js';
import { BusinessWorkspaceModel, type BusinessWorkspaceStatus } from '../models/business-workspace.model.js';
import { WorkspaceMembershipModel, type WorkspaceMembershipRole } from '../models/workspace-membership.model.js';
import { WebsiteModel } from '../models/website.model.js';
import type { CreateWorkspaceInput } from '../validators/workspace.validators.js';
import { resolveMigrationClaim } from '../utils/workspace-access.js';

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
  } catch {
    const current = await WebsiteModel.findById(website._id)
      .select('workspaceId workspaceMigrationClaimId')
      .lean();
    if (current?.workspaceId?.toString() === migrationWorkspaceId.toString()) {
      if (current.workspaceMigrationClaimId) {
        const cleanup = await WebsiteModel.updateOne(
          { _id: website._id, ownerId, workspaceId: migrationWorkspaceId },
          {
            $unset: {
              workspaceMigrationClaimId: '',
              workspaceMigrationWorkspaceId: '',
            },
          },
        );
        if (cleanup.matchedCount !== 1) {
          throw new AppError(500, 'WORKSPACE_MIGRATION_RECOVERY_FAILED', 'Completed migration claim could not be cleared.');
        }
      }
      return;
    }
    await rollbackLegacyWebsiteMigration(
      website._id,
      ownerId,
      migrationWorkspaceId,
      claimId,
    );
    throw new AppError(500, 'WORKSPACE_MIGRATION_FAILED', 'Legacy website migration failed and was reset for retry.');
  }
}

async function rollbackLegacyWebsiteMigration(
  websiteId: Types.ObjectId,
  ownerId: Types.ObjectId,
  migrationWorkspaceId: Types.ObjectId,
  claimId: string,
): Promise<void> {
  const membershipRollback = await WorkspaceMembershipModel.deleteOne({
    workspaceId: migrationWorkspaceId,
    userId: ownerId,
  });
  const workspaceRollback = await BusinessWorkspaceModel.deleteOne({
    _id: migrationWorkspaceId,
    createdBy: ownerId,
  });
  const claimRollback = await WebsiteModel.updateOne(
    {
      _id: websiteId,
      ownerId,
      workspaceMigrationClaimId: claimId,
    },
    {
      $unset: {
        workspaceMigrationClaimId: '',
        workspaceMigrationWorkspaceId: '',
      },
    },
  );
  if (
    !membershipRollback.acknowledged ||
    !workspaceRollback.acknowledged ||
    !claimRollback.acknowledged
  ) {
    throw new AppError(500, 'WORKSPACE_MIGRATION_ROLLBACK_FAILED', 'Migration rollback was not acknowledged.');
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
