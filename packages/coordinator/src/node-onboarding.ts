import * as fs from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { SFTPWrapper } from 'ssh2';
import { z } from 'zod';
import { id, fail } from '../../contracts/src/index.ts';
import { readRemoteBundleBytes, readRemoteBundleText } from '../../platform/src/protected-runtime.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import { Nodes, nodeSchema, credentialSchema, nodeCredentialBinding, shellQuote, windowsPowerShell } from './nodes.ts';
import { windowsPrivateDirectoryCommand } from './windows-private-directory.ts';
import { buildWindowsAclAndSha256Command, buildWindowsAclCommand } from './windows-acl.ts';
import type { NodeConfig } from './nodes.ts';
import { HostIdentities } from './ssh-host-identity.ts';
import {
  onboardingCommand,
  asUser,
  inspectionScript,
  parseRemoteInspection,
  remoteFile,
  ensureRemoteDirectory,
  sftpCall,
} from './onboarding-remote.ts';
import type { RemoteInspection } from './onboarding-remote.ts';
import { downloadPortableNode, resolvePortableNodeRelease } from './portable-node.ts';
import { uploadRemoteBuffer } from './onboarding-upload.ts';
import { installNodeOnServer, resolveNodeReleaseOnServer, type RemoteNodeRelease } from './remote-node-installer.ts';
import {ensureRemoteRuntimeLayout} from './remote-runtime-layout.ts';
import {cnsRuntimeInspectionScript,parseCnsRuntimeInspection} from './onboarding-cns-runtime.ts';
import {CNS_INSTALLATIONS_RELATIVE_DIRECTORY,cnsInstallationPath,cnsInstallationSchema,type CnsInstallationManifest} from './cns-installation-manifest.ts';
import { onboardingExecutionUser, executionUserScript,executionUsersScript,parseExecutionUsers,type ExecutionUser } from './onboarding-execution-user.ts';
import type {
  PortableNodePackage,
  RuntimeProgress,
  RuntimeProgressCallback,
} from './portable-node.ts';

const fingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
export const onboardingStartSchema = z
  .object({
    id,
    host_probe_id: id,
    confirmed_fingerprint: fingerprint,
    confirm_host_identity: z.boolean().default(false),
    confirm_host_key_change: z.boolean().default(false),
    name: z.string().trim().min(1).max(100).optional(),
    username: nodeSchema.shape.username,
    remote_platform: z.enum(['linux', 'windows']).optional(),
    execution_user: nodeSchema.shape.execution_user,
    choose_execution_user:z.boolean().optional(),
    private_key_file: z.string().min(1).max(4096).optional(),
    credentials: credentialSchema.default({}),
    remember_credentials: z.boolean().default(false),
    use_saved_credentials: z.boolean().default(true),
    search_directories: z.array(nodeSchema.shape.remote_root).max(8).default([]),
  })
  .strict();
export const onboardingPrepareSchema = z
  .object({
    id,
    expected_plan_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    confirm_remote_changes: z.literal(true),
    install_node: z.boolean().default(false),
  })
  .strict();
export const onboardingFinishSchema = z
  .object({
    id,
    expected_plan_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    name: z.string().trim().min(1).max(100).optional(),
    existing_node_id: id.optional(),
    expected_revision: z.number().int().positive().optional(),
    update_existing: z.boolean().default(false),
  })
  .strict();
type Start = z.infer<typeof onboardingStartSchema>;
export const onboardingSelectUserSchema=z.object({id,username:z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]{0,50}$/),create:z.boolean().default(false)}).strict();
type State =
  | 'connecting'
  | 'choosing_user'
  | 'detecting'
  | 'needs_setup'
  | 'ready'
  | 'preparing'
  | 'registered'
  | 'failed'
  | 'unknown'
  | 'cancelled';
type Installation = {
  directory: string;
  status:
    | 'compatible'
    | 'runtime_base'
    | 'different_version'
    | 'incomplete'
    | 'legacy'
    | 'unrecognized'
    | 'unsafe'
    | 'unreadable';
  installation_id: string | null;
};
type Plan = {
  action: 'reuse' | 'update_runtime' | 'install' | 'repair_side_by_side';
  directory: string;
  requires_node: boolean;
  can_install_node: boolean;
  node_install_reason: string | null;
  bundle_hash: string;
  remote_changes: string[];
};
export interface NodeOnboardingRecord {
  progress?: RuntimeProgress & {
    started_at: string;
    last_progress_at: string;
    updated_at: string;
    bytes_per_second?: number | null;
  };
  id: string;
  state: State;
  created_at: string;
  updated_at: string;
  expires_at: string;
  host: string;
  port: number;
  username: string;
  remote_platform?: 'linux' | 'windows';
  execution_user: string;
  execution_user_setup?: boolean;
  execution_users?:ExecutionUser[];
  recommended_execution_user?:string;
  can_create_execution_user?:boolean;
  host_key_sha256: string;
  trust: 'known' | 'new' | 'changed';
  name: string;
  existing_node_ids: string[];
  inspection?: RemoteInspection;
  node_version?: string | null;
  /** Verified private executable identity; independent of bridge bundle version. */
  private_node_sha256?: string;
  runtime_layout?: 'content_addressed';
  installations?: Installation[];
  searched_directories?: string[];
  plan?: Plan;
  plan_hash?: string;
  configuration?: NodeConfig;
  node_id?: string;
  already_registered?: boolean;
  credential_save?: { saved: boolean; reason?: string };
  node_package?: { version: string; sha256: string; source: string };
  reason: string | null;
  remote_changes_started: boolean;
  registration_started?: boolean;
  created_directory?: string;
  model_called: false;
  agent_authentication_checked: false;
}
type Active = {
  selectedUser?:{username:string;create:boolean};
  verifyExecutionUser?: boolean;
  runtimePreparation?: OnboardingRuntimePreparation;
  progressSavedAt?: number;
  finishing?: boolean;
  record: NodeOnboardingRecord;
  request: Omit<Start, 'credentials'>;
  credentials: z.infer<typeof credentialSchema>;
  scratch: Nodes;
  db: DatabaseSync;
  abort: AbortController;
  done: Promise<void>;
  timer: ReturnType<typeof setTimeout>;
  sftp?: SFTPWrapper;
};
type Bundle = { files: Record<string, Buffer>; hash: string };
export type OnboardingRuntimePreparation = {
  adopt: (nodeId:string,signal:AbortSignal)=>Promise<void>;
  dispose: ()=>void;
};
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const psQuote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
export const windowsInspectionCommand = () => windowsPowerShell(`$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $homePath = $HOME.Replace('\\','/');
$items=@{}; foreach ($name in @('node','claude','codex','dsh','deepseek-harness','mcode','zcode','grok')) { $entry=Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; if ($entry) { $items[$name]=$entry.Source.Replace('\\','/') } }; if (-not $items.ContainsKey('zcode')) { foreach ($cand in @('D:\\zcode\\zcode.cmd', (Join-Path $env:LOCALAPPDATA 'Programs\\ZCode\\resources\\glm\\zcode.cjs'), (Join-Path $HOME '.zcode\\runtime\\bin\\zcode.mjs'))) { if ($cand -and (Test-Path -LiteralPath $cand -PathType Leaf)) { $items['zcode']=$cand.Replace('\\','/'); break } } }; if (-not $items.ContainsKey('grok')) { foreach ($cand in @('D:\\GrokCLI\\bin\\grok.exe', (Join-Path $HOME '.grok\\bin\\grok.exe'))) { if ($cand -and (Test-Path -LiteralPath $cand -PathType Leaf)) { $items['grok']=$cand.Replace('\\','/'); break } } }
@{platform='Windows';architecture=$env:PROCESSOR_ARCHITECTURE;user=$env:USERNAME;home=$homePath;executables=$items} | ConvertTo-Json -Compress`);
export function parseWindowsInspection(output: string): RemoteInspection {
  let data: any;
  try { data = JSON.parse(output); } catch { fail('INVALID_REMOTE_INSPECTION', 'Invalid Windows inspection result.'); }
  const validPath = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z]:\/(?:[^<>:"\\|?*\x00-\x1f/]+\/)*[^<>:"\\|?*\x00-\x1f/]+$/.test(value) && !value.split('/').some(part => part === '.' || part === '..' || /[ .]$/.test(part));
  if (data?.platform !== 'Windows' || typeof data.user !== 'string' || !data.user || !validPath(data.home) || !data.executables || typeof data.executables !== 'object')
    fail('INVALID_REMOTE_INSPECTION', 'Invalid Windows inspection fields.');
  const executables: Record<string, string> = {};
  for (const name of ['node', 'claude', 'codex', 'dsh', 'deepseek-harness', 'mcode', 'zcode', 'grok']) {
    const allowedExt = name === 'mcode' ? /\.(?:exe|cmd)$/i : name === 'zcode' ? /\.(?:exe|cmd|cjs|mjs)$/i : /\.exe$/i;
    if (validPath(data.executables[name]) && allowedExt.test(data.executables[name])) executables[name] = data.executables[name];
  }
  return { platform: 'Windows', architecture: String(data.architecture ?? 'unknown'), execution_user: data.user, home: data.home, libc: '', executables };
}
export async function onboardingBundle(): Promise<Bundle> {
  const directory = new URL('../../../dist/remote/', import.meta.url),
    manifest = JSON.parse(await readRemoteBundleText('manifest.json', new URL('manifest.json', directory)));
  const files: Record<string, Buffer> = {};
  for (const item of manifest.artifacts) {
    if (!/^crossnode-[a-z-]+\.mjs$/.test(item.filename))
      fail('INVALID_CONFIG', 'Invalid remote bundle manifest.');
    const bytes = await readRemoteBundleBytes(item.filename, new URL(item.filename, directory));
    if (bytes.length > 8 * 1024 * 1024 || digest(bytes) !== item.sha256)
      fail('BUNDLE_INTEGRITY_FAILED', 'Remote runtime bundle failed validation.');
    files[item.filename] = bytes;
    const legal = await readRemoteBundleBytes(item.filename + '.LEGAL.txt', new URL(item.filename + '.LEGAL.txt', directory))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
    if (legal) {
      if (legal.length > 1048576)
        fail('BUNDLE_INTEGRITY_FAILED', 'Remote legal notice exceeded its size limit.');
      files[item.filename + '.LEGAL.txt'] = legal;
    }
  }
  if (!files['crossnode-mcp.mjs']) fail('INVALID_CONFIG', 'Remote MCP bundle is missing.');
  return {
    files,
    hash: hash(canonical(Object.entries(files).map(([name, bytes]) => [name, digest(bytes)]))),
  };
}
const markerSchema = z
  .object({
    product: z.literal('crossnode'),
    protocol: z.literal(1),
    installation_id: z.string().uuid(),
    state: z.enum(['installing', 'ready']),
    bundle_hash: z.string(),
    files: z.record(
      z.string().regex(/^crossnode-[a-z-]+\.mjs(?:\.LEGAL\.txt)?$/),
      z.string().regex(/^[a-f0-9]{64}$/),
    ),
    remote_node: nodeSchema.shape.remote_node,
    node_sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
export function privateNodeSupport(info: RemoteInspection) {
  const arch =
    info.architecture === 'x86_64' ? 'x64' : info.architecture === 'aarch64' ? 'arm64' : null;
  const libc = info.libc?.match(/^glibc (\d+)\.(\d+)/);
  if (info.platform !== 'Linux' || !arch)
    return { supported: false as const, reason: 'UNSUPPORTED_PLATFORM', architecture: arch };
  if (!libc || Number(libc[1]) < 2 || (Number(libc[1]) === 2 && Number(libc[2]) < 28))
    return { supported: false as const, reason: 'UNSUPPORTED_LIBC', architecture: arch };
  return { supported: true as const, reason: null, architecture: arch as 'x64' | 'arm64' };
}

/** Owner-only guided enrollment. Live credentials are bounded in memory; persisted DTOs are sanitized. */
export class NodeOnboarding {
  readonly identities: HostIdentities;
  readonly nodes: Nodes;
  readonly db: DatabaseSync;
  private live = new Map<string, Active>();
  private running = new Set<Promise<void>>();
  private closed = false;
  private options: {
    bundle?: () => Promise<Bundle>;
    prepareRuntime?: (options:{nodes:Nodes;nodeId:string;configuration:NodeConfig;signal:AbortSignal;layout?:'content_addressed'})=>Promise<void|OnboardingRuntimePreparation>;
    download?: (
      arch: 'x64' | 'arm64',
      signal: AbortSignal,
      onProgress?: RuntimeProgressCallback,
    ) => Promise<PortableNodePackage>;
  };
  constructor(db: DatabaseSync, nodes: Nodes, options: NodeOnboarding['options'] = {}) {
    this.db = db;
    this.nodes = nodes;
    this.options = options;
    this.identities = new HostIdentities(nodes);
    db.exec(
      'CREATE TABLE IF NOT EXISTS node_onboardings(id TEXT PRIMARY KEY,request_hash TEXT NOT NULL,record_json TEXT NOT NULL)',
    );
    for (const row of db.prepare('SELECT id,record_json FROM node_onboardings').all()) {
      const record = JSON.parse(String(row.record_json)) as NodeOnboardingRecord;
      if (!['registered', 'failed', 'cancelled', 'unknown'].includes(record.state)) {
        record.state = 'unknown';
        record.reason = 'COORDINATOR_RESTARTED';
        record.updated_at = new Date().toISOString();
        this.save(record);
      }
    }
  }
  private save(record: NodeOnboardingRecord) {
    record.updated_at = new Date().toISOString();
    this.db
      .prepare('UPDATE node_onboardings SET record_json=? WHERE id=?')
      .run(JSON.stringify(record), record.id);
  }
  private progress(live: Active, update: RuntimeProgress) {
    if (live.abort.signal.aborted) return;
    const now = Date.now(),
      stamp = new Date(now).toISOString(),
      previous = live.record.progress;
    const changed = previous?.phase !== update.phase || previous?.filename !== update.filename;
    const started = changed ? stamp : previous!.started_at;
    const advanced =
      (update.transferred_bytes ?? 0) > (changed ? 0 : (previous?.transferred_bytes ?? 0));
    // Bound unattended credentials by inactivity, not total installation length.
    // A live transfer on a slow connection must not expire mid-file.
    if (changed || advanced || (update.files_done ?? 0) > (previous?.files_done ?? 0)) {
      live.timer.refresh();
      live.record.expires_at = new Date(now + 15 * 60000).toISOString();
    }
    live.record.progress = {
      ...(!changed ? previous : {}),
      ...update,
      ...((update.files_done ?? previous?.files_done) !== undefined
        ? { files_done: update.files_done ?? previous!.files_done } : {}),
      ...((update.files_total ?? previous?.files_total) !== undefined
        ? { files_total: update.files_total ?? previous!.files_total } : {}),
      started_at: started,
      last_progress_at: changed || advanced ? stamp : previous!.last_progress_at,
      updated_at: stamp,
      bytes_per_second:
        update.transferred_bytes !== undefined && now > Date.parse(started)
          ? (update.transferred_bytes * 1000) / (now - Date.parse(started))
          : null,
    };
    if (
      changed ||
      previous?.files_done !== update.files_done ||
      now - (live.progressSavedAt ?? 0) >= 500
    ) {
      this.save(live.record);
      live.progressSavedAt = now;
    }
  }
  get(id: string) {
    const row = this.db.prepare('SELECT record_json FROM node_onboardings WHERE id=?').get(id);
    if (!row) fail('NOT_FOUND', 'Node onboarding was not found.');
    return JSON.parse(String(row.record_json)) as NodeOnboardingRecord;
  }
  private active(id: string) {
    if (this.closed) fail('BUSY', 'Node onboarding is shutting down.');
    const live = this.live.get(id);
    if (!live || live.abort.signal.aborted || Date.parse(live.record.expires_at) <= Date.now())
      fail('ONBOARDING_EXPIRED', 'Reconnect and inspect this server again.');
    return live;
  }
  private track(work: Promise<void>) {
    this.running.add(work);
    void work.then(
      () => this.running.delete(work),
      () => this.running.delete(work),
    );
    return work;
  }
  start(input: unknown) {
    if (this.closed) fail('BUSY', 'Node onboarding is shutting down.');
    const parsed = onboardingStartSchema.parse(input),
      { credentials, ...request } = parsed;
    const previous = this.db
      .prepare('SELECT request_hash FROM node_onboardings WHERE id=?')
      .get(request.id);
    const requestHash = hash(canonical(request));
    if (previous) {
      if (previous.request_hash !== requestHash)
        fail('IDEMPOTENCY_CONFLICT', 'This onboarding ID belongs to another request.');
      return this.get(request.id);
    }
    if (this.live.size >= 2) fail('BUSY', 'Finish or cancel another node onboarding first.');
    const identity = this.identities.get(request.host_probe_id);
    for (const directory of request.search_directories) {
      const candidate = nodeSchema.safeParse({ id: request.id, name: 'inspection', host: identity.host, port: identity.port,
        username: request.username, host_key_sha256: identity.fingerprint, remote_platform: request.remote_platform,
        remote_root: directory, remote_node: request.remote_platform === 'windows' ? 'C:/node.exe' : '/usr/bin/node' });
      if (!candidate.success) fail('INVALID_REQUEST', 'Invalid remote search directory.');
    }
    if (identity.revoked)
      fail('SSH_HOST_KEY_REVOKED', 'This server key is explicitly revoked in known_hosts.');
    if (identity.fingerprint !== request.confirmed_fingerprint)
      fail(
        'SSH_HOST_KEY_MISMATCH',
        'The confirmed server identity does not match this inspection.',
      );
    if (identity.trust === 'new' && !request.confirm_host_identity)
      fail('HOST_IDENTITY_CONFIRMATION_REQUIRED', 'Confirm the first connection to this server.');
    if (identity.trust === 'changed' && !request.confirm_host_key_change)
      fail(
        'HOST_KEY_CHANGE_CONFIRMATION_REQUIRED',
        'The server identity changed. Verify it before reconnecting.',
      );
    const previousNodes = this.nodes
      .list()
      .filter(
        (node) =>
          node.host.toLowerCase() === identity.host.toLowerCase() &&
          (node.remote_platform === 'windows') === (request.remote_platform === 'windows') &&
          node.port === identity.port &&
          node.username === request.username &&
          node.host_key_sha256 === identity.fingerprint,
      );
    if (previousNodes.length === 1) {
      request.execution_user ??= previousNodes[0].execution_user;
      request.name ??= previousNodes[0].name;
      if (request.use_saved_credentials && !credentials.password && !credentials.passphrase)
        request.private_key_file ??= previousNodes[0].private_key_file ?? undefined;
    }
    const chooseUser=request.choose_execution_user===true&&request.remote_platform!=='windows';
    if (!chooseUser&&request.remote_platform !== 'windows' && request.username === 'root' &&
        previousNodes.length > 1 && !request.execution_user)
      fail('EXECUTION_USER_SELECTION_REQUIRED', 'Multiple existing server identities match. Select the existing execution user before enrolling again.');
    if(!chooseUser)request.execution_user = onboardingExecutionUser(request.username, request.execution_user,
      previousNodes.length === 1 ? previousNodes[0].execution_user ?? previousNodes[0].username : undefined,
      request.remote_platform === 'windows');
    const record: NodeOnboardingRecord = {
      id: request.id,
      state: 'connecting',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 15 * 60000).toISOString(),
      host: identity.host,
      port: identity.port,
      username: request.username,
      ...(request.remote_platform === 'windows' ? { remote_platform: 'windows' as const } : {}),
      execution_user: request.execution_user ?? request.username,
      host_key_sha256: identity.fingerprint,
      trust: identity.trust,
      name: request.name ?? identity.host,
      existing_node_ids: identity.existing_node_ids,
      reason: null,
      remote_changes_started: false,
      model_called: false,
      agent_authentication_checked: false,
    };
    const db = new DatabaseSync(':memory:'),
      scratch = new Nodes(db);
    scratch.register({
      id: record.id,
      name: record.name,
      host: record.host,
      port: record.port,
      username: record.username,
      ...(request.execution_user ? { execution_user: request.execution_user } : {}),
      host_key_sha256: record.host_key_sha256,
      ...(request.private_key_file ? { private_key_file: request.private_key_file } : {}),
      ...(request.remote_platform === 'windows' ? { remote_platform: 'windows' as const, remote_root: 'C:/crossnode-onboarding', remote_node: 'C:/node.exe' } : { remote_root: '/tmp/crossnode-onboarding' }),
    });
    this.db
      .prepare('INSERT INTO node_onboardings VALUES(?,?,?)')
      .run(record.id, requestHash, JSON.stringify(record));
    const abort = new AbortController(),
      timer = setTimeout(() => this.stop(record.id, 'ONBOARDING_EXPIRED'), 15 * 60000);
    timer.unref();
    const live: Active = {
      verifyExecutionUser: request.username === 'root' && record.execution_user === 'crossnode' &&
        !previousNodes.some(node => (node.execution_user ?? node.username) === record.execution_user),
      record,
      request,
      credentials: { ...credentials },
      scratch,
      db,
      abort,
      timer,
      done: Promise.resolve(),
    };
    this.live.set(record.id, live);
    scratch.onDisconnect = () => {
      if (this.live.has(record.id) && !live.finishing)
        this.failed(
          live,
          Object.assign(new Error('Node disconnected'), { code: 'NODE_DISCONNECTED' }),
        );
    };
    live.done = this.track(this.inspect(live).catch((error) => this.failed(live, error)));
    return this.get(record.id);
  }
  private async inspect(live: Active) {
    const { record, request, scratch } = live,
      signal = live.abort.signal;
    if (
      request.use_saved_credentials &&
      !live.credentials.password &&
      !live.credentials.passphrase &&
      this.nodes.credentialVault?.available
    ) {
      const matches = this.nodes
        .list()
        .filter(
          (node) =>
            node.host.toLowerCase() === record.host.toLowerCase() &&
            (node.remote_platform === 'windows') === (request.remote_platform === 'windows') &&
            node.port === record.port &&
            node.username === record.username &&
            node.host_key_sha256 === record.host_key_sha256 &&
            (request.choose_execution_user===true&&request.execution_user===undefined||(node.execution_user ?? node.username) === record.execution_user) &&
            node.private_key_file === (request.private_key_file ?? null),
        );
      if (matches.length === 1) {
        const saved = await this.nodes.credentialVault.resolve(
          'nodes:' + matches[0].id,
          nodeCredentialBinding(this.nodes.config(matches[0].id)),
        );
        signal.throwIfAborted();
        if (saved) {
          Object.assign(live.credentials, saved);
          saved.password = undefined;
          saved.passphrase = undefined;
        }
      }
    }
    await scratch.connect(record.id, live.credentials, signal);
    if(request.choose_execution_user&&request.remote_platform!=='windows'){
      const output=await onboardingCommand(scratch,record.id,asUser(record.username,undefined,executionUsersScript),signal);
      const users=parseExecutionUsers(output,record.username);
      record.execution_users=users;
      record.can_create_execution_user=record.username==='root';
      const prior=users.find(user=>user.username===request.execution_user&&user.selectable);
      const regular=users.find(user=>user.kind==='regular'&&user.selectable);
      record.recommended_execution_user=prior?.username??regular?.username??(!users.some(user=>user.username==='crossnode')&&record.can_create_execution_user?'crossnode':users.find(user=>user.username===record.username&&user.selectable)?.username);
      record.state='choosing_user';this.save(record);return;
    }
    await this.inspectSelected(live);
  }
  selectUser(input:unknown){
    const selected=onboardingSelectUserSchema.parse(input),live=this.active(selected.id),record=live.record;
    if(live.request.choose_execution_user!==true||live.request.remote_platform==='windows'||!record.execution_users)
      fail('INVALID_STATE','Connect and read this server account list before selecting an execution user.');
    if(live.selectedUser?.username===selected.username&&live.selectedUser.create===selected.create)return this.get(selected.id);
    if(!['choosing_user','needs_setup','ready'].includes(record.state)||record.remote_changes_started||live.finishing)
      fail('BUSY','Execution user cannot change while this installation is being prepared.');
    const existing=record.execution_users.find(user=>user.username===selected.username);
    if(selected.create){
      if(record.username!=='root')fail('SCOPE_DENIED','Creating a server user requires the root SSH login.');
      if(existing||selected.username==='root')fail('EXECUTION_USER_EXISTS','Choose the existing account instead of creating it again.');
    }else if(!existing||!existing.selectable)fail(existing?.reason??'EXECUTION_USER_NOT_FOUND','Select an available account returned by this server.');
    live.runtimePreparation?.dispose();live.runtimePreparation=undefined;
    const previousSftp=live.sftp;live.sftp=undefined;previousSftp?.end();
    live.selectedUser={username:selected.username,create:selected.create};
    live.request.execution_user=selected.username;record.execution_user=selected.username;
    record.execution_user_setup=selected.create;live.verifyExecutionUser=selected.create;
    // This in-memory node owns only onboarding's SSH transport. Changing its
    // execution identity after explicit selection must not close root login.
    const scratchConfig=nodeSchema.parse({...live.scratch.config(record.id),execution_user:selected.username});
    live.db.prepare('UPDATE nodes SET config_json=? WHERE id=?').run(JSON.stringify(scratchConfig),record.id);
    for(const key of ['inspection','node_version','private_node_sha256','runtime_layout','installations','searched_directories','plan','plan_hash','configuration','progress','node_package'] as const)delete record[key];
    record.reason=null;record.state='detecting';this.save(record);
    live.done=this.track(this.inspectSelected(live).catch(error=>this.failed(live,error)));
    return this.get(record.id);
  }
  private async inspectSelected(live:Active){
    const {record,request,scratch}=live,signal=live.abort.signal;
    record.state = 'detecting';
    this.save(record);
    const windows = request.remote_platform === 'windows';
    if (windows && request.execution_user && request.execution_user.toLowerCase() !== record.username.toLowerCase())
      fail('UNSUPPORTED_PLATFORM', 'Windows remote execution must use the SSH login user.');
    if (!windows && live.verifyExecutionUser) {
      let result: string;
      try { result = await onboardingCommand(scratch, record.id,
        asUser(record.username, undefined, executionUserScript(record.execution_user)), signal); }
      catch { signal.throwIfAborted(); fail('EXECUTION_USER_UNSAFE', 'Execution user must be a non-root account with its own /home directory and no root/sudo/wheel/admin group. Choose another username; existing accounts are not changed.'); }
      record.execution_user_setup = result.trim() === 'CROSSNODE_USER_MISSING';
      if (!record.execution_user_setup && result.trim() !== 'CROSSNODE_USER_READY')
        fail('EXECUTION_USER_UNSAFE', 'Could not verify the execution user.');
    }
    if(!windows&&live.selectedUser){
      const fresh=parseExecutionUsers(await onboardingCommand(scratch,record.id,asUser(record.username,undefined,executionUsersScript),signal),record.username);
      const user=fresh.find(item=>item.username===record.execution_user);
      if(live.selectedUser.create&&user)fail('EXECUTION_USER_EXISTS','The selected new account now exists. Read the user list again before using it.');
      if(!live.selectedUser.create&&(!user||!user.selectable))fail('EXECUTION_USER_NOT_FOUND','The selected server account is no longer available.');
      const original=record.execution_users?.find(item=>item.username===user?.username);
      if(user&&(user.home!==original?.home||user.uid!==original?.uid))
        fail('EXECUTION_USER_CHANGED','The selected server account identity or home changed. Read the user list again.');
    }
    const output = await onboardingCommand(
      scratch,
      record.id,
      windows ? windowsInspectionCommand() : asUser(record.username, record.execution_user_setup ? undefined : request.execution_user, inspectionScript),
      signal,
    );
    const inspection = windows ? parseWindowsInspection(output) : parseRemoteInspection(output);
    if (record.execution_user_setup) {
      inspection.execution_user = record.execution_user;
      inspection.home = '/home/' + record.execution_user;
      inspection.executables = {};
    }
    record.inspection = inspection;
    const accountName = (value: string) => value.split('\\').pop()!.split('@')[0]!.toLowerCase();
    if (windows ? accountName(inspection.execution_user) !== accountName(record.execution_user) : inspection.execution_user !== record.execution_user)
      fail('EXECUTION_USER_MISMATCH', 'Remote inspection did not run as the requested user.');
    if (!windows && inspection.platform !== 'Linux')
      fail('UNSUPPORTED_PLATFORM', 'Automatic remote node setup currently supports Linux servers.');
    let node: string | undefined = inspection.executables.node;
    record.node_version = node ? await this.nodeVersion(live, node) : null;
    if (node && (!record.node_version || Number(record.node_version.slice(1).split('.')[0]) < 18)) {
      node = undefined;
      record.node_version = null;
    }
    const bundle = await (this.options.bundle ?? onboardingBundle)();
    live.sftp = await sftpCall<SFTPWrapper>(
      (cb) =>
        scratch.client(record.id).sftp((error, value) => {
          if (signal.aborted) {
            value?.end();
            return;
          }
          cb(error, value);
        }),
      signal,
    );
    const sftp = live.sftp;
    // The subsystem can emit an error independently of individual callbacks.
    // Keep a listener until teardown so a broken setup channel never exits the host.
    sftp.on('error', (error: Error) => {if(live.sftp===sftp)this.failed(live, error);});
    const defaults = windows ? [inspection.home + '/.crossnode'] : [
      inspection.home + '/.local/share/crossnode',
      inspection.home + '/.crossnode',
      '/opt/crossnode',
    ];
    const old = this.nodes
      .list()
      .filter(
        (n) =>
          n.host.toLowerCase() === record.host.toLowerCase() &&
          (n.remote_platform === 'windows') === windows &&
          n.port === record.port &&
          n.host_key_sha256 === record.host_key_sha256 &&
          n.username === record.username &&
          (n.execution_user ?? n.username) === record.execution_user,
      );
    const discovered: string[] = [];
    try {
      if (windows) throw Object.assign(new Error('Windows does not use Linux search directory'), { code: 2 });
      const directories = (await sftpCall(
        (cb) => sftp.readdir(inspection.home + '/.local/share', cb),
        signal,
      )) as { filename: string }[];
      for (const entry of directories.slice(0, 4096))
        if (entry.filename !== 'crossnode-cns' && /^crossnode(?:-[A-Za-z0-9_-]{1,100})?$/.test(entry.filename))
          discovered.push(inspection.home + '/.local/share/' + entry.filename);
    } catch (error) {
      signal.throwIfAborted();
      if (![2, 3].includes(Number((error as { code?: number }).code))) throw error;
    }
    const historicalConfigurations=this.historicalConfigurations(record);
    const historical=historicalConfigurations.map(config=>config.remote_root);
    const serverInstallations = windows || record.execution_user_setup ? new Map<string,CnsInstallationManifest>()
      : await this.serverInstallations(sftp,inspection,signal);
    const roots = [
      ...new Set([
        ...old.map((n) => n.remote_root),
        ...historical,
        ...serverInstallations.keys(),
        ...request.search_directories,
        ...defaults,
        ...discovered,
      ]),
    ].slice(0, 16);
    record.searched_directories = [];
    const installations: Installation[] = [];
    const checkedPrivateNodes = new Map<string, string | null>();
    for (const directory of roots) {
      record.searched_directories.push(directory);
      let attrs: { mode: number } | null;
      try {
        attrs = (await sftpCall((cb) => sftp.lstat(directory, cb), signal)) as { mode: number };
      } catch (e) {
        if (Number((e as { code?: number }).code) === 3) {
          installations.push({ directory, status: 'unreadable', installation_id: null });
          continue;
        }
        if (Number((e as { code?: number }).code) === 2) continue;
        throw e;
      }
      if ((attrs.mode & 0o170000) !== 0o040000) {
        installations.push({ directory, status: 'unsafe', installation_id: null });
        continue;
      }
      if (windows) {
        try { await onboardingCommand(scratch, record.id, buildWindowsAclCommand(directory), signal); }
        catch { signal.throwIfAborted(); installations.push({ directory, status: 'unsafe', installation_id: null }); continue; }
      }
      const serverManifest=serverInstallations.get(directory);
      if(serverManifest){
        const candidate=nodeSchema.parse({...scratch.config(record.id),remote_root:directory,
          remote_node:serverManifest.remote_node,execution_user:record.execution_user});
        const script=cnsRuntimeInspectionScript(candidate,inspection.home,serverManifest)!;
        const found=parseCnsRuntimeInspection(await onboardingCommand(scratch,record.id,
          asUser(record.username,record.execution_user,script),signal,30000,4096));
        if(found.status==='runtime_base'){
          node=candidate.remote_node;record.node_version=found.version;record.private_node_sha256=found.node_sha256;
          record.runtime_layout='content_addressed';
          record.plan={action:'update_runtime',directory,requires_node:false,can_install_node:false,
            node_install_reason:null,bundle_hash:bundle.hash,remote_changes:['prepare_existing_cns']};
          installations.push({directory,status:'runtime_base',installation_id:serverManifest.installation_id});
          break;
        }
        installations.push({directory,status:found.status==='unsafe'?'unsafe':'incomplete',installation_id:serverManifest.installation_id});
        continue;
      }
      // A crash can happen between the two marker renames. Inspect every known
      // marker, then verify actual content; an "installing" label alone says
      // nothing about whether the completed files can already be reused.
      const markers: Array<z.infer<typeof markerSchema>> = [];
      let markerPresent = false;
      let unsafeMarker = false;
      for (const suffix of ['.crossnode-runtime.json', '.crossnode-runtime.ready.json', '.crossnode-runtime.node.json', '.crossnode-runtime.installing.json']) {
        try {
          const raw = await remoteFile(sftp, directory + '/' + suffix, signal, 32768);
          if (!raw) continue;
          markerPresent = true;
          const parsed = markerSchema.safeParse(JSON.parse(raw.toString('utf8')));
          if (parsed.success) markers.push(parsed.data);
        } catch (error) {
          signal.throwIfAborted();
          if ((error as {code?: string}).code === 'UNSAFE_REMOTE_PATH') unsafeMarker = true;
          else if (!(error instanceof SyntaxError)) throw error;
          markerPresent = true;
        }
      }
      if (unsafeMarker) {
        installations.push({ directory, status: 'unsafe', installation_id: null });
        continue;
      }
      if (!markers.length) {
        if (markerPresent) {
          installations.push({ directory, status: 'incomplete', installation_id: null });
          continue;
        }
        // A CNS base uses immutable runtime-bundles below the configured root;
        // it need not have the flat installer's top-level marker. Only an exact
        // prior registration can authorize discovery of its private executable.
        const prior = [...old.map(n=>this.nodes.config(n.id)),...historicalConfigurations]
          .find(config=>config.remote_root===directory);
        if(!windows&&prior){
          const script=cnsRuntimeInspectionScript(prior,inspection.home);
          if(script){
            const found=parseCnsRuntimeInspection(await onboardingCommand(scratch,record.id,
              asUser(record.username,record.execution_user,script),signal,30000,4096));
            if(found.status==='runtime_base'){
              node=prior.remote_node;record.node_version=found.version;record.private_node_sha256=found.node_sha256;
              record.runtime_layout='content_addressed';
              record.plan={action:'update_runtime',directory,requires_node:false,can_install_node:false,
                node_install_reason:null,bundle_hash:bundle.hash,remote_changes:['prepare_existing_cns']};
              installations.push({directory,status:'runtime_base',installation_id:null});
              break;
            }
            if(found.status==='unsafe'){
              installations.push({directory,status:'unsafe',installation_id:null});continue;
            }
          }
        }
        const legacy = await remoteFile(sftp, directory + '/crossnode-mcp.mjs', signal).catch(() => null);
        installations.push({ directory, status: legacy ? 'legacy' : 'unrecognized', installation_id: null });
        continue;
      }
      let selected = markers[0]!;
      let reusable = false;
      for (const marker of markers) {
        // A valid private Node is independent of the bridge bundle version.
        // Reuse it even if a previous bridge upload was interrupted or outdated.
        let privateNode: string | undefined;
        if ([...defaults, ...old.map(n => n.remote_root), ...historical, ...request.search_directories, ...discovered]
              .some(root => marker.remote_node === root + '/node/bin/node') && marker.node_sha256) {
          const identity = marker.remote_node + ':' + marker.node_sha256;
          if (!checkedPrivateNodes.has(identity)) {
            const valid = await this.verifyRemoteDigest(live, marker.remote_node, marker.node_sha256, 160 * 1024 * 1024, 180000);
            checkedPrivateNodes.set(identity, valid ? await this.nodeVersion(live, marker.remote_node) : null);
          }
          const version = checkedPrivateNodes.get(identity);
          if (version && Number(version.slice(1).split('.')[0]) >= 18) {
            privateNode = marker.remote_node;
            if (!node) { node = privateNode; record.node_version = version; record.private_node_sha256 = marker.node_sha256; }
          }
        }
        let compatible = marker.bundle_hash === bundle.hash;
        if (compatible) for (const [name, bytes] of Object.entries(bundle.files)) {
          if (marker.files[name] !== digest(bytes) ||
              !await this.verifyRemoteDigest(live, directory + '/' + name, digest(bytes), bytes.length)) {
            compatible = false;
            break;
          }
        }
        const executable = node ?? privateNode;
        if (compatible && executable) {
          const version = await this.nodeVersion(live, executable);
          if (version && Number(version.slice(1).split('.')[0]) >= 18) {
            await onboardingCommand(scratch, record.id,
              windows ? windowsPowerShell(`& ${psQuote(executable)} --check ${psQuote(directory + '/crossnode-mcp.mjs')}; exit $LASTEXITCODE`) : asUser(record.username, request.execution_user,
                'exec ' + shellQuote(executable) + ' --check ' + shellQuote(directory + '/crossnode-mcp.mjs')),
              signal, 10000, 2048);
            node = executable;
            record.node_version = version;
            record.plan = { action: 'reuse', directory, requires_node: false,
              can_install_node: false, node_install_reason: null, bundle_hash: bundle.hash, remote_changes: [] };
            selected = marker;
            reusable = true;
            break;
          }
        }
      }
      installations.push({ directory, status: reusable ? 'compatible'
        : selected.state === 'ready' ? 'different_version' : 'incomplete', installation_id: selected.installation_id });
      if (reusable) break;
    }
    record.installations = installations;
    if (!record.plan) {
      const preferred = defaults[0],
        existing = installations.some((i) => i.directory === preferred);
      const directory = existing ? preferred + '-' + randomUUID() : preferred;
      const support = privateNodeSupport(inspection);
      record.plan = {
        action: installations.length ? 'repair_side_by_side' : 'install',
        directory,
        requires_node: !node,
        can_install_node: !node && support.supported,
        node_install_reason: !node ? support.reason : null,
        bundle_hash: bundle.hash,
        remote_changes: [
          ...(record.execution_user_setup ? ['create_private_execution_user'] : []),
          ...(!node && !windows ? ['install_private_node24'] : []),
          'create_isolated_runtime_directory',
          'upload_verified_crossnode_components',
          'verify_runtime',
        ],
      };
    }
    record.plan_hash = hash(
      canonical({
        plan: record.plan,
        host: record.host,
        port: record.port,
        fingerprint: record.host_key_sha256,
        execution_user: record.execution_user,
      }),
    );
    const plan = record.plan;
    const prior = old.length === 1 ? this.nodes.config(old[0].id) : historicalConfigurations[0]??null;
    record.configuration = nodeSchema.parse({
      id: 'node-' + randomUUID(),
      name: record.name,
      host: record.host,
      port: record.port,
      username: record.username,
      ...(windows ? { remote_platform: 'windows' } : {}),
      ...(request.execution_user ? { execution_user: request.execution_user } : {}),
      host_key_sha256: record.host_key_sha256,
      ...(request.private_key_file ? { private_key_file: request.private_key_file } : {}),
      remote_root: plan.directory,
      remote_node: node ?? plan.directory + (windows ? '/node.exe' : '/node/bin/node'),
      ...((inspection.executables.claude ?? prior?.remote_claude)
        ? { remote_claude: inspection.executables.claude ?? prior?.remote_claude }
        : {}),
      ...((inspection.executables.codex ?? prior?.remote_codex)
        ? { remote_codex: inspection.executables.codex ?? prior?.remote_codex }
        : {}),
      ...((inspection.executables.dsh ??
      inspection.executables['deepseek-harness'] ??
      prior?.remote_dsh)
        ? {
            remote_dsh:
              inspection.executables.dsh ??
              inspection.executables['deepseek-harness'] ??
              prior?.remote_dsh,
          }
        : {}),
      ...((inspection.executables.mcode ?? prior?.remote_minimax)
        ? { remote_minimax: inspection.executables.mcode ?? prior?.remote_minimax }
        : {}),
      ...((inspection.executables.zcode ?? prior?.remote_zcode)
        ? { remote_zcode: inspection.executables.zcode ?? prior?.remote_zcode }
        : {}),
      ...((inspection.executables.grok ?? prior?.remote_grok)
        ? { remote_grok: inspection.executables.grok ?? prior?.remote_grok }
        : {}),
    });
    if(plan.action==='reuse')await this.prepareRuntime(live);
    record.state = plan.action === 'reuse' ? 'ready' : 'needs_setup';
    this.save(record);
    if (!request.remember_credentials) {
      live.credentials.password = undefined;
      live.credentials.passphrase = undefined;
    }
  }
  /** Removed registrations remain search hints only; their node/session IDs are
   * never revived and every directory still passes the normal remote checks. */
  private historicalConfigurations(record:NodeOnboardingRecord):NodeConfig[] {
    const values:unknown[]=[];
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='node_revisions'").get()){
      for(const row of this.db.prepare(`SELECT config_json FROM node_revisions
        WHERE lower(json_extract(config_json,'$.host'))=lower(?) ORDER BY created_at DESC,revision DESC`).all(record.host)){
        try{values.push(JSON.parse(String(row.config_json)));}catch{/* Invalid historical rows are not candidate identities. */}
      }
    }
    for(const row of this.db.prepare(`SELECT record_json FROM node_onboardings
      WHERE lower(json_extract(record_json,'$.host'))=lower(?) AND json_extract(record_json,'$.state')='registered'
      ORDER BY rowid DESC`).all(record.host)){
      try{values.push(JSON.parse(String(row.record_json)).configuration);}catch{/* Historical summaries do not replace a verified node. */}
    }
    const found:NodeConfig[]=[],directories=new Set<string>();
    for(const value of values){const parsed=nodeSchema.safeParse(value);if(!parsed.success)continue;const config=parsed.data;
      if(config.host.toLowerCase()!==record.host.toLowerCase()||config.port!==record.port||config.username!==record.username||
        config.host_key_sha256!==record.host_key_sha256||(config.execution_user??config.username)!==record.execution_user||
        (config.remote_platform==='windows')!==(record.remote_platform==='windows')||directories.has(config.remote_root))continue;
      directories.add(config.remote_root);found.push(config);
    }
    return found;
  }
  /** The server's per-user registry is the discovery source across computers.
   * Treat records as locations to verify, never as proof of runnable code. */
  private async serverInstallations(sftp:SFTPWrapper,inspection:RemoteInspection,signal:AbortSignal){
    const directory=inspection.home+'/'+CNS_INSTALLATIONS_RELATIVE_DIRECTORY;
    const found=new Map<string,CnsInstallationManifest>();
    let entries:{filename:string}[];
    try{entries=await sftpCall(cb=>sftp.readdir(directory,cb),signal) as {filename:string}[];}
    catch(error){signal.throwIfAborted();if([2,3].includes(Number((error as {code?:number}).code)))return found;throw error;}
    for(const entry of entries.filter(item=>/^[a-f0-9]{64}\.json$/.test(item.filename)).sort((a,b)=>a.filename.localeCompare(b.filename))){
      const filename=directory+'/'+entry.filename;
      try{
        const raw=await remoteFile(sftp,filename,signal,65536);if(!raw)continue;
        const parsed=cnsInstallationSchema.safeParse(JSON.parse(raw.toString('utf8')));
        if(!parsed.success)continue;const manifest=parsed.data;
        if(manifest.home!==inspection.home||manifest.execution_user!==inspection.execution_user||cnsInstallationPath(inspection.home,manifest.root)!==filename)continue;
        found.set(manifest.root,manifest);
      }catch(error){signal.throwIfAborted();if(error instanceof SyntaxError||(error as {code?:string}).code==='UNSAFE_REMOTE_PATH'||Number((error as {code?:number}).code)===3)continue;throw error;}
    }
    return found;
  }
  private async nodeVersion(live: Active, executable: string) {
    try {
      const output = await onboardingCommand(
        live.scratch,
        live.record.id,
        live.request.remote_platform === 'windows' ? windowsPowerShell(`& ${psQuote(executable)} --version; exit $LASTEXITCODE`) : asUser(
          live.record.username,
          live.request.execution_user,
          'exec ' + shellQuote(executable) + ' --version',
        ),
        live.abort.signal,
        8000,
        2048,
      );
      return /^v\d+\.\d+\.\d+\s*$/.test(output) ? output.trim() : null;
    } catch (e) {
      live.abort.signal.throwIfAborted();
      return null;
    }
  }
  prepare(input: unknown) {
    const p = onboardingPrepareSchema.parse(input),
      record = this.get(p.id);
    if (record.plan_hash !== p.expected_plan_hash)
      fail('VERSION_CONFLICT', 'Inspect the changed installation plan before continuing.');
    if (['preparing', 'ready', 'registered', 'unknown'].includes(record.state)) return record;
    const live = this.active(p.id);
    if (record.state !== 'needs_setup')
      fail('INVALID_STATE', 'Inspect this server before preparing it.');
    if (record.plan!.requires_node && !p.install_node)
      fail(
        'NODE_RUNTIME_REQUIRED',
        'Choose private Node.js installation or provide a compatible runtime.',
      );
    if (record.plan!.requires_node && !record.plan!.can_install_node)
      fail(
        'UNSUPPORTED_NODE_INSTALLATION',
        'Automatic private Node.js installation is unavailable on this server.',
      );
    live.record.state = 'preparing';
    live.record.reason = null;
    this.save(live.record);
    live.done = this.track(this.deploy(live).catch((error) => this.failed(live, error)));
    return this.get(p.id);
  }
  /** Hash files on the authenticated server; return only the digest, not file bodies. */
  private async verifyRemoteDigest(live: Active, filename: string, expected: string,
    max: number, timeout = 15000, onProgress?: (transferred: number, total: number) => void) {
    const signal = live.abort.signal;
    const attrs = await sftpCall<{mode: number; size: number}>((cb) => live.sftp!.lstat(filename, cb), signal)
      .catch((error: {code?: number}) => { if (Number(error.code) === 2) return null; throw error; });
    if (!attrs) return false;
    if ((attrs.mode & 0o170000) !== 0o100000 || attrs.size > max) return false;
    if (live.request.remote_platform === 'windows') {
      let output: string;
      try {
        output = await onboardingCommand(
          live.scratch,
          live.record.id,
          buildWindowsAclAndSha256Command(filename),
          signal,
          timeout,
          8192,
        );
      } catch {
        signal.throwIfAborted();
        return false;
      }
      const trimmed = output.trim();
      if (trimmed !== 'CROSSNODE_SHA256_UNAVAILABLE') {
        const actual = /^([a-f0-9]{64})$/.exec(trimmed);
        onProgress?.(attrs.size, attrs.size);
        return actual?.[1] === expected;
      }
    }
    if (live.request.remote_platform !== 'windows') {
      const command = 'if command -v sha256sum >/dev/null 2>&1; then sha256sum -- ' + shellQuote(filename)
        + '; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -- ' + shellQuote(filename)
        + "; else printf 'CROSSNODE_SHA256_UNAVAILABLE\\n'; fi";
      const output = await onboardingCommand(live.scratch, live.record.id,
        asUser(live.record.username, undefined, command), signal, timeout, 8192);
      if (output.trim() !== 'CROSSNODE_SHA256_UNAVAILABLE') {
        const actual = /^([a-f0-9]{64})(?:[ \t]+[^\r\n]*)?\r?\n?$/.exec(output);
        onProgress?.(attrs.size, attrs.size);
        return actual?.[1] === expected;
      }
    }
    const actual = await remoteFile(live.sftp!, filename, signal, max, timeout, onProgress);
    return !!actual && digest(actual) === expected;
  }
  private async put(live: Active, filename: string, bytes: Buffer, mode = 0o600) {
    const sftp = live.sftp!,
      signal = live.abort.signal;
    signal.throwIfAborted();
    const counts = {
      files_done: live.record.progress?.files_done ?? 0,
      files_total: live.record.progress?.files_total,
    };
    const report = (phase: string, transferred_bytes: number, total_bytes: number) =>
      this.progress(live, { phase, filename, transferred_bytes, total_bytes, ...counts });
    report('uploading', 0, bytes.length);
    await uploadRemoteBuffer(sftp, filename, bytes, mode, signal,
      (transferred, total) => report('uploading', transferred, total));
    report('verifying_upload', 0, bytes.length);
    if (!await this.verifyRemoteDigest(live, filename, digest(bytes),
      Math.max(bytes.length, 32768), bytes.length > 8 * 1024 * 1024 ? 180000 : 15000,
      (transferred, total) => report('verifying_upload', transferred, total)))
      fail('REMOTE_CHECKSUM_MISMATCH', 'Uploaded runtime failed checksum verification.');
    const info = live.record.inspection!;
    // On Windows, verifyRemoteDigest already verified the uploaded file's private DACL.
    if (live.request.remote_platform !== 'windows') {
      await this.own(live, filename, mode, info);
    }
    this.progress(live, {
      phase: 'verifying_upload',
      filename,
      transferred_bytes: bytes.length,
      total_bytes: bytes.length,
      ...counts,
      files_done: counts.files_done + 1,
    });
  }
  private async own(live: Active, filename: string, mode: number, info: RemoteInspection) {
    if (live.request.remote_platform === 'windows') {
      await onboardingCommand(live.scratch, live.record.id, buildWindowsAclCommand(filename), live.abort.signal);
      return;
    }
    await onboardingCommand(
      live.scratch,
      live.record.id,
      'chown -- ' +
        shellQuote(info.execution_user) +
        ' ' +
        shellQuote(filename) +
        ' && chmod ' +
        mode.toString(8) +
        ' -- ' +
        shellQuote(filename),
      live.abort.signal,
    );
  }
  private async deploy(live: Active) {
    const { record } = live,
      signal = live.abort.signal,
      plan = record.plan!,
      root = plan.directory,
      sftp = live.sftp!,
      info = record.inspection!;
    const bundle = await (this.options.bundle ?? onboardingBundle)();
    if (bundle.hash !== plan.bundle_hash)
      fail('VERSION_CONFLICT', 'Local runtime changed; inspect a new installation plan.');
    if(plan.action==='update_runtime'){
      if(!this.options.prepareRuntime)fail('CNS_PREPARATION_UNAVAILABLE','The CNS preparation service is unavailable. The existing runtime has not been changed.');
      record.remote_changes_started=true;this.save(record);
      this.progress(live,{phase:'checking_runtime'});
      await this.prepareRuntime(live);
      record.state='ready';record.reason=null;
      this.progress(live,{phase:'complete'});this.save(record);
      return;
    }
    if (record.execution_user_setup) {
      record.remote_changes_started = true;
      this.save(record);
      try {
        const result = await onboardingCommand(live.scratch, record.id,
          asUser(record.username, undefined, executionUserScript(record.execution_user, true,live.selectedUser?.create===true)), signal);
        if (result.trim() !== 'CROSSNODE_USER_READY') throw new Error('Unverified user');
        const actual = parseRemoteInspection(await onboardingCommand(live.scratch, record.id,
          asUser(record.username, record.execution_user, inspectionScript), signal));
        if (actual.execution_user !== record.execution_user || actual.home !== info.home)
          throw new Error('Execution identity changed');
        record.inspection = actual;
        record.execution_user_setup = false;
        this.save(record);
      } catch { signal.throwIfAborted(); fail('EXECUTION_USER_UNSAFE', 'Could not prepare the private execution user. Existing user settings were not replaced.'); }
    }
    let portable: PortableNodePackage | undefined;
    let release: RemoteNodeRelease | undefined;
    if (plan.requires_node) {
      const support = privateNodeSupport(info);
      if (!support.supported) fail('UNSUPPORTED_NODE_INSTALLATION', 'Unsupported private runtime installation.');
      if (this.options.download) {
        // Injected providers also keep isolated tests independent of the Internet.
        portable = await this.options.download(support.architecture!, signal, p => this.progress(live, p));
        release = portable;
      } else {
        try { release = await resolvePortableNodeRelease(support.architecture!, signal, p => this.progress(live, p)); }
        catch {
          signal.throwIfAborted();
          this.progress(live, { phase: 'remote_metadata', filename: 'SHASUMS256.txt' });
          release = await resolveNodeReleaseOnServer({nodes: live.scratch, id: record.id,
            architecture: support.architecture!, username: record.username,
            executionUser: live.request.execution_user, signal});
        }
      }
      signal.throwIfAborted();
      record.node_package = { version: release.version, sha256: release.sha256, source: release.source };
      this.save(record);
    }
    const files_total = Object.keys(bundle.files).length + (release ? 2 : 0) + 2;
    this.progress(live, { phase: 'preparing_directory', files_done: 0, files_total });
    // Never merge into an occupied runtime directory, even after the preview.
    try {
      await sftpCall((cb) => sftp.lstat(root, cb), signal);
      fail(
        'REMOTE_INSTALLATION_CONFLICT',
        'The destination appeared after inspection. Inspect again.',
      );
    } catch (e) {
      if (Number((e as { code?: number }).code) !== 2) throw e;
    }
    record.remote_changes_started = true;
    record.created_directory = root;
    this.save(record);
    if (live.request.remote_platform === 'windows') {
      await sftpCall<void>((cb) => sftp.mkdir(root, { mode: 0o700 }, cb), signal);
      await onboardingCommand(live.scratch, record.id, windowsPrivateDirectoryCommand(root, { initializeExistingEmpty: true }), signal);
    } else {
      await ensureRemoteDirectory(sftp, root.slice(0, root.lastIndexOf('/')), signal, (created) =>
        this.own(live, created, 0o700, info),
      );
      await sftpCall<void>((cb) => sftp.mkdir(root, { mode: 0o700 }, cb), signal);
      await this.own(live, root, 0o700, info);
    }
    const files = Object.fromEntries(
      Object.entries(bundle.files).map(([name, bytes]) => [name, digest(bytes)]),
    );
    const node = release ? root + '/node/bin/node' : record.configuration!.remote_node;
    const marker = {
      product: 'crossnode',
      protocol: 1,
      installation_id: randomUUID(),
      state: 'installing',
      bundle_hash: bundle.hash,
      files,
      remote_node: node,
      node_sha256: portable ? digest(portable.node_bytes) : record.private_node_sha256,
    };
    await this.put(live, root + '/.crossnode-runtime.installing.json', Buffer.from(JSON.stringify(marker)));
    if (release) {
      await ensureRemoteDirectory(sftp, root + '/node/bin', signal, (created) =>
        this.own(live, created, 0o700, info),
      );
      await this.own(live, root + '/node', 0o700, info);
      await this.own(live, root + '/node/bin', 0o700, info);
      const installed = portable ? null : await installNodeOnServer({
        nodes: live.scratch, id: record.id, root, release, username: record.username,
        executionUser: live.request.execution_user, signal, progress: p => this.progress(live, p),
      });
      if (installed) {
        marker.node_sha256 = installed.node_sha256;
        this.progress(live, { phase: 'remote_verifying', filename: node,
          files_done: (record.progress?.files_done ?? 0) + 1, files_total });
      }
      else {
        if (!portable) {
          this.progress(live, { phase: 'local_fallback', filename: release.filename });
          portable = await downloadPortableNode(release.architecture, signal, p => this.progress(live, p), { release });
        }
        await this.put(live, node, portable.node_bytes, 0o700);
        marker.node_sha256 = digest(portable.node_bytes);
      }
      // Persist verified binary identity before any bridge uploads so a later
      // connection can reuse it even if those uploads were interrupted.
      await this.put(live, root + '/.crossnode-runtime.node.json', Buffer.from(JSON.stringify(marker)));
      const attrs = (await sftpCall((cb) => sftp.lstat(node, cb), signal)) as { mode: number };
      if ((attrs.mode & 0o170000) !== 0o100000)
        fail('UNSAFE_REMOTE_PATH', 'Extracted runtime is not a regular file.');
      this.progress(live, {
        phase: 'checking_runtime',
        files_done: record.progress?.files_done,
        files_total,
      });
      const version = await this.nodeVersion(live, node);
      if (version !== release.version)
        fail(
          'NODE_RUNTIME_VERIFICATION_FAILED',
          'Installed Node.js version did not match the verified package.',
        );
      record.node_version = version;
    }
    for (const [name, bytes] of Object.entries(bundle.files))
      await this.put(live, root + '/' + name, bytes);
    this.progress(live, {
      phase: 'checking_runtime',
      files_done: record.progress?.files_done,
      files_total,
    });
    const verified = await onboardingCommand(
      live.scratch,
      record.id,
      live.request.remote_platform === 'windows' ? windowsPowerShell(`& ${psQuote(node)} --input-type=module --eval ${psQuote('console.log(JSON.stringify({version:process.version,platform:process.platform,arch:process.arch}))')}; exit $LASTEXITCODE`) : asUser(
        record.username,
        live.request.execution_user,
        'exec ' +
          shellQuote(node) +
          ' --input-type=module --eval ' +
          shellQuote(
            'console.log(JSON.stringify({version:process.version,platform:process.platform,arch:process.arch}))',
          ),
      ),
      signal,
      8000,
      2048,
    );
    const check = JSON.parse(verified);
    if (check.platform !== (live.request.remote_platform === 'windows' ? 'win32' : 'linux') || Number(String(check.version).slice(1).split('.')[0]) < 18)
      fail('NODE_RUNTIME_VERIFICATION_FAILED', 'Remote Node.js failed its runtime check.');
    await onboardingCommand(
      live.scratch,
      record.id,
      live.request.remote_platform === 'windows' ? windowsPowerShell(`& ${psQuote(node)} --check ${psQuote(root + '/crossnode-mcp.mjs')}; exit $LASTEXITCODE`) : asUser(
        record.username,
        live.request.execution_user,
        'exec ' + shellQuote(node) + ' --check ' + shellQuote(root + '/crossnode-mcp.mjs'),
      ),
      signal,
      10000,
      2048,
    );
    record.configuration = { ...record.configuration!, remote_node: node };
    await this.prepareRuntime(live);
    const ready = Buffer.from(JSON.stringify({ ...marker, state: 'ready' }));
    await this.put(live, root + '/.crossnode-runtime.ready.json', ready);
    // The canonical marker is published only once, after all validation. A
    // disconnect before this rename leaves a fully verifiable staged marker.
    await sftpCall<void>((cb) => sftp.rename(root + '/.crossnode-runtime.ready.json',
      root + '/.crossnode-runtime.json', cb), signal);
    record.state = 'ready';
    record.reason = null;
    this.progress(live, { phase: 'complete', files_done: files_total, files_total });
    this.save(record);
  }
  private async prepareRuntime(live:Active,force=false){
    // Runtime preparation and immutable bundle verification must see the same
    // verified paths, rather than the temporary connection-only configuration.
    const scratchConfig=nodeSchema.parse({...live.record.configuration!,id:live.record.id});
    live.db.prepare('UPDATE nodes SET config_json=? WHERE id=?').run(JSON.stringify(scratchConfig),live.record.id);
    const options={nodes:live.scratch,nodeId:live.record.id,configuration:live.record.configuration!,signal:live.abort.signal,
      ...(live.record.runtime_layout?{layout:live.record.runtime_layout}:{})};
    await ensureRemoteRuntimeLayout({...options,force});
    const next=await this.options.prepareRuntime?.(options);
    if(live.abort.signal.aborted||this.live.get(live.record.id)!==live){
      next?.dispose();
      live.abort.signal.throwIfAborted();
      fail('CANCELLED','Node registration preparation was cancelled.');
    }
    live.runtimePreparation?.dispose();
    live.runtimePreparation=next || undefined;
  }
  async finish(input: unknown) {
    const p = onboardingFinishSchema.parse(input),
      record = this.get(p.id);
    if (record.plan_hash !== p.expected_plan_hash)
      fail('VERSION_CONFLICT', 'Confirm the current node setup plan.');
    if (record.state === 'registered') return record;
    const live = this.active(p.id);
    if (record.state !== 'ready')
      fail('INVALID_STATE', 'Complete the remote environment check first.');
    if (live.finishing) {
      await live.done;
      return this.get(p.id);
    }
    live.finishing = true;
    const work = this.completeFinish(live, record, p);
    live.done = this.track(
      work.then(
        () => {},
        () => {},
      ),
    );
    try {
      return await work;
    } catch (error) {
      if (record.registration_started) {
        record.state = 'unknown';
        record.reason = 'NODE_REGISTRATION_INTERRUPTED';
        this.save(record);
        this.release(live);
      }
      throw error;
    } finally {
      live.finishing = false;
    }
  }
  private async completeFinish(
    live: Active,
    record: NodeOnboardingRecord,
    p: z.infer<typeof onboardingFinishSchema>,
  ) {
    live.scratch.client(record.id);
    // Registration/update must not turn an unverified execution layout into
    // a ready node, even if its earlier inspection succeeded.
    try{await this.prepareRuntime(live,true);}catch(error){this.failed(live,error);throw error;}
    const config = { ...record.configuration!, name: p.name ?? record.name };
    const matches = this.nodes
      .list()
      .filter(
        (n) =>
          n.host.toLowerCase() === config.host.toLowerCase() &&
          n.port === config.port &&
          n.username === config.username &&
          (n.execution_user ?? n.username) === (config.execution_user ?? config.username),
      );
    if (matches.length > 1 && !p.existing_node_id)
      fail('NODE_SELECTION_REQUIRED', 'Choose which existing node to reuse.');
    let existing = p.existing_node_id
      ? matches.find((n) => n.id === p.existing_node_id)
      : matches[0];
    if (p.existing_node_id && !existing)
      fail('SCOPE_DENIED', 'The selected existing node has another server identity.');
    if (existing) {
      const original = this.nodes.config(existing.id);
      const next = { ...config, id: existing.id };
      const changed = [...new Set([...Object.keys(next), ...Object.keys(original)])].some(
        (k) => next[k as keyof NodeConfig] !== original[k as keyof NodeConfig],
      );
      if (changed) {
        if (!p.update_existing || p.expected_revision !== existing.revision)
          fail(
            'NODE_UPDATE_CONFIRMATION_REQUIRED',
            'Confirm updating the existing node configuration.',
          );
        const { id: _, ...fields } = next;
        this.nodes.update({
          ...fields,
          node_id: existing.id,
          expected_revision: p.expected_revision,
          confirm_identity_change: live.request.confirm_host_key_change,
        });
        record.registration_started = true;
        this.save(record);
        if (
          original.host_key_sha256 !== next.host_key_sha256 ||
          original.private_key_file !== next.private_key_file
        )
          await this.nodes.forgetCredentials(existing.id);
      }
      record.node_id = existing.id;
      record.already_registered = true;
    } else {
      this.nodes.register(config);
      record.registration_started = true;
      this.save(record);
      record.node_id = config.id;
      record.already_registered = false;
    }
    // Transfer only a just-verified CNS receipt before adopt's onConnect starts
    // background preparation. The original SSH identity is still checked above.
    if (!this.nodes.live.has(record.node_id)) {
      await live.runtimePreparation?.adopt(record.node_id,live.abort.signal);
      this.nodes.adoptFrom(record.node_id,live.scratch,record.id);
    }
    record.state = 'registered';
    record.reason = null;
    Object.assign(live.record, record);
    this.save(record);
    if (live.request.remember_credentials) {
      try {
        if (!this.nodes.credentialVault)
          fail('CREDENTIAL_STORAGE_UNAVAILABLE', 'Credential storage is unavailable.');
        await this.nodes.credentialVault.save(
          'nodes:' + record.node_id,
          nodeCredentialBinding(this.nodes.config(record.node_id)),
          live.credentials,
        );
        record.credential_save = { saved: true };
      } catch (e) {
        record.credential_save = {
          saved: false,
          reason: /^[A-Z_]+$/.test(String((e as { code?: string }).code))
            ? String((e as { code: string }).code)
            : 'CREDENTIAL_STORAGE_UNAVAILABLE',
        };
      }
    }
    this.save(record);
    this.release(live);
    return this.get(p.id);
  }
  private failed(live: Active, error: unknown) {
    if (!this.live.has(live.record.id)) return;
    const code = (error as { code?: string }).code;
    if (
      live.record.state === 'preparing' &&
      !live.record.remote_changes_started &&
      code === 'NODE_DOWNLOAD_FAILED' &&
      !live.abort.signal.aborted
    ) {
      live.record.state = 'needs_setup';
      live.record.reason = code;
      this.save(live.record);
      return;
    }
    live.record.state = live.record.remote_changes_started ? 'unknown' : 'failed';
    live.record.reason = code && /^[A-Z][A-Z0-9_]{1,80}$/.test(code) ? code : 'ONBOARDING_FAILED';
    this.save(live.record);
    this.release(live);
  }
  private release(live: Active) {
    if (this.live.get(live.record.id) !== live) return;
    this.live.delete(live.record.id);
    live.runtimePreparation?.dispose();
    live.runtimePreparation=undefined;
    live.scratch.onDisconnect = () => {};
    clearTimeout(live.timer);
    live.abort.abort();
    live.sftp?.end();
    live.scratch.close();
    live.db.close();
    live.credentials.password = undefined;
    live.credentials.passphrase = undefined;
  }
  private stop(id: string, reason: string) {
    const live = this.live.get(id);
    if (!live) return;
    if (live.finishing) {
      if (reason === 'COORDINATOR_CLOSED') return;
      fail('BUSY', 'Node registration is completing.');
    }
    live.record.state = live.record.remote_changes_started ? 'unknown' : 'cancelled';
    live.record.reason = reason;
    this.save(live.record);
    this.release(live);
  }
  cancel(id: string) {
    this.get(id);
    this.stop(id, 'CANCELLED_BY_OWNER');
    return this.get(id);
  }
  get activeCount() {
    return this.live.size;
  }
  listActive(): NodeOnboardingRecord[] {
    return [...this.live.values()].map((entry) => ({ ...entry.record }));
  }
  async close() {
    this.closed = true;
    this.identities.close();
    for (const id of this.live.keys()) this.stop(id, 'COORDINATOR_CLOSED');
    await Promise.allSettled([...this.running]);
  }
}
