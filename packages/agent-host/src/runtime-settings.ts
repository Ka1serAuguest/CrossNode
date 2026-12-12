import { z } from 'zod';
import path from 'node:path';
import { fail } from '../../contracts/src/index.ts';
import { agentProfileSchema, antigravitySubagentPolicySchema, nativeConfigSchema } from './profile.ts';
import type { AgentProfile } from './profile.ts';
import { swarmRuntimeControlsSchema } from './swarm-controls.ts';
import { autoCompactOptionSchema } from './inference-options.ts';

/** Only these settings are compiled into an Agent launch; no arbitrary native flags. */
export const runtimeSettingsSchema = z
  .object({
    web_search: z.enum(['disabled', 'cached', 'live']).default('disabled'),
    reasoning_effort: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,40}$/)
      .optional(),
    subagent_policy: antigravitySubagentPolicySchema.optional(),
    auto_compact: autoCompactOptionSchema.optional(),
    max_turns: z.number().int().min(1).max(1000).optional(),
    environment_keys: z.array(z.string()).max(64).default([]),
    native_config: nativeConfigSchema.optional(),
    model_provider: agentProfileSchema.shape.model_provider,
    dsh: z
      .object({
        home: z.string().min(1),
        profile: z.literal('crossnode'),
        provider: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
        patches: z.array(z.string()).max(0).default([]),
      })
      .strict()
      .optional(),
    swarm: swarmRuntimeControlsSchema.optional(),
  })
  .strict();
export type RuntimeSettings = z.infer<typeof runtimeSettingsSchema>;

export function runtimeSettings(profile: AgentProfile): RuntimeSettings {
  const { web_search, reasoning_effort, max_turns, environment_keys, dsh, native_config } = profile;
  return runtimeSettingsSchema.parse({
    web_search,
    reasoning_effort,
    max_turns,
    environment_keys,
    dsh,
    // Omit absent new fields: legacy runtime hashes include their exact original key set.
    ...(native_config === undefined ? {} : { native_config }),
    ...(profile.model_provider === undefined ? {} : { model_provider: profile.model_provider }),
    ...(profile.subagent_policy === undefined ? {} : { subagent_policy: profile.subagent_policy }),
  });
}

/**
 * Strip session-only runtime controls (`swarm`, `auto_compact`) before validating a frozen
 * session snapshot against strict `catalogProfileSchema` / `agentProfileSchema`.
 */
export function catalogProfileRuntimeFields(runtime: unknown): Record<string, unknown> {
  if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) return {};
  const {
    swarm: _swarm,
    auto_compact: _autoCompact,
    ...profileRuntime
  } = runtime as Record<string, unknown>;
  return profileRuntime;
}

/** Credential names are references on the runtime node, never values sent between nodes. */
/** Keep Node-based CLIs on the same selected runtime without editing the user's shell profile. */
export function nodeChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  executable = process.execPath,
  platform: NodeJS.Platform = process.platform,
) {
  const environment = { ...source };
  if (platform !== 'win32') {
    const directory = path.posix.dirname(executable);
    const parts = (environment.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':');
    environment.PATH = [directory, ...parts.filter((p) => p !== directory)].join(':');
  }
  return environment;
}
export function agentEnvironment(keys: string[], source: NodeJS.ProcessEnv = process.env) {
  // Reuse the profile parser's reserved-name restrictions even at a standalone runner boundary.
  agentProfileSchema.parse({
    id: 'environment-check',
    name: 'Environment check',
    node_id: 'local',
    provider: 'claude',
    environment_keys: keys,
  });
  const environment: NodeJS.ProcessEnv = {};
  const safe = new Set([
    'PATH',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'TZ',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'USER',
    'LOGNAME',
    'HOMEDRIVE',
    'HOMEPATH',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
    'COMMONPROGRAMFILES',
    'PROGRAMDATA',
  ]);
  for (const [name, value] of Object.entries(source))
    if (safe.has(name.toUpperCase()) && value !== undefined) environment[name] = value;
  for (const name of keys) {
    if (source[name] === undefined)
      fail(
        'ENVIRONMENT_UNAVAILABLE',
        'A selected environment reference is unavailable on the Agent runtime node.',
      );
    environment[name] = source[name];
  }
  return nodeChildEnvironment(environment);
}
