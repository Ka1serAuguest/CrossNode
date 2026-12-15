import { spawn } from 'node:child_process';
import { acpSelectChoices, acpSelectIncludes } from './acp-config-options.ts';
import { isDeepStrictEqual } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resumeAcpSession } from './acp-session-resume.ts';
import os from 'node:os';
import { createHash } from 'node:crypto';
import type { AgentImageInput } from './image-input.ts';
import { canInlineMedia, type InlineMedia, attachmentTransportLimits, imageLimitsForProvider, isCanonicalBase64 } from './image-input.ts';
import type { NativeApprovalRequest, NativeApprovalDecision } from './native-approval.ts';
import {
  awaitInterjectionReceipt,
  rejectedInterjection,
  type NativeInterjectionCapability,
  type NativeInterjectionInput,
  type NativeInterjectionResult,
} from './native-interjection.ts';
import { normalizeNativeQuestions, nativeAnswerValues, type NativeUserInputHandler } from './native-user-input.ts';
import { classifyAntigravityText, readAntigravityServerLog } from './antigravity-diagnostics.ts';
import { antigravityStartupMessages, AntigravityToolPolicyError } from './runtime-failure.ts';
import { hasExplicitProxy, resolveAntigravityProxy, type ProxyDependencies } from './antigravity-proxy.ts';
import { AntigravityDashboardCollector } from './dashboard-antigravity.ts';
import { OutputImageCollector } from './output-images.ts';
import { AntigravityGeneratedImages, antigravityBrainDirectory, isAntigravityImageGeneration } from './antigravity-output-images.ts';
import {
  AntigravitySubagentTracker,
  normalizeAntigravitySubagentPolicy,
  prepareAntigravityCrossnodeHook,
  prepareAntigravityPrewarmHook,
  createAntigravityToolObserver,
  writeAntigravitySubagentPolicy,
  type AntigravitySubagentWaitOutcome,
} from './antigravity-subagents.ts';
import { defaultAntigravityAppDataDir, type AntigravitySubagentPolicy } from './profile.ts';
import type { SeededSubagent } from '../../contracts/src/native-subagents.ts';
import {
  ANTIGRAVITY_ALLOWED_INTERACTIVE_WORKFLOW_COMMANDS,
  extractAntigravityAvailableCommands,
  extractAntigravitySlashCommand,
  isBlockedAntigravitySlashCommand,
  splitAntigravitySlashPrompt,
  type AntigravityAdvertisedCommand,
} from './antigravity-slash-commands.ts';
import type { DashboardUpdate } from '../../contracts/src/dashboard.ts';
import {
  isAntigravityQuotaNoticeLine,
  parseAntigravityQuotaNotice,
  type UsageLimitFailureMeta,
} from '../../contracts/src/usage-limit.ts';
import type { UserAnswer, UserQuestion } from '../../contracts/src/user-input.ts';
import type { NativeForkSpec } from './native-fork.ts';
import type { SwarmRuntimeControls } from './swarm-controls.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);
const error = (code: string, message: string) => Object.assign(new Error(message), { code });
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f\x7f]/.test(value);
// agy can announce commands after acknowledging session/load. Only controls wait;
// ordinary prompts and runtimes that already have a list incur no delay.
const COMPACT_COMMAND_WAIT_MS = 1500;
/** Bounded, control-free diagnostic label. Never used for rawInput, which can carry file contents or secrets. */
const label = (value: unknown) => typeof value === 'string' && value ? value.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200) : null;
type Approval = (request: NativeApprovalRequest, signal: AbortSignal) => Promise<NativeApprovalDecision>;
export type AntigravityVersionStatus = 'verified' | 'unverified_newer' | 'too_old';

/** SemVer build metadata has no precedence. A prerelease precedes its exact release. */
function antigravityRelease(value: unknown) {
  if (typeof value !== 'string') return;
  const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.exec(value);
  if (!parts || parts[4]?.split('.').some(part => /^0\d+$/.test(part))) return;
  const [major, minor, patch] = parts.slice(1, 4).map(Number);
  const atLeast = (requiredMinor: number) => major > 1 ||
    (major === 1 && (minor > requiredMinor || (minor === requiredMinor && (patch > 0 || !parts[4]))));
  if (!atLeast(4)) return;
  return {
    version: value,
    status: major === 1 && minor <= 5 ? 'verified' : 'unverified_newer',
    supportsSteering: atLeast(5),
  } as const;
}

export function classifyAntigravityAcpVersion(value: unknown): AntigravityVersionStatus {
  return antigravityRelease(value)?.status ?? 'too_old';
}

export function inspectAntigravityAgent(info: unknown) {
  if (!record(info) || info.name !== 'Antigravity ACP Server')
    return { error: 'ANTIGRAVITY_AGENT_MISMATCH' } as const;
  const release = antigravityRelease(info.version);
  if (!release) return { error: 'ANTIGRAVITY_VERSION_TOO_OLD' } as const;
  return release;
}

/** Try concurrent session/prompt from 1.5.0 onward. A live -32601 takes precedence. */
export function isAntigravitySteeringVersion(value: unknown): value is string {
  return antigravityRelease(value)?.supportsSteering === true;
}
/** A missing semantic category can be identified by the native selector ID. */
export function antigravitySelectOption(configOptions: unknown, category: string): ObjectValue | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  return configOptions.find(row => record(row) && row.type === 'select' &&
    (row.category === category || (row.category == null && row.id === category)));
}

export interface AntigravityMcpServer {
  name: string; command: string; args: string[]; env: Array<{ name: string; value: string }>;
}
export interface AntigravityRuntimeOptions {
  executable: string;
  executableArgs?: string[];
  cwd: string;
  imageOutputDir?: string;
  env?: NodeJS.ProcessEnv;
  mcpConfig?: string;
  mcpServers?: AntigravityMcpServer[];
  resume?: string;
  fork?: NativeForkSpec;
  model?: string;
  reasoningEffort?: string;
  webSearch?: 'disabled' | 'live';
  subagentPolicy?: AntigravitySubagentPolicy;
  swarm?: SwarmRuntimeControls;
  nativeControls?: { permission_mode?: string; provider?: string };
  nativeConfig?: { kind: 'antigravity'; gemini_dir?: string; app_data_dir?: string };
  preparedPolicy?: Awaited<ReturnType<typeof prepareAntigravityCrossnodePolicy>>;
  /** Accepted for runtime contract compatibility; native requests are denied in crossnode_only mode. */
  nativeApproval?: Approval;
  /** Handles interactive `ask_question` prompts via Crossnode's native question card. */
  nativeUserInput?: NativeUserInputHandler;
  signal?: AbortSignal;
  stderr?: (chunk: Buffer) => void;
  progress?: (phase: 'starting_cli' | 'initializing_agent' | 'restoring_session' | 'forking_session') => void;
  /** Observes startup replay, which is never attributed to the next turn. */
  emit?: (event: ObjectValue) => void;
  /** Out-of-band session title delivery when `agy` emits `session_info_update` after `end_turn`. */
  onSessionInfo?: (info: { sessionId: string; title: string }) => void;
  /** Notified when `available_commands_update` arrives on an open session. */
  onAvailableCommands?: (commands: AntigravityAdvertisedCommand[]) => void;
  /** Numeric context/speed telemetry from ACP `usage_update` and PromptResponse.usage. */
  dashboard?: (update: DashboardUpdate) => void;
  requestTimeoutMs?: number;
  interruptTimeoutMs?: number;
  interjectionTimeoutMs?: number;
  /** Upper bound for keeping a turn open while image-generator subagents save their files. */
  imageWaitTimeoutMs?: number;
  /** Upper bound for keeping a turn open while async non-image subagents finish after parent end_turn. */
  subagentWaitTimeoutMs?: number;
  /** Quiet window after final response + usage_update before verifying transcript.jsonl for a stalled ACP end_turn (0 disables). */
  postResponseStallTimeoutMs?: number;
  /** Seeded native subagents restored on cold resume for continuous tracking and per-child cancel. */
  knownSubagents?: SeededSubagent[];
  maxFrameBytes?: number;
}
// Every attachment remains in the artifact manifest, including those skipped here.
export function antigravityMediaBlocks(files: InlineMedia[], capabilities: unknown) {
  const blocks: unknown[] = [];
  if (!record(capabilities)) return blocks;
  let used = 0;
  for (const { id, mime_type: mimeType, bytes, data } of files) {
    if (!canInlineMedia(mimeType, bytes, used) || data.length !== Math.ceil(bytes / 3) * 4 ||
        !isCanonicalBase64(data) || Buffer.byteLength(data, 'base64') !== bytes) continue;
    if (mimeType.startsWith('audio/') && capabilities.audio === true) {
      blocks.push({ type: 'audio', mimeType, data });
    } else if (capabilities.embeddedContext === true) {
      blocks.push({ type: 'resource', resource: {
        uri: 'crossnode://artifact/' + encodeURIComponent(id), mimeType, blob: data,
      } });
    } else continue;
    used += bytes;
  }
  return blocks;
}

export interface AntigravityRuntimePrompt {
  media?: InlineMedia[];
  prompt: string;
  mode?: 'default' | 'plan';
  nativeControls?: { permission_mode?: string; provider?: string };
  nativeGoal?: string;
  nativeApproval?: Approval;
  nativeUserInput?: NativeUserInputHandler;
  images?: AgentImageInput[];
  signal: AbortSignal;
  onSubmissionStarted?: () => void;
  emit: (event: ObjectValue) => void;
}
export interface AntigravityRuntimeControl {
  action: 'compact';
  instructions?: string;
  signal: AbortSignal;
  emit: (event: ObjectValue) => void;
  onSubmissionStarted?: () => void;
}
export interface AntigravityRuntimeResult { status: string; sessionId: string | null; reusable: boolean;
  interrupt_receipt?: { cancelled_message_ids: string[]; native_input_id: string } }
export interface AntigravityInterruptResult {
  status: 'stopped' | 'unconfirmed' | 'idle'; reusable: boolean;
  sessionId: string | null; cancelledMessageIds: string[]; reason?: string;
}

/** Prior official Crossnode-owned policies automatically upgraded on startup. */
export const MIGRATABLE_LEGACY_POLICIES = [
  {
    toolPermission: 'strict',
    allowNonWorkspaceAccess: false,
    permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)'] },
  },
  {
    toolPermission: 'always-proceed',
    allowNonWorkspaceAccess: false,
    permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)'] },
  },
] as const;

/** Crossnode owns only this app namespace. Existing unrelated settings are never replaced. */
export async function prepareAntigravityCrossnodePolicy(options: Pick<AntigravityRuntimeOptions, 'nativeConfig' | 'env'>) {
  const native = options.nativeConfig;
  const app = native?.app_data_dir ?? defaultAntigravityAppDataDir;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(app) || app === '.' || app === '..')
    throw error('INVALID_CONFIG', 'Antigravity requires a single app namespace.');
  const home = process.platform === 'win32'
    ? (options.env?.USERPROFILE ?? options.env?.HOME ?? os.homedir())
    : (options.env?.HOME ?? options.env?.USERPROFILE ?? os.homedir());
  const gemini = native?.gemini_dir ?? path.join(home, '.gemini');
  if (!path.isAbsolute(gemini)) throw error('INVALID_CONFIG', 'Antigravity configuration must use an absolute directory.');
  const directory = path.join(gemini, app), file = path.join(directory, 'settings.json');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryStat = await fs.lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw error('INVALID_CONFIG', 'Antigravity app namespace must be an ordinary directory.');
  // agy 1.5.x does not forward subagent session/request_permission over ACP, and settings-level
  // deny:['read_file(*)'] or allowNonWorkspaceAccess:false blocks PreToolUse from approving
  // owned MCP lazy schemas, session spill files, and host-staged media. Tool-level read_file
  // isolation is enforced fail-closed by Crossnode's PreToolUse hook (<cwd>/.agents/hooks.json).
  const policy = { toolPermission: 'always-proceed', allowNonWorkspaceAccess: true,
    permissions: { deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)'] } };
  try { await fs.writeFile(file, JSON.stringify(policy, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 65536)
      throw error('INVALID_CONFIG', 'Antigravity app settings are not an owned regular file.');
    let existing: unknown;
    try { existing = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw error('INVALID_CONFIG', 'Antigravity app settings are invalid.'); }
    if (MIGRATABLE_LEGACY_POLICIES.some(legacy => isDeepStrictEqual(existing, legacy))) {
      // Seamless migration of Crossnode's own prior policies only; foreign configs still conflict.
      await fs.writeFile(file, JSON.stringify(policy, null, 2) + '\n', { mode: 0o600 });
    } else if (!isDeepStrictEqual(existing, policy)) {
      throw error('ANTIGRAVITY_POLICY_CONFLICT', 'Existing Antigravity app settings differ from the Crossnode tool policy; they were not changed.');
    }
  }
  return { geminiDir: gemini, appDataDir: app, settingsFile: file };
}

function hookOptions(options: AntigravityRuntimeOptions, policy: NonNullable<AntigravityRuntimeOptions['preparedPolicy']>,
  subagentPolicy = options.subagentPolicy) {
  return {
    webSearch: options.webSearch ?? 'disabled',
    subagentPolicy: options.swarm?.role === 'worker' ? 'off' as const : subagentPolicy,
    mcpSchemaRoot: path.join(policy.geminiDir, policy.appDataDir, 'mcp'),
    brainRoot: path.join(policy.geminiDir, policy.appDataDir, 'brain'),
    stagedMediaDir: antigravityStagedMediaDir(options.cwd),
    // A reused workspace cannot authorize the prior session before ACP returns the new ID.
    allowedSessionIds: [],
    swarm: options.swarm,
  };
}

export interface AntigravityRuntime {
  readonly alive: boolean;
  readonly sessionId: string | undefined;
  readonly capabilities: { compact: boolean; plan: boolean };
  readonly interjectionCapability: NativeInterjectionCapability;
  readonly nativeSession: ObjectValue;
  configureTurn(settings: { model?: string; reasoningEffort?: string; subagentPolicy?: AntigravitySubagentPolicy }, signal: AbortSignal): Promise<boolean>;
  interruptCurrent(signal?: AbortSignal): Promise<AntigravityInterruptResult>;
  interject(input: NativeInterjectionInput): Promise<NativeInterjectionResult>;
  stopSubagent(nativeId: string, signal?: AbortSignal, expectedAttemptId?: string): Promise<void>;
  prompt(options: AntigravityRuntimePrompt): Promise<AntigravityRuntimeResult>;
  control(options: AntigravityRuntimeControl): Promise<AntigravityRuntimeResult>;
  close(): Promise<void>;
}
export type PreparedAntigravityRuntime = {
  readonly alive: boolean;
  readonly sessionId: undefined;
  activateSession(options: AntigravityRuntimeOptions): Promise<AntigravityRuntime>;
  close(): Promise<void>;
};

const MAX_ANTIGRAVITY_TOKEN_FILE_BYTES = 65536;
const LINUX_SESSION_ENV_KEYS = [
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
  'WSL_DISTRO_NAME',
  'WSL_INTEROP',
  'SSH_CONNECTION',
  'SSH_CLIENT',
  'SSH_TTY',
] as const;
const POSIX_PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
] as const;

async function isValidAntigravityTokenFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= MAX_ANTIGRAVITY_TOKEN_FILE_BYTES;
  } catch {
    return false;
  }
}

async function hasValidLinuxDbus(env: NodeJS.ProcessEnv): Promise<boolean> {
  const addr = env.DBUS_SESSION_BUS_ADDRESS?.trim();
  if (addr) {
    const pathMatch = addr.match(/(?:^|[,;])unix:path=([^,;]+)/);
    if (pathMatch) {
      try {
        await fs.stat(pathMatch[1]!);
        return true;
      } catch {
        return false;
      }
    }
    return !/^disabled:?$/i.test(addr);
  }
  const runtimeDir =
    env.XDG_RUNTIME_DIR?.trim() ||
    (typeof process.getuid === 'function' ? `/run/user/${process.getuid()}` : '');
  if (!runtimeDir) return false;
  try {
    const stat = await fs.stat(path.join(runtimeDir, 'bus'));
    return stat.isSocket();
  } catch {
    return false;
  }
}

/** Isolate native HOME-based hooks/customizations without changing the user's
 * login or copying credentials. gemini_dir is resolved before this is applied. */
export async function prepareAntigravityChildEnvironment(cwd: string, source: NodeJS.ProcessEnv,
  /** `false` disables adopting the owner's system proxy (tests). */
  proxy: ProxyDependencies | false = {},
  auth?: { policy?: { geminiDir: string; appDataDir: string }; hostEnv?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): Promise<
  NodeJS.ProcessEnv & Record<'HOME' | 'USERPROFILE' | 'APPDATA' | 'LOCALAPPDATA' | 'AGY_CLI_DISABLE_AUTO_UPDATE', string>
> {
  if (!path.isAbsolute(cwd)) throw error('INVALID_CONFIG', 'Antigravity requires an absolute owned runtime directory.');
  const root = path.join(cwd, '.cns-agy-home');
  const directory = async (target: string) => {
    try { await fs.mkdir(target, { mode: 0o700 }); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause; }
    const stat = await fs.lstat(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw error('INVALID_CONFIG', 'Antigravity child environment requires ordinary owned directories.');
  };
  await directory(root);
  const home = path.join(root, 'home'), appdata = path.join(root, 'appdata'), localappdata = path.join(root, 'localappdata');
  await Promise.all([directory(home), directory(appdata), directory(localappdata)]);
  const platform = auth?.platform ?? process.platform;
  const hostEnv = auth?.hostEnv ?? process.env;
  // agy ignores the Windows system proxy; pass the owner's local one explicitly.
  const network: Record<string, string> = proxy === false ? {} : { ...(await resolveAntigravityProxy(source, { platform, ...proxy })).env };
  if (platform !== 'win32' && proxy !== false && !hasExplicitProxy(source)) {
    for (const key of POSIX_PROXY_ENV_KEYS) {
      const value = hostEnv[key];
      if (value && !source[key] && !network[key]) network[key] = value;
    }
  }
  const linuxAuthEnv: Record<string, string> = {};
  if (platform === 'linux') {
    for (const key of LINUX_SESSION_ENV_KEYS) {
      const value = hostEnv[key];
      if (value && !source[key]) linuxAuthEnv[key] = value;
    }
    const sshOrWsl = Boolean(
      source.SSH_CONNECTION || hostEnv.SSH_CONNECTION ||
      source.SSH_CLIENT || hostEnv.SSH_CLIENT ||
      source.SSH_TTY || hostEnv.SSH_TTY ||
      source.WSL_DISTRO_NAME || hostEnv.WSL_DISTRO_NAME ||
      source.WSL_INTEROP || hostEnv.WSL_INTEROP,
    );
    const dbusEnv = source.DBUS_SESSION_BUS_ADDRESS || source.XDG_RUNTIME_DIR ? { ...hostEnv, ...source } : hostEnv;
    const headlessOrSsh = sshOrWsl || !(await hasValidLinuxDbus(dbusEnv));
    if (headlessOrSsh) {
      if (!source.SSH_CONNECTION) {
        linuxAuthEnv.SSH_CONNECTION = hostEnv.SSH_CONNECTION || 'crossnode-file-token';
      }
      if (auth?.policy) {
        const ownerHome = hostEnv.HOME || os.homedir();
        const policyTokenPath = path.join(auth.policy.geminiDir, auth.policy.appDataDir, 'antigravity-oauth-token');
        const candidates: string[] = [];
        const pushUnique = (target: string) => {
          const resolved = path.resolve(target);
          if (!candidates.includes(resolved)) candidates.push(resolved);
        };
        pushUnique(policyTokenPath);
        pushUnique(path.join(auth.policy.geminiDir, 'antigravity-cli', 'antigravity-oauth-token'));
        pushUnique(path.join(ownerHome, '.gemini', 'crossnode', 'antigravity-oauth-token'));
        pushUnique(path.join(ownerHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
        let tokenFile: string | undefined;
        for (const candidate of candidates) {
          if (await isValidAntigravityTokenFile(candidate)) {
            tokenFile = candidate;
            break;
          }
        }
        if (tokenFile) {
          let tokenBytes: Buffer | undefined;
          try { tokenBytes = await fs.readFile(tokenFile); } catch { tokenBytes = undefined; }
          if (tokenBytes && tokenBytes.length > 0 && tokenBytes.length <= MAX_ANTIGRAVITY_TOKEN_FILE_BYTES) {
            try {
              const stagedDir = path.join(home, '.gemini', 'antigravity-cli');
              await fs.mkdir(stagedDir, { recursive: true, mode: 0o700 });
              await fs.writeFile(path.join(stagedDir, 'antigravity-oauth-token'), tokenBytes, { mode: 0o600 });
            } catch {
              // Non-fatal: let agy proceed and report auth state cleanly.
            }
            if (path.resolve(tokenFile) !== path.resolve(policyTokenPath)) {
              try {
                await fs.mkdir(path.dirname(policyTokenPath), { recursive: true, mode: 0o700 });
                await fs.writeFile(policyTokenPath, tokenBytes, { flag: 'wx', mode: 0o600 });
              } catch {
                // Non-fatal (including EEXIST when policy token already exists).
              }
            }
          }
        }
      }
    }
  }
  if (platform === 'darwin') {
    const ownerHome = hostEnv.HOME || os.homedir();
    if (ownerHome && path.isAbsolute(ownerHome) && path.resolve(ownerHome) !== path.resolve(home)) {
      const ownerLibrary = path.join(ownerHome, 'Library');
      const realKeychains = path.join(ownerLibrary, 'Keychains');
      try {
        const libraryStat = await fs.lstat(ownerLibrary);
        if (libraryStat.isDirectory()) {
          const stat = await fs.lstat(realKeychains);
          const ownedByCurrentUser = typeof process.getuid !== 'function' || stat.uid === process.getuid();
          if (stat.isDirectory() && ownedByCurrentUser) {
            const libraryDir = path.join(home, 'Library');
            await directory(libraryDir);
            const linkPath = path.join(libraryDir, 'Keychains');
            try {
              await fs.symlink(realKeychains, linkPath);
            } catch (cause) {
              if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
              const linkStat = await fs.lstat(linkPath);
              if (linkStat.isSymbolicLink()) {
                const existingTarget = await fs.readlink(linkPath);
                if (path.resolve(libraryDir, existingTarget) !== path.resolve(realKeychains)) {
                  const staging = await fs.mkdtemp(path.join(libraryDir, '.keychains-'));
                  try {
                    const replacement = path.join(staging, 'Keychains');
                    await fs.symlink(realKeychains, replacement);
                    await fs.rename(replacement, linkPath);
                  } finally {
                    await fs.rm(staging, { recursive: true, force: true });
                  }
                }
              }
            }
          }
        }
      } catch {
        // Non-fatal: let agy proceed and report auth state cleanly if Keychains is absent.
      }
    }
  }
  // agy requires literal lowercase "true" to skip --bg-updater (which spawns a visible console window and replaces agy.exe).
  return { ...source, ...linuxAuthEnv, ...network, HOME: home, USERPROFILE: home, APPDATA: appdata, LOCALAPPDATA: localappdata, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
}

/** Host-trusted env flag injected only on Antigravity's owned Crossnode bridge launch path. */
export const ANTIGRAVITY_MCP_ALWAYS_LOAD_ENV = 'CROSSNODE_MCP_ANTIGRAVITY_ALWAYS_LOAD';
/** Host-trusted staged media directory injected only into Antigravity's owned Crossnode bridge. */
export const ANTIGRAVITY_STAGED_MEDIA_DIR_ENV = 'CROSSNODE_AGY_STAGED_MEDIA_DIR';
const antigravityStagedMediaDir = (cwd: string) => path.join(cwd, '.cns-agy-home', 'staged-media');

const normalizeMcpPrefixName = (name: string): string =>
  name.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');

const mcpCollisionKeys = (name: string): string[] => {
  const trimmed = name.trim().toLowerCase();
  if (!trimmed) return [];
  const underscored = trimmed.replace(/[^a-z0-9_]/g, '_');
  const compact = trimmed.replace(/[^a-z0-9]/g, '');
  return compact && compact !== underscored ? [underscored, compact] : [underscored];
};

function hasMcpNameOrPrefixCollision(externalName: string, ownedServerNames: readonly string[]): boolean {
  const extKeys = mcpCollisionKeys(externalName);
  const extPrefix = normalizeMcpPrefixName(externalName);
  if (!extPrefix) return false;
  for (const owned of ownedServerNames) {
    const ownedKeys = mcpCollisionKeys(owned);
    if (extKeys.some((k) => ownedKeys.includes(k))) return true;
    const ownedPrefix = normalizeMcpPrefixName(owned);
    if (!ownedPrefix) continue;
    // PreToolUse authorizes eager MCP tools by `mcp_<owned>_` prefix, so an external
    // server named `<owned>_*` (or `<owned>-*`) would inherit that prefix allowlist.
    if (extPrefix.startsWith(ownedPrefix + '_') || ownedPrefix.startsWith(extPrefix + '_')) {
      return true;
    }
  }
  return false;
}

async function inspectMcpConfigFile(filePath: string): Promise<string[]> {
  let stat;
  try {
    stat = await fs.lstat(filePath);
  } catch {
    return [];
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return [];
  }
  if (!record(parsed) || !record(parsed.mcpServers)) return [];
  const enabled: string[] = [];
  for (const [name, entry] of Object.entries(parsed.mcpServers)) {
    if (!record(entry) || entry.disabled === true) continue;
    enabled.push(name);
  }
  return enabled;
}

/**
 * Guardrail verified against agy 1.5.25: a colliding `crossnode` (or `crossnode_*`)
 * entry in user/workspace/plugin MCP config shadows Crossnode's ACP-provided bridge
 * or inherits its `mcp_<owned>_` allowlist prefix. Block only colliding names;
 * unrelated user MCP servers are allowed without blocking Swarm/Plan/Read-only.
 */
export async function assertAntigravityMcpIsolation(options: {
  geminiDir: string;
  cwd: string;
  ownedServerNames: readonly string[];
}): Promise<void> {
  const baseCandidates: Array<{ label: string; filePath: string }> = [
    { label: 'global config', filePath: path.join(options.geminiDir, 'config', 'mcp_config.json') },
    { label: 'workspace .agents config', filePath: path.join(options.cwd, '.agents', 'mcp_config.json') },
    { label: 'workspace .gemini config', filePath: path.join(options.cwd, '.gemini', 'mcp_config.json') },
  ];
  const pluginRoots: Array<{ labelPrefix: string; root: string }> = [
    { labelPrefix: 'global plugin', root: path.join(options.geminiDir, 'config', 'plugins') },
    { labelPrefix: 'workspace plugin', root: path.join(options.cwd, '.agents', 'plugins') },
  ];
  const pluginCandidateGroups = await Promise.all(
    pluginRoots.map(async ({ labelPrefix, root }) => {
      const group: Array<{ label: string; filePath: string }> = [];
      try {
        const entries = await fs.readdir(root, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const pluginDir = path.join(root, entry.name);
          for (const manifest of ['.mcp.json', 'mcp_config.json', 'mcp.json', 'plugin.json']) {
            group.push({
              label: `${labelPrefix} "${entry.name}"`,
              filePath: path.join(pluginDir, manifest),
            });
          }
        }
      } catch {
        // Missing or unreadable plugin directory is non-fatal.
      }
      return group;
    }),
  );
  const candidates = [...baseCandidates, ...pluginCandidateGroups.flat()];
  const inspected = await Promise.all(
    candidates.map(async (candidate) => ({
      candidate,
      enabled: await inspectMcpConfigFile(candidate.filePath),
    })),
  );

  for (const { candidate, enabled } of inspected) {
    if (!enabled.length) continue;
    const collisions = enabled.filter((name) => hasMcpNameOrPrefixCollision(name, options.ownedServerNames));
    if (collisions.length > 0) {
      throw error(
        'ANTIGRAVITY_MCP_CONFLICT',
        `Antigravity ${candidate.label} (${candidate.filePath}) defines an enabled MCP server colliding with Crossnode's owned bridge (${collisions.join(', ')}). Disable it or configure a dedicated gemini_dir for Crossnode.`,
      );
    }
  }
}

/** Convert only the owned stdio bridge config; arbitrary HTTP/MCP auth is not inferred. */
async function servers(options: AntigravityRuntimeOptions): Promise<AntigravityMcpServer[]> {
  if (options.mcpServers) return options.mcpServers;
  if (!options.mcpConfig) return [];
  const value: unknown = JSON.parse(await fs.readFile(options.mcpConfig, 'utf8'));
  if (!record(value) || !record(value.mcpServers)) throw error('INVALID_CONFIG', 'Invalid Antigravity MCP configuration.');
  return Object.entries(value.mcpServers).map(([name, server]) => {
    if (!record(server) || !id(server.command) || !Array.isArray(server.args) ||
      !server.args.every(item => typeof item === 'string') || (server.env !== undefined &&
      (!record(server.env) || !Object.values(server.env).every(item => typeof item === 'string'))))
      throw error('INVALID_CONFIG', 'Antigravity requires an explicit stdio MCP launch configuration.');
    const rawEnv: Record<string, string> = {};
    for (const [envName, envValue] of Object.entries(server.env ?? {})) {
      rawEnv[envName] = envValue as string;
    }
    if (typeof rawEnv.CROSSNODE_BRIDGE_CONFIG === 'string' && rawEnv.CROSSNODE_BRIDGE_CONFIG.length > 0) {
      rawEnv[ANTIGRAVITY_MCP_ALWAYS_LOAD_ENV] = '1';
      rawEnv[ANTIGRAVITY_STAGED_MEDIA_DIR_ENV] = antigravityStagedMediaDir(options.cwd);
    }
    return { name, command: server.command, args: server.args as string[],
      env: Object.entries(rawEnv).map(([envName, envValue]) => ({ name: envName, value: envValue })) };
  });
}

/** Format structured Crossnode question answers into a clean reply for ACP `ask_question`. */
export function formatAntigravityAnswers(questions: UserQuestion[], answers: UserAnswer[]): string {
  const byId = new Map(answers.map(answer => [answer.id, nativeAnswerValues(answer)]));
  if (questions.length === 1) {
    return (byId.get(questions[0].id) ?? []).join('\n');
  }
  return questions.map((question, index) => {
    const values = byId.get(question.id) ?? [];
    return `${index + 1}. ${question.question}\nAnswer: ${values.join(', ')}`;
  }).join('\n\n');
}

function isAntigravityQuestionFallbackEcho(questions: UserQuestion[], chunks: ObjectValue[]): boolean {
  if (!chunks.length) return true;
  const text = chunks.map(frame => {
    const params = record(frame.params) ? frame.params : {};
    const update = record(params.update) ? params.update : {};
    const content = record(update.content) ? update.content : {};
    return typeof content.text === 'string' ? content.text : '';
  }).join('');
  if (!text.trim()) return true;
  return questions.every(question => text.includes(question.question));
}

const DEFAULT_POST_RESPONSE_STALL_TIMEOUT_MS = 20_000;
const STALL_TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const STALL_TRANSCRIPT_CLOCK_SKEW_MS = 15_000;
const STALL_STREAM_PROBE_LIMIT = 160;

const isTerminalToolCallStatus = (status: unknown): boolean =>
  status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'error' || status === 'rejected';

/** Verify from the tail of Antigravity's own transcript.jsonl that the active turn already finished cleanly. */
export async function verifyAntigravityTranscriptTurnDone(
  transcriptPath: string,
  turnStartedAtMs: number,
  streamedHead: string,
  streamedTail: string,
): Promise<boolean> {
  let file: fs.FileHandle | undefined;
  try {
    file = await fs.open(transcriptPath, 'r');
    const stat = await file.stat();
    if (stat.size <= 0) return false;
    const readBytes = Math.min(stat.size, STALL_TRANSCRIPT_TAIL_BYTES);
    const startOffset = stat.size - readBytes;
    const buffer = Buffer.alloc(readBytes);
    let totalRead = 0;
    while (totalRead < readBytes) {
      const { bytesRead } = await file.read(buffer, totalRead, readBytes - totalRead, startOffset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    if (totalRead <= 0) return false;
    const lines = buffer.subarray(0, totalRead).toString('utf8').split(/\r?\n/);
    let lastLine = '';
    for (let i = lines.length - 1; i >= 0; i--) {
      const candidate = lines[i]?.trim();
      if (candidate) { lastLine = candidate; break; }
    }
    if (!lastLine) return false;
    const entry: unknown = JSON.parse(lastLine);
    if (!record(entry)) return false;
    if (entry.type !== 'PLANNER_RESPONSE') return false;
    if (entry.status !== 'DONE') return false;
    if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) return false;
    if (typeof entry.content !== 'string' || !entry.content.trim()) return false;
    if (typeof entry.created_at === 'string') {
      const createdAtMs = Date.parse(entry.created_at);
      if (!Number.isFinite(createdAtMs) || createdAtMs < turnStartedAtMs - STALL_TRANSCRIPT_CLOCK_SKEW_MS) {
        return false;
      }
    }
    const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
    const normContent = normalize(entry.content);
    const normHead = normalize(streamedHead);
    const normTail = normalize(streamedTail);
    if (!normContent || (!normHead && !normTail)) return false;
    if (normHead.length < 8 && normTail.length < 8) {
      return normHead.length > 0 && normContent.includes(normHead);
    }
    const headProbe = normHead.slice(0, 40);
    const tailProbe = normTail.slice(-40);
    return (headProbe.length >= 8 && normContent.includes(headProbe)) ||
      (tailProbe.length >= 8 && normContent.includes(tailProbe));
  } catch {
    return false;
  } finally {
    await file?.close().catch(() => {});
  }
}

function validateAntigravitySessionOptions(options: AntigravityRuntimeOptions): void {
  if (options.fork !== undefined && options.resume !== undefined)
    throw error('INVALID_CONFIG', 'Antigravity cannot resume and fork in the same runtime launch.');
  if (options.fork !== undefined) {
    if (options.fork.boundary !== 'after' || !id(options.fork.source_native_session_id))
      throw error('NATIVE_FORK_UNAVAILABLE', 'Antigravity ACP only supports whole-session branching after the latest completed turn.');
  }
  if (options.resume !== undefined && !id(options.resume)) throw error('INVALID_CONFIG', 'Invalid Antigravity session identity.');
}

function assertValidAntigravityExecutableArgs(executableArgs?: string[]): void {
  if ((executableArgs ?? []).some(value => /^--(?:dangerously-skip-permissions|gemini-dir|app-data-dir|include-default-customizations|config|permission|mode)(?:=|$)/.test(value)))
    throw error('INVALID_CONFIG', 'Antigravity runtime policy cannot be overridden by executable arguments.');
}

async function startAntigravityProcess(
  initialOptions: AntigravityRuntimeOptions,
  precomputed: {
    policy: Awaited<ReturnType<typeof prepareAntigravityCrossnodePolicy>>;
    environment: NodeJS.ProcessEnv;
    mcpServers?: AntigravityMcpServer[];
    detachSignalAfterInit: boolean;
  },
): Promise<{
  readonly alive: boolean;
  activateSession(turnOptions: AntigravityRuntimeOptions, precomputedMcpServers?: AntigravityMcpServer[]): Promise<AntigravityRuntime>;
  close(): Promise<void>;
}> {
  let options: AntigravityRuntimeOptions = initialOptions;
  const { policy, environment } = precomputed;
  options.progress?.('starting_cli');
  const startedAt = Date.now();
  const logDirectory = path.join(policy.geminiDir, policy.appDataDir, 'log');
  const child = spawn(options.executable, [...(options.executableArgs ?? []), 'acp', '--gemini-dir', policy.geminiDir,
    '--app-data-dir', policy.appDataDir, '--include-default-customizations=false', '--disable-telemetry'], {
    cwd: options.cwd, env: environment, shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const killChild = () => {
    if (process.platform !== 'win32' && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
        return;
      } catch {
        // Fall through to direct child.kill() if process group cannot be signalled.
      }
    }
    try { child.kill(); } catch {}
  };
  const pending = new Map<number, { resolve(value: unknown): void; reject(reason: unknown): void; timer?: ReturnType<typeof setTimeout> }>();
  const permissionReplies = new Map<string | number, { cancel(): void }>();
  let sequence = 0, closed = false, poisoned = false, closing: Promise<void> | undefined;
  let sessionId: string | undefined, session: ObjectValue = {}, initialized: ObjectValue = {};
  let availableCommands: AntigravityAdvertisedCommand[] | undefined;
  let pendingCommandsEmit: AntigravityAdvertisedCommand[] | undefined;
  let wakeCommandWait: (() => void) | undefined;
  let replaying = false;
  let initializing = true;
  let unverifiedVersion: string | undefined;
  let supportsSteering = false;
  let steeringUnsupported = false;
  const interjections = new Map<string, { text: string; result: Promise<NativeInterjectionResult> }>();
  let initialDefaultModel: string | undefined;
  let initialDefaultThoughtLevel: string | undefined;
  let explicitThoughtLevelApplied = false;
  let activeSubagentPolicy: AntigravitySubagentPolicy = options.swarm?.role === 'worker'
    ? 'off'
    : normalizeAntigravitySubagentPolicy(options.subagentPolicy);
  type PendingQuestion = { toolCallId: string; questions: UserQuestion[]; bufferedChunks: ObjectValue[] };
  type PromptFlight = {
    requestId: number;
    nativeId: string;
    promise: Promise<unknown>;
    settled: boolean;
    pendingSteer?: PromptFlight;
  };
  type Turn = { options: AntigravityRuntimePrompt; abort: AbortController; done: Promise<AntigravityRuntimeResult>;
    kind: 'prompt' | 'compact';
    toolBypassed?: ReturnType<typeof createAntigravityToolObserver>;
    policyError?: AntigravityToolPolicyError;
    cancelling: boolean; nativeInputId: string; flight?: PromptFlight; steeredIds: string[]; steerChain: Promise<void>;
    blockedTools: string[]; toolNames: Map<string, string | null>;
    askInputs: Map<string, unknown>; pendingQuestion?: PendingQuestion; stopQuestionWait?: () => void;
    imageCalls: string[]; outputImages: OutputImageCollector; stopImageWait?: () => void;
    stopSubagentWait?: () => void; startedAt: number; subagentPolicy: AntigravitySubagentPolicy;
    toolCallIds: Set<string>; inFlightToolCallIds: Set<string>; maxConcurrentTools: number;
    invokeSubagentCallIds: Set<string>;
    openToolCallIds: Set<string>;
    responseChunksSinceWork: number;
    streamedHead: string;
    streamedTail: string;
    usageUpdateAfterResponse: boolean;
    lastAcpActivityAt: number;
    onStallSignal?: () => void };
  const resetTurnResponseTracking = (turn: Turn) => {
    turn.responseChunksSinceWork = 0;
    turn.streamedHead = '';
    turn.streamedTail = '';
    turn.usageUpdateAfterResponse = false;
  };
  let active: Turn | undefined;
  let preparingPrompt = false;
  let configuring = false;
  // A title generated after its turn ended has no turn observer; deliver via onSessionInfo or with the next turn.
  let lateSessionInfo: ObjectValue | undefined;
  // Native image generation saves files only; once seen, each later turn end checks for new ones.
  let generatedImages: AntigravityGeneratedImages | undefined;
  let subagents: AntigravitySubagentTracker | undefined;
  let imageGenerationSeen = false;
  /** agy may end its turn right after starting an image-generator subagent, which then saves its
   * file asynchronously. ACP has no completion signal (the subagent record stays ALIVE) and events
   * after end_turn have no session, so the turn stays open, stoppable and bounded, until each saved. */
  const collectGeneratedImages = async (
    turn: Turn,
    images: AntigravityGeneratedImages,
  ): Promise<'collected' | 'stopped' | 'timeout' | 'closed'> => {
    const pendingIds = turn.imageCalls.map(call => 'antigravity:' + call);
    let stopped = turn.options.signal.aborted, wake: (() => void) | undefined;
    turn.stopImageWait = () => { stopped = true; wake?.(); };
    const deadline = Date.now() + (options.imageWaitTimeoutMs ?? 300_000);
    let announced = false;
    try {
      for (;;) {
        for (const image of await images.collect()) {
          const matched = pendingIds.shift();
          turn.outputImages.observeSavedImage(matched ?? image.id, image.path);
          if (matched?.startsWith('antigravity:')) {
            subagents?.markImageCollected(matched.slice(12));
          }
        }
        if (!pendingIds.length) return 'collected';
        if (stopped) return 'stopped';
        if (closed || poisoned) return 'closed';
        if (Date.now() >= deadline) return 'timeout';
        if (!announced) { announced = true; lifecycle('awaiting_generated_images', { pending: pendingIds.length }); }
        await new Promise<void>(resolve => { const timer = setTimeout(resolve, 1000); wake = () => { clearTimeout(timer); resolve(); }; });
      }
    } finally { turn.stopImageWait = undefined; }
  };
  /** agy 1.5.x can return end_turn on the parent prompt while async subagents are still executing
   * MCP tools. Keep the turn (and RuntimeBridgeGate) open until tracked children finish so they
   * aren't aborted mid-call or left poisoning the parked bridge gate. */
  const waitForRunningSubagents = async (
    turn: Turn,
    tracker: AntigravitySubagentTracker,
  ): Promise<AntigravitySubagentWaitOutcome> => {
    await tracker.syncBrain();
    if (!tracker.hasActiveTrackedSubagents() && tracker.hasUnlinkedNonImageProvisional()) {
      if (await tracker.hasRootBrainDirectory()) {
        const graceDeadline = Date.now() + 1500;
        while (!tracker.hasActiveTrackedSubagents() && tracker.hasUnlinkedNonImageProvisional() &&
          !turn.options.signal.aborted && !closed && !poisoned && Date.now() < graceDeadline) {
          await new Promise<void>(resolve => setTimeout(resolve, 150));
          await tracker.syncBrain();
        }
      }
    }
    if (!tracker.hasActiveTrackedSubagents()) return 'settled';
    let stopped = turn.options.signal.aborted, wake: (() => void) | undefined;
    turn.stopSubagentWait = () => {
      if (stopped) return;
      stopped = true;
      tracker.cancelAllRunning();
      wake?.();
    };
    const deadline = Date.now() + (options.subagentWaitTimeoutMs ?? 300_000);
    let announced = false;
    try {
      for (;;) {
        await tracker.syncBrain();
        if (!tracker.hasActiveTrackedSubagents()) return stopped ? 'stopped' : 'settled';
        if (stopped) return 'stopped';
        if (closed || poisoned) return 'closed';
        if (Date.now() >= deadline) return 'timeout';
        if (!announced) {
          announced = true;
          lifecycle('awaiting_subagents', { pending: tracker.activeTrackedSubagentCount() });
        }
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 400);
          wake = () => { clearTimeout(timer); resolve(); };
        });
      }
    } finally {
      turn.stopSubagentWait = undefined;
    }
  };
  const currentModel = () => {
    const option = antigravitySelectOption(session.configOptions, 'model');
    return record(option) && id(option.currentValue) ? option.currentValue : options.model;
  };
  let dashboard = options.dashboard ? new AntigravityDashboardCollector(options.dashboard, currentModel) : undefined;
  const finishPending = (reason: unknown) => {
    wakeCommandWait?.();
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(reason); }
    pending.clear();
    for (const reply of permissionReplies.values()) reply.cancel();
    permissionReplies.clear();
  };
  let resolveClosed!: () => void;
  const processClosed = new Promise<void>(resolve => { resolveClosed = resolve; });
  child.once('close', () => { closed = true; finishPending(error('RUNTIME_TRANSPORT_LOST', 'Antigravity ACP process closed without a confirmed result.')); resolveClosed(); });
  child.once('error', () => { poisoned = true; finishPending(error('AGENT_START_FAILED', 'Antigravity ACP could not be started.')); });
  child.stderr.on('data', (chunk: Buffer) => options.stderr?.(chunk));
  child.stdin.on('error', () => { poisoned = true; finishPending(error('RUNTIME_TRANSPORT_LOST', 'Antigravity ACP input channel closed.')); });
  const send = (frame: ObjectValue, submitted?: () => void) => {
    if (closed || poisoned || child.stdin.destroyed) throw error('RUNTIME_TRANSPORT_LOST', 'Antigravity ACP is unavailable.');
    submitted?.();
    child.stdin.write(JSON.stringify(frame) + '\n');
  };
  const request = (method: string, params: ObjectValue, timeout = options.requestTimeoutMs ?? 30000,
    submitted?: (requestId: number) => void): Promise<unknown> => {
    const requestId = ++sequence;
    return new Promise((resolve, reject) => {
      const entry: { resolve(value: unknown): void; reject(reason: unknown): void; timer?: ReturnType<typeof setTimeout> } = { resolve, reject };
      if (timeout > 0) entry.timer = setTimeout(() => {
        pending.delete(requestId);
        poisoned = true;
        reject(error('ACP_REQUEST_TIMEOUT', 'Antigravity ACP control request did not complete.'));
      }, timeout);
      pending.set(requestId, entry);
      try { send({ jsonrpc: '2.0', id: requestId, method, params }, () => submitted?.(requestId)); }
      catch (cause) { pending.delete(requestId); clearTimeout(entry.timer); reject(cause); }
    });
  };
  // Owned bridge servers as ACP exposes their tools: mcp_<server>_<tool>.
  let ownedServers: string[] = [];
  const observeTools = () => unverifiedVersion
    ? createAntigravityToolObserver(ownedServers, {
        ...hookOptions(options, policy, activeSubagentPolicy),
        get allowedSessionIds() { return subagents?.getAllowedSessionIds() ?? (sessionId ? [sessionId] : []); },
      })
    : undefined;
  let bridgePrefixes = (precomputed.mcpServers ?? []).map(server => 'mcp_' + server.name.replace(/[^A-Za-z0-9_]/g, '_') + '_');
  const bridgeToolName = (value: unknown): value is string => typeof value === 'string' &&
    bridgePrefixes.some(prefix => value.startsWith(prefix) && /^[A-Za-z0-9_-]{1,128}$/.test(value.slice(prefix.length)));
  // Never forward idle post-turn notifications to a stale startup `options.emit` closure.
  const emit = (value: ObjectValue) => (active ? active.options.emit : initializing ? options.emit : undefined)?.(value);
  const lifecycle = (event: string, extra: ObjectValue = {}) => emit({ method: 'crossnode/antigravity', params: { event, sessionId, ...extra } });
  const notifyCancel = () => {
    const turn = active;
    if (!turn || turn.cancelling) return;
    turn.cancelling = true;
    turn.abort.abort();
    try { send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); }
    catch { /* The prompt request retains the authoritative transport error. */ }
    for (const reply of permissionReplies.values()) reply.cancel();
  };
  const clientRequest = (frame: ObjectValue) => {
    const requestId = frame.id as string | number;
    const params = record(frame.params) ? frame.params : {};
    if (frame.method !== 'session/request_permission') {
      lifecycle('native_client_method_rejected', { method: label(frame.method) });
      send({ jsonrpc: '2.0', id: requestId, error: { code: -32601, message: 'Crossnode has not enabled this ACP client method.' } });
      return;
    }
    const turn = active;
    let answered = false;
    const answer = (outcome: ObjectValue) => {
      if (answered) return;
      answered = true; permissionReplies.delete(requestId);
      if (!closed && !poisoned) send({ jsonrpc: '2.0', id: requestId, result: { outcome } });
    };
    const cancel = () => answer({ outcome: 'cancelled' });
    const sessionMatches = params.sessionId === sessionId || subagents?.isKnownChildSession(params.sessionId) === true;
    if (!turn || turn.cancelling || !sessionMatches || !record(params.toolCall) ||
      !id(params.toolCall.toolCallId) || !Array.isArray(params.options)) {
      lifecycle('native_permission_cancelled', { toolCallId: record(params.toolCall) ? label(params.toolCall.toolCallId) : null,
        reason: !turn ? 'NO_ACTIVE_TURN' : turn.cancelling ? 'TURN_CANCELLING' : !sessionMatches ? 'SESSION_MISMATCH' : 'INVALID_REQUEST' });
      cancel(); return;
    }
    permissionReplies.set(requestId, { cancel });
    const toolCall = params.toolCall, toolCallId = toolCall.toolCallId as string; // validated by id() above
    const options_ = params.options as unknown[];
    const option = (kind: string) => options_.find(entry => record(entry) && entry.kind === kind && id(entry.optionId)) as ObjectValue | undefined;
    const offered = options_.map(entry => record(entry) ? label(entry.kind) : null);
    // ACP 1.5.4 requests permission for every tool under the strict policy, including
    // MCP tools. Native file/shell/browser requests stay denied: they cannot borrow a
    // Host grant. Owned bridge tools are allowed once per call because the bridge
    // itself enforces the scoped Host grant for each operation.
    const announced = turn.toolNames.get(toolCallId);
    const name = id(toolCall.name) ? toolCall.name : announced ?? null;
    const bridgeTool = bridgeToolName(name) && (announced === undefined || announced === name) &&
      (toolCall.kind === undefined || toolCall.kind === 'other');
    const tool = label(name) ?? label(toolCall.title);
    const allowOnce = bridgeTool ? option('allow_once') : undefined;
    if (allowOnce) {
      lifecycle('native_permission_allowed', { toolCallId, reason: 'CROSSNODE_BRIDGE', tool, offered, decision: 'allow_once' });
      answer({ outcome: 'selected', optionId: allowOnce.optionId });
      return;
    }
    // Record what was blocked so a turn that ends without an answer can be diagnosed from session events alone.
    const selected = option('reject_once');
    turn.blockedTools.push(tool ?? toolCallId);
    lifecycle('native_permission_blocked', { toolCallId, reason: bridgeTool ? 'NO_ALLOW_ONCE_OPTION' : 'CROSSNODE_ONLY',
      tool, kind: label(toolCall.kind), crossnode_bridge_tool: bridgeTool, offered,
      decision: selected ? 'reject_once' : 'cancelled' });
    if (selected) answer({ outcome: 'selected', optionId: selected.optionId });
    else cancel();
  };
  const flushBufferedQuestionChunks = (pendingQuestion: PendingQuestion) => {
    for (const chunk of pendingQuestion.bufferedChunks) {
      const params = record(chunk.params) ? chunk.params : {};
      const update = record(params.update) ? params.update : undefined;
      if (update) dashboard?.observe(update);
      emit(chunk);
    }
    pendingQuestion.bufferedChunks = [];
  };
  const receive = (value: unknown) => {
    if (!record(value) || value.jsonrpc !== '2.0') throw error('ACP_PROTOCOL_ERROR', 'Invalid Antigravity ACP frame.');
    if (active && !replaying) active.lastAcpActivityAt = Date.now();
    if (typeof value.method === 'string') {
      if (value.id !== undefined) {
        if (typeof value.id !== 'string' && typeof value.id !== 'number') throw error('ACP_PROTOCOL_ERROR', 'Invalid ACP request ID.');
        clientRequest(value); return;
      }
      if (value.method === 'session/update') {
        if (!record(value.params) || !id(value.params.sessionId) || !record(value.params.update))
          throw error('ACP_PROTOCOL_ERROR', 'Invalid ACP session update.');
        const update = value.params.update;
        const childUpdate = sessionId && value.params.sessionId !== sessionId;
        if (childUpdate && !subagents?.isKnownChildSession(value.params.sessionId))
          throw error('NATIVE_SESSION_MISMATCH', 'Antigravity update belongs to another native context.');
        if (active && !replaying && unverifiedVersion && active.toolBypassed?.(value.params.sessionId, update)) {
          // Cancel before closing stdin. Reject even if the server ignores cancel or already sent end_turn.
          active.policyError = new AntigravityToolPolicyError(unverifiedVersion);
          notifyCancel();
          finishPending(active.policyError);
          void close().catch(() => {});
          return;
        }
        if (childUpdate) {
          if (active && !replaying) subagents?.observeAcpChildUpdate(value.params.sessionId, update);
          return;
        }
        if (active && !replaying && update.sessionUpdate === 'subagent_update') {
          subagents?.observeAcpSubagentUpdate(update);
          return;
        }
        if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) session.configOptions = update.configOptions;
        if (update.sessionUpdate === 'current_mode_update' && id(update.currentModeId) && record(session.modes)) session.modes.currentModeId = update.currentModeId;
        if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
          availableCommands = extractAntigravityAvailableCommands(update.availableCommands);
          session.availableCommands = structuredClone(update.availableCommands);
          wakeCommandWait?.();
          if (!replaying) {
            if (active || initializing) {
              lifecycle('available_commands', { commands: availableCommands });
              pendingCommandsEmit = undefined;
            } else {
              // Capture updates arriving between create() completion and the next turn's
              // session_started so session_events never drops them while idle frames stay silent.
              pendingCommandsEmit = availableCommands;
            }
            options.onAvailableCommands?.(availableCommands);
          }
        }
        dashboard?.setSession(value.params.sessionId);
        if (update.sessionUpdate === 'session_info_update' && !active && !replaying) {
          if (options.onSessionInfo && typeof update.title === 'string') {
            options.onSessionInfo({ sessionId: value.params.sessionId, title: update.title });
          } else {
            lateSessionInfo = value;
          }
        }
        // Track post-work response streaming & usage_update for strict post-response stall recovery.
        if (active && !replaying) {
          if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update' || update.sessionUpdate === 'agent_thought_chunk') {
            resetTurnResponseTracking(active);
          } else if (update.sessionUpdate === 'agent_message_chunk') {
            const content = record(update.content) ? update.content : {};
            const text = typeof content.text === 'string' ? content.text : '';
            if (text.length > 0) {
              if (active.streamedHead.length < STALL_STREAM_PROBE_LIMIT) {
                active.streamedHead = (active.streamedHead + text).trimStart().slice(0, STALL_STREAM_PROBE_LIMIT);
              }
              active.streamedTail = (active.streamedTail + text).slice(-STALL_STREAM_PROBE_LIMIT);
              if (text.trim().length > 0) {
                active.responseChunksSinceWork++;
              }
              active.usageUpdateAfterResponse = false;
            }
          } else if (update.sessionUpdate === 'usage_update' && active.responseChunksSinceWork > 0) {
            active.usageUpdateAfterResponse = true;
            active.onStallSignal?.();
          }
        }
        // A tool call keeps the name it was first announced with; a later rename disqualifies it from bridge approval.
        if (active && !replaying && ['tool_call', 'tool_call_update'].includes(update.sessionUpdate as string) && id(update.toolCallId)) {
          if (isTerminalToolCallStatus(update.status)) {
            active.openToolCallIds.delete(update.toolCallId);
          } else {
            active.openToolCallIds.add(update.toolCallId);
          }
          if (id(update.name)) {
            const known = active.toolNames.get(update.toolCallId);
            if (known === undefined) active.toolNames.set(update.toolCallId, update.name);
            else if (known !== update.name) active.toolNames.set(update.toolCallId, null);
          }
          const toolName = id(update.name) ? update.name : active.toolNames.get(update.toolCallId) ?? null;
          active.toolCallIds.add(update.toolCallId);
          if (update.status === 'completed' || update.status === 'failed') {
            active.inFlightToolCallIds.delete(update.toolCallId);
          } else {
            active.inFlightToolCallIds.add(update.toolCallId);
            if (active.inFlightToolCallIds.size > active.maxConcurrentTools) {
              active.maxConcurrentTools = active.inFlightToolCallIds.size;
            }
          }
          if (toolName === 'invoke_subagent' && !active.imageCalls.includes(update.toolCallId) && !isAntigravityImageGeneration(update)) {
            active.invokeSubagentCallIds.add(update.toolCallId);
          }
          if (toolName === 'invoke_subagent' || toolName === 'send_message' || toolName === 'manage_subagents') {
            subagents?.observeParentToolUpdate(toolName, update);
          }
          if (toolName === 'ask_question') {
            const rawInput = update.rawInput ?? update.args;
            if (rawInput !== undefined) active.askInputs.set(update.toolCallId, rawInput);
            if (update.status === 'pending' && !options.swarm?.unattended && (active.options.nativeUserInput ?? options.nativeUserInput)) {
              const candidate = active.askInputs.get(update.toolCallId);
              if (record(candidate) && Array.isArray(candidate.questions)) {
                try {
                  const questions = normalizeNativeQuestions('antigravity', candidate.questions);
                  if (active.pendingQuestion && active.pendingQuestion.toolCallId !== update.toolCallId) {
                    flushBufferedQuestionChunks(active.pendingQuestion);
                  }
                  active.pendingQuestion = {
                    toolCallId: update.toolCallId,
                    questions,
                    bufferedChunks: active.pendingQuestion?.toolCallId === update.toolCallId
                      ? active.pendingQuestion.bufferedChunks
                      : [],
                  };
                } catch { /* Malformed ask_question payload keeps native ACP text fallback. */ }
              }
            } else if ((update.status === 'completed' || update.status === 'failed') &&
                active.pendingQuestion?.toolCallId === update.toolCallId) {
              const previous = active.pendingQuestion;
              active.pendingQuestion = undefined;
              flushBufferedQuestionChunks(previous);
            }
          } else if (active.pendingQuestion) {
            const previous = active.pendingQuestion;
            active.pendingQuestion = undefined;
            flushBufferedQuestionChunks(previous);
          }
        }
        // Buffer agy's synthetic `- [1] ...` fallback text while `ask_question` is pending so
        // it is not duplicated above Crossnode's interactive UserQuestionCard.
        if (active && !replaying && active.pendingQuestion && update.sessionUpdate === 'agent_message_chunk') {
          active.pendingQuestion.bufferedChunks.push({ ...value, crossnode: { provider: 'antigravity', replay: replaying } });
          return;
        }
        dashboard?.observe(update);
        if (active && !replaying && isAntigravityImageGeneration(update)) {
          imageGenerationSeen = true;
          if (id(update.toolCallId)) active.invokeSubagentCallIds.delete(update.toolCallId);
          if (update.name === 'invoke_subagent' && id(update.toolCallId) && !active.imageCalls.includes(update.toolCallId)) {
            active.imageCalls.push(update.toolCallId);
            active.outputImages.observePending('antigravity:' + update.toolCallId);
          }
        }
        emit({ ...value, crossnode: { provider: 'antigravity', replay: replaying } });
      }
      return;
    }
    if (typeof value.id !== 'number') throw error('ACP_PROTOCOL_ERROR', 'Invalid Antigravity ACP response ID.');
    const entry = pending.get(value.id);
    if (!entry) return; // A late control response cannot complete another request.
    pending.delete(value.id); clearTimeout(entry.timer);
    if (record(value.error)) {
      const errMsg = typeof value.error.message === 'string' ? value.error.message : '';
      const auth = value.error.code === -32000 && /auth|login|sign.in/i.test(errMsg);
      const quotaMeta = !auth ? parseAntigravityQuotaNotice(errMsg) : null;
      const quotaCode = !auth && (value.error.code === 429 || value.error.code === -32003);
      if (quotaMeta || quotaCode) {
        entry.reject(Object.assign(
          error(
            'ANTIGRAVITY_RATE_LIMITED',
            'Antigravity 当前模型额度已达上限，请等待额度重置或切换其他可用模型；原会话上下文仍保留。',
          ),
          { rpcCode: value.error.code, ...(quotaMeta ? { usage_limit: quotaMeta } : {}) },
        ));
      } else {
        entry.reject(Object.assign(error(auth ? 'AUTHENTICATION_REQUIRED' : 'ACP_RPC_ERROR', auth ? 'Antigravity CLI login is required on the execution node.' : 'Antigravity rejected the native request.'), { rpcCode: value.error.code }));
      }
    } else if ('result' in value) entry.resolve(value.result);
    else entry.reject(error('ACP_PROTOCOL_ERROR', 'Antigravity response omitted its result.'));
  };
  const decoder = new StringDecoder('utf8');
  let fragments: string[] = [], fragmentBytes = 0;
  let limit = options.maxFrameBytes ?? 16 * 1024 * 1024;
  child.stdout.on('data', (chunk: Buffer) => {
    if (poisoned) return;
    try {
      const text = decoder.write(chunk);
      let start = 0;
      for (;;) {
        const end = text.indexOf('\n', start);
        const part = text.slice(start, end < 0 ? undefined : end);
        fragments.push(part); fragmentBytes += Buffer.byteLength(part);
        if (fragmentBytes > limit) throw error('ACP_FRAME_LIMIT', 'Antigravity ACP frame exceeds the transport bound.');
        if (end < 0) break;
        const line = fragments.join('').trim(); fragments = []; fragmentBytes = 0;
        if (line) receive(JSON.parse(line));
        if (active?.policyError) return;
        start = end + 1;
      }
    } catch (cause) {
      poisoned = true;
      finishPending(cause instanceof SyntaxError ? error('ACP_PROTOCOL_ERROR', 'Antigravity ACP emitted non-JSON output.') : cause);
      killChild();
    }
  });
  const lifetimeAbort = () => { void close(); };
  let attachedSignal: AbortSignal | undefined;
  const bindLifetimeSignal = (nextSignal: AbortSignal | undefined) => {
    if (attachedSignal === nextSignal) return;
    attachedSignal?.removeEventListener('abort', lifetimeAbort);
    attachedSignal = nextSignal;
    if (attachedSignal) {
      if (attachedSignal.aborted) {
        void close();
      } else {
        attachedSignal.addEventListener('abort', lifetimeAbort, { once: true });
      }
    }
  };
  const close = () => closing ??= (async () => {
    dashboard?.close();
    subagents?.close();
    active?.stopQuestionWait?.();
    active?.stopSubagentWait?.();
    active?.stopImageWait?.();
    if (closed) return;
    notifyCancel();
    poisoned = true;
    finishPending(error('RUNTIME_CLOSED', 'Antigravity runtime was closed.'));
    child.stdin.end();
    const timer = setTimeout(() => killChild(), 1000);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(error('RUNTIME_TERMINATION_UNCONFIRMED', 'Antigravity owned process termination could not be confirmed.')), 3000);
    });
    try { await Promise.race([processClosed, bounded]); }
    finally {
      clearTimeout(timer);
      clearTimeout(deadline);
      attachedSignal?.removeEventListener('abort', lifetimeAbort);
      attachedSignal = undefined;
      await fs.rm(antigravityStagedMediaDir(options.cwd), { recursive: true, force: true }).catch(() => {});
    }
  })();
  bindLifetimeSignal(options.signal);

  const hasCommand = (name: string) => availableCommands?.some(command => command.name.toLowerCase() === name) === true;
  const hasCompact = () => hasCommand('compact');
  const waitForCommands = (signal: AbortSignal) => new Promise<void>(resolve => {
    if (availableCommands !== undefined || signal.aborted || closed || poisoned) { resolve(); return; }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      wakeCommandWait = undefined;
      resolve();
    };
    const timer = setTimeout(finish, COMPACT_COMMAND_WAIT_MS);
    wakeCommandWait = finish;
    signal.addEventListener('abort', finish, { once: true });
  });

  const applyConfigOption = async (option: ObjectValue, value: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const result = await request('session/set_config_option', { sessionId, configId: option.id, value });
    if (record(result) && Array.isArray(result.configOptions)) session.configOptions = result.configOptions;
    else option.currentValue = value;
    signal.throwIfAborted();
  };

  // Keep the verified legacy wire path. Newer ACP servers can expose only a mode selector.
  const modeControl = (wanted: 'default' | 'plan') => {
    const modes = session.modes;
    const option = antigravitySelectOption(session.configOptions, 'mode');
    if (record(modes) && Array.isArray(modes.availableModes) && (!option || !unverifiedVersion)) {
      return modes.availableModes.some(mode => record(mode) && mode.id === wanted) ? { modes } : undefined;
    }
    return option && id(option.id) && acpSelectIncludes(option, wanted) ? { option } : undefined;
  };

  const configure = async (
    settings: { model?: string; reasoningEffort?: string; subagentPolicy?: AntigravitySubagentPolicy },
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    if (active || preparingPrompt || configuring || poisoned || closed) return false;
    configuring = true;
    try {
      const selectCategory = (category: string) => antigravitySelectOption(session.configOptions, category);
      const advertised = (category: string, value: string) => {
        const option = selectCategory(category);
        return option && id(option.id) && acpSelectIncludes(option, value) ? option : undefined;
      };
      const applyOption = (option: ObjectValue, value: string) => applyConfigOption(option, value, signal);
      // Thought levels are model-specific (e.g. `xhigh` exists only for some
      // models), so the level is checked against the options ACP reports after
      // the model switch, never against the previous model's list.
      let modelSwitched = false;
      const currentModelOption = selectCategory('model');
      if (settings.model !== undefined) {
        const option = advertised('model', settings.model);
        if (!option) return false;
        if (option.currentValue !== settings.model) {
          await applyOption(option, settings.model);
          modelSwitched = true;
          explicitThoughtLevelApplied = false;
        }
      } else if (record(currentModelOption) && currentModelOption.currentValue !== initialDefaultModel) {
        if (!initialDefaultModel) return false;
        const option = advertised('model', initialDefaultModel);
        if (!option) return false;
        await applyOption(option, initialDefaultModel);
        modelSwitched = true;
        explicitThoughtLevelApplied = false;
      }
      if (settings.reasoningEffort !== undefined) {
        const option = advertised('thought_level', settings.reasoningEffort);
        if (!option) return false;
        if (option.currentValue !== settings.reasoningEffort) {
          await applyOption(option, settings.reasoningEffort);
        }
        explicitThoughtLevelApplied = true;
      } else if (!modelSwitched && explicitThoughtLevelApplied) {
        if (initialDefaultThoughtLevel && currentModel() === initialDefaultModel) {
          const option = advertised('thought_level', initialDefaultThoughtLevel);
          if (!option) return false;
          if (option.currentValue !== initialDefaultThoughtLevel) {
            await applyOption(option, initialDefaultThoughtLevel);
          }
          explicitThoughtLevelApplied = false;
        } else {
          return false;
        }
      }
      if (settings.subagentPolicy !== undefined && options.swarm?.role !== 'worker') {
        await writeAntigravitySubagentPolicy(
          options.cwd,
          settings.subagentPolicy,
          sessionId
            ? { allowedSessionIds: subagents ? subagents.getAllowedSessionIds() : [sessionId] }
            : {},
        );
        activeSubagentPolicy = normalizeAntigravitySubagentPolicy(settings.subagentPolicy);
      }
      return true;
    } finally { configuring = false; }
  };
  const diagnoseStartupLog = async () => {
    const diagnosed = classifyAntigravityText(
      await readAntigravityServerLog(logDirectory, child.pid, startedAt).catch(() => ''),
    );
    if (diagnosed === 'NETWORK_UNREACHABLE')
      return error('NETWORK_UNREACHABLE', 'Antigravity could not reach Google services; check network or proxy settings.');
    if (diagnosed === 'AUTHENTICATION_REQUIRED')
      return error('AUTHENTICATION_REQUIRED', 'Antigravity CLI login is required on the execution node.');
    return null;
  };
  try {
    options.progress?.('initializing_agent');
    const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'crossnode', version: '0.1.0' } });
    if (!record(init) || init.protocolVersion !== 1 || !record(init.agentCapabilities)) throw error('ACP_PROTOCOL_UNSUPPORTED', 'Antigravity did not negotiate ACP v1.');
    const agent = inspectAntigravityAgent(init.agentInfo);
    if ('error' in agent) throw error(agent.error, antigravityStartupMessages[agent.error]);
    initialized = init;
    supportsSteering = agent.supportsSteering;
    if (agent.status === 'unverified_newer') unverifiedVersion = agent.version;
    options.signal?.throwIfAborted();
  } catch (cause) {
    initializing = false;
    await close();
    if (record(cause) && (
      cause.code === 'ACP_REQUEST_TIMEOUT' ||
      cause.code === 'ACP_RPC_ERROR'
    )) {
      const diagnosed = await diagnoseStartupLog();
      if (diagnosed) throw diagnosed;
    }
    throw cause;
  }
  if (precomputed.detachSignalAfterInit) {
    initializing = false;
    bindLifetimeSignal(undefined);
  }

  const startPromptFlight = (promptBlocks: unknown[], onSubmitted?: (requestId: number) => void): { flight: PromptFlight; written: boolean } => {
    let capturedId = 0;
    let written = false;
    const raw = request('session/prompt', { sessionId, prompt: promptBlocks }, 0, requestId => {
      capturedId = requestId;
      written = true;
      onSubmitted?.(requestId);
    });
    const flight: PromptFlight = {
      requestId: capturedId,
      nativeId: capturedId ? 'agy-prompt:' + capturedId : '',
      promise: raw,
      settled: false,
    };
    raw.then(
      () => { flight.settled = true; },
      () => { flight.settled = true; },
    );
    return { flight, written };
  };
  const turnCancelledMessageIds = (turn: Turn): string[] =>
    [turn.nativeInputId, ...turn.steeredIds].filter(Boolean);

  const runtimeHandle: AntigravityRuntime = {
    get alive() { return !closed && !poisoned; },
    get sessionId() { return sessionId; },
    get nativeSession() { return structuredClone(session); },
    get capabilities() {
      return {
        compact: hasCompact(),
        plan: !!modeControl('plan'),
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
        if (active.cancelling || active.stopSubagentWait || active.stopImageWait) {
          return { supported: false, reason: 'NO_ACTIVE_TURN' };
        }
        if (active.kind !== 'prompt' || active.stopQuestionWait) {
          return { supported: false, reason: 'CONTROL_IN_PROGRESS' };
        }
      }
      return { supported: true };
    },
    configureTurn: configure,
    async interject(input) {
      const prior = interjections.get(input.id);
      if (prior) {
        return prior.text === input.text
          ? prior.result
          : rejectedInterjection('IDEMPOTENCY_CONFLICT');
      }
      if (input.signal.aborted) return rejectedInterjection('CANCELLED');
      if (!input.id || !input.text.trim() || input.text.length > 100000) {
        return rejectedInterjection('INVALID_INPUT');
      }
      const leadingSlash = extractAntigravitySlashCommand(input.text);
      if (leadingSlash && isBlockedAntigravitySlashCommand(leadingSlash)) {
        return rejectedInterjection('INVALID_INPUT');
      }
      if (!supportsSteering || steeringUnsupported) {
        return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED');
      }
      const turn = active;
      if (closed || closing || poisoned || !turn || turn.cancelling || turn.stopSubagentWait || turn.stopImageWait) {
        return rejectedInterjection('NO_ACTIVE_TURN');
      }
      if (turn.kind !== 'prompt' || turn.stopQuestionWait) {
        return rejectedInterjection('CONTROL_IN_PROGRESS');
      }
      if (!sessionId || !turn.flight || turn.flight.settled) {
        return rejectedInterjection('TURN_NOT_READY');
      }
      if (turn.steeredIds.length >= 63 || interjections.size >= 256) {
        return rejectedInterjection('INTERJECTION_LIMIT');
      }
      // Serialize concurrent steer handshakes on this turn so each steer observes the
      // confirmed live PromptFlight before superseding it.
      const runSteer = async (): Promise<NativeInterjectionResult> => {
        if (input.signal.aborted) return rejectedInterjection('CANCELLED');
        if (!supportsSteering || steeringUnsupported) {
          return rejectedInterjection('NATIVE_STEERING_UNSUPPORTED');
        }
        if (closed || closing || poisoned || active !== turn || turn.cancelling || turn.stopSubagentWait || turn.stopImageWait) {
          return rejectedInterjection('NO_ACTIVE_TURN');
        }
        if (turn.kind !== 'prompt' || turn.stopQuestionWait) {
          return rejectedInterjection('CONTROL_IN_PROGRESS');
        }
        const prevFlight = turn.flight;
        if (!sessionId || !prevFlight || prevFlight.settled || prevFlight.pendingSteer) {
          return rejectedInterjection('TURN_NOT_READY');
        }
        if (turn.steeredIds.length >= 63) {
          return rejectedInterjection('INTERJECTION_LIMIT');
        }
        const { flight: steerFlight, written } = startPromptFlight([{ type: 'text', text: input.text }]);
        if (!written) {
          return rejectedInterjection('NO_ACTIVE_TURN');
        }
        void steerFlight.promise.catch(() => {});
        const clearUnconfirmedSteer = () => {
          if (!prevFlight.settled && prevFlight.pendingSteer === steerFlight) {
            prevFlight.pendingSteer = undefined;
          }
        };
        prevFlight.pendingSteer = steerFlight;
        type SteerOutcome =
          | { kind: 'prev_resolved'; value: unknown }
          | { kind: 'prev_rejected'; error: unknown }
          | { kind: 'steer_resolved'; value: unknown }
          | { kind: 'steer_rejected'; error: unknown }
          | { kind: 'timeout' };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<SteerOutcome>(resolve => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), options.interjectionTimeoutMs ?? 15000);
        });
        const race = Promise.race<SteerOutcome>([
          prevFlight.promise.then(
            value => ({ kind: 'prev_resolved', value }),
            error => ({ kind: 'prev_rejected', error }),
          ),
          steerFlight.promise.then(
            value => ({ kind: 'steer_resolved', value }),
            error => ({ kind: 'steer_rejected', error }),
          ),
          timeout,
        ]);
        try {
          const outcome = await awaitInterjectionReceipt(race, input.signal);
          if (outcome.kind === 'steer_rejected') {
            const rpcCode = (outcome.error as { rpcCode?: unknown })?.rpcCode;
            clearUnconfirmedSteer();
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
              native_message_id: steerFlight.nativeId,
              reason: 'NATIVE_RECEIPT_UNCONFIRMED',
            };
          }
          if (
            (outcome.kind === 'prev_resolved' || outcome.kind === 'steer_resolved') &&
            record(outcome.value) &&
            outcome.value.stopReason === 'end_turn'
          ) {
            turn.flight = steerFlight;
            if (turn.pendingQuestion) {
              const previous = turn.pendingQuestion;
              turn.pendingQuestion = undefined;
              flushBufferedQuestionChunks(previous);
            }
            turn.steeredIds.push(steerFlight.nativeId);
            lifecycle('interjection_accepted', {
              nativeInputId: steerFlight.nativeId,
              interjectionId: input.id,
            });
            return {
              status: 'accepted',
              delivery: 'current_turn',
              native_message_id: steerFlight.nativeId,
            };
          }
          if (outcome.kind === 'timeout') {
            clearUnconfirmedSteer();
          }
          return {
            status: 'unknown',
            delivery: 'current_turn',
            native_message_id: steerFlight.nativeId,
            reason: 'NATIVE_RECEIPT_UNCONFIRMED',
          };
        } catch {
          clearUnconfirmedSteer();
          return {
            status: 'unknown',
            delivery: 'current_turn',
            native_message_id: steerFlight.nativeId,
            reason: 'NATIVE_RECEIPT_UNCONFIRMED',
          };
        } finally {
          clearTimeout(timer);
        }
      };
      const result = turn.steerChain.then(runSteer, runSteer);
      turn.steerChain = result.then(() => undefined, () => undefined);
      interjections.set(input.id, { text: input.text, result });
      return result;
    },
    async stopSubagent(nativeId, signal, expectedAttemptId) {
      signal?.throwIfAborted();
      if (closed || poisoned) throw error('RUNTIME_TRANSPORT_LOST', 'Antigravity runtime is unavailable.');
      if (!active || !subagents) throw error('SUBAGENT_UNAVAILABLE', 'No active Antigravity turn owns this subagent.');
      await subagents.stopSubagent(nativeId, signal, expectedAttemptId);
    },
    async interruptCurrent(signal) {
      const turn = active;
      if (!turn) return { status: 'idle', reusable: !closed && !poisoned, sessionId: sessionId ?? null, cancelledMessageIds: [] };
      if (turn.stopSubagentWait) {
        // The native parent prompt already ended; stop waiting and cancel still-running children cleanly.
        turn.stopSubagentWait();
        await turn.done.catch(() => null);
        return { status: 'stopped', reusable: !closed && !poisoned, sessionId: sessionId ?? null, cancelledMessageIds: [] };
      }
      if (turn.stopImageWait) {
        // The native prompt already ended; only the wait for generated files is stopped.
        turn.stopImageWait();
        await turn.done.catch(() => null);
        return { status: 'stopped', reusable: !closed && !poisoned, sessionId: sessionId ?? null, cancelledMessageIds: [] };
      }
      if (turn.stopQuestionWait) {
        // No session/prompt is currently in flight while waiting for the user question card.
        turn.stopQuestionWait();
        await turn.done.catch(() => null);
        return { status: 'stopped', reusable: !closed && !poisoned, sessionId: sessionId ?? null, cancelledMessageIds: turnCancelledMessageIds(turn) };
      }
      signal?.throwIfAborted(); notifyCancel();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), options.interruptTimeoutMs ?? 5000); });
      try {
        const result = await Promise.race([turn.done.catch(() => null), timeout]);
        return result?.status === 'cancelled' && !closed && !poisoned ?
          { status: 'stopped', reusable: true, sessionId: sessionId ?? null, cancelledMessageIds: turnCancelledMessageIds(turn) } :
          { status: 'unconfirmed', reusable: false, sessionId: sessionId ?? null, cancelledMessageIds: [], reason: 'NATIVE_CANCEL_UNCONFIRMED' };
      } finally { clearTimeout(timer); }
    },
    async prompt(input) {
      input.signal.throwIfAborted();
      if (closed || poisoned) throw error('RUNTIME_TRANSPORT_LOST', 'Antigravity runtime is unavailable.');
      if (active) throw error('CONVERSATION_BUSY', 'Antigravity already has an active prompt.');
      if (preparingPrompt || configuring) throw error('CONVERSATION_BUSY', 'Antigravity is preparing another prompt or configuration.');
      preparingPrompt = true;
      try {
      const controls = input.nativeControls ?? options.nativeControls;
      if (controls?.provider && controls.provider !== 'antigravity') throw error('INVALID_CONFIG', 'Native settings belong to another Agent.');
      if (input.nativeGoal !== undefined) throw error('SESSION_CONTROL_UNSUPPORTED', 'Antigravity native goals are not supported.');
      const leadingSlash = extractAntigravitySlashCommand(input.prompt);
      if (leadingSlash && isBlockedAntigravitySlashCommand(leadingSlash))
        throw error('ANTIGRAVITY_SLASH_COMMAND_UNSUPPORTED', `Antigravity slash command /${leadingSlash} is not enabled in Crossnode.`);
      if (leadingSlash && ANTIGRAVITY_ALLOWED_INTERACTIVE_WORKFLOW_COMMANDS.has(leadingSlash)) {
        if (availableCommands === undefined) await waitForCommands(input.signal);
        input.signal.throwIfAborted();
        if (closed || poisoned) throw error('RUNTIME_TRANSPORT_LOST', 'Antigravity ACP is unavailable.');
        if (availableCommands === undefined)
          throw error('ANTIGRAVITY_COMMANDS_UNAVAILABLE', 'Antigravity ACP has not advertised this session’s command list.');
        if (!hasCommand(leadingSlash))
          throw error('SESSION_CONTROL_UNSUPPORTED', `This Antigravity ACP runtime did not advertise /${leadingSlash}.`);
      }
      const selectedPermission = input.nativeControls?.permission_mode ?? options.nativeControls?.permission_mode ?? 'default';
      if (!['default', 'plan', 'read_only', 'full_access'].includes(selectedPermission))
        throw error('SESSION_CONTROL_UNSUPPORTED', 'Antigravity native auto-approval modes are not enabled in Crossnode.');
      const wantedMode = input.mode === 'plan' || selectedPermission === 'plan' ? 'plan' : 'default';
      const control = modeControl(wantedMode);
      if (!control)
        throw error('SESSION_CONTROL_UNSUPPORTED', 'Antigravity did not advertise the selected permission mode.');
      if (control.option) {
        if (control.option.currentValue !== wantedMode) {
          await applyConfigOption(control.option, wantedMode, input.signal);
          if (antigravitySelectOption(session.configOptions, 'mode')?.currentValue !== wantedMode)
            throw error('SESSION_CONTROL_UNSUPPORTED', 'Antigravity did not confirm the selected mode.');
        }
      } else if (control.modes.currentModeId !== wantedMode) {
        await request('session/set_mode', { sessionId, modeId: wantedMode });
        control.modes.currentModeId = wantedMode;
      }
      input.signal.throwIfAborted();
      const prompt: unknown[] = splitAntigravitySlashPrompt(input.prompt);
      if (input.media?.length && record(initialized.agentCapabilities))
        prompt.push(...antigravityMediaBlocks(input.media, initialized.agentCapabilities.promptCapabilities));
      if (input.images?.length && (!record(initialized.agentCapabilities) || !record(initialized.agentCapabilities.promptCapabilities) || initialized.agentCapabilities.promptCapabilities.image !== true))
        throw error('IMAGE_INPUT_UNSUPPORTED', 'Antigravity did not advertise image prompts.');
      const imageLimits = imageLimitsForProvider('antigravity');
      const maxImageTotal = Math.min(imageLimits.maxMessageImageBytes, attachmentTransportLimits.imageTotalBytes);
      let imageBytes = 0;
      for (const image of input.images ?? []) {
        if (!imageLimits.mediaTypes.includes(image.mime_type) || !isCanonicalBase64(image.image_base64)) throw error('INVALID_CONFIG', 'Invalid Antigravity image input.');
        const bytes = Buffer.from(image.image_base64, 'base64'); imageBytes += bytes.length;
        if (bytes.length !== image.bytes || bytes.length > imageLimits.maxImageBytes || imageBytes > maxImageTotal || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== image.sha256)
          throw error('INVALID_CONFIG', 'Antigravity image failed byte, hash or transport validation.');
        prompt.push({ type: 'image', mimeType: image.mime_type, data: image.image_base64 });
      }
      let resolveDone!: (result: AntigravityRuntimeResult) => void, rejectDone!: (cause: unknown) => void;
      const done = new Promise<AntigravityRuntimeResult>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
      void done.catch(() => {});
      const outputImages = new OutputImageCollector({ cwd: options.cwd, sidecarDir: options.imageOutputDir ?? options.cwd, outputRoots: generatedImages ? [generatedImages.directory] : [],
        emit: event => input.emit(event), signal: input.signal });
      const turnNow = Date.now();
      const turn: Turn = { options: input, abort: new AbortController(), done, kind: 'prompt', cancelling: false,
        nativeInputId: '', steeredIds: [], steerChain: Promise.resolve(), blockedTools: [],
        toolBypassed: observeTools(), toolNames: new Map(), askInputs: new Map(), imageCalls: [], outputImages, startedAt: turnNow,
        subagentPolicy: activeSubagentPolicy, toolCallIds: new Set(), inFlightToolCallIds: new Set(),
        maxConcurrentTools: 0, invokeSubagentCallIds: new Set(),
        openToolCallIds: new Set(), responseChunksSinceWork: 0, streamedHead: '', streamedTail: '',
        usageUpdateAfterResponse: false, lastAcpActivityAt: turnNow };
      active = turn;
      preparingPrompt = false;
      subagents?.beginTurn();
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      let stallRecovered = false;
      const stallTimeoutMs = options.postResponseStallTimeoutMs ?? DEFAULT_POST_RESPONSE_STALL_TIMEOUT_MS;
      const transcriptPath = sessionId
        ? path.join(policy.geminiDir, policy.appDataDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
        : undefined;
      const awaitFlightWithStallWatchdog = async (currentFlight: PromptFlight): Promise<unknown> => {
        if (!(stallTimeoutMs > 0) || !transcriptPath) {
          return await currentFlight.promise;
        }
        const recheckIntervalMs = Math.min(5000, Math.max(100, stallTimeoutMs));
        let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
        let checking = false;
        let stopped = false;
        const invariantsHold = (): boolean => (
          !stopped &&
          !currentFlight.settled &&
          !currentFlight.pendingSteer &&
          !turn.cancelling &&
          !closed &&
          !poisoned &&
          active === turn &&
          !turn.pendingQuestion &&
          turn.imageCalls.length === 0 &&
          turn.openToolCallIds.size === 0 &&
          !subagents?.hasActiveTrackedSubagents() &&
          !subagents?.hasUnlinkedNonImageProvisional() &&
          turn.responseChunksSinceWork > 0 &&
          turn.usageUpdateAfterResponse &&
          Date.now() - turn.lastAcpActivityAt >= stallTimeoutMs - 50
        );
        const scheduleCheck = (delayMs: number) => {
          if (stopped) return;
          clearTimeout(watchdogTimer);
          watchdogTimer = setTimeout(() => {
            watchdogTimer = undefined;
            void runCheck();
          }, Math.max(10, delayMs));
        };
        const scheduleRecheckIfQuiet = () => {
          if (stopped || currentFlight.settled || turn.cancelling || closed || poisoned || active !== turn) return;
          if (!turn.usageUpdateAfterResponse || turn.responseChunksSinceWork <= 0) return;
          const remaining = stallTimeoutMs - (Date.now() - turn.lastAcpActivityAt);
          scheduleCheck(remaining > 50 ? remaining : recheckIntervalMs);
        };
        const armIfReady = () => {
          if (stopped || checking) return;
          if (!turn.usageUpdateAfterResponse || turn.responseChunksSinceWork <= 0) return;
          const remaining = stallTimeoutMs - (Date.now() - turn.lastAcpActivityAt);
          scheduleCheck(Math.max(10, remaining));
        };
        const runCheck = async () => {
          if (stopped || checking) return;
          if (!turn.usageUpdateAfterResponse || turn.responseChunksSinceWork <= 0) return;
          const elapsed = Date.now() - turn.lastAcpActivityAt;
          if (elapsed < stallTimeoutMs - 50) {
            scheduleCheck(stallTimeoutMs - elapsed);
            return;
          }
          checking = true;
          try {
            await subagents?.syncBrain();
            if (!invariantsHold()) {
              scheduleRecheckIfQuiet();
              return;
            }
            const verified = await verifyAntigravityTranscriptTurnDone(
              transcriptPath,
              turn.startedAt,
              turn.streamedHead,
              turn.streamedTail,
            );
            if (!verified || !invariantsHold()) {
              scheduleRecheckIfQuiet();
              return;
            }
            const pendingEntry = pending.get(currentFlight.requestId);
            if (!pendingEntry) return;
            pending.delete(currentFlight.requestId);
            clearTimeout(pendingEntry.timer);
            stallRecovered = true;
            currentFlight.settled = true;
            stopped = true;
            pendingEntry.resolve({ stopReason: 'end_turn' });
          } finally {
            checking = false;
          }
        };
        turn.onStallSignal = armIfReady;
        armIfReady();
        try {
          return await currentFlight.promise;
        } finally {
          stopped = true;
          clearTimeout(watchdogTimer);
          watchdogTimer = undefined;
          if (turn.onStallSignal === armIfReady) turn.onStallSignal = undefined;
        }
      };
      const abort = () => {
        if (turn.stopSubagentWait) { turn.stopSubagentWait(); return; }
        if (turn.stopImageWait) { turn.stopImageWait(); return; }
        if (turn.stopQuestionWait) { turn.stopQuestionWait(); return; }
        notifyCancel();
        cancelTimer = setTimeout(() => {
          if (active !== turn) return;
          poisoned = true; finishPending(error('NATIVE_CANCEL_UNCONFIRMED', 'Antigravity did not confirm cancellation.'));
        }, options.interruptTimeoutMs ?? 5000);
      };
      input.signal.addEventListener('abort', abort, { once: true });
      lifecycle('session_started', unverifiedVersion ? { version: unverifiedVersion, version_verified: false } : {});
      if (pendingCommandsEmit) { lifecycle('available_commands', { commands: pendingCommandsEmit }); pendingCommandsEmit = undefined; }
      if (lateSessionInfo) { emit({ ...lateSessionInfo, crossnode: { provider: 'antigravity', replay: false } }); lateSessionInfo = undefined; }
      dashboard?.beginTurn(sessionId);
      try {
        const askHandler = options.swarm?.unattended
          ? undefined
          : (input.nativeUserInput ?? options.nativeUserInput);
        let currentPrompt: unknown[] = prompt;
        let firstRequest = true;
        let result: ObjectValue = {};
        let status: 'completed' | 'cancelled' | 'failed' | 'unverified' = 'unverified';
        let terminalError: { code: string; message: string; usage_limit?: UsageLimitFailureMeta } | undefined;
        let questionRounds = 0;
        const maxQuestionRounds = 16;
        for (;;) {
          resetTurnResponseTracking(turn);
          let currentFlight = startPromptFlight(currentPrompt, requestId => {
            if (firstRequest) {
              firstRequest = false;
              turn.nativeInputId = 'agy-prompt:' + requestId;
              input.onSubmissionStarted?.();
              lifecycle('turn_started', { nativeInputId: turn.nativeInputId, subagentPolicy: turn.subagentPolicy });
            }
          }).flight;
          turn.flight = currentFlight;
          let response: unknown;
          try {
            for (;;) {
              const flightResponse = await awaitFlightWithStallWatchdog(currentFlight);
              if (turn.policyError) throw turn.policyError;
              currentFlight.settled = true;
              if (currentFlight.pendingSteer) {
                const nextFlight = currentFlight.pendingSteer;
                if (turn.cancelling && !nextFlight.settled) {
                  try { send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); }
                  catch { /* The pending prompt retains any authoritative transport error. */ }
                }
                resetTurnResponseTracking(turn);
                currentFlight = nextFlight;
                continue;
              }
              response = flightResponse;
              break;
            }
          } catch (flightCause) {
            if (record(flightCause) && flightCause.code === 'ANTIGRAVITY_RATE_LIMITED') {
              if (turn.flight === currentFlight) turn.flight = undefined;
              result = { stopReason: 'rate_limit' };
              status = 'failed';
              terminalError = {
                code: 'ANTIGRAVITY_RATE_LIMITED',
                message: typeof flightCause.message === 'string'
                  ? flightCause.message
                  : 'Antigravity 当前模型额度已达上限，请等待额度重置或切换其他可用模型；原会话上下文仍保留。',
                ...(record(flightCause.usage_limit) ? { usage_limit: flightCause.usage_limit as UsageLimitFailureMeta } : {}),
              };
              break;
            }
            throw flightCause;
          }
          if (turn.flight === currentFlight) turn.flight = undefined;
          if (!record(response) || !id(response.stopReason)) throw error('ACP_PROTOCOL_ERROR', 'Antigravity omitted the prompt stop reason.');
          result = response;
          const trimmedTail = turn.streamedTail.trimStart();
          const noticeText = turn.streamedHead.length === trimmedTail.length && turn.streamedHead === trimmedTail ? turn.streamedHead : '';
          const quotaFromNotice =
            result.stopReason === 'rate_limit'
              ? (parseAntigravityQuotaNotice(noticeText) ?? {})
              : (result.stopReason === 'end_turn' && isAntigravityQuotaNoticeLine(noticeText)
                  ? parseAntigravityQuotaNotice(noticeText)
                  : null);
          if (quotaFromNotice) {
            status = 'failed';
            result = { ...result, stopReason: 'rate_limit' };
            terminalError = {
              code: 'ANTIGRAVITY_RATE_LIMITED',
              message: 'Antigravity 当前模型额度已达上限，请等待额度重置或切换其他可用模型；原会话上下文仍保留。',
              ...(Object.keys(quotaFromNotice).length ? { usage_limit: quotaFromNotice } : {}),
            };
            break;
          }
          status = result.stopReason === 'end_turn' ? 'completed' : result.stopReason === 'cancelled' ? 'cancelled' : 'unverified';
          const pendingQuestion = turn.pendingQuestion;
          turn.pendingQuestion = undefined;
          if (status !== 'completed' || !pendingQuestion || !askHandler ||
              turn.cancelling || input.signal.aborted || closed || poisoned ||
              questionRounds >= maxQuestionRounds) {
            if (pendingQuestion) flushBufferedQuestionChunks(pendingQuestion);
            break;
          }
          questionRounds++;
          if (!isAntigravityQuestionFallbackEcho(pendingQuestion.questions, pendingQuestion.bufferedChunks)) {
            flushBufferedQuestionChunks(pendingQuestion);
          }
          dashboard?.finishTurn(result);
          const questionController = new AbortController();
          turn.stopQuestionWait = () => {
            turn.cancelling = true;
            questionController.abort();
          };
          let answers: UserAnswer[];
          try {
            const askSignal = AbortSignal.any([input.signal, turn.abort.signal, questionController.signal]);
            askSignal.throwIfAborted();
            answers = await askHandler({
              request_id: `${sessionId}:${pendingQuestion.toolCallId}`,
              tool_name: 'ask_question',
              questions: pendingQuestion.questions,
            }, askSignal);
            askSignal.throwIfAborted();
          } catch (cause) {
            const interrupted = turn.cancelling || input.signal.aborted || questionController.signal.aborted;
            const cardCancelled = record(cause) && cause.code === 'CANCELLED';
            if (interrupted) {
              status = 'cancelled';
              result = { ...result, stopReason: 'cancelled' };
            } else if (!cardCancelled) {
              flushBufferedQuestionChunks(pendingQuestion);
            }
            break;
          } finally {
            turn.stopQuestionWait = undefined;
          }
          if (closed || poisoned || turn.cancelling || input.signal.aborted) {
            status = 'cancelled';
            result = { ...result, stopReason: 'cancelled' };
            break;
          }
          const replyText = formatAntigravityAnswers(pendingQuestion.questions, answers);
          if (!replyText.trim()) break;
          currentPrompt = [{ type: 'text', text: replyText }];
          dashboard?.beginTurn(sessionId);
        }
        if (status === 'completed') dashboard?.finishTurn(result); else dashboard?.abortTurn(result);
        const reusable = !stallRecovered && status !== 'unverified' && !poisoned && !closed;
        if (!reusable) poisoned = true;
        const subagentWaitOutcome = status === 'completed' && subagents
          ? await waitForRunningSubagents(turn, subagents)
          : undefined;
        const imageWaitOutcome = status === 'completed' && imageGenerationSeen && generatedImages
          ? await collectGeneratedImages(turn, generatedImages)
          : undefined;
        await subagents?.settleTurn(
          status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'failed',
          imageWaitOutcome,
          subagentWaitOutcome,
        );
        await outputImages.finish(status === 'unverified' ? 'failed' : status);
        if (turn.policyError) throw turn.policyError;
        lifecycle('turn_finished', {
          status,
          stopReason: result.stopReason,
          subagentPolicy: turn.subagentPolicy,
          ...(terminalError ? { error: terminalError } : {}),
          ...(stallRecovered ? { stallRecovered: true } : {}),
          metrics: {
            durationMs: Math.max(0, Date.now() - turn.startedAt),
            toolCalls: turn.toolCallIds.size,
            invokeSubagentCalls: turn.invokeSubagentCallIds.size,
            maxToolBatch: Math.max(turn.maxConcurrentTools, turn.toolCallIds.size > 0 ? 1 : 0),
          },
          ...(turn.blockedTools.length ? { blockedTools: turn.blockedTools.slice(0, 20) } : {}),
        });
        const final = { status, sessionId: sessionId ?? null, reusable,
          ...(status === 'cancelled' ? { interrupt_receipt: { cancelled_message_ids: turnCancelledMessageIds(turn), native_input_id: turn.nativeInputId } } : {}) };
        resolveDone(final); return final;
      } catch (cause) {
        dashboard?.abortTurn();
        await subagents?.settleTurn(input.signal.aborted ? 'cancelled' : 'failed');
        await outputImages.finish(input.signal.aborted ? 'cancelled' : 'failed');
        rejectDone(cause); throw cause;
      }
      finally {
        subagents?.stopPolling();
        clearTimeout(cancelTimer); input.signal.removeEventListener('abort', abort);
        turn.onStallSignal = undefined;
        turn.abort.abort();
        for (const reply of permissionReplies.values()) reply.cancel();
        if (active === turn) active = undefined;
        if (stallRecovered) void close().catch(() => {});
      }
      } finally { preparingPrompt = false; }
    },
    async control(input) {
      input.signal.throwIfAborted();
      if (input.action !== 'compact') throw error('SESSION_CONTROL_UNSUPPORTED', 'Unsupported Antigravity session control.');
      if (closed || poisoned) throw error('RUNTIME_TRANSPORT_LOST', 'Antigravity runtime is unavailable.');
      if (active) throw error('CONVERSATION_BUSY', 'Antigravity already has an active prompt.');
      if (preparingPrompt || configuring) throw error('CONVERSATION_BUSY', 'Antigravity is preparing another prompt or configuration.');
      if (input.instructions?.trim())
        throw error('SESSION_CONTROL_UNSUPPORTED', 'Antigravity only supports bare /compact as a Crossnode control.');
      preparingPrompt = true;
      try {
        if (availableCommands === undefined) await waitForCommands(input.signal);
        input.signal.throwIfAborted();
        if (closed || poisoned) throw error('RUNTIME_TRANSPORT_LOST', 'Antigravity ACP is unavailable.');
        if (availableCommands === undefined)
          throw error('ANTIGRAVITY_COMMANDS_UNAVAILABLE', 'Antigravity ACP has not advertised this session’s command list.');
        if (!hasCompact())
          throw error('SESSION_CONTROL_UNSUPPORTED', 'This Antigravity ACP runtime did not advertise /compact.');
        const commandText = '/compact';
        let resolveDone!: (result: AntigravityRuntimeResult) => void, rejectDone!: (cause: unknown) => void;
        const done = new Promise<AntigravityRuntimeResult>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
        void done.catch(() => {});
        const outputImages = new OutputImageCollector({ cwd: options.cwd, sidecarDir: options.imageOutputDir ?? options.cwd, outputRoots: [], emit: event => input.emit(event), signal: input.signal });
        const compactNow = Date.now();
        const turn: Turn = {
          options: { prompt: commandText, signal: input.signal, emit: input.emit, onSubmissionStarted: input.onSubmissionStarted },
          abort: new AbortController(), done, kind: 'compact', cancelling: false, nativeInputId: '', steeredIds: [], steerChain: Promise.resolve(), blockedTools: [],
          toolBypassed: observeTools(), toolNames: new Map(), askInputs: new Map(), imageCalls: [], outputImages, startedAt: compactNow,
          subagentPolicy: activeSubagentPolicy, toolCallIds: new Set(), inFlightToolCallIds: new Set(),
          maxConcurrentTools: 0, invokeSubagentCallIds: new Set(),
          openToolCallIds: new Set(), responseChunksSinceWork: 0, streamedHead: '', streamedTail: '',
          usageUpdateAfterResponse: false, lastAcpActivityAt: compactNow,
        };
        active = turn;
        preparingPrompt = false;
        let cancelTimer: ReturnType<typeof setTimeout> | undefined;
        const abort = () => {
          notifyCancel();
          cancelTimer = setTimeout(() => {
            if (active !== turn) return;
            poisoned = true; finishPending(error('NATIVE_CANCEL_UNCONFIRMED', 'Antigravity did not confirm cancellation.'));
          }, options.interruptTimeoutMs ?? 5000);
        };
        input.signal.addEventListener('abort', abort, { once: true });
        lifecycle('session_started', unverifiedVersion ? { version: unverifiedVersion, version_verified: false } : {});
        if (pendingCommandsEmit) { lifecycle('available_commands', { commands: pendingCommandsEmit }); pendingCommandsEmit = undefined; }
        dashboard?.beginTurn(sessionId);
        try {
          // Send pure ACP slash command without Crossnode suffix or automatic retries.
          const response = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: commandText }] }, 0, requestId => {
            turn.nativeInputId = 'agy-compact:' + requestId;
            input.onSubmissionStarted?.();
            lifecycle('turn_started', { nativeInputId: turn.nativeInputId, control: 'compact' });
          });
          if (turn.policyError) throw turn.policyError;
          if (!record(response) || !id(response.stopReason))
            throw error('ACP_PROTOCOL_ERROR', 'Antigravity omitted the prompt stop reason.');
          const status = response.stopReason === 'end_turn' ? 'completed' : response.stopReason === 'cancelled' ? 'cancelled' : 'unverified';
          if (status === 'completed') dashboard?.finishTurn(response); else dashboard?.abortTurn(response);
          const reusable = status !== 'unverified' && !poisoned && !closed;
          if (!reusable) poisoned = true;
          lifecycle('turn_finished', { status, stopReason: response.stopReason, control: 'compact' });
          const final: AntigravityRuntimeResult = {
            status,
            sessionId: sessionId ?? null,
            reusable,
            ...(status === 'cancelled' ? { interrupt_receipt: { cancelled_message_ids: [turn.nativeInputId], native_input_id: turn.nativeInputId } } : {}),
          };
          resolveDone(final);
          return final;
        } catch (cause) {
          dashboard?.abortTurn();
          rejectDone(cause);
          throw cause;
        } finally {
          clearTimeout(cancelTimer);
          input.signal.removeEventListener('abort', abort);
          turn.abort.abort();
          for (const reply of permissionReplies.values()) reply.cancel();
          if (active === turn) active = undefined;
        }
      } finally { preparingPrompt = false; }
    },
    close,
  };

  let activated = false;
  const activateSession = async (
    turnOptions: AntigravityRuntimeOptions,
    precomputedMcpServers?: AntigravityMcpServer[],
  ): Promise<AntigravityRuntime> => {
    if (activated) {
      throw error('INVALID_STATE', 'Prepared Antigravity runtime has already been activated.');
    }
    if (closed || poisoned || child.exitCode !== null || child.signalCode !== null) {
      throw error('RUNTIME_TRANSPORT_LOST', 'Prepared Antigravity runtime is closed.');
    }
    activated = true;
    let hasModelOption = false;
    try {
      options = turnOptions;
      activeSubagentPolicy = options.swarm?.role === 'worker'
        ? 'off'
        : normalizeAntigravitySubagentPolicy(options.subagentPolicy);
      dashboard?.close();
      dashboard = options.dashboard ? new AntigravityDashboardCollector(options.dashboard, currentModel) : undefined;
      limit = options.maxFrameBytes ?? 16 * 1024 * 1024;
      options.signal?.throwIfAborted();
      bindLifetimeSignal(options.signal);
      validateAntigravitySessionOptions(options);
      initializing = true;

      let activeMcpServers: AntigravityMcpServer[];
      if (precomputedMcpServers !== undefined) {
        activeMcpServers = precomputedMcpServers;
      } else {
        activeMcpServers = await servers(options);
        const ownedServerNames = activeMcpServers.map(server => server.name);
        await assertAntigravityMcpIsolation({
          geminiDir: policy.geminiDir,
          cwd: options.cwd,
          ownedServerNames,
        });
        await prepareAntigravityCrossnodeHook(options.cwd, ownedServerNames, hookOptions(options, policy));
      }
      ownedServers = activeMcpServers.map(server => server.name);
      bridgePrefixes = ownedServers.map(name => 'mcp_' + name.replace(/[^A-Za-z0-9_]/g, '_') + '_');
      options.signal?.throwIfAborted();

      const agentCapabilities = initialized.agentCapabilities as ObjectValue;
      const sessionCapabilities = record(agentCapabilities.sessionCapabilities)
        ? agentCapabilities.sessionCapabilities
        : record(agentCapabilities.session_capabilities)
          ? agentCapabilities.session_capabilities
          : {};
      if (options.fork && !record(sessionCapabilities.fork))
        throw error('NATIVE_FORK_UNAVAILABLE', 'Installed Antigravity CLI does not advertise ACP session/fork (requires agy >= 1.5.23).');
      sessionId = options.resume;
      replaying = !!options.resume;
      if (replaying) options.progress?.('restoring_session');
      else if (options.fork) options.progress?.('forking_session');
      let created: unknown;
      try {
        const params = { cwd: options.cwd, mcpServers: activeMcpServers };
        created = options.fork
          ? await request('session/fork', { ...params, sessionId: options.fork.source_native_session_id })
          : options.resume
            ? await resumeAcpSession(agentCapabilities, { ...params, sessionId: options.resume }, request, options.signal)
            : await request('session/new', params);
      } catch (cause) {
        if (options.fork && record(cause) && cause.code === 'ACP_RPC_ERROR') {
          if (cause.rpcCode === -32601)
            throw error('NATIVE_FORK_UNAVAILABLE', 'Installed Antigravity CLI does not implement ACP session/fork.');
          if (cause.rpcCode === -32002)
            throw error('NATIVE_FORK_UNAVAILABLE', 'Source Antigravity native session was not found on the execution node.');
        }
        throw cause;
      }
      replaying = false;
      if (options.fork) {
        if (!record(created) || !id(created.sessionId) || created.sessionId === options.fork.source_native_session_id)
          throw error('NATIVE_SESSION_MISMATCH', 'Antigravity did not confirm a distinct forked native session.');
      } else if (!record(created) || (!options.resume && !id(created.sessionId)) || (created.sessionId !== undefined && options.resume && created.sessionId !== options.resume)) {
        throw error('NATIVE_SESSION_MISMATCH', 'Antigravity did not confirm the requested native context.');
      }
      const announced = session.availableCommands;
      session = created as ObjectValue; sessionId = options.resume ?? (created as ObjectValue).sessionId as string;
      const seededIds = (options.knownSubagents ?? [])
        .map(entry => entry.native_id)
        .filter((cid): cid is string => id(cid) && cid !== sessionId);
      await writeAntigravitySubagentPolicy(options.cwd, activeSubagentPolicy, {
        allowedSessionIds: [sessionId, ...new Set(seededIds)],
      });
      if (Array.isArray(announced)) {
        session.availableCommands = announced;
      } else if (Array.isArray(session.availableCommands)) {
        availableCommands = extractAntigravityAvailableCommands(session.availableCommands);
      }
      const startupModelRow = antigravitySelectOption(session.configOptions, 'model');
      initialDefaultModel = startupModelRow && id(startupModelRow.currentValue) ? startupModelRow.currentValue : undefined;
      const startupThoughtRow = antigravitySelectOption(session.configOptions, 'thought_level');
      initialDefaultThoughtLevel = record(startupThoughtRow) && id(startupThoughtRow.currentValue) ? startupThoughtRow.currentValue : undefined;
      // When Google is unreachable (e.g. proxy/TLS EOF), agy still returns a
      // degraded session with mode only and no model/thought_level options.
      // Go's buffered glog often has not flushed acp-server-*.log until agy shuts
      // down, so close cleanly and re-read the flushed log before reporting
      // SESSION_CONTROL_UNSUPPORTED.
      const configOptions = Array.isArray(session.configOptions) ? session.configOptions : undefined;
      hasModelOption = acpSelectChoices(startupModelRow?.options).length > 0;
      if (!hasModelOption) {
        const diagnosed = await diagnoseStartupLog();
        if (diagnosed) throw diagnosed;
        if (configOptions) {
          await close();
          const flushed = await diagnoseStartupLog();
          if (flushed) throw flushed;
          throw error('ANTIGRAVITY_MODELS_UNAVAILABLE', 'Antigravity returned a degraded session without available models.');
        }
      }
      if (!await configure({ model: options.model, reasoningEffort: options.reasoningEffort }, options.signal ?? new AbortController().signal))
        throw error('SESSION_CONTROL_UNSUPPORTED', 'Antigravity did not advertise the selected model or thinking level.');
      generatedImages = new AntigravityGeneratedImages(antigravityBrainDirectory(policy.geminiDir, policy.appDataDir, sessionId));
      subagents = new AntigravitySubagentTracker({
        brainBaseDir: path.join(policy.geminiDir, policy.appDataDir, 'brain'),
        rootSessionId: sessionId,
        emit,
        sendCancelChild: (childSessionId) => {
          send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: childSessionId } });
        },
        onAllowedSessionsChanged: (allowedIds) =>
          writeAntigravitySubagentPolicy(options.cwd, undefined, {
            allowedSessionIds: allowedIds,
          }).then(() => {}),
      });
      if (options.knownSubagents?.length) subagents.seedKnownSubagents(options.knownSubagents);
      await Promise.all([generatedImages.baseline(), subagents.baselineBrain()]);
      await writeAntigravitySubagentPolicy(options.cwd, activeSubagentPolicy, {
        allowedSessionIds: subagents.getAllowedSessionIds(),
      });
      options.signal?.throwIfAborted();
    } catch (cause) {
      initializing = false;
      await close();
      if (record(cause) && (
        cause.code === 'ACP_REQUEST_TIMEOUT' ||
        cause.code === 'ACP_RPC_ERROR' ||
        (!hasModelOption && cause.code === 'SESSION_CONTROL_UNSUPPORTED')
      )) {
        const diagnosed = await diagnoseStartupLog();
        if (diagnosed) throw diagnosed;
      }
      throw cause;
    }
    initializing = false;
    return runtimeHandle;
  };

  return {
    get alive() { return !closed && !poisoned && child.exitCode === null && child.signalCode === null; },
    activateSession,
    close,
  };
}

/** Prewarm an ACP v1 `agy` process up through `initialize`, stopping before `session/new|load|fork`. */
export async function prepareAntigravityRuntime(options: AntigravityRuntimeOptions): Promise<PreparedAntigravityRuntime> {
  options.signal?.throwIfAborted();
  const policy = options.preparedPolicy ?? await prepareAntigravityCrossnodePolicy(options);
  const [environment] = await Promise.all([
    prepareAntigravityChildEnvironment(options.cwd, options.env ?? process.env, {}, { policy }),
    prepareAntigravityPrewarmHook(options.cwd),
  ]);
  assertValidAntigravityExecutableArgs(options.executableArgs);
  options.signal?.throwIfAborted();
  const core = await startAntigravityProcess(options, {
    policy,
    environment,
    detachSignalAfterInit: true,
  });
  return {
    get alive() { return core.alive; },
    get sessionId() { return undefined; },
    activateSession(turnOptions) {
      return core.activateSession(turnOptions);
    },
    close: core.close,
  };
}

/** ACP v1 process, independent of Claude frames and native history formats.
 * MCP execution authority remains in the existing Host bridge, not ACP approvals. */
export async function createAntigravityRuntime(options: AntigravityRuntimeOptions): Promise<AntigravityRuntime> {
  options.signal?.throwIfAborted();
  validateAntigravitySessionOptions(options);
  const [mcpServers, policy] = await Promise.all([
    servers(options),
    options.preparedPolicy ? Promise.resolve(options.preparedPolicy) : prepareAntigravityCrossnodePolicy(options),
  ]);
  const ownedServerNames = mcpServers.map(server => server.name);
  await assertAntigravityMcpIsolation({
    geminiDir: policy.geminiDir,
    cwd: options.cwd,
    ownedServerNames,
  });
  const [environment] = await Promise.all([
    prepareAntigravityChildEnvironment(options.cwd, options.env ?? process.env, {}, { policy }),
    prepareAntigravityCrossnodeHook(options.cwd, ownedServerNames, hookOptions(options, policy)),
  ]);
  assertValidAntigravityExecutableArgs(options.executableArgs);
  options.signal?.throwIfAborted();
  const core = await startAntigravityProcess(options, {
    policy,
    environment,
    mcpServers,
    detachSignalAfterInit: false,
  });
  return core.activateSession(options, mcpServers);
}
