import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const executeAsync = promisify(execFile);

function resolveSysHelperPath(): string {
  try {
    if (typeof import.meta.url !== 'string' || !import.meta.url.startsWith('file:')) return '';
    return fileURLToPath(new URL('../../../dist/native/crossnode-syshelper.exe', import.meta.url));
  } catch {
    return '';
  }
}

export const windowsSysHelperPath = resolveSysHelperPath();

export function hasWindowsSysHelper(): boolean {
  return (
    process.platform === 'win32' &&
    process.env.CROSSNODE_DISABLE_SYSHELPER !== '1' &&
    windowsSysHelperPath.length > 0 &&
    existsSync(windowsSysHelperPath)
  );
}

export interface SysHelperBootInfo {
  boot: string;
  machine: string;
  drives: Array<{ DeviceID: string; DriveType: number }>;
}

export interface SysHelperFixedDrive {
  DeviceID: string;
  FileSystem: string;
  Size: number;
  FreeSpace: number;
}

export interface SysHelperPreviewListeners {
  listeners: Array<{ pid: number; address: string }>;
  processes: Array<{ pid: number; parent_pid: number; created_at: string }>;
}

export interface SysHelperProcessIdentity {
  alive: boolean;
  pid: number;
  user_sid?: string | null;
  start_ticks?: string;
  created_at?: string;
  executable?: string | null;
}

async function runJsonAsync<T>(args: string[], timeout = 5000, maxBuffer = 1024 * 1024): Promise<T> {
  const { stdout } = await executeAsync(windowsSysHelperPath, args, {
    windowsHide: true,
    timeout,
    maxBuffer,
    encoding: 'utf8',
  });
  return JSON.parse(stdout.trim()) as T;
}

function runJsonSync<T>(args: string[], timeout = 5000, maxBuffer = 1024 * 1024): T {
  const stdout = execFileSync(windowsSysHelperPath, args, {
    windowsHide: true,
    timeout,
    maxBuffer,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(stdout.trim()) as T;
}

function runStatusSync(args: string[], timeout = 5000): boolean {
  try {
    execFileSync(windowsSysHelperPath, args, {
      windowsHide: true,
      timeout,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

async function runStatusAsync(args: string[], timeout = 5000): Promise<boolean> {
  try {
    await executeAsync(windowsSysHelperPath, args, {
      windowsHide: true,
      timeout,
      maxBuffer: 16384,
      encoding: 'utf8',
    });
    return true;
  } catch {
    return false;
  }
}

export function sysHelperBootInfo(): Promise<SysHelperBootInfo> {
  return runJsonAsync<SysHelperBootInfo>(['boot-info'], 4000, 16384);
}

/** The coordinator needs the same machine identifier before it can construct Nodes.
 * Bound the extra wait on hosts where enumerating drives is unusually slow. */
export function sysHelperMachineGuidSync(): string | undefined {
  if (!hasWindowsSysHelper()) return;
  try {
    const { machine } = runJsonSync<SysHelperBootInfo>(['boot-info'], 1000, 16384);
    const guid = typeof machine === 'string' ? machine.trim() : '';
    if (/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(guid)) return guid;
  } catch {
    // Older helpers and unavailable drives must still allow the legacy registry query.
  }
  return undefined;
}

export function sysHelperFixedDrives(): Promise<SysHelperFixedDrive[]> {
  return runJsonAsync<SysHelperFixedDrive[]>(['fixed-drives'], 4000, 65536);
}

export function sysHelperPreviewListeners(port: number): Promise<SysHelperPreviewListeners> {
  return runJsonAsync<SysHelperPreviewListeners>(
    ['preview-listeners', String(port)],
    5000,
    2 * 1024 * 1024,
  );
}

export function sysHelperProcessIdentity(pid: number): Promise<SysHelperProcessIdentity> {
  return runJsonAsync<SysHelperProcessIdentity>(['process-identity', String(pid)], 4000, 16384);
}

export function sysHelperProcessIdentitySync(pid: number): SysHelperProcessIdentity {
  return runJsonSync<SysHelperProcessIdentity>(['process-identity', String(pid)], 4000, 16384);
}

export function sysHelperAclCheck(paths: string[]): Promise<boolean> {
  if (paths.length === 0) return Promise.resolve(false);
  return runStatusAsync(['acl-check', ...paths], 5000);
}

export function sysHelperAclCheckSync(paths: string[]): boolean {
  if (paths.length === 0) return false;
  return runStatusSync(['acl-check', ...paths], 5000);
}

export function sysHelperEnsurePrivateDirSync(directoryPath: string): boolean {
  return runStatusSync(['ensure-private-dir', directoryPath], 5000);
}
