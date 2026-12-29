import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError } from '../middleware/error-handler.js';
import { BusinessWorkspaceModel, type BusinessWorkspaceStatus } from '../models/business-workspace.model.js';
import { WorkspaceMembershipModel, type WorkspaceMembershipRole } from '../models/workspace-membership.model.js';
import { WebsiteModel } from '../models/website.model.js';
import type { CreateWorkspaceInput } from '../validators/workspace.validators.js';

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

  const workspace = await BusinessWorkspaceModel.create({
    name: input.name,
    slug,
    status: 'ACTIVE',
    createdBy: new Types.ObjectId(userId),
  });
  await WorkspaceMembershipModel.create({
    workspaceId: workspace._id,
    userId: new Types.ObjectId(userId),
    role: 'OWNER',
    status: 'ACTIVE',
    joinedAt: new Date(),
  });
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
  const legacyWebsites = await WebsiteModel.find({
    ownerId: new Types.ObjectId(userId),
    workspaceId: { $exists: false },
  }).select('_id name').lean();

  for (const website of legacyWebsites) {
    const slugBase = slugify(website.name);
    let slug = `${slugBase}-${randomUUID().slice(0, 8)}`;
    while (await BusinessWorkspaceModel.exists({ slug })) {
      slug = `${slugBase}-${randomUUID().slice(0, 8)}`;
    }
    const workspace = await BusinessWorkspaceModel.create({
      name: website.name,
      slug,
      status: 'ACTIVE',
      createdBy: new Types.ObjectId(userId),
    });
    await WorkspaceMembershipModel.create({
      workspaceId: workspace._id,
      userId: new Types.ObjectId(userId),
      role: 'OWNER',
      status: 'ACTIVE',
      joinedAt: new Date(),
    });
    await WebsiteModel.updateOne(
      { _id: website._id, ownerId: new Types.ObjectId(userId), workspaceId: { $exists: false } },
      { $set: { workspaceId: workspace._id } },
    );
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
