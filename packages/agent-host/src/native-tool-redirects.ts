/**
 * Unified Crossnode Smart Tool Redirection map.
 *
 * When any agent (Claude Code, Antigravity, Codex, MiniMax, DSH, Grok, ZCode) invokes a disabled
 * native tool — or hallucinates another provider's native tool name (e.g. Read/Edit/Bash/apply_patch)
 * — the runtime guard returns a precise, actionable pointer to the equivalent Crossnode MCP tool
 * instead of a generic blind denial. Security & execution-node boundaries remain unchanged.
 *
 * Names are matched case-insensitively with every non-alphanumeric character removed, so
 * `MultiEdit`, `multi_edit`, `multi-edit` and `Multi Edit` all resolve to the same entry.
 */

export interface NativeToolRedirect {
  readonly mcpTools: readonly string[];
  readonly guidance: string;
}

type RedirectEntry = readonly [aliases: readonly string[], redirect: NativeToolRedirect];

const READ_GUIDANCE =
  'Read execution-node files with `files_read` (line ranges via `range.start_line`/`end_line`, `range.line_numbers:true` for numbered output). Use `images_read` for images and `documents_read` for PDF/DOCX; for video/audio, call `media_read` first to stage a host-authorized file, then read the returned path.';
const EDIT_GUIDANCE =
  'Edit files with `changes_apply` using `replacements:[{old_text,new_text,replace_all?}]` plus the whole-file `expected_hash` from `files_read`/`files_stat`. One call can edit up to 30 files atomically.';
const WRITE_GUIDANCE =
  'Create or overwrite files with `changes_apply` using `content` and `expected_hash` (null creates the file and its parent directories; otherwise the sha256 from `files_read`/`files_stat`).';
const SHELL_GUIDANCE =
  'Run commands on the execution node with `commands_exec` (`wait_ms` up to 30000 for short runs; for longer jobs poll `commands_status(wait_ms:30000)` and read new text with `commands_output`).';
const SWARM_GUIDANCE =
  'Coordinate parallel or cross-model work on the shared Swarm board via `swarm_models` and `swarm_spawn` (or `swarm_post` when working inside an active Swarm).';

const REDIRECT_ENTRIES: readonly RedirectEntry[] = [
  // File read / inspect
  [['read', 'read_file', 'view_file', 'view', 'cat', 'read_many_files', 'open_file'], { mcpTools: ['files_read'], guidance: READ_GUIDANCE }],
  [['notebookread', 'read_notebook'], { mcpTools: ['files_read'], guidance: 'Read notebooks as JSON text with `files_read`; edit cells with `changes_apply` replacements.' }],
  [['view_file_outline', 'view_code_item', 'document_symbols', 'workspace_symbols'], { mcpTools: ['files_search', 'files_read'], guidance: 'Locate symbols with `files_search` (`regex:true`, `glob`) and inspect them with `files_read` line ranges.' }],
  [['stat', 'file_info', 'get_file_info'], { mcpTools: ['files_stat'], guidance: 'Check file existence, size and sha256 with `files_stat` (cheaper than a full read when you only need the hash for `changes_apply`).' }],
  [['view_image', 'read_image', 'image_view', 'screenshot_view'], { mcpTools: ['images_read'], guidance: 'Inspect execution-node PNG/JPEG/WebP files with `images_read` (use `crop` or `detail:"original"` for fine detail).' }],
  [['read_pdf', 'read_document', 'read_docx', 'pdf'], { mcpTools: ['documents_read'], guidance: 'Read PDF/DOCX files with `documents_read` (`mode:"text"` with `pages`/`query`, `mode:"pages"` for layout or scans).' }],
  [['view_video', 'read_video', 'video_frames'], { mcpTools: ['media_read', 'video_frames'], guidance: 'Inspect execution-node video/audio via `media_read` (stages full media for native multimodal inspection or returns overview frames + stream metadata) or sample specific timestamps with `video_frames`.' }],

  // File write / edit / delete
  [['write', 'write_file', 'write_to_file', 'create_file', 'save_file'], { mcpTools: ['changes_apply'], guidance: WRITE_GUIDANCE }],
  [['edit', 'edit_file', 'str_replace', 'str_replace_editor', 'str_replace_based_edit_tool', 'replace', 'replace_in_file', 'replace_file_content', 'search_replace'], { mcpTools: ['changes_apply'], guidance: EDIT_GUIDANCE }],
  [['multi_edit', 'multi_replace_file_content', 'batch_edit'], { mcpTools: ['changes_apply'], guidance: EDIT_GUIDANCE }],
  [['apply_patch', 'patch', 'apply_diff'], { mcpTools: ['changes_apply'], guidance: 'Crossnode has no patch tool: express each hunk as `replacements:[{old_text,new_text}]` in `changes_apply` with the file `expected_hash`.' }],
  [['notebookedit', 'edit_notebook'], { mcpTools: ['changes_apply'], guidance: 'Edit notebook JSON with `changes_apply` replacements + `expected_hash`.' }],
  [['delete', 'delete_file', 'remove_file', 'rm'], { mcpTools: ['changes_apply'], guidance: 'Delete files atomically with `changes_apply` using `{path, expected_hash, delete:true}`.' }],

  // Search / list
  [['ls', 'list_dir', 'list_files', 'find_by_name', 'glob', 'find_files'], { mcpTools: ['files_list'], guidance: 'List or glob execution-node files with `files_list` (`path`, `pattern:"**/*.ts"`, `include_ignored`).' }],
  [['grep', 'grep_search', 'search', 'search_files', 'ripgrep', 'rg', 'find_in_files'], { mcpTools: ['files_search'], guidance: 'Search code on the execution node with `files_search` (`regex:true`, `glob`, `context_lines` 0-5, `case_sensitive:false`, `cursor`).' }],

  // Shell / command execution
  [['bash', 'run_command', 'shell', 'execute_command', 'exec_command', 'terminal', 'command_status', 'send_command_input'], { mcpTools: ['commands_exec'], guidance: SHELL_GUIDANCE }],
  [['manage_task', 'bash_output', 'kill_shell'], { mcpTools: ['commands_status', 'commands_output', 'commands_cancel'], guidance: 'Inspect or cancel running execution-node commands via `commands_status`, `commands_output`, or `commands_cancel`.' }],

  // Multi-agent / Swarm / Worktree
  [['swarm', 'team_create', 'team_delete', 'send_message'], { mcpTools: ['swarm_models', 'swarm_spawn', 'swarm_post'], guidance: SWARM_GUIDANCE }],
  [['enter_worktree', 'create_worktree'], { mcpTools: ['swarm_spawn'], guidance: 'For isolated Git worktree execution, delegate via Crossnode MCP `swarm_spawn(workspace:"worktree")`.' }],
  [['exit_worktree'], { mcpTools: ['swarm_land_plan', 'swarm_land_execute'], guidance: 'Plan and merge isolated worktrees via Crossnode MCP `swarm_land_plan` and `swarm_land_execute`.' }],
  [['workflow', 'run_workflow'], { mcpTools: ['swarm_spawn', 'swarm_overview_update'], guidance: 'Orchestrate multi-track parallel work via Crossnode MCP `swarm_overview_update` + `swarm_spawn`.' }],
  [['agent', 'task', 'subagent', 'spawn_agent', 'invoke_subagent', 'define_subagent', 'manage_subagents'], { mcpTools: ['swarm_spawn', 'swarm_models', 'swarm_status', 'swarm_kill'], guidance: SWARM_GUIDANCE }],
  [['call_mcp_tool', 'list_resources', 'read_resource'], { mcpTools: ['extensions_list', 'mcp_call'], guidance: 'Discover configured extensions with `extensions_list` and invoke MCP tools via Crossnode MCP `mcp_call`.' }],

  [['ask_question', 'ask_user_question', 'request_user_input'], { mcpTools: ['ask_user_questions'], guidance: 'Open the clarification wizard with questions and choices. Unattended workers report blockers via swarm_post.' }],
  [['schedule', 'cron_create', 'cron_list', 'cron_delete'], { mcpTools: ['swarm_schedule'], guidance: 'In a Swarm use action create, list or cancel. To create pass idempotency_key, prompt, and one of delay_seconds, interval_seconds or cron.' }],
  [['todo_write', 'update_steps', 'update_focus', 'update_plan', 'write_todos'], { mcpTools: ['plan_update'], guidance: 'Publish the complete current plan and mark the active item in_progress.' }],
  // Web / Browser
  [['browser_open', 'browser_navigate', 'open_browser_url'], { mcpTools: ['browser_open'], guidance: 'Open the URL on the task browser.' }],
  [['browser_snapshot', 'browser_get_dom', 'browser_read'], { mcpTools: ['browser_snapshot'], guidance: 'Inspect the page and use the returned element refs.' }],
  [['browser_screenshot', 'browser_take_screenshot'], { mcpTools: ['browser_screenshot'], guidance: 'Capture the task browser page.' }],
  [['browser_click', 'browser_type', 'browser_fill', 'browser_scroll', 'browser_press_key', 'browser_action', 'browser_upload_file', 'browser_wait_for'], { mcpTools: ['browser_action'], guidance: 'Use the matching action with a browser_snapshot ref or selector.' }],
  [['browser_list_tabs', 'browser_tabs'], { mcpTools: ['browser_tabs'], guidance: 'List task browser tabs before opening another.' }],
  [['browser_evaluate', 'browser_eval'], { mcpTools: ['browser_eval'], guidance: 'Inspect the active page using the task browser.' }],
  [['web_fetch', 'fetch_url', 'read_url_content'], { mcpTools: ['browser_open', 'browser_snapshot'], guidance: 'Inspect web pages via Crossnode MCP `browser_open` + `browser_snapshot`.' }],
  [['web_search', 'search_web'], { mcpTools: ['browser_open', 'browser_snapshot'], guidance: 'Browse web pages via Crossnode MCP `browser_open` + `browser_snapshot` (or enable native web_search in your agent profile).' }],

  // Memory / History
  [['memory', 'memory_write', 'remember'], { mcpTools: ['memory_list', 'memory_read', 'memory_upsert'], guidance: 'Use Crossnode persistent memory: `memory_list`, `memory_read`, and `memory_upsert` (when memory writes are allowed for this turn).' }],
];

/** Case-insensitive key with every separator removed (`MultiEdit` === `multi_edit`). */
export function normalizeNativeToolKey(toolName: string): string {
  return toolName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** The key shape older generated hook scripts compute (lowercase, spaces/dashes → `_`). */
function legacyHookKey(toolName: string): string {
  return toolName.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

const REDIRECT_MAP: ReadonlyMap<string, NativeToolRedirect> = (() => {
  const map = new Map<string, NativeToolRedirect>();
  for (const [aliases, redirect] of REDIRECT_ENTRIES) {
    for (const alias of aliases) {
      const key = normalizeNativeToolKey(alias);
      if (!map.has(key)) map.set(key, redirect);
    }
  }
  return map;
})();

export function lookupNativeToolRedirect(toolName: string): NativeToolRedirect | null {
  if (!toolName || typeof toolName !== 'string') return null;
  // MCP-qualified names (mcp__server__tool) are never native tools.
  if (toolName.startsWith('mcp__')) return null;
  return REDIRECT_MAP.get(normalizeNativeToolKey(toolName)) ?? null;
}

function describeRedirect(redirect: NativeToolRedirect): string {
  return redirect.mcpTools.length
    ? `Use ${redirect.mcpTools.map((tool) => '`' + tool + '`').join(' / ')}: ${redirect.guidance}`
    : redirect.guidance;
}

export function formatNativeToolRedirectMessage(
  toolName: string,
  fallback = 'Native local tools are disabled in Crossnode; use Crossnode MCP tools instead.',
): string {
  const redirect = lookupNativeToolRedirect(toolName);
  if (!redirect) return fallback;
  return `Native tool "${toolName}" is handled by Crossnode MCP instead. ${describeRedirect(redirect)}`;
}

/**
 * Compact JSON-serializable map for embedding inside generated standalone hook scripts (AGY / DSH).
 * Every alias is emitted both in the normalized form and in the legacy `lower_snake` form those
 * scripts compute, so `MultiEdit`, `multi_edit` and `apply_patch` all resolve inside the hook.
 */
export function buildEmbeddedRedirectReasonMap(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [aliases, redirect] of REDIRECT_ENTRIES) {
    const reason = (alias: string) =>
      `Native tool "${alias}" is routed through Crossnode MCP. ${describeRedirect(redirect)}`;
    for (const alias of aliases) {
      for (const key of new Set([normalizeNativeToolKey(alias), legacyHookKey(alias)])) {
        if (!(key in out)) out[key] = reason(alias);
      }
    }
  }
  return out;
}

/**
 * A compact native → Crossnode cheat sheet for Claude Code when its own file/shell tools are
 * unavailable (restricted remote-node mode, or worktree-jailed Swarm writes).
 */
export function claudeCrossnodeToolCheatSheet(mode: 'restricted' | 'worktree_jailed'): string {
  const lines = [
    'Crossnode tool map (native → Crossnode MCP on the execution node):',
    mode === 'restricted'
      ? '- Native file and shell tools are not available for this project; use these instead.'
      : '- Native Edit/Write/NotebookEdit/Bash are disabled in this isolated worktree; write files and run commands through these tools.',
    '- Read → files_read (range.start_line/end_line, range.line_numbers:true; keep the returned whole-file hash). Images → images_read; PDF/DOCX → documents_read; video → video_frames.',
    '- Edit/MultiEdit → changes_apply replacements:[{old_text,new_text,replace_all?}] + expected_hash (from files_read or the cheaper files_stat); up to 30 files atomically.',
    '- Write → changes_apply {path, content, expected_hash:null to create | current sha256}; delete → {path, expected_hash, delete:true}.',
    '- Glob/LS → files_list(path, pattern:"**/*.ts", include_ignored).',
    '- Grep → files_search (regex:true, glob, context_lines 0-5, case_sensitive:false, cursor).',
    '- Bash → commands_exec (wait_ms ≤ 30000); longer runs: commands_status(wait_ms:30000) + commands_output; stop: commands_cancel. No interactive stdin.',
    '- Parallel/cross-model work → swarm_models + swarm_spawn; skills → extensions_list + skills_read.',
  ];
  return lines.join('\n');
}
