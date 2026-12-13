import { useWordWrap } from './ui-word-wrap.tsx';
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { t, useLocale } from './lib-i18n.ts';
import { read, toApiError, type ApiError, type Data } from './lib-api.ts';
import { buildHighlightLineStates, highlightLinesWindow, type Token } from './lib-highlight.ts';
import {
  buildLineOffsets,
  DEFAULT_LINE_HEIGHT,
  shouldVirtualizeCode,
  visibleLineWindow,
} from './lib-code-virtual.ts';
import { fileName, lineSuffix, resolveFrom, truncatePreviewText, type FileRef } from './lib-file-refs.ts';
import { copyText, ReplyActionsContext, revealLabel, type ReplyActions } from './ui-file-refs.tsx';
import { ReplyImageContext, type ReplyImageContextValue } from './ui-reply-image.tsx';
import { ContextMenu, type ContextMenuItem } from './ui-context-menu.tsx';
import { Markdown } from './ui-markdown.tsx';
import { Button, ErrorNote } from './ui-kit.tsx';
import { Icon } from './ui-icons.tsx';
import { FileTypeIcon } from './ui-file-icons.tsx';
import { Tip } from './ui-tip.tsx';
import { StepImageViewer } from './ui-step-image-viewer.tsx';
import './styles-file-viewer.css';

type Preview = Data<'files.preview'>;
type DirectoryEntry = Data<'files.list'>['entries'][number];
const MARKDOWN = /\.(md|mdx|markdown)$/i;
const DEFAULT_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
// Rendered Markdown mounts rich DOM trees; oversized Markdown previews slice leading text
// while Source view uses virtualized CodeView to display the entire file up to 10 MiB.
const MARKDOWN_PREVIEW_MAX_LINES = 4_000;
const MARKDOWN_PREVIEW_MAX_CHARS = 512 * 1024;

function size(bytes: number) {
  return bytes < 1024 ? bytes + ' B' : bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KB'
    : (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

function limitSize(bytes: number) {
  return bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0
    ? `${bytes / (1024 * 1024)} MB`
    : size(bytes);
}

function isAbsoluteDisplayPath(value: string) {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/');
}

export function fullDisplayPath(root: string | undefined, relative: string, suffix = '') {
  if (!root || isAbsoluteDisplayPath(relative)) return (relative || '/') + suffix;
  const sep = root.includes('\\') && !root.startsWith('/') ? '\\' : '/';
  const base = root.replace(/[\\/]+$/, '') || sep;
  if (!relative) return base + suffix;
  return base + sep + relative.replaceAll('/', sep) + suffix;
}

function BreadcrumbTreePopover({
  projectId,
  workspaceId,
  rootDir,
  currentPath,
  anchorRect,
  triggerEl,
  onOpenFile,
  onClose,
}: {
  projectId: string;
  workspaceId?: string | null;
  rootDir: string;
  currentPath: string;
  anchorRect: DOMRect;
  triggerEl: HTMLElement | null;
  onOpenFile: (ref: FileRef) => void;
  onClose: () => void;
}) {
  useLocale();
  const [entriesByDir, setEntriesByDir] = useState<Record<string, DirectoryEntry[]>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [errorByDir, setErrorByDir] = useState<Record<string, ApiError | null>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const popoverRef = useRef<HTMLDivElement>(null);
  const loadedRef = useRef(new Set<string>());
  const genRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const fetchDir = useCallback(async (targetDir: string, gen: number) => {
    if (loadedRef.current.has(targetDir)) return;
    loadedRef.current.add(targetDir);
    setLoadingDirs((prev) => ({ ...prev, [targetDir]: true }));
    setErrorByDir((prev) => ({ ...prev, [targetDir]: null }));
    try {
      const result = await read('files.list', {
        project_id: projectId,
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        path: targetDir,
      });
      if (genRef.current !== gen) return;
      setEntriesByDir((prev) => ({ ...prev, [targetDir]: result.entries }));
    } catch (failure) {
      if (genRef.current !== gen) return;
      loadedRef.current.delete(targetDir);
      setErrorByDir((prev) => ({ ...prev, [targetDir]: toApiError(failure) }));
    } finally {
      if (genRef.current === gen) setLoadingDirs((prev) => ({ ...prev, [targetDir]: false }));
    }
  }, [projectId, workspaceId]);

  const bumpGen = useCallback(() => {
    genRef.current += 1;
  }, []);

  useEffect(() => {
    const gen = ++genRef.current;
    setEntriesByDir({});
    setLoadingDirs({});
    setErrorByDir({});
    setExpanded({});
    loadedRef.current.clear();
    void fetchDir(rootDir, gen);
    return () => bumpGen();
  }, [rootDir, fetchDir, bumpGen]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
      triggerEl?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target as Node | null;
      if (!node) return;
      if (popoverRef.current?.contains(node) || triggerEl?.contains(node)) return;
      onCloseRef.current();
    };
    const onResize = () => onCloseRef.current();
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [triggerEl]);

  const toggleDir = (dirPath: string) => {
    const nextOpen = !expanded[dirPath];
    setExpanded((prev) => ({ ...prev, [dirPath]: nextOpen }));
    if (nextOpen) void fetchDir(dirPath, genRef.current);
  };

  const renderEntries = (dir: string, depth: number): ReactNode => {
    const entries = entriesByDir[dir];
    const pad = 8 + depth * 14;
    if (errorByDir[dir]) {
      const msg = errorByDir[dir]!.code === 'NOT_FOUND' ? t('目录不存在', 'Folder not found') : errorByDir[dir]!.message;
      return <div className="breadcrumb-tree-note" style={{ paddingLeft: pad }}>{msg}</div>;
    }
    if (!entries) {
      if (loadingDirs[dir] || depth === 0) {
        return <div className="breadcrumb-tree-note" style={{ paddingLeft: pad }} aria-live="polite">{t('正在读取…', 'Loading…')}</div>;
      }
      return null;
    }
    if (!entries.length) {
      return <div className="breadcrumb-tree-note" style={{ paddingLeft: pad }}>{t('空目录', 'Empty folder')}</div>;
    }
    return entries.map((entry) => {
      if (entry.kind === 'directory') {
        const isOpen = !!expanded[entry.path];
        return (
          <Fragment key={entry.path}>
            <button
              type="button"
              role="treeitem"
              aria-expanded={isOpen}
              className="breadcrumb-tree-row"
              data-entry-kind="directory"
              data-entry-path={entry.path}
              style={{ paddingLeft: pad }}
              onClick={() => toggleDir(entry.path)}
            >
              <span className="breadcrumb-tree-chev" aria-hidden="true"><Icon name="chev" size={13} /></span>
              <span className="breadcrumb-tree-name"><bdi>{entry.name}</bdi></span>
            </button>
            {isOpen ? renderEntries(entry.path, depth + 1) : null}
          </Fragment>
        );
      }
      const isCurrent = entry.path === currentPath;
      return (
        <button
          key={entry.path}
          type="button"
          role="treeitem"
          aria-selected={isCurrent}
          aria-current={isCurrent ? 'page' : undefined}
          className="breadcrumb-tree-row"
          data-entry-kind="file"
          data-entry-path={entry.path}
          data-current={isCurrent ? 'true' : undefined}
          style={{ paddingLeft: pad }}
          onClick={() => {
            onOpenFile({ path: entry.path });
            onClose();
          }}
        >
          <span className="breadcrumb-tree-icon" aria-hidden="true"><FileTypeIcon path={entry.path} size={14} /></span>
          <span className="breadcrumb-tree-name"><bdi>{entry.name}</bdi></span>
        </button>
      );
    });
  };

  const width = 280;
  const left = Math.max(8, Math.min(anchorRect.left, window.innerWidth - width - 8));
  const top = Math.min(anchorRect.bottom + 6, window.innerHeight - 160);
  const maxHeight = Math.max(140, Math.min(380, window.innerHeight - top - 16));

  return createPortal(
    <div
      ref={popoverRef}
      className="breadcrumb-popover"
      style={{ left, top, width, maxHeight }}
    >
      <div className="breadcrumb-tree" role="tree" aria-label={t('目录文件', 'Directory files')}>
        {renderEntries(rootDir, 0)}
      </div>
    </div>,
    document.body,
  );
}

function FileBreadcrumb({
  projectId,
  workspaceId,
  path,
  lineSuffixText = '',
  root,
  external = false,
  onOpenFile,
}: {
  projectId: string;
  workspaceId?: string | null;
  path: string;
  lineSuffixText?: string;
  root?: string;
  external?: boolean;
  onOpenFile: (ref: FileRef) => void;
}) {
  useLocale();
  const externalView = external || isAbsoluteDisplayPath(path);
  const windowsPath = /^[A-Za-z]:[\\/]/.test(path);
  const posixAbsolute = !windowsPath && path.startsWith('/');
  const clean = path.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  const parts = clean ? clean.split('/').filter(Boolean) : [];
  const sep = windowsPath || (!posixAbsolute && root && root.includes('\\') && !root.startsWith('/')) ? '\\' : '/';
  const navRef = useRef<HTMLElement>(null);
  const [popover, setPopover] = useState<{
    key: string;
    dirPath: string;
    rect: DOMRect;
    triggerEl: HTMLElement;
  } | null>(null);

  useEffect(() => { setPopover(null); }, [projectId, clean, externalView]);

  useLayoutEffect(() => {
    const el = navRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [clean, lineSuffixText]);

  const separator = <span className="file-pane-crumb-sep" aria-hidden="true">{sep}</span>;

  return <>
    <nav ref={navRef} className="file-pane-breadcrumb" aria-label={t('文件路径', 'File path')}>
      {parts.map((part, index) => {
        const isFile = index === parts.length - 1;
        const dirPath = isFile ? parts.slice(0, -1).join('/') : parts.slice(0, index + 1).join('/');
        const externalPrefix = posixAbsolute ? '/' : '';
        const externalSegmentPath = externalPrefix + parts.slice(0, index + 1).join(sep);
        const fullPath = externalView
          ? (isFile ? path + lineSuffixText : externalSegmentPath)
          : fullDisplayPath(root, isFile ? clean : dirPath, isFile ? lineSuffixText : '');
        const segmentKey = isFile ? 'file:' + clean : 'dir:' + dirPath;
        const label = (index === 0 && posixAbsolute ? '/' : '') + (isFile ? part + lineSuffixText : part);
        const isExpanded = !externalView && popover?.key === segmentKey;
        return (
          <span key={segmentKey} className="file-pane-crumb-group">
            {index > 0 ? separator : null}
            <Tip label={fullPath} align="start" wide disabled={!!popover}>
              {externalView ? (
                <span
                  className={isFile ? 'file-pane-crumb file-pane-crumb-file file-pane-crumb-static' : 'file-pane-crumb file-pane-crumb-dir file-pane-crumb-static'}
                  data-crumb-kind={isFile ? 'file' : 'directory'}
                >
                  <bdi>{label}</bdi>
                </span>
              ) : (
                <button
                  type="button"
                  className={isFile ? 'file-pane-crumb file-pane-crumb-file' : 'file-pane-crumb file-pane-crumb-dir'}
                  data-crumb-kind={isFile ? 'file' : 'directory'}
                  data-dir-path={dirPath}
                  aria-haspopup="tree"
                  aria-expanded={isExpanded}
                  onClick={(event) => {
                    const triggerEl = event.currentTarget;
                    const rect = triggerEl.getBoundingClientRect();
                    setPopover((prev) => (prev?.key === segmentKey ? null : { key: segmentKey, dirPath, rect, triggerEl }));
                  }}
                >
                  <bdi>{label}</bdi>
                </button>
              )}
            </Tip>
          </span>
        );
      })}
    </nav>
    {!externalView && popover ? (
      <BreadcrumbTreePopover
        projectId={projectId}
        workspaceId={workspaceId}
        rootDir={popover.dirPath}
        currentPath={clean}
        anchorRect={popover.rect}
        triggerEl={popover.triggerEl}
        onOpenFile={onOpenFile}
        onClose={() => setPopover(null)}
      />
    ) : null}
  </>;
}

/** Read-only file view for the conversation tools panel (CCD's Files pane). */
export function FilePane({
  projectId,
  workspaceId,
  fileRef,
  actions,
  onOpenWeb,
  projectRoot,
  onProjectRoot,
}: {
  projectId: string;
  workspaceId?: string | null;
  fileRef: FileRef;
  actions: ReplyActions;
  onOpenWeb: (url: string, path?: string) => void;
  projectRoot?: string;
  onProjectRoot?: (root: string) => void;
}) {
  useLocale();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [source, setSource] = useState(false);
  const wrap = useWordWrap('file');
  const { wrapped } = wrap;
  const [attempt, setAttempt] = useState(0);
  const onProjectRootRef = useRef(onProjectRoot);
  onProjectRootRef.current = onProjectRoot;
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    read(
      'files.preview',
      {
        project_id: projectId,
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        path: fileRef.path,
      },
      controller.signal,
    ).then((value) => {
      if (controller.signal.aborted) return;
      setPreview(value);
      if (value.root) onProjectRootRef.current?.(value.root);
    }, (failure) => {
      if (controller.signal.aborted) return;
      const apiError = toApiError(failure);
      if (apiError.code === 'NOT_FOUND') actionsRef.current.invalidateLocate?.(fileRef.path);
      setPreview(null);
      setError(apiError);
    });
    return () => controller.abort();
  }, [projectId, workspaceId, fileRef.path, attempt]);

  const path = preview?.path ?? fileRef.path;
  const externalFile = preview?.external === true;
  const normalizedPath = path.replaceAll('\\', '/');
  const directory = normalizedPath.includes('/') ? normalizedPath.slice(0, normalizedPath.lastIndexOf('/')) : '';
  const markdown = preview?.kind === 'text' && MARKDOWN.test(path);
  const markdownDisplay = useMemo(
    () =>
      preview?.kind === 'text' && markdown && !source
        ? truncatePreviewText(preview.content, MARKDOWN_PREVIEW_MAX_LINES, MARKDOWN_PREVIEW_MAX_CHARS)
        : null,
    [preview, markdown, source],
  );
  const [copiedFull, setCopiedFull] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    setCopiedFull(false);
    window.clearTimeout(copyTimerRef.current);
    return () => window.clearTimeout(copyTimerRef.current);
  }, [preview]);
  // Links inside a previewed document resolve against that document's folder.
  // Images in a document are usually written relative to it (`img/a.png`), unlike reply text.
  const nested = useMemo<ReplyActions>(() => ({
    ...actions,
    openFile: (ref) => actions.openFile(resolveFrom(directory, ref)),
    ...(actions.readPreview ? { readPreview: (target: string, signal?: AbortSignal, scopeKey?: string) => actions.readPreview!(
      /^([\\/]|[A-Za-z]:|\.\.?[\\/])/.test(target) || !directory ? resolveFrom(directory, { path: target }).path
        : directory + '/' + target, signal, scopeKey) } : {}),
  }), [actions, directory]);
  const previewLoadSeqRef = useRef(0);
  const lastPreviewRef = useRef<Preview | null>(null);
  if (lastPreviewRef.current !== preview) {
    lastPreviewRef.current = preview;
    previewLoadSeqRef.current += 1;
  }
  const previewLoadSeq = previewLoadSeqRef.current;
  const filePreviewImageContext = useMemo<ReplyImageContextValue>(
    () => ({ scopeKey: `file-pane:${path}:${previewLoadSeq}` }),
    [path, previewLoadSeq],
  );
  const [zoomed, setZoomed] = useState(false);
  const zoomOpener = useRef<HTMLButtonElement>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const [menuAnchor, setMenuAnchor] = useState<{ x: number; y: number } | null>(null);
  const viewerId = useId();
  const capabilities = actions.capabilities;
  const external = (action: 'default' | 'reveal' | 'editor') =>
    void actions.openExternal?.({ path, ...(fileRef.line ? { line: fileRef.line } : {}) }, action);

  const externalItems: ContextMenuItem[] = [
    ...(actions.openExternal && capabilities?.editor ? [{
      id: 'editor',
      label: t(`在 ${capabilities.editor.label} 中打开`, `Open in ${capabilities.editor.label}`),
      icon: <Icon name="code" size={14} />,
      onSelect: () => external('editor'),
    }] : []),
    ...(actions.openExternal && capabilities?.default_app ? [{
      id: 'default',
      label: t('用默认应用打开', 'Open with default app'),
      icon: <Icon name="external" size={14} />,
      onSelect: () => external('default'),
    }] : []),
    ...(actions.openExternal && capabilities?.reveal ? [{
      id: 'reveal',
      label: revealLabel(capabilities),
      icon: <Icon name="folder" size={14} />,
      onSelect: () => external('reveal'),
    }] : []),
  ];
  const utilityItems: ContextMenuItem[] = [
    {
      id: 'copy',
      label: t('复制路径', 'Copy path'),
      icon: <Icon name="copy" size={14} />,
      onSelect: () => void copyText(path + lineSuffix(fileRef)),
    },
    {
      id: 'refresh',
      label: t('重新读取', 'Reload'),
      icon: <Icon name="refresh" size={14} />,
      onSelect: () => setAttempt((value) => value + 1),
    },
  ];
  const menuGroups = externalItems.length ? [externalItems, utilityItems] : [utilityItems];

  return <section {...(preview?.kind === 'text' && (!markdown || source) ? wrap.props : {})} className="file-pane" aria-label={t('文件预览', 'File preview')} data-external-file={externalFile ? 'true' : undefined}>
    <header className="file-pane-head">
      <FileBreadcrumb
        projectId={projectId}
        workspaceId={workspaceId}
        path={path}
        lineSuffixText={lineSuffix(fileRef)}
        root={preview?.root || projectRoot}
        external={externalFile}
        onOpenFile={actions.openFile}
      />
      {externalFile ? (
        <Tip label={t('此文件位于当前项目目录之外', 'This file is outside the current project folder')}>
          <span className="file-pane-external-badge">{t('项目外', 'Outside project')}</span>
        </Tip>
      ) : null}
      <div className="file-pane-tools">
        {markdown ? <div className="file-pane-switch" role="group" aria-label={t('显示方式', 'View')}>
          <button type="button" aria-pressed={!source} onClick={() => setSource(false)}>{t('预览', 'Preview')}</button>
          <button type="button" aria-pressed={source} onClick={() => setSource(true)}>{t('源码', 'Source')}</button>
        </div> : null}
        {preview?.kind === 'text' && (!markdown || source) ? wrap.button : null}
        <button
          ref={menuBtnRef}
          type="button"
          className="btn quiet sm icon"
          title={t('更多操作', 'More actions')}
          aria-label={t('更多操作', 'More actions')}
          aria-haspopup="menu"
          aria-expanded={!!menuAnchor}
          onClick={() => {
            if (menuAnchor) { setMenuAnchor(null); return; }
            const rect = menuBtnRef.current?.getBoundingClientRect();
            if (rect) setMenuAnchor({ x: rect.right, y: rect.bottom + 4 });
          }}
        >
          <Icon name="more" size={16} />
        </button>
      </div>
      {menuAnchor ? (
        <ContextMenu
          anchor={menuAnchor}
          label={t('文件操作', 'File actions')}
          groups={menuGroups}
          returnFocus={menuBtnRef.current}
          onClose={() => setMenuAnchor(null)}
        />
      ) : null}
    </header>
    <div className="file-pane-body">
      {error ? (error.code === 'NOT_FOUND' ? (
        <div className="file-pane-empty" data-file-missing="true">
          <Icon name="file" size={24} />
          <b>{t('文件不存在', 'File not found')}</b>
          <span>{t('该文件可能尚未创建，或已被移动、删除。', 'This file may not have been created yet, or it was moved or deleted.')}</span>
          <Button small variant="quiet" icon="refresh" onClick={() => setAttempt((value) => value + 1)}>{t('重新读取', 'Reload')}</Button>
        </div>
      ) : (
        <div className="file-pane-note"><ErrorNote error={error} onRetry={() => setAttempt((value) => value + 1)} /></div>
      ))
        : !preview ? <div className="file-pane-note" aria-live="polite">{t('正在读取…', 'Loading…')}</div>
          : preview.kind === 'image' ? <div className="file-pane-image">
            <button ref={zoomOpener} type="button" title={t('查看大图', 'View image')} onClick={() => setZoomed(true)}>
              <img src={preview.data_url} alt={fileName(path)} />
            </button>
            {zoomed ? <StepImageViewer id={viewerId} src={preview.data_url} name={fileName(path)}
              downloadUrl={preview.data_url} downloadName={fileName(path)} index={0} total={1}
              onIndexChange={() => {}} onClose={() => setZoomed(false)} returnFocus={zoomOpener.current} /> : null}
          </div>
            : preview.kind === 'web' ? <div className="file-pane-note">
              <p>{t('此类文件在浏览器标签中显示。', 'This file type is shown in a browser tab.')}</p>
              <Button small icon="eye" onClick={() => onOpenWeb(preview.file_url, preview.path)}>{t('在浏览器中打开', 'Open in browser')}</Button>
            </div>
              : preview.kind === 'unsupported' ? <div className="file-pane-note">
                <p>
                  {preview.reason === 'too_large'
                    ? t(
                        `文件过大（${size(preview.bytes)}），预览上限为 ${limitSize(preview.max_bytes ?? DEFAULT_PREVIEW_MAX_BYTES)}。`,
                        `File is too large (${size(preview.bytes)}); previews are limited to ${limitSize(preview.max_bytes ?? DEFAULT_PREVIEW_MAX_BYTES)}.`,
                      )
                    : t(`不支持预览此类文件（${size(preview.bytes)}）。`, `File previews are not supported for this file type (${size(preview.bytes)}).`)}
                </p>
                {actions.openExternal && capabilities && (capabilities.default_app || capabilities.reveal || (preview.reason === 'too_large' && capabilities.editor)) ? (
                  <div className="file-pane-note-actions">
                    {capabilities.default_app ? (
                      <Button small icon="external" onClick={() => external('default')}>
                        {t('用默认应用打开', 'Open with default app')}
                      </Button>
                    ) : null}
                    {capabilities.reveal ? (
                      <Button small variant="quiet" icon="folder" onClick={() => external('reveal')}>
                        {revealLabel(capabilities)}
                      </Button>
                    ) : null}
                    {preview.reason === 'too_large' && capabilities.editor ? (
                      <Button small variant="quiet" icon="code" onClick={() => external('editor')}>
                        {t(`在 ${capabilities.editor.label} 中打开`, `Open in ${capabilities.editor.label}`)}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
                : markdown && !source ? <>
                  {markdownDisplay?.truncated ? (
                    <div className="file-pane-truncated" role="status">
                      <span>{t('仅预览开头部分：此 Markdown 文件较大，可切换到源码查看完整内容。', 'Showing the beginning of this large Markdown file; switch to Source to browse it in full.')}</span>
                      <span className="file-pane-truncated-actions">
                        <Button small variant="quiet" onClick={() => setSource(true)}>
                          {t('查看完整源码', 'View full source')}
                        </Button>
                        <Button
                          small
                          variant="quiet"
                          onClick={() => {
                            void copyText(preview.content).then(() => {
                              setCopiedFull(true);
                              window.clearTimeout(copyTimerRef.current);
                              copyTimerRef.current = window.setTimeout(() => setCopiedFull(false), 1800);
                            });
                          }}
                        >
                          {copiedFull ? t('已复制', 'Copied') : t('复制全文', 'Copy full text')}
                        </Button>
                      </span>
                    </div>
                  ) : null}
                  <div className="file-pane-md">
                    <ReplyActionsContext.Provider value={nested}>
                      <ReplyImageContext.Provider value={filePreviewImageContext}>
                        <Markdown text={markdownDisplay?.text ?? preview.content} />
                      </ReplyImageContext.Provider>
                    </ReplyActionsContext.Provider>
                  </div>
                </>
                  : <CodeView key={path} code={preview.content} path={path} line={fileRef.line} endLine={fileRef.endLine} wrapped={wrapped} />}
    </div>
  </section>;
}

/** CCD's empty Files pane. */
export function FilePaneEmpty() {
  useLocale();
  return <div className="file-pane-empty">
    <Icon name="folder" size={24} />
    <b>{t('打开的文件会显示在这里', 'Open files appear here')}</b>
    <span>{t('点击对话中的文件路径即可在这里打开。', 'Click a file path in the conversation to open it.')}</span>
  </div>;
}

function leadingIndentCols(lineTokens: readonly Token[]): number {
  let cols = 0;
  for (const token of lineTokens) {
    for (let index = 0; index < token.v.length; index++) {
      const ch = token.v[index];
      if (ch === ' ') cols += 1;
      else if (ch === '\t') cols += 2;
      else return Math.min(24, Math.floor(cols / 2) * 2);
    }
  }
  return 0;
}

function CodeView({ code, path, line, endLine, wrapped }: { code: string; path: string; line?: number; endLine?: number; wrapped: boolean }) {
  const { rawLines, totalChars, maxLineChars } = useMemo(() => {
    const normalized = code.replace(/\r\n?/g, '\n');
    const lines = normalized.split('\n');
    let widest = 0;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > widest) widest = lines[i].length;
    }
    return { rawLines: lines, totalChars: normalized.length, maxLineChars: widest };
  }, [code]);
  const extension = /\.([\w-]+)$/.exec(path)?.[1] ?? '';
  const count = rawLines.length;
  const virtualized = shouldVirtualizeCode(count, totalChars);
  const digits = Math.max(2, String(count).length);
  const scroller = useRef<HTMLDivElement>(null);
  const linesContainerRef = useRef<HTMLDivElement>(null);
  const targetRow = useRef<HTMLDivElement>(null);
  const first = line && line <= count ? line : undefined;
  const last = first ? Math.min(count, endLine ?? first) : undefined;

  const [viewport, setViewport] = useState({ height: 640, width: 640 });
  const [scrollTop, setScrollTop] = useState(0);
  const [measureVersion, setMeasureVersion] = useState(0);
  const measuredHeights = useRef(new Map<number, number>());
  const rafScrollRef = useRef(0);
  const jumpedRef = useRef<string>('');

  const charsPerLine = Math.max(20, Math.floor((viewport.width - (digits * 7.5 + 48)) / 7.5));

  // Clear measured wrapped heights whenever the document, wrap mode, or width bucket changes.
  useEffect(() => {
    measuredHeights.current.clear();
    setMeasureVersion((v) => v + 1);
  }, [rawLines, wrapped, charsPerLine]);

  // Track viewport height/width for virtual window calculation and wrap estimation.
  useLayoutEffect(() => {
    if (!virtualized) return;
    const element = scroller.current;
    if (!element) return;
    const sync = () => {
      const h = element.clientHeight || 640;
      const w = element.clientWidth || 640;
      setViewport((prev) =>
        Math.abs(prev.height - h) < 2 && Math.abs(prev.width - w) < 12 ? prev : { height: h, width: w },
      );
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, [virtualized]);

  useEffect(() => () => {
    if (rafScrollRef.current) cancelAnimationFrame(rafScrollRef.current);
  }, []);

  const offsets = useMemo(() => {
    if (!virtualized) return null;
    void measureVersion;
    return buildLineOffsets(rawLines, DEFAULT_LINE_HEIGHT, wrapped, charsPerLine, measuredHeights.current);
  }, [virtualized, rawLines, wrapped, charsPerLine, measureVersion]);

  const windowSlice = useMemo(() => {
    if (!virtualized || !offsets) {
      return { start: 0, end: count, topHeight: 0, bottomHeight: 0 };
    }
    return visibleLineWindow(offsets, scrollTop, viewport.height);
  }, [virtualized, offsets, scrollTop, viewport.height, count]);

  const lineStates = useMemo(
    () => (virtualized ? buildHighlightLineStates(rawLines, extension) : null),
    [virtualized, rawLines, extension],
  );

  const windowTokens = useMemo(
    () => highlightLinesWindow(rawLines, windowSlice.start, windowSlice.end, extension, lineStates),
    [rawLines, windowSlice.start, windowSlice.end, extension, lineStates],
  );

  // Measure actual heights of rendered rows in wrapped mode and preserve scroll position.
  useLayoutEffect(() => {
    if (!virtualized || !wrapped || !offsets) return;
    const container = linesContainerRef.current;
    const element = scroller.current;
    if (!container || !element) return;
    let changed = false;
    let deltaAbove = 0;
    const currentScrollTop = element.scrollTop;
    const rows = container.querySelectorAll<HTMLElement>('.file-code-row');
    for (const row of rows) {
      const lineNum = Number(row.dataset.line);
      if (!lineNum) continue;
      const idx = lineNum - 1;
      const actual = row.getBoundingClientRect().height;
      if (!actual) continue;
      const prev = offsets[idx + 1] - offsets[idx];
      if (Math.abs(actual - prev) > 0.5) {
        measuredHeights.current.set(idx, actual);
        changed = true;
        if (offsets[idx] + prev <= currentScrollTop) {
          deltaAbove += actual - prev;
        }
      }
    }
    if (changed) {
      if (deltaAbove !== 0) {
        element.scrollTop = Math.max(0, currentScrollTop + deltaAbove);
      }
      setMeasureVersion((v) => v + 1);
    }
  }, [virtualized, wrapped, offsets, windowSlice.start, windowSlice.end]);

  // Jump to requested line number (works both for direct and virtualized views).
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !first) return;
    const jumpKey = `${path}:${first}:${wrapped ? 'w' : 'n'}`;
    const row = targetRow.current;
    if (row) {
      if (jumpedRef.current !== jumpKey) {
        element.scrollTop = Math.max(0, row.offsetTop - 84);
        if (virtualized) setScrollTop(element.scrollTop);
        jumpedRef.current = jumpKey;
      }
      return;
    }
    if (jumpedRef.current === jumpKey) return;
    const targetTop = offsets
      ? Math.max(0, offsets[first - 1] - 84)
      : Math.max(0, (first - 4) * (parseFloat(getComputedStyle(element).getPropertyValue('--file-line')) || DEFAULT_LINE_HEIGHT));
    element.scrollTop = targetTop;
    if (virtualized) setScrollTop(targetTop);
    else jumpedRef.current = jumpKey;
  }, [path, first, wrapped, virtualized, offsets, windowSlice.start, windowSlice.end]);

  const onScroll = virtualized
    ? () => {
        if (rafScrollRef.current) return;
        rafScrollRef.current = requestAnimationFrame(() => {
          rafScrollRef.current = 0;
          const element = scroller.current;
          if (element) setScrollTop(element.scrollTop);
        });
      }
    : undefined;

  const unwrappedMinWidth =
    virtualized && !wrapped
      ? (`calc(var(--file-gutter) + ${Math.min(maxLineChars, 400)}ch + 24px)` as string)
      : undefined;

  return (
    <div
      className="file-code"
      ref={scroller}
      tabIndex={0}
      onScroll={onScroll}
      data-wrapped={wrapped ? 'true' : 'false'}
      data-virtualized={virtualized ? 'true' : undefined}
      style={{ '--file-digits': digits } as CSSProperties}
    >
      <div
        className="file-code-lines"
        ref={linesContainerRef}
        style={unwrappedMinWidth ? { minWidth: unwrappedMinWidth } : undefined}
      >
        {windowSlice.topHeight > 0 ? (
          <div
            className="file-code-spacer"
            data-virtualizer-buffer="before"
            style={{ height: windowSlice.topHeight }}
            aria-hidden="true"
          />
        ) : null}
        {windowTokens.map((lineTokens, offset) => {
          const lineNumber = windowSlice.start + offset + 1;
          const marked = !!first && !!last && lineNumber >= first && lineNumber <= last;
          const indent = leadingIndentCols(lineTokens);
          return (
            <div
              key={lineNumber}
              ref={lineNumber === first ? targetRow : undefined}
              className="file-code-row"
              data-line={lineNumber}
              data-marked={marked ? 'true' : undefined}
            >
              <span className="file-code-ln" aria-hidden="true">{lineNumber}</span>
              <code
                className="file-code-line"
                data-guides={indent > 0 ? 'true' : undefined}
                style={indent > 0 ? ({ '--indent': indent } as CSSProperties) : undefined}
              >
                {lineTokens.length
                  ? lineTokens.map((token, index) =>
                      token.k === 'plain' ? token.v : <span key={index} className={'tk-' + token.k}>{token.v}</span>,
                    )
                  : <br />}
              </code>
            </div>
          );
        })}
        {windowSlice.bottomHeight > 0 ? (
          <div
            className="file-code-spacer"
            data-virtualizer-buffer="after"
            style={{ height: windowSlice.bottomHeight }}
            aria-hidden="true"
          />
        ) : null}
      </div>
    </div>
  );
}
