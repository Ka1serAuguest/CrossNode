import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceWizardStep,
  buildQuestionDraftStorageKey,
  clampWizardStep,
  clearQuestionDraftSnapshot,
  emptyQuestionDraft,
  hasWizardReviewStep,
  isWizardReviewStep,
  jumpWizardToQuestion,
  loadQuestionDraftSnapshot,
  maxWizardStep,
  questionAnswers,
  questionsReady,
  retreatWizardStep,
  saveQuestionDraftSnapshot,
  selectQuestionOption,
  typeQuestionAnswer,
  validateWizardReview,
  wizardShortcut,
  wizardStepIndicator,
  type DraftStorageLike,
  type QuestionDrafts,
} from '../packages/workbench/src/lib-user-questions.ts';
import type { UserQuestion } from '../packages/contracts/src/user-input.ts';

/** F3: the multi-step clarification wizard's state machine, review summary and draft recovery. */

const question = (id: string, overrides: Partial<UserQuestion> = {}): UserQuestion => ({
  id,
  question: 'Question ' + id + '?',
  options: [{ label: 'Yes' }, { label: 'No' }],
  multi_select: false,
  allow_custom: true,
  secret: false,
  ...overrides,
});

class MemoryStorage implements DraftStorageLike {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

test('wizard steps one question at a time and ends on a review step', () => {
  assert.equal(hasWizardReviewStep(1), false, 'a single question needs no review step');
  assert.equal(hasWizardReviewStep(2), true);
  assert.equal(maxWizardStep(1), 0);
  assert.equal(maxWizardStep(3), 3, 'three questions plus review = step index 3');
  assert.equal(isWizardReviewStep(3, 3), true);
  assert.equal(isWizardReviewStep(2, 3), false);
  assert.equal(clampWizardStep(-4, 3), 0);
  assert.equal(clampWizardStep(99, 3), 3);
  assert.equal(clampWizardStep(Number.NaN, 3), 0);
  assert.equal(wizardStepIndicator(0, 3), 'Step 1/3');
  assert.equal(wizardStepIndicator(3, 3), 'Review (3/3)');
});

test('advancing walks the steps, submits only from the review step, and never overruns', () => {
  assert.deepEqual(advanceWizardStep(0, 3), { step: 1, shouldSubmit: false });
  assert.deepEqual(advanceWizardStep(2, 3), { step: 3, shouldSubmit: false });
  assert.deepEqual(advanceWizardStep(3, 3), { step: 3, shouldSubmit: true });
  assert.deepEqual(advanceWizardStep(0, 1), { step: 0, shouldSubmit: true }, 'one question submits in place');
  assert.equal(retreatWizardStep(2, 3), 1);
  assert.equal(retreatWizardStep(0, 3), 0, 'back never leaves the first step');
  assert.equal(jumpWizardToQuestion(2, 3), 2, 'the review summary can jump back to any question');
  assert.equal(jumpWizardToQuestion(9, 3), 2);
  assert.equal(jumpWizardToQuestion(1, 0), 0);
});

test('drafts, answers and the review summary agree on what is still missing', () => {
  const questions = [question('q1'), question('q2', { allow_custom: false }), question('q3', { secret: true })];
  const drafts: QuestionDrafts = {
    q1: selectQuestionOption(questions[0]!, emptyQuestionDraft(), 'Yes'),
    q3: typeQuestionAnswer(questions[2]!, emptyQuestionDraft(), 'my token'),
  };
  assert.equal(questionsReady(questions, drafts), false, 'q2 is unanswered');
  const answers = questionAnswers(questions, drafts);
  assert.deepEqual(answers[0], { id: 'q1', selected: ['Yes'] });
  assert.deepEqual(answers[2], { id: 'q3', selected: [], custom: 'my token' });

  const review = validateWizardReview(questions, drafts);
  assert.equal(review.totalCount, 3);
  assert.equal(review.answeredCount, 2);
  assert.deepEqual(review.missingIds, ['q2']);
  assert.deepEqual(review.missingIndices, [1]);
  assert.equal(review.canSubmit, false);

  const complete = validateWizardReview(questions, {
    ...drafts,
    q2: selectQuestionOption(questions[1]!, emptyQuestionDraft(), 'No'),
  });
  assert.equal(complete.canSubmit, true);
  assert.deepEqual(complete.missingIds, []);
});

test('a secret answer never leaks through the review text', () => {
  const secret = question('q-secret', { secret: true });
  const drafts: QuestionDrafts = { 'q-secret': typeQuestionAnswer(secret, emptyQuestionDraft(), 'hunter2') };
  const review = validateWizardReview([secret], drafts);
  assert.equal(review.items[0]!.answerText, '••••••', 'the summary a reader sees is masked');
  assert.equal(review.canSubmit, true);
  const summaryText = review.items.map(item => item.answerText).join(' | ');
  assert.ok(!summaryText.includes('hunter2'), 'the secret never reaches the summary text');
});

test('wizard shortcuts ignore composition, repeats and text entry', () => {
  const base = { key: 'Enter', editing: false, button: false };
  assert.deepEqual(wizardShortcut({ ...base, key: 'Escape' }), { type: 'escape' });
  assert.deepEqual(wizardShortcut({ ...base, key: '2' }), { type: 'option', index: 1 });
  assert.deepEqual(wizardShortcut({ ...base, key: 'Enter' }), { type: 'continue' });
  assert.equal(wizardShortcut({ ...base, key: 'Enter', isComposing: true }), null);
  assert.equal(wizardShortcut({ ...base, key: '2', repeat: true }), null);
  assert.equal(wizardShortcut({ ...base, key: 'Escape', editing: true }), null, 'Esc never steals a text field');
});

test('a draft survives a reload and is scoped per conversation and request', () => {
  const storage = new MemoryStorage();
  const scope = { conversationId: 'conv-1', requestId: 'req-1' };
  const other = { conversationId: 'conv-2', requestId: 'req-1' };
  assert.notEqual(buildQuestionDraftStorageKey(scope), buildQuestionDraftStorageKey(other));

  saveQuestionDraftSnapshot(scope, { step: 2, drafts: { q1: { selected: ['Yes'], custom: '', customSelected: false } } }, storage);
  const restored = loadQuestionDraftSnapshot(scope, 3, storage);
  assert.equal(restored.step, 2);
  assert.deepEqual(restored.drafts.q1, { selected: ['Yes'], custom: '', customSelected: false });
  assert.deepEqual(loadQuestionDraftSnapshot(other, 3, storage), { step: 0, drafts: {} }, 'another conversation starts clean');

  clearQuestionDraftSnapshot(scope, storage);
  assert.deepEqual(loadQuestionDraftSnapshot(scope, 3, storage), { step: 0, drafts: {} });
});

test('a stored step is clamped to the questions that still exist', () => {
  const storage = new MemoryStorage();
  const scope = { projectId: 'proj-1', requestId: 'req-2' };
  saveQuestionDraftSnapshot(scope, { step: 7, drafts: {} }, storage);
  assert.equal(loadQuestionDraftSnapshot(scope, 2, storage).step, 2, 'a stale step cannot point past the review step');
});
