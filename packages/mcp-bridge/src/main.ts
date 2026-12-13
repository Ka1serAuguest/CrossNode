import * as fs from 'node:fs/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {toJsonSchemaCompat} from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {CallToolRequestSchema,ListToolsRequestSchema,type Tool} from '@modelcontextprotocol/sdk/types.js';
import {
  toolNames,
  agentToolSchemas,
  publicError,
  CrossnodeError,
  SWARM_MUTATING_TOOL_NAMES,
  HISTORY_MEMORY_MUTATING_TOOL_NAMES,
} from '../../contracts/src/index.ts';
import { BridgeClient } from './client.ts';
import { extractAntigravitySource } from './antigravity-source.ts';
import { toolMcpResult, mediaToolDescriptions } from './content.ts';
import { replyLanguagePolicy } from '../../contracts/src/context-policy.ts';
import {ScopedExtensionTools} from './scoped-extension-tools.ts';
import {extensionToolPrefix} from './extension-tool-catalog.ts';
import {
  BridgeToolDiagnosticError,
  buildToolInputError,
  buildUnknownToolError,
  decorateToolsForClient,
  shouldDecorateAntigravityAlwaysLoad,
} from './tool-diagnostics.ts';
import type {ToolName} from '../../contracts/src/index.ts';

const descriptions: Record<string, string> = {
  ...mediaToolDescriptions,
  team_status:
    "Read this session's task team, supervisor term, job states, and member identities.",
  team_job_evidence:
    'Read operation-status and command-exit metadata for your own job, or (as current supervisor) any job in this team.',
  team_assign:
    'Supervisor only: assign work to an existing member (or yourself) with responsibilities (kind/domain), allocation_reason, current revision/term from team_status, and idempotency_key. Use supersedes_job_id to replace a failed or cancelled job.',
  team_messages:
    'Read shared and addressed team messages using an increasing cursor.',
  team_message:
    'Send a durable message to the team or a member (with live delivery when active; check delivery receipt). Preserve idempotency_key.',
  team_interjections:
    'Read full user interventions addressed to this member (or all team interventions as supervisor).',
  team_interjection_confirm:
    'Confirm, reject, or mark uncertain an intervention addressed to you. Preserve idempotency_key.',
  team_interjection_acknowledge:
    'Supervisor only: acknowledge an intervention or its member report.',
  team_report:
    "Report this member job's result or blocker along with its operation IDs.",
  team_request_review:
    'Supervisor only: request owner review once team work settles. Pass revision, supervisor_term, and idempotency_key.',
  team_cancel_job:
    'Supervisor only: request cancellation of a job in this team. Pass revision, supervisor_term, and idempotency_key.',
  swarm_status:
    'Read the current Swarm metadata, Overview card, member roster states (with a sanitized last_error {code, message} per member), active schedules, wake budget, and active loop-guard edges.',
  swarm_post:
    'Post a message to the Swarm board. Use mentions[] to wake recipients (only Coordinator may use mentions:["all"] or priority:"urgent"; ack/status_update do not wake). Preserve idempotency_key.',
  swarm_read_board:
    'Read Swarm message board history by sequence range or filter (sender, mentions_me) and advance delivered_seq.',
  swarm_inspect_evidence:
    "Paginated read-only inspection of another Swarm member's recorded operations, diffs, command output, recent_reads (transient paths, hashes and line ranges), and sanitized last_error in this Swarm.",
  swarm_models:
    'List available models and reasoning effort options for your own profile, or pass target_name to inspect any managed Swarm member (including cross-vendor workers).',
  swarm_spawn:
    'Spawn Swarm worker(s) (single name, n copies, or tasks[] slices). Omit authorized_slot_id to spawn same-provider helper worker(s) on your own profile; pass authorized_slot_id only for Coordinator cross-vendor slots. Supports read_only/workspace_full; use workspace="worktree" for isolated Git branches from HEAD, or workspace="inherit" for non-Git repos / uncommitted primary edits (with disjoint file ownership or read_only). Preserve idempotency_key.',
  swarm_switch_model:
    'Switch a managed Swarm member (including cross-vendor workers or yourself) to another model and/or reasoning effort (at least one required). Applies immediately when idle/waiting/stopped/failed; when working, queues a deferred switch for the next turn (or pass cancel_active_turn:true to interrupt a working worker and apply immediately). Preserve idempotency_key.',
  swarm_cancel_turn:
    'Interrupt an active or queued turn (or clear a failed/rate-limited state) of a managed Swarm member so it stops and does not re-run the cancelled wake. Preserve idempotency_key.',
  swarm_kill:
    'Terminate an idle, stopped, or failed managed member (does not cascade to helpers). Worktrees with unlanded changes require worktree_action: keep_branch or force_discard. Preserve idempotency_key.',
  swarm_schedule:
    'Create, list, or cancel autonomous Swarm timers/cron wake-ups (action:"create"|"list"|"cancel"). For create, provide prompt, idempotency_key, optional target_name (default "coordinator"; depth-1 workers may only target themselves or "coordinator"), and exactly one of delay_seconds (5..86400), interval_seconds (15..86400), or 5-field cron. Delay accepts cancel_on_message (never, any, or sender name). Repeating jobs accept max_runs, exact_timing (disable jitter), and is_daemon (continue until cancelled unless bounded).',
  swarm_overview_update:
    'Coordinator only: update the Swarm title, goal, structured workstreams, or recorded decisions on the shared Overview card. Preserve idempotency_key.',
  swarm_land_plan:
    'Coordinator only: dry-run multi-branch landing readiness, verification tree freshness, and git merge-tree conflict matrix for the specified member worktrees.',
  swarm_land_execute:
    'Coordinator only: merge the specified member worktrees into an isolated staging integration worktree, verify, and safely land into primary while preserving untracked drafts. Preserve idempotency_key.',
  history_search:
    'Search past conversations, Swarm board discussions, and recorded Swarm decisions across all projects (or filter via project_id, or set all_projects:false for only the current project). Omit query to list recent conversations, pass conversation_id to list/search turns of a specific conversation, or pass a keyword/conversation_id as query. Follow up with history_read.',
  history_read:
    'Read paginated full text of any conversation across projects (pass conversation_id, or doc_id as "conversation:<id>" or a bare conversation id) or a specific historical turn, Swarm post, or Swarm decision (doc_id). Optionally pass project_id to assert project scope. Always verify historical claims against current workspace files.',
  memory_list:
    'List persistent Crossnode memories visible to this session (project, agent profile, and global scopes) with compact summaries.',
  memory_read:
    'Read the full Markdown topic content and revision metadata of a specific persistent Crossnode memory entry by scope_kind and slug.',
  memory_upsert:
    'Create or update a persistent Crossnode memory entry (project, profile, or global scope) automatically with full revision history for undo. Keep summaries concise and preserve idempotency_key.',
  memory_revert:
    'Undo a persistent Crossnode memory entry back to its previous revision (or archive an initial creation) using its revision ledger. Preserve idempotency_key.',
  extensions_list:
    'List skills and MCP tools authorized for this session. Prefer summary:true for lightweight overview (tool_count, tool_names[], file_count without full schemas), and filter via kind ("skill"|"mcp") or extension_id; read a skill with skills_read before using it.',
  skills_read:
    'Read a skill file or resource from an authorized session package (cursors are UTF-16 code units of returned UTF-8/base64 content).',
  skills_install:
    'Install a skill (Skillry URL/skillry:slug, GitHub folder URL, or direct SKILL.md URL) into the local library and assign it to this project. Requires execute permission; preserve idempotency_key. Poll skills_install_status with data.result.id (not outer operation_id); if authentication_required, show the local sign-in URL and recheck.',
  skills_install_status:
    'Check status of a session-owned skill installation; status "installed" returns extension_id for skills_read.',
  skills_install_cancel:
    'Cancel a pending session-owned skill installation (does not uninstall completed skills). Preserve idempotency_key.',
  mcp_call:
    'Call an authorized third-party MCP tool on its execution node. Preserve idempotency_key after an unconfirmed response.',
  visual_capture:
    'Render an allowed public HTTPS origin in an isolated Edge browser, returning PNG frames and computed typography/color samples. Use frame_offsets_ms to capture motion after load or scroll.',
  browser_tabs:
    'List task tabs, public_web availability, registered services, and local_preview origins on the execution node (empty services do not block public URLs or loopback previews).',
  browser_open:
    'Open a browser tab for a public URL, project file:/// URL (auto-served via HTTP preview), or execution-node loopback preview. Pass url and idempotency_key (pass reuse_tab:false for parallel workers; profile_mode:project|ephemeral|named).',
  browser_release:
    'Release your lease on a task browser tab when finished so another agent can use it.',
  browser_snapshot:
    'Inspect the browser page: returns compact ARIA accessibility tree, short element refs (e1, e2, ...), console/page/network error diagnostics, and pending dialog state. Pass diff:true for incremental updates; opt-in events via events_after/event_limit.',
  browser_navigate:
    'Navigate a browser tab to a new URL (requires execute permission and idempotency_key).',
  browser_action:
    'Perform a browser action (click, dblclick, hover, fill, type, select, press, check, uncheck, scroll, drag, upload, drop_files, dialog, wait_for) targeting element ref (e.g. e4 from browser_snapshot), selector, or point {x,y}. Supports hands-free file upload/drop (upload_mode:auto|input|file_chooser|drop|paste) and streaming output settle waits (wait_state:"stable", stable_ms, stop_selector).',
  browser_batch:
    'Execute 1-15 browser actions sequentially in one atomic call (e.g. fill + click + wait_for) and return the final snapshot. Stops on first error by default.',
  browser_eval:
    'Evaluate JavaScript in the browser page (5s default timeout, JSON-serializable result up to 64 KiB).',
  browser_emulate:
    'Change browser viewport preset (desktop/laptop/tablet/mobile), custom width/height, DPR, mobile touch mode, or color_scheme (light/dark/system).',
  browser_screenshot:
    'Capture the browser viewport, full_page, or a single element (ref/selector) as a PNG/JPEG image block (auto-compressed <= 1 MiB) with metadata. Pass annotate_refs:true to overlay Set-of-Mark element ref badges (e1, e2, ...).',
  artifacts_read:
    'Read a granted immutable artifact in bounded base64 byte slices.',
  artifacts_save:
    'Copy a granted attachment artifact (image, video, document, or binary file) directly into a workspace file on the execution node without transferring base64 through model context. Creates parent directories automatically; fails if target exists unless overwrite:true. Preserve idempotency_key.',
  host_conversation_read:
    'Read turns from the parent conversation (for on-demand collaborator calls). Paginate with limit/before_turn_id, look up turn_id, or filter with query.',
  call_result_read:
    'Read the full output and changed-file summary of a completed collaborator Call run in this conversation when its inline summary was truncated.',
  documents_read:
    'Read PDF or DOCX files on the execution node via path (workspace-relative or local absolute) or attached artifact_id. mode:info returns metadata; mode:text returns text/tables with optional pages or query (paginate via next_offset + expected_hash); mode:pages returns up to 3 PDF page images (e.g. pages "1-3" or "5,8").',
  git_status:
    'Read project-scoped Git status, including uncommitted changes. No hooks or fsmonitor commands are run.',
  git_diff:
    'Read project-scoped Git diff. External diff and textconv are disabled. Staged and unstaged are queried separately.',
  rules_read:
    'Read AGENTS.md and CLAUDE.md from project root to the selected file parent.',
  changes_get: 'Read a file-change operation owned by this session.',
  commands_status:
    'Read command status, exit_code, and available output end offsets using the op_... operation_id returned by commands_exec/commands_start (never pass idempotency_key; pass wait_ms up to 300000 ms to long-poll with 0ms wake on exit). Use commands_output with saved offsets to read output; response_detail:full returns full details.',
  commands_output:
    'Read bounded command output with UTF-16 character cursors; supports live output snapshots and truncation.',
  workspace_info:
    'Inspect the execution workspace and node (project_name, workspace_root, checkout, permission_mode, and node_command). Tools act on that node, which may differ from the agent runtime. native_permissions only describes Claude delegation (null does not mean Codex/DSH native tools are disabled).',
  files_list:
    'List files in the workspace (or non-sensitive absolute paths under ask/auto/full_access). Supports recursive glob pattern (e.g. "**/*.tsx"), sort_by:"mtime" (newest first), and include_ignored:true.',
  files_read:
    'Read text files (UTF-8/UTF-16/GB18030) and whole-file hashes concurrently. Pass paths[] (optional shared range) or items:[{path,range?,if_none_match?}] with optional continue_on_error:true. Streams line ranges for files >2 MiB and supports external paths under ask/auto/full_access. Keep whole-file hash for edits.',
  files_stat:
    'Batch stat up to 50 paths on the execution node, returning exists, kind, size, mtime_ms, and sha256 hash (files <=2 MiB when include_hash:true) with per-item errors.',
  files_search:
    'Concurrent text/regex search in workspace (or external paths under ask/auto/full_access). Supports output_mode ("content"|"files_with_matches"|"count"), regex:true, glob (e.g. "*.ts"), context_lines (0-20), case_sensitive:false, include_ignored:true, and next_cursor pagination (reuse identical options). Prefer over rg/grep/Select-String.',
  changes_preview:
    'Preview UTF-8 edits/deletions (up to 30 files) without writing. Each entry takes expected_hash (null to create) plus content, replacements:[{old_text,new_text,replace_all?}], or delete:true. Supports external paths under ask/auto/full_access.',
  changes_apply:
    'Apply UTF-8 edits/deletions (up to 30 files) with expected_hash (null creates files/parents) plus content, replacements:[{old_text,new_text,replace_all?}], or delete:true. External absolute path writes outside the workspace pause for one-time owner approval under ask/auto (direct under full_access). Preserve idempotency_key.',
  changes_restore:
    'Restore a completed changes_apply operation if current file hashes still match. External absolute path writes outside the workspace pause for one-time owner approval under ask/auto (direct under full_access).',
  commands_start:
    'Run an authorized command profile on the execution node. Pass wait_ms (up to 600000 ms for builds/tests) to wait in one call, or wait_ms:0 for background processes then poll commands_status with returned op_... data.id; read output via commands_output.',
  commands_exec:
    'Run a command on the execution node: either pass one-line/multi-statement script (with optional shell:"default"|"pwsh"|"powershell"|"cmd"|"bash"|"sh") OR pass executable + args (mutually exclusive; supports cwd; refused in read_only). Pass wait_ms (up to 300000 ms for long builds/tests) to wait in one call, or wait_ms:0 for background processes (completions piggyback on subsequent tool calls or poll commands_status up to 300000 ms). Preserve idempotency_key.',
  commands_cancel: 'Cancel an owned live command operation.',
  operations_get:
    'Read a compact operation receipt for this session or authorized branch history (response_detail:full for full result; changes_get for diffs; commands_output for logs).',
  operations_lookup:
    "Look up this session's operation by idempotency_key after an unconfirmed response (read-only; never replays).",
  events_list: "Read this session's operation events using an increasing cursor.",
  plan_update:
    'Update the live task plan checklist displayed in the right-hand Plan panel. Always pass the complete steps[] list (each step with title and status: pending|in_progress|done|skipped|failed, at most one in_progress) plus optional explanation.',
  ask_user_questions:
    'Pause the current turn and present 1–6 structured clarification questions to the user in a multi-step wizard (radio/checkbox options + optional custom input). Always pass a unique idempotency_key; never call in unattended Swarm worker turns.',
};

try {
  const filename = process.env.CROSSNODE_BRIDGE_CONFIG;
  if (!filename) throw new Error('CROSSNODE_BRIDGE_CONFIG is required');
  const localGate = process.env.CROSSNODE_GATE_WAIT === '1';
  const client = new BridgeClient(JSON.parse(await fs.readFile(filename, 'utf8')), {localGate});
  const server = new Server(
    { name: 'crossnode-p0', version: '0.0.1' },
    {
      capabilities: { tools: { listChanged: true } },
      instructions:
        replyLanguagePolicy +
        ' Crossnode tools act on the execution node (call workspace_info for project_name, workspace_root, permission_mode, and node_command); use media_read (then native read_file on staged_local_path when provided), images_read, video_frames, and documents_read for execution-node media and documents.',
    },
  );
  const extensions=new ScopedExtensionTools(client,localGate);
  const definitions:Tool[]=[];
  for (const name of toolNames) {
    if (['agent_native_approval', 'agent_user_input', 'agent_user_input_cancel'].includes(name)) continue; // Runtime control channels, never model tools.
    const readOnly = !([
            'changes_apply',
            'changes_restore',
            'artifacts_save',
            'commands_start',
            'commands_exec',
            'commands_cancel',
            'browser_release',
            'browser_action',
            'browser_batch',
            'browser_eval',
            'browser_emulate',
            'browser_open',
            'browser_navigate',
            'mcp_call',
            'skills_install',
            'skills_install_cancel',
            'team_assign',
            'team_message',
            'team_interjection_confirm',
            'team_interjection_acknowledge',
            'team_report',
            'team_request_review',
            'team_cancel_job',
            ...SWARM_MUTATING_TOOL_NAMES,
            ...HISTORY_MEMORY_MUTATING_TOOL_NAMES,
          ] as readonly string[]).includes(name);
    definitions.push({name,
        description: descriptions[name],
        // The model-facing contract is explicit. The Host retains optional fields
        // for legacy Owner/internal callers and returns recovery for older Agents.
        inputSchema: toJsonSchemaCompat(agentToolSchemas[name],{strictUnions:true,pipeStrategy:'input'}) as Tool['inputSchema'],
        annotations: {
          readOnlyHint: readOnly,
          ...(readOnly ? { destructiveHint: false, idempotentHint: true } : {}),
          openWorldHint: name.startsWith('commands_') || name.startsWith('browser_') ||
            name === 'visual_capture' || name === 'mcp_call' || name === 'skills_install',
        },
      });
  }
  const definitionsByName = new Map<string, Tool>(definitions.map((tool) => [tool.name, tool]));
  const antigravityAlwaysLoad = shouldDecorateAntigravityAlwaysLoad(process.env);
  const formatTools = (tools: readonly Tool[]) =>
    decorateToolsForClient(tools, { antigravityAlwaysLoad });

  server.setRequestHandler(ListToolsRequestSchema,async(_request,extra)=>{
    try{
      const discovered=await extensions.discover(extra.signal);
      if(localGate&&discovered.active!==true){
        // On Antigravity managed path, never advertise parked or prior-turn tools
        // with alwaysLoad; wait for the active turn's list_changed refresh.
        if(antigravityAlwaysLoad){
          return {tools:[]};
        }
        const allowed=discovered.allowedBuiltinTools?new Set(discovered.allowedBuiltinTools):null;
        const builtins=allowed?definitions.filter(tool=>allowed.has(tool.name)):definitions;
        return {tools:formatTools([...builtins,...discovered.tools])};
      }
      if(discovered.allowedBuiltinTools!==undefined){
        const allowed=new Set(discovered.allowedBuiltinTools);
        const builtins=definitions.filter(tool=>allowed.has(tool.name));
        return {tools:formatTools([...builtins,...discovered.tools])};
      }
      if(discovered.unscopedBuiltinTools===true){
        return {tools:formatTools([...definitions,...discovered.tools])};
      }
      // Missing or invalid scope on the Antigravity managed path must fail closed
      // rather than advertising the full unscoped built-in catalog as eager.
      if(antigravityAlwaysLoad){
        throw new CrossnodeError('TOOL_CATALOG_UNAVAILABLE','Authorized tool scope is unavailable; retry tools/list.');
      }
      return {tools:formatTools([...definitions,...discovered.tools])};
    }catch(error){
      if(error instanceof CrossnodeError&&error.code==='TOOL_CATALOG_UNAVAILABLE')throw error;
      // Never reuse a stale cached scope in localGate mode (active turn may have changed).
      if(localGate){
        throw new CrossnodeError('TOOL_CATALOG_UNAVAILABLE','Authorized tool catalog is temporarily unavailable; retry tools/list.');
      }
      // Immutable one-shot bridge: reuse only a proven scoped builtin list from workspace_info,
      // or legacy non-Antigravity p0-host where workspace_info succeeded without tool_scope.
      const scope=extensions.currentAuthorizedScope();
      if(scope.status==='scoped'){
        const builtins=definitions.filter(tool=>scope.names.has(tool.name)).map(tool=>tool.name==='mcp_call'?{...tool,description:tool.description+
          ' Exact extension definitions are temporarily unavailable; use extensions_list to read the current authorized catalog.'}:tool);
        return {tools:formatTools(builtins)};
      }
      if(!antigravityAlwaysLoad&&extensions.isLegacyOneShotWorkspaceReady()){
        const builtins=definitions.map(tool=>tool.name==='mcp_call'?{...tool,description:tool.description+
          ' Exact extension definitions are temporarily unavailable; use extensions_list to read the current authorized catalog.'}:tool);
        return {tools:builtins};
      }
      throw new CrossnodeError('TOOL_CATALOG_UNAVAILABLE','Authorized tool catalog is temporarily unavailable; retry tools/list.');
    }
  });
  server.setRequestHandler(CallToolRequestSchema,async(request,extra)=>{
        const requestedName=request.params.name;
        const alias=requestedName.startsWith(extensionToolPrefix);
        const name=(alias?'mcp_call':requestedName) as ToolName;
        // MCP clients that request progress can renew their idle window without
        // mistaking a Windows-channel outage for a tool failure. This reports
        // elapsed waiting, never a fabricated percentage of task completion.
        const progressToken = extra._meta?.progressToken;
        const waitingSince = Date.now();
        const progress = localGate && progressToken !== undefined ? setInterval(() => {
          void extra.sendNotification({method:'notifications/progress',params:{progressToken,
            progress: Math.floor((Date.now() - waitingSince) / 1000), message:'Waiting for the original tool request'}}).catch(() => {});
        }, 10000) : undefined;
        try {
          const args=request.params.arguments??{};
          const source=extractAntigravitySource(extra._meta??(request.params as {_meta?:unknown})._meta);
          if(alias){
            const result=await extensions.call(requestedName,args,extra.signal,source);
            return toolMcpResult(name, result);
          }
          const definition=definitionsByName.get(name);
          if(!definition){
            const live=await extensions.verifyActiveScope(extra.signal);
            const candidates=live.scope.status==='scoped'
              ? [...live.scope.names,...live.extensionNames]
              : live.scope.status==='unscoped'
                ? [...definitionsByName.keys(),...live.extensionNames]
                : [];
            throw buildUnknownToolError(requestedName,candidates);
          }
          const parsed=agentToolSchemas[name].safeParse(args);
          if(!parsed.success){
            // Synchronously verify current active gate scope before returning
            // any field/schema diagnostics or tool suggestions.
            const live=await extensions.verifyActiveScope(extra.signal);
            if(live.scope.status==='scoped'){
              if(!live.scope.names.has(name)){
                throw buildUnknownToolError(requestedName,[...live.scope.names,...live.extensionNames]);
              }
              throw buildToolInputError(name,parsed.error,definition.inputSchema,args);
            }
            if(live.scope.status==='unscoped'){
              throw buildToolInputError(name,parsed.error,definition.inputSchema,args);
            }
            throw parsed.error;
          }
          const result=await client.call(name,parsed.data,{signal:extra.signal,...(source?{source}:{})});
          return toolMcpResult(name, result);
        } catch (error) {
          const payload = error instanceof BridgeToolDiagnosticError ? error.payload : publicError(error);
          return {
            content: [
              { type: 'text' as const, text: JSON.stringify({ error: payload }) },
            ],
            isError: true,
          };
        } finally { clearInterval(progress); }
  });
  server.onclose=()=>extensions.close();
  extensions.watch(process.env.CROSSNODE_TOOL_CATALOG_SIGNAL,()=>{void server.sendToolListChanged().catch(()=>{});});
  await server.connect(new StdioServerTransport());
} catch (error) {
  console.error(JSON.stringify(publicError(error)));
  process.exitCode = 1;
}
