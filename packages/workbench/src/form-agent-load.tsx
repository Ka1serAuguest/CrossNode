import { MinimaxPlanHelp } from './ui-minimax-plan.tsx';
import { t as agentT, useLocale } from './lib-i18n.ts';
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  mutate,
  newId,
  read,
  toApiError,
  ApiError,
  type Data,
  type Params,
} from "./lib-api.ts";
import { useResource } from "./lib-hooks.ts";
import { providerLabel, testReason } from "./lib-labels.ts";
import type { Profile } from "./lib-types.ts";
import {
  Button,
  Dialog,
  ErrorNote,
  Field,
  Notice,
  Pill,
  useAction,
} from "./ui-kit.tsx";
import { ProviderSelect } from "./ui-agent-provider-select.tsx";
import "./styles-agent-form.css";
import {
  DraftTestPanel,
  LocalDiscovery,
  type Candidate,
} from "./form-profile-tests.tsx";
import { ModelOptions } from "./ui-model-options.tsx";
import { AgentAnimationSelect, useAgentAnimationDraft, type AgentAnimationDraft } from './ui-agent-animation-select.tsx';
import { Select } from './ui-select.tsx';

type Provider = Profile["provider"];
type Loaded = Data<"agent_profiles.load">;
type TestResult = Data<"agent_profiles.test.get">;
const LOAD_TIMEOUT_MS = 30000;

function connectionProfile(
  profile: Profile | null,
  provider: Provider,
  node_id: string,
): Params<"agent_profiles.load">["profile"] {
  if (!profile || profile.provider !== provider || profile.node_id !== node_id)
    return {
      provider,
      node_id,
      executable_args: [],
      environment_keys: [],
      web_search: "disabled",
    };
  const {
    id,
    name,
    revision,
    created_at,
    updated_at,
    archived_at,
    model,
    model_provider,
    reasoning_effort,
    subagent_policy,
    ...connection
  } = profile;
  return connection;
}

export function AgentLoaderEditor({
  profile,
  onClose,
  onDone,
  renderAdvanced,
  knownProfiles = [],
}: {
  profile: Profile | null;
  onClose: () => void;
  /** `created` is set only when a brand-new profile was registered (not on edits or reuse). */
  onDone: (id: string, created?: Profile) => void;
  renderAdvanced: (
    animation: AgentAnimationDraft,
    initial: Params<"agent_profiles.load">["profile"] | null,
  ) => ReactNode;
  knownProfiles?: readonly Profile[];
}) {
  useLocale();
  const [provider, setProvider] = useState<Provider>(
    profile?.provider ?? "claude",
  );
  const [agentId] = useState(() => profile?.id ?? newId("agent"));
  const [nodeId, setNodeId] = useState(profile?.node_id ?? "local");
  const [location, setLocation] = useState(
    profile?.executable_args[0] ?? profile?.executable ?? "",
  );
  const [name, setName] = useState(profile?.name ?? "");
  const [loadResult, setLoadResult] = useState<{ value: Loaded; identity: string } | null>(null);
  const [backgroundCatalog, setBackgroundCatalog] = useState<Data<"agent_profiles.models"> | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadStopped, setLoadStopped] = useState(false);
  const [loadError, setLoadError] = useState<ApiError | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [tested, setTested] = useState(false);
  const [modelVerified, setModelVerified] = useState(false);
  const [testModel, setTestModel] = useState("");
  const [testEffort, setTestEffort] = useState("");
  const [testRoute, setTestRoute] = useState<string | undefined>();
  const [advanced, setAdvanced] = useState(false);
  const [testing, setTesting] = useState(false);
  const sequence = useRef(0);
  const loadedIdentity = useRef("");
  const cancelLoad = useRef<(() => void) | null>(null);
  const action = useAction();
  const animation = useAgentAnimationDraft(!profile);
  const nodes = useResource("nodes", (signal) =>
    read("nodes.list", {}, signal),
  );
  const remote = nodeId !== "local";
  const node = remote ? nodes.data?.find((n) => n.id === nodeId) : null;
  const nodeDefaultLocation =
    provider === "claude"
      ? node?.remote_claude
      : provider === "codex"
        ? node?.remote_codex
        : provider === "dsh"
          ? node?.remote_dsh
          : provider === "minimax"
            ? node?.remote_minimax
            : provider === "zcode"
              ? node?.remote_zcode
              : provider === "grok"
                ? node?.remote_grok
                : undefined;
  // Only execution inputs may reload the Agent; the display name is independent.
  const identity = JSON.stringify({
    provider,
    nodeId,
    location: location.trim(),
  });
  const loaded = loadResult?.identity === identity ? loadResult.value : null;
  const key = JSON.stringify({ identity, refresh, hasDefault: !!nodeDefaultLocation });

  const loadInputsRef = useRef({
    identity,
    location,
    nodeDefaultLocation,
    nodeId,
    profile,
    provider,
    remote,
  });
  loadInputsRef.current = {
    identity,
    location,
    nodeDefaultLocation,
    nodeId,
    profile,
    provider,
    remote,
  };

  useEffect(() => {
    const inputs = loadInputsRef.current;
    const request = ++sequence.current;
    let active = true;
    const controller = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const connectionChanged = loadedIdentity.current !== inputs.identity;
    loadedIdentity.current = inputs.identity;
    if (connectionChanged) {
      setLoadResult(null);
      setBackgroundCatalog(null);
    }
    setLoadError(null);
    setLoadStopped(false);
    setTested(false);
    setModelVerified(false);
    if (connectionChanged) {
      setTestModel("");
      setTestEffort("");
      setTestRoute(undefined);
    }
    const trimmedLocation = inputs.location.trim();
    const ready = !!trimmedLocation || (inputs.remote && !!inputs.nodeDefaultLocation);
    setLoading(!!ready);
    if (!ready) return () => { controller.abort(); };
    const timer = setTimeout(() => {
      const draft = connectionProfile(inputs.profile, inputs.provider, inputs.nodeId);
      const timeout = new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => {
          controller.abort();
          reject(new ApiError("AGENT_LOAD_TIMEOUT", agentT("Agent 加载超时，可以重试或选择其他位置。", "Agent loading timed out. Retry or choose another location."), null, false));
        }, LOAD_TIMEOUT_MS);
      });
      void Promise.race([read("agent_profiles.load", {
          profile: draft,
          include_catalog: false,
          ...(trimmedLocation ? { location: trimmedLocation } : {}),
        }, controller.signal), timeout])
        .then((result) => {
          if (active && request === sequence.current) setLoadResult({ value: result, identity: inputs.identity });
        })
        .catch((error) => {
          if (active && request === sequence.current)
            setLoadError(toApiError(error));
        })
        .finally(() => {
          clearTimeout(deadline);
          if (active && request === sequence.current) setLoading(false);
        });
    }, 650);
    const cancel = () => {
      clearTimeout(timer);
      clearTimeout(deadline);
      controller.abort();
    };
    cancelLoad.current = cancel;
    return () => {
      active = false;
      cancel();
      if (cancelLoad.current === cancel) cancelLoad.current = null;
    };
  }, [key]);

  const stopLoading = () => {
    ++sequence.current;
    cancelLoad.current?.();
    setLoading(false);
    setLoadError(null);
    setLoadStopped(true);
  };

  const pick = async (kind: "agent" | "directory") => {
    const selected = await action.run("browse", () =>
      read("system.select_file", { kind }),
    );
    if (selected && !selected.cancelled && selected.path)
      setLocation(selected.path);
  };
  const adopt = (candidate: Candidate) => {
    if (!candidate.profile_draft) return;
    setProvider(candidate.provider);
    setNodeId(candidate.node_id);
    setLocation(
      candidate.profile_draft.executable_args[0] ??
        candidate.profile_draft.executable,
    );
  };
  const report = (result: TestResult) => {
    setTesting(
      !["succeeded", "failed", "unknown", "cancelled"].includes(result.state),
    );
    if (
      result.stale ||
      ["failed", "unknown", "cancelled"].includes(result.state)
    ) {
      setTested(false);
      setModelVerified(false);
    }
    if (result.state === "succeeded" && !result.stale) {
      setTested(true);
      if (result.mode === "inference" && result.model_response_verified)
        setModelVerified(true);
    }
  };
  const submit = () => {
    if (action.busy) return;
    if (!profile && loaded?.existing_profile) {
      onDone(loaded.existing_profile.id);
      return;
    }
    if (!loaded || (!profile && animation.problem)) return;
    const next: Params<"agent_profiles.create"> = {
      ...loaded.profile,
      id: agentId,
      name: name.trim() || providerLabel[provider],
      ...(!profile && animation.selection ? { animation: animation.selection } : {}),
    };
    // Test selections belong to the test, never to the saved Agent connection.
    delete next.model;
    delete next.model_provider;
    delete next.reasoning_effort;
    delete next.subagent_policy;
    // Editing the connection keeps the new-conversation defaults chosen on the profile.
    if (profile && profile.provider === next.provider) {
      if (profile.model) next.model = profile.model;
      if (profile.model && profile.model_provider) next.model_provider = profile.model_provider;
      if (profile.reasoning_effort) next.reasoning_effort = profile.reasoning_effort;
      if (profile.provider === "antigravity" && profile.subagent_policy)
        next.subagent_policy = profile.subagent_policy;
    }
    void action
      .run(
        "save",
        () =>
          profile
            ? mutate(
                "agent_profiles.update",
                {
                  id: profile.id,
                  expected_revision: profile.revision,
                  profile: next,
                },
                agentT("更新 Agent", "Update Agent"),
              )
            : mutate("agent_profiles.create", next, agentT("添加 Agent", "Add Agent")),
        agentT("Agent 已保存", "Agent saved"),
      )
      .then((result) => { if (result) { window.dispatchEvent(new Event('crossnode:animations-changed')); onDone(result.id, profile ? undefined : result); } });
  };
  if (advanced) {
    const initial = !profile && provider === "dsh"
      ? {
          ...(loaded?.profile ?? connectionProfile(null, provider, nodeId)),
          id: agentId,
          name: name.trim() || providerLabel[provider],
        }
      : null;
    return <>{renderAdvanced(animation, initial)}</>;
  }
  const testProfile = loaded
    ? {
        ...loaded.profile,
        ...(testModel ? { model: testModel } : {}),
        ...(testRoute ? { model_provider: testRoute } : {}),
        ...(testEffort ? { reasoning_effort: testEffort } : {}),
      }
    : null;
  const effectiveCatalog = loaded?.catalog.reason === 'MODEL_CATALOG_DEFERRED'
    ? (backgroundCatalog ?? loaded.catalog)
    : loaded?.catalog;
  const modelProblem =
    loaded?.profile.provider === "dsh" &&
    !testModel &&
    !effectiveCatalog?.current_model
      ? agentT("请选择本次测试使用的模型", "Choose a model for this test")
      : null;
  return (
    <Dialog
      open
      wide
      layout="fixed"
      height="lg"
      onClose={onClose}
      title={profile ? agentT("编辑 Agent", "Edit Agent") : agentT("添加 Agent", "Add Agent")}
      subHeader={
        <div
          className="row"
          aria-label={agentT("添加步骤", "Setup steps")}
          style={{ gap: 12 }}
        >
          <Pill tone={!loaded ? "wait" : "ended"}>{agentT("1 选择", "1 Choose")}</Pill>
          <span aria-hidden="true">→</span>
          <Pill tone={loaded ? "ended" : "muted"}>{agentT("2 加载", "2 Load")}</Pill>
          <span aria-hidden="true">→</span>
          <Pill tone={tested ? "accepted" : "muted"}>{agentT("3 测试（可选）", "3 Test (optional)")}</Pill>
        </div>
      }
      onSubmit={submit}
      footer={
        <>
          <span
            className="grow"
            role="status"
            style={{ fontSize: 12.5, color: "var(--ink-3)" }}
          >
            {!profile && loaded?.existing_profile
              ? agentT("这个 Agent 已登记", "This Agent is already registered")
              : loading && !loaded
                ? agentT("正在加载…", "Loading…")
                : loaded
                  ? tested
                    ? modelVerified
                      ? agentT("模型已验证", "Model verified")
                      : agentT("启动正常，模型尚未测试", "Launch verified; model not tested")
                    : agentT("已加载，测试可选", "Loaded; testing is optional")
                  : agentT("先选择 Agent", "Choose an Agent first")}
          </span>
          <Button variant="quiet" onClick={onClose}>{agentT("取消", "Cancel")}</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={
              !loaded ||
              (!profile && !loaded?.existing_profile && !!animation.problem)
            }
            busy={action.busy === "save"}
          >
            {profile
              ? agentT("保存", "Save")
              : loaded?.existing_profile
                ? agentT("打开已有档案", "Open existing profile")
                : agentT("添加 Agent", "Add Agent")}
          </Button>
        </>
      }
    >
      {loadError?.code === 'AGENT_LOAD_TIMEOUT'
        ? <Notice tone="bad" title={agentT('Agent 加载超时', 'Agent loading timed out')}
            detail={<span className="mono">AGENT_LOAD_TIMEOUT</span>}
            action={<Button small onClick={() => setRefresh(n => n + 1)}>{agentT('重新加载', 'Reload')}</Button>}>
            {agentT('等待加载结果超时，可以重试或选择其他位置。', 'Loading took too long. Retry or choose another location.')}
          </Notice>
        : <ErrorNote error={loadError ?? action.error ?? nodes.error} />}
      <div className="agent-connection-fields">
        <Field label={agentT("运行位置", "Run on")}>
          <Select
            className="select"
            value={nodeId}
            disabled={testing}
            onChange={(e) => {
              setNodeId(e.target.value);
              setLocation("");
            }}
          >
            <option value="local">{agentT("这台电脑", "This computer")}</option>
            {(nodes.data ?? []).map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
                {n.connected ? "" : agentT(" · 未连接", "· Disconnected")}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={agentT("Agent 类型", "Agent type")} group>
          <ProviderSelect
            label={agentT("Agent 类型", "Agent type")}
            value={provider}
            disabled={testing}
            onChange={(p) => {
              if (p === provider) return;
              setProvider(p);
              setLocation("");
            }}
          />
        </Field>
      </div>
      <Field label={agentT("名称", "Name")}>
        <input
          className="input"
          value={name}
          maxLength={100}
          placeholder={providerLabel[provider]}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      {!profile && !loaded?.existing_profile && <AgentAnimationSelect provider={provider} draft={animation} disabled={testing || !!action.busy} />}
      <LocalDiscovery
        compact
        disabled={testing}
        nodeId={nodeId}
        nodeName={node?.name}
        remotePlatform={node?.remote_platform}
        provider={provider}
        knownProfiles={knownProfiles}
        creating={!profile}
        autoRun={!profile && !location.trim()}
        autoAdopt={!profile && !location.trim() && !loadStopped}
        adopted={(candidate) => candidate.node_id === nodeId &&
          (candidate.executable_args[0] ?? candidate.executable) === location.trim()}
        onAdopt={adopt}
      />
      <Field label={agentT("Agent 位置", "Agent location")}>
        <input
          className="input mono"
          aria-label={agentT("Agent 位置", "Agent location")}
          value={location}
          disabled={testing}
          onChange={(e) => setLocation(e.target.value)}
          placeholder={
            remote
              ? agentT("留空读取服务器已配置的 Agent", "Leave blank to use the Agent configured on the server")
              : agentT("选择程序，或粘贴安装文件夹路径", "Choose a program or paste its installation folder")
          }
        />
      </Field>
      <div className="row wrap-row">
        {!remote && (
          <>
            <Button
              small
              disabled={testing}
              busy={action.busy === "browse"}
              onClick={() => void pick("agent")}
            >{agentT("选择程序…", "Choose program…")}</Button>
            <Button
              small
              disabled={testing}
              onClick={() => void pick("directory")}
            >{agentT("选择安装文件夹…", "Choose installation folder…")}</Button>
          </>
        )}
        <Button
          small
          variant="quiet"
          disabled={testing || loading || (!location.trim() && !nodeDefaultLocation)}
          onClick={() => setRefresh((n) => n + 1)}
        >{agentT("重新加载", "Reload")}</Button>
        <span className="grow" />
        <Button
          small
          variant="quiet"
          disabled={testing}
          onClick={() => setAdvanced(true)}
        >{agentT("高级设置", "Advanced settings")}</Button>
      </div>
      {provider === 'minimax' && <MinimaxPlanHelp />}
      {loading && <Notice tone="muted" title={agentT("正在加载 Agent…", "Loading Agent…")}
        action={<Button small onClick={stopLoading}>{agentT("停止加载", "Stop loading")}</Button>} />}
      {loadStopped && !loading && <Notice tone="muted" title={agentT("已停止加载，可重新加载或选择其他位置。", "Loading stopped. Reload or choose another location.")} />}
      {loaded && effectiveCatalog && (
        <section
          className="panel"
          style={{ padding: 16 }}
          aria-label={agentT("Agent 加载结果", "Agent load result")}
        >
          <div className="row">
            <b className="grow">
              {loaded.existing_profile && !profile
                ? loaded.existing_profile.name + agentT(" 已登记", "Registered")
                : providerLabel[provider] + agentT(" 已加载", "Loaded")}
            </b>
            <Pill tone={tested ? "accepted" : "ended"}>
              {loaded.existing_profile && !profile
                ? agentT("已登记", "Registered")
                : tested
                  ? modelVerified
                    ? agentT("模型已验证", "Model verified")
                    : agentT("启动正常", "Launch verified")
                  : agentT("待测试", "Not tested")}
            </Pill>
          </div>
          {(() => {
            const catalogReason = effectiveCatalog.reason ?? effectiveCatalog.cache?.refresh_error;
            const configIssue =
              catalogReason === 'CODEX_CONFIG_UNREADABLE' ||
              catalogReason === 'CLI_PROTOCOL_UNSUPPORTED'
                ? catalogReason
                : null;
            return (
              <>
                <p className="muted" style={{ fontSize: 12.5, margin: "8px 0 0" }}>
                  {effectiveCatalog.reason === 'MODEL_CATALOG_DEFERRED'
                    ? agentT("模型列表在后台读取，不影响添加。", "Models load in the background; you can add this Agent now.")
                    : effectiveCatalog.models.length
                    ? agentT("已读取 {0} 个模型", "Loaded {0} models", {"0": effectiveCatalog.models.length})
                    : agentT("未读取到模型列表", "No model list available")}
                  {effectiveCatalog.current_model
                    ? agentT(" · 当前默认 {0}", " · Current default: {0}", {"0": effectiveCatalog.current_model})
                    : ""}
                </p>
                {configIssue && (
                  <div style={{ marginTop: 10 }}>
                    <Notice
                      tone="bad"
                      title={
                        configIssue === 'CLI_PROTOCOL_UNSUPPORTED'
                          ? agentT("当前所选 CLI 不支持所需协议", "Selected CLI protocol unsupported")
                          : agentT("无法读取本地 Codex 配置", "Cannot read local Codex configuration")
                      }
                      detail={<span className="mono">{configIssue}</span>}
                    >
                      {testReason[configIssue]}
                    </Notice>
                  </div>
                )}
              </>
            );
          })()}
          <details style={{ marginTop: 12 }}>
            <summary>{agentT("启动详情", "Launch details")}</summary>
            <div className="stack" style={{ fontSize: 12, paddingTop: 8 }}>
              <span className="mono wrap">{loaded.profile.executable}</span>
              {loaded.profile.executable_args.map((p) => (
                <span key={p} className="mono wrap">
                  {p}
                </span>
              ))}
            </div>
          </details>
        </section>
      )}
      {loaded && testProfile && (profile || !loaded.existing_profile) && (
        <section className="stack" aria-label={agentT("Agent 测试", "Agent test")}>
          <div>
            <b>{agentT("测试 Agent", "Test Agent")}</b>
            <p className="muted" style={{ fontSize: 12.5, margin: "6px 0" }}>{agentT("这里的模型只用于本次测试。新会话的默认模型、思考强度和权限在成员档案的「概况」里直接修改。", "This model is used only for this test. Set new-conversation defaults (model, effort, permission) on the profile Overview.")}</p>
          </div>
          <ModelOptions
            profile={loaded.profile}
            remotePlatform={node?.remote_platform}
            model={testModel}
            modelProvider={testRoute}
            effort={testEffort}
            initialCatalog={loaded.catalog.reason === 'MODEL_CATALOG_DEFERRED' ? undefined : loaded.catalog}
            onCatalogChange={setBackgroundCatalog}
            disabled={testing}
            onChange={(model, effort, route) => {
              setTestRoute(route);
              setTestModel(model);
              setTestEffort(effort);
              setTested(false);
              setModelVerified(false);
            }}
          />
          <DraftTestPanel
            profile={testProfile}
            provider={provider}
            node={node}
            inferenceProblem={modelProblem}
            onResult={report}
            onActivityChange={setTesting}
            friendly
          />
        </section>
      )}
    </Dialog>
  );
}
