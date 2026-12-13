import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { fail, id } from '../../contracts/src/index.ts';

export type WorkbenchLocale = 'zh-CN' | 'zh-TW' | 'en';
export type ReplyFontStyle = 'serif' | 'sans';
export const LOCAL_FONT_FAMILY_MAX_CHARS = 100;
export const LOCAL_FONT_FAMILY_UNSAFE_RE = /[\x00-\x1f\x7f;{}<>\\"'`]/;

export function isValidLocalFontFamily(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= LOCAL_FONT_FAMILY_MAX_CHARS &&
    !LOCAL_FONT_FAMILY_UNSAFE_RE.test(value)
  );
}

export function normalizeLocalFontFamily(value: string | null): string | null {
  if (value === null) return null;
  if (LOCAL_FONT_FAMILY_UNSAFE_RE.test(value)) {
    fail(
      'INVALID_REQUEST',
      'Local font family contains unsupported control or CSS syntax characters.',
    );
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > LOCAL_FONT_FAMILY_MAX_CHARS) {
    fail('INVALID_REQUEST', 'Local font family must be 100 characters or fewer.');
  }
  return trimmed;
}

export const workbenchLastRouteSchema = z.object({
  project_id: id,
  view: z.enum(['sessions', 'team', 'squad-run']),
  item: z.string().nullable(),
}).strict();
export type WorkbenchLastRoute = z.infer<typeof workbenchLastRouteSchema>;
export type NotificationMode = 'never' | 'background' | 'always';
export type SwarmAutoBootstrapMode = 'on_user_request' | 'always' | 'manual_only';
export const wordWrapSchema = z.object({
  markdown: z.boolean(), diff: z.boolean(), tools: z.boolean(), file: z.boolean(),
}).partial().strict();
export type WordWrapPreferences = z.infer<typeof wordWrapSchema>;

export interface WorkbenchPreferenceValues {
  word_wrap?: WordWrapPreferences;
  locale: WorkbenchLocale;
  notify_mode: NotificationMode;
  notify_approvals: boolean;
  memory_enabled: boolean;
  usage_limit_auto_continue: boolean;
  interleaved_progress_commentary: boolean;
  swarm_auto_bootstrap: SwarmAutoBootstrapMode;
  last_route: WorkbenchLastRoute | null;
  reply_font_style: ReplyFontStyle;
  local_font_family: string | null;
  ui_font_family: string | null;
  mono_font_family: string | null;
}
export class WorkbenchPreferences {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec('CREATE TABLE IF NOT EXISTS workbench_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }
  private readFontFamily(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get(key);
    const raw = typeof row?.value === 'string' ? row.value : null;
    return raw !== null && isValidLocalFontFamily(raw) ? raw.trim() : null;
  }
  private writeFontFamily(key: string, value: string | null): void {
    const normalized = normalizeLocalFontFamily(value);
    if (normalized === null)
      this.db.prepare('DELETE FROM workbench_preferences WHERE key=?').run(key);
    else
      this.db
        .prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(key, normalized);
  }
  get(): WorkbenchPreferenceValues {
    const row = this.db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get('locale');
    const mode = this.db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get('notify_mode');
    const approvals = this.db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get('notify_approvals');
    const memory = this.db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get('memory_enabled');
    const usageLimitAutoContinue = this.db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get('usage_limit_auto_continue');
    const swarmAutoBootstrapRow = this.db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get('swarm_auto_bootstrap');
    const commentary = this.db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get('interleaved_progress_commentary');
    const saved = this.db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get('last_route');
    const replyFontStyle = this.db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get('reply_font_style');
    let last_route: WorkbenchLastRoute | null = null;
    if (saved) {
      try { last_route = workbenchLastRouteSchema.safeParse(JSON.parse(String(saved.value))).data ?? null; }
      catch { /* An unreadable optional position does not prevent opening the workbench. */ }
    }
    const notify_mode: NotificationMode =
      mode?.value === 'never' || mode?.value === 'always' ? mode.value : 'background';
    const swarm_auto_bootstrap: SwarmAutoBootstrapMode =
      swarmAutoBootstrapRow?.value === 'always' || swarmAutoBootstrapRow?.value === 'manual_only'
        ? swarmAutoBootstrapRow.value
        : 'on_user_request';
    const wordWrap: WordWrapPreferences = {};
    for (const key of wordWrapSchema.keyof().options) {
      const saved = this.db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get('word_wrap.' + key);
      if (saved?.value === '0' || saved?.value === '1') wordWrap[key] = saved.value === '1';
    }
    return {
      ...(Object.keys(wordWrap).length ? { word_wrap: wordWrap } : {}),
      locale: row?.value === 'en' ? 'en' : row?.value === 'zh-TW' ? 'zh-TW' : 'zh-CN',
      notify_mode,
      notify_approvals: approvals?.value !== '0',
      memory_enabled: memory?.value !== '0',
      usage_limit_auto_continue: usageLimitAutoContinue?.value !== '0',
      interleaved_progress_commentary: commentary?.value === '1',
      swarm_auto_bootstrap,
      last_route,
      reply_font_style: replyFontStyle?.value === 'sans' ? 'sans' : 'serif',
      local_font_family: this.readFontFamily('local_font_family'),
      ui_font_family: this.readFontFamily('ui_font_family'),
      mono_font_family: this.readFontFamily('mono_font_family'),
    };
  }
  set(
    locale: WorkbenchLocale,
    lastRoute?: WorkbenchLastRoute | null,
    notifyMode?: NotificationMode,
    notifyApprovals?: boolean,
    memoryEnabled?: boolean,
    usageLimitAutoContinue?: boolean,
    typography?: {
      reply_font_style?: ReplyFontStyle;
      local_font_family?: string | null;
      ui_font_family?: string | null;
      mono_font_family?: string | null;
    },
    swarmAutoBootstrap?: SwarmAutoBootstrapMode,
    interleavedProgressCommentary?: boolean,
    wordWrap?: WordWrapPreferences,
  ) {
    this.db.prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('locale', locale);
    if (notifyMode !== undefined)
      this.db.prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('notify_mode', notifyMode);
    if (notifyApprovals !== undefined)
      this.db.prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('notify_approvals', notifyApprovals ? '1' : '0');
    if (memoryEnabled !== undefined)
      this.db.prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('memory_enabled', memoryEnabled ? '1' : '0');
    if (usageLimitAutoContinue !== undefined)
      this.db.prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('usage_limit_auto_continue', usageLimitAutoContinue ? '1' : '0');
    if (swarmAutoBootstrap !== undefined)
      this.db.prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('swarm_auto_bootstrap', swarmAutoBootstrap);
    if (interleavedProgressCommentary !== undefined)
      this.db.prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('interleaved_progress_commentary', interleavedProgressCommentary ? '1' : '0');
    if (lastRoute === null) this.db.prepare('DELETE FROM workbench_preferences WHERE key=?').run('last_route');
    else if (lastRoute !== undefined)
      this.db.prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('last_route', JSON.stringify(lastRoute));
    if (typography?.reply_font_style !== undefined)
      this.db.prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run('reply_font_style', typography.reply_font_style);
    if (typography?.local_font_family !== undefined)
      this.writeFontFamily('local_font_family', typography.local_font_family);
    if (typography?.ui_font_family !== undefined)
      this.writeFontFamily('ui_font_family', typography.ui_font_family);
    if (typography?.mono_font_family !== undefined)
      this.writeFontFamily('mono_font_family', typography.mono_font_family);
    if (wordWrap) {
      const save = this.db.prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
      for (const key of wordWrapSchema.keyof().options) {
        if (wordWrap[key] !== undefined) save.run('word_wrap.' + key, wordWrap[key] ? '1' : '0');
      }
    }
    return this.get();
  }
}
