import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t as tr, useLocale } from './lib-i18n.ts';
import { mutate, newId, read, toApiError, type Params } from './lib-api.ts';
import { useAgentProfiles } from './lib-catalog-resources.ts';
import { toast } from './lib-store.ts';
import { Avatar } from './ui-avatar.tsx';
import { ProviderMark } from './ui-provider-mark.tsx';
import { Icon } from './ui-icons.tsx';
import { Button, Dialog, Field, Notice } from './ui-kit.tsx';
import { CcHandoffSummaryCard } from './ui-cc-handoff-card.tsx';
import {
  HANDOFF_MODES,
  MAX_COMPACT_INSTRUCTIONS,
  MAX_CUSTOM_SUMMARY,
  buildPrepareHandoffParams,
  buildSwitchAgentParams,
  describeHandoffMode,
  parsePrepareHandoff,
  recommendHandoffMode,
  type HandoffMode,
  type HandoffStrategy,
  type PrepareHandoffView,
} from './lib-handoff-view.ts';
import {
  agentSwitchGate,
  buildSwitchProfileOptions,
  canFallbackToInstant,
  classifyHandoffFailure,
  handoffStrategyNotice,
  langOf,
  providerLabel,
  recommendHandoffStrategy,
  selectableProfileOptions,
  switchGateHint,
  type AgentSwitchGate,
  type HandoffFailureKind,
  type SwitchProfileOption,
} from './lib-agent-switch.ts';
import './styles-agent-switch.css';

export interface AgentSwitchDialogProps {
  conversationId: string;
  projectId: string;
  /** Conversation revision the switch is based on. */
  revision: number;
  currentProfileId: string;
  currentProfileName: string;
  currentProvider?: string | null;
  turnCount: number;
  /** A turn is running; the switch has to wait. */
  active: boolean;
  archived?: boolean;
  deleted?: boolean;
  onClose: () => void;
  onSwitched: () => void;
}

export interface AgentSwitchPickerStepProps {
  options: ReadonlyArray<SwitchProfileOption>;
  currentProfileId: string;
  gate: AgentSwitchGate;
  onPick: (profileId: string) => void;
}

/** Step 1 — the same card language as the native New conversation picker, with a search box. */
export function AgentSwitchPickerStep({
  options,
  currentProfileId,
  gate,
  onPick,
}: AgentSwitchPickerStepProps) {
  const [query, setQuery] = useState('');
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return options;
    return options.filter((option) =>
      `${option.name} ${option.provider} ${option.model ?? ''} ${option.nodeId}`.toLowerCase().includes(needle),
    );
  }, [options, query]);

  return (
    <div className="agent-switch agent-switch-picker">
      <input
        className="input"
        value={query}
        aria-label={tr('搜索 Agent', 'Search agents')}
        placeholder={tr('搜索 Agent、厂商或模型', 'Search agents, providers or models')}
        onChange={(event) => setQuery(event.currentTarget.value)}
      />
      {filtered.length === 0 ? (
        <p className="agent-switch-hint">{tr('没有匹配的 Agent。', 'No matching agent.')}</p>
      ) : (
        <div className="nc-list" role="listbox" aria-label={tr('选择目标 Agent', 'Select target agent')}>
          {filtered.map((option) => {
            const isCurrent = option.id === currentProfileId;
            return (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={false}
                className="nc-option"
                data-current={isCurrent ? '1' : undefined}
                disabled={isCurrent || gate !== 'ok'}
                onClick={() => onPick(option.id)}
              >
                <span className="nc-avatar" aria-hidden="true">
                  <Avatar
                    seedId={option.id}
                    provider={option.provider}
                    state="standby"
                    size={38}
                    framing="portrait"
                    label={option.name}
                  />
                </span>
                <span className="nc-copy">
                  <span className="nc-title">
                    {option.name}
                    {isCurrent ? <em className="agent-switch-current-tag">{tr('当前', 'Current')}</em> : null}
                  </span>
                  <span className="nc-meta">
                    <span className="nc-provider">
                      <ProviderMark provider={option.provider} size={13} />
                      <span>{providerLabel(option.provider)}</span>
                    </span>
                    <span className="nc-dot-sep" aria-hidden="true">·</span>
                    <span className="agent-switch-node">{option.nodeId}</span>
                    {option.model ? (
                      <>
                        <span className="nc-dot-sep" aria-hidden="true">·</span>
                        <span className="agent-switch-model">{option.model}</span>
                      </>
                    ) : null}
                  </span>
                </span>
                <span className="nc-check" aria-hidden="true">
                  <Icon name="chev" size={12} />
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface AgentSwitchHandoffStepProps {
  fromName: string;
  fromProvider?: string | null;
  target: SwitchProfileOption;
  mode: HandoffMode;
  strategy: HandoffStrategy;
  instructions: string;
  customSummary: string;
  preview: PrepareHandoffView | null;
  busy: boolean;
  busyStrategy: HandoffStrategy | null;
  elapsedSec: number;
  failure: HandoffFailureKind | null;
  failureDetail: string | null;
  cancelled: boolean;
  submitting: boolean;
  error: string | null;
  lang: 'zh' | 'en';
  onBack: () => void;
  onMode: (mode: HandoffMode) => void;
  onStrategy: (strategy: HandoffStrategy) => void;
  onInstructions: (value: string) => void;
  onCustomSummary: (value: string) => void;
  onGenerate: () => void;
  onCancelGenerate: () => void;
  onFallback: () => void;
}

function modeHint(mode: HandoffMode): string {
  switch (mode) {
    case 'cc_compact':
      return tr(
        '默认推荐中长对话：把上下文压成 9 段交接摘要。',
        'Recommended for mid/long chats: compress the context into a 9-section handoff summary.',
      );
    case 'replay_recent':
      return tr('按原文重放最近几轮对话，不做压缩。', 'Replay the most recent turns verbatim, without compression.');
    case 'clean':
      return tr('清空上下文，目标 Agent 全新开始。', 'Start the target agent with a clean, empty context.');
  }
}

function failureTitle(failure: HandoffFailureKind): string {
  switch (failure) {
    case 'timeout':
      return tr('深度压缩超时，当前 Agent 未切换', 'Deep summary timed out; your agent was not changed');
    case 'quota':
      return tr('模型额度不足或被限流，当前 Agent 未切换', 'Model quota or rate limit reached; your agent was not changed');
    case 'missing_method':
      return tr('当前后端暂不支持交接预览', 'This backend does not support handoff preview yet');
    case 'error':
      return tr('未能生成交接摘要，当前 Agent 未切换', 'Could not build the handoff summary; your agent was not changed');
  }
}

/** Step 2 — how the context travels, what to keep, and a preview you can edit before confirming. */
export function AgentSwitchHandoffStep({
  fromName,
  fromProvider,
  target,
  mode,
  strategy,
  instructions,
  customSummary,
  preview,
  busy,
  busyStrategy,
  elapsedSec,
  failure,
  failureDetail,
  cancelled,
  submitting,
  error,
  lang,
  onBack,
  onMode,
  onStrategy,
  onInstructions,
  onCustomSummary,
  onGenerate,
  onCancelGenerate,
  onFallback,
}: AgentSwitchHandoffStepProps) {
  const fieldsDisabled = busy || submitting;
  return (
    <div className="agent-switch agent-switch-configure">
      <div className="agent-switch-route">
        <button type="button" className="agent-switch-back" onClick={onBack} disabled={submitting}>
          <Icon name="back" size={12} />
          {tr('重选 Agent', 'Pick another agent')}
        </button>
        <div className="agent-switch-route-body">
          <span className="agent-switch-endpoint">
            <b>{fromName}</b>
            <i>{providerLabel(fromProvider)}</i>
          </span>
          <Icon name="chev" size={13} className="agent-switch-arrow" />
          <span className="agent-switch-endpoint" data-role="to">
            <b>{target.name}</b>
            <i>
              {providerLabel(target.provider)}
              {target.model ? ' · ' + target.model : ''}
            </i>
          </span>
        </div>
      </div>

      <Field label={tr('交接方式', 'Handoff mode')} group>
        <div className="agent-switch-modes" role="radiogroup" aria-label={tr('交接方式', 'Handoff mode')}>
          {HANDOFF_MODES.map((candidate) => (
            <label
              key={candidate}
              className="agent-switch-mode"
              data-selected={mode === candidate ? '1' : undefined}
            >
              <input
                type="radio"
                name="agent-switch-mode"
                value={candidate}
                checked={mode === candidate}
                disabled={fieldsDisabled}
                onChange={() => onMode(candidate)}
              />
              <span>
                <b>{describeHandoffMode(candidate, lang)}</b>
                <span>{modeHint(candidate)}</span>
              </span>
            </label>
          ))}
        </div>
      </Field>

      {mode === 'cc_compact' ? (
        <Field label={tr('压缩方式', 'Summary strategy')} group>
          <div className="agent-switch-modes" role="radiogroup" aria-label={tr('压缩方式', 'Summary strategy')}>
            {(['llm', 'deterministic'] as const).map((value) => {
              const notice = handoffStrategyNotice(value, lang);
              return (
                <label
                  key={value}
                  className="agent-switch-mode"
                  data-selected={strategy === value ? '1' : undefined}
                >
                  <input
                    type="radio"
                    name="agent-switch-strategy"
                    checked={strategy === value}
                    disabled={fieldsDisabled}
                    onChange={() => onStrategy(value)}
                  />
                  <span>
                    <b>{notice.title}</b>
                    <span>{notice.detail}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </Field>
      ) : null}

      <Field
        label={tr('交接保留重点（可选）', 'Handoff focus (optional)')}
        hint={tr(`最多 ${MAX_COMPACT_INSTRUCTIONS} 个字符。`, `Up to ${MAX_COMPACT_INSTRUCTIONS} characters.`)}
      >
        <textarea
          value={instructions}
          maxLength={MAX_COMPACT_INSTRUCTIONS}
          disabled={fieldsDisabled}
          placeholder={tr(
            '例如：保留未完成的改动、验证结论和下一步。',
            'For example: keep the open changes, the verification result and the next step.',
          )}
          onChange={(event) => onInstructions(event.currentTarget.value)}
        />
      </Field>

      {mode === 'cc_compact' ? (
        <div className="agent-switch-preview">
          <div className="agent-switch-preview-bar">
            <Button small variant="quiet" busy={busy} disabled={submitting} onClick={onGenerate}>
              {strategy === 'llm' ? tr('生成深度摘要', 'Generate deep summary') : tr('生成瞬时摘要', 'Generate instant summary')}
            </Button>
            {busy ? (
              <Button small variant="quiet" onClick={onCancelGenerate}>
                {tr('取消并回滚', 'Cancel & roll back')}
              </Button>
            ) : null}
            {preview?.summary ? (
              <Button small variant="quiet" disabled={fieldsDisabled} onClick={() => onCustomSummary(preview.summary)}>
                {tr('载入编辑框', 'Load into editor')}
              </Button>
            ) : null}
          </div>

          {busy ? (
            <div className="agent-switch-progress" role="status" aria-live="polite">
              <div className="agent-switch-progress-copy">
                <b>
                  {busyStrategy === 'llm'
                    ? tr(
                        `正在新开隔离会话生成深度摘要… 已耗时 ${elapsedSec} 秒`,
                        `Generating the deep summary in a new isolated session… ${elapsedSec}s elapsed`,
                      )
                    : tr('正在生成瞬时规则摘要…', 'Building the instant summary…')}
                </b>
                <span>
                  {tr(
                    '不会改动当前对话与当前 Agent，可随时取消并回滚。',
                    'Your chat and current agent stay untouched; cancel and roll back any time.',
                  )}
                </span>
              </div>
              <div className="agent-switch-alert-actions">
                <Button small variant="quiet" onClick={onCancelGenerate}>
                  {tr('取消并回滚', 'Cancel & roll back')}
                </Button>
                {strategy === 'llm' ? (
                  <Button small variant="quiet" disabled={submitting} onClick={onFallback}>
                    {tr('改用瞬时规则摘要继续', 'Continue with the instant summary')}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {cancelled && !busy && !preview ? (
            <div className="agent-switch-cancelled" role="status">
              <span>
                {tr(
                  '已取消并回滚：当前对话与当前 Agent 未受任何影响。',
                  'Cancelled and rolled back: your chat and current agent were not changed.',
                )}
              </span>
              {strategy === 'llm' ? (
                <Button small variant="quiet" onClick={onFallback}>
                  {tr('改用瞬时规则摘要继续', 'Continue with the instant summary')}
                </Button>
              ) : null}
            </div>
          ) : null}

          {failure ? (
            <Notice
              tone="bad"
              title={failureTitle(failure)}
              detail={failureDetail ?? undefined}
              action={
                canFallbackToInstant(strategy, failure) ? (
                  <div className="agent-switch-alert-actions">
                    <Button small variant="primary" onClick={onFallback}>
                      {tr('改用瞬时规则摘要继续', 'Continue with the instant summary')}
                    </Button>
                    <Button small variant="quiet" onClick={onGenerate}>
                      {tr('重试', 'Retry')}
                    </Button>
                  </div>
                ) : undefined
              }
            />
          ) : null}

          {preview?.handoffSummary ? <CcHandoffSummaryCard summary={preview.handoffSummary} defaultOpen /> : null}

          <Field
            label={tr('交接摘要（可编辑）', 'Handoff summary (editable)')}
            hint={tr('留空则使用上面生成的摘要。', 'Leave blank to use the generated summary.')}
          >
            <textarea
              className="agent-switch-summary"
              value={customSummary}
              maxLength={MAX_CUSTOM_SUMMARY}
              disabled={fieldsDisabled}
              onChange={(event) => onCustomSummary(event.currentTarget.value)}
            />
          </Field>
        </div>
      ) : null}

      {error ? (
        <p className="agent-switch-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Hands the current conversation over to another Agent, in two steps: pick the target, then
 * decide how the context travels. A deep summary runs in a brand-new isolated session and can be
 * cancelled and rolled back at any moment; the instant rule-based summary costs nothing and waits
 * for nothing. Nothing is switched until the final confirm.
 */
export function AgentSwitchDialog({
  conversationId,
  projectId,
  revision,
  currentProfileId,
  currentProfileName,
  currentProvider,
  turnCount,
  active,
  archived,
  deleted,
  onClose,
  onSwitched,
}: AgentSwitchDialogProps) {
  const locale = useLocale();
  const lang = langOf(locale);
  const profiles = useAgentProfiles(true);
  const options = useMemo(
    () => buildSwitchProfileOptions(profiles.data ?? [], currentProfileId),
    [profiles.data, currentProfileId],
  );
  const selectable = useMemo(() => selectableProfileOptions(options), [options]);
  const gate = agentSwitchGate({
    active,
    archived,
    deleted,
    optionCount: selectable.length,
    loading: profiles.loading && !profiles.data,
  });

  const [step, setStep] = useState<'pick' | 'configure'>('pick');
  const [targetId, setTargetId] = useState('');
  const target = useMemo(() => options.find((option) => option.id === targetId) ?? null, [options, targetId]);

  const [mode, setMode] = useState<HandoffMode>(() => recommendHandoffMode(turnCount));
  const [strategy, setStrategy] = useState<HandoffStrategy>(() => recommendHandoffStrategy(turnCount));
  const [instructions, setInstructions] = useState('');
  const [customSummary, setCustomSummary] = useState('');
  const [preview, setPreview] = useState<PrepareHandoffView | null>(null);
  const [readyId, setReadyId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyStrategy, setBusyStrategy] = useState<HandoffStrategy | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [failure, setFailure] = useState<HandoffFailureKind | null>(null);
  const [failureDetail, setFailureDetail] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const prepareSeq = useRef(0);
  const activePrepareId = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const releasePrepare = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    const id = activePrepareId.current;
    activePrepareId.current = null;
    if (id) {
      void read(
        'conversations.prepare_handoff',
        buildPrepareHandoffParams({ conversationId, cancelPrepareId: id }) as Params<'conversations.prepare_handoff'>,
      ).catch(() => {
        /* The backend rolls its temporary session back on its own timeout. */
      });
    }
  }, [conversationId]);

  const invalidate = useCallback(() => {
    prepareSeq.current += 1;
    releasePrepare();
    setPreview(null);
    setReadyId(null);
    setCustomSummary('');
    setFailure(null);
    setFailureDetail(null);
    setBusy(false);
    setBusyStrategy(null);
  }, [releasePrepare]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      prepareSeq.current += 1;
      releasePrepare();
    };
  }, [releasePrepare]);

  useEffect(() => {
    if (!busy || busyStrategy !== 'llm') {
      setElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    setElapsedSec(0);
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [busy, busyStrategy]);

  const generate = useCallback(
    async (nextStrategy: HandoffStrategy) => {
      invalidate();
      setCancelled(false);
      const prepareId = nextStrategy === 'llm' ? newId('handoff') : null;
      activePrepareId.current = prepareId;
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++prepareSeq.current;
      setBusy(true);
      setBusyStrategy(nextStrategy);
      try {
        const raw = await read(
          'conversations.prepare_handoff',
          buildPrepareHandoffParams({
            conversationId,
            handoffMode: mode,
            instructions,
            compactStrategy: nextStrategy,
            prepareId,
          }) as Params<'conversations.prepare_handoff'>,
          controller.signal,
        );
        if (!mountedRef.current || seq !== prepareSeq.current) return;
        const parsed = parsePrepareHandoff(raw);
        if (!parsed) {
          setFailure('error');
          setFailureDetail(null);
          return;
        }
        if (prepareId && (parsed.prepareId !== prepareId || !parsed.summary)) {
          setFailure('error');
          setFailureDetail(tr('深度摘要没有完整返回。', 'The deep summary came back incomplete.'));
          return;
        }
        if (prepareId) setReadyId(prepareId);
        setPreview(parsed);
      } catch (caught) {
        if (!mountedRef.current || seq !== prepareSeq.current) return;
        releasePrepare();
        const apiError = toApiError(caught);
        setFailure(classifyHandoffFailure(apiError.code, apiError.message));
        setFailureDetail(apiError.message || null);
      } finally {
        if (mountedRef.current && seq === prepareSeq.current) {
          setBusy(false);
          setBusyStrategy(null);
        }
      }
    },
    [conversationId, mode, instructions, invalidate, releasePrepare],
  );

  const cancelGenerate = () => {
    invalidate();
    setCancelled(true);
  };

  const fallbackToInstant = () => {
    setStrategy('deterministic');
    void generate('deterministic');
  };

  const needsPreview = mode === 'cc_compact' && strategy === 'llm';
  const canConfirm = gate === 'ok' && !!target && !busy && (!needsPreview || readyId !== null);

  const confirm = async () => {
    if (!target || submitting || !canConfirm) return;
    setSubmitting(true);
    setError(null);
    try {
      await mutate(
        'conversations.switch_agent',
        buildSwitchAgentParams({
          conversationId,
          id: newId('swagent'),
          expectedRevision: revision,
          idempotencyKey: newId('swagentkey'),
          targetAgentProfileId: target.id,
          handoffMode: mode,
          instructions,
          customSummary,
          compactStrategy: mode === 'cc_compact' ? strategy : null,
          prepareId: needsPreview ? readyId : null,
        }) as Params<'conversations.switch_agent'>,
        tr('切换主 Agent', 'Switch main agent'),
        { project_id: projectId },
      );
      toast(tr('已切换主 Agent', 'Main agent switched'), 'ok');
      onSwitched();
    } catch (caught) {
      const apiError = toApiError(caught);
      setError(apiError.message || tr('切换失败，当前 Agent 未改变。', 'The switch failed; your agent was not changed.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      wide
      className="agent-switch-dialog"
      onClose={() => !submitting && onClose()}
      title={step === 'pick' ? tr('切换 Agent', 'Switch agent') : tr('配置交接方式', 'Configure handoff')}
      description={
        step === 'pick'
          ? tr('选择接管当前对话的目标 Agent。', 'Pick the agent that takes over this conversation.')
          : undefined
      }
      footer={
        step === 'pick' ? (
          <Button variant="quiet" onClick={onClose}>
            {tr('取消', 'Cancel')}
          </Button>
        ) : (
          <>
            <Button variant="quiet" disabled={submitting} onClick={onClose}>
              {tr('取消', 'Cancel')}
            </Button>
            <Button variant="primary" busy={submitting} disabled={!canConfirm} onClick={() => void confirm()}>
              {tr('确认切换', 'Confirm switch')}
            </Button>
          </>
        )
      }
    >
      {gate !== 'ok' ? (
        <p className="agent-switch-gate" role="status">
          {switchGateHint(gate, lang)}
        </p>
      ) : null}
      {step === 'pick' ? (
        <AgentSwitchPickerStep
          options={options}
          currentProfileId={currentProfileId}
          gate={gate}
          onPick={(profileId) => {
            setTargetId(profileId);
            invalidate();
            setCancelled(false);
            setError(null);
            setStep('configure');
          }}
        />
      ) : target ? (
        <AgentSwitchHandoffStep
          fromName={currentProfileName}
          fromProvider={currentProvider}
          target={target}
          mode={mode}
          strategy={strategy}
          instructions={instructions}
          customSummary={customSummary}
          preview={preview}
          busy={busy}
          busyStrategy={busyStrategy}
          elapsedSec={elapsedSec}
          failure={failure}
          failureDetail={failureDetail}
          cancelled={cancelled}
          submitting={submitting}
          error={error}
          lang={lang}
          onBack={() => {
            invalidate();
            setCancelled(false);
            setError(null);
            setStep('pick');
          }}
          onMode={(next) => {
            setMode(next);
            invalidate();
            setCancelled(false);
          }}
          onStrategy={(next) => {
            setStrategy(next);
            invalidate();
            setCancelled(false);
          }}
          onInstructions={(value) => {
            setInstructions(value);
            invalidate();
          }}
          onCustomSummary={setCustomSummary}
          onGenerate={() => void generate(strategy)}
          onCancelGenerate={cancelGenerate}
          onFallback={fallbackToInstant}
        />
      ) : null}
    </Dialog>
  );
}
