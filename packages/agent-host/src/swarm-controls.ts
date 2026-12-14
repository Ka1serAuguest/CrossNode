import * as fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { CrossnodeError } from '../../contracts/src/error.ts';
import type { NativeControls, NativeProvider } from './native-controls.ts';
import { normalizeNativeToolKey } from './native-tool-redirects.ts';

export const DSH_CONTROLLED_HOME_MARKER = 'crossnode-dsh-controlled-home-v1\n';

export const SWARM_UNATTENDED_DENY_MESSAGE =
  'Unattended Swarm worker cannot prompt the user; report blockers to @coordinator on the Swarm board.';

export const swarmRuntimeControlsSchema = z
  .object({
    role: z.enum(['coordinator', 'worker']),
    depth: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    unattended: z.boolean(),
    worktree_jailed_writes: z.boolean().default(false),
    ephemeral_dsh_home: z.string().min(1).max(4096).optional(),
  })
  .strict();

export type SwarmRuntimeControls = z.infer<typeof swarmRuntimeControlsSchema>;

/** Native Claude orchestration/worktree/cron tools disabled for every Swarm member (including Coordinator). */
export const CLAUDE_SWARM_COORDINATOR_DISALLOWED_TOOLS = [
  'SendMessage',
  'ListAgents',
  'EnterWorktree',
  'ExitWorktree',
  'Workflow',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'Monitor',
  'RemoteTrigger',
] as const;

/** Full native Claude multi-agent/orchestration disable list enforced on Swarm workers (includes `Agent`). */
export const CLAUDE_SWARM_DISALLOWED_TOOLS = [
  'Agent',
  ...CLAUDE_SWARM_COORDINATOR_DISALLOWED_TOOLS,
] as const;

export const CLAUDE_SWARM_WORKER_UNATTENDED_DISALLOWED_TOOLS = [
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
] as const;

export const CLAUDE_SWARM_WORKTREE_WRITE_DISALLOWED_TOOLS = [
  'Edit',
  'Write',
  'NotebookEdit',
  'Bash',
] as const;

const NATIVE_SWARM_ORCHESTRATION_KEYS = new Set([
  'swarm',
  'teamcreate',
  'teamdelete',
  'sendmessage',
  'listagents',
  'managesubagents',
  'definesubagent',
  'workflow',
  'runworkflow',
  'worktree',
  'enterworktree',
  'exitworktree',
  'createworktree',
  'removeworktree',
  'schedule',
  'schedulewakeup',
  'cron',
  'croncreate',
  'crondelete',
  'cronlist',
  'remotetrigger',
  'monitor',
]);

const NATIVE_SWARM_ORCHESTRATION_SEGMENT_PATTERN =
  /(?:^|[_./:-])(?:swarm|worktree|cron|schedule|workflow)(?:$|[_./:-])/i;

const NATIVE_INTERACTIVE_PROMPT_KEYS = new Set([
  'questionnaire',
  'askuser',
  'askuserquestion',
  'askquestion',
  'requestuserinput',
  'userinput',
  'enterplanmode',
  'exitplanmode',
]);

const NATIVE_SUBAGENT_KEYS = new Set([
  'agent',
  'subagent',
  'subagentfork',
  'task',
  'taskagent',
  'spawnagent',
  'invokesubagent',
  'delegate',
  'delegateagent',
  'dispatchagent',
  'runsubagent',
  'createsubagent',
]);

function isMcpQualifiedTool(toolName: string): boolean {
  return toolName.startsWith('mcp__') || toolName.startsWith('crossnode__');
}

/**
 * Matches provider-native multi-agent orchestration, worktree, workflow, cron, or schedule tools
 * that must be denied across all Swarm members (coordinator & worker) so Crossnode Swarm MCP
 * remains the single orchestration control plane.
 */
export function isNativeSwarmOrchestrationTool(toolName: string | null | undefined): boolean {
  if (!toolName || typeof toolName !== 'string') return false;
  const trimmed = toolName.trim();
  if (!trimmed || isMcpQualifiedTool(trimmed)) return false;
  // ACP can fall back to a title such as "Read /docs/workflow.md". Match
  // the tool identifier or a known display name, never arbitrary arguments.
  const identifier = trimmed.split(/\s+/, 1)[0]!;
  return (
    NATIVE_SWARM_ORCHESTRATION_KEYS.has(normalizeNativeToolKey(trimmed)) ||
    NATIVE_SWARM_ORCHESTRATION_KEYS.has(normalizeNativeToolKey(identifier)) ||
    NATIVE_SWARM_ORCHESTRATION_SEGMENT_PATTERN.test(identifier)
  );
}

/**
 * Matches interactive user-question or plan-mode prompt tools that unattended Swarm workers
 * cannot invoke (even under `full_access`).
 */
export function isNativeInteractivePromptTool(toolName: string | null | undefined): boolean {
  if (!toolName || typeof toolName !== 'string') return false;
  const trimmed = toolName.trim();
  if (!trimmed || isMcpQualifiedTool(trimmed)) return false;
  const key = normalizeNativeToolKey(trimmed);
  return Boolean(key && NATIVE_INTERACTIVE_PROMPT_KEYS.has(key));
}

/**
 * Matches native subagent spawning tools disabled when `subagentPolicy === 'off'` or when running
 * as a Swarm worker (`swarm.role === 'worker'`).
 */
export function isNativeSubagentTool(toolName: string | null | undefined): boolean {
  if (!toolName || typeof toolName !== 'string') return false;
  const trimmed = toolName.trim();
  if (!trimmed || isMcpQualifiedTool(trimmed)) return false;
  const key = normalizeNativeToolKey(trimmed);
  return Boolean(key && NATIVE_SUBAGENT_KEYS.has(key));
}

export function clampSwarmNativeControls(
  provider: NativeProvider,
  controls: NativeControls,
  swarm: SwarmRuntimeControls,
  permission: 'read_only' | 'workspace_full',
): NativeControls {
  if (permission === 'read_only') {
    if (provider === 'claude') {
      return { provider: 'claude', permission_mode: 'plan' };
    }
    if (provider === 'codex') {
      return {
        provider: 'codex',
        permission_mode: 'read-only',
        sandbox_mode: 'read-only',
        approval_policy: 'never',
      };
    }
    if (provider === 'dsh') {
      return {
        provider: 'dsh',
        permission_mode: 'read-only',
        sandbox_mode: 'read-only',
        approval_policy: 'never',
      };
    }
    if (provider === 'minimax') {
      return { provider: 'minimax', permission_mode: 'read_only' };
    }
    if (provider === 'zcode') {
      return { provider: 'zcode', permission_mode: 'read_only' };
    }
    if (provider === 'grok') {
      return { provider: 'grok', permission_mode: 'read_only' };
    }
    return { provider: 'antigravity', permission_mode: 'read_only' };
  }
  if (swarm.worktree_jailed_writes) {
    if (provider === 'codex') {
      return {
        provider: 'codex',
        permission_mode: 'read-only',
        sandbox_mode: 'read-only',
        approval_policy: 'never',
      };
    }
    if (provider === 'dsh') {
      return {
        provider: 'dsh',
        permission_mode: 'read-only',
        sandbox_mode: 'read-only',
        approval_policy: 'never',
      };
    }
    if (provider === 'minimax') {
      return { provider: 'minimax', permission_mode: 'read_only' };
    }
    if (provider === 'zcode') {
      return { provider: 'zcode', permission_mode: 'read_only' };
    }
    if (provider === 'grok') {
      return { provider: 'grok', permission_mode: 'read_only' };
    }
  }
  return controls;
}

export function claudeDisallowedToolsForOptions(options: {
  webSearch?: 'disabled' | 'live' | 'cached';
  swarm?: SwarmRuntimeControls;
}): string[] {
  const disallowed: string[] = [];
  const seen = new Set<string>();
  const add = (tool: string) => {
    if (!seen.has(tool)) {
      seen.add(tool);
      disallowed.push(tool);
    }
  };
  if (options.webSearch === 'disabled') {
    add('WebSearch');
    add('WebFetch');
  }
  if (options.swarm) {
    const baseDisallowed =
      options.swarm.role === 'coordinator'
        ? CLAUDE_SWARM_COORDINATOR_DISALLOWED_TOOLS
        : CLAUDE_SWARM_DISALLOWED_TOOLS;
    for (const tool of baseDisallowed) add(tool);
    if (options.swarm.unattended) {
      for (const tool of CLAUDE_SWARM_WORKER_UNATTENDED_DISALLOWED_TOOLS) add(tool);
    }
    if (options.swarm.worktree_jailed_writes) {
      for (const tool of CLAUDE_SWARM_WORKTREE_WRITE_DISALLOWED_TOOLS) add(tool);
    }
  }
  return disallowed;
}

export function codexSwarmConfigOverrides(
  swarm?: SwarmRuntimeControls,
): Record<string, unknown> {
  if (!swarm) return {};
  return {
    ...(swarm.role === 'worker' ? { 'features.multi_agent': false } : {}),
    ...(swarm.unattended ? { 'features.default_mode_request_user_input': false } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function assertCodexMultiAgentDisabled(configReadResult: unknown): void {
  if (!isRecord(configReadResult)) return;
  const config = isRecord(configReadResult.config) ? configReadResult.config : configReadResult;
  const features = isRecord(config.features) ? config.features : undefined;
  if (features?.multi_agent === true || config['features.multi_agent'] === true) {
    throw new CrossnodeError(
      'INVALID_CONFIG',
      'Codex features.multi_agent remained enabled in Swarm mode (check user config.toml override).',
    );
  }
}

export function antigravitySwarmPolicyContext(
  swarm: SwarmRuntimeControls,
  subagentPolicy?: 'off' | 'balanced' | 'aggressive' | null,
): string {
  const isCoordinator = swarm.role === 'coordinator';
  const effectiveNativePolicy: 'off' | 'balanced' | 'aggressive' = !isCoordinator
    ? 'off'
    : subagentPolicy === 'off' || subagentPolicy === 'aggressive'
      ? subagentPolicy
      : 'balanced';
  const constraintLine = isCoordinator
    ? effectiveNativePolicy === 'off'
      ? 'Hard constraint (enforced by hook): native Antigravity workflow, schedule, built-in swarm, and persistent subagent management tools are disabled in Crossnode Swarm mode, and native `invoke_subagent` is disabled by your current subagent policy (`off`; only `image-generator` is permitted). '
      : 'Hard constraint (enforced by hook): native Antigravity workflow, schedule, built-in swarm, and persistent subagent management tools (`define_subagent`, `manage_subagents`, `run_workflow`, `schedule`, `swarm`) are disabled in Crossnode Swarm mode. Native subagents can reply via `send_message`. Lightweight `invoke_subagent` (`TypeName="self"` — never `"research"`, `"DeepInvestigator"`, or `"DeepCoder"` which lack Crossnode MCP; prefer `Model="flash"` for read-only scouts; `image-generator` also allowed) IS permitted for lightweight/non-Swarm follow-ups without spawning Swarm workers or rewriting the Swarm Overview panel. '
    : 'Hard constraint (enforced by hook): native Antigravity subagent, workflow, schedule, and built-in swarm tools are disabled in Crossnode Swarm mode (only `image-generator` is permitted when image generation is needed). ';
  const roleLine = isCoordinator
    ? 'Triage each turn before acting (user-explicit instructions always take precedence): for lightweight/non-Swarm follow-ups (quick Q&A, read-only or external-path exploration, small single-file edits), solve directly in `@coordinator` (optionally using lightweight `invoke_subagent` when permitted) without spawning Swarm workers or rewriting the Swarm Overview; for formal Swarm work (multi-module implementation, parallel disjoint edits, cross-vendor slots, or structured multi-track design/verification), act as a hands-on Swarm lead (combine orchestration and direct implementation — avoid both pure hands-off delegation and solo bottlenecks): update the Overview tasks via `swarm_overview_update`, handle small/tightly coupled edits, shared contracts, core wiring, integration, and verification directly (and optionally own one core track while workers run in parallel), and use `swarm_spawn` (omitting `authorized_slot_id` for same-provider helper workers, or passing `authorized_slot_id` for cross-vendor slots) for >=2 genuinely independent tracks. Coordinate all Swarm members exclusively through Crossnode MCP Swarm tools (`swarm_spawn`, `swarm_post`, `swarm_status`, etc.).'
    : swarm.depth < 2
      ? 'Do not use native Antigravity subagents (`invoke_subagent`, `define_subagent`, `send_message`, `manage_subagents`, `run_workflow`, `schedule`, `swarm`). Use Crossnode MCP Swarm tools (`swarm_spawn`, `swarm_post`, `swarm_schedule`) for any helper delegation, autonomous timers/wakeups, or coordination and report status/blockers to `@coordinator` on the Swarm board.'
      : 'Do not use native Antigravity subagents (`invoke_subagent`, `define_subagent`, `send_message`, `manage_subagents`, `run_workflow`, `schedule`, `swarm`). Complete your assigned slice directly using batched parallel Crossnode MCP tools and report status/blockers to `@coordinator` on the Swarm board.';
  const scheduleLine =
    isCoordinator || swarm.depth < 2
      ? ' Native `schedule` is replaced by Crossnode MCP `swarm_schedule` (`action:"create"|"list"|"cancel"`, with `delay_seconds`, `interval_seconds`, or `cron` and `target_name`) to set autonomous scheduled tasks and wake Swarm members.'
      : '';
  const unattendedLine = swarm.unattended
    ? ' Unattended Swarm mode is active: never call `ask_question` or wait for interactive user approval; post blockers to `@coordinator` on the Swarm board.'
    : '';
  const worktreeLine = swarm.worktree_jailed_writes
    ? ' All file edits and commands must execute via Crossnode MCP tools inside the assigned isolated worktree.'
    : '';
  return (
    '\n\n[Crossnode subagent policy]\n' +
    JSON.stringify({
      mode: 'swarm',
      role: swarm.role,
      depth: swarm.depth,
      unattended: swarm.unattended,
      ...(isCoordinator ? { native_subagent_policy: effectiveNativePolicy } : {}),
    }) +
    '\n' +
    constraintLine +
    roleLine +
    scheduleLine +
    unattendedLine +
    worktreeLine
  );
}

export function minimaxSwarmPolicyContext(
  swarm: SwarmRuntimeControls,
  subagentPolicy?: 'off' | 'balanced' | 'aggressive' | null,
): string {
  const isCoordinator = swarm.role === 'coordinator';
  const effectiveNativePolicy: 'off' | 'balanced' | 'aggressive' = !isCoordinator
    ? 'off'
    : subagentPolicy === 'off' || subagentPolicy === 'aggressive'
      ? subagentPolicy
      : 'balanced';
  const roleLine = isCoordinator
    ? 'Coordinate Swarm members through Crossnode MCP Swarm tools (`swarm_spawn`, `swarm_post`, `swarm_status`, `swarm_schedule`, etc.). Combine orchestration and direct implementation; keep shared contracts, core wiring, integration, and verification serialized while fanning out >=2 independent tracks to Swarm workers.'
    : swarm.depth < 2
      ? 'Do not use native MiniMax subagents in Crossnode Swarm mode. Use Crossnode MCP Swarm tools (`swarm_spawn`, `swarm_post`, `swarm_schedule`) for any helper delegation, autonomous timers/wakeups, or coordination and report status/blockers to `@coordinator` on the Swarm board.'
      : 'Do not use native MiniMax subagents in Crossnode Swarm mode. Complete your assigned slice directly using batched parallel Crossnode MCP tools and report status/blockers to `@coordinator` on the Swarm board.';
  const scheduleLine =
    isCoordinator || swarm.depth < 2
      ? ' Native `schedule` is replaced by Crossnode MCP `swarm_schedule` (`action:"create"|"list"|"cancel"`, with `delay_seconds`, `interval_seconds`, or `cron` and `target_name`) to set autonomous scheduled tasks and wake Swarm members.'
      : '';
  const unattendedLine = swarm.unattended
    ? ' Unattended Swarm mode is active: never prompt for interactive user approval or questions; post blockers to `@coordinator` on the Swarm board.'
    : '';
  const worktreeLine = swarm.worktree_jailed_writes
    ? ' All file edits and commands must execute via Crossnode MCP tools inside the assigned isolated worktree.'
    : '';
  return (
    '\n\n[Crossnode subagent policy]\n' +
    JSON.stringify({
      mode: 'swarm',
      role: swarm.role,
      depth: swarm.depth,
      unattended: swarm.unattended,
      ...(isCoordinator ? { native_subagent_policy: effectiveNativePolicy } : {}),
    }) +
    '\n' +
    roleLine +
    scheduleLine +
    unattendedLine +
    worktreeLine
  );
}

export function zcodeSwarmPolicyContext(
  swarm: SwarmRuntimeControls,
  subagentPolicy?: 'off' | 'balanced' | 'aggressive' | null,
): string {
  const isCoordinator = swarm.role === 'coordinator';
  const effectiveNativePolicy: 'off' | 'balanced' | 'aggressive' = !isCoordinator
    ? 'off'
    : subagentPolicy === 'off' || subagentPolicy === 'aggressive'
      ? subagentPolicy
      : 'balanced';
  const roleLine = isCoordinator
    ? 'Coordinate Swarm members through Crossnode MCP Swarm tools (`swarm_spawn`, `swarm_post`, `swarm_status`, etc.). Combine orchestration and direct implementation; keep shared contracts, core wiring, integration, and verification serialized while fanning out >=2 independent tracks to Swarm workers.'
    : swarm.depth < 2
      ? 'Do not use native ZCode subagents in Crossnode Swarm mode. Use Crossnode MCP Swarm tools (`swarm_spawn`, `swarm_post`) for any helper delegation or coordination and report status/blockers to `@coordinator` on the Swarm board.'
      : 'Do not use native ZCode subagents in Crossnode Swarm mode. Complete your assigned slice directly using batched parallel Crossnode MCP tools and report status/blockers to `@coordinator` on the Swarm board.';
  const unattendedLine = swarm.unattended
    ? ' Unattended Swarm mode is active: never prompt for interactive user approval or questions; post blockers to `@coordinator` on the Swarm board.'
    : '';
  const worktreeLine = swarm.worktree_jailed_writes
    ? ' All file edits and commands must execute via Crossnode MCP tools inside the assigned isolated worktree.'
    : '';
  return (
    '\n\n[Crossnode subagent policy]\n' +
    JSON.stringify({
      mode: 'swarm',
      role: swarm.role,
      depth: swarm.depth,
      unattended: swarm.unattended,
      ...(isCoordinator ? { native_subagent_policy: effectiveNativePolicy } : {}),
    }) +
    '\n' +
    roleLine +
    unattendedLine +
    worktreeLine
  );
}

export function grokSwarmPolicyContext(
  swarm: SwarmRuntimeControls,
  subagentPolicy?: 'off' | 'balanced' | 'aggressive' | null,
): string {
  const isCoordinator = swarm.role === 'coordinator';
  const effectiveNativePolicy: 'off' | 'balanced' | 'aggressive' = !isCoordinator
    ? 'off'
    : subagentPolicy === 'off' || subagentPolicy === 'aggressive'
      ? subagentPolicy
      : 'balanced';
  const roleLine = isCoordinator
    ? 'Coordinate Swarm members through Crossnode MCP Swarm tools (`swarm_spawn`, `swarm_post`, `swarm_status`, etc.). Combine orchestration and direct implementation; keep shared contracts, core wiring, integration, and verification serialized while fanning out >=2 independent tracks to Swarm workers.'
    : swarm.depth < 2
      ? 'Do not use native Grok subagents in Crossnode Swarm mode. Use Crossnode MCP Swarm tools (`swarm_spawn`, `swarm_post`) for any helper delegation or coordination and report status/blockers to `@coordinator` on the Swarm board.'
      : 'Do not use native Grok subagents in Crossnode Swarm mode. Complete your assigned slice directly using batched parallel Crossnode MCP tools and report status/blockers to `@coordinator` on the Swarm board.';
  const unattendedLine = swarm.unattended
    ? ' Unattended Swarm mode is active: never prompt for interactive user approval or questions; post blockers to `@coordinator` on the Swarm board.'
    : '';
  const worktreeLine = swarm.worktree_jailed_writes
    ? ' All file edits and commands must execute via Crossnode MCP tools inside the assigned isolated worktree.'
    : '';
  return (
    '\n\n[Crossnode subagent policy]\n' +
    JSON.stringify({
      mode: 'swarm',
      role: swarm.role,
      depth: swarm.depth,
      unattended: swarm.unattended,
      ...(isCoordinator ? { native_subagent_policy: effectiveNativePolicy } : {}),
    }) +
    '\n' +
    roleLine +
    unattendedLine +
    worktreeLine
  );
}

function assertValidEphemeralDshHomePath(dir: string): string {
  if (!dir || !path.isAbsolute(dir)) {
    throw new CrossnodeError('INVALID_CONFIG', 'Ephemeral DSH home path must be absolute.');
  }
  const resolved = path.resolve(dir);
  if (resolved === path.parse(resolved).root) {
    throw new CrossnodeError('INVALID_CONFIG', 'Ephemeral DSH home cannot be a filesystem root.');
  }
  return resolved;
}

async function assertAbsentFile(target: string): Promise<void> {
  const existing = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing) {
    throw new CrossnodeError(
      'SCOPE_DENIED',
      'Ephemeral DSH home must not contain external credentials, patches, or environment files.',
    );
  }
}

async function verifyOwnedMarker(dir: string): Promise<void> {
  const marker = path.join(dir, '.crossnode-home');
  const markerStat = await fs.lstat(marker).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (
    !markerStat?.isFile() ||
    markerStat.isSymbolicLink() ||
    (await fs.readFile(marker, 'utf8')) !== DSH_CONTROLLED_HOME_MARKER
  ) {
    throw new CrossnodeError(
      'SCOPE_DENIED',
      'Ephemeral DSH home is non-empty and not owned by Crossnode.',
    );
  }
}

/**
 * Safely prepares an isolated empty (or already Crossnode-owned) directory as an ephemeral
 * DSH home with the controlled `.crossnode-home` marker and zero credential copying.
 */
export async function prepareEphemeralDshHome(dir: string): Promise<string> {
  const resolved = assertValidEphemeralDshHomePath(dir);
  const existing = await fs.lstat(resolved).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      throw new CrossnodeError(
        'SCOPE_DENIED',
        'Ephemeral DSH home must be an ordinary private directory.',
      );
    }
  } else {
    await fs.mkdir(resolved, { recursive: true, mode: 0o700 });
    const created = await fs.lstat(resolved);
    if (!created.isDirectory() || created.isSymbolicLink()) {
      throw new CrossnodeError(
        'SCOPE_DENIED',
        'Ephemeral DSH home must be an ordinary private directory.',
      );
    }
  }

  const marker = path.join(resolved, '.crossnode-home');
  const entries = await fs.readdir(resolved);
  if (entries.length === 0) {
    await fs.writeFile(marker, DSH_CONTROLLED_HOME_MARKER, { flag: 'wx', mode: 0o600 });
  } else {
    await verifyOwnedMarker(resolved);
  }

  for (const forbidden of ['.credentials.yaml', '.env', 'cordis.patch.yml']) {
    await assertAbsentFile(path.join(resolved, forbidden));
  }

  return resolved;
}

/**
 * Safely removes an ephemeral DSH home directory only after confirming it is a non-symlink
 * directory carrying Crossnode's `.crossnode-home` marker.
 */
export async function cleanupEphemeralDshHome(dir: string): Promise<void> {
  const resolved = assertValidEphemeralDshHomePath(dir);
  const stat = await fs.lstat(resolved).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new CrossnodeError(
      'SCOPE_DENIED',
      'Refusing to remove non-directory or symlink ephemeral DSH home.',
    );
  }
  await verifyOwnedMarker(resolved);
  await fs.rm(resolved, { recursive: true, force: true });
}
