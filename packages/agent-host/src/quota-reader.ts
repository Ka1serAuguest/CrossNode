import { catalogProfileSchema, type CatalogProfile } from './model-catalog.ts';
import { runtimeSettingsSchema } from './runtime-settings.ts';
import { readMiniMaxQuota } from './quota-minimax.ts';
import { consumeCodexBankedReset, readNativeQuota } from './quota-native.ts';
import { readDshQuota } from './quota-dsh.ts';
import { readAntigravityQuota } from './quota-antigravity.ts';
import { readGrokQuota } from './quota-grok.ts';
import {
  quotaReaderResultSchema,
  unavailableQuota,
  type QuotaReaderResult,
} from './quota-reader-contract.ts';
import { quotaExecutable } from './quota-executable.ts';

export async function consumeProfileReset(profile: CatalogProfile, idempotencyKey: string, creditId?: string) {
  return consumeCodexBankedReset({
    executable: (await quotaExecutable(profile)) ?? 'codex', executableArgs: profile.executable_args,
    runtime: runtimeSettingsSchema.parse({ environment_keys: profile.environment_keys,
      native_config: profile.native_config, model_provider: profile.model_provider }),
    idempotencyKey, creditId,
  });
}

export async function readQuotaProfile(
  input: CatalogProfile,
  signal?: AbortSignal,
  force = false,
): Promise<QuotaReaderResult> {
  const profile = catalogProfileSchema.parse(input);
  const runtime = runtimeSettingsSchema.parse({
    web_search: profile.web_search,
    reasoning_effort: profile.reasoning_effort,
    max_turns: profile.max_turns,
    environment_keys: profile.environment_keys,
    native_config: profile.native_config,
    model_provider: profile.model_provider,
    dsh: profile.dsh,
  });
  try {
    signal?.throwIfAborted();
    if (profile.provider === 'minimax') {
      return await readMiniMaxQuota(signal);
    }
    if (profile.provider === 'zcode') {
      return unavailableQuota('zcode', 'unsupported_provider');
    }
    if (profile.provider === 'grok') {
      return await readGrokQuota(
        {
          executable: (await quotaExecutable(profile)) ?? 'grok',
          executable_args: profile.executable_args,
          runtime,
          timeout_ms: 35000,
        },
        signal,
      );
    }
    if (profile.provider === 'antigravity') {
      return await readAntigravityQuota(
        {
          executable: (await quotaExecutable(profile)) ?? 'agy',
          executable_args: profile.executable_args,
          runtime,
          timeout_ms: 40000,
        },
        signal,
      );
    }
    if (profile.provider === 'dsh') {
      let retryAfter: number | undefined;
      const update = await readDshQuota(runtime, signal, {
        executable: profile.executable,
        executableArgs: profile.executable_args,
        force,
        onRetryAfter: (milliseconds) => {
          retryAfter = milliseconds;
        },
      });
      return quotaReaderResultSchema.parse({
        update: {
          version: 1,
          provider: 'dsh',
          observed_at: update.observed_at,
          quota: update.quota,
        },
        source: 'dsh_provider_quota',
        model_called: false,
        ...(retryAfter === undefined ? {} : { retry_after_ms: retryAfter }),
      });
    }
    return quotaReaderResultSchema.parse(
      await readNativeQuota(
        {
          provider: profile.provider,
          executable:
            (await quotaExecutable(profile)) ?? (profile.provider === 'codex' ? 'codex' : 'claude'),
          executable_args: profile.executable_args,
          runtime,
          timeout_ms: profile.provider === 'claude' ? 20000 : 15000,
        },
        signal,
      ),
    );
  } catch {
    return unavailableQuota(profile.provider, 'read_failed');
  }
}
