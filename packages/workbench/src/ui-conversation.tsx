import { t as tr, useLocale as useChatLocale } from './lib-i18n.ts';
import { useNow, useResource } from './lib-hooks.ts';
import { useToolbarFit } from './lib-toolbar-fit.ts';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import {useTerminalSelectionDraft,type TerminalSelectionTarget} from './lib-terminal-selection.ts';
import {useBrowserElementDraft} from './lib-browser-element-draft.ts';
import { createPortal } from "react-dom";
import { ApiError, newId, read, toApiError, type Params } from "./lib-api.ts";
import {
  responseTiming,
  responseTimingIsLive,
  type ConversationResponseTiming,
} from "./lib-conversation-timing.ts";
import { providerLabel } from "./lib-labels.ts";
import { worktreeAvailability } from "./sessions/WorktreeControl.tsx";
import type { Profile } from "./lib-types.ts";
import { Avatar } from "./ui-avatar.tsx";
import { Icon } from "./ui-icons.tsx";
import { ProviderMark } from "./ui-provider-mark.tsx";
import { Markdown } from "./ui-markdown.tsx";
import { useStreamText } from "./lib-stream-text.ts";
import type { AssistantOutput } from "../../contracts/src/assistant-output.ts";
import { AssistantOutputBody } from "./ui-assistant-output.tsx";
import { ReplyImageContext, type ReplyImageContextValue } from "./ui-reply-image.tsx";
import { ClaudeLiveSpinner } from "./ui-claude-spinner.tsx";
import { AntigravityLiveSpinner } from "./ui-antigravity-spinner.tsx";
import { CodexLiveSpinner, DshLiveSpinner, GrokLiveSpinner, MinimaxLiveSpinner } from "./ui-provider-spinner.tsx";
import { englishPendingLabel, type SpinnerActivityLike } from "./lib-agent-activity.ts";
import './styles-conversation-motion.css';
import { SmoothHeight } from './ui-smooth-height.tsx';
import {
  alternateDeliveryMode,
  createComposerKeys,
  scheduleTextareaScrollToCaretEnd,
  shouldEditLastQueued,
  type ComposerDeliveryMode,
} from "./lib-composer-keys.ts";
import {
  analyzeComposerSlash,
  buildStagedSlashSegments,
  buildStagedSlashText,
  formatNativeSlashPayload,
  hasLeadingSlash,
  slashCommandAcceptsArgs,
  slashCommandSupportsChip,
  slashMatchesCommand,
  type SentSlashCommandInfo,
} from "./lib-composer-slash.ts";
import { useCallMention, type CallMainSegmentApi, type CallMentionSource } from './ui-call-mention.tsx';
import { CallSeatMenu } from './ui-call-seat-menu.tsx';
import { PendingAttachments, useChatAttachments } from './ui-chat-attachments.tsx';
import type { ChatAttachment } from './lib-chat-attachments.ts';
import {
  clearComposerDoc,
  composerQuoteDraftKey,
  composerSegmentsAtoms,
  composerSegmentsEqual,
  composerSegmentsHasContent,
  composerSegmentsLength,
  composerSegmentsMentions,
  composerSegmentsModelText,
  composerSegmentsPlainText,
  composerSegmentsQuotes,
  formatComposerSegments,
  formatQuotedMessage,
  hasComposerDoc,
  insertQuoteIntoSegments,
  insertSegmentsAtRange,
  mentionQuoteItem,
  sliceComposerSegments,
  normalizeComposerSegments,
  normalizeQuoteText,
  parseComposerDoc,
  readComposerDoc,
  segmentsFromTextOrMarkdown,
  serializeComposerDoc,
  writeComposerDoc,
  type ComposerMention,
  type ComposerQuoteItem,
  type ComposerSegment,
  type ComposerSelectionRange,
  type SelectionQuoteCapture,
} from './lib-quote.ts';
import {
  ComposerQuoteTokens,
  InlineQuoteInput,
  UserQuotedMessage,
  type InlineQuoteInputHandle,
} from './ui-quote-composer.tsx';
import type { SentMentionInfo } from './lib-swarm-core.ts';
import { Tip } from './ui-tip.tsx';
import { toast, useEventCallback } from './lib-store.ts';
import { attachmentLimitsForProvider, type AttachmentLimits } from './lib-chat-attachments.ts';
import { acceptsAttachmentDrag, hasFileTransfer, readAttachmentTransfer } from './lib-attachment-drop.ts';
import { appendDirectoryRefs, resolveDroppedDirectoryPaths } from './lib-directory-refs.ts';
import { useMenu } from './ui-file-refs.tsx';
import { readChatDraft, writeChatDraft } from './lib-chat-storage.ts';
import { useStartupComposer } from './lib-startup.ts';
import {
  readRecentConversationChoices,
  recordRecentAgentChoice,
  sortByRecentSelection,
} from './lib-recent-conversation-choices.ts';
import { useNativeControls } from './ui-native-controls.tsx';
import { selectedNativePermission, type NativeControlCapabilities } from './lib-native-controls.ts';
import './styles-conversation-lifecycle.css';
import {
  Button,
  Dialog,
  ErrorNote,
  Loading,
  Notice,
  useAction,
} from "./ui-kit.tsx";

export type ConversationChoice = {
  id: string;
  agent_profile_id: string;
  expected_profile_revision: number;
  runtime_options?: Params<"sessions.options.set">["options"];
  settings?: Params<"conversations.create">["settings"];
  work_location?: Params<"conversations.create">["work_location"];
};

type WorkLocationChoice = "primary" | "new_worktree";

/**
 * The create request for one Agent profile, shared by the New conversation dialog and other
 * entry points (e.g. the member card) so every new chat starts with the same native defaults.
 * Pass `controls` when already loaded; `workLocation` only applies inside a project.
 */
export async function conversationChoiceFor(
  latest: Profile,
  options: { id: string; workLocation?: WorkLocationChoice; controls?: NativeControlCapabilities },
): Promise<ConversationChoice> {
  // Keep the provider's native default when creating; otherwise the backend
  // receives no native controls and silently falls back to the generic `ask` policy.
  const capabilities: NativeControlCapabilities | undefined =
    options.controls ?? (await read('agent_profiles.controls', {agent_profile_id: latest.id}).catch(() => undefined));
  const defaultNative = capabilities
    ? selectedNativePermission(capabilities, capabilities.default_controls)
    : undefined;
  let runtimeOptions: Params<"sessions.options.set">["options"] | undefined;
  // DSH's native default includes its provider route. Sending only nulls
  // would clear the model but keep the connection's original route, which
  // can disagree with the Agent's current native default.
  if (latest.provider === 'dsh') {
    const {id: _id, name: _name, revision: _revision, created_at: _created,
      updated_at: _updated, archived_at: _archived, ...catalogProfile} = latest;
    const catalog = await read('agent_profiles.models', {profile:catalogProfile, refresh:true});
    if (catalog.current_model) runtimeOptions = {
      model: catalog.current_model,
      model_provider: catalog.current_model_provider ?? null,
      reasoning_effort: catalog.current_reasoning_effort || null,
    };
  }
  return {
    id: options.id,
    agent_profile_id: latest.id,
    expected_profile_revision: latest.revision,
    settings: {
      ...(defaultNative ? {native_controls: defaultNative.controls} : {}),
      authorization: {
        permission_mode: defaultNative?.legacy_mode ?? 'ask',
        full_access_confirmed: defaultNative?.legacy_mode === "full_access",
        modes: defaultNative?.legacy_mode === "read_only" ? ["read"] : ["read", "edit", "execute"],
        command_profiles: [], browser_ids: [], artifact_ids: [], visual_origins: [], approval_tools: [], ttl_seconds: 3600,
      },
      disabled_extension_ids: [], timeout_ms: null, idle_warning_ms: 900000,
    },
    ...(runtimeOptions ? {runtime_options: runtimeOptions} : {}),
    ...(options.workLocation === "new_worktree" ? {work_location: {kind: "new_worktree" as const}} : {}),
  };
}

/** Creating a conversation does not start the Agent until the first message. */
export function NewConversationDialog({
  profiles,
  profilesError,
  onRetry,
  projectId,
  allowScratch = false,
  onClose,
  onCreate,
}: {
  profiles: Profile[] | undefined;
  profilesError?: ApiError;
  onRetry?: () => void;
  /** Enables the work-location choice (current directory or a new Git worktree). */
  projectId?: string;
  executionNode?: string;
  /** Offers "no folder": the parent then creates the conversation in the shared scratch workspace. */
  allowScratch?: boolean;
  onClose: () => void;
  onCreate: (choice: ConversationChoice, options?: { scratch?: boolean }) => Promise<void>;
}) {
  useChatLocale();
  const [selected, setSelected] = useState("");
  const [id] = useState(() => newId("chat"));
  const action = useAction();
  // Snapshot recency on dialog mount so browsing/selecting options never makes rows jump.
  const [recentChoices] = useState(() => readRecentConversationChoices());
  const active = useMemo(() => {
    const items = profiles?.filter((profile) => !profile.archived_at);
    return items ? sortByRecentSelection(items, (item) => item.id, recentChoices.agents) : undefined;
  }, [profiles, recentChoices.agents]);
  const hasRemoteProfiles = !!active?.some((item) => item.node_id && item.node_id !== "local");
  const nodes = useResource(hasRemoteProfiles ? "new-conversation-nodes" : null, (signal) =>
    read("nodes.list", {}, signal),
  );
  const worktreePolicy = useResource(projectId ? "worktree-policy:" + projectId : null, (signal) =>
    read("workspaces.policy.get", { project_id: projectId! }, signal),
  );
  const gitSummary = useResource(projectId ? "git-summary:" + projectId : null, (signal) =>
    read("git.summary", { project_id: projectId!, refresh: false }, signal),
  );
  const wtAvailability = worktreeAvailability(gitSummary.data);
  const [pickedLocation, setPickedLocation] = useState<WorkLocationChoice>();
  const [scratch, setScratch] = useState(false);
  const workLocation: WorkLocationChoice =
    !scratch && wtAvailability.available
      ? (pickedLocation ?? worktreePolicy.data?.default_work_location ?? "primary")
      : "primary";
  const listedProfile = active?.find((item) => item.id === selected) ?? active?.[0];
  const [freshProfile, setFreshProfile] = useState<Profile>();
  const [profileReadError, setProfileReadError] = useState<ApiError>();
  const profile = listedProfile && freshProfile?.id === listedProfile.id && freshProfile &&
    freshProfile.revision >= listedProfile.revision ? freshProfile : listedProfile;
  // The parent list can outlive many profile edits. Opening this dialog reads the
  // current connection, while each submission below also closes the fetch/create race.
  const listedProfileId = listedProfile?.id;
  const listedProfileRevision = listedProfile?.revision;
  useEffect(() => {
    void listedProfileRevision;
    if (!listedProfileId) return;
    const controller = new AbortController();
    void read('agent_profiles.get', {id:listedProfileId}, controller.signal).then(
      latest => {
        if (controller.signal.aborted) return;
        setFreshProfile(current => current?.id === latest.id && current.revision > latest.revision ? current : latest);
        setProfileReadError(undefined);
      },
      error => { if (!controller.signal.aborted) setProfileReadError(toApiError(error)); },
    );
    return () => controller.abort();
  }, [listedProfileId, listedProfileRevision]);
  const refreshProfile = async (profileId: string) => {
    const latest = await read('agent_profiles.get', {id:profileId});
    setFreshProfile(current => current?.id === latest.id && current.revision > latest.revision ? current : latest);
    setProfileReadError(undefined);
    onRetry?.();
    if (latest.archived_at)
      throw new ApiError('AGENT_PROFILE_ARCHIVED', tr('此 Agent 已归档，请选择其他 Agent。', 'This Agent is archived. Choose another Agent.'), null, false);
    return latest;
  };
  const nativeControls = useNativeControls(profile);
  const nodeMeta = (item: Profile) => {
    const node = item.node_id === "local" ? null : nodes.data?.find((entry) => entry.id === item.node_id);
    const online = item.node_id === "local" || !node || !!node.connected;
    const label =
      item.node_id === "local"
        ? tr("本机", "This computer")
        : (node?.name ?? item.node_id) + (node && !node.connected ? tr(" · 未连接", " · Disconnected") : "");
    return { label, online };
  };
  const moveRadio = (event: ReactKeyboardEvent<HTMLButtonElement>, ids: string[], currentIndex: number, onPick: (id: string) => void) => {
    const nextIndex =
      event.key === "ArrowDown" || event.key === "ArrowRight"
        ? (currentIndex + 1) % ids.length
        : event.key === "ArrowUp" || event.key === "ArrowLeft"
          ? (currentIndex - 1 + ids.length) % ids.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? ids.length - 1
              : -1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const nextId = ids[nextIndex];
    if (!nextId) return;
    onPick(nextId);
    const group = event.currentTarget.closest('[role="radiogroup"]');
    const target = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIndex];
    target?.focus();
  };
  const create = (override?: { profileId?: string }) => {
    if (action.busy || action.error?.uncertain) return;
    const targetProfile = override?.profileId
      ? (freshProfile?.id === override.profileId ? freshProfile : active?.find((item) => item.id === override.profileId))
      : profile;
    if (!targetProfile || targetProfile.archived_at) return;
    void action.run("create", async () => {
      const resolvedLocation: WorkLocationChoice = scratch || !wtAvailability.available
        ? "primary"
        : (pickedLocation ??
            worktreePolicy.data?.default_work_location ??
            (projectId
              ? ((await read("workspaces.policy.get", { project_id: projectId }).catch(() => undefined))
                  ?.default_work_location ?? "primary")
              : "primary"));
      const choice = (latest: Profile) => conversationChoiceFor(latest, {
        id,
        controls: nativeControls.data && profile?.id === latest.id ? nativeControls.data : undefined,
        ...(projectId && !scratch ? {workLocation: resolvedLocation} : {}),
      });
      const where = scratch ? { scratch: true } : undefined;
      let latest = await refreshProfile(targetProfile.id);
      try {
        await onCreate(await choice(latest), where);
        recordRecentAgentChoice(latest.id);
      } catch (error) {
        const failure = toApiError(error);
        // Retry only a confirmed agent-profile revision conflict. A lost
        // response, worktree conflict, or unknown outcome stays surfaced.
        if (failure.code !== 'VERSION_CONFLICT' || failure.uncertain) throw error;
        const refreshed = await refreshProfile(targetProfile.id);
        if (refreshed.revision === latest.revision) throw error;
        latest = refreshed;
        await onCreate(await choice(latest), where);
        recordRecentAgentChoice(latest.id);
      }
    });
  };
  const agentIds = (active ?? []).map((item) => item.id);
  return (
    <Dialog
      open
      layout="fixed"
      height="sm"
      className="new-conversation-dialog"
      title={tr("新建会话", "New conversation")}
      onClose={() => !action.busy && onClose()}
      onSubmit={() => create()}
      footer={
        <>
          {allowScratch && active?.length ? (
            <label
              className="nc-worktree-footer nc-scratch-footer"
              data-disabled="0"
              title={tr(
                "不关联项目文件夹：会话建在「No folder」里，对应你用户目录下的 Crossnode/No folder 文件夹",
                "No project folder: the conversation goes to No folder, the Crossnode/No folder folder in your home directory",
              )}
            >
              <input
                type="checkbox"
                checked={scratch}
                disabled={!!action.busy}
                onChange={(event) => setScratch(event.target.checked)}
              />
              <span>{tr("不选文件夹", "No folder")}</span>
            </label>
          ) : null}
          {projectId && !scratch && active?.length ? (
            <label
              className="nc-worktree-footer"
              data-work-location={workLocation}
              data-disabled={!wtAvailability.available ? "1" : "0"}
              title={
                wtAvailability.reason ??
                tr(
                  "在独立 Git 工作树中开始，创建会话后也可在输入框左下角切换",
                  "Start in an isolated Git worktree (can also be toggled in the composer before sending)",
                )
              }
            >
              <input
                type="checkbox"
                checked={workLocation === "new_worktree"}
                disabled={!!action.busy || !wtAvailability.available}
                onChange={(event) =>
                  setPickedLocation(event.target.checked ? "new_worktree" : "primary")
                }
              />
              <span>{tr("独立工作树", "New worktree")}</span>
            </label>
          ) : null}
          <Button variant="quiet" disabled={!!action.busy} onClick={onClose}>
            {tr("取消", "Cancel")}</Button>
          <Button
            type="submit"
            variant="primary"
            icon="plus"
            disabled={!profile || !!profile.archived_at || !!action.error?.uncertain}
            busy={!!action.busy}
          >
            {tr("创建会话", "Create conversation")}</Button>
        </>
      }
    >
      <ErrorNote error={action.error} />
      <ErrorNote error={profilesError} onRetry={onRetry} />
      <ErrorNote error={profileReadError} onRetry={() => {
        if (profile) void refreshProfile(profile.id).catch(error => setProfileReadError(toApiError(error)));
      }} />
      {!profiles ? (
        <Loading label={tr("读取 Agent", "Loading agents")} />
      ) : !active?.length ? (
        <Notice tone="wait">{tr("还没有 Agent 档案，请先到「成员档案」登记。", "No agent profiles yet. Register one in Agent profiles first.")}</Notice>
      ) : (
        <div className="nc-list" role="radiogroup" aria-label="Agent">
          {active.map((item, index) => {
            const checked = profile?.id === item.id;
            const providerText = providerLabel[item.provider] ?? item.provider;
            const node = nodeMeta(item);
            return (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={checked}
                tabIndex={checked ? 0 : -1}
                disabled={!!action.busy}
                className="nc-option"
                onClick={() => setSelected(item.id)}
                onDoubleClick={() => {
                  setSelected(item.id);
                  create({ profileId: item.id });
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") { event.preventDefault(); create({ profileId: item.id }); return; }
                  moveRadio(event, agentIds, index, setSelected);
                }}
              >
                <span className="nc-avatar" aria-hidden="true">
                  <Avatar seedId={item.id} provider={item.provider} state={node.online ? "standby" : "disconnected"} size={38} framing="portrait" label={item.name} />
                </span>
                <span className="nc-copy">
                  <span className="nc-title">{item.name}</span>
                  <span className="nc-meta">
                    <span className="nc-provider">
                      <ProviderMark provider={item.provider} size={13} />
                      <span>{providerText}</span>
                    </span>
                    <span className="nc-dot-sep" aria-hidden="true">·</span>
                    <span className="nc-node" data-online={node.online ? "true" : "false"}>
                      <span className="nc-node-dot" aria-hidden="true" />
                      <span>{node.label}</span>
                    </span>
                  </span>
                </span>
                <span className="nc-check" aria-hidden="true"><Icon name="check" size={12} /></span>
              </button>
            );
          })}
        </div>
      )}
    </Dialog>
  );
}

export function ConversationTitle({
  title,
  onRename,
}: {
  title: string;
  onRename?: (title: string) => Promise<void>;
}) {
  useChatLocale();
  if (!onRename) return <h2 className="h2 wrap grow" style={{ minWidth: 0 }}>{title}</h2>;
  return <EditableConversationTitle title={title} onRename={onRename} />;
}

function EditableConversationTitle({
  title,
  onRename,
}: {
  title: string;
  onRename: (title: string) => Promise<void>;
}) {
  useChatLocale();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const saving = useRef(false);
  const cancelBlur = useRef(false);
  useEffect(() => {
    if (!editing) setDraft(title);
  }, [title, editing]);
  useLayoutEffect(() => {
    if (!editing) return;
    field.current?.focus();
    field.current?.select();
  }, [editing]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);
  const save = async () => {
    if (busy || saving.current) return;
    const next = draft.trim();
    if (!next || next === title) {
      setDraft(title);
      setEditing(false);
      setOpen(false);
      setError("");
      return;
    }
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      await onRename(next);
      setEditing(false);
      setOpen(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("重命名失败", "Rename failed"));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(title);
    } catch {
      // Clipboard access is a convenience, not a reason to block editing.
    } finally {
      setOpen(false);
    }
  };
  return (
    <div className="conversation-title" ref={root}>
      {editing ? (
        <input
          ref={field}
          className="conversation-title-input"
          value={draft}
          maxLength={200}
          disabled={busy}
          aria-label={tr("会话标题", "Conversation title")}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            if (cancelBlur.current) {
              cancelBlur.current = false;
              return;
            }
            void save();
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "Enter") {
              event.preventDefault();
              void save();
            } else if (event.key === "Escape") {
              event.preventDefault();
              cancelBlur.current = true;
              setDraft(title);
              setEditing(false);
              setError("");
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="conversation-title-button"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          onDoubleClick={() => {
            setOpen(false);
            setEditing(true);
          }}
        >
          <span className="h2 conversation-title-text" key={title}>{title}</span>
          <Icon name="chev" size={12} className="conversation-title-chev" />
        </button>
      )}
      {open && !editing ? (
        <div className="conversation-title-menu" role="menu">
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              setEditing(true);
            }}
          >
            <Icon name="rename" size={16} />
            {tr("重命名", "Rename")}
          </button>
          <button type="button" role="menuitem" onClick={() => void copy()}>
            <Icon name="copy" size={16} />
            {tr("复制标题", "Copy title")}
          </button>
        </div>
      ) : null}
      {error ? <span className="conversation-title-error" role="alert">{error}</span> : null}
    </div>
  );
}

export function ReplyTiming({ timing }: { timing: ConversationResponseTiming }) {
  useChatLocale();
  const live = responseTimingIsLive(timing);
  const now = useNow(1000, live);
  const { label, title } = responseTiming(timing, now);
  return (
    <span
      className="msg-time mono"
      role="timer"
      aria-live="off"
      title={title}
      style={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}
    >
      {label}
    </span>
  );
}

export function CopyAction({ text }: { text: string }) {
  useChatLocale();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    setCopied(false);
  }, [text]);
  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
  }, []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toast(tr("复制失败，请重试", "Copy failed. Try again."), "bad");
    }
  };
  return (
    <>
      <Tip label={tr("复制", "Copy")}>
        <button type="button" className="msg-action" aria-label={tr("复制", "Copy")} onClick={() => void copy()}>
          <Icon name={copied ? "check" : "copy"} size={16} />
        </button>
      </Tip>
      <span className="sr" role="status" aria-live="polite">{copied ? tr("已复制", "Copied") : ""}</span>
    </>
  );
}

/** Owner's explicit thumbs-up on a finished reply. Never set from model text or turn status. */
export interface ReplyFeedbackControl {
  rated: boolean;
  busy: boolean;
  onToggle: () => void;
}

export function ReplyFeedbackAction({ feedback }: { feedback: ReplyFeedbackControl }) {
  useChatLocale();
  const label = feedback.rated ? tr("取消好评", "Remove thumbs up") : tr("这轮不错", "Good reply");
  return (
    <Tip label={label}>
      <button
        type="button"
        className="msg-action msg-feedback"
        aria-label={label}
        aria-pressed={feedback.rated}
        data-rated={feedback.rated ? '1' : undefined}
        disabled={feedback.busy}
        onClick={feedback.onToggle}
      >
        <Icon name="thumbUp" size={16} fill={feedback.rated ? 'currentColor' : 'none'} fillOpacity={feedback.rated ? 0.2 : undefined} />
      </button>
    </Tip>
  );
}

export function AssistantActions({
  text,
  timing,
  recordsHref,
  onBranch,
  branchDisabled = false,
  branchBusy = false,
  branchHint,
  feedback,
  leading,
  trailing,
}: {
  text: string;
  timing?: ConversationResponseTiming;
  recordsHref?: string;
  onBranch?: () => void;
  branchDisabled?: boolean;
  branchBusy?: boolean;
  branchHint?: string;
  feedback?: ReplyFeedbackControl;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  useChatLocale();
  return (
    <div className="msg-actions">
      {leading}
      <CopyAction text={text} />
      {feedback ? <ReplyFeedbackAction feedback={feedback} /> : null}
      {onBranch ? (
        <Tip
          label={branchBusy ? tr("正在创建分支…", "Creating branch…") : tr("从这里分支", "Branch from here")}
          description={
            branchDisabled
              ? branchHint
              : tr("以此处为起点新建会话，当前会话保持不变。文件不会回退。", "Create a new conversation from here; this one stays unchanged. Files are not reverted.")
          }
        >
          <button
            type="button"
            className={branchBusy ? "msg-action is-busy" : "msg-action"}
            aria-label={branchBusy ? tr("正在创建分支…", "Creating branch…") : tr("从这里分支", "Branch from here")}
            aria-busy={branchBusy || undefined}
            disabled={branchDisabled}
            onClick={onBranch}
          >
            <Icon name="branch" size={16} />
          </button>
        </Tip>
      ) : null}
      {recordsHref ? (
        <Tip label={tr("执行记录", "Execution records")}>
          <a className="msg-action" href={recordsHref} aria-label={tr("执行记录", "Execution records")}>
            <Icon name="records" size={16} />
          </a>
        </Tip>
      ) : null}
      {timing ? <ReplyTiming timing={timing} /> : null}
      {trailing}
    </div>
  );
}

const ReplyMarkdown = memo(Markdown);

const approximateLines = (text: string) =>
  text.split('\n').reduce((count, line) => count + Math.max(1, Math.ceil(line.length / 90)), 0);

function ReplyBody({ text, streaming }: { text: string; streaming: boolean }) {
  useChatLocale();
  const displayed = useStreamText(text, streaming);
  const [expanded, setExpanded] = useState(false);
  const lines = approximateLines(text);
  const long = !streaming && lines > 30;
  useEffect(() => {
    setExpanded(false);
  }, [text]);
  return (
    <div className="msg-body-wrap">
      <SmoothHeight enabled={long}>
        <div className={'msg-body' + (long && !expanded ? ' is-clipped' : '')}>
          <ReplyMarkdown text={displayed} streaming={streaming} />
        </div>
      </SmoothHeight>
      {long ? (
        <button type="button" className="msg-expand" onClick={() => setExpanded((value) => !value)}>
          {expanded ? tr('收起', 'Collapse') : tr('展开全部 · 共 ', 'Show all · ') + lines + tr(' 行', ' lines')}
        </button>
      ) : null}
    </div>
  );
}

/** User turns stay plain text (what was typed); agent replies render as Markdown. */
export function ChatMessage({
  role,
  text,
  assistantOutput,
  imageScopeKey,
  textInTimeline,
  agentName,
  seedId,
  provider,
  at,
  timing,
  meta,
  before,
  pending,
  pendingLabel = "Responding",
  pendingStartedAt,
  pendingActivity,
  streaming,
  actions,
  footer,
  footerPersistent,
  hideHeader,
  attachments,
  slashCommands,
  mentions,
  children,
}: {
  role: "user" | "assistant";
  text: string;
  /** Optional structured projection; absent on older backends and historical replies. */
  assistantOutput?: AssistantOutput;
  /** Per-turn/message scope key isolating live `files.preview` image cache entries. */
  imageScopeKey?: string;
  textInTimeline?: boolean;
  agentName: string;
  /** Avatar seed; the Agent profile id, so the colour matches the list and header. */
  seedId?: string;
  provider?: string;
  at?: string;
  /** Response time comes from persisted turn lifecycle, including after a refresh. */
  timing?: ConversationResponseTiming;
  /** Right side of the reply header: status, links. */
  meta?: ReactNode;
  /** Shown between the header and the reply body (execution steps). */
  before?: ReactNode;
  /** The reply has not produced text yet. */
  pending?: boolean;
  pendingLabel?: string;
  pendingStartedAt?: string | null;
  pendingActivity?: SpinnerActivityLike | null;
  /** The reply is still streaming (an open code fence is still being written). */
  streaming?: boolean;
  /** User-message actions beside its timestamp, independent of the composer. */
  actions?: ReactNode;
  /** Assistant actions below the reply; the solo transcript keeps its header hidden. */
  footer?: ReactNode;
  footerPersistent?: boolean;
  hideHeader?: boolean;
  /** User messages: thumbnails/files shown above the typed text, inside the bubble. */
  attachments?: ReactNode;
  /** Optional slash command catalog used to render leading `/...` commands as controls. */
  slashCommands?: readonly SentSlashCommandInfo[];
  /** Optional authorized Swarm `@Agent` mentions to render as inline capsules inside user bubbles. */
  mentions?: readonly SentMentionInfo[];
  children?: ReactNode;
}) {
  useChatLocale();
  const [userExpanded, setUserExpanded] = useState(false);
  const userLines = approximateLines(text);
  const userLong = role === 'user' && userLines > 12;
  useEffect(() => {
    setUserExpanded(false);
  }, [text]);
  const legacyImageContext = useMemo<ReplyImageContextValue | null>(
    () => (imageScopeKey ? { scopeKey: imageScopeKey, snapshots: assistantOutput?.reply_images } : null),
    [imageScopeKey, assistantOutput?.reply_images],
  );
  if (role === "user")
    return (
      <article className="msg-user" data-provider={provider || undefined} aria-label={tr("你的消息", "Your message")}>
        <SmoothHeight enabled={userLong}>
          <div className={'msg-user-bubble' + (userLong && !userExpanded ? ' is-clipped' : '')}>
            {attachments}
            <UserQuotedMessage text={text} provider={provider} slashCommands={slashCommands} mentions={mentions} />
            {children}
          </div>
        </SmoothHeight>
        {userLong ? (
          <button type="button" className="msg-expand msg-user-expand" onClick={() => setUserExpanded((value) => !value)}>
            {userExpanded ? tr('收起', 'Collapse') : tr('展开', 'Show more')}
          </button>
        ) : null}
        {actions ? <div className="msg-user-meta">
          {at ? <time className="msg-time">{at}</time> : null}{actions}
        </div> : at ? <time className="msg-time">{at}</time> : null}
      </article>
    );
  return (
    <article className="msg-agent" aria-label={agentName + tr(" 的回复", "'s reply")} data-last={footerPersistent ? '1' : undefined}>
      {hideHeader ? null : (
        <header className="msg-agent-head">
          <Avatar
            seedId={seedId ?? agentName}
            provider={provider}
            state={streaming ? "working" : "standby"}
            size={33}
            label={agentName}
          />
          <b className="grow">{agentName}</b>
          {timing ? <ReplyTiming timing={timing} /> : null}
          {meta}
        </header>
      )}
      {before}
      {assistantOutput?.version === 1 ? (
        <AssistantOutputBody output={assistantOutput} streaming={!!streaming} pending={pending}
          pendingLabel={pendingLabel} pendingStartedAt={pendingStartedAt} pendingActivity={pendingActivity}
          textInTimeline={textInTimeline} provider={provider} pendingSeed={seedId ?? agentName}
          imageScopeKey={imageScopeKey} />
      ) : text ? (
        legacyImageContext ? (
          <ReplyImageContext.Provider value={legacyImageContext}>
            <ReplyBody text={text} streaming={!!streaming} />
          </ReplyImageContext.Provider>
        ) : (
          <ReplyBody text={text} streaming={!!streaming} />
        )
      ) : pending ? (
        provider === 'claude' ? (
          <ClaudeLiveSpinner seed={seedId ?? agentName} startedAt={pendingStartedAt} activity={pendingActivity} />
        ) : provider === 'antigravity' ? (
          <AntigravityLiveSpinner seed={seedId ?? agentName} startedAt={pendingStartedAt} activity={pendingActivity} />
        ) : provider === 'codex' ? (
          <CodexLiveSpinner seed={seedId ?? agentName} startedAt={pendingStartedAt} activity={pendingActivity} />
        ) : provider === 'dsh' ? (
          <DshLiveSpinner seed={seedId ?? agentName} startedAt={pendingStartedAt} activity={pendingActivity} />
        ) : provider === 'minimax' ? (
          <MinimaxLiveSpinner seed={seedId ?? agentName} startedAt={pendingStartedAt} activity={pendingActivity} />
        ) : provider === 'grok' ? (
          <GrokLiveSpinner seed={seedId ?? agentName} startedAt={pendingStartedAt} activity={pendingActivity} />
        ) : (
          <p className="msg-pending">
            {englishPendingLabel(pendingActivity ?? { label: pendingLabel })}
            <span className="dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          </p>
        )
      ) : null}
      {children}
      {footer ? <footer className="msg-agent-actions">{footer}</footer> : null}
    </article>
  );
}

/**
 * The composer is one box: the message field, then a toolbar. `toolbarStart` / `toolbarEnd`
 * hold the per-conversation controls; the round button sends, or stops the running reply.
 */
export type SlashCommand = {
  name: string;
  aliases?: string[];
  description: string;
  argumentHint?: string;
  disabled?: boolean;
  acceptsArgument?: boolean;
  requiresArgument?: boolean;
  /** When selected from the open popup without args, insert a `/cmd ` chip first so the user can either type args or press Enter to run bare. */
  stageArgument?: boolean;
  preserveArgument?: boolean;
  acceptsAttachments?: boolean;
  nativeInput?: boolean | ((argument: string) => boolean);
  nativeAttachments?: boolean;
  /**
   * While this command's chip is active, "@" opens this picker and the pick replaces the typed
   * "@query" with an inline `@Agent` token right where the caret is (an atomic capsule in the
   * rich editor, `@Name` text in the plain one). It is sent as `@Name`.
   */
  inlineMention?: Pick<CallMentionSource, 'candidates' | 'title' | 'describe'>;
  run: (
    argument: string,
    attachmentIds?: string[],
    mentions?: ComposerMention[],
  ) => void | boolean | Promise<void | boolean>;
};

const textDrafts = new Map<string, string>();
const textDraftListeners = new Map<string, Set<(value: string, persist?: boolean) => void>>();
const deferredEmptyDocs = new Set<string>();
function readTextDraft(key: string | null) {
  if (!key) return '';
  if (textDrafts.has(key)) return textDrafts.get(key)!;
  return readChatDraft(key) ?? '';
}
function writeTextDraft(key: string | null, value: string, persist = true) {
  if (!key) return;
  if (value || !persist) textDrafts.set(key, value); else textDrafts.delete(key);
  if (persist) writeChatDraft(key, value || null);
  for (const listener of textDraftListeners.get(key) ?? []) listener(value, persist);
}
/** Sets a composer's text draft before it mounts, e.g. loading a message to edit and resend. */
export function seedComposerDraft(projectId: string, draftKey: string, value: string) {
  const encodedSuffix = encodeURIComponent(projectId) + '.' + encodeURIComponent(draftKey);
  clearComposerDoc(composerQuoteDraftKey(projectId, draftKey));
  deferredEmptyDocs.delete('crossnode.chat-doc.v1.' + encodedSuffix);
  writeChatDraft('crossnode.chat-doc.v1.' + encodedSuffix, null);
  writeTextDraft('crossnode.chat-text.v1.' + encodedSuffix, value);
}
/** How a follow-up message sent while a reply is still running is delivered. */
export type DeliveryMode = ComposerDeliveryMode;

/** The composer's current text draft, e.g. to avoid overwriting what the owner is typing. */
export function readComposerDraft(projectId: string, draftKey: string) {
  return readTextDraft('crossnode.chat-text.v1.' + encodeURIComponent(projectId) + '.' + encodeURIComponent(draftKey));
}

export function ChatComposer({
  disabled,
  busy,
  placeholder = tr("输入消息，或输入 / 查看命令", "Message, or type / for commands"),
  onSend,
  toolbarStart,
  toolbarEnd,
  active,
  allowWhileActive = false,
  activeSendBehavior = 'queue',
  onEditLastQueued,
  stopping,
  onStop,
  attachmentProjectId,
  directoryRefs,
  acknowledgedSubmission,
  slashCommands = [],
  modeIndicator,
  mascot,
  topBanner,
  attachmentLimits,
  terminalTarget,
  draftKey,
  aboveBox,
  externalCanSend,
  externalSendBlocked,
  submitTriggerRef,
  targets,
  onLeaveDown,
  mention,
  inlineMention,
  onActiveSlashChange,
  mainSegmentRef,
  onEditorActivity,
  startupTarget = false,
  provider,
  inlineQuoteKey,
  quoteInsertRequest,
  quotes = [],
  onRemoveQuote,
  onClearQuotes,
  quoteFocusNonce,
  isFocused = true,
  unfocusedHidden = false,
}: {
  onEditorActivity?: () => void;
  startupTarget?: boolean;
  /** Agent provider of this conversation; selects the command accent palette. */
  provider?: string;
  /** Whether this pane currently has focus in split-workspace mode. */
  isFocused?: boolean;
  /** Hide the full input chrome on unfocused split panes while keeping draft state alive. */
  unfocusedHidden?: boolean;
  /** Enables Antigravity-style inline rich quotes directly inside the composer text flow. */
  inlineQuoteKey?: string | null;
  /** Imperative request to insert a newly selected quote at the composer's current/saved caret. */
  quoteInsertRequest?: { id: string; capture: SelectionQuoteCapture } | null;
  /** Legacy standalone quoted excerpts (retained for backwards compatibility). */
  quotes?: readonly ComposerQuoteItem[];
  onRemoveQuote?: (id: string) => void;
  onClearQuotes?: () => void;
  quoteFocusNonce?: number;
  disabled?: boolean;
  busy?: boolean;
  placeholder?: string;
  onSend: (
    text: string,
    attachmentIds: string[],
    mentions?: ComposerMention[],
    sentAttachments?: ChatAttachment[],
    /** How a follow-up sent while a reply runs is delivered; omitted for a normal turn. */
    deliveryMode?: DeliveryMode,
    submittedAt?: number,
  ) => Promise<boolean>;
  attachmentProjectId?: string;
  /**
   * Folder references by path: 'local' when the execution node is this machine (a folder picked
   * or dropped here is reachable by the Agent), 'remote' when it is not. Omitted: not offered.
   */
  directoryRefs?: 'local' | 'remote';
  acknowledgedSubmission?: { id: string; text: string; attachmentIds: string[] } | null;
  slashCommands?: SlashCommand[];
  modeIndicator?: ReactNode;
  /** Decoration anchored to the box's top edge, outside its focus and drag behaviour. */
  mascot?: ReactNode;
  /** Compact Claude-Code-style status banner attached flush inside the composer's top edge. */
  topBanner?: ReactNode;
  attachmentLimits?: AttachmentLimits;
  terminalTarget?: TerminalSelectionTarget;
  /** Stable identity of the conversation which owns this draft. */
  draftKey?: string;
  toolbarStart?: ReactNode;
  toolbarEnd?: ReactNode;
  /** A reply is running: the send button becomes a stop button. */
  active?: boolean;
  /** The parent can persist messages sent while a reply is in progress. */
  allowWhileActive?: boolean;
  /** What plain Enter does while a reply runs; Alt+Enter alternates between queue and steer. */
  activeSendBehavior?: DeliveryMode;
  /** Empty composer + ArrowUp: pull the latest queued/paused interjection for inline editing. */
  onEditLastQueued?: () => void;
  stopping?: boolean;
  onStop?: () => void;
  aboveBox?: ReactNode;
  externalCanSend?: boolean;
  externalSendBlocked?: boolean;
  submitTriggerRef?: { current: (() => void) | null };
  /** Called-agent segments inside the box, below the main line. */
  targets?: ReactNode;
  /** ArrowDown/ArrowRight at the end of the main line; returns true once the parent moved focus into the first segment. */
  onLeaveDown?: () => boolean;
  /** "@" typed on the main line summons a collaborator at the caret. */
  mention?: CallMentionSource;
  /** "@" typed on the main line inserts an inline `@Agent` pill (e.g. active Swarm collaborator authorization). */
  inlineMention?: Pick<CallMentionSource, 'candidates' | 'title' | 'describe'>;
  /** Fires whenever a slash command chip becomes active (e.g. `'swarm'`) or clears (`null`). */
  onActiveSlashChange?: (commandName: string | null) => void;
  /** Exposes the main line to the segments below it, for merging and focus. */
  mainSegmentRef?: { current: CallMainSegmentApi | null };
}) {
  useChatLocale();
  const useRichQuotes = Boolean(inlineQuoteKey);
  const textStorageKey = attachmentProjectId && draftKey
    ? 'crossnode.chat-text.v1.' + encodeURIComponent(attachmentProjectId) + '.' + encodeURIComponent(draftKey)
    : null;
  const docStorageKey = attachmentProjectId && draftKey
    ? 'crossnode.chat-doc.v1.' + encodeURIComponent(attachmentProjectId) + '.' + encodeURIComponent(draftKey)
    : null;
  const mirrorTextOf = (doc: readonly ComposerSegment[]) =>
    composerSegmentsQuotes(doc).length > 0
      ? formatComposerSegments(doc)
      : composerSegmentsPlainText(doc);
  const [text, setText] = useState(() => readTextDraft(textStorageKey));
  const [segments, setSegments] = useState<ComposerSegment[]>(() => {
    if (!useRichQuotes) return [];
    if (hasComposerDoc(inlineQuoteKey ?? null)) return [...readComposerDoc(inlineQuoteKey ?? null)];
    const initial = readTextDraft(textStorageKey);
    const restored = docStorageKey && !deferredEmptyDocs.has(docStorageKey) ? parseComposerDoc(readChatDraft(docStorageKey)) : null;
    if (restored && (!initial || mirrorTextOf(restored) === initial)) {
      if (inlineQuoteKey) writeComposerDoc(inlineQuoteKey, restored);
      return restored;
    }
    return initial ? segmentsFromTextOrMarkdown(initial, () => newId('quote')) : [];
  });
  const textRef = useRef(text);
  const segmentsRef = useRef(segments);
  const mirroringDraftRef = useRef(false);
  const mounted = useRef(true);
  segmentsRef.current = segments;
  const effectiveText = useRichQuotes ? mirrorTextOf(segments) : text;
  textRef.current = effectiveText;

  const updateSegments = (
    next: ComposerSegment[] | ((current: ComposerSegment[]) => ComposerSegment[]),
    options?: { persist?: boolean },
  ) => {
    const persist = options?.persist ?? true;
    const resolved = normalizeComposerSegments(
      typeof next === 'function' ? next(segmentsRef.current) : next,
    );
    segmentsRef.current = resolved;
    if (mounted.current) setSegments(resolved);
    if (inlineQuoteKey) writeComposerDoc(inlineQuoteKey, resolved);
    if (docStorageKey) {
      if (persist) {
        deferredEmptyDocs.delete(docStorageKey);
        writeChatDraft(docStorageKey, serializeComposerDoc(resolved));
      } else if (!composerSegmentsHasContent(resolved)) {
        deferredEmptyDocs.add(docStorageKey);
      } else {
        deferredEmptyDocs.delete(docStorageKey);
      }
    }
    const mirrored = mirrorTextOf(resolved);
    textRef.current = mirrored;
    if (textStorageKey) {
      mirroringDraftRef.current = true;
      try {
        writeTextDraft(textStorageKey, mirrored, persist);
      } finally {
        mirroringDraftRef.current = false;
      }
    }
  };

  const updateText = (
    next: string | ((current: string) => string),
    options?: { persist?: boolean },
  ) => {
    const persist = options?.persist ?? true;
    if (useRichQuotes) {
      const currentValue = textRef.current;
      const value = typeof next === 'function' ? next(currentValue) : next;
      if (!value) {
        updateSegments([], { persist });
      } else if (
        currentValue &&
        value.startsWith(currentValue) &&
        composerSegmentsAtoms(segmentsRef.current).length > 0
      ) {
        const suffix = value.slice(currentValue.length);
        if (suffix) {
          updateSegments([...segmentsRef.current, { type: 'text', text: suffix }], { persist });
        }
      } else {
        updateSegments(segmentsFromTextOrMarkdown(value, () => newId('quote')), { persist });
      }
      return;
    }
    const current = textStorageKey ? readTextDraft(textStorageKey) : textRef.current;
    const value = typeof next === 'function' ? next(current) : next;
    textRef.current = value;
    if (textStorageKey) writeTextDraft(textStorageKey, value, persist);
    if (mounted.current && (!textStorageKey || !(textDraftListeners.get(textStorageKey)?.size))) setText(value);
  };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!textStorageKey) return;
    const listener = (value: string, persist = true) => {
      if (mirroringDraftRef.current) return;
      const previous = textRef.current;
      textRef.current = value;
      setText(value);
      if (useRichQuotes) {
        if (!value) {
          segmentsRef.current = [];
          setSegments([]);
          if (inlineQuoteKey) clearComposerDoc(inlineQuoteKey);
          if (docStorageKey) {
            if (persist) {
              deferredEmptyDocs.delete(docStorageKey);
              writeChatDraft(docStorageKey, null);
            } else {
              deferredEmptyDocs.add(docStorageKey);
            }
          }
        } else if (
          previous &&
          value.startsWith(previous) &&
          composerSegmentsAtoms(segmentsRef.current).length > 0
        ) {
          const suffix = value.slice(previous.length);
          if (suffix) {
            const appended = normalizeComposerSegments([
              ...segmentsRef.current,
              { type: 'text', text: suffix },
            ]);
            segmentsRef.current = appended;
            setSegments(appended);
            if (inlineQuoteKey) writeComposerDoc(inlineQuoteKey, appended);
            if (docStorageKey) {
              deferredEmptyDocs.delete(docStorageKey);
              if (persist) writeChatDraft(docStorageKey, serializeComposerDoc(appended));
            }
          }
        } else {
          const parsed = segmentsFromTextOrMarkdown(value, () => newId('quote'));
          segmentsRef.current = parsed;
          setSegments(parsed);
          if (inlineQuoteKey) writeComposerDoc(inlineQuoteKey, parsed);
          if (docStorageKey) {
            deferredEmptyDocs.delete(docStorageKey);
            if (persist) writeChatDraft(docStorageKey, serializeComposerDoc(parsed));
          }
        }
      }
    };
    const listeners = textDraftListeners.get(textStorageKey) ?? new Set();
    listeners.add(listener); textDraftListeners.set(textStorageKey, listeners);
    if (!useRichQuotes || !hasComposerDoc(inlineQuoteKey ?? null)) {
      listener(readTextDraft(textStorageKey));
    }
    return () => { listeners.delete(listener); if (!listeners.size) textDraftListeners.delete(textStorageKey); };
  }, [textStorageKey, docStorageKey, useRichQuotes, inlineQuoteKey]);
  const [submitting, setSubmitting] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const richInputRef = useRef<InlineQuoteInputHandle>(null);
  const activeInputRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    activeInputRef.current = useRichQuotes ? (richInputRef.current?.getElement() ?? null) : input.current;
  });
  const focusComposerInput = useEventCallback((caret?: number) => {
    if (useRichQuotes) {
      richInputRef.current?.focus(caret);
      return;
    }
    const element = input.current;
    if (!element) return;
    element.focus();
    const at = Math.min(caret ?? element.value.length, element.value.length);
    element.setSelectionRange(at, at);
  });
  const summon = useCallMention(mention, null);
  useTerminalSelectionDraft({projectId:attachmentProjectId,target:terminalTarget,draft:effectiveText,setDraft:updateText,input:activeInputRef,maximum:100000,label:tr('终端输出','Terminal output')});
  const composer = useRef<HTMLFormElement>(null);
  const inputRowRef = useRef<HTMLDivElement>(null);
  const slashChipRef = useRef<HTMLSpanElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  useToolbarFit(toolbar);
  const slashPanel = useRef<HTMLDivElement>(null);
  const slashTooltip = useRef<HTMLDivElement>(null);
  const slashItems = useRef(new Map<string, HTMLButtonElement>());
  const submittingRef = useRef(false);
  const keys = useRef(createComposerKeys(undefined, { altEnter: true, arrowUp: true }));
  const attachments = useChatAttachments(attachmentProjectId, attachmentLimits, draftKey);
  const attachMenu = useMenu();
  const folderRefsLocal = directoryRefs === 'local';
  const pickFolder = async () => {
    try {
      const selected = await read('system.select_file', { kind: 'directory' });
      if (selected?.path) attachments.addDirectories([selected.path]);
    } catch (failure) {
      const problem = toApiError(failure);
      if (problem.code !== 'CANCELLED') attachments.reportError(tr("无法打开文件夹选择框：", "Cannot open the folder picker: ") + problem.message);
    }
    focusComposerInput();
  };
  useBrowserElementDraft({
    projectId: attachmentProjectId,
    target: terminalTarget,
    draft: effectiveText,
    setDraft: updateText,
    input: activeInputRef,
    maximum: 100000,
    supportsAttachments: Boolean(attachmentProjectId),
    addAttachment: (artifact) => attachments.addReady(artifact, attachmentLimits),
  });
  useEffect(() => {
    if (!mainSegmentRef) return;
    mainSegmentRef.current = {
      getText: () => textRef.current,
      setText: (value) => updateText(value),
      focus: (caret) => requestAnimationFrame(() => focusComposerInput(caret)),
      attachmentDraftKey: draftKey ?? null,
      appendInlineMentions: (entries) => {
        if (!entries.length) return;
        if (useRichQuotes) {
          updateSegments((current) => {
            const next: ComposerSegment[] = [...current];
            const needsLeadingSpace = () => {
              const last = next[next.length - 1];
              if (!last) return false;
              if (last.type === 'quote') return true;
              return last.text.length > 0 && !/\s$/.test(last.text);
            };
            for (const entry of entries) {
              if (needsLeadingSpace()) {
                next.push({ type: 'text', text: ' ' });
              }
              const token = mentionQuoteItem(newId('mention'), {
                profileId: entry.profileId,
                provider: entry.provider,
                name: entry.name,
                ...(entry.model ? { model: entry.model } : {}),
                ...(entry.modelProvider ? { modelProvider: entry.modelProvider } : {}),
                ...(entry.effort ? { effort: entry.effort } : {}),
              });
              next.push({ type: 'quote', quote: token });
              const trailing = entry.text.trimStart();
              next.push({ type: 'text', text: trailing ? ' ' + trailing : ' ' });
            }
            return next;
          });
          return;
        }
        updateText((current) => {
          const base = current.trimEnd();
          const suffix = entries
            .map((entry) => {
              const trailing = entry.text.trim();
              return trailing ? `@${entry.name} ${trailing}` : `@${entry.name}`;
            })
            .join(' ');
          return base ? `${base} ${suffix}` : suffix;
        });
      },
    };
    return () => { mainSegmentRef.current = null; };
  });
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [dismissedSlash, setDismissedSlash] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [hoveredSlash, setHoveredSlash] = useState<string | null>(null);
  const [slashSelection, setSlashSelection] = useState<ComposerSelectionRange | null>(null);
  const syncSlashSelection = (next: ComposerSelectionRange | null) => {
    setSlashSelection(prev => {
      if (prev === next) return prev;
      if (prev && next && prev.start === next.start && prev.end === next.end) return prev;
      return next;
    });
  };
  const slashId = useId();
  const slashState = analyzeComposerSlash({
    useRichQuotes,
    segments,
    text,
    legacyQuotes: quotes,
    selection: slashSelection,
    commands: slashCommands,
  });
  const slashQuery = slashState.query;
  const slashArgs = slashState.args;
  const slashChipRawName = slashState.chipRawName;
  const slashChipArgs = slashState.chipArgsText;
  const slashChipSegments = slashState.chipSegments;
  const slashChipCommand = slashState.chipCommand;
  const slashChipActive = slashState.chipActive;
  const activeSlashName = slashChipActive && slashChipCommand ? slashChipCommand.name : null;
  const onActiveSlashChangeRef = useRef(onActiveSlashChange);
  onActiveSlashChangeRef.current = onActiveSlashChange;
  useEffect(() => {
    onActiveSlashChangeRef.current?.(activeSlashName);
  }, [activeSlashName]);
  const chipPrefix = '/' + slashChipRawName + ' ';
  const activeInlineMention = slashChipActive ? slashChipCommand?.inlineMention : inlineMention;
  const activeInlineSegments = slashChipActive ? slashChipSegments : segments;
  const activeInlinePrefix = slashChipActive ? chipPrefix : '';
  const chipMentionSource: CallMentionSource | undefined = activeInlineMention
    ? {
        ...activeInlineMention,
        choose: (profile, origin) => {
          if (useRichQuotes) {
            // Replace the typed "@query" (model offsets after any chip prefix) with an atomic token.
            const doc = segmentsRef.current;
            const base = activeInlinePrefix
              ? sliceComposerSegments(doc, activeInlinePrefix.length, composerSegmentsLength(doc))
              : doc;
            const token = mentionQuoteItem(newId('mention'), {
              profileId: profile.id,
              provider: profile.provider,
              name: profile.name,
            });
            const { segments: nextBody, caret } = insertSegmentsAtRange(
              base,
              [{ type: 'quote', quote: token }, { type: 'text', text: ' ' }],
              origin.range,
            );
            updateSegments(
              activeInlinePrefix ? [{ type: 'text', text: activeInlinePrefix }, ...nextBody] : nextBody,
            );
            requestAnimationFrame(() => focusComposerInput(caret));
            return;
          }
          const head = origin.before ? origin.before + ' ' : '';
          const token = '@' + profile.name + ' ';
          updateText(activeInlinePrefix + head + token + origin.after);
          const caret = (head + token).length;
          requestAnimationFrame(() => focusComposerInput(caret));
        },
      }
    : undefined;
  const chipSummon = useCallMention(chipMentionSource, null);
  const [openMentionId, setOpenMentionId] = useState<string | null>(null);
  const openMentionQuote = useMemo(() => {
    if (!openMentionId || !activeInlineMention) return null;
    const item = composerSegmentsAtoms(activeInlineSegments).find(
      (entry) => entry.id === openMentionId && entry.mention,
    );
    return item ?? null;
  }, [openMentionId, activeInlineMention, activeInlineSegments]);
  const openMentionProfile = useMemo(() => {
    if (!openMentionQuote?.mention || !activeInlineMention) return null;
    return (
      activeInlineMention
        .candidates()
        .find((entry) => entry.profile.id === openMentionQuote.mention!.profileId)?.profile ?? null
    );
  }, [openMentionQuote, activeInlineMention]);
  const openMentionQuoteId = openMentionQuote?.id ?? null;
  const openMentionAnchor = useCallback(() => {
    if (!openMentionQuoteId) return null;
    const selector = `.composer-mention-inline[data-quote-id="${CSS.escape(openMentionQuoteId)}"]`;
    return (
      composer.current?.querySelector<HTMLElement>(selector) ??
      richInputRef.current?.getElement()?.querySelector<HTMLElement>(selector) ??
      null
    );
  }, [openMentionQuoteId]);
  useEffect(() => {
    if (openMentionId && (!openMentionQuote || !openMentionProfile)) {
      setOpenMentionId(null);
    }
  }, [openMentionId, openMentionQuote, openMentionProfile]);
  const updateInlineMention = (
    quoteId: string,
    patch: { model?: string | null; modelProvider?: string | null; effort?: string | null },
  ) => {
    updateSegments((current) =>
      current.map((seg) => {
        if (seg.type !== 'quote' || seg.quote.id !== quoteId || !seg.quote.mention) return seg;
        return {
          type: 'quote',
          quote: {
            ...seg.quote,
            mention: {
              ...seg.quote.mention,
              ...(patch.model !== undefined ? { model: patch.model } : {}),
              ...(patch.modelProvider !== undefined ? { modelProvider: patch.modelProvider } : {}),
              ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
            },
          },
        };
      }),
    );
  };
  const removeInlineMention = (quoteId: string) => {
    setOpenMentionId(null);
    updateSegments((current) =>
      current.filter((seg) => !(seg.type === 'quote' && seg.quote.id === quoteId)),
    );
    requestAnimationFrame(() => focusComposerInput());
  };
  const hasLegacyQuote = !useRichQuotes && quotes.length > 0 && Boolean(onRemoveQuote);
  const slashOpen = slashState.matched && !slashChipActive && !dismissedSlash && slashCommands.length > 0;
  const slashFiltered = slashCommands.filter(command =>
    slashMatchesCommand(command, slashQuery, slashState.exactFilter));
  const commandRejectsArgs = (command: SlashCommand) =>
    slashState.hasTrailingContent && !slashCommandAcceptsArgs(command, slashArgs);
  const enabledCommands = slashFiltered.filter(command => !command.disabled && !commandRejectsArgs(command));
  const selected = enabledCommands[Math.min(slashIndex, enabledCommands.length - 1)];
  const selectedCommandName = selected?.name ?? null;
  const tooltipCommand = (hoveredSlash ? slashFiltered.find(command => command.name === hoveredSlash) : undefined) ?? selected ?? slashFiltered[0];
  const tooltipCommandName = tooltipCommand?.name ?? null;
  const tooltipRejectsArgs = !!tooltipCommand && commandRejectsArgs(tooltipCommand);
  const tooltipHint = tooltipCommand && (tooltipCommand.argumentHint || tooltipCommand.aliases?.length)
    ? [tooltipCommand.argumentHint, tooltipCommand.aliases?.length ? tooltipCommand.aliases.map(alias => '/' + alias).join(', ') : ''].filter(Boolean).join(' · ')
    : '';
  const [slashPosition, setSlashPosition] = useState<{left:number;top:number;width:number} | null>(null);
  const [slashTooltipPosition, setSlashTooltipPosition] = useState<{left:number;top:number} | null>(null);
  useLayoutEffect(() => {
    if (!slashOpen) { setSlashPosition(null); setHoveredSlash(null); return; }
    const place = () => {
      if (!composer.current || !slashPanel.current) return;
      const box = composer.current.getBoundingClientRect();
      const width = Math.min(220, box.width, window.innerWidth - 16);
      const height = slashPanel.current.getBoundingClientRect().height;
      const left = Math.max(8, Math.min(box.left, window.innerWidth - width - 8));
      const top = Math.max(8, Math.min(box.top - height - 8, window.innerHeight - height - 8));
      setSlashPosition(previous => previous?.left === left && previous.top === top && previous.width === width ? previous : {left,top,width});
    };
    place();
    const observer = new ResizeObserver(place);
    if (slashPanel.current) observer.observe(slashPanel.current);
    if (composer.current) observer.observe(composer.current);
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => { observer.disconnect(); window.removeEventListener('resize', place); document.removeEventListener('scroll', place, true); };
  }, [slashOpen, slashFiltered.length]);
  useLayoutEffect(() => {
    if (!slashOpen || !selectedCommandName || hoveredSlash) return;
    slashItems.current.get(selectedCommandName)?.scrollIntoView({ block: 'nearest' });
  }, [slashOpen, selectedCommandName, hoveredSlash]);
  useLayoutEffect(() => {
    if (!slashOpen || !tooltipCommandName || !slashPosition) { setSlashTooltipPosition(null); return; }
    const placeTooltip = () => {
      const panel = slashPanel.current;
      const item = slashItems.current.get(tooltipCommandName);
      const tip = slashTooltip.current;
      if (!panel || !item || !tip) { setSlashTooltipPosition(null); return; }
      const menuRect = panel.getBoundingClientRect();
      const rowRect = item.getBoundingClientRect();
      if (rowRect.bottom <= menuRect.top || rowRect.top >= menuRect.bottom) {
        setSlashTooltipPosition(null);
        return;
      }
      const tipRect = tip.getBoundingClientRect();
      const gap = 8;
      const rightLeft = menuRect.right + gap;
      const left = rightLeft + tipRect.width <= window.innerWidth - 8
        ? rightLeft
        : Math.max(8, menuRect.left - tipRect.width - gap);
      const centeredTop = rowRect.top + (rowRect.height - tipRect.height) / 2;
      const top = Math.max(8, Math.min(centeredTop, window.innerHeight - tipRect.height - 8));
      setSlashTooltipPosition(previous => previous?.left === left && previous.top === top ? previous : { left, top });
    };
    placeTooltip();
    const panel = slashPanel.current;
    const tip = slashTooltip.current;
    const observer = new ResizeObserver(placeTooltip);
    if (tip) observer.observe(tip);
    panel?.addEventListener('scroll', placeTooltip, { passive: true });
    window.addEventListener('resize', placeTooltip);
    return () => {
      observer.disconnect();
      panel?.removeEventListener('scroll', placeTooltip);
      window.removeEventListener('resize', placeTooltip);
    };
  }, [slashOpen, tooltipCommandName, slashPosition, tooltipRejectsArgs, tooltipHint]);
  useLayoutEffect(() => {
    const rowEl = inputRowRef.current;
    if (!rowEl) return;
    if (!slashChipActive || !slashChipCommand || hasLegacyQuote) {
      rowEl.style.removeProperty('--slash-chip-indent');
      rowEl.style.removeProperty('--slash-chip-scroll-y');
      return;
    }
    const chipEl = slashChipRef.current;
    const inputEl = useRichQuotes ? (richInputRef.current?.getElement() ?? null) : input.current;
    const syncIndent = () => {
      if (!chipEl) return;
      const width = chipEl.getBoundingClientRect().width;
      if (width > 0) {
        rowEl.style.setProperty('--slash-chip-indent', `${Math.ceil(width) + 6}px`);
      }
    };
    const syncScroll = () => {
      rowEl.style.setProperty('--slash-chip-scroll-y', `${inputEl?.scrollTop ?? 0}px`);
    };
    syncIndent();
    syncScroll();
    const observer = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => { syncIndent(); syncScroll(); })
      : null;
    if (chipEl && observer) observer.observe(chipEl);
    if (inputEl && observer) observer.observe(inputEl);
    inputEl?.addEventListener('scroll', syncScroll, { passive: true });
    return () => {
      observer?.disconnect();
      inputEl?.removeEventListener('scroll', syncScroll);
    };
  }, [slashChipActive, slashChipCommand, slashChipRawName, hasLegacyQuote, useRichQuotes]);
  const stageSlashCommand = (command: SlashCommand) => {
    const wantsSpace = slashCommandSupportsChip(command);
    const prefixLen = command.name.length + (wantsSpace ? 2 : 1);
    if (useRichQuotes) {
      updateSegments(
        wantsSpace
          ? buildStagedSlashSegments(command.name, slashState.restSegments)
          : [{ type: 'text', text: '/' + command.name }],
      );
    } else {
      updateText(
        wantsSpace
          ? buildStagedSlashText(command.name, slashState.restText)
          : '/' + command.name,
      );
    }
    syncSlashSelection({ start: prefixLen, end: prefixLen });
    setDismissedSlash(!wantsSpace);
    setHoveredSlash(null);
    setSlashIndex(0);
    requestAnimationFrame(() => focusComposerInput(wantsSpace ? 0 : undefined));
  };
  const dismissSlashChip = () => {
    if (useRichQuotes) updateSegments(slashChipSegments);
    else updateText(slashChipArgs);
    syncSlashSelection({ start: 0, end: 0 });
    setDismissedSlash(false);
    setHoveredSlash(null);
    requestAnimationFrame(() => focusComposerInput(0));
  };
  const runSlash = async (command: SlashCommand) => {
    if (command.disabled || blocked || externalSendBlocked || submittingRef.current) return;
    if (commandRejectsArgs(command)) return;
    const nativeEmptyAllowed = typeof command.nativeInput === 'function' && command.nativeInput(slashArgs);
    if (slashOpen && slashState.hasTrailingContent && slashCommandSupportsChip(command)) {
      stageSlashCommand(command);
      return;
    }
    const hasPayload =
      slashState.hasTrailingContent ||
      (Boolean(command.acceptsAttachments) && attachments.items.length > 0 && !slashOpen);
    if (((command.requiresArgument && !nativeEmptyAllowed) || (command.stageArgument && slashOpen)) && !hasPayload) {
      stageSlashCommand(command);
      return;
    }
    if ((typeof command.nativeInput === 'function' ? command.nativeInput(slashArgs) : command.nativeInput) ||
      command.nativeAttachments && attachments.items.length > 0) {
      const original = effectiveText;
      const originalSegments = segmentsRef.current;
      const originalQuotes = quotes;
      // Folder references stay in the draft: native slash payloads carry uploaded files only.
      const submittedAttachments = attachments.items.filter(item => !item.directory).map(item => item.key);
      const submittedAttachmentIds = attachments.ids;
      const submittedAttachmentRecords = attachments.artifacts;
      const payload = formatNativeSlashPayload(command.name, slashArgs, slashState.hasTrailingQuotes);
      submittingRef.current = true; setSubmitting(true);
      const flushDraftPersistence = () => {
        if (useRichQuotes && docStorageKey) {
          deferredEmptyDocs.delete(docStorageKey);
          const currentDoc = inlineQuoteKey
            ? readComposerDoc(inlineQuoteKey)
            : segmentsRef.current;
          writeChatDraft(docStorageKey, serializeComposerDoc(currentDoc));
        }
        if (textStorageKey) {
          const currentText = readTextDraft(textStorageKey);
          if (!currentText) textDrafts.delete(textStorageKey);
          writeChatDraft(textStorageKey, currentText || null);
        }
        attachments.flushPersist();
      };
      // Optimistically clear the composer (text + attachments) just like normal sending; defer
      // background chat-storage clear writes until after onSend succeeds, and restore if rejected.
      if (useRichQuotes) {
        updateSegments(current => composerSegmentsEqual(current, originalSegments) ? [] : current, { persist: false });
      } else {
        updateText(current => current === original ? '' : current, { persist: false });
      }
      attachments.removeMany(submittedAttachments, { persist: false });
      syncSlashSelection(null);
      setDismissedSlash(false); setSlashIndex(0);
      let sent = false;
      try {
        sent = !!(await onSend(payload, submittedAttachmentIds, undefined, submittedAttachmentRecords));
        if (sent) {
          if (!useRichQuotes && originalQuotes.length) onClearQuotes?.();
        }
      } finally {
        if (sent) {
          flushDraftPersistence();
        } else {
          if (useRichQuotes) {
            updateSegments(current => composerSegmentsHasContent(current)
              ? [...originalSegments, { type: 'text', text: '\n' }, ...current]
              : originalSegments);
          } else {
            updateText(current => current.trim() ? original + '\n' + current : original);
          }
          if (submittedAttachmentRecords.length) attachments.restoreReady(submittedAttachmentRecords);
        }
        submittingRef.current = false; setSubmitting(false);
        focusComposerInput();
      }
      return;
    }
    if (command.name === 'goal' && attachments.items.length) {
      attachments.reportError(tr("持续目标暂不支持附件，请先移除附件。", "Continuous goals do not support attachments yet. Remove them first."));
      return;
    }
    const original = effectiveText;
    const originalSegments = segmentsRef.current;
    const originalQuotes = quotes;
    const preservedRestSegments = slashState.restSegments;
    const preservedRestText = slashState.restText;
    const submittedAttachments = command.acceptsAttachments ? attachments.items.filter(item => !item.directory).map(item => item.key) : [];
    const submittedAttachmentIds = command.acceptsAttachments ? attachments.ids : [];
    const submittedAttachmentRecords = command.acceptsAttachments ? attachments.artifacts : [];
    const submittedMentions = useRichQuotes ? composerSegmentsMentions(slashState.chipSegments) : [];
    const optimisticClear = !command.preserveArgument;
    setOpenMentionId(null);
    submittingRef.current = true;
    setSubmitting(true);
    const flushDraftPersistence = () => {
      if (useRichQuotes && docStorageKey) {
        deferredEmptyDocs.delete(docStorageKey);
        const currentDoc = inlineQuoteKey
          ? readComposerDoc(inlineQuoteKey)
          : segmentsRef.current;
        writeChatDraft(docStorageKey, serializeComposerDoc(currentDoc));
      }
      if (textStorageKey) {
        const currentText = readTextDraft(textStorageKey);
        if (!currentText) textDrafts.delete(textStorageKey);
        writeChatDraft(textStorageKey, currentText || null);
      }
      attachments.flushPersist();
    };
    if (optimisticClear) {
      if (useRichQuotes) {
        updateSegments(current => composerSegmentsEqual(current, originalSegments) ? [] : current, { persist: false });
      } else {
        updateText(current => current === original ? '' : current, { persist: false });
      }
      attachments.removeMany(submittedAttachments, { persist: false });
      syncSlashSelection(null);
      setDismissedSlash(false);
      setSlashIndex(0);
    }
    let succeeded = false;
    try {
      const result = await command.run(slashArgs, submittedAttachmentIds, submittedMentions);
      if (result === false) return;
      succeeded = true;
      if (!optimisticClear) {
        if (useRichQuotes) {
          updateSegments(current =>
            composerSegmentsEqual(current, originalSegments)
              ? preservedRestSegments
              : current,
          );
        } else {
          updateText(current => current === original ? preservedRestText : current);
        }
        attachments.removeMany(submittedAttachments);
        syncSlashSelection(null);
        setDismissedSlash(false);
        setSlashIndex(0);
      } else if (!useRichQuotes && originalQuotes.length) {
        onClearQuotes?.();
      }
      if (command.preserveArgument) requestAnimationFrame(() => focusComposerInput());
    } finally {
      if (optimisticClear) {
        if (succeeded) {
          flushDraftPersistence();
        } else {
          if (useRichQuotes) {
            updateSegments(current => composerSegmentsHasContent(current)
              ? [...originalSegments, { type: 'text', text: '\n' }, ...current]
              : originalSegments);
          } else {
            updateText(current => current.trim() ? original + '\n' + current : original);
          }
          if (submittedAttachmentRecords.length) attachments.restoreReady(submittedAttachmentRecords);
        }
      }
      submittingRef.current = false; setSubmitting(false);
      if (optimisticClear) focusComposerInput();
    }
  };
  const inputBlocked = disabled || (active && !allowWhileActive);
  const blocked = inputBlocked || busy || submitting || stopping;
  const hasContent = useRichQuotes
    ? composerSegmentsHasContent(segments) || attachments.items.length > 0 || !!externalCanSend
    : !!text.trim() || attachments.items.length > 0 || quotes.length > 0 || !!externalCanSend;
  // While a reply runs the composer offers two delivery modes: Enter takes primaryMode,
  // Alt+Enter (and the secondary icon button) alternates between queue and steer.
  const followUpActive = !!active && allowWhileActive;
  const primaryMode: DeliveryMode | undefined = followUpActive ? activeSendBehavior : undefined;
  const alternateMode: DeliveryMode | undefined = followUpActive
    ? alternateDeliveryMode(activeSendBehavior)
    : undefined;
  const activeHint = activeSendBehavior === 'steer'
    ? tr("补充信息将立即插队发送（Alt+Enter 排队）…", "Your note steers the running reply (Alt+Enter queues it)…")
    : activeSendBehavior === 'auto'
      ? tr("补充信息会优先送入当前回合，无法插话时自动排队（Alt+Enter 立即插队）…", "Your note joins the running turn or queues automatically (Alt+Enter steers now)…")
      : tr("补充信息将排队发送（Alt+Enter 立即插队）…", "Your note queues until the turn ends (Alt+Enter steers now)…");
  const composerIsEmpty = () => !hasContent;
  const lastQuoteInsertIdRef = useRef<string | null>(null);
  const applyQuoteInsert = useEventCallback((request: { id: string; capture: SelectionQuoteCapture }) => {
    if (lastQuoteInsertIdRef.current === request.id) return;
    lastQuoteInsertIdRef.current = request.id;
    const normalized = normalizeQuoteText(request.capture.text);
    if (!normalized) return;
    const item: ComposerQuoteItem = {
      id: request.id,
      text: normalized,
      ...(request.capture.turnId ? { sourceTurnId: request.capture.turnId } : {}),
      ...(request.capture.role ? { sourceRole: request.capture.role } : {}),
    };
    setDismissedSlash(false);
    setHoveredSlash(null);
    if (richInputRef.current) {
      richInputRef.current.insertQuote(item);
    } else {
      updateSegments((current) => insertQuoteIntoSegments(current, item).segments);
    }
  });
  const focusComposerInputEvent = useEventCallback(() => focusComposerInput());
  useEffect(() => {
    if (!useRichQuotes || !quoteInsertRequest) return;
    applyQuoteInsert(quoteInsertRequest);
  }, [useRichQuotes, quoteInsertRequest, applyQuoteInsert]);
  useEffect(() => {
    if (!quoteFocusNonce) return;
    requestAnimationFrame(() => focusComposerInputEvent());
  }, [quoteFocusNonce, focusComposerInputEvent]);
  const attachmentBlocked = (attachments.items.length > 0 && !attachments.ready) || !!externalSendBlocked;
  useStartupComposer(composer, startupTarget && isFocused && !unfocusedHidden,
    !inputBlocked, !blocked && !attachmentBlocked, !!hasContent, !!followUpActive);
  const reportAttachmentError = attachments.reportError;
  const clearAcknowledgedSubmission = useEventCallback(
    (submission: NonNullable<typeof acknowledgedSubmission>) => {
      if (useRichQuotes) {
        updateSegments((current) =>
          formatComposerSegments(current) === submission.text ? [] : current,
        );
      } else {
        updateText(current => current.trim() === submission.text ? "" : current);
      }
      const sent = new Set(submission.attachmentIds);
      const keysToRemove = attachments.items
        .filter(item => item.artifact && sent.has(item.artifact.artifact_id))
        .map(item => item.key);
      if (keysToRemove.length) attachments.removeMany(keysToRemove);
    },
  );
  useEffect(() => {
    if (!acknowledgedSubmission) return;
    clearAcknowledgedSubmission(acknowledgedSubmission);
  }, [acknowledgedSubmission, clearAcknowledgedSubmission]);
  const isSplitDragTransfer = (transfer: DataTransfer | null | undefined) => {
    if (!transfer) return false;
    const types = Array.from(transfer.types ?? []);
    return types.includes('application/x-crossnode-conversation') || types.includes('application/x-crossnode-split-pane');
  };
  useEffect(() => {
    if (!attachmentProjectId || !isFocused) return;
    const preventFileNavigation = (event: DragEvent) => {
      if (event.defaultPrevented || !event.dataTransfer || isSplitDragTransfer(event.dataTransfer)) return;
      if (event.type === 'dragover') {
        if (hasFileTransfer(event.dataTransfer)) { event.preventDefault(); event.dataTransfer.dropEffect = 'none'; }
      } else {
        setDragging(false);
        const dropped = readAttachmentTransfer(event.dataTransfer);
        if (dropped.handled) {
          event.preventDefault();
          reportAttachmentError(tr("请把图片或文件拖到消息输入框中。", "Drop images or files into the message box."));
        }
      }
    };
    const clearDrag = () => setDragging(false);
    window.addEventListener('dragover', preventFileNavigation);
    window.addEventListener('drop', preventFileNavigation);
    window.addEventListener('dragend', clearDrag);
    window.addEventListener('blur', clearDrag);
    return () => {
      window.removeEventListener('dragover', preventFileNavigation);
      window.removeEventListener('drop', preventFileNavigation);
      window.removeEventListener('dragend', clearDrag);
      window.removeEventListener('blur', clearDrag);
    };
  }, [attachmentProjectId, isFocused, reportAttachmentError]);
  const receiveFiles = (transfer: DataTransfer) => {
    const incoming = readAttachmentTransfer(transfer, { directories: directoryRefs !== undefined });
    if (!incoming.handled) return false;
    if (!attachmentProjectId) reportAttachmentError(tr("当前会话暂不支持添加附件。", "This conversation does not support attachments yet."));
    else if (inputBlocked) reportAttachmentError(tr("暂时无法添加附件，请先完成当前操作。", "Finish the current operation before adding attachments."));
    else if (incoming.error) reportAttachmentError(incoming.error);
    else {
      if (incoming.files.length) attachments.add(incoming.files);
      if (incoming.directories?.length) {
        if (!folderRefsLocal) {
          reportAttachmentError(tr("这个项目在远程节点上，Agent 访问不到你电脑上的文件夹。", "This project runs on a remote node, so the Agent cannot reach folders on this computer."));
        } else {
          const dropped = incoming.directories;
          void resolveDroppedDirectoryPaths(dropped).then(paths => {
            if (paths?.length) attachments.addDirectories(paths);
            else reportAttachmentError(paths === null
              ? tr("这个窗口拿不到拖入文件夹的路径，请用 + → 添加文件夹。", "This window cannot read the path of a dropped folder. Use + → Add folder.")
              : tr("没有读到拖入文件夹的路径，请用 + → 添加文件夹。", "Could not read the dropped folder's path. Use + → Add folder."));
          });
        }
      }
    }
    return true;
  };
  const submit = async (deliveryMode?: DeliveryMode) => {
    const submittedAt = performance.now();
    const canSubmitText = useRichQuotes
      ? composerSegmentsHasContent(segmentsRef.current)
      : !!text.trim() || quotes.length > 0;
    if (blocked || attachmentBlocked || submittingRef.current || (!canSubmitText && !attachments.items.length && !externalCanSend)) return;
    const exact = slashChipCommand ?? (
      slashState.matched && (!slashState.hasTrailingContent || slashState.matchMode === 'full')
        ? slashCommands.find(command => slashMatchesCommand(command, slashQuery, true))
        : undefined
    );
    if (slashOpen || exact) {
      const command = slashOpen ? selected : exact;
      if (command) await runSlash(command);
      if (command && commandRejectsArgs(command)) setDismissedSlash(false);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    const submittedText = text;
    const submittedSegments = segmentsRef.current;
    const submittedQuotes = quotes;
    const submittedAttachments = attachments.items.map(item => item.key);
    const submittedAttachmentIds = attachments.ids;
    const submittedAttachmentRecords = attachments.artifacts;
    const submittedDirectories = attachments.directories;
    const submittedMentions = useRichQuotes ? composerSegmentsMentions(submittedSegments) : [];
    setOpenMentionId(null);
    // Folder references ride at the end of the text as a tagged block the Agent reads by path.
    const outboundText = appendDirectoryRefs(useRichQuotes
      ? formatComposerSegments(submittedSegments)
      : submittedQuotes.length
        ? formatQuotedMessage(submittedQuotes, submittedText.trim())
        : submittedText.trim(), submittedDirectories);
    // The box (text + attachments) empties the moment the message leaves, so sending feels instant.
    // Defer background chat-storage clear writes until after onSend succeeds so they never compete
    // with writeChatSend/conversations.send for HTTP/1.1 connection slots. If it does not go through,
    // both text and ready attachments come back ahead of anything added since.
    if (useRichQuotes) {
      updateSegments((current) =>
        composerSegmentsEqual(current, submittedSegments) ? [] : current,
        { persist: false },
      );
    } else {
      updateText(current => current === submittedText ? "" : current, { persist: false });
    }
    attachments.removeMany(submittedAttachments, { persist: false });
    let sent = false;
    try {
      sent = await onSend(outboundText, submittedAttachmentIds, submittedMentions, submittedAttachmentRecords, deliveryMode, submittedAt);
      if (sent) {
        if (!useRichQuotes && submittedQuotes.length) onClearQuotes?.();
      }
    } finally {
      if (sent) {
        if (useRichQuotes && docStorageKey) {
          deferredEmptyDocs.delete(docStorageKey);
          const currentDoc = inlineQuoteKey
            ? readComposerDoc(inlineQuoteKey)
            : segmentsRef.current;
          writeChatDraft(docStorageKey, serializeComposerDoc(currentDoc));
        }
        if (textStorageKey) {
          const currentText = readTextDraft(textStorageKey);
          if (!currentText) textDrafts.delete(textStorageKey);
          writeChatDraft(textStorageKey, currentText || null);
        }
        attachments.flushPersist();
      } else {
        if (useRichQuotes) {
          updateSegments((current) => composerSegmentsHasContent(current)
            ? [...submittedSegments, { type: 'text', text: '\n' }, ...current]
            : submittedSegments);
        } else {
          updateText(current => current.trim() ? submittedText + '\n' + current : submittedText);
        }
        if (submittedAttachmentRecords.length) attachments.restoreReady(submittedAttachmentRecords);
        if (submittedDirectories.length) attachments.restoreDirectories(submittedDirectories);
      }
      submittingRef.current = false;
      setSubmitting(false);
      focusComposerInput();
    }
  };
  useEffect(() => {
    if (!submitTriggerRef) return;
    submitTriggerRef.current = () => { void submit(primaryMode); };
    return () => { submitTriggerRef.current = null; };
  });
  const pendingGhostFocusRef = useRef(false);
  useEffect(() => {
    if (unfocusedHidden || !pendingGhostFocusRef.current) return;
    pendingGhostFocusRef.current = false;
    const frame = requestAnimationFrame(() => focusComposerInput());
    return () => cancelAnimationFrame(frame);
  }, [unfocusedHidden, focusComposerInput]);
  const hasUnfocusedChrome = Boolean(topBanner);
  return (
    <form
      ref={composer}
      className="chat-composer chat-composer-split"
      data-provider={provider || undefined}
      data-disabled={inputBlocked ? "1" : "0"}
      data-dragging={dragging ? '1' : '0'}
      data-unfocused-hidden={unfocusedHidden ? '1' : undefined}
      onDragOver={(event) => {
        if (isSplitDragTransfer(event.dataTransfer)) return;
        if (!acceptsAttachmentDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = inputBlocked || !attachmentProjectId ? 'none' : 'copy';
        if (!inputBlocked && attachmentProjectId) setDragging(true);
      }}
      onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false); }}
      onDrop={(event) => {
        setDragging(false);
        if (isSplitDragTransfer(event.dataTransfer)) return;
        // A called-agent capsule already took this drop for its own agent.
        if (event.defaultPrevented) return;
        if (receiveFiles(event.dataTransfer)) { event.preventDefault(); event.stopPropagation(); }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void submit(primaryMode);
      }}
    >
      {attachmentProjectId && <input ref={picker} className="chat-attachment-input" type="file" multiple aria-label={tr("选择附件", "Choose attachments")} disabled={inputBlocked}
        onChange={(event) => { attachments.add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />}
      {unfocusedHidden ? (
        hasUnfocusedChrome ? (
          <div className="chat-composer-box chat-composer-box-compact">
            <SmoothHeight className="chat-composer-top">{topBanner}</SmoothHeight>
          </div>
        ) : (
          <div
            className="chat-composer-ghost"
            role="button"
            tabIndex={-1}
            data-has-draft={hasContent ? '1' : undefined}
            aria-label={hasContent ? tr("继续编辑草稿", "Continue editing draft") : tr("继续对话", "Continue the conversation")}
            onClick={() => { pendingGhostFocusRef.current = true; }}
          >
            <span className="chat-composer-ghost-text">
              {hasContent
                ? tr("继续编辑草稿…", "Continue editing draft…")
                : tr("继续对话…", "Continue the conversation…")}
            </span>
            <span className="chat-composer-ghost-key" aria-hidden="true">↵</span>
          </div>
        )
      ) : null}
      <div className="chat-composer-full" hidden={unfocusedHidden}>
      {!unfocusedHidden && slashOpen && createPortal(<div className="chat-slash-menu" ref={slashPanel} id={slashId} role="listbox" aria-label={tr("会话命令", "Conversation commands")}
        onMouseLeave={() => setHoveredSlash(null)}
        style={{left:slashPosition?.left ?? 0,top:slashPosition?.top ?? 0,width:slashPosition?.width ?? 0,visibility:slashPosition ? 'visible' : 'hidden'}}>
        {slashFiltered.length ? slashFiltered.map(command => {
          const itemDisabled = command.disabled || !!blocked || externalSendBlocked || commandRejectsArgs(command);
          return <button
            type="button"
            role="option"
            id={slashId + '-' + command.name}
            key={command.name}
            ref={node => { if (node) slashItems.current.set(command.name, node); else slashItems.current.delete(command.name); }}
            aria-selected={selected?.name === command.name}
            aria-disabled={itemDisabled || undefined}
            onMouseDown={event => event.preventDefault()}
            onMouseEnter={() => {
              setHoveredSlash(command.name);
              if (!itemDisabled) {
                const nextIndex = enabledCommands.findIndex(item => item.name === command.name);
                if (nextIndex >= 0) setSlashIndex(nextIndex);
              }
            }}
            onClick={() => void runSlash(command)}
          ><span className="chat-slash-name">/{command.name}</span></button>;
        })
          : <div className="chat-slash-empty">{tr("没有匹配的命令", "No matching commands")}</div>}
      </div>, document.body)}
      {slashOpen && tooltipCommand && slashPosition && createPortal(<div
        className="chat-slash-tooltip"
        ref={slashTooltip}
        role="tooltip"
        style={{left:slashTooltipPosition?.left ?? 0,top:slashTooltipPosition?.top ?? 0,visibility:slashTooltipPosition ? 'visible' : 'hidden'}}>
        <span className="chat-slash-tooltip-desc">{tooltipRejectsArgs ? tr("此命令不接受附加内容", "This command takes no arguments") : tooltipCommand.description}</span>
        {tooltipHint ? <span className="chat-slash-tooltip-hint">{tooltipHint}</span> : null}
      </div>, document.body)}
      {mascot}
      {summon.menu}
      {chipSummon.menu}
      {openMentionQuote?.mention && openMentionProfile ? (
        <CallSeatMenu
          mode="swarm"
          seat={{
            profile: openMentionProfile,
            model: openMentionQuote.mention.model ?? null,
            modelProvider: openMentionQuote.mention.modelProvider ?? null,
            effort: openMentionQuote.mention.effort ?? null,
          }}
          anchor={openMentionAnchor}
          onUpdate={(patch) => updateInlineMention(openMentionQuote.id, patch)}
          onRemove={() => removeInlineMention(openMentionQuote.id)}
          onClose={() => setOpenMentionId(null)}
        />
      ) : null}
      {modeIndicator}
      {aboveBox}
      <div className="chat-composer-box" data-actions={(active ? 1 : 0) + (followUpActive && hasContent ? 2 : (!active || allowWhileActive) && hasContent ? 1 : 0)}>
        <SmoothHeight className="chat-composer-top">{topBanner}</SmoothHeight>
        {attachmentProjectId && <SmoothHeight><PendingAttachments value={attachments} disabled={busy || submitting} /></SmoothHeight>}
        <div
          ref={inputRowRef}
          onFocusCapture={onEditorActivity}
          onInputCapture={onEditorActivity}
          className="chat-input-row"
          data-has-chip={slashChipActive || hasLegacyQuote ? '1' : '0'}
          data-has-slash-chip={slashChipActive && slashChipCommand ? '1' : '0'}
          data-has-quote={hasLegacyQuote ? '1' : '0'}
          data-has-attach={attachmentProjectId ? '1' : '0'}
        >
          {hasLegacyQuote && onRemoveQuote ? (
            <ComposerQuoteTokens quotes={quotes} disabled={!!blocked} onRemove={onRemoveQuote} />
          ) : null}
          {slashChipActive && slashChipCommand ? (
            <span
              ref={slashChipRef}
              className="chat-slash-chip"
              title={tr("{0} · 按 Backspace 取消", "{0} · Press Backspace to remove", { 0: slashChipCommand.description })}
              onMouseDown={event => {
                if (event.target instanceof Element && event.target.closest('button')) return;
                event.preventDefault();
                focusComposerInput(0);
              }}
            >
              <span>/{slashChipRawName}</span>
              <button
                type="button"
                className="chat-slash-chip-dismiss"
                aria-label={tr("取消命令 /{0}", "Remove /{0}", { 0: slashChipRawName })}
                disabled={!!blocked}
                onMouseDown={event => event.preventDefault()}
                onClick={dismissSlashChip}
              ><Icon name="close" size={12} /></button>
            </span>
          ) : null}
          {useRichQuotes ? (
            <InlineQuoteInput
              ref={richInputRef}
              className="chat-input"
              ariaLabel={tr("消息", "Message")}
              ariaAutocomplete={slashOpen ? 'list' : undefined}
              ariaControls={slashOpen ? slashId : undefined}
              ariaActivedescendant={slashOpen && selected ? slashId + '-' + selected.name : undefined}
              segments={activeInlineSegments}
              placeholder={
                slashChipActive && slashChipCommand
                  ? (slashChipCommand.argumentHint || slashChipCommand.description || placeholder)
                  : followUpActive
                    ? activeHint
                    : placeholder
              }
              disabled={inputBlocked}
              maxLength={100000}
              activeMentionId={openMentionQuote?.id ?? null}
              onMentionClick={
                activeInlineMention
                  ? (quote) => {
                      setOpenMentionId((current) => (current === quote.id ? null : quote.id));
                    }
                  : undefined
              }
              onChange={(nextSegments, nextSelection) => {
                if (slashChipActive && slashChipCommand) {
                  const prefix = '/' + slashChipRawName + ' ';
                  updateSegments([
                    { type: 'text', text: prefix },
                    ...nextSegments,
                  ]);
                  syncSlashSelection(
                    nextSelection
                      ? { start: prefix.length + nextSelection.start, end: prefix.length + nextSelection.end }
                      : null,
                  );
                  setDismissedSlash(false);
                  setSlashIndex(0);
                  setHoveredSlash(null);
                  return;
                }
                updateSegments(nextSegments);
                const firstNextText = nextSegments[0]?.type === 'text' ? nextSegments[0].text : '';
                syncSlashSelection(hasLeadingSlash(firstNextText) ? (nextSelection ?? null) : null);
                setDismissedSlash(false);
                setSlashIndex(0);
                setHoveredSlash(null);
              }}
              onSelectionChange={(nextSelection) => {
                if (slashChipActive) return;
                const firstSeg = segmentsRef.current[0];
                const firstText = firstSeg?.type === 'text' ? firstSeg.text : '';
                if (hasLeadingSlash(firstText)) {
                  syncSlashSelection(nextSelection);
                } else if (slashSelection !== null) {
                  syncSlashSelection(null);
                }
              }}
              onTextEdited={({ element, previousPlain, nextPlain, caret, hasQuotes }) => {
                if (!hasQuotes && chipMentionSource) {
                  chipSummon.handleTextChange(
                    element,
                    previousPlain,
                    nextPlain,
                    caret,
                    () => composerSegmentsModelText(segmentsRef.current).slice(activeInlinePrefix.length),
                    () => richInputRef.current?.getSelectionRange().start ?? nextPlain.length,
                  );
                  return;
                }
                if (slashChipActive || activeInlineMention || hasQuotes) return;
                summon.handleTextChange(
                  element,
                  previousPlain,
                  nextPlain,
                  caret,
                  () => composerSegmentsPlainText(segmentsRef.current),
                  () => richInputRef.current?.getSelectionRange().start ?? nextPlain.length,
                );
              }}
              onPasteFiles={(data) => Boolean(attachmentProjectId && receiveFiles(data))}
              onCompositionStart={() => keys.current.compositionStart()}
              onCompositionEnd={() => keys.current.compositionEnd()}
              onKeyUp={(event) => keys.current.keyUp(event)}
              onBlur={() => { keys.current.reset(); setDismissedSlash(true); summon.close(); chipSummon.close(); }}
              onKeyDown={(event, meta) => {
                if (summon.handleKeyDown(event) || chipSummon.handleKeyDown(event)) return true;
                const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
                if (slashChipActive && !composing && event.key === 'Backspace' && meta.atStart) {
                  event.preventDefault();
                  dismissSlashChip();
                  return true;
                }
                if (slashOpen && !composing) {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    setDismissedSlash(true);
                    return true;
                  }
                  if (event.key === 'Tab' && selected && !selected.disabled) {
                    event.preventDefault();
                    stageSlashCommand(selected);
                    return true;
                  }
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    if (enabledCommands.length) {
                      event.preventDefault();
                      setHoveredSlash(null);
                      setSlashIndex(value => (value + (event.key === 'ArrowDown' ? 1 : -1) + enabledCommands.length) % enabledCommands.length);
                    }
                    return true;
                  }
                }
                if (onLeaveDown && !slashOpen && !composing && meta.atEnd) {
                  if ((event.key === 'ArrowDown' || event.key === 'ArrowRight') && onLeaveDown()) {
                    event.preventDefault();
                    return true;
                  }
                }
                const action = keys.current.keyDown({
                  key: event.key,
                  shiftKey: event.shiftKey,
                  altKey: event.altKey,
                  ctrlKey: event.ctrlKey,
                  metaKey: event.metaKey,
                  repeat: event.repeat,
                  isComposing: event.nativeEvent.isComposing,
                  keyCode: event.nativeEvent.keyCode,
                });
                if (action === 'edit-last') {
                  if (!shouldEditLastQueued({ action, isEmpty: composerIsEmpty(), hasHandler: !!onEditLastQueued })) {
                    return false;
                  }
                  event.preventDefault();
                  onEditLastQueued?.();
                  return true;
                }
                if (action === 'native' || (action === 'alt-send' && !alternateMode)) return false;
                event.preventDefault();
                if (action === 'send') void submit(primaryMode);
                else if (action === 'alt-send') void submit(alternateMode);
                return true;
              }}
            />
          ) : (
            <textarea
              ref={input}
              className="chat-input"
              aria-label={tr("消息", "Message")}
              aria-autocomplete={slashOpen ? 'list' : undefined}
              aria-controls={slashOpen ? slashId : undefined}
              aria-activedescendant={slashOpen && selected ? slashId + '-' + selected.name : undefined}
              value={slashChipActive ? slashChipArgs : text}
              maxLength={100000}
              placeholder={
                // A quote token is already part of the user's message, so the empty-state hint goes away.
                quotes.length > 0 && onRemoveQuote
                  ? undefined
                  : slashChipActive && slashChipCommand
                    ? (slashChipCommand.argumentHint || slashChipCommand.description || placeholder)
                    : followUpActive
                      ? activeHint
                      : placeholder
              }
              disabled={inputBlocked}
              rows={1}
              onChange={(event) => {
                const start = event.currentTarget.selectionStart;
                const end = event.currentTarget.selectionEnd;
                const liveSel = typeof start === 'number' && typeof end === 'number' ? { start, end } : null;
                if (slashChipActive && slashChipCommand) {
                  const prefix = '/' + slashChipRawName + ' ';
                  updateText(prefix + event.target.value);
                  syncSlashSelection(
                    liveSel ? { start: prefix.length + liveSel.start, end: prefix.length + liveSel.end } : null,
                  );
                  setDismissedSlash(false);
                  setSlashIndex(0);
                  setHoveredSlash(null);
                  if (chipMentionSource) chipSummon.handleChange(event.currentTarget, slashChipArgs);
                  return;
                }
                const previous = text;
                const nextValue = event.target.value;
                updateText(nextValue);
                syncSlashSelection(hasLeadingSlash(nextValue) ? liveSel : null);
                setDismissedSlash(false); setSlashIndex(0); setHoveredSlash(null);
                if (chipMentionSource) {
                  chipSummon.handleChange(event.currentTarget, previous);
                } else {
                  summon.handleChange(event.currentTarget, previous);
                }
              }}
              onSelect={(event) => {
                if (slashChipActive) return;
                if (hasLeadingSlash(event.currentTarget.value)) {
                  syncSlashSelection({
                    start: event.currentTarget.selectionStart,
                    end: event.currentTarget.selectionEnd,
                  });
                } else if (slashSelection !== null) {
                  syncSlashSelection(null);
                }
              }}
              onPaste={(event) => {
                if (attachmentProjectId && receiveFiles(event.clipboardData)) {
                  event.preventDefault();
                  return;
                }
                scheduleTextareaScrollToCaretEnd(event.currentTarget);
              }}
              onCompositionStart={() => keys.current.compositionStart()}
              onCompositionEnd={() => keys.current.compositionEnd()}
              onKeyUp={(event) => keys.current.keyUp(event)}
              onBlur={() => { keys.current.reset(); setDismissedSlash(true); summon.close(); chipSummon.close(); }}
              onKeyDown={(event) => {
                if (summon.handleKeyDown(event) || chipSummon.handleKeyDown(event)) return;
                if (slashChipActive && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  const caretAtStart = event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0;
                  if (event.key === 'Backspace' && caretAtStart) {
                    event.preventDefault();
                    dismissSlashChip();
                    return;
                  }
                }
                if (!slashChipActive && quotes.length > 0 && onRemoveQuote && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  const caretAtStart = event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0;
                  if (event.key === 'Backspace' && caretAtStart) {
                    event.preventDefault();
                    onRemoveQuote(quotes.at(-1)!.id);
                    return;
                  }
                }
                if (slashOpen && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setDismissedSlash(true); return; }
                  if (event.key === 'Tab' && selected && !selected.disabled) {
                    event.preventDefault();
                    stageSlashCommand(selected);
                    return;
                  }
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    if (enabledCommands.length) {
                      event.preventDefault();
                      setHoveredSlash(null);
                      setSlashIndex(value => (value + (event.key === 'ArrowDown' ? 1 : -1) + enabledCommands.length) % enabledCommands.length);
                    }
                    return;
                  }
                }
                if (onLeaveDown && !slashOpen && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                  const element = event.currentTarget;
                  const caretAtEnd = element.selectionStart === element.value.length && element.selectionEnd === element.value.length;
                  if ((event.key === 'ArrowDown' || event.key === 'ArrowRight') && caretAtEnd && onLeaveDown()) {
                    event.preventDefault();
                    return;
                  }
                }
                const action = keys.current.keyDown({
                  key: event.key,
                  shiftKey: event.shiftKey,
                  altKey: event.altKey,
                  ctrlKey: event.ctrlKey,
                  metaKey: event.metaKey,
                  repeat: event.repeat,
                  isComposing: event.nativeEvent.isComposing,
                  keyCode: event.nativeEvent.keyCode,
                });
                if (action === 'edit-last') {
                  if (!shouldEditLastQueued({ action, isEmpty: composerIsEmpty(), hasHandler: !!onEditLastQueued })) {
                    return;
                  }
                  event.preventDefault();
                  onEditLastQueued?.();
                  return;
                }
                if (action === "native" || (action === 'alt-send' && !alternateMode)) {
                  if (event.key === 'Enter' && (event.shiftKey || event.altKey)) {
                    scheduleTextareaScrollToCaretEnd(event.currentTarget);
                  }
                  return;
                }
                event.preventDefault();
                if (action === "send") void submit(primaryMode);
                else if (action === 'alt-send') void submit(alternateMode);
              }}
            />
          )}
        </div>
        {targets}
        {attachmentProjectId && (
          <button type="button" className="chat-attach-button chat-attach-inside" title={tr("添加图片、视频或文件", "Add images, videos, or files")} aria-label={tr("添加附件", "Add attachments")} disabled={inputBlocked}
            // Keeps focus in the line being written, so the files go to that segment.
            onMouseDown={event => event.preventDefault()}
            aria-haspopup={directoryRefs !== undefined ? 'menu' : undefined}
            onClick={(event) => {
              const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
              const owner = focused?.closest<HTMLElement>('[data-attach-owner]');
              const own = owner && composer.current?.contains(owner) ? owner.querySelector<HTMLInputElement>('input[data-attach-picker]') : null;
              // A Call segment's own picker takes files only; the main box also offers folders.
              if (own && !own.disabled) own.click();
              else if (directoryRefs !== undefined) attachMenu.show(event);
              else picker.current?.click();
            }}>
            <Icon name="plus" size={16} strokeWidth={1.6} />
          </button>
        )}
        {attachmentProjectId && directoryRefs !== undefined ? attachMenu.render(tr("添加", "Add"), [[
          { id: 'files', label: tr("添加图片或文件", "Add images or files"), icon: <Icon name="image" size={14} />,
            onSelect: () => picker.current?.click() },
          { id: 'folder', label: tr("添加文件夹", "Add folder"), icon: <Icon name="folder" size={14} />,
            description: folderRefsLocal
              ? tr("只发送路径，Agent 直接读取，不上传内容", "Sends the path only; the Agent reads it in place")
              : tr("项目在远程节点上，访问不到本机文件夹", "The project runs on a remote node and cannot reach this computer"),
            disabled: !folderRefsLocal,
            onSelect: () => { void pickFolder(); } },
        ]]) : null}
        <div className="chat-composer-actions">
          {active ? (
            <Button
              className="chat-send chat-stop"
              variant="quiet"
              icon="stop"
              iconOnly
              busy={stopping}
              disabled={stopping}
              title={tr("停止回复", "Stop response")}
              onClick={onStop}
            >
              {tr("停止回复", "Stop response")}</Button>
          ) : null}
          {followUpActive && hasContent ? (
            <div className="chat-send-split" data-mode={activeSendBehavior}>
              <Button
                type="button"
                className="chat-send chat-send-primary"
                variant="primary"
                icon={activeSendBehavior === 'steer' ? 'bolt' : 'send'}
                iconOnly
                busy={busy || submitting}
                disabled={blocked || attachmentBlocked}
                title={activeSendBehavior === 'steer'
                  ? tr("立即插队（Enter）· 优先送入当前回合或排在队首", "Steer now (Enter) · sends into running turn or jumps to front of queue")
                  : activeSendBehavior === 'auto'
                    ? tr("发送补充消息（Enter）· 优先无损插话，否则排队", "Send follow-up (Enter) · steers losslessly or queues")
                    : tr("排队发送（Enter）· 等待当前回复结束后发送", "Queue message (Enter) · waits for the current reply to finish")}
                aria-label={activeSendBehavior === 'steer'
                  ? tr("立即插队（Enter）", "Steer now (Enter)")
                  : activeSendBehavior === 'auto'
                    ? tr("发送补充消息（Enter）", "Send follow-up (Enter)")
                    : tr("排队发送（Enter）", "Queue message (Enter)")}
                onClick={() => void submit(primaryMode)}
              >
                {activeSendBehavior === 'steer' ? tr("立即插队", "Steer") : activeSendBehavior === 'auto' ? tr("发送", "Send") : tr("排队发送", "Queue")}
              </Button>
              <Button
                type="button"
                className="chat-send chat-send-alt"
                variant="quiet"
                icon={activeSendBehavior === 'steer' ? 'send' : 'bolt'}
                iconOnly
                disabled={blocked || attachmentBlocked}
                title={activeSendBehavior === 'steer'
                  ? tr("排队发送（Alt+Enter）· 等待当前回复结束后发送", "Queue message (Alt+Enter) · waits for the current reply to finish")
                  : tr("立即插队（Alt+Enter）· 优先送入当前回合或排在队首（不打断当前回复）", "Steer now (Alt+Enter) · sends into running turn or jumps to front of queue without interrupting")}
                aria-label={activeSendBehavior === 'steer'
                  ? tr("排队发送（Alt+Enter）", "Queue message (Alt+Enter)")
                  : tr("立即插队（Alt+Enter）", "Steer now (Alt+Enter)")}
                onClick={() => void submit(alternateMode)}
              >
                {activeSendBehavior === 'steer' ? tr("排队发送", "Queue") : tr("立即插队", "Steer now")}
              </Button>
            </div>
          ) : (!active || allowWhileActive) && hasContent ? (
            <Button
              type="submit"
              className="chat-send"
              variant="primary"
              icon="send"
              iconOnly
              busy={busy || submitting}
              disabled={blocked || attachmentBlocked}
              title={active ? tr("补充消息（Enter）· Shift+Enter 换行", "Send follow-up (Enter) · Shift+Enter for a new line") : tr("发送（Enter）· Shift+Enter 换行", "Send (Enter) · Shift+Enter for a new line")}
            >
              {active ? tr("补充消息", "Follow-up message") : tr("发送", "Send")}
            </Button>
          ) : null}
        </div>
      </div>
      <div className="chat-composer-toolbar" ref={toolbar}>
        <div className="chat-composer-start">{toolbarStart}</div>
        <div className="chat-composer-end">{toolbarEnd}</div>
      </div>
      </div>
    </form>
  );
}
