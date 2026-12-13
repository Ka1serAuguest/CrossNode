import { WrapRegion } from '../ui-word-wrap.tsx';
import { useEffect, useMemo, useState } from 'react';
import { t as tr, useLocale } from '../lib-i18n.ts';
import { mutate, newId, read, toApiError, type Data } from '../lib-api.ts';
import { useResource } from '../lib-hooks.ts';
import { shortHash } from '../lib-format.ts';
import { opStatus } from '../lib-labels.ts';
import { toast } from '../lib-store.ts';
import { Button, Dialog, ErrorNote, Loading, Notice, Pill, useAction } from '../ui-kit.tsx';
import { Segmented } from '../ui-forms.tsx';
import { Icon } from '../ui-icons.tsx';
import type { WorkspaceSummary } from './WorktreeControl.tsx';

function DiffPreview({ text }: { text: string }) {
  useLocale();
  const rows = text.split('\n');
  return (
    <WrapRegion><pre tabIndex={0}
      className="mono worktree-diff-pre"
      style={{
        margin: 0,
        padding: 10,
        borderRadius: 8,
        border: '1px solid var(--line)',
        background: 'var(--paper-2)',
        fontSize: 12,
        maxHeight: 280,
      }}
    >
      {rows.map((line, i) => {
        const color =
          line.startsWith('+') && !line.startsWith('+++')
            ? 'var(--sage-ink, #1f7a4c)'
            : line.startsWith('-') && !line.startsWith('---')
              ? 'var(--brick)'
              : line.startsWith('@@')
                ? 'var(--ink-3)'
                : undefined;
        return (
          <div key={i} style={color ? { color } : undefined}>
            {line || ' '}
          </div>
        );
      })}
    </pre></WrapRegion>
  );
}

const KIND_BADGE: Record<'added' | 'modified' | 'deleted' | 'untracked', string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  untracked: '?',
};

type DeliveryTab = 'copy' | 'git';

/**
 * Full-lifecycle Worktree management dialog:
 * - Tab 1 ("带回主目录"): auto-discovers all changed files (added, modified,
 *   untracked, deleted), previews diffs/conflicts, supports explicit conflict
 *   overwrite, and applies changes atomically into primary.
 * - Tab 2 ("Git 提交与合并"): commits worktree changes to the worktree branch
 *   and merges or squash-merges back into the primary branch with optional cleanup.
 * - Also supports opening the worktree directory in Explorer / VS Code / Cursor
 *   and safely removing the worktree + managed branch.
 */
export function WorktreeDialog({
  projectId,
  workspaceId,
  workspace,
  removed,
  onClose,
  onRemoved,
  onChanged,
  onContinueNew,
}: {
  projectId: string;
  workspaceId: string;
  workspace?: WorkspaceSummary | null;
  removed?: boolean;
  onClose: () => void;
  onRemoved?: () => void;
  onChanged?: () => void;
  onContinueNew?: () => void;
}) {
  useLocale();
  const [tab, setTab] = useState<DeliveryTab>('copy');
  const changes = useResource(
    removed ? null : `wt-changes:${projectId}:${workspaceId}`,
    (signal) => read('workspaces.changes', { project_id: projectId, workspace_id: workspaceId }, signal),
  );
  const capabilities = useResource(`ext-cap:${projectId}`, (signal) =>
    read('files.external_capabilities', { project_id: projectId }, signal),
  );
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [initializedSelection, setInitializedSelection] = useState(false);
  const [plan, setPlan] = useState<Data<'workspaces.compare'> | null>(null);
  const [integrateKey, setIntegrateKey] = useState<string | null>(null);
  const [done, setDone] = useState<Data<'workspaces.integrate'> | null>(null);
  const [deleteBranch, setDeleteBranch] = useState(true);

  // Git Commit & Merge state
  const [commitMessage, setCommitMessage] = useState('');
  const [commitResult, setCommitResult] = useState<Data<'workspaces.commit'> | null>(null);
  const [mergeMode, setMergeMode] = useState<'merge' | 'squash'>('merge');
  const [mergeMessage, setMergeMessage] = useState('');
  const [deleteAfterMerge, setDeleteAfterMerge] = useState(true);
  const [mergeResult, setMergeResult] = useState<Data<'workspaces.merge'> | null>(null);

  const action = useAction();

  const allFiles = useMemo(() => changes.data?.files ?? [], [changes.data?.files]);

  useEffect(() => {
    if (!changes.data || initializedSelection) return;
    setSelected(new Set(allFiles.slice(0, 100).map((f) => f.path)));
    setInitializedSelection(true);
  }, [changes.data, initializedSelection, allFiles]);

  const pickedPaths = useMemo(
    () => allFiles.map((f) => f.path).filter((p) => selected.has(p)).slice(0, 100),
    [allFiles, selected],
  );
  const conflicts = plan?.files.filter((f) => f.conflict) ?? [];
  const binaryFiles = plan?.files.filter((f) => f.binary) ?? [];
  const pendingWrites = plan?.files.filter((f) => !f.unchanged && !f.binary) ?? [];

  const branchRef = changes.data?.branch_ref ?? workspace?.branch_ref ?? null;
  const branchName = branchRef?.replace(/^refs\/heads\//, '') ?? null;
  const isManagedBranch = !!branchRef?.startsWith('refs/heads/crossnode/');
  const codeRoot = changes.data?.code_root ?? workspace?.code_root ?? workspace?.root ?? '';
  const baseCommit = changes.data?.base_commit ?? workspace?.base_commit ?? '';
  const status = changes.data?.status ?? workspace?.status ?? 'ready';
  const uncommittedCount = changes.data?.uncommitted_count ?? 0;
  const aheadCommits = changes.data?.ahead_commits ?? 0;
  const primaryBranch = changes.data?.primary_branch ?? null;
  const primaryDirty = changes.data?.primary_dirty ?? false;

  const isRemoved = !!removed || changes.error?.code === 'NOT_FOUND';

  const resetCopyState = () => {
    setPlan(null);
    setIntegrateKey(null);
    setDone(null);
  };

  const togglePath = (filePath: string) => {
    resetCopyState();
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const toggleAll = () => {
    resetCopyState();
    if (pickedPaths.length === Math.min(allFiles.length, 100)) {
      setSelected(new Set());
    } else {
      setSelected(new Set(allFiles.slice(0, 100).map((f) => f.path)));
    }
  };

  const uncheckPaths = (pathsToDrop: string[]) => {
    const dropSet = new Set(pathsToDrop);
    resetCopyState();
    setSelected((prev) => new Set([...prev].filter((p) => !dropSet.has(p))));
  };

  const runCompare = async () => {
    if (!pickedPaths.length) return;
    await action.run('compare', async () => {
      setDone(null);
      const compared = await read('workspaces.compare', {
        project_id: projectId,
        workspace_id: workspaceId,
        paths: pickedPaths,
      });
      setPlan(compared);
      setIntegrateKey(newId('integrate'));
      return compared;
    });
  };

  const runIntegrate = async (overwriteConflicts = false) => {
    if (!pickedPaths.length) return;
    if (
      overwriteConflicts &&
      !confirm(
        tr(
          `确认用工作树版本覆盖主目录中已修改的 ${conflicts.length} 个冲突文件吗？`,
          `Overwrite ${conflicts.length} conflicted file(s) in primary with the worktree version?`,
        ),
      )
    ) {
      return;
    }
    await action.run(
      'integrate',
      async () => {
        let activePlan = plan;
        let activeKey = integrateKey;
        const planMatches =
          activePlan &&
          activePlan.files.length === pickedPaths.length &&
          activePlan.files.every((f, idx) => f.path === pickedPaths[idx]);
        if (!activePlan || !activeKey || !planMatches) {
          activePlan = await read('workspaces.compare', {
            project_id: projectId,
            workspace_id: workspaceId,
            paths: pickedPaths,
          });
          activeKey = newId('integrate');
          setPlan(activePlan);
          setIntegrateKey(activeKey);
          if (activePlan.files.some((f) => f.binary)) {
            return undefined;
          }
          if (!overwriteConflicts && activePlan.files.some((f) => f.conflict)) {
            return undefined;
          }
        }
        const verifiedPlan = activePlan;
        const verifiedKey = overwriteConflicts ? newId('integrate') : activeKey;
        const result = await mutate(
          'workspaces.integrate',
          {
            project_id: projectId,
            workspace_id: workspaceId,
            paths: verifiedPlan.files.map((f) => f.path),
            inspection_hash: verifiedPlan.inspection_hash,
            idempotency_key: verifiedKey,
            ...(overwriteConflicts ? { overwrite_conflicts: true } : {}),
          },
          tr('将工作树改动带回主目录', 'Integrate worktree changes to primary'),
          { project_id: projectId },
        );
        setDone(result);
        setPlan(null);
        setIntegrateKey(null);
        changes.reload();
        onChanged?.();
        return result;
      },
      tr('已将改动带回主目录', 'Changes integrated to primary'),
    );
  };

  const runCommit = async () => {
    const trimmed = commitMessage.trim();
    if (!trimmed) return;
    await action.run(
      'commit',
      async () => {
        const res = await mutate(
          'workspaces.commit',
          {
            project_id: projectId,
            workspace_id: workspaceId,
            message: trimmed,
            idempotency_key: newId('wtcommit'),
          },
          tr('提交工作树改动', 'Commit worktree changes'),
          { project_id: projectId },
        );
        setCommitResult(res);
        setCommitMessage('');
        resetCopyState();
        changes.reload();
        onChanged?.();
        return res;
      },
      tr('工作树改动已提交', 'Worktree changes committed'),
    );
  };

  const runMerge = async () => {
    if (!branchRef) return;
    const modeLabel =
      mergeMode === 'squash'
        ? tr('压缩合并 (Squash)', 'squash-merge')
        : tr('合并 (Merge)', 'merge');
    if (
      !confirm(
        deleteAfterMerge
          ? tr(
              `确认将分支「${branchName || workspaceId}」${modeLabel}到主分支「${primaryBranch || 'HEAD'}」，并在成功后自动删除该工作树与托管分支吗？`,
              `Confirm ${modeLabel} of "${branchName || workspaceId}" into "${primaryBranch || 'HEAD'}" and remove the worktree afterward?`,
            )
          : tr(
              `确认将分支「${branchName || workspaceId}」${modeLabel}到主分支「${primaryBranch || 'HEAD'}」吗？`,
              `Confirm ${modeLabel} of "${branchName || workspaceId}" into "${primaryBranch || 'HEAD'}"?`,
            ),
      )
    ) {
      return;
    }
    const res = await action.run(
      'merge',
      async () => {
        const merged = await mutate(
          'workspaces.merge',
          {
            project_id: projectId,
            workspace_id: workspaceId,
            mode: mergeMode,
            ...(mergeMessage.trim() ? { commit_message: mergeMessage.trim() } : {}),
            delete_after: deleteAfterMerge,
            idempotency_key: newId('wtmerge'),
          },
          tr('合并工作树分支回主分支', 'Merge worktree branch into primary'),
          { project_id: projectId },
        );
        setMergeResult(merged);
        onChanged?.();
        if (merged.removed) {
          onRemoved?.();
        } else {
          changes.reload();
        }
        return merged;
      },
      tr('已合并回主分支', 'Merged into primary branch'),
    );
    if (res?.removed) {
      onClose();
    }
  };

  const runRemove = async (force = false) => {
    if (
      !force &&
      !confirm(
        isManagedBranch && deleteBranch
          ? tr(
              `删除工作树「${branchName || workspaceId}」及其分支？已带回主目录的改动不会受影响。`,
              `Remove worktree "${branchName || workspaceId}" and its managed branch? Changes already integrated into primary are kept.`,
            )
          : tr(
              `删除工作树「${branchName || workspaceId}」的本地目录？`,
              `Remove the local directory for worktree "${branchName || workspaceId}"?`,
            ),
      )
    ) {
      return;
    }
    try {
      const removedRes = await action.run(
        'remove',
        () =>
          mutate(
            'workspaces.remove',
            {
              project_id: projectId,
              workspace_id: workspaceId,
              force,
              delete_branch: isManagedBranch ? deleteBranch : false,
            },
            tr('删除工作树', 'Remove worktree'),
            { project_id: projectId },
          ),
        tr('工作树已删除', 'Worktree removed'),
      );
      if (removedRes) {
        onRemoved?.();
        onChanged?.();
        onClose();
      }
    } catch (error) {
      const apiErr = toApiError(error);
      if (!force && apiErr.code === 'VERSION_CONFLICT' && /uncommitted changes/i.test(apiErr.message)) {
        if (
          confirm(
            tr(
              '该工作树中仍有未提交的改动，确认强制删除并丢弃未提交内容吗？',
              'This worktree still has uncommitted changes. Force remove and discard them?',
            ),
          )
        ) {
          void runRemove(true);
        }
      }
    }
  };

  const copyPath = () => {
    if (!codeRoot || !navigator.clipboard) return;
    void navigator.clipboard.writeText(codeRoot).then(
      () => toast(tr('已复制工作树路径', 'Worktree path copied'), 'ok'),
      () => toast(tr('复制失败', 'Copy failed'), 'bad'),
    );
  };

  const openExternalDir = async (extAction: 'reveal' | 'editor') => {
    try {
      const res = await read('files.open_external', {
        project_id: projectId,
        workspace_id: workspaceId,
        path: '.',
        action: extAction,
      });
      if (extAction === 'editor' && res.editor) {
        toast(tr(`已在 ${res.editor} 中打开工作树`, `Opened worktree in ${res.editor}`), 'ok');
      }
    } catch (err) {
      toast(toApiError(err).message, 'bad');
    }
  };

  if (isRemoved) {
    return (
      <Dialog
        open
        onClose={onClose}
        title={tr('工作树已移除', 'Worktree removed')}
        description={tr(
          '该对话绑定的本地工作树目录已不存在，历史消息仍完整保留。',
          'The local worktree bound to this conversation has been removed. Message history is preserved.',
        )}
        footer={
          <div className="row" style={{ gap: 8 }}>
            <Button onClick={onClose}>{tr('关闭', 'Close')}</Button>
            {onContinueNew ? (
              <Button
                variant="primary"
                onClick={() => {
                  onClose();
                  onContinueNew();
                }}
              >
                {tr('新建对话继续', 'Continue in new chat')}
              </Button>
            ) : null}
          </div>
        }
      >
        <Notice tone="muted" title={tr('工作树记录已清理', 'Worktree cleaned up')}>
          {tr(
            `工作树编号 ${workspaceId} 已删除，无法继续在原目录中写入。如需继续开发，请开启新对话。`,
            `Worktree ${workspaceId} was removed and can no longer be written to. Start a new conversation to continue working.`,
          )}
        </Notice>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={tr('工作树管理', 'Worktree')}
      description={tr(
        '查看当前隔离工作树的全部改动，按文件带回主目录、通过 Git 提交合并，或清理工作树。',
        'Inspect changes in this isolated worktree, copy them to primary, commit & merge via Git, or clean up.',
      )}
      footer={
        <div className="row wrap-row" style={{ width: '100%', justifyContent: 'space-between', gap: 10 }}>
          <div className="row wrap-row" style={{ gap: 10 }}>
            <Button
              small
              variant="danger"
              icon="trash"
              busy={action.busy === 'remove'}
              disabled={!!action.busy && action.busy !== 'remove'}
              onClick={() => void runRemove(false)}
            >
              {tr('删除工作树', 'Remove worktree')}
            </Button>
            {isManagedBranch ? (
              <label className="row" style={{ gap: 6, fontSize: 12, color: 'var(--ink-2)', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={deleteBranch}
                  disabled={!!action.busy}
                  onChange={(e) => setDeleteBranch(e.target.checked)}
                />
                <span>{tr('同时删除分支', 'Also delete branch')}</span>
              </label>
            ) : null}
          </div>
          <div className="row wrap-row" style={{ gap: 8 }}>
            <Button onClick={onClose}>{tr('关闭', 'Close')}</Button>
            {tab === 'copy' ? (
              <>
                <Button
                  disabled={!pickedPaths.length || !!action.busy}
                  busy={action.busy === 'compare'}
                  onClick={() => void runCompare()}
                >
                  {tr('预览改动', 'Preview diff')}
                </Button>
                <Button
                  variant="primary"
                  disabled={
                    !pickedPaths.length ||
                    !!action.busy ||
                    conflicts.length > 0 ||
                    binaryFiles.length > 0 ||
                    (!!plan && pendingWrites.length === 0)
                  }
                  busy={action.busy === 'integrate'}
                  onClick={() => void runIntegrate(false)}
                >
                  {pickedPaths.length
                    ? tr(`带回主目录（${pickedPaths.length}）`, `Apply to primary (${pickedPaths.length})`)
                    : tr('带回主目录', 'Apply to primary')}
                </Button>
              </>
            ) : null}
          </div>
        </div>
      }
    >
      <div className="stack">
        <div className="wt-meta-card">
          <div className="row wrap-row" style={{ justifyContent: 'space-between', gap: 8 }}>
            <div className="row wrap-row" style={{ gap: 8 }}>
              <Icon name="branch" size={14} />
              <strong className="mono">{branchName || workspaceId}</strong>
              {status === 'ready_degraded' ? (
                <Pill tone="wait">{tr('初始化降级', 'Bootstrap degraded')}</Pill>
              ) : (
                <Pill tone="active">{tr('已就绪', 'Ready')}</Pill>
              )}
              {baseCommit ? (
                <span className="muted mono" style={{ fontSize: 11.5 }}>
                  {tr('基于 ', 'base ')}
                  {shortHash(baseCommit)}
                </span>
              ) : null}
            </div>
            <div className="wt-meta-actions">
              {capabilities.data?.reveal ? (
                <Button small variant="quiet" icon="folderOpen" onClick={() => void openExternalDir('reveal')}>
                  {tr('打开文件夹', 'Open folder')}
                </Button>
              ) : null}
              {capabilities.data?.editor ? (
                <Button small variant="quiet" icon="code" onClick={() => void openExternalDir('editor')}>
                  {tr(`在 ${capabilities.data.editor.label} 打开`, `Open in ${capabilities.data.editor.label}`)}
                </Button>
              ) : null}
              {codeRoot ? (
                <Button small variant="quiet" icon="copy" onClick={copyPath}>
                  {tr('复制路径', 'Copy path')}
                </Button>
              ) : null}
            </div>
          </div>
          {codeRoot ? (
            <div className="mono muted" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
              {codeRoot}
            </div>
          ) : null}
        </div>

        <Segmented
          label={tr('交付方式', 'Delivery mode')}
          value={tab}
          onChange={setTab}
          options={[
            [
              'copy',
              tr(
                `带回主目录${allFiles.length ? ` (${allFiles.length})` : ''}`,
                `Apply to primary${allFiles.length ? ` (${allFiles.length})` : ''}`,
              ),
            ],
            [
              'git',
              tr(
                `Git 提交与合并${aheadCommits > 0 ? ` (${aheadCommits})` : ''}`,
                `Git commit & merge${aheadCommits > 0 ? ` (${aheadCommits})` : ''}`,
              ),
            ],
          ]}
        />

        <ErrorNote error={changes.error ?? action.error} onRetry={changes.reload} />

        {changes.loading && !changes.data ? <Loading label={tr('扫描工作树改动', 'Scanning worktree changes')} /> : null}

        {tab === 'copy' ? (
          <>
            {done ? (
              'unchanged' in done ? (
                <Notice tone="muted" title={tr('主目录内容已一致', 'Primary already matches')}>
                  {tr('所选文件在主目录与工作树中完全一致，没有需要写入的改动。', 'Selected files already match primary.')}
                </Notice>
              ) : (
                <Notice tone="accepted" title={tr('已带回主目录', 'Applied to primary')}>
                  {tr('操作状态：', 'Operation status: ')}
                  {opStatus[done.data.status]?.[0] ?? done.data.status}
                  {tr('。现在可以在主目录继续工作，或点击左下角删除此工作树。', '. You can continue in primary or remove this worktree below.')}
                </Notice>
              )
            ) : null}

            {changes.data ? (
              allFiles.length === 0 ? (
                <Notice tone="muted" title={tr('暂无文件改动', 'No changed files yet')}>
                  {tr(
                    '当前工作树相对于基准提交没有任何新增、修改或删除的文件。',
                    'This worktree has no added, modified, or deleted files relative to its base commit.',
                  )}
                </Notice>
              ) : (
                <div className="stack tight">
                  <div className="row wrap-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="muted" style={{ fontSize: 12.5 }}>
                      {tr(
                        `检测到 ${allFiles.length} 个改动文件${changes.data.truncated ? '（仅显示前 200 个）' : ''}`,
                        `${allFiles.length} changed file(s) detected${changes.data.truncated ? ' (showing first 200)' : ''}`,
                      )}
                    </span>
                    <div className="row" style={{ gap: 6 }}>
                      <Button small variant="quiet" onClick={toggleAll}>
                        {pickedPaths.length === Math.min(allFiles.length, 100)
                          ? tr('取消全选', 'Deselect all')
                          : tr('全选', 'Select all')}
                      </Button>
                      <Button
                        small
                        variant="quiet"
                        icon="refresh"
                        onClick={() => {
                          resetCopyState();
                          setInitializedSelection(false);
                          changes.reload();
                        }}
                      >
                        {tr('刷新', 'Refresh')}
                      </Button>
                    </div>
                  </div>
                  <div className="wt-file-list">
                    {allFiles.map((item) => {
                      const checked = selected.has(item.path);
                      return (
                        <label key={item.path} className="wt-file-row" style={{ cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!!action.busy}
                            onChange={() => togglePath(item.path)}
                          />
                          <span className="wt-file-kind" data-kind={item.kind}>
                            {KIND_BADGE[item.kind]}
                          </span>
                          <span className="mono grow" style={{ wordBreak: 'break-all' }}>
                            {item.path}
                          </span>
                          {item.kind === 'deleted' ? (
                            <span className="muted" style={{ fontSize: 11.5 }}>
                              {tr('将从主目录删除', 'Deletes from primary')}
                            </span>
                          ) : null}
                        </label>
                      );
                    })}
                  </div>
                </div>
              )
            ) : null}

            {plan ? (
              <div className="stack">
                {binaryFiles.length > 0 ? (
                  <Notice
                    tone="wait"
                    title={tr(`${binaryFiles.length} 个二进制/非 UTF-8 文件无法按文本复制带回`, `${binaryFiles.length} binary/non-UTF-8 file(s) cannot be text-copied`)}
                    action={
                      <div className="row" style={{ gap: 6 }}>
                        <Button small onClick={() => uncheckPaths(binaryFiles.map((f) => f.path))}>
                          {tr('跳过二进制文件', 'Skip binary files')}
                        </Button>
                        <Button small variant="quiet" onClick={() => setTab('git')}>
                          {tr('改用 Git 合并', 'Use Git merge')}
                        </Button>
                      </div>
                    }
                  >
                    {tr('图片等二进制文件建议在「Git 提交与合并」标签页通过 Git 完整合并回主分支。', 'Use the Git Commit & Merge tab to deliver binary assets cleanly.')}
                  </Notice>
                ) : null}
                {conflicts.length > 0 ? (
                  <Notice
                    tone="bad"
                    title={tr(`${conflicts.length} 个文件在主目录也有独立修改`, `${conflicts.length} file(s) also modified in primary`)}
                    action={
                      <div className="row wrap-row" style={{ gap: 6 }}>
                        <Button small onClick={() => uncheckPaths(conflicts.map((f) => f.path))}>
                          {tr('跳过冲突文件', 'Skip conflicts')}
                        </Button>
                        {binaryFiles.length === 0 ? (
                          <Button
                            small
                            variant="danger"
                            busy={action.busy === 'integrate'}
                            onClick={() => void runIntegrate(true)}
                          >
                            {tr('以工作树为准覆盖并带回', 'Overwrite primary with worktree')}
                          </Button>
                        ) : null}
                      </div>
                    }
                  >
                    {tr(
                      '为保护主目录修改，默认已拦截冲突文件。你可以跳过它们，或在核对下方 Diff 后选择以工作树版本覆盖。',
                      'Conflicted files are blocked by default. Skip them or review the diff below and overwrite primary.',
                    )}
                  </Notice>
                ) : null}
                {plan.files.map((file) => (
                  <details key={file.path} open={file.conflict || file.binary || plan.files.length <= 3}>
                    <summary style={{ cursor: 'pointer', fontSize: 12.5 }} className="row wrap-row">
                      <span className="mono grow">{file.path}</span>
                      {file.binary ? (
                        <Pill tone="wait">{tr('二进制', 'Binary')}</Pill>
                      ) : file.conflict ? (
                        <Pill tone="bad">{tr('冲突', 'Conflict')}</Pill>
                      ) : file.unchanged ? (
                        <Pill tone="muted">{tr('无变化', 'Unchanged')}</Pill>
                      ) : file.delete ? (
                        <Pill tone="bad">{tr('将从主目录删除', 'Will delete')}</Pill>
                      ) : (
                        <Pill tone="active">{tr('将写入主目录', 'Will apply')}</Pill>
                      )}
                    </summary>
                    <div className="stack tight" style={{ marginTop: 6 }}>
                      {file.binary ? (
                        <span className="muted" style={{ fontSize: 12 }}>
                          {file.unsupported_reason || tr('二进制或非 UTF-8 文件，无法展示文本 Diff。', 'Binary or non-UTF-8 file.')}
                        </span>
                      ) : (
                        <>
                          <span className="muted" style={{ fontSize: 11.5 }}>
                            {tr('基线 ', 'Base ')}
                            <span className="mono">{shortHash(file.base_hash)}</span>
                            {tr(' · 主目录 ', ' · Primary ')}
                            <span className="mono">{shortHash(file.target_hash)}</span>
                            {tr(' · 工作树 ', ' · Worktree ')}
                            <span className="mono">{file.delete ? tr('已删除', 'deleted') : shortHash(file.source_hash)}</span>
                          </span>
                          {file.diff ? <DiffPreview text={file.diff} /> : null}
                        </>
                      )}
                    </div>
                  </details>
                ))}
              </div>
            ) : null}
          </>
        ) : (
          <div className="stack">
            <div className="wt-git-box stack tight">
              <div className="row wrap-row" style={{ justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                  {tr('1. 提交工作树改动到分支', '1. Commit worktree changes')}
                </span>
                <div className="row" style={{ gap: 6 }}>
                  <Pill tone={uncommittedCount > 0 ? 'active' : 'muted'}>
                    {tr(`未提交改动 ${uncommittedCount}`, `${uncommittedCount} uncommitted`)}
                  </Pill>
                  <Button small variant="quiet" icon="refresh" onClick={changes.reload}>
                    {tr('刷新', 'Refresh')}
                  </Button>
                </div>
              </div>
              {commitResult ? (
                <Notice tone="accepted" title={tr('已提交到工作树分支', 'Committed to worktree branch')}>
                  <span className="mono">{commitResult.summary}</span>
                </Notice>
              ) : null}
              <div className="row wrap-row" style={{ gap: 8 }}>
                <input
                  className="input grow"
                  value={commitMessage}
                  disabled={uncommittedCount === 0 || !!action.busy}
                  placeholder={
                    uncommittedCount > 0
                      ? tr('输入提交说明，例如 feat: 优化工作树交付流程', 'Commit message, e.g. feat: polish worktree flow')
                      : tr('工作树当前没有未提交的改动', 'No uncommitted changes in worktree')
                  }
                  onChange={(e) => setCommitMessage(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && commitMessage.trim() && uncommittedCount > 0 && !action.busy) {
                      e.preventDefault();
                      void runCommit();
                    }
                  }}
                />
                <Button
                  variant="primary"
                  disabled={uncommittedCount === 0 || !commitMessage.trim() || !!action.busy}
                  busy={action.busy === 'commit'}
                  onClick={() => void runCommit()}
                >
                  {tr('提交改动', 'Commit')}
                </Button>
              </div>
            </div>

            <div className="wt-git-box stack tight">
              <div className="row wrap-row" style={{ justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                  {tr(
                    `2. 合并回主分支${primaryBranch ? ` (${primaryBranch})` : ''}`,
                    `2. Merge into primary${primaryBranch ? ` (${primaryBranch})` : ''}`,
                  )}
                </span>
                <Pill tone={aheadCommits > 0 ? 'active' : 'muted'}>
                  {tr(`领先主分支 ${aheadCommits} 个提交`, `${aheadCommits} commit(s) ahead`)}
                </Pill>
              </div>
              {primaryDirty ? (
                <Notice tone="wait" title={tr('主目录存在未提交的已跟踪改动', 'Primary has uncommitted tracked changes')}>
                  {tr(
                    'Git 合并要求主目录的已跟踪文件保持干净，请先在主目录提交或暂存改动后再执行合并（或改用「带回主目录」直接复制文件）。',
                    'Git merge requires a clean primary working tree. Commit or stash primary edits first, or use "Apply to primary".',
                  )}
                </Notice>
              ) : null}
              {mergeResult ? (
                <Notice tone="accepted" title={tr('分支已合并回主分支', 'Branch merged into primary')}>
                  {tr('最新提交 ', 'New HEAD ')}
                  <span className="mono">{shortHash(mergeResult.merged_oid)}</span>
                  {mergeResult.cleanup_warning
                    ? tr(`（合并已成功，但自动清理工作树时跳过：${mergeResult.cleanup_warning}）`, ` (merged, but cleanup skipped: ${mergeResult.cleanup_warning})`)
                    : ''}
                </Notice>
              ) : null}
              <Segmented
                label={tr('合并方式', 'Merge mode')}
                value={mergeMode}
                onChange={setMergeMode}
                options={[
                  ['merge', tr('保留提交历史 (Merge)', 'Merge commit')],
                  ['squash', tr('压缩为单个提交 (Squash)', 'Squash & commit')],
                ]}
              />
              {mergeMode === 'squash' ? (
                <input
                  className="input"
                  value={mergeMessage}
                  disabled={!!action.busy}
                  placeholder={tr(
                    `压缩提交说明（默认：Merge worktree branch ${branchName || workspaceId}）`,
                    `Squash commit message (default: Merge worktree branch ${branchName || workspaceId})`,
                  )}
                  onChange={(e) => setMergeMessage(e.target.value)}
                />
              ) : null}
              <div className="row wrap-row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                <label className="row" style={{ gap: 6, fontSize: 12.5, color: 'var(--ink-2)', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={deleteAfterMerge}
                    disabled={!!action.busy}
                    onChange={(e) => setDeleteAfterMerge(e.target.checked)}
                  />
                  <span>{tr('合并成功后自动删除工作树与托管分支', 'Remove worktree and managed branch after merge')}</span>
                </label>
                <Button
                  variant="primary"
                  disabled={!branchRef || aheadCommits === 0 || primaryDirty || !!action.busy}
                  busy={action.busy === 'merge'}
                  onClick={() => void runMerge()}
                >
                  {tr('合并回主分支', 'Merge to primary')}
                </Button>
              </div>
              {aheadCommits === 0 ? (
                <span className="muted" style={{ fontSize: 12 }}>
                  {uncommittedCount > 0
                    ? tr('请先在上方提交工作树改动，提交后即可合并回主分支。', 'Commit your worktree changes above first to enable merging.')
                    : tr('工作树分支相对主分支暂无新提交。', 'No commits ahead of primary branch yet.')}
                </span>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}
