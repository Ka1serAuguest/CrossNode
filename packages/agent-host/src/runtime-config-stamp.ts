import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { executionHome } from './native-config.ts';
import type { RuntimeSettings } from './runtime-settings.ts';
import { codexConfigurationScopeSnapshot } from './codex-config-scope.ts';
import { minimaxDataDirectory } from './minimax-account.ts';
import { zcodeDataDirectory } from './zcode-account.ts';
import { zcodeV2Dir, resolveZcodeBuiltinConfigPath } from './zcode-credentials.ts';
import { grokHomeDirectory } from './grok-account.ts';

type RuntimeConfigurationInput = {
  provider: 'codex' | 'claude' | 'dsh' | 'antigravity' | 'minimax' | 'zcode' | 'grok';
  executable: string;
  executable_args?: string[];
  model?: string;
  native_controls?: {permission_mode?: string};
  native_cwd?: string;
  runtime?: RuntimeSettings;
};

/** The same project/managed/environment boundary applies to ordinary reuse,
 * inference changes, maintenance reads and prewarm claims. Only file metadata
 * and a digest of the explicitly selected environment remain in memory. */
export async function claudeConfigurationScopeSnapshot(input: RuntimeConfigurationInput): Promise<{
  stamp: string;
  hasProjectSettings: boolean;
}> {
  const files = new Set<string>();
  const projectFiles = new Set<string>();
  if (input.native_controls && input.native_controls.permission_mode !== 'crossnode_read_only' && input.native_cwd) {
    const native = input.runtime?.native_config;
    const userDirectory = path.resolve(native?.kind === 'claude' ? native.config_dir : path.join(executionHome().directory, '.claude'));
    let directory = path.resolve(input.native_cwd);
    for (;;) {
      const settingsDirectory = path.join(directory, '.claude');
      for (const name of ['settings.json', 'settings.local.json']) {
        const file = path.join(settingsDirectory, name);
        files.add(file);
        if (settingsDirectory !== userDirectory) projectFiles.add(file);
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  const managed = process.platform === 'win32'
    ? path.join(process.env.PROGRAMFILES ?? 'C:\\Program Files', 'ClaudeCode')
    : process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';
  files.add(path.join(managed, 'managed-settings.json'));
  const parts = path.join(managed, 'managed-settings.d');
  files.add(parts);
  try {
    for (const name of await fs.readdir(parts)) if (name.endsWith('.json')) files.add(path.join(parts, name));
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const metadata = await configurationMetadata(files);
  // The native compact window is a launch flag, so a changed threshold needs a cold resume.
  const compact = input.runtime?.auto_compact;
  const compactTokens = compact?.mode === 'window' && (compact.window_tokens ?? 0) >= 100000
    ? compact.window_tokens : undefined;
  const environment = [...(input.runtime?.environment_keys ?? [])].sort().map(key => [key, process.env[key] ?? null]);
  return {
    stamp: createHash('sha256').update(JSON.stringify({ metadata, environment, compactTokens })).digest('hex'),
    hasProjectSettings: metadata.some(item => projectFiles.has(item[0]) && item[1] !== 'missing'),
  };
}

async function configurationMetadata(
  files: Set<string>,
  options: { omitCtime?: ReadonlySet<string> } = {},
): Promise<string[][]> {
  return Promise.all([...files].sort().map(async filename => {
    try {
      const link = await fs.lstat(filename, { bigint: true });
      const stat = link.isSymbolicLink() ? await fs.stat(filename, { bigint: true }) : link;
      const fields = options.omitCtime?.has(filename)
        ? [filename, link.ino, link.mtimeNs, stat.ino, stat.size, stat.mtimeNs]
        : [filename, link.ino, link.mtimeNs, link.ctimeNs, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
      return fields.map(String);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [filename, 'missing'];
      throw new Error('Native runtime configuration metadata is unavailable.');
    }
  }));
}

/** Metadata only. No credentials or native session/history contents are read or emitted. */
export async function runtimeConfigurationStamp(input: RuntimeConfigurationInput): Promise<string> {
  return (await runtimeConfigurationSnapshot(input)).stamp;
}

/** Claude may refresh credentials while initializing. All other metadata must
 * remain unchanged before that one initialization boundary can be rebased. */
export async function runtimeConfigurationSnapshot(input: RuntimeConfigurationInput): Promise<{
  stamp: string;
  startupInvariantStamp: string;
  inferenceInvariantStamp: string;
  claudeScope?: { stamp: string; hasProjectSettings: boolean };
}> {
  const files = new Set<string>();
  const omitCtime = new Set<string>();
  let claudeCredentials: string | undefined;
  if (path.isAbsolute(input.executable)) files.add(input.executable);
  for (const arg of input.executable_args ?? []) if (path.isAbsolute(arg)) files.add(arg);
  const native = input.runtime?.native_config;
  const home = executionHome().directory;
  if (input.provider === 'codex') {
    // User/profile/auth/project/system candidates share the same scope used by
    // resident configuration and model reads. Managed non-file sources are
    // additionally compared through the app-server's public read interfaces.
  } else if (input.provider === 'claude') {
    const directory = native?.kind === 'claude' ? native.config_dir : path.join(home, '.claude');
    claudeCredentials = path.join(directory, '.credentials.json');
    for (const name of ['settings.json', 'settings.local.json', '.credentials.json'])
      files.add(path.join(directory, name));
  } else if (input.provider === 'antigravity') {
    const directory = native?.kind === 'antigravity' && native.gemini_dir ? native.gemini_dir : path.join(home, '.gemini');
    const application = native?.kind === 'antigravity' ? native.app_data_dir ?? 'crossnode' : 'crossnode';
    files.add(path.join(directory, application, 'settings.json'));
  } else if (input.provider === 'minimax') {
    const directory = minimaxDataDirectory(native?.kind === 'minimax' ? native : { kind: 'minimax' }, process.env);
    files.add(path.join(directory, 'config.yaml'));
    if (path.isAbsolute(input.executable) && /\.(?:cmd|bat)$/i.test(input.executable)) {
      files.add(path.join(path.dirname(input.executable), 'current'));
    }
  } else if (input.provider === 'grok') {
    const directory = grokHomeDirectory(
      native?.kind === 'grok' ? native : { kind: 'grok' },
      process.env,
      input.executable,
    );
    // Every `grok` invocation locks/re-permissions auth.json, bumping ctimeNs without modifying
    // the credential (matching localAccountCredentialStamp in agent-account.ts). Real logins,
    // logouts, or rewrites still move mtimeNs, size, ino, or ENOENT state.
    for (const name of ['config.toml', 'auth.json']) {
      const file = path.join(directory, name);
      files.add(file);
      if (name === 'auth.json') omitCtime.add(file);
    }
  } else if (input.provider === 'zcode') {
    const dataDir = native?.kind === 'zcode' ? native.data_dir : undefined;
    const v2 = zcodeV2Dir(process.env, dataDir);
    const builtin = await resolveZcodeBuiltinConfigPath(input.executable,dataDir,process.env);
    if (builtin) files.add(builtin);
    for (const name of ['provider_config.json', 'credentials.json'])
      files.add(path.join(v2, name));
    if (process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE && path.isAbsolute(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE))
      files.add(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
    if (process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE && path.isAbsolute(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE))
      files.add(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE);
  } else if (native?.kind === 'dsh') {
    if (native.provider_file) files.add(native.provider_file);
    if (native.home) {
      const profile = path.join(native.home, 'profiles', native.profile ?? 'web');
      for (const name of ['cordis.yml', 'cordis.patch.yml']) files.add(path.join(profile, name));
      files.add(path.join(native.home, '.credentials.yaml'));
    }
  }
  const [metadata, claudeScope, codexScope] = await Promise.all([
    configurationMetadata(files, { omitCtime }),
    input.provider === 'claude' ? claudeConfigurationScopeSnapshot(input) : undefined,
    input.provider === 'codex' ? codexConfigurationScopeSnapshot(input) : undefined,
  ]);
  const zcodeEnv = input.provider === 'zcode'
    ? {
        ZCODE_DATA_BASE_DIR: zcodeDataDirectory(native?.kind === 'zcode' ? native : { kind: 'zcode' }, process.env),
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? null,
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? null,
      }
    : undefined;
  const minimaxScope = input.provider === 'minimax'
    ? {
        data_dir: minimaxDataDirectory(native?.kind === 'minimax' ? native : { kind: 'minimax' }, process.env),
        profile: native?.kind === 'minimax' ? (native.profile ?? null) : null,
        api_key_sha256:
          input.runtime?.environment_keys?.includes('MINIMAX_API_KEY') && process.env.MINIMAX_API_KEY
            ? createHash('sha256').update(process.env.MINIMAX_API_KEY).digest('hex')
            : null,
      }
    : undefined;
  const grokScope = input.provider === 'grok'
    ? {
        grok_home: grokHomeDirectory(
          native?.kind === 'grok' ? native : { kind: 'grok' },
          process.env,
          input.executable,
        ),
        permission_mode: input.native_controls?.permission_mode ?? 'default',
        unattended: Boolean(input.runtime?.swarm?.unattended),
        api_key_sha256:
          input.runtime?.environment_keys?.includes('XAI_API_KEY') && process.env.XAI_API_KEY
            ? createHash('sha256').update(process.env.XAI_API_KEY).digest('hex')
            : null,
      }
    : undefined;
  const stamp = (metadata: string[][], inferenceInvariant = false) => createHash('sha256')
    .update(
      JSON.stringify({
        provider: input.provider,
        executable: input.executable,
        executable_args: input.executable_args ?? [],
        model: inferenceInvariant && input.provider !== 'dsh' ? undefined : input.model,
        // Ordinary native modes change per turn. Only changing the loaded
        // native/compatibility tool surface requires a process replacement.
        native_tool_surface: !!input.native_controls && input.native_controls.permission_mode !== 'crossnode_read_only',
        native_cwd: input.native_cwd,
        runtime: inferenceInvariant && input.runtime
          ? {
              ...input.runtime,
              reasoning_effort: input.provider === 'dsh' ? input.runtime.reasoning_effort : undefined,
              // Codex hard-disables features.multi_agent at startup when policy === 'off',
              // so crossing off <-> non-off replaces the resident app-server while balanced <-> aggressive stays in-place.
              subagent_policy:
                input.provider === 'codex'
                  ? (input.runtime.subagent_policy === 'off' ? 'off' : 'enabled')
                  : undefined,
              auto_compact: undefined,
            }
          : input.runtime,
        metadata,
        claude_scope: claudeScope?.stamp,
        codex_scope: codexScope?.stamp,
        ...(zcodeEnv ? { zcode_env: zcodeEnv } : {}),
        ...(minimaxScope ? { minimax_scope: minimaxScope } : {}),
        ...(grokScope ? { grok_scope: grokScope } : {}),
        ...(input.provider === 'antigravity' ? { antigravity_mcp_always_load: 4 } : {}),
      }),
    )
    .digest('hex');
  const full = stamp(metadata);
  return {
    stamp: full,
    ...(claudeScope ? { claudeScope } : {}),
    inferenceInvariantStamp: ['claude', 'codex', 'antigravity', 'dsh', 'minimax', 'zcode', 'grok'].includes(input.provider)
      ? stamp(metadata, true)
      : full,
    startupInvariantStamp: claudeCredentials
      ? stamp(metadata.filter(item => item[0] !== claudeCredentials))
      : full,
  };
}
