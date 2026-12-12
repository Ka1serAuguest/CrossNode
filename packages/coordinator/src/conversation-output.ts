export const MAX_CONVERSATION_OUTPUT_LENGTH = 200_000;

interface ClaudeOutputState {
  message_id: string | null;
  /** UTF-16 offset in text, always recorded at a Unicode code-point boundary. */
  start: number;
  streamed: boolean;
  snapshot: boolean;
  suppressed: boolean;
  excluded_blocks: number[];
  seen_ids: string[];
}

interface DshOutputState {
  session_id: string;
  attempt_id: string;
  turn: number;
  step: number;
  revision: number;
  start: number;
  settled: boolean;
}

export interface ConversationOutputProjection {
  text: string;
  truncated: boolean;
  /** Cached Unicode code-point count for bounded incremental appends. */
  characters: number;
  /** Interjections the Agent actually read, at the reply offset where they landed. */
  input_anchors?: Array<{ id: string; offset: number; text?: string }>;
  /** Number of user messages observed in this turn (the first one is the prompt). */
  input_messages?: number;
  /** Native input item identities, retained across replay and Host restarts. */
  codex_input_message_ids?: string[];
  claude?: ClaudeOutputState;
  dsh?: DshOutputState;
  antigravity_session_id?: string;
  minimax_session_id?: string;
  minimax_block_id?: string;
  minimax_tool_ids?: string[];
  paragraph_pending?: boolean;
  zcode_session_id?: string;
  grok_session_id?: string;
}

function addInputAnchor(
  state: ConversationOutputProjection,
  id: unknown,
  offset?: number,
  text?: string,
) {
  if (typeof id !== 'string' || !id) return;
  const at = Math.max(0, Math.min(offset ?? state.text.length, state.text.length));
  const anchors = (state.input_anchors ?? []).filter((anchor) => anchor.id !== id);
  anchors.push({ id, offset: at, ...(text ? { text } : {}) });
  state.input_anchors = anchors.slice(-64);
}

type Provider = 'claude' | 'codex' | 'dsh' | 'antigravity' | 'minimax' | 'zcode' | 'grok';

function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedText(text: string, remaining = MAX_CONVERSATION_OUTPUT_LENGTH) {
  let output = '';
  let characters = 0;
  let truncated = false;
  for (const character of text) {
    if (characters === remaining) {
      truncated = true;
      break;
    }
    // Do not persist broken UTF-16 received from an incomplete native frame.
    if (character.length === 1 && /[\uD800-\uDFFF]/u.test(character)) continue;
    output += character;
    characters++;
  }
  return { text: output, characters, truncated };
}

function initial(current: string | ConversationOutputProjection | null | undefined) {
  const source: Record<string, any> = record(current) ? current : {};
  const text =
    typeof current === 'string' ? current : typeof source.text === 'string' ? source.text : '';
  const cached = source.characters;
  const knownLength =
    typeof cached === 'number' &&
    Number.isInteger(cached) &&
    cached >= 0 &&
    cached <= MAX_CONVERSATION_OUTPUT_LENGTH &&
    cached <= text.length &&
    text.length <= cached * 2;
  const output = knownLength ? { text, characters: cached, truncated: false } : boundedText(text);
  const state: ConversationOutputProjection = {
    ...output,
    truncated: output.truncated || source.truncated === true,
  };
  if (Array.isArray(source.input_anchors)) {
    state.input_anchors = source.input_anchors
      .filter(
        (anchor: unknown): anchor is { id: string; offset: number; text?: string } =>
          record(anchor) && typeof anchor.id === 'string' && Number.isInteger(anchor.offset),
      )
      .map((anchor) => ({
        id: anchor.id,
        offset: Math.max(0, Math.min(anchor.offset, state.text.length)),
        ...(typeof anchor.text === 'string' && anchor.text ? { text: anchor.text } : {}),
      }))
      .slice(-64);
  }
  if (nonnegativeInteger(source.input_messages)) state.input_messages = source.input_messages;
  if (Array.isArray(source.codex_input_message_ids))
    state.codex_input_message_ids = [...new Set(source.codex_input_message_ids
      .filter((value: unknown): value is string => typeof value === 'string' && value.length > 0))];
  if (typeof source.antigravity_session_id === 'string' && source.antigravity_session_id.length > 0 && source.antigravity_session_id.length <= 512)
    state.antigravity_session_id = source.antigravity_session_id;
  if (source.paragraph_pending === true) state.paragraph_pending = true;
  if (typeof source.minimax_block_id === 'string' && source.minimax_block_id.length <= 512)
    state.minimax_block_id = source.minimax_block_id;
  if (Array.isArray(source.minimax_tool_ids))
    state.minimax_tool_ids = source.minimax_tool_ids.slice(-512).filter((v: unknown) => typeof v === 'string' && v.length <= 512);
  if (typeof source.minimax_session_id === 'string' && source.minimax_session_id.length > 0 && source.minimax_session_id.length <= 512)
    state.minimax_session_id = source.minimax_session_id;
  if (typeof source.zcode_session_id === 'string' && source.zcode_session_id.length > 0 && source.zcode_session_id.length <= 512)
    state.zcode_session_id = source.zcode_session_id;
  if (typeof source.grok_session_id === 'string' && source.grok_session_id.length > 0 && source.grok_session_id.length <= 512)
    state.grok_session_id = source.grok_session_id;
  const previous = source.claude;
  if (record(previous)) {
    const start =
      typeof previous.start === 'number' && Number.isInteger(previous.start)
        ? Math.max(0, Math.min(previous.start, state.text.length))
        : state.text.length;
    state.claude = {
      message_id: typeof previous.message_id === 'string' ? previous.message_id : null,
      start,
      streamed: previous.streamed === true,
      snapshot: previous.snapshot === true,
      suppressed: previous.suppressed === true,
      excluded_blocks: Array.isArray(previous.excluded_blocks)
        ? previous.excluded_blocks.filter((item: unknown) => Number.isInteger(item)).slice(0, 256)
        : [],
      seen_ids: Array.isArray(previous.seen_ids)
        ? previous.seen_ids.filter((item: unknown) => typeof item === 'string').slice(-128)
        : [],
    };
  }
  const dsh = source.dsh;
  if (
    record(dsh) &&
    typeof dsh.session_id === 'string' &&
    typeof dsh.attempt_id === 'string' &&
    [dsh.turn, dsh.step, dsh.revision, dsh.start].every(nonnegativeInteger) &&
    dsh.start <= state.text.length
  ) {
    state.dsh = {
      session_id: dsh.session_id,
      attempt_id: dsh.attempt_id,
      turn: dsh.turn,
      step: dsh.step,
      revision: dsh.revision,
      start: dsh.start,
      settled: dsh.settled === true,
    };
  }
  return state;
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function append(state: ConversationOutputProjection, text: string) {
  const added = boundedText(text, MAX_CONVERSATION_OUTPUT_LENGTH - state.characters);
  state.text += added.text;
  state.characters += added.characters;
  state.truncated ||= added.truncated;
}

function replace(state: ConversationOutputProjection, text: string) {
  const output = boundedText(text);
  state.text = output.text;
  state.characters = output.characters;
  state.truncated ||= output.truncated;
  if (state.input_anchors)
    state.input_anchors = state.input_anchors.map((anchor) => ({
      ...anchor,
      offset: Math.min(anchor.offset, state.text.length),
    }));
}

function beginMessage(state: ConversationOutputProjection, messageId: unknown) {
  state.claude = {
    message_id: typeof messageId === 'string' ? messageId : null,
    start: state.text.length,
    streamed: false,
    snapshot: false,
    suppressed: false,
    excluded_blocks: [],
    seen_ids: state.claude?.seen_ids ?? [],
  };
  return state.claude;
}

function diagnostic(value: Record<string, any>) {
  return value.is_error === true || value.error != null || value.parent_tool_use_id != null;
}

/** Project DSH's transient body stream and reconcile its durable settlement. */
function projectDshOutput(
  state: ConversationOutputProjection,
  payload: Record<string, any>,
  native: Record<string, any>,
) {
  if (diagnostic(native)) return state;
  const sessionId = native.params?.sessionId;
  if (state.dsh && sessionId !== state.dsh.session_id) return state;
  // Only the adapter emits this after matching the command receipt and its
  // completion. Raw session.query.completed notifications are not reply text.
  if (native.method === 'crossnode/queryCompleted') {
    if (typeof sessionId !== 'string' || !sessionId ||
        typeof native.params?.commandId !== 'string' || !native.params.commandId ||
        typeof native.params.finalResponse !== 'string' ||
        payload.kind !== 'message.delta' || payload.text !== native.params.finalResponse) return state;
    replace(state, native.params.finalResponse);
    if (state.dsh) state.dsh.settled = true;
    return state;
  }
  if (native.method === 'crossnode/assistantStream') {
    const frame = native.params?.frame;
    if (
      !record(frame) ||
      typeof sessionId !== 'string' ||
      !sessionId ||
      typeof frame.attemptId !== 'string' ||
      frame.attemptId.length > 512 ||
      !frame.attemptId.startsWith(sessionId + ':') ||
      !nonnegativeInteger(frame.revision)
    )
      return state;
    const active = state.dsh;
    if (frame.type === 'start') {
      if (
        !nonnegativeInteger(frame.turn) ||
        !nonnegativeInteger(frame.step) ||
        (active && frame.revision <= active.revision)
      )
        return state;
      // A new attempt supersedes an uncommitted prefix from an interrupted stream.
      if (active && !active.settled) replace(state, state.text.slice(0, active.start));
      state.dsh = {
        session_id: sessionId,
        attempt_id: frame.attemptId,
        turn: frame.turn,
        step: frame.step,
        revision: frame.revision,
        start: state.text.length,
        settled: false,
      };
      return state;
    }
    if (!active || active.attempt_id !== frame.attemptId || frame.revision <= active.revision)
      return state;
    active.revision = frame.revision;
    if (frame.type === 'end') {
      if (
        !active.settled &&
        (frame.outcome?.kind === 'abandoned' ||
          (frame.outcome?.kind === 'committed' && frame.outcome.eventType === 'assistant/attempt'))
      ) {
        replace(state, state.text.slice(0, active.start));
        active.settled = true;
      }
      return state;
    }
    if (
      !active.settled &&
      frame.type === 'chunk' &&
      frame.chunk?.type === 'text-delta' &&
      typeof frame.chunk.text === 'string' &&
      payload.kind === 'message.delta' &&
      payload.text === frame.chunk.text
    )
      append(state, frame.chunk.text);
    return state;
  }
  if (native.method !== 'session.event') return state;
  const event = native.params?.event;
  const data = event?.data;
  const active = state.dsh;
  const matching = active && data?.turn === active.turn && data?.step === active.step;
  if (event?.type === 'assistant/attempt') {
    if (matching && !active.settled) {
      replace(state, state.text.slice(0, active.start));
      active.settled = true;
    }
    return state;
  }
  if (
    event?.type !== 'assistant/message' ||
    payload.kind !== 'message.delta' ||
    typeof payload.text !== 'string' ||
    (data?.message?.role != null && data.message.role !== 'assistant') ||
    (record(data?.message) && diagnostic(data.message))
  )
    return state;
  if (matching) {
    replace(state, state.text.slice(0, active.start) + payload.text);
    active.settled = true;
  } else {
    append(state, payload.text);
  }
  return state;
}

/**
 * Project only assistant body text from a sanitized Sessions.event payload.
 * Persist the complete returned JSON and pass it back for the next event.
 * This function never mutates current or the native payload.
 */
export function projectConversationOutput(
  provider: Provider,
  current: string | ConversationOutputProjection | null | undefined,
  normalizedPayload: unknown,
): ConversationOutputProjection {
  const state = initial(current);
  if (!record(normalizedPayload)) return state;
  const payload = normalizedPayload;
  const native = record(payload.native) ? payload.native : null;
  const nativeMethod = native?.method ?? native?.type;
  if (
    nativeMethod === 'crossnode/interjectionProgress' &&
    native?.params?.state === 'started'
  ) {
    addInputAnchor(state, native.params.native_message_id ?? native.params.id, state.text.length);
    return state;
  }
  if (provider === 'antigravity') {
    const sid = native?.params?.sessionId;
    if (typeof sid !== 'string' || !sid || sid.length > 512 || native?.crossnode?.replay === true ||
        (state.antigravity_session_id && state.antigravity_session_id !== sid)) return state;
    if (native?.method === 'crossnode/antigravity' && native.params.event === 'session_started')
      state.antigravity_session_id = sid;
    if (!state.antigravity_session_id) return state;
    if (native?.crossnode?.replay !== true && native?.method === 'session/update' &&
        native.params?.update?.sessionUpdate === 'agent_message_chunk' &&
        native.params.update.content?.type === 'text' && payload.kind === 'message.delta' &&
        typeof payload.text === 'string' && native.params.update.content.text === payload.text)
      append(state, payload.text);
    return state;
  }
  if (provider === 'minimax') {
    const sid = native?.params?.sessionId;
    if (typeof sid !== 'string' || !sid || sid.length > 512 || native?.crossnode?.replay === true ||
        (state.minimax_session_id && state.minimax_session_id !== sid)) return state;
    if (native?.method === 'crossnode/minimax' && native.params.event === 'session_started')
      state.minimax_session_id = sid;
    if (!state.minimax_session_id) return state;
    const update = native?.method === 'session/update' ? native.params?.update : null;
    if (!record(update)) return state;
    if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
      const tool = update.toolCallId;
      const tools = state.minimax_tool_ids ??= [];
      if (typeof tool === 'string' && tool && tool.length <= 512 && !tools.includes(tool)) {
        if (tools.length === 512) tools.shift();
        tools.push(tool);
        state.paragraph_pending = true;
      }
    } else if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' &&
        payload.kind === 'message.delta' && typeof payload.text === 'string' && payload.text &&
        update.content.text === payload.text) {
      const block = update.messageId ?? update.message_id ?? update.blockId ?? update.content.id;
      if (typeof block === 'string' && block && block.length <= 512) {
        if (state.minimax_block_id && state.minimax_block_id !== block) state.paragraph_pending = true;
        state.minimax_block_id = block;
      }
      if (state.paragraph_pending && state.text && !/\n[ \t]*\n$/.test(state.text) && !/^\s*\n/.test(payload.text))
        append(state, state.text.endsWith('\n') ? '\n' : '\n\n');
      delete state.paragraph_pending;
      append(state, payload.text);
    }
    return state;
  }
  if (provider === 'zcode') {
    const sid = native?.params?.sessionId;
    if (typeof sid !== 'string' || !sid || sid.length > 512 || native?.crossnode?.replay === true ||
        (state.zcode_session_id && state.zcode_session_id !== sid)) return state;
    if (native?.method === 'crossnode/zcode' && native.params.event === 'session_started')
      state.zcode_session_id = sid;
    if (!state.zcode_session_id) return state;
    if (native?.crossnode?.replay !== true && native?.method === 'session/update' &&
        native.params?.update?.sessionUpdate === 'agent_message_chunk' &&
        native.params.update.content?.type === 'text' && payload.kind === 'message.delta' &&
        typeof payload.text === 'string' && native.params.update.content.text === payload.text)
      append(state, payload.text);
    return state;
  }
  if (provider === 'grok') {
    const sid = native?.params?.sessionId;
    if (typeof sid !== 'string' || !sid || sid.length > 512 || native?.crossnode?.replay === true ||
        (state.grok_session_id && state.grok_session_id !== sid)) return state;
    if (native?.method === 'crossnode/grok' && (native.params.event === 'session_started' || native.params.event === 'turn_started'))
      state.grok_session_id = sid;
    if (!state.grok_session_id) return state;
    if (native?.crossnode?.replay !== true && native?.method === 'session/update' &&
        native.params?.update?.sessionUpdate === 'agent_message_chunk' &&
        native.params.update.content?.type === 'text' && payload.kind === 'message.delta' &&
        typeof payload.text === 'string' && native.params.update.content.text === payload.text)
      append(state, payload.text);
    return state;
  }
  if (provider === 'dsh' && native) return projectDshOutput(state, payload, native);
  if (
    provider === 'codex' &&
    native?.method === 'item/completed' &&
    native.params?.item?.type === 'userMessage'
  ) {
    const inputId = native.params.item.id;
    if (typeof inputId !== 'string' || !inputId) return state;
    const seen = (state.codex_input_message_ids ??= []);
    if (seen.includes(inputId)) return state;
    seen.push(inputId);
    const count = (state.input_messages ?? 0) + 1;
    state.input_messages = count;
    if (count > 1) {
      const content = Array.isArray(native.params.item.content)
        ? native.params.item.content.find((part: Record<string, any>) => part?.type === 'text')
        : null;
      addInputAnchor(
        state,
        inputId,
        state.text.length,
        typeof content?.text === 'string' ? content.text : undefined,
      );
    }
    return state;
  }
  if (provider === 'codex' || provider === 'dsh') {
    if (payload.kind !== 'message.delta' || typeof payload.text !== 'string') return state;
    if (native) {
      if (diagnostic(native)) return state;
      if (provider === 'codex' && native.method !== 'item/agentMessage/delta') return state;
      if (
        provider === 'dsh' &&
        (native.method !== 'session.event' ||
          native.params?.event?.type !== 'assistant/message' ||
          (native.params?.event?.data?.message?.role != null &&
            native.params.event.data.message.role !== 'assistant') ||
          (record(native.params?.event?.data?.message) &&
            diagnostic(native.params.event.data.message)))
      )
        return state;
    }
    append(state, payload.text);
    return state;
  }
  if (!native || diagnostic(native)) return state;
  if (native.type === 'result') {
    if (
      payload.kind === 'turn.finished' &&
      payload.status === 'completed' &&
      native.subtype === 'success' &&
      native.is_error !== true &&
      typeof native.result === 'string'
    ) {
      const last = state.input_anchors?.at(-1);
      const prefix = last ? state.text.slice(0, Math.min(last.offset, state.text.length)) : '';
      replace(state, prefix + native.result);
      delete state.claude;
    }
    return state;
  }
  if (payload.kind === 'stream.event' && native.type === 'stream_event' && record(native.event)) {
    const event = native.event;
    if (diagnostic(event)) return state;
    if (event.type === 'message_start') {
      const active = beginMessage(state, event.message?.id);
      active.suppressed =
        (event.message?.role != null && event.message.role !== 'assistant') ||
        (record(event.message) && diagnostic(event.message));
      return state;
    }
    if (state.claude?.suppressed) return state;
    if (event.type !== 'content_block_start' && event.type !== 'content_block_delta') return state;
    const block = event.type === 'content_block_start' ? event.content_block : event.delta;
    if (!record(block)) return state;
    if (event.type === 'content_block_start' && block.type !== 'text') {
      const active = state.claude ?? beginMessage(state, null);
      if (Number.isInteger(event.index) && active.excluded_blocks.length < 256)
        active.excluded_blocks.push(event.index);
      return state;
    }
    if (
      block.type !== (event.type === 'content_block_start' ? 'text' : 'text_delta') ||
      typeof block.text !== 'string'
    )
      return state;
    if (state.claude?.excluded_blocks.includes(event.index)) return state;
    const active =
      !state.claude || state.claude.snapshot ? beginMessage(state, null) : state.claude;
    active.streamed = true;
    append(state, block.text);
    return state;
  }
  if (payload.kind !== 'native.event' || native.type !== 'assistant' || !record(native.message))
    return state;
  const message = native.message;
  if (
    diagnostic(message) ||
    (message.role != null && message.role !== 'assistant') ||
    !Array.isArray(message.content)
  )
    return state;
  const parts = message.content.filter(
    (block: unknown) => record(block) && block.type === 'text' && typeof block.text === 'string',
  );
  if (!parts.length) return state;
  const text = parts.map((part: Record<string, any>) => part.text).join('');
  const id = typeof message.id === 'string' ? message.id : null;
  let active = state.claude;
  if (id && active?.seen_ids.includes(id) && active.message_id !== id) return state;
  const sameMessage =
    active &&
    ((id !== null && active.message_id === id) ||
      (active.message_id === null && active.streamed && !active.snapshot) ||
      (id === null && active.snapshot && state.text.slice(active.start) === text));
  if (sameMessage && active) {
    replace(state, state.text.slice(0, active.start) + text);
    if (id) active.message_id = id;
  } else {
    active = beginMessage(state, id);
    append(state, text);
  }
  active.snapshot = true;
  if (id && !active.seen_ids.includes(id)) active.seen_ids = [...active.seen_ids, id].slice(-128);
  return state;
}
