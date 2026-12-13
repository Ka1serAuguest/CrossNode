import { useEffect, useRef, useState } from 'react';
import { client, mutate, read, toApiError, type Data } from './lib-api.ts';
import { useLiveResource } from './lib-live-resource.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import { Button, ErrorNote, useAction } from './ui-kit.tsx';
import type { TaskBrowserBase } from './ui-browser-live.tsx';
import {
  WEB_AI_SITES, describeAttention, extractSendConfirmation, formatProfileBytes,
  isWebAiHubTab, matchesWebAiSite, mergeCustomWebAiSites, normalizeCustomWebAiSite,
  parseCenterStagePreference, webAiAppWindow, webAiHubOpenParams, type WebAiSite,
} from './lib-center-stage.ts';
import './styles-center-stage.css';

type BrowserList = Data<'task_browsers.list'>;
type BrowserTab = BrowserList['tabs'][number];

type RecipeEntry = {
  site: string;
  url?: string;
  editor?: string;
  send?: string;
  stop?: string;
  response?: string;
  upload?: string;
  send_confirmation_required?: boolean;
  has_override?: boolean;
  updated_at?: string | null;
};

type ProfileStatus = {
  exists: boolean;
  profile_id: string | null;
  profile_name: string;
  directory_bytes: number;
  updated_at: string | null;
  last_used_at: string | null;
  active_tab_count: number;
};

const RECIPE_FIELDS = ['editor', 'send', 'stop', 'response', 'upload'] as const;

// Optional on older coordinators. Keep this one procedure outside the durable intent queue.
type LoginRpc = (method: 'task_browsers.open_interactive_login', params: { project_id: string; id: string }) => Promise<unknown>;
const rpc = client.call.bind(client) as unknown as LoginRpc;

export function BrowserSiteBar({
  base, list, tabs, current, onSelect, onOpen, onReload, readOnly, onToggleUrl, urlOpen,
}: {
  base: TaskBrowserBase;
  list: BrowserList | null;
  tabs: BrowserTab[];
  current?: BrowserTab;
  onSelect: (id: string) => void;
  onOpen: (site: WebAiSite) => void;
  onReload: () => void;
  readOnly: boolean;
  onToggleUrl: () => void;
  urlOpen: boolean;
}) {
  useLocale();
  const projectId = base.project_id;
  const storageKey = 'crossnode.center-stage.v1.' + projectId + '.' + base.target.id;
  const [prefs, setPrefs] = useState(() => {
    try { return parseCenterStagePreference(localStorage.getItem(storageKey)); }
    catch { return parseCenterStagePreference(null); }
  });
  const [menu, setMenu] = useState<'settings' | 'add' | null>(null);
  const [url, setUrl] = useState('');
  const [label, setLabel] = useState('');
  const [loginHint, setLoginHint] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const [recipeSite, setRecipeSite] = useState<'grokbot' | 'chatgpt' | 'gemini' | 'flow'>('grokbot');
  const [recipesOpen, setRecipesOpen] = useState(false);
  const action = useAction();
  const busy = Boolean(action.busy);
  const appMode = list?.app_mode ?? true;
  const somOn = Boolean(list?.som_annotate_default);
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setMenu(null); event.stopPropagation(); }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [menu]);

  const saveSites = (customSites: WebAiSite[]) => {
    const next = { ...prefs, customSites };
    setPrefs(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Session only. */ }
  };
  const custom = normalizeCustomWebAiSite({ url, label });
  const recipes = useLiveResource('browser-recipes:' + storageKey, (signal) =>
    read('task_browsers.web_ai_recipes.list', base, signal),
  );
  const profile = useLiveResource('browser-profile:' + storageKey, (signal) =>
    read('task_browsers.web_ai_profile.status', base, signal),
  );
  const recipesData = recipes.data as { recipes?: RecipeEntry[] } | undefined;
  const recipeEntries = recipesData?.recipes ?? [];
  const currentRecipe = recipeEntries.find((entry) => entry.site === recipeSite);
  const hubProfile = profile.data as ProfileStatus | undefined;
  const [recipeDraft, setRecipeDraft] = useState<Record<string, string>>({});

  useEffect(() => {
    const entry = (recipesData?.recipes ?? []).find((item) => item.site === recipeSite);
    setRecipeDraft({
      url: entry?.url ?? '',
      editor: entry?.editor ?? '',
      send: entry?.send ?? '',
      stop: entry?.stop ?? '',
      response: entry?.response ?? '',
      upload: entry?.upload ?? '',
    });
    // Only re-seed the form when the selected site or the backend recipe changes.
  }, [recipeSite, recipesData]);

  const run = (name: string, fn: () => Promise<unknown>) =>
    void action.run(name, async () => {
      await fn();
      onReload();
      if (name === 'recipe') recipes.reload(true);
      if (name === 'reset-profile') profile.reload(true);
    });

  const openSite = (site: WebAiSite) => {
    const known = new Set(hubProfile?.profile_id ? [hubProfile.profile_id] : []);
    const existing = tabs.find(tab => webAiHubOpenParams(site)
      ? matchesWebAiSite(site, tab.url) && isWebAiHubTab(tab, known)
      : tab.url === site.url);
    if (existing) onSelect(existing.browser_id);
    else onOpen(site);
  };

  const toggleSom = (next: boolean, app = appMode) => {
    if (!list) return;
    run('som', () => mutate('task_browsers.configure', {
      ...base, enabled: list.auto_open, service_ids: list.service_ids, web_enabled: list.web_enabled,
      app_mode: app, som_annotate_default: next,
    }, tr('浏览器设置', 'Browser settings'), { project_id: projectId }));
  };

  const saveRecipe = (reset = false) => {
    const payload: Parameters<typeof mutate<'task_browsers.web_ai_recipes.upsert'>>[1] = { ...base, site: recipeSite };
    if (reset) payload.reset = true;
    else {
      for (const field of ['url', ...RECIPE_FIELDS] as const) {
        const value = (recipeDraft[field] ?? '').trim();
        if (value) payload[field] = value;
      }
    }
    run('recipe', () =>
      mutate(
        'task_browsers.web_ai_recipes.upsert',
        payload,
        tr('保存站点配方', 'Save site recipe'),
        { project_id: projectId },
      ),
    );
  };

  const resetLogin = () =>
    run('reset-profile', () =>
      mutate(
        'task_browsers.web_ai_profile.reset',
        base,
        tr('重置 Web AI 登录', 'Reset Web AI login'),
        { project_id: projectId },
      ),
    );

  const confirmSend = (browserId: string, confirmationId: string, decision: 'approve' | 'reject') =>
    run('confirm:' + confirmationId, () =>
      mutate(
        'task_browsers.confirm_send',
        { ...base, browser_id: browserId, confirmation_id: confirmationId, decision },
        tr(decision === 'approve' ? '放行发送' : '拒绝发送', decision === 'approve' ? 'Approve send' : 'Reject send'),
        { project_id: projectId },
      ),
    );

  const login = (id: string) => {
    setMenu(null);
    setLoginHint('');
    void action.run('login', async () => {
      try {
        await rpc('task_browsers.open_interactive_login', { project_id: projectId, id });
        onReload();
      } catch (error) {
        const failure = toApiError(error);
        setLoginHint(tr('无法打开独立窗口，请在当前页面登录。', 'Window unavailable. Sign in on the current page.') + ' ' + failure.message);
      }
    });
  };
  const loginButton = (id?: string) => (
    <Button small variant="quiet" icon="external" disabled={!id || readOnly || busy}
      onClick={() => id && login(id)}>{tr('独立窗口登录', 'Sign in in visible window')}</Button>
  );
  const gates = tabs.flatMap(tab => {
    const gate = extractSendConfirmation(tab.attention);
    return gate ? [{ tab, gate }] : [];
  });
  const attention = current?.attention;
  const reason = attention && typeof attention === 'object' && 'reason' in attention ? String(attention.reason) : '';
  const needsLogin = current && !extractSendConfirmation(attention) && (reason || ('human_attention_required' in current && current.human_attention_required === true));
  return (
    <div className="browser-sites" ref={root}>
      <div className="browser-sites-bar">
        <div className="browser-sites-list" role="group" aria-label={tr('固定站点', 'Pinned sites')}>
          {[WEB_AI_SITES[1]!, WEB_AI_SITES[0]!, ...WEB_AI_SITES.slice(2), ...prefs.customSites].map(site =>
            <button key={site.id} type="button" title={site.url} disabled={readOnly || busy}
              aria-pressed={matchesWebAiSite(site, current?.url)} onClick={() => openSite(site)}>
              <i aria-hidden="true" />{webAiAppWindow(site.url)?.appName ?? site.label}
            </button>)}
        </div>
        <button type="button" aria-label={tr('固定自定义站点', 'Pin custom site')} aria-expanded={menu === 'add'}
          onClick={() => setMenu(menu === 'add' ? null : 'add')}>＋</button>
        {appMode && webAiAppWindow(current?.url) && <button type="button" aria-pressed={urlOpen} onClick={onToggleUrl}>URL</button>}
        <button type="button" className="browser-sites-more" data-pending={gates.length > 0 || undefined}
          aria-label={tr('浏览器设置', 'Browser settings')} aria-expanded={menu === 'settings'}
          onClick={() => setMenu(menu === 'settings' ? null : 'settings')}>•••</button>
      </div>
      {needsLogin && <div className="browser-attention" role="status">
        <span>{tr(describeAttention(reason), 'Sign in or complete verification.')}</span>
        {loginButton(current.browser_id)}
      </div>}
      {loginHint && <div className="browser-attention" role="status">{loginHint}
        <Button small variant="quiet" onClick={() => setLoginHint('')}>{tr('关闭', 'Dismiss')}</Button>
      </div>}
      <ErrorNote error={action.error} onDismiss={action.clear}/>
      {menu === 'add' && <form className="browser-site-menu" onSubmit={event => {
        event.preventDefault();
        if (!custom) return;
        saveSites(mergeCustomWebAiSites(prefs.customSites, custom));
        setMenu(null); setLabel(''); setUrl('');
      }}>
        <input autoFocus className="input" placeholder="https://" aria-label={tr('站点地址', 'Site URL')} value={url} onChange={event => setUrl(event.currentTarget.value)}/>
        <input className="input" placeholder={tr('名称（可选）', 'Name (optional)')} value={label} onChange={event => setLabel(event.currentTarget.value)}/>
        <Button type="submit" small disabled={!custom}>{tr('固定站点', 'Pin site')}</Button>
        {prefs.customSites.map(site => <Button key={site.id} small variant="quiet"
          onClick={() => saveSites(prefs.customSites.filter(item => item.id !== site.id))}>× {site.label}</Button>)}
      </form>}
      {menu === 'settings' && <div className="browser-site-menu">
        {loginButton(current?.browser_id)}
        <label><input type="checkbox" checked={somOn} disabled={readOnly || busy || !list}
          onChange={() => toggleSom(!somOn)} />{tr('角标标注 · SoM', 'Set-of-Mark overlay')}</label>
        <label><input type="checkbox" checked={appMode} disabled={readOnly || busy || !list}
          onChange={() => toggleSom(somOn, !appMode)} />{tr('应用模式 · 精简地址栏', 'App mode · compact header')}</label>
        <span data-tone="gate">{tr('GrokBot 发送确认', 'GrokBot send gate')} · {gates.length || tr('无待确认', 'Idle')}</span>
        {gates.map(({ tab, gate }) => <div key={gate.confirmationId}>
          <p>{tab.title || tab.url} · {gate.summary} {gate.promptPreview}</p>
          <Button small disabled={readOnly || busy} onClick={() => confirmSend(tab.browser_id, gate.confirmationId, 'approve')}>{tr('放行', 'Approve')}</Button>
          <Button small disabled={readOnly || busy} onClick={() => confirmSend(tab.browser_id, gate.confirmationId, 'reject')}>{tr('拒绝', 'Reject')}</Button>
        </div>)}
      <div className="center-stage-recipes">
        <button
          type="button"
          className="center-stage-recipes-toggle"
          aria-expanded={recipesOpen}
          onClick={() => setRecipesOpen((value) => !value)}
        >
          {tr('站点配方', 'Site recipes')}
        </button>
        {recipesOpen ? (
          <div className="center-stage-recipes-body">
            <label className="center-stage-field">
              <span>{tr('站点', 'Site')}</span>
              <select
                className="input"
                value={recipeSite}
                onChange={(event) => setRecipeSite(event.target.value as typeof recipeSite)}
              >
                {WEB_AI_SITES.map((site) => (
                  <option key={site.id} value={site.id === 'grok' ? 'grokbot' : site.id}>{site.label}</option>
                ))}
              </select>
            </label>
            {(['url', ...RECIPE_FIELDS] as const).map((field) => (
              <label className="center-stage-field" key={field}>
                <span>{field}</span>
                <input
                  className="input"
                  value={recipeDraft[field] ?? ''}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setRecipeDraft((current) => ({ ...current, [field]: value }));
                  }}
                />
              </label>
            ))}
            <p className="center-stage-hint">
              {currentRecipe?.has_override
                ? tr('已覆盖内置配方。', 'Builtin recipe is overridden.')
                : tr('当前使用内置配方。', 'Using the builtin recipe.')}
            </p>
            <div className="center-stage-recipes-actions">
              <Button small variant="primary" disabled={readOnly || busy} onClick={() => saveRecipe(false)}>
                {tr('保存', 'Save')}
              </Button>
              <Button small disabled={readOnly || busy} onClick={() => saveRecipe(true)}>
                {tr('恢复内置', 'Reset to builtin')}
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      <footer className="center-stage-foot">
        <span className="center-stage-profile">
          {hubProfile?.exists
            ? tr(
                `登录档案 ${formatProfileBytes(hubProfile.directory_bytes)} · ${hubProfile.active_tab_count} 个标签在使用`,
                `Signed-in profile ${formatProfileBytes(hubProfile.directory_bytes)} · ${hubProfile.active_tab_count} tab(s) using it`,
              )
            : tr('尚未建立登录档案', 'No signed-in profile yet')}
        </span>
        <Button
          small
          disabled={readOnly || busy || !hubProfile?.exists}
          onClick={resetLogin}
          title={tr('关闭并归档 web-ai-hub 登录档案，下次打开需重新登录', 'Archive the web-ai-hub profile; the next open asks to sign in again')}
        >
          {tr('重置登录', 'Reset login')}
        </Button>
      </footer>
        <ErrorNote error={recipes.error ?? profile.error} />
      </div>}
    </div>
  );
}
