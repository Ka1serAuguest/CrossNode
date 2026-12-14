import { useMemo, useState, type ReactNode } from 'react';
import type {
  DashboardContextBreakdown,
  DashboardContextCategory,
} from '../../contracts/src/dashboard.ts';
import { t, useLocale } from './lib-i18n.ts';
import {
  buildContextBreakdownModel,
  CONTEXT_BREAKDOWN_CATEGORY_ORDER,
  contextCategoryDescription,
  contextCategoryLabel,
  formatCompactTokens,
  formatContextShare,
  messagePartLabel,
  orderContextBreakdownCategories,
  type AutoCompactWindowOption,
  type ContextBreakdownModel,
  type ContextBreakdownSegment,
  type ContextMessageMixSegment,
  type ContextMessagePartId,
} from './lib-dashboard-reading.ts';
import { SmoothHeight } from './ui-smooth-height.tsx';
import { Icon } from './ui-icons.tsx';
import './styles-context-breakdown.css';

export {
  buildContextBreakdownModel,
  CONTEXT_BREAKDOWN_CATEGORY_ORDER,
  contextCategoryLabel,
  formatCompactTokens,
  messagePartLabel,
  orderContextBreakdownCategories,
  type ContextBreakdownModel,
  type ContextBreakdownSegment,
  type ContextMessageMixSegment,
  type ContextMessagePartId,
};

export interface ContextBreakdownPanelProps {
  variant?: 'popover' | 'sidebar';
  breakdown?: DashboardContextBreakdown | null;
  usedTokens?: number | null;
  windowTokens?: number | null;
  autoCompact?: AutoCompactWindowOption | null;
  stale?: boolean;
  /** Rendered under the table, e.g. tokens until auto-compact and a compact action. */
  footer?: (model: ContextBreakdownModel) => ReactNode;
}

export function ContextFooter({
  untilAutoCompact,
  windowTokens,
  modelWindowTokens,
}: {
  untilAutoCompact: number | null;
  windowTokens: number | null;
  modelWindowTokens: number | null;
}) {
  if (untilAutoCompact === null && !modelWindowTokens) return null;
  const ratio = untilAutoCompact !== null && windowTokens ? untilAutoCompact / windowTokens : null;
  const level =
    ratio === null ? undefined : ratio < 0.05 ? 'full' : ratio < 0.15 ? 'high' : undefined;
  return (
    <div className="ctx-footer">
      <span className="ctx-footer-text" data-level={level}>
        {untilAutoCompact !== null
          ? t(
              `距自动压缩还剩 ${formatCompactTokens(untilAutoCompact)}`,
              `${formatCompactTokens(untilAutoCompact)} until auto-compact`,
            )
          : null}
      </span>
      {modelWindowTokens ? (
        <span className="ctx-footer-model">
          {t(`模型窗口 ${formatCompactTokens(modelWindowTokens)}`, `${formatCompactTokens(modelWindowTokens)} model`)}
        </span>
      ) : null}
    </div>
  );
}

type DetailGroup = {
  id: string;
  label: string;
  count: string;
  items: Array<{ key: string; name: string; tokens: number }>;
  note?: string;
};

/**
 * Context window breakdown shared by all 7 providers: what occupies the window, what is held
 * in reserve, what is loaded only on demand, and per-item details. Estimated categories stay
 * labelled as such; deferred items never claim a share of the window.
 */
export function ContextBreakdownPanel({
  variant = 'popover',
  breakdown = null,
  usedTokens = null,
  windowTokens = null,
  autoCompact,
  stale = false,
  footer,
}: ContextBreakdownPanelProps) {
  const locale = useLocale();
  const [messagesOpen, setMessagesOpen] = useState(false);
  const [openDetail, setOpenDetail] = useState<string | null>(null);

  const model = useMemo(
    () => buildContextBreakdownModel({ breakdown, usedTokens, windowTokens, autoCompact }),
    [breakdown, usedTokens, windowTokens, autoCompact],
  );
  const {
    categories,
    used,
    denominator,
    percent,
    segments,
    allEstimated,
    messageParts,
    messageMixSegments,
    usedCategories,
    reserveCategories,
    deferredCategories,
  } = model;

  const windowTitle = model.usingCustomThreshold && model.modelWindowTokens
    ? t(
        `按自动压缩阈值 ${formatCompactTokens(denominator, locale)} 计算 · 模型窗口 ${formatCompactTokens(model.modelWindowTokens, locale)}`,
        `Capped at ${formatCompactTokens(denominator, locale)} for auto-compact · ${formatCompactTokens(model.modelWindowTokens, locale)} model`,
      )
    : undefined;

  // Largest first, like the bar reads left to right; reserve segments stay at the end.
  const byTokens = (a: { tokens: number }, b: { tokens: number }) => b.tokens - a.tokens;
  const sortedUsed = [...usedCategories].sort(byTokens);
  const sortedSegments = [
    ...segments
      .filter((segment) => segment.category.kind === 'used')
      .sort((a, b) => byTokens(a.category, b.category)),
    ...segments.filter((segment) => segment.category.kind !== 'used'),
  ];

  const details = breakdown?.details;
  const estimated = Boolean(breakdown && (allEstimated || breakdown.basis !== 'native'));
  const showMessageMix = messageMixSegments.length > 0 && messageParts.length > 0;
  const messageTotal = messageParts.reduce((sum, part) => sum + part.tokens, 0);

  const detailGroups: DetailGroup[] = [];
  const activeTools = (details?.mcp_tools ?? []).filter((tool) => !tool.deferred);
  const deferredTools = (details?.mcp_tools ?? []).filter((tool) => tool.deferred);
  if (activeTools.length)
    detailGroups.push({
      id: 'mcp_tools',
      label: t('MCP 工具', 'MCP tools'),
      count: String(activeTools.length),
      items: [...activeTools].sort(byTokens).map((tool) => ({
        key: `${tool.server}:${tool.name}`,
        name: `${tool.server} · ${tool.name}`,
        tokens: tool.tokens,
      })),
    });
  if (deferredTools.length)
    detailGroups.push({
      id: 'deferred_mcp_tools',
      label: t('延迟 MCP 工具', 'Deferred MCP tools'),
      count: String(deferredTools.length),
      items: [...deferredTools].sort(byTokens).map((tool) => ({
        key: `${tool.server}:${tool.name}`,
        name: `${tool.server} · ${tool.name}`,
        tokens: tool.tokens,
      })),
    });
  if (details?.memory_files?.length)
    detailGroups.push({
      id: 'memory_files',
      label: t('记忆文件', 'Memory files'),
      count: String(details.memory_files.length),
      items: [...details.memory_files].sort(byTokens).map((file) => ({
        key: file.path,
        name: file.path,
        tokens: file.tokens,
      })),
    });
  if (details?.skills)
    detailGroups.push({
      id: 'skills',
      label: t('技能', 'Skills'),
      count: `${details.skills.included} / ${details.skills.total}`,
      items: [],
      note: t(
        `已加载 ${details.skills.included} / ${details.skills.total} 个 · ${formatCompactTokens(details.skills.tokens, locale)}`,
        `${details.skills.included} of ${details.skills.total} loaded · ${formatCompactTokens(details.skills.tokens, locale)}`,
      ),
    });

  // Deferred items are not in the window, so their share column stays empty (no dash).
  const share = (category: DashboardContextCategory) =>
    category.kind === 'deferred'
      ? ''
      : (formatContextShare(category.tokens, denominator, locale) ?? '');

  const row = (category: DashboardContextCategory) => {
    const expandable = category.id === 'messages' && showMessageMix;
    const cells = (
      <>
        <i
          className="ctx-swatch"
          data-id={category.id}
          data-kind={category.kind}
          aria-hidden="true"
        />
        <span className="ctx-row-label">
          <span className="ctx-row-name" title={contextCategoryDescription(category.id)}>
            {contextCategoryLabel(category.id)}
          </span>
          {!allEstimated && category.quality === 'estimated' ? (
            <span
              className="ctx-row-quality"
              title={t('该项为估算值。', 'This value is estimated.')}
            >
              {t('估算', 'Est.')}
            </span>
          ) : null}
          {expandable ? <Icon name="chev" size={11} className="ctx-row-chev" /> : null}
        </span>
        <span className="ctx-row-tokens">{formatCompactTokens(category.tokens, locale)}</span>
        <span className="ctx-row-share">{share(category)}</span>
      </>
    );
    if (!expandable)
      return (
        <li key={category.id} className="ctx-row" data-id={category.id} data-kind={category.kind}>
          {cells}
        </li>
      );
    return (
      <li key={category.id} className="ctx-row-group">
        <button
          type="button"
          className="ctx-row ctx-row-toggle"
          data-id={category.id}
          data-kind={category.kind}
          aria-expanded={messagesOpen}
          onClick={() => setMessagesOpen((open) => !open)}
        >
          {cells}
        </button>
        <SmoothHeight>
          {messagesOpen ? (
            <div className="ctx-mix-panel">
              <span className="ctx-mix" role="img" aria-label={t('消息构成', 'Message mix')}>
                {messageMixSegments.map((part) => (
                  <span
                    key={part.id}
                    className="ctx-mix-seg"
                    data-id={part.id}
                    data-zero={part.tokens > 0 ? undefined : '1'}
                    style={{ width: `${part.width.toFixed(2)}%` }}
                  />
                ))}
              </span>
              <ul className="ctx-list ctx-sublist">
                {messageParts.map((part) => (
                  <li key={part.id} className="ctx-row" data-part={part.id}>
                    <i
                      className="ctx-swatch ctx-swatch-part"
                      data-part={part.id}
                      aria-hidden="true"
                    />
                    <span className="ctx-row-label">
                      <span className="ctx-row-name">{part.label}</span>
                    </span>
                    <span className="ctx-row-tokens">
                      {formatCompactTokens(part.tokens, locale)}
                    </span>
                    <span className="ctx-row-share" title={t('占消息的比例', 'Share of messages')}>
                      {formatContextShare(part.tokens, messageTotal, locale) ?? ''}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </SmoothHeight>
      </li>
    );
  };

  return (
    <div
      className="ctx-breakdown"
      data-variant={variant}
      data-stale={stale ? 'true' : undefined}
      aria-label={t('上下文占用构成', 'Context usage breakdown')}
    >
      <header
        className="ctx-head"
        title={
          model.usingCustomThreshold
            ? t(
                '按自动压缩阈值估算剩余空间和缓冲区。',
                'Free space and buffer are estimated from the auto-compact threshold.',
              )
            : estimated
              ? t(
                  '分类由 Crossnode 估算，总量以 Provider 上报为准。',
                  'Categories are estimated by Crossnode. The total follows the provider report.',
                )
              : breakdown
                ? t('分类由 Provider 原生上报。', 'Categories are reported natively by the provider.')
                : undefined
        }
      >
        {percent !== null ? (
          <span className="ctx-pct" data-over={percent >= 90 ? '1' : undefined}>
            {`${percent}%`}
            <span className="ctx-pct-label">{t('已用', 'used')}</span>
          </span>
        ) : null}
        {estimated ? <span className="ctx-basis">{t('估算', 'Estimated')}</span> : null}
        <span className="ctx-used" title={windowTitle}>
          {used === null
            ? t('用量未上报', 'Usage not reported')
            : `${formatCompactTokens(used, locale)}${denominator === null ? '' : ` / ${formatCompactTokens(denominator, locale)}`}`}
        </span>
      </header>

      {breakdown && categories.length > 0 ? (
        <>
          <div
            className="ctx-bar"
            role="img"
            aria-label={t(`上下文占用 ${percent ?? 0}%`, `Context usage ${percent ?? 0}%`)}
          >
            {sortedSegments.map(({ category, width }) => (
              <span
                key={category.id}
                className="ctx-seg"
                data-id={category.id}
                data-kind={category.kind}
                style={{ width: `${width.toFixed(2)}%` }}
                title={`${contextCategoryLabel(category.id)} · ${formatCompactTokens(category.tokens, locale)}`}
              />
            ))}
          </div>

          {sortedUsed.length ? (
            <ol className="ctx-list" data-group="used">
              {sortedUsed.map(row)}
            </ol>
          ) : null}
          {reserveCategories.length ? (
            <ol className="ctx-list" data-group="reserve">
              {reserveCategories.map(row)}
            </ol>
          ) : null}
          {deferredCategories.length ? (
            <ol className="ctx-list" data-group="deferred">
              {deferredCategories.map(row)}
            </ol>
          ) : null}

          {detailGroups.length ? (
            <ul className="ctx-details" aria-label={t('明细', 'Details')}>
              {detailGroups.map((group) => {
                const open = openDetail === group.id;
                return (
                  <li key={group.id} className="ctx-detail-group">
                    <button
                      type="button"
                      className="ctx-detail-toggle"
                      aria-expanded={open}
                      onClick={() => setOpenDetail(open ? null : group.id)}
                    >
                      <Icon name="chev" size={10} className="ctx-details-chev" />
                      <span className="ctx-detail-label">{group.label}</span>
                      <span className="ctx-detail-count">{group.count}</span>
                    </button>
                    <SmoothHeight>
                      {open ? (
                        group.items.length ? (
                          <ul className="ctx-detail-items">
                            {group.items.map((item) => (
                              <li key={item.key}>
                                <span className="ctx-detail-name" title={item.name}>
                                  {item.name}
                                </span>
                                <span className="ctx-detail-tokens">
                                  {formatCompactTokens(item.tokens, locale)}
                                </span>
                              </li>
                            ))}
                          </ul>
                        ) : group.note ? (
                          <p className="ctx-detail-line">{group.note}</p>
                        ) : null
                      ) : null}
                    </SmoothHeight>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </>
      ) : (
        <p className="ctx-empty">
          {t(
            '该会话暂未上报上下文分类。',
            'This session has not reported a context breakdown yet.',
          )}
        </p>
      )}
      {footer ? footer(model) : model.usingCustomThreshold && (
        <ContextFooter
          untilAutoCompact={model.untilAutoCompact}
          windowTokens={model.denominator}
          modelWindowTokens={model.modelWindowTokens}
        />
      )}
    </div>
  );
}
