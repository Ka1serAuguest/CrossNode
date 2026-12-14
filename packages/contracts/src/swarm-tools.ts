import { z } from 'zod';
import { modelIdentifierSchema } from './model-identifier.ts';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);

export const SWARM_LIMIT_MAX_SPAWN_BATCH = 8;
export const SWARM_LIMIT_MAX_BODY_CHARS = 16_000;
export const SWARM_LIMIT_MAX_BRIEF_CHARS = SWARM_LIMIT_MAX_BODY_CHARS;
export const SWARM_LIMIT_MAX_TASK_CHARS = 4_000;
export const SWARM_LIMIT_MAX_SUMMARY_CHARS = 1_000;
export const SWARM_LIMIT_MAX_DECISIONS = 64;
export const SWARM_LIMIT_MAX_DECISION_CHARS = 1_000;
export const SWARM_LIMIT_MAX_WORKSTREAMS = 64;

export const swarmMemberNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const swarmRoleSchema = z.enum(['coordinator', 'worker']);
export const swarmDepthSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);
export const swarmPermissionSchema = z.enum(['read_only', 'workspace_full']);
export const swarmWorkspaceModeSchema = z.enum(['inherit', 'worktree', 'target_checkout']);
export const swarmContextModeSchema = z.enum(['fresh', 'fork']);
export const swarmReasoningEffortSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/);
export const swarmPostKindSchema = z.enum([
  'brief',
  'directive',
  'handoff',
  'question',
  'blocker',
  'review_request',
  'result',
  'ack',
  'status_update',
]);
export const swarmPostPrioritySchema = z.enum(['normal', 'urgent']);
export const swarmWorktreeActionSchema = z.enum([
  'require_landed',
  'keep_branch',
  'force_discard',
]);
export const swarmWorkstreamStatusSchema = z.enum([
  'pending',
  'in_progress',
  'review',
  'verified',
  'blocked',
  'landed',
  'failed',
  'cancelled',
]);
export const swarmWorkstreamSchema = z
  .object({
    id,
    title: z.string().trim().min(1).max(200),
    owner: swarmMemberNameSchema.nullable().optional(),
    status: swarmWorkstreamStatusSchema,
    checkout_id: id.nullable().optional(),
    verified_tree_oid: z
      .string()
      .regex(/^(?:sha256:)?[a-fA-F0-9]{7,64}$/)
      .nullable()
      .optional(),
    summary: z.string().trim().max(SWARM_LIMIT_MAX_SUMMARY_CHARS).optional(),
  })
  .strict();

export const swarmGrantSchema = z
  .object({
    swarm_id: id,
    member_id: id,
    member_name: swarmMemberNameSchema,
    role: swarmRoleSchema,
    depth: swarmDepthSchema,
    unattended: z.boolean(),
  })
  .strict();
export type SwarmGrantMetadata = z.infer<typeof swarmGrantSchema>;

export const swarmToolNames = [
  'swarm_status',
  'swarm_post',
  'swarm_read_board',
  'swarm_inspect_evidence',
  'swarm_models',
  'swarm_spawn',
  'swarm_switch_model',
  'swarm_cancel_turn',
  'swarm_kill',
  'swarm_schedule',
  'swarm_overview_update',
  'swarm_land_plan',
  'swarm_land_execute',
] as const;
export type SwarmToolName = (typeof swarmToolNames)[number];

export const SWARM_MUTATING_TOOL_NAMES = [
  'swarm_post',
  'swarm_spawn',
  'swarm_switch_model',
  'swarm_cancel_turn',
  'swarm_kill',
  'swarm_schedule',
  'swarm_overview_update',
  'swarm_land_execute',
] as const;

const scheduleFields = {
  name: z.string().trim().min(1).max(80).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
  target_name: swarmMemberNameSchema.optional(),
  delay_seconds: z.number().int().min(5).max(86400).optional(),
  interval_seconds: z.number().int().min(15).max(86400).optional(),
  cron: z.string().trim().min(9).max(100).optional(),
  max_runs: z.number().int().min(1).max(100).optional(),
  cancel_on_message: swarmMemberNameSchema.optional(),
  exact_timing: z.boolean().optional(),
  is_daemon: z.boolean().optional(),
};

const scheduleShape = z.object(scheduleFields);
export const scheduleCreateSchema = z.object({
  ...scheduleFields,
  idempotency_key: id,
  prompt: z.string().trim().min(1).max(4000),
}).strict().superRefine(validateSchedule);

function validateSchedule(value: z.infer<typeof scheduleShape>, ctx: z.RefinementCtx) {
  if ([value.delay_seconds, value.interval_seconds, value.cron].filter(v => v !== undefined).length !== 1)
    ctx.addIssue({ code: 'custom', path: ['delay_seconds'], message: 'Choose exactly one timer trigger.' });
  if (value.delay_seconds === undefined && value.cancel_on_message && value.cancel_on_message !== 'never')
    ctx.addIssue({ code: 'custom', path: ['cancel_on_message'], message: 'Only one-shot timers support early cancellation.' });
  if (value.delay_seconds !== undefined && (value.is_daemon || (value.max_runs ?? 1) > 1))
    ctx.addIssue({ code: 'custom', path: ['delay_seconds'], message: 'A one-shot timer runs once.' });
}

export const swarmToolSchemas = {
  swarm_status: z.object({ include_killed: z.boolean().optional() }).strict(),
  swarm_post: z
    .object({
      idempotency_key: id,
      kind: swarmPostKindSchema,
      body: z.string().trim().min(1).max(SWARM_LIMIT_MAX_BODY_CHARS),
      mentions: z.preprocess(value => value === '' ? [] : value, z.array(swarmMemberNameSchema).max(32)).default([]),
      priority: swarmPostPrioritySchema.default('normal'),
      reply_to_seq: z.number().int().positive().optional(),
      evidence_op_ids: z.preprocess((value) => value === '' ? [] : value, z.array(id).max(50)).default([]),
      artifact_ids: z.preprocess(value => value === '' ? [] : value, z.array(id).max(20)).default([]),
      interrupt_if_unsteerable: z.boolean().default(false),
    })
    .strict(),
  swarm_read_board: z
    .object({
      from_seq: z.number().int().min(0).optional(),
      to_seq: z.number().int().positive().optional(),
      limit: z.number().int().min(1).max(200).default(50),
      sender: swarmMemberNameSchema.optional(),
      mentions_me: z.boolean().optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.from_seq === undefined ||
        value.to_seq === undefined ||
        value.to_seq >= value.from_seq,
      { message: 'to_seq must be greater than or equal to from_seq.' },
    ),
  swarm_inspect_evidence: z
    .object({
      member_name: swarmMemberNameSchema,
      op_id: id.optional(),
      include_output: z.boolean().default(false),
      stdout_offset: z.number().int().min(0).default(0),
      stderr_offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(65536).default(16384),
    })
    .strict(),
  swarm_models: z
    .object({
      target_name: swarmMemberNameSchema.optional(),
    })
    .strict(),
  swarm_spawn: z
    .object({
      idempotency_key: id,
      name: swarmMemberNameSchema,
      brief: z.string().trim().min(1).max(SWARM_LIMIT_MAX_BRIEF_CHARS),
      permission: swarmPermissionSchema,
      workspace: swarmWorkspaceModeSchema.default('inherit'),
      target_checkout_id: id.optional(),
      authorized_slot_id: id.optional(),
      model: modelIdentifierSchema.optional(),
      reasoning_effort: swarmReasoningEffortSchema.optional(),
      context_mode: swarmContextModeSchema.default('fresh'),
      fork_from: swarmMemberNameSchema.optional(),
      n: z.number().int().min(1).max(SWARM_LIMIT_MAX_SPAWN_BATCH).optional(),
      tasks: z
        .array(z.string().trim().min(1).max(SWARM_LIMIT_MAX_TASK_CHARS))
        .min(1)
        .max(SWARM_LIMIT_MAX_SPAWN_BATCH)
        .optional(),
      artifact_ids: z.preprocess(value => value === '' ? [] : value, z.array(id).max(32)).default([]),
    })
    .strict()
    .refine((value) => !(value.n !== undefined && value.tasks !== undefined), {
      message: 'Provide at most one of n or tasks.',
    })
    .refine((value) => !(value.workspace === 'target_checkout' && !value.target_checkout_id), {
      message: 'target_checkout_id is required when workspace is target_checkout.',
    }),
  swarm_switch_model: z
    .object({
      idempotency_key: id,
      target_name: swarmMemberNameSchema,
      model: modelIdentifierSchema.optional(),
      reasoning_effort: swarmReasoningEffortSchema.nullable().optional(),
      cancel_active_turn: z.boolean().optional(),
      reason: z.string().trim().min(1).max(2000),
    })
    .strict()
    .refine((value) => value.model !== undefined || value.reasoning_effort !== undefined, {
      message: 'Provide at least one of model or reasoning_effort.',
    }),
  swarm_cancel_turn: z
    .object({
      idempotency_key: id,
      target_name: swarmMemberNameSchema,
      reason: z.string().trim().min(1).max(2000),
    })
    .strict(),
  swarm_kill: z
    .object({
      idempotency_key: id,
      target_name: swarmMemberNameSchema,
      worktree_action: swarmWorktreeActionSchema.default('require_landed'),
    })
    .strict(),
  swarm_schedule: z
    .object({
      action: z.enum(['create', 'list', 'cancel']),
      idempotency_key: id.optional(),
      ...scheduleFields,
      schedule_id: id.optional(),
      include_inactive: z.boolean().optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.action === 'create') {
        if (!value.idempotency_key) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['idempotency_key'],
            message: 'idempotency_key is required when action="create".',
          });
        }
        if (!value.prompt) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['prompt'],
            message: 'prompt is required when action="create".',
          });
        }
        if (value.schedule_id !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['schedule_id'],
            message: 'schedule_id is only allowed when action="cancel".',
          });
        }
        validateSchedule(value, ctx);
      } else if (value.action === 'cancel') {
        if (!value.idempotency_key) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['idempotency_key'],
            message: 'idempotency_key is required when action="cancel".',
          });
        }
        if (!value.schedule_id) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['schedule_id'],
            message: 'schedule_id is required when action="cancel".',
          });
        }
      }
    }),
  swarm_overview_update: z
    .object({
      idempotency_key: id,
      title: z.string().trim().min(1).max(200).optional(),
      goal: z.string().trim().min(1).max(4000).optional(),
      workstreams: z.array(swarmWorkstreamSchema).max(SWARM_LIMIT_MAX_WORKSTREAMS).optional(),
      decisions: z
        .array(z.string().trim().min(1).max(SWARM_LIMIT_MAX_DECISION_CHARS))
        .max(SWARM_LIMIT_MAX_DECISIONS)
        .optional(),
    })
    .strict(),
  swarm_land_plan: z
    .object({
      member_names: z.array(swarmMemberNameSchema).min(1).max(32),
    })
    .strict(),
  swarm_land_execute: z
    .object({
      idempotency_key: id,
      member_names: z.array(swarmMemberNameSchema).min(1).max(32),
      stage_only: z.boolean().default(false),
      allow_stale_verification: z.boolean().default(false),
    })
    .strict(),
} as const;
