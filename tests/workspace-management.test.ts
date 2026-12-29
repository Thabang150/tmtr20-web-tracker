import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canChangeWorkspaceRole,
  canRemoveWorkspaceMember,
  isInvitationExpired,
  isInvitationTokenOneTimeUse,
} from '../src/utils/workspace-access.js';

test('owner and admin can manage workspace members', () => {
  assert.equal(canChangeWorkspaceRole('OWNER', 'MEMBER', 'ADMIN'), true);
  assert.equal(canChangeWorkspaceRole('ADMIN', 'MEMBER', 'VIEWER'), true);
});

test('member and viewer cannot manage workspace members', () => {
  assert.equal(canChangeWorkspaceRole('MEMBER', 'VIEWER', 'ADMIN'), false);
  assert.equal(canChangeWorkspaceRole('VIEWER', 'MEMBER', 'MEMBER'), false);
});

test('owner cannot be removed or changed', () => {
  assert.equal(canRemoveWorkspaceMember('OWNER', 'OWNER'), false);
  assert.equal(canChangeWorkspaceRole('OWNER', 'OWNER', 'ADMIN'), false);
  assert.equal(canRemoveWorkspaceMember('ADMIN', 'ADMIN'), true);
});

test('expired invitations are rejected', () => {
  assert.equal(isInvitationExpired(new Date(Date.now() - 1)), true);
  assert.equal(isInvitationExpired(new Date(Date.now() + 60_000)), false);
});

test('accepted invitation state is single-use', () => {
  assert.equal(isInvitationTokenOneTimeUse('PENDING'), true);
  assert.equal(isInvitationTokenOneTimeUse('ACCEPTED'), false);
  assert.equal(isInvitationTokenOneTimeUse('REVOKED'), false);
  assert.equal(isInvitationTokenOneTimeUse('EXPIRED'), false);
});
