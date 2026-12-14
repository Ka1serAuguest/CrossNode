import { nativePermissionAuthoritySchema } from '../../contracts/src/permissions.ts';
import { z } from 'zod';
import { attachmentTransportLimits } from '../../agent-host/src/image-input.ts';
import { userAnswersSchema } from '../../contracts/src/user-input.ts';
import { elicitationResponseSchema } from '../../contracts/src/elicitation.ts';
import { dashboardProcedures } from './dashboard-contracts.ts';
import { backgroundTaskProcedures } from './background-tasks.ts';
import { usageProcedures } from './usage-contracts.ts';
import { trashProcedures } from './trash-contracts.ts';
import { historyOwnerProcedures } from './history-search.ts';
import { memoryOwnerProcedures } from './memory-store.ts';
import {
  LOCAL_FONT_FAMILY_MAX_CHARS,
  LOCAL_FONT_FAMILY_UNSAFE_RE,
  isValidLocalFontFamily,
  workbenchLastRouteSchema,
  wordWrapSchema,
} from './preferences.ts';
import { permissionModeSchema, approvalTools } from '../../contracts/src/permissions.ts';
import { teamPermissionProcedures } from './team-permissions.ts';
import {
  commandProfileSchema,
  id,
  invokeSchema,
  visualOriginSchema,
  browserSnapshotOptionsSchema,
  swarmGrantSchema,
} from '../../contracts/src/index.ts';
import { nodeSchema, nodeUpdateSchema, credentialSchema } from './nodes.ts';
import {
  nodeShareExportSchema,
  nodeSharePreviewSchema,
  nodeShareImportSchema,
} from './node-share.ts';
import { sessionRequestSchema } from './sessions.ts';
import { conversationProcedures } from './conversation-contracts.ts';
import { taskBrowserProcedures } from './task-browser-contracts.ts';
import { terminalProcedures } from './terminal-contracts.ts';
import { teamConversationProcedures } from './team-conversations.ts';
import { agentDiscoverySchema } from './agent-discovery.ts';
import {
  agentModelsSchema,
  antigravityLoginCancelSchema,
  antigravityLoginSchema,
  antigravityLoginStartSchema,
  antigravityLoginStatusSchema,
  antigravityLoginSubmitSchema,
} from './agent-models.ts';
import { agentLoadSchema } from './agent-loading.ts';
import { filePickerSchema } from './file-picker.ts';
import { inferenceOptionsSchema } from '../../agent-host/src/inference-options.ts';
import { agentTestStartSchema } from './agent-connection-tests.ts';
import { hostIdentitySchema } from './ssh-host-identity.ts';
import {
  onboardingStartSchema,
  onboardingPrepareSchema,
  onboardingFinishSchema,
  onboardingSelectUserSchema,
} from './node-onboarding.ts';
import {
  agentProfileSchema,
  agentProfileUpdateSchema,
  agentProfileArchiveSchema,
} from '../../agent-host/src/profile.ts';
import { connectionProcedures } from '../../connection-service/src/protocol.ts';
import { extensionProcedures } from '../../extensions/src/contracts.ts';
import { teamProcedures } from '../../teams/src/contracts.ts';
import { squadProcedures } from '../../squads/src/contracts.ts';
import { feedbackProcedures } from '../../squads/src/feedback-contracts.ts';
import { squadRunProcedures } from './squad-service.ts';
import { swarmOwnerProcedures } from '../../swarm/src/contracts.ts';
import { appearanceProcedures } from '../../teams/src/appearance.ts';
import { characterImport } from './character-assets.ts';
import { animationProcedures } from '../../teams/src/animation-contracts.ts';
import { verificationRun } from './verifications.ts';
import { sshPoolPolicySchema } from './ssh-pool.ts';
import { executionPolicySchema } from './execution-scheduler.ts';
export const API_VERSION = '1';
const project = z.object({ project_id: id }).strict();
const optionalFontFamilySchema = z
  .string()
  .max(LOCAL_FONT_FAMILY_MAX_CHARS)
  .refine(
    (value) =>
      (value.trim().length === 0 && !LOCAL_FONT_FAMILY_UNSAFE_RE.test(value)) ||
      isValidLocalFontFamily(value),
    { message: 'Local font family contains unsupported characters.' },
  )
  .nullable()
  .optional();
export const procedures = {
  ...dashboardProcedures,
  ...backgroundTaskProcedures,
  ...usageProcedures,
  ...trashProcedures,
  ...taskBrowserProcedures,
  ...terminalProcedures,
  ...teamPermissionProcedures,
  ...conversationProcedures,
  ...teamConversationProcedures,
  ...swarmOwnerProcedures,
  'nodes.ensure': z.object({ node_id: id }).strict(),
  'nodes.pool.get': z.object({ node_id: id }).strict(),
  'nodes.pool.configure': z
    .object({
      node_id: id,
      expected_revision: z.number().int().min(0),
      policy: sshPoolPolicySchema,
    })
    .strict(),
  'nodes.pool.clear_legacy_limits': z
    .object({
      node_id: id,
      expected_revision: z.number().int().min(0),
    })
    .strict(),
  'scheduler.status': z.object({}).strict(),
  'scheduler.configure': z
    .object({ expected_revision: z.number().int().min(0), policy: executionPolicySchema })
    .strict(),
  'scheduler.limit.set': z
    .object({
      expected_revision: z.number().int().min(0),
      max_active_tasks: z.number().int().min(1).nullable().optional(),
      clear_legacy_constraints: z.boolean().optional(),
    })
    .strict()
    .refine(
      (value) => value.max_active_tasks !== undefined || value.clear_legacy_constraints === true,
      'Specify max_active_tasks or clear_legacy_constraints.',
    ),
  ...connectionProcedures,
  ...extensionProcedures,
  ...teamProcedures,
  ...squadProcedures,
  ...feedbackProcedures,
  ...squadRunProcedures,
  ...appearanceProcedures,
  ...animationProcedures,
  'characters.import': characterImport,
  'characters.get': z.object({ id }).strict(),
  'characters.list': z.object({ include_archived: z.boolean().default(false) }).strict(),
  'characters.archive': z
    .object({ id, expected_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/) })
    .strict(),
  'verifications.run': verificationRun,
  'verifications.get': project.extend({ id }),
  'verifications.list': project.extend({
    team_id: id.optional(),
    job_id: id.optional(),
    limit: z.number().int().min(1).max(200).default(100),
  }),
  'teams.presence': z.object({ team_id: id }).strict(),
  'teams.reports': z.object({ team_id: id, job_id: id.optional() }).strict(),
  'teams.history': z
    .object({ team_id: id, limit: z.number().int().min(1).max(100).default(20) })
    .strict(),
  'teams.send': z
    .object({
      team_id: id,
      expected_revision: z.number().int().positive(),
      id,
      text: z.string().trim().min(1).max(50000),
      idempotency_key: id,
    })
    .strict(),
  'extensions.probe': z.object({ id }).strict(),
  'agent_profiles.create': agentProfileSchema.safeExtend({
    animation: z.object({ pack_id: id, pack_revision: z.number().int().positive() }).strict().optional(),
  }),
  'agent_profiles.discover': agentDiscoverySchema,
  'agent_profiles.discovery.start': agentDiscoverySchema,
  'agent_profiles.discovery.get': z.object({ scan_id: id }).strict(),
  'agent_profiles.discovery.cancel': z.object({ scan_id: id }).strict(),
  'agent_profiles.models': agentModelsSchema,
  'agent_profiles.antigravity_login': antigravityLoginSchema,
  'agent_profiles.antigravity_login.start': antigravityLoginStartSchema,
  'agent_profiles.antigravity_login.status': antigravityLoginStatusSchema,
  'agent_profiles.antigravity_login.submit': antigravityLoginSubmitSchema,
  'agent_profiles.antigravity_login.cancel': antigravityLoginCancelSchema,
  'agent_profiles.load': agentLoadSchema,
  'system.select_file': filePickerSchema,
  'agent_profiles.test.start': agentTestStartSchema,
  'agent_profiles.test.get': z.object({ id }).strict(),
  'agent_profiles.test.cancel': z.object({ id }).strict(),
  'agent_profiles.list': z.object({ include_archived: z.boolean().default(false) }).strict(),
  'agent_profiles.get': z.object({ id }).strict(),
  'agent_profiles.codex_network.get': z.object({ id }).strict(),
  'agent_profiles.codex_network.check': z.object({ id, expected_revision: z.number().int().positive() }).strict(),
  'agent_profiles.codex_network.set': z.object({
    id, expected_revision: z.number().int().positive(), network_revision: z.number().int().nonnegative(),
    mode: z.enum(['auto','default','system']),
  }).strict(),
  'agent_profiles.controls': z.object({ agent_profile_id: id }).strict(),
  'agent_profiles.permission_default.set': z
    .object({
      agent_profile_id: id,
      permission_id: z
        .string()
        .regex(/^(?:[A-Za-z][A-Za-z0-9_-]{0,79}|codex-profile:[^\x00-\x1f\x7f]{1,120})$/)
        .nullable(),
      full_access_confirmed: z.boolean().default(false),
    })
    .strict(),
  'agent_profiles.update': agentProfileUpdateSchema,
  'agent_profiles.archive': agentProfileArchiveSchema,
  'agent_profiles.delete': agentProfileArchiveSchema,
  'agent_profiles.history': z
    .object({ id, limit: z.number().int().min(1).max(100).default(20) })
    .strict(),
  'agent_profiles.preview': z.object({ id }).strict(),
  'agent_profiles.probe': z.object({ id }).strict(),
  'agent_profiles.diagnose': z.object({ id }).strict(),
  'agent_profiles.account': z.object({ id, refresh: z.boolean().optional() }).strict(),
  'system.capabilities': z.object({}).strict(),
  'projections.thread_shells': z
    .object({
      project_id: id,
      limit: z.number().int().min(1).max(200).default(50),
      include_archived: z.boolean().default(false),
    })
    .strict(),
  'projections.unread_summary': z.object({}).strict(),
  'system.update.status': z.object({}).strict(),
  'system.preferences.get': z.object({}).strict(),
  'system.preferences.set': z
    .object({
      locale: z.enum(['zh-CN', 'zh-TW', 'en']).optional(),
      notify_mode: z.enum(['never', 'background', 'always']).optional(),
      notify_approvals: z.boolean().optional(),
      memory_enabled: z.boolean().optional(),
      usage_limit_auto_continue: z.boolean().optional(),
      interleaved_progress_commentary: z.boolean().optional(),
      swarm_auto_bootstrap: z.enum(['on_user_request', 'always', 'manual_only']).optional(),
      word_wrap: wordWrapSchema.optional(),
      last_route: workbenchLastRouteSchema.nullable().optional(),
      reply_font_style: z.enum(['serif', 'sans']).optional(),
      local_font_family: optionalFontFamilySchema,
      ui_font_family: optionalFontFamilySchema,
      mono_font_family: optionalFontFamilySchema,
    })
    .strict()
    .refine(
      (value) =>
        value.locale !== undefined ||
        value.notify_mode !== undefined ||
        value.notify_approvals !== undefined ||
        value.memory_enabled !== undefined ||
        value.usage_limit_auto_continue !== undefined ||
        value.interleaved_progress_commentary !== undefined || value.swarm_auto_bootstrap !== undefined ||
        value.last_route !== undefined ||
        Object.keys(value.word_wrap ?? {}).length > 0 ||
        value.reply_font_style !== undefined ||
        value.local_font_family !== undefined ||
        value.ui_font_family !== undefined ||
        value.mono_font_family !== undefined,
      { message: 'Provide a preference to update.' },
    ),
  'system.minimax_plan_quota.get': z.object({}).strict(),
  'system.minimax_plan_quota.set': z.object({
    site: z.enum(['cn', 'io']).optional(),
    key: z.string().max(4096).regex(/^[^\r\n]*$/).nullable(),
  }).strict().refine(p => !p.key?.trim() || !!p.site, { message: 'Select the M Plan region.' }),
  'system.fonts.list': z.object({ refresh: z.boolean().optional() }).strict(),
  'events.state': z
    .object({
      source: z.enum(['project', 'team', 'session', 'system']),
      project_id: id.optional(),
      team_id: id.optional(),
      session_id: id.optional(),
    })
    .strict(),
  'system.diagnostics': z.object({}).strict(),
  'backups.list': z.object({}).strict(),
  'backups.create': z.object({}).strict(),
  'backups.restore': z.object({ backup_id: id, destination: z.string().min(1) }).strict(),
  'browsers.create': project.extend({
    id,
    service_id: id,
    channel: z.enum(['msedge', 'chrome']).default('msedge'),
    width: z.number().int().min(320).max(2560).default(1280),
    height: z.number().int().min(240).max(1600).default(800),
  }),
  'browsers.list': project.extend({
    include_closed: z.boolean().default(false),
    limit: z.number().int().min(1).max(200).default(100),
    before: id.optional(),
  }),
  'browsers.snapshot': project.extend({ browser_id: id, ...browserSnapshotOptionsSchema.shape }),
  'browsers.navigate': project.extend({
    browser_id: id,
    url: z.string().min(1).max(2000),
    idempotency_key: id,
    snapshot: browserSnapshotOptionsSchema.optional(),
  }),
  'browsers.action': project.extend({
    browser_id: id,
    action: z.enum(['click', 'fill', 'select', 'press']),
    selector: z.string().min(1).max(500),
    value: z.string().max(10000).optional(),
    idempotency_key: id,
    snapshot: browserSnapshotOptionsSchema.optional(),
  }),
  'browsers.screenshot': project.extend({ browser_id: id }),
  'browsers.events': project.extend({ browser_id: id, after: z.number().int().min(0).default(0) }),
  'browsers.close': project.extend({ browser_id: id }),
  'services.register': project.extend({
    id,
    profile_id: id,
    url: z
      .string()
      .url()
      .refine((value) => {
        const u = new URL(value);
        return (
          u.protocol === 'http:' &&
          u.hostname === '127.0.0.1' &&
          Boolean(u.port) &&
          !u.username &&
          !u.password &&
          !u.hash
        );
      }),
    max_duration_ms: z.number().int().min(1000).max(86400000).default(3600000),
    checkout_id: id.optional(),
  }),
  'services.list': project,
  'services.start': project.extend({ service_id: id, idempotency_key: id }),
  'services.stop': project.extend({ service_id: id }),
  'services.health': project.extend({ service_id: id }),
  'workspaces.list': project,
  'workspaces.create': project.extend({
    id,
    root: z.string().min(1).optional(),
    ref: z.string().min(1).max(200).default('HEAD'),
    branch: z.string().min(1).max(200).optional(),
    create_branch: z.boolean().optional(),
    checkout_mode: z.enum(['full', 'sparse_subproject']).optional(),
    seed_ignored_paths: z.array(z.string().min(1).max(500)).max(50).optional(),
    bootstrap_profile_id: id.nullable().optional(),
    run_bootstrap: z.boolean().optional(),
  }),
  'workspaces.authorize_repo': project.extend({
    scope: z.enum(['sparse_subproject', 'full_repo']),
  }),
  'workspaces.adopt': project.extend({
    id,
    root: z.string().min(1),
  }),
  'workspaces.rebind': project.extend({
    workspace_id: id,
  }),
  'workspaces.remove': project.extend({
    workspace_id: id,
    force: z.boolean().default(false),
    delete_branch: z.boolean().default(true),
  }),
  'workspaces.policy.get': project,
  'workspaces.policy.set': project.extend({
    default_base_dir: z.string().min(1).nullable().optional(),
    subproject_checkout_mode: z.enum(['full', 'sparse_subproject']).optional(),
    auto_seed_ignored_paths: z.array(z.string().min(1).max(500)).max(50).optional(),
    bootstrap_command_profile_id: id.nullable().optional(),
    on_bootstrap_failure: z.enum(['degrade', 'fail']).optional(),
    primary_write_policy: z.enum(['parallel', 'exclusive']).optional(),
    default_work_location: z.enum(['primary', 'new_worktree']).optional(),
  }),
  'workspaces.leases.list': project,
  'workspaces.leases.reconcile': project.extend({
    checkout_id: id,
    note: z.string().trim().min(1).max(500),
  }),
  'workspaces.changes': project.extend({
    workspace_id: id,
  }),
  'workspaces.compare': project.extend({
    workspace_id: id,
    paths: z.array(z.string().min(1)).min(1).max(100),
  }),
  'workspaces.integrate': project.extend({
    workspace_id: id,
    paths: z.array(z.string().min(1)).min(1).max(100),
    inspection_hash: z.string().min(1),
    idempotency_key: id,
    overwrite_conflicts: z.boolean().default(false),
  }),
  'workspaces.commit': project.extend({
    workspace_id: id,
    message: z.string().trim().min(1).max(2000),
    idempotency_key: id,
  }),
  'workspaces.merge': project.extend({
    workspace_id: id,
    mode: z.enum(['merge', 'squash']).default('merge'),
    commit_message: z.string().trim().min(1).max(2000).optional(),
    delete_after: z.boolean().default(false),
    idempotency_key: id,
  }),
  'system.events': z
    .object({
      after: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).default(100),
      latest: z.boolean().default(false),
    })
    .strict(),
  'tasks.create': project.extend({
    id,
    title: z.string().trim().min(1).max(200),
    description: z.string().max(10000).default(''),
  }),
  'tasks.list': project,
  'tasks.get': z.object({ task_id: id }).strict(),
  'tasks.link_session': z
    .object({ task_id: id, session_id: id, role: z.enum(['builder', 'reviewer', 'tester']) })
    .strict(),
  'tasks.handoff': project.extend({
    id,
    task_id: id,
    source_session_id: id,
    summary: z.string().min(1).max(10000),
    operation_ids: z.array(id).max(100),
    risks: z.array(z.string().max(1000)).max(50).default([]),
    code_anchor: z
      .object({
        checkout_id: id,
        base_oid: z.string().min(7).max(64).optional(),
        candidate_oid: z.string().min(7).max(64).optional(),
        candidate_tree_oid: z.string().min(7).max(64).optional(),
        verification_ids: z.array(id).max(50).optional(),
      })
      .strict()
      .optional(),
  }),
  'tasks.review': z
    .object({
      task_id: id,
      expected_revision: z.number().int().min(1),
      accepted: z.boolean(),
      note: z.string().trim().min(1).max(2000),
    })
    .strict(),
  'artifacts.register': project.extend({ path: z.string().min(1), checkout_id: id.optional() }),
  'artifacts.import_image': project.extend({
    label: z
      .string()
      .trim()
      .min(1)
      .max(150)
      .regex(/^[^\\/\x00-\x1f\x7f]+$/),
    mime_type: z.literal('image/png'),
    image_base64: z
      .string()
      .min(1)
      .max(Math.ceil((1024 * 1024) / 3) * 4),
  }),
  'artifacts.list': project,
  'artifacts.import_file': project.extend({
    name: z.string().trim().min(1).max(255).regex(/^[^\\/\x00-\x1f\x7f]+$/),
    mime_type: z.string().min(1).max(255).regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+(?:\s*;.*)?$/),
    data_base64: z.string().max(Math.ceil(attachmentTransportLimits.rpcFileBytes / 3) * 4),
  }),
  'artifacts.read': project.extend({
    artifact_id: id,
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(262144).default(65536),
    encoding: z.enum(['base64', 'utf8']).default('base64'),
  }),
  'nodes.list': z.object({}).strict(),
  'nodes.onboarding.host_key': hostIdentitySchema,
  'nodes.onboarding.start': onboardingStartSchema,
  'nodes.onboarding.get': z.object({ id }).strict(),
  'nodes.onboarding.select_user':onboardingSelectUserSchema,
  'nodes.onboarding.prepare': onboardingPrepareSchema,
  'nodes.onboarding.finish': onboardingFinishSchema,
  'nodes.onboarding.cancel': z.object({ id }).strict(),
  'nodes.telemetry.get': z.object({ node_id: id }).strict(),
  'nodes.telemetry.history': z
    .object({
      node_id: id,
      after: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(120).default(120),
      epoch: z.string().uuid().optional(),
    })
    .strict(),
  'nodes.register': nodeSchema,
  'nodes.update': nodeUpdateSchema,
  'nodes.history': z
    .object({ node_id: id, limit: z.number().int().min(1).max(100).default(20) })
    .strict(),
  'nodes.connect': z
    .object({
      node_id: id,
      credentials: credentialSchema.default({}),
      remember_credentials: z.boolean().default(false),
      use_saved_credentials: z.boolean().default(true),
      confirm_pending_trust: z.boolean().optional(),
    })
    .strict(),
  'nodes.credentials.status': z.object({ node_id: id }).strict(),
  'nodes.credentials.forget': z.object({ node_id: id }).strict(),
  'nodes.disconnect': z.object({ node_id: id }).strict(),
  'nodes.remove': z.object({ node_id: id }).strict(),
  'nodes.share.export': nodeShareExportSchema,
  'nodes.share.preview': nodeSharePreviewSchema,
  'nodes.share.import': nodeShareImportSchema,
  'sessions.create': sessionRequestSchema,
  'sessions.list': z
    .object({
      project_id: id.optional(),
      limit: z.number().int().min(1).max(200).default(100),
      before: id.optional(),
    })
    .strict(),
  'sessions.get': z.object({ session_id: id }).strict(),
  'sessions.options.set': z
    .object({
      session_id: id,
      expected_revision: z.number().int().nonnegative(),
      options: inferenceOptionsSchema,
    })
    .strict(),
  'teams.member_options.get': z.object({ team_id: id, member_id: id }).strict(),
  'teams.member_options.set': z
    .object({
      team_id: id,
      member_id: id,
      expected_revision: z.number().int().nonnegative(),
      options: inferenceOptionsSchema,
    })
    .strict(),
  'sessions.cancel': z.object({ session_id: id }).strict(),
  'sessions.events': z
    .object({
      session_id: id,
      after: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).default(100),
      latest: z.boolean().default(false),
      exclude_kinds: z.array(z.string().min(1).max(80)).max(20).optional(),
    })
    .strict(),
  'projects.list': z.object({}).strict(),
  'projects.register': z
    .object({ id, name: z.string().trim().min(1).max(100), root: z.string().min(1) })
    .strict(),
  'projects.ensure_scratch': z.object({}).strict(),
  'projects.open': project,
  'projects.get': project,
  'projects.remove': project,
  'projects.update_settings': z
    .object({
      project_id: id,
      sandbox_mode: z.enum(['host_contained', 'workspace_sandbox', 'strict_offline']).nullable().optional(),
      allow_project_env_files: z.boolean().optional(),
    })
    .strict(),
  'projects.inspect': project,
  'projects.rules': project.extend({ path: z.string().default('') }),
  'commands.list': project,
  'commands.register': project.extend({ profile: commandProfileSchema }),
  'grants.list': project,
  'grants.get': project.extend({ grant_id: id }),
  'grants.issue': project.extend({
    native_permissions: nativePermissionAuthoritySchema.optional(),
    permission_mode: permissionModeSchema.optional(),
    full_access_confirmed: z.boolean().optional(),
    session_id: id,
    modes: z.array(z.enum(['read', 'edit', 'execute'])).min(1),
    command_profiles: z.array(id).default([]),
    browser_ids: z.array(id).default([]),
    visual_origins: z.array(visualOriginSchema).max(8).default([]),
    artifact_ids: z.array(id).default([]),
    approval_tools: z
      .array(
        z.enum(approvalTools),
      )
      .default([
        'changes_apply',
        'changes_restore',
        'commands_start',
        'browser_action',
        'browser_navigate',
      ]),
    ttl_seconds: z.number().int().min(60).max(86400).default(3600),
    checkout_id: id.optional(),
    lease_epoch: z.number().int().positive().optional(),
    workspace_jailed: z.boolean().optional(),
    swarm: swarmGrantSchema.optional(),
  }),
  'grants.revoke': project.extend({ grant_id: id }),
  'approvals.list': project.extend({ conversation_id: id.optional() }),
  'questions.list': project.extend({ conversation_id: id.optional(), team_id: id.optional(), include_resolved: z.boolean().default(false) }),
  'questions.answer': project.extend({ question_id: id, answers: userAnswersSchema }),
  'questions.respond': project.extend({ question_id: id, response: elicitationResponseSchema }),
  'questions.cancel': project.extend({ question_id: id }),
  'subagents.list': project.extend({ conversation_id: id.optional(), team_id: id.optional() }),
  'subagents.get': project.extend({
    subagent_id: id,
    before: z.number().int().positive().optional(),
    after: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(1000).default(200),
  }),
  'subagents.stop': project.extend({
    subagent_id: id,
    attempt_id: z.string().min(1).max(200).optional(),
    attempt_seq: z.number().int().positive().optional(),
  }),
  'pending.summary': z.object({}).strict(),
  'approvals.get': project.extend({ operation_id: id, reveal_content: z.boolean().default(false) }),
  'approvals.revalidate': project.extend({ operation_id: id, expected_request_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/) }),
  'approvals.browser_upload_grants.list': project.extend({ conversation_id: id.optional() }),
  'approvals.browser_upload_grants.clear': project.extend({
    conversation_id: id.optional(), origin: z.string().min(1).optional(), idempotency_key: id,
  }),
  'approvals.decide': project.extend({
    upload_grant_scope: z.enum(['once', 'session_origin']).optional(),
    operation_id: id,
    approved: z.boolean(),
    note: z.string().trim().min(1).max(2000),
  }),
  'tools.invoke': project.extend({ request: invokeSchema }),
  'operations.list': project.extend({ limit: z.number().int().min(1).max(1000).default(100) }),
  'operations.get': project.extend({ operation_id: id }),
  'operations.lookup': project.extend({
    grant_id: id,
    idempotency_key: id,
    request_hash: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
  }),
  'operations.page': project.extend({
    before: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(200).default(100),
    grant_id: id.optional(),
    session_id: id.optional(),
  }),
  'operations.inspect': project.extend({ operation_id: id }),
  'operations.reconcile': project.extend({
    operation_id: id,
    inspection_hash: z.string().min(1),
    note: z.string().trim().max(2000).optional(),
    acknowledge_external_effects: z.literal(true),
    decision: z.literal('keep_current'),
  }),
  'events.list': project.extend({
    after: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(200).default(100),
  }),
  'git.status': project.extend({
    workspace_id: id.optional(),
    include_stats: z.boolean().default(false),
  }),
  'git.commit': project.extend({
    workspace_id: id.optional(),
    message: z.string().trim().min(1).max(2000),
    paths: z.array(z.string().trim().min(1).max(4096)).min(1).max(500),
    idempotency_key: id,
    conversation_id: id.optional(),
  }),
  'git.diff': project.extend({
    workspace_id: id.optional(),
    path: z.string().optional(),
    staged: z.boolean().default(false),
  }),
  'git.summary': project.extend({
    workspace_id: id.optional(),
    refresh: z.boolean().default(true),
  }),
  'git.worktrees': project,
  'git.branches': project.extend({
    workspace_id: id.optional(),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().regex(/^\d+$/).optional(),
  }),
  'git.log': project.extend({
    workspace_id: id.optional(),
    ref: z.string().trim().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(200).default(30),
    cursor: z.string().regex(/^\d+$/).optional(),
  }),
  'files.preview': project.extend({
    workspace_id: id.optional(),
    path: z.string().trim().min(1).max(4096),
  }),
  'files.write': project.extend({
    workspace_id: id.optional(),
    path: z.string().trim().min(1).max(4096),
    content: z.string().max(2 * 1024 * 1024),
    expected_sha256: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable(),
    idempotency_key: id,
  }),
  'files.list': project.extend({
    workspace_id: id.optional(),
    path: z.string().trim().max(4096).default(''),
  }),
  'files.locate': project.extend({
    workspace_id: id.optional(),
    name: z.string().trim().min(1).max(255),
  }),
  'files.locate_batch': project.extend({
    workspace_id: id.optional(),
    names: z.array(z.string().max(255)).min(1).max(100),
    limit: z.number().int().min(1).max(10).optional(),
  }),
  'files.external_capabilities': project,
  'files.open_external': project.extend({
    workspace_id: id.optional(),
    path: z.string().trim().min(1).max(4096),
    action: z.enum(['default', 'reveal', 'editor']),
    line: z.number().int().min(1).optional(),
  }),
  ...historyOwnerProcedures,
  ...memoryOwnerProcedures,
} as const;
export type Procedure = keyof typeof procedures;
const publicProcedures = Object.entries(procedures).filter(
  ([name]) => !/^(teams|squads|team_conversations)\./.test(name) && name !== 'verifications.run',
);
export const rpcSchema = z
  .object({
    api_version: z.literal(API_VERSION),
    request_id: id,
    method: z.enum(publicProcedures.map(([name]) => name) as [Procedure, ...Procedure[]]),
    params: z.record(z.string(), z.unknown()),
  })
  .strict();
export const rpcErrorSchema = z
  .object({
    api_version: z.literal(API_VERSION),
    request_id: id.nullable(),
    ok: z.literal(false),
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        outcome: z.enum(['rejected', 'unknown']),
      })
      .strict(),
  })
  .strict();
export function apiSchema() {
  return {
    api_version: API_VERSION,
    envelope: z.toJSONSchema(rpcSchema),
    error_envelope: z.toJSONSchema(rpcErrorSchema),
    procedures: Object.fromEntries(
      publicProcedures.map(([name, schema]) => [name, z.toJSONSchema(schema)]),
    ),
  };
}
