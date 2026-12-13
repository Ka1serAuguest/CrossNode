import { useSyncExternalStore } from 'react';

export type Locale = 'zh-CN' | 'zh-TW' | 'en';
const STORAGE_KEY = 'crossnode.locale';
export const normalizeLocale = (value: unknown): Locale => {
  if (value === 'en') return 'en';
  if (typeof value === 'string' && /^zh-(?:tw|hk|mo|hant)(?:$|[-_])/i.test(value.trim())) {
    return 'zh-TW';
  }
  return 'zh-CN';
};
function initialLocale(): Locale {
  // Owner preferences are embedded by the local server, so a changing desktop
  // port or a fresh browser profile cannot lose the saved language.
  if (typeof document !== 'undefined' && document.documentElement.dataset.locale)
    return normalizeLocale(document.documentElement.dataset.locale);
  try { return normalizeLocale(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '"zh-CN"')); }
  catch { return 'zh-CN'; }
}
const preferred = initialLocale();
// Live label tables must only see zh-TW once their converter is available.
let locale: Locale = preferred === 'zh-TW' ? 'zh-CN' : preferred;
let convert: ((text: string) => string) | undefined;
let loading: Promise<void> | undefined;
let selection = 0;

export function prepareLocale(value: Locale): Promise<void> | undefined {
  if (value !== 'zh-TW' || convert) return;
  return loading ??= import('./lib-zh-tw.ts')
    .then(module => { convert = module.toTraditionalZh; })
    .finally(() => { loading = undefined; });
}

export function toTraditionalZh(text: string): string {
  return convert ? convert(text) : text;
}
const listeners = new Set<() => void>();
export function getLocale(): Locale { return locale; }
export function subscribeLocale(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export async function setLocale(value: Locale) {
  const ticket = ++selection;
  const next = normalizeLocale(value);
  const ready = prepareLocale(next);
  if (ready) await ready;
  if (ticket !== selection) return;
  locale = next;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
    document.documentElement.dataset.locale = locale;
  }
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(locale)); } catch { /* Owner preferences still persist. */ }
  for (const listener of listeners) listener();
}
export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, () => 'zh-CN');
}
/** Explicit app-owned messages only. Never feed user/model content into this function. */
export function t(zh: string, en: string, values?: Record<string, string | number>): string {
  const template = locale === 'en' ? en : locale === 'zh-TW' ? toTraditionalZh(zh) : zh;
  return fill(template, values);
}
/** Convert app-owned Chinese system text (errors, quota labels, notices) when in `zh-TW`. */
export function localizeZh(text: string): string {
  return locale === 'zh-TW' ? toTraditionalZh(text) : text;
}
function fill(text: string, values?: Record<string, string | number>) {
  return values ? text.replace(/\{([\w]+)\}/g, (match, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : match) : text;
}

/**
 * Agent operation rows (verbs, statuses, tallies, detail labels) always read in English:
 * they sit beside paths, commands and code, and CJK verbs in that line break its rhythm.
 * Model, user and tool content shown in those rows never passes through here and keeps
 * its own language.
 */
export function opT(_zh: string, en: string, values?: Record<string, string | number>): string {
  return fill(en, values);
}

/**
 * Run a synchronous computation with app messages in a fixed locale, then restore it.
 * No listeners fire; use only for pure builders whose nested messages must match a
 * fixed-language surface (the operation rows built by `buildSteps`).
 */
export function inLocale<T>(value: Locale, run: () => T): T {
  const saved = locale;
  locale = value;
  try { return run(); } finally { locale = saved; }
}

/** Lazy, locale-specific app label tables. Never wrap API data or editable values. */
export function liveMessages<T extends object>(factory: () => T): T {
  let cachedLocale = locale;
  let cached = factory();
  const current = () => {
    if (cachedLocale !== locale) { cached = factory(); cachedLocale = locale; }
    return cached;
  };
  return new Proxy(cached, {
    get: (_, property) => {
      const value = current();
      const field = Reflect.get(value, property);
      return typeof field === 'function' ? field.bind(value) : field;
    },
    has: (_, property) => Reflect.has(current(), property),
    ownKeys: () => Reflect.ownKeys(current()),
    getOwnPropertyDescriptor: (_, property) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(current(), property);
      return descriptor;
    },
  });
}

// The common languages mount synchronously. On a failed dictionary request keep
// the window usable without replacing the saved language on disk.
export const initialLanguageReady = typeof window !== 'undefined' && preferred === 'zh-TW'
  ? setLocale(preferred).catch(() => {
      if (selection !== 1) return;
      document.documentElement.lang = locale;
      document.documentElement.dataset.locale = locale;
    })
  : undefined;

if (typeof window !== 'undefined') {
  if (!initialLanguageReady) void setLocale(preferred);
  window.addEventListener('storage', event => {
    if (event.key !== STORAGE_KEY) return;
    try {
      const next = normalizeLocale(JSON.parse(event.newValue ?? '"zh-CN"'));
      void setLocale(next).catch(() => { /* Retain the previous working locale. */ });
    } catch { /* Ignore malformed preferences. */ }
  });
}
