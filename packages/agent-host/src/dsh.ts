import * as fs from 'node:fs/promises';
import { contextPolicy } from '../../contracts/src/context-policy.ts';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { NativeLineBuffer } from './native-line-buffer.ts';
import { fail } from '../../contracts/src/index.ts';
import { agentEnvironment } from './runtime-settings.ts';
import { attachmentTransportLimits, imageLimitsForProvider, validateNativeImageInputs } from './image-input.ts';
import type { AgentImageInput } from './image-input.ts';
import { sanitizeToolEvent } from '../../mcp-bridge/src/content.ts';
import { OutputImageCollector } from './output-images.ts';
import type { NativeConfig, SubagentPolicy } from './profile.ts';
import { SUBAGENT_POLICY_OFF_DENY_REASON, normalizeSubagentPolicy } from './subagent-policy.ts';
import type { NativeControls, NativeApprovalHandler } from './native-controls.ts';
import { normalizeNativeQuestions, type NativeUserInputHandler } from './native-user-input.ts';
import { nativeTitleEvent } from './native-title.ts';
import { readDshProviderReference, resolveDshRuntimeReference } from './native-config.ts';
import { dshNativeResolutionOptions } from './dsh-native.ts';
import type { DashboardUpdate } from '../../contracts/src/dashboard.ts';
import { DshDashboardCollector, dshDashboardPluginSource } from './dashboard-dsh.ts';
import { DshQuotaReader } from './quota-dsh.ts';
import { nativeForkSchema, forkUnavailable, promptSha256, type NativeForkSpec } from './native-fork.ts';
import { awaitInterjectionReceipt, rejectedInterjection, type NativeInterjectionInput, type NativeInterjectionResult, type NativeInterjectionCapability } from './native-interjection.ts';
import { acquireRuntimeLease, dshHomeProfilePrefix, releaseRuntimeLease } from './runtime-lease.ts';
import { resolveDshRuntimeControlModules, dshControlsPluginSource, dshManualCompactionSource, dshNativePlanInstructions, type DshControlModules } from './dsh-session-controls.ts';
import { nativeSubagentUpdateSchema, subagentTerminal, type NativeSubagentUpdate } from '../../contracts/src/native-subagents.ts';
import { dshProfileBootstrapSource, dshProfileRows, resolveDshProfileBootstrap, type DshProfileBootstrap } from './dsh-startup.ts';
import { dshNativeControlStateSchema, type DshControlIntent } from './dsh-control-state.ts';
import {observeDshGoalExecution, type DshGoalExecution} from './dsh-goal-execution.ts';
import { DshRpcError, DshTransportError, DshEventConsumerError } from './dsh-errors.ts';
import {
  DSH_CONTROLLED_HOME_MARKER,
  SWARM_UNATTENDED_DENY_MESSAGE,
  prepareEphemeralDshHome,
  type SwarmRuntimeControls,
} from './swarm-controls.ts';
import { buildEmbeddedRedirectReasonMap, formatNativeToolRedirectMessage } from './native-tool-redirects.ts';

import { dshFailureCause } from '../../contracts/src/dsh-failure.ts';

export interface DshConfiguration {
  home: string;
  profile: string;
  provider: string;
  patches: string[];
}

const HOME_MARKER = DSH_CONTROLLED_HOME_MARKER;

/** This guard is an executor check, not a prompt or a tool visibility filter. */
export function dshGuardSourceForMode(nativeEnabled = false, stateCommands = false) { return `export const name = 'crossnode-tool-guard';
export const inject = ['tools', 'loader'];
export function apply(ctx) {
  const tools = ctx.get('tools');
  const phases = new Map();
  const activity = (sessionId, attemptId, phase, progress = false) => {
    if (!sessionId) return;
    const id = String(sessionId);
    const last = phases.get(id);
    const now = performance.now();
    if (last?.attemptId === attemptId && last?.phase === phase &&
        (!progress || now - last.sent < 15000)) return;
    phases.set(id, { attemptId, phase, sent: now });
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'crossnode/activity',params:{sessionId:String(sessionId),phase}}) + '\\n');
  };
  if (typeof tools?.guard !== 'function' || typeof tools.schemas !== 'function') {
    throw new Error('This DSH version has no compatible Crossnode executor guard.');
  }
  const crossnodeTool = name => typeof name === 'string' && (name.startsWith('mcp__crossnode__') || name === 'ask_user_question' || ${stateCommands} && ['exit_plan_mode','get_goal','create_goal','update_goal'].includes(name));
  const redirectReasons = ${JSON.stringify(buildEmbeddedRedirectReasonMap())};
  const redirectReason = name => {
    if (typeof name !== 'string') return 'Native tool permissions are not active for this turn.';
    const key = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
    return (key && redirectReasons[key]) || 'Native tool permissions are not active for this turn.';
  };
  tools.guard(exec => ctx.get('crossnodeSubagentPolicy')?.isBlocked(exec.name) === true
    ? ${JSON.stringify(SUBAGENT_POLICY_OFF_DENY_REASON)}
    : crossnodeTool(exec.name)
    ? undefined : ${nativeEnabled} && ctx.get('crossnodeNativePolicy')?.allows(exec) === true
      ? undefined : redirectReason(exec.name));
  ctx.on('agent/pre-step', async (_step, next) => {
    const names = tools.schemas().map(tool => tool.name);
    if (!names.includes('mcp__crossnode__workspace_info') || !${nativeEnabled} && names.some(name => !crossnodeTool(name))) {
      throw new Error('The required Crossnode-only tool set is unavailable.');
    }
    return next();
  });
  // Current DSH stores the completed stream in assistant/message. Its live
  // frames are process-local and are not included in SDK session.event.
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const id = agent?.session?.id;
    if (!id || !frame) return;
    const { type, attemptId, chunk } = frame;
    if (type === 'chunk') {
      // Only real deltas renew activity. No timer and no reasoning or arguments on stdout.
      if (chunk?.type === 'reasoning-delta' || chunk?.type === 'tool-call-delta') {
        const reasoning = chunk.type === 'reasoning-delta';
        const delta = reasoning ? chunk.text : chunk.argumentsDelta;
        if (typeof delta === 'string' && delta.length)
          activity(id, attemptId, reasoning ? 'thinking' : 'responding', true);
        return;
      }
      if (chunk?.type === 'block-start' && chunk.blockType === 'reasoning')
        activity(id, attemptId, 'thinking');
      if (chunk?.type === 'block-end' && chunk.block?.type === 'reasoning')
        activity(id, attemptId, 'waiting_model');
      if (chunk?.type !== 'text-delta' || typeof chunk.text !== 'string' || !chunk.text.length) return;
      phases.set(String(id), { attemptId, phase: 'responding', sent: performance.now() });
    } else if (type === 'start' || type === 'end') {
      activity(id, attemptId, 'waiting_model');
      if (type === 'end') phases.delete(String(id));
    } else return;
    const safeFrame = { type: frame.type, attemptId: frame.attemptId, revision: frame.revision };
    if (frame.type === 'start') Object.assign(safeFrame, { turn: frame.turn, step: frame.step });
    if (frame.type === 'chunk') Object.assign(safeFrame, {
      index: frame.index,
      chunk: { type: 'text-delta', index: frame.chunk.index, text: frame.chunk.text },
    });
    if (frame.type === 'end') Object.assign(safeFrame, {
      outcome: frame.outcome?.kind === 'committed'
        ? { kind: 'committed', eventType: frame.outcome.eventType, seq: frame.outcome.seq }
        : { kind: 'abandoned' },
    });
    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', method:'crossnode/assistantStream',
      params:{ sessionId: String(agent.session.id), frame: safeFrame } }) + '\\n');
  });
  ctx.provide('crossnodeGuard', { version: 1 });
  setImmediate(async () => {
    try {
      await ctx.get('loader').await();
      const names = tools.schemas().map(tool => tool.name);
      const ready = names.includes('mcp__crossnode__workspace_info') && (${nativeEnabled} || names.every(crossnodeTool));
      process.stdout.write(JSON.stringify({ jsonrpc:'2.0', method:'crossnode.safety', params:{version:1,executor_guard:true,native_permissions:${nativeEnabled},ready,tools:names} }) + '\\n');
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc:'2.0', method:'crossnode.safety', params:{version:1,ready:false} }) + '\\n');
    }
  });
}
`; }
export const dshGuardSource = dshGuardSourceForMode();

export function dshNativePermissions(controls: NativeControls, mode:'default'|'plan' = 'default') {
  if (controls.provider && controls.provider !== 'dsh') fail('INVALID_CONFIG','Native permission provider mismatch.');
  const sandbox = controls.sandbox_mode ?? controls.permission_mode;
  if (!['read-only','workspace-write','danger-full-access'].includes(sandbox ?? '') ||
      controls.permission_mode && controls.sandbox_mode && controls.permission_mode !== controls.sandbox_mode)
    fail('INVALID_CONFIG','Unsupported or conflicting DSH sandbox mode.');
  const approval = controls.approval_policy ?? (sandbox === 'danger-full-access' ? 'never' : 'ask');
  if (!['ask','never'].includes(approval)) fail('INVALID_CONFIG','Unsupported DSH approval policy.');
  return {sandbox_mode:mode === 'plan' ? 'read-only' : sandbox!,approval_policy:mode === 'plan' ? 'never' : approval};
}

function record(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function absent(file: string) {
  try {
    await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  fail(
    'SCOPE_DENIED',
    'A controlled DSH home or runtime must not load external patches or environment files.',
  );
}

async function directory(file: string) {
  await fs.mkdir(file, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(file);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    fail('SCOPE_DENIED', 'DSH state must be an ordinary private directory.');
}

/** Caller must first confirm its owned runtime has exited. Other owners' leases are never removed. */
export async function releaseDshLease(home: string, leaseId: string): Promise<boolean> {
  return releaseRuntimeLease({ home, leaseId, marker: HOME_MARKER });
}

/** Builds one immutable profile in a dedicated home; never edits an existing DSH profile. */
export async function prepareDshProfile(options: {
  dsh: DshConfiguration;
  cwd: string;
  mcpConfig: string;
  leaseId?: string;
  executable?: string;
  executableArgs?: readonly string[];
  nativeConfig?: NativeConfig;
  dashboard?: boolean;
  controlModules?: DshControlModules;
  nativeControls?: NativeControls;
  bootstrapModules?: DshProfileBootstrap;
  swarm?: SwarmRuntimeControls;
  subagentPolicy?: SubagentPolicy;
  signal?: AbortSignal;
}): Promise<{ profile: string; home: string; bootstrap?: string; release: () => Promise<void> }> {
  if (options.swarm && options.controlModules) {
    options = {
      ...options,
      controlModules: {
        ...options.controlModules,
        ...(options.swarm.role === 'worker' ? { subagents: undefined } : {}),
        ...(options.swarm.unattended ? { nativeState: undefined, userQuestions: undefined } : {}),
      },
    };
  }
  if (options.controlModules?.nativeState && !options.controlModules.nativeStateVerified) {
    const sdk = await import(pathToFileURL(options.controlModules.server).href);
    if (typeof sdk.HarnessSdkJsonRpcServer?.prototype?.query !== 'function')
      options = {...options,controlModules:{...options.controlModules,nativeState:undefined}};
  }
  const { dsh } = options;
  if (options.nativeControls) {
    dshNativePermissions(options.nativeControls);
    if (!options.controlModules?.nativePermissions) fail('UNSUPPORTED_CAPABILITY','This DSH installation lacks native permission modules.');
  }
  const effectiveHome = options.swarm?.ephemeral_dsh_home ?? dsh.home;
  if (
    !path.isAbsolute(effectiveHome) ||
    !path.isAbsolute(options.cwd) ||
    !path.isAbsolute(options.mcpConfig) ||
    dsh.profile !== 'crossnode' ||
    (options.nativeConfig
      ? options.nativeConfig.kind !== 'dsh' || options.nativeConfig.provider !== dsh.provider
      : dsh.provider !== 'deepseek-official') ||
    dsh.patches.length ||
    (options.leaseId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(options.leaseId))
  )
    fail(
      'INVALID_CONFIG',
      'DSH requires an isolated Crossnode profile, no external patches, and a matching supported provider reference.',
    );
  // Read and pin the selected data-only provider before creating any owned runtime state.
  const dshOptions = dshNativeResolutionOptions({
    installAnchor: options.bootstrapModules?.installAnchor,
    executable: options.executable,
    executableArgs: options.executableArgs,
    signal: options.signal,
  });
  const selectedProvider =
    options.nativeConfig?.kind === 'dsh'
      ? await readDshProviderReference(options.nativeConfig, true, dshOptions)
      : null;
  const home = options.swarm?.ephemeral_dsh_home
    ? await prepareEphemeralDshHome(options.swarm.ephemeral_dsh_home)
    : path.resolve(dsh.home);
  if (!options.swarm?.ephemeral_dsh_home) {
    await directory(home);
    const marker = path.join(home, '.crossnode-home');
    const entries = await fs.readdir(home);
    if (entries.length === 0) await fs.writeFile(marker, HOME_MARKER, { flag: 'wx', mode: 0o600 });
    const markerStat = await fs.lstat(marker).catch(() => null);
    if (
      !markerStat?.isFile() ||
      markerStat.isSymbolicLink() ||
      (await fs.readFile(marker, 'utf8')) !== HOME_MARKER
    )
      fail(
        'SCOPE_DENIED',
        'DSH home is not owned by this controlled adapter. Use a new empty directory.',
      );
  }
  for (const file of [
    path.join(home, 'cordis.patch.yml'),
    path.join(home, '.env'),
    path.join(home, 'profiles', 'node_modules'),
    // The CLI boots in the private runtime directory. The selected project can
    // contain its own .env without loading it into this Agent process.
    path.join(options.nativeControls ? path.dirname(options.mcpConfig) : options.cwd, '.env'),
  ])
    await absent(file);
  const lease = options.leaseId ?? randomUUID();
  await acquireRuntimeLease({ home, leaseId: lease, marker: HOME_MARKER });
  const release = async () => {
    await releaseDshLease(home, lease);
  };
  try {
    const config = JSON.parse(await fs.readFile(options.mcpConfig, 'utf8'));
    const crossnode = config?.mcpServers?.crossnode;
    if (
      !record(crossnode) ||
      typeof crossnode.command !== 'string' ||
      !Array.isArray(crossnode.args) ||
      !crossnode.args.every((v: unknown) => typeof v === 'string') ||
      !record(crossnode.env) ||
      typeof crossnode.env.CROSSNODE_BRIDGE_CONFIG !== 'string' ||
      Object.keys(crossnode.env).some((key) => key !== 'CROSSNODE_BRIDGE_CONFIG' && key !== 'CROSSNODE_GATE_WAIT' && key !== 'CROSSNODE_TOOL_CATALOG_SIGNAL') ||
      (crossnode.env.CROSSNODE_GATE_WAIT !== undefined && crossnode.env.CROSSNODE_GATE_WAIT !== '1')
    )
      fail('INVALID_CONFIG', 'A Crossnode-only stdio MCP configuration is required.');
    const profile = dshHomeProfilePrefix(home) + randomUUID();
    const profiles = path.join(home, 'profiles');
    await directory(profiles);
    const profileDirectory = path.join(profiles, profile);
    await fs.mkdir(profileDirectory, { mode: 0o700 });
    const guard = path.join(profileDirectory, 'guard.mjs');
    await fs.writeFile(guard, dshGuardSourceForMode(!!options.nativeControls,!!options.controlModules?.nativeState), { flag: 'wx', mode: 0o600 });
    const dashboard = path.join(profileDirectory, 'dashboard.mjs');
    if (options.dashboard)
      await fs.writeFile(dashboard, dshDashboardPluginSource, { flag: 'wx', mode: 0o600 });
    const controls = path.join(profileDirectory, 'session-controls.mjs');
    const compaction = path.join(profileDirectory, 'manual-compaction.mjs');
    if (options.controlModules) {
      await fs.writeFile(
        controls,
        dshControlsPluginSource(options.controlModules, !!options.nativeControls, {
          ...(options.swarm
            ? {
                disableSubagents: options.swarm.role === 'worker',
                unattended: options.swarm.unattended,
              }
            : {}),
          subagentPolicy:
            options.swarm?.role === 'worker' ? 'off' : normalizeSubagentPolicy(options.subagentPolicy),
        }),
        {flag:'wx', mode:0o600},
      );
      await fs.writeFile(compaction, dshManualCompactionSource(options.controlModules.compaction), {flag:'wx', mode:0o600});
    }
    const row = (id: string, name: string, config?: Record<string, unknown>) => ({
      id,
      name: '@deepseek-ai/' + name,
      ...(config ? { config } : {}),
    });
    const rows: Array<Record<string, unknown>> = [
      row('sdk-app-startup', 'dsh-sdk-app', { profile }),
      {
        ...row('sdk-jsonrpc-server', 'dsh-sdk-jsonrpc-server', { maxTokensAsSuccess: false }),
        ...(options.controlModules ? {name:pathToFileURL(controls).href} : {}),
        inject: ['sdkAppStartup', 'loader', 'crossnodeGuard'],
      },
      ...(options.controlModules ? [
        {id:'crossnode-token-meter', name:pathToFileURL(options.controlModules.tokenMeter).href},
        {id:'crossnode-manual-compaction', name:pathToFileURL(compaction).href},
      ] : []),
      ...(options.controlModules?.queryCommands ? [
        {id:'crossnode-commands',name:pathToFileURL(options.controlModules.queryCommands.registry).href},
        {id:'crossnode-command-compact',name:pathToFileURL(options.controlModules.queryCommands.compact).href},
      ] : []),
      ...(options.controlModules?.nativeState ? [
        {id:'native-plan-mode',name:pathToFileURL(options.controlModules.nativeState.plan).href,config:{section:dshNativePlanInstructions}},
        {id:'native-goal',name:pathToFileURL(options.controlModules.nativeState.goal).href},
        {id:'native-goal-driver',name:pathToFileURL(options.controlModules.nativeState.goalDriver).href},
        {id:'native-command-goal',name:pathToFileURL(options.controlModules.nativeState.goalCommand).href},
        {id:'native-tool-goal',name:pathToFileURL(options.controlModules.nativeState.goalTool).href},
        ...(options.nativeControls ? [{id:'native-permission-presets',name:pathToFileURL(options.controlModules.nativeState.permission).href,
          config:{defaultPreset:'workspace-write'}}] : []),
      ] : []),
      ...(selectedProvider?.provider.adapter === 'deepseek-native'
        ? [
            ...(options.controlModules?.deepseekAuth
              ? [{ id: 'deepseek-auth', name: pathToFileURL(options.controlModules.deepseekAuth).href }]
              : []),
            row('deepseek-llm-api-extensions', 'dsh-deepseek-llm-api-extensions'),
            row('llm-deepseek', 'dsh-llm-deepseek-api-key', {
              ...selectedProvider.provider.native_options,
              apiKeyEnv: selectedProvider.provider.apiKeyEnv,
              baseURL: selectedProvider.provider.baseURL,
            }),
          ]
        : selectedProvider
        ? [
            row('llm-selected-provider', 'dsh-llm-pi-ai', {
              providers: { [dsh.provider]: selectedProvider.provider },
            }),
          ]
        : [
            ...(options.controlModules?.deepseekAuth
              ? [{ id: 'deepseek-auth', name: pathToFileURL(options.controlModules.deepseekAuth).href }]
              : []),
            row('deepseek-llm-api-extensions', 'dsh-deepseek-llm-api-extensions'),
            row('llm-deepseek', 'dsh-llm-deepseek-api-key', { apiKeyEnv: 'DEEPSEEK_API_KEY' }),
          ]),
      // Runtime directory validation needs an fs service; no filesystem tools are mounted.
      ...(options.nativeControls ? options.controlModules!.nativePermissions!.plugins.map(plugin => ({...plugin,
        ...(plugin.id === 'native-sandbox-policy' ? {config:{mode:'read-only',workspaceRoot:options.cwd}} : {}),
        ...(plugin.id === 'native-user-approval' ? {config:{policy:'never'}} : {}),
      })) : [row('filesystem', 'dsh-fs-local')]),
      row('working-directory', 'dsh-working-directory'),
      row('attachment-local', 'dsh-attachment-local', {
        dshHome: home,
        maxImageBytes: imageLimitsForProvider('dsh').maxImageBytes,
        maxImagesPerMessage: imageLimitsForProvider('dsh').maxImages ?? attachmentTransportLimits.count,
        maxMessageImageBytes: imageLimitsForProvider('dsh').maxMessageImageBytes,
      }),
      row('session-projection', 'dsh-session-projection'),
      row('timer', 'cordis-plugin-timer'),
      row('llm', 'dsh-llm'),
      row('session', 'dsh-session'),
      row('session-title', 'dsh-session-title', {
        fallbackMaxWords: 5,
        fallbackMaxBytes: 40,
        maxTitleBytes: 80,
      }),
      row('system-prompt', 'dsh-system-prompt', {
        includeHarnessIdentity: false,
        includeRuntimeContext: false,
        personaPrefix:
          (options.nativeControls
            ? 'Native tools operate on the Agent host; Crossnode tools operate on the execution node from workspace_info (which can be a different machine). When agent_cwd_is_workspace is false, this process cwd is an isolated runtime directory: always use Crossnode tools (files_list, files_search, files_read, changes_apply, commands_exec) for the project instead of searching the Agent host, and verify workspace contents with files_list/files_search rather than inferring them from user screenshots. '
            : 'Project files and commands belong to the Crossnode execution node. Use only Crossnode tools. ') +
          (options.swarm?.unattended
            ? 'You run unattended: do not wait for the user; report blockers or questions to your Swarm coordinator with swarm_post. '
            : options.controlModules?.userQuestions
              ? 'Use ask_user_question for choices or typed answers. '
              : '') +
          contextPolicy,
      }),
      row('tools', 'dsh-tools', options.controlModules?.nativeToolExecutor ? {} : { mode: 'native' }),
      ...(options.controlModules?.nativeToolExecutor ? [{id:'tool-executor-native',name:pathToFileURL(options.controlModules.nativeToolExecutor).href}] : []),
      ...(options.controlModules?.userQuestions ? [
        { id:'crossnode-user-questions', name:pathToFileURL(options.controlModules.userQuestions.service).href },
        { id:'crossnode-ask-user', name:pathToFileURL(options.controlModules.userQuestions.tool).href, config:{mode:'legacy'} },
      ] : []),
      { id: 'crossnode-guard', name: pathToFileURL(guard).href },
      ...(options.dashboard
        ? [{ id: 'crossnode-dashboard', name: pathToFileURL(dashboard).href }]
        : []),
      row('crossnode-mcp', 'dsh-mcp-client', {
        serverName: 'crossnode',
        transport: 'stdio',
        command: crossnode.command,
        args: crossnode.args,
        env: crossnode.env,
        cwd: options.nativeControls ? path.dirname(options.mcpConfig) : options.cwd,
        failOnStartupError: true,
        // Public browser startup includes DNS, Chromium startup and navigation.
        // Keep the MCP envelope longer than the bridge's bounded 90s window.
        toolCallTimeoutMs: 120000,
        reconnect: { enabled: false },
      }),
      row('agent', 'dsh-agent'),
      row('agent-loop', 'dsh-agent-loop', { agents: [] }),
      ...(options.nativeControls && options.swarm?.role !== 'worker' ? options.controlModules?.subagents ?? [] : []),
      row('sessions', 'dsh-session-persistence-jsonl', {
        root: path.join(home, 'sessions'),
        compression: 'none',
      }),
    ];
    let bootstrap: string | undefined;
    let effectiveRows = rows;
    if (options.bootstrapModules) {
      // Resolution failures happen before launch: unsupported installations keep the CLI path.
      try {effectiveRows = dshProfileRows(options.bootstrapModules, rows);}
      catch {effectiveRows = rows;}
      if (effectiveRows !== rows) {
        bootstrap = path.join(profileDirectory, 'bootstrap.mjs');
        await fs.writeFile(bootstrap, dshProfileBootstrapSource(options.bootstrapModules), {flag:'wx',mode:0o600});
        await fs.writeFile(path.join(profileDirectory,'cordis.yml'), '[]\n', {flag:'wx',mode:0o600});
      }
    }
    await fs.writeFile(
      path.join(profileDirectory, 'package.json'),
      JSON.stringify({
        private: true,
        type: 'module',
        dsh: { profile: { bundles: [] } },
      }),
      { flag: 'wx', mode: 0o600 },
    );
    // JSON is a YAML subset; no !!js expressions or user-controlled plugin rows are evaluated.
    await fs.writeFile(
      path.join(profileDirectory, 'cordis.patch.yml'),
      JSON.stringify([{ insert: effectiveRows }], null, 2),
      { flag: 'wx', mode: 0o600 },
    );
    return { profile, home, ...(bootstrap ? {bootstrap} : {}), release };
  } catch (error) {
    await release();
    throw error;
  }
}

/** Public provider failures never repeat native response bodies, URLs or account data. */
function safeDshProviderError(code: unknown, subcode?: unknown): { code: string; message: string; subcode?: string } {
  if(code==='DSH_COMMAND_FAILED') return {code:'DSH_COMMAND_FAILED',message:'DeepSeek 原生命令未能完成，请查看执行记录；原会话上下文仍保留。'};
  return code === 'RATE_LIMIT'
    ? { code: 'RATE_LIMIT', message: '当前模型服务达到用量或速率上限。可等待额度恢复，或选择其他可用模型继续；原会话上下文仍保留。' }
    : { code: 'NATIVE_PROVIDER_FAILED', ...dshFailureCause(code === 'NATIVE_PROVIDER_FAILED' ? subcode : code), message: '模型服务未能完成本轮回复，原会话上下文仍保留，可以重试续聊。' };
}

export function normalizeDshEvent(message: Record<string, any>) {
  if (message.method === 'crossnode/queryCompleted' && typeof message.params?.finalResponse === 'string')
    return {kind:'message.delta',text:message.params.finalResponse};
  if (message.method === 'crossnode/assistantStream') {
    const frame = message.params?.frame;
    if (
      frame?.type === 'chunk' &&
      frame.chunk?.type === 'text-delta' &&
      typeof frame.chunk.text === 'string'
    )
      return { kind: 'message.delta', text: frame.chunk.text };
    return { kind: 'stream.event' };
  }
  if (message.method === 'session.event' && message.params?.event?.type === 'session/title') {
    const data = message.params.event.data;
    const title = nativeTitleEvent(data?.title, message.params.sessionId, data?.source?.kind);
    if (title) return title;
  }
  if (message.method === 'crossnode/sessionStarted')
    return { kind: 'session.started', native_session_id: message.params?.session_id ?? null };
  if (message.method === 'crossnode/turnFinished')
    return {
      kind: 'turn.finished',
      status: message.params?.status ?? 'unverified',
      native_session_id: message.params?.session_id ?? null,
      ...(message.params?.status === 'failed'
        ? { error: safeDshProviderError(message.params?.error?.code, message.params?.error?.subcode) }
        : {}),
    };
  if (message.method === 'session.event' && message.params?.event?.type === 'assistant/message') {
    const content = message.params.event.data?.message?.content;
    return {
      kind: 'message.delta',
      text: Array.isArray(content)
        ? content
            .filter((b) => b?.type === 'text')
            .map((b) => b.text)
            .join('')
        : '',
    };
  }
  return { kind: 'native.event', native_type: message.method ?? 'response' };
}

export interface DshRuntimeOptions {
  nativePlan?: boolean;
  controlIntent?: DshControlIntent;
  controlRequested?: DshControlIntent;
  nativeControls?: NativeControls;
  swarm?: SwarmRuntimeControls;
  nativeApproval?: NativeApprovalHandler;
  nativeUserInput?: NativeUserInputHandler;
  executable: string;
  executableArgs?: string[];
  cwd: string;
  imageOutputDir?: string;
  model?: string;
  modelProvider?: string;
  reasoningEffort?: string;
  subagentPolicy?: SubagentPolicy;
  resume?: string;
  fork?: NativeForkSpec;
  dsh: DshConfiguration;
  nativeConfig?: NativeConfig;
  mcpConfig: string;
  leaseId?: string;
  environment?: NodeJS.ProcessEnv;
  /** Initialization cancellation only. Each prompt supplies its own signal. */
  signal: AbortSignal;
  stderr: (chunk: Buffer) => void;
  /** Coordinator-owned lifecycle facts; never inferred from assistant text. */
  progress?: (phase: 'starting_cli' | 'initializing_agent' | 'restoring_session') => void;
  /** Node-local numeric facts, separate from conversation events and model input. */
  dashboard?: (update: DashboardUpdate) => void;
}

export interface DshPromptOptions {
  onSubmissionStarted?: () => void;
  nativePlan?: boolean;
  controlIntent?: DshControlIntent;
  controlRequested?: DshControlIntent;
  nativeGoalAction?: 'resume';
  nativeControls?: NativeControls;
  nativeApproval?: NativeApprovalHandler;
  nativeUserInput?: NativeUserInputHandler;
  nativeGoal?: string;
  prompt: string;
  mode?: 'default' | 'plan';
  subagentPolicy?: SubagentPolicy;
  images?: AgentImageInput[];
  signal: AbortSignal;
  emit: (message: Record<string, any>) => void;
  stderr?: (chunk: Buffer) => void;
}

export interface DshRuntime {
  readonly sessionId: string;
  readonly alive: boolean;
  readonly interjectionCapability: NativeInterjectionCapability;
  interject(input: NativeInterjectionInput): Promise<NativeInterjectionResult>;
  stopSubagent(nativeId: string, signal?: AbortSignal, expectedAttemptId?: string): Promise<void>;
  controlGoal(action:'pause'|'clear', signal?:AbortSignal): Promise<void>;
  configureTurn(settings: { model?: string; reasoningEffort?: string; subagentPolicy?: SubagentPolicy }, signal: AbortSignal): Promise<boolean>;
  readonly configuration: {
    provider: 'dsh';
    model: string;
    sdk_version: string;
    execution_policy: 'crossnode-only'|'native';
    image_model_verified: false;
    native_commands: {plan:boolean;permission:boolean;goal:boolean};
  };
  prompt(options: DshPromptOptions): Promise<{ status: string; sessionId: string }>;
  capabilities(): Promise<{compact:boolean;plan:boolean;goal:boolean;goal_autocontinue:boolean}>;
  control(options: {action:'compact';signal:AbortSignal;emit:(event:Record<string, any>)=>void}): Promise<{status:string;sessionId:string}>;
  close(): Promise<void>;
}

interface DshTurnState {
  options: DshPromptOptions;
  outputImages: OutputImageCollector;
  progress: Array<{ receipts?: string[]; terminal?: string; error?: ReturnType<typeof safeDshProviderError>; sequence?: number }>;
  messageId?: string;
  goalExecution?: DshGoalExecution;
  anchorEmitted?: boolean;
}

/** One owned SDK process, one native session, and serial independently accounted prompts. */
export async function createDshRuntime(options: DshRuntimeOptions): Promise<DshRuntime> {
  options.signal.throwIfAborted();
  if (options.resume && options.fork) forkUnavailable('A fork cannot also resume its source.');
  if (options.fork) {
    nativeForkSchema.parse(options.fork);
    if (options.fork.before_event_sequence === undefined && options.fork.before_message_id === undefined
      && options.fork.expected_prompt_sha256 === undefined) forkUnavailable();
  }
  const dshOptions = dshNativeResolutionOptions(options);
  const nativeConfig =
    options.nativeConfig?.kind === 'dsh'
      ? await resolveDshRuntimeReference(options.nativeConfig, options.modelProvider, dshOptions)
      : options.nativeConfig;
  const nativeSelection =
    nativeConfig?.kind === 'dsh'
      ? await readDshProviderReference(nativeConfig, true, dshOptions)
      : null;
  const dsh =
    nativeConfig?.kind === 'dsh'
      ? { ...options.dsh, provider: nativeConfig.provider }
      : options.dsh;
  const model = options.model ?? nativeSelection?.defaults.model;
  const reasoningEffort =
    options.reasoningEffort ??
    (!options.model || options.model === nativeSelection?.defaults.model
      ? nativeSelection?.defaults.reasoningEffort
      : undefined);
  if (!model)
    fail('MODEL_REQUIRED', 'Select a DSH model for this task or configure its native default.');
  options.signal.throwIfAborted();
  let controlModules: DshControlModules | undefined;
  try {
    controlModules = await resolveDshRuntimeControlModules(
      options.executable,
      options.executableArgs,
      { signal: options.signal },
    );
  } catch (error) {
    if (options.signal.aborted || options.nativeControls) throw error;
  }
  options.signal.throwIfAborted();
  const prepared = await prepareDshProfile({
    ...options,
    nativeConfig,
    dsh,
    dashboard: !!options.dashboard,
    controlModules,
    bootstrapModules: resolveDshProfileBootstrap(options.executable, options.executableArgs ?? []),
  });
  let processChild: ReturnType<typeof spawn>;
  try {
    options.signal.throwIfAborted();
    options.progress?.('starting_cli');
    processChild = spawn(
      options.executable,
      prepared.bootstrap ? [prepared.bootstrap, prepared.profile] : [...(options.executableArgs ?? []), '--profile', prepared.profile],
      {
        cwd: options.nativeControls ? path.dirname(options.mcpConfig) : options.cwd,
        env: { ...(options.environment ?? agentEnvironment([])), DSH_HOME: prepared.home },
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
  } catch (error) {
    await prepared.release();
    throw error;
  }
  const pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
      method: string;
    }
  >();
  let sequence = 0;
  let closed = false;
  let closing = false;
  let guardReady = false;
  let initializationComplete = false;
  let receivedBytes = 0;
  let stderrBytes = 0;
  let protocolError: Error | undefined;
  let lastEventSequence = -1;
  let active: DshTurnState | undefined;
  let lastIntent = options.controlIntent;
  let currentSubagentPolicy: SubagentPolicy =
    options.swarm?.role === 'worker' ? 'off' : normalizeSubagentPolicy(options.subagentPolicy);
  let nativeState: Record<string, any> | undefined;
  const goalStateWaiters = new Set<()=>void>();
  const wakeGoalState = () => { for(const wake of goalStateWaiters) wake(); goalStateWaiters.clear(); };
  const subagents = new Map<string, NativeSubagentUpdate>();
  const ownedSession = (id: unknown) => id === sessionId || (typeof id === 'string' && subagents.has(id));
  const sourceOf = (id: unknown) => {
    const child = typeof id === 'string' ? subagents.get(id) : undefined;
    return child ? {native_id:child.native_id, ...(child.parent_native_id ? {parent_native_id:child.parent_native_id} : {}), title:child.title} : undefined;
  };
  const inputRequests = new Map<string, AbortController>();
  const cancelInputRequests = () => {
    for (const request of inputRequests.values()) request.abort();
    inputRequests.clear();
  };
  let controlling = false;
  let queryObserver: { completions: Map<string, Record<string, any>>; wake: () => void; reject: (error:Error) => void } | undefined;
  let controlEmit: ((event:Record<string, any>)=>void) | undefined;
  const seenMessageIds = new Set<string>();
  let sessionId = options.resume ?? 'crossnode-' + randomUUID();
  const dashboard = options.dashboard
    ? new DshDashboardCollector(options.dashboard, model)
    : undefined;
  const runtimeEnvironment = options.environment ?? agentEnvironment([]);
  const balance = dashboard
    ? new DshQuotaReader({
        runtime: {
          web_search: 'disabled',
          environment_keys: [nativeSelection?.provider.apiKeyEnv ?? 'DEEPSEEK_API_KEY'],
          native_config: nativeConfig,
          model_provider: dsh.provider,
          dsh: { ...dsh, profile: 'crossnode' },
        },
        environment: runtimeEnvironment,
        executable: options.executable,
        executableArgs: options.executableArgs,
        emit: (update) => {
          if (update.quota) dashboard.quota(update.quota, update.observed_at);
        },
      })
    : undefined;
  let safetyResolve!: () => void;
  const safety = new Promise<void>((resolve) => {
    safetyResolve = resolve;
  });
  const send = (value: unknown) => {
    if (!processChild.stdin?.destroyed && processChild.stdin?.writable)
      processChild.stdin.write(JSON.stringify(value) + '\n');
  };
  const rejectAll = (error: Error) => {
    wakeGoalState();
    cancelInputRequests();
    queryObserver?.reject(error);
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  };
  const kill = () => {
    if (!closed && processChild.pid) {
      try {
        if (process.platform === 'win32') processChild.kill();
        else process.kill(-processChild.pid, 'SIGKILL');
      } catch {
        /* The process may have exited between the checks. */
      }
    }
  };
  const abort = () => {
    active?.outputImages.cancel();
    protocolError ??= new Error('DSH runtime cancelled.');
    rejectAll(protocolError);
    kill();
  };
  const stopOutputs = () => {
    // A consumer callback (notably dashboard.close()) must not interrupt process
    // reaping or turn an ordinary SDK subprocess exit into a Host exception.
    for (const stop of [() => active?.outputImages.cancel(), () => balance?.close(), () => dashboard?.close()]) {
      try { stop(); } catch { protocolError ??= new DshEventConsumerError(); }
    }
  };
  const closedPromise = new Promise<void>((resolve) => {
    processChild.once('close', (exitCode, signal) => {
      closed = true;
      try {
        for (const child of subagents.values()) {
          if (subagentTerminal(child.status)) continue;
          child.status = active?.options.signal.aborted ? 'cancelled' : 'unknown';
          child.can_stop = false;
          child.ended_at = new Date().toISOString();
          active?.options.emit({method:'crossnode/subagent',params:child});
        }
      } catch {
        protocolError ??= new DshEventConsumerError();
      } finally {
        stopOutputs();
        rejectAll(protocolError ?? new DshTransportError(exitCode, signal, !!active?.messageId));
        resolve();
      }
    });
  });
  // An idle runtime may exit before its owner sends another prompt. Observed exit is
  // sufficient to release only this runtime's lease; no stale lock deletion is needed.
  const releasedPromise = closedPromise.then(() => prepared.release());
  processChild.once('error', () => {
    protocolError = new Error('DSH executable unavailable.');
    rejectAll(protocolError);
  });
  processChild.stdin?.on('error', () => {});
  processChild.stderr?.on('data', (chunk: Buffer) => {
    try {
      if (stderrBytes < 65536)
        (active?.options.stderr ?? options.stderr)(chunk.subarray(0, 65536 - stderrBytes));
      stderrBytes += chunk.length;
    } catch {
      protocolError = new Error('DSH stderr consumer failed.');
      rejectAll(protocolError);
      kill();
    }
  });
  const rpc = (method: string, params?: unknown, timeout = 60000, shutdown = false) =>
    new Promise<any>((resolve, reject) => {
      if (closed || protocolError || (closing && !shutdown)) {
        reject(protocolError ?? new Error('DSH runtime unavailable.'));
        return;
      }
      const id = ++sequence;
      const timer = timeout
        ? setTimeout(() => {
            pending.delete(id);
            reject(new Error('DSH RPC timed out: ' + method));
          }, timeout)
        : undefined;
      pending.set(id, { resolve, reject, timer, method });
      send({ jsonrpc: '2.0', id, method, params });
    });
  const emit = (value: Record<string, any>) => {
    try {
      if (!active) { controlEmit?.(sanitizeToolEvent(value)); return; }
      active.outputImages.observe('dsh', value);
      const event = sanitizeToolEvent(value);
      active.options.emit(event);
    } catch { throw new DshEventConsumerError(); }
  };
  const trimProgress = (turn:DshTurnState) => {
    // Keep bounded correlation history, pinning the owned prompt receipt and
    // latest terminal event. The first splice is retained while its RPC reply
    // is still in flight, so a burst cannot evict the prompt before binding it.
    const receipt=turn.messageId
      ? turn.progress.find(entry=>entry.receipts?.includes(turn.messageId!))
      : turn.progress.find(entry=>entry.receipts?.length);
    const terminal=turn.progress.findLast(entry=>entry.terminal!==undefined);
    while(turn.progress.length>256){
      const index=turn.progress.findIndex(entry=>entry!==receipt&&entry!==terminal);
      if(index<0)break;
      turn.progress.splice(index,1);
    }
  };
  const emitAnchor = () => {
    if (!active?.messageId || active.anchorEmitted) return;
    const receipt = active.progress.find(entry => entry.receipts?.includes(active!.messageId!));
    if (!receipt || receipt.sequence === undefined) return;
    active.anchorEmitted = true;
    emit({ method: 'crossnode/promptAnchor', params: { provider: 'dsh', native_session_id: sessionId,
      message_id: active.messageId, event_sequence: receipt.sequence, prompt_sha256: promptSha256(active.options.prompt) } });
  };
  function receive(message: unknown) {
    if (!record(message)) throw new Error('Malformed DSH protocol frame.');
    if (typeof message.method === 'string' && message.id !== undefined) {
      if (message.method === 'crossnode/userInput' || message.method === 'user-question/ask') {
        if (options.swarm?.unattended === true) {
          send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: SWARM_UNATTENDED_DENY_MESSAGE },
          });
          return;
        }
        const nativeQuestion = message.method === 'user-question/ask';
        const turn = active;
        const requestId = String(message.params?.requestId ?? message.id);
        const requestKey = JSON.stringify([message.params?.sessionId, requestId]);
        if (inputRequests.has(requestKey)) return;
        const controller = new AbortController();
        inputRequests.set(requestKey, controller);
        void (async () => {
          try {
            const handler = turn?.options.nativeUserInput ?? options.nativeUserInput;
            if (!turn || !handler || turn.options.signal.aborted || !ownedSession(message.params?.sessionId))
              throw new Error('No active conversation can answer this question.');
            const signal = AbortSignal.any([turn.options.signal, controller.signal]);
            const answers = await handler({ request_id: String(message.id), tool_name:'ask_user_question',
              questions: normalizeNativeQuestions('dsh', message.params.questions), source:sourceOf(message.params?.sessionId) }, signal);
            signal.throwIfAborted();
            if (turn !== active) throw new Error('The question turn has ended.');
            send({jsonrpc:'2.0', id:message.id, result:{answers}});
          } catch (error) {
            if (!controller.signal.aborted) {
              if (nativeQuestion && (error as {code?:unknown})?.code === 'CANCELLED')
                send({jsonrpc:'2.0', id:message.id, result:{cancelled:true}});
              else send({jsonrpc:'2.0', id:message.id, error:{code:-32000, message:error instanceof Error ? error.message : 'User input was cancelled.'}});
            }
          } finally { inputRequests.delete(requestKey); }
        })();
        return;
      }
      if (message.method === 'crossnode/nativeApproval' || message.method === 'approval/request') {
        const nativeApproval = message.method === 'approval/request';
        const reply = (answer: {behavior:string;message?:string}, cancelled = false) => send({jsonrpc:'2.0', id:message.id,
          result:nativeApproval ? {outcome:cancelled ? 'cancelled' : answer.behavior === 'allow' ? 'allowed-once' : 'rejected'} : answer});
        if (options.swarm?.unattended === true) {
          reply({ behavior: 'deny', message: SWARM_UNATTENDED_DENY_MESSAGE });
          return;
        }
        if (options.nativeControls) {
          const turn = active;
          const handler = turn?.options.nativeApproval ?? options.nativeApproval;
          const policy = dshNativePermissions(nativeState?.native_controls ?? turn?.options.nativeControls ?? options.nativeControls,nativeState ? 'default' : turn?.options.mode);
          const toolName = nativeApproval ? message.params?.toolName : message.params?.tool_name;
          const input = nativeApproval ? {call_id:message.params?.callId,reason:message.params?.reason,
            ...(message.params?.crossnodeToolCall ? {tool_call:message.params.crossnodeToolCall} : {})} : message.params.input;
          if (turn && handler && !turn.options.signal.aborted && ownedSession(message.params?.sessionId) &&
              policy.approval_policy === 'ask' && typeof toolName === 'string') {
            void handler({request_id:String(message.id),tool_name:toolName,input,source:sourceOf(message.params?.sessionId)},turn.options.signal)
              .then(answer => reply(turn === active && !turn.options.signal.aborted
                ? answer : {behavior:'deny',message:'The turn ended.'},turn !== active || turn.options.signal.aborted))
              .catch(() => reply({behavior:'deny',message:'Native approval failed.'},turn !== active || turn.options.signal.aborted));
          } else reply({behavior:'deny',message:typeof toolName === 'string' ? formatNativeToolRedirectMessage(toolName, 'Native approval unavailable for this turn.') : 'Native approval unavailable for this turn.'},!!turn?.options.signal.aborted);
          return;
        }
      }
      // Unknown/native approvals fail closed. Project approvals belong to the Windows Host.
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: -32601,
          message: 'Only locally authorized Crossnode operations are supported.',
        },
      });
      return;
    }
    if ((message.method === 'crossnode/userInputCancelled' || message.method === 'user-question.cancelled') && ownedSession(message.params?.sessionId)) {
      inputRequests.get(JSON.stringify([message.params.sessionId, String(message.params.requestId)]))?.abort();
      return;
    }
    if (typeof message.id === 'number') {
      const waiter = pending.get(message.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        pending.delete(message.id);
        // Bind synchronously before parsing the next frame in this stdout
        // chunk; awaiting rpc() otherwise defers binding past a large burst.
        if(!message.error&&(waiter.method==='session/prompt'||waiter.method==='session/query'&&message.result?.kind==='prompt')&&active&&
          typeof message.result?.messageId==='string'&&message.result.messageId&&!seenMessageIds.has(message.result.messageId)){
          active.messageId=message.result.messageId;emitAnchor();
        }
        if (
          !message.error &&
          (waiter.method === 'session/prompt'||waiter.method === 'session/query' && message.result?.kind === 'prompt') &&
          typeof message.result?.messageId === 'string' && !!message.result.messageId &&
          active && active.messageId === message.result.messageId && !seenMessageIds.has(message.result.messageId) &&
          !active.progress.some((entry) => entry.terminal)
        )
          emit({
            method: 'crossnode/runtimeProgress',
            params: { phase: 'waiting_model', provider: 'dsh' },
          });
        if (message.error) waiter.reject(new DshRpcError(waiter.method, message.error, !!active?.messageId));
        else waiter.resolve(message.result);
      }
      return;
    }
    if (message.method === 'crossnode.safety') {
      const names = message.params?.tools;
      guardReady =
        message.params?.version === 1 &&
        message.params?.executor_guard === true &&
        message.params?.ready === true &&
        Array.isArray(names) &&
        names.includes('mcp__crossnode__workspace_info') &&
        names.every((name) => typeof name === 'string' && (!!options.nativeControls || name.startsWith('mcp__crossnode__') || ['ask_user_question','exit_plan_mode','get_goal','create_goal','update_goal'].includes(name))) &&
        (!options.nativeControls || message.params?.native_permissions === true);
      safetyResolve();
      if (!guardReady && initializationComplete)
        throw new Error('DSH executor guard is unavailable.');
      return;
    }
    if (message.method === 'crossnode/subagent') {
      if (!active) return;
      const parsed = nativeSubagentUpdateSchema.safeParse(message.params);
      if (!parsed.success || parsed.data.provider !== 'dsh' || parsed.data.root_native_id !== sessionId ||
          parsed.data.native_id === sessionId || !ownedSession(parsed.data.parent_native_id)) return;
      const prior = subagents.get(parsed.data.native_id);
      if (prior && prior.parent_native_id !== parsed.data.parent_native_id) return;
      if (prior?.attempt_seq && parsed.data.attempt_seq && parsed.data.attempt_seq < prior.attempt_seq) return;
      const child = {...prior, ...parsed.data};
      subagents.set(child.native_id, child);
      emit({method:'crossnode/subagent',params:child});
      return;
    }
    if (message.method === 'crossnode/subagentEvent') {
      if (active && message.params?.sessionId === sessionId && subagents.has(message.params?.native_id)) emit(message);
      return;
    }
    if(message.method==='crossnode/nativeControlState') {
      const parsed=dshNativeControlStateSchema.safeParse(message.params);
      if(!parsed.success || parsed.data.native_session_id!==sessionId) return;
      nativeState=parsed.data; lastIntent=parsed.data.intent;
      if(active) {
        const goal=parsed.data.goal;
        if(!active.goalExecution && goal?.phase==='active' && goal.activation==='armed') active.goalExecution={id:goal.id};
        const driven=active.goalExecution;
        if(driven && !driven.terminal && (!goal || goal.id===driven.id && (goal.phase!=='active' || goal.activation==='disarmed')))
          driven.terminal=!goal || goal.phase==='paused'?'cancelled':goal.phase==='complete'?'completed':'failed';
      }
      wakeGoalState();
      emit(message); return;
    }
    if (message.params?.sessionId !== sessionId) return;
    if (message.method === 'session.query.completed' && queryObserver && typeof message.params.commandId === 'string') {
      queryObserver.completions.set(message.params.commandId,message.params);
      queryObserver.wake();
    }
    if (message.method === 'crossnode/dashboardContext') {
      dashboard?.observe(message);
      return;
    }
    if (message.method === 'session.event') {
      const event = message.params.event;
      if (!record(event) || typeof event.type !== 'string')
        throw new Error('Malformed DSH session event.');
      if (event.seq !== undefined) {
        if (!Number.isSafeInteger(event.seq) || event.seq < 0)
          throw new Error('Malformed DSH event sequence.');
        if (event.seq <= lastEventSequence) return;
        lastEventSequence = event.seq;
      }
      if (!active && !controlling) return;
      if(active && event.type==='goal/change' && record(event.data)) {
        active.goalExecution=observeDshGoalExecution(active.goalExecution,event.data);
        wakeGoalState();
      }
      dashboard?.observe(message);
      if (active && event.type === 'agent/inbox/spliced') {
        if (!Array.isArray(event.data?.inserted)) throw new Error('Malformed DSH prompt receipt.');
        active.progress.push({
          sequence: typeof event.seq === 'number' ? event.seq : undefined,
          receipts: event.data.inserted
            .filter((entry: any) => typeof entry?.id === 'string')
            .map((entry: any) => entry.id),
        });
        emitAnchor();
      }
      if (event.type === 'turn/end') {
        const reason = event.data?.reason?.kind;
        if (active && typeof reason !== 'string') throw new Error('DSH terminal event lacks a reason.');
        const error = reason === 'error' ? safeDshProviderError(event.data?.reason?.error?.code) : undefined;
        if (active) active.progress.push({ terminal: reason, ...(error ? { error } : {}) });
        // The native event is stored too. Do not leak the original provider body on that path.
        if (error) event.data.reason = { kind: 'error', error };
      }
      if (active) trimProgress(active);
    }
    emit(message);
  }
  const buffer = new NativeLineBuffer();
  processChild.stdout?.on('data', (chunk: Buffer) => {
    if(!active&&!controlling)receivedBytes+=chunk.length;
    buffer.push(chunk);
    if (!active&&!controlling&&receivedBytes > 64 * 1024 * 1024) {
      protocolError = new Error('DSH idle output budget exceeded.');
      rejectAll(protocolError);
      kill();
      return;
    }
    let frame;
    while ((frame = buffer.next()) !== undefined) {
      try {
        if (frame.exceedsLimit('dsh', 8 * 1024 * 1024))
          throw new Error('DSH output line exceeded limit.');
        receive(JSON.parse(frame.text));
      } catch (error) {
        protocolError = error instanceof DshEventConsumerError ? error : new Error('DSH returned an invalid protocol frame.');
        rejectAll(protocolError);
        kill();
        return;
      }
    }
    if (buffer.exceedsLimit('dsh', 8 * 1024 * 1024)) {
      protocolError = new Error('DSH output line exceeded limit.');
      rejectAll(protocolError);
      kill();
    }
  });
  const query = async (contentBlocks: unknown[]): Promise<any> => {
    const completions = new Map<string,Record<string,any>>();
    let wake = () => {};
    let reject!: (error:Error)=>void;
    const failed = new Promise<never>((_resolve,no)=>{reject=no;});
    // Exit may precede the RPC promise settling; keep its rejection turn-local.
    void failed.catch(()=>{});
    queryObserver = {completions,wake:()=>wake(),reject};
    try {
      const result = await rpc('session/query',{sessionId,contentBlocks},0);
      if(result?.kind==='prompt' && typeof result.messageId==='string') return result;
      if(result?.kind!=='command'||typeof result.execution?.commandId!=='string'||
          !['success','error'].includes(result.execution.result?.kind)) throw new Error('DSH returned an invalid command receipt.');
      const id=result.execution.commandId;
      while(!completions.has(id)) await Promise.race([failed,new Promise<void>(yes=>{wake=yes;})]);
      const completion=completions.get(id)!;
      if(typeof completion.finishReason!=='string'||typeof completion.finalResponse!=='string')
        throw new Error('DSH returned an invalid command completion.');
      return {...result,completion};
    } finally {queryObserver=undefined;}
  };
  let closeTask: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closeTask) return closeTask;
    closing = true;
    stopOutputs();
    rejectAll(new Error('DSH runtime closed.'));
    closeTask = (async () => {
      try {
        if (!closed && !protocolError) await rpc('shutdown', undefined, 1000, true).catch(() => {});
        processChild.stdin?.end();
        const timer = setTimeout(kill, 1000);
        try {
          await closedPromise;
        } finally {
          cancelInputRequests();
          clearTimeout(timer);
          rejectAll(new Error('DSH transport closed.'));
        }
      } finally {
        await releasedPromise;
      }
    })();
    return closeTask;
  };
  options.signal.addEventListener('abort', abort, { once: true });
  try {
    if (options.signal.aborted) abort();
    options.progress?.('initializing_agent');
    const initialized = await rpc('initialize', {
      cwd: options.cwd,
      provider: dsh.provider,
      model,
      // Older SDKs ignore these public opt-ins and use the generated fallback
      // answerers. New SDKs answer first through their native middleware.
      capabilities: { userQuestions: !options.swarm?.unattended },
      ...(options.nativeControls ? {approvalRequests:true} : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      safety,
      new Promise<void>((_, reject) => {
        safetyTimer = setTimeout(
          () => reject(new Error('DSH executor guard handshake timed out.')),
          60000,
        );
      }),
      closedPromise.then(() => {
        throw new Error('DSH closed before its executor guard was ready.');
      }),
    ]).finally(() => clearTimeout(safetyTimer));
    if (!guardReady || initialized?.serverInfo?.name !== 'deepseek-harness-sdk-runtime')
      fail(
        'SCOPE_DENIED',
        'DSH did not establish the required SDK identity and Crossnode executor guard.',
      );
    initializationComplete = true;
    if (options.fork) {
      if (initialized?.capabilities?.sessionFork !== true) forkUnavailable('This DSH SDK does not expose exact message forks.');
      if (options.fork.boundary === 'after' && initialized?.capabilities?.sessionForkAfterTurn !== true)
        forkUnavailable('This DSH SDK does not expose completed-turn forks.');
      options.progress?.('restoring_session');
      const forked = await rpc('session/fork', { sourceSessionId: options.fork.source_native_session_id,
        beforeEventSeq: options.fork.before_event_sequence, beforeMessageId: options.fork.before_message_id,
        expectedPromptSha256: options.fork.expected_prompt_sha256,
        ...(options.fork.boundary === 'after' ? { afterTurn: true } : {}) }).catch(() => forkUnavailable());
      if (typeof forked?.sessionId !== 'string' || !forked.sessionId
        || forked.sessionId === options.fork.source_native_session_id) forkUnavailable();
      sessionId = forked.sessionId;
    } else if (options.resume) {
      options.progress?.('restoring_session');
      await rpc('session/resume', { sessionId });
    }
    options.signal.throwIfAborted();
    const configuration: DshRuntime['configuration'] = {
      provider: 'dsh',
      model,
      sdk_version: initialized.serverInfo.version,
      execution_policy: options.nativeControls ? 'native' : 'crossnode-only',
      image_model_verified: false,
      native_commands:{plan:initialized?.crossnodeControls?.state_commands===true,
        permission:initialized?.crossnodeControls?.state_commands===true&&!!options.nativeControls,
        goal:initialized?.crossnodeControls?.goal===true},
    };
    const interjections = new Map<string, { text: string; result: Promise<NativeInterjectionResult> }>();
    return {
      sessionId,
      get alive() {
        return !closed && !closing && !protocolError;
      },
      get interjectionCapability() {
        return initialized?.capabilities?.sessionSteer === true ? { supported: true } : { supported: false, reason: 'NATIVE_STEERING_UNSUPPORTED' };
      },
      async interject(input) {
        const prior=interjections.get(input.id);
        if(prior) return prior.text===input.text ? prior.result : rejectedInterjection('IDEMPOTENCY_CONFLICT');
        if(input.signal.aborted) return rejectedInterjection('CANCELLED');
        if(!input.id || !input.text.trim() || input.text.length>100000) return rejectedInterjection('INVALID_INPUT');
        if(initialized?.capabilities?.sessionSteer!==true) return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED');
        if(closed || closing || protocolError || !active || controlling || active.progress.some(p=>p.terminal)) return rejectedInterjection('NO_ACTIVE_TURN');
        if(!active.messageId) return rejectedInterjection('TURN_NOT_READY');
        if(interjections.size>=256) return rejectedInterjection('INTERJECTION_LIMIT');
        const expectedMessageId=active.messageId;
        const result=(async ():Promise<NativeInterjectionResult>=>{
          try {
            const receipt=await awaitInterjectionReceipt(rpc('session/steer',{sessionId,expectedMessageId,id:input.id,text:input.text},15000),input.signal);
            if(receipt?.status==='rejected' && ['NO_ACTIVE_TURN','TURN_MISMATCH','NATIVE_STEERING_UNSUPPORTED','INTERJECTION_LIMIT','INVALID_INPUT','IDEMPOTENCY_CONFLICT'].includes(receipt.reason)) return rejectedInterjection(receipt.reason);
            if(receipt?.status!=='accepted' || typeof receipt.messageId!=='string' || !receipt.messageId) return {status:'unknown',delivery:'current_turn',reason:'NATIVE_RECEIPT_MISMATCH'};
            return {status:'accepted',delivery:'current_turn',native_message_id:receipt.messageId};
          } catch { return {status:'unknown',delivery:'current_turn',reason:'NATIVE_RECEIPT_UNCONFIRMED'}; }
        })();
        interjections.set(input.id,{text:input.text,result});
        return result;
      },
      async stopSubagent(nativeId, signal, expectedAttemptId) {
        signal?.throwIfAborted();
        const child = subagents.get(nativeId);
        if (!active || active.options.signal.aborted || !child) fail('SUBAGENT_UNAVAILABLE','This child is not part of the active DSH turn.');
        if (initialized?.crossnodeControls?.subagents !== true) fail('UNSUPPORTED_CAPABILITY','This DSH SDK cannot stop an individual subagent.');
        if (expectedAttemptId && child.attempt_id && child.attempt_id !== expectedAttemptId) fail('ATTEMPT_MISMATCH','This child has moved to a different run.');
        if (subagentTerminal(child.status)) fail('SUBAGENT_ALREADY_TERMINAL','This child has already ended.');
        let receipt: Record<string, any> | undefined;
        try {
          receipt = await rpc('crossnode/stopSubagent',{sessionId,native_id:nativeId,...(expectedAttemptId?{attempt_id:expectedAttemptId}:{})},15000);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (message.includes('ATTEMPT_MISMATCH')) fail('ATTEMPT_MISMATCH','This child has moved to a different run.');
          if (message.includes('SUBAGENT_UNAVAILABLE')) fail('SUBAGENT_UNAVAILABLE','This child is not part of the active DSH turn.');
          throw error;
        }
        signal?.throwIfAborted();
        if (receipt?.accepted !== true) fail('SUBAGENT_STOP_REJECTED','DSH did not acknowledge the child interrupt.');
      },
      configuration,
      async controlGoal(action, signal) {
        signal?.throwIfAborted();
        if(initialized?.crossnodeControls?.goal!==true || !['pause','clear'].includes(action))
          fail('UNSUPPORTED_CAPABILITY','This DSH runtime does not expose native goal controls.');
        const goalId=nativeState?.goal?.id;
        if(!goalId) fail('INVALID_REQUEST','This DSH session has no observed native goal.');
        const result=await rpc('session/query',{sessionId,contentBlocks:[{type:'text',text:'/goal '+action}]},0);
        signal?.throwIfAborted();
        if(result?.kind!=='command' || typeof result.execution?.commandId!=='string' || result.execution.result?.kind!=='success' ||
          (action==='pause' ? nativeState?.goal?.id!==goalId || nativeState?.goal?.phase!=='paused' : nativeState?.goal!=null))
          throw new Error('DSH did not confirm the requested goal control.');
      },
      async capabilities() {
        return {compact:initialized?.crossnodeControls?.version === 1 && initialized.crossnodeControls.compact === true,
          plan:initialized?.crossnodeControls?.version === 1 && initialized.crossnodeControls.plan === true,
          goal:initialized?.crossnodeControls?.goal===true,goal_autocontinue:initialized?.crossnodeControls?.goal===true};
      },
      async control(control) {
        if (control.action !== 'compact') fail('UNSUPPORTED_CAPABILITY', 'This DSH session control is not supported.');
        if (active || controlling) fail('BUSY', 'This DSH runtime is already active.');
        if (initialized?.crossnodeControls?.version !== 1 || initialized.crossnodeControls.compact !== true)
          fail('UNSUPPORTED_CAPABILITY', 'This DSH installation does not expose native compaction.');
        if (closed || closing || protocolError) throw protocolError ?? new Error('DSH runtime unavailable.');
        control.signal.throwIfAborted();
        controlling = true;
        controlEmit = control.emit;
        receivedBytes = 0;
        control.signal.addEventListener('abort', abort, {once:true});
        try {
          control.signal.throwIfAborted();
          control.emit({method:'crossnode/compactionStarted',params:{provider:'dsh',session_id:sessionId}});
          // Native compactNow resolves only after its maintenance transaction and persistence finish.
          const native = initialized.crossnodeControls.query_compact === true;
          const receipt = native ? await query([{type:'text',text:'/compact'}]) : undefined;
          if(native && (receipt?.kind!=='command'||receipt.execution.result.kind!=='success'||receipt.completion.finishReason!=='completed'))
            throw new Error('DSH native compaction command failed.');
          const summary=receipt?.execution?.result?.sourceEventSeq;
          const result = native ? {status:'completed',sessionId,compacted:Number.isSafeInteger(summary)&&summary>=0,
            ...(Number.isSafeInteger(summary)&&summary>=0?{summary_seq:summary}:{})} : await rpc('crossnode/compact', {sessionId}, 0);
          control.signal.throwIfAborted();
          if (result?.status !== 'completed' || result.sessionId !== sessionId || typeof result.compacted !== 'boolean')
            throw new Error('DSH returned no confirmed native compaction result.');
          control.emit({method:'crossnode/compactionCompleted',params:{provider:'dsh',session_id:sessionId,
            compacted:result.compacted,summary_seq:result.summary_seq,shadowed_count:result.shadowed_count}});
          control.emit({method:'crossnode/turnFinished',params:{session_id:sessionId,status:'completed',reason:'compacted'}});
          return {status:'completed',sessionId};
        } catch (error) { await close(); throw error; }
        finally { control.signal.removeEventListener('abort',abort); controlling=false; controlEmit=undefined; }
      },
      async configureTurn(settings, signal) {
        signal.throwIfAborted();
        if (active || controlling || closed || closing || protocolError) return false;
        if (settings.model !== undefined && settings.model !== model) return false;
        if (settings.reasoningEffort !== undefined && settings.reasoningEffort !== reasoningEffort) return false;
        const nextPolicy: SubagentPolicy =
          options.swarm?.role === 'worker' ? 'off' : normalizeSubagentPolicy(settings.subagentPolicy);
        if (nextPolicy === currentSubagentPolicy) return true;
        if (initialized?.crossnodeControls?.version !== 1) return false;
        const receipt = await rpc('crossnode/setSubagentPolicy', { policy: nextPolicy }, 8000);
        if (receipt?.policy !== nextPolicy) return false;
        currentSubagentPolicy = nextPolicy;
        return true;
      },
      async prompt(turn) {
        if ((turn.nativeGoal || turn.nativeGoalAction) && initialized?.crossnodeControls?.goal!==true) fail('UNSUPPORTED_CAPABILITY','This DSH transport does not support native goal execution.');
        if (active || controlling) fail('BUSY', 'This DSH runtime already has an active prompt.');
        if (closed || closing || protocolError)
          throw protocolError ?? new Error('DSH runtime unavailable.');
        turn.signal.throwIfAborted();
        const nativeControls = turn.nativeControls ?? options.nativeControls;
        if (nativeControls && (!options.nativeControls || initialized?.crossnodeControls?.native_permissions !== true))
          fail('UNSUPPORTED_CAPABILITY','This DSH runtime did not negotiate native permission support.');
        if (turn.mode === 'plan' && !(initialized?.crossnodeControls?.version === 1 && initialized.crossnodeControls.plan === true))
          fail('UNSUPPORTED_CAPABILITY', 'This DSH installation does not expose controlled planning mode.');
        const images = validateNativeImageInputs(turn.images, imageLimitsForProvider('dsh'));
        receivedBytes = 0;
        stderrBytes = 0;
        const state: DshTurnState = {
          options: turn,
          outputImages: new OutputImageCollector({ cwd: options.cwd, sidecarDir: options.imageOutputDir ?? options.cwd, signal: turn.signal,
            emit: (event) => { if (active === state) emit(event); } }),
          progress: [],
        };
        active = state;
        dashboard?.beginTurn(sessionId);
        balance?.refresh();
        turn.signal.addEventListener('abort', abort, { once: true });
        try {
          if (turn.signal.aborted) abort();
          emit({ method: 'crossnode/sessionConfigured', params: configuration });
          emit({
            method: 'crossnode/sessionStarted',
            params: {
              session_id: sessionId,
              provider: 'dsh',
              execution_policy: configuration.execution_policy,
              cancellation: 'owned-runtime-process',
            },
          });
          emit({
            method: 'crossnode/runtimeProgress',
            params: { phase: 'submitting_message', provider: 'dsh' },
          });
          if(initialized?.crossnodeControls?.state_commands===true) {
            const intent:DshControlIntent=turn.controlRequested ?? options.controlRequested ?? {mode:turn.mode ?? 'default',...(nativeControls?{native_controls:nativeControls}:{})};
            const nativePlan=turn.nativePlan ?? options.nativePlan;
            const ceiling=nativeControls ? {...nativeControls,...dshNativePermissions(nativeControls,nativePlan===true?'default':turn.mode)} : undefined;
            await rpc('crossnode/syncControls',{sessionId,intent,previous:turn.controlIntent ?? lastIntent,ceiling,
              legacyMode:nativePlan!==true,
              source:options.resume?'restore':'native'});
            lastIntent=intent;
          } else if (initialized?.crossnodeControls?.version === 1 && initialized.crossnodeControls.plan === true) {
            const selected = await rpc('crossnode/setMode', {sessionId,mode:turn.mode ?? 'default'});
            if (selected?.mode !== (turn.mode ?? 'default')) throw new Error('DSH did not acknowledge the planning mode.');
          }
          if (nativeControls && initialized?.crossnodeControls?.state_commands!==true) {
            const selected = dshNativePermissions(nativeControls,turn.mode);
            const receipt = await rpc('crossnode/setPermissions',{sessionId,...selected});
            if (receipt?.sandbox_mode !== selected.sandbox_mode || receipt?.approval_policy !== selected.approval_policy)
              throw new Error('DSH did not acknowledge native permissions.');
          }
          if (turn.subagentPolicy !== undefined && initialized?.crossnodeControls?.version === 1) {
            const nextPolicy: SubagentPolicy =
              options.swarm?.role === 'worker' ? 'off' : normalizeSubagentPolicy(turn.subagentPolicy);
            if (nextPolicy !== currentSubagentPolicy) {
              const receipt = await rpc('crossnode/setSubagentPolicy', { policy: nextPolicy }, 8000);
              if (receipt?.policy !== nextPolicy) throw new Error('DSH did not acknowledge subagent policy.');
              currentSubagentPolicy = nextPolicy;
            }
          }
          const contentBlocks = [
              { type: 'text', text: turn.nativeGoalAction==='resume' ? '/goal resume' : turn.nativeGoal ? '/goal '+turn.nativeGoal : turn.prompt },
              ...images.map((image) => ({
                type: 'image',
                data: image.image_base64,
                mimeType: image.mime_type,
              })),
            ];
          turn.signal.throwIfAborted();
          turn.onSubmissionStarted?.();
          const receipt = initialized?.crossnodeControls?.query === true
            ? await query(contentBlocks) : await rpc('session/prompt',{sessionId,contentBlocks});
          if(receipt?.kind==='command') {
            const status=receipt.completion.finishReason==='aborted'?'cancelled':receipt.execution.result.kind==='success'&&receipt.completion.finishReason==='completed'?'completed':'failed';
            dashboard?.finishTurn(); await state.outputImages.finish(status);
            emit({method:'crossnode/queryCompleted',params:receipt.completion});
            emit({method:'crossnode/turnFinished',params:{session_id:sessionId,status,reason:receipt.completion.finishReason,
              ...(status==='failed'?{error:{code:'DSH_COMMAND_FAILED'}}:{})}});
            return {status,sessionId};
          }
          if (
            typeof receipt?.messageId !== 'string' ||
            !receipt.messageId ||
            seenMessageIds.has(receipt.messageId)
          )
            throw new Error('DSH did not return a unique prompt receipt.');
          const messageId: string = receipt.messageId;
          state.messageId = messageId;
          emitAnchor();
          seenMessageIds.add(messageId);
          if (seenMessageIds.size > 1024)
            seenMessageIds.delete(seenMessageIds.values().next().value!);
          await rpc('session/wait', { sessionId }, 0);
          // A model can create a native goal inside an ordinary prompt. The
          // SDK's low-level wait may observe idle between its automatic rounds.
          const drivenGoal = state.goalExecution;
          if(drivenGoal) {
            while(!drivenGoal.terminal) {
              if(protocolError || closed || closing) throw protocolError ?? new Error('DSH runtime closed.');
              turn.signal.throwIfAborted();
              await new Promise<void>(resolve=>goalStateWaiters.add(resolve));
            }
            turn.signal.throwIfAborted();
            if(protocolError || closed || closing) throw protocolError ?? new Error('DSH runtime closed.');
            await rpc('session/wait',{sessionId},0);
          }
          if (initialized?.crossnodeControls?.subagents === true) {
            const joined = await rpc('crossnode/waitChildren',{sessionId},0);
            if(joined?.completed !== true) throw new Error('DSH did not confirm its descendant tasks settled.');
          }
          turn.signal.throwIfAborted();
          if (protocolError || closing) throw protocolError ?? new Error('DSH runtime closed.');
          const receiptAt = state.progress.findIndex((entry) =>
            entry.receipts?.includes(messageId),
          );
          const terminalRecord =
            receiptAt < 0
              ? undefined
              : state.progress
                  .slice(receiptAt + 1)
                  .filter((entry) => entry.terminal)
                  .at(-1);
          const terminal = terminalRecord?.terminal;
          if (!terminal)
            throw new Error('DSH became idle without a durable prompt receipt and terminal event.');
          const status = state.goalExecution?.terminal ?? (
            terminal === 'completed'
              ? 'completed'
              : terminal === 'aborted'
                ? 'cancelled'
                : 'failed');
          dashboard?.finishTurn();
          await state.outputImages.finish(status);
          turn.signal.throwIfAborted();
          emit({
            method: 'crossnode/turnFinished',
            params: { session_id: sessionId, status, reason: terminal,
              ...(status === 'failed' ? {error:terminalRecord?.error ?? safeDshProviderError(undefined)} : {}) },
          });
          return { status, sessionId };
        } catch (error) {
          await close();
          throw error;
        } finally {
          await state.outputImages.finish(turn.signal.aborted ? 'cancelled' : 'failed');
          cancelInputRequests();
          turn.signal.removeEventListener('abort', abort);
          active = undefined;
          receivedBytes = 0;
          stderrBytes = 0;
        }
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  } finally {
    options.signal.removeEventListener('abort', abort);
  }
}

/** One-shot compatibility wrapper. Cancellation still closes the complete owned runtime. */
export async function runDsh(
  options: DshRuntimeOptions & DshPromptOptions & { probeOnly?: boolean },
): Promise<{ status: string; sessionId: string | null }> {
  // Validate attachments before allocating a process, as the one-shot adapter did.
  validateNativeImageInputs(options.images, imageLimitsForProvider('dsh'));
  const runtime = await createDshRuntime({
    ...options,
    resume: options.probeOnly ? undefined : options.resume,
    progress: (phase) => {
      options.progress?.(phase);
      options.emit({ method: 'crossnode/runtimeProgress', params: { phase, provider: 'dsh' } });
    },
  });
  try {
    if (options.probeOnly) {
      options.emit(
        sanitizeToolEvent({
          method: 'crossnode/sessionConfigured',
          params: runtime.configuration,
        }),
      );
      return { status: 'probe_only', sessionId: null };
    }
    return await runtime.prompt(options);
  } finally {
    await runtime.close();
  }
}
