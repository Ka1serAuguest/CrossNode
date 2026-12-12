import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import { getLocale, setLocale } from '../packages/workbench/src/lib-i18n.ts';
import {
  HANDOFF_MODES,
  MAX_COMPACT_INSTRUCTIONS,
  MAX_CUSTOM_SUMMARY,
  buildPrepareHandoffParams,
  buildSwitchAgentParams,
  describeHandoffMode,
  parsePrepareHandoff,
  recommendHandoffMode,
} from '../packages/workbench/src/lib-handoff-view.ts';
import {
  agentSwitchGate,
  buildSwitchProfileOptions,
  canFallbackToInstant,
  classifyHandoffFailure,
  handoffStrategyNotice,
  langOf,
  recommendHandoffStrategy,
  selectableProfileOptions,
  switchGateHint,
} from '../packages/workbench/src/lib-agent-switch.ts';

function withLocale<T>(locale: 'zh-CN' | 'en', run: () => T): T {
  const previous = getLocale();
  setLocale(locale);
  try {
    return run();
  } finally {
    setLocale(previous);
  }
}

/** Keep React's server-only warnings out of the test output. */
function renderQuiet(node: ReactElement): string {
  const original = console.error;
  console.error = () => {};
  try {
    return renderToStaticMarkup(node);
  } finally {
    console.error = original;
  }
}

const AVATAR_STUB = `import { jsx } from 'react/jsx-runtime';
export function Avatar({ label, size }) {
  return jsx('span', { 'data-avatar': String(label ?? ''), 'data-size': String(size ?? 0) });
}`;

const ICON_STUB = `import { jsx } from 'react/jsx-runtime';
export function Icon({ name, className }) {
  return jsx('i', { 'data-icon': String(name ?? ''), className });
}`;

const DIALOG_STUBS: Record<string, string> = {
  'ui-avatar.tsx': AVATAR_STUB,
  'ui-icons.tsx': ICON_STUB,
  'ui-provider-mark.tsx': `import { jsx } from 'react/jsx-runtime';
export function ProviderMark({ provider }) {
  return jsx('i', { 'data-provider': String(provider ?? '') });
}`,
  'ui-kit.tsx': `import { jsx } from 'react/jsx-runtime';
export function Button({ variant, small, busy, icon, iconOnly, children, ...rest }) {
  return jsx('button', { className: 'btn', ...rest, children });
}
export function Dialog({ title, description, children, footer }) {
  return jsx('div', { className: 'dlg', children: [
    title ? jsx('h2', { className: 'dlg-title', children: title }) : null,
    description ? jsx('p', { className: 'dlg-desc', children: description }) : null,
    children,
    footer ?? null,
  ] });
}
export function Field({ label, hint, children }) {
  return jsx('div', { className: 'field', children: [
    jsx('span', { className: 'field-label', children: label }),
    children,
    hint ? jsx('span', { className: 'hint', children: hint }) : null,
  ] });
}
export function Notice({ tone, title, detail, action }) {
  return jsx('div', { className: 'notice', 'data-tone': String(tone ?? 'muted'), children: [
    title ? jsx('b', { children: title }) : null,
    detail ? jsx('span', { children: detail }) : null,
    action ?? null,
  ] });
}`,
  'lib-api.ts': `export function newId(prefix) { return String(prefix) + '-test'; }
export function read() { return Promise.reject(new Error('read is not available in tests')); }
export function mutate() { return Promise.reject(new Error('mutate is not available in tests')); }
export function toApiError(error) {
  return { code: 'INTERNAL', message: String(error && error.message ? error.message : error) };
}`,
  'lib-catalog-resources.ts': `export function useAgentProfiles() {
  return {
    data: [
      { id: 'p-current', name: 'Current Agent', provider: 'grok', node_id: 'local', model: 'grok-4' },
      { id: 'p-claude', name: 'Claude One', provider: 'claude', node_id: 'local', model: 'sonnet' },
      { id: 'p-codex', name: 'Codex One', provider: 'codex', node_id: 'node-b', model: 'gpt-5' },
    ],
    loading: false,
    error: null,
    reload() {},
  };
}`,
  'lib-store.ts': `export function toast() {}`,
};

const STRIP_STUBS: Record<string, string> = {
  'ui-avatar.tsx': AVATAR_STUB,
  'ui-icons.tsx': ICON_STUB,
  'lib-hooks.ts': `export function useNow() { return Date.now(); }`,
  'lib-conversation-timing.ts': `export function compactDuration(ms) { return String(Math.round(ms / 1000)) + 's'; }
export function responseElapsed() { return null; }
export function responseTimingIsLive() { return false; }`,
  'lib-model-display.ts': `export function formatDisplayModel(model) { return model ? String(model) : ''; }`,
};

/** Bundle a workbench component for Node with stubbed CSS, network and design-system modules. */
function bundleWithStubs(entry: string, stubs: Record<string, string>) {
  return (async () => {
    const reactUrl = import.meta.resolve('react');
    const reactDomUrl = import.meta.resolve('react-dom');
    const jsxRuntimeUrl = import.meta.resolve('react/jsx-runtime');
    const i18nUrl = pathToFileURL(path.resolve('packages/workbench/src/lib-i18n.ts')).href;
    const result = await build({
      entryPoints: [path.resolve(entry)],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      plugins: [
        {
          name: 'test-stubs',
          setup(builder) {
            builder.onResolve({ filter: /^react$/ }, () => ({ path: reactUrl, external: true }));
            builder.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomUrl, external: true }));
            builder.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: jsxRuntimeUrl, external: true }));
            builder.onResolve({ filter: /lib-i18n\.ts$/ }, () => ({ path: i18nUrl, external: true }));
            builder.onResolve({ filter: /\.(css|mp4|jpg|jpeg|webp|png|svg)$/ }, (args) => ({
              path: args.path,
              namespace: 'stub-asset',
            }));
            builder.onLoad({ filter: /.*/, namespace: 'stub-asset' }, () => ({
              contents: 'export default "";',
              loader: 'js',
            }));
            for (const [file, contents] of Object.entries(stubs)) {
              const namespace = 'stub-' + file;
              builder.onResolve({ filter: new RegExp(file.replace('.', '\\.') + '$') }, (args) => ({
                path: args.path,
                namespace,
              }));
              builder.onLoad({ filter: /.*/, namespace }, () => ({ contents, loader: 'js' }));
            }
          },
        },
      ],
    });
    const code = result.outputFiles[0]!.text;
    const dataUrl = 'data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64');
    return import(dataUrl);
  })();
}

let cachedDialogModule: Promise<any> | null = null;
function loadDialogModule() {
  if (!cachedDialogModule) {
    cachedDialogModule = bundleWithStubs('packages/workbench/src/ui-agent-switch-dialog.tsx', DIALOG_STUBS);
  }
  return cachedDialogModule;
}

let cachedStripModule: Promise<any> | null = null;
function loadStripModule() {
  if (!cachedStripModule) {
    cachedStripModule = bundleWithStubs('packages/workbench/src/ui-solo-agent-strip.tsx', STRIP_STUBS);
  }
  return cachedStripModule;
}

const target = {
  id: 'p-claude',
  name: 'Claude One',
  provider: 'claude',
  nodeId: 'local',
  model: 'sonnet',
  isCurrent: false,
};

const handoffBase = {
  fromName: 'Current Agent',
  fromProvider: 'grok',
  target,
  mode: 'cc_compact',
  strategy: 'llm',
  instructions: '',
  customSummary: '',
  preview: null,
  busy: false,
  busyStrategy: null,
  elapsedSec: 0,
  failure: null,
  failureDetail: null,
  cancelled: false,
  submitting: false,
  error: null,
  lang: 'zh',
  onBack: () => {},
  onMode: () => {},
  onStrategy: () => {},
  onInstructions: () => {},
  onCustomSummary: () => {},
  onGenerate: () => {},
  onCancelGenerate: () => {},
  onFallback: () => {},
};

const dialogProps = {
  conversationId: 'conv-1',
  projectId: 'proj-1',
  revision: 12,
  currentProfileId: 'p-current',
  currentProfileName: 'Current Agent',
  currentProvider: 'grok',
  turnCount: 9,
  active: false,
  onClose: () => {},
  onSwitched: () => {},
};

test('handoff payloads carry the strategy, the prepare id and the cancel id', () => {
  assert.deepEqual(
    buildPrepareHandoffParams({
      conversationId: 'conv-1',
      handoffMode: 'cc_compact',
      instructions: '  keep the open changes  ',
      compactStrategy: 'llm',
      prepareId: 'handoff-1',
    }),
    {
      conversation_id: 'conv-1',
      handoff_mode: 'cc_compact',
      compact_strategy: 'llm',
      prepare_id: 'handoff-1',
      instructions: 'keep the open changes',
    },
  );
  assert.deepEqual(buildPrepareHandoffParams({ conversationId: 'conv-1', cancelPrepareId: 'handoff-1' }), {
    conversation_id: 'conv-1',
    cancel_prepare_id: 'handoff-1',
  });
  assert.deepEqual(
    buildPrepareHandoffParams({
      conversationId: 'conv-1',
      handoffMode: 'cc_compact',
      compactStrategy: 'deterministic',
    }),
    { conversation_id: 'conv-1', handoff_mode: 'cc_compact', compact_strategy: 'deterministic' },
  );

  const deep = buildSwitchAgentParams({
    conversationId: 'conv-1',
    id: 'sw-1',
    expectedRevision: 12,
    idempotencyKey: 'key-1',
    targetAgentProfileId: 'p-claude',
    handoffMode: 'cc_compact',
    instructions: 'keep tests',
    customSummary: '  edited summary  ',
    compactStrategy: 'llm',
    prepareId: 'handoff-1',
  });
  assert.equal(deep.expected_revision, 12);
  assert.equal(deep.target_agent_profile_id, 'p-claude');
  assert.equal(deep.handoff_mode, 'cc_compact');
  assert.equal(deep.compact_strategy, 'llm');
  assert.equal(deep.prepare_id, 'handoff-1');
  assert.equal(deep.custom_summary, 'edited summary');
  assert.equal(deep.instructions, 'keep tests');

  const instant = buildSwitchAgentParams({
    conversationId: 'conv-1',
    id: 'sw-2',
    expectedRevision: 12,
    idempotencyKey: 'key-2',
    targetAgentProfileId: 'p-claude',
    handoffMode: 'cc_compact',
    compactStrategy: 'deterministic',
    prepareId: null,
  });
  assert.equal('prepare_id' in instant, false);
  assert.equal('custom_summary' in instant, false);

  const long = buildSwitchAgentParams({
    conversationId: 'conv-1',
    id: 'sw-3',
    expectedRevision: 1,
    idempotencyKey: 'key-3',
    targetAgentProfileId: 'p-claude',
    handoffMode: 'cc_compact',
    instructions: 'x'.repeat(MAX_COMPACT_INSTRUCTIONS + 500),
    customSummary: 'y'.repeat(MAX_CUSTOM_SUMMARY + 500),
  });
  assert.equal(String(long.instructions).length, MAX_COMPACT_INSTRUCTIONS);
  assert.equal(String(long.custom_summary).length, MAX_CUSTOM_SUMMARY);
});

test('the deep strategy states its honest cost, and only a long chat earns it', () => {
  assert.deepEqual([...HANDOFF_MODES], ['cc_compact', 'replay_recent', 'clean']);
  assert.equal(recommendHandoffStrategy(5), 'llm');
  assert.equal(recommendHandoffStrategy(4), 'deterministic');
  assert.equal(recommendHandoffStrategy(Number.NaN), 'deterministic');
  assert.equal(recommendHandoffMode(0), 'clean');
  assert.equal(recommendHandoffMode(3), 'replay_recent');
  assert.equal(recommendHandoffMode(9), 'cc_compact');
  assert.equal(langOf('en-US'), 'en');
  assert.equal(langOf('zh-CN'), 'zh');

  const deep = handoffStrategyNotice('llm', 'zh');
  assert.equal(deep.title, '深度 LLM 9 段压缩');
  assert.equal(deep.detail, '新开隔离会话调用原模型，耗时约 10–30 秒且不复用旧会话缓存。');
  assert.match(handoffStrategyNotice('llm', 'en').detail, /about 10–30 seconds/);
  assert.match(handoffStrategyNotice('llm', 'en').detail, /does not reuse the old session cache/);
  assert.match(handoffStrategyNotice('deterministic', 'zh').title, /0 耗时/);
  assert.match(handoffStrategyNotice('deterministic', 'zh').detail, /不消耗模型额度/);
  assert.equal(describeHandoffMode('cc_compact', 'zh'), '类 CC 9 段压缩交接');
  assert.equal(describeHandoffMode('clean', 'en'), 'Clean context');
});

test('failures are classified, and only a failed deep summary can continue as the instant one', () => {
  assert.equal(classifyHandoffFailure('TIMEOUT', ''), 'timeout');
  assert.equal(classifyHandoffFailure('DEADLINE_EXCEEDED', ''), 'timeout');
  assert.equal(classifyHandoffFailure('', 'request timed out'), 'timeout');
  assert.equal(classifyHandoffFailure('', '生成超时'), 'timeout');
  assert.equal(classifyHandoffFailure('RATE_LIMITED', ''), 'quota');
  assert.equal(classifyHandoffFailure('QUOTA_EXCEEDED', ''), 'quota');
  assert.equal(classifyHandoffFailure('', '额度不足'), 'quota');
  assert.equal(classifyHandoffFailure('METHOD_NOT_FOUND', ''), 'missing_method');
  assert.equal(classifyHandoffFailure('', 'unknown method'), 'missing_method');
  assert.equal(classifyHandoffFailure('INTERNAL', 'boom'), 'error');

  assert.equal(canFallbackToInstant('llm', 'timeout'), true);
  assert.equal(canFallbackToInstant('llm', 'quota'), true);
  assert.equal(canFallbackToInstant('llm', 'error'), true);
  assert.equal(canFallbackToInstant('llm', 'missing_method'), false);
  assert.equal(canFallbackToInstant('llm', null), false);
  assert.equal(canFallbackToInstant('deterministic', 'timeout'), false);
});

test('the gate keeps a switch away from a running turn, an archived chat and an empty roster', () => {
  assert.equal(agentSwitchGate({ active: false, optionCount: 2 }), 'ok');
  assert.equal(agentSwitchGate({ active: true, optionCount: 2 }), 'active');
  assert.equal(agentSwitchGate({ active: false, archived: true, optionCount: 2 }), 'archived');
  assert.equal(agentSwitchGate({ active: false, deleted: true, optionCount: 2 }), 'deleted');
  assert.equal(agentSwitchGate({ active: false, optionCount: 0, loading: true }), 'loading');
  assert.equal(agentSwitchGate({ active: false, optionCount: 0 }), 'no_profiles');
  assert.match(switchGateHint('active', 'zh'), /还在进行/);
  assert.match(switchGateHint('archived', 'en'), /archived/i);
  assert.equal(switchGateHint('ok', 'zh'), '');
});

test('picker options: current agent first, archived profiles dropped, vendor order kept', () => {
  const options = buildSwitchProfileOptions(
    [
      { id: 'p-codex', name: 'Codex One', provider: 'codex', node_id: 'local', model: 'gpt-5' },
      { id: 'p-claude', name: 'Claude One', provider: 'claude', node_id: 'node-b', model: 'sonnet' },
      { id: 'p-old', name: 'Archived', provider: 'claude', archived_at: '2026-01-01T00:00:00.000Z' },
      { id: 'p-current', name: 'Current Agent', provider: 'grok', node_id: 'local' },
    ],
    'p-current',
  );
  assert.deepEqual(options.map((option) => option.id), ['p-current', 'p-claude', 'p-codex']);
  assert.equal(options[0]!.isCurrent, true);
  assert.equal(options[1]!.nodeId, 'node-b');
  assert.equal(options[2]!.model, 'gpt-5');
  assert.equal(options[0]!.model, null);
  assert.deepEqual(selectableProfileOptions(options).map((option) => option.id), ['p-claude', 'p-codex']);
  assert.deepEqual(buildSwitchProfileOptions(null, 'p-current'), []);
});

test('prepare_handoff replies are parsed defensively', () => {
  const parsed = parsePrepareHandoff({
    recommended_mode: 'cc_compact',
    handoff_mode: 'cc_compact',
    turn_count: 9,
    summary: '## 1. Primary Request',
    prepare_id: 'handoff-1',
    handoff_summary: {
      engine: 'crossnode_cc',
      raw_summary: 'raw text',
      sections: [{ index: 1, key: 'primary_request', title: 'Primary Request', body: 'ship the timeline' }],
    },
  });
  assert.equal(parsed?.prepareId, 'handoff-1');
  assert.equal(parsed?.turnCount, 9);
  assert.equal(parsed?.recommendedMode, 'cc_compact');
  assert.equal(parsed?.summary, '## 1. Primary Request');
  assert.equal(parsed?.handoffSummary?.sections.length, 1);
  assert.equal(parsePrepareHandoff(null), null);
  assert.equal(parsePrepareHandoff('nope'), null);
  assert.equal(parsePrepareHandoff({})?.recommendedMode, 'clean');
  assert.equal(parsePrepareHandoff({})?.prepareId, null);
});

test('step 1 renders native-grade Agent cards and marks the current Agent as unpickable', async () => {
  const dialogModule = await loadDialogModule();
  const options = buildSwitchProfileOptions(
    [
      { id: 'p-current', name: 'Current Agent', provider: 'grok', node_id: 'local', model: 'grok-4' },
      { id: 'p-claude', name: 'Claude One', provider: 'claude', node_id: 'local', model: 'sonnet' },
      { id: 'p-codex', name: 'Codex One', provider: 'codex', node_id: 'node-b', model: 'gpt-5' },
    ],
    'p-current',
  );

  const html = withLocale('zh-CN', () =>
    renderQuiet(
      createElement(dialogModule.AgentSwitchPickerStep, {
        options,
        currentProfileId: 'p-current',
        gate: 'ok',
        onPick: () => {},
      }),
    ),
  );
  assert.match(html, /class="nc-list"/);
  assert.equal(html.match(/class="nc-option"/g)?.length, 3);
  assert.match(html, /class="nc-avatar"/);
  assert.match(html, /class="nc-title"/);
  assert.match(html, /class="nc-meta"/);
  assert.match(html, /class="nc-provider"/);
  assert.match(html, /placeholder="搜索 Agent、厂商或模型"/);
  assert.match(html, /Current Agent/);
  assert.match(html, /Claude One/);
  assert.match(html, /Codex One/);
  assert.match(html, /node-b/);
  assert.match(html, /sonnet/);
  assert.match(html, /data-current="1"/);
  assert.match(html, /当前/);
  assert.equal(html.match(/disabled=""/g)?.length, 1, 'only the current Agent cannot be picked');

  const blocked = withLocale('zh-CN', () =>
    renderQuiet(
      createElement(dialogModule.AgentSwitchPickerStep, {
        options,
        currentProfileId: 'p-current',
        gate: 'active',
        onPick: () => {},
      }),
    ),
  );
  assert.equal(blocked.match(/disabled=""/g)?.length, 3, 'a running turn blocks every target');
});

test('step 2 shows the honest deep-LLM cost, a live timer, cancel-and-roll-back and the instant fallback', async () => {
  const dialogModule = await loadDialogModule();

  const busyHtml = withLocale('zh-CN', () =>
    renderQuiet(
      createElement(dialogModule.AgentSwitchHandoffStep, {
        ...handoffBase,
        busy: true,
        busyStrategy: 'llm',
        elapsedSec: 12,
      }),
    ),
  );
  assert.match(busyHtml, /重选 Agent/);
  assert.match(busyHtml, /Current Agent/);
  assert.match(busyHtml, /Claude One/);
  assert.match(busyHtml, /深度 LLM 9 段压缩/);
  assert.match(busyHtml, /瞬时规则摘要（0 耗时）/);
  assert.match(busyHtml, /新开隔离会话调用原模型，耗时约 10–30 秒且不复用旧会话缓存。/);
  assert.match(busyHtml, /正在新开隔离会话生成深度摘要… 已耗时 12 秒/);
  assert.match(busyHtml, /不会改动当前对话与当前 Agent，可随时取消并回滚。/);
  assert.match(busyHtml, /取消并回滚/);
  assert.match(busyHtml, /改用瞬时规则摘要继续/);

  const english = withLocale('en', () =>
    renderQuiet(
      createElement(dialogModule.AgentSwitchHandoffStep, {
        ...handoffBase,
        lang: 'en',
        busy: true,
        busyStrategy: 'llm',
        elapsedSec: 12,
      }),
    ),
  );
  assert.match(english, /about 10–30 seconds/);
  assert.match(english, /12s elapsed/);
  assert.match(english, /Cancel &amp; roll back/);
  assert.match(english, /Continue with the instant summary/);
  assert.match(english, /Pick another agent/);
});

test('a timeout or quota failure offers one-click instant fallback; a missing method does not', async () => {
  const dialogModule = await loadDialogModule();

  const timeoutHtml = withLocale('zh-CN', () =>
    renderQuiet(
      createElement(dialogModule.AgentSwitchHandoffStep, {
        ...handoffBase,
        failure: 'timeout',
        failureDetail: 'deadline exceeded',
      }),
    ),
  );
  assert.match(timeoutHtml, /深度压缩超时，当前 Agent 未切换/);
  assert.match(timeoutHtml, /deadline exceeded/);
  assert.match(timeoutHtml, /改用瞬时规则摘要继续/);
  assert.match(timeoutHtml, /重试/);

  const quotaHtml = withLocale('zh-CN', () =>
    renderQuiet(
      createElement(dialogModule.AgentSwitchHandoffStep, { ...handoffBase, failure: 'quota' }),
    ),
  );
  assert.match(quotaHtml, /模型额度不足或被限流，当前 Agent 未切换/);
  assert.match(quotaHtml, /改用瞬时规则摘要继续/);

  const missingHtml = withLocale('zh-CN', () =>
    renderQuiet(
      createElement(dialogModule.AgentSwitchHandoffStep, { ...handoffBase, failure: 'missing_method' }),
    ),
  );
  assert.match(missingHtml, /当前后端暂不支持交接预览/);
  assert.doesNotMatch(missingHtml, /改用瞬时规则摘要继续/);
});

test('cancel rolls back visibly, and a non-compact mode hides the summary machinery', async () => {
  const dialogModule = await loadDialogModule();

  const cancelledHtml = withLocale('zh-CN', () =>
    renderQuiet(
      createElement(dialogModule.AgentSwitchHandoffStep, { ...handoffBase, cancelled: true }),
    ),
  );
  assert.match(cancelledHtml, /已取消并回滚：当前对话与当前 Agent 未受任何影响。/);
  assert.match(cancelledHtml, /改用瞬时规则摘要继续/);

  const replayHtml = withLocale('zh-CN', () =>
    renderQuiet(
      createElement(dialogModule.AgentSwitchHandoffStep, {
        ...handoffBase,
        mode: 'replay_recent',
        strategy: 'deterministic',
      }),
    ),
  );
  assert.match(replayHtml, /按原文重放最近几轮对话，不做压缩。/);
  assert.match(replayHtml, /交接保留重点（可选）/);
  assert.doesNotMatch(replayHtml, /压缩方式/);
  assert.doesNotMatch(replayHtml, /生成瞬时摘要/);

  const previewHtml = withLocale('zh-CN', () =>
    renderQuiet(
      createElement(dialogModule.AgentSwitchHandoffStep, {
        ...handoffBase,
        strategy: 'deterministic',
        preview: {
          recommendedMode: 'cc_compact',
          handoffMode: 'cc_compact',
          turnCount: 9,
          summary: 'short text',
          prepareId: null,
          handoffSummary: {
            engine: 'crossnode_cc',
            rawSummary: 'raw text',
            sections: [{ index: 1, key: 'primary_request', title: 'Primary Request', body: 'ship the timeline' }],
            recovery: null,
            customInstructions: null,
          },
        },
      }),
    ),
  );
  assert.match(previewHtml, /生成瞬时摘要/);
  assert.match(previewHtml, /载入编辑框/);
  assert.match(previewHtml, /交接摘要（可编辑）/);
  assert.match(previewHtml, /ship the timeline/);
});

test('the dialog opens on step 1, and a running turn explains itself instead of failing silently', async () => {
  const dialogModule = await loadDialogModule();

  const html = withLocale('zh-CN', () =>
    renderQuiet(createElement(dialogModule.AgentSwitchDialog, dialogProps)),
  );
  assert.match(html, /切换 Agent/);
  assert.match(html, /选择接管当前对话的目标 Agent。/);
  assert.match(html, /class="nc-list"/);
  assert.match(html, /Current Agent/);
  assert.match(html, /Claude One/);
  assert.match(html, /Codex One/);
  assert.doesNotMatch(html, /重选 Agent/, 'step 2 only appears after a target is picked');
  assert.doesNotMatch(html, /class="agent-switch-gate"/);

  const gated = withLocale('zh-CN', () =>
    renderQuiet(createElement(dialogModule.AgentSwitchDialog, { ...dialogProps, active: true })),
  );
  assert.match(gated, /class="agent-switch-gate"/);
  assert.match(gated, /当前这一轮还在进行，等它结束后再切换主 Agent。/);
  assert.equal(gated.match(/disabled=""/g)?.length, 3);
});

test('the avatar is the entry button only when a switch handler is wired', async () => {
  const stripModule = await loadStripModule();
  const base = {
    profileId: 'p-current',
    provider: 'grok',
    name: 'Current Agent',
    model: 'grok-4',
    state: 'standby',
    activityLabel: '待命',
    activityTone: 'muted',
  };

  const withClick = withLocale('zh-CN', () =>
    renderQuiet(createElement(stripModule.SoloAgentStrip, { ...base, onAvatarClick: () => {} })),
  );
  assert.match(withClick, /class="solo-agent-switch"/);
  assert.match(withClick, /aria-label="切换主 Agent"/);
  assert.match(withClick, /class="solo-agent-switch-badge"/);
  assert.match(withClick, /data-avatar="Current Agent"/);

  const withoutClick = withLocale('zh-CN', () =>
    renderQuiet(createElement(stripModule.SoloAgentStrip, base)),
  );
  assert.doesNotMatch(withoutClick, /solo-agent-switch/);
  assert.match(withoutClick, /data-avatar="Current Agent"/);
});

test('ConversationDetail wires the two-step dialog to the avatar without touching the interjection queue', () => {
  const detail = readFileSync('packages/workbench/src/sessions/ConversationDetail.tsx', 'utf8');
  const dialogSource = readFileSync('packages/workbench/src/ui-agent-switch-dialog.tsx', 'utf8');
  const css = readFileSync('packages/workbench/src/styles-agent-switch.css', 'utf8');

  assert.match(detail, /const AgentSwitchDialog = lazyView\(/);
  assert.match(detail, /ui-agent-switch-dialog\.tsx/);
  assert.match(detail, /onAvatarClick=\{\(\) => setAgentSwitchOpen\(true\)\}/);
  assert.match(detail, /\{agentSwitchOpen && \(\s*<AgentSwitchDialog/);
  assert.match(detail, /revision=\{c\.revision\}/);
  assert.match(detail, /turnCount=\{turns\.length\}/);
  assert.match(detail, /import '\.\.\/styles-agent-switch\.css';/);
  assert.match(detail, /import '\.\.\/styles-cc-handoff\.css';/);

  // The editable interjection queue is untouched.
  assert.match(detail, /<ConversationInterjections/);
  assert.match(detail, /'conversations\.interject'/);

  // Two steps, a rollback that really cancels, and a confirm that needs a live deep preview.
  assert.match(dialogSource, /setStep\('configure'\)/);
  assert.match(dialogSource, /setStep\('pick'\)/);
  assert.match(dialogSource, /cancelPrepareId: id/);
  assert.match(dialogSource, /'conversations\.prepare_handoff'/);
  assert.match(dialogSource, /'conversations\.switch_agent'/);
  assert.match(dialogSource, /const needsPreview = mode === 'cc_compact' && strategy === 'llm'/);
  assert.match(dialogSource, /\(!needsPreview \|\| readyId !== null\)/);

  // Step 1 / step 2 styling ships with the dialog.
  assert.match(css, /\.agent-switch-route/);
  assert.match(css, /\.agent-switch-back/);
  assert.match(css, /\.agent-switch-current-tag/);
  assert.match(css, /\.agent-switch-gate/);
  assert.match(css, /\.solo-agent-switch/);
  assert.match(css, /prefers-reduced-motion: reduce/);
});
