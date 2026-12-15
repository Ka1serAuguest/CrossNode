// Owned by the coordinator. This worker never replays an accepted model prompt.
import type {NativeMetadata} from './native-metadata.ts';
import type {ClaudeContextReading} from './dashboard-claude.ts';
import * as fs from 'node:fs/promises';
import { statSync, watch } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { nativeControlsSchema, type NativeControls, type NativeApprovalHandler } from './native-controls.ts';
import { dshControlIntentSchema, type DshControlIntent } from './dsh-control-state.ts';
import { nativeApprovalBroker } from './native-approval.ts';
import { nativeUserInputBroker, type NativeUserInputHandler } from './native-user-input.ts';
import { nativeElicitationBroker, type NativeElicitationHandler } from './native-elicitation.ts';
import { nativeUserDialogBroker, type NativeUserDialogHandler } from './native-user-dialog.ts';
import { nativeAgentEnvironment } from './native-config.ts';
import { dshNativeResolutionOptions } from './dsh-native.ts';
import { nodeChildEnvironment, runtimeSettingsSchema } from './runtime-settings.ts';
import type { AutoCompactOption } from './inference-options.ts';
import { inlineMediaSchema, type InlineMedia, nativeImageInputsSchema, attachmentTransportLimits } from './image-input.ts';
import { TurnImageCache } from './turn-image-cache.ts';
import type { AgentImageInput } from './image-input.ts';
import type { BridgeClient } from '../../mcp-bridge/src/client.ts';
import { RuntimeBridgeGate } from './runtime-bridge-gate.ts';
import { StartupTiming } from './startup-timing.ts';
import { runtimeConfigurationSnapshot } from './runtime-config-stamp.ts';
import { claudeCatalogScopeStamp, readResidentClaudeCatalog, codexCatalogScopeStamp, readResidentCodexCatalog } from './resident-model-catalog.ts';
import { buildAntigravityResidentCatalog } from './antigravity-model-catalog.ts';
import { buildMinimaxResidentCatalog } from './minimax-model-catalog.ts';
import { buildZcodeResidentCatalog } from './zcode-model-catalog.ts';
import { buildGrokResidentCatalog } from './grok-model-catalog.ts';
import { nativeTitleEvent } from './native-title.ts';
import { codexConfigurationScopeSnapshot, type CodexConfigurationEvidence } from './codex-config-scope.ts';
import type { ModelCatalog } from './model-catalog.ts';
import type { AgentAccount } from './agent-account-contracts.ts';
import type { QuotaReaderResult } from './quota-reader-contract.ts';
import type { NativeMcpStatusResult, NativeMcpReconnectResult, NativeMcpReloadResult } from '../../contracts/src/native-mcp.ts';
import type { RuntimeMcpRequest } from './runtime-mcp-inbox.ts';
import type {NativeMcpOAuthResult} from '../../contracts/src/native-mcp-oauth.ts';
import {codexNativeGoalResultSchema,type CodexNativeGoalResult} from '../../contracts/src/codex-native-goal.ts';
import { unavailableMcpStatus } from './claude-mcp-control.ts';
import { sanitizeToolEvent } from '../../mcp-bridge/src/content.ts';
import { samePlatformPath } from './windows-control-platform.ts';
import { dashboardUpdateSchema } from '../../contracts/src/dashboard.ts';
import { runtimeFailure, runtimeFailurePhase } from './runtime-failure.ts';
import type { RuntimeFailurePhase } from './runtime-failure.ts';
import { nativeForkSchema } from './native-fork.ts';
import { seededSubagentSchema } from '../../contracts/src/native-subagents.ts';
import { RuntimeControlInbox } from './runtime-control.ts';
import { inheritRuntimeBootIdentity } from './runtime-lease.ts';
import { RuntimeShutdownInbox } from './runtime-shutdown.ts';
import { RuntimeIdleRetirementInbox, type IdleRetirementExpected } from './runtime-idle-retirement.ts';
import { RuntimeInterruptInbox, runtimeInterruptDoneSchema, codexInterruptDoneSchema } from './runtime-interrupt.ts';
import type { RuntimeInterruptResult, RuntimeInterruptRequest } from './runtime-interrupt.ts';
import { CompactReceiptCollector, persistCompactReceipt } from './compact-receipt.ts';
import {DurableRuntimeJournal} from './durable-runtime.ts';
import {observeDurableRuntime} from './durable-runtime-observer.ts';
import { RuntimeDirectorySignal } from './runtime-directory-signal.ts';
import { runtimePrewarmSchema, runtimePrewarmInputSchema, runtimePrewarmIdentity, RuntimePrewarmSlot, canFallbackClaudePrewarm, type RuntimePrewarmState, type PreparedSessionStarter } from './runtime-prewarm.ts';
import type { prepareAntigravityCrossnodePolicy } from './antigravity-runtime.ts';
import type {
  NativeInterjectionCapability,
  NativeInterjectionInput,
  NativeInterjectionResult,
} from './native-interjection.ts';

const absolutePath = z
  .string()
  .min(1)
  .refine((value) => path.isAbsolute(value));
if(process.argv[2]==='--observe'){
  await observeDurableRuntime(process.argv[3],process.argv[4],Number(process.argv[5]),Number(process.argv[6]));
  process.exit(0);
}
const bootstrap = z
  .object({
    command_file: absolutePath,
    runtime_directory: absolutePath,
    parent_stdin: z.boolean(),
    durable:z.boolean().optional(),
    prewarm: runtimePrewarmSchema.optional(),
    local_boot_identity: z.unknown().optional(),
    protocol_version: z.union([z.literal(2), z.literal(3)]).optional(),
    // Opt-in: older Hosts treat unknown worker frames as a protocol failure.
    model_catalog_seed: z.literal(true).optional(),
    initial_context: z.literal(true).optional(),
    safe_prewarm_expiry: z.literal(true).optional(),
    codex_system_proxy: z.literal(true).optional(),
    codex_proxy_scope: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
    idle_timeout_ms: z.number().int().min(1000).max(24 * 60 * 60 * 1000).optional(),
    control_lease: z
      .string()
      .regex(/^[a-f0-9]{48}$/)
      .optional(),
  })
  .strict()
  .parse(JSON.parse(await fs.readFile(process.argv[2], 'utf8')));
if (path.dirname(bootstrap.command_file) !== bootstrap.runtime_directory && !(process.platform === 'win32' && path.win32.resolve(path.dirname(bootstrap.command_file)).toLowerCase() === path.win32.resolve(bootstrap.runtime_directory).toLowerCase()))
  throw new Error('Runtime command must belong to its owned directory.');
if (bootstrap.protocol_version === 3 && !bootstrap.control_lease)
  throw new Error('Runtime control requires its own lease.');
if(bootstrap.durable&&(bootstrap.parent_stdin||bootstrap.protocol_version!==3||!bootstrap.control_lease))
  throw new Error('Durable runtime needs its own detached lease.');
if (bootstrap.prewarm && (bootstrap.protocol_version !== 3 || !bootstrap.control_lease))
  throw new Error('Runtime prewarm requires a v3 control lease.');
const journal=bootstrap.durable?new DurableRuntimeJournal(bootstrap.runtime_directory,bootstrap.control_lease!):undefined;
inheritRuntimeBootIdentity(bootstrap.local_boot_identity, !bootstrap.parent_stdin);
const turnImages = bootstrap.durable ? new TurnImageCache(bootstrap.control_lease!) : undefined;

async function respectSystemProxy(executable:string) {
  if (!bootstrap.codex_system_proxy || !bootstrap.codex_proxy_scope) return bootstrap.codex_system_proxy;
  // Recheck the remote registry and executable in the execution account.
  // A changed auto route must never inherit an earlier positive decision.
  const {codexSystemScope}=await import('./codex-network-probe.ts');
  return await codexSystemScope(executable).catch(()=>undefined)===bootstrap.codex_proxy_scope;
}

const commandIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/);
const commandSchema = z
  .object({
    id: commandIdSchema,
    input: z
      .object({
        provider: z.enum(['dsh', 'codex', 'claude', 'antigravity', 'minimax', 'zcode', 'grok']),
        executable: z.string().min(1),
        executable_args: z.array(z.string()).max(10).default([]),
        mcp_config: absolutePath,
        catalog_version_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
        prompt: z.string().min(1).max(100000),
        mode: z.enum(['default', 'plan']).optional(),
        native_controls: nativeControlsSchema.optional(),
        dsh_control_intent: dshControlIntentSchema.optional(),
        dsh_control_requested: dshControlIntentSchema.optional(),
        dsh_native_plan: z.boolean().optional(),
        native_goal: z.string().min(1).max(20000).optional(),
        request_thread_title: z.literal(true).optional(),
        native_goal_id: z.string().min(1).max(200).optional(),
        native_goal_action: z.literal('resume').optional(),
        execution_node: z.string().optional(),
        native_cwd: absolutePath.optional(),
        control: z.literal('compact').optional(),
        compact_instructions: z.string().trim().min(1).max(4000).optional(),
        images: nativeImageInputsSchema.default([]),
        media: z.array(inlineMediaSchema).optional(),
        image_refs: z.literal(true).optional(),
        catalog_hint: z.object({scope:z.unknown(),key:z.string().regex(/^sha256:[a-f0-9]{64}$/)}).strict().optional(),
        model: z.string().min(1).max(200).optional(),
        resume: z.string().min(1).max(200).optional(),
        fork: nativeForkSchema.optional(),
        known_subagents: z.array(seededSubagentSchema).max(256).optional(),
        runtime: runtimeSettingsSchema.optional(),
        dsh_lease_id: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,128}$/)
          .optional(),
      })
      .strict(),
  })
  .strict();
type Command = z.infer<typeof commandSchema>;
type TurnResult = { status: string; sessionId: string | null; reusable?: boolean;
  native_goal_result?:CodexNativeGoalResult;
  codex_interrupt_receipt?: {native_turn_id:string;interrupted:true};
  interrupt_receipt?: { cancelled_message_ids: string[]; native_input_id: string } };
interface Runtime {
  readAccount?(signal?:AbortSignal):Promise<AgentAccount>;
  readUsage?(signal?: AbortSignal): Promise<QuotaReaderResult | null>;
  readConfigurationState?(signal?:AbortSignal, timing?:StartupTiming):Promise<CodexConfigurationEvidence|undefined>;
  readModelCatalog?(signal?:AbortSignal):Promise<ModelCatalog|undefined>;
  prepareInitialContext?():Promise<(ClaudeContextReading & {native_session_id:string})|undefined>;
  readMetadata?(options?:{title?:boolean},signal?:AbortSignal):Promise<NativeMetadata|undefined>;
  readMcpStatus?(signal?:AbortSignal):Promise<NativeMcpStatusResult>;
  reconnectMcpServer?(name:string,signal?:AbortSignal):Promise<NativeMcpReconnectResult>;
  reloadMcpServers?(signal?:AbortSignal):Promise<NativeMcpReloadResult>;
  startMcpOAuth?(id:string,serverName:string,signal?:AbortSignal):Promise<NativeMcpOAuthResult>;
  interruptCurrent?(signal?: AbortSignal): Promise<{ status: 'stopped' | 'unconfirmed' | 'unsupported' | 'idle';
    reusable: boolean; sessionId: string | null; cancelledMessageIds: string[]; reason?: string }>;
  configureTurn?(settings: { model?: string; reasoningEffort?: string; subagentPolicy?: 'off' | 'balanced' | 'aggressive'; autoCompact?: AutoCompactOption }, signal: AbortSignal): Promise<boolean>;
  readonly alive: boolean;
  readonly idleForRetirement?: boolean;
  readonly modelCatalog?: ModelCatalog;
  readonly nativeSession?: Record<string, unknown>;
  readonly sessionId: string | null | undefined;
  readonly capabilities?:
    { compact: boolean; plan: boolean } | (() => Promise<{ compact: boolean; plan: boolean }>);
  readonly interjectionCapability?: NativeInterjectionCapability;
  interject?(input: NativeInterjectionInput): Promise<NativeInterjectionResult>;
  stopSubagent?(nativeId: string, signal?: AbortSignal, expectedAttemptId?: string): Promise<void>;
  controlGoal?(action:'pause'|'clear',signal?:AbortSignal,interrupt?:boolean):Promise<void>;
  prompt(options: {
    startupTiming?: StartupTiming;
    prompt: string;
    mode?: 'default' | 'plan';
    subagentPolicy?: 'off' | 'balanced' | 'aggressive';
    nativeControls?: NativeControls;
    nativeGoal?: string;
    nativeGoalId?:string;
    requestThreadTitle?: boolean;
    nativeInputId?:string;
    nativeGoalAction?: 'resume';
    controlIntent?: DshControlIntent;
    controlRequested?: DshControlIntent;
    nativePlan?: boolean;
    nativeApproval?: NativeApprovalHandler;
    nativeUserInput?: NativeUserInputHandler;
    nativeElicitation?: NativeElicitationHandler;
    nativeUserDialog?: NativeUserDialogHandler;
    images?: AgentImageInput[];
    media?: InlineMedia[];
    onSubmissionStarted?: () => void;
    signal: AbortSignal;
    emit: (event: Record<string, any>) => void;
    stderr?: (chunk: Buffer) => void;
    bridge?: BridgeClient;
  }): Promise<TurnResult>;
  control?(options: {
    action: 'compact';
    instructions?: string;
    signal: AbortSignal;
    emit: (event: Record<string, any>) => void;
    onSubmissionStarted?: () => void;
  }): Promise<TurnResult>;
  close(): Promise<void>;
}

const lifetime = new AbortController();
let runtime: Runtime | undefined;
let gate: RuntimeBridgeGate | undefined;
let catalogWatcher: ReturnType<typeof watch> | undefined;
type PreparedPrewarmValue =
  | {
      kind: 'claude';
      runtime: Runtime;
      gate: RuntimeBridgeGate;
      stamp: string;
      inferenceInvariantStamp: string;
      liveScope: string;
      close(): Promise<void>;
    }
  | { kind:'claude_history'; gate:RuntimeBridgeGate; close():Promise<void> }
  | {
      kind: 'session_starter';
      provider: 'codex' | 'antigravity' | 'grok' | 'minimax' | 'zcode';
      starter: PreparedSessionStarter<Runtime>;
      invariant: string;
      close(): Promise<void>;
    };
let prewarm: RuntimePrewarmSlot<PreparedPrewarmValue> | undefined;
let unsafeStandby=false;
function assertStandbyQuiet(){
  if(unsafeStandby)throw Object.assign(new Error('Unexpected activity on a parked Codex thread; input was not submitted.'),
    {code:'NATIVE_SESSION_MISMATCH'});
}
let prewarmWorkerTimer: ReturnType<typeof setTimeout> | undefined;
let idleExitTimer: ReturnType<typeof setTimeout> | undefined;
let initialCandidate: {runtime:Runtime;gate:RuntimeBridgeGate}|undefined;
let initialContextSettled = false;
let commandReading = false;
let commandAdmitted = false;
let activeId: string | undefined;
let dashboardSessionId: string | undefined;
let dashboardGeneration = 0;
let activeAbort: AbortController | undefined;
let promptActive = false;
let lastSignature = '';
const seen = new Set<string>();
let finishClosing: Promise<void> | undefined;
let shutdownInbox: RuntimeShutdownInbox | undefined;
let idleRetirementInbox: RuntimeIdleRetirementInbox | undefined;
let runtimeStamp: string | undefined;
let runtimeInferenceInvariant: string | undefined;
let runtimeLiveScope: string | null | undefined;
let runtimeCodexConfiguration: CodexConfigurationEvidence | undefined;
let catalogReader: (() => Promise<ModelCatalog | null>) | undefined;
let accountReader:((signal:AbortSignal)=>Promise<AgentAccount|null>)|undefined;
let quotaReader: ((signal: AbortSignal) => Promise<QuotaReaderResult | null>) | undefined;
const catalogSeededRuntimes = new WeakSet<Runtime>();
const catalogSeedingRuntimes = new WeakSet<Runtime>();
function seedInitializedCatalog(sessionId: string) {
  const owner = runtime, reader = catalogReader;
  if (bootstrap.protocol_version !== 3 || !bootstrap.model_catalog_seed ||
      !owner?.alive || (!owner.modelCatalog?.models.length && !owner.nativeSession) || !reader ||
      catalogSeededRuntimes.has(owner) || catalogSeedingRuntimes.has(owner)) return;
  catalogSeedingRuntimes.add(owner);
  // This uses the same configuration/credential/global-scope verification as
  // a resident read, but never delays the prompt, its output or owned shutdown.
  void reader().then(catalog => {
    if (!catalog || runtime !== owner || catalogReader !== reader || !owner.alive ||
        lifetime.signal.aborted || dashboardSessionId !== sessionId) return;
    write({ type: 'crossnode.runtime.model_catalog_seed', lease: bootstrap.control_lease,
      session_id: sessionId, global_scope: true, catalog });
    catalogSeededRuntimes.add(owner);
  }).catch(() => {
    // Optional display metadata must not fail, cancel or replay a user turn.
  }).finally(() => catalogSeedingRuntimes.delete(owner));
}
let mcpIdentity:{owner:Runtime;sessionId:string;input:Parameters<typeof runtimeConfigurationSnapshot>[0];stamp:string;scope:string|null|undefined}|undefined;
let mcpMaintenanceTask:Promise<void>|undefined;
async function currentMcpOwner(request:RuntimeMcpRequest,signal:AbortSignal) {
  const identity=mcpIdentity;
  if(!identity||identity.sessionId!==request.session_id||identity.owner!==runtime||!runtime?.alive||runtime.sessionId!==request.expected_native_session_id||lifetime.signal.aborted||signal.aborted)
    return null;
  // Codex status describes the exact thread's current connections. An explicit
  // reload is meant to read edited MCP configuration; ordinary turn reuse still
  // checks all configuration/requirements separately before granting tools.
  if(identity.input.provider==='codex')return identity;
  if(identity.input.provider==='zcode'||identity.input.provider==='grok'){
    const snapshot=await runtimeConfigurationSnapshot(identity.input);
    if(mcpIdentity!==identity||runtime!==identity.owner||!runtime.alive||runtime.sessionId!==request.expected_native_session_id||snapshot.stamp!==identity.stamp||signal.aborted||lifetime.signal.aborted)
      return null;
    return identity;
  }
  const [snapshot,scope]=await Promise.all([runtimeConfigurationSnapshot(identity.input),claudeCatalogScopeStamp(identity.input,{includeProjectSettings:true})]);
  if(mcpIdentity!==identity||runtime!==identity.owner||!runtime.alive||runtime.sessionId!==request.expected_native_session_id||!scope||scope!==identity.scope||snapshot.stamp!==identity.stamp||signal.aborted||lifetime.signal.aborted)
    return null;
  return identity;
}
async function readNativeMcp(request:RuntimeMcpRequest,signal:AbortSignal):Promise<NativeMcpStatusResult>{
  const owner=await currentMcpOwner(request,signal).catch(()=>null);
  if(!owner?.owner.readMcpStatus)return unavailableMcpStatus(request.expected_native_session_id??null,'NATIVE_MCP_RUNTIME_CHANGED');
  const value=await owner.owner.readMcpStatus(signal);
  if(await currentMcpOwner(request,signal).catch(()=>null)!==owner)return unavailableMcpStatus(request.expected_native_session_id??null,'NATIVE_MCP_RUNTIME_CHANGED');
  return activeId||mcpMaintenanceTask||gate?.poisoned?{...value,reconnect_allowed:false,...(value.reload_allowed!==undefined?{reload_allowed:false}:{}),...(value.oauth_login_allowed!==undefined?{oauth_login_allowed:false}:{}),reason:'NATIVE_MCP_RUNTIME_BUSY'}:value;
}
async function reconnectNativeMcp(request:RuntimeMcpRequest,signal:AbortSignal):Promise<NativeMcpReconnectResult>{
  const result=(status:NativeMcpReconnectResult['status'],reason:string):NativeMcpReconnectResult=>({status,reason,server_name:request.server_name!,native_session_id:request.expected_native_session_id??null});
  if(activeId||mcpMaintenanceTask||gate?.poisoned)return result('rejected','NATIVE_MCP_RUNTIME_BUSY');
  let release!:()=>void;
  mcpMaintenanceTask=new Promise<void>(resolve=>{release=resolve;});
  try{
    const owner=await currentMcpOwner(request,signal).catch(()=>null);
    if(!owner?.owner.reconnectMcpServer||activeId)return result('rejected','NATIVE_MCP_RUNTIME_CHANGED');
    const value=await owner.owner.reconnectMcpServer(request.server_name!,signal);
    if(await currentMcpOwner(request,signal).catch(()=>null)!==owner)return result(value.status==='rejected'?'rejected':'unknown','NATIVE_MCP_RUNTIME_CHANGED');
    return value;
  }finally{mcpMaintenanceTask=undefined;release();}
}
async function reloadNativeMcp(request:RuntimeMcpRequest,signal:AbortSignal):Promise<NativeMcpReloadResult>{
  const result=(status:NativeMcpReloadResult['status'],reason:string):NativeMcpReloadResult=>({status,reason,native_session_id:request.expected_native_session_id??null});
  if(activeId||mcpMaintenanceTask||gate?.poisoned)return result('rejected','NATIVE_MCP_RUNTIME_BUSY');
  let release!:()=>void;mcpMaintenanceTask=new Promise<void>(resolve=>{release=resolve;});
  try {
    const owner=await currentMcpOwner(request,signal).catch(()=>null);
    if(!owner?.owner.reloadMcpServers||activeId)return result('rejected','NATIVE_MCP_RUNTIME_CHANGED');
    const value=await owner.owner.reloadMcpServers(signal);
    if(await currentMcpOwner(request,signal).catch(()=>null)!==owner)return result(value.status==='rejected'?'rejected':'unknown','NATIVE_MCP_RUNTIME_CHANGED');
    return value;
  }finally{mcpMaintenanceTask=undefined;release();}
}
let interrupting: { session: string; requestId: string; task: Promise<RuntimeInterruptResult> } | undefined;
async function startNativeMcpOAuth(request:RuntimeMcpRequest,signal:AbortSignal):Promise<NativeMcpOAuthResult>{
  const result=(status:'rejected'|'unknown',reason:string):NativeMcpOAuthResult=>({status,reason,
    native_session_id:request.expected_native_session_id??null,server_name:request.server_name!});
  if(activeId||mcpMaintenanceTask||gate?.poisoned)return result('rejected','NATIVE_MCP_RUNTIME_BUSY');
  let release!:()=>void;mcpMaintenanceTask=new Promise<void>(resolve=>{release=resolve;});
  try {
    const owner=await currentMcpOwner(request,signal).catch(()=>null);
    if(!owner?.owner.startMcpOAuth||activeId)return result('rejected','NATIVE_MCP_RUNTIME_CHANGED');
    const value=await owner.owner.startMcpOAuth(request.id,request.server_name!,signal);
    if(await currentMcpOwner(request,signal).catch(()=>null)!==owner)return result(value.status==='rejected'?'rejected':'unknown','NATIVE_MCP_RUNTIME_CHANGED');
    return value;
  }finally{mcpMaintenanceTask=undefined;release();}
}
const currentInterrupt = () => interrupting;
async function interruptCurrent(request: RuntimeInterruptRequest): Promise<RuntimeInterruptResult> {
  if (!promptActive || activeId !== request.session_id || !activeAbort || activeAbort.signal.aborted ||
      !runtime?.interruptCurrent || lifetime.signal.aborted)
    return { status: 'rejected', reusable: false, reason: 'NO_INTERRUPTIBLE_TURN' };
  if (interrupting) return interrupting.session === request.session_id ? interrupting.task
    : { status: 'rejected', reusable: false, reason: 'NO_INTERRUPTIBLE_TURN' };
  const owner = runtime, turnAbort = activeAbort;
  // deactivate fences synchronously, then drains asynchronously. Send native
  // interrupt immediately instead of waiting behind a slow tool response.
  promptActive = false;
  const drained = gate!.deactivate();
  const pending = { session: request.session_id, requestId: request.id,
    task: Promise.resolve<RuntimeInterruptResult>({ status: 'unknown', reusable: false }) };
  interrupting = pending;
  pending.task = (async () => {
    const result = await owner.interruptCurrent!(lifetime.signal).catch(() => null);
    await drained;
    if (result?.status === 'stopped' && result.reusable && result.sessionId && owner.alive &&
        !lifetime.signal.aborted && !turnAbort.signal.aborted && !gate!.poisoned && runtime === owner)
      return { status: 'stopped' as const, reusable: true, native_session_id: result.sessionId };
    // Refusal or ambiguous native cancellation cannot leave a partly-cancelled
    // CLI available to the next prompt. Existing owned close remains fallback.
    turnAbort.abort();
    await owner.close();
    return { status: 'stopped' as const, reusable: false,
      ...(owner.sessionId ? { native_session_id: owner.sessionId } : {}), reason: 'NATIVE_INTERRUPT_FALLBACK' };
  })();
  void pending.task.catch(() => {});
  return pending.task;
}
const write = (value: unknown) => {
  if(journal)journal.append(value as Record<string,unknown>);
  else process.stdout.write(JSON.stringify(value) + '\n');
};
const stderr = (chunk: Buffer) => {
  if (activeId)
    write({
      type: 'crossnode.runtime.stderr',
      id: activeId,
      text: chunk.toString('utf8').slice(0, 65536),
    });
};
const controls =
  bootstrap.protocol_version === 3
    ? new RuntimeControlInbox({
        directory: bootstrap.runtime_directory,
        lease: bootstrap.control_lease!,
        emit: write,
        idleTouch: (session, native) => {
          if (bootstrap.durable && canRetireIdle({session_id:session,native_session_id:native})) scheduleIdleExit();
        },
        modelCatalog: () => catalogReader?.() ?? Promise.resolve(null),
        accountInfo:signal=>accountReader?.(signal) ?? Promise.resolve(null),
        quotaRead: (signal) => quotaReader?.(signal) ?? Promise.resolve(null),
        nativeMetadata: async(request,signal)=>{
          if(activeId||mcpMaintenanceTask)return null;
          const owner=await currentMcpOwner(request,signal).catch(()=>null);
          if(!owner?.owner.readMetadata)return null;
          const value=await owner.owner.readMetadata({title:request.action==='native_metadata_title'},signal);
          return !activeId&&await currentMcpOwner(request,signal).catch(()=>null)===owner?value??null:null;
        },
        mcpStatus:readNativeMcp,
        mcpReconnect:reconnectNativeMcp,
        mcpReload:reloadNativeMcp,
        mcpOAuthLogin:startNativeMcpOAuth,
        target: () =>
          !promptActive || interrupting || !activeId || !activeAbort || activeAbort.signal.aborted || !runtime
            ? null
            : {
                id: activeId,
                signal: activeAbort.signal,
                ...(runtime.stopSubagent ? {stopSubagent: (id: string, signal?: AbortSignal, attemptId?: string) => runtime!.stopSubagent!(id, signal, attemptId)} : {}),
                ...(runtime.controlGoal ? {controlGoal:(action:'pause'|'clear',signal?:AbortSignal,interrupt?:boolean)=>runtime!.controlGoal!(action,signal,interrupt)} : {}),
                capability: runtime.interjectionCapability ?? {
                  supported: false,
                  reason: 'UNSUPPORTED',
                },
                interject: (input) =>
                  runtime?.interject
                    ? runtime.interject(input)
                    : Promise.resolve({
                        status: 'rejected',
                        delivery: 'current_turn',
                        reason: 'UNSUPPORTED',
                      }),
              },
      })
    : undefined;
const close = () => {
  if (finishClosing) return finishClosing;
  lifetime.abort();
  clearTimeout(prewarmWorkerTimer);
  clearTimeout(idleExitTimer);
  activeAbort?.abort();
  shutdownInbox?.close();
  idleRetirementInbox?.close();
  interruptInbox?.close();
  finishClosing = (async () => {
    await controls?.close();
    await prewarm?.close({ drainPreparation: bootstrap.durable });
    await gate?.deactivate();
    await runtime?.close();
    await controls?.flushMcpOAuth();
    await gate?.close();
  })();
  return finishClosing;
};
const interruptInbox = bootstrap.protocol_version === 3 ? new RuntimeInterruptInbox({
  directory: bootstrap.runtime_directory, lease: bootstrap.control_lease!, interrupt: interruptCurrent, emit: write,
}) : undefined;
interruptInbox?.start();
const stop = () => {
  void close().catch(() => {});
};
const scheduleIdleExit = (delayMs = bootstrap.idle_timeout_ms) => {
  clearTimeout(idleExitTimer);
  idleExitTimer = undefined;
  if (!bootstrap.durable || typeof delayMs !== 'number' || lifetime.signal.aborted) return;
  idleExitTimer = setTimeout(() => {
    idleExitTimer = undefined;
    if (lifetime.signal.aborted) return;
    const canExit =
      retirementInputIdle() &&
      (!runtime || (runtime.alive && runtime.idleForRetirement !== false)) &&
      gate?.idleForRetirement !== false;
    if (canExit) {
      stop();
      return;
    }
    const baseMs = bootstrap.idle_timeout_ms ?? delayMs;
    scheduleIdleExit(Math.min(60_000, Math.max(1000, Math.trunc(baseMs / 4))));
  }, Math.max(1000, delayMs));
  idleExitTimer.unref();
};
const retirementInputIdle = (): boolean => {
  if (lifetime.signal.aborted || finishClosing || commandReading || commandAdmitted || activeId ||
      activeAbort || promptActive || mcpMaintenanceTask) return false;
  // A published but not yet observed input wins over cache retirement too.
  // Keep this final observation synchronous with stop()'s lifetime fence.
  try {
    const stat = statSync(bootstrap.command_file);
    if (!stat.isFile() || `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}` !== lastSignature) return false;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
  return true;
};
const canRetireIdle = (expected: IdleRetirementExpected): boolean => {
  if (!retirementInputIdle()) return false;
  if (expected.session_id === null) {
    const candidate = initialCandidate;
    if (candidate) {
      return !runtime && !dashboardSessionId && initialContextSettled &&
        candidate.runtime.alive && candidate.runtime.idleForRetirement === true && candidate.gate.idleForRetirement &&
        (candidate.runtime.sessionId ?? null) === expected.native_session_id;
    }
    return !runtime && !dashboardSessionId && initialContextSettled &&
      !!bootstrap.prewarm && (bootstrap.prewarm.input.provider !== 'claude' || !!bootstrap.prewarm.input.history_native_id) &&
      expected.native_session_id === null;
  }
  return expected.session_id === dashboardSessionId && !!expected.native_session_id &&
    runtime?.alive === true && runtime.sessionId === expected.native_session_id &&
    runtime.idleForRetirement === true && gate?.idleForRetirement === true;
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
if(!bootstrap.durable){process.once('SIGHUP', stop);process.stdout.on('error', stop);}
else {process.on('SIGHUP',()=>{});process.stdout.on('error',()=>{});}
if (bootstrap.parent_stdin) {
  process.stdin.resume();
  process.stdin.once('data', stop);
  process.stdin.once('end', stop);
}
if (bootstrap.protocol_version === 3) {
  shutdownInbox = await RuntimeShutdownInbox.open(bootstrap.runtime_directory, bootstrap.control_lease!, stop);
  if (lifetime.signal.aborted) shutdownInbox.close();
  idleRetirementInbox = await RuntimeIdleRetirementInbox.open(bootstrap.runtime_directory, bootstrap.control_lease!, canRetireIdle, stop);
  if (lifetime.signal.aborted) idleRetirementInbox.close();
}

async function create(
  input: Omit<Command['input'], 'prompt' | 'images'>,
  signal: AbortSignal,
  emit: (event: Record<string, any>) => void,
  preparing?: {gate: RuntimeBridgeGate; current(): boolean},
  options?: {
    startupTiming?: StartupTiming;
    onResumeConfiguration?: (reading: Promise<CodexConfigurationEvidence | undefined>) => void;
    adoptedStarter?: PreparedSessionStarter<Runtime>;
    onThreadStandby?: (kind:'fresh'|'resume'|'cold')=>void;
    preparedAntigravityPolicy?: Awaited<ReturnType<typeof prepareAntigravityCrossnodePolicy>>;
  },
): Promise<Runtime> {
  const generation = preparing ? 0 : ++dashboardGeneration;
  const bridgeGate = preparing?.gate ?? gate!;
  const environment = input.runtime
    ? await nativeAgentEnvironment(
        input.provider,
        input.runtime,
        process.env,
        input.provider === 'dsh' ? dshNativeResolutionOptions(input) : undefined,
      )
    : nodeChildEnvironment();
  const base = {
    accountChanged:()=>{if(dashboardSessionId&&!lifetime.signal.aborted)write({type:'crossnode.runtime.account_changed',lease:bootstrap.control_lease,id:dashboardSessionId,provider:input.provider});},
    mcpOAuthChanged:(id:string,result:NativeMcpOAuthResult)=>{void controls?.updateMcpOAuth(id,result).catch(()=>{});},
    dashboard: (update: unknown) => {
      const safe = dashboardUpdateSchema.safeParse(update);
      if (
        safe.success &&
        dashboardSessionId &&
        (preparing ? preparing.current() : generation === dashboardGeneration) &&
        !lifetime.signal.aborted
      )
        write({ type: 'crossnode.runtime.dashboard', id: dashboardSessionId, update: safe.data });
    },
    executable: input.executable,
    executableArgs: input.executable_args,
    // ACP project hooks are outside the Host approval channel. Keep agy in the
    // owned runtime workspace; the selected project is accessible only by MCP.
    cwd: input.provider === 'antigravity' || (input.provider === 'grok' && (!input.native_controls || input.native_controls.permission_mode === 'crossnode_read_only' || input.native_controls.permission_mode === 'read_only')) ? bootstrap.runtime_directory :
      input.native_controls ? (input.native_cwd ?? bootstrap.runtime_directory) : bootstrap.runtime_directory,
    imageOutputDir: bootstrap.runtime_directory,
    nativeControls: input.native_controls,
    initialMode: input.mode,
    model: input.model,
    resume: input.resume,
    fork: input.fork,
    reasoningEffort: input.runtime?.reasoning_effort,
    nativeConfig: input.runtime?.native_config,
    swarm: input.runtime?.swarm,
    signal,
    stderr,
    progress: (phase: 'starting_cli' | 'initializing_agent' | 'restoring_session' | 'forking_session') =>
      emit({ method: 'crossnode/runtimeProgress', params: { phase, provider: input.provider } }),
  };
  if (input.provider === 'dsh') {
    if (!input.runtime?.dsh)
      throw Object.assign(new Error('A controlled DSH configuration is required.'), {
        code: 'INVALID_CONFIG',
      });
    const { createDshRuntime } = await import('./dsh.ts');
    return createDshRuntime({
      ...base,
      mcpConfig: bridgeGate.mcpConfig,
      modelProvider: input.runtime.model_provider,
      subagentPolicy: input.runtime?.swarm?.role === 'worker' ? 'off' : input.runtime?.subagent_policy,
      controlIntent: input.dsh_control_intent,
      controlRequested: input.dsh_control_requested,
      nativePlan: input.dsh_native_plan,
      dsh: input.runtime.dsh,
      leaseId: input.dsh_lease_id,
      environment,
    });
  }
  if (input.provider === 'codex') {
    const codexOptions = {
      respectSystemProxy: await respectSystemProxy(input.executable),
      ...base,
      startupTiming: options?.startupTiming,
      onResumeConfiguration: options?.onResumeConfiguration,
      onThreadStandby: options?.onThreadStandby,
      env: environment,
      webSearch: input.runtime?.web_search,
      subagentPolicy: input.runtime?.swarm?.role === 'worker' ? ('off' as const) : input.runtime?.subagent_policy,
      knownSubagents: input.known_subagents,
      onIdleTitle: (title: string, nativeId: string) => {
        if (!dashboardSessionId || !bootstrap.control_lease || lifetime.signal.aborted ||
            generation !== dashboardGeneration || runtime?.sessionId !== nativeId) return false;
        write({ type: 'crossnode.runtime.native_title', lease: bootstrap.control_lease,
          id: dashboardSessionId, native_session_id: nativeId, title, native_title_source: 'provider' });
        return true;
      },
    };
    if (options?.adoptedStarter) {
      return options.adoptedStarter.activateSession(codexOptions);
    }
    const { createCodexRuntime } = await import('./codex.ts');
    return createCodexRuntime(codexOptions);
  }
  if (input.provider === 'antigravity') {
    if (preparing)
      throw Object.assign(new Error('Antigravity ACP prewarm is unavailable.'), {code:'AGENT_PLATFORM_UNSUPPORTED'});
    if (base.nativeConfig && base.nativeConfig.kind !== 'antigravity')
      throw Object.assign(new Error('Antigravity requires its own native configuration reference.'), {code:'INVALID_CONFIG'});
    let createdRuntime: Runtime | undefined;
    const antigravityOptions = {
      ...base,
      nativeConfig: base.nativeConfig,
      ...(options?.preparedAntigravityPolicy ? { preparedPolicy: options.preparedAntigravityPolicy } : {}),
      mcpConfig: bridgeGate.mcpConfig,
      env: environment,
      webSearch: (input.runtime?.web_search === 'live' ? 'live' : 'disabled') as 'live' | 'disabled',
      subagentPolicy: input.runtime?.subagent_policy,
      knownSubagents: input.known_subagents,
      onSessionInfo: (info: { sessionId: string; title: string }) => {
        if (activeId || !dashboardSessionId || !bootstrap.control_lease || lifetime.signal.aborted) return;
        const title = nativeTitleEvent(info.title, info.sessionId, 'provider');
        if (!title) return;
        write({
          type: 'crossnode.runtime.native_title',
          lease: bootstrap.control_lease,
          id: dashboardSessionId,
          native_session_id: title.native_session_id,
          title: title.title,
          native_title_source: 'provider',
        });
      },
      onAvailableCommands: () => {
        if (createdRuntime && runtime === createdRuntime && dashboardSessionId) {
          catalogSeededRuntimes.delete(createdRuntime);
          seedInitializedCatalog(dashboardSessionId);
        }
      },
    };
    if (options?.adoptedStarter) {
      createdRuntime = await options.adoptedStarter.activateSession(antigravityOptions);
      return createdRuntime;
    }
    const { createAntigravityRuntime } = await import('./antigravity-runtime.ts');
    createdRuntime = await createAntigravityRuntime(antigravityOptions);
    return createdRuntime;
  }
  if (input.provider === 'minimax') {
    if (preparing)
      throw Object.assign(new Error('MiniMax ACP prewarm is unavailable.'), { code: 'AGENT_PLATFORM_UNSUPPORTED' });
    if (base.nativeConfig && base.nativeConfig.kind !== 'minimax')
      throw Object.assign(new Error('MiniMax requires its own native configuration reference.'), { code: 'INVALID_CONFIG' });
    const minimaxOptions = {
      ...base,
      nativeConfig: base.nativeConfig,
      mcpConfig: bridgeGate.mcpConfig,
      env: environment,
      subagentPolicy: input.runtime?.swarm?.role === 'worker' ? ('off' as const) : input.runtime?.subagent_policy,
      onSessionInfo: (info: { sessionId: string; title: string }) => {
        if (activeId || !dashboardSessionId || !bootstrap.control_lease || lifetime.signal.aborted) return;
        const title = nativeTitleEvent(info.title, info.sessionId, 'provider');
        if (!title) return;
        write({
          type: 'crossnode.runtime.native_title',
          lease: bootstrap.control_lease,
          id: dashboardSessionId,
          native_session_id: title.native_session_id,
          title: title.title,
          native_title_source: 'provider',
        });
      },
    };
    if (options?.adoptedStarter) {
      return await options.adoptedStarter.activateSession(minimaxOptions);
    }
    const { createMinimaxRuntime } = await import('./minimax-runtime.ts');
    return createMinimaxRuntime(minimaxOptions);
  }
  if (input.provider === 'zcode') {
    if (preparing)
      throw Object.assign(new Error('ZCode app-server prewarm is unavailable.'), { code: 'AGENT_PLATFORM_UNSUPPORTED' });
    const { createZcodeRuntime } = await import('./zcode-runtime.ts');
    if (base.nativeConfig && base.nativeConfig.kind !== 'zcode')
      throw Object.assign(new Error('ZCode requires its own native configuration reference.'), { code: 'INVALID_CONFIG' });
    const zcodeOptions: import('./zcode-runtime.ts').ZcodeRuntimeOptions = {
      ...base,
      nativeConfig: base.nativeConfig,
      mcpConfig: bridgeGate.mcpConfig,
      env: environment,
      subagentPolicy: input.runtime?.swarm?.role === 'worker' ? 'off' : input.runtime?.subagent_policy,
      onSessionInfo: (info) => {
        if (activeId || !dashboardSessionId || !bootstrap.control_lease || lifetime.signal.aborted) return;
        const title = nativeTitleEvent(info.title, info.sessionId, 'provider');
        if (!title) return;
        write({
          type: 'crossnode.runtime.native_title',
          lease: bootstrap.control_lease,
          id: dashboardSessionId,
          native_session_id: title.native_session_id,
          title: title.title,
          native_title_source: 'provider',
        });
      },
    };
    if (options?.adoptedStarter) return options.adoptedStarter.activateSession(zcodeOptions);
    return createZcodeRuntime(zcodeOptions);
  }
  if (input.provider === 'grok') {
    if (preparing)
      throw Object.assign(new Error('Grok ACP prewarm is unavailable.'), { code: 'AGENT_PLATFORM_UNSUPPORTED' });
    if (base.nativeConfig && base.nativeConfig.kind !== 'grok')
      throw Object.assign(new Error('Grok requires its own native configuration reference.'), { code: 'INVALID_CONFIG' });
    const grokOptions = {
      ...base,
      nativeConfig: base.nativeConfig,
      mcpConfig: bridgeGate.mcpConfig,
      env: environment,
      subagentPolicy: input.runtime?.swarm?.role === 'worker' ? ('off' as const) : input.runtime?.subagent_policy,
      onSessionInfo: (info: { sessionId: string; title: string }) => {
        if (activeId || !dashboardSessionId || !bootstrap.control_lease || lifetime.signal.aborted) return;
        const title = nativeTitleEvent(info.title, info.sessionId, 'provider');
        if (!title) return;
        write({
          type: 'crossnode.runtime.native_title',
          lease: bootstrap.control_lease,
          id: dashboardSessionId,
          native_session_id: title.native_session_id,
          title: title.title,
          native_title_source: 'provider',
        });
      },
    };
    if (options?.adoptedStarter) {
      return options.adoptedStarter.activateSession(grokOptions);
    }
    const { createGrokRuntime } = await import('./grok-runtime.ts');
    return createGrokRuntime(grokOptions);
  }
  const createRuntime = preparing
    ? (await import('./claude-sdk-runtime.ts')).prepareClaudeSdkRuntime
    : (await import('./claude-runtime.ts')).createClaudeRuntime;
  return createRuntime({
    ...base,
    autoCompact: input.runtime?.auto_compact,
    nativeUserDialogSupported: !!input.native_controls && input.native_controls.permission_mode !== 'crossnode_read_only' && !input.runtime?.swarm?.unattended,
    mcpConfig: bridgeGate.mcpConfig,
    env: environment,
    webSearch: input.runtime?.web_search === 'disabled' ? 'disabled' : 'live',
    subagentPolicy: input.runtime?.swarm?.role === 'worker' ? 'off' : input.runtime?.subagent_policy,
  });
}

function startPrewarm() {
  if (!bootstrap.prewarm) return;
  const request = bootstrap.prewarm;
  let state: RuntimePrewarmState | undefined;
  const trySafeExpiry = (): boolean => {
    if (lifetime.signal.aborted) return true;
    if (!bootstrap.durable) {
      if (!runtime && !dashboardSessionId && retirementInputIdle()) { stop(); return true; }
      return false;
    }
    if (!runtime && !dashboardSessionId && retirementInputIdle() &&
        (state === 'failed' || state === 'discarded')) { stop(); return true; }
    if (!canRetireIdle({ session_id: null, native_session_id: initialCandidate?.runtime.sessionId ?? null })) return false;
    // Fence input before either timer can dispose the prepared native runtime.
    stop(); return true;
  };
  const expireWorker = () => {
    if (!bootstrap.safe_prewarm_expiry) { stop(); return; }
    if (trySafeExpiry() || lifetime.signal.aborted || runtime || dashboardSessionId) return;
    prewarmWorkerTimer = setTimeout(expireWorker, 1000); prewarmWorkerTimer.unref();
  };
  // A current Host protects ongoing initialization and native work. Older
  // Hosts retain their original fixed orphan-expiry behavior.
  prewarmWorkerTimer = setTimeout(expireWorker, Math.max(1, Math.min(300_000, request.expires_at - Date.now())));
  prewarmWorkerTimer.unref();
  const readInitialContext=async()=>{
    const candidate=initialCandidate;
    if(!bootstrap.initial_context||!candidate||lifetime.signal.aborted||activeId||dashboardSessionId)return;
    const value=await candidate.runtime.prepareInitialContext?.().catch(()=>undefined);
    if(lifetime.signal.aborted||activeId||dashboardSessionId||initialCandidate!==candidate)return;
    initialContextSettled=true;
    if(value&&candidate.runtime.alive&&!candidate.gate.poisoned){
      const {observed_at,model,native_session_id,...context}=value;
      write({type:'crossnode.runtime.initial_context',lease:bootstrap.control_lease,native_session_id,
        observed_at,context,...(model?{model}:{})});
    }else write({type:'crossnode.runtime.initial_context',lease:bootstrap.control_lease,
      status:'unavailable',reason:'INITIAL_CONTEXT_UNAVAILABLE'});
  };
  prewarm = new RuntimePrewarmSlot<PreparedPrewarmValue>({
    expiresAt: request.expires_at, signal: lifetime.signal,
    ...(bootstrap.safe_prewarm_expiry ? { tryExpire: trySafeExpiry } : {}),
    state: (nextState, reason) => {
      state=nextState;
      write({type:'crossnode.runtime.prewarm', state:nextState, ...(reason ? {reason} : {})});
      if(nextState==='ready')void readInitialContext();
      else if(nextState==='claimed'||nextState==='discarded'||nextState==='failed'){
        initialCandidate=undefined; initialContextSettled=false;
      }
    },
    prepare: async (signal, identify) => {
      if (request.input.provider === 'claude') {
        if (!request.input.mcp_config || !request.mcp) {
          throw new Error('Claude prewarm requires MCP metadata.');
        }
        const expected = path.join(bootstrap.runtime_directory, 'runtime-prewarm-mcp.json');
        if (!samePlatformPath(request.input.mcp_config, expected)) throw new Error('Invalid prewarm MCP template location.');
        if (request.input.history_native_id) {
          // Opening a real --resume or SDK startup may run session hooks. Park only
          // the owned worker, loaded adapter, configuration and inactive bridge.
          if (!bootstrap.durable || bootstrap.initial_context || request.input.native_cwd!==bootstrap.runtime_directory)
            throw Error('History preparation requires the original durable directory.');
          const [before] = await Promise.all([
            runtimePrewarmIdentity(request.input,request.mcp), import('./claude-runtime.ts')
          ]);
          identify(before.startupIdentity);
          signal.throwIfAborted();
          const bridge=await RuntimeBridgeGate.openTemplate(bootstrap.runtime_directory,request.mcp);
          initialContextSettled=true;
          const value:PreparedPrewarmValue={kind:'claude_history',gate:bridge,close:()=>bridge.close()};
          return {identity:before.identity,value,close:value.close};
        }
        const bytes = JSON.stringify({mcpServers:{crossnode:request.mcp}});
        try { await fs.writeFile(expected, bytes, {mode:0o600, flag:'wx'}); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const stat = await fs.lstat(expected);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 * 1024 ||
              (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) ||
              await fs.readFile(expected, 'utf8') !== bytes) throw new Error('Prewarm template changed.');
        }
        const before = await runtimePrewarmIdentity(request.input);
        identify(before.startupIdentity);
        signal.throwIfAborted();
        const preparedGate = await RuntimeBridgeGate.open(bootstrap.runtime_directory, request.input.mcp_config);
        let preparedRuntime: Runtime | undefined;
        try {
          preparedRuntime = await create({ ...request.input, mcp_config: request.input.mcp_config }, signal, () => {}, {
            gate: preparedGate, current: () => !!preparedRuntime && runtime === preparedRuntime,
          });
          signal.throwIfAborted();
          const identity = await runtimePrewarmIdentity(request.input);
          signal.throwIfAborted();
          if (identity.snapshot.startupInvariantStamp !== before.snapshot.startupInvariantStamp || identity.scope !== before.scope || !identity.scope)
            throw new Error('Configuration changed while preparing Claude.');
          const closePrepared = async () => {
            try { await preparedRuntime!.close(); } finally { await preparedGate.close(); }
          };
          const value: PreparedPrewarmValue = {
            kind: 'claude',
            runtime: preparedRuntime,
            gate: preparedGate,
            stamp: identity.snapshot.stamp,
            inferenceInvariantStamp: identity.snapshot.inferenceInvariantStamp,
            liveScope: identity.scope,
            close: closePrepared,
          };
          initialContextSettled=!bootstrap.initial_context;
          initialCandidate={runtime:preparedRuntime,gate:preparedGate};
          return { identity: identity.identity, value, close: closePrepared };
        } catch (error) {
          try { await preparedRuntime?.close(); } finally { await preparedGate.close(); }
          throw error;
        }
      }
      const provider = request.input.provider;
      const cwd =
        provider === 'antigravity' ||
        (provider === 'grok' &&
          (!request.input.native_controls ||
            request.input.native_controls.permission_mode === 'crossnode_read_only' ||
            request.input.native_controls.permission_mode === 'read_only'))
          ? bootstrap.runtime_directory
          : request.input.native_controls
            ? (request.input.native_cwd ?? bootstrap.runtime_directory)
            : bootstrap.runtime_directory;
      let before: Awaited<ReturnType<typeof runtimePrewarmIdentity>>;
      let starter: PreparedSessionStarter<Runtime>;
      if (provider === 'antigravity') {
        const nativeConfig = request.input.runtime?.native_config;
        if (nativeConfig && nativeConfig.kind !== 'antigravity') {
          throw Object.assign(new Error('Antigravity requires its own native configuration reference.'), { code: 'INVALID_CONFIG' });
        }
        const { prepareAntigravityCrossnodePolicy, prepareAntigravityRuntime } = await import('./antigravity-runtime.ts');
        let preparedPolicy: Awaited<ReturnType<typeof prepareAntigravityCrossnodePolicy>> | undefined;
        if (!nativeConfig?.gemini_dir) {
          preparedPolicy = await prepareAntigravityCrossnodePolicy({ nativeConfig, env: process.env });
        }
        const environment = request.input.runtime
          ? await nativeAgentEnvironment('antigravity', request.input.runtime, process.env)
          : nodeChildEnvironment();
        if (nativeConfig?.gemini_dir) {
          preparedPolicy = await prepareAntigravityCrossnodePolicy({ nativeConfig, env: environment });
        }
        before = await runtimePrewarmIdentity(request.input);
        identify(before.startupIdentity);
        signal.throwIfAborted();
        starter = await prepareAntigravityRuntime({
          executable: request.input.executable,
          executableArgs: request.input.executable_args,
          cwd,
          env: environment,
          nativeConfig,
          preparedPolicy,
          signal,
          stderr,
        });
      } else {
        before = await runtimePrewarmIdentity(request.input);
        identify(before.startupIdentity);
        signal.throwIfAborted();
        const environment = request.input.runtime
          ? await nativeAgentEnvironment(provider, request.input.runtime, process.env)
          : nodeChildEnvironment();
        signal.throwIfAborted();
        if (provider === 'codex') {
          const { prepareCodexRuntime } = await import('./codex.ts');
          starter = await prepareCodexRuntime({
            respectSystemProxy: await respectSystemProxy(request.input.executable),
            onUnsafeStandby: () => { unsafeStandby=true; },
            executable: request.input.executable,
            executableArgs: request.input.executable_args,
            cwd,
            model: request.input.model,
            reasoningEffort: request.input.runtime?.reasoning_effort,
            subagentPolicy: request.input.runtime?.swarm?.role === 'worker' ? ('off' as const) : request.input.runtime?.subagent_policy,
            webSearch: request.input.runtime?.web_search,
            env: environment,
            nativeConfig: request.input.runtime?.native_config,
            nativeControls: request.input.native_controls,
            swarm: request.input.runtime?.swarm,
            signal,
            stderr,
          });
        } else if (provider === 'zcode') {
          const nativeConfig = request.input.runtime?.native_config;
          if (nativeConfig && nativeConfig.kind !== 'zcode')
            throw Object.assign(new Error('ZCode requires its own native configuration reference.'),{code:'INVALID_CONFIG'});
          const {prepareZcodeRuntime}=await import('./zcode-runtime.ts');
          starter = await prepareZcodeRuntime({
            executable: request.input.executable, executableArgs: request.input.executable_args,
            cwd, env:environment, nativeConfig, nativeControls:request.input.native_controls, signal, stderr,
          });
        } else if (provider === 'minimax') {
          const nativeConfig = request.input.runtime?.native_config;
          if (nativeConfig && nativeConfig.kind !== 'minimax') {
            throw Object.assign(new Error('MiniMax requires its own native configuration reference.'), { code: 'INVALID_CONFIG' });
          }
          const { prepareMinimaxRuntime } = await import('./minimax-runtime.ts');
          starter = await prepareMinimaxRuntime({
            executable: request.input.executable,
            executableArgs: request.input.executable_args,
            cwd,
            env: environment,
            nativeConfig,
            nativeControls: request.input.native_controls,
            signal,
            stderr,
          });
        } else {
          const nativeConfig = request.input.runtime?.native_config;
          if (nativeConfig && nativeConfig.kind !== 'grok') {
            throw Object.assign(new Error('Grok requires its own native configuration reference.'), { code: 'INVALID_CONFIG' });
          }
          const { prepareGrokRuntime } = await import('./grok-runtime.ts');
          starter = await prepareGrokRuntime({
            executable: request.input.executable,
            executableArgs: request.input.executable_args,
            cwd,
            env: environment,
            nativeConfig,
            nativeControls: request.input.native_controls,
            signal,
            stderr,
          });
        }
      }
      try {
        signal.throwIfAborted();
        const after = await runtimePrewarmIdentity(request.input);
        signal.throwIfAborted();
        if (after.identity !== before.identity) {
          throw new Error('Configuration changed during prewarm.');
        }
        initialContextSettled = true;
        // Process readiness remains independent of native thread readiness.
        // The first compatible caller joins the same pending request.
        if(provider==='codex' && request.input.codex_thread)
          starter.beginThread?.(request.input.codex_thread);
        const closePrepared = () => starter.close();
        const value: PreparedPrewarmValue = {
          kind: 'session_starter',
          invariant: request.input.codex_thread ? after.snapshot.stamp : after.snapshot.inferenceInvariantStamp,
          provider,
          starter,
          close: closePrepared,
        };
        return { identity: after.identity, value, close: closePrepared };
      } catch (error) {
        await starter.close().catch(() => {});
        throw error;
      }
    },
  });
}

async function execute(command: Command): Promise<void> {
  let nativeGoalResult:CodexNativeGoalResult|undefined;
  const started = performance.now();
  const timing = new StartupTiming();
  let cli: 'resident' | 'prewarmed' | 'cold' | undefined;
  let threadStandby:'fresh'|'resume'|'cold'|undefined;
  let catalog: string | undefined;
  let inputAt: number | undefined;
  let reported = false;
  if (mcpMaintenanceTask) timing.observe('maintenance', mcpMaintenanceTask);
  await mcpMaintenanceTask;
  mcpIdentity=undefined;
  interrupting = undefined;
  activeId = command.id;
  const abort = new AbortController();
  activeAbort = abort;
  const cancel = () => abort.abort();
  lifetime.signal.addEventListener('abort', cancel, { once: true });
  let phase: RuntimeFailurePhase = 'preparing_bridge';
  const compactReceipt = bootstrap.control_lease && command.input.provider === 'claude' && command.input.control === 'compact'
    ? new CompactReceiptCollector() : undefined;
  let pendingCompactResult: Record<string, any> | undefined;
  let turnFinished = false;
  const emitNative = (event: Record<string, any>) => {
    if (turnFinished || activeId !== command.id) return;
    write({ type: 'crossnode.runtime.event', id: command.id, event: sanitizeToolEvent(event) });
  };
  const flushCompactResult = () => {
    if (!pendingCompactResult) return;
    const event = pendingCompactResult; pendingCompactResult = undefined;
    emitNative(event);
  };
  const emit = (event: Record<string, any>) => {
    // Piggyback on an existing receipt: no extra frame, journal flush or UI refresh.
    if (!reported && !command.input.control) {
      const progress = event.method === 'crossnode/runtimeProgress' && event.params?.phase === 'waiting_model' && !event.params.api_retry;
      const confirmed = inputAt !== undefined && progress && (command.input.provider === 'codex' || command.input.provider === 'claude' || command.input.provider === 'dsh');
      const startedTurn = event.method === 'crossnode/' + command.input.provider && event.params?.event === 'turn_started';
      if (confirmed || startedTurn || (progress && command.input.provider === 'dsh') || event.type === 'crossnode.error') {
        if (confirmed) timing.record('native_ack', inputAt!);
        reported = true;
        event = { ...event, startup_timing: { ms: timing.ms, failed: [...timing.failed], cli, catalog,
          ...(threadStandby && threadStandby!=='cold' ? {thread_standby:threadStandby} : {}),
          ...(cli && command.input.resume ? { resume: true } : {}) } };
      }
    }
    phase = runtimeFailurePhase(phase, event);
    compactReceipt?.observe(event);
    // Persist the confirmed control barrier before putting its result on a
    // fallible pipe. This never withholds ordinary message output or retries input.
    if (compactReceipt && event.type === 'result') pendingCompactResult = event;
    else emitNative(event);
    if (
      command.input.provider === 'antigravity' &&
      event.method === 'crossnode/antigravity' &&
      event.params?.event === 'turn_started' &&
      typeof event.params.sessionId === 'string' &&
      event.params.sessionId.length > 0 &&
      typeof event.params.nativeInputId === 'string' &&
      event.params.nativeInputId.length > 0
    ) {
      if (!command.input.control) emitNative({
        method: 'crossnode/promptAnchor',
        params: {
          provider: 'antigravity',
          native_session_id: event.params.sessionId,
          message_id: event.params.nativeInputId,
          prompt_sha256: 'sha256:' + createHash('sha256').update(command.input.prompt).digest('hex'),
        },
      });
      seedInitializedCatalog(command.id);
    }
    if (
      command.input.provider === 'minimax' &&
      event.method === 'crossnode/minimax' &&
      (event.params?.event === 'turn_started' || event.params?.event === 'session_started')
    ) {
      if (
        !command.input.control &&
        typeof event.params.sessionId === 'string' &&
        event.params.sessionId.length > 0 &&
        typeof event.params.nativeInputId === 'string' &&
        event.params.nativeInputId.length > 0
      ) {
        emitNative({
          method: 'crossnode/promptAnchor',
          params: {
            provider: 'minimax',
            native_session_id: event.params.sessionId,
            message_id: event.params.nativeInputId,
            prompt_sha256: 'sha256:' + createHash('sha256').update(command.input.prompt).digest('hex'),
          },
        });
      }
      seedInitializedCatalog(command.id);
    }
    if (
      command.input.provider === 'zcode' &&
      event.method === 'crossnode/zcode' &&
      (event.params?.event === 'turn_started' || event.params?.event === 'session_started')
    ) {
      if (
        !command.input.control &&
        typeof event.params.sessionId === 'string' &&
        event.params.sessionId.length > 0 &&
        typeof event.params.nativeInputId === 'string' &&
        event.params.nativeInputId.length > 0
      ) {
        emitNative({
          method: 'crossnode/promptAnchor',
          params: {
            provider: 'zcode',
            native_session_id: event.params.sessionId,
            message_id: event.params.nativeInputId,
            prompt_sha256: 'sha256:' + createHash('sha256').update(command.input.prompt).digest('hex'),
          },
        });
      }
      seedInitializedCatalog(command.id);
    }
    if (
      command.input.provider === 'grok' &&
      event.method === 'crossnode/grok' &&
      (event.params?.event === 'turn_started' || event.params?.event === 'session_started')
    ) {
      if (
        !command.input.control &&
        typeof event.params.sessionId === 'string' &&
        event.params.sessionId.length > 0 &&
        typeof event.params.nativeInputId === 'string' &&
        event.params.nativeInputId.length > 0
      ) {
        emitNative({
          method: 'crossnode/promptAnchor',
          params: {
            provider: 'grok',
            native_session_id: event.params.sessionId,
            message_id: event.params.nativeInputId,
            prompt_sha256: 'sha256:' + createHash('sha256').update(command.input.prompt).digest('hex'),
          },
        });
      }
      seedInitializedCatalog(command.id);
    }
    // An SDK spare has no session metadata before claim(). Its first confirmed
    // input anchor is a natural point to collect the now-initialized directory.
    if (event.method === 'crossnode/promptAnchor') seedInitializedCatalog(command.id);
  };
  let status = 'failed';
  let reusable = false;
  let submitted = false;
  let adoptedPrewarm = false;
  let adoptedStarter: PreparedSessionStarter<Runtime> | undefined;
  let adoptedInvariant: string | undefined;
  let historyBridge = false;
  let interruptProof: z.infer<typeof runtimeInterruptDoneSchema> | undefined;
  let codexInterruptProof: z.infer<typeof codexInterruptDoneSchema> | undefined;
  try {
    lifetime.signal.throwIfAborted();
    if (prewarm && !runtime) {
      const handoff = performance.now();
      if (command.input.provider === 'claude') {
        const history=bootstrap.prewarm?.input.history_native_id;
        const candidate = !runtime && command.input.resume===history && !command.input.fork && !command.input.control && !command.input.native_goal
          ? runtimePrewarmInputSchema.safeParse({provider: command.input.provider,
            executable: command.input.executable, executable_args: command.input.executable_args,
            history_native_id:history, mcp_config: command.input.mcp_config, native_controls: command.input.native_controls,
            native_cwd: command.input.native_cwd, model: command.input.model, runtime: command.input.runtime}) : undefined;
        const prepared = candidate?.success
          ? await prewarm.handoff(() => runtimePrewarmIdentity(candidate.data), abort.signal) : undefined;
        if (!candidate?.success) prewarm.discard();
        if (prepared) {
          if (history && prepared.kind==='claude_history' && !prepared.gate.poisoned) {
            gate=prepared.gate;
            historyBridge=true;
            emit({method:'crossnode/runtimeDecision',params:{decision:'reuse',provider:'claude',reason:'prewarmed_history_bridge'}});
          } else if (!history && prepared.kind === 'claude' && prepared.runtime.alive && !prepared.gate.poisoned) {
            runtime = prepared.runtime;
            gate = prepared.gate;
            runtimeStamp = prepared.stamp;
            runtimeInferenceInvariant = prepared.inferenceInvariantStamp;
            runtimeLiveScope = prepared.liveScope;
            adoptedPrewarm = true;
            emit({method:'crossnode/runtimeDecision', params:{decision:'reuse',provider:'claude',reason:'prewarmed_fresh_session'}});
          } else {
            await prepared.close().catch(() => {});
          }
        }
      } else if (
        !runtime && !command.input.fork && !command.input.control &&
        (command.input.provider === 'codex' || command.input.provider === 'antigravity' || command.input.provider === 'grok' || command.input.provider === 'minimax' || command.input.provider === 'zcode')
      ) {
        const target=bootstrap.prewarm?.input.codex_thread;
        const parsed = runtimePrewarmInputSchema.safeParse({
          ...(target && command.input.provider==='codex' && !command.input.native_goal && !command.input.native_goal_action &&
              command.input.mode!=='plan' ? {codex_thread:command.input.resume
                ? {kind:'resume',thread_id:command.input.resume} : {kind:'fresh'}} : {}),
          provider: command.input.provider,
          executable: command.input.executable,
          executable_args: command.input.executable_args ?? [],
          ...(command.input.native_controls ? { native_controls: command.input.native_controls } : {}),
          ...(command.input.native_cwd ? { native_cwd: command.input.native_cwd } : {}),
          ...(command.input.model ? { model: command.input.model } : {}),
          ...(command.input.runtime ? { runtime: command.input.runtime } : {}),
        });
        if (!parsed.success) {
          prewarm.discard();
        } else {
          const prepared = await prewarm.handoff(() => runtimePrewarmIdentity(parsed.data), abort.signal);
          if (prepared?.kind === 'session_starter' && prepared.provider === command.input.provider && prepared.starter.alive) {
            adoptedStarter = prepared.starter;
            adoptedInvariant = prepared.invariant;
            emit({
              method: 'crossnode/runtimeDecision',
              params: {
                decision: 'reuse',
                provider: command.input.provider,
                reason: command.input.resume ? 'prewarmed_resume_session' : 'prewarmed_fresh_session',
              },
            });
          } else if (prepared) {
            await prepared.close().catch(() => {});
          }
        }
      } else {
        prewarm.discard();
      }
      if (!adoptedStarter && bootstrap.prewarm?.input.codex_thread)
        await prewarm.close({drainPreparation:true});
      assertStandbyQuiet();
      timing.record('handoff', handoff);
    }
    emit({
      method: 'crossnode/runtimeProgress',
      params: { phase: 'preparing_bridge', provider: command.input.provider },
    });
    abort.signal.throwIfAborted();
    const bridgeStarted = performance.now();
    gate ??= await RuntimeBridgeGate.open(bootstrap.runtime_directory, command.input.mcp_config);
    // Only read configuration in parallel. Always finish activation before failure cleanup;
    // Antigravity must first install its policy below.
    const resident = runtime?.alive && !command.input.fork ? runtime : undefined;
    const readSnapshot = () => {
      const pending = runtimeConfigurationSnapshot(command.input);
      timing.observe('snapshot', pending);
      return pending;
    };
    const historySnapshot = historyBridge ? readSnapshot() : undefined;
    void historySnapshot?.catch(()=>{});
    const checking = resident && command.input.provider !== 'antigravity'
      ? readSnapshot().then(snapshot => {
          const canReuse = runtimeStamp === snapshot.stamp || (resident.configureTurn &&
            runtimeInferenceInvariant === snapshot.inferenceInvariantStamp && resident.sessionId &&
            command.input.resume === resident.sessionId);
          // A new read cannot prove equivalence if the last startup had no usable baseline.
          const evidence = command.input.provider === 'codex' && canReuse && runtimeCodexConfiguration &&
            runtimeLiveScope && resident.alive && !abort.signal.aborted
            ? resident.readConfigurationState?.(abort.signal, timing).catch(() => undefined) : undefined;
          return { snapshot, evidence };
        }) : undefined;
    // A failed bridge must not leave an unobserved configuration rejection.
    void checking?.catch(() => {});
    const bridge = await gate.activate(command.input.mcp_config, abort.signal, {
      mode: command.input.mode,
      // Codex dispatches dynamic tools directly through this epoch's BridgeClient.
      notifyCatalog: command.input.provider !== 'codex',
      catalogHint: command.input.catalog_hint,
      disableTools: !!command.input.control,
      catalogVersionHash: command.input.catalog_version_hash,
      ...(bootstrap.control_lease && path.basename(command.input.mcp_config) === 'runtime-' + bootstrap.control_lease + '.mcp.json'
        ? { turnTokenFile: path.join(bootstrap.runtime_directory, command.id + '.token') } : {}),
      onImageTransfer: activity => emit({method:'crossnode/imageTransferProgress',params:activity}),
    });
    timing.record('bridge', bridgeStarted);
    if (bootstrap.control_lease && !catalogWatcher) {
      try {
        catalogWatcher = watch(bootstrap.runtime_directory, { persistent: false }, (_, file) => {
          if (file === 'catalog-refresh-' + bootstrap.control_lease) void gate?.refreshToolCatalog();
        });
        catalogWatcher.on('error', () => { catalogWatcher?.close(); catalogWatcher = undefined; });
      } catch { /* Turn activation and browser_open still refresh without a filesystem watcher. */ }
    }
    phase = 'checking_configuration';
    let preparedAntigravityPolicy: Awaited<ReturnType<typeof prepareAntigravityCrossnodePolicy>> | undefined;
    if (command.input.provider === 'antigravity') {
      const native = command.input.runtime?.native_config;
      if (native && native.kind !== 'antigravity')
        throw Object.assign(new Error('Antigravity requires its own configuration.'), {code:'INVALID_CONFIG'});
      const {prepareAntigravityCrossnodePolicy} = await import('./antigravity-runtime.ts');
      // On a clean host without ~/.gemini yet, prepare the default namespace
      // before nativeAgentEnvironment checks existingDirectory; keep explicit
      // custom gemini_dir validated first so invalid paths still fail.
      if (!native?.gemini_dir) {
        preparedAntigravityPolicy = await prepareAntigravityCrossnodePolicy({nativeConfig:native,env:process.env});
      }
      const environment = command.input.runtime
        ? await nativeAgentEnvironment('antigravity', command.input.runtime) : nodeChildEnvironment();
      if (native?.gemini_dir) {
        preparedAntigravityPolicy = await prepareAntigravityCrossnodePolicy({nativeConfig:native,env:environment});
      }
    }
    const checked = await checking;
    const beforeInitialization = checked?.snapshot ?? await (historySnapshot ?? readSnapshot());
    const boundCodex = command.input.provider==='codex' && !!bootstrap.prewarm?.input.codex_thread;
    if (adoptedStarter && (command.input.provider==='zcode'||boundCodex) &&
        (!adoptedStarter.alive || adoptedInvariant!==(boundCodex?beforeInitialization.stamp:beforeInitialization.inferenceInvariantStamp))) {
      // The gate may have yielded after a successful handoff. No user input has been sent.
      await adoptedStarter.close();
      adoptedStarter=undefined;
      abort.signal.throwIfAborted();
      emit({method:'crossnode/runtimeDecision',params:{decision:'replace',provider:command.input.provider,reason:'configuration_changed'}});
    }
    let nextStamp = beforeInitialization.stamp;
    let nextInvariant = beforeInitialization.inferenceInvariantStamp;
    const catalogInput = {
      provider: command.input.provider, executable: command.input.executable,
      executable_args: command.input.executable_args, model: command.input.model,
      native_controls: command.input.native_controls, native_cwd: command.input.native_cwd,
      runtime: command.input.runtime,
    };
    const bindCatalog = (owner: Runtime, stamp: string, scope: string) => {
      if(command.input.provider==='codex') {
        const evidence=runtimeCodexConfiguration;
        if(!evidence || !owner.readConfigurationState || !owner.readModelCatalog)return;
        catalogReader=()=>readResidentCodexCatalog({input:catalogInput,stamp,scopeStamp:scope,
          configurationStamp:evidence.stamp,current:()=>runtime===owner&&owner.alive&&!lifetime.signal.aborted,
          configuration:()=>owner.readConfigurationState!(lifetime.signal),catalog:()=>owner.readModelCatalog!(lifetime.signal)});
        return;
      }
      if(command.input.provider==='antigravity') {
        catalogReader=async()=>{
          if(runtime!==owner||!owner.alive||lifetime.signal.aborted)return null;
          const current=await runtimeConfigurationSnapshot(catalogInput).catch(()=>null);
          if(!current||current.stamp!==stamp||runtime!==owner||!owner.alive||lifetime.signal.aborted)return null;
          return buildAntigravityResidentCatalog(owner.nativeSession);
        };
        seedInitializedCatalog(command.id);
        return;
      }
      if(command.input.provider==='minimax') {
        catalogReader=async()=>{
          if(runtime!==owner||!owner.alive||lifetime.signal.aborted)return null;
          const current=await runtimeConfigurationSnapshot(catalogInput).catch(()=>null);
          if(!current||current.stamp!==stamp||runtime!==owner||!owner.alive||lifetime.signal.aborted)return null;
          return buildMinimaxResidentCatalog(owner.nativeSession);
        };
        seedInitializedCatalog(command.id);
        return;
      }
      if(command.input.provider==='zcode') {
        catalogReader=async()=>{
          if(runtime!==owner||!owner.alive||lifetime.signal.aborted)return null;
          const current=await runtimeConfigurationSnapshot(catalogInput).catch(()=>null);
          if(!current||current.stamp!==stamp||runtime!==owner||!owner.alive||lifetime.signal.aborted)return null;
          return buildZcodeResidentCatalog(owner.nativeSession);
        };
        seedInitializedCatalog(command.id);
        return;
      }
      if(command.input.provider==='grok') {
        catalogReader=async()=>{
          if(runtime!==owner||!owner.alive||lifetime.signal.aborted)return null;
          const current=await runtimeConfigurationSnapshot(catalogInput).catch(()=>null);
          if(!current||current.stamp!==stamp||runtime!==owner||!owner.alive||lifetime.signal.aborted)return null;
          return owner.nativeSession ? buildGrokResidentCatalog(owner.nativeSession) : null;
        };
        seedInitializedCatalog(command.id);
        return;
      }
      catalogReader = () => readResidentClaudeCatalog({
        input: catalogInput, stamp, scopeStamp: scope,
        current: () => runtime === owner && owner.alive && !lifetime.signal.aborted,
        catalog: () => owner.modelCatalog,
      });
      seedInitializedCatalog(command.id);
    };
    const bindClaudeQuotaReader = (
      owner: Runtime,
      expected: string,
      expectedScope: string | null | undefined,
    ) => {
      if (command.input.provider !== 'claude' || !owner.readUsage || !expectedScope) {
        quotaReader = undefined;
        return;
      }
      quotaReader = async (requestSignal) => {
        const signal = AbortSignal.any([lifetime.signal, requestSignal]);
        const valid = async () => {
          if (
            runtime !== owner ||
            !owner.alive ||
            lifetime.signal.aborted ||
            signal.aborted ||
            runtimeStamp !== expected ||
            runtimeLiveScope !== expectedScope
          )
            return false;
          const [snapshot, liveScope] = await Promise.all([
            runtimeConfigurationSnapshot(catalogInput).catch(() => null),
            claudeCatalogScopeStamp(catalogInput, { includeProjectSettings: true }).catch(() => null),
          ]);
          return (
            !signal.aborted &&
            !lifetime.signal.aborted &&
            runtime === owner &&
            owner.alive &&
            runtimeStamp === expected &&
            runtimeLiveScope === expectedScope &&
            snapshot?.stamp === expected &&
            liveScope === expectedScope
          );
        };
        try {
          if (!(await valid())) return null;
          const result = await owner.readUsage!(signal);
          if (!result) return null;
          return (await valid()) ? result : null;
        } catch {
          return null;
        }
      };
    };
    if(command.input.provider==='codex' && runtime?.alive && !command.input.fork) {
      const evidence=await checked?.evidence;
      const scope=evidence ? await codexCatalogScopeStamp(catalogInput,{includeProjectSettings:true,evidence}).catch(()=>null) : null;
      abort.signal.throwIfAborted();
      const unchanged=!!scope && scope===runtimeLiveScope && !!evidence && evidence.stamp===runtimeCodexConfiguration?.stamp;
      if(unchanged && runtime.configureTurn && !command.input.fork && runtimeStamp!==nextStamp &&
          runtimeInferenceInvariant===nextInvariant && runtime.sessionId && command.input.resume===runtime.sessionId) {
        catalogReader=undefined;
        const configured=await runtime.configureTurn({model:command.input.model,reasoningEffort:command.input.runtime?.reasoning_effort,subagentPolicy:command.input.runtime?.swarm?.role==='worker'?'off':(command.input.runtime?.subagent_policy??'balanced')},abort.signal).catch(()=>false);
        abort.signal.throwIfAborted();
        if (configured && runtime.alive) {
          const [after, afterEvidence] = await Promise.all([
            readSnapshot(), runtime.readConfigurationState?.(abort.signal, timing).catch(()=>undefined),
          ]);
          const afterScope = afterEvidence ? await codexConfigurationScopeSnapshot(catalogInput, afterEvidence).catch(()=>null) : null;
          abort.signal.throwIfAborted();
          if (runtime.alive && after.stamp === nextStamp && afterEvidence?.stamp === evidence.stamp && afterScope?.stamp === scope) {
            runtimeStamp = nextStamp;
            if (!afterScope.hasProjectSettings) bindCatalog(runtime, nextStamp, afterScope.stamp);
            emit({method:'crossnode/runtimeDecision',params:{decision:'reconfigure',provider:'codex',reason:'inference_settings_changed'}});
          }
        }
      }
      if(!unchanged)runtimeStamp=undefined;
    }
    if (command.input.provider === 'claude' && runtime?.alive && runtime.configureTurn &&
        !command.input.fork && runtimeStamp !== nextStamp && runtimeInferenceInvariant === nextInvariant &&
        runtime.sessionId && command.input.resume === runtime.sessionId) {
      const scope = beforeInitialization.claudeScope?.stamp;
      if (scope && scope === runtimeLiveScope) {
        // No user frame has been submitted. A refused or uncertain control is
        // safe to fall back only after closing this exact owned CLI below.
        catalogReader = undefined;
        quotaReader = undefined;
        const configured = await runtime.configureTurn({ model: command.input.model,
          reasoningEffort: command.input.runtime?.reasoning_effort,
          subagentPolicy: command.input.runtime?.swarm?.role === 'worker' ? 'off' : (command.input.runtime?.subagent_policy ?? 'balanced') }, abort.signal).catch(() => false);
        abort.signal.throwIfAborted();
        const after = await runtimeConfigurationSnapshot(command.input);
        if (after.stamp !== nextStamp || after.claudeScope?.stamp !== scope)
          throw Object.assign(new Error('Claude configuration changed during inference preparation.'), { code: 'NATIVE_CONFIGURATION_CHANGED' });
        if (configured && runtime.alive) {
          runtimeStamp = nextStamp;
          if (!after.claudeScope.hasProjectSettings) bindCatalog(runtime, nextStamp, scope);
          emit({ method: 'crossnode/runtimeDecision', params: {
            decision: 'reconfigure', provider: 'claude', reason: 'inference_settings_changed',
          } });
        }
      }
    }
    if (command.input.provider === 'antigravity' && runtime?.alive && runtime.configureTurn &&
        !command.input.fork && runtimeStamp !== nextStamp && runtimeInferenceInvariant === nextInvariant &&
        runtime.sessionId && command.input.resume === runtime.sessionId) {
      catalogReader = undefined;
      const configured = await runtime.configureTurn({
        model: command.input.model,
        reasoningEffort: command.input.runtime?.reasoning_effort,
        subagentPolicy: command.input.runtime?.swarm?.role === 'worker' ? 'off' : (command.input.runtime?.subagent_policy ?? 'balanced'),
      }, abort.signal).catch(() => false);
      abort.signal.throwIfAborted();
      const after = await runtimeConfigurationSnapshot(command.input);
      if (after.stamp !== nextStamp)
        throw Object.assign(new Error('Antigravity configuration changed during inference preparation.'), { code: 'NATIVE_CONFIGURATION_CHANGED' });
      if (configured && runtime.alive) {
        runtimeStamp = nextStamp;
        bindCatalog(runtime, nextStamp, 'antigravity');
        emit({
          method: 'crossnode/runtimeDecision',
          params: { decision: 'reconfigure', provider: 'antigravity', reason: 'inference_settings_changed' },
        });
      }
    }
    if (command.input.provider === 'minimax' && runtime?.alive && runtime.configureTurn &&
        !command.input.fork && runtimeStamp !== nextStamp && runtimeInferenceInvariant === nextInvariant &&
        runtime.sessionId && command.input.resume === runtime.sessionId) {
      catalogReader = undefined;
      const configured = await runtime.configureTurn({
        model: command.input.model,
        reasoningEffort: command.input.runtime?.reasoning_effort,
        subagentPolicy: command.input.runtime?.swarm?.role === 'worker' ? 'off' : (command.input.runtime?.subagent_policy ?? 'balanced'),
      }, abort.signal).catch(() => false);
      abort.signal.throwIfAborted();
      const after = await runtimeConfigurationSnapshot(command.input);
      if (after.stamp !== nextStamp)
        throw Object.assign(new Error('MiniMax configuration changed during inference preparation.'), { code: 'NATIVE_CONFIGURATION_CHANGED' });
      if (configured && runtime.alive) {
        runtimeStamp = nextStamp;
        bindCatalog(runtime, nextStamp, 'minimax');
        emit({
          method: 'crossnode/runtimeDecision',
          params: { decision: 'reconfigure', provider: 'minimax', reason: 'inference_settings_changed' },
        });
      }
    }
    if (command.input.provider === 'zcode' && runtime?.alive && runtime.configureTurn &&
        !command.input.fork && runtimeStamp !== nextStamp && runtimeInferenceInvariant === nextInvariant &&
        runtime.sessionId && command.input.resume === runtime.sessionId) {
      catalogReader = undefined;
      const configured = await runtime.configureTurn({
        model: command.input.model,
        reasoningEffort: command.input.runtime?.reasoning_effort,
        subagentPolicy: command.input.runtime?.swarm?.role === 'worker' ? 'off' : (command.input.runtime?.subagent_policy ?? 'balanced'),
      }, abort.signal).catch(() => false);
      abort.signal.throwIfAborted();
      const after = await runtimeConfigurationSnapshot(command.input);
      if (after.stamp !== nextStamp)
        throw Object.assign(new Error('ZCode configuration changed during inference preparation.'), { code: 'NATIVE_CONFIGURATION_CHANGED' });
      if (configured && runtime.alive) {
        runtimeStamp = nextStamp;
        bindCatalog(runtime, nextStamp, 'zcode');
        emit({
          method: 'crossnode/runtimeDecision',
          params: { decision: 'reconfigure', provider: 'zcode', reason: 'inference_settings_changed' },
        });
      }
    }
    if (command.input.provider === 'grok' && runtime?.alive && runtime.configureTurn &&
        !command.input.fork && runtimeStamp !== nextStamp && runtimeInferenceInvariant === nextInvariant &&
        runtime.sessionId && command.input.resume === runtime.sessionId) {
      catalogReader = undefined;
      const configured = await runtime.configureTurn({
        model: command.input.model,
        reasoningEffort: command.input.runtime?.reasoning_effort,
        subagentPolicy: command.input.runtime?.swarm?.role === 'worker' ? 'off' : (command.input.runtime?.subagent_policy ?? 'balanced'),
      }, abort.signal).catch(() => false);
      abort.signal.throwIfAborted();
      const after = await runtimeConfigurationSnapshot(command.input);
      if (after.stamp !== nextStamp)
        throw Object.assign(new Error('Grok configuration changed during inference preparation.'), { code: 'NATIVE_CONFIGURATION_CHANGED' });
      if (configured && runtime.alive) {
        runtimeStamp = nextStamp;
        bindCatalog(runtime, nextStamp, 'grok');
        emit({
          method: 'crossnode/runtimeDecision',
          params: { decision: 'reconfigure', provider: 'grok', reason: 'inference_settings_changed' },
        });
      }
    }
    if (command.input.provider === 'dsh' && runtime?.alive && runtime.configureTurn &&
        !command.input.fork && runtimeStamp !== nextStamp && runtimeInferenceInvariant === nextInvariant &&
        runtime.sessionId && command.input.resume === runtime.sessionId) {
      const configured = await runtime.configureTurn({
        model: command.input.model,
        reasoningEffort: command.input.runtime?.reasoning_effort,
        subagentPolicy: command.input.runtime?.swarm?.role === 'worker' ? 'off' : (command.input.runtime?.subagent_policy ?? 'balanced'),
      }, abort.signal).catch(() => false);
      abort.signal.throwIfAborted();
      const after = await runtimeConfigurationSnapshot(command.input);
      if (after.stamp !== nextStamp)
        throw Object.assign(new Error('DSH configuration changed during inference preparation.'), { code: 'NATIVE_CONFIGURATION_CHANGED' });
      if (configured && runtime.alive) {
        runtimeStamp = nextStamp;
        emit({
          method: 'crossnode/runtimeDecision',
          params: { decision: 'reconfigure', provider: 'dsh', reason: 'inference_settings_changed' },
        });
      }
    }
    if (runtime && (!runtime.alive || runtimeStamp !== nextStamp || command.input.fork)) {
      emit({ method: 'crossnode/runtimeDecision', params: {
        decision: 'replace', provider: command.input.provider,
        reason: !runtime.alive ? 'dead' : command.input.fork ? 'fork' : 'configuration_changed',
      } });
      dashboardGeneration++;
      catalogReader = undefined;
      quotaReader = undefined;
      await runtime.close();
      runtime = undefined;
    }
    const reusedRuntime = Boolean(runtime);
    if (runtime) cli = adoptedPrewarm ? 'prewarmed' : 'resident';
    if (runtime)
      emit({
        method: 'crossnode/runtimeProgress',
        params: { phase: 'reusing_runtime', provider: command.input.provider },
      });
    if (!runtime) {
      dashboardSessionId = command.id;
      phase = 'preparing_agent';
      const initialScope = beforeInitialization.claudeScope;
      assertStandbyQuiet();
      const starterToAdopt = adoptedStarter;
      let resumeConfiguration: Promise<CodexConfigurationEvidence | undefined> | undefined;
      runtime = await create(command.input, abort.signal, emit, undefined, {
        startupTiming: timing,
        onResumeConfiguration: reading => { resumeConfiguration = reading; },
        onThreadStandby: kind => { threadStandby=kind; },
        ...(starterToAdopt ? { adoptedStarter: starterToAdopt } : {}),
        ...(preparedAntigravityPolicy ? { preparedAntigravityPolicy } : {}),
      });
      cli = starterToAdopt && threadStandby!=='cold' ? 'prewarmed' : 'cold';
      adoptedStarter = undefined;
      if(command.input.provider==='codex') {
        runtimeCodexConfiguration = await (resumeConfiguration ??
          runtime.readConfigurationState?.(abort.signal, timing).catch(() => undefined));
        abort.signal.throwIfAborted();
        const scope = runtimeCodexConfiguration
          ? await codexConfigurationScopeSnapshot(catalogInput, runtimeCodexConfiguration).catch(() => null) : null;
        runtimeLiveScope = scope?.stamp ?? null;
        if (scope && !scope.hasProjectSettings) bindCatalog(runtime, nextStamp, scope.stamp);
      }
      if (command.input.provider === 'claude') {
        // A startup credential refresh belongs to the CLI that just loaded it.
        // Establish that baseline only after its successful initialization;
        // never absorb settings/executable changes or later prompt-side writes.
        const initialized = await runtimeConfigurationSnapshot(command.input);
        if (initialized.startupInvariantStamp === beforeInitialization.startupInvariantStamp) {
          nextStamp = initialized.stamp;
          nextInvariant = initialized.inferenceInvariantStamp;
        }
        const scope = initialized.claudeScope;
        runtimeLiveScope = scope && scope.stamp === initialScope?.stamp ? scope.stamp : null;
        if (runtimeLiveScope && !scope?.hasProjectSettings && !initialScope?.hasProjectSettings)
          bindCatalog(runtime, nextStamp, runtimeLiveScope);
      }
      if (command.input.provider === 'antigravity') {
        bindCatalog(runtime, nextStamp, 'antigravity');
      }
      if (command.input.provider === 'minimax') {
        bindCatalog(runtime, nextStamp, 'minimax');
      }
      if (command.input.provider === 'zcode') {
        bindCatalog(runtime, nextStamp, 'zcode');
      }
      if (command.input.provider === 'grok') {
        bindCatalog(runtime, nextStamp, 'grok');
      }
    }
    runtimeStamp = nextStamp;
    runtimeInferenceInvariant = nextInvariant;
    if(command.input.provider==='codex'&&runtime?.readAccount) {
      const owner=runtime,evidence=runtimeCodexConfiguration,expected=nextStamp;
      accountReader=async(requestSignal)=>{
        const signal=AbortSignal.any([lifetime.signal,requestSignal]);
        const valid=async()=>{
          if(runtime!==owner||!owner.alive||signal.aborted||!evidence)return false;
          const [snapshot,current]=await Promise.all([runtimeConfigurationSnapshot(catalogInput),owner.readConfigurationState?.(signal)]);
          return !signal.aborted&&runtime===owner&&owner.alive&&snapshot.stamp===expected&&current?.stamp===evidence.stamp&&!current.hasProjectSettings;
        };
        try{if(!await valid())return null;const account=await owner.readAccount!(signal);return await valid()?account:null;}catch{return null;}
      };
    }
    if (adoptedPrewarm && reusedRuntime && beforeInitialization.claudeScope && !beforeInitialization.claudeScope.hasProjectSettings)
      bindCatalog(runtime, nextStamp, beforeInitialization.claudeScope.stamp);
    if (command.input.provider === 'claude' && runtime?.readUsage) {
      bindClaudeQuotaReader(runtime, nextStamp, runtimeLiveScope);
    } else {
      quotaReader = undefined;
    }
    if(['claude','codex','zcode','grok'].includes(command.input.provider))mcpIdentity={owner:runtime,sessionId:command.id,input:catalogInput,stamp:nextStamp,scope:runtimeLiveScope};
    lifetime.signal.throwIfAborted();
    if (command.input.control || command.input.mode === 'plan') {
      const caps =
        typeof runtime.capabilities === 'function'
          ? await runtime.capabilities()
          : runtime.capabilities;
      // ACP command announcements are asynchronous. Antigravity, MiniMax, and ZCode control methods own their preflight.
      if (command.input.control ? !runtime.control || (command.input.provider !== 'antigravity' && command.input.provider !== 'minimax' && command.input.provider !== 'zcode' && command.input.provider !== 'grok' && !caps?.compact) : !caps?.plan)
        throw Object.assign(
          new Error('This installed Agent version does not expose the requested session control.'),
          { code: 'SESSION_CONTROL_UNSUPPORTED' },
        );
    }
    // Claude confirms the actual stdin boundary after image/permission preflight.
    // Other adapters retain their conservative delivery accounting until they
    // expose the same boundary; no accepted user prompt is automatically replayed.
    submitted = !['claude', 'codex', 'antigravity', 'minimax', 'zcode', 'grok'].includes(command.input.provider);
    // Ensure a reused resident CLI has observed the refreshed MCP tool catalog
    // before admitting the next prompt (bounded by a short timeout fallback).
    if (reusedRuntime && !command.input.control && command.input.provider !== 'codex') {
      const refresh = gate.waitForCatalogRefresh({ signal: abort.signal });
      timing.observe('catalog', refresh);
      catalog = await refresh;
    } else if (!reusedRuntime && runtime.alive && !command.input.control && command.input.provider === 'antigravity') {
      const initial = gate.waitForInitialCatalog({ timeoutMs: 1500, signal: abort.signal });
      timing.observe('catalog', initial);
      catalog = await initial;
    }
    // Each provider resets its per-turn collector synchronously at prompt entry.
    // Keep the previous ID during preparation awaits so late usage cannot leak.
    dashboardSessionId = command.id;
    phase = command.input.provider === 'claude' ? 'validating_message' : 'submitting_message';
    promptActive = !command.input.control;
    const runPrompt = () => runtime!.prompt({
          prompt: command.input.prompt,
          mode: command.input.mode,
          subagentPolicy: command.input.runtime?.swarm?.role === 'worker' ? 'off' : (command.input.runtime?.subagent_policy ?? 'balanced'),
          nativeControls: command.input.native_controls,
          nativeGoal: command.input.native_goal,
          nativeGoalId:command.input.native_goal_id,
          requestThreadTitle: command.input.request_thread_title,
          nativeInputId:command.id,
          nativeGoalAction: command.input.native_goal_action,
          controlIntent: command.input.dsh_control_intent,
          controlRequested: command.input.dsh_control_requested,
          nativePlan: command.input.dsh_native_plan,
          nativeApproval: nativeApprovalBroker(bridge,command.input.provider,command.input.execution_node ?? 'local',abort.signal),
          nativeUserInput: nativeUserInputBroker(bridge,command.input.provider,command.input.execution_node ?? 'local',abort.signal),
          nativeElicitation: command.input.provider === 'claude' ? nativeElicitationBroker(bridge,command.input.execution_node ?? 'local',abort.signal,receipt=>write({type:'crossnode.runtime.elicitation_completed',id:command.id,receipt}))
            : command.input.provider === 'codex' ? nativeElicitationBroker(bridge,command.input.execution_node ?? 'local',abort.signal,undefined,'codex') : undefined,
          nativeUserDialog: command.input.provider === 'claude' ? nativeUserDialogBroker(bridge,command.input.execution_node ?? 'local',abort.signal) : undefined,
          images: command.input.images,
          media: command.input.media,
          startupTiming: timing,
          onSubmissionStarted: () => {
            submitted = true;
            if (inputAt === undefined) {
              inputAt = performance.now();
              timing.record('worker_to_input', started);
            }
          },
          signal: abort.signal,
          emit,
          stderr,
          bridge,
        });
    let result: TurnResult;
    try {
      result = command.input.control
        ? await runtime.control!({ action: 'compact', ...(command.input.compact_instructions ? { instructions: command.input.compact_instructions } : {}), signal: abort.signal, emit,
            onSubmissionStarted: () => { submitted = true; } })
        : await runPrompt();
    } catch (error) {
      if (!adoptedPrewarm || !canFallbackClaudePrewarm(error, submitted) || abort.signal.aborted) throw error;
      // Same admitted command and capability, exactly one cold attempt. This
      // proof excludes accepted claims, hook-side effects and unknown delivery.
      promptActive = false;
      catalogReader = undefined;
      quotaReader = undefined;
      mcpIdentity = undefined;
      await runtime.close();
      runtime = undefined;
      emit({method:'crossnode/runtimeDecision', params:{decision:'replace',provider:'claude',reason:'prewarm_preclaim_refused'}});
      const initialCatalogScope = await claudeCatalogScopeStamp(catalogInput).catch(() => null);
      const initialLiveScope = await claudeCatalogScopeStamp(catalogInput, {includeProjectSettings:true}).catch(() => null);
      cli = undefined;
      runtime = await create(command.input, abort.signal, emit);
      cli = 'cold';
      const initialized = await runtimeConfigurationSnapshot(command.input);
      if (initialized.startupInvariantStamp === beforeInitialization.startupInvariantStamp) {
        nextStamp = initialized.stamp;
        nextInvariant = initialized.inferenceInvariantStamp;
      }
      runtimeStamp = nextStamp;
      runtimeInferenceInvariant = nextInvariant;
      const liveScope = await claudeCatalogScopeStamp(catalogInput, {includeProjectSettings:true}).catch(() => null);
      runtimeLiveScope = liveScope && liveScope === initialLiveScope ? liveScope : null;
      const catalogScope = await claudeCatalogScopeStamp(catalogInput).catch(() => null);
      if (catalogScope && catalogScope === initialCatalogScope) bindCatalog(runtime, runtimeStamp, catalogScope);
      bindClaudeQuotaReader(runtime, runtimeStamp, runtimeLiveScope);
      mcpIdentity = {owner:runtime,sessionId:command.id,input:catalogInput,stamp:runtimeStamp,scope:runtimeLiveScope};
      abort.signal.throwIfAborted();
      promptActive = true;
      result = await runPrompt();
    }
    const interruption = currentInterrupt();
    if (interruption?.session === command.id) {
      const stopped = await interruption.task;
      const proof = runtimeInterruptDoneSchema.safeParse({ request_id: interruption.requestId,
        native_session_id: result.sessionId, ...result.interrupt_receipt });
      if (stopped.status === 'stopped' && stopped.reusable && result.status === 'cancelled' &&
          result.reusable === true && proof.success && stopped.native_session_id === result.sessionId)
        interruptProof = proof.data;
      const codexProof = codexInterruptDoneSchema.safeParse({request_id:interruption.requestId,
        native_session_id:result.sessionId,...result.codex_interrupt_receipt});
      if(command.input.provider==='codex' && stopped.status==='stopped' && stopped.reusable &&
        result.status==='cancelled' && result.reusable===true && codexProof.success &&
        stopped.native_session_id===result.sessionId) codexInterruptProof=codexProof.data;
    }
    // A control that returned a terminal result without evidence of compaction
    // is incomplete, not an outstanding conversation turn. Transport errors
    // still take the unknown path in the catch block below.
    status = command.input.control && result.status === 'unverified' ? 'failed' : result.status;
    const goalProof=codexNativeGoalResultSchema.safeParse(result.native_goal_result);
    if(command.input.provider==='codex'&&command.input.native_goal_id&&goalProof.success&&
      goalProof.data.goal_id===command.input.native_goal_id&&goalProof.data.native_session_id===result.sessionId&&
      goalProof.data.status===status&&result.reusable===true)nativeGoalResult=goalProof.data;
    reusable = (status === 'completed' || !!interruptProof || !!codexInterruptProof || !!nativeGoalResult) && runtime.alive && !abort.signal.aborted && !gate.poisoned;
    if (abort.signal.aborted) status = 'cancelled';
    const receipt = compactReceipt?.build({lease: bootstrap.control_lease!, sessionId: command.id,
      nativeSessionId: result.sessionId, status, submitted});
    if (receipt) {
      try { await persistCompactReceipt(bootstrap.runtime_directory, bootstrap.control_lease!, receipt); }
      catch {
        // A disk failure does not erase an already confirmed live result.
        stderr(Buffer.from('Compact completion receipt could not be persisted; the live result remains authoritative.\n'));
      }
    }
    flushCompactResult();
  } catch (error) {
    status = abort.signal.aborted ? 'cancelled' : submitted ? 'unknown' : 'failed';
    if (!abort.signal.aborted)
      emit(
        runtimeFailure(error, {
          code: 'PERSISTENT_RUNTIME_FAILED',
          provider: command.input.provider,
          phase,
        }),
      );
  } finally {
    promptActive = false;
    flushCompactResult();
    // An idle CLI may remain resident. Its previous project capability never does.
    await gate?.deactivate();
    if(gate?.poisoned)reusable=false;
    const interruption = currentInterrupt();
    if (interruption?.session === command.id) await interruption.task.catch(() => {});
    if (adoptedStarter) {
      await adoptedStarter.close().catch(() => {});
      adoptedStarter = undefined;
    }
    if (!reusable) {
      mcpIdentity=undefined;
      catalogReader = undefined;
      quotaReader = undefined;
      await runtime?.close().catch(() => {});
      runtime = undefined;
    }
    turnFinished = true;
    lifetime.signal.removeEventListener('abort', cancel);
    activeAbort = undefined;
    activeId = undefined;
    const imageCache = turnImages?.finish(
      command.input.image_refs && reusable && status === 'completed' ? runtime?.sessionId : undefined,
      command.input.images,
    );
    // The resident provider may keep callbacks closing over command.input.
    // Do not keep this turn's images alive outside the bounded worker cache.
    command.input.images=[];
    command.input.media = undefined;
    write({
      type: 'crossnode.runtime.done',
      ...(imageCache ? {image_cache:imageCache} : {}),
      id: command.id,
      status,
      reusable,
      model_started: submitted,
      ...(interruptProof && reusable ? { interrupt_receipt: interruptProof } : {}),
      ...(codexInterruptProof && reusable ? {codex_interrupt_receipt:codexInterruptProof} : {}),
      ...(nativeGoalResult&&reusable?{native_goal_result:nativeGoalResult}:{}),
    });
  }
}

// Subscribe before ready/read so publishing a command during either cannot
// introduce an artificial polling delay or lose a notification.
const commandChanges = new RuntimeDirectorySignal(bootstrap.runtime_directory, [path.basename(bootstrap.command_file)]);
write({
  type: 'crossnode.runtime.ready',
  ...(bootstrap.protocol_version === 3
    ? { protocol_version: 3, control_lease: bootstrap.control_lease, catalog_version: true, model_catalog: true, claude_live_settings: true, codex_live_settings:true, codex_thread_title: true, antigravity_live_settings: true, minimax_live_settings: true, zcode_live_settings: true, grok_live_settings: true, native_interrupt: true, native_mcp:true, native_metadata:true, claude_prewarm:true, runtime_prewarm:true, claude_initial_context:true, idle_retirement:true, idle_touch:!!bootstrap.durable, catalog_hint:true, image_refs:!!turnImages, quota_read: true }
    : {}),
});
controls?.start();
startPrewarm();
const commandReadErrors = new Set([
  'EACCES',
  'EPERM',
  'EIO',
  'ENOTDIR',
  'EISDIR',
  'EMFILE',
  'ENFILE',
]);
try {
  while (!lifetime.signal.aborted) {
    const observedRevision = commandChanges.revision;
    if (gate?.poisoned) break;
    let command: Command | undefined;
    let wireCommand:unknown;
    let commandId: string | undefined;
    let phase: 'reading_command' | 'validating_command' = 'reading_command';
    commandReading = true;
    try {
      const stat = await fs.stat(bootstrap.command_file);
      if (!stat.isFile() || stat.size > Math.ceil(attachmentTransportLimits.imageTotalBytes / 3) * 4 + 4 * 1024 * 1024) {
        write({
          type: 'crossnode.runtime.error',
          code: 'INVALID_RUNTIME_COMMAND',
          phase: 'validating_command',
          model_started: false,
          cause_code: 'INVALID_FILE',
        });
        break;
      }
      const signature = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
      if (signature !== lastSignature) {
        lastSignature = signature;
        const source = await fs.readFile(bootstrap.command_file, 'utf8');
        phase = 'validating_command';
        const parsed: unknown = JSON.parse(source);
        // An identifier is useful for correlation only after its shape is checked.
        // Never echo invalid JSON, schema issues, paths, prompts or credentials.
        commandId = commandIdSchema.safeParse(
          parsed && typeof parsed === 'object' ? (parsed as { id?: unknown }).id : undefined,
        ).data;
        command = commandSchema.parse(turnImages ? turnImages.expand(parsed) : parsed);
        wireCommand=parsed;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (phase !== 'reading_command' || code !== 'ENOENT') {
        const cause =
          phase === 'reading_command'
            ? typeof code === 'string' && commandReadErrors.has(code)
              ? code
              : 'READ_FAILED'
            : error instanceof SyntaxError
              ? 'INVALID_JSON'
              : 'INVALID_SCHEMA';
        write({
          type: 'crossnode.runtime.error',
          code:
            phase === 'reading_command' ? 'RUNTIME_COMMAND_UNREADABLE' : 'INVALID_RUNTIME_COMMAND',
          phase,
          model_started: false,
          cause_code: cause,
          ...(commandId ? { id: commandId } : {}),
        });
        break;
      }
    } finally { commandReading = false; }
    // This boundary is outside the inbox catch: once accepted, an execution or
    // cleanup exception must never be presented as an unread command that did
    // not start a model. Each accepted identifier is still executed at most once.
    if (lifetime.signal.aborted) break;
    if (command && !seen.has(command.id)) {
      commandAdmitted = true;
      seen.add(command.id);
      // Bind the accepted receipt to the exact parsed inbox representation.
      // Schema defaults/order affect execution options, not the controller's
      // checksum of the original published request.
      if(journal&&!journal.claim(command.id,wireCommand)){commandAdmitted=false;continue;}
      wireCommand=undefined;
      clearTimeout(prewarmWorkerTimer);
      clearTimeout(idleExitTimer);
      idleExitTimer = undefined;
      // A running older Host can pick up a newly built worker bundle before
      // the Host itself restarts. Do not send it a frame it cannot recognize.
      if (bootstrap.protocol_version === 2 || bootstrap.protocol_version === 3)
        write({ type: 'crossnode.runtime.accepted', id: command.id });
      try { await execute(command); } finally { commandAdmitted=false; scheduleIdleExit(); }
    }
    if (!lifetime.signal.aborted)
      await commandChanges.wait(observedRevision, lifetime.signal);
  }
} finally {
  commandChanges.close();
  await close();
  journal?.close();
  process.stdin.pause();
}
