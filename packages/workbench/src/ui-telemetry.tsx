import { t as agentT, useLocale } from './lib-i18n.ts';
import { useEffect, useRef, useState } from 'react';
import { read, toApiError, type ApiError, type Data } from './lib-api.ts';
import { reloadCapabilities, useFeature } from './lib-caps.ts';
import { capacity, clockSeconds, duration, percent } from './lib-format.ts';
import { useNow } from './lib-hooks.ts';
import { FIXTURE_DENIED, errorHint, telemetryReason, telemetryWarning, type Tone } from './lib-labels.ts';
import type { NodeRecord } from './lib-types.ts';
import { Button, Notice, Pill } from './ui-kit.tsx';

type Telemetry = Data<'nodes.telemetry.get'>;
type Snapshot = NonNullable<Telemetry['snapshot']>;
type Sample = Data<'nodes.telemetry.history'>['items'][number];

/** Errors that a retry in five seconds cannot fix: stop polling and say why. */
const TERMINAL = new Set(['SCOPE_DENIED', 'AUTH_REQUIRED', 'INVALID_REQUEST', 'UNSUPPORTED', 'NOT_FOUND']);

interface RetainedTelemetry {
  current: Telemetry;
  samples: Sample[];
  fetchedAt: number;
}
const retainedTelemetry = new Map<string, RetainedTelemetry>();
function rememberTelemetry(nodeId: string, entry: RetainedTelemetry) {
  retainedTelemetry.delete(nodeId);
  retainedTelemetry.set(nodeId, entry);
  if (retainedTelemetry.size > 32) {
    const oldest = retainedTelemetry.keys().next().value;
    if (oldest !== undefined) retainedTelemetry.delete(oldest);
  }
}

export function useNodeTelemetry(node: NodeRecord) {
  useLocale();
  const feature = useFeature('node_hardware_telemetry');
  const enabled = feature.flag === true && node.connected;
  const cached = enabled ? retainedTelemetry.get(node.id) : undefined;
  const [current, setCurrent] = useState<Telemetry | null>(() => cached?.current ?? null);
  const [samples, setSamples] = useState<Sample[]>(() => cached?.samples ?? []);
  const [error, setError] = useState<ApiError | null>(null);
  const [hidden, setHidden] = useState(() => document.visibilityState !== 'visible');
  const [fetchedAt, setFetchedAt] = useState<number | null>(() => cached?.fetchedAt ?? null);
  const [restart, setRestart] = useState(0);
  const cursor = useRef<{ epoch: string | null; after: number }>({ epoch: null, after: 0 });
  const now = useNow(1000);

  useEffect(() => {
    if (!enabled) {
      retainedTelemetry.delete(node.id);
      setCurrent(null);
      setSamples([]);
      setError(null);
      setFetchedAt(null);
      cursor.current = { epoch: null, after: 0 };
      return;
    }
    const remembered = retainedTelemetry.get(node.id);
    if (!remembered) {
      setCurrent(null);
      setSamples([]);
      setFetchedAt(null);
    }
    setError(null);
    cursor.current = { epoch: null, after: 0 };
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | null = null;
    const schedule = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => void tick(), ms);
    };
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState !== 'visible') {
        setHidden(true);
        return;
      }
      setHidden(false);
      controller = new AbortController();
      const signal = controller.signal;
      try {
        const data = await read('nodes.telemetry.get', { node_id: node.id }, signal);
        if (stopped || signal.aborted) return;
        const stamp = Date.now();
        setCurrent(data);
        setError(null);
        setFetchedAt(stamp);
        if (data.status === 'disconnected' || !data.epoch) {
          // Disconnect clears the backend's samples; never keep an old chart around.
          retainedTelemetry.delete(node.id);
          setSamples([]);
          cursor.current = { epoch: null, after: 0 };
        } else {
          if (cursor.current.epoch && data.epoch !== cursor.current.epoch) {
            setSamples([]);
            cursor.current = { epoch: null, after: 0 };
          }
          const { epoch, after } = cursor.current;
          const page = await read(
            'nodes.telemetry.history',
            { node_id: node.id, after, limit: 120, ...(epoch ? { epoch } : {}) },
            signal,
          );
          if (stopped || signal.aborted) return;
          const fresh = page.reset || page.epoch !== epoch;
          setSamples((prev) => {
            const next = (fresh ? page.items : [...prev, ...page.items]).slice(-120);
            rememberTelemetry(node.id, { current: data, samples: next, fetchedAt: stamp });
            return next;
          });
          cursor.current = { epoch: page.epoch, after: page.next_cursor };
        }
        schedule(Math.max(1000, data.sample_interval_ms || 5000));
      } catch (caught) {
        if (stopped || signal.aborted) return;
        const failure = toApiError(caught);
        setError(failure);
        if (!TERMINAL.has(failure.code)) schedule(10000);
      }
    };
    const onVisibility = () => {
      controller?.abort();
      clearTimeout(timer);
      if (document.visibilityState === 'visible') void tick();
      else setHidden(true);
    };
    document.addEventListener('visibilitychange', onVisibility);
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller?.abort();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled, node.id, node.revision, restart]);

  const snapshot = current?.snapshot ?? null;
  const interval = current?.sample_interval_ms || 5000;
  // Local freshness uses only this page's own clock (never the server's sampled_at).
  const locallyStale = fetchedAt !== null && now - fetchedAt > interval * 3;
  const [stateText, stateTone] = describe(current, error, hidden, locallyStale);
  const denied = error?.code === 'SCOPE_DENIED';
  const terminalError = Boolean(error && TERMINAL.has(error.code) && !denied);

  return {
    feature,
    current,
    snapshot,
    samples,
    interval,
    error,
    denied,
    terminalError,
    locallyStale,
    stateText,
    stateTone,
    retry: () => setRestart((n) => n + 1),
  };
}

/**
 * Polls `nodes.telemetry.get` every sample interval (5 s) while this page is visible and the
 * node is connected; stops when hidden. History is read incrementally by cursor and epoch.
 * A reset or a new epoch clears the chart; gaps between requests are never drawn as lines.
 */
export function NodeTelemetryPanel({ node, onConnect }: { node: NodeRecord; onConnect?: () => void }) {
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

  if (feature.loading) return null;
  if (feature.flag !== true)
    return (
      <section className="tele" aria-label={agentT("硬件与实时占用", "Hardware & live usage")}>
        <div className="tele-head">
          <span className="h3 grow">{agentT("硬件与实时占用", "Hardware & live usage")}</span>
          <Pill tone="muted">{agentT("不可用", "Unavailable")}</Pill>
        </div>
        <span className="tele-note">
          {feature.error
            ? <Button small icon="refresh" onClick={() => void reloadCapabilities()}>{agentT("重新读取后端能力", "Retry capability check")}</Button>
            : feature.flag === false
            ? agentT("后端声明不支持节点硬件监控。", "The backend does not support node hardware monitoring.")
            : agentT("运行中的后端没有声明 node_hardware_telemetry：源码已同步但旧进程未载入，需要重启 Owner 后端。", "Restart the backend to enable hardware telemetry.")}
        </span>
      </section>
    );
  if (!node.connected)
    return (
      <section className="tele" aria-label={agentT("硬件与实时占用", "Hardware & live usage")}>
        <div className="tele-head">
          <span className="h3 grow">{agentT("硬件与实时占用", "Hardware & live usage")}</span>
          <Pill tone={node.lifecycle?.state === 'unknown' ? 'unknown' : 'muted'}>
            {node.lifecycle?.state === 'stopped' ? agentT("已暂停", "Paused") : node.lifecycle?.state === 'unknown' ? agentT("状态未确认", "Status unconfirmed") : node.lifecycle?.state === 'connecting' ? agentT("连接中", "Connecting") : agentT("未连接", "Disconnected")}
          </Pill>
        </div>
        <span className="tele-note">
          {node.lifecycle?.state === 'stopped' ? agentT("重新连接节点后恢复采集。", "Reconnect the node to resume sampling.") : node.lifecycle?.state === 'unknown' ? agentT("暂时无法确认节点连接状态。", "Node connection status is currently unknown.") : agentT("连接节点后开始采集。", "Connect the node to begin sampling.")}
        </span>
      </section>
    );

  return (
    <section className="tele" aria-label={agentT("硬件与实时占用", "Hardware & live usage")} data-live={stateTone === 'ended' ? '1' : '0'}>
      <div className="tele-head">
        <span className="h3 grow">{agentT("硬件与实时占用", "Hardware & live usage")}</span>
        <Pill tone={stateTone}>{stateText}</Pill>
      </div>
      {current?.sampled_at ? (
        <span className="tele-time">{agentT("采样", "Sample")}<span className="mono">{clockSeconds(current.sampled_at)}</span>
          <span className="muted">{agentT("（服务器时钟）", "(server clock)")}</span>
          {typeof current.age_ms === 'number' ? agentT(" · 本机收到后 ", "· Since local receipt") + Math.round(current.age_ms / 1000) + agentT(" 秒", "s") : ''}
          {current.cached ? agentT(" · 复用上次采样", "· Reusing last sample") : ''}
        </span>
      ) : null}
      {error ? (
        <Notice
          tone={denied ? 'muted' : 'bad'}
          title={denied ? agentT("验收范围限制", "Preview scope restriction") : agentT("读取监控失败", "Monitoring read failed")}
          detail={
            <>
              <span className="mono">{error.code}</span> · {error.message}
            </>
          }
          action={
            terminalError ? (
              <Button small icon="refresh" onClick={retry}>{agentT("重试", "Retry")}</Button>
            ) : undefined
          }
        >
          {denied ? FIXTURE_DENIED : (errorHint[error.code] ?? agentT("稍后会自动重试。", "Will retry automatically."))}
        </Notice>
      ) : null}
      {current?.reason && current.status !== 'available' ? (
        <span className="tele-note" data-tone={current.status === 'unavailable' ? 'bad' : undefined}>
          {telemetryReason[current.reason] ?? current.reason}
          {snapshot ? agentT("；下方是上次成功的数据，已过期", "; last successful data below is stale") : ''}
        </span>
      ) : null}
      {current?.retry_requires_reconnect && !current.sampling_connected && current.reason !== 'SSH_HOST_KEY_MISMATCH' && onConnect ? (
        <Button small icon="link" onClick={onConnect}>{agentT("连接采样通道", "Connect sampling channel")}</Button>
      ) : current?.status === 'unavailable' && !current.retry_requires_reconnect ? (
        <span className="tele-note">{agentT("稍后自动重试。", "Retrying automatically shortly.")}</span>
      ) : null}
      {snapshot ? <SnapshotView compact snapshot={snapshot} samples={samples} interval={interval} dim={stateTone !== 'ended'} /> : null}
      {!snapshot && current && !error && current.status === 'unavailable' ? <span className="tele-note">{agentT("还没有成功的采样。", "No successful samples yet.")}</span> : null}
    </section>
  );
}

function describe(current: Telemetry | null, error: ApiError | null, hidden: boolean, locallyStale: boolean): [string, Tone] {
  if (error && !current) return [error.code === 'SCOPE_DENIED' ? agentT("验收限制", "Preview restriction") : agentT("读取失败", "Read failed"), error.code === 'SCOPE_DENIED' ? 'muted' : 'bad'];
  if (!current) return [hidden ? agentT("已暂停 · 页面不可见", "Paused · Page hidden") : agentT("读取采样", "Read sample"), hidden ? 'muted' : 'active'];
  if (current.status === 'paused') return [agentT("已暂停", "Paused"), 'muted'];
  if (current.status === 'disconnected') return [agentT("未连接", "Disconnected"), 'unknown'];
  if (hidden) return [agentT("已暂停 · 页面不可见", "Paused · Page hidden"), 'muted'];
  if (current.status === 'preparing') return [agentT("准备采集", "Preparing sampling"), 'active'];
  if (current.status === 'unavailable') return [current.snapshot ? agentT("采集失败 · 旧数据", "Sampling failed · Old data") : agentT("采集失败", "Sampling failed"), 'bad'];
  if (current.stale || locallyStale || error) return [agentT("数据已过期", "Data is stale"), 'wait'];
  return [agentT("实时", "Live"), 'ended'];
}

export function SnapshotView({ snapshot, samples, interval, dim, compact = false }: { snapshot: Snapshot; samples: Sample[]; interval: number; dim: boolean; compact?: boolean }) {
  useLocale();
  const { system, cpu, memory, disks, warnings } = snapshot;
  return (
    <div className="tele-body" data-dim={dim ? '1' : '0'} data-compact={compact ? '1' : '0'}>
      <div className="tele-gauges">
        <Gauge
          label="CPU"
          value={cpu.used_percent}
          empty={agentT("无法计算", "Cannot calculate")}
          detail={cpu.logical_processors + agentT(" 个逻辑处理器", "logical processors")}
          series={samples.map((s) => ({ at: s.received_at, value: s.snapshot.cpu.used_percent }))}
          interval={interval}
        />
        <Gauge
          label={agentT("内存", "Memory")}
          value={memory?.used_percent ?? null}
          empty={agentT("不可用", "Unavailable")}
          detail={memory ? capacity(memory.used_bytes) + ' / ' + capacity(memory.total_bytes) : agentT("内存数据不可用", "Memory data unavailable")}
          series={samples.map((s) => ({ at: s.received_at, value: s.snapshot.memory?.used_percent ?? null }))}
          interval={interval}
        />
        <Gauge
          label={agentT("交换空间", "Swap")}
          value={memory?.swap && memory.swap.total_bytes > 0 ? memory.swap.used_percent : null}
          empty={memory?.swap ? (memory.swap.total_bytes === 0 ? agentT("未启用", "Disabled") : agentT("不可用", "Unavailable")) : agentT("不可用", "Unavailable")}
          detail={memory?.swap ? capacity(memory.swap.used_bytes) + ' / ' + capacity(memory.swap.total_bytes) : '—'}
          series={samples.map((s) => ({
            at: s.received_at,
            value: s.snapshot.memory?.swap && s.snapshot.memory.swap.total_bytes > 0 ? s.snapshot.memory.swap.used_percent : null,
          }))}
          interval={interval}
        />
      </div>
      <details className="tele-details" open={!compact}>
        <summary>{agentT('硬件详情','Hardware details')}</summary>
      <div className="tele-details-body">
      <dl className="kv tele-kv">
        <dt>{agentT("系统", "System")}</dt>
        <dd>
          {system.platform} · {system.architecture} · <span className="mono">{system.kernel_release}</span>
        </dd>
        <dt>{agentT("运行时间", "Uptime")}</dt>
        <dd>{duration(system.uptime_seconds)}</dd>
        <dt>CPU</dt>
        <dd>
          {cpu.model || agentT("未报告型号", "Model not reported")}
          {typeof cpu.frequency_mhz === 'number' ? ' · ' + (cpu.frequency_mhz / 1000).toFixed(2) + ' GHz' : ''}
        </dd>
        <dt>{agentT("负载", "Load")}</dt>
        <dd>
          {cpu.load_average ? (
            <>
              <span className="mono">{cpu.load_average.map((n) => n.toFixed(2)).join(' / ')}</span>
              <span className="muted">{agentT("· 1/5/15 分钟平均，不是 CPU 百分比", "· 1/5/15-minute averages, not CPU percentage")}</span>
            </>
          ) : (
            '—'
          )}
        </dd>
        {memory ? (
          <>
            <dt>{agentT("可用内存", "Available memory")}</dt>
            <dd>
              {capacity(memory.available_bytes)}
              {memory.available_estimated ? <span className="muted">{agentT("· 估算值", "· Estimated")}</span> : null}
            </dd>
          </>
        ) : null}
      </dl>
      {disks.length ? (
        <div className="tele-disks" role="list" aria-label={agentT("文件系统", "File system")}>
          {disks.map((disk) => (
            <div key={disk.mount + disk.device} className="tele-disk" role="listitem" data-off={disk.status === 'unavailable' ? '1' : '0'}>
              <span className="top">
                <b className="mono ellipsis" title={disk.mount}>
                  {disk.mount}
                </b>
                <span className="muted mono ellipsis" title={disk.device}>
                  {disk.filesystem} · {disk.device}
                </span>
                <b className="pct">{disk.status === 'unavailable' ? agentT("不可读", "Unreadable") : percent(disk.used_percent)}</b>
              </span>
              <span className="bar" aria-hidden="true">
                <i style={{ width: (disk.used_percent ?? 0) + '%' }} data-hot={(disk.used_percent ?? 0) >= 90 ? '1' : '0'} />
              </span>
              <span className="sub">{agentT("已用", "Used")}{capacity(disk.used_bytes)}{agentT("/ 总量", "/ Total")}{capacity(disk.total_bytes)}{agentT("· 可用", "· Available")}{capacity(disk.available_bytes)}
                {disk.reserved_bytes ? agentT(" · 保留 ", "· Reserved") + capacity(disk.reserved_bytes) : ''}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {warnings.length ? (
        <div className="chips">
          {warnings.map((w) => (
            <span key={w} className="tag">
              {telemetryWarning[w] ?? w}
            </span>
          ))}
        </div>
      ) : null}
      <span className="tele-note">{agentT("显示当前系统可见的 CPU、内存与磁盘使用率。", "Shows CPU, memory, and disk usage visible to this system.")}</span>
      </div>
      </details>
    </div>
  );
}

function Gauge({
  label,
  value,
  empty,
  detail,
  series,
  interval,
}: {
  label: string;
  value: number | null;
  empty: string;
  detail: string;
  series: Array<{ at: string; value: number | null }>;
  interval: number;
}) {
  useLocale();
  const has = typeof value === 'number';
  return (
    <div className="gauge" data-hot={has && value >= 90 ? '1' : '0'}>
      <span className="lbl">{label}</span>
      <b className="num">{has ? percent(value) : <span className="muted">{empty}</span>}</b>
      <span className="bar" aria-hidden="true">
        <i style={{ width: (has ? value : 0) + '%' }} />
      </span>
      <Spark series={series} interval={interval} label={label} />
      <span className="sub">{detail}</span>
    </div>
  );
}

/** Sparkline over the retained samples. A missing value or a gap > 2.5 intervals breaks the line. */
export function Spark({ series, interval, label }: { series: Array<{ at: string; value: number | null }>; interval: number; label: string }) {
  useLocale();
  const points = series.slice(-120);
  if (points.length < 2)
    return (
      <svg className="spark" viewBox="0 0 120 28" preserveAspectRatio="none" aria-hidden="true">
        <line x1="0" y1="27.5" x2="120" y2="27.5" className="base" />
      </svg>
    );
  const segments: string[][] = [];
  let run: string[] = [];
  let previous: number | null = null;
  const step = 120 / Math.max(1, points.length - 1);
  points.forEach((point, index) => {
    const at = Date.parse(point.at);
    const gap = previous !== null && Number.isFinite(at) && at - previous > interval * 2.5;
    if (point.value === null || gap) {
      if (run.length) segments.push(run);
      run = [];
    }
    if (point.value !== null) run.push((index * step).toFixed(1) + ',' + (27 - (Math.min(100, point.value) / 100) * 25).toFixed(1));
    previous = Number.isFinite(at) ? at : previous;
  });
  if (run.length) segments.push(run);
  return (
    <svg className="spark" viewBox="0 0 120 28" preserveAspectRatio="none" role="img" aria-label={label + agentT(" 最近 ", "Recent") + points.length + agentT(" 个样本", "samples")}>
      <line x1="0" y1="27.5" x2="120" y2="27.5" className="base" />
      {segments.map((segment, i) =>
        segment.length === 1 ? (
          <circle key={i} cx={segment[0].split(',')[0]} cy={segment[0].split(',')[1]} r="1.2" />
        ) : (
          <polyline key={i} points={segment.join(' ')} />
        ),
      )}
    </svg>
  );
}
