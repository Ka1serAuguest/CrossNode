import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setLocale } from '../packages/workbench/src/lib-i18n.ts';
import {
  buildContextBreakdownModel,
  CONTEXT_BREAKDOWN_CATEGORY_ORDER,
  CONTEXT_PROVIDER_NAMES,
  contextCategoryDescription,
  contextCategoryLabel,
  contextMeterValues,
  resolveEffectiveContextWindow,
  formatCompactTokens,
  formatContextShare,
  initializingContextNote,
  mergeDashboardReading,
  messagePartLabel,
  orderContextBreakdownCategories,
  quotaMessage,
  shouldShowQuotaSection,
  staleDashboardReading,
  summarizeDashboardCache,
} from '../packages/workbench/src/lib-dashboard-reading.ts';
import { computeContextBreakdown } from '../packages/coordinator/src/context-breakdown.ts';
import type {
  DashboardCacheReading,
  DashboardContextBreakdown,
  DashboardSnapshot,
  DashboardUpdate,
} from '../packages/contracts/src/dashboard.ts';

const ALL_SEVEN_PROVIDERS: readonly DashboardUpdate['provider'][] = [
  'claude',
  'codex',
  'dsh',
  'antigravity',
  'minimax',
  'grok',
  'zcode',
];

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  return {
    schema_version: 1,
    project_id: 'proj-1',
    conversation_id: 'conv-1',
    team_conversation_id: null,
    session_id: 'sess-1',
    agent_profile_id: 'prof-1',
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    context_continuity: 'ctx-1',
    revision: 1,
    members: [],
    context: {
      used_tokens: 48_000,
      window_tokens: 200_000,
      used_percent: 24,
      quality: 'reported',
      observed_at: '2026-12-10T10:00:00Z',
      stale: false,
    },
    speed: {
      tokens_per_second: 65,
      output_tokens: 420,
      duration_ms: 6460,
      quality: 'reported',
      phase: 'complete',
      basis: 'generation',
      observed_at: '2026-12-10T10:00:00Z',
      stale: false,
    },
    quota: {
      status: 'available',
      windows: [],
      observed_at: '2026-12-10T10:00:00Z',
      stale: false,
      shared: false,
    },
    ...overrides,
  };
}

function makeCache(overrides: Partial<DashboardCacheReading> = {}): DashboardCacheReading {
  return {
    last_turn: {
      hit_rate_percent: 84,
      cache_read_tokens: 42_000,
      cache_write_tokens: 6_000,
      input_tokens: 2_000,
      calls: 2,
    },
    session: {
      hit_rate_percent: 78,
      cache_read_tokens: 180_000,
      cache_write_tokens: 35_000,
      input_tokens: 15_000,
      calls: 9,
    },
    observed_at: '2026-12-10T10:00:00Z',
    stale: false,
    ...overrides,
  };
}

test('formatCompactTokens formats small, K, M, and invalid token counts consistently across zh and en', () => {
  for (const locale of ['zh-CN', 'en'] as const) {
    assert.equal(formatCompactTokens(null, locale), '—');
    assert.equal(formatCompactTokens(undefined, locale), '—');
    assert.equal(formatCompactTokens(Number.NaN, locale), '—');
    assert.equal(formatCompactTokens(-5, locale), '—');
    assert.equal(formatCompactTokens(0, locale), '0');
    assert.equal(formatCompactTokens(420, locale), '420');
    assert.equal(formatCompactTokens(999, locale), '999');
    assert.equal(formatCompactTokens(1_000, locale), '1K');
    assert.equal(formatCompactTokens(3_600, locale), '3.6K');
    assert.equal(formatCompactTokens(128_000, locale), '128K');
    assert.equal(formatCompactTokens(1_000_000, locale), '1M');
    assert.equal(formatCompactTokens(1_250_000, locale), '1.25M');
  }
});

test('all 7 providers have display names, bilingual init notes, and calibrated context breakdown models', () => {
  try {
    for (const provider of ALL_SEVEN_PROVIDERS) {
      assert.ok(CONTEXT_PROVIDER_NAMES[provider], `missing provider name for ${provider}`);

      setLocale('zh-CN');
      const zhNote = initializingContextNote(provider);
      assert.ok(zhNote.includes(CONTEXT_PROVIDER_NAMES[provider]!), `zh init note should include ${provider}`);

      setLocale('en');
      const enNote = initializingContextNote(provider);
      assert.ok(enNote.includes(CONTEXT_PROVIDER_NAMES[provider]!), `en init note should include ${provider}`);

      const breakdown = computeContextBreakdown({
        provider,
        used_tokens: 50_000,
        window_tokens: 200_000,
        skills: { total: 4, included: 2, tokens: 1_200 },
        memory_files: [{ path: 'MEMORY.md', tokens: 800 }],
      });
      const model = buildContextBreakdownModel({
        breakdown,
        usedTokens: 50_000,
        windowTokens: 200_000,
      });

      assert.equal(model.percent, 25, `${provider} percent`);
      assert.equal(model.used, 50_000);
      assert.equal(model.denominator, 200_000);
      assert.equal(model.allEstimated, true);
      assert.equal(model.hasDetails, true);
      assert.ok(model.categories.some((c) => c.id === 'system_prompt'));
      assert.ok(model.categories.some((c) => c.id === 'mcp_tools'));
      assert.ok(model.categories.some((c) => c.id === 'skills'));
      assert.ok(model.categories.some((c) => c.id === 'memory'));
      assert.ok(model.categories.some((c) => c.id === 'messages'));
      assert.ok(model.categories.some((c) => c.id === 'free'));
      assert.equal(model.categories.at(-1)?.id, 'free', `${provider} free space should be last`);

      const widthSum = model.segments.reduce((sum, seg) => sum + seg.width, 0);
      assert.ok(Math.abs(widthSum - 100) < 0.01, `${provider} segment widths should sum to 100, got ${widthSum}`);
    }
  } finally {
    setLocale('zh-CN');
  }
});

const customWindow = { mode: 'window', window_tokens: 400_000 } as const;

test('effective context window caps only valid thresholds below the native capacity', () => {
  assert.deepEqual(resolveEffectiveContextWindow(1_000_000, customWindow), {
    modelWindowTokens: 1_000_000, effectiveWindowTokens: 400_000, usingCustomThreshold: true,
  });
  for (const window_tokens of [200_000, 400_000]) {
    assert.deepEqual(resolveEffectiveContextWindow(200_000, { mode: 'window', window_tokens }), {
      modelWindowTokens: 200_000, effectiveWindowTokens: 200_000, usingCustomThreshold: false,
    });
  }
  for (const option of [
    null, { mode: 'default' }, { mode: 'off', window_tokens: 400_000 },
    { mode: 'window', window_tokens: 15_999.9 }, { mode: 'window', window_tokens: NaN },
  ] as const) {
    assert.deepEqual(resolveEffectiveContextWindow(1_000_000, option), {
      modelWindowTokens: 1_000_000, effectiveWindowTokens: 1_000_000, usingCustomThreshold: false,
    });
  }
  for (const capacity of [null, 0, Infinity]) {
    assert.deepEqual(resolveEffectiveContextWindow(capacity, customWindow), {
      modelWindowTokens: null, effectiveWindowTokens: 400_000, usingCustomThreshold: true,
    });
  }
  assert.equal(resolveEffectiveContextWindow(null, { mode: 'window', window_tokens: 16_000 }).effectiveWindowTokens, 16_000);
});

test('dashboard meter replaces the native percentage only for an effective custom cap', () => {
  const context = {
    ...makeSnapshot().context, used_tokens: 253_000, window_tokens: 1_000_000, used_percent: 25.3,
  };
  const cap = resolveEffectiveContextWindow(context.window_tokens, customWindow);
  const meter = contextMeterValues(context, cap);
  assert.equal(meter.percent, (253_000 / 400_000) * 100);
  assert.equal(meter.percentText, '63%');
  assert.equal(meter.tokenText, '253K / 400K');
  assert.equal(contextMeterValues({ ...context, used_tokens: null }, cap).percent, null);
  assert.equal(contextMeterValues({ ...context, quality: 'unavailable' }, cap).percent, null);
  const native = resolveEffectiveContextWindow(context.window_tokens, null);
  assert.equal(contextMeterValues({ ...context, used_percent: 26 }, native).percent, 26);
  assert.equal(contextMeterValues(context, native).tokenText, '253K / 1M');
});

function customBreakdown(usedTokens: number | null, messages = usedTokens ?? 253_000) {
  return buildContextBreakdownModel({
    usedTokens, windowTokens: 1_000_000, autoCompact: customWindow,
    breakdown: {
      basis: 'native',
      categories: [
        { id: 'messages', kind: 'used', quality: 'reported', tokens: messages },
        { id: 'free', kind: 'free', quality: 'reported', tokens: 697_000 },
        { id: 'autocompact_buffer', kind: 'buffer', quality: 'reported', tokens: 50_000 },
        { id: 'deferred_mcp_tools', kind: 'deferred', quality: 'reported', tokens: 80_000 },
      ],
    },
  });
}

test('custom breakdown replaces native reserves and excludes deferred tools from the trigger', () => {
  const model = customBreakdown(253_000);
  assert.equal(model.denominator, 400_000);
  assert.equal(model.percent, 63);
  assert.equal(model.usingCustomThreshold, true);
  assert.equal(model.modelWindowTokens, 1_000_000);
  assert.equal(model.untilAutoCompact, 127_000);
  assert.deepEqual(model.reserveCategories, [
    { id: 'autocompact_buffer', kind: 'buffer', quality: 'estimated', tokens: 20_000 },
    { id: 'free', kind: 'free', quality: 'estimated', tokens: 127_000 },
  ]);
  assert.equal(model.deferredCategories.length, 1);
  assert.equal(customBreakdown(null).untilAutoCompact, 127_000);
  assert.equal(customBreakdown(null).percent, null);
  assert.equal(customBreakdown(253_000, 252_000).untilAutoCompact, 127_000);
  assert.equal(buildContextBreakdownModel({
    autoCompact: { mode: 'window', window_tokens: 16_001 }, usedTokens: 1,
  }).untilAutoCompact, 15_199);
});

test('custom breakdown reaches zero at the trigger and stays within the bar past capacity', () => {
  for (const used of [253_000, 380_000, 390_000, 400_000, 450_000]) {
    const model = customBreakdown(used);
    const width = model.segments.reduce((total, segment) => total + segment.width, 0);
    assert.ok(Math.abs(width - 100) < 0.001);
    if (used < 380_000) continue;
    assert.equal(model.untilAutoCompact, 0);
    assert.equal(model.reserveCategories.some(row => row.kind === 'free'), false);
    if (used >= 400_000) {
      assert.equal(model.percent, 100);
      assert.equal(model.reserveCategories.length, 0);
    } else {
      assert.equal(model.reserveCategories[0]?.tokens, 400_000 - used);
    }
  }
});

test('context breakdown ordering, bilingual labels, deferred exclusion, and message mix work cleanly', () => {
  const breakdown: DashboardContextBreakdown = {
    basis: 'native',
    categories: [
      { id: 'free', tokens: 100_000, kind: 'free', quality: 'reported' },
      { id: 'messages', tokens: 60_000, kind: 'used', quality: 'reported' },
      { id: 'deferred_mcp_tools', tokens: 18_000, kind: 'deferred', quality: 'estimated' },
      { id: 'system_prompt', tokens: 10_000, kind: 'used', quality: 'reported' },
      { id: 'mcp_tools', tokens: 20_000, kind: 'used', quality: 'estimated' },
      { id: 'system_tools', tokens: 10_000, kind: 'used', quality: 'reported' },
    ],
    details: {
      message_breakdown: {
        user_tokens: 15_000,
        assistant_tokens: 30_000,
        tool_call_tokens: 5_000,
        tool_result_tokens: 10_000,
        attachment_tokens: 0,
      },
    },
  };

  try {
    setLocale('zh-CN');
    assert.equal(contextCategoryLabel('system_prompt'), '系统提示词');
    assert.equal(contextCategoryLabel('system_tools'), '系统工具');
    assert.equal(contextCategoryLabel('mcp_tools'), 'MCP 工具');
    assert.equal(contextCategoryLabel('skills'), '技能');
    assert.equal(contextCategoryLabel('memory'), '记忆');
    assert.equal(contextCategoryLabel('messages'), '消息');
    assert.equal(contextCategoryLabel('free'), '可用空间');
    assert.equal(messagePartLabel('tool_result'), '工具结果');

    setLocale('en');
    assert.equal(contextCategoryLabel('system_prompt'), 'System prompt');
    assert.equal(contextCategoryLabel('system_tools'), 'System tools');
    assert.equal(contextCategoryLabel('mcp_tools'), 'MCP tools');
    assert.equal(contextCategoryLabel('skills'), 'Skills');
    assert.equal(contextCategoryLabel('memory'), 'Memory');
    assert.equal(contextCategoryLabel('messages'), 'Messages');
    assert.equal(contextCategoryLabel('free'), 'Free space');
    assert.equal(messagePartLabel('tool_result'), 'Tool results');

    const ordered = orderContextBreakdownCategories(breakdown.categories);
    assert.deepEqual(
      ordered.map((c) => c.id),
      ['system_prompt', 'system_tools', 'mcp_tools', 'messages', 'deferred_mcp_tools', 'free'],
    );
    assert.ok(CONTEXT_BREAKDOWN_CATEGORY_ORDER.includes('free'));

    const model = buildContextBreakdownModel({
      breakdown,
      usedTokens: 100_000,
      windowTokens: 200_000,
    });
    assert.equal(model.allEstimated, false);
    assert.equal(model.percent, 50);
    assert.equal(
      model.segments.some((s) => s.category.id === 'deferred_mcp_tools'),
      false,
      'deferred tools must not consume active context bar segments',
    );
    assert.deepEqual(
      model.messageParts.map((p) => [p.id, p.tokens]),
      [
        ['user', 15_000],
        ['assistant', 30_000],
        ['tool_call', 5_000],
        ['tool_result', 10_000],
      ],
    );
    assert.equal(model.messageMixSegments.length, 5);
    assert.equal(model.messageMixSegments.find((s) => s.id === 'assistant')?.width, 50);
    assert.equal(model.messageMixSegments.find((s) => s.id === 'attachment')?.width, 0);
  } finally {
    setLocale('zh-CN');
  }
});

test('context breakdown groups used, reserve and deferred rows; deferred never claims a share', () => {
  const cat = (id: DashboardContextBreakdown['categories'][number]['id'], tokens: number, kind: 'used' | 'free' | 'buffer' | 'deferred' = 'used') =>
    ({ id, tokens, kind, quality: 'reported' as const });
  const model = buildContextBreakdownModel({
    usedTokens: 338_200,
    windowTokens: 500_000,
    breakdown: {
      basis: 'native',
      categories: [
        cat('messages', 311_400), cat('system_tools', 8_200), cat('mcp_instructions', 380),
        cat('autocompact_buffer', 33_000, 'buffer'), cat('free', 128_700, 'free'),
        cat('deferred_mcp_tools', 29_100, 'deferred'),
      ],
    },
  });
  assert.deepEqual(model.usedCategories.map((c) => c.id), ['system_tools', 'mcp_instructions', 'messages']);
  assert.deepEqual(model.reserveCategories.map((c) => c.id), ['autocompact_buffer', 'free']);
  assert.deepEqual(model.deferredCategories.map((c) => c.id), ['deferred_mcp_tools']);
  assert.equal(model.untilAutoCompact, 128_700, 'room before auto-compact is the free space beyond the buffer');
  assert.ok(!model.segments.some((s) => s.category.kind === 'deferred'), 'deferred tools are not drawn in the bar');

  const noBuffer = buildContextBreakdownModel({
    usedTokens: 10, windowTokens: 100,
    breakdown: { basis: 'estimated', categories: [cat('messages', 10), cat('free', 90, 'free')] },
  });
  assert.equal(noBuffer.untilAutoCompact, null, 'without a reported buffer there is no auto-compact estimate');

  try {
    setLocale('en');
    assert.equal(formatContextShare(311_400, 500_000), '62.3%');
    assert.equal(formatContextShare(4_400, 500_000), '0.9%');
    assert.equal(formatContextShare(157, 500_000), '<0.1%');
    assert.equal(formatContextShare(0, 500_000), '0.0%');
    assert.equal(formatContextShare(10, null), null);
    assert.match(contextCategoryDescription('deferred_mcp_tools'), /on demand/);
  } finally {
    setLocale('zh-CN');
  }
});

test('summarizeDashboardCache formats normal, null, stale, and model-switched cache readings in zh and en', () => {
  try {
    setLocale('zh-CN');
    const normalZh = summarizeDashboardCache(makeCache());
    assert.equal(normalZh.hasValue, true);
    assert.equal(normalZh.showInBar, true);
    assert.equal(normalZh.compactText, '84%');
    assert.equal(normalZh.compactLabel, '缓存 84%');
    assert.equal(normalZh.level, 'good');
    assert.equal(normalZh.stale, false);
    assert.equal(normalZh.staleNote, null);
    assert.match(normalZh.tooltip, /42K/);
    assert.match(normalZh.tooltip, /6K/);
    assert.match(normalZh.tooltip, /2K/);
    assert.match(normalZh.tooltip, /9 次调用/);

    setLocale('en');
    const normalEn = summarizeDashboardCache(makeCache());
    assert.equal(normalEn.compactLabel, 'Cache 84%');
    assert.equal(normalEn.showInBar, true);
    assert.match(normalEn.tooltip, /This turn 84%/);
    assert.match(normalEn.tooltip, /Session 78% \(9 calls\)/);

    const mid = summarizeDashboardCache(
      makeCache({
        last_turn: { hit_rate_percent: 50, cache_read_tokens: 1000, cache_write_tokens: 500, input_tokens: 500, calls: 1 },
      }),
    );
    assert.equal(mid.level, 'mid');

    const low = summarizeDashboardCache(
      makeCache({
        last_turn: { hit_rate_percent: 12, cache_read_tokens: 120, cache_write_tokens: 400, input_tokens: 480, calls: 1 },
      }),
    );
    assert.equal(low.level, 'low');

    // Null / empty cache
    const empty = summarizeDashboardCache(undefined);
    assert.equal(empty.hasValue, false);
    assert.equal(empty.showInBar, false);
    assert.equal(empty.compactText, '—');
    assert.equal(empty.compactLabel, '');
    assert.equal(empty.level, 'unknown');
    assert.equal(empty.staleNote, null);

    const nullRates = summarizeDashboardCache(
      makeCache({
        last_turn: { hit_rate_percent: null, cache_read_tokens: 0, cache_write_tokens: 0, input_tokens: 0, calls: 0 },
        session: { hit_rate_percent: null, cache_read_tokens: 0, cache_write_tokens: 0, input_tokens: 0, calls: 0 },
      }),
    );
    assert.equal(nullRates.hasValue, false);
    assert.equal(nullRates.showInBar, false);

    // Fallback to session hit rate when last_turn is null
    const sessionOnly = summarizeDashboardCache(
      makeCache({
        last_turn: { hit_rate_percent: null, cache_read_tokens: 0, cache_write_tokens: 0, input_tokens: 0, calls: 0 },
      }),
    );
    assert.equal(sessionOnly.hasValue, true);
    assert.equal(sessionOnly.displayPercent, 78);
    assert.equal(sessionOnly.compactLabel, 'Cache 78%');

    // A previous turn's reading stays in the status-bar ring (dimmed) with a stale notice
    const staleEn = summarizeDashboardCache(makeCache({ stale: true }));
    assert.equal(staleEn.hasValue, true);
    assert.equal(staleEn.stale, true);
    assert.equal(staleEn.showInBar, true);
    assert.equal(staleEn.modelChanged, false);
    const surfaceStale = summarizeDashboardCache(makeCache(), { surfaceStale: true });
    assert.equal(surfaceStale.stale, true);
    assert.equal(surfaceStale.showInBar, true);
    assert.ok(staleEn.staleNote && staleEn.staleNote.includes('previous turn'));

    setLocale('zh-CN');
    // A model switch never shows the earlier model's cache in the ring
    const switchedZh = summarizeDashboardCache(makeCache({ stale: false }), { modelChanged: true });
    assert.equal(switchedZh.stale, true);
    assert.equal(switchedZh.modelChanged, true);
    assert.equal(switchedZh.showInBar, false);
    assert.ok(switchedZh.staleNote && switchedZh.staleNote.includes('切换模型'));

    setLocale('en');
    const switchedEn = summarizeDashboardCache(makeCache({ stale: false }), { modelChanged: true });
    assert.equal(switchedEn.stale, true);
    assert.equal(switchedEn.showInBar, false);
    assert.ok(switchedEn.staleNote && switchedEn.staleNote.includes('Model switched'));
  } finally {
    setLocale('zh-CN');
  }
});

test('MiniMax and ZCode unsupported_provider never render quota section or error block, while Grok/Claude/DSH stay visible', () => {
  for (const provider of ['minimax', 'zcode'] as const) {
    const unsupportedUnavailable: DashboardSnapshot['quota'] = {
      status: 'unavailable',
      reason: 'unsupported_provider',
      windows: [],
      observed_at: null,
      stale: false,
      shared: false,
    };
    const unsupportedError: DashboardSnapshot['quota'] = {
      status: 'error',
      reason: 'unsupported_provider',
      windows: [],
      observed_at: null,
      stale: false,
      shared: false,
    };
    assert.equal(shouldShowQuotaSection({ quota: unsupportedUnavailable, provider, viewCount: 0 }), false);
    assert.equal(shouldShowQuotaSection({ quota: unsupportedError, provider, viewCount: 0 }), false);
    assert.equal(quotaMessage(unsupportedUnavailable), '');
  }

  for (const provider of ['claude', 'dsh', 'grok'] as const) {
    const pending: DashboardSnapshot['quota'] = {
      status: 'unavailable',
      reason: 'not_reported',
      windows: [],
      observed_at: null,
      stale: false,
      shared: false,
    };
    assert.equal(shouldShowQuotaSection({ quota: pending, provider, viewCount: 0 }), true);
  }
});

test('mergeDashboardReading and staleDashboardReading preserve cache and breakdown across transient gaps', () => {
  const breakdown = computeContextBreakdown({
    provider: 'grok',
    used_tokens: 48_000,
    window_tokens: 200_000,
  });
  const first = mergeDashboardReading(
    undefined,
    makeSnapshot({
      provider: 'grok',
      context: {
        used_tokens: 48_000,
        window_tokens: 200_000,
        used_percent: 24,
        quality: 'reported',
        observed_at: '2026-12-10T10:00:00Z',
        stale: false,
        breakdown,
      },
      cache: makeCache(),
    }),
  );

  // Transient snapshot without cache/breakdown retains prior breakdown & marks cache stale
  const gap = mergeDashboardReading(
    first,
    makeSnapshot({
      provider: 'grok',
      context: {
        used_tokens: 48_000,
        window_tokens: 200_000,
        used_percent: 24,
        quality: 'reported',
        observed_at: '2026-12-10T10:01:00Z',
        stale: false,
      },
      cache: undefined,
    }),
  );
  assert.ok(gap.context.breakdown, 'matching used_tokens retains prior breakdown');
  assert.equal(gap.cache?.stale, true);
  assert.equal(gap.cache?.last_turn.hit_rate_percent, 84);

  // Model change drops old cache instead of carrying it across models
  const switched = mergeDashboardReading(
    first,
    makeSnapshot({
      provider: 'grok',
      model: 'grok-4',
      context: {
        used_tokens: null,
        window_tokens: 256_000,
        used_percent: null,
        quality: 'unavailable',
        reason: 'model_changed',
        observed_at: null,
        stale: false,
      },
      cache: undefined,
    }),
  );
  assert.equal(switched.cache, undefined);

  const staled = staleDashboardReading(first);
  assert.equal(staled.cache?.stale, true);
});

test('workbench dashboard source invariants preserve Antigravity 52s timeout, popover_open trigger, CSS coverage, and rendering rules', async () => {
  const root = path.resolve(import.meta.dirname, '..');
  const [dashboardTsx, sectionsTsx, breakdownTsx, dashboardCss, breakdownCss, appTsx] = await Promise.all([
    fs.readFile(path.join(root, 'packages/workbench/src/ui-dashboard.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'packages/workbench/src/ui-dashboard-sections.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'packages/workbench/src/ui-context-breakdown.tsx'), 'utf8'),
    fs.readFile(path.join(root, 'packages/workbench/src/styles-dashboard.css'), 'utf8'),
    fs.readFile(path.join(root, 'packages/workbench/src/styles-context-breakdown.css'), 'utf8'),
    fs.readFile(path.join(root, 'packages/workbench/src/app.tsx'), 'utf8'),
  ]);

  // Antigravity 52000ms refresh timeout preserved
  assert.match(dashboardTsx, /effectiveProvider === 'antigravity' \? 52000 : 30000/);

  // Popover open passes trigger: 'popover_open'
  assert.match(dashboardTsx, /trigger:\s*'popover_open'/);

  // CSS statically covered by app.css and ui-dashboard.tsx
  assert.match(appTsx, /import\s+['"]\.\/styles-context-breakdown\.css['"]/);
  assert.match(dashboardTsx, /import\s+['"]\.\/styles-context-breakdown\.css['"]/);

  // No auto_compact or Swarm switcher bloat
  for (const source of [dashboardTsx, sectionsTsx, breakdownTsx]) {
    assert.doesNotMatch(source, /resolveEffectiveContextLimit/);
    assert.doesNotMatch(source, /dashboard-swarm-strip/);
    assert.doesNotMatch(source, /autoCompactSelection/);
  }

  // No fractional scale(0.85) on mascots
  assert.doesNotMatch(dashboardCss, /scale\(0\.85\)/);
  assert.doesNotMatch(breakdownCss, /scale\(0\.85\)/);

  // The status-bar ring shows context usage; the prompt-cache hit rate is in the expanded panel
  assert.match(dashboardTsx, /function ContextRing\(/);
  assert.doesNotMatch(dashboardTsx, /CacheRing/);
  assert.match(dashboardTsx, /<DashboardCacheSection derived=\{derived\} showEmpty \/>/);
  assert.doesNotMatch(dashboardTsx, /DashboardContextSection/);
  assert.doesNotMatch(dashboardCss, /\.dashboard-usage-cache/);
  assert.match(dashboardCss, /\.dashboard-context-ring\[data-level='full'\]/);
  // Empty readings leave a quiet track, never a dash glyph
  assert.doesNotMatch(dashboardTsx, /d="M9 12h6"/);
  // Every provider (not only Antigravity) collapses to icons until its first reading
  assert.match(sectionsTsx, /const compactEmpty = !hasContextBarReading && !hasSpeedBarReading && !hasUrgentQuotaAlert;/);
});
