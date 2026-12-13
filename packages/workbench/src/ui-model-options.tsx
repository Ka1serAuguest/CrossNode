import { t as tr, getLocale, useLocale as useChatLocale } from './lib-i18n.ts';
import { testReason } from './lib-labels.ts';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { read, mutate, type Params, type Data } from "./lib-api.ts";
import { Button, Field, ErrorNote, useAction } from "./ui-kit.tsx";
import { useResource } from "./lib-hooks.ts";
import type { Profile, Session, Team } from "./lib-types.ts";
import { modelCatalogLookupProfile } from "./lib-model-catalog-profile.ts";
import { modelOptionLabel, modelOptionDescription } from './lib-model-display.ts';
import { modelIdentifier } from '../../contracts/src/model-identifier-pattern.ts';
import {
  type ModelCatalogCache,
  modelCatalogKey,
  ModelCatalogTimeoutError,
  readModelCatalogWithDeadline,
  retainModelCatalogOptions,
  sharedModelCatalogCache,
  invalidateModelCatalogs,
  handleModelCatalogEvent,
} from "./lib-model-catalog-cache.ts";
import { Select } from './ui-select.tsx';
import { AntigravityAccess, isAgentAccessReason } from './ui-agent-access.tsx';
import { isEffortListSorted, sortEffortList } from './lib-effort-order.ts';
type Catalog = Data<"agent_profiles.models">;
type CatalogProfile = Params<"agent_profiles.models">["profile"];
const optionKey = (provider: string | undefined, id: string) =>
  JSON.stringify([provider ?? "", id]);

/**
 * Effort levels show the name the Agent's model catalog returned, untranslated.
 * Without a matching catalog entry the raw level id is shown as-is.
 */
export function effortName(
  id: string,
  efforts?: ReadonlyArray<{ id: string; name: string }> | null,
): string {
  return efforts?.find((e) => e.id === id)?.name ?? id;
}

const catalogCache = sharedModelCatalogCache as unknown as ModelCatalogCache<Catalog>;
export { invalidateModelCatalogs, handleModelCatalogEvent };

/** Strip synthetic `'default'` stops and sort reasoning efforts ascending (handles stale cached catalogs too). */
function normalizeCatalogEfforts(catalog: Catalog | null): Catalog | null {
  if (!catalog) return null;
  const needsUpdate =
    catalog.current_reasoning_effort?.toLowerCase() === 'default' ||
    catalog.models.some(
      (m) =>
        m.default_reasoning_effort?.toLowerCase() === 'default' ||
        m.reasoning_efforts.some((e) => e.id.toLowerCase() === 'default') ||
        !isEffortListSorted(m.reasoning_efforts),
    );
  if (!needsUpdate) return catalog;
  const pickDefault = (
    efforts: ReadonlyArray<{ id: string; name: string }>,
    candidate: string | null | undefined,
  ): string | null => {
    if (candidate && candidate.toLowerCase() !== 'default' && efforts.some((e) => e.id === candidate)) {
      return candidate;
    }
    if (!efforts.length) return null;
    return (
      efforts.find((e) => e.id === 'high')?.id ??
      efforts.find((e) => e.id === 'medium')?.id ??
      efforts[Math.floor(efforts.length / 2)]!.id
    );
  };
  const models = catalog.models.map((m) => {
    const filtered = m.reasoning_efforts.filter((e) => e.id.toLowerCase() !== 'default');
    const efforts = sortEffortList(filtered);
    const nextDefault = pickDefault(efforts, m.default_reasoning_effort);
    const sameOrder =
      efforts.length === m.reasoning_efforts.length &&
      efforts.every((e, i) => e.id === m.reasoning_efforts[i]?.id);
    if (sameOrder && nextDefault === m.default_reasoning_effort) {
      return m;
    }
    return { ...m, reasoning_efforts: efforts, default_reasoning_effort: nextDefault };
  });
  const activeModel =
    models.find((m) => m.id === catalog.current_model) ??
    models.find((m) => m.is_default) ??
    models[0];
  const currentEffort =
    catalog.current_reasoning_effort?.toLowerCase() === 'default'
      ? (activeModel?.default_reasoning_effort ?? null)
      : catalog.current_reasoning_effort;
  return { ...catalog, models, current_reasoning_effort: currentEffort };
}

function catalogError(value: Catalog): string {
  const reason = value.reason ?? value.cache?.refresh_error;
  if (reason === 'MODEL_CATALOG_PENDING' || (!reason && value.source !== 'unavailable')) return '';
  if (reason === 'NATIVE_MODEL_CATALOG_UNAVAILABLE') return tr('Antigravity 未提供独立模型目录；可使用原生默认或手动填写模型 ID。', 'Antigravity has no separate model catalog. Use the native default or enter a model ID manually.');
  if (reason === 'AUTHENTICATION_REQUIRED')
    return tr('Agent 未登录；请在终端运行该 CLI 完成登录后重新读取。', 'The Agent is not signed in. Sign in with the CLI in a terminal, then reload.');
  if (reason === 'NETWORK_UNREACHABLE')
    return tr('无法连接 Google 服务；请开启代理软件的系统代理后重新读取。', 'Cannot reach Google services. Turn on your proxy app\'s system proxy, then reload.');
  if (reason === 'ANTIGRAVITY_VERSION_TOO_OLD' || reason === 'ANTIGRAVITY_AGENT_MISMATCH' || reason === 'ACP_PROTOCOL_UNSUPPORTED')
    return testReason[reason];
  if (reason === 'CODEX_CONFIG_UNREADABLE')
    return tr('当前所选 Codex CLI 无法读取本地配置（常见原因是选中的 CLI 版本过旧，与现有 config.toml 不兼容；请切换到较新版本的 Codex CLI 或检查配置）。', 'The selected Codex CLI could not read the local Codex configuration (often because an older CLI cannot parse the current config.toml; switch to a newer Codex CLI or check the config).');
  if (reason === 'CLI_PROTOCOL_UNSUPPORTED')
    return tr('当前所选 CLI 版本过旧或不支持所需协议接口；请切换到较新版本的 CLI。', 'The selected CLI is too old or does not support the required protocol method; switch to a newer CLI.');
  if (reason === 'EXECUTABLE_UNAVAILABLE' || reason === 'EXECUTABLE_REQUIRED')
    return tr("找不到 Agent 程序，请在成员档案中重新定位。", "Agent program not found. Locate it again in Agent profiles.");
  if (reason === 'MODEL_CATALOG_TIMEOUT')
    return tr("模型列表读取超时，请重试。", "Loading models timed out. Try again.");
  return tr("暂时无法更新模型列表。", "Cannot update models right now.");
}

/**
 * Read the Host's local snapshot on mount or a directory event. Opening an empty
 * picker may request its first directory; only explicit reload forces collection.
 * The Host owns periodic refresh. Existing choices remain usable during refresh.
 */
export function useModelCatalog(
  profile: CatalogProfile,
  {
    initialCatalog,
    enabled = true,
    cache = true,
    profileReady = true,
  }: { initialCatalog?: Catalog; enabled?: boolean; cache?: boolean; profileReady?: boolean } = {},
) {
  useChatLocale();
  const lookup = modelCatalogLookupProfile(profile);
  const key = modelCatalogKey(lookup);
  const snapshot = useCallback(() => catalogCache.snapshot(key), [key]);
  useSyncExternalStore(
    catalogCache.subscribe,
    snapshot,
    snapshot,
  );
  const version = catalogCache.invalidation(key);
  const initial = useRef({ value: initialCatalog, key, version });
  if (initial.current.value !== initialCatalog)
    initial.current = { value: initialCatalog, key, version };
  const seed =
    initial.current.key === key && initial.current.version === version
      ? initialCatalog
      : undefined;
  type State = {
    key: string;
    version: number;
    catalog: Catalog | null;
    error: string;
    loading: boolean;
    localReady: boolean;
  };
  const [state, setState] = useState<State>({
    key,
    version,
    catalog: seed ?? (cache ? (catalogCache.peek(key)?.value ?? null) : null),
    error: "",
    loading: false,
    localReady: false,
  });
  const [refresh, setRefresh] = useState({ key, count: 0 });
  const handledRefresh = useRef<typeof refresh | null>(null);
  const requested = useRef<string | null>(null);
  const skipLookup = !profileReady || (!lookup.executable && lookup.node_id === "local");
  const stateCatalogRef = useRef(state.catalog);
  stateCatalogRef.current = state.catalog;
  const collectionEpoch = useRef(0);
  const bumpCollectionEpoch = useCallback(() => {
    collectionEpoch.current += 1;
  }, []);
  useEffect(() => {
    bumpCollectionEpoch();
    return () => bumpCollectionEpoch();
  }, [key, cache, version, bumpCollectionEpoch]);

  // This path cannot start SSH, a CLI or a remote refresh. It also runs while
  // the menu is closed, so a restart does not defer loading until the first click.
  useEffect(() => {
    let active = true;
    if (cache && seed) catalogCache.seed(key, seed);
    const saved = cache ? catalogCache.peek(key) : null;
    setState((previous) => ({
      key,
      version,
      catalog:
        saved?.value ??
        (previous.key === key && previous.version === version
          ? previous.catalog
          : (seed ?? null)),
      error: "",
      loading: !saved?.value && !seed,
      localReady: false,
    }));
    if (skipLookup) {
      setState(previous => ({ ...previous, loading: false, localReady: true }));
      return;
    }
    const fetcher = (_force: boolean, signal: AbortSignal) =>
      read('agent_profiles.models', { profile: JSON.parse(key), cached_only: true }, signal);
    void (cache ? catalogCache.load(key, fetcher, false, true)
      : readModelCatalogWithDeadline(signal => fetcher(false, signal)))
      .then(value => {
        if (!active) return;
        setState(previous => ({ key, version,
          catalog: cache ? (catalogCache.peek(key)?.value ?? value)
            : retainModelCatalogOptions(previous.key === key && previous.version === version ? previous.catalog ?? undefined : undefined, value),
          error: catalogError(value), loading: false, localReady: true }));
      })
      .catch((error: unknown) => {
        if (active) setState(previous => ({ ...previous, localReady: true, loading: false,
          error: error instanceof ModelCatalogTimeoutError ? error.message
            : tr("暂时无法读取模型，请重试或手动指定。", "Cannot load models. Retry or enter a model manually.") }));
      });
    return () => { active = false; };
  }, [key, seed, cache, version, skipLookup]);

  const localReady = state.key === key && state.version === version && state.localReady;
  useEffect(() => {
    const forced = refresh.key === key && refresh.count > 0 && handledRefresh.current !== refresh;
    if (skipLookup || !localReady || (!enabled && !forced)) return;
    if (!forced && requested.current === key) return;
    requested.current = key;
    const saved = cache ? catalogCache.peek(key)?.value : stateCatalogRef.current;
    if (!forced && saved && saved.source !== 'unavailable' && saved.reason === null) return;
    if (forced) handledRefresh.current = refresh;
    const epoch = ++collectionEpoch.current;
    setState(previous => ({ ...previous, loading: true }));
    const fetcher = (force: boolean, signal: AbortSignal) =>
      read('agent_profiles.models', { profile: JSON.parse(key), refresh: force }, signal);
    void (cache ? catalogCache.load(key, fetcher, forced)
      : readModelCatalogWithDeadline(signal => fetcher(forced, signal)))
      .then(value => {
        if (epoch !== collectionEpoch.current) return;
        setState(previous => ({ ...previous,
          catalog: cache ? (catalogCache.peek(key)?.value ?? value)
            : value.source === 'unavailable' && previous.catalog?.reason === null &&
              previous.catalog.cache?.identity === value.cache?.identity
              ? previous.catalog : retainModelCatalogOptions(previous.catalog ?? undefined, value),
          error: catalogError(value), loading: false }));
      })
      .catch((error: unknown) => {
        if (epoch === collectionEpoch.current) setState(previous => ({ ...previous, loading: false,
          error: error instanceof ModelCatalogTimeoutError ? error.message
            : tr("暂时无法读取模型，请重试或手动指定。", "Cannot load models. Retry or enter a model manually.") }));
      });
    // Closing a menu does not cancel its already admitted collection. Identity
    // changes, unmount and a newer explicit collection invalidate the epoch.
  }, [key, refresh, enabled, cache, version, localReady, skipLookup]);
  const current =
    state.key === key && state.version === version
      ? state
      : {
          catalog: cache
            ? (catalogCache.peek(key)?.value ?? seed ?? null)
            : (seed ?? null),
          error: "",
          loading: false,
        };
  const rawCatalog = (cache ? catalogCache.peek(key)?.value : null) ?? current.catalog;
  const normalizedCatalog = useMemo(() => normalizeCatalogEfforts(rawCatalog), [rawCatalog]);
  return {
    catalog: normalizedCatalog,
    error: current.error || (cache && catalogCache.peek(key)?.value?.cache?.refresh_error
      ? catalogError(catalogCache.peek(key)!.value) : ''),
    loading: current.loading,
    stale: cache ? (catalogCache.peek(key)?.stale ?? false) : false,
    key,
    reload: () =>
      setRefresh((previous) => ({
        key,
        count: previous.key === key ? previous.count + 1 : 1,
      })),
  };
}

export function ModelOptions({
  profile,
  remotePlatform,
  model,
  modelProvider,
  effort,
  onChange,
  disabled = false,
  profileReady = true,
  initialCatalog,
  onReload,
  onCatalogChange,
}: {
  profile: CatalogProfile;
  remotePlatform?: 'linux' | 'windows' | null;
  model: string;
  modelProvider?: string;
  effort: string;
  onChange: (model: string, effort: string, provider?: string) => void;
  disabled?: boolean;
  /** Incomplete drafts must not reach either the cache lookup RPC or the native reader. */
  profileReady?: boolean;
  initialCatalog?: Catalog;
  onReload?: () => void;
  onCatalogChange?: (catalog: Catalog | null) => void;
}) {
  useChatLocale();
  const [manual, setManual] = useState(false);
  const { catalog, error, loading, stale, key, reload } = useModelCatalog(
    profile,
    {
      initialCatalog,
      profileReady,
    },
  );
  const onCatalogChangeRef = useRef(onCatalogChange);
  onCatalogChangeRef.current = onCatalogChange;
  useEffect(() => {
    onCatalogChangeRef.current?.(catalog);
  }, [catalog]);
  const previousKey = useRef(key);
  useEffect(() => {
    if (previousKey.current !== key) setManual(false);
    previousKey.current = key;
  }, [key]);
  const choices = catalog?.models ?? [],
    route = modelProvider ?? catalog?.current_model_provider ?? undefined;
  const current =
    (model
      ? choices.find((m) => m.id === model && (!route || m.provider === route))
      : choices.find(
          (m) =>
            m.id === catalog?.current_model && (!route || m.provider === route),
        )) ?? (!model ? choices.find((m) => m.is_default) : undefined);
  const selected = choices.find(
    (m) => m.id === model && (!route || m.provider === route),
  );
  const value = manual
    ? "__manual"
    : model
      ? optionKey(selected?.provider ?? route, model)
      : "";
  const efforts = current?.reasoning_efforts ?? [],
    routes = [
      ...new Set(
        choices.map((m) => m.provider).filter((p): p is string => !!p),
      ),
    ];
  const accessReason = catalog?.reason ?? catalog?.cache?.refresh_error;
  // A failed sign-in or network check is shown even over cached models: the
  // cached list cannot be refreshed, and turns will fail the same way.
  const access = profile.provider === 'antigravity' && !loading && isAgentAccessReason(accessReason)
    ? accessReason : null;
  const modelDefaultEffort = current?.default_reasoning_effort ?? null;
  return (
    <div className="model-options">
      <div className="form-grid">
        <Field label={tr("模型", "Model")}>
          <Select
            className="select"
            disabled={disabled}
            value={value}
            onChange={(e) => {
              if (e.target.value === "__manual") {
                setManual(true);
                return;
              }
              setManual(false);
              if (!e.target.value) {
                onChange("", "");
                return;
              }
              const [provider, id] = JSON.parse(e.target.value) as [
                string,
                string,
              ];
              onChange(
                id,
                "",
                profile.provider === "dsh" ? provider || undefined : undefined,
              );
            }}
          >
            <option value="">
              {catalog?.current_model
                ? tr("跟随 Agent（", "Agent default (") + catalog.current_model + "）"
                : tr("跟随 Agent 默认", "Use agent default")}
            </option>
            {model && !selected && (
              <option value={optionKey(route, model)}>
                {model}
                {route ? " · " + route : ""}
              </option>
            )}
            {choices.map((m) => (
              <option
                key={optionKey(m.provider, m.id)}
                value={optionKey(m.provider, m.id)}
              >
                {modelOptionLabel(m)}
                {m.provider ? " · " + m.provider : ""}
              </option>
            ))}
            <option value="__manual">{tr("手动指定…", "Enter manually…")}</option>
          </Select>
        </Field>
        <Field label={tr("推理强度", "Reasoning effort")}>
          <Select
            className="select"
            disabled={disabled || !efforts.length}
            value={effort}
            onChange={(e) => onChange(model, e.target.value, modelProvider)}
          >
            <option value="">
              {!efforts.length
                ? tr("Agent 未提供强度选项", "Agent provides no reasoning levels")
                : !model && catalog?.current_reasoning_effort
                  ? tr("跟随 Agent（", "Agent default (") +
                    effortName(catalog.current_reasoning_effort, efforts) +
                    "）"
                  : modelDefaultEffort
                    ? tr("跟随模型默认（", "Model default (") +
                      effortName(modelDefaultEffort, efforts) + "）"
                    : tr("跟随模型默认", "Use model default")}
            </option>
            {effort && !efforts.some((e) => e.id === effort) && (
              <option value={effort}>{effort}</option>
            )}
            {efforts.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {current ? <p className="hint" style={{ overflowWrap: 'anywhere' }}>{modelOptionDescription(current)}</p> : null}
      {manual && (
        <div className="form-grid">
          <Field label={tr("模型名称", "Model name")}>
            <input
              className="input mono"
              value={model}
              maxLength={200}
              aria-invalid={!!model && !modelIdentifier.test(model)}
              disabled={disabled}
              onChange={(e) => onChange(e.target.value, "", route)}
            />
            {model && !modelIdentifier.test(model) ? <span className="hint">{tr('请输入有效的模型名称，可包含原生 [1m] 后缀。', 'Enter a valid model name; the native [1m] suffix is supported.')}</span> : null}
          </Field>
          {profile.provider === "dsh" && routes.length > 1 && (
            <Field label={tr("模型来源", "Model source")}>
              <Select
                className="select"
                value={route ?? ""}
                disabled={disabled}
                onChange={(e) =>
                  onChange(model, "", e.target.value || undefined)
                }
              >
                {routes.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>
      )}
      <div className="row" style={{ fontSize: 12, color: "var(--ink-3)" }}>
        <span
          className="grow"
          title={
            catalog?.checked_at
              ? tr("检查于 ", "Checked at ") + new Date(catalog.cache?.last_checked_at ?? catalog.checked_at).toLocaleString(getLocale())
              : undefined
          }
        >
          {loading
            ? choices.length
              ? choices.length + tr(" 个模型 · 更新中…", " models · Updating…")
              : tr("读取 Agent 模型…", "Loading agent models…")
            : (error && choices.length
                ? choices.length + tr(" 个模型 · 使用上次结果，更新失败：", " models · Cached results, update failed: ") + error
                : error) ||
              (catalog?.reason === 'MODEL_CATALOG_PENDING'
                ? tr("尚无已保存的模型列表，可稍后更新或手动指定。", "No saved model list yet. Reload later or enter a model manually.")
                : catalog?.reason === 'NATIVE_MODEL_CATALOG_UNAVAILABLE'
                ? tr('Antigravity 未提供独立模型目录；可使用原生默认或手动填写模型 ID。', 'Antigravity has no separate model catalog. Use the native default or enter a model ID manually.')
                : catalog?.reason
                ? tr("未读到模型列表，可重新读取或手动指定。", "Models unavailable. Reload or enter a model manually.")
                : choices.length
                  ? choices.length + tr(" 个模型", " models") + (stale ? tr(" · 上次结果", " · Cached results") : "") +
                    (catalog?.account?.signed_in
                      ? tr(" · 已登录", " · Signed in") + (catalog.account.plan ? "（" + catalog.account.plan + "）" : "")
                      : "")
                  : tr("选择 Agent 文件后读取模型。", "Choose an agent file to load models."))}
        </span>
        <Button
          small
          variant="quiet"
          disabled={disabled || !profileReady || loading}
          onClick={() => { reload(); onReload?.(); }}
        >
          {tr("重新读取", "Reload")}</Button>
      </div>
      {access ? (
        <AntigravityAccess
          reason={access}
          profile={JSON.parse(key)}
          remotePlatform={remotePlatform}
          disabled={disabled}
          onReload={() => { reload(); onReload?.(); }}
        />
      ) : null}
    </div>
  );
}
export function SessionModelSettings({
  session,
  profile,
  onChanged,
}: {
  session: Session;
  profile: Profile;
  onChanged: () => void;
}) {
  useChatLocale();
  const options = session.next_options?.options;
  const [model, setModel] = useState(
    session.next_options?.revision
      ? (options?.model ?? "")
      : (session.agent_profile?.model ?? profile.model ?? ""),
  );
  const [route, setRoute] = useState<string | undefined>(
    session.next_options?.revision
      ? (options?.model_provider ?? undefined)
      : (session.agent_profile?.runtime.model_provider ??
          profile.model_provider),
  );
  const [effort, setEffort] = useState(
    session.next_options?.revision
      ? (options?.reasoning_effort ?? "")
      : (session.agent_profile?.runtime.reasoning_effort ??
          profile.reasoning_effort ??
          ""),
  );
  const action = useAction();
  return (
    <details>
      <summary>{tr("模型与推理强度", "Model and reasoning effort")}</summary>
      <div className="stack" style={{ paddingTop: 12 }}>
        <ModelOptions
          profile={profile}
          model={model}
          modelProvider={route}
          effort={effort}
          onChange={(m, e, p) => {
            setModel(m);
            setEffort(e);
            setRoute(p);
          }}
        />
        <p className="muted" style={{ fontSize: 12 }}>
          {tr("从下一轮生效，当前回复继续使用原设置。", "Applies to the next turn. The current reply keeps its settings.")}</p>
        <ErrorNote error={action.error} />
        <Button
          small
          busy={action.busy === "options"}
          onClick={() =>
            void action
              .run(
                "options",
                () =>
                  mutate(
                    "sessions.options.set",
                    {
                      session_id: session.id,
                      expected_revision: session.next_options?.revision ?? 0,
                      options: {
                        model: model || null,
                        model_provider: route || null,
                        reasoning_effort: effort || null,
                      },
                    },
                    tr("更新会话模型", "Update conversation model"),
                  ),
                tr("已保存，将用于下一轮", "Saved for the next turn"),
              )
              .then((r) => r && onChanged())
          }
        >
          {tr("应用到下一轮", "Apply to next turn")}</Button>
      </div>
    </details>
  );
}
export function TeamModelSettings({ team }: { team: Team }) {
  useChatLocale();
  const [memberId, setMemberId] = useState(
    team.definition.supervisor_member_id,
  );
  const member =
    team.definition.members.find((m) => m.id === memberId) ??
    team.definition.members[0];
  return (
    <details className="panel" style={{ padding: 14 }}>
      <summary>{tr("编队模型设置", "Squad model settings")}</summary>
      <div className="stack" style={{ paddingTop: 12 }}>
        <Field label={tr("成员", "Member")}>
          <Select
            className="select"
            value={member.id}
            onChange={(e) => setMemberId(e.target.value)}
          >
            {team.definition.members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
              </option>
            ))}
          </Select>
        </Field>
        <TeamMemberModel
          key={member.id}
          teamId={team.definition.id}
          memberId={member.id}
          profileId={member.agent_profile_id}
        />
      </div>
    </details>
  );
}
function TeamMemberModel({
  teamId,
  memberId,
  profileId,
}: {
  teamId: string;
  memberId: string;
  profileId: string;
}) {
  useChatLocale();
  const profile = useResource("model-profile:" + profileId, (s) =>
    read("agent_profiles.get", { id: profileId }, s),
  );
  const saved = useResource("member-options:" + teamId + ":" + memberId, (s) =>
    read(
      "teams.member_options.get",
      { team_id: teamId, member_id: memberId },
      s,
    ),
  );
  const [model, setModel] = useState(""),
    [effort, setEffort] = useState(""),
    [route, setRoute] = useState<string | undefined>();
  const action = useAction();
  useEffect(() => {
    if (profile.data && saved.data) {
      setModel(
        saved.data.revision
          ? (saved.data.options.model ?? "")
          : (profile.data.model ?? ""),
      );
      setEffort(
        saved.data.revision
          ? (saved.data.options.reasoning_effort ?? "")
          : (profile.data.reasoning_effort ?? ""),
      );
      setRoute(
        saved.data.revision
          ? (saved.data.options.model_provider ?? undefined)
          : profile.data.model_provider,
      );
    }
  }, [profile.data, saved.data]);
  if (!profile.data || !saved.data)
    return <ErrorNote error={profile.error ?? saved.error} />;
  return (
    <>
      <ModelOptions
        profile={profile.data}
        model={model}
        modelProvider={route}
        effort={effort}
        onChange={(m, e, p) => {
          setModel(m);
          setEffort(e);
          setRoute(p);
        }}
      />
      <p className="muted" style={{ fontSize: 12 }}>
        {tr("用于该成员之后开始的任务，正在运行的任务不变。", "Applies to this member's future tasks. Running tasks are unchanged.")}</p>
      <ErrorNote error={action.error} />
      <Button
        small
        busy={action.busy === "options"}
        onClick={() =>
          void action
            .run(
              "options",
              () =>
                mutate(
                  "teams.member_options.set",
                  {
                    team_id: teamId,
                    member_id: memberId,
                    expected_revision: saved.data!.revision,
                    options: {
                      model: model || null,
                      model_provider: route || null,
                      reasoning_effort: effort || null,
                    },
                  },
                  tr("更新编队成员模型", "Update squad member model"),
                ),
              tr("已保存", "Saved"),
            )
            .then((r) => r && saved.reload())
        }
      >
        {tr("保存成员设置", "Save member settings")}</Button>
    </>
  );
}
