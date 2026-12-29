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

export function canChangeWorkspaceRole(
  actorRole: WorkspaceMembershipRole,
  targetRole: WorkspaceMembershipRole,
  nextRole: WorkspaceMembershipRole,
): boolean {
  if (targetRole === 'OWNER' || nextRole === 'OWNER') return false;
  return actorRole === 'OWNER' || actorRole === 'ADMIN';
}

export function canRemoveWorkspaceMember(
  actorRole: WorkspaceMembershipRole,
  targetRole: WorkspaceMembershipRole,
): boolean {
  return targetRole !== 'OWNER' && (actorRole === 'OWNER' || actorRole === 'ADMIN');
}

export function isInvitationExpired(expiresAt: Date): boolean {
  return expiresAt.getTime() <= Date.now();
}

export function isInvitationTokenOneTimeUse(status: string): boolean {
  return status === 'PENDING';
}

export function needsExplicitWorkspaceSelection(
  hasWorkspaceSelection: boolean,
  hasExistingAccountData: boolean,
): boolean {
  return !hasWorkspaceSelection && hasExistingAccountData;
}

export function isPersonalWorkspaceAuthorizationExplicit(value: boolean): boolean {
  return value === true;
}
