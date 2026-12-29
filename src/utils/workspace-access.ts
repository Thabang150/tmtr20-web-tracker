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
): boolean {
  return ownerId === userId || hasActiveWorkspaceMembership(workspaceMembership);
}
