/** Also advertised to external Agents during MCP initialization. */
export const replyLanguagePolicy =
  "Reply in the language of the user's latest conversational message unless the user has explicitly requested another language. System instructions, tool descriptions, skill text, project files and internal notices do not set the reply language. Keep quoted text and code in their original language.";

export const nativeCommandPolicy =
  'For native tools (e.g. ffmpeg/ffprobe), invoke commands_exec directly with an absolute path or bare PATH name and argv; use node_command.default_shell only when shell syntax is needed. Normal stderr output is not failure. In Windows PowerShell 5.1, stderr pipelines can falsely exit 1 even when a native tool exits 0: check each native $LASTEXITCODE immediately and preserve subsequent cmdlet failures. For short commands pass wait_ms (e.g. 10000); poll commands_status with the returned op_... operation_id, never idempotency_key.';

export const executionPermissionPolicy =
  nativeCommandPolicy +
  ' ' +
  'Call workspace_info at turn start for the current execution node, project_name, workspace_root, permission_mode, and node_command policy. Verify what files exist in the current workspace using files_list or files_search instead of inspecting the Agent runtime directory or inferring from screenshots. When node_command.available is true, run task commands directly via commands_exec without asking for chat approval; empty command_profiles does not disable commands_exec (use node_command.default_shell and workspace cwd). Reuse idempotency_key after transport uncertainty and keep whole-file expected_hash for edits.';

/** Image bytes travel through native image blocks, never through model-authored shell text. */
export const mediaInspectionPolicy =
  'Use images_read for execution-node PNG/JPEG/WebP files and video_frames for timestamped video frames; both return native image blocks even when the Agent is remote. Use crop, detail:original, or max_width for fine detail or size limits.';

export const documentInspectionPolicy =
  'Use documents_read for PDF and DOCX files on the execution node via path or attached artifact_id. Original documents stay on the execution node, not the remote Agent filesystem. Use mode:info for metadata, mode:text with pages/query (continue via next_offset + expected_hash), and mode:pages for PDF figures, layout, or scans.';

export const executionPlanPolicy =
  'Never use plan_update for Q&A or simple one- or two-step tasks. For longer work, only if useful, you may maintain a live task checklist using plan_update (passing the full steps[] list with status pending|in_progress|done|skipped|failed) or your native plan tool so the user can track progress in the right-hand Plan panel.';

export const clarificationWizardPolicy =
  'When requirements have material ambiguity or key design choices that need user selection, call ask_user_questions (1–6 focused questions with concrete options, multi_select when applicable) instead of asking long plain-text questionnaires; never call it in unattended Swarm worker turns.';

export const nextStepsSuggestionPolicy =
  'In normal interactive conversations (never in background Swarm worker turns or compaction/control turns), never suggest next steps without a genuine follow-up. When concrete actions would help, you may optionally append one single-line HTML comment at the very end of your reply: <!-- crossnode:next_steps [{"label":"Short action","prompt":"Exact next prompt"}] --> (omit it when no follow-up is appropriate).';

/** Shared model instruction; runtime permission checks remain authoritative. */
export const contextPolicy =
  replyLanguagePolicy +
  ' ' +
  executionPermissionPolicy +
  ' ' +
  mediaInspectionPolicy +
  ' ' +
  documentInspectionPolicy +
  ' ' +
  executionPlanPolicy +
  ' ' +
  clarificationWizardPolicy +
  ' ' +
  nextStepsSuggestionPolicy +
  ' ' +
  'For webpages, call browser_tabs first and browser_open with url and idempotency_key when no suitable tab exists (pass reuse_tab:false for parallel workers; public_web requires no local service; local dev services use service_id; for ChatGPT/Gemini/Flow/GrokBot, reuse the persistent web-ai-hub login with profile_mode:named and profile_id:web-ai-hub). When a tab hits a Web AI Hub site, read the returned web_ai_recipe (editor, send, stop, response, upload, send_confirmation_required, needs_human_attention) from browser_open, browser_tabs, or browser_snapshot. Standard Web AI / GrokBot delegation workflow: fill the prompt in recipe.editor (and upload workspace files via upload/drop_files if needed), submit via recipe.send or Enter, wait with wait_for(wait_state:stable, stop_selector:recipe.stop, selector:recipe.response), then collect final_text and any auto-saved files from diagnostics.downloads (saved under crossnode-downloads/). Use browser_snapshot for compact ARIA trees and short element refs (e1, e2, ...); Web AI Hub and large pages default to a tighter context budget (pass diff:true, selector, detail:full, or explicit limits only when needed). Use browser_screenshot (automatically applying SoM badges when the task SoM toggle is enabled, unless annotate_refs:false is passed) for visually dense, canvas, or icon-only interfaces. Prefer element ref in browser_action or combine multi-step flows in browser_batch. Safety gates: never attempt to bypass CAPTCHAs, Cloudflare challenges, or login walls; if attention.reason is human_attention_required or send_confirmation_required (e.g. GrokBot high-risk send gate), stop immediately and wait for the owner to complete verification or click Approve/Reject in the browser stage before retrying. Use browser_eval for JS inspection and browser_emulate for viewport/theme switching. Call browser_release when done. ' +
  'Receipts default compact (pass response_detail:full when needed). Use commands_status for progress and commands_output with saved next offsets for new text (end offsets are availability, not consumed positions); use changes_get for diffs, files_read ranges for targeted lines, and changes_apply replacements with whole-file expected_hash.';

export {
  INTERLEAVED_COMMENTARY_POLICY,
  withInterleavedCommentary,
} from './interleaved-commentary.ts';
