import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import { extensionToolPrefix } from './extension-tool-catalog.ts';

export const ANTIGRAVITY_MCP_ALWAYS_LOAD_ENV = 'CROSSNODE_MCP_ANTIGRAVITY_ALWAYS_LOAD';
export const ANTIGRAVITY_ALWAYS_LOAD_META_KEY = 'antigravity/alwaysLoad';
export const ANTIGRAVITY_MAX_EAGER_EXTENSION_TOOLS = 16;
export const ANTIGRAVITY_MAX_EAGER_EXTENSION_SCHEMA_BYTES = 16 * 1024;
/**
 * Clients with deferred/searchable MCP tool loading (such as Claude Code with `ToolSearch`) can
 * expose medium-sized third-party `ext_*` catalogs directly without paying full eager schema cost,
 * while still protecting against extreme workstation catalogs (e.g. 300+ tools) that bloat prompt
 * latency or non-deferred clients.
 */
export const NON_ANTIGRAVITY_MAX_FLAT_EXTENSION_TOOLS = 128;
export const NON_ANTIGRAVITY_MAX_FLAT_EXTENSION_SCHEMA_BYTES = 256 * 1024;

const MAX_ISSUES = 8;
const MAX_MESSAGE_CHARS = 800;
const MAX_SCHEMA_BYTES = 4096;
const MAX_PATH_SEGMENT_CHARS = 64;
const MAX_ALLOWED_KEYS = 32;
const MAX_ENUM_VALUES = 12;
const MAX_SUGGESTIONS = 3;

const SAFE_EXPECTED_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
  'record',
  'tuple',
  'union',
  'enum',
  'literal',
  'date',
  'bigint',
  'unknown',
]);

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function shouldDecorateAntigravityAlwaysLoad(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ANTIGRAVITY_MCP_ALWAYS_LOAD_ENV] === '1';
}

/**
 * Decorate tools strictly at the final `tools/list` egress.
 * - Never mutates original definitions or `inputSchema`.
 * - Never forwards untrusted third-party `_meta` fields when `antigravityAlwaysLoad` is enabled.
 * - Leaves tools byte-identical for non-Antigravity clients when the `ext_*` catalog fits within the eager budget.
 * - Always prioritizes Crossnode built-in tools for `antigravity/alwaysLoad`.
 * - When third-party `ext_*` aliases exceed the safe eager budget (>16 tools or
 *   >16 KB), omit the flat `ext_*` wrappers from `tools/list` across ALL clients
 *   (Antigravity, Claude Code, Codex, MiniMax, DSH) so oversized extension sets
 *   (e.g. 300+ workstation MCP tools) neither evict core built-in tools on
 *   Antigravity's ~57 KB ceiling nor bloat prompt tokens / TTFT / deferred tool
 *   registries on Claude and other providers. Third-party MCP tools remain fully
 *   discoverable and callable via the always-loaded `extensions_list` + `mcp_call`
 *   built-in tools.
 */
export function decorateToolsForClient(
  tools: readonly Tool[],
  options: { antigravityAlwaysLoad: boolean },
): Tool[] {
  const maxTools = options.antigravityAlwaysLoad
    ? ANTIGRAVITY_MAX_EAGER_EXTENSION_TOOLS
    : NON_ANTIGRAVITY_MAX_FLAT_EXTENSION_TOOLS;
  const maxBytes = options.antigravityAlwaysLoad
    ? ANTIGRAVITY_MAX_EAGER_EXTENSION_SCHEMA_BYTES
    : NON_ANTIGRAVITY_MAX_FLAT_EXTENSION_SCHEMA_BYTES;
  let extCount = 0;
  let extBytes = 0;
  for (const tool of tools) {
    if (!tool.name.startsWith(extensionToolPrefix)) continue;
    extCount += 1;
    if (extCount <= maxTools && extBytes <= maxBytes) {
      extBytes += Buffer.byteLength(
        JSON.stringify({
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema,
        }),
        'utf8',
      );
    }
  }
  const includeFlatExtensions = extCount <= maxTools && extBytes <= maxBytes;

  if (!options.antigravityAlwaysLoad && includeFlatExtensions) {
    return tools.map((tool) => tool);
  }

  const decorated: Tool[] = [];
  for (const tool of tools) {
    const isExtension = tool.name.startsWith(extensionToolPrefix);
    if (isExtension && !includeFlatExtensions) {
      continue;
    }
    const baseTool: Tool = options.antigravityAlwaysLoad
      ? (() => {
          const { _meta: _ignoredMeta, ...rest } = tool;
          return rest;
        })()
      : tool;
    const nextTool: Tool =
      !includeFlatExtensions && baseTool.name === 'mcp_call'
        ? {
            ...baseTool,
            description:
              (baseTool.description ?? '') +
              ' Large third-party MCP extension catalogs are omitted as flat ext_* aliases to preserve core tool budget; call extensions_list first to inspect authorized extension_id, tool names, and input schemas, then invoke them with mcp_call.',
          }
        : baseTool;
    decorated.push(
      options.antigravityAlwaysLoad
        ? {
            ...nextTool,
            _meta: {
              [ANTIGRAVITY_ALWAYS_LOAD_META_KEY]: true,
            },
          }
        : nextTool,
    );
  }
  return decorated;
}

export interface SanitizedValidationIssue {
  path: string;
  code: string;
  expected?: string;
  allowed_keys?: string[];
}

export interface ToolDiagnosticPayload {
  code: 'INVALID_REQUEST' | 'UNKNOWN_TOOL';
  executed: false;
  phase: 'input_validation' | 'tool_resolution';
  tool?: string;
  message: string;
  details: {
    issues?: SanitizedValidationIssue[];
    expected_schema?: JsonObject;
    did_you_mean?: string[];
  };
}

export class BridgeToolDiagnosticError extends Error {
  readonly payload: ToolDiagnosticPayload;

  constructor(payload: ToolDiagnosticPayload) {
    super(payload.message);
    this.name = 'BridgeToolDiagnosticError';
    this.payload = payload;
  }
}

function derefSchema(node: unknown, root: JsonObject, depth = 0): JsonObject | null {
  if (!isRecord(node) || depth > 8) return null;
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
    const parts = node.$ref.slice(2).split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
    let current: unknown = root;
    for (const part of parts) {
      if (!isRecord(current) || !(part in current)) return null;
      current = current[part];
    }
    return derefSchema(current, root, depth + 1);
  }
  return node;
}

function getSchemaVariants(schema: JsonObject, root: JsonObject): JsonObject[] {
  const variants: JsonObject[] = [];
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const list = schema[key];
    if (Array.isArray(list)) {
      for (const item of list) {
        const resolved = derefSchema(item, root);
        if (resolved) variants.push(resolved);
      }
    }
  }
  return variants;
}

function findPropertySchema(
  schema: JsonObject,
  key: string,
  root: JsonObject,
  depth = 0,
): { property: JsonObject | null; declared: boolean; required: boolean } {
  if (depth > 6) return { property: null, declared: false, required: false };
  const resolved = derefSchema(schema, root);
  if (!resolved) return { property: null, declared: false, required: false };
  const props = isRecord(resolved.properties) ? resolved.properties : null;
  const reqList = Array.isArray(resolved.required)
    ? resolved.required.filter((item): item is string => typeof item === 'string')
    : [];
  if (props && Object.prototype.hasOwnProperty.call(props, key)) {
    return {
      property: derefSchema(props[key], root),
      declared: true,
      required: reqList.includes(key),
    };
  }
  for (const variant of getSchemaVariants(resolved, root)) {
    const nested = findPropertySchema(variant, key, root, depth + 1);
    if (nested.declared) return nested;
  }
  return { property: null, declared: false, required: false };
}

function collectAllowedKeys(schema: JsonObject | null, root: JsonObject, depth = 0): string[] {
  if (!schema || depth > 6) return [];
  const resolved = derefSchema(schema, root);
  if (!resolved) return [];
  const keys = new Set<string>();
  if (isRecord(resolved.properties)) {
    for (const key of Object.keys(resolved.properties)) {
      if (keys.size >= MAX_ALLOWED_KEYS) break;
      keys.add(key.slice(0, MAX_PATH_SEGMENT_CHARS));
    }
  }
  for (const variant of getSchemaVariants(resolved, root)) {
    for (const key of collectAllowedKeys(variant, root, depth + 1)) {
      if (keys.size >= MAX_ALLOWED_KEYS) break;
      keys.add(key);
    }
  }
  return [...keys];
}

function findArrayItemSchema(schema: JsonObject, root: JsonObject, depth = 0): JsonObject | null {
  if (depth > 6) return null;
  const resolved = derefSchema(schema, root);
  if (!resolved) return null;
  if (isRecord(resolved.items)) {
    return derefSchema(resolved.items, root);
  }
  for (const variant of getSchemaVariants(resolved, root)) {
    const nested = findArrayItemSchema(variant, root, depth + 1);
    if (nested) return nested;
  }
  return null;
}

function resolveSafePath(
  rawPath: readonly PropertyKey[],
  rootSchema: JsonObject,
): {
  safePath: string;
  targetSchema: JsonObject | null;
  leafRequired: boolean;
  leafName: string | null;
} {
  if (!rawPath.length) {
    return { safePath: '(root)', targetSchema: rootSchema, leafRequired: false, leafName: null };
  }
  const segments: string[] = [];
  let current: JsonObject | null = rootSchema;
  let leafRequired = false;
  let leafName: string | null = null;

  for (let i = 0; i < rawPath.length; i++) {
    const rawSegment = rawPath[i];
    if (typeof rawSegment === 'number' && Number.isInteger(rawSegment) && rawSegment >= 0) {
      segments.push(`[${rawSegment}]`);
      current = current ? findArrayItemSchema(current, rootSchema) : null;
      leafRequired = false;
      leafName = null;
      continue;
    }
    const seg = String(rawSegment);
    if (current) {
      const found = findPropertySchema(current, seg, rootSchema);
      if (found.declared) {
        const clean = seg.slice(0, MAX_PATH_SEGMENT_CHARS);
        segments.push(clean);
        current = found.property;
        leafRequired = found.required;
        leafName = clean;
        continue;
      }
    }
    // Never echo undeclared/free-form/record keys from untrusted caller input.
    segments.push('<key>');
    current = null;
    leafRequired = false;
    leafName = null;
  }

  let formatted = '';
  for (const seg of segments) {
    if (seg.startsWith('[')) formatted += seg;
    else formatted += formatted ? '.' + seg : seg;
  }
  return {
    safePath: formatted || '(root)',
    targetSchema: current,
    leafRequired,
    leafName,
  };
}

function isPropertyAbsentInInput(rawInput: unknown, rawPath: readonly PropertyKey[]): boolean {
  if (!rawPath.length) return rawInput === undefined;
  let current: unknown = rawInput;
  for (let i = 0; i < rawPath.length - 1; i++) {
    const seg = rawPath[i];
    if (Array.isArray(current) && typeof seg === 'number') {
      current = current[seg];
    } else if (isRecord(current) && typeof seg === 'string') {
      current = current[seg];
    } else {
      return false;
    }
  }
  const last = rawPath[rawPath.length - 1];
  if (isRecord(current) && typeof last === 'string') {
    return !Object.prototype.hasOwnProperty.call(current, last) || current[last] === undefined;
  }
  return false;
}

function safeExpectedType(value: unknown, targetSchema: JsonObject | null): string | undefined {
  if (typeof value === 'string') {
    const normalized = value.toLowerCase();
    if (SAFE_EXPECTED_TYPES.has(normalized)) return normalized;
  }
  if (targetSchema && typeof targetSchema.type === 'string') {
    const normalized = targetSchema.type.toLowerCase();
    if (SAFE_EXPECTED_TYPES.has(normalized)) return normalized;
  }
  return undefined;
}

function summarizeSchemaType(node: unknown, root: JsonObject, depth = 0): string {
  if (depth > 3) return 'unknown';
  const resolved = derefSchema(node, root);
  if (!resolved) return 'unknown';
  if (Array.isArray(resolved.enum) && resolved.enum.length > 0) {
    const vals = resolved.enum
      .filter((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
      .slice(0, 6)
      .map((v) => JSON.stringify(v));
    if (vals.length) {
      return `enum(${vals.join('|')}${resolved.enum.length > vals.length ? '|...' : ''})`;
    }
  }
  if (resolved.const !== undefined && ['string', 'number', 'boolean'].includes(typeof resolved.const)) {
    return `literal(${JSON.stringify(resolved.const)})`;
  }
  if (typeof resolved.type === 'string') {
    if (resolved.type === 'array') {
      const itemType = resolved.items ? summarizeSchemaType(resolved.items, root, depth + 1) : 'unknown';
      return `array<${itemType}>`;
    }
    return resolved.type;
  }
  if (Array.isArray(resolved.type)) {
    return resolved.type.filter((t): t is string => typeof t === 'string').join('|') || 'unknown';
  }
  const variants = getSchemaVariants(resolved, root);
  if (variants.length > 0) {
    const parts = [...new Set(variants.map((v) => summarizeSchemaType(v, root, depth + 1)))].slice(0, 4);
    return parts.join('|') || 'union';
  }
  return 'unknown';
}

function utf8ByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function compactExpectedSchema(inputSchema: Tool['inputSchema']): JsonObject {
  const root = isRecord(inputSchema) ? (inputSchema as JsonObject) : { type: 'object' };
  const stripped: JsonObject = {};
  for (const [k, v] of Object.entries(root)) {
    if (k === '$schema') continue;
    stripped[k] = v;
  }
  if (utf8ByteLength(stripped) <= MAX_SCHEMA_BYTES) {
    return stripped;
  }

  const properties: Record<string, string> = {};
  if (isRecord(root.properties)) {
    for (const [key, propSchema] of Object.entries(root.properties)) {
      if (Object.keys(properties).length >= MAX_ALLOWED_KEYS) break;
      properties[key.slice(0, MAX_PATH_SEGMENT_CHARS)] = summarizeSchemaType(propSchema, root);
    }
  }
  const required = Array.isArray(root.required)
    ? root.required
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.slice(0, MAX_PATH_SEGMENT_CHARS))
        .slice(0, MAX_ALLOWED_KEYS)
    : [];

  const summary: JsonObject = {
    type: typeof root.type === 'string' ? root.type : 'object',
    properties,
    required,
    ...(root.additionalProperties === false ? { additionalProperties: false } : {}),
    truncated: true,
    note: 'Compact summary may omit nested object, union, or refinement constraints.',
  };

  // Enforce strict UTF-8 byte budget (<= 4096 bytes) even with multibyte descriptions/keys.
  while (utf8ByteLength(summary) > MAX_SCHEMA_BYTES && Object.keys(properties).length > 0) {
    const keys = Object.keys(properties);
    delete properties[keys[keys.length - 1]!];
  }
  while (utf8ByteLength(summary) > MAX_SCHEMA_BYTES && required.length > 0) {
    required.pop();
  }
  if (utf8ByteLength(summary) <= MAX_SCHEMA_BYTES) {
    return summary;
  }
  return {
    type: 'object',
    truncated: true,
    note: 'Schema exceeded 4096-byte UTF-8 budget; compact summary omitted field details and union/refinement constraints.',
  };
}

function sanitizeZodIssues(
  zodError: z.ZodError,
  rootSchema: JsonObject,
  rawArgs: unknown,
): { issues: SanitizedValidationIssue[]; summaries: string[] } {
  const issues: SanitizedValidationIssue[] = [];
  const summaries: string[] = [];

  const visit = (rawIssues: readonly z.core.$ZodIssue[]) => {
    for (const issue of rawIssues) {
      if (issues.length >= MAX_ISSUES) break;
      const issueRecord = issue as unknown as Record<string, unknown>;
      const rawPath = Array.isArray(issue.path) ? issue.path : [];
      const { safePath, targetSchema, leafRequired } = resolveSafePath(rawPath, rootSchema);
      const code = typeof issue.code === 'string' ? issue.code : 'invalid_input';

      if (code === 'unrecognized_keys') {
        const allowedKeys = collectAllowedKeys(targetSchema, rootSchema);
        issues.push({
          path: safePath,
          code: 'unrecognized_keys',
          ...(allowedKeys.length ? { allowed_keys: allowedKeys } : {}),
        });
        summaries.push(
          allowedKeys.length
            ? `Unrecognized field(s) at ${safePath}; allowed keys: [${allowedKeys.join(', ')}].`
            : `Unrecognized field(s) at ${safePath}.`,
        );
        continue;
      }

      if (code === 'invalid_type') {
        const expected = safeExpectedType(issueRecord.expected, targetSchema);
        const missing = leafRequired && isPropertyAbsentInInput(rawArgs, rawPath);
        if (missing) {
          issues.push({
            path: safePath,
            code: 'missing_required_field',
            ...(expected ? { expected } : {}),
          });
          summaries.push(
            expected
              ? `Missing required field "${safePath}" (expected ${expected}).`
              : `Missing required field "${safePath}".`,
          );
        } else {
          issues.push({
            path: safePath,
            code: 'invalid_type',
            ...(expected ? { expected } : {}),
          });
          summaries.push(
            expected
              ? `Invalid type at "${safePath}" (expected ${expected}).`
              : `Invalid type at "${safePath}".`,
          );
        }
        continue;
      }

      if (code === 'invalid_value') {
        const values = Array.isArray(issueRecord.values)
          ? issueRecord.values
              .filter((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
              .slice(0, MAX_ENUM_VALUES)
              .map((v) => JSON.stringify(v))
          : [];
        const expected = values.length ? values.join(' | ') : undefined;
        issues.push({
          path: safePath,
          code: 'invalid_value',
          ...(expected ? { expected } : {}),
        });
        summaries.push(
          expected
            ? `Invalid value at "${safePath}" (expected one of: ${expected}).`
            : `Invalid value at "${safePath}".`,
        );
        continue;
      }

      if (code === 'too_small' || code === 'too_big') {
        const bound =
          code === 'too_small' && typeof issueRecord.minimum === 'number'
            ? `min ${issueRecord.minimum}`
            : code === 'too_big' && typeof issueRecord.maximum === 'number'
              ? `max ${issueRecord.maximum}`
              : undefined;
        issues.push({
          path: safePath,
          code,
          ...(bound ? { expected: bound } : {}),
        });
        summaries.push(
          bound
            ? `Constraint violation at "${safePath}" (${bound}).`
            : `Constraint violation at "${safePath}".`,
        );
        continue;
      }

      if (code === 'invalid_union') {
        const branches = Array.isArray(issueRecord.errors) ? issueRecord.errors : [];
        let bestBranch: readonly z.core.$ZodIssue[] | null = null;
        for (const branch of branches) {
          if (Array.isArray(branch) && branch.length > 0) {
            if (!bestBranch || branch.length < bestBranch.length) {
              bestBranch = branch as readonly z.core.$ZodIssue[];
            }
          }
        }
        if (bestBranch && bestBranch.length <= 2 && issues.length + bestBranch.length <= MAX_ISSUES) {
          visit(bestBranch);
          continue;
        }
        issues.push({ path: safePath, code: 'invalid_union' });
        summaries.push(
          `Invalid shape at "${safePath}" (must match one of the allowed variants in expected_schema).`,
        );
        continue;
      }

      if (code === 'invalid_format') {
        const fmt =
          typeof issueRecord.format === 'string' && /^[a-z0-9_-]{1,32}$/i.test(issueRecord.format)
            ? issueRecord.format
            : undefined;
        issues.push({
          path: safePath,
          code: 'invalid_format',
          ...(fmt ? { expected: fmt } : {}),
        });
        summaries.push(
          fmt
            ? `Invalid format at "${safePath}" (expected ${fmt}).`
            : `Invalid format at "${safePath}".`,
        );
        continue;
      }

      // Generic fallback for custom / refine / unknown codes: never echo issue.message or input.
      issues.push({ path: safePath, code: 'invalid_input' });
      summaries.push(`Invalid argument constraint at "${safePath}"; check expected_schema.`);
    }
  };

  visit(zodError.issues);
  return { issues, summaries };
}

export function buildToolInputError(
  toolName: string,
  zodError: z.ZodError,
  inputSchema: Tool['inputSchema'],
  rawArgs: unknown,
): BridgeToolDiagnosticError {
  const rootSchema = isRecord(inputSchema) ? (inputSchema as JsonObject) : { type: 'object' };
  const { issues, summaries } = sanitizeZodIssues(zodError, rootSchema, rawArgs);
  const body = summaries.length
    ? summaries.join(' ')
    : 'Arguments do not match the tool input schema; check expected_schema.';
  const message = `Invalid arguments for ${toolName}: ${body}`.slice(0, MAX_MESSAGE_CHARS);

  return new BridgeToolDiagnosticError({
    code: 'INVALID_REQUEST',
    executed: false,
    phase: 'input_validation',
    tool: toolName,
    message,
    details: {
      issues,
      expected_schema: compactExpectedSchema(inputSchema),
    },
  });
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]!;
  }
  return prev[b.length]!;
}

function stripCommonMcpPrefixes(name: string): string {
  return name
    .trim()
    .replace(/^mcp_[a-zA-Z0-9-]+_/, '')
    .replace(/^crossnode[_.:/-]/, '');
}

export function suggestAuthorizedTools(
  requestedName: string,
  authorizedToolNames: readonly string[],
): string[] {
  if (!authorizedToolNames.length) return [];
  const normalized = stripCommonMcpPrefixes(requestedName).toLowerCase().slice(0, 128);
  if (!normalized) return [];

  const uniqueAuthorized = [...new Set(authorizedToolNames)];
  const scored: Array<{ name: string; score: number }> = [];
  for (const candidate of uniqueAuthorized) {
    const lower = candidate.toLowerCase();
    if (lower === normalized) {
      scored.push({ name: candidate, score: 0 });
      continue;
    }
    if (normalized.endsWith('_' + lower) || lower.endsWith('_' + normalized)) {
      scored.push({ name: candidate, score: 0.5 });
      continue;
    }
    const dist = levenshtein(normalized, lower);
    const threshold = Math.max(2, Math.min(4, Math.floor(Math.max(normalized.length, lower.length) / 3)));
    if (dist <= threshold) {
      scored.push({ name: candidate, score: dist });
    }
  }
  scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return scored.slice(0, MAX_SUGGESTIONS).map((entry) => entry.name);
}

/**
 * Never echoes the untrusted requested tool name and never suggests tools
 * outside the caller's currently authorized catalog.
 */
export function buildUnknownToolError(
  requestedName: string,
  authorizedToolNames: readonly string[],
): BridgeToolDiagnosticError {
  const suggestions = suggestAuthorizedTools(requestedName, authorizedToolNames);
  const message = suggestions.length
    ? `Requested tool is not available in the current authorized scope. Did you mean: ${suggestions.join(', ')}?`
    : 'Requested tool is not available in the current authorized scope.';
  return new BridgeToolDiagnosticError({
    code: 'UNKNOWN_TOOL',
    executed: false,
    phase: 'tool_resolution',
    message,
    details: {
      ...(suggestions.length ? { did_you_mean: suggestions } : {}),
    },
  });
}
