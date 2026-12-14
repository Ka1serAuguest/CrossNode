import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { fail } from '../../contracts/src/index.ts';
import {
  catalogProfileSchema,
  dshModels,
  readLocalModelCatalog,
  emptyModelCatalog,
  modelCatalogSchema,
} from './model-catalog.ts';
import { nativeConfigSchema } from './profile.ts';
import { dshNativeResolutionOptions, readDshNativeProfile } from './dsh-native.ts';
import {
  parseDshProviderCatalogueData,
  parseDshProviderReferenceData,
  readDshProviderReference,
  readDshProviderCatalogue,
  inspectNativeConfiguration,
} from './native-config.ts';
import { resolveAgentLocation } from '../../coordinator/src/agent-discovery.ts';
import { quotaExecutable } from './quota-executable.ts';

interface DshProfileProviders {
  providers: Record<string, unknown>;
  defaults: { provider?: string };
}

/**
 * Whether an unpinned DSH profile should import `profiles/desktop` instead of `profiles/web`
 * (callers only ask once `web` has no custom provider). Desktop wins when it selects a custom
 * route, or when `web` is absent altogether: its optional files read as an empty profile, so
 * a Desktop-only install would otherwise lose its default model and catalogue.
 */
export function preferDshDesktopProfile(
  web: DshProfileProviders,
  desktop: DshProfileProviders | undefined,
): boolean {
  const desktopDefault = desktop?.defaults.provider;
  if (!desktop || !desktopDefault || !desktop.providers[desktopDefault]) return false;
  if (desktopDefault !== 'deepseek-official') return true;
  return Object.keys(web.providers).length === 0;
}

export const agentLoadSchema = z
  .object({
    profile: catalogProfileSchema,
    include_catalog: z.boolean().default(true),
    location: z
      .string()
      .min(1)
      .max(4096)
      .regex(/^[^\x00-\x1f\x7f]+$/)
      .optional(),
  })
  .strict();
export const agentLoadResultSchema = z
  .object({
    profile: catalogProfileSchema,
    catalog: modelCatalogSchema,
    loaded: z.literal(true),
    configuration_ready: z.boolean(),
    issues: z.array(z.string().regex(/^[A-Z0-9_]{1,100}$/)).max(20),
    model_called: z.literal(false),
    registered: z.literal(false),
  })
  .strict();
export type AgentLoadResult = z.infer<typeof agentLoadResultSchema>;

const MINIMAX_CMD_WRAPPER = /^(?:mcode|\.mcode-launcher)\.cmd$/i;

function extractMinimaxLaunch(
  value: unknown,
  fallbackExecutable: string,
  fallbackArgs: string[],
): { executable: string; executable_args: string[] } | null {
  if (typeof value === 'string' && value.length > 0) {
    return { executable: value, executable_args: fallbackArgs };
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    const executable =
      typeof rec.executable === 'string' && rec.executable.length > 0
        ? rec.executable
        : fallbackExecutable;
    const rawArgs = Array.isArray(rec.executableArgs)
      ? rec.executableArgs
      : Array.isArray(rec.executable_args)
        ? rec.executable_args
        : Array.isArray(rec.args)
          ? rec.args
          : fallbackArgs;
    return {
      executable,
      executable_args: rawArgs.filter((item): item is string => typeof item === 'string'),
    };
  }
  return null;
}

/** Load connection metadata, without saving a profile, launching inference or editing native files. */
export async function loadLocalAgent(input: unknown): Promise<AgentLoadResult> {
  const args = agentLoadSchema.parse(input);
  let profile = { ...args.profile };
  const location = args.location ?? profile.executable_args[0] ?? profile.executable;
  if (!location) fail('EXECUTABLE_REQUIRED', 'Choose the Agent program or installation directory.');
  // Follow the same verified installer-managed updates used by runtime launches
  // and metadata readers so editing/reloading a removed version recovers onto
  // its current stable entry without trusting unverified paths.
  const managedLocation = await quotaExecutable({
    provider: profile.provider,
    node_id: profile.node_id,
    executable: location,
    executable_args: args.location ? [] : profile.executable_args,
  });
  let resolved =
    (managedLocation && managedLocation !== location
      ? await resolveAgentLocation(profile.provider, managedLocation)
      : null) ?? (await resolveAgentLocation(profile.provider, location));
  if (profile.provider === 'minimax') {
    if (!resolved && process.platform !== 'win32') {
      const { minimaxPosixShimForRelease } = await import('./minimax-launcher.ts');
      const recovered = await minimaxPosixShimForRelease(location);
      if (recovered) resolved = await resolveAgentLocation('minimax', recovered.shim);
    }
    const candidate = resolved?.executable ?? location;
    if (MINIMAX_CMD_WRAPPER.test(path.basename(candidate))) {
      try {
        const { resolveMinimaxLaunchExecutable } = await import('./minimax-runtime.ts');
        const unwrapped = extractMinimaxLaunch(
          await resolveMinimaxLaunchExecutable(candidate),
          candidate,
          resolved?.executable_args ?? [],
        );
        if (unwrapped && unwrapped.executable !== candidate) {
          if (unwrapped.executable_args.length > 0) {
            const scriptResolved = await resolveAgentLocation('minimax', unwrapped.executable_args[0]!);
            if (scriptResolved) {
              resolved = {
                executable: path.isAbsolute(unwrapped.executable)
                  ? unwrapped.executable
                  : scriptResolved.executable,
                executable_args: unwrapped.executable_args,
              };
            } else if (path.isAbsolute(unwrapped.executable)) {
              resolved = unwrapped;
            }
          } else {
            resolved =
              (await resolveAgentLocation('minimax', unwrapped.executable)) ??
              (path.isAbsolute(unwrapped.executable) ? unwrapped : null);
          }
        }
      } catch {}
    }
  }
  if (profile.provider === 'zcode') {
    const candidate = resolved?.executable ?? location;
    if (/\.(?:cmd|bat|cjs|js|mjs)$/i.test(candidate)) {
      try {
        const { resolveZcodeLaunchExecutable } = await import('./zcode-credentials.ts');
        const launch = await resolveZcodeLaunchExecutable(candidate, resolved?.executable_args ?? []);
        if (
          path.isAbsolute(launch.executable) &&
          launch.executableArgs.length <= 1 &&
          launch.executableArgs.every((arg) => path.isAbsolute(arg) && /\.(?:js|mjs|cjs)$/i.test(arg))
        ) {
          resolved = {
            executable: launch.executable,
            executable_args: launch.executableArgs,
          };
        }
      } catch {}
    }
  }
  if (!resolved)
    fail('AGENT_LOCATION_UNSUPPORTED', 'No supported Agent was found at this location.');
  if (
    /^(?:node|nodejs)(?:\.exe)?$/i.test(path.basename(resolved.executable)) &&
    !resolved.executable_args.length
  )
    fail('ENTRY_SCRIPT_REQUIRED', 'Choose the Agent installation directory or its startup script.');
  profile = { ...profile, ...resolved };
  const issues: string[] = [];
  let preloadedDshCatalogue:
    | Awaited<ReturnType<typeof readDshProviderCatalogue>>
    | undefined;
  if (profile.provider === 'dsh') {
    const dshOptions = dshNativeResolutionOptions(profile);
    const previous = profile.native_config?.kind === 'dsh' ? profile.native_config : undefined;
    let dshProfileData: Awaited<ReturnType<typeof readDshNativeProfile>> | undefined;
    if (previous?.provider_file) {
      const selected = await readDshProviderReference(previous, false, dshOptions);
      profile.native_config = { ...previous, provider_sha256: selected.contentHash };
      profile.environment_keys = [
        ...new Set([...profile.environment_keys, selected.provider.apiKeyEnv]),
      ];
    } else {
      const home = previous?.home ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
      const desktopPatch = !previous?.profile && !previous?.provider &&
        await fs.stat(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'))
          .then((stat) => stat.isFile(), () => false);
      let nativeProfile = previous?.profile ?? (desktopPatch ? 'desktop' : 'web');
      try {
        dshProfileData = await readDshNativeProfile(home, nativeProfile, dshOptions);
      } catch (error) {
        if (
          !previous?.profile &&
          (error as { code?: string })?.code === 'NATIVE_CONFIG_UNAVAILABLE'
        ) {
          nativeProfile = nativeProfile === 'web' ? 'desktop' : 'web';
          dshProfileData = await readDshNativeProfile(home, nativeProfile, dshOptions);
        } else {
          throw error;
        }
      }
      // DeepSeek Harness Desktop stores user-configured custom relay/OpenAI-compatible
      // providers in `profiles/desktop/cordis.patch.yml` while `profiles/web` often stays
      // on the unconfigured default. When no profile/provider was explicitly pinned yet
      // and `web` only exposes the built-in default, prefer `desktop` if it configures an
      // explicit custom provider route.
      if (!previous?.profile && !previous?.provider && nativeProfile === 'web') {
        const webHasCustom = Object.keys(dshProfileData.providers).some(
          (id) => id !== 'deepseek-official',
        );
        if (!webHasCustom) {
          const desktopData = await readDshNativeProfile(home, 'desktop', dshOptions).catch(
            () => undefined,
          );
          if (preferDshDesktopProfile(dshProfileData, desktopData)) {
            dshProfileData = desktopData!;
            nativeProfile = 'desktop';
          }
        }
      }
      const provider = previous?.provider ?? dshProfileData.defaults.provider;
      if (provider && dshProfileData.providers[provider]) {
        const native = nativeConfigSchema.parse({
          kind: 'dsh',
          home,
          profile: nativeProfile,
          provider,
        });
        if (native.kind !== 'dsh') throw new Error('Invalid DSH reference.');
        const selected = parseDshProviderReferenceData(native, dshProfileData, false);
        profile.native_config = { ...native, provider_sha256: selected.contentHash };
        profile.environment_keys = [
          ...new Set([...profile.environment_keys, selected.provider.apiKeyEnv]),
        ];
      } else if (!Object.keys(dshProfileData.providers).length && !provider) {
        profile.environment_keys = [...new Set([...profile.environment_keys, 'DEEPSEEK_API_KEY'])];
      } else {
        fail(
          'NATIVE_CONFIG_UNSUPPORTED',
          'The selected DSH authentication/provider route is not supported by this adapter.',
        );
      }
    }
    const selectedProvider =
      profile.native_config?.kind === 'dsh' ? profile.native_config.provider : 'deepseek-official';
    if (profile.native_config?.kind === 'dsh') {
      const catalog = dshProfileData
        ? parseDshProviderCatalogueData(dshProfileData)
        : await readDshProviderCatalogue(profile.native_config, dshOptions);
      preloadedDshCatalogue = catalog;
      profile.native_config = { ...profile.native_config, catalog_sha256: catalog.contentHash };
      profile.environment_keys = [
        ...new Set([
          ...profile.environment_keys,
          ...Object.values(catalog.providers).map((p) => p.apiKeyEnv),
        ]),
      ];
    }
    const identity = createHash('sha256')
      .update(JSON.stringify(resolved))
      .digest('hex')
      .slice(0, 16);
    profile.dsh = {
      home: profile.dsh?.home ?? path.join(os.homedir(), '.crossnode', 'agents', 'dsh-' + identity),
      profile: 'crossnode',
      provider: selectedProvider,
      patches: [],
    };
    profile.web_search = 'disabled';
  } else if (profile.provider === 'codex') {
    const home =
      profile.native_config?.kind === 'codex'
        ? profile.native_config.home
        : (process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'));
    if (home && (await fs.stat(home).catch(() => null))?.isDirectory()) {
      const native =
        profile.native_config?.kind === 'codex'
          ? profile.native_config
          : { kind: 'codex' as const, home };
      const inspected = await inspectNativeConfiguration('codex', native);
      profile.native_config = { ...native, config_sha256: inspected.content_hash ?? undefined };
    }
  } else if (profile.provider === 'antigravity') {
    profile.native_config = profile.native_config?.kind === 'antigravity'
      ? {...profile.native_config,app_data_dir:profile.native_config.app_data_dir ?? 'crossnode'}
      : {kind:'antigravity',app_data_dir:'crossnode'};
  } else if (profile.provider === 'minimax') {
    profile.native_config =
      profile.native_config?.kind === 'minimax'
        ? { ...profile.native_config }
        : { kind: 'minimax' };
    profile.web_search = 'disabled';
  } else if (profile.provider === 'zcode') {
    profile.native_config =
      profile.native_config?.kind === 'zcode'
        ? { ...profile.native_config }
        : { kind: 'zcode' };
    profile.web_search = 'disabled';
  } else if (profile.provider === 'grok') {
    if (profile.native_config?.kind === 'grok') {
      profile.native_config = { ...profile.native_config };
    } else {
      const { grokHomeDirectory } = await import('./grok-account.ts');
      const resolvedHome = grokHomeDirectory(null, process.env, profile.executable);
      const defaultHome = path.join(os.homedir(), '.grok');
      profile.native_config =
        path.resolve(resolvedHome) !== path.resolve(defaultHome)
          ? { kind: 'grok', grok_home: resolvedHome }
          : { kind: 'grok' };
    }
    profile.web_search = 'disabled';
  } else if (!profile.native_config) {
    const home = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
    if ((await fs.stat(home).catch(() => null))?.isDirectory())
      profile.native_config = { kind: 'claude', config_dir: home };
  }
  // No secret reads or model calls are necessary to show the DSH catalog.
  const catalog = args.include_catalog
    ? preloadedDshCatalogue
      ? dshModels({
          providers: preloadedDshCatalogue.providers,
          defaults: preloadedDshCatalogue.defaults,
        })
      : await readLocalModelCatalog(profile).catch(() =>
          emptyModelCatalog(profile.provider, 'MODEL_CATALOG_UNAVAILABLE'),
        )
    : emptyModelCatalog(profile.provider, 'MODEL_CATALOG_DEFERRED');
  if (catalog.reason && args.include_catalog) issues.push(catalog.reason);
  return agentLoadResultSchema.parse({
    profile,
    catalog,
    loaded: true,
    configuration_ready: !issues.length,
    issues,
    model_called: false,
    registered: false,
  });
}
