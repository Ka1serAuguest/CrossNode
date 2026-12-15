import { z } from 'zod';

const count = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER);
const percent = z.number().finite().min(0).max(100);
const timestamp = z.string().datetime({ offset: true });
export const dashboardQuality = z.enum(['reported', 'estimated', 'unavailable']);
export const dashboardContextCategoryIdSchema = z.enum([
  'system_prompt',
  'system_tools',
  'mcp_tools',
  'mcp_instructions',
  'skills',
  'memory',
  'messages',
  'autocompact_buffer',
  'free',
  'deferred_mcp_tools',
  'deferred_system_tools',
  'other',
]);
export const dashboardContextCategorySchema = z.object({
  id: dashboardContextCategoryIdSchema,
  label: z.string().max(120).optional(),
  tokens: count,
  kind: z.enum(['used', 'free', 'buffer', 'deferred']),
  quality: z.enum(['reported', 'estimated']),
}).strict();
export const dashboardContextBreakdownSchema = z.object({
  basis: z.enum(['native', 'estimated']),
  categories: z.array(dashboardContextCategorySchema).max(32),
  details: z.object({
    mcp_tools: z.array(z.object({
      server: z.string().max(120),
      name: z.string().max(160),
      tokens: count,
      deferred: z.boolean().optional(),
    }).strict()).max(128).optional(),
    memory_files: z.array(z.object({
      path: z.string().max(400),
      tokens: count,
    }).strict()).max(64).optional(),
    skills: z.object({
      total: count,
      included: count,
      tokens: count,
    }).strict().optional(),
    message_breakdown: z.object({
      tool_call_tokens: count,
      tool_result_tokens: count,
      attachment_tokens: count,
      assistant_tokens: count,
      user_tokens: count,
    }).strict().optional(),
  }).strict().optional(),
}).strict();
export const dashboardContextSchema = z.object({
  used_tokens: count.nullable(),
  window_tokens: count.positive().nullable(),
  used_percent: percent.nullable(),
  quality: dashboardQuality,
  reason: z.enum(['not_reported', 'compacting', 'compacted', 'model_changed', 'unsupported']).optional(),
  breakdown: dashboardContextBreakdownSchema.optional(),
}).strict();
export const dashboardSpeedSchema = z.object({
  tokens_per_second: count.nullable(),
  output_tokens: count.nullable(),
  duration_ms: count.nullable(),
  quality: dashboardQuality,
  phase: z.enum(['streaming', 'complete', 'idle']),
  basis: z.enum(['generation', 'turn']),
  /** Recent completed model calls, oldest first; independent of the turn aggregate. */
  samples: z.array(z.object({
    tokens_per_second: count,
    output_tokens: count,
    /** Completion time (ms since epoch, reporting node). It identifies a call across repeated updates and
     *  runtime restarts, so the coordinator can keep one history per conversation. */
    at: count.optional(),
  }).strict()).max(24).optional(),
}).strict();
export const dashboardQuotaSchema = z.object({
  reset_credits: z.object({
    available_count: z.number().int().nonnegative(),
    credits: z.array(z.object({
      id: z.string(), title: z.string().optional(), description: z.string().optional(),
      reset_type: z.string().optional(), status: z.string().optional(),
      granted_at: z.string().optional(), expires_at: z.string().optional(),
    })).optional(),
  }).optional(),
  status: z.enum(['available', 'unavailable', 'error']),
  // Opaque provider-side identifier only; never an email, token, or API key.
  account_key: z.string().regex(/^[a-z0-9:_-]{1,160}$/i).optional(),
  provider_label: z.string().min(1).max(80).optional(),
  windows: z.array(z.object({
    id: z.string().min(1).max(100),
    label: z.string().max(100).optional(),
    /** Model or product scope. Rendered only in the detailed popover. */
    scope: z.string().trim().min(1).max(60).optional(),
    used_percent: percent.nullable().optional(),
    /** Reported spend in the major currency unit; distinct from a balance. */
    used: count.nullable().optional(),
    /** Explicit provider availability of extra paid usage. */
    enabled: z.boolean().optional(),
    remaining: count.nullable().optional(),
    limit: count.nullable().optional(),
    unit: z.enum(['percent', 'USD', 'CNY', 'tokens', 'requests']),
    resets_at: timestamp.nullable().optional(),
    window_minutes: count.positive().nullable().optional(),
    /** Natural calendar period for sources that do not report a rolling duration. */
    calendar_period: z.enum(['day', 'month']).optional(),
    /** The provider explicitly says this window is currently limited/exhausted. */
    limited: z.boolean().optional(),
  }).strict().refine(window=>window.limit!==0 || window.id==='extra_usage',
    'Only an extra-usage spending cap may be zero.')).max(20),
  reason: z.enum(['not_reported', 'unsupported_auth', 'unsupported_provider', 'read_failed',
    'auth_required', 'permission_required', 'rate_limited', 'node_disconnected', 'reader_unavailable']).optional(),
}).strict();

export const dashboardUsageEntrySchema = z.object({
  /** Stable idempotency key within one Crossnode session (prevents double counting on stream/replay). */
  entry_key: z.string().min(1).max(160),
  /** Actual model that produced these tokens; falls back to update.model or session model when omitted. */
  model: z.string().min(1).max(200).optional(),
  /** Non-cached (fresh) input tokens. */
  input_tokens: count,
  /** Prompt cache read tokens. */
  cache_read_tokens: count.default(0),
  /** Prompt cache write / creation tokens. */
  cache_write_tokens: count.default(0),
  /** Total output tokens (includes reasoning_tokens when reported). */
  output_tokens: count,
  /** Subset of output_tokens used for thinking / reasoning, if reported separately. */
  reasoning_tokens: count.default(0),
  /** Total tokens for this call or turn. */
  total_tokens: count,
  /** Number of model API calls represented by this entry. */
  calls: z.number().int().min(1).max(10000).default(1),
}).strict();

export const dashboardUsageSchema = z.object({
  entries: z.array(dashboardUsageEntrySchema).min(1).max(64),
}).strict();

/** Numerical telemetry, transported separately from prompts and tool results. */
export const dashboardUpdateSchema = z.object({
  version: z.literal(1),
  provider: z.enum(['codex', 'claude', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok']),
  observed_at: timestamp,
  native_session_id: z.string().max(200).optional(),
  model: z.string().max(200).optional(),
  context: dashboardContextSchema.optional(),
  speed: dashboardSpeedSchema.optional(),
  quota: dashboardQuotaSchema.optional(),
  usage: dashboardUsageSchema.optional(),
}).strict();
/** Prompt-cache accounting for one group of model calls (no provider request is made). */
export const dashboardCacheGroupSchema = z.object({
  /** cache_read / (input + cache_read + cache_write) * 100; null without any input tokens. */
  hit_rate_percent: percent.nullable(),
  cache_read_tokens: count,
  cache_write_tokens: count,
  /** Fresh (non-cached) input tokens. */
  input_tokens: count,
  calls: count,
}).strict();

export const dashboardCacheReadingSchema = z.object({
  /** The most recent turn of the selected context that reported token usage. */
  last_turn: dashboardCacheGroupSchema,
  /** All turns of the current continuous native context (since the last reset, compaction or model change). */
  session: dashboardCacheGroupSchema,
  observed_at: timestamp.nullable(),
  /** True while the selected turn has not reported usage yet, so `last_turn` is an earlier turn. */
  stale: z.boolean(),
}).strict();

export type DashboardUpdate = z.infer<typeof dashboardUpdateSchema>;
export type DashboardContextCategoryId = z.infer<typeof dashboardContextCategoryIdSchema>;
export type DashboardContextCategory = z.infer<typeof dashboardContextCategorySchema>;
export type DashboardContextBreakdown = z.infer<typeof dashboardContextBreakdownSchema>;
export type DashboardContext = z.infer<typeof dashboardContextSchema>;
export type DashboardSpeed = z.infer<typeof dashboardSpeedSchema>;
export const resetCreditRequestFields = {
  idempotency_key: z.string().min(1),
  credit_id: z.string().min(1).optional(),
};
export const resetCreditResponseSchema = z.object({
  outcome: z.enum(['reset', 'nothing_to_reset', 'no_credit', 'already_redeemed', 'unsupported', 'failed']),
  message: z.string().optional(),
  quota: dashboardQuotaSchema.optional(),
});
export type ResetCreditResponse = z.infer<typeof resetCreditResponseSchema>;

export type DashboardQuota = z.infer<typeof dashboardQuotaSchema>;
export type DashboardUsageEntry = z.infer<typeof dashboardUsageEntrySchema>;
export type DashboardUsage = z.infer<typeof dashboardUsageSchema>;
export type DashboardCacheGroup = z.infer<typeof dashboardCacheGroupSchema>;
export type DashboardCacheReading = z.infer<typeof dashboardCacheReadingSchema>;

type Observation = { observed_at: string | null; stale: boolean };
export interface DashboardSnapshot {
  schema_version: 1;
  project_id: string;
  conversation_id: string | null;
  team_conversation_id: string | null;
  session_id: string | null;
  agent_profile_id: string | null;
  provider: DashboardUpdate['provider'] | null;
  model: string | null;
  /** Opaque identity of the confirmed native context; never contains native session IDs. */
  context_continuity?: string | null;
  /** A newly selected Claude session may initialize before its first user turn. */
  context_phase?: 'initializing' | 'initial' | 'unavailable';
  revision: number;
  members: Array<{
    agent_profile_id: string;
    name: string;
    provider: string;
    session_id: string | null;
    selected: boolean;
  }>;
  context: DashboardContext & Observation;
  speed: DashboardSpeed & Observation;
  /** Prompt-cache hit rate; omitted when no session is selected. */
  cache?: DashboardCacheReading;
  quota: Omit<DashboardQuota, 'account_key'> & Observation & {
    /** Owner-visible selected Agent/node label; never a credential or account identifier. */
    source_label?: string;
    shared: boolean; refreshing?: boolean; retry_after?: string | null;
    /** Opaque identities for preventing stale readings crossing billing sources or accounts. */
    source_identity?: string | null; account_identity?: string | null;
    /** Only a confirmed Codex account/API-mode response can hide an existing allowance. */
    unsupported_confirmed?: boolean;
  };
}
