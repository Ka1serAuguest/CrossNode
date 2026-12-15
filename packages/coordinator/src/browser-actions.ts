import { webAiRecipe } from './browser-web-ai-hub.ts';
import { actionVisual, type BrowserVisualStepInput } from './browser-visual-overlay.ts';
import { inspectUploadFile, SECRET_UPLOAD_BASENAME_RE, uploadMimeTypes } from '../../p0-host/src/browser-upload.ts';
export { SECRET_UPLOAD_BASENAME_RE, inferUploadMimeType } from '../../p0-host/src/browser-upload.ts';
import { Files } from '../../p0-host/src/files.ts';
import { maxAttachmentBytes } from './artifacts.ts';
import type { BrowserUploadProgress, WebAiRecipe } from '../../contracts/src/browser-target.ts';
import path from 'node:path';
import type { CDPSession, ElementHandle, Locator, Page } from 'playwright-core';
import { CrossnodeError, fail } from '../../contracts/src/index.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import type { BrowserAxTracker } from './browser-ax.ts';
import type { BrowserObserver } from './browser-observer.ts';
import {
  buildWebAiRecipeFallbackGuidance,
  matchWebAiRecipeField,
  splitTopLevelSelectorList,
  type WebAiRecipeFallbackGuidance,
  type WebAiRecipeSelectorField,
} from './browser-web-ai-hub.ts';
export type { WebAiRecipeFallbackGuidance };

export type BrowserActionKind =
  | 'click'
  | 'dblclick'
  | 'hover'
  | 'fill'
  | 'type'
  | 'select'
  | 'press'
  | 'check'
  | 'uncheck'
  | 'scroll'
  | 'drag'
  | 'upload'
  | 'drop_files'
  | 'dialog'
  | 'wait_for';

export type BrowserKeyModifier = 'Alt' | 'Control' | 'Meta' | 'Shift';

export interface BrowserActionStepInput {
  action: BrowserActionKind;
  ref?: string;
  selector?: string;
  point?: { x: number; y: number };
  target_ref?: string;
  target_selector?: string;
  target_point?: { x: number; y: number };
  value?: string;
  clear?: boolean;
  button?: 'left' | 'right' | 'middle';
  click_count?: number;
  modifiers?: BrowserKeyModifier[];
  delta_x?: number;
  delta_y?: number;
  paths?: string[];
  upload_mode?: 'auto' | 'input' | 'file_chooser' | 'drop' | 'paste';
  stable_ms?: number;
  stop_selector?: string;
  accept?: boolean;
  wait_text?: string;
  wait_url?: string;
  wait_state?: 'visible' | 'hidden' | 'attached' | 'detached' | 'network_idle' | 'stable';
  timeout_ms?: number;
}

export interface BrowserActionExecutionContext {
  visual?: {
    showVisualCursor(input: BrowserVisualStepInput): Promise<number>;
    showThinkingCursor(): Promise<void>;
  };
  visualDeadline?: number;
  page: Page;
  ax: BrowserAxTracker;
  observer: BrowserObserver;
  docEpoch: () => number;
  /** Optional workspace root restricting `upload` paths to project files. */
  uploadRoot?: string;
  approvedUploadPaths?: ReadonlySet<string>;
  protectedDirs?: string[];
  files?: Files;
  resolveUploadFiles?: () => Promise<Files>;
  beforeUpload?: () => void;
  onUpload?: (progress: BrowserUploadProgress) => void;
  assertControl?: () => void;
  /** Active Web AI Hub recipe when operating on a recognized Web AI Hub page. */
  webAiRecipe?: WebAiRecipe;
}

export interface BrowserBatchStepOutcome {
  index: number;
  action: BrowserActionKind;
  status: 'succeeded' | 'failed';
  duration_ms: number;
  final_text?: string;
  final_text_truncated?: boolean;
  error?: { code: string; message: string };
  recipe_fallback_guidance?: WebAiRecipeFallbackGuidance;
}

export interface BrowserEvalInput {
  expression: string;
  await_promise?: boolean;
  timeout_ms?: number;
}

export interface BrowserEvalResult {
  value: unknown;
  type: string;
  truncated: boolean;
}

export interface BrowserScreenshotOptions {
  full_page?: boolean;
  annotate_refs?: boolean;
  ref?: string;
  selector?: string;
  format?: 'auto' | 'png' | 'jpeg';
  quality?: number;
}

export interface BrowserSmartScreenshotResult {
  bytes: Buffer;
  mime_type: 'image/png' | 'image/jpeg';
  compressed: boolean;
}

export interface BrowserEmulateInput {
  preset?: 'desktop' | 'laptop' | 'tablet' | 'mobile';
  width?: number;
  height?: number;
  device_scale_factor?: number;
  is_mobile?: boolean;
  color_scheme?: 'light' | 'dark' | 'system';
}

export const VIEWPORT_PRESETS: Record<
  NonNullable<BrowserEmulateInput['preset']>,
  { width: number; height: number; device_scale_factor: number; is_mobile: boolean }
> = {
  desktop: { width: 1440, height: 900, device_scale_factor: 1, is_mobile: false },
  laptop: { width: 1280, height: 800, device_scale_factor: 1, is_mobile: false },
  tablet: { width: 768, height: 1024, device_scale_factor: 2, is_mobile: true },
  mobile: { width: 390, height: 844, device_scale_factor: 2, is_mobile: true },
};

const MAX_EVAL_JSON_BYTES = 64 * 1024;

type ResolvedTarget =
  | { kind: 'element'; handle: ElementHandle<Element>; center?: { x: number; y: number } }
  | { kind: 'locator'; locator: Locator }
  | { kind: 'point'; point: Pick<BrowserVisualStepInput, 'targetBox'> & { x: number; y: number } };

const recipeFallbackMap = new WeakMap<object, WebAiRecipeFallbackGuidance>();

function attachRecipeFallbackGuidance(
  error: CrossnodeError,
  guidance: WebAiRecipeFallbackGuidance,
): void {
  recipeFallbackMap.set(error, guidance);
  Object.defineProperty(error, 'recipe_fallback_guidance', {
    value: guidance,
    enumerable: true,
    configurable: true,
  });
}

export function getRecipeFallbackGuidance(error: unknown): WebAiRecipeFallbackGuidance | undefined {
  if (!error || typeof error !== 'object') return undefined;
  return (
    recipeFallbackMap.get(error) ??
    ((error as { recipe_fallback_guidance?: WebAiRecipeFallbackGuidance }).recipe_fallback_guidance)
  );
}

function failWithRecipeFallback(
  recipe: WebAiRecipe,
  attemptedSelector: string,
  matchedField: WebAiRecipeSelectorField | null,
  reason: 'no_matching_element' | 'only_hidden_elements',
  code = 'ELEMENT_NOT_ACTIONABLE',
): never {
  const guidance = buildWebAiRecipeFallbackGuidance({
    recipe,
    attemptedSelector,
    matchedField,
    reason,
  });
  const detail =
    reason === 'only_hidden_elements'
      ? `Matched elements on ${recipe.site} are all hidden/non-actionable`
      : `No visible element matched selector on ${recipe.site}`;
  const fieldTag = matchedField ? ` (recipe.${matchedField})` : '';
  const error = new CrossnodeError(
    code,
    `${detail}${fieldTag}: "${attemptedSelector.slice(0, 160)}". ` +
      `Call browser_snapshot and target the element by ref (e.g. ref: "e4") instead of retrying CSS selectors, ` +
      `or ask the owner to update the selector in Center Stage -> Web AI Hub Recipe Editor.`,
  );
  markRequestRejected(error);
  attachRecipeFallbackGuidance(error, guidance);
  throw error;
}

async function isLocatorVisible(loc: Locator): Promise<boolean> {
  if (typeof loc.isVisible !== 'function') return true;
  try {
    return await loc.isVisible();
  } catch {
    return false;
  }
}

async function hasVisibleSelectorMatch(page: Page, selector: string): Promise<boolean> {
  for (const candidate of splitTopLevelSelectorList(selector)) {
    const loc = page.locator(candidate);
    if (typeof loc.count !== 'function') {
      if (await isLocatorVisible(typeof loc.first === 'function' ? loc.first() : loc)) return true;
      continue;
    }
    let count = 0;
    try {
      count = await loc.count();
    } catch {
      continue;
    }
    if (count <= 0) continue;
    if (count === 1 || typeof loc.nth !== 'function') {
      if (await isLocatorVisible(typeof loc.first === 'function' ? loc.first() : loc)) return true;
      continue;
    }
    const maxProbe = Math.min(count, 8);
    for (let i = 0; i < maxProbe; i++) {
      if (await isLocatorVisible(loc.nth(i))) return true;
    }
  }
  return false;
}

async function resolveVisibleWebAiLocator(
  page: Page,
  selector: string,
  field: WebAiRecipeSelectorField | null,
): Promise<{ locator: Locator | null; totalAttached: number }> {
  const candidates = splitTopLevelSelectorList(selector);
  if (candidates.length === 0) {
    fail('INVALID_REQUEST', 'Invalid element selector.');
  }
  let totalAttached = 0;
  let fallbackFileInput: Locator | null = null;
  for (const candidate of candidates) {
    const candLoc = page.locator(candidate);
    if (typeof candLoc.count !== 'function') {
      const target = typeof candLoc.first === 'function' ? candLoc.first() : candLoc;
      if (await isLocatorVisible(target)) {
        return { locator: target, totalAttached: totalAttached + 1 };
      }
      continue;
    }
    let candCount: number;
    try {
      candCount = await candLoc.count();
    } catch {
      fail('INVALID_REQUEST', 'Invalid element selector.');
    }
    if (candCount <= 0) continue;
    totalAttached += candCount;
    if (
      field === 'upload' &&
      !fallbackFileInput &&
      /input\s*\[\s*type\s*=\s*["']?file["']?\s*\]/i.test(candidate)
    ) {
      fallbackFileInput =
        candCount === 1 || typeof candLoc.first !== 'function' ? candLoc : candLoc.first();
    }
    if (candCount === 1) {
      if (await isLocatorVisible(candLoc)) {
        return { locator: candLoc, totalAttached };
      }
      continue;
    }
    if (typeof candLoc.nth === 'function') {
      if (field === 'response') {
        for (let i = candCount - 1; i >= 0; i--) {
          const nth = candLoc.nth(i);
          if (await isLocatorVisible(nth)) {
            return { locator: nth, totalAttached };
          }
        }
      } else {
        const maxProbe = Math.min(candCount, 12);
        for (let i = 0; i < maxProbe; i++) {
          const nth = candLoc.nth(i);
          if (await isLocatorVisible(nth)) {
            return { locator: nth, totalAttached };
          }
        }
      }
    } else if (typeof candLoc.first === 'function' && (await isLocatorVisible(candLoc.first()))) {
      return { locator: candLoc.first(), totalAttached };
    }
  }
  if (fallbackFileInput) {
    return { locator: fallbackFileInput, totalAttached };
  }
  return { locator: null, totalAttached };
}

async function resolveTarget(
  ctx: BrowserActionExecutionContext,
  spec: { ref?: string; selector?: string; point?: { x: number; y: number } },
  allowPoint: boolean,
): Promise<ResolvedTarget> {
  if (spec.ref) {
    const resolved = await ctx.ax.resolveRef(ctx.page, spec.ref, ctx.docEpoch());
    if (resolved.element) {
      return { kind: 'element', handle: resolved.element, center: resolved.center };
    }
    if (allowPoint && resolved.center) {
      return { kind: 'point', point: resolved.center };
    }
    fail(
      'ELEMENT_NOT_ACTIONABLE',
      `Element ref "${spec.ref}" could not be resolved to an actionable DOM element.`,
    );
  }
  if (spec.selector) {
    const matchedRecipe = ctx.webAiRecipe ? matchWebAiRecipeField(ctx.webAiRecipe, spec.selector) : null;
    if (matchedRecipe && ctx.webAiRecipe) {
      const { locator: visibleLoc, totalAttached } = await resolveVisibleWebAiLocator(
        ctx.page,
        spec.selector,
        matchedRecipe.field,
      );
      if (visibleLoc) {
        return { kind: 'locator', locator: visibleLoc };
      }
      failWithRecipeFallback(
        ctx.webAiRecipe,
        spec.selector,
        matchedRecipe.field,
        totalAttached > 0 ? 'only_hidden_elements' : 'no_matching_element',
      );
    }
    const locator = ctx.page.locator(spec.selector);
    let count: number;
    try {
      count = await locator.count();
    } catch {
      fail('INVALID_REQUEST', 'Invalid element selector.');
    }
    if (count === 0 && ctx.webAiRecipe) {
      failWithRecipeFallback(ctx.webAiRecipe, spec.selector, null, 'no_matching_element');
    }
    if (count !== 1) {
      fail('INVALID_REQUEST', 'Use a selector matching exactly one element.');
    }
    return { kind: 'locator', locator };
  }
  if (allowPoint && spec.point) {
    return { kind: 'point', point: spec.point };
  }
  fail(
    'INVALID_REQUEST',
    allowPoint
      ? 'Provide ref, selector, or point {x, y} for this browser action.'
      : 'Provide ref or selector for this browser action.',
  );
}

async function glide(
  ctx: BrowserActionExecutionContext, step: BrowserActionStepInput, target?: ResolvedTarget, release = false,
) {
  if (!ctx.visual) return;
  let point: Pick<BrowserVisualStepInput, 'x' | 'y' | 'targetBox'> = {};
  let name: string | undefined;
  if (target?.kind === 'point') point = target.point;
  else if (target) {
    const element = target.kind === 'element' ? target.handle : target.locator;
    const timeout = Math.max(1, (ctx.visualDeadline ?? Date.now()) - Date.now());
    try {
      if (await element.isVisible()) await element.scrollIntoViewIfNeeded({ timeout });
      const box = await element.boundingBox({ timeout });
      if (box && box.width && box.height) {
        const info = await ctx.page.evaluate(`(() => {
          const el = document.elementFromPoint(${box.x + box.width / 2}, ${box.y + box.height / 2});
          const button = el?.closest('button,a,[role=button]');
          return {
            name: (el?.getAttribute('aria-label') || button?.getAttribute('aria-label') || button?.textContent || '').trim().slice(0,12),
            radius: el ? parseFloat(getComputedStyle(button || el).borderRadius) || 0 : 0
          };
        })()`) as { name: string; radius: number };
        name = info.name;
        point = { x: box.x + box.width / 2, y: box.y + box.height / 2,
          targetBox: { left: box.x, top: box.y, width: box.width, height: box.height, radius: info.radius } };
      }
    } catch { /* The action retains its own target checks. */ }
  }
  const ms = await ctx.visual.showVisualCursor({ ...actionVisual(step, name), ...point, ...(release ? { ripple: true } : {}) });
  const delay = Math.min(ms, (ctx.visualDeadline ?? Date.now()) - Date.now());
  if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  ctx.assertControl?.();
}

function visualCenter(box: { x: number; y: number; width: number; height: number }) {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2,
    targetBox: { left: box.x, top: box.y, width: box.width, height: box.height } };
}

async function resolveCenter(
  ctx: BrowserActionExecutionContext,
  spec: { ref?: string; selector?: string; point?: { x: number; y: number } },
): Promise<Extract<ResolvedTarget, { kind: 'point' }>['point']> {
  const target = await resolveTarget(ctx, spec, true);
  if (target.kind === 'point') return target.point;
  if (target.kind === 'element') {
    try {
      await target.handle.scrollIntoViewIfNeeded().catch(() => {});
      const box = await target.handle.boundingBox();
      if (box && box.width > 0 && box.height > 0) {
        return visualCenter(box);
      }
      if (target.center) return target.center;
      fail('ELEMENT_NOT_ACTIONABLE', 'Target element has no visible bounding box.');
    } finally {
      await target.handle.dispose().catch(() => {});
    }
  }
  await target.locator.scrollIntoViewIfNeeded().catch(() => {});
  const box = await target.locator.boundingBox();
  if (!box || box.width <= 0 || box.height <= 0) {
    fail('ELEMENT_NOT_ACTIONABLE', 'Target element has no visible bounding box.');
  }
  return visualCenter(box);
}

function classifyActionFailure(error: unknown, dispatched: boolean): never {
  if (error instanceof CrossnodeError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  const performedAction = /performing\s+\S+\s+action/i.test(message);
  if (!dispatched || !performedAction) {
    if (/not attached|detached/i.test(message)) {
      fail('ELEMENT_NOT_ACTIONABLE', `${message.slice(0, 320)} Take a fresh browser_snapshot to refresh element refs.`);
    }
    if (/intercepts pointer events|obscured|covered/i.test(message)) {
      fail('ELEMENT_NOT_ACTIONABLE', `${message.slice(0, 320)} Scroll the target clear of sticky headers or dismiss covering overlays first.`);
    }
    if (
      /Element is not visible|outside of the viewport|not enabled|disabled|Element is not an <input>|Element is not a <select>|Cannot select option|not a checkbox|not a radio/i.test(
        message,
      )
    ) {
      fail('ELEMENT_NOT_ACTIONABLE', message.slice(0, 400));
    }
    if (/strict mode violation|syntax|unsupported/i.test(message)) {
      fail('INVALID_REQUEST', message.slice(0, 400));
    }
    if (/Timeout/i.test(message) && (!dispatched || /waiting for (?:locator|element|selector)/i.test(message))) {
      fail('TIMEOUT', message.slice(0, 400));
    }
  }
  fail(
    'BROWSER_EFFECT_UNKNOWN',
    'The page action may have taken effect. Inspect the current page and reconcile this operation before retrying.',
  );
}

export type UploadContext = Pick<BrowserActionExecutionContext,
  'resolveUploadFiles' | 'files' | 'uploadRoot' | 'approvedUploadPaths' | 'protectedDirs' | 'onUpload' | 'beforeUpload'>;

export async function resolveUploadPaths(ctx: UploadContext, paths: string[] = []) {
  if (!paths.length) return [];
  const files = ctx.resolveUploadFiles ? await ctx.resolveUploadFiles()
    : ctx.files ?? (ctx.uploadRoot && await Files.open(ctx.uploadRoot));
  if (!files) fail('SCOPE_DENIED', 'File uploads require a workspace.');
  const result: string[] = [];
  for (const raw of paths)
    result.push((await inspectUploadFile(files, raw, ctx.protectedDirs, ctx.approvedUploadPaths)).path);
  return result;
}

export function ownerUploadPayload(files: { name: string; data: string }[]) {
  let bytes = 0;
  return files.map(({ name, data }) => {
    if (SECRET_UPLOAD_BASENAME_RE.test(name.trim()) || /[\\/:\x00-\x1f]/.test(name) || /^[. ]+$|[. ]$/.test(name))
      fail('SCOPE_DENIED', 'Unsafe attachment name.');
    const buffer = Buffer.from(data, 'base64');
    if (buffer.toString('base64') !== data) fail('INVALID_REQUEST', 'Invalid attachment encoding.');
    bytes += buffer.byteLength;
    if (bytes > Math.min(maxAttachmentBytes, 8 * 1024 * 1024)) fail('OUTPUT_LIMIT', 'Attachment limit exceeded.');
    return { name, buffer, mimeType: 'application/octet-stream' };
  });
}

export async function dispatchComposerFiles(
  handle: ElementHandle<Element>, count: number, paste: boolean, assertCurrent: () => void,
  setFiles: (input: ElementHandle<HTMLInputElement>) => Promise<void>,
) {
  // Let Chromium read the authorized paths as native File blobs. No base64 expansion,
  // clipboard access, or temporary DOM insertion, including for large videos.
  const staging = await handle.evaluateHandle(el => {
    const input = el.ownerDocument.createElement('input');
    input.type = 'file';
    input.multiple = true;
    return input;
  });
  try {
    await setFiles(staging);
    assertCurrent();
    await handle.evaluate((el, { input, paste, count, types }) => {
      if (!el.isConnected || input.files?.length !== count) throw Error('Upload target detached.');
      const data = new DataTransfer();
      for (const file of Array.from(input.files)) {
        data.items.add(new File([file], file.name, {
          type: types[file.name.split('.').pop()!.toLowerCase()] || file.type || 'application/octet-stream',
          lastModified: file.lastModified,
        }));
      }
      const init = { bubbles: true, cancelable: true, composed: true };
      if (paste) {
        el.dispatchEvent(new ClipboardEvent('paste', { ...init, clipboardData: data }));
      } else {
        const rect = el.getBoundingClientRect();
        for (const type of ['dragenter', 'dragover', 'drop']) {
          el.dispatchEvent(new DragEvent(type, {
            ...init, dataTransfer: data, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
          }));
        }
      }
    }, { input: staging, paste, count, types: uploadMimeTypes });
  } finally {
    await staging.dispose().catch(() => {});
  }
}

async function uploadFiles(ctx: BrowserActionExecutionContext, step: BrowserActionStepInput, timeout: number) {
  const epoch = ctx.docEpoch();
  const assertCurrent = () => {
    ctx.assertControl?.();
    ctx.beforeUpload?.();
    if (ctx.docEpoch() !== epoch) fail('BROWSER_PAGE_CHANGED', 'Upload target changed while preparing the files.');
  };
  const paths = await resolveUploadPaths(ctx, step.paths);
  const recheckPaths = async () => {
    assertCurrent();
    const checked = await resolveUploadPaths(ctx, step.paths);
    assertCurrent();
    if (checked.some((file, index) => file !== paths[index]))
      fail('SCOPE_DENIED', 'The upload workspace changed during the action.');
    return checked;
  };
  const progress = (state: BrowserUploadProgress['state']) =>
    ctx.onUpload?.({ state, files: paths.map(p => path.basename(p)), total: paths.length });
  const pageUrl = typeof ctx.page?.url === 'function' ? ctx.page.url() : '';
  const geminiRecipe = pageUrl ? webAiRecipe(pageUrl) : undefined;
  const effectiveStep: BrowserActionStepInput =
    step.action === 'drop_files' && geminiRecipe?.site === 'gemini' && (!step.upload_mode || step.upload_mode === 'auto' || step.upload_mode === 'drop')
      ? { ...step, action: 'upload', upload_mode: 'paste', selector: geminiRecipe.editor, ref: undefined, point: undefined }
      : step;
  const mode = effectiveStep.action === 'drop_files' && (!effectiveStep.upload_mode || effectiveStep.upload_mode === 'auto')
    ? 'drop' : effectiveStep.upload_mode ?? 'auto';
  if (!paths.length && (effectiveStep.action === 'drop_files' || mode === 'drop' || mode === 'paste'))
    fail('INVALID_REQUEST', 'Provide at least one path to drop or paste.');
  const target = await resolveTarget(ctx, effectiveStep.ref || effectiveStep.selector || effectiveStep.point ? effectiveStep : {
    selector: mode === 'drop' || mode === 'paste' ? 'body' : 'input[type=file]',
  }, true);
  let handle: ElementHandle<Element> | null;
  if (target.kind === 'point') {
    const hit = await ctx.page.evaluateHandle(({ x, y }) => document.elementFromPoint(x, y), target.point);
    handle = hit.asElement();
    if (!handle) await hit.dispose();
  } else {
    handle = target.kind === 'element' ? target.handle : await target.locator.elementHandle({ timeout });
  }
  if (!handle) fail('ELEMENT_NOT_ACTIONABLE', 'Missing upload target.');
  progress('uploading');
  try {
    await glide(ctx, step, { kind: 'element', handle });
    assertCurrent();
    if (mode === 'auto' || mode === 'input') {
      const input = await handle.evaluateHandle(el => {
        if (el.matches('input[type=file]')) return el;
        const label = el.closest('label');
        if (label?.control?.matches('input[type=file]')) return label.control;
        const matches = el.querySelectorAll('input[type=file]');
        if (matches.length === 1) return matches[0]!;
        if (el.matches('button, [role=button], label')) {
          const siblings = el.parentElement?.querySelectorAll('input[type=file]');
          if (siblings?.length === 1 && el.parentElement !== document.body) return siblings[0]!;
        }
        return null;
      });
      try {
        const field = input.asElement();
        if (field) {
          await field.setInputFiles(await recheckPaths(), { timeout });
          progress('done');
          await ctx.visual?.showVisualCursor({ mode: 'upload', label: '已上传' });
          return;
        }
      } finally {
        await input.dispose().catch(() => {});
      }
      if (mode === 'input') fail('ELEMENT_NOT_ACTIONABLE', 'No unique input[type=file] at target.');
    }
    const chooser = mode === 'file_chooser' || (mode === 'auto' &&
      await handle.evaluate(el => Boolean(el.closest('button,[role=button],label,input[type=button]'))));
    if (chooser) {
      assertCurrent();
      // Attach before clicking. Never retry an ambiguous click by sending a second drop.
      const [picker] = await Promise.all([
        ctx.page.waitForEvent('filechooser', { timeout }),
        handle.click({ timeout }),
      ]);
      await picker.setFiles(await recheckPaths(), { timeout });
    } else {
      if (!paths.length) fail('INVALID_REQUEST', 'Provide paths for a drop zone.');
      const paste = mode === 'paste' || (mode === 'auto' && await handle.evaluate(el =>
        (el instanceof HTMLElement && el.isContentEditable) || el.matches('textarea, input[type=text]')));
      await dispatchComposerFiles(handle, paths.length, paste, assertCurrent, async staging => {
        await staging.setInputFiles(await recheckPaths(), { timeout });
      });
    }
    progress('done');
    await ctx.visual?.showVisualCursor({ mode: 'upload', label: '已上传' });
  } catch (error) {
    progress('error');
    await ctx.visual?.showVisualCursor({ mode: 'upload', label: '上传失败', targetBox: null });
    throw error;
  } finally {
    await handle.dispose().catch(() => {});
  }
}

async function waitForStable(ctx: BrowserActionExecutionContext, step: BrowserActionStepInput, timeout: number) {
  const deadline = Date.now() + timeout;
  const stableMs = step.stable_ms ?? 1500;
  const element = step.ref ? (await ctx.ax.resolveRef(ctx.page, step.ref, ctx.docEpoch())).element : null;
  if (step.ref && !element) fail('ELEMENT_NOT_ACTIONABLE', 'No text target for this ref.');
  const matchedRecipe =
    !element && step.selector && ctx.webAiRecipe
      ? matchWebAiRecipeField(ctx.webAiRecipe, step.selector)
      : null;
  const staticTarget =
    element ?? (matchedRecipe ? null : ctx.page.locator(step.selector ?? 'body').last());
  let previous = '';
  let changed = Date.now();
  let wasStreaming = false;
  let sawTarget = Boolean(staticTarget);
  try {
    while (Date.now() < deadline) {
      ctx.assertControl?.();
      if (ctx.observer.getPendingDialog()) fail('BROWSER_DIALOG_PENDING', 'Resolve the dialog before waiting.');
      const visible = step.stop_selector
        ? await hasVisibleSelectorMatch(ctx.page, step.stop_selector)
        : false;
      let activeTarget: ElementHandle<Element> | Locator | null = staticTarget;
      if (!activeTarget && step.selector) {
        const resolved = await resolveVisibleWebAiLocator(
          ctx.page,
          step.selector,
          matchedRecipe?.field ?? 'response',
        );
        activeTarget = resolved.locator;
        if (activeTarget) sawTarget = true;
      }
      // A long locator auto-wait would keep an owner takeover queued until timeout.
      let value = '';
      if (activeTarget) {
        try {
          value = await activeTarget.innerText({ timeout: Math.max(1, Math.min(250, deadline - Date.now())) });
        } catch (error) {
          if (error instanceof Error && error.name === 'TimeoutError') {
            previous = '';
            continue;
          }
          throw error;
        }
      }
      const now = Date.now();
      if (value !== previous || visible) changed = now;
      previous = value;
      if (value.trim() && (!step.wait_text || value.includes(step.wait_text)) &&
          !visible && (wasStreaming || now - changed >= stableMs)) {
        ctx.assertControl?.();
        const final_text = truncateUtf8(value, MAX_EVAL_JSON_BYTES);
        return { final_text, final_text_truncated: final_text !== value };
      }
      wasStreaming ||= visible;
      await new Promise(resolve => setTimeout(resolve, Math.min(100, stableMs, Math.max(1, deadline - now))));
    }
    if (ctx.webAiRecipe && step.selector && !sawTarget) {
      return failWithRecipeFallback(
        ctx.webAiRecipe,
        step.selector,
        matchedRecipe?.field ?? null,
        'no_matching_element',
        'TIMEOUT',
      );
    }
    return fail('TIMEOUT', 'The text did not stabilize before timeout.');
  } finally {
    await element?.dispose().catch(() => {});
  }
}

async function writeText(ctx: BrowserActionExecutionContext, step: BrowserActionStepInput, timeout: number) {
  const value = (step.value ?? '').replace(/\r\n?/g, '\n');
  const target = await resolveTarget(ctx, step, false);
  if (target.kind === 'point') fail('INVALID_REQUEST', 'Expected a text field.');
  const field: ElementHandle<Element> = target.kind === 'element' ? target.handle : await target.locator.elementHandle({ timeout });
  try {
    await glide(ctx, step, { kind: 'element', handle: field });
    const editable = await field.evaluate(el => el instanceof HTMLElement && el.isContentEditable);
    if (!editable) {
      if (step.action === 'fill') return await field.fill(value, { timeout });
      await field.click({ timeout });
      if (step.clear) await field.fill('', { timeout });
      if (value.includes('\n')) await ctx.page.keyboard.insertText(value);
      else if (value) await ctx.page.keyboard.type(value);
      return;
    }
    // Preserve the editor's model and event handlers. Native text insertion delivers
    // beforeinput/input to the editing host without generating an Enter keydown.
    await field.focus();
    const replace = step.action === 'fill' || step.clear === true;
    await field.evaluate((el, replace) => {
      if (!(el instanceof HTMLElement) || !el.isContentEditable) throw Error('Editor detached.');
      const selection = el.ownerDocument.getSelection();
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      if (!replace) range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
    }, replace);
    ctx.assertControl?.();
    if (value.includes('\n')) {
      // Chromium splits <p> into paragraphs on literal LF, which serializes as two
      // newlines. Insert soft breaks through the native editing pipeline instead.
      const inserted = await field.evaluate((el, text) => {
        const doc = el.ownerDocument;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!el.contains(doc.getSelection()?.anchorNode ?? null)) return false;
          if (i && !doc.execCommand('insertLineBreak')) return false;
          if (lines[i] && !doc.execCommand('insertText', false, lines[i])) return false;
        }
        return true;
      }, value);
      if (!inserted) fail('BROWSER_EFFECT_UNKNOWN', 'The editor interrupted multiline insertion. Check the text before retrying.');
    } else if (value) await ctx.page.keyboard.insertText(value);
    else if (replace) await field.fill('', { timeout });
  } finally {
    await field.dispose().catch(() => {});
  }
}

async function withModifiers<T>(
  page: Page,
  modifiers: BrowserKeyModifier[] | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (!modifiers?.length) return work();
  for (const mod of modifiers) await page.keyboard.down(mod);
  try {
    return await work();
  } finally {
    for (const mod of [...modifiers].reverse()) {
      await page.keyboard.up(mod).catch(() => {});
    }
  }
}

async function raceWithDialog(
  observer: BrowserObserver,
  work: () => Promise<unknown>,
  timeoutMs = 10_000,
): Promise<void> {
  let unsubscribe = () => {};
  let dialogOpened = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dialogPromise = new Promise<void>((resolve) => {
    unsubscribe = observer.onDialogOpened(() => {
      dialogOpened = true;
      resolve();
    });
  });
  const deadlinePromise = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new CrossnodeError('TIMEOUT', `Browser action timed out after ${timeoutMs}ms.`)),
      Math.max(timeoutMs + 2000, 10_000),
    );
    timer.unref?.();
  });
  const actionPromise = work();
  // Prevent unhandled rejection if a synchronous JS modal dialog preempts the Playwright round-trip.
  actionPromise.catch(() => {});
  try {
    await Promise.race([actionPromise, dialogPromise, deadlinePromise]);
    if (!dialogOpened) {
      await actionPromise;
    }
  } finally {
    unsubscribe();
    if (timer) clearTimeout(timer);
  }
}

export async function executeBrowserStep(
  ctx: BrowserActionExecutionContext,
  step: BrowserActionStepInput,
): Promise<void | { final_text: string; final_text_truncated: boolean }> {
  const timeout = step.timeout_ms ?? (step.wait_state === 'stable' ? 60_000 : 5000);
  if (ctx.visual) ctx = { ...ctx, visualDeadline: Date.now() + timeout };
  let dispatched = false;
  let handleToDispose: ElementHandle<Element> | undefined;

  try {
    if (step.action === 'dialog') {
      dispatched = true;
      await ctx.observer.resolveDialog(step.accept !== false, step.value);
      await ctx.visual?.showThinkingCursor();
      return;
    }

    if (ctx.observer.getPendingDialog()) {
      fail(
        'BROWSER_DIALOG_PENDING',
        'A JavaScript modal dialog (alert/confirm/prompt) is currently blocking the page. Resolve it first with browser_action({ action: "dialog", accept: true|false, value?: "..." }).',
      );
    }

    if (step.action === 'wait_for') {
      await glide(ctx, step);
      if (step.wait_state === 'stable') return await waitForStable(ctx, step, timeout);
      if (step.wait_state === 'network_idle') {
        await ctx.page.waitForLoadState('networkidle', { timeout });
        return;
      }
      if (step.wait_url) {
        const needle = step.wait_url;
        await ctx.page.waitForURL((url) => url.href.includes(needle), { timeout });
        return;
      }
      if (step.wait_text) {
        await ctx.page.getByText(step.wait_text).first().waitFor({
          state: step.wait_state === 'hidden' || step.wait_state === 'detached' ? step.wait_state : 'visible',
          timeout,
        });
        return;
      }
      if (step.selector) {
        const desiredState =
          (step.wait_state as 'visible' | 'hidden' | 'attached' | 'detached' | undefined) ?? 'visible';
        const matchedRecipe =
          desiredState === 'visible' && ctx.webAiRecipe
            ? matchWebAiRecipeField(ctx.webAiRecipe, step.selector)
            : null;
        if (matchedRecipe && ctx.webAiRecipe) {
          const deadline = Date.now() + timeout;
          let lastAttached = 0;
          while (Date.now() < deadline) {
            ctx.assertControl?.();
            const resolved = await resolveVisibleWebAiLocator(
              ctx.page,
              step.selector,
              matchedRecipe.field,
            );
            lastAttached = resolved.totalAttached;
            if (resolved.locator) return;
            await new Promise((resolve) =>
              setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))),
            );
          }
          failWithRecipeFallback(
            ctx.webAiRecipe,
            step.selector,
            matchedRecipe.field,
            lastAttached > 0 ? 'only_hidden_elements' : 'no_matching_element',
            'TIMEOUT',
          );
        }
        await ctx.page.locator(step.selector).first().waitFor({
          state: desiredState,
          timeout,
        });
        return;
      }
      if (step.ref) {
        const resolved = await ctx.ax.resolveRef(ctx.page, step.ref, ctx.docEpoch());
        handleToDispose = resolved.element ?? undefined;
        if (handleToDispose) {
          const desired = step.wait_state ?? 'visible';
          if (desired === 'visible' || desired === 'hidden') {
            await handleToDispose.waitForElementState(desired, { timeout });
          }
        }
        return;
      }
      let wait: ReturnType<typeof setTimeout> | undefined;
      try {
        await raceWithDialog(ctx.observer, () => new Promise<void>(resolve => {
          wait = setTimeout(resolve, Math.min(timeout, 15000));
        }), timeout);
      } finally {
        clearTimeout(wait);
      }
      if (ctx.observer.getPendingDialog()) fail('BROWSER_DIALOG_PENDING', 'Resolve the dialog before waiting.');
      return;
    }

    if (step.action === 'scroll') {
      const dx = step.delta_x ?? 0;
      const dy = step.delta_y ?? 480;
      if (step.ref || step.selector || step.point) {
        const center = await resolveCenter(ctx, step);
        await glide(ctx, step, { kind: 'point', point: center });
        dispatched = true;
        await raceWithDialog(
          ctx.observer,
          async () => {
            await ctx.page.mouse.move(center.x, center.y);
            await ctx.page.mouse.wheel(dx, dy);
          },
          timeout,
        );
      } else {
        await glide(ctx, step);
        dispatched = true;
        await raceWithDialog(ctx.observer, () => ctx.page.mouse.wheel(dx, dy), timeout);
      }
      return;
    }

    if (step.action === 'drag') {
      const from = await resolveCenter(ctx, step);
      await glide(ctx, step, { kind: 'point', point: from });
      const to = await resolveCenter(ctx, {
        ref: step.target_ref,
        selector: step.target_selector,
        point: step.target_point,
      });
      dispatched = true;
      await raceWithDialog(
        ctx.observer,
        async () => {
          await ctx.page.mouse.move(from.x, from.y);
          await ctx.page.mouse.down();
          try {
            await Promise.all([
              glide(ctx, step, { kind: 'point', point: to }, true),
              ctx.page.mouse.move(to.x, to.y, { steps: 10 }),
            ]);
          } finally {
            await ctx.page.mouse.up();
          }
        },
        timeout,
      );
      return;
    }

    if (step.action === 'upload' || step.action === 'drop_files') {
      dispatched = true;
      await uploadFiles(ctx, step, timeout);
      return;
    }

    if (step.action === 'click' || step.action === 'dblclick') {
      const target = await resolveTarget(ctx, step, true);
      if (target.kind === 'element') handleToDispose = target.handle;
      await glide(ctx, step, target);
      const clickOpts = {
        button: step.button ?? 'left',
        clickCount: step.action === 'dblclick' ? 2 : (step.click_count ?? 1),
        modifiers: step.modifiers,
        timeout,
      };
      if (target.kind === 'point') {
        dispatched = true;
        await raceWithDialog(
          ctx.observer,
          () =>
            withModifiers(ctx.page, step.modifiers, async () => {
              await ctx.page.mouse.click(target.point.x, target.point.y, {
                button: clickOpts.button,
                clickCount: clickOpts.clickCount,
              });
            }),
          timeout,
        );
      } else if (target.kind === 'element') {
        await target.handle.scrollIntoViewIfNeeded({ timeout: Math.min(timeout, 2000) }).catch(() => {});
        dispatched = true;
        await raceWithDialog(ctx.observer, () => target.handle.click(clickOpts), timeout);
      } else {
        await target.locator.scrollIntoViewIfNeeded({ timeout: Math.min(timeout, 2000) }).catch(() => {});
        dispatched = true;
        await raceWithDialog(ctx.observer, () => target.locator.click(clickOpts), timeout);
      }
      return;
    }

    if (step.action === 'hover') {
      const target = await resolveTarget(ctx, step, true);
      if (target.kind === 'element') handleToDispose = target.handle;
      await glide(ctx, step, target);
      if (target.kind === 'point') {
        dispatched = true;
        await raceWithDialog(ctx.observer, () => ctx.page.mouse.move(target.point.x, target.point.y), timeout);
      } else if (target.kind === 'element') {
        await target.handle.scrollIntoViewIfNeeded({ timeout: Math.min(timeout, 2000) }).catch(() => {});
        dispatched = true;
        await raceWithDialog(
          ctx.observer,
          () => target.handle.hover({ modifiers: step.modifiers, timeout }),
          timeout,
        );
      } else {
        await target.locator.scrollIntoViewIfNeeded({ timeout: Math.min(timeout, 2000) }).catch(() => {});
        dispatched = true;
        await raceWithDialog(
          ctx.observer,
          () => target.locator.hover({ modifiers: step.modifiers, timeout }),
          timeout,
        );
      }
      return;
    }

    if (step.action === 'fill' || step.action === 'type') {
      dispatched = true;
      await raceWithDialog(ctx.observer, async () => {
        if (step.action === 'type' && !step.ref && !step.selector) {
          await glide(ctx, step);
          const value = (step.value ?? '').replace(/\r\n?/g, '\n');
          if (value.includes('\n')) await ctx.page.keyboard.insertText(value);
          else if (value) await ctx.page.keyboard.type(value);
        } else {
          await writeText(ctx, step, timeout);
        }
      }, timeout);
      return;
    }

    if (step.action === 'select') {
      const target = await resolveTarget(ctx, step, false);
      if (target.kind === 'element') handleToDispose = target.handle;
      await glide(ctx, step, target);
      const val = step.value ?? '';
      if (target.kind === 'element') {
        dispatched = true;
        await raceWithDialog(ctx.observer, () => target.handle.selectOption(val, { timeout }), timeout);
      } else if (target.kind === 'locator') {
        dispatched = true;
        await raceWithDialog(ctx.observer, () => target.locator.selectOption(val, { timeout }), timeout);
      }
      return;
    }

    if (step.action === 'check' || step.action === 'uncheck') {
      const target = await resolveTarget(ctx, step, false);
      if (target.kind === 'element') handleToDispose = target.handle;
      await glide(ctx, step, target);
      if (target.kind === 'element') {
        dispatched = true;
        await raceWithDialog(
          ctx.observer,
          () => (step.action === 'check' ? target.handle.check({ timeout }) : target.handle.uncheck({ timeout })),
          timeout,
        );
      } else if (target.kind === 'locator') {
        dispatched = true;
        await raceWithDialog(
          ctx.observer,
          () => (step.action === 'check' ? target.locator.check({ timeout }) : target.locator.uncheck({ timeout })),
          timeout,
        );
      }
      return;
    }

    if (step.action === 'press') {
      const key = step.value ?? 'Enter';
      const combo = step.modifiers?.length ? `${step.modifiers.join('+')}+${key}` : key;
      if (step.ref || step.selector) {
        const target = await resolveTarget(ctx, step, false);
        if (target.kind === 'element') handleToDispose = target.handle;
        await glide(ctx, step, target);
        if (target.kind === 'element') {
          dispatched = true;
          await raceWithDialog(ctx.observer, () => target.handle.press(combo, { timeout }), timeout);
        } else if (target.kind === 'locator') {
          dispatched = true;
          await raceWithDialog(ctx.observer, () => target.locator.press(combo, { timeout }), timeout);
        }
      } else {
        await glide(ctx, step);
        dispatched = true;
        await raceWithDialog(ctx.observer, () => ctx.page.keyboard.press(combo), timeout);
      }
      return;
    }
  } catch (error) {
    classifyActionFailure(error, dispatched);
  } finally {
    if (step.action === 'wait_for' && !ctx.observer.getPendingDialog()) await ctx.visual?.showThinkingCursor();
    if (handleToDispose) {
      await handleToDispose.dispose().catch(() => {});
    }
  }
}

function truncateUtf8(str: string, maxBytes: number): string {
  const buf = Buffer.from(str, 'utf8');
  if (buf.byteLength <= maxBytes) return str;
  // Slice safely at UTF-8 byte boundary
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

export async function executeBrowserEval(
  page: Page,
  input: BrowserEvalInput,
  observer?: BrowserObserver,
): Promise<BrowserEvalResult> {
  if (observer?.getPendingDialog()) {
    fail(
      'BROWSER_DIALOG_PENDING',
      'A JavaScript modal dialog is blocking page execution. Resolve it with browser_action({ action: "dialog" }) first.',
    );
  }
  const timeoutMs = Math.max(100, Math.min(10_000, input.timeout_ms ?? 5000));
  const awaitPromise = input.await_promise !== false;
  const startedAt = Date.now();

  const wrappedExpr = `(async () => {
    const __res = await (async () => (${input.expression}))();
    const __kind = __res === null ? 'null' : Array.isArray(__res) ? 'array' : typeof __res;
    if (__res === undefined) return { type: 'undefined', json: 'null', truncated: false };
    let __json;
    try {
      __json = JSON.stringify(__res);
      if (__json === undefined) __json = 'null';
    } catch {
      __json = JSON.stringify(String(__res));
    }
    const __maxChars = ${MAX_EVAL_JSON_BYTES};
    if (__json.length > __maxChars) {
      return { type: __kind, json: __json.slice(0, __maxChars), truncated: true };
    }
    return { type: __kind, json: __json, truncated: false };
  })()`;

  const syncWrappedExpr = `(() => {
    const __res = (${input.expression});
    const __kind = __res === null ? 'null' : Array.isArray(__res) ? 'array' : typeof __res;
    if (__res === undefined) return { type: 'undefined', json: 'null', truncated: false };
    let __json;
    try {
      __json = JSON.stringify(__res);
      if (__json === undefined) __json = 'null';
    } catch {
      __json = JSON.stringify(String(__res));
    }
    const __maxChars = ${MAX_EVAL_JSON_BYTES};
    if (__json.length > __maxChars) {
      return { type: __kind, json: __json.slice(0, __maxChars), truncated: true };
    }
    return { type: __kind, json: __json, truncated: false };
  })()`;

  let cdp: CDPSession | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubDialog = () => {};
  try {
    const ctx = typeof page.context === 'function' ? page.context() : undefined;
    if (ctx && typeof ctx.newCDPSession === 'function') {
      cdp = await ctx.newCDPSession(page);
      const evalPromise = cdp.send('Runtime.evaluate', {
        expression: awaitPromise ? wrappedExpr : syncWrappedExpr,
        awaitPromise,
        returnByValue: true,
        timeout: timeoutMs,
      });
      evalPromise.catch(() => {});
      const dialogRace = observer
        ? new Promise<never>((_, reject) => {
            unsubDialog = observer.onDialogOpened(() => {
              reject(
                new CrossnodeError(
                  'BROWSER_DIALOG_PENDING',
                  'Expression triggered a JavaScript modal dialog. Resolve it with browser_action({ action: "dialog" }).',
                ),
              );
            });
          })
        : new Promise<never>(() => {});
      const timeoutRace = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void cdp?.send('Runtime.terminateExecution').catch(() => {});
          reject(new CrossnodeError('TIMEOUT', `browser_eval timed out after ${timeoutMs}ms.`));
        }, timeoutMs + 250);
        timer.unref?.();
      });
      const evaluated = await Promise.race([evalPromise, dialogRace, timeoutRace]);
      if (evaluated.exceptionDetails) {
        const desc =
          evaluated.exceptionDetails.exception?.description ??
          evaluated.exceptionDetails.text ??
          'Uncaught exception';
        if (/execution was terminated/i.test(desc)) {
          fail('TIMEOUT', `browser_eval timed out after ${timeoutMs}ms.`);
        }
        return fail('INVALID_REQUEST', `browser_eval failed: ${desc.slice(0, 500)}`);
      }
      const raw = (evaluated.result?.value ?? { type: 'undefined', json: 'null', truncated: false }) as {
        type: string;
        json: string;
        truncated: boolean;
      };
      const byteLen = Buffer.byteLength(raw.json, 'utf8');
      if (raw.truncated || byteLen > MAX_EVAL_JSON_BYTES) {
        return {
          value: truncateUtf8(raw.json, MAX_EVAL_JSON_BYTES),
          type: raw.type,
          truncated: true,
        };
      }
      return {
        value: JSON.parse(raw.json),
        type: raw.type,
        truncated: false,
      };
    }

    // Fallback for mocked pages without CDP session support.
    const raw = await Promise.race([
      page.evaluate(
        async ({ expr, awaitResult }) => {
          // eslint-disable-next-line no-new-func -- fallback evaluator when a mocked page lacks CDP Runtime.evaluate
          const fn = new Function(`"use strict"; return (${expr});`);
          let result = fn();
          if (awaitResult && result && typeof (result as PromiseLike<unknown>).then === 'function') {
            result = await result;
          }
          const kind = result === null ? 'null' : Array.isArray(result) ? 'array' : typeof result;
          if (result === undefined) return { type: 'undefined', json: 'null', truncated: false };
          try {
            const json = JSON.stringify(result);
            return { type: kind, json: json === undefined ? 'null' : json, truncated: false };
          } catch {
            return { type: kind, json: JSON.stringify(String(result)), truncated: false };
          }
        },
        { expr: input.expression, awaitResult: awaitPromise },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new CrossnodeError('TIMEOUT', `browser_eval timed out after ${timeoutMs}ms.`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
    const byteLen = Buffer.byteLength(raw.json, 'utf8');
    if (byteLen > MAX_EVAL_JSON_BYTES) {
      return {
        value: truncateUtf8(raw.json, MAX_EVAL_JSON_BYTES),
        type: raw.type,
        truncated: true,
      };
    }
    return {
      value: JSON.parse(raw.json),
      type: raw.type,
      truncated: false,
    };
  } catch (error) {
    if (error instanceof CrossnodeError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    if (/Timeout|terminated/i.test(msg) || (/Internal error/i.test(msg) && Date.now() - startedAt >= timeoutMs - 50)) {
      fail('TIMEOUT', `browser_eval timed out after ${timeoutMs}ms.`);
    }
    return fail('INVALID_REQUEST', `browser_eval failed: ${msg.slice(0, 500)}`);
  } finally {
    unsubDialog();
    if (timer) clearTimeout(timer);
    if (cdp) await cdp.detach().catch(() => {});
  }
}

export async function captureSmartScreenshot(
  page: Page,
  ax: BrowserAxTracker,
  docEpoch: number,
  options: BrowserScreenshotOptions,
  maxBytes: number,
): Promise<BrowserSmartScreenshotResult> {
  const format = options.format ?? 'auto';
  const fullPage = Boolean(options.full_page);

  let elementHandle: ElementHandle<Element> | undefined;
  let locator: Locator | undefined;
  if (options.ref) {
    const resolved = await ax.resolveRef(page, options.ref, docEpoch);
    if (!resolved.element) {
      fail('ELEMENT_NOT_ACTIONABLE', `Element ref "${options.ref}" cannot be screenshotted.`);
    }
    elementHandle = resolved.element;
  } else if (options.selector) {
    locator = page.locator(options.selector);
    if ((await locator.count()) !== 1) {
      fail('INVALID_REQUEST', 'Screenshot selector must match exactly one element.');
    }
  }

  const take = async (type: 'png' | 'jpeg', quality?: number): Promise<Buffer> => {
    const opts = type === 'jpeg' ? { type, quality: quality ?? 85 } : { type };
    if (elementHandle) return elementHandle.screenshot(opts);
    if (locator) return locator.screenshot(opts);
    return page.screenshot({ ...opts, fullPage });
  };

  let overlay: ElementHandle<HTMLDivElement> | undefined;
  try {
    if (options.annotate_refs) {
      if (elementHandle) await elementHandle.scrollIntoViewIfNeeded();
      if (locator) await locator.scrollIntoViewIfNeeded();
      const snapshot = await ax.capture(page, docEpoch, { detail: 'compact', max_elements: 160, preserveDiffBase: true });
      const marks = snapshot.refs.flatMap(({ ref, bbox }) =>
        bbox && bbox.width > 0 && bbox.height > 0 ? [{ ref, x: bbox.x, y: bbox.y }] : []);
      overlay = await page.evaluateHandle(marks => {
        const layer = document.createElement('div');
        layer.setAttribute('aria-hidden', 'true');
        layer.style.cssText = 'all:initial;position:absolute;left:0;top:0;pointer-events:none;z-index:2147483647';
        const shadow = layer.attachShadow({ mode: 'closed' });
        for (const mark of marks) {
          const badge = document.createElement('span');
          badge.textContent = mark.ref;
          badge.style.cssText = 'position:absolute;background:#111;color:#fff700;border:1px solid white;border-radius:3px;padding:1px 3px;font:bold 12px/14px monospace';
          badge.style.left = Math.max(0, mark.x + scrollX) + 'px';
          badge.style.top = Math.max(0, mark.y + scrollY) + 'px';
          shadow.append(badge);
        }
        document.documentElement.append(layer);
        return layer;
      }, marks);
    }
    if (format === 'jpeg') {
      const q = options.quality ?? 85;
      const bytes = await take('jpeg', q);
      if (bytes.byteLength <= maxBytes) {
        return { bytes, mime_type: 'image/jpeg', compressed: true };
      }
      for (const fallbackQ of [70, 50, 35]) {
        if (fallbackQ >= q) continue;
        const smaller = await take('jpeg', fallbackQ);
        if (smaller.byteLength <= maxBytes) {
          return { bytes: smaller, mime_type: 'image/jpeg', compressed: true };
        }
      }
      fail('OUTPUT_LIMIT', 'Browser screenshot exceeds 1 MiB even after JPEG compression.');
    }

    const AUTO_PNG_SOFT_LIMIT = 384 * 1024;
    const png = await take('png');
    if (format === 'png') {
      if (png.byteLength > maxBytes) {
        fail('OUTPUT_LIMIT', 'PNG screenshot exceeds 1 MiB. Use format:"auto" or "jpeg".');
      }
      return { bytes: png, mime_type: 'image/png', compressed: false };
    }
    if (png.byteLength <= Math.min(AUTO_PNG_SOFT_LIMIT, maxBytes)) {
      return { bytes: png, mime_type: 'image/png', compressed: false };
    }
    if (png.byteLength <= maxBytes) {
      // format === 'auto' and PNG is between 384 KB and 1 MiB: prefer quality-85 JPEG when smaller.
      const softJpeg = await take('jpeg', options.quality ?? 85);
      if (softJpeg.byteLength < png.byteLength && softJpeg.byteLength <= maxBytes) {
        return { bytes: softJpeg, mime_type: 'image/jpeg', compressed: true };
      }
      return { bytes: png, mime_type: 'image/png', compressed: false };
    }

    // format === 'auto' and PNG exceeded maxBytes: progressively compress as JPEG in strictly descending quality.
    const startQ = options.quality ?? 85;
    const qualityLadder = [startQ, ...[72, 55, 38, 25].filter((q) => q < startQ)];
    for (const q of qualityLadder) {
      const jpeg = await take('jpeg', q);
      if (jpeg.byteLength <= maxBytes) {
        return { bytes: jpeg, mime_type: 'image/jpeg', compressed: true };
      }
    }
    return fail('OUTPUT_LIMIT', 'Browser screenshot exceeds 1 MiB even after progressive JPEG compression.');
  } finally {
    if (overlay) {
      await overlay.evaluate(el => el.remove()).catch(() => {});
      await overlay.dispose().catch(() => {});
    }
    if (elementHandle) await elementHandle.dispose().catch(() => {});
  }
}

export interface SendSubmissionInspection {
  isSend: boolean;
  summary: string;
  promptPreview: string;
}

const SEND_LABEL_RE = /\b(?:send|submit|ask|run|execute|generate)\b|发送|提交|运行|执行|生成/i;

async function readEditorPromptPreview(page: Page, editorSelector: string): Promise<string> {
  if (typeof page.evaluate !== 'function') return '';
  try {
    const preview = await page.evaluate((selector: string) => {
      try {
        const nodes = Array.from(document.querySelectorAll(selector));
        for (const node of nodes) {
          const el = node as HTMLElement & { value?: string };
          const text = typeof el.value === 'string' ? el.value : (el.innerText ?? el.textContent ?? '');
          const trimmed = text.trim();
          if (trimmed) return trimmed.slice(0, 400);
        }
      } catch {
        // Ignore invalid selector or detached frame.
      }
      return '';
    }, editorSelector);
    return typeof preview === 'string' ? preview.trim().slice(0, 400) : '';
  } catch {
    return '';
  }
}

/**
 * Inspects whether a browser action submits/sends a prompt on a guarded Web AI Hub site
 * (e.g. clicking the send button or pressing Enter/Ctrl+Enter/Meta+Enter without Shift).
 */
export async function inspectSendSubmission(
  page: Page,
  ax: BrowserAxTracker,
  docEpoch: number,
  step: BrowserActionStepInput,
  recipe: Pick<WebAiRecipe, 'site' | 'editor' | 'send'>,
): Promise<SendSubmissionInspection> {
  if (step.action !== 'press' && step.action !== 'click' && step.action !== 'dblclick') {
    return { isSend: false, summary: '', promptPreview: '' };
  }

  let isSend = false;
  let summary = '';

  if (step.action === 'press') {
    const key = (step.value ?? 'Enter').trim() || 'Enter';
    const normalized = key.toLowerCase();
    const mods = new Set(step.modifiers ?? []);
    const isEnter =
      normalized === 'enter' ||
      normalized === 'numpadenter' ||
      normalized.endsWith('+enter') ||
      normalized.endsWith('+numpadenter');
    const isShiftEnter = mods.has('Shift') || normalized.includes('shift+');
    if (isEnter && !isShiftEnter) {
      isSend = true;
      const chord = mods.size ? [...mods, key].join('+') : key || 'Enter';
      summary = `Press ${chord} to submit on ${recipe.site}`;
    }
  } else {
    let targetLabel = '';
    const inspectElement = async (
      runCheck: () => Promise<{ matched: boolean; label: string }>,
    ) => {
      try {
        const res = await runCheck();
        if (res.matched) isSend = true;
        if (res.label) targetLabel = res.label;
      } catch {
        // Fallback to heuristic checks below.
      }
    };

    if (step.ref) {
      try {
        const resolved = await ax.resolveRef(page, step.ref, docEpoch);
        try {
          const role = (resolved.entry.role ?? '').toLowerCase();
          const name = (resolved.entry.name ?? '').trim();
          if (name) targetLabel = name;
          if ((role === 'button' || role === 'link' || role === 'menuitem') && SEND_LABEL_RE.test(name)) {
            isSend = true;
          }
          if (!isSend && resolved.element && typeof resolved.element.evaluate === 'function') {
            await inspectElement(() =>
              resolved.element!.evaluate(
                (el, sendSel) => {
                  const safeMatches = (node: Element, sel: string) => {
                    try { return node.matches(sel) || Boolean(node.closest(sel)); } catch { return false; }
                  };
                  const btn = el.closest('button, [role="button"], input[type="submit"]') ?? el;
                  const typeAttr = (btn.getAttribute('type') ?? '').toLowerCase();
                  const label = [
                    btn.getAttribute('aria-label'),
                    btn.getAttribute('title'),
                    btn.getAttribute('data-testid'),
                    btn.textContent,
                  ]
                    .filter(Boolean)
                    .join(' ')
                    .trim();
                  const isSubmit =
                    (btn.tagName === 'BUTTON' || btn.tagName === 'INPUT') && typeAttr === 'submit';
                  const matched =
                    safeMatches(el, sendSel) ||
                    isSubmit ||
                    /\b(?:send|submit|ask|run|execute|generate)\b|发送|提交|运行|执行|生成/i.test(label);
                  return { matched, label: label.slice(0, 80) };
                },
                recipe.send,
              ),
            );
          }
        } finally {
          await resolved.element?.dispose().catch(() => {});
        }
      } catch {
        // Stale or unresolved ref will be handled normally by executeBrowserStep.
      }
    } else if (step.selector) {
      const sel = step.selector.trim();
      if (sel === recipe.send.trim() || SEND_LABEL_RE.test(sel) || /type\s*=\s*["']?submit/i.test(sel)) {
        isSend = true;
        targetLabel = sel.slice(0, 80);
      }
      if (!isSend && typeof page.locator === 'function') {
        await inspectElement(async () => {
          const loc = page.locator(sel).first();
          return loc.evaluate((el, sendSel) => {
            const safeMatches = (node: Element, s: string) => {
              try { return node.matches(s) || Boolean(node.closest(s)); } catch { return false; }
            };
            const btn = el.closest('button, [role="button"], input[type="submit"]') ?? el;
            const typeAttr = (btn.getAttribute('type') ?? '').toLowerCase();
            const label = [
              btn.getAttribute('aria-label'),
              btn.getAttribute('title'),
              btn.getAttribute('data-testid'),
              btn.textContent,
            ]
              .filter(Boolean)
              .join(' ')
              .trim();
            const isSubmit =
              (btn.tagName === 'BUTTON' || btn.tagName === 'INPUT') && typeAttr === 'submit';
            const matched =
              safeMatches(el, sendSel) ||
              isSubmit ||
              (Boolean(el.closest('button, [role="button"], input[type="submit"]')) &&
                /\b(?:send|submit|ask|run|execute|generate)\b|发送|提交|运行|执行|生成/i.test(label));
            return { matched, label: label.slice(0, 80) };
          }, recipe.send);
        });
      }
    } else if (step.point && typeof page.evaluate === 'function') {
      await inspectElement(() =>
        page.evaluate(
          ({ x, y, sendSel }) => {
            const el = document.elementFromPoint(x, y);
            if (!el) return { matched: false, label: '' };
            const safeMatches = (node: Element, s: string) => {
              try { return node.matches(s) || Boolean(node.closest(s)); } catch { return false; }
            };
            const btn = el.closest('button, [role="button"], input[type="submit"]');
            if (!btn) return { matched: safeMatches(el, sendSel), label: '' };
            const typeAttr = (btn.getAttribute('type') ?? '').toLowerCase();
            const label = [
              btn.getAttribute('aria-label'),
              btn.getAttribute('title'),
              btn.getAttribute('data-testid'),
              btn.textContent,
            ]
              .filter(Boolean)
              .join(' ')
              .trim();
            const isSubmit =
              (btn.tagName === 'BUTTON' || btn.tagName === 'INPUT') && typeAttr === 'submit';
            const matched =
              safeMatches(el, sendSel) ||
              isSubmit ||
              /\b(?:send|submit|ask|run|execute|generate)\b|发送|提交|运行|执行|生成/i.test(label);
            return { matched, label: label.slice(0, 80) };
          },
          { x: step.point!.x, y: step.point!.y, sendSel: recipe.send },
        ),
      );
    }

    if (isSend) {
      summary = `Click ${targetLabel ? `"${targetLabel}"` : 'send control'} on ${recipe.site}`;
    }
  }

  if (!isSend) return { isSend: false, summary: '', promptPreview: '' };
  const promptPreview = await readEditorPromptPreview(page, recipe.editor);
  return { isSend: true, summary, promptPreview };
}
