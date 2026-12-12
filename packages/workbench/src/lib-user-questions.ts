import type { UserAnswer, UserInputRecord, UserQuestion } from '../../contracts/src/user-input.ts';

export type QuestionDraft = { selected: string[]; custom: string; customSelected: boolean };
export type QuestionDrafts = Record<string, QuestionDraft>;
export const emptyQuestionDraft = (): QuestionDraft => ({
  selected: [],
  custom: '',
  customSelected: false,
});

export function selectQuestionOption(
  question: UserQuestion,
  draft: QuestionDraft,
  label: string,
): QuestionDraft {
  if (!question.multi_select) return { ...draft, selected: [label], customSelected: false };
  return {
    ...draft,
    selected: draft.selected.includes(label)
      ? draft.selected.filter((value) => value !== label)
      : [...draft.selected, label],
  };
}

export function selectQuestionCustom(
  question: UserQuestion,
  draft: QuestionDraft,
  selected: boolean,
): QuestionDraft {
  return {
    ...draft,
    customSelected: selected,
    selected: selected && !question.multi_select ? [] : draft.selected,
  };
}

export function questionAnswers(questions: UserQuestion[], drafts: QuestionDrafts): UserAnswer[] {
  return questions.map((question) => {
    const draft = drafts[question.id] ?? emptyQuestionDraft();
    const custom =
      !question.options?.length || (question.allow_custom && draft.customSelected)
        ? draft.custom
        : '';
    return { id: question.id, selected: draft.selected, ...(custom.trim() ? { custom } : {}) };
  });
}

export function questionsReady(questions: UserQuestion[], drafts: QuestionDrafts): boolean {
  return questionAnswers(questions, drafts).every(
    (answer) => answer.selected.length > 0 || !!answer.custom?.trim(),
  );
}

/** Editing the visible custom field is itself the choice; no extra radio click is needed. */
export function typeQuestionAnswer(
  question: UserQuestion,
  draft: QuestionDraft,
  text: string,
): QuestionDraft {
  return { ...selectQuestionCustom(question, draft, true), custom: text };
}

export function questionProgress(questions: UserQuestion[], drafts: QuestionDrafts) {
  const completed = questionAnswers(questions, drafts).map(
    (answer) => answer.selected.length > 0 || !!answer.custom?.trim(),
  );
  return {
    completed,
    answered: completed.filter(Boolean).length,
    firstUnanswered: completed.indexOf(false),
  };
}

export type QuestionShortcutInput = {
  key: string;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  editing: boolean;
  button: boolean;
};

/** Card-local shortcuts never consume text entry, composition, or a button's own Enter. */
export function questionShortcut(
  input: QuestionShortcutInput,
): { type: 'option'; index: number } | { type: 'continue' } | null {
  if (input.isComposing || input.keyCode === 229 || input.repeat) return null;
  if (
    input.key === 'Enter' &&
    !input.altKey &&
    !input.shiftKey &&
    (!input.editing || input.ctrlKey || input.metaKey) &&
    (!input.button || input.ctrlKey || input.metaKey)
  )
    return { type: 'continue' };
  if (
    !input.editing &&
    !input.ctrlKey &&
    !input.metaKey &&
    !input.altKey &&
    !input.shiftKey &&
    /^[1-9]$/.test(input.key)
  )
    return { type: 'option', index: Number(input.key) - 1 };
  return null;
}

/** Extended multi-step wizard shortcut supporting 1-9 option toggle, Enter next/submit, and Esc close. */
export function wizardShortcut(
  input: QuestionShortcutInput,
): { type: 'option'; index: number } | { type: 'continue' } | { type: 'escape' } | null {
  if (input.isComposing || input.keyCode === 229 || input.repeat) return null;
  if (
    input.key === 'Escape' &&
    !input.editing &&
    !input.ctrlKey &&
    !input.metaKey &&
    !input.altKey &&
    !input.shiftKey
  ) {
    return { type: 'escape' };
  }
  return questionShortcut(input);
}

/** Secret answers must not leak through summaries or accessible names. */
export function questionAnswerText(question: UserQuestion, answer: UserAnswer | undefined): string {
  if (!answer) return '';
  if (question.secret) return '••••••';
  return [...answer.selected, ...(answer.custom ? [answer.custom] : [])].join(' · ');
}

/** A successful reply bridges a stale poll; later server facts always win. */
export function currentQuestionRecord(
  record: UserInputRecord,
  receipt: UserInputRecord | null,
): UserInputRecord {
  if (!receipt || receipt.id !== record.id || receipt.project_id !== record.project_id)
    return record;
  if (
    record.updated_at > receipt.updated_at ||
    (record.status !== 'pending' && record.updated_at === receipt.updated_at)
  )
    return record;
  return receipt;
}

// ---------------------------------------------------------------------------
// F3 Multi-step Clarification Wizard State Machine, Review & Draft Storage
// ---------------------------------------------------------------------------

export function hasWizardReviewStep(questionCount: number): boolean {
  return questionCount > 1;
}

export function maxWizardStep(questionCount: number): number {
  if (questionCount <= 1) return 0;
  return questionCount;
}

export function clampWizardStep(step: number, questionCount: number): number {
  const max = maxWizardStep(questionCount);
  if (!Number.isFinite(step)) return 0;
  return Math.max(0, Math.min(Math.trunc(step), max));
}

export function isWizardReviewStep(step: number, questionCount: number): boolean {
  return hasWizardReviewStep(questionCount) && clampWizardStep(step, questionCount) === questionCount;
}

export function wizardStepIndicator(step: number, questionCount: number): string {
  const total = Math.max(1, questionCount);
  if (isWizardReviewStep(step, questionCount)) {
    return `Review (${total}/${total})`;
  }
  return `Step ${clampWizardStep(step, questionCount) + 1}/${total}`;
}

export function advanceWizardStep(
  step: number,
  questionCount: number,
): { step: number; shouldSubmit: boolean } {
  const current = clampWizardStep(step, questionCount);
  const max = maxWizardStep(questionCount);
  if (current < max) {
    return { step: current + 1, shouldSubmit: false };
  }
  return { step: max, shouldSubmit: true };
}

export function retreatWizardStep(step: number, questionCount: number): number {
  return Math.max(0, clampWizardStep(step, questionCount) - 1);
}

export function jumpWizardToQuestion(questionIndex: number, questionCount: number): number {
  if (questionCount <= 0 || !Number.isFinite(questionIndex)) return 0;
  return Math.max(0, Math.min(Math.trunc(questionIndex), questionCount - 1));
}

export interface WizardReviewItem {
  index: number;
  question: UserQuestion;
  answer: UserAnswer;
  answerText: string;
  answered: boolean;
  missing: boolean;
}

export interface WizardReviewValidation {
  items: WizardReviewItem[];
  missingIds: string[];
  missingIndices: number[];
  answeredCount: number;
  totalCount: number;
  canSubmit: boolean;
}

export function validateWizardReview(
  questions: UserQuestion[],
  drafts: QuestionDrafts,
): WizardReviewValidation {
  const answers = questionAnswers(questions, drafts);
  const items: WizardReviewItem[] = questions.map((question, index) => {
    const answer = answers[index] ?? { id: question.id, selected: [] };
    const answered = answer.selected.length > 0 || !!answer.custom?.trim();
    return {
      index,
      question,
      answer,
      answerText: answered ? questionAnswerText(question, answer) : '',
      answered,
      missing: !answered,
    };
  });
  const missingItems = items.filter((item) => item.missing);
  return {
    items,
    missingIds: missingItems.map((item) => item.question.id),
    missingIndices: missingItems.map((item) => item.index),
    answeredCount: items.length - missingItems.length,
    totalCount: questions.length,
    canSubmit: questions.length > 0 && missingItems.length === 0,
  };
}

export interface DraftStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface QuestionDraftScope {
  conversationId?: string | null;
  teamId?: string | null;
  projectId?: string | null;
  requestId: string;
}

export interface QuestionDraftSnapshot {
  step: number;
  drafts: QuestionDrafts;
}

export const USER_QUESTION_DRAFT_KEY_PREFIX = 'crossnode.user-question-draft.v1';

const memoryDraftFallbacks = new Map<string, QuestionDraftSnapshot>();

function defaultDraftStorage(): DraftStorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Ignore SecurityError when storage is blocked.
  }
  return null;
}

export function buildQuestionDraftStorageKey(scope: QuestionDraftScope): string {
  const convPart =
    scope.conversationId?.trim() ||
    (scope.teamId?.trim() ? `team:${scope.teamId.trim()}` : '') ||
    (scope.projectId?.trim() ? `project:${scope.projectId.trim()}` : 'global');
  return `${USER_QUESTION_DRAFT_KEY_PREFIX}:${convPart}:${scope.requestId.trim()}`;
}

function sanitizeQuestionDrafts(raw: unknown): QuestionDrafts {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: QuestionDrafts = {};
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const candidate = entry as Record<string, unknown>;
    const selected = Array.isArray(candidate.selected)
      ? candidate.selected.filter((item): item is string => typeof item === 'string')
      : [];
    const custom = typeof candidate.custom === 'string' ? candidate.custom : '';
    const customSelected = Boolean(candidate.customSelected);
    result[key] = { selected, custom, customSelected };
  }
  return result;
}

export function loadQuestionDraftSnapshot(
  scope: QuestionDraftScope,
  questionCount: number,
  storage: DraftStorageLike | null | undefined = defaultDraftStorage(),
): QuestionDraftSnapshot {
  const key = buildQuestionDraftStorageKey(scope);
  if (storage) {
    try {
      const raw = storage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as { step?: unknown; drafts?: unknown };
        const step = clampWizardStep(typeof parsed.step === 'number' ? parsed.step : 0, questionCount);
        const drafts = sanitizeQuestionDrafts(parsed.drafts);
        const snapshot = { step, drafts };
        memoryDraftFallbacks.set(key, snapshot);
        return snapshot;
      }
    } catch {
      // Ignore malformed JSON or storage errors and fall back smoothly.
    }
  }
  const cached = memoryDraftFallbacks.get(key);
  if (cached) {
    return {
      step: clampWizardStep(cached.step, questionCount),
      drafts: cached.drafts,
    };
  }
  return { step: 0, drafts: {} };
}

export function saveQuestionDraftSnapshot(
  scope: QuestionDraftScope,
  snapshot: QuestionDraftSnapshot,
  storage: DraftStorageLike | null | undefined = defaultDraftStorage(),
): void {
  const key = buildQuestionDraftStorageKey(scope);
  memoryDraftFallbacks.set(key, snapshot);
  if (!storage) return;
  try {
    storage.setItem(
      key,
      JSON.stringify({
        step: snapshot.step,
        drafts: snapshot.drafts,
        updatedAt: Date.now(),
      }),
    );
  } catch {
    // Ignore QuotaExceededError or private-mode restrictions.
  }
}

export function clearQuestionDraftSnapshot(
  scope: QuestionDraftScope,
  storage: DraftStorageLike | null | undefined = defaultDraftStorage(),
): void {
  const key = buildQuestionDraftStorageKey(scope);
  memoryDraftFallbacks.delete(key);
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage removal errors.
  }
}
