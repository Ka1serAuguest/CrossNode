import { createTwoFilesPatch, parsePatch } from 'diff';
// Operation rows read in English regardless of the app language; see `opT`.
import { opT as tr, inLocale, useLocale } from './lib-i18n.ts';
import {
  claudeInlineToolImage,
  mediaTimestamp,
  mediaToolMetadata,
  imageToolPreviews,
  toolReceiptImages,
  toolReceiptMedia,
  type StepImage,
  type StepMedia,
} from './lib-media-tools.ts';
import { browserToolFailure, parseToolResultJson } from './lib-browser-tool-error.ts';
import { errorPresentation, toolFailurePresentation, type FailurePresentation } from './lib-failure-presentation.ts';
/**
 * Turn a session's stored events into the steps shown above a reply: tool calls (read,
 * search, change, command, browser, other), thinking summaries, declined native actions and
 * errors. Shapes follow events recorded by the Crossnode runners:
 *  - Claude: assistant `tool_use` / `thinking` blocks, user `tool_result` blocks (paired by id).
 *  - Codex: `item/tool/call` and `crossnode/toolResult` (older records put results first), `reasoning`
 *    items, and native approval requests, decisions and execution results.
 *  - DSH: tool-like blocks inside `assistant/message`; nothing else is assumed.
 * Unknown events are ignored, never guessed at.
 */

export type StepKind =
  'read' | 'search' | 'change' | 'command' | 'browser' | 'tool' | 'thinking' | 'declined' | 'error';
export type StepStatus =
  | 'ok'
  | 'failed'
  | 'waiting'
  | 'incomplete'
  | 'running'
  | 'declined';

export type Step = {
  id: string;
  kind: StepKind;
  /** Short verb, e.g. "读取", "写入", "运行命令". */
  verb: string;
  action?:
    'command_status' | 'command_output' | 'changes_get' | 'changes_preview' | 'changes_apply' | 'native_edit' | 'command_start';
  /** What the step acted on: paths, a command profile, a URL, a query. */
  target: string;
  status: StepStatus;
  /** Files touched (for read / change counts). */
  files: string[];
  /** Current-file thumbnail references for explicit image reads; no embedded image data. */
  images?: StepImage[];
  /** Immutable streaming artifact reference for `media_read` (video/audio/PDF/image); zero base64. */
  media?: StepMedia;
  detail?: string;
  /** Native thinking block that preceded the visible text of this assistant message. */
  beforeMessageId?: string;
  /** Display classification only; status and execution evidence remain unchanged. */
  failure?: FailurePresentation;
  input?: unknown;
  result?: unknown;
  /** The launch receipt, retained when a later operation result replaces it. */
  initialResult?: unknown;
  /** Process output of a command step (stdout, then stderr). */
  output?: string;
  /** Original operation ID, when the tool result names one. */
  operationId?: string;
  /** Provider-normalized tool name, used to join host receipts to native calls. */
  toolName?: string;
  /** Line counts only present on completed writes with a real diff. */
  stats?: { additions: number; deletions: number; files: number; binary?: boolean };
};

export type StepEvent = { sequence: number; kind: string; payload: unknown };

/** Event sequence that created each step; lets a reply split its steps at recorded input points. */
export const stepSequence = new WeakMap<Step, number>();

type Rec = Record<string, any>;
const isRec = (value: unknown): value is Rec =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' ? value : '');

const MAX_NATIVE_OUTPUT = 64 * 1024;
const TRUNCATED_PREFIX = '…[truncated]\n';

function boundNativeOutput(text: string): string {
  if (text.length <= MAX_NATIVE_OUTPUT) return text;
  return TRUNCATED_PREFIX + text.slice(-(MAX_NATIVE_OUTPUT - TRUNCATED_PREFIX.length));
}

function appendNativeOutput(current: string | undefined, delta: string): string {
  const base = current ?? '';
  if (!delta) return base;
  return boundNativeOutput(base + delta);
}

function sanitizeMcpPayload(value: unknown): unknown {
  if (typeof value === 'string')
    return value.replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\r\n]+/gi, '[image omitted]');
  if (Array.isArray(value)) return value.map(sanitizeMcpPayload);
  if (!isRec(value)) return value;
  const image = ['image', 'inputImage', 'output_image'].includes(str(value.type));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) =>
        !['image_base64', 'base64', 'b64_json', 'imageUrl', 'image_url'].includes(key) &&
        !(image && key === 'data'),
      )
      .map(([key, item]) => [key, sanitizeMcpPayload(item)]),
  );
}

function diffTextStats(diff: string, kindType = ''): { additions: number; deletions: number } | null {
  if (!diff.trim()) return null;
  const normalized = diff.replace(/\r\n?/g, '\n');
  try {
    let additions = 0;
    let deletions = 0;
    let hasHunks = false;
    for (const patch of parsePatch(normalized))
      for (const hunk of patch.hunks) {
        hasHunks = true;
        for (const line of hunk.lines) {
          if (line.startsWith('+')) additions++;
          else if (line.startsWith('-')) deletions++;
        }
      }
    if (hasHunks) return { additions, deletions };
  } catch {
    // Fall back to line-based counting below.
  }
  const rawLines = normalized.replace(/\n$/, '').split('\n');
  const body = rawLines.filter((line) =>
    !line.startsWith('diff --git ') && !line.startsWith('index ') &&
    !line.startsWith('--- ') && !line.startsWith('+++ ') && !line.startsWith('\\'),
  );
  if (body.length > 0 && body.every((line) => line === '' || /^[ +\-]/.test(line))) {
    let additions = 0;
    let deletions = 0;
    for (const line of body) {
      if (line.startsWith('+')) additions++;
      else if (line.startsWith('-')) deletions++;
    }
    if (additions || deletions) return { additions, deletions };
  }
  if (kindType === 'add') return { additions: rawLines.length, deletions: 0 };
  if (kindType === 'delete') return { additions: 0, deletions: rawLines.length };
  return null;
}

function formatCompact(value: number): string {
  if (value < 10000) return String(value);
  return (value / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
}

const FAILED = new Set(['failed', 'rejected', 'denied', 'cancelled', 'expired', 'error']);
const UNSURE = new Set(['unknown', 'partial']);
const PENDING = new Set(['running', 'queued', 'accepted', 'awaiting_approval']);
const TERMINAL = new Set(['succeeded', ...FAILED, ...UNSURE]);

function operationData(result: unknown): Rec | undefined {
  if (typeof result === 'string') {
    try { result = parseToolResultJson(result); } catch { return; }
  }
  if (!isRec(result)) return;
  return isRec(result.data) ? result.data : result;
}

function staleRunningResult(current: unknown, incoming: unknown) {
  const before = operationData(current), next = operationData(incoming);
  if (!before || !next) return false;
  const beforeId = str(before.operation_id) || str(before.id);
  const nextId = str(next.operation_id) || str(next.id);
  return !!beforeId && beforeId === nextId && TERMINAL.has(str(before.status)) && PENDING.has(str(next.status));
}

function hasOperationOutput(result: unknown) {
  const data = operationData(result);
  const run = isRec(data?.result) ? data.result : data;
  return typeof run?.stdout === 'string' || typeof run?.stderr === 'string';
}

type Shape = {
  kind: StepKind;
  verb: string;
  target: string;
  files: string[];
  action?: Step['action'];
};

/**
 * Grok wraps an MCP call as `rawInput: { variant: 'MCPTool', tool_name: 'crossnode__files_read', ... }`
 * (its own tool is the generic `use_tool`). Returns the real tool and its arguments, or null.
 */
function grokMcpCall(raw: unknown): { name: string; input: unknown } | null {
  if (!isRec(raw) || !str(raw.tool_name) || (raw.variant !== undefined && raw.variant !== 'MCPTool')) return null;
  const { variant: _variant, tool_name, ...rest } = raw;
  return {
    name: str(tool_name).replace(/^crossnode__/, ''),
    input: raw.tool_input ?? raw.arguments ?? raw.args ?? raw.input ?? rest,
  };
}

/** Classify a Crossnode tool call by name and pull out the thing it acted on. */
export function describeTool(rawName: string, input: unknown): Shape {
  const name = rawName.replace(/^mcp__crossnode__/, '').replace(/^crossnode_/, '');
  const a: Rec = isRec(input) ? input : {};
  const paths: string[] = Array.isArray(a.paths)
    ? a.paths.filter((p: unknown): p is string => typeof p === 'string')
    : Array.isArray(a.items)
      ? a.items.map((item: unknown) => (isRec(item) ? str(item.path) : '')).filter(Boolean)
      : [];
  const changed: string[] = Array.isArray(a.files)
    ? a.files.map((f: unknown) => (isRec(f) ? str(f.path) : str(f))).filter(Boolean)
    : [];
  const join = (list: string[]) => list.join(', ');
  switch (name) {
    case 'update_focus':
    case 'Run update_focus':
      return { kind: 'tool', verb: tr('当前重点', 'Focus'), target: str(a.focus ?? a.title ?? a.description ?? a.task), files: [] };
    case 'update_steps':
    case 'Run update_steps': {
      const steps = Array.isArray(a.steps) ? a.steps : [];
      const current = steps.find(step => isRec(step) && step.status === 'in_progress');
      return { kind: 'tool', verb: tr('更新计划', 'Update plan'),
        target: current ? str(current.title ?? current.text ?? current.description) : String(steps.length), files: [] };
    }
    case 'Read':
      return { kind: 'read', verb: tr('读取', 'Read'), target: str(a.file_path), files: str(a.file_path) ? [str(a.file_path)] : [] };
    case 'files_read':
      return { kind: 'read', verb: tr('读取', 'Read'), target: join(paths), files: paths };
    case 'files_stat':
      return { kind: 'read', verb: tr('检查元数据', 'Stat files'), target: join(paths), files: paths };
    case 'documents_read': {
      const file = str(a.path);
      return { kind: 'read', verb: tr('读取文档', 'Read document'),
        target: [file || str(a.artifact_id), str(a.pages)].filter(Boolean).join(' · '), files: file ? [file] : [] };
    }
    case 'images_read':
      return { kind: 'read', verb: tr('查看图片', 'View images'), target: join(paths), files: paths };
    case 'media_read': {
      const file = str(a.path);
      return {
        kind: 'read',
        verb: tr('读取媒体', 'Read media'),
        target: file || str(a.artifact_id),
        files: file ? [file] : [],
      };
    }
    case 'video_frames': {
      const times = Array.isArray(a.timestamps_ms)
        ? a.timestamps_ms.filter((value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0).map(mediaTimestamp)
        : [];
      const file = str(a.path);
      return { kind: 'read', verb: tr('提取视频帧', 'Extract video frames'),
        target: [file, times.join(', ')].filter(Boolean).join(' · '), files: file ? [file] : [] };
    }
    case 'files_list':
    case 'LS':
      return {
        kind: 'read',
        verb: tr('列出目录', 'List directory'),
        target: str(a.path) || tr('项目根目录', 'project root'),
        files: [],
      };
    case 'Glob':
      return {
        kind: 'search',
        verb: tr('查找文件', 'Find files'),
        target: [str(a.pattern), str(a.path)].filter(Boolean).join(' · '),
        files: [],
      };
    case 'rules_read':
      return {
        kind: 'read',
        verb: tr('读取规则', 'Read rules'),
        target: str(a.path) || tr('项目规则', 'project rules'),
        files: [],
      };
    case 'skills_read':
      return {
        kind: 'read',
        verb: tr('读取技能', 'Read skill'),
        target: str(a.extension_id),
        files: [],
      };
    case 'skills_install':
      return { kind: 'tool', verb: tr('安装技能', 'Install skill'), target: str(a.source), files: [] };
    case 'skills_install_status':
      return { kind: 'read', verb: tr('检查技能安装', 'Check skill installation'), target: str(a.install_id), files: [] };
    case 'skills_install_cancel':
      return { kind: 'tool', verb: tr('取消技能安装', 'Cancel skill installation'), target: str(a.install_id), files: [] };
    case 'artifacts_read':
      return {
        kind: 'read',
        verb: tr('读取产物', 'Read artifact'),
        target: str(a.artifact_id),
        files: [],
      };
    case 'artifacts_save':
      return {
        kind: 'change',
        verb: tr('保存附件', 'Save attachment'),
        target: str(a.path) || str(a.artifact_id),
        files: a.path ? [str(a.path)] : [],
      };
    case 'files_search':
    case 'Grep':
      return { kind: 'search', verb: tr('搜索', 'Search'), target: [str(a.query) || str(a.pattern), str(a.path) || str(a.glob)].filter(Boolean).join(' · '), files: [] };
    case 'git_status':
      return { kind: 'search', verb: tr('Git 状态', 'Git status'), target: '', files: [] };
    case 'git_diff':
      return {
        kind: 'search',
        verb: tr('Git 差异', 'Git diff'),
        target: str(a.path),
        files: [],
      };
    case 'changes_preview':
      return {
        kind: 'change',
        verb: tr('预览改动', 'Preview changes'),
        action: 'changes_preview',
        target: join(changed),
        files: changed,
      };
    case 'changes_apply':
      return {
        kind: 'change',
        verb: tr('写入', 'Write'),
        action: 'changes_apply',
        target: join(changed),
        files: changed,
      };
    case 'changes_restore':
      return {
        kind: 'change',
        verb: tr('恢复', 'Restore'),
        target: str(a.operation_id),
        files: [],
      };
    case 'changes_get':
      return {
        kind: 'change',
        verb: tr('查看改动', 'View changes'),
        action: 'changes_get',
        target: str(a.operation_id),
        files: [],
      };
    case 'Edit':
    case 'MultiEdit':
    case 'Write': {
      const path = str(a.file_path) || str(a.path);
      return {
        kind: 'change',
        verb: name === 'Write' ? tr('写入', 'Write') : tr('编辑', 'Edit'),
        action: 'native_edit',
        target: path,
        files: path ? [path] : [],
      };
    }
    case 'Bash':
    case 'PowerShell':
      return {
        kind: 'command',
        verb: tr('运行命令', 'Run command'),
        action: 'command_start',
        target: str(a.command),
        files: [],
      };
    case 'commands_exec':
    case 'commands_start':
      return {
        kind: 'command',
        verb: tr('运行命令', 'Run command'),
        action: 'command_start',
        target:
          str(a.script) ||
          [str(a.profile_id) || str(a.executable), ...(Array.isArray(a.args) ? a.args.map(String) : [])]
            .filter(Boolean)
            .join(' '),
        files: [],
      };
    case 'commands_status':
      return {
        kind: 'command',
        verb: tr('命令状态', 'Command status'),
        action: 'command_status',
        target: str(a.operation_id),
        files: [],
      };
    case 'commands_output':
      return {
        kind: 'command',
        verb: tr('命令输出', 'Command output'),
        action: 'command_output',
        target: str(a.operation_id),
        files: [],
      };
    case 'commands_cancel':
      return {
        kind: 'command',
        verb: tr('停止命令', 'Stop command'),
        target: str(a.operation_id),
        files: [],
      };
    case 'browser_open':
    case 'browser_navigate':
    case 'visual_capture':
      return {
        kind: 'browser',
        verb:
          name === 'visual_capture'
            ? tr('网页截图', 'Browser screenshot')
            : tr('打开网页', 'Open page'),
        target: str(a.url) || str(a.service_id),
        files: [],
      };
    case 'browser_tabs':
      return {
        kind: 'browser',
        verb: tr('查看标签页', 'View tabs'),
        target: '',
        files: [],
      };
    case 'browser_release':
      return {
        kind: 'browser',
        verb: tr('释放浏览器控制', 'Release browser control'),
        target: str(a.browser_id),
        files: [],
      };
    case 'browser_action':
      return {
        kind: 'browser',
        verb: tr('浏览器操作', 'Browser action'),
        target: str(isRec(a.action) ? a.action.type : a.action) || str(a.browser_id),
        files: [],
      };
    case 'browser_snapshot':
    case 'browser_screenshot':
      return {
        kind: 'browser',
        verb:
          name === 'browser_snapshot'
            ? tr('读取页面', 'Read page')
            : tr('页面截图', 'Page screenshot'),
        target: str(a.browser_id),
        files: [],
      };
    case 'workspace_info':
      return { kind: 'read', verb: tr('工作区信息', 'Workspace info'), target: '', files: [] };
    case 'operations_get':
    case 'operations_lookup':
      return {
        kind: 'tool',
        verb: tr('查询操作', 'Query operation'),
        target: str(a.operation_id) || str(a.idempotency_key),
        files: [],
      };
    case 'Workflow':
      return {
        kind: 'tool',
        verb: tr('工作流', 'Workflow'),
        target:
          str(a.description) ||
          str(a.name) ||
          str(a.workflow_name) ||
          str(a.title) ||
          str(a.goal),
        files: [],
      };
    case 'Agent':
    case 'Task':
      return {
        kind: 'tool',
        verb: tr('子代理', 'Subagent'),
        target: str(a.description) || str(a.subagent_type) || str(a.prompt),
        files: [],
      };
    case 'mcp_call':
      return {
        kind: 'tool',
        verb: tr('外部工具', 'External tool'),
        target: [str(a.extension_id), str(a.tool)].filter(Boolean).join(' · '),
        files: [],
      };
    default:
      return {
        kind: 'tool',
        verb: name.startsWith('team_')
          ? tr('编队协作', 'Squad collaboration')
          : name || tr('工具', 'Tool'),
        target:
          str(a.title) || str(a.summary) || str(a.text) || (name.startsWith('team_') ? name : ''),
        files: [],
      };
  }
}

/** Read the status of a Crossnode tool result: `{ data: { status } }`, or an error object. */
export function resultStatus(
  result: unknown,
  isError = false,
): {
  status: StepStatus;
  detail?: string;
  operationId?: string;
  output?: string;
} {
  const browserFailure = browserToolFailure(result);
  if (browserFailure) return { status: 'failed', detail: browserFailure.detail, operationId: browserFailure.operationId };
  let value: unknown = result;
  if (typeof result === 'string') {
    try {
      value = parseToolResultJson(result);
    } catch {
      return {
        status: isError ? 'failed' : 'ok',
        detail: isError ? (looksLikeJson(result)
          ? tr('工具返回内容不完整，无法解析结果', 'Tool response is incomplete; the result could not be parsed')
          : result.slice(0, 300)) : undefined,
      };
    }
  }
  if (!isRec(value)) return { status: isError ? 'failed' : 'ok' };
  if (isRec(value.error)) {
    return {
      status: 'failed',
      detail: [str(value.error.code), str(value.error.message)].filter(Boolean).join(' · '),
    };
  }
  const data: Rec = isRec(value.data) ? value.data : value;
  const status = str(data.status);
  const operationId = str(data.operation_id) || (status ? str(data.id) : '') || undefined;
  const run: Rec = isRec(data.result) ? data.result : data;
  // Command results carry the process output; keep it for the expanded step.
  const output =
    [str(run.stdout), str(run.stderr) ? '[stderr]\n' + str(run.stderr) : '']
      .filter(Boolean)
      .join('\n') || undefined;
  if (status === 'awaiting_approval') return { status: 'waiting', operationId };
  if (status === 'running' || status === 'queued' || status === 'accepted')
    return { status: 'running', operationId };
  if (FAILED.has(status)) {
    const error = isRec(data.error) ? data.error : isRec(run.error) ? run.error : null;
    return {
      status: 'failed',
      operationId,
      output,
      detail: error ? [str(error.code), str(error.message)].filter(Boolean).join(' · ')
        : typeof run.exit_code === 'number' ? tr('退出码 ', 'Exit code ') + run.exit_code : status,
    };
  }
  if (UNSURE.has(status))
    return {
      status: 'incomplete',
      operationId,
      detail: tr('执行未完成，未收到完整结果', 'Not finished; complete result not received'),
      output,
    };
  const exit = run.exit_code;
  if (typeof exit === 'number')
    return {
      status: exit === 0 && !isError ? 'ok' : 'failed',
      operationId,
      output,
      detail: tr('退出码 ', 'Exit code ') + exit,
    };
  return { status: isError ? 'failed' : 'ok', operationId, output };
}

function looksLikeJson(value: string) {
  return value.replace(/^Error:\s*/, '').trimStart().startsWith('{');
}

/** Claude tool_result content is a string or a list of text blocks. */
function claudeResultText(content: unknown) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .map((block) => (isRec(block) && block.type === 'text' ? str(block.text) : ''))
      .join('\n');
  return '';
}

function clip(text: string, max = 2000) {
  return text.length > max ? text.slice(0, max) + '…' : text;
}

type CodexToolEvent = {
  event: StepEvent; kind: 'request' | 'receipt' | 'item'; tool: string; input: unknown;
  thread: string; turn: string; aliases: string[];
};
type CodexToolGroup = {
  id: string; tool: string; input: unknown; thread: string; turn: string;
  aliases: Set<string>; events: CodexToolEvent[];
};

/** Join all three recorded representations before projecting their order. Older
 * receipts can precede the request or omit it entirely; a final item uses its id
 * where the request uses callId. No tool-name fallback is used for identified calls. */
function codexToolGroups(events: StepEvent[]) {
  const calls: CodexToolEvent[] = [];
  for (const event of events) {
    const native = isRec(event.payload) && isRec(event.payload.native) ? event.payload.native : {};
    const params = isRec(native.params) ? native.params : {};
    const item = isRec(params.item) ? params.item : {};
    const kind = native.method === 'item/tool/call' ? 'request'
      : native.method === 'crossnode/toolResult' ? 'receipt'
      : ['item/started', 'item/completed'].includes(native.method) && item.type === 'dynamicToolCall' ? 'item' : undefined;
    if (!kind) continue;
    const aliases: string[] = [];
    for (const id of [params.callId, params.itemId, kind === 'item' ? item.id : undefined])
      if (str(id)) aliases.push('call:' + id);
    const requestId = kind === 'request' ? native.id : params.request_id;
    if (typeof requestId === 'string' || typeof requestId === 'number')
      aliases.push('rpc:' + JSON.stringify([typeof requestId, requestId]));
    calls.push({ event, kind, aliases, thread: str(params.threadId), turn: str(params.turnId),
      tool: str(kind === 'item' ? item.tool : params.tool).replace(/^crossnode_/, ''),
      input: kind === 'item' ? item.arguments : params.arguments });
  }
  const groups = new Set<CodexToolGroup>();
  const aliases = new Map<string, Set<CodexToolGroup>>();
  const compatible = (a: {thread:string;turn:string}, b: {thread:string;turn:string}) =>
    (!a.thread || !b.thread || a.thread === b.thread) && (!a.turn || !b.turn || a.turn === b.turn);
  // Requests carry both JSON-RPC and native call identity, including when their
  // event was persisted after the response. Index those bridges first.
  for (const call of [...calls.filter(call => call.kind === 'request'), ...calls.filter(call => call.kind !== 'request')]) {
    const matched = [...new Set(call.aliases.flatMap(alias => [...(aliases.get(alias) ?? [])]))]
      .filter(group => compatible(group, call));
    const matches = (group: CodexToolGroup) => call.aliases.filter(alias => group.aliases.has(alias)).length;
    const strongest = Math.max(0, ...matched.map(matches));
    const candidates = matched.filter(group => matches(group) === strongest);
    const canJoin = candidates.every(a => candidates.every(b => compatible(a, b)));
    let group = canJoin ? candidates[0] : undefined;
    if (!group && !call.aliases.length && call.kind === 'receipt')
      group = [...groups].find(candidate => candidate.tool === call.tool && compatible(candidate, call) &&
        candidate.events.some(event => event.kind === 'request') && !candidate.events.some(event => event.kind === 'receipt'));
    if (!group && call.kind !== 'request' && call.aliases.length)
      group = [...groups].find(candidate => !candidate.aliases.size && candidate.tool === call.tool && compatible(candidate, call) &&
        candidate.events.some(event => event.kind === 'receipt') && !candidate.events.some(event => event.kind === 'item'));
    if (!group) {
      group = { id: '', tool: call.tool, input: call.input, thread: call.thread, turn: call.turn, aliases: new Set(), events: [] };
      groups.add(group);
    }
    if (canJoin) for (const previous of candidates) {
      if (previous === group) continue;
      group.thread ||= previous.thread;
      group.turn ||= previous.turn;
      group.events.push(...previous.events);
      for (const alias of previous.aliases) {
        aliases.get(alias)?.delete(previous);
        group.aliases.add(alias);
        aliases.get(alias)?.add(group);
      }
      groups.delete(previous);
    }
    group.thread ||= call.thread;
    group.turn ||= call.turn;
    group.events.push(call);
    for (const alias of call.aliases) {
      group.aliases.add(alias);
      if (!aliases.has(alias)) aliases.set(alias, new Set());
      aliases.get(alias)!.add(group);
    }
  }
  const indexed = new Map<StepEvent, CodexToolGroup>();
  for (const group of groups) {
    group.events.sort((a, b) => a.event.sequence - b.event.sequence);
    const request = group.events.find(event => event.kind === 'request') ?? group.events.find(event => event.kind === 'item');
    group.tool = request?.tool || group.tool;
    group.input = request?.input;
    group.id = 'codex-tool:' + group.events[0].event.sequence;
    for (const call of group.events) indexed.set(call.event, group);
  }
  return indexed;
}

/** Built in English, so nested failure and browser messages match the rows around them. */
export function buildSteps(provider: string, events: StepEvent[], finished: boolean): Step[] {
  return inLocale('en', () => buildStepsNow(provider, events, finished));
}

function buildStepsNow(provider: string, events: StepEvent[], finished: boolean): Step[] {
  const steps: Step[] = [];
  const byCall = new Map<string, Step>();
  const seenThinking = new Set<string>();
  const codexTools = provider === 'codex' ? codexToolGroups(events) : new Map<StepEvent, CodexToolGroup>();
  const codexToolReceipts = new Set<Step>();
  const codexToolCompleted = new Set<Step>();
  const codexNativeSteps = new Map<string, Step>();
  const codexNativeCompleted = new Set<Step>();
  const codexApprovalDecisions = new Set<Step>();
  type HostImageReceipt = NonNullable<ReturnType<typeof toolReceiptImages>>;
  type HostMediaReceipt = NonNullable<ReturnType<typeof toolReceiptMedia>>;
  const hostReceipts: Array<{
    tool: string;
    input: unknown;
    result: unknown;
    imageReceipt?: HostImageReceipt;
    mediaReceipt?: HostMediaReceipt;
  }> = [];
  const appliedImageReceipts = new Set<string>();
  const appliedMediaReceipts = new Set<string>();
  const acpTools = new Map<string, Rec>();
  // Streaming reasoning (ACP `agent_thought_chunk`, generic `reasoning.delta`) arrives as many
  // small events. They accumulate into ONE thinking step that keeps the id of its first chunk, so
  // the rendered fold keeps its DOM node and the reader's open/closed choice across every delta.
  let activeReasoningStep: Step | null = null;
  let activeReasoningRaw = '';
  const REASONING_RAW_CAP = 16_000;
  const appendStreamingThinking = (stepId: string, chunk: string) => {
    if (!chunk) return;
    if (activeReasoningRaw.length < REASONING_RAW_CAP) {
      activeReasoningRaw += chunk.slice(0, REASONING_RAW_CAP - activeReasoningRaw.length);
    }
    const trimmed = activeReasoningRaw.trim();
    if (!trimmed) return;
    if (!activeReasoningStep) {
      activeReasoningStep = {
        id: stepId,
        kind: 'thinking',
        verb: tr('思考', 'Thinking'),
        target: '',
        status: 'ok',
        files: [],
        detail: clip(trimmed),
      };
      steps.push(activeReasoningStep);
    } else {
      activeReasoningStep.detail = clip(trimmed);
    }
  };
  const closeStreamingThinking = () => {
    if (activeReasoningStep?.detail) seenThinking.add(activeReasoningStep.detail);
    activeReasoningStep = null;
    activeReasoningRaw = '';
  };
  const settleStreamingThinking = (stepId: string, summaryText: string) => {
    const trimmed = summaryText.trim();
    if (!trimmed) {
      closeStreamingThinking();
      return;
    }
    const clipped = clip(trimmed);
    if (activeReasoningStep) {
      activeReasoningStep.detail = clipped;
      closeStreamingThinking();
    } else if (!seenThinking.has(clipped)) {
      seenThinking.add(clipped);
      steps.push({
        id: stepId,
        kind: 'thinking',
        verb: tr('思考', 'Thinking'),
        target: '',
        status: 'ok',
        files: [],
        detail: clipped,
      });
    }
  };
  // Crossnode's universal control tools render in their own surfaces (Plan checklist card and
  // UserQuestionCard); they must never also appear as opaque operation rows.
  const universalControlTool = (name: string) => {
    const normalized = str(name)
      .replace(/^Run\s+/i, '')
      .replace(/^mcp__crossnode__/, '')
      .replace(/^mcp_crossnode_/, '')
      .replace(/^crossnode_/, '');
    return normalized === 'plan_update' || normalized === 'ask_user_questions';
  };
  // Only a receipt matched to this particular call can repair its damaged native
  // rendering. A different read of the same operation may genuinely be denied.
  const confirmedReads = new Map<Step, unknown>();
  const codexId = (callId: unknown, requestId: unknown) =>
    str(callId) ||
    (typeof requestId === 'string' || typeof requestId === 'number' ? 'rpc:' + requestId : '');
  const codexNativeKey = (params: Rec, itemId: unknown, requestId?: unknown) =>
    'codex-native:' + JSON.stringify([str(params.threadId), str(params.turnId),
      str(itemId) || codexId(undefined, requestId)]);
  const nativeStep = (key: string, value: Omit<Step, 'id'>) => {
    let step = codexNativeSteps.get(key);
    if (!step) {
      step = {id: key, ...value};
      codexNativeSteps.set(key, step);
      steps.push(step);
    }
    return step;
  };
  const nativeStatus = (item: Rec, completed = false): StepStatus => {
    if (item.status === 'declined') return 'declined';
    if (item.status === 'failed' || item.error || item.success === false ||
      typeof item.exitCode === 'number' && item.exitCode !== 0) return 'failed';
    if (item.status === 'completed' || !item.status && (item.exitCode === 0 || completed)) return 'ok';
    return finished ? 'incomplete' : 'running';
  };
  const addTool = (id: string, name: string, input: unknown) => {
    if (byCall.has(id)) return byCall.get(id)!;
    // DSH can emit the assistant's arguments as JSON before its parsed tool/call.
    // Keep media paths/timestamps visible and joinable to Host receipts in both forms.
    input = mediaToolMetadata(name, input);
    const shape = describeTool(name, input);
    const images = imageToolPreviews(name, input);
    const step: Step = {
      id,
      ...shape,
      status: finished ? 'incomplete' : 'running',
      input,
      toolName: name.replace(/^mcp__crossnode__/, '').replace(/^crossnode_/, ''),
      ...(images.length ? { images } : {}),
    };
    if (step.action === 'native_edit' && isRec(input)) {
      const path = str(input.file_path) || str(input.path);
      const before = typeof input.old_string === 'string'
        ? input.old_string
        : typeof input.content === 'string' && typeof input.old_string !== 'string'
          ? ''
          : '';
      const after = typeof input.new_string === 'string'
        ? input.new_string
        : typeof input.content === 'string'
          ? input.content
          : '';
      if (path && (before || after)) {
        const stats = diffTextStats(createTwoFilesPatch(path, path, before, after));
        if (stats) step.stats = { ...stats, files: 1 };
      }
    }
    byCall.set(id, step);
    steps.push(step);
    return step;
  };
  const receiptIdentity = (value: unknown, key: string) => (isRec(value) ? str(value[key]) : '');
  const receiptInputKey = (value: unknown): string => {
    if (Array.isArray(value)) return '[' + value.map(receiptInputKey).join(',') + ']';
    if (!isRec(value)) return JSON.stringify(value ?? null);
    return (
      '{' +
      Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + receiptInputKey(value[key]))
        .join(',') +
      '}'
    );
  };
  const applyHostReceipt = (
    tool: string,
    input: unknown,
    result: unknown,
    imageReceipt?: HostImageReceipt,
    mediaReceipt?: HostMediaReceipt,
  ) => {
    const normalized = tool.replace(/^mcp__crossnode__/, '').replace(/^crossnode_/, '');
    if (imageReceipt && appliedImageReceipts.has(imageReceipt.receiptId)) return true;
    if (mediaReceipt && appliedMediaReceipts.has(mediaReceipt.receiptId)) return true;
    const operationId = receiptIdentity(input, 'operation_id');
    const idempotencyKey = receiptIdentity(input, 'idempotency_key');
    const matchesInput = (step: Step) => {
      if (!isRec(input) || !isRec(step.input))
        return receiptInputKey(step.input) === receiptInputKey(input);
      const callInput = step.input;
      return Object.entries(input).every(([key, value]) => {
        const actual =
          key === 'files' && Array.isArray(callInput.files)
            ? callInput.files.map((file: unknown) => ({
                path: isRec(file) ? file.path : undefined,
              }))
            : callInput[key];
        return receiptInputKey(actual) === receiptInputKey(value);
      });
    };
    const attachImageReceipt = (step: Step) => {
      if (!imageReceipt || appliedImageReceipts.has(imageReceipt.receiptId) || step.status !== 'ok') return;
      const crop = step.images?.[0]?.crop;
      const sharedCrop =
        crop && step.images?.every((item) => receiptInputKey(item.crop) === receiptInputKey(crop))
          ? crop
          : undefined;
      step.images = imageReceipt.images.map((item) => (sharedCrop ? { ...item, crop: sharedCrop } : item));
      appliedImageReceipts.add(imageReceipt.receiptId);
    };
    const attachMediaReceipt = (step: Step) => {
      if (!mediaReceipt || appliedMediaReceipts.has(mediaReceipt.receiptId) || step.status !== 'ok') return;
      step.media = mediaReceipt.media;
      if (
        mediaReceipt.media.media_kind === 'image' &&
        (mediaReceipt.media.artifact.mime_type === 'image/png' ||
          mediaReceipt.media.artifact.mime_type === 'image/jpeg')
      ) {
        step.images = [
          {
            path: mediaReceipt.media.source_path,
            artifact: mediaReceipt.media.artifact,
          },
        ];
      }
      appliedMediaReceipts.add(mediaReceipt.receiptId);
    };
    const candidates = steps.filter((step) => {
      if (operationId)
        return (
          step.operationId === operationId ||
          (step.toolName === normalized &&
            receiptIdentity(step.input, 'operation_id') === operationId)
        );
      if (step.toolName !== normalized || step.result !== undefined) return false;
      if (idempotencyKey) return receiptIdentity(step.input, 'idempotency_key') === idempotencyKey;
      return matchesInput(step);
    });
    // A poll receipt belongs to the poll step first. The owner step also has
    // the operation id after the initial `commands_start` receipt, so choosing
    // by operation id alone leaves visible `commands_status` and
    // `commands_output` rows unresolved and prevents foldPolls from merging
    // them into their owner.
    const pendingPolls = operationId
      ? candidates.filter(
          (step) =>
            step.result === undefined &&
            step.toolName === normalized &&
            receiptIdentity(step.input, 'operation_id') === operationId,
        )
      : [];
    // Older receipts omit output cursors/call IDs. Do not attribute one receipt
    // to an arbitrary concurrent read merely because it has the same operation.
    // Keep the persisted receipt as evidence but do not retry assigning it after
    // native results arrive: that would erase a genuine rejection by ordering.
    if (pendingPolls.length > 1) return true;
    const poll = pendingPolls[0];
    const candidate = operationId
      ? poll ??
        candidates.find((step) => step.operationId === operationId && step.result === undefined) ??
        candidates.find((step) => step.operationId === operationId) ??
        candidates[0]
      : candidates.length === 1
        ? candidates[0]
        : normalized === 'images_read' && imageReceipt
          ? candidates.find((step) => !step.images?.some((img) => Boolean(img.artifact)))
          : normalized === 'media_read' && mediaReceipt
            ? candidates.find((step) => !step.media)
            : undefined;
    if (!candidate) {
      if (normalized === 'images_read' && imageReceipt) {
        const settledCandidate = steps.find(
          (step) =>
            step.toolName === normalized &&
            step.status === 'ok' &&
            !step.images?.some((img) => Boolean(img.artifact)) &&
            matchesInput(step),
        );
        if (settledCandidate) {
          attachImageReceipt(settledCandidate);
          return true;
        }
      }
      if (normalized === 'media_read' && mediaReceipt) {
        const settledCandidate = steps.find(
          (step) =>
            step.toolName === normalized &&
            step.status === 'ok' &&
            !step.media &&
            matchesInput(step),
        );
        if (settledCandidate) {
          attachMediaReceipt(settledCandidate);
          return true;
        }
      }
      return false;
    }
    settle(candidate, result, false);
    attachImageReceipt(candidate);
    attachMediaReceipt(candidate);
    if (provider === 'codex') codexToolReceipts.add(candidate);
    if (candidate.toolName === normalized && ['commands_output', 'commands_status'].includes(normalized)
      && operationData(result)?.status && candidate.operationId === operationId)
      confirmedReads.set(candidate, result);
    return true;
  };
  const changeStats = (result: unknown): Step['stats'] => {
    const root = isRec(result) ? result : {};
    const data = isRec(root.data) ? root.data : root;
    const nested = isRec(data.result) ? data.result : data;
    const files = Array.isArray(nested.files) ? nested.files.filter(isRec) : [];
    let additions = 0;
    let deletions = 0;
    let found = false;
    let binary = false;
    for (const file of files) {
      if (file.binary === true) binary = true;
      if (typeof file.additions === 'number' && typeof file.deletions === 'number') {
        additions += file.additions;
        deletions += file.deletions;
        found = true;
      }
    }
    return found || binary ? { additions, deletions, files: files.length, ...(binary ? { binary } : {}) } : undefined;
  };
  const settle = (step: Step, result: unknown, isError: boolean) => {
    if (typeof result === 'string' && looksLikeJson(result) && confirmedReads.has(step)) {
      try { parseToolResultJson(result); }
      catch {
        result = confirmedReads.get(step);
        isError = false;
      }
    }
    const displayResult = mediaToolMetadata(step.toolName, result);
    if (staleRunningResult(step.result, displayResult)) return;
    const read = resultStatus(displayResult, isError);
    if (step.action === 'command_start' && step.initialResult === undefined
      && PENDING.has(str(operationData(step.result)?.status))
      && TERMINAL.has(str(operationData(displayResult)?.status))) step.initialResult = step.result;
    step.status = read.status;
    step.detail = read.detail;
    step.operationId = read.operationId;
    step.output = hasOperationOutput(displayResult) ? read.output : read.output ?? step.output;
    step.result = displayResult;
    if (step.status !== 'ok') step.stats = undefined;
    else if (step.action === 'changes_apply') step.stats = changeStats(result);
  };
  let tagged = 0;
  let previousSequence = 0;
  const tagSteps = (sequence: number) => {
    for (; tagged < steps.length; tagged++) stepSequence.set(steps[tagged], sequence);
  };
  for (const event of events) {
    tagSteps(previousSequence);
    previousSequence = event.sequence;
    const payload = isRec(event.payload) ? event.payload : {};
    const native: Rec = isRec(payload.native) ? payload.native : {};
    const id = 'e' + event.sequence;
    if ((provider === 'antigravity' || provider === 'minimax' || provider === 'zcode' || provider === 'grok') && native.method === 'session/update') {
      const params = isRec(native.params) ? native.params : {};
      const update = isRec(params.update) ? params.update : {};
      if (native.crossnode?.replay === true) continue;
      if (update.sessionUpdate === 'agent_thought_chunk') {
        const content = isRec(update.content) ? update.content : {};
        appendStreamingThinking(id, str(content.text) || str(payload.text));
        continue;
      }
      if (update.sessionUpdate === 'agent_message_chunk') {
        closeStreamingThinking();
        continue;
      }
      if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate) &&
          str(params.sessionId) && str(update.toolCallId)) {
        closeStreamingThinking();
        const callId = 'acp:' + JSON.stringify([params.sessionId, update.toolCallId]);
        const previous = acpTools.get(callId) ?? {};
        const merged = { ...previous, ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)) };
        acpTools.set(callId, merged);
        const wrapped = provider === 'grok' ? grokMcpCall(merged.rawInput) : null;
        const name = wrapped?.name ?? (str(merged.name) || str(merged.title) || 'ACP tool').replace(/^mcp_crossnode_/, '');
        // ask_question is surfaced through Crossnode's interactive UserQuestionCard, not as an opaque step.
        if (name === 'ask_question' || name === 'Run ask_question' || universalControlTool(name)) continue;
        const input = wrapped ? wrapped.input : merged.rawInput ?? merged.args;
        const step = addTool(callId, name, input);
        // Partial ACP updates retain their previous identity and input. Host image
        // receipts remain separate; matching by name/path would invent correlation.
        Object.assign(step, describeTool(name, input));
        step.toolName = name;
        step.input = mediaToolMetadata(name, input);
        delete step.images;
        if (merged.rawOutput !== undefined || merged.content !== undefined)
          step.result = mediaToolMetadata(name, merged.rawOutput ?? merged.content);
        if (merged.status === 'completed') step.status = 'ok';
        else if (merged.status === 'failed') step.status = 'failed';
        else if (merged.status === 'pending') step.status = 'waiting';
        else if (merged.status === 'in_progress') step.status = finished ? 'incomplete' : 'running';
        continue;
      }
    }
    if (event.kind === 'reasoning.delta') {
      if (native.crossnode?.replay === true) continue;
      appendStreamingThinking(id, str(payload.text));
      continue;
    }
    if (native.method === 'crossnode/reasoningSummary' && isRec(native.params)) {
      settleStreamingThinking(id, str(native.params.text));
      continue;
    }
    if (event.kind === 'host.tool_result') {
      closeStreamingThinking();
      const tool = str(payload.tool);
      if (universalControlTool(tool)) continue;
      const input = payload.input;
      const result = payload.result;
      const imageReceipt = tool === 'images_read' ? toolReceiptImages(payload.projection) : undefined;
      const mediaReceipt = tool === 'media_read' ? toolReceiptMedia(payload.projection) : undefined;
      if (imageReceipt && (provider === 'antigravity' || provider === 'minimax' || provider === 'zcode' || provider === 'grok')) {
        // ACP does not expose MCP image blocks or this transport's request ID.
        // Display only the Host's actual returned bytes; never guess a native call by path.
        const step = addTool('host:' + imageReceipt.receiptId, tool, input);
        settle(step, result, false);
        if (step.status === 'ok') step.images = imageReceipt.images;
        continue;
      }
      if (!applyHostReceipt(tool, input, result, imageReceipt, mediaReceipt))
        hostReceipts.push({
          tool,
          input,
          result,
          ...(imageReceipt ? { imageReceipt } : {}),
          ...(mediaReceipt ? { mediaReceipt } : {}),
        });
      continue;
    }
    if (native.type === 'crossnode.error') {
      const phases: Record<string, string> = {
        preparing_bridge: tr('连接 MCP 工具', 'Connect MCP tools'),
        forking_session: tr('准备会话分支', 'Prepare conversation branch'),
        checking_configuration: tr('检查配置', 'Check configuration'),
        preparing_agent: tr('准备 Agent', 'Prepare Agent'),
        starting_cli: tr('启动 Agent', 'Start Agent'),
        initializing_agent: tr('初始化 Agent', 'Initialize Agent'),
        restoring_session: tr('恢复会话', 'Resume session'),
        submitting_message: tr('发送消息', 'Send message'),
        waiting_model: tr('等待模型', 'Waiting for model'),
        running: tr('执行中', 'Running'),
      };
      const diagnostic = native.diagnostic_version === 1;
      const code = clip(str(native.code), 80);
      const cause = diagnostic ? clip(str(native.underlying_code), 80) : '';
      const phase = diagnostic ? phases[str(native.phase)] : '';
      steps.push({
        id,
        kind: 'error',
        verb: tr('运行错误', 'Runtime error'),
        target: diagnostic && str(native.message) ? clip(str(native.message), 320) : code,
        detail: diagnostic
          ? [phase, [code, cause].filter(Boolean).join(' / ')].filter(Boolean).join(' · ')
          : undefined,
        status: 'failed',
        files: [],
        failure: errorPresentation({ code, message: str(native.message) }, { uncertain: true }),
      });
      continue;
    }
    if (provider === 'claude') {
      const content: unknown[] = Array.isArray(native.message?.content) ? native.message.content : [];
      if (native.type === 'assistant') {
        const firstText = content.findIndex(block => isRec(block) && block.type === 'text' && str(block.text).trim());
        const messageId = str(native.message?.id);
        content.forEach((block: unknown, index: number) => {
          if (!isRec(block)) return;
          // TodoWrite is the agent's checklist, shown as its plan (lib-plan.ts), not an operation.
          if (block.type === 'tool_use' && block.name !== 'TodoWrite' && !universalControlTool(str(block.name)))
            addTool(str(block.id) || id + '-' + index, str(block.name), block.input);
          if (block.type === 'thinking' && str(block.thinking).trim()) {
            const text = clip(str(block.thinking).trim());
            if (seenThinking.has(text)) return;
            seenThinking.add(text);
            steps.push({
              id: id + '-t' + index,
              kind: 'thinking',
              verb: tr('思考', 'Thinking'),
              target: '',
              status: 'ok',
              files: [],
              detail: text,
              ...(messageId && (firstText === -1 || index < firstText) ? { beforeMessageId: 'claude:' + messageId } : {}),
            });
          }
        });
      }
      if (native.type === 'user') {
        const singleResult =
          content.filter((entry: unknown) => isRec(entry) && entry.type === 'tool_result').length === 1;
        for (const block of content) {
          if (!isRec(block) || block.type !== 'tool_result') continue;
          const step = byCall.get(str(block.tool_use_id));
          if (step) {
            // The native envelope has a single tool_use_result. It is only safe
            // to associate it when this message contains exactly one result.
            const structured =
              singleResult && isRec(native.tool_use_result)
                ? native.tool_use_result.structuredContent
                : undefined;
            settle(step, isRec(structured) ? structured : claudeResultText(block.content), block.is_error === true);
            if (step.status === 'ok' && step.images?.length === 1 && !step.images[0].artifact) {
              const inline = claudeInlineToolImage(
                block.content,
                singleResult ? native.tool_use_result : undefined,
                block.crossnode_inline_image,
              );
              if (inline) step.images = [{ ...step.images[0], inline }];
            }
          }
        }
      }
      continue;
    }
    if (provider === 'codex') {
      const method = str(native.method);
      const params: Rec = isRec(native.params) ? native.params : {};
      const dynamic = codexTools.get(event);
      if (dynamic) {
        if (universalControlTool(dynamic.tool)) continue;
        const step = addTool(dynamic.id, dynamic.tool, dynamic.input);
        if (method === 'crossnode/toolResult') {
          settle(step, params.result, false);
          codexToolReceipts.add(step);
        } else if (isRec(params.item) && !codexToolReceipts.has(step) &&
          !(method === 'item/started' && codexToolCompleted.has(step))) {
          const item = params.item;
          const content = Array.isArray(item.contentItems) ? item.contentItems
            .filter((entry: unknown) => isRec(entry) && entry.type === 'inputText')
            .map((entry: Rec) => str(entry.text)).join('\n') : '';
          if (content) settle(step, content, item.status === 'failed' || item.success === false);
          else {
            step.status = nativeStatus(item);
            step.detail = step.status === 'failed' ? tr('原生工具调用失败，未提供具体原因。', 'The native tool call failed without a specific reason.') : undefined;
          }
          if (method === 'item/completed' || item.status === 'completed' || item.status === 'failed') codexToolCompleted.add(step);
        }
        continue;
      }
      if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval' ||
        method === 'item/permissions/requestApproval' ||
        method === 'crossnode/nativeApprovalDecision'
      ) {
        const approvalMethod = method === 'crossnode/nativeApprovalDecision' ? str(params.tool_name) : method;
        const key = codexNativeKey(params, params.itemId, params.request_id ?? native.id ?? id);
        const step = nativeStep(key, {
          kind: approvalMethod.includes('command') ? 'command' : approvalMethod.includes('fileChange') ? 'change' : 'tool',
          verb: approvalMethod.includes('command')
            ? tr('原生命令', 'Native command')
            : approvalMethod.includes('fileChange') ? tr('原生改文件', 'Native file edit') : tr('原生权限', 'Native permissions'),
          target: str(params.command) || str(params.reason),
          status: finished ? 'incomplete' : 'waiting',
          files: [],
        });
        if (codexNativeCompleted.has(step)) continue;
        if (!step.target) step.target = str(params.command) || str(params.reason);
        if (method === 'crossnode/nativeApprovalDecision' && ['accept', 'decline'].includes(params.decision)) {
          codexApprovalDecisions.add(step);
          step.status = params.decision === 'decline' ? 'declined' : finished ? 'incomplete' : 'waiting';
          step.detail = params.decision === 'decline' ? tr('原生操作已拒绝。', 'Native operation denied.')
            : tr('原生权限已核对，等待执行结果。', 'Native permissions checked; awaiting the execution result.');
        } else if (!codexApprovalDecisions.has(step)) {
          step.status = finished ? 'incomplete' : 'waiting';
          step.detail = finished ? tr('未收到原生权限回执或执行结果。', 'No native permission receipt or execution result was received.')
            : tr('正在核对原生操作权限。', 'Checking native operation permissions.');
        }
        continue;
      }
      if (
        (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') &&
        str(params.itemId)
      ) {
        const key = codexNativeKey(params, params.itemId);
        const isCommand = method === 'item/commandExecution/outputDelta';
        const step = nativeStep(key, isCommand
          ? {
              kind: 'command',
              verb: tr('运行命令', 'Run command'),
              action: 'command_start',
              toolName: 'commandExecution',
              target: '',
              status: finished ? 'incomplete' : 'running',
              files: [],
            }
          : {
              kind: 'change',
              verb: tr('改动文件', 'Changed files'),
              toolName: 'fileChange',
              target: '',
              status: finished ? 'incomplete' : 'running',
              files: [],
            });
        if (codexNativeCompleted.has(step)) continue;
        const delta = str(params.delta);
        if (delta) step.output = appendNativeOutput(step.output, delta);
        if (step.status === 'waiting') {
          step.status = finished ? 'incomplete' : 'running';
          step.detail = undefined;
        }
        continue;
      }
      if (method === 'item/mcpToolCall/progress' && str(params.itemId)) {
        const key = codexNativeKey(params, params.itemId);
        const step = codexNativeSteps.get(key);
        const message = str(params.message).trim();
        if (step && !codexNativeCompleted.has(step) && message) step.detail = clip(message, 300);
        continue;
      }
      if ((method === 'item/started' || method === 'item/completed') && isRec(params.item)) {
        const item = params.item;
        const isCompleted = method === 'item/completed';
        if (item.type === 'reasoning') {
          if (!isCompleted) continue;
          const summary = Array.isArray(item.summary)
            ? item.summary.map((s: unknown) => (isRec(s) ? str(s.text) : str(s))).join('\n')
            : str(item.summary);
          if (summary.trim())
            steps.push({
              id,
              kind: 'thinking',
              verb: tr('思考', 'Thinking'),
              target: '',
              status: 'ok',
              files: [],
              detail: clip(summary.trim()),
            });
        } else if (item.type === 'commandExecution') {
          const key = codexNativeKey(params, item.id || id);
          const existing = codexNativeSteps.get(key);
          if (!isCompleted && existing && (codexNativeCompleted.has(existing) || existing.status === 'declined')) continue;
          const status = nativeStatus(item, isCompleted);
          const command = str(item.command) || existing?.target || '';
          const cwd = str(item.cwd);
          const input = command || cwd
            ? { ...(command ? { command } : {}), ...(cwd ? { cwd } : {}) }
            : existing?.input;
          const output = typeof item.aggregatedOutput === 'string' && item.aggregatedOutput.length > 0
            ? boundNativeOutput(item.aggregatedOutput)
            : existing?.output ?? (typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : undefined);
          const detail = typeof item.exitCode === 'number'
            ? tr('退出码 ', 'Exit code ') + item.exitCode
            : status === 'declined'
              ? existing?.detail || tr('原生操作已拒绝。', 'Native operation denied.')
              : status === 'failed'
                ? tr('原生命令执行失败。', 'Native command execution failed.')
                : undefined;
          const value: Omit<Step, 'id'> = {
            kind: 'command',
            verb: tr('运行命令', 'Run command'),
            action: 'command_start',
            toolName: 'commandExecution',
            target: command,
            status,
            files: [],
            detail,
            ...(input !== undefined ? { input } : {}),
            ...(output !== undefined ? { output } : {}),
          };
          const step = nativeStep(key, value);
          Object.assign(step, value);
          if (isCompleted) codexNativeCompleted.add(step);
        } else if (item.type === 'fileChange') {
          const key = codexNativeKey(params, item.id || id);
          const existing = codexNativeSteps.get(key);
          if (!isCompleted && existing && (codexNativeCompleted.has(existing) || existing.status === 'declined')) continue;
          const status = nativeStatus(item, isCompleted);
          const changes = Array.isArray(item.changes) ? item.changes.filter(isRec) : [];
          const normalizedChanges = changes
            .map((c) => ({
              path: str(c.path),
              ...(c.kind !== undefined ? { kind: c.kind } : {}),
              ...(typeof c.diff === 'string' ? { diff: c.diff } : {}),
            }))
            .filter((c) => c.path);
          const files = normalizedChanges.length
            ? normalizedChanges.map((c) => c.path)
            : existing?.files ?? [];
          const parsedStats = changes
            .map((c) => diffTextStats(str(c.diff), isRec(c.kind) ? str(c.kind.type) : str(c.kind)))
            .filter((value): value is { additions: number; deletions: number } => !!value);
          const diffStats = parsedStats.reduce((total, value) => ({
            additions: total.additions + value.additions,
            deletions: total.deletions + value.deletions,
          }), { additions: 0, deletions: 0 });
          const input = normalizedChanges.length ? { changes: normalizedChanges } : existing?.input;
          const value: Omit<Step, 'id'> = {
            kind: 'change',
            verb: tr('改动文件', 'Changed files'),
            toolName: 'fileChange',
            target: files.length ? files.join(', ') : existing?.target ?? '',
            status,
            files,
            ...(input !== undefined ? { input } : {}),
            ...(existing?.output !== undefined ? { output: existing.output } : {}),
            detail: status === 'declined'
              ? existing?.detail || tr('原生操作已拒绝。', 'Native operation denied.')
              : status === 'failed'
                ? tr('原生文件修改失败。', 'Native file change failed.')
                : undefined,
            ...(isCompleted && status === 'ok' && parsedStats.length > 0
              ? { stats: { ...diffStats, files: files.length } }
              : {}),
          };
          const step = nativeStep(key, value);
          Object.assign(step, value);
          if (!isCompleted || status !== 'ok') delete step.stats;
          if (isCompleted) codexNativeCompleted.add(step);
        } else if (item.type === 'mcpToolCall') {
          if (universalControlTool(str(item.tool))) continue;
          const key = codexNativeKey(params, item.id || id);
          const existing = codexNativeSteps.get(key);
          if (!isCompleted && existing && codexNativeCompleted.has(existing)) continue;
          const status = nativeStatus(item, isCompleted);
          const target = [str(item.server), str(item.tool)].filter(Boolean).join(' · ') || existing?.target || '';
          const input = item.arguments !== undefined
            ? sanitizeMcpPayload(mediaToolMetadata(str(item.tool), item.arguments))
            : existing?.input;
          const hasResult = item.result !== undefined && item.result !== null;
          const hasError = item.error !== undefined && item.error !== null;
          const cleanResult = hasResult ? sanitizeMcpPayload(mediaToolMetadata(str(item.tool), item.result)) : undefined;
          const result = hasResult && hasError
            ? { result: cleanResult, error: item.error }
            : hasResult
              ? cleanResult
              : hasError
                ? { error: item.error }
                : existing?.result;
          const detail = str(item.error?.message) ||
            (status === 'failed'
              ? tr('原生工具调用失败。', 'Native tool call failed.')
              : !isCompleted
                ? existing?.detail
                : undefined);
          const value: Omit<Step, 'id'> = {
            kind: 'tool',
            verb: tr('外部工具', 'External tool'),
            toolName: 'mcpToolCall',
            target,
            status,
            files: [],
            ...(input !== undefined ? { input } : {}),
            ...(result !== undefined ? { result } : {}),
            detail,
          };
          const step = nativeStep(key, value);
          Object.assign(step, value);
          if (isCompleted) codexNativeCompleted.add(step);
        } else if (item.type === 'webSearch') {
          const key = codexNativeKey(params, item.id || id);
          const existing = codexNativeSteps.get(key);
          if (!isCompleted && existing && codexNativeCompleted.has(existing)) continue;
          const status = nativeStatus(item, isCompleted);
          const action = isRec(item.action) ? item.action : undefined;
          const actionType = str(action?.type);
          const queryText = str(item.query) || str(action?.query) ||
            (Array.isArray(action?.queries) ? action.queries.map(str).filter(Boolean).join(', ') : '');
          const verb = actionType === 'openPage'
            ? tr('打开网页', 'Open page')
            : actionType === 'findInPage'
              ? tr('页内查找', 'Find in page')
              : tr('网页搜索', 'Web search');
          const target = (actionType === 'openPage'
            ? str(action?.url) || queryText
            : actionType === 'findInPage'
              ? [str(action?.pattern) || queryText, str(action?.url)].filter(Boolean).join(' · ')
              : queryText) || existing?.target || '';
          const input = queryText || action
            ? { ...(queryText ? { query: queryText } : {}), ...(action ? { action } : {}) }
            : existing?.input;
          const result = Array.isArray(item.results) ? item.results : existing?.result;
          const value: Omit<Step, 'id'> = {
            kind: 'search',
            verb,
            toolName: 'webSearch',
            target,
            status,
            files: [],
            ...(input !== undefined ? { input } : {}),
            ...(result !== undefined ? { result } : {}),
            detail: status === 'failed'
              ? str(item.error?.message) || tr('网页搜索失败。', 'Web search failed.')
              : undefined,
          };
          const step = nativeStep(key, value);
          Object.assign(step, value);
          if (isCompleted) codexNativeCompleted.add(step);
        } else if (item.type === 'imageView') {
          const key = codexNativeKey(params, item.id || id);
          const existing = codexNativeSteps.get(key);
          if (!isCompleted && existing && codexNativeCompleted.has(existing)) continue;
          const status = nativeStatus(item, isCompleted);
          const filePath = str(item.path) || existing?.target || '';
          const input = filePath ? { path: filePath } : existing?.input;
          const images = input ? imageToolPreviews('imageView', input) : existing?.images ?? [];
          const value: Omit<Step, 'id'> = {
            kind: 'read',
            verb: tr('查看图片', 'View image'),
            toolName: 'imageView',
            target: filePath,
            status,
            files: filePath ? [filePath] : [],
            ...(input !== undefined ? { input } : {}),
            ...(images.length ? { images } : {}),
            detail: status === 'failed'
              ? str(item.error?.message) || tr('查看图片失败。', 'Image view failed.')
              : undefined,
          };
          const step = nativeStep(key, value);
          Object.assign(step, value);
          if (isCompleted) codexNativeCompleted.add(step);
        }
        continue;
      }
      if (method === 'error' && isRec(params.error) && params.willRetry !== true)
        steps.push({
          id,
          kind: 'error',
          verb: tr('模型错误', 'Model error'),
          target: '',
          status: 'failed',
          files: [],
          detail: clip(str(params.error.message), 300),
        });
      continue;
    }
    if (provider === 'dsh' && str(native.method) === 'session.event') {
      const inner: Rec = isRec(native.params?.event) ? native.params.event : {};
      if (inner.type === 'tool/call' && str(inner.data?.callId) && !universalControlTool(str(inner.data.name))) {
        let input = inner.data.arguments;
        if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* Retain the native input text. */ } }
        addTool(inner.data.callId, str(inner.data.name), input);
      }
      if (inner.type === 'tool/result' && isRec(inner.data?.message)) {
        const message = inner.data.message;
        const step = byCall.get(str(message.toolCallId) || str(message.source?.callId));
        if (step) settle(step, claudeResultText(message.content), message.isError === true);
      }
      const content =
        inner.type === 'assistant/message' && Array.isArray(inner.data?.message?.content)
          ? inner.data.message.content
          : [];
      content.forEach((block: unknown, index: number) => {
        if (isRec(block) && block.type !== 'text' && typeof block.name === 'string' && !universalControlTool(block.name))
          addTool(str(block.id) || id + '-' + index, block.name, block.input ?? block.arguments);
      });
    }
  }
  // Receipts can be persisted before a provider emits its native tool_use/call
  // event. Replay them once against the completed call list; if they still do
  // not match, keep the native step unresolved instead of guessing an outcome.
  tagSteps(previousSequence);
  for (const receipt of hostReceipts) {
    const matched = applyHostReceipt(
      receipt.tool,
      receipt.input,
      receipt.result,
      receipt.imageReceipt,
      receipt.mediaReceipt,
    );
    if (
      !matched &&
      receipt.mediaReceipt &&
      !appliedMediaReceipts.has(receipt.mediaReceipt.receiptId) &&
      (provider === 'antigravity' || provider === 'minimax' || provider === 'zcode' || provider === 'grok')
    ) {
      const step = addTool('host:' + receipt.mediaReceipt.receiptId, receipt.tool, receipt.input);
      settle(step, receipt.result, false);
      if (step.status === 'ok') {
        step.media = receipt.mediaReceipt.media;
        appliedMediaReceipts.add(receipt.mediaReceipt.receiptId);
      }
    }
  }
  const folded = foldPolls(steps, finished);
  for (const step of folded) {
    const failure = toolFailurePresentation(step.result, step.input, step.status, true, step.output);
    if (failure) step.failure = failure;
  }
  return folded;
}

/**
 * commands_start answers "running"; the exit code and output arrive through later
 * commands_status / commands_output (and changes_get) calls on the same operation. Fold
 * those polls into the step that started the operation so one command reads as one step.
 */
function foldPolls(steps: Step[], finished: boolean) {
  const owners = new Map<string, Step>();
  const kept: Step[] = [];
  for (const step of steps) {
    const polled = isRec(step.input) ? str(step.input.operation_id) : '';
    const owner = ['command_status', 'command_output', 'changes_get'].includes(step.action ?? '')
      ? owners.get(polled)
      : undefined;
    if (owner) {
      if (step.status === 'failed' && !operationData(step.result)?.status) {
        // A rejected status/output read is its own failed tool call, not proof that the command failed.
        kept.push(step);
        continue;
      }
      if (staleRunningResult(owner.result, step.result)) continue;
      if (step.status !== 'running' || owner.status === 'running') {
        if (step.action !== 'command_output' || owner.status === 'running')
          owner.status = step.status;
        owner.detail = step.action === 'command_output'
          ? owner.detail ?? step.detail : step.detail ?? owner.detail;
      }
      const ownerData = operationData(owner.result);
      const hasFinalOutput = TERMINAL.has(str(ownerData?.status))
        && hasOperationOutput(owner.result);
      if (step.action !== 'command_output' && hasOperationOutput(step.result)) owner.output = step.output;
      else if (step.output && (step.action !== 'command_output' || !hasFinalOutput)) owner.output = step.output;
      if (step.result !== undefined && (step.action !== 'command_output' || !TERMINAL.has(str(ownerData?.status)))) {
        if (owner.action === 'command_start' && owner.initialResult === undefined && owner.result !== undefined)
          owner.initialResult = owner.result;
        owner.result = step.result;
      }
      continue;
    }
    if (step.operationId) owners.set(step.operationId, step);
    kept.push(step);
  }
  if (finished)
    for (const step of kept)
      if (step.status === 'running') {
        step.status = 'incomplete';
        step.detail ??= tr('执行未完成，未收到结果', 'Not finished; no result received');
      }
  return kept;
}

/** One-line natural summary: "运行 2 条命令，读取 3 个文件，修改 1 个文件". */
export function summarizeSteps(steps: Step[]) {
  const actions = steps.filter((s) => s.kind !== 'thinking');
  const notExecuted = steps.filter((s) => s.failure?.notExecuted).length;
  const attempted = steps.filter((s) => !s.failure?.notExecuted);
  const readFiles = new Set(attempted.filter((s) => s.kind === 'read').flatMap((s) => s.files));
  const changed = new Set(
    steps
      // Only completed writes count; unresolved operations retain their status.
      .filter((s) => s.kind === 'change' && s.action !== 'changes_preview' && s.status === 'ok')
      .flatMap((s) => s.files),
  );
  const commands = attempted.filter((s) => s.kind === 'command' && s.action === 'command_start').length;
  // Searches, folder listings and browser work name themselves; "other" is only what is left.
  const gitProbe = (s: Step) => /^git_/.test(s.toolName ?? '');
  const searches = attempted.filter((s) => s.kind === 'search' && !gitProbe(s)).length;
  const listings = attempted.filter((s) => /^(files_list|LS|list_dir|list_directory)$/.test(s.toolName ?? '')).length;
  const browsing = attempted.filter((s) => s.kind === 'browser').length;
  const other = attempted.filter((s) =>
    ['tool', 'declined', 'error'].includes(s.kind) || s.kind === 'search' && gitProbe(s),
  ).length;
  const commandText = commands
    ? tr('运行 {0} 条命令', commands === 1 ? 'Ran 1 command' : 'Ran {0} commands', { 0: commands })
    : '';
  const readText = readFiles.size
    ? tr('读取 {0} 个文件', readFiles.size === 1 ? 'Read 1 file' : 'Read {0} files', { 0: readFiles.size })
    : '';
  const writes = steps.filter(
    (s) => s.action === 'changes_apply' && s.status === 'ok' && s.stats,
  );
  const stats = writes.reduce(
    (total, step) => ({
      additions: total.additions + (step.stats?.additions ?? 0),
      deletions: total.deletions + (step.stats?.deletions ?? 0),
    }),
    { additions: 0, deletions: 0 },
  );
  // Line counts are shown at the end of the summary line, not inside the sentence.
  const changeText = changed.size
    ? tr('修改 {0} 个文件', changed.size === 1 ? 'Changed 1 file' : 'Changed {0} files', { 0: changed.size })
    : '';
  const clauses = [
    { text: commandText, count: commands },
    { text: readText, count: readFiles.size },
    { text: changeText, count: changed.size },
    { text: tr('搜索 {0} 次', searches === 1 ? 'Searched once' : 'Searched {0} times', { 0: searches }), count: searches },
    { text: tr('列出 {0} 个目录', listings === 1 ? 'Listed 1 folder' : 'Listed {0} folders', { 0: listings }), count: listings },
    { text: tr('{0} 个浏览器操作', browsing === 1 ? '1 browser action' : '{0} browser actions', { 0: browsing }), count: browsing },
  ].filter((clause) => clause.count);
  // Keep the sentence to three clauses; anything past the second folds into "and N other actions".
  const parts: string[] = [];
  if (clauses.length + (other ? 1 : 0) > 3) {
    parts.push(...clauses.slice(0, 2).map((clause) => clause.text));
    const rest = clauses.slice(2).reduce((sum, clause) => sum + clause.count, other);
    parts.push(tr('以及 {0} 个其他操作', rest === 1 ? 'and 1 other action' : 'and {0} other actions', { 0: rest }));
  } else {
    parts.push(...clauses.map((clause) => clause.text));
    if (other) parts.push(tr('{0} 个其他操作', other === 1 ? '1 other action' : '{0} other actions', { 0: other }));
  }
  if (notExecuted) parts.push(tr('{0} 个未执行操作', notExecuted === 1 ? '1 action not executed' : '{0} actions not executed', { 0: notExecuted }));
  // One English sentence: only its first clause is capitalised ("Ran 2 commands, read 1 file").
  for (let index = 1; index < parts.length; index++)
    parts[index] = parts[index].charAt(0).toLowerCase() + parts[index].slice(1);
  if (!parts.length && !actions.length && steps.length)
    parts.push(tr('思考过程', 'Thinking'));
  return {
    text: parts.join(tr('，', ', ')),
    failed: steps.filter((s) => s.status === 'failed').length,
    waiting: steps.filter((s) => s.status === 'waiting').length,
    incomplete: steps.filter((s) => s.status === 'incomplete').length,
    running: steps.some((s) => s.status === 'running'),
    stats: writes.length ? stats : null,
  };
}
