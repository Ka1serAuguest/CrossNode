import type { OverviewCompactRun } from './ui-overview-pane.tsx';
import { readCompactMode } from './lib-cc-compact.ts';
import { parseScheduleCommand } from './lib-swarm-view.ts';
import { t as tr, useLocale as useChatLocale } from './lib-i18n.ts';
import { liveLabels } from './lib-chat-i18n.ts';
import { useCallback, useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { intents, mutate, newId, read, replayIntent, type Data } from './lib-api.ts';
import { href, useResource } from './lib-hooks.ts';
import { useOnChange, useVisiblePoll } from './lib-hooks2.ts';
import { useEventCallback, useStore } from './lib-store.ts';
import { featureFlag, useCapabilities } from './lib-caps.ts';
import { Button, ErrorNote, Notice, useAction } from './ui-kit.tsx';
import { Icon } from './ui-icons.tsx';
import './styles-session-controls.css';
import type { ComposerMention } from './lib-quote.ts';
import type { SlashCommand } from './ui-conversation.tsx';
import {
  claudeModesPatch,
  resolveAntigravityEffortSelection,
  resolveAntigravityModelSelection,
  type NativeControlCapabilities,
} from './lib-native-controls.ts';
import { modelCatalogKey, sharedModelCatalogCache } from './lib-model-catalog-cache.ts';
import { modelCatalogLookupProfile } from './lib-model-catalog-profile.ts';
import { codexFastChoice, selectedCatalogModel } from './lib-model-display.ts';
import { buildConversationUpdateParams, updateConversationWithRebase } from './sessions/quick-settings.ts';
import { KNOWN_SLASH_COMMAND_LABELS } from './lib-composer-slash.ts';

function nativeSlashLabel(name: string, fallback: string): string {
  const entry = KNOWN_SLASH_COMMAND_LABELS[name.toLowerCase()];
  return entry ? tr(entry.zh, entry.en) : fallback;
}

type Conversation = Data<'conversations.get'>;
type Goal = NonNullable<Data<'conversations.goal.get'>>;
const statusLabel: Record<Goal['status'], string> = liveLabels(() => ({
  active: tr("持续执行", "Continuous execution"), paused: tr("已暂停", "Paused"), blocked: tr("等待处理", "Needs attention"), completed: tr("Agent 报告完成", "Agent reported completion"), stopped: tr("已停止", "Stopped"),
}));
const reasonLabel: Record<string, string> = liveLabels(() => ({
  app_restarted: tr("应用已重启", "App restarted"), app_closed: tr("应用已关闭", "App closed"), user_action: tr("已转为手动对话", "Switched to manual chat"),
  configuration_changed: tr("会话设置已变化", "Conversation settings changed"), conversation_changed: tr("会话内容已变化", "Conversation content changed"),
  result_unknown: tr("执行结果待确认", "Execution outcome unconfirmed"), approval_resume_failed: tr("继续执行失败", "Execution continuation failed"),
  turn_failed: tr("上一轮执行失败", "Previous turn failed"), turn_cancelled: tr("上一轮已取消", "Previous turn cancelled"), turn_unknown: tr("上一轮结果待确认", "Previous turn outcome unconfirmed"),
  report_missing: tr("未收到继续执行报告", "Continuation report not received"), agent_reported_blocked: tr("Agent 遇到阻碍", "Agent is blocked"),
  native_goal_paused: tr('Agent 已暂停目标','Agent paused the goal'),
  native_goal_ended_unverified: tr('原生目标已结束，完成状态待确认','Native goal ended; completion is unconfirmed'),
  native_goal_status_unavailable: tr('未收到原生目标的最终状态','Native goal status was not received'),
  native_goal_budgetLimited: tr('原生目标已达到预算上限','Native goal reached its budget limit'),
  native_goal_usageLimited: tr('原生目标已达到用量上限','Native goal reached its usage limit'),
  no_progress: tr("连续两轮没有新进展", "No progress for two consecutive turns"), unresolved_operations: tr("有操作需要核对", "Operations need reconciliation"), round_limit: tr("已到轮数上限", "Turn limit reached"),
}));

/** Session actions are exposed through slash commands. */
export function ConversationControls({ conversation: c, nativeCapabilities, active, blocked, onChanged, onAccepted, onContext, onDiff, onNewConversation, onRename, onSideQuestion, onSwarm, onSendPrompt, onUpdateRuntime, children }: {
  conversation: Conversation;
  nativeCapabilities?: NativeControlCapabilities;
  active: boolean;
  blocked: boolean;
  onChanged: () => void;
  onAccepted: (conversation: Conversation) => void;
  onContext: () => void;
  onDiff?: () => void;
  onNewConversation?: () => void | boolean | Promise<void | boolean>;
  onRename?: (title: string) => void | boolean | Promise<void | boolean>;
  onSideQuestion?: (question: string) => void | boolean | Promise<void | boolean>;
  /** Crossnode-managed /swarm: starts a Swarm, or messages the running one's coordinator. */
  onSwarm?: {
    running: boolean;
    swarmId?: string | null;
    inlineMention?: SlashCommand['inlineMention'];
    run: (text: string, attachmentIds?: string[], mentions?: ComposerMention[]) => boolean | Promise<boolean>;
  };
  onSendPrompt?: (text: string, attachmentIds: string[], conversationOverride?: Conversation) => Promise<boolean>;
  onUpdateRuntime?: (
    patch: { model: string | null; effort: string | null; provider: string | null },
    label: string,
    toastMessage: string,
  ) => Promise<boolean>;
  children: (controls: { modeIndicator: ReactNode; busy: boolean; compact: OverviewCompactRun; slashCommands: SlashCommand[] }) => ReactNode;
}) {
  useChatLocale();
  const capabilities = useCapabilities();
  // The coordinator's CC engine works independently of provider-native slash commands.
  const nativeCompact = featureFlag(capabilities, 'conversation_native_compaction') === true;
  const compactSchema = capabilities.data?.schema?.procedures?.['conversations.compact'];
  const compactEnabled = nativeCompact || Boolean(compactSchema && JSON.stringify(compactSchema).includes('"crossnode_cc"'));
  const planEnabled = nativeCapabilities?.functions.plan.supported === true && featureFlag(capabilities, 'conversation_plan_mode') === true;
  const goalsEnabled = nativeCapabilities?.functions.goal.supported === true && featureFlag(capabilities, 'conversation_goals') === true;
  const compatibleGoal = nativeCapabilities?.functions.goal.implementation === 'crossnode';
  const goal = useResource(goalsEnabled ? 'conversation-goal:' + c.id : null,
    signal => read('conversations.goal.get', { conversation_id: c.id }, signal));
  const action = useAction();
  const working = useRef(false);
  const saved = useStore(intents);
  const pending = saved.filter(intent => {
    const params = intent.params as { conversation_id?: string; settings?: { work_mode?: string } };
    return params.conversation_id === c.id && !!intent.error &&
      (intent.method === 'conversations.compact' || intent.method.startsWith('conversations.goal.') ||
        (intent.method === 'conversations.update' && params.settings?.work_mode !== undefined));
  });
  const uncertain = pending.length > 0 || !!action.error?.uncertain;
  const g = goal.data;
  const continuing = g?.status === 'active';
  const unfinished = !!g && ['active', 'paused', 'blocked'].includes(g.status);
  const busy = !!action.busy || uncertain;
  const workMode = (c.native_control_pending?.mode ? c.settings.work_mode : c.native_control_state?.mode) ?? c.settings.work_mode ?? 'default';

  useOnChange(() => goal.reload(), [c.revision, c.active_session_id, c.status]);
  useVisiblePoll(() => { if (goalsEnabled && g && !goal.loading) goal.reload(); }, continuing ? 2500 : 10000);
  const actionError = action.error;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const onIntentResolved = useEventCallback(() => {
    action.clear();
    goal.reload();
    onChanged();
  });
  useEffect(() => {
    void saved;
    if (actionError?.uncertain && actionError.requestId && !pendingRef.current.some(intent => intent.requestId === actionError.requestId)) {
      onIntentResolved();
    }
  }, [saved, actionError, onIntentResolved]);

  async function run<T>(name: string, work: () => Promise<T>) {
    if (working.current) return;
    working.current = true;
    try { return await action.run(name, work); }
    finally { working.current = false; goal.reload(); onChanged(); }
  }
  const setMode = async (mode: 'default' | 'plan'): Promise<Conversation | null> => {
    if (!planEnabled || busy || blocked || active || continuing) return null;
    if (mode === workMode) return c;
    const result = await run('mode', async () => {
      const updated = await mutate('conversations.update', {
        conversation_id: c.id, expected_revision: c.revision,
        settings: { ...c.settings, work_mode: mode },
        ...(c.agent_profile?.provider === 'dsh' ? {dsh_control_selection:['mode' as const]} : {}),
      }, mode === 'plan' ? tr("切换到规划模式", "Switch to plan mode") : tr("切换到执行模式", "Switch to execution mode"), { project_id: c.project_id });
      onAccepted(updated);
      return updated;
    });
    return result ?? null;
  };
  const compact = async (instructions = '', mode = readCompactMode()) => {
    if (!compactEnabled || busy || blocked || active || continuing || !c.last_session_id) return false;
    const trimmed = instructions.trim();
    const completed = await run('compact', async () => {
      const result = await mutate('conversations.compact', {
        conversation_id: c.id, id: newId('session'), expected_revision: c.revision, idempotency_key: newId('compact'),
        mode: nativeCompact && nativeCapabilities?.functions.compact.supported !== false ? mode : 'crossnode_cc',
        ...(trimmed ? { instructions: trimmed } : {}),
      }, tr("压缩上下文", "Compact context"), { project_id: c.project_id });
      onAccepted(result.conversation);
      return result;
    });
    return !!completed;
  };
  const claudeModes = c.agent_profile?.provider === 'claude' ? nativeCapabilities?.claude_modes : undefined;
  const currentFastMode = c.settings.native_controls?.fast_mode;
  const currentUltracode = c.settings.native_controls?.ultracode;
  const currentOutputStyle = c.settings.native_controls?.output_style;
  const currentAdvisorModel = c.settings.native_controls?.advisor_model;
  const updateClaudeModes = async (
    patch: { fast_mode?: boolean | null; ultracode?: boolean | null; output_style?: string | null; advisor_model?: string | null },
    label: string,
  ) => {
    if (!claudeModes || busy || blocked || active || continuing) return false;
    const result = await run('claude-modes', async () =>
      updateConversationWithRebase({
        initial: c,
        allowRebase: true,
        buildParams: (current) => ({
          conversation_id: current.id,
          expected_revision: current.revision,
          settings: {
            ...current.settings,
            native_controls: claudeModesPatch(current.settings.native_controls, patch),
            expected_extensions_hash: undefined,
          },
        }),
        update: (params) => mutate('conversations.update', params, label, { project_id: c.project_id }),
        reload: () => read('conversations.get', { conversation_id: c.id }),
        onAccepted,
      }),
    );
    return !!result;
  };
  const isAntigravity = c.agent_profile?.provider === 'antigravity';
  const codexFast = c.agent_profile?.provider === 'codex' && nativeCapabilities?.codex_modes?.fast_mode.supported === true;
  const catalogKey = (isAntigravity || codexFast) && c.agent_profile
    ? modelCatalogKey(modelCatalogLookupProfile(c.agent_profile))
    : null;
  const catalogSnapshot = useCallback(
    () => (catalogKey ? sharedModelCatalogCache.snapshot(catalogKey) : 0),
    [catalogKey],
  );
  useSyncExternalStore(sharedModelCatalogCache.subscribe, catalogSnapshot, catalogSnapshot);
  const catalog = (catalogKey ? sharedModelCatalogCache.peek(catalogKey)?.value : undefined) as Data<'agent_profiles.models'> | undefined;
  const codexChoice = codexFastChoice(
    selectedCatalogModel(catalog, c.runtime_options.model ?? c.agent_profile?.model, c.runtime_options.model_provider),
    c.settings.native_controls,
    catalog?.current_fast_mode,
  );
  const updateCodexFast = async (selection: boolean | 'toggle' | null, label: string) => {
    if (!codexFast || !catalogKey || busy || blocked || active || continuing) return false;
    const result = await run('codex-modes', async () => {
      if (!sharedModelCatalogCache.peek(catalogKey) && (selection === true || selection === 'toggle')) {
        await sharedModelCatalogCache.load(catalogKey, (refresh, signal) =>
          read('agent_profiles.models', { profile: modelCatalogLookupProfile(c.agent_profile!), refresh }, signal));
      }
      const currentCatalog = sharedModelCatalogCache.peek(catalogKey)?.value as Data<'agent_profiles.models'> | undefined;
      const fastMode = selection === 'toggle' ? !codexFastChoice(
        selectedCatalogModel(currentCatalog, c.runtime_options.model ?? c.agent_profile?.model),
        c.settings.native_controls, currentCatalog?.current_fast_mode,
      ).selected : selection;
      return updateConversationWithRebase({
        initial: c,
        allowRebase: true,
        buildParams: (current) => buildConversationUpdateParams(current, { codexModes: { fast_mode: fastMode } }),
        update: (params) => mutate('conversations.update', params, label, { project_id: c.project_id }),
        reload: () => read('conversations.get', { conversation_id: c.id }),
        onAccepted,
      });
    });
    return !!result;
  };
  const updateGoal = (actionName: 'pause' | 'resume' | 'stop') => {
    if (!g || busy || (actionName === 'resume' && (active || blocked || g.reason === 'round_limit'))) return;
    return run(actionName, () => mutate('conversations.goal.update', {
      conversation_id: c.id, goal_id: g.id, expected_revision: g.revision, action: actionName, interrupt: true,
    }, actionName === 'pause' ? tr("暂停持续执行", "Pause continuous execution") : actionName === 'resume' ? tr("继续执行目标", "Resume goal") : tr("停止持续执行", "Stop continuous execution"), { project_id: c.project_id }));
  };
  const startGoal = async (objective: string) => {
    if (!goalsEnabled || !objective.trim() || busy || blocked || active || unfinished || goal.loading || !!goal.error) return false;
    const result = await run('goal', async () => {
      const limit = nativeCapabilities?.functions.goal.max_input_chars ?? 20000;
      const length=c.agent_profile?.provider==='codex'?Array.from(objective.trim()).length:objective.trim().length;
      if (length > limit) throw new Error(tr('目标不能超过 {0} 个字符。','Goals cannot exceed {0} characters.',{0:limit}));
      return mutate('conversations.goal.set', {
        conversation_id: c.id, id: newId('goal'), expected_revision: c.revision,
        objective: objective.trim(), max_rounds: null,
      }, tr("开始持续执行", "Start continuous execution"), { project_id: c.project_id });
    });
    return !!result;
  };

  // Claude/Antigravity/MiniMax/ZCode/Grok surface plan mode in the permission/mode trigger and Claude
  // modes (fast/output-style/advisor) inside the model menu trigger. Keep a compact
  // toolbar pill only when another provider enters plan mode without a native slot.
  const planShownInPermissionTrigger =
    c.agent_profile?.provider === 'claude' ||
    c.agent_profile?.provider === 'antigravity' ||
    c.agent_profile?.provider === 'minimax' ||
    c.agent_profile?.provider === 'zcode' ||
    c.agent_profile?.provider === 'grok';
  const modeIndicator =
    workMode === 'plan' && !planShownInPermissionTrigger ? (
      <span className="session-mode-pill">
        <span role="status">
          {tr("规划模式", "Plan mode")}
          {nativeCapabilities?.functions.plan.implementation === 'crossnode'
            ? tr(' · 兼容', ' · compat')
            : ''}
        </span>
        <button
          type="button"
          className="session-mode-dismiss"
          aria-label={tr("退出规划模式", "Exit plan mode")}
          title={active ? tr("请等待当前回复结束", "Wait for the current reply to finish") : tr("退出规划模式", "Exit plan mode")}
          disabled={!planEnabled || busy || blocked || active || continuing}
          onClick={() => void setMode('default')}
        >
          <Icon name="close" size={12} />
        </button>
      </span>
    ) : null;

  const codexModeCommands: SlashCommand[] = codexFast ? [{
    name: 'fast',
    description: codexChoice.unavailableReason ?? (codexChoice.selected ? tr("切换快速模式（当前已开启）", "Toggle fast mode (currently on)") : tr("开启或关闭 Codex 快速模式", "Toggle Codex fast mode")),
    argumentHint: '[on|off|default]',
    disabled: busy || blocked || active || continuing,
    acceptsArgument: true,
    run: async (argument: string) => {
      const value = argument.trim().toLowerCase();
      if (!value) return updateCodexFast('toggle', tr("切换快速模式", "Toggle fast mode"));
      if (value === 'on' || value === 'true') return updateCodexFast(true, tr("开启快速模式", "Enable fast mode"));
      if (value === 'off' || value === 'false') return updateCodexFast(false, tr("关闭快速模式", "Disable fast mode"));
      if (value === 'default' || value === 'clear') return updateCodexFast(null, tr("快速模式恢复默认", "Reset fast mode"));
      throw new Error(tr("用法：/fast [on|off|default]", "Usage: /fast [on|off|default]"));
    },
  }] : [];

  const claudeModeCommands: SlashCommand[] = claudeModes ? [
    {
      name: 'fast',
      description: currentFastMode === true ? tr("切换快速模式（当前已开启）", "Toggle fast mode (currently on)") : tr("开启或关闭快速模式", "Toggle fast mode"),
      argumentHint: '[on|off|default]',
      disabled: busy || blocked || active || continuing,
      acceptsArgument: true,
      run: async (argument: string) => {
        const value = argument.trim().toLowerCase();
        if (!value) {
          const next = currentFastMode === true ? null : true;
          return updateClaudeModes({ fast_mode: next }, next ? tr("开启快速模式", "Enable fast mode") : tr("关闭快速模式", "Disable fast mode"));
        }
        if (value === 'on' || value === 'true') return updateClaudeModes({ fast_mode: true }, tr("开启快速模式", "Enable fast mode"));
        if (value === 'off' || value === 'false') return updateClaudeModes({ fast_mode: false }, tr("关闭快速模式", "Disable fast mode"));
        if (value === 'default' || value === 'clear') return updateClaudeModes({ fast_mode: null }, tr("快速模式恢复默认", "Reset fast mode"));
        throw new Error(tr("用法：/fast [on|off|default]", "Usage: /fast [on|off|default]"));
      },
    },
    ...(claudeModes.ultracode?.supported !== false ? [{
      name: 'ultracode',
      description: currentUltracode === true
        ? tr("切换 Ultracode 动态工作流（当前已开启）", "Toggle Ultracode dynamic workflows (currently on)")
        : tr("开启或关闭 Ultracode 动态工作流编排（仅本次会话）", "Toggle Ultracode dynamic workflow orchestration (session-only)"),
      argumentHint: '[on|off|default]',
      disabled: busy || blocked || active || continuing,
      acceptsArgument: true,
      run: async (argument: string) => {
        const value = argument.trim().toLowerCase();
        if (!value) {
          const next = currentUltracode === true ? null : true;
          return updateClaudeModes({ ultracode: next }, next ? tr("开启 Ultracode", "Enable Ultracode") : tr("关闭 Ultracode", "Disable Ultracode"));
        }
        if (value === 'on' || value === 'true') return updateClaudeModes({ ultracode: true }, tr("开启 Ultracode", "Enable Ultracode"));
        if (value === 'off' || value === 'false') return updateClaudeModes({ ultracode: false }, tr("关闭 Ultracode", "Disable Ultracode"));
        if (value === 'default' || value === 'clear') return updateClaudeModes({ ultracode: null }, tr("关闭 Ultracode", "Disable Ultracode"));
        throw new Error(tr("用法：/ultracode [on|off|default]", "Usage: /ultracode [on|off|default]"));
      },
    }] : []),
    {
      name: 'output-style',
      description: currentOutputStyle ? tr("切换输出风格（当前：{0}）", "Switch output style (current: {0})", { 0: currentOutputStyle }) : tr("切换 Claude 输出风格", "Switch Claude output style"),
      argumentHint: '[' + claudeModes.output_styles.join('|') + ']',
      disabled: busy || blocked || active || continuing,
      acceptsArgument: true,
      requiresArgument: true,
      run: async (argument: string) => {
        const raw = argument.trim();
        if (!raw) return false;
        const lower = raw.toLowerCase();
        if (lower === 'clear') return updateClaudeModes({ output_style: null }, tr("恢复默认输出风格", "Reset output style"));
        const matched = claudeModes.output_styles.find(style => style.toLowerCase() === lower) ?? raw;
        return updateClaudeModes({ output_style: matched === 'default' ? null : matched }, tr("切换输出风格", "Switch output style"));
      },
    },
    {
      name: 'advisor',
      description: currentAdvisorModel ? tr("设置顾问模型（当前：{0}）", "Set advisor model (current: {0})", { 0: currentAdvisorModel }) : tr("让 Claude 在关键节点咨询更强模型", "Consult a stronger advisor model at key moments"),
      argumentHint: '[' + claudeModes.advisor_models.join('|') + '|default]',
      disabled: busy || blocked || active || continuing,
      acceptsArgument: true,
      requiresArgument: true,
      run: async (argument: string) => {
        const raw = argument.trim();
        if (!raw) return false;
        const lower = raw.toLowerCase();
        if (lower === 'default' || lower === 'clear') return updateClaudeModes({ advisor_model: null }, tr("恢复默认顾问模型", "Reset advisor model"));
        const value = claudeModes.advisor_models.find(item => item.toLowerCase() === lower) ?? raw;
        return updateClaudeModes({ advisor_model: value }, value === 'off' ? tr("关闭顾问模型", "Disable advisor model") : tr("设置顾问模型", "Set advisor model"));
      },
    },
  ] : [];

  const agyCatalog = isAntigravity ? catalog : undefined;
  const agyCurrentModel =
    (c.runtime_options.model
      ? agyCatalog?.models.find(item => item.id === c.runtime_options.model)
      : undefined) ??
    (agyCatalog?.current_model
      ? agyCatalog.models.find(item => item.id === agyCatalog.current_model)
      : undefined) ??
    agyCatalog?.models.find(item => item.is_default);
  const agyEffortHints = agyCurrentModel?.reasoning_efforts.map(item => item.id) ?? [];

  const antigravityConfigCommands: SlashCommand[] = isAntigravity && onUpdateRuntime ? [
    {
      name: 'model',
      description: c.runtime_options.model
        ? tr("切换模型（当前：{0}）", "Switch model (current: {0})", { 0: agyCurrentModel?.name ?? c.runtime_options.model })
        : tr("切换 Antigravity 模型（下一轮原地生效）", "Switch Antigravity model (applies live on next turn)"),
      argumentHint: agyCatalog?.models.length
        ? '[' + agyCatalog.models.slice(0, 3).map(m => m.id).join('|') + '|default]'
        : '[model-id|default]',
      disabled: busy || blocked || active || continuing,
      acceptsArgument: true,
      requiresArgument: true,
      run: async (argument: string) => {
        const resolved = resolveAntigravityModelSelection(argument, agyCatalog, c.runtime_options.reasoning_effort);
        if (!resolved.ok) {
          if (resolved.reason === 'empty') return false;
          if (resolved.reason === 'ambiguous' && resolved.candidates?.length) {
            throw new Error(tr("匹配到多个模型，请指定更完整名称：{0}", "Multiple models matched; specify one of: {0}", { 0: resolved.candidates.join(', ') }));
          }
          if (resolved.reason === 'not_found' && resolved.candidates?.length) {
            throw new Error(tr("未找到该模型。可选模型：{0}", "Model not found. Available: {0}", { 0: resolved.candidates.join(', ') }));
          }
          throw new Error(tr("用法：/model <模型 ID | default>", "Usage: /model <model-id | default>"));
        }
        return !!(await run('model-slash', () =>
          onUpdateRuntime(
            { model: resolved.model, effort: resolved.effort, provider: null },
            resolved.model ? tr("切换模型", "Switch model") : tr("恢复默认模型", "Reset model to default"),
            resolved.model
              ? tr("已切换模型：{0}（下一轮原地生效）", "Model set to {0} (applies live next turn)", { 0: resolved.display ?? resolved.model })
              : tr("已恢复默认模型（下一轮原地生效）", "Reset to default model (applies live next turn)"),
          ),
        ));
      },
    },
  ] : [];
  const effortCommands: SlashCommand[] = (isAntigravity || c.agent_profile?.provider === 'codex') && onUpdateRuntime ? [
    {
      name: 'effort',
      description: c.runtime_options.reasoning_effort
        ? tr("切换思考强度（当前：{0}）", "Switch thinking effort (current: {0})", { 0: c.runtime_options.reasoning_effort })
        : tr("切换思考强度（下一轮原地生效）", "Switch thinking effort (applies live on next turn)"),
      argumentHint: agyEffortHints.length
        ? '[' + agyEffortHints.join('|') + '|default]'
        : '[low|medium|high|xhigh|persistent|default]',
      disabled: busy || blocked || active || continuing,
      acceptsArgument: true,
      requiresArgument: true,
      run: async (argument: string) => {
        const resolved = resolveAntigravityEffortSelection(argument, isAntigravity ? agyCatalog : null, c.runtime_options.model);
        if (!resolved.ok) {
          if (resolved.reason === 'empty') return false;
          if (resolved.reason === 'unsupported_model') {
            throw new Error(tr("当前模型不支持调整思考强度。", "The current model does not expose configurable thinking levels."));
          }
          if (resolved.reason === 'not_found' && resolved.supported?.length) {
            throw new Error(tr("当前模型支持的思考强度：{0}（或 default）", "Supported levels for this model: {0} (or default)", { 0: resolved.supported.join(', ') }));
          }
          throw new Error(tr("用法：/effort <low|medium|high|xhigh|persistent|default>", "Usage: /effort <low|medium|high|xhigh|persistent|default>"));
        }
        return !!(await run('effort-slash', () =>
          onUpdateRuntime(
            { model: c.runtime_options.model ?? null, effort: resolved.effort, provider: c.runtime_options.model_provider ?? null },
            resolved.effort ? tr("切换思考强度", "Switch thinking effort") : tr("恢复默认思考强度", "Reset thinking effort"),
            resolved.effort
              ? tr("已切换思考强度：{0}（下一轮原地生效）", "Thinking effort set to {0} (applies live next turn)", { 0: resolved.display ?? resolved.effort })
              : tr("已恢复默认思考强度（下一轮原地生效）", "Reset to default thinking effort (applies live next turn)"),
          ),
        ));
      },
    },
  ] : [];

  const managedBtw = !!onSideQuestion;
  const managedSwarm = !!onSwarm;
  const nativeSlashCommands: SlashCommand[] = (nativeCapabilities?.slash_commands ?? [])
    .filter(item => !['schedule', 'compact', 'auto_compact'].includes(item.name.toLowerCase()))
    .filter(item => !effortCommands.length || item.name.toLowerCase() !== 'effort')
    .filter(item => !(managedBtw && item.name.toLowerCase() === 'btw'))
    .filter(item => !(managedSwarm && item.name.toLowerCase() === 'swarm'))
    .filter(item => !(codexFast && item.name.toLowerCase() === 'fast'))
    .map(item => ({
    name: item.name,
    aliases: item.aliases,
    description: nativeSlashLabel(item.name, item.description),
    argumentHint: item.argument_hint,
    disabled: busy || blocked || active || continuing,
    acceptsArgument: item.accepts_argument ?? false,
    requiresArgument: item.requires_argument ?? false,
    stageArgument: Boolean(item.accepts_argument && !item.requires_argument),
    nativeInput: true,
    nativeAttachments: true,
    run: () => true,
  }));
  const sideQuestionSlashCommands: SlashCommand[] = managedBtw ? [{
    name: 'btw',
    description: tr("在右侧栏发起不计入主对话上下文的旁路提问", "Ask a side question in the side panel without adding to main context"),
    argumentHint: tr("<问题>", "<question>"),
    disabled: blocked,
    acceptsArgument: true,
    requiresArgument: true,
    run: (argument: string) => {
      const question = argument.trim();
      if (!question) return false;
      return onSideQuestion!(question);
    },
  }] : [];

  const swarmSlashCommands: SlashCommand[] = onSwarm ? [{
    name: 'swarm',
    description: onSwarm.running
      ? tr("给协作编队的主控补充指令，可 @ 追加协作者", "Message the swarm coordinator; @ adds collaborators")
      : tr("启动多 Agent 协作编队，可 @ 授权其他协作者", "Start a multi-agent swarm; @ authorizes collaborators"),
    argumentHint: tr("<任务说明 · 输入 @ 添加协作者>", "<task · type @ to add collaborators>"),
    disabled: blocked,
    acceptsArgument: true,
    requiresArgument: true,
    acceptsAttachments: true,
    inlineMention: onSwarm.inlineMention,
    run: (argument: string, attachmentIds?: string[], mentions?: ComposerMention[]) => {
      const text = argument.trim();
      const ids = attachmentIds ?? [];
      if (!text && ids.length === 0) return false;
      return onSwarm.run(text, ids, mentions);
    },
  }] : [];

  const dshNativePlan = c.agent_profile?.provider === 'dsh' && nativeCapabilities?.functions.plan.implementation === 'native';
  const slashCommands: SlashCommand[] = [
    ...swarmSlashCommands,
    ...(onSwarm?.swarmId ? [{
      name: 'schedule',
      description: tr('定时唤醒主控', 'Schedule a Swarm coordinator wake-up'),
      argumentHint: '5m | every 1h | cron 0 9 * * 1-5 <prompt>',
      acceptsArgument: true, requiresArgument: true, disabled: blocked || busy || !onSwarm.running,
      run: async (argument: string) => !!await run('schedule', async () => {
        const schedule = parseScheduleCommand(argument);
        if (!schedule) throw new Error(tr('请输入时间和提示词，如 5m 检查进度', 'Enter a time and prompt, e.g. 5m check progress'));
        const result = await mutate('swarm.schedule.create', {
          swarm_id: onSwarm.swarmId!, idempotency_key: newId('swsch'), ...schedule,
        }, tr('创建定时任务', 'Create schedule'), { project_id: c.project_id });
        onChanged();
        return result;
      }),
    }] : []),
    ...(compactEnabled ? [{
      name: 'auto_compact', description: tr('设置自动压缩阈值', 'Set auto-compact token window'),
      argumentHint: 'default | off | 16000–2000000', acceptsArgument: true, requiresArgument: true,
      disabled: blocked || busy || active || continuing,
      run: async (argument: string) => !!await run('auto_compact', async () => {
        const value = argument.trim();
        const tokens = Number(value);
        if (!['default', 'off'].includes(value) && (!Number.isInteger(tokens) || tokens < 16000 || tokens > 2000000))
          throw new Error(tr('请输入 default、off 或 16000–2000000', 'Enter default, off or 16000–2000000'));
        const updated = await mutate('conversations.update', {
          conversation_id: c.id, expected_revision: c.revision,
          runtime_options: { ...c.runtime_options, auto_compact: value === 'default' || value === 'off'
            ? { mode: value } : { mode: 'window', window_tokens: tokens } },
        }, tr('自动压缩', 'Auto-compact'), { project_id: c.project_id });
        onAccepted(updated);
        return updated;
      }),
    }] : []),
    ...(planEnabled ? [{
      name: 'plan',
      description: workMode === 'plan'
        ? tr("退出规划模式（或附任务直接规划）", "Exit plan mode (or add a task to plan)")
        : tr("先分析并制定方案", "Analyze and plan before implementing"),
      ...(onSendPrompt && !dshNativePlan ? { argumentHint: tr("[可选任务描述]", "[optional task]"), acceptsArgument: true, acceptsAttachments: true } : { preserveArgument: true }),
      disabled: busy || blocked || active || continuing,
      nativeInput: dshNativePlan,
      run: async (argument: string, attachmentIds: string[] = []) => {
        const trimmed = argument.trim();
        if (!trimmed && !attachmentIds.length) {
          return !!(await setMode(workMode === 'plan' ? 'default' : 'plan'));
        }
        if (!attachmentIds.length && workMode === 'plan' && /^(?:off|exit)$/i.test(trimmed)) {
          return !!(await setMode('default'));
        }
        const updated = await setMode('plan');
        if (!updated) return false;
        if (onSendPrompt && !dshNativePlan) {
          return await onSendPrompt(trimmed, attachmentIds, updated);
        }
        return true;
      },
    }] : []),
    ...(featureFlag(capabilities, 'agent_dashboard') === true ? [{name:'context', aliases:['usage'], description:tr("查看上下文用量", "View context usage"), run:onContext}] : []),
    ...(onDiff ? [{name:'diff', description:tr("查看本次会话改动的文件", "View files changed in this conversation"), run:onDiff}] : []),
    ...(onRename ? [{name:'rename', description:tr("重命名当前会话", "Rename current conversation"), argumentHint:tr("<新标题>", "<new title>"), disabled:busy || blocked, acceptsArgument:true, requiresArgument:true, run:(argument:string) => {
      const next = argument.trim();
      return next ? onRename(next) : false;
    }}] : []),
    ...(onNewConversation ? [{name:'new', aliases:['clear'], description:tr("新建一个会话", "Start a new conversation"), disabled:busy, run:onNewConversation}] : []),
    ...(compactEnabled ? [{name:'compact', description: tr("压缩当前上下文（可附压缩重点说明）", "Compact current context (optional focus instructions)"),
      argumentHint: tr("[可选压缩说明]", "[optional instructions]"), acceptsArgument: true, disabled:busy || blocked || active || continuing || !c.last_session_id, run:(instructions: string) => compact(instructions)}] : []),
    ...(goalsEnabled ? [{name:'goal', description:compatibleGoal ? tr("持续执行目标 · Crossnode 兼容", "Continuous goal · Crossnode compatibility") : tr("设置 Agent 的持续执行目标", "Set the agent's continuous goal"), disabled:busy || blocked || active || (unfinished && compatibleGoal) || goal.loading || !!goal.error, nativeAttachments:c.agent_profile?.provider==='dsh' && !compatibleGoal, nativeInput:c.agent_profile?.provider==='dsh' && !compatibleGoal ? (argument:string)=>!argument.trim() || /^edit(?:\s|$)/.test(argument.trim()) || /^(pause|resume|clear)\s+\S/.test(argument.trim()) || !g && /^(pause|resume|clear)(?:\s|$)/.test(argument.trim()) : false, run:async(argument:string)=>{
      if(c.agent_profile?.provider==='dsh' && !compatibleGoal && g && /^(pause|resume|clear)$/.test(argument.trim())) {
        await updateGoal(argument.trim()==='clear'?'stop':argument.trim() as 'pause'|'resume');return true;
      }
      return startGoal(argument);
    }, acceptsArgument:true, requiresArgument:true}] : []),
    ...claudeModeCommands,
    ...codexModeCommands,
    ...antigravityConfigCommands,
    ...effortCommands,
    ...sideQuestionSlashCommands,
    ...nativeSlashCommands,
  ];

  return <>
    {g ? <div className="session-goal" data-status={g.status}>
      <Icon name="flag" size={16} />
      <div className="session-goal-main">
        <div className="session-goal-heading"><strong>{statusLabel[g.status]}</strong>{g.engine === 'crossnode' && <span>{tr('Crossnode 兼容','Crossnode compatibility')}</span>}<span>{g.engine === 'native' ? g.native_iterations : g.round_count} {tr("轮", " turns")}{g.max_rounds === null ? '' : ' / ' + g.max_rounds}</span></div>
        <details><summary title={g.objective}>{g.objective}</summary><div className="session-goal-detail"><p>{g.objective}</p>{g.summary && <p>{g.summary}</p>}</div></details>
        {g.reason && reasonLabel[g.reason] && <span className="session-goal-reason">{reasonLabel[g.reason]}</span>}
      </div>
      <div className="session-goal-actions">
        {g.status === 'active' ? <Button small icon="pause" variant="quiet" busy={action.busy === 'pause'} disabled={busy} onClick={() => updateGoal('pause')}>{tr("暂停", "Pause")}</Button> : null}
        {['paused', 'blocked'].includes(g.status) ? <Button small icon="play" variant="quiet" busy={action.busy === 'resume'} disabled={busy || active || blocked || g.reason === 'round_limit'} onClick={() => updateGoal('resume')}>{tr("继续", "Continue")}</Button> : null}
        {unfinished ? <Button small icon="stop" iconOnly variant="quiet" title={tr("停止这个目标", "Stop this goal")} busy={action.busy === 'stop'} disabled={busy} onClick={() => updateGoal('stop')}>{tr("停止目标", "Stop goal")}</Button> : null}
      </div>
    </div> : null}
    <ErrorNote error={goal.error} onRetry={goal.reload} />
    <ErrorNote error={action.error} onRetry={() => { goal.reload(); onChanged(); }} />
    {pending.map(intent => <Notice key={intent.requestId} tone="unknown" title={tr("会话操作尚未确认", "Conversation operation unconfirmed")} action={
      <Button small disabled={!!action.busy} onClick={() => void run('reconcile', async () => { await replayIntent(intent); action.clear(); })}>{tr("按原编号核对", "Check original request ID")}</Button>
    } />)}
    {children({ modeIndicator, busy, slashCommands, compact: ({ instructions, mode }) => compact(instructions, mode) })}
  </>;
}

export function CompactTurn({ turn, projectId }: { turn: Data<'conversations.messages'>[number]; projectId: string }) {
  useChatLocale();
  const active = ['accepted', 'preparing', 'running', 'cancelling'].includes(turn.status);
  const label = active ? (turn.status === 'cancelling' ? tr("正在停止压缩…", "Stopping compaction…") : tr("正在压缩上下文…", "Compacting context…"))
    : turn.status === 'succeeded' ? tr("上下文已压缩", "Context compacted")
      : turn.error?.code === 'SESSION_INTERRUPTED_RECOVERED' ? tr("压缩回执中断 · 原上下文已恢复", "Compaction receipt interrupted · Context restored")
      : turn.status === 'cancelled' ? tr("压缩已取消", "Compaction cancelled")
      : tr("压缩未完成", "Compaction incomplete");
  return <div className="session-compact-event" role="status" data-status={turn.status}>
    <span className="session-compact-label"><Icon name="records" size={14} />{label}</span>
    {turn.session && <a href={href({ project: projectId, view: 'sessions', item: turn.session.id })}>{tr("执行记录", "Execution records")}</a>}
    {turn.error && <span className="session-compact-error">{turn.error.message}</span>}
  </div>;
}
