import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Page } from 'playwright-core';
import { fail } from '../../contracts/src/index.ts';
import {
  WEB_AI_HUB_PROFILE,
  webAiHubAlternateOrigins,
  webAiHubSites,
  type WebAiHubProfileStatus,
  type WebAiHubSiteKey,
  type WebAiRecipe,
} from '../../contracts/src/browser-target.ts';
import type { BrowserProfileRecord, BrowserProfileStore } from './browser-daemon.ts';

const DEFAULT_UPLOAD_SELECTOR =
  'input[type="file"], button[data-testid*="attach" i], button[data-testid*="upload" i], button[aria-label*="Attach" i], button[aria-label*="Upload" i], button[aria-label*="Add files" i], button[aria-label*="上传"], button[aria-label*="附件"]';
const DEFAULT_STOP_SELECTOR =
  '[data-testid="stop-button"], [data-testid*="stop" i] button, button[data-testid*="stop" i], button[aria-label*="Stop" i], button[aria-label*="Cancel" i], button[aria-label*="停止"], [role="button"][aria-label*="Stop" i]';
const MAX_SELECTOR_CHARS = 400;
const MAX_PROJECT_RECIPE_BYTES = 32 * 1024;
const UNSAFE_SELECTOR_RE = /[\x00-\x1f\x7f;{}]|<script|javascript:|expression\s*\(|url\s*\(|@import/i;

// Semantic hints only. Authentication and verification always belong to the owner.
export const BUILTIN_WEB_AI_RECIPES: Readonly<Record<WebAiHubSiteKey, WebAiRecipe>> = {
  grokbot: {
    site: 'grokbot',
    url: webAiHubSites.grokbot,
    editor:
      'form textarea, main textarea, textarea[aria-label], div[contenteditable="true"][role="textbox"], [data-testid*="prompt" i] [contenteditable="true"], textarea, [contenteditable="true"]',
    send: 'button[data-testid*="send" i], button[type="submit"], button[aria-label*="Send" i], button[aria-label*="Submit" i], button[aria-label*="Ask" i], button[aria-label*="发送"], [role="button"][aria-label*="Send" i]',
    stop: DEFAULT_STOP_SELECTOR,
    response:
      '[data-testid="message-bubble"], [data-testid*="assistant" i], .response-content-markdown, article .prose, main .markdown',
    upload: DEFAULT_UPLOAD_SELECTOR,
    send_confirmation_required: true,
    source: 'builtin',
  },
  chatgpt: {
    site: 'chatgpt',
    url: webAiHubSites.chatgpt,
    editor:
      '#prompt-textarea, div[contenteditable="true"][data-lexical-editor="true"], [data-testid="composer-input"], form div[contenteditable="true"], form textarea, main textarea',
    send: 'button[data-testid="send-button"], button[data-testid="fruitjuice-send-button"], form button[type="submit"], button[aria-label*="Send" i], button[aria-label*="发送"]',
    stop: 'button[data-testid="stop-button"], button[data-testid="fruitjuice-stop-button"], button[aria-label*="Stop streaming" i], button[aria-label*="Stop" i], button[aria-label*="停止"]',
    response:
      '[data-message-author-role="assistant"], article[data-testid^="conversation-turn-"] .markdown, [data-testid*="assistant" i] .markdown',
    upload: DEFAULT_UPLOAD_SELECTOR,
    send_confirmation_required: false,
    source: 'builtin',
  },
  gemini: {
    site: 'gemini',
    url: webAiHubSites.gemini,
    editor:
      'rich-textarea [contenteditable="true"], div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], main [contenteditable="true"], main textarea',
    send: 'button.send-button, .send-button-container button, button[aria-label*="Send message" i], button[aria-label*="Send" i], button[aria-label*="Submit" i], button[aria-label*="发送"]',
    stop: 'button[aria-label*="Stop response" i], button[aria-label*="Stop" i], .send-button-container button[aria-label*="Stop" i], [data-testid="stop-button"], button[aria-label*="停止"]',
    response:
      'model-response, message-content.model-response-text, .model-response-text, [data-test-id*="model-response" i], main .markdown',
    upload:
      'input[type="file"], button[aria-label*="Upload" i], button[aria-label*="Add files" i], uploader button, button[aria-label*="上传"], button[aria-label*="添加"]',
    send_confirmation_required: false,
    source: 'builtin',
  },
  flow: {
    site: 'flow',
    url: webAiHubSites.flow,
    editor:
      'textarea[placeholder], [role="textbox"][contenteditable="true"], main textarea, form textarea, textarea, [contenteditable="true"]',
    send: 'button[data-testid*="generate" i], button[aria-label*="Generate" i], button[aria-label*="Create" i], button[type="submit"], button[aria-label*="Send" i], button[aria-label*="生成"]',
    stop: 'button[aria-label*="Cancel" i], button[aria-label*="Stop" i], [data-testid="stop-button"], button[aria-label*="取消"], button[aria-label*="停止"]',
    response:
      'main video, [data-testid*="video" i] video, [data-testid*="generation" i], main [role="status"], main [aria-live="polite"]',
    upload: DEFAULT_UPLOAD_SELECTOR,
    send_confirmation_required: false,
    source: 'builtin',
  },
};

export type WebAiRecipeSelectorField = 'editor' | 'send' | 'stop' | 'response' | 'upload';

export interface WebAiRecipeFallbackGuidance {
  site: WebAiHubSiteKey;
  matched_field: WebAiRecipeSelectorField | null;
  attempted_selector: string;
  recipe_source: 'builtin' | 'project_file' | 'override';
  reason: 'no_matching_element' | 'only_hidden_elements';
  recommended_tool: 'browser_snapshot';
  use_element_ref: true;
  hot_recipe_editor_hint: string;
  next_steps: [string, string, string];
}

export function splitTopLevelSelectorList(selector: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let bracketDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]!;
    if (ch === '\\' && i + 1 < selector.length) {
      current += ch + selector[i + 1]!;
      i++;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === ',' && bracketDepth === 0 && parenDepth === 0) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts;
}

const RECIPE_SELECTOR_FIELDS: readonly WebAiRecipeSelectorField[] = [
  'editor',
  'send',
  'stop',
  'response',
  'upload',
];

export function matchWebAiRecipeField(
  recipe: WebAiRecipe,
  selector: string,
): { field: WebAiRecipeSelectorField; recipeSelector: string } | null {
  const trimmed = selector.trim();
  if (!trimmed) return null;
  for (const field of RECIPE_SELECTOR_FIELDS) {
    const raw = recipe[field].trim();
    if (trimmed === raw) return { field, recipeSelector: raw };
  }
  for (const field of RECIPE_SELECTOR_FIELDS) {
    const raw = recipe[field].trim();
    if (splitTopLevelSelectorList(raw).includes(trimmed)) {
      return { field, recipeSelector: raw };
    }
  }
  return null;
}

export function buildWebAiRecipeFallbackGuidance(input: {
  recipe: WebAiRecipe;
  attemptedSelector: string;
  matchedField: WebAiRecipeSelectorField | null;
  reason: 'no_matching_element' | 'only_hidden_elements';
}): WebAiRecipeFallbackGuidance {
  const hotHint =
    `If ${input.recipe.site}'s public DOM changed permanently, ask the owner to update the "${input.matchedField ?? 'site'}" selector in Center Stage -> Web AI Hub Recipe Editor (or .crossnode/web-ai-recipes.json).`;
  return {
    site: input.recipe.site,
    matched_field: input.matchedField,
    attempted_selector: input.attemptedSelector,
    recipe_source: input.recipe.source ?? 'builtin',
    reason: input.reason,
    recommended_tool: 'browser_snapshot',
    use_element_ref: true,
    hot_recipe_editor_hint: hotHint,
    next_steps: [
      'Call browser_snapshot to inspect the live ARIA tree and interactive elements[] list on the current page.',
      'Target the control directly via its snapshot element ref (e.g. ref: "e4") instead of retrying CSS selectors in a loop.',
      hotHint,
    ],
  };
}

export interface WebAiRecipeOverride {
  url?: string;
  editor?: string;
  send?: string;
  stop?: string;
  response?: string;
  upload?: string;
  send_confirmation_required?: boolean;
}

export interface WebAiRecipeEntry extends WebAiRecipe {
  builtin: WebAiRecipe;
  has_override: boolean;
  updated_at: string | null;
}

export function isWebAiHubSiteKey(value: string): value is WebAiHubSiteKey {
  return Object.prototype.hasOwnProperty.call(webAiHubSites, value);
}

export function validateSafeSelector(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SELECTOR_CHARS) {
    fail('INVALID_REQUEST', `Web AI recipe ${fieldName} selector must be 1 to ${MAX_SELECTOR_CHARS} characters.`);
  }
  if (UNSAFE_SELECTOR_RE.test(trimmed)) {
    fail('INVALID_REQUEST', `Web AI recipe ${fieldName} selector contains disallowed characters or constructs.`);
  }
  return trimmed;
}

function matchesWebAiSiteUrl(site: WebAiHubSiteKey, target: URL): boolean {
  if (target.protocol !== 'https:' || target.username || target.password) return false;
  const base = new URL(webAiHubSites[site]);
  if (target.origin === base.origin) {
    if (site === 'flow') {
      return /^\/fx\/(?:[a-z-]+\/)?tools\/flow(?:\/|$)/i.test(target.pathname);
    }
    return true;
  }
  const altOrigins = webAiHubAlternateOrigins[site];
  return Boolean(altOrigins?.includes(target.origin));
}

export function validateRecipeUrlForSite(site: WebAiHubSiteKey, rawUrl: string): string {
  let target: URL;
  try {
    target = new URL(rawUrl.trim());
  } catch {
    fail('INVALID_REQUEST', `Web AI recipe url for ${site} must be a valid HTTPS URL.`);
  }
  if (matchesWebAiSiteUrl(site, target)) {
    return target.href;
  }
  const base = new URL(webAiHubSites[site]);
  const altOrigins = webAiHubAlternateOrigins[site];
  if (
    site === 'flow' &&
    target.protocol === 'https:' &&
    target.origin === base.origin &&
    !target.username &&
    !target.password
  ) {
    fail(
      'SCOPE_DENIED',
      'Google Flow recipe url must remain under /fx/.../tools/flow or https://flow.google.com.',
    );
  }
  const allowedOrigins = altOrigins?.length ? `${base.origin} or ${altOrigins.join(', ')}` : base.origin;
  fail('SCOPE_DENIED', `Web AI recipe url for ${site} must stay on origin ${allowedOrigins}.`);
}

export function ensureWebAiRecipeTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS web_ai_hub_recipes(
    project_id TEXT NOT NULL,
    site TEXT NOT NULL,
    url TEXT,
    editor TEXT,
    send TEXT,
    stop TEXT,
    response TEXT,
    upload TEXT,
    send_confirmation_required INTEGER,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(project_id, site)
  )`);
}

interface ProjectRecipeCacheEntry {
  mtimeMs: number;
  size: number;
  overrides: Partial<Record<WebAiHubSiteKey, WebAiRecipeOverride>>;
}

const projectRecipeCache = new Map<string, ProjectRecipeCacheEntry>();

function parseOverrideObject(
  site: WebAiHubSiteKey,
  raw: unknown,
  strict: boolean,
): WebAiRecipeOverride {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const out: WebAiRecipeOverride = {};
  const applySelector = (field: 'editor' | 'send' | 'stop' | 'response' | 'upload') => {
    if (record[field] === undefined || record[field] === null) return;
    if (typeof record[field] !== 'string') {
      if (strict) fail('INVALID_REQUEST', `Web AI recipe ${field} must be a string.`);
      return;
    }
    try {
      out[field] = validateSafeSelector(record[field], field);
    } catch (error) {
      if (strict) throw error;
    }
  };
  if (record.url !== undefined && record.url !== null) {
    if (typeof record.url !== 'string') {
      if (strict) fail('INVALID_REQUEST', 'Web AI recipe url must be a string.');
    } else {
      try {
        out.url = validateRecipeUrlForSite(site, record.url);
      } catch (error) {
        if (strict) throw error;
      }
    }
  }
  applySelector('editor');
  applySelector('send');
  applySelector('stop');
  applySelector('response');
  applySelector('upload');
  if (typeof record.send_confirmation_required === 'boolean') {
    out.send_confirmation_required = record.send_confirmation_required;
  } else if (record.send_confirmation_required !== undefined && record.send_confirmation_required !== null && strict) {
    fail('INVALID_REQUEST', 'Web AI recipe send_confirmation_required must be a boolean.');
  }
  return out;
}

function loadProjectRecipeFile(workspaceRoot?: string): Partial<Record<WebAiHubSiteKey, WebAiRecipeOverride>> {
  if (!workspaceRoot) return {};
  const configDir = path.join(workspaceRoot, '.crossnode');
  const configPath = path.join(configDir, 'web-ai-recipes.json');
  try {
    const dirStat = lstatSync(configDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return {};
    const fileStat = lstatSync(configPath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size > MAX_PROJECT_RECIPE_BYTES) return {};
    const realRoot = realpathSync.native(workspaceRoot);
    const realFile = realpathSync.native(configPath);
    const rel = path.relative(realRoot, realFile);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return {};

    const cached = projectRecipeCache.get(realFile);
    if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
      return cached.overrides;
    }
    const parsed: unknown = JSON.parse(readFileSync(realFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const rootObj = parsed as Record<string, unknown>;
    const container =
      rootObj.sites && typeof rootObj.sites === 'object' && !Array.isArray(rootObj.sites)
        ? (rootObj.sites as Record<string, unknown>)
        : rootObj;
    const overrides: Partial<Record<WebAiHubSiteKey, WebAiRecipeOverride>> = {};
    for (const site of Object.keys(webAiHubSites) as WebAiHubSiteKey[]) {
      if (container[site] !== undefined) {
        const clean = parseOverrideObject(site, container[site], false);
        if (Object.keys(clean).length > 0) overrides[site] = clean;
      }
    }
    projectRecipeCache.set(realFile, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, overrides });
    return overrides;
  } catch {
    return {};
  }
}

function readDbOverrides(
  db?: DatabaseSync,
  projectId?: string,
): Partial<Record<WebAiHubSiteKey, WebAiRecipeOverride & { updated_at: string }>> {
  if (!db || !projectId) return {};
  try {
    const rows = db
      .prepare('SELECT * FROM web_ai_hub_recipes WHERE project_id=?')
      .all(projectId) as Array<Record<string, unknown>>;
    const result: Partial<Record<WebAiHubSiteKey, WebAiRecipeOverride & { updated_at: string }>> = {};
    for (const row of rows) {
      const site = String(row.site ?? '');
      if (!isWebAiHubSiteKey(site)) continue;
      const clean = parseOverrideObject(
        site,
        {
          url: row.url ?? undefined,
          editor: row.editor ?? undefined,
          send: row.send ?? undefined,
          stop: row.stop ?? undefined,
          response: row.response ?? undefined,
          upload: row.upload ?? undefined,
          send_confirmation_required:
            row.send_confirmation_required === null || row.send_confirmation_required === undefined
              ? undefined
              : Boolean(row.send_confirmation_required),
        },
        false,
      );
      result[site] = {
        ...clean,
        updated_at: String(row.updated_at ?? ''),
      };
    }
    return result;
  } catch {
    return {};
  }
}

function resolveRecipeForSite(
  site: WebAiHubSiteKey,
  options?: {
    db?: DatabaseSync;
    projectId?: string;
    workspaceRoot?: string;
    needsHumanAttention?: boolean;
  },
): { recipe: WebAiRecipe; hasOverride: boolean; updatedAt: string | null } {
  const builtin = BUILTIN_WEB_AI_RECIPES[site];
  const fileOverrides = loadProjectRecipeFile(options?.workspaceRoot);
  const dbOverrides = readDbOverrides(options?.db, options?.projectId);
  const filePatch = fileOverrides[site];
  const dbPatch = dbOverrides[site];
  const hasFile = Boolean(filePatch && Object.keys(filePatch).length > 0);
  const hasDb = Boolean(dbPatch);
  const merged: WebAiRecipe = {
    ...builtin,
    ...(filePatch ?? {}),
    ...(dbPatch
      ? {
          ...(dbPatch.url !== undefined ? { url: dbPatch.url } : {}),
          ...(dbPatch.editor !== undefined ? { editor: dbPatch.editor } : {}),
          ...(dbPatch.send !== undefined ? { send: dbPatch.send } : {}),
          ...(dbPatch.stop !== undefined ? { stop: dbPatch.stop } : {}),
          ...(dbPatch.response !== undefined ? { response: dbPatch.response } : {}),
          ...(dbPatch.upload !== undefined ? { upload: dbPatch.upload } : {}),
          ...(dbPatch.send_confirmation_required !== undefined
            ? { send_confirmation_required: dbPatch.send_confirmation_required }
            : {}),
        }
      : {}),
    site,
    source: hasDb ? 'override' : hasFile ? 'project_file' : 'builtin',
    ...(options?.needsHumanAttention !== undefined
      ? { needs_human_attention: options.needsHumanAttention }
      : {}),
  };
  return {
    recipe: merged,
    hasOverride: hasDb || hasFile,
    updatedAt: dbPatch?.updated_at ?? null,
  };
}

export function matchWebAiSiteKey(url: string): WebAiHubSiteKey | undefined {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return undefined;
  }
  for (const site of Object.keys(webAiHubSites) as WebAiHubSiteKey[]) {
    if (matchesWebAiSiteUrl(site, target)) return site;
  }
  return undefined;
}

export const WEB_AI_APP_CSS = `
  :root { scrollbar-width: thin; scrollbar-color: #989da5 transparent; }
  @media (prefers-color-scheme: dark) {
    :root { scrollbar-color: #646971 transparent; }
  }
  [data-testid="download-desktop-app-banner"],
  [data-testid="get-mobile-app-banner"],
  a[aria-label="Download desktop app"],
  a[aria-label="Get mobile app"] { display: none !important; }
`;

export function isAuthOrChallengeUrl(value: string): boolean {
  try {
    const { hostname, pathname } = new URL(value);
    return /^(?:challenges\.cloudflare\.com|auth0?\.openai\.com|accounts\.google\.com|accounts\.x\.ai)\.?$/i.test(hostname) ||
      /^login\./i.test(hostname) ||
      /\/(?:login|signin|auth|challenge)(?:\/|$)|\/cdn-cgi\/challenge/i.test(pathname);
  } catch {
    return true;
  }
}

export async function applyWebAiAppMode(page: Page, enabled: boolean) {
  const url = page.url();
  if (isAuthOrChallengeUrl(url) || !matchWebAiSiteKey(url)) return;
  const css = enabled ? WEB_AI_APP_CSS : '';
  // Check the document again inside the same task that inserts the style.
  await page.evaluate(({ url, css }) => {
    if (location.href !== url) return;
    const previous = document.querySelector('style[data-crossnode-web-ai]');
    if (!css) { previous?.remove(); return; }
    if (previous || !document.head) return;
    const style = document.createElement('style');
    style.dataset.crossnodeWebAi = '';
    style.textContent = css;
    document.head.appendChild(style);
  }, { url, css });
}

export function webAiRecipe(
  url: string,
  options?: {
    db?: DatabaseSync;
    projectId?: string;
    workspaceRoot?: string;
    needsHumanAttention?: boolean;
  },
): WebAiRecipe | undefined {
  const site = matchWebAiSiteKey(url);
  if (!site) return undefined;
  return resolveRecipeForSite(site, options).recipe;
}

export function listWebAiRecipes(
  db: DatabaseSync,
  projectId: string,
  workspaceRoot?: string,
): WebAiRecipeEntry[] {
  ensureWebAiRecipeTable(db);
  return (Object.keys(webAiHubSites) as WebAiHubSiteKey[]).map((site) => {
    const { recipe, hasOverride, updatedAt } = resolveRecipeForSite(site, {
      db,
      projectId,
      workspaceRoot,
    });
    return {
      ...recipe,
      builtin: { ...BUILTIN_WEB_AI_RECIPES[site] },
      has_override: hasOverride,
      updated_at: updatedAt,
    };
  });
}

export function upsertWebAiRecipe(
  db: DatabaseSync,
  projectId: string,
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
  workspaceRoot?: string,
): WebAiRecipeEntry[] {
  ensureWebAiRecipeTable(db);
  if (!isWebAiHubSiteKey(input.site)) {
    fail('INVALID_REQUEST', `Unknown Web AI Hub site "${String(input.site)}".`);
  }
  if (input.reset) {
    db.prepare('DELETE FROM web_ai_hub_recipes WHERE project_id=? AND site=?').run(projectId, input.site);
    return listWebAiRecipes(db, projectId, workspaceRoot);
  }
  const existing = readDbOverrides(db, projectId)[input.site];
  const patch = parseOverrideObject(input.site, input, true);
  const merged = {
    url: patch.url ?? existing?.url ?? null,
    editor: patch.editor ?? existing?.editor ?? null,
    send: patch.send ?? existing?.send ?? null,
    stop: patch.stop ?? existing?.stop ?? null,
    response: patch.response ?? existing?.response ?? null,
    upload: patch.upload ?? existing?.upload ?? null,
    send_confirmation_required:
      patch.send_confirmation_required !== undefined
        ? Number(patch.send_confirmation_required)
        : existing?.send_confirmation_required !== undefined
          ? Number(existing.send_confirmation_required)
          : null,
  };
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO web_ai_hub_recipes(
      project_id, site, url, editor, send, stop, response, upload, send_confirmation_required, updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(project_id, site) DO UPDATE SET
      url=excluded.url,
      editor=excluded.editor,
      send=excluded.send,
      stop=excluded.stop,
      response=excluded.response,
      upload=excluded.upload,
      send_confirmation_required=excluded.send_confirmation_required,
      updated_at=excluded.updated_at`,
  ).run(
    projectId,
    input.site,
    merged.url,
    merged.editor,
    merged.send,
    merged.stop,
    merged.response,
    merged.upload,
    merged.send_confirmation_required,
    now,
  );
  return listWebAiRecipes(db, projectId, workspaceRoot);
}

/** Read-only lookup for the active (unarchived) project-scoped web-ai-hub profile. */
export function hubProfileRecord(
  profiles: BrowserProfileStore,
  projectId: string,
): BrowserProfileRecord | null {
  return (
    profiles.list(projectId).find((p) => p.scope === 'named' && p.name === WEB_AI_HUB_PROFILE) ??
    null
  );
}

// Resolve the public alias to an opaque, project-scoped id. Never resurrect archived logins.
export function hubProfileId(profiles: BrowserProfileStore, projectId: string) {
  return (
    hubProfileRecord(profiles, projectId) ??
    profiles.createNamedProfile({ name: WEB_AI_HUB_PROFILE, projectId })
  ).id;
}

function measureDirectoryBytes(rootDir: string, maxEntries = 2000): number {
  let total = 0;
  let visited = 0;
  const stack: string[] = [rootDir];
  while (stack.length > 0 && visited < maxEntries) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (visited >= maxEntries) break;
      visited += 1;
      const fullPath = path.join(current, entry.name);
      try {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          stack.push(fullPath);
        } else if (entry.isFile()) {
          total += lstatSync(fullPath).size;
        }
      } catch {
        // Ignore transient browser lock/temp files.
      }
    }
  }
  return total;
}

export function inspectWebAiHubProfile(
  profiles: BrowserProfileStore,
  projectId: string,
  activeTabCount: number,
): WebAiHubProfileStatus {
  const record = hubProfileRecord(profiles, projectId);
  if (!record) {
    return {
      exists: false,
      profile_id: null,
      profile_name: WEB_AI_HUB_PROFILE,
      directory_bytes: 0,
      updated_at: null,
      last_used_at: null,
      active_tab_count: activeTabCount,
    };
  }
  return {
    exists: true,
    profile_id: record.id,
    profile_name: WEB_AI_HUB_PROFILE,
    directory_bytes: measureDirectoryBytes(record.user_data_dir),
    updated_at: record.updated_at,
    last_used_at: record.last_used_at,
    active_tab_count: activeTabCount,
  };
}

export async function verificationVisible(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    if (/^(?:just a moment|attention required!.*cloudflare|security verification|请稍候|正在进行安全验证)/i.test(document.title)) return true;
    const challenges = document.querySelectorAll(
      '#challenge-running, #challenge-stage, #cf-challenge-running, iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha/api2/bframe"], iframe[src*="hcaptcha.com"][src*="challenge"], [role="dialog"] iframe[title*="captcha" i]',
    );
    return Array.from(challenges).some(el => {
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return box.width > 1 && box.height > 1 && style.visibility !== 'hidden' && style.opacity !== '0';
    });
  });
}
