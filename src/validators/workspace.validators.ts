import { z } from 'zod';

export const createWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(150),
});

export const updateWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(150),
}).strict();

export const inviteWorkspaceMemberSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: z.enum(['ADMIN', 'MEMBER', 'VIEWER']),
}).strict();

export const changeWorkspaceMemberRoleSchema = z.object({
  role: z.enum(['ADMIN', 'MEMBER', 'VIEWER']),
}).strict();

export type CreateWorkspaceInput = z.infer<typeof createWorkspaceSchema>;
export type UpdateWorkspaceInput = z.infer<typeof updateWorkspaceSchema>;
export type InviteWorkspaceMemberInput = z.infer<typeof inviteWorkspaceMemberSchema>;
export type ChangeWorkspaceMemberRoleInput = z.infer<typeof changeWorkspaceMemberRoleSchema>;
