/**
 * Pure presentation logic for the CC 9-section handoff cards and the compact-engine picker.
 *
 * No React, no RPC and no DOM access, so `node --test` imports this file directly. Localized
 * wording stays in the components: this module only counts, truncates, tones and labels.
 */
import {
  MAX_COMPACT_INSTRUCTIONS,
  normalizeCompactMode,
  type AgentEndpointView,
  type CompactMode,
  type HandoffMode,
  type HandoffSummaryView,
  type Lang,
} from './lib-handoff-view.ts';

/** A section body longer than this is cut in the card; the timeline must stay readable. */
export const MAX_SECTION_BODY_CHARS = 1600;
/** The raw-Markdown fallback is a last resort, so it gets a larger but still bounded budget. */
export const MAX_RAW_SUMMARY_CHARS = 8000;
/** One-line preview shown while the card is collapsed. */
export const MAX_PREVIEW_CHARS = 180;
export const MAX_ENDPOINT_SUBTITLE_CHARS = 120;

/** Global on purpose: the engine choice is a user preference, not per-conversation state. */
export const COMPACT_MODE_PREF_KEY = 'crossnode.compact-mode.v1';

export type EngineTone = 'cc' | 'replay' | 'clean' | 'native';
export type RecoveryTone = 'read' | 'edited' | 'mentioned';

export interface SummaryCounts {
  sections: number;
  recentFiles: number;
  pendingTasks: number;
  activeSkills: number;
  hasRecovery: boolean;
}

export interface TruncatedText {
  text: string;
  truncated: boolean;
}

export interface InstructionsCounter {
  length: number;
  max: number;
  remaining: number;
  atLimit: boolean;
  nearLimit: boolean;
}

/** Maps the app locale onto the two languages the handoff view model speaks. */
export function langOf(locale: string | null | undefined): Lang {
  return locale === 'en' ? 'en' : 'zh';
}

export function summarizeCounts(summary: HandoffSummaryView): SummaryCounts {
  const recovery = summary.recovery;
  const recentFiles = recovery?.recentFiles.length ?? 0;
  const pendingTasks = recovery?.pendingTasks.length ?? 0;
  const activeSkills = recovery?.activeSkills.length ?? 0;
  return {
    sections: summary.sections.length,
    recentFiles,
    pendingTasks,
    activeSkills,
    hasRecovery: Boolean(
      recovery && (recentFiles || pendingTasks || activeSkills || recovery.gitStatusSummary),
    ),
  };
}

export function engineTone(engine: string): EngineTone {
  if (engine === 'crossnode_cc') return 'cc';
  if (engine === 'replay_recent') return 'replay';
  if (engine === 'clean') return 'clean';
  return 'native';
}

export function handoffModeTone(mode: HandoffMode): EngineTone {
  if (mode === 'replay_recent') return 'replay';
  if (mode === 'clean') return 'clean';
  return 'cc';
}

export function recoveryTone(action: string): RecoveryTone {
  return action === 'read' || action === 'edited' ? action : 'mentioned';
}

/** Cuts to `max` characters without splitting a surrogate pair into a broken glyph. */
export function truncateText(text: string, max: number): TruncatedText {
  const source = typeof text === 'string' ? text : '';
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : 0;
  if (!limit || source.length <= limit) return { text: source, truncated: false };
  let cut = source.slice(0, limit);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { text: cut, truncated: true };
}

export function sectionBodyView(body: string): TruncatedText {
  return truncateText(body, MAX_SECTION_BODY_CHARS);
}

export function rawSummaryView(raw: string): TruncatedText {
  return truncateText(raw, MAX_RAW_SUMMARY_CHARS);
}

/** Collapsed one-liner: the first structured section, or the raw summary when there is none. */
export function summaryPreview(summary: HandoffSummaryView): string {
  const source = summary.sections.length ? summary.sections[0].body : summary.rawSummary;
  const flat = (typeof source === 'string' ? source : '').replace(/\s+/g, ' ').trim();
  return truncateText(flat, MAX_PREVIEW_CHARS).text;
}

/**
 * A timeline event must not open into a wall of text, so the card starts collapsed unless the
 * caller asks otherwise. An explicit boolean always wins.
 */
export function resolveSummaryOpen(summary: HandoffSummaryView, requested?: boolean): boolean {
  if (typeof requested === 'boolean') return requested;
  void summary;
  return false;
}

const PROVIDER_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  claude: ['Claude', 'Claude'],
  codex: ['Codex', 'Codex'],
  antigravity: ['Antigravity', 'Antigravity'],
  dsh: ['DeepSeek', 'DeepSeek'],
  minimax: ['MiniMax', 'MiniMax'],
  unknown: ['未知', 'Unknown'],
};

export function providerLabel(provider: string, lang: Lang = 'zh'): string {
  const entry = PROVIDER_LABELS[provider];
  if (!entry) return provider || (lang === 'en' ? 'Unknown' : '未知');
  return lang === 'en' ? entry[1] : entry[0];
}

export function endpointName(
  endpoint: AgentEndpointView | null | undefined,
  fallback: string,
): string {
  if (!endpoint) return fallback;
  return endpoint.name.trim() || endpoint.agentProfileId.trim() || fallback;
}

/** `Provider · model · effort`, skipping the parts the backend did not report. */
export function endpointSubtitle(
  endpoint: AgentEndpointView | null | undefined,
  lang: Lang = 'zh',
): string {
  if (!endpoint) return '';
  const parts = [
    providerLabel(endpoint.provider, lang),
    endpoint.model ?? '',
    endpoint.reasoningEffort ?? '',
  ]
    .map((part) => part.trim())
    .filter(Boolean);
  return truncateText(parts.join(' · '), MAX_ENDPOINT_SUBTITLE_CHARS).text;
}

export function clampInstructions(value: string): string {
  const text = typeof value === 'string' ? value : '';
  return text.length > MAX_COMPACT_INSTRUCTIONS ? text.slice(0, MAX_COMPACT_INSTRUCTIONS) : text;
}

export function instructionsCounter(value: string): InstructionsCounter {
  const length = clampInstructions(value).length;
  const remaining = Math.max(0, MAX_COMPACT_INSTRUCTIONS - length);
  return {
    length,
    max: MAX_COMPACT_INSTRUCTIONS,
    remaining,
    atLimit: remaining === 0,
    nearLimit: remaining <= MAX_COMPACT_INSTRUCTIONS * 0.1,
  };
}

export function hasInstructions(value: string): boolean {
  return clampInstructions(value).trim().length > 0;
}

export function parseStoredCompactMode(raw: string | null | undefined): CompactMode {
  if (typeof raw !== 'string' || raw === '') return 'auto';
  try {
    return normalizeCompactMode(JSON.parse(raw));
  } catch {
    return normalizeCompactMode(raw);
  }
}

export function serializeStoredCompactMode(mode: CompactMode): string {
  return JSON.stringify(normalizeCompactMode(mode));
}

export function readCompactMode(): CompactMode {
  try { return parseStoredCompactMode(localStorage.getItem(COMPACT_MODE_PREF_KEY)); }
  catch { return 'auto'; }
}
