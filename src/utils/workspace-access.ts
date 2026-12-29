import type { WorkspaceMembershipRole, WorkspaceMembershipStatus } from '../models/workspace-membership.model.js';

export type WorkspaceAccessMembership = {
  role: WorkspaceMembershipRole;
  status: WorkspaceMembershipStatus;
};

export function hasActiveWorkspaceMembership(
  membership: WorkspaceAccessMembership | null,
  permittedRoles: WorkspaceMembershipRole[] = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'],
): boolean {
  return Boolean(
    membership &&
    membership.status === 'ACTIVE' &&
    permittedRoles.includes(membership.role),
  );
}

export function canUserAccessWebsite(
  ownerId: string,
  userId: string,
  workspaceMembership: WorkspaceAccessMembership | null,
  permittedRoles: WorkspaceMembershipRole[] = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'],
): boolean {
  return ownerId === userId || hasActiveWorkspaceMembership(workspaceMembership, permittedRoles);
}

export function needsLegacyWorkspaceMigration(workspaceId: unknown): boolean {
  return workspaceId === undefined || workspaceId === null;
}

export function resolveMigrationClaim(
  existingClaimId: string | undefined,
  candidateClaimId: string,
): string {
  return existingClaimId || candidateClaimId;
}

export function isMigrationComplete(
  workspaceId: unknown,
  migrationClaimId: unknown,
): boolean {
  return workspaceId !== undefined && workspaceId !== null && !migrationClaimId;
}
