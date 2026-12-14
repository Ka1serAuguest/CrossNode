import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { enableIdleCompaction } from '../../platform/src/sqlite.ts';
import type { Server } from 'node:http';
import os from 'node:os';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
  hostConfigSchema,
  invokeSchema,
  toolSchemas,
  PROTOCOL_VERSION,
  fail,
  publicError,
  CrossnodeError,
} from '../../contracts/src/index.ts';
import type { HostConfig, Grant, Mode } from '../../contracts/src/index.ts';
import type { NativeAgentSource } from '../../contracts/src/native-subagents.ts';
import {
  askUserQuestionsSchema,
  buildUserInputRequestFromAskTool,
  userInputRequestSchema,
  userAnswersSchema,
} from '../../contracts/src/user-input.ts';
import type { UserInputRequest } from '../../contracts/src/user-input.ts';
import { normalizePlanUpdatePayload } from '../../contracts/src/plan.ts';
import type { ElicitationResponse } from '../../contracts/src/elicitation.ts';
import type { RegisterElicitationCompletion } from '../../contracts/src/elicitation-completion.ts';
import { validateElicitationAnswer } from './elicitation-validation.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import { Files, decodeTextBytes, inside, type MutationAccessOptions } from './files.ts';
import {
  HostCheckouts,
  PRIMARY_CHECKOUT_ID,
  type CheckoutExecutionContext,
} from './checkouts.ts';
import { Store } from './store.ts';
import { inspectUploadFile } from './browser-upload.ts';
import type { BrowserUploadPreview, ApprovalEnvelope, ExternalWritePreviewFile, RevocationReason } from './store.ts';
import { Commands } from './commands.ts';
import { detectSandboxCapabilities, sandboxModeForGrant, type SandboxCapabilities } from './sandbox.ts';
import { canonical, hash, tokenHash } from './hash.ts';
import { acquireHostLock } from './lock.ts';
import type { HostLock } from './lock.ts';
import { gitStatus, gitDiff } from './git.ts';
import { VisualBrowser } from './visual.ts';
import { Media } from './media.ts';
import { Documents } from './documents.ts';
import { executionArguments, presentToolResult } from '../../contracts/src/tool-presentation.ts';
import {
  approvalTools,
  permissionCanUseNodeCommand,
} from '../../contracts/src/permissions.ts';
import type { ToolScope } from '../../contracts/src/tool-scope.ts';
import { resolveNodeCommand } from './node-command.ts';
import { commandShell, availableShells } from './command-shell.ts';
import { commandEffect, commandWriteConflict } from './command-conflicts.ts';
import type { CommandEffect } from './command-conflicts.ts';
import { DurableToolReceipts } from './durable-tool-receipts.ts';
import { TOOL_RESULT_TRANSPORT, TOOL_RESULT_CHUNK_BYTES, TOOL_RESULT_ENCODING } from '../../contracts/src/tool-result-transport.ts';
import { encodeReceiptChunk } from '../../contracts/src/tool-result-codec.ts';

interface SessionAuthority {
  session_id: string;
  scope_hash: string;
}

interface RunningCommandMeta {
  grant_id: string;
  checkout_id: string;
  physical_key: string;
  effect: CommandEffect;
  sandbox_contained: boolean;
}

export const INTERNAL_MEDIA_SOURCE = Symbol.for('crossnode.mediaSource');
export interface InternalMediaSourceMeta {
  filename: string;
  artifact_id?: string;
  source_path: string;
  media_kind: 'video' | 'audio' | 'document' | 'image';
  mime_type: string;
  bytes: number;
  sha256: string;
  duration_ms: number | null;
  has_audio: boolean;
  has_video: boolean;
  width?: number;
  height?: number;
}

interface MediaStageTicketEntry {
  ticket: string;
  grantId: string;
  scopeHash: string;
  filename: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  mimeType: string;
  ext: string;
  expiresAt: number;
}

export interface CompletedBackgroundCommandSummary {
  operation_id: string;
  command: string;
  status: string;
  exit_code: number | null;
  duration_ms: number;
}

interface TrackedBackgroundCommand {
  operation_id: string;
  command: string;
  startedAtMs: number;
  delivered: boolean;
  completed?: CompletedBackgroundCommandSummary;
}

interface HostInvokeContext {
  request_id: string;
  media_stage?: boolean;
  internal_discovery?: boolean;
}

const MEDIA_STAGE_TICKET_TTL_MS = 60_000;

const UNATTENDED_SWARM_APPROVAL_DENIED =
  'Unattended Swarm worker cannot request interactive user approval; report the blocker to @coordinator on the Swarm board.';

function isWorkspaceJailed(grant: Grant): boolean {
  return grant.workspace_jailed === true && grant.id !== 'local-owner';
}
function isUnattendedSwarmWorker(grant: Grant): boolean {
  return grant.swarm?.unattended === true && grant.id !== 'local-owner';
}
function canReadExternal(grant: Grant): boolean {
  if (isWorkspaceJailed(grant)) return false;
  return (
    grant.id === 'local-owner' ||
    ['ask', 'auto', 'full_access'].includes(grant.permission_mode ?? '')
  );
}
function canReadExternalMedia(grant: Grant): boolean {
  return (
    canReadExternal(grant) ||
    (Boolean(grant.swarm) && grant.permission_mode === 'full_access')
  );
}
function canWriteExternalDirectly(grant: Grant): boolean {
  if (isWorkspaceJailed(grant)) return false;
  return grant.id === 'local-owner' || grant.permission_mode === 'full_access';
}
function canRequestExternalWriteApproval(grant: Grant): boolean {
  if (isWorkspaceJailed(grant)) return false;
  return grant.permission_mode === 'ask' || grant.permission_mode === 'auto';
}

type ApprovalPreview = Pick<ApprovalEnvelope, 'approval_reason' | 'external_paths' | 'preview_files' | 'browser_upload'>;

export interface BrowserUploadSessionGrant {
  scope_key: string;
  origin: string;
  allowed_dirs: string[];
  granted_at: string;
}

function loopbackOrigin(origin: string) {
  if (!URL.canParse(origin)) return false;
  const host = new URL(origin).hostname;
  return host === 'localhost' || host === '[::1]' || /^127(\.\d+){3}$/.test(host);
}

export class Host {
  browserTargetInfo?: (browserId: string) => { url: string; origin: string; navigation_mode: string; title?: string } | null;
  onBrowserUploadPending?: (grant: Grant, browserId: string) => void;
  browserUploadScopeKey?: (grant: Grant) => string | null;
  private uploadGrants = new Map<string, BrowserUploadSessionGrant>();

  grantBrowserUploadSession(scopeKey: string, origin: string, dirs: string[]): BrowserUploadSessionGrant {
    const key = JSON.stringify([scopeKey, origin]);
    const allowed = [...(this.uploadGrants.get(key)?.allowed_dirs ?? [])];
    for (const dir of dirs) {
      const resolved = path.resolve(dir);
      if (!allowed.some(existing => path.relative(existing, resolved) === '')) allowed.push(resolved);
    }
    const grant = { scope_key: scopeKey, origin, allowed_dirs: allowed, granted_at: new Date().toISOString() };
    this.uploadGrants.set(key, grant);
    return structuredClone(grant);
  }

  listBrowserUploadSessionGrants(scopeKey?: string): BrowserUploadSessionGrant[] {
    return structuredClone([...this.uploadGrants.values()].filter(g => scopeKey === undefined || g.scope_key === scopeKey));
  }

  clearBrowserUploadSessionGrants(scopeKey?: string, origin?: string) {
    let cleared = 0;
    for (const [key, g] of this.uploadGrants) {
      if ((scopeKey === undefined || g.scope_key === scopeKey) && (origin === undefined || g.origin === origin)) {
        this.uploadGrants.delete(key);
        cleared++;
      }
    }
    return { cleared };
  }

  matchesBrowserUploadSessionGrant(scopeKey: string, origin: string, paths: string[]) {
    const grant = this.uploadGrants.get(JSON.stringify([scopeKey, origin]));
    return Boolean(grant && paths.length && paths.every(file =>
      grant.allowed_dirs.some(dir => inside(dir, path.dirname(file)))));
  }

  private async browserUploadPolicy(ctx: CheckoutExecutionContext, args: Record<string, unknown>, approved?: string) {
    const grant = ctx.grant;
    const steps = (Array.isArray(args.steps) ? args.steps : [args]).filter(step =>
      (step.action === 'upload' || step.action === 'drop_files') && step.paths?.length);
    if (!steps.length) return;
    if (!grant.modes.includes('read')) fail('SCOPE_DENIED', 'Browser uploads require read access.');
    const unique = new Map<string, BrowserUploadPreview['files'][number]>();
    for (const step of steps) {
      for (const raw of step.paths) {
        const file = await inspectUploadFile(ctx.files, raw, [this.config.state_dir],
          isWorkspaceJailed(grant) ? undefined : 'preview').catch(error => {
            if (error instanceof CrossnodeError && error.code === 'PATH_UNSUPPORTED')
              fail('SCOPE_DENIED', 'Linked and special files cannot be uploaded.');
            throw error;
          });
        unique.set(file.path, file);
      }
    }
    const files = [...unique.values()];
    const external = files.filter(f => f.external).map(f => f.path);
    const id = String(args.browser_id);
    const target = this.browserTargetInfo?.(id);
    const origin = target?.origin || 'unknown';
    const preview: BrowserUploadPreview = {
      browser_id: id, target_url: target?.url ?? '', target_origin: origin,
      action: steps[0].action, upload_mode: steps[0].upload_mode ?? (steps[0].action === 'drop_files' ? 'drop' : 'auto'), files,
    };
    const scope = this.browserUploadScopeKey?.(grant) ?? grant.session_id;
    const gated = external.length > 0 || (target?.navigation_mode === 'public_web' && !loopbackOrigin(origin) &&
      (grant.permission_mode === 'ask' || grant.approval_tools?.includes('browser_upload')));
    // For workspace uploads check the containing directory of each actual file.
    const covered = () => origin !== 'unknown' && this.matchesBrowserUploadSessionGrant(scope, origin,
      external.length ? external : files.map(f => f.path));
    if (approved) {
      const envelope = this.store.approvalEnvelope(approved);
      const saved = envelope?.browser_upload;
      if (envelope?.approval_reason !== 'browser_upload' || !saved || saved.browser_id !== id ||
          saved.target_origin !== origin || canonical(saved.files) !== canonical(files) ||
          canonical(envelope.external_paths) !== canonical(external))
        fail('SCOPE_DENIED', 'Upload files or destination changed since review. Request a new upload.');
    }
    const needsGrant = grant.id !== 'local-owner' && !approved && gated;
    return {
      requireApproval: Boolean(needsGrant && !covered()),
      extra: { approval_reason: 'browser_upload' as const, external_paths: external, browser_upload: preview },
      approvedUploadPaths: new Set(external),
      assertCurrent: () => {
        if ((this.browserTargetInfo?.(id)?.origin || 'unknown') !== origin || (needsGrant && !covered()))
          fail('SCOPE_DENIED', 'Upload destination or authorization changed. Request a new upload.');
      },
    };
  }

  private readonly recentSwarmReads: Array<{
    grant_id: string; path: string; sha256: string; start_line?: number; end_line?: number;
  }> = [];

  swarmReads(grants: ReadonlySet<string>) {
    return this.recentSwarmReads.filter(read => grants.has(read.grant_id)).slice(-64)
      .map(({ grant_id: _grant, ...receipt }) => receipt);
  }

  config: HostConfig;
  files: Files;
  checkouts: HostCheckouts;
  store: Store;
  commands: Commands;
  sandboxCapabilities: SandboxCapabilities;
  visual = new VisualBrowser();
  media: Media;
  documents = new Documents();
  /** Partitioned per-physical-checkout active mutation lock (replaces project-wide boolean). */
  private checkoutBusy = new Map<string, string>();
  get busy(): boolean {
    return this.checkoutBusy.size > 0;
  }
  set busy(value: boolean) {
    if (!value) this.checkoutBusy.clear();
  }
  isCheckoutBusy(checkoutId = PRIMARY_CHECKOUT_ID): boolean {
    const record = this.checkouts.getOptional(checkoutId);
    if (!record) return false;
    return this.checkoutBusy.has(record.physical_key);
  }
  runningCommandActivity(grantId: string) {
    let count = 0, lastOutputMs = 0;
    for (const [id, command] of this.commands.running) {
      if (this.runningCommandEffects.get(id)?.grant_id !== grantId) continue;
      count++;
      lastOutputMs = Math.max(lastOutputMs, command.lastOutputMs ?? 0);
    }
    return { count, lastOutputMs };
  }
  runningCommandsForCheckout(checkoutId = PRIMARY_CHECKOUT_ID): number {
    const record = this.checkouts.getOptional(checkoutId);
    if (!record) return 0;
    let count = 0;
    for (const opId of this.commands.running.keys()) {
      const meta = this.runningCommandEffects.get(opId);
      if (!meta || meta.physical_key === record.physical_key) count++;
    }
    return count;
  }
  server?: Server;
  lock: HostLock;
  closed = false;
  private closeTask?: Promise<void>;
  maintenance = false;
  shutdownHooks = new Set<() => Promise<void>>();
  /** Trusted application admission gate; rejected before durable tool acceptance. */
  beginOwnerOperation?: () => (() => void);
  private sessionAuthorities = new Map<string, SessionAuthority>();
  private sessionCheckoutLeaseEpochs = new Map<string, number>();
  private sessionProducedArtifacts = new Map<string, Set<string>>();
  private runningCommandEffects = new Map<string, RunningCommandMeta>();
  private mediaStageTickets = new Map<string, MediaStageTicketEntry>();
  private backgroundCommandsByGrant = new Map<string, Map<string, TrackedBackgroundCommand>>();
  private waitInterrupts = new Set<() => void>();
  private toolTransportReceipts: DurableToolReceipts;
  scopedResourceTool?: (
    grant: Grant,
    tool: string,
    args: Record<string, unknown>,
    beforeAction?: () => void,
    options?: { approvedUploadPaths?: ReadonlySet<string> },
  ) => Promise<unknown>;
  scopedBrowserInfo?: (grant: Grant) => unknown[];
  /** Coordinator-owned conversation/branch policy; applies only to evidence reads. */
  canReadHistoricalOperation?: (grant: Grant, operationId: string) => boolean;
  /** Optional UI observer. Consumers must project/sanitize arguments before storing them. */
  onToolReceipt?: (
    grant: Grant,
    tool: string,
    args: Record<string, unknown>,
    result: unknown,
    context: { request_id: string; source?: NativeAgentSource },
  ) => void | Promise<void>;
  /** Coordinator-owned policy; extensions can never authorize themselves. */
  scopedResourcePolicy?: (
    grant: Grant,
    tool: string,
    args: Record<string, unknown>,
  ) => { policy_hash: string; require_approval: boolean };
  /** Exact Owner-approved operation only; never exposed as an Agent capability. */
  approvalResourcePolicy?: Host['scopedResourcePolicy'];
  approvalResourceTool?: Host['scopedResourceTool'];
  /** Task coordination is separately authorized from project tool modes. */
  scopedTeamTool?: (grant: Grant, tool: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Swarm collaboration is separately authorized from project tool modes. */
  scopedSwarmTool?: (grant: Grant, tool: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Read-only busy-worker Swarm board hint (never advances delivered_seq). */
  scopedSwarmHint?: (
    grant: Grant,
  ) => { unread_count: number; has_urgent: boolean; hint: string } | null;
  /** Coordinator-supplied provider identity for interactive user-question attribution. */
  scopedSessionProvider?: (grant: Grant) => UserInputRequest['provider'] | null;
  /** Coordinator-provided capability hints used by MCP bridges to hide inapplicable tools. */
  scopedToolProfile?: (
    grant: Grant,
  ) => Partial<
    Pick<
      ToolScope,
      | 'team_role'
      | 'is_call_sidecar'
      | 'has_calls'
      | 'has_mcp_extensions'
      | 'swarm_role'
      | 'swarm_depth'
      | 'swarm_auto_bootstrap'
      | 'browser_enabled'
      | 'has_open_browser_tabs'
      | 'memory_enabled'
    >
  >;
  extensionSnapshotHash?: (sessionId: string) => string | undefined;

  toolScope(grant: Grant): ToolScope {
    const profile = this.scopedToolProfile?.(grant) ?? {};
    return {
      version: 1 as const,
      permission_mode: grant.permission_mode ?? null,
      modes: [...grant.modes],
      command_execution_available: permissionCanUseNodeCommand(grant),
      has_command_profiles: grant.command_profiles.length > 0,
      team_role: profile.team_role ?? ('none' as const),
      is_call_sidecar: profile.is_call_sidecar ?? false,
      has_calls: profile.has_calls ?? false,
      has_mcp_extensions: profile.has_mcp_extensions ?? false,
      has_visual_origins: grant.visual_origins.length > 0,
      has_artifacts:
        (grant.artifact_ids?.length ?? 0) > 0 ||
        (this.sessionProducedArtifacts.get(grant.id)?.size ?? 0) > 0,
      swarm_role: profile.swarm_role ?? grant.swarm?.role ?? ('none' as const),
      swarm_depth:
        profile.swarm_depth !== undefined
          ? profile.swarm_depth
          : (grant.swarm?.depth ?? null),
      ...(profile.swarm_auto_bootstrap !== undefined
        ? { swarm_auto_bootstrap: profile.swarm_auto_bootstrap }
        : {}),
      ...(profile.browser_enabled !== undefined ? { browser_enabled: profile.browser_enabled } : {}),
      ...(profile.has_open_browser_tabs !== undefined ? { has_open_browser_tabs: profile.has_open_browser_tabs } : {}),
      memory_enabled: profile.memory_enabled ?? true,
    };
  }

  catalogVersionHash(grantId: string, mode: string | undefined, disableTools: boolean) {
    const grant = this.config.grants.find(g => g.id === grantId);
    if (!grant || !this.scopedToolProfile || !this.extensionSnapshotHash) return;
    const snapshot = this.extensionSnapshotHash(grant.session_id);
    if (!snapshot) return;
    return hash(canonical({
      workspace: grant.workspace_id, checkout: grant.checkout?.id ?? 'primary',
      tool_scope: this.toolScope(grant), snapshot_hash: snapshot, mode: mode ?? 'default', disableTools,
    }));
  }

  /** Coordinator-provided display name for the open project, reflected in workspace_info. */
  projectName?: () => string | null;
  resolvedProjectName(): string {
    const provided = this.projectName?.()?.trim();
    if (provided) return provided;
    return path.basename(this.config.workspace.root) || this.config.workspace.id;
  }
  private constructor(
    config: HostConfig,
    files: Files,
    checkouts: HostCheckouts,
    store: Store,
    lock: HostLock,
  ) {
    this.config = config;
    this.files = files;
    this.files.setPolicy({ allowProjectEnvFiles: () => Boolean(this.config.allow_project_env_files) });
    this.checkouts = checkouts;
    this.store = store;
    this.toolTransportReceipts = new DurableToolReceipts(store.db);
    this.lock = lock;
    this.commands = new Commands(store, config.node_id, config.command_slots);
    this.sandboxCapabilities = detectSandboxCapabilities();
    this.media = new Media(files);
    void lock.lost?.then(() => this.close());
  }
  static async open(input: unknown) {
    const config = hostConfigSchema.parse(input);
    if (!path.isAbsolute(config.state_dir))
      fail('INVALID_CONFIG', 'State directory must be absolute.');
    const files = await Files.open(config.workspace.root, {
      allowProjectEnvFiles: () => Boolean(config.allow_project_env_files),
    });
    if (
      inside(files.root, path.resolve(config.state_dir)) ||
      inside(path.resolve(config.state_dir), files.root)
    )
      fail('INVALID_CONFIG', 'State and workspace must be separate, non-overlapping directories.');
    const state = await fs.lstat(config.state_dir);
    if (
      !state.isDirectory() ||
      state.isSymbolicLink() ||
      path.relative(path.resolve(config.state_dir), await fs.realpath(config.state_dir)) !== ''
    )
      fail('INVALID_CONFIG', 'State directory must be a real directory.');
    const grantIds = new Set<string>(),
      tokens = new Set<string>(),
      profiles = new Set<string>();
    for (const profile of config.command_profiles) {
      if (profiles.has(profile.id) || !path.isAbsolute(profile.executable))
        fail('INVALID_CONFIG', 'Command profiles need unique IDs and absolute executables.');
      profiles.add(profile.id);
    }
    for (const grant of config.grants) {
      if (
        grant.id === 'local-owner' ||
        grant.workspace_id !== config.workspace.id ||
        grantIds.has(grant.id) ||
        tokens.has(grant.token_hash) ||
        grant.command_profiles.some((id) => !profiles.has(id))
      )
        fail('INVALID_CONFIG', 'Invalid grant binding or duplicate identity.');
      grantIds.add(grant.id);
      tokens.add(grant.token_hash);
    }
    const lock = await acquireHostLock(config.state_dir);
    let store: Store | undefined;
    try {
      store = new Store(path.join(config.state_dir, 'operations.sqlite'));
      store.transaction(() => {
        const existing = new Map<string, string>();
        for (const row of store!.db.prepare('SELECT key, value FROM metadata').all()) {
          existing.set(String(row.key), String(row.value));
        }
        const bindFast = (key: string, value: string) => {
          const current = existing.get(key);
          if (current !== undefined) {
            if (current !== value)
              fail('SCOPE_DENIED', 'State database belongs to a different workspace or node.');
            return;
          }
          store!.db
            .prepare('INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)')
            .run(key, value);
          existing.set(key, value);
        };
        bindFast('schema', '1');
        bindFast('workspace', config.workspace.id);
        bindFast('node', config.node_id);
        bindFast('root', files.rootIdentity);
        bindFast('path', files.root);
        // A process-owned credential cannot survive a Host restart. Retained
        // terminal records stay terminal; reopening must not rewrite completed
        // sessions as lost. Legacy rolling leases use the same crash rule.
        for (const [key, value] of existing) {
          if (!key.startsWith('session-authority:') && !key.startsWith('session-lease:')) continue;
          if (!store!.revoked(value)) store!.revoke(value, 'session_lost');
        }
        for (const grant of config.grants) {
          // Historical revoked grants (including legacy worktree grants whose
          // runtime lease_epoch drifted before pruneRevokedGrants ran) can
          // never authenticate again; skip re-binding them so Host.open()
          // succeeds and Coordinator can prune them cleanly.
          if (store!.revoked(grant.id)) continue;
          if (grant.checkout) {
            bindFast(
              'grant-v2:' + grant.id,
              hash(
                canonical({
                  token_hash: grant.token_hash,
                  workspace_id: grant.workspace_id,
                  session_id: grant.session_id,
                  checkout: grant.checkout,
                }),
              ),
            );
          } else {
            bindFast(
              'grant:' + grant.id,
              hash(
                canonical({
                  token_hash: grant.token_hash,
                  workspace_id: grant.workspace_id,
                  session_id: grant.session_id,
                }),
              ),
            );
          }
        }
      });
      store.recover();
      const checkouts = new HostCheckouts(store.db, config.workspace.id, config.state_dir, files);
      await checkouts.ensurePrimary();
      const host = new Host(config, files, checkouts, store, lock);
      host.shutdownHooks.add(enableIdleCompaction(store.db, () =>
        !host.closed && !host.maintenance && !host.busy && !host.commands.running.size && !host.sessionAuthorities.size,
      ));
      return host;
    } catch (error) {
      store?.close();
      await lock.close();
      throw error;
    }
  }
  private grantByTokenHash = new Map<string, Grant>();
  private indexedGrantsRef: Grant[] | null = null;
  private indexedGrantsLength = -1;
  private grantTokenIndex(): Map<string, Grant> {
    const grants = this.config.grants;
    if (grants !== this.indexedGrantsRef || grants.length !== this.indexedGrantsLength) {
      const next = new Map<string, Grant>();
      for (const item of grants) {
        if (!next.has(item.token_hash)) next.set(item.token_hash, item);
      }
      this.grantByTokenHash = next;
      this.indexedGrantsRef = grants;
      this.indexedGrantsLength = grants.length;
    }
    return this.grantByTokenHash;
  }
  authenticate(token: string): Grant {
    if (this.closed) fail('STATE_UNKNOWN', 'Host is closed.');
    const hashed = tokenHash(token);
    const actual = Buffer.from(hashed, 'hex');
    const candidate = this.grantTokenIndex().get(hashed);
    const expected = candidate ? Buffer.from(candidate.token_hash, 'hex') : null;
    const grant =
      candidate && expected && expected.length === actual.length && timingSafeEqual(actual, expected)
        ? candidate
        : undefined;
    if (!grant || token.length < 32)
      fail('AUTH_REQUIRED', 'A valid session capability is required.');
    if (this.store.revoked(grant.id)) fail('GRANT_REVOKED', 'Session capability was revoked.');
    this.checkGrantLifetime(grant);
    return grant;
  }
  private grantWithBoundCheckoutLease(grant: Grant): Grant {
    const leaseEpoch = this.sessionCheckoutLeaseEpochs.get(grant.id);
    if (leaseEpoch === undefined || !grant.checkout || grant.checkout.lease_epoch === leaseEpoch) {
      return grant;
    }
    return {
      ...grant,
      checkout: {
        ...grant.checkout,
        lease_epoch: leaseEpoch,
      },
    };
  }
  private leaseScope(grant: Grant) {
    // Freeze the complete granted policy and its command definitions. Legacy v1
    // grants keep their exact byte-identical fingerprint; v2 checkout grants bind checkout truth.
    const effectiveGrant = this.grantWithBoundCheckoutLease(grant);
    const base = {
      grant: effectiveGrant,
      node_id: this.config.node_id,
      workspace: this.config.workspace,
      profiles: effectiveGrant.command_profiles.map(
        (id) => this.config.command_profiles.find((p) => p.id === id) ?? null,
      ),
    };
    if (!effectiveGrant.checkout) return hash(canonical(base));
    return hash(
      canonical({
        ...base,
        checkout_resolved: this.checkouts.bindingSnapshot(effectiveGrant.checkout.id),
      }),
    );
  }
  private requireSessionAuthority(grant: Grant, sessionId: string) {
    if (this.closed) fail('STATE_UNKNOWN', 'Host is closed.');
    if (this.store.revoked(grant.id)) fail('GRANT_REVOKED', 'Session capability was revoked.');
    const authority = this.sessionAuthorities.get(grant.id);
    if (!authority) fail('STATE_UNKNOWN', 'No owned session authority exists.');
    if (authority.session_id !== sessionId || grant.session_id !== sessionId)
      fail('SCOPE_DENIED', 'Session authority ownership does not match.');
    if (authority.scope_hash !== this.leaseScope(grant))
      fail('SCOPE_DENIED', 'The granted scope changed after session ownership began.');
    return authority;
  }
  private checkGrantLifetime(grant: Grant) {
    if (this.sessionAuthorities.has(grant.id)) this.requireSessionAuthority(grant, grant.session_id);
    else if (Date.parse(grant.expires_at) <= Date.now())
      fail('GRANT_EXPIRED', 'Session capability expired.');
  }
  /** Trusted Coordinator admission only: bind a currently valid credential to
   * this Host's ownership of one execution. No wall-clock renewal is involved. */
  startSessionAuthority(grantId: string, sessionId: string): void {
    if (this.closed) fail('STATE_UNKNOWN', 'Host is closed.');
    const grant = this.config.grants.find((g) => g.id === grantId);
    if (!grant || grant.session_id !== sessionId)
      fail('SCOPE_DENIED', 'Session authority requires its own grant.');
    if (this.store.revoked(grantId)) fail('GRANT_REVOKED', 'Session capability was revoked.');
    if (this.sessionAuthorities.has(grantId)) {
      this.requireSessionAuthority(grant, sessionId);
      return;
    }
    if (Date.parse(grant.expires_at) <= Date.now())
      fail('GRANT_EXPIRED', 'An expired capability cannot acquire execution ownership.');
    // Persist before activating: a crash anywhere after this point makes the
    // original credential inactive on the next Host, without replaying work.
    this.store.bind('session-authority:' + grantId, grantId);
    this.sessionAuthorities.set(grantId, {session_id:sessionId,scope_hash:this.leaseScope(grant)});
    this.store.event('local-owner', null, 'grant.session_authority_started', {grant_id:grantId,session_id:sessionId});
  }
  /** Trusted Coordinator admission only: bind an exclusive checkout write-lease
   * epoch to an active session without mutating `config.grants` (preserving
   * immutable `grant-v2:*` metadata hashes across restarts) and re-anchor the
   * session authority scope hash atomically. */
  bindSessionCheckoutLeaseEpoch(grantId: string, sessionId: string, leaseEpoch: number): void {
    if (this.closed) fail('STATE_UNKNOWN', 'Host is closed.');
    if (!Number.isInteger(leaseEpoch) || leaseEpoch < 1)
      fail('INVALID_REQUEST', 'Checkout lease epoch must be a positive integer.');
    const grant = this.config.grants.find((g) => g.id === grantId);
    if (!grant || grant.session_id !== sessionId)
      fail('SCOPE_DENIED', 'Session authority requires its own grant.');
    if (this.store.revoked(grantId)) fail('GRANT_REVOKED', 'Session capability was revoked.');
    if (!grant.checkout)
      fail('SCOPE_DENIED', 'Checkout lease epoch requires a checkout-bound grant.');
    const hasAuthority = this.sessionAuthorities.has(grantId);
    if (hasAuthority) this.requireSessionAuthority(grant, sessionId);
    else if (Date.parse(grant.expires_at) <= Date.now())
      fail('GRANT_EXPIRED', 'An expired capability cannot bind a checkout write lease.');
    const existingEpoch =
      this.sessionCheckoutLeaseEpochs.get(grantId) ?? grant.checkout.lease_epoch;
    if (existingEpoch !== undefined && existingEpoch !== leaseEpoch) {
      fail('SCOPE_DENIED', 'Checkout write lease epoch is already bound to a different epoch.');
    }
    const record = this.checkouts.getOptional(grant.checkout.id);
    if (record) {
      if (record.generation !== grant.checkout.generation)
        fail('CHECKOUT_MOVED', 'Checkout generation changed since authorization was issued.');
      if (record.root_fs_id !== grant.checkout.root_identity)
        fail('CHECKOUT_MOVED', 'Checkout physical directory identity changed since authorization.');
      const highest = this.checkouts.highestLeaseEpoch(record.physical_key);
      if (leaseEpoch < highest)
        fail('LEASE_FENCED', 'Checkout write lease has been superseded by a newer epoch.');
      this.checkouts.recordLeaseEpoch(record.physical_key, leaseEpoch);
    }
    if (existingEpoch === leaseEpoch) return;
    this.sessionCheckoutLeaseEpochs.set(grantId, leaseEpoch);
    if (hasAuthority) {
      this.sessionAuthorities.set(grantId, {
        session_id: sessionId,
        scope_hash: this.leaseScope(grant),
      });
    }
  }
  /** Checks whether `artifactId` was granted initially or produced by this live session. */
  grantHasArtifact(grant: Pick<Grant, 'id' | 'artifact_ids'>, artifactId: string): boolean {
    return (
      (grant.artifact_ids?.includes(artifactId) ?? false) ||
      (this.sessionProducedArtifacts.get(grant.id)?.has(artifactId) ?? false)
    );
  }
  /** Authorizes a session-produced artifact (e.g. a browser screenshot) in memory
   * without mutating `config.grants`, preserving immutable `leaseScope` and `grant-v2:*` hashes. */
  authorizeSessionProducedArtifact(grantId: string, sessionId: string, artifactId: string): void {
    if (this.closed) fail('STATE_UNKNOWN', 'Host is closed.');
    const grant = this.config.grants.find((g) => g.id === grantId);
    if (!grant || grant.session_id !== sessionId)
      fail('SCOPE_DENIED', 'Session artifact authorization requires its own grant.');
    if (this.store.revoked(grantId)) fail('GRANT_REVOKED', 'Session capability was revoked.');
    let set = this.sessionProducedArtifacts.get(grantId);
    if (!set) {
      set = new Set<string>();
      this.sessionProducedArtifacts.set(grantId, set);
    }
    set.add(artifactId);
  }
  /** Shared by workspace_info and a turn's immutable tool discovery hint.
   * Informational only. Every call still passes the current grant checks. */
  toolScopeForGrant(grant: Grant): ToolScope {
    return this.toolScope(grant);
  }

  assertSessionAuthority(grantId: string, sessionId: string): void {
    if (this.closed) fail('STATE_UNKNOWN', 'Host is closed.');
    const grant = this.config.grants.find((g) => g.id === grantId);
    if (!grant) fail('SCOPE_DENIED', 'Session authority grant was removed.');
    this.requireSessionAuthority(grant, sessionId);
  }
  endSessionAuthority(grantId: string, sessionId: string, reason: RevocationReason = 'session_finished'): void {
    const authority=this.sessionAuthorities.get(grantId),grant=this.config.grants.find(g=>g.id===grantId);
    if((authority&&authority.session_id!==sessionId)||(grant&&grant.session_id!==sessionId)||(!authority&&!grant))
      fail('SCOPE_DENIED','Session authority ownership does not match.');
    this.sessionAuthorities.delete(grantId);
    this.sessionCheckoutLeaseEpochs.delete(grantId);
    this.sessionProducedArtifacts.delete(grantId);
    this.purgeGrantTransientState(grantId);
    // Multiple finally/stop paths may finish the same execution. Preserve its
    // recorded terminal reason instead of replacing cancellation with completion.
    if(!this.closed&&!this.store.revoked(grantId))this.store.revoke(grantId,reason);
  }
  /** Compatibility for internal callers compiled against the former lease API. */
  startSessionLease(grantId:string,sessionId:string):void { this.startSessionAuthority(grantId,sessionId); }
  refreshSessionLease(grantId:string,sessionId:string):void { this.assertSessionAuthority(grantId,sessionId); }
  endSessionLease(grantId:string,sessionId:string,reason:RevocationReason='session_finished'):void { this.endSessionAuthority(grantId,sessionId,reason); }
  async revokeGrant(grantId: string, reason: RevocationReason = 'owner_revoked'): Promise<void> {
    this.purgeGrantTransientState(grantId);
    this.store.revoke(grantId, reason);
    if (['session_finished', 'session_lost', 'host_closed'].includes(reason)) return;
    const owned = [...this.commands.running.keys()].filter(
      (id) => this.store.localGet(id).grant_id === grantId,
    );
    await Promise.all(owned.map((id) => this.commands.cancel(id)));
  }
  grantLifetime(grantId: string): {
    expires_at: string | null;
    original_expires_at: string;
    session_managed: boolean;
    lifetime_kind: 'session' | 'fixed';
  } {
    const grant=this.config.grants.find(g=>g.id===grantId);
    if(!grant)fail('NOT_FOUND','Grant not found.');
    const managed=this.sessionAuthorities.has(grantId);
    const lifecycle=managed||!!this.store.db.prepare("SELECT 1 FROM metadata WHERE key=? OR key=?").get('session-authority:'+grantId,'session-lease:'+grantId);
    return{expires_at:lifecycle?null:grant.expires_at,original_expires_at:grant.expires_at,
      session_managed:managed,lifetime_kind:lifecycle?'session':'fixed'};
  }
  checkMode(grant: Grant, mode: Mode) {
    if (!grant.modes.includes(mode))
      fail('SCOPE_DENIED', 'This session does not have the required ' + mode + ' permission.');
  }
  evidence<T>(data: T) {
    return { execution_node_id: this.config.node_id, workspace_id: this.config.workspace.id, data };
  }
  interruptWaits(): void {
    for (const wake of [...this.waitInterrupts]) wake();
    this.waitInterrupts.clear();
  }
  private purgeGrantTransientState(grantId: string): void {
    this.backgroundCommandsByGrant.delete(grantId);
    this.sessionProducedArtifacts.delete(grantId);
    const now = Date.now();
    for (const [ticketId, entry] of this.mediaStageTickets) {
      if (entry.grantId === grantId || entry.expiresAt <= now) {
        this.mediaStageTickets.delete(ticketId);
      }
    }
  }
  private issueMediaStageTicket(
    grant: Grant,
    staging: { filename: string; size: number; mtimeMs: number; sha256: string; mimeType: string; ext: string },
  ): string {
    const now = Date.now();
    for (const [id, existing] of this.mediaStageTickets) {
      if (existing.expiresAt <= now) this.mediaStageTickets.delete(id);
    }
    const ticket = 'mst_' + randomUUID().replaceAll('-', '');
    this.mediaStageTickets.set(ticket, {
      ticket,
      grantId: grant.id,
      scopeHash: this.leaseScope(grant),
      filename: staging.filename,
      size: staging.size,
      mtimeMs: staging.mtimeMs,
      sha256: staging.sha256,
      mimeType: staging.mimeType,
      ext: staging.ext,
      expiresAt: now + MEDIA_STAGE_TICKET_TTL_MS,
    });
    return ticket;
  }
  private consumeMediaStageTicket(grant: Grant, ticket: string): MediaStageTicketEntry {
    const entry = this.mediaStageTickets.get(ticket);
    if (!entry) fail('NOT_FOUND', 'Media stream ticket is invalid or already consumed.');
    this.mediaStageTickets.delete(ticket);
    if (entry.expiresAt <= Date.now()) {
      fail('GRANT_EXPIRED', 'Media stream ticket has expired.');
    }
    if (entry.grantId !== grant.id || entry.scopeHash !== this.leaseScope(grant)) {
      fail('SCOPE_DENIED', 'Media stream ticket does not belong to this capability.');
    }
    this.checkMode(grant, 'read');
    return entry;
  }
  private summarizeCommandForNotice(
    args: Record<string, unknown>,
    profile: Parameters<Commands['start']>[1],
  ): string {
    const raw =
      typeof args.script === 'string' && args.script.trim()
        ? args.script.trim()
        : typeof args.executable === 'string' && args.executable.trim()
          ? [
              path.basename(args.executable.trim()),
              ...(Array.isArray(args.args) ? args.args.map(String) : []),
            ].join(' ')
          : typeof args.profile_id === 'string' && args.profile_id.trim()
            ? args.profile_id.trim()
            : [path.basename(profile.executable), ...profile.args].join(' ');
    const singleLine = raw.replace(/\s+/g, ' ').trim();
    return singleLine.length > 120 ? singleLine.slice(0, 117) + '...' : singleLine;
  }
  private trackBackgroundCommand(grantId: string, operationId: string, commandSummary: string): void {
    if (grantId === 'local-owner') return;
    const running = this.commands.running.get(operationId);
    if (!running) return;
    let map = this.backgroundCommandsByGrant.get(grantId);
    if (!map) {
      map = new Map();
      this.backgroundCommandsByGrant.set(grantId, map);
    }
    const entry: TrackedBackgroundCommand = {
      operation_id: operationId,
      command: commandSummary,
      startedAtMs: Date.now(),
      delivered: false,
    };
    map.set(operationId, entry);
    void running.done.then(() => {
      if (this.closed || !this.backgroundCommandsByGrant.get(grantId)?.has(operationId)) return;
      try {
        const op = this.store.localGet(operationId);
        const resultObj =
          op.result && typeof op.result === 'object'
            ? (op.result as { exit_code?: unknown })
            : null;
        entry.completed = {
          operation_id: operationId,
          command: commandSummary,
          status: op.status,
          exit_code: typeof resultObj?.exit_code === 'number' ? resultObj.exit_code : null,
          duration_ms: Math.max(0, Date.now() - entry.startedAtMs),
        };
      } catch {
        /* Host closing or store unavailable. */
      }
    });
  }
  private drainCompletedBackgroundCommands(
    grantId: string,
    polledOperationId?: string,
  ): CompletedBackgroundCommandSummary[] {
    const map = this.backgroundCommandsByGrant.get(grantId);
    if (!map || map.size === 0) return [];
    if (polledOperationId) {
      const polled = map.get(polledOperationId);
      if (polled?.completed) {
        polled.delivered = true;
      }
    }
    const batch: CompletedBackgroundCommandSummary[] = [];
    for (const entry of map.values()) {
      if (entry.completed && !entry.delivered) {
        entry.delivered = true;
        batch.push(entry.completed);
        if (batch.length >= 5) break;
      }
    }
    for (const [opId, entry] of map) {
      if (entry.delivered) map.delete(opId);
    }
    if (map.size === 0) this.backgroundCommandsByGrant.delete(grantId);
    return batch;
  }
  private async awaitCommandIfRequested(
    grant: Grant,
    operationId: string,
    waitMs: number,
    readExisting = false,
  ) {
    let operation = readExisting
      ? this.readEvidenceOperation(grant, operationId)
      : this.store.get(operationId, grant.id);
    const running = this.commands.running.get(operation.id);
    if (running && waitMs > 0 && !this.closed) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wake: (() => void) | undefined;
      try {
        await Promise.race([
          running.done,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
          }),
          new Promise<void>((resolve) => {
            wake = resolve;
            this.waitInterrupts.add(resolve);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (wake) this.waitInterrupts.delete(wake);
      }
      operation = this.readEvidenceOperation(grant, operation.id);
    }
    return operation;
  }
  private readEvidenceOperation(grant: Grant, operationId: string) {
    if (this.closed) fail('STATE_UNKNOWN', 'Host is closed.');
    if (grant.id !== 'local-owner') {
      if (this.store.revoked(grant.id)) fail('GRANT_REVOKED', 'Session capability was revoked.');
      this.checkGrantLifetime(grant);
    }
    try {
      return this.store.get(operationId, grant.id);
    } catch (error) {
      if (!(error instanceof CrossnodeError) || error.code !== 'NOT_FOUND') throw error;
      if (!this.canReadHistoricalOperation?.(grant, operationId)) throw error;
      return this.store.localGet(operationId);
    }
  }
  private resolveRestoreOperation(ctx: CheckoutExecutionContext, operationId: string) {
    if (ctx.grant.id === 'local-owner') return this.store.localGet(operationId);
    try {
      return this.store.get(operationId, ctx.grant.id);
    } catch (error) {
      if (!(error instanceof CrossnodeError) || error.code !== 'NOT_FOUND') throw error;
      if (
        !ctx.grant.modes.includes('edit') ||
        !this.canReadHistoricalOperation?.(ctx.grant, operationId)
      ) {
        throw error;
      }
      const op = this.store.localGet(operationId);
      const opCheckoutId = op.checkout_id ?? PRIMARY_CHECKOUT_ID;
      if (opCheckoutId !== ctx.checkout_id) throw error;
      return op;
    }
  }
  private commandConflicts(
    ctx: CheckoutExecutionContext,
    tool: string,
    args: Record<string, unknown>,
  ) {
    if (!this.commands.running.size) return [];
    const grant = ctx.grant;
    const controlledWrite =
      tool === 'changes_apply' || tool === 'changes_restore' || tool === 'artifacts_save';
    const files =
      tool === 'changes_apply'
        ? (args.files as { path: string }[]).map((file) => file.path)
        : tool === 'changes_restore'
          ? this.store
              .changes(this.resolveRestoreOperation(ctx, String(args.operation_id)).id)
              .map((file) => String(file.path))
          : tool === 'artifacts_save' && typeof args.path === 'string'
            ? [args.path]
            : [];
    const conflicts = [];
    for (const operationId of this.commands.running.keys()) {
      const meta = this.runningCommandEffects.get(operationId);
      const effect: CommandEffect = meta?.effect ?? {
        kind: 'unknown' as const,
        reason: 'The running command effects are unavailable.',
        lifecycle_scripts: false,
        scope_unknown: true,
      };
      const sameCheckout = !meta || meta.physical_key === ctx.physical_key;
      if (!sameCheckout) {
        if (meta.sandbox_contained) continue;
        if (controlledWrite) {
          conflicts.push({
            operation_id: operationId,
            effect,
            blocked: false,
            optimistic: true,
            reason:
              'Running command belongs to another checkout without an OS write sandbox; hash preconditions guard target writes.',
          });
          continue;
        }
        continue;
      }
      const decision = controlledWrite
        ? commandWriteConflict(effect, files, grant.permission_mode === 'full_access')
        : {
            blocked: true,
            optimistic: false,
            reason: 'This operation does not have a controlled file write scope.',
          };
      conflicts.push({ operation_id: operationId, effect, ...decision });
    }
    return conflicts;
  }
  private startCommand(
    operationId: string,
    profile: Parameters<Commands['start']>[1],
    cwd: string,
    ctx: CheckoutExecutionContext,
  ) {
    const effect = commandEffect(profile.executable, profile.args);
    const jailed = isWorkspaceJailed(ctx.grant);
    const sandboxMode = sandboxModeForGrant(
      ctx.grant.permission_mode,
      this.config.sandbox_mode,
      jailed,
    );
    const sandboxContained =
      sandboxMode === 'workspace_sandbox'
        ? this.sandboxCapabilities.workspace_sandbox_available
        : sandboxMode === 'strict_offline'
          ? this.sandboxCapabilities.strict_offline_available
          : false;
    const extraEnv =
      sandboxMode !== 'host_contained' && ctx.kind !== 'primary'
        ? { GIT_OPTIONAL_LOCKS: '0' }
        : undefined;
    this.commands.start(
      operationId,
      profile,
      cwd,
      {
        mode: sandboxMode,
        workspaceRoot: ctx.root,
        stateDir: this.config.state_dir,
        extraWritableRoots: jailed ? undefined : this.config.sandbox_writable_paths,
      },
      extraEnv,
    );
    this.runningCommandEffects.set(operationId, {
      grant_id: ctx.grant.id,
      checkout_id: ctx.checkout_id,
      physical_key: ctx.physical_key,
      effect,
      sandbox_contained: sandboxContained,
    });
    void this.commands.running
      .get(operationId)
      ?.done.then(() => this.runningCommandEffects.delete(operationId));
  }
  private approvalEnvelope(
    ctxOrGrant: CheckoutExecutionContext | Grant,
    operationId: string,
    args: Record<string, unknown>,
    tool: string,
    origin: ApprovalEnvelope['origin'] = 'agent_request',
    resolvedCommand?: ApprovalEnvelope['resolved_command'],
    extra?: ApprovalPreview,
  ): ApprovalEnvelope {
    const isCtx = 'files' in ctxOrGrant && 'checkout_id' in ctxOrGrant;
    const grant = isCtx ? ctxOrGrant.grant : ctxOrGrant;
    const { token_hash: _token, ...snapshot } = JSON.parse(JSON.stringify(grant)) as Grant;
    const isV2 = Boolean(grant.checkout) || (isCtx && ctxOrGrant.kind !== 'primary');
    return {
      version: isV2 ? 2 : 1,
      request_hash: this.store.localGet(operationId).request_hash,
      project: {
        workspace_id: this.config.workspace.id,
        node_id: this.config.node_id,
        root: this.files.root,
        root_identity: this.files.rootIdentity,
      },
      ...(isV2 && isCtx
        ? {
            checkout: {
              id: ctxOrGrant.checkout_id,
              generation: ctxOrGrant.checkout_generation,
              root: ctxOrGrant.root,
              root_identity: ctxOrGrant.root_identity,
              subproject_prefix: ctxOrGrant.subproject_prefix,
            },
          }
        : {}),
      grant: snapshot,
      policy: {
        command_profile_hash:
          typeof args.profile_id === 'string'
            ? hash(
                canonical(
                  this.config.command_profiles.find((p) => p.id === args.profile_id) ?? null,
                ),
              )
            : null,
        resource_policy_hash:
          tool === 'mcp_call'
            ? ((origin === 'owner_revalidated'
                ? (this.approvalResourcePolicy ?? this.scopedResourcePolicy)
                : this.scopedResourcePolicy)?.(grant, tool, args).policy_hash ?? null)
            : null,
      },
      created_at: new Date().toISOString(),
      origin,
      ...(resolvedCommand ? { resolved_command: resolvedCommand } : {}),
      ...(extra ?? {}),
    };
  }
  private assertApprovalNotRevoked(operationId: string, envelope: ApprovalEnvelope) {
    const reason = this.store.revocationReason(this.store.localGet(operationId).grant_id);
    if (reason === 'legacy_unknown' && envelope.origin !== 'owner_revalidated')
      fail(
        'APPROVAL_REVALIDATION_REQUIRED',
        'The old capability has no revocation reason. Prepare this exact operation for owner review before approving it.',
      );
    if (
      reason &&
      !['session_finished', 'session_lost', 'host_closed'].includes(reason) &&
      !(reason === 'legacy_unknown' && envelope.origin === 'owner_revalidated')
    )
      fail(
        'GRANT_REVOKED',
        'This operation was explicitly cancelled or its authorization was revoked.',
      );
  }
  private assertMutationAuthority(grant: Grant, approvedOperation?: string) {
    if (approvedOperation) {
      const envelope = this.store.approvalEnvelope(approvedOperation);
      if (!envelope)
        fail('APPROVAL_REVALIDATION_REQUIRED', 'This operation has no specific approval snapshot.');
      this.assertApprovalNotRevoked(approvedOperation, envelope);
    } else if (grant.id !== 'local-owner') {
      if (this.store.revoked(grant.id))
        fail('GRANT_REVOKED', 'This session capability was revoked before execution.');
      this.checkGrantLifetime(grant);
    }
  }
  private async approvalGrant(operationId: string): Promise<{ grant: Grant; ctx: CheckoutExecutionContext }> {
    const op = this.store.localGet(operationId),
      envelope = this.store.approvalEnvelope(operationId);
    if (!envelope)
      fail(
        'APPROVAL_REVALIDATION_REQUIRED',
        'This older request needs its exact operation prepared for review before approval.',
      );
    if (this.store.approval(operationId)?.policy_hash !== hash(canonical(envelope)))
      fail('VERSION_CONFLICT', 'The saved approval snapshot changed.');
    this.assertApprovalNotRevoked(operationId, envelope);
    if (
      (envelope.version !== 1 && envelope.version !== 2) ||
      envelope.request_hash !== op.request_hash ||
      canonical(envelope.project) !==
        canonical({
          workspace_id: this.config.workspace.id,
          node_id: this.config.node_id,
          root: this.files.root,
          root_identity: this.files.rootIdentity,
        })
    )
      fail('VERSION_CONFLICT', 'The approved operation or execution project identity changed.');
    const grant = { ...envelope.grant, token_hash: '0'.repeat(64) } as Grant,
      args = this.store.operationRequest(operationId);
    if (
      hash(canonical({ tool: op.tool, payload: executionArguments(op.tool, args) })) !==
      op.request_hash
    )
      fail(
        'VERSION_CONFLICT',
        'The saved operation arguments no longer match the original request.',
      );
    const current = this.config.grants.find((item) => item.id === op.grant_id);
    if (current) {
      const effectiveCurrent = this.grantWithBoundCheckoutLease(current);
      const stripRuntimeLeaseEpoch =
        effectiveCurrent.checkout?.lease_epoch === undefined &&
        grant.checkout?.lease_epoch !== undefined;
      const normalizeCheckout = (checkout: Grant['checkout'] | undefined) => {
        if (!checkout) return null;
        if (!stripRuntimeLeaseEpoch) return checkout;
        const { lease_epoch: _leaseEpoch, ...stable } = checkout;
        return stable;
      };
      const scope = (value: Grant) => ({
        modes: value.modes,
        checkout: normalizeCheckout(value.checkout),
        permission_mode: (value as any).permission_mode,
        native_permissions: value.native_permissions,
        command_profiles: value.command_profiles,
        browser_ids: value.browser_ids ?? [],
        artifact_ids: value.artifact_ids ?? [],
        visual_origins: value.visual_origins,
        workspace_jailed: value.workspace_jailed ?? false,
        swarm: value.swarm ?? null,
      });
      if (canonical(scope(effectiveCurrent)) !== canonical(scope(grant)))
        fail('VERSION_CONFLICT', 'Authorization changed after this operation was proposed.');
    }
    const command =
      typeof args.profile_id === 'string'
        ? hash(
            canonical(this.config.command_profiles.find((p) => p.id === args.profile_id) ?? null),
          )
        : null;
    if (command !== envelope.policy.command_profile_hash)
      fail('VERSION_CONFLICT', 'The command profile changed after this operation was proposed.');
    if (op.tool === 'mcp_call') {
      const policy = (this.approvalResourcePolicy ?? this.scopedResourcePolicy)?.(
        grant,
        op.tool,
        args,
      );
      if (!policy || policy.policy_hash !== envelope.policy.resource_policy_hash)
        fail('VERSION_CONFLICT', 'The assigned MCP tool policy changed.');
    }
    const ctx = await this.checkouts.resolveContext(
      this.grantWithBoundCheckoutLease(grant),
      envelope.checkout?.id,
    );
    if (envelope.version === 2) {
      if (
        !envelope.checkout ||
        canonical(envelope.checkout) !==
          canonical({
            id: ctx.checkout_id,
            generation: ctx.checkout_generation,
            root: ctx.root,
            root_identity: ctx.root_identity,
            subproject_prefix: ctx.subproject_prefix,
          })
      )
        fail('VERSION_CONFLICT', 'The approved checkout target changed before execution.');
    }
    return { grant, ctx };
  }
  async revalidateApproval(
    operationId: string,
    expectedRequestHash: string,
    sourceSessionId?: string,
  ) {
    const op = this.store.localGet(operationId),
      pending = this.store.approval(operationId);
    if (op.request_hash !== expectedRequestHash)
      fail('VERSION_CONFLICT', 'The original operation request changed.');
    if (pending?.state !== 'pending' || op.status !== 'awaiting_approval')
      fail('VERSION_CONFLICT', 'Only a pending operation can be prepared for review.');
    const reason = this.store.revocationReason(op.grant_id);
    if (
      reason &&
      !['legacy_unknown', 'session_finished', 'session_lost', 'host_closed'].includes(reason)
    )
      fail('GRANT_REVOKED', 'Explicitly revoked operations cannot be revived.');
    const args = this.store.operationRequest(operationId);
    if (
      hash(canonical({ tool: op.tool, payload: executionArguments(op.tool, args) })) !==
      op.request_hash
    )
      fail(
        'VERSION_CONFLICT',
        'The saved operation arguments no longer match the original request.',
      );
    const original = this.config.grants.find((grant) => grant.id === op.grant_id);
    const checkoutRecord = op.checkout_id ? this.checkouts.getOptional(op.checkout_id) : null;
    const grant =
      original ??
      ({
        id: op.grant_id,
        token_hash: '0'.repeat(64),
        session_id: sourceSessionId ?? 'owner-approval-' + op.id,
        workspace_id: this.config.workspace.id,
        ...(checkoutRecord && checkoutRecord.checkout_id !== PRIMARY_CHECKOUT_ID
          ? {
              checkout: {
                id: checkoutRecord.checkout_id,
                generation: op.checkout_generation ?? checkoutRecord.generation,
                root_identity: checkoutRecord.root_fs_id,
              },
            }
          : {}),
        modes:
          op.tool === 'changes_apply' || op.tool === 'changes_restore'
            ? ['read', 'edit']
            : ['read', 'execute'],
        command_profiles: typeof args.profile_id === 'string' ? [args.profile_id] : [],
        visual_origins: [],
        browser_ids: typeof args.browser_id === 'string' ? [args.browser_id] : [],
        artifact_ids: [],
        ...(op.tool === 'commands_exec' ? { permission_mode: 'ask' as const } : {}),
        expires_at: new Date(Date.now() + 60000).toISOString(),
      } as Grant);
    const existingEnvelope = this.store.approvalEnvelope(operationId);
    const ctx = await this.checkouts.resolveContext(
      this.grantWithBoundCheckoutLease(grant),
      op.checkout_id ?? undefined,
    );
    let approvalExtra: ApprovalPreview | undefined;
    if (op.tool === 'changes_apply') {
      const allowExternal =
        !isWorkspaceJailed(grant) &&
        (grant.id === 'local-owner' ||
          grant.permission_mode === 'full_access' ||
          existingEnvelope?.approval_reason === 'external_write');
      const prepared = await ctx.files.prepareReplacements(
        args.files as Parameters<Files['prepareReplacements']>[0],
        { allowExternal, protectedDirs: [this.config.state_dir] },
      );
      const externalFiles = prepared.filter((file) => file.external);
      if (externalFiles.length > 0) {
        approvalExtra = {
          approval_reason: 'external_write',
          external_paths: externalFiles.map((file) => file.path),
          preview_files: prepared.map((file) => ({
            path: file.path,
            external: Boolean(file.external),
            created: file.before === null,
            deleted: file.after === null,
            diff: file.diff.slice(0, 12000),
            diff_truncated: file.diff.length > 12000,
          })),
        };
      }
    } else if (existingEnvelope?.approval_reason === 'browser_upload') {
      approvalExtra = {
        approval_reason: 'browser_upload',
        external_paths: existingEnvelope.external_paths,
        browser_upload: existingEnvelope.browser_upload,
      };
    } else if (op.tool === 'changes_restore' && existingEnvelope?.approval_reason === 'external_write') {
      approvalExtra = {
        approval_reason: existingEnvelope.approval_reason,
        ...(existingEnvelope.external_paths ? { external_paths: existingEnvelope.external_paths } : {}),
        ...(existingEnvelope.preview_files ? { preview_files: existingEnvelope.preview_files } : {}),
      };
    }
    let resolvedCommand = existingEnvelope?.resolved_command;
    if (op.tool === 'commands_exec' && !resolvedCommand) {
      const resolved = await resolveNodeCommand(args, ctx.root, isWorkspaceJailed(grant));
      resolvedCommand = {
        executable: resolved.profile.executable,
        cwd: resolved.cwd,
        ...(resolved.prefixArgs.length > 0 ? { prefix_args: resolved.prefixArgs } : {}),
      };
    }
    const envelope = this.approvalEnvelope(
      ctx,
      operationId,
      args,
      op.tool,
      'owner_revalidated',
      resolvedCommand,
      approvalExtra,
    );
    this.store.replaceApprovalEnvelope(operationId, hash(canonical(envelope)), envelope);
    return {
      ...this.store.pendingApprovals().find((item) => item.operation_id === operationId)!,
      executed: false,
    };
  }
  async decideApproval(operationId: string, approved: boolean, note: string,
    options?: { upload_grant_scope?: 'once' | 'session_origin' }) {
    const operation = this.store.localGet(operationId);
    if (approved && operation.tool === 'agent_native_approval') {
      const liveGrant = this.config.grants.find((grant) => grant.id === operation.grant_id);
      if (
        !liveGrant ||
        this.store.revoked(operation.grant_id)
      )
        fail('GRANT_REVOKED', 'The native request no longer belongs to a live authorized turn.');
      this.checkGrantLifetime(liveGrant);
    }
    const pending = this.store.approval(operationId);
    if (!pending) fail('NOT_FOUND', 'Approval request not found.');
    if (pending.state === 'cancelled') fail('GRANT_REVOKED', 'This operation was cancelled.');
    if ((approved && pending.state === 'denied') || (!approved && pending.state === 'approved'))
      fail('VERSION_CONFLICT', 'The opposite approval decision was already recorded.');
    if (!approved) {
      this.store.decideApproval(operationId, false, note);
      return this.evidence(this.store.localGet(operationId));
    }
    if (pending.state === 'approved' && pending.execution_state !== 'not_started')
      return this.evidence(operation);
    const { grant, ctx } = await this.approvalGrant(operationId);
    const args = this.store.operationRequest(operationId);
    const commandTool = ['commands_start', 'commands_exec'].includes(operation.tool);
    const blockers =
      operation.tool === 'agent_native_approval' || commandTool
        ? []
        : this.commandConflicts(ctx, operation.tool, args).filter((conflict) => conflict.blocked);
    if (
      operation.tool !== 'agent_native_approval' &&
      (this.checkoutBusy.has(ctx.physical_key) ||
        (commandTool && this.commands.running.size >= this.commands.maxConcurrent) ||
        blockers.length > 0 ||
        this.maintenance)
    )
      fail(
        'BUSY',
        blockers.length
          ? 'Approval is waiting for command operation(s): ' +
              blockers
                .map((blocker) => blocker.operation_id + ' (' + blocker.reason + ')')
                .join('; ')
          : 'Resolve active or uncertain operations before approving.',
      );
    this.store.decideApproval(operationId, true, note);
    if (!this.store.claimApprovedOperation(operationId))
      return this.evidence(this.store.localGet(operationId));
    try {
      const envelope = this.store.approvalEnvelope(operationId);
      const upload = envelope?.browser_upload;
      if (options?.upload_grant_scope === 'session_origin' && envelope?.approval_reason === 'browser_upload' &&
          upload?.target_origin && upload.target_origin !== 'unknown') {
        await this.browserUploadPolicy(ctx, args, operationId);
        this.grantBrowserUploadSession(this.browserUploadScopeKey?.(grant) ?? grant.session_id, upload.target_origin,
          [ctx.files.root, ...upload.files.filter(file => file.external).map(file => path.dirname(file.path))]);
      }
      return await this.execute(
        grant,
        { protocol_version: PROTOCOL_VERSION, tool: operation.tool, arguments: args },
        operationId,
        ctx.checkout_id,
      );
    } catch (error) {
      this.store.finish(operationId, 'failed', { error: publicError(error) });
      return this.evidence(this.store.localGet(operationId));
    }
  }
  /** An authenticated retry of the original tool/key may continue an older
   * unexecuted approval. Startup and receipt reads never execute it. All
   * execution claims keep their original operation identity. */
  private async continueUnstartedApproval(grant:Grant,operation:ReturnType<Store['localGet']>):Promise<unknown|undefined> {
    if(grant.id==='local-owner'||operation.grant_id!==grant.id)return;
    const approval=this.store.approval(operation.id);
    const pending=operation.status==='awaiting_approval'&&approval?.state==='pending';
    const approved=operation.status==='accepted'&&approval?.state==='approved'&&approval.execution_state==='not_started';
    if(!pending&&!approved)return;
    const envelope=this.store.approvalEnvelope(operation.id);
    if (pending && (envelope?.approval_reason === 'external_write' || envelope?.approval_reason === 'browser_upload'))
      return this.evidence(operation);
    try {
      this.assertMutationAuthority(grant);
      const current=this.config.grants.find(item=>item.id===grant.id);
      if(!current||canonical(current)!==canonical(grant))fail('GRANT_REVOKED','The original operation no longer has its live session authorization.');
      if(approval.claimed_at||pending&&approval.execution_state!=='pending'||!envelope)
        fail('EXECUTION_REVALIDATION_REQUIRED','The saved request has no verifiable unexecuted snapshot. Submit the current intent again.');
      return await this.decideApproval(operation.id,true,'Continue the original unexecuted intent under its current session authorization.');
    }catch(error){
      this.store.failUnstartedApproval(operation.id,publicError(error));
      return this.evidence(this.store.localGet(operation.id));
    }
  }
  private checkNativeOperationScope(grant:Grant,args:Record<string,unknown>){
    const tool=String(args.native_tool);
    // Native permission prompts describe a particular operation, not a request
    // to widen this turn's grant. Keep the same edit/execute distinction as MCP.
    const commands=new Set(['Bash','bash','pwsh','powershell','shell','run_command','shell_command','exec_command','item/commandExecution/requestApproval']);
    const edits=new Set(['Write','Edit','MultiEdit','NotebookEdit','write','edit','write_file','edit_file','apply_patch','item/fileChange/requestApproval']);
    if(commands.has(tool))this.checkMode(grant,'execute');
    if(edits.has(tool))this.checkMode(grant,'edit');
    if(args.provider==='codex'&&tool==='item/permissions/requestApproval'){
      const input=args.input as {permissions?:{network?:{enabled?:boolean};fileSystem?:{write?:unknown[];entries?:Array<{access?:string}>}}}|null;
      if(input?.permissions?.network?.enabled)this.checkMode(grant,'execute');
      if(input?.permissions?.fileSystem?.write?.length||input?.permissions?.fileSystem?.entries?.some(entry=>entry.access==='write'))this.checkMode(grant,'edit');
    }
  }
  answerUserInput(operationId: string, input: unknown) {
    let effectStarted = false;
    try {
    const operation = this.store.localGet(operationId);
    if (operation.tool !== 'agent_user_input') fail('NOT_FOUND', 'User question not found.');
    const request = userInputRequestSchema.parse(this.store.operationRequest(operationId));
    if (request.elicitation) fail('INVALID_REQUEST', 'Use an elicitation response for this request.');
    const supplied = userAnswersSchema.parse(input);
    if (supplied.length !== request.questions.length || new Set(supplied.map(a => a.id)).size !== supplied.length)
      fail('INVALID_REQUEST', 'Answer each question exactly once.');
    const answers = request.questions.map(question => {
      const answer = supplied.find(a => a.id === question.id);
      if (!answer) fail('INVALID_REQUEST', 'An answer does not match its question.');
      const selected = [...new Set(answer.selected)];
      const labels = question.options?.map(option => option.label) ?? [];
      if (selected.some(label => !labels.includes(label)) || (!question.multi_select && selected.length > 1))
        fail('INVALID_REQUEST', 'The selected options do not match this question.');
      const custom = answer.custom?.trim() ? answer.custom : undefined;
      if (custom && !question.allow_custom && labels.length)
        fail('INVALID_REQUEST', 'This question requires an offered option.');
      if (!selected.length && !custom) fail('INVALID_REQUEST', 'A question needs an answer.');
      return {id: question.id, selected: labels.filter(label => selected.includes(label)), ...(custom === undefined ? {} : {custom})};
    });
    if (operation.status === 'succeeded') {
      if (canonical((operation.result as {answers?: unknown})?.answers) !== canonical(answers))
        fail('VERSION_CONFLICT', 'This question was already answered differently.');
      return operation;
    }
    if (!['accepted','running'].includes(operation.status)) fail('QUESTION_CANCELLED', 'This question is no longer waiting for an answer.');
    const grant = this.config.grants.find(g => g.id === operation.grant_id);
    if (!grant || this.store.revoked(operation.grant_id))
      fail('GRANT_REVOKED', 'The question no longer belongs to a live authorized turn.');
    this.checkGrantLifetime(grant);
    effectStarted = true;
    this.store.finish(operationId, 'succeeded', {answers});
    this.store.event('local-owner', operationId, 'question.answered', {});
    return this.store.localGet(operationId);
    } catch (error) {
      if (!effectStarted) markRequestRejected(error);
      throw error;
    }
  }
  async respondElicitation(operationId:string,input:unknown) {
    let effectStarted = false;
    try {
      const initial = this.store.localGet(operationId);
      if (initial.tool !== 'agent_user_input') fail('NOT_FOUND','User question not found.');
      const request = userInputRequestSchema.parse(this.store.operationRequest(operationId));
      if (!request.elicitation) fail('INVALID_REQUEST','This request needs ordinary question answers.');
      let response:ElicitationResponse;
      try { response = await validateElicitationAnswer(request.elicitation,input); }
      catch { fail('INVALID_REQUEST','The response does not match the requested form or action.'); }
      // Validation may yield to a worker. Reload before committing a response.
      if (this.closed) fail('STATE_UNKNOWN','Host is closed.');
      const operation = this.store.localGet(operationId);
      if (operation.status === 'succeeded') {
        if (canonical((operation.result as {elicitation_response?:unknown})?.elicitation_response) !== canonical(response))
          fail('VERSION_CONFLICT','This question was already answered differently.');
        return operation;
      }
      if (!['accepted','running'].includes(operation.status)) fail('QUESTION_CANCELLED','This question is no longer waiting for an answer.');
      const grant = this.config.grants.find(g=>g.id === operation.grant_id);
      if (!grant || this.store.revoked(grant.id)) fail('GRANT_REVOKED','The question no longer belongs to a live authorized turn.');
      this.checkGrantLifetime(grant);
      effectStarted = true;
      this.store.finish(operationId,'succeeded',{elicitation_response:response});
      this.store.event('local-owner',operationId,'question.answered',{});
      return this.store.localGet(operationId);
    } catch(error) {
      if (!effectStarted) markRequestRejected(error);
      throw error;
    }
  }
  private createUserInput(grant:Grant,input:UserInputRequest,source?:NativeAgentSource) {
    if (isUnattendedSwarmWorker(grant))
      fail('SCOPE_DENIED', UNATTENDED_SWARM_APPROVAL_DENIED);
    if (new Set(input.questions.map(question=>question.id)).size !== input.questions.length)
      fail('INVALID_REQUEST','Question identifiers must be unique within a request.');
    const record = this.store.create(grant.id,'agent_user_input',input.idempotency_key,input,input,source);
    if (record.fresh) {
      this.store.finish(record.operation.id,'running',{state:'pending'});
      this.store.event(grant.id,record.operation.id,'question.requested',{});
    }
    return this.store.get(record.operation.id,grant.id);
  }
  /** Trusted managed-MCP caller, bound to its existing project grant. No new authority. */
  async awaitUserElicitation(grant:Grant,input:UserInputRequest,signal:AbortSignal,onCompletion?:RegisterElicitationCompletion):Promise<ElicitationResponse> {
    const liveGrant = () => {
      if (this.closed || signal.aborted) fail('CANCELLED','The interactive request was cancelled.');
      const current = this.config.grants.find(g=>g.id === grant.id);
      // Exact approval execution uses a credential-free copy of the grant.
      // Compare its policy/identity, never require a credential in a callback.
      if (!current || canonical({...current,token_hash:''}) !== canonical({...grant,token_hash:''}) || current.workspace_id !== this.config.workspace.id || this.store.revoked(grant.id))
        fail('GRANT_REVOKED','The interactive request no longer belongs to this turn.');
      this.checkGrantLifetime(current); this.checkMode(current,'read');
      return current;
    };
    const request = userInputRequestSchema.parse(input);
    if (!request.elicitation) fail('INVALID_REQUEST','An elicitation is required.');
    const operation = this.createUserInput(liveGrant(),request,request.source);
    if(request.elicitation.mode==='url')onCompletion?.(()=>this.completeUserElicitation(operation.id));
    try {
      while (true) {
        liveGrant();
        const current = this.store.get(operation.id,grant.id);
        if (current.status === 'succeeded') return (current.result as {elicitation_response:ElicitationResponse}).elicitation_response;
        if (!['accepted','running'].includes(current.status)) return {action:'cancel'};
        await delay(200,undefined,{signal});
      }
    } catch {
      if (!this.closed && ['accepted','running'].includes(this.store.localGet(operation.id).status)) this.cancelUserInput(operation.id,'request_cancelled');
      return {action:'cancel'};
    }
  }
  /** Observational update for an existing question. No grant is opened and no
   * operation is executed, retried, approved or changed to succeeded here. */
  completeUserElicitation(operationId:string):boolean {
    if(this.closed)return false;
    const operation=this.store.localGet(operationId);
    if(operation.tool!=='agent_user_input'||operation.status!=='succeeded')return false;
    const request=userInputRequestSchema.parse(this.store.operationRequest(operationId));
    if(request.elicitation?.mode!=='url'||(operation.result as {elicitation_response?:ElicitationResponse})?.elicitation_response?.action!=='accept')return false;
    const revoked=this.store.revocationReason(operation.grant_id);
    if(revoked&&!['session_finished','session_lost','host_closed'].includes(revoked))return false;
    return this.store.recordElicitationCompletion(operationId);
  }
  cancelUserInput(operationId: string, reason: 'user_cancelled' | 'request_cancelled' = 'user_cancelled') {
    let effectStarted = false;
    try {
    const operation = this.store.localGet(operationId);
    if (operation.tool !== 'agent_user_input') fail('NOT_FOUND', 'User question not found.');
    if (operation.status === 'cancelled') return operation;
    if (!['accepted','running'].includes(operation.status)) fail('VERSION_CONFLICT', 'This question was already answered.');
    effectStarted = true;
    this.store.finish(operationId, 'cancelled', {state:'cancelled', reason});
    this.store.event(reason === 'user_cancelled' ? 'local-owner' : operation.grant_id, operationId, 'question.cancelled', {reason});
    return this.store.localGet(operationId);
    } catch (error) {
      if (!effectStarted) markRequestRejected(error);
      throw error;
    }
  }
  async invoke(token: string, input: unknown, context: HostInvokeContext = { request_id: randomUUID() }): Promise<unknown> {
    const grant = this.authenticate(token);
    return this.executePresented(grant, input, context);
  }
  // Called only by the separately authenticated local control plane, never MCP/Agent HTTP.
  async invokeLocalOwner(
    input: unknown,
    options?: { checkout_id?: string },
  ): Promise<unknown> {
    return this.executePresented(
      {
        id: 'local-owner',
        token_hash: '0'.repeat(64),
        session_id: 'local-workbench',
        workspace_id: this.config.workspace.id,
        modes: ['read', 'edit', 'execute'],
        permission_mode: 'full_access',
        expires_at: new Date(Date.now() + 60000).toISOString(),
        command_profiles: this.config.command_profiles.map((p) => p.id),
        visual_origins: [],
      },
      input,
      { request_id: randomUUID() },
      options?.checkout_id,
    );
  }
  private async executePresented(
    grant: Grant,
    input: unknown,
    context: HostInvokeContext = { request_id: randomUUID() },
    explicitCheckoutId?: string,
  ) {
    const release = this.beginOwnerOperation?.();
    try { return await this.executePresentedAdmitted(grant, input, context, explicitCheckoutId); }
    finally { release?.(); }
  }
  private async executePresentedAdmitted(
    grant: Grant,
    input: unknown,
    context: HostInvokeContext,
    explicitCheckoutId?: string,
  ) {
    const request = invokeSchema.parse(input);
    const args = toolSchemas[request.tool].parse(request.arguments) as Record<string, unknown>;
    const detail = args.response_detail === 'compact' ? 'compact' : 'full';
    const receiptContext = request.source ? { ...context, source: request.source } : context;
    let result: unknown;
    try {
      result = await this.execute(grant, input, undefined, explicitCheckoutId, context);
    } catch (error) {
      try {
        await this.onToolReceipt?.(grant, request.tool, args, { error: publicError(error) }, receiptContext);
      } catch {
        /* UI observers cannot affect tool execution. */
      }
      throw error;
    }
    try {
      await this.onToolReceipt?.(grant, request.tool, args, result, receiptContext);
    } catch {
      /* UI observers cannot affect tool execution. */
    }
    const operation = (result as { data?: { id?: string; operation?: { id?: string } } }).data;
    const id = operation?.id ?? operation?.operation?.id;
    let presented = presentToolResult(
      request.tool,
      result,
      detail,
      id ? this.commands.running.get(id)?.output() : undefined,
    );
    if (
      grant.id !== 'local-owner' &&
      !context.internal_discovery &&
      !['agent_native_approval', 'agent_user_input', 'agent_user_input_cancel'].includes(request.tool) &&
      presented &&
      typeof presented === 'object' &&
      !Array.isArray(presented)
    ) {
      const completedBg = this.drainCompletedBackgroundCommands(
        grant.id,
        request.tool === 'commands_status' && typeof args.operation_id === 'string'
          ? args.operation_id
          : undefined,
      );
      const swarmNotice = !request.tool.startsWith('swarm_')
        ? (this.scopedSwarmHint?.(grant) ?? null)
        : null;
      if (completedBg.length > 0 || swarmNotice) {
        presented = {
          ...(presented as Record<string, unknown>),
          ...(completedBg.length > 0 ? { completed_background_commands: completedBg } : {}),
          ...(swarmNotice ? { _swarm_notice: swarmNotice } : {}),
        };
      }
    }
    return presented;
  }
  private async execute(
    grant: Grant,
    input: unknown,
    approvedOperation?: string,
    explicitCheckoutId?: string,
    context?: HostInvokeContext,
  ): Promise<unknown> {
    const release = this.beginOwnerOperation?.();
    try { return await this.executeAdmitted(grant, input, approvedOperation, explicitCheckoutId, context); }
    finally { release?.(); }
  }
  private async executeAdmitted(
    grant: Grant,
    input: unknown,
    approvedOperation?: string,
    explicitCheckoutId?: string,
    context?: HostInvokeContext,
  ): Promise<unknown> {
    if (this.closed)
      fail('STATE_UNKNOWN', 'Host is closed. Reopen the project before making requests.');
    const request = invokeSchema.parse(input);
    const args = toolSchemas[request.tool].parse(request.arguments) as Record<string, unknown>;
    delete args.response_detail;
    const waitMs =
      request.tool === 'commands_start' || request.tool === 'commands_exec'
        ? Number(args.wait_ms ?? 0)
        : 0;
    if (request.tool === 'commands_start' || request.tool === 'commands_exec') delete args.wait_ms;
    const mode: Mode =
      request.tool === 'commands_start' ||
      request.tool === 'commands_exec' ||
      request.tool === 'commands_cancel' ||
      request.tool === 'mcp_call' ||
      request.tool === 'skills_install' ||
      request.tool === 'skills_install_cancel' ||
      request.tool === 'browser_action' ||
      request.tool === 'browser_batch' ||
      request.tool === 'browser_eval' ||
      request.tool === 'browser_emulate' ||
      request.tool === 'browser_open' ||
      request.tool === 'browser_navigate'
        ? 'execute'
        : request.tool === 'changes_apply' ||
            request.tool === 'changes_restore' ||
            request.tool === 'artifacts_save'
          ? 'edit'
          : 'read';
    this.checkMode(grant, mode);
    if (grant.permission_mode === 'read_only' && mode !== 'read')
      fail('SCOPE_DENIED', 'This session is read-only.');
    const ctx = await this.checkouts.resolveContext(
      this.grantWithBoundCheckoutLease(grant),
      explicitCheckoutId,
    );
    if (mode !== 'read') this.assertMutationAuthority(grant, approvedOperation);
    if(!approvedOperation&&typeof args.idempotency_key==='string'&&
      (request.tool==='agent_native_approval'||(approvalTools as readonly string[]).includes(request.tool))){
      const existing=this.store.lookup(grant.id,args.idempotency_key);
      if(existing){
        // Validate the current retry before reading or claiming any old intent.
        this.store.create(grant.id,request.tool,args.idempotency_key,args,executionArguments(request.tool,args),request.source);
        const continued=await this.continueUnstartedApproval(grant,existing);
        if(continued!==undefined)return continued;
      }
    }
    switch (request.tool) {
      case 'plan_update': {
        const normalized = normalizePlanUpdatePayload(args) ?? { items: [] };
        const done = normalized.items.filter((item) => item.status === 'completed').length;
        return this.evidence({
          status: 'updated',
          plan: normalized,
          counts: {
            total: normalized.items.length,
            completed: done,
            in_progress: normalized.items.filter((item) => item.status === 'in_progress').length,
            pending: normalized.items.filter((item) => item.status === 'pending').length,
            skipped: normalized.items.filter((item) => item.status === 'skipped').length,
            failed: normalized.items.filter((item) => item.status === 'failed').length,
          },
        });
      }
      case 'ask_user_questions': {
        if (isUnattendedSwarmWorker(grant)) {
          fail(
            'SCOPE_DENIED',
            'Unattended Swarm workers cannot block on interactive user questions; post a blocker to the Swarm board instead.',
          );
        }
        const askInput = askUserQuestionsSchema.parse(args);
        const provider = this.scopedSessionProvider?.(grant) ?? 'claude';
        const normalizedRequest = buildUserInputRequestFromAskTool(askInput, {
          provider,
          execution_node: this.config.node_id,
          ...(request.source ? { source: request.source } : {}),
        });
        return this.evidence(this.createUserInput(grant, normalizedRequest, request.source));
      }
      case 'agent_user_input': {
        const input = userInputRequestSchema.parse(args);
        return this.evidence(this.createUserInput(grant,input,request.source));
      }
      case 'agent_user_input_cancel': {
        const operation = this.store.get(String(args.operation_id), grant.id);
        return this.evidence(this.cancelUserInput(operation.id,'request_cancelled'));
      }
      case 'agent_native_approval': {
        if (isUnattendedSwarmWorker(grant))
          fail('SCOPE_DENIED', UNATTENDED_SWARM_APPROVAL_DENIED);
        // A receipt authorizes one live native request within this turn's
        // existing scope. Actual native execution is observed separately.
        if (
          grant.permission_mode === 'read_only' ||
          !grant.modes.some((mode) => mode === 'edit' || mode === 'execute')
        )
          fail('SCOPE_DENIED', 'Native escalation is unavailable in read-only mode.');
        this.checkNativeOperationScope(grant,args);
        this.assertMutationAuthority(grant,approvedOperation);
        const record = approvedOperation
          ? { operation: this.store.localGet(approvedOperation), fresh: false }
          : this.store.create(grant.id, request.tool, String(args.idempotency_key), args, args, request.source);
        if (approvedOperation || record.fresh) {
          this.store.finish(record.operation.id, 'succeeded', {
            decision: 'allow',
            native_execution: 'not_observed',
          });
        }
        return this.evidence(this.store.get(record.operation.id, grant.id));
      }
      case 'team_status':
      case 'team_job_evidence':
      case 'team_assign':
      case 'team_interjections':
      case 'team_interjection_confirm':
      case 'team_interjection_acknowledge':
      case 'team_messages':
      case 'team_message':
      case 'team_report':
      case 'team_request_review':
      case 'team_cancel_job':
        if (!this.scopedTeamTool)
          fail('UNSUPPORTED', 'Team coordination requires the Coordinator Host.');
        return this.evidence(await this.scopedTeamTool(grant, request.tool, args));
      case 'swarm_status':
      case 'swarm_post':
      case 'swarm_read_board':
      case 'swarm_inspect_evidence':
      case 'swarm_models':
      case 'swarm_spawn':
      case 'swarm_switch_model':
      case 'swarm_cancel_turn':
      case 'swarm_kill':
      case 'swarm_schedule':
      case 'swarm_overview_update':
      case 'swarm_land_plan':
      case 'swarm_land_execute':
        if (!this.scopedSwarmTool)
          fail('UNSUPPORTED', 'Swarm collaboration requires the Coordinator Host.');
        return this.evidence(await this.scopedSwarmTool(grant, request.tool, args));
      case 'mcp_call': {
        const policyFn = approvedOperation
          ? (this.approvalResourcePolicy ?? this.scopedResourcePolicy)
          : this.scopedResourcePolicy;
        const invokeFn = approvedOperation
          ? (this.approvalResourceTool ?? this.scopedResourceTool)
          : this.scopedResourceTool;
        if (!invokeFn || !policyFn)
          fail('UNSUPPORTED', 'Managed extensions require the Coordinator Host.');
        const policy = policyFn(grant, request.tool, args);
        void policy;
        return this.mutate(
          ctx,
          request.tool,
          args,
          () => invokeFn(grant, request.tool, args),
          approvedOperation,
          false,
          request.source,
        );
      }
      case 'skills_install':
      case 'skills_install_cancel':
        if (!this.scopedResourceTool)
          fail('UNSUPPORTED', 'Managed skill installation requires the Coordinator Host.');
        return this.mutate(ctx, request.tool, args, () =>
          this.scopedResourceTool!(grant, request.tool, args, () => {
            // Downloads and browser authentication can outlive this tool call.
            // The Coordinator checks this again immediately before committing.
            this.assertMutationAuthority(grant, approvedOperation);
            if (grant.id !== 'local-owner') {
              if (this.store.revoked(grant.id))
                fail('GRANT_REVOKED', 'The skill installation session is no longer authorized.');
              this.checkGrantLifetime(grant);
            }
            this.checkMode(grant, 'execute');
            if (this.closed || this.maintenance)
              fail('BUSY', 'The workspace is closing or under maintenance.');
          }), approvedOperation, false, request.source);
      case 'skills_install_status':
      case 'extensions_list':
      case 'skills_read':
      case 'host_conversation_read':
      case 'call_result_read':
      case 'history_search':
      case 'history_read':
      case 'memory_list':
      case 'memory_read':
        if (!this.scopedResourceTool)
          fail('UNSUPPORTED', 'Managed extensions require the Coordinator Host.');
        return this.evidence(await this.scopedResourceTool(grant, request.tool, args));
      case 'memory_upsert':
      case 'memory_revert':
        if (!this.scopedResourceTool)
          fail('UNSUPPORTED', 'Persistent memory requires the Coordinator Host.');
        if (grant.permission_mode === 'read_only')
          fail('SCOPE_DENIED', 'Persistent memory cannot be modified in read-only mode.');
        if (isUnattendedSwarmWorker(grant))
          fail(
            'SCOPE_DENIED',
            'Unattended Swarm workers have read-only access to persistent memory; propose durable lessons to @coordinator on the Swarm board.',
          );
        this.assertMutationAuthority(grant, approvedOperation);
        return this.evidence(await this.scopedResourceTool(grant, request.tool, args));
      case 'documents_read': {
        const checkDocumentGrant = () => {
          if (this.closed) fail('CANCELLED', 'Host closed before the document could be read.');
          if (grant.id !== 'local-owner') {
            if (this.store.revoked(grant.id)) fail('GRANT_REVOKED', 'Session authorization was revoked during document reading.');
            this.checkGrantLifetime(grant);
          }
          this.checkMode(grant, 'read');
        };
        checkDocumentGrant();
        let result;
        if (args.artifact_id) {
          if (!this.scopedResourceTool) fail('NOT_FOUND', 'Document attachments require the Coordinator Host.');
          result = await this.scopedResourceTool(grant, request.tool, args, checkDocumentGrant);
        } else {
          const input = String(args.path);
          const nodeAccess = canReadExternalMedia(grant);
          const insideCheckout =
            path.isAbsolute(input) &&
            inside(
              process.platform === 'win32' ? ctx.root.toLowerCase() : ctx.root,
              process.platform === 'win32' ? path.resolve(input).toLowerCase() : path.resolve(input),
            );
          const isExternalAbsolute = path.isAbsolute(input) && !insideCheckout;
          let projectPath: string | undefined;
          let filename: string;
          if (isExternalAbsolute) {
            if (!nodeAccess) fail('SCOPE_DENIED', 'Use an ordinary project-relative path.');
            filename = await ctx.files.resolveExternalReadFile(input, {
              protectedDirs: [this.config.state_dir],
            });
          } else {
            projectPath = path.isAbsolute(input) ? path.relative(ctx.root, input) : input;
            filename = await ctx.files.resolve(projectPath);
          }
          result = await this.documents.read({ filename, name: path.basename(filename) }, args, checkDocumentGrant);
          if (isExternalAbsolute) {
            if (
              (await ctx.files.resolveExternalReadFile(input, {
                protectedDirs: [this.config.state_dir],
              })) !== filename
            ) {
              fail('VERSION_CONFLICT', 'The document path changed during reading.');
            }
          } else if (projectPath !== undefined && (await ctx.files.resolve(projectPath)) !== filename) {
            fail('VERSION_CONFLICT', 'The document path changed during reading.');
          }
        }
        checkDocumentGrant();
        const { frames: _frames, content: _content, ...metadata } = result as Record<string, unknown>;
        this.store.event(grant.id, null, 'documents.read', metadata);
        return this.evidence(result);
      }
      case 'media_read': {
        const checkMediaGrant = () => {
          if (this.closed) fail('CANCELLED', 'Host closed before media could be read.');
          if (grant.id !== 'local-owner') {
            if (this.store.revoked(grant.id))
              fail('GRANT_REVOKED', 'Session capability was revoked before media reading.');
            this.checkGrantLifetime(grant);
          }
          this.checkMode(grant, 'read');
        };
        checkMediaGrant();
        let filename: string;
        let displayPath: string;
        let sourceName: string;
        let artifactId: string | undefined;
        let expectedSha256: string | undefined;
        let verifyPath: () => Promise<boolean>;
        if (typeof args.artifact_id === 'string') {
          if (!this.grantHasArtifact(grant, args.artifact_id))
            fail('SCOPE_DENIED', 'Artifact is not granted to this session.');
          if (!this.scopedResourceTool)
            fail('NOT_FOUND', 'Media attachments require the Coordinator Host.');
          const loaded = (await this.scopedResourceTool(
            grant,
            request.tool,
            args,
            checkMediaGrant,
          )) as { filename: string; name: string; sha256: string; artifact_id: string };
          filename = loaded.filename;
          sourceName = loaded.name;
          displayPath = loaded.name;
          artifactId = loaded.artifact_id;
          expectedSha256 = loaded.sha256;
          verifyPath = async () => {
            checkMediaGrant();
            return this.grantHasArtifact(grant, loaded.artifact_id);
          };
        } else {
          const rawPath = String(args.path);
          const nodeAccess = canReadExternalMedia(grant);
          const insideCheckout =
            path.isAbsolute(rawPath) &&
            inside(
              process.platform === 'win32' ? ctx.root.toLowerCase() : ctx.root,
              process.platform === 'win32' ? path.resolve(rawPath).toLowerCase() : path.resolve(rawPath),
            );
          if (path.isAbsolute(rawPath) && !insideCheckout) {
            if (!nodeAccess) fail('SCOPE_DENIED', 'Use an ordinary project-relative path.');
            filename = await ctx.files.resolveExternalReadFile(rawPath, {
              protectedDirs: [this.config.state_dir],
            });
            displayPath = filename;
            sourceName = path.basename(filename);
            verifyPath = async () =>
              (await ctx.files.resolveExternalReadFile(rawPath, {
                protectedDirs: [this.config.state_dir],
              })) === filename;
          } else {
            const rel = path.isAbsolute(rawPath) ? path.relative(ctx.root, rawPath) : rawPath;
            filename = await ctx.files.resolve(rel);
            displayPath = rel.replaceAll('\\', '/');
            sourceName = path.basename(filename);
            verifyPath = async () => (await ctx.files.resolve(rel)) === filename;
          }
        }
        const inspected = await this.media.inspectMedia(
          {
            filename,
            displayPath,
            sourceName,
            ...(artifactId ? { artifactId } : {}),
            ...(expectedSha256 ? { expectedSha256 } : {}),
            files: ctx.files,
          },
          args,
          {
            nativeStage: Boolean(context?.media_stage),
            beforeStart: checkMediaGrant,
            verifyPath,
          },
        );
        checkMediaGrant();
        const stageTicket = inspected.staging
          ? this.issueMediaStageTicket(grant, inspected.staging)
          : undefined;
        const payload = {
          ...inspected.metadata,
          ...(stageTicket ? { stage_ticket: stageTicket } : {}),
        };
        this.store.event(grant.id, null, 'media.read', {
          tool: 'media_read',
          source_path: payload.source_path,
          ...(payload.artifact_id ? { artifact_id: payload.artifact_id } : {}),
          media_kind: payload.media_kind,
          mime_type: payload.mime_type,
          bytes: payload.bytes,
          sha256: payload.sha256,
          duration_ms: payload.duration_ms,
          staged: Boolean(stageTicket),
        });
        const evidence = this.evidence(payload);
        Object.defineProperty(evidence, INTERNAL_MEDIA_SOURCE, {
          value: {
            filename,
            ...(artifactId ? { artifact_id: artifactId } : {}),
            source_path: payload.source_path,
            media_kind: payload.media_kind,
            mime_type: payload.mime_type,
            bytes: payload.bytes,
            sha256: payload.sha256,
            duration_ms: payload.duration_ms,
            has_audio: payload.has_audio,
            has_video: payload.has_video,
            ...(payload.width !== undefined ? { width: payload.width } : {}),
            ...(payload.height !== undefined ? { height: payload.height } : {}),
          } satisfies InternalMediaSourceMeta,
          enumerable: false,
        });
        return evidence;
      }
      case 'images_read':
      case 'video_frames': {
        const checkMediaGrant = () => {
          if (this.closed) fail('CANCELLED', 'Host closed before media could be read.');
          if (this.store.revoked(grant.id)) fail('GRANT_REVOKED', 'Session capability was revoked before media reading.');
          this.checkGrantLifetime(grant);
          this.checkMode(grant, 'read');
        };
        const externalAccess = {
          allowExternal: canReadExternalMedia(grant),
          protectedDirs: [this.config.state_dir],
        };
        const result = request.tool === 'images_read'
          ? await this.media.images(args, checkMediaGrant, ctx.files, externalAccess)
          : await this.media.video(args, checkMediaGrant, ctx.files, externalAccess);
        if (this.closed) fail('CANCELLED', 'Host closed before media could be returned.');
        if (this.store.revoked(grant.id)) fail('GRANT_REVOKED', 'Session capability was revoked during media reading.');
        this.checkGrantLifetime(grant);
        this.checkMode(grant, 'read');
        this.store.event(grant.id, null, 'media.read', {
          tool: request.tool,
          frames: result.frames.map(({ image_base64: _image, ...metadata }) => metadata),
        });
        return this.evidence(result);
      }
      case 'visual_capture': {
        const result = await this.visual.capture(
          grant,
          args as unknown as Parameters<VisualBrowser['capture']>[1],
        );
        this.store.event(grant.id, null, 'visual.captured', {
          origin: new URL(result.url).origin,
          frames: result.frames.map(({ offset_ms, sha256, bytes }) => ({
            offset_ms,
            sha256,
            bytes,
          })),
        });
        return this.evidence(result);
      }
      case 'browser_action':
      case 'browser_batch':
      case 'browser_eval':
      case 'browser_emulate':
      case 'browser_open':
      case 'browser_navigate': {
        if (!this.scopedResourceTool)
          fail('NOT_FOUND', 'Resource tools require the Coordinator Host.');
        const upload = request.tool === 'browser_action' || request.tool === 'browser_batch'
          ? await this.browserUploadPolicy(ctx, args, approvedOperation) : undefined;
        return this.mutate(
          ctx,
          request.tool,
          args,
          () =>
            this.scopedResourceTool!(grant, request.tool, args, () => {
              upload?.assertCurrent();
              this.assertMutationAuthority(grant, approvedOperation);
              this.checkMode(grant, 'execute');
              if (this.closed || this.maintenance)
                fail('BUSY', 'The workspace is closing or under maintenance.');
            }, upload && { approvedUploadPaths: upload.approvedUploadPaths }),
          approvedOperation,
          upload?.requireApproval,
          request.source,
          upload?.extra,
        );
      }
      case 'browser_snapshot':
      case 'browser_tabs':
      case 'browser_release':
      case 'browser_screenshot':
      case 'artifacts_read':
        if (!this.scopedResourceTool)
          fail('NOT_FOUND', 'Resource tools require the Coordinator Host.');
        return this.evidence(await this.scopedResourceTool(grant, request.tool, args));
      case 'artifacts_save': {
        if (!this.scopedResourceTool)
          fail('NOT_FOUND', 'Resource tools require the Coordinator Host.');
        const artifactId = String(args.artifact_id);
        if (!this.grantHasArtifact(grant, artifactId))
          fail('SCOPE_DENIED', 'This artifact is not granted to this Agent session.');
        return this.mutate(
          ctx,
          request.tool,
          args,
          async () => {
            const loaded = (await this.scopedResourceTool!(grant, request.tool, args, () => {
              if (!this.grantHasArtifact(grant, artifactId))
                fail('SCOPE_DENIED', 'This artifact is not granted to this Agent session.');
            })) as {
              info: {
                id: string;
                name?: string;
                mime_type?: string;
                kind?: string;
                bytes: number;
                hash: string;
              };
              bytes: Buffer;
            };
            const saved = await ctx.files.writeBinary(String(args.path), loaded.bytes, {
              overwrite: args.overwrite === true,
            });
            return {
              checkout_id: ctx.checkout_id,
              artifact_id: loaded.info.id,
              name: loaded.info.name ?? loaded.info.id,
              mime_type: loaded.info.mime_type ?? 'application/octet-stream',
              kind: loaded.info.kind ?? 'file',
              path: saved.path,
              bytes: saved.bytes,
              sha256: loaded.info.hash,
              created: saved.created,
              overwritten: saved.overwritten,
            };
          },
          approvedOperation,
          false,
          request.source,
        );
      }
      case 'git_status':
        return this.evidence({
          ...(await gitStatus(ctx.files)),
          checkout_id: ctx.checkout_id,
          execution_node: this.config.node_id,
        });
      case 'git_diff':
        return this.evidence({
          ...(await gitDiff(ctx.files, args.path as string | undefined, Boolean(args.staged))),
          checkout_id: ctx.checkout_id,
          execution_node: this.config.node_id,
        });
      case 'rules_read':
        return this.evidence(await ctx.files.rules(String(args.path)));
      case 'changes_get':
        return this.evidence(this.readEvidenceOperation(grant, String(args.operation_id)));
      case 'commands_status': {
        const waitMs = Number(args.wait_ms ?? 0);
        return this.evidence(
          await this.awaitCommandIfRequested(grant, String(args.operation_id), waitMs, true),
        );
      }
      case 'commands_output': {
        const operation = this.readEvidenceOperation(grant, String(args.operation_id));
        if (!['commands_start', 'commands_exec'].includes(operation.tool))
          fail('INVALID_REQUEST', 'Operation is not a command.');
        const output =
          this.commands.running.get(operation.id)?.output() ??
          (operation.result as { stdout?: string; stderr?: string; truncated?: boolean } | null);
        const stdout = output?.stdout ?? '',
          stderr = output?.stderr ?? '',
          out = Number(args.stdout_offset),
          err = Number(args.stderr_offset),
          limit = Number(args.limit);
        return this.evidence({
          operation_id: operation.id,
          status: operation.status,
          stdout: stdout.slice(out, out + limit),
          stderr: stderr.slice(err, err + limit),
          next_stdout_offset: Math.min(stdout.length, out + limit),
          next_stderr_offset: Math.min(stderr.length, err + limit),
          offset_unit: 'utf16_code_units',
          truncated: output?.truncated ?? false,
        });
      }
      case 'workspace_info':
        return this.evidence({
          recovery: {
            blocked: false,
            blocking_operations: [] as Array<{
              operation_id: string;
              tool: string;
              status: string;
              readable: boolean;
            }>,
            next_action: 'none' as const,
          },
          project_name: this.resolvedProjectName(),
          workspace_root: ctx.root,
          ...(ctx.kind !== 'primary' ? { primary_workspace_root: this.config.workspace.root } : {}),
          ...(ctx.subproject_prefix
            ? { worktree_root: ctx.worktree_root, subproject_prefix: ctx.subproject_prefix }
            : {}),
          platform: os.platform(),
          arch: os.arch(),
          session_id: grant.session_id,
          checkout_id: ctx.checkout_id,
          checkout_kind: ctx.kind,
          checkout_generation: ctx.checkout_generation,
          modes: grant.modes,
          permission_mode: grant.permission_mode ?? null,
          native_permissions: grant.native_permissions ?? null,
          execution_scope:
            grant.permission_mode === 'full_access' && !isWorkspaceJailed(grant)
              ? 'execution_node'
              : 'project',
          node_command: await (async () => {
            const effectiveMode = sandboxModeForGrant(
              grant.permission_mode,
              this.config.sandbox_mode,
              isWorkspaceJailed(grant),
            );
            const winRestrictedSandbox =
              process.platform === 'win32' &&
              ((effectiveMode === 'workspace_sandbox' &&
                this.sandboxCapabilities.workspace_sandbox_available) ||
                (effectiveMode === 'strict_offline' &&
                  this.sandboxCapabilities.strict_offline_available));
            const shells = await availableShells();
            const filteredShells = winRestrictedSandbox
              ? shells.filter((shell) => shell.kind !== 'bash' && shell.kind !== 'sh')
              : shells;
            return {
              available: permissionCanUseNodeCommand(grant),
              requires_approval: false,
              platform: os.platform(),
              default_shell: await commandShell(),
              available_shells: filteredShells,
              native_command_guidance:
                'For a single native tool such as ffmpeg or ffprobe, pass its absolute executable or bare PATH name and args directly to commands_exec. Names resolve on this execution node; shell scripts require an explicit shell. Normal stderr is not failure. In a PowerShell script, capture and check each native LASTEXITCODE immediately before filtering output; preserve failures of subsequent PowerShell commands too.' +
                (winRestrictedSandbox
                  ? ' Under Windows workspace_sandbox, use pwsh/powershell/cmd rather than Git Bash (MSYS2 cannot initialize under a restricted token).'
                  : ''),
            };
          })(),
          command_profiles: grant.command_profiles,
          command_slots: this.commands.maxConcurrent,
          command_slots_available: Math.max(
            0,
            this.commands.maxConcurrent - this.commands.running.size,
          ),
          visual_origins: grant.visual_origins,
          browser_ids: grant.browser_ids ?? [],
          browser_resources: this.scopedBrowserInfo?.(grant) ?? [],
          ...(this.scopedToolProfile || grant.swarm
            ? {
                tool_scope: this.toolScopeForGrant(grant),
              }
            : {}),
          ...(() => {
            const mode = sandboxModeForGrant(
              grant.permission_mode,
              this.config.sandbox_mode,
              isWorkspaceJailed(grant),
            );
            const active =
              mode === 'workspace_sandbox'
                ? this.sandboxCapabilities.workspace_sandbox_available
                : mode === 'strict_offline'
                  ? this.sandboxCapabilities.strict_offline_available
                  : false;
            const backend =
              mode === 'host_contained'
                ? process.platform === 'win32'
                  ? 'windows-job-object'
                  : 'posix-process-group'
                : mode === 'strict_offline' && process.platform === 'win32'
                  ? 'windows-appcontainer'
                  : this.sandboxCapabilities.default_backend;
            return {
              native_sandbox: active,
              sandbox: {
                mode,
                backend,
                workspace_sandbox_available: this.sandboxCapabilities.workspace_sandbox_available,
                strict_offline_available: this.sandboxCapabilities.strict_offline_available,
                degraded_reason: this.sandboxCapabilities.degraded_reason,
              },
            };
          })(),
          process_containment:
            process.platform === 'win32' ? 'windows-job-object' : 'posix-process-group',
          protocol_version: PROTOCOL_VERSION,
          agent_context_protocol: 1,
        });
      case 'files_list': {
        const listPath = String(args.path ?? '');
        const listOptions = {
          pattern: args.pattern !== undefined ? String(args.pattern) : undefined,
          include_ignored: args.include_ignored === true,
        };
        const nodeAccess = canReadExternal(grant);
        return this.evidence(
          nodeAccess && path.isAbsolute(listPath)
            ? await ctx.files.listExternal(listPath, Number(args.offset), Number(args.limit), {
                ...listOptions,
                protectedDirs: [this.config.state_dir],
              })
            : await ctx.files.list(listPath, Number(args.offset), Number(args.limit), listOptions),
        );
      }
      case 'files_search': {
        const searchPath = String(args.path ?? '');
        const searchOptions = {
          path: searchPath,
          case_sensitive: args.case_sensitive !== false,
          regex: args.regex === true,
          glob: args.glob !== undefined ? String(args.glob) : undefined,
          context_lines: args.context_lines !== undefined ? Number(args.context_lines) : 0,
          include_ignored: args.include_ignored === true,
          cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
        };
        const nodeAccess = canReadExternal(grant);
        return this.evidence(
          nodeAccess && path.isAbsolute(searchPath)
            ? await ctx.files.searchExternal(searchPath, String(args.query), Number(args.limit), {
                ...searchOptions,
                protectedDirs: [this.config.state_dir],
              })
            : await ctx.files.search(String(args.query), Number(args.limit), searchOptions),
        );
      }
      case 'files_stat': {
        const nodeAccess = canReadExternal(grant);
        const externalOptions = { protectedDirs: [this.config.state_dir] };
        const includeHash = args.include_hash !== false;
        const rawPaths = args.paths as string[];
        const results = new Array<Record<string, unknown>>(rawPaths.length);
        let next = 0;
        const worker = async () => {
          while (next < rawPaths.length) {
            const idx = next++;
            const name = rawPaths[idx];
            const isExternal = nodeAccess && path.isAbsolute(name);
            try {
              const entry = isExternal
                ? await ctx.files.statExternalOne(name, includeHash, externalOptions)
                : await ctx.files.statOne(name, includeHash);
              results[idx] = { ...entry };
            } catch (error) {
              results[idx] = {
                path: name,
                exists: null,
                kind: 'error',
                error: publicError(error),
              };
            }
          }
        };
        const workers = Math.min(16, rawPaths.length);
        await Promise.all(Array.from({ length: workers }, () => worker()));
        this.store.event(grant.id, null, 'files.stat', {
          count: results.length,
        });
        return this.evidence({ entries: results });
      }
      case 'files_read': {
        const isItemsMode = Array.isArray(args.items);
        const continueOnError = isItemsMode && args.continue_on_error === true;
        const sharedRange = args.range as Parameters<Files['readRange']>[1] | undefined;
        if (
          !isItemsMode &&
          (args.paths as string[]).length > 1 &&
          (sharedRange?.start_offset !== undefined || sharedRange?.expected_hash !== undefined)
        )
          fail(
            'INVALID_REQUEST',
            'Range continuation or expected_hash requires one file path. Read each file separately with its own next_offset and hash.',
          );
        const requests: Array<{
          path: string;
          range?: Parameters<Files['readRange']>[1];
          if_none_match?: string;
        }> = isItemsMode
          ? (args.items as Array<{
              path: string;
              range?: Parameters<Files['readRange']>[1];
              if_none_match?: string;
            }>)
          : (args.paths as string[]).map((name) => ({ path: name, range: sharedRange }));
        const nodeAccess = canReadExternal(grant);
        const externalOptions = { protectedDirs: [this.config.state_dir] };
        type ReadOutcome =
          | { ok: true; file: Record<string, unknown>; transferredBytes: number }
          | { ok: false; path: string; error: unknown };
        const outcomes = new Array<ReadOutcome>(requests.length);
        let next = 0;
        const worker = async () => {
          while (next < requests.length) {
            const idx = next++;
            const req = requests[idx];
            const isExternal = nodeAccess && path.isAbsolute(req.path);
            try {
              const raw = req.range
                ? req.if_none_match !== undefined
                  ? isExternal
                    ? await ctx.files.readRangeExternalConditional(
                        req.path,
                        req.range,
                        req.if_none_match,
                        externalOptions,
                      )
                    : await ctx.files.readRangeConditional(req.path, req.range, req.if_none_match)
                  : isExternal
                    ? await ctx.files.readRangeExternal(req.path, req.range, externalOptions)
                    : await ctx.files.readRange(req.path, req.range)
                : req.if_none_match !== undefined
                  ? isExternal
                    ? await ctx.files.readExternalConditional(
                        req.path,
                        req.if_none_match,
                        externalOptions,
                      )
                    : await ctx.files.readConditional(req.path, req.if_none_match)
                  : isExternal
                    ? await ctx.files.readExternal(req.path, externalOptions)
                    : await ctx.files.read(req.path);
              const fileObj = raw as Record<string, unknown>;
              const notModified = fileObj.not_modified === true;
              const transferredBytes = notModified
                ? 0
                : req.range
                  ? Buffer.byteLength(String(fileObj.content ?? ''), 'utf8')
                  : Number(fileObj.bytes ?? 0);
              outcomes[idx] = {
                ok: true,
                file: isItemsMode && !notModified ? { status: 'ok', ...fileObj } : fileObj,
                transferredBytes,
              };
            } catch (error) {
              outcomes[idx] = { ok: false, path: req.path, error };
            }
          }
        };
        const workers = Math.min(6, requests.length);
        await Promise.all(Array.from({ length: workers }, () => worker()));
        const files: Array<Record<string, unknown>> = [];
        const auditFiles: Array<{ path: string; hash: string | null }> = [];
        let size = 0;
        for (const outcome of outcomes) {
          if (!outcome.ok) {
            if (!continueOnError) throw outcome.error;
            files.push({
              path: outcome.path,
              status: 'error',
              error: publicError(outcome.error),
            });
            continue;
          }
          if (size + outcome.transferredBytes > 2 * 1024 * 1024) {
            if (!continueOnError) fail('OUTPUT_LIMIT', 'Batch read is limited to 2 MiB.');
            files.push({
              path: String(outcome.file.path),
              status: 'error',
              error: {
                code: 'OUTPUT_LIMIT',
                message: 'Batch read is limited to 2 MiB.',
              },
            });
            continue;
          }
          size += outcome.transferredBytes;
          files.push(outcome.file);
          auditFiles.push({
            path: String(outcome.file.path),
            hash: typeof outcome.file.hash === 'string' ? outcome.file.hash : null,
          });
        }
        if (grant.swarm) {
          for (const file of files) {
            if (typeof file.hash !== 'string' || typeof file.path !== 'string' || path.isAbsolute(file.path)) continue;
            const range = file.range as { start_line: number; end_line: number } | undefined;
            this.recentSwarmReads.push({ grant_id: grant.id, path: file.path, sha256: file.hash,
              ...(range ? { start_line: range.start_line, end_line: range.end_line } : {}) });
          }
          if (this.recentSwarmReads.length > 512) this.recentSwarmReads.splice(0, this.recentSwarmReads.length - 512);
        } else {
          this.store.event(grant.id, null, 'files.read', { files: auditFiles });
        }
        return this.evidence({ files });
      }
      case 'changes_preview': {
        const prepared = await ctx.files.prepareReplacements(
          args.files as Parameters<Files['prepareReplacements']>[0],
          { allowExternal: canReadExternal(grant), protectedDirs: [this.config.state_dir] },
        );
        return this.evidence({
          checkout_id: ctx.checkout_id,
          files: prepared.map((file) => ({
            path: file.path,
            diff: file.diff.slice(0, 50000),
            diff_truncated: file.diff.length > 50000,
            new_hash: file.after === null ? null : hash(file.after),
            ...(file.after === null ? { deleted: true } : {}),
            ...(file.external ? { external: true } : {}),
          })),
        });
      }
      case 'changes_apply': {
        const fileArgs = args.files as Parameters<Files['prepareReplacements']>[0];
        let mutationOptions: MutationAccessOptions = {
          allowExternal: canWriteExternalDirectly(grant) || Boolean(approvedOperation),
          protectedDirs: [this.config.state_dir],
        };
        let requireApproval = false;
        let approvalExtra: ApprovalPreview | undefined;
        const existingOp =
          !approvedOperation && typeof args.idempotency_key === 'string'
            ? this.store.lookup(grant.id, args.idempotency_key)
            : null;
        if (
          !existingOp &&
          !approvedOperation &&
          !canWriteExternalDirectly(grant) &&
          canRequestExternalWriteApproval(grant) &&
          fileArgs.some((item) => path.isAbsolute(item.path))
        ) {
          const prepared = await ctx.files.prepareReplacements(fileArgs, {
            allowExternal: true,
            protectedDirs: [this.config.state_dir],
          });
          const externalFiles = prepared.filter((item) => item.external);
          if (externalFiles.length > 0) {
            requireApproval = true;
            approvalExtra = {
              approval_reason: 'external_write',
              external_paths: externalFiles.map((file) => file.path),
              preview_files: prepared.map((file) => ({
                path: file.path,
                external: Boolean(file.external),
                created: file.before === null,
                deleted: file.after === null,
                diff: file.diff.slice(0, 12000),
                diff_truncated: file.diff.length > 12000,
              })),
            };
          } else {
            mutationOptions = { allowExternal: true, protectedDirs: [this.config.state_dir] };
          }
        }
        return this.mutate(
          ctx,
          request.tool,
          args,
          async (operationId) => {
            const prepared = await ctx.files.prepareReplacements(fileArgs, mutationOptions);
            const result = await ctx.files.apply(prepared, operationId, this.store, mutationOptions);
            return {
              checkout_id: ctx.checkout_id,
              files: result.files,
            };
          },
          approvedOperation,
          requireApproval,
          request.source,
          approvalExtra,
        );
      }
      case 'changes_restore': {
        const originalOp = this.resolveRestoreOperation(ctx, String(args.operation_id));
        const origCheckoutId = originalOp.checkout_id ?? PRIMARY_CHECKOUT_ID;
        if (grant.id !== 'local-owner') {
          if (
            origCheckoutId !== ctx.checkout_id ||
            (originalOp.checkout_generation != null &&
              originalOp.checkout_generation !== ctx.checkout_generation)
          ) {
            fail('SCOPE_DENIED', 'Cannot restore changes from a different checkout or generation.');
          }
        }
        const restoreCtx =
          grant.id === 'local-owner' && origCheckoutId !== ctx.checkout_id
            ? await this.checkouts.resolveContext(
                this.grantWithBoundCheckoutLease(grant),
                origCheckoutId,
              )
            : ctx;
        if (
          originalOp.checkout_generation != null &&
          restoreCtx.checkout_generation !== originalOp.checkout_generation
        ) {
          fail('CHECKOUT_MOVED', 'Original checkout generation changed; restore aborted.');
        }
        const originalChanges = this.store.changes(originalOp.id);
        const externalRestorePaths = originalChanges
          .map((c) => String(c.path))
          .filter((p) => path.isAbsolute(p));
        const hasExternal = externalRestorePaths.length > 0;
        const restoreMutationOptions: MutationAccessOptions = {
          allowExternal: canWriteExternalDirectly(grant) || Boolean(approvedOperation),
          protectedDirs: [this.config.state_dir],
        };
        let requireApproval = false;
        let approvalExtra: ApprovalPreview | undefined;
        const existingOp =
          !approvedOperation && typeof args.idempotency_key === 'string'
            ? this.store.lookup(grant.id, args.idempotency_key)
            : null;
        if (hasExternal && !existingOp && !approvedOperation && !canWriteExternalDirectly(grant)) {
          if (!canRequestExternalWriteApproval(grant))
            fail('SCOPE_DENIED', 'Use an ordinary project-relative path.');
          if (originalOp.tool !== 'changes_apply' || originalOp.status !== 'succeeded')
            fail(
              'STATE_UNKNOWN',
              'P0 restore requires a completed apply operation from this session.',
            );
          const preflightReadOptions: MutationAccessOptions = {
            allowExternal: true,
            protectedDirs: [this.config.state_dir],
          };
          const { createTwoFilesPatch } = await import('diff');
          const previewFiles: ExternalWritePreviewFile[] = [];
          for (const change of originalChanges) {
            const filename = String(change.path);
            let current: Buffer | null;
            try {
              current = await restoreCtx.files.readBytesForMutation(filename, preflightReadOptions);
            } catch (error) {
              if ((error as { code?: string }).code === 'NOT_FOUND') current = null;
              else throw error;
            }
            const currentHash = current === null ? 'absent' : hash(current);
            if (currentHash !== change.after_hash)
              fail('VERSION_CONFLICT', 'User edits after this change must be preserved.');
            const before =
              change.before_bytes === null ? null : Buffer.from(change.before_bytes as Uint8Array);
            let diff = '';
            try {
              diff = createTwoFilesPatch(
                filename,
                filename,
                current === null ? '' : decodeTextBytes(current).content,
                before === null ? '' : decodeTextBytes(before).content,
              );
            } catch {
              diff = '';
            }
            previewFiles.push({
              path: filename,
              external: path.isAbsolute(filename),
              created: current === null && before !== null,
              deleted: before === null,
              diff: diff.slice(0, 12000),
              diff_truncated: diff.length > 12000,
            });
          }
          requireApproval = true;
          approvalExtra = {
            approval_reason: 'external_write',
            external_paths: externalRestorePaths,
            preview_files: previewFiles,
          };
        }
        return this.mutate(
          restoreCtx,
          request.tool,
          args,
          async (operationId) => {
            if (originalOp.tool !== 'changes_apply' || originalOp.status !== 'succeeded')
              fail(
                'STATE_UNKNOWN',
                'P0 restore requires a completed apply operation from this session.',
              );
            const changes = this.store.changes(originalOp.id);
            const readCurrentOptional = async (filename: string): Promise<Buffer | null> => {
              try {
                return await restoreCtx.files.readBytesForMutation(filename, restoreMutationOptions);
              } catch (error) {
                if ((error as { code?: string }).code === 'NOT_FOUND') return null;
                throw error;
              }
            };
            for (const change of changes) {
              const current = await readCurrentOptional(String(change.path));
              const currentHash = current === null ? 'absent' : hash(current);
              if (currentHash !== change.after_hash)
                fail('VERSION_CONFLICT', 'User edits after this change must be preserved.');
            }
            for (const change of changes) {
              const filename = String(change.path);
              const current = await readCurrentOptional(filename);
              const before =
                change.before_bytes === null
                  ? null
                  : Buffer.from(change.before_bytes as Uint8Array);
              this.store.db
                .prepare('INSERT INTO file_changes VALUES(?,?,?,?,?)')
                .run(
                  operationId,
                  filename,
                  current,
                  before === null ? 'absent' : hash(before),
                  'prepared',
                );
              const expectedCurrent =
                change.after_hash === 'absent' ? null : String(change.after_hash);
              await restoreCtx.files.replace(
                filename,
                expectedCurrent,
                before,
                restoreMutationOptions,
              );
              this.store.db
                .prepare("UPDATE file_changes SET status='applied' WHERE operation_id=? AND path=?")
                .run(operationId, filename);
            }
            return {
              checkout_id: restoreCtx.checkout_id,
              restored_operation_id: originalOp.id,
              files: changes.map((item) => String(item.path)),
            };
          },
          approvedOperation,
          requireApproval,
          request.source,
          approvalExtra,
        );
      }
      case 'commands_start': {
        if (this.maintenance) fail('BUSY', 'Workspace state is being backed up.');
        const profileId = String(args.profile_id);
        if (!grant.command_profiles.includes(profileId))
          fail('SCOPE_DENIED', 'Command profile is not authorized.');
        const profile = this.config.command_profiles.find((item) => item.id === profileId)!;
        const record = this.store.create(
          grant.id,
          request.tool,
          String(args.idempotency_key),
          args,
          args,
          request.source,
          { id: ctx.checkout_id, generation: ctx.checkout_generation },
        );
        if (!record.fresh && record.operation.id !== approvedOperation)
          return this.evidence(await this.awaitCommandIfRequested(grant, record.operation.id, waitMs));
        if (
          this.checkoutBusy.has(ctx.physical_key) ||
          this.maintenance ||
          this.commands.running.size >= this.commands.maxConcurrent
        ) {
          this.store.finish(record.operation.id, 'failed', {
            executed: false,
            phase: 'workspace_preflight',
            error:
              this.commands.running.size >= this.commands.maxConcurrent
                ? {
                    code: 'BUSY',
                    message: `${this.commands.maxConcurrent} command slots are already occupied.`,
                  }
                : { code: 'BUSY', message: 'Another mutation is active on this checkout.' },
          });
          return this.evidence(this.store.get(record.operation.id, grant.id));
        }
        try {
          this.startCommand(record.operation.id, profile, ctx.root, ctx);
          if (waitMs === 0) {
            this.trackBackgroundCommand(
              grant.id,
              record.operation.id,
              this.summarizeCommandForNotice(args, profile),
            );
          }
        } catch (error) {
          this.store.finish(record.operation.id, 'failed', { error: publicError(error) });
        }
        return this.evidence(await this.awaitCommandIfRequested(grant, record.operation.id, waitMs));
      }
      case 'commands_exec': {
        if (!permissionCanUseNodeCommand(grant))
          fail('SCOPE_DENIED', 'An explicit node execution permission mode is required.');
        if (this.maintenance) fail('BUSY', 'Workspace state is being backed up.');
        const key = String(args.idempotency_key);
        if (!approvedOperation && this.store.lookup(grant.id, key)) {
          // Receipt recovery does not launch a process: its old cwd or executable
          // may already be gone. Keep the same request-identity check as creation.
          const existing = this.store.create(grant.id, request.tool, key, args).operation;
          return this.evidence(await this.awaitCommandIfRequested(grant, existing.id, waitMs));
        }
        const frozen = approvedOperation ? this.store.approvalEnvelope(approvedOperation)?.resolved_command : undefined;
        if (approvedOperation && !frozen && (typeof args.executable !== 'string' || !path.isAbsolute(args.executable)))
          fail('APPROVAL_REVALIDATION_REQUIRED', 'Resolve this command on the execution node for owner review before approving it.');
        const { script: _frozenScript, shell: _frozenShell, ...unfrozenArgs } = args;
        const resolved = await resolveNodeCommand(
          frozen
            ? {
                ...unfrozenArgs,
                executable: frozen.executable,
                cwd: frozen.cwd,
                ...(frozen.prefix_args?.length
                  ? {
                      args: [
                        ...frozen.prefix_args,
                        ...(Array.isArray(args.args) ? args.args : []),
                      ],
                    }
                  : {}),
              }
            : args,
          ctx.root,
          isWorkspaceJailed(grant),
        );
        this.assertMutationAuthority(grant, approvedOperation);
        const record = this.store.create(
          grant.id,
          request.tool,
          key,
          args,
          args,
          request.source,
          { id: ctx.checkout_id, generation: ctx.checkout_generation },
        );
        if (!record.fresh && record.operation.id !== approvedOperation)
          return this.evidence(await this.awaitCommandIfRequested(grant, record.operation.id, waitMs));
        if (
          this.checkoutBusy.has(ctx.physical_key) ||
          this.maintenance ||
          this.commands.running.size >= this.commands.maxConcurrent
        ) {
          this.store.finish(record.operation.id, 'failed', {
            executed: false,
            phase: 'workspace_preflight',
            error:
              this.commands.running.size >= this.commands.maxConcurrent
                ? {
                    code: 'BUSY',
                    message: `${this.commands.maxConcurrent} command slots are already occupied.`,
                  }
                : {
                    code: 'BUSY',
                    message:
                      'This command was not executed because another checkout mutation or maintenance task is active.',
                  },
          });
          return this.evidence(this.store.get(record.operation.id, grant.id));
        }
        if (approvedOperation)
          this.assertApprovalNotRevoked(
            approvedOperation,
            this.store.approvalEnvelope(approvedOperation)!,
          );
        try {
          this.startCommand(record.operation.id, resolved.profile, resolved.cwd, ctx);
          if (waitMs === 0) {
            this.trackBackgroundCommand(
              grant.id,
              record.operation.id,
              this.summarizeCommandForNotice(args, resolved.profile),
            );
          }
        } catch (error) {
          this.store.finish(record.operation.id, 'failed', { error: publicError(error) });
        }
        return this.evidence(await this.awaitCommandIfRequested(grant, record.operation.id, waitMs));
      }
      case 'commands_cancel': {
        const operation = this.store.get(String(args.operation_id), grant.id);
        if (operation.status === 'running') await this.commands.cancel(operation.id);
        return this.evidence(this.store.get(operation.id, grant.id));
      }
      case 'operations_get':
        return this.evidence(this.readEvidenceOperation(grant, String(args.operation_id)));
      case 'operations_lookup': {
        const operation = this.store.lookup(grant.id, String(args.idempotency_key));
        return this.evidence({
          found: operation !== null,
          operation,
          automatic_replay: false,
          guidance: operation
            ? 'Use the recorded status. Unknown or partial results need owner reconciliation.'
            : 'No durable acceptance record for this grant/key. Check versions and reuse the exact original intent/key; do not invent a new key.',
        });
      }
      case 'events_list':
        return this.evidence({
          events: this.store.events(grant.id, Number(args.after), Number(args.limit)),
        });
    }
  }
  private async mutate(
    ctx: CheckoutExecutionContext,
    tool: string,
    args: Record<string, unknown>,
    work: (id: string) => Promise<unknown>,
    approvedOperation?: string,
    requireApproval = false,
    source?: NativeAgentSource,
    approvalExtra?: ApprovalPreview,
  ) {
    const grant = ctx.grant;
    const checkoutMutation =
      tool === 'changes_apply' || tool === 'changes_restore' || tool === 'artifacts_save';
    if (this.maintenance) fail('BUSY', 'Workspace state is being backed up.');
    this.assertMutationAuthority(grant, approvedOperation);
    if (requireApproval && !approvedOperation && isUnattendedSwarmWorker(grant)) {
      fail('SCOPE_DENIED', UNATTENDED_SWARM_APPROVAL_DENIED);
    }
    const intent = executionArguments(tool, args);
    const record = this.store.create(
      grant.id,
      tool,
      String(args.idempotency_key),
      args,
      intent,
      source,
      { id: ctx.checkout_id, generation: ctx.checkout_generation },
    );
    if (!record.fresh && record.operation.id !== approvedOperation)
      return this.evidence(record.operation);
    let conflicts: ReturnType<Host['commandConflicts']>;
    try {
      conflicts = checkoutMutation ? this.commandConflicts(ctx, tool, args) : [];
    } catch (error) {
      this.store.finish(record.operation.id, 'failed', { error: publicError(error) });
      return this.evidence(this.store.get(record.operation.id, grant.id));
    }
    const blocking = conflicts.filter((conflict) => conflict.blocked);
    if ((checkoutMutation && (this.checkoutBusy.has(ctx.physical_key) || blocking.length > 0)) || this.maintenance) {
      this.store.finish(record.operation.id, 'failed', {
        executed:false,phase:'workspace_preflight',
        error: {
          code: 'BUSY',
          message: blocking.length
            ? 'Controlled write is waiting for command operation(s): ' +
              blocking
                .map((conflict) => conflict.operation_id + ' (' + conflict.reason + ')')
                .join('; ')
            : 'Another mutation is active on this checkout.',
        },
        blocking_operations: blocking,
      });
      return this.evidence(this.store.get(record.operation.id, grant.id));
    }
    if (conflicts.length)
      this.store.event(grant.id, record.operation.id, 'operation.command_concurrency', {
        policy: 'controlled_hash_write',
        checkout_id: ctx.checkout_id,
        permission_mode: grant.permission_mode ?? null,
        commands: conflicts,
        risk: conflicts.some((conflict) => conflict.optimistic)
          ? 'Command writes are not bounded; hash checks detect stale file content but do not isolate command side effects.'
          : null,
      });
    if (requireApproval && !approvedOperation) {
      const envelope = this.approvalEnvelope(
        ctx,
        record.operation.id,
        args,
        tool,
        'agent_request',
        undefined,
        approvalExtra,
      );
      this.store.requestApproval(record.operation.id, hash(canonical(envelope)), envelope);
      if (envelope.approval_reason === 'browser_upload' && envelope.browser_upload)
        this.onBrowserUploadPending?.(grant, envelope.browser_upload.browser_id);
      return this.evidence(this.store.get(record.operation.id, grant.id));
    }
    if (checkoutMutation) this.checkoutBusy.set(ctx.physical_key, record.operation.id);
    let liveResult: unknown;
    let hasLiveResult = false;
    try {
      this.store.finish(record.operation.id, 'running', null);
      const result = await work(record.operation.id);
      // MCP errors do not prove that a third-party service rolled back side effects.
      const uncertainMcp =
        tool === 'mcp_call' &&
        (result as { effect_status?: string } | null)?.effect_status === 'unknown';
      this.store.finish(record.operation.id, uncertainMcp ? 'unknown' : 'succeeded', result);
      if (!uncertainMcp && (tool === 'browser_action' || tool === 'browser_batch')) {
        liveResult = result;
        hasLiveResult = true;
      }
    } catch (error) {
      const changes = this.store.changes(record.operation.id);
      this.store.finish(
        record.operation.id,
        ['BROWSER_EFFECT_UNKNOWN', 'MCP_EFFECT_UNKNOWN', 'TRANSPORT_UNKNOWN'].includes(
          publicError(error).code,
        )
          ? 'unknown'
          : changes.length
            ? 'partial'
            : 'failed',
        {
          error: publicError(error),
          files: changes.map((item) => ({ path: item.path, status: item.status })),
        },
      );
    } finally {
      if (checkoutMutation && this.checkoutBusy.get(ctx.physical_key) === record.operation.id) {
        this.checkoutBusy.delete(ctx.physical_key);
      }
    }
    const op = this.store.get(record.operation.id, grant.id);
    return this.evidence(hasLiveResult ? { ...op, result: liveResult } : op);
  }
  async listen() {
    const server = createServer(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      const send = (status: number, body: unknown) => {
        res.writeHead(status);
        res.end(JSON.stringify(body));
      };
      try {
        if (
          req.headers.origin !== undefined ||
          !/^127\.0\.0\.1:\d{1,5}$/.test(req.headers.host ?? '')
        )
          fail('SCOPE_DENIED', 'Only authenticated loopback non-browser requests are accepted.');
        if (req.url === '/health' && req.method === 'GET') {
          send(200, { name: 'crossnode-p0', protocol_version: PROTOCOL_VERSION });
          return;
        }
        const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (parsedUrl.pathname === '/v1/media-stream' && req.method === 'GET') {
          const token = req.headers.authorization?.startsWith('Bearer ')
            ? req.headers.authorization.slice(7)
            : '';
          const grant = this.authenticate(token);
          const ticket = parsedUrl.searchParams.get('ticket') ?? '';
          if (!ticket) fail('INVALID_REQUEST', 'Missing media stream ticket.');
          const entry = this.consumeMediaStageTicket(grant, ticket);
          const stat = await fs.lstat(entry.filename).catch((err: NodeJS.ErrnoException) => {
            if (err.code === 'ENOENT') fail('NOT_FOUND', 'Media source file is no longer available.');
            throw err;
          });
          if (
            stat.isSymbolicLink() ||
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.size !== entry.size ||
            stat.mtimeMs !== entry.mtimeMs
          ) {
            fail('VERSION_CONFLICT', 'Media file changed after the staging ticket was issued.');
          }
          res.socket?.setTimeout(60_000);
          res.writeHead(200, {
            'Content-Type': entry.mimeType,
            'Content-Length': String(entry.size),
            'X-Crossnode-Media-Sha256': entry.sha256,
            'Cache-Control': 'no-store',
          });
          const fileStream = createReadStream(entry.filename, { highWaterMark: 65536 });
          await new Promise<void>((resolve, reject) => {
            const cleanup = () => {
              if (!fileStream.destroyed) fileStream.destroy();
            };
            req.once('aborted', cleanup);
            res.once('close', () => {
              cleanup();
              resolve();
            });
            fileStream.on('data', () => {
              res.socket?.setTimeout(60_000);
            });
            fileStream.once('error', (streamErr) => {
              cleanup();
              reject(streamErr);
            });
            fileStream.once('end', () => {
              resolve();
            });
            fileStream.pipe(res);
          }).catch(() => {
            if (!res.destroyed) res.destroy();
          });
          return;
        }
        if (req.url !== '/v1/invoke' || req.method !== 'POST') {
          send(404, { error: { code: 'NOT_FOUND', message: 'Unknown endpoint.' } });
          return;
        }
        const token = req.headers.authorization?.startsWith('Bearer ')
          ? req.headers.authorization.slice(7)
          : '';
        this.authenticate(token);
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json'))
          fail('INVALID_REQUEST', 'JSON content type is required.');
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) fail('OUTPUT_LIMIT', 'Request exceeds 4 MiB.');
          chunks.push(chunk);
        }
        let input: unknown;
        try {
          input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          fail('INVALID_REQUEST', 'Malformed JSON.');
        }
        const mediaStage = req.headers['x-crossnode-media-stage'] === '1';
        const internalDiscovery = req.headers['x-crossnode-internal-discovery'] === '1';
        const parsedInvoke =
          input && typeof input === 'object' && !Array.isArray(input)
            ? (input as { tool?: unknown; arguments?: Record<string, unknown> })
            : null;
        const requestedWaitMs =
          parsedInvoke &&
          ['commands_status', 'commands_exec', 'commands_start'].includes(String(parsedInvoke.tool)) &&
          typeof parsedInvoke.arguments?.wait_ms === 'number'
            ? Math.max(0, Math.min(600_000, Math.trunc(parsedInvoke.arguments.wait_ms)))
            : 0;
        if (requestedWaitMs > 20_000) {
          res.socket?.setTimeout(requestedWaitMs + 15_000);
        } else if (parsedInvoke?.tool === 'media_read') {
          res.socket?.setTimeout(60_000);
        }
        const requestId = req.headers['x-crossnode-request-id'];
        const receiptOffset = req.headers['x-crossnode-receipt-offset'];
        const receiptHash = req.headers['x-crossnode-receipt-sha256'];
        const chunked = req.headers['x-crossnode-result-transport'] === TOOL_RESULT_TRANSPORT;
        if (receiptOffset !== undefined || receiptHash !== undefined) {
          if (!chunked || typeof requestId !== 'string' || typeof receiptHash !== 'string' ||
              !/^[a-f0-9]{64}$/.test(receiptHash) || typeof receiptOffset !== 'string' || !/^(0|[1-9]\d*)$/.test(receiptOffset))
            fail('INVALID_REQUEST', 'A receipt read requires its original identity, hash and offset.');
          // Every bounded read rechecks the original capability, lifetime, scope
          // and arguments. Receiving bytes never grants new execution authority.
          const grant = this.authenticate(token);
          const chunk = this.toolTransportReceipts.readChunk(grant.id, this.leaseScope(grant), requestId,
            input, Number(receiptOffset), receiptHash);
          const encoded = encodeReceiptChunk(chunk.bytes, req.headers['x-crossnode-accept-receipt-encoding'] === TOOL_RESULT_ENCODING);
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream', 'Content-Length': encoded.bytes.length,
            ...(encoded.encoding ? {'X-Crossnode-Receipt-Encoding': encoded.encoding} : {}),
            'X-Crossnode-Result-Transport': TOOL_RESULT_TRANSPORT,
            'X-Crossnode-Receipt-Offset': chunk.offset,
            'X-Crossnode-Receipt-Sha256': chunk.manifest.receipt_sha256,
            'X-Crossnode-Receipt-Total-Bytes': chunk.manifest.total_bytes,
            'X-Crossnode-Chunk-Sha256': chunk.chunk_sha256,
          });
          res.end(encoded.bytes);
          return;
        }
        if (requestId !== undefined && !(mediaStage && parsedInvoke?.tool === 'media_read')) {
          if (typeof requestId !== 'string') fail('INVALID_REQUEST', 'Tool transport identity must be a single value.');
          const grant = this.authenticate(token);
          const scope = this.leaseScope(grant);
          const response = await this.toolTransportReceipts.invoke(grant.id, scope, requestId, input,
            () => this.invoke(token, input, { request_id: requestId, media_stage: mediaStage, internal_discovery: internalDiscovery }));
          const current = this.authenticate(token);
          if (this.leaseScope(current) !== scope)
            fail('SCOPE_DENIED', 'The original tool receipt scope changed.');
          if (chunked && response.status === 200 && response.body.ok) {
            const manifest = this.toolTransportReceipts.describe(grant.id, scope, requestId, input);
            if (manifest.total_bytes > TOOL_RESULT_CHUNK_BYTES) {
              res.setHeader('X-Crossnode-Result-Transport', TOOL_RESULT_TRANSPORT);
              send(200, manifest);
              return;
            }
          }
          send(response.status, response.body);
        } else {
          const effectiveReqId = typeof requestId === 'string' ? requestId : randomUUID();
          const result = await this.invoke(token, input, {
            request_id: effectiveReqId,
            media_stage: mediaStage,
            internal_discovery: internalDiscovery,
          });
          send(200, { ok: true, result });
        }
      } catch (error) {
        const safe = publicError(error);
        send(
          safe.code === 'AUTH_REQUIRED'
            ? 401
            : safe.code === 'SCOPE_DENIED' || safe.code.startsWith('GRANT_')
              ? 403
              : 400,
          { ok: false, error: safe },
        );
      }
    });
    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;
    server.maxHeadersCount = 30;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.config.port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Unexpected server address');
    return 'http://127.0.0.1:' + address.port;
  }
  close(): Promise<void> {
    return (this.closeTask ??= this.closeOwnedWork());
  }
  private async closeOwnedWork() {
    this.closed = true;
    this.interruptWaits();
    this.store.cancelUserInputs(undefined, 'host_closed');
    for (const grantId of this.sessionAuthorities.keys()) if(!this.store.revoked(grantId))this.store.revoke(grantId, 'host_closed');
    this.sessionAuthorities.clear();
    this.sessionCheckoutLeaseEpochs.clear();
    this.sessionProducedArtifacts.clear();
    this.mediaStageTickets.clear();
    this.backgroundCommandsByGrant.clear();
    // Stop session-owned processes before draining HTTP requests which can be
    // waiting for those very processes. Stores remain open until work settles.
    // A remote stop can remain unconfirmed after its local reader has stopped.
    // Retain that error and ownership, but do not strand this project's HTTP
    // server and lock or skip joining another hook that is still using its store.
    const results = await Promise.allSettled([
      ...[...this.shutdownHooks].map((hook) => Promise.resolve().then(hook)),
      Promise.resolve().then(() => this.visual.close()),
      Promise.resolve().then(() => this.media.close()),
      Promise.resolve().then(() => this.documents.close()),
      Promise.resolve().then(() => this.commands.close()),
    ]);
    results.push(...await Promise.allSettled([Promise.resolve().then(async () => {
      if (this.server) {
        this.server.closeIdleConnections();
        await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      }
    })]));
    results.push(...await Promise.allSettled([Promise.resolve().then(() => this.store.close())]));
    results.push(...await Promise.allSettled([Promise.resolve().then(() => this.lock.close())]));
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Project shutdown incomplete: ' + errors.map(String).join('; '));
  }
}

export async function readConfig(filename: string) {
  return hostConfigSchema.parse(JSON.parse(await fs.readFile(filename, 'utf8')));
}
