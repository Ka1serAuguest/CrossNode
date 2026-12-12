import type {
  AssistantOutput,
  AssistantOutputImage,
  AssistantOutputMessage,
  ReplyImageSnapshot,
} from '../../contracts/src/assistant-output.ts';
import type { Plan } from '../../contracts/src/plan.ts';
import {
  applyPlanUpdate,
  extractPlanFromToolResult,
  extractPlanUpdate,
  sanitizePlan,
} from '../../contracts/src/plan.ts';
import {
  sanitizeNextSteps,
  extractNextStepsFromText,
  stripStreamingNextStepsSuffix,
  type NextStepSuggestion,
} from '../../contracts/src/next-steps.ts';
import { z } from 'zod';
import {nativeAgentSourceSchema} from '../../contracts/src/native-subagents.ts';
import {codexNativeGoalStateSchema,codexNativeGoalResultSchema} from '../../contracts/src/codex-native-goal.ts';

type Provider = 'claude' | 'codex' | 'dsh' | 'antigravity' | 'minimax' | 'zcode' | 'grok';
type ObjectValue = Record<string, any>;
type Phase = 'commentary' | 'partial_answer' | 'final_answer';

export const MAX_ASSISTANT_MESSAGE_CHARACTERS = 150_000;
export const MAX_ASSISTANT_HISTORY_CHARACTERS = 50_000;
export const MAX_ASSISTANT_OUTPUT_MESSAGES = 256;
const MAX_ID_LENGTH = 512;
const MAX_ASSISTANT_OUTPUT_IMAGES = 256;

// This projection also reads historical/cached data. Never trust an event's URL,
// MIME type, byte count or extra provider fields just because it was persisted.
const imageAssetSchema = z.object({
  artifact_id: z.string().max(MAX_ID_LENGTH).regex(/^artifact_[a-zA-Z0-9_-]+$/),
  asset_url: z.string().max(4096),
  mime_type: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  bytes: z.number().int().positive().max(20 * 1024 * 1024),
  width: z.number().int().positive().max(65535).optional(),
  height: z.number().int().positive().max(65535).optional(),
}).refine((asset) => {
  const prefix = '/api/v1/attachments/' + asset.artifact_id + '?project_id=';
  if (!asset.asset_url.startsWith(prefix)) return false;
  const query = asset.asset_url.slice(prefix.length);
  try {
    const project = decodeURIComponent(query);
    return project.length > 0 && project.length <= MAX_ID_LENGTH &&
      !/[\u0000-\u001f\u007f]/u.test(project) && encodeURIComponent(project) === query;
  } catch { return false; }
});
const imageSchema = z.object({
  id: z.string().min(1).max(MAX_ID_LENGTH),
  agent_source: nativeAgentSourceSchema.optional(),
  status: z.enum(['generating', 'completed', 'failed', 'cancelled', 'unavailable']),
  started_at: z.iso.datetime({ offset: true }).max(64),
  updated_at: z.iso.datetime({ offset: true }).max(64),
  asset: imageAssetSchema.optional(),
  preview: imageAssetSchema.optional(),
  error: z.object({ code: z.string().min(1).max(128), message: z.string().max(2048) }).optional(),
}).refine((image) => image.status !== 'completed' || image.asset !== undefined)
  .refine((image) => image.asset === undefined || image.status === 'completed');

type ImageTerminalStatus = 'failed' | 'cancelled' | 'unavailable';
function imageTerminalStatus(value: unknown): ImageTerminalStatus | undefined {
  return value === 'failed' || value === 'cancelled' || value === 'unavailable' ? value : undefined;
}

function validatedImages(value: unknown): AssistantOutputImage[] {
  if (!Array.isArray(value)) return [];
  const result: AssistantOutputImage[] = [];
  for (const entry of value.slice(0, MAX_ASSISTANT_OUTPUT_IMAGES)) {
    const parsed = imageSchema.safeParse(entry);
    if (parsed.success && !result.some((image) => image.id === parsed.data.id)) result.push(parsed.data);
  }
  return result;
}

const replyImageSnapshotSchema = z.object({
  src: z.string().min(1).max(4096),
  asset: imageAssetSchema,
});

function validatedReplyImages(value: unknown): ReplyImageSnapshot[] {
  if (!Array.isArray(value)) return [];
  const result: ReplyImageSnapshot[] = [];
  for (const entry of value) {
    const parsed = replyImageSnapshotSchema.safeParse(entry);
    if (!parsed.success) continue;
    const index = result.findIndex((existing) => existing.src === parsed.data.src);
    if (index >= 0) {
      result[index] = parsed.data;
    } else if (result.length < MAX_ASSISTANT_OUTPUT_IMAGES) {
      result.push(parsed.data);
    }
  }
  return result;
}

interface OutputMessage extends AssistantOutputMessage {
  characters: number;
  native_id?: string;
  /** Claude transcript record UUIDs differ from the provider message ID. */
  native_uuids?: string[];
  native_turn?: number;
  has_tools?: boolean;
  candidate?: boolean;
  settled?: boolean;
  phase?: Phase;
}
interface ClaudeState {
  message_id: string | null;
  output_id: string | null;
  streamed: boolean;
  snapshot: boolean;
  suppressed: boolean;
  excluded_blocks: number[];
}
interface CodexState {
  thread_id: string | null;
  turn_id: string | null;
  input_message_ids?: string[];
  goal_id?:string;
  goal_created_at?:number;
}
interface DshState {
  session_id: string | null;
  goal_id?: string;
  prompt_message_id?: string;
  turn: number | null;
  step: number | null;
  attempt_id: string | null;
  revision: number;
  output_id: string | null;
  settled: boolean;
  ended: string | null;
  blocked: boolean;
}

/** Persist this complete value. Only assistantOutputView may enter the public API. */
export interface AssistantOutputProjection extends AssistantOutput {
  projection_version: 1;
  provider: Provider;
  messages: OutputMessage[];
  sequence: number;
  event_seq: number | null;
  active_id: string | null;
  terminated: boolean;
  image_terminal_status?: ImageTerminalStatus;
  plan?: Plan;
  retired_ids: string[];
  claude_session_id?: string;
  claude_retracted_uuids?: string[];
  claude?: ClaudeState;
  codex?: CodexState;
  dsh?: DshState;
  antigravity_session_id?: string;
  antigravity_tool_ids?: string[];
  minimax_session_id?: string;
  minimax_block_id?: string;
  minimax_tool_ids?: string[];
  zcode_session_id?: string;
  zcode_tool_ids?: string[];
  grok_session_id?: string;
  grok_tool_ids?: string[];
}

const record = (value: unknown): value is ObjectValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const id = (value: unknown, maximum = MAX_ID_LENGTH): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : null;
const outputId = (value: unknown) => id(value, MAX_ID_LENGTH + 64);
const phase = (value: unknown): Phase | undefined =>
  value === 'commentary' || value === 'partial_answer' || value === 'final_answer'
    ? value
    : undefined;
const diagnostic = (value: ObjectValue) =>
  value.is_error === true || value.error != null || value.parent_tool_use_id != null;

function bounded(text: string, maximum: number) {
  let result = '',
    characters = 0,
    truncated = false;
  for (const character of text) {
    // Partial UTF-16 frames must never leave unpaired surrogates in persisted text.
    if (character.length === 1 && /[\uD800-\uDFFF]/u.test(character)) continue;
    if (characters >= maximum) {
      truncated = true;
      break;
    }
    result += character;
    characters++;
  }
  return { text: result, characters, truncated };
}

function initial(provider: Provider, current: unknown): AssistantOutputProjection {
  const old =
    record(current) && current.projection_version === 1 && current.provider === provider
      ? current
      : {};
  const state: AssistantOutputProjection = {
    version: 1,
    projection_version: 1,
    provider,
    messages: [],
    next_steps: sanitizeNextSteps(old.next_steps),
    final_message_id: outputId(old.final_message_id),
    status: ['streaming', 'completed', 'interrupted', 'unknown'].includes(old.status)
      ? old.status
      : 'streaming',
    truncated: old.truncated === true,
    sequence: integer(old.sequence) ? old.sequence : 0,
    event_seq: integer(old.event_seq) ? old.event_seq : null,
    active_id: outputId(old.active_id),
    terminated: old.terminated === true,
    retired_ids: Array.isArray(old.retired_ids)
      ? old.retired_ids.filter((value: unknown) => outputId(value)).slice(-512)
      : [],
  };
  const images = validatedImages(old.images);
  if (images.length) state.images = images;
  const replyImages = validatedReplyImages(old.reply_images);
  if (replyImages.length) state.reply_images = replyImages;
  const plan = sanitizePlan(old.plan);
  if (plan) state.plan = plan;
  const terminalStatus = imageTerminalStatus(old.image_terminal_status);
  if (terminalStatus) {
    state.image_terminal_status = terminalStatus;
    settleImages(state, terminalStatus);
  }
  if (Array.isArray(old.messages)) {
    for (const value of old.messages) {
      if (!record(value) || !outputId(value.id) || typeof value.text !== 'string') continue;
      const cached = value.characters;
      const text =
        integer(cached) &&
        cached <= MAX_ASSISTANT_MESSAGE_CHARACTERS &&
        cached <= value.text.length &&
        value.text.length <= cached * 2
          ? { text: value.text, characters: cached, truncated: false }
          : bounded(value.text, MAX_ASSISTANT_MESSAGE_CHARACTERS);
      state.truncated ||= text.truncated;
      state.messages.push({
        id: value.id,
        text: text.text,
        characters: text.characters,
        channel: ['progress', 'answer', 'unclassified'].includes(value.channel)
          ? value.channel
          : 'unclassified',
        status: ['streaming', 'complete', 'partial'].includes(value.status)
          ? value.status
          : 'partial',
        basis: ['protocol', 'sequence', 'legacy'].includes(value.basis) ? value.basis : 'legacy',
        ...(integer(value.step) ? { step: value.step } : {}),
        ...(integer(value.event_sequence) ? { event_sequence: value.event_sequence } : {}),
        ...(integer(value.native_turn) ? { native_turn: value.native_turn } : {}),
        ...(id(value.native_id) ? { native_id: value.native_id } : {}),
        ...(Array.isArray(value.native_uuids) ? {
          native_uuids: [...new Set(value.native_uuids.filter((value: unknown) => id(value)))].slice(-512) as string[],
        } : {}),
        ...(phase(value.phase) ? { phase: phase(value.phase) } : {}),
        has_tools: value.has_tools === true,
        candidate: value.candidate === true,
        settled: value.settled === true,
      });
    }
  }
  for (const field of ['input_anchors', 'question_anchors'] as const) {
    if (!Array.isArray(old[field])) continue;
    const anchors: NonNullable<AssistantOutput['input_anchors']> = [];
    for (const anchor of old[field]) {
      if (!record(anchor) || !id(anchor.id) || !integer(anchor.offset) ||
        !(anchor.message_id === null || outputId(anchor.message_id)) ||
        anchors.some((entry) => entry.id === anchor.id)) continue;
      anchors.push({ id: anchor.id, message_id: anchor.message_id, offset: anchor.offset,
        ...(integer(anchor.event_sequence) ? {event_sequence: anchor.event_sequence} : {}) });
    }
    if (anchors.length) state[field] = anchors;
  }
  if (record(old.claude)) {
    state.claude = {
      message_id: id(old.claude.message_id),
      output_id: outputId(old.claude.output_id),
      streamed: old.claude.streamed === true,
      snapshot: old.claude.snapshot === true,
      suppressed: old.claude.suppressed === true,
      excluded_blocks: Array.isArray(old.claude.excluded_blocks)
        ? old.claude.excluded_blocks.filter(integer).slice(0, 256)
        : [],
    };
  }
  if (id(old.claude_session_id)) state.claude_session_id = old.claude_session_id;
  if (Array.isArray(old.claude_retracted_uuids))
    state.claude_retracted_uuids = [...new Set(old.claude_retracted_uuids.filter((value: unknown) => id(value)))].slice(-512) as string[];
  if (record(old.codex))
    state.codex = {
      thread_id: id(old.codex.thread_id), turn_id: id(old.codex.turn_id),
      ...(id(old.codex.goal_id)?{goal_id:old.codex.goal_id}:{}),
      ...(Number.isSafeInteger(old.codex.goal_created_at)?{goal_created_at:old.codex.goal_created_at}:{}),
      ...(Array.isArray(old.codex.input_message_ids) ? {
        input_message_ids: old.codex.input_message_ids.filter((value: unknown) => id(value)),
      } : {}),
    };
  if (id(old.antigravity_session_id)) state.antigravity_session_id = old.antigravity_session_id;
  if (Array.isArray(old.antigravity_tool_ids))
    state.antigravity_tool_ids = old.antigravity_tool_ids.filter((value: unknown) => id(value)).slice(-512);
  if (id(old.minimax_session_id)) state.minimax_session_id = old.minimax_session_id;
  if (id(old.minimax_block_id)) state.minimax_block_id = old.minimax_block_id;
  if (Array.isArray(old.minimax_tool_ids))
    state.minimax_tool_ids = old.minimax_tool_ids.filter((value: unknown) => id(value)).slice(-512);
  if (id(old.zcode_session_id)) state.zcode_session_id = old.zcode_session_id;
  if (Array.isArray(old.zcode_tool_ids))
    state.zcode_tool_ids = old.zcode_tool_ids.filter((value: unknown) => id(value)).slice(-512);
  if (id(old.grok_session_id)) state.grok_session_id = old.grok_session_id;
  if (Array.isArray(old.grok_tool_ids))
    state.grok_tool_ids = old.grok_tool_ids.filter((value: unknown) => id(value)).slice(-512);
  if (record(old.dsh)) {
    state.dsh = {
      session_id: id(old.dsh.session_id),
      ...(id(old.dsh.goal_id) ? {goal_id:old.dsh.goal_id} : {}),
      ...(id(old.dsh.prompt_message_id) ? { prompt_message_id: old.dsh.prompt_message_id } : {}),
      turn: integer(old.dsh.turn) ? old.dsh.turn : null,
      step: integer(old.dsh.step) ? old.dsh.step : null,
      attempt_id: id(old.dsh.attempt_id),
      revision: integer(old.dsh.revision) ? old.dsh.revision : -1,
      output_id: outputId(old.dsh.output_id),
      settled: old.dsh.settled === true,
      ended: id(old.dsh.ended),
      blocked: old.dsh.blocked === true,
    };
  }
  if (typeof current === 'string' && current) {
    const text = bounded(current, MAX_ASSISTANT_MESSAGE_CHARACTERS);
    state.messages.push({
      id: 'legacy:1',
      ...text,
      channel: 'unclassified',
      status: 'partial',
      basis: 'legacy',
    });
    state.status = 'unknown';
    state.truncated = text.truncated;
  }
  enforceBounds(state);
  return state;
}

function retire(state: AssistantOutputProjection, messageId: string) {
  state.messages = state.messages.filter((message) => message.id !== messageId);
  if (!state.retired_ids.includes(messageId))
    state.retired_ids = [...state.retired_ids, messageId].slice(-512);
  if (state.active_id === messageId) state.active_id = null;
  if (state.final_message_id === messageId) state.final_message_id = null;
}
function enforceBounds(state: AssistantOutputProjection) {
  let historyCharacters = state.messages
    .slice(0, -1)
    .reduce((sum, message) => sum + message.characters, 0);
  while (
    state.messages.length > MAX_ASSISTANT_OUTPUT_MESSAGES ||
    (state.messages.length > 1 && historyCharacters > MAX_ASSISTANT_HISTORY_CHARACTERS)
  ) {
    const oldest = state.messages[0];
    historyCharacters -= oldest.characters;
    retire(state, oldest.id);
    state.truncated = true;
  }
  if (
    state.final_message_id &&
    !state.messages.some((message) => message.id === state.final_message_id)
  )
    state.final_message_id = null;
}
function find(state: AssistantOutputProjection, messageId: string | null | undefined) {
  return messageId ? state.messages.find((message) => message.id === messageId) : undefined;
}
function message(
  state: AssistantOutputProjection,
  messageId: string,
  basis: AssistantOutputMessage['basis'],
) {
  const known = find(state, messageId);
  if (known) return known;
  if (state.retired_ids.includes(messageId)) return;
  const value: OutputMessage = {
    id: messageId,
    text: '',
    characters: 0,
    channel: 'unclassified',
    status: 'streaming',
    basis,
  };
  state.messages.push(value);
  state.active_id = messageId;
  return value;
}
function generatedId(state: AssistantOutputProjection, prefix: string) {
  return prefix + ':' + ++state.sequence;
}
function write(
  state: AssistantOutputProjection,
  target: OutputMessage,
  text: string,
  append = false,
) {
  // Where the visible text began among the session events (not where its envelope opened,
  // which precedes any thinking), so it can sit between the steps around it.
  if (target.event_sequence === undefined && text && state.event_seq !== null)
    target.event_sequence = state.event_seq;
  const next = bounded(text, MAX_ASSISTANT_MESSAGE_CHARACTERS - (append ? target.characters : 0));
  target.text = append ? target.text + next.text : next.text;
  target.characters = append ? target.characters + next.characters : next.characters;
  state.truncated ||= next.truncated;
}
function progress(
  target: OutputMessage | undefined,
  basis: AssistantOutputMessage['basis'] = 'protocol',
) {
  if (!target) return;
  target.channel = 'progress';
  target.basis = basis;
  target.candidate = false;
}
function toolsAfter(state: AssistantOutputProjection) {
  const active = find(state, state.active_id);
  if (!active) return;
  active.has_tools = true;
  progress(active);
}
function settleImages(state: AssistantOutputProjection, status: ImageTerminalStatus) {
  if (!state.images?.length) return;
  state.images = state.images.map((image) => image.status === 'generating' ? {
    ...image,
    status,
    error: {
      code: status === 'cancelled' ? 'IMAGE_CANCELLED' : status === 'failed' ? 'IMAGE_FAILED' : 'IMAGE_UNAVAILABLE',
      message: status === 'cancelled' ? 'Image generation was cancelled.' :
        status === 'failed' ? 'The session ended before the image was saved.' :
          'The image result is unavailable after the session ended or was lost.',
    },
  } : image);
}
function projectReplyImages(state: AssistantOutputProjection, value: unknown) {
  const incoming = validatedReplyImages(value);
  if (!incoming.length) return;
  const next = [...(state.reply_images ?? [])];
  for (const entry of incoming) {
    const index = next.findIndex((existing) => existing.src === entry.src);
    if (index >= 0) {
      next[index] = entry;
    } else if (next.length < MAX_ASSISTANT_OUTPUT_IMAGES) {
      next.push(entry);
    } else {
      state.truncated = true;
    }
  }
  state.reply_images = next;
}

function projectImage(state: AssistantOutputProjection, value: unknown) {
  const parsed = imageSchema.safeParse(value);
  if (!parsed.success) return;
  const image = parsed.data;
  const images = state.images ?? [];
  const index = images.findIndex((entry) => entry.id === image.id);
  const previous = images[index];
  // A durable image survives retries and host failure. Repeated events cannot
  // turn it back into a spinner or erase its immutable artifact reference.
  if (previous?.status === 'completed' ||
    (previous && previous.status !== 'generating' && image.status === 'generating')) return;
  if (index < 0) {
    if (images.length >= MAX_ASSISTANT_OUTPUT_IMAGES) {
      state.truncated = true;
      return;
    }
    state.images = [...images, image];
  } else {
    images[index] = {
      ...image,
      started_at: previous.started_at,
      ...(previous.agent_source ? {agent_source: previous.agent_source} : {}),
      ...(!image.preview && previous.preview ? { preview: previous.preview } : {}),
    };
    state.images = images;
  }
  if (state.image_terminal_status) settleImages(state, state.image_terminal_status);
}
function interrupted(state: AssistantOutputProjection, unknown = false) {
  state.status = unknown ? 'unknown' : 'interrupted';
  state.terminated = true;
  for (const item of state.messages) {
    if (
      item.id !== state.final_message_id &&
      (item.status === 'streaming' ||
        item.candidate ||
        (item.id === state.active_id && item.channel !== 'progress'))
    )
      item.status = 'partial';
  }
}
function complete(state: AssistantOutputProjection, candidate?: OutputMessage) {
  state.status = 'completed';
  state.terminated = true;
  for (const item of state.messages)
    if (item.status === 'streaming') item.status = item.settled ? 'complete' : 'partial';
  if (
    candidate &&
    candidate.candidate &&
    !candidate.has_tools &&
    candidate.status !== 'partial' &&
    candidate.text.trim()
  ) {
    candidate.channel = 'answer';
    candidate.status = 'complete';
    state.final_message_id = candidate.id;
  }
}
function visibleContent(content: unknown) {
  return Array.isArray(content)
    ? content
        .filter((block) => record(block) && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text as string)
        .join('')
    : '';
}
function legacy(state: AssistantOutputProjection, text: string) {
  const target = message(state, state.provider + ':unclassified', 'legacy');
  if (target) write(state, target, text, true);
}

function dshContext(state: AssistantOutputProjection, sessionId: unknown, turn?: unknown) {
  const nativeSession = id(sessionId);
  if (!nativeSession) return;
  const context = (state.dsh ??= {
    session_id: nativeSession,
    turn: null,
    step: null,
    attempt_id: null,
    revision: -1,
    output_id: null,
    settled: false,
    ended: null,
    blocked: false,
  });
  if (context.session_id !== nativeSession) return;
  if (integer(turn) && context.turn !== null && context.turn !== turn) {
    if (!context.goal_id || turn < context.turn || context.ended !== 'completed') return;
    progress(find(state, state.active_id));
    context.step=null;context.attempt_id=null;context.revision=-1;context.output_id=null;
    context.settled=false;context.ended=null;context.blocked=false;
    state.active_id=null;
  }
  if (integer(turn)) context.turn = turn;
  return context;
}
function dshStepId(_context: DshState, turn: number, step: number) {
  // Native message.id is also retained, but the step identity survives stream-to-snapshot replacement.
  // The enclosing projection is already bound to exactly one native session.
  return `dsh:${turn}:${step}`;
}
function dshFinish(data: ObjectValue): string | null {
  if (!Array.isArray(data.stream)) return null;
  for (let index = data.stream.length - 1; index >= 0; index--) {
    const chunk = data.stream[index]?.chunk;
    if (chunk?.type === 'finish') return id(chunk.reason?.kind);
  }
  return null;
}
function projectDsh(state: AssistantOutputProjection, payload: ObjectValue, native: ObjectValue) {
  if (native.method === 'crossnode/nativeControlState') {
    const context=dshContext(state,native.params?.native_session_id);
    if(context && id(native.params?.goal?.id) && native.params.goal.phase==='active') context.goal_id=native.params.goal.id;
    return;
  }
  if (native.method === 'crossnode/queryCompleted') {
    const commandId = id(native.params?.commandId);
    const text = native.params?.finalResponse;
    if (!commandId || typeof text !== 'string' || payload.kind !== 'message.delta' || payload.text !== text) return;
    const context = dshContext(state, native.params?.sessionId);
    if (!context) return;
    const target = message(state, 'dsh-command:' + commandId, 'protocol');
    if (!target) return;
    write(state, target, text);
    target.settled = true;
    target.candidate = true;
    target.status = 'complete';
    context.ended = native.params.finishReason;
    complete(state, target);
    if (context.ended !== 'completed') interrupted(state);
    return;
  }
  if (native.method === 'crossnode/promptAnchor') {
    const context = dshContext(state, native.params?.native_session_id);
    const messageId = id(native.params?.message_id);
    if (context && messageId) context.prompt_message_id ??= messageId;
    return;
  }
  if (native.method === 'crossnode/turnFinished') {
    const context = dshContext(state, native.params?.session_id);
    if (!context) return;
    if (
      payload.kind !== 'turn.finished' ||
      payload.status !== 'completed' ||
      native.params?.status !== 'completed'
    ) {
      interrupted(state, !['failed', 'cancelled'].includes(payload.status));
      return;
    }
    if (context.ended !== 'completed' || context.blocked) {
      interrupted(state, context.ended === null);
      return;
    }
    const last = find(state, state.active_id);
    complete(
      state,
      last?.native_turn === context.turn && last.step === context.step ? last : undefined,
    );
    return;
  }
  if (diagnostic(native)) return;
  if (native.method === 'crossnode/assistantStream') {
    const frame = native.params?.frame;
    if (!record(frame) || !id(frame.attemptId) || !integer(frame.revision)) return;
    const context = dshContext(
      state,
      native.params?.sessionId,
      frame.type === 'start' ? frame.turn : undefined,
    );
    if (
      !context ||
      !frame.attemptId.startsWith(context.session_id + ':') ||
      frame.revision <= context.revision
    )
      return;
    if (frame.type === 'start') {
      if (
        !integer(frame.turn) ||
        !integer(frame.step) ||
        (context.step !== null && frame.step < context.step)
      )
        return;
      if (context.output_id && !context.settled) {
        // The provider explicitly supersedes an uncommitted attempt, not a user's visible durable message.
        state.messages = state.messages.filter((entry) => entry.id !== context.output_id);
      }
      const previous = find(state, state.active_id);
      if (previous && previous.step !== frame.step && previous.channel === 'unclassified')
        progress(previous, 'sequence');
      context.step = frame.step;
      context.turn = frame.turn;
      context.attempt_id = frame.attemptId;
      context.revision = frame.revision;
      context.settled = false;
      context.ended = null;
      context.output_id = dshStepId(context, frame.turn, frame.step);
      const target = message(state, context.output_id, 'sequence');
      if (target) {
        target.step = frame.step;
        target.native_turn = frame.turn;
        target.status = 'streaming';
        target.candidate = false;
      }
      return;
    }
    if (frame.attemptId !== context.attempt_id) return;
    context.revision = frame.revision;
    if (frame.type === 'end') {
      if (
        !context.settled &&
        (frame.outcome?.kind === 'abandoned' ||
          (frame.outcome?.kind === 'committed' && frame.outcome.eventType === 'assistant/attempt'))
      ) {
        state.messages = state.messages.filter((entry) => entry.id !== context.output_id);
        if (state.active_id === context.output_id) state.active_id = null;
        context.settled = true;
      }
      return;
    }
    if (
      !context.settled &&
      frame.type === 'chunk' &&
      frame.chunk?.type === 'text-delta' &&
      typeof frame.chunk.text === 'string' &&
      payload.kind === 'message.delta' &&
      payload.text === frame.chunk.text
    ) {
      const target = find(state, context.output_id);
      if (target) write(state, target, frame.chunk.text, true);
    }
    return;
  }
  if (native.method !== 'session.event') return;
  const event = native.params?.event,
    data = event?.data;
  if (!record(event) || !record(data)) return;
  if (
    ![
      'turn/start',
      'turn/end',
      'step/start',
      'tool/call',
      'user/message',
      'assistant/attempt',
      'assistant/message',
    ].includes(event.type)
  )
    return;
  const context = dshContext(state, native.params?.sessionId, data.turn);
  if (!context) return;
  if (event.type === 'user/message') {
    // inbox/spliced only queues input; user/message records the actual request
    // context at the next step. Keep that boundary after the preceding durable
    // answer, rather than after all future messages in this native turn.
    if (data.role === 'user' && data.source?.kind === 'user' &&
      data.id !== context.prompt_message_id) anchorInput(state, data.id);
    return;
  }
  if (event.type === 'turn/start') return;
  if (event.type === 'turn/end') {
    if (!integer(data.turn) || data.turn !== context.turn) return;
    context.ended = id(data.reason?.kind);
    if (context.ended !== 'completed') {
      context.blocked = true;
      interrupted(
        state,
        !['aborted', 'error', 'max-tokens', 'blocked', 'forked'].includes(context.ended ?? ''),
      );
    }
    return;
  }
  if (event.type === 'step/start' && integer(data.step)) {
    if (context.step !== null && data.step < context.step) return;
    const previous = find(state, state.active_id);
    if (previous && previous.step !== data.step && previous.channel === 'unclassified')
      progress(previous, 'sequence');
    context.step = data.step;
    // An empty or failed later step must not promote an earlier answer candidate.
    if (previous?.step !== data.step) state.active_id = null;
    return;
  }
  if (event.type === 'tool/call') {
    const target =
      integer(data.turn) && integer(data.step)
        ? find(state, dshStepId(context, data.turn, data.step))
        : find(state, state.active_id);
    if (target) {
      target.has_tools = true;
      progress(target);
    }
    return;
  }
  if (event.type === 'assistant/attempt') {
    if (integer(data.turn) && integer(data.step)) {
      const outputId = dshStepId(context, data.turn, data.step);
      const target = find(state, outputId);
      if (target && !target.settled)
        state.messages = state.messages.filter((entry) => entry.id !== outputId);
      if (state.active_id === outputId && !target?.settled) state.active_id = null;
      if (context.output_id === outputId) context.settled = true;
    }
    return;
  }
  if (
    event.type !== 'assistant/message' ||
    payload.kind !== 'message.delta' ||
    !record(data.message) ||
    (data.message.role != null && data.message.role !== 'assistant') ||
    diagnostic(data.message)
  )
    return;
  const text = visibleContent(data.message.content);
  if (typeof payload.text !== 'string' || payload.text !== text) return;
  const knownStep = integer(data.turn) && integer(data.step);
  if (knownStep && context.step !== null && data.step < context.step) return;
  const nativeId = id(data.message.id);
  const outputId = knownStep
    ? dshStepId(context, data.turn, data.step)
    : nativeId
      ? 'dsh-message:' + nativeId
      : generatedId(state, 'dsh-legacy');
  const target = message(state, outputId, knownStep ? 'sequence' : 'legacy');
  if (!target) return;
  write(state, target, text);
  if (nativeId) target.native_id = nativeId;
  target.has_tools =
    Array.isArray(data.message.content) &&
    data.message.content.some((block: unknown) => record(block) && block.type === 'tool-call');
  const finish = dshFinish(data);
  target.settled = true;
  target.status =
    data.interrupted === true || ['max-tokens', 'aborted', 'error'].includes(finish ?? '')
      ? 'partial'
      : 'complete';
  target.candidate =
    knownStep && !target.has_tools && target.status !== 'partial' && finish === 'stop';
  if (target.has_tools) progress(target);
  if (knownStep) {
    target.step = data.step;
    target.native_turn = data.turn;
    context.step = data.step;
    context.turn = data.turn;
    context.output_id = target.id;
    context.settled = true;
  }
  if (finish === 'max-tokens' || data.interrupted === true) context.blocked = true;
  state.active_id = target.id;
}

function codexContext(state: AssistantOutputProjection, params: ObjectValue) {
  const thread = id(params.threadId),
    turn = id(params.turnId ?? params.turn?.id);
  const context = (state.codex ??= { thread_id: thread, turn_id: turn });
  if (
    (thread && context.thread_id && thread !== context.thread_id) ||
    (turn && context.turn_id && turn !== context.turn_id)
  )
    return false;
  context.thread_id ??= thread;
  context.turn_id ??= turn;
  return true;
}
function codexPhase(target: OutputMessage, value: unknown) {
  const declared = phase(value);
  if (!declared) return;
  target.phase = declared;
  target.basis = 'protocol';
  target.channel = declared === 'commentary' ? 'progress' : 'answer';
  if (declared !== 'final_answer') target.candidate = false;
}
/** Native admission can precede consumption. Only a confirmed read creates this boundary. */
function anchorInput(state: AssistantOutputProjection, value: unknown) {
  const anchorId = id(value);
  if (!anchorId || state.input_anchors?.some((entry) => entry.id === anchorId)) return;
  const target = state.messages.findLast((entry) => entry.text.length > 0);
  (state.input_anchors ??= []).push({
    id: anchorId, message_id: target?.id ?? null, offset: target?.text.length ?? 0,
    ...(state.event_seq !== null ? {event_sequence: state.event_seq} : {}),
  });
}
/** The Host records the pending operation immediately, before waiting for an owner answer. */
function anchorQuestion(state: AssistantOutputProjection, payload: ObjectValue) {
  const receipt = payload.result;
  const data = receipt?.data;
  const questionId = id(data?.id);
  if (
    (payload.tool !== 'agent_user_input' && payload.tool !== 'ask_user_questions') ||
    !questionId ||
    receipt.error ||
    data.error ||
    !['accepted', 'running'].includes(data.status) ||
    state.question_anchors?.some(anchor => anchor.id === questionId)
  ) return;
  const target = state.messages.findLast(entry => entry.text.length > 0);
  (state.question_anchors ??= []).push({
    id: questionId, message_id: target?.id ?? null, offset: target?.text.length ?? 0,
    ...(state.event_seq !== null ? {event_sequence: state.event_seq} : {}),
  });
}
function projectCodex(state: AssistantOutputProjection, payload: ObjectValue, native: ObjectValue) {
  if (diagnostic(native)) return;
  if(native.method==='crossnode/nativeGoalState'){
    const parsed=codexNativeGoalStateSchema.safeParse(native.params);
    if(!parsed.success||payload.codex_goal_id!==parsed.data.goal_id)return;
    const value=parsed.data,context=(state.codex??={thread_id:value.native_session_id,turn_id:null});
    if(context.thread_id!==value.native_session_id||context.goal_id&&context.goal_id!==value.goal_id||
      context.goal_created_at!==undefined&&value.goal&&context.goal_created_at!==value.goal.createdAt)return;
    if(value.source==='restore')return;
    context.goal_id=value.goal_id;
    if(value.goal)context.goal_created_at=value.goal.createdAt;
    return;
  }
  if(native.method==='crossnode/nativeGoalResult'){
    const parsed=codexNativeGoalResultSchema.safeParse(native.params);
    if(!parsed.success||payload.kind!=='turn.finished'||payload.codex_goal_id!==parsed.data.goal_id||
      state.codex?.goal_id!==parsed.data.goal_id||state.codex.thread_id!==parsed.data.native_session_id)return;
    if(parsed.data.status==='completed')complete(state,find(state,state.active_id));
    else interrupted(state);
    return;
  }
  if (
    ![
      'turn/started',
      'turn/completed',
      'item/started',
      'item/completed',
      'item/tool/call',
      'item/agentMessage/delta',
      'item/plan/delta',
    ].includes(native.method)
  )
    return;
  const params = record(native.params) ? native.params : {};
  if(native.method==='turn/started'&&state.codex?.goal_id&&payload.codex_goal_id===state.codex.goal_id&&
    params.threadId===state.codex.thread_id&&id(params.turn?.id)&&params.turn.id!==state.codex.turn_id){
    const prior=find(state,state.active_id);
    if(prior)progress(prior);
    state.codex.turn_id=params.turn.id;state.active_id=null;state.final_message_id=null;
  }
  if (!codexContext(state, params)) return;
  if (native.method === 'turn/completed') {
    if(payload.kind==='native.goal.turn.finished'&&state.codex?.goal_id&&payload.codex_goal_id===state.codex.goal_id){
      const target=find(state,state.active_id);
      if(target)target.status=params.turn?.status==='completed'&&target.settled?'complete':'partial';
      return;
    }
    if (
      payload.kind !== 'turn.finished' ||
      payload.status !== 'completed' ||
      params.turn?.status !== 'completed'
    ) {
      interrupted(state, payload.status === 'unverified');
      return;
    }
    if (!id(params.turn?.id ?? params.turnId)) {
      interrupted(state, true);
      return;
    }
    const active = find(state, state.active_id);
    complete(state, active);
    return;
  }
  if (native.method === 'item/tool/call') {
    toolsAfter(state);
    return;
  }
  if (native.method === 'item/started' || native.method === 'item/completed') {
    const item = params.item;
    if (!record(item)) return;
    if (item.type === 'plan' && id(item.id)) {
      const target = message(state, 'codex:' + item.id, 'protocol');
      if (!target) return;
      target.native_id = item.id;
      target.channel = 'answer';
      // The native completed item is authoritative, even when it differs from
      // the streamed draft. Completion of the turn still certifies the answer.
      if (typeof item.text === 'string' && (native.method === 'item/completed' || !target.text))
        write(state, target, item.text);
      if (native.method === 'item/completed') {
        target.status = 'complete';
        target.settled = true;
        target.candidate = !target.has_tools;
      }
      return;
    }
    if (native.method === 'item/completed' && item.type === 'userMessage') {
      const inputId = id(item.id);
      if (!inputId) return;
      const inputs = (state.codex!.input_message_ids ??= []);
      if (inputs.includes(inputId)) return;
      inputs.push(inputId);
      // The first userMessage is the original prompt, not an interjection.
      if (inputs.length > 1) anchorInput(state, inputId);
      return;
    }
    if (
      [
        'commandExecution',
        'fileChange',
        'mcpToolCall',
        'dynamicToolCall',
        'webSearch',
        'collabAgentToolCall',
      ].includes(item.type)
    ) {
      if (native.method === 'item/started') toolsAfter(state);
      return;
    }
    if (item.type !== 'agentMessage' || !id(item.id)) return;
    const target = message(state, 'codex:' + item.id, phase(item.phase) ? 'protocol' : 'sequence');
    if (!target) return;
    target.native_id = item.id;
    codexPhase(target, item.phase);
    if (typeof item.text === 'string' && (native.method === 'item/completed' || !target.text))
      write(state, target, item.text);
    if (native.method === 'item/completed') {
      target.status = 'complete';
      target.settled = true;
      target.candidate =
        !target.has_tools && target.phase !== 'commentary' && target.phase !== 'partial_answer';
    }
    return;
  }
  if (native.method === 'item/plan/delta') {
    const itemId = id(params.itemId);
    if (!itemId || typeof params.delta !== 'string') return;
    const target = message(state, 'codex:' + itemId, 'protocol');
    if (!target || target.settled) return;
    target.native_id = itemId;
    target.channel = 'answer';
    write(state, target, params.delta, true);
    return;
  }
  if (
    native.method !== 'item/agentMessage/delta' ||
    payload.kind !== 'message.delta' ||
    typeof payload.text !== 'string' ||
    params.delta !== payload.text
  )
    return;
  const itemId = id(params.itemId);
  if (!itemId) {
    legacy(state, payload.text);
    return;
  }
  const target = message(state, 'codex:' + itemId, phase(params.phase) ? 'protocol' : 'sequence');
  if (!target || target.settled) return;
  target.native_id = itemId;
  codexPhase(target, params.phase);
  write(state, target, payload.text, true);
}

function beginClaude(state: AssistantOutputProjection, nativeId: unknown, suppressed = false) {
  const prior = find(state, state.active_id);
  const messageId = id(nativeId);
  const outputId = messageId ? 'claude:' + messageId : generatedId(state, 'claude-stream');
  if (prior && prior.id !== outputId && prior.channel === 'unclassified')
    progress(prior, 'sequence');
  state.claude = {
    message_id: messageId,
    output_id: outputId,
    streamed: false,
    snapshot: false,
    suppressed,
    excluded_blocks: [],
  };
  if (!suppressed) {
    const target = message(state, outputId, 'sequence');
    if (target && messageId) target.native_id = messageId;
  }
  return state.claude;
}

/** Retraction receipts alter only this rebuildable display projection. Native
 * history, source events and the retained legacy transcript are not edited. */
function retractClaudeRecords(state: AssistantOutputProjection, value: unknown) {
  if (!Array.isArray(value) || !value.length || !value.every(item => id(item))) return;
  const uuids = new Set<string>(value);
  state.claude_retracted_uuids = [...new Set([...(state.claude_retracted_uuids ?? []), ...uuids])].slice(-512);
  for (const target of [...state.messages]) {
    if (!target.native_uuids?.some(uuid => uuids.has(uuid))) continue;
    retire(state, target.id);
    // An anonymous stream can gain its provider ID only in the final snapshot.
    // Retire that alias too, so a late message_start cannot recreate its text.
    if (target.native_id) retire(state, 'claude:' + target.native_id);
    if (state.claude?.output_id === target.id) state.claude.suppressed = true;
  }
}

function claudeRetractionReceipt(state: AssistantOutputProjection, payload: ObjectValue) {
  if (state.provider !== 'claude' || payload.kind !== 'native.event' || !record(payload.native)) return;
  const native = payload.native;
  if (native.parent_tool_use_id != null) return;
  if (native.type === 'system' && native.subtype === 'model_refusal_fallback' &&
      id(native.session_id) && native.session_id === state.claude_session_id) {
    retractClaudeRecords(state, native.retracted_message_uuids);
  } else if (native.method === 'crossnode/nativeDialogSettled' && record(native.params)) {
    const receipt = native.params;
    if (id(receipt.request_id) && id(receipt.native_session_id) &&
        receipt.native_session_id === state.claude_session_id &&
        ['edit_prompt', 'cancelled', 'withdrawn'].includes(receipt.decision))
      retractClaudeRecords(state, receipt.retracted_message_uuids);
  }
}

function projectClaude(
  state: AssistantOutputProjection,
  payload: ObjectValue,
  native: ObjectValue,
) {
  if (native.parent_tool_use_id != null) return;
  const session = id(native.session_id);
  if (session && state.claude_session_id && session !== state.claude_session_id) return;
  if (session && native.type === 'system' && native.subtype === 'init' &&
      payload.kind === 'session.started') state.claude_session_id ??= session;
  if (native.type === 'result') {
    if (payload.kind !== 'turn.finished') return;
    if (
      payload.status !== 'completed' ||
      native.subtype !== 'success' ||
      native.is_error === true ||
      native.error != null ||
      native.terminal_reason === 'aborted_streaming'
    ) {
      interrupted(state, payload.status === 'unverified');
      return;
    }
    if (typeof native.result !== 'string') {
      interrupted(state, true);
      return;
    }
    const prior = find(state, state.active_id);
    if (prior?.status === 'partial') {
      interrupted(state);
      return;
    }
    let target: OutputMessage | undefined;
    if (native.result.trim()) {
      target =
        prior && !prior.has_tools
          ? prior
          : message(state, 'claude:result', 'protocol');
      if (target) {
        write(state, target, native.result);
        target.basis = 'protocol';
        target.channel = 'answer';
        target.status = 'complete';
        target.settled = true;
        target.candidate = true;
      }
    }
    for (const entry of state.messages)
      if (entry !== target && entry.channel === 'unclassified') progress(entry, 'sequence');
    complete(state, target);
    return;
  }
  if (diagnostic(native)) return;
  if (native.type === 'stream_event' && payload.kind === 'stream.event' && record(native.event)) {
    const event = native.event;
    if (diagnostic(event)) return;
    if (event.type === 'message_start') {
      if (session && record(event.message) && event.message.role === 'assistant' && !diagnostic(event.message))
        state.claude_session_id ??= session;
      beginClaude(
        state,
        event.message?.id,
        (event.message?.role != null && event.message.role !== 'assistant') ||
          (record(event.message) && diagnostic(event.message)),
      );
      return;
    }
    if (state.claude?.suppressed) return;
    if (event.type === 'message_delta') {
      const target = find(state, state.claude?.output_id);
      if (target && event.delta?.stop_reason === 'tool_use') {
        target.has_tools = true;
        progress(target);
      }
      if (target && event.delta?.stop_reason === 'max_tokens') {
        target.status = 'partial';
        target.candidate = false;
      }
      return;
    }
    if (event.type === 'message_stop') {
      const target = find(state, state.claude?.output_id);
      if (target && target.status === 'streaming') target.status = 'complete';
      return;
    }
    if (event.type !== 'content_block_start' && event.type !== 'content_block_delta') return;
    const block = event.type === 'content_block_start' ? event.content_block : event.delta;
    if (!record(block)) return;
    if (event.type === 'content_block_start' && block.type !== 'text') {
      // Non-text blocks (thinking, tool_use) belong to the current message; do not spawn
      // a fresh anonymous entry just because an earlier content block already snapshotted.
      const context = state.claude ?? beginClaude(state, null);
      if (integer(event.index) && context.excluded_blocks.length < 256)
        context.excluded_blocks.push(event.index);
      if (block.type === 'tool_use') {
        const target = find(state, context.output_id);
        if (target) {
          target.has_tools = true;
          progress(target);
        }
      }
      return;
    }
    if (
      state.claude?.excluded_blocks.includes(event.index) ||
      block.type !== (event.type === 'content_block_start' ? 'text' : 'text_delta') ||
      typeof block.text !== 'string'
    )
      return;
    const context =
      state.claude && !state.claude.snapshot ? state.claude : beginClaude(state, null);
    const target = find(state, context.output_id);
    if (!target) return;
    context.streamed = true;
    write(state, target, block.text, true);
    return;
  }
  if (native.type !== 'assistant' || payload.kind !== 'native.event' || !record(native.message))
    return;
  const body = native.message;
  if (
    (body.role != null && body.role !== 'assistant') ||
    diagnostic(body) ||
    !Array.isArray(body.content)
  )
    return;
  if (session) state.claude_session_id ??= session;
  const nativeId = id(body.id);
  const nativeUuid = id(native.uuid);
  if (nativeUuid && state.claude_retracted_uuids?.includes(nativeUuid)) {
    // An out-of-order snapshot can supply the provider ID after its UUID was
    // retracted. Retire its existing stream as well; never resurrect its text.
    for (const target of [...state.messages])
      if (nativeId && (target.native_id === nativeId || target.id === 'claude:' + nativeId)) retire(state, target.id);
    if (nativeId) retire(state, 'claude:' + nativeId);
    return;
  }
  if (session && session === state.claude_session_id) retractClaudeRecords(state, native.supersedes);
  const text = visibleContent(body.content);
  const current = state.claude;
  const same =
    current &&
    ((nativeId !== null && current.message_id === nativeId) ||
      (current.message_id === null && current.streamed && !current.snapshot) ||
      (nativeId === null && current.snapshot && find(state, current.output_id)?.text === text));
  const existing =
    (nativeUuid
      ? state.messages.find((entry) => entry.native_uuids?.includes(nativeUuid))
      : undefined) ??
    (nativeId
      ? state.messages.findLast(
          (entry) => entry.native_id === nativeId || entry.id === 'claude:' + nativeId,
        )
      : undefined);
  // A historical snapshot must not replace the currently streaming message.
  const context = same ? current : existing ? undefined : beginClaude(state, nativeId);
  // The CLI snapshots each content block of one message separately (thinking, text, tool_use).
  // After an earlier block snapshot, a streamed text block lives in a new anonymous entry whose
  // own snapshot belongs to that stream, not to an earlier empty entry with the same provider ID.
  const streaming = same ? find(state, current.output_id) : undefined;
  const target = streaming ?? existing ?? find(state, context?.output_id);
  if (!target) return;
  if (streaming && existing && existing !== streaming && !existing.text.trim()) {
    // That earlier entry held only invisible blocks; keep its record IDs for retractions.
    if (existing.native_uuids?.length)
      streaming.native_uuids = [...new Set([...existing.native_uuids, ...(streaming.native_uuids ?? [])])].slice(-512);
    streaming.has_tools ||= existing.has_tools;
    retire(state, existing.id);
  }
  if (nativeUuid) target.native_uuids = [...new Set([...(target.native_uuids ?? []), nativeUuid])].slice(-512);
  // Per-block assistant snapshots for thinking/tool_use contain no text blocks; never let them
  // wipe text already streamed or snapshotted for an earlier block of the same message.
  if (text) write(state, target, text);
  if (nativeId) target.native_id = nativeId;
  target.has_tools ||= body.content.some(
    (block: unknown) => record(block) && block.type === 'tool_use',
  );
  target.settled = true;
  if (target.status !== 'partial')
    target.status = body.stop_reason === 'max_tokens' ? 'partial' : 'complete';
  if (target.has_tools) progress(target);
  if (context) {
    context.snapshot = true;
    context.message_id = nativeId;
  }
}

/** An explicit history import can restore visible text after the transport ended.
 * It is not a provider result and cannot reopen streaming or certify a final answer. */
function recoveredClaudeOutput(state: AssistantOutputProjection, payload: ObjectValue) {
  if (state.provider !== 'claude' || payload.provider !== 'claude' || !state.terminated ||
      !['interrupted', 'unknown'].includes(state.status) || state.final_message_id !== null) return;
  const native = payload.native, source = payload.recovered_from_native_history;
  const timestamp = (value: unknown) => typeof value === 'string' && value.length <= 64 &&
    Number.isFinite(Date.parse(value));
  if (!record(native) || native.type !== 'assistant' || diagnostic(native) || !id(native.session_id) ||
      !id(native.uuid) || !record(source) || !id(source.source, 4096) ||
      source.native_record_uuid !== native.uuid || !timestamp(source.original_timestamp) ||
      !timestamp(source.imported_at) || !record(native.message)) return;
  const body = native.message, messageId = id(body.id);
  if (!messageId || body.role !== 'assistant' || diagnostic(body) || !Array.isArray(body.content)) return;
  if (state.claude_session_id && state.claude_session_id !== native.session_id ||
      state.claude_retracted_uuids?.includes(native.uuid)) return;
  state.claude_session_id ??= native.session_id;
  const text = visibleContent(body.content);
  if (!text.trim()) return;
  // Recovered snapshots have exact native IDs. Never merge one into an earlier
  // anonymous stream just because its live snapshot did not arrive before loss.
  const target = state.messages.find(entry => entry.native_id === messageId) ??
    message(state, 'claude:' + messageId, 'protocol');
  if (!target) return;
  write(state, target, text);
  target.native_id = messageId;
  target.native_uuids = [...new Set([...(target.native_uuids ?? []), native.uuid])].slice(-512);
  target.has_tools ||= body.stop_reason === 'tool_use' ||
    body.content.some((block: unknown) => record(block) && block.type === 'tool_use');
  target.channel = target.has_tools ? 'progress' : 'unclassified';
  target.status = 'partial';
  target.candidate = false;
  target.settled = true;
}

/** ACP chunks have no message IDs: tool boundaries delimit visible messages. */
function projectAntigravity(state: AssistantOutputProjection, payload: ObjectValue, native: ObjectValue) {
  if (native.crossnode?.replay === true) return;
  const params = record(native.params) ? native.params : {};
  const sessionId = id(params.sessionId);
  if (!sessionId || (state.antigravity_session_id && state.antigravity_session_id !== sessionId)) return;
  if (native.method === 'crossnode/antigravity') {
    if (params.event === 'session_started') state.antigravity_session_id = sessionId;
    if (!state.antigravity_session_id) return;
    if (params.event === 'interjection_accepted') {
      anchorInput(state, params.nativeInputId);
      return;
    }
    if (params.event === 'turn_finished') {
      if (payload.kind !== 'turn.finished' || payload.status !== 'completed' ||
          params.status !== 'completed' || params.stopReason !== 'end_turn') {
        interrupted(state, payload.status === 'unverified');
        return;
      }
      const active = find(state, state.active_id);
      if (active && !active.has_tools) {
        active.settled = true;
        active.candidate = true;
        active.status = 'complete';
      }
      complete(state, active);
    }
    return;
  }
  if (!state.antigravity_session_id || native.method !== 'session/update') return;
  const update = params.update;
  if (!record(update)) return;
  if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
    const toolId = id(update.toolCallId);
    if (!toolId) return;
    const seen = state.antigravity_tool_ids ??= [];
    if (!seen.includes(toolId)) {
      if (seen.length >= 512) { state.truncated = true; return; }
      seen.push(toolId);
      toolsAfter(state);
    }
    return;
  }
  if (update.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text' ||
      typeof update.content.text !== 'string' || payload.kind !== 'message.delta' ||
      payload.text !== update.content.text) return;
  let target = find(state, state.active_id);
  if (!target || target.has_tools) target = message(state, generatedId(state, 'antigravity'), 'protocol');
  if (target) write(state, target, payload.text, true);
}

/** MiniMax ACP chunks mirror Antigravity ACP: tool boundaries delimit visible messages. */
function projectMinimax(state: AssistantOutputProjection, payload: ObjectValue, native: ObjectValue) {
  if (native.crossnode?.replay === true) return;
  const params = record(native.params) ? native.params : {};
  const sessionId = id(params.sessionId);
  if (!sessionId || (state.minimax_session_id && state.minimax_session_id !== sessionId)) return;
  if (native.method === 'crossnode/minimax') {
    if (params.event === 'session_started') state.minimax_session_id = sessionId;
    if (!state.minimax_session_id) return;
    if (params.event === 'interjection_accepted') {
      anchorInput(state, params.nativeInputId);
      return;
    }
    if (params.event === 'turn_finished') {
      if (payload.kind !== 'turn.finished' || payload.status !== 'completed' ||
          params.status !== 'completed' || params.stopReason !== 'end_turn') {
        interrupted(state, payload.status === 'unverified');
        return;
      }
      const active = find(state, state.active_id);
      if (active && !active.has_tools) {
        active.settled = true;
        active.candidate = true;
        active.status = 'complete';
      }
      complete(state, active);
    }
    return;
  }
  if (!state.minimax_session_id || native.method !== 'session/update') return;
  const update = params.update;
  if (!record(update)) return;
  if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
    const toolId = id(update.toolCallId);
    if (!toolId) return;
    const seen = state.minimax_tool_ids ??= [];
    if (!seen.includes(toolId)) {
      if (seen.length >= 512) { state.truncated = true; return; }
      seen.push(toolId);
      toolsAfter(state);
    }
    return;
  }
  if (update.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text' ||
      typeof update.content.text !== 'string' || payload.kind !== 'message.delta' ||
      payload.text !== update.content.text) return;
  let target = find(state, state.active_id);
  const block = id(update.messageId ?? update.message_id ?? update.blockId ?? update.content.id);
  if (block && state.minimax_block_id && block !== state.minimax_block_id && target) {
    progress(target);
    target.settled = true;
    target = undefined;
  }
  if (block) state.minimax_block_id = block;
  if (!target || target.has_tools) target = message(state, generatedId(state, 'minimax'), 'protocol');
  if (target) write(state, target, payload.text, true);
}

/** ZCode app-server translated session updates mirror ACP: tool boundaries delimit visible messages. */
function projectZcode(state: AssistantOutputProjection, payload: ObjectValue, native: ObjectValue) {
  if (native.crossnode?.replay === true) return;
  const params = record(native.params) ? native.params : {};
  const sessionId = id(params.sessionId);
  if (!sessionId || (state.zcode_session_id && state.zcode_session_id !== sessionId)) return;
  if (native.method === 'crossnode/zcode') {
    if (params.event === 'session_started') state.zcode_session_id = sessionId;
    if (!state.zcode_session_id) return;
    if (params.event === 'interjection_accepted') {
      anchorInput(state, params.nativeInputId);
      return;
    }
    if (params.event === 'turn_finished') {
      if (payload.kind !== 'turn.finished' || payload.status !== 'completed' ||
          params.status !== 'completed' || params.stopReason !== 'end_turn') {
        interrupted(state, payload.status === 'unverified');
        return;
      }
      const active = find(state, state.active_id);
      if (active && !active.has_tools) {
        active.settled = true;
        active.candidate = true;
        active.status = 'complete';
      }
      complete(state, active);
    }
    return;
  }
  if (!state.zcode_session_id || native.method !== 'session/update') return;
  const update = params.update;
  if (!record(update)) return;
  if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
    const toolId = id(update.toolCallId);
    if (!toolId) return;
    const seen = state.zcode_tool_ids ??= [];
    if (!seen.includes(toolId)) {
      if (seen.length >= 512) { state.truncated = true; return; }
      seen.push(toolId);
      toolsAfter(state);
    }
    return;
  }
  if (update.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text' ||
      typeof update.content.text !== 'string' || payload.kind !== 'message.delta' ||
      payload.text !== update.content.text) return;
  let target = find(state, state.active_id);
  if (!target || target.has_tools) target = message(state, generatedId(state, 'zcode'), 'protocol');
  if (target) write(state, target, payload.text, true);
}

/** Grok Build CLI ACP session updates: tool boundaries delimit visible messages. */
function projectGrok(state: AssistantOutputProjection, payload: ObjectValue, native: ObjectValue) {
  if (native.crossnode?.replay === true) return;
  const params = record(native.params) ? native.params : {};
  const sessionId = id(params.sessionId);
  if (!sessionId || (state.grok_session_id && state.grok_session_id !== sessionId)) return;
  if (native.method === 'crossnode/grok') {
    if (params.event === 'session_started' || params.event === 'turn_started') state.grok_session_id = sessionId;
    if (!state.grok_session_id) return;
    if (params.event === 'interjection_accepted') {
      anchorInput(state, params.nativeInputId);
      return;
    }
    if (params.event === 'turn_finished') {
      if (payload.kind !== 'turn.finished' || payload.status !== 'completed' ||
          params.status !== 'completed' || params.stopReason !== 'end_turn') {
        interrupted(state, payload.status === 'unverified');
        return;
      }
      const active = find(state, state.active_id);
      if (active && !active.has_tools) {
        active.settled = true;
        active.candidate = true;
        active.status = 'complete';
      }
      complete(state, active);
    }
    return;
  }
  if (!state.grok_session_id || native.method !== 'session/update') return;
  const update = params.update;
  if (!record(update)) return;
  if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
    const toolId = id(update.toolCallId);
    if (!toolId) return;
    const seen = state.grok_tool_ids ??= [];
    if (!seen.includes(toolId)) {
      if (seen.length >= 512) { state.truncated = true; return; }
      seen.push(toolId);
      toolsAfter(state);
    }
    return;
  }
  if (update.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text' ||
      typeof update.content.text !== 'string' || payload.kind !== 'message.delta' ||
      payload.text !== update.content.text) return;
  let target = find(state, state.active_id);
  if (!target || target.has_tools) target = message(state, generatedId(state, 'grok'), 'protocol');
  if (target) write(state, target, payload.text, true);
}

/** Incremental, immutable projection of already-sanitized native events. */
export function projectAssistantOutput(
  provider: Provider,
  current: unknown,
  payload: unknown,
): AssistantOutputProjection {
  const state = initial(provider, current);
  if (!record(payload)) return state;
  if (integer(payload.event_seq)) {
    if (state.event_seq !== null && payload.event_seq <= state.event_seq) return state;
    state.event_seq = payload.event_seq;
  }
  // A dialog's terminal proof may follow its native result. Retraction remains
  // applicable after termination, but can never reopen or certify the turn.
  if (payload.kind === 'message.delta' && payload.next_steps && !payload.source)
    state.next_steps = sanitizeNextSteps(payload.next_steps);
  claudeRetractionReceipt(state, payload);
  // Host terminal events must never manufacture a native final message.
  if (payload.kind === 'host.tool_result') {
    anchorQuestion(state, payload);
    const toolPlanUpdate = extractPlanFromToolResult(payload);
    if (toolPlanUpdate) {
      state.plan = applyPlanUpdate(
        state.plan,
        integer(payload.event_seq) ? payload.event_seq : 0,
        toolPlanUpdate,
      );
    }
  } else if (payload.kind === 'image.updated') {
    // Saving image bytes may finish after the provider has emitted turn.finished.
    projectImage(state, payload.image);
  } else if (payload.kind === 'reply_images.snapshotted') {
    // Markdown reply image snapshots may be recorded after turn.finished.
    projectReplyImages(state, payload.snapshots);
  } else if (['session.failed', 'session.cancelled', 'session.unknown'].includes(payload.kind)) {
    state.image_terminal_status = payload.kind === 'session.failed' ? 'failed' :
      payload.kind === 'session.cancelled' ? 'cancelled' : 'unavailable';
    settleImages(state, state.image_terminal_status);
    interrupted(state, payload.kind === 'session.unknown');
  } else if (payload.kind === 'session.succeeded') {
    state.image_terminal_status = 'unavailable';
    settleImages(state, 'unavailable');
    if (!state.terminated) interrupted(state, true);
  } else if (payload.kind === 'session.output_recovered') {
    recoveredClaudeOutput(state, payload);
  } else if (!state.terminated) {
    if (record(payload.native)) {
      const planUpdate = extractPlanUpdate(provider, payload.native, state.plan);
      if (planUpdate) {
        state.plan = applyPlanUpdate(
          state.plan,
          integer(payload.event_seq) ? payload.event_seq : 0,
          planUpdate,
        );
      }
      if (payload.native.method === 'crossnode/interjectionProgress' &&
        payload.native.params?.state === 'started')
        anchorInput(state, payload.native.params.native_message_id ?? payload.native.params.id);
      if (provider === 'antigravity') projectAntigravity(state, payload, payload.native);
      else if (provider === 'minimax') projectMinimax(state, payload, payload.native);
      else if (provider === 'zcode') projectZcode(state, payload, payload.native);
      else if (provider === 'grok') projectGrok(state, payload, payload.native);
      else if (provider === 'dsh') projectDsh(state, payload, payload.native);
      else if (provider === 'codex') projectCodex(state, payload, payload.native);
      else projectClaude(state, payload, payload.native);
    } else if (payload.kind === 'message.delta' && typeof payload.text === 'string') {
      legacy(state, payload.text);
    } else if (payload.kind === 'turn.finished') {
      // Older events lacking provider structure remain visible but cannot be certified as final.
      interrupted(state, payload.status === 'completed' || payload.status === 'unverified');
    }
  }
  enforceBounds(state);
  return state;
}

/** Strip reconciliation internals, controlled next-step markers, and empty tool-only boundaries from the public response. */
export function assistantOutputView(current: AssistantOutputProjection): AssistantOutput {
  const images = validatedImages(current.images);
  const replyImages = validatedReplyImages(current.reply_images);
  const plan = sanitizePlan(current.plan);
  const nonEmpty = current.messages.filter((entry) => !!entry.text);
  const targetForNextStepsId =
    current.status === 'completed'
      ? (current.final_message_id ??
        nonEmpty.findLast((entry) => entry.channel !== 'progress')?.id ??
        null)
      : null;

  let nextSteps: NextStepSuggestion[] = current.next_steps ?? [];
  const cleanedLengthById = new Map<string, number>();
  const messages: AssistantOutputMessage[] = [];
  for (const entry of nonEmpty) {
    let cleanedText: string;
    if (current.status === 'streaming') {
      cleanedText = stripStreamingNextStepsSuffix(entry.text);
    } else if (entry.id === targetForNextStepsId) {
      const extracted = extractNextStepsFromText(entry.text);
      cleanedText = extracted.text;
      if (extracted.nextSteps.length) nextSteps = extracted.nextSteps;
    } else {
      cleanedText = extractNextStepsFromText(entry.text).text;
    }
    cleanedLengthById.set(entry.id, cleanedText.length);
    if (!cleanedText) continue;
    messages.push({
      id: entry.id,
      text: cleanedText,
      channel: entry.channel,
      status: entry.status,
      basis: entry.basis,
      ...(entry.step !== undefined ? { step: entry.step } : {}),
      ...(entry.event_sequence !== undefined ? { event_sequence: entry.event_sequence } : {}),
    });
  }

  const clampAnchors = (
    anchors: Array<{ id: string; message_id: string | null; offset: number; event_sequence?: number }> | undefined,
  ) =>
    anchors?.map(({ id, message_id, offset, event_sequence }) => {
      const maxLen = message_id ? cleanedLengthById.get(message_id) : undefined;
      return {
        id,
        message_id,
        offset: maxLen !== undefined ? Math.min(offset, maxLen) : offset,
        ...(event_sequence !== undefined ? { event_sequence } : {}),
      };
    });

  const finalMessageId =
    current.final_message_id && messages.some((m) => m.id === current.final_message_id)
      ? current.final_message_id
      : null;

  return {
    version: 1,
    messages,
    final_message_id: finalMessageId,
    status: current.status,
    truncated: current.truncated,
    ...(current.input_anchors?.length ? { input_anchors: clampAnchors(current.input_anchors) } : {}),
    ...(current.question_anchors?.length ? { question_anchors: clampAnchors(current.question_anchors) } : {}),
    ...(images.length ? { images } : {}),
    ...(replyImages.length ? { reply_images: replyImages } : {}),
    ...(plan ? { plan } : {}),
    ...(current.status === 'completed' && nextSteps.length ? { next_steps: nextSteps } : {}),
  };
}
