import { useCallback, useEffect, useMemo, useState } from 'react';
import { mutate, newId, read } from './lib-api.ts';
import { useLiveResource } from './lib-live-resource.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import { Button, ErrorNote, useAction } from './ui-kit.tsx';
import { LiveBrowser } from './ui-browser-live.tsx';
import {
  WEB_AI_SITES,
  describeAttention,
  extractSendConfirmation,
  formatProfileBytes,
  parseCenterStagePreference,
  resolveSplitTabs,
  matchesWebAiSite,
  isWebAiHubTab,
  toggleSplitTab,
  webAiAppWindow,
  webAiHubOpenParams,
  webAiSiteStatus,
  type CenterStagePreference,
  type WebAiSite,
} from './lib-center-stage.ts';
import './styles-center-stage.css';

type TabLike = {
  browser_id: string;
  profile_name?: string | null;
  persistent?: boolean;
  url?: string | null;
  status?: string | null;
  active?: boolean;
  title?: string | null;
  source?: string | null;
  attention?: unknown;
  human_attention_required?: boolean;
  state?: unknown;
};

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

/** A stable empty list keeps the derived tab identities from changing on every render. */
const NO_TABS: TabLike[] = [];

function preferenceKey(projectId: string, conversationId: string) {
  return `crossnode.center-stage.v1.${projectId}.${conversationId}`;
}

/**
 * Center Stage: the Web AI hub shortcuts, a keep-alive monitor for the conversation's browser
 * tabs (single or split), the Set-of-Mark switch, the hot-editable Web AI recipes and the manual
 * gate for high-risk sends. Everything is driven by the task-browser procedures, so it never
 * guesses state the backend does not report.
 */
export function CenterStagePanel({
  projectId,
  conversationId,
  readOnly = false,
}: {
  projectId: string;
  conversationId: string;
  readOnly?: boolean;
}) {
  useLocale();
  const base = useMemo(
    () => ({ project_id: projectId, target: { kind: 'conversation' as const, id: conversationId } }),
    [projectId, conversationId],
  );
  const storageKey = preferenceKey(projectId, conversationId);
  const [prefs, setPrefs] = useState<CenterStagePreference>(() =>
    parseCenterStagePreference(
      typeof localStorage === 'undefined' ? null : localStorage.getItem(storageKey),
    ),
  );
  const [splitTabs, setSplitTabs] = useState<string[]>([]);
  const [focusedTab, setFocusedTab] = useState<string | null>(null);
  const [pendingUrls, setPendingUrls] = useState<string[]>([]);
  const [recipeSite, setRecipeSite] = useState<'grokbot' | 'chatgpt' | 'gemini' | 'flow'>('grokbot');
  const [recipesOpen, setRecipesOpen] = useState(false);
  /** Which app window has its `URL` pill open; one at a time keeps the stage uncluttered. */
  const [urlPeekId, setUrlPeekId] = useState<string | null>(null);
  const action = useAction();

  useEffect(() => {
    setPrefs(
      parseCenterStagePreference(
        typeof localStorage === 'undefined' ? null : localStorage.getItem(storageKey),
      ),
    );
    setSplitTabs([]);
    setFocusedTab(null);
  }, [storageKey]);

  const savePrefs = useCallback(
    (next: CenterStagePreference) => {
      setPrefs(next);
      try {
        localStorage.setItem(storageKey, JSON.stringify(next));
      } catch {
        /* Private mode or quota: the preference still applies to this session. */
      }
    },
    [storageKey],
  );

  const list = useLiveResource('center-stage-tabs:' + projectId + ':' + conversationId, (signal) =>
    read('task_browsers.list', base, signal),
  );
  const recipes = useLiveResource('center-stage-recipes:' + projectId + ':' + conversationId, (signal) =>
    read('task_browsers.web_ai_recipes.list', base, signal),
  );
  const profile = useLiveResource('center-stage-profile:' + projectId + ':' + conversationId, (signal) =>
    read('task_browsers.web_ai_profile.status', base, signal),
  );

  const tabs = (list.data?.tabs ?? NO_TABS) as unknown as TabLike[];
  const openTabs = useMemo(() => tabs.filter((tab) => tab.active !== false), [tabs]);
  const activeIds = useMemo(() => openTabs.map((tab) => tab.browser_id), [openTabs]);
  const appMode = list.data?.app_mode ?? true;
  const somOn = Boolean((list.data as { som_annotate_default?: boolean } | undefined)?.som_annotate_default);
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

  useEffect(() => {
    setSplitTabs((current) => resolveSplitTabs(current, activeIds));
    setFocusedTab((current) => (current && activeIds.includes(current) ? current : activeIds[0] ?? null));
  }, [activeIds]);

  const run = (name: string, fn: () => Promise<unknown>) =>
    void action.run(name, async () => {
      await fn();
      list.reload(true);
      recipes.reload(true);
      profile.reload(true);
    });

  const openSite = (site: WebAiSite) => {
    const existing = openTabs.find(tab => matchesWebAiSite(site, tab.url) && isWebAiHubTab(tab, new Set(hubProfile?.profile_id ? [hubProfile.profile_id] : [])));
    if (existing) {
      setFocusedTab(existing.browser_id);
      setSplitTabs(ids => ids.includes(existing.browser_id) ? ids : [...ids, existing.browser_id].slice(-4));
      return;
    }
    const hub = webAiHubOpenParams(site);
    setPendingUrls((current) => [...current, site.url]);
    const id = newId('task-browser');
    run('open:' + site.id, async () => {
      try {
        await mutate(
          'task_browsers.open',
          {
            ...base,
            id,
            url: site.url,
            ...(hub ?? {}),
          },
          tr(`打开 ${site.label}`, `Open ${site.label}`),
          { project_id: projectId },
        );
        setFocusedTab(id);
        setSplitTabs(ids => [...ids, id].slice(-4));
      } finally {
        setPendingUrls((current) => current.filter((url) => url !== site.url));
      }
    });
  };

  const toggleSom = (next: boolean, app = appMode) => {
    const current = list.data as
      | { auto_open?: boolean; service_ids?: string[]; web_enabled?: boolean }
      | undefined;
    run('som', () =>
      mutate(
        'task_browsers.configure',
        {
          ...base,
          enabled: current?.auto_open ?? true,
          service_ids: current?.service_ids ?? [],
          ...(current?.web_enabled === undefined ? {} : { web_enabled: current.web_enabled }),
          app_mode: app,
          som_annotate_default: next,
        },
        tr('切换角标标注', 'Toggle Set-of-Mark annotation'),
        { project_id: projectId },
      ),
    );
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

  const focusedTabView = openTabs.find((tab) => tab.browser_id === focusedTab) ?? null;
  const gatePending = openTabs.some((tab) => extractSendConfirmation(tab.attention) !== null);
  /** App Mode plus at least one hub tab: the stage collapses into desktop-app windows. */
  const appShell = appMode && openTabs.some((tab) => webAiAppWindow(tab.url) !== null);

  const monitored = prefs.layout === 'split'
    ? splitTabs
    : focusedTab && activeIds.includes(focusedTab)
      ? [focusedTab]
      : activeIds.slice(0, 1);
  const busy = !!action.busy;

  return (
    <section className="center-stage" aria-label={tr('浏览器舞台', 'Browser stage')}>
      <header className="center-stage-head">
        <span className="center-stage-title">{tr('浏览器舞台', 'Browser stage')}</span>
        <div className="center-stage-head-tools">
          <button
            type="button"
            className="center-stage-chip"
            data-active={prefs.layout === 'split' || undefined}
            disabled={readOnly}
            onClick={() =>
              savePrefs({ ...prefs, layout: prefs.layout === 'split' ? 'focus' : 'split' })
            }
          >
            {prefs.layout === 'split' ? tr('分屏监视', 'Split monitor') : tr('单屏监视', 'Single monitor')}
          </button>
          <button type="button" className="center-stage-chip" role="switch" aria-checked={appMode}
            data-active={appMode || undefined} disabled={readOnly || busy || !list.data}
            onClick={() => toggleSom(somOn, !appMode)}>{tr('应用模式', 'App mode')}</button>
          <button
            type="button"
            className="center-stage-chip"
            role="switch"
            aria-checked={somOn}
            data-active={somOn || undefined}
            data-testid="center-stage-som"
            disabled={readOnly || busy}
            onClick={() => toggleSom(!somOn)}
          >
            {tr('角标标注', 'Set-of-Mark')}
            <span className="center-stage-switch" aria-hidden="true" data-on={somOn ? '1' : '0'} />
          </button>
        </div>
      </header>

      {appShell ? (
        <div className="center-stage-apps" role="group" aria-label={tr('Web AI 应用', 'Web AI apps')}>
          {WEB_AI_SITES.map((site) => {
            const status = webAiSiteStatus(site, {
              tabs: tabs as unknown as Parameters<typeof webAiSiteStatus>[1]['tabs'],
              pendingUrls,
            });
            const appName = webAiAppWindow(site.url)?.appName ?? site.label;
            const active = focusedTabView ? matchesWebAiSite(site, focusedTabView.url) : false;
            return (
              <button
                key={site.id}
                type="button"
                className="center-stage-app"
                data-status={status}
                data-active={active || undefined}
                disabled={readOnly || busy}
                title={site.hint}
                onClick={() => openSite(site)}
              >
                <span className="center-stage-app-glyph" aria-hidden="true">{appName.slice(0, 1)}</span>
                <span className="center-stage-app-name">{appName}</span>
              </button>
            );
          })}
        </div>
      ) : (
      <div className="center-stage-hub" role="group" aria-label={tr('Web AI 站点', 'Web AI sites')}>
        {WEB_AI_SITES.map((site) => {
          const status = webAiSiteStatus(site, {
            tabs: tabs as unknown as Parameters<typeof webAiSiteStatus>[1]['tabs'],
            pendingUrls,
          });
          return (
            <button
              key={site.id}
              type="button"
              className="center-stage-site"
              data-status={status}
              disabled={readOnly || busy}
              title={site.hint}
              onClick={() => openSite(site)}
            >
              <span className="center-stage-site-dot" aria-hidden="true" />
              <span className="center-stage-site-label">{site.label}</span>
              <span className="center-stage-site-status">
                {status === 'live'
                  ? tr('已打开', 'Open')
                  : status === 'opening'
                    ? tr('打开中…', 'Opening…')
                    : status === 'attention'
                      ? tr('需人工', 'Needs you')
                      : tr('未打开', 'Closed')}
              </span>
            </button>
          );
        })}
      </div>
      )}

      {openTabs.map((tab) => {
        const confirmation = extractSendConfirmation(tab.attention);
        const reason =
          confirmation
            ? null
            : typeof tab.attention === 'object' && tab.attention
              ? String((tab.attention as { reason?: unknown }).reason ?? '')
              : '';
        if (!confirmation && !reason && tab.human_attention_required !== true) return null;
        return (
          <div className="center-stage-attention" key={'attention:' + tab.browser_id} role="status">
            <span className="center-stage-attention-text">
              {confirmation
                ? tr('高风险发送待人工确认', 'High-risk send needs your confirmation')
                : describeAttention(reason || null)}
            </span>
            {confirmation ? (
              <span className="center-stage-attention-actions">
                <Button
                  small
                  variant="primary"
                  disabled={readOnly || busy}
                  onClick={() => confirmSend(tab.browser_id, confirmation.confirmationId, 'approve')}
                >
                  {tr('放行', 'Approve')}
                </Button>
                <Button
                  small
                  disabled={readOnly || busy}
                  onClick={() => confirmSend(tab.browser_id, confirmation.confirmationId, 'reject')}
                >
                  {tr('拒绝', 'Reject')}
                </Button>
              </span>
            ) : null}
            {confirmation?.promptPreview ? (
              <span className="center-stage-attention-preview">{confirmation.promptPreview}</span>
            ) : null}
          </div>
        );
      })}

      {prefs.layout === 'split' && openTabs.length > 1 ? (
        <div className="center-stage-tabbar" role="group" aria-label={tr('监视标签', 'Monitored tabs')}>
          {openTabs.map((tab) => (
            <button
              key={tab.browser_id}
              type="button"
              className="center-stage-tab"
              data-active={splitTabs.includes(tab.browser_id) || undefined}
              onClick={() => setSplitTabs((current) => toggleSplitTab(current, tab.browser_id, activeIds, 4))}
            >
              {tab.title || tab.url || tab.browser_id}
            </button>
          ))}
        </div>
      ) : null}

      <div className="center-stage-monitor" data-layout={prefs.layout} data-count={monitored.length}>
        {monitored.length === 0 ? (
          <p className="center-stage-empty">
            {tr('还没有打开的标签。点上面的站点即可在登录态下打开。', 'No tab is open yet. Pick a site above to open it signed in.')}
          </p>
        ) : (
          monitored.map((id) => {
            const tab = openTabs.find((item) => item.browser_id === id);
            if (!tab) return null;
            const app = appMode ? webAiAppWindow(tab.url) : null;
            const urlOpen = urlPeekId === id;
            return (
              <div
                className="center-stage-cell"
                key={id}
                data-focused={focusedTab === id || undefined}
                data-app-window={app ? 'true' : undefined}
                onFocus={() => setFocusedTab(id)}
              >
                {app ? (
                  <div
                    className="center-stage-appbar"
                    role="toolbar"
                    aria-label={tr(`${app.appName} 应用窗口`, `${app.appName} app window`)}
                  >
                    <span className="center-stage-appbar-id">
                      <span className="center-stage-appbar-dot" aria-hidden="true" />
                      <span className="center-stage-appbar-name">{app.appName}</span>
                    </span>
                    <span className="center-stage-appbar-tools">
                      <button
                        type="button"
                        className="center-stage-pill"
                        role="switch"
                        aria-checked={appMode}
                        data-active={appMode || undefined}
                        disabled={readOnly || busy || !list.data}
                        onClick={() => toggleSom(somOn, !appMode)}
                      >
                        {tr('应用模式', 'App mode')}
                      </button>
                      <button
                        type="button"
                        className="center-stage-pill"
                        role="switch"
                        aria-checked={somOn}
                        data-active={somOn || undefined}
                        disabled={readOnly || busy}
                        onClick={() => toggleSom(!somOn)}
                      >
                        {tr('角标', 'SoM')}
                      </button>
                      <span
                        className="center-stage-pill"
                        data-tone="gate"
                        data-pending={gatePending || undefined}
                        title={
                          gatePending
                            ? tr('有高风险发送待人工确认', 'A high-risk send is waiting for you')
                            : tr('发送闸门空闲', 'Send gate is idle')
                        }
                      >
                        {tr('发送闸门', 'Send gate')}
                      </span>
                      <button
                        type="button"
                        className="center-stage-pill"
                        aria-expanded={recipesOpen}
                        data-active={recipesOpen || undefined}
                        onClick={() => setRecipesOpen((value) => !value)}
                      >
                        {tr('配方', 'Recipe')}
                      </button>
                      <button
                        type="button"
                        className="center-stage-pill"
                        data-quiet="true"
                        aria-pressed={urlOpen}
                        title={tr('展开地址栏查看或编辑原始 URL', 'Expand the address bar to inspect or edit the raw URL')}
                        onClick={() => setUrlPeekId((current) => (current === id ? null : id))}
                      >
                        URL
                      </button>
                    </span>
                  </div>
                ) : null}
                <LiveBrowser
                  base={base}
                  browserId={id}
                  stageAppMode={appMode}
                  appWindow={Boolean(app)}
                  appUrlOpen={urlOpen}
                  initialState={(tab.state ?? null) as never}
                  active={tab.active !== false}
                  source={(tab.source as 'web' | 'service' | 'local' | undefined) ?? 'web'}
                />
              </div>
            );
          })
        )}
      </div>

      <div className="center-stage-recipes">
        <button
          type="button"
          className="center-stage-recipes-toggle"
          aria-expanded={recipesOpen}
          onClick={() => setRecipesOpen((value) => !value)}
        >
          {tr('站点配方（热编辑）', 'Site recipes (hot edit)')}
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
      <ErrorNote error={action.error ?? list.error ?? recipes.error ?? profile.error} />
    </section>
  );
}
