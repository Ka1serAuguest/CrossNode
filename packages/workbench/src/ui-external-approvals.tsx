import { WrapRegion } from './ui-word-wrap.tsx';
import { useId, useMemo, useState } from 'react';
import { mutate, read, type Data } from './lib-api.ts';
import { useLiveResource } from './lib-live-resource.ts';
import { useOnChange, useVisiblePoll } from './lib-hooks2.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import { Button, ErrorNote, useAction } from './ui-kit.tsx';
import './styles-external-approvals.css';

export interface ExternalWritePreviewFile {
  path: string;
  external: boolean;
  created: boolean;
  deleted: boolean;
  diff: string;
  diff_truncated: boolean;
}

type ApprovalListItem = Data<'approvals.list'>[number];

type ApprovalListItemWithExternalFields = ApprovalListItem & {
  conversation_id?: string | null;
  approval_reason?: string | null;
  external_paths?: readonly string[] | null;
  preview_files?: readonly ExternalWritePreviewFile[] | null;
};

export interface ExternalWriteApprovalRecord {
  operation_id: string;
  tool: string;
  approval_state: string;
  operation_status: string;
  created_at: string;
  session_id: string | null;
  conversation_id: string | null;
  approval_reason: 'external_write';
  external_paths: string[];
  preview_files: ExternalWritePreviewFile[];
}

const EMPTY_APPROVALS: ExternalWriteApprovalRecord[] = [];
const EMPTY_LIST: ApprovalListItem[] = [];

function toExternalWriteApproval(item: ApprovalListItem): ExternalWriteApprovalRecord | null {
  const candidate = item as ApprovalListItemWithExternalFields;
  if (candidate.approval_state !== 'pending' || candidate.approval_reason !== 'external_write') {
    return null;
  }
  const externalPaths = Array.isArray(candidate.external_paths)
    ? candidate.external_paths.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    : [];
  const previewFiles = Array.isArray(candidate.preview_files)
    ? candidate.preview_files
        .filter((entry): entry is ExternalWritePreviewFile => Boolean(entry && typeof entry.path === 'string'))
        .map((entry) => ({
          path: entry.path,
          external: Boolean(entry.external),
          created: Boolean(entry.created),
          deleted: Boolean(entry.deleted),
          diff: typeof entry.diff === 'string' ? entry.diff : '',
          diff_truncated: Boolean(entry.diff_truncated),
        }))
    : [];
  return {
    operation_id: candidate.operation_id,
    tool: candidate.tool,
    approval_state: candidate.approval_state,
    operation_status: candidate.operation_status,
    created_at: candidate.created_at,
    session_id: candidate.session_id ?? null,
    conversation_id: candidate.conversation_id ?? null,
    approval_reason: 'external_write',
    external_paths: externalPaths,
    preview_files: previewFiles,
  };
}

function splitFilePath(rawPath: string): { dir: string; base: string } {
  const normalized = rawPath.replace(/[\\/]+$/, '');
  const lastSlash = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (lastSlash < 0) return { dir: '', base: rawPath };
  const base = normalized.slice(lastSlash + 1);
  const dir = normalized.slice(0, lastSlash);
  if (!base) return { dir: '', base: rawPath };
  return { dir, base };
}

type DiffLineOp = 'add' | 'del' | 'hunk' | 'meta' | 'ctx';

function diffLineOp(line: string): DiffLineOp {
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+++') || line.startsWith('---')) return 'meta';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'ctx';
}

function parseDiffLines(diff: string): string[] {
  const trimmed = diff.replace(/\r?\n$/, '');
  if (!trimmed) return [];
  return trimmed.split(/\r?\n/);
}

export function useExternalWriteApprovals({
  projectId,
  conversationId,
  active,
  refreshKey,
  onChanged,
}: {
  projectId: string;
  conversationId?: string;
  active: boolean;
  refreshKey?: number;
  onChanged?: () => void;
}) {
  const key = `external-write-approvals:${projectId}:${conversationId ?? ''}`;
  const source = useLiveResource(key, (signal) =>
    conversationId
      ? read('approvals.list', { project_id: projectId, conversation_id: conversationId }, signal)
      : Promise.resolve(EMPTY_LIST),
  );

  const records = useMemo(() => {
    const raw = source.data;
    if (!raw?.length) return EMPTY_APPROVALS;
    const matched: ExternalWriteApprovalRecord[] = [];
    for (const item of raw) {
      const record = toExternalWriteApproval(item);
      if (record) matched.push(record);
    }
    return matched.length ? matched : EMPTY_APPROVALS;
  }, [source.data]);

  useOnChange(() => source.reload(true), [refreshKey]);
  useOnChange(() => {
    if (active) source.reload(false);
  }, [active]);
  useVisiblePoll(() => {
    if (active || records.length > 0) source.reload(false);
  }, 1500);

  const changed = () => {
    source.reload(true);
    onChanged?.();
  };

  return {
    records,
    error: source.error,
    reload: () => source.reload(true),
    changed,
  };
}

export function ExternalWriteApprovalEntries({
  projectId,
  records,
  onChanged,
}: {
  projectId: string;
  records: ExternalWriteApprovalRecord[];
  onChanged: () => void;
}) {
  useLocale();
  if (!records.length) return null;
  return (
    <section
      className="external-approvals"
      aria-label={tr('工作区外文件修改确认', 'External file edit confirmations')}
    >
      {records.map((record) => (
        <ExternalWriteApprovalCard
          key={record.operation_id}
          projectId={projectId}
          record={record}
          onChanged={onChanged}
        />
      ))}
    </section>
  );
}

function ExternalWriteApprovalCard({
  projectId,
  record,
  onChanged,
}: {
  projectId: string;
  record: ExternalWriteApprovalRecord;
  onChanged: () => void;
}) {
  useLocale();
  const noteId = useId();
  const [note, setNote] = useState('');
  const action = useAction();

  const isRestore = record.tool === 'changes_restore';
  const files: ExternalWritePreviewFile[] = record.preview_files.length
    ? record.preview_files
    : record.external_paths.map((path) => ({
        path,
        external: true,
        created: false,
        deleted: false,
        diff: '',
        diff_truncated: false,
      }));

  const decide = (approved: boolean) => {
    const trimmedNote = note.trim().slice(0, 2000);
    const resolvedNote = approved
      ? trimmedNote || tr('已批准本次修改工作区外文件', 'Approved external file edit')
      : trimmedNote || tr('已拒绝修改工作区外文件', 'Denied external file edit');
    const label = approved
      ? tr('批准外部文件修改', 'Approve external file edit')
      : tr('拒绝外部文件修改', 'Deny external file edit');
    void action.run(approved ? 'approve' : 'deny', async () => {
      await mutate(
        'approvals.decide',
        {
          project_id: projectId,
          operation_id: record.operation_id,
          approved,
          note: resolvedNote,
        },
        label,
        { project_id: projectId },
      );
      onChanged();
    });
  };

  const title = isRestore
    ? tr('工作区外文件恢复需要确认', 'Confirm restore outside workspace')
    : tr('工作区外文件修改需要确认', 'Confirm edit outside workspace');

  return (
    <article className="external-approval-entry">
      <div className="external-approval-card">
        <header className="external-approval-heading">
          <span className="external-approval-dot" aria-hidden="true" />
          <h3 className="external-approval-title">{title}</h3>
          <span className="external-approval-badge">{tr('项目外', 'Outside project')}</span>
        </header>

        <div className="external-approval-body">
          {files.length > 0 ? (
            <ul className="external-approval-files">
              {files.map((file, index) => {
                const { dir, base } = splitFilePath(file.path);
                const diffLines = parseDiffLines(file.diff);
                const actionTag = file.created
                  ? { tone: 'create', label: tr('新建', 'Create') }
                  : file.deleted
                    ? { tone: 'delete', label: tr('删除', 'Delete') }
                    : { tone: 'edit', label: tr('修改', 'Edit') };

                return (
                  <li key={`${file.path}:${index}`} className="external-approval-file">
                    <div className="external-approval-file-head" title={file.path}>
                      <div className="external-approval-file-path">
                        <strong className="external-approval-file-base">{base}</strong>
                        {dir ? (
                          <span className="external-approval-file-dir" title={file.path}>
                            {dir}
                          </span>
                        ) : null}
                      </div>
                      <div className="external-approval-file-tags">
                        <span className="external-approval-tag" data-tone={actionTag.tone}>
                          {actionTag.label}
                        </span>
                        {file.external ? (
                          <span className="external-approval-tag" data-tone="external">
                            {tr('项目外', 'External')}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {diffLines.length > 0 ? (
                      <details className="external-approval-diff" open={files.length <= 2}>
                        <summary>{tr('改动预览', 'Diff preview')}</summary>
                        <WrapRegion><div className="external-approval-diff-well" tabIndex={0}>
                          <pre className="external-approval-diff-code">
                            <code>
                              {diffLines.map((line, lineIndex) => (
                                <span
                                  key={lineIndex}
                                  className="external-approval-diff-line"
                                  data-op={diffLineOp(line)}
                                >
                                  {line || ' '}
                                </span>
                              ))}
                            </code>
                          </pre>
                        </div></WrapRegion>
                        {file.diff_truncated ? (
                          <p className="external-approval-diff-truncated">
                            {tr('差异预览已截断，仅显示部分变更。', 'Diff preview truncated; showing partial changes.')}
                          </p>
                        ) : null}
                      </details>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}

          <div className="external-approval-note">
            <input
              id={noteId}
              type="text"
              className="input external-approval-note-input"
              value={note}
              maxLength={2000}
              disabled={action.busy !== null}
              aria-label={tr('审批说明（可选）', 'Optional decision note')}
              placeholder={tr('可选说明（拒绝或批准原因）…', 'Optional note…')}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>

          {action.error ? (
            <div className="external-approval-error">
              <ErrorNote error={action.error} />
            </div>
          ) : null}
        </div>

        <footer className="external-approval-footer">
          <Button
            small
            className="external-approval-deny"
            busy={action.busy === 'deny'}
            disabled={action.busy !== null}
            onClick={() => decide(false)}
          >
            {tr('拒绝', 'Deny')}
          </Button>
          <Button
            small
            className="external-approval-allow"
            busy={action.busy === 'approve'}
            disabled={action.busy !== null}
            onClick={() => decide(true)}
          >
            {isRestore
              ? tr('允许本次恢复', 'Allow restore')
              : tr('允许本次修改', 'Allow once')}
          </Button>
        </footer>
      </div>
    </article>
  );
}
