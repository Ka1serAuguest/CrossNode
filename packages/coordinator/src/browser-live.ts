import {
  buildVisualCursorUpdateScript, buildVisualCursorDismissScript,
  buildVisualCursorHideForScreenshotScript, buildVisualCursorRestoreAfterScreenshotScript,
  shouldUseFastCursor, type BrowserVisualStepInput,
  buildVisualCursorThinkingScript,
} from './browser-visual-overlay.ts';
import type {
  BrowserAttention,
  BrowserSendConfirmation,
  BrowserUploadProgress,
  WebAiHubSiteKey,
} from '../../contracts/src/browser-target.ts';
import { dispatchComposerFiles, ownerUploadPayload } from './browser-actions.ts';
import { applyWebAiAppMode, isAuthOrChallengeUrl, webAiRecipe, verificationVisible } from './browser-web-ai-hub.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { CDPSession, Page } from 'playwright-core';
import { z } from 'zod';
import { CrossnodeError, id } from '../../contracts/src/index.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import { publicBrowserTarget } from './browser-network.ts';
import type { BrowserNavigationMode } from './browser-network.ts';
import {
  classifyBrowserFailure,
  isNavigationAbortError,
  mapDisplayUrlToRuntime,
  mapRuntimeUrlToDisplay,
  sanitizeBrowserDisplayUrl,
  type BrowserLoadPhase,
  type BrowserNavigationFailure,
  type BrowserPopupNotice,
  type NewWindowRequest,
} from './browser-diagnostics.ts';
import {
  buildElementAtPointExpression,
  computeClippedElementRect,
  extractRawPickBaseline,
  sanitizeRawElementDescriptor,
  toDocumentScreenshotClip,
  type BrowserPickerState,
  type PickedElement,
  type PickedElementRect,
} from './browser-element-picker.ts';
export type {
  BrowserLoadPhase,
  BrowserNavigationFailure,
  BrowserPickerState,
  BrowserPopupNotice,
  NewWindowRequest,
  PickedElement,
  PickedElementRect,
};
function fail(code:string,message:string):never{
  const error=new CrossnodeError(code,message);
  if(code!=='BROWSER_EFFECT_UNKNOWN')markRequestRejected(error);
  throw error;
}

export interface BrowserActor {
  label?: string;
  approvedUploadPaths?: ReadonlySet<string>;
  protectedDirs?: string[];
  session_id: string;
  expected_revision?: number;
  /** Trusted Host callback; never serialized or accepted from Agent arguments. */
  before_action?: () => void;
  resolveUploadFiles?: () => Promise<import('../../p0-host/src/files.ts').Files>;
  resolveDownloadFiles?: () => Promise<import('../../p0-host/src/files.ts').Files>;
}

export interface BrowserLiveState {
  attention?: BrowserAttention;
  upload?: BrowserUploadProgress;
  browser_id: string;
  mode: 'agent' | 'taking_over' | 'owner';
  control_epoch: number;
  owner_id: string | null;
  owner_control_mode: 'automatic' | 'explicit' | null;
  controller_session_id: string | null;
  page_revision: number;
  doc_epoch?: number;
  viewport_epoch: number;
  width: number;
  height: number;
  device_scale_factor: number;
  title: string;
  url: string;
  display_url?: string;
  forward_disconnected?: boolean;
  streaming: boolean;
  watchers: number;
  closed: boolean;
  navigation_mode: BrowserNavigationMode;
  presentation?: 'native' | 'stream';
  native_focused?: boolean;
  can_go_back?: boolean;
  can_go_forward?: boolean;
  loading?: boolean;
  load_phase?: BrowserLoadPhase;
  navigation_id?: number;
  last_error?: BrowserNavigationFailure | null;
  popup_notice?: BrowserPopupNotice | null;
  picker?: BrowserPickerState;
  capabilities?: {
    stop?: boolean;
    navigation_state?: boolean;
    element_picker?: boolean;
  };
  owner_lease_expires_at: string | null;
  agent_lease_expires_at: string | null;
}

/** Pixels are for the Owner viewer only. They never enter the event database. */
export interface BrowserLiveFrame {
  type: 'frame';
  browser_id: string;
  sequence: number;
  data: Buffer;
  mime_type: 'image/jpeg' | 'image/png';
  quality: 'lossless' | 'compressed';
  width: number;
  height: number;
  viewport_width: number;
  viewport_height: number;
  viewport_epoch: number;
  page_revision: number;
  at: string;
  state: BrowserLiveState;
}

const point = { x: z.number().finite().min(0).max(2560), y: z.number().finite().min(0).max(1600) };
const button = z.enum(['left', 'middle', 'right']).default('left');
export const browserOwnerActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('move'), ...point }).strict(),
  z.object({ type: z.literal('down'), ...point, button }).strict(),
  z.object({ type: z.literal('up'), ...point, button }).strict(),
  z
    .object({
      type: z.literal('wheel'),
      ...point,
      delta_x: z.number().finite().min(-2000).max(2000),
      delta_y: z.number().finite().min(-2000).max(2000),
    })
    .strict(),
  z.object({ type: z.literal('key_down'), key: z.string().min(1).max(80) }).strict(),
  z.object({ type: z.literal('key_up'), key: z.string().min(1).max(80) }).strict(),
  z.object({ type: z.literal('text'), text: z.string().max(16000) }).strict(),
  z.object({ type: z.literal('release') }).strict(),
  z
    .object({ type: z.literal('history'), direction: z.enum(['back', 'forward', 'reload']) })
    .strict(),
  z
    .object({
      type: z.literal('resize'),
      width: z.number().int().min(320).max(1600),
      height: z.number().int().min(240).max(1200),
    })
    .strict(),
  z.object({ type: z.literal('navigate'), url: z.string().min(1).max(8192) }).strict(),
]);
export const browserOwnerInputSchema = z
  .object({
    owner_id: id,
    control_epoch: z.number().int().positive(),
    viewport_epoch: z.number().int().positive(),
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    input: browserOwnerActionSchema,
  })
  .strict();
export type BrowserOwnerInput = z.input<typeof browserOwnerInputSchema>;
export const browserViewportSchema = z.object({
  viewer_id: id,
  width: z.number().int().min(320).max(1600),
  height: z.number().int().min(240).max(1200),
  device_scale_factor: z.number().finite().min(1).max(3),
}).strict();
type StageInput<K extends 'sync_viewport' | 'attach_files'> = z.infer<
  (typeof import('./task-browser-contracts.ts').taskBrowserProcedures)[`task_browsers.${K}`]
>;
export type StageViewport = StageInput<'sync_viewport'>;
export type StageFiles = StageInput<'attach_files'>;

export function stageMetrics(input: Pick<StageViewport, 'width' | 'height' | 'device_scale_factor'>) {
  const width = Math.max(160, Math.min(2560, Math.round(input.width)));
  const height = Math.max(120, Math.min(1600, Math.round(input.height)));
  const maxScale = Math.floor(100 * Math.sqrt(16_000_000 / (width * height))) / 100;
  return { width, height, device_scale_factor: Math.max(1, Math.min(3, maxScale, input.device_scale_factor)) };
}

export type BrowserViewport = z.infer<typeof browserViewportSchema>;
type Input = z.infer<typeof browserOwnerInputSchema>;
type Listener = (frame: BrowserLiveFrame) => void | Promise<void>;
type Viewer = { listener: Listener; busy: boolean; pending?: BrowserLiveFrame; active: boolean };
type CompositorFrame = { data: Buffer; timestamp: number; viewportWidth: number; viewportHeight: number };

const FRAME_INTERVAL = 1000 / 20;
const DIRECT_FRAME_INTERVAL = 1000 / 60;
const DIRECT_FRAME_FALLBACK_MS = 120;
const SHARP_FRAME_IDLE_MS = 450;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const OWNER_LEASE_MS = 30000;
const AUTOMATIC_OWNER_IDLE_MS = 2500;
// Cover the 3–15 second model turn between observations. Owner takeover remains immediate.
export const AGENT_LEASE_MS = 20_000;
const SHARP_CAPTURE_ECHO_WINDOW_MS = 120;
const MAX_QUEUE = 64;

/**
 * One page, one input queue. Control changes fence queued work immediately and
 * acknowledge the new controller only after in-flight work and key releases.
 */
export class BrowserLive {
  private readonly page: Page;
  private readonly browserId: string;
  private readonly origin: string;
  private readonly displayOrigin?: string;
  private readonly navigationMode: BrowserNavigationMode;
  private readonly networkFailure?: () => string | { code?: string; message?: string } | null | undefined;
  private readonly onNewWindow?: (request: NewWindowRequest) => unknown;
  private onNavigationHook?: () => void;
  private forwardDisconnected = false;
  private readonly record: (kind: string, data: unknown) => void;
  private mode: BrowserLiveState['mode'] = 'agent';
  private controlEpoch = 1;
  private viewportEpoch = 1;
  private pageRevision = 1;
  private docEpoch = 1;
  private isMobileEmulated = false;
  private ownerId: string | null = null;
  private ownerExpires = 0;
  private automaticOwner = false;
  private deviceScaleFactor = 1;
  private stageAppMode?: boolean;
  private colorScheme?: 'light' | 'dark' | 'system';
  private pendingDisplay?: { key: string; tail: Promise<void>; result: Promise<BrowserLiveState> };
  private viewportChanging = false;
  private viewportChangedAt = Date.now();
  private devtools?: Promise<CDPSession>;
  private streamObserverAttached = false;
  private cdpScreencastSession?: CDPSession;
  private cdpScreencastHandler?: (params: {
    data: string;
    sessionId: number;
    metadata?: {
      deviceWidth?: number;
      deviceHeight?: number;
      scrollOffsetX?: number;
      scrollOffsetY?: number;
      timestamp?: number;
    };
  }) => void;
  private screencastTransition: Promise<void> = Promise.resolve();
  private mainFrameId?: string;
  private captureTail: Promise<void> = Promise.resolve();
  private agentId: string | null = null;
  private agentExpires = 0;
  private agentLabel = 'AI';
  private leaseExpiryTimer?: ReturnType<typeof setTimeout>;

  private renewAgent() {
    this.agentExpires = Date.now() + AGENT_LEASE_MS;
    clearTimeout(this.leaseExpiryTimer);
    this.leaseExpiryTimer = setTimeout(() => {
      if (!this.agentId || this.closed || this.mode !== 'agent') return;
      if (this.queued) return this.renewAgent();
      this.agentId = null;
      void this.dismissVisualCursor();
      this.emitState();
    }, AGENT_LEASE_MS);
    this.leaseExpiryTimer.unref();
  }
  private title = '';
  private titleRefresh?: Promise<void>;
  private lastTitleReadAt = 0;
  private canGoBack = false;
  private canGoForward = false;
  private hasHistoryState = false;
  private historyRefresh?: Promise<void>;
  private loading = false;
  private loadPhase: BrowserLoadPhase = 'idle';
  private navigationId = 1;
  private activeNavigationId = 0;
  private activeNavigationAbort?: () => void;
  private sawFrameStartForNavId = false;
  private stoppedNavigationIds = new Set<number>();
  private lastError: BrowserNavigationFailure | null = null;
  private popupNotice: BrowserPopupNotice | null = null;
  private recentWindowOpen: Array<{ url: string; windowName: string; windowFeatures: string[]; userGesture: boolean; at: number }> = [];
  private lastMiddleClickAt = 0;
  private lastUserGestureAt = 0;
  private pickerActive = false;
  private pickerStrategy?: 'overlay' | 'dom' | 'stream';
  private pickerPageRevision = 1;
  private pickerViewportEpoch = 1;
  private pickerPicked: PickedElement | null = null;
  private pickerBaseline: {
    pageRevision: number;
    viewportEpoch: number;
    pageX: number;
    pageY: number;
    rect: PickedElementRect;
    selector?: string;
    crossOriginFrame?: boolean;
    inTopDocument: boolean;
  } | null = null;
  private stateListeners = new Set<(state: BrowserLiveState) => void>();
  private closed = false;
  private closePromise?: Promise<void>;
  private tail: Promise<void> = Promise.resolve();
  private queued = 0;
  private keys = new Set<string>();
  private buttons = new Set<'left' | 'middle' | 'right'>();
  private inputs = new Map<number, { hash: string; promise: Promise<BrowserLiveState> }>();
  private lastInput = 0;
  private viewers = new Set<Viewer>();
  private streamRunning = false;
  private streamTransition: Promise<void> = Promise.resolve();
  private streamGeneration = 0;
  private frameSequence = 0;
  private lastFrameAt = 0;
  private latestFrame?: BrowserLiveFrame;
  private lastDamage?: Buffer;
  private lastDamageMeta?: {
    deviceWidth?: number;
    deviceHeight?: number;
    scrollOffsetX?: number;
    scrollOffsetY?: number;
  };
  private lastDirectFrameAt = 0;
  private directFrame?: { raw: CompositorFrame; state: BrowserLiveState; size: { width: number; height: number } };
  private directFrameTimer?: ReturnType<typeof setTimeout>;
  private captureWanted = false;
  private captureBusy = false;
  private lastInteractionAt = 0;
  private lastInputDoneAt = 0;
  private lastNavigationAt = 0;
  private lastSharpCaptureStartAt = 0;
  private lastSharpCaptureEndAt = 0;
  private sharpCaptureInFlight = false;
  private sharpEchoSuppressed = 0;
  private lastMouseX?: number;
  private lastMouseY?: number;
  private frameTimer?: ReturnType<typeof setTimeout>;
  private sharpFrameTimer?: ReturnType<typeof setTimeout>;
  private verificationAttention = false;
  private pendingSendConfirmation?: BrowserSendConfirmation & { doc_epoch: number };
  private approvedSend?: {
    confirmation_id: string;
    site: WebAiHubSiteKey;
    doc_epoch: number;
    prompt_preview: string;
    expires_at: number;
  };
  private upload?: BrowserUploadProgress;
  private verificationProbe?: Promise<void>;
  private leaseTimer: ReturnType<typeof setInterval>;

  readonly embedded: boolean;

  constructor(
    page: Page,
    browserId: string,
    origin: string,
    record: (kind: string, data: unknown) => void,
    navigationMode: BrowserNavigationMode = 'service',
    networkFailure?: () => string | { code?: string; message?: string } | null | undefined,
    _legacyNative?: unknown,
    onNewWindow?: (request: NewWindowRequest) => unknown,
    displayOrigin?: string,
    previous?: BrowserLiveState,
    embedded = false,
  ) {
    this.embedded = embedded;
    // A restored tab keeps its ID. Fence all observations and input from the prior page.
    if (previous) {
      this.controlEpoch = previous.control_epoch + 1;
      this.pageRevision = previous.page_revision + 1;
      this.viewportEpoch = previous.viewport_epoch + 1;
      this.docEpoch = (previous.doc_epoch ?? 0) + 1;
    }
    this.page = page;
    this.browserId = browserId;
    this.origin = origin;
    this.displayOrigin = displayOrigin;
    this.navigationMode = navigationMode;
    this.networkFailure = networkFailure;
    this.onNewWindow = onNewWindow;
    this.record = record;
    page.on('framenavigated', this.navigation);
    page.on('domcontentloaded', this.documentCommitted);
    page.on('load', this.loaded);
    page.on('requestfailed', this.requestFailed);
    page.on('close', this.pageClosed);
    this.leaseTimer = setInterval(() => {
      this.expireOwner();
      if (this.viewers.size && Date.now() - this.lastTitleReadAt >= 1000) void this.refreshTitle();
      else if (this.verificationAttention || this.queued > 0) void this.refreshAttention();
    }, 500);
    this.leaseTimer.unref();
    void this.refreshTitle();
  }

  private isRealPage(): boolean {
    const candidate = this.page as unknown as Record<string, unknown>;
    return typeof candidate.mainFrame === 'function' && typeof candidate.goto === 'function';
  }

  private networkFailureObject(): { code?: string; message?: string } | undefined {
    const value = this.networkFailure?.();
    if (!value) return undefined;
    return typeof value === 'string' ? { message: value } : value;
  }

  private emitState() {
    if (this.closed || !this.stateListeners.size) return;
    const current = this.state();
    for (const listener of this.stateListeners) {
      try { listener(current); } catch { /* viewer cleanup handles broken streams */ }
    }
  }

  subscribeState(listener: (state: BrowserLiveState) => void): () => void {
    this.requireOpen();
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  setUpload(progress: BrowserUploadProgress) {
    this.upload = progress;
    this.emitState();
  }

  currentAttention(): BrowserAttention | undefined {
    if (this.verificationAttention) return { reason: 'human_attention_required' };
    if (this.pendingSendConfirmation) {
      if (this.pendingSendConfirmation.doc_epoch !== this.docEpoch) {
        this.pendingSendConfirmation = undefined;
        return undefined;
      }
      const pending = this.pendingSendConfirmation;
      return {
        reason: 'send_confirmation_required',
        confirmation_id: pending.confirmation_id,
        site: pending.site,
        action: pending.action,
        summary: pending.summary,
        prompt_preview: pending.prompt_preview,
        requested_at: pending.requested_at,
      };
    }
    return undefined;
  }

  requestSendConfirmation(input: {
    site: WebAiHubSiteKey;
    url: string;
    action: string;
    summary: string;
    prompt_preview: string;
    doc_epoch: number;
    target_selector?: string;
    target_ref?: string;
  }): Extract<BrowserAttention, { reason: 'send_confirmation_required' }> {
    this.requireOpen();
    if (this.verificationAttention) {
      fail('BROWSER_OWNER_CONTROLLED', 'human_attention_required: complete verification in the task browser before continuing.');
    }
    const normalizedSummary = input.summary.slice(0, 240);
    const normalizedPreview = input.prompt_preview.slice(0, 500);
    const existing = this.pendingSendConfirmation;
    if (
      existing &&
      existing.site === input.site &&
      existing.doc_epoch === input.doc_epoch &&
      existing.prompt_preview === normalizedPreview
    ) {
      const reused: BrowserSendConfirmation & { doc_epoch: number } = {
        ...existing,
        url: input.url,
        action: input.action,
        summary: normalizedSummary,
        ...(input.target_selector ? { target_selector: input.target_selector } : {}),
        ...(input.target_ref ? { target_ref: input.target_ref } : {}),
      };
      this.pendingSendConfirmation = reused;
      this.approvedSend = undefined;
      this.emitState();
      return {
        reason: 'send_confirmation_required',
        confirmation_id: reused.confirmation_id,
        site: reused.site,
        action: reused.action,
        summary: reused.summary,
        prompt_preview: reused.prompt_preview,
        requested_at: reused.requested_at,
      };
    }
    const pending: BrowserSendConfirmation & { doc_epoch: number } = {
      confirmation_id: 'confirm_' + randomUUID().replaceAll('-', '').slice(0, 12),
      site: input.site,
      url: input.url,
      action: input.action,
      summary: normalizedSummary,
      prompt_preview: normalizedPreview,
      requested_at: new Date().toISOString(),
      doc_epoch: input.doc_epoch,
      ...(input.target_selector ? { target_selector: input.target_selector } : {}),
      ...(input.target_ref ? { target_ref: input.target_ref } : {}),
    };
    this.pendingSendConfirmation = pending;
    this.approvedSend = undefined;
    this.record('send_confirmation.requested', {
      confirmation_id: pending.confirmation_id,
      site: pending.site,
      action: pending.action,
    });
    this.emitState();
    return {
      reason: 'send_confirmation_required',
      confirmation_id: pending.confirmation_id,
      site: pending.site,
      action: pending.action,
      summary: pending.summary,
      prompt_preview: pending.prompt_preview,
      requested_at: pending.requested_at,
    };
  }

  resolveSendConfirmation(
    confirmationId: string,
    decision: 'approve' | 'reject',
  ): { decision: 'approve' | 'reject'; confirmation_id: string; state: BrowserLiveState } {
    this.requireOpen();
    if (this.verificationAttention) {
      fail('BROWSER_OWNER_CONTROLLED', 'human_attention_required: complete verification in the task browser before approving any send.');
    }
    const pending = this.pendingSendConfirmation;
    if (!pending || pending.doc_epoch !== this.docEpoch || pending.confirmation_id !== confirmationId) {
      if (pending && pending.doc_epoch !== this.docEpoch) {
        this.pendingSendConfirmation = undefined;
      }
      fail('VERSION_CONFLICT', 'Pending send confirmation does not match or has already been resolved.');
    }
    this.pendingSendConfirmation = undefined;
    void this.showThinkingCursor();
    if (decision === 'approve') {
      this.approvedSend = {
        confirmation_id: pending.confirmation_id,
        site: pending.site,
        doc_epoch: pending.doc_epoch,
        prompt_preview: pending.prompt_preview,
        expires_at: Date.now() + 5 * 60 * 1000,
      };
      this.record('send_confirmation.approved', {
        confirmation_id: pending.confirmation_id,
        site: pending.site,
      });
    } else {
      this.approvedSend = undefined;
      this.record('send_confirmation.rejected', {
        confirmation_id: pending.confirmation_id,
        site: pending.site,
      });
    }
    this.emitState();
    return { decision, confirmation_id: pending.confirmation_id, state: this.state() };
  }

  consumeApprovedSend(site: WebAiHubSiteKey, docEpoch: number, promptPreview: string): boolean {
    const approved = this.approvedSend;
    if (!approved) return false;
    if (
      approved.expires_at < Date.now() ||
      approved.site !== site ||
      approved.doc_epoch !== docEpoch ||
      approved.prompt_preview !== promptPreview
    ) {
      this.approvedSend = undefined;
      return false;
    }
    this.approvedSend = undefined;
    return true;
  }

  clearApprovedSend() {
    this.approvedSend = undefined;
  }

  refreshAttention() {
    if (this.closed || this.navigationMode !== 'public_web' || !this.isRealPage()) return Promise.resolve();
    if (this.verificationProbe) return this.verificationProbe;
    const epoch = this.docEpoch;
    this.verificationProbe = verificationVisible(this.page).then(visible => {
      if (this.closed || epoch !== this.docEpoch || visible === this.verificationAttention) return;
      this.verificationAttention = visible;
      this.refreshAppMode();
      this.record(visible ? 'human_attention_required' : 'verification.cleared', {});
      this.emitState();
    }).catch(() => { /* A navigation can replace the execution context. */ })
      .finally(() => { this.verificationProbe = undefined; });
    return this.verificationProbe;
  }

  async checkVerification() {
    if (this.navigationMode !== 'public_web') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.refreshAttention(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new CrossnodeError('TIMEOUT', 'Verification check did not complete.')), 1500);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  assertAutomation(epoch: number) {
    this.requireOpen();
    if (this.verificationAttention)
      fail('BROWSER_OWNER_CONTROLLED', 'human_attention_required: complete verification in the task browser before continuing.');
    if (this.mode !== 'agent' || epoch !== this.controlEpoch)
      fail('BROWSER_CONTROL_CHANGED', 'Browser control changed during the action.');
  }

  setPopupNotice(notice: BrowserPopupNotice | null) {
    if (this.closed) return;
    this.popupNotice = notice;
    this.emitState();
  }

  markForwardDisconnected() {
    if (this.closed || this.forwardDisconnected) return;
    this.forwardDisconnected = true;
    this.emitState();
  }

  recentBackgroundTrigger(): boolean {
    return (
      Date.now() - this.lastMiddleClickAt < 1500 ||
      this.keys.has('Control') ||
      this.keys.has('Meta')
    );
  }

  hadRecentUserInput(): boolean {
    return Date.now() - this.lastUserGestureAt < 2500;
  }

  consumeRecentWindowOpen(url: string) {
    const now = Date.now();
    this.recentWindowOpen = this.recentWindowOpen.filter((entry) => now - entry.at < 1500);
    const index = this.recentWindowOpen.findIndex((entry) => entry.url === url);
    if (index >= 0) return this.recentWindowOpen.splice(index, 1)[0];
    return this.recentWindowOpen.shift();
  }

  async markInitialCommitted(): Promise<void> {
    if (this.closed) return;
    this.loading = false;
    this.loadPhase = 'idle';
    this.lastError = null;
    if (this.isRealPage()) {
      await this.ensureStreamObserver().catch(() => {});
    }
    await this.refreshNavigationHistory().catch(() => {});
    await this.refreshTitle().catch(() => {});
    this.emitState();
  }

  private async ensureStreamObserver(): Promise<void> {
    if (this.streamObserverAttached || !this.isRealPage() || this.closed) return;
    this.streamObserverAttached = true;
    try {
      const cdp = await this.connection();
      await cdp.send('Page.enable');
      const tree = await cdp.send('Page.getFrameTree').catch(() => undefined);
      if (typeof tree?.frameTree?.frame?.id === 'string') {
        this.mainFrameId = tree.frameTree.frame.id;
      }
      cdp.on('Page.frameStartedLoading', (params: { frameId?: string }) => {
        if (!this.mainFrameId || params.frameId === this.mainFrameId) this.onMainFrameStartedLoading();
      });
      cdp.on('Page.frameStoppedLoading', (params: { frameId?: string }) => {
        if (!this.mainFrameId || params.frameId === this.mainFrameId) this.onMainFrameStoppedLoading();
      });
      cdp.on('Page.frameNavigated', (params: { frame?: { id?: string; parentId?: string } }) => {
        if (params.frame && !params.frame.parentId && typeof params.frame.id === 'string') {
          this.mainFrameId = params.frame.id;
          void this.refreshNavigationHistory();
        }
      });
      cdp.on('Page.navigatedWithinDocument', (params: { frameId?: string }) => {
        if (!this.mainFrameId || params.frameId === this.mainFrameId) {
          void this.refreshNavigationHistory().then(() => this.emitState());
        }
      });
      cdp.on('Page.windowOpen', (params: { url?: string; windowName?: string; windowFeatures?: string[]; userGesture?: boolean }) => {
        if (typeof params.url !== 'string') return;
        this.recentWindowOpen.push({
          url: params.url,
          windowName: typeof params.windowName === 'string' ? params.windowName : '',
          windowFeatures: Array.isArray(params.windowFeatures) ? params.windowFeatures.filter((v): v is string => typeof v === 'string') : [],
          userGesture: Boolean(params.userGesture),
          at: Date.now(),
        });
        if (this.recentWindowOpen.length > 8) this.recentWindowOpen.shift();
      });
    } catch {
      this.streamObserverAttached = false;
    }
  }

  private onMainFrameStartedLoading() {
    if (this.closed) return;
    this.lastNavigationAt = Date.now();
    if (this.activeNavigationId && !this.sawFrameStartForNavId) {
      this.sawFrameStartForNavId = true;
      if (this.stoppedNavigationIds.has(this.activeNavigationId)) {
        // Late frameStartedLoading for a navigation that was already stopped out-of-band.
        return;
      }
    } else if (!this.loading) {
      this.navigationId++;
    }
    this.sawFrameStartForNavId = true;
    this.loading = true;
    this.loadPhase = 'loading';
    this.lastError = null;
    this.emitState();
  }

  private onMainFrameStoppedLoading() {
    if (this.closed) return;
    this.lastNavigationAt = Date.now();
    if (this.activeNavigationId && this.activeNavigationId === this.navigationId && !this.sawFrameStartForNavId) {
      // Late stop event belonging to a superseded navigation.
      return;
    }
    const stopped = this.stoppedNavigationIds.has(this.navigationId);
    this.loading = false;
    if (stopped) {
      this.loadPhase = 'stopped';
    } else if (this.loadPhase !== 'error') {
      this.loadPhase = 'idle';
    }
    void this.refreshNavigationHistory().finally(() => {
      void this.refreshTitle().finally(() => {
        this.requestFrame(true);
        this.emitState();
      });
    });
  }

  private refreshNavigationHistory(): Promise<void> {
    if (this.closed || !this.isRealPage()) return Promise.resolve();
    if (this.historyRefresh) return this.historyRefresh;
    const read = async () => {
      try {
        let history: { currentIndex: number; entries: Array<{ id: number; url: string }> } | null = null;
        const cdp = await this.connection();
        const raw = (await cdp.send('Page.getNavigationHistory')) as
          | { currentIndex?: number; entries?: Array<{ id: number; url: string }> }
          | undefined;
        if (raw && Number.isInteger(raw.currentIndex) && Array.isArray(raw.entries)) {
          history = { currentIndex: raw.currentIndex!, entries: raw.entries };
        }
        if (!history || this.closed) return;
        const { currentIndex, entries } = history;
        // Both native WebView2 and Playwright pages start at about:blank before
        // their initial navigation. Exclude that synthetic index-0 entry so the
        // first loaded page disables Back and never navigates back to blank.
        const floorIndex = entries.length > 0 && entries[0]?.url === 'about:blank' ? 1 : 0;
        const nextBack = currentIndex > floorIndex;
        const nextForward = currentIndex >= 0 && currentIndex < entries.length - 1;
        const changed = !this.hasHistoryState || nextBack !== this.canGoBack || nextForward !== this.canGoForward;
        this.hasHistoryState = true;
        this.canGoBack = nextBack;
        this.canGoForward = nextForward;
        if (changed) this.emitState();
      } catch {
        // Older desktop shells or detached pages fall back cleanly.
      }
    };
    this.historyRefresh = read().finally(() => {
      this.historyRefresh = undefined;
    });
    return this.historyRefresh;
  }

  private navigation = (frame: ReturnType<Page['mainFrame']>) => {
    if (frame !== this.page.mainFrame()) return;
    const hadPendingConfirmation = Boolean(this.pendingSendConfirmation);
    this.pendingSendConfirmation = undefined;
    this.approvedSend = undefined;
    this.pageRevision++;
    this.viewportEpoch++;
    this.viewportChangedAt = Date.now();
    this.lastNavigationAt = this.viewportChangedAt;
    this.lastSharpCaptureEndAt = 0;
    this.lastMouseX = undefined;
    this.lastMouseY = undefined;
    this.latestFrame = undefined;
    this.lastDamage = undefined;
    this.lastDamageMeta = undefined;
    this.directFrame = undefined;
    this.lastError = null;
    if (this.pickerActive) {
      this.pickerActive = false;
      this.pickerStrategy = undefined;
    }
    this.pickerBaseline = null;
    if (this.loadPhase === 'error') this.loadPhase = this.loading ? 'loading' : 'idle';
    if (hadPendingConfirmation) this.emitState();
    this.refreshAppMode();
    this.requestFrame();
    void this.refreshTitle();
    void this.refreshNavigationHistory().finally(() => this.emitState());
  };
  private documentCommitted = () => {
    const hadPendingConfirmation = Boolean(this.pendingSendConfirmation);
    this.docEpoch++;
    this.refreshAppMode();
    this.pendingSendConfirmation = undefined;
    this.approvedSend = undefined;
    this.lastNavigationAt = Date.now();
    this.onNavigationHook?.();
    void this.showVisualCursor({ mode: 'reading', label: '正在打开网页…' });
    if (hadPendingConfirmation) this.emitState();
    this.finishLoading(false);
    this.requestFrame(true);
  };
  private finishLoading(reinjectCursor: boolean) {
    if (this.loading && !this.stoppedNavigationIds.has(this.navigationId)) {
      this.loading = false;
      if (this.loadPhase !== 'error') this.loadPhase = 'idle';
    }
    this.requestFrame(true);
    void this.refreshTitle();
    void this.refreshNavigationHistory().finally(() => this.emitState());
    if (
      reinjectCursor &&
      !this.closed &&
      this.mode === 'agent' &&
      this.agentId &&
      this.screenshotHiding === 0
    ) {
      void this.showVisualCursor({ mode: 'thinking', label: this.agentLabel + ' 思考中…' });
    }
  }
  private loaded = () => {
    this.finishLoading(true);
  };
  private requestFailed = (request: { isNavigationRequest?: () => boolean; frame?: () => unknown; failure?: () => { errorText?: string } | null; url?: () => string }) => {
    if (this.closed || !this.isRealPage()) return;
    try {
      if (!request.isNavigationRequest?.() || request.frame?.() !== this.page.mainFrame()) return;
    } catch {
      return;
    }
    const errorText = request.failure?.()?.errorText ?? '';
    if (!errorText) return;
    if (isNavigationAbortError({ message: errorText })) {
      if (this.stoppedNavigationIds.has(this.navigationId)) {
        this.loading = false;
        this.loadPhase = 'stopped';
        this.emitState();
      }
      return;
    }
    const classified = classifyBrowserFailure(
      'navigation',
      { message: errorText },
      this.networkFailureObject(),
      this.navigationMode,
    );
    this.loading = false;
    this.loadPhase = 'error';
    this.lastError = {
      category: classified.category,
      stage: 'navigation',
      message: classified.message,
      url: sanitizeBrowserDisplayUrl(request.url?.()),
      uncertain: true,
      at: new Date().toISOString(),
    };
    this.emitState();
  };
  private pageClosed = () => {
    void this.close().catch(() => {});
  };

  private refreshTitle(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.titleRefresh) return this.titleRefresh;
    this.lastTitleReadAt = Date.now();
    void this.refreshAttention();
    this.titleRefresh = this.page.title().then(title => {
      if (!this.closed) this.title = title.slice(0, 500);
    }).catch(() => {}).finally(() => { this.titleRefresh = undefined; });
    return this.titleRefresh;
  }

  setNavigationHook(hook: (() => void) | undefined) {
    this.onNavigationHook = hook;
  }

  getDocEpoch(): number {
    return this.docEpoch;
  }

  state(): BrowserLiveState {
    const viewport = this.page.viewportSize() ?? { width: 1280, height: 800 };
    const agentActive = this.mode === 'agent' && this.agentExpires > Date.now();
    const attention = this.currentAttention();
    return {
      browser_id: this.browserId,
      ...(attention ? { attention } : {}),
      ...(this.upload ? { upload: this.upload } : {}),
      mode: this.mode,
      control_epoch: this.controlEpoch,
      owner_id: this.ownerId,
      owner_control_mode: this.ownerId ? (this.automaticOwner ? 'automatic' : 'explicit') : null,
      controller_session_id: agentActive ? this.agentId : null,
      page_revision: this.pageRevision,
      doc_epoch: this.docEpoch,
      viewport_epoch: this.viewportEpoch,
      width: viewport.width,
      height: viewport.height,
      device_scale_factor: this.deviceScaleFactor,
      title: this.title,
      url: this.page.url(),
      ...(this.displayOrigin
        ? { display_url: mapRuntimeUrlToDisplay(this.page.url(), this.origin, this.displayOrigin) }
        : {}),
      ...(this.forwardDisconnected ? { forward_disconnected: true } : {}),
      streaming: this.streamRunning,
      watchers: this.viewers.size,
      closed: this.closed,
      navigation_mode: this.navigationMode,
      presentation: this.embedded ? 'native' : 'stream',
      native_focused: false,
      can_go_back: this.canGoBack,
      can_go_forward: this.canGoForward,
      loading: this.loading,
      load_phase: this.loadPhase,
      navigation_id: this.navigationId || 1,
      last_error: this.lastError,
      popup_notice: this.popupNotice,
      picker: {
        active: this.pickerActive,
        ...(this.pickerStrategy ? { strategy: this.pickerStrategy } : {}),
        page_revision: this.pickerPageRevision,
        viewport_epoch: this.pickerViewportEpoch,
        picked: this.pickerPicked,
      },
      capabilities: {
        stop: true,
        navigation_state: this.hasHistoryState || this.isRealPage(),
        element_picker: this.isRealPage(),
      },
      owner_lease_expires_at: this.ownerId ? new Date(this.ownerExpires).toISOString() : null,
      agent_lease_expires_at: agentActive ? new Date(this.agentExpires).toISOString() : null,
    };
  }

  private currentDisplayUrl(): string {
    const raw = this.page.url();
    return this.displayOrigin ? mapRuntimeUrlToDisplay(raw, this.origin, this.displayOrigin) : raw;
  }

  private buildPickedMeta(pageRevision: number, viewportEpoch: number) {
    const current = this.state();
    return {
      browser_id: this.browserId,
      page_revision: pageRevision,
      viewport_epoch: viewportEpoch,
      viewport: {
        width: current.width,
        height: current.height,
        device_scale_factor: current.device_scale_factor,
      },
      display_url: this.currentDisplayUrl(),
      page_title: current.title,
    };
  }

  prepareNativeNavIntentProbe(): Promise<void> {
    return Promise.resolve();
  }

  private async runCdp(method: string, params: Record<string, unknown> = {}, _lane: 'system' | 'owner' = 'owner'): Promise<any> {
    const cdp = await this.connection();
    return (cdp as unknown as { send(m: string, p?: Record<string, unknown>): Promise<any> }).send(method, params);
  }

  private async readCssVisualViewport(): Promise<{
    pageX: number;
    pageY: number;
    clientWidth: number;
    clientHeight: number;
  }> {
    const fallback = this.state();
    try {
      const metrics = await this.runCdp('Page.getLayoutMetrics', {}, 'system');
      const vv =
        metrics?.cssVisualViewport ??
        metrics?.cssLayoutViewport ??
        metrics?.visualViewport ??
        metrics?.layoutViewport;
      const pageX = Number(vv?.pageX);
      const pageY = Number(vv?.pageY);
      const clientWidth = Number(vv?.clientWidth);
      const clientHeight = Number(vv?.clientHeight);
      return {
        pageX: Number.isFinite(pageX) ? pageX : 0,
        pageY: Number.isFinite(pageY) ? pageY : 0,
        clientWidth: Number.isFinite(clientWidth) && clientWidth > 0 ? clientWidth : fallback.width,
        clientHeight: Number.isFinite(clientHeight) && clientHeight > 0 ? clientHeight : fallback.height,
      };
    } catch {
      return {
        pageX: 0,
        pageY: 0,
        clientWidth: fallback.width,
        clientHeight: fallback.height,
      };
    }
  }

  private recordPickBaseline(
    picked: PickedElement | null,
    raw: unknown,
    pageRevision: number,
    viewportEpoch: number,
    fallbackScroll?: { pageX: number; pageY: number },
  ) {
    if (!picked) {
      this.pickerBaseline = null;
      return;
    }
    const rawBase = extractRawPickBaseline(raw);
    this.pickerBaseline = {
      pageRevision,
      viewportEpoch,
      pageX: rawBase.pageX ?? fallbackScroll?.pageX ?? 0,
      pageY: rawBase.pageY ?? fallbackScroll?.pageY ?? 0,
      rect: { ...picked.rect },
      selector: picked.selector,
      crossOriginFrame: picked.cross_origin_frame,
      inTopDocument: rawBase.inTopDocument,
    };
  }

  async startPicker(): Promise<BrowserLiveState> {
    this.requireOpen();
    await this.cancelPicker().catch(() => {});
    this.pickerPicked = null;
    this.pickerBaseline = null;
    this.pickerPageRevision = this.pageRevision;
    this.pickerViewportEpoch = this.viewportEpoch;
    this.pickerActive = true;
    this.pickerStrategy = 'stream';
    if (
      !this.latestFrame ||
      this.latestFrame.page_revision < this.pageRevision ||
      this.latestFrame.viewport_epoch < this.viewportEpoch
    ) {
      this.requestFrame(true);
    }
    this.emitState();
    return this.state();
  }

  async cancelPicker(): Promise<BrowserLiveState> {
    this.requireOpen();
    this.pickerActive = false;
    this.pickerStrategy = undefined;
    this.pickerBaseline = null;
    this.emitState();
    return this.state();
  }

  async hoverElementAt(
    x: number,
    y: number,
    pageRevision: number,
    viewportEpoch: number,
  ): Promise<{ hit: PickedElement | null; page_changed: boolean; state: BrowserLiveState }> {
    this.requireOpen();
    if (pageRevision !== this.pageRevision || viewportEpoch !== this.viewportEpoch) {
      return { hit: null, page_changed: true, state: this.state() };
    }
    const expr = buildElementAtPointExpression(x, y);
    try {
      const result = await this.runCdp('Runtime.evaluate', { expression: expr, returnByValue: true }, 'system');
      if (pageRevision !== this.pageRevision || viewportEpoch !== this.viewportEpoch) {
        return { hit: null, page_changed: true, state: this.state() };
      }
      const hit = sanitizeRawElementDescriptor(
        result?.result?.value,
        this.buildPickedMeta(pageRevision, viewportEpoch),
      );
      return { hit, page_changed: false, state: this.state() };
    } catch {
      return { hit: null, page_changed: false, state: this.state() };
    }
  }

  async pickElementAt(
    x: number,
    y: number,
    pageRevision: number,
    viewportEpoch: number,
  ): Promise<{ picked: PickedElement | null; state: BrowserLiveState }> {
    this.requireOpen();
    if (pageRevision !== this.pageRevision || viewportEpoch !== this.viewportEpoch) {
      fail('BROWSER_PICK_STALE', '页面内容或视口已变化，请重新选取元素。');
    }
    const expr = buildElementAtPointExpression(x, y);
    const result = await this.runCdp('Runtime.evaluate', { expression: expr, returnByValue: true }, 'owner');
    if (pageRevision !== this.pageRevision || viewportEpoch !== this.viewportEpoch) {
      fail('BROWSER_PICK_STALE', '页面内容或视口已变化，请重新选取元素。');
    }
    const rawValue = result?.result?.value;
    const picked = sanitizeRawElementDescriptor(
      rawValue,
      this.buildPickedMeta(pageRevision, viewportEpoch),
    );
    this.pickerActive = false;
    this.pickerStrategy = undefined;
    this.pickerPicked = picked;
    this.pickerPageRevision = pageRevision;
    this.pickerViewportEpoch = viewportEpoch;
    this.recordPickBaseline(picked, rawValue, pageRevision, viewportEpoch);
    this.emitState();
    return { picked, state: this.state() };
  }

  async captureElementScreenshot(
    rect: PickedElementRect,
    pageRevision: number,
    viewportEpoch: number,
  ): Promise<Buffer> {
    this.requireOpen();
    if (pageRevision !== this.pageRevision || viewportEpoch !== this.viewportEpoch) {
      fail('BROWSER_PICK_STALE', '页面或视口在截图前已变化，请重新选取元素。');
    }
    return this.serializeCapture(async () => {
      this.requireOpen();
      if (pageRevision !== this.pageRevision || viewportEpoch !== this.viewportEpoch) {
        fail('BROWSER_PICK_STALE', '页面或视口在截图前已变化，请重新选取元素。');
      }
      const viewport = this.state();
      const layout = await this.readCssVisualViewport();
      const baseline = this.pickerBaseline;
      const matchesBaseline =
        baseline !== null &&
        baseline.pageRevision === pageRevision &&
        baseline.viewportEpoch === viewportEpoch &&
        Math.abs(baseline.rect.x - rect.x) <= 2 &&
        Math.abs(baseline.rect.y - rect.y) <= 2 &&
        Math.abs(baseline.rect.width - rect.width) <= 2 &&
        Math.abs(baseline.rect.height - rect.height) <= 2;
      if (matchesBaseline) {
        if (Math.abs(layout.pageX - baseline.pageX) > 2 || Math.abs(layout.pageY - baseline.pageY) > 2) {
          fail('BROWSER_PICK_STALE', '页面在截图前已发生滚动，请重新选取元素。');
        }
        if (baseline.inTopDocument && baseline.selector && !baseline.crossOriginFrame) {
          const checkExpr = `(() => {
            try {
              const all = document.querySelectorAll(${JSON.stringify(baseline.selector)});
              if (all.length !== 1) return { missing: true };
              const r = all[0].getBoundingClientRect();
              const x = Math.max(0, Math.round(r.left * 100) / 100);
              const y = Math.max(0, Math.round(r.top * 100) / 100);
              const right = Math.min(window.innerWidth || r.right, r.right);
              const bottom = Math.min(window.innerHeight || r.bottom, r.bottom);
              return { x, y, width: Math.max(0, Math.round((right - x) * 100) / 100), height: Math.max(0, Math.round((bottom - y) * 100) / 100) };
            } catch {
              return null;
            }
          })()`;
          const liveCheck = await this.runCdp('Runtime.evaluate', { expression: checkExpr, returnByValue: true }, 'owner').catch(() => null);
          const liveRect = liveCheck?.result?.value as { missing?: boolean; x?: number; y?: number; width?: number; height?: number } | null | undefined;
          if (
            liveRect &&
            (liveRect.missing ||
              (typeof liveRect.x === 'number' &&
                typeof liveRect.y === 'number' &&
                typeof liveRect.width === 'number' &&
                typeof liveRect.height === 'number' &&
                (Math.abs(liveRect.x - rect.x) > 4 ||
                  Math.abs(liveRect.y - rect.y) > 4 ||
                  Math.abs(liveRect.width - rect.width) > 4 ||
                  Math.abs(liveRect.height - rect.height) > 4)))
          ) {
            fail('BROWSER_PICK_STALE', '目标元素位置在截图前已发生变化，请重新选取元素。');
          }
        }
      }
      const viewportClip = computeClippedElementRect(rect, layout.clientWidth, layout.clientHeight, 16);
      if (!viewportClip) {
        fail('INVALID_REQUEST', '选中元素在当前视口内不可见，无法截取局部截图。');
      }
      const docClip = toDocumentScreenshotClip(viewportClip, layout.pageX, layout.pageY);
      const connection = await this.connection();
      const captureAtScale = async (scale: number) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const pending = connection.send('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          captureBeyondViewport: false,
          clip: { x: docClip.x, y: docClip.y, width: docClip.width, height: docClip.height, scale },
        });
        try {
          const reply = await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Element screenshot capture timed out.')), 10000);
              timer.unref();
            }),
          ]);
          return Buffer.from(reply.data, 'base64');
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      const preferredScale = Math.min(Math.max(1, viewport.device_scale_factor || 1), 2);
      let bytes = await captureAtScale(preferredScale);
      if (bytes.length > 4 * 1024 * 1024 && preferredScale > 1) {
        bytes = await captureAtScale(1);
      }
      if (pageRevision !== this.pageRevision || viewportEpoch !== this.viewportEpoch) {
        fail('BROWSER_PICK_STALE', '页面在截图过程中已发生变化，请重新选取元素。');
      }
      return bytes;
    });
  }

  /** Interrupts an active navigation out-of-band without queuing behind the pending goto. */
  async stopNavigation(_ownerId?: string, navigationId?: number): Promise<BrowserLiveState> {
    this.requireOpen();
    const currentId = this.navigationId || 1;
    if (navigationId !== undefined && navigationId !== currentId) {
      return this.state();
    }
    this.stoppedNavigationIds.add(currentId);
    if (this.activeNavigationId) this.stoppedNavigationIds.add(this.activeNavigationId);
    while (this.stoppedNavigationIds.size > 64) {
      this.stoppedNavigationIds.delete(this.stoppedNavigationIds.values().next().value!);
    }
    this.loading = false;
    this.loadPhase = 'stopped';
    this.lastError = null;
    this.pageRevision++;
    const abort = this.activeNavigationAbort;
    this.activeNavigationAbort = undefined;
    abort?.();
    this.emitState();
    try {
      if (this.isRealPage()) {
        const cdp = await this.connection();
        await cdp.send('Page.stopLoading');
      } else {
        const customStop = (this.page as unknown as { stopLoading?: () => Promise<void> }).stopLoading;
        if (typeof customStop === 'function') await customStop();
      }
    } catch {
      // Page may have already stopped or settled.
    }
    await this.refreshNavigationHistory().catch(() => {});
    this.requestFrame(true);
    this.emitState();
    return this.state();
  }

  private requireOpen() {
    if (this.closed || this.page.isClosed()) fail('BROWSER_CLOSED', 'This browser page is closed.');
  }

  private enqueue<T>(work: () => Promise<T>, priority = false): Promise<T> {
    this.requireOpen();
    if (!priority && this.queued >= MAX_QUEUE) fail('BUSY', 'Browser input queue is full.');
    this.queued++;
    const result = this.tail.then(async () => {
      this.requireOpen();
      return work();
    });
    this.tail = result
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        this.queued--;
      });
    return result;
  }

  private async visualScript(script: string): Promise<number> {
    // A page frozen by a modal dialog must not stall release or takeover.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.page.evaluate<{ glideMs?: number } | undefined>(script),
        new Promise<undefined>(resolve => {
          timer = setTimeout(() => resolve(undefined), 2000);
          timer.unref();
        }),
      ]);
      return result?.glideMs ?? 0;
    } catch {
      // Navigation and frame teardown must not fail the underlying tool.
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }

  async showVisualCursor(input: BrowserVisualStepInput): Promise<number> {
    if (this.closed || this.mode !== 'agent' || !this.agentId) return 0;
    return this.visualScript(buildVisualCursorUpdateScript({
      agentName: this.agentLabel, fastMode: shouldUseFastCursor(), ...input,
    }));
  }

  async showThinkingCursor(agentName = this.agentLabel) {
    if (!this.closed && this.mode === 'agent' && this.agentId)
      await this.visualScript(buildVisualCursorThinkingScript(agentName));
  }

  async showAttentionCursor(label: string) {
    await this.showVisualCursor({ mode: 'attention', label });
  }

  private screenshotHiding = 0;

  async hideVisualCursorForScreenshot() {
    this.screenshotHiding++;
    await this.visualScript(buildVisualCursorHideForScreenshotScript());
  }

  async restoreVisualCursorAfterScreenshot() {
    this.screenshotHiding = Math.max(0, this.screenshotHiding - 1);
    await this.visualScript(buildVisualCursorRestoreAfterScreenshotScript());
  }

  async dismissVisualCursor() {
    clearTimeout(this.leaseExpiryTimer);
    await this.visualScript(buildVisualCursorDismissScript());
  }

  /** Optional read lease covers Agent's observe-think-act interval. */
  observe(actor?: BrowserActor) {
    this.requireOpen();
    if (!actor) return;
    if (this.mode !== 'agent') return;
    if (this.agentId && this.agentId !== actor.session_id && this.agentExpires > Date.now())
      fail(
        'BROWSER_BUSY',
        'Another Agent currently controls this page. Read again after its lease ends.',
      );
    const changed = this.agentId !== actor.session_id;
    this.agentId = actor.session_id;
    this.agentLabel = actor.label?.trim() || (changed ? 'AI' : this.agentLabel);
    this.renewAgent();
    if (changed) this.emitState();
  }

  /** Releases only this execution's observation lease, after its in-flight work. */
  async releaseAgent(sessionId: string): Promise<BrowserLiveState> {
    id.parse(sessionId);
    this.requireOpen();
    if (this.mode !== 'agent' || this.agentId !== sessionId) return this.state();
    return this.enqueue(async () => {
      if (this.mode === 'agent' && this.agentId === sessionId) {
        this.agentId = null;
        this.agentExpires = 0;
        await this.dismissVisualCursor();
        this.emitState();
        this.record('control.agent_released', { session_id: sessionId });
      }
      return this.state();
    }, true);
  }

  private assertAgent(actor: BrowserActor | undefined, epoch: number) {
    if (this.mode !== 'agent' || epoch !== this.controlEpoch)
      fail(
        'BROWSER_OWNER_CONTROLLED',
        this.automaticOwner
          ? 'The user is interacting with this page. Wait briefly, then read the current page before acting.'
          : 'The user has taken control of this page. Wait until control is returned.',
      );
    this.assertAutomation(epoch);
    if (actor?.expected_revision !== undefined && actor.expected_revision !== this.pageRevision)
      fail(
        'BROWSER_PAGE_CHANGED',
        'The page changed since it was observed. Read the current page before acting.',
      );
    if (actor) this.observe(actor);
  }

  assertAgentControl(actor: BrowserActor | undefined, expectedEpoch?: number): number {
    this.requireOpen();
    const epoch = expectedEpoch ?? this.controlEpoch;
    this.assertAgent(actor, epoch);
    try {
      actor?.before_action?.();
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    return epoch;
  }

  async runUrgentAction<T>(actor: BrowserActor | undefined, work: () => Promise<T>): Promise<T> {
    const epoch = this.assertAgentControl(actor);
    try {
      this.pageRevision++;
      this.lastMouseX = undefined;
      this.lastMouseY = undefined;
      this.interacting();
      return await work();
    } finally {
      if (actor && this.agentId === actor.session_id) this.renewAgent();
      void this.refreshTitle();
      this.requestFrame(true);
    }
  }

  async runAction<T>(actor: BrowserActor | undefined, work: (controlEpoch: number) => Promise<T>): Promise<T> {
    const epoch = this.controlEpoch;
    this.requireOpen();
    this.assertAgent(actor, epoch);
    return this.enqueue(async () => {
      await this.checkVerification();
      this.assertAgent(actor, epoch);
      try { actor?.before_action?.(); } catch(error) { markRequestRejected(error); throw error; }
      try {
        this.pageRevision++;
        this.lastMouseX = undefined;
        this.lastMouseY = undefined;
        this.interacting();
        return await work(epoch);
      } finally {
        if (actor && this.agentId === actor.session_id) this.renewAgent();
        // Never block action completion on page.title(), which Chromium pauses while
        // a JS modal dialog (alert/confirm/prompt) is open.
        void this.refreshTitle();
        this.requestFrame(true);
      }
    });
  }

  async takeControl(ownerId: string, automatic = false): Promise<BrowserLiveState> {
    id.parse(ownerId);
    this.requireOpen();
    if (this.mode === 'owner' && this.ownerId === ownerId && this.ownerExpires > Date.now()) {
      this.automaticOwner = automatic;
      this.renewOwner();
      return this.state();
    }
    const epoch = ++this.controlEpoch;
    this.mode = 'taking_over';
    this.ownerId = ownerId;
    this.automaticOwner = automatic;
    // A takeover must finish the in-flight action before its idle clock starts.
    this.ownerExpires = Date.now() + OWNER_LEASE_MS;
    this.agentId = null;
    this.agentExpires = 0;
    void this.dismissVisualCursor();
    this.inputs.clear();
    this.lastInput = 0;
    this.record('control.taking_over', { control_epoch: epoch });
    return this.enqueue(async () => {
      if (epoch !== this.controlEpoch || ownerId !== this.ownerId)
        fail('BROWSER_CONTROL_CHANGED', 'A newer control request replaced this request.');
      await this.releaseHeld();
      this.mode = 'owner';
      this.renewOwner();
      this.record('control.owner', { control_epoch: epoch, automatic });
      return this.state();
    }, true);
  }

  private assertOwner(ownerId: string, epoch: number) {
    if (
      this.mode !== 'owner' ||
      this.ownerId !== ownerId ||
      this.controlEpoch !== epoch ||
      this.ownerExpires <= Date.now()
    )
      fail(
        'BROWSER_CONTROL_CHANGED',
        'Browser control has expired or belongs to another viewer. Take control again.',
      );
  }

  private renewOwner() {
    const holding = this.keys.size > 0 || this.buttons.size > 0;
    this.ownerExpires = Date.now() + (this.automaticOwner && !holding && !this.embedded
      ? AUTOMATIC_OWNER_IDLE_MS : OWNER_LEASE_MS);
  }

  async returnControl(ownerId: string, epoch: number): Promise<BrowserLiveState> {
    this.requireOpen();
    this.assertOwner(ownerId, epoch);
    const nextEpoch = ++this.controlEpoch;
    this.mode = 'taking_over';
    return this.enqueue(async () => {
      if (nextEpoch !== this.controlEpoch || this.ownerId !== ownerId)
        fail('BROWSER_CONTROL_CHANGED', 'A newer control request replaced this request.');
      await this.releaseHeld();
      this.ownerId = null;
      this.automaticOwner = false;
      this.ownerExpires = 0;
      this.agentId = null;
      this.agentExpires = 0;
      this.mode = 'agent';
      this.inputs.clear();
      this.lastInput = 0;
      this.record('control.agent', { control_epoch: nextEpoch });
      return this.state();
    }, true);
  }

  /** Automatic interaction ends on disconnect; legacy explicit control stays paused. */
  async disconnectOwner(ownerId: string): Promise<BrowserLiveState> {
    if (this.closed) return this.state();
    if (this.ownerId !== ownerId) return this.state();
    const epoch = ++this.controlEpoch;
    const automatic = this.automaticOwner;
    this.mode = 'taking_over';
    this.ownerId = null;
    this.ownerExpires = 0;
    this.automaticOwner = false;
    this.inputs.clear();
    this.lastInput = 0;
    return this.enqueue(async () => {
      await this.releaseHeld();
      if (epoch === this.controlEpoch) this.mode = automatic ? 'agent' : 'owner';
      this.record('control.disconnected', { control_epoch: epoch, automatic });
      return this.state();
    }, true);
  }

  private expireOwner() {
    if (this.closed || this.mode !== 'owner' || !this.ownerId || Date.now() < this.ownerExpires) return;
    // Do not let an idle timer invalidate accepted input that is still in flight.
    if (this.automaticOwner && this.queued > 0) return;
    void this.disconnectOwner(this.ownerId).catch(() => {});
  }

  input(value: BrowserOwnerInput): Promise<BrowserLiveState> {
    const p = browserOwnerInputSchema.parse(value);
    this.requireOpen();
    this.assertOwner(p.owner_id, p.control_epoch);
    const digest = createHash('sha256').update(JSON.stringify(p)).digest('hex');
    const previous = this.inputs.get(p.sequence);
    if (previous) {
      if (previous.hash !== digest)
        fail('VERSION_CONFLICT', 'An input sequence cannot be reused with different content.');
      return previous.promise;
    }
    if (p.sequence <= this.lastInput)
      fail(
        'BROWSER_INPUT_STALE',
        'This input sequence has already passed. Input is never replayed automatically.',
      );
    // Accepted gestures wait behind the current atomic page action, not an idle deadline.
    this.ownerExpires = Date.now() + OWNER_LEASE_MS;
    const promise = this.enqueue(async () => {
      this.assertOwner(p.owner_id, p.control_epoch);
      const release = ['up', 'key_up', 'release'].includes(p.input.type);
      if (!release && p.viewport_epoch !== this.viewportEpoch)
        fail(
          'BROWSER_VIEWPORT_CHANGED',
          'The page or viewport changed. Wait for the current frame before sending input.',
        );
      this.ownerExpires = Date.now() + OWNER_LEASE_MS;
      this.interacting();
      await this.executeInput(p);
      this.lastInputDoneAt = Date.now();
      this.renewOwner();
      if (p.input.type !== 'release' && p.input.type !== 'move') this.pageRevision++;
      if (p.input.type === 'navigate' || p.input.type === 'history') {
        if (this.stoppedNavigationIds.has(this.navigationId)) {
          void this.refreshTitle();
        } else {
          await this.refreshTitle();
        }
      } else if (Date.now() - this.lastTitleReadAt >= 1000) {
        void this.refreshTitle();
      }
      if (!this.cdpScreencastSession) {
        this.requestFrame(true);
      } else if (
        p.input.type === 'navigate' ||
        p.input.type === 'history' ||
        p.input.type === 'resize'
      ) {
        this.requestFrame(true);
      } else if (p.input.type !== 'move') {
        this.requestFrame(false);
      }
      return this.state();
    });
    this.lastInput = p.sequence;
    this.inputs.set(p.sequence, { hash: digest, promise });
    while (this.inputs.size > 128) this.inputs.delete(this.inputs.keys().next().value!);
    return promise;
  }

  /** Owner display sizing is independent of input ownership. It cannot interrupt a gesture. */
  configureViewport(value: BrowserViewport): Promise<BrowserLiveState> {
    return this.configureDisplay(browserViewportSchema.parse(value));
  }

  private refreshAppMode() {
    if (this.stageAppMode === undefined || this.navigationMode !== 'public_web' || this.closed ||
        this.verificationAttention || isAuthOrChallengeUrl(this.page.url())) return;
    return applyWebAiAppMode(this.page, this.stageAppMode).catch(() => {});
  }

  syncViewport(input: StageViewport, appMode: boolean) {
    return this.configureDisplay({ viewer_id: input.viewer_id, ...stageMetrics(input) }, input.color_scheme, appMode);
  }

  attachFiles(input: StageFiles) {
    const assertCurrent = () => {
      this.assertOwner(input.owner_id, input.control_epoch);
      if (this.navigationMode !== 'public_web' || !webAiRecipe(this.page.url()) || this.currentAttention())
        fail('SCOPE_DENIED', 'Attachments require an available Web AI composer.');
      if (this.pageRevision !== input.page_revision || this.viewportEpoch !== input.viewport_epoch)
        fail('BROWSER_PAGE_CHANGED', 'The attachment destination changed.');
    };
    assertCurrent();
    const payload = ownerUploadPayload(input.files);
    return this.enqueue(async () => {
      await this.checkVerification();
      assertCurrent();
      const recipe = webAiRecipe(this.page.url())!;
      const editor = await this.page.locator(recipe.editor).filter({ visible: true }).first().elementHandle({ timeout: 2500 });
      try {
        assertCurrent();
        await dispatchComposerFiles(editor, payload.length, input.mode === 'paste', assertCurrent,
          staging => staging.setInputFiles(payload, { timeout: 5000 }));
        this.pageRevision++;
        this.renewOwner();
        this.requestFrame(true);
        return this.state();
      } finally {
        await editor.dispose().catch(() => {});
      }
    });
  }

  private configureDisplay(p: BrowserViewport, scheme?: 'light' | 'dark', appMode?: boolean) {
    this.requireOpen();
    const assertReady = () => {
      if (this.keys.size || this.buttons.size || this.mode === 'taking_over' ||
          (this.ownerId && this.ownerId !== p.viewer_id && this.ownerExpires > Date.now()))
        fail('BROWSER_BUSY', 'Wait for the current browser interaction before resizing the view.');
    };
    const resize = () => {
      const viewport = this.page.viewportSize();
      return viewport?.width !== p.width || viewport.height !== p.height ||
        this.deviceScaleFactor !== p.device_scale_factor;
    };
    const changeMode = () => this.navigationMode === 'public_web' &&
      appMode !== undefined && this.stageAppMode !== appMode;
    const unchanged = () => !resize() && (!scheme || scheme === this.colorScheme) && !changeMode();
    // Coalesce a burst without jumping over a queued resize or Owner action.
    if (!this.queued && unchanged()) return Promise.resolve(this.state());
    const key = JSON.stringify([p.viewer_id, p.width, p.height, p.device_scale_factor, scheme, appMode]);
    if (this.pendingDisplay?.key === key && this.pendingDisplay.tail === this.tail)
      return this.pendingDisplay.result;
    assertReady();
    const result = this.enqueue(async () => {
      if (unchanged()) return this.state();
      assertReady();
      if (resize()) await this.applyViewport(p.width, p.height, p.device_scale_factor);
      if (scheme && scheme !== this.colorScheme) {
        await this.page.emulateMedia({ colorScheme: scheme });
        this.colorScheme = scheme;
      }
      if (changeMode()) {
        if (!this.verificationAttention && !isAuthOrChallengeUrl(this.page.url()))
          await this.checkVerification();
        this.stageAppMode = appMode;
        await this.refreshAppMode();
      }
      if (scheme) this.requestFrame(true);
      return this.state();
    });
    this.pendingDisplay = { key, tail: this.tail, result };
    void this.tail.then(() => {
      if (this.pendingDisplay?.result === result) this.pendingDisplay = undefined;
    });
    return result;
  }

  async emulate(input: {
    width?: number;
    height?: number;
    device_scale_factor?: number;
    is_mobile?: boolean;
    color_scheme?: 'light' | 'dark' | 'system';
  }): Promise<BrowserLiveState> {
    this.requireOpen();
    return this.enqueue(async () => {
      const current = this.page.viewportSize() ?? { width: 1280, height: 800 };
      const width = input.width ?? current.width;
      const height = input.height ?? current.height;
      const scale = input.device_scale_factor ?? this.deviceScaleFactor;
      const mobile = input.is_mobile ?? this.isMobileEmulated;
      const viewportChanged =
        width !== current.width ||
        height !== current.height ||
        scale !== this.deviceScaleFactor ||
        mobile !== this.isMobileEmulated;
      if (viewportChanged) {
        this.viewportChanging = true;
        this.viewportEpoch++;
        this.viewportChangedAt = Date.now();
        this.lastNavigationAt = this.viewportChangedAt;
        this.lastSharpCaptureEndAt = 0;
        this.lastMouseX = undefined;
        this.lastMouseY = undefined;
        this.latestFrame = undefined;
        this.lastDamage = undefined;
        this.lastDamageMeta = undefined;
        this.directFrame = undefined;
        try {
          await this.serializeCapture(async () => {
            await this.page.setViewportSize({ width, height });
            const connection = await this.connection();
            await connection.send('Emulation.setDeviceMetricsOverride', {
              width,
              height,
              deviceScaleFactor: scale,
              mobile,
            });
            await connection
              .send('Emulation.setTouchEmulationEnabled', {
                enabled: mobile,
                maxTouchPoints: mobile ? 5 : 1,
              })
              .catch(() => {});
            this.deviceScaleFactor = scale;
            this.isMobileEmulated = mobile;
            this.viewportChangedAt = Date.now();
          });
        } finally {
          this.viewportChanging = false;
        }
      }
      if (input.color_scheme !== undefined) {
        await this.page.emulateMedia({
          colorScheme: input.color_scheme === 'system' ? null : input.color_scheme,
        });
        this.colorScheme = input.color_scheme;
      }
      if (viewportChanged) await this.restartCdpScreencast();
      this.requestFrame(true);
      this.emitState();
      return this.state();
    });
  }

  private connection(): Promise<CDPSession> {
    this.requireOpen();
    if (!this.devtools) {
      this.devtools = this.page.context().newCDPSession(this.page).catch((error) => {
        this.devtools = undefined;
        throw error;
      });
    }
    return this.devtools;
  }

  private async applyViewport(width: number, height: number, scale: number) {
    this.viewportChanging = true;
    this.viewportEpoch++;
    this.viewportChangedAt = Date.now();
    this.lastNavigationAt = this.viewportChangedAt;
    this.lastSharpCaptureEndAt = 0;
    this.lastMouseX = undefined;
    this.lastMouseY = undefined;
    this.pageRevision++;
    this.latestFrame = undefined;
    this.lastDamage = undefined;
    this.lastDamageMeta = undefined;
    this.directFrame = undefined;
    try {
      // Chromium capture temporarily applies and restores metrics. A resize must
      // not race that restoration, which would silently undo the new DPR.
      await this.serializeCapture(async () => {
        await this.page.setViewportSize({ width, height });
        this.deviceScaleFactor = 1;
        const connection = await this.connection();
        await connection.send('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: scale, mobile: false,
        });
        this.deviceScaleFactor = scale;
        this.viewportChangedAt = Date.now();
        this.lastFrameAt = 0;
        this.lastDirectFrameAt = 0;
        if (this.streamRunning && this.cdpScreencastSession) {
          await this.startCdpScreencast(this.streamGeneration).catch(() => {});
        }
      });
    } finally {
      this.viewportChanging = false;
      this.requestFrame(true);
      this.emitState();
    }
  }

  private async raceNavigation<T>(navId: number, navPromise: Promise<T>): Promise<T | void> {
    // Prevent unhandledRejection if stopNavigation() aborts the race before Playwright settles.
    navPromise.catch(() => {});
    if (this.stoppedNavigationIds.has(navId) || this.closed) {
      return;
    }
    let abortFn: (() => void) | undefined;
    const abortPromise = new Promise<void>((resolve) => {
      abortFn = resolve;
    });
    this.activeNavigationAbort = abortFn;
    try {
      await Promise.race([navPromise, abortPromise]);
    } finally {
      if (this.activeNavigationAbort === abortFn) {
        this.activeNavigationAbort = undefined;
      }
    }
  }

  private async executeInput(p: Input) {
    const input = p.input;
    if ('x' in input) {
      const viewport = this.state();
      if (input.x > viewport.width || input.y > viewport.height)
        fail('BROWSER_VIEWPORT_CHANGED', 'Pointer coordinates are outside the current viewport.');
    }
    let resolvedNavigateUrl: string | undefined;
    if (input.type === 'navigate') {
      resolvedNavigateUrl =
        this.navigationMode === 'service' && this.displayOrigin
          ? mapDisplayUrlToRuntime(input.url, this.origin, this.displayOrigin)
          : input.url;
      this.checkUrl(resolvedNavigateUrl);
    }
    if (input.type === 'down') {
      this.lastUserGestureAt = Date.now();
      if (input.button === 'middle') this.lastMiddleClickAt = Date.now();
    } else if (input.type === 'key_down') {
      this.lastUserGestureAt = Date.now();
    }
    const isNavigation = input.type === 'navigate' || input.type === 'history';
    let navId = 0;
    let targetHref: string | undefined;
    if (isNavigation) {
      if (input.type === 'history' && (input.direction === 'back' || input.direction === 'forward')) {
        if (this.hasHistoryState) {
          await this.refreshNavigationHistory().catch(() => {});
          if (input.direction === 'back' && !this.canGoBack) return;
          if (input.direction === 'forward' && !this.canGoForward) return;
        }
      }
      if (this.isRealPage()) {
        await this.ensureStreamObserver().catch(() => {});
      }
      navId = ++this.navigationId;
      this.activeNavigationId = navId;
      this.sawFrameStartForNavId = false;
      this.lastNavigationAt = Date.now();
      this.loading = true;
      this.loadPhase = 'loading';
      this.lastError = null;
      this.emitState();
    }
    try {
      switch (input.type) {
        case 'move':
          await this.page.mouse.move(input.x, input.y);
          this.lastMouseX = input.x;
          this.lastMouseY = input.y;
          break;
        case 'down':
          await this.page.mouse.move(input.x, input.y);
          this.lastMouseX = input.x;
          this.lastMouseY = input.y;
          this.buttons.add(input.button);
          await this.page.mouse.down({ button: input.button });
          break;
        case 'up':
          await this.page.mouse.move(input.x, input.y);
          this.lastMouseX = input.x;
          this.lastMouseY = input.y;
          await this.page.mouse.up({ button: input.button });
          this.buttons.delete(input.button);
          break;
        case 'wheel':
          if (this.isRealPage()) {
            const cdp = await this.connection();
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mouseWheel',
              x: input.x,
              y: input.y,
              deltaX: input.delta_x,
              deltaY: input.delta_y,
            });
            this.lastMouseX = input.x;
            this.lastMouseY = input.y;
          } else {
            if (
              this.lastMouseX === undefined ||
              this.lastMouseY === undefined ||
              Math.abs(this.lastMouseX - input.x) >= 0.5 ||
              Math.abs(this.lastMouseY - input.y) >= 0.5
            ) {
              await this.page.mouse.move(input.x, input.y);
              this.lastMouseX = input.x;
              this.lastMouseY = input.y;
            }
            await this.page.mouse.wheel(input.delta_x, input.delta_y);
          }
          break;
        case 'key_down':
          this.keys.add(input.key);
          await this.page.keyboard.down(input.key);
          break;
        case 'key_up':
          await this.page.keyboard.up(input.key);
          this.keys.delete(input.key);
          break;
        case 'text':
          await this.page.keyboard.insertText(input.text);
          break;
        case 'release':
          await this.releaseHeld();
          break;
        case 'history':
          await this.releaseHeld();
          targetHref = this.page.url();
          await this.raceNavigation(
            navId,
            input.direction === 'back'
              ? this.page.goBack({ waitUntil: 'domcontentloaded' })
              : input.direction === 'forward'
                ? this.page.goForward({ waitUntil: 'domcontentloaded' })
                : this.page.reload({ waitUntil: 'domcontentloaded' }),
          );
          break;
        case 'resize':
          await this.releaseHeld();
          await this.applyViewport(input.width, input.height, this.deviceScaleFactor);
          break;
        case 'navigate':
          await this.releaseHeld();
          targetHref = new URL(
            resolvedNavigateUrl ?? input.url,
            this.navigationMode === 'public_web' ? this.page.url() : this.origin,
          ).href;
          await this.raceNavigation(
            navId,
            this.page.goto(targetHref, {
              waitUntil: 'domcontentloaded',
            }),
          );
          break;
      }
      if (isNavigation) {
        if (this.activeNavigationId === navId) this.activeNavigationId = 0;
        const stopped = this.stoppedNavigationIds.has(navId);
        if (navId === this.navigationId) {
          this.loading = false;
          if (!stopped) {
            this.loadPhase = 'idle';
            this.lastError = null;
          } else {
            this.loadPhase = 'stopped';
          }
        }
        if (stopped) {
          void this.refreshNavigationHistory().catch(() => {});
        } else {
          await this.refreshNavigationHistory().catch(() => {});
        }
        this.emitState();
      }
    } catch (error) {
      await this.releaseHeld();
      if (isNavigation) {
        if (this.activeNavigationId === navId) this.activeNavigationId = 0;
        if (this.stoppedNavigationIds.has(navId) || (navId < this.navigationId && isNavigationAbortError(error))) {
          if (navId === this.navigationId) {
            this.loading = false;
            this.loadPhase = 'stopped';
            this.lastError = null;
          }
          await this.refreshNavigationHistory().catch(() => {});
          this.emitState();
          return;
        }
        const classified = classifyBrowserFailure(
          'navigation',
          error,
          this.networkFailureObject(),
          this.navigationMode,
        );
        if (navId === this.navigationId) {
          this.loading = false;
          this.loadPhase = 'error';
          this.lastError = {
            category: classified.category,
            stage: 'navigation',
            message: classified.message,
            url: sanitizeBrowserDisplayUrl(
              mapRuntimeUrlToDisplay(targetHref ?? this.page.url(), this.origin, this.displayOrigin),
            ),
            uncertain: true,
            at: new Date().toISOString(),
          };
          this.emitState();
        }
        fail('BROWSER_EFFECT_UNKNOWN', classified.message);
      }
      const net = this.networkFailureObject();
      fail(
        'BROWSER_EFFECT_UNKNOWN',
        'Browser input may have taken effect. Inspect the current page before another action.'+(net?.message ? ' ' + net.message : ''),
      );
    }
  }

  private checkUrl(value: string) {
    if (this.navigationMode === 'public_web') {
      try { publicBrowserTarget(value, this.page.url()); }
      catch(error) { markRequestRejected(error);throw error; }
      return;
    }
    let target: URL;
    try {
      target = new URL(value, this.origin);
    } catch {
      fail('INVALID_REQUEST', 'Invalid browser URL.');
    }
    if (target.origin !== this.origin || target.username || target.password)
      fail('SCOPE_DENIED', 'Navigation is limited to the registered development service origin.');
  }

  private async releaseHeld() {
    for (const key of this.keys) {
      try {
        await this.page.keyboard.up(key);
      } catch {}
    }
    for (const held of this.buttons) {
      try {
        await this.page.mouse.up({ button: held });
      } catch {}
    }
    this.keys.clear();
    this.buttons.clear();
    this.lastMouseX = undefined;
    this.lastMouseY = undefined;
  }

  async subscribe(listener: Listener): Promise<() => Promise<void>> {
    this.requireOpen();
    if (this.viewers.size >= 4) fail('BUSY', 'This page already has four live viewers.');
    const viewer: Viewer = { listener, busy: false, active: true };
    this.viewers.add(viewer);
    try {
      await this.reconcileStream();
    } catch (error) {
      viewer.active = false;
      this.viewers.delete(viewer);
      throw error;
    }
    if (this.latestFrame) this.deliver(viewer, this.latestFrame);
    return async () => {
      if (!viewer.active) return;
      viewer.active = false;
      viewer.pending = undefined;
      this.viewers.delete(viewer);
      await this.reconcileStream();
    };
  }

  private serializeScreencast<T>(work: () => Promise<T>): Promise<T> {
    const result = this.screencastTransition.catch(() => {}).then(work);
    this.screencastTransition = result.then(() => {}, () => {});
    return result;
  }

  private async stopCdpScreencastUnlocked(): Promise<void> {
    const session = this.cdpScreencastSession;
    const handler = this.cdpScreencastHandler;
    this.cdpScreencastSession = undefined;
    this.cdpScreencastHandler = undefined;
    if (session && handler) {
      session.off('Page.screencastFrame', handler);
      await session.send('Page.stopScreencast').catch(() => {});
    }
  }

  private stopCdpScreencast(): Promise<void> {
    return this.serializeScreencast(() => this.stopCdpScreencastUnlocked());
  }

  private startCdpScreencast(generation: number): Promise<void> {
    return this.serializeScreencast(async () => {
      const cdp = await this.connection();
      if (generation !== this.streamGeneration || this.closed || !this.streamRunning) return;
      await this.stopCdpScreencastUnlocked();
      const state = this.state();
      const dpr = Math.max(1, Math.min(3, state.device_scale_factor));
      const maxWidth = Math.max(1, Math.round(state.width * dpr));
      const maxHeight = Math.max(1, Math.round(state.height * dpr));
      const handler = (params: {
        data: string;
        sessionId: number;
        metadata?: {
          deviceWidth?: number;
          deviceHeight?: number;
          scrollOffsetX?: number;
          scrollOffsetY?: number;
          timestamp?: number;
        };
      }) => {
        // Immediately acknowledge every compositor frame so Chromium never stalls the screencast pipeline.
        void cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
        if (generation !== this.streamGeneration || this.closed || !this.streamRunning) return;
        const now = Date.now();
        const bytes = Buffer.from(params.data, 'base64');
        if (bytes.length === 0) return;
        if (bytes.length > MAX_FRAME_BYTES) {
          this.requestFrame();
          return;
        }
        if (this.lastDamage?.equals(bytes) && sameScreencastViewport(this.lastDamageMeta, params.metadata)) return;
        const cur = this.state();
        const withinSharpEchoWindow =
          this.sharpCaptureInFlight ||
          (this.lastSharpCaptureEndAt > 0 && now - this.lastSharpCaptureEndAt <= SHARP_CAPTURE_ECHO_WINDOW_MS);
        // Suppress ONLY Chromium's transient DPR metric-restore echo triggered by Page.captureScreenshot:
        // - At DPR=1, static-page echoes are byte-identical to lastDamage (already deduplicated above),
        //   so any non-identical frame after sharpCaptureInFlight ends is a real paint and never dropped.
        // - At DPR>1, Page.captureScreenshot emits at most one scale-transition echo before restoring to
        //   a byte-identical frame; do NOT overwrite lastDamage when suppressing so the restored frame
        //   still matches lastDamage.equals(bytes).
        // - Never suppress while loading, before first frame, when lastDamage is unset (first paint after
        //   nav/resize), or when scroll/viewport metadata changed.
        const isDprSharpEcho =
          withinSharpEchoWindow &&
          (this.sharpCaptureInFlight || cur.device_scale_factor > 1) &&
          this.sharpEchoSuppressed < 1 &&
          !this.loading &&
          Boolean(this.latestFrame) &&
          this.lastDamage !== undefined &&
          this.lastInteractionAt < this.lastSharpCaptureStartAt &&
          this.lastNavigationAt < this.lastSharpCaptureStartAt &&
          sameScreencastViewport(this.lastDamageMeta, params.metadata);
        if (isDprSharpEcho) {
          this.sharpEchoSuppressed++;
          return;
        }
        this.lastDamage = bytes;
        this.lastDamageMeta = params.metadata;
        const rawFrame: CompositorFrame = {
          data: bytes,
          timestamp: now,
          viewportWidth: cur.width,
          viewportHeight: cur.height,
        };
        if (this.directFramesAllowed() && this.queueDirectFrame(rawFrame)) {
          this.scheduleSharpFrame();
          return;
        }
        // When the initial/post-viewport captureFrame is already in flight (!latestFrame && captureBusy),
        // don't arm an immediate second back-to-back Page.captureScreenshot (which stalls active animations);
        // schedule a deferred idle sharp check instead so static paints still settle cleanly.
        if (this.captureBusy && !this.latestFrame) {
          this.scheduleSharpFrame();
          return;
        }
        this.requestFrame();
      };
      this.cdpScreencastSession = cdp;
      this.cdpScreencastHandler = handler;
      cdp.on('Page.screencastFrame', handler);
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 82,
        maxWidth,
        maxHeight,
        everyNthFrame: 1,
      });
    });
  }

  private async restartCdpScreencast(): Promise<void> {
    if (!this.streamRunning || !this.isRealPage() || this.closed) return;
    const generation = this.streamGeneration;
    await this.startCdpScreencast(generation).catch(() => {});
  }

  /** Viewer-initiated recovery nudge when the client detects a stale viewport epoch or missed frame. */
  requestSyncFrame(): BrowserLiveState {
    this.requireOpen();
    if (this.streamRunning && !this.closed) {
      if (this.isRealPage() && !this.cdpScreencastSession) {
        void this.restartCdpScreencast();
      }
      this.requestFrame(true);
    }
    return this.state();
  }

  private reconcileStream(): Promise<void> {
    const next = this.streamTransition
      .catch(() => {})
      .then(async () => {
        const wanted = !this.embedded && !this.closed && this.viewers.size > 0;
        if (wanted === this.streamRunning) return;
        if (!wanted) {
          this.streamRunning = false;
          this.streamGeneration++;
          this.clearFrameTimers();
          this.latestFrame = undefined;
          this.lastDamage = undefined;
          this.lastDamageMeta = undefined;
          this.directFrame = undefined;
          this.lastSharpCaptureStartAt = 0;
          this.lastSharpCaptureEndAt = 0;
          this.sharpCaptureInFlight = false;
          this.captureWanted = false;
          await this.stopCdpScreencast();
          try {
            await this.page.screencast?.stop?.();
          } catch {}
          return;
        }
        const generation = ++this.streamGeneration;
        this.streamRunning = true;
        this.lastFrameAt = 0;
        try {
          if (this.isRealPage()) {
            await this.startCdpScreencast(generation);
          } else {
            await this.page.screencast.start({
              size: { width: 1600, height: 1200 },
              quality: 94,
              fps: 30,
              onFrame: (frame) => {
                if (generation !== this.streamGeneration || this.closed || !this.streamRunning)
                  return;
                if (this.lastDamage?.equals(frame.data)) return;
                this.lastDamage = frame.data.length <= MAX_FRAME_BYTES ? frame.data : undefined;
                if (this.directFramesAllowed() && this.queueDirectFrame(frame)) return;
                this.requestFrame();
              },
            });
          }
          // Static pages need an initial sharp frame even without a compositor update.
          this.requestFrame();
        } catch (error) {
          this.streamRunning = false;
          this.streamGeneration++;
          this.clearFrameTimers();
          await this.stopCdpScreencast();
          throw error;
        }
      });
    this.streamTransition = next;
    return next;
  }

  private scheduleSharpFrame() {
    if (this.sharpFrameTimer) clearTimeout(this.sharpFrameTimer);
    this.sharpFrameTimer = setTimeout(() => {
      this.sharpFrameTimer = undefined;
      this.requestFrame(true);
    }, SHARP_FRAME_IDLE_MS + 10);
    this.sharpFrameTimer.unref();
  }

  private interacting() {
    this.lastInteractionAt = Date.now();
    this.scheduleSharpFrame();
  }

  private requestFrame(immediate = false) {
    if (this.closed || !this.streamRunning) return;
    this.captureWanted = true;
    if (immediate && this.frameTimer) {
      clearTimeout(this.frameTimer);
      this.frameTimer = undefined;
    }
    this.scheduleFrame(!immediate);
  }

  private directFramesAllowed() {
    // Keep initial / post-navigation / post-viewport frame as lossless HiDPI PNG first.
    if (!this.latestFrame) return false;
    // Direct CDP Page.startScreencast streams compositor frames at up to 60 FPS across ALL DPRs (1x-3x),
    // including during continuous CSS/canvas animations without starving capture serialization.
    if (this.cdpScreencastSession) {
      return true;
    }
    return this.state().device_scale_factor === 1 && Date.now() - this.lastInteractionAt < SHARP_FRAME_IDLE_MS;
  }

  private queueDirectFrame(raw: CompositorFrame): boolean {
    const state = this.state();
    const size = imageDimensions(raw.data, 'image/jpeg');
    const minCssWidth = Math.round(state.width * 0.98);
    const minCssHeight = Math.round(state.height * 0.98);
    const maxPhysicalWidth = Math.ceil(state.width * Math.max(1, state.device_scale_factor) * 1.02);
    const maxPhysicalHeight = Math.ceil(state.height * Math.max(1, state.device_scale_factor) * 1.02);
    const aspectMismatch =
      !size ||
      size.width <= 0 ||
      size.height <= 0 ||
      state.height <= 0 ||
      Math.abs(size.width / size.height - state.width / state.height) > 0.025;
    if (
      this.viewportChanging ||
      raw.timestamp < this.viewportChangedAt ||
      raw.data.length > MAX_FRAME_BYTES ||
      raw.viewportWidth !== state.width ||
      raw.viewportHeight !== state.height ||
      !size ||
      aspectMismatch ||
      size.width < minCssWidth ||
      size.height < minCssHeight ||
      size.width > maxPhysicalWidth ||
      size.height > maxPhysicalHeight
    ) {
      return false;
    }
    this.directFrame = { raw, state, size };
    this.captureWanted = false;
    if (this.frameTimer) { clearTimeout(this.frameTimer); this.frameTimer = undefined; }
    if (this.directFrameTimer) return true;
    this.directFrameTimer = setTimeout(() => {
      this.directFrameTimer = undefined;
      const pending = this.directFrame;
      this.directFrame = undefined;
      if (!pending || this.closed || !this.streamRunning || this.viewportChanging ||
          pending.state.viewport_epoch !== this.viewportEpoch || !this.directFramesAllowed()) return;
      const current = this.state();
      const pageRevision =
        pending.raw.timestamp >= this.lastInteractionAt
          ? current.page_revision
          : pending.state.page_revision;
      const frame: BrowserLiveFrame = {
        type: 'frame', browser_id: this.browserId, sequence: ++this.frameSequence,
        data: pending.raw.data, mime_type: 'image/jpeg', quality: 'compressed',
        width: pending.size.width, height: pending.size.height,
        viewport_width: current.width, viewport_height: current.height,
        viewport_epoch: current.viewport_epoch, page_revision: pageRevision,
        at: new Date().toISOString(), state: current,
      };
      this.lastDirectFrameAt = Date.now();
      this.lastFrameAt = this.lastDirectFrameAt;
      this.latestFrame = frame;
      for (const viewer of this.viewers) this.deliver(viewer, frame);
    }, Math.max(0, DIRECT_FRAME_INTERVAL - (Date.now() - this.lastDirectFrameAt)));
    this.directFrameTimer.unref();
    return true;
  }

  private scheduleFrame(deferForDirect = false) {
    if (this.frameTimer || this.captureBusy || this.viewportChanging || !this.streamRunning ||
        !this.captureWanted || this.closed) return;
    // Wait briefly for a compositor frame instead of encoding the same
    // interaction twice. A no-damage input still gets a bounded fallback frame.
    const directAllowed = this.directFramesAllowed();
    const interval = directAllowed ? DIRECT_FRAME_FALLBACK_MS : FRAME_INTERVAL;
    const delay =
      deferForDirect && directAllowed
        ? DIRECT_FRAME_FALLBACK_MS
        : Math.max(0, interval - (Date.now() - this.lastFrameAt));
    this.frameTimer = setTimeout(() => {
      this.frameTimer = undefined;
      if (!this.captureWanted || !this.streamRunning || this.closed) return;
      this.captureWanted = false;
      this.captureBusy = true;
      const generation = this.streamGeneration;
      this.lastFrameAt = Date.now();
      void this.captureFrame(generation).catch(() => {
        // A navigation can invalidate a capture. Retry the current page, not an old frame.
        if (!this.closed && generation === this.streamGeneration) this.captureWanted = true;
      }).finally(() => {
        this.captureBusy = false;
        this.scheduleFrame();
      });
    }, delay);
    this.frameTimer.unref();
  }

  /** Only one screenshot encoder may be in flight, including Agent snapshots. */
  private serializeCapture<T>(work: () => Promise<T>): Promise<T> {
    const result = this.captureTail.then(work);
    this.captureTail = result.then(() => {}, () => {});
    return result;
  }

  private async captureImage(format: 'png' | 'jpeg', cssPixels: boolean, quality = 94): Promise<Buffer> {
    const connection = await this.connection();
    const viewport = this.state();
    // CDP `Page.captureScreenshot` interprets `clip.x`/`clip.y` in document (page) coordinates.
    // Omitting `clip` captures the current scrolled visual viewport at device pixels without shifting
    // scrolled pages back toward y=0; only downscaled CSS-pixel captures need a scroll-aligned `clip`.
    const needsDownscale = cssPixels && viewport.device_scale_factor > 1;
    const layout = needsDownscale ? await this.readCssVisualViewport() : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = connection.send('Page.captureScreenshot', {
      format,
      ...(format === 'jpeg' ? { quality } : {}),
      fromSurface: true,
      captureBeyondViewport: false,
      ...(needsDownscale && layout
        ? {
            clip: {
              x: layout.pageX,
              y: layout.pageY,
              width: viewport.width,
              height: viewport.height,
              scale: 1 / viewport.device_scale_factor,
            },
          }
        : {}),
    });
    try {
      const result = await Promise.race([pending, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          this.devtools = undefined;
          this.streamObserverAttached = false;
          if (this.cdpScreencastSession === connection) {
            this.cdpScreencastSession = undefined;
            this.cdpScreencastHandler = undefined;
          }
          void connection.detach().catch(() => {});
          if (this.streamRunning && !this.closed && this.isRealPage()) {
            void this.ensureStreamObserver().catch(() => {});
            void this.restartCdpScreencast().catch(() => {});
          }
          reject(new Error('Browser frame capture timed out.'));
        }, 10000);
        timer.unref();
      })]);
      return Buffer.from(result.data, 'base64');
    } finally { if (timer) clearTimeout(timer); }
  }

  /** CSS-sized Agent evidence does not alter the Owner's HiDPI rendering metrics. */
  screenshot(): Promise<Buffer> {
    this.requireOpen();
    return this.serializeCapture(() => this.captureImage('png', true));
  }

  private async captureFrame(generation: number) {
    await this.serializeCapture(async () => {
      if (this.closed || this.viewportChanging || !this.streamRunning ||
          generation !== this.streamGeneration) return;
      const observed = this.state();
      const startedAt = Date.now();
      const moving = Date.now() - this.lastInteractionAt < SHARP_FRAME_IDLE_MS;
      let mime: BrowserLiveFrame['mime_type'] = moving ? 'image/jpeg' : 'image/png';
      if (!moving) {
        this.lastSharpCaptureStartAt = startedAt;
        this.lastSharpCaptureEndAt = 0;
        this.sharpCaptureInFlight = true;
        this.sharpEchoSuppressed = 0;
      }
      let data: Buffer;
      try {
        data = await this.captureImage(moving ? 'jpeg' : 'png', false);
        // Photo/video-heavy views can exceed the transport budget. Prefer retaining
        // device resolution, with a final CSS-resolution fallback rather than freezing.
        if (mime === 'image/png' && data.length > MAX_FRAME_BYTES) {
          data = await this.captureImage('jpeg', false);
          mime = 'image/jpeg';
        }
        if (data.length > MAX_FRAME_BYTES) {
          data = await this.captureImage('jpeg', true, 80);
          mime = 'image/jpeg';
        }
        if (data.length > MAX_FRAME_BYTES) {
          data = await this.captureImage('jpeg', true, 60);
          mime = 'image/jpeg';
        }
      } finally {
        if (!moving) this.sharpCaptureInFlight = false;
      }
      if (this.closed || generation !== this.streamGeneration || !this.streamRunning) return;
      if (this.lastDirectFrameAt >= startedAt) {
        if (!this.sharpFrameTimer) this.scheduleSharpFrame();
        return;
      }
      const state = this.state();
      if (this.viewportChanging || observed.viewport_epoch !== state.viewport_epoch) {
        this.captureWanted = true;
        return;
      }
      if (observed.page_revision !== state.page_revision) {
        this.captureWanted = true;
      }
      if (data.length > MAX_FRAME_BYTES) return;
      const size = imageDimensions(data, mime);
      if (!size) return;
      if (mime === 'image/png') {
        this.lastSharpCaptureStartAt = startedAt;
        this.lastSharpCaptureEndAt = Date.now();
      }
      const frame: BrowserLiveFrame = {
        type: 'frame', browser_id: this.browserId, sequence: ++this.frameSequence,
        data, mime_type: mime, quality: mime === 'image/png' ? 'lossless' : 'compressed',
        width: size.width, height: size.height,
        viewport_width: state.width, viewport_height: state.height,
        // Ordinary input may continue during capture. Keep the observed revision
        // conservative without starving live output until the user stops moving.
        viewport_epoch: state.viewport_epoch, page_revision: observed.page_revision,
        at: new Date().toISOString(), state,
      };
      this.latestFrame = frame;
      for (const viewer of this.viewers) this.deliver(viewer, frame);
    });
  }

  private deliver(viewer: Viewer, frame: BrowserLiveFrame) {
    if (!viewer.active) return;
    if (viewer.busy) {
      viewer.pending = frame;
      return;
    }
    viewer.busy = true;
    Promise.resolve()
      .then(() => viewer.active && viewer.listener(frame))
      .catch(() => {
        viewer.active = false;
        viewer.pending = undefined;
        this.viewers.delete(viewer);
        void this.reconcileStream().catch(() => {});
      })
      .finally(() => {
        viewer.busy = false;
        const pending = viewer.pending;
        viewer.pending = undefined;
        if (pending && viewer.active) this.deliver(viewer, pending);
      });
  }

  private clearFrameTimers() {
    if (this.frameTimer) clearTimeout(this.frameTimer);
    if (this.sharpFrameTimer) clearTimeout(this.sharpFrameTimer);
    if (this.directFrameTimer) clearTimeout(this.directFrameTimer);
    this.frameTimer = undefined;
    this.sharpFrameTimer = undefined;
    this.directFrameTimer = undefined;
    this.directFrame = undefined;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.controlEpoch++;
    this.ownerId = null;
    this.agentId = null;
    const abort = this.activeNavigationAbort;
    this.activeNavigationAbort = undefined;
    abort?.();
    clearInterval(this.leaseTimer);
    this.clearFrameTimers();
    this.page.off('framenavigated', this.navigation);
    this.page.off('domcontentloaded', this.documentCommitted);
    this.page.off('load', this.loaded);
    this.page.off('requestfailed', this.requestFailed);
    this.page.off('close', this.pageClosed);
    if (this.pickerActive) {
      this.pickerActive = false;
      this.pickerStrategy = undefined;
    }
    this.stateListeners.clear();
    for (const viewer of this.viewers) {
      viewer.active = false;
      viewer.pending = undefined;
    }
    this.viewers.clear();
    this.inputs.clear();
    const drain = Promise.allSettled([
      this.dismissVisualCursor(),
      this.tail.then(() => this.releaseHeld()),
      this.reconcileStream(),
      this.devtools?.then((session) => session.detach()).catch(() => {}),
      this.captureTail,
    ]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 2500);
      timer.unref();
    });
    this.closePromise = Promise.race([drain, deadline]).then(() => {
      if (timer) clearTimeout(timer);
    });
    return this.closePromise;
  }
}

function sameScreencastViewport(
  a?: { deviceWidth?: number; deviceHeight?: number; scrollOffsetX?: number; scrollOffsetY?: number },
  b?: { deviceWidth?: number; deviceHeight?: number; scrollOffsetX?: number; scrollOffsetY?: number },
): boolean {
  if (!a || !b) return true;
  return (
    Math.round(a.scrollOffsetX ?? 0) === Math.round(b.scrollOffsetX ?? 0) &&
    Math.round(a.scrollOffsetY ?? 0) === Math.round(b.scrollOffsetY ?? 0) &&
    Math.round(a.deviceWidth ?? 0) === Math.round(b.deviceWidth ?? 0) &&
    Math.round(a.deviceHeight ?? 0) === Math.round(b.deviceHeight ?? 0)
  );
}

function imageDimensions(bytes: Buffer, mime: BrowserLiveFrame['mime_type']): { width: number; height: number } | undefined {
  if (mime === 'image/png') {
    if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return;
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  let offset = 2;
  while (offset + 8 < bytes.length) {
    if (bytes[offset++] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9) return;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return;
    if (
      [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
        marker,
      )
    )
      return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) };
    offset += length;
  }
}
