/**
 * Pure TypeScript cookie parser & domain grouping utility for CrossNode's
 * opt-in embedded browser Cookie Manager.
 *
 * Supports:
 *  - JSON arrays ([{ name, value, domain, ... }]) from Cookie-Editor / EditThisCookie
 *  - JSON objects ({ cookies: [...] }) from Playwright storageState / wrapped exports
 *  - Netscape cookies.txt (including #HttpOnly_ prefixed lines)
 */
import type { NativeCookieInput } from './lib-browser-native.ts';

export type ParsedCookie = NativeCookieInput;

export interface CookieDomainGroup {
  domain: string;
  cookies: ParsedCookie[];
  count: number;
  http_only_count: number;
  secure_count: number;
  session_count: number;
}

export interface CookieParseResult {
  format: 'json' | 'netscape' | 'empty';
  cookies: ParsedCookie[];
  groups: CookieDomainGroup[];
  warnings: string[];
  skipped: number;
}

const MAX_WARNINGS = 20;
const INVALID_DOMAIN_CHARS_RE = /[\s\x00-\x1f\x7f/:?#\\]/;
const INVALID_NAME_CHARS_RE = /[\x00-\x1f\x7f;=]/;

export function normalizeCookieDomain(raw: string): string {
  const trimmed = raw.trim().replace(/^\.+/, '').replace(/\.+$/, '').toLowerCase();
  if (!trimmed || INVALID_DOMAIN_CHARS_RE.test(trimmed)) return '';
  return trimmed;
}

function normalizeSameSite(raw: unknown): 'none' | 'lax' | 'strict' | undefined {
  if (typeof raw !== 'string') return undefined;
  const low = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (low === 'none' || low === 'no_restriction') return 'none';
  if (low === 'strict') return 'strict';
  if (low === 'lax' || low === 'unspecified') return 'lax';
  return undefined;
}

function normalizeExpires(raw: unknown, isSession?: boolean): number | undefined {
  if (isSession === true) return undefined;
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  // Convert millisecond Unix timestamps (e.g. 1735689600000) to Unix seconds.
  return num > 1e12 ? num / 1000 : num;
}

function normalizePath(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith('/')) return '/';
  return trimmed;
}

function extractDomainFromEntry(record: Record<string, unknown>): { domain: string; groupDomain: string } | null {
  let rawDomain = typeof record.domain === 'string' ? record.domain.trim() : '';
  if (!rawDomain && typeof record.url === 'string' && record.url.trim()) {
    try {
      rawDomain = new URL(record.url.trim()).hostname;
    } catch {
      return null;
    }
  }
  const hasLeadingDot = rawDomain.startsWith('.');
  const groupDomain = normalizeCookieDomain(rawDomain);
  if (!groupDomain) return null;
  const isHostOnly = record.hostOnly === true;
  const domain = hasLeadingDot && !isHostOnly ? '.' + groupDomain : groupDomain;
  return { domain, groupDomain };
}

function groupCookies(cookies: ParsedCookie[]): CookieDomainGroup[] {
  const map = new Map<string, CookieDomainGroup>();
  for (const cookie of cookies) {
    const key = normalizeCookieDomain(cookie.domain);
    if (!key) continue;
    let group = map.get(key);
    if (!group) {
      group = {
        domain: key,
        cookies: [],
        count: 0,
        http_only_count: 0,
        secure_count: 0,
        session_count: 0,
      };
      map.set(key, group);
    }
    group.cookies.push(cookie);
    group.count++;
    if (cookie.http_only) group.http_only_count++;
    if (cookie.secure) group.secure_count++;
    if (cookie.expires === undefined) group.session_count++;
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
}

function pushWarning(warnings: string[], message: string) {
  if (warnings.length < MAX_WARNINGS) warnings.push(message);
}

function parseJsonCookies(trimmed: string): CookieParseResult {
  const warnings: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return {
      format: 'json',
      cookies: [],
      groups: [],
      warnings: [`JSON 格式无效：${error instanceof Error ? error.message : String(error)}`],
      skipped: 1,
    };
  }

  let items: unknown[];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (
    parsed &&
    typeof parsed === 'object' &&
    Array.isArray((parsed as Record<string, unknown>).cookies)
  ) {
    items = (parsed as Record<string, unknown>).cookies as unknown[];
  } else {
    return {
      format: 'json',
      cookies: [],
      groups: [],
      warnings: ['JSON 必须是 Cookie 数组，或包含 cookies 数组的对象（如 Playwright storageState）。'],
      skipped: 1,
    };
  }

  const cookies: ParsedCookie[] = [];
  let skipped = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      skipped++;
      pushWarning(warnings, `第 ${i + 1} 项不是有效的 Cookie 对象，已跳过。`);
      continue;
    }
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!name || INVALID_NAME_CHARS_RE.test(name)) {
      skipped++;
      pushWarning(warnings, `第 ${i + 1} 项缺少有效的 name 字段，已跳过。`);
      continue;
    }
    if (typeof rec.value !== 'string') {
      skipped++;
      pushWarning(warnings, `Cookie "${name}" 的 value 不是字符串，已跳过。`);
      continue;
    }
    const dom = extractDomainFromEntry(rec);
    if (!dom) {
      skipped++;
      pushWarning(warnings, `Cookie "${name}" 缺少有效的 domain，已跳过。`);
      continue;
    }
    const session = rec.session === true;
    const expires = normalizeExpires(rec.expires ?? rec.expirationDate, session);
    const httpOnly = typeof rec.httpOnly === 'boolean'
      ? rec.httpOnly
      : typeof rec.http_only === 'boolean'
        ? rec.http_only
        : undefined;
    const secure = typeof rec.secure === 'boolean' ? rec.secure : undefined;
    const sameSite = normalizeSameSite(rec.sameSite ?? rec.same_site);

    const cookie: ParsedCookie = {
      name,
      value: rec.value,
      domain: dom.domain,
      path: normalizePath(rec.path),
      ...(expires !== undefined ? { expires } : {}),
      ...(httpOnly !== undefined ? { http_only: httpOnly } : {}),
      ...(secure !== undefined ? { secure } : {}),
      ...(sameSite !== undefined ? { same_site: sameSite } : {}),
    };
    cookies.push(cookie);
  }

  return {
    format: 'json',
    cookies,
    groups: groupCookies(cookies),
    warnings,
    skipped,
  };
}

function parseNetscapeCookies(raw: string): CookieParseResult {
  const warnings: string[] = [];
  const cookies: ParsedCookie[] = [];
  let skipped = 0;
  const lines = raw.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (!line.trim()) continue;
    let httpOnly = false;
    if (line.startsWith('#HttpOnly_')) {
      httpOnly = true;
      line = line.slice('#HttpOnly_'.length);
    } else if (line.trimStart().startsWith('#')) {
      continue;
    }
    const parts = line.split('\t');
    if (parts.length < 7) {
      skipped++;
      pushWarning(warnings, `第 ${i + 1} 行不符合 Netscape 7 列制表符格式，已跳过。`);
      continue;
    }
    const rawDomain = parts[0]!.trim();
    const includeSubdomains = parts[1]!.trim().toUpperCase() === 'TRUE';
    const rawPath = parts[2]!.trim();
    const secure = parts[3]!.trim().toUpperCase() === 'TRUE';
    const rawExpires = parts[4]!.trim();
    const name = parts[5]!.trim();
    const value = parts.slice(6).join('\t');

    const groupDomain = normalizeCookieDomain(rawDomain);
    if (!groupDomain) {
      skipped++;
      pushWarning(warnings, `第 ${i + 1} 行包含无效域名 "${rawDomain}"，已跳过。`);
      continue;
    }
    if (!name || INVALID_NAME_CHARS_RE.test(name)) {
      skipped++;
      pushWarning(warnings, `第 ${i + 1} 行包含无效 Cookie 名称，已跳过。`);
      continue;
    }
    const domain = rawDomain.startsWith('.') || includeSubdomains ? '.' + groupDomain : groupDomain;
    const expires = normalizeExpires(rawExpires);
    cookies.push({
      name,
      value,
      domain,
      path: normalizePath(rawPath),
      ...(expires !== undefined ? { expires } : {}),
      http_only: httpOnly,
      secure,
    });
  }

  return {
    format: 'netscape',
    cookies,
    groups: groupCookies(cookies),
    warnings,
    skipped,
  };
}

export function parseCookiesText(raw: string): CookieParseResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { format: 'empty', cookies: [], groups: [], warnings: [], skipped: 0 };
  }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    return parseJsonCookies(trimmed);
  }
  return parseNetscapeCookies(raw);
}

export function filterCookiesByDomains(
  cookies: readonly ParsedCookie[],
  selectedDomains: Iterable<string>,
): ParsedCookie[] {
  const selected = new Set<string>();
  for (const domain of selectedDomains) {
    const norm = normalizeCookieDomain(domain);
    if (norm) selected.add(norm);
  }
  if (selected.size === 0) return [];
  return cookies.filter((cookie) => selected.has(normalizeCookieDomain(cookie.domain)));
}
