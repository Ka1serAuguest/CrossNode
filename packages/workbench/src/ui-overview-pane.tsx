import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { read, toApiError, type ApiError, type Data } from './lib-api.ts';
import type { FileRef } from './lib-file-refs.ts';
import { useRoute } from './lib-hooks.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import { toast } from './lib-store.ts';
import type { NodeRecord, Project } from './lib-types.ts';
import { shortWorktreeBranch, type GitSummaryData, type WorkspaceSummary } from './sessions/WorktreeControl.tsx';
import { useConversationChanges } from './ui-changes-card.tsx';
import { CodexMcpOAuthAction, CodexMcpReloadAction, useResumeCodexMcpOAuth } from './ui-codex-mcp-actions.tsx';
import {
  deriveGitStatusStats,
  GitCommitDialog,
  localizeCommitBlockReason,
  readGitStatusWithStats,
  type GitRepoState,
  type GitStatusWithStats,
} from './ui-git-commit-dialog.tsx';
import { Icon } from './ui-icons.tsx';
import type { Plan } from './lib-plan.ts';
import { PlanCard } from './ui-plan.tsx';
import { NativeSubagentEmbeddedSection, type OverviewSubagentsState } from './ui-native-subagents.tsx';
import { OverviewContextSection, type OverviewFocusRequest } from './ui-overview-context.tsx';
import { COMPACT_MODE_PREF_KEY, readCompactMode, serializeStoredCompactMode } from './lib-cc-compact.ts';
import { MAX_COMPACT_INSTRUCTIONS, type CompactMode } from './lib-handoff-view.ts';
import { SmoothHeight } from './ui-smooth-height.tsx';
import { DiffStats } from './ui-steps.tsx';
import type { ChangesPaneRequest } from './ui-task-browser.tsx';
import { Tip } from './ui-tip.tsx';
import './styles-overview.css';

export type OverviewHostConfig = {
  project: Project;
  conversationId?: string | null;
  teamConversationId?: string | null;
  workspaceId?: string | null;
  boundWorkspace?: WorkspaceSummary | null;
  worktreeRemoved?: boolean;
  provider?: string | null;
  model?: string | null;
  agentProfileId?: string | null;
  extensionIds?: string[];
  disabledExtensionIds?: string[];
  active?: boolean;
  readOnly?: boolean;
  readOnlyReason?: string | null;
  refreshKey?: string | number;
  onOpenWorktreeDialog?: () => void;
  compact?: { disabled: boolean; run: OverviewCompactRun } | null;
  /**
   * False for a brand-new conversation before its first message is sent; the Overview then
   * waits to auto-open until the user actually sends something. Undefined means started.
   */
  started?: boolean;
  /** The live turn's plan; the Overview renders nothing at all while it has no items. */
  plan?: Plan | null;
  planLive?: boolean;
  /** Custom `runtime_options.auto_compact` threshold, and the saver that persists it. */
  autoCompact?: {
    option: OverviewAutoCompactOption | null;
    disabled?: boolean;
    save: (next: OverviewAutoCompactOption) => unknown;
  } | null;
};

/** `runtime_options.auto_compact` exactly as the coordinator's `autoCompactOptionSchema` accepts it. */
export type OverviewAutoCompactOption = {
  mode: 'default' | 'off' | 'window';
  window_tokens?: number | null;
};

export type OverviewPaneProps = {
  host?: OverviewHostConfig | null;
  subagents?: OverviewSubagentsState | null;
  projectId: string;
  workspaceId?: string | null;
  changesRequest?: ChangesPaneRequest | null;
  panelActions?: ReactNode;
  hideHeader?: boolean;
  /** Scrolls a section into view, e.g. the context section for /context. */
  focusRequest?: OverviewFocusRequest | null;
  onOpenChanges?: (req: ChangesPaneRequest) => void;
  onOpenFiles?: () => void;
  onOpenFile?: (ref: FileRef) => void;
  onOpenExternal?: (action: 'reveal' | 'editor') => void;
};

type InspectData = Data<'projects.inspect'>;
type McpStatusData = Data<'conversations.mcp.status'>;
type ExtensionPreviewData = Data<'extensions.preview'>;
type ExtensionProvider = 'claude' | 'codex' | 'dsh' | 'antigravity' | 'minimax' | 'zcode' | 'grok';

const VALID_EXTENSION_PROVIDERS = new Set<ExtensionProvider>([
  'claude',
  'codex',
  'dsh',
  'antigravity',
  'minimax',
  'zcode',
  'grok',
]);

export const OVERVIEW_CACHE_MAX_ENTRIES = 64;
export const CONNECTORS_CACHE_TTL_MS = 30_000;

export class OverviewLruCache<K, V> {
  private readonly entries = new Map<K, V>();
  readonly maxEntries: number;
  constructor(maxEntries = OVERVIEW_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }
  get size(): number {
    return this.entries.size;
  }
  has(key: K): boolean {
    return this.entries.has(key);
  }
  get(key: K): V | undefined {
    if (!this.entries.has(key)) return undefined;
    const value = this.entries.get(key) as V;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }
  set(key: K, value: V): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, value);
  }
  delete(key: K): boolean {
    return this.entries.delete(key);
  }
  clear(): void {
    this.entries.clear();
  }
}

export class OverviewTtlLruCache<K, V> {
  private readonly cache: OverviewLruCache<K, { data: V; at: number }>;
  readonly ttlMs: number;
  constructor(maxEntries = OVERVIEW_CACHE_MAX_ENTRIES, ttlMs = CONNECTORS_CACHE_TTL_MS) {
    this.cache = new OverviewLruCache(maxEntries);
    this.ttlMs = ttlMs;
  }
  get size(): number {
    return this.cache.size;
  }
  peek(key: K, now = Date.now()): { data: V; fresh: boolean } | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    return { data: entry.data, fresh: now - entry.at < this.ttlMs };
  }
  set(key: K, data: V, now = Date.now()): void {
    this.cache.set(key, { data, at: now });
  }
  delete(key: K): boolean {
    return this.cache.delete(key);
  }
  clear(): void {
    this.cache.clear();
  }
}

// Bounded in-memory LRU caches so tab/conversation switching renders immediately without flicker or unbounded growth.
const inspectCache = new OverviewLruCache<string, InspectData>(OVERVIEW_CACHE_MAX_ENTRIES);
const gitSummaryCache = new OverviewLruCache<string, GitSummaryData>(OVERVIEW_CACHE_MAX_ENTRIES);
const gitStatusCache = new OverviewLruCache<string, GitStatusWithStats>(OVERVIEW_CACHE_MAX_ENTRIES);
const extPreviewCache = new OverviewTtlLruCache<string, ExtensionPreviewData>(
  OVERVIEW_CACHE_MAX_ENTRIES,
  CONNECTORS_CACHE_TTL_MS,
);
const mcpStatusCache = new OverviewTtlLruCache<string, McpStatusData>(
  OVERVIEW_CACHE_MAX_ENTRIES,
  CONNECTORS_CACHE_TTL_MS,
);
let nodesCache: { data: NodeRecord[]; at: number } | null = null;
const NODES_CACHE_TTL_MS = 60_000;

function isLocalNodeId(nodeId: string | undefined): boolean {
  return !nodeId || nodeId === 'local' || nodeId.startsWith('local-');
}

function splitDirectoryDisplay(fullPath: string): { basename: string; parent: string } {
  const normalized = fullPath.replace(/[\\/]+$/, '');
  if (!normalized) return { basename: fullPath || '—', parent: '' };
  const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (idx < 0) return { basename: normalized, parent: '' };
  const basename = normalized.slice(idx + 1) || normalized;
  const parent = normalized.slice(0, idx);
  return { basename, parent };
}

function formatPlatform(platform?: string, arch?: string): string {
  const osName =
    platform === 'win32'
      ? 'Windows'
      : platform === 'darwin'
        ? 'macOS'
        : platform === 'linux'
          ? 'Linux'
          : platform ?? '';
  if (!osName) return '';
  return arch ? `${osName} · ${arch}` : osName;
}

type NormalizedBranch = {
  isGitRepo: boolean;
  branchName: string | null;
  oid: string | null;
  detached: boolean;
  unborn: boolean;
  ahead: number | null;
  behind: number | null;
  conflicted: boolean;
  inProgressOperation: string | null;
};

function normalizeBranchInfo(
  summary: GitSummaryData | undefined,
  projectSummary: Project['git_summary'],
  repoState: GitRepoState | undefined,
): NormalizedBranch {
  if (summary) {
    return {
      isGitRepo: summary.is_git_repo,
      branchName: repoState?.branch ?? summary.branch?.head ?? null,
      oid: repoState?.oid ?? summary.branch?.oid ?? null,
      detached: repoState?.detached ?? Boolean(summary.branch?.detached),
      unborn: repoState?.unborn ?? Boolean(summary.branch?.unborn || summary.state === 'unborn'),
      ahead: repoState?.ahead ?? summary.branch?.ahead ?? null,
      behind: repoState?.behind ?? summary.branch?.behind ?? null,
      conflicted: repoState?.conflicted ?? (summary.state === 'conflicted' || (summary.counts?.conflicted ?? 0) > 0),
      inProgressOperation: repoState?.in_progress_operation ?? summary.in_progress_operation ?? null,
    };
  }
  if (projectSummary) {
    return {
      isGitRepo: projectSummary.is_git_repo,
      branchName: repoState?.branch ?? projectSummary.head_ref ?? null,
      oid: repoState?.oid ?? projectSummary.head_oid ?? null,
      detached: repoState?.detached ?? projectSummary.detached,
      unborn: repoState?.unborn ?? (projectSummary.unborn || projectSummary.state === 'unborn'),
      ahead: repoState?.ahead ?? projectSummary.ahead ?? null,
      behind: repoState?.behind ?? projectSummary.behind ?? null,
      conflicted: repoState?.conflicted ?? (projectSummary.state === 'conflicted' || projectSummary.counts.conflicted > 0),
      inProgressOperation: repoState?.in_progress_operation ?? null,
    };
  }
  return {
    isGitRepo: Boolean(repoState),
    branchName: repoState?.branch ?? null,
    oid: repoState?.oid ?? null,
    detached: Boolean(repoState?.detached),
    unborn: Boolean(repoState?.unborn),
    ahead: repoState?.ahead ?? null,
    behind: repoState?.behind ?? null,
    conflicted: Boolean(repoState?.conflicted),
    inProgressOperation: repoState?.in_progress_operation ?? null,
  };
}

/** Fallback single-row Changes display for non-Git folders, aligned with the Git Changes row. */
function OverviewNonGitChangesRow({
  changesRequest,
  onOpenChanges,
}: {
  changesRequest: ChangesPaneRequest;
  onOpenChanges?: (req: ChangesPaneRequest) => void;
}) {
  useLocale();
  const changes = useConversationChanges({
    conversationId: changesRequest.conversationId,
    team: changesRequest.team,
    sessionId: changesRequest.sessionId,
    projectId: changesRequest.projectId,
    active: changesRequest.active,
    refreshKey: changesRequest.refreshKey,
  });
  const rawFiles = changes.data?.files;
  const files = rawFiles ?? [];
  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    let hasAdd = false;
    let hasDel = false;
    for (const file of rawFiles ?? []) {
      if (typeof file.additions === 'number') {
        additions += file.additions;
        hasAdd = true;
      }
      if (typeof file.deletions === 'number') {
        deletions += file.deletions;
        hasDel = true;
      }
    }
    return {
      additions: hasAdd ? additions : 0,
      deletions: hasDel ? deletions : 0,
    };
  }, [rawFiles]);

  return (
    <div className="overview-changes-row">
      <button
        type="button"
        className="overview-changes-stat-btn"
        onClick={() => onOpenChanges?.(changesRequest)}
        disabled={!onOpenChanges}
        title={
          files.length > 0
            ? tr(`查看本会话修改的 ${files.length} 个文件`, `View ${files.length} files modified in this chat`)
            : tr('查看本会话文件变更', 'View conversation file changes')
        }
      >
        <Icon name="diff" size={16} className="overview-changes-icon" />
        {files.length > 0 ? (
          <DiffStats additions={totals.additions} deletions={totals.deletions} />
        ) : changes.loading ? (
          <span className="overview-changes-muted">{tr('读取中…', 'Loading…')}</span>
        ) : (
          <span className="overview-changes-muted">{tr('暂无变更', 'No changes')}</span>
        )}
      </button>
    </div>
  );
}

type ConnectorDisplayItem = {
  key: string;
  kind: 'mcp' | 'skill';
  name: string;
  status?: 'connected' | 'warn' | 'bad' | 'disabled';
  /** Live native MCP status; set only for servers reported by the running Agent. */
  mcpStatus?: McpStatusData['servers'][number]['status'];
  tooltip: string;
};

function mapNativeMcpStatus(
  status: McpStatusData['servers'][number]['status'],
): ConnectorDisplayItem['status'] {
  switch (status) {
    case 'connected':
      return 'connected';
    case 'needs-auth':
    case 'pending':
      return 'warn';
    case 'failed':
      return 'bad';
    case 'disabled':
      return 'disabled';
    default:
      return undefined;
  }
}

function localizedMcpStatus(status: McpStatusData['servers'][number]['status']): string {
  switch (status) {
    case 'connected':
      return tr('已连接', 'Connected');
    case 'needs-auth':
      return tr('需要授权', 'Needs authorization');
    case 'pending':
      return tr('连接中', 'Connecting');
    case 'failed':
      return tr('连接失败', 'Failed');
    case 'disabled':
      return tr('已禁用', 'Disabled');
    default:
      return tr('状态未知', 'Unknown');
  }
}

function formatInProgressOperation(op: string): string {
  switch (op) {
    case 'merge':
      return tr('合并中', 'Merging');
    case 'rebase':
      return tr('变基中', 'Rebasing');
    case 'cherry_pick':
      return tr('遴选中', 'Cherry-picking');
    case 'revert':
      return tr('还原中', 'Reverting');
    case 'bisect':
      return tr('二分排查中', 'Bisecting');
    default:
      return tr('操作进行中', 'In progress');
  }
}

export type OverviewCompactRun = (options: { mode: CompactMode; instructions: string }) => unknown;

function OverviewCompact({ config, active }: { config: NonNullable<OverviewHostConfig['compact']>; active: boolean }) {
  const [mode, setMode] = useState(readCompactMode);
  const [focus, setFocus] = useState(false);
  const [instructions, setInstructions] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const run = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const accepted = await config.run({ mode, instructions: focus ? instructions.trim() : '' });
      if (!accepted) setFailed(true);
      else {
        setInstructions('');
        setFocus(false);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="overview-compact" role="group" aria-label={tr('压缩上下文', 'Compact context')}>
      <div className="overview-compact-row">
        <select className="input" value={mode} disabled={busy} aria-label={tr('压缩引擎', 'Compact engine')}
          onChange={(event) => {
            const next = event.currentTarget.value as CompactMode;
            setMode(next);
            try { localStorage.setItem(COMPACT_MODE_PREF_KEY, serializeStoredCompactMode(next)); }
            catch { /* The explicit mode still works with storage disabled. */ }
          }}>
          <option value="auto">{tr('自动', 'Auto')}</option>
          <option value="native">{tr('原生 /compact', 'Native /compact')}</option>
          <option value="crossnode_cc">{tr('CC 9段结构化', 'CC 9 sections')}</option>
        </select>
        <button type="button" className="overview-compact-focus" aria-expanded={focus} disabled={busy}
          onClick={() => setFocus(!focus)}>{tr('压缩重点', 'Focus')}</button>
        <button type="button" className="ctx-compact-btn" disabled={config.disabled || active || busy}
          title={active ? tr('回复结束后可以压缩', 'Available after the reply') : tr('压缩上下文', 'Compact context')}
          onClick={() => void run()}>{busy ? tr('压缩中…', 'Compacting…') : tr('压缩会话', 'Compact')}</button>
      </div>
      {focus && <textarea className="input" rows={2} autoFocus disabled={busy}
        aria-label={tr('压缩重点', 'Compact focus')} placeholder={tr('需要保留的决策、文件或待办…', 'Decisions, files or tasks to keep…')}
        maxLength={MAX_COMPACT_INSTRUCTIONS} value={instructions} onChange={event => setInstructions(event.currentTarget.value)} />}
      {failed && <span className="err" role="alert">{tr('压缩未启动，请查看会话提示。', 'Could not start compaction. Check the conversation.')}</span>}
    </div>
  );
}

/** Bounds mirror `autoCompactOptionSchema` in `packages/agent-host/src/inference-options.ts`. */
const AUTO_COMPACT_MIN_TOKENS = 16_000;
const AUTO_COMPACT_MAX_TOKENS = 2_000_000;
const AUTO_COMPACT_FALLBACK_TOKENS = 200_000;

function autoCompactTokensValid(tokens: number): boolean {
  return Number.isInteger(tokens) && tokens >= AUTO_COMPACT_MIN_TOKENS && tokens <= AUTO_COMPACT_MAX_TOKENS;
}

/**
 * 自动压缩门槛: the custom `runtime_options.auto_compact` threshold, next to the context reading.
 * `default` and `off` are provider-native; `window` is enforced by the Coordinator host.
 */
function OverviewAutoCompact({ config }: { config: NonNullable<OverviewHostConfig['autoCompact']> }) {
  useLocale();
  const option = config.option ?? null;
  const mode = option?.mode ?? 'default';
  const [tokens, setTokens] = useState(String(option?.window_tokens ?? AUTO_COMPACT_FALLBACK_TOKENS));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setTokens(String(option?.window_tokens ?? AUTO_COMPACT_FALLBACK_TOKENS));
  }, [option?.window_tokens, mode]);
  const parsed = Number(tokens);
  const valid = mode !== 'window' || autoCompactTokensValid(parsed);
  const commit = (next: OverviewAutoCompactOption) => {
    setBusy(true);
    void Promise.resolve()
      .then(() => config.save(next))
      .finally(() => setBusy(false));
  };
  return (
    <div className="overview-autocompact" role="group" aria-label={tr('自动压缩门槛', 'Auto-compact threshold')}>
      <span className="overview-autocompact-label">{tr('自动压缩门槛', 'Auto-compact threshold')}</span>
      <div className="overview-autocompact-row">
        <select
          className="input overview-autocompact-mode"
          value={mode}
          disabled={config.disabled || busy}
          onChange={(event) => {
            const value = event.currentTarget.value as OverviewAutoCompactOption['mode'];
            if (value !== 'window') {
              commit({ mode: value });
              return;
            }
            const next = Number(tokens);
            commit({
              mode: 'window',
              window_tokens: autoCompactTokensValid(next) ? next : AUTO_COMPACT_FALLBACK_TOKENS,
            });
          }}
        >
          <option value="default">{tr('默认', 'Default')}</option>
          <option value="off">{tr('关闭', 'Off')}</option>
          <option value="window">{tr('自定义', 'Custom')}</option>
        </select>
        {mode === 'window' ? (
          <input
            className="input mono overview-autocompact-tokens"
            type="number"
            min={AUTO_COMPACT_MIN_TOKENS}
            max={AUTO_COMPACT_MAX_TOKENS}
            step={1000}
            value={tokens}
            disabled={config.disabled || busy}
            aria-label={tr('自动压缩窗口（token）', 'Auto-compact window (tokens)')}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setTokens(value);
            }}
            onBlur={() => {
              if (valid) commit({ mode: 'window', window_tokens: parsed });
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || !valid) return;
              event.preventDefault();
              commit({ mode: 'window', window_tokens: parsed });
            }}
          />
        ) : null}
      </div>
      {mode === 'window' && !valid ? (
        <p className="overview-autocompact-hint" role="status">
          {tr(
            `需为 ${AUTO_COMPACT_MIN_TOKENS}–${AUTO_COMPACT_MAX_TOKENS} 的整数 token`,
            `Must be a whole number of tokens between ${AUTO_COMPACT_MIN_TOKENS} and ${AUTO_COMPACT_MAX_TOKENS}`,
          )}
        </p>
      ) : null}
    </div>
  );
}

export function OverviewPane({
  host,
  subagents,
  projectId,
  workspaceId,
  changesRequest,
  panelActions,
  hideHeader = false,
  focusRequest,
  onOpenChanges,
  onOpenFiles,
  onOpenFile,
  onOpenExternal,
}: OverviewPaneProps) {
  useLocale();
  const [, go] = useRoute();

  const project = host?.project;
  const effectiveProjectId = project?.id || projectId;
  const effectiveWorkspaceId = host?.workspaceId ?? workspaceId ?? null;
  const checkoutKey = `${effectiveProjectId}:${effectiveWorkspaceId ?? 'primary'}`;
  const isLocal = isLocalNodeId(project?.node_id);

  // Collapsible states: Connectors expanded by default.
  const [connectorsExpanded, setConnectorsExpanded] = useState(true);
  const [commitOpen, setCommitOpen] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [manualTick, setManualTick] = useState(0);
  const forceGitRefreshRef = useRef(false);
  const [gitOnlyTick, setGitOnlyTick] = useState(0);

  // Environment: inspect & remote nodes
  const [inspectData, setInspectData] = useState<InspectData | undefined>(() =>
    inspectCache.get(effectiveProjectId),
  );
  const [nodes, setNodes] = useState<NodeRecord[]>(() => nodesCache?.data ?? []);

  // Git summary & status
  const [gitSummary, setGitSummary] = useState<GitSummaryData | undefined>(() =>
    gitSummaryCache.get(checkoutKey),
  );
  const [gitStatus, setGitStatus] = useState<GitStatusWithStats | undefined>(() =>
    gitStatusCache.get(checkoutKey),
  );
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState<ApiError | null>(null);

  // Connectors keys & independent states (native MCP status vs fast local Crossnode extensions preview)
  const validExtensionProvider =
    host?.provider && VALID_EXTENSION_PROVIDERS.has(host.provider as ExtensionProvider)
      ? (host.provider as ExtensionProvider)
      : null;
  const extensionAgentProfileId = host?.agentProfileId ?? undefined;
  const extensionIdsKey = host?.extensionIds ? host.extensionIds.join(',') : '__default__';
  const disabledExtensionIdsKey = (host?.disabledExtensionIds ?? []).join(',');
  const extPreviewKey =
    effectiveProjectId && validExtensionProvider && extensionAgentProfileId
      ? `${effectiveProjectId}\0${validExtensionProvider}\0${extensionAgentProfileId}\0${extensionIdsKey}\0${disabledExtensionIdsKey}`
      : null;
  const mcpConversationId = host?.conversationId ?? null;

  const [mcpStatus, setMcpStatus] = useState<McpStatusData | null>(() =>
    mcpConversationId ? (mcpStatusCache.peek(mcpConversationId)?.data ?? null) : null,
  );
  const [extPreview, setExtPreview] = useState<ExtensionPreviewData | null>(() =>
    extPreviewKey ? (extPreviewCache.peek(extPreviewKey)?.data ?? null) : null,
  );
  const [extPreviewLoading, setExtPreviewLoading] = useState(false);
  const [mcpStatusLoading, setMcpStatusLoading] = useState(false);
  const lastExtManualTickRef = useRef(0);
  const lastMcpManualTickRef = useRef(0);
  // Codex MCP actions refresh only the live MCP status, not the whole overview.
  const [mcpRefreshTick, setMcpRefreshTick] = useState(0);
  const lastMcpRefreshTickRef = useRef(0);
  const refreshMcpStatus = useCallback(() => setMcpRefreshTick((n) => n + 1), []);
  const codexMcp = host?.provider === 'codex';

  // Sync cached values when switching project/workspace
  useEffect(() => {
    setInspectData(inspectCache.get(effectiveProjectId));
  }, [effectiveProjectId]);

  useEffect(() => {
    setGitSummary(gitSummaryCache.get(checkoutKey));
    setGitStatus(gitStatusCache.get(checkoutKey));
    setGitError(null);
  }, [checkoutKey]);

  // Trigger git refresh when a turn completes (active transitions true -> false) or refreshKey changes
  const prevActiveRef = useRef(Boolean(host?.active));
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = Boolean(host?.active);
    if (wasActive && !host?.active) {
      forceGitRefreshRef.current = true;
      setGitOnlyTick((n) => n + 1);
    }
  }, [host?.active]);

  const prevRefreshKeyRef = useRef(host?.refreshKey);
  const refreshDebounceRef = useRef<number | null>(null);
  useEffect(() => {
    if (prevRefreshKeyRef.current !== host?.refreshKey) {
      prevRefreshKeyRef.current = host?.refreshKey;
      if (refreshDebounceRef.current !== null) {
        window.clearTimeout(refreshDebounceRef.current);
      }
      refreshDebounceRef.current = window.setTimeout(() => {
        refreshDebounceRef.current = null;
        forceGitRefreshRef.current = true;
        setGitOnlyTick((n) => n + 1);
      }, 500);
    }
  }, [host?.refreshKey]);
  useEffect(() => {
    return () => {
      if (refreshDebounceRef.current !== null) {
        window.clearTimeout(refreshDebounceRef.current);
      }
    };
  }, []);

  // 1. Load projects.inspect (for local hostname/platform/arch) when project is open
  useEffect(() => {
    if (!effectiveProjectId || project?.open === false) return;
    if (manualTick === 0 && inspectCache.has(effectiveProjectId)) {
      setInspectData(inspectCache.get(effectiveProjectId));
      return;
    }
    const controller = new AbortController();
    read('projects.inspect', { project_id: effectiveProjectId }, controller.signal).then(
      (data) => {
        if (controller.signal.aborted) return;
        inspectCache.set(effectiveProjectId, data);
        setInspectData(data);
      },
      () => {
        /* Inspect is best-effort enrichment for hostname/OS; keep UI resilient. */
      },
    );
    return () => controller.abort();
  }, [effectiveProjectId, project?.open, manualTick]);

  // 2. Load nodes.list only for remote execution nodes
  useEffect(() => {
    if (isLocal) return;
    if (manualTick === 0 && nodesCache && Date.now() - nodesCache.at < NODES_CACHE_TTL_MS) {
      setNodes(nodesCache.data);
      return;
    }
    const controller = new AbortController();
    read('nodes.list', {}, controller.signal).then(
      (list) => {
        if (controller.signal.aborted) return;
        nodesCache = { data: list, at: Date.now() };
        setNodes(list);
      },
      () => {
        /* Keep graceful fallback if nodes.list is unavailable. */
      },
    );
    return () => controller.abort();
  }, [isLocal, manualTick]);

  // 3. Load git.summary + git.status (with include_stats: true)
  const knownGitRepoRef = useRef<boolean>(false);
  knownGitRepoRef.current = Boolean(
    gitSummaryCache.get(checkoutKey)?.is_git_repo ?? project?.git_summary?.is_git_repo,
  );
  useEffect(() => {
    if (!effectiveProjectId) return;
    const controller = new AbortController();
    const shouldBypassCache = forceGitRefreshRef.current;
    forceGitRefreshRef.current = false;
    setGitLoading(true);
    setGitError(null);

    const loadGit = async () => {
      try {
        const wsPayload = effectiveWorkspaceId ? { workspace_id: effectiveWorkspaceId } : {};
        if (knownGitRepoRef.current) {
          const [summary, statusData] = await Promise.all([
            read(
              'git.summary',
              {
                project_id: effectiveProjectId,
                ...wsPayload,
                refresh: shouldBypassCache,
              },
              controller.signal,
            ),
            readGitStatusWithStats(
              {
                project_id: effectiveProjectId,
                ...wsPayload,
                include_stats: true,
              },
              controller.signal,
            ).catch((err) => {
              if (controller.signal.aborted) throw err;
              return { __statusError: err as unknown };
            }),
          ]);
          if (controller.signal.aborted) return;
          gitSummaryCache.set(checkoutKey, summary);
          setGitSummary(summary);
          if (!summary.is_git_repo) {
            gitStatusCache.delete(checkoutKey);
            setGitStatus(undefined);
            setGitLoading(false);
            return;
          }
          if ('__statusError' in statusData) {
            throw statusData.__statusError;
          }
          gitStatusCache.set(checkoutKey, statusData);
          setGitStatus(statusData);
          setGitLoading(false);
          return;
        }
        const summary = await read(
          'git.summary',
          {
            project_id: effectiveProjectId,
            ...wsPayload,
            refresh: shouldBypassCache,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        gitSummaryCache.set(checkoutKey, summary);
        setGitSummary(summary);
        if (!summary.is_git_repo) {
          gitStatusCache.delete(checkoutKey);
          setGitStatus(undefined);
          setGitLoading(false);
          return;
        }
        const statusData = await readGitStatusWithStats(
          {
            project_id: effectiveProjectId,
            ...wsPayload,
            include_stats: true,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        gitStatusCache.set(checkoutKey, statusData);
        setGitStatus(statusData);
        setGitLoading(false);
      } catch (caught) {
        if (controller.signal.aborted) return;
        setGitError(toApiError(caught));
        setGitLoading(false);
      }
    };
    void loadGit();
    return () => controller.abort();
  }, [effectiveProjectId, effectiveWorkspaceId, checkoutKey, manualTick, gitOnlyTick]);

  // 4a. Load fast local Crossnode extensions preview independently (never blocked by slow MCP status)
  const extensionSelectionRef = useRef({
    extensionIds: host?.extensionIds,
    disabledExtensionIds: host?.disabledExtensionIds,
  });
  extensionSelectionRef.current = {
    extensionIds: host?.extensionIds,
    disabledExtensionIds: host?.disabledExtensionIds,
  };
  useEffect(() => {
    const isManualRefresh = manualTick !== lastExtManualTickRef.current;
    lastExtManualTickRef.current = manualTick;
    if (!extPreviewKey || !validExtensionProvider || !extensionAgentProfileId) {
      setExtPreview(null);
      setExtPreviewLoading(false);
      return;
    }
    const cached = extPreviewCache.peek(extPreviewKey);
    setExtPreview(cached?.data ?? null);
    if (!isManualRefresh && cached?.fresh) {
      setExtPreviewLoading(false);
      return;
    }
    const controller = new AbortController();
    // Stale-while-revalidate: keep cached items visible while refreshing in background.
    setExtPreviewLoading(!cached);
    const { extensionIds, disabledExtensionIds } = extensionSelectionRef.current;
    read(
      'extensions.preview',
      {
        project_id: effectiveProjectId,
        session_id: 'overview-preview',
        provider: validExtensionProvider,
        agent_profile_id: extensionAgentProfileId,
        ...(extensionIds !== undefined ? { extension_ids: extensionIds } : {}),
        disabled_extension_ids: disabledExtensionIds ?? [],
      },
      controller.signal,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        extPreviewCache.set(extPreviewKey, data);
        setExtPreview(data);
        setExtPreviewLoading(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        if (!cached) setExtPreview(null);
        setExtPreviewLoading(false);
      });
    return () => controller.abort();
  }, [
    effectiveProjectId,
    extPreviewKey,
    validExtensionProvider,
    extensionAgentProfileId,
    manualTick,
  ]);

  // 4b. Load live runtime MCP status independently with stale-while-revalidate caching
  useEffect(() => {
    const isManualRefresh =
      manualTick !== lastMcpManualTickRef.current || mcpRefreshTick !== lastMcpRefreshTickRef.current;
    lastMcpManualTickRef.current = manualTick;
    lastMcpRefreshTickRef.current = mcpRefreshTick;
    if (!mcpConversationId) {
      setMcpStatus(null);
      setMcpStatusLoading(false);
      return;
    }
    const cached = mcpStatusCache.peek(mcpConversationId);
    setMcpStatus(cached?.data ?? null);
    if (!isManualRefresh && cached?.fresh) {
      setMcpStatusLoading(false);
      return;
    }
    const controller = new AbortController();
    setMcpStatusLoading(true);
    read('conversations.mcp.status', { conversation_id: mcpConversationId }, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        mcpStatusCache.set(mcpConversationId, data);
        setMcpStatus(data);
        setMcpStatusLoading(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        if (!cached) setMcpStatus(null);
        setMcpStatusLoading(false);
      });
    return () => controller.abort();
  }, [mcpConversationId, manualTick, mcpRefreshTick]);
  useResumeCodexMcpOAuth(codexMcp ? mcpStatus : null, refreshMcpStatus);

  const handleRefreshAll = useCallback(() => {
    forceGitRefreshRef.current = true;
    setManualTick((n) => n + 1);
    subagents?.onRefresh();
  }, [subagents]);

  const handleRefreshGit = useCallback(() => {
    forceGitRefreshRef.current = true;
    setGitOnlyTick((n) => n + 1);
  }, []);

  // Derived Environment view values
  const remoteNode = useMemo(
    () => (!isLocal && project?.node_id ? nodes.find((n) => n.id === project.node_id) : undefined),
    [isLocal, project?.node_id, nodes],
  );
  const machineName = isLocal
    ? inspectData?.node?.hostname || tr('本机工作站', 'Local workstation')
    : remoteNode?.name || remoteNode?.host || tr('远程节点', 'Remote node');
  const machineSub = isLocal ? tr('本机', 'Local') : remoteNode?.host || tr('远程', 'Remote');
  const platformSummary = formatPlatform(inspectData?.node?.platform, inspectData?.node?.arch);
  const machineTooltip = [
    machineName,
    platformSummary,
    project?.node_id,
  ]
    .filter(Boolean)
    .join(' · ');

  const displayRoot = host?.boundWorkspace?.code_root ?? project?.root ?? '';
  const dirParts = useMemo(() => splitDirectoryDisplay(displayRoot), [displayRoot]);

  const handleCopyPath = useCallback(() => {
    if (!displayRoot) return;
    void navigator.clipboard?.writeText(displayRoot).then(() => {
      setCopiedPath(true);
      toast(tr('已复制路径', 'Path copied'), 'ok');
      window.setTimeout(() => setCopiedPath(false), 1400);
    });
  }, [displayRoot]);

  // Derived Git view values
  const branchInfo = useMemo(
    () => normalizeBranchInfo(gitSummary, project?.git_summary, gitStatus?.repo_state),
    [gitSummary, project?.git_summary, gitStatus?.repo_state],
  );
  const gitStats = useMemo(
    () => (gitStatus ? deriveGitStatusStats(gitStatus) : null),
    [gitStatus],
  );
  const repoBlocker = localizeCommitBlockReason(gitStatus?.repo_state);
  const hasAnyGitChanges = Boolean(
    gitStats &&
      (gitStats.tracked_files > 0 || gitStats.untracked_files > 0 || gitStats.conflicted_files > 0),
  );
  const cleanWorkingTree = Boolean(gitStats && !hasAnyGitChanges);

  const commitDisabledReason = host?.readOnly
    ? host.readOnlyReason || tr('当前为只读模式，无法提交变更', 'Read-only mode — cannot commit changes')
    : host?.active
      ? tr('当前会话正在执行，请等待回复完成后再提交', 'Wait for the active turn to finish before committing')
      : repoBlocker
        ? repoBlocker.title
        : !gitStats
          ? tr('正在读取工作区变更', 'Loading working tree changes')
          : cleanWorkingTree
            ? tr('工作区暂无待提交改动', 'Working tree has no changes to commit')
            : null;

  const branchDisplay = branchInfo.branchName
    ? branchInfo.branchName.replace(/^refs\/heads\//, '')
    : branchInfo.detached && branchInfo.oid
      ? branchInfo.oid.slice(0, 7)
      : branchInfo.unborn
        ? tr('主分支', 'default')
        : 'HEAD';

  const worktreeBadgeLabel = host?.boundWorkspace
    ? host.worktreeRemoved
      ? tr('Worktree · 已移除', 'Worktree · Removed')
      : 'Worktree'
    : null;
  const worktreeTooltip = host?.boundWorkspace
    ? `${shortWorktreeBranch(host.boundWorkspace.branch_ref, host.boundWorkspace.id)} · ${host.boundWorkspace.code_root}`
    : undefined;

  const totalGitAdditions = gitStats
    ? gitStats.tracked_additions + (gitStats.untracked_additions ?? 0)
    : 0;
  const totalGitDeletions = gitStats ? gitStats.tracked_deletions : 0;
  const gitChangesTooltip = useMemo(() => {
    if (!gitStats) return tr('查看工作区变更', 'Inspect working tree changes');
    if (!hasAnyGitChanges) return tr('工作区干净，暂无未提交改动', 'Clean working tree');
    const parts = [
      gitStats.tracked_files > 0
        ? tr(
            `已跟踪 ${gitStats.tracked_files} 个文件 (+${gitStats.tracked_additions} −${gitStats.tracked_deletions})`,
            `${gitStats.tracked_files} tracked (+${gitStats.tracked_additions} −${gitStats.tracked_deletions})`,
          )
        : null,
      gitStats.untracked_files > 0
        ? tr(
            `未跟踪 ${gitStats.untracked_files} 个文件${(gitStats.untracked_additions ?? 0) > 0 ? ` (+${gitStats.untracked_additions})` : ''}`,
            `${gitStats.untracked_files} untracked${(gitStats.untracked_additions ?? 0) > 0 ? ` (+${gitStats.untracked_additions})` : ''}`,
          )
        : null,
      gitStats.binary_files > 0
        ? tr(`二进制 ${gitStats.binary_files} 个`, `${gitStats.binary_files} binary`)
        : null,
      gitStats.conflicted_files > 0
        ? tr(`冲突 ${gitStats.conflicted_files} 个`, `${gitStats.conflicted_files} conflicted`)
        : null,
      gitStats.truncated ? tr('大仓库统计已截断', 'Stats truncated for large repo') : null,
    ].filter(Boolean);
    return parts.join(' · ');
  }, [gitStats, hasAnyGitChanges]);

  const extensionIssueText = (() => {
    const issues = extPreview?.blocking_issues ?? [];
    if (extPreview && 'snapshot_bytes' in extPreview && typeof extPreview.snapshot_bytes === 'number' &&
        issues.some(issue => issue.code === 'EXTENSION_SNAPSHOT_LIMIT')) {
      const size = extPreview.snapshot_bytes.toLocaleString();
      return tr(
        `${extPreview.extension_count} 项扩展的快照共 ${size} 字节，超过 4 MiB`,
        `Snapshot for ${extPreview.extension_count} extensions exceeds 4 MiB (${size} bytes)`,
      );
    }
    if (extPreview && 'catalog_bytes' in extPreview && typeof extPreview.catalog_bytes === 'number' &&
        issues.some(issue => issue.code === 'MCP_CATALOG_LIMIT')) {
      const size = extPreview.catalog_bytes.toLocaleString();
      return tr(`MCP 工具目录共 ${size} 字节，超过 2 MiB`, `MCP catalog exceeds 2 MiB (${size} bytes)`);
    }
    return tr(
      `有 ${issues.length} 项扩展配置待处理`,
      `${issues.length} extension issue${issues.length === 1 ? '' : 's'} need attention`,
    );
  })();

  // Derived Connectors list (deduplicated)
  const { connectorItems, blockingIssues } = useMemo(() => {
    const items = new Map<string, ConnectorDisplayItem>();
    const issueByExtension = new Map<string, string>();
    const issues = extPreview?.blocking_issues ?? [];
    for (const issue of issues) {
      if (issue.extension_id && !issueByExtension.has(issue.extension_id)) {
        issueByExtension.set(issue.extension_id, issue.message);
      }
      if (issue.dependent_extension_id && !issueByExtension.has(issue.dependent_extension_id)) {
        issueByExtension.set(issue.dependent_extension_id, issue.message);
      }
    }

    for (const server of mcpStatus?.servers ?? []) {
      const dedupeKey = `mcp:${server.name.trim().toLowerCase()}`;
      items.set(dedupeKey, {
        key: dedupeKey,
        kind: 'mcp',
        name: server.name,
        status: mapNativeMcpStatus(server.status),
        mcpStatus: server.status,
        tooltip: `${server.name} · MCP (${server.source}) · ${localizedMcpStatus(server.status)}`,
      });
    }

    for (const record of extPreview?.snapshot?.extensions ?? extPreview?.preview_extensions ?? []) {
      const def = record.definition;
      const isSkill = def.kind === 'skill';
      const displayName = isSkill ? def.metadata.name : def.name;
      const dedupeKey = `${def.kind}:${displayName.trim().toLowerCase()}`;
      const dependencyIssue = isSkill
        ? def.metadata.required_mcp_ids
            .map((mcpId) => issueByExtension.get(mcpId))
            .find((msg): msg is string => Boolean(msg))
        : undefined;
      const issueMsg = issueByExtension.get(def.id) ?? dependencyIssue;
      const status: ConnectorDisplayItem['status'] = issueMsg
        ? 'bad'
        : !def.enabled
          ? 'disabled'
          : 'connected';
      if (!items.has(dedupeKey)) {
        items.set(dedupeKey, {
          key: `${dedupeKey}:${def.id}`,
          kind: def.kind,
          name: displayName,
          status,
          tooltip: [
            displayName,
            isSkill ? `Skill v${def.metadata.version}` : 'MCP',
            def.id,
            issueMsg,
          ]
            .filter(Boolean)
            .join(' · '),
        });
      }
    }

    return {
      connectorItems: [...items.values()],
      blockingIssues: issues,
    };
  }, [mcpStatus, extPreview]);

  const anyRefreshing = gitLoading || extPreviewLoading || mcpStatusLoading;

  return (
    <div className="overview-pane" aria-label={tr('概览', 'Overview')}>
      {!hideHeader ? (
        <div className="overview-pane-head">
          <span className="overview-pane-title">{tr('概览', 'Overview')}</span>
          <div className="overview-pane-head-tools">
            <Tip label={tr('刷新概览', 'Refresh overview')} side="bottom">
              <button
                type="button"
                className="overview-icon-btn"
                data-spinning={anyRefreshing ? 'true' : undefined}
                onClick={handleRefreshAll}
                aria-label={tr('刷新概览', 'Refresh overview')}
              >
                <Icon name="refresh" size={14} />
              </button>
            </Tip>
            {panelActions ? (
              <>
                <span className="overview-head-sep" aria-hidden="true" />
                <div className="task-browser-panel-actions">{panelActions}</div>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="overview-pane-body">
        {/* Section 1: Environment */}
        <section className="overview-section" aria-label={tr('环境', 'Environment')}>
          <div className="overview-section-head">
            <span className="overview-section-title">{tr('环境', 'Environment')}</span>
            <Tip label={tr('环境与工作区设置', 'Environment & workspace settings')} side="bottom">
              <button
                type="button"
                className="overview-icon-btn"
                onClick={() => go({ view: 'lab' })}
                aria-label={tr('环境与工作区设置', 'Environment & workspace settings')}
              >
                <Icon name="system" size={14} />
              </button>
            </Tip>
          </div>

          <div className="overview-rows">
            {/* Row 1: Machine / Node */}
            <div className="overview-row" title={machineTooltip}>
              <span className="overview-row-icon" aria-hidden="true">
                <Icon name={isLocal ? 'laptop' : 'nodes'} size={15} />
              </span>
              <span className="overview-row-main">
                <span className="overview-row-primary">{machineName}</span>
                {machineSub ? (
                  <>
                    <span className="overview-row-dot" aria-hidden="true">·</span>
                    <span className="overview-row-secondary">{machineSub}</span>
                  </>
                ) : null}
              </span>
              <span className="overview-row-end">
                <span
                  className="overview-status-dot"
                  data-status={project?.open === false ? 'closed' : 'open'}
                  title={
                    project?.open === false
                      ? tr('工作区未打开', 'Workspace closed')
                      : tr('工作区就绪', 'Workspace active')
                  }
                />
              </span>
            </div>

            {/* Row 2: Directory / Workspace */}
            {displayRoot ? (
              <div className="overview-row" title={displayRoot}>
                <span className="overview-row-icon" aria-hidden="true">
                  <Icon name="folder" size={15} />
                </span>
                <span className="overview-row-main">
                  <span className="overview-row-primary">{dirParts.basename}</span>
                  {dirParts.parent ? (
                    <span className="overview-row-secondary">{dirParts.parent}</span>
                  ) : null}
                </span>
                <span className="overview-row-actions">
                  <button
                    type="button"
                    className="overview-icon-btn"
                    onClick={handleCopyPath}
                    aria-label={tr('复制路径', 'Copy path')}
                    title={tr('复制路径', 'Copy path')}
                  >
                    <Icon name={copiedPath ? 'check' : 'copy'} size={13} />
                  </button>
                  {onOpenFiles ? (
                    <button
                      type="button"
                      className="overview-icon-btn"
                      onClick={onOpenFiles}
                      aria-label={tr('在文件面板中打开', 'Open in Files pane')}
                      title={tr('在文件面板中打开', 'Open in Files pane')}
                    >
                      <Icon name="folderOpen" size={13} />
                    </button>
                  ) : null}
                  {onOpenExternal ? (
                    <button
                      type="button"
                      className="overview-icon-btn"
                      onClick={() => onOpenExternal('reveal')}
                      aria-label={tr('在文件管理器中显示', 'Reveal in file manager')}
                      title={tr('在文件管理器中显示', 'Reveal in file manager')}
                    >
                      <Icon name="external" size={13} />
                    </button>
                  ) : null}
                </span>
              </div>
            ) : null}

            {/* Row 3: Git Branch / Worktree */}
            <div
              className="overview-row"
              title={
                branchInfo.isGitRepo
                  ? [
                      branchDisplay,
                      branchInfo.oid ? branchInfo.oid.slice(0, 10) : null,
                      worktreeTooltip,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : tr('当前目录不是 Git 仓库', 'Directory is not a Git repository')
              }
            >
              <span className="overview-row-icon" aria-hidden="true">
                <Icon name="branch" size={15} />
              </span>
              <span className="overview-row-main">
                {branchInfo.isGitRepo ? (
                  <>
                    <span className="overview-row-primary mono">{branchDisplay}</span>
                    {branchInfo.unborn ? (
                      <span className="overview-inline-tag">{tr('初始', 'Initial')}</span>
                    ) : null}
                    {branchInfo.detached ? (
                      <span className="overview-inline-tag" data-tone="warn">
                        {tr('游离 HEAD', 'Detached')}
                      </span>
                    ) : null}
                  </>
                ) : (
                  <span className="overview-row-primary muted">
                    {tr('非 Git 仓库', 'Not a Git repository')}
                  </span>
                )}
              </span>
              <span className="overview-row-end">
                {branchInfo.conflicted ? (
                  <span className="overview-inline-tag" data-tone="bad">
                    {tr('冲突', 'Conflict')}
                  </span>
                ) : branchInfo.inProgressOperation ? (
                  <span
                    className="overview-inline-tag"
                    data-tone="warn"
                    title={branchInfo.inProgressOperation}
                  >
                    {formatInProgressOperation(branchInfo.inProgressOperation)}
                  </span>
                ) : null}
                {((branchInfo.ahead ?? 0) > 0 || (branchInfo.behind ?? 0) > 0) ? (
                  <span
                    className="overview-ahead-behind"
                    title={tr(
                      `领先 ${branchInfo.ahead ?? 0} 个提交，落后 ${branchInfo.behind ?? 0} 个提交`,
                      `${branchInfo.ahead ?? 0} ahead, ${branchInfo.behind ?? 0} behind`,
                    )}
                  >
                    {(branchInfo.ahead ?? 0) > 0 ? <span>↑{branchInfo.ahead}</span> : null}
                    {(branchInfo.behind ?? 0) > 0 ? <span>↓{branchInfo.behind}</span> : null}
                  </span>
                ) : null}
                {worktreeBadgeLabel ? (
                  host?.onOpenWorktreeDialog ? (
                    <button
                      type="button"
                      className="overview-worktree-pill"
                      data-removed={host.worktreeRemoved ? 'true' : undefined}
                      onClick={host.onOpenWorktreeDialog}
                      title={worktreeTooltip}
                    >
                      {worktreeBadgeLabel}
                    </button>
                  ) : (
                    <span
                      className="overview-inline-tag"
                      data-tone={host?.worktreeRemoved ? 'warn' : undefined}
                      title={worktreeTooltip}
                    >
                      {worktreeBadgeLabel}
                    </span>
                  )
                ) : null}
              </span>
            </div>
          </div>
        </section>

        {/* Section 2: Changes (Claude Desktop aligned single-row layout) */}
        {branchInfo.isGitRepo || changesRequest ? (
          <section className="overview-section overview-section-changes" aria-label={tr('变更', 'Changes')}>
            <div className="overview-section-head">
              <span className="overview-section-title">{tr('变更', 'Changes')}</span>
              {branchInfo.isGitRepo ? (
                <Tip label={tr('刷新 Git 状态', 'Refresh Git status')} side="bottom">
                  <button
                    type="button"
                    className="overview-icon-btn overview-changes-refresh"
                    data-spinning={gitLoading ? 'true' : undefined}
                    onClick={handleRefreshGit}
                    aria-label={tr('刷新 Git 状态', 'Refresh Git status')}
                  >
                    <Icon name="refresh" size={13} />
                  </button>
                </Tip>
              ) : null}
            </div>

            {branchInfo.isGitRepo ? (
              <div className="overview-git-block">
                <div className="overview-changes-row">
                  <button
                    type="button"
                    className="overview-changes-stat-btn"
                    title={gitChangesTooltip}
                    disabled={Boolean(gitLoading && !gitStats)}
                    onClick={() => {
                      if (hasAnyGitChanges) {
                        setCommitOpen(true);
                      } else if (changesRequest && onOpenChanges) {
                        onOpenChanges(changesRequest);
                      }
                    }}
                  >
                    <Icon name="diff" size={16} className="overview-changes-icon" />
                    {gitLoading && !gitStats ? (
                      <span className="overview-changes-muted">{tr('读取中…', 'Loading…')}</span>
                    ) : cleanWorkingTree ? (
                      <span className="overview-changes-muted">{tr('工作区干净', 'Clean')}</span>
                    ) : gitStats ? (
                      <span
                        className="overview-changes-delta"
                        data-has-changes={hasAnyGitChanges ? 'true' : undefined}
                      >
                        <DiffStats additions={totalGitAdditions} deletions={totalGitDeletions} />
                      </span>
                    ) : (
                      <span className="overview-changes-muted">—</span>
                    )}
                  </button>

                  <Tip
                    label={
                      commitDisabledReason ??
                      tr('选择文件并提交到本地 Git', 'Select files and commit to Git')
                    }
                    side="bottom"
                  >
                    <button
                      type="button"
                      className="overview-commit-btn"
                      disabled={Boolean(commitDisabledReason)}
                      onClick={() => setCommitOpen(true)}
                    >
                      {tr('提交变更', 'Commit changes')}
                    </button>
                  </Tip>
                </div>

                {repoBlocker ? (
                  <div
                    className="overview-blocker-strip"
                    data-tone={repoBlocker.tone === 'bad' ? 'bad' : undefined}
                  >
                    <Icon name="alert" size={14} />
                    <span>{repoBlocker.title}</span>
                  </div>
                ) : null}

                {gitError ? (
                  <div className="overview-git-error">
                    <span>{tr('无法读取工作区状态', 'Unable to load Git status')}</span>
                    <button type="button" className="overview-quiet-link" onClick={handleRefreshGit}>
                      {tr('重试', 'Retry')}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : changesRequest ? (
              <OverviewNonGitChangesRow
                changesRequest={changesRequest}
                onOpenChanges={onOpenChanges}
              />
            ) : null}
          </section>
        ) : null}

        {/* Plan: only while the agent actually has steps — otherwise nothing at all is rendered. */}
        {host?.plan && host.plan.items.length > 0 ? (
          <section className="overview-section overview-section-plan" aria-label={tr('执行计划', 'Plan')}>
            <div className="overview-section-head">
              <span className="overview-section-title">{tr('执行计划', 'Plan')}</span>
            </div>
            <PlanCard plan={host.plan} live={host.planLive ?? Boolean(host.active)} variant="overview" />
          </section>
        ) : null}

        {/* Section 3: Context window (moved here from the status bar) */}
        <OverviewContextSection host={host} projectId={effectiveProjectId} focusRequest={focusRequest} />
        {host?.compact && (
          <OverviewCompact key={host.conversationId} config={host.compact} active={Boolean(host.active)} />
        )}
        {host?.autoCompact ? <OverviewAutoCompact config={host.autoCompact} /> : null}

        {/* Section 4: Connectors */}
        <section className="overview-section" aria-label={tr('连接器', 'Connectors')}>
          <div className="overview-section-head">
            <button
              type="button"
              className="overview-section-toggle"
              aria-expanded={connectorsExpanded}
              onClick={() => setConnectorsExpanded((prev) => !prev)}
            >
              <span className="overview-section-title">{tr('连接器', 'Connectors')}</span>
              {connectorItems.length > 0 ? (
                <span className="overview-section-count">{connectorItems.length}</span>
              ) : null}
              <Icon
                name="chev"
                size={12}
                className="overview-chev"
                data-open={connectorsExpanded ? 'true' : undefined}
              />
            </button>
            {codexMcp && mcpStatus ? (
              <CodexMcpReloadAction status={mcpStatus} onRefresh={refreshMcpStatus} />
            ) : null}
            <Tip label={tr('管理扩展与连接器', 'Manage extensions & connectors')} side="bottom">
              <button
                type="button"
                className="overview-icon-btn"
                onClick={() => go({ view: 'extensions' })}
                aria-label={tr('管理扩展与连接器', 'Manage extensions & connectors')}
              >
                <Icon name="extensions" size={14} />
              </button>
            </Tip>
          </div>

          <SmoothHeight>
            {connectorsExpanded ? (
              <div>
                {connectorItems.length > 0 ? (
                  <>
                    <div className="overview-connectors-list">
                      {connectorItems.map((item) => (
                        <div key={item.key} className="overview-connector-row" title={item.tooltip}>
                          <span className="overview-connector-badge" data-kind={item.kind} aria-hidden="true">
                            {item.kind === 'skill' ? 'S' : 'M'}
                          </span>
                          <span className="overview-connector-name">{item.name}</span>
                          {codexMcp && mcpStatus && item.kind === 'mcp' && item.mcpStatus ? (
                            <CodexMcpOAuthAction
                              status={mcpStatus}
                              server={item.name}
                              needsAuth={item.mcpStatus === 'needs-auth'}
                              onRefresh={refreshMcpStatus}
                            />
                          ) : null}
                          {item.status ? (
                            <span className="overview-status-dot" data-status={item.status} />
                          ) : null}
                        </div>
                      ))}
                    </div>
                    {mcpStatusLoading && !mcpStatus ? (
                      <div className="overview-connectors-empty" data-testid="overview-mcp-loading">
                        <span>{tr('正在检查实时 MCP 状态…', 'Checking live MCP status…')}</span>
                      </div>
                    ) : null}
                  </>
                ) : extPreviewLoading ? (
                  <div className="overview-connectors-empty">
                    <span>{tr('读取中…', 'Loading…')}</span>
                  </div>
                ) : mcpStatusLoading && blockingIssues.length === 0 ? (
                  <div className="overview-connectors-empty" data-testid="overview-mcp-loading">
                    <span>{tr('正在检查实时 MCP 状态…', 'Checking live MCP status…')}</span>
                    <button
                      type="button"
                      className="overview-quiet-link"
                      onClick={() => go({ view: 'extensions' })}
                    >
                      {tr('管理', 'Manage')}
                    </button>
                  </div>
                ) : blockingIssues.length === 0 ? (
                  <div className="overview-connectors-empty">
                    <span>{tr('当前会话未连接扩展', 'No active connectors')}</span>
                    <button
                      type="button"
                      className="overview-quiet-link"
                      onClick={() => go({ view: 'extensions' })}
                    >
                      {tr('管理', 'Manage')}
                    </button>
                  </div>
                ) : null}

                {blockingIssues.length > 0 ? (
                  <div
                    className="overview-connector-issue"
                    title={blockingIssues.map((i) => `${i.code}: ${i.message}`).join('\n')}
                  >
                    <Icon name="alert" size={14} />
                    <span>
                      {extensionIssueText}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </SmoothHeight>
        </section>

        {/* Section 4: Background Tasks / Native Subagents (unified right rail) */}
        {subagents && subagents.records.length > 0 ? (
          <NativeSubagentEmbeddedSection state={subagents} />
        ) : null}
      </div>

      <GitCommitDialog
        open={commitOpen}
        projectId={effectiveProjectId}
        workspaceId={effectiveWorkspaceId}
        workspaceLabel={
          host?.boundWorkspace
            ? shortWorktreeBranch(host.boundWorkspace.branch_ref, host.boundWorkspace.id)
            : null
        }
        conversationId={host?.conversationId ?? undefined}
        activeSession={Boolean(host?.active)}
        onOpenFile={
          onOpenFile
            ? (filePath) => {
                setCommitOpen(false);
                onOpenFile({ path: filePath });
              }
            : onOpenFiles
              ? () => {
                  setCommitOpen(false);
                  onOpenFiles();
                }
              : undefined
        }
        onClose={() => setCommitOpen(false)}
        onCommitted={() => {
          forceGitRefreshRef.current = true;
          setGitOnlyTick((n) => n + 1);
        }}
      />
    </div>
  );
}
