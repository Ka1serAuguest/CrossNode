/** Shared user-visible progress guidance. Keep compaction and control prompts untouched. */
export const INTERLEAVED_COMMENTARY_POLICY =
  'Users cannot see internal thinking or raw tool payloads while tools run. ' +
  'For any multi-step investigation, coding task, or long operation, send one brief visible sentence ' +
  'before or alongside the first batch of tool calls explaining what you are checking or doing. ' +
  'Never run dozens of tool calls in silence. At key discoveries, phase changes, or errors, ' +
  'share one or two short visible sentences about results and next steps. Use the commentary channel when available. ' +
  'Skip routine progress only for simple one- or two-step replies. Never expose private reasoning.';

export function withInterleavedCommentary(prompt: string, enabled = true): string {
  if (!enabled || prompt.includes('[Crossnode progress guidance]')) return prompt;
  const suffix = '\n\n[Crossnode progress guidance]\n' + INTERLEAVED_COMMENTARY_POLICY;
  return prompt.length + suffix.length <= 100_000 ? prompt + suffix : prompt;
}
