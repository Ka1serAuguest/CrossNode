import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolveAgentExecutableUpdate } from './agent-executable-update.ts';
import { randomUUID } from 'node:crypto';
import { NativeLineBuffer } from './native-line-buffer.ts';
import { assertClaudeExecutionPermission, claudeLaunchSpec, claudePermissionMode, claudeUsesNativeControls, type ClaudeNativePermissionMode } from './claude.ts';
import { claudeArgsDisableUserSettings, mergeClaudeSettingsSafeEnvFromDisk } from './claude-settings-env.ts';
import type { NativeControls } from './native-controls.ts';
import { normalizeNativeQuestions, nativeAnswerValues, type NativeUserInputHandler } from './native-user-input.ts';
import { normalizeClaudeElicitation, type NativeElicitationHandler } from './native-elicitation.ts';
import { CLAUDE_USER_DIALOG_KINDS, parseClaudeUserDialog, validateNativeUserDialogResult, type NativeUserDialogHandler } from './native-user-dialog.ts';
import { validateElicitationResponse, type ElicitationResponse } from '../../contracts/src/elicitation.ts';
import {ElicitationCompletions} from '../../contracts/src/elicitation-completion.ts';
import { claudeImageMessage, imageLimitsForProvider } from './image-input.ts';
import type { AgentImageInput } from './image-input.ts';
import type { NativeConfig, SubagentPolicy } from './profile.ts';
import { SUBAGENT_POLICY_OFF_DENY_REASON, normalizeSubagentPolicy } from './subagent-policy.ts';
import { inspectNativeConfiguration } from './native-config.ts';
import { sanitizeToolEvent } from '../../mcp-bridge/src/content.ts';
import { OutputImageCollector } from './output-images.ts';
import type { DashboardQuota, DashboardUpdate } from '../../contracts/src/dashboard.ts';
import { ClaudeDashboardCollector, type ClaudeContextReading } from './dashboard-claude.ts';
import { forkClaudeSession } from './claude-fork.ts';
import {prepareClaudeNativeFork,assertClaudeNativeForkSource,type ClaudeNativeForkPlan} from './claude-native-fork.ts';
import { forkUnavailable, promptSha256, type NativeForkSpec } from './native-fork.ts';
import { rejectedInterjection, type NativeInterjectionInput, type NativeInterjectionResult, type NativeInterjectionCapability } from './native-interjection.ts';
import { ProviderSubagents } from './provider-subagents.ts';
import { claudeStartupFailure,claudeNativeForkFailure } from './claude-startup.ts';
import type { NativeAgentSource } from '../../contracts/src/native-subagents.ts';
import { claudeModels, type ModelCatalog } from './model-catalog.ts';
import { ClaudeLiveSettings, type ClaudeTurnSettings } from './claude-live-settings.ts';
import { ClaudeMcpControl, unavailableMcpStatus } from './claude-mcp-control.ts';
import type { NativeMcpStatusResult, NativeMcpReconnectResult } from '../../contracts/src/native-mcp.ts';
import {claudeAccountMetadata,readClaudeSessionTitle,type ClaudeAccountMetadata,type ClaudeNativeMetadata} from './claude-metadata.ts';
import { SWARM_UNATTENDED_DENY_MESSAGE, type SwarmRuntimeControls } from './swarm-controls.ts';
import { formatNativeToolRedirectMessage } from './native-tool-redirects.ts';
import { classifyClaudeUsageError, claudeAccountKey, projectClaudeQuota } from './quota-native.ts';
import { quotaReaderResultSchema, type QuotaReaderResult } from './quota-reader-contract.ts';

export type ClaudeNativeApproval = (request: {
  request_id: string;
  tool_name: string;
  input: unknown;
  tool_use_id?: string;
  decision_reason?: string;
  requires_user_interaction?: boolean;
  source?: NativeAgentSource;
}, signal: AbortSignal) => Promise<{ behavior: 'allow'; updatedInput?: unknown } | { behavior: 'deny'; message: string }>;

export interface ClaudeRuntimeOptions {
  /** Local control receipt deadline, never a model execution deadline. */
  interruptTimeoutMs?: number;
  executable: string;
  executableArgs?: string[];
  cwd: string;
  imageOutputDir?: string;
  mcpConfig: string;
  model?: string;
  reasoningEffort?: string;
  autoCompact?: import('./inference-options.ts').AutoCompactOption;
  subagentPolicy?: SubagentPolicy;
  webSearch?: 'disabled' | 'live';
  /** Deprecated compatibility field; ordinary executions ignore this limit. */
  maxTurns?: number;
  env?: NodeJS.ProcessEnv;
  nativeConfig?: NativeConfig;
  nativeControls?: NativeControls;
  swarm?: SwarmRuntimeControls;
  nativeApproval?: ClaudeNativeApproval;
  nativeUserInput?: NativeUserInputHandler;
  nativeElicitation?: NativeElicitationHandler;
  /** Declares the compiled renderer for brokers supplied separately per turn. */
  nativeUserDialogSupported?: boolean;
  nativeUserDialog?: NativeUserDialogHandler;
  resume?: string;
  fork?: NativeForkSpec;
  signal?: AbortSignal;
  stderr?: (chunk: Buffer) => void;
  /** Coordinator-owned lifecycle facts; never inferred from assistant text. */
  progress?: (phase: 'forking_session' | 'starting_cli' | 'initializing_agent' | 'restoring_session') => void;
  /** Node-local numeric facts, never appended to the model's conversation. */
  dashboard?: (update: DashboardUpdate) => void;
}

export interface ClaudeRuntimePrompt {
  startupTiming?: import('./startup-timing.ts').StartupTiming;
  prompt: string;
  mode?: 'default' | 'plan';
  subagentPolicy?: SubagentPolicy;
  nativeControls?: NativeControls;
  nativeApproval?: ClaudeNativeApproval;
  nativeUserInput?: NativeUserInputHandler;
  nativeElicitation?: NativeElicitationHandler;
  nativeUserDialog?: NativeUserDialogHandler;
  /** A native goal owns its entire continuation loop; the caller must not add another one. */
  nativeGoal?: string;
  images?: AgentImageInput[];
  /** Fired immediately before writing a user frame, never during local preflight. */
  onSubmissionStarted?: () => void;
  signal: AbortSignal;
  emit: (message: Record<string, any>) => void;
}

export interface ClaudeRuntime {
  /** No turn, child task, pending interaction, or unresolved native control. */
  readonly idleForRetirement: boolean;
  /** Bind a fresh SDK session without yielding user input, then read its initial usage. */
  prepareInitialContext?(): Promise<(ClaudeContextReading & {native_session_id:string}) | undefined>;
  /** Caller must retain the same runtime/configuration scope while reading. */
  readMetadata?(options?:{title?:boolean},signal?:AbortSignal):Promise<ClaudeNativeMetadata|undefined>;
  readUsage?: (signal?: AbortSignal) => Promise<QuotaReaderResult | null>;
  readMcpStatus(signal?: AbortSignal): Promise<NativeMcpStatusResult>;
  reconnectMcpServer(serverName: string, signal?: AbortSignal): Promise<NativeMcpReconnectResult>;
  readonly interruptCapability: NativeInterjectionCapability;
  interruptCurrent(signal?: AbortSignal): Promise<ClaudeInterruptResult>;
  configureTurn(settings: ClaudeTurnSettings, signal: AbortSignal): Promise<boolean>;
  readonly alive: boolean;
  readonly modelCatalog: ModelCatalog | undefined;
  readonly sessionId: string | undefined;
  readonly interjectionCapability: NativeInterjectionCapability;
  interject(input: NativeInterjectionInput): Promise<NativeInterjectionResult>;
  stopSubagent(nativeId: string, signal?: AbortSignal, expectedAttemptId?: string): Promise<void>;
  readonly capabilities: { compact: boolean; plan: boolean; goal: boolean };
  prompt(options: ClaudeRuntimePrompt): Promise<ClaudeRuntimeResult>;
  control(options: {
    action: 'compact';
    instructions?: string;
    signal: AbortSignal;
    emit: (message: Record<string, any>) => void;
    onSubmissionStarted?: () => void;
  }): Promise<{ status: string; sessionId: string | null }>;
  /** Passive, bounded summary read; never sends a prompt or calls the token-count API. */
  refreshContext(): Promise<ClaudeContextReading | undefined>;
  /** Seed verified capacity read before the first turn (e.g. SDK prewarm initial context). */
  seedContextWindow?(windowTokens: number, model?: string): void;
  close(): Promise<void>;
}

export interface ClaudeRuntimeResult {
  status: string;
  sessionId: string | null;
  reusable?: boolean;
  interrupt_receipt?: { cancelled_message_ids: string[]; native_input_id: string };
}

export interface ClaudeInterruptResult {
  status: 'stopped' | 'unconfirmed' | 'unsupported' | 'idle';
  reusable: boolean;
  sessionId: string | null;
  cancelledMessageIds: string[];
  reason?: string;
}

const runtimeError = (code: string, message: string) => Object.assign(new Error(message), {code});

/** Internal protocol boundary. The SDK adapter owns its real process and translates
 * public SDK operations here; it never transfers a native child or raw stdio. */
export type ClaudeRuntimeTransport = Pick<ChildProcessWithoutNullStreams,
  'stdin' | 'stdout' | 'stderr' | 'pid' | 'exitCode' | 'signalCode' | 'kill' | 'once'> & {
  sendFrame?(value: unknown, onSubmissionStarted?: () => void): void;
  /** false only for public SDK interrupt(), which cannot cancel queued input. */
  interruptCancelsQueued?: boolean;
  /** Official SDK claim receipt; never inferred from an initialize placeholder. */
  readonly initialSessionId?: string;
  /** Live subagent policy updater for in-process SDK PreToolUse hook closures. */
  setSubagentPolicy?(policy: SubagentPolicy): void;
};
export type ClaudeRuntimeTransportFactory = (launch: {
  executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
}) => Promise<ClaudeRuntimeTransport>;

function isTaskDelivery(frame: Record<string, any>) {
  return frame.origin?.kind === 'task-notification' && frame.origin.subkind === undefined;
}

/** Per user turn. ProviderSubagents owns task liveness and rejects duplicate/stale
 * notifications; this tracks only the gap between completion and parent delivery. */
class ClaudeBackgroundReports {
  private readonly queued = new Map<string, string | undefined>();
  private query: 'followup' | 'replayed' | 'requesting' | undefined;

  get pending() { return this.queued.size > 0; }
  get awaitingResult() { return this.query !== undefined; }
  add(taskId: string, runId?: string) {
    this.queued.set(JSON.stringify([taskId, runId]), runId);
    if (this.query === 'requesting') this.query = undefined;
  }
  beginQuery() { this.query = 'followup'; }
  requestedWithInput() { this.query ??= 'requesting'; }

  private consume(runId?: string) {
    for (const [key, run] of this.queued) {
      if (runId && run !== runId) continue;
      this.queued.delete(key);
      return true;
    }
    return false;
  }
  replay(runId?: string) {
    if (this.consume(runId)) this.query = 'replayed';
  }
  result(frame: Record<string, any>, delivery: boolean, inputId: string) {
    if (delivery) this.consume(frame.origin.runId);
    // Legacy streams may omit origin. A fresh init covers one notification;
    // an input-correlated request/result pair covers a batch only without replays.
    else if (this.query === 'followup' && !frame.origin && !frame.user_message_uuids?.length && !frame.user_message_uuid) this.consume();
    else if (this.query === 'requesting' && frame.user_message_uuids?.includes(inputId)) this.queued.clear();
    this.query = undefined;
  }
}

const compactSupport = new Map<string, Promise<boolean>>();
export async function claudeAutoCompactArgs(executable: string, args: string[], env: NodeJS.ProcessEnv,
  setting?: ClaudeRuntimeOptions['autoCompact']): Promise<string[]> {
  const tokens = setting?.mode === 'window' ? setting.window_tokens : null;
  if (!tokens || tokens < 100000 || args.includes('--autocompact')) return [];
  const key = JSON.stringify([executable, args]);
  let supported = compactSupport.get(key);
  if (!supported) {
    supported = new Promise<boolean>(resolve => {
      execFile(executable, [...args, '--help'], { env, windowsHide: true, timeout: 5000 }, (error, stdout) => {
        if (error) compactSupport.delete(key);
        resolve(!error && /^\s*--autocompact(?:\s|$)/m.test(stdout));
      });
    });
    compactSupport.set(key, supported);
  }
  return await supported ? ['--autocompact', String(tokens)] : [];
}

/** A streaming-input Claude process. Its Crossnode MCP endpoint must fence each active turn. */
export async function createClaudeRuntime(options: ClaudeRuntimeOptions, transportFactory?: ClaudeRuntimeTransportFactory): Promise<ClaudeRuntime> {
  options.signal?.throwIfAborted();
  const executionUid = process.getuid?.();
  if (claudeUsesNativeControls(options.nativeControls))
    assertClaudeExecutionPermission(claudePermissionMode(options.nativeControls), executionUid);
  if (options.resume && options.fork)
    forkUnavailable('A fork cannot also resume the source session.');
  let environment = options.env ?? { ...process.env };
  if (options.nativeConfig) {
    const configuration = await inspectNativeConfiguration(
      'claude',
      options.nativeConfig,
      environment,
      true,
    );
    environment = { ...environment, CLAUDE_CONFIG_DIR: configuration.reference! };
  }
  const resolved = await resolveAgentExecutableUpdate({ provider: 'claude', executable: options.executable,
    executable_args: options.executableArgs });
  let nativeFork:ClaudeNativeForkPlan|undefined;
  let resume=options.resume;
  if(options.fork){
    options.progress?.('forking_session');
    nativeFork=await prepareClaudeNativeFork(options.fork,{executable:resolved.executable,executableArgs:options.executableArgs,environment,signal:options.signal});
    resume=nativeFork?.sourceSessionId??await forkClaudeSession(options.fork,environment,options.signal);
  }
  const expectedSessionId=nativeFork?.expectedChildSessionId??resume;
  const spec = claudeLaunchSpec({
    mcpConfig: options.mcpConfig,
    model: options.model,
    resume,
    reasoningEffort: options.reasoningEffort,
    webSearch: options.webSearch,
    nativeControls: options.nativeControls,
    executionUid,
    swarm: options.swarm,
  });
  // Native input acknowledgements provide a barrier between consecutive results.
  spec.args.push('--input-format', 'stream-json', '--replay-user-messages');
  if(nativeFork)spec.args.push('--fork-session','--session-id',nativeFork.expectedChildSessionId,
    '--resume-session-at',nativeFork.resumeSessionAt,'--resume-drops-turn',nativeFork.resumeDropsTurn);
  options.progress?.('starting_cli');
  options.signal?.throwIfAborted();
  if(nativeFork)await assertClaudeNativeForkSource(nativeFork,options.signal);
  spec.args.push(...await claudeAutoCompactArgs(resolved.executable, options.executableArgs ?? [], environment, options.autoCompact));
  const launchArgs = [...(options.executableArgs ?? []), ...spec.args];
  const effectiveEnvironment = claudeArgsDisableUserSettings(launchArgs)
    ? await mergeClaudeSettingsSafeEnvFromDisk(environment, { nativeConfig: options.nativeConfig })
    : environment;
  options.signal?.throwIfAborted();
  const launchEnvironment = { ...effectiveEnvironment, CLAUDE_CODE_STARTUP_FAILURE_RESULTS: effectiveEnvironment.CLAUDE_CODE_STARTUP_FAILURE_RESULTS ?? '1',
    // Both stream-json and SDK prewarm can expose the native background-loop boundary.
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: effectiveEnvironment.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS ?? '1',
    // Print mode hides the checklist tools by default (verified on CLI 2.1.311). TodoWrite sends
    // the whole list on every update, which the workbench shows as the agent's plan; the Task*
    // tools that replace it when tasks are enabled only send increments.
    CLAUDE_CODE_ENABLE_TODO_TOOLS: effectiveEnvironment.CLAUDE_CODE_ENABLE_TODO_TOOLS ?? '1',
    CLAUDE_CODE_ENABLE_TASKS: effectiveEnvironment.CLAUDE_CODE_ENABLE_TASKS ?? '0',
    // Align direct CLI sessions with @anthropic-ai/claude-agent-sdk (which defaults
    // CLAUDE_CODE_ENTRYPOINT to "sdk-ts"): leaving it unset causes `claude -p` to fall back
    // to "sdk-cli" and suppress automatic ai-title generation (verified on CLI 2.1.328).
    CLAUDE_CODE_ENTRYPOINT: effectiveEnvironment.CLAUDE_CODE_ENTRYPOINT || 'sdk-ts' };
  const child:ClaudeRuntimeTransport = transportFactory ? await transportFactory({executable:resolved.executable,
    args:launchArgs,cwd:options.cwd,env:launchEnvironment}) : spawn(resolved.executable, launchArgs, {
    cwd: options.cwd,
    // Ask recent CLIs for a safe machine-readable refusal instead of relying on
    // stderr or waiting for process teardown. Older CLIs ignore this setting.
    env: launchEnvironment,
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let closed = false,
    closing: Promise<void> | undefined,
    // A planned child ID is not proof that the native CLI created its context.
    sessionId = nativeFork?undefined:resume;
  let startupBytes = 0,
    stderrBytes = 0;
  interface Interjection {
    nativeId: string;
    text: string;
    result: Promise<NativeInterjectionResult>;
    settle(result: NativeInterjectionResult): void;
  }
  const interjections = new Map<string, Interjection>();
  const protocolCapabilities = new Set<string>();
  // Interruption must include shell/MCP/ambient tasks, not only subagents that
  // block a normal reply. A disappearing level is not a terminal receipt.
  const interruptTasks = new Map<string, string | undefined>();
  let scheduledWorkSeen = false;
  let preAckTaskNotificationSeen = false;
  const readCapabilities = (value: unknown) => {
    if (Array.isArray(value)) for (const item of value) if (typeof item === 'string') protocolCapabilities.add(item);
  };
  const canInterject = () => protocolCapabilities.has('interrupt_receipt_v1') && protocolCapabilities.has('interrupt_cancel_queued_v1');
  const sdkInterrupt = 'interruptCancelsQueued' in child && child.interruptCancelsQueued === false;
  const canInterrupt = () => sdkInterrupt ? protocolCapabilities.has('interrupt_receipt_v1') : canInterject();
  interface Interrupt {
    id: string;
    promise: Promise<ClaudeInterruptResult>;
    finish: (result: ClaudeInterruptResult) => void;
    acknowledged: boolean;
    idleObserved: boolean;
    currentCancelled: boolean;
    cancelled: Set<string>;
    result?: Record<string, any>;
    failed: boolean;
    settling: boolean;
  }
  interface Turn {
    interrupt?: Interrupt;
    pendingToolUseIds: Set<string>;
    id: string;
    acknowledged: boolean;
    submitted: boolean;
    terminal: boolean;
    kind: 'prompt' | 'compact' | 'goal_clear';
    compactBoundary: boolean;
    goalCleared: boolean;
    interjections: Map<string, Interjection>;
    completedInputs: Set<string>;
    /** Only this turn's observed tool calls can acquire a result receipt. */
    toolUseIds: Set<string>;
    /** Native Read/view_image calls targeting raster images preserve bounded inline bytes. */
    nativeImageReadIds: Set<string>;
    failedResult: boolean;
    pendingResult?: Record<string, any>;
    reports: ClaudeBackgroundReports;
    nativeState?: 'idle' | 'running' | 'requires_action';
    dialogExit?: {
      requestId: string;
      decision: 'edit_prompt' | 'cancelled';
      retracted: string[];
      cancelled: boolean;
      result?: Record<string, any>;
      timer?: ReturnType<typeof setTimeout>;
      settling?: boolean;
    };
    options: ClaudeRuntimePrompt;
    outputImages: OutputImageCollector;
    resolve(value: ClaudeRuntimeResult): void;
    reject(error: Error): void;
  }
  let active: Turn | undefined;
  let configuringTurn = false;
  let mcpMaintenance = false;
  let lastTurnUnsettled = false;
  let mcpNativeState: string | undefined;
  let startupFailure: (Error & {code: string}) | undefined;
  const subagents = new ProviderSubagents('claude', () => sessionId, event => { if (active) emit(event, active); });
  const stopRequests = new Map<string, {resolve(): void; reject(error: Error): void; cleanup(): void}>();
  const rejectStops = (error: Error) => { for (const request of stopRequests.values()) { request.cleanup(); request.reject(error); } stopRequests.clear(); };
  let supportsCompact = false, supportsGoal = false;
  let goalNeedsClear = false;
  let permissionMode: ClaudeNativePermissionMode = claudePermissionMode(options.nativeControls);
  let modeConfirmed = options.nativeControls === undefined;
  const permissionRequests = new Map<string, AbortController>();
  const supportsUserDialogs = !options.swarm?.unattended && (options.nativeUserDialogSupported === true || !!options.nativeUserDialog);
  // A replayed request cannot borrow the next turn's broker or capability.
  // Keep IDs after answer/cancellation for the lifetime of this CLI.
  const userDialogIds = new Set<string>();
  // Keep withdrawal evidence after a local soft-stop aborts the renderer. Only
  // the native cancellation receipt may retract that pending dialog's output.
  const pendingUserDialogs = new Map<string, {turn: Turn; nativeSessionId?: string; retracted: string[]}>();
  const urlCompletions=new ElicitationCompletions();
  const completionKey=(nativeId:string,server:string,id:string)=>JSON.stringify([nativeId,server,id]);
  let pendingMode:
    | {
        id: string;
        mode: ClaudeNativePermissionMode;
        timer: ReturnType<typeof setTimeout>;
        resolve(): void;
        reject(error: Error): void;
      }
    | undefined;
  let appliedSessionModes: { fast_mode?: boolean; ultracode?: boolean; output_style?: string; advisor_model?: string } = {};
  let pendingSessionModes:
    | {
        id: string;
        next: { fast_mode?: boolean; ultracode?: boolean; output_style?: string; advisor_model?: string };
        timer: ReturnType<typeof setTimeout>;
        resolve(): void;
        reject(error: Error): void;
      }
    | undefined;
  // A user/project skill named compact must not be mistaken for the native command.
  const readCommands = (commands: unknown) => {
    supportsCompact =
      Array.isArray(commands) &&
      commands.some((command) => command?.name === 'compact' && command.builtin === true);
    supportsGoal = Array.isArray(commands) &&
      commands.some((command) => command?.name === 'goal' && command.builtin === true);
  };
  const dashboard = options.dashboard
    ? new ClaudeDashboardCollector(options.dashboard, options.model)
    : undefined;
  const resultIds = new Set<string>();
  let resolveInitialization!: () => void, rejectInitialization!: (error: Error) => void;
  const initialized = new Promise<void>((resolve, reject) => {
    resolveInitialization = resolve;
    rejectInitialization = reject;
  });
  void initialized.catch(() => {});
  const initializeId = 'crossnode-runtime-' + randomUUID();
  let initializationAccepted=false;
  const initializationTimer = setTimeout(() => {
    rejectInitialization(runtimeError('NATIVE_INITIALIZATION_TIMEOUT', 'Claude runtime initialization timed out.'));
    void close();
  }, 60000);
  const send = (value: unknown, onSubmissionStarted?: () => void) => {
    const line = JSON.stringify(value) + '\n';
    if (closed || child.stdin.destroyed || child.stdin.writableEnded) {
      if (onSubmissionStarted) throw runtimeError('NATIVE_INPUT_UNAVAILABLE', 'Claude input channel is unavailable.');
      return;
    }
    // Once a user frame is handed to the pipe, its delivery is uncertain until
    // the native receipt arrives. Never label local validation/control errors as sent.
    if ('sendFrame' in child && child.sendFrame) child.sendFrame(value, onSubmissionStarted);
    else { onSubmissionStarted?.(); child.stdin.write(line); }
  };
  const liveSettings = new ClaudeLiveSettings({ model: options.model, reasoningEffort: options.reasoningEffort }, send);
  let activeSubagentPolicy: SubagentPolicy =
    options.swarm?.role === 'worker' ? 'off' : normalizeSubagentPolicy(options.subagentPolicy);
  const syncSubagentPolicy = (next?: SubagentPolicy) => {
    const resolved: SubagentPolicy =
      options.swarm?.role === 'worker' ? 'off' : normalizeSubagentPolicy(next);
    activeSubagentPolicy = resolved;
    if ('setSubagentPolicy' in child && child.setSubagentPolicy) child.setSubagentPolicy(resolved);
  };
  syncSubagentPolicy(activeSubagentPolicy);
  const mcpBlocked = () => closed || closing ? 'NATIVE_RUNTIME_CLOSED' :
    active || configuringTurn || pendingMode || pendingSessionModes || permissionRequests.size || subagents.running || interruptTasks.size ||
    goalNeedsClear || scheduledWorkSeen || lastTurnUnsettled || (mcpNativeState !== undefined && mcpNativeState !== 'idle')
      ? 'NATIVE_MCP_RUNTIME_BUSY' : undefined;
  const mcpControls = new ClaudeMcpControl({send,session:()=>sessionId??null,blocked:mcpBlocked});
  const usagePrefix = 'crossnode-usage-' + randomUUID() + '-';
  let usageSeq = 0;
  const usagePending = new Map<string, { handle: (response: Record<string, any>) => void; close: () => void }>();
  const usageControls = {
    get pending() {
      return usagePending.size > 0;
    },
    owns(frame: Record<string, any>) {
      return (
        frame.type === 'control_response' &&
        typeof frame.response?.request_id === 'string' &&
        frame.response.request_id.startsWith(usagePrefix)
      );
    },
    receive(frame: Record<string, any>) {
      if (!usageControls.owns(frame)) return false;
      const entry = usagePending.get(frame.response.request_id);
      if (entry) entry.handle(frame.response);
      return true;
    },
    close() {
      for (const entry of [...usagePending.values()]) entry.close();
      usagePending.clear();
    },
    read(signal?: AbortSignal): Promise<QuotaReaderResult | null> {
      const activeSessionId = sessionId ?? child.initialSessionId;
      if (
        closed ||
        closing ||
        signal?.aborted ||
        !activeSessionId ||
        child.stdin.destroyed ||
        child.stdin.writableEnded
      )
        return Promise.resolve(null);
      return new Promise<QuotaReaderResult | null>((resolve) => {
        const id = usagePrefix + ++usageSeq;
        let settled = false;
        const finish = (value: QuotaReaderResult | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          usagePending.delete(id);
          resolve(value);
        };
        const finishQuota = (quota: DashboardQuota) => {
          const parsed = quotaReaderResultSchema.safeParse({
            source: 'claude_cli_usage',
            model_called: false,
            update: {
              version: 1,
              provider: 'claude',
              observed_at: new Date().toISOString(),
              quota: { provider_label: 'Claude', ...quota },
            },
          });
          finish(parsed.success ? parsed.data : null);
        };
        const cancel = () => finish(null);
        const timer = setTimeout(cancel, 8000);
        timer.unref?.();
        usagePending.set(id, {
          close: cancel,
          handle(response) {
            if (closed || closing || signal?.aborted) {
              finish(null);
              return;
            }
            if (response.subtype !== 'success') {
              const classified = classifyClaudeUsageError(response.error);
              if (classified) {
                finishQuota({
                  ...classified,
                  ...(initializedAccountKey ? { account_key: initializedAccountKey } : {}),
                });
                return;
              }
              finish(null);
              return;
            }
            const payload =
              response.response !== null &&
              typeof response.response === 'object' &&
              !Array.isArray(response.response)
                ? (response.response as Record<string, unknown>)
                : undefined;
            if (!payload) {
              finish(null);
              return;
            }
            if (payload.rate_limits_available === false) {
              const reason =
                initializedAccount?.tokenSource === 'none'
                  ? 'auth_required'
                  : 'unsupported_auth';
              finishQuota({
                status: 'unavailable',
                windows: [],
                reason,
                ...(initializedAccountKey ? { account_key: initializedAccountKey } : {}),
              });
              return;
            }
            const rateLimits =
              payload.rate_limits !== null &&
              typeof payload.rate_limits === 'object' &&
              !Array.isArray(payload.rate_limits)
                ? (payload.rate_limits as Record<string, unknown>)
                : undefined;
            if (!rateLimits) {
              finish(null);
              return;
            }
            const usageInput =
              rateLimits.spend === undefined &&
              payload.spend !== null &&
              typeof payload.spend === 'object' &&
              !Array.isArray(payload.spend)
                ? { ...rateLimits, spend: payload.spend }
                : rateLimits;
            const projected = projectClaudeQuota(usageInput, initializedAccountKey);
            if (projected.status !== 'available' || !projected.windows.length) {
              finish(null);
              return;
            }
            finishQuota(projected);
          },
        });
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) {
          cancel();
          return;
        }
        try {
          send({
            type: 'control_request',
            request_id: id,
            request: { subtype: 'get_usage', skip_behaviors: true },
          });
        } catch {
          cancel();
        }
      });
    },
  };
  const kill = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill();
      } catch {}
    }
  };
  const closedPromise = new Promise<void>((resolve) => {
    child.once('close', () => {
      closed = true;
      urlCompletions.clear();
      pendingUserDialogs.clear();
      liveSettings.close();
      mcpControls.close();
      usageControls.close();
      dashboard?.close();
      clearTimeout(initializationTimer);
      const error = runtimeError('NATIVE_RUNTIME_EXITED', 'Claude runtime closed before replying.');
      subagents.end('unknown');
      rejectStops(error);
      rejectInitialization(error);
      active?.outputImages.cancel();
      clearTimeout(active?.dialogExit?.timer);
      active?.interrupt?.finish({status:'unconfirmed',reusable:false,sessionId:sessionId??null,cancelledMessageIds:[],reason:'NATIVE_RUNTIME_EXITED'});
      active?.reject(error);
      for (const item of active?.interjections.values() ?? []) item.settle({status:'unknown',delivery:'native_queue',reason:'NATIVE_RECEIPT_UNCONFIRMED'});
      clearTimeout(pendingMode?.timer);
      pendingMode?.reject(error);
      clearTimeout(pendingSessionModes?.timer);
      pendingSessionModes?.reject(error);
      for (const request of permissionRequests.values()) request.abort();
      permissionRequests.clear();
      resolve();
    });
  });
  const close = (): Promise<void> => {
    if (closing) return closing;
    mcpControls.close();
    usageControls.close();
    closing = (async () => {
      urlCompletions.clear();
      pendingUserDialogs.clear();
      liveSettings.close();
      clearTimeout(initializationTimer);
      dashboard?.close();
      const error = runtimeError('NATIVE_RUNTIME_CLOSED', 'Claude runtime closed.');
      subagents.end(active?.options.signal.aborted ? 'cancelled' : 'unknown');
      rejectStops(error);
      rejectInitialization(error);
      active?.outputImages.cancel();
      clearTimeout(active?.dialogExit?.timer);
      active?.interrupt?.finish({status:'unconfirmed',reusable:false,sessionId:sessionId??null,cancelledMessageIds:[],reason:'NATIVE_RUNTIME_CLOSED'});
      active?.reject(error);
      for (const item of active?.interjections.values() ?? []) item.settle({status:'unknown',delivery:'native_queue',reason:'NATIVE_RECEIPT_UNCONFIRMED'});
      clearTimeout(pendingMode?.timer);
      pendingMode?.reject(error);
      clearTimeout(pendingSessionModes?.timer);
      pendingSessionModes?.reject(error);
      for (const request of permissionRequests.values()) request.abort();
      permissionRequests.clear();
      child.stdin.end();
      kill();
      await closedPromise;
    })();
    return closing;
  };
  const fail = (error: Error) => {
    if (active) active.terminal = true;
    rejectInitialization(error);
    active?.reject(error);
    void close();
  };
  child.once('error', () => fail(new Error('Claude executable unavailable.')));
  child.stdin.on('error', () => fail(runtimeError('NATIVE_INPUT_IO_FAILED', 'Claude input transport failed.')));
  child.stderr.on('data', (chunk: Buffer) => {
    const remaining = 65536 - stderrBytes;
    if (remaining > 0) {
      options.stderr?.(chunk.subarray(0, remaining));
      stderrBytes += Math.min(chunk.length, remaining);
    }
  });
  const emit = (value: Record<string, any>, turn: Turn, terminalEvent = false) => {
    if (active !== turn || (turn.terminal && !terminalEvent)) return;
    // Internal native command receipts must not finish the enclosing user turn.
    if (turn.kind === 'goal_clear') return;
    if (!terminalEvent) turn.outputImages.observe('claude', value);
    const event = sanitizeToolEvent(value);
    turn.options.emit(event);
  };
  const acknowledgeInput = (turn: Turn, started = false) => {
    if (turn.acknowledged || active !== turn || turn.terminal || !sessionId) return;
    turn.acknowledged = true;
    preAckTaskNotificationSeen = false;
    if (turn.kind === 'prompt') emit({method:'crossnode/promptAnchor',params:{provider:'claude',
      native_session_id:sessionId,message_id:turn.id,prompt_sha256:promptSha256(turn.options.prompt)}},turn);
    emit({method:'crossnode/runtimeProgress',params:{phase:'waiting_model',provider:'claude',...(started?{native_started:true}:{})}},turn);
  };
  const isPreAckTranscriptOnlyTaskNotificationResult = (value: Record<string, any>, turn: Turn): boolean => {
    if (!resume && !nativeFork && !preAckTaskNotificationSeen) return false;
    if (!sessionId || value.session_id !== sessionId) return false;
    if (value.is_error === true || value.subtype !== 'success') return false;
    if (value.origin?.kind !== 'task-notification') return false;
    if (value.num_turns !== 0) return false;
    if (value.duration_api_ms !== undefined && value.duration_api_ms !== 0) return false;
    if (value.result !== '' && value.result !== undefined) return false;
    if (value.user_message_uuid === turn.id) return false;
    if (Array.isArray(value.user_message_uuids) && value.user_message_uuids.includes(turn.id)) return false;
    return true;
  };
  let initializedModels: ModelCatalog | undefined;
  let initializedAccount: ClaudeAccountMetadata | undefined;
  let initializedAccountKey: string | undefined;
  const receive = async (value: Record<string, any>) => {
    if (mcpControls.receive(value)) return;
    if (usageControls.receive(value)) return;
    if (value.type === 'system' && value.subtype === 'session_state_changed' && value.session_id === sessionId &&
        ['idle','running','requires_action'].includes(value.state)) mcpNativeState = value.state;
    const interrupt = active?.interrupt;
    if (value.type === 'control_response' && interrupt && value.response?.request_id === interrupt.id) {
      const receipt = value.response.response;
      const ids = (input: unknown): input is string[] => Array.isArray(input) && input.length <= 256 &&
        input.every(id => typeof id === 'string' && id.length > 0 && id.length <= 200 && !/[\x00-\x1f\x7f]/.test(id));
      const unqueuedSdkReceipt = sdkInterrupt && active?.interjections.size === 0 && receipt?.cancelled === undefined;
      if (value.response.subtype !== 'success' || !ids(receipt?.still_queued) || receipt.still_queued.length || (!ids(receipt?.cancelled) && !unqueuedSdkReceipt)) {
        interrupt.failed = true;
        interrupt.finish({status:'unconfirmed',reusable:false,sessionId:sessionId??null,cancelledMessageIds:[],reason:'NATIVE_INTERRUPT_RECEIPT_UNCONFIRMED'});
      } else {
        interrupt.acknowledged = true;
        if (ids(receipt.cancelled)) for (const id of receipt.cancelled) interrupt.cancelled.add(id);
        await finishInterrupt(active!);
      }
      return;
    }
    if (liveSettings.receive(value)) return;
    if(nativeFork&&!initializationAccepted){
      const refusal=claudeNativeForkFailure(value);
      if(refusal){startupFailure=refusal;fail(refusal);return;}
    }
    if (!active?.acknowledged) {
      const refusal = claudeStartupFailure(value);
      if (refusal) {
        startupFailure = refusal;
        fail(refusal);
        return;
      }
    }
    if (dashboard?.receiveControl(value)) return;
    if (value.type === 'control_response' && stopRequests.has(value.response?.request_id)) {
      const request = stopRequests.get(value.response.request_id)!;
      stopRequests.delete(value.response.request_id); request.cleanup();
      if (value.response.subtype === 'success') request.resolve();
      else request.reject(runtimeError('SUBAGENT_STOP_REJECTED', 'Claude rejected the subagent stop request.'));
      return;
    }
    if (value.type === 'control_response' && value.response?.request_id === initializeId) {
      clearTimeout(initializationTimer);
      if (value.response.subtype === 'success') {
        initializationAccepted=true;
        const catalog = claudeModels(value.response.response);
        const rawAccount = value.response.response?.account;
        initializedAccount=claudeAccountMetadata(rawAccount);
        initializedAccountKey=claudeAccountKey(rawAccount);
        dashboard?.setAccountKey(initializedAccountKey);
        if (!catalog.reason && catalog.models.length) initializedModels = catalog;
        readCommands(value.response.response?.commands);
        readCapabilities(value.response.response?.capabilities);
        // These belong to a previously admitted command, not an input this
        // runtime has submitted. A later live replay must not acquire a new grant.
        if (!active?.submitted && Array.isArray(value.response.pending_user_dialog_requests)) {
          for (const pending of value.response.pending_user_dialog_requests)
            if (pending?.request?.subtype === 'request_user_dialog' && typeof pending.request_id === 'string')
              userDialogIds.add(pending.request_id);
        }
        const goal=value.response.response?.active_goal;
        if(goal===null)goalNeedsClear=false;
        else if(goal&&typeof goal==='object'&&typeof goal.condition==='string')goalNeedsClear=true;
        resolveInitialization();
      } else fail(runtimeError('NATIVE_INITIALIZATION_REJECTED', 'Claude runtime initialization was rejected.'));
      return;
    }
    if (
      value.type === 'control_response' &&
      pendingMode &&
      value.response?.request_id === pendingMode.id
    ) {
      const request = pendingMode!;
      pendingMode = undefined;
      clearTimeout(request.timer);
      const reportedMode = value.response.response?.mode;
      if (
        value.response.subtype === 'success' &&
        (reportedMode === undefined || reportedMode === request.mode)
      ) {
        permissionMode = request.mode;
        modeConfirmed = true;
        request.resolve();
      } else request.reject(Object.assign(new Error('Claude permission mode change was rejected.'),
        { code: 'NATIVE_PERMISSION_REJECTED' }));
      return;
    }
    if (
      value.type === 'control_response' &&
      pendingSessionModes &&
      value.response?.request_id === pendingSessionModes.id
    ) {
      const request = pendingSessionModes;
      pendingSessionModes = undefined;
      clearTimeout(request.timer);
      if (value.response.subtype === 'success') {
        appliedSessionModes = request.next;
        request.resolve();
      } else {
        request.reject(
          runtimeError(
            'NATIVE_MODE_REJECTED',
            typeof value.response.error === 'string' && value.response.error
              ? value.response.error
              : 'Claude session mode update was rejected.',
          ),
        );
      }
      return;
    }
    if (value.type === 'system' && value.subtype === 'commands_changed') {
      readCommands(value.commands);
      return;
    }
    if (value.type === 'system' && value.subtype === 'init') readCapabilities(value.capabilities);
    if (value.type === 'control_cancel_request') {
      if (typeof value.request_id === 'string') userDialogIds.add(value.request_id);
      const dialog = pendingUserDialogs.get(value.request_id);
      pendingUserDialogs.delete(value.request_id);
      if (dialog && active === dialog.turn && !dialog.turn.terminal && !dialog.turn.options.signal.aborted &&
          !closed && !closing && sessionId && (!dialog.nativeSessionId || dialog.nativeSessionId === sessionId) &&
          (value.session_id === undefined || value.session_id === sessionId)) {
        emit({method:'crossnode/nativeDialogSettled',params:{request_id:value.request_id,decision:'withdrawn',
          retracted_message_uuids:dialog.retracted,native_session_id:sessionId,native_input_id:dialog.turn.id}},dialog.turn);
      }
      permissionRequests.get(value.request_id)?.abort();
      permissionRequests.delete(value.request_id);
      return;
    }
    if(value.type==='system'&&value.subtype==='elicitation_complete'&&
        value.session_id===sessionId&&typeof value.mcp_server_name==='string'&&typeof value.elicitation_id==='string'){
      urlCompletions.complete(completionKey(value.session_id,value.mcp_server_name,value.elicitation_id));
      // Keep the original callback, including while idle. Never attribute this
      // notification to whichever user turn happens to be active now.
    }
    if (value.type === 'control_request') {
      const turn = active;
      const native = turn?.options.nativeControls ?? options.nativeControls;
      const approve = turn?.options.nativeApproval ?? options.nativeApproval;
      const request = value.request;
      if (typeof value.request_id !== 'string' || permissionRequests.has(value.request_id)) return;
      if (request?.subtype === 'hook_callback' && request.callback_id === 'crossnode_subagent_policy') {
        const hookResponse =
          activeSubagentPolicy === 'off'
            ? {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: SUBAGENT_POLICY_OFF_DENY_REASON,
                },
              }
            : {};
        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: value.request_id,
            response: hookResponse,
          },
        });
        return;
      }
      if (request?.subtype === 'request_user_dialog') {
        if (options.swarm?.unattended === true) {
          if (userDialogIds.has(value.request_id)) return;
          userDialogIds.add(value.request_id);
          send({
            type: 'control_response',
            response: {
              subtype: 'error',
              request_id: value.request_id,
              error: SWARM_UNATTENDED_DENY_MESSAGE,
            },
          });
          return;
        }
        // Undeclared kinds belong to another renderer. Cancel is a real owner
        // choice; unsupported input or a failed bridge must not manufacture it.
        if (!supportsUserDialogs || !CLAUDE_USER_DIALOG_KINDS.some(kind => kind === request.dialog_kind) || userDialogIds.has(value.request_id)) return;
        userDialogIds.add(value.request_id);
        if (!turn || !turn.submitted || turn.terminal || turn.interrupt || turn.dialogExit || turn.options.signal.aborted) return;
        const controller = new AbortController();
        permissionRequests.set(value.request_id, controller);
        const cancel = () => controller.abort();
        turn.options.signal.addEventListener('abort', cancel, {once:true});
        const source = subagents.source(request.agent_id);
        const releaseWait = subagents.wait(source?.native_id, 'input');
        let handlingStage: 'request' | 'renderer' | 'answer' = 'request';
        try {
          if (request.agent_id && !source) throw runtimeError('NATIVE_SUBAGENT_UNKNOWN', 'The requesting subagent is not attached to this turn.');
          const parsed = parseClaudeUserDialog(request);
          pendingUserDialogs.set(value.request_id,{turn,nativeSessionId:sessionId,retracted:parsed.payload.retractedMessageUuids ?? []});
          handlingStage = 'renderer';
          const ask = turn.options.nativeUserDialog ?? options.nativeUserDialog;
          if (!ask) throw runtimeError('NATIVE_DIALOG_UNAVAILABLE', 'The original dialog has no available renderer.');
          handlingStage = 'answer';
          const response = validateNativeUserDialogResult(await ask({request_id:value.request_id,...parsed,
            ...(source ? {source} : {}),...(sessionId ? {native_session_id:sessionId} : {})},controller.signal));
          controller.signal.throwIfAborted();
          if (active !== turn || turn.terminal || turn.interrupt || closed || closing) return;
          const decision = response.behavior === 'cancelled' ? 'cancelled' : response.result;
          if (decision !== 'retry_fallback') turn.dialogExit = {requestId:value.request_id,decision,
            retracted:parsed.payload.retractedMessageUuids ?? [],cancelled:false};
          pendingUserDialogs.delete(value.request_id);
          send({type:'control_response',response:{subtype:'success',request_id:value.request_id,response}});
        } catch {
          if (!controller.signal.aborted && active === turn && !turn.terminal && !turn.interrupt) {
            send({type:'control_response',response:{subtype:'error',request_id:value.request_id,
              error:'The original dialog could not obtain a confirmed owner answer.'}});
            // Native error replies do not settle dialogs. Close the owned
            // runtime on a broken supported handler rather than park forever.
            fail(runtimeError(handlingStage === 'request' ? 'NATIVE_DIALOG_INVALID_REQUEST' :
              handlingStage === 'renderer' ? 'NATIVE_DIALOG_UNAVAILABLE' : 'NATIVE_DIALOG_ANSWER_UNCONFIRMED',
              'The original dialog could not obtain a confirmed owner answer.'));
          }
        } finally {
          releaseWait();turn.options.signal.removeEventListener('abort',cancel);
          if (permissionRequests.get(value.request_id) === controller) permissionRequests.delete(value.request_id);
        }
        return;
      }
      if (request?.subtype === 'elicitation') {
        if (options.swarm?.unattended === true) {
          send({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: value.request_id,
              response: { action: 'decline' },
            },
          });
          return;
        }
        const controller = new AbortController();
        permissionRequests.set(value.request_id, controller);
        const cancel = () => controller.abort();
        turn?.options.signal.addEventListener('abort', cancel, { once: true });
        const source = subagents.source(request.agent_id);
        const releaseWait = subagents.wait(source?.native_id, 'input');
        let response: ElicitationResponse = { action: turn?.interrupt ? 'cancel' : 'decline' };
        let completion:ReturnType<ElicitationCompletions['register']>;
        try {
          const ask = turn?.options.nativeElicitation ?? options.nativeElicitation;
          if (ask && turn && !turn.terminal && !turn.interrupt && !turn.options.signal.aborted) {
            if (request.agent_id && !source)
              throw runtimeError('NATIVE_SUBAGENT_UNKNOWN', 'The requesting subagent is not attached to this turn.');
            const elicitation = normalizeClaudeElicitation(request);
            if(elicitation.mode==='url'&&sessionId){
              completion=urlCompletions.register(completionKey(sessionId,elicitation.server_name,elicitation.elicitation_id));
            }
            response = validateElicitationResponse(elicitation, await ask({ request_id: value.request_id,
              elicitation, ...(source ? { source } : {}),...(sessionId?{native_session_id:sessionId}:{}),
              ...(completion?{onCompletion:completion.onCompletion}:{}),
            }, controller.signal));
            controller.signal.throwIfAborted();
          }
        } catch {
          // Match the SDK's unavailable-handler behavior. Cancellation of an
          // in-flight native request is handled by its signal, without a reply.
          response = { action: 'decline' };
        } finally {
          releaseWait();
          turn?.options.signal.removeEventListener('abort', cancel);
          if (permissionRequests.get(value.request_id) === controller) permissionRequests.delete(value.request_id);
        }
        completion?.answer(controller.signal.aborted?'cancel':response.action);
        if (!controller.signal.aborted && (!turn || active === turn && !turn.terminal))
          send({ type: 'control_response', response: { subtype: 'success', request_id: value.request_id, response } });
        return;
      }
      if (turn?.interrupt) {
        send({type:'control_response',response:{subtype:'success',request_id:value.request_id,
          response:{behavior:'deny',message:'The owner stopped this reply.'}}});
        return;
      }
      const toolName = typeof request?.tool_name === 'string' ? request.tool_name : '';
      if (
        request?.subtype === 'can_use_tool' &&
        ((options.swarm?.unattended === true &&
          (toolName.startsWith('mcp__crossnode__') || toolName === 'TodoWrite' || toolName === 'ToolSearch')) ||
          (!claudeUsesNativeControls(native) && toolName === 'ToolSearch'))
      ) {
        // Crossnode's P0 Host & Swarm MCP server strictly enforce the worker's grant,
        // permission_ceiling, and workspace_jailed_writes; never block Crossnode MCP tools
        // (such as swarm_post / files_read) with an interactive user-prompt denial.
        // ToolSearch only loads deferred MCP tool schemas; it executes no local commands or I/O.
        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: value.request_id,
            response: {
              behavior: 'allow',
              updatedInput: request.input,
            },
          },
        });
        return;
      }
      if (options.swarm?.unattended === true) {
        send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: value.request_id,
            response: {
              behavior: 'deny',
              message: SWARM_UNATTENDED_DENY_MESSAGE,
            },
          },
        });
        return;
      }
      // A bypass mode is handled by Claude itself. A prompt that still reaches us
      // can be an explicit ask rule or a required interaction, never an implicit allow.
      const controller = new AbortController();
      permissionRequests.set(value.request_id, controller);
      const cancel = () => controller.abort();
      turn?.options.signal.addEventListener('abort', cancel, { once: true });
      const defaultDenyMessage = claudeUsesNativeControls(native)
        ? 'This native permission request requires an available Crossnode approval handler.'
        : 'Use Crossnode tools on the execution node. Read workspace_info for the current grant; full_access commands need no additional owner approval.';
      const isDisabledNativeLocalTool =
        request?.subtype === 'can_use_tool' &&
        !claudeUsesNativeControls(native) &&
        toolName.length > 0 &&
        !toolName.startsWith('mcp__') &&
        toolName !== 'AskUserQuestion' &&
        toolName !== 'TodoWrite' &&
        toolName !== 'ToolSearch';
      let response: { behavior: 'allow'; updatedInput?: unknown } | { behavior: 'deny'; message: string } = {
        behavior: 'deny',
        message: isDisabledNativeLocalTool
          ? formatNativeToolRedirectMessage(toolName, defaultDenyMessage)
          : defaultDenyMessage,
      };
      const source = subagents.source(request?.agent_id);
      const releaseWait = subagents.wait(source?.native_id, request?.tool_name === 'AskUserQuestion' ? 'input' : 'approval');
      try {
        if (request?.agent_id && !source) throw runtimeError('NATIVE_SUBAGENT_UNKNOWN', 'The requesting subagent is not attached to this turn.');
        const ask = turn?.options.nativeUserInput ?? options.nativeUserInput;
        if (request?.subtype === 'can_use_tool' && request.tool_name === 'AskUserQuestion' && turn && !turn.terminal && !turn.options.signal.aborted) {
          if (!ask) throw new Error('The user question handler is unavailable.');
          const questions = normalizeNativeQuestions('claude', request.input?.questions);
          const answers = await ask({ request_id: value.request_id, tool_name: request.tool_name, questions, ...(source ? {source} : {}) }, controller.signal);
          controller.signal.throwIfAborted();
          response = { behavior: 'allow', updatedInput: { ...request.input, answers: Object.fromEntries(answers.map(answer => {
            const question = questions.find(question => question.id === answer.id);
            if (!question) throw new Error('An answer does not match its question.');
            return [question.question, nativeAnswerValues(answer).join(', ')];
          })) } };
        } else if (claudeUsesNativeControls(native) && approve && turn && !turn.terminal && !turn.options.signal.aborted &&
            request?.subtype === 'can_use_tool' && typeof request.tool_name === 'string') {
          emit({ method: 'crossnode/nativeApprovalRequested', params: {
            provider: 'claude', request_id: value.request_id, tool_name: request.tool_name,
          } }, turn);
          response = await approve({ request_id: value.request_id, tool_name: request.tool_name,
            input: request.input, tool_use_id: request.tool_use_id,
            decision_reason: request.decision_reason,
            requires_user_interaction: request.requires_user_interaction,
            ...(source ? {source} : {}),
          }, controller.signal);
          if (response.behavior !== 'allow' && response.behavior !== 'deny')
            response = { behavior: 'deny', message: 'Invalid native permission decision.' };
        }
      } catch {
        response = { behavior: 'deny', message: request?.tool_name === 'AskUserQuestion'
          ? 'The user question was cancelled or unavailable; no answer was submitted.'
          : 'Native permission approval was cancelled or unavailable.' };
      } finally {
        releaseWait();
        turn?.options.signal.removeEventListener('abort', cancel);
        if (permissionRequests.get(value.request_id) === controller) permissionRequests.delete(value.request_id);
      }
      if (!controller.signal.aborted && (!turn || active === turn && !turn.terminal))
        send({ type: 'control_response', response: {
          subtype: 'success', request_id: value.request_id, response,
        } });
      return;
    }
    // A restored goal is state, not a capability. Observe only explicit native
    // state for this session, including initialization/idle announcements.
    if(value.type==='active_goal'&&typeof value.session_id==='string'&&value.session_id===sessionId){
      if(value.value===null)goalNeedsClear=false;
      else if(value.value&&typeof value.value==='object'&&typeof value.value.condition==='string')goalNeedsClear=true;
      if(active?.kind==='goal_clear'&&value.value===null)active.goalCleared=true;
    }
    if (
      !value.parent_tool_use_id &&
      !value.agent_id &&
      value.type === 'system' &&
      value.subtype === 'task_notification' &&
      (!sessionId || value.session_id === sessionId) &&
      (!expectedSessionId || value.session_id === expectedSessionId) &&
      !active?.acknowledged
    ) {
      preAckTaskNotificationSeen = true;
    }
    if (value.type === 'system' && value.session_id === sessionId) {
      const rememberTask = (task: Record<string, any>) => {
        if (typeof task.task_id !== 'string' || !task.task_id) return;
        const run = typeof task.run_id === 'string' ? task.run_id : undefined;
        const current = interruptTasks.get(task.task_id);
        if (!current || (run && run >= current)) interruptTasks.set(task.task_id, run);
      };
      if (value.subtype === 'task_started') rememberTask(value);
      if (value.subtype === 'background_tasks_changed' && Array.isArray(value.tasks))
        for (const task of value.tasks) if (task && typeof task === 'object') rememberTask(task);
      if (value.subtype === 'task_notification' && ['completed','failed','stopped'].includes(value.status)) {
        const current = interruptTasks.get(value.task_id);
        if (!current || (typeof value.run_id === 'string' && value.run_id >= current)) interruptTasks.delete(value.task_id);
      }
    }
    const turn = active;
    if (!turn || turn.terminal) {
      // Account windows can change while the persistent process is idle.
      if (value.type === 'rate_limit_event') dashboard?.observe(value);
      return;
    }
    if (value.type === 'active_goal' && turn.acknowledged) {
      if (value.value === null) { turn.goalCleared = true; goalNeedsClear = false; }
      else if (value.value && typeof value.value === 'object') goalNeedsClear = true;
    }
    if (typeof value.session_id === 'string' && value.session_id && !subagents.get(value.parent_tool_use_id ?? value.agent_id)) {
      if ((expectedSessionId&&value.session_id!==expectedSessionId)||(sessionId&&value.session_id!==sessionId)) {
        fail(runtimeError('NATIVE_SESSION_MISMATCH', 'Claude returned a conflicting session identity.'));
        return;
      }
      sessionId = value.session_id;
    }
    // Native user echoes can be delayed until a result. These exact UUID
    // receipts confirm this input earlier; an uncorrelated init/queued event
    // or replayed historical UUID never establishes the submission boundary.
    const rootEvent = !value.parent_tool_use_id && !value.agent_id && value.session_id === sessionId;
    if (rootEvent && value.type === 'command_lifecycle' && value.state === 'started' && value.command_uuid === turn.id) {
      if (turn.acknowledged) emit({method:'crossnode/nativeTurnStarted',params:{provider:'claude'}},turn);
      else acknowledgeInput(turn,true);
    } else if (rootEvent && value.type === 'system' && value.subtype === 'init' &&
        Array.isArray(value.user_message_uuids) && value.user_message_uuids.includes(turn.id)) acknowledgeInput(turn);
    if (rootEvent && turn.acknowledged && turn.reports.pending && !turn.interrupt) {
      if (value.type === 'user' && isTaskDelivery(value)) {
        // Inline delivery is part of the open query. Its result hasn't arrived yet.
        turn.reports.replay(value.origin.runId);
      } else if (value.type === 'system' && value.subtype === 'init') {
        turn.reports.beginQuery();
      } else if (turn.nativeState === undefined && value.type === 'system' && value.subtype === 'status' &&
                 value.status === 'requesting' && value.user_message_uuids?.includes(turn.id)) {
        turn.reports.requestedWithInput();
      }
    }
    if (rootEvent && value.type === 'system' && value.subtype === 'session_state_changed' &&
        ['idle','running','requires_action'].includes(value.state)) {
      turn.nativeState = value.state;
      if (turn.interrupt) turn.interrupt.idleObserved = value.state === 'idle';
      // An idle frame can describe the parent while a background report is still pending.
      if (value.state === 'idle' && turn.pendingResult && !turn.interrupt && !subagents.awaitingClaudeBackgroundReport)
        subagents.end('unknown');
    }
    if (turn.acknowledged) {
      const blocks = value.type === 'assistant' && Array.isArray(value.message?.content) ? value.message.content :
        value.type === 'stream_event' && value.event?.type === 'content_block_start' ? [value.event.content_block] : [];
      // Future cron ticks are not covered by the interrupt queue receipt. Do
      // not infer that a later CronDelete cleared every scheduled task.
      if (blocks.some((block: any) => block?.type === 'tool_use' && block.name === 'CronCreate')) scheduledWorkSeen = true;
    }
    const notifiedTask =
      turn.acknowledged &&
      value.type === 'system' &&
      value.subtype === 'task_notification' &&
      typeof value.task_id === 'string'
        ? subagents.get(value.task_id)
        : undefined;
    const isStaleTaskNotification =
      !!notifiedTask &&
      typeof value.run_id === 'string' &&
      !!notifiedTask.runId &&
      value.run_id < notifiedTask.runId;
    const expectsBackgroundWakeup =
      !!notifiedTask &&
      !isStaleTaskNotification &&
      notifiedTask.backgroundReport === 'pending' &&
      (value.status === 'completed' || value.status === 'failed') &&
      value.skip_transcript !== true &&
      value.ambient !== true;
    const childEvent = turn.acknowledged && subagents.claude(value);
    if (turn.interrupt) await finishInterrupt(turn);
    if (turn.acknowledged) {
      if (expectsBackgroundWakeup && !turn.interrupt) {
        turn.reports.add(value.task_id, value.run_id ?? notifiedTask.runId);
        // Neither an earlier idle nor an earlier result covers this delivery.
        if (turn.nativeState === 'idle') turn.nativeState = undefined;
        turn.pendingResult = undefined;
      }
      if (turn.pendingResult && !turn.interrupt && value.type !== 'result' && canFinishResult(turn)) {
        await finishResult(turn, turn.pendingResult);
        return;
      }
      if (childEvent) return;
    }
    if (value.type === 'command_lifecycle') {
      if (turn.dialogExit && value.command_uuid === turn.id && value.state === 'cancelled') {
        turn.dialogExit.cancelled = true;
        await finishDialogExit(turn);
      }
      if (turn.interrupt && value.command_uuid === turn.id && value.state === 'cancelled') {
        turn.interrupt.currentCancelled = true;
        await finishInterrupt(turn);
      }
      const item = typeof value.command_uuid === 'string' ? turn.interjections.get(value.command_uuid) : undefined;
      if (item && ['queued','started','completed'].includes(value.state)) {
        item.settle({status:'accepted',delivery:'native_queue',native_message_id:item.nativeId});
        emit({method:'crossnode/interjectionProgress',params:{native_message_id:item.nativeId,state:value.state}},turn);
      } else if (item && value.state === 'cancelled') {
        item.settle({status:'unknown',delivery:'native_queue',native_message_id:item.nativeId,reason:'NATIVE_INPUT_CANCELLED'});
        // A cancelled native input is never silently resent as a new turn.
        if (turn.interrupt) {
          emit({method:'crossnode/interjectionProgress',params:{native_message_id:item.nativeId,state:'cancelled'}},turn);
        } else fail(new Error('Claude cancelled an admitted interjection.'));
      }
      // Lifecycle completion alone is not a result barrier.
      return;
    }
    if (value.type === 'user') {
      const item = typeof value.uuid === 'string' ? turn.interjections.get(value.uuid) : undefined;
      if (item) item.settle({status:'accepted',delivery:'native_queue',native_message_id:item.nativeId});
      if (value.uuid === turn.id && !turn.acknowledged) {
        acknowledgeInput(turn);
      }
      // A user frame also carries native tool results. Keep their lifecycle and
      // structured output, but never duplicate replayed owner text or images.
      // --resume can replay old results before the current input receipt, and a
      // late result from the previous prompt must not settle this turn's tools.
      const results = turn.acknowledged && Array.isArray(value.message?.content)
        ? value.message.content.filter((block: Record<string, any>) =>
            block?.type === 'tool_result' && typeof block.tool_use_id === 'string' &&
            turn.toolUseIds.has(block.tool_use_id))
        : [];
      if (results.length) {
        for (const result of results) turn.pendingToolUseIds.delete(result.tool_use_id);
        const receipt = buildClaudeUserToolReceipt(value, results, turn.nativeImageReadIds);
        for (const result of results) turn.nativeImageReadIds.delete(result.tool_use_id);
        emit(receipt, turn);
        if (turn.interrupt) await finishInterrupt(turn);
      }
      return;
    }
    if (value.type === 'result') {
      if (typeof value.uuid === 'string' && resultIds.has(value.uuid)) return;
      if (!turn.acknowledged) {
        // When resuming a session that ended with unfinished background agents,
        // Claude Code enqueues a transcript-only <task-notification> ahead of our
        // queued prompt and emits a zero-turn success result for it before
        // acknowledging our prompt. Ignore only that exact housekeeping flush.
        if (isPreAckTranscriptOnlyTaskNotificationResult(value, turn)) {
          if (typeof value.uuid === 'string') {
            resultIds.add(value.uuid);
            if (resultIds.size > 256) resultIds.delete(resultIds.values().next().value!);
          }
          return;
        }
        fail(runtimeError('NATIVE_INPUT_UNACKNOWLEDGED', 'Claude result has no matching prompt acknowledgement.'));
        return;
      }
      if (!sessionId || value.session_id !== sessionId) {
        fail(runtimeError('NATIVE_SESSION_UNCONFIRMED', 'Claude result has no native session identity.'));
        return;
      }
      if (typeof value.uuid === 'string') {
        resultIds.add(value.uuid);
        if (resultIds.size > 256) resultIds.delete(resultIds.values().next().value!);
      }
      dashboard?.observe(value);
      dashboard?.refreshContext(send);
      if (turn.interrupt) {
        turn.interrupt.result = value;
        await finishInterrupt(turn);
        return;
      }
      if (turn.dialogExit) {
        const exit = turn.dialogExit;
        const ids = Array.isArray(value.user_message_uuids) ? value.user_message_uuids :
          typeof value.user_message_uuid === 'string' ? [value.user_message_uuid] : [];
        const expected = exit.decision === 'edit_prompt'
          ? value.terminal_reason === 'aborted_streaming'
          : value.terminal_reason === 'api_error' && value.is_error === true;
        if (!expected || !ids.includes(turn.id) || ids.some((id:unknown) => typeof id !== 'string' || id !== turn.id && !turn.interjections.has(id))) {
          fail(runtimeError('NATIVE_DIALOG_RETIREMENT_UNCONFIRMED', 'Claude did not confirm retirement of the original dialog input.'));
          return;
        }
        exit.result = value;
        // A success-shaped aborted_streaming frame is not task completion.
        // Wait only for its local protocol retirement receipt, never a model.
        exit.timer ??= setTimeout(() => fail(runtimeError('NATIVE_DIALOG_RETIREMENT_UNCONFIRMED',
          'Claude did not confirm retirement of the original dialog input.')), options.interruptTimeoutMs ?? 8000);
        await finishDialogExit(turn);
        return;
      }
      const backgroundResult = (turn.reports.pending || turn.reports.awaitingResult) && isTaskDelivery(value);
      const transcriptOnly = backgroundResult && value.num_turns === 0 && value.subtype === 'success' &&
        !value.is_error && !value.result && !value.duration_api_ms;
      turn.reports.result(value, backgroundResult, turn.id);
      const ids = Array.isArray(value.user_message_uuids)
        ? value.user_message_uuids
        : typeof value.user_message_uuid === 'string' ? [value.user_message_uuid] : [];
      // A first interjection can arrive while this input's result is held for a child.
      if (ids.includes(turn.id)) turn.completedInputs.add(turn.id);
      if (turn.interjections.size) {
        // A native background response can have no user UUID. It still
        // cannot acknowledge any user input that is waiting for its receipt.
        if ((!ids.length && !backgroundResult) || ids.length > 64 ||
            ids.some((id: unknown) => typeof id !== 'string' || (id !== turn.id && !turn.interjections.has(id)))) {
          fail(new Error('Claude result cannot be correlated with the admitted user inputs.'));
          return;
        }
        for (const id of ids) {
          turn.completedInputs.add(id);
          const item = turn.interjections.get(id);
          if (item) item.settle({status:'accepted',delivery:'native_queue',native_message_id:item.nativeId});
        }
        turn.failedResult ||= value.is_error === true || value.subtype !== 'success';
        const outstanding = [turn.id,...turn.interjections.keys()].filter(id => !turn.completedInputs.has(id));
        if (outstanding.length) {
          emit({method:'crossnode/nativeResult',params:{provider:'claude',user_message_uuids:ids,status:value.is_error?'failed':value.subtype,remaining_inputs:outstanding.length}},turn);
          return;
        }
        if (typeof value.queued_turn_count === 'number' && value.queued_turn_count > 0) {
          fail(new Error('Claude still has unaccounted native queued input.'));
          return;
        }
      }
      // Claude can flush a zero-turn receipt for one run and query the model
      // for the whole batch on the next. Never replace an answer with that receipt.
      if (!transcriptOnly || !turn.pendingResult) turn.pendingResult = value;
      if (canFinishResult(turn)) await finishResult(turn, turn.pendingResult);
      return;
    }
    if (value.type === 'system' && value.subtype === 'api_retry' && !value.parent_tool_use_id && !value.agent_id) {
      const retry: Record<string, number | string | null> = {};
      if (Number.isSafeInteger(value.attempt) && value.attempt >= 0) retry.attempt = value.attempt;
      if (Number.isSafeInteger(value.max_retries) && value.max_retries >= 0) retry.max_retries = value.max_retries;
      if (typeof value.retry_delay_ms === 'number' && Number.isFinite(value.retry_delay_ms) && value.retry_delay_ms >= 0)
        retry.retry_delay_ms = Math.round(value.retry_delay_ms);
      if (value.error_status === null || (Number.isSafeInteger(value.error_status) && value.error_status >= 100 && value.error_status <= 599))
        retry.error_status = value.error_status;
      if (typeof value.error === 'string' && value.error.length > 0 && value.error.length <= 64 && /^[a-z0-9_]+$/i.test(value.error))
        retry.error = value.error;
      emit({ method: 'crossnode/runtimeProgress', params: { phase: 'waiting_model', provider: 'claude', api_retry: retry } }, turn);
      emit(value, turn);
      return;
    }
    // Historical messages replayed by --resume before the current input receipt do not
    // become fresh assistant output. The init event still establishes native identity.
    if (!turn.acknowledged && !(value.type === 'system' && value.subtype === 'init')) return;
    const toolBlocks = value.type === 'assistant' && Array.isArray(value.message?.content)
      ? value.message.content
      : value.type === 'stream_event' && value.event?.type === 'content_block_start'
        ? [value.event.content_block] : [];
    for (const block of toolBlocks)
      if (block?.type === 'tool_use' && typeof block.id === 'string' && block.id) {
        turn.toolUseIds.add(block.id);
        turn.pendingToolUseIds.add(block.id);
        if (isClaudeNativeImageReadTool(block.name, block.input)) turn.nativeImageReadIds.add(block.id);
      }
    dashboard?.observe(value);
    if (value.type === 'system' && value.subtype === 'init') {
      dashboard?.refreshContextWindow(send);
    }
    if (value.type === 'system' && value.subtype === 'compact_boundary') {
      if (
        turn.kind === 'compact' &&
        value.compact_metadata?.trigger === 'manual' &&
        Number.isSafeInteger(value.compact_metadata?.pre_tokens) &&
        value.compact_metadata.pre_tokens >= 0
      )
        turn.compactBoundary = true;
      dashboard?.refreshContext(send);
    }
    emit(value, turn);
  };
  async function finishDialogExit(turn: Turn) {
    const exit = turn.dialogExit;
    if (!exit?.result || !exit.cancelled || exit.settling || active !== turn || turn.terminal || turn.interrupt || turn.options.signal.aborted) return;
    exit.settling = true;clearTimeout(exit.timer);
    await turn.outputImages.finish('cancelled');
    if (active !== turn || turn.terminal || turn.options.signal.aborted || closed || closing) return;
    turn.terminal = true;lastTurnUnsettled = true;
    emit({method:'crossnode/nativeDialogSettled',params:{request_id:exit.requestId,decision:exit.decision,
      retracted_message_uuids:exit.retracted,native_session_id:sessionId,native_input_id:turn.id}},turn,true);
    // Keep the exact native receipt without projecting its success subtype as
    // an assistant completion. The owner closes this non-reusable process.
    emit({method:'crossnode/nativeDialogAborted',params:{native_result:exit.result}},turn,true);
    turn.resolve({status:'cancelled',sessionId:sessionId??null,reusable:false});
  }
  async function finishInterrupt(turn: Turn) {
    const stop = turn.interrupt, value = stop?.result;
    if (!stop || !value || stop.failed || stop.settling || active !== turn || turn.terminal ||
        !stop.acknowledged || !stop.currentCancelled ||
        (turn.nativeState !== undefined && (!stop.idleObserved || turn.nativeState !== 'idle')) || subagents.running || interruptTasks.size ||
        goalNeedsClear || scheduledWorkSeen || turn.pendingToolUseIds.size || permissionRequests.size || turn.options.signal.aborted || closed || closing) return;
    const ids = Array.isArray(value.user_message_uuids) ? value.user_message_uuids :
      typeof value.user_message_uuid === 'string' ? [value.user_message_uuid] : [];
    if (value.queued_turn_count !== 0 ||
        ids.length > 64 || ids.some((id: unknown) => typeof id !== 'string' || (id !== turn.id && !turn.interjections.has(id))) ||
        !ids.includes(turn.id) ||
        (turn.interjections.size && [...turn.interjections.keys()].some(id => !stop.cancelled.has(id) && !ids.includes(id)))) {
      stop.failed = true;
      stop.finish({status:'unconfirmed',reusable:false,sessionId:sessionId??null,cancelledMessageIds:[],reason:'NATIVE_INTERRUPT_INPUTS_UNCONFIRMED'});
      return;
    }
    stop.settling = true;
    await turn.outputImages.finish('cancelled');
    if (active !== turn || turn.options.signal.aborted || closed || closing || stop.failed || subagents.running || interruptTasks.size || scheduledWorkSeen ||
        (turn.nativeState !== undefined && turn.nativeState !== 'idle')) return;
    turn.terminal = true;
    lastTurnUnsettled = false;
    const cancelledMessageIds = [...stop.cancelled].filter(id => id === turn.id || turn.interjections.has(id));
    for (const id of cancelledMessageIds) {
      const item = turn.interjections.get(id);
      item?.settle({status:'unknown',delivery:'native_queue',native_message_id:id,reason:'NATIVE_INPUT_CANCELLED'});
    }
    emit(value, turn, true);
    modeConfirmed = options.nativeControls === undefined;
    stop.finish({status:'stopped',reusable:true,sessionId:sessionId??null,cancelledMessageIds});
    turn.resolve({status:'cancelled',sessionId:sessionId??null,reusable:true,
      interrupt_receipt:{cancelled_message_ids:cancelledMessageIds,native_input_id:turn.id}});
  }
  function canFinishResult(turn: Turn) {
    if (turn.reports.awaitingResult || subagents.running ||
        (turn.interjections.size && turn.completedInputs.size !== turn.interjections.size + 1)) return false;
    // An actual idle covers merged reports, in either idle/result order. Older
    // CLIs without state frames rely on delivery receipts instead.
    return turn.nativeState === 'idle' || (turn.nativeState === undefined && !turn.reports.pending);
  }
  async function finishResult(turn: Turn, value: Record<string, any>) {
      if (active !== turn || turn.terminal) return;
      if (turn.interrupt) { turn.interrupt.result = value; await finishInterrupt(turn); return; }
      turn.terminal = true;
      for (const request of permissionRequests.values()) request.abort();
      permissionRequests.clear();
      // Some Claude CLI versions complete a manual /compact command with a
      // successful `result` frame but omit the historical `compact_boundary`
      // system event. The result is still a settled control turn when the
      // CLI identifies it as compact and reports no queued input. Do not turn
      // that completed command into an unknown session and lock the chat.
      const compactResultCompleted =
        turn.kind === 'compact' &&
        value.subtype === 'success' &&
        value.is_error !== true &&
        value.local_command === 'compact' &&
        (value.queued_turn_count === undefined || value.queued_turn_count === 0);
      const status =
          value.is_error === true || turn.failedResult
            ? 'failed'
            : value.subtype === 'success'
              ? (turn.kind === 'compact' && !turn.compactBoundary && !compactResultCompleted) || (turn.kind === 'goal_clear' && !turn.goalCleared)
                ? 'unverified'
                : 'completed'
              : 'unverified';
      await turn.outputImages.finish(status);
      if (active !== turn || turn.options.signal.aborted) return;
      emit(value, turn, true);
      lastTurnUnsettled = status !== 'completed' || turn.pendingToolUseIds.size > 0 || value.queued_turn_count !== 0;
      turn.resolve({ status, sessionId: sessionId ?? null });
  }
  const buffer = new NativeLineBuffer();
  child.stdout.on('data', (chunk: Buffer) => {
    // An active turn may legitimately produce many bounded frames. Keep
    // parsing each frame instead of imposing a hidden whole-task output quota.
    buffer.push(chunk);
    let frame;
    while ((frame = buffer.next()) !== undefined) {
      if (frame.exceedsLimit('claude', 8 * 1024 * 1024)) {
        fail(runtimeError('LINE_LIMIT','Claude output line exceeded limit.'));
        return;
      }
      try {
        const value = JSON.parse(frame.text);
        // Solicited status frames are bounded individually, not counted as
        // unsolicited idle chatter. Never expose their raw configuration.
        if (!active && !mcpControls.owns(value) && !usageControls.owns(value)) {
          startupBytes += frame.bytes + 1;
          if (startupBytes > 1024 * 1024) { fail(new Error('Claude idle output budget exceeded.')); return; }
        }
        void receive(value).catch(() => fail(runtimeError('NATIVE_PROTOCOL_INVALID', 'Claude emitted malformed streaming output.')));
      } catch {
        fail(runtimeError('NATIVE_PROTOCOL_INVALID', 'Claude emitted malformed streaming output.'));
        return;
      }
    }
    if (buffer.exceedsLimit('claude', 8 * 1024 * 1024))
      fail(runtimeError('LINE_LIMIT','Claude output line exceeded limit.'));
  });
  const abortInitialization = () => {
    void close();
  };
  options.signal?.addEventListener('abort', abortInitialization, { once: true });
  try {
    if (options.signal?.aborted) throw new Error('Cancelled before Claude initialization.');
    options.progress?.('initializing_agent');
    const initializeHooks =
      options.swarm?.role === 'worker'
        ? {}
        : {
            PreToolUse: [
              {
                matcher: '^Agent$',
                hookCallbackIds: ['crossnode_subagent_policy'],
              },
            ],
          };
    send({
      type: 'control_request',
      request_id: initializeId,
      request: { subtype: 'initialize', hooks: initializeHooks, ...(supportsUserDialogs ? {supportedDialogKinds:[...CLAUDE_USER_DIALOG_KINDS]} : {}) },
    });
    await initialized;
    // Merely supporting /goal says nothing about whether this restored chat
    // has a goal. Never inject a clear command based on capabilities alone.
    // --resume is part of this process's launch request; the following input
    // continues that requested native context after the control handshake.
    if (resume) options.progress?.('restoring_session');
  } catch (error) {
    await close();
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', abortInitialization);
  }
  const runTurn = async (turnOptions: ClaudeRuntimePrompt, kind: Turn['kind']) => {
    if (startupFailure) throw startupFailure;
    if (closed || closing) throw runtimeError('NATIVE_RUNTIME_CLOSED', 'Claude runtime is closed.');
    if (!sessionId && child.initialSessionId) sessionId = child.initialSessionId;
    if (turnOptions.subagentPolicy !== undefined) syncSubagentPolicy(turnOptions.subagentPolicy);
    if (active || configuringTurn || mcpMaintenance || mcpControls.uncertain) throw runtimeError('NATIVE_MCP_RUNTIME_BUSY','Claude runtime already has an active turn, settings update or unresolved MCP maintenance.');
    if (
      turnOptions.mode !== undefined &&
      turnOptions.mode !== 'plan' &&
      turnOptions.mode !== 'default'
    )
      throw new Error('Claude session mode must be default or plan.');
    turnOptions.signal.throwIfAborted();
    const native = turnOptions.nativeControls ?? options.nativeControls;
    if (claudeUsesNativeControls(native))
      assertClaudeExecutionPermission(turnOptions.mode === 'plan' ? 'plan' : claudePermissionMode(native), executionUid);
    if (claudeUsesNativeControls(native) !== claudeUsesNativeControls(options.nativeControls))
      throw new Error('Changing native tool availability requires a resumed runtime with the selected controls.');
    if (turnOptions.nativeGoal !== undefined && (!supportsGoal || !turnOptions.nativeGoal.trim()))
      throw Object.assign(new Error('The installed Claude runtime does not advertise the native goal command.'),
        { code: 'SESSION_CONTROL_UNSUPPORTED' });
    turnOptions.emit({method:'crossnode/runtimeProgress',params:{phase:kind==='goal_clear'?'restoring_session':'validating_message',provider:'claude'}});
    const prompt = turnOptions.nativeGoal === undefined ? turnOptions.prompt : '/goal ' + turnOptions.nativeGoal;
    let input: Record<string, any>;
    try { input = JSON.parse(claudeImageMessage(prompt, turnOptions.images ?? [], imageLimitsForProvider('claude'))); }
    catch { throw runtimeError('NATIVE_IMAGE_INVALID', 'Claude image input did not pass local validation.'); }
    input.uuid = randomUUID();
    let resolve!: Turn['resolve'], reject!: Turn['reject'];
    const done = new Promise<ClaudeRuntimeResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    void done.catch(() => {});
    const turn: Turn = {
      id: input.uuid,
      acknowledged: false,
      submitted: false,
      terminal: false,
      kind,
      compactBoundary: false,
      goalCleared: false,
      interjections: new Map(),
      completedInputs: new Set(),
      toolUseIds: new Set(),
      nativeImageReadIds: new Set(),
      pendingToolUseIds: new Set(),
      failedResult: false,
      reports: new ClaudeBackgroundReports(),
      options: { ...turnOptions, prompt },
      outputImages: new OutputImageCollector({ cwd: options.cwd, sidecarDir: options.imageOutputDir ?? options.cwd, signal: turnOptions.signal,
        emit: (event) => emit(event, turn, true) }),
      resolve,
      reject,
    };
    active = turn;
    lastTurnUnsettled = true;
    dashboard?.beginTurn(sessionId);
    stderrBytes = 0;
    startupBytes = 0;
    const abort = () => {
      turn.reject(new Error('Claude turn was cancelled.'));
      void close();
    };
    turnOptions.signal.addEventListener('abort', abort, { once: true });
    try {
      const mode = turnOptions.mode === 'plan' ? 'plan' : claudePermissionMode(native);
      if (kind === 'prompt' && (mode !== permissionMode || !modeConfirmed)) {
        emit({method:'crossnode/runtimeProgress',params:{phase:'configuring_permissions',provider:'claude'}},turn);
        const permissionAck = new Promise<void>((resolve, reject) => {
          const id = 'crossnode-mode-' + randomUUID();
          // This is a local protocol acknowledgement, not a model execution limit.
          const timer = setTimeout(
            () => reject(runtimeError('NATIVE_PERMISSION_ACK_TIMEOUT', 'Claude permission mode acknowledgement timed out.')),
            15000,
          );
          timer.unref?.();
          pendingMode = { id, mode, timer, resolve, reject };
          send({
            type: 'control_request',
            request_id: id,
            request: { subtype: 'set_permission_mode', mode },
          });
        });
        turnOptions.startupTiming?.observe('permission', permissionAck);
        await permissionAck;
        turnOptions.signal.throwIfAborted();
      }
      if (kind === 'prompt') {
        const desiredModes = {
          fast_mode: native?.fast_mode,
          ultracode: options.swarm ? undefined : native?.ultracode,
          output_style: native?.output_style,
          advisor_model: native?.advisor_model,
        };
        const flagPatch: Record<string, unknown> = {};
        if (desiredModes.fast_mode !== appliedSessionModes.fast_mode)
          flagPatch.fastMode = desiredModes.fast_mode === undefined ? null : desiredModes.fast_mode;
        if (desiredModes.ultracode !== appliedSessionModes.ultracode)
          flagPatch.ultracode = desiredModes.ultracode === undefined ? null : desiredModes.ultracode;
        if (desiredModes.output_style !== appliedSessionModes.output_style)
          flagPatch.outputStyle = desiredModes.output_style === undefined ? null : desiredModes.output_style;
        if (desiredModes.advisor_model !== appliedSessionModes.advisor_model)
          flagPatch.advisorModel = desiredModes.advisor_model === undefined ? null : desiredModes.advisor_model;
        if (Object.keys(flagPatch).length > 0) {
          await new Promise<void>((resolve, reject) => {
            const id = 'crossnode-session-modes-' + randomUUID();
            const timer = setTimeout(
              () => reject(runtimeError('NATIVE_MODE_ACK_TIMEOUT', 'Claude session mode acknowledgement timed out.')),
              15000,
            );
            timer.unref?.();
            pendingSessionModes = { id, next: desiredModes, timer, resolve, reject };
            send({
              type: 'control_request',
              request_id: id,
              request: { subtype: 'apply_flag_settings', settings: flagPatch },
            });
          });
          turnOptions.signal.throwIfAborted();
        }
      }
      if (native) emit({ method: 'crossnode/nativeControlsApplied', params: {
        provider: 'claude', permission_mode: native.permission_mode === 'crossnode_read_only' ? 'crossnode_read_only' : permissionMode,
        compatibility: native.permission_mode === 'crossnode_read_only' ? true : undefined,
        goal: turnOptions.nativeGoal !== undefined ? 'native' : undefined,
        ...(appliedSessionModes.fast_mode !== undefined ? { fast_mode: appliedSessionModes.fast_mode } : {}),
        ...(appliedSessionModes.ultracode !== undefined ? { ultracode: appliedSessionModes.ultracode } : {}),
        ...(appliedSessionModes.output_style !== undefined ? { output_style: appliedSessionModes.output_style } : {}),
        ...(appliedSessionModes.advisor_model !== undefined ? { advisor_model: appliedSessionModes.advisor_model } : {}),
      } }, turn);
      emit(
        {
          method: 'crossnode/runtimeProgress',
          params: { phase: 'submitting_message', provider: 'claude' },
        },
        turn,
      );
      send(input, () => {turn.submitted = true;turnOptions.onSubmissionStarted?.();});
      if (turnOptions.nativeGoal !== undefined) goalNeedsClear = true;
      return await done;
    } catch (error) {
      await close();
      throw error;
    } finally {
      await turn.outputImages.finish(turnOptions.signal.aborted ? 'cancelled' : 'failed');
      turnOptions.signal.removeEventListener('abort', abort);
      clearTimeout(turn.dialogExit?.timer);
      for (const [id, dialog] of pendingUserDialogs) if (dialog.turn === turn) pendingUserDialogs.delete(id);
      if (active === turn) {
        for (const request of permissionRequests.values()) request.abort();
        permissionRequests.clear();
        active = undefined;
      }
    }
  };
  return {
    async readMetadata(selection={},signal) {
      if(closed||closing||active||configuringTurn||signal?.aborted||!sessionId)return;
      const id=sessionId,account=initializedAccount?structuredClone(initializedAccount):undefined;
      const title=selection.title?await readClaudeSessionTitle(id,options.cwd,environment,signal):undefined;
      if(closed||closing||active||configuringTurn||signal?.aborted||sessionId!==id)return;
      return {native_session_id:id,source:'resident_initialize',...(account?{account}:{}),...(title?{title}:{})};
    },
    async readUsage(signal) {
      return usageControls.read(signal);
    },
    async readMcpStatus(signal) {
      if (closed || closing) return unavailableMcpStatus(sessionId??null,'NATIVE_RUNTIME_CLOSED');
      const result = await mcpControls.read(signal);
      return mcpMaintenance ? {...result,reconnect_allowed:false,reason:'NATIVE_MCP_RUNTIME_BUSY'} : result;
    },
    async reconnectMcpServer(serverName,signal) {
      if (mcpMaintenance) return {status:'rejected',server_name:serverName,native_session_id:sessionId??null,reason:'NATIVE_MCP_RUNTIME_BUSY'};
      mcpMaintenance = true;
      try { return await mcpControls.reconnect(serverName,signal); }
      finally { mcpMaintenance = false; }
    },
    get interruptCapability() {
      return canInterrupt() ? {supported:true} : {supported:false,reason:'NATIVE_INTERRUPT_UNSUPPORTED'};
    },
    async interruptCurrent(signal) {
      const turn = active;
      const result = (status: ClaudeInterruptResult['status'], reason?: string): ClaudeInterruptResult =>
        ({status,reusable:false,sessionId:sessionId??null,cancelledMessageIds:[],...(reason?{reason}:{})});
      if (!turn || turn.terminal) return result('idle');
      if (turn.interrupt) return turn.interrupt.promise;
      if (scheduledWorkSeen) return result('unsupported','NATIVE_SCHEDULED_WORK');
      if (!canInterrupt() || (sdkInterrupt && turn.interjections.size > 0) || turn.kind !== 'prompt' || !turn.acknowledged || goalNeedsClear || configuringTurn)
        return result('unsupported','NATIVE_INTERRUPT_UNSUPPORTED');
      if (signal?.aborted || turn.options.signal.aborted || closed || closing) return result('unconfirmed','NATIVE_INTERRUPT_CANCELLED');
      let resolve!: (value: ClaudeInterruptResult) => void;
      const promise = new Promise<ClaudeInterruptResult>(done => { resolve = done; });
      let settled = false;
      const finish = (value: ClaudeInterruptResult) => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal?.removeEventListener('abort', cancel);
        if (!value.reusable) stop.failed = true;
        resolve(value);
      };
      const cancel = () => finish(result('unconfirmed','NATIVE_INTERRUPT_UNCONFIRMED'));
      const timer = setTimeout(cancel, options.interruptTimeoutMs ?? 8000);
      const stop: Interrupt = {id:'crossnode-interrupt-'+randomUUID(),promise,finish,acknowledged:false,
        idleObserved:false,currentCancelled:false,cancelled:new Set(),failed:false,settling:false};
      turn.interrupt = stop;
      signal?.addEventListener('abort',cancel,{once:true});
      for (const controller of permissionRequests.values()) controller.abort();
      permissionRequests.clear();
      send({type:'control_request',request_id:stop.id,request:{subtype:'interrupt',cancel_queued:true}});
      return promise;
    },
    async configureTurn(settings, signal) {
      if (closed || closing || active || configuringTurn || mcpMaintenance || mcpControls.uncertain) return false;
      configuringTurn = true;
      try {
        const inferenceChanged = liveSettings.hasInferenceChanges(settings);
        const accepted = await liveSettings.apply(settings, signal);
        // Switching models can reset auto permission mode in native Claude, and
        // changing effortLevel without an ultracode key turns ultracode off.
        // Force the next prompt turn to re-acknowledge permission and ultracode.
        if (accepted && inferenceChanged) {
          modeConfirmed = options.nativeControls === undefined;
          if (appliedSessionModes.ultracode) {
            appliedSessionModes = { ...appliedSessionModes, ultracode: false };
          }
        }
        if (accepted && settings.subagentPolicy !== undefined) {
          syncSubagentPolicy(settings.subagentPolicy);
        }
        return accepted && !closed && !closing && !active;
      } finally { configuringTurn = false; }
    },
    get alive() {
      return !closed && !closing;
    },
    get idleForRetirement() {
      return initializationAccepted && !mcpBlocked() && !mcpMaintenance && !mcpControls.uncertain &&
        !mcpControls.pending && !usageControls.pending && !stopRequests.size && !pendingUserDialogs.size && !urlCompletions.pending;
    },
    get sessionId() {
      return sessionId ?? child.initialSessionId;
    },
    get interjectionCapability() {
      return canInterject() && !active?.interrupt && !active?.dialogExit ? {supported:true} : {supported:false,reason:'NATIVE_STEERING_UNSUPPORTED'};
    },
    async stopSubagent(nativeId, signal, expectedAttemptId) {
      signal?.throwIfAborted();
      const task = subagents.get(nativeId);
      if (!active || active.terminal || !task?.stopId || !task.can_stop)
        throw runtimeError('SUBAGENT_STOP_UNSUPPORTED', 'This subagent has no active native stop control.');
      if (expectedAttemptId && task.attempt_id && task.attempt_id !== expectedAttemptId)
        throw runtimeError('ATTEMPT_MISMATCH', 'This subagent has moved to a different run.');
      await new Promise<void>((resolve, reject) => {
        const id = 'crossnode-stop-' + randomUUID();
        const cancel = () => { stopRequests.delete(id); cleanup(); reject(runtimeError('CANCELLED', 'Subagent stop was interrupted.')); };
        const timer = setTimeout(() => { stopRequests.delete(id); cleanup(); reject(runtimeError('SUBAGENT_STOP_UNCONFIRMED', 'Claude did not confirm the stop request.')); }, 15000);
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
        stopRequests.set(id, { resolve, reject, cleanup });
        signal?.addEventListener('abort', cancel, {once: true});
        send({ type: 'control_request', request_id: id, request: { subtype: 'stop_task', task_id: task.stopId } });
      });
    },
    async interject(input) {
      const prior=interjections.get(input.id);
      if(prior) return prior.text===input.text ? prior.result : rejectedInterjection('IDEMPOTENCY_CONFLICT');
      if(input.signal.aborted) return rejectedInterjection('CANCELLED');
      if(!input.id || !input.text.trim() || input.text.length>100000) return rejectedInterjection('INVALID_INPUT');
      const turn=active;
      if(closed || closing || !turn || turn.terminal || turn.interrupt || turn.dialogExit) return rejectedInterjection('NO_ACTIVE_TURN');
      if(turn.kind!=='prompt') return rejectedInterjection('CONTROL_IN_PROGRESS');
      if(!canInterject()) return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED');
      if(!turn.acknowledged || !sessionId) return rejectedInterjection('TURN_NOT_READY');
      if(turn.interjections.size>=63 || interjections.size>=256) return rejectedInterjection('INTERJECTION_LIMIT');
      const nativeId=randomUUID();
      let resolve!: (value:NativeInterjectionResult)=>void;
      const result=new Promise<NativeInterjectionResult>(done=>{resolve=done;});
      let settled=false;
      const finish=(value:NativeInterjectionResult)=>{
        if(settled)return;settled=true;clearTimeout(timer);input.signal.removeEventListener('abort',cancel);resolve(value);
      };
      const cancel=()=>{finish({status:'unknown',delivery:'native_queue',native_message_id:nativeId,reason:'NATIVE_RECEIPT_UNCONFIRMED'});fail(new Error('Claude interjection acknowledgement was cancelled.'));};
      const timer=setTimeout(()=>{finish({status:'unknown',delivery:'native_queue',native_message_id:nativeId,reason:'NATIVE_RECEIPT_UNCONFIRMED'});fail(new Error('Claude interjection acknowledgement timed out.'));},15000);
      const item:Interjection={nativeId,text:input.text,result,settle:finish};
      interjections.set(input.id,item);turn.interjections.set(nativeId,item);
      input.signal.addEventListener('abort',cancel,{once:true});
      // One owned execution retains its grant until every sent UUID has a correlated result.
      // Native priority determines whether this folds into the turn or follows it.
      send({type:'user',uuid:nativeId,session_id:sessionId,parent_tool_use_id:null,priority:'now',message:{role:'user',content:[{type:'text',text:input.text}]}});
      if(input.signal.aborted)cancel();
      return result;
    },
    get capabilities() {
      return { compact: supportsCompact, plan: true, goal: supportsGoal };
    },
    get modelCatalog() {
      return !closed && !closing && initializedModels ? structuredClone(initializedModels) : undefined;
    },
    close,
    async refreshContext() {
      if (closed || closing) return undefined;
      return dashboard?.refreshContext(send);
    },
    seedContextWindow(windowTokens: number, model?: string) {
      if (!closed && !closing) dashboard?.seedContextWindow(windowTokens, model);
    },
    async prompt(turnOptions) {
      if (turnOptions.nativeGoal === undefined && goalNeedsClear) {
        const cleared = await runTurn({ ...turnOptions, prompt: '/goal clear', images: undefined }, 'goal_clear');
        if (cleared.status !== 'completed') {
          await close();
          throw Object.assign(new Error('Claude did not confirm that the previous native goal was cleared.'),
            {code:'NATIVE_GOAL_CLEAR_UNCONFIRMED'});
        }
      }
      return runTurn(turnOptions, 'prompt');
    },
    async control(controlOptions) {
      if (controlOptions.action !== 'compact' || !supportsCompact)
        throw Object.assign(
          new Error('The installed Claude runtime does not advertise native context compaction.'),
          { code: 'SESSION_CONTROL_UNSUPPORTED' },
        );
      const instructions = controlOptions.instructions?.trim();
      if (instructions && (instructions.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(instructions)))
        throw runtimeError('INVALID_INPUT', 'Compact instructions must be 4,000 characters or fewer without control characters.');
      // Claude's native, non-interactive local command uses the input stream.
      // A successful model result alone is not proof that compaction happened.
      return runTurn({ ...controlOptions, prompt: instructions ? '/compact ' + instructions : '/compact' }, 'compact');
    },
  };
}

const CLAUDE_NATIVE_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_CLAUDE_USER_INLINE_BASE64_CHARS = 1_450_000;
const MAX_CLAUDE_INLINE_IMAGE_RECEIPT_BYTES = 1_650_000;

export function isClaudeNativeImageReadTool(name: unknown, rawInput: unknown): boolean {
  if (name !== 'Read' && name !== 'view_image') return false;
  let input = rawInput;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { return false; }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const record = input as Record<string, unknown>;
  const filePath = record.file_path ?? record.path;
  return (
    typeof filePath === 'string' &&
    filePath.length > 0 &&
    filePath.length <= 4096 &&
    !filePath.includes('\0') &&
    !/^(?:https?:|data:|file:|blob:)/i.test(filePath) &&
    /\.(png|jpe?g|webp)$/i.test(filePath)
  );
}

function normalizeClaudeInlineImage(mime: unknown, rawBase64: unknown): { mime_type: string; content_base64: string } | undefined {
  if (typeof mime !== 'string' || typeof rawBase64 !== 'string') return;
  const normalizedMime = mime.trim().toLowerCase();
  if (!CLAUDE_NATIVE_INLINE_IMAGE_MIMES.has(normalizedMime)) return;
  const cleanBase64 = rawBase64.replace(/\s+/g, '');
  if (!cleanBase64 || cleanBase64.length > MAX_CLAUDE_USER_INLINE_BASE64_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanBase64)) return;
  return { mime_type: normalizedMime, content_base64: cleanBase64 };
}

function extractClaudeBlockInlineImage(
  resultBlock: Record<string, any>,
  singleEnvelopeToolUseResult: unknown,
): { mime_type: string; content_base64: string } | undefined {
  const blocks = Array.isArray(resultBlock.content) ? resultBlock.content : [];
  let blockMime: string | undefined;
  for (const entry of blocks) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'image' && entry.source && typeof entry.source === 'object' && entry.source.type === 'base64') {
      if (!blockMime && typeof entry.source.media_type === 'string') blockMime = entry.source.media_type;
      const fromBlock = normalizeClaudeInlineImage(entry.source.media_type, entry.source.data);
      if (fromBlock) return fromBlock;
    }
  }
  if (singleEnvelopeToolUseResult && typeof singleEnvelopeToolUseResult === 'object') {
    const res = singleEnvelopeToolUseResult as Record<string, unknown>;
    if (res.type === 'image' && res.file && typeof res.file === 'object') {
      const file = res.file as Record<string, unknown>;
      return normalizeClaudeInlineImage(file.type ?? blockMime, file.base64);
    }
  }
  return undefined;
}

/**
 * Preserve bounded raster bytes per native Read/view_image tool_result across sanitizeToolEvent
 * (including parallel Read calls and screenshots > 750 KB) while staying safely below the
 * coordinator's 2 MiB JSON frame budget.
 */
export function buildClaudeUserToolReceipt(
  value: Record<string, any>,
  results: Array<Record<string, any>>,
  nativeImageReadIds: ReadonlySet<string>,
): Record<string, any> {
  const singleResult = results.length === 1;
  let usedBase64Chars = 0;
  let hasInlineImage = false;
  const enrichedResults = results.map((block) => {
    if (block.is_error === true || !nativeImageReadIds.has(block.tool_use_id)) return block;
    const inline = extractClaudeBlockInlineImage(block, singleResult ? value.tool_use_result : undefined);
    if (!inline || usedBase64Chars + inline.content_base64.length > MAX_CLAUDE_USER_INLINE_BASE64_CHARS) return block;
    usedBase64Chars += inline.content_base64.length;
    hasInlineImage = true;
    return { ...block, crossnode_inline_image: inline };
  });

  let cleanedValue = value;
  if (
    hasInlineImage &&
    value.tool_use_result &&
    typeof value.tool_use_result === 'object' &&
    value.tool_use_result.file &&
    typeof value.tool_use_result.file === 'object' &&
    'base64' in value.tool_use_result.file
  ) {
    const { base64: _omitted, ...restFile } = value.tool_use_result.file;
    cleanedValue = { ...value, tool_use_result: { ...value.tool_use_result, file: restFile } };
  }

  const receipt: Record<string, any> = sanitizeToolEvent({
    ...cleanedValue,
    message: { ...value.message, content: enrichedResults },
  });

  const maxBytes = hasInlineImage ? MAX_CLAUDE_INLINE_IMAGE_RECEIPT_BYTES : 1024 * 1024;
  if (Buffer.byteLength(JSON.stringify(receipt)) <= maxBytes) return receipt;

  // Native tool output can exceed the frame budget; preserve lifecycle and any bounded inline image if it fits.
  const truncatedWithInline: Record<string, any> = {
    type: 'user',
    uuid: value.uuid,
    session_id: value.session_id,
    parent_tool_use_id: value.parent_tool_use_id,
    detail_truncated: true,
    message: {
      role: 'user',
      content: enrichedResults.map((block: Record<string, any>) => ({
        type: 'tool_result',
        tool_use_id: block.tool_use_id,
        ...(typeof block.is_error === 'boolean' ? { is_error: block.is_error } : {}),
        ...(block.crossnode_inline_image ? { crossnode_inline_image: block.crossnode_inline_image } : {}),
        content: [],
        detail_truncated: true,
      })),
    },
  };
  if (hasInlineImage && Buffer.byteLength(JSON.stringify(truncatedWithInline)) <= MAX_CLAUDE_INLINE_IMAGE_RECEIPT_BYTES) {
    return truncatedWithInline;
  }
  return {
    type: 'user',
    uuid: value.uuid,
    session_id: value.session_id,
    parent_tool_use_id: value.parent_tool_use_id,
    detail_truncated: true,
    message: {
      role: 'user',
      content: results.map((block: Record<string, any>) => ({
        type: 'tool_result',
        tool_use_id: block.tool_use_id,
        ...(typeof block.is_error === 'boolean' ? { is_error: block.is_error } : {}),
        content: [],
        detail_truncated: true,
      })),
    },
  };
}
