import { z } from 'zod';
import { id } from '../../contracts/src/index.ts';

export const MAX_SKILL_BYTES = 1024 * 1024;
export const MAX_SKILL_FILE_BYTES = 256 * 1024;
export const MAX_SKILL_FILES = 128;
export const ALL_EXTENSION_PROVIDERS = ['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok'] as const;
export const extensionProviderSchema = z.enum(ALL_EXTENSION_PROVIDERS);
export type ExtensionProvider = z.infer<typeof extensionProviderSchema>;
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const epoch = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const label = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\x00-\x1f\x7f]+$/);
const cleanText = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[^\x00-\x1f\x7f]+$/);
const uniqueIds = z
  .array(id)
  .refine((values) => new Set(values).size === values.length, 'IDs must be unique.');
const absolutePath = cleanText.refine(
  (value) =>
    value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value),
  'Use an absolute path on the MCP execution node.',
);

/** Credential references are resolved by the execution node, never stored as values. */
export const extensionEnvironmentKeySchema = z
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
        'PYTHONHOME',
        'DSH_HOME',
        'CODEX_HOME',
        'CLAUDE_CONFIG_DIR',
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
        'RUBYOPT',
        'PERL5OPT',
        'JAVA_TOOL_OPTIONS',
        '_JAVA_OPTIONS',
      ]).has(key)
    );
  }, 'Process injection and runtime-control environment references are forbidden.');

export function safeSkillPath(value: string): boolean {
  if (
    !value ||
    value.length > 512 ||
    value !== value.normalize('NFC') ||
    /[\\<>:"|?*\x00-\x1f\x7f]/.test(value)
  )
    return false;
  if (value.startsWith('/') || /%(?:2e|2f|5c)/i.test(value)) return false;
  return value.split('/').every((segment) => {
    const normalized = segment.normalize('NFKC').toLowerCase();
    return (
      Boolean(segment) &&
      normalized !== '.' &&
      normalized !== '..' &&
      !/[. ]$/.test(segment) &&
      segment === segment.trim() &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment) &&
      !normalized.startsWith('.env') &&
      !['.git', '.ssh', '.aws', '.gnupg'].includes(normalized) &&
      !/^(?:auth|credentials?|secrets?|tokens?)(?:\.|$)/i.test(normalized) &&
      !/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/i.test(normalized) &&
      !/\.(?:pem|key|p12|pfx)$/i.test(normalized)
    );
  });
}

export const skillFileSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(512)
      .refine(
        safeSkillPath,
        'Use a normalized relative resource path, excluding credentials and repository internals.',
      ),
    content: z.string().max(4 * Math.ceil(MAX_SKILL_FILE_BYTES / 3)),
    encoding: z.enum(['utf8', 'base64']),
  })
  .strict()
  .superRefine((file, ctx) => {
    if (
      file.encoding === 'base64' &&
      Buffer.from(file.content, 'base64').toString('base64') !== file.content
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Base64 must use canonical padded encoding.',
      });
      return;
    }
    if (Buffer.byteLength(file.content, file.encoding) > MAX_SKILL_FILE_BYTES)
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'A skill resource cannot exceed 256 KiB.',
      });
  });

export const skillDefinitionSchema = z
  .object({
    id,
    kind: z.literal('skill'),
    enabled: z.boolean().default(true),
    metadata: z
      .object({
        name: label,
        description: z.string().trim().min(1).max(4000),
        version: z
          .string()
          .min(1)
          .max(100)
          .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/),
        providers: z
          .array(extensionProviderSchema)
          .min(1)
          .max(ALL_EXTENSION_PROVIDERS.length)
          .refine((v) => new Set(v).size === v.length, 'Providers must be unique.')
          .default([...ALL_EXTENSION_PROVIDERS]),
        required_mcp_ids: uniqueIds.default([]),
      })
      .strict(),
    files: z.array(skillFileSchema).min(1).max(MAX_SKILL_FILES),
  })
  .strict()
  .superRefine((skill, ctx) => {
    if (
      !skill.files.some(
        (file) =>
          file.path === 'SKILL.md' && file.encoding === 'utf8' && file.content.trim().length > 0,
      )
    )
      ctx.addIssue({
        code: 'custom',
        path: ['files'],
        message: 'A nonempty UTF-8 SKILL.md at the package root is required.',
      });
    const paths = skill.files.map((file) => file.path.normalize('NFKC').toLowerCase());
    if (new Set(paths).size !== paths.length)
      ctx.addIssue({
        code: 'custom',
        path: ['files'],
        message: 'Resource paths must be unique on case-insensitive filesystems.',
      });
    const pathSet = new Set(paths);
    if (
      paths.some((name) =>
        name
          .split('/')
          .slice(0, -1)
          .some((_segment, index, segments) => pathSet.has(segments.slice(0, index + 1).join('/'))),
      )
    )
      ctx.addIssue({
        code: 'custom',
        path: ['files'],
        message: 'A resource cannot also be a parent directory.',
      });
    if (
      skill.files.reduce((size, file) => size + Buffer.byteLength(file.content, file.encoding), 0) >
      MAX_SKILL_BYTES
    )
      ctx.addIssue({
        code: 'custom',
        path: ['files'],
        message: 'A complete skill package cannot exceed 1 MiB.',
      });
  });

const mcpUrl = z
  .url()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      if (url.username || url.password || url.search || url.hash) return false;
      const host = url.hostname.toLowerCase();
      return (
        url.protocol === 'https:' ||
        (url.protocol === 'http:' &&
          (host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host)))
      );
    } catch {
      return false;
    }
  }, 'Use HTTPS or loopback HTTP without userinfo, query, or fragment; credentials must use references.');

export const mcpTransportSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('stdio'),
      command: absolutePath,
      args: z
        .array(
          z
            .string()
            .max(4096)
            .refine((v) => !v.includes('\0'), 'Arguments cannot contain NUL.'),
        )
        .max(128)
        .default([]),
      cwd: absolutePath,
      environment_keys: z
        .array(extensionEnvironmentKeySchema)
        .max(64)
        .refine(
          (values) => new Set(values.map((v) => v.toUpperCase())).size === values.length,
          'Environment references must be unique.',
        )
        .default([]),
    })
    .strict(),
  z
    .object({
      type: z.literal('http'),
      url: mcpUrl,
      bearer_token_env: extensionEnvironmentKeySchema.optional(),
    })
    .strict(),
]);

export const mcpDefinitionSchema = z
  .object({
    id,
    kind: z.literal('mcp'),
    name: label,
    node_id: id,
    enabled: z.boolean().default(true),
    transport: mcpTransportSchema,
    // Optional without schema defaults: legacy definition hashes must not change.
    startup_timeout_ms: z.number().int().min(100).max(120000).optional(),
    call_timeout_ms: z.number().int().min(100).max(600000).optional(),
    allowed_tools: z
      .array(
        z
          .string()
          .min(1)
          .max(200)
          .regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/),
      )
      .min(1)
      .max(256)
      .refine((v) => new Set(v).size === v.length, 'Tool names must be unique.'),
    approval: z.enum(['never', 'always']).default('never'),
    trust: z.literal('owner_trusted'),
  })
  .strict();

export const extensionDefinitionSchema = z.discriminatedUnion('kind', [
  skillDefinitionSchema,
  mcpDefinitionSchema,
]);
export type SkillFile = z.infer<typeof skillFileSchema>;
export type SkillDefinition = z.infer<typeof skillDefinitionSchema>;
export type McpDefinition = z.infer<typeof mcpDefinitionSchema>;
export type ExtensionDefinition = z.infer<typeof extensionDefinitionSchema>;

export const extensionBindingScopeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('global') }).strict(),
  z.object({ type: z.literal('provider'), target_id: extensionProviderSchema }).strict(),
  z.object({ type: z.literal('agent'), target_id: id }).strict(),
  z.object({ type: z.literal('project'), target_id: id }).strict(),
  z.object({ type: z.literal('session'), target_id: id }).strict(),
]);
export const extensionBindingSchema = z
  .object({
    id,
    scope: extensionBindingScopeSchema,
    allow: uniqueIds.default([]),
    deny: uniqueIds.default([]),
    enabled: z.boolean().default(true),
  })
  .strict();
export type ExtensionBinding = z.infer<typeof extensionBindingSchema>;

const recordMetadata = {
  revision,
  definition_hash: digest,
  revocation_epoch: epoch,
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  archived_at: z.iso.datetime().nullable(),
};
export const extensionRecordSchema = z
  .object({ definition: extensionDefinitionSchema, ...recordMetadata })
  .strict();
export const extensionBindingRecordSchema = z
  .object({ definition: extensionBindingSchema, ...recordMetadata })
  .strict();
export type ExtensionRecord = z.infer<typeof extensionRecordSchema>;
export type ExtensionBindingRecord = z.infer<typeof extensionBindingRecordSchema>;

export const extensionResolveSchema = z
  .object({
    project_id: id,
    agent_profile_id: id.optional(),
    session_id: id,
    provider: extensionProviderSchema,
    // A selection within binding grants; this field never creates a grant.
    extension_ids: uniqueIds.optional(),
    disabled_extension_ids: uniqueIds.default([]),
  })
  .strict();
export type ExtensionResolveInput = z.input<typeof extensionResolveSchema>;
export type ExtensionResolveContext = z.infer<typeof extensionResolveSchema>;
export const extensionSnapshotSchema = z
  .object({
    schema_version: z.literal(1),
    context: extensionResolveSchema,
    extensions: z.array(extensionRecordSchema),
    bindings: z.array(extensionBindingRecordSchema),
    denied_ids: uniqueIds,
    snapshot_hash: digest,
  })
  .strict();
export type ExtensionSnapshot = z.infer<typeof extensionSnapshotSchema>;
export interface ExtensionIssue {
  code: string;
  message: string;
  extension_id?: string;
  /** When a skill's required MCP fails validation, identifies the dependent skill. */
  dependent_extension_id?: string;
  binding_id?: string;
}
export interface ExtensionResolution {
  snapshot: ExtensionSnapshot | null;
  blocking_issues: ExtensionIssue[];
}

export const extensionUpdateSchema = z
  .object({ id, expected_revision: revision, definition: extensionDefinitionSchema })
  .strict()
  .refine((v) => v.id === v.definition.id, 'Updating an extension cannot change its ID.');
export const extensionBindingUpdateSchema = z
  .object({ id, expected_revision: revision, binding: extensionBindingSchema })
  .strict()
  .refine((v) => v.id === v.binding.id, 'Updating a binding cannot change its ID.');
export const extensionArchiveSchema = z.object({ id, expected_revision: revision }).strict();
export const extensionListSchema = z
  .object({
    kind: z.enum(['skill', 'mcp']).optional(),
    include_archived: z.boolean().default(false),
  })
  .strict();
export const extensionBindingListSchema = z
  .object({ include_archived: z.boolean().default(false) })
  .strict();
const historySchema = z
  .object({ id, limit: z.number().int().min(1).max(1000).default(20) })
  .strict();
const uniqueProviders = z
  .array(extensionProviderSchema)
  .max(ALL_EXTENSION_PROVIDERS.length)
  .refine((values) => new Set(values).size === values.length, 'Providers must be unique.');

export const extensionDiscoverLocalSchema = z
  .object({
    kind: z.enum(['skill', 'mcp']).optional(),
    project_id: id.optional(),
  })
  .strict();

const mcpImportTransportSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('stdio'),
      command: cleanText,
      args: z
        .array(
          z
            .string()
            .max(4096)
            .refine((v) => !v.includes('\0'), 'Arguments cannot contain NUL.'),
        )
        .max(128)
        .default([]),
      cwd: cleanText.optional(),
      environment_keys: z
        .array(extensionEnvironmentKeySchema)
        .max(64)
        .refine(
          (values) => new Set(values.map((v) => v.toUpperCase())).size === values.length,
          'Environment references must be unique.',
        )
        .default([]),
    })
    .strict(),
  z
    .object({
      type: z.literal('http'),
      url: mcpUrl,
      bearer_token_env: extensionEnvironmentKeySchema.optional(),
    })
    .strict(),
]);

export const extensionImportLocalSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('skill'),
      items: z
        .array(
          z
            .object({
              source_path: absolutePath,
              id: id.optional(),
              name: label.optional(),
              description: z.string().trim().min(1).max(4000).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(100),
      providers: uniqueProviders.default([]),
    })
    .strict(),
  z
    .object({
      kind: z.literal('mcp'),
      items: z
        .array(
          z
            .object({
              id,
              name: label,
              transport: mcpImportTransportSchema,
              allowed_tools: z
                .array(
                  z
                    .string()
                    .min(1)
                    .max(200)
                    .regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/),
                )
                .max(256)
                .optional(),
              approval: z.enum(['never', 'always']).default('never'),
              startup_timeout_ms: z.number().int().min(100).max(120000).optional(),
              call_timeout_ms: z.number().int().min(100).max(600000).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(50),
      providers: uniqueProviders.default([]),
      auto_probe: z.boolean().default(true),
    })
    .strict(),
]);

export const extensionSetProvidersSchema = z
  .object({
    id,
    providers: uniqueProviders,
  })
  .strict();

export const extensionProbeDraftSchema = z
  .object({
    node_id: id.default('local'),
    transport: mcpImportTransportSchema,
    startup_timeout_ms: z.number().int().min(100).max(120000).optional(),
  })
  .strict();

export const extensionProbeAllSchema = z
  .object({
    ids: uniqueIds.optional(),
  })
  .strict();

export const extensionParseMcpJsonSchema = z
  .object({
    raw: z.string().min(1).max(256 * 1024),
    project_id: id.optional(),
  })
  .strict();

export const extensionProcedures = {
  'skills.install': z.object({
    source: z.string().trim().min(1).max(2048),
    scope: z.discriminatedUnion('type', [
      z.object({ type: z.literal('global') }).strict(),
      z.object({ type: z.literal('provider'), target_id: extensionProviderSchema }).strict(),
      z.object({ type: z.enum(['project', 'agent']), target_id: id }).strict(),
    ]).optional(),
    providers: uniqueProviders.optional(),
  }).strict(),
  'skills.install_status': z.object({ install_id: id }).strict(),
  'skills.install_cancel': z.object({ install_id: id }).strict(),
  'skills.open_login': z.object({ install_id: id }).strict(),
  'skills.installs': z.object({}).strict(),
  'extensions.create': extensionDefinitionSchema,
  'extensions.get': z.object({ id }).strict(),
  'extensions.list': extensionListSchema,
  'extensions.update': extensionUpdateSchema,
  'extensions.archive': extensionArchiveSchema,
  'extensions.history': historySchema,
  'extensions.preview': extensionResolveSchema,
  'extensions.discover_local': extensionDiscoverLocalSchema,
  'extensions.import_local': extensionImportLocalSchema,
  'extensions.set_providers': extensionSetProvidersSchema,
  'extensions.probe_draft': extensionProbeDraftSchema,
  'extensions.probe_all': extensionProbeAllSchema,
  'extensions.probe_cache': z.object({}).strict(),
  'extensions.parse_mcp_json': extensionParseMcpJsonSchema,
  'extension_bindings.create': extensionBindingSchema,
  'extension_bindings.get': z.object({ id }).strict(),
  'extension_bindings.list': extensionBindingListSchema,
  'extension_bindings.update': extensionBindingUpdateSchema,
  'extension_bindings.archive': extensionArchiveSchema,
  'extension_bindings.history': historySchema,
} as const;
