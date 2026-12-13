import { t as agentT, useLocale } from './lib-i18n.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { mutate, read, toApiError, type ApiError, type Data, type Params } from './lib-api.ts';
import { reloadCapabilities, useFeature } from './lib-caps.ts';
import { useResource } from './lib-hooks.ts';
import { capacity, clock, clockSeconds, duration, ago, percent } from './lib-format.ts';
import { credentialReason, errorHint, FIXTURE_DENIED, telemetryReason, telemetryWarning } from './lib-labels.ts';
import { activeOnboarding, realApi } from './lib-onboarding.ts';
import { classifyReadFailure } from './lib-reach.ts';
import { toast, useStore, useSystemTick } from './lib-store.ts';
import type { NodeRecord } from './lib-types.ts';
import { Button, Dialog, Empty, ErrorNote, Field, Loading, Notice, Pill, useAction } from './ui-kit.tsx';
import { Icon } from './ui-icons.tsx';
import { Spark, useNodeTelemetry } from './ui-telemetry.tsx';
import { CnsReadiness } from './ui-cns-readiness.tsx';
import { useApp } from './view-shell.tsx';
import { useOnChange, useVisiblePoll } from './lib-hooks2.ts';
import { NodeFields, emptyNode, identityChanged, nodeConfig, nodeDraftFrom, nodeProblems, type NodeDraft } from './form-node.tsx';
import { NodeShareExportDialog, NodeShareImportDialog } from './form-node-share.tsx';
import { OnboardingResume, OnboardingWizard, PreviewWizard } from './view-onboarding.tsx';

type CredentialStatus = Data<'nodes.credentials.status'>;
type Wizard = 'new' | 'resume' | 'preview' | null;

export function NodesView() {
  useLocale();
  const { systemTick: appSystemTick, route, go } = useApp();
  const systemTick = useSystemTick(appSystemTick);
  const nodes = useResource('nodes', (signal) => read('nodes.list', {}, signal));
  useOnChange(() => nodes.reload(), [systemTick]);
  useVisiblePoll(nodes.reload,5000);
  const [connecting, setConnecting] = useState<NodeRecord | null>(null);
  const [editing, setEditing] = useState<NodeRecord | 'new' | null>(null);
  const [sharing, setSharing] = useState<NodeRecord | null>(null);
  const [importingShare, setImportingShare] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [credentialTick, setCredentialTick] = useState(0);
  const [wizard, setWizard] = useState<Wizard>(null);
  const [resumeTick, setResumeTick] = useState(0);
  const action = useAction();
  const guided = useFeature('guided_node_onboarding');
  const autoSetup = useFeature('node_auto_environment_setup');
  const savedAuth = useFeature('saved_ssh_credentials');
  const shareFeature = useFeature('node_share');
  const unfinished = useStore(activeOnboarding);
  const guidedReady = guided.flag === true;
  const shareReady = shareFeature.flag === true;
  const previewRoute = route.item === 'onboarding-preview';
  useEffect(() => {
    if (previewRoute) setWizard('preview');
  }, [previewRoute]);
  const closeWizard = () => {
    setWizard(null);
    setResumeTick((n) => n + 1);
    if (previewRoute) go({ view: 'nodes' });
    nodes.reload();
  };
  const common = {
    onClose: closeWizard,
    onChanged: () => {
      setCredentialTick((n) => n + 1);
      nodes.reload();
    },
    onOpenAgents: () => go({ view: 'agents' }),
    onAdvanced: () => {
      setWizard(null);
      setEditing('new');
    },
  };
  const failure = nodes.error && !nodes.data ? classifyReadFailure(nodes.error) : null;
  return (
    <div className="page">
      <header className="page-head">
        <div className="titles">
          <h1 className="h1">{agentT("节点", "Nodes")}</h1>
          <p className="lede">{agentT("远端 Agent 通过 SSH 节点运行，项目工具在对应执行节点执行。", "Remote Agents run through SSH nodes; project tools run on the selected execution node.")}</p>
        </div>
        <Button variant="quiet" icon="refresh" onClick={nodes.reload}>{agentT("刷新", "Refresh")}</Button>
        <Button
          variant="quiet"
          icon="upload"
          disabled={!shareReady}
          title={shareReady ? agentT("从分享码或 .json 文件导入节点与 Agent 配置", "Import node and Agent settings from a share code or .json file") : agentT("当前后端没有声明节点分享导入能力", "Node share import is unavailable on this backend")}
          onClick={() => setImportingShare(true)}
        >
          {agentT("导入配置", "Import config")}
        </Button>
        <Button variant="quiet" onClick={() => setEditing('new')} title={agentT("手动填写指纹和全部路径，不自动检测", "Enter fingerprint and paths manually without discovery")}>{agentT("高级登记", "Advanced registration")}</Button>
        <Button
          variant="primary"
          icon="plus"
          disabled={!guidedReady}
          title={guidedReady ? undefined : agentT("当前后端没有声明引导式接入", "Guided setup is unavailable on this backend")}
          onClick={() => setWizard(unfinished ? 'resume' : 'new')}
        >
          {unfinished ? agentT("继续接入", "Continue setup") : agentT("接入服务器", "Add server")}
        </Button>
      </header>
      {!guided.loading && !guidedReady ? (
        <div style={{ marginBottom: 14 }}>
          <Notice
            tone="wait"
            title={guided.error ? agentT("无法读取后端能力", "Cannot read backend capabilities") : guided.flag === false ? agentT("当前后端不支持引导式接入", "This backend does not support guided setup") : agentT("运行中的后端没有声明引导式接入", "This backend does not advertise guided setup")}
            detail={guided.error ? <span className="mono">{guided.error.code}</span> : undefined}
            action={guided.error ? <Button small icon="refresh" onClick={() => void reloadCapabilities()}>{agentT("重新读取后端能力", "Retry capability check")}</Button> : undefined}
          >
            {guided.error
              ? agentT("读不到 system.capabilities，所以不确定「接入服务器」是否可用。「高级登记」不受影响。", "Cannot read backend capabilities. Guided setup availability is unknown; advanced registration remains available.")
              : guided.flag === false
                ? agentT("这个后端关闭了 guided_node_onboarding。可以继续用「高级登记」手动填写。", "Guided setup is disabled. Use advanced registration for manual configuration.")
                : agentT("它可能是还没有重新加载的旧版后端（缺少 guided_node_onboarding）。需要等当前工作结束后重启载入新版，才能使用「接入服务器」。「高级登记」不受影响。", "Restart the updated backend after current work finishes to enable guided setup. Advanced registration remains available.")}
          </Notice>
        </div>
      ) : null}
      {unfinished && guidedReady ? (
        <OnboardingResume
          key={unfinished.id + ':' + resumeTick}
          meta={unfinished}
          onOpen={() => setWizard('resume')}
          onDismiss={() => activeOnboarding.set(null)}
        />
      ) : null}
      <ErrorNote error={nodes.error ?? action.error} onRetry={nodes.reload} />
      {!nodes.data && nodes.loading ? (
        <Loading label={agentT("读取节点", "Load nodes")} />
      ) : failure ? (
        <Notice tone="unknown" title={agentT("节点列表没有读到", "Node list unavailable")}>
          {failure === 'unreachable'
            ? agentT("连不上本机后端。这不表示还没有登记节点，只是现在读不到。", "Cannot reach the local backend. Registered nodes may exist but cannot be read.")
            : failure === 'denied'
              ? agentT("后端拒绝了这次读取。这不表示没有节点。", "The backend rejected this read; existing nodes may still be present.")
              : agentT("读取出错了，所以不确定有没有节点。", "Read failed; node availability is unknown.")}
        </Notice>
      ) : !nodes.data?.length ? (
        <div className="panel">
          <Empty
            title={agentT("还没有远端节点", "No remote nodes yet")}
            state="disconnected"
            action={
              <div className="ob-intro-actions">
                <Button variant="primary" icon="plus" disabled={!guidedReady} onClick={() => setWizard(unfinished ? 'resume' : 'new')}>{agentT("接入第一台服务器", "Add your first server")}</Button>
                <Button variant="quiet" icon="upload" disabled={!shareReady} onClick={() => setImportingShare(true)}>{agentT("导入配置", "Import config")}</Button>
                <Button variant="quiet" onClick={() => setEditing('new')}>{agentT("高级登记", "Advanced registration")}</Button>
              </div>
            }
          >{agentT("本机 Agent 不需要节点。接入远端服务器只需要地址、用户名和登录方式：识别服务器身份、检查它上面是否已经装好、需要时初始化，都由软件完成，不需要你登录服务器敲命令。", "Local Agents do not need a node. Enter the remote address, username and authentication method; Crossnode checks identity and prepares the environment.")}</Empty>
        </div>
      ) : (
        <div className="node-list" role="list" aria-label={agentT("服务器节点列表", "Server nodes")}>
          {nodes.data.map((node) => (
            <NodeServerRow
              key={node.id}
              node={node}
              expanded={expandedId === node.id}
              onToggleExpand={() => setExpandedId((current) => (current === node.id ? null : node.id))}
              credentialTick={credentialTick}
              disconnectBusy={action.busy === 'off:' + node.id}
              removeBusy={action.busy === 'rm:' + node.id}
              onConnect={() => setConnecting(node)}
              onEdit={() => setEditing(node)}
              shareReady={shareReady}
              onShare={() => setSharing(node)}
              onDisconnect={() => {
                if (!confirm(agentT("断开此节点及其全部通道？\n运行中的会话会停止，外部 Agent 将无法调用本机工具。", "Disconnect this node and all channels? Running sessions stop and external Agents lose local tool access."))) return;
                void action
                  .run('off:' + node.id, () => mutate('nodes.disconnect', { node_id: node.id }, agentT("断开节点 ", "Disconnect node") + node.name), agentT("已断开", "Disconnected"))
                  .then(nodes.reload);
              }}
              onRemove={() => {
                if (!confirm(agentT("只注销登记并停用这个节点 ID；远端文件和历史会保留，本机保存的认证会一并删除。继续？", "Remove this node registration and saved credentials? Remote files and history are retained; the ID is retired."))) return;
                void action
                  .run('rm:' + node.id, () => mutate('nodes.remove', { node_id: node.id }, agentT("注销节点 ", "Remove node") + node.name), agentT("已注销，远端文件未删除", "Node removed; remote files retained"))
                  .then(nodes.reload);
              }}
            />
          ))}
        </div>
      )}
      {connecting ? (
        <ConnectDialog
          node={connecting}
          onClose={() => setConnecting(null)}
          onNodeUpdated={(updated) => {
            setConnecting(updated);
            setCredentialTick((n) => n + 1);
            nodes.reload();
          }}
          onDone={() => {
            setConnecting(null);
            setCredentialTick((n) => n + 1);
            nodes.reload();
          }}
        />
      ) : null}
      {editing ? (
        <NodeEditor
          node={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            setCredentialTick((n) => n + 1);
            nodes.reload();
          }}
        />
      ) : null}
      {sharing ? (
        <NodeShareExportDialog
          node={sharing}
          onClose={() => setSharing(null)}
        />
      ) : null}
      {importingShare ? (
        <NodeShareImportDialog
          onClose={() => setImportingShare(false)}
          onImported={() => {
            setCredentialTick((n) => n + 1);
            nodes.reload();
          }}
        />
      ) : null}
      {wizard === 'preview' ? (
        <PreviewWizard {...common} setupAvailable={true} savedSupported={true} />
      ) : wizard ? (
        <OnboardingWizard
          {...common}
          api={realApi}
          resume={wizard === 'resume' ? unfinished : null}
          setupAvailable={autoSetup.flag}
          savedSupported={savedAuth.flag === true}
        />
      ) : null}
    </div>
  );
}

function cnsSummaryText(connected: boolean, readiness?: NodeRecord['runtime_readiness']) {
  const state = readiness?.state ?? 'unchecked';
  if (!connected) return { text: agentT('未连接', 'Disconnected'), tone: 'offline' as const };
  if (state === 'ready') return { text: agentT('CNS 就绪', 'CNS ready'), tone: 'ok' as const };
  if (state === 'failed') return { text: agentT('CNS 异常', 'CNS failed'), tone: 'bad' as const };
  if (state === 'checking') {
    const phases = {
      checking: agentT('检查 CNS', 'Checking CNS'),
      uploading: agentT('更新 CNS', 'Updating CNS'),
      verifying: agentT('校验 CNS', 'Verifying CNS'),
      connecting: agentT('连接 CNS', 'Connecting CNS'),
    };
    return { text: phases[readiness?.phase ?? 'checking'], tone: 'wait' as const };
  }
  return { text: agentT('CNS 待检查', 'CNS pending'), tone: 'muted' as const };
}

function InlineMetricSlot({
  label,
  value,
  sub,
  loading,
  offline,
  dim,
}: {
  label: string;
  value: number | null;
  sub: string;
  loading: boolean;
  offline: boolean;
  dim: boolean;
}) {
  const has = typeof value === 'number' && Number.isFinite(value);
  const clamped = has ? Math.max(0, Math.min(100, value)) : 0;
  const level = !has ? 'none' : value >= 90 ? 'hot' : value >= 75 ? 'warn' : 'ok';
  return (
    <div
      className="node-metric-slot"
      data-loading={loading ? '1' : '0'}
      data-offline={offline ? '1' : '0'}
      data-dim={dim ? '1' : '0'}
      data-level={level}
    >
      <div className="node-metric-top">
        <span className="node-metric-label">{label}</span>
        <strong className="node-metric-val">{has ? percent(value) : '—'}</strong>
      </div>
      <div className="node-metric-bar" aria-hidden="true">
        <i style={{ width: `${clamped}%` }} />
      </div>
      <span className="node-metric-sub" title={sub || undefined}>
        {sub || '\u00A0'}
      </span>
    </div>
  );
}

function NodeServerRow({
  node,
  expanded,
  onToggleExpand,
  credentialTick,
  disconnectBusy,
  removeBusy,
  onConnect,
  onEdit,
  shareReady,
  onShare,
  onDisconnect,
  onRemove,
}: {
  node: NodeRecord;
  expanded: boolean;
  onToggleExpand: () => void;
  credentialTick: number;
  disconnectBusy: boolean;
  removeBusy: boolean;
  onConnect: () => void;
  onEdit: () => void;
  shareReady: boolean;
  onShare: () => void;
  onDisconnect: () => void;
  onRemove: () => void;
}) {
  useLocale();
  const {
    feature,
    current,
    snapshot,
    samples,
    interval,
    error,
    denied,
    terminalError,
    stateText,
    stateTone,
    retry,
  } = useNodeTelemetry(node);

  const cns = cnsSummaryText(node.connected, node.runtime_readiness);
  const lifecycleUnknown = node.lifecycle?.state === 'unknown';
  const dotState = lifecycleUnknown
    ? 'unknown'
    : !node.connected
      ? 'offline'
      : cns.tone === 'bad' || stateTone === 'bad'
        ? 'bad'
        : cns.tone === 'wait' || stateTone === 'wait'
          ? 'wait'
          : 'live';

  const telemetrySupported = feature.flag === true;
  const waitingSample = node.connected && telemetrySupported && !snapshot && !error && current?.status !== 'unavailable';
  const dimMetrics = !node.connected || (Boolean(snapshot) && stateTone !== 'ended');

  const cpuVal = node.connected && snapshot ? snapshot.cpu.used_percent : null;
  const cpuSub = !node.connected
    ? agentT('未连接', 'Disconnected')
    : snapshot
      ? snapshot.cpu.logical_processors + agentT(' 核', ' cores')
      : waitingSample
        ? agentT('采集中…', 'Sampling…')
        : error
          ? agentT('读取异常', 'Read error')
          : '—';

  const mem = node.connected ? snapshot?.memory : undefined;
  const memVal = mem?.used_percent ?? null;
  const memSub = !node.connected
    ? ''
    : mem
      ? `${capacity(mem.used_bytes)} / ${capacity(mem.total_bytes)}`
      : '';

  const primaryDisk =
    node.connected && snapshot?.disks.length
      ? (snapshot.disks.find((d) => d.mount === '/' && d.status === 'available') ??
        snapshot.disks.find((d) => d.status === 'available'))
      : undefined;
  const swap = mem?.swap;
  const hasActiveSwap = Boolean(swap && swap.total_bytes > 0);
  const thirdLabel = primaryDisk
    ? agentT('磁盘', 'Disk') + (primaryDisk.mount !== '/' ? ` (${primaryDisk.mount})` : '')
    : !snapshot || (!hasActiveSwap && !snapshot.disks.length)
      ? agentT('磁盘', 'Disk')
      : agentT('交换空间', 'Swap');
  const thirdVal = primaryDisk
    ? primaryDisk.used_percent
    : hasActiveSwap
      ? (swap?.used_percent ?? null)
      : null;
  const thirdSub = !node.connected
    ? ''
    : primaryDisk
      ? `${capacity(primaryDisk.used_bytes)} / ${capacity(primaryDisk.total_bytes)}`
      : hasActiveSwap && swap
        ? `${capacity(swap.used_bytes)} / ${capacity(swap.total_bytes)}`
        : snapshot && swap?.total_bytes === 0
          ? agentT('未启用', 'Off')
          : '';

  const alertBadge = lifecycleUnknown
    ? { text: agentT('状态未确认', 'Unconfirmed'), tone: 'unknown' as const }
    : node.pending_trust && !node.connected
      ? { text: agentT('待核验指纹', 'Trust pending'), tone: 'wait' as const }
      : node.connected && cns.tone === 'bad'
        ? { text: agentT('CNS 异常', 'CNS failed'), tone: 'bad' as const }
        : node.connected && stateTone === 'bad'
          ? { text: stateText, tone: 'bad' as const }
          : node.connected && stateTone === 'wait'
            ? { text: stateText, tone: 'wait' as const }
            : null;

  return (
    <article
      className="node-row"
      role="listitem"
      data-connected={node.connected ? '1' : '0'}
      data-expanded={expanded ? '1' : '0'}
    >
      <div
        className="node-row-summary"
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('button, a, input, summary')) return;
          onToggleExpand();
        }}
      >
        <div className="node-row-identity">
          <div className="node-row-title-line">
            <span className="node-status-dot" data-state={dotState} aria-hidden="true" />
            <b className="node-row-name" title={node.name}>
              {node.name}
            </b>
            {alertBadge ? <Pill tone={alertBadge.tone}>{alertBadge.text}</Pill> : null}
          </div>
          <div className="node-row-sub">
            <span className="mono">
              {node.username}@{node.host}:{node.port}
            </span>
            <span className="node-row-dot" aria-hidden="true">·</span>
            <span>
              {agentT('执行 ', 'run as ')}
              <span className="mono">{node.execution_user ?? node.username}</span>
            </span>
            <span className="node-row-dot" aria-hidden="true">·</span>
            <span className="node-row-cns" data-tone={cns.tone}>
              {cns.text}
            </span>
          </div>
        </div>

        <div
          className="node-row-metrics"
          aria-label={agentT('硬件与实时占用', 'Hardware & live usage')}
        >
          <InlineMetricSlot
            label="CPU"
            value={cpuVal}
            sub={cpuSub}
            loading={waitingSample}
            offline={!node.connected}
            dim={dimMetrics}
          />
          <InlineMetricSlot
            label={agentT('内存', 'Memory')}
            value={memVal}
            sub={memSub}
            loading={waitingSample}
            offline={!node.connected}
            dim={dimMetrics}
          />
          <InlineMetricSlot
            label={thirdLabel}
            value={thirdVal}
            sub={thirdSub}
            loading={waitingSample}
            offline={!node.connected}
            dim={dimMetrics}
          />
        </div>

        <div className="node-row-actions">
          {node.connected ? (
            <Button small variant="quiet" icon="unlink" busy={disconnectBusy} onClick={onDisconnect}>
              {agentT('断开', 'Disconnect')}
            </Button>
          ) : (
            <Button small variant="primary" icon="link" onClick={onConnect}>
              {agentT('连接', 'Connect')}
            </Button>
          )}
          <Button small variant="quiet" onClick={onEdit}>
            {agentT('编辑', 'Edit')}
          </Button>
          <button
            type="button"
            className="node-expand-btn"
            aria-expanded={expanded}
            aria-label={expanded ? agentT('收起节点详情', 'Collapse node details') : agentT('展开节点详情', 'Expand node details')}
            title={expanded ? agentT('收起详情', 'Collapse details') : agentT('查看硬件与诊断详情', 'Hardware & diagnostic details')}
            onClick={onToggleExpand}
          >
            <Icon name="chev" size={15} />
          </button>
        </div>
      </div>

      {expanded ? (
        <div className="node-row-drawer">
          <div className="node-drawer-col">
            <div className="node-drawer-head">
              <h4>{agentT('硬件与实时占用', 'Hardware & live usage')}</h4>
              {node.connected ? <Pill tone={stateTone}>{stateText}</Pill> : <Pill tone="muted">{agentT('未连接', 'Disconnected')}</Pill>}
              {current?.sampled_at ? (
                <span className="node-drawer-stamp">
                  <span className="mono">{clockSeconds(current.sampled_at)}</span>
                  {typeof current.age_ms === 'number'
                    ? ` · ${Math.round(current.age_ms / 1000)}s`
                    : ''}
                </span>
              ) : null}
            </div>

            {!telemetrySupported && !feature.loading ? (
              <p className="tele-note">
                {feature.error
                  ? <Button small icon="refresh" onClick={() => void reloadCapabilities()}>{agentT("重新读取后端能力", "Retry capability check")}</Button>
                  : feature.flag === false
                  ? agentT('后端声明不支持节点硬件监控。', 'The backend does not support node hardware monitoring.')
                  : agentT('运行中的后端尚未载入硬件监控模块，重启后端后生效。', 'Restart the backend to enable hardware telemetry.')}
              </p>
            ) : !node.connected ? (
              <p className="tele-note">
                {node.lifecycle?.state === 'stopped'
                  ? agentT('重新连接节点后恢复实时采集。', 'Reconnect the node to resume live sampling.')
                  : agentT('连接节点后自动采集 CPU、内存与文件系统占用。', 'Connect the node to sample CPU, memory and file systems.')}
              </p>
            ) : (
              <>
                {error ? (
                  <Notice
                    tone={denied ? 'muted' : 'bad'}
                    title={denied ? agentT('验收范围限制', 'Preview scope restriction') : agentT('读取监控失败', 'Monitoring read failed')}
                    detail={<><span className="mono">{error.code}</span> · {error.message}</>}
                    action={terminalError ? <Button small icon="refresh" onClick={retry}>{agentT('重试', 'Retry')}</Button> : undefined}
                  >
                    {denied ? FIXTURE_DENIED : (errorHint[error.code] ?? agentT('稍后会自动重试。', 'Will retry automatically.'))}
                  </Notice>
                ) : null}
                {current?.reason && current.status !== 'available' ? (
                  <p className="tele-note" data-tone={current.status === 'unavailable' ? 'bad' : undefined}>
                    {telemetryReason[current.reason] ?? current.reason}
                    {snapshot ? agentT('；下方为上次成功采样数据', '; showing last successful sample below') : ''}
                  </p>
                ) : null}
                {current?.retry_requires_reconnect && !current.sampling_connected && current.reason !== 'SSH_HOST_KEY_MISMATCH' ? (
                  <div><Button small icon="link" onClick={onConnect}>{agentT('连接采样通道', 'Connect sampling channel')}</Button></div>
                ) : null}
                {snapshot ? (
                  <div className="node-drawer-telemetry" data-dim={stateTone !== 'ended' ? '1' : '0'}>
                    <div className="node-spark-grid">
                      <div className="node-spark-card">
                        <div className="node-spark-head">
                          <span>CPU</span>
                          <strong>{ snapshot.cpu.used_percent !== null ? percent(snapshot.cpu.used_percent) : '—' }</strong>
                        </div>
                        <Spark
                          label="CPU"
                          interval={interval}
                          series={samples.map((s) => ({ at: s.received_at, value: s.snapshot.cpu.used_percent }))}
                        />
                        <span className="node-spark-sub">
                          {snapshot.cpu.model || `${snapshot.cpu.logical_processors} cores`}
                          {typeof snapshot.cpu.frequency_mhz === 'number' ? ` · ${(snapshot.cpu.frequency_mhz / 1000).toFixed(2)} GHz` : ''}
                        </span>
                      </div>
                      <div className="node-spark-card">
                        <div className="node-spark-head">
                          <span>{agentT('内存', 'Memory')}</span>
                          <strong>{snapshot.memory?.used_percent != null ? percent(snapshot.memory.used_percent) : '—'}</strong>
                        </div>
                        <Spark
                          label={agentT('内存', 'Memory')}
                          interval={interval}
                          series={samples.map((s) => ({ at: s.received_at, value: s.snapshot.memory?.used_percent ?? null }))}
                        />
                        <span className="node-spark-sub">
                          {snapshot.memory
                            ? `${capacity(snapshot.memory.used_bytes)} / ${capacity(snapshot.memory.total_bytes)} (${agentT('可用 ', 'avail ')}${capacity(snapshot.memory.available_bytes)})`
                            : '—'}
                        </span>
                      </div>
                    </div>

                    <dl className="kv tele-kv">
                      <dt>{agentT('系统', 'System')}</dt>
                      <dd>{snapshot.system.platform} · {snapshot.system.architecture} · <span className="mono">{snapshot.system.kernel_release}</span></dd>
                      <dt>{agentT('运行时间', 'Uptime')}</dt>
                      <dd>{duration(snapshot.system.uptime_seconds)}</dd>
                      <dt>{agentT('系统负载', 'Load avg')}</dt>
                      <dd>
                        {snapshot.cpu.load_average ? (
                          <span className="mono">{snapshot.cpu.load_average.map((n) => n.toFixed(2)).join(' / ')}</span>
                        ) : '—'}
                      </dd>
                      <dt>{agentT('交换空间', 'Swap')}</dt>
                      <dd>
                        {snapshot.memory?.swap
                          ? snapshot.memory.swap.total_bytes > 0
                            ? `${percent(snapshot.memory.swap.used_percent)} (${capacity(snapshot.memory.swap.used_bytes)} / ${capacity(snapshot.memory.swap.total_bytes)})`
                            : agentT('未启用', 'Disabled')
                          : agentT('不可用', 'Unavailable')}
                      </dd>
                    </dl>

                    {snapshot.disks.length ? (
                      <div className="tele-disks" role="list" aria-label={agentT('文件系统', 'File system')}>
                        {snapshot.disks.map((disk) => (
                          <div key={disk.mount + disk.device} className="tele-disk" role="listitem" data-off={disk.status === 'unavailable' ? '1' : '0'}>
                            <span className="top">
                              <b className="mono ellipsis" title={disk.mount}>{disk.mount}</b>
                              <span className="muted mono ellipsis" title={disk.device}>{disk.filesystem} · {disk.device}</span>
                              <b className="pct">{disk.status === 'unavailable' ? agentT('不可读', 'Unreadable') : percent(disk.used_percent)}</b>
                            </span>
                            <span className="bar" aria-hidden="true">
                              <i style={{ width: (disk.used_percent ?? 0) + '%' }} data-hot={(disk.used_percent ?? 0) >= 90 ? '1' : '0'} />
                            </span>
                            <span className="sub">
                              {agentT('已用 ', 'Used ')}{capacity(disk.used_bytes)} / {capacity(disk.total_bytes)} · {agentT('可用 ', 'Available ')}{capacity(disk.available_bytes)}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {snapshot.warnings.length ? (
                      <div className="chips">
                        {snapshot.warnings.map((w) => (
                          <span key={w} className="tag">{telemetryWarning[w] ?? w}</span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : waitingSample ? (
                  <p className="tele-note">{agentT('正在通过 SSH 获取首次硬件采样…', 'Fetching initial hardware sample over SSH…')}</p>
                ) : null}
              </>
            )}
          </div>

          <div className="node-drawer-col node-drawer-diag">
            <div className="node-drawer-head">
              <h4>{agentT('连接与诊断详情', 'Connection & diagnostics')}</h4>
              <span className="mono muted" style={{ fontSize: 11.5 }}>r{node.revision}</span>
            </div>
            <dl className="kv">
              <dt>{agentT('节点 ID', 'Node ID')}</dt>
              <dd className="mono">{node.id}</dd>
              <dt>Crossnode Service</dt>
              <dd><CnsReadiness connected={node.connected} readiness={node.runtime_readiness} /></dd>
              <dt>{agentT('主机指纹', 'Host fingerprint')}</dt>
              <dd className="mono node-card-long-value">{node.host_key_sha256}</dd>
              <dt>{agentT('安装目录', 'Install directory')}</dt>
              <dd className="mono node-card-long-value">{node.remote_root}</dd>
              {node.runtime_readiness?.directory ? (
                <>
                  <dt>{agentT('执行空间', 'Workspace')}</dt>
                  <dd className="mono node-card-long-value">{node.runtime_readiness.directory}</dd>
                </>
              ) : null}
              <dt>{agentT('认证', 'Authentication')}</dt>
              <dd><NodeCredentials key={credentialTick} node={node} /></dd>
            </dl>
            <div className="node-drawer-foot">
              <NodeHistory nodeId={node.id} />
              <div className="row wrap" style={{ gap: 8 }}>
                <Button
                  small
                  variant="quiet"
                  icon="share"
                  disabled={!shareReady}
                  title={shareReady ? agentT('生成分享码或导出 .json 配置文件', 'Generate a share code or export a .json config file') : agentT('当前后端没有声明节点分享能力', 'Node sharing is unavailable on this backend')}
                  onClick={onShare}
                >
                  {agentT('分享配置', 'Share config')}
                </Button>
                {!node.connected ? (
                  <Button small variant="quiet" className="node-remove-btn" busy={removeBusy} onClick={onRemove}>
                    {agentT('注销节点', 'Remove registration')}
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </article>
  );
}

function useCredentialStatus(node: NodeRecord, tick = 0) {
  useLocale();
  const feature = useFeature('saved_ssh_credentials');
  const status = useResource(
    feature.flag === true ? 'cred:' + node.id + ':' + node.revision + ':' + tick : null,
    (signal) => read('nodes.credentials.status', { node_id: node.id }, signal),
  );
  return { feature, status };
}

function describeCredentials(status: CredentialStatus) {
  if (status.saved)
    return (
      agentT("已在此电脑加密保存", "Encrypted on this computer") +
      (status.fields?.length ? '（' + status.fields.map((f) => (f === 'password' ? agentT("密码", "Password") : agentT("私钥口令", "Key passphrase"))).join('、') + '）' : '') +
      (status.updated_at ? ' · ' + ago(status.updated_at) : '')
    );
  return status.reason ? (credentialReason[status.reason] ?? status.reason) : agentT("未保存", "Not saved");
}

/** Real local state from nodes.credentials.status. "Saved" never means connected or valid. */
function NodeCredentials({ node }: { node: NodeRecord }) {
  useLocale();
  const [tick, setTick] = useState(0);
  const { feature, status } = useCredentialStatus(node, tick);
  const action = useAction();
  const method = node.authentication === 'private_key_reference' ? agentT("私钥文件引用", "Private key file reference") : agentT("SSH 密码", "SSH password");
  if (feature.flag !== true)
    return (
      <span className="cred">
        {method}
        <span className="cred-sub">
          {feature.loading ? '' : feature.error ? agentT("暂时无法读取后端能力，本次连接需要提供认证", "Cannot read backend capabilities. Enter credentials for this connection.") : feature.flag === false ? agentT("后端不支持保存认证；每次连接时提供", "Backend cannot save credentials; enter them for each connection") : agentT("运行中的后端未声明 saved_ssh_credentials（需重启载入新版）；每次连接时提供", "Restart the backend to enable saved credentials; enter credentials for each connection")}
        </span>
      </span>
    );
  const denied = status.error?.code === 'SCOPE_DENIED';
  return (
    <span className="cred">
      {method}
      <span className="cred-sub" data-saved={status.data?.saved ? '1' : '0'}>
        {status.data ? (
          <>
            <i aria-hidden="true" />
            {describeCredentials(status.data)}
          </>
        ) : status.error ? (
          denied ? (
            agentT("验收环境不读取真实认证状态", "Preview does not read real credential status")
          ) : (
            agentT("读取认证状态失败：", "Could not read credential status: ") + status.error.code
          )
        ) : (
          agentT("读取中…", "Loading…")
        )}
      </span>
      {status.data && (status.data.saved || status.data.reason === 'BINDING_MISMATCH' || status.data.reason === 'CORRUPT') ? (
        <Button
          small
          variant="quiet"
          icon="key"
          busy={action.busy === 'forget'}
          onClick={() => {
            if (!confirm(agentT("只删除此电脑上保存的加密认证，不会断开已建立的连接；下次连接需要重新输入。继续？", "Delete encrypted credentials on this computer? Existing connections remain; enter credentials next time."))) return;
            void action
              .run('forget', () => mutate('nodes.credentials.forget', { node_id: node.id }, agentT("忘记节点认证 ", "Forget node credentials") + node.name))
              .then((result) => {
                if (result) toast(result.forgotten ? agentT("已忘记保存的认证", "Saved credentials removed") : agentT("没有找到已保存的认证", "No saved credentials found"), 'ok');
                setTick((n) => n + 1);
              });
          }}
        >{agentT("忘记认证", "Forget credentials")}</Button>
      ) : null}
      <ErrorNote error={action.error} />
    </span>
  );
}

function NodeEditor({ node, onClose, onDone }: { node: NodeRecord | null; onClose: () => void; onDone: () => void }) {
  useLocale();
  const [original] = useState<NodeDraft>(() => (node ? nodeDraftFrom(node) : emptyNode()));
  const [draft, setDraft] = useState<NodeDraft>(original);
  const [confirmIdentity, setConfirmIdentity] = useState(false);
  const action = useAction();
  const problems = nodeProblems(draft, !node);
  const changedIdentity = node ? identityChanged(original, draft) : [];
  const connectionChanged =
    !!node && (Object.keys(draft) as Array<keyof NodeDraft>).some((k) => k !== 'name' && k !== 'id' && draft[k].trim() !== original[k].trim());
  const keyChanged = !!node && draft.private_key_file.trim() !== original.private_key_file.trim();
  const blocked = problems.length > 0 || (changedIdentity.length > 0 && !confirmIdentity);
  const submit = () => {
    if (blocked) return;
    void action
      .run(
        'save',
        () =>
          node
            ? mutate(
                'nodes.update',
                { node_id: node.id, expected_revision: node.revision, confirm_identity_change: changedIdentity.length > 0 && confirmIdentity, ...nodeConfig(draft) },
                agentT("更新节点 ", "Update node") + node.id,
              )
            : mutate('nodes.register', { id: draft.id.trim(), ...nodeConfig(draft) }, agentT("登记节点 ", "Register node") + draft.id),
        node ? agentT("节点配置已保存", "Node configuration saved") : agentT("节点已登记，尚未连接", "Node registered; not connected yet"),
      )
      .then((r) => r && onDone());
  };
  return (
    <Dialog
      open
      wide
      layout="fixed"
      height="lg"
      onClose={onClose}
      title={node ? agentT("编辑节点 ", "Edit node") + node.name : agentT("高级登记远端节点", "Advanced remote node registration")}
      description={
        node
          ? agentT("基于修订 r", "Based on revision r") + node.revision + agentT("。如果期间有人改过，保存会被拒绝并要求重新读取。", ". Concurrent changes reject saving and require reloading.")
          : agentT("手动填写全部技术字段，不做自动检测；第一次接入服务器建议用「接入服务器」。登记只保存配置，不会连接服务器，也不保存密码。认证在连接时提供，可选择在此电脑加密保存。", "Enter technical details manually. For first-time setup, use Add server. Registration saves configuration only; provide credentials when connecting.")
      }
      onSubmit={submit}
      footer={
        <>
          <span className="grow" style={{ fontSize: 12.5, color: 'var(--saffron-ink)' }}>
            {problems[0] ?? (changedIdentity.length && !confirmIdentity ? agentT("服务器身份已变化，需要确认", "Server identity changed; confirmation required") : '')}
          </span>
          <Button variant="quiet" onClick={onClose}>{agentT("取消", "Cancel")}</Button>
          <Button type="submit" variant="primary" disabled={blocked} busy={action.busy === 'save'}>
            {node ? agentT("保存", "Save") : agentT("登记", "Register")}
          </Button>
        </>
      }
    >
      <ErrorNote error={action.error} />
      {node?.connected && connectionChanged ? (
        <Notice tone="wait" title={agentT("节点正在连接", "Node is connecting")}>{agentT("除名称外的连接配置只能在断开且没有活动会话时修改，否则后端会拒绝。", "Connection settings other than the name can only change while disconnected with no active sessions.")}</Notice>
      ) : null}
      {connectionChanged ? (
        <Notice tone="muted">{agentT("运行配置变化后，这个节点上旧会话的授权会被撤销，且不能再续接。", "Runtime changes revoke old session grants on this node and prevent resuming them.")}{changedIdentity.length || keyChanged ? agentT("主机、用户、指纹、执行用户或私钥路径变化后，本机已保存的认证不再复用，需要重新验证。", "Changing host, users, fingerprint or key path requires verifying credentials again.") : ''}
        </Notice>
      ) : null}
      <NodeFields draft={draft} onChange={setDraft} idLocked={!!node} />
      {changedIdentity.length ? (
        <Notice tone="bad" title={agentT("服务器身份将被修改", "Server identity will change")}>
          <div className="stack tight">
            {changedIdentity.map((key) => (
              <span key={key} className="mono" style={{ fontSize: 12 }}>
                {key}: {original[key] || '—'} → {draft[key] || '—'}
              </span>
            ))}
            <label className="check">
              <input type="checkbox" checked={confirmIdentity} onChange={(e) => setConfirmIdentity(e.target.checked)} />{agentT("我已通过独立渠道核对新的服务器指纹和身份", "I verified the new server fingerprint and identity independently")}</label>
          </div>
        </Notice>
      ) : null}
    </Dialog>
  );
}

function NodeHistory({ nodeId }: { nodeId: string }) {
  useLocale();
  const [open, setOpen] = useState(false);
  const history = useResource(open ? 'node-history:' + nodeId : null, (signal) =>
    read('nodes.history', { node_id: nodeId, limit: 10 }, signal),
  );
  return (
    <details onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="muted" style={{ cursor: 'pointer', fontSize: 12.5 }}>{agentT("配置历史", "Configuration history")}</summary>
      <ErrorNote error={history.error} />
      <div className="stack tight" style={{ marginTop: 6 }}>
        {(history.data ?? []).map((rev) => (
          <span key={rev.revision} style={{ fontSize: 12.5 }}>
            <span className="mono">r{rev.revision}</span> · {clock(rev.created_at)}
            {rev.changed_fields.length ? ' · ' + rev.changed_fields.join(', ') : ''}
            {rev.identity_changed ? agentT(" · 身份已变化", "· Identity changed") : ''}
          </span>
        ))}
      </div>
    </details>
  );
}

/**
 * Connect with either the locally saved authentication (decrypted only by the backend,
 * never returned to this page) or a typed secret that can be saved after a verified
 * handshake. Secrets live in component state only: never localStorage, never the intent tray.
 */
export function ConnectDialog({
  node,
  onClose,
  onDone,
  onNodeUpdated,
}: {
  node: NodeRecord;
  onClose: () => void;
  onDone: () => void;
  onNodeUpdated?: (updated: NodeRecord) => void;
}) {
  useLocale();
  const [currentNode, setCurrentNode] = useState<NodeRecord>(node);
  useEffect(() => {
    setCurrentNode(node);
  }, [node]);
  const { feature, status } = useCredentialStatus(currentNode);
  const [password, setPassword] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [typed, setTyped] = useState<boolean | null>(null);
  const [remember, setRemember] = useState(true);
  const [confirmPendingTrust, setConfirmPendingTrust] = useState(false);
  const [mismatchOpen, setMismatchOpen] = useState(false);
  const [hostProbe, setHostProbe] = useState<Data<'nodes.onboarding.host_key'> | null>(null);
  const [probingHost, setProbingHost] = useState(false);
  const [probeError, setProbeError] = useState<ApiError | null>(null);
  const [confirmHostKeyChange, setConfirmHostKeyChange] = useState(false);
  const [fingerprintUpdatedNotice, setFingerprintUpdatedNotice] = useState<string | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);
  const action = useAction();

  const probeCurrentHostKey = useCallback((host: string, port: number) => {
    probeAbortRef.current?.abort();
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbingHost(true);
    setProbeError(null);
    setConfirmHostKeyChange(false);
    void read('nodes.onboarding.host_key', { host, port }, controller.signal)
      .then((identity) => {
        if (controller.signal.aborted) return;
        setHostProbe(identity);
      })
      .catch((caught) => {
        if (controller.signal.aborted) return;
        setHostProbe(null);
        setProbeError(toApiError(caught));
      })
      .finally(() => {
        if (probeAbortRef.current === controller) setProbingHost(false);
      });
  }, []);

  useEffect(() => () => probeAbortRef.current?.abort(), []);

  useEffect(() => {
    if (action.error?.code === 'SSH_HOST_KEY_MISMATCH') {
      setMismatchOpen(true);
      probeCurrentHostKey(currentNode.host, currentNode.port);
    }
  }, [action.error, currentNode.host, currentNode.port, probeCurrentHostKey]);

  const usesKey = currentNode.authentication === 'private_key_reference';
  const supported = feature.flag === true && status.data?.available === true;
  const saved = supported && status.data?.saved === true;
  const hostKeyChanged =
    mismatchOpen &&
    Boolean(hostProbe && !hostProbe.revoked && hostProbe.fingerprint !== currentNode.host_key_sha256);
  const hostKeyRevoked = mismatchOpen && Boolean(hostProbe?.revoked);
  const useSaved = saved && typed !== true && !hostKeyChanged;
  const needsPendingTrust = currentNode.pending_trust === true;
  const secret = usesKey ? passphrase : password;
  const close = () => {
    probeAbortRef.current?.abort();
    setPassword('');
    setPassphrase('');
    setConfirmPendingTrust(false);
    setMismatchOpen(false);
    setHostProbe(null);
    setProbeError(null);
    setConfirmHostKeyChange(false);
    setFingerprintUpdatedNotice(null);
    onClose();
  };
  const submitBlocked =
    probingHost ||
    hostKeyRevoked ||
    (hostKeyChanged && !confirmHostKeyChange) ||
    (!useSaved && !usesKey && !password) ||
    (needsPendingTrust && !confirmPendingTrust);
  const submit = () => {
    if (submitBlocked) return;
    const credentials = {
      ...(password ? { password } : {}),
      ...(passphrase ? { passphrase } : {}),
    };
    void action
      .run('connect', async () => {
        let target = currentNode;
        let updatedFingerprint = false;
        if (hostKeyChanged && hostProbe) {
          const updated = await mutate(
            'nodes.update',
            {
              node_id: target.id,
              expected_revision: target.revision,
              confirm_identity_change: true,
              ...nodeConfig(nodeDraftFrom(target)),
              host_key_sha256: hostProbe.fingerprint,
            },
            agentT("更新节点主机指纹 ", "Update node host fingerprint ") + target.name,
          );
          target = updated;
          updatedFingerprint = true;
          setCurrentNode(updated);
          setMismatchOpen(false);
          setHostProbe(null);
          setProbeError(null);
          setConfirmHostKeyChange(false);
          setFingerprintUpdatedNotice(updated.host_key_sha256);
          onNodeUpdated?.(updated);
        }
        const effectiveUseSaved = !updatedFingerprint && useSaved;
        const params: Params<'nodes.connect'> = effectiveUseSaved
          ? {
              node_id: target.id,
              ...(needsPendingTrust ? { confirm_pending_trust: true } : {}),
            }
          : {
              node_id: target.id,
              credentials,
              ...(needsPendingTrust ? { confirm_pending_trust: true } : {}),
              // Only a newer backend understands these flags; an old one keeps one-off auth.
              ...(supported && secret ? { remember_credentials: remember } : {}),
              ...(feature.flag === true && !saved && !updatedFingerprint
                ? {}
                : feature.flag === true
                  ? { use_saved_credentials: false }
                  : {}),
            };
        const connected = await mutate(
          'nodes.connect',
          params,
          agentT("连接节点 ", "Connect node ") + target.name,
        );
        return { connected, updatedFingerprint, name: target.name };
      })
      .then((outcome) => {
        if (!outcome) return;
        setPassword('');
        setPassphrase('');
        const { connected: result, updatedFingerprint, name } = outcome;
        const save = 'credential_save' in result ? result.credential_save : undefined;
        const prefix = updatedFingerprint
          ? agentT("已更新主机指纹并连接 ", "Updated host fingerprint and connected ")
          : agentT("已连接 ", "Connected ");
        if (save?.saved) toast(prefix + name + agentT("；认证已加密保存在此电脑", "; credentials encrypted on this computer"), 'ok');
        else if (save) toast(prefix + name + agentT("，但认证没有保存：", ", but credentials were not saved: ") + (credentialReason[save.reason ?? ''] ?? save.reason ?? agentT("原因未知", "Unknown reason")), 'bad');
        else toast(prefix + name, 'ok');
        onDone();
      });
  };
  const denied = status.error?.code === 'SCOPE_DENIED';
  const showGenericError = action.error && !(mismatchOpen && action.error.code === 'SSH_HOST_KEY_MISMATCH');
  return (
    <Dialog
      open
      wide={mismatchOpen}
      lockMinHeight
      onClose={close}
      title={agentT("连接 ", "Connect") + currentNode.name}
      description={currentNode.username + '@' + currentNode.host + ':' + currentNode.port + agentT(" · 执行用户 ", "· Execution user") + (currentNode.execution_user ?? currentNode.username)}
      onSubmit={submit}
      footer={
        <>
          <Button variant="quiet" onClick={close}>{agentT("取消", "Cancel")}</Button>
          <Button type="submit" variant="primary" icon="link" busy={action.busy === 'connect'} disabled={submitBlocked}>
            {hostKeyChanged
              ? agentT("更新指纹并连接", "Update fingerprint & connect")
              : useSaved
                ? agentT("用已保存的认证连接", "Connect with saved credentials")
                : agentT("连接", "Connect")}
          </Button>
        </>
      }
    >
      {fingerprintUpdatedNotice ? (
        <Notice tone="accepted" icon="check" title={agentT("节点主机指纹已更新", "Host fingerprint updated")}>
          <span className="mono" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{fingerprintUpdatedNotice}</span>
          {' · '}
          {agentT("旧指纹绑定的认证已清除，请核对下方密码后继续连接。", "Credentials bound to the previous fingerprint were cleared; verify the password below and connect.")}
        </Notice>
      ) : null}
      {showGenericError ? <ErrorNote error={action.error} /> : null}
      {mismatchOpen ? (
        <div className="stack tight">
          {hostKeyRevoked && hostProbe ? (
            <Notice tone="bad" icon="shield" title={agentT("服务器当前密钥已被标记为撤销", "Server key is marked revoked")}>
              <div className="stack tight">
                <span>
                  {agentT(
                    "本机 known_hosts 对该服务器密钥标记了 @revoked，不能信任此密钥。连接已在发送密码前被拒绝。",
                    "This server key is marked @revoked in local known_hosts and cannot be trusted. The connection was rejected before sending credentials.",
                  )}
                </span>
                <span className="mono ob-fp">{hostProbe.fingerprint}</span>
              </div>
            </Notice>
          ) : hostKeyChanged && hostProbe ? (
            <>
              <Notice tone="bad" icon="shield" title={agentT("服务器主机指纹已变化，已拒绝连接（未发送密码）", "Server host fingerprint changed; connection refused (no password sent)")}>
                {agentT(
                  "常见原因是云端 VPS 在控制台重置密码、重装系统或重建实例后重新生成了 SSH 主机密钥；也可能是网络中间人劫持。请通过云服务商控制台核对后再决定是否更新固定指纹。",
                  "This commonly happens after a cloud VPS password reset, OS reinstall, or instance rebuild regenerates SSH host keys, though it can also indicate impersonation. Verify through your provider console before updating the pinned fingerprint.",
                )}
              </Notice>
              <div className="ob-compare">
                <div>
                  <span className="ob-k">{agentT("Crossnode 原固定指纹", "Pinned fingerprint")}</span>
                  <span className="mono ob-fp">{currentNode.host_key_sha256}</span>
                </div>
                <div data-new="1">
                  <span className="ob-k">
                    {agentT("服务器当前指纹", "Current server fingerprint")}
                    {hostProbe.algorithm && hostProbe.algorithm !== 'unknown' ? ` · ${hostProbe.algorithm}` : ''}
                  </span>
                  <span className="mono ob-fp">{hostProbe.fingerprint}</span>
                </div>
              </div>
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <Button
                  small
                  variant="quiet"
                  icon="refresh"
                  busy={probingHost}
                  onClick={() => probeCurrentHostKey(currentNode.host, currentNode.port)}
                >
                  {agentT("重新读取指纹", "Re-probe fingerprint")}
                </Button>
              </div>
              <label className="check ob-ack">
                <input
                  type="checkbox"
                  checked={confirmHostKeyChange}
                  onChange={(e) => setConfirmHostKeyChange(e.target.checked)}
                />
                <span>
                  <b>
                    {agentT(
                      "我已通过服务商控制台或可信渠道核对，确认这是目标服务器的新主机指纹",
                      "I verified through the provider console or a trusted channel that this is the target server's new host fingerprint",
                    )}
                  </b>
                  <span className="muted">
                    {agentT(
                      "确认后点击下方「更新指纹并连接」，将更新节点固定指纹、清除旧指纹绑定的认证，并用下方新密码连接与保存。",
                      "Clicking Update fingerprint & connect will update the pinned fingerprint, clear credentials bound to the old fingerprint, and connect with the new password below.",
                    )}
                  </span>
                </span>
              </label>
            </>
          ) : hostProbe && hostProbe.fingerprint === currentNode.host_key_sha256 ? (
            <Notice
              tone="wait"
              icon="shield"
              title={agentT("重新读取到的指纹与原固定指纹一致", "Re-probed fingerprint matches the pinned value")}
              action={
                <Button small icon="refresh" busy={probingHost} onClick={() => probeCurrentHostKey(currentNode.host, currentNode.port)}>
                  {agentT("重新读取", "Re-probe")}
                </Button>
              }
            >
              {agentT(
                "刚才连接时服务器返回了不同密钥，但本次探测返回了与固定记录一致的指纹。这可能表示目标地址背后有多台主机或网络异常；确认无误后可重试连接。",
                "The previous handshake returned a different key, while this probe matched the pinned fingerprint. This can indicate multiple backends behind the address or a network anomaly; verify before retrying.",
              )}
            </Notice>
          ) : (
            <>
              <Notice tone="bad" icon="shield" title={agentT("服务器主机指纹不符，已拒绝连接（未发送密码）", "Host fingerprint mismatch; connection refused (no password sent)")}>
                {probingHost
                  ? agentT("正在读取服务器当前主机指纹以便与原记录对比…", "Reading the server's current host fingerprint to compare with the pinned record…")
                  : agentT("未能读取服务器当前指纹，请检查网络或重试读取。", "Could not read the server's current host fingerprint. Check connectivity or retry.")}
              </Notice>
              {probeError ? (
                <ErrorNote error={probeError} onRetry={() => probeCurrentHostKey(currentNode.host, currentNode.port)} />
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {needsPendingTrust ? (
        <Notice
          tone="wait"
          icon="shield"
          title={agentT("首次连接需确认服务器身份", "Confirm server identity before first connection")}
        >
          <div className="stack tight">
            <span>
              {agentT(
                "该节点来自离线导入的分享配置，尚未在本机核验过服务器身份。请核对目标地址与主机指纹：",
                "This node was imported offline from a share package and has not been verified on this computer yet. Check the address and host fingerprint:",
              )}
            </span>
            <span className="mono" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
              {currentNode.host}:{currentNode.port} · {currentNode.host_key_sha256}
            </span>
            <label className="check">
              <input
                type="checkbox"
                checked={confirmPendingTrust}
                onChange={(e) => setConfirmPendingTrust(e.target.checked)}
              />
              <span>{agentT("我确认该服务器地址与主机指纹可信", "I confirm this server address and host fingerprint are trustworthy")}</span>
            </label>
          </div>
        </Notice>
      ) : null}
      {denied ? <Notice tone="muted" title={agentT("验收范围限制", "Preview scope restriction")}>{FIXTURE_DENIED}</Notice> : null}
      {useSaved ? (
        <div className="cred-card">
          <span className="cred-card-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M7 11V8a5 5 0 0 1 10 0v3M5.5 11h13v9h-13z M12 15v2" />
            </svg>
          </span>
          <span className="stack tight" style={{ gap: 2 }}>
            <b>{agentT("使用此电脑保存的认证", "Use credentials saved on this computer")}</b>
            <span className="muted" style={{ fontSize: 12.5 }}>
              {status.data ? describeCredentials(status.data) : ''}{agentT("。只由本机后端解密，不会回传到这个页面；密码若已在服务器上修改，连接会被拒绝。", ". Decrypted only by the local backend. If the server password changed, the connection is rejected.")}</span>
            <span>
              <button type="button" className="linkish" onClick={() => setTyped(true)}>{agentT("改为输入", "Enter instead")}{usesKey ? agentT("私钥口令", "Key passphrase") : agentT("新密码", "New password")}
              </button>
            </span>
          </span>
        </div>
      ) : (
        <>
          {usesKey ? (
            <Field label={agentT("私钥口令", "Key passphrase")} hint={agentT("私钥没有口令可留空；私钥正文始终只按路径引用，不复制入库", "Leave blank if the key has no passphrase. Only its path is stored, not the key contents.")}>
              <input className="input" type="password" autoComplete="off" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} autoFocus />
            </Field>
          ) : (
            <Field label={agentT("密码", "Password")}>
              <input className="input" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
            </Field>
          )}
          {supported ? (
            <label className="check cred-remember">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              <span>
                <b>{agentT("在此电脑加密保存认证", "Encrypt and save credentials on this computer")}</b>
                <span className="muted">
                  {remember
                    ? agentT("主机指纹校验与 SSH 握手成功后，用 Windows DPAPI（仅当前 Windows 用户）加密保存在本机后端，下次连接无需输入。不写入浏览器，也无法从页面取回明文。", "After fingerprint verification and SSH handshake, credentials are encrypted locally with Windows DPAPI for the current user. They are never stored in or returned to the browser.")
                    : agentT("仅用于这一次连接，不保存。", "Use for this connection only; do not save.")}
                  {saved ? agentT(" 新密码验证成功后才会替换旧认证；错误密码不会覆盖。", "Saved credentials are replaced only after successful verification.") : ''}
                </span>
              </span>
            </label>
          ) : (
            <Notice tone="muted" icon="key">
              {feature.loading || status.loading
                ? agentT("正在读取本机认证状态…", "Reading saved credential status…")
                : feature.flag === true && status.data && !status.data.available
                  ? agentT("这台电脑不能加密保存认证（", "This computer cannot encrypt credentials (") + describeCredentials(status.data) + agentT("）。凭据只用于这一次连接。", "). Credentials apply only to this connection.")
                  : feature.flag === true || feature.error
                    ? agentT("暂时无法读取本机认证状态，这次不会保存。凭据只用于这一次连接。", "Credential status unavailable; credentials will only be used for this connection.")
                    : agentT("运行中的后端不支持保存认证（需重启载入新版）。凭据只用于这一次连接。", "Restart to enable saved credentials. Credentials apply only to this connection.")}{' '}{agentT("密码不写入浏览器，也不进入「未确认的操作」列表。", "Passwords are not stored in the browser or the unconfirmed operations list.")}</Notice>
          )}
          {saved && !hostKeyChanged ? (
            <button type="button" className="linkish" onClick={() => setTyped(false)}>{agentT("改回使用已保存的认证", "Use saved credentials instead")}</button>
          ) : null}
        </>
      )}
      <span className="muted" style={{ fontSize: 12 }}>{agentT("主机指纹不匹配时后端会拒绝连接，不会为免输密码放宽校验。", "Fingerprint mismatches still block connections, including with saved credentials.")}</span>
    </Dialog>
  );
}
