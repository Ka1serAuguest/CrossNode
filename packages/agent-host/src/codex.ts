import { spawn } from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {samePlatformPath} from './windows-control-platform.ts';
import { contextPolicy } from '../../contracts/src/context-policy.ts';
import type { StartupTiming } from './startup-timing.ts';
import { NativeLineBuffer } from './native-line-buffer.ts';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
import { toolNames, toolSchemas, agentToolSchemas, publicError, CrossnodeError } from '../../contracts/src/index.ts';
import { formatNativeToolRedirectMessage } from './native-tool-redirects.ts';
import type { ToolName } from '../../contracts/src/index.ts';
import type { BridgeClient } from '../../mcp-bridge/src/client.ts';
import { sanitizeToolEvent, toolCodexResult, mediaToolDescriptions } from '../../mcp-bridge/src/content.ts';
import { imageLimitsForProvider, validateNativeImageInputs } from './image-input.ts';
import { OutputImageCollector } from './output-images.ts';
import type { AgentImageInput } from './image-input.ts';
import type { NativeConfig, SubagentPolicy } from './profile.ts';
import type { NativeControls, NativeApprovalHandler } from './native-controls.ts';
import {prepareCodexPermissionsApproval, denyCodexPermissionsApproval} from './codex-permission-approval.ts';
import { normalizeNativeQuestions, nativeAnswerValues, type NativeUserInputHandler } from './native-user-input.ts';
import type { NativeElicitationHandler } from './native-elicitation.ts';
import { normalizeCodexElicitation, codexElicitationResponse } from './codex-elicitation.ts';
import { hasCrossnodePromptContext, nativeTitleEvent } from './native-title.ts';
import { codexTitleArguments, codexTitleInstruction, codexTitleTool } from './codex-title-tool.ts';
import { CodexTitleCommentary } from './codex-title-commentary.ts';
import type { CodexNativeMetadata } from './native-metadata.ts';
import { ProviderSubagents } from './provider-subagents.ts';
import type { SeededSubagent } from '../../contracts/src/native-subagents.ts';
import { toolCatalogVersion } from './tool-catalog-version.ts';
import { CodexDashboardCollector } from './dashboard-codex.ts';
import { codexModels, isCodexFastTier, type ModelCatalog } from './model-catalog.ts';
import { codexConfigurationEvidence, type CodexConfigurationEvidence } from './codex-config-scope.ts';
import { CodexMcpControl } from './codex-mcp-control.ts';
import { CodexMcpOAuth } from './codex-mcp-oauth.ts';
import { codexNativeTurnError } from './codex-native-error.ts';
import {CodexGoalExecution} from './codex-goal.ts';
import {terminateOwned} from './owned-process.ts';
import {codexPermissionPlan,codexPermissionThreadParams,codexPermissionTurnParams,confirmCodexPermissions,
  matchesCodexPermissions,readCodexPermissionDefault,type CodexPermissionConfirmation,type CodexPermissionPlan} from './codex-native-permissions.ts';
import type {CodexNativeGoalResult} from '../../contracts/src/codex-native-goal.ts';
import type {NativeMcpOAuthResult} from '../../contracts/src/native-mcp-oauth.ts';
import type { NativeMcpStatusResult, NativeMcpReloadResult } from '../../contracts/src/native-mcp.ts';
import { CodexAccountReader, unavailableCodexAccount, type CodexAccount } from './codex-account.ts';
import { readCodexPermissionProfiles, type CodexPermissionProfiles } from './codex-permission-profiles.ts';
import type { DashboardUpdate } from '../../contracts/src/dashboard.ts';
import {
  nativeForkSchema,
  forkUnavailable,
  promptSha256,
  type NativeForkSpec,
} from './native-fork.ts';
import {
  awaitInterjectionReceipt,
  rejectedInterjection,
  type NativeInterjectionInput,
  type NativeInterjectionResult,
  type NativeInterjectionCapability,
} from './native-interjection.ts';
import {
  assertCodexForkSupport,
  codexThreadToolSupport,
  type CodexThreadToolSupport,
} from './codex-fork.ts';
import { readCodexAppServerSchema } from './codex-schema.ts';
import {
  codexSessionCapabilities,
  codexControlUnavailable,
  codexThreadListAncestorSupport,
  type CodexSessionCapabilities,
} from './codex-session-controls.ts';
import {
  nativeCodexArguments,
  inspectNativeConfiguration,
  assertNamedCodexConfigurationSupport,
} from './native-config.ts';
import {
  assertCodexMultiAgentDisabled,
  codexSwarmConfigOverrides,
  SWARM_UNATTENDED_DENY_MESSAGE,
  type SwarmRuntimeControls,
} from './swarm-controls.ts';

export const codexOverrides = {
  'features.shell_tool': false,
  'features.apps': false,
  'features.hooks': false,
  'features.multi_agent': false,
  'features.remote_plugin': false,
  'features.memories': false,
  web_search: 'disabled',
};
export {codexNativePermissions,confirmCodexNativePermissions} from './codex-native-permissions.ts';
export function codexDynamicTools(options?: { swarm?: SwarmRuntimeControls }) {
  const projectTools = toolNames
    .filter(name => name !== 'ask_user_questions' || options?.swarm?.role !== 'worker')
    .filter((name) => !['agent_native_approval', 'agent_user_input', 'agent_user_input_cancel'].includes(name))
    .map((name) => ({
      type: 'function',
      name: 'crossnode_' + name,
      description: mediaToolDescriptions[name] ??
        'Execute ' +
        name +
        ' on the authorized Crossnode workspace. Preserve hashes and idempotency keys.',
      inputSchema: z.toJSONSchema(agentToolSchemas[name]),
      deferLoading: false,
    }));
  return [...projectTools, codexTitleTool];
}
function codexThreadTitle(name: unknown, nativeId: unknown) {
  if (typeof nativeId !== 'string' || !nativeId || hasCrossnodePromptContext(name)) return null;
  return nativeTitleEvent(name, nativeId);
}

export function normalizeCodexEvent(message: Record<string, any>) {
  // Confirmed by the generated app-server ThreadNameUpdatedNotification schema.
  if (message.method === 'thread/name/updated') {
    const title = codexThreadTitle(message.params?.threadName, message.params?.threadId);
    if (title) return title;
  }
  if (message.method === 'thread/started')
    return { kind: 'session.started', native_session_id: message.params?.thread?.id ?? null };
  if (message.method === 'turn/completed') {
    const error=codexNativeTurnError(message);
    return {
      kind: 'turn.finished',
      status:
        message.params?.turn?.status === 'completed'
          ? 'completed'
          : message.params?.turn?.status === 'interrupted'
            ? 'cancelled'
            : 'failed',
      native_session_id: message.params?.threadId ?? null,
      ...(error?{error}:{}),
    };
  }
  if (message.method === 'item/agentMessage/delta')
    return { kind: 'message.delta', text: message.params?.delta ?? '' };
  if (message.method === 'item/tool/call')
    return { kind: 'tool.requested', tool: message.params?.tool ?? null };
  return { kind: 'native.event', native_type: message.method ?? 'response' };
}

function codexServiceTier(fastMode: boolean | undefined): string | undefined {
  if (fastMode === undefined) return undefined;
  return fastMode ? 'priority' : 'default';
}

function matchesCodexServiceTier(requested: string, reported: unknown): boolean {
  return reported === requested ||
    (requested === 'default' && reported === null) ||
    (isCodexFastTier(requested) && isCodexFastTier(reported));
}

export interface CodexRuntimeOptions {
  /** Launch preference only. Omit to keep the CLI's own configuration. */
  respectSystemProxy?: boolean;
  startupTiming?: StartupTiming;
  /** The persistent worker needs one configuration baseline before its first input. */
  onResumeConfiguration?: (reading: Promise<CodexConfigurationEvidence | undefined>) => void;
  onIdleTitle?: (title: string, nativeSessionId: string) => boolean;
  onThreadStandby?: (kind:'fresh'|'resume'|'cold')=>void;
  onUnsafeStandby?: () => void;
  /** Safe invalidation signal, including while no conversation turn is active. */
  accountChanged?: () => void;
  mcpOAuthChanged?:(id:string,result:NativeMcpOAuthResult)=>void;
  nativeControls?: NativeControls;
  swarm?: SwarmRuntimeControls;
  nativeApproval?: NativeApprovalHandler;
  nativeUserInput?: NativeUserInputHandler;
  nativeElicitation?: NativeElicitationHandler;
  initialMode?: 'default' | 'plan';
  executable: string;
  executableArgs?: string[];
  cwd: string;
  /** Coordinator-owned runtime directory where output image sidecars are staged. */
  imageOutputDir?: string;
  model?: string;
  reasoningEffort?: string;
  subagentPolicy?: SubagentPolicy;
  webSearch?: 'disabled' | 'cached' | 'live';
  env?: NodeJS.ProcessEnv;
  nativeConfig?: NativeConfig;
  resume?: string;
  fork?: NativeForkSpec;
  knownSubagents?: SeededSubagent[];
  bridge?: BridgeClient;
  signal?: AbortSignal;
  stderr?: (chunk: Buffer) => void;
  probeOnly?: boolean;
  /** Coordinator-owned lifecycle facts; never inferred from assistant text. */
  progress?: (phase: 'starting_cli' | 'initializing_agent' | 'restoring_session') => void;
  /** Numerical telemetry, independent of active turn output and model context. */
  dashboard?: (update: DashboardUpdate) => void;
  /** Grace for a matching native interrupted terminal before owned-close fallback. */
  interruptTimeoutMs?: number;
}

export interface CodexRuntimePrompt {
  startupTiming?: StartupTiming;
  requestThreadTitle?: boolean;
  nativeControls?: NativeControls;
  nativeApproval?: NativeApprovalHandler;
  nativeUserInput?: NativeUserInputHandler;
  nativeElicitation?: NativeElicitationHandler;
  nativeGoal?: string;
  nativeGoalId?:string;
  nativeGoalAction?:'resume';
  nativeInputId?:string;
  prompt: string;
  mode?: 'default' | 'plan';
  images?: AgentImageInput[];
  signal: AbortSignal;
  emit: (message: Record<string, any>) => void;
  bridge?: BridgeClient;
  onSubmissionStarted?: () => void;
}

export interface CodexInterruptResult {
  status: 'stopped' | 'unconfirmed' | 'unsupported' | 'idle';
  reusable: boolean;
  sessionId: string | null;
  cancelledMessageIds: string[];
  reason?: string;
}
export interface CodexTurnResult {
  status: string; sessionId: string | null; reusable?: boolean;
  codex_interrupt_receipt?: {native_turn_id:string;interrupted:true};
  native_goal_result?:CodexNativeGoalResult;
}

export interface CodexRuntimeControl {
  action: 'compact';
  signal: AbortSignal;
  emit: (message: Record<string, any>) => void;
}

export interface CodexRuntime {
  readonly alive: boolean;
  readonly sessionId: string | undefined;
  readonly interjectionCapability: NativeInterjectionCapability;
  readonly modelCatalog: ModelCatalog | undefined;
  readModelCatalog(signal?: AbortSignal): Promise<ModelCatalog | undefined>;
  readMetadata(selection?: {title?: boolean}, signal?: AbortSignal): Promise<CodexNativeMetadata | undefined>;
  readConfigurationState(signal?: AbortSignal, timing?: StartupTiming): Promise<CodexConfigurationEvidence | undefined>;
  readMcpStatus(signal?:AbortSignal):Promise<NativeMcpStatusResult>;
  reloadMcpServers(signal?:AbortSignal):Promise<NativeMcpReloadResult>;
  startMcpOAuth(id:string,serverName:string,signal?:AbortSignal):Promise<NativeMcpOAuthResult>;
  readAccount(signal?:AbortSignal):Promise<CodexAccount>;
  readPermissionProfiles(signal?:AbortSignal):Promise<CodexPermissionProfiles>;
  /** Confirms idle thread settings; it does not submit a model turn. */
  configureTurn(settings: {model?:string;reasoningEffort?:string;subagentPolicy?:SubagentPolicy}, signal: AbortSignal): Promise<boolean>;
  interject(input: NativeInterjectionInput): Promise<NativeInterjectionResult>;
  stopSubagent(nativeId: string, signal?: AbortSignal, expectedAttemptId?: string): Promise<void>;
  interruptCurrent(signal?:AbortSignal): Promise<CodexInterruptResult>;
  controlGoal(action:'pause'|'clear',signal?:AbortSignal,interrupt?:boolean):Promise<void>;
  prompt(options: CodexRuntimePrompt): Promise<CodexTurnResult>;
  control(options: CodexRuntimeControl): Promise<CodexTurnResult>;
  capabilities(): Promise<CodexSessionCapabilities>;
  close(): Promise<void>;
}

export type PreparedCodexRuntime = {
  readonly alive: boolean;
  readonly sessionId: undefined;
  beginThread?(target:{kind:'fresh'}|{kind:'resume';thread_id:string}):void;
  activateSession(options: CodexRuntimeOptions): Promise<CodexRuntime>;
  close(): Promise<void>;
};

function codexConfigOverrides(options: CodexRuntimeOptions): Record<string, unknown> {
  const overrides: Record<string, unknown> = options.nativeControls
    ? options.webSearch === undefined
      ? {}
      : { web_search: options.webSearch }
    : { ...codexOverrides, web_search: options.webSearch ?? 'disabled' };
  // Older app servers gate the native question tool in Default mode behind this
  // feature; it does not change collaboration mode or execution permissions.
  overrides['features.default_mode_request_user_input'] = true;
  Object.assign(overrides, codexSwarmConfigOverrides(options.swarm));
  if (options.subagentPolicy === 'off') {
    overrides['features.multi_agent'] = false;
  }
  return overrides;
}

export function codexDeveloperInstructions(options: {
  nativeControls?: NativeControls;
  swarm?: SwarmRuntimeControls;
}): string {
  return (
    (options.nativeControls
      ? 'Native tools operate on the Agent host; Crossnode tools operate on the execution node from workspace_info (which may be a different machine). When agent_cwd_is_workspace is false, this process cwd is an isolated runtime directory: always use Crossnode tools (files_list, files_search, files_read, changes_apply, commands_exec) for the project instead of searching the Agent host, and verify workspace contents with files_list/files_search rather than inferring them from user screenshots. '
      : 'All project files and commands belong to the Crossnode execution node. Use Crossnode tools exclusively for project work. ') +
    (options.swarm?.unattended
      ? 'You run unattended: do not wait for the user; report blockers or questions to your Swarm coordinator with swarm_post. '
      : 'Use request_user_input for choices or typed answers. ') +
    contextPolicy
  );
}

/** One app-server and native thread; execution grants and output belong to individual turns. */
export async function createCodexRuntime(options: CodexRuntimeOptions): Promise<CodexRuntime> {
  return createRuntime(options, false);
}

/** Prewarm an initialized Codex app-server process without creating a native thread on disk. */
export async function prepareCodexRuntime(
  options: CodexRuntimeOptions,
): Promise<PreparedCodexRuntime> {
  return bootCodexRuntime(options, { singleTurn: false, prewarmSchema: true });
}

async function createRuntime(
  options: CodexRuntimeOptions,
  singleTurn: boolean,
): Promise<CodexRuntime> {
  options.signal?.throwIfAborted();
  if (options.fork && options.resume)
    forkUnavailable('A fork cannot also resume the source thread.');
  if (options.fork && !nativeForkSchema.parse(options.fork).before_turn_id) forkUnavailable();
  const prepared = await bootCodexRuntime(options, {
    singleTurn,
    prewarmSchema: Boolean(options.resume || options.fork),
  });
  return prepared.activateSession(options);
}

async function bootCodexRuntime(
  initialOptions: CodexRuntimeOptions,
  boot: { singleTurn: boolean; prewarmSchema: boolean },
): Promise<PreparedCodexRuntime> {
  const { singleTurn, prewarmSchema } = boot;
  let options = initialOptions;
  const spawnedExecutable = options.executable;
  const spawnedExecutableArgs = options.executableArgs;
  const bootCwd = options.cwd;
  options.signal?.throwIfAborted();
  let environment = options.env ?? { ...process.env };
  if (options.nativeConfig) {
    const configuration = await inspectNativeConfiguration(
      'codex',
      options.nativeConfig,
      environment,
      true,
    );
    environment = { ...environment, CODEX_HOME: configuration.reference! };
    if (options.nativeConfig.kind === 'codex' && options.nativeConfig.profile)
      await assertNamedCodexConfigurationSupport(
        spawnedExecutable,
        spawnedExecutableArgs ?? [],
        environment,
      );
  }
  options.signal?.throwIfAborted();
  const args = [
    ...(spawnedExecutableArgs ?? []),
    ...nativeCodexArguments(options.nativeConfig),
    'app-server',
    '--listen',
    'stdio://',
  ];
  let initialPermissions = codexPermissionPlan(options.nativeControls, options.initialMode);
  if (options.respectSystemProxy) args.push('-c', 'features.respect_system_proxy=true');
  const overrides = codexConfigOverrides(options);
  for (const [name, value] of Object.entries(overrides))
    args.push('-c', name + '=' + JSON.stringify(value));
  options.progress?.('starting_cli');
  if (prewarmSchema) {
    void readCodexAppServerSchema({
      executable: spawnedExecutable,
      executableArgs: spawnedExecutableArgs,
      cwd: bootCwd,
      env: environment,
    }).catch(() => {});
  }
  const jobHelper=process.platform==='win32'?[
    fileURLToPath(new URL('../../../dist/native/crossnode-agent-process.exe',import.meta.url)),
    fileURLToPath(new URL('../native/crossnode-agent-process.exe',import.meta.url)),
  ].find(candidate=>existsSync(candidate)):undefined;
  const child = spawn(jobHelper??spawnedExecutable, jobHelper?['--stdio-agent',spawnedExecutable,...args]:args, {
    cwd: bootCwd,
    env: environment,
    shell: false,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  const codexConfigErrorPattern =
    /(?:\bconfig\.toml\b|\bservice_tier\b|error loading configuration|failed to (?:load|parse|read) (?:codex )?config(?:uration)?|invalid config(?:uration)?)/i;
  let initializing = true;
  let startupStderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    if (initializing && startupStderr.length < 4096)
      startupStderr += chunk.toString('utf8').slice(0, 4096 - startupStderr.length);
    try { options.stderr?.(chunk); }
    catch { failRuntime(new Error('Codex stderr consumer failed.')); }
  });
  const pending = new Map<
    number,
    {
      resolve(value: any): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
      method: string;
    }
  >();
  let sequence = 0,
    threadId: string | undefined,
    closed = false,
    closing: Promise<void> | undefined;
  let threadHasName = false;
  let effectiveModel = options.model;
  let confirmedPermissions:CodexPermissionConfirmation|undefined;
  let permissionBaseline:CodexPermissionConfirmation|undefined;
  let permissionPlan=initialPermissions;
  let permissionChange:{plan:CodexPermissionPlan;observed:boolean;notify:()=>void}|undefined;
  let permissionProbe=false;
  let parked=false, unsolicited=false;
  let effectiveReasoningEffort = options.reasoningEffort;
  let effectiveServiceTier: string | null | undefined;
  let configuredServiceTier = 'default';
  let previousFastMode = options.nativeControls?.fast_mode;
  let defaultModel: string | undefined;
  let defaultReasoningEffort: string | null = null;
  let currentMode: 'default' | 'plan' = options.initialMode ?? 'default';
  let modeConfirmed=false;
  let inferenceConfirmed = false;
  let catalog: ModelCatalog | undefined;
  let catalogReading: Promise<ModelCatalog | undefined> | undefined;
  let settingsChange: {model:string;effort:string|null;mode:'default'|'plan';serviceTier?:string;observed:boolean;notify:()=>void} | undefined;
  let configuring = false;
  let configurationReading: Promise<CodexConfigurationEvidence | undefined> | undefined;
  let configurationRead: Promise<Record<string,any>> | undefined;
  let startupConfigRead: { cwd: string; value: Record<string, any> } | undefined;
  let refreshThreadTools = true;
  let developerInstructions = codexDeveloperInstructions({
    nativeControls: options.nativeControls,
    swarm: options.swarm,
  });
  const capabilities = (signal?: AbortSignal) =>
    codexSessionCapabilities({
      ...options,
      executable: spawnedExecutable,
      executableArgs: spawnedExecutableArgs,
      env: environment,
      signal,
    });
  let modePresets: Promise<Record<string, any>[]> | undefined;
  const collaborationPresets = () =>
    (modePresets ??= rpc('collaborationMode/list', {}, 8000).then((result) =>
      Array.isArray(result.data) ? result.data : [],
    ));
  let startupEvents: Record<string, any>[] = [],
    startupBytes = 0;
  interface Turn {
    naming?: 'tool' | CodexTitleCommentary;
    titleAttempted?: boolean;
    goal?:CodexGoalExecution;
    goalBuffered?:Record<string,any>[];
    id?: string;
    ready: Promise<void>;
    markReady(): void;
    terminal: boolean;
    control?: 'compact';
    compacted?: boolean;
    pendingCompletion?: Record<string, any>;
    options: CodexRuntimePrompt;
    bridge?: BridgeClient;
    imageBytes: number;
    outputImages: OutputImageCollector;
    interactions: AbortController;
    pendingRequests: number;
    steered: boolean;
    interrupt?: {
      promise: Promise<CodexInterruptResult>;
      finish(value:CodexInterruptResult):void;
      acknowledged:boolean;
      completed?:Record<string,any>;
      settling?:boolean;
      failed?:boolean;
    };
    resolve(value: CodexTurnResult): void;
    reject(error: Error): void;
  }
  let active: Turn | undefined;
  const subagents = new ProviderSubagents('codex', () => threadId, event => { if (active) emit(event, active); });
  const ownsRequest = (params: Record<string, any>, turn: Turn) =>
    params.threadId === threadId
      ? params.turnId === turn.id || (singleTurn && params.turnId === undefined)
      : subagents.matchesTurn(params.threadId, params.turnId);
  const emitScoped = (message: Record<string, any>, turn: Turn | undefined) => {
    if (subagents.get(message.params?.threadId)) subagents.record(message.params.threadId, message);
    else emit(message, turn);
  };
  const inputRequests = new Map<string, AbortController>();
  const cancelInputRequests = () => {
    for (const request of inputRequests.values()) request.abort();
    inputRequests.clear();
  };
  let steeringUnsupported = false;
  let goalActive = false;
  const interjections = new Map<
    string,
    { text: string; result: Promise<NativeInterjectionResult> }
  >();
  const send = (value: unknown) => {
    if (!closed && !child.stdin.destroyed && !child.stdin.writableEnded)
      child.stdin.write(JSON.stringify(value) + '\n');
  };
  const rejectPending = (error: Error) => {
    cancelInputRequests();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  const rpc = (method: string, params: unknown, timeoutMs = 60000) =>
    new Promise<any>((resolve, reject) => {
      if (closed || closing) {
        reject(new Error('Codex runtime is closed.'));
        return;
      }
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Codex RPC timeout: ' + method));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      send({ id, method, params });
    });
  // A read's caller can abandon its wait without closing the resident server
  // or cancelling the same read for another catalogue consumer.
  const observe = <T>(task:Promise<T>, signal?:AbortSignal):Promise<T> => {
    if(!signal)return task;
    return new Promise<T>((resolve,reject)=>{
      const abort=()=>reject(signal.reason ?? new Error('Codex observation cancelled.'));
      signal.addEventListener('abort',abort,{once:true});
      if(signal.aborted)abort();
      void task.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
    });
  };
  const readConfiguration = ():Promise<Record<string,any>> => {
    if(configurationRead)return configurationRead;
    const task=rpc('config/read',{includeLayers:true,cwd:options.cwd},8000);
    configurationRead=task;
    void task.finally(()=>{if(configurationRead===task)configurationRead=undefined;}).catch(()=>{});
    return task;
  };
  // The global picker represents the profile's configuration, not this
  // conversation's sticky turn overrides.
  const catalogueSnapshot = ():ModelCatalog|undefined => catalog ? structuredClone(catalog) : undefined;
  const readModelCatalog = async(signal?:AbortSignal):Promise<ModelCatalog|undefined> => {
    signal?.throwIfAborted();
    if(closed||closing)return;
    if(!catalogReading) {
      const task=(async()=>{
        try {
          const configuration=await readConfiguration();
          const rows:unknown[]=[], cursors=new Set<string>();let cursor:string|undefined;
          for(;;){
            const page=await rpc('model/list',{limit:100,includeHidden:false,...(cursor?{cursor}:{})},8000);
            if(!Array.isArray(page.data)||page.nextCursor!=null&&(typeof page.nextCursor!=='string'||!page.nextCursor||cursors.has(page.nextCursor)))return;
            rows.push(...page.data);if(rows.length>500)return;
            if(page.nextCursor==null)break;
            cursor=page.nextCursor;cursors.add(cursor!);
          }
          if(closed||closing)return;
          const value=codexModels({data:rows},configuration);
          if(value.source==='unavailable')return;
          catalog=value;
          return catalogueSnapshot();
        } catch { return undefined; }
      })();
      catalogReading=task;
      void task.finally(()=>{if(catalogReading===task)catalogReading=undefined;});
    }
    const result=await observe(catalogReading,signal);
    return result ? structuredClone(result) : undefined;
  };
  const readConfigurationState = async(signal?:AbortSignal, timing?:StartupTiming):Promise<CodexConfigurationEvidence|undefined> => {
    signal?.throwIfAborted();
    if(closed||closing)return;
    if(!configurationReading) {
      const cached = startupConfigRead && !signal?.aborted && startupConfigRead.cwd === options.cwd
        ? startupConfigRead.value
        : undefined;
      if (cached !== undefined) startupConfigRead = undefined;
      const task=(async()=>{
        const reading = cached === undefined ? readConfiguration() : undefined;
        if (reading) timing?.observe('config_read', reading);
        const config = reading ? await reading : cached!;
        // A legacy response lacking layers cannot prove a reusable scope. Do
        // not wait for another unsupported method once that is already known.
        if(!codexConfigurationEvidence(config,{requirements:null}) || closed || closing)return;
        const readingRequirements = rpc('configRequirements/read',{},8000);
        timing?.observe('requirements', readingRequirements);
        const requirements = await readingRequirements;
        return closed||closing?undefined:codexConfigurationEvidence(config,requirements);
      })().catch(()=>undefined);
      configurationReading=task;
      void task.finally(()=>{if(configurationReading===task)configurationReading=undefined;});
    }
    return observe(configurationReading,signal);
  };
  const mcpControl = new CodexMcpControl({
    rpc:(method,params)=>rpc(method,params,8000), session:()=>threadId??null,
    blocked:()=>closed||closing?'NATIVE_RUNTIME_EXITED':!options.nativeControls?'NATIVE_MCP_DISABLED':
      active||configuring||subagents.running||goalActive?'NATIVE_MCP_RUNTIME_BUSY':undefined,
  });
  const accountReader = new CodexAccountReader({rpc:(method,params)=>rpc(method,params,8000)});
  const mcpOAuth = new CodexMcpOAuth({
    rpc:(method,params)=>rpc(method,params,30000),session:()=>threadId??null,
    blocked:()=>closed||closing?'NATIVE_RUNTIME_EXITED':!options.nativeControls?'NATIVE_MCP_DISABLED':
      active||configuring||subagents.running||goalActive||mcpControl.pending?'NATIVE_MCP_RUNTIME_BUSY':undefined,
    onUpdate:(id,result)=>options.mcpOAuthChanged?.(id,result),
  });
  let dashboard = options.dashboard
    ? new CodexDashboardCollector({
        emit: options.dashboard,
        rpc: (method, params) => rpc(method, params, 8000),
      })
    : undefined;
  const closedPromise = new Promise<void>((resolve) => {
    child.once('close', () => {
      closed = true;
      const error = new Error('Codex runtime closed before replying.');
      stopOutputs('unknown');
      rejectPending(error);
      active?.markReady();
      active?.reject(error);
      active?.interrupt?.finish(interruptResult('unconfirmed','NATIVE_INTERRUPT_TRANSPORT_CLOSED'));
      resolve();
    });
  });
  child.once('error', () => {
    stopOutputs('unknown');
    const error = new Error('Codex executable unavailable.');
    rejectPending(error);
    active?.markReady();
    active?.reject(error);
  });
  const stopOutputs = (status:'cancelled'|'unknown') => {
    // Output consumers must not interrupt process reaping or escape a child
    // lifecycle callback into the Host. The affected turn is already failing.
    for (const stop of [()=>dashboard?.dispose(),()=>mcpControl.close(),()=>mcpOAuth.close(),()=>accountReader.close(),()=>subagents.end(status),
      ()=>active?.interactions.abort(),()=>active?.outputImages.cancel()]) {
      try { stop(); } catch { /* Continue all cleanup steps. */ }
    }
    settingsChange?.notify();
    permissionChange?.notify();
  };
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      // Persist the disarmed state before owned process shutdown. The helper's
      // first RPC is issued synchronously before this closing promise is set.
      if(active?.goal?.active)await active.goal.pauseBeforeClose().catch(()=>{});
      const error = new Error('Codex runtime closed.');
      stopOutputs(active?.options.signal.aborted ? 'cancelled' : 'unknown');
      rejectPending(error);
      active?.markReady();
      active?.reject(error);
      active?.interrupt?.finish(interruptResult('unconfirmed','NATIVE_INTERRUPT_TRANSPORT_CLOSED'));
      await terminateOwned(child);
      await closedPromise;
    })();
    return closing;
  };
  const failRuntime = (error: Error) => {
    rejectPending(error);
    active?.markReady();
    active?.reject(error);
    void close();
  };
  const emit = (message: Record<string, any>, turn = active, terminalEvent = false) => {
    if ((!turn || turn.terminal) && options.onIdleTitle && threadId &&
        message.method === 'thread/name/updated' && message.params?.threadId === threadId) {
      const title = codexThreadTitle(message.params.threadName, threadId);
      if (title && options.onIdleTitle(title.title, threadId)) return;
    }
    if (turn && (turn !== active || (turn.terminal && !terminalEvent))) return;
    if (turn && !terminalEvent) turn.outputImages.observe('codex', message);
    const sanitized = sanitizeToolEvent(message);
    const size = Buffer.byteLength(JSON.stringify(sanitized));
    if (!turn) {
      // Only initialization metadata is retained outside a turn, with a strict bound.
      if (!threadId || message.method === 'thread/name/updated') {
        startupBytes += size;
        if (startupBytes > 1024 * 1024) {
          failRuntime(new Error('Codex startup event budget exceeded.'));
          return;
        }
        startupEvents.push(sanitized);
      }
      return;
    }
    // Bound a single retained event, not how long a valid Agent turn may run.
    if (size > 2 * 1024 * 1024) {
      failRuntime(new Error('Codex event frame exceeded limit.'));
      return;
    }
    turn.options.emit(sanitized);
  };
  async function saveThreadTitle(turn: Turn, proposed: string): Promise<boolean> {
    const id = threadId;
    const eligible = () => turn === active && !!turn.naming && !threadHasName && !turn.terminal &&
      !turn.interrupt && !turn.options.signal.aborted && !closed && !closing;
    const title = codexThreadTitle(proposed, id)?.title;
    if (!id || !title || !eligible() || turn.titleAttempted) return false;
    turn.titleAttempted = true;
    // The start/resume snapshot can predate a rename in a different client.
    // A lost write acknowledgement is never replayed during this turn.
    const { thread } = await rpc('thread/read', { threadId: id, includeTurns: false }, 5000);
    if (thread?.id !== id || !eligible()) return false;
    if (thread.name != null && thread.name !== '') {
      threadHasName = true;
      return false;
    }
    await rpc('thread/name/set', { threadId: id, name: title }, 5000);
    threadHasName = true;
    return true;
  }
  async function receive(message: Record<string, any>, receivedMs?: number) {
    const isGlobalNotification =
      message.method === 'account/updated' ||
      message.method === 'account/rateLimits/updated' ||
      message.method === 'mcpServer/oauthLogin/completed' ||
      message.method === 'mcpServer/startupStatus/updated';
    if(permissionProbe&&message.id===undefined&&!isGlobalNotification&&(!threadId||message.params?.threadId!==threadId))return;
    if (message.method === 'thread/name/updated' && threadId && message.params?.threadId === threadId)
      threadHasName = !!message.params.threadName;
    if(mcpOAuth.observe(message))return;
    if(accountReader.observe(message)) {
      if(options.accountChanged) { try { options.accountChanged(); } catch { /* Display invalidation cannot fail a turn. */ } }
      else emit({method:'crossnode/nativeAccountChanged',params:{provider:'codex'}});
    }
    if(mcpControl.observe(message)) {
      if(message.params?.threadId===threadId)emit({method:'crossnode/nativeMcpChanged',params:{provider:'codex',native_session_id:threadId}});
      return;
    }
    if (message.method === 'serverRequest/resolved' && subagents.owns(message.params?.threadId)) {
      inputRequests.get(String(message.params.requestId))?.abort();
      return;
    }
    // Account updates and final usage may arrive while no turn is active.
    // A collector failure must never fail a running model or tool request.
    try {
      // Buffered goal notifications have already been measured on their first delivery.
      if (receivedMs !== undefined) dashboard?.observe(message, receivedMs);
    } catch {}
    if (message.method && message.id !== undefined) {
      const requestTurn = active;
      if (requestTurn) requestTurn.pendingRequests++;
      try {
      if (message.method === 'currentTime/read') {
        // This is a stateless client-clock read, not a tool/grant or thread
        // attachment. It can arrive while native thread initialization runs.
        if(typeof message.params?.threadId!=='string')send({id:message.id,error:{code:-32602,message:'A clock request requires a threadId.'}});
        else send({id:message.id,result:{currentTimeAt:Math.floor(Date.now()/1000)}});
      } else if (message.method === 'item/tool/call') {
        const turn = active;
        let validating=false;
        try {
          if (!turn) throw new Error('No active Codex turn.');
          if (turn.control)
            throw new Error('Project tools are not available during context compaction.');
          await turn.ready;
          if (
            turn !== active ||
            turn.terminal ||
            turn.interrupt ||
            turn.options.signal.aborted ||
            !ownsRequest(message.params ?? {}, turn) ||
            typeof message.params?.tool !== 'string'
          )
            throw new Error('Tool turn scope mismatch.');
          if (!message.params.tool.startsWith('crossnode_')) {
            throw new CrossnodeError(
              'TOOL_DISABLED',
              formatNativeToolRedirectMessage(message.params.tool, 'Tool turn scope mismatch.'),
            );
          }
          if (message.params.tool === codexTitleTool.name) {
            if (turn.naming !== 'tool' || message.params.threadId !== threadId || !turn.id ||
                message.params.turnId !== turn.id || message.params.namespace != null)
              throw new Error('This turn cannot name the conversation.');
            const { title } = codexTitleArguments.parse(message.params.arguments);
            const saved = await saveThreadTitle(turn, title);
            send({ id: message.id, result: { success: saved, contentItems: [
              { type: 'inputText', text: saved ? 'Title saved.' : 'Title unchanged. Continue with the user’s task.' },
            ] } });
            return;
          }
          const tool = message.params.tool.slice(10) as ToolName;
          if (!toolNames.includes(tool) || ['agent_native_approval', 'agent_user_input', 'agent_user_input_cancel'].includes(tool))
            throw new Error('Unknown scoped tool.');
          emitScoped(message, turn);
          validating=true;
          const arguments_ = toolSchemas[tool].parse(message.params.arguments);
          validating=false;
          if (!turn.bridge) throw new Error('No scoped bridge is bound to this turn.');
          // Capture the bridge and signal before awaiting. A later turn can never supply its grant.
          const result = await turn.bridge.call(tool, arguments_, {
            signal: AbortSignal.any([turn.options.signal,turn.interactions.signal]),
            source: subagents.source(message.params.threadId),
          });
          if (turn !== active || turn.terminal || turn.interrupt || turn.options.signal.aborted)
            throw new Error('The tool turn has ended.');
          const content = toolCodexResult(tool, result);
          turn.imageBytes = Math.min(
            24 * 1024 * 1024,
            turn.imageBytes +
              content.contentItems.reduce(
                (sum, item) =>
                  sum + (item.type === 'inputImage' ? Buffer.byteLength(item.imageUrl) : 0),
                0,
              ),
          );
          send({ id: message.id, result: content });
          emitScoped(
            {
              method: 'crossnode/toolResult',
              params: {
                threadId: message.params.threadId,
                turnId: message.params.turnId,
                tool,
                result,
                callId: message.params?.callId ?? null,
                request_id: message.id,
              },
            },
            turn,
          );
        } catch (error) {
          const inputError=validating&&error instanceof z.ZodError;
          const result={error:inputError?{code:'INVALID_REQUEST',message:error.issues.map(issue=>
            `${issue.path.map(String).join('.')||'arguments'}: ${issue.message}`).join('\n').slice(0,2000)}:publicError(error),
            ...(inputError?{executed:false,phase:'input_validation'}:{})};
          if(turn&&ownsRequest(message.params??{},turn))emitScoped(
            {
              method: 'crossnode/toolResult',
              params: {
                threadId: message.params?.threadId ?? threadId,
                turnId: message.params?.turnId,
                tool: message.params?.tool,
                result,
                callId: message.params?.callId ?? null,
                request_id: message.id,
              },
            },
            turn,
          );
          send({
            id: message.id,
            result: {
              contentItems: [
                { type: 'inputText', text: JSON.stringify(result) },
              ],
              success: false,
            },
          });
        }
      } else if (message.method === 'mcpServer/elicitation/request') {
        if (options.swarm?.unattended === true) {
          send({ id: message.id, result: { action: 'decline', content: null } });
          return;
        }
        const turn=active, requestId=String(message.id);
        if(inputRequests.has(requestId))return;
        const controller=new AbortController();inputRequests.set(requestId,controller);
        let releaseWait=()=>{};
        let response:{action:'accept'|'decline'|'cancel';content:unknown}={action:'decline',content:null};
        try {
          if(!turn || turn.control) throw new Error('No active conversation owns the elicitation.');
          await turn.ready;
          const params=message.params??{}, source=subagents.source(params.threadId);
          const signal=AbortSignal.any([turn.options.signal,turn.interactions.signal,controller.signal]);
          signal.throwIfAborted();
          // MCP elicitation may lack turnId: app-server correlates a thread but
          // does not manufacture turn identity for a standalone server request.
          const owned=params.threadId===threadId
            ? params.turnId==null || params.turnId===turn.id
            : !!source && (params.turnId==null || subagents.matchesTurn(params.threadId,params.turnId));
          const handler=turn.options.nativeElicitation??options.nativeElicitation;
          if(!handler || !owned || active!==turn || turn.terminal || turn.interrupt)
            throw new Error('The elicitation is not owned by an active turn.');
          const elicitation=normalizeCodexElicitation(params);
          releaseWait=subagents.wait(source?.native_id,'input');
          response=codexElicitationResponse(elicitation,await handler({request_id:requestId,elicitation,
            native_session_id:params.threadId,...(source?{source}:{})},signal));
          signal.throwIfAborted();
        } catch {
          response={action:turn?.interrupt || turn?.options.signal.aborted?'cancel':'decline',content:null};
        } finally {
          releaseWait();
          if(inputRequests.get(requestId)===controller)inputRequests.delete(requestId);
        }
        if(!controller.signal.aborted && (!turn || active===turn && !turn.terminal))
          send({id:message.id,result:response});
      } else if (message.method === 'item/tool/requestUserInput') {
        if (options.swarm?.unattended === true) {
          send({
            id: message.id,
            error: { code: -32000, message: SWARM_UNATTENDED_DENY_MESSAGE },
          });
          return;
        }
        const turn = active;
        const requestId = String(message.id);
        if (inputRequests.has(requestId)) return;
        const controller = new AbortController();
        inputRequests.set(requestId, controller);
        const source = subagents.source(message.params?.threadId);
        const releaseWait = subagents.wait(source?.native_id, 'input');
        try {
          if (!turn || turn.control) throw new Error('No active conversation can answer this question.');
          await turn.ready;
          const handler = turn.options.nativeUserInput ?? options.nativeUserInput;
          const signal = AbortSignal.any([turn.options.signal, turn.interactions.signal, controller.signal]);
          signal.throwIfAborted();
          if (!handler || turn !== active || turn.terminal || !ownsRequest(message.params ?? {}, turn))
            throw new Error('The question does not belong to an active conversation.');
          const answers = await handler({ request_id: requestId, tool_name: 'request_user_input',
            questions: normalizeNativeQuestions('codex', message.params.questions), ...(source ? {source} : {}) }, signal);
          signal.throwIfAborted();
          if (turn !== active || turn.terminal) throw new Error('The question turn has ended.');
          send({ id: message.id, result: { answers: Object.fromEntries(answers.map(answer => [answer.id, { answers: nativeAnswerValues(answer) }])) } });
        } catch (error) {
          if (!controller.signal.aborted)
            send({ id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : 'User input was cancelled.' } });
        } finally {
          releaseWait();
          inputRequests.delete(requestId);
        }
      } else if (
        ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(
          message.method,
        )
      ) {
        if (options.swarm?.unattended === true) {
          send({
            id: message.id,
            result:
              message.method === 'item/permissions/requestApproval'
                ? denyCodexPermissionsApproval()
                : { decision: 'decline' },
          });
          if (active && !active.control && ownsRequest(message.params ?? {}, active)) {
            emitScoped({
              method: 'crossnode/nativeApprovalDecision',
              params: {
                threadId: message.params?.threadId,
                turnId: message.params?.turnId,
                itemId: message.params?.itemId,
                request_id: message.id,
                tool_name: message.method,
                decision: 'decline',
              },
            }, active);
          }
          return;
        }
        const turn = active;
        const requestId = String(message.id);
        const controller = new AbortController();
        inputRequests.set(requestId, controller);
        let decision = 'decline';
        let permissionResponse = denyCodexPermissionsApproval();
        try {
        if (turn && !turn.control && options.nativeControls) {
          await turn.ready;
          const permissions = codexPermissionPlan(
            turn.options.nativeControls ?? options.nativeControls,
            turn.options.mode,
            permissionBaseline,
          );
          const handler = turn.options.nativeApproval ?? options.nativeApproval;
          if (
            handler &&
            permissions.approvalPolicy !== 'never' &&
            turn === active &&
            !turn.terminal &&
            !turn.interrupt &&
            !turn.options.signal.aborted &&
            ownsRequest(message.params ?? {}, turn)
          ) {
            emitScoped(message, turn);
            const source = subagents.source(message.params?.threadId);
            let permissionApproval: ReturnType<typeof prepareCodexPermissionsApproval> | undefined;
            if (message.method === 'item/permissions/requestApproval') {
              try { permissionApproval = prepareCodexPermissionsApproval(requestId,message.params,source); }
              catch {
                send({id:message.id,error:{code:-32602,message:'The permission request does not match the Codex permission schema.'}});
                return;
              }
            }
            const releaseWait = subagents.wait(source?.native_id, 'approval');
            const answer = await handler(
              permissionApproval?.request ?? { request_id: String(message.id), tool_name: message.method, input: message.params, ...(source ? {source} : {}) },
              AbortSignal.any([turn.options.signal,turn.interactions.signal,controller.signal]),
            ).catch(() => ({ behavior: 'deny' as const, message: 'Native approval failed.' })).finally(releaseWait);
            if (
              turn === active &&
              !turn.terminal &&
              !turn.interrupt &&
              !controller.signal.aborted &&
              !turn.options.signal.aborted &&
              answer.behavior === 'allow'
            ) {
              decision = 'accept';
              if (permissionApproval) permissionResponse = permissionApproval.respond(answer);
            }
          }
        }
        if (!controller.signal.aborted) {
          send({ id: message.id,
            result:message.method === 'item/permissions/requestApproval' ? permissionResponse : {decision} });
          if (turn && ownsRequest(message.params??{},turn)) emitScoped({method:'crossnode/nativeApprovalDecision',params:{
            threadId:message.params?.threadId,turnId:message.params?.turnId,itemId:message.params?.itemId,
            request_id:message.id,tool_name:message.method,decision,
          }},turn);
        }
        } finally { inputRequests.delete(requestId); }
      } else
        send({
          id: message.id,
          error: {
            code: -32601,
            message: 'This request is not exposed by Crossnode. Use the scoped project tools.',
          },
        });
      return;
      } finally {
        if (requestTurn) {
          requestTurn.pendingRequests--;
          void finishInterrupted(requestTurn).catch(failRuntime);
          if(requestTurn.goal)void requestTurn.goal.settle().catch(failRuntime);
        }
      }
    }
    if (message.id !== undefined) {
      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        clearTimeout(waiter.timer);
        const announce =
          !message.error &&
          waiter.method === 'turn/start' &&
          typeof message.result?.turn?.id === 'string' &&
          active &&
          !active.terminal;
        if (message.error) {
          const error = new Error(
            'Codex rejected request: ' + String(message.error.message).slice(0, 400),
          );
          Object.assign(error, { rpcCode: message.error.code });
          waiter.reject(error);
        } else waiter.resolve(message.result);
        // Settle the RPC before a presentation callback can throw; otherwise
        // the removed waiter would remain unresolved even after runtime close.
        if (announce) emit({method:'crossnode/runtimeProgress',params:{phase:'waiting_model',provider:'codex'}},active);
      }
      return;
    }
    const turn = active;
    if(turn?.goal&&!turn.goal.accepted){(turn.goalBuffered??=[]).push(message);return;}
    if(turn?.goal&&await turn.goal.observe(message))return;
    if (turn?.id && message.params?.threadId === threadId && message.params?.turnId && message.params.turnId !== turn.id) return;
    if (turn && !turn.terminal) {
      const source=subagents.source(message.params?.threadId);
      const childTurnId=message.params?.turnId??message.params?.turn?.id;
      if(source&&subagents.matchesTurn(message.params?.threadId,childTurnId))turn.outputImages.observe('codex',message,source);
      const childEvent = subagents.codex(message);
      if (!subagents.running && turn.pendingCompletion) {
        const completed = turn.pendingCompletion; turn.pendingCompletion = undefined;
        await finishTurn(turn, completed);
      }
      if (childEvent) {if(turn.goal)await turn.goal.settle();return;}
    }
    if (message.params?.threadId && threadId && message.params.threadId !== threadId) return;
    if (message.method === 'thread/goal/updated') goalActive = message.params?.goal?.status === 'active';
    if (message.method === 'thread/goal/cleared') goalActive = false;
    if (message.method === 'thread/settings/updated' && message.params?.threadId === threadId) {
      const settings=message.params.threadSettings ?? {};
      if(options.nativeControls) {
        confirmedPermissions=confirmCodexPermissions(permissionChange?.plan??permissionPlan,settings);
        if(permissionChange&&matchesCodexPermissions(permissionChange.plan,confirmedPermissions)){
          permissionChange.observed=true;permissionChange.notify();
        }
      }
      if(settings.serviceTier===null||typeof settings.serviceTier==='string') {
        effectiveServiceTier=settings.serviceTier;
      }
      if(typeof settings.model==='string' && settings.model && (settings.effort===null || typeof settings.effort==='string')) {
        effectiveModel=settings.model;
        effectiveReasoningEffort=settings.effort??undefined;
        if(['default','plan'].includes(settings.collaborationMode?.mode)){currentMode=settings.collaborationMode.mode;modeConfirmed=true;}
        inferenceConfirmed=true;
        if(settingsChange && settingsChange.model===settings.model && settingsChange.effort===settings.effort &&
          settingsChange.mode===settings.collaborationMode?.mode &&
            (settingsChange.serviceTier === undefined || matchesCodexServiceTier(settingsChange.serviceTier, settings.serviceTier))) {
          settingsChange.observed=true;settingsChange.notify();
        }
      }
    }
    if (message.method === 'turn/started' && message.params?.threadId === threadId) {
      const id = message.params?.turn?.id;
      if (!turn || turn.terminal) {
        // Native goals must not autonomously create a turn after Crossnode closes its grant.
        if (typeof id === 'string')
          void rpc('turn/interrupt', { threadId, turnId: id }, 5000).catch(() => close());
        return;
      }
      if (!turn.goal&&typeof id === 'string' && (!turn.id || turn.id === id)) {
        turn.id = id;
        turn.markReady();
        // Only this matched parent turn may supply the start clock in the UI.
        message = { ...message, crossnode: { ...message.crossnode, native_started: true } };
      }
      if(turn.goal&&typeof id==='string'){
        if(!turn.goal.started(id))return;
        turn.id=id;turn.markReady();
        emit({method:'crossnode/promptAnchor',params:{provider:'codex',native_session_id:threadId,
          turn_id:id,prompt_sha256:promptSha256('/goal '+turn.options.nativeGoal),goal_id:turn.options.nativeGoalId}},turn);
      }
    }
    const completed = message.method === 'turn/completed';
    if (turn?.naming instanceof CodexTitleCommentary && turn.id && message.params?.threadId === threadId &&
        (completed ? message.params.turn?.id : message.params.turnId) === turn.id &&
        (completed || message.method === 'item/agentMessage/delta' ||
          (message.method === 'item/started' || message.method === 'item/completed') && message.params.item?.type === 'agentMessage')) {
      const filtered = turn.naming.filter(message);
      if (filtered.title) {
        // Naming is optional metadata. A failed read/write must not discard the actual reply.
        await saveThreadTitle(turn, filtered.title).catch(() => false);
      }
      if (completed) message = filtered.events.pop()!;
      for (const event of filtered.events) emit(event, turn);
      if (!completed) return;
    }
    if (completed) {
      if (!turn || message.params?.threadId !== threadId) return;
      if (
        turn.control === 'compact' &&
        !turn.id &&
        typeof message.params?.turn?.id === 'string' &&
        message.params.turn.items?.some(
          (item: Record<string, any>) => item.type === 'contextCompaction',
        )
      ) {
        turn.id = message.params.turn.id;
        turn.markReady();
      }
      await turn.ready;
      if (turn !== active || turn.terminal || message.params?.turn?.id !== turn.id) return;
      if(turn.goal){
        turn.outputImages.observe('codex',message);emit(message,turn);
        turn.id=undefined;
        await turn.goal.completed(message);
        return;
      }
      if (subagents.running) { turn.pendingCompletion = message; return; }
      await finishTurn(turn, message);
      return;
    }
    if (
      turn?.control === 'compact' &&
      !turn.id &&
      typeof message.params?.turnId === 'string' &&
      ['item/started', 'item/completed'].includes(message.method) &&
      message.params?.item?.type === 'contextCompaction'
    ) {
      turn.id = message.params.turnId;
      turn.markReady();
    }
    if (turn && message.params?.turnId && turn.id && message.params.turnId !== turn.id) return;
    if (
      turn &&
      ['item/started', 'item/completed'].includes(message.method) &&
      message.params?.item?.type === 'imageGeneration'
    ) {
      await turn.ready;
      if (turn !== active || turn.terminal || message.params?.threadId !== threadId || message.params?.turnId !== turn.id) return;
    }
    if (
      turn?.control === 'compact' &&
      (message.method === 'thread/compacted' ||
        (message.method === 'item/completed' && message.params?.item?.type === 'contextCompaction'))
    ) turn.compacted = true;
    emit(message, turn);
  }
  async function finishTurn(turn: Turn, message: Record<string, any>) {
      if (active !== turn || turn.terminal) return;
      if (turn.interrupt) {
        turn.interrupt.completed = message;
        await finishInterrupted(turn);
        return;
      }
      turn.outputImages.observe('codex', message);
      turn.terminal = true;
      cancelInputRequests();
      await turn.outputImages.finish(String(message.params.turn.status));
      if (turn !== active || turn.options.signal.aborted) return;
      emit(message, turn, true);
      const completedCompaction =
        turn.compacted ||
        message.params.turn.items?.some(
          (item: Record<string, any>) => item.type === 'contextCompaction',
        );
      if (
        turn.control === 'compact' &&
        message.params.turn.status === 'completed' &&
        !completedCompaction
      )
        turn.reject(new Error('Codex ended the turn without confirming context compaction.'));
      else
        turn.resolve({ status: String(message.params.turn.status), sessionId: threadId ?? null });
  }
  function interruptResult(status:CodexInterruptResult['status'],reason?:string):CodexInterruptResult {
    return {status,reusable:false,sessionId:threadId??null,cancelledMessageIds:[],...(reason?{reason}:{})};
  }
  async function finishInterrupted(turn:Turn) {
    const stop=turn.interrupt, message=stop?.completed;
    if (!stop || stop.failed || stop.settling || !stop.acknowledged || !message || active!==turn || turn.terminal) return;
    if (message.params?.threadId!==threadId || message.params?.turn?.id!==turn.id || message.params.turn.status!=='interrupted') {
      stop.finish(interruptResult('unconfirmed','NATIVE_INTERRUPT_TERMINAL_MISMATCH'));return;
    }
    if (turn.pendingRequests || subagents.running) return;
    if (closed || closing || turn.options.signal.aborted || goalActive) {
      stop.finish(interruptResult('unconfirmed','NATIVE_INTERRUPT_UNCONFIRMED'));return;
    }
    stop.settling=true;
    await turn.outputImages.finish('interrupted');
    if (active!==turn || closed || closing || turn.options.signal.aborted || stop.failed || turn.pendingRequests || subagents.running) return;
    turn.terminal=true;
    emit(message,turn,true);
    turn.resolve({status:'cancelled',sessionId:threadId??null,reusable:true,
      codex_interrupt_receipt:{native_turn_id:turn.id!,interrupted:true}});
    stop.finish({...interruptResult('stopped'),reusable:true});
  }
  const buffer = new NativeLineBuffer();
  let notifications=Promise.resolve();
  child.stdout.on('data', (chunk: Buffer) => {
    // One pipe read is one clock observation, even when earlier handlers are still awaiting RPCs.
    const receivedMs = performance.now();
    const turn = active;
    buffer.push(chunk);
    let frame;
    while ((frame = buffer.next()) !== undefined) {
      if (
        frame.exceedsLimit('codex', 2 * 1024 * 1024 + (turn?.imageBytes ?? 0))
      ) {
        failRuntime(new Error('Codex event line exceeded limit.'));
        return;
      }
      try {
        const message=JSON.parse(frame.text);
        // Fence unexpected activity at the pipe boundary, before asynchronous
        // notification delivery or even the response that establishes threadId.
        if (parked && (message.method==='turn/started' ||
            (message.method==='thread/goal/updated' && message.params?.goal?.status==='active') ||
            (message.method && message.id!==undefined && message.method!=='currentTime/read'))) {
          unsolicited=true;
          initialOptions.onUnsafeStandby?.();
          failRuntime(new Error('Unsolicited Codex activity during native standby.'));
          return;
        }
        // Native lifecycle notifications are ordered even when several share
        // one pipe chunk. RPC responses and interactive requests must remain
        // independently serviceable while a notification is awaiting them.
        if(message.id!==undefined&&message.method)void notifications.then(()=>receive(message, receivedMs)).catch(failRuntime);
        else if(message.id!==undefined)void receive(message, receivedMs).catch(failRuntime);
        else notifications=notifications.then(()=>receive(message, receivedMs)).catch(failRuntime);
      } catch {}
    }
    if (
      buffer.exceedsLimit('codex', 2 * 1024 * 1024 + (turn?.imageBytes ?? 0))
    )
      failRuntime(new Error('Codex event line exceeded limit.'));
  });
  const mapStartupError = (error: unknown): unknown => {
    if (
      !(error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') &&
      codexConfigErrorPattern.test(startupStderr)
    ) {
      const wrapped = new Error('Codex CLI failed to read its configuration.');
      Object.assign(wrapped, { code: 'CODEX_CONFIG_UNREADABLE' });
      return wrapped;
    }
    return error;
  };
  const readStartupConfiguration = async (): Promise<Record<string, any>> => {
    try {
      const reading = readConfiguration();
      options.startupTiming?.observe('config_read', reading);
      return await reading;
    } catch (error) {
      const rpcCode =
        error && typeof error === 'object' ? (error as { rpcCode?: unknown }).rpcCode : undefined;
      if (typeof rpcCode === 'number') {
        const unsupportedMethod = rpcCode === -32601;
        const wrapped = new Error(
          unsupportedMethod
            ? 'Codex CLI does not support the required protocol method.'
            : 'Codex CLI failed to read its configuration.',
        );
        Object.assign(wrapped, {
          code: unsupportedMethod ? 'CLI_PROTOCOL_UNSUPPORTED' : 'CODEX_CONFIG_UNREADABLE',
          rpcCode,
        });
        throw wrapped;
      }
      throw error;
    }
  };
  const abortInitialization = () => {
    void close();
  };
  const prepareSignal = options.signal;
  prepareSignal?.addEventListener('abort', abortInitialization, { once: true });
  let bootRead: Record<string, any> = {};
  try {
    if (prepareSignal?.aborted) throw new Error('Cancelled before initialization.');
    options.progress?.('initializing_agent');
    const initializingServer = rpc('initialize', {
      clientInfo: { name: 'crossnode_workstation', title: 'Crossnode', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    options.startupTiming?.observe('initialize', initializingServer);
    await initializingServer;
    send({ method: 'initialized', params: {} });
    bootRead = await readStartupConfiguration();
    startupConfigRead = { cwd: bootCwd, value: bootRead };
    defaultModel=typeof bootRead.config?.model==='string' && bootRead.config.model ? bootRead.config.model : undefined;
    defaultReasoningEffort=typeof bootRead.config?.model_reasoning_effort==='string' ? bootRead.config.model_reasoning_effort : null;
    if (typeof bootRead.config?.service_tier === 'string') configuredServiceTier = bootRead.config.service_tier;
    if (prepareSignal?.aborted) throw new Error('Cancelled before initialization.');
  } catch (error) {
    await close();
    throw mapStartupError(error);
  } finally {
    initializing = false;
    startupStderr = '';
    prepareSignal?.removeEventListener('abort', abortInitialization);
  }
  async function executeTurn(turnOptions: CodexRuntimePrompt, control?: 'compact') {
    startupConfigRead = undefined;
    if(turnOptions.nativeGoal&&(!turnOptions.nativeGoalId||!(await capabilities(turnOptions.signal)).native_goal_autocontinue))
      codexControlUnavailable('native goal execution');
    if (closed || closing) throw new Error('Codex runtime is closed.');
    if (active || configuring || mcpControl.pending) throw new Error('Codex runtime already has an active turn or settings change.');
    turnOptions.signal.throwIfAborted();
    dashboard?.beginTurn(effectiveModel);
    const images = validateNativeImageInputs(
      turnOptions.images,
      imageLimitsForProvider('codex'),
    ).map((image) => ({
      type: 'image' as const,
      url: `data:${image.mime_type};base64,${image.image_base64}`,
    }));
    let resolve!: Turn['resolve'], reject!: Turn['reject'], markReady!: () => void;
    const done = new Promise<CodexTurnResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    void done.catch(() => {});
    const turn: Turn = {
      ready: new Promise<void>((res) => {
        markReady = res;
      }),
      markReady: () => markReady(),
      terminal: false,
      interactions: new AbortController(),
      pendingRequests: 0,
      steered: false,
      control,
      options: turnOptions,
      bridge: control ? undefined : (turnOptions.bridge ?? options.bridge),
      imageBytes: images.reduce((sum, image) => sum + Buffer.byteLength(image.url), 0),
      outputImages: new OutputImageCollector({
        cwd: options.cwd,
        sidecarDir: options.imageOutputDir ?? options.cwd,
        codexHome:
          environment.CODEX_HOME ??
          path.join(
            (process.platform === 'win32' ? environment.USERPROFILE : environment.HOME) ??
              os.homedir(),
            '.codex',
          ),
        signal: turnOptions.signal,
        emit: (event) => emit(event, turn, true),
      }),
      resolve,
      reject,
    };
    active = turn;
    const abort = () => {
      void close();
    };
    turnOptions.signal.addEventListener('abort', abort, { once: true });
    let requested = false;
    try {
      for (const event of startupEvents) {
        if (event.method !== 'thread/name/updated' || event.params?.threadId === threadId) emit(event, turn);
      }
      startupEvents = [];
      startupBytes = 0;
      if (options.probeOnly) return { status: 'probe_only', sessionId: threadId ?? null };
      if (control) {
        if (!(await capabilities(turnOptions.signal)).compact)
          codexControlUnavailable('context compaction');
        turnOptions.signal.throwIfAborted();
        emit(
          {
            method: 'crossnode/controlStarted',
            params: { action: control, provider: 'codex', threadId },
          },
          turn,
        );
        requested = true;
        await rpc('thread/compact/start', { threadId });
        // The empty RPC result only acknowledges scheduling. The real completion is
        // a matching turn/completed with a contextCompaction item (or legacy event).
        return await done;
      }
      const mode = turnOptions.mode ?? 'default';
      const selectedControls=turnOptions.nativeControls??options.nativeControls;
      if(selectedControls?.codex_permissions&&!permissionBaseline){
        permissionProbe=true;
        try{permissionBaseline=await readCodexPermissionDefault((method,params)=>rpc(method,params,8000),{cwd:options.cwd,model:effectiveModel,signal:turnOptions.signal});}
        finally{permissionProbe=false;}
      }
      const permissions = codexPermissionPlan(
        turnOptions.nativeControls ?? options.nativeControls,
        mode,
        permissionBaseline,
      );
      if (turnOptions.nativeControls && !options.nativeControls)
        throw new Error('Native permissions require a native-enabled runtime.');
      if (
        options.nativeControls &&
        !matchesCodexPermissions(permissions,confirmedPermissions)
      ) {
        // Change permissions without a user message. Never rely on turn/start
        // to downgrade a broad native runtime: a model could act before its
        // asynchronous settings notification is checked by this client.
        requested = true;
        let notify!:()=>void;const observed=new Promise<void>(resolve=>{notify=resolve;});
        const pendingPermissions={plan:permissions,observed:false,notify};permissionChange=pendingPermissions;
        const timer=setTimeout(notify,8000);
        const permissionStart = performance.now();
        try{await rpc('thread/settings/update', {threadId,...codexPermissionTurnParams(permissions)},8000).catch((error: unknown) => {
          throw Object.assign(
            new Error(
              'Codex could not confirm the permission change on the existing context before sending the message. ' +
                (error instanceof Error
                  ? error.message.slice(0, 400)
                  : 'Native permission preparation failed.'),
            ),
            { code: 'NATIVE_PERMISSION_REJECTED' },
          );
        });
        if(!pendingPermissions.observed)await observe(observed,turnOptions.signal);
        if(!pendingPermissions.observed)throw Object.assign(new Error('Codex has not confirmed the updated native permissions.'),{code:'NATIVE_PERMISSION_REJECTED'});
        } finally {
          clearTimeout(timer); permissionChange=undefined;
          turnOptions.startupTiming?.record('permission', permissionStart);
          if (!pendingPermissions.observed) turnOptions.startupTiming?.failed.add('permission');
        }
        turnOptions.signal.throwIfAborted();
      }
      permissionPlan=permissions;
      if (mode === 'plan') {
        if (!(await capabilities(turnOptions.signal)).plan)
          codexControlUnavailable('planning mode');
        const preset = (await collaborationPresets()).find(
          (item: { mode?: string; model?: string }) => item.mode === 'plan',
        );
        if (!preset) codexControlUnavailable('planning mode');
        if (!effectiveModel && typeof preset.model === 'string') effectiveModel = preset.model;
        if (!effectiveModel) codexControlUnavailable('planning mode with the current model');
      } else if (!effectiveModel && (currentMode === 'plan' || !modeConfirmed)) {
        effectiveModel = defaultModel ?? catalogueSnapshot()?.models.find((m) => m.is_default)?.id;
      }
      const desiredFastMode = selectedControls?.fast_mode;
      // Codex keeps turn overrides on the thread. Restore the profile when
      // Crossnode releases its previous override.
      const serviceTierParam = codexServiceTier(desiredFastMode) ??
        (previousFastMode === undefined ? undefined : configuredServiceTier);
      const tierNeedsUpdate = serviceTierParam !== undefined && !matchesCodexServiceTier(serviceTierParam, effectiveServiceTier);
      turnOptions.signal.throwIfAborted();
      emit(
        {
          method: 'crossnode/runtimeProgress',
          params: { phase: 'submitting_message', provider: 'codex' },
        },
        turn,
      );
      requested = true;
      if(turnOptions.nativeGoal){
        if(!effectiveModel)codexControlUnavailable('native goal with the current model');
        // Goals generate their own first input. Apply native planning and
        // inference settings beforehand instead of sending a duplicate prompt.
        if (!modeConfirmed || currentMode !== mode || !inferenceConfirmed || tierNeedsUpdate) {
          let notify!: () => void;
          const changed = new Promise<void>(resolve => { notify = resolve; });
          const pendingSettings = {
            model: effectiveModel, effort: effectiveReasoningEffort ?? null, mode,
            serviceTier: serviceTierParam, observed: false, notify,
          };
          settingsChange = pendingSettings;
          const timer = setTimeout(notify, 8000);
          try {
            await rpc('thread/settings/update', {
              threadId,
              ...(serviceTierParam !== undefined ? { serviceTier: serviceTierParam } : {}),
              collaborationMode: { mode, settings: {
                model: effectiveModel, reasoning_effort: effectiveReasoningEffort ?? null,
                developer_instructions: options.nativeControls ? null : developerInstructions,
              } },
            }, 8000);
            if (!pendingSettings.observed) await observe(changed, turnOptions.signal);
            if (!pendingSettings.observed) throw Error('Codex goal settings were not confirmed.');
          } finally {
            clearTimeout(timer);
            settingsChange = undefined;
          }
        }
        previousFastMode = desiredFastMode;
        currentMode=mode;
        if(options.nativeControls&&confirmedPermissions)emit({method:'crossnode/nativePermissionsApplied',params:{provider:'codex',
          native_session_id:threadId,selection:selectedControls,active_permission_profile:confirmedPermissions.activePermissionProfile,
          sandbox_mode:confirmedPermissions.sandbox,approval_policy:confirmedPermissions.approvalPolicy,mode}},turn);
        let goalSubmitted=false;
        const markGoalSubmitted=()=>{if(!goalSubmitted){goalSubmitted=true;turnOptions.onSubmissionStarted?.();}};
        turn.goal=new CodexGoalExecution({id:turnOptions.nativeGoalId!,objective:turnOptions.nativeGoal,session:threadId!,
          rpc:(method,params)=>rpc(method,params,8000),
          submitted:markGoalSubmitted,
          state:value=>{goalActive=value.goal?.status==='active';emit({method:'crossnode/nativeGoalState',params:value},turn);},
          quiescent:()=>!subagents.running&&turn.pendingRequests===0,
          interrupt:async()=>{
            turn.interactions.abort();cancelInputRequests();
            const targets=[...(turn.id?[{threadId,turnId:turn.id}]:[]),...[...subagents.children.values()]
              .filter(child=>child.turn&&child.can_stop).map(child=>({threadId:child.native_id,turnId:child.turn}))];
            await Promise.all(targets.map(target=>rpc('turn/interrupt',target,8000)));
          },
          finish:async result=>{
            await turn.outputImages.finish(result.status);
            if(active!==turn||turn.terminal)return;
            turn.terminal=true;emit({method:'crossnode/nativeGoalResult',params:result},turn,true);
            turn.resolve({status:result.status,sessionId:threadId??null,reusable:true,native_goal_result:result});
          },
        });
        await turn.goal.prepare(turnOptions.nativeGoalAction==='resume');
        if(turnOptions.prompt!==turnOptions.nativeGoal||images.length){
          markGoalSubmitted();
          await rpc('thread/inject_items',{threadId,items:[{type:'message',id:'msg_crossnode_'+(turnOptions.nativeInputId??randomUUID()),role:'user',
            content:[{type:'input_text',text:turnOptions.prompt},...images.map(image=>({type:'input_image',image_url:image.url}))]}]});
        }
        await turn.goal.begin(turnOptions.nativeGoalAction==='resume');
        for(const buffered of turn.goalBuffered??[])await receive(buffered);
        turn.goalBuffered=[];await turn.goal.settle();
        return await done;
      }
      if (turnOptions.requestThreadTitle && !threadHasName && !options.swarm)
        turn.naming = refreshThreadTools ? 'tool' : new CodexTitleCommentary();
      turnOptions.onSubmissionStarted?.();
      // turn/start acknowledges a turn ID. A changed tier is confirmed separately
      // in thread/settings/updated and may be declined by the native configuration.
      if (tierNeedsUpdate) effectiveServiceTier = undefined;
      const started = await rpc('turn/start', {
        threadId,
        ...(turn.naming ? { additionalContext: { crossnode_thread_title: {
          kind: 'application',
          value: turn.naming === 'tool' ? codexTitleInstruction : turn.naming.instruction,
        } } } : {}),
        ...(options.nativeControls
          ? codexPermissionTurnParams(permissions)
          : {}),
        ...(serviceTierParam !== undefined ? { serviceTier: serviceTierParam } : {}),
        input: [{ type: 'text', text: turnOptions.prompt, text_elements: [] }, ...images],
        // Explicit default also clears a previous plan mode restored by thread/resume.
        // This field is harmless on older servers that never supported plan mode.
        ...(effectiveModel
          ? {
              collaborationMode: {
                mode,
                settings: {
                  model: effectiveModel,
                  reasoning_effort: effectiveReasoningEffort ?? null,
                  developer_instructions: options.nativeControls
                    ? null
                    : developerInstructions +
                      (mode === 'plan'
                        ? '\nPlan mode: investigate using read-only Crossnode tools and produce a concrete plan. Do not edit files, run commands, install dependencies, start services, or perform other mutations. Ask for missing requirements when necessary. Wait for the user to switch to execution before implementing the plan.'
                        : ''),
                },
              },
            }
          : {}),
      });
      if (typeof started.turn?.id !== 'string' || (turn.id && turn.id !== started.turn.id))
        throw new Error('Codex returned a conflicting turn identity.');
      previousFastMode = desiredFastMode;
      currentMode=mode;
      modeConfirmed=true;
      if (options.nativeControls) {
        if (started.sandbox || started.sandboxPolicy || started.approvalPolicy)
          confirmedPermissions = confirmCodexPermissions(permissions, started);
        if (!matchesCodexPermissions(permissions,confirmedPermissions))
          throw Object.assign(
            new Error('Codex accepted the turn without confirming its changed native permissions.'),
            { code: 'NATIVE_PERMISSION_REJECTED' },
          );
        emit(
          {
            method: 'crossnode/nativePermissionsApplied',
            params: {
              provider: 'codex',
              native_session_id:threadId,
              selection:selectedControls,
              active_permission_profile:confirmedPermissions!.activePermissionProfile,
              ...(!selectedControls?.codex_permissions?{permission_mode:confirmedPermissions!.sandbox}:{}),
              approval_policy: confirmedPermissions!.approvalPolicy,
              sandbox_mode: confirmedPermissions!.sandbox,
              mode,
            },
          },
          turn,
        );
      }
      turn.id = started.turn.id;
      emit(
        {
          method: 'crossnode/promptAnchor',
          params: {
            provider: 'codex',
            native_session_id: threadId,
            turn_id: turn.id,
            prompt_sha256: promptSha256(turnOptions.prompt),
          },
        },
        turn,
      );
      // Older app-server versions may omit turn/started; repeated native
      // notifications are idempotent in the collector.
      dashboard?.observe({ method: 'turn/started', params: { threadId, turn: { id: turn.id } } });
      turn.markReady();
      return await done;
    } catch (error) {
      if (requested || turnOptions.signal.aborted) await close();
      throw error;
    } finally {
      await turn.outputImages.finish(turnOptions.signal.aborted ? 'cancelled' : 'failed');
      turnOptions.signal.removeEventListener('abort', abort);
      turn.markReady();
      if (active === turn) { cancelInputRequests(); active = undefined; }
    }
  }
  const runtimeHandle: CodexRuntime = {
    get alive() {
      return !closed && !closing;
    },
    get sessionId() {
      return threadId;
    },
    get modelCatalog() { return catalogueSnapshot(); },
    readModelCatalog,
    async readMetadata(selection = {}, signal) {
      if (!selection.title || !threadId || closed || closing || signal?.aborted) return;
      const id = threadId;
      const { thread } = await observe(rpc('thread/read', { threadId: id, includeTurns: false }, 8000), signal);
      if (thread?.id !== id || closed || closing || signal?.aborted) return;
      const title = codexThreadTitle(thread.name, id);
      return { source: 'codex_thread_read', native_session_id: id,
        ...(title ? { title: { value: title.title, source: 'provider' } } : {}) };
    },
    readConfigurationState,
    async readMcpStatus(signal) {
      const [status,profiles]=await Promise.all([
        mcpControl.read(signal),
        readCodexPermissionProfiles((method,params)=>rpc(method,params,8000),options.cwd,signal)
          .catch(()=>({status:'unavailable' as const,profiles:[],reason:'NATIVE_PERMISSION_PROFILES_UNAVAILABLE' as const})),
      ]);
      return {...status,permission_profiles:profiles,oauth_login_allowed:status.status==='available'&&
        !!options.nativeControls&&!active&&!configuring&&!subagents.running&&!goalActive&&!mcpControl.pending&&!closed&&!closing};
    },
    reloadMcpServers:(signal)=>mcpControl.reload(signal),
    startMcpOAuth:(id,serverName,signal)=>mcpOAuth.start(id,serverName,{signal}),
    async readAccount(signal) {
      try {
        const configuration=await observe(readConfiguration(),signal);
        const requirements=await observe(rpc('configRequirements/read',{},8000),signal);
        if(!requirements || !Object.hasOwn(requirements,'requirements'))return unavailableCodexAccount('ACCOUNT_FRESH_PROCESS_REQUIRED');
        const store=requirements.requirements?.cliAuthCredentialsStore ?? configuration.config?.cli_auth_credentials_store ?? 'file';
        // File identity is verified by the owning worker. A live AuthManager
        // may retain keyring credentials changed elsewhere; use a fresh reader.
        if(store==='ephemeral')return unavailableCodexAccount('ACCOUNT_RUNTIME_SCOPED');
        if(store!=='file')return unavailableCodexAccount('ACCOUNT_FRESH_PROCESS_REQUIRED');
        return accountReader.read(signal);
      } catch { return unavailableCodexAccount('ACCOUNT_READ_FAILED'); }
    },
    readPermissionProfiles:(signal)=>readCodexPermissionProfiles((method,params)=>rpc(method,params,8000),options.cwd,signal),
    async configureTurn(settings,signal) {
      startupConfigRead = undefined;
      signal.throwIfAborted();
      if(active||configuring||mcpControl.pending||closed||closing||!threadId)return false;
      configuring=true;
      let timeout:ReturnType<typeof setTimeout>|undefined;
      try {
        let model=settings.model ?? defaultModel;
        if(!model)model=(catalogueSnapshot() ?? await readModelCatalog(signal))?.models.find(item=>item.is_default)?.id;
        if(!model || closed || closing || signal.aborted)return false;
        // Top-level effort:null means "unchanged". A complete collaboration
        // setting can explicitly restore the configured/native default effort.
        const effort=settings.reasoningEffort ?? defaultReasoningEffort;
        if(inferenceConfirmed && model===effectiveModel && effort===(effectiveReasoningEffort??null))return true;
        let notify!:()=>void;
        const observed=new Promise<void>(resolve=>{notify=resolve;});
        const pendingSettings={model,effort,mode:currentMode,observed:false,notify};
        settingsChange=pendingSettings;
        timeout=setTimeout(notify,8000);
        await observe(rpc('thread/settings/update',{threadId,collaborationMode:{mode:currentMode,settings:{
          model,reasoning_effort:effort,developer_instructions:options.nativeControls?null:developerInstructions+
            (currentMode==='plan'?'\nPlan mode: investigate using read-only Crossnode tools and produce a concrete plan. Do not edit files, run commands, install dependencies, start services, or perform other mutations. Ask for missing requirements when necessary. Wait for the user to switch to execution before implementing the plan.':'')
        }}},8000),signal);
        if(!pendingSettings.observed)await observe(observed,signal);
        return pendingSettings.observed&&!closed&&!closing&&!signal.aborted;
      } catch { return false; }
      finally {clearTimeout(timeout);settingsChange=undefined;configuring=false;}
    },
    async interruptCurrent(signal) {
      const turn=active;
      if (!turn || turn.terminal) return interruptResult('idle');
      if(turn.goal){await turn.goal.control('pause',signal);return {...interruptResult('stopped'),reusable:false};}
      if (turn.interrupt) return turn.interrupt.promise;
      // turn/interrupt has no cancel-queued-input receipt. Keep the existing
      // owned-close fallback when steering or autonomous goals can leave work.
      if (turn.control || !turn.id || !threadId || turn.steered || goalActive)
        return interruptResult('unsupported','NATIVE_INTERRUPT_UNSUPPORTED');
      if (closed || closing || signal?.aborted || turn.options.signal.aborted)
        return interruptResult('unconfirmed','NATIVE_INTERRUPT_CANCELLED');
      let resolve!: (value:CodexInterruptResult)=>void;
      const promise=new Promise<CodexInterruptResult>(yes=>{resolve=yes;});
      let settled=false;
      const finish=(value:CodexInterruptResult)=>{
        if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);
        if(!value.reusable)stop.failed=true;
        resolve(value);
      };
      const cancel=()=>finish(interruptResult('unconfirmed','NATIVE_INTERRUPT_UNCONFIRMED'));
      const timer=setTimeout(cancel,options.interruptTimeoutMs??8000);
      const stop:NonNullable<Turn['interrupt']>={promise,finish,acknowledged:false};
      turn.interrupt=stop;
      signal?.addEventListener('abort',cancel,{once:true});
      turn.interactions.abort();
      cancelInputRequests();
      void rpc('turn/interrupt',{threadId,turnId:turn.id},options.interruptTimeoutMs??8000).then(()=>{
        stop.acknowledged=true;
        return finishInterrupted(turn);
      }).catch(error=>{
        finish(interruptResult((error as {rpcCode?:number}).rpcCode===-32601?'unsupported':'unconfirmed','NATIVE_INTERRUPT_UNCONFIRMED'));
      });
      return promise;
    },
    async controlGoal(action,signal,interrupt){
      const goal=active?.goal;
      if(!goal)codexControlUnavailable('control for an active native goal');
      await goal.control(action,signal,interrupt);
    },
    get interjectionCapability() {
      return steeringUnsupported
        ? { supported: false, reason: 'NATIVE_STEERING_UNSUPPORTED' }
        : { supported: true };
    },
    async stopSubagent(nativeId, signal, expectedAttemptId) {
      signal?.throwIfAborted();
      const task = subagents.get(nativeId);
      if (!active || active.terminal || !task?.turn || !task.can_stop)
        throw Object.assign(new Error('This subagent has no active native stop control.'), {code:'SUBAGENT_STOP_UNSUPPORTED'});
      if (expectedAttemptId && task.turn !== expectedAttemptId)
        throw Object.assign(new Error('The subagent has moved to a different turn.'), {code:'ATTEMPT_MISMATCH'});
      try {
        await rpc('turn/interrupt', {threadId:task.native_id,turnId:task.turn}, 15000);
      } catch (error) {
        if (typeof (error as { rpcCode?: unknown })?.rpcCode === 'number')
          throw Object.assign(new Error('Codex rejected the subagent stop request.'), {code:'SUBAGENT_STOP_REJECTED'});
        throw Object.assign(new Error('Codex did not confirm the subagent stop request.'), {code:'SUBAGENT_STOP_UNCONFIRMED'});
      }
      signal?.throwIfAborted();
    },
    async interject(input) {
      const existing = interjections.get(input.id);
      if (existing)
        return existing.text === input.text
          ? existing.result
          : rejectedInterjection('IDEMPOTENCY_CONFLICT');
      if (input.signal.aborted) return rejectedInterjection('CANCELLED');
      if (!input.id || !input.text.trim() || input.text.length > 100000)
        return rejectedInterjection('INVALID_INPUT');
      if (closed || closing || !active || active.terminal || active.interrupt)
        return rejectedInterjection('NO_ACTIVE_TURN');
      if (active.control) return rejectedInterjection('CONTROL_IN_PROGRESS');
      if (steeringUnsupported) return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED');
      if (!active.id || !threadId) return rejectedInterjection('TURN_NOT_READY');
      if (interjections.size >= 256) return rejectedInterjection('INTERJECTION_LIMIT');
      const turnId = active.id;
      active.steered=true;
      const result = (async (): Promise<NativeInterjectionResult> => {
        try {
          const receipt = await awaitInterjectionReceipt(
            rpc(
              'turn/steer',
              {
                threadId,
                expectedTurnId: turnId,
                input: [{ type: 'text', text: input.text, text_elements: [] }],
              },
              15000,
            ),
            input.signal,
          );
          if (receipt?.turnId !== turnId)
            return {
              status: 'unknown',
              delivery: 'current_turn',
              reason: 'NATIVE_RECEIPT_MISMATCH',
            };
          return { status: 'accepted', delivery: 'current_turn', native_message_id: turnId };
        } catch (error) {
          const code = (error as { rpcCode?: unknown }).rpcCode;
          if (code === -32601) {
            steeringUnsupported = true;
            return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED');
          }
          if (code === -32602) return rejectedInterjection('NATIVE_INPUT_REJECTED');
          return {
            status: 'unknown',
            delivery: 'current_turn',
            reason: 'NATIVE_RECEIPT_UNCONFIRMED',
          };
        }
      })();
      interjections.set(input.id, { text: input.text, result });
      return result;
    },
    close,
    async capabilities() {
      const supported = await capabilities();
      if (supported.plan)
        supported.plan = (await collaborationPresets().catch(() => [])).some(
          (item: { mode?: string }) => item.mode === 'plan',
        );
      return supported;
    },
    prompt: (turnOptions) => executeTurn(turnOptions),
    control: (controlOptions) =>
      executeTurn({ ...controlOptions, prompt: '' }, controlOptions.action),
  };
  let activated = false;
  const openSession = async (turnOptions: CodexRuntimeOptions, speculative=false): Promise<CodexRuntime> => {
    if (activated) {
      throw new Error('Prepared Codex runtime has already been activated.');
    }
    if (closed || closing) {
      throw new Error('Prepared Codex runtime is closed.');
    }
    activated = true;
    const previousDashboard = options.dashboard;
    options = turnOptions;
    if (options.dashboard !== previousDashboard) {
      try { dashboard?.dispose(); } catch {}
      dashboard = options.dashboard
        ? new CodexDashboardCollector({
            emit: options.dashboard,
            rpc: (method, params) => rpc(method, params, 8000),
          })
        : undefined;
    }
    developerInstructions = codexDeveloperInstructions({
      nativeControls: options.nativeControls,
      swarm: options.swarm,
    });
    initialPermissions = codexPermissionPlan(options.nativeControls, options.initialMode);
    permissionPlan = initialPermissions;
    effectiveModel = options.model;
    effectiveReasoningEffort = options.reasoningEffort;
    previousFastMode = options.nativeControls?.fast_mode;
    currentMode = options.initialMode ?? 'default';

    initializing = true;
    startupStderr = '';
    const abortActivation = () => {
      void close();
    };
    const activationSignal = options.signal;
    activationSignal?.addEventListener('abort', abortActivation, { once: true });
    try {
      if (activationSignal?.aborted) throw new Error('Cancelled before initialization.');
      if (options.fork && options.resume)
        forkUnavailable('A fork cannot also resume the source thread.');
      if (options.fork && !nativeForkSchema.parse(options.fork).before_turn_id) forkUnavailable();

      let read = bootRead;
      if (options.cwd !== bootCwd) {
        read = await readStartupConfiguration();
        startupConfigRead = { cwd: options.cwd, value: read };
        defaultModel=typeof read.config?.model==='string' && read.config.model ? read.config.model : undefined;
        defaultReasoningEffort=typeof read.config?.model_reasoning_effort==='string' ? read.config.model_reasoning_effort : null;
        if (typeof read.config?.service_tier === 'string') configuredServiceTier = read.config.service_tier;
      }

      let threadToolSupport: CodexThreadToolSupport = {
        resume_dynamic_tools: false,
        fork_dynamic_tools: false,
      };
      if (options.resume || options.fork)
        threadToolSupport = await codexThreadToolSupport({
          ...options,
          executable: spawnedExecutable,
          executableArgs: spawnedExecutableArgs,
          env: environment,
        });
      refreshThreadTools = options.fork
        ? threadToolSupport.fork_dynamic_tools
        : !options.resume || threadToolSupport.resume_dynamic_tools;
      if (options.fork)
        await assertCodexForkSupport({
          ...options,
          executable: spawnedExecutable,
          executableArgs: spawnedExecutableArgs,
          env: environment,
          boundary: options.fork.boundary,
        });

      if (options.swarm?.role === 'worker') assertCodexMultiAgentDisabled(read);
      const config: Record<string, unknown> = { ...codexConfigOverrides(options) };
      if (options.reasoningEffort) config.model_reasoning_effort = options.reasoningEffort;
      if (!options.nativeControls) {
        for (const name of Object.keys(read.config?.mcp_servers ?? {}))
          config['mcp_servers.' + name + '.enabled'] = false;
        for (const name of Object.keys(read.config?.plugins ?? {}))
          config['plugins.' + name + '.enabled'] = false;
      }
      if(options.nativeControls?.codex_permissions&&(options.resume||options.fork)){
        permissionProbe=true;
        try{permissionBaseline=await readCodexPermissionDefault((method,params)=>rpc(method,params,8000),{cwd:options.cwd,model:options.model,signal:options.signal});}
        finally{permissionProbe=false;}
        initialPermissions=codexPermissionPlan(options.nativeControls,options.initialMode,permissionBaseline);permissionPlan=initialPermissions;
      }
      const initialServiceTier = codexServiceTier(previousFastMode);
      const params = {
        cwd: options.cwd,
        model: options.model,
        ...codexPermissionThreadParams(initialPermissions),
        ...(initialServiceTier !== undefined ? { serviceTier: initialServiceTier } : {}),
        config,
        developerInstructions,
      };
      if(options.resume&&!speculative&&(await capabilities(options.signal)).native_goal_metadata){
        const persisted=await rpc('thread/goal/get',{threadId:options.resume},8000);
        if(persisted.goal?.status==='active'){
          const paused=await rpc('thread/goal/set',{threadId:options.resume,status:'paused',origin:'automatic'},8000);
          if(paused.goal?.threadId!==options.resume||paused.goal?.status!=='paused')throw Error('Codex did not disarm the persisted goal before restoring its thread.');
        }
      }
      if(speculative && options.resume){
        const latest=await rpc('thread/goal/get',{threadId:options.resume},5000);
        if(latest?.goal!==null)throw Error('A goal appeared before standby resume.');
      }
      if (options.resume || options.fork) options.progress?.('restoring_session');
      const dynamicTools = refreshThreadTools ? codexDynamicTools(options) : undefined;
      const openingThread = rpc(
        options.fork ? 'thread/fork' : options.resume ? 'thread/resume' : 'thread/start',
        options.fork
          ? {
              ...params,
              threadId: options.fork.source_native_session_id,
              ...(options.fork.boundary === 'after'
                ? { lastTurnId: options.fork.before_turn_id }
                : { beforeTurnId: options.fork.before_turn_id }),
              excludeTurns: true,
              deferGoalContinuation: true,
              ...(dynamicTools ? { dynamicTools } : {}),
            }
          : options.resume
            ? {
                ...params,
                threadId: options.resume,
                excludeTurns: true,
                ...(dynamicTools ? { dynamicTools } : {}),
              }
            : { ...params, dynamicTools, ephemeral: options.probeOnly ?? false },
      );
      options.startupTiming?.observe(options.resume ? 'thread_resume' : options.fork ? 'thread_fork' : 'thread_start', openingThread);
      const thread = await openingThread.catch((error) => {
        if (options.fork) forkUnavailable();
        throw error;
      });
      if (typeof thread.thread?.id !== 'string' || !thread.thread.id)
        throw new Error('Codex returned no native thread identity.');
      if (options.resume && thread.thread.id!==options.resume)
        throw Object.assign(new Error('Codex returned a different native thread.'),{code:'NATIVE_SESSION_MISMATCH'});
      if (speculative && (thread.thread.goal || thread.thread.status?.type!=='idle' ||
          (thread.cwd && !samePlatformPath(thread.cwd,options.cwd))))
        throw Error('Codex did not confirm an idle standby thread.');
      if (options.fork && thread.thread.id === options.fork.source_native_session_id)
        forkUnavailable();
      threadId = thread.thread.id;
      threadHasName = !!thread.thread.name;
      if (options.resume) {
        if (options.knownSubagents?.length) subagents.seedKnownChildren(options.knownSubagents);
        // Authoritatively recover persisted child thread ancestry after cold thread/resume.
        if (await codexThreadListAncestorSupport({
          ...options,
          executable: spawnedExecutable,
          executableArgs: spawnedExecutableArgs,
          env: environment,
          signal: options.signal,
        })) {
          const listing = rpc('thread/list', { ancestorThreadId: threadId, limit: 100 }, 5000);
          options.startupTiming?.observe('child_threads', listing);
          // Both reads follow the confirmed thread ID. Join both before admitting the prompt.
          options.onResumeConfiguration?.(readConfigurationState(options.signal, options.startupTiming).catch(() => undefined));
          const listed = await listing.catch((error) => {
            if (options.signal?.aborted || closed || closing) throw error;
            return null;
          });
          options.signal?.throwIfAborted();
          if (closed || closing) throw new Error('Codex runtime closed during initialization.');
          if (Array.isArray(listed?.data) && listed.data.length) {
            const discovered: SeededSubagent[] = [];
            for (const item of listed.data) {
              if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id || item.id === threadId) continue;
              const parentId =
                (typeof item.parentThreadId === 'string' && item.parentThreadId) ||
                (typeof item.source?.subAgent?.thread_spawn?.parent_thread_id === 'string' &&
                  item.source.subAgent.thread_spawn.parent_thread_id) ||
                threadId;
              const title =
                (typeof item.name === 'string' && item.name) ||
                (typeof item.agentNickname === 'string' && item.agentNickname) ||
                (typeof item.agentRole === 'string' && item.agentRole) ||
                undefined;
              discovered.push({
                native_id: item.id,
                parent_native_id: parentId,
                ...(title ? { title } : {}),
                ...(typeof item.preview === 'string' && item.preview ? { task: item.preview.slice(0, 4000) } : {}),
                ...(typeof item.model === 'string' && item.model ? { model: item.model } : {}),
                status: 'unknown',
              });
            }
            if (discovered.length) subagents.seedKnownChildren(discovered);
          }
        }
      }
      if(!options.resume&&!options.fork){currentMode='default';modeConfirmed=true;}
      else if(['default','plan'].includes(thread.collaborationMode?.mode)){currentMode=thread.collaborationMode.mode;modeConfirmed=true;}
      goalActive=thread.thread.goal?.status==='active';
      if(options.fork&&(await capabilities(options.signal)).native_goal_metadata){
        const inherited=await rpc('thread/goal/get',{threadId},8000);
        if(inherited.goal?.status==='active'){
          const paused=await rpc('thread/goal/set',{threadId,status:'paused',origin:'automatic'},8000);
          if(paused.goal?.threadId!==threadId||paused.goal?.status!=='paused')throw Error('Codex did not disarm the inherited branch goal.');
        }
        goalActive=false;
      }
      if (options.nativeControls)
        confirmedPermissions = confirmCodexPermissions(options.nativeControls?.codex_permissions?.mode==='default'&&(options.resume||options.fork)?{kind:'default'}:initialPermissions, thread);
      if(options.nativeControls?.codex_permissions?.mode==='default'&&!permissionBaseline){
        permissionBaseline=confirmedPermissions;permissionPlan=codexPermissionPlan(options.nativeControls,options.initialMode,permissionBaseline);
      }
      if (typeof thread.model === 'string') effectiveModel = thread.model;
      if (thread.serviceTier === null || typeof thread.serviceTier === 'string')
        effectiveServiceTier = thread.serviceTier;
      if(!defaultModel && options.model===undefined && !options.resume && !options.fork && typeof thread.model==='string')defaultModel=thread.model;
      if (!effectiveReasoningEffort && typeof thread.reasoningEffort === 'string')
        effectiveReasoningEffort = thread.reasoningEffort;
      inferenceConfirmed=typeof thread.model==='string' && (thread.reasoningEffort===null || typeof thread.reasoningEffort==='string');
      dashboard?.start(threadId!, typeof thread.model === 'string' ? thread.model : options.model);
      startupEvents.push({
        method: 'crossnode/sessionConfigured',
        params: {
          model: thread.model ?? null,
          modelProvider: thread.modelProvider ?? null,
          sandbox: thread.sandbox ?? null,
          approval_policy: thread.approvalPolicy ?? null,
          native_permissions_confirmed: matchesCodexPermissions(initialPermissions,confirmedPermissions),
          dynamic_tool_count: dynamicTools?.length ?? null,
          tool_catalog_source: refreshThreadTools ? 'current_adapter' : 'native_thread',
          tool_catalog_refreshed: refreshThreadTools,
          tool_catalog_version: refreshThreadTools ? toolCatalogVersion : null,
          adapter_tool_catalog_version: toolCatalogVersion,
        },
      });
      startupEvents.push({ method: 'thread/started', params: { thread: { id: threadId } } });
      if (codexThreadTitle(thread.thread.name, threadId))
        startupEvents.push({
          method: 'thread/name/updated',
          params: { threadId, threadName: thread.thread.name },
        });
      return runtimeHandle;
    } catch (error) {
      await close();
      throw mapStartupError(error);
    } finally {
      initializing = false;
      startupStderr = '';
      activationSignal?.removeEventListener('abort', abortActivation);
    }
  };
  // A prepared thread has no active Turn, bridge, grant or user input. Native
  // callbacks become visible to the caller only at the one-shot handoff.
  let standby: Promise<CodexConfigurationEvidence | undefined> | undefined;
  let standbyClaimed = false;
  const threadKey = (o: CodexRuntimeOptions) => JSON.stringify([
    o.executable,o.executableArgs??[],o.cwd,o.nativeConfig,o.nativeControls,o.initialMode??'default',
    o.model,o.reasoningEffort,o.subagentPolicy,o.webSearch,o.respectSystemProxy,o.resume,
  ]);
  const beginThread = (target: {kind:'fresh'} | {kind:'resume';thread_id:string}) => {
    if (standby || activated || singleTurn || options.fork || options.swarm || options.probeOnly ||
        options.bridge || options.initialMode==='plan' || options.resume ||
        (target.kind==='resume' && options.nativeControls?.codex_permissions)) return;
    const resume=target.kind==='resume'?target.thread_id:undefined;
    const signal=options.signal;
    const probe=async()=>{
      // Existing hooks may execute code on open or close. Old servers and
      // ambiguous discovery responses keep the original CLI-only warmup.
      const [hooks,baseline]=await Promise.all([
        rpc('hooks/list',{cwds:[bootCwd]},4000), readConfigurationState(signal)
      ]);
      const entry=hooks?.data?.[0];
      if (standbyClaimed || !baseline || hooks?.data?.length!==1 || typeof entry?.cwd!=='string' || !samePlatformPath(entry.cwd,bootCwd) ||
          !Array.isArray(entry.hooks) || !Array.isArray(entry.errors) || entry.errors.length ||
          entry.warnings?.length || entry.hooks.some((item:any)=>item?.enabled!==false &&
            !['preModelRequest','postModelRequest','preToolUse','permissionRequest','postToolUse','preCompact',
              'postCompact','userPromptSubmit','subagentStart','subagentStop','stop','interrupt'].includes(item?.eventName)))return;
      if (resume) {
        if (!(await capabilities(signal)).native_goal_metadata || standbyClaimed) return;
        const read=await rpc('thread/read',{threadId:resume,includeTurns:false},5000);
        if (standbyClaimed || read.thread?.id!==resume || read.thread?.status?.type!=='notLoaded' ||
            (typeof read.thread.cwd!=='string'||!samePlatformPath(read.thread.cwd,bootCwd)) || read.thread.goal) return;
        // A persisted active goal can continue on resume without turn/start.
        // Never pause or mutate a goal as a side effect of selecting a chat.
        const state=await rpc('thread/goal/get',{threadId:resume},5000);
        if (state?.goal!==null) return;
      }
      signal?.throwIfAborted();
      if (closed || closing || standbyClaimed) return;
      parked=true;
      await openSession({...initialOptions,resume},true);
      await notifications;
      if (goalActive || unsolicited || closed || closing) throw Error('Unexpected Codex standby activity.');
      return baseline;
    };
    standby=probe().catch(async()=>{
      if (parked) await close().catch(()=>{});
      return undefined;
    });
  };
  const activateSession = async(next:CodexRuntimeOptions):Promise<CodexRuntime>=>{
    if(standbyClaimed)throw Error('Prepared Codex runtime has already been activated.');
    standbyClaimed=true;
    // A foreground turn need not wait for a read-only eligibility probe.
    // beginThread observes standbyClaimed before issuing any opening RPC.
    if(!standby || !parked)return openSession(next);
    const cancel=()=>{void close();};
    next.signal?.addEventListener('abort',cancel,{once:true});
    try {
      next.signal?.throwIfAborted();
      let deadline:ReturnType<typeof setTimeout>|undefined;
      const budget=new Promise<undefined>(resolve=>{deadline=setTimeout(()=>resolve(undefined),1500);});
      const baseline=await observe(Promise.race([standby,budget]),next.signal).finally(()=>clearTimeout(deadline));
      if(!parked && !activated && !closed && !closing)return await openSession(next);
      const same=baseline && !next.fork && !next.swarm && !next.probeOnly && !goalActive &&
        !closed && !closing && threadKey(next)===threadKey(options) && !!threadId &&
        (!next.resume || threadId===next.resume);
      if(same) {
        // Never validate the handoff with the cached startup config/read.
        startupConfigRead=undefined;
        const actual=await readConfigurationState(next.signal,next.startupTiming);
        await notifications;
        next.signal?.throwIfAborted();
        if(actual && actual.stamp===baseline.stamp && !goalActive && !closed && !closing && !unsolicited){
          options=next;
          if (options.knownSubagents?.length) subagents.seedKnownChildren(options.knownSubagents);
          if (options.dashboard) {
            dashboard?.dispose();
            dashboard=new CodexDashboardCollector({emit:options.dashboard,rpc:(m,p)=>rpc(m,p,8000)});
            dashboard.start(threadId!,effectiveModel);
          }
          next.onResumeConfiguration?.(Promise.resolve(actual));
          parked=false;
          next.onThreadStandby?.(next.resume?'resume':'fresh');
          return runtimeHandle;
        }
      }
      await close();
      next.signal?.throwIfAborted();
      if(unsolicited)throw Error('Codex started unsolicited activity before the handoff.');
      // The standby never received turn/start. A changed selection/configuration
      // needs its own process under the actual input's full authority checks.
      next.onThreadStandby?.('cold');
      return await createRuntime(next,false);
    }catch(error){
      await close().catch(()=>{});
      throw error;
    }finally{
      next.signal?.removeEventListener('abort',cancel);
    }
  };
  return {
    beginThread,
    get alive() {
      return !closed && !closing;
    },
    get sessionId(): undefined {
      return undefined;
    },
    activateSession,
    close,
  };
}

/** Compatibility entry point for probes and existing one-shot execution runners. */
export async function runCodex(options: CodexRuntimeOptions & CodexRuntimePrompt) {
  const runtime = await createRuntime(
    {
      ...options,
      initialMode: options.mode ?? options.initialMode,
      progress: (phase) => {
        options.progress?.(phase);
        options.emit({ method: 'crossnode/runtimeProgress', params: { phase, provider: 'codex' } });
      },
    },
    true,
  );
  try {
    const result = await runtime.prompt(options);
    return { status: result.status, threadId: result.sessionId };
  } finally {
    await runtime.close();
  }
}
