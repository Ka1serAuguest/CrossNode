import { fail } from '../../contracts/src/index.ts';
import type {
  SwarmAttestedEvidence,
  SwarmAttestedOperation,
  SwarmBoardKind,
  SwarmMemberRecord,
  SwarmMemberState,
  SwarmProvider,
} from './contracts.ts';
import { sanitizeSwarmMemberError, type SwarmMemberErrorSummary } from './member-error.ts';

export const SWARM_EVIDENCE_MAX_AUTO_OPERATIONS = 20;
export const SWARM_EVIDENCE_SCHEMA_MAX_OPERATIONS = 100;
export const SWARM_EVIDENCE_MAX_CHANGED_PATHS = 20;
export const SWARM_EVIDENCE_GRANT_SCAN_LIMIT = 200;
export const SWARM_INSPECT_LIST_PER_GRANT_LIMIT = 100;
export const SWARM_INSPECT_MIN_LIMIT = 1;
export const SWARM_INSPECT_MAX_LIMIT = 65_536;
export const SWARM_INSPECT_DEFAULT_LIMIT = 16_000;
export const SWARM_FAIL_CMD_STDERR_HEAD_CHARS = 160;

export const AUTO_EVIDENCE_POST_KINDS: ReadonlySet<SwarmBoardKind> = new Set<SwarmBoardKind>([
  'result',
  'handoff',
  'review_request',
]);

const MUTATING_OP_TOOLS: ReadonlySet<string> = new Set<string>([
  'changes_apply',
  'changes_restore',
  'artifacts_save',
]);

const COMMAND_OP_TOOLS: ReadonlySet<string> = new Set<string>([
  'commands_exec',
  'commands_start',
]);

const AUTO_ATTACH_OP_TOOLS: ReadonlySet<string> = new Set<string>([
  'changes_apply',
  'changes_restore',
  'artifacts_save',
  'commands_exec',
  'commands_start',
]);

const NON_MUTATING_TERMINAL_STATUSES: ReadonlySet<string> = new Set<string>([
  'failed',
  'cancelled',
  'denied',
]);

const EXTERNAL_EVIDENCE_TOOL_PREFIXES = [
  'files_',
  'documents_',
  'images_',
  'video_',
  'changes_',
  'commands_',
  'git_',
  'browser_',
] as const;

const EXTERNAL_EVIDENCE_EXACT_TOOLS: ReadonlySet<string> = new Set<string>([
  'rules_read',
  'artifacts_read',
  'artifacts_save',
  'mcp_call',
  'visual_capture',
]);

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;

export interface HostOperationSnapshot {
  id: string;
  grant_id: string;
  tool: string;
  status: string;
  created_at: string;
  updated_at: string;
  result: unknown;
  reconciled: boolean;
}

export interface HostCommandOutputSnapshot {
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export interface CheckoutTreeSnapshot {
  checkout_id: string;
  head_oid: string | null;
  tree_oid: string | null;
  changed_paths: string[];
  is_git: boolean;
}

type ReadReceipt = { path: string; sha256: string; start_line?: number; end_line?: number };

export interface SwarmEvidenceHostPort {
  recentReads?(grants: ReadonlySet<string>): ReadReceipt[];
  getOperation(opId: string): HostOperationSnapshot | null;
  listOperationsByGrant(grantId: string, limit: number): HostOperationSnapshot[];
  readCommandOutput(opId: string): HostCommandOutputSnapshot | null;
  getCheckoutTree(
    checkoutId: string,
  ): Promise<CheckoutTreeSnapshot | null> | CheckoutTreeSnapshot | null;
}

export type SwarmUnverifiedEvidenceRefReason = 'not_found' | 'foreign_member';

export interface SwarmUnverifiedEvidenceRef {
  op_id: string;
  reason: SwarmUnverifiedEvidenceRefReason;
}

export interface CollectPostAttestedEvidenceInput {
  host: SwarmEvidenceHostPort;
  member: SwarmMemberRecord;
  memberGrantIds: ReadonlySet<string>;
  activeGrantId: string | null;
  kind: SwarmBoardKind;
  explicitOpIds: readonly string[];
  now?: string;
}

export interface CollectPostAttestedEvidenceResult {
  evidence: SwarmAttestedEvidence | null;
  unverified_refs: SwarmUnverifiedEvidenceRef[];
}

export interface InspectSwarmMemberEvidenceInput {
  host: SwarmEvidenceHostPort;
  target: SwarmMemberRecord;
  targetGrantIds: ReadonlySet<string>;
  op_id?: string;
  include_output?: boolean;
  stdout_offset?: number;
  stderr_offset?: number;
  limit?: number;
}

export interface SwarmInspectedCommandSummary {
  executable: string | null;
  cwd: string | null;
  profile_id: string | null;
}

export interface SwarmInspectedFileChangeSummary {
  path: string;
  before_hash: string | null;
  after_hash: string | null;
  deleted: boolean;
  additions: number | null;
  deletions: number | null;
}

export interface SwarmInspectedOperation extends SwarmAttestedOperation {
  grant_id: string;
  created_at: string;
  updated_at: string;
  changed_paths: string[];
  command_summary: SwarmInspectedCommandSummary | null;
  file_changes: SwarmInspectedFileChangeSummary[];
}

export interface SwarmInspectedCommandOutput {
  operation_id: string;
  status: string;
  stdout: string;
  stderr: string;
  stdout_offset: number;
  stderr_offset: number;
  next_stdout_offset: number;
  next_stderr_offset: number;
  stdout_total_chars: number;
  stderr_total_chars: number;
  has_more_stdout: boolean;
  has_more_stderr: boolean;
  offset_unit: 'utf16_code_units';
  limit: number;
  source_truncated: boolean;
}

export interface SwarmInspectedDiffOutput {
  operation_id: string;
  status: string;
  diff: string;
  offset: number;
  next_offset: number;
  total_chars: number;
  has_more: boolean;
  offset_unit: 'utf16_code_units';
  limit: number;
}

export interface SwarmInspectedCheckoutTree {
  checkout_id: string;
  head_oid: string | null;
  tree_oid: string | null;
  is_git: boolean;
  changed_paths: string[];
  verified_tree_oid: string | null;
  stale_against_verified_tree: boolean;
}

export interface InspectSwarmMemberEvidenceResult {
  swarm_id: string;
  member_name: string;
  member_id: string;
  provider: SwarmProvider;
  node_id: string;
  member_state: SwarmMemberState;
  /** Sanitized, length-bounded summary of the member's persisted last_error. */
  last_error: SwarmMemberErrorSummary | null;
  recent_reads?: ReadReceipt[];
  operations: SwarmInspectedOperation[];
  selected_operation: SwarmInspectedOperation | null;
  output: SwarmInspectedCommandOutput | null;
  diff_output: SwarmInspectedDiffOutput | null;
  checkout_tree: SwarmInspectedCheckoutTree;
}

export interface SwarmTurnEvidenceSignals {
  had_external_evidence: boolean;
  fail_cmd_signature: string | null;
  mutated_paths: string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normalizeNonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function compareTimestamps(a: string, b: string): number {
  const aMs = parseTimestampMs(a);
  const bMs = parseTimestampMs(b);
  if (aMs !== null && bMs !== null) {
    return aMs - bMs;
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isEarlierTimestamp(a: string, b: string): boolean {
  return compareTimestamps(a, b) < 0;
}

function deduplicatePaths(paths: readonly string[], maxPaths?: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > 4096) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (maxPaths !== undefined && out.length >= maxPaths) break;
  }
  return out;
}

function extractPathsFromMutationResult(result: unknown): string[] {
  const record = asRecord(result);
  if (!record) return [];
  const extracted: string[] = [];

  if (Array.isArray(record.files)) {
    for (const entry of record.files) {
      if (typeof entry === 'string') {
        extracted.push(entry);
      } else {
        const fileObj = asRecord(entry);
        if (fileObj && typeof fileObj.path === 'string') {
          extracted.push(fileObj.path);
        }
      }
    }
  }

  if (Array.isArray(record.changed_paths)) {
    for (const entry of record.changed_paths) {
      if (typeof entry === 'string') {
        extracted.push(entry);
      }
    }
  }

  if (typeof record.path === 'string') {
    extracted.push(record.path);
  }

  return deduplicatePaths(extracted);
}

function extractFileChangeSummaries(result: unknown): SwarmInspectedFileChangeSummary[] {
  const record = asRecord(result);
  if (!record || !Array.isArray(record.files)) return [];

  const summaries: SwarmInspectedFileChangeSummary[] = [];
  for (const entry of record.files) {
    if (typeof entry === 'string') {
      const normalized = normalizeNonEmptyString(entry);
      if (normalized) {
        summaries.push({
          path: normalized,
          before_hash: null,
          after_hash: null,
          deleted: false,
          additions: null,
          deletions: null,
        });
      }
      continue;
    }

    const fileObj = asRecord(entry);
    const filePath = fileObj && typeof fileObj.path === 'string'
      ? normalizeNonEmptyString(fileObj.path)
      : null;
    if (!fileObj || !filePath) continue;

    summaries.push({
      path: filePath,
      before_hash: typeof fileObj.before_hash === 'string' ? fileObj.before_hash : null,
      after_hash: typeof fileObj.after_hash === 'string' ? fileObj.after_hash : null,
      deleted: fileObj.deleted === true,
      additions:
        typeof fileObj.additions === 'number' && Number.isInteger(fileObj.additions)
          ? fileObj.additions
          : null,
      deletions:
        typeof fileObj.deletions === 'number' && Number.isInteger(fileObj.deletions)
          ? fileObj.deletions
          : null,
    });
  }
  return summaries;
}

function extractCombinedDiff(result: unknown): string | null {
  const record = asRecord(result);
  if (!record || !Array.isArray(record.files)) return null;
  const chunks: string[] = [];
  for (const entry of record.files) {
    const fileObj = asRecord(entry);
    if (fileObj && typeof fileObj.diff === 'string' && fileObj.diff.length > 0) {
      chunks.push(fileObj.diff);
    }
  }
  return chunks.length > 0 ? chunks.join('\n') : null;
}

function extractCommandSummary(op: HostOperationSnapshot): SwarmInspectedCommandSummary | null {
  if (!COMMAND_OP_TOOLS.has(op.tool)) return null;
  const record = asRecord(op.result);
  if (!record) {
    return { executable: null, cwd: null, profile_id: null };
  }
  return {
    executable: typeof record.executable === 'string' ? record.executable : null,
    cwd: typeof record.cwd === 'string' ? record.cwd : null,
    profile_id: typeof record.profile_id === 'string' ? record.profile_id : null,
  };
}

function readEffectiveCommandOutput(
  host: SwarmEvidenceHostPort,
  op: HostOperationSnapshot,
): HostCommandOutputSnapshot {
  const liveOrStored = host.readCommandOutput(op.id);
  if (liveOrStored) {
    return {
      stdout: typeof liveOrStored.stdout === 'string' ? liveOrStored.stdout : '',
      stderr: typeof liveOrStored.stderr === 'string' ? liveOrStored.stderr : '',
      truncated: Boolean(liveOrStored.truncated),
    };
  }
  const record = asRecord(op.result);
  return {
    stdout: typeof record?.stdout === 'string' ? record.stdout : '',
    stderr: typeof record?.stderr === 'string' ? record.stderr : '',
    truncated: record?.truncated === true,
  };
}

function selectMostRecentPreservingOrder(
  ops: readonly HostOperationSnapshot[],
  maxCount: number,
): HostOperationSnapshot[] {
  if (ops.length <= maxCount) return [...ops];

  // Detect whether the caller supplied newest-first (descending) order for tie-breaking.
  const inputLooksDescending =
    ops.length >= 2 && compareTimestamps(ops[0]!.updated_at, ops[ops.length - 1]!.updated_at) > 0;

  const indexed = ops.map((op, index) => ({ op, index }));
  indexed.sort((left, right) => {
    const byUpdated = compareTimestamps(right.op.updated_at, left.op.updated_at);
    if (byUpdated !== 0) return byUpdated;
    const byCreated = compareTimestamps(right.op.created_at, left.op.created_at);
    if (byCreated !== 0) return byCreated;
    return inputLooksDescending ? left.index - right.index : right.index - left.index;
  });

  const keepIndices = new Set<number>(indexed.slice(0, maxCount).map((item) => item.index));
  return ops.filter((_, index) => keepIndices.has(index));
}

function sortOperationsChronologically(
  ops: readonly HostOperationSnapshot[],
): HostOperationSnapshot[] {
  return ops
    .map((op, index) => ({ op, index }))
    .sort((left, right) => {
      const byCreated = compareTimestamps(left.op.created_at, right.op.created_at);
      if (byCreated !== 0) return byCreated;
      const byUpdated = compareTimestamps(left.op.updated_at, right.op.updated_at);
      if (byUpdated !== 0) return byUpdated;
      return left.index - right.index;
    })
    .map((item) => item.op);
}

function selectLatestOperation(ops: readonly HostOperationSnapshot[]): HostOperationSnapshot | null {
  if (ops.length === 0) return null;
  let latest = ops[0]!;
  for (let index = 1; index < ops.length; index += 1) {
    const candidate = ops[index]!;
    const byUpdated = compareTimestamps(candidate.updated_at, latest.updated_at);
    if (byUpdated > 0) {
      latest = candidate;
      continue;
    }
    if (byUpdated < 0) continue;
    const byCreated = compareTimestamps(candidate.created_at, latest.created_at);
    if (byCreated >= 0) {
      latest = candidate;
    }
  }
  return latest;
}

function clampInspectLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return SWARM_INSPECT_DEFAULT_LIMIT;
  const floored = Math.floor(limit);
  if (floored < SWARM_INSPECT_MIN_LIMIT) return SWARM_INSPECT_MIN_LIMIT;
  if (floored > SWARM_INSPECT_MAX_LIMIT) return SWARM_INSPECT_MAX_LIMIT;
  return floored;
}

function normalizeCursorOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  const floored = Math.floor(offset);
  return floored < 0 ? 0 : floored;
}

export function isExternalEvidenceTool(tool: string): boolean {
  if (tool.startsWith('swarm_')) return false;
  if (EXTERNAL_EVIDENCE_EXACT_TOOLS.has(tool)) return true;
  return EXTERNAL_EVIDENCE_TOOL_PREFIXES.some((prefix) => tool.startsWith(prefix));
}

export function toAttestedOperation(op: HostOperationSnapshot): SwarmAttestedOperation {
  const record = asRecord(op.result);
  const isCommand = COMMAND_OP_TOOLS.has(op.tool);
  const exitCode =
    typeof record?.exit_code === 'number' && Number.isInteger(record.exit_code)
      ? record.exit_code
      : isCommand
        ? null
        : undefined;
  const timedOut = record?.timed_out === true;
  const cancelled = record?.cancelled === true || op.status === 'cancelled';
  const reconciled = Boolean(op.reconciled);

  return {
    op_id: op.id,
    tool: op.tool,
    status: op.status,
    ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
    timed_out: timedOut,
    cancelled,
    reconciled,
  };
}

function toInspectedOperation(op: HostOperationSnapshot): SwarmInspectedOperation {
  const attested = toAttestedOperation(op);
  const isMutation = MUTATING_OP_TOOLS.has(op.tool);
  return {
    ...attested,
    grant_id: op.grant_id,
    created_at: op.created_at,
    updated_at: op.updated_at,
    changed_paths: isMutation ? extractPathsFromMutationResult(op.result) : [],
    command_summary: extractCommandSummary(op),
    file_changes: isMutation ? extractFileChangeSummaries(op.result) : [],
  };
}

export function normalizeCommandFailureHead(
  rawText: string,
  maxChars = SWARM_FAIL_CMD_STDERR_HEAD_CHARS,
): string {
  if (!rawText) return '';
  const cleaned = rawText
    .replace(ANSI_ESCAPE_RE, '')
    .replace(ISO_TIMESTAMP_RE, '<ts>')
    .replace(/\|/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars).trimEnd();
}

/**
 * Collects Host-attested evidence for a swarm board post while enforcing member grant
 * attribution and anti-forgery separation.
 */
export async function collectPostAttestedEvidence(
  input: CollectPostAttestedEvidenceInput,
): Promise<CollectPostAttestedEvidenceResult> {
  const { host, member, memberGrantIds, activeGrantId, kind, explicitOpIds, now } = input;
  const isAutoKind = AUTO_EVIDENCE_POST_KINDS.has(kind);

  const unverifiedRefs: SwarmUnverifiedEvidenceRef[] = [];
  const verifiedExplicitOps: HostOperationSnapshot[] = [];
  const seenExplicitIds = new Set<string>();

  for (const rawOpId of explicitOpIds) {
    if (seenExplicitIds.has(rawOpId)) continue;
    seenExplicitIds.add(rawOpId);

    const op = host.getOperation(rawOpId);
    if (!op) {
      unverifiedRefs.push({ op_id: rawOpId, reason: 'not_found' });
      continue;
    }
    if (!memberGrantIds.has(op.grant_id)) {
      unverifiedRefs.push({ op_id: rawOpId, reason: 'foreign_member' });
      continue;
    }
    verifiedExplicitOps.push(op);
  }

  if (!isAutoKind && explicitOpIds.length === 0) {
    return { evidence: null, unverified_refs: unverifiedRefs };
  }

  const rawActiveGrantOps = activeGrantId
    ? host.listOperationsByGrant(activeGrantId, SWARM_EVIDENCE_GRANT_SCAN_LIMIT)
    : [];
  const allActiveAutoOps = rawActiveGrantOps.filter((op) => AUTO_ATTACH_OP_TOOLS.has(op.tool));
  const recentActiveAutoOps = selectMostRecentPreservingOrder(
    allActiveAutoOps,
    SWARM_EVIDENCE_MAX_AUTO_OPERATIONS,
  );

  if (!isAutoKind && verifiedExplicitOps.length === 0 && recentActiveAutoOps.length === 0) {
    return { evidence: null, unverified_refs: unverifiedRefs };
  }

  // Merge active-grant mutation/command ops with verified explicit ops, deduplicated preserving order.
  const combinedOps: HostOperationSnapshot[] = [];
  const seenOpIds = new Set<string>();
  const pushUniqueOp = (op: HostOperationSnapshot) => {
    if (seenOpIds.has(op.id)) return;
    seenOpIds.add(op.id);
    combinedOps.push(op);
  };

  for (const op of recentActiveAutoOps) {
    pushUniqueOp(op);
  }
  for (const op of verifiedExplicitOps) {
    pushUniqueOp(op);
  }

  const attestedOps = combinedOps.slice(0, SWARM_EVIDENCE_SCHEMA_MAX_OPERATIONS);
  const checkoutTree = await host.getCheckoutTree(member.checkout_id);

  // Extract changed paths from mutating ops merged with checkoutTree.changed_paths, capped at 20.
  const opChangedPaths: string[] = [];
  for (const op of attestedOps) {
    if (!MUTATING_OP_TOOLS.has(op.tool)) continue;
    if (NON_MUTATING_TERMINAL_STATUSES.has(op.status)) continue;
    opChangedPaths.push(...extractPathsFromMutationResult(op.result));
  }
  const mergedChangedPaths = deduplicatePaths(
    [...opChangedPaths, ...(checkoutTree?.changed_paths ?? [])],
    SWARM_EVIDENCE_MAX_CHANGED_PATHS,
  );

  // Compute stale_against_current_tree:
  // 1) Any attested command op has an earlier updated_at than a subsequent mutating op in the same grant/member.
  // 2) Or member.verified_tree_oid diverges from current checkoutTree.tree_oid.
  const attestedCommands = attestedOps.filter((op) => COMMAND_OP_TOOLS.has(op.tool));
  const memberMutationsById = new Map<string, HostOperationSnapshot>();
  for (const op of [...allActiveAutoOps, ...attestedOps]) {
    if (!MUTATING_OP_TOOLS.has(op.tool)) continue;
    if (NON_MUTATING_TERMINAL_STATUSES.has(op.status)) continue;
    memberMutationsById.set(op.id, op);
  }
  const memberMutations = [...memberMutationsById.values()];

  let commandPredatesMutation = false;
  for (const cmd of attestedCommands) {
    for (const mutation of memberMutations) {
      if (isEarlierTimestamp(cmd.updated_at, mutation.updated_at)) {
        commandPredatesMutation = true;
        break;
      }
    }
    if (commandPredatesMutation) break;
  }

  const verifiedTreeOid = normalizeNonEmptyString(member.verified_tree_oid);
  const currentTreeOid = normalizeNonEmptyString(checkoutTree?.tree_oid ?? null);
  const treeDriftedFromVerified = Boolean(
    verifiedTreeOid && currentTreeOid && verifiedTreeOid !== currentTreeOid,
  );

  const evidence: SwarmAttestedEvidence = {
    checkout_id: checkoutTree?.checkout_id ?? member.checkout_id ?? null,
    head_oid: normalizeNonEmptyString(checkoutTree?.head_oid ?? null),
    tree_oid: currentTreeOid,
    changed_paths: mergedChangedPaths,
    operations: attestedOps.map(toAttestedOperation),
    stale_against_current_tree: commandPredatesMutation || treeDriftedFromVerified,
    captured_at: now ?? new Date().toISOString(),
  };

  return {
    evidence,
    unverified_refs: unverifiedRefs,
  };
}

/**
 * Performs Swarm-scoped, unbounded UTF-16 cursor-paginated read-only inspection of another
 * member's Host-attested operations and command output without leaking credentials or private
 * native transcripts.
 */
export async function inspectSwarmMemberEvidence(
  input: InspectSwarmMemberEvidenceInput,
): Promise<InspectSwarmMemberEvidenceResult> {
  const { host, target, targetGrantIds, op_id } = input;
  const includeOutput = input.include_output === true;
  const limit = clampInspectLimit(input.limit);
  const stdoutOffset = normalizeCursorOffset(input.stdout_offset);
  const stderrOffset = normalizeCursorOffset(input.stderr_offset);

  let rawOps: HostOperationSnapshot[];
  let selectedRawOp: HostOperationSnapshot | null = null;

  if (typeof op_id === 'string' && op_id.length > 0) {
    const op = host.getOperation(op_id);
    if (!op || !targetGrantIds.has(op.grant_id)) {
      fail(
        'SCOPE_DENIED',
        `Operation "${op_id}" is not owned by swarm member "${target.name}" within this swarm and project.`,
      );
    }
    selectedRawOp = op;
    rawOps = [op];
  } else {
    const opsById = new Map<string, HostOperationSnapshot>();
    for (const grantId of targetGrantIds) {
      const grantOps = host.listOperationsByGrant(grantId, SWARM_INSPECT_LIST_PER_GRANT_LIMIT);
      for (const op of grantOps) {
        // Enforce Guardrail 1 defensively even if the port returns un-filtered rows.
        if (!targetGrantIds.has(op.grant_id)) continue;
        if (!opsById.has(op.id)) {
          opsById.set(op.id, op);
        }
      }
    }
    rawOps = sortOperationsChronologically([...opsById.values()]);
  }

  let output: SwarmInspectedCommandOutput | null = null;
  let diffOutput: SwarmInspectedDiffOutput | null = null;

  if (includeOutput) {
    const targetOpForOutput =
      selectedRawOp ??
      selectLatestOperation(rawOps.filter((op) => COMMAND_OP_TOOLS.has(op.tool)));

    if (targetOpForOutput && COMMAND_OP_TOOLS.has(targetOpForOutput.tool)) {
      const commandOutput = readEffectiveCommandOutput(host, targetOpForOutput);
      const stdout = commandOutput.stdout;
      const stderr = commandOutput.stderr;
      const stdoutStart = Math.min(stdoutOffset, stdout.length);
      const stderrStart = Math.min(stderrOffset, stderr.length);
      const stdoutSlice = stdout.slice(stdoutStart, stdoutStart + limit);
      const stderrSlice = stderr.slice(stderrStart, stderrStart + limit);
      const nextStdoutOffset = Math.min(stdout.length, stdoutStart + stdoutSlice.length);
      const nextStderrOffset = Math.min(stderr.length, stderrStart + stderrSlice.length);

      output = {
        operation_id: targetOpForOutput.id,
        status: targetOpForOutput.status,
        stdout: stdoutSlice,
        stderr: stderrSlice,
        stdout_offset: stdoutStart,
        stderr_offset: stderrStart,
        next_stdout_offset: nextStdoutOffset,
        next_stderr_offset: nextStderrOffset,
        stdout_total_chars: stdout.length,
        stderr_total_chars: stderr.length,
        has_more_stdout: nextStdoutOffset < stdout.length,
        has_more_stderr: nextStderrOffset < stderr.length,
        offset_unit: 'utf16_code_units',
        limit,
        source_truncated: commandOutput.truncated,
      };
    } else if (selectedRawOp && MUTATING_OP_TOOLS.has(selectedRawOp.tool)) {
      const combinedDiff = extractCombinedDiff(selectedRawOp.result);
      if (combinedDiff !== null) {
        const start = Math.min(stdoutOffset, combinedDiff.length);
        const slice = combinedDiff.slice(start, start + limit);
        const nextOffset = Math.min(combinedDiff.length, start + slice.length);
        diffOutput = {
          operation_id: selectedRawOp.id,
          status: selectedRawOp.status,
          diff: slice,
          offset: start,
          next_offset: nextOffset,
          total_chars: combinedDiff.length,
          has_more: nextOffset < combinedDiff.length,
          offset_unit: 'utf16_code_units',
          limit,
        };
      }
    }
  }

  const checkoutTree = await host.getCheckoutTree(target.checkout_id);
  const headOid = normalizeNonEmptyString(checkoutTree?.head_oid ?? null);
  const treeOid = normalizeNonEmptyString(checkoutTree?.tree_oid ?? null);
  const verifiedTreeOid = normalizeNonEmptyString(target.verified_tree_oid);
  const staleAgainstVerifiedTree = Boolean(
    verifiedTreeOid && treeOid && verifiedTreeOid !== treeOid,
  );

  const inspectedOps = rawOps.map(toInspectedOperation);
  const selectedOperation = selectedRawOp ? inspectedOps[0] ?? null : null;

  return {
    swarm_id: target.swarm_id,
    member_name: target.name,
    member_id: target.member_id,
    provider: target.provider,
    node_id: target.node_id,
    member_state: target.member_state,
    last_error: sanitizeSwarmMemberError(target.last_error),
    ...(host.recentReads && !op_id ? { recent_reads: host.recentReads(targetGrantIds) } : {}),
    operations: inspectedOps,
    selected_operation: selectedOperation,
    output,
    diff_output: diffOutput,
    checkout_tree: {
      checkout_id: checkoutTree?.checkout_id ?? target.checkout_id,
      head_oid: headOid,
      tree_oid: treeOid,
      is_git: checkoutTree?.is_git ?? false,
      changed_paths: deduplicatePaths(
        checkoutTree?.changed_paths ?? [],
        SWARM_EVIDENCE_MAX_CHANGED_PATHS,
      ),
      verified_tree_oid: verifiedTreeOid,
      stale_against_verified_tree: staleAgainstVerifiedTree,
    },
  };
}

/**
 * Extracts deterministic loop-detection evidence signals from all Host operations executed
 * under a single turn's grant.
 */
export function extractTurnEvidenceSignals(
  host: SwarmEvidenceHostPort,
  grantId: string | null,
): SwarmTurnEvidenceSignals {
  if (!grantId) {
    return {
      had_external_evidence: false,
      fail_cmd_signature: null,
      mutated_paths: [],
    };
  }

  const ops = host.listOperationsByGrant(grantId, SWARM_EVIDENCE_GRANT_SCAN_LIMIT);
  let hadExternalEvidence = false;
  const commandOps: HostOperationSnapshot[] = [];
  const rawMutatedPaths: string[] = [];

  for (const op of ops) {
    if (op.status !== 'denied' && isExternalEvidenceTool(op.tool)) {
      hadExternalEvidence = true;
    }
    if (COMMAND_OP_TOOLS.has(op.tool)) {
      commandOps.push(op);
    }
    if (MUTATING_OP_TOOLS.has(op.tool) && !NON_MUTATING_TERMINAL_STATUSES.has(op.status)) {
      rawMutatedPaths.push(...extractPathsFromMutationResult(op.result));
    }
  }

  let failCmdSignature: string | null = null;
  const lastCommandOp = selectLatestOperation(commandOps);
  if (lastCommandOp) {
    const record = asRecord(lastCommandOp.result);
    const exitCode =
      typeof record?.exit_code === 'number' && Number.isInteger(record.exit_code)
        ? record.exit_code
        : null;
    const timedOut = record?.timed_out === true;
    const failedNonZero = exitCode !== null && exitCode !== 0;
    const failedWithoutExitCode =
      lastCommandOp.status === 'failed' && exitCode === null && !timedOut;

    if (timedOut || failedNonZero || failedWithoutExitCode) {
      const exitLabel = timedOut
        ? exitCode !== null
          ? String(exitCode)
          : 'timeout'
        : failedNonZero
          ? String(exitCode)
          : 'failed';

      const cmdOutput = readEffectiveCommandOutput(host, lastCommandOp);
      const errorRecord = asRecord(record?.error);
      const errorMessage =
        typeof errorRecord?.message === 'string' ? errorRecord.message : '';
      const rawFailureText =
        cmdOutput.stderr.trim().length > 0
          ? cmdOutput.stderr
          : cmdOutput.stdout.trim().length > 0
            ? cmdOutput.stdout
            : errorMessage;
      const normalizedHead = normalizeCommandFailureHead(rawFailureText);
      failCmdSignature = `${lastCommandOp.tool}|${exitLabel}|${normalizedHead}`;
    }
  }

  return {
    had_external_evidence: hadExternalEvidence,
    fail_cmd_signature: failCmdSignature,
    mutated_paths: deduplicatePaths(rawMutatedPaths),
  };
}
