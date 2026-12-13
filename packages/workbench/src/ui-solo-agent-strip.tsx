import { t as tr, useLocale as useChatLocale } from './lib-i18n.ts';
import { useNow } from './lib-hooks.ts';
import { compactDuration, responseElapsed, responseTimingIsLive, type ConversationResponseTiming } from './lib-conversation-timing.ts';
import { formatDisplayModel } from './lib-model-display.ts';
import type { Appearance, PresenceState } from './lib-types.ts';
import type { Tone } from './lib-labels.ts';
import { Avatar } from './ui-avatar.tsx';
import { Icon } from './ui-icons.tsx';
import type { CSSProperties, ReactNode } from 'react';
import './styles-team-strip.css';

export interface SoloAgentStripProps {
  profileId: string;
  provider?: string;
  name: string;
  model?: string | null;
  state: PresenceState;
  activityLabel: string;
  timing?: ConversationResponseTiming;
  activityPhase?: string;
  activityTone: Tone;
  activityDetail?: string;
  appearance?: Appearance | null;
  account?: ReactNode;
  /** Conversation whose thumbs-up celebrations this character plays. */
  celebrationScope?: string;
  /** True while waiting for the user to answer a pending question. */
  waitingForUser?: boolean;
  /** Timestamp of the last conversation activity for detecting long-idle poses. */
  idleSince?: string | null;
  /** Compact split-pane header mode: smaller board-surface avatar, hides account card on narrow widths. */
  compact?: boolean;
  /** Conversation title shown as primary label in compact split mode (agent name becomes secondary). */
  title?: string;
  /** Optional low-profile project / worktree badge rendered next to the agent name in split mode. */
  badge?: ReactNode;
  /** Optional trailing pane action controls (maximize / close) in split mode. */
  actions?: ReactNode;
  /** Override avatar pixel size (defaults to 34 in compact mode, 74 in single mode). */
  avatarSize?: number;
  /** Opens the Agent Switch dialog; the avatar becomes that dialog's entry button when set. */
  onAvatarClick?: () => void;
}

const LONG_IDLE_THRESHOLD_MS = 10 * 60 * 1000;

/** The same character surface as a team, with activity supplied by the recorded turn. */
export function SoloAgentStrip({ profileId, provider, name, model, state, activityLabel, activityPhase, activityTone, activityDetail, appearance, timing, account, celebrationScope, waitingForUser = false, idleSince, compact = false, title, badge, actions, avatarSize, onAvatarClick }: SoloAgentStripProps) {
  useChatLocale();
  const isCalmIdle = (state === 'standby' || state === 'completed') && !waitingForUser;
  const idleNow = useNow(60000, isCalmIdle && !!idleSince);
  const idleSinceMs = idleSince ? Date.parse(idleSince) : Number.NaN;
  const longIdle = state === 'stale' || (isCalmIdle && Number.isFinite(idleSinceMs) && idleNow - idleSinceMs >= LONG_IDLE_THRESHOLD_MS);
  const displayModel = formatDisplayModel(model, provider);
  const resolvedAvatarSize = avatarSize ?? (compact ? 32 : 74);
  const primaryLabel = compact && title ? title : name;
  // The button re-declares the avatar box so the ring, the badge and the figure stay one size.
  const avatarBox = { '--ts-avatar-size': `${resolvedAvatarSize}px` } as CSSProperties;
  const avatar = (
    <span className="ts-avatar"><span className="ts-figure"><Avatar seedId={profileId} provider={provider} size={resolvedAvatarSize} surface={compact ? 'board' : undefined} framing="portrait" animated label={name} state={state} activityPhase={activityPhase} appearance={appearance} celebrationScope={celebrationScope} waitingForUser={waitingForUser} longIdle={longIdle} /></span></span>
  );
  const switchLabel = tr('切换主 Agent', 'Switch main agent');
  return <section className={'team-strip solo-agent-strip' + (compact ? ' solo-agent-strip-compact' : '')} data-compact={compact ? '1' : undefined} aria-label={tr("当前 Agent 状态", "Current agent status")}>
    <div className="ts-track"><div className="ts-members">
      <div className={'ts-seat solo-agent-seat' + (account ? ' solo-account-seat' : '')} data-state={state}>
        {onAvatarClick ? (
          <button type="button" className="solo-agent-switch" style={avatarBox} onClick={onAvatarClick} aria-label={switchLabel} title={switchLabel}>
            {avatar}
            <span className="solo-agent-switch-badge" aria-hidden="true"><Icon name="agents" size={11} /></span>
          </button>
        ) : avatar}
        {compact ? (
          <>
            <span className="ts-seat-copy">
              <span className="ts-name" title={title ? `${title} · ${name}` : name}>
                <b>{primaryLabel}</b>
              </span>
              <span className="split-pane-meta">
                <span className="split-pane-agent-sub">{name}</span>
                {displayModel ? <><span className="split-pane-meta-sep" aria-hidden="true">·</span><span className="split-pane-model-sub">{displayModel}</span></> : null}
                {badge ? <><span className="split-pane-meta-sep" aria-hidden="true">·</span>{badge}</> : null}
              </span>
            </span>
            <span className="ts-state" data-tone={activityTone} role="status" title={activityDetail}><i key={activityTone} aria-hidden="true" /><span key={activityLabel} className="ts-state-text">{activityLabel}</span>{timing ? <ActivityTiming timing={timing}/> : null}</span>
            {actions ? <span className="solo-agent-pane-actions">{actions}</span> : null}
          </>
        ) : (
          <>
            <span className="ts-seat-copy">
              <span className="ts-name" title={name}>
                <b>{primaryLabel}</b>
                {badge}
              </span>
              {displayModel ? <span className="solo-agent-model">{displayModel}</span> : null}
              <span className="ts-state" data-tone={activityTone} role="status" title={activityDetail}><i key={activityTone} aria-hidden="true" /><span key={activityLabel} className="ts-state-text">{activityLabel}</span>{timing ? <ActivityTiming timing={timing}/> : null}</span>
            </span>
            {account}
            {actions ? <span className="solo-agent-pane-actions">{actions}</span> : null}
          </>
        )}
      </div>
    </div></div>
  </section>;
}

/** Tick only this text; the conversation and avatar do not subscribe to the clock.
 * The clock is one unbreakable, fixed-width unit so a long reply never folds it. */
function ActivityTiming({ timing }: { timing: ConversationResponseTiming }) {
  const now = useNow(1000, responseTimingIsLive(timing));
  const elapsed = responseElapsed(timing, now);
  return elapsed === null ? null : <span className="ts-state-timing">· {compactDuration(elapsed)}</span>;
}
