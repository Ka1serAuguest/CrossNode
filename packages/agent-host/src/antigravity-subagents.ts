import fs from 'node:fs/promises';
import { lstatSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { AntigravitySubagentPolicy } from './profile.ts';
import { buildEmbeddedRedirectReasonMap } from './native-tool-redirects.ts';
import { antigravitySwarmPolicyContext, type SwarmRuntimeControls } from './swarm-controls.ts';
import {
  subagentTerminal,
  type NativeSubagentUpdate,
  type SeededSubagent,
  type SubagentObservationState,
} from '../../contracts/src/native-subagents.ts';

type ObjectValue = Record<string, unknown>;

const record = (value: unknown): value is ObjectValue =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value);
const cleanText = (value: unknown, maxLen: number): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
  return cleaned ? cleaned.slice(0, maxLen) : undefined;
};
const cleanLabel = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 200) : undefined;
};
const makeError = (code: string, message: string) => Object.assign(new Error(message), { code });

const MAX_TREE_DEPTH = 10;
const MAX_TRACKED_CHILDREN = 256;
const MAX_TRANSCRIPT_READ_BYTES = 256 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 400;
const DEFAULT_UNLINKED_GRACE_MS = 1500;

const SAFE_ANTIGRAVITY_BUILTINS = [
  'invoke_subagent',
  'define_subagent',
  'send_message',
  'manage_subagents',
  'ask_question',
  'generate_image',
  'update_steps',
  'update_focus',
] as const;

/**
 * Antigravity built-in subagent types whose internal runtime definitions do not
 * inherit/allow session MCP servers (failing with `server <name> is not allowed
 * in this context` while Crossnode's PreToolUse hook denies native local tools).
 */
const MCP_LESS_ANTIGRAVITY_SUBAGENTS = [
  'research',
  'explore',
  'deepinvestigator',
  'deepcoder',
  'browsersubagent',
] as const;

const isImageGeneratorType = (value: unknown): boolean =>
  typeof value === 'string' && value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '') === 'imagegenerator';

const readArgString = (obj: ObjectValue, keys: readonly string[]): string => {
  for (const key of keys) {
    if (typeof obj[key] === 'string') return obj[key].trim();
  }
  const normalizedTargets = new Set(keys.map(k => k.toLowerCase().replace(/[^a-z0-9]+/g, '')));
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string' && normalizedTargets.has(key.toLowerCase().replace(/[^a-z0-9]+/g, ''))) {
      return value.trim();
    }
  }
  return '';
};

const extractTextCandidate = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(extractTextCandidate).filter(Boolean).join('\n');
  }
  if (record(value)) {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.message === 'string') return value.message;
    if (value.content !== undefined) return extractTextCandidate(value.content);
  }
  return '';
};

const isInvokeSubagentHookDenial = (update: ObjectValue): boolean => {
  const candidates = [update.rawOutput, update.output, update.error, update.content];
  for (const candidate of candidates) {
    const text = extractTextCandidate(candidate);
    if (
      text &&
      /(?:tool call denied by pre-tool hook|cannot access Crossnode MCP tools|Subagent delegation is disabled|Native subagents are disabled|must use Workspace="inherit")/i.test(
        text,
      )
    ) {
      return true;
    }
  }
  return false;
};

async function ensureOwnedDir(target: string) {
  try {
    await fs.mkdir(target, { mode: 0o700 });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
  }
  const stat = await fs.lstat(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw makeError('INVALID_CONFIG', 'Antigravity runtime hook requires ordinary owned directories.');
  }
}

let atomicFileSeq = 0;

async function writeOwnedFile(target: string, content: string) {
  const existing = await fs.lstat(target).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === 'ENOENT') return null;
    throw cause;
  });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw makeError('INVALID_CONFIG', 'Antigravity runtime hook target must be an ordinary file.');
  }
  const tmpFile = `${target}.${process.pid}.${++atomicFileSeq}.tmp`;
  await fs.writeFile(tmpFile, content, { mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(tmpFile, target);
        return;
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if ((code === 'EPERM' || code === 'EACCES') && attempt < 3) {
          await new Promise<void>(resolve => setTimeout(resolve, 10 * (attempt + 1)));
          continue;
        }
        throw cause;
      }
    }
  } catch {
    await fs.unlink(tmpFile).catch(() => {});
    await fs.writeFile(target, content, { mode: 0o600 });
  }
}

export function normalizeAntigravitySubagentPolicy(
  policy: AntigravitySubagentPolicy | null | undefined,
): AntigravitySubagentPolicy {
  return policy === 'off' || policy === 'aggressive' ? policy : 'balanced';
}

/**
 * Per-turn tail guidance appended after `[Crossnode current-turn authorization]` so the
 * conversation prefix (system prompt, MCP schemas, and prior turns) stays byte-identical
 * and preserves KV/prompt cache hits even when switching policies between turns.
 */
export function antigravitySubagentPolicyContext(
  policy?: AntigravitySubagentPolicy | null,
  swarm?: SwarmRuntimeControls,
): string {
  if (swarm) return antigravitySwarmPolicyContext(swarm, policy);
  const mode = normalizeAntigravitySubagentPolicy(policy);
  if (mode === 'off') {
    return (
      '\n\n[Crossnode subagent policy]\n' +
      '{"mode":"off"}\n' +
      'Hard constraint (enforced by hook): do not invoke general subagents (only image-generator is permitted). Complete the task directly in this turn, batching all independent read/search/edit Crossnode MCP tool calls in parallel within each turn for minimum latency.'
    );
  }
  if (mode === 'aggressive') {
    return (
      '\n\n[Crossnode subagent policy]\n' +
      '{"mode":"aggressive"}\n' +
      'User-explicit instructions on whether or how many subagents to spawn always take precedence over this default policy. ' +
      'When the user does not specify a count: before executing, check if the task contains >=2 independent items, modules, review angles, or strictly disjoint file sets; if so, launch parallel TypeName="self" subagents (typically 2-4 by default, never "research", "DeepInvestigator", or "DeepCoder" which lack Crossnode MCP) on the very first action instead of serially reading everything in the parent first. ' +
      'Use Model="flash" for read-only exploration; for parallel edits assign strictly non-overlapping file ownership in each brief and keep shared global builds, port-binding tests, and final integration in the parent agent. ' +
      'For single-file or tightly coupled steps handled directly in the parent, batch all independent Crossnode MCP tool calls in parallel within a single turn.'
    );
  }
  return (
    '\n\n[Crossnode subagent policy]\n' +
    '{"mode":"balanced"}\n' +
    'User-explicit instructions on whether or how many subagents to spawn always take precedence over this default policy. ' +
    'When the user does not specify: handle small or linear tasks (<=3 known files or 1-2 tool rounds) directly in the parent using parallel Crossnode MCP tool batches in one turn. ' +
    'For independent read-only exploration across >=2 modules, multi-angle reviews, or multi-step checks, spawn parallel TypeName="self" subagents (typically 2-3, never "research", "DeepInvestigator", or "DeepCoder" which lack Crossnode MCP; prefer Model="flash" for read-only scouts). ' +
    'Keep file edits, shared builds, and final verification serialized in the parent agent unless the user asks otherwise.'
  );
}

function normalizeAllowedSessionIds(ids: readonly string[] | undefined): string[] | undefined {
  if (ids === undefined) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of ids) {
    if (!validId(candidate) || !/^[A-Za-z0-9_-]{8,128}$/.test(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
  }
  return out;
}

/** Update live subagent policy (and optional session isolation list) read by `pre-tool-hook.mjs` without restarting `agy`. */
export async function writeAntigravitySubagentPolicy(
  cwd: string,
  policy?: AntigravitySubagentPolicy | null,
  options: { allowedSessionIds?: readonly string[] } = {},
): Promise<string> {
  if (!path.isAbsolute(cwd)) {
    throw makeError('INVALID_CONFIG', 'Antigravity subagent policy requires an absolute runtime directory.');
  }
  const homeRoot = path.join(cwd, '.cns-agy-home');
  await ensureOwnedDir(homeRoot);
  const policyFile = path.join(homeRoot, 'subagent-policy.json');
  let existingPolicy: AntigravitySubagentPolicy | undefined;
  let existingAllowedIds: string[] | undefined;
  if (policy === undefined || options.allowedSessionIds === undefined) {
    try {
      const stat = await fs.lstat(policyFile);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 256 * 1024) {
        const parsed: unknown = JSON.parse(await fs.readFile(policyFile, 'utf8'));
        if (record(parsed)) {
          if (parsed.policy === 'off' || parsed.policy === 'balanced' || parsed.policy === 'aggressive') {
            existingPolicy = parsed.policy;
          }
          if (Array.isArray(parsed.allowedSessionIds)) {
            existingAllowedIds = normalizeAllowedSessionIds(
              parsed.allowedSessionIds.filter((item): item is string => typeof item === 'string'),
            );
          }
        }
      }
    } catch {
      // Missing or uninitialized policy file is normal on first write.
    }
  }
  const resolvedPolicy =
    policy === undefined && existingPolicy !== undefined
      ? existingPolicy
      : normalizeAntigravitySubagentPolicy(policy);
  const resolvedAllowedIds =
    options.allowedSessionIds !== undefined
      ? normalizeAllowedSessionIds(options.allowedSessionIds)
      : existingAllowedIds;
  const payload: { policy: AntigravitySubagentPolicy; allowedSessionIds?: string[] } = {
    policy: resolvedPolicy,
    ...(resolvedAllowedIds !== undefined ? { allowedSessionIds: resolvedAllowedIds } : {}),
  };
  await writeOwnedFile(policyFile, JSON.stringify(payload) + '\n');
  return policyFile;
}

/**
 * Install a fail-closed deny-all workspace PreToolUse hook BEFORE spawning a prewarmed `agy acp`
 * process so the prewarm window never runs without a hook. Replaced atomically upon `activateSession`.
 */
export async function prepareAntigravityPrewarmHook(
  cwd: string,
): Promise<{ hookScript: string; hooksFile: string }> {
  if (!path.isAbsolute(cwd)) {
    throw makeError('INVALID_CONFIG', 'Antigravity prewarm hook requires an absolute owned runtime directory.');
  }
  const cwdStat = await fs.lstat(cwd).catch(() => null);
  if (!cwdStat?.isDirectory() || cwdStat.isSymbolicLink()) {
    throw makeError('INVALID_CONFIG', 'Antigravity runtime directory must be an ordinary directory.');
  }
  const homeRoot = path.join(cwd, '.cns-agy-home');
  const agentsDir = path.join(cwd, '.agents');
  await ensureOwnedDir(homeRoot);
  await ensureOwnedDir(agentsDir);
  const hookScript = path.join(homeRoot, 'pre-tool-hook.mjs');
  const hooksFile = path.join(agentsDir, 'hooks.json');
  const scriptSource = [
    `import fs from 'node:fs';`,
    `let raw = '';`,
    `try { raw = fs.readFileSync(0, 'utf8'); } catch { process.exit(2); }`,
    `let input;`,
    `try { input = JSON.parse(raw); } catch { process.exit(2); }`,
    `if (!input || typeof input !== 'object' || Array.isArray(input)) process.exit(2);`,
    `process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'Antigravity prewarm runtime has no active Crossnode session authorization yet.' }) + '\\n');`,
    '',
  ].join('\n');
  const hooksConfig = {
    hooks: {
      PreToolUse: [
        {
          matcher: '.*',
          hooks: [
            {
              type: 'command',
              command: `"${process.execPath}" "${hookScript}"`,
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
  await writeOwnedFile(hookScript, scriptSource);
  await writeOwnedFile(hooksFile, JSON.stringify(hooksConfig, null, 2) + '\n');
  return { hookScript, hooksFile };
}

type HookOptions = {
  webSearch?: 'live' | 'disabled';
  subagentPolicy?: AntigravitySubagentPolicy;
  mcpSchemaRoot?: string;
  brainRoot?: string;
  stagedMediaDir?: string;
  allowedSessionIds?: readonly string[];
  swarm?: SwarmRuntimeControls;
};

const mcpDispatchers = ['call_mcp_tool', 'list_resources', 'read_resource'];
const mcpToolSuffix = /^[A-Za-z0-9_-]{1,128}$/;
const schemaExtensions = ['.json', '.md'];
const spillFile = /^([A-Za-z0-9_-]{8,128})[/\\]\.system_generated[/\\]steps[/\\][0-9]{1,8}[/\\](?:output\.txt|media_[0-9]{1,4}\.(?:png|jpg|jpeg|webp|gif|pdf|mp4|mov|webm|mp3|wav|ogg|m4a|flac|txt|json))$/i;
const stagedMediaFile = /^[a-f0-9]{64}\.(?:mp4|mov|webm|mp3|wav|ogg|m4a|flac|pdf|png|jpg|jpeg|webp|gif)$/i;

/** One allowlist for the installed PreToolUse hook and the ACP completion observer. */
function hookAllowlist(allowedMcpServers: readonly string[], options: HookOptions) {
  const servers = [...new Set(allowedMcpServers.filter(name => validId(name)))];
  const prefixes = servers.map(name => 'mcp_' + name.replace(/[^A-Za-z0-9_]/g, '_') + '_');
  const mcpSchemaDirs = options.mcpSchemaRoot
    ? servers.map(name => path.resolve(options.mcpSchemaRoot!, name))
    : [];
  const brainRoot = options.brainRoot ? path.resolve(options.brainRoot) : null;
  const swarmEnforced = options.swarm !== undefined;
  const swarmWorker = options.swarm?.role === 'worker';
  const swarmUnattended = options.swarm?.unattended === true;
  const builtins = [
    ...SAFE_ANTIGRAVITY_BUILTINS.filter(tool => {
      if (swarmWorker && (tool === 'invoke_subagent' || tool === 'send_message')) {
        return false;
      }
      if (swarmEnforced && (tool === 'define_subagent' || tool === 'manage_subagents')) {
        return false;
      }
      if (swarmUnattended && tool === 'ask_question') {
        return false;
      }
      return true;
    }),
    ...(options.webSearch === 'disabled' ? [] : ['search_web']),
  ];
  return {
    servers, prefixes, mcpSchemaDirs, brainRoot, swarmEnforced, swarmWorker, swarmUnattended, builtins,
    stagedMediaDir: options.stagedMediaDir,
    get allowedSessionIds() { return options.allowedSessionIds; },
  };
}

type Allowlist = ReturnType<typeof hookAllowlist>;

function ownedRead(allowed: Allowlist, raw: string): boolean {
  try {
    const target = raw.startsWith('file://') ? fileURLToPath(raw) : raw;
    if (!path.isAbsolute(target) || /[\x00-\x1f\x7f]/.test(target) || !lstatSync(target).isFile()) return false;
    const file = realpathSync(target);
    if (schemaExtensions.includes(path.extname(file).toLowerCase())) {
      for (const dir of allowed.mcpSchemaDirs) {
        try {
          const rel = path.relative(realpathSync(dir), file);
          if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !/[\\/]/.test(rel)) return true;
        } catch { /* An unused server may have no local schema directory. */ }
      }
    }
    if (allowed.stagedMediaDir) {
      try {
        if (lstatSync(allowed.stagedMediaDir).isDirectory() &&
            stagedMediaFile.test(path.relative(realpathSync(allowed.stagedMediaDir), file))) return true;
      } catch { /* The staging directory is created only when media is requested. */ }
    }
    if (!allowed.brainRoot) return false;
    const match = spillFile.exec(path.relative(realpathSync(allowed.brainRoot), file));
    return !!match && (allowed.allowedSessionIds?.includes(match[1]!) ?? true);
  } catch { return false; }
}

/** Terminal ACP updates can omit both name and input. Keep only policy-relevant fields per turn. */
export function createAntigravityToolObserver(servers: readonly string[], options: HookOptions) {
  const allowed = hookAllowlist(servers, options);
  const calls = new Map<string, { name?: string; server?: string; file?: string; type?: string; workspace?: string; completed?: boolean }>();
  return (session: string, update: ObjectValue): boolean => {
    if ((update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') ||
        typeof update.toolCallId !== 'string') return false;
    const key = JSON.stringify([session, update.toolCallId]);
    // A repeated terminal update may carry only the ID. Retain the original identity
    // for this turn, without trusting a later rename or hiding a new tool_call.
    const previous = calls.get(key);
    const call = previous?.completed && update.sessionUpdate === 'tool_call' ? {} : previous ?? {};
    if (typeof update.name === 'string' && update.name) {
      call.name = call.name === undefined || call.name === update.name ? update.name : '';
    }
    // Some ACP frames provide structured args alongside an empty or partial rawInput.
    // Fill individual fields from args first, keeping explicit rawInput values authoritative.
    for (const args of [update.args, update.rawInput]) {
      if (!record(args)) continue;
      if (typeof args.ServerName === 'string') call.server = args.ServerName;
      if (typeof args.Path === 'string') call.file = args.Path;
      else if (typeof args.path === 'string') call.file = args.path;
      call.type = readArgString(args, ['TypeName', 'typeName', 'type_name']) || call.type;
      call.workspace = readArgString(args, ['Workspace', 'workspace']) || call.workspace;
    }
    if (update.status !== 'completed') {
      if (update.status === 'pending' || update.status === 'in_progress' || !update.status) {
        call.completed = false;
        calls.set(key, call);
      } else calls.delete(key);
      return false;
    }
    if (call.completed && !update.name && !record(update.args) && !record(update.rawInput)) return false;
    call.completed = true;
    calls.set(key, call);
    const name = call.name ?? '';
    if (update.isError === true) return false;
    if (allowed.prefixes.some(prefix => name.startsWith(prefix) && mcpToolSuffix.test(name.slice(prefix.length)))) return false;
    if (mcpDispatchers.includes(name)) return !allowed.servers.includes(call.server ?? '');
    if (name === 'read_file') return !ownedRead(allowed, call.file ?? '');
    if (name === 'invoke_subagent') {
      if (isImageGeneratorType(call.type) || isInvokeSubagentHookDenial(update)) return false;
      const type = (call.type ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      if (options.subagentPolicy === 'off' || MCP_LESS_ANTIGRAVITY_SUBAGENTS.some(t => t === type) ||
          (call.workspace && call.workspace.toLowerCase() !== 'inherit')) return true;
    }
    return !allowed.builtins.includes(name);
  };
}

/**
 * Install a fail-closed workspace PreToolUse hook inside Crossnode's owned runtime directory.
 * agy 1.5.x does not forward subagent session/request_permission over ACP, so settings.json
 * uses toolPermission: "always-proceed" while this hook enforces the strict crossnode_only
 * allowlist uniformly for both the root session and every nested subagent.
 */
export async function prepareAntigravityCrossnodeHook(
  cwd: string,
  allowedMcpServers: readonly string[],
  options: HookOptions = {},
): Promise<{ hookScript: string; hooksFile: string; policyFile: string }> {
  if (!path.isAbsolute(cwd)) {
    throw makeError('INVALID_CONFIG', 'Antigravity hook requires an absolute owned runtime directory.');
  }
  if (options.mcpSchemaRoot !== undefined && !path.isAbsolute(options.mcpSchemaRoot)) {
    throw makeError('INVALID_CONFIG', 'Antigravity hook MCP schema root must be an absolute path.');
  }
  if (options.brainRoot !== undefined && !path.isAbsolute(options.brainRoot)) {
    throw makeError('INVALID_CONFIG', 'Antigravity hook brain root must be an absolute path.');
  }
  const cwdStat = await fs.lstat(cwd).catch(() => null);
  if (!cwdStat?.isDirectory() || cwdStat.isSymbolicLink()) {
    throw makeError('INVALID_CONFIG', 'Antigravity runtime directory must be an ordinary directory.');
  }
  if (options.stagedMediaDir !== undefined && !path.isAbsolute(options.stagedMediaDir)) {
    throw makeError('INVALID_CONFIG', 'Antigravity hook staged media directory must be an absolute path.');
  }
  const stagedMediaDir = path.resolve(options.stagedMediaDir ?? path.join(cwd, '.cns-agy-home', 'staged-media'));
  const { servers, prefixes, mcpSchemaDirs, brainRoot, swarmEnforced, swarmWorker, swarmUnattended, builtins } =
    hookAllowlist(allowedMcpServers, options);

  const homeRoot = path.join(cwd, '.cns-agy-home');
  const agentsDir = path.join(cwd, '.agents');
  await ensureOwnedDir(homeRoot);
  await ensureOwnedDir(agentsDir);

  const hookScript = path.join(homeRoot, 'pre-tool-hook.mjs');
  const hooksFile = path.join(agentsDir, 'hooks.json');
  const policyFile = await writeAntigravitySubagentPolicy(
    cwd,
    swarmWorker ? 'off' : options.subagentPolicy,
    options.allowedSessionIds !== undefined ? { allowedSessionIds: options.allowedSessionIds } : {},
  );

  const scriptSource = [
    `import fs from 'node:fs';`,
    `import path from 'node:path';`,
    `import { fileURLToPath } from 'node:url';`,
    `const ALLOWED_SERVERS = new Set(${JSON.stringify(servers)});`,
    `const ALLOWED_MCP_PREFIXES = ${JSON.stringify(prefixes)};`,
    `const ALLOWED_MCP_SCHEMA_DIRS = ${JSON.stringify(mcpSchemaDirs)};`,
    `const ALLOWED_BRAIN_ROOT = ${JSON.stringify(brainRoot)};`,
    `const ALLOWED_STAGED_MEDIA_DIR = ${JSON.stringify(stagedMediaDir)};`,
    `const ALLOWED_BUILTINS = new Set(${JSON.stringify(builtins)});`,
    `const MCP_LESS_SUBAGENTS = new Set(${JSON.stringify(MCP_LESS_ANTIGRAVITY_SUBAGENTS)});`,
    `const SWARM_ENFORCED = ${JSON.stringify(swarmEnforced)};`,
    `const SWARM_WORKER = ${JSON.stringify(swarmWorker)};`,
    `const SWARM_UNATTENDED = ${JSON.stringify(swarmUnattended)};`,
    `const SWARM_DENIED_TOOLS = new Set(['define_subagent', ...(SWARM_WORKER ? ['send_message'] : []), 'manage_subagents', 'run_workflow', 'schedule', 'swarm']);`,
    `const POLICY_FILE = ${JSON.stringify(policyFile)};`,
    `const TOOL_REDIRECT_REASONS = ${JSON.stringify(buildEmbeddedRedirectReasonMap())};`,
    `const DENY_DEFAULT = 'Native local tools are disabled in Crossnode; use Crossnode MCP tools instead.';`,
    `const denyWithRedirect = (toolName) => {`,
    `  const raw = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';`,
    `  const key = raw.replace(/[\\s-]+/g, '_');`,
    `  const norm = raw.replace(/[^a-z0-9]+/g, '');`,
    `  return { decision: 'deny', reason: TOOL_REDIRECT_REASONS[key] || TOOL_REDIRECT_REASONS[norm] || DENY_DEFAULT };`,
    `};`,
    `let raw = '';`,
    `try { raw = fs.readFileSync(0, 'utf8'); } catch { process.exit(2); }`,
    `let input;`,
    `try { input = JSON.parse(raw); } catch { process.exit(2); }`,
    `if (!input || typeof input !== 'object' || Array.isArray(input)) process.exit(2);`,
    `const call = input.toolCall;`,
    `if (!call || typeof call !== 'object' || Array.isArray(call)) process.exit(2);`,
    `const name = typeof call.name === 'string' ? call.name : '';`,
    `const args = call.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args : {};`,
    `const readStringArg = (keys) => {`,
    `  for (const key of keys) {`,
    `    if (typeof args[key] === 'string') return args[key].trim();`,
    `  }`,
    `  const targets = new Set(keys.map(k => k.toLowerCase().replace(/[^a-z0-9]+/g, '')));`,
    `  for (const [k, v] of Object.entries(args)) {`,
    `    if (typeof v === 'string' && targets.has(k.toLowerCase().replace(/[^a-z0-9]+/g, ''))) return v.trim();`,
    `  }`,
    `  return '';`,
    `};`,
    `const readPolicyData = () => {`,
    `  try {`,
    `    const parsed = JSON.parse(fs.readFileSync(POLICY_FILE, 'utf8'));`,
    `    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { policy: 'balanced', allowedSessionIds: null };`,
    `    const policy = parsed.policy === 'off' || parsed.policy === 'aggressive' ? parsed.policy : 'balanced';`,
    `    const allowedSessionIds = Array.isArray(parsed.allowedSessionIds)`,
    `      ? parsed.allowedSessionIds.filter(id => typeof id === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(id))`,
    `      : null;`,
    `    return { policy, allowedSessionIds };`,
    `  } catch { return { policy: 'balanced', allowedSessionIds: null }; }`,
    `};`,
    `const readSubagentPolicy = () => SWARM_WORKER ? 'off' : readPolicyData().policy;`,
    `const isAllowedBrainSession = (realBrain, targetSessionId) => {`,
    `  const { allowedSessionIds } = readPolicyData();`,
    // Legacy stand-alone hooks can omit the scope. A scoped runtime must never fail open.
    `  if (!allowedSessionIds) return ${options.allowedSessionIds === undefined};`,
    `  if (allowedSessionIds.includes(targetSessionId)) return true;`,
    `  const visited = new Set(allowedSessionIds);`,
    `  const queue = allowedSessionIds.map(ownerId => ({ ownerId, depth: 0 }));`,
    `  while (queue.length > 0) {`,
    `    const { ownerId, depth } = queue.shift();`,
    `    if (depth >= 10) continue;`,
    `    const subDir = path.join(realBrain, ownerId, '.system_generated', 'subagents');`,
    `    let entries;`,
    `    try { entries = fs.readdirSync(subDir, { withFileTypes: true }); } catch { continue; }`,
    `    for (const entry of entries) {`,
    `      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;`,
    `      const metaPath = path.join(subDir, entry.name);`,
    `      let stat;`,
    `      try { stat = fs.lstatSync(metaPath); } catch { continue; }`,
    `      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) continue;`,
    `      let childId = entry.name.slice(0, -5);`,
    `      try {`,
    `        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));`,
    `        if (meta && typeof meta.conversationId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(meta.conversationId)) {`,
    `          childId = meta.conversationId;`,
    `        }`,
    `      } catch {}`,
    `      if (!/^[A-Za-z0-9_-]{8,128}$/.test(childId)) continue;`,
    `      if (childId === targetSessionId) return true;`,
    `      if (!visited.has(childId) && visited.size < 256) {`,
    `        visited.add(childId);`,
    `        queue.push({ ownerId: childId, depth: depth + 1 });`,
    `      }`,
    `    }`,
    `  }`,
    `  return false;`,
    `};`,
    `const resolveReadFilePath = () => {`,
    `  const rawCandidate = typeof args.Path === 'string' ? args.Path : typeof args.path === 'string' ? args.path : '';`,
    `  if (!rawCandidate || /[\\x00-\\x1f\\x7f]/.test(rawCandidate)) return '';`,
    `  let candidate = rawCandidate;`,
    `  if (rawCandidate.startsWith('file://')) {`,
    `    try { candidate = fileURLToPath(rawCandidate); } catch { return ''; }`,
    `  }`,
    `  if (!candidate || /[\\x00-\\x1f\\x7f]/.test(candidate)) return '';`,
    `  return candidate;`,
    `};`,
    `const isOwnedMcpSchemaRead = () => {`,
    `  if (name !== 'read_file' || !ALLOWED_MCP_SCHEMA_DIRS.length) return false;`,
    `  const rawPath = resolveReadFilePath();`,
    `  if (!rawPath || !path.isAbsolute(rawPath)) return false;`,
    `  let stat;`,
    `  try { stat = fs.lstatSync(rawPath); } catch { return false; }`,
    `  if (!stat.isFile() || stat.isSymbolicLink()) return false;`,
    `  let realTarget;`,
    `  try { realTarget = fs.realpathSync(rawPath); } catch { return false; }`,
    `  const ext = path.extname(realTarget).toLowerCase();`,
    `  if (!${JSON.stringify(schemaExtensions)}.includes(ext)) return false;`,
    `  for (const dir of ALLOWED_MCP_SCHEMA_DIRS) {`,
    `    let realDir;`,
    `    try { realDir = fs.realpathSync(dir); } catch { continue; }`,
    `    const rel = path.relative(realDir, realTarget);`,
    `    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes('/') && !rel.includes('\\\\')) return true;`,
    `  }`,
    `  return false;`,
    `};`,
    `const isOwnedSystemGeneratedOutputRead = () => {`,
    `  if (name !== 'read_file' || !ALLOWED_BRAIN_ROOT) return false;`,
    `  const rawPath = resolveReadFilePath();`,
    `  if (!rawPath || !path.isAbsolute(rawPath)) return false;`,
    `  let stat;`,
    `  try { stat = fs.lstatSync(rawPath); } catch { return false; }`,
    `  if (!stat.isFile() || stat.isSymbolicLink()) return false;`,
    `  let realBrain, realTarget;`,
    `  try { realBrain = fs.realpathSync(ALLOWED_BRAIN_ROOT); realTarget = fs.realpathSync(rawPath); } catch { return false; }`,
    `  const rel = path.relative(realBrain, realTarget);`,
    `  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;`,
    `  const match = ${spillFile}.exec(rel);`,
    `  return !!match && isAllowedBrainSession(realBrain, match[1]);`,
    `};`,
    `const isOwnedStagedMediaRead = () => {`,
    `  if (name !== 'read_file' || !ALLOWED_STAGED_MEDIA_DIR) return false;`,
    `  const rawPath = resolveReadFilePath();`,
    `  if (!rawPath || !path.isAbsolute(rawPath)) return false;`,
    `  let stat, dirStat;`,
    `  try { stat = fs.lstatSync(rawPath); dirStat = fs.lstatSync(ALLOWED_STAGED_MEDIA_DIR); } catch { return false; }`,
    `  if (!stat.isFile() || stat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;`,
    `  let realDir, realTarget;`,
    `  try { realDir = fs.realpathSync(ALLOWED_STAGED_MEDIA_DIR); realTarget = fs.realpathSync(rawPath); } catch { return false; }`,
    `  const rel = path.relative(realDir, realTarget);`,
    `  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes('/') || rel.includes('\\\\')) return false;`,
    `  return ${stagedMediaFile}.test(rel);`,
    `};`,
    `const isOwnedMcp =`,
    `  ALLOWED_MCP_PREFIXES.some(prefix => name.startsWith(prefix) && ${mcpToolSuffix}.test(name.slice(prefix.length))) ||`,
    `  (${JSON.stringify(mcpDispatchers)}.includes(name) &&`,
    `    typeof args.ServerName === 'string' && ALLOWED_SERVERS.has(args.ServerName));`,
    `let out = denyWithRedirect(name);`,
    `if (isOwnedMcp) {`,
    `  out = { decision: 'auto_approve', reason: 'Crossnode owned MCP bridge tool' };`,
    `} else if (isOwnedMcpSchemaRead()) {`,
    `  out = { decision: 'auto_approve', reason: 'Crossnode owned MCP lazy tool schema file' };`,
    `} else if (isOwnedSystemGeneratedOutputRead()) {`,
    `  out = { decision: 'auto_approve', reason: 'Antigravity truncated tool output spill file' };`,
    `} else if (isOwnedStagedMediaRead()) {`,
    `  out = { decision: 'auto_approve', reason: 'Crossnode host-authorized staged media file' };`,
    `} else if (name === 'invoke_subagent') {`,
    `  const typeName = readStringArg(['TypeName', 'typeName', 'type_name']);`,
    `  const normalizedType = typeName.toLowerCase().replace(/[^a-z0-9]+/g, '');`,
    `  const rawWorkspace = readStringArg(['Workspace', 'workspace']);`,
    `  if (normalizedType === 'imagegenerator') {`,
    `    out = { decision: 'allow' };`,
    `  } else if (SWARM_WORKER) {`,
    `    out = { decision: 'deny', reason: 'Native subagents are disabled for Swarm workers (only image-generator is permitted); coordinate via Crossnode MCP Swarm tools instead.' };`,
    `  } else {`,
    `    const policy = readSubagentPolicy();`,
    `    if (policy === 'off') {`,
    `      out = { decision: 'deny', reason: 'Subagent delegation is disabled by the current Crossnode subagent policy (off); complete the task directly using batched parallel Crossnode MCP tools.' };`,
    `    } else if (MCP_LESS_SUBAGENTS.has(normalizedType)) {`,
    `      out = { decision: 'deny', reason: 'Antigravity built-in "' + typeName + '" subagents cannot access Crossnode MCP tools (and native local tools are disabled in Crossnode); use TypeName="self" (which inherits Crossnode MCP; prefer Model="flash" for read-only scouts) or complete the task directly in the parent agent using batched Crossnode MCP tools instead.' };`,
    `    } else if (rawWorkspace && rawWorkspace.toLowerCase() !== 'inherit') {`,
    `      out = { decision: 'deny', reason: 'Antigravity subagents in Crossnode must use Workspace="inherit" (omit Workspace or set Workspace="inherit"); for isolated Git worktrees use Crossnode Swarm (swarm_spawn with workspace:"worktree").' };`,
    `    } else {`,
    `      out = { decision: 'allow' };`,
    `    }`,
    `  }`,
    `} else if (SWARM_ENFORCED && SWARM_DENIED_TOOLS.has(name)) {`,
    `  out = { decision: 'deny', reason: 'Native Antigravity orchestration tool "' + name + '" is disabled in Crossnode Swarm mode. ' + (TOOL_REDIRECT_REASONS[name] || 'Use Crossnode MCP Swarm tools instead.') };`,
    `} else if (SWARM_UNATTENDED && name === 'ask_question') {`,
    `  out = { decision: 'deny', reason: 'Unattended Swarm worker cannot prompt the user with ask_question; report blockers to @coordinator on the Swarm board.' };`,
    `} else if (ALLOWED_BUILTINS.has(name)) {`,
    `  out = { decision: 'allow' };`,
    `}`,
    `process.stdout.write(JSON.stringify(out) + '\\n');`,
    '',
  ].join('\n');

  const hooksConfig = {
    hooks: {
      PreToolUse: [
        {
          matcher: '.*',
          hooks: [
            {
              type: 'command',
              command: `"${process.execPath}" "${hookScript}"`,
              timeout: 10,
            },
          ],
        },
      ],
    },
  };

  await writeOwnedFile(hookScript, scriptSource);
  await writeOwnedFile(hooksFile, JSON.stringify(hooksConfig, null, 2) + '\n');
  return { hookScript, hooksFile, policyFile };
}

function tryJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    trimmed === 'true' ||
    trimmed === 'false' ||
    trimmed === 'null' ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function normalizeTranscriptArgs(raw: unknown): ObjectValue | undefined {
  if (!record(raw)) return undefined;
  const out: ObjectValue = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = tryJsonValue(value);
  }
  return out;
}

function cleanGenericContent(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const stripped = raw
    .replace(/^(?:(?:Created At|Completed At): [^\r\n]*\r?\n)+/gm, '')
    .trim();
  return stripped.slice(0, 4000);
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

async function readJsonFile(filePath: string): Promise<ObjectValue | null> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) return null;
    const parsed: unknown = JSON.parse(await fs.readFile(filePath, 'utf8'));
    return record(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function listJsonFiles(directory: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    return entries
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name)
      .sort();
  } catch {
    return [];
  }
}

interface ProvisionalSubagent {
  toolCallId: string;
  title: string;
  task?: string;
  model?: string | null;
  typeName: string;
  imageGenerator: boolean;
  startedAt: string;
  settled: boolean;
  linkedChildId?: string;
}

interface PendingTranscriptCall {
  callId: string;
  name: string;
  args?: ObjectValue;
}

interface TrackedChild {
  childId: string;
  parentId: string;
  title: string;
  task?: string;
  typeName?: string;
  imageGenerator: boolean;
  model?: string | null;
  status: NativeSubagentUpdate['status'];
  activity: string;
  output: string;
  startedAt: string;
  endedAt: string | null;
  attemptSeq: number;
  attemptId: string;
  attemptStartedAtMs: number;
  awaitingWakeupBoundary: boolean;
  aliases: Set<string>;
  canStop: boolean;
  observationState: SubagentObservationState;
  observationReason: string | null;
  nativeState: string;
  knownInboundMsgIds: Set<string>;
  knownOutboundMsgIds: Set<string>;
  seenWakeupCallIds: Set<string>;
  transcriptOffset: number;
  transcriptRemainder: string;
  pendingTranscriptCalls: PendingTranscriptCall[];
  replyObservedInAttempt: boolean;
  idleObservedInAttempt: boolean;
  imageCollectedInAttempt: boolean;
  activeInCurrentTurn: boolean;
  cancelledByUser: boolean;
}

export interface AntigravitySubagentTrackerOptions {
  brainBaseDir: string;
  rootSessionId: string;
  emit: (event: ObjectValue) => void;
  sendCancelChild: (childSessionId: string) => void;
  onMediaPath?: (childId: string, filePath: string) => void;
  onAllowedSessionsChanged?: (allowedSessionIds: string[]) => void | Promise<void>;
  pollIntervalMs?: number;
  unlinkedGraceMs?: number;
}

export type AntigravityImageWaitOutcome = 'collected' | 'stopped' | 'timeout' | 'closed';
export type AntigravitySubagentWaitOutcome = 'settled' | 'stopped' | 'timeout' | 'closed';

/**
 * Fuses Antigravity ACP tool calls (`invoke_subagent`, `send_message`, `manage_subagents`),
 * forward-compatible ACP child frames, and `brain/<id>/.system_generated/` on-disk state
 * into authoritative Crossnode subagent lifecycle, step, and per-child cancellation controls.
 */
export class AntigravitySubagentTracker {
  private readonly brainBaseDir: string;
  private readonly rootSessionId: string;
  private readonly emit: (event: ObjectValue) => void;
  private readonly sendCancelChild: (childSessionId: string) => void;
  private readonly onMediaPath?: (childId: string, filePath: string) => void;
  private readonly onAllowedSessionsChanged?: (allowedSessionIds: string[]) => void | Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly unlinkedGraceMs: number;

  private readonly provisionalByToolCall = new Map<string, ProvisionalSubagent>();
  private readonly children = new Map<string, TrackedChild>();
  private readonly aliasToChildId = new Map<string, string>();
  private readonly seededByAnyId = new Map<string, SeededSubagent>();
  private readonly unlinkedFirstSeen = new Map<string, number>();

  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private syncInFlight: Promise<void> | undefined;
  private syncPendingOptions: { forceUnlinked?: boolean; baselineOnly?: boolean } | undefined;
  private lastAllowedSessionsKey = '';

  constructor(options: AntigravitySubagentTrackerOptions) {
    this.brainBaseDir = options.brainBaseDir;
    this.rootSessionId = options.rootSessionId;
    this.emit = options.emit;
    this.sendCancelChild = options.sendCancelChild;
    this.onMediaPath = options.onMediaPath;
    this.onAllowedSessionsChanged = options.onAllowedSessionsChanged;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.unlinkedGraceMs = options.unlinkedGraceMs ?? DEFAULT_UNLINKED_GRACE_MS;
  }

  getAllowedSessionIds(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (candidate: string) => {
      if (!validId(candidate) || !/^[A-Za-z0-9_-]{8,128}$/.test(candidate) || seen.has(candidate)) return;
      seen.add(candidate);
      out.push(candidate);
    };
    push(this.rootSessionId);
    for (const childId of this.children.keys()) push(childId);
    return out;
  }

  private notifyAllowedSessionsIfChanged() {
    if (!this.onAllowedSessionsChanged) return;
    const ids = this.getAllowedSessionIds();
    const key = ids.join('\n');
    if (key === this.lastAllowedSessionsKey) return;
    this.lastAllowedSessionsKey = key;
    void Promise.resolve(this.onAllowedSessionsChanged(ids)).catch(() => {});
  }

  /** Seed verified ancestry from Coordinator DB on cold resume without republishing stale cards. */
  seedKnownSubagents(entries: readonly SeededSubagent[] | undefined) {
    if (!entries?.length) return;
    for (const entry of entries) {
      if (!validId(entry.native_id) || entry.native_id === this.rootSessionId) continue;
      this.seededByAnyId.set(entry.native_id, entry);
      for (const alias of entry.aliases ?? []) {
        if (validId(alias) && alias !== this.rootSessionId) this.seededByAnyId.set(alias, entry);
      }
    }
    // Also register seeded records directly so send_message / isKnownChildSession work even before disk sync.
    for (const entry of entries) {
      if (!validId(entry.native_id) || entry.native_id === this.rootSessionId) continue;
      const existing = this.resolveChild(entry.native_id) ??
        (entry.aliases ?? []).map(a => this.resolveChild(a)).find(Boolean);
      if (existing) {
        this.bindAlias(entry.native_id, existing.childId);
        for (const alias of entry.aliases ?? []) this.bindAlias(alias, existing.childId);
        continue;
      }
      const settledStatus = entry.status && subagentTerminal(entry.status) ? entry.status : 'unknown';
      const parentId = validId(entry.parent_native_id) ? entry.parent_native_id : this.rootSessionId;
      const child = this.createChildRecord(entry.native_id, parentId, {
        title: cleanLabel(entry.title) ?? entry.native_id,
        ...(entry.task ? { task: cleanText(entry.task, 4000) } : {}),
        ...(entry.model !== undefined ? { model: entry.model } : {}),
        status: settledStatus,
        attemptSeq: entry.attempt_seq ?? 1,
        attemptId: entry.attempt_id ?? `${entry.native_id}:1`,
        canStop: false,
        observationState: settledStatus === 'unknown' ? 'detached' : 'ended',
        observationReason: settledStatus === 'unknown' ? 'SUBAGENT_RESULT_UNCONFIRMED' : null,
        activeInCurrentTurn: false,
        aliases: entry.aliases ?? [],
      });
      this.children.set(child.childId, child);
    }
    this.notifyAllowedSessionsIfChanged();
  }

  /** Baseline existing brain/ children, messages, and transcript offsets so resumed turns never replay history. */
  async baselineBrain(): Promise<void> {
    await this.syncBrain({ baselineOnly: true, forceUnlinked: true });
  }

  beginTurn() {
    this.provisionalByToolCall.clear();
    this.unlinkedFirstSeen.clear();
    for (const child of this.children.values()) {
      child.activeInCurrentTurn = !subagentTerminal(child.status);
    }
    this.startPolling();
  }

  startPolling() {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.syncBrain();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  stopPolling() {
    if (!this.pollTimer) return;
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  close() {
    this.stopPolling();
  }

  isKnownChildSession(sessionId: unknown): boolean {
    if (!validId(sessionId) || sessionId === this.rootSessionId) return false;
    return this.children.has(sessionId) || this.aliasToChildId.has(sessionId);
  }

  resolveChild(nativeOrAliasId: unknown): TrackedChild | undefined {
    if (!validId(nativeOrAliasId)) return undefined;
    const canonical = this.aliasToChildId.get(nativeOrAliasId) ?? nativeOrAliasId;
    return this.children.get(canonical);
  }

  private bindAlias(alias: string | undefined, childId: string) {
    if (!alias || alias === childId || alias === this.rootSessionId) return;
    this.aliasToChildId.set(alias, childId);
    const child = this.children.get(childId);
    if (child) child.aliases.add(alias);
  }

  private hasUnlinkedProvisional(): boolean {
    for (const prov of this.provisionalByToolCall.values()) {
      if (!prov.settled && !prov.linkedChildId) return true;
    }
    return false;
  }

  private createChildRecord(
    childId: string,
    parentId: string,
    init: {
      title: string;
      task?: string;
      typeName?: string;
      imageGenerator?: boolean;
      model?: string | null;
      status: NativeSubagentUpdate['status'];
      attemptSeq: number;
      attemptId: string;
      startedAt?: string;
      canStop: boolean;
      observationState: SubagentObservationState;
      observationReason: string | null;
      activeInCurrentTurn: boolean;
      nativeState?: string;
      aliases?: readonly string[];
    },
  ): TrackedChild {
    const startedAt = init.startedAt ?? new Date().toISOString();
    const child: TrackedChild = {
      childId,
      parentId,
      title: init.title,
      ...(init.task ? { task: init.task } : {}),
      ...(init.typeName ? { typeName: init.typeName } : {}),
      imageGenerator: Boolean(init.imageGenerator || isImageGeneratorType(init.typeName)),
      ...(init.model !== undefined ? { model: init.model } : {}),
      status: init.status,
      activity: '',
      output: '',
      startedAt,
      endedAt: subagentTerminal(init.status) ? startedAt : null,
      attemptSeq: init.attemptSeq,
      attemptId: init.attemptId,
      attemptStartedAtMs: parseTimestampMs(startedAt) ?? Date.now(),
      awaitingWakeupBoundary: false,
      aliases: new Set<string>(),
      canStop: init.canStop,
      observationState: init.observationState,
      observationReason: init.observationReason,
      nativeState: init.nativeState ?? 'SUBAGENT_STATE_ALIVE',
      knownInboundMsgIds: new Set<string>(),
      knownOutboundMsgIds: new Set<string>(),
      seenWakeupCallIds: new Set<string>(),
      transcriptOffset: 0,
      transcriptRemainder: '',
      pendingTranscriptCalls: [],
      replyObservedInAttempt: false,
      idleObservedInAttempt: false,
      imageCollectedInAttempt: false,
      activeInCurrentTurn: init.activeInCurrentTurn,
      cancelledByUser: false,
    };
    for (const alias of init.aliases ?? []) {
      if (validId(alias) && alias !== childId && alias !== this.rootSessionId) {
        child.aliases.add(alias);
        this.aliasToChildId.set(alias, childId);
      }
    }
    return child;
  }

  private publishProvisional(
    prov: ProvisionalSubagent,
    status: NativeSubagentUpdate['status'],
    patch: {
      activity?: string;
      observation_state?: SubagentObservationState;
      observation_reason?: string | null;
    } = {},
  ) {
    const params: NativeSubagentUpdate = {
      provider: 'antigravity',
      native_id: prov.toolCallId,
      parent_native_id: this.rootSessionId,
      root_native_id: this.rootSessionId,
      attempt_id: prov.toolCallId,
      attempt_seq: 1,
      title: prov.title,
      ...(prov.task ? { task: prov.task } : {}),
      ...(prov.model !== undefined ? { model: prov.model } : {}),
      status,
      ...(patch.activity !== undefined ? { activity: patch.activity } : {}),
      started_at: prov.startedAt,
      ended_at: subagentTerminal(status) ? new Date().toISOString() : null,
      can_stop: false,
      observation_state: patch.observation_state ?? (subagentTerminal(status) ? (status === 'unknown' ? 'detached' : 'ended') : 'live'),
      observation_reason: patch.observation_reason ?? null,
    };
    this.emit({ method: 'crossnode/subagent', params });
  }

  private publishChild(child: TrackedChild) {
    const aliases = [...child.aliases].filter(alias => alias !== child.childId).slice(0, 32);
    const params: NativeSubagentUpdate = {
      provider: 'antigravity',
      native_id: child.childId,
      parent_native_id: child.parentId,
      root_native_id: this.rootSessionId,
      attempt_id: child.attemptId,
      attempt_seq: child.attemptSeq,
      ...(aliases.length ? { aliases } : {}),
      title: child.title,
      ...(child.task ? { task: child.task } : {}),
      ...(child.model !== undefined ? { model: child.model } : {}),
      status: child.status,
      activity: child.activity,
      ...(child.output ? { output: child.output } : {}),
      started_at: child.startedAt,
      ended_at: child.endedAt,
      can_stop: subagentTerminal(child.status) ? false : child.canStop,
      observation_state: child.observationState,
      observation_reason: child.observationReason,
    };
    this.emit({ method: 'crossnode/subagent', params });
  }

  private emitChildAcpUpdate(child: TrackedChild, update: ObjectValue) {
    this.emit({
      method: 'crossnode/subagentEvent',
      params: {
        provider: 'antigravity',
        native_id: child.childId,
        parent_native_id: child.parentId,
        root_native_id: this.rootSessionId,
        event: {
          method: 'session/update',
          params: {
            sessionId: child.childId,
            update,
          },
        },
      },
    });
  }

  private startNextAttempt(
    child: TrackedChild,
    attemptId: string,
    options: { activity?: string; startedAt?: string; awaitingBoundary?: boolean } = {},
  ) {
    child.attemptSeq += 1;
    child.attemptId = attemptId;
    child.attemptStartedAtMs = parseTimestampMs(options.startedAt) ?? Date.now();
    child.awaitingWakeupBoundary = Boolean(options.awaitingBoundary);
    child.status = 'running';
    child.endedAt = null;
    child.canStop = true;
    child.activeInCurrentTurn = true;
    child.cancelledByUser = false;
    child.replyObservedInAttempt = false;
    child.idleObservedInAttempt = false;
    child.imageCollectedInAttempt = false;
    child.pendingTranscriptCalls = [];
    child.output = '';
    child.activity = options.activity ?? '';
    child.observationState = 'live';
    child.observationReason = null;
    this.publishChild(child);
  }

  /** Observe parent ACP tool_call / tool_call_update for invoke_subagent, send_message, manage_subagents. */
  observeParentToolUpdate(toolName: string, update: ObjectValue) {
    if (!validId(update.toolCallId)) return;
    const toolCallId = update.toolCallId;
    const raw = record(update.rawInput) ? update.rawInput : record(update.args) ? update.args : {};

    if (toolName === 'invoke_subagent') {
      const subType = readArgString(raw, ['TypeName', 'typeName', 'type_name']);
      const subRole = readArgString(raw, ['Role', 'role']);
      const subPrompt = cleanText(readArgString(raw, ['Prompt', 'prompt']), 4000);
      const rawModel = readArgString(raw, ['Model', 'model']);
      const subModel =
        rawModel && rawModel.toLowerCase() !== 'inherit'
          ? rawModel.slice(0, 200)
          : undefined;
      const isImgGen = isImageGeneratorType(subType);
      const launchRejected =
        update.status === 'failed' ||
        update.status === 'cancelled' ||
        update.status === 'canceled' ||
        update.isError === true ||
        (update.status === 'completed' && isInvokeSubagentHookDenial(update));

      const linked = this.resolveChild(toolCallId);
      if (linked) {
        let changed = false;
        if (!linked.task && subPrompt) { linked.task = subPrompt; changed = true; }
        if (linked.model === undefined && subModel) { linked.model = subModel; changed = true; }
        if (isImgGen && !linked.imageGenerator) { linked.imageGenerator = true; changed = true; }
        if (launchRejected && !subagentTerminal(linked.status)) {
          linked.status = 'failed';
          linked.canStop = false;
          linked.endedAt = new Date().toISOString();
          linked.observationState = 'ended';
          linked.observationReason = null;
          changed = true;
        }
        if (changed) this.publishChild(linked);
        void this.syncBrain();
        return;
      }

      const existing = this.provisionalByToolCall.get(toolCallId);
      const subTitle = cleanLabel(subRole) ?? cleanLabel(subType) ?? existing?.title ?? 'Subagent';
      if (!existing) {
        const prov: ProvisionalSubagent = {
          toolCallId,
          title: subTitle,
          ...(subPrompt ? { task: subPrompt } : {}),
          ...(subModel ? { model: subModel } : {}),
          typeName: subType,
          imageGenerator: isImgGen,
          startedAt: new Date().toISOString(),
          settled: false,
        };
        this.provisionalByToolCall.set(toolCallId, prov);
        this.publishProvisional(prov, 'running');
      } else {
        if (subRole || subType) existing.title = subTitle;
        if (subPrompt && !existing.task) existing.task = subPrompt;
        if (subModel && !existing.model) existing.model = subModel;
        if (subType && !existing.typeName) existing.typeName = subType;
        if (isImgGen) existing.imageGenerator = true;
      }
      const current = this.provisionalByToolCall.get(toolCallId)!;
      // invoke_subagent is asynchronous in agy 1.5.x: tool_call_update(completed) only confirms
      // launch, NEVER subagent completion. Settle immediately only on explicit launch failure,
      // cancellation, or a PreToolUse hook denial payload.
      if (launchRejected && !current.settled) {
        current.settled = true;
        this.publishProvisional(current, 'failed', { observation_state: 'ended', observation_reason: null });
      } else {
        void this.syncBrain();
      }
      return;
    }

    if (toolName === 'send_message') {
      const recipient = validId(raw.Recipient) ? raw.Recipient : validId(raw.recipient) ? raw.recipient : undefined;
      if (!recipient) return;
      const child = this.resolveChild(recipient);
      if (child && update.status !== 'failed') {
        if (!child.seenWakeupCallIds.has(toolCallId)) {
          child.seenWakeupCallIds.add(toolCallId);
          if (subagentTerminal(child.status) || child.attemptId !== toolCallId) {
            this.startNextAttempt(child, toolCallId, {
              activity: '已唤醒子任务',
              awaitingBoundary: true,
            });
          }
        }
      }
      void this.syncBrain();
      return;
    }

    if (toolName === 'manage_subagents') {
      const action = typeof raw.Action === 'string' ? raw.Action : typeof raw.action === 'string' ? raw.action : '';
      if (action === 'kill' || action === 'kill_all') {
        void this.syncBrain();
      }
    }
  }

  /** Forward-compatible handler if a future agy build emits ACP `subagent_update` on the parent stream. */
  observeAcpSubagentUpdate(update: ObjectValue) {
    const childId =
      (validId(update.subagentSessionId) ? update.subagentSessionId : undefined) ??
      (validId(update.childSessionId) ? update.childSessionId : undefined) ??
      (validId(update.conversationId) ? update.conversationId : undefined);
    if (!childId || childId === this.rootSessionId) return;
    const parentId =
      (validId(update.parentSessionId) ? update.parentSessionId : undefined) ?? this.rootSessionId;
    const toolCallId = validId(update.toolCallId) ? update.toolCallId : undefined;
    let child = this.children.get(childId);
    if (!child) {
      const prov = toolCallId ? this.provisionalByToolCall.get(toolCallId) : undefined;
      if (prov && !prov.linkedChildId) prov.linkedChildId = childId;
      child = this.createChildRecord(childId, parentId, {
        title: cleanLabel(update.role) ?? cleanLabel(update.title) ?? prov?.title ?? 'Subagent',
        task: cleanText(update.task ?? update.prompt, 4000) ?? prov?.task,
        typeName: typeof update.typeName === 'string' ? update.typeName : prov?.typeName,
        imageGenerator: Boolean(prov?.imageGenerator || isImageGeneratorType(update.typeName)),
        model: cleanLabel(update.model) ?? prov?.model,
        status: 'running',
        attemptSeq: 1,
        attemptId: prov?.toolCallId ?? toolCallId ?? `${childId}:1`,
        startedAt: prov?.startedAt,
        canStop: true,
        observationState: 'live',
        observationReason: null,
        activeInCurrentTurn: true,
        aliases: toolCallId ? [toolCallId] : [],
      });
        this.children.set(childId, child);
        this.notifyAllowedSessionsIfChanged();
    } else if (toolCallId) {
      this.bindAlias(toolCallId, childId);
    }

    const rawStatus = typeof update.status === 'string' ? update.status.toLowerCase() : '';
    const mapped: NativeSubagentUpdate['status'] | undefined =
      rawStatus === 'running' || rawStatus === 'in_progress' || rawStatus === 'started'
        ? 'running'
        : rawStatus === 'completed' || rawStatus === 'done'
          ? 'completed'
          : rawStatus === 'failed' || rawStatus === 'error'
            ? 'failed'
            : rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'killed'
              ? 'cancelled'
              : undefined;
    if (mapped && (!subagentTerminal(child.status) || subagentTerminal(mapped))) {
      child.status = mapped;
      if (subagentTerminal(mapped)) {
        child.canStop = false;
        child.endedAt ??= new Date().toISOString();
        child.observationState = 'ended';
        child.observationReason = null;
      } else {
        child.canStop = true;
        child.activeInCurrentTurn = true;
        child.observationState = 'live';
        child.observationReason = null;
      }
    }
    const output = cleanText(update.output ?? update.summary, 16000);
    if (output) child.output = output;
    const activity = cleanLabel(update.activity);
    if (activity) child.activity = activity;
    this.publishChild(child);
  }

  /** Forward-compatible handler if a future agy build routes child `session/update` frames over ACP. */
  observeAcpChildUpdate(childSessionId: string, update: ObjectValue) {
    const child = this.resolveChild(childSessionId);
    if (!child) return;
    if (['tool_call', 'tool_call_update'].includes(String(update.sessionUpdate ?? ''))) {
      const name = cleanLabel(update.name) ?? cleanLabel(update.title);
      if (name) child.activity = name.replace(/^mcp_crossnode_/, '');
      this.emitChildAcpUpdate(child, update);
      this.publishChild(child);
      return;
    }
    if (update.sessionUpdate === 'agent_message_chunk' && record(update.content) && typeof update.content.text === 'string') {
      child.output = (child.output + update.content.text).slice(-16000);
      this.publishChild(child);
    }
  }

  /** Integrate with AntigravityGeneratedImages when a generated image file lands on disk. */
  markImageCollected(toolCallIdOrNativeId: string) {
    const child = this.resolveChild(toolCallIdOrNativeId);
    if (child) {
      child.imageCollectedInAttempt = true;
      if (!subagentTerminal(child.status)) {
        child.status = 'completed';
        child.canStop = false;
        child.endedAt = new Date().toISOString();
        child.observationState = 'ended';
        child.observationReason = null;
        this.publishChild(child);
      }
      return;
    }
    const prov = this.provisionalByToolCall.get(toolCallIdOrNativeId);
    if (prov && !prov.settled) {
      prov.settled = true;
      this.publishProvisional(prov, 'completed', { observation_state: 'ended', observation_reason: null });
    }
  }

  hasActiveTrackedSubagents(includeImage = false): boolean {
    for (const child of this.children.values()) {
      if (child.activeInCurrentTurn && !subagentTerminal(child.status) && (includeImage || !child.imageGenerator)) {
        return true;
      }
    }
    return false;
  }

  activeTrackedSubagentCount(includeImage = false): number {
    let count = 0;
    for (const child of this.children.values()) {
      if (child.activeInCurrentTurn && !subagentTerminal(child.status) && (includeImage || !child.imageGenerator)) {
        count++;
      }
    }
    return count;
  }

  hasUnlinkedNonImageProvisional(): boolean {
    for (const prov of this.provisionalByToolCall.values()) {
      if (!prov.settled && !prov.linkedChildId && !prov.imageGenerator) return true;
    }
    return false;
  }

  async hasRootBrainDirectory(): Promise<boolean> {
    const stat = await fs.lstat(path.join(this.brainBaseDir, this.rootSessionId)).catch(() => null);
    return Boolean(stat?.isDirectory() && !stat.isSymbolicLink());
  }

  /** Cancel every currently running tracked child via per-child `session/cancel`. */
  cancelAllRunning(includeImage = false): number {
    let cancelled = 0;
    const now = new Date().toISOString();
    for (const child of this.children.values()) {
      if (!child.activeInCurrentTurn || subagentTerminal(child.status)) continue;
      if (!includeImage && child.imageGenerator) continue;
      try {
        this.sendCancelChild(child.childId);
      } catch {
        // Transport may already be closing; still mark child cancelled locally.
      }
      child.cancelledByUser = true;
      child.status = 'cancelled';
      child.canStop = false;
      child.endedAt = now;
      child.observationState = 'ended';
      child.observationReason = null;
      child.activity = '已停止子任务';
      this.publishChild(child);
      cancelled++;
    }
    return cancelled;
  }

  /**
   * Native per-subagent stop: sends ACP `session/cancel({ sessionId: childId })` for ONLY the
   * targeted child without cancelling the parent turn or sibling subagents.
   */
  async stopSubagent(nativeId: string, signal?: AbortSignal, expectedAttemptId?: string): Promise<void> {
    signal?.throwIfAborted();
    let child = this.resolveChild(nativeId);
    if (!child) {
      await this.syncBrain({ forceUnlinked: true });
      signal?.throwIfAborted();
      child = this.resolveChild(nativeId);
    }
    if (!child) {
      throw makeError(
        'SUBAGENT_UNAVAILABLE',
        'Antigravity subagent has no confirmed native child session ID yet.',
      );
    }
    if (expectedAttemptId && child.attemptId && expectedAttemptId !== child.attemptId) {
      throw makeError('ATTEMPT_MISMATCH', 'Antigravity subagent is running a different attempt.');
    }
    if (subagentTerminal(child.status)) {
      throw makeError('SUBAGENT_ALREADY_TERMINAL', 'Antigravity subagent is already finished.');
    }
    this.sendCancelChild(child.childId);
    child.cancelledByUser = true;
    child.status = 'cancelled';
    child.canStop = false;
    child.endedAt = new Date().toISOString();
    child.observationState = 'ended';
    child.observationReason = null;
    child.activity = '已停止子任务';
    this.publishChild(child);
  }

  async syncBrain(options: { forceUnlinked?: boolean; baselineOnly?: boolean } = {}): Promise<void> {
    if (this.syncInFlight) {
      this.syncPendingOptions = {
        forceUnlinked: Boolean(this.syncPendingOptions?.forceUnlinked || options.forceUnlinked),
        baselineOnly: Boolean(this.syncPendingOptions?.baselineOnly && options.baselineOnly),
      };
      await this.syncInFlight;
      if (this.syncInFlight) await this.syncInFlight;
      return;
    }
    let next: { forceUnlinked?: boolean; baselineOnly?: boolean } | undefined = options;
    const run = (async () => {
      while (next) {
        const current = next;
        next = undefined;
        this.syncPendingOptions = undefined;
        await this.scanBrainOnce(current).catch(() => {});
        if (this.syncPendingOptions) next = this.syncPendingOptions;
      }
    })();
    this.syncInFlight = run;
    try {
      await run;
    } finally {
      if (this.syncInFlight === run) this.syncInFlight = undefined;
    }
  }

  private async scanBrainOnce(options: { forceUnlinked?: boolean; baselineOnly?: boolean }): Promise<void> {
    const queue: Array<{ ownerId: string; depth: number }> = [{ ownerId: this.rootSessionId, depth: 0 }];
    const visitedOwners = new Set<string>([this.rootSessionId]);

    while (queue.length > 0) {
      const { ownerId, depth } = queue.shift()!;
      const ownerSystem = path.join(this.brainBaseDir, ownerId, '.system_generated');
      const subagentDir = path.join(ownerSystem, 'subagents');
      const subagentFiles = await listJsonFiles(subagentDir);

      const ownerMessages = await this.readConversationMessages(ownerId);
      const ownerMessagesBySender = new Map<string, typeof ownerMessages>();
      for (const msg of ownerMessages) {
        if (!msg.senderConversationId) continue;
        let list = ownerMessagesBySender.get(msg.senderConversationId);
        if (!list) ownerMessagesBySender.set(msg.senderConversationId, list = []);
        list.push(msg);
      }

      for (const file of subagentFiles) {
        if (this.children.size >= MAX_TRACKED_CHILDREN && !this.children.has(file.slice(0, -5))) continue;
        const meta = await readJsonFile(path.join(subagentDir, file));
        if (!meta) continue;
        const childId = validId(meta.conversationId) ? meta.conversationId : file.slice(0, -5);
        if (!validId(childId) || childId === this.rootSessionId || childId === ownerId) continue;

        const descriptor = record(meta.subagentDescriptor) ? meta.subagentDescriptor : {};
        const descType = typeof descriptor.typeName === 'string' ? descriptor.typeName.trim() : '';
        const descRole = typeof descriptor.role === 'string' ? descriptor.role.trim() : '';
        const nativeState = typeof meta.state === 'string' ? meta.state : 'SUBAGENT_STATE_ALIVE';

        const inboundMessages = await this.readConversationMessages(childId);
        let child = this.children.get(childId);

        // If a seeded record was stored under a provisional toolCallId (not childId), promote it to childId.
        if (!child) {
          const seededByAlias = this.aliasToChildId.get(childId);
          if (seededByAlias && seededByAlias !== childId) {
            const old = this.children.get(seededByAlias);
            if (old) {
              this.children.delete(seededByAlias);
              old.childId = childId;
              old.parentId = ownerId;
              old.aliases.add(seededByAlias);
              this.aliasToChildId.set(seededByAlias, childId);
              this.aliasToChildId.delete(childId);
              for (const alias of old.aliases) this.aliasToChildId.set(alias, childId);
              this.children.set(childId, old);
              child = old;
              this.notifyAllowedSessionsIfChanged();
            }
          }
        }

        if (!child) {
          const initialMsg = inboundMessages[0];
          const initialToolCallId = initialMsg?.toolCallId;
          const matchedProv =
            ownerId === this.rootSessionId && initialToolCallId
              ? this.provisionalByToolCall.get(initialToolCallId)
              : undefined;
          const canLinkProv = matchedProv && !matchedProv.linkedChildId;
          const seed =
            this.seededByAnyId.get(childId) ??
            (initialToolCallId ? this.seededByAnyId.get(initialToolCallId) : undefined);

          // Avoid duplicate cards if subagents/<childId>.json appeared slightly before messages/<msg>.json.
          if (
            !options.baselineOnly &&
            !options.forceUnlinked &&
            !canLinkProv &&
            !seed &&
            ownerId === this.rootSessionId &&
            this.hasUnlinkedProvisional() &&
            !initialToolCallId
          ) {
            const firstSeen = this.unlinkedFirstSeen.get(childId) ?? Date.now();
            this.unlinkedFirstSeen.set(childId, firstSeen);
            if (Date.now() - firstSeen < this.unlinkedGraceMs) continue;
          }
          this.unlinkedFirstSeen.delete(childId);

          if (canLinkProv) {
            matchedProv.linkedChildId = childId;
          }

          const title =
            cleanLabel(descRole) ??
            matchedProv?.title ??
            cleanLabel(seed?.title) ??
            cleanLabel(descType) ??
            'Subagent';
          const task =
            matchedProv?.task ??
            cleanText(initialMsg?.content, 4000) ??
            cleanText(seed?.task, 4000);
          const model = matchedProv?.model ?? seed?.model;
          const aliases = new Set<string>();
          if (canLinkProv) aliases.add(matchedProv.toolCallId);
          if (seed) {
            if (seed.native_id !== childId) aliases.add(seed.native_id);
            for (const alias of seed.aliases ?? []) if (alias !== childId) aliases.add(alias);
          }

          if (options.baselineOnly) {
            const baselineStatus: NativeSubagentUpdate['status'] =
              nativeState === 'SUBAGENT_STATE_KILLED'
                ? 'cancelled'
                : seed?.status && subagentTerminal(seed.status)
                  ? seed.status
                  : 'completed';
            child = this.createChildRecord(childId, ownerId, {
              title,
              ...(task ? { task } : {}),
              ...(descType ? { typeName: descType } : {}),
              imageGenerator: isImageGeneratorType(descType),
              ...(model !== undefined ? { model } : {}),
              status: baselineStatus,
              attemptSeq: seed?.attempt_seq ?? 1,
              attemptId: seed?.attempt_id ?? initialToolCallId ?? `${childId}:1`,
              startedAt: initialMsg?.timestamp,
              canStop: false,
              observationState: baselineStatus === 'unknown' ? 'detached' : 'ended',
              observationReason: baselineStatus === 'unknown' ? 'SUBAGENT_RESULT_UNCONFIRMED' : null,
              activeInCurrentTurn: false,
              nativeState,
              aliases: [...aliases],
            });
            for (const msg of inboundMessages) child.knownInboundMsgIds.add(msg.id);
            child.transcriptOffset = await this.currentTranscriptSize(childId);
            this.children.set(childId, child);
            this.notifyAllowedSessionsIfChanged();
          } else {
            const initialStatus: NativeSubagentUpdate['status'] =
              nativeState === 'SUBAGENT_STATE_KILLED' ? 'cancelled' : 'running';
            const attemptId = canLinkProv
              ? matchedProv.toolCallId
              : initialToolCallId ?? initialMsg?.id ?? `${childId}:1`;
            child = this.createChildRecord(childId, ownerId, {
              title,
              ...(task ? { task } : {}),
              ...(descType ? { typeName: descType } : {}),
              imageGenerator: Boolean(matchedProv?.imageGenerator || isImageGeneratorType(descType)),
              ...(model !== undefined ? { model } : {}),
              status: initialStatus,
              attemptSeq: seed?.attempt_seq ? seed.attempt_seq + 1 : 1,
              attemptId,
              startedAt: matchedProv?.startedAt ?? initialMsg?.timestamp,
              canStop: initialStatus === 'running',
              observationState: initialStatus === 'running' ? 'live' : 'ended',
              observationReason: null,
              activeInCurrentTurn: true,
              nativeState,
              aliases: [...aliases],
            });
            if (initialMsg) child.knownInboundMsgIds.add(initialMsg.id);
            this.children.set(childId, child);
            this.notifyAllowedSessionsIfChanged();
            this.publishChild(child);
          }
        } else {
          // Existing child: refresh metadata & handle parent link.
          child.nativeState = nativeState;
          if (descRole && child.title === child.childId) child.title = cleanLabel(descRole) ?? child.title;
          if (descType && !child.typeName) {
            child.typeName = descType;
            if (isImageGeneratorType(descType)) child.imageGenerator = true;
          }
          if (options.baselineOnly) {
            for (const msg of inboundMessages) child.knownInboundMsgIds.add(msg.id);
            child.transcriptOffset = await this.currentTranscriptSize(childId);
          }
        }

        if (!options.baselineOnly) {
          // Process any subsequent inbound messages (e.g., send_message wake-ups for new attempts).
          for (const msg of inboundMessages) {
            if (child.knownInboundMsgIds.has(msg.id)) continue;
            child.knownInboundMsgIds.add(msg.id);
            if (msg.toolCallId && (msg.toolCallId === child.attemptId || child.seenWakeupCallIds.has(msg.toolCallId))) {
              continue;
            }
            const nextAttemptId = msg.toolCallId ?? msg.id;
            this.startNextAttempt(child, nextAttemptId, {
              activity: '收到新指令',
              startedAt: msg.timestamp,
              awaitingBoundary: false,
            });
          }

          // Apply child -> parent send_message replies BEFORE tailing transcript.jsonl so the
          // authoritative reply is already in `child.output` when the closing PLANNER_RESPONSE settles.
          for (const msg of ownerMessagesBySender.get(childId) ?? []) {
            if (child.knownOutboundMsgIds.has(msg.id)) continue;
            child.knownOutboundMsgIds.add(msg.id);
            child.replyObservedInAttempt = true;
            const content = cleanText(msg.content, 16000);
            if (content) {
              child.output = content;
              this.publishChild(child);
            }
          }

          await this.tailTranscript(child);

          if (child.nativeState === 'SUBAGENT_STATE_KILLED' && !subagentTerminal(child.status)) {
            child.status = 'cancelled';
            child.canStop = false;
            child.endedAt = new Date().toISOString();
            child.observationState = 'ended';
            child.observationReason = null;
            child.activity = '子任务已终止';
            this.publishChild(child);
          }
        }

        if (depth + 1 < MAX_TREE_DEPTH && !visitedOwners.has(childId)) {
          visitedOwners.add(childId);
          queue.push({ ownerId: childId, depth: depth + 1 });
        }
      }

      // Record baseline outbound messages when baselineOnly is set.
      if (options.baselineOnly) {
        for (const msg of ownerMessages) {
          if (!msg.senderConversationId) continue;
          const sender = this.children.get(msg.senderConversationId);
          if (!sender || sender.parentId !== ownerId) continue;
          sender.knownOutboundMsgIds.add(msg.id);
        }
      }
    }
  }

  private async readConversationMessages(conversationId: string): Promise<
    Array<{
      id: string;
      timestamp?: string;
      content?: string;
      senderConversationId?: string;
      toolCallId?: string;
      toolName?: string;
    }>
  > {
    const dir = path.join(this.brainBaseDir, conversationId, '.system_generated', 'messages');
    const files = await listJsonFiles(dir);
    const out: Array<{
      id: string;
      timestamp?: string;
      content?: string;
      senderConversationId?: string;
      toolCallId?: string;
      toolName?: string;
    }> = [];
    for (const file of files) {
      // agy stores a read-receipt index (`{ "<msgId>": true }`) in `messages/read.json`;
      // it is not a message and must never trigger a synthetic attempt or shadow initial messages.
      if (file === 'read.json') continue;
      const data = await readJsonFile(path.join(dir, file));
      if (!data) continue;
      const sourceMeta = record(data.sourceMetadata) ? data.sourceMetadata : undefined;
      if (typeof data.timestamp !== 'string') continue;
      if (typeof data.content !== 'string' && typeof data.sender !== 'string' && !sourceMeta) continue;
      const toolMeta = sourceMeta && record(sourceMeta.tool) ? sourceMeta.tool : undefined;
      const toolCall = toolMeta && record(toolMeta.toolCall) ? toolMeta.toolCall : undefined;
      out.push({
        id: file.slice(0, -5),
        timestamp: data.timestamp,
        content: typeof data.content === 'string' ? data.content : undefined,
        senderConversationId: validId(toolMeta?.conversationId) ? toolMeta.conversationId : undefined,
        toolCallId: validId(toolCall?.id) ? toolCall.id : undefined,
        toolName: typeof toolCall?.name === 'string' ? toolCall.name : undefined,
      });
    }
    return out.sort((a, b) => (a.timestamp ?? '').localeCompare(b.timestamp ?? '') || a.id.localeCompare(b.id));
  }

  private async currentTranscriptSize(childId: string): Promise<number> {
    const file = path.join(this.brainBaseDir, childId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const stat = await fs.lstat(file);
      return stat.isFile() && !stat.isSymbolicLink() ? stat.size : 0;
    } catch {
      return 0;
    }
  }

  private async tailTranscript(child: TrackedChild): Promise<void> {
    const file = path.join(this.brainBaseDir, child.childId, '.system_generated', 'logs', 'transcript.jsonl');
    let handle: fs.FileHandle | undefined;
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return;
      if (stat.size < child.transcriptOffset) {
        child.transcriptOffset = 0;
        child.transcriptRemainder = '';
        child.pendingTranscriptCalls = [];
      }
      const unread = stat.size - child.transcriptOffset;
      if (unread <= 0) return;
      const toRead = Math.min(unread, MAX_TRANSCRIPT_READ_BYTES);
      handle = await fs.open(file, 'r');
      const buffer = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buffer, 0, toRead, child.transcriptOffset);
      if (bytesRead <= 0) return;
      child.transcriptOffset += bytesRead;
      const text = child.transcriptRemainder + buffer.subarray(0, bytesRead).toString('utf8');
      const lines = text.split(/\r?\n/);
      child.transcriptRemainder = lines.pop() ?? '';
      let dirty = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let step: unknown;
        try { step = JSON.parse(line); } catch { continue; }
        if (!record(step)) continue;
        if (this.applyTranscriptStep(child, step)) dirty = true;
      }
      if (dirty) this.publishChild(child);
    } catch {
      // Transcript may not exist yet right after spawn.
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  private applyTranscriptStep(child: TrackedChild, step: ObjectValue): boolean {
    let dirty = false;
    const stepType = typeof step.type === 'string' ? step.type : '';
    const stepStatus = typeof step.status === 'string' ? step.status : '';
    const stepIndex = typeof step.step_index === 'number' ? step.step_index : 0;
    const stepMs = parseTimestampMs(step.created_at);

    if (child.awaitingWakeupBoundary) {
      if (stepType === 'SYSTEM_MESSAGE' || (stepMs !== undefined && stepMs >= child.attemptStartedAtMs - 500)) {
        child.awaitingWakeupBoundary = false;
      }
    }

    if (typeof step.model === 'string' && step.model.trim() && child.model !== step.model.trim()) {
      child.model = step.model.trim().slice(0, 200);
      dirty = true;
    }

    if (Array.isArray(step.media)) {
      for (const item of step.media) {
        if (!record(item) || typeof item.uri !== 'string' || !item.uri) continue;
        this.onMediaPath?.(child.childId, item.uri);
      }
    }

    if (stepType === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls.filter(record) : [];
      if (toolCalls.length > 0) {
        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i]!;
          const rawName = typeof tc.name === 'string' && tc.name ? tc.name : 'tool';
          const callId = `${child.childId}:step:${stepIndex}:${i}`;
          const parsedArgs = normalizeTranscriptArgs(tc.args);
          child.pendingTranscriptCalls.push({ callId, name: rawName, args: parsedArgs });
          const displayName = rawName.replace(/^mcp_crossnode_/, '');
          child.activity = displayName;
          dirty = true;
          this.emitChildAcpUpdate(child, {
            sessionUpdate: 'tool_call',
            toolCallId: callId,
            name: rawName,
            title: displayName,
            ...(parsedArgs ? { args: parsedArgs } : {}),
            status: 'in_progress',
          });
        }
        return dirty;
      }

      // PLANNER_RESPONSE without tool_calls marks the end of the child's current activation.
      if (stepStatus === 'ERROR' || step.error) {
        if (!child.cancelledByUser && !subagentTerminal(child.status) && !child.awaitingWakeupBoundary) {
          child.status = 'failed';
          child.canStop = false;
          child.endedAt = typeof step.created_at === 'string' ? step.created_at : new Date().toISOString();
          child.observationState = 'ended';
          child.observationReason = null;
          child.activity = cleanLabel(typeof step.error === 'string' ? step.error : '子任务执行失败') ?? '子任务执行失败';
          dirty = true;
        }
        return dirty;
      }

      if (stepStatus === 'DONE') {
        const content = cleanText(step.content, 16000);
        if (content && !child.output) {
          child.output = content;
          dirty = true;
        }
        const matchesCurrentAttempt =
          !child.awaitingWakeupBoundary &&
          (stepMs === undefined || stepMs >= child.attemptStartedAtMs - 2000);
        if (matchesCurrentAttempt && !child.cancelledByUser && !subagentTerminal(child.status)) {
          child.idleObservedInAttempt = true;
          if (!child.imageGenerator || child.imageCollectedInAttempt) {
            child.status = 'completed';
            child.canStop = false;
            child.endedAt = typeof step.created_at === 'string' ? step.created_at : new Date().toISOString();
            child.observationState = 'ended';
            child.observationReason = null;
            dirty = true;
          }
        }
      }
      return dirty;
    }

    if (stepType === 'GENERIC') {
      const pending = child.pendingTranscriptCalls.shift();
      const failed = stepStatus === 'ERROR' || !!step.error;
      const text = failed
        ? cleanGenericContent(typeof step.error === 'string' ? step.error : step.content)
        : cleanGenericContent(step.content);
      if (pending) {
        this.emitChildAcpUpdate(child, {
          sessionUpdate: 'tool_call_update',
          toolCallId: pending.callId,
          name: pending.name,
          title: pending.name.replace(/^mcp_crossnode_/, ''),
          ...(pending.args ? { args: pending.args } : {}),
          status: failed ? 'failed' : 'completed',
          ...(text ? { rawOutput: text } : {}),
        });
      }
      return dirty;
    }

    return dirty;
  }

  /**
   * Finalize any unsettled subagents at parent turn completion/cancellation/error.
   * Performs one final forced brain scan first so fast-finishing children are credited accurately.
   */
  async settleTurn(
    terminalStatus: 'completed' | 'failed' | 'cancelled',
    imageWaitOutcome?: AntigravityImageWaitOutcome,
    subagentWaitOutcome?: AntigravitySubagentWaitOutcome,
  ): Promise<void> {
    this.stopPolling();
    await this.syncBrain({ forceUnlinked: true });

    for (const prov of this.provisionalByToolCall.values()) {
      if (prov.settled || prov.linkedChildId) continue;
      prov.settled = true;
      if (prov.imageGenerator) {
        this.settleUnconfirmedImageProvisional(prov, terminalStatus, imageWaitOutcome);
      } else if (terminalStatus === 'cancelled') {
        this.publishProvisional(prov, 'cancelled', { observation_state: 'ended', observation_reason: null });
      } else if (terminalStatus === 'completed') {
        this.publishProvisional(prov, 'unknown', {
          activity: '父轮已结束，未收到子任务终态',
          observation_state: 'detached',
          observation_reason: 'SUBAGENT_RESULT_UNCONFIRMED',
        });
      } else {
        this.publishProvisional(prov, 'unknown', {
          activity: '运行异常结束，子任务结果未知',
          observation_state: 'disconnected',
          observation_reason: 'SUBAGENT_RESULT_UNCONFIRMED',
        });
      }
    }

    for (const child of this.children.values()) {
      if (!child.activeInCurrentTurn || subagentTerminal(child.status)) {
        child.activeInCurrentTurn = false;
        continue;
      }
      child.activeInCurrentTurn = false;
      child.canStop = false;
      child.endedAt = new Date().toISOString();

      if (child.imageGenerator) {
        if (child.imageCollectedInAttempt) {
          child.status = 'completed';
          child.observationState = 'ended';
          child.observationReason = null;
        } else if (imageWaitOutcome === 'stopped') {
          child.status = 'unknown';
          child.activity = '已停止等待生图，子任务结果未知';
          child.observationState = 'detached';
          child.observationReason = 'IMAGE_WAIT_STOPPED';
        } else if (imageWaitOutcome === 'timeout') {
          child.status = 'unknown';
          child.activity = '等待生图超时，子任务结果未知';
          child.observationState = 'detached';
          child.observationReason = 'IMAGE_WAIT_TIMEOUT';
        } else if (terminalStatus === 'cancelled') {
          child.status = 'cancelled';
          child.observationState = 'ended';
          child.observationReason = null;
        } else {
          child.status = 'unknown';
          child.activity = '未能确认生图结果';
          child.observationState = imageWaitOutcome === 'closed' ? 'disconnected' : 'detached';
          child.observationReason = imageWaitOutcome === 'closed' ? 'RUNTIME_DISCONNECTED' : 'IMAGE_RESULT_UNCONFIRMED';
        }
        this.publishChild(child);
        continue;
      }

      if (terminalStatus === 'cancelled') {
        child.status = 'cancelled';
        child.observationState = 'ended';
        child.observationReason = null;
      } else if (terminalStatus === 'completed' && (child.replyObservedInAttempt || child.idleObservedInAttempt)) {
        child.status = 'completed';
        child.observationState = 'ended';
        child.observationReason = null;
      } else if (subagentWaitOutcome === 'timeout') {
        child.status = 'unknown';
        child.activity = '等待子任务超时，子任务结果未知';
        child.observationState = 'detached';
        child.observationReason = 'SUBAGENT_WAIT_TIMEOUT';
      } else if (subagentWaitOutcome === 'closed') {
        child.status = 'unknown';
        child.activity = '运行连接中断，子任务结果未知';
        child.observationState = 'disconnected';
        child.observationReason = 'RUNTIME_DISCONNECTED';
      } else if (terminalStatus === 'completed') {
        child.status = 'unknown';
        child.activity = '父轮已结束，未收到子任务终态';
        child.observationState = 'detached';
        child.observationReason = 'SUBAGENT_RESULT_UNCONFIRMED';
      } else {
        child.status = 'unknown';
        child.activity = '运行异常结束，子任务结果未知';
        child.observationState = 'disconnected';
        child.observationReason = 'SUBAGENT_RESULT_UNCONFIRMED';
      }
      this.publishChild(child);
    }
  }

  private settleUnconfirmedImageProvisional(
    prov: ProvisionalSubagent,
    terminalStatus: 'completed' | 'failed' | 'cancelled',
    imageWaitOutcome?: AntigravityImageWaitOutcome,
  ) {
    if (imageWaitOutcome === 'stopped') {
      this.publishProvisional(prov, 'unknown', {
        activity: '已停止等待生图，子任务结果未知',
        observation_state: 'detached',
        observation_reason: 'IMAGE_WAIT_STOPPED',
      });
    } else if (imageWaitOutcome === 'timeout') {
      this.publishProvisional(prov, 'unknown', {
        activity: '等待生图超时，子任务结果未知',
        observation_state: 'detached',
        observation_reason: 'IMAGE_WAIT_TIMEOUT',
      });
    } else if (terminalStatus === 'cancelled') {
      this.publishProvisional(prov, 'cancelled', {
        observation_state: 'ended',
        observation_reason: null,
      });
    } else {
      this.publishProvisional(prov, 'unknown', {
        activity: '未能确认生图结果',
        observation_state: imageWaitOutcome === 'closed' ? 'disconnected' : 'detached',
        observation_reason: imageWaitOutcome === 'closed' ? 'RUNTIME_DISCONNECTED' : 'IMAGE_RESULT_UNCONFIRMED',
      });
    }
  }
}
