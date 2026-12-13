import { useWordWrap } from './ui-word-wrap.tsx';
import { useState } from 'react';
// Operation rows read in English regardless of the app language; see `opT`.
import { opT as tr, useLocale } from './lib-i18n.ts';
import type { StepView } from './lib-step-detail.ts';
import { Icon } from './ui-icons.tsx';
import './styles-step-detail.css';

function CopyButton({ text }: { text: string }) {
  useLocale();
  const [copied, setCopied] = useState(false);
  return <button type="button" className="step-copy" data-copied={copied ? '1' : undefined}
    aria-label={copied ? tr('已复制', 'Copied') : tr('复制', 'Copy')} title={copied ? tr('已复制', 'Copied') : tr('复制', 'Copy')}
    onClick={() => void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    }, () => undefined)}>
    <Icon name={copied ? 'check' : 'copy'} size={13} />
  </button>;
}

/** A file in a result list reads by its name; the folder follows, quieter. */
function FileHeading({ path }: { path: string }) {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const name = cut < 0 ? path : path.slice(cut + 1);
  const folder = cut < 0 ? '' : path.slice(0, cut);
  return <div className="step-file-head" title={path}>
    <span className="step-file-name">{name}</span>
    {folder ? <span className="step-file-dir">{folder}</span> : null}
  </div>;
}

function NumberedLines({ lines }: { lines: { line?: number; text: string }[] }) {
  return <pre className="step-lines">{lines.map((line, row) => <span key={row} className="step-line-row">
    <span className="step-line-no">{line.line ?? ''}</span>{line.text || ' '}{'\n'}
  </span>)}</pre>;
}

function More() {
  useLocale();
  return <div className="step-view-more">{tr('… 其余内容已省略', '… the rest is omitted')}</div>;
}

const COMPACT_DIFF_LINES = 10;

/** The readable part of an expanded step; the raw request and response stay separate. */
export function StepViewBody({ view, running = false, compact = false }: {
  view: StepView;
  running?: boolean;
  compact?: boolean;
}) {
  useLocale();
  const wrap = useWordWrap('tools');
  switch (view.kind) {
    case 'command': {
      const [head, ...rest] = view.script.split(/(\s+)/);
      return <div className="step-view" data-view="command">
        <div className="step-code">
          <pre><span className="step-code-prompt" aria-hidden="true">$ </span><span className="step-code-program">{head}</span>{rest.join('')}</pre>
          <CopyButton text={view.script} />
        </div>
        {view.output ? <pre className="step-output">{view.output}</pre> : null}
      </div>;
    }
    case 'diff':
      return <div className="step-view" data-view="diff">
        {view.files.map((file, index) => {
          const allLines = compact ? file.hunks.flat() : null;
          const hiddenLines = allLines ? Math.max(0, allLines.length - COMPACT_DIFF_LINES) : 0;
          const hunksToShow = allLines ? [allLines.slice(0, COMPACT_DIFF_LINES)] : file.hunks;
          return <div className="step-diff" key={file.path + ':' + index}>
            {/* The row already names a single file. */}
            {view.files.length > 1 ? <FileHeading path={file.path} /> : null}
            {hunksToShow.map((hunk, at) => <pre className="step-diff-hunk" key={at}>
              {hunk.map((line, row) => <span key={row} className="step-diff-line" data-op={line.op === '+' ? 'add' : line.op === '-' ? 'del' : undefined}>
                <span className="step-diff-sign" aria-hidden="true">{line.op}</span>{line.text || ' '}{'\n'}
              </span>)}
            </pre>)}
            {hiddenLines > 0
              ? <div className="step-view-more">{tr('… +{0} 行', '… +{0} lines', { 0: hiddenLines })}</div>
              : file.truncated ? <More /> : null}
          </div>;
        })}
      </div>;
    case 'search': {
      // The row already shows the query and its scope; the detail is the matches, in one well.
      const matches = view.groups.reduce((total, group) => total + group.lines.length, 0);
      const files = view.groups.length;
      return <div className="step-view" data-view="search" {...(files ? wrap.props : {})}>
        {files ? <div className="step-view-meta wrap-actions">
          {wrap.button}
          {tr('{0} 处匹配，{1} 个文件', `${matches === 1 ? '1 match' : '{0} matches'} in ${files === 1 ? '1 file' : '{1} files'}`, { 0: matches, 1: files })}
        </div> : null}
        {files ? <div className="step-results" tabIndex={0}>
          {view.groups.map((group, index) => <div className="step-result-file" key={group.path + ':' + index}>
            <FileHeading path={group.path} />
            <NumberedLines lines={group.lines} />
          </div>)}
        </div> : null}
        {view.text ? <pre className="step-output">{view.text}</pre> : null}
        {!files && !view.text ? (
          running ? (
            <div className="step-query">
              <span className="step-query-text">{view.query}</span>
              {view.scope ? <span className="step-query-scope">{tr('范围', 'in')} <code>{view.scope}</code></span> : null}
            </div>
          ) : (
            <div className="step-view-more">{tr('没有匹配结果', 'No matches')}</div>
          )
        ) : null}
      </div>;
    }
    case 'read':
      return <div className="step-view" data-view="read" {...(view.files.length ? wrap.props : {})}>
        {view.files.length > 0 && <div className="wrap-actions">{wrap.button}</div>}
        <div className="step-results" tabIndex={0}>
          {view.files.map((file, index) => <div className="step-result-file" key={file.path + ':' + index}>
            {view.files.length > 1 || !file.start ? <FileHeading path={file.path} /> : null}
            {file.start
              ? <NumberedLines lines={file.text.split('\n').map((text, row) => ({ line: file.start + row, text }))} />
              : <pre className="step-lines step-lines-plain">{file.text}</pre>}
            {file.truncated ? <More /> : null}
          </div>)}
        </div>
      </div>;
  }
}
