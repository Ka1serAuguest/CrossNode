import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  dashboardCacheReadingSchema,
  dashboardContextBreakdownSchema,
  dashboardContextSchema,
  type DashboardUpdate,
} from '../packages/contracts/src/dashboard.ts';
import {
  ClaudeDashboardCollector,
  claudeContextSummary,
  mapClaudeBreakdown,
  syncBreakdownTotals,
} from '../packages/agent-host/src/dashboard-claude.ts';
import {
  PROVIDER_DEFAULT_CORE_MCP_TOKENS,
  PROVIDER_DEFAULT_SYSTEM_PROMPT_TOKENS,
  computeContextBreakdown,
  estimateContextBreakdown,
  estimateTokensForText,
} from '../packages/coordinator/src/context-breakdown.ts';
import { dashboardProcedures } from '../packages/coordinator/src/dashboard-contracts.ts';
import { Dashboard } from '../packages/coordinator/src/dashboard.ts';

const ALL_7_PROVIDERS: readonly DashboardUpdate['provider'][] = [
  'claude',
  'codex',
  'dsh',
  'antigravity',
  'minimax',
  'grok',
  'zcode',
];

const TIME = '2026-12-10T10:00:00.000Z';

function createDashboardFixture(options?: {
  withUsageTable?: boolean;
  contextBreakdownHints?: ConstructorParameters<typeof Dashboard>[1]['contextBreakdownHints'];
}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE agent_sessions(
      id TEXT PRIMARY KEY,
      project_id TEXT,
      node_id TEXT,
      provider TEXT,
      status TEXT,
      native_session_id TEXT,
      agent_profile_json TEXT,
      request_json TEXT
    );
    CREATE TABLE team_jobs(team_id TEXT, member_id TEXT, session_id TEXT, status TEXT, created_at TEXT);
    CREATE TABLE conversation_branch_heads(conversation_id TEXT, branch_id TEXT);
    CREATE TABLE conversation_branches(id TEXT, conversation_id TEXT, path_json TEXT);
    CREATE TABLE conversation_turns(
      id TEXT,
      conversation_id TEXT,
      sequence INTEGER,
      parent_session_id TEXT,
      context_reset INTEGER,
      context_json TEXT,
      kind TEXT
    );
  `);
  if (options?.withUsageTable !== false) {
    db.exec(`
      CREATE TABLE token_usage_entries(
        session_id TEXT,
        entry_key TEXT,
        input_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        calls INTEGER,
        observed_at TEXT
      );
    `);
  }

  const profiles: Record<string, any> = {};
  for (const provider of ALL_7_PROVIDERS) {
    profiles[`prof_${provider}`] = {
      id: `prof_${provider}`,
      name: `Profile ${provider}`,
      provider,
      node_id: 'local',
      executable: process.execPath,
      executable_args: [],
      environment_keys: [],
      model: `${provider}-model-v1`,
      revision: 1,
      created_at: TIME,
      updated_at: TIME,
      archived_at: null,
    };
  }

  const chats: Record<string, any> = {
    chat: {
      id: 'chat',
      project_id: 'p',
      agent_profile_id: 'prof_codex',
      agent_profile: {
        id: 'prof_codex',
        provider: 'codex',
        model: 'codex-model-v1',
        node_id: 'local',
      },
      runtime_options: { model: 'codex-model-v1' },
      active_session_id: null,
      last_session_id: null,
    },
  };

  const service = new Dashboard(db, {
    project: () => ({ id: 'p' }),
    conversation: (id) => chats[id],
    teamConversation: () => {
      throw new Error('unused');
    },
    profile: (id) => profiles[id],
    contextBreakdownHints: options?.contextBreakdownHints,
  });

  const insertSession = (
    id: string,
    provider: DashboardUpdate['provider'],
    opts?: {
      nativeSessionId?: string | null;
      model?: string;
      status?: string;
      profileId?: string;
    },
  ) => {
    const profileId = opts?.profileId ?? `prof_${provider}`;
    const model = opts?.model ?? `${provider}-model-v1`;
    db.prepare(
      'INSERT INTO agent_sessions VALUES(?,?,?,?,?,?,?,?)',
    ).run(
      id,
      'p',
      'local',
      provider,
      opts?.status ?? 'succeeded',
      opts?.nativeSessionId === undefined ? `native-${id}` : opts.nativeSessionId,
      JSON.stringify({ profile_id: profileId, provider, node_id: 'local', model }),
      JSON.stringify({ agent_profile_id: profileId, model }),
    );
  };

  const insertTurn = (
    id: string,
    sequence: number,
    parent: string | null,
    context: Record<string, unknown> = {},
    reset = 0,
    kind = 'message',
    conversationId = 'chat',
  ) => {
    db.prepare('INSERT INTO conversation_turns VALUES(?,?,?,?,?,?,?)').run(
      id,
      conversationId,
      sequence,
      parent,
      reset,
      JSON.stringify(context),
      kind,
    );
  };

  const insertUsage = (
    sessionId: string,
    input: number,
    cacheRead: number,
    cacheWrite: number,
    calls = 1,
    observedAt = TIME,
    entryKey = `${sessionId}-${input}-${cacheRead}-${cacheWrite}-${calls}`,
  ) => {
    db.prepare('INSERT INTO token_usage_entries VALUES(?,?,?,?,?,?,?)').run(
      sessionId,
      entryKey,
      input,
      cacheRead,
      cacheWrite,
      calls,
      observedAt,
    );
  };

  return { db, service, chats, profiles, insertSession, insertTurn, insertUsage };
}

test('computeContextBreakdown supports all 7 providers including grok and zcode with exact sums', () => {
  assert.equal(computeContextBreakdown, estimateContextBreakdown);
  for (const provider of ALL_7_PROVIDERS) {
    assert.ok(
      Number.isFinite(PROVIDER_DEFAULT_SYSTEM_PROMPT_TOKENS[provider]) &&
        PROVIDER_DEFAULT_SYSTEM_PROMPT_TOKENS[provider] > 0,
      `missing positive system prompt default for ${provider}`,
    );
    assert.ok(
      Number.isFinite(PROVIDER_DEFAULT_CORE_MCP_TOKENS[provider]) &&
        PROVIDER_DEFAULT_CORE_MCP_TOKENS[provider] > 0,
      `missing positive core MCP default for ${provider}`,
    );

    const windowTokens = 200_000;
    const usedTokens = 45_000;
    const breakdown = computeContextBreakdown({
      provider,
      used_tokens: usedTokens,
      window_tokens: windowTokens,
    });

    // Must satisfy strict Zod schema (no unknown fields / no auto_compact).
    dashboardContextBreakdownSchema.parse(breakdown);
    assert.equal(breakdown.basis, 'estimated');
    assert.equal('auto_compact' in breakdown, false);

    for (const cat of breakdown.categories) {
      assert.ok(Number.isFinite(cat.tokens) && !Number.isNaN(cat.tokens), `${provider}:${cat.id}`);
      assert.equal(cat.quality, 'estimated');
    }

    const usedSum = breakdown.categories
      .filter((c) => c.kind === 'used')
      .reduce((sum, c) => sum + c.tokens, 0);
    const freeCat = breakdown.categories.find((c) => c.id === 'free' && c.kind === 'free');
    assert.ok(freeCat, `${provider} should include free category`);
    assert.equal(usedSum, usedTokens, `${provider} used sum should equal used_tokens`);
    assert.equal(freeCat.tokens, windowTokens - usedTokens, `${provider} free tokens mismatch`);
    assert.equal(usedSum + freeCat.tokens, windowTokens, `${provider} used + free = window`);
  }
});

test('computeContextBreakdown calibrates proportionally when used_tokens < fixed overhead (grok & zcode)', () => {
  for (const provider of ['grok', 'zcode'] as const) {
    const breakdown = computeContextBreakdown({
      provider,
      used_tokens: 1500,
      window_tokens: 128_000,
    });
    dashboardContextBreakdownSchema.parse(breakdown);
    const usedSum = breakdown.categories
      .filter((c) => c.kind === 'used')
      .reduce((sum, c) => sum + c.tokens, 0);
    const freeCat = breakdown.categories.find((c) => c.kind === 'free')!;
    assert.equal(usedSum, 1500);
    assert.equal(freeCat.tokens, 128_000 - 1500);
    assert.equal(usedSum + freeCat.tokens, 128_000);
    assert.equal(
      breakdown.categories.some((c) => c.id === 'messages'),
      false,
    );
  }
});

test('computeContextBreakdown handles hints, deferred tools, zero usage, null window, and validates optional auto_compact readings', () => {
  const withHints = computeContextBreakdown({
    provider: 'zcode',
    used_tokens: 30_000,
    window_tokens: 100_000,
    system_prompt_tokens: 2000,
    system_tools_tokens: 1000,
    mcp_instructions_tokens: 500,
    mcp_tools: [
      { server: 'crossnode', name: 'core', tokens: 3000 },
      { server: 'docs', name: 'search', tokens: 1200, deferred: true },
    ],
    skills: { total: 4, included: 3, tokens: 800 },
    memory_files: [{ path: 'AGENTS.md', tokens: 700 }],
  });
  dashboardContextBreakdownSchema.parse(withHints);
  const usedSum = withHints.categories
    .filter((c) => c.kind === 'used')
    .reduce((sum, c) => sum + c.tokens, 0);
  const freeTokens = withHints.categories.find((c) => c.kind === 'free')!.tokens;
  const deferredTokens = withHints.categories.find((c) => c.kind === 'deferred')!.tokens;
  const messagesTokens = withHints.categories.find((c) => c.id === 'messages')!.tokens;
  assert.equal(usedSum, 30_000);
  assert.equal(messagesTokens, 30_000 - (2000 + 1000 + 3000 + 500 + 800 + 700));
  assert.equal(freeTokens, 70_000);
  assert.equal(deferredTokens, 1200);
  assert.equal(withHints.details?.mcp_tools?.length, 2);
  assert.equal(withHints.details?.skills?.total, 4);
  assert.equal(withHints.details?.memory_files?.[0]?.path, 'AGENTS.md');

  const zeroUsed = computeContextBreakdown({
    provider: 'grok',
    used_tokens: 0,
    window_tokens: 64_000,
  });
  assert.equal(
    zeroUsed.categories.filter((c) => c.kind === 'used').length,
    0,
  );
  assert.equal(zeroUsed.categories.find((c) => c.kind === 'free')?.tokens, 64_000);

  const nullWindow = computeContextBreakdown({
    provider: 'grok',
    used_tokens: 12_000,
    window_tokens: null,
  });
  assert.equal(nullWindow.categories.some((c) => c.kind === 'free'), false);

  const auto_compact = { enabled: true, threshold_tokens: 100_000, source: 'host' };
  assert.deepEqual(dashboardContextBreakdownSchema.parse({ ...withHints, auto_compact }).auto_compact, auto_compact);
  assert.throws(() => dashboardContextBreakdownSchema.parse({
    ...withHints, auto_compact: { ...auto_compact, source: 'unknown' },
  }));

  // CJK-aware token estimator
  assert.equal(estimateTokensForText(''), 0);
  assert.ok(estimateTokensForText('你好世界测试文本') > estimateTokensForText('hello world'));
});

test('Claude native breakdown extraction handles valid & malformed payloads safely and syncs totals', () => {
  assert.equal(mapClaudeBreakdown(null), undefined);
  assert.equal(mapClaudeBreakdown({ categories: 'invalid' }), undefined);
  assert.equal(mapClaudeBreakdown({ categories: [{ id: 'messages', tokens: -5 }, 'bad'] }), undefined);

  const rawSummary = {
    totalTokens: 25_000,
    maxTokens: 200_000,
    isAutoCompactEnabled: true,
    autoCompactThreshold: 160_000,
    categories: [
      { id: 'system_prompt', name: 'System prompt', tokens: 4000, kind: 'used' },
      { id: 'mcp_tools', name: 'MCP tools', tokens: 6000, kind: 'used' },
      { id: 'messages', name: 'Messages', tokens: 15_000, kind: 'used' },
      { id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: 30_000, kind: 'buffer' },
      { id: 'free_space', name: 'Free space', tokens: 145_000, kind: 'free' },
      { id: 'mcp_tools_deferred', name: 'Deferred MCP', tokens: 2000, isDeferred: true },
      { id: 'broken_entry', tokens: Number.NaN },
    ],
    mcpTools: [
      { serverName: 'crossnode', name: 'files_read', tokens: 1000, isLoaded: true },
      { serverName: 'docs', name: 'lookup', tokens: 2000, isLoaded: false },
      { name: 123, tokens: 'bad' },
    ],
    memoryFiles: [{ path: 'CLAUDE.md', tokens: 900 }],
    skills: { totalSkills: 5, includedSkills: 2, tokens: 600 },
    messageBreakdown: {
      toolCallTokens: 3000,
      toolResultTokens: 5000,
      attachmentTokens: 1000,
      assistantMessageTokens: 4000,
      userMessageTokens: 2000,
    },
  };

  const context = claudeContextSummary(rawSummary);
  assert.ok(context?.breakdown);
  dashboardContextSchema.parse(context);
  assert.equal(context.breakdown.basis, 'native');
  assert.equal('auto_compact' in context.breakdown, false);
  assert.equal(
    context.breakdown.categories.find((c) => c.id === 'system_prompt')?.quality,
    'reported',
  );
  assert.equal(context.breakdown.details?.mcp_tools?.length, 2);
  assert.equal(context.breakdown.details?.mcp_tools?.[1]?.deferred, true);
  assert.equal(context.breakdown.details?.message_breakdown?.user_tokens, 2000);

  // syncBreakdownTotals recomputes messages & free when subsequent turn usage grows
  const synced = syncBreakdownTotals(context.breakdown, 40_000, 200_000);
  const messagesCat = synced.categories.find((c) => c.id === 'messages')!;
  const freeCat = synced.categories.find((c) => c.id === 'free')!;
  assert.equal(messagesCat.tokens, 30_000);
  assert.equal(messagesCat.quality, 'estimated');
  assert.equal(freeCat.tokens, 200_000 - 40_000 - 30_000);

  // Collector end-to-end: summary -> live usage sync -> compact_boundary clears breakdown
  const emitted: DashboardUpdate[] = [];
  const collector = new ClaudeDashboardCollector((u) => emitted.push(u), 'claude-sonnet-4-6');
  collector.observe({
    type: 'system',
    subtype: 'init',
    session_id: 'native-claude-1',
    claude_code_version: '2.1.300',
    model: 'claude-sonnet-4-6',
  });
  let sentReqId = '';
  const refreshPromise = collector.refreshContext((req) => {
    sentReqId = req.request_id;
  });
  assert.ok(sentReqId.startsWith('crossnode-dashboard-'));
  collector.receiveControl({
    type: 'control_response',
    response: {
      request_id: sentReqId,
      subtype: 'success',
      response: rawSummary,
    },
  });
  return refreshPromise.then(async (reading) => {
    assert.ok(reading?.breakdown);
    assert.equal(reading.breakdown.basis, 'native');
    collector.observe({
      type: 'assistant',
      message: {
        id: 'msg-2',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 10_000, cache_read_input_tokens: 30_000, output_tokens: 500 },
      },
    });
    // Wait past the 300ms context throttle window so the synced breakdown flushes.
    await new Promise((resolve) => setTimeout(resolve, 350));
    const lastContext = [...emitted].reverse().find((u) => u.context?.breakdown)?.context;
    assert.ok(lastContext?.breakdown);
    assert.equal(lastContext.used_tokens, 40_000);
    assert.equal(lastContext.breakdown.categories.find((c) => c.id === 'messages')?.tokens, 30_000);
    assert.equal(lastContext.breakdown.categories.find((c) => c.id === 'messages')?.quality, 'estimated');

    collector.observe({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { post_tokens: 12_000 },
    });
    const postCompact = emitted.at(-1)?.context;
    assert.equal(postCompact?.used_tokens, 12_000);
    assert.equal(postCompact?.breakdown, undefined);
    collector.close();
  });
});

test('dashboard.get contract accepts trigger: popover_open and rejects invalid trigger', () => {
  const ok = dashboardProcedures['dashboard.get'].safeParse({
    project_id: 'proj_1',
    conversation_id: 'conv_1',
    trigger: 'popover_open',
  });
  assert.equal(ok.success, true);

  const badTrigger = dashboardProcedures['dashboard.get'].safeParse({
    project_id: 'proj_1',
    conversation_id: 'conv_1',
    trigger: 'manual',
  });
  assert.equal(badTrigger.success, false);
});

test('Dashboard.get computes context.breakdown across all 7 providers and wires hints safely', (t) => {
  let receivedProviders: string[] = [];
  const f = createDashboardFixture({
    contextBreakdownHints: (query) => {
      receivedProviders.push(query.provider);
      if (query.provider === 'grok') {
        return {
          mcp_tools: [{ server: 'crossnode', name: 'files_read', tokens: 3000 }],
          skills: { total: 2, included: 2, tokens: 500 },
        };
      }
      if (query.provider === 'zcode') {
        throw new Error('advisory hint failure must not break dashboard.get');
      }
      return null;
    },
  });
  t.after(() => f.db.close());

  assert.equal(f.service.capabilities().context_details, true);

  for (const provider of ALL_7_PROVIDERS) {
    const sid = `sess_${provider}`;
    f.insertSession(sid, provider);
    const observed = f.service.observe(
      sid,
      {
        version: 1,
        provider,
        observed_at: TIME,
        native_session_id: `native-${sid}`,
        model: `${provider}-model-v1`,
        context: {
          used_tokens: 24_000,
          window_tokens: 128_000,
          used_percent: (24_000 / 128_000) * 100,
          quality: 'reported',
        },
      },
      TIME,
    );
    assert.equal(observed, true, `observe failed for ${provider}`);

    const snap = f.service.get({ project_id: 'p', session_id: sid });
    assert.ok(snap.context.breakdown, `missing breakdown for ${provider}`);
    dashboardContextBreakdownSchema.parse(snap.context.breakdown);
    assert.equal(snap.context.breakdown.basis, 'estimated');
    const usedSum = snap.context.breakdown.categories
      .filter((c) => c.kind === 'used')
      .reduce((sum, c) => sum + c.tokens, 0);
    const freeTokens = snap.context.breakdown.categories.find((c) => c.kind === 'free')!.tokens;
    assert.equal(usedSum, 24_000, `${provider} used sum`);
    assert.equal(freeTokens, 104_000, `${provider} free tokens`);
  }

  assert.deepEqual(receivedProviders, [...ALL_7_PROVIDERS]);
});

test('Dashboard.get returns prompt-cache hit rate across lineage, compact boundary, modelChanged, and minimal DBs', (t) => {
  const f = createDashboardFixture();
  t.after(() => f.db.close());

  f.insertSession('c0', 'codex', { nativeSessionId: 'native-chat' });
  f.insertSession('c1', 'codex', { nativeSessionId: 'native-chat' });
  f.insertSession('c2', 'codex', { nativeSessionId: 'native-chat' });
  f.insertTurn('c0', 1, null);
  f.insertTurn('c1', 2, 'c0', { resume_from: 'c0' });
  f.insertUsage('c0', 100, 0, 900);
  f.insertUsage('c1', 50, 900, 50);

  const readCache = (sessionId: string) => {
    f.chats.chat.last_session_id = sessionId;
    const snap = f.service.get({ project_id: 'p', conversation_id: 'chat' });
    assert.ok(snap.cache);
    dashboardCacheReadingSchema.parse(snap.cache);
    return snap.cache;
  };

  let cache = readCache('c1');
  assert.deepEqual(cache.last_turn, {
    hit_rate_percent: 90,
    cache_read_tokens: 900,
    cache_write_tokens: 50,
    input_tokens: 50,
    calls: 1,
  });
  assert.equal(cache.session.hit_rate_percent, 45);
  assert.equal(cache.session.calls, 2);
  assert.equal(cache.observed_at, TIME);
  assert.equal(cache.stale, false);

  // Resumed turn c2 before reporting usage inherits c1 as stale, still aggregating the lineage.
  f.insertTurn('c2', 3, 'c1', { resume_from: 'c1' });
  cache = readCache('c2');
  assert.equal(cache.last_turn.hit_rate_percent, 90);
  assert.equal(cache.session.calls, 2);
  assert.equal(cache.stale, true);

  // Once c2 reports usage, it becomes fresh and joins session totals.
  f.insertUsage('c2', 10, 990, 0);
  cache = readCache('c2');
  assert.equal(cache.last_turn.hit_rate_percent, 99);
  assert.equal(cache.session.calls, 3);
  assert.equal(cache.stale, false);

  // Compact boundary on c1 stops lineage: c2 only counts itself.
  f.db.prepare("UPDATE conversation_turns SET kind='compact' WHERE id='c1'").run();
  cache = readCache('c2');
  assert.equal(cache.session.calls, 1);
  f.db.prepare("UPDATE conversation_turns SET kind='message' WHERE id='c1'").run();

  // Model change on conversation marks cache stale and returns empty counts.
  f.chats.chat.runtime_options.model = 'codex-model-v2';
  cache = readCache('c2');
  assert.equal(cache.stale, true);
  assert.equal(cache.last_turn.hit_rate_percent, null);
  assert.equal(cache.session.calls, 0);
  f.chats.chat.runtime_options.model = 'codex-model-v1';

  // Minimal DB without token_usage_entries table gracefully returns empty cache without throwing.
  const minimal = createDashboardFixture({ withUsageTable: false });
  t.after(() => minimal.db.close());
  minimal.insertSession('m0', 'grok');
  minimal.chats.chat.agent_profile_id = 'prof_grok';
  minimal.chats.chat.agent_profile = {
    id: 'prof_grok',
    provider: 'grok',
    model: 'grok-model-v1',
    node_id: 'local',
  };
  minimal.chats.chat.runtime_options.model = 'grok-model-v1';
  minimal.chats.chat.last_session_id = 'm0';
  const minimalSnap = minimal.service.get({ project_id: 'p', conversation_id: 'chat' });
  assert.ok(minimalSnap.cache);
  dashboardCacheReadingSchema.parse(minimalSnap.cache);
  assert.equal(minimalSnap.cache.last_turn.hit_rate_percent, null);
  assert.equal(minimalSnap.cache.session.calls, 0);
  assert.equal(minimalSnap.cache.observed_at, null);
  assert.equal(minimalSnap.cache.stale, false);
});
