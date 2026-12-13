import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { client, read, type Data } from './lib-api.ts';
import { useEventStream, useResource } from './lib-hooks.ts';
import { createComposerKeys } from './lib-composer-keys.ts';
import { attachmentLimitsForProvider, type AttachmentCapabilities, type AttachmentLimits } from './lib-chat-attachments.ts';
import { useModelCatalog } from './ui-model-options.tsx';
import { AgentFace } from './ui-pixel-mascot.tsx';
import { useCallMention, type CallMainSegmentApi, type CallMentionSource } from './ui-call-mention.tsx';
import { CallSeatMenu, permissionText, type CallPermissionMode } from './ui-call-seat-menu.tsx';
import { acceptsAttachmentDrag, readAttachmentTransfer } from './lib-attachment-drop.ts';
import { callSeatAttachmentDraftKey } from './lib-call-seat-drafts.ts';
import { getLocale, t as tr, useLocale as useChatLocale } from './lib-i18n.ts';
import { providerLabel } from './lib-labels.ts';
import { minimaxWeeklyFirst, quotaUsedPercent } from './lib-quota-presentation.ts';
import type { SessionEvent } from '../../client/src/index.ts';
import type { Profile } from './lib-types.ts';
import { Avatar } from './ui-avatar.tsx';
import { moveAttachmentDraft, PendingAttachments, useChatAttachments } from './ui-chat-attachments.tsx';
import { ModelMenu } from './ui-composer-controls.tsx';
import { Button, ErrorNote } from './ui-kit.tsx';
import { Icon } from './ui-icons.tsx';
import './styles-agent-call.css';

export type { CallPermissionMode };
export type CallSeat = Data<'conversations.calls.list'>['seats'][number];

export interface CallSeatDraft {
  key: string;
  profile: Profile;
  model: string | null;
  modelProvider: string | null;
  effort: string | null;
  permissionMode: CallPermissionMode;
  text: string;
  reusesContext: boolean;
  /** Uploaded artifacts attached inside this capsule; mirrored up by the capsule itself. */
  attachmentIds?: string[];
  /** Some capsule attachment is still uploading or failed. */
  attachmentsPending?: boolean;
}


// Grok meters one weekly allowance; the ring falls back to it when there is no 5-hour window.
const QUOTA_RING_PROVIDERS = new Set(['claude', 'antigravity', 'codex', 'grok', 'minimax']);
const RING_RADIUS = 18;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function formatResetTooltip(resetsAt: string | null | undefined, weekly = false): string {
  if (!resetsAt) return '';
  const ts = Date.parse(resetsAt);
  if (!Number.isFinite(ts)) return '';
  // A weekly window can reset days away, so it names the date as well as the time.
  const when = weekly
    ? new Date(ts).toLocaleString(getLocale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : new Date(ts).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' });
  return ' · ' + tr('重置 ', 'Resets ') + when;
}

function fiveHourRemaining(snapshot: Data<'dashboard.profile_quota'> | undefined): {
  pct: number | null;
  resetsAt: string | null;
  reason?: string;
  /** The ring is showing a weekly allowance (Grok) rather than a 5-hour window. */
  weekly?: boolean;
} {
  if (!snapshot) return { pct: null, resetsAt: null };
  if (snapshot.quota.status !== 'available' || !snapshot.quota.windows.length) {
    return { pct: null, resetsAt: null, reason: snapshot.quota.reason };
  }
  const win =
    (minimaxWeeklyFirst(snapshot.provider, snapshot.model) ? snapshot.quota.windows.find(w => w.window_minutes === 10080) : undefined) ??
    snapshot.quota.windows.find((w) => w.id === 'five_hour' || w.window_minutes === 300) ??
    snapshot.quota.windows.find((w) => w.unit === 'percent');
  if (!win) return { pct: null, resetsAt: null, reason: snapshot.quota.reason };
  const weekly = win.id === 'weekly' || win.window_minutes === 10080;
  const used = quotaUsedPercent(win);
  if (used === null) return { pct: null, resetsAt: win.resets_at ?? null, weekly };
  const resetTs = win.resets_at ? Date.parse(win.resets_at) : NaN;
  if (Number.isFinite(resetTs) && resetTs <= Date.now()) {
    return { pct: snapshot.provider === 'minimax' ? null : 100, resetsAt: null, weekly };
  }
  return {
    pct: Math.round(Math.max(0, Math.min(100, 100 - used)) * 10) / 10,
    resetsAt: win.resets_at ?? null,
    weekly,
  };
}

/**
 * Circular Agent avatar with an optional quota ring (M4 prefers the weekly window;
 * 5-hour window first, otherwise the first percent window such as Grok's weekly allowance)
 * and a hover-revealed top-right `...` attachment popover trigger.
 */
export function CallAvatarWithQuotaRing({
  projectId,
  profile,
  compact = false,
  working = false,
  attachmentCount = 0,
  failedAttachments = false,
  absorbPulse = 0,
  targetRef,
  attachmentPopoverContent,
}: {
  projectId: string;
  profile: Pick<Profile, 'id' | 'name' | 'provider'>;
  compact?: boolean;
  working?: boolean;
  attachmentCount?: number;
  failedAttachments?: boolean;
  absorbPulse?: number;
  targetRef?: React.RefObject<HTMLDivElement | null>;
  attachmentPopoverContent?: ReactNode;
}) {
  useChatLocale();
  const supportsQuotaRing = QUOTA_RING_PROVIDERS.has(profile.provider);
  const quota = useResource(
    supportsQuotaRing ? `call-quota:${projectId}:${profile.id}` : null,
    async (signal) => {
      const params = { project_id: projectId, agent_profile_id: profile.id };
      const current = await read('dashboard.profile_quota', { ...params, refresh: false }, signal);
      if (profile.provider !== 'minimax' || !current.quota.refreshing || current.quota.windows.length) return current;
      return read('dashboard.profile_quota', { ...params, refresh: true }, signal);
    },
  );

  const [absorbing, setAbsorbing] = useState(false);
  useEffect(() => {
    if (!absorbPulse) return;
    setAbsorbing(true);
    const timer = window.setTimeout(() => setAbsorbing(false), 260);
    return () => window.clearTimeout(timer);
  }, [absorbPulse]);

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const internalShellRef = useRef<HTMLDivElement>(null);
  const shellRef = targetRef ?? internalShellRef;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<number | null>(null);
  const popoverId = useId();

  useEffect(() => {
    if (attachmentCount === 0 && popoverOpen) setPopoverOpen(false);
  }, [attachmentCount, popoverOpen]);

  useEffect(() => () => {
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
  }, []);

  const scheduleClose = useCallback(() => {
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => setPopoverOpen(false), 160);
  }, []);

  const cancelClose = useCallback(() => {
    if (hoverTimer.current) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    if (!popoverOpen) return;
    const place = () => {
      const anchor = (triggerRef.current ?? shellRef.current)?.getBoundingClientRect();
      const pop = popoverRef.current;
      if (!anchor || !pop) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pw = pop.offsetWidth || 300;
      const ph = pop.offsetHeight || 160;
      const left = Math.max(8, Math.min(anchor.left, vw - pw - 8));
      const top =
        anchor.top >= ph + 14
          ? anchor.top - ph - 6
          : Math.min(vh - ph - 8, anchor.bottom + 6);
      setPopoverPos({ left, top: Math.max(8, top) });
    };
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
  }, [popoverOpen, attachmentCount, shellRef]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!shellRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setPopoverOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [popoverOpen, shellRef]);

  const fiveHour = supportsQuotaRing ? fiveHourRemaining(quota.data) : null;
  const remainingPct = fiveHour?.pct ?? null;
  // Grok meters one weekly allowance; before the first reading the provider decides the wording.
  const weeklyRing = fiveHour?.weekly ?? profile.provider === 'grok';
  const tone =
    remainingPct === null
      ? undefined
      : remainingPct > 50
        ? 'good'
        : remainingPct >= 20
          ? 'mid'
          : 'low';
  const strokeDashoffset =
    remainingPct === null
      ? RING_CIRCUMFERENCE
      : RING_CIRCUMFERENCE * (1 - remainingPct / 100);

  const tooltip = !supportsQuotaRing
    ? `${profile.name} (${providerLabel[profile.provider]})`
    : remainingPct !== null
      ? `${profile.name} · ${
          weeklyRing ? tr('本周剩余额度 ', 'Weekly quota remaining ') : tr('5小时剩余额度 ', '5h quota remaining ')
        }${remainingPct}%${formatResetTooltip(fiveHour?.resetsAt, weeklyRing)}`
      : `${profile.name} · ${
          quota.loading
            ? weeklyRing ? tr('正在读取本周额度…', 'Checking weekly quota…') : tr('正在读取 5 小时额度…', 'Checking 5h quota…')
            : weeklyRing ? tr('暂未读取到本周额度', 'Weekly quota unavailable') : tr('暂未读取到 5 小时额度', '5h quota unavailable')
        }`;

  return (
    <div
      ref={shellRef}
      className={'call-avatar-shell' + (absorbing ? ' is-absorbing' : '')}
      data-compact={compact ? '1' : '0'}
      title={tooltip}
      onMouseLeave={attachmentCount > 0 ? scheduleClose : undefined}
    >
      <svg className="call-quota-svg" viewBox="0 0 40 40" aria-hidden="true">
        <circle
          className={'call-quota-track' + (supportsQuotaRing ? '' : ' is-neutral')}
          cx="20"
          cy="20"
          r={RING_RADIUS}
        />
        {supportsQuotaRing && remainingPct !== null ? (
          <circle
            className="call-quota-arc"
            data-tone={tone}
            cx="20"
            cy="20"
            r={RING_RADIUS}
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={strokeDashoffset}
          />
        ) : null}
      </svg>
      <div className="call-avatar-circle">
        <Avatar
          seedId={profile.id}
          provider={profile.provider}
          state={working ? 'working' : 'standby'}
          size={compact ? 26 : 32}
          label={profile.name}
        />
      </div>
      {attachmentCount > 0 && attachmentPopoverContent ? (
        <button
          ref={triggerRef}
          type="button"
          className="call-avatar-more"
          data-open={popoverOpen ? '1' : '0'}
          data-failed={failedAttachments ? '1' : '0'}
          aria-label={tr('查看已收纳的文件（{0}）', 'View attached files ({0})', { 0: attachmentCount })}
          aria-haspopup="dialog"
          aria-expanded={popoverOpen}
          aria-controls={popoverOpen ? popoverId : undefined}
          title={tr('已收纳 {0} 个文件，点击或悬停管理', '{0} attached files — click or hover to manage', {
            0: attachmentCount,
          })}
          onMouseEnter={() => {
            cancelClose();
            setPopoverOpen(true);
          }}
          onFocus={() => setPopoverOpen(true)}
          onClick={(event) => {
            event.stopPropagation();
            cancelClose();
            setPopoverOpen((v) => !v);
          }}
        >
          <Icon name="more" size={11} />
        </button>
      ) : null}
      {popoverOpen && attachmentPopoverContent &&
        createPortal(
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-label={tr('{0} 的文件列表', "{0}'s files", { 0: profile.name })}
            className="call-attachments-popover"
            style={{ left: popoverPos.left, top: popoverPos.top }}
            onMouseEnter={cancelClose}
            onMouseLeave={scheduleClose}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="call-attachments-popover-head">
              <span>
                {profile.name} · {attachmentCount} {tr('个文件', 'files')}
              </span>
              <button
                type="button"
                className="call-seat-icon-btn"
                aria-label={tr('关闭', 'Close')}
                onClick={() => setPopoverOpen(false)}
              >
                <Icon name="close" size={13} />
              </button>
            </div>
            {attachmentPopoverContent}
          </div>,
          document.body,
        )}
    </div>
  );
}

function PermissionSelect({
  value,
  disabled,
  compact = false,
  onChange,
}: {
  value: CallPermissionMode;
  disabled?: boolean;
  /** Inside a target chip: short labels, no "(default)" suffix. */
  compact?: boolean;
  onChange: (mode: CallPermissionMode) => void;
}) {
  useChatLocale();
  return (
    <select
      className={'call-perm-select' + (compact ? ' is-compact' : '')}
      data-mode={value}
      disabled={disabled}
      aria-label={tr('Agent 权限', 'Agent permission')}
      title={tr('Agent 权限', 'Agent permission')}
      value={value}
      onChange={(event) => onChange(event.target.value as CallPermissionMode)}
    >
      <option value="full_access">{compact ? tr('完全权限', 'Full access') : tr('完全权限（默认）', 'Full access (default)')}</option>
      <option value="auto">{tr('自动批准', 'Auto approve')}</option>
      <option value="ask">{tr('每次询问', 'Ask each time')}</option>
      <option value="read_only">{tr('只读', 'Read only')}</option>
    </select>
  );
}

const CHEVRON = (
  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.4"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 3.75 5 6.25l2.5-2.5" />
  </svg>
);

/**
 * Called agents as segments of the composer, below the main line. Each segment opens with
 * the agent's token; the text, images and files after it go to that agent, up to the next
 * token. Enter anywhere sends everything at once; empty segments stay for later.
 */
export function CallTargetChips({
  projectId,
  conversationId,
  seats,
  disabled,
  reusableProfileIds,
  mention,
  mainSegment,
  onUpdateSeat,
  onRemoveSeat,
  onSubmit,
}: {
  projectId: string;
  /** Segment attachments are saved per conversation, like the main composer's. */
  conversationId: string;
  seats: CallSeatDraft[];
  disabled?: boolean;
  /** Agents with an earlier context in this conversation; their menu offers to resume it. */
  reusableProfileIds?: ReadonlySet<string>;
  /** "@" inside a segment summons another collaborator at the caret. */
  mention?: CallMentionSource;
  /** The main line above the segments: arrows lead back to it and the first segment merges into it. */
  mainSegment?: { current: CallMainSegmentApi | null };
  onUpdateSeat: (key: string, patch: Partial<CallSeatDraft>) => void;
  onRemoveSeat: (key: string) => void;
  /** Enter inside a segment submits the whole composer. */
  onSubmit?: () => void;
}) {
  useChatLocale();
  const group = useRef<HTMLDivElement>(null);
  const keys = useRef(createComposerKeys());
  const [armed, setArmed] = useState<string | null>(null);
  if (!seats.length) return null;
  const focusSeat = (key: string, caret?: number) => {
    const element = group.current?.querySelector<HTMLTextAreaElement>(
      `.call-target-input[data-call-seat-key="${CSS.escape(key)}"]`,
    );
    if (!element) return;
    element.focus();
    const at = caret ?? element.value.length;
    element.setSelectionRange(at, at);
  };
  const focusPrevious = (index: number) =>
    index > 0 ? focusSeat(seats[index - 1].key) : mainSegment?.current?.focus();
  /** Removes a segment; its text and files join the segment above it (a seat or the main line). */
  const merge = (index: number) => {
    const seat = seats[index];
    const previous = index > 0 ? seats[index - 1] : null;
    const main = mainSegment?.current ?? null;
    const head = previous ? previous.text : (main?.getText() ?? '');
    const gap = head && seat.text && !/\s$/.test(head) ? ' ' : '';
    const targetDraft = previous
      ? callSeatAttachmentDraftKey(conversationId, previous.key)
      : main?.attachmentDraftKey;
    if (targetDraft)
      moveAttachmentDraft(projectId, callSeatAttachmentDraftKey(conversationId, seat.key), targetDraft);
    if (seat.text) {
      if (previous) onUpdateSeat(previous.key, { text: head + gap + seat.text });
      else main?.setText(head + gap + seat.text);
    }
    setArmed(null);
    onRemoveSeat(seat.key);
    const caret = head.length + gap.length;
    requestAnimationFrame(() => (previous ? focusSeat(previous.key, caret) : main?.focus(caret)));
  };
  return (
    <div ref={group} className="call-targets" role="group" aria-label={tr('召唤的协作 Agent', 'Called agents')}>
      {seats.map((seat, index) => (
        <CallSeatSegment
          key={seat.key}
          projectId={projectId}
          conversationId={conversationId}
          seat={seat}
          disabled={disabled}
          keys={keys.current}
          canReuse={!!reusableProfileIds?.has(seat.profile.id)}
          armed={armed === seat.key}
          mention={mention}
          onUpdate={(patch) => onUpdateSeat(seat.key, patch)}
          onArm={() => setArmed(seat.key)}
          onDisarm={() => setArmed((value) => (value === seat.key ? null : value))}
          onMerge={() => merge(index)}
          onSubmit={onSubmit}
          onPrevious={() => focusPrevious(index)}
          onNext={index + 1 < seats.length ? () => focusSeat(seats[index + 1].key, 0) : undefined}
        />
      ))}
    </div>
  );
}

/** One segment: the agent's token, then its own text and attachments. */
function CallSeatSegment({
  projectId,
  conversationId,
  seat,
  disabled,
  keys,
  canReuse,
  armed,
  mention,
  onUpdate,
  onArm,
  onDisarm,
  onMerge,
  onSubmit,
  onPrevious,
  onNext,
}: {
  projectId: string;
  conversationId: string;
  seat: CallSeatDraft;
  disabled?: boolean;
  keys: ReturnType<typeof createComposerKeys>;
  canReuse: boolean;
  /** The first Backspace selected the token; the next one removes it. */
  armed: boolean;
  mention?: CallMentionSource;
  onUpdate: (patch: Partial<CallSeatDraft>) => void;
  onArm: () => void;
  onDisarm: () => void;
  onMerge: () => void;
  onSubmit?: () => void;
  onPrevious: () => void;
  onNext?: () => void;
}) {
  useChatLocale();
  const limits = attachmentLimitsForProvider(
    seat.profile.provider,
    (seat.profile as unknown as { attachment_limits?: Partial<AttachmentLimits> }).attachment_limits,
    (seat.profile as unknown as { attachment_capabilities?: AttachmentCapabilities }).attachment_capabilities,
  );
  const attachments = useChatAttachments(projectId, limits, callSeatAttachmentDraftKey(conversationId, seat.key));
  const picker = useRef<HTMLInputElement>(null);
  const token = useRef<HTMLButtonElement>(null);
  const [indent, setIndent] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const summon = useCallMention(mention, seat.key);
  const update = useRef(onUpdate);
  update.current = onUpdate;
  const attachmentIdsKey = attachments.ids.join('\n');
  const attachmentsPending = attachments.items.length > 0 && !attachments.ready;
  // The parent sends from the seat draft, so mirror the uploaded artifact ids into it.
  useEffect(() => {
    update.current({
      attachmentIds: attachmentIdsKey ? attachmentIdsKey.split('\n') : [],
      attachmentsPending,
    });
  }, [attachmentIdsKey, attachmentsPending]);
  // The token sits on the first line; the text starts right after it and wraps to full width.
  useLayoutEffect(() => {
    const element = token.current;
    if (!element) return;
    const measure = () => setIndent(element.offsetWidth + 8);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const receive = (transfer: DataTransfer) => {
    const incoming = readAttachmentTransfer(transfer);
    if (!incoming.handled) return false;
    if (disabled)
      attachments.reportError(tr('暂时无法添加附件，请先完成当前操作。', 'Finish the current operation before adding attachments.'));
    else if (incoming.error) attachments.reportError(incoming.error);
    else attachments.add(incoming.files);
    return true;
  };
  const name = seat.profile.name;
  const empty = !seat.text && !attachments.items.length;
  return (
    <div
      className="call-seg"
      data-provider={seat.profile.provider}
      data-dragging={dragging ? '1' : '0'}
      data-armed={armed ? '1' : '0'}
      data-attach-owner=""
      onDragOver={(event) => {
        if (!acceptsAttachmentDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
        if (!disabled) setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
      }}
      onDrop={(event) => {
        setDragging(false);
        // Propagation continues so the composer clears its drag state; preventDefault marks the drop as taken.
        if (receive(event.dataTransfer)) event.preventDefault();
      }}
    >
      <input
        ref={picker}
        className="chat-attachment-input"
        type="file"
        multiple
        data-attach-picker=""
        aria-label={tr('给 {0} 选择附件', 'Choose attachments for {0}', { 0: name })}
        disabled={disabled}
        onChange={(event) => {
          attachments.add(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = '';
        }}
      />
      <button
        ref={token}
        type="button"
        className="call-token"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        disabled={disabled}
        title={tr('{0} · 点击设置模型、强度和权限', '{0} · Model, effort and permission', { 0: name })}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setMenuOpen((open) => !open)}
      >
        <AgentFace profile={seat.profile} size={20} />
        <span className="call-token-name">{name}</span>
        {seat.reusesContext ? (
          <span className="call-token-tag" title={tr('会带上它之前在本对话里的上下文', 'Continues its earlier context in this conversation')}>
            {tr('续接', 'Resume')}
          </span>
        ) : null}
        {seat.permissionMode !== 'full_access' ? (
          <span className="call-token-tag">{permissionText(seat.permissionMode)}</span>
        ) : null}
        <span className="call-token-chev">{CHEVRON}</span>
      </button>
      {armed ? (
        <span className="call-seg-hint" role="status">
          {tr('再按一次移除 {0}，它的内容并入上一段', 'Press again to remove {0}; its content joins the line above', { 0: name })}
        </span>
      ) : null}
      <textarea
        className="call-target-input"
        data-call-seat-key={seat.key}
        rows={1}
        maxLength={100000}
        value={seat.text}
        disabled={disabled}
        style={{ textIndent: indent }}
        placeholder={tr('发给 {0} 的内容…', 'For {0}…', { 0: name })}
        aria-label={tr('发给 {0} 的内容', 'Message for {0}', { 0: name })}
        onChange={(event) => {
          const previous = seat.text;
          onUpdate({ text: event.target.value });
          summon.handleChange(event.currentTarget, previous);
        }}
        onPaste={(event) => {
          if (receive(event.clipboardData)) event.preventDefault();
        }}
        onCompositionStart={() => keys.compositionStart()}
        onCompositionEnd={() => keys.compositionEnd()}
        onKeyUp={(event) => keys.keyUp(event)}
        onBlur={() => {
          keys.reset();
          summon.close();
          if (armed) onDisarm();
        }}
        onKeyDown={(event) => {
          const native = event.nativeEvent;
          if (native.isComposing || native.keyCode === 229) return;
          if (summon.handleKeyDown(event)) return;
          const element = event.currentTarget;
          const start = element.selectionStart;
          const end = element.selectionEnd;
          const collapsed = start === end;
          if (event.key === 'Backspace' && collapsed && start === 0) {
            event.preventDefault();
            if (empty || armed) onMerge();
            else onArm();
            return;
          }
          if (armed) onDisarm();
          if ((event.key === 'ArrowUp' || event.key === 'ArrowLeft') && collapsed && start === 0) {
            event.preventDefault();
            onPrevious();
            return;
          }
          if ((event.key === 'ArrowDown' || event.key === 'ArrowRight') && collapsed && end === element.value.length && onNext) {
            event.preventDefault();
            onNext();
            return;
          }
          const action = keys.keyDown({
            key: event.key,
            shiftKey: event.shiftKey,
            altKey: event.altKey,
            repeat: event.repeat,
            isComposing: native.isComposing,
            keyCode: native.keyCode,
          });
          if (action === 'native') return;
          event.preventDefault();
          if (action === 'send') onSubmit?.();
        }}
      />
      {attachments.items.length || attachments.error ? (
        <div className="call-seg-files">
          <PendingAttachments value={attachments} disabled={disabled} />
        </div>
      ) : null}
      {menuOpen ? (
        <CallSeatMenu
          seat={seat}
          anchor={token}
          canReuse={canReuse}
          onUpdate={onUpdate}
          onRemove={() => {
            setMenuOpen(false);
            onMerge();
          }}
          onClose={() => setMenuOpen(false)}
        />
      ) : null}
      {summon.menu}
    </div>
  );
}

/** A segment's settings, in the style of a desktop menu: checked lists, a segmented control and a switch. */
/**
 * Expandable Agent Picker drawer shown directly above the composer when clicking `Call`.
 */
export function CallAgentPicker({
  projectId,
  profiles,
  selectedProfileIds,
  reusableProfileIds,
  onAdd,
  onClose,
}: {
  projectId: string;
  profiles: Profile[];
  selectedProfileIds: Set<string>;
  reusableProfileIds: Set<string>;
  onAdd: (choice: {
    profile: Profile;
    model: string | null;
    modelProvider: string | null;
    effort: string | null;
    permissionMode: CallPermissionMode;
  }) => void;
  onClose: () => void;
}) {
  useChatLocale();
  const activeProfiles = useMemo(
    () => profiles.filter((p) => !p.archived_at),
    [profiles],
  );
  const [selectedId, setSelectedId] = useState<string>(
    () => activeProfiles.find((p) => !selectedProfileIds.has(p.id))?.id ?? activeProfiles[0]?.id ?? '',
  );
  const selected = activeProfiles.find((p) => p.id === selectedId) ?? activeProfiles[0];
  const [model, setModel] = useState<string | null>(null);
  const [modelProvider, setModelProvider] = useState<string | null>(null);
  const [effort, setEffort] = useState<string | null>(null);
  const [permissionMode, setPermissionMode] = useState<CallPermissionMode>('full_access');

  useEffect(() => {
    setModel(null);
    setModelProvider(null);
    setEffort(null);
    setPermissionMode('full_access');
  }, [selected?.id]);

  return (
    <section className="call-picker" aria-label={tr('呼叫协作 Agent', 'Call collaborator agent')}>
      <div className="call-picker-head">
        <div>
          <span className="call-picker-title">{tr('呼叫其他 Agent 协同处理', 'Call an agent to collaborate')}</span>
          <span className="call-picker-hint">
            {' · '}
            {tr('默认开启最高权限，可在下方调整', 'Full access enabled by default')}
          </span>
        </div>
        <button
          type="button"
          className="call-seat-icon-btn"
          aria-label={tr('收起 Agent 列表', 'Close agent picker')}
          onClick={onClose}
        >
          <Icon name="close" size={15} />
        </button>
      </div>
      {!activeProfiles.length ? (
        <span className="call-picker-hint">
          {tr('暂无可用的 Agent 档案。请先在 Agents 页面导入。', 'No active agent profiles. Import one in Agents first.')}
        </span>
      ) : (
        <div className="call-picker-grid">
          {activeProfiles.map((profile) => {
            const alreadyAdded = selectedProfileIds.has(profile.id);
            const reusable = reusableProfileIds.has(profile.id);
            return (
              <button
                key={profile.id}
                type="button"
                className="call-picker-card"
                aria-pressed={selected?.id === profile.id}
                disabled={alreadyAdded}
                onClick={() => setSelectedId(profile.id)}
                onDoubleClick={() => {
                  if (alreadyAdded) return;
                  onAdd({
                    profile,
                    model: null,
                    modelProvider: null,
                    effort: null,
                    permissionMode: 'full_access',
                  });
                }}
              >
                <CallAvatarWithQuotaRing projectId={projectId} profile={profile} compact />
                <span className="call-picker-card-meta">
                  <span className="call-picker-card-name">{profile.name}</span>
                  <span className="call-picker-card-sub">
                    {providerLabel[profile.provider]}
                    {alreadyAdded
                      ? tr(' · 已在输入队列', ' · Added')
                      : reusable
                        ? tr(' · 可续接上下文', ' · Context saved')
                        : ''}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
      {selected ? (
        <div className="call-picker-config">
          <span className="call-picker-config-name">{selected.name}</span>
          <ModelMenu
            profile={selected}
            model={model}
            modelProvider={modelProvider}
            effort={effort}
            onChange={(nextModel, nextEffort, nextProvider) => {
              setModel(nextModel);
              setEffort(nextEffort);
              setModelProvider(nextProvider);
            }}
          />
          <PermissionSelect value={permissionMode} onChange={setPermissionMode} />
          <div className="call-picker-config-spacer">
            <Button
              small
              variant="primary"
              icon="plus"
              disabled={selectedProfileIds.has(selected.id)}
              onClick={() =>
                onAdd({
                  profile: selected,
                  model,
                  modelProvider,
                  effort,
                  permissionMode,
                })
              }
            >
              {selectedProfileIds.has(selected.id)
                ? tr('已添加', 'Added')
                : tr('交给它', 'Send to it')}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** Live watcher for one active Call turn SSE stream. */
export function CallTurnLiveWatcher({
  sessionId,
  onUpdate,
}: {
  sessionId: string;
  onUpdate: () => void;
}) {
  useEventStream<SessionEvent>(
    'call-turn:' + sessionId,
    (after, signal, onOpen, options) =>
      client.sessionEvents(sessionId, after, signal, onOpen, options),
    () => onUpdate(),
    () => onUpdate(),
    () => onUpdate(),
  );
  return null;
}
