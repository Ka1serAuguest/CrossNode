import path from 'node:path';
import type { CommandProfile } from '../../contracts/src/index.ts';
import type { Host } from '../../p0-host/src/host.ts';

export type SessionActivityPhase =
  | 'starting'
  | 'queued'
  | 'connecting_node'
  | 'preparing_runtime'
  | 'preparing_bridge'
  | 'forking_session'
  | 'starting_cli'
  | 'initializing_agent'
  | 'restoring_session'
  | 'submitting_message'
  | 'validating_message'
  | 'configuring_permissions'
  | 'reusing_runtime'
  | 'compacting_context'
  | 'recovering_compact'
  | 'recovering_runtime'
  | 'syncing_runtime'
  | 'transferring_images'
  | 'waiting_model'
  | 'thinking'
  | 'responding'
  | 'reading'
  | 'searching'
  | 'editing'
  | 'running_command'
  | 'testing'
  | 'building'
  | 'browsing'
  | 'waiting_approval'
  | 'waiting_input'
  | 'cancelling'
  | 'finishing'
  | 'idle'
  | 'failed'
  | 'unknown';
export interface SessionActivity {
  phase: SessionActivityPhase;
  source: 'lifecycle' | 'native' | 'host';
  updated_at: string;
  tool: string | null;
  command_profile: string | null;
  received_bytes?: number;
  total_bytes?: number;
  transfer_state?: 'receiving' | 'waiting_connection';
}
export type ActivityHint = Omit<SessionActivity, 'updated_at'>;
const startupPhases = new Set<SessionActivityPhase>([
  'starting',
  'queued',
  'connecting_node',
  'preparing_runtime',
  'preparing_bridge',
  'forking_session',
  'starting_cli',
  'initializing_agent',
  'restoring_session',
  'submitting_message',
  'validating_message',
  'configuring_permissions',
  'reusing_runtime',
]);
export const isStartupActivity = (phase: SessionActivityPhase) => startupPhases.has(phase);
const record = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};
export const activityHint = (
  phase: SessionActivityPhase,
  source: SessionActivity['source'] = 'native',
  tool: string | null = null,
  command_profile: string | null = null,
): ActivityHint => ({ phase, source, tool, command_profile });

export function sameActivity(a: ActivityHint, b: ActivityHint): boolean {
  return a.phase === b.phase && a.source === b.source && a.tool === b.tool && a.command_profile === b.command_profile &&
    a.received_bytes === b.received_bytes && a.total_bytes === b.total_bytes && a.transfer_state === b.transfer_state;
}

const recordedPhases = new Set<string>([...startupPhases, 'compacting_context', 'recovering_compact', 'recovering_runtime',
  'syncing_runtime', 'transferring_images', 'waiting_model', 'thinking', 'responding', 'reading', 'searching', 'editing',
  'running_command', 'testing', 'building', 'browsing', 'waiting_approval', 'waiting_input', 'cancelling', 'finishing', 'idle', 'failed', 'unknown']);
/** Restore only the fields this projection owns, including old records without
 * transfer metadata. Provider text and arbitrary event fields stay out. */
export function recordedSessionActivity(value: unknown): ActivityHint | undefined {
  const input = record(value);
  if (!recordedPhases.has(input.phase) || !['native', 'host', 'lifecycle'].includes(input.source)) return;
  if (input.phase === 'transferring_images')
    return nativeSessionActivity('', '', {method: 'crossnode/imageTransferProgress', params: input});
  return activityHint(input.phase, input.source, typeof input.tool === 'string' ? input.tool : null,
    typeof input.command_profile === 'string' ? input.command_profile : null);
}

export interface NativeActivityState { native: ActivityHint; image?: ActivityHint }
/** A completed image request clears the aggregate transfer wait, not unrelated
 * parallel native work that has already started responding or running. */
export function advanceNativeActivity(current: NativeActivityState, hint: ActivityHint, method: unknown): NativeActivityState {
  if (method === 'crossnode/imageTransferProgress') {
    if (hint.phase === 'transferring_images') return {...current, image: hint};
    return {native: current.native.phase === 'reading' && ['images_read', 'video_frames', 'documents_read', 'media_read'].includes(current.native.tool ?? '')
      ? activityHint('waiting_model') : current.native};
  }
  if (method === 'crossnode/runtimeProgress' && !['recovering_runtime', 'syncing_runtime'].includes(hint.phase) &&
      !isStartupActivity(current.native.phase) && current.native.phase !== 'waiting_model') return current;
  return {native: hint, ...(current.image ? {image: current.image} : {})};
}

/** Infer only from the Owner-configured executable/argv, never model prose or caller-supplied shell text. */
export function commandActivity(profile: CommandProfile | undefined): SessionActivityPhase {
  if (!profile) return 'running_command';
  const executable = path
    .basename(profile.executable.replaceAll('\\', '/'))
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/, '');
  const args = profile.args;
  if (args.some((arg) => ['--version', '--help', '-h'].includes(arg))) return 'running_command';
  if (['pytest', 'jest', 'vitest', 'ctest', 'mocha'].includes(executable)) return 'testing';
  if (executable === 'node' && args[0] === '--test') return 'testing';
  if (
    ['python', 'python3'].includes(executable) &&
    args[0] === '-m' &&
    ['pytest', 'unittest'].includes(args[1])
  )
    return 'testing';
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(executable)) {
    const script = args[0] === 'run' ? args[1] : args[0];
    if (/^(test|tests)(:|$)/.test(script ?? '')) return 'testing';
    if (/^build(:|$)/.test(script ?? '')) return 'building';
  }
  if (['cargo', 'go', 'mvn', 'gradle', 'dotnet'].includes(executable)) {
    if (args[0] === 'test') return 'testing';
    if (['build', 'compile', 'package'].includes(args[0])) return 'building';
  }
  if (executable === 'node' && args[0] && /^build[-_.].*\.[cm]?[jt]s$/.test(path.basename(args[0])))
    return 'building';
  return 'running_command';
}

function toolActivity(name: unknown): ActivityHint | undefined {
  if (typeof name !== 'string') return;
  const tool = name.replace(/^mcp__crossnode__/, '').replace(/^crossnode__/, '').replace(/^crossnode_/, '');
  if (
    [
      'files_read',
      'files_stat',
      'documents_read',
      'images_read',
      'video_frames',
      'media_read',
      'files_list',
      'rules_read',
      'skills_read',
      'skills_install_status',
      'artifacts_read',
      'workspace_info',
      'changes_get',
      'commands_output',
    ].includes(tool)
  )
    return activityHint('reading', 'native', tool);
  if (
    ['files_search', 'git_status', 'git_diff'].includes(tool) ||
    ['WebSearch', 'WebFetch'].includes(tool)
  )
    return activityHint('searching', 'native', tool);
  if (['browser_snapshot', 'browser_screenshot', 'visual_capture'].includes(tool))
    return activityHint('browsing', 'native', tool);
  // Mutations and commands may still need approval. Their active phase comes from the Host.
  if (
    [
      'changes_apply',
      'changes_restore',
      'changes_preview',
      'artifacts_save',
      'commands_start',
      'browser_action',
      'browser_batch',
      'browser_eval',
      'browser_emulate',
      'browser_navigate',
      'mcp_call',
      'skills_install',
      'skills_install_cancel',
    ].includes(tool)
  )
    return activityHint('waiting_model');
}

/** Structured provider protocol facts only. No reasoning text or tool input enters the result. */
export function nativeSessionActivity(
  provider: string,
  kind: string,
  input: unknown,
): ActivityHint | undefined {
  const native = record(input),
    params = record(native.params);
  if (native.method === 'crossnode/imageTransferProgress') {
    if (params.phase === 'waiting_model') return activityHint('waiting_model');
    if (params.phase !== 'transferring_images' ||
        !Number.isSafeInteger(params.received_bytes) || params.received_bytes < 0 ||
        !['receiving', 'waiting_connection'].includes(params.transfer_state) ||
        params.total_bytes !== undefined && (!Number.isSafeInteger(params.total_bytes) || params.total_bytes < params.received_bytes)) return;
    return { ...activityHint('transferring_images', 'native', params.tool === 'documents_read' ? 'documents_read' : null), received_bytes: params.received_bytes,
      ...(params.total_bytes === undefined ? {} : {total_bytes: params.total_bytes}), transfer_state: params.transfer_state };
  }
  if (
    native.method === 'crossnode/runtimeProgress' &&
    [
      'starting_cli',
      'preparing_bridge',
      'forking_session',
      'initializing_agent',
      'restoring_session',
      'submitting_message',
      'validating_message',
      'configuring_permissions',
      'reusing_runtime',
      'compacting_context',
      'recovering_compact',
      'recovering_runtime',
      'syncing_runtime',
      'waiting_model',
    ].includes(params.phase)
  )
    return activityHint(params.phase, 'lifecycle');
  if (kind === 'turn.finished') return activityHint('finishing', 'lifecycle');
  if (
    kind === 'session.started' ||
    native.method === 'crossnode/sessionConfigured' ||
    native.method === 'turn/started'
  )
    return activityHint('waiting_model');
  if (kind === 'message.delta') return activityHint('responding');
  if (provider === 'antigravity' || provider === 'minimax' || provider === 'zcode' || provider === 'grok') {
    if (native.crossnode?.replay === true) return;
    if (kind === 'reasoning.delta') return activityHint('thinking');
    if (
      (native.method === 'crossnode/antigravity' || native.method === 'crossnode/minimax' || native.method === 'crossnode/zcode' || native.method === 'crossnode/grok') &&
      (params.event === 'awaiting_subagents' || params.event === 'awaiting_generated_images')
    )
      return activityHint('finishing', 'lifecycle');
    if (native.method === 'session/update') {
      const update = record(params.update);
      if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
        if (['completed', 'failed'].includes(update.status)) return activityHint('waiting_model');
        const phase = update.kind === 'read' ? 'reading' : update.kind === 'edit' ? 'editing' :
          update.kind === 'execute' ? 'running_command' : 'waiting_model';
        return activityHint(phase);
      }
    }
    return;
  }
  if (provider === 'codex') {
    if (
      [
        'item/reasoning/textDelta',
        'item/reasoning/summaryTextDelta',
        'item/reasoning/summaryPartAdded',
      ].includes(native.method)
    )
      return activityHint('thinking');
    if (native.method === 'item/started' && params.item?.type === 'reasoning')
      return activityHint('thinking');
    if (native.method === 'item/completed' && params.item?.type === 'reasoning')
      return activityHint('waiting_model');
    if (native.method === 'item/started' && params.item?.type === 'webSearch')
      return activityHint('searching', 'native', 'web_search');
    if (
      native.method === 'item/completed' &&
      ['agentMessage', 'webSearch'].includes(params.item?.type)
    )
      return activityHint('waiting_model');
    if (native.method === 'item/tool/call') return toolActivity(params.tool);
    if (native.method === 'crossnode/toolResult') return activityHint('waiting_model');
  }
  if (provider === 'claude') {
    if (native.type === 'stream_event') {
      const event = record(native.event),
        block = record(event.content_block),
        delta = record(event.delta);
      if (
        (event.type === 'content_block_start' && block.type === 'thinking') ||
        (event.type === 'content_block_delta' && delta.type === 'thinking_delta')
      )
        return activityHint('thinking');
      if (event.type === 'content_block_delta' && delta.type === 'text_delta')
        return activityHint('responding');
      if (event.type === 'content_block_stop' || event.type === 'message_stop')
        return activityHint('waiting_model');
    }
    if (native.type === 'assistant' && Array.isArray(native.message?.content)) {
      const blocks = native.message.content;
      const tool = blocks.find((b: any) => b.type === 'tool_use');
      if (tool) return toolActivity(tool.name);
      if (blocks.some((b: any) => b.type === 'text' && b.text)) return activityHint('responding');
    }
    if (
      native.type === 'user' &&
      native.message?.content?.some?.((b: any) => b.type === 'tool_result')
    )
      return activityHint('waiting_model');
  }
  if (provider === 'dsh') {
    if (
      native.method === 'crossnode/activity' &&
      ['thinking', 'responding', 'waiting_model'].includes(params.phase)
    )
      return activityHint(params.phase);
    if (
      native.method === 'crossnode/assistantStream' &&
      ['start', 'end'].includes(params.frame?.type)
    )
      return activityHint('waiting_model');
    if (native.method === 'session.event') {
      const event = record(params.event);
      if (event.type === 'tool/call') return toolActivity(event.data?.name);
      if (['tool/result', 'turn/start', 'agent/inbox/spliced'].includes(event.type))
        return activityHint('waiting_model');
    }
  }
}

/** Host authority overrides model transport activity while an operation is actually pending/running. */
export function hostSessionActivity(host: Host, grantId: string): ActivityHint | null {
  const question = host.store.db.prepare(`SELECT 1 FROM operations
    WHERE grant_id=? AND tool='agent_user_input' AND status IN ('accepted','running') LIMIT 1`).get(grantId);
  if (question) return activityHint('waiting_input', 'host', 'agent_user_input');
  const approval = host.store.db
    .prepare(
      `SELECT o.tool FROM approvals a JOIN operations o ON o.id=a.operation_id
    WHERE o.grant_id=? AND a.state='pending' LIMIT 1`,
    )
    .get(grantId);
  if (approval) return activityHint('waiting_approval', 'host', String(approval.tool));
  const running = host.store.db
    .prepare(
      `SELECT tool,result_json FROM operations WHERE grant_id=? AND status='running'
    AND tool<>'service_start' ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(grantId);
  if (!running) return null;
  const tool = String(running.tool);
  if (['images_read', 'video_frames', 'documents_read', 'media_read'].includes(tool)) return activityHint('reading', 'host', tool);
  if (tool === 'commands_exec') return activityHint('running_command', 'host', tool);
  if (tool === 'commands_start') {
    let result: Record<string, unknown> = {};
    try {
      result = record(JSON.parse(String(running.result_json)));
    } catch {}
    const id = typeof result.profile_id === 'string' ? result.profile_id : null;
    return activityHint(
      commandActivity(host.config.command_profiles.find((p) => p.id === id)),
      'host',
      tool,
      id,
    );
  }
  if (['changes_apply', 'changes_restore', 'artifacts_save'].includes(tool))
    return activityHint('editing', 'host', tool);
  if (tool.startsWith('browser_')) return activityHint('browsing', 'host', tool);
  return activityHint('waiting_model', 'host', tool);
}

export function lifecycleSessionActivity(
  status: string,
  live: boolean,
  responseEnded = false,
  startupPhase?: SessionActivityPhase,
): ActivityHint | null {
  if (status === 'unknown') return activityHint('unknown', 'lifecycle');
  if (status === 'cancelling') return activityHint('cancelling', 'lifecycle');
  if (['succeeded', 'failed', 'cancelled'].includes(status))
    return activityHint(live ? 'finishing' : status === 'failed' ? 'failed' : 'idle', 'lifecycle');
  if (responseEnded) return activityHint('finishing', 'lifecycle');
  if (['accepted', 'preparing'].includes(status))
    return activityHint(
      startupPhase && isStartupActivity(startupPhase) ? startupPhase : 'starting',
      'lifecycle',
    );
  return null;
}
