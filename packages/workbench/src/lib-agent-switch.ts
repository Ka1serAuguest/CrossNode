/**
 * Pure helpers behind the switch-main-Agent dialog.
 *
 * Everything here is data-only so `node --test` can exercise it without React: profile option
 * ordering, catalog-driven model/effort defaults, the gate that keeps a switch away from a
 * running turn, and the defensive read of the `agent_handoff` timeline fields that only exist
 * once the backend has shipped them.
 */
import {
  parseAgentHandoff,
  parseHandoffSummary,
  type AgentHandoffView,
  type HandoffMode,
  type HandoffStrategy,
  type HandoffSummaryView,
} from './lib-handoff-view.ts';

/** The subset of an Agent profile this dialog reads. */
export interface SwitchProfileLike {
  id: string;
  name?: string | null;
  provider?: string | null;
  node_id?: string | null;
  model?: string | null;
  archived_at?: string | null;
}

export interface SwitchProfileOption {
  id: string;
  name: string;
  provider: string;
  nodeId: string;
  model: string | null;
  isCurrent: boolean;
}

export interface SwitchProfileGroup {
  provider: string;
  label: string;
  options: SwitchProfileOption[];
}

export interface CatalogEffortLike {
  id: string;
  name?: string | null;
}

/** The subset of a model catalog entry this dialog reads. */
export interface CatalogModelLike {
  id: string;
  /** Display name when the catalog ships one; the raw id always stays the submitted value. */
  name?: string | null;
  is_default?: boolean;
  default_reasoning_effort?: string | null;
  reasoning_efforts?: ReadonlyArray<CatalogEffortLike> | null;
}

/**
 * What the model picker shows. A catalog that ships a human name uses it and keeps the id next to
 * it, so the user can still see which exact id will be submitted; without a name the id is all we
 * know. The option value is always the untouched id.
 */
export function catalogModelLabel(model: CatalogModelLike | null | undefined): string {
  const id = (model?.id ?? '').trim();
  const name = (model?.name ?? '').trim();
  if (!name || name === id) return id;
  return `${name} · ${id}`;
}

export interface EffortOption {
  id: string;
  name: string;
}

/**
 * Why the switch entry is unavailable, or `ok` when a switch may be started. `loading` means the
 * profile roster has not arrived yet: an empty roster at that point says nothing about the real
 * profiles, so it must never be reported as "no other profile is available".
 */
export type AgentSwitchGate =
  | 'ok'
  | 'active'
  | 'archived'
  | 'deleted'
  | 'loading'
  | 'no_profiles';

const PROVIDER_ORDER: readonly string[] = ['claude', 'codex', 'antigravity', 'dsh', 'minimax', 'zcode', 'grok'];

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  dsh: 'DeepSeek',
  minimax: 'MiniMax',
  zcode: 'ZCode',
  grok: 'Grok',
};

export function providerLabel(provider: string | null | undefined): string {
  const key = (provider ?? '').trim().toLowerCase();
  return PROVIDER_LABELS[key] ?? (key || 'Unknown');
}

function providerRank(provider: string): number {
  const index = PROVIDER_ORDER.indexOf(provider);
  return index < 0 ? PROVIDER_ORDER.length : index;
}

/** `en` for English locales, `zh` for everything else. */
export function langOf(locale: string | null | undefined): 'zh' | 'en' {
  return (locale ?? '').toLowerCase().startsWith('en') ? 'en' : 'zh';
}

/**
 * Unarchived profiles as selectable options: the current one first, then grouped by the vendor
 * order the rest of the app uses. Archived profiles never appear.
 */
export function buildSwitchProfileOptions(
  profiles: ReadonlyArray<SwitchProfileLike> | null | undefined,
  currentProfileId: string | null | undefined,
): SwitchProfileOption[] {
  const current = (currentProfileId ?? '').trim();
  const options: SwitchProfileOption[] = [];
  for (const profile of profiles ?? []) {
    if (!profile || typeof profile.id !== 'string') continue;
    const id = profile.id.trim();
    if (!id || profile.archived_at) continue;
    options.push({
      id,
      name: (profile.name ?? '').trim() || id,
      provider: (profile.provider ?? '').trim().toLowerCase() || 'unknown',
      nodeId: (profile.node_id ?? '').trim() || 'local',
      model: typeof profile.model === 'string' && profile.model.trim() ? profile.model.trim() : null,
      isCurrent: id === current,
    });
  }
  return options.sort((left, right) => {
    if (left.isCurrent !== right.isCurrent) return left.isCurrent ? -1 : 1;
    const rank = providerRank(left.provider) - providerRank(right.provider);
    if (rank !== 0) return rank;
    return left.name.localeCompare(right.name);
  });
}

/** Everything except the profile this conversation already runs on. */
export function selectableProfileOptions(
  options: ReadonlyArray<SwitchProfileOption>,
): SwitchProfileOption[] {
  return options.filter((option) => !option.isCurrent);
}

export function groupProfilesByProvider(
  options: ReadonlyArray<SwitchProfileOption>,
): SwitchProfileGroup[] {
  const byProvider = new Map<string, SwitchProfileOption[]>();
  for (const option of options) {
    const list = byProvider.get(option.provider);
    if (list) list.push(option);
    else byProvider.set(option.provider, [option]);
  }
  return [...byProvider.entries()]
    .map(([provider, list]) => ({ provider, label: providerLabel(provider), options: list }))
    .sort(
      (left, right) =>
        providerRank(left.provider) - providerRank(right.provider) ||
        left.label.localeCompare(right.label),
    );
}

function findModel(
  models: ReadonlyArray<CatalogModelLike> | null | undefined,
  modelId: string | null | undefined,
): CatalogModelLike | null {
  const id = (modelId ?? '').trim();
  if (!id) return null;
  return (models ?? []).find((model) => model?.id === id) ?? null;
}

/** Real effort stops for one model; synthetic `default` stops never reach the picker. */
export function effortOptionsForModel(
  models: ReadonlyArray<CatalogModelLike> | null | undefined,
  modelId: string | null | undefined,
): EffortOption[] {
  const model = findModel(models, modelId);
  const seen = new Set<string>();
  const options: EffortOption[] = [];
  for (const effort of model?.reasoning_efforts ?? []) {
    if (!effort || typeof effort.id !== 'string') continue;
    const id = effort.id.trim();
    if (!id || id.toLowerCase() === 'default' || seen.has(id)) continue;
    seen.add(id);
    options.push({ id, name: (effort.name ?? '').trim() || id });
  }
  return options;
}

export function defaultEffortForModel(
  models: ReadonlyArray<CatalogModelLike> | null | undefined,
  modelId: string | null | undefined,
): string | null {
  const model = findModel(models, modelId);
  if (!model) return null;
  const options = effortOptionsForModel(models, modelId);
  const preferred = (model.default_reasoning_effort ?? '').trim();
  if (preferred && options.some((option) => option.id === preferred)) return preferred;
  return options[0]?.id ?? null;
}

/** The profile's own model when the catalog still has it, else the catalog default. */
export function pickDefaultModel(
  models: ReadonlyArray<CatalogModelLike> | null | undefined,
  preferred: string | null | undefined,
): string {
  const list = models ?? [];
  const wanted = (preferred ?? '').trim();
  if (wanted && list.some((model) => model?.id === wanted)) return wanted;
  return list.find((model) => model?.is_default)?.id ?? list[0]?.id ?? '';
}

/** Keep the effort level when the new model still offers it, else fall back to its default. */
export function nextEffortForModelChange(
  models: ReadonlyArray<CatalogModelLike> | null | undefined,
  nextModel: string | null | undefined,
  previous: string | null | undefined,
): string | null {
  const options = effortOptionsForModel(models, nextModel);
  const kept = (previous ?? '').trim();
  if (kept && options.some((option) => option.id === kept)) return kept;
  return defaultEffortForModel(models, nextModel);
}

export function agentSwitchGate(input: {
  active: boolean;
  archived?: boolean;
  deleted?: boolean;
  optionCount: number;
  /** The profile roster is still being fetched and nothing has arrived yet. */
  loading?: boolean;
}): AgentSwitchGate {
  if (input.deleted) return 'deleted';
  if (input.archived) return 'archived';
  if (input.active) return 'active';
  if (input.optionCount <= 0) return input.loading ? 'loading' : 'no_profiles';
  return 'ok';
}

export function switchGateHint(gate: AgentSwitchGate, lang: 'zh' | 'en' = 'zh'): string {
  if (gate === 'active')
    return lang === 'en'
      ? 'A turn is still running. Wait for it to finish before switching the main Agent.'
      : '当前这一轮还在进行，等它结束后再切换主 Agent。';
  if (gate === 'archived')
    return lang === 'en'
      ? 'This conversation is archived. Restore it before switching.'
      : '会话已归档，先恢复后再切换主 Agent。';
  if (gate === 'deleted')
    return lang === 'en'
      ? 'This conversation was deleted.'
      : '会话已删除，无法切换主 Agent。';
  if (gate === 'loading')
    return lang === 'en' ? 'Loading the Agent profiles…' : '正在读取 Agent 档案…';
  if (gate === 'no_profiles')
    return lang === 'en'
      ? 'No other Agent profile is available yet.'
      : '还没有其他可用的 Agent 档案。';
  return '';
}

export function canSubmitSwitch(input: {
  gate: AgentSwitchGate;
  targetProfileId: string;
  modelValid: boolean;
}): boolean {
  return input.gate === 'ok' && input.targetProfileId.trim() !== '' && input.modelValid;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Timeline turns only carry `kind` once the backend sends it; anything else is a message. */
export type { HandoffStrategy } from './lib-handoff-view.ts';

/** A longer chat earns the deep 9-section summary; a short one does not need the wait. */
export function recommendHandoffStrategy(turnCount: number): HandoffStrategy {
  return Number.isFinite(turnCount) && turnCount >= 5 ? 'llm' : 'deterministic';
}

export interface HandoffStrategyNotice {
  title: string;
  detail: string;
}

/**
 * The honest cost of each strategy. The deep one starts a brand-new isolated session that calls
 * the original model: it takes 10–30 seconds and cannot reuse the old session cache.
 */
export function handoffStrategyNotice(
  strategy: HandoffStrategy,
  lang: 'zh' | 'en' = 'zh',
): HandoffStrategyNotice {
  if (strategy === 'llm') {
    return lang === 'en'
      ? {
          title: 'Deep LLM 9-section summary',
          detail:
            'Starts a new isolated session that calls the original model: about 10–30 seconds, and it does not reuse the old session cache.',
        }
      : {
          title: '深度 LLM 9 段压缩',
          detail: '新开隔离会话调用原模型，耗时约 10–30 秒且不复用旧会话缓存。',
        };
  }
  return lang === 'en'
    ? {
        title: 'Instant rule-based summary (0 wait)',
        detail: 'Built locally in milliseconds, spends no model quota, and never writes to the current chat.',
      }
    : {
        title: '瞬时规则摘要（0 耗时）',
        detail: '本地毫秒级生成，不消耗模型额度，也不会写入当前对话。',
      };
}

export type HandoffFailureKind = 'timeout' | 'quota' | 'missing_method' | 'error';

/** Why a preview failed, so the UI can offer the right one-click way out. */
export function classifyHandoffFailure(
  code: string | null | undefined,
  message: string | null | undefined,
): HandoffFailureKind {
  const normalized = (code ?? '').toUpperCase();
  const text = (message ?? '').trim();
  if (normalized === 'METHOD_NOT_FOUND' || normalized === 'NOT_IMPLEMENTED' || /method not found|unknown method/i.test(text)) {
    return 'missing_method';
  }
  if (
    normalized === 'TIMEOUT' ||
    normalized === 'DEADLINE_EXCEEDED' ||
    normalized === 'ABORTED' ||
    /\b(timeout|timed out|deadline|aborted)\b|超时/i.test(text)
  ) {
    return 'timeout';
  }
  if (
    normalized === 'RATE_LIMITED' ||
    normalized === 'QUOTA_EXCEEDED' ||
    /\b(rate.?limit|quota|too many requests|429)\b|额度|限流/i.test(text)
  ) {
    return 'quota';
  }
  return 'error';
}

/** Only a failed deep summary can continue as the instant one; a missing method has nothing to fall back to. */
export function canFallbackToInstant(
  strategy: HandoffStrategy,
  failure: HandoffFailureKind | null,
): boolean {
  return strategy === 'llm' && failure !== null && failure !== 'missing_method';
}

export function turnKindOf(turn: unknown): string {
  const kind = asRecord(turn)?.kind;
  return typeof kind === 'string' && kind.trim() ? kind.trim() : 'message';
}

export function isAgentHandoffTurn(turn: unknown): boolean {
  return turnKindOf(turn) === 'agent_handoff';
}

export function handoffSummaryOf(turn: unknown): HandoffSummaryView | null {
  const record = asRecord(turn);
  if (!record) return null;
  return parseHandoffSummary(record.handoff_summary ?? record.handoffSummary);
}

function modeFromEngine(engine: string | null | undefined): HandoffMode {
  if (engine === 'replay_recent') return 'replay_recent';
  if (engine === 'clean') return 'clean';
  return 'cc_compact';
}

/**
 * The divider data of an `agent_handoff` turn. A turn that carries the kind but no metadata
 * still renders a divider, with the mode recovered from the summary engine.
 */
export function agentHandoffOf(turn: unknown): AgentHandoffView | null {
  const record = asRecord(turn);
  if (!record) return null;
  const parsed = parseAgentHandoff(record.agent_handoff ?? record.agentHandoff);
  if (parsed) return parsed;
  if (turnKindOf(turn) !== 'agent_handoff') return null;
  const summary = handoffSummaryOf(turn);
  return {
    from: null,
    to: null,
    mode: modeFromEngine(summary?.engine),
    instructions: summary?.customInstructions ?? null,
    customEdited: false,
  };
}
