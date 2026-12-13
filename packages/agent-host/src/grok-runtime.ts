import { spawn } from 'node:child_process';
import { acpSelectIncludes } from './acp-config-options.ts';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { resumeAcpSession } from './acp-session-resume.ts';
import { StringDecoder } from 'node:string_decoder';
import type { DashboardUpdate } from '../../contracts/src/dashboard.ts';
import { CrossnodeError } from '../../contracts/src/index.ts';
import { modelIdentifier } from '../../contracts/src/model-identifier.ts';
import type { GrokNativeMetadata } from './native-metadata.ts';
import {
  grokHomeDirectory,
  prepareGrokChildEnvironment,
  type GrokNativeConfig,
} from './grok-account.ts';
import { classifyGrokRpcError, classifyGrokText } from './grok-diagnostics.ts';
import { GrokDashboardCollector } from './dashboard-grok.ts';
import type { AgentImageInput } from './image-input.ts';
import type { NativeApprovalHandler } from './native-controls.ts';
import type { NativeForkSpec } from './native-fork.ts';
import type {
  NativeInterjectionCapability,
  NativeInterjectionInput,
  NativeInterjectionResult,
} from './native-interjection.ts';
import type { NativeUserInputHandler } from './native-user-input.ts';
import { formatNativeToolRedirectMessage } from './native-tool-redirects.ts';
import { terminateOwned } from './owned-process.ts';
import { parseGrokUsageToQuota } from './quota-grok.ts';
import { SUBAGENT_POLICY_OFF_DENY_REASON } from './subagent-policy.ts';
import {
  SWARM_UNATTENDED_DENY_MESSAGE,
  isNativeInteractivePromptTool,
  isNativeSubagentTool,
  isNativeSwarmOrchestrationTool,
  type SwarmRuntimeControls,
} from './swarm-controls.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_FRAME_BYTES = 32 * 1024 * 1024;
const VALID_ID = /^[A-Za-z0-9._:@/-]{1,200}$/;
const GROK_POISON_ERROR_CODES = new Set([
  'RUNTIME_TRANSPORT_LOST',
  'EXECUTABLE_UNAVAILABLE',
  'ACP_PROTOCOL_INVALID',
  'RUNTIME_FRAME_LIMIT',
  'INTERRUPT_TIMEOUT',
  'RUNTIME_TIMEOUT',
  'RUNTIME_CLOSED',
]);

const validId = (value: unknown): value is string =>
  typeof value === 'string' && VALID_ID.test(value);

const safeLabel = (value: unknown, max = 200): string | null =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
    ? value.trim()
    : null;

function makeError(code: string, message: string): CrossnodeError {
  return new CrossnodeError(code, message);
}

export type GrokMcpServer =
  | {
      name: string;
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    }
  | {
      type: 'http' | 'sse';
      name: string;
      url: string;
      headers: Array<{ name: string; value: string }>;
    };

export type { GrokNativeMetadata };

export interface GrokRuntimeOptions {
  executable: string;
  executableArgs?: string[];
  cwd: string;
  imageOutputDir?: string;
  env?: NodeJS.ProcessEnv;
  mcpConfig?: string;
  mcpServers?: GrokMcpServer[];
  resume?: string;
  fork?: NativeForkSpec;
  initialMode?: 'default' | 'plan';
  model?: string;
  reasoningEffort?: string;
  subagentPolicy?: 'off' | 'balanced' | 'aggressive';
  swarm?: SwarmRuntimeControls;
  nativeControls?: { permission_mode?: string; provider?: string };
  nativeConfig?: GrokNativeConfig;
  nativeApproval?: NativeApprovalHandler;
  nativeUserInput?: NativeUserInputHandler;
  dashboard?: (update: DashboardUpdate) => void;
  onDashboard?: (update: DashboardUpdate) => void;
  onSessionInfo?: (info: { sessionId: string; title: string }) => void;
  progress?: (
    phase: 'starting_cli' | 'initializing_agent' | 'restoring_session' | 'forking_session',
  ) => void;
  signal?: AbortSignal;
  emit?: (event: ObjectValue) => void;
  stderr?: (chunk: Buffer) => void;
  appendSystemPrompt?: string;
  requestTimeoutMs?: number;
  interruptTimeoutMs?: number;
  maxFrameBytes?: number;
}

export interface GrokRuntimePrompt {
  prompt: string;
  mode?: 'default' | 'plan';
  subagentPolicy?: 'off' | 'balanced' | 'aggressive';
  nativeControls?: { permission_mode?: string; provider?: string };
  nativeGoal?: string;
  nativeApproval?: NativeApprovalHandler;
  nativeUserInput?: NativeUserInputHandler;
  images?: AgentImageInput[];
  signal: AbortSignal;
  onSubmissionStarted?: () => void;
  emit: (event: ObjectValue) => void;
}

export interface GrokRuntimeControl {
  action: 'compact';
  instructions?: string;
  signal: AbortSignal;
  emit: (event: ObjectValue) => void;
  onSubmissionStarted?: () => void;
}

export interface GrokRuntimeResult {
  status: string;
  sessionId: string | null;
  reusable: boolean;
  interrupt_receipt?: { cancelled_message_ids: string[]; native_input_id: string };
}

export interface GrokInterruptResult {
  status: 'stopped' | 'unconfirmed' | 'idle';
  reusable: boolean;
  sessionId: string | null;
  cancelledMessageIds: string[];
  reason?: string;
}

export interface GrokRuntime {
  readonly alive: boolean;
  readonly sessionId: string | undefined;
  readonly capabilities: { compact: boolean; plan: boolean };
  readonly interjectionCapability: NativeInterjectionCapability;
  readonly nativeSession: ObjectValue;
  configureTurn(
    settings: {
      model?: string;
      reasoningEffort?: string;
      subagentPolicy?: 'off' | 'balanced' | 'aggressive';
    },
    signal: AbortSignal,
  ): Promise<boolean>;
  readMetadata?(
    selection?: { title?: boolean },
    signal?: AbortSignal,
  ): Promise<GrokNativeMetadata | undefined>;
  interruptCurrent(signal?: AbortSignal): Promise<GrokInterruptResult>;
  interject(input: NativeInterjectionInput): Promise<NativeInterjectionResult>;
  prompt(options: GrokRuntimePrompt): Promise<GrokRuntimeResult>;
  control(options: GrokRuntimeControl): Promise<GrokRuntimeResult>;
  close(): Promise<void>;
}

export type PreparedGrokRuntime = {
  readonly alive: boolean;
  readonly sessionId: undefined;
  activateSession(options: GrokRuntimeOptions): Promise<GrokRuntime>;
  close(): Promise<void>;
};

async function parseMcpConfig(mcpConfigPath: string | undefined): Promise<{
  servers: GrokMcpServer[];
  bridgeNames: string[];
}> {
  if (!mcpConfigPath) return { servers: [], bridgeNames: [] };
  let parsed: unknown;
  try {
    const raw = await fs.readFile(mcpConfigPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return { servers: [], bridgeNames: [] };
  }
  const map = record(parsed) && record(parsed.mcpServers) ? parsed.mcpServers : null;
  if (!map) return { servers: [], bridgeNames: [] };

  const servers: GrokMcpServer[] = [];
  const bridgeNames: string[] = [];
  for (const [name, entry] of Object.entries(map)) {
    if (!record(entry) || !name.trim()) continue;
    bridgeNames.push(name);
    if (typeof entry.url === 'string' && entry.url.trim()) {
      const type = entry.type === 'sse' ? 'sse' : 'http';
      const headersObj = record(entry.headers) ? entry.headers : {};
      const headers = Object.entries(headersObj)
        .filter(([, v]) => typeof v === 'string')
        .map(([k, v]) => ({ name: k, value: String(v) }));
      servers.push({ type, name, url: entry.url.trim(), headers });
    } else if (typeof entry.command === 'string' && entry.command.trim()) {
      const args = Array.isArray(entry.args)
        ? entry.args.filter((a): a is string => typeof a === 'string')
        : [];
      const envObj = record(entry.env) ? entry.env : {};
      const env = Object.entries(envObj)
        .filter(([, v]) => typeof v === 'string')
        .map(([k, v]) => ({ name: k, value: String(v) }));
      servers.push({ name, command: entry.command.trim(), args, env });
    }
  }
  return { servers, bridgeNames };
}

function isCrossnodeBridgeTool(
  rawInput: ObjectValue,
  hasCrossnodeBridge: boolean,
): string | null {
  if (!hasCrossnodeBridge) return null;
  if (rawInput.variant !== 'MCPTool') return null;
  if (typeof rawInput.tool_name !== 'string') return null;
  const trimmed = rawInput.tool_name.trim();
  if (!trimmed || !trimmed.startsWith('crossnode__')) return null;
  return trimmed;
}

function findPermissionOptionByKind(
  options: unknown[],
  preferredKind: string,
): ObjectValue | undefined {
  for (const item of options) {
    if (record(item) && item.kind === preferredKind && validId(item.optionId)) return item;
  }
  return undefined;
}

export interface GrokPermissionGateInput {
  toolName: string | null | undefined;
  isBridge: boolean;
  activePermission: string;
  isCompact?: boolean;
  subagentPolicy?: 'off' | 'balanced' | 'aggressive' | null;
  swarm?: SwarmRuntimeControls;
}

export type GrokPermissionGateDecision =
  | { action: 'allow'; reason: 'CROSSNODE_BRIDGE' | 'FULL_ACCESS' }
  | {
      action: 'deny';
      reason:
        | 'READ_ONLY'
        | 'SWARM_NATIVE_ORCHESTRATION_DENIED'
        | 'SUBAGENT_POLICY_OFF'
        | 'SWARM_UNATTENDED';
      message: string;
    }
  | { action: 'delegate' };

/**
 * Pure permission gate for Grok ACP `session/request_permission` requests.
 * Priority order:
 *   1. Crossnode bridge MCP tools -> allow (`CROSSNODE_BRIDGE`)
 *   2. `read_only` / `crossnode_read_only` / `isCompact` -> deny (`READ_ONLY`) with MCP redirect
 *   3. Swarm orchestration / worktree / schedule / unattended interactive-prompt tools -> deny (`SWARM_NATIVE_ORCHESTRATION_DENIED`)
 *   4. `subagentPolicy === 'off'` or Swarm worker + native subagent tool -> deny (`SUBAGENT_POLICY_OFF`)
 *   5. `full_access` -> allow (`FULL_ACCESS`) — checked BEFORE `swarm.unattended`
 *   6. `swarm.unattended` without `full_access` -> fail-closed deny (`SWARM_UNATTENDED`) with MCP redirect
 *   7. Otherwise -> delegate to Crossnode's `nativeApproval` handler
 */
export function evaluateGrokPermissionGate(
  input: GrokPermissionGateInput,
): GrokPermissionGateDecision {
  if (input.isBridge) {
    return { action: 'allow', reason: 'CROSSNODE_BRIDGE' };
  }

  const toolLabel = input.toolName?.trim() || 'grok_tool';

  if (
    input.isCompact ||
    input.activePermission === 'read_only' ||
    input.activePermission === 'crossnode_read_only'
  ) {
    return {
      action: 'deny',
      reason: 'READ_ONLY',
      message: formatNativeToolRedirectMessage(
        toolLabel,
        'Read-only mode disables native Grok tools; use Crossnode MCP tools instead.',
      ),
    };
  }

  if (input.swarm) {
    if (isNativeSwarmOrchestrationTool(input.toolName)) {
      return {
        action: 'deny',
        reason: 'SWARM_NATIVE_ORCHESTRATION_DENIED',
        message: formatNativeToolRedirectMessage(
          toolLabel,
          `Native Grok orchestration tool "${toolLabel}" is disabled in Crossnode Swarm mode; use Crossnode MCP Swarm tools instead.`,
        ),
      };
    }
    if (input.swarm.unattended && isNativeInteractivePromptTool(input.toolName)) {
      return {
        action: 'deny',
        reason: 'SWARM_NATIVE_ORCHESTRATION_DENIED',
        message: SWARM_UNATTENDED_DENY_MESSAGE,
      };
    }
  }

  if (
    (input.subagentPolicy === 'off' || input.swarm?.role === 'worker') &&
    isNativeSubagentTool(input.toolName)
  ) {
    return {
      action: 'deny',
      reason: 'SUBAGENT_POLICY_OFF',
      message: SUBAGENT_POLICY_OFF_DENY_REASON,
    };
  }

  if (input.activePermission === 'full_access') {
    return { action: 'allow', reason: 'FULL_ACCESS' };
  }

  if (input.swarm?.unattended) {
    return {
      action: 'deny',
      reason: 'SWARM_UNATTENDED',
      message: formatNativeToolRedirectMessage(toolLabel, SWARM_UNATTENDED_DENY_MESSAGE),
    };
  }

  return { action: 'delegate' };
}

export async function readGrokSessionTitle(
  sessionId: string,
  cwd: string | undefined,
  nativeConfig?: GrokNativeConfig | null,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<{ value: string; source: 'provider' } | undefined> {
  if (!validId(sessionId) || signal?.aborted) return undefined;
  const sessionsRoot = path.join(grokHomeDirectory(nativeConfig, env), 'sessions');
  const candidates: string[] = [];
  if (cwd) {
    candidates.push(path.join(sessionsRoot, encodeURIComponent(cwd), sessionId, 'summary.json'));
  }
  try {
    const dirs = await fs.readdir(sessionsRoot, { withFileTypes: true }).catch(() => []);
    for (const d of dirs) {
      if (d.isDirectory()) {
        candidates.push(path.join(sessionsRoot, d.name, sessionId, 'summary.json'));
      }
    }
  } catch {
    // ignore
  }
  for (const file of candidates) {
    if (signal?.aborted) return undefined;
    try {
      const raw = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (record(parsed)) {
        const title = safeLabel(parsed.title ?? parsed.summary, 200);
        if (title) return { value: title, source: 'provider' };
      }
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

function buildPromptBlocks(
  text: string,
  images?: AgentImageInput[],
): Array<ObjectValue> {
  const blocks: Array<ObjectValue> = [];
  if (images && images.length > 0) {
    for (const image of images) {
      if (image.image_base64 && image.mime_type) {
        blocks.push({
          type: 'image',
          data: image.image_base64,
          mimeType: image.mime_type,
        });
      }
    }
  }
  blocks.push({ type: 'text', text });
  return blocks;
}

async function startGrokProcess(
  initialOptions: GrokRuntimeOptions,
  precomputed: {
    executable: string;
    env: NodeJS.ProcessEnv;
    mcpServers?: GrokMcpServer[];
    parkAfterAuth: boolean;
  },
): Promise<{
  readonly alive: boolean;
  activateSession(turnOptions: GrokRuntimeOptions, precomputedMcpServers?: GrokMcpServer[]): Promise<GrokRuntime>;
  close(): Promise<void>;
}> {
  let options: GrokRuntimeOptions = initialOptions;
  const { executable, env } = precomputed;
  // Single-source bridge binding: only trust the exact Crossnode bridge server name when injected.
  let hasCrossnodeBridge = (precomputed.mcpServers ?? []).some((server) => server.name === 'crossnode');

  let requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let interruptTimeoutMs = options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
  let maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  let currentSubagentPolicy = options.subagentPolicy;

  const launchArgs = [...(options.executableArgs ?? []), 'agent', '--no-leader', 'stdio'];
  const child = spawn(executable, launchArgs, {
    cwd: options.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  });

  let nextId = 1;
  let closed = false;
  let poisoned = false;
  let parked = false;
  let closing: Promise<void> | undefined;
  let sessionId: string | undefined;
  let observedSessionTitle: string | null = null;
  let session: ObjectValue = {};
  let initialized: ObjectValue = {};
  let replaying = false;
  let stderrTail = '';
  let buffer = '';
  const decoder = new StringDecoder('utf8');
  const jsonRpcErrors = new WeakSet<object>();

  const pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (cause: unknown) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();

  type TurnTerminalOutcome = {
    status: 'completed' | 'cancelled' | 'failed' | 'unconfirmed';
    stopReason?: string;
    reusable: boolean;
  };
  type ActiveTurn = {
    options: GrokRuntimePrompt;
    abort: AbortController;
    nativeInputId: string;
    cancelling: boolean;
    isCompact: boolean;
    compactionCompleted: boolean;
    blockedTools: string[];
    lastUsage?: ObjectValue;
    promptRequestId?: number;
    cancelTimer?: ReturnType<typeof setTimeout>;
    settled: Promise<TurnTerminalOutcome>;
    resolveSettled: (outcome: TurnTerminalOutcome) => void;
  };
  let active: ActiveTurn | undefined;
  let preparingPrompt = false;
  let configuring = false;
  let quotaRequestSeq = 0;
  let quotaAppliedSeq = 0;
  const pendingPermissions = new Map<string | number, () => void>();

  const cancelAllPendingPermissions = () => {
    for (const [, cancelFn] of pendingPermissions) {
      cancelFn();
    }
    pendingPermissions.clear();
  };

  const currentModel = (): string | undefined => {
    if (Array.isArray(session.configOptions)) {
      const opt = session.configOptions.find(
        (row) => record(row) && (row.id === 'model' || row.category === 'model'),
      );
      if (record(opt) && typeof opt.currentValue === 'string' && opt.currentValue.trim()) {
        return opt.currentValue.trim();
      }
    }
    if (record(session.models) && typeof session.models.currentModelId === 'string') {
      return session.models.currentModelId;
    }
    return undefined;
  };

  const dashboard = new GrokDashboardCollector({
    emit: (update) => {
      if (parked) return;
      (options.dashboard ?? options.onDashboard)?.(update);
    },
    sessionId: () => sessionId,
    model: currentModel,
  });

  const finishPending = (cause: unknown) => {
    cancelAllPendingPermissions();
    for (const [, entry] of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(cause);
    }
    pending.clear();
  };

  const processClosed = new Promise<void>((resolve) => {
    child.once('close', () => {
      closed = true;
      finishPending(
        makeError('RUNTIME_TRANSPORT_LOST', 'Grok CLI process closed unexpectedly.'),
      );
      resolve();
    });
  });

  child.on('error', (cause: NodeJS.ErrnoException) => {
    poisoned = true;
    const code =
      cause.code === 'ENOENT' || cause.code === 'EACCES'
        ? 'EXECUTABLE_UNAVAILABLE'
        : 'RUNTIME_TRANSPORT_LOST';
    finishPending(makeError(code, cause.message));
  });

  child.stdin.on('error', (cause: NodeJS.ErrnoException) => {
    poisoned = true;
    finishPending(makeError('RUNTIME_TRANSPORT_LOST', `Grok CLI stdin error: ${cause.code ?? cause.message}`));
  });

  child.stderr.on('data', (chunk: Buffer) => {
    if (!parked) options.stderr?.(chunk);
    const text = chunk.toString('utf8');
    stderrTail = (stderrTail + text).slice(-16_384);
  });

  const sendFrame = (frame: ObjectValue) => {
    if (closed || poisoned || child.stdin.destroyed || !child.stdin.writable) {
      throw makeError('RUNTIME_TRANSPORT_LOST', 'Grok CLI stdin is closed.');
    }
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  };

  const request = (
    method: string,
    params: ObjectValue,
    timeoutMs: number = requestTimeoutMs,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : makeError('CANCELLED', `Grok ACP request aborted: ${method}`),
      );
    }
    if (closed || poisoned) {
      return Promise.reject(
        makeError('RUNTIME_TRANSPORT_LOST', 'Grok CLI runtime is unavailable.'),
      );
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const settleResolve = (value: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const settleReject = (cause: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(cause);
      };
      const onAbort = () => {
        pending.delete(id);
        settleReject(
          signal?.reason instanceof Error
            ? signal.reason
            : makeError('CANCELLED', `Grok ACP request aborted: ${method}`),
        );
      };
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              pending.delete(id);
              settleReject(makeError('RUNTIME_TIMEOUT', `Grok ACP request timed out: ${method}`));
            }, timeoutMs)
          : undefined;
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      pending.set(id, { resolve: settleResolve, reject: settleReject, timer });
      try {
        sendFrame({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        pending.delete(id);
        settleReject(err);
      }
    });
  };

  const notify = (method: string, params: ObjectValue) => {
    if (closed || poisoned) return;
    try {
      sendFrame({ jsonrpc: '2.0', method, params });
    } catch {
      // ignore on closed transport
    }
  };

  const emitEvent = (event: ObjectValue) => {
    if (parked) return;
    const target = active?.options.emit ?? options.emit;
    if (!target) return;
    if (replaying) {
      target({ ...event, crossnode: { provider: 'grok', replay: true } });
    } else {
      target(event);
    }
  };

  const emitLifecycle = (eventName: string, payload: ObjectValue = {}) => {
    emitEvent({
      method: 'crossnode/grok',
      params: { event: eventName, sessionId: sessionId ?? null, ...payload },
    });
  };

  const handlePermissionRequest = (id: string | number, params: ObjectValue) => {
    const toolCall = record(params.toolCall) ? params.toolCall : {};
    const offered = Array.isArray(params.options) ? params.options : [];
    const rawInput = record(toolCall.rawInput) ? toolCall.rawInput : {};
    const xaiTool =
      record(toolCall._meta) && record(toolCall._meta['x.ai/tool'])
        ? toolCall._meta['x.ai/tool']
        : {};

    const bridgeToolName = isCrossnodeBridgeTool(rawInput, hasCrossnodeBridge);
    const isMcpCall = rawInput.variant === 'MCPTool';
    const mcpToolName =
      typeof rawInput.tool_name === 'string' && rawInput.tool_name.trim()
        ? rawInput.tool_name.trim()
        : null;
    const nativeToolName =
      (isMcpCall ? mcpToolName : null) ??
      safeLabel(xaiTool.name) ??
      safeLabel(toolCall.name) ??
      safeLabel(toolCall.title) ??
      'unknown_tool';

    // Strict allow_once / reject_once selection: never fall back to offered[0] (which could be allow_always).
    const allowOnce = findPermissionOptionByKind(offered, 'allow_once');
    const denyOpt = findPermissionOptionByKind(offered, 'reject_once');

    let replied = false;
    const reply = (outcome: ObjectValue) => {
      if (replied) return;
      replied = true;
      pendingPermissions.delete(id);
      try {
        sendFrame({ jsonrpc: '2.0', id, result: { outcome } });
      } catch {
        // ignore if transport already closed
      }
    };
    const allow = () => {
      if (allowOnce && validId(allowOnce.optionId)) {
        reply({ outcome: 'selected', optionId: allowOnce.optionId });
      } else {
        // Fail closed when the CLI does not offer an explicit one-shot allow_once option.
        reply({ outcome: 'cancelled' });
      }
    };
    const deny = (reason: string, message?: string) => {
      active?.blockedTools.push(nativeToolName);
      emitLifecycle('native_permission_blocked', {
        toolCallId: toolCall.toolCallId ?? null,
        tool: nativeToolName,
        reason,
        ...(message ? { message } : {}),
      });
      if (denyOpt && validId(denyOpt.optionId)) {
        reply({ outcome: 'selected', optionId: denyOpt.optionId });
      } else {
        reply({ outcome: 'cancelled' });
      }
    };

    // 0. If the turn is already cancelling/aborted, immediately cancel the permission request.
    if (active?.cancelling || active?.abort.signal.aborted || active?.options.signal.aborted) {
      reply({ outcome: 'cancelled' });
      return;
    }

    const activePermission =
      active?.options.nativeControls?.permission_mode ??
      options.nativeControls?.permission_mode ??
      'default';
    const activeSubagentPolicy = active?.options.subagentPolicy ?? currentSubagentPolicy;

    const gate = evaluateGrokPermissionGate({
      toolName: nativeToolName,
      isBridge: bridgeToolName !== null,
      activePermission,
      isCompact: Boolean(active?.isCompact),
      subagentPolicy: activeSubagentPolicy,
      swarm: options.swarm,
    });

    if (gate.action === 'allow') {
      allow();
      return;
    }

    if (gate.action === 'deny') {
      deny(gate.reason, gate.message);
      return;
    }

    // 7. Delegate `auto` / `ask` / `default` to Crossnode nativeApproval handler; fail closed if absent.
    const approvalHandler = active?.options.nativeApproval ?? options.nativeApproval;
    if (!approvalHandler) {
      deny('APPROVAL_REQUIRED');
      return;
    }
    const signal = active
      ? AbortSignal.any([active.options.signal, active.abort.signal])
      : new AbortController().signal;
    pendingPermissions.set(id, () => reply({ outcome: 'cancelled' }));
    void approvalHandler(
      {
        request_id: `${sessionId ?? 'grok'}:${String(toolCall.toolCallId ?? id)}`,
        tool_name: nativeToolName,
        input: rawInput,
      },
      signal,
    ).then(
      (decision) => {
        if (replied) return;
        if (decision.behavior === 'allow') allow();
        else deny('USER_DENIED');
      },
      () => {
        if (replied) return;
        deny('APPROVAL_FAILED');
      },
    );
  };

  const handleIncomingFrame = (frame: ObjectValue) => {
    // Agent -> Host JSON-RPC request
    if (
      (typeof frame.id === 'number' || typeof frame.id === 'string') &&
      typeof frame.method === 'string'
    ) {
      if (frame.method === 'session/request_permission' && record(frame.params)) {
        handlePermissionRequest(frame.id, frame.params);
        return;
      }
      try {
        sendFrame({
          jsonrpc: '2.0',
          id: frame.id,
          error: { code: -32601, message: `Unsupported client method: ${frame.method}` },
        });
      } catch {
        // ignore
      }
      return;
    }

    // Host -> Agent JSON-RPC response
    if (typeof frame.id === 'number' && pending.has(frame.id)) {
      const entry = pending.get(frame.id)!;
      pending.delete(frame.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (record(frame.error)) {
        jsonRpcErrors.add(frame.error);
        entry.reject(frame.error);
      } else {
        entry.resolve(frame.result);
      }
      return;
    }

    // Notifications
    const method = typeof frame.method === 'string' ? frame.method : '';
    const params = record(frame.params) ? frame.params : {};

    if (method === 'session/update' && record(params.update)) {
      const update = params.update;
      const kind = update.sessionUpdate;
      if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
        session.configOptions = update.configOptions;
      } else if (kind === 'current_mode_update' && typeof update.currentModeId === 'string') {
        const modes = record(session.modes) ? session.modes : (session.modes = {});
        modes.currentModeId = update.currentModeId;
      } else if (kind === 'session_info_update') {
        const title = safeLabel(update.title);
        if (title && title !== observedSessionTitle) {
          observedSessionTitle = title;
          if (sessionId) options.onSessionInfo?.({ sessionId, title });
        }
      } else if (
        !replaying &&
        (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') &&
        record(update.content) &&
        typeof update.content.text === 'string'
      ) {
        dashboard.onTextDelta(update.content.text);
      }
      emitEvent(frame);
      return;
    }

    if (method === '_x.ai/session_notification' && record(params.update)) {
      const update = params.update;
      const kind = update.sessionUpdate;
      if (kind === 'auto_compact_started') {
        dashboard.onCompacting();
      } else if (kind === 'auto_compact_completed') {
        if (active && (!params.sessionId || params.sessionId === sessionId)) {
          active.compactionCompleted = true;
        }
        dashboard.onCompacted(
          typeof update.tokens_after === 'number' ? update.tokens_after : undefined,
        );
      } else if (kind === 'session_summary_generated') {
        const title = safeLabel(update.session_summary);
        if (title && title !== observedSessionTitle) {
          observedSessionTitle = title;
          if (sessionId) options.onSessionInfo?.({ sessionId, title });
        }
      } else if (kind === 'turn_completed' && active && record(update.usage)) {
        active.lastUsage = update.usage;
      }
      emitEvent(frame);
      return;
    }

    emitEvent(frame);
  };

  child.stdout.on('data', (chunk: Buffer) => {
    buffer += decoder.write(chunk);
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, 'utf8') > maxFrameBytes) {
        poisoned = true;
        finishPending(makeError('RUNTIME_FRAME_LIMIT', 'Grok ACP frame exceeded limit.'));
        void terminateOwned(child, { gracefulMs: 500 }).catch(() => {});
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        poisoned = true;
        finishPending(makeError('ACP_PROTOCOL_INVALID', 'Grok CLI emitted malformed JSON frame.'));
        void terminateOwned(child, { gracefulMs: 500 }).catch(() => {});
        return;
      }
      if (record(parsed)) handleIncomingFrame(parsed);
    }
    if (Buffer.byteLength(buffer, 'utf8') > maxFrameBytes) {
      poisoned = true;
      finishPending(makeError('RUNTIME_FRAME_LIMIT', 'Grok ACP frame exceeded limit.'));
      void terminateOwned(child, { gracefulMs: 500 }).catch(() => {});
    }
  });

  const findConfigOption = (idOrCategory: string): ObjectValue | undefined => {
    if (!Array.isArray(session.configOptions)) return undefined;
    const found = session.configOptions.find(
      (row) =>
        record(row) &&
        (!row.type || row.type === 'select') &&
        Array.isArray(row.options) &&
        (row.id === idOrCategory || row.category === idOrCategory),
    );
    return record(found) ? found : undefined;
  };

  const findEffortOption = (): ObjectValue | undefined =>
    findConfigOption('reasoning_effort') ??
    findConfigOption('thought_level') ??
    findConfigOption('thinking_effort');

  // Verified against real grok 2.0.15: `value` MUST be a plain string (wrapping as `{ value }` returns -32602).
  const applyConfigOption = async (option: ObjectValue, value: string, signal?: AbortSignal) => {
    if (!sessionId || typeof option.id !== 'string') return;
    const result = await request(
      'session/set_config_option',
      {
        sessionId,
        configId: option.id,
        value,
      },
      requestTimeoutMs,
      signal,
    );
    if (record(result) && Array.isArray(result.configOptions)) {
      session.configOptions = result.configOptions;
    } else {
      option.currentValue = value;
    }
  };

  const applyMode = async (wantedMode: 'default' | 'plan', signal?: AbortSignal) => {
    if (!sessionId || !record(session.modes) || !Array.isArray(session.modes.availableModes)) {
      return;
    }
    const available = session.modes.availableModes.some(
      (m) => record(m) && m.id === wantedMode,
    );
    if (!available) {
      if (wantedMode === 'plan') {
        throw makeError(
          'SESSION_CONTROL_UNSUPPORTED',
          'Grok did not advertise Plan mode for this session.',
        );
      }
      return;
    }
    if (session.modes.currentModeId !== wantedMode) {
      await request('session/set_mode', { sessionId, modeId: wantedMode }, requestTimeoutMs, signal);
      session.modes.currentModeId = wantedMode;
    }
  };

  const formatErrorMessage = (cause: unknown): string => {
    if (cause instanceof Error) return cause.message || cause.name;
    if (record(cause)) {
      const msg = typeof cause.message === 'string' && cause.message.trim() ? cause.message.trim() : undefined;
      const code = cause.code ?? cause.rpcCode;
      if (msg) return code !== undefined ? `${msg} (code ${String(code)})` : msg;
      try {
        return JSON.stringify(cause);
      } catch {
        return 'Grok ACP error';
      }
    }
    return String(cause);
  };

  const mapDiagnosticError = (cause: unknown): unknown => {
    if (cause instanceof CrossnodeError && cause.code === 'MODEL_UNAVAILABLE') {
      return cause;
    }
    const classified = classifyGrokRpcError(cause) ?? classifyGrokText(stderrTail);
    if (classified === 'AUTHENTICATION_REQUIRED') {
      return makeError(
        'AUTHENTICATION_REQUIRED',
        'Grok authentication is required. Run `grok login` or configure XAI_API_KEY.',
      );
    }
    if (classified === 'GROK_RATE_LIMITED') {
      return makeError(
        'GROK_RATE_LIMITED',
        'Grok weekly usage limit or rate limit reached.',
      );
    }
    if (classified === 'NETWORK_UNREACHABLE') {
      return makeError(
        'NETWORK_UNREACHABLE',
        'Grok CLI could not reach xAI/Cursor services; check network or proxy settings.',
      );
    }
    if (classified === 'CONFIGURATION_ERROR') {
      return makeError(
        'CONFIGURATION_ERROR',
        formatErrorMessage(cause) || 'Invalid Grok CLI configuration or model parameter.',
      );
    }
    return cause;
  };

  const refreshQuotaBackground = () => {
    if (closed || poisoned) return;
    const seq = ++quotaRequestSeq;
    void request('_x.ai/account/usage', {}, 10_000)
      .then((res) => {
        if (closed || poisoned || seq < quotaAppliedSeq) return;
        const quota = parseGrokUsageToQuota(res);
        if (quota) {
          quotaAppliedSeq = seq;
          dashboard.publishQuota(quota);
        }
      })
      .catch(() => {});
  };

  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      const sid = sessionId;
      if (!closed && !poisoned && sid) {
        await Promise.race([
          request('session/close', { sessionId: sid }, 1500).catch(() => {}),
          new Promise<void>((r) => setTimeout(r, 1500)),
        ]);
      }
      closed = true;
      finishPending(makeError('RUNTIME_CLOSED', 'Grok runtime was closed.'));
      await terminateOwned(child, { gracefulMs: 1500 }).catch(() => {});
      await Promise.race([processClosed, new Promise<void>((r) => setTimeout(r, 1000))]);
    })();
    return closing;
  };

  const desiredSessionMeta = (permissionMode?: string): ObjectValue => {
    const mode = permissionMode ?? options.nativeControls?.permission_mode ?? 'default';
    // Only full_access enables Grok's native yoloMode. Leaving autoMode false ensures
    // auto/ask/read_only always route native tool requests through Crossnode's permission handler.
    return {
      yoloMode: mode === 'full_access',
      autoMode: false,
      ...(options.appendSystemPrompt?.trim()
        ? { rules: options.appendSystemPrompt.trim() }
        : {}),
    };
  };

  const startupSignal = options.signal;
  const onStartupAbort = () => {
    void close();
  };
  if (startupSignal) {
    if (startupSignal.aborted) {
      await close();
      startupSignal.throwIfAborted();
    }
    startupSignal.addEventListener('abort', onStartupAbort, { once: true });
  }

  let initMeta: ObjectValue = {};
  try {
    options.progress?.('initializing_agent');
    const init = await request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'crossnode', version: '1.0.0' },
      },
      requestTimeoutMs,
      startupSignal,
    );
    if (!record(init) || init.protocolVersion !== 1) {
      throw makeError('ACP_PROTOCOL_UNSUPPORTED', 'Grok CLI did not negotiate ACP v1.');
    }
    initialized = init;
    initMeta = record(init._meta) ? init._meta : {};
    if (initMeta.modelState) {
      dashboard.recordModelWindows(initMeta.modelState);
    }

    const authMethodId = env.XAI_API_KEY?.trim() ? 'xai.api_key' : 'cached_token';
    await request(
      'authenticate',
      {
        methodId: authMethodId,
        _meta: { headless: true },
      },
      requestTimeoutMs,
      startupSignal,
    );
  } catch (cause) {
    await close();
    if (startupSignal?.aborted) {
      throw startupSignal.reason instanceof Error
        ? startupSignal.reason
        : makeError('CANCELLED', 'Grok runtime startup was aborted.');
    }
    throw mapDiagnosticError(cause);
  } finally {
    if (startupSignal) startupSignal.removeEventListener('abort', onStartupAbort);
  }
  if (precomputed.parkAfterAuth) {
    parked = true;
  }

  const acceptsUnlisted =
    record(initMeta.modelState) &&
    record(initMeta.modelState._meta) &&
    initMeta.modelState._meta.acceptsUnlistedModelIds === true;
  const canSelectModel = (option: ObjectValue, model: string) =>
    typeof option.id === 'string' && option.id.length > 0 && modelIdentifier.test(model) &&
    (acceptsUnlisted || acpSelectIncludes(option, model));

  const configureTurn = async (
    settings: {
      model?: string;
      reasoningEffort?: string;
      subagentPolicy?: 'off' | 'balanced' | 'aggressive';
    },
    signal: AbortSignal,
  ): Promise<boolean> => {
    signal.throwIfAborted();
    if (closed || poisoned || !sessionId) {
      throw makeError('RUNTIME_TRANSPORT_LOST', 'Grok runtime is unavailable.');
    }
    if (active || preparingPrompt || configuring) {
      throw makeError('CONVERSATION_BUSY', 'Grok runtime is busy.');
    }
    configuring = true;
    try {
      if (settings.model !== undefined && settings.model !== currentModel()) {
        const modelOption = findConfigOption('model');
        if (modelOption && canSelectModel(modelOption, settings.model)) {
          await applyConfigOption(modelOption, settings.model, signal);
        } else {
          return false;
        }
      }
      signal.throwIfAborted();
      if (settings.reasoningEffort !== undefined) {
        const effortOption = findEffortOption();
        if (!effortOption || !acpSelectIncludes(effortOption, settings.reasoningEffort)) {
          return false;
        }
        if (effortOption.currentValue !== settings.reasoningEffort) {
          await applyConfigOption(effortOption, settings.reasoningEffort, signal);
        }
      }
      if (settings.subagentPolicy !== undefined) {
        currentSubagentPolicy = settings.subagentPolicy;
      }
      return true;
    } finally {
      configuring = false;
    }
  };

  const beginCancelTurn = (turn: ActiveTurn) => {
    if (turn.cancelling) return;
    turn.cancelling = true;
    turn.abort.abort();
    cancelAllPendingPermissions();
    if (sessionId) notify('session/cancel', { sessionId });
    turn.cancelTimer = setTimeout(() => {
      turn.cancelTimer = undefined;
      if (active !== turn) return;
      poisoned = true;
      const err = makeError('INTERRUPT_TIMEOUT', 'Grok CLI did not confirm cancellation within timeout.');
      if (turn.promptRequestId !== undefined) {
        const entry = pending.get(turn.promptRequestId);
        if (entry) {
          pending.delete(turn.promptRequestId);
          if (entry.timer) clearTimeout(entry.timer);
          entry.reject(err);
        }
      } else {
        finishPending(err);
      }
      void terminateOwned(child, { gracefulMs: 500 }).catch(() => {});
    }, interruptTimeoutMs);
  };

  const interruptCurrent = async (signal?: AbortSignal): Promise<GrokInterruptResult> => {
    const turn = active;
    if (!turn || !sessionId) {
      return {
        status: 'idle',
        reusable: !closed && !poisoned,
        sessionId: sessionId ?? null,
        cancelledMessageIds: [],
      };
    }
    beginCancelTurn(turn);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const outcome = await Promise.race<TurnTerminalOutcome | 'timeout' | 'aborted'>([
      turn.settled,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), interruptTimeoutMs);
      }),
      ...(signal
        ? [
            new Promise<'aborted'>((resolve) => {
              onAbort = () => resolve('aborted');
              if (signal.aborted) resolve('aborted');
              else signal.addEventListener('abort', onAbort, { once: true });
            }),
          ]
        : []),
    ]);
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);

    if (outcome !== 'timeout' && outcome !== 'aborted') {
      if (outcome.status === 'cancelled') {
        return {
          status: 'stopped',
          reusable: outcome.reusable && !closed && !poisoned,
          sessionId,
          cancelledMessageIds: [turn.nativeInputId],
        };
      }
      if (outcome.status === 'completed') {
        return {
          status: 'idle',
          reusable: outcome.reusable && !closed && !poisoned,
          sessionId,
          cancelledMessageIds: [],
        };
      }
      return {
        status: 'unconfirmed',
        reusable: false,
        sessionId,
        cancelledMessageIds: [],
        reason: 'INTERRUPT_UNCONFIRMED',
      };
    }
    poisoned = true;
    void terminateOwned(child, { gracefulMs: 500 }).catch(() => {});
    return {
      status: 'unconfirmed',
      reusable: false,
      sessionId,
      cancelledMessageIds: [],
      reason: outcome === 'aborted' ? 'CANCELLED' : 'INTERRUPT_TIMEOUT',
    };
  };

  const runPrompt = async (
    promptOpts: GrokRuntimePrompt,
    meta?: { isCompact?: boolean },
  ): Promise<GrokRuntimeResult> => {
    promptOpts.signal.throwIfAborted();
    if (closed || poisoned || !sessionId) {
      throw makeError('RUNTIME_TRANSPORT_LOST', 'Grok runtime is unavailable.');
    }
    if (active || preparingPrompt || configuring) {
      throw makeError('CONVERSATION_BUSY', 'Grok runtime is already running a turn.');
    }
    preparingPrompt = true;
    const abort = new AbortController();
    const nativeInputId = randomUUID();
    let resolveSettled!: (outcome: TurnTerminalOutcome) => void;
    const settled = new Promise<TurnTerminalOutcome>((resolve) => {
      resolveSettled = resolve;
    });
    let outcomeResolved = false;
    const settle = (outcome: TurnTerminalOutcome) => {
      if (outcomeResolved) return;
      outcomeResolved = true;
      resolveSettled(outcome);
    };
    try {
      if (promptOpts.mode) await applyMode(promptOpts.mode);
      promptOpts.signal.throwIfAborted();
      const blocks = buildPromptBlocks(promptOpts.prompt, promptOpts.images);
      const turn: ActiveTurn = {
        options: promptOpts,
        abort,
        nativeInputId,
        cancelling: false,
        isCompact: Boolean(meta?.isCompact),
        compactionCompleted: false,
        blockedTools: [],
        settled,
        resolveSettled: settle,
      };
      active = turn;
      preparingPrompt = false;
      dashboard.onTurnStart();
      emitLifecycle('session_started', { model: currentModel() ?? null });

      const onAbort = () => beginCancelTurn(turn);
      promptOpts.signal.addEventListener('abort', onAbort, { once: true });

      try {
        promptOpts.signal.throwIfAborted();
        // Write the JSON-RPC prompt request BEFORE marking submitted or emitting turn_started.
        const promptReqId = nextId++;
        turn.promptRequestId = promptReqId;
        const promptPromise = new Promise<unknown>((resolve, reject) => {
          pending.set(promptReqId, { resolve, reject });
          try {
            sendFrame({
              jsonrpc: '2.0',
              id: promptReqId,
              method: 'session/prompt',
              params: { sessionId, prompt: blocks },
            });
            promptOpts.onSubmissionStarted?.();
            emitLifecycle('turn_started', { nativeInputId });
          } catch (cause) {
            pending.delete(promptReqId);
            reject(cause);
          }
        });

        const result = await promptPromise;
        if (turn.cancelTimer) {
          clearTimeout(turn.cancelTimer);
          turn.cancelTimer = undefined;
        }
        const stopReason =
          record(result) && typeof result.stopReason === 'string' && result.stopReason.trim()
            ? result.stopReason.trim()
            : '';
        const usagePayload = turn.lastUsage
          ? { usage: turn.lastUsage, _meta: record(result) ? result._meta : undefined }
          : result;
        const normalizedUsage = dashboard.onTurnEnd(usagePayload);

        // Trust native ACP stopReason strictly: never fabricate cancelled when Grok completed naturally,
        // and never fabricate completed when stopReason is missing/unexpected or /compact lacked native confirmation.
        let status: TurnTerminalOutcome['status'];
        if (stopReason === 'cancelled') {
          status = 'cancelled';
        } else if (stopReason === 'end_turn') {
          status = turn.isCompact && !turn.compactionCompleted ? 'unconfirmed' : 'completed';
        } else {
          status = 'unconfirmed';
        }
        const reusable = !closed && !poisoned && (status === 'completed' || status === 'cancelled');
        if (!reusable) poisoned = true;

        emitLifecycle('turn_finished', {
          status,
          stopReason: stopReason || 'missing',
          model: normalizedUsage?.model ?? currentModel() ?? null,
          ...(normalizedUsage ? { usage: normalizedUsage } : {}),
        });
        settle({ status, stopReason: stopReason || undefined, reusable });
        if (reusable) refreshQuotaBackground();
        return {
          status,
          sessionId,
          reusable,
          ...(status === 'cancelled'
            ? { interrupt_receipt: { cancelled_message_ids: [nativeInputId], native_input_id: nativeInputId } }
            : {}),
        };
      } catch (cause) {
        if (turn.cancelTimer) {
          clearTimeout(turn.cancelTimer);
          turn.cancelTimer = undefined;
        }
        const fromJsonRpcError = record(cause) && jsonRpcErrors.has(cause);
        const mapped = mapDiagnosticError(cause);
        const errCode =
          mapped instanceof CrossnodeError
            ? mapped.code
            : 'GROK_TURN_FAILED';
        const errMessage = formatErrorMessage(mapped);
        const processAlive = !closed && !poisoned && child.exitCode === null && child.signalCode === null;
        const shouldPoison =
          !processAlive ||
          turn.cancelling ||
          GROK_POISON_ERROR_CODES.has(errCode) ||
          !fromJsonRpcError;
        if (shouldPoison) {
          poisoned = true;
        }
        const reusable = !poisoned && !closed && child.exitCode === null && child.signalCode === null;
        emitLifecycle('turn_finished', {
          status: 'failed',
          stopReason: 'error',
          error: { code: errCode, message: errMessage },
        });
        settle({ status: 'failed', stopReason: 'error', reusable });
        throw mapped;
      } finally {
        promptOpts.signal.removeEventListener('abort', onAbort);
        cancelAllPendingPermissions();
        if (turn.cancelTimer) {
          clearTimeout(turn.cancelTimer);
          turn.cancelTimer = undefined;
        }
        active = undefined;
      }
    } finally {
      preparingPrompt = false;
    }
  };

  const control = async (controlOpts: GrokRuntimeControl): Promise<GrokRuntimeResult> => {
    const commandText = controlOpts.instructions?.trim()
      ? `/compact ${controlOpts.instructions.trim()}`
      : '/compact';
    return runPrompt(
      {
        prompt: commandText,
        nativeControls: { provider: 'grok', permission_mode: 'crossnode_read_only' },
        signal: controlOpts.signal,
        emit: controlOpts.emit,
        onSubmissionStarted: controlOpts.onSubmissionStarted,
      },
      { isCompact: true },
    );
  };

  const runtimeHandle: GrokRuntime = {
    get alive() {
      return !closed && !poisoned && child.exitCode === null && child.signalCode === null;
    },
    get sessionId() {
      return sessionId;
    },
    get capabilities() {
      return {
        compact: true,
        plan:
          record(session.modes) &&
          Array.isArray(session.modes.availableModes) &&
          session.modes.availableModes.some((m) => record(m) && m.id === 'plan'),
      };
    },
    get interjectionCapability(): NativeInterjectionCapability {
      return { supported: false, reason: 'GROK_INTERJECTION_UNSUPPORTED' };
    },
    get nativeSession() {
      return {
        ...session,
        ...(record(initialized._meta) && initialized._meta.modelState
          ? { modelState: initialized._meta.modelState }
          : {}),
      };
    },
    configureTurn,
    async readMetadata(selection, signal) {
      if (!selection?.title || !sessionId) return undefined;
      if (observedSessionTitle) {
        return {
          source: 'grok_session_store',
          native_session_id: sessionId,
          title: { value: observedSessionTitle, source: 'provider' },
        };
      }
      const fromDisk = await readGrokSessionTitle(
        sessionId,
        options.cwd,
        options.nativeConfig ?? initialOptions.nativeConfig,
        env,
        signal,
      );
      return fromDisk
        ? { source: 'grok_session_store', native_session_id: sessionId, title: fromDisk }
        : undefined;
    },
    interruptCurrent,
    async interject(): Promise<NativeInterjectionResult> {
      return {
        status: 'rejected',
        delivery: 'current_turn',
        reason: 'GROK_INTERJECTION_UNSUPPORTED',
      };
    },
    prompt: runPrompt,
    control,
    close,
  };

  let activated = false;
  const activateSession = async (
    turnOptions: GrokRuntimeOptions,
    precomputedMcpServers?: GrokMcpServer[],
  ): Promise<GrokRuntime> => {
    if (activated) {
      throw makeError('INVALID_STATE', 'Prepared Grok runtime has already been activated.');
    }
    if (closed || poisoned || child.exitCode !== null || child.signalCode !== null) {
      throw makeError('RUNTIME_TRANSPORT_LOST', 'Prepared Grok runtime is closed.');
    }
    activated = true;
    parked = false;
    options = turnOptions;
    currentSubagentPolicy = turnOptions.subagentPolicy;
    requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    interruptTimeoutMs = options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
    maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;

    const activateSignal = options.signal;
    const onActivateAbort = () => {
      void close();
    };
    if (activateSignal) {
      if (activateSignal.aborted) {
        await close();
        activateSignal.throwIfAborted();
      }
      activateSignal.addEventListener('abort', onActivateAbort, { once: true });
    }

    try {
      const mcpServers: GrokMcpServer[] =
        precomputedMcpServers !== undefined
          ? precomputedMcpServers
          : options.mcpServers ?? (await parseMcpConfig(options.mcpConfig)).servers;
      // Single-source bridge binding: only trust the exact Crossnode bridge server name when injected.
      hasCrossnodeBridge = mcpServers.some((server) => server.name === 'crossnode');

      const sessionMeta = desiredSessionMeta();

      if (options.fork?.source_native_session_id) {
        if (options.fork.boundary !== 'after') {
          throw makeError(
            'NATIVE_FORK_UNSUPPORTED',
            'Grok native fork only supports branching after the latest turn.',
          );
        }
        options.progress?.('forking_session');
        const forked = await request(
          '_x.ai/session/fork',
          {
            sourceSessionId: options.fork.source_native_session_id,
            sourceCwd: options.fork.source_cwd ?? options.cwd,
            newCwd: options.cwd,
            mcpServers,
          },
          requestTimeoutMs,
          activateSignal,
        );
        if (!record(forked) || typeof forked.newSessionId !== 'string') {
          throw makeError('NATIVE_FORK_FAILED', 'Grok _x.ai/session/fork did not return newSessionId.');
        }
        sessionId = forked.newSessionId;
        replaying = true;
        try {
          const loaded = await request(
            'session/load',
            {
              sessionId,
              cwd: options.cwd,
              mcpServers,
              _meta: sessionMeta,
            },
            requestTimeoutMs,
            activateSignal,
          );
          if (record(loaded)) session = loaded;
        } finally {
          replaying = false;
        }
      } else if (options.resume) {
        options.progress?.('restoring_session');
        sessionId = options.resume;
        replaying = true;
        try {
          const caps = record(initialized.agentCapabilities) ? initialized.agentCapabilities : {};
          const loaded = await resumeAcpSession(caps, { sessionId, cwd: options.cwd, mcpServers, _meta: sessionMeta },
            (method, params) => request(method, params, requestTimeoutMs, activateSignal), activateSignal);
          if (!record(loaded) || (loaded.sessionId !== undefined && loaded.sessionId !== sessionId))
            throw makeError('NATIVE_SESSION_MISMATCH', 'Grok returned an unexpected resumed session identity.');
          session = loaded;
        } finally {
          replaying = false;
        }
      } else {
        const created = await request(
          'session/new',
          {
            cwd: options.cwd,
            mcpServers,
            _meta: sessionMeta,
          },
          requestTimeoutMs,
          activateSignal,
        );
        if (!record(created) || typeof created.sessionId !== 'string') {
          throw makeError('SESSION_START_FAILED', 'Grok session/new did not return sessionId.');
        }
        sessionId = created.sessionId;
        session = created;
      }

      if (session.models) dashboard.recordModelWindows(session.models);

      if (options.model) {
        const modelOption = findConfigOption('model');
        if (modelOption && modelOption.currentValue !== options.model) {
          if (canSelectModel(modelOption, options.model)) {
            await applyConfigOption(modelOption, options.model, activateSignal);
          } else {
            throw makeError(
              'MODEL_UNAVAILABLE',
              `Requested Grok model "${options.model}" is not advertised by this session.`,
            );
          }
        } else if (
          !modelOption &&
          record(session.models) &&
          typeof session.models.currentModelId === 'string' &&
          session.models.currentModelId !== options.model &&
          !acceptsUnlisted
        ) {
          throw makeError(
            'MODEL_UNAVAILABLE',
            `Requested Grok model "${options.model}" cannot be applied because this session does not expose a model selector (active: "${session.models.currentModelId}").`,
          );
        }
      }
      if (options.reasoningEffort) {
        const effortOption = findEffortOption();
        if (effortOption && effortOption.currentValue !== options.reasoningEffort && acpSelectIncludes(effortOption, options.reasoningEffort)) {
          await applyConfigOption(effortOption, options.reasoningEffort, activateSignal);
        }
      }
      if (options.initialMode) {
        await applyMode(options.initialMode, activateSignal);
      }

      emitLifecycle('session_started', { model: currentModel() ?? null });
      refreshQuotaBackground();
    } catch (cause) {
      await close();
      if (activateSignal?.aborted) {
        throw activateSignal.reason instanceof Error
          ? activateSignal.reason
          : makeError('CANCELLED', 'Grok runtime startup was aborted.');
      }
      throw mapDiagnosticError(cause);
    } finally {
      if (activateSignal) activateSignal.removeEventListener('abort', onActivateAbort);
    }

    return runtimeHandle;
  };

  return {
    get alive() {
      return !closed && !poisoned && child.exitCode === null && child.signalCode === null;
    },
    activateSession,
    close,
  };
}

export async function prepareGrokRuntime(options: GrokRuntimeOptions): Promise<PreparedGrokRuntime> {
  const executable = options.executable?.trim();
  if (!executable) {
    throw makeError('EXECUTABLE_REQUIRED', 'Grok Build CLI executable path is required.');
  }
  options.signal?.throwIfAborted();
  options.progress?.('starting_cli');

  const baseEnv = options.env ?? process.env;
  const env = await prepareGrokChildEnvironment(baseEnv, options.nativeConfig, {
    isolateExternalIntegrations: true,
    executable: options.executable,
  });
  options.signal?.throwIfAborted();

  const core = await startGrokProcess(options, {
    executable,
    env,
    parkAfterAuth: true,
  });
  return {
    get alive() {
      return core.alive;
    },
    get sessionId() {
      return undefined;
    },
    activateSession(turnOptions) {
      return core.activateSession(turnOptions);
    },
    close: core.close,
  };
}

export async function createGrokRuntime(options: GrokRuntimeOptions): Promise<GrokRuntime> {
  const executable = options.executable?.trim();
  if (!executable) {
    throw makeError('EXECUTABLE_REQUIRED', 'Grok Build CLI executable path is required.');
  }
  options.signal?.throwIfAborted();
  options.progress?.('starting_cli');

  const baseEnv = options.env ?? process.env;
  const [env, parsedMcp] = await Promise.all([
    prepareGrokChildEnvironment(baseEnv, options.nativeConfig, {
      isolateExternalIntegrations: true,
      executable: options.executable,
    }),
    parseMcpConfig(options.mcpConfig),
  ]);
  options.signal?.throwIfAborted();
  const mcpServers: GrokMcpServer[] = options.mcpServers ?? parsedMcp.servers;

  const core = await startGrokProcess(options, {
    executable,
    env,
    mcpServers,
    parkAfterAuth: false,
  });
  return core.activateSession(options, mcpServers);
}
