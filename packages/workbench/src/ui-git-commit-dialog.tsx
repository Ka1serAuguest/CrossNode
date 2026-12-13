import { useWordWrap } from './ui-word-wrap.tsx';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { mutate, newId, read, toApiError, type ApiError } from './lib-api.ts';
import { changeDiffLines, changePathParts } from './lib-changes-card.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import { toast } from './lib-store.ts';
import { FileTypeIcon } from './ui-file-icons.tsx';
import { Icon } from './ui-icons.tsx';
import { Button, Dialog, ErrorNote, Loading, Notice } from './ui-kit.tsx';
import { SmoothHeight } from './ui-smooth-height.tsx';
import { DiffStats } from './ui-steps.tsx';
import './styles-overview.css';

export interface GitStatusFileEntry {
  status: string;
  path: string;
  original_path: string | null;
  additions?: number | null;
  deletions?: number | null;
  binary?: boolean;
  staged?: boolean;
  unstaged?: boolean;
  untracked?: boolean;
  conflicted?: boolean;
}

export interface GitStatusStats {
  tracked_additions: number;
  tracked_deletions: number;
  untracked_additions?: number;
  tracked_files: number;
  staged_files: number;
  unstaged_files: number;
  untracked_files: number;
  conflicted_files: number;
  binary_files: number;
  truncated: boolean;
  unborn: boolean;
}

export interface GitRepoState {
  branch: string | null;
  oid: string | null;
  detached: boolean;
  unborn: boolean;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  in_progress_operation: string | null;
  conflicted: boolean;
  can_commit: boolean;
  commit_blocked_reason: string | null;
}

export interface GitStatusWithStats {
  checkout_id?: string;
  entries: GitStatusFileEntry[];
  omitted_paths: number;
  truncated: boolean;
  repository_root_outside_workspace?: boolean;
  stats?: GitStatusStats;
  repo_state?: GitRepoState;
}

export interface GitCommitParams {
  project_id: string;
  workspace_id?: string;
  message: string;
  paths: string[];
  idempotency_key: string;
  conversation_id?: string;
}

export interface GitCommitResult {
  committed: true;
  checkout_id: string;
  branch_ref: string | null;
  commit_oid: string;
  summary: string;
  files_committed: number;
}

const MAX_COMMIT_FILES = 500;
const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export async function readGitStatusWithStats(
  params: { project_id: string; workspace_id?: string; include_stats?: boolean },
  signal?: AbortSignal,
): Promise<GitStatusWithStats> {
  const call = read as (method: string, payload: unknown, sig?: AbortSignal) => Promise<unknown>;
  try {
    return (await call('git.status', params, signal)) as GitStatusWithStats;
  } catch (caught) {
    const err = toApiError(caught);
    if (params.include_stats && err.code === 'INVALID_REQUEST' && !signal?.aborted) {
      const fallbackParams = {
        project_id: params.project_id,
        ...(params.workspace_id ? { workspace_id: params.workspace_id } : {}),
      };
      return (await call('git.status', fallbackParams, signal)) as GitStatusWithStats;
    }
    throw caught;
  }
}

export function commitGitChanges(
  params: GitCommitParams,
  label: string,
  scope?: { project_id?: string },
): Promise<GitCommitResult> {
  return (
    mutate as (
      method: string,
      payload: unknown,
      actionLabel: string,
      actionScope?: { project_id?: string },
    ) => Promise<unknown>
  )('git.commit', params, label, scope) as Promise<GitCommitResult>;
}

export function entryFlags(entry: GitStatusFileEntry) {
  const code = entry.status ?? '  ';
  const untracked = entry.untracked ?? code === '??';
  const conflicted = entry.conflicted ?? CONFLICT_CODES.has(code);
  const staged = entry.staged ?? (!untracked && !conflicted && code[0] !== ' ' && code[0] !== '?');
  const unstaged = entry.unstaged ?? (!untracked && !conflicted && code[1] !== ' ' && code[1] !== '?');
  return { untracked, conflicted, staged, unstaged };
}

export function deriveGitStatusStats(status: GitStatusWithStats): GitStatusStats {
  if (status.stats) return status.stats;
  let trackedAdditions = 0;
  let trackedDeletions = 0;
  let untrackedAdditions = 0;
  let trackedFiles = 0;
  let stagedFiles = 0;
  let unstagedFiles = 0;
  let untrackedFiles = 0;
  let conflictedFiles = 0;
  let binaryFiles = 0;
  for (const entry of status.entries) {
    const flags = entryFlags(entry);
    if (flags.conflicted) {
      conflictedFiles += 1;
      continue;
    }
    if (flags.untracked) {
      untrackedFiles += 1;
      if (entry.binary) binaryFiles += 1;
      if (typeof entry.additions === 'number' && Number.isFinite(entry.additions)) {
        untrackedAdditions += entry.additions;
      }
      continue;
    }
    trackedFiles += 1;
    if (flags.staged) stagedFiles += 1;
    if (flags.unstaged) unstagedFiles += 1;
    if (entry.binary) binaryFiles += 1;
    if (typeof entry.additions === 'number' && Number.isFinite(entry.additions)) {
      trackedAdditions += entry.additions;
    }
    if (typeof entry.deletions === 'number' && Number.isFinite(entry.deletions)) {
      trackedDeletions += entry.deletions;
    }
  }
  return {
    tracked_additions: trackedAdditions,
    tracked_deletions: trackedDeletions,
    untracked_additions: untrackedAdditions,
    tracked_files: trackedFiles,
    staged_files: stagedFiles,
    unstaged_files: unstagedFiles,
    untracked_files: untrackedFiles,
    conflicted_files: conflictedFiles,
    binary_files: binaryFiles,
    truncated: status.truncated,
    unborn: Boolean(status.repo_state?.unborn),
  };
}

export function localizeCommitBlockReason(repoState: GitRepoState | undefined): {
  title: string;
  detail: string;
  tone: 'wait' | 'bad';
} | null {
  if (!repoState || repoState.can_commit) return null;
  if (repoState.conflicted) {
    return {
      title: tr('存在未解决的合并冲突', 'Unresolved merge conflicts'),
      detail: tr(
        '请先解决冲突文件后再提交变更。',
        'Resolve all conflicted files before committing.',
      ),
      tone: 'bad',
    };
  }
  if (repoState.in_progress_operation) {
    const op = repoState.in_progress_operation;
    return {
      title: tr(`当前正在进行 Git ${op} 操作`, `Git ${op} is in progress`),
      detail: tr(
        `请先完成或中止正在进行的 ${op}，再在此提交。`,
        `Finish or abort the active ${op} operation before committing here.`,
      ),
      tone: 'wait',
    };
  }
  if (repoState.detached) {
    return {
      title: tr('当前处于游离 HEAD 状态', 'Repository is in detached HEAD state'),
      detail: tr(
        '请先切换到某个分支后再提交，避免产生孤立提交。',
        'Check out a branch before committing so the commit is not orphaned.',
      ),
      tone: 'wait',
    };
  }
  return {
    title: tr('当前仓库状态暂不支持提交', 'Repository cannot be committed right now'),
    detail:
      repoState.commit_blocked_reason ||
      tr('请检查 Git 仓库状态后重试。', 'Check the Git repository state and try again.'),
    tone: 'wait',
  };
}

function statusBadge(entry: GitStatusFileEntry): {
  label: string;
  kind: 'add' | 'del' | 'mod' | 'untracked' | 'conflict';
  title: string;
} {
  const flags = entryFlags(entry);
  if (flags.conflicted) {
    return { label: 'U', kind: 'conflict', title: tr('冲突', 'Conflicted') };
  }
  if (flags.untracked) {
    return { label: 'U', kind: 'untracked', title: tr('未跟踪', 'Untracked') };
  }
  const code = entry.status.trim() || 'M';
  const primary = code.includes('R')
    ? 'R'
    : code.includes('C')
      ? 'C'
      : code.includes('D')
        ? 'D'
        : code.includes('A')
          ? 'A'
          : 'M';
  if (primary === 'A') return { label: 'A', kind: 'add', title: tr('新增', 'Added') };
  if (primary === 'D') return { label: 'D', kind: 'del', title: tr('删除', 'Deleted') };
  if (primary === 'R') return { label: 'R', kind: 'mod', title: tr('重命名', 'Renamed') };
  if (primary === 'C') return { label: 'C', kind: 'add', title: tr('复制', 'Copied') };
  return { label: 'M', kind: 'mod', title: tr('修改', 'Modified') };
}

function inferScope(paths: string[]): string | null {
  const buckets = new Set<string>();
  for (const raw of paths) {
    const segments = raw.split('/').filter(Boolean);
    if (segments.length <= 1) continue;
    let pick = segments[0]!;
    if ((pick === 'packages' || pick === 'apps' || pick === 'libs' || pick === 'src') && segments[1]) {
      pick = segments[1]!;
    }
    if (/^[a-zA-Z0-9._-]{1,28}$/.test(pick)) buckets.add(pick);
  }
  if (buckets.size === 1) return [...buckets][0]!;
  return null;
}

function suggestCommitMessage(entries: GitStatusFileEntry[], unborn: boolean): string {
  if (!entries.length) return '';
  if (unborn && entries.every((entry) => entryFlags(entry).untracked)) {
    return `chore: initial commit (${entries.length} ${entries.length === 1 ? 'file' : 'files'})`;
  }
  const paths = entries.map((e) => e.path);
  const allDocs = paths.every((p) => /\.(md|mdx|txt|rst)$/i.test(p) || p.startsWith('docs/'));
  const allTests = paths.every(
    (p) => /\.(test|spec)\.[^.]+$/i.test(p) || /(^|\/)(__tests__|tests?)\//.test(p),
  );
  const allStyles = paths.every((p) => /\.(css|scss|less)$/i.test(p));
  const allAdded = entries.every((e) => {
    const f = entryFlags(e);
    return f.untracked || e.status.includes('A');
  });
  const allDeleted = entries.every((e) => e.status.includes('D'));
  const hasAdded = entries.some((e) => entryFlags(e).untracked || e.status.includes('A'));

  const type = allDocs
    ? 'docs'
    : allTests
      ? 'test'
      : allStyles
        ? 'style'
        : allDeleted
          ? 'refactor'
          : allAdded || hasAdded
            ? 'feat'
            : 'chore';
  const scope = inferScope(paths);
  const prefix = scope ? `${type}(${scope})` : type;
  const verb = allAdded ? 'add' : allDeleted ? 'remove' : 'update';

  if (entries.length === 1) {
    const file = changePathParts(entries[0]!.path).name;
    return `${prefix}: ${verb} ${file}`;
  }
  if (entries.length <= 3) {
    const names = entries.map((e) => changePathParts(e.path).name);
    return `${prefix}: ${verb} ${names.join(', ')}`;
  }
  return `${prefix}: ${verb} ${entries.length} files`;
}

type DiffCacheEntry = {
  loading: boolean;
  text?: string;
  truncated?: boolean;
  error?: string;
  mode: 'unstaged' | 'staged';
};

function InlineGitDiff({
  projectId,
  workspaceId,
  entry,
  onOpenFile,
}: {
  projectId: string;
  workspaceId?: string | null;
  entry: GitStatusFileEntry;
  onOpenFile?: (path: string) => void;
}) {
  useLocale();
  const flags = entryFlags(entry);
  const wrap = useWordWrap('diff');
  const hasBoth = flags.staged && flags.unstaged;
  const defaultMode: 'unstaged' | 'staged' = flags.staged && !flags.unstaged ? 'staged' : 'unstaged';
  const [mode, setMode] = useState<'unstaged' | 'staged'>(defaultMode);
  const [state, setState] = useState<DiffCacheEntry>({ loading: !flags.untracked, mode: defaultMode });

  useEffect(() => {
    if (flags.untracked) return;
    const controller = new AbortController();
    setState({ loading: true, mode });
    const load = async () => {
      try {
        const base = {
          project_id: projectId,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          path: entry.path,
        };
        let result = await read('git.diff', { ...base, staged: mode === 'staged' }, controller.signal);
        let resolvedMode = mode;
        if (!result.text.trim() && mode === 'unstaged' && flags.staged) {
          result = await read('git.diff', { ...base, staged: true }, controller.signal);
          resolvedMode = 'staged';
        }
        if (!controller.signal.aborted) {
          setState({
            loading: false,
            text: result.text,
            truncated: result.truncated,
            mode: resolvedMode,
          });
        }
      } catch (caught) {
        if (!controller.signal.aborted) {
          setState({
            loading: false,
            error: toApiError(caught).message,
            mode,
          });
        }
      }
    };
    void load();
    return () => controller.abort();
  }, [projectId, workspaceId, entry.path, flags.untracked, flags.staged, mode]);

  const lines = useMemo(() => {
    if (!state.text || !state.text.trim()) return [];
    const parsed = changeDiffLines(state.text);
    const cleaned = parsed.filter((line) => line.kind !== 'file' && line.kind !== 'meta');
    return cleaned.length > 0 ? cleaned : parsed;
  }, [state.text]);

  if (flags.untracked) {
    return (
      <div className="git-commit-diff-box">
        <div className="git-commit-diff-note">
          <span>
            {tr(
              '新文件，提交后将加入版本控制。',
              'New file — will be added to version control on commit.',
            )}
          </span>
          {onOpenFile ? (
            <button
              type="button"
              className="overview-quiet-link"
              onClick={() => onOpenFile(entry.path)}
            >
              {tr('在文件面板中打开', 'Open in Files')}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (entry.binary) {
    return (
      <div className="git-commit-diff-box">
        <div className="git-commit-diff-note">
          <span>{tr('二进制文件，无法显示文本差异。', 'Binary file — text diff unavailable.')}</span>
        </div>
      </div>
    );
  }

  const canWrap = !state.loading && !state.error && lines.length > 0;
  return (
    <div className="git-commit-diff-box" {...(canWrap ? wrap.props : {})}>
      {hasBoth || state.truncated || canWrap ? (
        <div className="git-commit-diff-head">
          <span>
            {state.mode === 'staged'
              ? tr('已暂存差异', 'Staged diff')
              : tr('工作区差异', 'Working tree diff')}
            {state.truncated ? tr(' · 已截断', ' · Truncated') : ''}
          </span>
          {canWrap && wrap.button}
          {hasBoth ? (
            <div className="git-commit-diff-tabs" role="group" aria-label={tr('差异视图', 'Diff view')}>
              <button
                type="button"
                aria-pressed={mode === 'unstaged'}
                onClick={() => setMode('unstaged')}
              >
                {tr('未暂存', 'Unstaged')}
              </button>
              <button
                type="button"
                aria-pressed={mode === 'staged'}
                onClick={() => setMode('staged')}
              >
                {tr('已暂存', 'Staged')}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {state.loading ? (
        <div className="git-commit-diff-note">
          <span>{tr('正在读取差异…', 'Loading diff…')}</span>
        </div>
      ) : state.error ? (
        <div className="git-commit-diff-note">
          <span>{state.error}</span>
        </div>
      ) : lines.length === 0 ? (
        <div className="git-commit-diff-note">
          <span>{tr('无文本内容变化（可能仅权限或空文件改动）。', 'No textual diff (mode or empty file change).')}</span>
        </div>
      ) : (
        <pre tabIndex={0} className="git-commit-diff-pre">
          {lines.map((line, index) => (
            <span key={index} className="git-commit-diff-line" data-kind={line.kind}>
              <span className="git-commit-diff-num">{line.before ?? ''}</span>
              <span className="git-commit-diff-num">{line.after ?? ''}</span>
              <code>{line.text || ' '}</code>
            </span>
          ))}
        </pre>
      )}
    </div>
  );
}

export type GitCommitDialogProps = {
  open: boolean;
  projectId: string;
  workspaceId?: string | null;
  workspaceLabel?: string | null;
  conversationId?: string;
  activeSession?: boolean;
  onOpenFile?: (path: string) => void;
  onClose: () => void;
  onCommitted: (result: { commit_oid: string; summary: string; files_committed: number }) => void;
};

export function GitCommitDialog({
  open,
  projectId,
  workspaceId,
  workspaceLabel,
  conversationId,
  activeSession = false,
  onOpenFile,
  onClose,
  onCommitted,
}: GitCommitDialogProps) {
  useLocale();
  const messageId = useId();
  const [status, setStatus] = useState<GitStatusWithStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<ApiError | null>(null);
  const [submitError, setSubmitError] = useState<ApiError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState('');
  const [message, setMessage] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const idempotencyRef = useRef<{ signature: string; key: string } | null>(null);
  const initializedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      initializedRef.current = false;
      idempotencyRef.current = null;
      setSubmitError(null);
      setLoadError(null);
      setQuery('');
      setExpanded(new Set());
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);
    readGitStatusWithStats(
      {
        project_id: projectId,
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        include_stats: true,
      },
      controller.signal,
    ).then(
      (data) => {
        if (controller.signal.aborted) return;
        setStatus(data);
        setLoading(false);
        setSelected((previous) => {
          const validPaths = new Set(
            data.entries.filter((e) => !entryFlags(e).conflicted).map((e) => e.path),
          );
          if (!initializedRef.current) {
            initializedRef.current = true;
            // Smart default: select tracked non-conflicted files (up to 500); leave untracked unchecked.
            const next = new Set<string>();
            for (const entry of data.entries) {
              const flags = entryFlags(entry);
              if (!flags.untracked && !flags.conflicted && next.size < MAX_COMMIT_FILES) {
                next.add(entry.path);
              }
            }
            return next;
          }
          // Preserve user's checked files across manual refreshes.
          const next = new Set<string>();
          for (const p of previous) {
            if (validPaths.has(p) && next.size < MAX_COMMIT_FILES) next.add(p);
          }
          return next;
        });
      },
      (caught) => {
        if (controller.signal.aborted) return;
        setLoadError(toApiError(caught));
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [open, projectId, workspaceId, reloadTick]);

  const { trackedEntries, untrackedEntries, conflictedEntries } = useMemo(() => {
    const tracked: GitStatusFileEntry[] = [];
    const untracked: GitStatusFileEntry[] = [];
    const conflicted: GitStatusFileEntry[] = [];
    for (const entry of status?.entries ?? []) {
      const flags = entryFlags(entry);
      if (flags.conflicted) conflicted.push(entry);
      else if (flags.untracked) untracked.push(entry);
      else tracked.push(entry);
    }
    return { trackedEntries: tracked, untrackedEntries: untracked, conflictedEntries: conflicted };
  }, [status]);

  const totalFiles = trackedEntries.length + untrackedEntries.length + conflictedEntries.length;
  const trimmedQuery = query.trim().toLowerCase();

  const filteredTracked = useMemo(
    () =>
      trimmedQuery
        ? trackedEntries.filter((e) => e.path.toLowerCase().includes(trimmedQuery))
        : trackedEntries,
    [trackedEntries, trimmedQuery],
  );
  const filteredUntracked = useMemo(
    () =>
      trimmedQuery
        ? untrackedEntries.filter((e) => e.path.toLowerCase().includes(trimmedQuery))
        : untrackedEntries,
    [untrackedEntries, trimmedQuery],
  );
  const filteredConflicted = useMemo(
    () =>
      trimmedQuery
        ? conflictedEntries.filter((e) => e.path.toLowerCase().includes(trimmedQuery))
        : conflictedEntries,
    [conflictedEntries, trimmedQuery],
  );

  const selectedEntries = useMemo(
    () => (status?.entries ?? []).filter((e) => selected.has(e.path)),
    [status, selected],
  );

  const selectedDiffSummary = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    let hasCounts = false;
    for (const entry of selectedEntries) {
      if (typeof entry.additions === 'number') {
        additions += entry.additions;
        hasCounts = true;
      }
      if (typeof entry.deletions === 'number') {
        deletions += entry.deletions;
        hasCounts = true;
      }
    }
    return { additions: hasCounts ? additions : null, deletions: hasCounts ? deletions : null };
  }, [selectedEntries]);

  const togglePath = useCallback((path: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else if (next.size < MAX_COMMIT_FILES) {
        next.add(path);
      }
      return next;
    });
  }, []);

  const toggleGroup = useCallback((entries: GitStatusFileEntry[], checkAll: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checkAll) {
        for (const entry of entries) {
          if (next.size >= MAX_COMMIT_FILES) break;
          next.add(entry.path);
        }
      } else {
        for (const entry of entries) {
          next.delete(entry.path);
        }
      }
      return next;
    });
  }, []);

  const toggleExpand = useCallback((path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const repoState = status?.repo_state;
  const repoBlocker = localizeCommitBlockReason(repoState);
  const blocked = activeSession || Boolean(repoBlocker);
  const trimmedMessage = message.trim();
  const canSubmit = !loading && !submitting && !blocked && selected.size > 0 && trimmedMessage.length > 0;

  const handleSubmit = useCallback(async () => {
    if (!canSubmit) return;
    const paths = [...selected].sort();
    const signature = JSON.stringify({ message: trimmedMessage, paths });
    if (idempotencyRef.current?.signature !== signature) {
      idempotencyRef.current = { signature, key: newId('git-commit') };
    }
    const commitKey = idempotencyRef.current.key;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await commitGitChanges(
        {
          project_id: projectId,
          ...(workspaceId ? { workspace_id: workspaceId } : {}),
          message: trimmedMessage,
          paths,
          idempotency_key: commitKey,
          ...(conversationId ? { conversation_id: conversationId } : {}),
        },
        tr('提交 Git 改动', 'Commit Git changes'),
        { project_id: projectId },
      );
      idempotencyRef.current = null;
      setMessage('');
      toast(
        tr(
          `已提交 ${result.commit_oid.slice(0, 7)} · ${result.files_committed} 个文件`,
          `Committed ${result.commit_oid.slice(0, 7)} · ${result.files_committed} ${result.files_committed === 1 ? 'file' : 'files'}`,
        ),
        'ok',
      );
      onCommitted({
        commit_oid: result.commit_oid,
        summary: result.summary,
        files_committed: result.files_committed,
      });
      onClose();
    } catch (caught) {
      setSubmitError(toApiError(caught, null, true));
    } finally {
      setSubmitting(false);
    }
  }, [canSubmit, selected, trimmedMessage, projectId, workspaceId, conversationId, onCommitted, onClose]);

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      void handleSubmit();
    }
  };

  const handleSuggest = () => {
    const draft = suggestCommitMessage(selectedEntries, Boolean(repoState?.unborn));
    if (draft) setMessage(draft);
  };

  const allTrackedChecked =
    filteredTracked.length > 0 && filteredTracked.every((e) => selected.has(e.path));
  const allUntrackedChecked =
    filteredUntracked.length > 0 && filteredUntracked.every((e) => selected.has(e.path));
  const branchText = repoState?.branch
    ? repoState.branch.replace(/^refs\/heads\//, '')
    : repoState?.detached && repoState.oid
      ? repoState.oid.slice(0, 7)
      : repoState?.unborn
        ? tr('初始分支', 'Initial branch')
        : 'HEAD';

  const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
  const shortcutText = isMac ? '⌘+Enter' : 'Ctrl+Enter';

  const renderFileItem = (entry: GitStatusFileEntry, disabledCheck = false) => {
    const checked = selected.has(entry.path);
    const isExpanded = expanded.has(entry.path);
    const parts = changePathParts(entry.path);
    const badge = statusBadge(entry);
    return (
      <div key={entry.path} className="git-commit-item">
        <div className="git-commit-row">
          <input
            type="checkbox"
            className="git-commit-check"
            checked={checked}
            disabled={disabledCheck || submitting || (!checked && selected.size >= MAX_COMMIT_FILES)}
            onChange={() => togglePath(entry.path)}
            aria-label={tr(`选择 ${entry.path}`, `Select ${entry.path}`)}
          />
          <button
            type="button"
            className="git-commit-file-btn"
            aria-expanded={isExpanded}
            onClick={() => toggleExpand(entry.path)}
            title={
              entry.original_path
                ? `${entry.original_path} → ${entry.path}`
                : entry.path
            }
          >
            <Icon name="chev" size={12} className="overview-chev" data-open={isExpanded ? 'true' : undefined} />
            <FileTypeIcon path={entry.path} size={14} />
            <span className="git-commit-path">
              {parts.directory ? <span className="git-commit-dir">{parts.directory}</span> : null}
              <span className="git-commit-name">{parts.name}</span>
            </span>
          </button>
          <span className="git-commit-row-meta">
            {entry.binary ? (
              <span className="git-commit-binary-tag">{tr('二进制', 'Binary')}</span>
            ) : entry.additions !== undefined || entry.deletions !== undefined ? (
              <DiffStats additions={entry.additions ?? null} deletions={entry.deletions ?? null} />
            ) : null}
            <span className="git-commit-status-code" data-kind={badge.kind} title={badge.title}>
              {badge.label}
            </span>
          </span>
        </div>
        <SmoothHeight>
          {isExpanded ? (
            <InlineGitDiff
              projectId={projectId}
              workspaceId={workspaceId}
              entry={entry}
              onOpenFile={onOpenFile}
            />
          ) : null}
        </SmoothHeight>
      </div>
    );
  };

  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      wide
      layout="fixed"
      height="md"
      className="git-commit-dlg"
      title={tr('提交变更', 'Commit changes')}
      subHeader={
        <div className="git-commit-subhead">
          <div className="git-commit-branch-meta">
            <span className="git-commit-branch-chip" title={repoState?.branch ?? branchText}>
              <Icon name="branch" size={13} />
              <span>{branchText}</span>
            </span>
            {repoState?.unborn ? (
              <span className="overview-inline-tag">{tr('初始', 'Initial')}</span>
            ) : null}
            {repoState?.detached ? (
              <span className="overview-inline-tag" data-tone="warn">
                {tr('游离 HEAD', 'Detached')}
              </span>
            ) : null}
            {workspaceLabel ? (
              <span className="overview-inline-tag" title={workspaceLabel}>
                {workspaceLabel}
              </span>
            ) : null}
            {((repoState?.ahead ?? 0) > 0 || (repoState?.behind ?? 0) > 0) ? (
              <span className="overview-ahead-behind">
                {(repoState?.ahead ?? 0) > 0 ? <span>↑{repoState!.ahead}</span> : null}
                {(repoState?.behind ?? 0) > 0 ? <span>↓{repoState!.behind}</span> : null}
              </span>
            ) : null}
          </div>
          <div className="git-commit-summary-meta">
            <span>
              {tr(
                `已选 ${selected.size} / ${totalFiles} 个文件`,
                `${selected.size} of ${totalFiles} selected`,
              )}
            </span>
            {selectedDiffSummary.additions !== null || selectedDiffSummary.deletions !== null ? (
              <DiffStats
                additions={selectedDiffSummary.additions}
                deletions={selectedDiffSummary.deletions}
              />
            ) : null}
            <button
              type="button"
              className="overview-icon-btn"
              data-spinning={loading ? 'true' : undefined}
              disabled={loading || submitting}
              onClick={() => setReloadTick((n) => n + 1)}
              aria-label={tr('刷新变更列表', 'Refresh changed files')}
              title={tr('刷新变更列表', 'Refresh changed files')}
            >
              <Icon name="refresh" size={14} />
            </button>
          </div>
        </div>
      }
      footer={
        <>
          <span className="git-commit-footer-hint">
            <span className="git-commit-kbd">{shortcutText}</span>{' '}
            {tr('快捷提交', 'to commit')}
          </span>
          <Button variant="quiet" disabled={submitting} onClick={onClose}>
            {tr('取消', 'Cancel')}
          </Button>
          <Button
            variant="primary"
            icon="commit"
            busy={submitting}
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
          >
            {submitError?.uncertain
              ? tr('核对并重试提交', 'Check & retry commit')
              : selected.size > 0
                ? tr(`提交 ${selected.size} 个文件`, `Commit ${selected.size} ${selected.size === 1 ? 'file' : 'files'}`)
                : tr('提交变更', 'Commit changes')}
          </Button>
        </>
      }
    >
      <div className="git-commit-files-scroll">
        {activeSession ? (
          <Notice tone="wait" title={tr('当前会话正在执行', 'Session is currently active')}>
            {tr(
              '请等待本轮回复结束或停止后再提交，避免与代理正在进行的文件写入冲突。',
              'Wait for the active turn to finish before committing to avoid conflicting with ongoing edits.',
            )}
          </Notice>
        ) : repoBlocker ? (
          <Notice tone={repoBlocker.tone} title={repoBlocker.title}>
            {repoBlocker.detail}
          </Notice>
        ) : null}

        <ErrorNote
          error={loadError}
          onRetry={() => setReloadTick((n) => n + 1)}
          title={tr('读取工作区状态失败', 'Failed to load Git status')}
        />
        <ErrorNote
          error={submitError}
          title={
            submitError?.uncertain
              ? tr('提交结果未确认', 'Commit outcome unconfirmed')
              : tr('提交未完成', 'Commit failed')
          }
        />

        {loading && !status ? (
          <Loading label={tr('正在检查工作区变更', 'Inspecting working tree changes')} />
        ) : totalFiles === 0 && !loadError ? (
          <div className="git-commit-empty-state">
            <Icon name="check" size={20} />
            <span>{tr('工作区干净，没有可提交的改动。', 'Working tree is clean — nothing to commit.')}</span>
          </div>
        ) : (
          <>
            {trackedEntries.length === 0 && untrackedEntries.length > 0 ? (
              <div className="git-commit-unborn-note">
                <div className="git-commit-unborn-note-body">
                  <Icon name="info" size={15} />
                  <span>
                    {repoState?.unborn
                      ? tr(
                          '当前为初始仓库（尚无提交），未跟踪文件默认未勾选，请勾选需要纳入首次提交的文件。',
                          'Initial repository (no commits yet). Untracked files are unchecked by default — select the files to include in your first commit.',
                        )
                      : tr(
                          '当前仅有未跟踪文件，默认不自动勾选，请勾选需要纳入本次提交的文件。',
                          'Only untracked files are present. They are unchecked by default — select the files you want to commit.',
                        )}
                  </span>
                </div>
                <Button
                  small
                  disabled={submitting || allUntrackedChecked}
                  onClick={() => toggleGroup(untrackedEntries, true)}
                >
                  {tr('勾选全部', 'Select all')}
                </Button>
              </div>
            ) : null}

            {totalFiles > 8 ? (
              <div className="git-commit-search">
                <span className="git-commit-search-icon" aria-hidden="true">
                  <Icon name="search" size={14} />
                </span>
                <input
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={tr('按路径筛选文件…', 'Filter files by path…')}
                  aria-label={tr('筛选文件', 'Filter files')}
                />
                {query ? (
                  <button
                    type="button"
                    className="overview-icon-btn git-commit-search-clear"
                    onClick={() => setQuery('')}
                    aria-label={tr('清空筛选', 'Clear filter')}
                  >
                    <Icon name="close" size={13} />
                  </button>
                ) : null}
              </div>
            ) : null}

            {filteredConflicted.length > 0 ? (
              <section className="git-commit-group" aria-label={tr('冲突文件', 'Conflicted files')}>
                <div className="git-commit-group-head">
                  <span className="git-commit-group-title">
                    {tr(`冲突文件 (${filteredConflicted.length})`, `Conflicted (${filteredConflicted.length})`)}
                  </span>
                </div>
                <div className="git-commit-list">
                  {filteredConflicted.map((entry) => renderFileItem(entry, true))}
                </div>
              </section>
            ) : null}

            {filteredTracked.length > 0 ? (
              <section className="git-commit-group" aria-label={tr('已跟踪变更', 'Tracked changes')}>
                <div className="git-commit-group-head">
                  <span className="git-commit-group-title">
                    {tr(`已跟踪变更 (${filteredTracked.length})`, `Tracked changes (${filteredTracked.length})`)}
                  </span>
                  <button
                    type="button"
                    className="git-commit-group-action"
                    disabled={submitting}
                    onClick={() => toggleGroup(filteredTracked, !allTrackedChecked)}
                  >
                    {allTrackedChecked ? tr('取消全选', 'Deselect all') : tr('全选', 'Select all')}
                  </button>
                </div>
                <div className="git-commit-list">
                  {filteredTracked.map((entry) => renderFileItem(entry))}
                </div>
              </section>
            ) : null}

            {filteredUntracked.length > 0 ? (
              <section className="git-commit-group" aria-label={tr('未跟踪文件', 'Untracked files')}>
                <div className="git-commit-group-head">
                  <span className="git-commit-group-title">
                    {tr(`未跟踪文件 (${filteredUntracked.length})`, `Untracked files (${filteredUntracked.length})`)}
                    <span className="git-commit-group-sub">
                      {tr(' · 默认不勾选', ' · Unchecked by default')}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="git-commit-group-action"
                    disabled={submitting}
                    onClick={() => toggleGroup(filteredUntracked, !allUntrackedChecked)}
                  >
                    {allUntrackedChecked ? tr('取消全选', 'Deselect all') : tr('全选', 'Select all')}
                  </button>
                </div>
                <div className="git-commit-list">
                  {filteredUntracked.map((entry) => renderFileItem(entry))}
                </div>
              </section>
            ) : null}

            {trimmedQuery &&
            filteredTracked.length === 0 &&
            filteredUntracked.length === 0 &&
            filteredConflicted.length === 0 ? (
              <div className="git-commit-empty-state">
                <span>{tr('没有匹配筛选条件的文件。', 'No files match the current filter.')}</span>
              </div>
            ) : null}

            {(status?.omitted_paths ?? 0) > 0 || status?.truncated ? (
              <div className="git-commit-omitted-note">
                {(status?.omitted_paths ?? 0) > 0 ? (
                  <div>
                    {tr(
                      `已自动排除 ${status!.omitted_paths} 个受保护路径（如 .env 或工作区外文件）。`,
                      `Automatically excluded ${status!.omitted_paths} protected path(s) (e.g. .env or files outside the workspace).`,
                    )}
                  </div>
                ) : null}
                {status?.truncated ? (
                  <div>
                    {tr(
                      `变更文件过多，当前仅展示前 ${MAX_COMMIT_FILES} 个。`,
                      `Too many changed files; showing the first ${MAX_COMMIT_FILES}.`,
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>

      <div className="git-commit-composer">
        <div className="git-commit-composer-head">
          <label className="git-commit-composer-label" htmlFor={messageId}>
            {tr('提交说明', 'Commit message')}
          </label>
          <button
            type="button"
            className="git-commit-suggest-btn"
            disabled={submitting || selectedEntries.length === 0}
            onClick={handleSuggest}
          >
            {tr('生成说明', 'Suggest')}
          </button>
        </div>
        <textarea
          id={messageId}
          className="git-commit-textarea"
          rows={2}
          value={message}
          disabled={submitting || blocked}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={handleTextareaKeyDown}
          placeholder={tr(
            `描述本次改动的意图（按 ${shortcutText} 直接提交）`,
            `Describe what changed and why (${shortcutText} to commit)`,
          )}
        />
      </div>
    </Dialog>
  );
}
