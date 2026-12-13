/**
 * Pure Center Stage + Web AI Hub logic.
 *
 * The Center Stage is one container that hosts two keep-alive layers:
 *  - `document`: the Markdown/document stage (Milkdown / CodeMirror editor);
 *  - `browser`: the task browser, which stays mounted inside the existing dock portal
 *    and is only repositioned, so its live stream never remounts.
 *
 * Everything here is React-free so `node --test` can import it directly.
 */

export type CenterStageMode = 'document' | 'browser';
export type CenterStageLayout = 'focus' | 'split';
export type CenterStageControl = 'agent' | 'owner';
export type WebAiSiteStatus = 'idle' | 'opening' | 'live' | 'attention';

export interface WebAiSite {
  id: string;
  label: string;
  url: string;
  /** Hosts that identify an already-open tab of this site. */
  hosts: string[];
  /** Short explanation shown while the site is not open yet. */
  hint: string;
}

/** Persistent browser profile that keeps Web AI logins between sessions. */
export const WEB_AI_HUB_PROFILE = 'web-ai-hub';

export const WEB_AI_SITES: readonly WebAiSite[] = [
  {
    id: 'grok',
    label: 'Grok / GrokBot',
    url: 'https://grok.com/',
    // Grok lives on grok.com only: x.com / twitter.com are the social site, not GrokBot.
    hosts: ['grok.com'],
    hint: 'Grok 对话与 GrokBot 云电脑 / 本机任务回报',
  },
  {
    id: 'chatgpt',
    label: 'ChatGPT',
    url: 'https://chatgpt.com/',
    hosts: ['chatgpt.com', 'chat.openai.com'],
    hint: 'ChatGPT 网页端对话、上传附件与长任务',
  },
  {
    id: 'gemini',
    label: 'Gemini',
    url: 'https://gemini.google.com/',
    hosts: ['gemini.google.com', 'bard.google.com'],
    hint: 'Gemini 网页端对话与文件分析',
  },
  {
    id: 'flow',
    label: 'Google Flow',
    url: 'https://labs.google/fx/tools/flow',
    hosts: ['labs.google', 'flow.google', 'flow.google.com'],
    hint: 'Google Flow 视频 / 创意生成工作台',
  },
];

/** True for the four built-in hub presets. Custom sites never use the persistent hub profile. */
export function isBuiltInWebAiSite(site: WebAiSite): boolean {
  return WEB_AI_SITES.some((candidate) => candidate.id === site.id);
}

/**
 * `task_browsers.open` params that pin a built-in site to the persistent, logged-in hub profile.
 * The backend rejects the alias for any other URL, so a custom site must send nothing.
 */
export function webAiHubOpenParams(
  site: WebAiSite,
): { profile_mode: 'named'; profile_id: string } | null {
  return isBuiltInWebAiSite(site) ? { profile_mode: 'named', profile_id: WEB_AI_HUB_PROFILE } : null;
}

export interface WebAiTabProfileLike {
  profile_id?: string | null;
  profile_name?: string | null;
  persistent?: boolean;
}

/**
 * True when a tab runs on the persistent, logged-in `web-ai-hub` profile, so the hub may reuse it
 * instead of opening a logged-out ephemeral tab of the same site.
 *
 * `task_browsers.list` projects `profile_name` / `persistent`, so the alias is authoritative: a tab
 * that names another profile is never reused. Older builds only return the opaque profile id, which
 * is matched against the ids the hub itself resolved to.
 */
export function isWebAiHubTab(
  tab: WebAiTabProfileLike,
  knownProfileIds: ReadonlySet<string>,
): boolean {
  if (tab.persistent === false) return false;
  const name = typeof tab.profile_name === 'string' ? tab.profile_name.trim() : '';
  if (name === WEB_AI_HUB_PROFILE) return true;
  if (name) return false;
  const id = tab.profile_id;
  if (typeof id !== 'string' || !id) return false;
  return knownProfileIds.has(id);
}

const CLOSED_TAB_STATUSES: ReadonlySet<string> = new Set([
  'closed',
  'closed_after_restart',
  'closed_unexpected',
  'failed',
  'error',
]);

export function urlHost(url: string | null | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function matchesWebAiSite(site: WebAiSite, url: string | null | undefined): boolean {
  const host = urlHost(url);
  if (!host) return false;
  return site.hosts.some((candidate) => host === candidate || host.endsWith('.' + candidate));
}

export function matchWebAiSiteId(url: string | null | undefined): string | null {
  return WEB_AI_SITES.find((site) => matchesWebAiSite(site, url))?.id ?? null;
}

/** Short desktop-app names for the four hub sites, as shown in the 28px app titlebar. */
const WEB_AI_APP_NAMES: Readonly<Record<string, string>> = {
  grok: 'Grok',
  chatgpt: 'ChatGPT',
  gemini: 'Gemini',
  flow: 'Flow',
};

export interface WebAiAppWindow {
  siteId: string;
  /** The short app name: `Grok`, `ChatGPT`, `Gemini` or `Flow`. */
  appName: string;
}

/**
 * The standalone desktop-app window a URL belongs to, or null for any other page.
 * Only the four hub sites ever collapse into an app titlebar; every other tab keeps the
 * full browser chrome.
 */
export function webAiAppWindow(url: string | null | undefined): WebAiAppWindow | null {
  const siteId = matchWebAiSiteId(url);
  if (!siteId) return null;
  const appName = WEB_AI_APP_NAMES[siteId];
  return appName ? { siteId, appName } : null;
}

export interface WebAiTabLike {
  browser_id: string;
  url?: string | null;
  status?: string | null;
  active?: boolean;
  /** Backend-provided human verification / login requirement. Never bypassed by the UI. */
  attention?: { reason?: string | null } | null;
  human_attention_required?: boolean;
}

export interface WebAiSiteStatusInput {
  tabs: readonly WebAiTabLike[];
  pendingUrls?: readonly string[];
}

export function webAiSiteStatus(site: WebAiSite, input: WebAiSiteStatusInput): WebAiSiteStatus {
  const tabs = input.tabs.filter((tab) => matchesWebAiSite(site, tab.url));
  if (
    tabs.some(
      (tab) =>
        tab.human_attention_required === true ||
        (tab.attention !== null && tab.attention !== undefined && tab.attention.reason !== ''),
    )
  ) {
    return 'attention';
  }
  if (tabs.some((tab) => tab.active !== false && !CLOSED_TAB_STATUSES.has(tab.status ?? ''))) {
    return 'live';
  }
  if ((input.pendingUrls ?? []).some((url) => matchesWebAiSite(site, url))) return 'opening';
  return 'idle';
}

export interface CenterStageKeepAliveInput {
  /** The unified center stage container is open (either mode). */
  centerOpen: boolean;
  mode: CenterStageMode;
  /** A document is loaded in the document stage. */
  documentAvailable: boolean;
  /** The legacy right-hand dock would be visible (open panel, no document stage). */
  dockOpen: boolean;
}

export interface CenterStageKeepAlive {
  /** Mount the dock portal (mounting is what keeps the live browser stream alive). */
  mountDock: boolean;
  showDock: boolean;
  /** Mount the document stage layer. */
  mountDocument: boolean;
  showDocument: boolean;
  /** `data-stage-open` for the chat/stage split layout. */
  stageLayoutOpen: boolean;
}

/**
 * Switching modes must never unmount the other layer: a hidden layer keeps its
 * editor state, scroll position and live browser stream.
 */
export function centerStageKeepAlive(input: CenterStageKeepAliveInput): CenterStageKeepAlive {
  const { centerOpen, mode, documentAvailable, dockOpen } = input;
  if (centerOpen) {
    return {
      mountDock: true,
      showDock: mode === 'browser',
      mountDocument: documentAvailable,
      showDocument: documentAvailable && mode === 'document',
      stageLayoutOpen: true,
    };
  }
  return {
    mountDock: dockOpen,
    showDock: dockOpen,
    mountDocument: documentAvailable,
    showDocument: documentAvailable,
    stageLayoutOpen: documentAvailable,
  };
}

export interface StageRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface CenterStageDockStyle {
  position: 'fixed';
  top: number;
  left: number;
  width: number;
  height: number;
  visibility: 'visible' | 'hidden';
  pointerEvents: 'auto' | 'none';
  opacity: number;
}

/**
 * The docked browser is repositioned over the stage body. A hidden dock keeps the
 * exact same box so the canvas size (and therefore the streamed frame size) never
 * changes while the user works in the document layer.
 */
export function centerStageDockStyle(rect: StageRect | null, visible: boolean): CenterStageDockStyle {
  const safe = rect ?? { top: 0, left: 0, width: 0, height: 0 };
  return {
    position: 'fixed',
    top: Math.max(0, Math.round(safe.top)),
    left: Math.max(0, Math.round(safe.left)),
    width: Math.max(0, Math.round(safe.width)),
    height: Math.max(0, Math.round(safe.height)),
    visibility: visible ? 'visible' : 'hidden',
    pointerEvents: visible ? 'auto' : 'none',
    opacity: visible ? 1 : 0,
  };
}

export const MAX_SPLIT_TABS = 4;

/** Split monitoring keeps only tabs that are still open, and falls back to the first two. */
export function resolveSplitTabs(
  current: readonly string[],
  active: readonly string[],
  max: number = MAX_SPLIT_TABS,
): string[] {
  const activeSet = new Set(active);
  const kept = current.filter((id) => activeSet.has(id));
  const next = kept.length ? kept : active.slice(0, Math.min(2, max));
  return next.slice(0, Math.max(1, max));
}

/**
 * The page the user is looking at must never vanish from the grid, even when it is not among the
 * first tabs: the last cell is replaced instead of dropping the focused page.
 */
export function splitTabsWithFocus(
  active: readonly string[],
  focused: string | null | undefined,
  max: number = MAX_SPLIT_TABS,
): string[] {
  const limit = Math.max(1, max);
  const ids = active.slice(0, limit);
  const focus = (focused ?? '').trim();
  if (!focus || !active.includes(focus) || ids.includes(focus)) return ids;
  return [...ids.slice(0, limit - 1), focus];
}

export function toggleSplitTab(
  current: readonly string[],
  id: string,
  active: readonly string[],
  max: number = MAX_SPLIT_TABS,
): string[] {
  if (current.includes(id)) return current.filter((value) => value !== id);
  const activeSet = new Set(active);
  const next = [...current, id].filter((value) => activeSet.has(value));
  return next.slice(Math.max(0, next.length - Math.max(1, max)));
}

export interface CenterStagePreference {
  mode: CenterStageMode;
  layout: CenterStageLayout;
  /** Set-of-Mark annotated screenshots for the Agent. */
  som: boolean;
  customSites: WebAiSite[];
}

export function defaultCenterStagePreference(): CenterStagePreference {
  return { mode: 'browser', layout: 'focus', som: true, customSites: [] };
}

export function normalizeCustomWebAiSite(input: { label?: string; url?: string }): WebAiSite | null {
  const raw = (input.url ?? '').trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (!host || !host.includes('.')) return null;
  const label = (input.label ?? '').trim().slice(0, 40) || host;
  return { id: `custom:${host}`, label, url: parsed.toString(), hosts: [host], hint: parsed.toString() };
}

export function mergeCustomWebAiSites(existing: readonly WebAiSite[], site: WebAiSite): WebAiSite[] {
  return [...existing.filter((item) => item.id !== site.id), site].slice(-8);
}

export function parseCenterStagePreference(raw: string | null | undefined): CenterStagePreference {
  const fallback = defaultCenterStagePreference();
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    const saved = parsed as Record<string, unknown>;
    const customSites = Array.isArray(saved.customSites)
      ? saved.customSites
          .map((entry) =>
            entry && typeof entry === 'object'
              ? normalizeCustomWebAiSite({
                  label:
                    typeof (entry as { label?: unknown }).label === 'string'
                      ? (entry as { label: string }).label
                      : undefined,
                  url:
                    typeof (entry as { url?: unknown }).url === 'string'
                      ? (entry as { url: string }).url
                      : undefined,
                })
              : null,
          )
          .filter((site): site is WebAiSite => site !== null)
          .slice(0, 8)
      : [];
    return {
      mode: saved.mode === 'document' ? 'document' : 'browser',
      layout: saved.layout === 'split' ? 'split' : 'focus',
      som: saved.som !== false,
      customSites,
    };
  } catch {
    return fallback;
  }
}

/** Machine reasons the backend sends, translated so the banner never shows a raw token. */
const ATTENTION_REASON_TEXT: Readonly<Record<string, string>> = {
  human_attention_required: '需要人工验证（登录 / 人机校验）',
  send_confirmation_required: '高风险发送待人工确认',
  captcha: '遇到人机校验（CAPTCHA）',
  captcha_required: '遇到人机校验（CAPTCHA）',
  login_required: '需要登录账号',
  two_factor_required: '需要两步验证',
  cloudflare: '遇到 Cloudflare 安全校验',
};

export interface SendConfirmationState {
  confirmationId: string;
  site: string;
  action: string;
  summary: string;
  promptPreview: string;
  requestedAt: string;
}

export function extractSendConfirmation(attention: unknown): SendConfirmationState | null {
  if (!attention || typeof attention !== 'object') return null;
  const raw = attention as Record<string, unknown>;
  if (raw.reason !== 'send_confirmation_required') return null;
  const confirmationId = typeof raw.confirmation_id === 'string' ? raw.confirmation_id.trim() : '';
  if (!confirmationId) return null;
  return {
    confirmationId,
    site: typeof raw.site === 'string' ? raw.site : 'web-ai',
    action: typeof raw.action === 'string' ? raw.action : 'click',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    promptPreview: typeof raw.prompt_preview === 'string' ? raw.prompt_preview : '',
    requestedAt: typeof raw.requested_at === 'string' ? raw.requested_at : '',
  };
}

export function formatProfileBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Attention banner text. Human verification is never bypassed, only surfaced. */
export function describeAttention(reason: string | null | undefined): string {
  const trimmed = (reason ?? '').trim();
  if (!trimmed) return '需要人工验证（登录 / 人机校验），请在舞台内完成';
  const known = ATTENTION_REASON_TEXT[trimmed.toLowerCase()];
  if (known) return `${known}，请在舞台内完成`;
  return `需要人工验证：${trimmed.slice(0, 160)}`;
}
