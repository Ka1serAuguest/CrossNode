import * as fs from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CrossnodeError } from '../../contracts/src/error.ts';
import {
  hasWindowsSysHelper,
  sysHelperBootInfo,
} from '../../platform/src/windows-syshelper.ts';

export interface RuntimeBootIdentity {
  source: 'linux' | 'windows' | 'darwin';
  machine_id: string;
  id: string;
  started_at: string;
}

interface LeaseRecord {
  version: 1;
  lease: string;
  boot: RuntimeBootIdentity | null;
}
interface Snapshot {
  stat: BigIntStats;
  text: string;
}
interface LeaseOptions {
  home: string;
  leaseId: string;
  marker: string;
  /** Test seam; production always uses the execution node's own boot identity. */
  bootIdentity?: () => Promise<RuntimeBootIdentity | null>;
  localFileSystem?: (home: string) => Promise<boolean>;
}

const lockName = '.crossnode-running';
const markerName = '.crossnode-home';
const leasePattern = /^[A-Za-z0-9_-]{1,128}$/;

/** Stable argv-observable profile prefix tying a controlled DSH worker to its DSH_HOME. */
export function dshHomeProfilePrefix(home: string): string {
  const normalized = home.startsWith('/') ? path.posix.resolve(home) : path.resolve(home);
  return 'crossnode-' + createHash('sha256').update(normalized).digest('hex').slice(0, 16) + '-';
}
const legacyMarginMs = 60_000;
const execute = promisify(execFile);
let bootIdentity: Promise<RuntimeBootIdentity | null> | undefined;
let windowsObservation: Promise<RuntimeBootIdentity | null> | undefined;
let windowsDrives: Map<string, number> | undefined;

function validBoot(value: unknown): value is RuntimeBootIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const boot = value as RuntimeBootIdentity;
  return ['linux', 'windows', 'darwin'].includes(boot.source) && typeof boot.id === 'string'
    && /^[A-Za-z0-9:._-]{1,200}$/.test(boot.id) && typeof boot.started_at === 'string'
    && typeof boot.machine_id === 'string' && /^[a-f0-9-]{16,80}$/i.test(boot.machine_id)
    && Number.isFinite(Date.parse(boot.started_at));
}

/** Accept only a fresh coordinator bootstrap from this worker's execution node.
 * The coordinator itself cannot survive a reboot; this is never a disk cache lookup. */
export function inheritRuntimeBootIdentity(value: unknown, localWorker: boolean): boolean {
  if (!localWorker || !validBoot(value) ||
    value.source !== (process.platform === 'win32' ? 'windows' : process.platform) ||
    Date.parse(value.started_at) <= 0 || Date.parse(value.started_at) > Date.now()) return false;
  bootIdentity ??= Promise.resolve({ ...value });
  return true;
}

function parseWindowsBootObservation(observation: { boot?: unknown; machine?: unknown; drives?: unknown } | null): RuntimeBootIdentity | null {
  if (!observation) return null;
  const value = observation.boot;
  if (typeof value !== 'string' || typeof observation.machine !== 'string' || !/^[a-f0-9-]{16,80}$/i.test(observation.machine)) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$/.test(value)) return null;
  const started = Date.parse(value);
  if (!Number.isFinite(started) || started <= 0 || started > Date.now()) return null;
  if (Array.isArray(observation.drives) && observation.drives.length < 100)
    windowsDrives = new Map(observation.drives.filter((drive: any) => /^[a-z]:$/i.test(drive?.DeviceID)
      && Number.isInteger(drive?.DriveType)).map((drive: any) => [drive.DeviceID.toUpperCase(), drive.DriveType]));
  return { source: 'windows', machine_id: observation.machine.toLowerCase(), id: value, started_at: new Date(started).toISOString() };
}

async function observeWindowsBoot(): Promise<RuntimeBootIdentity | null> {
  const probe = windowsObservation ??= (async () => {
    if (hasWindowsSysHelper()) {
      try {
        const boot = parseWindowsBootObservation(await sysHelperBootInfo());
        if (boot) return boot;
      } catch { /* Fall back to the same OS observations via PowerShell. */ }
    }
    try {
      // Fixed OS binary and fixed data-only command: no PATH lookup or user input.
      const { stdout } = await execute('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding; $ErrorActionPreference='Stop'; $boot=(Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture); $machine=(Get-ItemProperty -LiteralPath 'Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid -ErrorAction Stop).MachineGuid; $drives=@(Get-CimInstance -ClassName Win32_LogicalDisk -ErrorAction Stop | Select-Object DeviceID,DriveType); @{boot=$boot;machine=$machine;drives=$drives}|ConvertTo-Json -Depth 3 -Compress",
      ], { windowsHide: true, timeout: 8000, maxBuffer: 4096, encoding: 'utf8' });
      return parseWindowsBootObservation(JSON.parse(stdout.trim()));
    } catch { return null; }
  })();
  const result = await probe;
  if (!result && windowsObservation === probe) windowsObservation = undefined;
  return result;
}

/** Native read-only kernel/IOKit observations, never an uptime approximation.
 * Keeping a hardware UUID hash prevents raw hardware identifiers entering leases. */
export function parseDarwinBootIdentity(uuid: string, bootTime: string, hardware: string): RuntimeBootIdentity | null {
  const id = uuid.trim().toLowerCase();
  const machine = hardware.match(/"IOPlatformUUID"\s*=\s*"([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})"/i)?.[1]?.toLowerCase();
  const seconds = bootTime.match(/\bsec\s*=\s*(\d+)\s*,/), micros = bootTime.match(/\busec\s*=\s*(\d+)\s*}/);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) || !machine || !seconds || !micros) return null;
  const started = Number(seconds[1]) * 1000 + Math.floor(Number(micros[1]) / 1000);
  if (!Number.isSafeInteger(started) || started <= 0 || started > Date.now() || Number(micros[1]) >= 1_000_000) return null;
  return {source: 'darwin', id, started_at: new Date(started).toISOString(),
    machine_id: createHash('sha256').update(machine).digest('hex')};
}

export function darwinRuntimeFileSystemIsLocal(real: string, mounts: string): boolean {
  const entries = mounts.split(/\r?\n/).map(line => {
    const match = line.match(/^.+ on (.+) \(([^)]+)\)$/);
    if (!match) return null;
    const mount = match[1].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
    if (!path.posix.isAbsolute(mount)) return null;
    return {mount, flags: match[2].split(',').map(flag => flag.trim())};
  }).filter((entry): entry is NonNullable<typeof entry> => !!entry)
    .filter(entry => real === entry.mount || real.startsWith(entry.mount === '/' ? '/' : entry.mount + '/'))
    .sort((a, b) => b.mount.length - a.mount.length);
  const closest = entries[0];
  // Use the deepest mount so a network share below an APFS volume is not local.
  return !!closest && ['apfs', 'hfs'].includes(closest.flags[0]) && closest.flags.includes('local');
}

/** No process IDs or wall-clock estimates are used as evidence of a reboot. */
export async function runtimeBootIdentity(): Promise<RuntimeBootIdentity | null> {
  const probe = bootIdentity ??= (async (): Promise<RuntimeBootIdentity | null> => {
    try {
      if (process.platform === 'linux') {
        const [id, stat, machine] = await Promise.all([
          fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
          fs.readFile('/proc/stat', 'utf8'),
          fs.readFile('/etc/machine-id', 'utf8'),
        ]);
        const value = id.trim().toLowerCase(), seconds = stat.match(/^btime\s+(\d+)$/m)?.[1];
        const machineId = machine.trim().toLowerCase();
        if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value) || !seconds || !/^[a-f0-9]{32}$/.test(machineId)) return null;
        const started = Number(seconds) * 1000;
        if (!Number.isSafeInteger(started) || started <= 0 || started > Date.now()) return null;
        return { source: 'linux', machine_id: machineId, id: value, started_at: new Date(started).toISOString() };
      }
      if (process.platform === 'win32') {
        return observeWindowsBoot();
      }
      if (process.platform === 'darwin') {
        const options = {timeout: 5000, maxBuffer: 65536, encoding: 'utf8' as const};
        const [id, time, hardware] = await Promise.all([
          execute('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], options),
          execute('/usr/sbin/sysctl', ['-n', 'kern.boottime'], options),
          execute('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], options),
        ]);
        return parseDarwinBootIdentity(id.stdout, time.stdout, hardware.stdout);
      }
    } catch { /* Unavailable boot evidence never authorizes lock recovery. */ }
    return null;
  })();
  const result = await probe;
  if (!result && bootIdentity === probe) bootIdentity = undefined;
  return result;
}

/** A local-looking drive letter may map to a network share, so paths alone are insufficient. */
async function localRuntimeFileSystem(home: string): Promise<boolean> {
  try {
    const real = await fs.realpath(home);
    if (process.platform === 'win32') {
      if (!/^[a-z]:[\\/]/i.test(real)) return false;
      // An inherited boot identity does not describe the worker's filesystem.
      // Query drive types only when an old lease really needs recovery.
      if (!windowsDrives) await observeWindowsBoot();
      return [2, 3, 6].includes(windowsDrives?.get(real.slice(0, 2).toUpperCase()) ?? -1);
    }
    if (process.platform === 'linux') {
      const localTypes = new Set([
        0xef53n, 0x58465342n, 0x9123683en, 0x01021994n, 0x794c7630n,
        0x2fc12fc1n, 0xf2f52010n, 0x858458f6n, 0x52654973n, 0x3153464an,
        0x4d44n, 0x2011bab0n, 0x5346544en,
      ]);
      return localTypes.has((await fs.statfs(real, { bigint: true })).type);
    }
    if (process.platform === 'darwin') {
      const {stdout} = await execute('/sbin/mount', [], {timeout: 5000, maxBuffer: 65536, encoding: 'utf8'});
      return darwinRuntimeFileSystemIsLocal(real, stdout);
    }
  } catch { /* Unknown or remote filesystems never authorize automatic recovery. */ }
  return false;
}

function parsedLease(text: string): string | LeaseRecord | null {
  if (leasePattern.test(text)) return text;
  try {
    const value = JSON.parse(text);
    if (value?.version === 1 && typeof value.lease === 'string' && leasePattern.test(value.lease) && (value.boot === null || validBoot(value.boot)))
      return { version: 1, lease: value.lease, boot: value.boot };
  } catch { /* Unknown or partial records are not recoverable. */ }
  return null;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.birthtimeNs === b.birthtimeNs;
}

async function snapshot(file: string): Promise<Snapshot | null> {
  const initial = await fs.lstat(file, { bigint: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!initial) return null;
  if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1n || initial.size < 1n || initial.size > 2048n)
    throw new Error('Invalid runtime lease file.');
  const handle = await fs.open(file, constants.O_RDONLY | (process.platform === 'linux' ? constants.O_NOFOLLOW : 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!sameFile(initial, opened)) throw new Error('Runtime lease changed while reading.');
    const text = await handle.readFile('utf8');
    const final = await fs.lstat(file, { bigint: true });
    if (!final.isFile() || final.isSymbolicLink() || !sameFile(initial, final))
      throw new Error('Runtime lease changed while reading.');
    return { stat: final, text };
  } finally { await handle.close(); }
}

async function ownedHome(options: LeaseOptions): Promise<void> {
  if (!path.isAbsolute(options.home) || !leasePattern.test(options.leaseId)) throw new Error('Invalid runtime lease owner.');
  const home = await fs.lstat(options.home), marker = path.join(options.home, markerName);
  if (!home.isDirectory() || home.isSymbolicLink()) throw new Error('Invalid runtime lease home.');
  const value = await snapshot(marker);
  if (!value || value.text !== options.marker) throw new Error('Runtime lease home marker does not match.');
}

function recoverable(value: Snapshot, boot: RuntimeBootIdentity): boolean {
  const lease = parsedLease(value.text);
  if (!lease) return false;
  const started = Date.parse(boot.started_at);
  if (typeof lease === 'string') {
    // A copied or touched legacy lock must not be mistaken for previous-boot state.
    const timestamps = [value.stat.mtimeMs, value.stat.ctimeMs, value.stat.birthtimeMs]
      .map(Number).filter(time => time > 0);
    return timestamps.length >= 2 && timestamps.every(time => time < started - legacyMarginMs);
  }
  return !!lease.boot && lease.boot.source === boot.source && lease.boot.machine_id === boot.machine_id && lease.boot.id !== boot.id
    && Date.parse(lease.boot.started_at) < started - legacyMarginMs;
}

async function removeSnapshot(file: string, expected: Snapshot): Promise<boolean> {
  const current = await snapshot(file);
  if (!current || current.text !== expected.text || !sameFile(current.stat, expected.stat)) return false;
  await fs.unlink(file);
  return true;
}

const busy = (reason: 'lease_in_use' | 'owner_unverified' | 'recovery_in_progress' = 'owner_unverified'): never => {
  const error = new CrossnodeError('BUSY', 'This controlled DSH home is already in use or its previous owner could not be safely verified.');
  throw Object.assign(error, { reason });
};

/** Recovery can only replace a verified previous-boot lease in an adapter-owned home. */
export async function acquireRuntimeLease(options: LeaseOptions): Promise<{ recovered: boolean }> {
  await ownedHome(options);
  const boot = await (options.bootIdentity ?? runtimeBootIdentity)();
  const knownBoot = validBoot(boot) ? boot : null;
  const file = path.join(options.home, lockName);
  const data = JSON.stringify({ version: 1, lease: options.leaseId, boot: knownBoot } satisfies LeaseRecord);
  const create = async () => {
    try { await fs.writeFile(file, data, { flag: 'wx', mode: 0o600 }); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
  };
  if (await create()) return { recovered: false };
  if (!knownBoot) return busy();
  const original = await snapshot(file).catch(() => null);
  if (!original || !recoverable(original, knownBoot)) {
    const record = original ? parsedLease(original.text) : null;
    return busy(typeof record === 'object' && record?.boot?.source === knownBoot.source && record.boot.machine_id === knownBoot.machine_id && record.boot.id === knownBoot.id
      ? 'lease_in_use' : 'owner_unverified');
  }
  if (!await (options.localFileSystem ?? localRuntimeFileSystem)(options.home)) return busy();
  // All recovery contenders in this OS boot use the same exclusive gate. A crashed
  // gate remains conservative for this boot; a later boot has a different gate.
  const gate = path.join(options.home, lockName + '.recovery-' + createHash('sha256').update(knownBoot.id).digest('hex').slice(0, 32));
  const token = randomUUID();
  try { await fs.writeFile(gate, token, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return busy('recovery_in_progress'); throw error; }
  const gateSnapshot = await snapshot(gate);
  try {
    await ownedHome(options);
    if (!await (options.localFileSystem ?? localRuntimeFileSystem)(options.home)) return busy();
    const current = await snapshot(file).catch(() => null);
    if (!current || current.text !== original.text || !sameFile(current.stat, original.stat)
      || !recoverable(current, knownBoot)) return busy();
    if (!await removeSnapshot(file, current)) return busy();
    if (!await create()) return busy();
    return { recovered: true };
  } finally {
    if (gateSnapshot?.text === token) await removeSnapshot(gate, gateSnapshot).catch(() => false);
  }
}

/** Call only after the owned process tree is known to have stopped. */
export async function releaseRuntimeLease(options: LeaseOptions): Promise<boolean> {
  try {
    await ownedHome(options);
    const file = path.join(options.home, lockName), current = await snapshot(file);
    if (!current) return false;
    const record = parsedLease(current.text);
    if ((typeof record === 'string' ? record : record?.lease) !== options.leaseId) return false;
    return await removeSnapshot(file, current);
  } catch { return false; }
}
