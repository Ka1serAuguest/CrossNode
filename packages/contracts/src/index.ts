import { z } from 'zod';
import { nativeAgentSourceSchema } from './native-subagents.ts';
import { responsibilitiesSchema } from '../../teams/src/responsibilities.ts';
import {
  permissionModeSchema,
  approvalTools,
  nativePermissionAuthoritySchema,
} from './permissions.ts';
import { PUBLIC_WEB_SERVICE_ID } from './browser-target.ts';
import { askUserQuestionsSchema, userInputRequestSchema } from './user-input.ts';
export * from './elicitation.ts';
import { browserRecovery } from './browser-recovery.ts';
import {
  swarmGrantSchema,
  swarmToolNames,
  swarmToolSchemas,
  SWARM_MUTATING_TOOL_NAMES,
} from './swarm-tools.ts';
import {
  historyMemoryToolNames,
  historyMemoryToolSchemas,
  HISTORY_MEMORY_READ_TOOL_NAMES,
  HISTORY_MEMORY_MUTATING_TOOL_NAMES,
  memoryScopeKindSchema,
  memorySlugSchema,
} from './history-memory-tools.ts';
export {
  swarmGrantSchema,
  swarmToolNames,
  swarmToolSchemas,
  SWARM_MUTATING_TOOL_NAMES,
} from './swarm-tools.ts';
export {
  historyMemoryToolNames,
  historyMemoryToolSchemas,
  HISTORY_MEMORY_READ_TOOL_NAMES,
  HISTORY_MEMORY_MUTATING_TOOL_NAMES,
  memoryScopeKindSchema,
  memorySlugSchema,
} from './history-memory-tools.ts';
export type { SwarmGrantMetadata, SwarmToolName } from './swarm-tools.ts';
export type {
  HistoryMemoryToolName,
  MemoryScopeKind,
} from './history-memory-tools.ts';

export const PROTOCOL_VERSION = '0.1';
export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
export const toolNames = [
  'agent_native_approval',
  'agent_user_input',
  'agent_user_input_cancel',
  'plan_update',
  'ask_user_questions',
  'workspace_info',
  'files_list',
  'files_read',
  'files_stat',
  'documents_read',
  'images_read',
  'video_frames',
  'media_read',
  'files_search',
  'changes_preview',
  'changes_apply',
  'changes_restore',
  'commands_start',
  'commands_exec',
  'commands_cancel',
  'operations_get',
  'operations_lookup',
  'events_list',
  'git_status',
  'git_diff',
  'rules_read',
  'changes_get',
  'commands_status',
  'commands_output',
  'browser_snapshot',
  'browser_tabs',
  'browser_open',
  'browser_release',
  'browser_navigate',
  'browser_action',
  'browser_batch',
  'browser_eval',
  'browser_emulate',
  'browser_screenshot',
  'visual_capture',
  'artifacts_read',
  'artifacts_save',
  'host_conversation_read',
  'call_result_read',
  'extensions_list',
  'skills_read',
  'skills_install',
  'skills_install_status',
  'skills_install_cancel',
  'mcp_call',
  'team_status',
  'team_assign',
  'team_messages',
  'team_interjections',
  'team_message',
  'team_interjection_confirm',
  'team_interjection_acknowledge',
  'team_report',
  'team_request_review',
  'team_cancel_job',
  'team_job_evidence',
  ...swarmToolNames,
  ...historyMemoryToolNames,
] as const;
export type ToolName = (typeof toolNames)[number];
export type Mode = 'read' | 'edit' | 'execute';

const fileChange = z
  .object({
    path: z.string().min(1).max(4096),
    expected_hash: z.preprocess((value) => value === '' ? null : value, z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .nullable()),
    content: z.string().max(2 * 1024 * 1024),
  })
  .strict();
const fileReplacements = z
  .object({
    path: z.string().min(1).max(4096),
    expected_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    replacements: z
      .array(
        z
          .object({
            old_text: z
              .string()
              .min(1)
              .max(2 * 1024 * 1024),
            new_text: z.string().max(2 * 1024 * 1024),
            replace_all: z.boolean().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();
const fileDelete = z
  .object({
    path: z.string().min(1).max(4096),
    expected_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    delete: z.literal(true),
  })
  .strict();
export const responseDetailSchema = z.enum(['compact', 'full']);
export const browserSnapshotOptionsSchema = z
  .object({
    detail: responseDetailSchema.optional(),
    selector: z.string().min(1).max(500).optional(),
    max_text_chars: z.number().int().min(1).max(60000).optional(),
    max_elements: z.number().int().min(0).max(150).optional(),
    diff: z.boolean().optional(),
    include_hidden: z.boolean().optional(),
    diag_after: z.number().int().min(0).optional(),
    events_after: z.number().int().min(0).optional(),
    event_limit: z.number().int().min(0).max(50).optional(),
  })
  .strict();
const browserPointSchema = z
  .object({
    x: z.number().min(0).max(10000),
    y: z.number().min(0).max(10000),
  })
  .strict();
export const browserUploadModeSchema = z.enum([
  'auto',
  'input',
  'file_chooser',
  'drop',
  'paste',
]);
export type BrowserUploadMode = z.infer<typeof browserUploadModeSchema>;
export const browserActionKindSchema = z.enum([
  'click',
  'dblclick',
  'hover',
  'fill',
  'type',
  'select',
  'press',
  'check',
  'uncheck',
  'scroll',
  'drag',
  'upload',
  'drop_files',
  'dialog',
  'wait_for',
]);
const browserKeyModifierSchema = z.enum(['Alt', 'Control', 'Meta', 'Shift']);
export const browserActionStepFields = {
  action: browserActionKindSchema,
  ref: z.string().regex(/^e[0-9]{1,6}$/).optional(),
  selector: z.string().min(1).max(500).optional(),
  point: browserPointSchema.optional(),
  target_ref: z.string().regex(/^e[0-9]{1,6}$/).optional(),
  target_selector: z.string().min(1).max(500).optional(),
  target_point: browserPointSchema.optional(),
  value: z.string().max(10000).optional(),
  clear: z.boolean().optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  click_count: z.number().int().min(1).max(3).optional(),
  modifiers: z.array(browserKeyModifierSchema).max(4).optional(),
  delta_x: z.number().min(-10000).max(10000).optional(),
  delta_y: z.number().min(-10000).max(10000).optional(),
  paths: z.preprocess((value) => value === '' ? [] : value, z.array(z.string().min(1).max(4096)).max(20)).optional(),
  upload_mode: browserUploadModeSchema.optional(),
  accept: z.boolean().optional(),
  wait_text: z.string().min(1).max(500).optional(),
  wait_url: z.string().min(1).max(500).optional(),
  wait_state: z
    .enum(['visible', 'hidden', 'attached', 'detached', 'network_idle', 'stable'])
    .optional(),
  stable_ms: z.number().int().min(100).max(30000).optional(),
  stop_selector: z.string().min(1).max(500).optional(),
  timeout_ms: z.number().int().min(100).max(120000).optional(),
} as const;
export const browserBatchStepSchema = z.object(browserActionStepFields).strict();
const readRangeSchema = z
  .object({
    start_line: z.number().int().min(1).optional(),
    end_line: z.number().int().min(1).optional(),
    start_offset: z.number().int().min(0).optional(),
    max_chars: z.number().int().min(1).max(65536).optional(),
    expected_hash: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
    line_numbers: z.boolean().optional(),
  })
  .strict();
const fileReadItemSchema = z
  .object({
    path: z.string().min(1).max(4096),
    range: readRangeSchema.optional(),
    if_none_match: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional()
      .describe(
        'Optional whole-file sha256 hash. When unchanged, returns status:"not_modified" without transferring file content.',
      ),
  })
  .strict();
const changeArgs = z
  .object({
    files: z
      .array(z.union([fileChange, fileReplacements, fileDelete]))
      .min(1)
      .max(30),
  })
  .strict();

export const planUpdateStepSchema = z
  .object({
    title: z.string().trim().min(1).max(2000).optional(),
    content: z.string().trim().min(1).max(2000).optional(),
    status: z.enum(['pending', 'in_progress', 'done', 'completed', 'skipped', 'failed']),
    detail: z.string().trim().max(2000).optional(),
    active_form: z.string().trim().max(2000).optional(),
  })
  .strict()
  .refine((step) => Boolean(step.title || step.content), 'Each step requires a non-empty title.');

export const planUpdateInputSchema = z
  .object({
    steps: z.array(planUpdateStepSchema).max(100),
    explanation: z.string().trim().max(2000).optional(),
  })
  .strict();

export const toolSchemas = {
  agent_user_input: userInputRequestSchema,
  agent_user_input_cancel: z.object({ operation_id: id }).strict(),
  plan_update: planUpdateInputSchema,
  ask_user_questions: askUserQuestionsSchema,
  agent_native_approval: z
    .object({
      idempotency_key: z.string().min(1).max(200),
      provider: z.enum(['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok']),
      native_tool: z.string().min(1).max(300),
      execution_node: z.string().min(1).max(200),
      source: nativeAgentSourceSchema.optional(),
      input: z.unknown(),
    })
    .strict(),
  team_status: z.object({}).strict(),
  team_job_evidence: z
    .object({
      job_id: id,
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(100).default(50),
    })
    .strict(),
  team_assign: z
    .object({
      id,
      member_id: id,
      expected_revision: z.number().int().positive(),
      supervisor_term: z.number().int().positive(),
      title: z.string().trim().min(1).max(200),
      prompt: z.string().trim().min(1).max(50000),
      access: z.enum(['read', 'execute', 'write']).default('read'),
      depends_on: z.array(id).default([]),
      supersedes_job_id: id.optional(),
      responsibilities: responsibilitiesSchema.optional(),
      allocation_reason: z.string().trim().min(1).max(2000).optional(),
      idempotency_key: id,
    })
    .strict(),
  team_messages: z
    .object({
      after: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(100).default(50),
    })
    .strict(),
  team_interjections: z
    .object({
      include_resolved: z.boolean().default(false),
      interjection_id: id.optional(),
      before_id: id.optional(),
      limit: z.number().int().min(1).max(50).default(10),
    })
    .strict(),
  team_message: z
    .object({
      to_member_id: id.optional(),
      text: z.string().trim().min(1).max(8000),
      idempotency_key: id,
    })
    .strict(),
  team_interjection_confirm: z
    .object({
      interjection_id: id,
      status: z.enum(['confirmed', 'rejected', 'unknown']),
      note: z.string().trim().max(2000).default(''),
      idempotency_key: id,
    })
    .strict(),
  team_interjection_acknowledge: z
    .object({
      interjection_id: id,
      phase: z.enum(['notification', 'report']),
      idempotency_key: id,
    })
    .strict(),
  team_report: z
    .object({
      reported_status: z.enum(['progress', 'completed', 'blocked', 'failed']).default('progress'),
      summary: z.string().trim().min(1).max(8000),
      interjection_id: id.optional(),
      operation_ids: z.array(id).max(100).default([]),
      risks: z.preprocess((value) => value === '' ? [] : value, z.array(z.string().max(1000)).max(50)).default([]),
      idempotency_key: id,
    })
    .strict(),
  team_request_review: z
    .object({
      expected_revision: z.number().int().positive(),
      supervisor_term: z.number().int().positive(),
      idempotency_key: id,
    })
    .strict(),
  team_cancel_job: z
    .object({
      job_id: id,
      expected_revision: z.number().int().positive(),
      supervisor_term: z.number().int().positive(),
      reason: z.string().trim().min(1).max(2000),
      idempotency_key: id,
    })
    .strict(),
  extensions_list: z
    .object({
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(20).default(10),
      summary: z.boolean().optional(),
      kind: z.enum(['skill', 'mcp']).optional(),
      extension_id: z.string().min(1).max(100).optional(),
    })
    .strict(),
  skills_read: z
    .object({
      extension_id: id,
      path: z.string().min(1).max(1000).default('SKILL.md'),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(65536).default(32768),
    })
    .strict(),
  skills_install: z.object({
    source: z.string().trim().min(1).max(2048),
    idempotency_key: id,
  }).strict(),
  skills_install_status: z.object({ install_id: id }).strict(),
  skills_install_cancel: z.object({ install_id: id, idempotency_key: id }).strict(),
  mcp_call: z
    .object({
      extension_id: id,
      tool: z.string().min(1).max(200),
      arguments: z.record(z.string(), z.unknown()),
      idempotency_key: id,
    })
    .strict(),
  images_read: z.object({
    paths: z.array(z.string().min(1).max(1000)).min(1).max(3),
    detail: z.enum(['auto', 'original']).optional(),
    max_width: z.number().int().min(128).max(4096).optional(),
    crop: z.object({ x: z.number().int().min(0).max(32768), y: z.number().int().min(0).max(32768),
      width: z.number().int().min(1).max(32768), height: z.number().int().min(1).max(32768) }).strict().optional(),
  }).strict(),
  documents_read: z.object({
    path: z.string().min(1).max(4096).optional(),
    artifact_id: id.optional(),
    mode: z.enum(['info', 'text', 'pages']).default('text'),
    pages: z.string().trim().min(1).max(500).optional(),
    query: z.string().min(1).max(1000).optional(),
    offset: z.number().int().min(0).default(0),
    max_chars: z.number().int().min(1).max(64000).default(20000),
    expected_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
  }).strict().refine(input => Boolean(input.path) !== Boolean(input.artifact_id), {
    message: 'Provide exactly one local file path or attached artifact_id.',
  }),
  video_frames: z.object({
    path: z.string().min(1).max(1000),
    detail: z.enum(['auto', 'original']).optional(),
    timestamps_ms: z.array(z.number().int().min(0).max(86400000)).min(1).max(3),
    max_width: z.number().int().min(128).max(4096).optional(),
    crop: z.object({ x: z.number().int().min(0).max(32768), y: z.number().int().min(0).max(32768),
      width: z.number().int().min(1).max(32768), height: z.number().int().min(1).max(32768) }).strict().optional(),
  }).strict(),
  media_read: z
    .object({
      path: z.string().min(1).max(4096).optional(),
      artifact_id: id.optional(),
      preview_frames: z.number().int().min(1).max(3).default(3),
      max_bytes: z.number().int().min(1024).max(100 * 1024 * 1024).default(100 * 1024 * 1024),
    })
    .strict()
    .refine((input) => Boolean(input.path) !== Boolean(input.artifact_id), {
      message: 'Provide exactly one local file path or attached artifact_id.',
    }),
  visual_capture: z
    .object({
      url: z.url().max(2048),
      width: z.number().int().min(320).max(1600).default(1280),
      height: z.number().int().min(240).max(1200).default(800),
      scroll_y: z.number().int().min(0).max(10000).default(0),
      hover_selector: z.string().min(1).max(200).optional(),
      color_scheme: z.enum(['light', 'dark']).default('light'),
      frame_offsets_ms: z.array(z.number().int().min(0).max(3000)).min(1).max(3).default([0]),
    })
    .strict(),
  browser_tabs: z.object({ include_closed: z.boolean().optional() }).strict(),
  browser_release: z.object({ browser_id: id }).strict(),
  browser_open: z
    .object({
      service_id: id.optional(),
      url: z.string().min(1).max(2000).optional(),
      reuse_tab: z.boolean().optional(),
      presentation: z.enum(['native', 'stream']).optional(),
      profile_id: id.optional(),
      profile_mode: z.enum(['project', 'ephemeral', 'named']).optional(),
      viewport: z
        .object({
          width: z.number().int().min(320).max(2560),
          height: z.number().int().min(240).max(1600),
        })
        .strict()
        .optional(),
      idempotency_key: id,
    })
    .strict()
    .refine(
      (input) =>
        Boolean(input.url) ||
        (Boolean(input.service_id) && input.service_id !== PUBLIC_WEB_SERVICE_ID),
      { message: 'Provide a website URL or a local service ID.' },
    ),
  browser_snapshot: browserSnapshotOptionsSchema.extend({ browser_id: id }).strict(),
  browser_navigate: z
    .object({
      browser_id: id,
      url: z.string().min(1).max(2000),
      expected_revision: z.number().int().nonnegative().describe('Optional page_revision from a prior browser_snapshot. When supplied, rejects if the control or document epoch changed.').optional(),
      idempotency_key: id,
      snapshot: browserSnapshotOptionsSchema.optional(),
      response_detail: responseDetailSchema.optional(),
    })
    .strict(),
  browser_action: z
    .object({
      browser_id: id,
      ...browserActionStepFields,
      expected_revision: z.number().int().nonnegative().describe('Optional page_revision from a prior browser_snapshot. Prefer element ref from browser_snapshot (automatically validated against doc_epoch).').optional(),
      idempotency_key: id,
      snapshot: browserSnapshotOptionsSchema.optional(),
      response_detail: responseDetailSchema.optional(),
    })
    .strict(),
  browser_batch: z
    .object({
      browser_id: id,
      steps: z.array(browserBatchStepSchema).min(1).max(15),
      stop_on_error: z.boolean().default(true),
      expected_revision: z.number().int().nonnegative().optional(),
      idempotency_key: id,
      snapshot: browserSnapshotOptionsSchema.optional(),
      response_detail: responseDetailSchema.optional(),
    })
    .strict(),
  browser_eval: z
    .object({
      browser_id: id,
      expression: z.string().min(1).max(20000),
      await_promise: z.boolean().default(true),
      timeout_ms: z.number().int().min(100).max(10000).default(5000),
      idempotency_key: id,
    })
    .strict(),
  browser_emulate: z
    .object({
      browser_id: id,
      preset: z.enum(['desktop', 'laptop', 'tablet', 'mobile']).optional(),
      width: z.number().int().min(320).max(2560).optional(),
      height: z.number().int().min(240).max(1600).optional(),
      device_scale_factor: z.number().min(1).max(3).optional(),
      is_mobile: z.boolean().optional(),
      color_scheme: z.enum(['light', 'dark', 'system']).optional(),
      idempotency_key: id,
    })
    .strict(),
  browser_screenshot: z
    .object({
      browser_id: id,
      full_page: z.boolean().optional(),
      ref: z.string().regex(/^e[0-9]{1,6}$/).optional(),
      selector: z.string().min(1).max(500).optional(),
      format: z.enum(['auto', 'png', 'jpeg']).optional(),
      quality: z.number().int().min(20).max(100).optional(),
      annotate_refs: z.boolean().optional(),
    })
    .strict(),
  artifacts_read: z
    .object({
      artifact_id: id,
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(262144).default(65536),
      encoding: z.enum(['base64', 'utf8']).default('base64'),
    })
    .strict(),
  artifacts_save: z
    .object({
      artifact_id: id,
      path: z.string().trim().min(1).max(4096),
      overwrite: z.boolean().default(false),
      idempotency_key: id,
    })
    .strict(),
  host_conversation_read: z
    .object({
      limit: z.number().int().min(1).max(20).default(5),
      before_turn_id: id.optional(),
      turn_id: id.optional(),
      query: z.string().trim().min(1).max(200).optional(),
      max_chars_per_turn: z.number().int().min(200).max(16000).default(3000),
    })
    .strict(),
  call_result_read: z
    .object({
      call_id: id,
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(200).max(32000).default(12000),
    })
    .strict(),
  git_status: z.object({}).strict(),
  git_diff: z.object({ path: z.string().optional(), staged: z.boolean().default(false) }).strict(),
  rules_read: z.object({ path: z.string().default('') }).strict(),
  changes_get: z
    .object({ operation_id: id, response_detail: responseDetailSchema.optional() })
    .strict(),
  commands_status: z
    .object({
      operation_id: id,
      wait_ms: z.number().int().min(0).max(300000).default(0),
      response_detail: responseDetailSchema.optional(),
    })
    .strict(),
  commands_output: z
    .object({
      operation_id: id,
      stdout_offset: z.number().int().min(0).default(0),
      stderr_offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(65536).default(16384),
    })
    .strict(),
  workspace_info: z.object({}).strict(),
  files_list: z
    .object({
      path: z.string().max(4096).default(''),
      pattern: z.string().min(1).max(200).optional(),
      include_ignored: z.boolean().optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(500).default(100),
    })
    .strict(),
  files_read: z
    .object({
      paths: z.array(z.string().min(1).max(4096)).min(1).max(10).optional(),
      range: readRangeSchema
        .optional()
        .describe(
          'Applies the same line range and max_chars per file when using paths. start_offset or expected_hash requires one path, or use items[] for independent per-file ranges/hashes.',
        ),
      items: z
        .array(fileReadItemSchema)
        .min(1)
        .max(10)
        .optional()
        .describe(
          'Per-file read requests with independent range and optional if_none_match whole-file hash (returns not_modified without body when unchanged).',
        ),
      continue_on_error: z
        .boolean()
        .optional()
        .describe(
          'When true with items[], return per-item error entries instead of failing the whole batch on a single unreadable or missing file.',
        ),
    })
    .strict()
    .refine((value) => (value.paths !== undefined) !== (value.items !== undefined), {
      message: 'Provide either paths or items (not both).',
    })
    .refine((value) => !(value.items !== undefined && value.range !== undefined), {
      message: 'Top-level range applies only to paths; set range inside each items[] entry.',
    })
    .refine((value) => !(value.continue_on_error && value.items === undefined), {
      message: 'continue_on_error requires items[].',
    }),
  files_stat: z
    .object({
      paths: z.array(z.string().min(1).max(4096)).min(1).max(50),
      include_hash: z
        .boolean()
        .default(true)
        .describe(
          'Include whole-file sha256 hash for regular files up to 2 MiB (default true). Set false for metadata-only stat.',
        ),
    })
    .strict(),
  files_search: z
    .object({
      query: z.string().min(1).max(300),
      path: z.string().max(4096).default(''),
      case_sensitive: z.boolean().default(true),
      regex: z.boolean().optional(),
      glob: z.string().min(1).max(200).optional(),
      context_lines: z.number().int().min(0).max(5).optional(),
      include_ignored: z.boolean().optional(),
      limit: z.number().int().min(1).max(200).default(30),
      cursor: z
        .string()
        .min(1)
        .max(2048)
        .optional()
        .describe('Opaque next_cursor returned by a previous truncated files_search with identical query options.'),
    })
    .strict(),
  changes_preview: changeArgs,
  changes_apply: changeArgs.extend({
    idempotency_key: id,
    response_detail: responseDetailSchema.optional(),
  }),
  changes_restore: z
    .object({
      operation_id: id,
      idempotency_key: id,
      response_detail: responseDetailSchema.optional(),
    })
    .strict(),
  commands_start: z
    .object({
      profile_id: id,
      idempotency_key: id,
      wait_ms: z.number().int().min(0).max(30000).default(0),
      response_detail: responseDetailSchema.optional(),
    })
    .strict(),
  commands_exec: z
    .object({
      executable: z
        .string()
        .min(1)
        .max(32768)
        .describe(
          'Absolute executable path or bare program name resolved using PATH on the authorized execution node. Relative paths are not accepted. Mutually exclusive with script.',
        )
        .optional(),
      args: z
        .preprocess((value) => (value === '' ? [] : value), z.array(z.string().max(100000)).max(200))
        .default([]),
      script: z
        .string()
        .min(1)
        .max(100000)
        .describe(
          'One-line or multi-line shell script executed via the execution node shell (mutually exclusive with executable).',
        )
        .optional(),
      shell: z
        .enum(['default', 'pwsh', 'powershell', 'cmd', 'bash', 'sh'])
        .describe('Shell used when running script (defaults to the execution node default_shell).')
        .optional(),
      cwd: z.string().min(1).max(32768).optional(),
      timeout_ms: z.number().int().min(100).max(86400000).nullable().default(120000),
      max_output_bytes: z.number().int().min(1024).max(1048576).default(262144),
      wait_ms: z.number().int().min(0).max(300000).default(0),
      idempotency_key: id,
      response_detail: responseDetailSchema.optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      const hasExecutable = value.executable !== undefined;
      const hasScript = value.script !== undefined;
      if (hasExecutable === hasScript) {
        ctx.addIssue({
          code: 'custom',
          path: hasExecutable ? ['script'] : ['executable'],
          message: 'Provide exactly one of executable or script (not both).',
        });
      }
    }),
  commands_cancel: z
    .object({ operation_id: id, response_detail: responseDetailSchema.optional() })
    .strict(),
  operations_get: z
    .object({ operation_id: id, response_detail: responseDetailSchema.optional() })
    .strict(),
  operations_lookup: z
    .object({ idempotency_key: id, response_detail: responseDetailSchema.optional() })
    .strict(),
  events_list: z
    .object({
      after: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).default(100),
    })
    .strict(),
  ...swarmToolSchemas,
  ...historyMemoryToolSchemas,
} as const;

/** Model-facing tool schemas (Browser v2 validates refs/doc_epoch & control_epoch without requiring brittle expected_revision). */
export const agentToolSchemas = {
  ...toolSchemas,
};

export const invokeSchema = z
  .object({
    protocol_version: z.literal(PROTOCOL_VERSION),
    tool: z.enum(toolNames),
    arguments: z.record(z.string(), z.unknown()),
    source: nativeAgentSourceSchema.optional(),
  })
  .strict();

export const commandProfileSchema = z
  .object({
    id,
    executable: z.string().min(1),
    args: z.array(z.string()).max(100),
    timeout_ms: z.number().int().min(100).max(600_000).default(30_000),
    max_output_bytes: z.number().int().min(1024).max(1_048_576).default(262_144),
  })
  .strict();
export type CommandProfile = z.infer<typeof commandProfileSchema>;
export const visualOriginSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.origin === value &&
      !url.port &&
      /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(url.hostname) &&
      !url.hostname.endsWith('.local') &&
      !url.hostname.endsWith('.internal')
    );
  }, 'Use a public HTTPS origin, such as https://example.com');
export const grantCheckoutSchema = z
  .object({
    id,
    generation: z.number().int().positive(),
    root_identity: z.string().min(1).max(128),
    lease_epoch: z.number().int().nonnegative().optional(),
  })
  .strict();
export type GrantCheckout = z.infer<typeof grantCheckoutSchema>;

export const grantSchema = z
  .object({
    id,
    token_hash: z.string().regex(/^[a-f0-9]{64}$/),
    session_id: id,
    workspace_id: id,
    checkout: grantCheckoutSchema.optional(),
    permission_mode: permissionModeSchema.optional(),
    native_permissions: nativePermissionAuthoritySchema.optional(),
    modes: z.array(z.enum(['read', 'edit', 'execute'])).min(1),
    expires_at: z.iso.datetime(),
    command_profiles: z.array(id).default([]),
    browser_ids: z.array(id).optional(),
    visual_origins: z.array(visualOriginSchema).max(8).default([]),
    artifact_ids: z.array(id).optional(),
    approval_tools: z.array(z.enum(approvalTools)).optional(),
    workspace_jailed: z.boolean().optional(),
    swarm: swarmGrantSchema.optional(),
  })
  .strict();
export type Grant = z.infer<typeof grantSchema>;

export const hostConfigSchema = z
  .object({
    protocol_version: z.literal(PROTOCOL_VERSION),
    node_id: id,
    workspace: z.object({ id, root: z.string().min(1) }).strict(),
    state_dir: z.string().min(1),
    port: z.number().int().min(0).max(65535).default(0),
    acknowledge_p0_limits: z.boolean().optional(),
    grants: z.array(grantSchema),
    command_profiles: z.array(commandProfileSchema).default([]),
    /** Host-local concurrent command capacity; defaults to the legacy two slots. */
    command_slots: z.number().int().min(1).max(64).default(2),
    sandbox_mode: z.enum(['host_contained', 'workspace_sandbox', 'strict_offline']).optional(),
    sandbox_writable_paths: z.array(z.string().min(1).max(4096)).max(16).optional(),
    allow_project_env_files: z.boolean().optional(),
    frontend_preview: z
      .object({
        desktop_id: id,
        narrow_id: id,
        channel: z.enum(['msedge', 'chrome']).default('msedge'),
      })
      .strict()
      .optional(),
  })
  .strict();
export type HostConfig = z.infer<typeof hostConfigSchema>;
export type FileChange = z.infer<typeof fileChange>;
export type FileDelete = z.infer<typeof fileDelete>;

export const bridgeConfigSchema = z
  .object({
    endpoint: z.string().url().optional(),
    endpoint_file: z.string().min(1).optional(),
    token_file: z.string().min(1),
    approval_wait_ms: z.number().int().min(0).max(600000).nullable().optional(),
  })
  .strict()
  .refine(
    (value) => Boolean(value.endpoint) !== Boolean(value.endpoint_file),
    'Provide exactly one endpoint source.',
  );
export type BridgeConfig = z.infer<typeof bridgeConfigSchema>;

import { CrossnodeError } from './error.ts';
export { CrossnodeError } from './error.ts';
export function fail(code: string, message: string): never {
  throw new CrossnodeError(code, message);
}
export function publicError(error: unknown) {
  if (error instanceof CrossnodeError) {
    const recovery = browserRecovery(error);
    return { code: error.code, message: error.message, ...(recovery ? { browser_recovery: recovery } : {}) };
  }
  if (error instanceof z.ZodError)
    return { code: 'INVALID_REQUEST', message: 'Request does not match the protocol schema.' };
  return {
    code: 'INTERNAL_ERROR',
    message: 'Operation failed. Inspect the local host state; do not blindly retry mutations.',
  };
}
