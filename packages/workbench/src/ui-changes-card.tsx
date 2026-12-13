import { WrapRegion } from './ui-word-wrap.tsx';
import {useEffect, useId, useMemo, useRef, useState, type ReactNode} from 'react';
import {intents, newId, ownerToolMutation, read, replayIntent, toApiError, ApiError, type Data} from './lib-api.ts';
import {useResource} from './lib-hooks.ts';
import {useOnChange} from './lib-hooks2.ts';
import {getLocale, t, useLocale} from './lib-i18n.ts';
import {toast} from './lib-store.ts';
import {changeDiffLines, changePathParts, pendingRestoreIntent} from './lib-changes-card.ts';
import type {FileRef} from './lib-file-refs.ts';
import {Button, Dialog, ErrorNote} from './ui-kit.tsx';
import {Icon} from './ui-icons.tsx';
import {FileTypeIcon} from './ui-file-icons.tsx';
import {DiffStats} from './ui-steps.tsx';
import {SmoothHeight} from './ui-smooth-height.tsx';
import {useTaskBrowserTools, type ChangesPaneRequest} from './ui-task-browser.tsx';
import './styles-changes-summary.css';

type Summary = Data<'conversations.changes_summary'>;
type ChangeFile = Summary['files'][number];
type Detail = Data<'conversations.changes_detail'>;
export interface ConversationChangesProps {
  conversationId: string;
  team?: boolean;
  sessionId?: string;
  projectId?: string;
  active?: boolean;
  refreshKey?: string | number;
  /** Pre-hydrated summary returned alongside the turn list; skips idle N+1 RPCs on load. */
  initialSummary?: Summary;
  /** Defer fallback RPC until near the viewport when no initialSummary was supplied. */
  lazy?: boolean;
}

const CHANGES_EVENT = 'crossnode:conversation-changes-changed';

export function notifyConversationChanges(conversationId: string, team = false) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(CHANGES_EVENT, {detail: {conversationId, team: Boolean(team)}}));
}

export function useConversationChanges({
  conversationId,
  team = false,
  sessionId,
  active = false,
  refreshKey,
  initialSummary,
  lazy = false,
}: ConversationChangesProps) {
  const [liveFetch, setLiveFetch] = useState(active);
  const [visible, setVisible] = useState(!lazy || active || initialSummary !== undefined);
  const anchor = useRef<HTMLSpanElement | null>(null);
  const initStateRef = useRef({ active, hasInitial: initialSummary !== undefined });
  initStateRef.current = { active, hasInitial: initialSummary !== undefined };
  useEffect(() => {
    const { active: initActive, hasInitial } = initStateRef.current;
    setLiveFetch(initActive);
    setVisible(!lazy || initActive || hasInitial);
  }, [conversationId, sessionId, team, lazy]);
  useEffect(() => {
    if (active) setLiveFetch(true);
  }, [active]);
  useEffect(() => {
    if (visible || !lazy || active || initialSummary !== undefined || liveFetch) return;
    const node = anchor.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
      },
      { rootMargin: '240px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible, lazy, active, initialSummary, liveFetch]);

  const shouldFetch = Boolean(conversationId) && (active || liveFetch || (initialSummary === undefined && visible));
  const params = {conversation_id: conversationId, ...(sessionId ? {session_id: sessionId} : {})};
  const summary = useResource(
    shouldFetch ? `conversation-changes:${team}:${conversationId}:${sessionId ?? 'all'}` : null,
    signal =>
      team ? read('team_conversations.changes_summary', params, signal) : read('conversations.changes_summary', params, signal),
  );
  const loading = useRef(summary.loading); loading.current = summary.loading;
  const reloadRef = useRef(summary.reload); reloadRef.current = summary.reload;
  const shouldFetchRef = useRef(shouldFetch); shouldFetchRef.current = shouldFetch;
  const triggerReload = useMemo(
    () => () => {
      if (shouldFetchRef.current) reloadRef.current();
      else setLiveFetch(true);
    },
    [],
  );
  useOnChange(() => {
    if (active || liveFetch) triggerReload();
  }, [active, refreshKey]);
  useEffect(() => {
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{conversationId?: string; team?: boolean}>).detail;
      if (!detail || (detail.conversationId === conversationId && Boolean(detail.team) === Boolean(team))) {
        triggerReload();
      }
    };
    window.addEventListener(CHANGES_EVENT, onChanged);
    return () => window.removeEventListener(CHANGES_EVENT, onChanged);
  }, [conversationId, team, triggerReload]);
  useEffect(() => {
    if (!active || !conversationId) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && !loading.current) reloadRef.current();
    }, 3000);
    return () => clearInterval(timer);
  }, [active, conversationId, sessionId, team]);
  return {
    ...summary,
    data: summary.data ?? initialSummary,
    reload: triggerReload,
    anchor,
    waitingLazy: !shouldFetch && initialSummary === undefined,
  };
}

function FileName({file}: {file: ChangeFile}) {
  const parts = changePathParts(file.path);
  return <span className="conversation-change-path" title={file.path + ' · ' + file.node_id}>
    <span className="conversation-change-directory">{parts.directory}</span><span className="conversation-change-name">{parts.name}</span>
  </span>;
}

function ChangeFileDiffBody({
  conversationId,
  team = false,
  sessionId,
  projectId,
  fileId,
  file,
  cached,
  onLoaded,
  onChanged,
  showTitle = false,
}: {
  conversationId: string;
  team?: boolean;
  sessionId?: string;
  projectId?: string;
  fileId: string;
  file?: ChangeFile;
  cached?: Detail;
  onLoaded?: (data: Detail) => void;
  onChanged: () => void;
  showTitle?: boolean;
}) {
  useLocale();
  const [reloadNonce, setReloadNonce] = useState(0);
  const key = cached && reloadNonce === 0
    ? null
    : `change-detail:${Boolean(team)}:${conversationId}:${sessionId ?? 'all'}:${fileId}:${reloadNonce}`;
  const detail = useResource(key, signal => {
    const params = {conversation_id: conversationId, file_id: fileId, ...(sessionId ? {session_id: sessionId} : {})};
    return team ? read('team_conversations.changes_detail', params, signal) : read('conversations.changes_detail', params, signal);
  });
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  useEffect(() => {
    if (detail.data) onLoadedRef.current?.(detail.data);
  }, [detail.data]);
  const data = detail.data ?? cached;
  const activeFile = data?.file ?? file;
  const retry = () => {
    if (key === null) setReloadNonce(n => n + 1);
    else detail.reload();
  };
  return <>
    {showTitle && activeFile && <div className="conversation-change-detail-title">
      <span className="conversation-change-location"><span className="mono">{activeFile.path}</span><small>{t('节点：', 'Node: ') + activeFile.node_id}</small></span>
      <DiffStats additions={activeFile.additions} deletions={activeFile.deletions} />
    </div>}
    {detail.loading && !data && <p className="conversation-change-empty" role="status">{t('正在读取差异…', 'Loading diff…')}</p>}
    <ErrorNote error={detail.error} onRetry={retry} />
    {data?.changes.map(change => <section className="conversation-change-patch" key={change.id}>
      <div className="conversation-change-patch-head">
        <span>{({host: 'Crossnode', codex: 'Codex', claude: 'Claude Code', dsh: 'DeepSeek', antigravity: 'Antigravity', minimax: 'MiniMax', zcode: 'ZCode', grok: 'Grok'} as Record<string, string>)[change.source] ?? change.source}{change.diff_scope === 'fragment' ? ' · ' + t('编辑片段', 'Edit fragment') : ''}{change.restored ? ' · ' + t('已撤销', 'Undone') : ''}</span>
        <time>{change.created_at ? new Date(change.created_at).toLocaleString(getLocale()) : ''}</time>
      </div>
      {change.diff ? <WrapRegion><pre tabIndex={0} className="conversation-change-diff" aria-label={t('文件差异', 'File diff')}>
        {changeDiffLines(change.diff, change.diff_scope === 'fragment').map((line, index) => <span className="conversation-change-diff-line" data-kind={line.kind} key={index}>
          <span className="conversation-change-line-number" aria-hidden="true">{line.before ?? ''}</span><span className="conversation-change-line-number" aria-hidden="true">{line.after ?? ''}</span><code>{line.text || ' '}</code>
        </span>)}
      </pre></WrapRegion> : <p className="conversation-change-empty">{t('这次改动未记录可查看的差异。', 'No viewable diff was recorded for this change.')}</p>}
      {change.diff_truncated && <p className="conversation-change-empty">{t('记录中的差异已截断。', 'The recorded diff is truncated.')}</p>}
      {change.restorable && change.operation_id && projectId && <RestoreRecordedChange projectId={projectId} operationId={change.operation_id} onChanged={() => {
        setReloadNonce(n => n + 1);
        onChanged();
        notifyConversationChanges(conversationId, team);
      }} />}
    </section>)}
    {data && data.changes.length === 0 && <p className="conversation-change-empty">{t('这次改动未记录可查看的差异。', 'No viewable diff was recorded for this change.')}</p>}
  </>;
}

export function ConversationChangesCard(props: ConversationChangesProps) {
  useLocale();
  const tools = useTaskBrowserTools();
  const summary = useConversationChanges(props);
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const listId = useId();
  useEffect(() => {setExpanded(false); setSelected(null);}, [props.conversationId, props.sessionId, props.team]);
  const data = summary.data;
  if (!data?.files.length) {
    if (summary.error) return <div className="conversation-changes-error"><ErrorNote error={summary.error} onRetry={summary.reload} /></div>;
    return summary.waitingLazy ? <span ref={summary.anchor} className="conversation-changes-anchor" aria-hidden="true" /> : null;
  }
  const openDiff = (fileId: string) => {
    if (tools) {
      tools.openChanges({
        conversationId: props.conversationId,
        team: props.team,
        sessionId: props.sessionId,
        projectId: props.projectId,
        selectedFileId: fileId,
        active: props.active,
        refreshKey: props.refreshKey,
      });
    } else {
      setSelected(fileId);
    }
  };
  const visible = expanded ? data.files : data.files.slice(0, 3);
  return <section className="conversation-changes-card" aria-label={props.sessionId ? t('本次回复改动的文件', 'Files changed in this reply') : t('本次会话改动的文件', 'Files changed in this conversation')}>
    <div className="conversation-changes-head">
      <strong>{t(`已更改 ${data.files.length} 个文件`, `Changed ${data.files.length} files`)}</strong>
    </div>
    <SmoothHeight><div className="conversation-changes-files" id={listId}>
      {visible.map(file => <button type="button" className="conversation-change-row" key={file.id} onClick={() => openDiff(file.id)} aria-label={t('查看差异：', 'View diff: ') + file.path}>
        <FileTypeIcon path={file.path} size={15} /><FileName file={file} />{file.restored && <span className="conversation-change-restored">{t('已撤销', 'Undone')}</span>}<DiffStats additions={file.additions} deletions={file.deletions} />
      </button>)}
    </div></SmoothHeight>
    <div className="conversation-changes-footer">
      {data.files.length > 3 ? <button type="button" className="conversation-changes-more" aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(value => !value)}>
        {expanded ? t('收起', 'Show fewer') : t(`再显示 ${data.files.length - 3} 个文件`, `Show ${data.files.length - 3} more files`)}<Icon name="chev" size={12} />
      </button> : <button type="button" className="conversation-changes-more" onClick={() => openDiff(data.files[0].id)}>{t('查看全部', 'See all')}</button>}
      <DiffStats additions={data.additions} deletions={data.deletions} />
    </div>
    {summary.error && <div className="conversation-changes-error"><ErrorNote error={summary.error} onRetry={summary.reload} /></div>}
    {selected && !tools && <ConversationChangesDetail {...props} files={data.files} selected={selected} onSelect={setSelected} onClose={() => setSelected(null)} onChanged={summary.reload} />}
  </section>;
}

export function ConversationChangesPane({
  request,
  focusNonce,
  conversationScope,
  onSwitchScope,
  onOpenFile,
  panelActions,
}: {
  request: ChangesPaneRequest;
  focusNonce: number;
  conversationScope?: ChangesPaneRequest;
  onSwitchScope?: (next: ChangesPaneRequest) => void;
  onOpenFile?: (ref: FileRef) => void;
  panelActions?: ReactNode;
}) {
  useLocale();
  const [replyScope, setReplyScope] = useState<ChangesPaneRequest | null>(() => request.sessionId ? request : null);
  const internalSwitch = useRef(false);
  const lastConvScope = useRef(conversationScope?.conversationId);
  useEffect(() => {
    if (lastConvScope.current !== conversationScope?.conversationId) {
      lastConvScope.current = conversationScope?.conversationId;
      setReplyScope(null);
    }
  }, [conversationScope?.conversationId]);
  useEffect(() => {
    if (request.sessionId) {
      setReplyScope(request);
    } else if (!internalSwitch.current) {
      setReplyScope(null);
    }
    internalSwitch.current = false;
  }, [request, focusNonce]);

  const summary = useConversationChanges({
    conversationId: request.conversationId,
    team: request.team,
    sessionId: request.sessionId,
    projectId: request.projectId,
    active: request.active,
    refreshKey: request.refreshKey,
  });
  const data = summary.data;
  const files = useMemo(() => data?.files ?? [], [data?.files]);
  const scopeKey = `${Boolean(request.team)}:${request.conversationId}:${request.sessionId ?? 'all'}`;
  const detailCache = useRef(new Map<string, Detail>());
  const listRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const lastFocusRef = useRef(-1);
  const lastScopeRef = useRef('');

  useEffect(() => {
    detailCache.current.clear();
    setQuery('');
  }, [scopeKey]);

  useEffect(() => {
    if (!data) return;
    const focusChanged = focusNonce !== lastFocusRef.current;
    const scopeChanged = scopeKey !== lastScopeRef.current;
    if (request.selectedFileId && focusChanged && files.some(file => file.id === request.selectedFileId)) {
      lastFocusRef.current = focusNonce;
      lastScopeRef.current = scopeKey;
      setExpandedIds(new Set([request.selectedFileId]));
      const targetId = request.selectedFileId;
      requestAnimationFrame(() => {
        listRef.current
          ?.querySelector<HTMLElement>(`[data-change-file-id="${CSS.escape(targetId)}"]`)
          ?.scrollIntoView({block: 'nearest'});
      });
      return;
    }
    if (scopeChanged || focusChanged) {
      lastFocusRef.current = focusNonce;
      lastScopeRef.current = scopeKey;
      if (!request.selectedFileId) {
        setExpandedIds(files.length > 0 && files.length <= 5 ? new Set([files[0].id]) : new Set());
      }
    }
  }, [data, files, focusNonce, scopeKey, request.selectedFileId]);

  const trimmed = query.trim().toLowerCase();
  const filtered = useMemo(
    () => trimmed ? files.filter(file => file.path.toLowerCase().includes(trimmed)) : files,
    [files, trimmed],
  );
  const allExpanded = filtered.length > 0 && filtered.every(file => expandedIds.has(file.id));
  const largeDiff = !!data && (files.length > 5 || ((data.additions ?? 0) + (data.deletions ?? 0)) > 400);

  const toggleFile = (id: string) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAll = () => {
    if (allExpanded) setExpandedIds(new Set());
    else setExpandedIds(new Set(filtered.map(file => file.id)));
  };
  const switchTo = (next: ChangesPaneRequest) => {
    if (!onSwitchScope) return;
    internalSwitch.current = true;
    onSwitchScope(next);
  };

  return <section className="changes-pane" aria-label={t('文件变更', 'File changes')}>
    <header className="changes-pane-head">
      <div className="changes-pane-scope">
        {replyScope && conversationScope && onSwitchScope ? (
          <div className="changes-pane-switch" role="group" aria-label={t('变更范围', 'Change scope')}>
            <button type="button" aria-pressed={!!request.sessionId} onClick={() => switchTo({...replyScope, selectedFileId: undefined})}>
              {t('本轮回复', 'This reply')}
            </button>
            <button type="button" aria-pressed={!request.sessionId} onClick={() => switchTo({...conversationScope, selectedFileId: undefined})}>
              {t('本次会话', 'Conversation')}
            </button>
          </div>
        ) : (
          <span className="changes-pane-title">{request.sessionId ? t('本轮回复变更', 'Reply changes') : t('本次会话变更', 'Conversation changes')}</span>
        )}
        {data && files.length > 0 ? (
          <span className="changes-pane-meta">
            <span>{t(`${files.length} 个文件`, `${files.length} files`)}</span>
            <DiffStats additions={data.additions} deletions={data.deletions} />
            {largeDiff ? <span className="changes-pane-badge">{t('较多变更', 'Large diff')}</span> : null}
          </span>
        ) : null}
      </div>
      <div className="changes-pane-tools">
        <Button small variant="quiet" iconOnly icon="search" aria-pressed={searchOpen}
          onClick={() => {
            setSearchOpen(prev => {
              const next = !prev;
              if (next) requestAnimationFrame(() => searchInputRef.current?.focus());
              else setQuery('');
              return next;
            });
          }}>{t('筛选文件', 'Filter files')}</Button>
        {filtered.length > 0 ? (
          <Button small variant="quiet" iconOnly icon="records" aria-pressed={allExpanded}
            onClick={toggleAll}>{allExpanded ? t('全部收起', 'Collapse all') : t('全部展开', 'Expand all')}</Button>
        ) : null}
        {panelActions}
      </div>
    </header>
    {searchOpen ? (
      <div className="changes-pane-search">
        <input ref={searchInputRef} className="input" type="search" value={query}
          placeholder={t('按文件名或路径筛选…', 'Filter by file name or path…')}
          aria-label={t('筛选变更文件', 'Filter changed files')}
          onChange={event => setQuery(event.target.value)} />
      </div>
    ) : null}
    <div className="changes-pane-list" ref={listRef}>
      <ErrorNote error={summary.error} onRetry={summary.reload} />
      {summary.loading && !data ? (
        <div className="changes-pane-empty" aria-live="polite">{t('正在读取文件变更…', 'Loading file changes…')}</div>
      ) : files.length === 0 ? (
        <div className="changes-pane-empty">
          <Icon name="diff" size={24} />
          <b>{t('文件变更会显示在这里', 'File changes appear here')}</b>
          <span>{t('本会话还没有记录到文件修改。', 'No file edits have been recorded in this conversation yet.')}</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="changes-pane-empty">
          <b>{t('没有匹配的文件', 'No matching files')}</b>
          <span>{t('尝试更换搜索关键词。', 'Try another filter query.')}</span>
        </div>
      ) : (
        filtered.map(file => {
          const isExpanded = expandedIds.has(file.id);
          const parts = changePathParts(file.path);
          const dir = parts.directory.replace(/[\\/]+$/, '');
          const cacheKey = `${scopeKey}:${file.id}`;
          return (
            <section className="changes-pane-item" key={file.id} data-expanded={isExpanded ? 'true' : 'false'} data-change-file-id={file.id}>
              <div className="changes-pane-row">
                <button type="button" className="changes-pane-toggle" aria-expanded={isExpanded} onClick={() => toggleFile(file.id)} title={file.path}>
                  <Icon name="chev" size={13} className="changes-pane-chev" />
                  <FileTypeIcon path={file.path} size={15} />
                  <span className="changes-pane-file-meta">
                    <span className="changes-pane-name">{parts.name}</span>
                    {dir ? <span className="changes-pane-dir">{dir}</span> : null}
                  </span>
                  {file.restored ? <span className="conversation-change-restored">{t('已撤销', 'Undone')}</span> : null}
                  <DiffStats additions={file.additions} deletions={file.deletions} />
                </button>
                {onOpenFile ? (
                  <button type="button" className="changes-pane-open-file" title={t('在 Files 中打开', 'Open in Files')}
                    aria-label={t('在 Files 中打开 ', 'Open in Files: ') + file.path}
                    onClick={() => onOpenFile({path: file.path})}><Icon name="external" size={13} /></button>
                ) : null}
              </div>
              {isExpanded ? (
                <div className="changes-pane-diff">
                  <ChangeFileDiffBody
                    conversationId={request.conversationId}
                    team={request.team}
                    sessionId={request.sessionId}
                    projectId={request.projectId}
                    fileId={file.id}
                    file={file}
                    cached={detailCache.current.get(cacheKey)}
                    onLoaded={loaded => detailCache.current.set(cacheKey, loaded)}
                    onChanged={() => {
                      detailCache.current.delete(cacheKey);
                      summary.reload();
                    }}
                  />
                </div>
              ) : null}
            </section>
          );
        })
      )}
    </div>
  </section>;
}

export function ConversationChangesDetail({files, selected, onSelect, onClose, onChanged, ...props}: ConversationChangesProps & {
  files: ChangeFile[]; selected: string; onSelect: (id: string) => void; onClose: () => void; onChanged: () => void;
}) {
  const file = files.find(entry => entry.id === selected);
  return <Dialog open onClose={onClose} title={t('文件变更', 'File changes')} layout="drawer" wide className="conversation-changes-dialog">
    <div className="conversation-changes-detail">
      <nav className="conversation-changes-nav" aria-label={t('改动文件', 'Changed files')}>
        {files.map(entry => <button key={entry.id} type="button" className="conversation-change-row" aria-current={entry.id === selected ? 'true' : undefined} onClick={() => onSelect(entry.id)} title={entry.path}>
          <FileTypeIcon path={entry.path} size={15} /><FileName file={entry} /><DiffStats additions={entry.additions} deletions={entry.deletions} />
        </button>)}
      </nav>
      <div className="conversation-change-content" key={selected}>
        <ChangeFileDiffBody
          conversationId={props.conversationId}
          team={props.team}
          sessionId={props.sessionId}
          projectId={props.projectId}
          fileId={selected}
          file={file}
          onChanged={onChanged}
          showTitle
        />
      </div>
    </div>
  </Dialog>;
}

function RestoreRecordedChange({projectId, operationId, onChanged}: {projectId: string; operationId: string; onChanged: () => void}) {
  const [key] = useState(() => {
    const pending = pendingRestoreIntent(intents.get(), projectId, operationId);
    return pending ? (pending.params as {request: {arguments: {idempotency_key: string}}}).request.arguments.idempotency_key : newId('restore-change');
  });
  const [armed, setArmed] = useState(false), [busy, setBusy] = useState(false), [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<ApiError>();
  const lock = useRef(false);
  const restore = async () => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(undefined);
    try {
      const pending = pendingRestoreIntent(intents.get(), projectId, operationId);
      const result = pending ? await replayIntent(pending) : await ownerToolMutation(projectId, 'changes_restore', {operation_id: operationId, idempotency_key: key}, t('撤销这次写入', 'Undo this write'));
      const operation = (result as {data?: {status?: string; result?: {error?: {code?: string; message?: string}}}}).data;
      setStatus(operation?.status ?? 'unknown');
      if (operation?.status === 'succeeded') {toast(t('已撤销这次写入', 'Write undone'), 'ok'); onChanged();}
      else if (operation?.result?.error) {
        const failure = operation.result.error;
        setError(new ApiError(failure.code ?? 'RESTORE_FAILED', failure.code === 'VERSION_CONFLICT'
          ? t('文件已有后续修改，已保留当前内容。', 'This file has later edits. Its current content was preserved.')
          : failure.message ?? t('撤销未完成，请查看操作记录。', 'Undo did not finish. Check the operation record.'), null, false));
      }
    } catch (caught) {setError(toApiError(caught, null, true));}
    finally {lock.current = false; setBusy(false);}
  };
  return <div className="conversation-change-restore">
    {status === 'succeeded' ? <span role="status">{t('已撤销这次写入', 'Write undone')}</span> : status ? <span role="status">{({failed: t('撤销未完成', 'Undo failed'), partial: t('部分文件已撤销，请查看操作记录', 'Partially undone; check the operation record'), unknown: t('撤销结果待核对，请查看操作记录', 'Undo result unconfirmed; check the operation record'), awaiting_approval: t('原撤销请求尚未执行，请查看操作记录', 'The original undo request has not executed; check its operation record')} as Record<string, string>)[status] ?? t('撤销请求状态：', 'Undo request status: ') + status}</span> : !armed ? <Button small variant="quiet" icon="undo" onClick={() => setArmed(true)}>{pendingRestoreIntent(intents.get(), projectId, operationId) ? t('核对原撤销请求', 'Check original undo request') : t('撤销这次写入', 'Undo this write')}</Button> : <>
      <p>{t('恢复该次写入涉及的所有文件。若文件已有后续修改，将保留现状。', 'Restore all files in this write. Later edits are preserved.')}</p>
      <div className="conversation-change-restore-actions"><Button small busy={busy} onClick={() => void restore()}>{error?.uncertain ? t('核对原请求', 'Check original request') : t('确认撤销', 'Confirm undo')}</Button><Button small variant="quiet" disabled={busy} onClick={() => setArmed(false)}>{t('取消', 'Cancel')}</Button></div>
    </>}
    <ErrorNote error={error} />
  </div>;
}
