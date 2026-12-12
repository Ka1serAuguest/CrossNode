/**
 * Frontend view model for CC 9-section compaction and main-Agent handoff.
 *
 * Pure logic: no React and no RPC, so `node --test` imports this file directly. Every parser
 * tolerates missing fields, so an older backend degrades to the raw Markdown summary instead
 * of breaking the timeline.
 */

export type CompactMode = 'auto' | 'native' | 'crossnode_cc';
export type HandoffMode = 'cc_compact' | 'replay_recent' | 'clean';
/** How a `cc_compact` handoff is produced: a deep LLM pass, or the instant rule-based summary. */
export type HandoffStrategy = 'llm' | 'deterministic';
export type Lang = 'zh' | 'en';

export const COMPACT_MODES: readonly CompactMode[] = ['auto', 'native', 'crossnode_cc'];
export const HANDOFF_MODES: readonly HandoffMode[] = ['cc_compact', 'replay_recent', 'clean'];

/** The nine CC handoff sections in canonical order. */
export const CC_SECTION_KEYS: readonly string[] = [
  'primary_request',
  'technical_concepts',
  'files_and_code',
  'errors_and_fixes',
  'problem_solving',
  'user_messages',
  'pending_tasks',
  'current_work',
  'next_step',
];

const SECTION_TITLES: Readonly<Record<string, string>> = {
  primary_request: 'Primary Request & Intent',
  technical_concepts: 'Technical Concepts',
  files_and_code: 'Files & Code',
  errors_and_fixes: 'Errors & Fixes',
  problem_solving: 'Problem Solving',
  user_messages: 'User Messages',
  pending_tasks: 'Pending Tasks',
  current_work: 'Current Work',
  next_step: 'Next Step',
};

export interface CcSectionView {
  index: number;
  key: string;
  title: string;
  body: string;
}

export interface RecoveryFileView {
  path: string;
  action: string;
  snippet: string | null;
}

export interface HandoffRecoveryView {
  recentFiles: RecoveryFileView[];
  gitStatusSummary: string | null;
  pendingTasks: string[];
  activeSkills: string[];
}

export interface HandoffSummaryView {
  engine: string;
  rawSummary: string;
  sections: CcSectionView[];
  recovery: HandoffRecoveryView | null;
  customInstructions: string | null;
}

export interface AgentEndpointView {
  agentProfileId: string;
  name: string;
  provider: string;
  nodeId: string;
  model: string | null;
  reasoningEffort: string | null;
}

export interface AgentHandoffView {
  from: AgentEndpointView | null;
  to: AgentEndpointView | null;
  mode: HandoffMode;
  instructions: string | null;
  customEdited: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asTextOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function asTextList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    list.push(trimmed);
    if (list.length >= limit) break;
  }
  return list;
}

export function normalizeCompactMode(value: unknown): CompactMode {
  return value === 'native' || value === 'crossnode_cc' ? value : 'auto';
}

export function normalizeHandoffMode(value: unknown): HandoffMode {
  return value === 'replay_recent' || value === 'clean' ? value : 'cc_compact';
}

/** `true` when the backend ran the unified CC 9-section engine. */
export function isCcEngine(engine: unknown): boolean {
  return engine === 'crossnode_cc';
}

export function defaultSectionTitle(key: string, index: number): string {
  return SECTION_TITLES[key] ?? `Section ${index}`;
}

function sectionRank(key: string): number {
  const position = CC_SECTION_KEYS.indexOf(key);
  return position < 0 ? CC_SECTION_KEYS.length : position;
}

/** Known sections keep their canonical order; unknown ones follow by index. */
export function sortCcSections(sections: readonly CcSectionView[]): CcSectionView[] {
  return [...sections].sort((left, right) => sectionRank(left.key) - sectionRank(right.key) || left.index - right.index);
}

export function parseCcSections(value: unknown): CcSectionView[] {
  if (!Array.isArray(value)) return [];
  const parsed: CcSectionView[] = [];
  value.forEach((entry, position) => {
    const record = asRecord(entry);
    if (!record) return;
    const body = asText(record.body).trim();
    if (!body) return;
    const index = typeof record.index === 'number' && Number.isFinite(record.index) ? record.index : position + 1;
    const key = asText(record.key).trim() || CC_SECTION_KEYS[position] || `section_${index}`;
    const title = asText(record.title).trim() || defaultSectionTitle(key, index);
    parsed.push({ index, key, title, body });
  });
  return sortCcSections(parsed);
}

const SECTION_HEADING = /^\s{0,3}(?:#{1,4}\s*)?(?:\*\*)?\s*(\d{1,2})[.)、]\s*(.+?)\s*(?:\*\*)?\s*$/;

/** Recovers the nine sections from raw Markdown when the backend only sent text. */
export function parseCcSectionsFromMarkdown(raw: string): CcSectionView[] {
  const text = asText(raw);
  if (!text.trim()) return [];
  const found: { index: number; title: string; body: string[] }[] = [];
  for (const line of text.split('\n')) {
    const match = SECTION_HEADING.exec(line.replace(/\r$/, ''));
    const title = match?.[2]?.trim() ?? '';
    const index = match ? Number(match[1]) : 0;
    if (title && title.length <= 120 && index >= 1 && index <= 12) {
      found.push({ index, title, body: [] });
      continue;
    }
    if (found.length) found[found.length - 1].body.push(line);
  }
  if (found.length < 2) return [];
  const sections: CcSectionView[] = [];
  found.forEach((entry, position) => {
    const body = entry.body.join('\n').trim();
    if (!body) return;
    const key = CC_SECTION_KEYS[position] ?? `section_${entry.index}`;
    sections.push({ index: entry.index, key, title: entry.title || defaultSectionTitle(key, entry.index), body });
  });
  return sortCcSections(sections);
}

export function stripAnalysisTags(raw: string): string {
  return asText(raw).replace(/<analysis>[\s\S]*?<\/analysis>/gi, '').trim();
}

function parseRecovery(record: Record<string, unknown>): HandoffRecoveryView {
  const files = Array.isArray(record.recent_files) ? record.recent_files : [];
  const recentFiles: RecoveryFileView[] = [];
  for (const entry of files) {
    const file = asRecord(entry);
    if (!file) continue;
    const path = asText(file.path).trim();
    if (!path) continue;
    recentFiles.push({
      path,
      action: asText(file.action).trim() || 'mentioned',
      snippet: asTextOrNull(file.snippet),
    });
    if (recentFiles.length >= 5) break;
  }
  return {
    recentFiles,
    gitStatusSummary: asTextOrNull(record.git_status_summary),
    pendingTasks: asTextList(record.pending_tasks, 12),
    activeSkills: asTextList(record.active_skills, 12),
  };
}

export function parseHandoffSummary(value: unknown): HandoffSummaryView | null {
  const record = asRecord(value);
  if (!record) return null;
  const rawSummary = stripAnalysisTags(asText(record.raw_summary ?? record.rawSummary));
  let sections = parseCcSections(record.sections);
  if (!sections.length && rawSummary) sections = parseCcSectionsFromMarkdown(rawSummary);
  const recoveryRecord = asRecord(record.recovery);
  const recovery = recoveryRecord ? parseRecovery(recoveryRecord) : null;
  if (!rawSummary && !sections.length && !recovery) return null;
  const engine = asText(record.engine).trim() || (sections.length ? 'crossnode_cc' : 'native');
  return {
    engine,
    rawSummary,
    sections,
    recovery,
    customInstructions: asTextOrNull(record.custom_instructions ?? record.customInstructions),
  };
}

export function parseAgentEndpoint(value: unknown): AgentEndpointView | null {
  const record = asRecord(value);
  if (!record) return null;
  const agentProfileId = asText(record.agent_profile_id ?? record.agentProfileId).trim();
  const name = asText(record.name).trim();
  if (!agentProfileId && !name) return null;
  return {
    agentProfileId,
    name: name || agentProfileId,
    provider: asText(record.provider).trim() || 'unknown',
    nodeId: asText(record.node_id ?? record.nodeId).trim(),
    model: asTextOrNull(record.model),
    reasoningEffort: asTextOrNull(record.reasoning_effort ?? record.reasoningEffort),
  };
}

export function parseAgentHandoff(value: unknown): AgentHandoffView | null {
  const record = asRecord(value);
  if (!record) return null;
  const from = parseAgentEndpoint(record.from);
  const to = parseAgentEndpoint(record.to);
  if (!from && !to) return null;
  return {
    from,
    to,
    mode: normalizeHandoffMode(record.handoff_mode ?? record.mode),
    instructions: asTextOrNull(record.instructions),
    customEdited: record.custom_edited === true,
  };
}

/** Backend recommendation: short chats replay, longer ones hand off through the CC summary. */
export function recommendHandoffMode(turnCount: number): HandoffMode {
  if (!Number.isFinite(turnCount) || turnCount <= 0) return 'clean';
  if (turnCount <= 4) return 'replay_recent';
  return 'cc_compact';
}

export function describeCompactMode(mode: CompactMode, lang: Lang = 'zh'): string {
  if (lang === 'en') {
    if (mode === 'crossnode_cc') return 'CC 9-section structured';
    if (mode === 'native') return 'Model native';
    return 'Smart (default)';
  }
  if (mode === 'crossnode_cc') return '类 CC 9 段结构化压缩';
  if (mode === 'native') return '模型原生压缩';
  return '智能（默认）';
}

export function describeHandoffMode(mode: HandoffMode, lang: Lang = 'zh'): string {
  if (lang === 'en') {
    if (mode === 'replay_recent') return 'Replay recent turns';
    if (mode === 'clean') return 'Clean context';
    return 'CC 9-section handoff';
  }
  if (mode === 'replay_recent') return '原文重放切换';
  if (mode === 'clean') return '全新干净上下文';
  return '类 CC 9 段压缩交接';
}

export function describeHandoffEngine(engine: string, lang: Lang = 'zh'): string {
  if (engine === 'crossnode_cc') return describeHandoffMode('cc_compact', lang);
  if (engine === 'replay_recent') return describeHandoffMode('replay_recent', lang);
  if (engine === 'clean') return describeHandoffMode('clean', lang);
  return lang === 'en' ? 'Model native' : '模型原生';
}

export function describeRecoveryAction(action: string, lang: Lang = 'zh'): string {
  if (lang === 'en') {
    if (action === 'edited') return 'edited';
    if (action === 'read') return 'read';
    return 'mentioned';
  }
  if (action === 'edited') return '已修改';
  if (action === 'read') return '已读取';
  return '已提及';
}

export interface CompactRequestInput {
  conversationId: string;
  id: string;
  expectedRevision: number;
  idempotencyKey: string;
  mode?: CompactMode;
  instructions?: string | null;
}

export const MAX_COMPACT_INSTRUCTIONS = 4000;

export function buildCompactParams(input: CompactRequestInput): Record<string, unknown> {
  const params: Record<string, unknown> = {
    conversation_id: input.conversationId,
    id: input.id,
    expected_revision: input.expectedRevision,
    idempotency_key: input.idempotencyKey,
  };
  const instructions = (input.instructions ?? '').trim().slice(0, MAX_COMPACT_INSTRUCTIONS);
  if (instructions) params.instructions = instructions;
  if (input.mode && input.mode !== 'auto') params.mode = input.mode;
  return params;
}

export interface PrepareHandoffRequestInput {
  conversationId: string;
  handoffMode?: HandoffMode;
  instructions?: string | null;
  /** Only `cc_compact` reads it; `llm` starts the isolated deep-summary session. */
  compactStrategy?: HandoffStrategy | null;
  /** Id of a deep generation, so a later `switch_agent` can reuse exactly this preview. */
  prepareId?: string | null;
  /** Cancels a running deep generation and rolls its temporary session back. */
  cancelPrepareId?: string | null;
}

export function buildPrepareHandoffParams(input: PrepareHandoffRequestInput): Record<string, unknown> {
  const params: Record<string, unknown> = { conversation_id: input.conversationId };
  if (input.handoffMode) params.handoff_mode = input.handoffMode;
  if (input.compactStrategy) params.compact_strategy = input.compactStrategy;
  if (input.prepareId) params.prepare_id = input.prepareId;
  if (input.cancelPrepareId) params.cancel_prepare_id = input.cancelPrepareId;
  const instructions = (input.instructions ?? '').trim().slice(0, MAX_COMPACT_INSTRUCTIONS);
  if (instructions) params.instructions = instructions;
  return params;
}

export interface SwitchAgentRequestInput {
  conversationId: string;
  id: string;
  expectedRevision: number;
  idempotencyKey: string;
  targetAgentProfileId: string;
  model?: string | null;
  reasoningEffort?: string | null;
  handoffMode: HandoffMode;
  instructions?: string | null;
  customSummary?: string | null;
  compactStrategy?: HandoffStrategy | null;
  /** Required by the backend when the deep strategy produced the summary. */
  prepareId?: string | null;
}

export const MAX_CUSTOM_SUMMARY = 40000;

export function buildSwitchAgentParams(input: SwitchAgentRequestInput): Record<string, unknown> {
  const params: Record<string, unknown> = {
    conversation_id: input.conversationId,
    id: input.id,
    expected_revision: input.expectedRevision,
    idempotency_key: input.idempotencyKey,
    target_agent_profile_id: input.targetAgentProfileId,
    handoff_mode: input.handoffMode,
  };
  if (input.model) params.model = input.model;
  if (input.reasoningEffort) params.reasoning_effort = input.reasoningEffort;
  const instructions = (input.instructions ?? '').trim().slice(0, MAX_COMPACT_INSTRUCTIONS);
  if (instructions) params.instructions = instructions;
  const customSummary = (input.customSummary ?? '').trim().slice(0, MAX_CUSTOM_SUMMARY);
  if (customSummary) params.custom_summary = customSummary;
  if (input.compactStrategy) params.compact_strategy = input.compactStrategy;
  if (input.prepareId) params.prepare_id = input.prepareId;
  return params;
}

export interface PrepareHandoffView {
  recommendedMode: HandoffMode;
  handoffMode: HandoffMode;
  turnCount: number;
  summary: string;
  handoffSummary: HandoffSummaryView | null;
  /** Echoed by the backend for a deep generation; `switch_agent` must send the same id back. */
  prepareId: string | null;
}

/** Parses the `conversations.prepare_handoff` reply; `null` when the backend cannot preview. */
export function parsePrepareHandoff(value: unknown): PrepareHandoffView | null {
  const record = asRecord(value);
  if (!record) return null;
  const turnCount = typeof record.turn_count === 'number' && Number.isFinite(record.turn_count) ? record.turn_count : 0;
  return {
    recommendedMode: normalizeHandoffMode(record.recommended_mode ?? recommendHandoffMode(turnCount)),
    handoffMode: normalizeHandoffMode(record.handoff_mode ?? record.recommended_mode),
    turnCount,
    summary: asText(record.summary),
    handoffSummary: parseHandoffSummary(record.handoff_summary),
    prepareId: asTextOrNull(record.prepare_id),
  };
}
