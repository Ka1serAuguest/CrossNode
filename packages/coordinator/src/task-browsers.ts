import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { CrossnodeError, toolSchemas, type Grant } from '../../contracts/src/index.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import type { Host } from '../../p0-host/src/host.ts';
import {
  isNativeComAttachment,
  nativeBridgePort,
  nativeCdpPort,
  type NativeAttachment,
  type NativeBridgeMode,
} from './browser-embedded.ts';
import type { Browsers } from './browsers.ts';
import type { Services } from './services.ts';
import type { BrowserTaskTarget } from './task-browser-contracts.ts';
import {
  ensureWebAiRecipeTable,
  hubProfileId,
  hubProfileRecord,
  inspectWebAiHubProfile,
  listWebAiRecipes,
  matchWebAiSiteKey,
  upsertWebAiRecipe,
  webAiRecipe,
} from './browser-web-ai-hub.ts';
import {
  NATIVE_WEB_PROFILE,
  PUBLIC_WEB_SERVICE_ID,
  WEB_AI_HUB_PROFILE,
  type WebAiHubSiteKey,
} from '../../contracts/src/browser-target.ts';
import { permissionCanUseNodeCommand } from '../../contracts/src/permissions.ts';
import { findOwnedLocalPreview } from './local-preview-owner.ts';
import { ProjectFilePreviews } from './project-file-preview.ts';
import { previewProjectFile } from './file-preview-read.ts';
import { BrowserOpenTiming } from './browser-open-timing.ts';
import { publicBrowserTarget } from './browser-network.ts';
import {
  classifyBrowserFailure,
  localPlatformNodeLabel,
  sanitizeBrowserDisplayUrl,
  sanitizePublicLinkUrl,
  sanitizePublicOriginUrl,
  urlPortNumber,
  type BrowserPopupNotice,
  type BrowserPreviewKind,
  type BrowserPreviewProvenance,
  type BrowserPreviewUnavailableReason,
  type NewWindowRequest,
  type RecentBrowserPreview,
} from './browser-diagnostics.ts';
export type { BrowserPreviewProvenance, RecentBrowserPreview };
type PreviewProof = NonNullable<Awaited<ReturnType<typeof findOwnedLocalPreview>>>;
type LocalPreview = { origin: string; authorization: 'owner' | 'project_command' | 'project_file'; file_url?: string; operation_id?: string; profile_id?: string; proof?: PreviewProof };
export interface TerminalPreviewOrigin {
  kind: 'terminal_local' | 'terminal_remote';
  node_id: string;
  node_label: string;
  terminal_id: string;
  terminal_name?: string;
  original_origin: string;
  original_port: number;
  forwarded: boolean;
}
export interface TaskBrowserEnvironmentResolvers {
  terminalStatus?: (
    scope: { project_id: string; target: BrowserTaskTarget },
    terminalId: string,
  ) => { alive: boolean; name?: string; node_id: string; node_label?: string; node_connected?: boolean } | null;
  nodeStatus?: (nodeId: string) => { name: string; connected: boolean } | null;
  hasActiveForward?: (projectId: string, browserId: string) => boolean;
  retainForwardForChild?: (
    projectId: string,
    parentBrowserId: string,
    childBrowserId: string,
    scope?: { target?: BrowserTaskTarget; terminalId?: string },
  ) => boolean;
  releaseBrowserForward?: (projectId: string, browserId: string) => Promise<void> | void;
}
function isFileUrl(value: string | undefined) {
  if (!value) return false;
  try { return new URL(value).protocol === 'file:'; } catch { return false; }
}
function localPreviewUrl(value: string | undefined): URL | null {
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
  if (url.hostname === '[::]') url.hostname = '[::1]';
  return url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname) ? url : null;
}
function fail(code: string, message: string): never {
  const error = new CrossnodeError(code, message);
  markRequestRejected(error);
  throw error;
}

/** Task ownership is resolved from trusted execution records, never an Agent-supplied task ID. */
export class TaskBrowsers {
  private opening = new Map<string, Promise<unknown>>();
  private closing = new Map<string, Promise<{closed:boolean}>>();
  private localProofs = new Map<string, PreviewProof>();
  private tabHosts = new Map<string, { host: Host; target: BrowserTaskTarget }>();
  private recentPopups = new Map<string, { at: number; notice: BrowserPopupNotice }>();
  private autoPopupNotifiedAt = new Map<string, number>();
  private replenishTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private filePreviews = new ProjectFilePreviews();
  readonly protectedLoopbackPorts = new Set<number>();
  isControlPort: (port: number) => boolean = () => false;
  resolvers: TaskBrowserEnvironmentResolvers = {};
  readonly db: DatabaseSync;
  readonly browsers: Browsers;
  readonly services: Services;
  constructor(db: DatabaseSync, browsers: Browsers, services: Services) {
    this.db = db;
    this.browsers = browsers;
    this.services = services;
    db.exec(`CREATE TABLE IF NOT EXISTS task_browser_settings(
      project_id TEXT NOT NULL,kind TEXT NOT NULL,target_id TEXT NOT NULL,enabled INTEGER NOT NULL,
      service_ids_json TEXT NOT NULL,PRIMARY KEY(project_id,kind,target_id));
      CREATE TABLE IF NOT EXISTS task_browser_tabs(
      browser_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,kind TEXT NOT NULL,target_id TEXT NOT NULL,
      service_id TEXT NOT NULL,request_hash TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS task_browser_target ON task_browser_tabs(project_id,kind,target_id);`);
    if (
      !db
        .prepare('PRAGMA table_info(task_browser_settings)')
        .all()
        .some((row) => row.name === 'web_enabled')
    )
      db.exec(
        'ALTER TABLE task_browser_settings ADD COLUMN web_enabled INTEGER NOT NULL DEFAULT 1',
      );
    const columns = new Set(db.prepare('PRAGMA table_info(task_browser_tabs)').all().map(row => row.name));
    for (const column of ['local_origin', 'local_operation_id', 'local_profile_id', 'local_file_url'])
      if (!columns.has(column)) db.exec('ALTER TABLE task_browser_tabs ADD COLUMN ' + column + ' TEXT');
    if (!columns.has('local_owner_authorized'))
      db.exec('ALTER TABLE task_browser_tabs ADD COLUMN local_owner_authorized INTEGER NOT NULL DEFAULT 0');
    for (const column of [
      'preview_kind',
      'preview_node_id',
      'preview_node_label',
      'preview_terminal_id',
      'preview_terminal_name',
      'preview_original_origin',
    ])
      if (!columns.has(column)) db.exec('ALTER TABLE task_browser_tabs ADD COLUMN ' + column + ' TEXT');
    if (!columns.has('preview_original_port'))
      db.exec('ALTER TABLE task_browser_tabs ADD COLUMN preview_original_port INTEGER');
    if (!columns.has('preview_forwarded'))
      db.exec('ALTER TABLE task_browser_tabs ADD COLUMN preview_forwarded INTEGER NOT NULL DEFAULT 0');
    for (const column of ['profile_id', 'owner_session_id'])
      if (!columns.has(column)) db.exec('ALTER TABLE task_browser_tabs ADD COLUMN ' + column + ' TEXT');
    if (
      !db
        .prepare('PRAGMA table_info(task_browser_settings)')
        .all()
        .some((row) => row.name === 'default_profile_id')
    )
      db.exec('ALTER TABLE task_browser_settings ADD COLUMN default_profile_id TEXT');
    if (
      !db
        .prepare('PRAGMA table_info(task_browser_settings)')
        .all()
        .some((row) => row.name === 'som_annotate_default')
    )
      db.exec('ALTER TABLE task_browser_settings ADD COLUMN som_annotate_default INTEGER NOT NULL DEFAULT 0');
    if (!db.prepare('PRAGMA table_info(task_browser_settings)').all().some(row => row.name === 'app_mode'))
      db.exec('ALTER TABLE task_browser_settings ADD COLUMN app_mode INTEGER NOT NULL DEFAULT 1');
    ensureWebAiRecipeTable(db);
    // A profile handoff replaces the physical page while keeping the logical tab.
    this.browsers.onTabClosed = id => this.tabHosts.delete(id);
    this.browsers.onNewWindow = (parentBrowserId, request) =>
      this.handleNewWindow(parentBrowserId, request);
  }
  notifyForwardClosed(projectId: string, browserId: string) {
    this.browsers.markForwardDisconnected(projectId, browserId);
  }
  private assertLocalTarget(url: URL) {
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (this.protectedLoopbackPorts.has(port) || this.isControlPort(port))
      fail('SCOPE_DENIED', 'Crossnode control endpoints are not project preview pages. Start a separate project development server.');
  }
  isPublicNavigationScope(host:Pick<Host,'config'>,browserId:string):boolean {
    if(!this.browsers.isPublicNavigationScope(host,browserId))return false;
    const row=this.db.prepare(`SELECT project_id,service_id,local_origin,local_operation_id,local_profile_id,
      local_file_url,local_owner_authorized FROM task_browser_tabs WHERE browser_id=?`).get(browserId);
    return !row||row.project_id===host.config.workspace.id&&row.service_id===''&&
      row.local_origin===null&&row.local_operation_id===null&&row.local_profile_id===null&&row.local_file_url===null&&
      row.local_owner_authorized===0;
  }
  /** A tab created for Crossnode's own read-only project-file preview (browser_open with a
   * project file:/// URL). Its static server only serves project files, so an uncertain
   * navigation there fences that tab, not the project's file writes and commands. Dev
   * servers on loopback (registered services, command listeners, owner previews) are not
   * included: a request to them can change local state. */
  isProjectFilePreviewScope(host:Pick<Host,'config'>,browserId:string):boolean {
    const tab=this.db.prepare(`SELECT project_id,service_id,local_origin,local_operation_id,local_profile_id,
      local_file_url,local_owner_authorized FROM task_browser_tabs WHERE browser_id=?`).get(browserId);
    const browser=this.db.prepare('SELECT project_id,origin,navigation_mode FROM browser_instances WHERE id=?').get(browserId);
    return !!tab&&!!browser&&tab.project_id===host.config.workspace.id&&browser.project_id===host.config.workspace.id&&
      browser.navigation_mode==='service'&&tab.service_id===''&&typeof tab.local_file_url==='string'&&tab.local_file_url!==''&&
      typeof tab.local_origin==='string'&&tab.local_origin===browser.origin&&
      tab.local_operation_id===null&&tab.local_profile_id===null&&tab.local_owner_authorized===0;
  }
  private matchingService(host: Host, url: URL) {
    return this.services.list(host).filter(service => new URL(service.url).origin === url.origin && service.operation?.status === 'running');
  }
  assertTarget(host: Host, target: BrowserTaskTarget) {
    if (target.kind !== 'conversation') fail('NOT_FOUND', 'Fixed team conversations are no longer available.');
    const row = this.db
      .prepare('SELECT deleted_at FROM conversations WHERE id=? AND project_id=?')
      .get(target.id, host.config.workspace.id);
    if (!row) fail('NOT_FOUND', 'Conversation does not belong to this project.');
    if (row.deleted_at) fail('CONVERSATION_DELETED', 'This conversation has been deleted.');
  }
  targetForGrant(host: Host, grant: Grant): BrowserTaskTarget | null {
    const ordinary = this.db
      .prepare(
        `SELECT c.id FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
      WHERE t.id=? AND c.project_id=? AND c.deleted_at IS NULL`,
      )
      .get(grant.session_id, host.config.workspace.id);
    if (ordinary) {
      const target={kind:'conversation' as const,id:String(ordinary.id)};
      this.assertTarget(host,target);
      return target;
    }
    const swarmTables = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('swarm_member_sessions','swarms')",
      )
      .get() as { n?: number } | undefined;
    if (Number(swarmTables?.n ?? 0) === 2) {
      const swarmRow = this.db
        .prepare(
          `SELECT sw.host_conversation_id AS id
           FROM swarm_member_sessions sms
           JOIN swarms sw ON sw.id = sms.swarm_id
           JOIN conversations c ON c.id = sw.host_conversation_id
           WHERE sms.session_id = ? AND sw.project_id = ? AND c.project_id = ? AND c.deleted_at IS NULL
           ORDER BY sms.rowid DESC LIMIT 1`,
        )
        .get(grant.session_id, host.config.workspace.id, host.config.workspace.id);
      if (swarmRow?.id) {
        const target = { kind: 'conversation' as const, id: String(swarmRow.id) };
        this.assertTarget(host, target);
        return target;
      }
    }
    return null;
  }
  private settings(host: Host, target: BrowserTaskTarget) {
    const row = this.db
      .prepare('SELECT * FROM task_browser_settings WHERE project_id=? AND kind=? AND target_id=?')
      .get(host.config.workspace.id, target.kind, target.id);
    return row
      ? {
          enabled: Boolean(row.enabled),
          ids: JSON.parse(String(row.service_ids_json)) as string[],
          webEnabled: Boolean(row.web_enabled),
          appMode: Boolean(row.app_mode),
          somAnnotateDefault: Boolean(row.som_annotate_default),
        }
      : null;
  }
  private filePreviewScopeKey(host: Pick<Host, 'config'>, target: BrowserTaskTarget) {
    const checkoutId = this.targetCheckoutId(target);
    return checkoutId !== 'primary'
      ? `${host.config.workspace.id}\0${target.kind}\0${target.id}\0${checkoutId}`
      : `${host.config.workspace.id}\0${target.kind}\0${target.id}`;
  }
  private targetCheckoutId(target: BrowserTaskTarget): string {
    if (target.kind !== 'conversation') return 'primary';
    try {
      const row = this.db
        .prepare('SELECT checkout_id FROM conversations WHERE id=?')
        .get(target.id);
      return row?.checkout_id ? String(row.checkout_id) : 'primary';
    } catch {
      return 'primary';
    }
  }
  private async previewHostForTarget(host: Host, target: BrowserTaskTarget): Promise<Pick<Host, 'files' | 'config'>> {
    const checkoutId = this.targetCheckoutId(target);
    if (checkoutId === 'primary') return host;
    const ctx = await host.checkouts.resolveContext(undefined, checkoutId);
    return { config: host.config, files: ctx.files };
  }
  private hasActiveProjectFileTab(host: Host, target: BrowserTaskTarget): boolean {
    const rows = this.db
      .prepare(
        'SELECT browser_id FROM task_browser_tabs WHERE project_id=? AND kind=? AND target_id=? AND local_file_url IS NOT NULL',
      )
      .all(host.config.workspace.id, target.kind, target.id);
    return rows.some((row) => {
      const id = String(row.browser_id);
      return this.browsers.live.has(id) || this.opening.has(id);
    });
  }
  private filePreviewOpenAuthorize(host: Host, target: BrowserTaskTarget) {
    return () => {
      this.assertTarget(host, target);
      if (host.closed || this.settings(host, target)?.enabled === false)
        fail('SCOPE_DENIED', 'Local file preview is disabled for this task.');
    };
  }
  private filePreviewRequestAuthorize(host: Host, target: BrowserTaskTarget) {
    return () => {
      this.assertTarget(host, target);
      if (host.closed || this.settings(host, target)?.enabled === false)
        fail('SCOPE_DENIED', 'Local file preview is disabled for this task.');
      if (!this.hasActiveProjectFileTab(host, target))
        fail('SCOPE_DENIED', 'No active project file preview tab exists for this task.');
    };
  }
  private cancelReplenish(scopeKey?: string) {
    if (scopeKey) {
      const timer = this.replenishTimers.get(scopeKey);
      if (timer) {
        clearTimeout(timer);
        this.replenishTimers.delete(scopeKey);
      }
      return;
    }
    for (const timer of this.replenishTimers.values()) clearTimeout(timer);
    this.replenishTimers.clear();
  }
  private cancelProjectReplenish(projectId: string) {
    const prefix = projectId + '\0';
    for (const [key, timer] of this.replenishTimers) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.replenishTimers.delete(key);
      }
    }
  }
  private scheduleReplenish(host: Host, target: BrowserTaskTarget, width: number, height: number) {
    if (!this.browsers.prewarmEnabled() || host.closed) return;
    const scopeKey = this.filePreviewScopeKey(host, target);
    this.cancelReplenish(scopeKey);
    const timer = setTimeout(() => {
      this.replenishTimers.delete(scopeKey);
      if (host.closed) return;
      void this.prewarm(host, target, { width, height }).catch(() => {});
    }, 1000);
    timer.unref();
    this.replenishTimers.set(scopeKey, timer);
  }
  private matchingActiveProjectFileTab(
    host: Host,
    target: BrowserTaskTarget,
    fileUrl: string,
    relativePath: string,
  ): ReturnType<TaskBrowsers['tab']> | null {
    const caseless = /^[A-Za-z]:[\\/]/.test(host.files.root);
    const normRel = (value: string) => {
      const clean = value.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
      return caseless ? clean.toLowerCase() : clean;
    };
    const expectedRel = normRel(relativePath);
    const tabs = this.list(host, target).tabs;
    for (const tab of tabs) {
      if (!tab.active) continue;
      if (tab.local_preview?.authorization !== 'project_file' || !tab.local_preview.file_url) continue;
      const currentRaw = tab.state?.url || tab.state?.display_url || tab.url || '';
      if (!currentRaw) {
        if (tab.local_preview.file_url === fileUrl) return tab;
        continue;
      }
      let currentUrl: URL;
      try {
        currentUrl = new URL(currentRaw);
      } catch {
        continue;
      }
      if (currentUrl.protocol === 'file:') {
        if (caseless ? currentUrl.href.toLowerCase() === fileUrl.toLowerCase() : currentUrl.href === fileUrl) {
          return tab;
        }
        continue;
      }
      if (!tab.local_preview.origin || currentUrl.origin !== tab.local_preview.origin) continue;
      let decoded: string;
      try {
        decoded = decodeURIComponent(currentUrl.pathname.slice(1));
      } catch {
        continue;
      }
      if (!decoded || decoded.endsWith('/')) decoded += 'index.html';
      if (normRel(decoded) === expectedRel) return tab;
    }
    return null;
  }
  list(host: Host, target: BrowserTaskTarget) {
    this.assertTarget(host, target);
    const settings = this.settings(host, target);
    const services = this.services.list(host).map((s) => ({
      id: s.id,
      label: s.id,
      url: s.url,
      status: s.operation?.status ?? 'stopped',
    }));
    const rows = this.db
      .prepare(
        `SELECT t.browser_id FROM task_browser_tabs t LEFT JOIN browser_instances b ON b.id=t.browser_id
      WHERE t.project_id=? AND t.kind=? AND t.target_id=?
      ORDER BY CASE WHEN b.status IN ('running','creating') THEN 0 ELSE 1 END,t.created_at DESC LIMIT 100`,
      )
      .all(host.config.workspace.id, target.kind, target.id);
    const tabs = rows.map((row) => this.tab(host, target, String(row.browser_id)));
    const recent_previews = this.buildRecentPreviews(host, target, tabs, services);
    return {
      tabs,
      recent_previews,
      services,
      app_mode: settings?.appMode ?? true,
      auto_open: settings?.enabled ?? true,
      service_ids: settings?.ids ?? services.map((s) => s.id),
      web_enabled: settings?.webEnabled ?? true,
      ...({ som_annotate_default: settings?.somAnnotateDefault ?? false } as { som_annotate_default?: boolean }),
      capabilities: {
        open_file: true,
        prewarm: this.browsers.prewarmEnabled(),
      } as { open_file: boolean; prewarm: boolean } | undefined,
    };
  }
  private buildRecentPreviews(
    host: Host,
    target: BrowserTaskTarget,
    tabs: Array<ReturnType<TaskBrowsers['tab']>>,
    services: Array<{ id: string; label: string; url: string; status: string }>,
  ): RecentBrowserPreview[] {
    const activeByKey = new Map<string, string>();
    const makeKey = (tab: ReturnType<TaskBrowsers['tab']>, sanitizedUrl: string) => {
      if (tab.local_preview?.authorization === 'project_file' && tab.local_preview.file_url) {
        return JSON.stringify(['project_file', tab.local_preview.file_url]);
      }
      if (tab.preview) {
        return JSON.stringify([
          tab.preview.kind,
          tab.preview.node_id,
          tab.preview.terminal_id ?? '',
          tab.preview.service_id ?? '',
          tab.preview.original_origin,
          sanitizedUrl,
        ]);
      }
      return JSON.stringify([tab.source, tab.service_id, sanitizedUrl]);
    };
    const isProjectFileOnOriginalDoc = (tab: ReturnType<TaskBrowsers['tab']>, sanitizedUrl: string) => {
      if (tab.local_preview?.authorization !== 'project_file' || !tab.local_preview.file_url) return true;
      try {
        const current = new URL(sanitizedUrl);
        if (tab.local_preview.origin && current.origin !== tab.local_preview.origin) return false;
        let decoded = decodeURIComponent(current.pathname.slice(1));
        if (!decoded || decoded.endsWith('/')) decoded += 'index.html';
        const filePath = decodeURIComponent(new URL(tab.local_preview.file_url).pathname).replace(/^\/(?=[A-Za-z]:\/)/, '');
        const caseless = /^[A-Za-z]:\//.test(filePath);
        const suffix = '/' + decoded.replaceAll('\\', '/').replace(/^\/+/, '');
        return caseless
          ? filePath.toLowerCase().endsWith(suffix.toLowerCase())
          : filePath.endsWith(suffix);
      } catch {
        return false;
      }
    };
    const sanitizedFor = (tab: ReturnType<TaskBrowsers['tab']>) => {
      const raw = tab.active
        ? (tab.state?.display_url ?? tab.url)
        : tab.url;
      return sanitizeBrowserDisplayUrl(raw) ?? '';
    };
    for (const tab of tabs) {
      if (!tab.active) continue;
      const clean = sanitizedFor(tab);
      if (!clean) continue;
      if (!isProjectFileOnOriginalDoc(tab, clean)) continue;
      const key = makeKey(tab, clean);
      if (!activeByKey.has(key)) activeByKey.set(key, tab.browser_id);
    }
    const seen = new Set<string>();
    const results: RecentBrowserPreview[] = [];
    for (const tab of tabs) {
      if (tab.status === 'creating') continue;
      const clean = sanitizedFor(tab);
      if (!clean) continue;
      const key = makeKey(tab, clean);
      if (seen.has(key)) continue;
      seen.add(key);

      const activeId = activeByKey.get(key) ?? null;
      let action: RecentBrowserPreview['action'] = activeId ? 'focus_active' : 'unavailable';
      let unavailable_reason: BrowserPreviewUnavailableReason | undefined;

      if (!activeId) {
        const redactedLaunch = clean.includes('/launch/[redacted]');
        if (redactedLaunch) {
          action = 'unavailable';
          unavailable_reason = 'redacted_url';
        } else if (tab.preview?.kind === 'terminal_remote' || tab.preview?.kind === 'terminal_local') {
          const termId = tab.preview.terminal_id;
          if (!termId) {
            action = 'unavailable';
            unavailable_reason = 'missing_source';
          } else {
            const termState = this.resolvers.terminalStatus?.(
              { project_id: host.config.workspace.id, target },
              termId,
            );
            const nodeState =
              tab.preview.node_id !== 'local'
                ? this.resolvers.nodeStatus?.(tab.preview.node_id)
                : { name: localPlatformNodeLabel(), connected: true };
            if (tab.preview.node_id !== 'local' && nodeState && !nodeState.connected) {
              action = 'unavailable';
              unavailable_reason = 'node_disconnected';
            } else if (termState && !termState.alive) {
              action = 'unavailable';
              unavailable_reason = 'terminal_closed';
            } else if (!termState && this.resolvers.terminalStatus) {
              action = 'unavailable';
              unavailable_reason = 'terminal_closed';
            } else {
              action = 'reopen_terminal';
            }
          }
        } else if (tab.source === 'service' && tab.service_id) {
          const service = services.find((item) => item.id === tab.service_id);
          if (service?.status === 'running') {
            action = 'reopen_service';
          } else {
            action = 'unavailable';
            unavailable_reason = 'service_stopped';
          }
        } else if (tab.preview?.kind === 'project_file' || tab.local_preview?.authorization === 'project_file') {
          action = tab.local_preview?.file_url ? 'reopen_file' : 'unavailable';
          if (action === 'unavailable') unavailable_reason = 'missing_source';
        } else if (tab.preview?.kind === 'project_local') {
          action = 'reopen_local';
        } else if (localPreviewUrl(clean)) {
          // Historical loopback record without saved source provenance (e.g. a legacy forwarded terminal tab):
          // never guess the machine or connect to a recycled ephemeral port.
          action = 'unavailable';
          unavailable_reason = 'missing_source';
        } else if (tab.source === 'web') {
          action = 'reopen_web';
        } else {
          action = 'unavailable';
          unavailable_reason = 'missing_source';
        }
      }

      results.push({
        key,
        browser_id: tab.browser_id,
        active_browser_id: activeId,
        url: clean,
        ...(tab.local_preview?.file_url ? { file_url: tab.local_preview.file_url } : {}),
        title: tab.title,
        source: tab.source,
        ...(tab.preview ? { preview: tab.preview } : {}),
        action,
        ...(unavailable_reason ? { unavailable_reason } : {}),
        updated_at: tab.created_at,
      });
      if (results.length >= 12) break;
    }
    return results;
  }
  configure(
    host: Host,
    target: BrowserTaskTarget,
    enabled: boolean,
    ids: string[],
    webEnabled?: boolean,
    somAnnotateDefault?: boolean,
    appMode?: boolean,
  ) {
    this.assertTarget(host, target);
    for (const id of ids) this.services.get(host, id);
    const existing = this.settings(host, target);
    this.db
      .prepare(
        `INSERT INTO task_browser_settings(project_id,kind,target_id,enabled,service_ids_json,web_enabled,som_annotate_default,app_mode) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(project_id,kind,target_id)
      DO UPDATE SET enabled=excluded.enabled,service_ids_json=excluded.service_ids_json,web_enabled=excluded.web_enabled,som_annotate_default=excluded.som_annotate_default,app_mode=excluded.app_mode`,
      )
      .run(
        host.config.workspace.id,
        target.kind,
        target.id,
        Number(enabled),
        JSON.stringify([...new Set(ids)]),
        Number(webEnabled ?? existing?.webEnabled ?? true),
        Number(somAnnotateDefault ?? existing?.somAnnotateDefault ?? false),
        Number(appMode ?? existing?.appMode ?? true),
      );
    if (!enabled) {
      this.cancelReplenish(this.filePreviewScopeKey(host, target));
      void this.browsers.discardStandbyForTarget(host.config.workspace.id, target);
    }
    return this.list(host, target);
  }
  appMode(host: Host, target: BrowserTaskTarget) {
    return this.settings(host, target)?.appMode ?? true;
  }
  listWebAiRecipes(host: Host, target: BrowserTaskTarget) {
    this.assertTarget(host, target);
    return {
      recipes: listWebAiRecipes(this.db, host.config.workspace.id, host.files?.root),
    };
  }
  upsertWebAiRecipe(
    host: Host,
    target: BrowserTaskTarget,
    input: {
      site: WebAiHubSiteKey;
      url?: string;
      editor?: string;
      send?: string;
      stop?: string;
      response?: string;
      upload?: string;
      send_confirmation_required?: boolean;
      reset?: boolean;
    },
  ) {
    this.assertTarget(host, target);
    return {
      recipes: upsertWebAiRecipe(this.db, host.config.workspace.id, input, host.files?.root),
    };
  }
  webAiProfileStatus(host: Host, target: BrowserTaskTarget) {
    this.assertTarget(host, target);
    const record = hubProfileRecord(this.browsers.profiles, host.config.workspace.id);
    let activeTabCount = 0;
    if (record) {
      const rows = this.db
        .prepare('SELECT browser_id FROM task_browser_tabs WHERE project_id=? AND profile_id=?')
        .all(host.config.workspace.id, record.id) as Array<{ browser_id?: string }>;
      activeTabCount = rows.filter((row) => typeof row.browser_id === 'string' && this.browsers.live.has(row.browser_id)).length;
    }
    return inspectWebAiHubProfile(this.browsers.profiles, host.config.workspace.id, activeTabCount);
  }
  async resetWebAiProfile(host: Host, target: BrowserTaskTarget) {
    this.assertTarget(host, target);
    const record = hubProfileRecord(this.browsers.profiles, host.config.workspace.id);
    if (!record) {
      return {
        reset: true,
        archived_profile_id: null as string | null,
        closed_tab_ids: [] as string[],
        profile: this.webAiProfileStatus(host, target),
      };
    }
    // Archive synchronously before any await so concurrent web-ai-hub opens allocate a fresh profile
    // and never mount onto the retiring user_data_dir while tabs/context are closing.
    this.browsers.profiles.archive(record.id);
    const rows = this.db
      .prepare('SELECT browser_id, kind, target_id FROM task_browser_tabs WHERE project_id=? AND profile_id=?')
      .all(host.config.workspace.id, record.id) as Array<{
      browser_id: string;
      kind: BrowserTaskTarget['kind'];
      target_id: string;
    }>;
    const closedTabIds: string[] = [];
    for (const row of rows) {
      if (!this.browsers.live.has(row.browser_id)) continue;
      try {
        await this.close(host, { kind: row.kind, id: String(row.target_id) }, String(row.browser_id));
        closedTabIds.push(String(row.browser_id));
      } catch {
        try {
          await this.browsers.close(host, String(row.browser_id));
          closedTabIds.push(String(row.browser_id));
        } catch {
          // Best-effort close before profile shutdown.
        }
      }
    }
    if (typeof this.browsers.closeProfile === 'function') {
      await this.browsers.closeProfile(record.id).catch(() => {});
    }
    await this.browsers.embedded?.forget(record.id);
    await rm(record.user_data_dir, { recursive: true, force: true }).catch(() => {});
    return {
      reset: true,
      archived_profile_id: record.id,
      closed_tab_ids: closedTabIds,
      profile: this.webAiProfileStatus(host, target),
    };
  }
  confirmSend(
    host: Host,
    target: BrowserTaskTarget,
    browserId: string,
    confirmationId: string,
    decision: 'approve' | 'reject',
  ) {
    this.tab(host, target, browserId);
    return this.browsers.resolveSendConfirmation(host, browserId, confirmationId, decision);
  }
  tab(host: Host, target: BrowserTaskTarget, browserId: string) {
    this.assertTarget(host, target);
    const row = this.db
      .prepare(
        'SELECT * FROM task_browser_tabs WHERE browser_id=? AND project_id=? AND kind=? AND target_id=?',
      )
      .get(browserId, host.config.workspace.id, target.kind, target.id);
    if (!row) fail('SCOPE_DENIED', 'This browser is not attached to this conversation.');
    const live = this.browsers.live.has(browserId);
    const state = live ? this.browsers.liveState(host, browserId) : null;
    const history = this.db
      .prepare('SELECT status,last_url,origin,navigation_mode FROM browser_instances WHERE id=?')
      .get(browserId);
    const active = live && history?.status === 'running';
    let preview: BrowserPreviewProvenance | undefined;
    if (typeof row.preview_kind === 'string' && row.preview_kind) {
      const kind = row.preview_kind as BrowserPreviewKind;
      const nodeId = typeof row.preview_node_id === 'string' && row.preview_node_id ? row.preview_node_id : 'local';
      const liveNode = nodeId !== 'local' ? this.resolvers.nodeStatus?.(nodeId) : null;
      const nodeLabel = liveNode?.name || (typeof row.preview_node_label === 'string' && row.preview_node_label ? row.preview_node_label : localPlatformNodeLabel());
      const forwarded = Boolean(row.preview_forwarded);
      const forwardDisconnected =
        forwarded &&
        (Boolean(state?.forward_disconnected) ||
          (active && this.resolvers.hasActiveForward !== undefined && !this.resolvers.hasActiveForward(host.config.workspace.id, browserId)));
      preview = {
        kind,
        node_id: nodeId,
        node_label: nodeLabel,
        original_port: Number(row.preview_original_port || 0),
        original_origin: String(row.preview_original_origin ?? ''),
        forwarded,
        ...(row.preview_terminal_id ? { terminal_id: String(row.preview_terminal_id) } : {}),
        ...(row.preview_terminal_name ? { terminal_name: String(row.preview_terminal_name) } : {}),
        ...(row.service_id ? { service_id: String(row.service_id) } : {}),
        ...(forwarded ? { forward_status: forwardDisconnected ? 'disconnected' : 'active' } : {}),
      };
    } else if (row.local_file_url) {
      preview = {
        kind: 'project_file',
        node_id: 'local',
        node_label: localPlatformNodeLabel(),
        original_port: 0,
        original_origin: String(row.local_origin ?? ''),
        forwarded: false,
      };
    } else if (row.service_id) {
      const originStr = String(history?.origin ?? '');
      try {
        const parsed = new URL(originStr);
        preview = {
          kind: 'service',
          node_id: 'local',
          node_label: localPlatformNodeLabel(),
          original_port: urlPortNumber(parsed),
          original_origin: parsed.origin,
          forwarded: false,
          service_id: String(row.service_id),
        };
      } catch { /* ignore */ }
    }
    const displayUrl = state?.display_url ?? state?.url ?? String(history?.last_url ?? '');
    const profileRecord = typeof row.profile_id === 'string' ? this.browsers.profiles.get(row.profile_id) : null;
    return {
      browser_id: browserId,
      service_id: String(row.service_id),
      source: row.local_origin || preview?.kind === 'terminal_local' || preview?.kind === 'terminal_remote'
        ? ('local' as const)
        : row.service_id === ''
          ? ('web' as const)
          : ('service' as const),
      ...(preview ? { preview } : {}),
      ...(row.local_origin ? { local_preview: { origin: String(row.local_origin),
        authorization: row.local_file_url ? 'project_file' as const : row.local_owner_authorized ? 'owner' as const : 'project_command' as const,
        ...(row.local_file_url ? { file_url: String(row.local_file_url) } : {}),
        ...(row.local_operation_id ? {operation_id:String(row.local_operation_id)} : {}) } } : {}),
      target,
      project_id: host.config.workspace.id,
      created_at: String(row.created_at),
      active,
      status: String(history?.status ?? (this.opening.has(browserId) ? 'creating' : 'failed')),
      cleanup_pending:this.closing.has(browserId)||this.browsers.cleanupPending(host,browserId),
      title: state?.title ?? '',
      url: displayUrl,
      profile_id: typeof row.profile_id === 'string' ? row.profile_id : null,
      profile_name: profileRecord?.name ?? null,
      persistent: Boolean(profileRecord),
      ...(state?.attention ? { attention: state.attention } : {}),
      ...(state?.upload ? { upload: state.upload } : {}),
      ...(() => {
        const resolvedRecipe = webAiRecipe(displayUrl, {
          db: this.db,
          projectId: host.config.workspace.id,
          workspaceRoot: host.files?.root,
          needsHumanAttention: Boolean(state?.attention),
        });
        return resolvedRecipe ? { recipe: resolvedRecipe, web_ai_recipe: resolvedRecipe } : {};
      })(),
      state,
    };
  }
  /** Prewarms one standby project-file preview browser scoped to this task. */
  async prewarm(
    host: Host,
    target: BrowserTaskTarget,
    p: { width?: number; height?: number } = {},
  ): Promise<{ status: 'ready' | 'reused' | 'disabled' | 'skipped' | 'limit_reached'; origin?: string }> {
    if (!this.browsers.prewarmEnabled()) return { status: 'disabled' };
    this.assertTarget(host, target);
    if (host.closed || this.settings(host, target)?.enabled === false) {
      await this.browsers.discardStandbyForTarget(host.config.workspace.id, target);
      return { status: 'disabled' };
    }
    const activeCount = this.list(host, target).tabs.filter((t) => t.active || t.status === 'creating').length;
    if (activeCount >= 8) return { status: 'limit_reached' };
    const scopeKey = this.filePreviewScopeKey(host, target);
    const standbyId = 'standby-browser-' + randomUUID().replaceAll('-', '').slice(0, 16);
    const previewHost = await this.previewHostForTarget(host, target);
    const { origin } = await this.filePreviews.ensureServer(
      previewHost,
      scopeKey,
      this.filePreviewOpenAuthorize(host, target),
      standbyId,
      this.filePreviewRequestAuthorize(host, target),
    );
    const result = await this.browsers.prewarm(host, {
      standby_id: standbyId,
      scope_key: scopeKey + '\0project_file',
      project_id: host.config.workspace.id,
      target,
      origin,
      channel: process.platform === 'darwin' ? 'chrome' : 'msedge',
      width: p.width ?? 1280,
      height: p.height ?? 800,
      onDiscard: () => this.filePreviews.close(scopeKey, standbyId),
    });
    if (result.status !== 'ready') {
      await this.filePreviews.close(scopeKey, standbyId);
    }
    return {
      status: result.status,
      ...(result.status === 'ready' || result.status === 'reused' ? { origin } : {}),
    };
  }
  /**
   * Single-RPC project file preview open: resolves canonical file identity, reuses
   * any matching active tab before checking the 4-tab quota, and opens when needed.
   */
  async openFile(
    host: Host,
    target: BrowserTaskTarget,
    p: { id: string; path: string; width?: number; height?: number; initial_snapshot?: boolean },
  ) {
    const timing = new BrowserOpenTiming();
    try {
      this.assertTarget(host, target);
      const previewHost = await this.previewHostForTarget(host, target);
      const preview = await previewProjectFile(previewHost.files, p.path);
      timing.mark('file_preview');
      const previewPayload = {
        ...preview,
        root: previewHost.files.root,
        execution_node: host.config.node_id,
      };
      if (preview.kind !== 'web') {
        return {
          status: 'non_web' as const,
          preview: previewPayload,
          timing: timing.finish(),
        };
      }
      const existing = this.matchingActiveProjectFileTab(host, target, preview.file_url, preview.path);
      if (existing) {
        timing.mark('reuse_match');
        return {
          status: 'reused' as const,
          tab: existing,
          preview: previewPayload,
          timing: timing.finish(),
        };
      }
      const tab = await this.openTimed(
        host,
        target,
        {
          id: p.id,
          url: preview.file_url,
          width: p.width,
          height: p.height,
          initial_snapshot: p.initial_snapshot,
        },
        timing,
      );
      return {
        status: 'opened' as const,
        tab,
        preview: previewPayload,
        timing: timing.finish(),
      };
    } finally {
      timing.dispose();
    }
  }
  /** Opens a task browser and reports per-stage timing (names and milliseconds only). */
  private nativeWebProfileId(projectId: string): string {
    const existing = this.browsers.profiles
      .list(projectId)
      .find((profile) => profile.scope === 'named' && profile.name === NATIVE_WEB_PROFILE);
    return (existing ?? this.browsers.profiles.createNamedProfile({ name: NATIVE_WEB_PROFILE, projectId })).id;
  }
  private resolveProfile(host: Host, p: {
    profile_id?: string;
    profile_mode?: 'project' | 'ephemeral' | 'named';
    url?: string;
    service_id?: string;
    defaultNativeWeb?: boolean;
  }) {
    const project = host.config.workspace.id;
    if (p.profile_id && p.profile_mode && p.profile_mode !== 'named')
      fail('INVALID_REQUEST', 'Use named mode with a profile id.');
    if (p.profile_mode === 'ephemeral') return null;
    if (p.profile_mode === 'project') return this.browsers.profiles.ensureProjectProfile(project).id;
    if (p.profile_id === NATIVE_WEB_PROFILE) {
      if (p.service_id && p.service_id !== PUBLIC_WEB_SERVICE_ID)
        fail('SCOPE_DENIED', 'The native-web alias is restricted to public websites.');
      return this.nativeWebProfileId(project);
    }
    if (!p.profile_id && p.profile_mode !== 'named') {
      return p.defaultNativeWeb ? this.nativeWebProfileId(project) : null;
    }
    if (!p.profile_id || p.profile_id === WEB_AI_HUB_PROFILE) {
      if ((p.service_id && p.service_id !== PUBLIC_WEB_SERVICE_ID) || !webAiRecipe(p.url ?? ''))
        fail('SCOPE_DENIED', 'The web-ai-hub alias requires a Web AI Hub site.');
      return hubProfileId(this.browsers.profiles, project);
    }
    const record = this.browsers.profiles.get(p.profile_id);
    if (!record || record.archived_at) fail('NOT_FOUND', 'Browser profile is missing or archived.');
    if (record.project_id && record.project_id !== project) fail('SCOPE_DENIED', 'Browser profile belongs to another project.');
    if (p.profile_mode === 'named' && record.scope !== 'named') fail('INVALID_REQUEST', 'Expected a named profile.');
    return record.id;
  }
  async prepareNative(host: Host, target: BrowserTaskTarget, p: {
    id: string;
    url: string;
    profile_mode?: 'named' | 'project' | 'ephemeral';
    profile_id?: string;
    mode?: NativeBridgeMode;
  }) {
    this.assertTarget(host, target);
    publicBrowserTarget(p.url);
    if (this.db.prepare('SELECT 1 FROM task_browser_tabs WHERE browser_id=?').get(p.id))
      fail('VERSION_CONFLICT', 'Browser ID already exists.');
    const profileId = this.resolveProfile(host, { ...p, defaultNativeWeb: true });
    return this.browsers.prepareNative(host, target, p.id, profileId, p.mode ?? 'native_com');
  }
  async open(
    host: Host,
    target: BrowserTaskTarget,
    p: {
      id: string;
      native?: NativeAttachment;
      createNativeCom?: boolean;
      service_id?: string;
      url?: string;
      width?: number;
      height?: number;
      initial_snapshot?: boolean;
      profile_id?: string;
      profile_mode?: 'project' | 'ephemeral' | 'named';
      owner_session_id?: string;
    },
    beforeNavigate?: () => void,
    ownerPreview = false,
    localPreview?: LocalPreview,
    terminalOrigin?: TerminalPreviewOrigin,
  ) {
    const timing = new BrowserOpenTiming();
    try {
      const tab = await this.openTimed(host, target, p, timing, beforeNavigate, ownerPreview, localPreview, terminalOrigin);
      // Browser creation freezes the report when it records `browser.open_timing`;
      // replays of an existing tab finish here with only the stages they ran.
      return { ...tab, timing: timing.finish() };
    } finally {
      timing.dispose();
    }
  }
  private async openTimed(
    host: Host,
    target: BrowserTaskTarget,
    p: {
      id: string;
      native?: NativeAttachment;
      createNativeCom?: boolean;
      service_id?: string;
      url?: string;
      width?: number;
      height?: number;
      initial_snapshot?: boolean;
      profile_id?: string;
      profile_mode?: 'project' | 'ephemeral' | 'named';
      owner_session_id?: string;
    },
    timing: BrowserOpenTiming,
    beforeNavigate?: () => void,
    ownerPreview = false,
    localPreview?: LocalPreview,
    terminalOrigin?: TerminalPreviewOrigin,
  ): Promise<ReturnType<TaskBrowsers['tab']>> {
    this.assertTarget(host, target);
    if (p.native) {
      if (isNativeComAttachment(p.native)) nativeBridgePort(p.native.native_url);
      else nativeCdpPort(p.native.cdp_url);
      publicBrowserTarget(p.url ?? '');
      if (p.service_id || localPreview || ownerPreview || terminalOrigin)
        fail('SCOPE_DENIED', 'Embedded browsers are restricted to public websites.');
    }
    if (isFileUrl(p.url) && (!p.service_id || p.service_id === PUBLIC_WEB_SERVICE_ID)) {
      const scopeKey = this.filePreviewScopeKey(host, target);
      if (host.closed || this.settings(host, target)?.enabled === false) {
        await this.browsers.discardStandbyForTarget(host.config.workspace.id, target);
        fail('SCOPE_DENIED', 'Local file preview is disabled for this task.');
      }
      const previewHost = await this.previewHostForTarget(host, target);
      const preview = await this.filePreviews.open(
        previewHost,
        p.url!,
        scopeKey,
        this.filePreviewOpenAuthorize(host, target),
        p.id,
        this.filePreviewRequestAuthorize(host, target),
      );
      timing.mark('file_server');
      try {
        const tab = await this.openTimed(host, target, {...p, url: preview.url}, timing, beforeNavigate, false,
          {origin:preview.origin, authorization:'project_file', file_url:preview.source_url});
        if (!tab.active) await this.filePreviews.close(scopeKey, p.id);
        return tab;
      } catch (error) {
        if (!this.browsers.live.has(p.id) && !this.opening.has(p.id)) await this.filePreviews.close(scopeKey, p.id);
        throw error;
      }
    }
    const localUrl = (!p.service_id || p.service_id === PUBLIC_WEB_SERVICE_ID) ? localPreviewUrl(p.url) : null;
    if (localUrl) {
      this.assertLocalTarget(localUrl);
      if (!localPreview && !ownerPreview) {
        const service = this.matchingService(host, localUrl)[0];
        if (service) p = {...p, service_id:service.id};
      }
      if (!ownerPreview && (!p.service_id || p.service_id === PUBLIC_WEB_SERVICE_ID)) {
        p = {...p,url:localUrl.href};
        localPreview ??= {origin:localUrl.origin,authorization:'owner'};
      }
    }
    const publicWeb = !p.service_id || p.service_id === PUBLIC_WEB_SERVICE_ID;
    if (
      p.service_id === PUBLIC_WEB_SERVICE_ID &&
      this.db.prepare('SELECT 1 FROM services WHERE id=?').get(PUBLIC_WEB_SERVICE_ID)
    )
      fail(
        'VERSION_CONFLICT',
        'A registered service conflicts with the reserved public web identifier.',
      );
    const service = publicWeb ? null : this.services.get(host, p.service_id!);
    const serviceId = service?.id ?? '';
    let url: URL;
    try {
      url = publicWeb ? new URL(p.url ?? '') : new URL(p.url ?? service!.url, service!.url);
    } catch {
      fail('INVALID_REQUEST', 'Invalid browser URL.');
    }
    if (localPreviewUrl(url.href)) this.assertLocalTarget(url);
    if(ownerPreview && (!['http:','https:'].includes(url.protocol) || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) || url.username || url.password))
      fail('SCOPE_DENIED','Terminal previews require an explicit loopback address.');
    if (
      url.username ||
      url.password ||
      (publicWeb
        ? !['http:', 'https:'].includes(url.protocol)
        : url.origin !== new URL(service!.url).origin)
    )
      fail(
        'SCOPE_DENIED',
        publicWeb
          ? 'Use an HTTP or HTTPS website URL without credentials.'
          : 'The task browser can only open its registered local service.',
      );
    const profileId = this.resolveProfile(host, { ...p, defaultNativeWeb: Boolean(p.native) });
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          host.config.workspace.id,
          target,
          serviceId,
          ...(p.native || p.createNativeCom ? ['native', p.native?.target_hint ?? p.id] : []),
          ...(profileId ? ['profile', profileId] : []),
          localPreview?.file_url ?? url.href,
          p.width ?? 1280,
          p.height ?? 800,
          ...(localPreview?.file_url ? ['project_file'] : localPreview ? ['local_preview', localPreview.origin] : ownerPreview ? ['owner_terminal_preview'] : []),
        ]),
      )
      .digest('hex');
    const existing = this.db
      .prepare('SELECT request_hash FROM task_browser_tabs WHERE browser_id=?')
      .get(p.id);
    if (existing) {
      if (existing.request_hash !== digest)
        fail('IDEMPOTENCY_CONFLICT', 'Browser ID belongs to another request.');
      await this.opening.get(p.id);
      return this.tab(host, target, p.id);
    }
    if (this.db.prepare('SELECT 1 FROM browser_instances WHERE id=?').get(p.id))
      fail('VERSION_CONFLICT', 'This browser ID already belongs to an existing browser.');
    if (service && service.operation?.status !== 'running')
      fail('BUSY', 'Start the registered development service first.');
    if (this.list(host, target).tabs.filter((t) => t.active || t.status === 'creating').length >= 8)
      fail('BROWSER_LIMIT', 'Close a tab before opening more than eight task browsers.');
    const resolvedProvenance: BrowserPreviewProvenance | undefined = terminalOrigin
      ? {
          kind: terminalOrigin.kind,
          node_id: terminalOrigin.node_id,
          node_label: terminalOrigin.node_label,
          original_port: terminalOrigin.original_port,
          original_origin: terminalOrigin.original_origin,
          forwarded: terminalOrigin.forwarded,
          terminal_id: terminalOrigin.terminal_id,
          ...(terminalOrigin.terminal_name ? { terminal_name: terminalOrigin.terminal_name } : {}),
        }
      : service
        ? {
            kind: 'service',
            node_id: 'local',
            node_label: localPlatformNodeLabel(),
            original_port: urlPortNumber(url),
            original_origin: url.origin,
            forwarded: false,
            service_id: service.id,
          }
        : localPreview?.file_url
          ? {
              kind: 'project_file',
              node_id: 'local',
              node_label: localPlatformNodeLabel(),
              original_port: 0,
              original_origin: localPreview.origin,
              forwarded: false,
            }
          : localPreview
            ? {
                kind: 'project_local',
                node_id: 'local',
                node_label: localPlatformNodeLabel(),
                original_port: urlPortNumber(url),
                original_origin: localPreview.origin,
                forwarded: false,
              }
            : undefined;
    this.db
      .prepare(`INSERT INTO task_browser_tabs(browser_id,project_id,kind,target_id,service_id,request_hash,created_at,
        local_origin,local_operation_id,local_profile_id,local_owner_authorized,local_file_url,
        preview_kind,preview_node_id,preview_node_label,preview_terminal_id,preview_terminal_name,
        preview_original_origin,preview_original_port,preview_forwarded,profile_id,owner_session_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        p.id,
        host.config.workspace.id,
        target.kind,
        target.id,
        serviceId,
        digest,
        new Date().toISOString(),
        localPreview?.origin ?? null, localPreview?.operation_id ?? null, localPreview?.profile_id ?? null,
        Number(localPreview?.authorization === 'owner'),
        localPreview?.file_url ?? null,
        resolvedProvenance?.kind ?? null,
        resolvedProvenance?.node_id ?? null,
        resolvedProvenance?.node_label ?? null,
        resolvedProvenance?.terminal_id ?? null,
        resolvedProvenance?.terminal_name ?? null,
        resolvedProvenance?.original_origin ?? null,
        resolvedProvenance?.original_port ?? null,
        Number(Boolean(resolvedProvenance?.forwarded)),
        profileId,
        p.owner_session_id ?? null,
      );
    timing.mark('tab_record');
    const previewScopeKey = localPreview?.authorization === 'project_file'
      ? this.filePreviewScopeKey(host, target)
      : undefined;
    const width = p.width ?? 1280;
    const height = p.height ?? 800;
    const pending = this.browsers.create(
      host,
      {
        id: p.id,
        url: url.href,
        channel: process.platform === 'darwin' ? 'chrome' : 'msedge',
        width,
        height,
        navigation_mode: publicWeb && !ownerPreview && !localPreview ? 'public_web' : 'service',
        ...(profileId ? { profile_id: profileId } : {}),
        ...(p.profile_mode ? { profile_mode: p.profile_mode } : {}),
        ...(terminalOrigin?.forwarded ? { display_origin: terminalOrigin.original_origin } : {}),
        ...(p.native ? { native: p.native } : {}),
        ...(p.createNativeCom ? { createNativeCom: true } : {}),
        native_target: { project_id: host.config.workspace.id, target },
        ...(p.initial_snapshot === false ? { initial_snapshot: false } : {}),
        ...(previewScopeKey && localPreview
          ? {
              prewarm_scope: {
                scope_key: previewScopeKey + '\0project_file',
                project_id: host.config.workspace.id,
                target,
                origin: localPreview.origin,
                onClaim: (standbyId: string, browserId: string) => {
                  this.filePreviews.transferHolder(previewScopeKey, standbyId, browserId);
                  this.scheduleReplenish(host, target, width, height);
                },
              },
            }
          : {}),
        timing,
      },
      undefined,
      async () => {
        await localPreview?.proof?.assertOwned();
        this.assertTarget(host, target);
        if (localPreview?.authorization === 'project_file' && (host.closed || this.settings(host, target)?.enabled === false))
          fail('SCOPE_DENIED', 'Local file preview is disabled for this task.');
        if (localPreview) this.assertLocalTarget(new URL(localPreview.origin));
        beforeNavigate?.();
      },
    );
    this.opening.set(p.id, pending);
    this.tabHosts.set(p.id, { host, target });
    if (localPreview?.proof) {
      const proof = localPreview.proof;
      this.localProofs.set(p.id, proof);
      void proof.done.then(() => this.close(host, target, p.id)).catch(() => {});
    }
    try {
      await pending;
      this.browsers.live.get(p.id)?.page.once('close', () => {
        if (previewScopeKey) void this.filePreviews.close(previewScopeKey, p.id).catch(() => {});
      });
      return this.tab(host, target, p.id);
    } catch (error) {
      this.tabHosts.delete(p.id);
      throw error;
    } finally {
      this.opening.delete(p.id);
    }
  }

  /**
   * Handles a webpage-initiated new window / new tab request with strict parent-scope
   * inheritance. Webpage requests never enter the Owner address-bar localPreview branch
   * and can never grant local_owner_authorized=1.
   */
  async handleNewWindow(parentBrowserId: string, request: NewWindowRequest): Promise<BrowserPopupNotice | null> {
    const binding = this.tabHosts.get(parentBrowserId);
    if (!binding) return null;
    const { host, target } = binding;
    if (host.closed) return null;
    try {
      this.assertTarget(host, target);
    } catch {
      return null;
    }
    const parentRow = this.db
      .prepare('SELECT * FROM task_browser_tabs WHERE browser_id=? AND project_id=? AND kind=? AND target_id=?')
      .get(parentBrowserId, host.config.workspace.id, target.kind, target.id);
    const parentBrowser = this.db
      .prepare('SELECT origin,navigation_mode FROM browser_instances WHERE id=? AND project_id=?')
      .get(parentBrowserId, host.config.workspace.id);
    const parentLive = this.browsers.live.get(parentBrowserId);
    if (!parentRow || !parentBrowser || !parentLive) return null;

    const now = Date.now();
    const dedupKey = `${parentBrowserId}\0${request.url}\0${request.method ?? ''}\0${Number(request.hasOpener)}\0${Number(request.hasWindowFeatures)}`;
    for (const [key, value] of this.recentPopups) {
      if (now - value.at > 1500) this.recentPopups.delete(key);
    }
    const prior = this.recentPopups.get(dedupKey);
    if (prior && now - prior.at < 400) return prior.notice;

    const parentUrl = parentLive.page.url();
    const parentMode = parentBrowser.navigation_mode === 'public_web' ? 'public_web' : 'service';
    const parentOrigin = String(parentBrowser.origin);
    const displayUrl = sanitizeBrowserDisplayUrl(request.url);
    const publish = (notice: BrowserPopupNotice) => {
      this.recentPopups.set(dedupKey, { at: Date.now(), notice });
      this.browsers.setPopupNotice(host, parentBrowserId, notice);
      return notice;
    };
    const makeNotice = (partial: Omit<BrowserPopupNotice, 'id' | 'at'>): BrowserPopupNotice => ({
      id: 'popup-' + randomUUID().slice(0, 12),
      at: new Date().toISOString(),
      ...partial,
    });

    if (!request.userGesture) {
      const lastAuto = this.autoPopupNotifiedAt.get(parentBrowserId) ?? 0;
      if (now - lastAuto < 5000) return null;
      this.autoPopupNotifiedAt.set(parentBrowserId, now);
      return publish(
        makeNotice({
          kind: 'blocked',
          url: displayUrl,
          reason: '已拦截网页自动弹窗请求。',
        }),
      );
    }

    const normalizedMethod = request.method?.trim().toUpperCase();
    if (normalizedMethod !== 'GET') {
      const isSubmission = Boolean(normalizedMethod && normalizedMethod !== 'UNKNOWN');
      return publish(
        makeNotice({
          kind: 'requires_window',
          url: displayUrl,
          external_url: sanitizePublicOriginUrl(parentUrl),
          reason: isSubmission
            ? '此流程包含提交内容，需要独立窗口。可在系统浏览器打开原站从头继续。'
            : '无法确认此新窗口是否为普通链接请求，需要独立窗口。可在系统浏览器打开原站从头继续。',
        }),
      );
    }

    if (request.hasOpener || request.hasWindowFeatures) {
      return publish(
        makeNotice({
          kind: 'requires_window',
          url: displayUrl,
          external_url: sanitizePublicOriginUrl(parentUrl),
          reason: '此流程需要独立窗口。可在系统浏览器打开原站从头继续。',
        }),
      );
    }

    let targetUrl: URL;
    try {
      targetUrl = new URL(request.url);
    } catch {
      return publish(
        makeNotice({
          kind: 'scope_denied',
          reason: '无法打开无效的新标签地址。',
        }),
      );
    }
    if (!['http:', 'https:'].includes(targetUrl.protocol) || targetUrl.username || targetUrl.password) {
      return publish(
        makeNotice({
          kind: 'scope_denied',
          url: displayUrl,
          reason: '仅支持打开不含凭据的 HTTP 或 HTTPS 网页。',
        }),
      );
    }

    if (parentMode === 'public_web') {
      try {
        publicBrowserTarget(targetUrl.href);
      } catch {
        return publish(
          makeNotice({
            kind: 'scope_denied',
            url: displayUrl,
            reason: '公网网页无法打开本地或内网地址。',
          }),
        );
      }
    } else if (targetUrl.origin !== parentOrigin) {
      const publicUrl = sanitizePublicLinkUrl(targetUrl.href);
      if (publicUrl) {
        const webEnabled = this.settings(host, target)?.webEnabled !== false;
        return publish(
          makeNotice({
            kind: 'scope_denied',
            url: displayUrl,
            external_url: publicUrl,
            public_tab_url: webEnabled ? publicUrl : undefined,
            reason: '当前预览标签仅限同源访问，可选择在公网新标签或系统浏览器中打开。',
          }),
        );
      }
      return publish(
        makeNotice({
          kind: 'scope_denied',
          url: displayUrl,
          reason: '目标地址超出了当前标签允许的范围。',
        }),
      );
    }

    const activeCount = this.list(host, target).tabs.filter((t) => t.active || t.status === 'creating').length;
    if (activeCount >= 4) {
      return publish(
        makeNotice({
          kind: 'limit_reached',
          url: displayUrl,
          reason: '此会话已打开 4 个页面，关闭一个后可再打开。',
        }),
      );
    }

    const childId = 'task-browser-child-' + randomUUID().replaceAll('-', '').slice(0, 16);
    const parentForwarded = parentMode !== 'public_web' && Boolean(parentRow.preview_forwarded);
    let retainedForward = false;
    if (parentForwarded && this.resolvers.retainForwardForChild) {
      retainedForward = this.resolvers.retainForwardForChild(
        host.config.workspace.id,
        parentBrowserId,
        childId,
        {
          target,
          terminalId: parentRow.preview_terminal_id ? String(parentRow.preview_terminal_id) : undefined,
        },
      );
      if (!retainedForward) {
        return publish(
          makeNotice({
            kind: 'blocked',
            url: displayUrl,
            reason: '远端端口转发已断开，无法打开新标签，请重新连接节点或从来源终端重新预览。',
          }),
        );
      }
    }
    const parentState = parentLive.interaction.state();
    const width = Math.max(320, Math.min(1600, Math.round(parentState.width || 1280)));
    const height = Math.max(240, Math.min(1200, Math.round(parentState.height || 800)));
    const serviceId = parentMode === 'public_web' ? '' : String(parentRow.service_id ?? '');
    const localOrigin = parentMode === 'public_web' ? null : (parentRow.local_origin ? String(parentRow.local_origin) : null);
    const localOpId = parentMode === 'public_web' ? null : (parentRow.local_operation_id ? String(parentRow.local_operation_id) : null);
    const localProfileId = parentMode === 'public_web' ? null : (parentRow.local_profile_id ? String(parentRow.local_profile_id) : null);
    const localFileUrl = parentMode === 'public_web' ? null : (parentRow.local_file_url ? String(parentRow.local_file_url) : null);
    const digest = createHash('sha256')
      .update(JSON.stringify([host.config.workspace.id, target, 'child_tab', parentBrowserId, childId, targetUrl.href]))
      .digest('hex');

    // Placeholder dedup entry while creation is in flight so rapid duplicate events never spawn two tabs.
    const inFlightNotice = makeNotice({
      kind: 'opened',
      browser_id: childId,
      url: displayUrl,
      background: request.background,
      reason: request.background ? '已在后台标签打开链接。' : '已在新标签打开链接。',
    });
    this.recentPopups.set(dedupKey, { at: Date.now(), notice: inFlightNotice });

    this.db
      .prepare(`INSERT INTO task_browser_tabs(browser_id,project_id,kind,target_id,service_id,request_hash,created_at,
        local_origin,local_operation_id,local_profile_id,local_owner_authorized,local_file_url,
        preview_kind,preview_node_id,preview_node_label,preview_terminal_id,preview_terminal_name,
        preview_original_origin,preview_original_port,preview_forwarded,profile_id,owner_session_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        childId,
        host.config.workspace.id,
        target.kind,
        target.id,
        serviceId,
        digest,
        new Date().toISOString(),
        localOrigin,
        localOpId,
        localProfileId,
        0,
        localFileUrl,
        parentMode === 'public_web' ? null : (parentRow.preview_kind ?? null),
        parentMode === 'public_web' ? null : (parentRow.preview_node_id ?? null),
        parentMode === 'public_web' ? null : (parentRow.preview_node_label ?? null),
        parentMode === 'public_web' ? null : (parentRow.preview_terminal_id ?? null),
        parentMode === 'public_web' ? null : (parentRow.preview_terminal_name ?? null),
        parentMode === 'public_web' ? null : (parentRow.preview_original_origin ?? null),
        parentMode === 'public_web' ? null : (parentRow.preview_original_port ?? null),
        parentMode === 'public_web' ? 0 : Number(Boolean(parentRow.preview_forwarded)),
        parentRow.profile_id ?? null,
        parentRow.owner_session_id ?? null,
      );

    const childFileScopeKey = localFileUrl ? this.filePreviewScopeKey(host, target) : undefined;
    if (childFileScopeKey) this.filePreviews.retainHolder(childFileScopeKey, childId);
    const pending = this.browsers.create(
      host,
      {
        id: childId,
        url: targetUrl.href,
        channel: process.platform === 'darwin' ? 'chrome' : 'msedge',
        width,
        height,
        navigation_mode: parentMode,
        ...(parentRow.profile_id ? { profile_id: String(parentRow.profile_id) } : {}),
        ...(parentMode !== 'public_web' && parentRow.preview_forwarded && parentRow.preview_original_origin
          ? { display_origin: String(parentRow.preview_original_origin) }
          : {}),
        native_target: { project_id: host.config.workspace.id, target },
        initial_snapshot: false,
      },
      undefined,
      async () => {
        this.assertTarget(host, target);
        if (localOrigin) this.assertLocalTarget(new URL(localOrigin));
      },
    );
    this.opening.set(childId, pending);
    this.tabHosts.set(childId, { host, target });
    try {
      await pending;
      this.browsers.live.get(childId)?.page.once('close', () => {
        if (childFileScopeKey) void this.filePreviews.close(childFileScopeKey, childId).catch(() => {});
        if (retainedForward) {
          void Promise.resolve(
            this.resolvers.releaseBrowserForward?.(host.config.workspace.id, childId),
          ).catch(() => {});
        }
      });
      return publish(inFlightNotice);
    } catch (error) {
      this.tabHosts.delete(childId);
      if (childFileScopeKey) await this.filePreviews.close(childFileScopeKey, childId).catch(() => {});
      if (retainedForward) {
        await Promise.resolve(
          this.resolvers.releaseBrowserForward?.(host.config.workspace.id, childId),
        ).catch(() => {});
      }
      const classified = classifyBrowserFailure('navigation', error, undefined, parentMode);
      return publish(
        makeNotice({
          kind: 'blocked',
          url: displayUrl,
          reason: classified.message,
        }),
      );
    } finally {
      this.opening.delete(childId);
    }
  }
  async close(host: Host, target: BrowserTaskTarget, id: string) {
    this.tab(host, target, id);
    const existing=this.closing.get(id);
    if(existing)return existing;
    this.localProofs?.delete(id);
    this.tabHosts?.delete(id);
    const hasScope = Boolean(host?.config?.workspace?.id && target?.kind && target?.id);
    const scopeKey = hasScope ? this.filePreviewScopeKey(host, target) : undefined;
    const closing=(async()=>{
      try { return await this.browsers.close(host,id); }
      finally {
        if (scopeKey) {
          await this.filePreviews.close(scopeKey, id);
          if (this.db && !this.hasActiveProjectFileTab(host, target)) {
            this.cancelReplenish(scopeKey);
          }
        } else {
          await this.filePreviews.close(id);
        }
        if (hasScope) {
          await Promise.resolve(
            this.resolvers?.releaseBrowserForward?.(host.config.workspace.id, id),
          ).catch(() => {});
        }
      }
    })();
    this.closing.set(id,closing);
    void closing.then(()=>{if(this.closing.get(id)===closing)this.closing.delete(id);},()=>{});
    return closing;
  }
  async closeFilePreviews() {
    this.cancelReplenish();
    await this.browsers.discardStandby();
    await this.filePreviews.closeAll();
  }
  async closeProjectFilePreviews(projectId: string) {
    this.cancelProjectReplenish(projectId);
    await this.browsers.discardStandbyForProject(projectId);
    await this.filePreviews.closePrefix(projectId + '\0');
  }
  async navigationUrl(host: Host, id: string, value: string) {
    if (!isFileUrl(value)) return value;
    const row = this.db.prepare('SELECT * FROM task_browser_tabs WHERE browser_id=? AND project_id=?').get(id, host.config.workspace.id);
    if (!row?.local_file_url || !this.browsers.live.has(id))
      fail('SCOPE_DENIED', 'Open the project file with browser_open before navigating its local preview.');
    const target: BrowserTaskTarget = { kind: row.kind as BrowserTaskTarget['kind'], id: String(row.target_id) };
    const scopeKey = this.filePreviewScopeKey(host, target);
    const previewHost = await this.previewHostForTarget(host, target);
    return (
      await this.filePreviews.open(
        previewHost,
        value,
        scopeKey,
        this.filePreviewOpenAuthorize(host, target),
        id,
        this.filePreviewRequestAuthorize(host, target),
      )
    ).url;
  }
  private allowedService(host: Host, grant: Grant, target: BrowserTaskTarget, serviceId: string) {
    const settings = this.settings(host, target);
    if (settings && !settings.ids.includes(serviceId)) return false;
    const service = this.services.get(host, serviceId);
    // Browser auto-opening follows the same command-profile authority as its service.
    return (
      grant.permission_mode === 'full_access' || grant.command_profiles.includes(service.profile_id)
    );
  }
  private allowedWeb(host: Host, grant: Grant, target: BrowserTaskTarget) {
    return grant.modes.includes('read') && this.settings(host, target)?.webEnabled !== false;
  }
  private allowedLocal(host: Host, grant: Grant, target: BrowserTaskTarget, local: LocalPreview) {
    if (!grant.modes.includes('read') || this.settings(host, target)?.enabled === false) return false;
    if (local.authorization === 'owner' || local.authorization === 'project_file') return true;
    if (!local.proof?.isCurrent()) return false;
    return local.profile_id === 'node-command' ? permissionCanUseNodeCommand(grant)
      : grant.permission_mode === 'full_access' || !!local.profile_id && grant.command_profiles.includes(local.profile_id);
  }
  canAccess(host: Host, grant: Grant, id: string) {
    const binding = this.db
      .prepare(
        'SELECT * FROM task_browser_tabs WHERE browser_id=? AND project_id=?',
      )
      .get(id, host.config.workspace.id);
    if (!binding) return grant.browser_ids?.includes(id) ?? false;
    const target = this.targetForGrant(host, grant);
    if (!target || target.kind !== binding.kind || target.id !== binding.target_id) return false;
    if (binding.local_origin) return this.allowedLocal(host, grant, target, {
      origin: String(binding.local_origin), authorization: binding.local_file_url ? 'project_file' : binding.local_owner_authorized ? 'owner' : 'project_command',
      profile_id: typeof binding.local_profile_id === 'string' ? binding.local_profile_id : undefined,
      proof: this.localProofs.get(id),
    });
    if (binding.service_id === '') return this.allowedWeb(host, grant, target);
    return (
      (grant.browser_ids?.includes(id) ?? false) ||
      this.allowedService(host, grant, target, String(binding.service_id))
    );
  }
  agentList(host: Host, grant: Grant, rawArgs: unknown = {}) {
    const { include_closed } = toolSchemas.browser_tabs.parse(rawArgs);
    const target = this.targetForGrant(host, grant);
    if (!target)
      return {
        target: null,
        tabs: [],
        closed_tabs_count: 0,
        services: [],
        auto_open: false,
        web_enabled: false,
        local_preview: { available:false, requires_service_registration:false, execution_node_id:host.config.node_id, origins:[] as string[] },
        public_web: {
          available: false,
          can_open: false,
          requires_service_registration: false,
          legacy_service_id: PUBLIC_WEB_SERVICE_ID,
        },
      };
    const list = this.list(host, target);
    const webAllowed = this.allowedWeb(host, grant, target);
    const accessible = list.tabs.filter((tab) => this.canAccess(host, grant, tab.browser_id));
    const isOpenTab = (tab: (typeof accessible)[number]) =>
      (tab.active || tab.status === 'creating') &&
      tab.status !== 'closed' &&
      tab.status !== 'closed_after_restart';
    const open = accessible.filter(isOpenTab);
    const closed = accessible.filter((tab) => !isOpenTab(tab));
    const webAiHubRecipes = webAllowed
      ? listWebAiRecipes(this.db, host.config.workspace.id, host.files?.root).map(
          ({ builtin: _b, has_override: _h, updated_at: _u, ...recipe }) => recipe,
        )
      : [];
    return {
      target,
      auto_open: list.auto_open,
      web_enabled: list.web_enabled,
      som_annotate_default: list.som_annotate_default,
      ...(webAllowed
        ? {
            web_ai_hub: {
              profile_id: WEB_AI_HUB_PROFILE,
              recipes: webAiHubRecipes,
            },
          }
        : {}),
      local_preview: {
        available: list.auto_open && grant.modes.includes('execute'), requires_service_registration:false,
        project_file_urls: true,
        execution_node_id:host.config.node_id,
        origins: [...new Set(list.tabs.filter(tab => tab.source === 'local' && this.canAccess(host,grant,tab.browser_id)).map(tab=>tab.local_preview!.origin))],
      },
      public_web: {
        available: webAllowed,
        can_open:
          list.auto_open && webAllowed && grant.modes.includes('execute'),
        requires_service_registration: false,
        legacy_service_id: PUBLIC_WEB_SERVICE_ID,
        open_arguments: {
          service_id: PUBLIC_WEB_SERVICE_ID,
          url: 'https://github.com/',
          idempotency_key: 'choose-a-new-intent-key',
        },
      },
      tabs: include_closed ? [...open, ...closed] : open,
      closed_tabs_count: closed.length,
      services: [
        ...list.services.filter((service) => this.allowedService(host, grant, target, service.id)),
        ...(list.auto_open &&
        this.allowedWeb(host, grant, target) &&
        grant.modes.includes('execute')
          ? [
              {
                id: PUBLIC_WEB_SERVICE_ID,
                label: 'Public website browser',
                url: '',
                status: 'available',
                kind: 'public_web',
              },
            ]
          : []),
      ],
    };
  }
  async agentOpen(
    host: Host,
    grant: Grant,
    args: {
      service_id?: string;
      url?: string;
      reuse_tab?: boolean;
      presentation?: 'native' | 'stream';
      profile_id?: string;
      profile_mode?: 'project' | 'ephemeral' | 'named';
      viewport?: { width: number; height: number };
      idempotency_key: string;
    },
    beforeNavigate?: () => void,
  ) {
    const target = this.targetForGrant(host, grant);
    const projectFile = isFileUrl(args.url) && (!args.service_id || args.service_id === PUBLIC_WEB_SERVICE_ID);
    let localPreview: LocalPreview | undefined;
    const localUrl = (!args.service_id || args.service_id === PUBLIC_WEB_SERVICE_ID) ? localPreviewUrl(args.url) : null;
    if (localUrl && target) {
      this.assertLocalTarget(localUrl);
      const matches = this.matchingService(host, localUrl);
      const service = matches.find(service => this.allowedService(host,grant,target,service.id));
      if (matches.length && !service) fail('SCOPE_DENIED', 'The matching local service is not enabled for this task.');
      if (service) args = {...args, service_id:service.id, url:localUrl.href};
      else {
        const owner = this.db.prepare(`SELECT 1 FROM task_browser_tabs WHERE project_id=? AND kind=? AND target_id=?
          AND local_origin=? AND local_owner_authorized=1 LIMIT 1`).get(host.config.workspace.id,target.kind,target.id,localUrl.origin);
        if (owner) localPreview = {origin:localUrl.origin,authorization:'owner'};
        else {
          const proof = await findOwnedLocalPreview(host, localUrl.href);
          if (!proof) fail('LOCAL_PREVIEW_UNAVAILABLE', '此地址未关联当前项目正在运行的服务。请先在项目执行节点启动开发服务并保持运行，或由用户在当前会话的浏览器侧栏打开该地址。');
          localPreview = {origin:localUrl.origin,authorization:'project_command',operation_id:proof.operation_id,profile_id:proof.profile_id,proof};
        }
        args = {...args,url:localUrl.href};
      }
    }
    const publicWeb = !args.service_id || args.service_id === PUBLIC_WEB_SERVICE_ID;
    if (
      !target ||
      this.settings(host, target)?.enabled === false ||
      !(projectFile ? grant.modes.includes('read') : localPreview ? this.allowedLocal(host,grant,target,localPreview) : publicWeb
        ? this.allowedWeb(host, grant, target)
        : this.allowedService(host, grant, target, args.service_id!))
    )
      fail(
        'SCOPE_DENIED',
        'Browser access is disabled for this task or the target is outside its authorization.',
      );
    const createNativeCom = publicWeb && !projectFile && !localPreview && args.presentation !== 'stream'
      && await this.browsers.embedded.isNativeComAvailable();
    if (createNativeCom && !args.profile_id && !args.profile_mode) {
      args = { ...args, profile_id: matchWebAiSiteKey(args.url ?? '') ? WEB_AI_HUB_PROFILE : NATIVE_WEB_PROFILE };
    }
    if (args.reuse_tab === true && !projectFile) {
      const requestedProfile = this.resolveProfile(host, args);
      const existingTabs = this.list(host, target).tabs.filter(
        (tab) => tab.active && this.canAccess(host, grant, tab.browser_id),
      );
      const desiredOrigin = args.url ? (() => { try { return new URL(args.url).origin; } catch { return null; } })() : null;
      const desiredWebAiSite = args.url ? matchWebAiSiteKey(args.url) : undefined;
      const reusable = existingTabs.find((tab) => {
        const metaRow = this.db
          .prepare('SELECT profile_id, owner_session_id FROM task_browser_tabs WHERE browser_id=?')
          .get(tab.browser_id) as { profile_id?: string | null; owner_session_id?: string | null } | undefined;
        // Avoid reusing another active Swarm worker's tab to prevent BROWSER_BUSY collisions.
        if (metaRow?.owner_session_id && grant.session_id && metaRow.owner_session_id !== grant.session_id) {
          return false;
        }
        const tabProfileId = metaRow?.profile_id ?? null;
        if (tabProfileId !== requestedProfile) return false;
        if (publicWeb && !localPreview && (tab.state?.presentation === 'native') !== createNativeCom) return false;
        if (args.service_id && args.service_id !== PUBLIC_WEB_SERVICE_ID) {
          return tab.service_id === args.service_id;
        }
        return Boolean(
          (desiredOrigin && tab.url && (() => { try { return new URL(tab.url).origin === desiredOrigin; } catch { return false; } })()) ||
          (desiredWebAiSite !== undefined && tab.url && matchWebAiSiteKey(tab.url) === desiredWebAiSite),
        );
      });
      if (reusable) return reusable;
    }
    const id =
      'task-browser-' +
      createHash('sha256')
        .update(grant.id + '\0' + args.idempotency_key)
        .digest('hex')
        .slice(0, 32);
    return this.open(
      host,
      target,
      {
        id,
        service_id: args.service_id,
        createNativeCom,
        ...(args.url ? { url: args.url } : {}),
        ...(args.viewport ? { width: args.viewport.width, height: args.viewport.height } : {}),
        ...(args.profile_id ? { profile_id: args.profile_id } : {}),
        ...(args.profile_mode ? { profile_mode: args.profile_mode } : {}),
        owner_session_id: grant.session_id,
      },
      () => {
        beforeNavigate?.();
        this.assertTarget(host, target);
        if (
          this.settings(host, target)?.enabled === false ||
          !(projectFile ? grant.modes.includes('read') : localPreview ? this.allowedLocal(host,grant,target,localPreview) : publicWeb
            ? this.allowedWeb(host, grant, target)
            : this.allowedService(host, grant, target, args.service_id!))
        )
          fail('SCOPE_DENIED', 'Task browser authorization changed during startup.');
      },
      false,
      localPreview,
    );
  }
}
