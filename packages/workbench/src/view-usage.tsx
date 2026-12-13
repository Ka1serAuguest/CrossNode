import { useMemo, useState } from 'react';
import type { UsageBreakdownRow, UsageRange, UsageSummary } from '../../coordinator/src/usage.ts';
import { read } from './lib-api.ts';
import { reloadCapabilities, useFeature } from './lib-caps.ts';
import { ago } from './lib-format.ts';
import { useResource } from './lib-hooks.ts';
import { useOnChange } from './lib-hooks2.ts';
import { t, useLocale } from './lib-i18n.ts';
import { providerLabel } from './lib-labels.ts';
import { formatCompact, formatExact, formatShare } from './lib-usage-format.ts';
import { MonoUsage } from './view-usage-mono.tsx';
import { Button, Empty, ErrorNote, Loading, Notice, Select } from './ui-kit.tsx';
import { useApp } from './view-shell.tsx';
import { useProjectTick, useSystemTick } from './lib-store.ts';
import './styles-usage.css';

type SortKey = 'total' | 'input' | 'cache_read' | 'cache_write' | 'output' | 'calls' | 'last_used';

const PROVIDER_COLORS: Record<string, string> = {
  claude: 'var(--persimmon)',
  codex: 'var(--moss)',
  dsh: 'var(--plum)',
  antigravity: 'var(--saffron)',
  minimax: '#eb2c6b',
  zcode: '#3b82f6',
  // Space silver: Grok's brand is monochrome, and ink would read as Codex.
  grok: '#8b9099',
};

function providerColor(provider: string) {
  return PROVIDER_COLORS[provider] ?? 'var(--graphite)';
}

function providerName(provider: string) {
  return providerLabel[provider] ?? provider;
}

function nodeDisplayName(nodeId: string, nodeName: string, isLocal: boolean): string {
  if (isLocal || nodeId === 'local') return t('本机 (local)', 'Local machine');
  return nodeName || nodeId;
}

export function UsageView() {
  useLocale();
  const { projects, systemTick: appSystemTick, projectTick: appProjectTick } = useApp();
  const capability = useFeature('token_usage_stats');
  const [range, setRange] = useState<UsageRange>('7d');
  const [projectId, setProjectId] = useState<string>('');
  const systemTick = useSystemTick(appSystemTick);
  const projectTick = useProjectTick(projectId || null, appProjectTick);
  const [providerFilter, setProviderFilter] = useState<string>('');
  const [modelFilter, setModelFilter] = useState<string>('');
  const [nodeFilter, setNodeFilter] = useState<string>('');
  const [sortKey, setSortKey] = useState<SortKey>('total');
  const [sortAsc, setSortAsc] = useState(false);

  const tzOffset = useMemo(() => new Date().getTimezoneOffset(), []);
  const queryParams = useMemo(
    () => ({
      range,
      tz_offset_minutes: tzOffset,
      ...(projectId ? { project_id: projectId } : {}),
      ...(providerFilter
        ? { provider: providerFilter as 'codex' | 'claude' | 'dsh' | 'antigravity' | 'minimax' | 'zcode' | 'grok' }
        : {}),
      ...(modelFilter ? { model: modelFilter } : {}),
      ...(nodeFilter ? { node_id: nodeFilter } : {}),
    }),
    [range, tzOffset, projectId, providerFilter, modelFilter, nodeFilter],
  );
  const queryKey = capability.flag === true ? 'usage:' + JSON.stringify(queryParams) : null;
  const usage = useResource<UsageSummary>(queryKey, (signal) =>
    read('usage.summary', queryParams, signal),
  );
  useOnChange(() => {
    if (capability.flag === true) usage.reload();
  }, [systemTick, projectTick]);

  const data = usage.data;
  const totals = data?.totals;

  const hasCrossFilter = Boolean(providerFilter || modelFilter || nodeFilter);
  const clearFilters = () => {
    setProviderFilter('');
    setModelFilter('');
    setNodeFilter('');
  };

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortAsc((v) => !v);
    else {
      setSortKey(key);
      setSortAsc(false);
    }
  };

  const sortedBreakdown = useMemo(() => {
    const rows = [...(data?.breakdown ?? [])];
    const valueOf = (row: UsageBreakdownRow): number => {
      switch (sortKey) {
        case 'input':
          return row.input_tokens;
        case 'cache_read':
          return row.cache_read_tokens;
        case 'cache_write':
          return row.cache_write_tokens;
        case 'output':
          return row.output_tokens;
        case 'calls':
          return row.calls;
        case 'last_used':
          return Date.parse(row.last_used_at) || 0;
        default:
          return row.total_tokens;
      }
    };
    rows.sort((a, b) => (sortAsc ? valueOf(a) - valueOf(b) : valueOf(b) - valueOf(a)));
    return rows;
  }, [data?.breakdown, sortKey, sortAsc]);

  const activeNodeLabel = useMemo(() => {
    if (!nodeFilter) return '';
    const match =
      data?.facets.nodes.find((n) => n.node_id === nodeFilter) ??
      data?.by_node.find((n) => n.node_id === nodeFilter);
    return match
      ? nodeDisplayName(match.node_id, match.node_name, match.is_local)
      : nodeDisplayName(nodeFilter, nodeFilter, nodeFilter === 'local');
  }, [nodeFilter, data?.facets.nodes, data?.by_node]);

  const ranges: Array<[UsageRange, string]> = [
    ['24h', t('24 小时', '24h')],
    ['7d', t('近 7 天', '7d')],
    ['30d', t('近 30 天', '30d')],
    ['all', t('全部', 'All')],
  ];

  return (
    <div className="page usage-page" data-view="mono">
      <header className="page-head">
        <div className="titles">
          <h1 className="h1">{t('用量统计', 'Token usage')}</h1>
          <p className="lede">
            {t(
              '按厂商、模型与执行节点统计累计 Token 消耗，点击任意维度可交叉筛选。',
              'Track cumulative token consumption across providers, models, and execution nodes. Click any item to cross-filter.',
            )}
          </p>
        </div>
        <div className="usage-toolbar">
          <div className="seg" role="group" aria-label={t('统计时间范围', 'Time range')}>
            {ranges.map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={range === id}
                onClick={() => setRange(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <Select
            className="select usage-project-select"
            aria-label={t('按项目筛选', 'Filter by project')}
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
          >
            <option value="">{t('全部项目', 'All projects')}</option>
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </Select>
          <Button
            variant="quiet"
            icon="refresh"
            disabled={capability.flag !== true && !capability.error}
            onClick={capability.flag === true ? usage.reload : () => void reloadCapabilities()}
          >
            {t('刷新', 'Refresh')}
          </Button>
        </div>
      </header>

      {!capability.loading && capability.flag !== true && capability.error ? (
        <Notice tone="wait" title={t('暂时无法读取后端能力', 'Could not read backend capabilities')}>
          {t('点击刷新重新读取。', 'Click Refresh to try again.')}
        </Notice>
      ) : !capability.loading && capability.flag !== true ? (
        <Notice tone="wait" title={capability.flag === false
          ? t('当前后端未启用用量统计', 'Usage statistics are disabled on this backend')
          : t('后端未声明用量统计能力', 'The backend does not advertise usage statistics')}
        />
      ) : null}

      <ErrorNote error={usage.error} onRetry={usage.reload} />

      {hasCrossFilter ? (
        <div
          className="usage-active-filters"
          role="region"
          aria-label={t('当前筛选条件', 'Active filters')}
        >
          <span className="usage-filter-label">{t('当前筛选', 'Filtered by')}</span>
          {providerFilter ? (
            <button
              type="button"
              className="usage-filter-chip"
              onClick={() => setProviderFilter('')}
            >
              <span>
                {t('厂商', 'Provider')}: {providerName(providerFilter)}
              </span>
              <span className="usage-filter-chip-x" aria-hidden="true">
                ×
              </span>
            </button>
          ) : null}
          {modelFilter ? (
            <button type="button" className="usage-filter-chip" onClick={() => setModelFilter('')}>
              <span>
                {t('模型', 'Model')}: {modelFilter}
              </span>
              <span className="usage-filter-chip-x" aria-hidden="true">
                ×
              </span>
            </button>
          ) : null}
          {nodeFilter ? (
            <button type="button" className="usage-filter-chip" onClick={() => setNodeFilter('')}>
              <span>
                {t('节点', 'Node')}: {activeNodeLabel}
              </span>
              <span className="usage-filter-chip-x" aria-hidden="true">
                ×
              </span>
            </button>
          ) : null}
          <span className="grow" />
          <Button small variant="quiet" onClick={clearFilters}>
            {t('清除筛选', 'Clear filters')}
          </Button>
        </div>
      ) : null}

      {capability.flag === true && !data && usage.loading ? (
        <Loading label={t('读取用量统计', 'Loading token usage')} />
      ) : data && data.totals.total_tokens === 0 ? (
        <div className="panel">
          <Empty
            title={
              hasCrossFilter || projectId
                ? t('当前筛选条件下暂无用量记录', 'No usage recorded for this filter')
                : t('还没有 Token 用量记录', 'No token usage recorded yet')
            }
            action={
              hasCrossFilter || projectId ? (
                <Button
                  variant="quiet"
                  onClick={() => {
                    clearFilters();
                    setProjectId('');
                  }}
                >
                  {t('重置筛选', 'Reset filters')}
                </Button>
              ) : undefined
            }
          >
            {t(
              '在任意项目或节点上使用 Claude Code、Codex、DeepseekHarness 或 Antigravity 进行对话后，系统会自动按厂商、模型和节点累计精确 Token 用量。',
              'Token usage is recorded automatically as you run chats across Claude Code, Codex, DeepseekHarness, and Antigravity on local or remote nodes.',
            )}
          </Empty>
        </div>
      ) : data && totals ? (
        <>
          <MonoUsage
            data={data}
            activeModel={modelFilter}
            onSelectModel={(model) => setModelFilter((cur) => (cur === model ? '' : model))}
          />

          <section
            className="usage-dim-grid"
            aria-label={t('多维度分布', 'Breakdown by dimension')}
          >
            <article className="usage-dim-card">
              <div className="usage-dim-head">
                <h2 className="usage-dim-title">{t('按厂商', 'By provider')}</h2>
                <span className="usage-dim-hint">{t('点击筛选', 'Click to filter')}</span>
              </div>
              <div className="usage-dim-list">
                {data.by_provider.map((row) => {
                  const pct =
                    totals.total_tokens > 0 ? (row.total_tokens / totals.total_tokens) * 100 : 0;
                  const active = providerFilter === row.provider;
                  return (
                    <button
                      key={row.provider}
                      type="button"
                      className="usage-dim-row"
                      data-active={active ? '1' : '0'}
                      onClick={() => setProviderFilter(active ? '' : row.provider)}
                    >
                      <div className="usage-dim-row-top">
                        <span className="usage-dim-name">
                          <span
                            className="usage-provider-dot"
                            style={{ background: providerColor(row.provider) }}
                          />
                          <span className="usage-dim-name-text">{providerName(row.provider)}</span>
                        </span>
                        <span className="usage-dim-val" title={formatExact(row.total_tokens)}>
                          {formatCompact(row.total_tokens)}
                        </span>
                      </div>
                      <div className="usage-bar-track" aria-hidden="true">
                        <div
                          className="usage-bar-fill"
                          style={{
                            width: `${Math.max(2, pct)}%`,
                            background: providerColor(row.provider),
                          }}
                        />
                      </div>
                      <div className="usage-dim-meta">
                        <span>
                          {t('输入 ', 'In ')}
                          {formatCompact(
                            row.input_tokens + row.cache_read_tokens + row.cache_write_tokens,
                          )}
                          {' · '}
                          {t('输出 ', 'Out ')}
                          {formatCompact(row.output_tokens)}
                        </span>
                        <span>
                          {formatShare(row.total_tokens, totals.total_tokens)} · {row.calls}
                          {t(' 次', ' calls')}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </article>

            <article className="usage-dim-card">
              <div className="usage-dim-head">
                <h2 className="usage-dim-title">{t('按节点', 'By node')}</h2>
                <span className="usage-dim-hint">{t('点击筛选', 'Click to filter')}</span>
              </div>
              <div className="usage-dim-list">
                {data.by_node.map((row) => {
                  const pct =
                    totals.total_tokens > 0 ? (row.total_tokens / totals.total_tokens) * 100 : 0;
                  const active = nodeFilter === row.node_id;
                  const label = nodeDisplayName(row.node_id, row.node_name, row.is_local);
                  return (
                    <button
                      key={row.node_id}
                      type="button"
                      className="usage-dim-row"
                      data-active={active ? '1' : '0'}
                      onClick={() => setNodeFilter(active ? '' : row.node_id)}
                    >
                      <div className="usage-dim-row-top">
                        <span className="usage-dim-name" title={label}>
                          <span className="usage-dim-name-text">{label}</span>
                          {!row.is_local ? <span className="usage-tag">SSH</span> : null}
                        </span>
                        <span className="usage-dim-val" title={formatExact(row.total_tokens)}>
                          {formatCompact(row.total_tokens)}
                        </span>
                      </div>
                      <div className="usage-bar-track" aria-hidden="true">
                        <div
                          className="usage-bar-fill"
                          style={{
                            width: `${Math.max(2, pct)}%`,
                            background: 'var(--graphite)',
                          }}
                        />
                      </div>
                      <div className="usage-dim-meta">
                        <span>
                          {t('输入 ', 'In ')}
                          {formatCompact(
                            row.input_tokens + row.cache_read_tokens + row.cache_write_tokens,
                          )}
                          {' · '}
                          {t('输出 ', 'Out ')}
                          {formatCompact(row.output_tokens)}
                        </span>
                        <span>
                          {formatShare(row.total_tokens, totals.total_tokens)} · {row.calls}
                          {t(' 次', ' calls')}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </article>
          </section>

          <section
            className="usage-table-panel"
            aria-label={t('厂商 × 模型 × 节点明细', 'Provider × Model × Node breakdown')}
          >
            <div className="usage-table-head">
              <h2 className="usage-dim-title">
                {t('明细（厂商 × 模型 × 节点）', 'Breakdown (Provider × Model × Node)')}
              </h2>
              <span className="usage-dim-hint">
                {t(`共 ${sortedBreakdown.length} 项组合`, `${sortedBreakdown.length} combinations`)}
              </span>
            </div>
            <div className="usage-table-scroll">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th className="usage-table-source-th">
                      {t('模型 / 厂商 · 节点', 'Model / Provider · Node')}
                    </th>
                    <SortTh
                      label={t('输入(未缓存)', 'Fresh in')}
                      active={sortKey === 'input'}
                      asc={sortAsc}
                      onClick={() => toggleSort('input')}
                    />
                    <SortTh
                      label={t('缓存读取', 'Cache read')}
                      active={sortKey === 'cache_read'}
                      asc={sortAsc}
                      onClick={() => toggleSort('cache_read')}
                    />
                    <SortTh
                      label={t('缓存写入', 'Cache write')}
                      active={sortKey === 'cache_write'}
                      asc={sortAsc}
                      onClick={() => toggleSort('cache_write')}
                    />
                    <SortTh
                      label={t('输出', 'Output')}
                      active={sortKey === 'output'}
                      asc={sortAsc}
                      onClick={() => toggleSort('output')}
                    />
                    <SortTh
                      label={t('总计 / 占比', 'Total / Share')}
                      active={sortKey === 'total'}
                      asc={sortAsc}
                      onClick={() => toggleSort('total')}
                    />
                    <SortTh
                      label={t('调用', 'Calls')}
                      active={sortKey === 'calls'}
                      asc={sortAsc}
                      onClick={() => toggleSort('calls')}
                    />
                    <SortTh
                      label={t('最近使用', 'Last used')}
                      active={sortKey === 'last_used'}
                      asc={sortAsc}
                      onClick={() => toggleSort('last_used')}
                    />
                  </tr>
                </thead>
                <tbody>
                  {sortedBreakdown.map((row) => {
                    const pct =
                      totals.total_tokens > 0 ? (row.total_tokens / totals.total_tokens) * 100 : 0;
                    const nodeLabel = nodeDisplayName(row.node_id, row.node_name, row.is_local);
                    const provider = providerName(row.provider);
                    return (
                      <tr key={`${row.provider}:${row.model}:${row.node_id}`}>
                        <td className="usage-table-source">
                          <div className="usage-source-model" title={row.model}>
                            {row.model}
                          </div>
                          <div className="usage-source-meta" title={`${provider} · ${nodeLabel}`}>
                            <span
                              className="usage-provider-dot"
                              style={{ background: providerColor(row.provider) }}
                            />
                            <span className="usage-source-provider">{provider}</span>
                            <span className="usage-source-sep" aria-hidden="true">
                              ·
                            </span>
                            <span className="usage-source-node">{nodeLabel}</span>
                          </div>
                        </td>
                        <td className="num" title={formatExact(row.input_tokens)}>
                          {formatCompact(row.input_tokens)}
                        </td>
                        <td className="num" title={formatExact(row.cache_read_tokens)}>
                          {formatCompact(row.cache_read_tokens)}
                        </td>
                        <td className="num" title={formatExact(row.cache_write_tokens)}>
                          {formatCompact(row.cache_write_tokens)}
                        </td>
                        <td
                          className="num"
                          title={
                            row.reasoning_tokens > 0
                              ? `${formatExact(row.output_tokens)} (${t('含推理 ', 'incl. reasoning ')}${formatExact(row.reasoning_tokens)})`
                              : formatExact(row.output_tokens)
                          }
                        >
                          {formatCompact(row.output_tokens)}
                        </td>
                        <td className="num">
                          <div className="usage-total-value" title={formatExact(row.total_tokens)}>
                            <strong>{formatCompact(row.total_tokens)}</strong>
                          </div>
                          <span className="usage-share-cell">
                            <span className="usage-share-mini" aria-hidden="true">
                              <i
                                style={{
                                  width: `${Math.max(2, pct)}%`,
                                  background: providerColor(row.provider),
                                }}
                              />
                            </span>
                            <span>{formatShare(row.total_tokens, totals.total_tokens)}</span>
                          </span>
                        </td>
                        <td className="num">{formatExact(row.calls)}</td>
                        <td className="num">{ago(row.last_used_at)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}

function SortTh({
  label,
  active,
  asc,
  onClick,
}: {
  label: string;
  active: boolean;
  asc: boolean;
  onClick: () => void;
}) {
  return (
    <th className="num" aria-sort={active ? (asc ? 'ascending' : 'descending') : 'none'}>
      <button type="button" onClick={onClick}>
        <span>{label}</span>
        {active ? <span aria-hidden="true">{asc ? '↑' : '↓'}</span> : null}
      </button>
    </th>
  );
}
