import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { z } from 'zod';
import { fail } from '../../contracts/src/index.ts';
import { environmentKeySchema, nativeConfigSchema } from './profile.ts';
import type { AgentProvider, NativeConfig } from './profile.ts';
import { agentEnvironment } from './runtime-settings.ts';
import {
  readDshNativeProfile,
  readDshNativeCredential,
  type DshNativeResolutionOptions,
} from './dsh-native.ts';
import type { RuntimeSettings } from './runtime-settings.ts';
import { minimaxDataDirectory } from './minimax-account.ts';
import { zcodeDataDirectory } from './zcode-account.ts';
import { grokHomeDirectory } from './grok-account.ts';
import { codexConfigBinding } from './codex-config-binding.ts';

export const nativeContentHash = (bytes: string | Buffer) =>
  'sha256:' + createHash('sha256').update(bytes).digest('hex');

const label = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\x00-\x1f\x7f]+$/);
const endpoint = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === 'https:' ||
          (url.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  }, 'Use an HTTPS provider endpoint without credentials, query parameters or fragments.');

const nativePositive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nativeTimer = z.number().positive().max(2147483647);
/** Native Messages options remain data; never translate them into another adapter's protocol. */
const dshOfficialOptionsSchema = z.object({
  apiKeyEnv: environmentKeySchema.optional(),
  baseURL: endpoint.optional(),
  thinking: z.enum(['enabled', 'disabled']).optional(),
  reasoningEffort: z.enum(['off', 'low', 'high', 'max']).optional(),
  maxTokens: nativePositive.optional(),
  defaultContextWindow: nativePositive.optional(),
  models: z.array(z.object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/),
    name: label.optional(),
    description: z.string().max(4096).optional(),
    contextWindow: nativePositive.optional(),
    maxTokens: nativePositive.optional(),
    inputModalities: z.array(z.enum(['text', 'image'])).min(1).max(2).optional(),
    imagePixelBudget: z.union([nativePositive, z.literal('low')]).optional(),
    imageMaxBytes: nativePositive.optional(),
    systemPromptUpdate: z.literal('in-history').optional(),
    toolUpdate: z.enum(['in-history', 'addition-only']).optional(),
  }).strict()).min(1).max(256),
  streamIdleTimeoutMs: nativeTimer.optional(),
  maxRequestFilesBytes: nativePositive.optional(),
  maxInlineRequestImageBytes: nativePositive.optional(),
  maxImagesPerRequest: nativePositive.optional(),
  imageOffloadByteQuantum: nativePositive.optional(),
  inlineImageOffloadByteQuantum: nativePositive.optional(),
  imageOffloadCountQuantum: nativePositive.optional(),
  filesApiTimeoutMs: nativeTimer.optional(),
  fileExpiresAfterSeconds: z.number().int().min(3600).max(2592000).optional(),
  fileRefreshMarginSeconds: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  fileQuotaCleanupBatch: z.number().int().min(1).max(1000).optional(),
  retryPolicy: z.object({
    mode: z.enum(['normal', 'always']),
    maxRetries: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    retryableCodes: z.array(z.string().max(200)).max(100).optional(),
    backoff: z.object({ initialDelayMs: nativeTimer.optional(), maxDelayMs: nativeTimer.optional(),
      jitterRatio: z.number().min(0).max(1).optional() }).strict().optional(),
  }).strict().optional(),
}).strict();

/** A data-only projection for pi-ai routes and the native DeepSeek API-key adapter. */
export const dshProviderReferenceSchema = z
  .object({
    providers: z
      .record(
        z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
        z
          .object({
            apiKeyEnv: environmentKeySchema,
            adapter: z.literal('deepseek-native').optional(),
            native_options: dshOfficialOptionsSchema.optional(),
            // Omission means the target DSH resolves its installed catalog.
            // Keep that native meaning for every route, without a vendor list.
            api: z
              .enum(['openai-completions', 'openai-responses', 'anthropic-messages'])
              .optional(),
            baseURL: endpoint,
            displayName: label.optional(),
            // Explicit non-auth routing metadata used by OpenCode Go's DSH adapter.
            headers: z
              .object({
                'x-opencode-session': z
                  .string()
                  .min(1)
                  .max(200)
                  .regex(/^[A-Za-z0-9._:-]+$/),
              })
              .strict()
              .optional(),
            models: z
              .array(
                z
                  .object({
                    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/),
                    name: label.optional(),
                    contextWindow: z.number().int().positive().max(100000000).optional(),
                    maxTokens: z.number().int().positive().max(10000000).optional(),
                    reasoningEfforts: z
                      .union([
                        z.literal(false),
                        z.record(
                          z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
                          z.string().max(40).nullable(),
                        ),
                      ])
                      .optional(),
                    input: z
                      .array(z.enum(['text', 'image']))
                      .min(1)
                      .max(2)
                      .optional(),
                  })
                  .strict(),
              )
              .min(1)
              .max(256),
          })
          .strict()
          .refine(value => Boolean(value.adapter) === Boolean(value.native_options),
            'Native options require their native adapter.')
          .refine(value => !value.adapter || (value.api === undefined && value.headers === undefined),
            'Native routes cannot override their protocol with pi-ai fields.')
          .refine(value => !value.native_options ||
            ((!value.native_options.apiKeyEnv || value.native_options.apiKeyEnv === value.apiKeyEnv) &&
             (!value.native_options.baseURL || value.native_options.baseURL === value.baseURL)),
            'Native routing metadata must match its runtime options.'),
      )
      .refine((value) => Object.keys(value).length > 0 && Object.keys(value).length <= 64),
  })
  .strict()
  .refine(value => Object.entries(value.providers).every(([name, provider]) =>
    !provider.adapter || name === 'deepseek-official'),
    'The native DeepSeek API-key adapter owns only deepseek-official.');
export type DshProviderReference = z.infer<typeof dshProviderReferenceSchema>['providers'][string];

async function existingDirectory(directory: string) {
  if (!path.isAbsolute(directory))
    fail('INVALID_CONFIG', 'The native directory must be absolute on its execution node.');
  const stat = await fs.stat(directory).catch(() => null);
  if (!stat?.isDirectory())
    fail(
      'NATIVE_CONFIG_UNAVAILABLE',
      'The selected native configuration directory is unavailable.',
    );
}

async function configurationBytes(file: string, optional = false): Promise<Buffer | null> {
  // Never inspect native credential stores, even if a user mislabels a provider reference.
  if (/^(?:auth|credentials?|secrets?)(?:\.|$)/i.test(path.basename(file)))
    fail('SCOPE_DENIED', 'Native credential files are not configuration references.');
  let handle: fs.FileHandle;
  try {
    const resolved = await fs.realpath(file);
    if (/^(?:auth|credentials?|secrets?)(?:\.|$)/i.test(path.basename(resolved)))
      fail(
        'SCOPE_DENIED',
        'Native credential files cannot be accessed through configuration links.',
      );
    handle = await fs.open(resolved, 'r');
  } catch (error) {
    if ((error as { code?: string }).code === 'SCOPE_DENIED') throw error;
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    fail('NATIVE_CONFIG_UNAVAILABLE', 'The selected native configuration file is unavailable.');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024)
      fail(
        'NATIVE_CONFIG_INVALID',
        'The native configuration must be a regular file no larger than 1 MiB.',
      );
    // The read is bounded even if another process grows the file after stat.
    const buffer = Buffer.alloc(1024 * 1024 + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const result = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    if (offset > 1024 * 1024)
      fail('NATIVE_CONFIG_INVALID', 'The native configuration exceeds its size limit.');
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export function executionHome(source: NodeJS.ProcessEnv = process.env) {
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  return source[key]
    ? { directory: source[key]!, source: key as 'USERPROFILE' | 'HOME' }
    : { directory: os.homedir(), source: 'os_homedir' as const };
}

export type NativeConfigurationInspection = {
  kind: AgentProvider | 'implicit';
  reference: string | null;
  profile: string | null;
  status: 'valid' | 'unavailable' | 'invalid' | 'unknown';
  binding_status: 'pinned' | 'unpinned' | 'changed' | 'not_applicable' | 'unknown';
  content_hash: string | null;
  reason: string | null;
  environment_keys: string[];
};

function requirePin(actual: string, expected: string | undefined, required: boolean) {
  if (!required) return;
  if (expected !== undefined && expected !== actual)
    fail(
      'NATIVE_CONFIG_CHANGED',
      'The referenced native configuration changed. Diagnose and approve a new profile revision.',
    );
  if (required && expected === undefined)
    fail(
      'NATIVE_CONFIG_UNPINNED',
      'Diagnose the native configuration and save its content hash before launching.',
    );
}

export type DshNativeProfileData = Awaited<ReturnType<typeof readDshNativeProfile>>;

export function parseDshProviderCatalogueData(data: DshNativeProfileData) {
  const parsed = dshProviderReferenceSchema.safeParse({ providers: data.providers });
  if (!parsed.success)
    fail(
      'NATIVE_CONFIG_UNSUPPORTED',
      'The DSH catalog contains unsupported routing configuration.',
    );
  return {
    providers: parsed.data.providers,
    defaults: data.defaults,
    contentHash: nativeContentHash(
      JSON.stringify({ providers: parsed.data.providers, defaults: data.defaults }),
    ),
  };
}

export function parseDshProviderReferenceData(
  native: Extract<NativeConfig, { kind: 'dsh' }>,
  data: DshNativeProfileData,
  requirePinned: boolean,
) {
  const raw = data.providers[native.provider];
  if (!raw) fail('NATIVE_PROVIDER_UNAVAILABLE', 'The selected native DSH route is unavailable.');
  const parsed = dshProviderReferenceSchema.safeParse({ providers: { [native.provider]: raw } });
  if (!parsed.success)
    fail(
      'NATIVE_CONFIG_UNSUPPORTED',
      'The selected native provider uses unsupported configuration.',
    );
  const provider = parsed.data.providers[native.provider];
  const defaults =
    data.defaults.provider === native.provider
      ? {
          model: data.defaults.model,
          reasoningEffort: data.defaults.reasoningEffort,
        }
      : {};
  const contentHash = nativeContentHash(JSON.stringify({ provider, defaults }));
  requirePin(contentHash, native.provider_sha256, requirePinned);
  if (native.catalog_sha256 && requirePinned) {
    const catalog = parseDshProviderCatalogueData(data);
    requirePin(catalog.contentHash, native.catalog_sha256, true);
  }
  return { provider, contentHash, defaults };
}

export async function readDshProviderReference(
  native: Extract<NativeConfig, { kind: 'dsh' }>,
  requirePinned = true,
  dshOptions?: DshNativeResolutionOptions,
) {
  nativeConfigSchema.parse(native);
  if (native.home) {
    const data = await readDshNativeProfile(native.home, native.profile, dshOptions);
    return parseDshProviderReferenceData(native, data, requirePinned);
  }
  if (!native.provider_file || !path.isAbsolute(native.provider_file))
    fail('INVALID_CONFIG', 'The provider reference must be absolute on its execution node.');
  const bytes = (await configurationBytes(native.provider_file))!;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('NATIVE_CONFIG_INVALID', 'DSH provider references must contain data-only JSON.');
  }
  const result = dshProviderReferenceSchema.safeParse(parsed);
  if (!result.success)
    fail(
      'NATIVE_CONFIG_UNSUPPORTED',
      'This DSH provider document contains unsupported fields. Inline secrets, headers, plugins and credential stores are not imported.',
    );
  const provider = result.data.providers[native.provider];
  if (!provider)
    fail(
      'NATIVE_PROVIDER_UNAVAILABLE',
      'The selected provider route is absent from the referenced document.',
    );
  const contentHash = nativeContentHash(bytes);
  requirePin(contentHash, native.provider_sha256, requirePinned);
  if (native.catalog_sha256 && requirePinned) requirePin(contentHash, native.catalog_sha256, true);
  return { provider, contentHash, defaults: {} as { model?: string; reasoningEffort?: string } };
}

/** All configured routes as data; credentials and executable plugins are excluded. */
export async function readDshProviderCatalogue(
  native: Extract<NativeConfig, { kind: 'dsh' }>,
  dshOptions?: DshNativeResolutionOptions,
) {
  nativeConfigSchema.parse(native);
  if (native.home) {
    const data = await readDshNativeProfile(native.home, native.profile, dshOptions);
    return parseDshProviderCatalogueData(data);
  }
  const bytes = (await configurationBytes(native.provider_file!))!;
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('NATIVE_CONFIG_INVALID', 'Invalid DSH catalog JSON.');
  }
  const parsed = dshProviderReferenceSchema.safeParse(raw);
  if (!parsed.success)
    fail(
      'NATIVE_CONFIG_UNSUPPORTED',
      'The DSH catalog contains unsupported routing configuration.',
    );
  return {
    providers: parsed.data.providers,
    defaults: {} as { provider?: string; model?: string; reasoningEffort?: string },
    contentHash: nativeContentHash(bytes),
  };
}

/** Switching a model route requires the complete catalog pinned by an Owner load. */
export async function resolveDshRuntimeReference(
  native: Extract<NativeConfig, { kind: 'dsh' }>,
  route?: string,
  dshOptions?: DshNativeResolutionOptions,
) {
  nativeConfigSchema.parse(native);
  if (native.home) {
    const data = await readDshNativeProfile(native.home, native.profile, dshOptions);
    parseDshProviderReferenceData(native, data, true);
    if (!route || route === native.provider) return native;
    if (!native.catalog_sha256)
      fail('NATIVE_CONFIG_UNPINNED', 'Reload this Agent before selecting another model route.');
    const catalog = parseDshProviderCatalogueData(data);
    requirePin(catalog.contentHash, native.catalog_sha256, true);
    if (!Object.hasOwn(catalog.providers, route))
      fail('NATIVE_PROVIDER_UNAVAILABLE', 'The chosen model route is not in the pinned catalog.');
    const changed = { ...native, provider: route, provider_sha256: undefined };
    const selected = parseDshProviderReferenceData(changed, data, false);
    return { ...changed, provider_sha256: selected.contentHash };
  }
  await readDshProviderReference(native, true, dshOptions);
  if (!route || route === native.provider) return native;
  if (!native.catalog_sha256)
    fail('NATIVE_CONFIG_UNPINNED', 'Reload this Agent before selecting another model route.');
  const catalog = await readDshProviderCatalogue(native, dshOptions);
  requirePin(catalog.contentHash, native.catalog_sha256, true);
  if (!Object.hasOwn(catalog.providers, route))
    fail('NATIVE_PROVIDER_UNAVAILABLE', 'The chosen model route is not in the pinned catalog.');
  const changed = { ...native, provider: route, provider_sha256: undefined };
  const selected = await readDshProviderReference(changed, false, dshOptions);
  return { ...changed, provider_sha256: selected.contentHash };
}

/** Only non-secret configuration is hashed; auth.json and other credential stores are never read. */
export async function inspectNativeConfiguration(
  provider: AgentProvider,
  native: NativeConfig | undefined,
  source: NodeJS.ProcessEnv = process.env,
  requirePinned = false,
  dshOptions?: DshNativeResolutionOptions,
): Promise<NativeConfigurationInspection> {
  const base: NativeConfigurationInspection = {
    kind: native?.kind ?? 'implicit',
    reference: null,
    profile: null,
    status: 'unknown',
    binding_status: 'unknown',
    content_hash: null,
    reason: null,
    environment_keys: [],
  };
  if (!native) return { ...base, reason: 'IMPLICIT_NATIVE_CONFIGURATION_NOT_INSPECTED' };
  nativeConfigSchema.parse(native);
  if (native.kind !== provider)
    fail('INVALID_CONFIG', 'Native configuration and Agent product do not match.');
  if (native.kind === 'claude') {
    await existingDirectory(native.config_dir);
    return {
      ...base,
      reference: native.config_dir,
      status: 'valid',
      binding_status: 'not_applicable',
      // This inspection checks the selected directory only. Actual settings
      // sources depend on the native/restricted launch mode, not this reference.
      reason: 'NATIVE_CONFIG_DIRECTORY_REFERENCE',
    };
  }
  if (native.kind === 'antigravity') {
    const directory = native.gemini_dir ?? path.join(executionHome(source).directory, '.gemini');
    await existingDirectory(directory);
    return {...base, reference: directory, profile: native.app_data_dir ?? 'crossnode',
      status: 'valid', binding_status: 'not_applicable', reason: 'NATIVE_CONFIG_DIRECTORY_REFERENCE'};
  }
  if (native.kind === 'minimax') {
    if (native.data_dir) await existingDirectory(native.data_dir);
    const directory = minimaxDataDirectory(native, source);
    return {
      ...base,
      reference: directory,
      profile: native.profile ?? null,
      status: 'valid',
      binding_status: 'not_applicable',
      reason: 'NATIVE_CONFIG_DIRECTORY_REFERENCE',
    };
  }
  if (native.kind === 'zcode') {
    if (native.data_dir) await existingDirectory(native.data_dir);
    const directory = zcodeDataDirectory(native, source);
    return {
      ...base,
      reference: directory,
      profile: native.profile ?? null,
      status: 'valid',
      binding_status: 'not_applicable',
      reason: 'NATIVE_CONFIG_DIRECTORY_REFERENCE',
    };
  }
  if (native.kind === 'grok') {
    if (native.grok_home) await existingDirectory(native.grok_home);
    const directory = grokHomeDirectory(native, source);
    return {
      ...base,
      reference: directory,
      profile: null,
      status: 'valid',
      binding_status: 'not_applicable',
      reason: 'NATIVE_CONFIG_DIRECTORY_REFERENCE',
    };
  }
  if (native.kind === 'dsh') {
    const { provider: selected, contentHash } = await readDshProviderReference(
      native,
      requirePinned,
      dshOptions,
    );
    return {
      ...base,
      reference: native.provider_file ?? native.home!,
      profile: native.provider,
      status: 'valid',
      content_hash: contentHash,
      binding_status: native.provider_sha256
        ? native.provider_sha256 === contentHash
          ? 'pinned'
          : 'changed'
        : 'unpinned',
      reason:
        native.provider_sha256 && native.provider_sha256 !== contentHash
          ? 'NATIVE_CONFIG_CHANGED'
          : null,
      environment_keys: [selected.apiKeyEnv],
    };
  }
  const home = native.home ?? path.join(executionHome(source).directory, '.codex');
  await existingDirectory(home);
  const config = await configurationBytes(path.join(home, 'config.toml'), true);
  const selected = native.profile
    ? await configurationBytes(path.join(home, native.profile + '.config.toml'))
    : null;
  // Codex >=0.134 uses a named <profile>.config.toml layered over config.toml.
  // No fallback to older [profiles] syntax: silently pinning the wrong input is unsafe.
  const binding = codexConfigBinding(config, native.profile, selected, native.config_sha256);
  let matches = binding.matches;
  // A v1/v2 digest cannot reveal its package version after a restart. Remember
  // just that number outside CODEX_HOME. The cache is an untrusted hint: only
  // a complete reconstruction of the pinned digest can authorize a launch.
  const legacy = binding.legacyStore;
  if (legacy && native.config_sha256 && source.LOCALAPPDATA && path.isAbsolute(source.LOCALAPPDATA)) {
    const dir = path.join(source.LOCALAPPDATA, 'Crossnode', 'cache', 'codex-store-versions');
    const file = path.join(dir, native.config_sha256.slice(7) + '.txt');
    if (!matches) {
      const hint = await configurationBytes(file, true).catch(() => null);
      if (hint) matches = legacy.matchesVersion(hint.toString('utf8'));
    } else if (requirePinned && legacy.previousVersion) {
      const version = legacy.previousVersion;
      await fs.access(file).catch(async () => {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(file, version, { flag: 'wx' });
      }).catch(() => undefined);
    }
  }
  if (!matches && native.config_sha256 && binding.matchesPriorBase) {
    const backup = await configurationBytes(path.join(home, 'config.toml.bak'), true).catch(() => null);
    if (backup) matches = binding.matchesPriorBase(backup);
  }
  const { contentHash } = binding;
  if (!matches) requirePin(contentHash, native.config_sha256, requirePinned);
  return {
    ...base,
    reference: home,
    profile: native.profile ?? null,
    status: 'valid',
    content_hash: contentHash,
    binding_status: !native.config_sha256 ? 'unpinned' : matches ? 'pinned' : 'changed',
    reason: native.config_sha256 && !matches ? 'NATIVE_CONFIG_CHANGED' : null,
  };
}

/** Validates references immediately before spawn, without editing native configuration. */
export async function nativeAgentEnvironment(
  provider: AgentProvider,
  runtime: RuntimeSettings,
  source: NodeJS.ProcessEnv = process.env,
  dshOptions?: DshNativeResolutionOptions,
) {
  let native = runtime.native_config;
  let resolvedSource = source;
  let keys = runtime.environment_keys;
  let requiredDshKey: string | undefined;
  if (native?.kind === 'dsh') {
    if (provider !== 'dsh')
      fail('INVALID_CONFIG', 'Native configuration and Agent product do not match.');
    nativeConfigSchema.parse(native);
    let selected: Awaited<ReturnType<typeof readDshProviderReference>>;
    let routeKeys: Set<string> | undefined;
    if (native.home) {
      const data = await readDshNativeProfile(native.home, native.profile, dshOptions);
      selected = parseDshProviderReferenceData(native, data, true);
      const catalog = native.catalog_sha256 ? parseDshProviderCatalogueData(data) : undefined;
      if (runtime.model_provider && runtime.model_provider !== native.provider) {
        if (!native.catalog_sha256 || !catalog)
          fail('NATIVE_CONFIG_UNPINNED', 'Reload this Agent before selecting another model route.');
        requirePin(catalog.contentHash, native.catalog_sha256, true);
        if (!Object.hasOwn(catalog.providers, runtime.model_provider))
          fail('NATIVE_PROVIDER_UNAVAILABLE', 'The chosen model route is not in the pinned catalog.');
        const changed = { ...native, provider: runtime.model_provider, provider_sha256: undefined };
        selected = parseDshProviderReferenceData(changed, data, false);
        native = { ...changed, provider_sha256: selected.contentHash };
      }
      if (catalog) routeKeys = new Set(Object.values(catalog.providers).map((p) => p.apiKeyEnv));
    } else {
      native = await resolveDshRuntimeReference(native, runtime.model_provider, dshOptions);
      selected = await readDshProviderReference(native, true, dshOptions);
      if (native.catalog_sha256) {
        const catalog = await readDshProviderCatalogue(native, dshOptions);
        routeKeys = new Set(Object.values(catalog.providers).map((p) => p.apiKeyEnv));
      }
    }
    const name = selected.provider.apiKeyEnv;
    requiredDshKey = name;
    if (!runtime.environment_keys.includes(name))
      fail('ENVIRONMENT_UNAVAILABLE', 'The native DSH credential reference was not selected.');
    if (routeKeys) {
      keys = keys.filter((key) => !routeKeys.has(key) || key === name);
    }
    if (selected.provider.adapter === 'deepseek-native' && native.home) {
      // DSH's local credential service resolves the managed reference before
      // inherited process values. Match that account choice for calls and quota.
      const stored = await readDshNativeCredential(native.home, name, true);
      if (stored !== undefined) resolvedSource = { ...source, [name]: stored };
      else if (!source[name]) fail('ENVIRONMENT_UNAVAILABLE', 'The selected DSH credential is unavailable. Configure it in DSH.');
    } else if (!source[name] && native.home)
      resolvedSource = {
        ...source,
        [name]: await readDshNativeCredential(native.home, name),
      };
  }
  const environment = agentEnvironment(keys, resolvedSource);
  if (native?.kind === 'dsh') {
    if (!requiredDshKey || !runtime.environment_keys.includes(requiredDshKey) || !environment[requiredDshKey])
      fail(
        'ENVIRONMENT_UNAVAILABLE',
        'The native provider credential reference must be explicitly selected and available on the Agent node.',
      );
    return environment;
  }
  const inspected = await inspectNativeConfiguration(provider, native, source, true, dshOptions);
  if (native?.kind === 'codex') environment.CODEX_HOME = inspected.reference!;
  if (native?.kind === 'claude') environment.CLAUDE_CONFIG_DIR = native.config_dir;
  if (provider === 'minimax') {
    if (native?.kind === 'minimax' && native.data_dir) environment.MINIMAX_DATA_DIR = native.data_dir;
    environment.MCODE_DISABLE_TELEMETRY = '1';
    environment.DO_NOT_TRACK = '1';
  }
  if (provider === 'zcode') {
    if (native?.kind === 'zcode' && native.data_dir) environment.ZCODE_DATA_BASE_DIR = native.data_dir;
  }
  if (provider === 'grok') {
    if (native?.kind === 'grok' && native.grok_home) environment.GROK_HOME = native.grok_home;
  }
  for (const name of inspected.environment_keys)
    if (!runtime.environment_keys.includes(name) || !environment[name])
      fail(
        'ENVIRONMENT_UNAVAILABLE',
        'The native provider credential reference must be explicitly selected and available on the Agent node.',
      );
  return environment;
}

export function nativeCodexArguments(native?: NativeConfig) {
  if (!native) return [];
  nativeConfigSchema.parse(native);
  if (native.kind !== 'codex')
    fail('INVALID_CONFIG', 'Only a Codex native reference can select its profile.');
  return native.profile ? ['--profile', native.profile] : [];
}

export function supportsNamedCodexConfiguration(version: string | null) {
  const match = version?.match(/^(\d+)\.(\d+)\.(\d+)/);
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 134);
}

/** Older profile-table semantics must not silently load a different provider than the pinned overlay. */
export async function assertNamedCodexConfigurationSupport(
  executable: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
) {
  const supported = await new Promise<boolean>((resolve) => {
    execFile(
      executable,
      [...args, '--version'],
      {
        env: environment,
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 16384,
        encoding: 'utf8',
      },
      (error, stdout) => {
        const version =
          stdout?.match(/\b\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][A-Za-z0-9.-]{1,60})?\b/)?.[0] ?? null;
        resolve(!error && supportsNamedCodexConfiguration(version));
      },
    );
  });
  if (!supported)
    fail(
      'NATIVE_PROFILE_UNSUPPORTED',
      'Named configuration files require a verified Codex version supporting the current native profile format.',
    );
}
