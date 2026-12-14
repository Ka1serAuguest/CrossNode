import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { PermissionMode } from '../../contracts/src/permissions.ts';
import { windowsExecutorPath } from './windows-executor.ts';

export type SandboxMode = 'host_contained' | 'workspace_sandbox' | 'strict_offline';
export type SandboxBackend =
  | 'windows-restricted-token'
  | 'windows-appcontainer'
  | 'windows-job-object'
  | 'macos-seatbelt'
  | 'linux-bwrap'
  | 'posix-process-group';

export interface SandboxCapabilities {
  platform: NodeJS.Platform;
  workspace_sandbox_available: boolean;
  strict_offline_available: boolean;
  default_backend: SandboxBackend;
  degraded_reason: string | null;
  bwrap_path: string | null;
  seatbelt_path: string | null;
}

export interface SandboxPolicy {
  mode: SandboxMode;
  workspaceRoot: string;
  stateDir: string;
  extraWritableRoots?: string[];
  allowDegradedFallback?: boolean;
}

export interface SandboxReceipt {
  sandbox_mode: SandboxMode;
  sandbox_backend: SandboxBackend;
  native_sandbox: boolean;
  sandbox_writable_roots: string[];
  sandbox_degraded_reason: string | null;
}

export interface WindowsSandboxArgs {
  mode: SandboxMode;
  sandboxId: string;
  writableRoots: string[];
}

export interface PreparedPosixSandbox {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  receipt: SandboxReceipt;
}

export function workspaceSandboxId(workspaceRoot: string): string {
  const canonical =
    process.platform === 'win32'
      ? path.resolve(workspaceRoot).toLowerCase()
      : path.resolve(workspaceRoot);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

export function sandboxModeForGrant(
  permissionMode: PermissionMode | undefined,
  configuredMode?: SandboxMode,
  workspaceJailed = false,
): SandboxMode {
  if (configuredMode) return configuredMode;
  if (workspaceJailed) return 'workspace_sandbox';
  // Legacy grants without permission_mode and explicit full_access retain host_contained.
  // Everyday ask/auto sessions default to workspace_sandbox (kernel-enforced write boundary).
  if (!permissionMode || permissionMode === 'full_access') return 'host_contained';
  return 'workspace_sandbox';
}

export function ensureSandboxTempDir(workspaceRoot: string): string {
  const dir = path.join(os.tmpdir(), 'crossnode-sandbox', workspaceSandboxId(workspaceRoot), 'tmp');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(dir) : realpathSync(dir);
  } catch {
    return dir;
  }
}

function dedupeAbsolutePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of paths) {
    if (!item || !path.isAbsolute(item)) continue;
    const resolved = path.resolve(item);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(resolved);
  }
  return result;
}

export function buildWritableRoots(policy: SandboxPolicy, sandboxTempDir: string): string[] {
  return dedupeAbsolutePaths([
    policy.workspaceRoot,
    sandboxTempDir,
    ...(policy.extraWritableRoots ?? []),
  ]);
}

function findExecutableOnPath(candidates: string[]): string | null {
  for (const cand of candidates) {
    if (path.isAbsolute(cand)) {
      if (existsSync(cand)) return cand;
      continue;
    }
    const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
      const full = path.join(dir, cand);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

let cachedCapabilities: SandboxCapabilities | null = null;

export function detectSandboxCapabilities(forceRefresh = false): SandboxCapabilities {
  if (cachedCapabilities && !forceRefresh) return cachedCapabilities;
  const platform = process.platform;
  if (platform === 'win32') {
    const hasExecutor = existsSync(windowsExecutorPath);
    cachedCapabilities = {
      platform,
      workspace_sandbox_available: hasExecutor,
      strict_offline_available: hasExecutor,
      default_backend: hasExecutor ? 'windows-restricted-token' : 'windows-job-object',
      degraded_reason: hasExecutor ? null : 'Windows native executor binary is not built.',
      bwrap_path: null,
      seatbelt_path: null,
    };
    return cachedCapabilities;
  }
  if (platform === 'darwin') {
    const seatbelt = existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : null;
    cachedCapabilities = {
      platform,
      workspace_sandbox_available: seatbelt !== null,
      strict_offline_available: seatbelt !== null,
      default_backend: seatbelt ? 'macos-seatbelt' : 'posix-process-group',
      degraded_reason: seatbelt ? null : '/usr/bin/sandbox-exec is unavailable on this macOS host.',
      bwrap_path: null,
      seatbelt_path: seatbelt,
    };
    return cachedCapabilities;
  }
  if (platform === 'linux') {
    const bwrap = findExecutableOnPath(['/usr/bin/bwrap', '/bin/bwrap', 'bwrap']);
    if (bwrap) {
      const probe = spawnSync(bwrap, ['--ro-bind', '/', '/', '--', '/bin/true'], {
        stdio: 'ignore',
        timeout: 3000,
      });
      if (probe.status === 0) {
        cachedCapabilities = {
          platform,
          workspace_sandbox_available: true,
          strict_offline_available: true,
          default_backend: 'linux-bwrap',
          degraded_reason: null,
          bwrap_path: bwrap,
          seatbelt_path: null,
        };
        return cachedCapabilities;
      }
      cachedCapabilities = {
        platform,
        workspace_sandbox_available: false,
        strict_offline_available: false,
        default_backend: 'posix-process-group',
        degraded_reason:
          'bubblewrap (bwrap) failed user-namespace probe (unprivileged userns may be disabled).',
        bwrap_path: null,
        seatbelt_path: null,
      };
      return cachedCapabilities;
    }
    cachedCapabilities = {
      platform,
      workspace_sandbox_available: false,
      strict_offline_available: false,
      default_backend: 'posix-process-group',
      degraded_reason: 'bubblewrap (bwrap) is not installed on this Linux execution node.',
      bwrap_path: null,
      seatbelt_path: null,
    };
    return cachedCapabilities;
  }
  cachedCapabilities = {
    platform,
    workspace_sandbox_available: false,
    strict_offline_available: false,
    default_backend: 'posix-process-group',
    degraded_reason: `Native OS sandbox is not implemented for platform ${platform}.`,
    bwrap_path: null,
    seatbelt_path: null,
  };
  return cachedCapabilities;
}

function escapeSbpl(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function dedupePosixPaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of paths) {
    if (!item || !path.posix.isAbsolute(item)) continue;
    const resolved = path.posix.resolve(item);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    result.push(resolved);
  }
  return result;
}

/** Generate a minimal macOS Seatbelt (SBPL) profile enforcing workspace writes and secret-read shielding. */
export function buildMacosSeatbeltProfile(
  mode: Exclude<SandboxMode, 'host_contained'>,
  writableRoots: string[],
  stateDir: string,
  homeDir = os.homedir(),
): string {
  const denyReadPaths = dedupePosixPaths([
    path.posix.join(homeDir, '.ssh'),
    path.posix.join(homeDir, '.aws'),
    path.posix.join(homeDir, '.azure'),
    path.posix.join(homeDir, '.gnupg'),
    path.posix.join(homeDir, '.kube'),
    path.posix.join(homeDir, 'Library', 'Keychains'),
    stateDir,
  ]);
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow signal (target self))',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow file-read*)',
    ...denyReadPaths.map((dir) => `(deny file-read* (subpath "${escapeSbpl(dir)}"))`),
    ...writableRoots.map((dir) => `(allow file-write* (subpath "${escapeSbpl(dir)}"))`),
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (subpath "/dev/fd"))',
  ];
  if (mode === 'workspace_sandbox') {
    lines.push('(allow network*)');
  }
  return lines.join('\n');
}

/** Build bubblewrap (bwrap) argv enforcing mount-namespace read-only root, workspace write bind,
 * secret masking, --die-with-parent, and optional --unshare-net for strict_offline. */
export function buildLinuxBwrapArgs(
  mode: Exclude<SandboxMode, 'host_contained'>,
  writableRoots: string[],
  sandboxTempDir: string,
  stateDir: string,
  cwd: string,
  executable: string,
  args: string[],
  homeDir = os.homedir(),
): string[] {
  const out: string[] = [
    '--die-with-parent',
    '--new-session',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--bind',
    sandboxTempDir,
    '/tmp',
  ];
  for (const root of writableRoots) {
    if (root === '/tmp') continue;
    out.push('--bind', root, root);
  }
  const maskDirs = dedupePosixPaths([
    path.posix.join(homeDir, '.ssh'),
    path.posix.join(homeDir, '.aws'),
    path.posix.join(homeDir, '.azure'),
    path.posix.join(homeDir, '.gnupg'),
    path.posix.join(homeDir, '.kube'),
    stateDir,
  ]);
  for (const dir of maskDirs) {
    // Directories under /tmp are already hidden by binding sandboxTempDir onto /tmp.
    if (dir === '/tmp' || dir.startsWith('/tmp/')) continue;
    if (existsSync(dir)) {
      out.push('--tmpfs', dir);
    }
  }
  if (mode === 'strict_offline') {
    out.push('--unshare-net');
  }
  out.push('--chdir', cwd, '--', executable, ...args);
  return out;
}

export function prepareWindowsSandbox(
  policy: SandboxPolicy,
  baseEnv: NodeJS.ProcessEnv,
): { env: NodeJS.ProcessEnv; windowsSandbox?: WindowsSandboxArgs; receipt: SandboxReceipt } {
  if (policy.mode === 'host_contained') {
    return {
      env: baseEnv,
      receipt: {
        sandbox_mode: 'host_contained',
        sandbox_backend: 'windows-job-object',
        native_sandbox: false,
        sandbox_writable_roots: [],
        sandbox_degraded_reason: null,
      },
    };
  }
  const sandboxTempDir = ensureSandboxTempDir(policy.workspaceRoot);
  const writableRoots = buildWritableRoots(policy, sandboxTempDir);
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    TEMP: sandboxTempDir,
    TMP: sandboxTempDir,
    TMPDIR: sandboxTempDir,
  };
  return {
    env,
    windowsSandbox: {
      mode: policy.mode,
      sandboxId: workspaceSandboxId(policy.workspaceRoot),
      writableRoots,
    },
    receipt: {
      sandbox_mode: policy.mode,
      sandbox_backend:
        policy.mode === 'strict_offline' ? 'windows-appcontainer' : 'windows-restricted-token',
      native_sandbox: true,
      sandbox_writable_roots: writableRoots,
      sandbox_degraded_reason: null,
    },
  };
}

export function preparePosixSandbox(
  policy: SandboxPolicy,
  executable: string,
  args: string[],
  cwd: string,
  baseEnv: NodeJS.ProcessEnv,
  capabilities = detectSandboxCapabilities(),
): PreparedPosixSandbox {
  if (policy.mode === 'host_contained') {
    return {
      executable,
      args,
      env: baseEnv,
      receipt: {
        sandbox_mode: 'host_contained',
        sandbox_backend: 'posix-process-group',
        native_sandbox: false,
        sandbox_writable_roots: [],
        sandbox_degraded_reason: null,
      },
    };
  }
  const sandboxTempDir = ensureSandboxTempDir(policy.workspaceRoot);
  const writableRoots = buildWritableRoots(policy, sandboxTempDir);
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    TMPDIR: sandboxTempDir,
    TEMP: sandboxTempDir,
    TMP: sandboxTempDir,
  };
  if (capabilities.platform === 'darwin' && capabilities.seatbelt_path) {
    const profile = buildMacosSeatbeltProfile(policy.mode, writableRoots, policy.stateDir);
    return {
      executable: capabilities.seatbelt_path,
      args: ['-p', profile, '--', executable, ...args],
      env,
      receipt: {
        sandbox_mode: policy.mode,
        sandbox_backend: 'macos-seatbelt',
        native_sandbox: true,
        sandbox_writable_roots: writableRoots,
        sandbox_degraded_reason: null,
      },
    };
  }
  if (capabilities.platform === 'linux' && capabilities.bwrap_path) {
    const bwrapArgs = buildLinuxBwrapArgs(
      policy.mode,
      writableRoots,
      sandboxTempDir,
      policy.stateDir,
      cwd,
      executable,
      args,
    );
    return {
      executable: capabilities.bwrap_path,
      args: bwrapArgs,
      env: { ...env, TMPDIR: '/tmp', TEMP: '/tmp', TMP: '/tmp' },
      receipt: {
        sandbox_mode: policy.mode,
        sandbox_backend: 'linux-bwrap',
        native_sandbox: true,
        sandbox_writable_roots: writableRoots,
        sandbox_degraded_reason: null,
      },
    };
  }
  // Honest degradation when OS sandbox primitive is unavailable (never pretend native_sandbox=true).
  return {
    executable,
    args,
    env: baseEnv,
    receipt: {
      sandbox_mode: policy.mode,
      sandbox_backend: 'posix-process-group',
      native_sandbox: false,
      sandbox_writable_roots: writableRoots,
      sandbox_degraded_reason: capabilities.degraded_reason ?? 'OS sandbox backend unavailable.',
    },
  };
}

const PERMISSION_DENIED_PATTERN =
  /EACCES|EPERM|Access is denied|UnauthorizedAccessException|Read-only file system|Operation not permitted|os error 5\b/i;

const WINDOWS_SPAWN_EPERM_PATTERN =
  /\bspawn\b[\s\S]{0,80}\bEPERM\b|\bsyscall['":\s]+spawn\b/i;

export function buildSandboxErrorHint(
  receipt: SandboxReceipt,
  exitCode: number | null,
  stderr: string,
): string | null {
  if (!receipt.native_sandbox || exitCode === 0 || exitCode === null) return null;
  if (!PERMISSION_DENIED_PATTERN.test(stderr)) return null;
  if (
    receipt.sandbox_backend === 'windows-restricted-token' &&
    WINDOWS_SPAWN_EPERM_PATTERN.test(stderr)
  ) {
    return `Command failed with spawn EPERM inside Windows ${receipt.sandbox_mode} (${receipt.sandbox_backend}). Windows restricted-token sandboxes block Node/child_process stdio named-pipe creation (affecting tools such as esbuild, node --test, and Playwright). Do not retry piped child spawns in a loop; run single-process checks instead or hand off build/test verification to @coordinator / full_access.`;
  }
  const scope =
    receipt.sandbox_mode === 'strict_offline'
      ? 'Writes are limited to the workspace and sandbox temp, and all network access is disabled.'
      : 'Writes are limited to the workspace and sandbox temp.';
  return `Command failed with a permission error inside ${receipt.sandbox_mode} (${receipt.sandbox_backend}). ${scope} Switch to full_access or add an explicit writable path if host modification is intended.`;
}
