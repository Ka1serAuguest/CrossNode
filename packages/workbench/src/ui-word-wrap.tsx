import { useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { client, type Data } from './lib-api.ts';
import { t, useLocale, opT } from './lib-i18n.ts';
import { toast } from './lib-store.ts';
import { Icon } from './ui-icons.tsx';

type Preferences = NonNullable<Data<'system.preferences.get'>['word_wrap']>;
type Scope = keyof Preferences;
const defaults = { markdown: false, diff: false, tools: false, file: true };
const keys = Object.keys(defaults) as Scope[];
const storageKey = (key: Scope) => 'crossnode.word-wrap.' + key;
let values = { ...defaults };
const subscribers = new Set<() => void>();
const edited = new Set<Scope>();
let writes = Promise.resolve();

function publish(key: Scope, value: boolean) {
  if (values[key] === value) return;
  values = { ...values, [key]: value };
  subscribers.forEach(notify => notify());
}
function cache(key: Scope, value: boolean) {
  publish(key, value);
  try { localStorage.setItem(storageKey(key), String(value)); } catch { /* memory and server still work */ }
}

if (typeof window !== 'undefined') {
  for (const key of keys) {
    try {
      const saved = localStorage.getItem(storageKey(key));
      if (saved === 'true' || saved === 'false') publish(key, saved === 'true');
    } catch { /* storage may be unavailable in a webview */ }
  }
  window.addEventListener('storage', event => {
    const key = keys.find(k => storageKey(k) === event.key);
    if (!key || (event.newValue !== 'true' && event.newValue !== 'false')) return;
    edited.add(key);
    publish(key, event.newValue === 'true');
  });
}

export function hydrateWordWrap(prefs?: Preferences) {
  // A late bootstrap response must not undo a click in this or another window.
  for (const key of keys) {
    const value = prefs?.[key];
    if (value !== undefined && !edited.has(key)) cache(key, value);
  }
}

function setPreference(key: Scope, value: boolean) {
  edited.add(key);
  cache(key, value);
  writes = writes.then(async () => {
    try {
      await client.call('system.preferences.set', { word_wrap: { [key]: value } });
    } catch {
      toast(t('换行设置已在当前窗口生效，未能同步到工作台。', 'Word wrap changed here but could not sync to the workbench.'));
    }
  });
}

function subscribe(notify: () => void) {
  subscribers.add(notify);
  return () => { subscribers.delete(notify); };
}
function usePreference(key: Scope) {
  return useSyncExternalStore(subscribe, () => values[key], () => defaults[key]);
}

export function useWordWrap(key: Scope) {
  const global = usePreference(key);
  const [override, setOverride] = useState<boolean>();
  const wrapped = override ?? global;
  const toggle = () => key === 'file' ? setPreference(key, !wrapped) : setOverride(!wrapped);
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.defaultPrevented ||
        event.repeat || event.nativeEvent.isComposing || event.keyCode === 229 ||
        (event.code !== 'KeyZ' && event.key.toLowerCase() !== 'z')) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.isContentEditable ||
        target.closest('input,textarea,select,[role="textbox"],.terminal-pane,.xterm') ||
        target.closest('[data-wrap-scope]') !== event.currentTarget) return;
    event.preventDefault();
    toggle();
  }
  const label = key === 'tools' ? opT : t;
  const name = wrapped ? label('关闭自动换行', 'Disable word wrap') : label('开启自动换行', 'Enable word wrap');
  const button = (
    <button type="button" className={key === 'file' ? 'btn quiet sm icon' : 'wrap-toggle'}
      title={name + ' · Alt+Z'} aria-label={name} aria-pressed={wrapped} aria-keyshortcuts="Alt+Z" onClick={toggle}>
      <Icon name="wrap" size={15} />
    </button>
  );
  return { wrapped, button, props: { 'data-wrap-scope': key, 'data-wrap-enabled': wrapped, onKeyDown } };
}

export function WrapRegion({ children }: { children: ReactNode }) {
  const wrap = useWordWrap('diff');
  return <div {...wrap.props} className="wrap-region">
    <div className="wrap-actions">{wrap.button}</div>
    {children}
  </div>;
}

function WrapOption({ scope, label }: { scope: Scope; label: string }) {
  const on = usePreference(scope);
  return <div className="settings-row">
    <span className="settings-row-copy">{label}</span>
    <button type="button" className="memory-switch" role="switch" aria-label={label}
      aria-checked={on} onClick={() => setPreference(scope, !on)}>
      <span aria-hidden="true" className="memory-switch-thumb" />
    </button>
  </div>;
}

export function WordWrapSettings() {
  useLocale();
  return <section className="settings-card" aria-labelledby="settings-wrap">
    <div className="settings-card-head settings-card-head-border">
      <div>
        <h2 className="h2" id="settings-wrap">{t('自动换行', 'Word wrap')}</h2>
        <p>{t('按 Alt+Z 切换当前区域。文件查看器会记住上次选择，其他区域的临时切换只对本次查看生效。',
          'Press Alt+Z in a focused view. The file viewer remembers your last choice. Other overrides last only for that view.')}</p>
      </div>
    </div>
    <WrapOption scope="markdown" label={t('Markdown 代码块', 'Markdown code blocks')} />
    <WrapOption scope="diff" label={t('差异视图', 'Diff views')} />
    <WrapOption scope="tools" label={t('工具读取与搜索结果', 'File reads and search results')} />
    <WrapOption scope="file" label={t('文件查看器', 'File viewer')} />
  </section>;
}
