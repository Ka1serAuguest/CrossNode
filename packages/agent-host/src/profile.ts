import { z } from 'zod';
import { id } from '../../contracts/src/index.ts';
import { modelIdentifierSchema } from '../../contracts/src/model-identifier.ts';

export const agentProviderSchema = z.enum(['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok']);
export type AgentProvider = z.infer<typeof agentProviderSchema>;
export const subagentPolicySchema = z.enum(['off', 'balanced', 'aggressive']);
export type SubagentPolicy = z.infer<typeof subagentPolicySchema>;
export const defaultAntigravityAppDataDir = 'crossnode';
export const antigravitySubagentPolicySchema = subagentPolicySchema;
export type AntigravitySubagentPolicy = SubagentPolicy;

const cleanText = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[^\x00-\x1f\x7f]+$/);
const isAbsolutePath = (value: string) =>
  value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
const absolutePath = cleanText.refine(isAbsolutePath, 'Use an absolute path on the Agent node.');
const executableSchema = cleanText.refine(
  (value) => isAbsolutePath(value) || /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value),
  'Use an executable path or a bare command name, not a shell command or flags.',
);
const modelSchema = modelIdentifierSchema;
const effortSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/);

// References are resolved on the chosen node. Values never enter profile storage.
export const environmentKeySchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
  .refine((value) => {
    const key = value.toUpperCase();
    return (
      !/^(LD_|DYLD_|CROSSNODE_)/.test(key) &&
      !new Set([
        'NODE_OPTIONS',
        'NODE_PATH',
        'PYTHONPATH',
        'PYTHONSTARTUP',
        'DSH_HOME',
        'CODEX_HOME',
        'CLAUDE_CONFIG_DIR',
        'GROK_HOME',
        'HOME',
        'USERPROFILE',
        'HOMEDRIVE',
        'HOMEPATH',
        'APPDATA',
        'LOCALAPPDATA',
        'XDG_CONFIG_HOME',
        'XDG_DATA_HOME',
        'XDG_CACHE_HOME',
        'PATH',
        'PATHEXT',
        'COMSPEC',
        'SHELL',
        'BASH_ENV',
        'ENV',
      ]).has(key)
    );
  }, 'Runtime injection and isolation-control environment variables cannot be profile references.');

const configurationName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const configurationHash = z.string().regex(/^sha256:[a-f0-9]{64}$/);
/** References only. Native credentials remain owned by the selected Agent runtime user. */
export const nativeConfigSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('codex'),
      home: absolutePath.optional(),
      profile: configurationName.optional(),
      config_sha256: configurationHash.optional(),
    })
    .strict()
    .refine((value) => value.home !== undefined || value.profile !== undefined, {
      message: 'Select a Codex home or native profile explicitly.',
    }),
  z.object({ kind: z.literal('claude'), config_dir: absolutePath }).strict(),
  z.object({
    kind: z.literal('antigravity'),
    gemini_dir: absolutePath.optional(),
    // Native CLI accepts an app namespace, not an absolute filesystem path.
    app_data_dir: configurationName.optional(),
  }).strict(),
  z.object({
    kind: z.literal('minimax'),
    data_dir: absolutePath.optional(),
    profile: configurationName.optional(),
  }).strict(),
  z.object({
    kind: z.literal('zcode'),
    data_dir: absolutePath.optional(),
    profile: configurationName.optional(),
  }).strict(),
  z.object({
    kind: z.literal('grok'),
    grok_home: absolutePath.optional(),
  }).strict(),
  z
    .object({
      kind: z.literal('dsh'),
      provider_file: absolutePath.refine((value) => /\.json$/i.test(value)).optional(),
      home: absolutePath.optional(),
      profile: configurationName.optional(),
      provider: configurationName,
      provider_sha256: configurationHash.optional(),
      catalog_sha256: configurationHash.optional(),
    })
    .strict()
    .refine((value) => Boolean(value.provider_file) !== Boolean(value.home), {
      message: 'Select either a provider JSON file or a native DSH home.',
    })
    .refine((value) => !value.profile || Boolean(value.home), {
      message: 'A native DSH profile requires its home directory.',
    }),
]);
export type NativeConfig = z.infer<typeof nativeConfigSchema>;

export const agentProfileSchema = z
  .object({
    id,
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[^\x00-\x1f\x7f]+$/),
    node_id: id,
    provider: agentProviderSchema,
    executable: executableSchema.optional(),
    // Only Node-based CLI wrappers are supported; arbitrary argv can override tool isolation.
    executable_args: z
      .array(absolutePath.refine((value) => /\.(?:js|mjs|cjs)$/i.test(value)))
      .max(1)
      .default([]),
    model: modelSchema.optional(),
    model_provider: configurationName.optional(),
    reasoning_effort: effortSchema.optional(),
    subagent_policy: antigravitySubagentPolicySchema.optional(),
    web_search: z.enum(['disabled', 'cached', 'live']).default('disabled'),
    max_turns: z.number().int().min(1).max(1000).optional(),
    environment_keys: z
      .array(environmentKeySchema)
      .max(64)
      .refine(
        (keys) => new Set(keys.map((key) => key.toUpperCase())).size === keys.length,
        'Environment references must be unique, including on case-insensitive nodes.',
      )
      .default([]),
    native_config: nativeConfigSchema.optional(),
    dsh: z
      .object({
        home: absolutePath,
        profile: z.literal('crossnode'),
        provider: configurationName,
        patches: z.array(absolutePath).max(0).default([]),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((profile, context) => {
    if (profile.model_provider && profile.provider !== 'dsh')
      context.addIssue({
        code: 'custom',
        path: ['model_provider'],
        message: 'Model routes apply only to DSH.',
      });
    if (profile.native_config && profile.native_config.kind !== profile.provider)
      context.addIssue({
        code: 'custom',
        path: ['native_config'],
        message: 'Native configuration must match the selected Agent product.',
      });
    if (profile.provider === 'claude' && profile.web_search === 'cached')
      context.addIssue({
        code: 'custom',
        path: ['web_search'],
        message: 'Claude Code supports disabled or live web search, not cached search.',
      });
    if (profile.provider !== 'claude' && profile.max_turns !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['max_turns'],
        message: 'max_turns is only implemented for Claude Code.',
      });
    if (profile.provider !== 'dsh' && profile.dsh !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['dsh'],
        message: 'DSH settings are only valid for DeepseekHarness.',
      });
    if (profile.provider === 'antigravity') {
      if (profile.web_search === 'cached')
        context.addIssue({
          code: 'custom',
          path: ['web_search'],
          message: 'Antigravity supports disabled or live web search, not cached search.',
        });
      // reasoning_effort maps to ACP `thought_level`; the runtime accepts it only
      // when the selected model advertises that value.
    }
    if (profile.provider === 'minimax') {
      if (profile.web_search !== 'disabled')
        context.addIssue({
          code: 'custom',
          path: ['web_search'],
          message: 'MiniMax native web search is not exposed by this adapter.',
        });
    }
    if (profile.provider === 'zcode') {
      if (profile.web_search !== 'disabled')
        context.addIssue({
          code: 'custom',
          path: ['web_search'],
          message: 'ZCode native web search is not exposed by this adapter.',
        });
    }
    if (profile.provider === 'grok' && profile.web_search === 'cached') {
      context.addIssue({
        code: 'custom',
        path: ['web_search'],
        message: 'Grok Build supports disabled or live web search, not cached search.',
      });
    }
    if (profile.provider === 'dsh') {
      if (
        profile.dsh &&
        profile.dsh.provider !==
          (profile.native_config?.kind === 'dsh'
            ? profile.native_config.provider
            : 'deepseek-official')
      )
        context.addIssue({
          code: 'custom',
          path: ['dsh', 'provider'],
          message: 'The controlled DSH route must match its native provider reference.',
        });
      if (!profile.dsh)
        context.addIssue({
          code: 'custom',
          path: ['dsh'],
          message: 'DeepseekHarness requires an explicit isolated DSH configuration.',
        });
      if (profile.web_search !== 'disabled')
        context.addIssue({
          code: 'custom',
          path: ['web_search'],
          message: 'Native DeepseekHarness web search is not implemented.',
        });
    }
  });

export type AgentProfile = z.infer<typeof agentProfileSchema>;
export type AgentProfileInput = z.input<typeof agentProfileSchema>;

export const agentProfileUpdateSchema = z
  .object({
    id,
    expected_revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    profile: agentProfileSchema,
  })
  .strict()
  .refine((input) => input.id === input.profile.id, {
    path: ['profile', 'id'],
    message: 'Updating a profile cannot change its ID.',
  });

export const agentProfileArchiveSchema = z
  .object({
    id,
    expected_revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export type AgentProfileRecord = AgentProfile & {
  revision: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};
export type AgentProfileRow = AgentProfileRecord;
