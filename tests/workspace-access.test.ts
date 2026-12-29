import assert from 'node:assert/strict';
import test from 'node:test';
import { canUserAccessWebsite, hasActiveWorkspaceMembership } from '../src/utils/workspace-access.js';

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
