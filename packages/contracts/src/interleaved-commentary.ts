/** Shared user-visible progress guidance. Keep compaction and control prompts untouched. */
export const INTERLEAVED_COMMENTARY_POLICY =
  'Before multi-step investigation, coding, or a long operation, give one brief opening sentence. ' +
  'At milestones, phase changes, or errors, share one or two short progress sentences as you work, ' +
  'using the commentary channel when available. Focus on results and next steps. ' +
  'Avoid repetitive updates and never expose private reasoning. Skip routine progress for simple replies.';

export function withInterleavedCommentary(prompt: string, enabled = true): string {
  if (!enabled || prompt.includes('[Crossnode progress guidance]')) return prompt;
  const suffix = '\n\n[Crossnode progress guidance]\n' + INTERLEAVED_COMMENTARY_POLICY;
  return prompt.length + suffix.length <= 100_000 ? prompt + suffix : prompt;
}
