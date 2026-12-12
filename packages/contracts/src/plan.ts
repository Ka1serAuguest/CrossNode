/**
 * Shared execution plan contract and pure reducer used by both coordinator projections
 * and workbench timeline rendering.
 *
 * Plan updates are whole-list snapshots from either:
 *  - native provider streams (Claude TodoWrite, Codex turn/plan/updated, Antigravity/Grok ACP plan), or
 *  - Crossnode's universal `plan_update` MCP tool (`host.tool_result`), available to all 7 providers.
 * Subagent plans stay with their subagent.
 */

export type PlanStatus = 'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed';
export type PlanItem = {
  key: string;
  text: string;
  activeText?: string;
  detail?: string;
  status: PlanStatus;
};
export type Plan = {
  id: string;
  /** Event sequence of the first plan update: where the card sits in the timeline. */
  sequence: number;
  items: PlanItem[];
  explanation?: string;
};

const MAX_PLAN_ITEMS = 500;
const MAX_PLAN_TEXT_LENGTH = 8192;

type Rec = Record<string, any>;
const isRec = (value: unknown): value is Rec =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > MAX_PLAN_TEXT_LENGTH ? trimmed.slice(0, MAX_PLAN_TEXT_LENGTH) : trimmed;
};

function parseStatus(value: unknown): PlanStatus {
  if (value === 'completed' || value === 'done') return 'completed';
  if (value === 'in_progress' || value === 'inProgress') return 'in_progress';
  if (value === 'skipped') return 'skipped';
  if (value === 'failed') return 'failed';
  return 'pending';
}

/** Keys follow the text, so a reordered or inserted item keeps its row (and its motion). */
function normalizeItems(
  list: Array<{ text: string; activeText?: string; detail?: string; status: PlanStatus }>,
): PlanItem[] {
  const seen = new Map<string, number>();
  const result: PlanItem[] = [];
  for (const item of list) {
    if (!item.text) continue;
    const count = seen.get(item.text) ?? 0;
    seen.set(item.text, count + 1);
    result.push({ ...item, key: count ? `${item.text}#${count}` : item.text });
    if (result.length >= MAX_PLAN_ITEMS) break;
  }
  // Enforce at most one active `in_progress` item (keep the latest/last active step).
  let lastInProgress = -1;
  for (let i = result.length - 1; i >= 0; i--) {
    if (result[i]!.status === 'in_progress') {
      lastInProgress = i;
      break;
    }
  }
  if (lastInProgress >= 0) {
    for (let i = 0; i < lastInProgress; i++) {
      if (result[i]!.status === 'in_progress') {
        result[i] = { ...result[i]!, status: 'pending' };
      }
    }
  }
  return result;
}

/** Normalize universal `plan_update` tool arguments or receipt payloads into a Plan update. */
export function normalizePlanUpdatePayload(
  raw: unknown,
): Omit<Plan, 'id' | 'sequence'> | undefined {
  if (!isRec(raw)) return undefined;
  const rawList = Array.isArray(raw.steps)
    ? raw.steps
    : Array.isArray(raw.items)
      ? raw.items
      : null;
  if (!rawList) return undefined;
  const explanation = str(raw.explanation);
  return {
    items: normalizeItems(
      rawList.filter(isRec).map((step: Rec) => {
        const text = str(step.title ?? step.text ?? step.content ?? step.step);
        const activeText = str(step.active_form ?? step.activeForm ?? step.activeText);
        const detail = str(step.detail ?? step.note);
        return {
          text,
          ...(activeText ? { activeText } : {}),
          ...(detail ? { detail } : {}),
          status: parseStatus(step.status),
        };
      }),
    ),
    ...(explanation ? { explanation } : {}),
  };
}

/** Extract a plan snapshot from a `host.tool_result` event for `plan_update`. */
export function extractPlanFromToolResult(
  payload: unknown,
): Omit<Plan, 'id' | 'sequence'> | undefined {
  if (!isRec(payload) || payload.tool !== 'plan_update') return undefined;
  // Subagent tool receipts carry `source`; keep subagent plans isolated from the parent main plan.
  if (payload.source) return undefined;
  const receipt = isRec(payload.result) ? payload.result : null;
  const data = receipt && isRec(receipt.data) ? receipt.data : null;
  if (!receipt || receipt.error || !data || data.error) return undefined;
  return normalizePlanUpdatePayload(data.plan ?? data);
}

export function extractPlanUpdate(
  provider: string,
  native: unknown,
  current?: Plan | null,
): Omit<Plan, 'id' | 'sequence'> | undefined {
  if (!isRec(native)) return undefined;
  if (native.crossnode?.replay === true) return undefined;
  if (provider === 'antigravity' && native.method === 'session/update') {
    const call = native.params?.update;
    if (isRec(call) && ['tool_call', 'tool_call_update'].includes(call.sessionUpdate) && call.status !== 'failed') {
      const name = str(call.name || call.title).replace(/^Run /, '');
      const input = call.rawInput ?? call.args;
      if (!isRec(input)) return undefined;
      if (name === 'update_steps' && Array.isArray(input.steps)) {
        const items = normalizeItems(input.steps.map((step: unknown) => isRec(step)
          ? { text: str(step.title ?? step.text ?? step.description ?? step.content), status: parseStatus(step.status) }
          : { text: str(step), status: 'pending' as const }));
        if (items.length || !input.steps.length) return { items };
      }
      if (name === 'update_focus') {
        const focus = str(input.focus ?? input.title ?? input.description ?? input.task);
        if (focus && current?.items.length) return {
          explanation: focus,
          items: current.items.map(item => item.status === 'in_progress' ? { ...item, activeText: focus } : item),
        };
        if (focus) return { explanation: focus, items: normalizeItems([{ text: focus, status: 'in_progress' }]) };
      }
    }
  }
  if (provider === 'claude' && native.type === 'assistant' && !native.parent_tool_use_id) {
    const content: unknown[] = Array.isArray(native.message?.content) ? native.message.content : [];
    const block = content.findLast(
      (entry): entry is Rec =>
        isRec(entry) &&
        entry.type === 'tool_use' &&
        entry.name === 'TodoWrite' &&
        Array.isArray(entry.input?.todos),
    );
    if (!block) return undefined;
    return {
      items: normalizeItems(
        block.input.todos.filter(isRec).map((todo: Rec) => {
          const activeText = str(todo.activeForm);
          return {
            text: str(todo.content),
            ...(activeText ? { activeText } : {}),
            status: parseStatus(todo.status),
          };
        }),
      ),
    };
  }
  if (provider === 'codex' && native.method === 'turn/plan/updated' && Array.isArray(native.params?.plan)) {
    const explanation = str(native.params.explanation);
    return {
      items: normalizeItems(
        native.params.plan
          .filter(isRec)
          .map((step: Rec) => ({ text: str(step.step), status: parseStatus(step.status) })),
      ),
      ...(explanation ? { explanation } : {}),
    };
  }
  if (
    (provider === 'antigravity' || provider === 'grok') &&
    native.method === 'session/update' &&
    isRec(native.params?.update) &&
    native.params.update.sessionUpdate === 'plan' &&
    Array.isArray(native.params.update.entries)
  ) {
    return {
      items: normalizeItems(
        native.params.update.entries
          .filter(isRec)
          .map((entry: Rec) => ({ text: str(entry.content), status: parseStatus(entry.status) })),
      ),
    };
  }
  return undefined;
}

export function applyPlanUpdate(
  current: Plan | null | undefined,
  sequence: number,
  update: Omit<Plan, 'id' | 'sequence'>,
): Plan {
  const firstSequence = current ? current.sequence : sequence;
  return {
    id: current?.id ?? 'plan:' + firstSequence,
    sequence: firstSequence,
    ...update,
  };
}

/** Validate a persisted/cached plan object before rehydrating into a projection. */
export function sanitizePlan(value: unknown): Plan | null {
  if (!isRec(value)) return null;
  const id = str(value.id);
  const sequence =
    typeof value.sequence === 'number' && Number.isSafeInteger(value.sequence) && value.sequence >= 0
      ? value.sequence
      : null;
  if (!id || sequence === null || !Array.isArray(value.items)) return null;
  const items = normalizeItems(
    value.items.filter(isRec).map((item: Rec) => {
      const activeText = str(item.activeText);
      const detail = str(item.detail);
      return {
        text: str(item.text),
        ...(activeText ? { activeText } : {}),
        ...(detail ? { detail } : {}),
        status: parseStatus(item.status),
      };
    }),
  );
  const explanation = str(value.explanation);
  return {
    id,
    sequence,
    items,
    ...(explanation ? { explanation } : {}),
  };
}

/** Structural equality so unrelated tool/thinking events do not re-render a docked plan host. */
export function samePlan(a: Plan | null, b: Plan | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.id !== b.id || a.explanation !== b.explanation || a.items.length !== b.items.length) return false;
  for (let i = 0; i < a.items.length; i++) {
    const x = a.items[i];
    const y = b.items[i];
    if (
      x.key !== y.key ||
      x.text !== y.text ||
      x.activeText !== y.activeText ||
      x.detail !== y.detail ||
      x.status !== y.status
    ) {
      return false;
    }
  }
  return true;
}

/** The latest plan of these events, or null when the agent wrote none (or cleared it). */
export function buildPlanFromEvents(
  provider: string,
  events: ReadonlyArray<{ sequence: number; kind?: string; payload: unknown }>,
): Plan | null {
  let plan: Plan | null = null;
  for (const event of events) {
    const payload = isRec(event.payload) ? event.payload : {};
    const update =
      (event.kind === 'host.tool_result' || payload.kind === 'host.tool_result') &&
      payload.tool === 'plan_update'
        ? extractPlanFromToolResult(payload)
        : extractPlanUpdate(provider, payload.native, plan);
    if (!update) continue;
    plan = applyPlanUpdate(plan, event.sequence, update);
  }
  return plan?.items.length ? plan : null;
}
