import { WordWrapSettings } from './ui-word-wrap.tsx';
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { mutate, read, type Data } from './lib-api.ts';
import { reloadCapabilities, useCapabilities } from './lib-caps.ts';
import { href, useResource } from './lib-hooks.ts';
import { ago, bytes, clock, isRecord, pretty, shortHash } from './lib-format.ts';
import { toast } from './lib-store.ts';
import { isAbsolutePath } from './ui-forms.tsx';
import { Button, CopyId, Dialog, ErrorNote, Field, Loading, Notice, useAction } from './ui-kit.tsx';
import { Icon, type IconName } from './ui-icons.tsx';
import { useApp, type LightPalette, type ThemeMode } from './view-shell.tsx';
import { lazyView } from './ui-lazy-view.tsx';
const AnimationSettings = lazyView(async () => ({ default: (await import('./ui-animation-editor.tsx')).AnimationSettings }));
import { ConversationArchive, type ArchiveTab } from './ui-conversation-trash.tsx';
import { AppUpdates } from './ui-app-updates.tsx';
import './styles-settings.css';
import { t, useLocale, setLocale, prepareLocale, liveMessages, type Locale } from './lib-i18n.ts';
import { Select } from './ui-select.tsx';
import { usageLimitAutoContinuePreference } from './lib-usage-limit-continue.ts';
import {
  COMPACT_MODE_PREF_KEY,
  parseStoredCompactMode,
  serializeStoredCompactMode,
} from './lib-cc-compact.ts';
import { COMPACT_MODES, describeCompactMode, type CompactMode } from './lib-handoff-view.ts';
import {
  TYPOGRAPHY_STORAGE_KEY,
  applyTypographyToDocument,
  normalizeTypographyPreferences,
  readStoredTypography,
  sanitizeLocalFontFamily,
  writeStoredTypography,
  type ReplyFontStyle,
  type TypographyPreferences,
} from './lib-typography.ts';

type TypographyFontField = 'local_font_family' | 'ui_font_family' | 'mono_font_family';

function FontFamilyForm({
  value,
  datalistId,
  disabled,
  label,
  placeholder,
  hint,
  onApply,
  onReset,
}: {
  value: string | null;
  datalistId: string;
  disabled: boolean;
  label: string;
  placeholder: string;
  hint?: string | null;
  onApply: (font: string) => void;
  onReset: () => void;
}) {
  const inputId = useId();
  const [draft, setDraft] = useState(() => value ?? '');
  const [inputError, setInputError] = useState('');
  const lastSyncedRef = useRef<string | null>(value);
  useEffect(() => {
    if (lastSyncedRef.current !== value) {
      lastSyncedRef.current = value;
      setDraft(value ?? '');
      setInputError('');
    }
  }, [value]);

  const handleSubmit = (event: { preventDefault(): void }) => {
    event.preventDefault();
    if (disabled) return;
    const trimmed = draft.trim();
    if (!trimmed) {
      setInputError('');
      if (value !== null) onReset();
      return;
    }
    const sanitized = sanitizeLocalFontFamily(trimmed);
    if (!sanitized) {
      setInputError(
        t(
          '字体名称需在 100 个字符内，且不能包含控制字符或 ; { } < > \\ " \' `。',
          'Font name must be 100 characters or fewer and cannot contain control characters or ; { } < > \\ " \' `.',
        ),
      );
      return;
    }
    setInputError('');
    setDraft(sanitized);
    if (sanitized !== value) onApply(sanitized);
  };

  const handleReset = () => {
    if (disabled) return;
    setInputError('');
    setDraft('');
    if (value !== null) onReset();
  };

  return (
    <form className="settings-font-form" onSubmit={handleSubmit}>
      <div className="settings-font-input-row">
        <label className="sr" htmlFor={inputId}>
          {label}
        </label>
        <input
          id={inputId}
          type="text"
          className="input settings-font-input"
          list={datalistId}
          value={draft}
          maxLength={100}
          disabled={disabled}
          placeholder={placeholder}
          onChange={event => {
            setDraft(event.target.value);
            if (inputError) setInputError('');
          }}
        />
        <div className="settings-font-actions">
          <Button type="submit" variant="primary" small disabled={disabled}>
            {t('应用', 'Apply')}
          </Button>
          <Button
            small
            variant="quiet"
            disabled={disabled || (!value && !draft.trim())}
            onClick={handleReset}
          >
            {t('恢复默认', 'Reset')}
          </Button>
        </div>
      </div>
      {inputError ? (
        <p className="settings-font-error" role="alert">{inputError}</p>
      ) : hint ? (
        <p className="settings-font-hint">{hint}</p>
      ) : null}
    </form>
  );
}

type SettingsSection = 'preferences' | 'animations' | 'archive' | 'data' | 'help' | 'updates';
const sections: Array<{ id: SettingsSection; label: string }> = liveMessages(() => ([
  { id: 'preferences', label: t('偏好设置', 'Preferences') },
  { id: 'animations', label: t('角色与动画', 'Characters & animations') },
  { id: 'archive', label: t('归档与回收站', 'Archive & Trash') },
  { id: 'data', label: t('数据与备份', 'Data & backups') },
  { id: 'help', label: t('帮助与诊断', 'Help & diagnostics') },
  { id: 'updates', label: t('关于与更新', 'About & updates') },
]));

export function SystemView() {
  useLocale();
  const { route } = useApp();
  const section = route.item === 'trash' ? 'archive' : sections.find(item => item.id === route.item)?.id ?? 'preferences';
  useLayoutEffect(() => {
    document.getElementById('main')?.scrollTo({ top: 0, behavior: 'instant' });
  }, [route.item]);
  return (
    <div className="page settings-page">
      <div className="settings-masthead">
        <header className="page-head settings-heading">
          <div className="titles">
            <h1 className="h1">{t('设置', 'Settings')}</h1>
            <p className="lede">
              {t(
                '配置工作台外观、语言与提醒偏好，管理角色动画、归档会话、状态备份与系统诊断。',
                'Configure workspace appearance, language, notifications, character animations, archived chats, backups, and diagnostics.',
              )}
            </p>
          </div>
        </header>
        <nav className="settings-tabs" aria-label={t('设置分类', 'Settings categories')}>
          {sections.map(item => (
            <a key={item.id} href={href({ ...route, view: 'system', item: item.id })} aria-current={section === item.id ? 'page' : undefined}>
              <span>{item.label}</span>
            </a>
          ))}
        </nav>
      </div>
      <div className="settings-content">
        {section === 'preferences' ? (
          <Preferences />
        ) : section === 'animations' ? (
          <AnimationSettings />
        ) : section === 'archive' ? (
          <ArchiveSection tab={route.item === 'trash' ? 'deleted' : 'archived'} />
        ) : section === 'data' ? (
          <Backups />
        ) : section === 'updates' ? (
          <AppUpdates />
        ) : (
          <Help />
        )}
      </div>
    </div>
  );
}

function ArchiveSection({ tab }: { tab: ArchiveTab }) {
  const { route, project } = useApp();
  if (!project) {
    return (
      <div className="settings-card">
        <div className="settings-card-body">
          <p className="settings-hint">
            {t('选择项目后可查看它的已归档和已删除会话。', 'Select a project to see its archived and deleted conversations.')}
          </p>
        </div>
      </div>
    );
  }
  return (
    <ConversationArchive
      key={project.id}
      projectId={project.id}
      projectName={project.name}
      tab={tab}
      tabHref={next => href({ ...route, view: 'system', item: next === 'deleted' ? 'trash' : 'archive' })}
    />
  );
}

// Light choices pick a palette and switch to light mode; dark/auto only change the mode, so
// auto keeps using whichever light palette was chosen last.
type ThemeChoiceId = LightPalette | Exclude<ThemeMode, 'light'>;
const themeChoices: Array<{ id: ThemeChoiceId; title: string; description: string; icon: IconName }> = liveMessages(() => ([
  { id: 'classic', title: t('经典白', 'Classic white'), description: t('中性纯白，清爽利落', 'Neutral white, crisp and clean'), icon: 'sun' },
  { id: 'ivory', title: t('暖象牙', 'Warm ivory'), description: t('Claude 暖米色纸感界面', 'Warm Claude ivory paper'), icon: 'sun' },
  { id: 'dark', title: t('深色', 'Dark'), description: t('低眩光深色工作台', 'Low-glare dark workspace'), icon: 'moon' },
  { id: 'auto', title: t('跟随系统', 'System'), description: t('自动同步操作系统外观', 'Match your OS appearance'), icon: 'auto' },
]));
const paletteTitle = (palette: LightPalette) => palette === 'classic' ? t('经典白', 'Classic white') : t('暖象牙', 'Warm ivory');

function Preferences() {
  const { theme, setTheme, lightPalette, setLightPalette } = useApp();
  const selectedTheme: ThemeChoiceId = theme === 'light' ? lightPalette : theme;
  const chooseTheme = (id: ThemeChoiceId) => {
    if (id === 'classic' || id === 'ivory') {
      setLightPalette(id);
      setTheme('light');
    } else {
      setTheme(id);
    }
  };
  const locale = useLocale();
  const languageAction = useAction();
  const notifyAction = useAction();
  const memoryAction = useAction();
  const autoContinueAction = useAction();
  const typographyAction = useAction();
  const preferences = useResource('settings-preferences', signal =>
    read('system.preferences.get', {}, signal),
  );
  const reloadPreferences = preferences.reload;
  useEffect(() => {
    const sync = () => reloadPreferences();
    window.addEventListener('crossnode:preferences-changed', sync);
    return () => window.removeEventListener('crossnode:preferences-changed', sync);
  }, [reloadPreferences]);
  // Another window saved fonts (it rewrites the typography cache): its page styles already
  // follow via app.tsx, so refresh this form too, or it shows stale values and Reset no-ops.
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== TYPOGRAPHY_STORAGE_KEY && event.key !== null) return;
      reloadPreferences();
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [reloadPreferences]);
  const refreshFontsRef = useRef(false);
  const fonts = useResource('settings-system-fonts', signal => {
    const refresh = refreshFontsRef.current;
    refreshFontsRef.current = false;
    return read('system.fonts.list', refresh ? { refresh: true } : {}, signal);
  });
  const [typographyOverride, setTypographyOverride] = useState<TypographyPreferences | null>(null);
  useEffect(() => {
    setTypographyOverride(null);
  }, [preferences.data]);
  const serverTypography = preferences.data
    ? normalizeTypographyPreferences(preferences.data)
    : null;
  const typography = typographyOverride ?? serverTypography ?? readStoredTypography();
  const [advancedFontsOpen, setAdvancedFontsOpen] = useState(() =>
    Boolean(typography.ui_font_family || typography.mono_font_family),
  );
  const advancedFontsTouchedRef = useRef(false);
  useEffect(() => {
    if (!advancedFontsTouchedRef.current && (typography.ui_font_family || typography.mono_font_family)) {
      setAdvancedFontsOpen(true);
    }
  }, [typography.ui_font_family, typography.mono_font_family]);
  const localFontListId = useId();

  const updateTypography = async (
    patch: Partial<TypographyPreferences>,
    label: string,
    successToast?: string,
  ) => {
    if (typographyAction.busy || preferences.loading) return;
    const previous = typography;
    const next = normalizeTypographyPreferences({ ...previous, ...patch });
    setTypographyOverride(next);
    applyTypographyToDocument(next);
    writeStoredTypography(next);
    const saved = await typographyAction.run(
      'typography',
      () => mutate('system.preferences.set', patch, label),
      successToast,
    );
    if (saved) {
      const confirmed = normalizeTypographyPreferences(saved);
      setTypographyOverride(confirmed);
      applyTypographyToDocument(confirmed);
      writeStoredTypography(confirmed);
      preferences.reload();
      window.dispatchEvent(new Event('crossnode:preferences-changed'));
    } else {
      setTypographyOverride(null);
      applyTypographyToDocument(previous);
      writeStoredTypography(previous);
    }
  };

  const changeReplyFontStyle = (style: ReplyFontStyle) => {
    if (style === typography.reply_font_style) return;
    void updateTypography(
      { reply_font_style: style },
      style === 'sans'
        ? t('切换回复为无衬线字体', 'Use sans-serif for replies')
        : t('切换回复为衬线字体', 'Use serif for replies'),
    );
  };

  const updateFontField = (field: TypographyFontField, font: string | null) => {
    if (typography[field] === font) return;
    const labels: Record<
      TypographyFontField,
      { apply: string; applied: string; reset: string; resetToast: string }
    > = {
      local_font_family: {
        apply: t('应用回复本地字体', 'Apply reply local font'),
        applied: t('已应用回复本地字体：{0}', 'Reply local font applied: {0}', { 0: font ?? '' }),
        reset: t('恢复默认回复字体', 'Reset reply font to default'),
        resetToast: t('已恢复默认回复字体', 'Default reply font restored'),
      },
      ui_font_family: {
        apply: t('应用界面字体', 'Apply UI font'),
        applied: t('已应用界面字体：{0}', 'UI font applied: {0}', { 0: font ?? '' }),
        reset: t('恢复默认界面字体', 'Reset UI font to default'),
        resetToast: t('已恢复默认界面字体', 'Default UI font restored'),
      },
      mono_font_family: {
        apply: t('应用等宽字体', 'Apply monospace font'),
        applied: t('已应用等宽字体：{0}', 'Monospace font applied: {0}', { 0: font ?? '' }),
        reset: t('恢复默认等宽字体', 'Reset monospace font to default'),
        resetToast: t('已恢复默认等宽字体', 'Default monospace font restored'),
      },
    };
    const copy = labels[field];
    void updateTypography(
      { [field]: font },
      font ? copy.apply : copy.reset,
      font ? copy.applied : copy.resetToast,
    );
  };

  const refreshLocalFonts = () => {
    refreshFontsRef.current = true;
    fonts.reload();
  };

  const fontDiscoveryHint =
    fonts.data?.source === 'unavailable'
      ? t(
          '未能自动枚举系统字体列表，可直接输入本机已安装字体名称。',
          'System font enumeration is unavailable here. You can still enter any locally installed font name directly.',
        )
      : fonts.error
        ? t(
            '暂时无法读取本机字体列表，仍可直接输入字体名称并应用。',
            'Unable to load the local font list right now; you can still enter and apply a font name directly.',
          )
        : fonts.loading && !fonts.data
          ? t('正在读取本机已安装字体…', 'Loading locally installed fonts…')
          : fonts.data
            ? fonts.data.fonts.length > 0
              ? t(
                  '已检测到 {0} 个本机字体，支持下拉选择或输入后按回车应用。',
                  '{0} local fonts detected. Pick from suggestions or press Enter to apply.',
                  { 0: fonts.data.fonts.length },
                )
              : t(
                  '未检测到候选字体，可直接输入本机已安装字体名称后按回车应用。',
                  'No candidate fonts detected. Type a locally installed font name and press Enter to apply.',
                )
            : null;

  const advancedParts: string[] = [];
  if (typography.ui_font_family) advancedParts.push(`UI: ${typography.ui_font_family}`);
  if (typography.mono_font_family) advancedParts.push(`Mono: ${typography.mono_font_family}`);
  const advancedSummary =
    advancedParts.length > 0
      ? advancedParts.join(' · ')
      : t('界面与等宽字体', 'UI & monospace fonts');

  const replyPreviewLabel = typography.local_font_family
    ? typography.local_font_family
    : typography.reply_font_style === 'sans'
      ? t('无衬线体', 'Sans-serif')
      : t('衬线体', 'Serif');
  const previewMeta = t('回复：{0} · 界面：{1} · 等宽：{2}', 'Reply: {0} · UI: {1} · Mono: {2}', {
    0: replyPreviewLabel,
    1: typography.ui_font_family ?? t('默认', 'Default'),
    2: typography.mono_font_family ?? t('默认', 'Default'),
  });
  const memoryEnabled = preferences.data?.memory_enabled !== false;
  const toggleMemory = async () => {
    if (memoryAction.busy || preferences.loading) return;
    const next = !memoryEnabled;
    const saved = await memoryAction.run('memory-toggle', () =>
      mutate(
        'system.preferences.set',
        { memory_enabled: next },
        next ? t('开启长期记忆', 'Enable persistent memory') : t('关闭长期记忆', 'Disable persistent memory'),
      ),
    );
    if (saved) {
      preferences.reload();
      window.dispatchEvent(new Event('crossnode:preferences-changed'));
      toast(
        saved.memory_enabled
          ? t('已开启长期记忆', 'Persistent memory enabled')
          : t('已关闭长期记忆（已有记忆已保留）', 'Persistent memory disabled (saved entries preserved)'),
        'ok',
      );
    }
  };
  const commentaryAction = useAction();
  const commentaryEnabled = preferences.data?.interleaved_progress_commentary !== false;
  const toggleCommentary = async () => {
    if (commentaryAction.busy || preferences.loading) return;
    const next = !commentaryEnabled;
    const saved = await commentaryAction.run('interleaved-commentary', () =>
      mutate(
        'system.preferences.set',
        { interleaved_progress_commentary: next },
        next
          ? t('开启穿插进度说明', 'Enable interleaved progress commentary')
          : t('关闭穿插进度说明', 'Disable interleaved progress commentary'),
      ),
    );
    if (saved) {
      preferences.reload();
      window.dispatchEvent(new Event('crossnode:preferences-changed'));
      toast(
        next
          ? t('已开启穿插进度说明', 'Interleaved commentary enabled')
          : t('已关闭穿插进度说明', 'Interleaved commentary disabled'),
        'ok',
      );
    }
  };
  const [compactMode, setCompactMode] = useState<CompactMode>(() =>
    parseStoredCompactMode(
      typeof localStorage === 'undefined' ? null : localStorage.getItem(COMPACT_MODE_PREF_KEY),
    ),
  );
  const changeCompactMode = (next: CompactMode) => {
    setCompactMode(next);
    try {
      localStorage.setItem(COMPACT_MODE_PREF_KEY, serializeStoredCompactMode(next));
    } catch {
      /* Private mode: the choice still applies to this session. */
    }
    toast(describeCompactMode(next, locale === 'en' ? 'en' : 'zh'), 'ok');
  };
  const autoContinueEnabled = usageLimitAutoContinuePreference(preferences.data);
  const toggleAutoContinue = async () => {
    if (autoContinueAction.busy || preferences.loading) return;
    const next = !autoContinueEnabled;
    const saved = await autoContinueAction.run('usage-limit-auto-continue', () =>
      mutate(
        'system.preferences.set',
        { usage_limit_auto_continue: next },
        next
          ? t('开启额度用尽后自动继续', 'Enable usage-limit auto-continue')
          : t('关闭额度用尽后自动继续', 'Disable usage-limit auto-continue'),
      ),
    );
    if (saved) {
      preferences.reload();
      window.dispatchEvent(new Event('crossnode:preferences-changed'));
      toast(
        usageLimitAutoContinuePreference(saved)
          ? t('已开启自动继续', 'Auto-continue turned on')
          : t('已关闭自动继续（可在会话中手动继续）', 'Auto-continue turned off (you can still continue manually)'),
        'ok',
      );
    }
  };
  const changeNotifications = async (patch: { notify_mode?: 'never' | 'background' | 'always' }) => {
    if (notifyAction.busy) return;
    const saved = await notifyAction.run('notifications', () =>
      mutate('system.preferences.set', patch, t('通知设置', 'Notification setting')),
    );
    if (saved) {
      preferences.reload();
      window.dispatchEvent(new Event('crossnode:preferences-changed'));
    }
  };
  const changeLanguage = async (next: Locale) => {
    if (languageAction.busy || next === locale) return;
    const saved = await languageAction.run('language', async () => {
      await prepareLocale(next);
      return mutate('system.preferences.set', { locale: next }, t('切换界面语言', 'Change interface language'));
    });
    if (saved) await setLocale(saved.locale);
  };
  return (
    <div className="settings-stack">
      <section className="settings-card" aria-labelledby="settings-appearance">
        <div className="settings-card-head">
          <div>
            <h2 className="h2" id="settings-appearance">{t('外观', 'Appearance')}</h2>
            <p>{t('选择你习惯的工作台主题，切换后立即生效。', 'Choose your workspace theme. Changes apply immediately.')}</p>
          </div>
          <span className="settings-saved">
            <Icon name="check" size={13} />
            {t('自动保存', 'Saved automatically')}
          </span>
        </div>
        <div className="settings-card-body">
          <fieldset className="settings-theme-options">
            <legend className="sr">{t('工作台主题', 'Workbench theme')}</legend>
            {themeChoices.map(choice => (
              <label className="settings-theme-choice" key={choice.id} data-selected={selectedTheme === choice.id}>
                <input
                  type="radio"
                  name="workbench-theme"
                  value={choice.id}
                  checked={selectedTheme === choice.id}
                  onChange={() => chooseTheme(choice.id)}
                />
                <span
                  className="settings-theme-preview"
                  data-preview={choice.id}
                  data-light-palette={choice.id === 'auto' ? lightPalette : undefined}
                  aria-hidden="true"
                >
                  <span className="settings-preview-rail"><i /><i /><i /><i /></span>
                  <span className="settings-preview-main"><i /><span><i /><i /></span><b /><span><i /></span></span>
                </span>
                <span className="settings-theme-caption">
                  <Icon name={choice.icon} size={15} />
                  <b>{choice.title}</b>
                  <span className="settings-radio-dot" aria-hidden="true" />
                </span>
                <span className="settings-theme-description">
                  {choice.id === 'auto'
                    ? t('跟随系统外观，浅色时用{0}', 'Match your OS; light uses {0}', { 0: paletteTitle(lightPalette) })
                    : choice.description}
                </span>
              </label>
            ))}
          </fieldset>
        </div>
      </section>

      <div className="settings-card">
        <section className="settings-row" aria-labelledby="settings-language">
          <div className="settings-row-copy">
            <h2 className="h2" id="settings-language">{t('语言', 'Language')}</h2>
            <p>{t('切换界面菜单、状态标签与提示文本语言。', 'Language used for menus, status labels, and system prompts.')}</p>
            <ErrorNote error={languageAction.error} />
          </div>
          <div className="settings-row-control">
            <Field label={t('界面语言', 'Interface language')}>
              <Select
                className="select settings-row-select"
                value={locale}
                disabled={!!languageAction.busy || !!languageAction.error?.uncertain}
                onChange={event => void changeLanguage(event.target.value as Locale)}
              >
                <option value="zh-CN">简体中文</option>
                <option value="zh-TW">繁體中文</option>
                <option value="en">English</option>
              </Select>
            </Field>
          </div>
        </section>

        <section className="settings-row" aria-labelledby="settings-notifications">
          <div className="settings-row-copy">
            <h2 className="h2" id="settings-notifications">{t('提醒', 'Notifications')}</h2>
            <p>{t('会话在后台完成时提醒。', 'Alert when a conversation finishes in the background.')}</p>
            <ErrorNote error={notifyAction.error} />
          </div>
          <div className="settings-row-control">
            <Field label={t('完成提醒', 'Completion alerts')}>
              <Select
                className="select settings-row-select"
                value={preferences.data?.notify_mode ?? 'background'}
                disabled={!!notifyAction.busy || preferences.loading}
                onChange={event => void changeNotifications({ notify_mode: event.target.value as 'never' | 'background' | 'always' })}
              >
                <option value="never">{t('从不', 'Never')}</option>
                <option value="background">{t('仅后台', 'Background only')}</option>
                <option value="always">{t('总是', 'Always')}</option>
              </Select>
            </Field>
          </div>
        </section>

        <section className="settings-row" aria-labelledby="settings-memory">
          <div className="settings-row-copy">
            <h2 className="h2" id="settings-memory">{t('长期记忆', 'Persistent Memory')}</h2>
            <p>
              {t(
                '跨厂商（Claude / Antigravity / Codex）与云端/本地节点共享项目、角色和全局长期记忆。关闭后停止首轮注入并向 Agent 隐藏 memory_* 工具，已有记录保留不删除。',
                'Share project, profile, and global memory across providers (Claude, Antigravity, Codex) and local/remote nodes. Turning this off stops prompt injection and hides memory_* tools without deleting saved entries.',
              )}
            </p>
            <ErrorNote error={memoryAction.error} />
          </div>
          <div className="settings-row-control" style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <div className="memory-switch-wrap">
              <span className="memory-switch-label">
                {memoryEnabled ? t('已开启', 'On') : t('已关闭', 'Off')}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={memoryEnabled}
                aria-labelledby="settings-memory"
                className="memory-switch"
                disabled={!!memoryAction.busy || preferences.loading}
                onClick={() => void toggleMemory()}
              >
                <span className="memory-switch-thumb" aria-hidden="true" />
              </button>
            </div>
          </div>
        </section>

        <section className="settings-row" id="usage-limit-auto-continue" aria-labelledby="settings-usage-limit">
          <div className="settings-row-copy">
            <h2 className="h2" id="settings-usage-limit">{t('额度用尽后自动继续', 'Auto-continue after usage limits')}</h2>
            <p>
              {t(
                '会话因 Claude / Codex / Antigravity 等额度用尽而中断时，在额度重置并留出安全缓冲、核验额度可用后，自动发送 “Continue where you left off.” 接着完成任务。每条任务最多连续自动继续 5 次；单次中断也可在会话里取消或立即继续。',
                'When a conversation stops on a Claude, Codex, or Antigravity usage limit, wait for the reset plus a short safety buffer, confirm the quota is back, then send “Continue where you left off.” automatically. A task auto-continues at most 5 times in a row; each stop can also be cancelled or continued right away from the conversation.',
              )}
            </p>
            <ErrorNote error={autoContinueAction.error} />
          </div>
          <div className="settings-row-control" style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <div className="memory-switch-wrap">
              <span className="memory-switch-label">
                {autoContinueEnabled ? t('已开启', 'On') : t('已关闭', 'Off')}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={autoContinueEnabled}
                aria-labelledby="settings-usage-limit"
                className="memory-switch"
                disabled={!!autoContinueAction.busy || preferences.loading}
                onClick={() => void toggleAutoContinue()}
              >
                <span className="memory-switch-thumb" aria-hidden="true" />
              </button>
            </div>
          </div>
        </section>

        <section className="settings-row" id="interleaved-commentary" aria-labelledby="settings-commentary">
          <div className="settings-row-copy">
            <h2 className="h2" id="settings-commentary">{t('穿插进度说明', 'Interleaved progress commentary')}</h2>
            <p>
              {t(
                '多步调查、编码或长操作中，让 Agent 在里程碑、阶段切换和出错时用一两句说明当前进展与下一步，而不是只在最后给结论。关闭后仍会正常回复，只是不再插入过程说明。',
                'During multi-step investigation, coding or long operations, ask the agent for one or two short progress sentences at milestones, phase changes and errors instead of only a final answer. Turning it off keeps replies intact but drops the progress notes.',
              )}
            </p>
            <ErrorNote error={commentaryAction.error} />
          </div>
          <div className="settings-row-control" style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <div className="memory-switch-wrap">
              <span className="memory-switch-label">
                {commentaryEnabled ? t('已开启', 'On') : t('已关闭', 'Off')}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={commentaryEnabled}
                aria-labelledby="settings-commentary"
                className="memory-switch"
                disabled={!!commentaryAction.busy || preferences.loading}
                onClick={() => void toggleCommentary()}
              >
                <span className="memory-switch-thumb" aria-hidden="true" />
              </button>
            </div>
          </div>
        </section>

        <section className="settings-row" id="compact-engine" aria-labelledby="settings-compact-engine">
          <div className="settings-row-copy">
            <h2 className="h2" id="settings-compact-engine">{t('手动压缩引擎', 'Manual compact engine')}</h2>
            <p>
              {t(
                '手动压缩会话时使用的引擎：自动（按供应商能力选择）、供应商原生压缩，或 Crossnode 的九段式交接摘要。',
                'Engine used by a manual compact: auto (follows the provider), the provider’s native compaction, or Crossnode’s nine-section handoff summary.',
              )}
            </p>
          </div>
          <div className="settings-row-control" style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Select
              className="select"
              value={compactMode}
              aria-labelledby="settings-compact-engine"
              onChange={(event) => changeCompactMode(event.target.value as CompactMode)}
            >
              {COMPACT_MODES.map((mode) => (
                <option key={mode} value={mode}>{describeCompactMode(mode, locale === 'en' ? 'en' : 'zh')}</option>
              ))}
            </Select>
          </div>
        </section>
      </div>

      <WordWrapSettings />

        <section className="settings-card" aria-labelledby="settings-typography">
        <div className="settings-card-head settings-card-head-border">
          <div>
            <h2 className="h2" id="settings-typography">{t('字体与排版', 'Typography')}</h2>
            <p>
              {t(
                '选择回复正文默认字体风格、指定本地字体，或展开高级自定义独立调整界面与等宽字体。',
                'Choose the default reply text style, set a local font, or expand Advanced to customize UI and monospace fonts.',
              )}
            </p>
          </div>
          <div className="settings-actions">
            <Button
              small
              variant="quiet"
              icon="refresh"
              busy={fonts.loading}
              onClick={refreshLocalFonts}
            >
              {t('刷新字体列表', 'Refresh fonts')}
            </Button>
          </div>
        </div>

        <datalist id={localFontListId}>
          {(fonts.data?.fonts ?? []).map(name => (
            <option key={name} value={name} />
          ))}
        </datalist>

        <div className="settings-row settings-font-inline-row" aria-labelledby="settings-reply-font">
          <div className="settings-row-copy">
            <h3 className="h2" id="settings-reply-font">{t('回复正文风格', 'Reply text style')}</h3>
            <p>
              {t(
                '决定助手回复正文使用衬线体或无衬线体排版。',
                'Choose whether assistant replies render in serif or sans-serif.',
              )}
            </p>
            <ErrorNote error={typographyAction.error} />
          </div>
          <div className="settings-row-control settings-row-control-wide">
            <div className="seg settings-font-seg" role="group" aria-labelledby="settings-reply-font">
              <button
                type="button"
                aria-pressed={typography.reply_font_style === 'serif'}
                disabled={!!typographyAction.busy || preferences.loading}
                style={{ fontFamily: 'var(--serif)' }}
                onClick={() => changeReplyFontStyle('serif')}
              >
                {t('衬线体（默认）', 'Serif (default)')}
              </button>
              <button
                type="button"
                aria-pressed={typography.reply_font_style === 'sans'}
                disabled={!!typographyAction.busy || preferences.loading}
                style={{ fontFamily: 'var(--sans-base)' }}
                onClick={() => changeReplyFontStyle('sans')}
              >
                {t('无衬线体', 'Sans-serif')}
              </button>
            </div>
          </div>
        </div>

        <div className="settings-row settings-row-stack" aria-labelledby="settings-local-font">
          <div className="settings-row-copy">
            <h3 className="h2" id="settings-local-font">{t('回复本地字体', 'Reply local font')}</h3>
            <p>
              {t(
                '可选：从本机已安装字体中选择或直接输入字体名称覆盖回复正文；留空则使用工作台内置字体。',
                'Optional: choose from locally installed fonts or enter a font family name for replies; leave blank to use built-in fonts.',
              )}
            </p>
          </div>
          <FontFamilyForm
            value={typography.local_font_family}
            datalistId={localFontListId}
            disabled={!!typographyAction.busy || preferences.loading}
            label={t('回复本地字体名称', 'Reply local font family')}
            placeholder={t('例如 PingFang SC、Source Han Sans SC、Inter', 'e.g. SF Pro Text, Inter, Georgia')}
            hint={fontDiscoveryHint}
            onApply={font => updateFontField('local_font_family', font)}
            onReset={() => updateFontField('local_font_family', null)}
          />
        </div>

        <details
          className="settings-font-advanced"
          open={advancedFontsOpen}
          onToggle={event => {
            const next = event.currentTarget.open;
            if (next !== advancedFontsOpen) {
              advancedFontsTouchedRef.current = true;
              setAdvancedFontsOpen(next);
            }
          }}
        >
          <summary>
            <span className="settings-font-advanced-title">
              <b>{t('高级自定义', 'Advanced')}</b>
            </span>
            <span className="settings-advanced-right">
              <span className="settings-summary-hint">{advancedSummary}</span>
              <span className="settings-adv-chev" aria-hidden="true">
                <Icon name="chev" size={14} />
              </span>
            </span>
          </summary>
          <div className="settings-font-advanced-body">
            <section className="settings-font-subrow" aria-labelledby="settings-ui-font">
              <div className="settings-row-copy">
                <h3 className="h2" id="settings-ui-font">{t('界面字体（UI）', 'Interface font (UI)')}</h3>
                <p>
                  {t(
                    '独立设置导航、标题、按钮与表单等界面字体；留空使用默认 UI 字体。',
                    'Independently set the font for navigation, headings, buttons, and UI controls; leave blank for defaults.',
                  )}
                </p>
              </div>
              <FontFamilyForm
                value={typography.ui_font_family}
                datalistId={localFontListId}
                disabled={!!typographyAction.busy || preferences.loading}
                label={t('界面字体名称', 'Interface font family')}
                placeholder={t('例如 SF Pro Text、PingFang SC、Inter', 'e.g. SF Pro Text, PingFang SC, Inter')}
                onApply={font => updateFontField('ui_font_family', font)}
                onReset={() => updateFontField('ui_font_family', null)}
              />
            </section>

            <section className="settings-font-subrow" aria-labelledby="settings-mono-font">
              <div className="settings-row-copy">
                <h3 className="h2" id="settings-mono-font">{t('等宽 / 代码字体（Mono）', 'Monospace / code font (Mono)')}</h3>
                <p>
                  {t(
                    '独立设置代码块、行内代码与等宽文本字体；留空使用默认等宽字体。',
                    'Independently set the monospace font for code blocks, inline code, and monospaced text; leave blank for defaults.',
                  )}
                </p>
              </div>
              <FontFamilyForm
                value={typography.mono_font_family}
                datalistId={localFontListId}
                disabled={!!typographyAction.busy || preferences.loading}
                label={t('等宽字体名称', 'Monospace font family')}
                placeholder={t('例如 JetBrains Mono、SF Mono、Fira Code', 'e.g. JetBrains Mono, SF Mono, Fira Code')}
                onApply={font => updateFontField('mono_font_family', font)}
                onReset={() => updateFontField('mono_font_family', null)}
              />
            </section>
          </div>
        </details>

        <div className="settings-row settings-row-stack settings-font-preview-row">
          <div className="settings-font-preview-head">
            <span className="settings-font-preview-title">{t('实时排版预览', 'Live typography preview')}</span>
            <span className="settings-font-preview-meta">{previewMeta}</span>
          </div>
          <div className="settings-font-preview-box">
            <div className="settings-font-preview-ui">
              <span>{t('界面标签 · 导航、按钮与状态', 'Interface label · Navigation, buttons & status')}</span>
              <span className="settings-font-preview-tag">UI</span>
            </div>
            <p className="settings-font-preview-reply">
              {t(
                '这是一段实时排版预览：中文与 English Typography 会随回复字体设置即时切换，界面标签与下方代码片段则分别使用 UI 与 Mono 字体。',
                'Live typography preview: 中文混排 and English prose follow your reply font choice, while interface labels and the snippet below preview UI and Mono fonts.',
              )}
            </p>
            <div className="settings-font-preview-code">
              <code className="md-code">
                {"applyTypography({ reply, ui, mono }); // 0123456789 => !=="}
              </code>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

const shortcuts = liveMessages(() => ([
  ['Enter', t('发送消息', 'Send message')],
  ['Shift + Enter', t('换行', 'New line')],
  ['Ctrl + K', t('搜索当前项目会话', 'Search project conversations')],
  ['Alt + 1…9 · Alt + B · Alt + 0', t('切换栏目', 'Switch sections')],
  ['↑ / ↓ · Enter · Esc', t('选择项目、确认、关闭', 'Select project, confirm, close')],
  ['Esc', t('关闭对话框', 'Close dialog')],
]));

function Help() {
  useLocale();
  const [requested, setRequested] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [copyFailure, setCopyFailure] = useState('');
  const [copying, setCopying] = useState(false);
  const diag = useResource(requested ? 'settings-diagnostics' : null, signal => read('system.diagnostics', {}, signal));
  const { theme } = useApp();
  const copyDiagnostic = async () => {
    if (!diag.data || copying) return;
    setCopyFailure('');
    setCopying(true);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(JSON.stringify({
        diagnostics: diag.data,
        interface: {
          theme,
          root_theme: document.documentElement.dataset.theme ?? null,
          light_palette: document.documentElement.dataset.lightPalette ?? null,
          explicit_desktop_theme_bridge: typeof window.crossnodeDesktop?.setTheme === 'function',
        },
      }, null, 2));
      toast(t('诊断信息已复制', 'Diagnostics copied'), 'ok');
    } catch {
      setCopyFailure(t('无法访问剪贴板，请展开原始诊断信息后手动复制。', 'Clipboard unavailable. Expand the raw diagnostics and copy them manually.'));
    } finally {
      setCopying(false);
    }
  };
  return (
    <div className="settings-stack">
      <section className="settings-card" aria-labelledby="settings-shortcuts">
        <div className="settings-card-head settings-card-head-border">
          <div>
            <h2 className="h2" id="settings-shortcuts">{t('快捷键', 'Keyboard shortcuts')}</h2>
            <p>{t('对话输入与全局导航常用快捷键。', 'Common shortcuts for composing messages and navigating the workbench.')}</p>
          </div>
        </div>
        <dl className="settings-shortcuts">
          {shortcuts.map(([key, description]) => (
            <div key={key}>
              <dt>{description}</dt>
              <dd><kbd>{key}</kbd></dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="settings-card" aria-labelledby="settings-diagnostics">
        <div className="settings-card-head">
          <div>
            <h2 className="h2" id="settings-diagnostics">{t('故障排查', 'Troubleshooting')}</h2>
            <p>{t('遇到问题时，读取诊断信息协助排查。', 'Read diagnostics to help investigate a problem.')}</p>
          </div>
          <div className="settings-actions">
            <Button
              small
              variant="quiet"
              icon={requested ? 'refresh' : 'search'}
              busy={diag.loading}
              onClick={() => (requested ? diag.reload() : setRequested(true))}
            >
              {requested ? t('重新读取', 'Refresh') : t('读取诊断', 'Read diagnostics')}
            </Button>
            <Button
              small
              icon="copy"
              disabled={!diag.data}
              busy={copying}
              onClick={() => void copyDiagnostic()}
            >
              {t('复制诊断信息', 'Copy diagnostics')}
            </Button>
          </div>
        </div>
        {(diag.error || copyFailure || (diag.loading && !diag.data) || diag.data) && (
          <div className="settings-card-body settings-card-body-top">
            <ErrorNote error={diag.error} onRetry={diag.reload} />
            {copyFailure && <p className="settings-copy-failure" role="alert">{copyFailure}</p>}
            {diag.loading && !diag.data ? <Loading /> : null}
            {diag.data ? (
              <details className="settings-details settings-raw" open>
                <summary>{t('原始诊断信息', 'Raw diagnostics')}</summary>
                <pre className="pre tall">{pretty(diag.data)}</pre>
              </details>
            ) : null}
          </div>
        )}
      </section>

      <details className="settings-card settings-advanced" onToggle={event => setAdvanced(event.currentTarget.open)}>
        <summary>
          <span className="settings-advanced-title">
            <Icon name="terminal" size={16} />
            <b>{t('高级详情', 'Advanced details')}</b>
          </span>
          <span className="settings-advanced-right">
            <span className="settings-summary-hint">{t('后端功能与桌面同步', 'Backend capabilities & desktop sync')}</span>
            <span className="settings-adv-chev" aria-hidden="true"><Icon name="chev" size={14} /></span>
          </span>
        </summary>
        {advanced && <AdvancedDetails />}
      </details>
    </div>
  );
}

function flatten(value: unknown, prefix = ''): Array<[string, unknown]> {
  if (!isRecord(value)) return [[prefix, value]];
  return Object.entries(value).flatMap(([key, inner]) => isRecord(inner)
    ? flatten(inner, prefix ? prefix + '.' + key : key)
    : [[prefix ? prefix + '.' + key : key, inner] as [string, unknown]]);
}
const subscribeRootTheme = (listener: () => void) => {
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
};
const useRootTheme = () => useSyncExternalStore(subscribeRootTheme, () => document.documentElement.dataset.theme ?? '', () => '');

function AdvancedDetails() {
  useLocale();
  const caps = useCapabilities();
  const rootTheme = useRootTheme();
  const data = caps.data as Record<string, unknown> | undefined;
  const features = isRecord(data?.features) ? flatten(data.features) : [];
  const flags = features.filter(([, value]) => typeof value === 'boolean') as Array<[string, boolean]>;
  const off = flags.filter(([, value]) => !value), on = flags.filter(([, value]) => value);
  const other = features.filter(([, value]) => typeof value !== 'boolean');
  const scalars = data ? Object.entries(data).filter(([key, value]) => !['features', 'limits', 'schema'].includes(key) && !isRecord(value)) : [];
  const limits = isRecord(data?.limits) ? flatten(data.limits) : [];
  const schema = data?.schema;
  const procedures = isRecord(schema) && isRecord(schema.procedures) ? Object.keys(schema.procedures).length : null;
  const bridge = typeof window.crossnodeDesktop?.setTheme === 'function';
  return (
    <div className="settings-advanced-body">
      <section aria-labelledby="settings-capabilities">
        <div className="settings-subhead">
          <div>
            <h3 className="h3" id="settings-capabilities">{t('后端功能声明', 'Backend capabilities')}</h3>
            {data && <p>{on.length}{t(' 项可用 · ', ' available · ')}{off.length}{t(' 项未启用或未提供', ' unavailable or disabled')}</p>}
          </div>
          <Button small variant="quiet" icon="refresh" busy={caps.loading} onClick={() => void reloadCapabilities()}>{t('重新读取', 'Refresh')}</Button>
        </div>
        <ErrorNote error={caps.error} onRetry={() => void reloadCapabilities()} />
        {!data && caps.loading ? <Loading /> : null}
        {off.length > 0 && <details className="settings-details"><summary>{t('未启用或未提供（', 'Unavailable or disabled (')}{off.length}）</summary><div className="settings-feature-list">{off.map(([key]) => <span className="mono" key={key}>{key}</span>)}</div></details>}
        {on.length > 0 && <details className="settings-details"><summary>{t('可用（', 'Available (')}{on.length}）</summary><div className="settings-feature-list">{on.map(([key]) => <span className="mono" key={key}>{key}</span>)}</div></details>}
        {scalars.length + other.length > 0 && <details className="settings-details"><summary>{t('协议与附加信息', 'Protocol & additional information')}</summary><dl className="settings-technical-kv">{[...scalars, ...other.map(([key, value]) => ['features.' + key, value] as [string, unknown])].map(([key, value]) => <div key={key}><dt className="mono">{key}</dt><dd className="mono">{typeof value === 'string' || typeof value === 'number' ? String(value) : pretty(value, 400)}</dd></div>)}</dl></details>}
        {limits.length > 0 && <details className="settings-details"><summary>{t('边界与限制（', 'Boundaries & limits (')}{limits.length}）</summary><dl className="settings-technical-kv">{limits.map(([key, value]) => <div key={key}><dt className="mono">{key}</dt><dd className="mono">{['string', 'number', 'boolean'].includes(typeof value) ? String(value) : pretty(value, 400)}</dd></div>)}</dl></details>}
        {schema !== undefined && <p className="settings-technical-note">{t('接口定义', 'API definitions')}{procedures !== null ? t('声明 {count} 个方法', ' ({count} methods declared)', { count: procedures }) : t('描述请求参数', ' describe request parameters')}{t('，不计入功能数量。', ' and are not counted as capabilities.')}</p>}
      </section>
      <section aria-labelledby="settings-desktop-sync">
        <h3 className="h3" id="settings-desktop-sync">{t('桌面主题同步', 'Desktop theme sync')}</h3>
        <dl className="settings-technical-kv">
          <div><dt>{t('页面主题属性', 'Page theme attribute')}</dt><dd className="mono">data-theme="{rootTheme || '—'}"</dd></div>
          <div><dt>{t('显式桌面桥接', 'Desktop bridge')}</dt><dd>{bridge ? t('已检测到', 'Detected') : t('未提供', 'Not available')}</dd></div>
        </dl>
        <p className="settings-technical-note">{t('桌面端可通过主题属性同步窗口边框；此处只报告可检测到的信息。', 'The desktop shell can sync its window frame to the page theme. Only detectable information is shown here.')}</p>
      </section>
    </div>
  );
}

type Backup = Data<'backups.list'>[number];

function Backups() {
  useLocale();
  const list = useResource('backups', signal => read('backups.list', {}, signal));
  const action = useAction();
  const [restoring, setRestoring] = useState<Backup | null>(null);
  const [created, setCreated] = useState<Data<'backups.create'> | null>(null);
  const submitting = useRef(false);
  const createBackup = async () => {
    if (submitting.current || action.busy) return;
    submitting.current = true;
    try {
      const value = await action.run('backup', () => mutate('backups.create', {}, t('创建状态备份', 'Create state backup')), t('备份已创建', 'Backup created'));
      if (value) setCreated(value);
      list.reload();
    } finally {
      submitting.current = false;
    }
  };
  const items = list.data ?? [];
  return (
    <section className="settings-card" aria-labelledby="settings-backups">
      <div className="settings-card-head settings-card-head-border">
        <div>
          <h2 className="h2" id="settings-backups">{t('工作台备份', 'Workbench backups')}</h2>
          <p>{t('保存工作记录与制品，不包含项目源码。', 'Save work records and artifacts. Project source files are excluded.')}</p>
        </div>
        <Button
          small
          variant="primary"
          icon="plus"
          busy={action.busy === 'backup'}
          onClick={() => void createBackup()}
        >
          {t('创建备份', 'Create backup')}
        </Button>
      </div>
      <div className="settings-card-body">
        <ErrorNote error={list.error} onRetry={list.reload} />
        <ErrorNote error={action.error} onDismiss={action.clear} />
        {created && (
          <Notice tone="ended" title={t('备份已创建', 'Backup created')}>
            {created.files}{t(' 个文件 · ', ' files · ')}{bytes(created.bytes)}{t(' · 不含项目源码', ' · Source files excluded')}
          </Notice>
        )}
        {!list.data && list.loading ? <Loading /> : null}
        {items.length ? (
          <div className="settings-backup-list">
            {items.map(backup => (
              <div className="settings-backup-item" key={backup.id}>
                <span className="settings-backup-symbol" aria-hidden="true"><Icon name="archive" size={18} /></span>
                <div className="settings-backup-info">
                  <div className="settings-backup-title">
                    <b>{clock(backup.created_at)}</b>
                    <span>{ago(backup.created_at)}</span>
                  </div>
                  <details className="settings-backup-details">
                    <summary>{t('备份详情', 'Backup details')}</summary>
                    <div>
                      <CopyId value={backup.id} />
                      <span>{t('清单摘要 ', 'Manifest digest ')}<span className="mono">{shortHash(backup.manifest_hash)}</span></span>
                    </div>
                  </details>
                </div>
                <Button small variant="quiet" icon="undo" onClick={() => setRestoring(backup)}>
                  {t('恢复到新目录', 'Restore to a new folder')}
                </Button>
              </div>
            ))}
          </div>
        ) : list.data ? (
          <div className="settings-empty-box">
            <Icon name="archive" size={18} />
            <div>
              <b>{t('还没有备份', 'No backups yet')}</b>
              <p>{t('创建第一份备份，保留当前工作台的协调状态与操作记录。', 'Create a backup to preserve your workbench coordination state and records.')}</p>
            </div>
          </div>
        ) : null}
      </div>
      <div className="settings-card-foot">
        <details className="settings-details settings-backup-scope">
          <summary>{t('备份范围与恢复方式', 'Backup contents & recovery')}</summary>
          <dl className="settings-technical-kv">
            <div><dt>{t('包含', 'Included')}</dt><dd>{t('协调状态、操作记录与制品，可能包含请求内容和写入前的文件副本。', 'Coordination state, records, and artifacts, possibly including requests and pre-edit file copies.')}</dd></div>
            <div><dt>{t('不包含', 'Excluded')}</dt><dd>{t('项目源码、授权密钥和本机保存的 SSH 认证。', 'Project source, access keys, and locally saved SSH credentials.')}</dd></div>
            <div><dt>{t('恢复方式', 'Recovery')}</dt><dd>{t('只写入新的空目录，不替换当前工作台，也不会启动服务；恢复出的旧授权全部撤销。', 'Writes only to a new empty folder. The current workbench is not replaced and no services start. All restored grants are revoked.')}</dd></div>
          </dl>
        </details>
      </div>
      {restoring && <RestoreDialog backup={restoring} onClose={() => setRestoring(null)} />}
    </section>
  );
}

function RestoreDialog({ backup, onClose }: { backup: Backup; onClose: () => void }) {
  useLocale();
  const [destination, setDestination] = useState('');
  const [result, setResult] = useState<Data<'backups.restore'> | null>(null);
  const action = useAction();
  const submitting = useRef(false);
  const frozen = !!action.busy;
  const close = () => { if (!action.busy && !submitting.current) onClose(); };
  const problems = [!isAbsolutePath(destination.trim()) && t('填写本机上一个尚不存在的绝对路径', 'Enter an absolute path to a new local folder')].filter(Boolean) as string[];
  const restore = async () => {
    if (submitting.current || frozen || problems.length || result) return;
    submitting.current = true;
    try {
      const value = await action.run('restore', () => mutate('backups.restore', { backup_id: backup.id, destination: destination.trim() }, t('恢复备份 ', 'Restore backup ') + backup.id));
      if (value) setResult(value);
    } finally {
      submitting.current = false;
    }
  };
  return (
    <Dialog
      open
      lockMinHeight
      onClose={close}
      title={t('恢复备份', 'Restore backup')}
      description={<>{t('把 ', 'Restore ')}<span className="mono">{backup.id}</span>{t(' 恢复到一个新目录。当前正在运行的状态不会被修改。', ' to a new folder. The current running state will not change.')}</>}
      onSubmit={() => void restore()}
      footer={
        result ? (
          <Button variant="primary" onClick={close}>{t('完成', 'Done')}</Button>
        ) : (
          <>
            <span className="grow" style={{ fontSize: 12.5, color: 'var(--saffron-ink)' }}>{problems[0]}</span>
            <Button variant="quiet" disabled={!!action.busy} onClick={close}>{t('取消', 'Cancel')}</Button>
            <Button type="submit" variant="primary" disabled={frozen || problems.length > 0} busy={action.busy === 'restore'}>{t('恢复', 'Restore')}</Button>
          </>
        )
      }
    >
      <ErrorNote error={action.error} onDismiss={action.clear} />
      {result ? (
        <div className="stack">
          <Notice tone={result.all_old_grants_revoked && !result.started && !result.projects_restored ? 'ended' : 'wait'} title={t('恢复结果', 'Restore results')}>
            {result.all_old_grants_revoked && !result.started && !result.projects_restored
              ? t('已恢复到新目录，服务未启动，旧授权已撤销。', 'Restored to a new folder. Services remain stopped and old grants were revoked.')
              : t('恢复请求已返回，请核对以下结果。', 'The restore request returned. Check the results below.')}
          </Notice>
          <dl className="kv">
            <dt>{t('Host 配置', 'Host configuration')}</dt>
            <dd><CopyId value={result.host_config} /></dd>
            <dt>{t('旧授权', 'Old grants')}</dt>
            <dd>{result.all_old_grants_revoked ? t('全部已撤销', 'All revoked') : t('未确认', 'Unconfirmed')}</dd>
            <dt>{t('项目文件', 'Project files')}</dt>
            <dd>{result.projects_restored ? t('已恢复', 'Restored') : t('未恢复（备份不含源码）', 'Not restored (source files excluded)')}</dd>
            <dt>{t('启动', 'Start')}</dt>
            <dd>{result.started ? t('已启动', 'Started') : t('未启动；需要时用上面的 Host 配置另行启动', 'Not started. Use the host configuration above to start separately.')}</dd>
          </dl>
          <span className="muted" style={{ fontSize: 12 }}>{t('保存的 SSH 认证不会随备份恢复。接入恢复状态的客户端会重置事件游标并重新读取。', 'Saved SSH credentials are not restored. Clients connecting to restored state reset their event cursors and reload.')}</span>
        </div>
      ) : (
        <>
          <Notice tone="muted">{t('恢复不包含项目源码和 SSH 认证，不会启动服务，旧授权会全部撤销。', 'Project source and SSH credentials are excluded. No services start and all old grants are revoked.')}</Notice>
          <Field label={t('目标目录', 'Destination folder')} hint={t('必须是新目录，且不在任何项目或状态目录内部', 'Use a new folder outside all project and state folders')}>
            <input className="input mono" disabled={frozen} value={destination} onChange={e => setDestination(e.target.value)} placeholder="D:\Crossnode\restore" autoFocus />
          </Field>
        </>
      )}
    </Dialog>
  );
}
