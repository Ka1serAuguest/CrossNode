import { t as agentT, useLocale } from './lib-i18n.ts';
import { useEffect, useId, useRef, useState } from "react";
import {
  client,
  newId,
  read,
  toApiError,
  ApiError,
  type Data,
  type Params,
} from "./lib-api.ts";
import { reloadCapabilities, useFeature } from "./lib-caps.ts";
import { createDiscoveryController, type DiscoveryJob } from "./lib-agent-discovery.ts";
import { ago } from "./lib-format.ts";
import { useNow } from "./lib-hooks.ts";
import {
  FIXTURE_DENIED,
  discoveryReason,
  errorHint,
  providerLabel,
  testReason,
  testState,
  type Tone,
} from "./lib-labels.ts";
import type { NodeRecord, Profile } from "./lib-types.ts";
import { describeAgentInstallation, recommendAgentInstallations } from "./lib-agent-installations.ts";
import './styles-agent-installations.css';
import { isAbsolutePath, lines } from "./ui-forms.tsx";
import { Button, Notice, Pill } from "./ui-kit.tsx";
import { Icon } from "./ui-icons.tsx";
import { Select } from './ui-select.tsx';
import { AntigravityAccess, isAgentAccessReason } from './ui-agent-access.tsx';
import { modelCatalogLookupProfile } from './lib-model-catalog-profile.ts';

type Provider = "claude" | "codex" | "dsh" | "antigravity" | "minimax" | "zcode" | "grok";
export type Discovery = Data<"agent_profiles.discover">;
export type Candidate = Discovery["candidates"][number];
export type DraftProfile = Params<"agent_profiles.test.start">["profile"];
type TestRecord = Data<"agent_profiles.test.get">;
type Mode = "configuration" | "inference";

const TERMINAL = new Set(["succeeded", "failed", "unknown", "cancelled"]);
const CONFIGURATION_TIMEOUT_MS = 60000;
const waitLabel = (ms: number | null) =>
  ms === null
    ? agentT("不限时", "No time limit")
    : ms < 60000
      ? ms / 1000 + agentT(" 秒", "s")
      : ms / 60000 + agentT(" 分钟", "min");

function DeniedOr({ error }: { error: ApiError }) {
  useLocale();
  if (error.code === "SCOPE_DENIED")
    return (
      <Notice
        tone="muted"
        title={agentT("验收范围限制", "Preview scope restriction")}
        detail={<span className="mono">SCOPE_DENIED</span>}
      >
        {FIXTURE_DENIED}
      </Notice>
    );
  return (
    <Notice
      tone={error.uncertain ? "unknown" : "bad"}
      title={error.uncertain ? agentT("结果未确认", "Outcome unconfirmed") : agentT("请求未完成", "Request incomplete")}
      detail={
        <>
          <span className="mono">{error.code}</span> · {error.message}
        </>
      }
    >
      {errorHint[error.code] ?? agentT("后端拒绝了这个请求。", "The backend rejected this request.")}
    </Notice>
  );
}

/* ---------- device discovery ---------- */

/** Discovery updates never write to the draft; only an explicit selection does. */
export function LocalDiscovery({
  provider,
  nodeId = 'local',
  nodeName,
  remotePlatform,
  autoRun,
  autoAdopt = false,
  creating = false,
  adopted,
  onAdopt,
  compact = false,
  disabled = false,
  knownProfiles = [],
}: {
  provider: Provider;
  nodeId?: string;
  nodeName?: string;
  remotePlatform?: 'linux' | 'windows';
  autoRun: boolean;
  autoAdopt?: boolean;
  creating?: boolean;
  adopted: (candidate: Candidate) => boolean;
  onAdopt: (candidate: Candidate) => void;
  compact?: boolean;
  disabled?: boolean;
  knownProfiles?: readonly Profile[];
}) {
  useLocale();
  const feature = useFeature('local_agent_discovery');
  const jobsFeature = useFeature('agent_discovery_jobs');
  const [job, setJob] = useState<DiscoveryJob<Discovery> | null>(null);
  const [result, setResult] = useState<Discovery | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [directories, setDirectories] = useState('');
  const [locationsOpen, setLocationsOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [otherInstallationsOpen, setOtherInstallationsOpen] = useState(false);
  const otherInstallationsId = useId();
  const controller = useRef<ReturnType<typeof createDiscoveryController<Discovery>> | null>(null);
  const currentKey = nodeId + ':' + provider;
  const keyRef = useRef(currentKey);
  keyRef.current = currentKey;
  const live = useRef(false);
  const remote = nodeId !== 'local';
  const jobs = jobsFeature.flag === true;
  const scanProvider = jobs ? undefined : provider;
  const available = jobs || (!remote && feature.flag === true);
  const dirs = lines(directories);
  const dirProblem = dirs.some((d) =>
    !isAbsolutePath(d) ||
    (remote && (remotePlatform === 'windows' ? !/^[A-Za-z]:[\\/]/.test(d) : !d.startsWith('/'))),
  )
    ? remote
      ? agentT("请输入服务器上的绝对目录", "Enter an absolute directory on the server")
      : agentT("请输入完整的安装目录", "Enter the full installation directory")
    : null;
  const run = (extra = dirs, search: 'standard' | 'expanded' = 'standard', refresh = true) => {
    if (!controller.current) return;
    setBusy(true);
    setStopped(false);
    setError(null);
    controller.current.start({
      node_id: nodeId,
      ...(scanProvider ? { providers: [scanProvider] } : {}),
      ...(extra.length ? { additional_directories: extra } : {}),
      search,
      refresh,
    });
  };
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    setDirectories('');
    setLocationsOpen(false);
    setPicking(false);
  }, [nodeId]);
  const autoRunRef = useRef(autoRun);
  autoRunRef.current = autoRun;
  useEffect(() => setOtherInstallationsOpen(false), [nodeId, provider]);
  useEffect(() => {
    setResult(null);
    setJob(null);
    setError(null);
    setStopped(false);
    setBusy(false);
    if (!available) return;
    const control = createDiscoveryController<Discovery>(
      {
        start: async (params) => {
          if (jobs) return read('agent_profiles.discovery.start', params);
          const report = await read('agent_profiles.discover', {
            providers: params.providers,
            additional_directories: params.additional_directories,
          });
          return {
            scan_id: 'legacy-local',
            node_id: 'local',
            state: 'completed',
            report,
            error: null,
            updated_at: report.checked_at,
            cached: false,
          };
        },
        get: (scan_id, signal) => read('agent_profiles.discovery.get', { scan_id }, signal),
        cancel: (scan_id) => read('agent_profiles.discovery.cancel', { scan_id }),
      },
      {
        job: (next) => {
          setJob(next);
          setResult(next.report);
          setBusy(next.state === 'running');
          setStopped(next.state === 'cancelled');
          if (next.error) setError(new ApiError(next.error.code, next.error.message, null, false));
        },
        error: (caught) => {
          setError(toApiError(caught));
          setBusy(false);
        },
      },
    );
    controller.current = control;
    if (autoRunRef.current) {
      setBusy(true);
      control.start({ node_id: nodeId, ...(scanProvider ? { providers: [scanProvider] } : {}), refresh: false });
    }
    return () => {
      control.dispose();
      if (controller.current === control) controller.current = null;
    };
  }, [nodeId, scanProvider, available, jobs]);
  const stop = () => {
    controller.current?.cancel();
    setBusy(false);
    setStopped(true);
  };
  // A chosen installation no longer needs a background filesystem scan to
  // compete with loading its configuration on the same SSH connection.
  useEffect(() => {
    if (!autoRun) {
      controller.current?.cancel();
      setBusy(false);
      setStopped(true);
    }
  }, [autoRun]);
  const pickDirectory = async () => {
    const capturedKey = currentKey;
    setPicking(true);
    try {
      const selected = await read('system.select_file', { kind: 'directory' });
      if (!live.current || keyRef.current !== capturedKey || selected.cancelled || !selected.path)
        return;
      const extra = [...new Set([...dirs, selected.path])];
      setDirectories(extra.join('\n'));
      run(extra);
    } catch (caught) {
      if (live.current && keyRef.current === capturedKey) setError(toApiError(caught));
    } finally {
      if (live.current && keyRef.current === capturedKey) setPicking(false);
    }
  };
  const autoAdoptedKey = useRef('');
  const onAdoptRef = useRef(onAdopt);
  onAdoptRef.current = onAdopt;
  // Defensive node check keeps stale/incorrect remote results out of the form.
  const mine =
    result?.node_id === nodeId
      ? result.candidates.filter((c) => c.provider === provider && c.node_id === nodeId)
      : [];
  const usable = mine.filter((c) => c.supported && c.profile_draft);
  const unusable = mine.filter((c) => !c.supported || !c.profile_draft);
  const complete = job?.state === 'completed' && !!result && result.scan.complete !== false && !result.scan.truncated;
  const incomplete = job?.state === 'completed' && !!result && !complete;
  const ranked = recommendAgentInstallations(usable, knownProfiles, { creating });
  // A partial scan is useful evidence, but it is not enough to recommend one installation.
  const recommended = complete && !busy && !error && !stopped ? ranked.recommended : null;
  const selectedInstallation = usable.find(candidate => adopted(candidate));
  const primaryInstallation = selectedInstallation ?? recommended;
  const otherInstallations = usable.filter(candidate => candidate.candidate_id !== primaryInstallation?.candidate_id);
  useEffect(() => {
    if (!autoAdopt || !available || disabled || selectedInstallation || !recommended) return;
    if (autoAdoptedKey.current === currentKey) return;
    autoAdoptedKey.current = currentKey;
    onAdoptRef.current(recommended);
  }, [autoAdopt, available, disabled, selectedInstallation, recommended, currentKey]);
  if (feature.loading || jobsFeature.loading) return null;
  if (!available)
    return (
      <div className="disc" data-state="off">
        <div className="disc-head">
          <Icon name="search" size={16} />
          <b className="grow">{agentT("发现 Agent", "Discover Agents")}</b>
          <Pill tone="muted">{agentT("暂不可用", "Unavailable")}</Pill>
        </div>
        <span className="disc-note">
          {jobsFeature.error
            ? <Button small icon="refresh" onClick={() => void reloadCapabilities()}>{agentT("重新读取后端能力", "Retry capability check")}</Button>
            : remote ? agentT("更新后端后可自动查找服务器上的 Agent。", "Update the backend to discover Agents on the server.") : agentT("可先选择 Agent 程序或安装文件夹。", "Choose an Agent program or installation folder.")}
        </span>
      </div>
    );
  const installationCard = (candidate: Candidate) => {
    const description = describeAgentInstallation(candidate, knownProfiles);
    const preferred = candidate.candidate_id === recommended?.candidate_id;
    const chosen = adopted(candidate);
    const location = candidate.executable_args[0] ?? candidate.executable ?? '';
    return (
      <div key={candidate.candidate_id} className="disc-item disc-installation" role="listitem"
        data-candidate-id={candidate.candidate_id} data-picked={chosen ? '1' : '0'}
        data-recommended={preferred ? '1' : undefined}>
        <div className="grow stack tight" style={{ gap: 4, minWidth: 0 }}>
          <div className="disc-installation-heading">
            <b>{candidate.name}{candidate.version ? ` · ${candidate.version}` : ''}</b>
            {preferred && <Pill tone="active">{agentT("推荐", "Recommended")}</Pill>}
            {candidate.update_detected && <span className="disc-note">{agentT("已更新", "Updated")}</span>}
          </div>
          <div className="disc-installation-origin">
            <span>{description.originLabel}</span>
            {description.detail && <span className="disc-note">· {description.detail}</span>}
            {description.registered && <span className="disc-note">{agentT("· 已登记", "· Registered")}</span>}
          </div>
          {/* Origin detail is shown inline beside originLabel for compact scan readability. */}
          <details className="disc-installation-location">
            <summary>{agentT("查看位置", "View location")}</summary>
            <code>{location}</code>
          </details>
        </div>
        {chosen ? <Pill tone="ended">{agentT("已选择", "Selected")}</Pill> : (
          <Button small disabled={disabled} onClick={() => onAdopt(candidate)}>{agentT("加载", "Load")}</Button>
        )}
      </div>
    );
  };
  return (
    <section
      className="disc"
      aria-label={agentT("Agent 发现结果", "Agent discovery results")}
      data-state={busy ? 'busy' : usable.length ? 'found' : 'idle'}
    >
      <div className="disc-head" style={{ flexWrap: 'wrap' }}>
        <Icon name="search" size={16} />
        <b className="grow">{remote ? nodeName || agentT("服务器", "Server") : agentT("本机", "This computer")} Agent</b>
        <span className="disc-meta" role="status">
          {busy
            ? job?.cached
              ? agentT("已有记录 · 正在复查…", "Found previously · Checking…")
              : agentT("正在查找…", "Searching…")
            : stopped
              ? agentT("已停止查找", "Discovery stopped")
              : error
                ? agentT("检查未完成", "Check incomplete")
                : usable.length
                  ? agentT("发现 {0} 处安装", "Found {0} installations", {"0": usable.length})
                  : ''}
        </span>
        {busy && (
          <Button small variant="quiet" onClick={stop}>{agentT("停止", "Stop")}</Button>
        )}
        <Button
          small
          variant="quiet"
          icon="refresh"
          disabled={disabled}
          onClick={() => run(dirProblem ? [] : dirs)}
        >{agentT("重新扫描", "Scan again")}</Button>
      </div>
      {error ? (
        error.code === 'SCOPE_DENIED' ? (
          <DeniedOr error={error} />
        ) : (
          <Notice tone="muted" title={agentT("暂时无法检查该设备", "Cannot check this device right now")} detail={error.message} />
        )
      ) : null}
      {usable.length ? (
        <>
          <div className="disc-list" role="list">
            {primaryInstallation ? installationCard(primaryInstallation) : usable.map(installationCard)}
          </div>
          {primaryInstallation && otherInstallations.length > 0 && (
            <div className="disc-installation-others">
              <Button small variant="quiet" aria-expanded={otherInstallationsOpen}
                aria-controls={otherInstallationsOpen ? otherInstallationsId : undefined}
                onClick={() => setOtherInstallationsOpen(!otherInstallationsOpen)}>
                {agentT("其他安装（{0}）", "Other installations ({0})", {"0": otherInstallations.length})}
              </Button>
              {otherInstallationsOpen && (
                <div id={otherInstallationsId} className="disc-list" role="list" aria-label={agentT("其他安装", "Other installations")}>
                  {otherInstallations.map(installationCard)}
                </div>
              )}
            </div>
          )}
        </>
      ) : !busy && !error && !stopped && complete ? (
        <span className="disc-note">{agentT("在已检查的位置未发现", "Not found in the locations checked")}{providerLabel[provider]}。</span>
      ) : null}
      {unusable.map((candidate) => (
        <div className="disc-item" key={candidate.candidate_id}>
          <span className="grow stack tight" style={{ minWidth: 0 }}>
            <b>{candidate.name}</b>
            <span className="mono ellipsis">{candidate.detected_paths[0]}</span>
            <span className="disc-note">
              {discoveryReason[candidate.reason] ?? agentT("发现安装目录，尚未准备好", "Installation found, not ready yet")}
            </span>
          </span>
          <Pill tone="muted">{agentT("待准备", "Needs setup")}</Pill>
        </div>
      ))}
      {incomplete && !busy && (
        <span className="disc-note">{agentT("部分位置未能检查，可补充安装目录后重试。", "Some locations could not be checked. Add an installation directory and retry.")}</span>
      )}
      <div className="row wrap-row">
        {jobs && (
          <Button
            small
            variant="quiet"
            disabled={disabled || !!dirProblem}
            onClick={() => run(dirs, 'expanded')}
          >{agentT("扩大搜索", "Search more locations")}</Button>
        )}
        <Button
          small
          variant="quiet"
          disabled={disabled}
          onClick={() => setLocationsOpen(!locationsOpen)}
          aria-expanded={locationsOpen}
        >{agentT("补充位置", "Add location")}</Button>
        {!remote && (
          <Button
            small
            variant="quiet"
            disabled={disabled}
            busy={picking}
            onClick={() => void pickDirectory()}
          >{agentT("选择文件夹…", "Choose folder…")}</Button>
        )}
      </div>
      {locationsOpen && (
        <div className="disc-manual">
          <textarea
            className="textarea mono"
            value={directories}
            onChange={(e) => setDirectories(e.target.value)}
            placeholder={
              remote
                ? agentT("每行一个服务器目录，例如 /home/dev/agents", "One server directory per line, e.g. /home/dev/agents")
                : agentT("每行一个安装目录，例如 D:\\Tools\\agents", "One installation directory per line, e.g. D:\\Tools\\agents")
            }
            aria-label={agentT("补充安装目录", "Additional installation directories")}
            disabled={disabled}
            style={{ minHeight: 56 }}
          />
          <div className="row">
            <span className="grow disc-note">{dirProblem}</span>
            <Button
              small
              disabled={disabled || !dirs.length || !!dirProblem}
              onClick={() => run(dirs)}
            >{agentT("查找", "Find")}</Button>
          </div>
        </div>
      )}
    </section>
  );
}

/* ---------- inherited remote executable ---------- */

/** What an empty executable field actually means, so the user never has to guess from a placeholder. */
export function InheritedExecutable({
  provider,
  remote,
  node,
  executable,
}: {
  provider: Provider;
  remote: boolean;
  node: NodeRecord | null | undefined;
  executable: string;
}) {
  useLocale();
  if (executable.trim()) return null;
  if (!remote)
    return (
      <div className="inherit" data-tone="wait">{agentT("本机没有默认路径：用上方自动发现填入，或手动填写可执行文件的绝对路径。", "No local default path. Use discovery above or enter the absolute executable path.")}</div>
    );
  if (!node)
    return (
      <div className="inherit" data-tone="wait">{agentT("正在读取节点登记的路径…", "Reading the node's registered paths…")}</div>
    );
  const path =
    provider === "claude"
      ? node.remote_claude
      : provider === "codex"
        ? node.remote_codex
        : provider === 'dsh'
          ? node.remote_dsh
          : provider === 'minimax'
            ? node.remote_minimax
            : provider === 'zcode'
              ? node.remote_zcode
              : provider === 'grok'
                ? node.remote_grok
                : undefined;
  const user = node.execution_user ?? node.username;
  if (!path)
    return (
      <div className="inherit" data-tone="bad">{agentT("节点「", "Node “")}{node.name}{agentT("」没有登记", "” has no registered")}{providerLabel[provider]}{" "}{agentT("路径：留空时测试和启动都会被拒绝。请填写可执行文件，或先编辑节点。", " path. Enter an executable or edit the node before testing or launching.")}</div>
    );
  return (
    <div className="inherit">
      <span className="inherit-k">{agentT("留空 → 继承节点路径", "Blank → inherit node path")}</span>
      <span className="mono">{path}</span>
      <span className="inherit-k">{agentT("运行用户", "Run as")}</span>
      <span className="mono">
        {user}
        {user !== node.username ? (
          <span className="muted">{agentT("（SSH 登录", "(SSH login")}{node.username}{agentT("，用 runuser 切换）", ", switched with runuser)")}</span>
        ) : null}
      </span>
      <span className="inherit-foot">{agentT("来自节点「", "From node “")}{node.name}」 r{node.revision}{" "}{agentT("的登记配置；保存前测试会由后端解析并返回实际使用的路径与用户。", "'s configuration. A pre-save test resolves the effective path and user.")}</span>
    </div>
  );
}

/* ---------- draft connection tests ---------- */

interface Run {
  id: string;
  mode: Mode;
  /** Canonical request: the form must still produce exactly this to keep the result. */
  key: string;
  params: Params<"agent_profiles.test.start">;
  startedAt: number;
  record?: TestRecord;
  /** start() had no confirmed answer: look up the original ID, never mint a new one. */
  unconfirmed?: ApiError;
  error?: ApiError;
  polling: boolean;
}

function verdict(run: Run, formChanged: boolean): [string, Tone, string] {
  const r = run.record;
  if (!r) {
    if (run.unconfirmed) return [agentT("提交结果未确认", "Submission unconfirmed"), "unknown", ""];
    if (run.error)
      return run.error.code === "SCOPE_DENIED"
        ? [agentT("验收范围限制", "Preview scope restriction"), "muted", ""]
        : [agentT("没有开始", "Not started"), "bad", ""];
    return [agentT("提交中", "Submitting"), "active", ""];
  }
  if (formChanged || r.stale)
    return [
      agentT("结果已失效", "Result outdated"),
      "muted",
      formChanged
        ? agentT("表单在测试后已修改，这个结果不再代表当前配置。请重新测试。", "The form changed after testing. Run the test again for the current configuration.")
        : agentT("节点配置在测试后发生了变化（stale）。请重新测试。", "Node configuration changed after testing. Run the test again."),
    ];
  if (!TERMINAL.has(r.state))
    return [testState[r.state]?.[0] ?? r.state, "active", ""];
  if (
    r.state === "succeeded" &&
    r.mode === "inference" &&
    r.model_response_verified
  )
    return [agentT("模型调用测试通过", "Model call verified"), "accepted", agentT("已收到模型回复。", "Model response received.")];
  if (r.state === "succeeded" && r.mode === "configuration")
    return [
      agentT("CLI 检查通过，模型尚未测试", "CLI verified; model not tested"),
      "ended",
      agentT("SSH 已连、版本可读、退出 0 都不等于模型可用。需要确认账号与模型时，再发起一次真实调用测试。", "SSH, version checks and exit code 0 do not verify model access. Run a model call to verify the account and model."),
    ];
  if (r.state === "unknown")
    return [
      r.reason === "TEST_TIMEOUT" ? agentT("等待超时，结果未确认", "Timed out; outcome unconfirmed") : agentT("结果未知", "Outcome unknown"),
      "unknown",
      agentT("尚未确认模型结果，不会自动重试。可按原编号查询。", "Model outcome is unconfirmed. Query the original request; no automatic retry."),
    ];
  if (r.state === "cancelled") return [agentT("已取消", "Cancelled"), "muted", ""];
  return [agentT("测试失败", "Test failed"), "bad", ""];
}

/**
 * Tests the current, unsaved form. `configuration` only resolves the executable and runs a
 * controlled --version check; `inference` makes one minimal real model call when clicked.
 * Saving the form never triggers either.
 */
export function DraftTestPanel({
  profile,
  problem,
  inferenceProblem,
  provider,
  node,
  onResult,
  onActivityChange,
  friendly = false,
}: {
  profile: DraftProfile;
  problem?: string | null;
  inferenceProblem?: string | null;
  provider: Provider;
  node: NodeRecord | null | undefined;
  onResult?: (record: TestRecord) => void;
  onActivityChange?: (active: boolean) => void;
  friendly?: boolean;
}) {
  useLocale();
  const feature = useFeature("agent_draft_connection_tests");
  const [run, setRun] = useState<Run | null>(null);
  const [inferenceTimeout, setInferenceTimeout] = useState<number | null>(
    300000,
  );
  const [busy, setBusy] = useState<string | null>(null);
  const now = useNow(1000);
  const live = useRef<string | null>(null);
  const remote = profile.node_id !== "local";
  const nodeDown = remote && (!node || !node.connected);
  // Display names and waiting preferences do not change the tested connection.
  const { name: _name, ...testConfiguration } = profile;
  const keyFor = (mode: Mode) =>
    JSON.stringify({ profile: testConfiguration, mode });
  const formChanged = !!run && run.key !== keyFor(run.mode);
  const resultCallbacks = useRef({ onResult, onActivityChange });
  resultCallbacks.current = { onResult, onActivityChange };
  const projectedRecord = !formChanged ? run?.record : undefined;
  const projectedActive = !!run && (busy === "start" ||
    (run.record ? !TERMINAL.has(run.record.state) : !run.unconfirmed && !run.error));

  useEffect(() => () => void (live.current = null), []);
  useEffect(() => {
    if (projectedRecord) resultCallbacks.current.onResult?.(projectedRecord);
  }, [projectedRecord]);
  useEffect(() => {
    resultCallbacks.current.onActivityChange?.(projectedActive);
  }, [projectedActive]);

  const poll = (id: string) => {
    live.current = id;
    let delay = 1000;
    const step = async () => {
      if (live.current !== id) return;
      try {
        const record = await read("agent_profiles.test.get", { id });
        if (live.current !== id) return;
        setRun((prev) =>
          prev && prev.id === id
            ? {
                ...prev,
                record,
                error: undefined,
                unconfirmed: undefined,
                polling: !TERMINAL.has(record.state),
              }
            : prev,
        );
        if (TERMINAL.has(record.state)) return;
        delay = 1000;
      } catch (caught) {
        if (live.current !== id) return;
        const failure = toApiError(caught);
        setRun((prev) =>
          prev && prev.id === id ? { ...prev, error: failure } : prev,
        );
        if (failure.code === "SCOPE_DENIED" || failure.code === "NOT_FOUND") {
          setRun((prev) =>
            prev && prev.id === id ? { ...prev, polling: false } : prev,
          );
          return;
        }
        delay = Math.min(8000, delay * 2);
      }
      setTimeout(() => void step(), delay);
    };
    setTimeout(() => void step(), delay);
  };

  const submit = async (next: Run) => {
    setBusy("start");
    setRun({
      ...next,
      error: undefined,
      unconfirmed: undefined,
      polling: true,
    });
    try {
      const record = await client.call(
        "agent_profiles.test.start",
        next.params,
      );
      setRun({ ...next, record, polling: !TERMINAL.has(record.state) });
      if (!TERMINAL.has(record.state)) poll(next.id);
    } catch (caught) {
      const failure = toApiError(caught, next.id, true);
      setRun(
        failure.uncertain
          ? { ...next, error: undefined, unconfirmed: failure, polling: false }
          : { ...next, unconfirmed: undefined, error: failure, polling: false },
      );
    } finally {
      setBusy(null);
    }
  };

  const start = (mode: Mode) => {
    const id = newId("agtest");
    const params: Params<"agent_profiles.test.start"> = {
      id,
      profile,
      mode,
      timeout_ms:
        mode === "configuration" ? CONFIGURATION_TIMEOUT_MS : inferenceTimeout,
      ...(mode === "inference" ? { confirm_model_call: true } : {}),
    };
    void submit({
      id,
      mode,
      key: keyFor(mode),
      params,
      startedAt: Date.now(),
      polling: true,
    });
  };

  /** Reconcile an unconfirmed start by its original ID. Never creates a second model call. */
  const lookup = async () => {
    if (!run) return;
    setBusy("lookup");
    try {
      const record = await read("agent_profiles.test.get", { id: run.id });
      setRun({
        ...run,
        record,
        unconfirmed: undefined,
        error: undefined,
        polling: !TERMINAL.has(record.state),
      });
      if (!TERMINAL.has(record.state)) poll(run.id);
    } catch (caught) {
      const failure = toApiError(caught);
      // NOT_FOUND proves the original start was never accepted; anything else stays unconfirmed.
      setRun(
        failure.code === "NOT_FOUND"
          ? { ...run, unconfirmed: undefined, error: failure }
          : { ...run, error: failure },
      );
    } finally {
      setBusy(null);
    }
  };

  const cancel = async () => {
    if (!run) return;
    setBusy("cancel");
    try {
      const record = await client.call("agent_profiles.test.cancel", {
        id: run.id,
      });
      setRun((prev) =>
        prev && prev.id === run.id ? { ...prev, record } : prev,
      );
    } catch (caught) {
      setRun((prev) =>
        prev && prev.id === run.id
          ? { ...prev, error: toApiError(caught) }
          : prev,
      );
    } finally {
      setBusy(null);
    }
  };

  if (feature.loading) return null;
  const unavailable = feature.flag === true ? null
    : feature.error ? agentT("暂时无法读取后端能力。", "Could not read backend capabilities.")
    : feature.flag === false ? agentT("后端不支持保存前测试。", "The backend does not support testing before saving.")
    : agentT("后端未声明保存前测试能力。", "The backend does not advertise pre-save tests.");
  const blocker =
    unavailable ??
    problem ??
    (!remote && !profile.executable
      ? agentT("本机测试需要可执行文件：先用自动发现填入，或手动填写绝对路径。", "Local tests require an executable. Use discovery or enter its absolute path.")
      : null) ??
    (nodeDown
      ? agentT("运行节点未连接：先到「节点」连接，测试不会替你连接或换账号。", "Execution node disconnected. Connect in Nodes first; testing does not connect or switch accounts.")
      : null);
  const running =
    !!run &&
    (busy === "start" ||
      (run.record
        ? !TERMINAL.has(run.record.state)
        : !run.unconfirmed && !run.error));
  const [title, tone, explain] = run
    ? verdict(run, formChanged)
    : ["", "muted" as Tone, ""];
  const r = run?.record;
  // The clock only runs while a record is in flight; a rejected start never began.
  const timed = !!run && (!!r || busy === "start");
  const elapsed =
    run && timed
      ? Math.max(
          0,
          Math.round(
            ((r && TERMINAL.has(r.state) ? Date.parse(r.updated_at) : now) -
              run.startedAt) /
              1000,
          ),
        )
      : 0;
  return (
    <section className="dtest" aria-label={agentT("保存前测试", "Pre-save test")}>
      <div className="dtest-head">
        <b className="grow">{friendly ? agentT("连接测试", "Connection test") : agentT("保存前测试当前草稿", "Test the current draft before saving")}</b>
      </div>
      <div className="dtest-modes">
        <div className="dtest-mode">
          <span className="dtest-mode-t">
            <Icon name="terminal" size={15} />{" "}
            {friendly ? agentT("启动检查", "Launch check") : agentT("CLI 配置检查", "CLI configuration check")}
          </span>
          <span className="dtest-mode-d">{agentT("检查程序能否启动。", "Check whether the program can start.")}</span>
          <Button
            small
            icon="shield"
            disabled={!!blocker || running}
            busy={busy === "start" && run?.mode === "configuration"}
            onClick={() => start("configuration")}
          >
            {friendly ? agentT("检查启动", "Check launch") : agentT("检查 CLI", "Check CLI")}
          </Button>
        </div>
        <div className="dtest-mode" data-kind="inference">
          <span className="dtest-mode-t">
            <Icon name="send" size={15} />{agentT("真实模型调用", "Live model call")}</span>
          <span className="dtest-mode-d">{agentT("发送一次简短请求，可能消耗额度。", "Send a short request. This may use quota.")}</span>
          <label className="field">
            <span className="field-label">{agentT("等待时间", "Timeout")}</span>
            <Select
              className="select"
              aria-label={agentT("模型测试等待时间", "Model test timeout")}
              value={
                inferenceTimeout === null
                  ? "unlimited"
                  : String(inferenceTimeout)
              }
              disabled={running}
              onChange={(e) =>
                setInferenceTimeout(
                  e.target.value === "unlimited"
                    ? null
                    : Number(e.target.value),
                )
              }
            >
              {[120000, 300000, 600000, 1800000].map((ms) => (
                <option key={ms} value={ms}>
                  {waitLabel(ms)}
                </option>
              ))}
              <option value="unlimited">{agentT("不限时", "No time limit")}</option>
            </Select>
          </label>
          <Button
            small
            icon="send"
            disabled={!!blocker || !!inferenceProblem || running}
            onClick={() => start("inference")}
          >{agentT("模型调用测试", "Test model call")}</Button>
        </div>
      </div>
      {blocker || inferenceProblem ? <span className="dtest-block">{blocker ?? inferenceProblem}</span> : null}
      {feature.error && feature.flag !== true ? (
        <Button small icon="refresh" onClick={() => void reloadCapabilities()}>{agentT("重新读取后端能力", "Retry capability check")}</Button>
      ) : null}
      {run ? (
        <div
          className="dtest-result"
          data-tone={tone}
          data-stale={formChanged || r?.stale ? "1" : "0"}
        >
          <div className="row wrap-row">
            <Pill tone={tone} large>
              {title}
            </Pill>
            <span className="grow muted" style={{ fontSize: 12 }}>
              {run.mode === "inference" ? agentT("真实模型调用", "Live model call") : agentT("CLI 配置检查", "CLI configuration check")}{agentT("·\r\n              编号", "· ID")}<span className="mono">{run.id}</span>
              {timed ? " · " + elapsed + agentT(" 秒", "s") : ""}
              {r && !TERMINAL.has(r.state)
                ? agentT(" / 等待", "/ timeout") +
                  waitLabel(
                    run.params.timeout_ms ??
                      (run.params.timeout_ms === null ? null : 300000),
                  )
                : ""}
            </span>
            {r && !TERMINAL.has(r.state) && r.state !== "cancelling" ? (
              <Button
                small
                variant="danger"
                icon="stop"
                busy={busy === "cancel"}
                onClick={() => void cancel()}
              >{agentT("取消测试", "Cancel test")}</Button>
            ) : null}
          </div>
          {r && !TERMINAL.has(r.state) ? (
            <Progress state={r.state} mode={run.mode} />
          ) : null}
          {explain ? <span className="dtest-explain">{explain}</span> : null}
          {run.unconfirmed ? (
            <Notice
              tone="unknown"
              title={agentT("提交没有收到确认", "Submission not acknowledged")}
              detail={
                <>
                  <span className="mono">{run.unconfirmed.code}</span> ·{" "}
                  {run.unconfirmed.message}
                </>
              }
              action={
                <Button
                  small
                  icon="search"
                  busy={busy === "lookup"}
                  onClick={() => void lookup()}
                >{agentT("按原编号查询", "Query original request")}</Button>
              }
            >{agentT("测试可能已经开始，可查询原编号", "The test may have started. You can query its original ID ")}{" "}
              <span className="mono">{run.id}</span>{" "}{agentT("；也可以继续添加 Agent 或手动发起新的测试。", "; you can also add the Agent or start a new test manually.")}</Notice>
          ) : null}
          {run.error ? (
            run.error.code === "NOT_FOUND" && !r ? (
              <Notice
                tone="muted"
                title={agentT("后端没有这个编号的记录", "No backend record for this request ID")}
                action={
                  <Button
                    small
                    icon="refresh"
                    disabled={formChanged || busy !== null}
                    onClick={() => void submit(run)}
                  >{agentT("用同一编号重新提交", "Resubmit with the same ID")}</Button>
                }
              >{agentT("原请求未被受理。用同一编号和同一草稿重新提交是幂等的：后端只会受理一次。", "The original request was not accepted. Resubmitting the same draft and ID is idempotent.")}{formChanged ? agentT("表单已修改，请改为发起新测试。", "The form changed. Start a new test.") : ""}
              </Notice>
            ) : (
              <DeniedOr error={run.error} />
            )
          ) : null}
          {r ? (
            <details>
              <summary>{agentT("测试详情", "Test details")}</summary>
              <TestFacts record={r} />
            </details>
          ) : null}
          {r && !formChanged && profile.provider === "antigravity" && isAgentAccessReason(r.reason) ? (
            <AntigravityAccess
              reason={r.reason}
              profile={{
                ...modelCatalogLookupProfile(profile as unknown as Parameters<typeof modelCatalogLookupProfile>[0]),
                executable: r.resolved_executable,
              } as Parameters<typeof AntigravityAccess>[0]["profile"]}
              remotePlatform={node?.remote_platform}
              disabled={busy !== null}
              onReload={() => start("configuration")}
            />
          ) : null}
          {r && r.state === "unknown" ? (
            <div className="row">
              <Button
                small
                icon="search"
                busy={busy === "lookup"}
                onClick={() => void lookup()}
              >{agentT("按原编号再查一次", "Query original request again")}</Button>
            </div>
          ) : null}
        </div>
      ) : (
        <span className="dtest-explain">{agentT("测试可选，添加前可随时检查。", "Testing is optional; you can check before adding.")}</span>
      )}
    </section>
  );
}

function Progress({ state, mode }: { state: string; mode: Mode }) {
  useLocale();
  const steps =
    mode === "inference"
      ? ["accepted", "checking", "running"]
      : ["accepted", "checking"];
  const names: Record<string, string> = {
    accepted: agentT("受理", "Accepted"),
    checking: agentT("检查 CLI", "Check CLI"),
    running: agentT("等待模型", "Waiting for model"),
  };
  const at = state === "cancelling" ? steps.length : steps.indexOf(state);
  return (
    <div className="steps" aria-label={agentT("测试进度", "Test progress")}>
      {steps.map((step, i) => (
        <span key={step} style={{ display: "contents" }}>
          {i ? <span className="bar" /> : null}
          <span
            className="st"
            data-on={i === at ? "1" : "0"}
            data-done={i < at ? "1" : "0"}
          >
            <i>{i < at ? "✓" : i + 1}</i>
            {names[step]}
          </span>
        </span>
      ))}
      {state === "cancelling" ? (
        <span className="muted">{agentT("· 正在取消，等待进程退出", "· Cancelling, waiting for process exit")}</span>
      ) : null}
    </div>
  );
}

function TestFacts({ record: r }: { record: TestRecord }) {
  useLocale();
  const attempted =
    r.model_call_attempted === true
      ? agentT("已发起", "Started")
      : r.model_call_attempted === false
        ? agentT("未发起", "Not started")
        : agentT("无法确定", "Unknown");
  return (
    <dl className="kv dtest-kv">
      <dt>{agentT("实际可执行文件", "Resolved executable")}</dt>
      <dd>
        <span className="mono">{r.resolved_executable}</span>
        <span className="muted">
          {" "}
          · {r.executable_source === "node" ? agentT("继承节点登记", "Inherited from node") : agentT("档案指定", "From profile")}
        </span>
      </dd>
      <dt>{agentT("执行用户", "Execution user")}</dt>
      <dd className="mono">
        {r.execution_user} <span className="muted">@ {r.node_id}</span>
      </dd>
      <dt>{agentT("模型", "Model")}</dt>
      <dd>
        <span className="mono">{r.model ?? agentT("原生默认", "Native default")}</span>
        <span className="muted">
          {" "}
          · {r.model_source === "profile" ? agentT("档案指定", "From profile") : agentT("沿用原生配置", "Use native configuration")}
        </span>
      </dd>
      <dt>{agentT("CLI 检查", "CLI check")}</dt>
      <dd>
        {r.cli_check ? (
          <>
            {r.cli_check.available ? agentT("可用", "Available") : agentT("不可用", "Unavailable")}
            {r.cli_check.version ? (
              <span className="mono"> · {r.cli_check.version}</span>
            ) : null}
            {r.cli_check.reason ? (
              <span className="mono"> · {r.cli_check.reason}</span>
            ) : null}
          </>
        ) : (
          agentT("尚未完成", "Not finished")
        )}
      </dd>
      {r.mode === "inference" ? (
        <>
          <dt>{agentT("模型调用", "Model call")}</dt>
          <dd>
            {attempted}
            <span className="muted">
              {" "}{agentT("· 响应校验", "· Response validation")}{r.model_response_verified ? agentT("通过", "Passed") : agentT("未通过", "Failed")}
            </span>
            {typeof r.latency_ms === "number" ? (
              <span className="muted"> · {Math.round(r.latency_ms)} ms</span>
            ) : null}
          </dd>
        </>
      ) : null}
      {r.reason ? (
        <>
          <dt>{agentT("原因", "Reason")}</dt>
          <dd>
            <span className="mono">{r.reason}</span>
            {testReason[r.reason] || errorHint[r.reason] ? (
              <span> · {testReason[r.reason] ?? errorHint[r.reason]}</span>
            ) : null}
          </dd>
        </>
      ) : null}
      {r.cleanup_complete === false ? (
        <>
          <dt>{agentT("清理", "Cleanup")}</dt>
          <dd style={{ color: "var(--saffron-ink)" }}>{agentT("测试临时文件未能全部清理（只涉及本次测试目录）", "Some test temporary files could not be removed (this test directory only)")}</dd>
        </>
      ) : null}
      <dt>{agentT("边界", "Scope")}</dt>
      <dd className="muted">{agentT("未保存档案 · 无项目访问 · 工具已禁用 · 联网搜索已禁用", "Profile not saved · No project access · Tools disabled · Web search disabled")}{r.test_overrides.max_turns_enforced
          ? agentT(" · 强制 1 轮", "· Limited to 1 turn")
          : agentT(" · 请求 1 轮（适配器未强制）", "· Requested 1 turn (not enforced by adapter)")}
      </dd>
    </dl>
  );
}
