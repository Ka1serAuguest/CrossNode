import { useState } from 'react';
import { t as tr, useLocale } from './lib-i18n.ts';
import { Icon } from './ui-icons.tsx';
import {
  describeHandoffEngine,
  describeHandoffMode,
  describeRecoveryAction,
  type AgentHandoffView,
  type HandoffSummaryView,
} from './lib-handoff-view.ts';
import {
  endpointName,
  endpointSubtitle,
  engineTone,
  handoffModeTone,
  langOf,
  rawSummaryView,
  recoveryTone,
  resolveSummaryOpen,
  sectionBodyView,
  summarizeCounts,
  summaryPreview,
} from './lib-cc-compact.ts';
import './styles-cc-handoff.css';

/**
 * Collapsible CC 9-section handoff summary. The header carries the engine badge and the counts,
 * so a collapsed card still answers "what was handed over and how much"; expanding shows every
 * section plus the post-compaction recovery block. A summary without structured sections falls
 * back to the raw Markdown so an older backend still renders something readable.
 */
export function CcHandoffSummaryCard({
  summary,
  defaultOpen,
}: {
  summary: HandoffSummaryView;
  defaultOpen?: boolean;
}) {
  const locale = useLocale();
  const lang = langOf(locale);
  const [open, setOpen] = useState(() => resolveSummaryOpen(summary, defaultOpen));
  const counts = summarizeCounts(summary);
  const preview = summaryPreview(summary);
  const tone = engineTone(summary.engine);
  const recovery = summary.recovery;
  const raw = summary.sections.length ? null : rawSummaryView(summary.rawSummary);

  return (
    <section className="cc-handoff" data-engine={tone} data-open={open ? '1' : undefined}>
      <button
        type="button"
        className="cc-handoff-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="chev" size={13} className="cc-handoff-chev" />
        <span className="cc-handoff-title">{tr('交接摘要', 'Handoff summary')}</span>
        <span className="cc-handoff-badge" data-tone={tone}>
          {describeHandoffEngine(summary.engine, lang)}
        </span>
        {counts.sections > 0 ? (
          <span className="cc-handoff-count">
            {tr(`${counts.sections} 段`, `${counts.sections} sections`)}
          </span>
        ) : null}
        {counts.recentFiles > 0 ? (
          <span className="cc-handoff-count">
            {tr(`近期文件 ${counts.recentFiles}`, `Recent files ${counts.recentFiles}`)}
          </span>
        ) : null}
        {counts.pendingTasks > 0 ? (
          <span className="cc-handoff-count">
            {tr(`待办 ${counts.pendingTasks}`, `Pending ${counts.pendingTasks}`)}
          </span>
        ) : null}
      </button>
      {!open && preview ? <p className="cc-handoff-preview">{preview}</p> : null}

      {open ? (
        <div className="cc-handoff-body">
          {summary.customInstructions ? (
            <p className="cc-handoff-custom">
              <span className="cc-handoff-custom-label">
                {tr('自定义指令', 'Custom instructions')}
              </span>
              {summary.customInstructions}
            </p>
          ) : null}

          {/* What you need in order to resume comes first; the numbered narrative follows below. */}
          {counts.hasRecovery && recovery ? (
            <div className="cc-handoff-recovery">
              <h4 className="cc-handoff-recovery-title">
                {tr('压缩后恢复', 'Post-compaction recovery')}
              </h4>
              {recovery.recentFiles.length ? (
                <div className="cc-handoff-tier">
                  <h5>
                    {tr(
                      `近期文件（${recovery.recentFiles.length}）`,
                      `Recent files (${recovery.recentFiles.length})`,
                    )}
                  </h5>
                  <ul className="cc-handoff-files">
                    {recovery.recentFiles.map((file) => (
                      <li key={file.path}>
                        <span className="cc-handoff-file-path" title={file.path}>
                          {file.path}
                        </span>
                        <span
                          className="cc-handoff-file-action"
                          data-action={recoveryTone(file.action)}
                        >
                          {describeRecoveryAction(file.action, lang)}
                        </span>
                        {file.snippet ? (
                          <details className="cc-handoff-source">
                            <summary>{tr('查看代码片段', 'Show code excerpt')}</summary>
                            <pre className="cc-handoff-file-snippet"><code>{file.snippet}</code></pre>
                          </details>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {recovery.pendingTasks.length ? (
                <div className="cc-handoff-group">
                  <h5>
                    {tr(
                      `待办（${recovery.pendingTasks.length}）`,
                      `Pending tasks (${recovery.pendingTasks.length})`,
                    )}
                  </h5>
                  <ul>
                    {recovery.pendingTasks.map((task) => (
                      <li key={task}>{task}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {recovery.gitStatusSummary ? (
                <details className="cc-handoff-git">
                  <summary className="cc-handoff-git-label">{tr('Git 状态与变更统计', 'Git status and diff stats')}</summary>
                  <pre className="cc-handoff-file-snippet">{recovery.gitStatusSummary}</pre>
                </details>
              ) : null}
              {recovery.activeSkills.length ? (
                <div className="cc-handoff-group">
                  <h5>{tr('生效技能', 'Active skills')}</h5>
                  <ul className="cc-handoff-skills">
                    {recovery.activeSkills.map((skill) => (
                      <li key={skill}>{skill}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          {summary.sections.length ? (
            <div className="cc-handoff-tier">
              <h5>
                {tr(
                  `${summary.sections.length} 段结构化摘要`,
                  `${summary.sections.length} structured sections`,
                )}
              </h5>
              <ol className="cc-handoff-sections">
                {summary.sections.map((section) => {
                  const body = sectionBodyView(section.body);
                  return (
                    <li key={section.key + ':' + section.index} className="cc-handoff-section">
                      <h4 className="cc-handoff-section-title">
                        <span className="cc-handoff-section-index">{section.index}</span>
                        {section.title}
                      </h4>
                      <p className="cc-handoff-section-body">{body.text}</p>
                      {body.truncated ? (
                        <p className="cc-handoff-truncated">
                          {tr('内容较长，已截断显示。', 'Truncated for length.')}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </div>
          ) : raw && raw.text ? (
            <div className="cc-handoff-raw">
              {raw.truncated ? (
                <p className="cc-handoff-truncated">
                  {tr('原文较长，已截断显示。', 'Raw summary truncated.')}
                </p>
              ) : null}
              <pre>{raw.text}</pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Timeline divider for a main-Agent switch: previous Agent → new Agent, how the context was
 * handed over, and the full summary behind a collapse.
 */
export function AgentHandoffTurnCard({
  handoff,
  summary,
}: {
  handoff: AgentHandoffView;
  summary?: HandoffSummaryView | null;
}) {
  const locale = useLocale();
  const lang = langOf(locale);
  const fromName = endpointName(handoff.from, tr('原 Agent', 'Previous agent'));
  const toName = endpointName(handoff.to, tr('新 Agent', 'New agent'));
  const fromSub = endpointSubtitle(handoff.from, lang);
  const toSub = endpointSubtitle(handoff.to, lang);
  const tone = handoffModeTone(handoff.mode);

  return (
    <section className="cc-agent-handoff" data-mode={tone}>
      <div className="cc-agent-handoff-row">
        <span className="cc-agent-handoff-endpoint">
          <strong>{fromName}</strong>
          {fromSub ? <span className="cc-agent-handoff-sub">{fromSub}</span> : null}
        </span>
        <Icon name="chev" size={13} className="cc-agent-handoff-arrow" />
        <span className="cc-agent-handoff-endpoint" data-role="to">
          <strong>{toName}</strong>
          {toSub ? <span className="cc-agent-handoff-sub">{toSub}</span> : null}
        </span>
        <span className="cc-handoff-badge" data-tone={tone}>
          {describeHandoffMode(handoff.mode, lang)}
        </span>
        {handoff.customEdited ? (
          <span className="cc-agent-handoff-edited">{tr('已手动编辑', 'Edited by hand')}</span>
        ) : null}
      </div>
      {handoff.instructions ? (
        <p className="cc-agent-handoff-instructions">{handoff.instructions}</p>
      ) : null}
      {summary ? <CcHandoffSummaryCard summary={summary} /> : null}
    </section>
  );
}
