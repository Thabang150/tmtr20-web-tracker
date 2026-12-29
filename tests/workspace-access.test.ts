import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canUserAccessWebsite,
  hasActiveWorkspaceMembership,
  isMigrationComplete,
  isPersonalWorkspaceAuthorizationExplicit,
  needsLegacyWorkspaceMigration,
  needsExplicitWorkspaceSelection,
  resolveMigrationClaim,
} from '../src/utils/workspace-access.js';

test('workspace owner access is independent of global user role', () => {
  assert.equal(hasActiveWorkspaceMembership({ role: 'OWNER', status: 'ACTIVE' }), true);
  assert.equal(hasActiveWorkspaceMembership({ role: 'VIEWER', status: 'ACTIVE' }), true);
  assert.equal(hasActiveWorkspaceMembership({ role: 'MEMBER', status: 'SUSPENDED' }), false);
});

test('only website owner or active workspace membership can access a website', () => {
  assert.equal(canUserAccessWebsite('owner', 'owner', null), true);
  assert.equal(
    canUserAccessWebsite('owner', 'member', { role: 'MEMBER', status: 'ACTIVE' }),
    true,
  );
  assert.equal(
    canUserAccessWebsite('owner', 'member', { role: 'MEMBER', status: 'SUSPENDED' }),
    false,
  );
  assert.equal(canUserAccessWebsite('owner', 'other', null), false);
});

test('workspace write roles can be restricted independently', () => {
  assert.equal(
    hasActiveWorkspaceMembership({ role: 'VIEWER', status: 'ACTIVE' }, ['OWNER', 'ADMIN']),
    false,
  );
  assert.equal(
    hasActiveWorkspaceMembership({ role: 'ADMIN', status: 'ACTIVE' }, ['OWNER', 'ADMIN']),
    true,
  );
});

test('missing and null workspace identifiers both require legacy migration', () => {
  assert.equal(needsLegacyWorkspaceMigration(undefined), true);
  assert.equal(needsLegacyWorkspaceMigration(null), true);
  assert.equal(needsLegacyWorkspaceMigration('workspace-id'), false);
});

test('concurrent migration attempts reuse the existing claim', () => {
  assert.equal(resolveMigrationClaim(undefined, 'claim-a'), 'claim-a');
  assert.equal(resolveMigrationClaim('claim-a', 'claim-b'), 'claim-a');
});

test('partial migration state is retryable until assignment is complete', () => {
  assert.equal(isMigrationComplete(undefined, 'claim-a'), false);
  assert.equal(isMigrationComplete(null, 'claim-a'), false);
  assert.equal(isMigrationComplete('workspace-a', 'claim-a'), false);
  assert.equal(isMigrationComplete('workspace-a', undefined), true);
});

test('OWNER and ADMIN can perform writes while MEMBER and VIEWER cannot', () => {
  for (const role of ['OWNER', 'ADMIN'] as const) {
    assert.equal(
      canUserAccessWebsite('owner', 'member', { role, status: 'ACTIVE' }, ['OWNER', 'ADMIN']),
      true,
    );
  }
  for (const role of ['MEMBER', 'VIEWER'] as const) {
    assert.equal(
      canUserAccessWebsite('owner', 'member', { role, status: 'ACTIVE' }, ['OWNER', 'ADMIN']),
      false,
    );
  }
});

test('MEMBER and VIEWER retain read access', () => {
  for (const role of ['MEMBER', 'VIEWER'] as const) {
    assert.equal(
      canUserAccessWebsite('owner', 'member', { role, status: 'ACTIVE' }),
      true,
    );
  }
});

test('cross-workspace membership is not enough to access a website', () => {
  assert.equal(
    canUserAccessWebsite('owner', 'member', { role: 'OWNER', status: 'ACTIVE' }),
    true,
  );
  assert.equal(canUserAccessWebsite('owner', 'member', null), false);
});

test('workspace selection is required for additional website creation', () => {
  assert.equal(needsExplicitWorkspaceSelection(true, false), false);
  assert.equal(needsExplicitWorkspaceSelection(false, true), true);
  assert.equal(needsExplicitWorkspaceSelection(true, true), false);
});

test('personal workspace authorization is explicit', () => {
  assert.equal(isPersonalWorkspaceAuthorizationExplicit(false), false);
  assert.equal(isPersonalWorkspaceAuthorizationExplicit(true), true);
});
