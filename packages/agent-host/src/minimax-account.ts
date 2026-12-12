import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { classifyMinimaxRpcError, classifyMinimaxText } from './minimax-diagnostics.ts';
import { resolveMinimaxLaunchExecutable } from './minimax-runtime.ts';
import { terminateOwned } from './owned-process.ts';
import { agentEnvironment } from './runtime-settings.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value)
    ? value.trim()
    : null;

const label = z
  .string()
  .min(1)
  .max(320)
  .refine((value) => !/[\x00-\x1f\x7f]/.test(value));

const MAX_AUTH_FILE_BYTES = 65_536;
const MAX_FRAME_BYTES = 1024 * 1024;
const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BLOCKED_EXECUTABLE_ARG_PATTERN =
  /^--(?:dangerously-skip-permissions|permission-mode|yolo|allow-dangerously-skip-permissions)(?:=|$)/i;

export const minimaxAccountSchema = z
  .object({
    source: z.literal('minimax_acp'),
    status: z.enum(['available', 'unauthenticated', 'unavailable', 'unsupported']),
    email: label.nullable().default(null),
    subscription: label.nullable().default(null),
    auth_method: label.nullable().default(null),
    observed_at: z.string().datetime().nullable().default(null),
    checked_at: z.string().datetime(),
    stale: z.boolean().default(false),
    signed_in: z.boolean().nullable().default(null),
    plan: z.string().max(320).nullable().default(null),
    region: z.string().max(100).nullable().default(null),
    profile: z.string().max(100).nullable().default(null),
    reason: z.string().max(100).nullable().default(null),
    message: z.string().max(400).nullable().default(null),
    /** Opaque display-cache login location; never a capability or credential. */
    scope_key: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .strict();

export type MinimaxAccount = z.infer<typeof minimaxAccountSchema>;

export function unavailableMinimaxAccount(
  reason: string,
  message: string | null = null,
): MinimaxAccount {
  return {
    source: 'minimax_acp',
    status: 'unavailable',
    email: null,
    subscription: null,
    auth_method: null,
    observed_at: null,
    checked_at: new Date().toISOString(),
    stale: false,
    signed_in: null,
    plan: null,
    region: null,
    profile: null,
    reason: reason.slice(0, 100),
    message: cleanText(message, 400),
  };
}

export function unauthenticatedMinimaxAccount(
  reason = 'AUTHENTICATION_REQUIRED',
  message: string | null = null,
): MinimaxAccount {
  const now = new Date().toISOString();
  return {
    source: 'minimax_acp',
    status: 'unauthenticated',
    email: null,
    subscription: null,
    auth_method: null,
    observed_at: now,
    checked_at: now,
    stale: false,
    signed_in: false,
    plan: null,
    region: null,
    profile: null,
    reason: reason.slice(0, 100),
    message: cleanText(message, 400),
  };
}

export function availableMinimaxAccount(fields?: {
  plan?: string | null;
  region?: string | null;
  profile?: string | null;
  auth_method?: string | null;
}): MinimaxAccount {
  const now = new Date().toISOString();
  const plan = cleanText(fields?.plan, 320);
  const region = cleanText(fields?.region, 100);
  const profile = cleanText(fields?.profile, 100);
  const authMethod = cleanText(fields?.auth_method, 320);
  return {
    source: 'minimax_acp',
    status: 'available',
    email: null,
    subscription: plan,
    auth_method: authMethod,
    observed_at: now,
    checked_at: now,
    stale: false,
    signed_in: true,
    plan,
    region,
    profile,
    reason: null,
    message: null,
  };
}

export function minimaxDataDirectory(
  nativeConfig?: { kind: 'minimax'; data_dir?: string; profile?: string } | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicitDir = nativeConfig?.data_dir?.trim();
  if (explicitDir) return path.resolve(explicitDir);

  const envDir = env.MINIMAX_DATA_DIR?.trim() || env.MAVIS_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);

  const home =
    process.platform === 'win32'
      ? env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir()
      : env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  const base = path.join(home, '.minimax');

  const profile = nativeConfig?.profile?.trim() || env.MINIMAX_PROFILE?.trim();
  if (
    profile &&
    profile !== 'default' &&
    PROFILE_NAME_PATTERN.test(profile) &&
    !profile.includes('..')
  ) {
    return path.join(home, `.minimax-${profile}`);
  }
  return base;
}

export async function readSafeJson(filePath: string): Promise<unknown | null> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_AUTH_FILE_BYTES) {
      return null;
    }
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export async function readPreferredRegion(dataDir: string): Promise<'cn' | 'en' | null> {
  const pref = await readSafeJson(path.join(dataDir, 'preferences', 'mcode-region.json'));
  if (!record(pref) || pref.version !== 1 || !record(pref.regions)) return null;
  const prod = pref.regions.prod;
  if (prod === 'cn' || prod === 'en') return prod;
  for (const lane of ['staging', 'test', 'dev']) {
    const candidate = pref.regions[lane];
    if (candidate === 'cn' || candidate === 'en') return candidate;
  }
  return null;
}

async function hasValidOAuthStore(
  namespaceDir: string,
): Promise<{ valid: boolean; regionHint: 'cn' | 'en' | null }> {
  const authJson = await readSafeJson(path.join(namespaceDir, 'auth.json'));
  if (!record(authJson) || authJson.schemaVersion !== 1 || !record(authJson.records)) {
    return { valid: false, regionHint: null };
  }
  const hasRecord = Object.values(authJson.records).some(
    (entry) =>
      record(entry) &&
      typeof entry.accessToken === 'string' &&
      entry.accessToken.length > 0 &&
      typeof entry.refreshToken === 'string' &&
      entry.refreshToken.length > 0,
  );
  if (!hasRecord) return { valid: false, regionHint: null };

  // Inspect optional sibling auth-state.json for region and explicit logged-out state.
  let regionHint: 'cn' | 'en' | null = null;
  const stateJson = await readSafeJson(path.join(namespaceDir, 'auth-state.json'));
  if (record(stateJson)) {
    if (stateJson.region === 'cn' || stateJson.region === 'en') {
      regionHint = stateJson.region;
    }
    if (stateJson.status === 'anonymous' || stateJson.status === 'logging_out') {
      return { valid: false, regionHint };
    }
  }
  return { valid: true, regionHint };
}

async function findLocalOAuthAuth(
  dataDir: string,
  preferredRegion: 'cn' | 'en' | null,
): Promise<{ region: 'cn' | 'en' | null } | null> {
  const authRoot = path.join(dataDir, 'auth');
  const orderedRegions: Array<'cn' | 'en'> =
    preferredRegion === 'en' ? ['en', 'cn'] : ['cn', 'en'];
  const checked = new Set<string>();

  for (const buildEnv of ['prod', 'staging', 'test', 'dev']) {
    for (const region of orderedRegions) {
      const candidateDir = path.join(authRoot, buildEnv, region, 'mcode-public');
      checked.add(path.resolve(candidateDir));
      const res = await hasValidOAuthStore(candidateDir);
      if (res.valid) {
        return { region: res.regionHint ?? region };
      }
    }
  }

  // Bounded walk in case a custom client/env directory exists under `<dataDir>/auth`.
  const walk = async (dir: string, depth: number): Promise<{ region: 'cn' | 'en' | null } | null> => {
    if (depth > 4) return null;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === 'auth.json') {
        const parentResolved = path.resolve(dir);
        if (!checked.has(parentResolved)) {
          checked.add(parentResolved);
          const res = await hasValidOAuthStore(dir);
          if (res.valid) {
            const segments = parentResolved.split(path.sep);
            const pathRegion = segments.includes('en')
              ? 'en'
              : segments.includes('cn')
                ? 'cn'
                : null;
            return { region: res.regionHint ?? pathRegion };
          }
        }
      } else if (entry.isDirectory()) {
        const found = await walk(full, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(authRoot, 0);
}

export interface ReadMinimaxAccountOptions {
  provider?: string;
  executable?: string;
  executableArgs?: string[];
  executable_args?: string[];
  environment_keys?: string[];
  nativeConfig?: { kind: 'minimax'; data_dir?: string; profile?: string } | null;
  native_config?: { kind: string; data_dir?: string; profile?: string } | null;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function extractNativeConfig(
  options: ReadMinimaxAccountOptions,
): { kind: 'minimax'; data_dir?: string; profile?: string } | undefined {
  if (options.nativeConfig?.kind === 'minimax') return options.nativeConfig;
  if (options.native_config?.kind === 'minimax') {
    return {
      kind: 'minimax',
      ...(options.native_config.data_dir ? { data_dir: options.native_config.data_dir } : {}),
      ...(options.native_config.profile ? { profile: options.native_config.profile } : {}),
    };
  }
  return undefined;
}

/**
 * Inspect MiniMax Code authentication state safely without leaking secrets.
 * Checks configured API-key env vars and local `<dataDir>/auth/.../auth.json` first,
 * falling back to a passive `mcode acp` (`initialize` + `session/new` + `session/close`)
 * probe when an executable is provided.
 */
export async function readMinimaxAccount(
  options: ReadMinimaxAccountOptions,
  timeoutOrSignal?: number | AbortSignal,
  signal?: AbortSignal,
): Promise<MinimaxAccount> {
  const effectiveSignal =
    options.signal ?? (typeof timeoutOrSignal === 'number' ? signal : timeoutOrSignal);
  const effectiveTimeoutMs =
    options.timeoutMs ?? (typeof timeoutOrSignal === 'number' ? timeoutOrSignal : 15_000);
  effectiveSignal?.throwIfAborted();

  if (options.provider && options.provider !== 'minimax') {
    return { ...unavailableMinimaxAccount('PROVIDER_UNSUPPORTED'), status: 'unsupported' };
  }
  if (options.native_config && options.native_config.kind !== 'minimax') {
    return unavailableMinimaxAccount('NATIVE_CONFIG_INVALID');
  }

  const nativeConfig = extractNativeConfig(options);
  const profileName = nativeConfig?.profile?.trim() || null;

  const baseEnv: NodeJS.ProcessEnv = options.env
    ? { ...options.env }
    : Array.isArray(options.environment_keys)
      ? agentEnvironment(options.environment_keys)
      : { ...process.env };

  // 1. Check API key env presence (never inspect or echo secret values).
  const hasMcodeApiKey = Boolean(baseEnv.MCODE_PROVIDER_API_KEY?.trim());
  const hasMinimaxApiKey = Boolean(baseEnv.MINIMAX_API_KEY?.trim());
  const hasMinimaxCnApiKey = Boolean(baseEnv.MINIMAX_CN_API_KEY?.trim());
  if (hasMcodeApiKey || hasMinimaxApiKey || hasMinimaxCnApiKey) {
    const region =
      baseEnv.MAVIS_REGION === 'en'
        ? 'en'
        : baseEnv.MAVIS_REGION === 'cn'
          ? 'cn'
          : hasMinimaxCnApiKey
            ? 'cn'
            : null;
    return availableMinimaxAccount({
      plan: 'API Key',
      region,
      profile: profileName,
      auth_method: 'api_key',
    });
  }

  // 2. Check local OAuth credential store under `<dataDir>/auth/.../auth.json`.
  const dataDir = minimaxDataDirectory(nativeConfig, baseEnv);
  const preferredRegion = await readPreferredRegion(dataDir);
  const localOAuth = await findLocalOAuthAuth(dataDir, preferredRegion);
  if (localOAuth) {
    return availableMinimaxAccount({
      plan: localOAuth.region === 'en' ? 'MiniMax Global' : 'MiniMax',
      region: localOAuth.region ?? preferredRegion,
      profile: profileName,
      auth_method: 'oauth',
    });
  }

  // 3. No local credentials detected. If no executable is supplied, report unauthenticated.
  const executable = options.executable?.trim();
  if (!executable) {
    return unauthenticatedMinimaxAccount(
      'AUTHENTICATION_REQUIRED',
      'No MiniMax credentials found. Run `mcode login` or configure an API key.',
    );
  }

  const executableArgs = options.executableArgs ?? options.executable_args ?? [];
  if (executableArgs.some((arg) => BLOCKED_EXECUTABLE_ARG_PATTERN.test(arg))) {
    return unavailableMinimaxAccount('NATIVE_CONFIG_INVALID');
  }

  // 4. Probe `mcode acp` passively (`initialize` + `session/new` + `session/close`).
  let tempRoot: string | undefined;
  try {
    effectiveSignal?.throwIfAborted();
    const launch = await resolveMinimaxLaunchExecutable(executable, executableArgs);
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-mcode-account-'));
    const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
    delete childEnv.MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS;
    childEnv.MCODE_DISABLE_TELEMETRY = '1';
    childEnv.DO_NOT_TRACK = '1';
    if (nativeConfig?.data_dir?.trim()) {
      childEnv.MINIMAX_DATA_DIR = nativeConfig.data_dir.trim();
    }
    const args = [...launch.executableArgs, '--no-ptc', 'acp'];
    if (profileName) args.push('--profile', profileName);

    const child = spawn(launch.executable, args, {
      cwd: tempRoot,
      env: childEnv,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    return await new Promise<MinimaxAccount>((resolve) => {
      let settled = false;
      let sequence = 0;
      let buffer = '';
      let bytes = 0;
      let stderrText = '';
      const decoder = new StringDecoder('utf8');
      const pending = new Map<
        number,
        { resolve(value: unknown): void; reject(reason: unknown): void }
      >();

      const finish = (value: MinimaxAccount) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        effectiveSignal?.removeEventListener('abort', onAbort);
        for (const entry of pending.values()) {
          entry.reject(Object.assign(new Error('closed'), { code: 'CLOSED' }));
        }
        pending.clear();
        void terminateOwned(child, { gracefulMs: 500 })
          .catch(() => {})
          .finally(() => resolve(value));
      };

      const onAbort = () => finish(unavailableMinimaxAccount('CANCELLED'));
      const timer = setTimeout(() => {
        const classified = classifyMinimaxText(stderrText);
        if (classified === 'AUTHENTICATION_REQUIRED') {
          finish(unauthenticatedMinimaxAccount('AUTHENTICATION_REQUIRED'));
        } else if (classified) {
          finish(unavailableMinimaxAccount(classified));
        } else {
          finish(unavailableMinimaxAccount('ACCOUNT_READ_TIMEOUT'));
        }
      }, effectiveTimeoutMs);

      effectiveSignal?.addEventListener('abort', onAbort, { once: true });

      const request = (method: string, params: ObjectValue) =>
        new Promise<unknown>((ok, fail) => {
          if (settled || child.stdin.destroyed) {
            fail(Object.assign(new Error('closed'), { code: 'CLOSED' }));
            return;
          }
          const id = ++sequence;
          pending.set(id, { resolve: ok, reject: fail });
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrText = (stderrText + chunk.toString('utf8')).slice(-8192);
      });
      child.stdin.on('error', () => finish(unavailableMinimaxAccount('ACCOUNT_READ_FAILED')));
      child.once('error', (cause: NodeJS.ErrnoException) =>
        finish(
          unavailableMinimaxAccount(
            cause.code === 'ENOENT' || cause.code === 'EACCES'
              ? 'EXECUTABLE_UNAVAILABLE'
              : 'ACCOUNT_READ_FAILED',
          ),
        ),
      );
      child.once('close', () => {
        if (!settled) {
          const classified = classifyMinimaxText(stderrText);
          if (classified === 'AUTHENTICATION_REQUIRED') {
            finish(unauthenticatedMinimaxAccount('AUTHENTICATION_REQUIRED'));
          } else {
            finish(unavailableMinimaxAccount(classified ?? 'ACCOUNT_READ_FAILED'));
          }
        }
      });

      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_FRAME_BYTES * 4) {
          finish(unavailableMinimaxAccount('ACCOUNT_READ_LIMIT'));
          return;
        }
        buffer += decoder.write(chunk);
        if (buffer.length > MAX_FRAME_BYTES) {
          finish(unavailableMinimaxAccount('ACCOUNT_READ_LIMIT'));
          return;
        }
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let frame: unknown;
          try {
            frame = JSON.parse(line);
          } catch {
            finish(unavailableMinimaxAccount('ACCOUNT_READ_INVALID'));
            return;
          }
          if (!record(frame) || typeof frame.id !== 'number') continue;
          const entry = pending.get(frame.id);
          if (!entry) continue;
          pending.delete(frame.id);
          if (record(frame.error)) entry.reject(frame.error);
          else entry.resolve(frame.result);
        }
      });

      void (async () => {
        const init = await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            auth: { terminal: true },
            plan: {},
            _meta: { 'minimax-code/extensions': { version: 1, notifications: true } },
          },
          clientInfo: { name: 'crossnode_account_reader', version: '1.0.0' },
        });
        if (!record(init) || init.protocolVersion !== 1) {
          finish(unavailableMinimaxAccount('ACP_PROTOCOL_UNSUPPORTED'));
          return;
        }
        const detectedProfile =
          record(init._meta) && typeof init._meta['minimax-code/profile'] === 'string'
            ? init._meta['minimax-code/profile']
            : profileName;

        const created = await request('session/new', { cwd: tempRoot, mcpServers: [] });
        const capabilities = record(init.agentCapabilities) ? init.agentCapabilities : {};
        const sessionCapabilities = record(capabilities.sessionCapabilities)
          ? capabilities.sessionCapabilities
          : {};
        if (
          record(created) &&
          typeof created.sessionId === 'string' &&
          record(sessionCapabilities.close)
        ) {
          await Promise.race([
            request('session/close', { sessionId: created.sessionId }).catch(() => {}),
            new Promise((done) => setTimeout(done, 1500)),
          ]);
        }
        const region = preferredRegion ?? (baseEnv.MAVIS_REGION === 'en' ? 'en' : null);
        finish(
          availableMinimaxAccount({
            plan: region === 'en' ? 'MiniMax Global' : 'MiniMax',
            region,
            profile: detectedProfile,
            auth_method: 'oauth',
          }),
        );
      })().catch((cause: unknown) => {
        if (settled) return;
        const classified =
          classifyMinimaxRpcError(cause) ?? classifyMinimaxText(stderrText);
        if (classified === 'AUTHENTICATION_REQUIRED') {
          finish(
            unauthenticatedMinimaxAccount(
              'AUTHENTICATION_REQUIRED',
              'Run `mcode login` or configure MCODE_PROVIDER_API_KEY.',
            ),
          );
        } else if (classified) {
          finish(unavailableMinimaxAccount(classified));
        } else {
          finish(unavailableMinimaxAccount('ACCOUNT_READ_FAILED'));
        }
      });
    });
  } catch (cause) {
    if (effectiveSignal?.aborted) return unavailableMinimaxAccount('CANCELLED');
    const code = record(cause) && typeof cause.code === 'string' && /^[A-Z0-9_]{1,100}$/.test(cause.code)
      ? cause.code
      : 'ACCOUNT_READ_FAILED';
    return unavailableMinimaxAccount(code);
  } finally {
    if (tempRoot) {
      await fs
        .rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        .catch(() => {});
    }
  }
}
