import { Types } from 'mongoose';
import { AppError } from '../middleware/error-handler.js';
import { WebsiteModel, type WebsiteDocument } from '../models/website.model.js';
import type { CreateWebsiteInput, UpdateWebsiteInput } from '../validators/website.validators.js';
import { generateTrackingId, normalizeWebsiteUrl } from '../utils/website.utils.js';
import { assertWorkspaceAccess, createWorkspace, ensureLegacyWorkspaces } from './workspace.service.js';
import { WorkspaceMembershipModel } from '../models/workspace-membership.model.js';
import { assertWebsiteAccess } from './analytics.service.js';

export async function createWebsite(ownerId: string, input: CreateWebsiteInput): Promise<WebsiteDocument> {
  let workspaceId: Types.ObjectId;
  if (input.workspaceId) {
    workspaceId = await assertWorkspaceAccess(ownerId, input.workspaceId, ['OWNER', 'ADMIN']);
  } else {
    const memberships = await WorkspaceMembershipModel.find({
      userId: new Types.ObjectId(ownerId),
      status: 'ACTIVE',
    }).select('workspaceId').lean();
    const existingWebsiteCount = await WebsiteModel.countDocuments({
      ownerId: new Types.ObjectId(ownerId),
    });
    if (memberships.length > 0 || existingWebsiteCount > 0) {
      throw new AppError(
        400,
        'WORKSPACE_SELECTION_REQUIRED',
        'Select an accessible workspace before creating another website.',
      );
    }
    if (input.allowPersonalWorkspace !== true) {
      throw new AppError(
        400,
        'PERSONAL_WORKSPACE_NOT_AUTHORIZED',
        'First-time website creation requires explicit personal-workspace authorization.',
      );
    }
    const workspace = await createWorkspace(ownerId, { name: input.name });
    workspaceId = new Types.ObjectId(workspace.id);
  }
  const normalized = normalizeWebsiteUrl(input.url);
  let trackingId = generateTrackingId();

  while (await WebsiteModel.exists({ trackingId })) {
    trackingId = generateTrackingId();
  }

  return WebsiteModel.create({
    ownerId: new Types.ObjectId(ownerId),
    workspaceId,
    name: input.name,
    ...normalized,
    trackingId,
    timezone: input.timezone,
    status: 'ACTIVE',
    pageInventoryDiscoveryStatus: 'pending',
    pageInventoryDiscoveryMessage: 'Initial page discovery is queued.',
  });
}

export async function listWebsites(ownerId: string): Promise<WebsiteDocument[]> {
  await ensureLegacyWorkspaces(ownerId);
  const memberships = await WorkspaceMembershipModel.find({
    userId: new Types.ObjectId(ownerId),
    status: 'ACTIVE',
  }).select('workspaceId').lean();
  const workspaceIds = memberships.map((membership) => membership.workspaceId);
  return WebsiteModel.find({
    $or: [
      { ownerId: new Types.ObjectId(ownerId) },
      { workspaceId: { $in: workspaceIds } },
    ],
    status: { $ne: 'ARCHIVED' },
  }).sort({ createdAt: -1 });
}

export async function getWebsite(ownerId: string, websiteId: string): Promise<WebsiteDocument> {
  assertObjectId(websiteId);
  const ownedWebsiteId = await assertWebsiteAccess(ownerId, websiteId);
  const website = await WebsiteModel.findById(ownedWebsiteId);
  if (!website) {
    throw new AppError(404, 'WEBSITE_NOT_FOUND', 'Website not found');
  }

  return website;
}

export async function updateWebsite(
  ownerId: string,
  websiteId: string,
  input: UpdateWebsiteInput,
): Promise<WebsiteDocument> {
  assertObjectId(websiteId);
  const updates: Record<string, string> = { ...input };

  if (input.url) {
    const normalized = normalizeWebsiteUrl(input.url);
    updates.url = normalized.url;
    updates.domain = normalized.domain;
  }

  const ownedWebsiteId = await assertWebsiteAccess(ownerId, websiteId, ['OWNER', 'ADMIN']);
  const website = await WebsiteModel.findOneAndUpdate(
    { _id: ownedWebsiteId },
    { $set: updates },
    { new: true, runValidators: true },
  );

  if (!website) {
    throw new AppError(404, 'WEBSITE_NOT_FOUND', 'Website not found');
  }

  return website;
}

export async function archiveWebsite(ownerId: string, websiteId: string): Promise<void> {
  assertObjectId(websiteId);
  const ownedWebsiteId = await assertWebsiteAccess(ownerId, websiteId, ['OWNER', 'ADMIN']);
  const result = await WebsiteModel.updateOne(
    { _id: ownedWebsiteId },
    { $set: { status: 'ARCHIVED' } },
  );

  if (result.matchedCount === 0) {
    throw new AppError(404, 'WEBSITE_NOT_FOUND', 'Website not found');
  }
}

function assertObjectId(value: string): void {
  if (!Types.ObjectId.isValid(value)) {
    throw new AppError(404, 'WEBSITE_NOT_FOUND', 'Website not found');
  }
}