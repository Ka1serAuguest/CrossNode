import { nativeMetadataSchema, type NativeMetadata } from '../../agent-host/src/native-metadata.ts';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import type { SFTPWrapper, ClientChannel } from 'ssh2';
import { CrossnodeError, fail, publicError } from '../../contracts/src/index.ts';
import { readRuntimeStopDiagnostic, type RuntimeStopDiagnostic, type RuntimeStopResult } from '../../contracts/src/runtime-stop-diagnostic.ts';
import { RuntimeStopVerificationError } from './remote-runtime-stop-verification.ts';
import { hash, canonical } from '../../p0-host/src/hash.ts';
import type { Host } from '../../p0-host/src/host.ts';
import { localAgentExecution, localAgentSupervisorPath, observeMacRuntime } from './local-agent-execution.ts';
import { hasWindowsSysHelper, sysHelperProcessIdentity } from '../../platform/src/windows-syshelper.ts';
import {
  isProtectedRuntime,
  protectedLauncherPath,
  readRemoteBundleBytes,
  readRemoteBundleText,
  resolveLocalRunnerSpawn,
} from '../../platform/src/protected-runtime.ts';
import { nativeAgentEnvironment } from '../../agent-host/src/native-config.ts';
import { dshNativeResolutionOptions } from '../../agent-host/src/dsh-native.ts';
import { releaseDshLease } from '../../agent-host/src/dsh.ts';
import { runtimeBootIdentity } from '../../agent-host/src/runtime-lease.ts';
import type { RuntimeBootIdentity } from '../../agent-host/src/runtime-lease.ts';
import type { AgentRuntimeSnapshot } from './agent-runtime.ts';
import { antigravityLiveRuntimeHash, claudeLiveRuntimeHash, codexLiveRuntimeHash, minimaxLiveRuntimeHash, zcodeLiveRuntimeHash, grokLiveRuntimeHash } from './agent-runtime.ts';
import type { SessionInput } from './sessions.ts';
import { onboardingCommand } from './onboarding-remote.ts';
import { Nodes, durableNodeRuntimeMatches, nodeControlBinding, nodeRuntimeHash, remoteCommand, sameRemoteExecutionUser, shellQuote, windowsFramedNodeStdinCommand } from './nodes.ts';
import { isClientInstanceId } from './client-instance.ts';
import { RemoteRuntimeBundles, RUNTIME_BUNDLE_FILES } from './remote-runtime-bundles.ts';
import type { RuntimeBundleProgress } from './remote-runtime-bundles.ts';
import { CnsPreparation } from './cns-preparation.ts';
import {publishCnsInstallation} from './cns-installation-manifest.ts';
import type { RemoteRuntimeLayout } from './remote-runtime-layout.ts';
import type { RemoteControlHello } from './remote-control-client.ts';
import { RuntimeBundleVersion, snapshotFromBundleFiles, type RuntimeBundleSnapshot } from './runtime-bundle-version.ts';
import { providerCapabilitiesFor, providerSupportsPlatform } from './provider-capabilities.ts';
import type { NativeForkSpec } from '../../agent-host/src/native-fork.ts';
import { catalogProfileSchema, modelCatalogSchema } from '../../agent-host/src/model-catalog.ts';
import { catalogProfileRuntimeFields } from '../../agent-host/src/runtime-settings.ts';
import type { CatalogProfile, ModelCatalog } from '../../agent-host/src/model-catalog.ts';
import { resolveAgentExecutable } from '../../agent-host/src/quota-executable.ts';
import { quotaReaderResultSchema, type QuotaReaderResult } from '../../agent-host/src/quota-reader-contract.ts';
import {agentAccountSchema,type AgentAccount} from '../../agent-host/src/agent-account-contracts.ts';
import { runtimeShutdownFilename } from '../../agent-host/src/runtime-shutdown.ts';
import { runtimeInterruptFilename, runtimeInterruptDoneSchema, runtimeInterruptResultSchema, codexInterruptDoneSchema } from '../../agent-host/src/runtime-interrupt.ts';
import { compactReceiptFilename, compactReceiptMaxBytes, parseCompactReceipt } from '../../agent-host/src/compact-receipt.ts';
import { runtimeFailurePhase } from '../../agent-host/src/runtime-failure.ts';
import {nativeMcpStatusResultSchema,nativeMcpReconnectResultSchema,nativeMcpReloadResultSchema,type NativeMcpReloadResult,type NativeMcpStatusResult,type NativeMcpReconnectResult} from '../../contracts/src/native-mcp.ts';
import {nativeMcpOAuthResultSchema,type NativeMcpOAuthResult} from '../../contracts/src/native-mcp-oauth.ts';
import {codexNativeGoalStateSchema,codexNativeGoalResultSchema,type CodexNativeGoalState,type CodexNativeGoalResult} from '../../contracts/src/codex-native-goal.ts';
import type { RuntimeFailurePhase } from '../../agent-host/src/runtime-failure.ts';
import type { PrewarmProvider, RuntimePrewarm } from '../../agent-host/src/runtime-prewarm.ts';
import type { NativeControls } from '../../agent-host/src/native-controls.ts';
import { z } from 'zod';
import { dashboardContextSchema, type DashboardContext } from '../../contracts/src/dashboard.ts';
import {readAntigravityPromptAnchor,readClaudePromptAnchor,readCodexPromptAnchor,readMinimaxPromptAnchor,readZcodePromptAnchor,readGrokPromptAnchor,runtimeContextReceiptSchema,type ClaudePromptAnchor,type RuntimeContextReceipt} from '../../agent-host/src/runtime-context-receipt.ts';
import { runtimeTransportLoss } from './runtime-transport-loss.ts';
import type { RuntimeTransportClose } from './runtime-transport-loss.ts';
import { writeRemoteRuntimeFile, writeRemoteRuntimeBatch, RemoteRuntimeFileError } from './remote-runtime-files.ts';
import { windowsSessionDirectoryCommands } from './windows-session-directory.ts';
import { buildWindowsAclCommand } from './windows-acl.ts';
import { RemoteCompactJobs } from './remote-compact-jobs.ts';
import type { RemoteCompactJobRecord } from './remote-compact-jobs.ts';
import { packTurnImages, readImageManifest, type ImageManifest } from '../../agent-host/src/turn-image-cache.ts';
import type { AgentImageInput, InlineMedia } from '../../agent-host/src/image-input.ts';
import { openRemoteDurableRuntime, retireRemoteDurableRuntime } from './remote-durable-runtime.ts';
import type { RemoteDurableRuntimeRecord } from './remote-durable-runtime.ts';
import {closeRemoteControlClients,listRemoteControlClients,remoteControlClientFor,remoteControlClientKey,remoteControlIdentity,retireUnusedRemoteControlClients,supportsRemoteControl,verifyAvailableRemoteBundle,type RemoteControlClientSnapshot,type RetiredControlClientSummary} from './remote-controlled-runtime.ts';
import {RemoteControlRequestError,type RemoteControlDiagnostic,type RemoteControlDiagnosticPhase,type RemoteControlTiming,type RemoteControlTimingListener} from './remote-control-client.ts';
import {executeRemoteBundleCleanup,extractBundleDirectoryFromScript,inspectRemoteBundleInventory,planCnsBundleRetention,publishCnsClientLease,RemoteBundleInventoryCache,type BundleCleanupPlan,type BundleCleanupResult,type CnsBundleReferences} from './cns-bundle-lifecycle.ts';
import {mapControlRuntimeErrorCode} from '../../agent-host/src/remote-control-diagnostic.ts';
import {ensureRemoteRuntimeLayout,invalidateRemoteRuntimeLayout} from './remote-runtime-layout.ts';
import {ensureRemoteControlConnection} from './remote-control-readiness.ts';
import {executionRuntimeRoot} from '../../agent-host/src/runtime-layout.ts';
import {
  controlFilename,
  controlResult,
  runtimeControlId,
  runtimeControlCapability,
  runtimeControlResult,
} from '../../agent-host/src/runtime-control.ts';
import type {
  NativeInterjectionCapability,
  NativeInterjectionResult,
} from '../../agent-host/src/native-interjection.ts';
import type { SeededSubagent } from '../../contracts/src/native-subagents.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const execute = promisify(execFile);
const ownerFilename = 'runtime-owner.json';
/** Model choices do not identify the catalogue; all launch/configuration references do. */
function residentCatalogKey(input: unknown): string | undefined {
  const parsed = catalogProfileSchema.safeParse(input);
  if (!parsed.success || !['claude', 'codex', 'antigravity', 'minimax', 'zcode', 'grok'].includes(parsed.data.provider)) return undefined;
  const { id: _id, name: _name, model: _model, reasoning_effort: _effort, subagent_policy: _subagentPolicy, ...profile } = parsed.data;
  return hash(canonical({ ...profile, environment_keys: [...profile.environment_keys].sort() }));
}
/** Billing-source binding for resident quota reuse; mirrors DashboardQuotas key rules. */
function residentQuotaKey(
  input: unknown,
  node?: { remote_codex?: string; remote_claude?: string; remote_dsh?: string; remote_minimax?: string; remote_zcode?: string; remote_grok?: string } | null,
): string | undefined {
  const parsed = catalogProfileSchema.safeParse(input);
  if (!parsed.success || !['claude', 'codex', 'antigravity', 'minimax', 'zcode', 'grok'].includes(parsed.data.provider)) return undefined;
  const {
    id: _id,
    name: _name,
    model: _model,
    reasoning_effort: _effort,
    subagent_policy: _subagentPolicy,
    web_search: _search,
    max_turns: _turns,
    ...source
  } = parsed.data;
  const executable =
    resolveAgentExecutable(parsed.data) ??
    (parsed.data.provider === 'codex'
      ? node?.remote_codex
      : parsed.data.provider === 'claude'
        ? node?.remote_claude
        : parsed.data.provider === 'dsh'
          ? node?.remote_dsh
          : parsed.data.provider === 'minimax'
            ? node?.remote_minimax
            : parsed.data.provider === 'zcode'
              ? node?.remote_zcode
              : parsed.data.provider === 'grok'
                ? node?.remote_grok
                : undefined);
  return hash(
    canonical({
      ...source,
      executable,
      web_search: 'disabled',
      environment_keys: [...source.environment_keys].sort(),
    }),
  );
}
type LocalRecoveryInput = { expected_lease_sha256?: string; node_id: string; provider: string; runtime_directory: string; dsh_home?: string };
type ProcessIdentity = { pid: number; created_at: string; executable: string };
type ProcessObservation = { supervisor: ProcessIdentity | null; matching_workers: number };
type LocalRuntimeOwner = { version: 1; directory: string; provider: string; lease: string;
  dsh_home?: string; boot: RuntimeBootIdentity; supervisor: ProcessIdentity };
type RecoveryDependencies = {
  bootIdentity?: () => Promise<RuntimeBootIdentity | null>;
  observe?: (input: LocalRecoveryInput, pid?: number) => Promise<ProcessObservation>;
  expectedLease?: string;
};

const samePath = (left: unknown, right: string) => typeof left === 'string' &&
  (process.platform === 'win32' ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
    : path.resolve(left) === path.resolve(right));
const sameMachine = (left: RuntimeBootIdentity | undefined, right: RuntimeBootIdentity) =>
  left?.source === right.source && left.machine_id === right.machine_id;

async function recoveryJson(file: string, maxBytes = 8192): Promise<any | null> {
  const stat = await fs.lstat(file).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxBytes)
    throw new Error('Invalid runtime recovery record.');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

/** The home lease belongs to an earlier runtime, not necessarily the new
 * conversation directory. Only recorded, exactly lease-bound runtimes can
 * supply process evidence; this never starts a worker or replays input. */
export async function recoverLocalDshHome(input: LocalRecoveryInput, directories: readonly string[], deps: RecoveryDependencies = {}): Promise<{
  stopped: boolean; reason: string; lease_released?: boolean;
}> {
  const denied = {stopped:false,reason:'RUNTIME_OWNER_UNVERIFIED'};
  if(input.node_id!=='local'||input.provider!=='dsh'||!input.dsh_home)return denied;
  try {
    const file=path.join(input.dsh_home,'.crossnode-running');
    const stat=await fs.lstat(file).catch(error=>{
      if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;
    });
    if(!stat)return {stopped:true,reason:'RUNTIME_HOME_FREE'};
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>2048)return denied;
    const text=await fs.readFile(file,'utf8');
    let value:unknown;
    try{value=JSON.parse(text);}catch{value=text;}
    const lease=typeof value==='string'?value:
      value&&typeof value==='object'&&'version'in value&&value.version===1&&'lease'in value?value.lease:null;
    if(typeof lease!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(lease))return denied;
    for(const directory of new Set(directories)) {
      if(!path.isAbsolute(directory))continue;
      const bootstrap=await recoveryJson(path.join(directory,'runtime-bootstrap.json')).catch(()=>null);
      if(bootstrap?.control_lease!==lease)continue;
      const result=await verifyLocalRuntimeStopped({...input,runtime_directory:directory},{...deps,expectedLease:lease});
      // A matching runtime that is still running, unreadable or replaced must
      // not be bypassed by trying a weaker record from another directory.
      return result;
    }
    return denied;
  } catch{return denied;}
}

/** Only startup knows the exact child. Recovery still needs the full matching-worker scan. */
async function startedSupervisor(input: LocalRecoveryInput, pid: number): Promise<ProcessIdentity | null> {
  if (hasWindowsSysHelper()) {
    const info = await sysHelperProcessIdentity(pid).catch(() => null);
    if (info?.alive && info.pid === pid && info.executable && info.created_at && Number.isFinite(Date.parse(info.created_at))) {
      // Win32_Process.CreationDate used by recovery truncates FILETIME to microseconds.
      const created_at = info.created_at.replace(/(?<=\.\d{6})\dZ$/, '0Z');
      return { pid, created_at, executable: info.executable };
    }
  }
  return (await observeLocalRuntime(input, pid)).supervisor;
}

async function observeLocalRuntime(input: LocalRecoveryInput, pid?: number): Promise<ProcessObservation> {
  if (process.platform === 'darwin') return observeMacRuntime(input, pid);
  if (process.platform !== 'win32') throw new Error('Local runtime process evidence is unavailable.');
  // Query only: a reused PID never selects a process to stop. Arguments are data
  // in a private child environment, not interpolated PowerShell source.
  const { stdout } = await execute('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding; $ErrorActionPreference='Stop'; $q=$env:CROSSNODE_RUNTIME_RECOVERY_QUERY|ConvertFrom-Json; $all=@(Get-CimInstance Win32_Process -ErrorAction Stop); $owner=@($all|Where-Object {$_.ProcessId -eq $q.pid}); $identity=$null; if($owner.Count -eq 1){$p=$owner[0]; $identity=@{pid=[int]$p.ProcessId;created_at=$p.CreationDate.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture);executable=$p.ExecutablePath}}; $needles=@($q.bootstrap,$q.home)|Where-Object {$_}; $matches=@($all|Where-Object {$line=$_.CommandLine; if(!$line){return $false}; $line=$line.Replace('/','\\'); foreach($needle in $needles){if($line.IndexOf($needle.Replace('/','\\'),[StringComparison]::OrdinalIgnoreCase) -ge 0){return $true}}; return $false}); @{supervisor=$identity;matching_workers=$matches.Count}|ConvertTo-Json -Depth 4 -Compress",
  ], { windowsHide: true, timeout: 5000, maxBuffer: 4096, encoding: 'utf8',
    env: { ...process.env, CROSSNODE_RUNTIME_RECOVERY_QUERY: JSON.stringify({ pid: pid ?? -1,
      bootstrap: path.join(input.runtime_directory, 'runtime-bootstrap.json'), home: input.dsh_home }) } });
  const observation = JSON.parse(stdout.trim());
  if (!Number.isInteger(observation.matching_workers) || observation.matching_workers < 0 ||
      (observation.supervisor !== null && (!Number.isInteger(observation.supervisor?.pid) ||
        typeof observation.supervisor?.created_at !== 'string' ||
        !Number.isFinite(Date.parse(observation.supervisor.created_at)))))
    throw new Error('Invalid process evidence.');
  return observation;
}

/** Called only for an explicit continuation/start, never a read request. No model
 * input is replayed. A stopped native supervisor closes its Job Object and all
 * owned descendants; PID reuse is distinguished by its OS creation timestamp. */
export async function verifyLocalRuntimeStopped(input: LocalRecoveryInput, deps: RecoveryDependencies = {}): Promise<{
  stopped: boolean; reason: string; lease_released?: boolean;
}> {
  if (input.node_id !== 'local') return { stopped: false, reason: 'REMOTE_RUNTIME_UNCONFIRMED' };
  try {
    const boot = await (deps.bootIdentity ?? runtimeBootIdentity)();
    if (!boot) return { stopped: false, reason: 'RUNTIME_OWNER_UNVERIFIED' };
    const owner = await recoveryJson(path.join(input.runtime_directory, ownerFilename)) as LocalRuntimeOwner | null;
    const bootstrap = await recoveryJson(path.join(input.runtime_directory, 'runtime-bootstrap.json'));
    if (!bootstrap || bootstrap.parent_stdin !== (boot.source !== 'windows') || !samePath(bootstrap.runtime_directory, input.runtime_directory) ||
        !/^[a-f0-9]{48}$/.test(bootstrap.control_lease ?? '') ||
        (deps.expectedLease!==undefined && bootstrap.control_lease!==deps.expectedLease))
      return { stopped: false, reason: 'RUNTIME_OWNER_UNVERIFIED' };
    let lease = bootstrap.control_lease as string;
    if (owner) {
      if (owner.version !== 1 || !samePath(owner.directory, input.runtime_directory) || owner.provider !== input.provider ||
          owner.lease !== lease || !sameMachine(owner.boot, boot) ||
          !Number.isInteger(owner.supervisor?.pid) || !Number.isFinite(Date.parse(owner.supervisor.created_at)) ||
          !samePath(owner.supervisor.executable, localAgentSupervisorPath()) ||
          (input.provider === 'dsh' && !samePath(owner.dsh_home, input.dsh_home ?? '')))
        return { stopped: false, reason: 'RUNTIME_OWNER_UNVERIFIED' };
      const observed = await (deps.observe ?? observeLocalRuntime)(input, owner.supervisor.pid);
      if (observed.matching_workers || (owner.boot.id === boot.id && observed.supervisor?.created_at === owner.supervisor.created_at))
        return { stopped: false, reason: 'RUNTIME_STILL_RUNNING' };
    } else {
      // Older local DSH workers recorded the exact command/lease/home and boot,
      // but no process identity. Absence must cover both the owned bootstrap and
      // every worker using this adapter home, not a guessed/saved PID.
      if (input.provider !== 'dsh' || !input.dsh_home || !sameMachine(bootstrap.local_boot_identity, boot))
        return { stopped: false, reason: 'RUNTIME_OWNER_UNVERIFIED' };
      const command = await recoveryJson(path.join(input.runtime_directory, 'runtime-command-' + lease + '.json'), 64 * 1024 * 1024);
      if (command?.input?.provider !== 'dsh' || command.input.dsh_lease_id !== lease ||
          !samePath(command.input.runtime?.swarm?.ephemeral_dsh_home ?? command.input.runtime?.dsh?.home, input.dsh_home))
        return { stopped: false, reason: 'RUNTIME_OWNER_UNVERIFIED' };
      if ((await (deps.observe ?? observeLocalRuntime)(input)).matching_workers)
        return { stopped: false, reason: 'RUNTIME_STILL_RUNNING' };
    }
    const released = input.provider === 'dsh' && input.dsh_home
      ? await releaseDshLease(input.dsh_home, lease) : false;
    if (input.provider === 'dsh' && input.dsh_home &&
        await fs.lstat(path.join(input.dsh_home, '.crossnode-running')).then(() => true, error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error;
        }))
      return { stopped: false, reason: 'RUNTIME_HOME_IN_USE', lease_released: released };
    return { stopped: true, reason: 'OWNED_RUNTIME_STOPPED', lease_released: released };
  } catch { return { stopped: false, reason: 'RUNTIME_OWNER_UNVERIFIED' }; }
}

/** Explicit continuation only. The helper runs as the node's configured
 * execution user and returns process-absence evidence, never raw /proc data. */
export async function verifyRemoteRuntimeStopped(nodes: Nodes, input: LocalRecoveryInput, externalSignal?: AbortSignal): Promise<
  RuntimeStopResult & {reason:string}
> {
  if(input.node_id==='local')return verifyLocalRuntimeStopped(input);
  const denied={stopped:false,reason:'REMOTE_RUNTIME_UNCONFIRMED'};
  const abort=new AbortController();
  const signal=externalSignal ? AbortSignal.any([abort.signal,externalSignal]) : abort.signal;
  const timeout=setTimeout(()=>abort.abort(),15000);
  try {
    const config=nodes.config(input.node_id);
    signal.throwIfAborted();
    if(!nodes.live?.has(input.node_id))await nodes.ensureConnected(input.node_id,signal);
    signal.throwIfAborted();
    const source=await readRemoteBundleText('crossnode-runtime-recovery.mjs',path.join(root,'dist/remote/crossnode-runtime-recovery.mjs'));
    const request={provider:input.provider,runtime_directory:input.runtime_directory,
      ...(input.expected_lease_sha256 ? {expected_lease_sha256:input.expected_lease_sha256} : {}),
      ...(input.dsh_home?{dsh_home:input.dsh_home}:{}),execution_user:config.execution_user??config.username};
    const payload='globalThis.__crossnodeRuntimeRecoveryInput='+JSON.stringify(request)+';\n'+source;
    const framed=config.remote_platform==='windows'
      ?windowsFramedNodeStdinCommand(config,['--input-type=module','-'],payload,15000)
      :{command:remoteCommand(config,['--input-type=module','-']),payload};
    return await new Promise(resolve=>{
      const chunks:Buffer[]=[]; let channel:ClientChannel|undefined,settled=false,total=0;
      const finish=(value:RuntimeStopResult & {reason:string})=>{
        if(settled)return;settled=true;signal.removeEventListener('abort',cancel);
        try{channel?.close();}catch{}resolve(value);
      };
      const cancel=()=>finish(denied);
      signal.addEventListener('abort',cancel,{once:true});
      if(signal.aborted){cancel();return;}
      void nodes.exec(input.node_id,framed.command,{signal}).then(stream=>{
        channel=stream;if(settled){stream.close();return;}
        stream.on('data',(bytes:Buffer)=>{total+=bytes.length;if(total>8192)finish(denied);else chunks.push(Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes));});
        stream.stderr.resume();
        stream.once('error',()=>finish(denied));
        stream.once('close',(code:number|null)=>{
          try{
            const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const reasons=new Set(['OWNED_RUNTIME_STOPPED','RUNTIME_STILL_RUNNING','RUNTIME_HOME_IN_USE',
              'REMOTE_PLATFORM_UNSUPPORTED','REMOTE_RUNTIME_UNCONFIRMED']);
            if(code!==0||!sameRemoteExecutionUser(result.execution_user,request.execution_user,config.remote_platform)||typeof result.stopped!=='boolean'||
              !reasons.has(result.reason)||result.stopped!==(result.reason==='OWNED_RUNTIME_STOPPED'))return finish(denied);
            if (result.stopped && input.expected_lease_sha256 && result.verified_lease !== input.expected_lease_sha256)
              return finish(denied);
            const diagnostic=readRuntimeStopDiagnostic(result.diagnostic);
            finish({stopped:result.stopped,reason:result.reason,...(diagnostic?{diagnostic}:{}),
              ...(typeof result.lease_released==='boolean'?{lease_released:result.lease_released}:{})});
          }catch{finish(denied);}
        });
        try{stream.end(framed.payload);}
        catch{finish(denied);}
      },()=>finish(denied));
    });
  }catch{return denied;}
  finally{clearTimeout(timeout);abort.abort();}
}
const authorityReason = (error: unknown) =>
  error instanceof CrossnodeError && /^[A-Z0-9_]{1,100}$/.test(error.code)
    ? error.code
    : 'AUTHORITY_CHANGED';
type Collect = (stream: 'stdout' | 'stderr', bytes: Buffer) => void;
export interface DurableTurnRecord extends RemoteDurableRuntimeRecord {
  session_id: string;
  conversation_id: string;
  native_session_id?: string;
  expected_prompt_sha256?: string;
  created_at: string;
}
export interface DurableCursor { seq: number; offset: number }
export interface RetainedDurableRuntime {
  nativeSessionId?: string;
  record: DurableTurnRecord;
  cursor: DurableCursor;
  provider: string;
}
export interface CheckoutIdentity {
  id: string;
  generation: number;
  code_root: string;
  root_fs_id: string;
}
interface TurnTransfer {
  image_refs: number;
  image_bytes_saved: number;
  stage_ms?: number;
  commit_ms?: number;
  publish_turn_ms?: number;
  queue_ms?: number;
  server_ms?: number;
}
interface ConversationRun {
  conversationId: string;
  retainOnDisconnect?: boolean;
  args: SessionInput;
  host: Host;
  checkout?: CheckoutIdentity;
  profile: AgentRuntimeSnapshot;
  directory: string;
  prompt: string;
  images: AgentImageInput[];
  media?: InlineMedia[];
  catalogHint?: () => {scope: unknown; key: string} | undefined;
  resume?: string;
  fork?: NativeForkSpec;
  knownSubagents?: SeededSubagent[];
  signal: AbortSignal;
  confirmedStop: () => boolean;
  collect: Collect;
  onDispatch: (reused: boolean) => void;
  onPreparation?: (stage: string, elapsedMs: number, progress?: RuntimeBundleProgress, transfer?: TurnTransfer,
    breakdown?: {environment_ms:number; bundle_ms:number}) => void;
  validateInterjection?: () => void;
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Build the resident command in bounded pieces. A single JSON.stringify over
 * a 50 MiB image batch monopolizes the coordinator event loop long enough to
 * make the workbench look frozen. Small fields stay cheap; image blocks are
 * serialized one at a time with a turn between them.
 */
async function runtimeCommandJson(
  options: ConversationRun,
  current: Entry,
  mcpFile: string,
): Promise<string> {
  const fields: string[] = [];
  const add = (name: string, value: unknown) => {
    if (value !== undefined) fields.push(JSON.stringify(name) + ':' + JSON.stringify(value));
  };
  const args = options.args;
  add('provider', args.provider);
  add('executable', options.profile.executable);
  add('executable_args', options.profile.executable_args);
  add('mcp_config', mcpFile);
  if (current.catalogVersionSupported) {
    add('catalog_version_hash', options.host.catalogVersionHash?.(args.grant_id, args.work_mode, !!args.control));
  }
  add('prompt', options.prompt);
  if (options.media?.length) add('media', options.media);
  add('mode', args.work_mode);
  add('native_controls', args.native_controls);
  add('dsh_control_intent', args.dsh_control_intent);
  add('dsh_control_requested', args.dsh_control_requested);
  add('dsh_native_plan', args.dsh_native_plan);
  add('native_goal', args.native_goal);
  if (current.threadTitleSupported) add('request_thread_title', args.request_thread_title);
  add('native_goal_id',args.native_goal_id);
  add('native_goal_action', args.native_goal_action);
  add('execution_node', args.node_id);
  add(
    'native_cwd',
    args.node_id === 'local'
      ? (options.checkout?.code_root ?? options.host.files.root)
      : current.directory,
  );
  add('control', args.control);
  add('compact_instructions', args.compact_instructions);
  const images: string[] = [];
  let source: readonly unknown[] = options.images;
  if (current.imageRefsSupported && current.active && current.durable && args.node_id!=='local') {
    const previous = options.resume && !options.fork && current.imageManifest?.session===options.resume
      ? current.imageManifest.keys : undefined;
    const packed=packTurnImages(options.images,previous);
    current.active.sentImageKeys=packed.keys;
    current.active.imageTransfer={saved:packed.saved,references:packed.references};
    source=packed.wire;
    if (packed.enabled) add('image_refs',true);
  }
  for (let index = 0; index < source.length; index++) {
    images.push(JSON.stringify(source[index]));
    if ((index + 1) % 2 === 0) await yieldToEventLoop();
  }
  fields.push(JSON.stringify('images') + ':[' + images.join(',') + ']');
  // Derive display scope after the potentially yielding attachment work.
  if (current.catalogHintSupported && args.provider !== 'codex' && !args.control)
    add('catalog_hint', options.catalogHint?.());
  add('model', args.model);
  add('resume', options.resume);
  add('fork', options.fork);
  if (options.knownSubagents?.length) add('known_subagents', options.knownSubagents);
  add('runtime', options.profile.runtime);
  add('dsh_lease_id', current.lease);
  return '{"id":' + JSON.stringify(args.id) + ',"input":{' + fields.join(',') + '}}';
}
interface ActiveTurn {
  sentImageKeys?: string[];
  imageTransfer?: {saved: number; references: number};
  publishedAt?: number;
  codexFallbackThread?: string;
  expectedPromptHash?: string;
  expectedNativeId?: string;
  expectedGoalId?:string;
  expectedGoalObjective?:string;
  nativeGoalState?:CodexNativeGoalState;
  nativeGoalCreatedAt?:number;
  nativeGoalResult?:CodexNativeGoalResult;
  nativeGoalLastTurnDone?:string;
  nativeInputId?: string;
  nativeDialogExit?: { native_session_id: string; native_input_id: string };
  controlAction?: string;
  interruptRequestId?: string;
  liveSettingsBinding?: { exact: string; reusable: string };
  nativeIdentity?: { id?: string; conflict: boolean; completed: boolean };
  id: string;
  collect: Collect;
  resolve: () => void;
  reject: (error: Error) => void;
  accepted?: boolean;
  manualCompactBoundaryReceived?: boolean;
  compactResultUuid?: string;
  signal?: AbortSignal;
  validateInterjection?: () => void;
  forkReuse?: { binding: string; source: string; nativeId?: string; completed: boolean; conflicting: boolean };
}
interface Transport {
  localProcessAlive?: () => boolean;
  wakeObserver?(): boolean;
  closeIfIdle?: (expected: {session_id:string|null;native_session_id:string|null}) => Promise<boolean>;
  durable?: { record: RemoteDurableRuntimeRecord; cursor: () => DurableCursor };
  endpointFile?: string;
  /** This transport verifies owned-process absence, rather than only IPC closure. */
  verifiesStop?: boolean;
  readCompactReceipt?: (sessionId: string) => Promise<Buffer | string>;
  prepareTurn?: (files:Array<{name:string;bytes:string|Buffer}>,command:{name:string;bytes:string|Buffer},onPrepared:()=>void,beforePublish:()=>void,allowSingle?:boolean)=>Promise<void>;
  write: (
    name: string,
    bytes: string | Buffer,
    atomic?: boolean,
    beforePublish?: () => void,
  ) => Promise<void>;
  remove: (name: string) => Promise<void>;
  close: () => Promise<{context?:RuntimeContextReceipt}|void>;
  endpoint: string;
  mcpCommand: string;
  mcpScript: string;
}
type NativeMcpReceipt=NativeMcpStatusResult|NativeMcpReconnectResult|NativeMcpReloadResult|NativeMcpOAuthResult;
interface Entry {
  catalogVersionSupported?: boolean;
  writtenFileHashes?: Map<string, string>;
  catalogSignalSent?: boolean;
  idleRetirement?: Promise<boolean>;
  observerConnected?: boolean;
  idleRetirementSupported?: boolean;
  idleTouchSupported?: boolean;
  catalogHintSupported?: boolean;
  imageRefsSupported?: boolean;
  imageManifest?: ImageManifest;
  pendingTransfer?: TurnTransfer;
  lastIdleTouch?: number;
  initialContext?: {context:DashboardContext;observed_at:string;model?:string;native_session_id:string};
  initialContextUnavailable?: boolean;
  initialContextConnected?: boolean;
  initialContextSupported?: boolean;
  initialContextReadyAt?: number;
  metadataSupported?:boolean;
  metadataRequests?:Map<string,{sessionId:string;nativeId:string;finish:(value:NativeMetadata|null)=>void}>;
  prewarm?: Omit<RuntimePrewarm, 'mcp'>;
  prewarmState?: string;
  nativeMcpSupported?: boolean;
  mcpStatusPending?: Promise<NativeMcpStatusResult>;
  mcpMaintenance?: Promise<void>;
  mcpUncertain?: boolean;
  nodeBinding?: string|null;
  mcpRequests?: Map<string,{sessionId:string;nativeId:string;action:string;serverName?:string;finish:(result:NativeMcpReceipt)=>void}>;
  mcpOAuthBindings?:Map<string,{sessionId:string;nativeId:string;serverName:string}>;
  mcpOAuthPending?:Map<string,Promise<NativeMcpOAuthResult>>;
  interruptSupported?: boolean;
  interrupt?: { sessionId: string; id: string; pending: boolean; promise: Promise<boolean>; finish: (handled: boolean) => void };
  liveSettingsSupported?: boolean;
  liveSettingsBinding?: string;
  completedNativeId?: string;
  catalogScope?: { key: string; nodeBinding: string | null; profile: CatalogProfile };
  catalogSupported?: boolean;
  threadTitleSupported?: boolean;
  catalogAcceptedSessionId?: string;
  catalogRequests?: Map<string, { sessionId: string; finish: (catalog: ModelCatalog | null) => void }>;
  accountRequests?:Map<string,{sessionId:string;finish:(account:AgentAccount|null)=>void}>;
  quotaSupported?: boolean;
  quotaBindingKey?: string;
  quotaRequests?: Map<string, { sessionId: string; resolve: (value: QuotaReaderResult | null) => void; finish: (value: QuotaReaderResult | null) => void; timer: NodeJS.Timeout }>;
  durable?: boolean;
  durableTurn?: DurableTurnRecord;
  key: string;
  binding: string;
  /** A fork is a one-time launch intent; subsequent input must target its confirmed child. */
  forkedNativeSessionId?: string;
  node: string;
  provider: string;
  host: Host;
  exclusive?: string;
  directory: string;
  lease: string;
  dshHome?: string;
  active?: ActiveTurn;
  lastSessionId?: string;
  transport?: Transport;
  ready: Promise<void>;
  readyResolve: () => void;
  readyReject: (error: Error) => void;
  alive: boolean;
  stopConfirmed?: boolean;
  preparing: boolean;
  idleAt: number;
  codexProfileId?: string;
  codexRoute?: string;
  codexFallbackAt?: number;
  codexRevision?: number;
  selectedAt?: number;
  recentSelections?: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
  intentionalStop: boolean;
  transportLost?: boolean;
  lastFrameAt?: number;
  lastRuntimePhase?: RuntimeFailurePhase;
  shutdown: () => Promise<void>;
  controlVersion?: number;
  controlCapability?: { sessionId: string; value: NativeInterjectionCapability };
  controls?: Map<
    string,
    {
      digest: string;
      sessionId: string;
      promise: Promise<NativeInterjectionResult>;
      finish: (result: NativeInterjectionResult) => void;
      pending: boolean;
    }
  >;
  controlPublication?: Promise<void>;
  controlSequence?: number;
}

// Durable startup has its own transport deadline. A local spare uses the same
// handshake as a cold worker, even if a send has cancelled its idle expiry.
async function waitForWorkerReady(entry: Entry) {
  if (entry.durable) return entry.ready;
  const timer = setTimeout(() => entry.readyReject(new CrossnodeError(
    'RUNTIME_READY_TIMEOUT', 'The resident worker did not complete its startup handshake.',
  )), 15000);
  try { await entry.ready; } finally { clearTimeout(timer); }
}

type ClaudeHistoryTarget = {source:string; native:string; directory:string};
interface FreshPreparation {
  reservedBy?: string;
  codexThread?: 'new' | ClaudeHistoryTarget;
  codexRevision?: number;
  history?: ClaudeHistoryTarget;
  codexProfileId?: string;
  codexRoute?: string;
  node: string;
  mode: 'fresh' | 'resume';
  directory: string;
  profile: string;
  controls: string;
  claimed: boolean;
  expiresAt: number;
  abort: AbortController;
  done: Promise<void>;
  valid: () => boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export interface InitialConversationContext {
  phase: 'initializing' | 'initial' | 'unavailable';
  identity: string;
  reading?: {context:DashboardContext;observed_at:string;model?:string};
}
const initialContextFrame = z.union([
  z.object({type:z.literal('crossnode.runtime.initial_context'),lease:z.string(),
    status:z.literal('available').optional(),native_session_id:z.string().min(1).max(200),
    context:dashboardContextSchema,observed_at:z.string().datetime({offset:true}),model:z.string().min(1).max(200).optional()}).strict(),
  z.object({type:z.literal('crossnode.runtime.initial_context'),lease:z.string(),status:z.literal('unavailable'),
    reason:z.literal('INITIAL_CONTEXT_UNAVAILABLE').optional()}).strict(),
]);

const GIB = 1024 * 1024 * 1024;
export const DEFAULT_LOCAL_IDLE_TIMEOUT_MS = 12 * 60 * 1000;
export const SIDECAR_LOCAL_IDLE_TIMEOUT_MS = 3 * 60 * 1000;

/** Choose a memory-aware default resident runtime pool cap when no explicit capacity is given.
 * Keeps <= 16 GiB machines bounded at 4 resident processes while preserving 8 on > 16 GiB hosts. */
export function defaultResidentCapacity(totalMemoryBytes = os.totalmem()): number {
  if (!Number.isFinite(totalMemoryBytes) || totalMemoryBytes <= 0) return 8;
  const gib = totalMemoryBytes / GIB;
  if (gib <= 4.5) return 2;
  if (gib <= 8.5) return 3;
  if (gib <= 16.5) return 4;
  return 8;
}

/** Owns resident conversation processes; grants and scheduler slots remain per turn. */
export class ConversationRuntimes {
  /** Only a system route has a key. This lookup never starts or awaits network work. */
  codexRoute?: (profile: AgentRuntimeSnapshot) => string | undefined;
  onCodexFallback?: (profileId: string,node:string,binding:string|null|undefined,revision?:number) => boolean;
  private lastSelected?: string;
  canHibernateRuntime?: (input:{conversationId:string;sessionId?:string;unclaimedResumePrewarm?:true}) => {allowed:boolean;reason:string};
  onCnsManifestDiagnostic?: (event:{node_id:string;conversation_id:string;error:ReturnType<typeof publicError>}) => void;
  onCnsLeaseWarning?: (event:{node_id:string;error:ReturnType<typeof publicError>}) => void;
  /** A verified initialization snapshot is display metadata, never execution authority. */
  onModelCatalog?: (profile: CatalogProfile, catalog: ModelCatalog) => void | Promise<void>;
  onAccountChanged?:(profile:CatalogProfile)=>void;
  onMcpOAuthUpdate?:(scope:{conversationId:string;sessionId:string;id:string},result:NativeMcpOAuthResult)=>void;
  onPrewarmDiagnostic?: (payload: { conversation_id: string; node_id?: string;
    stage: 'prepare' | 'reserve' | 'worker'; reason: string; miss_reason?: string }) => void;
  private prewarmDiagnostic(conversationId: string, nodeId: string, stage: 'prepare' | 'reserve' | 'worker', reason: string, missReason?: string) {
    try { this.onPrewarmDiagnostic?.({ conversation_id: conversationId, node_id: nodeId, stage, reason,
      ...(missReason ? {miss_reason: missReason} : {}) }); }
    catch { /* Observability must not affect the runtime or its authority. */ }
  }
  retainedDurableRuntime?: (conversationId: string, nodeId: string, directory: string) => RetainedDurableRuntime | undefined;
  onDurableRuntimeRetired?: (record: DurableTurnRecord) => void;
  onOwnedDurableRuntimeStopped?: (record: DurableTurnRecord) => void;
  nodeMemoryBytes?: (nodeId: string) => { total_bytes: number; available_bytes: number } | undefined;
  isSidecarConversation?: (conversationId: string) => boolean;
  /** Lower score is evicted first on warm-pool capacity overflow; 0 is default for ordinary chats. */
  warmPoolEvictionScore?: (conversationId: string) => number;
  onDurableTurnRegistered?: (record: DurableTurnRecord, cursor: DurableCursor) => DurableCursor;
  onDurableFrame?: (sessionId: string, cursor: DurableCursor, apply: () => void) => void;
  onDurableConnection?: (sessionId: string, connected: boolean, synchronized?: boolean) => void;
  onCompactJobRegistered?: (record:RemoteCompactJobRecord)=>void;
  /** Persisted local DSH directories supplied by the owning coordinator. */
  localDshRecoveryDirectories?: (home:string)=>string[];
  onDashboard?: (sessionId: string, payload: unknown) => void;
  onNativeTitle?: (sessionId: string, payload: { title: string; native_session_id: string; native_title_source?: 'provider' }) => void;
  onElicitationCompleted?: (scope:{projectId:string;nodeId:string;directory:string;leaseDigest:string},frame:unknown)=>void;
  onControlTiming?: (conversationId: string, timing: Parameters<RemoteControlTimingListener>[0]) => void;
  onControlDiagnostic?: (diagnostic: Readonly<CnsControlDiagnostic>) => void;
  /** Supplies persisted recoverable durable turns so bundle cleanup and control
   * client retirement protect every session that may still recover or run. */
  referencedDurableRecords?: (nodeId?: string) => Array<{
    node_id: string;
    session_id?: string;
    runner?: string;
    mcpScript?: string;
    control_script?: string;
    control_version?: string;
  }>;
  private controlDiagnostics: CnsControlDiagnostic[] = [];
  private controlTimingStats = new Map<string, CnsControlTimingSummary>();
  private entries = new Map<string, Entry>();
  private admissions = new Set<string>();
  /** Shared capacity reservations between concurrent runtime launches and idle trimming. */
  private capacityReservations = new Set<string>();
  private trimmingEntries = new Map<Entry, Promise<void>>();
  private failedEvictionBackoff = new WeakMap<Entry, { until: number; failures: number }>();
  private failedEvictionBaseCooldownMs = 60_000;
  private failedEvictionMaxCooldownMs = 5 * 60_000;
  private freshPreparationRetries = new WeakMap<FreshPreparation, number>();
  private bundles = new RuntimeBundleVersion(path.join(root, 'dist/remote'));
  private remoteBundles = new RemoteRuntimeBundles();
  private bundleInventoryCache = new RemoteBundleInventoryCache();
  private bundleCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private bundleCleanupAborts = new Set<AbortController>();
  private bundleCleanupInFlight = new Set<string>();
  private bundleCleanupLastRun = new Map<string, number>();
  private bundleCleanupCooldownMs = 10 * 60 * 1000;
  private clientLeaseLastPublished = new Map<string, { signature: string; at: number }>();
  private clientLeaseInFlight = new Map<string, Promise<void>>();
  private clientLeaseHeartbeatTimers = new Map<string, ReturnType<typeof setInterval>>();
  private clientLeaseAborts = new Set<AbortController>();
  private clientLeaseRenewalIntervalMs = 6 * 60 * 60 * 1000;
  private cns = new CnsPreparation<CnsPrepared>();
  private cnsListeners = new Map<string,Set<(progress:RuntimeBundleProgress)=>void>>();
  private freshPreparations = new Map<string, FreshPreparation>();
  private freshSelectionSequence = new Map<string, number>();
  private closed = false;
  private nodes: Nodes;
  private capacity: number;
  private configuredLocalIdleTimeoutMs: number | null;
  private compactJobs:RemoteCompactJobs;
  private verifyRemoteStop(input: LocalRecoveryInput, signal?: AbortSignal) { return verifyRemoteRuntimeStopped(this.nodes, input, signal); }
  private retireDurableOwner(candidate: RetainedDurableRuntime, signal: AbortSignal, onStopPublished?:()=>void) {
    const started = performance.now();
    return retireRemoteDurableRuntime({ nodes: this.nodes, record: candidate.record,
      provider:candidate.provider,nativeSessionId:candidate.nativeSessionId,
      sessionId: candidate.record.session_id, cursor: candidate.cursor, signal,
      verifyStopped: probeSignal => this.verifyDurableTurnStopped(candidate.record, candidate.provider, probeSignal), onStopPublished
    }).catch(error => {
      if (error instanceof RuntimeStopVerificationError) this.recordControlDiagnostic({
        recorded_at: new Date().toISOString(), node_id: candidate.record.node_id,
        conversation_id: candidate.record.conversation_id, session_id: candidate.record.session_id,
        method: 'retire_saved_runtime', phase: 'verify_stopped', code: error.reason,
        outcome: 'rejected', elapsed_ms: performance.now() - started, diagnostic: error.diagnostic,
      });
      throw error;
    });
  }
  // A background sweep can start before the selection or foreground send.
  // Only one exact directory owner may be retired at a time.
  private readonly retiringOwners = new Map<string, {record: DurableTurnRecord; done: Promise<void>}>();
  /** Safely retire an orphaned settled durable runtime (e.g. left behind after a Host restart)
   * without touching any live or admitted conversation runtime. */
  async retireSettledCandidate(candidate: RetainedDurableRuntime, signal: AbortSignal): Promise<boolean> {
    if (this.closed || candidate.record.node_id === 'local') return false;
    const convId = candidate.record.conversation_id;
    if (this.entries.has(convId) || this.admissions.has(convId) || this.capacityReservations.has(convId) ||
        this.historyChecks.has(convId) || this.retiringOwners.has(convId)) return false;
    const {record} = candidate;
    // The list of sweep candidates may have been captured before a later turn.
    if (this.retainedDurableRuntime) {
      const current = this.retainedDurableRuntime(convId,record.node_id,record.runtime_directory);
      if (!current || canonical(current.record) !== canonical(record)) return false;
    }
    const done = this.retireDurableOwner(candidate, signal).then(() => {
      this.onDurableRuntimeRetired?.(record);
    });
    this.retiringOwners.set(convId,{record,done});
    try { await done; return true; }
    finally { this.retiringOwners.delete(convId); }
  }
  refreshToolCatalog(conversationId: string) {
    const entry = this.entries.get(conversationId);
    if (!entry?.alive || !entry.active || !entry.transport || !entry.catalogVersionSupported) return;
    entry.catalogSignalSent = true;
    void entry.transport.write('catalog-refresh-' + entry.lease, entry.active.id, true).catch(() => {});
  }

  refreshToolCatalogForSession(sessionId: string): boolean {
    let refreshed = false;
    for (const entry of this.entries.values()) {
      if (!entry.alive || !entry.active || entry.active.id !== sessionId) continue;
      if (!entry.transport || !entry.catalogVersionSupported) continue;
      entry.catalogSignalSent = true;
      void entry.transport.write('catalog-refresh-' + entry.lease, entry.active.id, true).catch(() => {});
      refreshed = true;
    }
    return refreshed;
  }

  hasResident(conversationId: string): boolean {
    return this.entries.get(conversationId)?.alive === true;
  }
  nodeResidentCapacity(nodeId: string): number {
    if (nodeId === 'local') return this.capacity;
    const mem = this.nodeMemoryBytes?.(nodeId);
    if (!mem || mem.total_bytes <= 0) return this.capacity;
    const gib = mem.total_bytes / (1024 * 1024 * 1024);
    if (gib <= 2.5) return Math.min(this.capacity, 2);
    if (gib <= 4.5) return Math.min(this.capacity, 3);
    if (gib <= 8.5) return Math.min(this.capacity, 5);
    return this.capacity;
  }
  durableIdleTimeoutMs(nodeId: string, conversationId: string): number {
    if (this.isSidecarConversation?.(conversationId)) return 3 * 60 * 1000;
    const mem = this.nodeMemoryBytes?.(nodeId);
    if (mem && mem.total_bytes > 0 && mem.total_bytes <= 4.5 * 1024 * 1024 * 1024) return 10 * 60 * 1000;
    return 20 * 60 * 1000;
  }
  localIdleTimeoutMs(conversationId: string): number | null {
    if (this.configuredLocalIdleTimeoutMs === null || this.configuredLocalIdleTimeoutMs <= 0) return null;
    if (this.isSidecarConversation?.(conversationId)) {
      return Math.min(this.configuredLocalIdleTimeoutMs, SIDECAR_LOCAL_IDLE_TIMEOUT_MS);
    }
    return this.configuredLocalIdleTimeoutMs;
  }
  // Selection is never authority to close a remote session. Only a positive
  // absence proof for the exact persisted owner can clear its stale marker.
  private readonly historyChecks = new Map<string,{
    record: DurableTurnRecord; controller: AbortController; done: Promise<boolean>;
  }>();

  async inspectHistoryOwner(candidate: RetainedDurableRuntime, markStopped: () => boolean): Promise<boolean> {
    const {record,provider} = candidate;
    const key = record.conversation_id;
    if (this.closed || provider === 'dsh' || this.admissions.has(key) || this.capacityReservations.has(key)) return false;
    if (this.retiringOwners.has(key)) return false;
    const prior = this.historyChecks.get(key);
    if (prior) return canonical(prior.record) === canonical(record) ? prior.done : false;
    const entry = this.entries.get(key);
    if (entry && (entry.alive || !entry.transportLost || entry.active || entry.closing || entry.preparing ||
        entry.idleRetirement || entry.mcpMaintenance || entry.lastSessionId !== record.session_id ||
        entry.directory !== record.runtime_directory || entry.node !== record.node_id ||
        createHash('sha256').update(entry.lease).digest('hex') !== record.lease_sha256)) return false;
    const controller = new AbortController();
    const done = (async()=>{
      const proof = await this.verifyRemoteStop({node_id:record.node_id,provider,
        runtime_directory:record.runtime_directory,expected_lease_sha256:record.lease_sha256},controller.signal);
      if (!proof.stopped || this.closed || controller.signal.aborted || this.admissions.has(key) ||
          this.entries.get(key) !== entry || entry?.active || entry?.closing || entry?.alive ||
          this.capacityReservations.has(key) || !markStopped()) return false;
      if (entry) {
        // onTerminal already detached the observer and closed its tunnel.
        this.clearLocalIdleTimer(entry);
        entry.host.shutdownHooks.delete(entry.shutdown);
        this.entries.delete(key);
        this.retireSupersededControlClients(entry.node);
      }
      return true;
    })().catch(()=>false).finally(()=>{this.historyChecks.delete(key);});
    this.historyChecks.set(key,{record,controller,done});
    return done;
  }

  private async retireSavedRuntime(options: ConversationRun) {
    if (options.args.node_id === 'local') return;
    const candidate = this.retainedDurableRuntime?.(options.conversationId, options.args.node_id, options.directory);
    if (!candidate) return;
    if (candidate.record.project_id !== options.host.config.workspace.id)
      fail('SCOPE_DENIED', 'The saved runtime belongs to another project.');
    options.signal.throwIfAborted();
    const started = performance.now();
    options.onPreparation?.('checking_previous_runtime', 0);
    const retiring = this.retiringOwners.get(options.conversationId);
    if (retiring && canonical(retiring.record) === canonical(candidate.record)) {
      // This is a stop already in progress. Starting a second one would race
      // the same owner. A failed stop must still block directory reuse.
      await retiring.done;
      options.signal.throwIfAborted();
      options.onPreparation?.('previous_runtime_checked', performance.now() - started);
      return;
    }
    let stopStarted:number|undefined;
    await this.retireDurableOwner(candidate, options.signal,()=>{
      options.onPreparation?.('previous_runtime_checked', performance.now() - started);
      stopStarted=performance.now();
      options.onPreparation?.('replacing_runtime', 0);
    });
    this.onDurableRuntimeRetired?.(candidate.record);
    options.onPreparation?.(stopStarted===undefined?'previous_runtime_checked':'previous_runtime_stopped',
      performance.now() - (stopStarted??started));
    options.signal.throwIfAborted();
  }
  constructor(
    nodes: Nodes,
    capacity?: number,
    options?: { localIdleTimeoutMs?: number | null },
  ) {
    this.nodes = nodes;
    nodes.validateRuntimeReadiness=(nodeId,value)=>{
      if(!value.service_epoch||!value.running_version||!value.bundle_directory)return true;
      const client=remoteControlClientFor(nodes,{node_id:nodeId,node_runtime_hash:nodeRuntimeHash(nodes.config(nodeId)),control_script:value.bundle_directory+'/crossnode-control-service.mjs',control_version:value.running_version});
      return client.connected&&client.currentHello?.epoch===value.service_epoch;
    };
    this.capacity = capacity ?? defaultResidentCapacity();
    this.configuredLocalIdleTimeoutMs =
      options?.localIdleTimeoutMs === undefined
        ? DEFAULT_LOCAL_IDLE_TIMEOUT_MS
        : options.localIdleTimeoutMs;
    this.compactJobs=new RemoteCompactJobs(nodes,async()=>Object.fromEntries(await Promise.all(
      ['crossnode-mcp.mjs','crossnode-compact-job.mjs'].map(async name=>
        [name,await readRemoteBundleBytes(name,path.join(root,'dist/remote',name))] as const))));
  }
  isDurableCompact(sessionId:string){return this.compactJobs.hasSession(sessionId);}
  isDurableSession(sessionId: string) {
    return [...this.entries.values()].some(entry => entry.alive && entry.durableTurn?.session_id === sessionId);
  }

  /** A controller update changes only observation transport. Keep the saved
   * worker path, lease, native context, node binding and persisted cursor exact. */
  private async recoveryTransport(record:DurableTurnRecord,signal:AbortSignal){
    const config=this.nodes.config(record.node_id);
    if(!durableNodeRuntimeMatches(this.nodes,record.node_id,record.node_runtime_hash,config))
      fail('NODE_CONFIG_CHANGED','The original runtime node changed.');
    const effectiveHash=nodeRuntimeHash(config);
    const boundRecord=effectiveHash===record.node_runtime_hash?record:{...record,node_runtime_hash:effectiveHash};
    if(!boundRecord.control_script)return{record:boundRecord};
    const snapshot=await this.bundleSnapshot(),files=snapshot.files,control=files['crossnode-control-service.mjs'];
    if(!supportsRemoteControl(config.remote_root,boundRecord.runtime_directory,control,config.remote_platform))return{record:boundRecord};
    if(boundRecord.control_version===snapshot.controlVersion)
      return{record:boundRecord};
    const bundle=await this.remoteBundles.ensure({nodes:this.nodes,nodeId:boundRecord.node_id,projectId:'runtime-recovery',files,hashes:snapshot.hashes,signal});
    return{record:{...boundRecord,...remoteControlIdentity(config.remote_root,boundRecord.runtime_directory,bundle.directory,control,config.remote_platform,snapshot.controlVersion)},
      backfill:()=>this.backfillCnsInstallation(boundRecord.node_id,boundRecord.conversation_id,bundle.directory,files,signal,snapshot.hashes)};
  }

  /** Observe an already-owned worker after a Host restart. This path never
   * launches a CLI, publishes a prompt, opens a tool tunnel or restores grants. */
  async observeDurableTurn(record: DurableTurnRecord, options: {
    cursor: DurableCursor; signal: AbortSignal;
    revokeEndpoint?: boolean;
    onFrame: (frame: Record<string, any>, cursor: DurableCursor) => void;
    onConnection?: (connected: boolean, synchronized?: boolean) => void;
  }): Promise<void> {
    let resolve!: () => void, reject!: (error: Error) => void;
    const done = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    void done.catch(() => {});
    const observation = new AbortController();
    const signal = AbortSignal.any([options.signal, observation.signal]);
    const transport=await this.recoveryTransport(record,signal);
    await openRemoteDurableRuntime({
      nodes: this.nodes, record:transport.record, signal, cursor: options.cursor,
      ...(options.revokeEndpoint ? { revokeEndpoint: true } : {}),
      onFrame: (frame, seq, offset) => {
        if(frame.type==='crossnode.runtime.elicitation_completed')this.onElicitationCompleted?.({
          projectId:record.project_id,nodeId:record.node_id,directory:record.runtime_directory,leaseDigest:record.lease_sha256},frame);
        options.onFrame(frame, { seq, offset });
        if (frame.type === 'crossnode.runtime.done' && frame.id === record.session_id) resolve();
      },
      onConnection: (connected, synchronized) => options.onConnection?.(connected, synchronized),
      onTerminal: error => reject(error),
      onTiming: timing => this.recordControlTiming(record.node_id, record.conversation_id, timing),
      onDiagnostic: diagnostic => this.recordControlDiagnostic({
        ...diagnostic,
        node_id: record.node_id,
        conversation_id: record.conversation_id,
      }),
      onClientReleased: () => { void this.retireSupersededControlClients(record.node_id); },
    });
    const abort = () => reject(new CrossnodeError('CANCELLED', 'Runtime observation stopped.'));
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) abort();
      else void transport.backfill?.().catch(()=>{
        // The observer's lifetime cancels this optional metadata write. Actual
        // publication errors are already reported by backfillCnsInstallation.
      });
      await done;
    }
    finally {
      signal.removeEventListener('abort', abort);
      // Aborting the observer releases local channels only. close() is reserved
      // for explicit, lease-bound cancellation of the remote execution.
      observation.abort();
    }
  }

  /** Deliver a saved explicit stop after reconnect/restart. No tool authority
   * or model input is restored by this private ownership-only operation. */
  async cancelDurableTurn(record: DurableTurnRecord, provider: string,
    signal: AbortSignal = new AbortController().signal): Promise<{context?:RuntimeContextReceipt}|void> {
    const observer = new AbortController();
    const {record:current}=await this.recoveryTransport(record,signal);
    const transport = await openRemoteDurableRuntime({
      nodes: this.nodes, record:current, signal: AbortSignal.any([signal, observer.signal]),
      onFrame: () => {},
      onTiming: timing => this.recordControlTiming(record.node_id, record.conversation_id, timing),
      onDiagnostic: diagnostic => this.recordControlDiagnostic({
        ...diagnostic,
        node_id: record.node_id,
        conversation_id: record.conversation_id,
        session_id: record.session_id,
      }),
      onClientReleased: () => { void this.retireSupersededControlClients(record.node_id); },
      verifyStopped: probeSignal => this.verifyRemoteStop({ node_id: record.node_id,
        provider, runtime_directory: record.runtime_directory }, probeSignal),
    });
    try { return await transport.close(); } finally { observer.abort(); this.retireSupersededControlClients(record.node_id); }
  }

  /** Probe only after a failed attach. A different current bundle, a clock
   * jump or an unreachable node says nothing about the recorded runner. */
  async durableRunnerMissing(record: DurableTurnRecord, signal: AbortSignal): Promise<boolean> {
    const config = this.nodes.config(record.node_id);
    if (!durableNodeRuntimeMatches(this.nodes, record.node_id, record.node_runtime_hash, config))
      fail('NODE_CONFIG_CHANGED', 'The original runtime node changed.');
    if (!record.runner.startsWith(config.remote_root + '/') || record.runner.split(/[\\/]/).includes('..'))
      return false;
    const script = "try{require('node:fs').statSync(process.argv[1])}catch(e){if(e.code==='ENOENT')process.stdout.write('missing')}";
    const result = await onboardingCommand(this.nodes, record.node_id,
      remoteCommand(config, ['-e', script, record.runner]), signal, 5000, 1024);
    return result === 'missing' && durableNodeRuntimeMatches(this.nodes, record.node_id, record.node_runtime_hash);
  }

  verifyDurableTurnStopped(record: DurableTurnRecord, provider: string, signal?: AbortSignal) {
    if (!durableNodeRuntimeMatches(this.nodes, record.node_id, record.node_runtime_hash))
      fail('NODE_CONFIG_CHANGED', 'The original runtime node changed.');
    return this.verifyRemoteStop({ node_id: record.node_id, provider,
      runtime_directory: record.runtime_directory }, signal);
  }
  readCompactJobReceipt(record:RemoteCompactJobRecord,signal?:AbortSignal){return this.compactJobs.readReceipt(record,signal);}

  private async bundleFiles() {
    return Object.fromEntries(await Promise.all(RUNTIME_BUNDLE_FILES.map(async name =>
      [name, await readRemoteBundleBytes(name, path.join(root, 'dist/remote', name))] as const)));
  }
  private async bundleSnapshot(): Promise<RuntimeBundleSnapshot> {
    // Preserve tests that mock/override pool.bundleFiles directly; production paths
    // share RuntimeBundleVersion's stat-validated byte and SHA-256 cache.
    if (this.bundleFiles !== ConversationRuntimes.prototype.bundleFiles) {
      return snapshotFromBundleFiles(await this.bundleFiles());
    }
    return this.bundles.snapshot();
  }
  /** Discovery metadata must not block attachment to an already-owned worker
   * or a supported legacy transport. Normal CNS preparation publishes before
   * readiness; these compatibility paths report a failed backfill separately. */
  private async backfillCnsInstallation(nodeId:string,conversationId:string,bundleDirectory:string,files:Record<string,Buffer>,signal:AbortSignal,hashes?:Readonly<Record<string,string>>){
    const began=performance.now();
    try{await publishCnsInstallation({nodes:this.nodes,nodeId,bundleDirectory,files,hashes,signal});}
    catch(error){
      signal.throwIfAborted();
      const pub=publicError(error);
      this.recordControlDiagnostic({
        recorded_at:new Date().toISOString(),
        node_id:nodeId,
        conversation_id:conversationId,
        method:'publish_manifest',
        phase:'publish_manifest',
        code:pub.code,
        outcome:'rejected',
        elapsed_ms:Math.round(Math.max(0,performance.now()-began)*1000)/1000,
      });
      try{this.onCnsManifestDiagnostic?.({node_id:nodeId,conversation_id:conversationId,error:pub});}
      catch{/* Diagnostic delivery cannot change the existing worker's recovery. */}
    }
  }
  private recordControlTiming(nodeId:string,conversationId:string,timing:Readonly<RemoteControlTiming>){
    const key=nodeId+':'+timing.method;
    let stat=this.controlTimingStats.get(key);
    if(!stat){
      stat={node_id:nodeId,method:timing.method,count:0,failures:0,max_elapsed_ms:0,total_elapsed_ms:0,max_queue_ms:0,max_server_ms:0,last_outcome:timing.outcome,updated_at:''};
      if(this.controlTimingStats.size>=256){
        const oldest=this.controlTimingStats.keys().next().value;
        if(oldest!==undefined)this.controlTimingStats.delete(oldest);
      }
      this.controlTimingStats.set(key,stat);
    }
    stat.count++;
    if(timing.outcome!=='succeeded')stat.failures++;
    stat.total_elapsed_ms=Math.round((stat.total_elapsed_ms+timing.elapsed_ms)*1000)/1000;
    if(timing.elapsed_ms>stat.max_elapsed_ms)stat.max_elapsed_ms=timing.elapsed_ms;
    if(timing.queue_ms!==undefined&&timing.queue_ms>stat.max_queue_ms)stat.max_queue_ms=timing.queue_ms;
    if(timing.server_ms!==undefined&&timing.server_ms>stat.max_server_ms)stat.max_server_ms=timing.server_ms;
    stat.last_outcome=timing.outcome;
    stat.updated_at=new Date().toISOString();
    try{this.onControlTiming?.(conversationId,timing);}catch{/* Timing observers never own execution. */}
  }
  private recordControlDiagnostic(entry:CnsControlDiagnostic){
    const frozen=Object.freeze({...entry});
    this.controlDiagnostics.push(frozen);
    if(this.controlDiagnostics.length>200)this.controlDiagnostics.splice(0,this.controlDiagnostics.length-200);
    try{this.onControlDiagnostic?.(frozen);}catch{/* Diagnostics never own execution. */}
  }
  recentControlDiagnostics(nodeId?:string):ReadonlyArray<Readonly<CnsControlDiagnostic>>{
    return nodeId===undefined?[...this.controlDiagnostics]:this.controlDiagnostics.filter(item=>item.node_id===nodeId);
  }
  controlTimingSummary(nodeId?:string):ReadonlyArray<Readonly<CnsControlTimingSummary>>{
    const list=[...this.controlTimingStats.values()];
    return (nodeId===undefined?list:list.filter(item=>item.node_id===nodeId)).map(item=>Object.freeze({...item}));
  }
  listControlClients(nodeId?:string):RemoteControlClientSnapshot[]{
    return listRemoteControlClients(this.nodes,nodeId);
  }
  /** Release superseded pooled control clients that have no active consumers,
   * in-flight RPCs/stages/subscriptions, or recoverable durable-session refs. */
  retireSupersededControlClients(nodeId?:string,minIdleMs?:number,extraKeepKeys?:ReadonlyArray<string>):RetiredControlClientSummary{
    const keepKeys=new Set<string>(extraKeepKeys??[]);
    const protectedScripts=new Set<string>();
    for(const slot of this.cns.snapshot(nodeId)){
      if(slot.value?.hello){
        keepKeys.add(remoteControlClientKey({
          node_id:slot.node,node_runtime_hash:slot.value.binding,
          control_script:slot.value.bundle.directory+'/crossnode-control-service.mjs',
          control_version:slot.value.controlVersion,
        }));
      }
    }
    if(nodeId!==undefined){
      try{
        const readiness=this.nodes.get?.(nodeId)?.runtime_readiness;
        if(readiness?.bundle_directory&&readiness.running_version){
          keepKeys.add(remoteControlClientKey({
            node_id:nodeId,node_runtime_hash:nodeRuntimeHash(this.nodes.config(nodeId)),
            control_script:readiness.bundle_directory+'/crossnode-control-service.mjs',
            control_version:readiness.running_version,
          }));
        }
      }catch{/* Node may already have been removed. */}
    }
    for(const entry of this.entries.values()){
      if(nodeId!==undefined&&entry.node!==nodeId)continue;
      const rec=entry.transport?.durable?.record??entry.durableTurn;
      if(rec?.control_script)protectedScripts.add(rec.control_script);
    }
    for(const record of this.referencedDurableRecords?.(nodeId)??[]){
      if(nodeId!==undefined&&record.node_id!==nodeId)continue;
      if(record.control_script)protectedScripts.add(record.control_script);
    }
    return retireUnusedRemoteControlClients(this.nodes,{nodeId,keepKeys,protectedScripts,minIdleMs});
  }
  collectBundleReferences(nodeId:string):{references:CnsBundleReferences;referencesComplete:boolean}{
    const currentDirectories:string[]=[];
    const currentVersions:string[]=[];
    const inflightVersions=new Set<string>(this.remoteBundles.activeVersions(nodeId));
    for(const slot of this.cns.snapshot(nodeId)){
      const versionPart=slot.key.slice(slot.key.lastIndexOf(':')+1);
      if(!slot.done&&/^[a-f0-9]{64}$/.test(versionPart))inflightVersions.add(versionPart);
      if(slot.value){
        currentDirectories.push(slot.value.bundle.directory);
        currentVersions.push(slot.value.version);
      }
    }
    try{
      const readiness=this.nodes.get?.(nodeId)?.runtime_readiness;
      if(readiness?.bundle_directory)currentDirectories.push(readiness.bundle_directory);
      if(readiness?.installed_version)currentVersions.push(readiness.installed_version);
      if(readiness?.desired_version&&readiness.state==='checking')inflightVersions.add(readiness.desired_version);
    }catch{/* Node metadata optional in isolated tests. */}
    const activeWorkerScripts:Array<{id:string;scripts:Array<string|undefined>}>=[];
    for(const entry of this.entries.values()){
      if(entry.node!==nodeId)continue;
      const rec=entry.transport?.durable?.record??entry.durableTurn;
      activeWorkerScripts.push({id:entry.key,scripts:[rec?.runner,rec?.mcpScript,rec?.control_script,entry.transport?.mcpScript]});
    }
    const freshPreparationScripts:Array<{id:string;scripts:Array<string|undefined>}>=[];
    for(const [convId,fresh] of this.freshPreparations){
      if(fresh.node!==nodeId)continue;
      const entry=this.entries.get(convId);
      const rec=entry?.transport?.durable?.record??entry?.durableTurn;
      freshPreparationScripts.push({id:convId,scripts:[rec?.runner,rec?.mcpScript,rec?.control_script]});
    }
    const referencesComplete=typeof this.referencedDurableRecords==='function';
    const recoverableDurableTurns:Array<{id:string;scripts:Array<string|undefined>}>=[];
    if(referencesComplete){
      for(const rec of this.referencedDurableRecords!(nodeId)){
        if(rec.node_id!==nodeId)continue;
        recoverableDurableTurns.push({id:rec.session_id??'durable',scripts:[rec.runner,rec.mcpScript,rec.control_script]});
      }
    }
    const activeControlClientScripts=listRemoteControlClients(this.nodes,nodeId)
      .filter(item=>item.consumers>0||item.has_active_work)
      .map(item=>item.control_script);
    return{
      referencesComplete,
      references:{
        currentDirectories,currentVersions,inflightVersions:[...inflightVersions],
        activeWorkerScripts,freshPreparationScripts,recoverableDurableTurns,activeControlClientScripts,
      },
    };
  }
  private collectClientLeasePayload(nodeId: string) {
    const config = this.nodes.config(nodeId);
    const { references } = this.collectBundleReferences(nodeId);
    const dirs = new Set<string>();
    const versions = new Set<string>();
    let bundleDirectory: string | null = null;
    let bundleVersion: string | null = null;
    for (const slot of this.cns.snapshot(nodeId)) {
      if (slot.value) {
        bundleDirectory = slot.value.bundle.directory;
        bundleVersion = slot.value.version;
        dirs.add(slot.value.bundle.directory);
        versions.add(slot.value.version);
      }
    }
    try {
      const readiness = this.nodes.get?.(nodeId)?.runtime_readiness;
      if (!bundleDirectory && readiness?.bundle_directory) bundleDirectory = readiness.bundle_directory;
      if (!bundleVersion && readiness?.installed_version) bundleVersion = readiness.installed_version;
    } catch { /* Node metadata optional in isolated tests. */ }
    for (const dir of references.currentDirectories ?? []) dirs.add(dir);
    for (const ver of references.currentVersions ?? []) versions.add(ver);
    for (const ver of references.inflightVersions ?? []) versions.add(ver);
    const addScripts = (scripts: ReadonlyArray<string | undefined>) => {
      for (const script of scripts) {
        const extracted = extractBundleDirectoryFromScript(config.remote_root, script);
        if (extracted) dirs.add(extracted);
      }
    };
    for (const w of references.activeWorkerScripts ?? []) addScripts(w.scripts);
    for (const f of references.freshPreparationScripts ?? []) addScripts(f.scripts);
    for (const t of references.recoverableDurableTurns ?? []) addScripts(t.scripts);
    addScripts(references.activeControlClientScripts ?? []);
    const referencedDirectories = [...dirs].sort();
    const referencedVersions = [...versions].sort();
    const signature = canonical({
      runtime_hash: nodeRuntimeHash(config),
      bundleDirectory,
      bundleVersion,
      referencedDirectories,
      referencedVersions,
    });
    return { bundleDirectory, bundleVersion, referencedDirectories, referencedVersions, signature };
  }
  async refreshClientLease(nodeId: string, options?: { force?: boolean; signal?: AbortSignal }): Promise<void> {
    if (this.closed || nodeId === 'local' || !this.nodes.live?.has(nodeId)) return;
    const clientId = (this.nodes as Partial<Nodes>).clientInstanceId;
    if (!clientId || !isClientInstanceId(clientId)) return;
    let payload: ReturnType<ConversationRuntimes['collectClientLeasePayload']>;
    try {
      payload = this.collectClientLeasePayload(nodeId);
    } catch {
      return;
    }
    const last = this.clientLeaseLastPublished.get(nodeId);
    if (!options?.force && last && last.signature === payload.signature && Date.now() - last.at < this.clientLeaseRenewalIntervalMs) {
      return;
    }
    const existing = this.clientLeaseInFlight.get(nodeId);
    if (existing) {
      if (!options?.force) return existing;
      await existing.catch(() => {});
      if (this.closed || !this.nodes.live?.has(nodeId)) return;
      try {
        payload = this.collectClientLeasePayload(nodeId);
      } catch {
        return;
      }
      const after = this.clientLeaseLastPublished.get(nodeId);
      if (after && after.signature === payload.signature && Date.now() - after.at < 5000) return;
    }
    const abort = new AbortController();
    this.clientLeaseAborts.add(abort);
    const signal = options?.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
    let task!: Promise<void>;
    task = (async () => {
      try {
        await publishCnsClientLease({
          nodes: this.nodes,
          nodeId,
          clientId,
          bundleDirectory: payload.bundleDirectory,
          bundleVersion: payload.bundleVersion,
          referencedDirectories: payload.referencedDirectories,
          referencedVersions: payload.referencedVersions,
          signal,
        });
        this.clientLeaseLastPublished.set(nodeId, { signature: payload.signature, at: Date.now() });
      } catch (error) {
        if (!signal.aborted && !this.closed) {
          try {
            this.onCnsLeaseWarning?.({ node_id: nodeId, error: publicError(error) });
          } catch { /* Non-fatal diagnostic observer. */ }
        }
      } finally {
        this.clientLeaseAborts.delete(abort);
        if (this.clientLeaseInFlight.get(nodeId) === task) this.clientLeaseInFlight.delete(nodeId);
      }
    })();
    this.clientLeaseInFlight.set(nodeId, task);
    await task;
  }
  private ensureClientLeaseHeartbeat(nodeId: string): void {
    if (this.closed || nodeId === 'local' || this.clientLeaseHeartbeatTimers.has(nodeId)) return;
    const clientId = (this.nodes as Partial<Nodes>).clientInstanceId;
    if (!clientId || !isClientInstanceId(clientId)) return;
    const timer = setInterval(() => {
      if (this.closed || !this.nodes.live?.has(nodeId)) {
        this.stopClientLeaseHeartbeat(nodeId);
        return;
      }
      void this.refreshClientLease(nodeId);
    }, this.clientLeaseRenewalIntervalMs);
    timer.unref?.();
    this.clientLeaseHeartbeatTimers.set(nodeId, timer);
  }
  private stopClientLeaseHeartbeat(nodeId: string): void {
    const timer = this.clientLeaseHeartbeatTimers.get(nodeId);
    if (timer) {
      clearInterval(timer);
      this.clientLeaseHeartbeatTimers.delete(nodeId);
    }
  }
  onNodeDisconnected(nodeId: string): void {
    for (const check of this.historyChecks.values()) if (check.record.node_id === nodeId) check.controller.abort();
    this.stopClientLeaseHeartbeat(nodeId);
    const cleanupTimer = this.bundleCleanupTimers.get(nodeId);
    if (cleanupTimer) {
      clearTimeout(cleanupTimer);
      this.bundleCleanupTimers.delete(nodeId);
    }
  }
  async inspectRemoteBundles(nodeId:string,options:{signal?:AbortSignal;keepRecent?:number}={}):Promise<BundleCleanupPlan>{
    const signal=options.signal??new AbortController().signal;
    const config=this.nodes.config(nodeId);
    const inventory=await inspectRemoteBundleInventory({nodes:this.nodes,nodeId,signal,inventoryCache:this.bundleInventoryCache});
    const {references,referencesComplete}=this.collectBundleReferences(nodeId);
    const selfClientId=(this.nodes as Partial<Nodes>).clientInstanceId;
    return planCnsBundleRetention({nodeId,remoteRoot:config.remote_root,inventory,references,referencesComplete,keepRecent:options.keepRecent,selfClientId});
  }
  async cleanupRemoteBundles(nodeId:string,options:{signal?:AbortSignal;keepRecent?:number;dryRun?:boolean}={}):Promise<BundleCleanupResult&{retired_clients:RetiredControlClientSummary}>{
    const signal=options.signal??new AbortController().signal;
    const retired_clients=this.retireSupersededControlClients(nodeId);
    await this.refreshClientLease(nodeId,{force:true,signal});
    const plan=await this.inspectRemoteBundles(nodeId,{signal,keepRecent:options.keepRecent});
    const selfClientId=(this.nodes as Partial<Nodes>).clientInstanceId;
    const result=await executeRemoteBundleCleanup({
      nodes:this.nodes,nodeId,plan,signal,dryRun:options.dryRun,selfClientId,
      onDirectoryDeleted:dir=>{
        this.remoteBundles.forgetLocation(dir);
        this.bundleInventoryCache.forgetDirectory(nodeId,dir);
      },
    });
    return{...result,retired_clients};
  }
  /** Schedule throttled, single-flight background bundle cleanup on a live remote
   * node. Refuses to run unless complete durable-session reference accounting is
   * wired, never blocks session launches, and cancels cleanly on pool close(). */
  scheduleBackgroundBundleCleanup(
    nodeId: string,
    options?: { delayMs?: number; force?: boolean; keepRecent?: number },
  ): Promise<void> | null {
    if (
      this.closed ||
      nodeId === 'local' ||
      typeof this.referencedDurableRecords !== 'function' ||
      !this.nodes.live.has(nodeId) ||
      this.bundleCleanupInFlight.has(nodeId)
    ) {
      return null;
    }
    const now = Date.now();
    const lastRun = this.bundleCleanupLastRun.get(nodeId) ?? 0;
    if (!options?.force && lastRun > 0 && now - lastRun < this.bundleCleanupCooldownMs) {
      return null;
    }
    if (this.bundleCleanupTimers.has(nodeId)) {
      if (!options?.force) return null;
      clearTimeout(this.bundleCleanupTimers.get(nodeId)!);
      this.bundleCleanupTimers.delete(nodeId);
    }
    const delayMs = Math.max(0, options?.delayMs ?? 15_000);
    return new Promise<void>((resolve) => {
      const runCleanup = async () => {
        this.bundleCleanupTimers.delete(nodeId);
        if (this.closed || !this.nodes.live.has(nodeId) || this.bundleCleanupInFlight.has(nodeId)) {
          resolve();
          return;
        }
        const abort = new AbortController();
        this.bundleCleanupAborts.add(abort);
        this.bundleCleanupInFlight.add(nodeId);
        this.bundleCleanupLastRun.set(nodeId, Date.now());
        try {
          await this.cleanupRemoteBundles(nodeId, { signal: abort.signal, keepRecent: options?.keepRecent });
        } catch {
          // Background bundle hygiene must never disrupt foreground turns or crash coordinator.
        } finally {
          this.bundleCleanupInFlight.delete(nodeId);
          this.bundleCleanupAborts.delete(abort);
          resolve();
        }
      };
      if (delayMs === 0) {
        void runCleanup();
      } else {
        const timer = setTimeout(() => { void runCleanup(); }, delayMs);
        timer.unref?.();
        this.bundleCleanupTimers.set(nodeId, timer);
      }
    });
  }
  async prepareExecution(nodeId:string,signal:AbortSignal){
    if(nodeId==='local')return;
    const config=this.nodes.config(nodeId),binding=nodeRuntimeHash(config);
    if(config.remote_platform==='windows'||path.posix.normalize(config.remote_root)!==config.remote_root)return;
    if(!['ready','checking'].includes(this.nodes.get?.(nodeId).runtime_readiness.state??'unchecked'))
      this.nodes.setRuntimeReadiness?.(nodeId,{state:'checking',user:config.execution_user??config.username},binding);
    try{return await ensureRemoteRuntimeLayout({nodes:this.nodes,nodeId,signal});}
    catch(error){this.nodes.setRuntimeReadiness?.(nodeId,{state:'failed',user:config.execution_user??config.username,error:publicError(error)},binding);throw error;}
  }
  private cnsValue(nodeId:string,binding:string,version:string,layout:RemoteRuntimeLayout|undefined,bundle:{directory:string;reused:boolean},hello:RemoteControlHello|undefined,controlVersion:string,snapshot?:RuntimeBundleSnapshot):CnsPrepared {
    const client=hello?remoteControlClientFor(this.nodes,{node_id:nodeId,node_runtime_hash:binding,control_script:bundle.directory+'/crossnode-control-service.mjs',control_version:controlVersion}):undefined;
    const channel=client?.currentChannel;
    return {binding,version,layout,bundle,hello,controlVersion,...(snapshot?{snapshot}:{}),valid:()=>!!hello&&this.nodes.live.has(nodeId)&&nodeRuntimeHash(this.nodes.config(nodeId))===binding&&client?.connected===true&&client.currentChannel===channel&&client.currentHello?.epoch===hello.epoch};
  }
  private publishCns(nodeId:string,value:CnsPrepared){
    const config=this.nodes.config(nodeId);
    this.nodes.setRuntimeReadiness?.(nodeId,{state:'ready',user:value.layout?.user??config.execution_user??config.username,directory:value.layout?.directory??config.remote_root,checked_at:new Date().toISOString(),desired_version:value.version,installed_version:value.version,running_version:value.controlVersion,service_epoch:value.hello?.epoch,bundle_directory:value.bundle.directory},value.binding);
    this.ensureClientLeaseHeartbeat(nodeId);
    void this.scheduleBackgroundBundleCleanup(nodeId);
  }
  async adoptCnsPreparation(nodeId:string,receipt:{layout:RemoteRuntimeLayout;bundleDirectory:string;hello:RemoteControlHello;version:string}){
    const config=this.nodes.config(nodeId),binding=nodeRuntimeHash(config),controlBinding=nodeControlBinding(this.nodes,config),version=await this.bundles.preparationIdentity(),controlVersion=await this.bundles.controlIdentity();
    if(receipt.version!==version||receipt.hello.binding!==controlBinding||receipt.hello.version!==controlVersion||(receipt.layout.uid!==null&&receipt.hello.uid!==receipt.layout.uid))fail('NODE_CONFIG_CHANGED','CNS registration receipt changed.');
    const value=this.cnsValue(nodeId,binding,version,receipt.layout,{directory:receipt.bundleDirectory,reused:true},receipt.hello,controlVersion);
    this.cns.seed(nodeId,binding+':'+version,value);this.publishCns(nodeId,value);
    this.retireSupersededControlClients(nodeId);
    await this.refreshClientLease(nodeId,{force:true});
  }
  async prepareCns(nodeId:string,options:{signal?:AbortSignal;projectId?:string;onProgress?:(progress:RuntimeBundleProgress)=>void}={}):Promise<CnsPrepared>{
    if(this.closed)fail('CANCELLED','Runtime closed.');options.signal?.throwIfAborted();
    const config=this.nodes.config(nodeId),binding=nodeRuntimeHash(config),version=await this.bundles.preparationIdentity();
    const listener=options.onProgress;
    let listeners=this.cnsListeners.get(nodeId);if(!listeners){listeners=new Set();this.cnsListeners.set(nodeId,listeners);}if(listener)listeners.add(listener);
    let preparedNow=false;
    try{const prepared=await this.cns.run(nodeId,binding+':'+version,async signal=>{
      preparedNow=true;
      const assertCurrent=()=>{signal.throwIfAborted();if(this.closed||nodeRuntimeHash(this.nodes.config(nodeId))!==binding)fail('NODE_CONFIG_CHANGED','CNS node changed during preparation.');};
      assertCurrent();
      const snapshot=await this.bundleSnapshot();
      const files=snapshot.files;
      if(snapshot.version!==version)fail('RUNTIME_BUNDLE_CHANGED','CNS components changed during preparation.');
      const controlVersion=snapshot.controlVersion;
      this.nodes.setRuntimeReadiness?.(nodeId,{state:'checking',phase:'checking',user:config.execution_user??config.username,desired_version:version},binding);
      const prepBegan=performance.now();
      let prepPhase:RemoteControlDiagnosticPhase='prepare_layout';
      let observedEpoch:string|undefined,observedRunningVersion:string|undefined;
      try{
        const layout=await this.prepareExecution(nodeId,signal);assertCurrent();
        prepPhase='prepare_bundle';
        const bundle=await this.remoteBundles.ensure({nodes:this.nodes,nodeId,projectId:options.projectId??'runtime-prewarm',files,hashes:snapshot.hashes,signal,
          verifyAvailable:(request,verificationSignal)=>verifyAvailableRemoteBundle(this.nodes,nodeId,request,verificationSignal,timing=>this.recordControlTiming(nodeId,'cns-prepare',timing)),
          onProgress:progress=>{this.nodes.setRuntimeReadiness?.(nodeId,{state:'checking',phase:progress.stage,user:layout?.user,desired_version:version},binding);for(const fn of this.cnsListeners.get(nodeId)??[])fn(progress);}});
        assertCurrent();this.nodes.setRuntimeReadiness?.(nodeId,{state:'checking',phase:'connecting',user:layout?.user,desired_version:version,installed_version:version,bundle_directory:bundle.directory},binding);
        prepPhase='connect';
        const hello=await ensureRemoteControlConnection({nodes:this.nodes,nodeId,bundleDirectory:bundle.directory,controlBytes:files['crossnode-control-service.mjs'],controlVersion,executionUid:layout?.uid??undefined,signal,onTiming:timing=>this.recordControlTiming(nodeId,'cns-prepare',timing)});
        observedEpoch=hello?.epoch;observedRunningVersion=hello?.version;
        prepPhase='publish_manifest';
        if(hello)await publishCnsInstallation({nodes:this.nodes,nodeId,bundleDirectory:bundle.directory,files,hashes:snapshot.hashes,signal});
        assertCurrent();if(version!==await this.bundles.preparationIdentity())fail('RUNTIME_BUNDLE_CHANGED','CNS components changed during preparation.');
        const value=this.cnsValue(nodeId,binding,version,layout,bundle,hello,controlVersion,snapshot);
        if(hello){
          this.publishCns(nodeId,value);
          this.retireSupersededControlClients(nodeId,undefined,[remoteControlClientKey({
            node_id:nodeId,node_runtime_hash:binding,
            control_script:bundle.directory+'/crossnode-control-service.mjs',
            control_version:controlVersion,
          })]);
          await this.refreshClientLease(nodeId,{force:true,signal});
        }
        return value;
      }catch(error){
        if(!signal.aborted){
          const safeErrCode=error instanceof CrossnodeError&&/^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)?error.code:mapControlRuntimeErrorCode(error);
          this.recordControlDiagnostic({
            recorded_at:new Date().toISOString(),
            node_id:nodeId,
            method:'prepare_cns',
            phase:error instanceof RemoteControlRequestError&&error.phase?error.phase:prepPhase,
            code:safeErrCode,
            outcome:error instanceof RemoteControlRequestError?error.delivery:'rejected',
            service_epoch:observedEpoch,
            target_version:version,
            running_version:observedRunningVersion??controlVersion,
            elapsed_ms:Math.round(Math.max(0,performance.now()-prepBegan)*1000)/1000,
            ...(error instanceof RemoteControlRequestError&&error.startup?{startup:error.startup}:{}),
          });
        }
        if(!signal.aborted&&nodeRuntimeHash(this.nodes.config(nodeId))===binding)this.nodes.setRuntimeReadiness?.(nodeId,{state:'failed',user:config.execution_user??config.username,desired_version:version,error:publicError(error)},binding);throw error;
      }
    },value=>value.valid(),options.signal);return {...prepared,bundle:{...prepared.bundle,reused:prepared.bundle.reused||!preparedNow}};}finally{if(listener)listeners.delete(listener);if(!listeners.size)this.cnsListeners.delete(nodeId);}
  }
  async prewarmNode(nodeId:string):Promise<void>{if(this.closed||nodeId==='local')return;await this.prepareCns(nodeId);}

  private retirementInput(entry: Entry) {
    const spare = this.freshPreparations.get(entry.key);
    const unused = !entry.lastSessionId && entry.prewarm && spare?.mode === 'resume' &&
      spare.directory === entry.directory && !spare.claimed && !this.admissions.has(entry.key);
    return { conversationId: entry.key, sessionId: entry.lastSessionId,
      ...(unused ? { unclaimedResumePrewarm: true as const } : {}) };
  }
  private idleRetirementEligible(entry:Entry) {
    return !this.closed&&this.entries.get(entry.key)===entry&&providerCapabilitiesFor(entry.provider)?.idle_retirement===true&&entry.durable&&
      entry.alive&&!entry.closing&&!entry.preparing&&!entry.active&&!entry.transportLost&&
      entry.observerConnected!==false&&this.nodes.live.has(entry.node)&&!this.admissions.has(entry.key)&&
      !this.capacityReservations.has(entry.key)&&!this.freshPreparations.get(entry.key)?.claimed&&
      !entry.mcpOAuthPending?.size&&!entry.accountRequests?.size&&!this.hasPendingControl(entry)&&
      !entry.mcpMaintenance&&!entry.mcpRequests?.size&&!entry.metadataRequests?.size&&!entry.catalogRequests?.size&&!entry.quotaRequests?.size&&
      entry.idleRetirementSupported===true&&!!entry.transport?.closeIfIdle&&
      (!entry.lastSessionId||!!entry.completedNativeId);
  }
  private retireIdle(entry:Entry):Promise<boolean> {
    if(entry.idleRetirement)return entry.idleRetirement;
    const task=(async()=>{
      // Yield so the reservation is visible to competing input before checking.
      await Promise.resolve();
      if(!this.idleRetirementEligible(entry))return false;
      const permitted=this.canHibernateRuntime?.(this.retirementInput(entry));
      if(!permitted?.allowed||!this.idleRetirementEligible(entry))return false;
      const record=entry.durableTurn,sessionId=entry.lastSessionId;
      const stopped=await entry.transport!.closeIfIdle!({session_id:sessionId??null,
        native_session_id:entry.completedNativeId??entry.initialContext?.native_session_id??null});
      if(!stopped)return false;
      // No unconditional close after a busy/unknown reply. The transport has
      // proved this exact owner's exit; new input was waiting on this promise.
      this.clearLocalIdleTimer(entry);
      entry.alive=false;entry.intentionalStop=true;entry.host.shutdownHooks.delete(entry.shutdown);
      entry.readyReject(new Error('Idle runtime retired.'));
      const preparation=this.freshPreparations.get(entry.key);
      if(preparation?.directory===entry.directory){clearTimeout(preparation.timer);preparation.abort.abort();this.freshPreparations.delete(entry.key);}
      if(record&&record.session_id===sessionId&&record.conversation_id===entry.key&&
          record.lease_sha256===createHash('sha256').update(entry.lease).digest('hex'))this.onOwnedDurableRuntimeStopped?.(record);
      if(this.entries.get(entry.key)===entry)this.entries.delete(entry.key);
      if(entry.node!=='local')this.retireSupersededControlClients(entry.node);
      return true;
    })().catch(()=>false).finally(()=>{if(entry.idleRetirement===task)entry.idleRetirement=undefined;});
    entry.idleRetirement=task;return task;
  }
  private clearLocalIdleTimer(entry: Entry) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }
  private hasPendingControl(entry: Entry): boolean {
    if (entry.interrupt?.pending) return true;
    for (const record of entry.controls?.values() ?? []) {
      if (record.pending) return true;
    }
    return false;
  }
  private localIdleRetirementEligible(entry: Entry): boolean {
    return (
      !this.closed &&
      this.entries.get(entry.key) === entry &&
      entry.node === 'local' &&
      !entry.durable &&
      providerCapabilitiesFor(entry.provider)?.idle_retirement === true &&
      entry.alive &&
      !entry.closing &&
      !entry.preparing &&
      !entry.active &&
      !entry.transportLost &&
      !this.admissions.has(entry.key) &&
      !this.capacityReservations.has(entry.key) &&
      !this.freshPreparations.get(entry.key)?.claimed &&
      !entry.mcpMaintenance &&
      !entry.mcpRequests?.size &&
      !entry.mcpOAuthPending?.size &&
      !entry.metadataRequests?.size &&
      !entry.catalogRequests?.size &&
      !entry.accountRequests?.size &&
      !entry.quotaRequests?.size &&
      !this.hasPendingControl(entry) &&
      (!entry.lastSessionId || entry.provider === 'dsh' || !!entry.completedNativeId)
    );
  }
  private retireLocalIdle(entry: Entry): Promise<boolean> {
    if (entry.idleRetirement) return entry.idleRetirement;
    const task = (async () => {
      // Yield so the reservation is visible to competing input before checking.
      await Promise.resolve();
      if (!this.localIdleRetirementEligible(entry)) return false;
      const permitted = this.canHibernateRuntime?.(this.retirementInput(entry));
      if (!permitted?.allowed || !this.localIdleRetirementEligible(entry)) return false;
      this.clearLocalIdleTimer(entry);
      await this.drop(entry, true);
      return this.entries.get(entry.key) !== entry;
    })()
      .catch(() => false)
      .finally(() => {
        if (entry.idleRetirement === task) entry.idleRetirement = undefined;
      });
    entry.idleRetirement = task;
    return task;
  }
  private scheduleLocalIdleRetirement(entry: Entry, delayMs?: number) {
    this.clearLocalIdleTimer(entry);
    if (
      this.closed ||
      entry.node !== 'local' ||
      entry.durable ||
      !entry.alive ||
      entry.closing ||
      entry.active ||
      entry.preparing ||
      this.entries.get(entry.key) !== entry ||
      providerCapabilitiesFor(entry.provider)?.idle_retirement !== true
    ) {
      return;
    }
    const timeoutMs = delayMs ?? this.localIdleTimeoutMs(entry.key);
    if (timeoutMs === null || timeoutMs <= 0) return;
    const timer = setTimeout(() => {
      if (entry.idleTimer === timer) entry.idleTimer = undefined;
      void this.handleLocalIdleTimeout(entry);
    }, timeoutMs);
    timer.unref?.();
    entry.idleTimer = timer;
  }
  private async handleLocalIdleTimeout(entry: Entry): Promise<void> {
    if (this.closed || this.entries.get(entry.key) !== entry || !entry.alive || entry.closing) return;
    if (!this.canHibernateRuntime) return;
    const baseTimeoutMs = this.localIdleTimeoutMs(entry.key);
    if (baseTimeoutMs === null || baseTimeoutMs <= 0) return;
    if (entry.active || entry.preparing || this.admissions.has(entry.key)) return;
    const elapsed = Date.now() - entry.idleAt;
    if (elapsed < baseTimeoutMs) {
      this.scheduleLocalIdleRetirement(entry, Math.max(10, baseTimeoutMs - elapsed));
      return;
    }
    const retired = await this.retireLocalIdle(entry);
    if (retired) return;
    if (
      !this.closed &&
      this.entries.get(entry.key) === entry &&
      entry.alive &&
      !entry.closing &&
      !entry.active &&
      !entry.preparing &&
      !this.admissions.has(entry.key) &&
      !entry.idleTimer
    ) {
      const retryMs = Math.min(60_000, Math.max(50, Math.trunc(baseTimeoutMs / 4)));
      this.scheduleLocalIdleRetirement(entry, retryMs);
    }
  }
  private effectiveResidentCount(nodeId?: string):number{
    if (nodeId === undefined) {
      let reserved=0;
      for(const key of this.capacityReservations)if(!this.entries.has(key))reserved++;
      return this.entries.size+reserved;
    }
    let count=0;
    for(const entry of this.entries.values())if(entry.node===nodeId)count++;
    return count;
  }
  // Break ties within the existing swarm/sidecar tiers. A confirmed native context is
  // reusable evidence, not a claim that its transport is still connected.
  private retention(entry: Entry, now: number) {
    if (entry.prewarm && !entry.lastSessionId) return -1;
    // A live Codex process which has already negotiated HTTPS avoids the
    // observed WS retry cost. Foreground interest and capacity limits win.
    const adapted=entry.node!=='local' && entry.provider==='codex' && entry.codexFallbackAt &&
      now-entry.codexFallbackAt<600_000;
    const reusable = entry.completedNativeId && !entry.mcpUncertain && !entry.transportLost &&
      entry.observerConnected !== false ? (adapted ? 1.5 : 1) : 0;
    if (!entry.selectedAt || now - entry.selectedAt > 300_000) return reusable;
    return reusable + (this.lastSelected === entry.key ? 8 : 0) + (entry.recentSelections ?? 1);
  }
  private evictionScore(conversationId: string): number {
    const sidecarPenalty = this.isSidecarConversation?.(conversationId) === true ? -1 : 0;
    if (!this.warmPoolEvictionScore) return sidecarPenalty;
    try {
      const score = this.warmPoolEvictionScore(conversationId);
      if (typeof score === 'number' && Number.isFinite(score)) {
        return score === 0 && sidecarPenalty < 0 ? sidecarPenalty : score;
      }
    } catch {
      /* Eviction scoring must not break resident capacity trimming. */
    }
    return sidecarPenalty;
  }
  private isEvictionBackedOff(entry: Entry, now = Date.now()): boolean {
    const backoff = this.failedEvictionBackoff.get(entry);
    return backoff !== undefined && backoff.until > now;
  }
  private recordFailedEviction(entry: Entry, now = Date.now()): void {
    const failures = (this.failedEvictionBackoff.get(entry)?.failures ?? 0) + 1;
    const cooldownMs = Math.min(
      this.failedEvictionMaxCooldownMs,
      this.failedEvictionBaseCooldownMs * 2 ** Math.min(failures - 1, 4),
    );
    this.failedEvictionBackoff.set(entry, { until: now + cooldownMs, failures });
  }
  /** Retire idle runtimes with bounded parallelism (up to 3) while respecting
   * active capacity reservations so concurrent starts neither over-trim nor
   * collide on the same idle victim. Failed retirements retain recoverable state. */
  private async trimResidentCapacity(target:number, nodeId?:string){
    const TRIM_CONCURRENCY=3;
    const attempted=new WeakSet<Entry>();
    while(!this.closed){
      const now=Date.now();
      let inFlight=0;
      const inFlightPromises:Promise<void>[]=[];
      for(const [entry,pending] of this.trimmingEntries){
        if(this.entries.get(entry.key)===entry && (nodeId===undefined || entry.node===nodeId)){
          inFlight++;
          inFlightPromises.push(pending);
        }
      }
      const rawExcess=this.effectiveResidentCount(nodeId)-target;
      if(rawExcess<=0)break;
      const remainingExcess=rawExcess-inFlight;
      if(remainingExcess<=0){
        if(!inFlightPromises.length)break;
        await Promise.race(inFlightPromises).catch(()=>{});
        continue;
      }
      const batch:Entry[]=[];
      const candidates=[...this.entries.values()]
        .filter(entry=>nodeId===undefined||entry.node===nodeId)
        .map(entry=>({entry,score:this.evictionScore(entry.key),keep:this.retention(entry,now)}))
        .sort((a,b)=>a.score-b.score || a.keep-b.keep || a.entry.idleAt-b.entry.idleAt)
        .map(item=>item.entry);
      for(const entry of candidates){
        if(batch.length>=Math.min(remainingExcess,TRIM_CONCURRENCY))break;
        if(attempted.has(entry)||this.trimmingEntries.has(entry)||this.isEvictionBackedOff(entry,now)||
            this.freshPreparations.get(entry.key)?.claimed ||
            entry.active||entry.preparing||entry.closing||entry.mcpMaintenance||
            entry.idleRetirement||this.admissions.has(entry.key)||this.capacityReservations.has(entry.key))continue;
        attempted.add(entry);
        batch.push(entry);
      }
      if(!batch.length){
        if(inFlightPromises.length){
          await Promise.race(inFlightPromises).catch(()=>{});
          continue;
        }
        break;
      }
      const tasks=batch.map(entry=>{
        let settled=false;
        let task!:Promise<void>;
        task=(async()=>{
          try{
            if (entry.durable && ((entry.prewarm && !entry.lastSessionId) ||
                ((entry.idleRetirementSupported === true || entry.provider === 'claude') &&
                  providerCapabilitiesFor(entry.provider)?.idle_retirement === true))) {
              await this.retireIdle(entry);
            }else if(this.canHibernateRuntime){
              if(entry.node==='local'&&!entry.durable&&providerCapabilitiesFor(entry.provider)?.idle_retirement===true){
                await this.retireLocalIdle(entry);
              }else{
                const permitted=this.canHibernateRuntime(this.retirementInput(entry));
                if(permitted.allowed&&this.entries.get(entry.key)===entry&&!entry.active&&!entry.preparing&&!entry.closing&&
                    !entry.mcpMaintenance&&!this.admissions.has(entry.key)&&!this.capacityReservations.has(entry.key)){
                  await this.drop(entry);
                }
              }
            }else{
              await this.drop(entry);
            }
            if(this.entries.get(entry.key)!==entry){
              this.failedEvictionBackoff.delete(entry);
            }
          }catch{
            // Failed eviction retains recoverable ownership and must never abort
            // either the initiating launch or concurrent trim waiters; cool down
            // this entry so subsequent launches do not repeatedly stall on it.
            if(this.entries.get(entry.key)===entry&&!entry.active&&!entry.preparing){
              this.recordFailedEviction(entry);
            }
          }finally{
            settled=true;
            if(this.trimmingEntries.get(entry)===task){
              this.trimmingEntries.delete(entry);
            }
          }
        })();
        if(!settled){
          this.trimmingEntries.set(entry,task);
        }
        return task;
      });
      await Promise.allSettled(tasks);
    }
  }
  private async expireFreshPreparation(conversationId:string,candidate:FreshPreparation){
    if(this.closed||this.freshPreparations.get(conversationId)!==candidate||candidate.claimed||this.admissions.has(conversationId))return;
    const entry=this.entries.get(conversationId);
    if(entry&&(entry.durable?await this.retireIdle(entry):await this.retireLocalIdle(entry)))return;
    if(this.closed||this.freshPreparations.get(conversationId)!==candidate||this.admissions.has(conversationId))return;
    // Expiry does not authorize killing a SessionStart hook or native child.
    // Keep the original candidate with staged backoff until its worker acknowledges idle exit.
    const attempt=(this.freshPreparationRetries.get(candidate)??0)+1;
    this.freshPreparationRetries.set(candidate,attempt);
    const backoffMs=Math.min(60000,15000*2**Math.min(attempt-1,2));
    candidate.expiresAt=Date.now()+backoffMs;
    candidate.timer=setTimeout(()=>void this.expireFreshPreparation(conversationId,candidate),backoffMs);
    candidate.timer.unref?.();
  }

  clearCodexRetention(profileId:string) {
    for (const entry of this.entries.values())
      if(entry.codexProfileId===profileId)entry.codexFallbackAt=undefined;
  }
  unclaimedCodexPreparation(profileId: string) {
    for (const [key, candidate] of this.freshPreparations) {
      if (candidate.codexProfileId === profileId && !candidate.claimed && !this.admissions.has(key)) return key;
    }
  }

  hasAliveResident(conversationId: string): boolean {
    const entry = this.entries.get(conversationId);
    return !!(
      entry &&
      entry.alive &&
      !entry.closing &&
      !entry.preparing &&
      (!entry.prewarm || !!entry.lastSessionId) &&
      !entry.transportLost
    );
  }

  /** User activity refreshes local LRU and idle time. The existing timer rechecks idleAt.
   * Remote workers own their own idle deadline, and spares keep their original expiry. */
  noteResidentSelection(conversationId: string): void {
    const entry = this.entries.get(conversationId);
    const changed = this.lastSelected !== conversationId;
    this.lastSelected = conversationId;
    if (!entry?.lastSessionId || entry.active || entry.idleRetirement || !this.hasAliveResident(conversationId)) return;
    const now = Date.now();
    const recent = entry.selectedAt && now - entry.selectedAt < 300_000 ? entry.recentSelections ?? 0 : 0;
    entry.recentSelections = Math.min(4, Math.max(1, recent + Number(changed)));
    entry.selectedAt = now;
    if (entry.node === 'local') { entry.idleAt = now; return; }
    if (entry.transport?.wakeObserver && this.nodes.live?.has(entry.node)) entry.transport.wakeObserver();
    // Tell the same idle worker about real foreground interest. Do not acquire
    // a new transport or prolong an unclaimed spare or background sidecar.
    if (!entry.idleTouchSupported || !entry.transport || !entry.completedNativeId ||
        this.isSidecarConversation?.(entry.key) || !this.idleRetirementEligible(entry) ||
        now - (entry.lastIdleTouch ?? entry.idleAt) < 60_000) return;
    const id = 'focus-' + randomBytes(12).toString('hex');
    const filename = controlFilename(entry.lease,id);
    entry.lastIdleTouch = now;
    void entry.transport.write(filename,JSON.stringify({
      lease:entry.lease, session_id:entry.lastSessionId, expected_native_session_id:entry.completedNativeId,
      id, action:'idle_touch', text:'', sequence:1, expires_at:now+15_000,
    }),true).catch(()=>{});
  }

  /** Local projection only: reading the dashboard never prepares or claims a process. */
  initialConversationContext(conversationId:string):InitialConversationContext|undefined {
    const candidate=this.freshPreparations.get(conversationId);
    if(!candidate||candidate.claimed||(candidate.mode??'fresh')!=='fresh'||this.admissions.has(conversationId))return;
    const entry=this.entries.get(conversationId);
    if(entry&&entry.provider!=='claude')return;
    const identity=hash(canonical({directory:candidate.directory,profile:candidate.profile,controls:candidate.controls,
      lease:entry?.lease??null,native:entry?.initialContext?.native_session_id??null}));
    try {
      if(this.closed||candidate.abort.signal.aborted||candidate.expiresAt<=Date.now()||!candidate.valid()||
          (candidate.node!=='local'&&!this.nodes.live.has(candidate.node))||entry&&(!entry.alive||entry.closing||entry.transportLost||
          // Before the first sample, a not-yet-synchronized observer is normal
          // startup. After a sample exists it must never remain visible offline.
          entry.initialContextConnected===false&&entry.initialContext!==undefined||
          (candidate.node!=='local'&&entry.nodeBinding!==nodeRuntimeHash(this.nodes.config(candidate.node)))))
        return {phase:'unavailable',identity:hash(identity+':unavailable')};
    }catch{return {phase:'unavailable',identity:hash(identity+':unavailable')};}
    if(entry?.lastSessionId||entry?.active)return;
    if(entry?.initialContextUnavailable||entry?.controlVersion!==undefined&&!entry.initialContextSupported||
        entry?.initialContextReadyAt!==undefined&&!entry.initialContext&&Date.now()-entry.initialContextReadyAt>5000)
      return {phase:'unavailable',identity:hash(identity+':unavailable')};
    const reading=entry?.initialContext;
    return reading
      ? {phase:'initial',identity,reading:{context:structuredClone(reading.context),observed_at:reading.observed_at,
          ...(reading.model?{model:reading.model}:{})}}
      : {phase:'initializing',identity};
  }

  /** Prepare one explicitly selected conversation (fresh or idle resume). No session row, model
   * input or project capability is created by this path. */
  async prepareFreshConversation(options: {
    conversationId: string;
    host: Host;
    profile: AgentRuntimeSnapshot;
    nativeControls?: NativeControls;
    mode?: 'fresh' | 'resume';
    history?: ClaudeHistoryTarget;
    codexThread?: 'new' | ClaudeHistoryTarget;
    nativeCwd?: string;
    checkout?: CheckoutIdentity;
    valid: () => boolean;
  }): Promise<void> {
    const { conversationId, profile, host } = options;
    const mode = options.mode ?? 'fresh';
    const observe = (reason: string) => this.prewarmDiagnostic(conversationId, profile.node_id, 'prepare', reason);
    const caps = providerCapabilitiesFor(profile.provider);
    if (
      this.closed ||
      !(mode === 'resume' ? caps?.resume_prewarm : caps?.fresh_prewarm) ||
      !options.valid()
    ) {
      observe('ineligible');
      return;
    }
    if (profile.provider === 'claude') {
      if (mode==='resume'
        ? !options.history || profile.node_id==='local' || !options.history.source || !options.history.native ||
          (!!options.nativeControls && options.nativeControls.provider!=='claude')
        : !!options.history || options.nativeControls?.provider !== 'claude' ||
          options.nativeControls.permission_mode === 'crossnode_read_only') {
        observe('ineligible');
        return;
      }
    } else if (options.nativeControls && options.nativeControls.provider !== profile.provider) {
      observe('ineligible');
      return;
    }
    if (this.hasAliveResident(conversationId) || this.entries.get(conversationId)?.active) {
      observe('existing_runtime');
      return;
    }
    const isLocal = profile.node_id === 'local';
    let remoteConfig: ReturnType<Nodes['config']> | null = null;
    if (isLocal) {
      if (!host.config?.state_dir) {
        observe('ineligible');
        return;
      }
    } else {
      if (!this.onDurableTurnRegistered || !this.onDurableFrame || !this.nodes.live.has(profile.node_id)) {
        observe('ineligible');
        return;
      }
      remoteConfig = this.nodes.config(profile.node_id);
      if (remoteConfig.remote_platform === 'windows') {
        if (
          !supportsRemoteControl(
            remoteConfig.remote_root,
            remoteConfig.remote_root + '/session-prewarm',
            Buffer.alloc(1),
            remoteConfig.remote_platform,
          )
        ) {
          observe('unsupported_platform');
          return;
        }
      } else if (
        !path.posix.isAbsolute(remoteConfig.remote_root) ||
        path.posix.normalize(remoteConfig.remote_root) !== remoteConfig.remote_root
      ) {
        observe('unsupported_platform');
        return;
      }
    }
    const existing = this.freshPreparations.get(conversationId);
    const controls = canonical(options.nativeControls ?? null);
    const spare = this.entries.get(conversationId);
    const codexRoute = this.codexRoute?.(profile);
    const codexThread = profile.provider==='codex' && !profile.runtime?.swarm &&
      (mode==='fresh' ? options.codexThread==='new' : options.codexThread!=='new' && (!isLocal || !!options.nativeControls))
        ? options.codexThread : undefined;
    const existingMode = existing?.mode ?? 'fresh';
    const existingModeMatches =
      mode === 'resume' ? existingMode === 'resume' || existingMode === 'fresh' : existingMode === 'fresh';
    if (
      existing &&
      existing.node === profile.node_id &&
      existing.profile === profile.runtime_hash && existing.codexRoute === codexRoute &&
      existing.controls === controls && canonical(existing.history)===canonical(options.history) &&
      canonical(existing.codexThread)===canonical(codexThread) &&
      (!codexThread || (existing.codexRevision===profile.profile_revision && existing.codexProfileId===profile.profile_id)) &&
      existingModeMatches &&
      spare?.prewarmState !== 'failed' && spare?.prewarmState !== 'discarded' && !spare?.transportLost &&
      !existing.abort.signal.aborted &&
      existing.expiresAt > Date.now() &&
      existing.valid()
    ) {
      observe('already_prepared');
      return existing.done;
    }
    if (existing?.claimed || this.admissions.has(conversationId)) { observe('input_admitted'); return; }
    const selection=(this.freshSelectionSequence.get(profile.node_id)??0)+1;
    this.freshSelectionSequence.set(profile.node_id,selection);
    if (existing) await this.discardFreshPreparation(conversationId);
    // A → B → A can reselect A after its slot was removed but before close completed.
    else if (spare?.prewarm && !spare.lastSessionId && spare.closing) await spare.closing;
    if(this.freshSelectionSequence.get(profile.node_id)!==selection){observe('selection_changed');return;}
    if (this.entries.has(conversationId)) { observe('existing_runtime'); return; }
    // Only explicit create/select may replace an idle chat. Dashboard
    // polling never enters this path, and a reserved/admitted turn owns its slot.
    for (const [key, other] of this.freshPreparations) {
      if (other.node !== profile.node_id) continue;
      if (key === conversationId) continue;
      if(other.claimed||this.admissions.has(key)||this.entries.get(key)?.active){observe('node_slot_occupied');return;}
      await this.discardFreshPreparation(key);
      if(this.freshSelectionSequence.get(profile.node_id)!==selection){observe('selection_changed');return;}
    }
    if (this.closed || this.admissions.has(conversationId) || !options.valid()||
        this.freshSelectionSequence.get(profile.node_id)!==selection) { observe('selection_changed'); return; }
    const history=profile.provider==='claude' ? options.history : undefined;
    const original = history ?? (!isLocal && codexThread!=='new' ? codexThread : undefined);
    if (original && (!remoteConfig || !original.directory.startsWith(remoteConfig.remote_root+'/') ||
        original.directory.split('/').includes('..') || original.directory.includes('\\') ||
        this.retainedDurableRuntime?.(conversationId,profile.node_id,original.directory))) {
      observe('history_not_confirmed'); return;
    }
    const directory = original ? original.directory : isLocal
      ? path.join(host.config.state_dir, 'agent-runs', 'prewarm-' + randomBytes(12).toString('hex'))
      : remoteConfig!.remote_platform === 'windows'
        ? remoteConfig!.remote_root + '/session-prewarm-' + randomBytes(18).toString('hex')
        : executionRuntimeRoot(remoteConfig!.remote_root, remoteConfig!.execution_user ?? remoteConfig!.username) +
            '/session-prewarm-' + randomBytes(18).toString('hex');
    const candidate: FreshPreparation = { codexRoute, history, codexThread, codexRevision:profile.profile_revision,
      codexProfileId: profile.provider === 'codex' ? profile.profile_id : undefined,
      node: profile.node_id, mode, directory, profile: profile.runtime_hash,
      controls, claimed: false, expiresAt: Date.now() + 300_000, abort: new AbortController(), done: Promise.resolve(),valid:options.valid };
    this.freshPreparations.set(conversationId, candidate);
    observe('started');
    candidate.timer = setTimeout(() => {
      observe('expired');
      void this.expireFreshPreparation(conversationId,candidate);
    }, 300_000);
    candidate.timer.unref();
    candidate.done = (async () => {
      let entry: Entry | undefined;
      try {
        const bundleVersion = await this.bundles.identity();
        const environment = isLocal
          ? await nativeAgentEnvironment(profile.provider, profile.runtime, process.env)
          : undefined;
        candidate.abort.signal.throwIfAborted();
        if (this.closed || !options.valid() || this.entries.has(conversationId)) return;
        const currentRemoteConfig = isLocal ? null : this.nodes.config(profile.node_id);
        const nodeBinding = currentRemoteConfig ? nodeRuntimeHash(currentRemoteConfig) : null;
        if (codexThread && (profile.node_runtime_hash??null)!==nodeBinding) return;
        if (original && ((profile.node_runtime_hash && profile.node_runtime_hash!==nodeBinding) ||
            this.retainedDurableRuntime?.(conversationId,profile.node_id,directory) ||
            this.admissions.has(conversationId) && !candidate.claimed)) return;
        const checkoutBinding =
          options.checkout && (options.checkout.id !== 'primary' || options.checkout.generation > 1)
            ? {
                checkout_id: options.checkout.id,
                checkout_generation: options.checkout.generation,
                checkout_root_fs_id: options.checkout.root_fs_id,
                ...(isLocal ? { native_cwd: options.checkout.code_root } : {}),
              }
            : {};
        const binding = hash(canonical({
          directory,
          runtime: profile.runtime_hash,
          ...(codexRoute ? {codexRoute} : {}),
          nodeBinding,
          environment,
          bundleVersion,
          ...checkoutBinding,
        }));
        const nativeCwd = original ? original.directory : isLocal
          ? (options.nativeCwd ?? options.checkout?.code_root ?? host.files?.root ?? host.config?.workspace?.root)
          : (options.nativeCwd ?? directory);
        const mcpConfig = profile.provider === 'claude'
          ? (isLocal ? path.join(directory, 'runtime-prewarm-mcp.json') : directory + '/runtime-prewarm-mcp.json')
          : undefined;
        let readyResolve!: () => void, readyReject!: (error: Error) => void;
        const ready = new Promise<void>((yes, no) => { readyResolve = yes; readyReject = no; });
        void ready.catch(() => {});
        entry = {
          key: conversationId,
          codexRoute, codexProfileId: candidate.codexProfileId,codexRevision:profile.profile_revision,
          node: profile.node_id,
          provider: profile.provider,
          host,
          directory,
          binding,
          nodeBinding,
          lease: randomBytes(24).toString('hex'),
          ready,
          readyResolve,
          readyReject,
          alive: true,
          preparing: true,
          idleAt: Date.now(),
          intentionalStop: false,
          durable: !isLocal,
          shutdown: async () => {},
          prewarm: {
            expires_at: candidate.expiresAt,
            input: {
              provider: profile.provider as PrewarmProvider,
              ...(history ? {history_native_id:history.native} : {}),
              ...(codexThread ? {codex_thread:codexThread==='new'?{kind:'fresh' as const}:
                {kind:'resume' as const,thread_id:codexThread.native}} : {}),
              executable: profile.executable,
              executable_args: profile.executable_args,
              ...(mcpConfig ? { mcp_config: mcpConfig } : {}),
              ...(options.nativeControls ? { native_controls: options.nativeControls } : {}),
              ...(nativeCwd ? { native_cwd: nativeCwd } : {}),
              ...(profile.model ? { model: profile.model } : {}),
              runtime: profile.runtime,
            },
          },
        };
        const owned = entry;
        entry.shutdown = () => this.drop(owned);
        this.entries.set(conversationId, entry);
        host.shutdownHooks.add(entry.shutdown);
        const transport = await this.start(entry, environment, candidate.abort.signal);
        entry.transport = transport;
        if (!entry.alive || candidate.abort.signal.aborted) {
          await transport.close();
          throw new Error('Unclaimed preparation was cancelled.');
        }
        await waitForWorkerReady(entry);
        entry.preparing = false;
      } catch (error) {
        if (entry) await this.drop(entry).catch(() => {});
        throw error;
      } finally {
        if (!entry?.alive && this.freshPreparations.get(conversationId) === candidate) {
          this.freshPreparations.delete(conversationId);
          clearTimeout(candidate.timer);
        }
      }
    })();
    // Callers may deliberately detach speculative work from the UI request.
    void candidate.done.catch(() => {});
    return candidate.done;
  }

  /** Called before recording a session's directory for fresh or idle-resume prewarm adoption. */
  freshConversationDirectory(
    conversationId: string,
    profile: AgentRuntimeSnapshot,
    controls?: NativeControls,
    mode: 'fresh' | 'resume' = 'fresh',
    history?: ClaudeHistoryTarget,
    turnId?:string,
  ): string | undefined {
    const caps = providerCapabilitiesFor(profile.provider);
    if (!(mode === 'resume' ? caps?.resume_prewarm : caps?.fresh_prewarm)) return;
    const candidate = this.freshPreparations.get(conversationId);
    const candidateMode = candidate?.mode ?? 'fresh';
    const modeMatches =
      mode === 'resume' ? candidateMode === 'resume' || candidateMode === 'fresh' : candidateMode === 'fresh';
    const reason = !candidate ? 'not_prepared' : candidate.abort.signal.aborted ? 'cancelled' :
      candidate.reservedBy && candidate.reservedBy!==turnId ? 'already_reserved' :
      candidate.expiresAt <= Date.now() ? 'expired' : candidate.node !== profile.node_id ? 'node_changed' :
      candidate.profile !== profile.runtime_hash ? 'profile_changed' : candidate.controls !== canonical(controls ?? null) ? 'controls_changed' :
      candidate.codexRoute !== this.codexRoute?.(profile) ? 'route_changed' :
      !modeMatches ? 'mode_changed' :
      candidate.codexThread && (candidate.codexProfileId!==profile.profile_id || candidate.codexRevision!==profile.profile_revision ||
        (candidate.codexThread==='new' ? mode!=='fresh' : mode!=='resume'||canonical(candidate.codexThread)!==canonical(history)))
        ? 'context_changed' :
      profile.provider==='claude' && mode==='resume' && (!candidate.history ||
        canonical(candidate.history)!==canonical(history)) ? 'context_changed' :
      this.admissions.has(conversationId) ? 'input_admitted' : undefined;
    if (reason || !candidate) { this.prewarmDiagnostic(conversationId, profile.node_id, 'reserve', reason ?? 'not_prepared'); return; }
    const entry = this.entries.get(conversationId);
    // Even a failed CLI can leave a usable worker for the admitted cold start.
    this.prewarmDiagnostic(conversationId, profile.node_id, 'reserve', entry?.prewarmState ?? 'preparing');
    candidate.claimed = true;
    candidate.reservedBy = turnId;
    return candidate.directory;
  }

  /** A cancelled queue entry may never reach runOwned to consume its spare. */
  async releaseUnconsumedReservation(conversationId:string,turnId:string) {
    const candidate=this.freshPreparations.get(conversationId);
    if(!candidate?.claimed || candidate.reservedBy!==turnId || this.admissions.has(conversationId))return;
    await this.closeSpare(conversationId,candidate);
  }

  async discardFreshPreparation(conversationId: string): Promise<void> {
    const candidate = this.freshPreparations.get(conversationId);
    if (!candidate || this.admissions.has(conversationId)) return;
    await this.closeSpare(conversationId, candidate);
  }

  private async closeSpare(conversationId: string, candidate: FreshPreparation): Promise<void> {
    const entry = this.entries.get(conversationId);
    if (entry?.active || (entry && entry.directory !== candidate.directory)) return;
    this.freshPreparations.delete(conversationId);
    clearTimeout(candidate.timer);
    candidate.abort.abort();
    // Reject worker readiness and close the transport before waiting for startup;
    // a lost ready frame must not make cancellation wait on itself forever.
    let stopError: unknown;
    if (entry && this.entries.get(conversationId) === entry)
      try { await this.drop(entry); } catch (error) { stopError = error; }
    await candidate.done.catch(() => {});
    if (stopError) throw stopError;
  }
  interjectionCapability(conversationId: string, sessionId: string): NativeInterjectionCapability {
    const entry = this.entries.get(conversationId);
    if (
      !entry?.alive ||
      entry.closing ||
      entry.active?.id !== sessionId ||
      entry.active.signal?.aborted
    )
      return { supported: false, reason: 'NO_ACTIVE_TURN' };
    if (entry.controlVersion !== 3)
      return { supported: false, reason: 'UNSUPPORTED_RUNTIME_PROTOCOL' };
    return entry.controlCapability?.sessionId === sessionId
      ? { ...entry.controlCapability.value }
      : { supported: false, reason: 'RUNTIME_NOT_READY' };
  }

  /** Reads metadata from the exact initialized provider. Never submits a turn or changes its grant. */
  async readModelCatalog(profile: CatalogProfile, signal: AbortSignal): Promise<ModelCatalog | null> {
    const key = residentCatalogKey(profile);
    if (!key || signal.aborted || this.closed) return null;
    const nodeBinding = profile.node_id === 'local' ? null : nodeRuntimeHash(this.nodes.config(profile.node_id));
    const entry = [...this.entries.values()]
      .filter(item => item.alive && !item.closing && !item.preparing && !item.transportLost &&
        item.controlVersion === 3 && item.catalogSupported && item.transport && item.lastSessionId &&
        item.catalogScope?.key === key && item.catalogScope.nodeBinding === nodeBinding)
      .sort((left, right) => right.idleAt - left.idleAt)[0];
    if (!entry?.transport || !entry.lastSessionId) return null;
    const transport = entry.transport, sessionId = entry.lastSessionId;
    const id = 'catalog-' + randomBytes(16).toString('hex');
    const filename = controlFilename(entry.lease, id), expires = Date.now() + 3000;
    let settled = false;
    let resolve!: (catalog: ModelCatalog | null) => void;
    const result = new Promise<ModelCatalog | null>(done => { resolve = done; });
    const finish = (catalog: ModelCatalog | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      entry.catalogRequests?.delete(id);
      void transport.remove(filename).catch(() => {});
      resolve(catalog);
    };
    const cancel = () => finish(null);
    const timer = setTimeout(cancel, 3000);
    (entry.catalogRequests ??= new Map()).set(id, { sessionId, finish });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    const sequence = entry.controlSequence = (entry.controlSequence ?? 0) + 1;
    const publication = (entry.controlPublication ?? Promise.resolve()).then(async () => {
      if (settled) return;
      await transport.write(filename, JSON.stringify({ lease: entry.lease, session_id: sessionId,
        id, text: '', action: 'model_catalog', expires_at: expires, sequence }), true, () => {
        if (settled || signal.aborted || Date.now() >= expires || !entry.alive || entry.closing ||
            entry.lastSessionId !== sessionId)
          fail('CANCELLED', 'Resident model metadata request expired.');
      });
    }).catch(cancel);
    entry.controlPublication = Promise.race([publication, result.then(() => {})]);
    return result;
  }

  async readNativeMetadata(conversationId:string,sessionId:string,nativeId:string,title=false,signal=AbortSignal.timeout(5000)):Promise<NativeMetadata|null>{
    const entry=this.nativeMcpEntry(conversationId,sessionId,nativeId);
    if(!entry?.transport||!entry.metadataSupported||entry.active||entry.mcpMaintenance||entry.completedNativeId!==nativeId||(!title&&(entry.provider==='codex'||entry.provider==='minimax'||entry.provider==='zcode'||entry.provider==='grok')))return null;
    const transport=entry.transport;
    const id = 'catalog-' + randomBytes(16).toString('hex');
    const filename = controlFilename(entry.lease, id), expires = Date.now() + 5000;
    let settled = false;
    let resolve!: (catalog: NativeMetadata | null) => void;
    const result = new Promise<NativeMetadata | null>(done => { resolve = done; });
    const finish = (catalog: NativeMetadata | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      entry.metadataRequests?.delete(id);
      void transport.remove(filename).catch(() => {});
      resolve(catalog);
    };
    const cancel = () => finish(null);
    const timer = setTimeout(cancel, 5000);
    (entry.metadataRequests ??= new Map()).set(id, { sessionId, nativeId, finish });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    const sequence = entry.controlSequence = (entry.controlSequence ?? 0) + 1;
    const publication = (entry.controlPublication ?? Promise.resolve()).then(async () => {
      if (settled) return;
      await transport.write(filename, JSON.stringify({ lease: entry.lease, session_id: sessionId,
        id, text: '', action: title?'native_metadata_title':'native_metadata',expected_native_session_id:nativeId, expires_at: expires, sequence }), true, () => {
        if (settled || signal.aborted || Date.now() >= expires || !entry.alive || entry.closing ||
            entry.lastSessionId !== sessionId)
          fail('CANCELLED', 'Resident model metadata request expired.');
      });
    }).catch(cancel);
    entry.controlPublication = Promise.race([publication, result.then(() => {})]);
    return result;
  }
  async readResidentAccount(profile:CatalogProfile,signal:AbortSignal):Promise<AgentAccount|null> {
    if(profile.provider!=='codex'||signal.aborted||this.closed)return null;
    const key=residentCatalogKey(profile),nodeBinding=profile.node_id==='local'?null:nodeRuntimeHash(this.nodes.config(profile.node_id));
    const entry=[...this.entries.values()].find(item=>item.provider==='codex'&&item.alive&&!item.closing&&!item.preparing&&!item.transportLost&&
      item.controlVersion===3&&item.catalogSupported&&item.transport&&item.lastSessionId&&item.catalogScope?.key===key&&item.catalogScope?.nodeBinding===nodeBinding);
    if(!entry?.transport||!entry.lastSessionId)return null;
    const id='account-'+randomBytes(16).toString('hex'),sessionId=entry.lastSessionId,transport=entry.transport;
    const filename=controlFilename(entry.lease,id),expires=Date.now()+5000;
    let settled=false,resolve!:(value:AgentAccount|null)=>void;
    const promise=new Promise<AgentAccount|null>(done=>{resolve=done;});
    const finish=(value:AgentAccount|null)=>{if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener('abort',cancel);
      entry.accountRequests?.delete(id);void transport.remove(filename).catch(()=>{});resolve(value);};
    const cancel=()=>finish(null),timer=setTimeout(cancel,5000);
    (entry.accountRequests??=new Map()).set(id,{sessionId,finish});signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();
    const sequence=entry.controlSequence=(entry.controlSequence??0)+1;
    void transport.write(filename,JSON.stringify({lease:entry.lease,session_id:sessionId,id,text:'',action:'account_info',sequence,expires_at:expires}),true,()=>{
      if(settled||signal.aborted||!entry.alive||entry.closing||entry.lastSessionId!==sessionId)fail('CANCELLED','Account request expired.');
    }).catch(cancel);
    return promise;
  }

  /** Reads quota from an already-initialized resident worker without spawning a fresh CLI. */
  async readResidentQuota(profile: CatalogProfile, signal?: AbortSignal): Promise<QuotaReaderResult | null> {
    if (signal?.aborted || this.closed) return null;
    let node: ReturnType<Nodes['config']> | null = null;
    if (profile.node_id !== 'local') {
      try {
        node = this.nodes.config(profile.node_id);
      } catch {
        return null;
      }
    }
    const key = residentQuotaKey(profile, node);
    if (!key) return null;
    const nodeBinding = node ? nodeRuntimeHash(node) : null;
    const candidates = [...this.entries.values()].filter(
      (item) =>
        item.alive &&
        !item.closing &&
        !item.preparing &&
        !item.transportLost &&
        item.controlVersion === 3 &&
        item.quotaSupported &&
        item.transport &&
        item.lastSessionId &&
        item.provider === profile.provider &&
        item.quotaBindingKey === key &&
        item.nodeBinding === nodeBinding,
    );
    if (!candidates.length) return null;
    candidates.sort((left, right) => {
      const leftIdle = !left.active ? 1 : 0;
      const rightIdle = !right.active ? 1 : 0;
      if (leftIdle !== rightIdle) return rightIdle - leftIdle;
      return right.idleAt - left.idleAt;
    });
    const entry = candidates[0];
    if (!entry?.transport || !entry.lastSessionId) return null;
    const transport = entry.transport;
    const sessionId = entry.lastSessionId;
    const timeoutMs = 8000;
    const id = 'quota-' + randomBytes(16).toString('hex');
    const filename = controlFilename(entry.lease, id);
    const expires = Date.now() + timeoutMs;
    let settled = false;
    let resolve!: (value: QuotaReaderResult | null) => void;
    const result = new Promise<QuotaReaderResult | null>((done) => {
      resolve = done;
    });
    const finish = (value: QuotaReaderResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      entry.quotaRequests?.delete(id);
      void transport.remove(filename).catch(() => {});
      resolve(value);
    };
    const cancel = () => finish(null);
    const timer = setTimeout(cancel, timeoutMs);
    (entry.quotaRequests ??= new Map()).set(id, { sessionId, resolve, finish, timer });
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) {
      cancel();
      return result;
    }
    const sequence = (entry.controlSequence = (entry.controlSequence ?? 0) + 1);
    const publication = (entry.controlPublication ?? Promise.resolve())
      .then(async () => {
        if (settled) return;
        await transport.write(
          filename,
          JSON.stringify({
            lease: entry.lease,
            session_id: sessionId,
            id,
            text: '',
            action: 'quota_read',
            expires_at: expires,
            sequence,
          }),
          true,
          () => {
            if (
              settled ||
              signal?.aborted ||
              Date.now() >= expires ||
              !entry.alive ||
              entry.closing ||
              entry.quotaBindingKey !== key
            )
              fail('CANCELLED', 'Resident quota request expired.');
          },
        );
      })
      .catch(cancel);
    entry.controlPublication = Promise.race([publication, result.then(() => {})]);
    return result;
  }

  private nativeMcpEntry(conversationId:string,sessionId:string,nativeId:string) {
    const entry=this.entries.get(conversationId);
    if(!entry || !entry.alive || entry.closing || entry.preparing || entry.transportLost || !entry.transport ||
       !['claude','codex'].includes(entry.provider) || entry.lastSessionId!==sessionId || !entry.nativeMcpSupported ||
       entry.controlVersion!==3 || entry.completedNativeId && entry.completedNativeId!==nativeId) return undefined;
    const binding=entry.node==='local'?null:nodeRuntimeHash(this.nodes.config(entry.node));
    if(entry.nodeBinding!==binding)return undefined;
    return entry;
  }
  private unavailableMcp(nativeId:string|null,reason:string):NativeMcpStatusResult {
    return {status:'unavailable',native_session_id:nativeId,observed_at:new Date().toISOString(),reconnect_allowed:false,reason,servers:[]};
  }
  async readNativeMcp(conversationId:string,sessionId:string,nativeId:string,signal:AbortSignal):Promise<NativeMcpStatusResult> {
    const entry=this.nativeMcpEntry(conversationId,sessionId,nativeId);
    if(!entry)return this.unavailableMcp(nativeId,'NO_RESIDENT_RUNTIME');
    if(entry.mcpStatusPending)return entry.mcpStatusPending;
    const work=this.nativeMcpCommand(entry,sessionId,nativeId,'mcp_status','mcp-status-'+randomBytes(16).toString('hex'),undefined,signal)
      .then(result=>{
        const parsed=nativeMcpStatusResultSchema.safeParse(result);
        const snapshot=parsed.success?parsed.data:this.unavailableMcp(nativeId,'INVALID_MCP_RECEIPT');
        if(entry.active||entry.mcpMaintenance||entry.mcpUncertain)return {...snapshot,reconnect_allowed:false,...(snapshot.reload_allowed!==undefined?{reload_allowed:false}:{}),...(snapshot.oauth_login_allowed!==undefined?{oauth_login_allowed:false}:{}),reason:entry.mcpUncertain?'MCP_RECONNECT_UNCONFIRMED':'RUNTIME_BUSY'};
        return snapshot;
      });
    entry.mcpStatusPending=work;
    try{return await work;}finally{if(entry.mcpStatusPending===work)entry.mcpStatusPending=undefined;}
  }
  async reconnectNativeMcp(conversationId:string,sessionId:string,nativeId:string,id:string,serverName:string,assertAuthorized:()=>void,signal:AbortSignal):Promise<NativeMcpReconnectResult> {
    const entry=this.nativeMcpEntry(conversationId,sessionId,nativeId);
    const reject=(reason:string):NativeMcpReconnectResult=>({status:'rejected',native_session_id:nativeId,server_name:serverName,reason});
    if(!entry)return reject('NO_RESIDENT_RUNTIME');
    if(entry.active||entry.mcpMaintenance)return reject('RUNTIME_BUSY');
    if(entry.mcpUncertain)return reject('MCP_RECONNECT_UNCONFIRMED');
    assertAuthorized();
    let release!:()=>void;
    const maintenance=new Promise<void>(resolve=>{release=resolve;});
    entry.mcpMaintenance=maintenance;
    try {
      const value=await this.nativeMcpCommand(entry,sessionId,nativeId,'mcp_reconnect',id,serverName,signal,assertAuthorized);
      const parsed=nativeMcpReconnectResultSchema.safeParse(value);
      const result=parsed.success?parsed.data:{status:'unknown' as const,native_session_id:nativeId,server_name:serverName,reason:'INVALID_MCP_RECEIPT'};
      entry.mcpUncertain=result.status==='unknown';
      return result;
    } finally {if(entry.mcpMaintenance===maintenance)entry.mcpMaintenance=undefined;release();}
  }
  async readNativeMcpReconnect(conversationId:string,sessionId:string,nativeId:string,id:string,serverName:string,signal:AbortSignal):Promise<NativeMcpReconnectResult> {
    const entry=this.nativeMcpEntry(conversationId,sessionId,nativeId);
    if(!entry)return {status:'unknown',native_session_id:nativeId,server_name:serverName,reason:'NO_RESIDENT_RUNTIME'};
    const value=await this.nativeMcpCommand(entry,sessionId,nativeId,'mcp_reconnect_result',id,serverName,signal);
    const parsed=nativeMcpReconnectResultSchema.safeParse(value);
    const result=parsed.success?parsed.data:{status:'unknown' as const,native_session_id:nativeId,server_name:serverName,reason:'INVALID_MCP_RECEIPT'};
    if(result.status!=='unknown')entry.mcpUncertain=false;
    return result;
  }
  async reloadNativeMcp(conversationId:string,sessionId:string,nativeId:string,id:string,assertAuthorized:()=>void,signal:AbortSignal):Promise<NativeMcpReloadResult> {
    const entry=this.nativeMcpEntry(conversationId,sessionId,nativeId);
    const reject=(reason:string):NativeMcpReloadResult=>({status:'rejected',native_session_id:nativeId,reason});
    if(!entry||entry.provider!=='codex')return reject('UNSUPPORTED_PROVIDER');
    if(entry.active||entry.mcpMaintenance)return reject('RUNTIME_BUSY');
    if(entry.mcpUncertain)return reject('MCP_RELOAD_UNCONFIRMED');
    assertAuthorized();let release!:()=>void;const maintenance=new Promise<void>(resolve=>{release=resolve;});entry.mcpMaintenance=maintenance;
    try {
      const value=await this.nativeMcpCommand(entry,sessionId,nativeId,'mcp_reload',id,undefined,signal,assertAuthorized);
      const parsed=nativeMcpReloadResultSchema.safeParse(value);
      const result=parsed.success?parsed.data:{status:'unknown' as const,native_session_id:nativeId,reason:'INVALID_MCP_RECEIPT'};
      if(result.status==='unknown')entry.mcpUncertain=true;
      return result;
    } finally {if(entry.mcpMaintenance===maintenance)entry.mcpMaintenance=undefined;release();}
  }
  async readNativeMcpReload(conversationId:string,sessionId:string,nativeId:string,id:string,signal:AbortSignal):Promise<NativeMcpReloadResult> {
    const entry=this.nativeMcpEntry(conversationId,sessionId,nativeId);
    if(!entry)return {status:'unknown',native_session_id:nativeId,reason:'NO_RESIDENT_RUNTIME'};
    const value=await this.nativeMcpCommand(entry,sessionId,nativeId,'mcp_reload_result',id,undefined,signal);
    const parsed=nativeMcpReloadResultSchema.safeParse(value);
    const result=parsed.success?parsed.data:{status:'unknown' as const,native_session_id:nativeId,reason:'INVALID_MCP_RECEIPT'};
    if(result.status!=='unknown')entry.mcpUncertain=false;
    return result;
  }
  private nativeMcpOAuthEntry(conversationId:string,nativeId:string) {
    const current=this.entries.get(conversationId);
    const observed=current?.active?.nativeIdentity;
    if(observed?.conflict||observed?.id&&observed.id!==nativeId||
       current?.completedNativeId!==nativeId&&observed?.id!==nativeId)return undefined;
    return current?.lastSessionId?this.nativeMcpEntry(conversationId,current.lastSessionId,nativeId):undefined;
  }
  async startNativeMcpOAuth(conversationId:string,sessionId:string,nativeId:string,id:string,serverName:string,assertAuthorized:()=>void,signal:AbortSignal):Promise<NativeMcpOAuthResult> {
    const entry=this.nativeMcpEntry(conversationId,sessionId,nativeId);
    const reject=(reason:string):NativeMcpOAuthResult=>({status:'rejected',native_session_id:nativeId,server_name:serverName,reason});
    if(!entry||entry.provider!=='codex'||entry.completedNativeId!==nativeId)return reject('NO_RESIDENT_RUNTIME');
    if(entry.active||entry.mcpMaintenance)return reject('RUNTIME_BUSY');
    if(entry.mcpUncertain)return reject('MCP_RELOAD_UNCONFIRMED');
    assertAuthorized();
    (entry.mcpOAuthBindings??=new Map()).set(id,{sessionId,nativeId,serverName});
    let release!:()=>void;const maintenance=new Promise<void>(resolve=>{release=resolve;});entry.mcpMaintenance=maintenance;
    const work=this.nativeMcpCommand(entry,sessionId,nativeId,'mcp_oauth_login',id,serverName,signal,assertAuthorized).then(value=>{
      const parsed=nativeMcpOAuthResultSchema.safeParse(value);
      return parsed.success?parsed.data:{status:'unknown' as const,native_session_id:nativeId,server_name:serverName,reason:'MCP_OAUTH_UNCONFIRMED'};
    });
    (entry.mcpOAuthPending??=new Map()).set(id,work);
    try {
      return await work;
    }finally{entry.mcpOAuthPending?.delete(id);if(entry.mcpMaintenance===maintenance)entry.mcpMaintenance=undefined;release();}
  }
  async readNativeMcpOAuth(conversationId:string,sessionId:string,nativeId:string,id:string,serverName:string,signal:AbortSignal):Promise<NativeMcpOAuthResult> {
    const entry=this.nativeMcpOAuthEntry(conversationId,nativeId);
    if(!entry||entry.provider!=='codex')return {status:'unknown',native_session_id:nativeId,server_name:serverName,reason:'NO_RESIDENT_RUNTIME'};
    const pending=entry.mcpOAuthPending?.get(id);if(pending)return pending;
    (entry.mcpOAuthBindings??=new Map()).set(id,{sessionId,nativeId,serverName});
    const work=this.nativeMcpCommand(entry,sessionId,nativeId,'mcp_oauth_result',id,serverName,signal).then(value=>{
      const parsed=nativeMcpOAuthResultSchema.safeParse(value);
      return parsed.success?parsed.data:{status:'unknown' as const,native_session_id:nativeId,server_name:serverName,reason:'MCP_OAUTH_UNCONFIRMED'};
    });
    (entry.mcpOAuthPending??=new Map()).set(id,work);
    try{return await work;}finally{entry.mcpOAuthPending?.delete(id);}
  }
  private async nativeMcpCommand(entry:Entry,sessionId:string,nativeId:string,action:'mcp_status'|'mcp_reconnect'|'mcp_reconnect_result'|'mcp_reload'|'mcp_reload_result'|'mcp_oauth_login'|'mcp_oauth_result',id:string,serverName:string|undefined,signal:AbortSignal,assertAuthorized?:()=>void):Promise<NativeMcpReceipt> {
    runtimeControlId.parse(id);
    const transport=entry.transport!;
    const mutation=action==='mcp_reconnect'||action==='mcp_reload'||action==='mcp_oauth_login';
    const owned=()=>action==='mcp_oauth_result'?this.nativeMcpOAuthEntry(entry.key,nativeId)===entry:this.nativeMcpEntry(entry.key,sessionId,nativeId)===entry;
    const filename=controlFilename(entry.lease,id),expires=Date.now()+(mutation?30000:5000);
    let settled=false,mayHavePublished=false,resolve!:(value:NativeMcpReceipt)=>void;
    const result=new Promise<NativeMcpReceipt>(done=>{resolve=done;});
    const failure=(reason:string)=>action==='mcp_status'?this.unavailableMcp(nativeId,reason):{
      status:mutation&&!mayHavePublished?'rejected' as const:'unknown' as const,native_session_id:nativeId,...(action.startsWith('mcp_reload')?{}:{server_name:serverName!}),reason};
    const finish=(value:NativeMcpReceipt)=>{
      if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener('abort',cancel);
      entry.mcpRequests?.delete(id);void transport.remove(filename).catch(()=>{});resolve(value);
    };
    const cancel=()=>finish(failure('MCP_CONTROL_UNCONFIRMED'));
    const timer=setTimeout(cancel,Math.max(1,expires-Date.now()));
    (entry.mcpRequests??=new Map()).set(id,{sessionId,nativeId,action,serverName,finish});
    signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();
    const sequence=entry.controlSequence=(entry.controlSequence??0)+1;
    const publication=(entry.controlPublication??Promise.resolve()).then(async()=>{
      if(settled)return;
      assertAuthorized?.();
      if(!owned())throw new Error('Runtime changed');
      mayHavePublished=true;
      await transport.write(filename,JSON.stringify({lease:entry.lease,session_id:sessionId,id,text:'',action,
        expected_native_session_id:nativeId,...(serverName===undefined?{}:{server_name:serverName}),expires_at:expires,sequence}),true,()=>{
        if(settled||signal.aborted||!owned())fail('CANCELLED','The native connection request expired.');
        assertAuthorized?.();
      });
    }).catch(()=>finish(failure('MCP_CONTROL_UNCONFIRMED')));
    entry.controlPublication=Promise.race([publication,result.then(()=>{})]);
    return result;
  }

  async interject(
    conversationId: string,
    sessionId: string,
    input: { id: string; text: string; subagent_id?: string; subagent_attempt_id?: string; goal_action?:'pause'|'clear';goal_interrupt?:boolean },
  ): Promise<NativeInterjectionResult> {
    runtimeControlId.parse(input.id);
    if (typeof input.text !== 'string' || !input.text.length || input.text.length > 100000)
      fail('INVALID_REQUEST', 'An interjection must contain at most 100000 characters.');
    const entry = this.entries.get(conversationId);
    if (entry) this.retainTurnControls(entry);
    const digest = hash(canonical({ sessionId, text: input.text, ...(input.subagent_id ? {subagent_id:input.subagent_id,...(input.subagent_attempt_id ? {subagent_attempt_id:input.subagent_attempt_id} : {})} : {}),...(input.goal_action?{goal_action:input.goal_action,...(input.goal_interrupt===false?{goal_interrupt:false}:{})}:{}) }));
    const previous = entry?.controls?.get(input.id);
    if (previous) {
      if (previous.digest !== digest)
        fail('IDEMPOTENCY_CONFLICT', 'This runtime input ID already belongs to another message.');
      return previous.promise;
    }
    const capability = (input.subagent_id || input.goal_action) && this.canControlSession(sessionId)
      ? {supported:true} : this.interjectionCapability(conversationId, sessionId);
    if (!entry?.transport || !capability.supported)
      return controlResult('rejected', capability.reason ?? 'UNSUPPORTED');
    try {
      entry.active?.validateInterjection?.();
    } catch (error) {
      return controlResult('rejected', authorityReason(error));
    }
    const controls = (entry.controls ??= new Map());
    if ([...controls.values()].filter((value) => value.pending).length >= 16)
      return controlResult('rejected', 'CONTROL_CAPACITY');
    const transport = entry.transport;
    const filename = controlFilename(entry.lease, input.id);
    const expires = Date.now() + 15000;
    let published = false;
    let authorityChanged: string | undefined;
    let resolve!: (result: NativeInterjectionResult) => void;
    const promise = new Promise<NativeInterjectionResult>((done) => {
      resolve = done;
    });
    const record = {
      digest,
      sessionId,
      promise,
      pending: true,
      finish: (result: NativeInterjectionResult) => {
        if (!record.pending) return;
        record.pending = false;
        clearTimeout(timer);
        resolve(result);
        void transport.remove(filename).catch(() => {});
      },
    };
    const timer = setTimeout(
      () => record.finish(controlResult(published ? 'unknown' : 'rejected', 'CONTROL_TIMEOUT')),
      15000,
    );
    controls.set(input.id, record);
    const sequence = (entry.controlSequence = (entry.controlSequence ?? 0) + 1);
    const publication = (entry.controlPublication ?? Promise.resolve())
      .then(async () => {
        if (!record.pending) return;
        await transport.write(
          filename,
          JSON.stringify({
            lease: entry.lease,
            session_id: sessionId,
            id: input.id,
            text: input.text,
            ...(input.subagent_id ? {action:'stop_subagent',native_id:input.subagent_id,...(input.subagent_attempt_id ? {attempt_id:input.subagent_attempt_id} : {})} : {}),
            ...(input.goal_action ? {action:'goal_control',goal_action:input.goal_action,...(input.goal_interrupt===false?{goal_interrupt:false}:{})} : {}),
            expires_at: expires,
            sequence,
          }),
          true,
          () => {
            if (
              !record.pending ||
              Date.now() >= expires ||
              !entry.alive ||
              entry.closing ||
              entry.active?.id !== sessionId ||
              entry.active.signal?.aborted
            )
              fail('CANCELLED', 'The active turn closed before interjection publication.');
            try {
              entry.active.validateInterjection?.();
            } catch (error) {
              authorityChanged = authorityReason(error);
              throw error;
            }
            published = true;
          },
        );
      })
      .catch(() =>
        record.finish(
          controlResult(
            published ? 'unknown' : 'rejected',
            published
              ? 'CONTROL_PUBLICATION_UNCONFIRMED'
              : (authorityChanged ?? 'CONTROL_NOT_PUBLISHED'),
          ),
        ),
      );
    // A lost SFTP callback cannot hold all future control publications forever.
    // Late preparation is fenced by pending/expiry immediately before rename.
    entry.controlPublication = Promise.race([publication, promise.then(() => {})]);
    return promise;
  }

  private settleControls(entry: Entry, sessionId?: string) {
    for (const record of entry.controls?.values() ?? [])
      if (!sessionId || record.sessionId === sessionId)
        record.finish(controlResult('unknown', 'CONTROL_INTERRUPTED'));
  }

  private retainTurnControls(entry: Entry) {
    for (const [id, record] of entry.controls ?? [])
      if (!record.pending && record.sessionId !== entry.active?.id) entry.controls!.delete(id);
  }

  canControlSession(sessionId: string) {
    return [...this.entries.values()].some(entry => entry.alive && !entry.closing && entry.controlVersion === 3 &&
      entry.active?.id === sessionId && !entry.active.signal?.aborted);
  }

  canInterruptSession(sessionId: string): boolean {
    return [...this.entries.values()].some(entry => ['claude','codex','antigravity','minimax','zcode','grok'].includes(entry.provider) && entry.alive &&
      !entry.closing && !entry.preparing && entry.interruptSupported && entry.controlVersion === 3 &&
      entry.active?.id === sessionId && !entry.active.controlAction && !!entry.active.nativeInputId &&
      !entry.active.signal?.aborted && !!entry.transport);
  }

  /** Explicit owner stop. A control receipt alone never proves turn completion.
   * Any unconfirmed outcome falls back to the caller's original owned shutdown. */
  async interruptSession(sessionId: string): Promise<boolean> {
    const entry = [...this.entries.values()].find(item => item.active?.id === sessionId);
    if (entry?.interrupt?.sessionId === sessionId) return entry.interrupt.promise;
    if (!entry?.transport || !this.canInterruptSession(sessionId)) return false;
    const turn = entry.active!, transport = entry.transport;
    const id = 'interrupt-' + randomBytes(16).toString('hex'), expires = Date.now() + 12000;
    let resolve!: (handled: boolean) => void;
    const promise = new Promise<boolean>(done => { resolve = done; });
    const request = { sessionId, id, pending: true, promise, finish: (handled: boolean) => {
      if (!request.pending) return;
      request.pending = false; clearTimeout(timer); resolve(handled);
    } };
    const timer = setTimeout(() => request.finish(false), 12000);
    entry.interrupt = request;
    turn.interruptRequestId = id;
    // Do not queue behind a steering request waiting for its native receipt.
    // Keep the fixed stop inbox until worker retirement: delayed cleanup must
    // never remove a newer turn's stop request from the same live worker.
    void transport.write(runtimeInterruptFilename(entry.lease), JSON.stringify({
      version: 1, action: 'interrupt', lease: entry.lease, session_id: sessionId, id, expires_at: expires,
    }), true, () => {
      if (!request.pending || Date.now() >= expires || !entry.alive || entry.closing || entry.active !== turn)
        fail('CANCELLED', 'The interruption target ended before publication.');
    }).catch(() => {
      // A lost publication acknowledgement may follow a successful atomic
      // rename. Observe the existing journal until the bounded stop deadline.
      if (!entry.alive || entry.closing) request.finish(false);
    });
    return promise;
  }

  localProcessAliveForSession(sessionId: string): boolean | null {
    const entry = [...this.entries.values()].find(entry => entry.active?.id === sessionId);
    return entry?.transport?.localProcessAlive?.() ?? null;
  }

  interjectionCapabilityForSession(sessionId: string): NativeInterjectionCapability {
    const entry = [...this.entries.values()].find(entry => entry.active?.id === sessionId);
    return entry ? this.interjectionCapability(entry.key, sessionId) : {supported:false,reason:'NO_ACTIVE_TURN'};
  }

  interjectForSession(sessionId: string, input: {id:string;text:string}) {
    const entry = [...this.entries.values()].find(entry => entry.active?.id === sessionId);
    return entry ? this.interject(entry.key, sessionId, input) : Promise.resolve(controlResult('rejected','NO_ACTIVE_TURN'));
  }

  async stopSubagent(sessionId: string, nativeId: string, requestId: string, expectedAttemptId?: string) {
    const entry = [...this.entries.values()].find(entry => entry.active?.id === sessionId);
    if (!entry) return controlResult('rejected', 'NO_ACTIVE_TURN');
    return this.interject(entry.key, sessionId, {
      id: requestId,
      text: nativeId,
      subagent_id: nativeId,
      ...(expectedAttemptId ? { subagent_attempt_id: expectedAttemptId } : {}),
    });
  }
  async controlGoal(sessionId:string,action:'pause'|'clear',requestId:string,interrupt=true) {
    const entry = [...this.entries.values()].find(entry => entry.active?.id === sessionId && ['dsh','codex'].includes(entry.provider));
    return entry ? this.interject(entry.key,sessionId,{id:requestId,text:action,goal_action:action,...(!interrupt?{goal_interrupt:false}:{})}) : controlResult('rejected','NO_ACTIVE_TURN');
  }

  async run(options: ConversationRun) {
    const targetPlatform = options.args.node_id === 'local' ? process.platform : (this.nodes.config(options.args.node_id).remote_platform ?? 'linux');
    if (!providerSupportsPlatform(options.args.provider, targetPlatform))
      fail('AGENT_PLATFORM_UNSUPPORTED', 'This Agent is not supported on the selected runtime node platform.');
    if (this.admissions.has(options.conversationId))
      fail('BUSY', 'This conversation runtime is still executing.');
    this.admissions.add(options.conversationId);
    try {
      // A foreground send takes precedence. A completed proof has already cleared
      // the exact marker. Never queue the mandatory ownership check behind a
      // speculative SSH read, including when its channel ignores cancellation.
      this.historyChecks.get(options.conversationId)?.controller.abort();
      const existing = this.entries.get(options.conversationId);
      if (existing) this.clearLocalIdleTimer(existing);
      if (existing?.node === options.args.node_id && existing.node !== 'local' &&
          existing.alive && !existing.closing && existing.transport?.wakeObserver && this.nodes.live?.has(existing.node))
        existing.transport.wakeObserver();
      await existing?.idleRetirement;
      options.signal.throwIfAborted();
      if(options.args.provider==='claude'&&options.args.control==='compact'&&options.args.node_id!=='local'&&
         this.nodes.config(options.args.node_id).remote_platform!=='windows'){
        if(this.closed||options.signal.aborted)fail('CANCELLED','Runtime launch was cancelled.');
        if(!this.onCompactJobRegistered)fail('STATE_UNKNOWN','Compact job persistence is unavailable.');
        // The one-shot job opens the retained native context only after an
        // idle resident CLI has been confirmed closed.
        const previous=this.entries.get(options.conversationId);
        if(previous?.active||previous?.preparing)fail('BUSY','This conversation runtime is still executing.');
        if(previous)await this.drop(previous);
        else await this.retireSavedRuntime(options);
        await this.compactJobs.run(options,record=>this.onCompactJobRegistered!(record));
        return;
      }
      return await this.runOwned(options);
    } finally {
      this.admissions.delete(options.conversationId);
      const remaining = this.entries.get(options.conversationId);
      if (remaining && !remaining.idleTimer) this.scheduleLocalIdleRetirement(remaining);
    }
  }

  private async runOwned(options: ConversationRun) {
    if (this.closed || options.signal.aborted) fail('CANCELLED', 'Runtime launch was cancelled.');
    const preparation = this.freshPreparations.get(options.conversationId);
    const codexThread = preparation?.codexThread;
    const wrongThread = codexThread && (!preparation.claimed ||
      (preparation.reservedBy && preparation.reservedBy!==options.args.id) || options.fork || options.args.control ||
      options.args.native_goal || options.args.native_goal_action || options.args.work_mode==='plan' ||
      preparation.codexProfileId!==options.profile.profile_id || preparation.codexRevision!==options.profile.profile_revision ||
      (codexThread==='new' ? !!options.resume : codexThread.native!==options.resume || codexThread.source!==options.args.resume_from));
    if (preparation && (wrongThread || preparation.directory !== options.directory || (preparation.history &&
        (!preparation.claimed || preparation.history.native!==options.resume || options.fork || options.args.control)))) {
      // The send owns a different directory. Stop the unused spare without waiting for its
      // ready frame. A saved durable owner is still independently checked below.
      const started = performance.now();
      await this.closeSpare(options.conversationId, preparation);
      options.onPreparation?.('unused_prewarm_stopped', performance.now() - started);
    } else if (preparation) {
      const started = performance.now();
      // Finish only the worker-start handoff; its readiness does not wait for
      // speculative CLI initialization. Failed preparation still uses cold start.
      clearTimeout(preparation.timer);
      const cancelPreparation = () => {
        preparation.abort.abort();
        const pending = this.entries.get(options.conversationId);
        if (pending?.directory === preparation.directory && !pending.active)
          void this.drop(pending, true).catch(() => {});
      };
      options.signal.addEventListener('abort', cancelPreparation, {once:true});
      if (options.signal.aborted) cancelPreparation();
      try { await preparation.done; } catch { /* The owned startup already cleaned up. */ }
      finally { options.signal.removeEventListener('abort', cancelPreparation); }
      if (this.freshPreparations.get(options.conversationId) === preparation)
        this.freshPreparations.delete(options.conversationId);
      if (this.closed || options.signal.aborted) fail('CANCELLED', 'Runtime preparation was cancelled.');
      const elapsed = performance.now() - started;
      if (elapsed >= 1) options.onPreparation?.('prewarm_wait', elapsed);
    }
    const { args, host, profile } = options;
    const identityStarted = performance.now();
    // Start this once per coordinator while other launch preparation is running.
    // New local workers inherit the verified observation instead of spawning CIM again.
    if (args.provider === 'dsh' && args.node_id === 'local') void runtimeBootIdentity();
    if (args.node_id !== 'local') void this.refreshClientLease(args.node_id);
    const nodeConfig = args.node_id === 'local' ? null : this.nodes.config(args.node_id);
    const nodeBinding = nodeConfig ? nodeRuntimeHash(nodeConfig) : null;
    // These independent reads use the same time origin. Do not add their
    // durations together or move either past the runtime identity comparison.
    let bundleMs=0, environmentMs=0;
    const [environment,bundleVersion] = await Promise.all([
      (args.node_id === 'local'
        ? nativeAgentEnvironment(
            profile.provider,
            profile.runtime,
            process.env,
            profile.provider === 'dsh' ? dshNativeResolutionOptions(profile) : undefined,
          )
        : Promise.resolve(undefined)).then(value=>{environmentMs=performance.now()-identityStarted;return value;}),
      this.bundles.identity().then(value=>{bundleMs=performance.now()-identityStarted;return value;}),
    ]);
    options.onPreparation?.('runtime_identity_ready', performance.now() - identityStarted,undefined,undefined,
      {environment_ms:Math.round(environmentMs),bundle_ms:Math.round(bundleMs)});
    if (this.closed || options.signal.aborted) fail('CANCELLED', 'Runtime launch was cancelled.');
    // Hash secret-bearing environment values without persisting or emitting them.
    const checkoutBinding =
      options.checkout &&
      (options.checkout.id !== 'primary' || options.checkout.generation > 1)
        ? {
            checkout_id: options.checkout.id,
            checkout_generation: options.checkout.generation,
            checkout_root_fs_id: options.checkout.root_fs_id,
            ...(args.node_id === 'local' ? { native_cwd: options.checkout.code_root } : {}),
          }
        : {};
    const codexRoute = this.codexRoute?.(profile);
    const runtimeBinding = {
        ...(codexRoute ? {codexRoute} : {}),
        directory: options.directory,
        runtime: profile.runtime_hash,
        nodeBinding,
        environment,
        bundleVersion,
        ...checkoutBinding,
    };
    const binding = hash(canonical({ ...runtimeBinding, ...(options.fork ? { fork: options.fork } : {}) }));
    const inferenceIndependent = claudeLiveRuntimeHash(profile) ?? codexLiveRuntimeHash(profile) ?? antigravityLiveRuntimeHash(profile) ?? minimaxLiveRuntimeHash(profile) ?? zcodeLiveRuntimeHash(profile) ?? grokLiveRuntimeHash(profile);
    const liveSettingsBinding = inferenceIndependent
      ? hash(canonical({ ...runtimeBinding, runtime: inferenceIndependent })) : undefined;
    const effectiveDshHome =
      profile.runtime.swarm?.ephemeral_dsh_home ?? profile.runtime.dsh?.home;
    const exclusive =
      args.provider === 'dsh' && effectiveDshHome ? args.node_id + '/' + effectiveDshHome : undefined;
    let entry = this.entries.get(options.conversationId);
    if (entry?.mcpMaintenance) {
      const started = performance.now();
      await entry.mcpMaintenance;
      options.onPreparation?.('mcp_maintenance_done', performance.now() - started);
      entry = this.entries.get(options.conversationId);
    }
    if(this.closed||options.signal.aborted)fail('CANCELLED','Runtime launch was cancelled.');
    let targetRuntimeStopped = false;
    // Version changes may replace only an idle runtime, never interrupt a live turn.
    if (entry?.active || entry?.preparing)
      fail('BUSY', 'This conversation runtime is still executing.');
    const liveSettingsReuse = entry?.liveSettingsSupported && !!liveSettingsBinding &&
      entry.liveSettingsBinding === liveSettingsBinding && !options.fork &&
      !!options.resume && entry.completedNativeId === options.resume;
    if (entry && (!entry.alive || entry.mcpUncertain || (entry.binding !== binding && !liveSettingsReuse) ||
        (entry.forkedNativeSessionId !== undefined && options.resume !== entry.forkedNativeSessionId))) {
      const cleanupStarted = performance.now();
      options.onPreparation?.('checking_previous_runtime', 0);
      const closingLive = entry.alive;
      let closeStarted = cleanupStarted;
      if(closingLive){
        options.onPreparation?.('previous_runtime_checked', performance.now() - cleanupStarted);
        closeStarted = performance.now();
        options.onPreparation?.('replacing_runtime', 0);
      }
      await this.drop(entry);
      // Closing a prewarm spare in another directory says nothing about the saved owner.
      targetRuntimeStopped = entry.node === args.node_id && entry.directory === options.directory &&
        entry.transport?.verifiesStop === true && entry.stopConfirmed === true;
      options.onPreparation?.(closingLive?'previous_runtime_stopped':'previous_runtime_checked', performance.now() - closeStarted);
      entry = undefined;
    }
    const reused = !!entry;
    if (!entry) {
      this.capacityReservations.add(options.conversationId);
      try {
        if (!targetRuntimeStopped) await this.retireSavedRuntime(options);
        for (const other of this.entries.values()) {
          if (exclusive && other.exclusive === exclusive) {
            if (other.active || other.preparing)
              fail('BUSY', 'This DSH runtime is executing another conversation.');
            await this.drop(other);
          }
        }
        await this.trimResidentCapacity(this.capacity);
        if (args.node_id !== 'local') {
          const nodeCap = this.nodeResidentCapacity(args.node_id);
          if (nodeCap < this.capacity) await this.trimResidentCapacity(Math.max(1, nodeCap - 1), args.node_id);
        }
        let readyResolve!: () => void, readyReject!: (error: Error) => void;
        const ready = new Promise<void>((resolve, reject) => {
          readyResolve = resolve;
          readyReject = reject;
        });
        void ready.catch(() => {});
        entry = {
          key: options.conversationId,
          codexRoute, codexRevision:profile.profile_revision, codexProfileId: args.provider === 'codex' ? profile.profile_id : undefined,
          binding,
          nodeBinding,
          node: args.node_id,
          provider: args.provider,
          host,
          exclusive,
          directory: options.directory,
          lease: randomBytes(24).toString('hex'),
          dshHome: args.provider === 'dsh' ? effectiveDshHome : undefined,
          ready,
          readyResolve,
          readyReject,
          alive: true,
          preparing: true,
          idleAt: Date.now(),
          intentionalStop: false,
          durable: options.retainOnDisconnect !== false && args.node_id !== 'local' &&
            !!this.onDurableTurnRegistered && !!this.onDurableFrame,
          shutdown: async () => {},
        };
        const created = entry;
        entry.shutdown = () => this.drop(created);
        this.entries.set(entry.key, entry);
        host.shutdownHooks.add(entry.shutdown);
      } finally {
        this.capacityReservations.delete(options.conversationId);
      }
      try {
        const transport = await this.start(entry, environment, options.signal, options.onPreparation);
        entry.transport = transport;
        if (!entry.alive) {
          await transport.close();
          throw new CrossnodeError(
            'RUNTIME_START_FAILED',
            'The runtime closed while its transport was being prepared.',
          );
        }
        const readyStarted = performance.now();
        options.onPreparation?.('waiting_worker_ready', 0);
        await waitForWorkerReady(entry);
        options.onPreparation?.('worker_ready', performance.now() - readyStarted);
        entry.preparing = false;
      } catch (error) {
        try {
          await this.drop(entry);
        } catch {
          options.collect(
            'stdout',
            Buffer.from(
              JSON.stringify({
                type: 'crossnode.cleanup_error',
                code: 'RUNTIME_TERMINATION_UNCONFIRMED',
              }) + '\n',
            ),
          );
        }
        throw error;
      }
    }
    const current = entry;
    if (!current.alive || !current.transport || options.signal.aborted) {
      await this.drop(current);
      fail('CANCELLED', 'Runtime closed before this message was dispatched.');
    }
    const transport = current.transport;
    // Durable v1 admission requires all three files with the original turn prefix.
    const stable = current.catalogVersionSupported && !transport.durable;
    const prefix = stable ? 'runtime-' + current.lease : args.id;
    current.interrupt = undefined;
    const catalogRuntime = catalogProfileRuntimeFields(profile.runtime);
    const catalogProfile = catalogProfileSchema.safeParse({ ...catalogRuntime, provider: profile.provider,
      node_id: args.node_id, executable: profile.executable, executable_args: profile.executable_args });
    const catalogKey = catalogProfile.success ? residentCatalogKey(catalogProfile.data) : undefined;
    current.catalogScope = catalogKey && catalogProfile.success
      ? { key: catalogKey, nodeBinding, profile: catalogProfile.data } : undefined;
    current.quotaBindingKey = catalogProfile.success
      ? residentQuotaKey(catalogProfile.data, nodeConfig) : undefined;
    current.catalogAcceptedSessionId = undefined;
    let resolve!: () => void, reject!: (error: Error) => void;
    const done = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    void done.catch(() => {});
    current.controlCapability = undefined;
    current.lastRuntimePhase = 'preparing_bridge';
    current.lastFrameAt = undefined;
    current.active = {
      ...(['claude','codex','antigravity','minimax','zcode','grok'].includes(args.provider) ? {
        ...(!args.control ? { expectedPromptHash: hash(args.native_goal === undefined ? options.prompt : '/goal ' + args.native_goal) } : {}),
        ...(options.resume ? {expectedNativeId:options.resume} : {})} : {}),
      id: args.id,
      ...(args.provider==='codex'&&args.native_goal?{expectedGoalId:args.native_goal_id,expectedGoalObjective:args.native_goal}:{}),
      collect: options.collect,
      resolve,
      reject,
      signal: options.signal,
      validateInterjection: options.validateInterjection,
      controlAction: args.control,
      ...(['claude','codex','antigravity','minimax','zcode','grok'].includes(args.provider) ? { nativeIdentity: {
        ...(!options.resume&&!options.fork&&current.initialContext
          ? {id:current.initialContext.native_session_id} : {}),
        conflict: false, completed: false } } : {}),
      ...(liveSettingsBinding ? { liveSettingsBinding: {
        exact: hash(canonical(runtimeBinding)), reusable: liveSettingsBinding,
      } } : {}),
      ...(['claude','codex','antigravity','minimax','zcode','grok'].includes(args.provider) && options.fork ? { forkReuse: {
        binding: hash(canonical(runtimeBinding)), source: options.fork.source_native_session_id,
        completed: false, conflicting: false,
      } } : {}),
    };
    const activeTurn = current.active;
    this.retainTurnControls(current);
    current.lastSessionId = args.id;
    const stop = () => {
      void this.drop(current, options.confirmedStop()).catch(() => {});
    };
    options.signal.addEventListener('abort', stop, { once: true });
    try {
      if (transport.durable) {
        const record: DurableTurnRecord = {
          ...transport.durable.record, session_id: args.id, conversation_id: options.conversationId,
          ...(current.active.expectedPromptHash ? {expected_prompt_sha256:current.active.expectedPromptHash} : {}),
          ...(options.resume ? { native_session_id: options.resume } : {}),
          created_at: new Date().toISOString(),
        };
        this.onDurableTurnRegistered!(record, transport.durable.cursor());
        current.durableTurn = record;
      }
      const permissionsStarted = performance.now();
      options.onPreparation?.('preparing_turn_files', 0);
      const tokenPath = path.join(host.config.state_dir, 'capabilities', args.grant_id + '.token');
      const token = await fs.readFile(tokenPath);
      const mcpFile = current.directory + '/' + prefix + '.mcp.json';
      try {
        const configs=[
          {name:prefix+'.bridge.json',bytes:JSON.stringify({
            ...(transport.endpointFile ? { endpoint_file: transport.endpointFile } : { endpoint: transport.endpoint }),
            token_file: current.directory + '/' + prefix + '.token',
          })},
          {name:prefix+'.mcp.json',bytes:JSON.stringify({mcpServers:{crossnode:{
            command:transport.mcpCommand,args:[transport.mcpScript],
            env:{CROSSNODE_BRIDGE_CONFIG:current.directory+'/'+prefix+'.bridge.json'},
          }}})},
        ];
        const written = current.writtenFileHashes ??= new Map();
        const changed = configs.filter(file => !stable || written.get(file.name) !== hash(file.bytes));
        const files = [{name: args.id + '.token', bytes: token}, ...changed];
        const command={name:'runtime-command-'+current.lease+'.json',bytes:await runtimeCommandJson(options,current,mcpFile)};
        const prepared=()=>{
          if(options.signal.aborted||!current.alive)fail('CANCELLED','Runtime dispatch was cancelled.');
        };
        // The final publication request can reach the worker before its ACK.
        // Keep maintenance and fork commands on the existing two-step barrier.
        let possiblyPublished = false;
        const publish=()=>{
          options.onDispatch(reused);
          possiblyPublished = true;
          activeTurn.publishedAt = performance.now();
        };
        const transfer = transport.durable ? {
          image_refs: activeTurn.imageTransfer?.references ?? 0,
          image_bytes_saved: activeTurn.imageTransfer?.saved ?? 0,
        } : undefined;
        current.pendingTransfer = transfer;
        try {
          if(transport.prepareTurn)await transport.prepareTurn(files,command,prepared,publish,
            !options.fork && !args.materialized_fork && !args.control && !args.native_goal && !args.native_goal_action);
          else {
            const writes=await Promise.allSettled(files.map(file=>transport.write(file.name,file.bytes)));
            const failed=writes.find(result=>result.status==='rejected');
            if(failed?.status==='rejected')throw failed.reason;
            prepared();
            await transport.write(command.name,command.bytes,true,publish);
          }
          if (stable) for (const file of changed) written.set(file.name, hash(file.bytes));
        } catch (error) {
          if (!transport.durable || !possiblyPublished || (error instanceof RemoteRuntimeFileError && error.phase === 'prepare') ||
              options.signal.aborted || options.confirmedStop()) throw error;
          // A lost rename acknowledgement does not mean the user message was
          // rejected. Keep observing the original worker, without stopping it
          // or publishing this command again. Its journal owns the outcome.
          options.onPreparation?.('turn_publication_unconfirmed',performance.now()-permissionsStarted,undefined,transfer);
          this.onDurableConnection?.(args.id, false);
          await done;
          return;
        } finally {
          if (current.pendingTransfer===transfer) current.pendingTransfer=undefined;
        }
        options.onPreparation?.('turn_files_ready',performance.now()-permissionsStarted,undefined,transfer);
      } finally { token.fill(0); }
      await done;
    } catch (error) {
      let stopped = false;
      try {
        await this.drop(current);
        stopped = true;
      } catch {
        options.collect(
          'stdout',
          Buffer.from(
            JSON.stringify({
              type: 'crossnode.cleanup_error',
              code: 'RUNTIME_TERMINATION_UNCONFIRMED',
            }) + '\n',
          ),
        );
      }
      // A completed control can outlive its SSH result channel. Reconcile only
      // its immutable terminal receipt after proving the old runtime stopped;
      // never submit /compact or any user prompt a second time.
      if (stopped && (args.node_id==='local'||transport.verifiesStop===true) && args.provider === 'claude' && args.control === 'compact' &&
          !options.signal.aborted && !options.confirmedStop() &&
          (error as {code?:unknown})?.code === 'RUNTIME_TRANSPORT_LOST' && transport.readCompactReceipt) {
        try {
          const receipt = parseCompactReceipt(await transport.readCompactReceipt(args.id), {
            lease:current.lease, sessionId:args.id, ...(options.resume ? {nativeSessionId:options.resume} : {}),
          });
          options.signal.throwIfAborted();
          for (const event of receipt.events) {
            if (event.type==='system' && activeTurn.manualCompactBoundaryReceived) continue;
            if (event.type==='result' && activeTurn.compactResultUuid===event.uuid) continue;
            options.collect('stdout', Buffer.from(JSON.stringify(event)+'\n'));
          }
          options.collect('stdout',Buffer.from(JSON.stringify({type:'crossnode.compact_receipt_recovered',
            diagnostic_version:1,source:'owned_terminal_receipt',completed_at:receipt.completed_at,
            native_session_id:receipt.native_session_id})+'\n'));
          options.collect('stdout',Buffer.from(JSON.stringify({type:'crossnode.exit',exit_code:0,model_started:true})+'\n'));
          return;
        } catch { /* Missing, incomplete, mismatched or unreadable receipts remain unknown. */ }
      }
      throw error;
    } finally {
      this.settleControls(current, args.id);
      options.signal.removeEventListener('abort', stop);
      if (current.active?.id === args.id) current.active = undefined;
      current.idleAt = Date.now();
      await Promise.allSettled([
        transport.remove(args.id + '.token'),
        ...(!stable ? [transport.remove(args.id + '.bridge.json'), transport.remove(args.id + '.mcp.json')] : []),
        transport.remove('runtime-command-' + current.lease + '.json'),
      ]);
      await this.trimResidentCapacity(this.capacity);
      if (args.node_id !== 'local') {
        const nodeCap = this.nodeResidentCapacity(args.node_id);
        if (nodeCap < this.capacity) await this.trimResidentCapacity(nodeCap, args.node_id);
      }
    }
  }

  private receiver(entry: Entry) {
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    return (stream: 'stdout' | 'stderr', bytes: Buffer) => {
      if (stream === 'stderr') {
        entry.active?.collect(stream, bytes);
        return;
      }
      buffer += decoder.write(bytes);
      if (Buffer.byteLength(buffer) > 10 * 1024 * 1024) {
        void this.drop(entry).catch(() => {});
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let frame: Record<string, any>;
        try {
          frame = JSON.parse(line);
        } catch {
          void this.drop(entry).catch(() => {});
          return;
        }
        entry.lastFrameAt = Date.now();
        if (frame.type === 'crossnode.runtime.event' && frame.event && typeof frame.event === 'object')
          entry.lastRuntimePhase = runtimeFailurePhase(entry.lastRuntimePhase ?? 'preparing_bridge',frame.event);
        if(frame.type==='crossnode.runtime.elicitation_completed'){
          this.onElicitationCompleted?.({projectId:entry.host.config.workspace.id,nodeId:entry.node,
            directory:entry.directory,leaseDigest:createHash('sha256').update(entry.lease).digest('hex')},frame);
          continue;
        }
        if (frame.type === 'crossnode.runtime.ready') {
          entry.controlVersion =
            frame.protocol_version === 3 && frame.control_lease === entry.lease ? 3 : 2;
          entry.catalogVersionSupported = entry.controlVersion === 3 && frame.catalog_version === true;
          entry.catalogSupported = entry.controlVersion === 3 && frame.model_catalog === true;
          entry.threadTitleSupported = entry.controlVersion === 3 && frame.codex_thread_title === true;
          entry.quotaSupported = entry.controlVersion === 3 && frame.quota_read === true;
          entry.liveSettingsSupported = entry.controlVersion === 3 &&
            (entry.provider==='claude' ? frame.claude_live_settings===true
              : entry.provider==='codex' ? frame.codex_live_settings===true
              : entry.provider==='antigravity' ? frame.antigravity_live_settings===true
              : entry.provider==='minimax' ? frame.minimax_live_settings===true
              : entry.provider==='zcode' ? frame.zcode_live_settings===true
              : entry.provider==='grok' && frame.grok_live_settings===true);
          entry.interruptSupported = entry.controlVersion === 3 && frame.native_interrupt === true;
          entry.nativeMcpSupported = entry.controlVersion === 3 && frame.native_mcp === true;
          entry.metadataSupported=entry.controlVersion===3&&frame.native_metadata===true;
          entry.initialContextSupported=entry.controlVersion===3&&frame.claude_initial_context===true;
          entry.idleRetirementSupported=entry.controlVersion===3&&frame.idle_retirement===true;
          entry.idleTouchSupported=entry.controlVersion===3&&frame.idle_touch===true;
          entry.catalogHintSupported=entry.controlVersion===3&&frame.catalog_hint===true;
          entry.imageRefsSupported=entry.controlVersion===3 && !!entry.durable && frame.image_refs===true;
          entry.readyResolve();
          continue;
        }
        if (frame.type === 'crossnode.runtime.prewarm') {
          if (entry.prewarm && ['preparing', 'ready', 'claimed', 'discarded', 'failed'].includes(frame.state)) {
            entry.prewarmState = frame.state;
            if(frame.state==='ready')entry.initialContextReadyAt=Date.now();
            if(frame.state==='discarded'||frame.state==='failed'){
              entry.initialContext=undefined;entry.initialContextUnavailable=true;
            }
            const reason = ['expired','cancelled','not_ready','configuration_changed','prepare_failed'].includes(frame.reason) ? frame.reason : undefined;
            this.prewarmDiagnostic(entry.key, entry.node, 'worker', frame.state, reason);
          }
          continue;
        }
        if(frame.type==='crossnode.runtime.initial_context'){
          const candidate=this.freshPreparations.get(entry.key);
          const parsed=Buffer.byteLength(line)<=32768?initialContextFrame.safeParse(frame):undefined;
          if(!candidate||candidate.claimed||this.admissions.has(entry.key)||entry.lastSessionId||entry.active||
              this.entries.get(entry.key)!==entry||!entry.initialContextSupported||!parsed?.success||parsed.data.lease!==entry.lease||
              !entry.alive||entry.closing||entry.transportLost||candidate.abort.signal.aborted||candidate.expiresAt<=Date.now())continue;
          try{if(!candidate.valid()||(candidate.node!=='local'&&entry.nodeBinding!==nodeRuntimeHash(this.nodes.config(candidate.node))))continue;}
          catch{continue;}
          const value=parsed.data;
          if(value.status==='unavailable'){
            entry.initialContext=undefined;entry.initialContextUnavailable=true;
          }else if(value.context.quality!=='unavailable'&&value.context.used_tokens!==null&&value.context.window_tokens!==null&&
              value.model!=='<synthetic>'){
            if(entry.initialContext&&entry.initialContext.native_session_id!==value.native_session_id){
              entry.initialContext=undefined;entry.initialContextUnavailable=true;continue;
            }
            const now=Date.now(),source=Date.parse(value.observed_at);
            entry.initialContext={native_session_id:value.native_session_id,
              context:{...value.context,quality:'estimated',used_percent:Math.min(100,value.context.used_tokens/value.context.window_tokens*100)},
              observed_at:source>now||now-source>300000?new Date(now).toISOString():value.observed_at,
              ...(value.model?{model:value.model}:{})};
            entry.initialContextUnavailable=false;
          }
          continue;
        }
        if(frame.type==='crossnode.runtime.mcp_oauth') {
          const binding=typeof frame.id==='string'?entry.mcpOAuthBindings?.get(frame.id):undefined;
          const parsed=nativeMcpOAuthResultSchema.safeParse(frame.result);
          if(binding&&parsed.success&&frame.lease===entry.lease&&frame.session_id===binding.sessionId&&
             parsed.data.native_session_id===binding.nativeId&&parsed.data.server_name===binding.serverName&&
             this.nativeMcpOAuthEntry(entry.key,binding.nativeId)===entry) {
            const request=entry.mcpRequests?.get(frame.id);
            if(request?.action.startsWith('mcp_oauth')&&request.sessionId===binding.sessionId&&request.nativeId===binding.nativeId&&request.serverName===binding.serverName)request.finish(parsed.data);
            try{this.onMcpOAuthUpdate?.({conversationId:entry.key,sessionId:binding.sessionId,id:frame.id},parsed.data);}catch{/* Read-only status delivery cannot affect an active Agent. */}
            if(['succeeded','failed','rejected'].includes(parsed.data.status))entry.mcpOAuthBindings?.delete(frame.id);
          }
          continue;
        }
        if(frame.type==='crossnode.runtime.mcp_status'||frame.type==='crossnode.runtime.mcp_reconnect'||frame.type==='crossnode.runtime.mcp_reload') {
          const request=typeof frame.id==='string'?entry.mcpRequests?.get(frame.id):undefined;
          if(entry.alive&&!entry.closing&&request&&frame.lease===entry.lease&&frame.session_id===request.sessionId&&entry.lastSessionId===request.sessionId) {
            const parsed=(request.action==='mcp_status'?nativeMcpStatusResultSchema:request.action.startsWith('mcp_reload')?nativeMcpReloadResultSchema:nativeMcpReconnectResultSchema).safeParse(frame.result);
            const expected=request.action==='mcp_status'?'crossnode.runtime.mcp_status':request.action.startsWith('mcp_reload')?'crossnode.runtime.mcp_reload':'crossnode.runtime.mcp_reconnect';
            if(frame.type===expected&&parsed.success&&parsed.data.native_session_id===request.nativeId&&
               (request.action==='mcp_status'||request.action.startsWith('mcp_reload')||'server_name' in parsed.data&&parsed.data.server_name===request.serverName))request.finish(parsed.data);
          }
          continue;
        }
        if(frame.type==='crossnode.runtime.native_metadata'){
          const request=entry.metadataRequests?.get(frame.id);
          if(request&&frame.lease===entry.lease&&frame.session_id===request.sessionId){
            const value = nativeMetadataSchema.safeParse(frame.metadata);
            request.finish(entry.alive&&!entry.closing&&!entry.active&&entry.lastSessionId===request.sessionId&&entry.completedNativeId===request.nativeId&&value.success&&value.data.native_session_id===request.nativeId&&
              value.data.source===(entry.provider==='codex'?'codex_thread_read':'resident_initialize')?value.data:null);
          }continue;
        }
        if (frame.type === 'crossnode.runtime.model_catalog_seed') {
          const scope = entry.catalogScope;
          if (entry.alive && !entry.closing && entry.controlVersion === 3 && entry.catalogSupported &&
              frame.lease === entry.lease && frame.global_scope === true && scope &&
              frame.session_id === entry.lastSessionId && frame.session_id === entry.catalogAcceptedSessionId) {
            const catalog = modelCatalogSchema.safeParse(frame.catalog);
            try {
              const binding = entry.node === 'local' ? null : nodeRuntimeHash(this.nodes.config(entry.node));
              if (binding === scope.nodeBinding && catalog.success && catalog.data.provider === entry.provider &&
                  catalog.data.source === 'agent' && !catalog.data.reason)
                void Promise.resolve(this.onModelCatalog?.(scope.profile, catalog.data)).catch(() => {});
            } catch { /* Metadata cannot interrupt a turn or revive a removed node. */ }
          }
          continue;
        }
        if (frame.type === 'crossnode.runtime.model_catalog') {
          const request = typeof frame.id === 'string' ? entry.catalogRequests?.get(frame.id) : undefined;
          if (entry.alive && !entry.closing && entry.controlVersion === 3 && frame.lease === entry.lease &&
              request && request.sessionId === frame.session_id) {
            const catalog = modelCatalogSchema.safeParse(frame.catalog);
            request.finish(entry.lastSessionId === request.sessionId && catalog.success &&
              catalog.data.provider === entry.provider && !catalog.data.reason
              ? catalog.data : null);
          }
          continue;
        }
        if(frame.type==='crossnode.runtime.account_changed') {
          if(entry.provider==='codex'&&frame.lease===entry.lease&&frame.id===entry.lastSessionId&&entry.catalogScope)
            this.onAccountChanged?.(entry.catalogScope.profile);
          continue;
        }
        if(frame.type==='crossnode.runtime.account_info') {
          const request=entry.accountRequests?.get(frame.id),account=agentAccountSchema.safeParse(frame.account);
          if(request&&frame.lease===entry.lease&&frame.session_id===request.sessionId)
            request.finish(entry.alive&&!entry.closing&&entry.lastSessionId===request.sessionId&&account.success&&account.data.source==='codex_account_read'?account.data:null);
          continue;
        }
        if (frame.type === 'crossnode.runtime.quota_read') {
          const request = typeof frame.id === 'string' ? entry.quotaRequests?.get(frame.id) : undefined;
          if (
            entry.alive &&
            !entry.closing &&
            entry.controlVersion === 3 &&
            frame.lease === entry.lease &&
            request &&
            request.sessionId === frame.session_id
          ) {
            if (frame.quota === null) {
              request.finish(null);
            } else {
              const parsed = quotaReaderResultSchema.safeParse(frame.quota);
              request.finish(
                parsed.success && parsed.data.update.provider === entry.provider ? parsed.data : null,
              );
            }
          }
          continue;
        }
        if (frame.type === 'crossnode.runtime.interrupt_receipt') {
          const request = entry.interrupt, result = runtimeInterruptResultSchema.safeParse(frame.result);
          if (request?.pending && frame.lease === entry.lease && frame.id === request.id &&
              frame.session_id === request.sessionId && result.success && result.data.status === 'rejected')
            request.finish(false);
          continue;
        }
        if (frame.type === 'crossnode.runtime.control_capability') {
          const capability = runtimeControlCapability.safeParse(frame.capability);
          if (
            entry.controlVersion === 3 &&
            frame.lease === entry.lease &&
            capability.success &&
            entry.alive &&
            frame.session_id === entry.active?.id
          )
            entry.controlCapability = { sessionId: frame.session_id, value: capability.data };
          continue;
        }
        if (frame.type === 'crossnode.runtime.control_receipt') {
          const record = typeof frame.id === 'string' ? entry.controls?.get(frame.id) : undefined;
          const result = runtimeControlResult.safeParse(frame.result);
          if (
            entry.controlVersion === 3 &&
            frame.lease === entry.lease &&
            record &&
            record.sessionId === frame.session_id &&
            result.success
          )
            record.finish(result.data);
          continue;
        }
        // Numeric telemetry has its own channel, including after a reply ends.
        // Ignore late frames from a replaced worker or a previous command.
        if (frame.type === 'crossnode.runtime.dashboard') {
          if (entry.alive && frame.id === entry.lastSessionId && Buffer.byteLength(line) <= 32768) {
            try {
              this.onDashboard?.(entry.lastSessionId!, frame.update);
            } catch {
              /* Optional projection. */
            }
          }
          continue;
        }
        if (frame.type === 'crossnode.runtime.native_title') {
          if (entry.controlVersion === 3 && entry.alive && frame.lease === entry.lease &&
              frame.id === entry.lastSessionId && typeof frame.native_session_id === 'string' &&
              (!entry.completedNativeId || frame.native_session_id === entry.completedNativeId) &&
              typeof frame.title === 'string' && Buffer.byteLength(line) <= 8192) {
            try {
              this.onNativeTitle?.(entry.lastSessionId!, {
                title: frame.title,
                native_session_id: frame.native_session_id,
                ...(frame.native_title_source === 'provider' ? { native_title_source: 'provider' } : {}),
              });
            } catch {
              /* Optional title projection. */
            }
          }
          continue;
        }
        const turn = entry.active;
        if (frame.type === 'crossnode.runtime.error') {
          const reading =
            frame.code === 'RUNTIME_COMMAND_UNREADABLE' && frame.phase === 'reading_command';
          const validating =
            frame.code === 'INVALID_RUNTIME_COMMAND' && frame.phase === 'validating_command';
          const causes = new Set([
            'EACCES',
            'EPERM',
            'EIO',
            'ENOTDIR',
            'EISDIR',
            'EMFILE',
            'ENFILE',
            'READ_FAILED',
            'INVALID_JSON',
            'INVALID_SCHEMA',
            'INVALID_FILE',
          ]);
          // A versioned inbox failure from this owned worker is definitive only
          // before it accepted any command/events for the active turn. Bare old
          // errors and mismatched IDs retain an unknown outcome.
          if (
            turn &&
            !turn.accepted &&
            (frame.id === undefined || frame.id === turn.id) &&
            (reading || validating) &&
            frame.model_started === false &&
            causes.has(frame.cause_code)
          ) {
            const message = reading
              ? 'The execution user could not read the published runtime command. No model request was submitted.'
              : 'The runtime rejected the command before submitting a model request.';
            turn.collect(
              'stdout',
              Buffer.from(
                JSON.stringify({
                  type: 'crossnode.error',
                  code: frame.code,
                  phase: frame.phase,
                  underlying_code: frame.cause_code,
                  message,
                }) + '\n',
              ),
            );
            turn.collect(
              'stdout',
              Buffer.from(
                JSON.stringify({ type: 'crossnode.exit', exit_code: 1, model_started: false }) +
                  '\n',
              ),
            );
            entry.active = undefined;
            turn.resolve();
            void this.drop(entry).catch(() => {});
          } else {
            turn?.reject(
              new CrossnodeError(
                'RUNTIME_PROTOCOL_ERROR',
                'The runtime failed without a valid pre-submission receipt. The turn result is unconfirmed.',
              ),
            );
            void this.drop(entry).catch(() => {});
          }
          return;
        }
        if (!turn || frame.id !== turn.id) {
          void this.drop(entry).catch(() => {});
          return;
        }
        if (frame.type === 'crossnode.runtime.accepted') {
          if (turn.accepted) {
            turn.reject(
              new CrossnodeError(
                'RUNTIME_PROTOCOL_ERROR',
                'The runtime sent a duplicate command receipt.',
              ),
            );
            void this.drop(entry).catch(() => {});
            return;
          }
          turn.accepted = true;
          entry.catalogAcceptedSessionId = turn.id;
          turn.collect(
            'stdout',
            Buffer.from(
              JSON.stringify({
                type: 'crossnode.command_accepted',
                ...(entry.durable && turn.publishedAt!==undefined ?
                  {worker_receipt_ms:Math.round(performance.now()-turn.publishedAt)} : {}),
                model_submission_confirmed: false,
              }) + '\n',
            ),
          );
        } else if (frame.type === 'crossnode.runtime.event') {
          turn.accepted = true;
          entry.catalogAcceptedSessionId = turn.id;
          if (entry.codexProfileId && frame.event?.method==='warning' && !frame.event.crossnode?.replay &&
              !frame.event.parent_tool_use_id && !frame.event.agent_id && !turn.expectedGoalId &&
              typeof frame.event.params?.threadId==='string' && frame.event.params.threadId===turn.nativeIdentity?.id &&
              (!frame.event.params.turnId || frame.event.params.turnId===turn.nativeInputId) &&
              typeof frame.event.params.message==='string' &&
              frame.event.params.message.startsWith('Falling back from WebSockets to HTTPS transport.')) {
            turn.codexFallbackThread=frame.event.params.threadId;
          }
          if(entry.provider==='codex'&&frame.event?.method==='crossnode/nativeGoalState'){
            const parsed=codexNativeGoalStateSchema.safeParse(frame.event.params);
            const native=turn.nativeIdentity;
            if(!parsed.success||!turn.expectedGoalId||parsed.data.goal_id!==turn.expectedGoalId||!native||native.conflict||
              turn.expectedNativeId&&parsed.data.native_session_id!==turn.expectedNativeId||native.id&&native.id!==parsed.data.native_session_id||
              parsed.data.goal&&(parsed.data.goal.objective!==turn.expectedGoalObjective||turn.nativeGoalCreatedAt!==undefined&&parsed.data.goal.createdAt!==turn.nativeGoalCreatedAt)){
              turn.reject(new CrossnodeError('NATIVE_SESSION_MISMATCH','The native goal state does not match its owner request.'));void this.drop(entry).catch(()=>{});return;
            }
            native.id=parsed.data.native_session_id;
            if(parsed.data.goal)turn.nativeGoalCreatedAt=parsed.data.goal.createdAt;
            turn.nativeGoalState=parsed.data;
          }
          if (['claude','codex','antigravity','minimax','zcode','grok'].includes(entry.provider) && frame.event?.method === 'crossnode/promptAnchor') {
            const codex=entry.provider==='codex'?readCodexPromptAnchor(frame.event):undefined;
            const antigravity=entry.provider==='antigravity'?readAntigravityPromptAnchor(frame.event):undefined;
            const minimax=entry.provider==='minimax'?readMinimaxPromptAnchor(frame.event):undefined;
            const zcode=entry.provider==='zcode'?readZcodePromptAnchor(frame.event):undefined;
            const grok=entry.provider==='grok'?readGrokPromptAnchor(frame.event):undefined;
            const anchor=entry.provider==='claude'?readClaudePromptAnchor(frame.event):codex?{
              native_session_id:codex.native_session_id,message_id:codex.turn_id,prompt_sha256:codex.prompt_sha256}:antigravity??minimax??zcode??grok;
            try {
              if(!anchor)throw new CrossnodeError('NATIVE_SESSION_MISMATCH','The native input anchor is invalid.');
              this.acceptContextAnchor(turn,anchor,entry.provider==='codex'?frame.event.params?.goal_id:undefined);
            }catch(error){turn.reject(error as Error);void this.drop(entry).catch(()=>{});return;}
          }
          if(entry.provider==='claude'&&frame.event?.method==='crossnode/nativeDialogSettled'){
            const receipt=frame.event.params;
            if(receipt&&['edit_prompt','cancelled'].includes(receipt.decision)&&typeof receipt.request_id==='string'&&
                turn.nativeInputId&&receipt.native_input_id===turn.nativeInputId&&
                turn.nativeIdentity?.id===receipt.native_session_id&&!turn.nativeIdentity?.conflict)
              turn.nativeDialogExit={native_session_id:receipt.native_session_id,native_input_id:receipt.native_input_id};
          }
          if (frame.event?.type==='system' && frame.event.subtype==='compact_boundary' &&
              frame.event.compact_metadata?.trigger==='manual') turn.manualCompactBoundaryReceived=true;
          if (frame.event?.type==='result' && typeof frame.event.uuid==='string') turn.compactResultUuid=frame.event.uuid;
          if(entry.provider==='codex'&&frame.event?.method==='crossnode/nativeGoalResult'){
            const parsed=codexNativeGoalResultSchema.safeParse(frame.event.params),native=turn.nativeIdentity;
            const observed=turn.nativeGoalState;
            if(!parsed.success||!turn.expectedGoalId||parsed.data.goal_id!==turn.expectedGoalId||!observed||!native?.id||native.conflict||
              parsed.data.native_session_id!==native.id||parsed.data.iterations!==observed.iterations||
              parsed.data.goal_status!==(observed.goal?.status??'cleared')||
              turn.nativeInputId!==undefined&&turn.nativeGoalLastTurnDone!==turn.nativeInputId){
              turn.reject(new CrossnodeError('NATIVE_SESSION_MISMATCH','The native goal result was not confirmed by its owned execution.'));void this.drop(entry).catch(()=>{});return;
            }
            turn.nativeGoalResult=parsed.data;native.completed=parsed.data.status==='completed';
            if(turn.forkReuse)turn.forkReuse.completed=!turn.forkReuse.conflicting&&turn.forkReuse.nativeId===native.id;
          }
          turn.collect('stdout', Buffer.from(JSON.stringify(frame.event) + '\n'));
          const fork = turn.forkReuse, event = frame.event;
          const native = turn.nativeIdentity;
          if(entry.provider==='codex' && native && event?.method==='turn/completed' &&
              event.params?.threadId===native.id && event.params?.turn?.id===turn.nativeInputId) {
            if(turn.expectedGoalId)turn.nativeGoalLastTurnDone=event.params.turn.id;
            else{
              native.completed=event.params.turn.status==='completed';
              if(fork)fork.completed=native.completed && !fork.conflicting && fork.nativeId===native.id;
            }
          }
          if(((entry.provider==='antigravity' && event?.method==='crossnode/antigravity') || (entry.provider==='minimax' && event?.method==='crossnode/minimax') || (entry.provider==='zcode' && event?.method==='crossnode/zcode') || (entry.provider==='grok' && event?.method==='crossnode/grok')) && native && event.params && typeof event.params==='object') {
            const agyEvent=event.params.event;
            if(agyEvent==='session_started' || agyEvent==='turn_started' || agyEvent==='turn_finished') {
              const id=event.params.sessionId;
              if(typeof id!=='string' || !id || id.length>200 || /[\x00-\x1f\x7f]/.test(id) ||
                  (turn.expectedNativeId!==undefined && turn.expectedNativeId!==id) ||
                  (native.id!==undefined && native.id!==id)) native.conflict=true;
              else native.id=id;
              if(fork) {
                if(typeof id!=='string' || !id || id.length>200 || /[\x00-\x1f\x7f]/.test(id) ||
                    id===fork.source || (fork.nativeId!==undefined && fork.nativeId!==id)) fork.conflicting=true;
                else fork.nativeId=id;
              }
            }
            if(agyEvent==='turn_started' && typeof event.params.nativeInputId==='string' && event.params.nativeInputId) {
              if(turn.nativeInputId!==undefined && turn.nativeInputId!==event.params.nativeInputId) native.conflict=true;
              else turn.nativeInputId=event.params.nativeInputId;
            }
            if(agyEvent==='turn_finished') {
              native.completed=event.params.status==='completed' && event.params.stopReason==='end_turn';
              if(fork) fork.completed=native.completed && !fork.conflicting && fork.nativeId===native.id;
            }
          }
          if (native && !event?.parent_tool_use_id && !event?.agent_id &&
              (event?.type === 'result' || (event?.type === 'system' && event.subtype === 'init'))) {
            const id = event.session_id;
            if (typeof id !== 'string' || !id || id.length > 200 || /[\x00-\x1f\x7f]/.test(id) ||
                (native.id !== undefined && native.id !== id)) native.conflict = true;
            else native.id = id;
            if (event.type === 'result') native.completed = event.subtype === 'success' && event.is_error !== true;
          }
          // collect projects this exact command's native context before it can
          // become reusable. Child/subagent frames never establish ownership.
          if (fork && !event?.parent_tool_use_id && !event?.agent_id &&
              (event?.type === 'result' || (event?.type === 'system' && event.subtype === 'init'))) {
            const id = event.session_id;
            if (typeof id !== 'string' || !id || id.length > 200 || /[\x00-\x1f\x7f]/.test(id) ||
                id === fork.source || (fork.nativeId !== undefined && fork.nativeId !== id)) fork.conflicting = true;
            else fork.nativeId = id;
            if (event.type === 'result') fork.completed = event.subtype === 'success' && event.is_error !== true;
          }
        } else if (frame.type === 'crossnode.runtime.stderr' && typeof frame.text === 'string')
          turn.collect('stderr', Buffer.from(frame.text));
        else if (frame.type === 'crossnode.runtime.done') {
          const interrupt = runtimeInterruptDoneSchema.safeParse(frame.interrupt_receipt);
          const codexInterrupt=codexInterruptDoneSchema.safeParse(frame.codex_interrupt_receipt);
          const goalResult=codexNativeGoalResultSchema.safeParse(frame.native_goal_result);
          const goalSettledReusable=entry.provider==='codex'&&!!turn.expectedGoalId&&frame.reusable===true&&!turn.signal?.aborted&&
            goalResult.success&&!!turn.nativeGoalResult&&canonical(goalResult.data)===canonical(turn.nativeGoalResult)&&
            goalResult.data.status===frame.status&&goalResult.data.goal_id===turn.expectedGoalId&&
            goalResult.data.native_session_id===turn.nativeIdentity?.id&&!turn.nativeIdentity.conflict&&
            (!turn.forkReuse||!turn.forkReuse.conflicting&&turn.forkReuse.nativeId===turn.nativeIdentity.id);
          if(frame.native_goal_result!==undefined&&(!goalResult.success||entry.provider!=='codex'||!turn.expectedGoalId||
            !turn.nativeGoalResult||canonical(goalResult.data)!==canonical(turn.nativeGoalResult)||goalResult.data.status!==frame.status)){
            turn.reject(new CrossnodeError('NATIVE_SESSION_MISMATCH','The worker goal result conflicts with its observed native receipt.'));
            void this.drop(entry).catch(()=>{});return;
          }
          const codexStopped=entry.provider==='codex' && frame.interrupt_receipt===undefined && codexInterrupt.success &&
            codexInterrupt.data.request_id===turn.interruptRequestId && codexInterrupt.data.native_turn_id===turn.nativeInputId &&
            codexInterrupt.data.native_session_id===turn.nativeIdentity?.id;
          const cancelledReusable = frame.status === 'cancelled' && frame.reusable === true &&
            entry.interruptSupported && (codexStopped || ['claude','antigravity','minimax','zcode','grok'].includes(entry.provider) && frame.codex_interrupt_receipt===undefined && interrupt.success &&
            interrupt.data.request_id === turn.interruptRequestId &&
            interrupt.data.native_input_id === turn.nativeInputId &&
            interrupt.data.native_session_id === turn.nativeIdentity?.id) &&
            !!turn.nativeIdentity?.id && !turn.nativeIdentity.conflict &&
            (!turn.forkReuse || (!turn.forkReuse.conflicting && turn.nativeIdentity.id !== turn.forkReuse.source)) &&
            !turn.signal?.aborted;
          const dialogCancelled=frame.status==='cancelled'&&frame.reusable!==true&&!!turn.nativeDialogExit&&
            turn.nativeDialogExit.native_input_id===turn.nativeInputId&&
            turn.nativeDialogExit.native_session_id===turn.nativeIdentity?.id&&!turn.nativeIdentity?.conflict;
          turn.collect(
            'stdout',
            Buffer.from(
              JSON.stringify({
                type: 'crossnode.exit',
                exit_code: frame.status === 'unknown' ? null : frame.status === 'completed' ? 0 : 1,
                model_started: frame.model_started,
                ...(cancelledReusable ? { cancelled: true, native_interrupt_confirmed: true, runtime_retained: true } : {}),
                ...(dialogCancelled ? {cancelled:true,stop_reason:'cancelled',native_dialog_confirmed:true} : {}),
              }) + '\n',
            ),
          );
          const fork = turn.forkReuse;
          const native = turn.nativeIdentity;
          if (goalSettledReusable || cancelledReusable || (!turn.expectedGoalId && frame.status === 'completed' && frame.reusable === true && !turn.signal?.aborted &&
              native?.completed && !native.conflict && native.id &&
              (!fork || (fork.completed && !fork.conflicting && fork.nativeId === native.id)))) {
            if (entry.completedNativeId!==native!.id) entry.codexFallbackAt=undefined;
            entry.completedNativeId = native!.id;
            if (entry.codexProfileId && turn.codexFallbackThread && turn.codexFallbackThread===native!.id &&
                frame.status==='completed' && native!.completed && !native!.conflict && !turn.signal?.aborted &&
                this.onCodexFallback?.(entry.codexProfileId,entry.node,entry.nodeBinding,entry.codexRevision))
              entry.codexFallbackAt=Date.now();
            if (turn.liveSettingsBinding) {
              entry.binding = turn.liveSettingsBinding.exact;
              entry.liveSettingsBinding = turn.liveSettingsBinding.reusable;
            }
          } else {
            entry.completedNativeId = undefined;
          }
          if (fork && (goalSettledReusable || cancelledReusable || (!turn.expectedGoalId && frame.status === 'completed' && frame.reusable === true && !turn.signal?.aborted &&
              fork.completed && !fork.conflicting && fork.nativeId))) {
            entry.binding = fork.binding;
            entry.forkedNativeSessionId = cancelledReusable || goalSettledReusable ? native!.id : fork.nativeId;
          }
          entry.imageManifest = entry.imageRefsSupported && frame.reusable===true &&
            frame.status==='completed' && !turn.signal?.aborted && !native?.conflict
              ? readImageManifest(frame.image_cache,turn.sentImageKeys,entry.imageManifest) : undefined;
          if (entry.interrupt?.sessionId === turn.id)
            entry.interrupt.finish(frame.status !== 'unknown');
          entry.active = undefined;
          turn.resolve();
          if (frame.reusable !== true || (frame.status === 'cancelled' && !cancelledReusable&&!goalSettledReusable)||turn.expectedGoalId&&!goalSettledReusable)
            void this.drop(entry).catch(() => {});
        } else {
          void this.drop(entry).catch(() => {});
          return;
        }
      }
    };
  }

  private async start(
    entry: Entry,
    environment: NodeJS.ProcessEnv | undefined,
    signal: AbortSignal,
    onPreparation?: (stage: string, elapsedMs: number, progress?: RuntimeBundleProgress) => void,
  ): Promise<Transport> {
    const receive = this.receiver(entry);
    const lost = (reason: RuntimeTransportClose = {source:'worker_channel'}) => {
      if (entry.transportLost) return;
      entry.transportLost = true;
      entry.alive = false;
      entry.readyReject(
        new CrossnodeError(
          'RUNTIME_START_FAILED',
          'The resident worker closed before its startup handshake completed.',
        ),
      );
      // drop() owns settlement during an intentional stop. Rejecting here races
      // its confirmed cancellation and incorrectly turns it into unknown.
      if (!entry.closing) {
        entry.active?.collect('stdout',Buffer.from(JSON.stringify(runtimeTransportLoss(reason,{
          phase:entry.lastRuntimePhase ?? 'preparing_bridge', accepted:entry.active?.accepted===true,
          lastFrameAt:entry.lastFrameAt,
        }))+'\n'));
        entry.active?.reject(
          new CrossnodeError(
            'RUNTIME_TRANSPORT_LOST',
            'The resident worker connection closed without a confirmed turn result.',
          ),
        );
      }
      void this.drop(entry).catch(() => {});
    };
    const commandFile = entry.directory + '/runtime-command-' + entry.lease + '.json';
    const localMcpCommand = isProtectedRuntime() ? protectedLauncherPath() : process.execPath;
    const localMcpScript = isProtectedRuntime()
      ? 'crossnode-mcp'
      : path.join(root, 'dist/remote/crossnode-mcp.mjs');
    const bootstrap = JSON.stringify({
      protocol_version: 3,
      model_catalog_seed: true,
      control_lease: entry.lease,
      command_file: commandFile,
      runtime_directory: entry.directory,
      parent_stdin: entry.node !== 'local' || process.platform !== 'win32',
      ...(entry.node === 'local' && entry.dshHome ? { local_boot_identity: await runtimeBootIdentity() } : {}),
      ...(entry.provider==='codex' && entry.codexRoute ? {codex_system_proxy:true,
        ...(entry.node!=='local' && entry.codexRoute!=='system'?{codex_proxy_scope:entry.codexRoute}:{})} : {}),
      ...(entry.node === 'local' && entry.prewarm
        ? {
            ...(entry.provider === 'claude' && !entry.prewarm.input.history_native_id ? { initial_context: true } : {}),
            safe_prewarm_expiry: true,
            prewarm: {
              ...entry.prewarm,
              ...(entry.provider === 'claude' ? { mcp: { command: localMcpCommand, args: [localMcpScript] } } : {}),
            },
          }
        : {}),
    });
    if (entry.node === 'local') {
      await fs.mkdir(entry.directory, { recursive: true, mode: 0o700 });
      const recoveryInput = { node_id: entry.node, provider: entry.provider,
        runtime_directory: entry.directory, dsh_home: entry.dshHome };
      const savedOwner = await recoveryJson(path.join(entry.directory, ownerFilename)) as LocalRuntimeOwner | null;
      const pendingRecovery = () => fail('RUNTIME_RECOVERY_PENDING',
        '原生会话历史仍保留，但尚未确认旧运行进程已结束。请稍后重试续接，无需新建上下文。');
      if (savedOwner) {
        // A changed provider/home does not alter the identity of the process
        // that previously owned this directory. Verify its recorded binding.
        const recovery = await verifyLocalRuntimeStopped({ node_id: entry.node,
          provider: savedOwner.provider, runtime_directory: entry.directory, dsh_home: savedOwner.dsh_home });
        if (!recovery.stopped) pendingRecovery();
        // Do not leave an old owner paired with a newly written bootstrap if
        // the new coordinator exits before it can record its supervisor.
        await fs.rm(path.join(entry.directory, ownerFilename), {force:true});
      }
      const leaseExists = entry.dshHome && await fs.lstat(path.join(entry.dshHome, '.crossnode-running')).then(() => true, error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error;
      });
      if (leaseExists) {
        const recovery = await recoverLocalDshHome(recoveryInput,
          [entry.directory,...(this.localDshRecoveryDirectories?.(entry.dshHome!)??[])]);
        if (!recovery.stopped) fail('RUNTIME_RECOVERY_PENDING',
          '原生会话历史仍保留，但尚未确认旧运行进程已结束。请稍后重试续接，无需新建上下文。');
      }
      // A restarted coordinator must never consume a previous process's accepted input again.
      await fs.rm(commandFile, { force: true });
      await fs.writeFile(path.join(entry.directory, 'runtime-bootstrap.json'), bootstrap, {
        mode: 0o600,
      });
      const runnerTarget = resolveLocalRunnerSpawn(
        'crossnode-persistent-session',
        [path.join(entry.directory, 'runtime-bootstrap.json')],
        path.join(root, 'dist/remote/crossnode-persistent-session.mjs'),
      );
      const execution = localAgentExecution(
        runnerTarget.executable,
        runnerTarget.args,
        entry.directory,
        environment!,
        receive,
      );
      execution.child.once('close', (code,signal)=>lost({source:'worker_process',exit_code:code,signal}));
      execution.child.once('error', error=>lost({source:'worker_process',error}));
      const closed = new Promise<void>((resolve) => execution.child.once('close', () => resolve()));
      try {
        const boot = await runtimeBootIdentity();
        if (!boot)
          fail('RUNTIME_BOOT_IDENTITY_UNAVAILABLE', 'Could not observe local host boot identity to record the owned runtime process.');
        const supervisor = execution.child.pid ? await startedSupervisor(recoveryInput, execution.child.pid) : null;
        if (!supervisor || supervisor.pid !== execution.child.pid ||
            !samePath(supervisor.executable, localAgentSupervisorPath()) || execution.child.exitCode !== null)
          throw new Error('Could not record the owned runtime process.');
        const owner: LocalRuntimeOwner = { version: 1, directory: entry.directory, provider: entry.provider,
          lease: entry.lease, ...(entry.dshHome ? {dsh_home:entry.dshHome} : {}), boot, supervisor };
        const filename = path.join(entry.directory, ownerFilename), temporary = filename + '.' + entry.lease + '.tmp';
        try {
          await fs.writeFile(temporary, JSON.stringify(owner), {mode:0o600, flag:'wx'});
          await fs.rename(temporary, filename);
        } finally { await fs.rm(temporary, {force:true}).catch(() => {}); }
      } catch (error) {
        execution.stop();
        await closed;
        throw error;
      }
      const address = entry.host.server!.address();
      if (!address || typeof address === 'string') throw new Error('Project Host is unavailable.');
      return {
        localProcessAlive: () => execution.child.exitCode === null && execution.child.signalCode === null,
        readCompactReceipt: async sessionId => {
          const file=path.join(entry.directory,compactReceiptFilename(entry.lease,sessionId));
          const stat=await fs.lstat(file);
          if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>compactReceiptMaxBytes)
            throw new Error('Invalid compact receipt file.');
          const bytes=await fs.readFile(file);
          if(bytes.length>compactReceiptMaxBytes)throw new Error('Compact receipt exceeded its bound.');
          return bytes;
        },
        endpoint: 'http://127.0.0.1:' + address.port,
        mcpCommand: localMcpCommand,
        mcpScript: localMcpScript,
        write: async (name, bytes, atomic, beforePublish) => {
          const file = path.join(entry.directory, name),
            temp = file + '.' + randomBytes(12).toString('hex') + '.tmp';
          try {
            await fs.writeFile(atomic ? temp : file, bytes, {
              mode: 0o600,
              ...(atomic ? { flag: 'wx' } : {}),
            });
            if (atomic) {
              beforePublish?.();
              await fs.rename(temp, file);
            }
          } finally {
            if (atomic) await fs.rm(temp, { force: true }).catch(() => {});
          }
        },
        remove: (name) => fs.rm(path.join(entry.directory, name), { force: true }),
        close: async () => {
          execution.stop();
          await closed;
          // A POSIX process group is not a Windows Job Object: provider CLIs
          // can own separate groups. Do not release leases while they remain.
          if (process.platform === 'darwin' && (await observeLocalRuntime(recoveryInput)).matching_workers)
            fail('RUNTIME_TERMINATION_UNCONFIRMED', 'Owned macOS Agent workers are still shutting down. Retry after they exit.');
        },
      };
    }
    if (entry.durable) return this.startDurable(entry, signal, onPreparation);
    const config = this.nodes.config(entry.node);
    const address = entry.host.server!.address();
    if (!address || typeof address === 'string') throw new Error('Project Host is unavailable.');
    let forward: Awaited<ReturnType<Nodes['forward']>> | undefined;
    let channel: Awaited<ReturnType<Nodes['exec']>> | undefined;
    type FileChannel = { sftp: SFTPWrapper; failure?: Error; failures: Set<() => void>; invalidate(): void };
    let residentSftp: FileChannel | undefined;
    let openingSftp: Promise<FileChannel> | undefined;
    const sftpLifetime = new AbortController();
    const sftpSignal = AbortSignal.any([signal, sftpLifetime.signal]);
    const closeSftp = () => {
      sftpLifetime.abort();
      residentSftp?.invalidate();
    };
    const withSftp = async <T>(work: (sftp: SFTPWrapper, markPublishing: () => void) => Promise<T>) => {
      sftpSignal.throwIfAborted();
      if (!residentSftp && !openingSftp) {
        const opening = this.nodes.sftp(entry.node,{project_id:entry.host.config.workspace.id,signal:sftpSignal}).then(sftp=>{
          // A subsystem is replaceable; losing it is not proof that the worker
          // or its independent output/tunnel transport stopped.
          const current: FileChannel = { sftp, failures: new Set(), invalidate() {
            if (current.failure) return;
            current.failure = new CrossnodeError('DISCONNECTED', 'The runtime file channel closed.');
            if (residentSftp === current) residentSftp = undefined;
            for (const failed of current.failures) failed();
            sftp.end();
          } };
          sftp.on('error',current.invalidate);sftp.on('close',current.invalidate);sftp.on('end',current.invalidate);
          if (sftpSignal.aborted) { current.invalidate(); sftpSignal.throwIfAborted(); }
          residentSftp=current;return current;
        });
        openingSftp=opening;
        const finished=()=>{if(openingSftp===opening)openingSftp=undefined;};
        void opening.then(finished,finished);
      }
      const current=residentSftp??await openingSftp!;
      if(current.failure)throw new RemoteRuntimeFileError('prepare',current.failure);
      let publishing=false;
      const pending=new Set<(error?:unknown)=>void>();
      let rejectLoss!:(error:Error)=>void;
      const loss=new Promise<never>((_resolve,reject)=>{rejectLoss=reject;});
      const failed=()=>{
        for(const callback of pending)callback(current.failure);
        rejectLoss(new RemoteRuntimeFileError(publishing?'publish':'prepare',current.failure));
      };
      current.failures.add(failed);
      const method=(name:'writeFile'|'unlink'|'rename')=>(...args:any[])=>{
        const callback=args.pop() as (error?:unknown)=>void;
        let settled=false;
        const complete=(error?:unknown)=>{if(settled)return;settled=true;pending.delete(complete);callback(error);};
        if(current.failure){complete(current.failure);return;}
        if(name==='rename')publishing=true;
        pending.add(complete);
        try{(current.sftp[name] as (...values:any[])=>void).call(current.sftp,...args,complete);}
        catch(error){complete(error);}
      };
      const guarded={writeFile:method('writeFile'),unlink:method('unlink'),rename:method('rename')} as unknown as SFTPWrapper;
      // Settle lost callbacks and fence any later steps on this same channel.
      // Never retry a write/rename whose remote outcome may already be committed.
      const markPublishing=()=>{
        sftpSignal.throwIfAborted();
        if(current.failure)throw new RemoteRuntimeFileError('prepare',current.failure);
        publishing=true;
      };
      try{return await Promise.race([work(guarded,markPublishing),loss]);}
      finally{current.failures.delete(failed);}
    };
    const prepareOwner=async(targets:string[])=>{
      if(config.remote_platform==='windows') {
        for (const target of targets) await this.channelDone(await this.nodes.exec(entry.node,
          buildWindowsAclCommand(target), {project_id:entry.host.config.workspace.id,signal}));
        return;
      }
      if(config.execution_user&&config.execution_user!==config.username)
        await this.channelDone(await this.nodes.exec(entry.node,
          'chown -- '+shellQuote(config.execution_user)+' '+targets.map(shellQuote).join(' '),
          {project_id:entry.host.config.workspace.id,signal}));
    };
    const write = async (
      name: string,
      bytes: string | Buffer,
      atomic = false,
      beforePublish?: () => void,
    ) => {
      await withSftp((sftp) =>
        writeRemoteRuntimeFile({
          sftp,
          file: entry.directory + '/' + name,
          bytes,
          atomic,
          beforePublish,
          prepareOwner: target=>prepareOwner([target]),
        }),
      );
    };
    const remove = (name: string) =>
      withSftp(
        (sftp) =>
          new Promise<void>((resolve, reject) =>
            sftp.unlink(entry.directory + '/' + name, (error) =>
              !error || (error as Error & { code?: number }).code === 2 ? resolve() : reject(error),
            ),
          ),
      );
    try {
      const preparationStarted = performance.now();
      onPreparation?.('checking_components', 0);
      // These operations have independent destinations. Share their network
      // latency rather than paying one handshake/round trip after another.
      const preparations=await Promise.allSettled([
        this.nodes.forward(entry.node,address.port,0,{project_id:entry.host.config.workspace.id,signal,on_disconnect:lost})
          .then(result=>{forward=result;onPreparation?.('tunnel_ready',performance.now()-preparationStarted);}),
        (async()=>{
          const snapshot=await this.bundleSnapshot();
          const files=snapshot.files;
          const result=await this.remoteBundles.ensure({nodes:this.nodes,nodeId:entry.node,
            projectId:entry.host.config.workspace.id,files,hashes:snapshot.hashes,signal,
            onProgress: progress => {
              if (progress.stage !== 'checking') onPreparation?.(
                progress.stage === 'uploading' ? 'uploading_components' : 'verifying_components',
                performance.now()-preparationStarted, progress);
            }});
          await this.backfillCnsInstallation(entry.node,entry.key,result.directory,files,signal,snapshot.hashes);
          onPreparation?.(result.reused?'components_reused':'components_uploaded',performance.now()-preparationStarted);
          onPreparation?.('preparing_remote_runtime',0);
          return result;
        })(),
        withSftp(async()=>{onPreparation?.('file_channel_ready',performance.now()-preparationStarted);}),
        (async()=>{
          const directoryStarted=performance.now();
          const commands = config.remote_platform === 'windows'
            ? windowsSessionDirectoryCommands(config, entry.directory, 'ensure')
            : ['mkdir -p -- '+shellQuote(entry.directory)+(config.execution_user&&config.execution_user!==config.username
              ? ' && chown -- '+shellQuote(config.execution_user)+' '+shellQuote(entry.directory):'')];
          for (const command of commands) await this.channelDone(await this.nodes.exec(entry.node, command,
            {project_id:entry.host.config.workspace.id,signal}));
          onPreparation?.('runtime_directory_ready',performance.now()-directoryStarted);
          // Every worker has a cryptographically fresh inbox lease; there is
          // no prior command at this path to unlink before its first launch.
          const bootstrapStarted=performance.now();
          // Linux ownership is applied in the same shell as worker launch below.
          // Nothing can read this private staged file before that command succeeds.
          await withSftp(sftp=>writeRemoteRuntimeFile({sftp,file:entry.directory+'/runtime-bootstrap.json',
            bytes:bootstrap,atomic:false,prepareOwner:config.remote_platform==='windows'
              ? file=>prepareOwner([file]) : async()=>{}}));
          onPreparation?.('bootstrap_staged',performance.now()-bootstrapStarted);
        })(),
      ]);
      const rejected=preparations.find(result=>result.status==='rejected');
      if(rejected?.status==='rejected')throw rejected.reason;
      const prepared=(preparations[1] as PromiseFulfilledResult<{directory:string;reused:boolean}>).value;
      const workerStarted=performance.now();
      onPreparation?.('starting_worker',0);
      const launch=remoteCommand(config, [
        prepared.directory + '/crossnode-persistent-session.mjs',
        entry.directory + '/runtime-bootstrap.json',
      ]);
      const command=config.remote_platform!=='windows'&&config.execution_user&&config.execution_user!==config.username
        ? 'chown -- '+shellQuote(config.execution_user)+' '+shellQuote(entry.directory+'/runtime-bootstrap.json')+' && '+launch
        : launch;
      channel = await this.nodes.exec(
        entry.node,
        command,
        { project_id: entry.host.config.workspace.id, signal, on_disconnect:lost },
      );
      channel.on('data', (bytes: Buffer) => receive('stdout', bytes));
      channel.stderr.on('data', (bytes: Buffer) => receive('stderr', bytes));
      let exitCode:number|undefined,exitSignal:string|undefined;
      channel.once('exit',(code?:number,signal?:string)=>{exitCode=code;exitSignal=signal;});
      channel.once('close', (code?:number,signal?:string)=>lost({source:'worker_channel',exit_code:code??exitCode,signal:signal??exitSignal}));
      channel.once('error', (error:Error)=>lost({source:'worker_channel',error}));
      const current = channel;
      const closed = new Promise<void>((resolve) => current.once('close', () => resolve()));
      onPreparation?.('worker_started',performance.now()-workerStarted);
      let commandPublished=false;
      return {
        verifiesStop: config.remote_platform !== 'windows',
        readCompactReceipt: async sessionId => {
          const abort=new AbortController();
          let receiptSftp:SFTPWrapper|undefined,timer:ReturnType<typeof setTimeout>|undefined;
          const deadline=new Promise<never>((_yes,no)=>{timer=setTimeout(()=>{
            abort.abort();no(new Error('Compact receipt lookup timed out.'));
          },8000);});
          try { return await Promise.race([deadline,(async()=>{
            if(nodeRuntimeHash(this.nodes.config(entry.node))!==nodeRuntimeHash(config))
              throw new Error('Runtime node changed before compact reconciliation.');
            await this.nodes.ensureConnected(entry.node,abort.signal);
            receiptSftp=await this.nodes.sftp(entry.node,{project_id:entry.host.config.workspace.id,signal:abort.signal});
            abort.signal.throwIfAborted();
            const file=entry.directory+'/'+compactReceiptFilename(entry.lease,sessionId);
            const stat=await new Promise<import('ssh2').Stats>((yes,no)=>receiptSftp!.lstat(file,(error,attrs)=>error?no(error):yes(attrs)));
            if(!stat.isFile()||stat.isSymbolicLink()||stat.size>compactReceiptMaxBytes)
              throw new Error('Invalid compact receipt file.');
            const bytes=await new Promise<Buffer>((yes,no)=>receiptSftp!.readFile(file,(error,data)=>error?no(error):yes(data)));
            if(bytes.length>compactReceiptMaxBytes)throw new Error('Compact receipt exceeded its bound.');
            abort.signal.throwIfAborted();
            return bytes;
          })()]); }
          finally { clearTimeout(timer);abort.abort();receiptSftp?.end(); }
        },
        endpoint: 'http://127.0.0.1:' + forward!.remotePort,
        mcpCommand: config.remote_node,
        mcpScript: prepared.directory + '/crossnode-mcp.mjs',
        write,
        remove,
        prepareTurn:(files,command,onPrepared,beforePublish)=>withSftp((sftp,markPublishing)=>writeRemoteRuntimeBatch({
          sftp,files:files.map(file=>({file:entry.directory+'/'+file.name,bytes:file.bytes})),
          command:{file:entry.directory+'/'+command.name,bytes:command.bytes},prepareOwner,onPrepared,
          replaceExisting:commandPublished,
          beforePublish:()=>{beforePublish();markPublishing();commandPublished=true;},
          ...(config.remote_platform !== 'windows' ? {commit: async (staged:string[], temporary:string, destination:string)=>{
            // Ownership and same-directory replacement are one ordered remote
            // commit. Keep capabilities private and never retry a lost receipt.
            const owner=config.execution_user&&config.execution_user!==config.username
              ? 'chown -- '+shellQuote(config.execution_user)+' '+staged.map(shellQuote).join(' ')+' && ' : '';
            await this.channelDone(await this.nodes.exec(entry.node,
              owner+'mv -fT -- '+shellQuote(temporary)+' '+shellQuote(destination),
              {project_id:entry.host.config.workspace.id,signal}));
          }} : {}),
        })),
        close: async () => {
          if (config.remote_platform === 'windows') {
            closeSftp(); current.end('close\n'); await closed; await forward!.close(); return;
          }
          // A lost exec channel cannot prove that its remote shell/worker died.
          // Publish an explicit close through an independent authenticated subsystem,
          // bound to this worker's private lease, before closing its file transport.
          const cleanup = new AbortController();
          const input={node_id:entry.node,provider:entry.provider,runtime_directory:entry.directory,dsh_home:entry.dshHome};
          const verifyStop=()=>{
            if (nodeRuntimeHash(this.nodes.config(entry.node)) !== nodeRuntimeHash(config))
              fail('RUNTIME_TERMINATION_UNCONFIRMED','The runtime node changed; its old process ownership is retained.');
            return this.verifyRemoteStop(input);
          };
          // A healthy worker already listens for parent stdin closure. Start
          // that existing close path immediately, alongside the independent
          // fallback, rather than paying all SFTP round trips first.
          const healthyChannel=!entry.transportLost;
          try { current.end('close\n'); } catch { /* Independent publication below still owns the fallback. */ }
          let earlyProbe:ReturnType<typeof verifyStop>|undefined;
          let permitEarlyProbe=healthyChannel;
          const earlyStop=closed.then(async()=>{
            if(!permitEarlyProbe)return null;
            earlyProbe=verifyStop();
            return await earlyProbe;
          }).catch(()=>null);
          let earlyStopped=false;
          let timeout: ReturnType<typeof setTimeout> | undefined;
          const deadline = new Promise<never>((_resolve,reject) => { timeout=setTimeout(()=>{
            cleanup.abort(); reject(new Error('Runtime shutdown publication timed out.'));
          },8000); });
          let cleanupSftp: SFTPWrapper | undefined;
          try {
            const publication=Promise.race([deadline,(async()=>{
              if (nodeRuntimeHash(this.nodes.config(entry.node)) !== nodeRuntimeHash(config))
                throw new Error('Runtime node changed before cleanup.');
              if (!this.nodes.live.has(entry.node)) await this.nodes.ensureConnected(entry.node, cleanup.signal);
              cleanupSftp = await this.nodes.sftp(entry.node, {project_id:entry.host.config.workspace.id,signal:cleanup.signal});
              if (cleanup.signal.aborted) { cleanupSftp.end(); cleanup.signal.throwIfAborted(); }
              await writeRemoteRuntimeFile({sftp:cleanupSftp,
              file:entry.directory+'/'+runtimeShutdownFilename(entry.lease),
              bytes:JSON.stringify({version:1,lease:entry.lease,action:'close'}),atomic:true,
              prepareOwner:async file=>{
                if (config.execution_user && config.execution_user !== config.username)
                  await this.channelDone(await this.nodes.exec(entry.node,
                    'chown -- '+shellQuote(config.execution_user)+' '+shellQuote(file),
                    {project_id:entry.host.config.workspace.id,signal:cleanup.signal}));
              },beforePublish:()=>{
                cleanup.signal.throwIfAborted();
                if (nodeRuntimeHash(this.nodes.config(entry.node)) !== nodeRuntimeHash(config))
                  throw new Error('Runtime node changed before shutdown publication.');
              }});
            })()]);
            // IPC closure alone is insufficient: only the independent process
            // probe may skip the slower shutdown-file publication.
            const outcome=await Promise.race([publication.then(()=>null),earlyStop]);
            earlyStopped=outcome?.stopped===true;
            if(!earlyStopped)await publication;
          } catch { /* The stop probe below remains authoritative even if publication failed. */ }
          finally { permitEarlyProbe=false;clearTimeout(timeout); cleanup.abort(); cleanupSftp?.end(); closeSftp(); }
          if(earlyStopped){await forward!.close();return;}
          try { current.end('close\n'); } catch { /* A closed SSH channel is not remote process evidence. */ }
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([closed,new Promise<void>(resolve=>{timer=setTimeout(resolve,5000);})]);
          clearTimeout(timer);
          try { await forward!.close(); } finally {
            let stopped=await (earlyProbe??verifyStop());
            if (!stopped.stopped && stopped.reason==='RUNTIME_STILL_RUNNING') {
              await new Promise(resolve=>setTimeout(resolve,250)); stopped=await verifyStop();
            }
            if (!stopped.stopped)
              fail('RUNTIME_TERMINATION_UNCONFIRMED','Remote Agent stop could not be confirmed. Its context and ownership are retained; retry cleanup after the node reconnects.');
          }
        },
      };
    } catch (error) {
      channel?.end();
      closeSftp();
      await forward?.close();
      throw error;
    }
  }

  private async startDurable(
    entry: Entry, signal: AbortSignal,
    onPreparation?: (stage: string, elapsedMs: number, progress?: RuntimeBundleProgress) => void,
  ): Promise<Transport> {
    const config = this.nodes.config(entry.node);
    const address = entry.host.server!.address();
    if (!address || typeof address === 'string') throw new Error('Project Host is unavailable.');
    const started = performance.now();
    onPreparation?.('checking_components', 0);
    let snapshot = await this.bundleSnapshot();
    let componentFiles = snapshot.files;
    // The control service creates and validates its private runtime directory
    // under the execution user. Only the legacy transport needs a separate SSH
    // preparation command; warm conversations skip this launch path entirely.
    const controlled = supportsRemoteControl(config.remote_root, entry.directory,
      componentFiles['crossnode-control-service.mjs'], config.remote_platform);
    const usesExecutionSpace=controlled&&config.remote_platform!=='windows'&&entry.directory.startsWith(executionRuntimeRoot(config.remote_root,config.execution_user??config.username)+'/');
    if(usesExecutionSpace)onPreparation?.('checking_execution_environment',0);
    let layout:RemoteRuntimeLayout|undefined;
    let bundle:{directory:string;reused:boolean};
    if(controlled){
      const prepared=await this.prepareCns(entry.node,{signal,projectId:entry.host.config.workspace.id,onProgress:progress=>{
        if(progress.stage!=='checking')onPreparation?.(progress.stage==='uploading'?'uploading_components':'verifying_components',performance.now()-started,progress);
      }});
      if(prepared.snapshot){snapshot=prepared.snapshot;componentFiles=snapshot.files;}
      layout=usesExecutionSpace?prepared.layout:undefined;bundle=prepared.bundle;
      void this.refreshClientLease(entry.node);
    }else{
      const results=await Promise.allSettled([
        this.remoteBundles.ensure({nodes:this.nodes,nodeId:entry.node,projectId:entry.host.config.workspace.id,files:componentFiles,hashes:snapshot.hashes,signal}),
        this.nodes.exec(entry.node,'mkdir -p -- '+shellQuote(entry.directory)+(config.execution_user&&config.execution_user!==config.username?' && chown -- '+shellQuote(config.execution_user)+' '+shellQuote(entry.directory):'')+' && chmod 700 -- '+shellQuote(entry.directory),{project_id:entry.host.config.workspace.id,signal}).then(channel=>this.channelDone(channel)),
      ]);
      const failed=results.find(result=>result.status==='rejected');if(failed?.status==='rejected')throw failed.reason;
      bundle=(results[0] as PromiseFulfilledResult<{directory:string;reused:boolean}>).value;
      await this.backfillCnsInstallation(entry.node,entry.key,bundle.directory,componentFiles,signal,snapshot.hashes);
    }
    onPreparation?.(bundle.reused ? 'components_reused' : 'components_uploaded', performance.now() - started);
    const workerStarted = performance.now();
    onPreparation?.('starting_worker', 0);
    const record: RemoteDurableRuntimeRecord = {
      node_id: entry.node, node_runtime_hash: nodeRuntimeHash(config),
      project_id: entry.host.config.workspace.id, runtime_directory: entry.directory,
      lease_sha256: createHash('sha256').update(entry.lease).digest('hex'),
      runner: bundle.directory + '/crossnode-persistent-session.mjs',
      mcpScript: bundle.directory + '/crossnode-mcp.mjs',
      ...remoteControlIdentity(config.remote_root,entry.directory,bundle.directory,componentFiles['crossnode-control-service.mjs'],config.remote_platform,snapshot.controlVersion),
    };
    const receive = this.receiver(entry);
    const runtime = await openRemoteDurableRuntime({
      nodes: this.nodes, record, hostPort: address.port, signal,
      ...(controlled?{bundleVerification:{roots:[bundle.directory],hashes:snapshot.hashes,sizes:snapshot.sizes}}:{}),
      expected_execution_uid:layout?.uid??undefined,
      onTiming: timing => {
        this.recordControlTiming(entry.node, entry.key, timing);
        const transfer=entry.pendingTransfer;
        if(!transfer || (timing.method!=='stage' && timing.method!=='commit' && timing.method!=='publish_turn'))return;
        transfer[`${timing.method}_ms`]=Math.round(timing.elapsed_ms);
        if (timing.queue_ms!==undefined) transfer.queue_ms=(transfer.queue_ms??0)+Math.round(timing.queue_ms);
        if (timing.server_ms!==undefined) transfer.server_ms=(transfer.server_ms??0)+Math.round(timing.server_ms);
      },
      onDiagnostic: diagnostic => this.recordControlDiagnostic({
        ...diagnostic,
        node_id: entry.node,
        conversation_id: entry.key,
        session_id: entry.lastSessionId,
      }),
      onClientReleased: () => { void this.retireSupersededControlClients(entry.node); },
      bootstrap: JSON.stringify({
        protocol_version: 3, control_lease: entry.lease, model_catalog_seed: true,
        command_file: entry.directory + '/runtime-command-' + entry.lease + '.json',
        runtime_directory: entry.directory, parent_stdin: false, durable: true,
        idle_timeout_ms: this.durableIdleTimeoutMs(entry.node, entry.key),
        ...(entry.provider==='codex' && entry.codexRoute ? {codex_system_proxy:true,
          ...(entry.codexRoute!=='system'?{codex_proxy_scope:entry.codexRoute}:{})} : {}),
        ...(entry.prewarm
          ? {
              ...(entry.provider === 'claude' && !entry.prewarm.input.history_native_id ? { initial_context: true } : {}),
              safe_prewarm_expiry: true,
              prewarm: {
                ...entry.prewarm,
                ...(entry.provider === 'claude'
                  ? { mcp: { command: config.remote_node, args: [record.mcpScript] } }
                  : {}),
              },
            }
          : {}),
      }),
      onFrame: (frame, seq, offset) => {
        const apply = () => receive('stdout', Buffer.from(JSON.stringify(frame) + '\n'));
        if (entry.durableTurn && entry.active?.id === entry.durableTurn.session_id)
          this.onDurableFrame!(entry.durableTurn.session_id, { seq, offset }, apply);
        else apply();
      },
      onConnection: (connected, synchronized) => {
        entry.observerConnected=connected&&synchronized!==false;
        if(entry.prewarm&&entry.provider==='claude'&&!entry.lastSessionId)entry.initialContextConnected=connected&&synchronized!==false;
        if (entry.durableTurn) this.onDurableConnection?.(entry.durableTurn.session_id, connected, synchronized);
      },
      onTerminal: error => {
        if (entry.closing) return;
        entry.transportLost = true;
        entry.alive = false;
        entry.readyReject(error);
        entry.active?.reject(error);
        for (const request of entry.quotaRequests?.values() ?? []) request.finish(null);
        // Transport failure never reaches here. Only owned execution failure
        // does; cleanup remains lease-bound and cannot start a replacement.
      },
      verifyStopped: probeSignal => this.verifyRemoteStop({ node_id: entry.node, provider: entry.provider,
        runtime_directory: entry.directory, dsh_home: entry.dshHome }, probeSignal),
    }).catch(error=>{
      if(!signal.aborted)
        this.nodes.setRuntimeReadiness?.(entry.node,{state:'failed',user:layout?.user,directory:layout?.directory,error:publicError(error)},record.node_runtime_hash);
      throw error;
    });

    onPreparation?.('worker_started', performance.now() - workerStarted);
    return {
      ...runtime,
      durable: { record, cursor: () => runtime.cursor() },
      endpointFile: runtime.endpointFile,
      endpoint: '', mcpCommand: config.remote_node, mcpScript: record.mcpScript,
      verifiesStop: true,
    };
  }

  private channelDone(channel: Awaited<ReturnType<Nodes['exec']>>) {
    channel.resume();
    channel.stderr.resume();
    return new Promise<void>((resolve, reject) => {
      channel.once('error', reject);
      channel.once('close', (code?: number) =>
        code === 0 ? resolve() : reject(new Error('Resident runtime preparation failed.')),
      );
    });
  }

  private acceptContextAnchor(turn:ActiveTurn,anchor:ClaudePromptAnchor,goalId?:unknown,retainedReceipt=false) {
    const native=turn.nativeIdentity;
    const ownedGoal=!!turn.expectedGoalId&&(retainedReceipt||goalId===turn.expectedGoalId&&turn.nativeGoalState?.goal_id===turn.expectedGoalId&&
      turn.nativeGoalState.source!=='restore'&&turn.nativeGoalState.native_session_id===anchor.native_session_id);
    if(!native || native.conflict || !turn.expectedPromptHash || anchor.prompt_sha256!==turn.expectedPromptHash ||
        (goalId!==undefined&&!ownedGoal)||turn.expectedGoalId&&!ownedGoal||
        turn.nativeInputId!==undefined&&turn.nativeInputId!==anchor.message_id&&!ownedGoal ||
        turn.expectedNativeId!==undefined&&turn.expectedNativeId!==anchor.native_session_id ||
        native.id!==undefined&&native.id!==anchor.native_session_id ||
        turn.forkReuse&&(anchor.native_session_id===turn.forkReuse.source ||
          turn.forkReuse.nativeId!==undefined&&turn.forkReuse.nativeId!==anchor.native_session_id)) {
      if(native)native.conflict=true;
      throw new CrossnodeError('NATIVE_SESSION_MISMATCH','The native context acknowledgement does not match this input.');
    }
    native.id=anchor.native_session_id;
    if(turn.nativeInputId!==anchor.message_id)native.completed=false;
    turn.nativeInputId=anchor.message_id;
    if(turn.forkReuse)turn.forkReuse.nativeId=anchor.native_session_id;
  }

  private drop(entry: Entry, confirmedStop = false): Promise<void> {
    this.clearLocalIdleTimer(entry);
    if (entry.closing) return entry.closing;
    const preparation = this.freshPreparations.get(entry.key);
    if (preparation?.directory === entry.directory) {
      this.freshPreparations.delete(entry.key);
      clearTimeout(preparation.timer);
      preparation.abort.abort();
    }
    entry.alive = false;
    entry.interrupt?.finish(false);
    for(const request of entry.metadataRequests?.values()??[])request.finish(null);
    for (const request of entry.catalogRequests?.values() ?? []) request.finish(null);
    for(const request of entry.accountRequests?.values()??[])request.finish(null);
    for (const request of entry.quotaRequests?.values() ?? []) request.finish(null);
    for(const request of entry.mcpRequests?.values()??[])request.finish(request.action==='mcp_status'?this.unavailableMcp(request.nativeId,'RUNTIME_CLOSED'):
      {status:'unknown',native_session_id:request.nativeId,server_name:request.serverName!,reason:'RUNTIME_CLOSED'});
    for(const [id,binding]of entry.mcpOAuthBindings??[]) {
      try{this.onMcpOAuthUpdate?.({conversationId:entry.key,sessionId:binding.sessionId,id},
        {status:'unknown',native_session_id:binding.nativeId,server_name:binding.serverName,reason:'RUNTIME_CLOSED'});}catch{/* Runtime cleanup must still finish. */}
    }
    entry.mcpOAuthBindings?.clear();
    this.settleControls(entry);
    entry.intentionalStop ||= confirmedStop;
    entry.host.shutdownHooks.delete(entry.shutdown);
    entry.readyReject(new Error('Resident runtime was closed.'));
    const turn = entry.active;
    entry.closing = (async () => {
      let terminated = !entry.transport;
      let abandonedAfterNodeChange = false;
      try {
        const cleanup = [...(entry.writtenFileHashes?.keys() ?? [])];
        if (entry.catalogSignalSent) cleanup.push('catalog-refresh-' + entry.lease);
        if (entry.transport && cleanup.length)
          await Promise.allSettled(cleanup.map(name => entry.transport!.remove(name)));
        const stopped = await entry.transport?.close();
        terminated = true;
        // A detached/closed SSH channel is not process-exit evidence. Only the
        // owned durable transport promises verified termination. Persist the
        // exact idle turn, never a newer admission sharing this directory.
        const record = entry.durableTurn;
        if (!turn && entry.durable && entry.transport?.verifiesStop === true && record &&
            record.conversation_id === entry.key && record.node_id === entry.node &&
            record.project_id === entry.host.config.workspace.id && record.runtime_directory === entry.directory &&
            record.session_id === entry.lastSessionId &&
            record.lease_sha256 === createHash('sha256').update(entry.lease).digest('hex'))
          this.onOwnedDurableRuntimeStopped?.(record);
        if (turn && entry.active === turn) {
          if(['claude','codex','antigravity','minimax','zcode','grok'].includes(entry.provider) && stopped?.context){
            const receipt=runtimeContextReceiptSchema.parse(stopped.context);
            if(('provider'in receipt?receipt.provider:'claude')!==entry.provider||receipt.command_id!==turn.id || receipt.lease_sha256!==createHash('sha256').update(entry.lease).digest('hex'))
              throw new CrossnodeError('NATIVE_SESSION_MISMATCH','The stopped runtime context belongs to another input.');
            this.acceptContextAnchor(turn,'turn_id'in receipt?{native_session_id:receipt.native_session_id,message_id:receipt.turn_id,prompt_sha256:receipt.prompt_sha256}:receipt,undefined,true);
            turn.collect('stdout',Buffer.from(JSON.stringify({method:'crossnode/runtimeContextRetained',params:{
              provider:entry.provider,source:'owned_terminal_prompt_anchor',receipt,
            }})+'\n'));
          }
          entry.active = undefined;
          if (confirmedStop) {
            turn.collect(
              'stdout',
              Buffer.from(
                JSON.stringify({ type: 'crossnode.exit', exit_code: 1, cancelled: true }) + '\n',
              ),
            );
            turn.resolve();
          } else
            turn.reject(
              new CrossnodeError(
                'RUNTIME_RESULT_UNCONFIRMED',
                'The resident runtime ended before its turn was confirmed.',
              ),
            );
        }
      } catch (error) {
        const recordedNodeHash = entry.durableTurn?.node_runtime_hash ?? entry.nodeBinding;
        if (
          !turn &&
          entry.node !== 'local' &&
          error instanceof CrossnodeError &&
          error.code === 'NODE_CONFIG_CHANGED' &&
          recordedNodeHash &&
          nodeRuntimeHash(this.nodes.config(entry.node)) !== recordedNodeHash
        ) {
          // An idle entry bound to a superseded node config can never confirm stop
          // through its old transport. Detach it from memory without marking the
          // remote durable record retired so rewind/delete/new-context stay unblocked
          // while persisted ownership retirement still runs on reuse.
          abandonedAfterNodeChange = true;
        } else {
          turn?.reject(new Error('Owned runtime termination could not be confirmed.'));
          if (entry.active === turn) entry.active = undefined;
          entry.host.shutdownHooks.add(entry.shutdown);
          throw error;
        }
      } finally {
        entry.stopConfirmed = terminated;
        const detached = terminated || abandonedAfterNodeChange;
        if (!detached) entry.closing = undefined;
        if (terminated && entry.node === 'local') {
          // Native supervisor termination skips the worker's finally blocks.
          // Only remove files owned by this runtime after its process tree is gone.
          const names = await fs.readdir(entry.directory).catch(() => [] as string[]);
          await Promise.allSettled(
            names
              .filter((name) =>
                /^\.runtime-gate-[a-f0-9]+\.(?:token(?:\.epoch-\d+)?|bridge\.json|mcp\.json)$/.test(
                  name,
                ),
              )
              .map((name) => fs.rm(path.join(entry.directory, name), { force: true })),
          );
        }
        if (terminated && entry.node === 'local' && entry.dshHome) await releaseDshLease(entry.dshHome, entry.lease);
        if (terminated && entry.node === 'local') {
          const filename = path.join(entry.directory, ownerFilename);
          const owner = await recoveryJson(filename).catch(() => null);
          if (owner?.lease === entry.lease && samePath(owner.directory, entry.directory))
            await fs.rm(filename, {force:true}).catch(() => {});
        }
        // A resumed worker can reuse this directory. Keep closing joinable until the old
        // gate scan and owner removal can no longer race the next bootstrap.
        if (detached && this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
        if (detached && entry.node !== 'local') this.retireSupersededControlClients(entry.node);
      }
    })();
    return entry.closing;
  }

  async closeNode(nodeId: string,options:{preserveDurableCompacts?:boolean;preserveDurableRuntimes?:boolean}={}) {
    for (const check of this.historyChecks.values()) if (check.record.node_id === nodeId) check.controller.abort();
    await Promise.allSettled([...this.freshPreparations].filter(([, item]) => item.node === nodeId && !item.claimed)
      .map(([key]) => this.discardFreshPreparation(key)));
    await this.cns.invalidate(nodeId);
    invalidateRemoteRuntimeLayout(this.nodes,nodeId);
    await this.compactJobs.closeNode(nodeId,options);
    await Promise.allSettled(
      [...this.entries.values()]
        .filter((entry) => entry.node === nodeId && !(options.preserveDurableRuntimes && entry.durable && entry.alive))
        .map((entry) => this.drop(entry)),
    );
    // A failed owned stop keeps its Entry for retryInterruptedCleanup. Its
    // transport must retain a reconnectable client after the node reconnects;
    // Nodes still prevents automatic connection while manually stopped.
    if(!options.preserveDurableRuntimes && ![...this.entries.values()].some(entry=>entry.node===nodeId))
      closeRemoteControlClients(this.nodes,nodeId);
  }
  /** Explicit continuation may retry a previously unconfirmed owned shutdown.
   * Never select a live/newer turn merely because it shares a conversation. */
  async retryInterruptedCleanup(sessionId: string): Promise<boolean | undefined> {
    const entry=[...this.entries.values()].find(item=>!item.alive && item.lastSessionId===sessionId);
    if (!entry) return undefined;
    // Legacy remote Windows closure confirms only its SSH channel. It must
    // still fall through to the ordinary recovery probe, never claim a stop.
    if (entry.node!=='local' && entry.transport?.verifiesStop!==true) return undefined;
    try { await this.drop(entry); return entry.stopConfirmed === true; } catch { return false; }
  }
  /** A deleted, idle chat no longer needs a resident CLI. Never stop an active turn. */
  async closeConversation(conversationId: string) {
    this.historyChecks.get(conversationId)?.controller.abort();
    await this.discardFreshPreparation(conversationId);
    const entry = this.entries.get(conversationId);
    if (this.admissions.has(conversationId) || entry?.active || entry?.preparing || entry?.mcpMaintenance)
      fail('BUSY', 'This conversation runtime is still executing.');
    if (entry) await this.drop(entry, true);
  }
  async close() {
    this.closed = true;
    for (const check of this.historyChecks.values()) check.controller.abort();
    await Promise.allSettled([...this.historyChecks.values()].map(c=>c.done));
    for (const entry of this.entries.values()) this.clearLocalIdleTimer(entry);
    for (const timer of this.clientLeaseHeartbeatTimers.values()) clearInterval(timer);
    this.clientLeaseHeartbeatTimers.clear();
    for (const abort of this.clientLeaseAborts) abort.abort();
    this.clientLeaseAborts.clear();
    this.clientLeaseLastPublished.clear();
    this.clientLeaseInFlight.clear();
    for (const timer of this.bundleCleanupTimers.values()) clearTimeout(timer);
    this.bundleCleanupTimers.clear();
    for (const abort of this.bundleCleanupAborts) abort.abort();
    this.bundleCleanupAborts.clear();
    this.bundleInventoryCache.clear();
    for (const item of this.freshPreparations.values()) { clearTimeout(item.timer); item.abort.abort(); }
    await Promise.allSettled([...this.freshPreparations.keys()].map(key => {
      const entry = this.entries.get(key);
      return entry ? this.drop(entry) : Promise.resolve();
    }));
    await Promise.allSettled([...this.freshPreparations.values()].map(item => item.done));
    this.freshPreparations.clear();
    await this.cns.close();
    await this.compactJobs.closeAll();
    await Promise.allSettled([...this.entries.values()].map((entry) => this.drop(entry)));
    closeRemoteControlClients(this.nodes);
  }
}

export type CnsPrepared={binding:string;version:string;controlVersion:string;layout:RemoteRuntimeLayout|undefined;bundle:{directory:string;reused:boolean};hello:RemoteControlHello|undefined;snapshot?:RuntimeBundleSnapshot;valid:()=>boolean};
export type CnsControlDiagnostic=Omit<RemoteControlDiagnostic,'method'>&{
  method:RemoteControlDiagnostic['method']|'prepare_cns'|'publish_manifest'|'retire_saved_runtime';
  node_id?:string;
  conversation_id?:string;
  session_id?:string;
  diagnostic?:RuntimeStopDiagnostic;
};
export type CnsControlTimingSummary={
  node_id:string;
  method:RemoteControlTiming['method'];
  count:number;
  failures:number;
  max_elapsed_ms:number;
  total_elapsed_ms:number;
  max_queue_ms:number;
  max_server_ms:number;
  last_outcome:RemoteControlTiming['outcome'];
  updated_at:string;
};
