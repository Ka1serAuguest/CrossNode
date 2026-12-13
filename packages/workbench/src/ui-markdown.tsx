import { useWordWrap } from './ui-word-wrap.tsx';
import { useLocale, t, type Locale } from './lib-i18n.ts';
import { Fragment, memo, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { highlightSafe, languageOf, type Token } from "./lib-highlight.ts";
import {
  parseMarkdownIncremental,
  safeHref,
  type Block,
  type IncrementalMarkdownState,
  type Inline,
} from "./lib-markdown.ts";
import { Icon } from "./ui-icons.tsx";
import { bareFileRefFromCode, fileRefFromCode, fileRefFromHref, truncatePreviewText } from "./lib-file-refs.ts";
import { BareFileChip, copyText, FileChip, ReplyLink, useReplyActions } from "./ui-file-refs.tsx";
import { menuAnchor, selectionAt, useContextMenuState } from "./ui-context-menu.tsx";
import { toast } from "./lib-store.ts";
import { ReplyImage } from "./ui-reply-image.tsx";
import { MathBlock, MathInline } from "./ui-math.tsx";

const CJK_OR_WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;

function textUnits(text: string): number {
  let units = 0;
  for (const ch of text) units += CJK_OR_WIDE.test(ch) ? 1.05 : 0.6;
  return units;
}

function cellMaxLineUnits(nodes: Inline[]): number {
  let max = 0;
  let line = 0;
  const walk = (list: Inline[]) => {
    for (const node of list) {
      switch (node.t) {
        case "br":
          if (line > max) max = line;
          line = 0;
          break;
        case "text":
        case "code":
          line += textUnits(node.v);
          break;
        case "math":
          line += Math.min(18, Math.max(2, node.v.length * 0.35));
          break;
        case "strong":
        case "em":
        case "del":
        case "link":
          walk(node.c);
          break;
        case "img":
          line += Math.max(4, textUnits(node.alt));
          break;
      }
    }
  };
  walk(nodes);
  return Math.max(max, line);
}

/**
 * Give multi-column tables sensible per-column minimum widths so narrow or CJK/code columns
 * never collapse into 2-character vertical strips while wide tables scroll horizontally.
 */
function tableColumnMinWidths(head: Inline[][], rows: Inline[][][]): (string | undefined)[] {
  const cols = head.length;
  if (cols < 3) return head.map(() => undefined);
  return head.map((headerCell, col) => {
    let maxUnits = cellMaxLineUnits(headerCell);
    for (const row of rows) {
      const cell = row[col];
      if (!cell) continue;
      const units = cellMaxLineUnits(cell);
      if (units > maxUnits) maxUnits = units;
    }
    if (maxUnits <= 4) return undefined;
    const cap = maxUnits > 50 ? 15 : 11;
    const em = Math.min(cap, Math.max(5.5, Math.round((maxUnits * 0.42 + 2) * 2) / 2));
    return `${em}em`;
  });
}

/** Reply text rendered as Markdown. Every node is a React element; nothing is parsed as HTML. */
export function Markdown({
  text,
  streaming,
}: {
  text: string;
  streaming?: boolean;
}) {
  const locale = useLocale();
  const parseState = useRef<IncrementalMarkdownState | null>(null);
  const blocks = useMemo(() => {
    const next = parseMarkdownIncremental(parseState.current, text);
    parseState.current = next;
    return next.blocks;
  }, [text]);
  const isStreaming = Boolean(streaming);
  const lastIndex = blocks.length - 1;
  return (
    <div className="md">
      {blocks.map((block, index) => (
        <MarkdownBlock
          key={index}
          block={block}
          streaming={isStreaming && index === lastIndex}
          locale={locale}
        />
      ))}
    </div>
  );
}

const MarkdownBlock = memo(function MarkdownBlock({
  block,
  streaming,
}: {
  block: Block;
  streaming: boolean;
  locale: Locale;
}) {
  return renderBlock(block, 0, streaming, false);
});

function renderBlocks(
  blocks: Block[],
  streaming?: boolean,
  tight = false,
): ReactNode {
  return blocks.map((block, index) => renderBlock(block, index, streaming, tight));
}

function renderBlock(
  block: Block,
  index: number,
  streaming?: boolean,
  tight = false,
): ReactNode {
  switch (block.t) {
    case "heading": {
      // Reply headings sit below the page and conversation titles in the outline.
      const Tag = (["h3", "h4", "h5", "h6", "h6", "h6"] as const)[
        block.level - 1
      ];
      return (
        <Tag key={index} className={"md-h md-h" + block.level}>
          {renderInline(block.c)}
        </Tag>
      );
    }
    case "para":
      return tight ? (
        <Fragment key={index}>
          {index ? <br /> : null}
          {renderInline(block.c)}
        </Fragment>
      ) : (
        <p key={index}>{renderInline(block.c)}</p>
      );
    case "code":
      return (
        <CodeBlock
          key={index}
          lang={block.lang}
          code={block.text}
          live={block.open && !!streaming}
        />
      );
    case "math":
      return <MathBlock key={index} tex={block.text} live={block.open && !!streaming} />;
    case "list": {
      const items = block.items.map((item, i) => (
        <li key={i} className={item.checked === null ? undefined : "md-task"}>
          {item.checked === null ? null : (
            <input
              type="checkbox"
              checked={item.checked}
              disabled
              aria-label={item.checked ? t("已完成", "Completed") : t("未完成", "Incomplete")}
            />
          )}
          {renderBlocks(item.blocks, streaming, block.tight)}
        </li>
      ));
      return block.ordered ? (
        <ol key={index} start={block.start === 1 ? undefined : block.start}>
          {items}
        </ol>
      ) : (
        <ul key={index}>{items}</ul>
      );
    }
    case "quote":
      return (
        <blockquote key={index}>
          {renderBlocks(block.blocks, streaming)}
        </blockquote>
      );
    case "table": {
      const minWidths = tableColumnMinWidths(block.head, block.rows);
      const cellStyle = (col: number) => {
        const textAlign = block.align[col] ?? undefined;
        const minWidth = minWidths[col];
        if (!textAlign && !minWidth) return undefined;
        return { textAlign, minWidth };
      };
      return (
        <div
          key={index}
          className="md-table"
          tabIndex={0}
          role="region"
          aria-label={t("表格", "Table")}
        >
          <table>
            <thead>
              <tr>
                {block.head.map((cell, c) => (
                  <th key={c} style={cellStyle(c)}>
                    {renderInline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c} style={cellStyle(c)}>
                      {renderInline(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case "hr":
      return <hr key={index} />;
  }
}

function renderInline(nodes: Inline[]): ReactNode {
  return nodes.map((node, index) => {
    switch (node.t) {
      case "text":
        return <Fragment key={index}>{node.v}</Fragment>;
      case "br":
        return <br key={index} />;
      case "code": {
        const code = (
          <code key={index} className="md-code">
            {node.v}
          </code>
        );
        const ref = fileRefFromCode(node.v);
        if (ref) return <FileChip key={index} fileRef={ref} fallback={code} />;
        const bare = bareFileRefFromCode(node.v);
        return bare ? <BareFileChip key={index} bare={bare} fallback={code} /> : code;
      }
      case "math":
        return <MathInline key={index} tex={node.v} display={node.display} />;
      case "strong":
        return <strong key={index}>{renderInline(node.c)}</strong>;
      case "em":
        return <em key={index}>{renderInline(node.c)}</em>;
      case "del":
        return <del key={index}>{renderInline(node.c)}</del>;
      case "link": {
        const href = safeHref(node.href);
        if (href)
          return (
            <ReplyLink key={index} href={href}>
              {renderInline(node.c)}
            </ReplyLink>
          );
        const plain = (
          <span key={index} title={node.href}>
            {renderInline(node.c)}
          </span>
        );
        const ref = fileRefFromHref(node.href);
        return ref ? (
          <FileChip key={index} fileRef={ref} fallback={plain}>
            {renderInline(node.c)}
          </FileChip>
        ) : (
          plain
        );
      }
      case "img":
        return <ReplyImage key={index} src={node.src} alt={node.alt} />;
    }
  });
}

const COLLAPSE_AT = 30;
const PREVIEW_LINES = 20;
const EMPTY_TOKENS: Token[] = [];

function countLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function firstLines(text: string, limit: number): string {
  let seen = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      seen++;
      if (seen === limit) return text.slice(0, i);
    }
  }
  return text;
}

const MemoCodeTokens = memo(function CodeTokens({ tokens }: { tokens: Token[] }) {
  return (
    <>
      {tokens.map((token, index) =>
        token.k === "plain" ? (
          <Fragment key={index}>{token.v}</Fragment>
        ) : (
          <span key={index} className={"tk-" + token.k}>
            {token.v}
          </span>
        ),
      )}
    </>
  );
});

export const CodeBlock = memo(function CodeBlock({
  lang,
  code,
  live,
}: {
  lang: string;
  code: string;
  live?: boolean;
}) {
  useLocale();
  const wrap = useWordWrap('markdown');
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const isLive = Boolean(live);
  const lines = useMemo(() => (isLive ? 0 : countLines(code)), [code, isLive]);
  const collapsible = !isLive && lines > COLLAPSE_AT;
  const shown = useMemo(
    () => (collapsible && !expanded ? firstLines(code, PREVIEW_LINES) : code),
    [code, collapsible, expanded],
  );
  const display = useMemo(() => truncatePreviewText(shown), [shown]);
  const lastNl = isLive ? display.text.lastIndexOf("\n") : -1;
  const settledCode = isLive
    ? lastNl >= 0
      ? display.text.slice(0, lastNl + 1)
      : ""
    : display.text;
  const activeLine = isLive
    ? lastNl >= 0
      ? display.text.slice(lastNl + 1)
      : display.text
    : "";
  const settledTokens = useMemo(
    () => (settledCode ? highlightSafe(settledCode, lang) : EMPTY_TOKENS),
    [settledCode, lang],
  );
  const activeTokens = useMemo(
    () => (activeLine ? highlightSafe(activeLine, lang) : EMPTY_TOKENS),
    [activeLine, lang],
  );
  const copy = async () => {
    await copyText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const quote = useReplyActions()?.quote;
  const menu = useContextMenuState();
  const openMenu = (event: ReactMouseEvent<HTMLElement>) => {
    // Selected text inside the block, and the browser's own menu (Shift), are not ours.
    if (event.defaultPrevented || event.shiftKey || selectionAt(event.clientX, event.clientY)) return;
    event.preventDefault();
    const total = isLive ? countLines(code) : lines;
    const fenced = "```" + (lang || "") + "\n" + code.replace(/\n$/, "") + "\n```";
    menu.open(menuAnchor(event), event.currentTarget, {
      label: t("代码块", "Code block"),
      header: { title: t("代码块", "Code block"), meta: (lang || t("代码", "Code")) + " · " + total + t(" 行", total === 1 ? " line" : " lines") },
      groups: [
        [
          { id: "copy", label: t("复制代码", "Copy code"), icon: <Icon name="copy" size={16} />,
            onSelect: () => void copyText(code).then(() => toast(t("已复制代码", "Code copied"), "ok")) },
          { id: "copy-md", label: t("复制为 Markdown 代码块", "Copy as Markdown code block"), icon: <Icon name="code" size={16} />,
            onSelect: () => void copyText(fenced).then(() => toast(t("已复制 Markdown 代码块", "Markdown code block copied"), "ok")) },
          ...(quote && !isLive ? [{ id: "quote", label: t("引用到输入框", "Quote in message"), icon: <Icon name="quote" size={16} />,
            onSelect: () => quote(fenced) }] : []),
        ],
        collapsible ? [{ id: "expand", label: expanded ? t("收起", "Collapse") : t("展开全部 ", "Show all ") + lines + t(" 行", " lines"),
          icon: <Icon name="expand" size={16} />, onSelect: () => setExpanded((value) => !value) }] : [],
      ],
    }, event.currentTarget);
  };
  return (
    <figure {...wrap.props} className="md-pre" data-lang={languageOf(lang) ?? undefined} onContextMenu={openMenu}>
      <figcaption className="md-pre-head">
        <span className="md-pre-lang">{lang || t("代码", "Code")}</span>
        {isLive ? <span className="md-pre-live">{t("生成中…", "Generating…")}</span> : null}
        {wrap.button}
        <button
          type="button"
          aria-label={copied ? t("已复制", "Copied") : t("复制", "Copy")}
          className="md-pre-copy"
          onClick={() => void copy()}
          aria-live="polite"
        >
          <Icon name={copied ? "check" : "copy"} size={13} />
          <span>{copied ? t("已复制", "Copied") : t("复制", "Copy")}</span>
        </button>
      </figcaption>
      {display.truncated ? (
        <div className="file-pane-truncated" role="status">
          <span>{t("仅显示开头部分：此代码块过大，无法完整展示，点击右上角可复制全文。", "Only the beginning is shown: This code block is too large to display in full. Use Copy for the full text.")}</span>
        </div>
      ) : null}
      <pre tabIndex={0}>
        <code>
          <MemoCodeTokens tokens={settledTokens} />
          {isLive ? <MemoCodeTokens tokens={activeTokens} /> : null}
        </code>
      </pre>
      {collapsible ? (
        <button
          type="button"
          className="md-pre-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t("收起", "Collapse") : t("展开全部 ", "Show all ") + lines + t(" 行", " lines")}
        </button>
      ) : null}
      {menu.element}
    </figure>
  );
});
