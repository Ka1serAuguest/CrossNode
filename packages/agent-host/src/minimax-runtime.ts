import { spawn } from 'node:child_process';
import { acpSelectIncludes } from './acp-config-options.ts';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { resumeAcpSession } from './acp-session-resume.ts';
import type { DatabaseSync } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';
import type { DashboardUpdate } from '../../contracts/src/dashboard.ts';
import type { UserQuestion } from '../../contracts/src/user-input.ts';
import { readBoundedRegularText } from './bounded-regular-text.ts';
import { MinimaxDashboardCollector } from './dashboard-minimax.ts';
import type { AgentImageInput } from './image-input.ts';
import {
  attachmentTransportLimits,
  imageLimitsForProvider,
  isCanonicalBase64,
} from './image-input.ts';
import { minimaxDataDirectory } from './minimax-account.ts';
import { classifyMinimaxRpcError, classifyMinimaxText } from './minimax-diagnostics.ts';
import {
  expandMinimaxCmdPath,
  LAUNCHER_TEXT_LIMIT,
  MINIMAX_CLI_ENTRY,
  minimaxCmdInvocation,
  minimaxCurrentScriptForPosixRelease,
  minimaxLauncherNodeForScript,
  minimaxScriptForPosixShim,
  RELEASE_VERSION_PATTERN,
} from './minimax-launcher.ts';
import type { NativeApprovalHandler } from './native-controls.ts';
import type { NativeForkSpec } from './native-fork.ts';
import type { MinimaxNativeMetadata } from './native-metadata.ts';
import { hasCrossnodePromptContext, normalizeNativeTitle } from './native-title.ts';
import {
  awaitInterjectionReceipt,
  rejectedInterjection,
  type NativeInterjectionCapability,
  type NativeInterjectionInput,
  type NativeInterjectionResult,
} from './native-interjection.ts';
import { nativeAnswerValues, type NativeUserInputHandler } from './native-user-input.ts';
import { formatNativeToolRedirectMessage } from './native-tool-redirects.ts';
import { terminateOwned } from './owned-process.ts';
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
const makeError = (code: string, message: string, extra?: ObjectValue) =>
  Object.assign(new Error(message), { code, ...extra });
const validId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 1024 &&
  !/[\x00-\x1f\x7f]/.test(value);
const safeLabel = (value: unknown): string | null =>
  typeof value === 'string' && value
    ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200)
    : null;

const BLOCKED_EXECUTABLE_ARG_PATTERN =
  /^--(?:dangerously-skip-permissions|permission-mode|yolo|allow-dangerously-skip-permissions)(?:=|$)/i;
// mcode replays image attachments up to 10 MiB as inline base64 during session/load (~13.3 MiB per image).
const DEFAULT_MAX_FRAME_BYTES = 32 * 1024 * 1024;
const STDERR_DIAGNOSTIC_LIMIT = 16 * 1024;
const SUPPORTED_PERMISSION_MODES = new Set([
  'read_only',
  'default',
  'plan',
  'auto',
  'full_access',
]);

export interface MinimaxMcpServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface MinimaxNativeConfig {
  kind: 'minimax';
  data_dir?: string;
  profile?: string;
}

export interface MinimaxRuntimeOptions {
  executable: string;
  executableArgs?: string[];
  cwd: string;
  imageOutputDir?: string;
  env?: NodeJS.ProcessEnv;
  mcpConfig?: string;
  mcpServers?: MinimaxMcpServer[];
  resume?: string;
  fork?: NativeForkSpec;
  initialMode?: 'default' | 'plan';
  model?: string;
  reasoningEffort?: string;
  subagentPolicy?: 'off' | 'balanced' | 'aggressive';
  swarm?: SwarmRuntimeControls;
  nativeControls?: { permission_mode?: string; provider?: string };
  nativeConfig?: MinimaxNativeConfig;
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
  interjectionTimeoutMs?: number;
  maxFrameBytes?: number;
}

export interface MinimaxRuntimePrompt {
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

export interface MinimaxRuntimeControl {
  action: 'compact';
  instructions?: string;
  signal: AbortSignal;
  emit: (event: ObjectValue) => void;
  onSubmissionStarted?: () => void;
}

export interface MinimaxRuntimeResult {
  status: string;
  sessionId: string | null;
  reusable: boolean;
  interrupt_receipt?: { cancelled_message_ids: string[]; native_input_id: string };
}

export interface MinimaxInterruptResult {
  status: 'stopped' | 'unconfirmed' | 'idle';
  reusable: boolean;
  sessionId: string | null;
  cancelledMessageIds: string[];
  reason?: string;
}

export interface MinimaxRuntime {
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
  ): Promise<MinimaxNativeMetadata | undefined>;
  interruptCurrent(signal?: AbortSignal): Promise<MinimaxInterruptResult>;
  interject(input: NativeInterjectionInput): Promise<NativeInterjectionResult>;
  prompt(options: MinimaxRuntimePrompt): Promise<MinimaxRuntimeResult>;
  control(options: MinimaxRuntimeControl): Promise<MinimaxRuntimeResult>;
  close(): Promise<void>;
}

export type PreparedMinimaxRuntime = {
  readonly alive: boolean;
  readonly sessionId: undefined;
  activateSession(options: MinimaxRuntimeOptions): Promise<MinimaxRuntime>;
  close(): Promise<void>;
};

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Read MiniMax Code's auto-generated or renamed session title from its local v2
 * SQLite runtime state (`<dataDir>/v2/sqlite/runtime-state.sqlite`), without
 * spawning a CLI process or mutating any MiniMax state.
 */
export async function readMinimaxSessionTitle(
  sessionId: string,
  nativeConfig?: MinimaxNativeConfig | null,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<{ value: string; source: 'provider' } | undefined> {
  if (!validId(sessionId) || signal?.aborted) return undefined;
  const dataDir = minimaxDataDirectory(nativeConfig, env);
  const dbPath = path.join(dataDir, 'v2', 'sqlite', 'runtime-state.sqlite');
  if (!(await isExistingFile(dbPath)) || signal?.aborted) return undefined;
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync: SqliteDatabaseSync } = await import('node:sqlite');
    db = new SqliteDatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1000');
    const row = db
      .prepare('SELECT title, record_json FROM local_runtime_sessions WHERE session_id = ? LIMIT 1')
      .get(sessionId) as { title?: unknown; record_json?: unknown } | undefined;
    if (!row) return undefined;
    let rawTitle: unknown = row.title;
    if ((typeof rawTitle !== 'string' || !rawTitle.trim()) && typeof row.record_json === 'string') {
      try {
        const parsed = JSON.parse(row.record_json) as Record<string, unknown>;
        rawTitle = parsed?.title;
      } catch {
        // Ignore malformed record_json fallback.
      }
    }
    if (hasCrossnodePromptContext(rawTitle)) return undefined;
    const title = normalizeNativeTitle(rawTitle);
    return title ? { value: title, source: 'provider' } : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure on read-only handle.
    }
  }
}

/** PATH lookup must skip same-named files the shell could not execute (POSIX `X_OK`). */
async function isExecutableFile(filePath: string): Promise<boolean> {
  if (!(await isExistingFile(filePath))) return false;
  if (process.platform === 'win32') return true;
  try {
    await fs.access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (name.includes('/') || name.includes('\\')) {
    return (await isExistingFile(name)) ? path.resolve(name) : null;
  }
  const pathEnv = env.PATH ?? env.Path ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? [
          '',
          ...(env.PATHEXT ?? '.CMD;.BAT;.EXE;.COM')
            .split(';')
            .map((ext) => ext.trim())
            .filter(Boolean),
        ]
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate =
        ext && name.toLowerCase().endsWith(ext.toLowerCase())
          ? path.join(dir, name)
          : path.join(dir, name + ext);
      if (await isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

async function parseMinimaxLauncherCmd(
  launcherPath: string,
): Promise<{ nodePath: string | null; cliPath: string } | null> {
  const content = await readBoundedRegularText(launcherPath, LAUNCHER_TEXT_LIMIT).catch(() => null);
  if (!content) return null;
  const launcherDir = path.dirname(launcherPath);
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^@?echo\b/i.test(line) || /^rem\b/i.test(line) || /^setlocal\b/i.test(line)) {
      continue;
    }
    // Match `"C:\Program Files\nodejs\node.exe" "%~dp0node_modules\@minimax-ai\code\cli.js" %*`
    const invocation = minimaxCmdInvocation(line, launcherDir);
    if (invocation && (await isExistingFile(invocation.cliPath))) {
      const nodePath = (await isExistingFile(invocation.nodePath)) ? invocation.nodePath : null;
      return { nodePath, cliPath: invocation.cliPath };
    }
    // Match generic npm/pnpm `.cmd` shim referencing a `.js`/`.mjs`/`.cjs` entry via `%~dp0` / `%dp0%`
    const shimMatch = /"([^"]*(?:%~dp0|%dp0%)[^"]+\.(?:js|mjs|cjs))"/i.exec(line);
    if (shimMatch) {
      const candidateCli = expandMinimaxCmdPath(shimMatch[1]!, launcherDir);
      if (await isExistingFile(candidateCli)) {
        return { nodePath: null, cliPath: candidateCli };
      }
    }
  }
  // Fallback: standard release layout next to launcher
  const fallbackCli = path.join(launcherDir, MINIMAX_CLI_ENTRY);
  if (await isExistingFile(fallbackCli)) {
    return { nodePath: null, cliPath: fallbackCli };
  }
  return null;
}

async function resolveMinimaxBundledNodeForScript(scriptPath: string): Promise<string | null> {
  if (process.platform !== 'win32') {
    const posixNode = await minimaxLauncherNodeForScript(scriptPath, process.platform);
    if (
      posixNode &&
      (await isExistingFile(posixNode)) &&
      (await fs.access(posixNode, constants.X_OK).then(
        () => true,
        () => false,
      ))
    ) {
      return posixNode;
    }
  }
  const normalized = scriptPath.replace(/\\/g, '/');
  if (!/\/node_modules\/@minimax-ai\/code\/cli\.js$/i.test(normalized)) {
    return null;
  }
  const releaseDir = path.resolve(scriptPath, '..', '..', '..', '..');
  const launcherCmd = path.join(releaseDir, '.mcode-launcher.cmd');
  const parsed = await parseMinimaxLauncherCmd(launcherCmd);
  if (!parsed?.nodePath) return null;
  const sameScript =
    process.platform === 'win32'
      ? path.resolve(parsed.cliPath).toLowerCase() === path.resolve(scriptPath).toLowerCase()
      : path.resolve(parsed.cliPath) === path.resolve(scriptPath);
  return sameScript ? parsed.nodePath : null;
}

/**
 * Unwrap Windows `.cmd` launcher chains (`mcode.cmd` -> `current` ->
 * `releases/<ver>/.mcode-launcher.cmd` -> `<node> <cli.js>`) so Crossnode can
 * spawn MiniMax Code with `shell: false` safely on every platform.
 */
export async function resolveMinimaxLaunchExecutable(
  executable: string,
  executableArgs: string[] = [],
): Promise<{ executable: string; executableArgs: string[] }> {
  const baseArgs = [...executableArgs];
  const trimmed = executable.trim();
  if (!trimmed) {
    throw makeError('EXECUTABLE_REQUIRED', 'MiniMax Code executable path is required.');
  }

  const candidatePath =
    process.platform === 'win32' || /\.(?:cmd|bat)$/i.test(trimmed) || trimmed === 'mcode'
      ? await findExecutableOnPath(trimmed)
      : null;
  const resolvedPath = candidatePath ?? trimmed;

  if (/\.(?:cmd|bat)$/i.test(resolvedPath)) {
    const cmdDir = path.dirname(resolvedPath);
    const currentFile = path.join(cmdDir, 'current');
    if (await isExistingFile(currentFile)) {
      try {
        const releaseVersion = (await readBoundedRegularText(currentFile, 256))?.trim();
        if (releaseVersion && RELEASE_VERSION_PATTERN.test(releaseVersion)) {
          const releaseDir = path.join(cmdDir, 'releases', releaseVersion);
          const launcherCmd = path.join(releaseDir, '.mcode-launcher.cmd');
          const parsed = await parseMinimaxLauncherCmd(launcherCmd);
          if (parsed) {
            return {
              executable: parsed.nodePath ?? process.execPath,
              executableArgs: [parsed.cliPath, ...baseArgs],
            };
          }
          const directCli = path.join(releaseDir, MINIMAX_CLI_ENTRY);
          if (await isExistingFile(directCli)) {
            return {
              executable: process.execPath,
              executableArgs: [directCli, ...baseArgs],
            };
          }
        }
      } catch {
        /* Fall through to parsing the .cmd file directly. */
      }
    }

    const parsedDirect = await parseMinimaxLauncherCmd(resolvedPath);
    if (parsedDirect) {
      return {
        executable: parsedDirect.nodePath ?? process.execPath,
        executableArgs: [parsedDirect.cliPath, ...baseArgs],
      };
    }

    const siblingCli = path.join(cmdDir, MINIMAX_CLI_ENTRY);
    if (await isExistingFile(siblingCli)) {
      return {
        executable: process.execPath,
        executableArgs: [siblingCli, ...baseArgs],
      };
    }
  }

  if (process.platform !== 'win32') {
    const realShim = await fs.realpath(resolvedPath).catch(() => resolvedPath);
    if (path.basename(realShim) === 'mcode') {
      const currentCli = await minimaxScriptForPosixShim(realShim, (candidate, limit) =>
        readBoundedRegularText(candidate, limit).catch(() => null),
      );
      if (currentCli && (await isExistingFile(currentCli))) {
        const bundledNode = await resolveMinimaxBundledNodeForScript(currentCli);
        return {
          executable: bundledNode ?? process.execPath,
          executableArgs: [currentCli, ...baseArgs],
        };
      }
    }
  }

  const resolveActivePosixScript = async (scriptPath: string) => {
    if (process.platform === 'win32') return scriptPath;
    const currentCli = await minimaxCurrentScriptForPosixRelease(scriptPath);
    return currentCli && (await isExistingFile(currentCli)) ? currentCli : scriptPath;
  };

  const directScript = /\.(?:js|mjs|cjs)$/i.test(resolvedPath);
  if (directScript) {
    const activeScript = await resolveActivePosixScript(resolvedPath);
    const bundledNode = await resolveMinimaxBundledNodeForScript(activeScript);
    if (bundledNode) {
      return {
        executable: bundledNode,
        executableArgs: [activeScript, ...baseArgs],
      };
    }
    if (process.platform === 'win32' || activeScript !== resolvedPath) {
      return {
        executable: process.execPath,
        executableArgs: [activeScript, ...baseArgs],
      };
    }
  }

  // When a saved/discovered profile pairs Crossnode's Node runtime with a managed
  // MiniMax release `cli.js`, follow POSIX `current` updates and prefer the release's
  // pinned Node binary so native addons (e.g. `better_sqlite3.node`) match ABI.
  if (
    baseArgs.length > 0 &&
    /\.(?:js|mjs|cjs)$/i.test(baseArgs[0]!) &&
    (resolvedPath === process.execPath || /^(?:node|nodejs)(?:\.exe)?$/i.test(path.basename(resolvedPath)))
  ) {
    const activeScript = await resolveActivePosixScript(baseArgs[0]!);
    const bundledNode = await resolveMinimaxBundledNodeForScript(activeScript);
    if (bundledNode) {
      return {
        executable: bundledNode,
        executableArgs: [activeScript, ...baseArgs.slice(1)],
      };
    }
    if (activeScript !== baseArgs[0]) {
      return {
        executable: (await isExistingFile(resolvedPath)) ? resolvedPath : process.execPath,
        executableArgs: [activeScript, ...baseArgs.slice(1)],
      };
    }
  }

  return {
    executable: resolvedPath,
    executableArgs: baseArgs,
  };
}

/** Convert only the owned stdio bridge config; arbitrary HTTP/MCP auth is not inferred. */
async function parseMcpServers(options: MinimaxRuntimeOptions): Promise<MinimaxMcpServer[]> {
  if (options.mcpServers) return options.mcpServers;
  if (!options.mcpConfig) return [];
  const value: unknown = JSON.parse(await fs.readFile(options.mcpConfig, 'utf8'));
  if (!record(value) || !record(value.mcpServers)) {
    throw makeError('INVALID_CONFIG', 'Invalid MiniMax MCP configuration.');
  }
  return Object.entries(value.mcpServers).map(([name, server]) => {
    if (
      !record(server) ||
      !validId(server.command) ||
      !Array.isArray(server.args) ||
      !server.args.every((item) => typeof item === 'string') ||
      (server.env !== undefined &&
        (!record(server.env) || !Object.values(server.env).every((item) => typeof item === 'string')))
    ) {
      throw makeError(
        'INVALID_CONFIG',
        'MiniMax requires an explicit stdio MCP launch configuration.',
      );
    }
    return {
      name,
      command: server.command,
      args: server.args as string[],
      env: Object.entries(server.env ?? {}).map(([envName, envValue]) => ({
        name: envName,
        value: envValue as string,
      })),
    };
  });
}

function prepareMinimaxChildEnvironment(
  source: NodeJS.ProcessEnv,
  nativeConfig?: MinimaxNativeConfig,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };
  // Never disable MiniMax's local runtime tools — doing so also breaks MCP tool execution.
  delete env.MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS;
  env.MCODE_DISABLE_TELEMETRY = '1';
  env.DO_NOT_TRACK = '1';
  if (nativeConfig?.data_dir?.trim()) {
    env.MINIMAX_DATA_DIR = nativeConfig.data_dir.trim();
  }
  return env;
}

function desiredMcodePermissionMode(crossnodePermissionMode: string): 'default' | 'auto' | 'bypassPermissions' {
  if (crossnodePermissionMode === 'full_access') return 'bypassPermissions';
  if (crossnodePermissionMode === 'auto') return 'auto';
  return 'default';
}

function buildBridgePrefixes(mcpServers: MinimaxMcpServer[]): string[] {
  const prefixes = new Set<string>();
  for (const server of mcpServers) {
    const raw = server.name;
    const sanitized = raw.replace(/[^A-Za-z0-9_]/g, '_');
    if (sanitized) {
      prefixes.add(`mcp__${sanitized}__`);
      prefixes.add(`mcp_${sanitized}_`);
    }
    if (raw && raw !== sanitized) {
      prefixes.add(`mcp__${raw}__`);
      prefixes.add(`mcp_${raw}_`);
    }
  }
  return [...prefixes];
}

function isBridgeToolName(value: unknown, bridgePrefixes: string[]): value is string {
  if (typeof value !== 'string' || !value || bridgePrefixes.length === 0) return false;
  return bridgePrefixes.some((prefix) => {
    if (!value.startsWith(prefix)) return false;
    const remainder = value.slice(prefix.length);
    return /^[A-Za-z0-9_.:-]{1,128}$/.test(remainder);
  });
}

export interface MinimaxPermissionGateInput {
  toolName: string | null | undefined;
  isBridge: boolean;
  activePermission: string;
  subagentPolicy?: 'off' | 'balanced' | 'aggressive' | null;
  swarm?: SwarmRuntimeControls;
}

export type MinimaxPermissionGateDecision =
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
 * Pure permission gate for MiniMax ACP `session/request_permission` requests.
 * Priority order:
 *   1. Crossnode bridge MCP tools -> allow (`CROSSNODE_BRIDGE`)
 *   2. `read_only` / `crossnode_read_only` -> deny (`READ_ONLY`) with MCP redirect
 *   3. Swarm orchestration / worktree / schedule / unattended interactive-prompt tools -> deny (`SWARM_NATIVE_ORCHESTRATION_DENIED`)
 *   4. `subagentPolicy === 'off'` or Swarm worker + native subagent tool -> deny (`SUBAGENT_POLICY_OFF`)
 *   5. `full_access` -> allow (`FULL_ACCESS`) — checked BEFORE `swarm.unattended`
 *   6. `swarm.unattended` without `full_access` -> fail-closed deny (`SWARM_UNATTENDED`) with MCP redirect
 *   7. Otherwise -> delegate to Crossnode's `nativeApproval` handler
 */
export function evaluateMinimaxPermissionGate(
  input: MinimaxPermissionGateInput,
): MinimaxPermissionGateDecision {
  if (input.isBridge) {
    return { action: 'allow', reason: 'CROSSNODE_BRIDGE' };
  }

  const toolLabel = input.toolName?.trim() || 'minimax_tool';

  if (input.activePermission === 'read_only' || input.activePermission === 'crossnode_read_only') {
    return {
      action: 'deny',
      reason: 'READ_ONLY',
      message: formatNativeToolRedirectMessage(
        toolLabel,
        'Read-only mode disables native MiniMax tools; use Crossnode MCP tools instead.',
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
          `Native MiniMax orchestration tool "${toolLabel}" is disabled in Crossnode Swarm mode; use Crossnode MCP Swarm tools instead.`,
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

function validateMinimaxExecutableArgs(executableArgs?: string[]): void {
  if (
    (executableArgs ?? []).some((arg) => BLOCKED_EXECUTABLE_ARG_PATTERN.test(arg))
  ) {
    throw makeError(
      'INVALID_CONFIG',
      'MiniMax runtime policy cannot be overridden by executable arguments.',
    );
  }
}

function validateMinimaxSessionOptions(options: MinimaxRuntimeOptions): void {
  if (options.fork !== undefined && options.resume !== undefined) {
    throw makeError('INVALID_CONFIG', 'MiniMax cannot resume and fork in the same runtime launch.');
  }
  if (options.fork !== undefined) {
    if (options.fork.boundary !== 'after' || !validId(options.fork.source_native_session_id)) {
      throw makeError(
        'NATIVE_FORK_UNAVAILABLE',
        'MiniMax ACP only supports whole-session branching after the latest completed turn.',
      );
    }
  }
  if (options.resume !== undefined && !validId(options.resume)) {
    throw makeError('INVALID_CONFIG', 'Invalid MiniMax session identity.');
  }
}

async function startMinimaxProcess(
  initialOptions: MinimaxRuntimeOptions,
  precomputed: {
    environment: NodeJS.ProcessEnv;
    launch: { executable: string; executableArgs: string[] };
    mcpServers?: MinimaxMcpServer[];
    parkAfterInit: boolean;
  },
): Promise<{
  readonly alive: boolean;
  activateSession(
    turnOptions: MinimaxRuntimeOptions,
    precomputedMcpServers?: MinimaxMcpServer[],
  ): Promise<MinimaxRuntime>;
  close(): Promise<void>;
}> {
  let options: MinimaxRuntimeOptions = initialOptions;
  const { environment, launch } = precomputed;
  let bridgePrefixes = precomputed.mcpServers
    ? buildBridgePrefixes(precomputed.mcpServers)
    : [];
  // Place `--no-ptc` before `acp` so both mcode <=0.8.2 (root option only) and >=0.8.5 (inherited root option) accept it.
  const acpArgs = [...launch.executableArgs, '--no-ptc', 'acp'];
  if (options.nativeConfig?.profile?.trim()) {
    acpArgs.push('--profile', options.nativeConfig.profile.trim());
  }
  if (options.appendSystemPrompt?.trim()) {
    acpArgs.push('--append-system-prompt', options.appendSystemPrompt.trim());
  }

  options.signal?.throwIfAborted();
  options.progress?.('starting_cli');

  const child = spawn(launch.executable, acpArgs, {
    cwd: options.cwd,
    env: environment,
    shell: false,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  let currentSubagentPolicy = options.subagentPolicy;
  const pending = new Map<
    number,
    {
      resolve(value: unknown): void;
      reject(reason: unknown): void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  const permissionReplies = new Map<string | number, { cancel(): void }>();
  let sequence = 0;
  let closed = false;
  let poisoned = false;
  let parked = false;
  let closing: Promise<void> | undefined;
  let sessionId: string | undefined;
  let observedSessionTitle: string | null = null;
  let session: ObjectValue = {};
  let initialized: ObjectValue = {};
  let availableCommands: unknown[] | undefined;
  let replaying = false;
  let initializing = true;
  let supportsSteering = true;
  let steeringUnsupported = false;
  let stderrTail = '';

  const interjections = new Map<
    string,
    { text: string; result: Promise<NativeInterjectionResult> }
  >();

  type Turn = {
    options: MinimaxRuntimePrompt;
    abort: AbortController;
    done: Promise<MinimaxRuntimeResult>;
    kind: 'prompt' | 'compact';
    cancelling: boolean;
    nativeInputId: string;
    steeredIds: string[];
    steerChain: Promise<void>;
    blockedTools: string[];
    toolNames: Map<string, string | null>;
    startedAt: number;
  };
  let active: Turn | undefined;
  let preparingPrompt = false;
  let configuring = false;

  const findConfigOption = (categoryOrId: string): ObjectValue | undefined => {
    if (!Array.isArray(session.configOptions)) return undefined;
    const found = session.configOptions.find(
      (row) =>
        record(row) &&
        row.type === 'select' &&
        Array.isArray(row.options) &&
        (row.id === categoryOrId || row.category === categoryOrId),
    );
    return record(found) ? found : undefined;
  };

  const permissionOptionAdvertises = (option: ObjectValue | undefined, value: string): boolean =>
    !!option &&
    Array.isArray(option.options) &&
    option.options.some((entry) => record(entry) && entry.value === value);

  const currentModel = (): string | undefined => {
    const modelOption = findConfigOption('model');
    if (modelOption && validId(modelOption.currentValue)) {
      return modelOption.currentValue;
    }
    if (record(session.models) && validId(session.models.currentModelId)) {
      return session.models.currentModelId;
    }
    return options.model;
  };

  const createDashboard = (): MinimaxDashboardCollector | undefined => {
    const dashboardCallback = options.dashboard ?? options.onDashboard;
    return dashboardCallback
      ? new MinimaxDashboardCollector((update) => {
          if (parked) return;
          (options.dashboard ?? options.onDashboard)?.(update);
        }, currentModel)
      : undefined;
  };
  let dashboard = createDashboard();

  const finishPending = (reason: unknown) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    pending.clear();
    for (const reply of permissionReplies.values()) reply.cancel();
    permissionReplies.clear();
  };

  let resolveClosed!: () => void;
  const processClosed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  child.once('close', () => {
    closed = true;
    finishPending(
      makeError('RUNTIME_TRANSPORT_LOST', 'MiniMax ACP process closed without a confirmed result.'),
    );
    resolveClosed();
  });
  child.once('error', (cause: NodeJS.ErrnoException) => {
    poisoned = true;
    const code =
      cause.code === 'ENOENT' || cause.code === 'EACCES'
        ? 'EXECUTABLE_UNAVAILABLE'
        : 'AGENT_START_FAILED';
    finishPending(makeError(code, `MiniMax ACP could not be started: ${cause.message}`));
  });
  child.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stderrTail = (stderrTail + text).slice(-STDERR_DIAGNOSTIC_LIMIT);
    if (!parked) options.stderr?.(chunk);
  });
  child.stdin.on('error', () => {
    poisoned = true;
    finishPending(makeError('RUNTIME_TRANSPORT_LOST', 'MiniMax ACP input channel closed.'));
  });

  const send = (frame: ObjectValue, submitted?: () => void) => {
    if (closed || poisoned || child.stdin.destroyed) {
      throw makeError('RUNTIME_TRANSPORT_LOST', 'MiniMax ACP is unavailable.');
    }
    submitted?.();
    child.stdin.write(JSON.stringify(frame) + '\n');
  };

  const request = (
    method: string,
    params: ObjectValue,
    timeout = options.requestTimeoutMs ?? 30_000,
    submitted?: (requestId: number) => void,
  ): Promise<unknown> => {
    const requestId = ++sequence;
    return new Promise((resolve, reject) => {
      const entry: {
        resolve(value: unknown): void;
        reject(reason: unknown): void;
        timer?: ReturnType<typeof setTimeout>;
      } = { resolve, reject };
      if (timeout > 0) {
        entry.timer = setTimeout(() => {
          pending.delete(requestId);
          poisoned = true;
          reject(
            makeError(
              'ACP_REQUEST_TIMEOUT',
              `MiniMax ACP request '${method}' did not complete in time.`,
            ),
          );
        }, timeout);
      }
      pending.set(requestId, entry);
      try {
        send({ jsonrpc: '2.0', id: requestId, method, params }, () => submitted?.(requestId));
      } catch (cause) {
        pending.delete(requestId);
        clearTimeout(entry.timer);
        reject(cause);
      }
    });
  };

  const emit = (value: ObjectValue) => {
    if (parked) return;
    (active ? active.options.emit : initializing ? options.emit : undefined)?.(value);
  };

  const lifecycle = (event: string, extra: ObjectValue = {}) =>
    emit({ method: 'crossnode/minimax', params: { event, sessionId, ...extra } });

  const notifyCancel = () => {
    const turn = active;
    if (!turn || turn.cancelling) return;
    turn.cancelling = true;
    turn.abort.abort();
    if (sessionId) {
      try {
        send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
      } catch {
        /* Prompt request retains authoritative transport error. */
      }
    }
    for (const reply of permissionReplies.values()) reply.cancel();
  };

  const findPermissionOption = (
    offeredOptions: unknown[],
    preferredId: string,
    fallbackKind: string,
  ): ObjectValue | undefined => {
    const byId = offeredOptions.find(
      (entry) => record(entry) && entry.optionId === preferredId && validId(entry.optionId),
    );
    if (record(byId)) return byId;
    const byKind = offeredOptions.find(
      (entry) => record(entry) && entry.kind === fallbackKind && validId(entry.optionId),
    );
    return record(byKind) ? byKind : undefined;
  };

  const handleClientRequest = (frame: ObjectValue) => {
    const requestId = frame.id as string | number;
    const params = record(frame.params) ? frame.params : {};
    if (frame.method !== 'session/request_permission') {
      lifecycle('native_client_method_rejected', { method: safeLabel(frame.method) });
      try {
        send({
          jsonrpc: '2.0',
          id: requestId,
          error: { code: -32601, message: 'Crossnode has not enabled this ACP client method.' },
        });
      } catch {
        /* Transport already closed. */
      }
      return;
    }

    const turn = active;
    let answered = false;
    const answer = (outcome: ObjectValue) => {
      if (answered) return;
      answered = true;
      permissionReplies.delete(requestId);
      if (!closed && !poisoned) {
        try {
          send({ jsonrpc: '2.0', id: requestId, result: { outcome } });
        } catch {
          /* Transport closed before reply could flush. */
        }
      }
    };
    const cancel = () => answer({ outcome: 'cancelled' });

    const sessionMatches = params.sessionId === sessionId;
    if (
      !turn ||
      turn.cancelling ||
      !sessionMatches ||
      !record(params.toolCall) ||
      !validId(params.toolCall.toolCallId) ||
      !Array.isArray(params.options)
    ) {
      lifecycle('native_permission_cancelled', {
        toolCallId: record(params.toolCall) ? safeLabel(params.toolCall.toolCallId) : null,
        reason: !turn
          ? 'NO_ACTIVE_TURN'
          : turn.cancelling
            ? 'TURN_CANCELLING'
            : !sessionMatches
              ? 'SESSION_MISMATCH'
              : 'INVALID_REQUEST',
      });
      cancel();
      return;
    }

    permissionReplies.set(requestId, { cancel });
    const toolCall = params.toolCall;
    const toolCallId = toolCall.toolCallId as string;
    const offeredOptions = params.options as unknown[];
    const offered = offeredOptions.map((entry) => (record(entry) ? safeLabel(entry.optionId ?? entry.kind) : null));

    // Branch 1: MiniMax questionnaire fallback via `questionnaire:<id>:[<stepId>:]<optId>` options
    const questionnaireOptions = offeredOptions.filter(
      (entry): entry is ObjectValue =>
        record(entry) &&
        typeof entry.optionId === 'string' &&
        entry.optionId.startsWith('questionnaire:'),
    );
    if (questionnaireOptions.length > 0) {
      const cancelOpt = questionnaireOptions.find(
        (entry) =>
          String(entry.optionId).endsWith(':cancel') || entry.kind === 'reject_once',
      );
      const choiceOpts = questionnaireOptions.filter((entry) => entry !== cancelOpt);
      const userInputHandler = turn.options.nativeUserInput ?? options.nativeUserInput;
      const denyQuestionnaire = () => {
        if (cancelOpt && validId(cancelOpt.optionId)) {
          answer({ outcome: 'selected', optionId: cancelOpt.optionId });
        } else {
          cancel();
        }
      };
      if (!userInputHandler || options.swarm?.unattended || choiceOpts.length === 0) {
        denyQuestionnaire();
        return;
      }
      const question: UserQuestion = {
        id: toolCallId,
        question: safeLabel(toolCall.title) ?? 'Select an option',
        options: choiceOpts.map((entry) => ({
          label: safeLabel(entry.name) ?? String(entry.optionId),
        })),
        multi_select: false,
        allow_custom: false,
        secret: false,
      };
      const reqSignal = AbortSignal.any([turn.options.signal, turn.abort.signal]);
      void userInputHandler(
        {
          request_id: `${sessionId}:${toolCallId}`,
          tool_name: 'questionnaire',
          questions: [question],
        },
        reqSignal,
      ).then(
        (answers) => {
          if (answered || reqSignal.aborted) {
            cancel();
            return;
          }
          const first = answers.find((a) => a.id === question.id) ?? answers[0];
          const chosenLabels = first ? nativeAnswerValues(first) : [];
          const pickedLabel = chosenLabels[0];
          const matched = pickedLabel
            ? choiceOpts.find(
                (entry) =>
                  (safeLabel(entry.name) ?? String(entry.optionId)) === pickedLabel ||
                  entry.optionId === pickedLabel,
              )
            : undefined;
          if (matched && validId(matched.optionId)) {
            answer({ outcome: 'selected', optionId: matched.optionId });
          } else {
            denyQuestionnaire();
          }
        },
        () => {
          denyQuestionnaire();
        },
      );
      return;
    }

    const announced = turn.toolNames.get(toolCallId);
    const name = validId(toolCall.name) ? toolCall.name : (announced ?? null);
    const tool = safeLabel(name) ?? safeLabel(toolCall.title);
    const denyOpt = findPermissionOption(offeredOptions, 'deny', 'reject_once');
    const deny = (reason: string, message?: string) => {
      turn.blockedTools.push(tool ?? toolCallId);
      lifecycle('native_permission_blocked', {
        toolCallId,
        reason,
        ...(message ? { message } : {}),
        tool,
        kind: safeLabel(toolCall.kind),
        offered,
        decision: denyOpt ? denyOpt.optionId : 'cancelled',
      });
      if (denyOpt && validId(denyOpt.optionId)) {
        answer({ outcome: 'selected', optionId: denyOpt.optionId });
      } else {
        cancel();
      }
    };

    const isBridge =
      isBridgeToolName(name, bridgePrefixes) &&
      (announced === undefined || announced === name);
    const activePermission =
      turn.options.nativeControls?.permission_mode ??
      options.nativeControls?.permission_mode ??
      'default';
    const activeSubagentPolicy = turn.options.subagentPolicy ?? currentSubagentPolicy;

    const gate = evaluateMinimaxPermissionGate({
      toolName: name ?? tool,
      isBridge,
      activePermission,
      subagentPolicy: activeSubagentPolicy,
      swarm: options.swarm,
    });

    if (gate.action === 'allow') {
      const allowOnce = findPermissionOption(offeredOptions, 'allow-once', 'allow_once');
      if (allowOnce && validId(allowOnce.optionId)) {
        lifecycle('native_permission_allowed', {
          toolCallId,
          reason: gate.reason,
          tool,
          offered,
          decision: allowOnce.optionId,
        });
        answer({ outcome: 'selected', optionId: allowOnce.optionId });
        return;
      }
      deny('NO_ALLOW_ONCE_OPTION');
      return;
    }

    if (gate.action === 'deny') {
      deny(gate.reason, gate.message);
      return;
    }

    // Delegate non-bridge tool permission to Crossnode's native approval handler.
    const approvalHandler = turn.options.nativeApproval ?? options.nativeApproval;
    if (!approvalHandler) {
      deny('NO_APPROVAL_HANDLER');
      return;
    }

    const reqSignal = AbortSignal.any([turn.options.signal, turn.abort.signal]);
    void approvalHandler(
      {
        request_id: `${sessionId}:${toolCallId}:${String(requestId)}`,
        tool_name: name ?? tool ?? 'minimax_tool',
        input: toolCall.rawInput ?? {},
      },
      reqSignal,
    ).then(
      (decision) => {
        if (answered || reqSignal.aborted) {
          cancel();
          return;
        }
        if (decision?.behavior === 'allow') {
          const allowOnce = findPermissionOption(offeredOptions, 'allow-once', 'allow_once');
          if (allowOnce && validId(allowOnce.optionId)) {
            lifecycle('native_permission_allowed', {
              toolCallId,
              reason: 'NATIVE_APPROVAL',
              tool,
              offered,
              decision: allowOnce.optionId,
            });
            answer({ outcome: 'selected', optionId: allowOnce.optionId });
            return;
          }
          deny('NO_ALLOW_ONCE_OPTION');
          return;
        }
        deny('NATIVE_APPROVAL_DENIED');
      },
      () => {
        deny('NATIVE_APPROVAL_FAILED');
      },
    );
  };

  const receive = (value: unknown) => {
    if (!record(value) || value.jsonrpc !== '2.0') {
      throw makeError('ACP_PROTOCOL_ERROR', 'Invalid MiniMax ACP frame.');
    }
    if (typeof value.method === 'string') {
      if (value.id !== undefined) {
        if (typeof value.id !== 'string' && typeof value.id !== 'number') {
          throw makeError('ACP_PROTOCOL_ERROR', 'Invalid MiniMax ACP request ID.');
        }
        handleClientRequest(value);
        return;
      }
      if (value.method === 'session/update') {
        if (
          !record(value.params) ||
          !validId(value.params.sessionId) ||
          !record(value.params.update)
        ) {
          throw makeError('ACP_PROTOCOL_ERROR', 'Invalid MiniMax ACP session update.');
        }
        if (sessionId && value.params.sessionId !== sessionId) {
          // Ignore updates for unrelated sessions (e.g. delegated child sessions).
          return;
        }
        const update = value.params.update;
        if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
          session.configOptions = update.configOptions;
        }
        if (
          update.sessionUpdate === 'current_mode_update' &&
          validId(update.currentModeId) &&
          record(session.modes)
        ) {
          session.modes.currentModeId = update.currentModeId;
        }
        if (
          update.sessionUpdate === 'available_commands_update' &&
          Array.isArray(update.availableCommands)
        ) {
          availableCommands = structuredClone(update.availableCommands);
          session.availableCommands = structuredClone(update.availableCommands);
        }
        dashboard?.setSession(value.params.sessionId);
        if (update.sessionUpdate === 'session_info_update' && !replaying && typeof update.title === 'string') {
          if (!hasCrossnodePromptContext(update.title)) {
            const normalized = normalizeNativeTitle(update.title);
            if (normalized) observedSessionTitle = normalized;
          }
          if (!active) {
            if (!parked && options.onSessionInfo) {
              options.onSessionInfo({ sessionId: value.params.sessionId, title: update.title });
            }
            return;
          }
        }
        if (
          active &&
          !replaying &&
          (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
          validId(update.toolCallId) &&
          validId(update.name)
        ) {
          const known = active.toolNames.get(update.toolCallId);
          if (known === undefined) active.toolNames.set(update.toolCallId, update.name);
          else if (known !== update.name) active.toolNames.set(update.toolCallId, null);
        }
        if (replaying) {
          emit({
            method: value.method,
            params: {
              sessionId: value.params.sessionId,
              update: {
                sessionUpdate: typeof update.sessionUpdate === 'string' ? update.sessionUpdate : 'unknown',
              },
            },
            crossnode: { provider: 'minimax', replay: true },
          });
          return;
        }
        dashboard?.observe(update);
        emit({ ...value, crossnode: { provider: 'minimax', replay: false } });
        return;
      }
      emit({ ...value, crossnode: { provider: 'minimax', replay: replaying } });
      return;
    }

    if (typeof value.id !== 'number') return;
    const entry = pending.get(value.id);
    if (!entry) return;
    pending.delete(value.id);
    clearTimeout(entry.timer);
    if (record(value.error)) {
      const rpcCode = typeof value.error.code === 'number' ? value.error.code : undefined;
      const rpcMessage =
        typeof value.error.message === 'string' && value.error.message
          ? value.error.message
          : 'MiniMax ACP request failed.';
      entry.reject(
        makeError('ACP_RPC_ERROR', rpcMessage, {
          rpcCode,
          ...(value.error.data !== undefined ? { data: value.error.data } : {}),
        }),
      );
    } else {
      entry.resolve(value.result);
    }
  };

  const decoder = new StringDecoder('utf8');
  let fragments: string[] = [];
  let fragmentBytes = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    if (poisoned) return;
    const text = decoder.write(chunk);
    let start = 0;
    for (;;) {
      const end = text.indexOf('\n', start);
      const part = text.slice(start, end < 0 ? undefined : end);
      fragments.push(part);
      fragmentBytes += Buffer.byteLength(part, 'utf8');
      if (fragmentBytes > maxFrameBytes) {
        poisoned = true;
        finishPending(makeError('ACP_FRAME_LIMIT', 'MiniMax ACP output frame exceeded limit.'));
        void terminateOwned(child).catch(() => {});
        return;
      }
      if (end < 0) break;
      const line = fragments.join('').trim();
      fragments = [];
      fragmentBytes = 0;
      start = end + 1;
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        poisoned = true;
        finishPending(makeError('ACP_PROTOCOL_ERROR', 'MiniMax ACP emitted invalid JSON.'));
        void terminateOwned(child).catch(() => {});
        return;
      }
      try {
        receive(parsed);
      } catch (cause) {
        poisoned = true;
        finishPending(cause);
        void terminateOwned(child).catch(() => {});
        return;
      }
      if (poisoned) return;
    }
  });

  const applyConfigOption = async (option: ObjectValue, value: string): Promise<void> => {
    if (!sessionId || !validId(option.id)) return;
    const result = await request('session/set_config_option', {
      sessionId,
      configId: option.id,
      value,
    });
    if (record(result) && Array.isArray(result.configOptions)) {
      session.configOptions = result.configOptions;
    } else {
      option.currentValue = value;
    }
  };

  const applyPermissionMode = async (crossnodePermissionMode: string): Promise<void> => {
    const target = desiredMcodePermissionMode(crossnodePermissionMode);
    const permOption = findConfigOption('permissionMode');
    if (permOption && permissionOptionAdvertises(permOption, target) && permOption.currentValue !== target) {
      await applyConfigOption(permOption, target);
    }
  };

  const applySessionMode = async (wantedMode: 'default' | 'plan'): Promise<void> => {
    if (!sessionId || !record(session.modes) || !Array.isArray(session.modes.availableModes)) {
      if (wantedMode === 'plan') {
        throw makeError(
          'SESSION_CONTROL_UNSUPPORTED',
          'MiniMax did not advertise Plan mode for this session.',
        );
      }
      return;
    }
    const available = session.modes.availableModes.some(
      (mode) => record(mode) && mode.id === wantedMode,
    );
    if (!available) {
      if (wantedMode === 'plan') {
        throw makeError(
          'SESSION_CONTROL_UNSUPPORTED',
          'MiniMax did not advertise Plan mode for this session.',
        );
      }
      return;
    }
    if (session.modes.currentModeId !== wantedMode) {
      await request('session/set_mode', { sessionId, modeId: wantedMode });
      session.modes.currentModeId = wantedMode;
    }
  };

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
      throw makeError('RUNTIME_TRANSPORT_LOST', 'MiniMax runtime is unavailable.');
    }
    if (active || preparingPrompt || configuring) {
      throw makeError('CONVERSATION_BUSY', 'MiniMax runtime is busy.');
    }
    configuring = true;
    try {
      if (settings.model !== undefined && settings.model !== currentModel()) {
        const modelOption = findConfigOption('model');
        if (modelOption && acpSelectIncludes(modelOption, settings.model)) {
          await applyConfigOption(modelOption, settings.model);
        } else if (
          record(session.models) &&
          Array.isArray(session.models.availableModels) &&
          session.models.availableModels.some(
            (row) => record(row) && row.modelId === settings.model,
          )
        ) {
          const result = await request('session/set_model', {
            sessionId,
            modelId: settings.model,
          });
          if (record(result)) {
            if (Array.isArray(result.configOptions)) session.configOptions = result.configOptions;
            if (record(result.models)) session.models = result.models;
          }
        } else {
          return false;
        }
      }
      signal.throwIfAborted();
      if (settings.reasoningEffort !== undefined) {
        const thoughtOption =
          findConfigOption('thinkingEffort') ?? findConfigOption('thought_level');
        if (!thoughtOption || !acpSelectIncludes(thoughtOption, settings.reasoningEffort)) {
          return false;
        }
        if (thoughtOption.currentValue !== settings.reasoningEffort) {
          await applyConfigOption(thoughtOption, settings.reasoningEffort);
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

  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      const activeSessionId = sessionId;
      const canCloseSession =
        !closed &&
        !poisoned &&
        !!activeSessionId &&
        record(initialized.agentCapabilities) &&
        record(initialized.agentCapabilities.sessionCapabilities) &&
        record(initialized.agentCapabilities.sessionCapabilities.close);
      if (canCloseSession) {
        await Promise.race([
          request('session/close', { sessionId: activeSessionId }, 1000).catch(() => {}),
          new Promise<void>((done) => setTimeout(done, 1000)),
        ]);
      }
      closed = true;
      dashboard?.close();
      notifyCancel();
      finishPending(makeError('RUNTIME_CLOSED', 'MiniMax runtime was closed.'));
      await terminateOwned(child, { gracefulMs: 1500 }).catch(() => {});
      await Promise.race([
        processClosed,
        new Promise<void>((done) => setTimeout(done, 1000)),
      ]);
    })();
    return closing;
  };

  const mapDiagnosticError = (cause: unknown): unknown => {
    const classified =
      classifyMinimaxRpcError(cause) ?? classifyMinimaxText(stderrTail);
    if (classified === 'AUTHENTICATION_REQUIRED') {
      return makeError(
        'AUTHENTICATION_REQUIRED',
        'MiniMax Code authentication is required. Run `mcode login` or configure MCODE_PROVIDER_API_KEY.',
      );
    }
    if (classified === 'NETWORK_UNREACHABLE') {
      return makeError(
        'NETWORK_UNREACHABLE',
        'MiniMax Code could not reach MiniMax services; check network or proxy settings.',
      );
    }
    return cause;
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

  try {
    options.progress?.('initializing_agent');
    const init = await request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        auth: { terminal: true },
        plan: {},
        _meta: { 'minimax-code/extensions': { version: 1, notifications: true } },
      },
      clientInfo: { name: 'crossnode', version: '1.0.0' },
    });
    if (!record(init) || init.protocolVersion !== 1 || !record(init.agentCapabilities)) {
      throw makeError('ACP_PROTOCOL_UNSUPPORTED', 'MiniMax did not negotiate ACP v1.');
    }
    initialized = init;
    const initMeta = record(init._meta) ? init._meta : {};
    const extMeta = record(initMeta['minimax-code/extensions'])
      ? initMeta['minimax-code/extensions']
      : undefined;
    if (extMeta && Array.isArray(extMeta.methods)) {
      supportsSteering = extMeta.methods.includes('mcode/session/steer');
    }
    startupSignal?.throwIfAborted();
  } catch (cause) {
    await close();
    if (startupSignal?.aborted) {
      startupSignal.throwIfAborted();
    }
    throw mapDiagnosticError(cause);
  } finally {
    if (startupSignal) startupSignal.removeEventListener('abort', onStartupAbort);
  }
  if (precomputed.parkAfterInit) {
    parked = true;
    initializing = false;
  }

  const turnCancelledMessageIds = (turn: Turn): string[] =>
    [turn.nativeInputId, ...turn.steeredIds].filter(Boolean);

  const hasPlanMode = () =>
    record(session.modes) &&
    Array.isArray(session.modes.availableModes) &&
    session.modes.availableModes.some((mode) => record(mode) && mode.id === 'plan');

  const hasCompactCommand = () =>
    availableCommands === undefined ||
    availableCommands.some((cmd) => record(cmd) && cmd.name === 'compact');

  const runtimeHandle: MinimaxRuntime = {
    get alive() {
      return !closed && !poisoned;
    },
    get sessionId() {
      return sessionId;
    },
    get nativeSession() {
      return structuredClone(session);
    },
    get capabilities() {
      return {
        compact: hasCompactCommand(),
        plan: hasPlanMode(),
      };
    },
    get interjectionCapability(): NativeInterjectionCapability {
      if (!supportsSteering || steeringUnsupported) {
        return { supported: false, reason: 'NATIVE_STEERING_UNSUPPORTED' };
      }
      if (closed || closing || poisoned) {
        return { supported: false, reason: 'NO_ACTIVE_TURN' };
      }
      if (active) {
        if (active.cancelling) {
          return { supported: false, reason: 'NO_ACTIVE_TURN' };
        }
        if (active.kind !== 'prompt') {
          return { supported: false, reason: 'CONTROL_IN_PROGRESS' };
        }
      }
      return { supported: true };
    },
    configureTurn,
    async interject(input) {
      const prior = interjections.get(input.id);
      if (prior) {
        return prior.text === input.text
          ? prior.result
          : rejectedInterjection('IDEMPOTENCY_CONFLICT');
      }
      if (input.signal.aborted) return rejectedInterjection('CANCELLED');
      if (!input.id || !input.text.trim() || input.text.length > 100_000) {
        return rejectedInterjection('INVALID_INPUT');
      }
      if (!supportsSteering || steeringUnsupported) {
        return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED');
      }
      const turn = active;
      if (closed || closing || poisoned || !turn || turn.cancelling) {
        return rejectedInterjection('NO_ACTIVE_TURN');
      }
      if (turn.kind !== 'prompt') {
        return rejectedInterjection('CONTROL_IN_PROGRESS');
      }
      if (!sessionId) {
        return rejectedInterjection('TURN_NOT_READY');
      }
      if (turn.steeredIds.length >= 63 || interjections.size >= 256) {
        return rejectedInterjection('INTERJECTION_LIMIT');
      }

      const runSteer = async (): Promise<NativeInterjectionResult> => {
        if (input.signal.aborted) return rejectedInterjection('CANCELLED');
        if (!supportsSteering || steeringUnsupported) {
          return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED');
        }
        if (closed || closing || poisoned || active !== turn || turn.cancelling) {
          return rejectedInterjection('NO_ACTIVE_TURN');
        }
        if (turn.kind !== 'prompt') {
          return rejectedInterjection('CONTROL_IN_PROGRESS');
        }
        if (!sessionId) {
          return rejectedInterjection('TURN_NOT_READY');
        }
        if (turn.steeredIds.length >= 63) {
          return rejectedInterjection('INTERJECTION_LIMIT');
        }
        try {
          const steerWork = request(
            'mcode/session/steer',
            {
              sessionId,
              text: input.text,
              clientRequestId: input.id,
            },
            options.interjectionTimeoutMs ?? 15_000,
          );
          const response = await awaitInterjectionReceipt(steerWork, input.signal);
          const turnId =
            record(response) && typeof response.turnId === 'string' && response.turnId
              ? response.turnId
              : undefined;
          const nativeMessageId = turnId
            ? `mcode-steer:${turnId}:${input.id}`
            : `mcode-steer:${input.id}`;
          turn.steeredIds.push(nativeMessageId);
          lifecycle('interjection_accepted', {
            nativeInputId: nativeMessageId,
            interjectionId: input.id,
          });
          return {
            status: 'accepted',
            delivery: 'current_turn',
            native_message_id: nativeMessageId,
          };
        } catch (cause) {
          const rpcCode = record(cause) ? cause.rpcCode : undefined;
          if (rpcCode === -32601) {
            steeringUnsupported = true;
            return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED');
          }
          if (typeof rpcCode === 'number') {
            return rejectedInterjection('NATIVE_INPUT_REJECTED');
          }
          return {
            status: 'unknown',
            delivery: 'current_turn',
            reason: 'NATIVE_RECEIPT_UNCONFIRMED',
          };
        }
      };

      const result = turn.steerChain.then(runSteer, runSteer);
      turn.steerChain = result.then(
        () => undefined,
        () => undefined,
      );
      interjections.set(input.id, { text: input.text, result });
      return result;
    },
    async interruptCurrent(signal) {
      const turn = active;
      if (!turn) {
        return {
          status: 'idle',
          reusable: !closed && !poisoned,
          sessionId: sessionId ?? null,
          cancelledMessageIds: [],
        };
      }
      signal?.throwIfAborted();
      notifyCancel();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), options.interruptTimeoutMs ?? 5000);
      });
      try {
        const result = await Promise.race([turn.done.catch(() => null), timeout]);
        return result?.status === 'cancelled' && !closed && !poisoned
          ? {
              status: 'stopped',
              reusable: true,
              sessionId: sessionId ?? null,
              cancelledMessageIds: turnCancelledMessageIds(turn),
            }
          : {
              status: 'unconfirmed',
              reusable: false,
              sessionId: sessionId ?? null,
              cancelledMessageIds: [],
              reason: 'NATIVE_CANCEL_UNCONFIRMED',
            };
      } finally {
        clearTimeout(timer);
      }
    },
    async prompt(input) {
      input.signal.throwIfAborted();
      if (closed || poisoned || !sessionId) {
        throw makeError('RUNTIME_TRANSPORT_LOST', 'MiniMax runtime is unavailable.');
      }
      if (active) {
        throw makeError('CONVERSATION_BUSY', 'MiniMax already has an active prompt.');
      }
      if (preparingPrompt || configuring) {
        throw makeError(
          'CONVERSATION_BUSY',
          'MiniMax is preparing another prompt or configuration.',
        );
      }
      preparingPrompt = true;
      try {
        const controls = input.nativeControls ?? options.nativeControls;
        if (controls?.provider && controls.provider !== 'minimax') {
          throw makeError('INVALID_CONFIG', 'Native settings belong to another Agent.');
        }
        if (input.nativeGoal !== undefined) {
          throw makeError(
            'SESSION_CONTROL_UNSUPPORTED',
            'MiniMax native goals are not supported in Crossnode.',
          );
        }
        const selectedPermission =
          input.nativeControls?.permission_mode ??
          options.nativeControls?.permission_mode ??
          'default';
        if (!SUPPORTED_PERMISSION_MODES.has(selectedPermission)) {
          throw makeError(
            'SESSION_CONTROL_UNSUPPORTED',
            `Unsupported MiniMax permission mode: ${selectedPermission}.`,
          );
        }
        const wantedMode: 'default' | 'plan' =
          input.mode === 'plan' || selectedPermission === 'plan' ? 'plan' : 'default';
        await applySessionMode(wantedMode);
        await applyPermissionMode(selectedPermission);
        input.signal.throwIfAborted();

        const promptBlocks: unknown[] = [{ type: 'text', text: input.prompt }];
        if (input.images?.length) {
          const promptCaps =
            record(initialized.agentCapabilities) &&
            record(initialized.agentCapabilities.promptCapabilities)
              ? initialized.agentCapabilities.promptCapabilities
              : {};
          if (promptCaps.image !== true) {
            throw makeError(
              'IMAGE_INPUT_UNSUPPORTED',
              'MiniMax did not advertise image prompts.',
            );
          }
          const imageLimits = imageLimitsForProvider('minimax');
          const maxImageTotal = Math.min(
            imageLimits.maxMessageImageBytes,
            attachmentTransportLimits.imageTotalBytes,
          );
          if (imageLimits.maxImages !== null && input.images.length > imageLimits.maxImages) {
            throw makeError('INVALID_CONFIG', 'MiniMax prompt exceeds maximum image count.');
          }
          let imageBytes = 0;
          for (const image of input.images) {
            if (
              !imageLimits.mediaTypes.includes(image.mime_type) ||
              !isCanonicalBase64(image.image_base64)
            ) {
              throw makeError('INVALID_CONFIG', 'Invalid MiniMax image input.');
            }
            const bytes = Buffer.from(image.image_base64, 'base64');
            imageBytes += bytes.length;
            if (
              bytes.length !== image.bytes ||
              bytes.length > imageLimits.maxImageBytes ||
              imageBytes > maxImageTotal ||
              'sha256:' + createHash('sha256').update(bytes).digest('hex') !== image.sha256
            ) {
              throw makeError(
                'INVALID_CONFIG',
                'MiniMax image failed byte, hash, or transport validation.',
              );
            }
            promptBlocks.push({
              type: 'image',
              mimeType: image.mime_type,
              data: image.image_base64,
            });
          }
        }

        let resolveDone!: (result: MinimaxRuntimeResult) => void;
        let rejectDone!: (cause: unknown) => void;
        const done = new Promise<MinimaxRuntimeResult>((resolve, reject) => {
          resolveDone = resolve;
          rejectDone = reject;
        });
        void done.catch(() => {});

        const turn: Turn = {
          options: input,
          abort: new AbortController(),
          done,
          kind: 'prompt',
          cancelling: false,
          nativeInputId: '',
          steeredIds: [],
          steerChain: Promise.resolve(),
          blockedTools: [],
          toolNames: new Map(),
          startedAt: Date.now(),
        };
        active = turn;
        preparingPrompt = false;

        let cancelTimer: ReturnType<typeof setTimeout> | undefined;
        const abort = () => {
          notifyCancel();
          cancelTimer = setTimeout(() => {
            if (active !== turn) return;
            poisoned = true;
            finishPending(
              makeError('NATIVE_CANCEL_UNCONFIRMED', 'MiniMax did not confirm cancellation.'),
            );
          }, options.interruptTimeoutMs ?? 5000);
        };
        input.signal.addEventListener('abort', abort, { once: true });

        lifecycle('session_started');
        dashboard?.beginTurn(sessionId);

        const promptHash =
          'sha256:' + createHash('sha256').update(input.prompt).digest('hex');

        try {
          const response = await request(
            'session/prompt',
            { sessionId, prompt: promptBlocks },
            0,
            (requestId) => {
              turn.nativeInputId = `mcode-prompt:${requestId}`;
              input.onSubmissionStarted?.();
              lifecycle('turn_started', { nativeInputId: turn.nativeInputId });
              emit({
                method: 'crossnode/promptAnchor',
                params: {
                  provider: 'minimax',
                  native_session_id: sessionId,
                  message_id: turn.nativeInputId,
                  prompt_sha256: promptHash,
                },
              });
            },
          );

          if (!record(response) || !validId(response.stopReason)) {
            throw makeError(
              'ACP_PROTOCOL_ERROR',
              'MiniMax omitted the prompt stop reason.',
            );
          }

          let status: string;
          let terminalError: { code: string; message: string } | undefined;
          if (response.stopReason === 'end_turn') {
            status = 'completed';
          } else if (response.stopReason === 'cancelled') {
            status = 'cancelled';
          } else if (response.stopReason === 'max_turn_requests') {
            status = 'failed';
            terminalError = {
              code: 'MAX_TURNS',
              message: 'MiniMax Code reached its maximum turn request limit.',
            };
          } else {
            status = 'unverified';
          }

          if (status === 'completed') dashboard?.finishTurn(response);
          else dashboard?.abortTurn(response);

          const reusable = status !== 'unverified' && !poisoned && !closed;
          if (!reusable) poisoned = true;

          const usage = record(response.usage) ? response.usage : undefined;
          lifecycle('turn_finished', {
            status,
            stopReason: response.stopReason,
            ...(usage ? { usage } : {}),
            ...(terminalError ? { error: terminalError } : {}),
            ...(turn.blockedTools.length
              ? { blockedTools: turn.blockedTools.slice(0, 20) }
              : {}),
          });

          const final: MinimaxRuntimeResult = {
            status,
            sessionId: sessionId ?? null,
            reusable,
            ...(status === 'cancelled'
              ? {
                  interrupt_receipt: {
                    cancelled_message_ids: turnCancelledMessageIds(turn),
                    native_input_id: turn.nativeInputId,
                  },
                }
              : {}),
          };
          resolveDone(final);
          return final;
        } catch (cause) {
          dashboard?.abortTurn();
          const mapped = mapDiagnosticError(cause);
          rejectDone(mapped);
          throw mapped;
        } finally {
          clearTimeout(cancelTimer);
          input.signal.removeEventListener('abort', abort);
          turn.abort.abort();
          for (const reply of permissionReplies.values()) reply.cancel();
          if (active === turn) active = undefined;
        }
      } finally {
        preparingPrompt = false;
      }
    },
    async control(input) {
      input.signal.throwIfAborted();
      if (input.action !== 'compact') {
        throw makeError('SESSION_CONTROL_UNSUPPORTED', 'Unsupported MiniMax session control.');
      }
      if (closed || poisoned || !sessionId) {
        throw makeError('RUNTIME_TRANSPORT_LOST', 'MiniMax runtime is unavailable.');
      }
      if (active) {
        throw makeError('CONVERSATION_BUSY', 'MiniMax already has an active prompt.');
      }
      if (preparingPrompt || configuring) {
        throw makeError(
          'CONVERSATION_BUSY',
          'MiniMax is preparing another prompt or configuration.',
        );
      }
      preparingPrompt = true;
      try {
        const instructions = input.instructions?.trim();
        const commandText = instructions ? `/compact ${instructions}` : '/compact';

        let resolveDone!: (result: MinimaxRuntimeResult) => void;
        let rejectDone!: (cause: unknown) => void;
        const done = new Promise<MinimaxRuntimeResult>((resolve, reject) => {
          resolveDone = resolve;
          rejectDone = reject;
        });
        void done.catch(() => {});

        const turn: Turn = {
          options: {
            prompt: commandText,
            signal: input.signal,
            emit: input.emit,
            onSubmissionStarted: input.onSubmissionStarted,
          },
          abort: new AbortController(),
          done,
          kind: 'compact',
          cancelling: false,
          nativeInputId: '',
          steeredIds: [],
          steerChain: Promise.resolve(),
          blockedTools: [],
          toolNames: new Map(),
          startedAt: Date.now(),
        };
        active = turn;
        preparingPrompt = false;

        let cancelTimer: ReturnType<typeof setTimeout> | undefined;
        const abort = () => {
          notifyCancel();
          cancelTimer = setTimeout(() => {
            if (active !== turn) return;
            poisoned = true;
            finishPending(
              makeError('NATIVE_CANCEL_UNCONFIRMED', 'MiniMax did not confirm cancellation.'),
            );
          }, options.interruptTimeoutMs ?? 5000);
        };
        input.signal.addEventListener('abort', abort, { once: true });

        lifecycle('session_started');
        dashboard?.beginTurn(sessionId);

        try {
          const response = await request(
            'session/prompt',
            { sessionId, prompt: [{ type: 'text', text: commandText }] },
            0,
            (requestId) => {
              turn.nativeInputId = `mcode-compact:${requestId}`;
              input.onSubmissionStarted?.();
              lifecycle('turn_started', {
                nativeInputId: turn.nativeInputId,
                control: 'compact',
              });
            },
          );
          if (!record(response) || !validId(response.stopReason)) {
            throw makeError(
              'ACP_PROTOCOL_ERROR',
              'MiniMax omitted the prompt stop reason.',
            );
          }
          const status =
            response.stopReason === 'end_turn'
              ? 'completed'
              : response.stopReason === 'cancelled'
                ? 'cancelled'
                : 'unverified';
          if (status === 'completed') dashboard?.finishTurn(response);
          else dashboard?.abortTurn(response);
          const reusable = status !== 'unverified' && !poisoned && !closed;
          if (!reusable) poisoned = true;
          const usage = record(response.usage) ? response.usage : undefined;
          lifecycle('turn_finished', {
            status,
            stopReason: response.stopReason,
            control: 'compact',
            ...(usage ? { usage } : {}),
          });
          const final: MinimaxRuntimeResult = {
            status,
            sessionId: sessionId ?? null,
            reusable,
            ...(status === 'cancelled'
              ? {
                  interrupt_receipt: {
                    cancelled_message_ids: [turn.nativeInputId],
                    native_input_id: turn.nativeInputId,
                  },
                }
              : {}),
          };
          resolveDone(final);
          return final;
        } catch (cause) {
          dashboard?.abortTurn();
          const mapped = mapDiagnosticError(cause);
          rejectDone(mapped);
          throw mapped;
        } finally {
          clearTimeout(cancelTimer);
          input.signal.removeEventListener('abort', abort);
          turn.abort.abort();
          for (const reply of permissionReplies.values()) reply.cancel();
          if (active === turn) active = undefined;
        }
      } finally {
        preparingPrompt = false;
      }
    },
    async readMetadata(selection = {}, signal) {
      if (closed || poisoned || active || preparingPrompt || configuring || signal?.aborted || !sessionId) {
        return;
      }
      const id = sessionId;
      const title = selection.title
        ? ((await readMinimaxSessionTitle(
            id,
            options.nativeConfig ?? initialOptions.nativeConfig,
            environment,
            signal,
          )) ??
          (observedSessionTitle ? { value: observedSessionTitle, source: 'provider' as const } : undefined))
        : undefined;
      if (closed || poisoned || active || preparingPrompt || configuring || signal?.aborted || sessionId !== id) {
        return;
      }
      return {
        source: 'minimax_session_store',
        native_session_id: id,
        ...(title ? { title } : {}),
      };
    },
    close,
  };

  let activated = false;
  const activateSession = async (
    turnOptions: MinimaxRuntimeOptions,
    precomputedMcpServers?: MinimaxMcpServer[],
  ): Promise<MinimaxRuntime> => {
    if (activated) {
      throw makeError('INVALID_STATE', 'Prepared MiniMax runtime has already been activated.');
    }
    if (closed || poisoned || child.exitCode !== null || child.signalCode !== null) {
      throw makeError('RUNTIME_TRANSPORT_LOST', 'Prepared MiniMax runtime is closed.');
    }
    activated = true;
    parked = false;
    initializing = true;
    options = turnOptions;
    currentSubagentPolicy = turnOptions.subagentPolicy;
    maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    dashboard?.close();
    dashboard = createDashboard();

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
      validateMinimaxSessionOptions(options);
      const mcpServers =
        precomputedMcpServers !== undefined
          ? precomputedMcpServers
          : await parseMcpServers(options);
      bridgePrefixes = buildBridgePrefixes(mcpServers);
      activateSignal?.throwIfAborted();

      const agentCapabilities = initialized.agentCapabilities as ObjectValue;
      const sessionCapabilities = record(agentCapabilities.sessionCapabilities)
        ? agentCapabilities.sessionCapabilities
        : {};
      if (options.fork && !record(sessionCapabilities.fork)) {
        throw makeError('NATIVE_FORK_UNAVAILABLE', 'MiniMax did not advertise ACP session/fork.');
      }

      const openSession = async (): Promise<unknown> => {
        sessionId = options.resume;
        replaying = !!options.resume;
        if (replaying) options.progress?.('restoring_session');
        else if (options.fork) options.progress?.('forking_session');
        try {
          const params = { cwd: options.cwd, mcpServers };
          if (options.fork) return await request('session/fork', { ...params, sessionId: options.fork.source_native_session_id });
          if (options.resume)
            return await resumeAcpSession(agentCapabilities, { ...params, sessionId: options.resume }, request, activateSignal);
          return await request('session/new', params);
        } finally {
          replaying = false;
        }
      };

      let created: unknown;
      try {
        created = await openSession();
      } catch (firstCause) {
        const isAuthRequired =
          record(firstCause) && firstCause.rpcCode === -32000;
        const apiKeyPresent = Boolean(environment.MCODE_PROVIDER_API_KEY?.trim());
        if (isAuthRequired && apiKeyPresent) {
          const methodId =
            environment.MAVIS_REGION === 'en'
              ? 'minimax-code-api-key-global'
              : 'minimax-code-api-key';
          await request('authenticate', { methodId });
          created = await openSession();
        } else {
          if (options.fork && record(firstCause) && firstCause.code === 'ACP_RPC_ERROR') {
            if (firstCause.rpcCode === -32601) {
              throw makeError(
                'NATIVE_FORK_UNAVAILABLE',
                'Installed MiniMax CLI does not implement ACP session/fork.',
              );
            }
            if (firstCause.rpcCode === -32002) {
              throw makeError(
                'NATIVE_FORK_UNAVAILABLE',
                'Source MiniMax native session was not found on the execution node.',
              );
            }
          }
          throw firstCause;
        }
      }

      if (options.fork) {
        if (
          !record(created) ||
          !validId(created.sessionId) ||
          created.sessionId === options.fork.source_native_session_id
        ) {
          throw makeError(
            'NATIVE_SESSION_MISMATCH',
            'MiniMax did not confirm a distinct forked native session.',
          );
        }
        sessionId = created.sessionId;
      } else if (options.resume) {
        if (
          !record(created) ||
          (created.sessionId !== undefined && created.sessionId !== options.resume)
        ) {
          throw makeError(
            'NATIVE_SESSION_MISMATCH',
            'MiniMax returned an unexpected resumed session identity.',
          );
        }
        sessionId = options.resume;
      } else {
        if (!record(created) || !validId(created.sessionId)) {
          throw makeError('NATIVE_SESSION_MISMATCH', 'MiniMax did not return a valid session ID.');
        }
        sessionId = created.sessionId;
      }

      session = {
        sessionId,
        ...(record(created.modes) ? { modes: structuredClone(created.modes) } : {}),
        ...(record(created.models) ? { models: structuredClone(created.models) } : {}),
        ...(Array.isArray(created.configOptions)
          ? { configOptions: structuredClone(created.configOptions) }
          : {}),
        ...(availableCommands ? { availableCommands: structuredClone(availableCommands) } : {}),
      };
      dashboard?.setSession(sessionId);

      // Apply initial permission mode, model, reasoning effort, and mode cleanly.
      const initialPermission = options.nativeControls?.permission_mode ?? 'default';
      if (SUPPORTED_PERMISSION_MODES.has(initialPermission)) {
        await applyPermissionMode(initialPermission);
      }
      if (options.model && options.model !== currentModel()) {
        const modelOption = findConfigOption('model');
        if (modelOption && acpSelectIncludes(modelOption, options.model)) {
          await applyConfigOption(modelOption, options.model);
        } else if (
          record(session.models) &&
          Array.isArray(session.models.availableModels) &&
          session.models.availableModels.some(
            (row) => record(row) && row.modelId === options.model,
          )
        ) {
          const res = await request('session/set_model', { sessionId, modelId: options.model });
          if (record(res)) {
            if (Array.isArray(res.configOptions)) session.configOptions = res.configOptions;
            if (record(res.models)) session.models = res.models;
          }
        }
      }
      if (options.reasoningEffort) {
        const thoughtOption =
          findConfigOption('thinkingEffort') ?? findConfigOption('thought_level');
        if (
          thoughtOption &&
          acpSelectIncludes(thoughtOption, options.reasoningEffort) &&
          thoughtOption.currentValue !== options.reasoningEffort
        ) {
          await applyConfigOption(thoughtOption, options.reasoningEffort);
        }
      }
      if (options.initialMode === 'plan' || initialPermission === 'plan') {
        await applySessionMode('plan');
      }
      activateSignal?.throwIfAborted();
    } catch (cause) {
      await close();
      if (activateSignal?.aborted) {
        activateSignal.throwIfAborted();
      }
      throw mapDiagnosticError(cause);
    } finally {
      initializing = false;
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

/**
 * Spawn and initialize a MiniMax Code (`mcode`) ACP process up through `initialize`,
 * stopping right before `session/new|load|fork` so it can be parked warm without
 * creating empty sessions on disk.
 */
export async function prepareMinimaxRuntime(
  options: MinimaxRuntimeOptions,
): Promise<PreparedMinimaxRuntime> {
  options.signal?.throwIfAborted();
  validateMinimaxExecutableArgs(options.executableArgs);

  const environment = prepareMinimaxChildEnvironment(
    options.env ?? process.env,
    options.nativeConfig,
  );
  const launch = await resolveMinimaxLaunchExecutable(options.executable, options.executableArgs);
  options.signal?.throwIfAborted();

  const core = await startMinimaxProcess(options, {
    environment,
    launch,
    parkAfterInit: true,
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

/**
 * MiniMax Code (`mcode@0.8.5`, ACP v1) resident runtime implementing Crossnode's
 * persistent `Runtime` interface over NDJSON JSON-RPC 2.0 stdin/stdout.
 */
export async function createMinimaxRuntime(
  options: MinimaxRuntimeOptions,
): Promise<MinimaxRuntime> {
  options.signal?.throwIfAborted();
  validateMinimaxSessionOptions(options);
  validateMinimaxExecutableArgs(options.executableArgs);

  const environment = prepareMinimaxChildEnvironment(
    options.env ?? process.env,
    options.nativeConfig,
  );
  const [mcpServers, launch] = await Promise.all([
    parseMcpServers(options),
    resolveMinimaxLaunchExecutable(options.executable, options.executableArgs),
  ]);
  options.signal?.throwIfAborted();

  const core = await startMinimaxProcess(options, {
    environment,
    launch,
    mcpServers,
    parkAfterInit: false,
  });
  return core.activateSession(options, mcpServers);
}
