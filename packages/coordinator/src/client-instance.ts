import * as fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { sysHelperMachineGuidSync } from '../../platform/src/windows-syshelper.ts';

export const CLIENT_INSTANCE_FILENAME = 'client-instance-id.json';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PREFIXED_PATTERN = /^sha256:[a-f0-9]{64}$/;
const MAX_CLIENT_INSTANCE_FILE_BYTES = 4096;

export interface ClientInstanceRecord {
  schema_version: 1;
  client_id: string;
  host_fingerprint_sha256: string;
  created_at: string;
}

export interface ClientInstanceOptions {
  hostFingerprint?: () => string;
  fingerprintProvider?: () => string;
}

export function isClientInstanceId(value: string): boolean {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

let cachedRawHostIdentity: string | undefined;

function fallbackHostIdentity(): string {
  let username = '';
  try {
    username = os.userInfo().username;
  } catch {
    username = process.env.USER ?? process.env.USERNAME ?? '';
  }
  return `${os.hostname()}\0${username}\0${os.homedir()}`;
}

function queryRegistryMachineGuid(): string | undefined {
  try {
    const output = execFileSync(
      'reg',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return output.match(/MachineGuid\s+REG_SZ\s+(\S+)/i)?.[1];
  } catch {
    return undefined;
  }
}

function readRawHostIdentity(): string {
  if (cachedRawHostIdentity !== undefined) return cachedRawHostIdentity;

  let resolved: string | undefined;

  if (process.platform === 'win32') {
    // Keep the exact same identity on upgrades, including machines without the helper.
    const machine = sysHelperMachineGuidSync() ?? queryRegistryMachineGuid();
    if (machine) resolved = `win32:machine-guid:${machine.trim().toLowerCase()}`;
  } else if (process.platform === 'darwin') {
    try {
      const output = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const match = output.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (match?.[1]) {
        resolved = `darwin:platform-uuid:${match[1].trim().toLowerCase()}`;
      }
    } catch {
      // Fall back to host/user/home identity below.
    }
  } else {
    for (const candidate of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const value = fs.readFileSync(candidate, 'utf8').trim();
        if (value.length > 0) {
          resolved = `${process.platform}:machine-id:${value.toLowerCase()}`;
          break;
        }
      } catch {
        // Try next candidate.
      }
    }
  }

  cachedRawHostIdentity = resolved ?? `${process.platform}:fallback:${fallbackHostIdentity()}`;
  return cachedRawHostIdentity;
}

/** Always returns a SHA-256 digest (`sha256:...`); raw hardware IDs are never persisted. */
export function computeHostFingerprintSha256(options?: ClientInstanceOptions): string {
  const provider = options?.hostFingerprint ?? options?.fingerprintProvider;
  const raw = provider ? String(provider()) : readRawHostIdentity();
  return 'sha256:' + createHash('sha256').update(`crossnode-client-host-v1\0${raw}`).digest('hex');
}

function readExistingClientInstance(filePath: string, expectedFingerprint: string): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CLIENT_INSTANCE_FILE_BYTES) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ClientInstanceRecord>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed.schema_version !== 1 ||
      typeof parsed.client_id !== 'string' ||
      !isClientInstanceId(parsed.client_id) ||
      typeof parsed.host_fingerprint_sha256 !== 'string' ||
      !SHA256_PREFIXED_PATTERN.test(parsed.host_fingerprint_sha256) ||
      parsed.host_fingerprint_sha256 !== expectedFingerprint ||
      typeof parsed.created_at !== 'string'
    ) {
      return null;
    }
    return parsed.client_id.toLowerCase();
  } catch {
    return null;
  }
}

function writeClientInstanceAtomically(filePath: string, record: ClientInstanceRecord): void {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const serialized = JSON.stringify(record, null, 2) + '\n';
  let tempPath: string | undefined = path.join(
    directory,
    `.client-instance-id-${randomBytes(8).toString('hex')}.tmp`,
  );
  try {
    const fd = fs.openSync(tempPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      const existing = fs.lstatSync(filePath);
      if (existing.isSymbolicLink()) fs.unlinkSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    fs.renameSync(tempPath, filePath);
    tempPath = undefined;
  } finally {
    if (tempPath) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Best-effort temp cleanup; never mask the primary write/rename error.
      }
    }
  }
}

/**
 * Load or generate this Coordinator installation's machine-bound `client_instance_id`.
 * Stored in `<state_dir>/client-instance-id.json` (outside `catalogue.sqlite`) and
 * bound to a SHA-256 machine fingerprint so neither SQLite restores nor copied
 * `%APPDATA%` directories clone another machine's client identity.
 */
export function loadOrCreateClientInstanceId(
  stateDir: string,
  options?: ClientInstanceOptions,
): string {
  const filePath = path.join(stateDir, CLIENT_INSTANCE_FILENAME);
  const currentFingerprint = computeHostFingerprintSha256(options);
  const existing = readExistingClientInstance(filePath, currentFingerprint);
  if (existing) return existing;

  const clientId = randomUUID();
  const record: ClientInstanceRecord = {
    schema_version: 1,
    client_id: clientId,
    host_fingerprint_sha256: currentFingerprint,
    created_at: new Date().toISOString(),
  };
  writeClientInstanceAtomically(filePath, record);
  return clientId;
}
