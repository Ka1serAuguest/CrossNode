import { SWARM_COORDINATOR_NAME } from './contracts.ts';
import type {
  SwarmAttestedEvidence,
  SwarmAuthorizedSlotRecord,
  SwarmBoardKind,
  SwarmBoardMessage,
  SwarmContextMode,
  SwarmMemberRecord,
  SwarmMemberRole,
  SwarmOverview,
  SwarmPermission,
  SwarmProvider,
  SwarmWorkspaceMode,
  SwarmWorkstreamStatus,
} from './contracts.ts';

export const SWARM_HANDOFF_DEFAULT_MAX_CHARS = 10_000;
export const SWARM_HANDOFF_MAX_DIRTY_FILES = 50;
export const SWARM_HANDOFF_MAX_WORKSTREAMS = 16;
export const SWARM_HANDOFF_DEFAULT_RECENT_POSTS = 8;
export const SWARM_FORK_DELTA_DEFAULT_MAX_CHARS = 6_000;
export const SWARM_SELF_HANDOFF_DEFAULT_MAX_CHARS = 10_000;
export const SWARM_SELF_HANDOFF_OWN_POST_COUNT = 2;
export const SWARM_SELF_HANDOFF_OWN_POST_MAX_CHARS = 1_500;

export const SWARM_HANDOFF_PRIORITY_KINDS: ReadonlySet<SwarmBoardKind> = new Set<SwarmBoardKind>([
  'directive',
  'blocker',
  'result',
  'handoff',
  'review_request',
]);

const SWARM_TERMINAL_WORKSTREAM_STATUSES: ReadonlySet<SwarmWorkstreamStatus> =
  new Set<SwarmWorkstreamStatus>(['verified', 'landed', 'cancelled']);

export interface SwarmDirtyFileEntry {
  path: string;
  status: string;
  hash?: string | null;
}

export interface SwarmWorkspaceStateSnapshot {
  checkout_id: string;
  is_git: boolean;
  branch: string | null;
  head_oid: string | null;
  tree_oid: string | null;
  dirty_files: Array<{ path: string; status: string; hash?: string | null }>;
  primary_has_uncommitted_changes?: boolean;
}

export type SwarmContextTransferMode = 'fresh' | 'native_fork' | 'structured_handoff';

export type SwarmForkDegradeReason =
  | 'provider_no_native_fork'
  | 'cross_vendor'
  | 'cross_node'
  | 'cross_profile'
  | 'source_mid_turn_head_only'
  | 'source_fork_ineligible'
  | 'no_settled_turn'
  | 'source_missing';

export interface SwarmForkResolutionInput {
  requested_mode: SwarmContextMode;
  source_member: SwarmMemberRecord | null;
  source_settled_session_id: string | null;
  source_settled_board_seq: number;
  source_is_mid_turn: boolean;
  target_provider: SwarmProvider;
  target_node_id: string;
  target_profile_id: string;
  provider_supports_native_fork: boolean;
  /** True when the provider only supports whole-session head forks (e.g. Antigravity ACP `session/fork`),
   * so mid-turn forks from `T-1` cannot be cut while turn `T` is still active on the same native session. */
  provider_head_only_fork?: boolean;
  /** Optional error code when `sessions.forkEligibility` rejected an existing settled turn
   * (e.g. `'BUSY'` or `'CONVERSATION_FORK_UNAVAILABLE'`). */
  source_fork_ineligible_reason?: string | null;
}

export interface SwarmForkResolution {
  context_transfer: SwarmContextTransferMode;
  degrade_reason: SwarmForkDegradeReason | null;
  native_fork_from: { session_id: string; boundary: 'after' } | null;
  inherited_delivered_seq: number;
  needs_fork_boundary_delta: boolean;
}

export interface SwarmStructuredHandoffInput {
  swarm_id?: string;
  title?: string | null;
  goal?: string | null;
  overview: SwarmOverview;
  caller_name: string;
  caller_role?: SwarmMemberRole;
  target_name?: string;
  target_role?: SwarmMemberRole;
  target_permission: SwarmPermission;
  target_workspace: SwarmWorkspaceMode;
  brief: string;
  workspace_state: SwarmWorkspaceStateSnapshot;
  board_messages: readonly SwarmBoardMessage[];
  spawn_board_seq: number;
  source_member_name?: string | null;
  degrade_reason: SwarmForkDegradeReason | null;
  max_chars?: number;
  recent_posts_count?: number;
  current_epoch?: number;
  memory_index?: string;
}

export interface SwarmStructuredHandoffResult {
  text: string;
  included_seqs: number[];
  truncated: boolean;
}

export interface SwarmForkBoundaryDeltaInput {
  source_member_name: string;
  forked_after_session_id: string;
  forked_after_seq: number;
  caller_name: string;
  target_name?: string;
  target_permission?: SwarmPermission;
  target_workspace?: SwarmWorkspaceMode;
  brief: string;
  board_messages: readonly SwarmBoardMessage[];
  current_board_seq?: number;
  max_chars?: number;
}

export interface SwarmSelfHandoffInput {
  swarm_id?: string;
  title?: string | null;
  goal?: string | null;
  overview: SwarmOverview;
  member_name: string;
  member_role?: SwarmMemberRole;
  member_permission?: SwarmPermission;
  member_workspace?: SwarmWorkspaceMode;
  old_model: string | null;
  new_model: string | null;
  old_reasoning_effort?: string | null;
  new_reasoning_effort?: string | null;
  old_agent_profile_id?: string | null;
  new_agent_profile_id?: string | null;
  old_provider?: string | null;
  new_provider?: string | null;
  cc_handoff_summary?: string | null;
  member_epoch: number;
  reason: string;
  original_brief: string;
  workspace_state: SwarmWorkspaceStateSnapshot;
  changed_files?: readonly string[];
  board_messages: readonly SwarmBoardMessage[];
  delivered_seq: number;
  max_chars?: number;
  recent_posts_count?: number;
  own_post_count?: number;
  own_post_max_chars?: number;
  current_epoch?: number;
  memory_index?: string;
}

export interface SwarmSelfHandoffResult {
  text: string;
  included_seqs: number[];
  own_post_seqs: number[];
  truncated: boolean;
}

// Disallowed XML 1.0 C0 control characters (keep \t, \n, \r).
const INVALID_XML_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function stripInvalidXmlChars(value: string): string {
  return value.replace(INVALID_XML_CONTROL_RE, '');
}

function escapeXmlAttr(value: string): string {
  return stripInvalidXmlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

function escapeXmlText(value: string): string {
  return stripInvalidXmlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlTextChar(ch: string): string {
  if (ch === '&') return '&amp;';
  if (ch === '<') return '&lt;';
  if (ch === '>') return '&gt;';
  return ch;
}

/**
 * Truncate raw text so its XML-escaped representation is at most `maxEscapedChars` UTF-16 code units,
 * never splitting surrogate pairs or XML entities.
 */
function truncateForXmlText(
  raw: string,
  maxEscapedChars: number,
): { escaped: string; truncated: boolean } {
  const cleaned = stripInvalidXmlChars(raw);
  const fullEscaped = escapeXmlText(cleaned);
  const limit = Math.max(0, Math.floor(maxEscapedChars));
  if (fullEscaped.length <= limit) {
    return { escaped: fullEscaped, truncated: false };
  }
  if (limit === 0) {
    return { escaped: '', truncated: true };
  }
  if (limit === 1) {
    return { escaped: '…', truncated: true };
  }

  const budget = limit - 1;
  const parts: string[] = [];
  let len = 0;
  for (const ch of cleaned) {
    const escapedCh = escapeXmlTextChar(ch);
    if (len + escapedCh.length > budget) break;
    parts.push(escapedCh);
    len += escapedCh.length;
  }
  return { escaped: `${parts.join('')}…`, truncated: true };
}

function nonNegativeInt(value: number, fallback = 0): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function defaultMemberRole(name: string): SwarmMemberRole {
  return name === SWARM_COORDINATOR_NAME ? 'coordinator' : 'worker';
}

function formatModelLabel(model: string | null | undefined): string {
  const trimmed = model?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : 'default';
}

function dedupeAndSortBoardMessages(
  messages: readonly SwarmBoardMessage[],
  minSeqExclusive: number,
  maxSeqInclusive: number,
): SwarmBoardMessage[] {
  const bySeq = new Map<number, SwarmBoardMessage>();
  for (const msg of messages) {
    if (msg.seq <= minSeqExclusive || msg.seq > maxSeqInclusive) continue;
    bySeq.set(msg.seq, msg);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function formatAttestedEvidenceXml(evidence: SwarmAttestedEvidence, indent: string): string {
  const attrs = [
    'trust="host_attested"',
    `stale_against_current_tree="${evidence.stale_against_current_tree ? 'true' : 'false'}"`,
  ];
  if (evidence.checkout_id) attrs.push(`checkout_id="${escapeXmlAttr(evidence.checkout_id)}"`);
  if (evidence.head_oid) attrs.push(`head_oid="${escapeXmlAttr(evidence.head_oid)}"`);
  if (evidence.tree_oid) attrs.push(`tree_oid="${escapeXmlAttr(evidence.tree_oid)}"`);
  if (evidence.captured_at) attrs.push(`captured_at="${escapeXmlAttr(evidence.captured_at)}"`);

  const childIndent = `${indent}  `;
  const lines: string[] = [];
  if (evidence.changed_paths.length > 0) {
    const cappedPaths = evidence.changed_paths.slice(0, SWARM_HANDOFF_MAX_DIRTY_FILES);
    const omitted = evidence.changed_paths.length - cappedPaths.length;
    const omittedAttr = omitted > 0 ? ` omitted="${omitted}"` : '';
    lines.push(
      `${childIndent}<changed_paths count="${evidence.changed_paths.length}"${omittedAttr}>${escapeXmlText(cappedPaths.join(', '))}</changed_paths>`,
    );
  }
  for (const op of evidence.operations) {
    const opAttrs = [
      `op_id="${escapeXmlAttr(op.op_id)}"`,
      `tool="${escapeXmlAttr(op.tool)}"`,
      `status="${escapeXmlAttr(op.status)}"`,
    ];
    if (op.exit_code !== undefined && op.exit_code !== null) {
      opAttrs.push(`exit_code="${op.exit_code}"`);
    }
    if (op.timed_out) opAttrs.push('timed_out="true"');
    if (op.cancelled) opAttrs.push('cancelled="true"');
    if (op.reconciled) opAttrs.push('reconciled="true"');
    lines.push(`${childIndent}<operation ${opAttrs.join(' ')} />`);
  }

  if (lines.length === 0) {
    return `${indent}<host_attested_evidence ${attrs.join(' ')} />`;
  }
  return `${indent}<host_attested_evidence ${attrs.join(' ')}>\n${lines.join('\n')}\n${indent}</host_attested_evidence>`;
}

function renderBoardPostXml(
  msg: SwarmBoardMessage,
  indent: string,
  maxChars?: number,
): { xml: string; bodyTruncated: boolean } | null {
  const senderAttr = msg.sender_name ?? 'host_system';
  const mentionsAttr = msg.mentions.join(',');
  const baseAttrs = [
    `seq="${msg.seq}"`,
    `sender="${escapeXmlAttr(senderAttr)}"`,
    `kind="${escapeXmlAttr(msg.kind)}"`,
    `priority="${escapeXmlAttr(msg.priority)}"`,
    `mentions="${escapeXmlAttr(mentionsAttr)}"`,
    `created_at="${escapeXmlAttr(msg.created_at)}"`,
  ];
  if (msg.sender_provider) baseAttrs.push(`provider="${escapeXmlAttr(msg.sender_provider)}"`);
  if (msg.sender_depth !== null) baseAttrs.push(`depth="${msg.sender_depth}"`);
  if (msg.reply_to_seq !== null) baseAttrs.push(`reply_to_seq="${msg.reply_to_seq}"`);
  if (msg.artifact_ids.length > 0) {
    baseAttrs.push(`artifact_ids="${escapeXmlAttr(msg.artifact_ids.join(','))}"`);
  }

  const innerIndent = `${indent}  `;
  const bodyOpen =
    msg.sender_name === null
      ? `${innerIndent}<system>`
      : `${innerIndent}<body>`;
  const bodyClose =
    msg.sender_name === null ? '</system>' : '</body>';
  const evidenceBlock = msg.attested_evidence
    ? `\n${formatAttestedEvidenceXml(msg.attested_evidence, innerIndent)}`
    : '';

  const buildWithBody = (escapedBody: string, truncated: boolean): string => {
    const attrs = truncated ? [...baseAttrs, 'body_truncated="true"'] : baseAttrs;
    return `${indent}<post ${attrs.join(' ')}>\n${bodyOpen}${escapedBody}${bodyClose}${evidenceBlock}\n${indent}</post>`;
  };

  const fullEscaped = escapeXmlText(msg.body);
  const fullXml = buildWithBody(fullEscaped, false);
  if (maxChars === undefined || fullXml.length <= maxChars) {
    return { xml: fullXml, bodyTruncated: false };
  }

  const truncatedShellLen = buildWithBody('', true).length;
  const bodyBudget = maxChars - truncatedShellLen;
  if (bodyBudget <= 0) {
    return null;
  }
  const clipped = truncateForXmlText(msg.body, bodyBudget);
  const clippedXml = buildWithBody(clipped.escaped, true);
  if (clippedXml.length > maxChars) {
    return null;
  }
  return { xml: clippedXml, bodyTruncated: true };
}

function formatOverviewSectionXml(
  overview: SwarmOverview,
  options: { swarm_id?: string; title?: string | null; goal?: string | null },
): string {
  const attrs: string[] = [];
  if (options.swarm_id) attrs.push(`swarm_id="${escapeXmlAttr(options.swarm_id)}"`);
  const titleText = options.title?.trim() ?? '';
  if (titleText.length > 0) attrs.push(`title="${escapeXmlAttr(titleText)}"`);

  const goalText = overview.goal.trim().length > 0 ? overview.goal.trim() : (options.goal?.trim() ?? '');
  const openTag = attrs.length > 0 ? `  <swarm_overview ${attrs.join(' ')}>` : '  <swarm_overview>';
  const lines: string[] = [openTag];
  if (titleText.length > 0) {
    lines.push(`    <title>${escapeXmlText(titleText)}</title>`);
  }
  lines.push(`    <goal>${escapeXmlText(goalText)}</goal>`);

  if (overview.workstreams.length === 0) {
    lines.push('    <workstreams count="0" />');
  } else {
    const activeWorkstreams = overview.workstreams.filter(
      (ws) => !SWARM_TERMINAL_WORKSTREAM_STATUSES.has(ws.status),
    );
    const terminalWorkstreams = overview.workstreams.filter((ws) =>
      SWARM_TERMINAL_WORKSTREAM_STATUSES.has(ws.status),
    );
    let selectedWorkstreams: typeof overview.workstreams;
    let omittedCompleted = 0;
    if (overview.workstreams.length > SWARM_HANDOFF_MAX_WORKSTREAMS) {
      const terminalBudget = Math.max(0, SWARM_HANDOFF_MAX_WORKSTREAMS - activeWorkstreams.length);
      const keptTerminal =
        terminalBudget > 0 ? terminalWorkstreams.slice(-terminalBudget) : [];
      selectedWorkstreams = [...activeWorkstreams, ...keptTerminal];
      omittedCompleted = terminalWorkstreams.length - keptTerminal.length;
    } else {
      selectedWorkstreams = [...activeWorkstreams, ...terminalWorkstreams];
    }

    const workstreamsAttrs = [`count="${overview.workstreams.length}"`];
    if (omittedCompleted > 0) {
      workstreamsAttrs.push(
        `shown="${selectedWorkstreams.length}"`,
        `omitted_completed_workstreams="${omittedCompleted}"`,
      );
    }
    lines.push(`    <workstreams ${workstreamsAttrs.join(' ')}>`);
    for (const ws of selectedWorkstreams) {
      const wsAttrs = [
        `id="${escapeXmlAttr(ws.id)}"`,
        `title="${escapeXmlAttr(ws.title)}"`,
        `status="${escapeXmlAttr(ws.status)}"`,
      ];
      if (ws.owner) wsAttrs.push(`owner="${escapeXmlAttr(ws.owner)}"`);
      if (ws.checkout_id) wsAttrs.push(`checkout_id="${escapeXmlAttr(ws.checkout_id)}"`);
      if (ws.verified_tree_oid) {
        wsAttrs.push(`verified_tree_oid="${escapeXmlAttr(ws.verified_tree_oid)}"`);
      }
      const summary = ws.summary?.trim() ?? '';
      if (summary.length > 0) {
        lines.push(`      <workstream ${wsAttrs.join(' ')}>${escapeXmlText(summary)}</workstream>`);
      } else {
        lines.push(`      <workstream ${wsAttrs.join(' ')} />`);
      }
    }
    lines.push('    </workstreams>');
  }

  if (overview.decisions.length === 0) {
    lines.push('    <decisions count="0" />');
  } else {
    lines.push(`    <decisions count="${overview.decisions.length}">`);
    for (let i = 0; i < overview.decisions.length; i += 1) {
      const decision = overview.decisions[i];
      if (decision === undefined) continue;
      lines.push(`      <decision index="${i + 1}">${escapeXmlText(decision)}</decision>`);
    }
    lines.push('    </decisions>');
  }

  lines.push('  </swarm_overview>');
  return lines.join('\n');
}

function formatWorkspaceStateSectionXml(
  state: SwarmWorkspaceStateSnapshot,
  changedFiles?: readonly string[],
): string {
  const totalDirty = state.dirty_files.length;
  const shownDirty = state.dirty_files.slice(0, SWARM_HANDOFF_MAX_DIRTY_FILES);
  const omittedDirty = totalDirty - shownDirty.length;

  const attrs = [
    `checkout_id="${escapeXmlAttr(state.checkout_id)}"`,
    `is_git="${state.is_git ? 'true' : 'false'}"`,
  ];
  if (state.branch !== null) attrs.push(`branch="${escapeXmlAttr(state.branch)}"`);
  if (state.head_oid !== null) attrs.push(`head_oid="${escapeXmlAttr(state.head_oid)}"`);
  if (state.tree_oid !== null) attrs.push(`tree_oid="${escapeXmlAttr(state.tree_oid)}"`);
  attrs.push(`dirty_count="${totalDirty}"`);
  if (omittedDirty > 0) {
    attrs.push(`dirty_shown="${shownDirty.length}"`);
    attrs.push('dirty_truncated="true"');
  }
  if (state.primary_has_uncommitted_changes !== undefined) {
    attrs.push(
      `primary_has_uncommitted_changes="${state.primary_has_uncommitted_changes ? 'true' : 'false'}"`,
    );
  }

  const lines: string[] = [`  <host_attested_workspace_state ${attrs.join(' ')}>`];

  if (totalDirty === 0) {
    lines.push('    <dirty_files count="0" />');
  } else {
    const dirtyAttrs = [`count="${totalDirty}"`];
    if (omittedDirty > 0) dirtyAttrs.push(`shown="${shownDirty.length}"`, `omitted="${omittedDirty}"`);
    lines.push(`    <dirty_files ${dirtyAttrs.join(' ')}>`);
    for (const file of shownDirty) {
      const fileAttrs = [
        `path="${escapeXmlAttr(file.path)}"`,
        `status="${escapeXmlAttr(file.status)}"`,
      ];
      if (file.hash !== undefined && file.hash !== null && file.hash.length > 0) {
        fileAttrs.push(`hash="${escapeXmlAttr(file.hash)}"`);
      }
      lines.push(`      <file ${fileAttrs.join(' ')} />`);
    }
    if (omittedDirty > 0) {
      lines.push(
        `      <omitted_dirty_files count="${omittedDirty}" note="Only top ${SWARM_HANDOFF_MAX_DIRTY_FILES} dirty files are listed; inspect checkout directly for complete status." />`,
      );
    }
    lines.push('    </dirty_files>');
  }

  if (changedFiles !== undefined) {
    const uniqueChanged: string[] = [];
    const seen = new Set<string>();
    for (const filePath of changedFiles) {
      if (filePath.length === 0 || seen.has(filePath)) continue;
      seen.add(filePath);
      uniqueChanged.push(filePath);
    }
    if (uniqueChanged.length === 0) {
      lines.push('    <changed_files count="0" />');
    } else {
      const shownChanged = uniqueChanged.slice(0, SWARM_HANDOFF_MAX_DIRTY_FILES);
      const omittedChanged = uniqueChanged.length - shownChanged.length;
      const cfAttrs = [`count="${uniqueChanged.length}"`];
      if (omittedChanged > 0) {
        cfAttrs.push(`shown="${shownChanged.length}"`, `omitted="${omittedChanged}"`);
      }
      lines.push(`    <changed_files ${cfAttrs.join(' ')}>`);
      for (const filePath of shownChanged) {
        lines.push(`      <file path="${escapeXmlAttr(filePath)}" />`);
      }
      if (omittedChanged > 0) {
        lines.push(
          `      <omitted_changed_files count="${omittedChanged}" note="Only top ${SWARM_HANDOFF_MAX_DIRTY_FILES} changed files are listed; inspect checkout directly for full diff." />`,
        );
      }
      lines.push('    </changed_files>');
    }
  }

  lines.push('  </host_attested_workspace_state>');
  return lines.join('\n');
}

function formatPersistentMemoryIndexXml(memoryIndex: string | undefined): string | null {
  if (!memoryIndex || memoryIndex.trim().length === 0) return null;
  const normalized = memoryIndex.replace(/^\r?\n+|\r?\n+$/g, '');
  return `  <persistent_memory_index>\n${escapeXmlText(normalized)}\n  </persistent_memory_index>`;
}

interface BoardWindowBuildResult {
  xml: string;
  included_seqs: number[];
  truncated: boolean;
}

function buildRelevantBoardWindowXml(
  messages: readonly SwarmBoardMessage[],
  maxSeq: number,
  options: {
    seqAttrName: 'spawn_board_seq' | 'delivered_seq';
    maxChars: number;
    recentCount: number;
    currentEpoch?: number;
  },
): BoardWindowBuildResult {
  const safeMaxSeq = nonNegativeInt(maxSeq, 0);
  const safeMaxChars = nonNegativeInt(options.maxChars, SWARM_HANDOFF_DEFAULT_MAX_CHARS);
  const safeRecentCount = nonNegativeInt(options.recentCount, SWARM_HANDOFF_DEFAULT_RECENT_POSTS);

  const eligible = dedupeAndSortBoardMessages(messages, 0, safeMaxSeq);

  // Build prioritized candidate list:
  // When currentEpoch is provided, prioritize current-epoch high-signal posts (and substantive
  // current-epoch recent posts) ahead of prior-epoch high-signal posts so new workers focus on
  // the current phase rather than stale tasks from earlier epochs.
  // Otherwise:
  //   1) High-signal kinds (directive, blocker, result, handoff, review_request), newest first
  //   2) Remaining posts from the newest K window, newest first
  const recentSliceStart = Math.max(0, eligible.length - safeRecentCount);
  const recentSeqs = new Set<number>();
  for (let i = recentSliceStart; i < eligible.length; i += 1) {
    const msg = eligible[i];
    if (msg) recentSeqs.add(msg.seq);
  }

  const currentEpoch =
    typeof options.currentEpoch === 'number' &&
    Number.isFinite(options.currentEpoch) &&
    options.currentEpoch >= 1
      ? Math.floor(options.currentEpoch)
      : null;

  let candidates: SwarmBoardMessage[];
  if (currentEpoch !== null) {
    const currentPriority: SwarmBoardMessage[] = [];
    const currentRecentSubstantive: SwarmBoardMessage[] = [];
    const priorPriority: SwarmBoardMessage[] = [];
    const currentRecentChatter: SwarmBoardMessage[] = [];
    const priorRecent: SwarmBoardMessage[] = [];
    for (let i = eligible.length - 1; i >= 0; i -= 1) {
      const msg = eligible[i];
      if (!msg) continue;
      const isCurrent = msg.epoch >= currentEpoch;
      if (SWARM_HANDOFF_PRIORITY_KINDS.has(msg.kind)) {
        if (isCurrent) {
          currentPriority.push(msg);
        } else {
          priorPriority.push(msg);
        }
      } else if (recentSeqs.has(msg.seq)) {
        if (isCurrent) {
          if (msg.kind === 'ack' || msg.kind === 'status_update') {
            currentRecentChatter.push(msg);
          } else {
            currentRecentSubstantive.push(msg);
          }
        } else {
          priorRecent.push(msg);
        }
      }
    }
    candidates = [
      ...currentPriority,
      ...currentRecentSubstantive,
      ...priorPriority,
      ...currentRecentChatter,
      ...priorRecent,
    ];
  } else {
    const tier1: SwarmBoardMessage[] = [];
    const tier2: SwarmBoardMessage[] = [];
    for (let i = eligible.length - 1; i >= 0; i -= 1) {
      const msg = eligible[i];
      if (!msg) continue;
      if (SWARM_HANDOFF_PRIORITY_KINDS.has(msg.kind)) {
        tier1.push(msg);
      } else if (recentSeqs.has(msg.seq)) {
        tier2.push(msg);
      }
    }
    candidates = [...tier1, ...tier2];
  }
  const filteredOutCount = eligible.length - candidates.length;

  const formatCursorHint = (includedSeqs: readonly number[], truncated: boolean): string => {
    const earliestIncluded = includedSeqs.length > 0 ? includedSeqs[0]! : null;
    if (safeMaxSeq === 0) {
      return '    <cursor_hint tool="swarm_read_board" after_seq="0" to_seq="0">No prior board messages exist yet; use swarm_read_board to inspect future posts.</cursor_hint>';
    }
    if (earliestIncluded !== null && earliestIncluded > 1) {
      const olderToSeq = earliestIncluded - 1;
      const reasonText = truncated
        ? `Earlier or lower-priority posts up to seq ${safeMaxSeq} were omitted.`
        : `Messages prior to seq ${earliestIncluded} are not in this window.`;
      return `    <cursor_hint tool="swarm_read_board" from_seq="1" to_seq="${olderToSeq}" max_seq="${safeMaxSeq}">${escapeXmlText(reasonText)} Call swarm_read_board(from_seq=1, to_seq=${olderToSeq}) or swarm_read_board(after_seq=0, to_seq=${safeMaxSeq}) to inspect older messages.</cursor_hint>`;
    }
    if (truncated) {
      return `    <cursor_hint tool="swarm_read_board" from_seq="1" to_seq="${safeMaxSeq}">Some posts up to seq ${safeMaxSeq} were omitted or truncated due to size limits. Call swarm_read_board(from_seq=1, to_seq=${safeMaxSeq}) to inspect full history.</cursor_hint>`;
    }
    return `    <cursor_hint tool="swarm_read_board" from_seq="1" to_seq="${safeMaxSeq}">All provided posts up to seq ${safeMaxSeq} are included. Use swarm_read_board(after_seq=0, to_seq=${safeMaxSeq}) to re-query history at any time.</cursor_hint>`;
  };

  const renderWindow = (
    selectedPosts: ReadonlyArray<{ seq: number; xml: string }>,
    truncated: boolean,
  ): string => {
    const seqs = selectedPosts.map((item) => item.seq);
    const attrs = [
      `${options.seqAttrName}="${safeMaxSeq}"`,
      `included_count="${selectedPosts.length}"`,
      `total_eligible="${eligible.length}"`,
      `truncated="${truncated ? 'true' : 'false'}"`,
    ];
    const hintLine = formatCursorHint(seqs, truncated);
    const lines = [`  <relevant_board_window ${attrs.join(' ')}>`, hintLine];
    for (const item of selectedPosts) {
      lines.push(item.xml);
    }
    lines.push('  </relevant_board_window>');
    return lines.join('\n');
  };

  // Reserve space for the wrapper and worst-case cursor hint so the final <relevant_board_window> stays within maxChars.
  const worstCaseShell = renderWindow([{ seq: Math.max(2, safeMaxSeq), xml: '' }], true);
  const postBudget = Math.max(0, safeMaxChars - worstCaseShell.length - 16);

  const selected: Array<{ seq: number; xml: string }> = [];
  let usedChars = 0;
  let budgetTruncated = false;

  for (const msg of candidates) {
    const rendered = renderBoardPostXml(msg, '    ');
    if (!rendered) continue;
    const needed = rendered.xml.length + (selected.length > 0 ? 1 : 0);
    if (usedChars + needed <= postBudget) {
      selected.push({ seq: msg.seq, xml: rendered.xml });
      usedChars += needed;
      continue;
    }

    budgetTruncated = true;
    if (selected.length === 0 && postBudget >= 120) {
      const clipped = renderBoardPostXml(msg, '    ', postBudget);
      if (clipped) {
        selected.push({ seq: msg.seq, xml: clipped.xml });
        usedChars += clipped.xml.length;
      }
    }
  }

  selected.sort((a, b) => a.seq - b.seq);
  const includedSeqs = selected.map((item) => item.seq);
  const truncated = budgetTruncated || filteredOutCount > 0 || selected.length < eligible.length;

  return {
    xml: renderWindow(selected, truncated),
    included_seqs: includedSeqs,
    truncated,
  };
}

/**
 * Deterministic Two-Tier Context Transfer resolver for `swarm_spawn`.
 * Checks downgrade conditions in strict priority order:
 *   source_missing -> cross_vendor -> cross_node -> cross_profile
 *   -> provider_no_native_fork -> no_settled_turn
 *   -> source_mid_turn_head_only -> source_fork_ineligible
 */
export function resolveContextTransfer(input: SwarmForkResolutionInput): SwarmForkResolution {
  if (input.requested_mode === 'fresh') {
    return {
      context_transfer: 'fresh',
      degrade_reason: null,
      native_fork_from: null,
      inherited_delivered_seq: 0,
      needs_fork_boundary_delta: false,
    };
  }

  const degrade = (reason: SwarmForkDegradeReason): SwarmForkResolution => ({
    context_transfer: 'structured_handoff',
    degrade_reason: reason,
    native_fork_from: null,
    inherited_delivered_seq: 0,
    needs_fork_boundary_delta: false,
  });

  if (!input.source_member) {
    return degrade('source_missing');
  }
  if (input.source_member.provider !== input.target_provider) {
    return degrade('cross_vendor');
  }
  if (input.source_member.node_id !== input.target_node_id) {
    return degrade('cross_node');
  }
  if (input.source_member.agent_profile_id !== input.target_profile_id) {
    return degrade('cross_profile');
  }
  if (!input.provider_supports_native_fork) {
    return degrade('provider_no_native_fork');
  }
  const settledSessionId = input.source_settled_session_id?.trim() ?? '';
  if (settledSessionId.length === 0) {
    return degrade('no_settled_turn');
  }
  if (input.provider_head_only_fork && input.source_is_mid_turn) {
    return degrade('source_mid_turn_head_only');
  }
  const ineligibleReason = input.source_fork_ineligible_reason?.trim() ?? '';
  if (ineligibleReason.length > 0) {
    return degrade(
      input.source_is_mid_turn && ineligibleReason === 'BUSY'
        ? 'source_mid_turn_head_only'
        : 'source_fork_ineligible',
    );
  }

  return {
    context_transfer: 'native_fork',
    degrade_reason: null,
    native_fork_from: { session_id: settledSessionId, boundary: 'after' },
    inherited_delivered_seq: nonNegativeInt(input.source_settled_board_seq, 0),
    needs_fork_boundary_delta: Boolean(input.source_is_mid_turn),
  };
}

/**
 * Tier 2 deterministic (zero-LLM) 5-section XML-framed handoff pack.
 */
export function buildStructuredHandoffPack(
  input: SwarmStructuredHandoffInput,
): SwarmStructuredHandoffResult {
  const spawnBoardSeq = nonNegativeInt(input.spawn_board_seq, 0);
  const callerRole = input.caller_role ?? defaultMemberRole(input.caller_name);
  const targetRole = input.target_role ?? 'worker';
  const sourceLabel =
    input.source_member_name && input.source_member_name.trim().length > 0
      ? input.source_member_name.trim()
      : input.caller_name;
  const reasonAttr = input.degrade_reason ?? 'structured_handoff';

  const overviewXml = formatOverviewSectionXml(input.overview, {
    swarm_id: input.swarm_id,
    title: input.title,
    goal: input.goal,
  });

  const briefAttrs = [
    `caller="${escapeXmlAttr(input.caller_name)}"`,
    `caller_role="${escapeXmlAttr(callerRole)}"`,
    `role="${escapeXmlAttr(targetRole)}"`,
    `permission="${escapeXmlAttr(input.target_permission)}"`,
    `workspace="${escapeXmlAttr(input.target_workspace)}"`,
  ];
  if (input.target_name && input.target_name.trim().length > 0) {
    briefAttrs.push(`target="${escapeXmlAttr(input.target_name.trim())}"`);
  }
  const assignmentBriefXml = [
    `  <assignment_brief ${briefAttrs.join(' ')}>`,
    `    <brief>${escapeXmlText(input.brief)}</brief>`,
    '  </assignment_brief>',
  ].join('\n');

  const workspaceStateXml = formatWorkspaceStateSectionXml(input.workspace_state);

  const boardWindow = buildRelevantBoardWindowXml(input.board_messages, spawnBoardSeq, {
    seqAttrName: 'spawn_board_seq',
    maxChars: input.max_chars ?? SWARM_HANDOFF_DEFAULT_MAX_CHARS,
    recentCount: input.recent_posts_count ?? SWARM_HANDOFF_DEFAULT_RECENT_POSTS,
    currentEpoch: input.current_epoch,
  });

  const memoryIndexXml = formatPersistentMemoryIndexXml(input.memory_index);
  const boundaryNoticeXml = `  <note context_transfer="structured_handoff" reason="${escapeXmlAttr(reasonAttr)}" source="${escapeXmlAttr(sourceLabel)}">History from ${escapeXmlText(sourceLabel)} was not cloned; inspect files directly.</note>`;

  const rootAttrs = [
    'context_transfer="structured_handoff"',
    `reason="${escapeXmlAttr(reasonAttr)}"`,
    `spawn_board_seq="${spawnBoardSeq}"`,
  ];
  if (input.swarm_id) rootAttrs.push(`swarm_id="${escapeXmlAttr(input.swarm_id)}"`);

  const sections = [
    `<swarm_structured_handoff_pack ${rootAttrs.join(' ')}>`,
    overviewXml,
    assignmentBriefXml,
    workspaceStateXml,
    boardWindow.xml,
  ];
  if (memoryIndexXml) sections.push(memoryIndexXml);
  sections.push(boundaryNoticeXml, '</swarm_structured_handoff_pack>');
  const text = sections.join('\n');

  return {
    text,
    included_seqs: boardWindow.included_seqs,
    truncated: boardWindow.truncated,
  };
}

/**
 * Tier 1 native fork delta appended when the source member invoked `fork` mid-turn (turn T),
 * so native history was anchored after settled turn T-1.
 */
export function buildForkBoundaryDelta(input: SwarmForkBoundaryDeltaInput): string {
  const forkedAfterSeq = nonNegativeInt(input.forked_after_seq, 0);
  const maxBoardSeq =
    input.current_board_seq !== undefined
      ? Math.max(forkedAfterSeq, nonNegativeInt(input.current_board_seq, forkedAfterSeq))
      : input.board_messages.reduce((max, msg) => (msg.seq > max ? msg.seq : max), forkedAfterSeq);
  const maxChars = nonNegativeInt(
    input.max_chars ?? SWARM_FORK_DELTA_DEFAULT_MAX_CHARS,
    SWARM_FORK_DELTA_DEFAULT_MAX_CHARS,
  );

  const postsAfter = dedupeAndSortBoardMessages(input.board_messages, forkedAfterSeq, maxBoardSeq);

  const briefAttrs = [`caller="${escapeXmlAttr(input.caller_name)}"`];
  if (input.target_name && input.target_name.trim().length > 0) {
    briefAttrs.push(`target="${escapeXmlAttr(input.target_name.trim())}"`);
  }
  if (input.target_permission) {
    briefAttrs.push(`permission="${escapeXmlAttr(input.target_permission)}"`);
  }
  if (input.target_workspace) {
    briefAttrs.push(`workspace="${escapeXmlAttr(input.target_workspace)}"`);
  }

  const noticeXml = `  <note context_transfer="native_fork" source="${escapeXmlAttr(input.source_member_name)}" forked_after_session_id="${escapeXmlAttr(input.forked_after_session_id)}" forked_after_seq="${forkedAfterSeq}">Forked after ${escapeXmlText(input.source_member_name)}'s last settled turn; inspect files directly for any in-flight edits.</note>`;

  const briefXml = [
    `  <assignment_brief ${briefAttrs.join(' ')}>`,
    `    <brief>${escapeXmlText(input.brief)}</brief>`,
    '  </assignment_brief>',
  ].join('\n');

  // Keep the posts section compact within maxChars (prioritizing newest posts since the fork boundary).
  const postsBudget = Math.max(0, maxChars - 320);
  const selected: Array<{ seq: number; xml: string }> = [];
  let usedChars = 0;
  let truncated = false;

  for (let i = postsAfter.length - 1; i >= 0; i -= 1) {
    const msg = postsAfter[i];
    if (!msg) continue;
    const rendered = renderBoardPostXml(msg, '    ');
    if (!rendered) continue;
    const needed = rendered.xml.length + (selected.length > 0 ? 1 : 0);
    if (usedChars + needed <= postsBudget) {
      selected.push({ seq: msg.seq, xml: rendered.xml });
      usedChars += needed;
      continue;
    }
    truncated = true;
    if (selected.length === 0 && postsBudget >= 120) {
      const clipped = renderBoardPostXml(msg, '    ', postsBudget);
      if (clipped) {
        selected.push({ seq: msg.seq, xml: clipped.xml });
        usedChars += clipped.xml.length;
      }
    }
  }
  selected.sort((a, b) => a.seq - b.seq);

  let postsSectionXml: string;
  if (postsAfter.length === 0) {
    postsSectionXml = `  <board_posts_after_fork after_seq="${forkedAfterSeq}" count="0" total="0" truncated="false" />`;
  } else {
    const postLines = [
      `  <board_posts_after_fork after_seq="${forkedAfterSeq}" count="${selected.length}" total="${postsAfter.length}" truncated="${truncated ? 'true' : 'false'}">`,
    ];
    if (truncated) {
      postLines.push(
        `    <cursor_hint tool="swarm_read_board" after_seq="${forkedAfterSeq}" to_seq="${maxBoardSeq}">Some posts after seq ${forkedAfterSeq} were omitted or truncated. Call swarm_read_board(after_seq=${forkedAfterSeq}, to_seq=${maxBoardSeq}) to read them in full.</cursor_hint>`,
      );
    }
    for (const item of selected) {
      postLines.push(item.xml);
    }
    postLines.push('  </board_posts_after_fork>');
    postsSectionXml = postLines.join('\n');
  }

  const rootAttrs = [
    `forked_after_session_id="${escapeXmlAttr(input.forked_after_session_id)}"`,
    `forked_after_seq="${forkedAfterSeq}"`,
    `source_member="${escapeXmlAttr(input.source_member_name)}"`,
  ];

  return [
    `<fork_boundary_delta ${rootAttrs.join(' ')}>`,
    noticeXml,
    briefXml,
    postsSectionXml,
    '</fork_boundary_delta>',
  ].join('\n');
}

/**
 * Deterministic Self-Handoff Pack for DSH `swarm_switch_model` atomic reincarnation (`member_epoch += 1`).
 */
export function buildSelfHandoffPack(input: SwarmSelfHandoffInput): SwarmSelfHandoffResult {
  const deliveredSeq = nonNegativeInt(input.delivered_seq, 0);
  const memberEpoch = Math.max(1, nonNegativeInt(input.member_epoch, 1));
  const memberRole = input.member_role ?? defaultMemberRole(input.member_name);
  const oldModelLabel = formatModelLabel(input.old_model);
  const newModelLabel = formatModelLabel(input.new_model);
  const ownPostCount = nonNegativeInt(
    input.own_post_count ?? SWARM_SELF_HANDOFF_OWN_POST_COUNT,
    SWARM_SELF_HANDOFF_OWN_POST_COUNT,
  );
  const ownPostMaxChars = nonNegativeInt(
    input.own_post_max_chars ?? SWARM_SELF_HANDOFF_OWN_POST_MAX_CHARS,
    SWARM_SELF_HANDOFF_OWN_POST_MAX_CHARS,
  );

  const identityAttrs = [
    `member_name="${escapeXmlAttr(input.member_name)}"`,
    `role="${escapeXmlAttr(memberRole)}"`,
    `member_epoch="${memberEpoch}"`,
    `old_model="${escapeXmlAttr(oldModelLabel)}"`,
    `new_model="${escapeXmlAttr(newModelLabel)}"`,
    `model_transition="${escapeXmlAttr(`${oldModelLabel} -> ${newModelLabel}`)}"`,
    `reason="${escapeXmlAttr(input.reason)}"`,
  ];
  if (input.old_reasoning_effort !== undefined) {
    identityAttrs.push(
      `old_reasoning_effort="${escapeXmlAttr(formatModelLabel(input.old_reasoning_effort))}"`,
    );
  }
  if (input.new_reasoning_effort !== undefined) {
    identityAttrs.push(
      `new_reasoning_effort="${escapeXmlAttr(formatModelLabel(input.new_reasoning_effort))}"`,
    );
  }
  if (input.old_agent_profile_id) {
    identityAttrs.push(`old_agent_profile_id="${escapeXmlAttr(input.old_agent_profile_id)}"`);
  }
  if (input.new_agent_profile_id) {
    identityAttrs.push(`new_agent_profile_id="${escapeXmlAttr(input.new_agent_profile_id)}"`);
  }
  if (input.old_provider) {
    identityAttrs.push(`old_provider="${escapeXmlAttr(input.old_provider)}"`);
  }
  if (input.new_provider) {
    identityAttrs.push(`new_provider="${escapeXmlAttr(input.new_provider)}"`);
  }
  if (input.member_permission) {
    identityAttrs.push(`permission="${escapeXmlAttr(input.member_permission)}"`);
  }
  if (input.member_workspace) {
    identityAttrs.push(`workspace="${escapeXmlAttr(input.member_workspace)}"`);
  }
  const identityXml = `  <reincarnation_identity ${identityAttrs.join(' ')} />`;

  const overviewXml = formatOverviewSectionXml(input.overview, {
    swarm_id: input.swarm_id,
    title: input.title,
    goal: input.goal,
  });

  const originalBriefXml = [
    `  <original_brief member="${escapeXmlAttr(input.member_name)}" role="${escapeXmlAttr(memberRole)}">`,
    `    <brief>${escapeXmlText(input.original_brief)}</brief>`,
    '  </original_brief>',
  ].join('\n');

  const workspaceStateXml = formatWorkspaceStateSectionXml(
    input.workspace_state,
    input.changed_files,
  );

  const boardWindow = buildRelevantBoardWindowXml(input.board_messages, deliveredSeq, {
    seqAttrName: 'delivered_seq',
    maxChars: input.max_chars ?? SWARM_SELF_HANDOFF_DEFAULT_MAX_CHARS,
    recentCount: input.recent_posts_count ?? SWARM_HANDOFF_DEFAULT_RECENT_POSTS,
    currentEpoch: input.current_epoch,
  });

  // Bounded excerpt of the member's own last 2 board posts up to delivered_seq.
  const ownEligible = dedupeAndSortBoardMessages(input.board_messages, 0, deliveredSeq).filter(
    (msg) => msg.sender_name === input.member_name,
  );
  const ownRecent = ownPostCount > 0 ? ownEligible.slice(-ownPostCount) : [];
  const ownPostSeqs = ownRecent.map((msg) => msg.seq);
  let ownPostsTruncated = ownEligible.length > ownRecent.length;

  let ownPostsXml: string;
  if (ownRecent.length === 0) {
    ownPostsXml = `  <own_recent_posts member="${escapeXmlAttr(input.member_name)}" count="0" max_chars_per_post="${ownPostMaxChars}" />`;
  } else {
    const ownLines = [
      `  <own_recent_posts member="${escapeXmlAttr(input.member_name)}" count="${ownRecent.length}" total_own_posts="${ownEligible.length}" max_chars_per_post="${ownPostMaxChars}">`,
    ];
    for (const msg of ownRecent) {
      const excerpt = truncateForXmlText(msg.body, ownPostMaxChars);
      if (excerpt.truncated) ownPostsTruncated = true;
      const postAttrs = [
        `seq="${msg.seq}"`,
        `kind="${escapeXmlAttr(msg.kind)}"`,
        `mentions="${escapeXmlAttr(msg.mentions.join(','))}"`,
        `created_at="${escapeXmlAttr(msg.created_at)}"`,
        `original_chars="${msg.body.length}"`,
        `truncated="${excerpt.truncated ? 'true' : 'false'}"`,
      ];
      ownLines.push(`    <own_post ${postAttrs.join(' ')}>`);
      ownLines.push(`      <excerpt>${excerpt.escaped}</excerpt>`);
      ownLines.push('    </own_post>');
    }
    ownLines.push('  </own_recent_posts>');
    ownPostsXml = ownLines.join('\n');
  }

  const memoryIndexXml = formatPersistentMemoryIndexXml(input.memory_index);
  const ccHandoffXml =
    input.cc_handoff_summary && input.cc_handoff_summary.trim().length > 0
      ? [
          '  <cc_handoff_summary>',
          `    ${escapeXmlText(input.cc_handoff_summary.trim())}`,
          '  </cc_handoff_summary>',
        ].join('\n')
      : '';
  const isCrossProfile =
    Boolean(input.old_agent_profile_id) &&
    Boolean(input.new_agent_profile_id) &&
    input.old_agent_profile_id !== input.new_agent_profile_id;
  const transitionLabel = isCrossProfile
    ? `profile switch (${input.old_provider ?? 'prior'}/${oldModelLabel} -> ${input.new_provider ?? 'next'}/${newModelLabel})`
    : `model switch (${oldModelLabel} -> ${newModelLabel})`;
  const boundaryNoticeXml = `  <note context_continuity="handoff_reincarnated" member_name="${escapeXmlAttr(input.member_name)}" member_epoch="${memberEpoch}" reason="${escapeXmlAttr(input.reason)}">Continuing as ${escapeXmlText(input.member_name)} (epoch ${memberEpoch}) after ${escapeXmlText(transitionLabel)}; prior history was not cloned, inspect files directly.</note>`;

  const rootAttrs = [
    'context_continuity="handoff_reincarnated"',
    `member_name="${escapeXmlAttr(input.member_name)}"`,
    `member_epoch="${memberEpoch}"`,
    `delivered_seq="${deliveredSeq}"`,
  ];
  if (input.swarm_id) rootAttrs.push(`swarm_id="${escapeXmlAttr(input.swarm_id)}"`);

  const sections = [
    `<swarm_self_handoff_pack ${rootAttrs.join(' ')}>`,
    identityXml,
    overviewXml,
    originalBriefXml,
    workspaceStateXml,
    boardWindow.xml,
    ownPostsXml,
  ];
  if (ccHandoffXml) sections.push(ccHandoffXml);
  if (memoryIndexXml) sections.push(memoryIndexXml);
  sections.push(boundaryNoticeXml, '</swarm_self_handoff_pack>');
  const text = sections.join('\n');

  return {
    text,
    included_seqs: boardWindow.included_seqs,
    own_post_seqs: ownPostSeqs,
    truncated: boardWindow.truncated || ownPostsTruncated,
  };
}

/**
 * Clean XML block injected for the Coordinator (`depth = 0`) listing all active
 * user-authorized cross-vendor slots.
 */
export function formatAuthorizedSlotsXml(
  slots: readonly SwarmAuthorizedSlotRecord[],
  currentEpoch?: number,
): string {
  const activeSlots = slots.filter((slot) => slot.max_instances > 0);
  const isNewlyAuthorized = (slot: SwarmAuthorizedSlotRecord) =>
    currentEpoch !== undefined && currentEpoch > 1 && slot.epoch === currentEpoch;

  if (activeSlots.length === 0) {
    return '';
  }

  const lines: string[] = [
    `<swarm_authorized_slots count="${activeSlots.length}">`,
    '  <guidance>Reuse authorized_slot_id in swarm_spawn for cross-vendor workers in this Swarm; model and reasoning_effort are locked.</guidance>',
  ];
  if (activeSlots.some(isNewlyAuthorized)) {
    lines.push(
      '  <note>The user just authorized or updated the slot(s) marked newly_authorized=&quot;true&quot; in this turn (with locked model and reasoning_effort). Call swarm_spawn with their exact authorized_slot_id as requested.</note>',
    );
  }

  for (const slot of activeSlots) {
    const attrs = [
      `slot_id="${escapeXmlAttr(slot.slot_id)}"`,
      `provider="${escapeXmlAttr(slot.provider)}"`,
      `node_id="${escapeXmlAttr(slot.node_id)}"`,
      `model="${escapeXmlAttr(formatModelLabel(slot.model))}"`,
      ...(slot.model_provider ? [`model_provider="${escapeXmlAttr(slot.model_provider)}"`] : []),
      `reasoning_effort="${escapeXmlAttr(formatModelLabel(slot.reasoning_effort))}"`,
      `spawned_count="${slot.spawned_count}"`,
      `display_label="${escapeXmlAttr(slot.display_label)}"`,
    ];
    if (isNewlyAuthorized(slot)) {
      attrs.push('newly_authorized="true"');
    }
    lines.push(`  <slot ${attrs.join(' ')} />`);
  }

  lines.push('</swarm_authorized_slots>');
  return lines.join('\n');
}
