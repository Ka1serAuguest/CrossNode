import { z } from 'zod';
import { id } from '../../contracts/src/index.ts';
import { resetCreditRequestFields } from '../../contracts/src/dashboard.ts';

const dashboardTargetFields = {
  project_id: id,
  conversation_id: id.optional(),
  team_conversation_id: id.optional(),
  session_id: id.optional(),
  agent_profile_id: id.optional(),
  swarm_id: id.optional(),
  swarm_member_name: z.string().trim().min(1).max(64).optional(),
};

type DashboardTarget = {
  conversation_id?: string;
  team_conversation_id?: string;
  session_id?: string;
  swarm_id?: string;
  swarm_member_name?: string;
};
const swarmTargetPaired = (p: DashboardTarget) =>
  Boolean(p.swarm_id) === Boolean(p.swarm_member_name);
const oneTarget = (p: DashboardTarget) => {
  const baseCount = [p.conversation_id, p.team_conversation_id, p.session_id].filter(Boolean).length;
  if (p.swarm_id && p.swarm_member_name) {
    return baseCount <= 1 && !p.team_conversation_id && !p.session_id;
  }
  return baseCount === 1;
};

export const dashboardTargetSchema = z
  .object(dashboardTargetFields)
  .strict()
  .refine(swarmTargetPaired, 'Provide both swarm_id and swarm_member_name together.')
  .refine(oneTarget, 'Choose exactly one conversation, team conversation, or session.');

/**
 * `trigger: 'popover_open'` marks a read caused by the owner opening a usage popover. It may
 * refresh a stale account reading once (rate-limit safe); ordinary polls never do for Claude.
 */
export const dashboardGetSchema = z
  .object({
    ...dashboardTargetFields,
    trigger: z.enum(['popover_open']).optional(),
  })
  .strict()
  .refine(swarmTargetPaired, 'Provide both swarm_id and swarm_member_name together.')
  .refine(oneTarget, 'Choose exactly one conversation, team conversation, or session.');

export const dashboardProcedures = {
  'dashboard.get': dashboardGetSchema,
  'dashboard.quota.refresh': dashboardTargetSchema,
  'dashboard.quota.consume_reset_credit': dashboardTargetSchema.safeExtend(resetCreditRequestFields),
  'dashboard.profile_quota': z.object({
    project_id: id,
    agent_profile_id: id,
    refresh: z.boolean().default(false),
  }).strict(),
  'dashboard.capabilities': z.object({}).strict(),
  'dashboard.events': z.object({
    project_id: id,
    after: z.number().int().nonnegative().default(0),
    epoch: z.string().min(1).max(100).optional(),
    limit: z.number().int().min(1).max(100).default(50),
  }).strict(),
} as const;
