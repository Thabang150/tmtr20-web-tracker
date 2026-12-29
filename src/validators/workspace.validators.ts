import { z } from 'zod';

export const createWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(150),
});

export type CreateWorkspaceInput = z.infer<typeof createWorkspaceSchema>;
