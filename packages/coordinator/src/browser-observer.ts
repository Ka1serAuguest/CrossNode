import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { BrowserContext, ConsoleMessage, Dialog, Download, Page, Request, Response } from 'playwright-core';
import { CrossnodeError, fail } from '../../contracts/src/index.ts';
import type { Files } from '../../p0-host/src/files.ts';
import { maxRpcAttachmentBytes } from './artifacts.ts';

const observedPages = new WeakSet<Page>();

async function discardDownload(download: Download) {
  await download.cancel().catch(() => {});
  await download.delete().catch(() => {});
}

// Popups, the profile anchor and pages between leases have no workspace authority.
export function guardUnobservedDownloads(context: BrowserContext) {
  context.on('download', download => {
    if (!observedPages.has(download.page())) void discardDownload(download);
  });
}

export interface BrowserConsoleEntry {
  seq: number;
  level: 'error' | 'warning';
  text: string;
  url?: string;
  line?: number;
  at: string;
}

export interface BrowserPageErrorEntry {
  seq: number;
  message: string;
  stack?: string;
  at: string;
}

export interface BrowserFailedRequestEntry {
  seq: number;
  method: string;
  url: string;
  resource_type: string;
  status?: number;
  failure?: string;
  at: string;
}

export interface BrowserPendingDialog {
  id: string;
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  default_value: string;
  opened_at: string;
}

export interface BrowserDownloadEntry {
  seq: number;
  filename: string;
  saved_path?: string;
  relative_path?: string;
  size_bytes?: number;
  url: string;
  status: 'saved' | 'denied' | 'failed';
  error?: string;
  at: string;
}

export interface BrowserDiagnosticsSummary {
  console_errors: BrowserConsoleEntry[];
  page_errors: BrowserPageErrorEntry[];
  failed_requests: BrowserFailedRequestEntry[];
  downloads?: BrowserDownloadEntry[];
  pending_dialog: BrowserPendingDialog | null;
  next_diag_seq: number;
  dropped: boolean;
}

interface StoredDialog {
  meta: BrowserPendingDialog;
  dialog: Dialog;
}

type TaggedDiagnostic =
  | { kind: 'console'; seq: number; entry: BrowserConsoleEntry }
  | { kind: 'page_error'; seq: number; entry: BrowserPageErrorEntry }
  | { kind: 'failed_request'; seq: number; entry: BrowserFailedRequestEntry }
  | { kind: 'download'; seq: number; entry: BrowserDownloadEntry };

const WINDOWS_RESERVED_BASENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const SECRET_DOWNLOAD_BASENAME_RE =
  /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|ed25519|ecdsa|dsa)|credentials(?:\..*)?)|\.(?:pem|key|p12|pfx)$/i;

export function sanitizeDownloadFilename(raw: string): string {
  const leaf = path.basename(String(raw ?? '').replaceAll('\\', '/')).trim();
  const cleaned = leaf
    .replace(/[\u0000-\u001F\u007F<>:"/\\|?*]+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  let base = cleaned || 'download.bin';
  if (
    WINDOWS_RESERVED_BASENAME_RE.test(base) ||
    SECRET_DOWNLOAD_BASENAME_RE.test(leaf) ||
    SECRET_DOWNLOAD_BASENAME_RE.test(base)
  ) {
    base = `download-${base.replace(/^\.+/, '')}`;
  }
  if (base.length <= 100) return base;
  const ext = path.extname(base).slice(0, 16);
  const stem = base.slice(0, Math.max(1, 100 - ext.length));
  return `${stem}${ext}`;
}

interface ActiveDownloadCapture {
  resolveFiles?: () => Promise<Files>;
  beforeWrite?: () => void;
  captured: BrowserDownloadEntry[];
  pending: Map<Download, Promise<void>>;
  remainingBytes: number;
  failed: boolean;
}

const RING_BUFFER_CAPACITY = 50;
const CONSOLE_TEXT_LIMIT = 500;
const PAGE_ERROR_MESSAGE_LIMIT = 1000;
const PAGE_ERROR_STACK_LIMIT = 2000;
const FAILURE_TEXT_LIMIT = 300;
const DIALOG_MESSAGE_LIMIT = 1000;
const DIALOG_DEFAULT_VALUE_LIMIT = 500;
const DEFAULT_SNAPSHOT_LIMIT = 20;

export function sanitizeText(raw: string, maxChars: number): string {
  // Strip non-printable ASCII control characters except tab and newline, normalize CRLF.
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

export function sanitizeDiagnosticUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      // Strip userinfo (credentials), query string secrets, and fragment.
      return `${parsed.origin}${parsed.pathname}`;
    }
    if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    }
    if (parsed.protocol === 'file:') {
      return `file://${parsed.pathname}`;
    }
    if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
      return `${parsed.protocol}[redacted]`;
    }
    return sanitizeText(`${parsed.protocol}//${parsed.host}${parsed.pathname}`, 300);
  } catch {
    // Strip query/hash/credentials heuristically for malformed URLs.
    const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
    const withoutAuth = withoutQuery.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]+@/, '$1');
    return sanitizeText(withoutAuth, 300);
  }
}

export function sanitizeEmbeddedUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'`<>)\]]+/gi, (match) => {
    let core = match;
    let suffix = '';
    // Preserve trailing V8 stack-frame :line:col (e.g. https://host/app.js?tok=1:42:15).
    const lineCol = /:(\d+):(\d+)$/.exec(core);
    if (lineCol) {
      suffix = lineCol[0];
      core = core.slice(0, -suffix.length);
    } else {
      const punct = /[.,;!?]+$/.exec(core);
      if (punct) {
        suffix = punct[0];
        core = core.slice(0, -suffix.length);
      }
    }
    return `${sanitizeDiagnosticUrl(core)}${suffix}`;
  });
}

function normalizeDialogType(raw: string): BrowserPendingDialog['type'] {
  if (raw === 'alert' || raw === 'confirm' || raw === 'prompt' || raw === 'beforeunload') {
    return raw;
  }
  return 'alert';
}

export class BrowserObserver {
  private readonly page: Page;
  private diagSeq = 0;
  private maxEvictedSeq = 0;
  private consoleEntries: BrowserConsoleEntry[] = [];
  private pageErrors: BrowserPageErrorEntry[] = [];
  private failedRequests: BrowserFailedRequestEntry[] = [];
  private downloadEntries: BrowserDownloadEntry[] = [];
  private readonly captures = new Set<ActiveDownloadCapture>();
  private readonly downloads = new Set<Download>();
  private pendingDialog: StoredDialog | null = null;
  private dialogWaiters = new Set<(dialog: BrowserPendingDialog) => void>();
  private disposed = false;

  private readonly onConsole: (msg: ConsoleMessage) => void;
  private readonly onPageError: (err: Error) => void;
  private readonly onRequestFailed: (req: Request) => void;
  private readonly onResponse: (res: Response) => void;
  private readonly onDialog: (dialog: Dialog) => void;
  private readonly onDownload: (download: Download) => void;

  constructor(page: Page) {
    this.page = page;

    this.onConsole = (msg: ConsoleMessage) => {
      if (this.disposed) return;
      const type = msg.type();
      if (type !== 'error' && type !== 'warning') return;
      const loc = msg.location();
      const sanitizedUrl = loc?.url ? sanitizeDiagnosticUrl(loc.url) : '';
      const entry: BrowserConsoleEntry = {
        seq: ++this.diagSeq,
        level: type,
        text: sanitizeText(sanitizeEmbeddedUrls(msg.text()), CONSOLE_TEXT_LIMIT),
        ...(sanitizedUrl ? { url: sanitizedUrl } : {}),
        ...(typeof loc?.lineNumber === 'number' && loc.lineNumber >= 0 && sanitizedUrl
          ? { line: loc.lineNumber }
          : {}),
        at: new Date().toISOString(),
      };
      this.pushRing(this.consoleEntries, entry);
    };

    this.onPageError = (err: Error) => {
      if (this.disposed) return;
      const message = sanitizeText(
        sanitizeEmbeddedUrls(err?.message || String(err)),
        PAGE_ERROR_MESSAGE_LIMIT,
      );
      const stack = err?.stack
        ? sanitizeText(sanitizeEmbeddedUrls(err.stack), PAGE_ERROR_STACK_LIMIT)
        : undefined;
      const entry: BrowserPageErrorEntry = {
        seq: ++this.diagSeq,
        message,
        ...(stack ? { stack } : {}),
        at: new Date().toISOString(),
      };
      this.pushRing(this.pageErrors, entry);
    };

    this.onRequestFailed = (req: Request) => {
      if (this.disposed) return;
      const failureText = req.failure()?.errorText;
      const entry: BrowserFailedRequestEntry = {
        seq: ++this.diagSeq,
        method: req.method(),
        url: sanitizeDiagnosticUrl(req.url()),
        resource_type: req.resourceType(),
        ...(failureText ? { failure: sanitizeText(failureText, FAILURE_TEXT_LIMIT) } : {}),
        at: new Date().toISOString(),
      };
      this.pushRing(this.failedRequests, entry);
    };

    this.onResponse = (res: Response) => {
      if (this.disposed) return;
      const status = res.status();
      if (status < 400) return;
      const req = res.request();
      const statusText = res.statusText();
      const entry: BrowserFailedRequestEntry = {
        seq: ++this.diagSeq,
        method: req.method(),
        url: sanitizeDiagnosticUrl(res.url()),
        resource_type: req.resourceType(),
        status,
        ...(statusText ? { failure: sanitizeText(statusText, FAILURE_TEXT_LIMIT) } : {}),
        at: new Date().toISOString(),
      };
      this.pushRing(this.failedRequests, entry);
    };

    this.onDialog = (dialog: Dialog) => {
      if (this.disposed) {
        void dialog.dismiss().catch(() => {});
        return;
      }
      // Clear any stale previous dialog reference safely so we never leak an unclosed modal.
      if (this.pendingDialog) {
        const stale = this.pendingDialog;
        this.pendingDialog = null;
        void stale.dialog.dismiss().catch(() => {});
      }
      const meta: BrowserPendingDialog = {
        id: `dlg_${randomUUID().slice(0, 12)}`,
        type: normalizeDialogType(dialog.type()),
        message: sanitizeText(dialog.message(), DIALOG_MESSAGE_LIMIT),
        default_value: sanitizeText(dialog.defaultValue(), DIALOG_DEFAULT_VALUE_LIMIT),
        opened_at: new Date().toISOString(),
      };
      this.pendingDialog = { meta, dialog };
      for (const waiter of this.dialogWaiters) {
        try { waiter({ ...meta }); } catch {}
      }
      this.dialogWaiters.clear();
    };

    this.onDownload = (download: Download) => {
      const url = sanitizeDiagnosticUrl(download.url());
      const filename = sanitizeDownloadFilename(download.suggestedFilename());
      // Urgent dialog actions may overlap a queued action. Never guess the owning grant.
      const [capture] = this.captures;
      if (this.disposed || this.captures.size !== 1 || !capture?.resolveFiles) {
        void discardDownload(download);
        const entry: BrowserDownloadEntry = {
          seq: ++this.diagSeq,
          filename,
          url,
          status: 'denied',
          error: 'Automatic download requires an authorized workspace edit action.',
          at: new Date().toISOString(),
        };
        this.pushRing(this.downloadEntries, entry);
        return;
      }
      const resolveFiles = capture.resolveFiles;
      const assertAuthorized = () => {
        if (this.disposed || capture.failed) fail('SCOPE_DENIED', 'Download action is no longer active.');
        capture.beforeWrite?.();
      };
      this.downloads.add(download);
      const task = (async () => {
        let entry: BrowserDownloadEntry;
        try {
          assertAuthorized();
          await resolveFiles();
          const bytes = await this.readDownloadBytesBounded(download, capture);
          assertAuthorized();
          const files = await resolveFiles();
          const ext = path.extname(filename);
          const stem = ext ? filename.slice(0, -ext.length) : filename;
          let saved: Awaited<ReturnType<Files['writeBinary']>> | undefined;
          for (let attempt = 0; attempt < 5; attempt++) {
            const candidateName = attempt === 0 ? filename : `${stem}-${randomUUID().slice(0, 6)}${ext}`;
            try {
              assertAuthorized();
              saved = await files.writeBinary(`crossnode-downloads/${candidateName}`, bytes, {
                overwrite: false, beforeCommit: assertAuthorized,
              });
              break;
            } catch (err) {
              if (err instanceof CrossnodeError && err.code === 'VERSION_CONFLICT' && attempt < 4) continue;
              throw err;
            }
          }
          if (!saved) fail('IO_ERROR', 'Unable to allocate a unique download path.');
          entry = {
            seq: ++this.diagSeq,
            filename,
            relative_path: saved.path,
            size_bytes: saved.bytes,
            url,
            status: 'saved',
            at: new Date().toISOString(),
          };
        } catch (err) {
          await download.cancel().catch(() => {});
          const denied = err instanceof CrossnodeError && (err.code === 'SCOPE_DENIED' || err.code === 'APPROVAL_REQUIRED');
          entry = {
            seq: ++this.diagSeq,
            filename,
            url,
            status: denied ? 'denied' : 'failed',
            error: sanitizeText(err instanceof Error ? err.message : String(err), FAILURE_TEXT_LIMIT),
            at: new Date().toISOString(),
          };
        } finally {
          await download.delete().catch(() => {});
          this.downloads.delete(download);
        }
        this.pushRing(this.downloadEntries, entry);
        capture.captured.push(entry);
      })();
      capture.pending.set(download, task);
      void task.finally(() => capture.pending.delete(download));
    };

    this.page.on('console', this.onConsole);
    this.page.on('pageerror', this.onPageError);
    this.page.on('requestfailed', this.onRequestFailed);
    this.page.on('response', this.onResponse);
    this.page.on('dialog', this.onDialog);
    this.page.on('download', this.onDownload);
    observedPages.add(page);
  }

  private async readDownloadBytesBounded(download: Download, capture: ActiveDownloadCapture): Promise<Buffer> {
    // writeBinary buffers and verifies the entire file. Share the buffered attachment
    // budget across concurrent downloads instead of allowing 2 GiB per file in memory.
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      capture.remainingBytes -= buf.length;
      if (capture.remainingBytes < 0)
        fail('PAYLOAD_TOO_LARGE', 'Downloads exceed the buffered attachment limit for this action.');
      total += buf.length;
      chunks.push(buf);
    }
    const failure = await download.failure();
    if (failure) fail('IO_ERROR', 'Download failed.');
    return Buffer.concat(chunks, total);
  }

  async withDownloadCapture<T>(
    resolveFiles: (() => Promise<Files>) | undefined,
    beforeWrite: (() => void) | undefined,
    work: () => Promise<T>,
  ): Promise<{ value: T; downloads: BrowserDownloadEntry[] }> {
    const beforeSeq = this.diagSeq;
    const capture: ActiveDownloadCapture = {
      resolveFiles, beforeWrite, captured: [], pending: new Map(),
      remainingBytes: maxRpcAttachmentBytes, failed: false,
    };
    this.captures.add(capture);
    let value: T;
    try {
      value = await work();
    } catch (error) {
      capture.failed = true;
      for (const download of capture.pending.keys()) void download.cancel().catch(() => {});
      throw error;
    } finally {
      // Seal admission before waiting. A page cannot extend a grant with more downloads.
      this.captures.delete(capture);
      await Promise.allSettled(capture.pending.values());
    }
    const downloads = resolveFiles
      ? capture.captured.map(entry => ({ ...entry }))
      : this.downloadEntries.filter(entry => entry.seq > beforeSeq).map(entry => ({ ...entry }));
    return { value, downloads };
  }

  private pushRing<T extends { seq: number }>(buffer: T[], entry: T): void {
    buffer.push(entry);
    while (buffer.length > RING_BUFFER_CAPACITY) {
      const evicted = buffer.shift();
      if (evicted && evicted.seq > this.maxEvictedSeq) {
        this.maxEvictedSeq = evicted.seq;
      }
    }
  }

  getPendingDialog(): BrowserPendingDialog | null {
    return this.pendingDialog ? { ...this.pendingDialog.meta } : null;
  }

  /** Subscribes for the next dialog open event; returns an unsubscribe callback. */
  onDialogOpened(listener: (dialog: BrowserPendingDialog) => void): () => void {
    this.dialogWaiters.add(listener);
    return () => {
      this.dialogWaiters.delete(listener);
    };
  }

  async resolveDialog(accept: boolean, promptText?: string): Promise<BrowserPendingDialog> {
    const current = this.pendingDialog;
    if (!current) {
      fail('NOT_FOUND', 'No pending browser dialog.');
    }
    this.pendingDialog = null;
    if (accept) {
      if (current.meta.type === 'prompt' && promptText !== undefined) {
        await current.dialog.accept(promptText);
      } else {
        await current.dialog.accept();
      }
    } else {
      await current.dialog.dismiss();
    }
    return { ...current.meta };
  }

  snapshot(afterSeq?: number, limit?: number): BrowserDiagnosticsSummary {
    const cursor = Math.max(0, Math.floor(afterSeq ?? 0));
    const cap = Math.max(0, Math.floor(limit ?? DEFAULT_SNAPSHOT_LIMIT));

    const combined: TaggedDiagnostic[] = [];
    for (const entry of this.consoleEntries) {
      if (entry.seq > cursor) {
        combined.push({ kind: 'console', seq: entry.seq, entry: { ...entry } });
      }
    }
    for (const entry of this.pageErrors) {
      if (entry.seq > cursor) {
        combined.push({ kind: 'page_error', seq: entry.seq, entry: { ...entry } });
      }
    }
    for (const entry of this.failedRequests) {
      if (entry.seq > cursor) {
        combined.push({ kind: 'failed_request', seq: entry.seq, entry: { ...entry } });
      }
    }
    for (const entry of this.downloadEntries) {
      if (entry.seq > cursor) {
        combined.push({ kind: 'download', seq: entry.seq, entry: { ...entry } });
      }
    }

    combined.sort((a, b) => a.seq - b.seq);
    // When no cursor is provided, return the most recent `cap` entries so fresh
    // snapshots never get stuck behind old errors; with an explicit cursor,
    // paginate forward from `afterSeq`.
    const sliced =
      afterSeq === undefined && combined.length > cap
        ? combined.slice(-cap)
        : combined.slice(0, cap);

    const consoleErrors: BrowserConsoleEntry[] = [];
    const pageErrors: BrowserPageErrorEntry[] = [];
    const failedRequests: BrowserFailedRequestEntry[] = [];
    const downloads: BrowserDownloadEntry[] = [];

    for (const item of sliced) {
      if (item.kind === 'console') consoleErrors.push(item.entry);
      else if (item.kind === 'page_error') pageErrors.push(item.entry);
      else if (item.kind === 'failed_request') failedRequests.push(item.entry);
      else downloads.push(item.entry);
    }

    const nextDiagSeq =
      sliced.length > 0
        ? sliced[sliced.length - 1]!.seq
        : Math.max(cursor, this.diagSeq);

    const dropped = this.maxEvictedSeq > cursor;

    return {
      console_errors: consoleErrors,
      page_errors: pageErrors,
      failed_requests: failedRequests,
      ...(downloads.length > 0 ? { downloads } : {}),
      pending_dialog: this.pendingDialog ? { ...this.pendingDialog.meta } : null,
      next_diag_seq: nextDiagSeq,
      dropped,
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    observedPages.delete(this.page);
    for (const download of this.downloads) void download.cancel().catch(() => {});
    try {
      this.page.off('console', this.onConsole);
      this.page.off('pageerror', this.onPageError);
      this.page.off('requestfailed', this.onRequestFailed);
      this.page.off('response', this.onResponse);
      this.page.off('dialog', this.onDialog);
      this.page.off('download', this.onDownload);
    } catch {
      // Page may already be closed.
    }
    const pending = this.pendingDialog;
    this.pendingDialog = null;
    if (pending) {
      await pending.dialog.dismiss().catch(() => {});
    }
  }
}
