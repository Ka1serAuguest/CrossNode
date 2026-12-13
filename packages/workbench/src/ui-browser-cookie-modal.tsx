import { useCallback, useEffect, useId, useMemo, useRef, useState, type DragEvent } from 'react';
import { createPortal } from 'react-dom';
import { t as tr, useLocale } from './lib-i18n.ts';
import { safeExternalBrowserUrl } from './lib-browser-diagnostics.ts';
import {
  filterCookiesByDomains,
  parseCookiesText,
} from './lib-browser-cookies.ts';
import type {
  CookieImportResult,
  CookieListResult,
  EmbeddedBrowser,
} from './lib-browser-native.ts';
import { Button, Tabs } from './ui-kit.tsx';
import { Icon } from './ui-icons.tsx';

type ModalTab = 'saved' | 'import';

export function BrowserCookieModal({
  open,
  browserId,
  bridge,
  currentUrl,
  onClose,
  onReload,
  onChanged,
}: {
  open: boolean;
  browserId: string;
  bridge: EmbeddedBrowser;
  currentUrl: string;
  onClose: () => void;
  onReload: () => void;
  onChanged?: (list: CookieListResult) => void;
}) {
  useLocale();
  const titleId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<ModalTab>('saved');
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<CookieListResult | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [rawInput, setRawInput] = useState('');
  const [dragging, setDragging] = useState(false);
  const [selectedDomains, setSelectedDomains] = useState<Set<string>>(() => new Set());
  const [importResult, setImportResult] = useState<CookieImportResult | null>(null);

  const parsed = useMemo(() => parseCookiesText(rawInput), [rawInput]);
  const parsedDomainKey = useMemo(
    () => parsed.groups.map((group) => group.domain).join('\0'),
    [parsed.groups],
  );

  useEffect(() => {
    setSelectedDomains(new Set(parsed.groups.map((group) => group.domain)));
    setImportResult(null);
  }, [parsedDomainKey, parsed.groups]);

  const refreshSaved = useCallback(async () => {
    if (!bridge.listCookies) {
      setSaved({ total_cookies: 0, domains: [] });
      setError(tr('当前桌面壳暂不支持读取 Cookie 列表。', 'Cookie listing requires an updated desktop shell.'));
      return;
    }
    setLoading(true);
    setError('');
    try {
      const result = await bridge.listCookies(browserId);
      setSaved(result);
      onChanged?.(result);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoading(false);
    }
  }, [bridge, browserId, onChanged]);

  useEffect(() => {
    if (!open) {
      setConfirmClearAll(false);
      return;
    }
    void refreshSaved();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, refreshSaved, onClose]);

  if (!open) return null;

  const externalUrl = safeExternalBrowserUrl(currentUrl);
  const selectedCookies = filterCookiesByDomains(parsed.cookies, selectedDomains);

  const clearDomain = async (domain?: string) => {
    if (!bridge.clearCookies) return;
    setBusyAction(domain ? `clear:${domain}` : 'clear:all');
    setError('');
    try {
      await bridge.clearCookies(browserId, domain);
      setConfirmClearAll(false);
      await refreshSaved();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusyAction('');
    }
  };

  const handleImport = async () => {
    if (!bridge.importCookies || selectedCookies.length === 0) return;
    setBusyAction('import');
    setError('');
    try {
      const result = await bridge.importCookies(browserId, selectedCookies);
      setImportResult(result);
      await refreshSaved();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusyAction('');
    }
  };

  const loadFile = async (file: File) => {
    try {
      const text = await file.text();
      setRawInput(text);
      setImportResult(null);
      setError('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) void loadFile(file);
  };

  const toggleDomain = (domain: string) => {
    setSelectedDomains((previous) => {
      const next = new Set(previous);
      if (next.has(domain)) next.delete(domain);
      else next.add(domain);
      return next;
    });
  };

  const allSelected = parsed.groups.length > 0 && selectedDomains.size === parsed.groups.length;
  const toggleAllDomains = () => {
    if (allSelected) setSelectedDomains(new Set());
    else setSelectedDomains(new Set(parsed.groups.map((group) => group.domain)));
  };

  return createPortal(
    <div
      className="modal-backdrop cookie-modal-backdrop"
      data-native-browser-occluded="true"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="cookie-modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="cookie-modal-head">
          <div className="cookie-modal-title">
            <Icon name="lock" size={16} />
            <h2 id={titleId}>{tr('Cookie 与登录态', 'Cookies & Sessions')}</h2>
          </div>
          <Button small variant="quiet" iconOnly icon="close" onClick={onClose}>
            {tr('关闭', 'Close')}
          </Button>
        </header>

        <div className="cookie-modal-tabs">
          <Tabs
            label={tr('Cookie 管理', 'Cookie management')}
            value={tab}
            onChange={(next) => setTab(next as ModalTab)}
            items={[
              {
                id: 'saved',
                label: tr('已保存登录态', 'Saved Sessions'),
                count: saved ? saved.domains.length : undefined,
              },
              {
                id: 'import',
                label: tr('导入 Cookie', 'Import Cookies'),
                count: parsed.groups.length > 0 ? parsed.groups.length : undefined,
              },
            ]}
          />
        </div>

        <div className="cookie-modal-body">
          {error ? (
            <div className="cookie-modal-error" role="alert">
              {error}
            </div>
          ) : null}

          {tab === 'saved' ? (
            <div className="cookie-modal-section">
              <div className="cookie-modal-notice" role="note">
                <Icon name="info" size={15} />
                <span>
                  {tr(
                    '默认完全隔离，绝不自动同步系统浏览器插件与数据。此处仅展示域名统计，不暴露 Cookie 明文值。',
                    'Isolated profile by default — never auto-syncs system browser extensions or data. Only domain counts are shown here.',
                  )}
                </span>
              </div>

              <div className="cookie-modal-bar">
                <span className="cookie-modal-summary">
                  {loading
                    ? tr('正在读取已保存的 Cookie…', 'Loading saved cookies…')
                    : tr(
                        `共 ${saved?.domains.length ?? 0} 个域名，${saved?.total_cookies ?? 0} 条 Cookie`,
                        `${saved?.domains.length ?? 0} domains, ${saved?.total_cookies ?? 0} cookies`,
                      )}
                </span>
                <div className="cookie-modal-bar-actions">
                  <Button
                    small
                    variant="quiet"
                    icon="refresh"
                    disabled={loading || Boolean(busyAction)}
                    onClick={() => void refreshSaved()}
                  >
                    {tr('刷新', 'Refresh')}
                  </Button>
                  {saved && saved.total_cookies > 0 ? (
                    confirmClearAll ? (
                      <>
                        <Button
                          small
                          variant="danger"
                          busy={busyAction === 'clear:all'}
                          disabled={Boolean(busyAction)}
                          onClick={() => void clearDomain(undefined)}
                        >
                          {tr('确认清空全部', 'Confirm clear all')}
                        </Button>
                        <Button
                          small
                          variant="quiet"
                          disabled={Boolean(busyAction)}
                          onClick={() => setConfirmClearAll(false)}
                        >
                          {tr('取消', 'Cancel')}
                        </Button>
                      </>
                    ) : (
                      <Button
                        small
                        variant="quiet"
                        disabled={loading || Boolean(busyAction) || !bridge.clearCookies}
                        onClick={() => setConfirmClearAll(true)}
                      >
                        {tr('清空全部', 'Clear all')}
                      </Button>
                    )
                  ) : null}
                </div>
              </div>

              {saved && saved.domains.length > 0 ? (
                <div className="cookie-modal-list" role="list">
                  {saved.domains.map((item) => (
                    <div key={item.domain} className="cookie-modal-row" role="listitem">
                      <div className="cookie-modal-row-meta">
                        <strong>{item.domain}</strong>
                        <small>
                          {tr(`${item.count} 条`, `${item.count} cookies`)}
                          {item.http_only_count > 0 ? ` · HttpOnly ${item.http_only_count}` : ''}
                          {item.secure_count > 0 ? ` · Secure ${item.secure_count}` : ''}
                          {item.session_count > 0 ? ` · Session ${item.session_count}` : ''}
                        </small>
                      </div>
                      <Button
                        small
                        variant="quiet"
                        busy={busyAction === `clear:${item.domain}`}
                        disabled={Boolean(busyAction) || !bridge.clearCookies}
                        onClick={() => void clearDomain(item.domain)}
                      >
                        {tr('清除', 'Clear')}
                      </Button>
                    </div>
                  ))}
                </div>
              ) : !loading ? (
                <div className="cookie-modal-empty">
                  <p>{tr('当前隔离配置中尚未保存任何 Cookie。', 'No cookies saved in this isolated profile yet.')}</p>
                  <Button small variant="quiet" onClick={() => setTab('import')}>
                    {tr('前往导入 Cookie', 'Import cookies')}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="cookie-modal-section">
              <div
                className={'cookie-modal-dropzone' + (dragging ? ' is-dragging' : '')}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
              >
                <textarea
                  className="cookie-modal-textarea"
                  aria-label={tr('粘贴 Cookie 内容', 'Paste cookie data')}
                  rows={5}
                  spellCheck={false}
                  value={rawInput}
                  placeholder={tr(
                    '粘贴 Cookie-Editor / EditThisCookie JSON、Playwright storageState，或 Netscape cookies.txt，也可以直接拖入 .json / .txt 文件…',
                    'Paste Cookie-Editor / EditThisCookie JSON, Playwright storageState, or Netscape cookies.txt — or drop a .json / .txt file here…',
                  )}
                  onChange={(event) => {
                    setRawInput(event.target.value);
                    setImportResult(null);
                  }}
                />
                <div className="cookie-modal-dropzone-bar">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,.txt,application/json,text/plain"
                    hidden
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) void loadFile(file);
                      event.target.value = '';
                    }}
                  />
                  <Button
                    small
                    variant="quiet"
                    icon="upload"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {tr('选择文件 (.json / .txt)', 'Choose file (.json / .txt)')}
                  </Button>
                  {rawInput ? (
                    <Button
                      small
                      variant="quiet"
                      onClick={() => {
                        setRawInput('');
                        setImportResult(null);
                      }}
                    >
                      {tr('清空输入', 'Clear input')}
                    </Button>
                  ) : null}
                </div>
              </div>

              {parsed.warnings.length > 0 ? (
                <div className="cookie-modal-warnings" role="status">
                  {parsed.warnings.slice(0, 4).map((warning, idx) => (
                    <div key={idx}>{warning}</div>
                  ))}
                  {parsed.warnings.length > 4 ? (
                    <div>
                      {tr(
                        `还有 ${parsed.warnings.length - 4} 条解析提示…`,
                        `And ${parsed.warnings.length - 4} more parse notes…`,
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {parsed.groups.length > 0 ? (
                <div className="cookie-modal-parsed">
                  <div className="cookie-modal-bar">
                    <span className="cookie-modal-summary">
                      {tr(
                        `已解析 ${parsed.cookies.length} 条 Cookie（${parsed.groups.length} 个域名，${parsed.format === 'json' ? 'JSON' : 'Netscape'}）`,
                        `Parsed ${parsed.cookies.length} cookies across ${parsed.groups.length} domains (${parsed.format})`,
                      )}
                    </span>
                    <Button small variant="quiet" onClick={toggleAllDomains}>
                      {allSelected ? tr('取消全选', 'Deselect all') : tr('全选', 'Select all')}
                    </Button>
                  </div>
                  <div className="cookie-modal-domains">
                    {parsed.groups.map((group) => (
                      <label key={group.domain} className="cookie-modal-domain-check">
                        <input
                          type="checkbox"
                          checked={selectedDomains.has(group.domain)}
                          onChange={() => toggleDomain(group.domain)}
                        />
                        <span className="cookie-modal-domain-name">{group.domain}</span>
                        <span className="cookie-modal-domain-count">
                          {tr(`${group.count} 条`, `${group.count}`)}
                        </span>
                      </label>
                    ))}
                  </div>
                  <div className="cookie-modal-import-actions">
                    <Button
                      small
                      variant="primary"
                      busy={busyAction === 'import'}
                      disabled={selectedCookies.length === 0 || Boolean(busyAction) || !bridge.importCookies}
                      title={
                        selectedCookies.length === 0
                          ? tr('请至少勾选一个域名', 'Select at least one domain to import')
                          : undefined
                      }
                      onClick={() => void handleImport()}
                    >
                      {tr(
                        `导入选中域名（${selectedCookies.length} 条）`,
                        `Import selected (${selectedCookies.length})`,
                      )}
                    </Button>
                  </div>
                </div>
              ) : null}

              {importResult ? (
                <div className="cookie-modal-result" role="status">
                  <span>
                    {tr(
                      `已导入 ${importResult.imported} 条 Cookie（${importResult.domains.length} 个域名）${importResult.skipped > 0 ? `，跳过 ${importResult.skipped} 条` : ''}。`,
                      `Imported ${importResult.imported} cookies (${importResult.domains.length} domains)${importResult.skipped > 0 ? `, skipped ${importResult.skipped}` : ''}.`,
                    )}
                  </span>
                  <Button
                    small
                    variant="primary"
                    icon="refresh"
                    onClick={() => {
                      onReload();
                      onClose();
                    }}
                  >
                    {tr('刷新当前页', 'Reload page')}
                  </Button>
                </div>
              ) : null}
            </div>
          )}
        </div>

        <footer className="cookie-modal-footer">
          {externalUrl ? (
            <button
              type="button"
              className="cookie-modal-external-link"
              onClick={() => {
                window.open(externalUrl, '_blank', 'noopener,noreferrer');
              }}
            >
              <Icon name="external" size={13} />
              <span>{tr('用系统浏览器打开当前页', 'Open current page in system browser')}</span>
            </button>
          ) : <span />}
          <Button small variant="quiet" onClick={onClose}>
            {tr('完成', 'Done')}
          </Button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
