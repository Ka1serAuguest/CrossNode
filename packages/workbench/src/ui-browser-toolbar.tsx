import type { BrowserUploadProgress } from '../../contracts/src/browser-target.ts';
import { providerLabel } from './lib-labels.ts';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { t as tr } from './lib-i18n.ts';
import { createComposerKeys } from './lib-composer-keys.ts';
import { mutate, newId, read } from './lib-api.ts';
import { useVisiblePoll } from './lib-hooks2.ts';
import { useLiveResource } from './lib-live-resource.ts';
import { Button, ErrorNote, useAction } from './ui-kit.tsx';
import {
  describeNavigationFailure,
  formatPreviewOriginBadge,
  safeExternalBrowserUrl,
  type BrowserFailureView,
  type BrowserNavigationFailure,
  type BrowserPopupNotice,
  type BrowserPreviewProvenance,
} from './lib-browser-diagnostics.ts';
import {
  formatPickedElementDraft,
  formatPickedElementSummary,
  type PickedElement,
} from './lib-browser-element-draft.ts';
import { attachmentUrl, type ChatAttachment } from './lib-chat-attachments.ts';
import {
  BROWSER_VIEWPORT_PRESETS,
  type BrowserViewportPresetId,
} from './lib-browser-stream.ts';

export function handleBrowserPaneShortcut(
  event: ReactKeyboardEvent<HTMLElement>,
  addressInput: RefObject<HTMLInputElement | null>,
): boolean {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'l') {
    const input = addressInput.current;
    if (!input || input.disabled) return false;
    event.preventDefault();
    event.stopPropagation();
    input.focus();
    input.select();
    return true;
  }
  return false;
}

export function BrowserToolbar({
  address,
  currentUrl,
  inputRef,
  canGoBack,
  canGoForward,
  isLoading,
  canStop,
  disabled,
  inputDisabled,
  preview,
  picking = false,
  canPick = false,
  onTogglePick,
  onOpenTerminal,
  onAddressChange,
  onEditingChange,
  onBack,
  onForward,
  onReload,
  onStop,
  onSubmit,
}: {
  address: string;
  currentUrl: string;
  inputRef: RefObject<HTMLInputElement | null>;
  canGoBack: boolean;
  canGoForward: boolean;
  isLoading: boolean;
  canStop: boolean;
  disabled: boolean;
  inputDisabled?: boolean;
  preview?: BrowserPreviewProvenance;
  picking?: boolean;
  canPick?: boolean;
  onTogglePick?: () => void;
  onOpenTerminal?: () => void;
  onAddressChange: (value: string) => void;
  onEditingChange: (editing: boolean) => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStop: () => void;
  onSubmit: (value: string) => void;
}) {
  const keys = useRef(createComposerKeys());
  const selectOnMouseUp = useRef(false);
  const [originDetailsOpen, setOriginDetailsOpen] = useState(false);
  const addressDisabled = inputDisabled ?? disabled;
  const showStop = isLoading && canStop;
  const originBadge = preview ? formatPreviewOriginBadge(preview) : null;
  const forwardDisconnected = Boolean(
    preview && (preview.forwarded || preview.kind === 'terminal_remote') && preview.forward_status === 'disconnected',
  );

  const commit = () => {
    if (addressDisabled) return;
    onSubmit(address);
  };

  return (
    <div className="task-browser-toolbar-wrap">
      <form
        className="task-browser-address"
        onSubmit={(event) => {
          event.preventDefault();
        }}
      >
        <Button
          small
          iconOnly
          variant="quiet"
          icon="back"
          disabled={disabled || !canGoBack}
          onClick={onBack}
        >
          {tr('后退', 'Back')}
        </Button>
        <Button
          small
          iconOnly
          variant="quiet"
          icon="chev"
          disabled={disabled || !canGoForward}
          onClick={onForward}
        >
          {tr('前进', 'Forward')}
        </Button>
        {showStop ? (
          <Button
            small
            iconOnly
            variant="quiet"
            icon="stop"
            data-browser-action="stop"
            onClick={onStop}
          >
            {tr('停止加载', 'Stop loading')}
          </Button>
        ) : (
          <Button
            small
            iconOnly
            variant="quiet"
            icon="refresh"
            data-browser-action="reload"
            disabled={disabled}
            onClick={onReload}
          >
            {tr('刷新', 'Refresh')}
          </Button>
        )}
        {preview && originBadge ? (
          <button
            type="button"
            className="task-browser-origin-badge"
            data-preview-origin-badge="true"
            data-preview-kind={preview.kind}
            data-node-id={preview.node_id}
            data-original-port={String(preview.original_port)}
            data-forwarded={preview.forwarded ? 'true' : 'false'}
            data-forward-status={originBadge.status}
            aria-expanded={originDetailsOpen}
            aria-label={originBadge.detail}
            title={originBadge.detail}
            onClick={() => setOriginDetailsOpen((value) => !value)}
          >
            <i aria-hidden="true" />
            <span>{originBadge.label}</span>
          </button>
        ) : null}
        <input
          ref={inputRef}
          aria-label={tr('浏览器地址', 'Browser address')}
          value={address}
          disabled={addressDisabled}
          spellCheck={false}
          onFocus={(event) => {
            onEditingChange(true);
            selectOnMouseUp.current = true;
            event.currentTarget.select();
          }}
          onMouseUp={(event) => {
            if (selectOnMouseUp.current) {
              selectOnMouseUp.current = false;
              event.preventDefault();
            }
          }}
          onBlur={() => {
            selectOnMouseUp.current = false;
            keys.current.reset();
            onEditingChange(false);
          }}
          onCompositionStart={() => keys.current.compositionStart()}
          onCompositionEnd={() => keys.current.compositionEnd()}
          onKeyUp={(event) => keys.current.keyUp(event)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              keys.current.reset();
              onAddressChange(currentUrl);
              onEditingChange(false);
              event.currentTarget.blur();
              return;
            }
            if (event.key === 'Enter') {
              const decision = keys.current.keyDown({
                key: event.key,
                shiftKey: event.shiftKey,
                altKey: event.altKey,
                repeat: event.repeat,
                isComposing: event.nativeEvent.isComposing,
                keyCode: event.nativeEvent.keyCode,
              });
              if (decision === 'native') return;
              event.preventDefault();
              if (decision === 'send') commit();
            }
          }}
          onChange={(event) => onAddressChange(event.target.value)}
        />
        <Button
          small
          iconOnly
          icon="send"
          type="button"
          disabled={addressDisabled || !address.trim()}
          onClick={commit}
        >
          {tr('前往', 'Go')}
        </Button>
        {onTogglePick ? (
          <Button
            small
            iconOnly
            variant="quiet"
            icon="target"
            type="button"
            aria-pressed={picking}
            data-browser-action="pick-element"
            disabled={disabled || !canPick}
            onClick={onTogglePick}
          >
            {picking ? tr('取消选取元素', 'Cancel element picker') : tr('选取元素', 'Pick element')}
          </Button>
        ) : null}
      </form>
      {preview && originBadge && originDetailsOpen ? (
        <div
          className="task-browser-origin-detail"
          role="region"
          aria-label={tr('预览来源详情', 'Preview source details')}
        >
          <span>{originBadge.detail}</span>
          {preview.terminal_id && onOpenTerminal ? (
            <Button small variant="quiet" icon="terminal" onClick={onOpenTerminal}>
              {tr('查看来源终端', 'Open source terminal')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {forwardDisconnected && preview ? (
        <div className="task-browser-forward-banner" role="status" data-forward-disconnected="true">
          <span>
            {tr(
              `${preview.node_label}${preview.original_port > 0 ? ` · ${preview.original_port}` : ''} 转发已断开，需回到终端确认服务并重新预览。`,
              `Port forward to ${preview.node_label}${preview.original_port > 0 ? ` · ${preview.original_port}` : ''} disconnected.`,
            )}
          </span>
          {onOpenTerminal ? (
            <Button small variant="quiet" icon="terminal" onClick={onOpenTerminal}>
              {tr('查看终端', 'View terminal')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function BrowserPopupBanner({
  notice,
  dismissed,
  onDismiss,
  onOpenPublicTab,
}: {
  notice: BrowserPopupNotice | null | undefined;
  dismissed: boolean;
  onDismiss: (id: string) => void;
  onOpenPublicTab?: (url: string) => void;
}) {
  if (!notice || dismissed || notice.kind === 'opened') return null;
  const external = safeExternalBrowserUrl(notice.external_url);
  const publicTab = safeExternalBrowserUrl(notice.public_tab_url);
  const urgent = notice.kind === 'limit_reached' || notice.kind === 'scope_denied';
  return (
    <div
      className="task-browser-notice"
      role={urgent ? 'alert' : 'status'}
      data-popup-kind={notice.kind}
    >
      <div className="task-browser-notice-body">
        <strong>{notice.reason}</strong>
        {notice.url ? <span className="task-browser-notice-url">{notice.url}</span> : null}
      </div>
      <div className="task-browser-notice-actions">
        {publicTab && onOpenPublicTab ? (
          <Button
            small
            variant="quiet"
            onClick={() => {
              onDismiss(notice.id);
              onOpenPublicTab(publicTab);
            }}
          >
            {tr('在公网新标签打开', 'Open in public tab')}
          </Button>
        ) : null}
        {external ? (
          <Button
            small
            variant="quiet"
            icon="external"
            onClick={() => {
              window.open(external, '_blank', 'noopener,noreferrer');
            }}
          >
            {notice.kind === 'requires_window'
              ? tr('在系统浏览器打开原站', 'Open site in system browser')
              : tr('在系统浏览器打开', 'Open in system browser')}
          </Button>
        ) : null}
        <Button small variant="quiet" iconOnly icon="close" onClick={() => onDismiss(notice.id)}>
          {tr('关闭提示', 'Dismiss')}
        </Button>
      </div>
    </div>
  );
}

export function BrowserFailureBanner({
  failure,
  isLocalOrService,
  preview,
  onOpenTerminal,
  onCheckStatus,
  onReload,
  onDismiss,
}: {
  failure: BrowserNavigationFailure | null | undefined;
  isLocalOrService: boolean;
  preview?: BrowserPreviewProvenance;
  onOpenTerminal?: () => void;
  onCheckStatus?: () => void;
  onReload?: () => void;
  onDismiss?: () => void;
}) {
  if (!failure) return null;
  const view: BrowserFailureView = describeNavigationFailure(failure, isLocalOrService, preview);
  return (
    <div
      className="task-browser-failure-bar"
      role="alert"
      data-failure-category={view.category}
      data-failure-uncertain={view.uncertain ? 'true' : 'false'}
    >
      <div className="task-browser-failure-head">
        <strong>{view.title}</strong>
        <p>{view.summary}</p>
        <details className="task-browser-failure-details">
          <summary>{tr('技术详情', 'Technical details')}</summary>
          <code>{view.detail}</code>
        </details>
      </div>
      <div className="task-browser-failure-actions">
        {view.canCheckTerminal && onOpenTerminal ? (
          <Button small variant="quiet" icon="terminal" onClick={onOpenTerminal}>
            {tr('查看终端', 'View terminal')}
          </Button>
        ) : null}
        {view.canCheckStatus && onCheckStatus ? (
          <Button small variant="quiet" onClick={onCheckStatus}>
            {tr('核对状态', 'Check status')}
          </Button>
        ) : null}
        {onReload ? (
          <Button small variant="quiet" icon="refresh" onClick={onReload}>
            {tr('重新加载', 'Reload')}
          </Button>
        ) : null}
        {onDismiss ? (
          <Button small variant="quiet" iconOnly icon="close" onClick={onDismiss}>
            {tr('关闭提示', 'Dismiss')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function BrowserElementPickBar({
  projectId,
  targetKind,
  picking,
  picked,
  preview,
  includeScreenshot,
  screenshot,
  screenshotBusy,
  screenshotError,
  notice,
  inserting,
  onToggleIncludeScreenshot,
  onRemoveScreenshot,
  onInsert,
  onRepick,
  onCancel,
}: {
  projectId: string;
  targetKind: 'conversation' | 'team_conversation';
  picking: boolean;
  picked: PickedElement | null;
  preview?: BrowserPreviewProvenance;
  includeScreenshot: boolean;
  screenshot: ChatAttachment | null;
  screenshotBusy: boolean;
  screenshotError: string;
  notice: string;
  inserting: boolean;
  onToggleIncludeScreenshot: (next: boolean) => void;
  onRemoveScreenshot: () => void;
  onInsert: () => void;
  onRepick: () => void;
  onCancel: () => void;
}) {
  const [copied, setCopied] = useState(false);
  if (!picking && !picked && !notice) return null;

  if (picking) {
    return (
      <div className="task-browser-pick-bar" role="status" data-element-picker-active="true">
        <div className="task-browser-pick-head">
          <strong>{tr('元素选取模式', 'Element picker active')}</strong>
          <span>{tr('移动鼠标查看元素边界，点击即可选取；按 Esc 退出，原页面按钮不会触发。', 'Hover to highlight and click to pick. Press Esc to cancel; the underlying page will not execute.')}</span>
          {notice ? <span className="task-browser-pick-warn">{notice}</span> : null}
        </div>
        <div className="task-browser-pick-actions">
          <Button small variant="quiet" onClick={onCancel}>
            {tr('取消选取', 'Cancel')}
          </Button>
        </div>
      </div>
    );
  }

  if (!picked && notice) {
    return (
      <div className="task-browser-pick-bar" role="status" data-element-picker-notice="true">
        <div className="task-browser-pick-head">
          <span>{notice}</span>
        </div>
        <div className="task-browser-pick-actions">
          <Button small variant="quiet" iconOnly icon="close" onClick={onCancel}>
            {tr('关闭提示', 'Dismiss')}
          </Button>
        </div>
      </div>
    );
  }

  if (!picked) return null;

  const summary = formatPickedElementSummary(picked, preview);
  const draftText = formatPickedElementDraft(picked, preview);
  const teamNoImage = targetKind === 'team_conversation';

  const copyReference = async () => {
    try {
      await navigator.clipboard.writeText(draftText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  return (
    <div className="task-browser-pick-bar" role="region" aria-label={tr('已选网页元素', 'Picked page element')} data-element-picked={picked.pick_id}>
      <div className="task-browser-pick-head">
        <div className="task-browser-pick-summary">
          <strong>{summary}</strong>
          {picked.selector && !picked.cross_origin_frame ? (
            <code className="task-browser-pick-selector">{picked.selector}</code>
          ) : null}
        </div>
        {picked.cross_origin_frame ? (
          <span className="task-browser-pick-note">
            {tr('检测到跨域子框架，已仅保留页面级引用，不伪造内部选择器。', 'Cross-origin frame detected; keeping page-level reference only.')}
          </span>
        ) : null}
        <div className="task-browser-pick-shot-row">
          <label className="task-browser-pick-toggle">
            <input
              type="checkbox"
              checked={!teamNoImage && includeScreenshot}
              disabled={teamNoImage || screenshotBusy}
              onChange={(event) => onToggleIncludeScreenshot(event.target.checked)}
            />
            <span>
              {teamNoImage
                ? tr('小队会话暂仅支持文字引用（不支持附图）', 'Team chat supports text references only (no image attachment)')
                : tr('附带局部截图', 'Attach element screenshot')}
            </span>
          </label>
          {screenshotBusy ? <span className="task-browser-pick-note">{tr('正在截取局部截图…', 'Capturing screenshot…')}</span> : null}
        </div>
        {!teamNoImage && includeScreenshot && screenshot ? (
          <div className="task-browser-pick-shot" data-pick-screenshot={screenshot.artifact_id}>
            <img
              className="task-browser-pick-thumb"
              src={attachmentUrl(projectId, screenshot.artifact_id)}
              alt={tr('选中元素局部截图预览', 'Picked element screenshot preview')}
            />
            <Button small variant="quiet" onClick={onRemoveScreenshot}>
              {tr('移除截图', 'Remove screenshot')}
            </Button>
          </div>
        ) : null}
        {screenshotError ? (
          <span className="task-browser-pick-warn" role="status" data-pick-screenshot-error="true">
            {screenshotError}
          </span>
        ) : null}
        {notice ? (
          <span className="task-browser-pick-note" role="status" data-pick-draft-notice="true">
            {notice}
          </span>
        ) : null}
      </div>
      <div className="task-browser-pick-actions">
        <Button small variant="primary" disabled={inserting || screenshotBusy} onClick={onInsert}>
          {tr('加入当前对话', 'Add to draft')}
        </Button>
        <Button small variant="quiet" onClick={() => void copyReference()}>
          {copied ? tr('已复制', 'Copied') : tr('复制文字', 'Copy text')}
        </Button>
        <Button small variant="quiet" onClick={onRepick}>
          {tr('重新选取', 'Pick again')}
        </Button>
        <Button small variant="quiet" onClick={onCancel}>
          {tr('取消', 'Cancel')}
        </Button>
      </div>
    </div>
  );
}

const VIEWPORT_PRESET_ORDER: BrowserViewportPresetId[] = ['fit', 'desktop', 'laptop', 'tablet', 'mobile'];

function viewportPresetLabel(id: BrowserViewportPresetId): string {
  switch (id) {
    case 'fit':
      return tr('适应面板', 'Fit panel');
    case 'desktop':
      return tr('桌面', 'Desktop');
    case 'laptop':
      return tr('笔记本', 'Laptop');
    case 'tablet':
      return tr('平板', 'Tablet');
    case 'mobile':
      return tr('手机', 'Mobile');
  }
}

/** Compact segmented viewport switcher for the browser footer (radio-group semantics). */
export function BrowserViewportPresets({
  value,
  disabled,
  onSelect,
}: {
  value: BrowserViewportPresetId;
  disabled?: boolean;
  onSelect: (id: BrowserViewportPresetId) => void;
}) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (from: number, delta: number) => {
    const next = (from + delta + VIEWPORT_PRESET_ORDER.length) % VIEWPORT_PRESET_ORDER.length;
    buttons.current[next]?.focus();
    onSelect(VIEWPORT_PRESET_ORDER[next]!);
  };
  return (
    <div
      className="task-browser-viewport-presets"
      role="radiogroup"
      aria-label={tr('页面尺寸', 'Page size')}
      aria-disabled={disabled || undefined}
    >
      {VIEWPORT_PRESET_ORDER.map((id, index) => {
        const preset = id === 'fit' ? null : BROWSER_VIEWPORT_PRESETS[id];
        const checked = value === id;
        const label = viewportPresetLabel(id);
        return (
          <button
            key={id}
            ref={(element) => {
              buttons.current[index] = element;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            disabled={disabled}
            data-viewport-preset={id}
            title={preset ? `${label} · ${preset.width} × ${preset.height}` : tr('按面板大小自动调整', 'Resize with the panel')}
            onClick={() => onSelect(id)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                event.preventDefault();
                move(index, 1);
              } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                event.preventDefault();
                move(index, -1);
              }
            }}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

export type BrowserControlMode = 'owner' | 'agent' | 'taking_over' | 'idle';

export function useBrowserControllerName(sessionId?: string | null) {
  const [controllerName, setControllerName] = useState('Agent');
  useEffect(() => {
    if (!sessionId) { setControllerName('Agent'); return; }
    const controller = new AbortController();
    void (async () => {
      const session = await read('sessions.get', { session_id: sessionId }, controller.signal);
      let name = providerLabel[session.provider] ?? 'Agent';
      const profileId = session.agent_profile?.profile_id;
      if (profileId) {
        try { name = (await read('agent_profiles.get', { id: profileId }, controller.signal)).name.trim() || name; }
        catch { /* Keep the provider label when the profile is unavailable. */ }
      }
      if (!controller.signal.aborted) setControllerName(name.slice(0, 20));
    })().catch(() => { if (!controller.signal.aborted) setControllerName('Agent'); });
    return () => controller.abort();
  }, [sessionId]);
  return controllerName;
}

export function BrowserUploadProgressBadge({ upload }: { upload?: BrowserUploadProgress | null }) {
  if (!upload || upload.state === 'done') return null;
  return <span className="task-browser-upload-progress" data-state={upload.state} role="status">
    {upload.state === 'error' ? tr('上传失败', 'Upload failed')
      : tr('正在上传 {n} 个文件…', 'Uploading {n} files…', { n: String(upload.total) })}
  </span>;
}

/** Who drives the page right now. Hidden while nobody holds control. */
export function BrowserModeBadge({
  mode,
  controllerName, upload, thinking,
}: {
  mode: BrowserControlMode;
  controllerName?: string;
  upload?: BrowserUploadProgress | null;
  thinking?: boolean;
}) {
  if (mode === 'idle') return null;
  const text =
    mode === 'owner'
      ? tr('你正在控制', 'You are in control')
      : mode === 'taking_over'
        ? tr('正在切换控制', 'Switching control')
        : thinking ? tr('{name} 思考中…', '{name} thinking…', { name: controllerName || 'Agent' })
        : tr('{name} 正在操作', '{name} active', { name: controllerName || 'Agent' });
  return (
    <span className="task-browser-mode" data-mode={mode}>
      {mode === 'agent' ? <span className="task-browser-mode-spinner" aria-hidden="true" /> : <i aria-hidden="true" />}
      {text}
      <BrowserUploadProgressBadge upload={upload} />
    </span>
  );
}

export function BrowserUploadGrantPills({ projectId, conversationId, url }: {
  projectId: string; conversationId: string; url: string;
}) {
  const action = useAction();
  const origin = URL.canParse(url) ? new URL(url).origin : '';
  const scope = { project_id: projectId, conversation_id: conversationId };
  const source = useLiveResource('upload-grants:' + projectId + ':' + conversationId, signal =>
    read('approvals.browser_upload_grants.list', scope, signal));
  useVisiblePoll(() => source.reload(false), 2500);
  const grant = source.data?.grants?.find(item => item.origin === origin);
  if (!grant) return null;
  const label = tr('撤销此站点的上传授权', 'Revoke upload access for this site');
  return <span className="browser-upload-grant" title={grant.allowed_dirs.join('\n')}>
    <span>{tr('已授权上传', 'Upload allowed')} · {new URL(url).host}</span>
    <button type="button" aria-label={label} title={label} disabled={action.busy !== null}
      onClick={() => void action.run('revoke', async () => {
        await mutate('approvals.browser_upload_grants.clear', {
          ...scope, origin, idempotency_key: newId('revoke-upload'),
        }, label, { project_id: projectId });
        source.reload(true);
      })}>×</button>
    {action.error && <ErrorNote error={action.error} />}
  </span>;
}
