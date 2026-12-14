/** Pure Swarm helpers (no API client or React), shared by the chat, the dock and tests. */

export interface SwarmSlotInput {
  agent_profile_id: string;
  provider: 'claude' | 'codex' | 'antigravity' | 'dsh' | 'minimax' | 'zcode' | 'grok';
  node_id: string;
  model: string | null;
  model_provider?: string | null;
  reasoning_effort: string | null;
  max_instances: number;
  display_label: string;
}

const OPEN_STATUSES = new Set(['active', 'paused', 'needs_attention']);
const MAIN_CHAT_ACTIVE_STATUSES = new Set(['active', 'needs_attention']);
const SWARM_PROVIDERS = new Set(['claude', 'codex', 'antigravity', 'dsh', 'minimax', 'zcode', 'grok']);

export const isSwarmOpen = (swarm?: { status: string } | null) => !!swarm && OPEN_STATUSES.has(swarm.status);

/**
 * True when the host conversation's main chat stays in Swarm mode (`active` or `needs_attention`;
 * explicitly `false` for `paused`, closed states, or absent).
 */
export function isSwarmActiveForMainChat(swarm?: { status: string } | null): boolean {
  return !!swarm && MAIN_CHAT_ACTIVE_STATUSES.has(swarm.status);
}

/** A coordinator can finish dispatching while its workers still own the current plan. */
export function conversationPlanLive(
  active: boolean,
  host: { id: string; status: string } | null | undefined,
  snapshot: { swarm: { id: string; status: string }; members: readonly { member_state: string }[] } | null | undefined,
  activity?: { swarm_id: string; status: string; working_members: number } | null,
): boolean {
  if (active) return true;
  const id = host?.id ?? activity?.swarm_id;
  if (!id || !isSwarmActiveForMainChat(host ?? activity)) return false;
  if (snapshot?.swarm.id === id)
    return (
      isSwarmActiveForMainChat(snapshot.swarm) &&
      snapshot.members.some(
        (member) =>
          member.member_state === 'working' ||
          member.member_state === 'queued' ||
          member.member_state === 'spawning',
      )
    );
  return activity?.swarm_id === id && isSwarmActiveForMainChat(activity) && activity.working_members > 0;
}

/** The conversation's current Swarm: the open one if any, otherwise the most recent one. */
export function pickConversationSwarm<T extends { status: string; created_at: string }>(swarms: readonly T[]): T | null {
  let best: T | null = null;
  for (const swarm of swarms) {
    if (!best) {
      best = swarm;
      continue;
    }
    const open = isSwarmOpen(swarm);
    const bestOpen = isSwarmOpen(best);
    if (open !== bestOpen ? open : swarm.created_at > best.created_at) best = swarm;
  }
  return best;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The agent-profile fields a slot needs; `Profile` from the profile list satisfies it. */
type SlotProfile = {
  id: string;
  name: string;
  provider: string;
  node_id: string;
  archived_at?: string | null;
  model?: string | null;
  model_provider?: string | null;
  reasoning_effort?: string | null;
};

/** Profiles that can be authorized as Swarm slots. */
export function swarmSlotCandidates<P extends SlotProfile>(profiles: readonly P[]): P[] {
  return profiles.filter((profile) => !profile.archived_at && SWARM_PROVIDERS.has(profile.provider));
}

/** Structured `@Agent` selection carried from the rich composer (may override model/effort). */
export interface SwarmMentionOverride {
  profileId: string;
  model?: string | null;
  modelProvider?: string | null;
  effort?: string | null;
}

/**
 * `@Agent Name` tokens in the /swarm text become authorized slots: the coordinator may spawn
 * those agents (other vendors or nodes) in addition to copies of itself. An e-mail style
 * `name@host` is not a mention. Structured `mentions` (from interactive inline pills) take
 * precedence so user-selected model & reasoning_effort overrides are preserved verbatim.
 */
export function extractSwarmSlots<P extends SlotProfile>(
  text: string,
  profiles: readonly P[],
  mentions: readonly SwarmMentionOverride[] = [],
): { slots: SwarmSlotInput[]; mentioned: P[] } {
  const candidates = swarmSlotCandidates(profiles);
  const byId = new Map(candidates.map((profile) => [profile.id, profile]));
  const slots: SwarmSlotInput[] = [];
  const mentioned: P[] = [];
  const mentionedIds = new Set<string>();
  const slotKeys = new Set<string>();
  let rest = text;

  const addSlot = (slot: SwarmSlotInput) => {
    const key = JSON.stringify([
      slot.agent_profile_id,
      slot.model,
      slot.model_provider ?? null,
      slot.reasoning_effort,
    ]);
    if (slotKeys.has(key)) return;
    slotKeys.add(key);
    slots.push(slot);
  };

  for (const mention of mentions) {
    const profile = byId.get(mention.profileId);
    if (!profile) continue;
    const slot = swarmSlotFromProfile(profile, {
      model: mention.model,
      modelProvider: mention.modelProvider,
      effort: mention.effort,
    });
    addSlot(slot);
    if (!mentionedIds.has(profile.id)) {
      mentionedIds.add(profile.id);
      mentioned.push(profile);
    }
    // Strip one `@Name` per structured mention so plain text can authorize the default separately.
    const singlePattern = new RegExp(
      '(^|[^A-Za-z0-9._%+-])[@＠]' + escapeRegExp(profile.name) + '(?![A-Za-z0-9_-])',
      'u',
    );
    rest = rest.replace(singlePattern, '$1');
  }

  // Longer names first so "@Claude Code Max" never also matches "@Claude Code".
  const ordered = [...candidates].sort((a, b) => b.name.length - a.name.length);
  for (const profile of ordered) {
    const globalPattern = new RegExp(
      '(^|[^A-Za-z0-9._%+-])[@＠]' + escapeRegExp(profile.name) + '(?![A-Za-z0-9_-])',
      'gu',
    );
    const next = rest.replace(globalPattern, '$1');
    if (next === rest) continue;
    if (!mentionedIds.has(profile.id)) {
      mentionedIds.add(profile.id);
      mentioned.push(profile);
    }
    addSlot(swarmSlotFromProfile(profile));
    rest = next;
  }
  return { slots, mentioned };
}

export interface SwarmCallSeatLike {
  profile: { id: string; provider: string; name: string };
  model?: string | null;
  modelProvider?: string | null;
  effort?: string | null;
  text: string;
  attachmentIds?: readonly string[];
}

/**
 * Merges any Call capsules (`callSeats`) into a `/swarm` or active-Swarm submission so a user who
 * typed `@Agent ...` before adding `/swarm` at the start never loses the capsule's text,
 * model/reasoning_effort selection, or attachments.
 */
export function mergeCallSeatsIntoSwarmInput(
  text: string,
  attachmentIds: readonly string[],
  mentions: readonly SwarmMentionOverride[] | undefined,
  seats: readonly SwarmCallSeatLike[],
): { text: string; attachmentIds: string[]; mentions: SwarmMentionOverride[] } {
  const mergedMentions: SwarmMentionOverride[] = [...(mentions ?? [])];
  const mergedAttachmentIds: string[] = [...attachmentIds];
  const seenAttachmentIds = new Set(mergedAttachmentIds);
  const parts: string[] = [];
  if (text.trim()) parts.push(text.trim());

  for (const seat of seats) {
    mergedMentions.push({
      profileId: seat.profile.id,
      ...(seat.model ? { model: seat.model } : {}),
      ...(seat.modelProvider ? { modelProvider: seat.modelProvider } : {}),
      ...(seat.effort ? { effort: seat.effort } : {}),
    });
    const seatBody = seat.text.trim();
    parts.push(seatBody ? `@${seat.profile.name} ${seatBody}` : `@${seat.profile.name}`);
    for (const id of seat.attachmentIds ?? []) {
      if (!seenAttachmentIds.has(id)) {
        seenAttachmentIds.add(id);
        mergedAttachmentIds.push(id);
      }
    }
  }

  return {
    text: parts.join(' ').trim(),
    attachmentIds: mergedAttachmentIds,
    mentions: mergedMentions,
  };
}

/** One authorized slot for an agent profile mentioned as `@Name`, with optional per-mention overrides. */
export function swarmSlotFromProfile(
  profile: SlotProfile,
  override?: { model?: string | null; modelProvider?: string | null; effort?: string | null },
): SwarmSlotInput {
  const overrideModel =
    typeof override?.model === 'string' && override.model.trim()
      ? override.model.trim().slice(0, 200)
      : null;
  const profileModel =
    typeof profile.model === 'string' && profile.model.trim()
      ? profile.model.trim().slice(0, 200)
      : null;
  const model = overrideModel ?? profileModel;
  const overrideModelProvider =
    typeof override?.modelProvider === 'string' && override.modelProvider.trim()
      ? override.modelProvider.trim().slice(0, 100)
      : null;
  const profileModelProvider =
    typeof profile.model_provider === 'string' && profile.model_provider.trim()
      ? profile.model_provider.trim().slice(0, 100)
      : null;
  const modelProvider =
    profile.provider === 'dsh' ? (overrideModelProvider ?? profileModelProvider) : null;
  const overrideEffort =
    typeof override?.effort === 'string' && override.effort.trim()
      ? override.effort.trim().slice(0, 64)
      : null;
  const profileEffort =
    typeof profile.reasoning_effort === 'string' && profile.reasoning_effort.trim()
      ? profile.reasoning_effort.trim().slice(0, 64)
      : null;
  // When the user explicitly overrides the model without picking an effort, do not leak an
  // incompatible effort default from the profile's original model.
  const effort = overrideModel ? overrideEffort : (overrideEffort ?? profileEffort);
  return {
    agent_profile_id: profile.id,
    provider: profile.provider as SwarmSlotInput['provider'],
    node_id: profile.node_id,
    model,
    ...(modelProvider ? { model_provider: modelProvider } : {}),
    reasoning_effort: effort,
    max_instances: 1,
    display_label: [profile.name, model].filter(Boolean).join(' · ').slice(0, 200),
  };
}

/** Per-turn authorized slot snapshot stored on `turn.swarm.authorized_slots`. */
export interface TurnSwarmAuthorizedSlot {
  slot_id?: string;
  agent_profile_id?: string;
  provider: string;
  node_id?: string;
  model?: string | null;
  model_provider?: string | null;
  reasoning_effort?: string | null;
  max_instances?: number;
  display_label: string;
}

/** Optional metadata attached by the coordinator onto host conversation turns belonging to a Swarm. */
export interface TurnSwarmMeta {
  swarm_id: string;
  role: 'coordinator';
  phase: 'dispatch' | 'report';
  is_followup_report?: boolean;
  authorized_slots?: readonly TurnSwarmAuthorizedSlot[];
}

/** Type-safe accessor for optional `turn.swarm` metadata so callers stay decoupled from client type versions. */
export function turnSwarmMeta(turn: unknown): TurnSwarmMeta | null {
  if (!turn || typeof turn !== 'object') return null;
  const raw = (turn as { swarm?: unknown }).swarm;
  if (!raw || typeof raw !== 'object') return null;
  const meta = raw as Record<string, unknown>;
  if (typeof meta.swarm_id !== 'string' || !meta.swarm_id) return null;
  if (meta.role !== 'coordinator') return null;
  if (meta.phase !== 'dispatch' && meta.phase !== 'report') return null;
  let authorizedSlots: TurnSwarmAuthorizedSlot[] | undefined;
  if (Array.isArray(meta.authorized_slots)) {
    const parsed: TurnSwarmAuthorizedSlot[] = [];
    for (const entry of meta.authorized_slots) {
      if (!entry || typeof entry !== 'object') continue;
      const slot = entry as Record<string, unknown>;
      const provider = typeof slot.provider === 'string' ? slot.provider.trim() : '';
      const displayLabel = typeof slot.display_label === 'string' ? slot.display_label.trim() : '';
      if (!provider || !displayLabel) continue;
      parsed.push({
        ...(typeof slot.slot_id === 'string' && slot.slot_id ? { slot_id: slot.slot_id } : {}),
        ...(typeof slot.agent_profile_id === 'string' && slot.agent_profile_id
          ? { agent_profile_id: slot.agent_profile_id }
          : {}),
        provider,
        ...(typeof slot.node_id === 'string' && slot.node_id ? { node_id: slot.node_id } : {}),
        model: typeof slot.model === 'string' && slot.model.trim() ? slot.model.trim() : null,
        ...(typeof slot.model_provider === 'string' && slot.model_provider.trim()
          ? { model_provider: slot.model_provider.trim() }
          : {}),
        reasoning_effort:
          typeof slot.reasoning_effort === 'string' && slot.reasoning_effort.trim()
            ? slot.reasoning_effort.trim()
            : null,
        ...(typeof slot.max_instances === 'number' ? { max_instances: slot.max_instances } : {}),
        display_label: displayLabel,
      });
    }
    if (parsed.length > 0) authorizedSlots = parsed;
  }
  return {
    swarm_id: meta.swarm_id,
    role: 'coordinator',
    phase: meta.phase,
    ...(typeof meta.is_followup_report === 'boolean' ? { is_followup_report: meta.is_followup_report } : {}),
    ...(authorizedSlots ? { authorized_slots: authorizedSlots } : {}),
  };
}

/** Structured `@Agent` mention metadata rendered as a capsule inside sent Swarm user bubbles. */
export interface SentMentionInfo {
  label: string;
  provider: string;
  model?: string | null;
  effort?: string | null;
  authorized?: boolean;
}

export type SentMentionSegment =
  | { type: 'text'; text: string }
  | { type: 'mention'; raw: string; mention: SentMentionInfo };

export interface SwarmMentionsSnapshotLike {
  swarm: { id: string };
  authorized_slots?: ReadonlyArray<{
    slot_id?: string;
    epoch?: number;
    agent_profile_id?: string;
    provider: string;
    model?: string | null;
    reasoning_effort?: string | null;
    display_label: string;
  }> | null;
}

const LEADING_SWARM_SLASH_RE = /^[ \t]*\/swarm(?:[ \t\r\n]|$)/i;

function resolveSlotMentionLabel(
  slot: {
    agent_profile_id?: string | null;
    display_label?: string | null;
    model?: string | null;
  },
  profilesById: ReadonlyMap<string, SlotProfile>,
): string {
  const raw = typeof slot.display_label === 'string' ? slot.display_label.trim() : '';
  const model = typeof slot.model === 'string' ? slot.model.trim() : '';
  if (raw) {
    if (model) {
      const suffix = ` · ${model}`;
      if (raw.endsWith(suffix) && raw.length > suffix.length) {
        return raw.slice(0, -suffix.length).trim();
      }
      const profileName = slot.agent_profile_id
        ? profilesById.get(slot.agent_profile_id)?.name?.trim()
        : '';
      if (profileName && raw.startsWith(`${profileName} · `)) {
        return profileName;
      }
    }
    return raw;
  }
  return slot.agent_profile_id ? (profilesById.get(slot.agent_profile_id)?.name?.trim() ?? '') : '';
}

/**
 * Resolves `@Agent` mention capsules to display for a sent user turn.
 * Only activates for Swarm user turns (`turn.swarm.phase === 'dispatch'` or leading `/swarm`),
 * so ordinary chat turns containing `@...` remain plain text.
 */
export function resolveTurnSentMentions<P extends SlotProfile>(
  turn: { text?: string | null; swarm?: unknown } | null | undefined,
  swarmSnapshot?: SwarmMentionsSnapshotLike | null,
  profiles: readonly P[] = [],
): SentMentionInfo[] {
  if (!turn) return [];
  const text = typeof turn.text === 'string' ? turn.text : '';
  const swarmMeta = turnSwarmMeta(turn);
  const isSwarmUserTurn = swarmMeta?.phase === 'dispatch' || LEADING_SWARM_SLASH_RE.test(text);
  if (!isSwarmUserTurn) return [];

  const profilesById = new Map(profiles.map((profile) => [profile.id, profile]));

  // Priority 1: exact per-turn slots attached to `turn.swarm.authorized_slots`.
  if (swarmMeta?.authorized_slots && swarmMeta.authorized_slots.length > 0) {
    const exact: SentMentionInfo[] = [];
    for (const slot of swarmMeta.authorized_slots) {
      const label = resolveSlotMentionLabel(slot, profilesById);
      if (!label) continue;
      exact.push({
        label,
        provider: slot.provider,
        model: slot.model ?? null,
        effort: slot.reasoning_effort ?? null,
        authorized: true,
      });
    }
    if (exact.length > 0) return exact;
  }

  // Priority 2: historical fallback from `swarmSnapshot.authorized_slots` (latest epoch / last entry per label).
  const byLabel = new Map<string, { epoch: number; mention: SentMentionInfo }>();
  if (
    swarmSnapshot &&
    (!swarmMeta || swarmSnapshot.swarm.id === swarmMeta.swarm_id) &&
    Array.isArray(swarmSnapshot.authorized_slots)
  ) {
    for (const slot of swarmSnapshot.authorized_slots) {
      const label = resolveSlotMentionLabel(slot, profilesById);
      if (!label) continue;
      const slotEpoch = typeof slot.epoch === 'number' ? slot.epoch : 0;
      const prev = byLabel.get(label);
      if (!prev || slotEpoch >= prev.epoch) {
        byLabel.set(label, {
          epoch: slotEpoch,
          mention: {
            label,
            provider: slot.provider,
            model: slot.model ?? null,
            effort: slot.reasoning_effort ?? null,
            authorized: true,
          },
        });
      }
    }
  }

  const resolved: SentMentionInfo[] = Array.from(byLabel.values(), (entry) => entry.mention);

  // Priority 3: profile fallback for older closed swarms not present in `swarmSnapshot`.
  for (const profile of swarmSlotCandidates(profiles)) {
    const label = profile.name.trim();
    if (!label || byLabel.has(label)) continue;
    const mention: SentMentionInfo = {
      label,
      provider: profile.provider,
      model: profile.model ?? null,
      effort: profile.reasoning_effort ?? null,
      authorized: true,
    };
    byLabel.set(label, { epoch: -1, mention });
    resolved.push(mention);
  }

  return resolved;
}

/**
 * Splits sent message text into alternating plain-text and matched `@Agent` mention segments,
 * respecting email boundaries (`user@host`), Chinese punctuation (`，@Agent`), full-width `＠`,
 * adjacent `@A@B`, longest-label-first matching, and sequential per-label consumption.
 */
export function splitTextWithSentMentions(
  text: string,
  mentions: readonly SentMentionInfo[],
): SentMentionSegment[] {
  if (!text) return [];
  if (!mentions.length) return [{ type: 'text', text }];

  const queues = new Map<string, SentMentionInfo[]>();
  const cursors = new Map<string, number>();
  for (const mention of mentions) {
    const label = mention.label.trim();
    if (!label) continue;
    const list = queues.get(label);
    if (list) list.push(mention);
    else queues.set(label, [mention]);
  }
  if (queues.size === 0) return [{ type: 'text', text }];

  const sortedLabels = Array.from(queues.keys()).sort((a, b) => b.length - a.length);
  const alternation = sortedLabels.map(escapeRegExp).join('|');
  const pattern = new RegExp(`[@＠](${alternation})(?![A-Za-z0-9_-])`, 'gu');

  const segments: SentMentionSegment[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    const prevWasMention =
      start === lastIndex &&
      segments.length > 0 &&
      segments[segments.length - 1]!.type === 'mention';
    if (start > 0 && !prevWasMention && /[A-Za-z0-9._%+-]/.test(text[start - 1]!)) {
      continue;
    }
    const label = match[1]!;
    const queue = queues.get(label);
    if (!queue || queue.length === 0) continue;
    const cursor = cursors.get(label) ?? 0;
    const mention = queue[Math.min(cursor, queue.length - 1)]!;
    cursors.set(label, cursor + 1);

    if (start > lastIndex) {
      segments.push({ type: 'text', text: text.slice(lastIndex, start) });
    }
    segments.push({
      type: 'mention',
      raw: match[0],
      mention,
    });
    lastIndex = start + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', text: text.slice(lastIndex) });
  }
  return segments;
}

/** True when a Swarm coordinator turn is a follow-up acceptance/report with no new user message to show. */
export function shouldHideSwarmUserBubble(turn: {
  text?: string | null;
  attachments?: readonly unknown[] | null;
}): boolean {
  const meta = turnSwarmMeta(turn);
  if (!meta) return false;
  if (meta.is_followup_report) return true;
  const hasText = typeof turn.text === 'string' && turn.text.trim().length > 0;
  const hasAttachments = Array.isArray(turn.attachments) && turn.attachments.length > 0;
  return !hasText && !hasAttachments;
}

const FINISHED_WORKSTREAM_STATUSES = new Set<string>(['verified', 'landed', 'completed']);
const DONE_WORKSTREAM_STATUSES = new Set(['verified', 'landed', 'cancelled', 'completed']);
const ACTIVE_MEMBER_STATES = new Set(['spawning', 'queued', 'working']);
const PROBLEM_MEMBER_STATES = new Set(['failed', 'unknown']);

export interface SwarmStandbySnapshotLike {
  swarm: {
    status: string;
    overview?: { workstreams?: ReadonlyArray<{ status: string }> } | null;
  };
  members: ReadonlyArray<{
    role?: string;
    member_state: string;
    runtime_state?: string;
  }>;
}

/**
 * True when an active Swarm has completed its current round and is standing by for the owner:
 * no member is working/queued/spawning/reconnecting, none is failed/unknown, and either the
 * coordinator is `waiting_for_user` or every tracked workstream is done.
 */
export function isSwarmRoundStandby(snapshot: SwarmStandbySnapshotLike | null | undefined): boolean {
  if (!snapshot || snapshot.swarm.status !== 'active') return false;
  let coordinatorWaitingForUser = false;
  for (const member of snapshot.members) {
    if (member.member_state === 'killed' || member.member_state === 'killing') continue;
    if (ACTIVE_MEMBER_STATES.has(member.member_state)) return false;
    if (PROBLEM_MEMBER_STATES.has(member.member_state) || member.runtime_state === 'reconnecting') return false;
    if (member.role === 'coordinator' && member.member_state === 'waiting_for_user') {
      coordinatorWaitingForUser = true;
    }
  }
  if (coordinatorWaitingForUser) return true;
  const workstreams = snapshot.swarm.overview?.workstreams ?? [];
  return workstreams.length > 0 && workstreams.every((ws) => DONE_WORKSTREAM_STATUSES.has(ws.status));
}

export interface SwarmStandbyMemberLike {
  role: string;
  member_state: string;
  runtime_state?: string | null;
}

export interface SwarmStandbyDetailSnapshotLike extends SwarmStandbySnapshotLike {
  landings?: ReadonlyArray<{ status: string }>;
  active_loop_edges?: ReadonlyArray<{ paused: boolean }>;
  budget?: { exhausted?: boolean };
  swarm: SwarmStandbySnapshotLike['swarm'] & {
    attention_reason?: string | null;
  };
}

/**
 * True when `@coordinator` is in `waiting_for_user` purely as calm post-completion standby
 * awaiting the user's next instruction — NOT because of a blocker, held landing, paused
 * loop, exhausted budget, troubled worker, or unfinished/blocked workstream.
 */
export function isCoordinatorCalmStandby(
  member: SwarmStandbyMemberLike,
  snapshot: SwarmStandbyDetailSnapshotLike | null | undefined,
): boolean {
  if (member.role !== 'coordinator' || member.member_state !== 'waiting_for_user') return false;
  if (!snapshot || snapshot.swarm.status !== 'active') return false;
  if (snapshot.swarm.attention_reason === 'EPOCH_WAKE_BUDGET_EXHAUSTED') return false;
  if (snapshot.budget?.exhausted) return false;
  if (snapshot.landings?.some((l) => l.status === 'held_for_user' || l.status === 'conflict')) {
    return false;
  }
  if (snapshot.active_loop_edges?.some((e) => e.paused)) return false;
  for (const item of snapshot.members) {
    if (item.member_state === 'killed' || item.member_state === 'killing') continue;
    if (ACTIVE_MEMBER_STATES.has(item.member_state)) return false;
    if (PROBLEM_MEMBER_STATES.has(item.member_state) || item.runtime_state === 'reconnecting') {
      return false;
    }
  }
  const workstreams = snapshot.swarm.overview?.workstreams ?? [];
  if (workstreams.length > 0 && !workstreams.every((ws) => DONE_WORKSTREAM_STATUSES.has(ws.status))) {
    return false;
  }
  return true;
}

/** Summarizes workstream completion progress for the Overview bar and inline Swarm status chip. */
export function countWorkstreamProgress(workstreams: ReadonlyArray<{ status: string }>): {
  done: number;
  total: number;
  active: number;
  blocked: number;
} {
  let done = 0;
  let active = 0;
  let blocked = 0;
  for (const ws of workstreams) {
    if (DONE_WORKSTREAM_STATUSES.has(ws.status)) done += 1;
    else if (ws.status === 'in_progress' || ws.status === 'review') active += 1;
    else if (ws.status === 'blocked' || ws.status === 'failed') blocked += 1;
  }
  return { done, total: workstreams.length, active, blocked };
}

export type SwarmWorkstreamStatus =
  | 'pending'
  | 'in_progress'
  | 'review'
  | 'verified'
  | 'landed'
  | 'completed'
  | 'blocked'
  | 'failed'
  | 'cancelled';

export type EffectiveWorkstreamStatus = SwarmWorkstreamStatus | 'stopped';

export interface SwarmWorkstreamLike {
  status: SwarmWorkstreamStatus;
  owner?: string | null;
}

export interface SwarmWorkstreamOwnerLike {
  name: string;
  member_state: string;
}

export interface SummarizedSwarmWorkstream<
  W extends SwarmWorkstreamLike = SwarmWorkstreamLike,
  M extends SwarmWorkstreamOwnerLike = SwarmWorkstreamOwnerLike,
> {
  workstream: W;
  owner: M | undefined;
  effectiveStatus: EffectiveWorkstreamStatus;
  finished: boolean;
}

export interface SwarmWorkstreamSummary<
  W extends SwarmWorkstreamLike = SwarmWorkstreamLike,
  M extends SwarmWorkstreamOwnerLike = SwarmWorkstreamOwnerLike,
> {
  items: Array<SummarizedSwarmWorkstream<W, M>>;
  total: number;
  done: number;
  active: number;
  attention: number;
  stopped: number;
  pending: number;
}

/**
 * Derives a workstream's display status from its recorded status and its owner's live state.
 * Terminal / already-problem statuses are never overwritten; only `in_progress` / `review`
 * reflect a failed, blocked, or stopped owner (normal `waiting` is not overridden).
 */
export function effectiveWorkstreamStatus(
  ws: Pick<SwarmWorkstreamLike, 'status'>,
  owner?: Pick<SwarmWorkstreamOwnerLike, 'member_state'> | null,
): EffectiveWorkstreamStatus {
  if (DONE_WORKSTREAM_STATUSES.has(ws.status) || ws.status === 'blocked' || ws.status === 'failed') {
    return ws.status;
  }
  if ((ws.status === 'in_progress' || ws.status === 'review') && owner) {
    if (owner.member_state === 'failed') return 'failed';
    if (owner.member_state === 'unknown' || owner.member_state === 'waiting_for_user') return 'blocked';
    if (
      owner.member_state === 'stopped' ||
      owner.member_state === 'killed' ||
      owner.member_state === 'killing'
    ) {
      return 'stopped';
    }
  }
  return ws.status;
}

/** Single-source-of-truth workstream derivation for Overview progress header and task rows. */
export function summarizeSwarmWorkstreams<
  W extends SwarmWorkstreamLike,
  M extends SwarmWorkstreamOwnerLike,
>(workstreams: readonly W[], members: readonly M[]): SwarmWorkstreamSummary<W, M> {
  const membersByName = new Map<string, M>();
  for (const member of members) membersByName.set(member.name, member);

  const items: Array<SummarizedSwarmWorkstream<W, M>> = [];
  let done = 0;
  let active = 0;
  let attention = 0;
  let stopped = 0;
  let pending = 0;

  for (const workstream of workstreams) {
    const owner = workstream.owner ? membersByName.get(workstream.owner) : undefined;
    const effectiveStatus = effectiveWorkstreamStatus(workstream, owner);
    const finished = FINISHED_WORKSTREAM_STATUSES.has(effectiveStatus);
    items.push({ workstream, owner, effectiveStatus, finished });

    if (finished) done += 1;
    else if (effectiveStatus === 'in_progress' || effectiveStatus === 'review') active += 1;
    else if (effectiveStatus === 'failed' || effectiveStatus === 'blocked') attention += 1;
    else if (effectiveStatus === 'stopped') stopped += 1;
    else if (effectiveStatus === 'pending') pending += 1;
  }

  return {
    items,
    total: workstreams.length,
    done,
    active,
    attention,
    stopped,
    pending,
  };
}

export interface SwarmBoardMessageLike {
  seq: number;
  sender_name: string | null;
  kind: string;
  priority: string;
  mentions: readonly string[];
  body: string;
  attested_evidence?: {
    changed_paths?: readonly string[];
  } | null;
}

const BOARD_ATTENTION_KINDS = new Set([
  'blocker',
  'question',
  'review_request',
  'circuit_breaker',
  'system_fallback',
]);

/** Pure Agent Board filter: hides owner directives (`sender_name === null && kind === 'directive'`) and applies attention/member/search filters. */
export function filterSwarmBoardMessages<M extends SwarmBoardMessageLike>(
  messages: readonly M[],
  options: {
    mode: 'all' | 'attention';
    member?: string | null;
    query?: string;
  },
): M[] {
  const member = options.member?.trim() || null;
  const q = options.query?.trim().toLowerCase() ?? '';
  return messages.filter((message) => {
    if (message.sender_name === null && message.kind === 'directive') return false;
    if (options.mode === 'attention' && !BOARD_ATTENTION_KINDS.has(message.kind) && message.priority !== 'urgent') {
      return false;
    }
    if (member) {
      const senderMatch = message.sender_name === member;
      const mentionMatch = message.mentions.includes(member);
      if (!senderMatch && !mentionMatch) return false;
    }
    if (q) {
      const seqStr = `#${message.seq}`;
      const senderStr = message.sender_name ? `@${message.sender_name}`.toLowerCase() : 'system 系统';
      const mentionsStr = message.mentions.map((n) => `@${n}`).join(' ').toLowerCase();
      const pathsStr = (message.attested_evidence?.changed_paths ?? []).join(' ').toLowerCase();
      const haystack = `${seqStr} ${senderStr} ${mentionsStr} ${message.kind.toLowerCase()} ${message.body.toLowerCase()} ${pathsStr}`;
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

/** Returns a new array of board messages sorted newest-first (`seq` descending). */
export function sortSwarmBoardMessagesNewestFirst<M extends { seq: number }>(
  messages: readonly M[],
): M[] {
  return [...messages].sort((a, b) => b.seq - a.seq);
}

/**
 * Computes the immediately preceding contiguous `swarm.board_read` window before `oldestLoadedSeq`.
 * Returns `null` once seq #1 is already loaded.
 */
export function computeSwarmBoardOlderPageQuery(
  oldestLoadedSeq: number,
  pageSize = 50,
): { from_seq: number; to_seq: number; limit: number } | null {
  if (!Number.isFinite(oldestLoadedSeq) || oldestLoadedSeq <= 1) return null;
  const oldest = Math.floor(oldestLoadedSeq);
  const limit = Math.max(1, Math.floor(pageSize));
  return {
    from_seq: Math.max(1, oldest - limit),
    to_seq: oldest - 1,
    limit,
  };
}

/**
 * Merges two board message lists by `seq` (preferring `incoming` on collision) and returns them
 * sorted ascending by `seq`, preserving messages that slid out of a newer snapshot window.
 */
export function mergeSwarmBoardMessages<M extends { seq: number }>(
  existing: readonly M[],
  incoming: readonly M[],
): M[] {
  const bySeq = new Map<number, M>();
  for (const message of existing) bySeq.set(message.seq, message);
  for (const message of incoming) bySeq.set(message.seq, message);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

const LEADING_DONE_TAG_RE =
  /^[ \t]*(?:\*\*`\[done\]`\*\*|\*\*\[done\]\*\*|`\[done\]`|\[done\])[ \t]*(?:(?:[:：]|[-—–])[ \t]*)?(?:\r?\n+)?/i;

/**
 * Detects and strips a leading `[done]` team-closure protocol prefix (including markdown
 * inline-code or bold variants like `` `[done]` `` and `**[done]**`) so the Board UI can
 * render a clean completion badge in the header instead of raw ASCII `[done]` in the body.
 */
export function parseSwarmBoardBodyPrefix(body: string): { done: boolean; body: string } {
  if (!body) return { done: false, body: '' };
  const match = LEADING_DONE_TAG_RE.exec(body);
  if (!match) return { done: false, body };
  return {
    done: true,
    body: body.slice(match[0].length),
  };
}

