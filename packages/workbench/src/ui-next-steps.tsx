import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import {
  normalizeVisibleNextSteps,
  type NextStepSuggestion,
} from './lib-next-steps.ts';
import { t as tr, useLocale } from './lib-i18n.ts';
import './styles-next-steps.css';

export interface NextStepsBarProps {
  turnId: string;
  suggestions: ReadonlyArray<NextStepSuggestion>;
  disabled?: boolean;
  onSend: (prompt: string, item: NextStepSuggestion) => Promise<boolean | void> | boolean | void;
  onPrefill: (prompt: string, item: NextStepSuggestion) => void;
}

/**
 * Post-turn suggestion pills. Zero footprint: with no suggestions the component renders nothing
 * at all, so a turn without suggestions never gets an empty box above the composer.
 * `sendingLockRef` closes the double-click window before React can re-render the disabled state.
 */
export function NextStepsBar({
  turnId,
  suggestions,
  disabled = false,
  onSend,
  onPrefill,
}: NextStepsBarProps) {
  useLocale();
  const items = useMemo(() => normalizeVisibleNextSteps(suggestions), [suggestions]);
  const sendingLockRef = useRef(false);
  const [sendingId, setSendingId] = useState<string | null>(null);

  useEffect(() => {
    sendingLockRef.current = false;
    setSendingId(null);
  }, [turnId]);

  if (items.length === 0) return null;

  const locked = disabled || sendingId !== null;

  const handlePrimaryClick = async (
    event: MouseEvent<HTMLButtonElement>,
    item: NextStepSuggestion,
  ) => {
    if (sendingLockRef.current || locked) return;
    if (event.shiftKey || item.kind === 'prefill') {
      onPrefill(item.prompt, item);
      return;
    }
    sendingLockRef.current = true;
    setSendingId(item.id);
    try {
      const outcome = await onSend(item.prompt, item);
      if (outcome === false) {
        sendingLockRef.current = false;
        setSendingId(null);
      }
    } catch {
      sendingLockRef.current = false;
      setSendingId(null);
    }
  };

  const handlePrefillClick = (item: NextStepSuggestion) => {
    if (sendingLockRef.current || locked) return;
    onPrefill(item.prompt, item);
  };

  return (
    <section
      className="chat-next-steps"
      data-testid="chat-next-steps"
      data-locked={locked ? '1' : undefined}
      aria-label={tr('下一步建议', 'Suggested next steps')}
    >
      <div className="chat-next-steps-header">
        <span className="chat-next-steps-kicker">{tr('下一步建议', 'Next steps')}</span>
      </div>
      <div className="chat-next-steps-list" role="group">
        {items.map((item) => {
          const isSendingThis = sendingId === item.id;
          const isPrefillDefault = item.kind === 'prefill';
          return (
            <div
              key={item.id}
              className="chat-next-step-pill"
              data-sending={isSendingThis ? '1' : undefined}
              data-kind={item.kind ?? 'send'}
            >
              <button
                type="button"
                className="chat-next-step-send"
                disabled={locked}
                aria-busy={isSendingThis || undefined}
                title={
                  isPrefillDefault
                    ? tr(`${item.prompt}\n（点击填入输入框编辑）`, `${item.prompt}\n(Click to prefill composer)`)
                    : tr(
                        `${item.prompt}\n（单击直接发送 · Shift+单击仅填入输入框）`,
                        `${item.prompt}\n(Click to send · Shift+Click to prefill)`,
                      )
                }
                onClick={(event) => {
                  void handlePrimaryClick(event, item);
                }}
              >
                <svg
                  className="chat-next-step-icon"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  {isSendingThis ? (
                    <circle
                      className="chat-next-step-spinner"
                      cx="8"
                      cy="8"
                      r="5.5"
                    />
                  ) : isPrefillDefault ? (
                    <path d="M10.9 3.1a1.4 1.4 0 0 1 2 2l-6.8 6.8-2.7.7.7-2.7 6.8-6.8Z" />
                  ) : (
                    <path d="M3.25 8h9.5M8.75 4l4 4-4 4" />
                  )}
                </svg>
                <span className="chat-next-step-label">{item.label}</span>
              </button>
              <button
                type="button"
                className="chat-next-step-edit"
                disabled={locked}
                aria-label={tr(`填入输入框编辑：${item.label}`, `Prefill composer: ${item.label}`)}
                title={tr('仅填入输入框，不自动发送', 'Prefill into composer without sending')}
                onClick={() => handlePrefillClick(item)}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M10.9 3.1a1.4 1.4 0 0 1 2 2l-6.8 6.8-2.7.7.7-2.7 6.8-6.8ZM9.6 4.4l2 2" />
                </svg>
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
