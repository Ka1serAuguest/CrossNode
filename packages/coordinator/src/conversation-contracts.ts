import { z } from 'zod';
import { id, visualOriginSchema } from '../../contracts/src/index.ts';
import { inferenceOptionsSchema } from '../../agent-host/src/inference-options.ts';
import { nativeControlsSchema } from '../../agent-host/src/native-controls.ts';
import { sessionTimeoutSchema } from '../../agent-host/src/session-time-limit.ts';
import { permissionModeSchema, approvalTools } from '../../contracts/src/permissions.ts';

export const conversationAuthorizationSchema = z
  .object({
    permission_mode: permissionModeSchema.optional(),
    full_access_confirmed: z.boolean().optional(),
    modes: z
      .array(z.enum(['read', 'edit', 'execute']))
      .min(1)
      .default(['read']),
    command_profiles: z.array(id).default([]),
    browser_ids: z.array(id).default([]),
    visual_origins: z.array(visualOriginSchema).max(8).default([]),
    artifact_ids: z.array(id).default([]),
    approval_tools: z
      .array(z.enum(approvalTools))
      .default([]),
    ttl_seconds: z.number().int().min(60).max(86400).default(3600),
  })
  .strict();
export const conversationSettingsSchema = z
  .object({
    work_mode: z.enum(['default', 'plan']).default('default'),
    native_controls: nativeControlsSchema.optional(),
    authorization: conversationAuthorizationSchema.default(() =>
      conversationAuthorizationSchema.parse({}),
    ),
    extension_ids: z.array(id).max(256).optional(),
    disabled_extension_ids: z.array(id).max(256).default([]),
    expected_extensions_hash: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
    timeout_ms: sessionTimeoutSchema.default(null),
    auto_renew_grant: z.boolean().optional(),
    idle_warning_ms: z
      .number()
      .int()
      .min(1000)
      .max(Number.MAX_SAFE_INTEGER)
      .nullable()
      .default(900000),
  })
  .strict();
export type ConversationSettings = z.infer<typeof conversationSettingsSchema>;
export const conversationCallPermissionSchema = z.enum(['full_access', 'auto', 'ask', 'read_only']);
export const conversationCallItemSchema = z
  .object({
    id,
    idempotency_key: id,
    agent_profile_id: id,
    expected_profile_revision: z.number().int().positive(),
    runtime_options: inferenceOptionsSchema.optional(),
    permission_mode: conversationCallPermissionSchema.default('full_access'),
    full_access_confirmed: z.boolean().optional(),
    native_controls: nativeControlsSchema.optional(),
    text: z.string().trim().max(100000).default(''),
    attachments: z
      .array(z.object({ artifact_id: id }).strict())
      .max(1500)
      .refine((items) => new Set(items.map((item) => item.artifact_id)).size === items.length, {
        message: 'An attachment can only be included once per collaborator message.',
      })
      .default([]),
  })
  .strict()
  .refine((item) => item.text.length > 0 || item.attachments.length > 0, {
    message: 'Write an instruction or attach at least one file for this collaborator.',
    path: ['text'],
  });
export type ConversationCallItemInput = z.infer<typeof conversationCallItemSchema>;

export const compactModeSchema = z.enum(['auto', 'native', 'crossnode_cc']);
export type CompactMode = z.infer<typeof compactModeSchema>;
export const conversationHandoffModeSchema = z.enum(['cc_compact', 'replay_recent', 'clean']);
export type ConversationHandoffMode = z.infer<typeof conversationHandoffModeSchema>;
export const handoffCompactStrategySchema = z.enum(['llm', 'deterministic']);
export type HandoffCompactStrategy = z.infer<typeof handoffCompactStrategySchema>;

const title = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/);
export const conversationProcedures = {
  'conversations.metadata':z.object({conversation_id:id}).strict(),
  'conversations.mcp.status': z.object({conversation_id:id}).strict(),
  'conversations.mcp.reconnect': z.object({
    conversation_id:id,id,expected_revision:z.number().int().positive(),expected_session_id:id,
    expected_native_session_id:z.string().min(1).max(200),server_name:z.string().min(1).max(512),
  }).strict(),
  'conversations.mcp.reconnect.get':z.object({conversation_id:id,id}).strict(),
  'conversations.mcp.reload':z.object({conversation_id:id,id,expected_revision:z.number().int().positive(),expected_session_id:id,expected_native_session_id:z.string().min(1).max(200)}).strict(),
  'conversations.mcp.reload.get':z.object({conversation_id:id,id}).strict(),
  'conversations.mcp.oauth.login':z.object({conversation_id:id,id,expected_revision:z.number().int().positive(),expected_session_id:id,
    expected_native_session_id:z.string().min(1).max(200),server_name:z.string().min(1).max(512)}).strict(),
  'conversations.mcp.oauth.get':z.object({conversation_id:id,id}).strict(),
  'conversations.interject': z.object({
    conversation_id: id, id, expected_revision: z.number().int().positive(),
    idempotency_key: id, text: z.string().trim().max(100000).default(''),
    attachments: z.array(z.object({ artifact_id: id }).strict()).max(1500)
      .refine(items => new Set(items.map(item => item.artifact_id)).size === items.length).default([]),
    mode: z.enum(['auto', 'queue', 'steer']).default('auto'),
    interrupt_if_unsteerable: z.boolean().default(false),
    runtime_options: inferenceOptionsSchema.optional(), settings: conversationSettingsSchema.optional(),
  }).strict().refine(message => message.text.length > 0 || message.attachments.length > 0, {
    message: 'Write a message or attach a file.', path: ['text'],
  }),
  'conversations.interjections': z.object({ conversation_id: id }).strict(),
  'conversations.interjection.get': z.object({ conversation_id: id, id }).strict(),
  'conversations.interjection.cancel': z.object({ conversation_id: id, id }).strict(),
  'conversations.interjection.resume': z.object({ conversation_id: id, id }).strict(),
  'conversations.interjection.pause': z.object({ conversation_id: id, id }).strict(),
  'conversations.interjection.edit': z.object({
    conversation_id: id,
    id,
    text: z.string().trim().max(100000),
    remove_attachment_ids: z.array(id).max(1500).optional(),
    resume: z.boolean().default(false),
  }).strict(),
  'conversations.interjection.send_now': z.object({
    conversation_id: id,
    id,
    interrupt_if_unsteerable: z.boolean().default(true),
  }).strict(),
  'conversations.goal.get': z.object({conversation_id:id}).strict(),
  'conversations.goal.set': z.object({conversation_id:id,id,expected_revision:z.number().int().positive(),objective:z.string().trim().min(1).max(20000),max_rounds:z.number().int().min(1).max(1000).nullable().default(null)}).strict(),
  'conversations.goal.update': z.object({conversation_id:id,goal_id:id,expected_revision:z.number().int().positive(),action:z.enum(['pause','resume','stop']),interrupt:z.boolean().default(true)}).strict(),
  'conversations.compact': z
    .object({
      conversation_id: id,
      id,
      expected_revision: z.number().int().positive(),
      idempotency_key: id,
      mode: compactModeSchema.default('auto'),
      instructions: z.string().trim().min(1).max(4000).optional(),
    })
    .strict(),
  'conversations.prepare_handoff': z
    .object({
      conversation_id: id,
      handoff_mode: conversationHandoffModeSchema.default('cc_compact'),
      compact_strategy: handoffCompactStrategySchema.optional(),
      instructions: z.string().trim().min(1).max(4000).optional(),
      prepare_id: id.optional(),
      cancel_prepare_id: id.optional(),
    })
    .strict(),
  'conversations.switch_agent': z
    .object({
      conversation_id: id,
      id,
      expected_revision: z.number().int().positive(),
      idempotency_key: id,
      target_agent_profile_id: id,
      model: z.string().trim().min(1).max(200).nullable().optional(),
      reasoning_effort: z.string().trim().min(1).max(64).nullable().optional(),
      handoff_mode: conversationHandoffModeSchema.default('cc_compact'),
      compact_strategy: handoffCompactStrategySchema.optional(),
      instructions: z.string().trim().min(1).max(4000).optional(),
      custom_summary: z.string().trim().min(1).max(40000).optional(),
      prepare_id: id.optional(),
    })
    .strict(),
  'conversations.create': z
    .object({
      id,
      project_id: id,
      agent_profile_id: id,
      expected_profile_revision: z.number().int().positive(),
      runtime_options: inferenceOptionsSchema.optional(),
      settings: conversationSettingsSchema.optional(),
      work_location: z
        .discriminatedUnion('kind', [
          z.object({ kind: z.literal('primary') }).strict(),
          z.object({ kind: z.literal('existing_checkout'), checkout_id: id }).strict(),
          z
            .object({
              kind: z.literal('new_worktree'),
              id: id.optional(),
              root: z.string().min(1).optional(),
              base_ref: z.string().min(1).max(200).optional(),
              branch_name: z.string().min(1).max(200).optional(),
              checkout_mode: z.enum(['full', 'sparse_subproject']).optional(),
            })
            .strict(),
        ])
        .optional(),
    })
    .strict(),
  'conversations.get': z.object({ conversation_id: id }).strict(),
  // Explicit selection hint, never emitted by history reads or polling.
  'conversations.prepare': z.object({ conversation_id: id, expected_revision: z.number().int().positive() }).strict(),
  'conversations.mark_read': z.object({ conversation_id: id }).strict(),
  'conversations.changes_summary': z.object({ conversation_id: id, session_id: id.optional() }).strict(),
  'conversations.changes_detail': z.object({ conversation_id: id, session_id: id.optional(), file_id: id }).strict(),
  'conversations.edit_preview': z.object({ conversation_id: id, turn_id: id }).strict(),
  'conversations.branches': z.object({ conversation_id: id }).strict(),
  'conversations.rewind_preview': z.object({ conversation_id: id, turn_id: id }).strict(),
  'conversations.rewind': z.object({ conversation_id: id, turn_id: id, expected_revision: z.number().int().positive() }).strict(),
  'conversations.branch.select': z.object({ conversation_id: id, branch_id: id, expected_revision: z.number().int().positive() }).strict(),
  'conversations.resend': z.object({
    conversation_id:id,turn_id:id,id,expected_revision:z.number().int().positive(),
    text:z.string().trim().max(100000).default(''),
    attachments:z.array(z.object({artifact_id:id}).strict()).max(1500)
      .refine(items=>new Set(items.map(item=>item.artifact_id)).size===items.length).default([]),
    idempotency_key:id,runtime_options:inferenceOptionsSchema.optional(),settings:conversationSettingsSchema.optional(),
  }).strict().refine(message=>message.text.length>0||message.attachments.length>0,{message:'Write a message or attach a file.',path:['text']}),
  'conversations.delete': z
    .object({ conversation_id: id, expected_revision: z.number().int().positive() })
    .strict(),
  'conversations.archive': z
    .object({ conversation_id: id, expected_revision: z.number().int().positive(), archived: z.boolean() })
    .strict(),
  'conversations.restore': z
    .object({ conversation_id: id, expected_revision: z.number().int().positive() })
    .strict(),
  'conversations.purge': z
    .object({ conversation_id: id, expected_revision: z.number().int().positive() })
    .strict(),
  'conversations.fork': z
    .object({
      conversation_id: id,
      expected_revision: z.number().int().positive(),
      turn_id: id.optional(),
      title: z.string().trim().min(1).max(200).optional(),
    })
    .strict(),
  'conversations.list': z
    .object({
      project_id: id.optional(),
      include_archived: z.boolean().default(false),
      limit: z.number().int().min(1).max(200).default(100),
      before: id.optional(),
    })
    .strict(),
  'conversations.unread_counts': z.object({}).strict(),
  'conversations.list_archived': z
    .object({
      project_id: id.optional(),
      limit: z.number().int().min(1).max(200).default(100),
      before: id.optional(),
    })
    .strict(),
  'conversations.list_deleted': z
    .object({
      project_id: id.optional(),
      limit: z.number().int().min(1).max(200).default(100),
      before: id.optional(),
    })
    .strict(),
  'conversations.update': z
    .object({
      conversation_id: id,
      expected_revision: z.number().int().positive(),
      title: title.nullable().optional(),
      runtime_options: inferenceOptionsSchema.optional(),
      settings: conversationSettingsSchema.optional(),
      dsh_control_selection: z.array(z.enum(['mode', 'native_controls'])).optional(),
      expected_profile_revision: z.number().int().positive().optional(),
    })
    .strict(),
  'conversations.messages': z
    .object({
      conversation_id: id,
      limit: z.number().int().min(1).max(100).default(50),
      before: id.optional(),
      turn_id: id.optional(),
    })
    .strict()
    .refine(({ before, turn_id }) => !before || !turn_id, 'Use either a message cursor or an exact turn ID.'),
  'conversations.send': z
    .object({
      native_goal: z.string().trim().min(1).max(20000).optional(),
      native_goal_id: id.optional(),
      native_goal_action: z.literal('resume').optional(),
      conversation_id: id,
      id,
      expected_revision: z.number().int().positive(),
      text: z.string().trim().max(100000).default(''),
      runtime_options: inferenceOptionsSchema.optional(),
      settings: conversationSettingsSchema.optional(),
      attachments: z
        .array(z.object({ artifact_id: id }).strict())
        .max(1500)
        .refine((items) => new Set(items.map((item) => item.artifact_id)).size === items.length, {
          message: 'An attachment can only be included once per message.',
        })
        .default([]),
      new_context: z.boolean().default(false),
      work_location: z
        .object({
          kind: z.literal('new_worktree'),
          branch_name: z.string().min(1).max(200).optional(),
          base_ref: z.string().min(1).max(200).optional(),
          checkout_mode: z.enum(['full', 'sparse_subproject']).optional(),
        })
        .strict()
        .optional(),
      idempotency_key: id,
    })
    .strict()
    .refine((message) => message.text.length > 0 || message.attachments.length > 0, {
      message: 'Write a message or attach at least one file.',
      path: ['text'],
    }),
  'conversations.cancel': z.object({ conversation_id: id }).strict(),
  'conversations.calls.list': z.object({ conversation_id: id }).strict(),
  'conversations.calls.send': z
    .object({
      conversation_id: id,
      batch_id: id,
      expected_revision: z.number().int().positive().optional(),
      /** The main-conversation turn sent together with these calls (created right after them). */
      message_turn_id: id.optional(),
      calls: z
        .array(conversationCallItemSchema)
        .min(1)
        .max(8)
        .refine(
          (items) => new Set(items.map((item) => item.agent_profile_id)).size === items.length,
          { message: 'Each Agent may appear at most once per Call batch.' },
        ),
    })
    .strict(),
  'conversations.calls.set_included': z
    .object({
      conversation_id: id,
      call_id: id,
      included: z.boolean(),
    })
    .strict(),
  'conversations.calls.cancel': z
    .object({
      conversation_id: id,
      call_id: id,
    })
    .strict(),
  'conversations.calls.dismiss_seat': z
    .object({
      conversation_id: id,
      seat_id: id,
    })
    .strict(),
  'conversations.side_questions.list': z.object({ conversation_id: id }).strict(),
  'conversations.side_questions.create': z
    .object({
      conversation_id: id,
      id,
      source_turn_id: id.optional(),
      source_role: z.enum(['user', 'assistant']).optional(),
      quoted_text: z.string().max(12000).default(''),
      title: title.optional(),
    })
    .strict(),
  'conversations.side_questions.send': z
    .object({
      conversation_id: id,
      side_question_id: id,
      id,
      idempotency_key: id,
      text: z.string().trim().min(1).max(100000),
      quoted_text: z.string().max(12000).optional(),
      runtime_options: inferenceOptionsSchema.optional(),
    })
    .strict(),
  'conversations.side_questions.cancel': z
    .object({
      conversation_id: id,
      side_question_id: id,
    })
    .strict(),
  'conversations.side_questions.delete': z
    .object({
      conversation_id: id,
      side_question_id: id,
    })
    .strict(),
  'conversations.feedback.list': z.object({ conversation_id: id }).strict(),
  'conversations.feedback.set': z
    .object({
      conversation_id: id,
      target_kind: z.enum(['turn', 'call']),
      target_id: id,
      rating: z.enum(['positive']).nullable(),
      expected_revision: z.number().int().min(0),
    })
    .strict(),
  'conversations.usage_limit_continue.get': z.object({ conversation_id: id }).strict(),
  'conversations.usage_limit_continue.cancel': z
    .object({
      conversation_id: id,
      source_session_id: id.optional(),
    })
    .strict(),
  'conversations.usage_limit_continue.resume_now': z
    .object({
      conversation_id: id,
      source_session_id: id.optional(),
      idempotency_key: id.optional(),
    })
    .strict(),
} as const;
