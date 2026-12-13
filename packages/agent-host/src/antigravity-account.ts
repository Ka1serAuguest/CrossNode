import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import {
  classifyAntigravityRpcError,
  classifyAntigravityText,
  flushAntigravityChildLog,
  hasProxyEnvironment,
  probeAntigravityService,
  readAntigravityServerLog,
} from './antigravity-diagnostics.ts';
import {
  antigravitySelectOption,
  inspectAntigravityAgent,
  prepareAntigravityChildEnvironment,
  prepareAntigravityCrossnodePolicy,
} from './antigravity-runtime.ts';
import { terminateOwned } from './owned-process.ts';
import type { AgentProfile } from './profile.ts';
import { agentEnvironment } from './runtime-settings.ts';

type ObjectValue = Record<string, unknown>;
const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const label = z
  .string()
  .min(1)
  .max(320)
  .refine((value) => !/[\x00-\x1f\x7f]/.test(value));
const BLOCKED_ARG_PATTERN =
  /^--(?:dangerously-skip-permissions|gemini-dir|app-data-dir|include-default-customizations|config|permission|mode)(?:=|$)/;
const MAX_FRAME_BYTES = 1024 * 1024;
const EPHEMERAL_SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;

function isStrictlyInsideDirectory(baseDir: string, targetPath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedBase, resolvedTarget);
  return (
    relative.length > 0 &&
    relative !== '.' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative) &&
    path.dirname(resolvedTarget) === resolvedBase
  );
}

async function cleanupEphemeralAntigravitySession(
  policy: { geminiDir: string; appDataDir: string },
  sessionId: string,
): Promise<void> {
  if (!EPHEMERAL_SESSION_ID_PATTERN.test(sessionId)) return;
  const appRoot = path.join(policy.geminiDir, policy.appDataDir);
  const conversationsDir = path.join(appRoot, 'conversations');
  const brainDir = path.join(appRoot, 'brain');
  const groups: Array<{ base: string; targets: string[] }> = [
    {
      base: conversationsDir,
      targets: [
        path.join(conversationsDir, `${sessionId}.db`),
        path.join(conversationsDir, `${sessionId}.db-wal`),
        path.join(conversationsDir, `${sessionId}.db-shm`),
      ],
    },
    {
      base: brainDir,
      targets: [path.join(brainDir, sessionId)],
    },
  ];
  await Promise.all(
    groups.map(async ({ base, targets }) => {
      const baseStat = await fs.lstat(base).catch(() => null);
      if (!baseStat || !baseStat.isDirectory() || baseStat.isSymbolicLink()) return;
      await Promise.all(
        targets.map(async (target) => {
          if (!isStrictlyInsideDirectory(base, target)) return;
          await fs
            .rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
            .catch(() => {});
        }),
      );
    }),
  );
}

export const antigravityAccountSchema = z
  .object({
    status: z.enum(['available', 'unauthenticated', 'unavailable', 'unsupported']),
    email: label.nullable(),
    subscription: label.nullable(),
    tier_id: label.nullable(),
    auth_method: label.nullable(),
    observed_at: z.string().datetime().nullable(),
    checked_at: z.string().datetime(),
    stale: z.boolean(),
    reason: z.string().max(100).optional(),
    source: z.literal('antigravity_acp'),
    /** Opaque display-cache login location; never a capability or credential. */
    scope_key: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .strict();

export type AntigravityAccount = z.infer<typeof antigravityAccountSchema>;

export function unavailableAntigravityAccount(reason: string): AntigravityAccount {
  return {
    status: 'unavailable',
    email: null,
    subscription: null,
    tier_id: null,
    auth_method: null,
    observed_at: null,
    checked_at: new Date().toISOString(),
    stale: false,
    reason,
    source: 'antigravity_acp',
  };
}

export function unauthenticatedAntigravityAccount(
  reason = 'AUTHENTICATION_REQUIRED',
): AntigravityAccount {
  const now = new Date().toISOString();
  return {
    status: 'unauthenticated',
    email: null,
    subscription: null,
    tier_id: null,
    auth_method: null,
    observed_at: now,
    checked_at: now,
    stale: false,
    reason,
    source: 'antigravity_acp',
  };
}

export function availableAntigravityAccount(options: {
  email?: string | null;
  subscription?: string | null;
  tier_id?: string | null;
  auth_method?: string | null;
} = {}): AntigravityAccount {
  const now = new Date().toISOString();
  const safe = (value: string | null | undefined) =>
    typeof value === 'string' && label.safeParse(value.trim()).success ? value.trim() : null;
  return {
    status: 'available',
    email: safe(options.email),
    subscription: safe(options.subscription),
    tier_id: safe(options.tier_id),
    auth_method: safe(options.auth_method) ?? 'google_oauth',
    observed_at: now,
    checked_at: now,
    stale: false,
    source: 'antigravity_acp',
  };
}

/** Extract display-only tier fields from ACP `session/new` response `_meta`. */
export function extractAntigravityAccountMeta(created: unknown): {
  subscription: string | null;
  tier_id: string | null;
} {
  const meta =
    record(created) && record(created._meta) && record(created._meta.antigravity)
      ? created._meta.antigravity
      : {};
  const tier = record(meta.tier) ? meta.tier : {};
  const subscription =
    typeof tier.name === 'string' && label.safeParse(tier.name.trim()).success
      ? tier.name.trim()
      : null;
  const tier_id =
    typeof tier.id === 'string' && label.safeParse(tier.id.trim()).success
      ? tier.id.trim()
      : null;
  return { subscription, tier_id };
}

export type AntigravityAccountDependencies = {
  probe?: (signal: AbortSignal) => Promise<boolean>;
  timeoutMs?: number;
};

/**
 * Read local Antigravity account availability and tier from a throwaway ACP
 * `initialize` + `session/new` + `session/close` round-trip. Never sends a
 * prompt and never opens interactive browser auth.
 */
export async function readAntigravityAccount(
  profile: Pick<
    AgentProfile,
    'provider' | 'node_id' | 'executable' | 'executable_args' | 'environment_keys' | 'native_config'
  >,
  signal?: AbortSignal,
  dependencies: AntigravityAccountDependencies = {},
): Promise<AntigravityAccount> {
  if (profile.provider !== 'antigravity') {
    return { ...unavailableAntigravityAccount('PROVIDER_UNSUPPORTED'), status: 'unsupported' };
  }
  if (!profile.executable) return unavailableAntigravityAccount('EXECUTABLE_REQUIRED');
  if (profile.native_config && profile.native_config.kind !== 'antigravity') {
    return unavailableAntigravityAccount('NATIVE_CONFIG_INVALID');
  }
  const executableArgs = profile.executable_args ?? [];
  if (executableArgs.some((arg) => BLOCKED_ARG_PATTERN.test(arg))) {
    return unavailableAntigravityAccount('NATIVE_CONFIG_INVALID');
  }
  if (signal?.aborted) return unavailableAntigravityAccount('CANCELLED');

  let tempRoot: string | undefined;
  let policy: Awaited<ReturnType<typeof prepareAntigravityCrossnodePolicy>> | undefined;
  let createdSessionId: string | undefined;
  try {
    const resolvedPolicy = await prepareAntigravityCrossnodePolicy({
      nativeConfig:
        profile.native_config?.kind === 'antigravity' ? profile.native_config : undefined,
      env: process.env,
    });
    policy = resolvedPolicy;
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-agy-account-'));
    const env = await prepareAntigravityChildEnvironment(
      tempRoot,
      agentEnvironment(profile.environment_keys),
      {},
      { policy: resolvedPolicy },
    );
    const logDirectory = path.join(resolvedPolicy.geminiDir, resolvedPolicy.appDataDir, 'log');
    const probe =
      dependencies.probe ??
      (hasProxyEnvironment(env)
        ? undefined
        : (probeSignal: AbortSignal) => probeAntigravityService(5000, undefined, probeSignal));
    if (signal?.aborted) return unavailableAntigravityAccount('CANCELLED');

    const startedAt = Date.now();
    const timeoutMs = dependencies.timeoutMs ?? 22000;
    const child = spawn(
      profile.executable,
      [
        ...executableArgs,
        'acp',
        '--gemini-dir',
        resolvedPolicy.geminiDir,
        '--app-data-dir',
        resolvedPolicy.appDataDir,
        '--include-default-customizations=false',
        '--disable-telemetry',
      ],
      {
        cwd: tempRoot,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    return await new Promise<AntigravityAccount>((resolve) => {
      let settled = false;
      let diagnosing = false;
      let sequence = 0;
      let buffer = '';
      let bytes = 0;
      let networkDown = false;
      const decoder = new StringDecoder('utf8');
      const pending = new Map<
        number,
        { resolve(value: unknown): void; reject(reason: unknown): void }
      >();
      const probeController = new AbortController();

      const finish = (value: AntigravityAccount) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        probeController.abort();
        signal?.removeEventListener('abort', onAbort);
        for (const entry of pending.values()) {
          entry.reject(Object.assign(new Error('closed'), { code: 'CLOSED' }));
        }
        pending.clear();
        void terminateOwned(child)
          .catch(() => {})
          .finally(() => resolve(value));
      };
      const onAbort = () => finish(unavailableAntigravityAccount('CANCELLED'));
      const diagnose = async (fallback: string) => {
        if (settled || diagnosing) return;
        diagnosing = true;
        clearTimeout(timer);
        probeController.abort();
        for (const entry of pending.values()) {
          entry.reject(Object.assign(new Error('closed'), { code: 'CLOSED' }));
        }
        pending.clear();
        await flushAntigravityChildLog(child);
        if (settled) return;
        const logged = classifyAntigravityText(
          await readAntigravityServerLog(logDirectory, child.pid, startedAt).catch(() => ''),
        );
        if (logged === 'AUTHENTICATION_REQUIRED') {
          finish(unauthenticatedAntigravityAccount('AUTHENTICATION_REQUIRED'));
          return;
        }
        finish(
          unavailableAntigravityAccount(
            logged ?? (networkDown ? 'NETWORK_UNREACHABLE' : fallback),
          ),
        );
      };
      const timer = setTimeout(() => void diagnose('ACCOUNT_READ_TIMEOUT'), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });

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

      child.stderr.resume();
      child.stdin.on('error', () => {
        if (!diagnosing) finish(unavailableAntigravityAccount('ACCOUNT_READ_FAILED'));
      });
      child.once('error', (cause: NodeJS.ErrnoException) =>
        finish(
          unavailableAntigravityAccount(
            cause.code === 'ENOENT' || cause.code === 'EACCES'
              ? 'EXECUTABLE_UNAVAILABLE'
              : 'ACCOUNT_READ_FAILED',
          ),
        ),
      );
      child.once('close', () => {
        if (!diagnosing) finish(unavailableAntigravityAccount('ACCOUNT_READ_FAILED'));
      });
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_FRAME_BYTES * 4) {
          finish(unavailableAntigravityAccount('ACCOUNT_READ_LIMIT'));
          return;
        }
        buffer += decoder.write(chunk);
        if (buffer.length > MAX_FRAME_BYTES) {
          finish(unavailableAntigravityAccount('ACCOUNT_READ_LIMIT'));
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
            finish(unavailableAntigravityAccount('ACCOUNT_READ_INVALID'));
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
          clientCapabilities: {},
          clientInfo: { name: 'crossnode_account_reader', version: '1.0.0' },
        });
        if (!record(init) || init.protocolVersion !== 1) {
          finish(unavailableAntigravityAccount('ACP_PROTOCOL_UNSUPPORTED'));
          return;
        }
        const agent = inspectAntigravityAgent(init.agentInfo);
        if ('error' in agent) {
          finish(unavailableAntigravityAccount(agent.error));
          return;
        }
        if (probe) {
          void probe(probeController.signal).then(
            (reachable) => {
              if (reachable || settled) return;
              networkDown = true;
              finish(unavailableAntigravityAccount('NETWORK_UNREACHABLE'));
            },
            () => {},
          );
        }
        const created = await request('session/new', { cwd: tempRoot, mcpServers: [] });
        if (
          record(created) &&
          typeof created.sessionId === 'string' &&
          EPHEMERAL_SESSION_ID_PATTERN.test(created.sessionId)
        ) {
          createdSessionId = created.sessionId;
        }
        const hasModelOption = record(created) && !!antigravitySelectOption(created.configOptions, 'model');
        if (!hasModelOption) {
          if (!settled) await diagnose('ACCOUNT_READ_INVALID');
          return;
        }
        const meta = extractAntigravityAccountMeta(created);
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
            new Promise((done) => setTimeout(done, 2000)),
          ]);
        }
        finish(
          availableAntigravityAccount({
            subscription: meta.subscription,
            tier_id: meta.tier_id,
          }),
        );
      })().catch((cause: unknown) => {
        if (settled) return;
        const message = record(cause) && typeof cause.message === 'string' ? cause.message : '';
        const classified =
          classifyAntigravityRpcError(cause) ??
          (/auth|sign in|log ?in/i.test(message) ? 'AUTHENTICATION_REQUIRED' : null);
        if (classified === 'AUTHENTICATION_REQUIRED') {
          finish(unauthenticatedAntigravityAccount('AUTHENTICATION_REQUIRED'));
        } else if (classified) {
          finish(unavailableAntigravityAccount(classified));
        } else {
          void diagnose('ACCOUNT_READ_FAILED');
        }
      });
    });
  } catch (cause) {
    const code = (cause as { code?: unknown })?.code;
    return unavailableAntigravityAccount(
      typeof code === 'string' && /^[A-Z0-9_]{1,100}$/.test(code) ? code : 'ACCOUNT_READ_FAILED',
    );
  } finally {
    if (policy && createdSessionId) {
      await cleanupEphemeralAntigravitySession(policy, createdSessionId);
    }
    if (tempRoot) {
      await fs
        .rm(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        .catch(() => {});
    }
  }
}
