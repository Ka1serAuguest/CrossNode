import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentProfileSchema } from '../packages/agent-host/src/profile.ts';
import { nativeControlsSchema } from '../packages/agent-host/src/native-controls.ts';
import {
  classifyGrokRpcError,
  classifyGrokText,
} from '../packages/agent-host/src/grok-diagnostics.ts';
import { normalizeGrokEvent } from '../packages/agent-host/src/grok-events.ts';
import { parseGrokUsageToQuota, readGrokQuota } from '../packages/agent-host/src/quota-grok.ts';
import {
  buildGrokResidentCatalog,
  grokModels,
  readGrokModelCatalog,
} from '../packages/agent-host/src/grok-model-catalog.ts';
import {
  availableGrokAccount,
  grokAccountSchema,
  readGrokAccount,
  unauthenticatedGrokAccount,
} from '../packages/agent-host/src/grok-account.ts';
import { codexModels, claudeModels, dshModels } from '../packages/agent-host/src/model-catalog.ts';
import { antigravityModels } from '../packages/agent-host/src/antigravity-model-catalog.ts';
import { minimaxModels } from '../packages/agent-host/src/minimax-model-catalog.ts';
import { buildZcodeResidentCatalog } from '../packages/agent-host/src/zcode-model-catalog.ts';
import { sortEffortList } from '../packages/workbench/src/lib-effort-order.ts';
import {
  providerCapabilities,
  resolveRemoteProviderExecutable,
} from '../packages/coordinator/src/provider-capabilities.ts';
import { DISCOVERY_PROVIDERS, discoveryAdapter } from '../packages/coordinator/src/agent-discovery-adapters.ts';
import { agentDiscoverySchema } from '../packages/coordinator/src/agent-discovery.ts';
import { extractGrokUsage } from '../packages/agent-host/src/dashboard-grok.ts';
import { projectAssistantOutput } from '../packages/coordinator/src/assistant-output.ts';
import { projectConversationOutput } from '../packages/coordinator/src/conversation-output.ts';
import { swarmProviderSchema } from '../packages/swarm/src/contracts.ts';
import { ALL_EXTENSION_PROVIDERS } from '../packages/extensions/src/contracts.ts';
import { USAGE_LIMIT_ERROR_CODES, isUsageLimitError } from '../packages/contracts/src/usage-limit.ts';
import { runtimeConfigurationSnapshot } from '../packages/agent-host/src/runtime-config-stamp.ts';

test('Grok profile, native controls, swarm, extensions, and capabilities contracts', () => {
  const parsed = agentProfileSchema.parse({
    id: 'agent-grok',
    name: 'Grok',
    provider: 'grok',
    node_id: 'local',
    executable: '/usr/local/bin/grok',
    executable_args: [],
    environment_keys: [],
    native_config: { kind: 'grok', grok_home: '/tmp/grok-home' },
    web_search: 'disabled',
  });
  assert.equal(parsed.provider, 'grok');
  assert.equal(parsed.native_config?.kind, 'grok');

  const rejectedEnv = agentProfileSchema.safeParse({
    id: 'agent-grok-bad-env',
    name: 'Grok',
    provider: 'grok',
    node_id: 'local',
    executable: '/usr/local/bin/grok',
    environment_keys: ['GROK_HOME'],
  });
  assert.equal(rejectedEnv.success, false);

  const controls = nativeControlsSchema.parse({
    provider: 'grok',
    permission_mode: 'crossnode_read_only',
  });
  assert.equal(controls.provider, 'grok');

  assert.equal(swarmProviderSchema.parse('grok'), 'grok');
  assert.ok(ALL_EXTENSION_PROVIDERS.includes('grok'));
  assert.ok(USAGE_LIMIT_ERROR_CODES.has('GROK_RATE_LIMITED'));
  assert.equal(isUsageLimitError({ code: 'GROK_RATE_LIMITED' }), true);

  const caps = providerCapabilities('grok');
  assert.equal(caps.native_fork, true);
  assert.equal(caps.native_fork_scope, 'head_only');
  assert.equal(caps.remote_executable_field, 'remote_grok');
  assert.equal(caps.account_probe_source, 'grok_acp');
  assert.equal(
    resolveRemoteProviderExecutable('grok', { remote_grok: '/opt/grok/bin/grok' }),
    '/opt/grok/bin/grok',
  );
});

test('Grok diagnostics classify rate limits, auth, network, and config errors', () => {
  assert.equal(classifyGrokText('HTTP 429 rate limit exceeded'), 'GROK_RATE_LIMITED');
  assert.equal(classifyGrokText('Weekly usage limit reached'), 'GROK_RATE_LIMITED');
  assert.equal(classifyGrokText('Not logged in — run grok login'), 'AUTHENTICATION_REQUIRED');
  assert.equal(classifyGrokText('ECONNREFUSED 127.0.0.1:443'), 'NETWORK_UNREACHABLE');
  assert.equal(classifyGrokText('unrelated normal output'), null);

  assert.equal(
    classifyGrokRpcError({ code: -32000, message: 'Authentication required' }),
    'AUTHENTICATION_REQUIRED',
  );
  assert.equal(
    classifyGrokRpcError({ code: 429, message: 'Too many requests' }),
    'GROK_RATE_LIMITED',
  );
});

test('Grok account and quota parsers normalize live CLI and ACP payloads', () => {
  const acc = grokAccountSchema.parse(
    availableGrokAccount({
      email: 'atk.attack.atk@gmail.com',
      plan: 'Plus',
      user_name: 'A_ttack',
      auth_method: 'oauth',
    }),
  );
  assert.equal(acc.source, 'grok_acp');
  assert.equal(acc.status, 'available');
  assert.equal(acc.subscription, 'Plus');
  assert.equal(acc.user_name, 'A_ttack');

  const unauth = grokAccountSchema.parse(unauthenticatedGrokAccount());
  assert.equal(unauth.status, 'unauthenticated');
  assert.equal(unauth.signed_in, false);

  const cliQuota = parseGrokUsageToQuota({
    status: 'ok',
    plan: 'Plus',
    period: 'weekly',
    usedPercent: 18,
    resetsAt: '2026-12-15T06:22:31Z',
    payAsYouGo: { mode: 'capped', usedCents: 150, limitCents: 2000 },
  });
  assert.ok(cliQuota);
  assert.equal(cliQuota.status, 'available');
  assert.equal(cliQuota.provider_label, 'Plus');
  assert.equal(cliQuota.windows.length, 2);
  assert.equal(cliQuota.windows[0].id, 'weekly');
  assert.equal(cliQuota.windows[0].used_percent, 18);
  assert.equal(cliQuota.windows[0].window_minutes, 10080);
  assert.equal(cliQuota.windows[1].id, 'extra_usage');
  assert.equal(cliQuota.windows[1].used, 1.5);
  assert.equal(cliQuota.windows[1].limit, 20);

  const acpQuota = parseGrokUsageToQuota({
    kind: 'planUsage',
    plan: 'Premium',
    period: 'weekly',
    usedPercent: 100,
    resetsAtMs: 1797315751570,
    onDemand: { mode: 'unlimited', usedCents: 250 },
  });
  assert.ok(acpQuota);
  assert.equal(acpQuota.status, 'available');
  assert.equal(acpQuota.windows[0].limited, true);
  assert.equal(acpQuota.windows[1].used, 2.5);
});

test('Grok skips invalid model rows from both ACP sources and retains a valid default', () => {
  const modelState = {
    currentModelId: 'second',
    availableModels: [{ modelId: 'first' }, { modelId: 'Model (preview)' }, { modelId: 'second' }],
  };
  const configOptions = [
    { id: 'model', currentValue: 'bad id', options: [{ value: 'bad id' }, { value: 'third' }] },
    { id: 'reasoning_effort', currentValue: 'Extra High', options: [{ value: 'high' }, { value: 'bad effort' }] },
  ];
  for (const catalog of [grokModels(configOptions, { result: modelState }), buildGrokResidentCatalog({ configOptions, modelState })]) {
    assert.ok(catalog);
    assert.equal(catalog.reason, null);
    assert.deepEqual(catalog.models.map(m => m.id), ['first', 'second', 'third']);
    assert.deepEqual(catalog.models.filter(m => m.is_default).map(m => m.id), ['second']);
    assert.equal(catalog.current_model, 'second');
    assert.equal(catalog.current_reasoning_effort, null);
    assert.deepEqual(catalog.models[0].reasoning_efforts.map(e => e.id), ['high']);
  }
  const invalid = { availableModels: [{ modelId: 'bad id' }] };
  assert.equal(grokModels([], invalid).reason, 'MODEL_CATALOG_INVALID');
  assert.equal(buildGrokResidentCatalog({ modelState: invalid }), null);
  assert.equal(grokModels([], {}).reason, 'MODEL_CATALOG_EMPTY');
});

test('Grok model catalog parses availableModels and dynamic reasoning_effort configOptions', () => {
  const catalog = grokModels(
    [
      {
        id: 'model',
        category: 'model',
        currentValue: 'grok-4.7',
        options: [
          { value: 'grok-4.7', name: 'Grok 4.7' },
          { value: 'composer-2.5', name: 'Composer 2.5' },
        ],
      },
      {
        id: 'reasoning_effort',
        category: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
    {
      currentModelId: 'grok-4.7',
      availableModels: [
        { modelId: 'grok-4.7', name: 'Grok 4.7', description: 'Flagship coding model' },
        { modelId: 'composer-2.5', name: 'Composer 2.5', description: 'Fast coding model' },
      ],
    },
  );
  assert.equal(catalog.reason, null);
  assert.equal(catalog.current_model, 'grok-4.7');
  assert.equal(catalog.current_reasoning_effort, 'high');
  assert.equal(catalog.models.length, 2);
  assert.deepEqual(
    catalog.models[0].reasoning_efforts.map((e) => e.id),
    ['low', 'medium', 'high'],
  );

  const resident = buildGrokResidentCatalog({
    configOptions: [
      {
        id: 'model',
        currentValue: 'composer-2.5',
        options: [{ value: 'composer-2.5', name: 'Composer 2.5' }],
      },
    ],
  });
  assert.ok(resident);
  assert.equal(resident?.account?.signed_in, true);
  assert.equal(resident?.current_model, 'composer-2.5');
});

test('Grok event normalization, assistant-output, conversation-output, and discovery adapter', () => {
  const sid = 'grok-sess-1';
  const rawStarted = {
    method: 'crossnode/grok',
    params: { event: 'session_started', sessionId: sid },
  };
  const started = normalizeGrokEvent(rawStarted);
  assert.equal(started.kind, 'session.started');

  const rawDelta = {
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Hello from Grok' },
      },
    },
  };
  const delta = normalizeGrokEvent(rawDelta);
  assert.equal(delta.kind, 'message.delta');
  assert.equal('text' in delta && delta.text, 'Hello from Grok');

  const mcpTool = normalizeGrokEvent({
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'use_tool',
        rawInput: { variant: 'MCPTool', tool_name: 'crossnode__files_read' },
      },
    },
  });
  assert.equal(mcpTool.kind, 'tool.requested');
  assert.equal('tool' in mcpTool && mcpTool.tool, 'crossnode__files_read');

  const rawFinished = {
    method: 'crossnode/grok',
    params: { event: 'turn_finished', sessionId: sid, status: 'completed', stopReason: 'end_turn' },
  };
  const finished = normalizeGrokEvent(rawFinished);
  assert.equal(finished.kind, 'turn.finished');

  // Project assistant output & conversation output across turn events (sessions.ts attaches `native`)
  let proj = projectAssistantOutput('grok', null, { ...started, event_seq: 1, native: rawStarted });
  proj = projectAssistantOutput('grok', proj, { ...delta, event_seq: 2, native: rawDelta });
  proj = projectAssistantOutput('grok', proj, { ...finished, event_seq: 3, native: rawFinished });
  assert.equal(proj.messages.length, 1);
  assert.equal(proj.messages[0].text, 'Hello from Grok');
  assert.equal(proj.messages[0].status, 'complete');

  let conv = projectConversationOutput('grok', null, { ...started, native: rawStarted });
  conv = projectConversationOutput('grok', conv, { ...delta, native: rawDelta });
  assert.equal(conv.text, 'Hello from Grok');

  // Verify discovery adapter seeds and Electron GUI exclusion
  const adapter = discoveryAdapter('grok');
  assert.equal(adapter.provider, 'grok');
  assert.deepEqual(adapter.binaries, ['grok']);
  const seeds = adapter.knownSeeds({
    platform: 'win32',
    environment: { GROK_HOME: 'D:\\GrokCLI', USERPROFILE: 'C:\\Users\\demo' },
    home: 'C:\\Users\\demo',
  });
  assert.ok(seeds.some((s) => s.directory.includes('GrokCLI')));
  assert.equal(
    adapter.isExcludedBinary('C:\\Apps\\Grok\\grok.exe', new Set(['chrome_100_percent.pak'])),
    true,
  );
  assert.equal(adapter.isExcludedBinary('D:\\GrokCLI\\bin\\grok.exe', new Set(['grok.exe'])), false);
});

test('Grok runtime config stamp separates permission modes and quota parser guards edge cases', async () => {
  // P0 #1: permission downgrade must force a fresh Grok runtime process, while model-only change preserves inferenceInvariantStamp
  const base = {
    provider: 'grok' as const,
    executable: '/usr/local/bin/grok',
    executable_args: [],
    model: 'grok-4.7',
    native_cwd: '/tmp/ws',
    runtime: {
      web_search: 'disabled' as const,
      environment_keys: [],
      native_config: { kind: 'grok' as const, grok_home: '/tmp/grok-home' },
    },
  };
  const fullAccess = await runtimeConfigurationSnapshot({
    ...base,
    native_controls: { permission_mode: 'full_access' },
  });
  const readOnly = await runtimeConfigurationSnapshot({
    ...base,
    native_controls: { permission_mode: 'crossnode_read_only' },
  });
  const autoMode = await runtimeConfigurationSnapshot({
    ...base,
    native_controls: { permission_mode: 'auto' },
  });
  const modelChanged = await runtimeConfigurationSnapshot({
    ...base,
    model: 'composer-2.5',
    native_controls: { permission_mode: 'full_access' },
  });
  assert.notEqual(fullAccess.inferenceInvariantStamp, readOnly.inferenceInvariantStamp);
  assert.notEqual(fullAccess.inferenceInvariantStamp, autoMode.inferenceInvariantStamp);
  assert.notEqual(readOnly.inferenceInvariantStamp, autoMode.inferenceInvariantStamp);
  assert.equal(fullAccess.inferenceInvariantStamp, modelChanged.inferenceInvariantStamp);
  assert.notEqual(fullAccess.stamp, modelChanged.stamp);

  // P2 #10: error envelopes rejected, out-of-range epochs safe, 99.96% not falsely limited
  assert.equal(parseGrokUsageToQuota({ status: 'error', usedPercent: 50 }), null);
  assert.equal(parseGrokUsageToQuota({ kind: 'planUsage', error: 'boom', usedPercent: 50 }), null);
  const edge = parseGrokUsageToQuota({
    kind: 'planUsage',
    plan: 'Plus',
    period: 'weekly',
    usedPercent: 99.96,
    resetsAtMs: 9e20,
  });
  assert.ok(edge);
  assert.equal(edge.windows[0].resets_at, undefined);
  assert.equal(edge.windows[0].limited, undefined);

  // P1 #6: configOptions model currentValue takes precedence over stale availableModels.currentModelId
  const switchedCatalog = grokModels(
    [
      {
        id: 'model',
        category: 'model',
        currentValue: 'composer-2.5',
        options: [
          { value: 'grok-4.7', name: 'Grok 4.7' },
          { value: 'composer-2.5', name: 'Composer 2.5' },
        ],
      },
    ],
    {
      currentModelId: 'grok-4.7',
      availableModels: [
        { modelId: 'grok-4.7', name: 'Grok 4.7' },
        { modelId: 'composer-2.5', name: 'Composer 2.5' },
      ],
    },
  );
  assert.equal(switchedCatalog.current_model, 'composer-2.5');
});

test('Grok audit regressions: 7-provider discovery schema, _meta+usage merge, and CONFIGURATION_ERROR classification', () => {
  // 7 providers (including grok) must pass agentDiscoverySchema
  const discoveryInput = agentDiscoverySchema.parse({ providers: [...DISCOVERY_PROVIDERS] });
  assert.equal(discoveryInput.providers?.length, 7);
  assert.ok(discoveryInput.providers?.includes('grok'));

  // turn_completed.usage merged alongside prompt _meta (without _meta.usage) must NOT be dropped
  const mergedUsage = extractGrokUsage({
    usage: {
      inputTokens: 1500,
      cachedReadTokens: 300,
      outputTokens: 250,
      totalTokens: 1750,
    },
    _meta: { modelId: 'grok-4.7' },
  });
  assert.ok(mergedUsage);
  assert.equal(mergedUsage.input_tokens, 1200);
  assert.equal(mergedUsage.cache_read_tokens, 300);
  assert.equal(mergedUsage.output_tokens, 250);
  assert.equal(mergedUsage.total_tokens, 1750);
  assert.equal(mergedUsage.model, 'grok-4.7');

  // CONFIGURATION_ERROR is reachable from both text and RPC error classifiers
  assert.equal(classifyGrokText('Failed to parse ~/.grok/config.toml'), 'CONFIGURATION_ERROR');
  assert.equal(classifyGrokText('Requested model foo-9 is unsupported'), 'CONFIGURATION_ERROR');
  assert.equal(classifyGrokRpcError({ code: -32602, message: 'Invalid params' }), 'CONFIGURATION_ERROR');
  assert.equal(classifyGrokRpcError({ code: 'MODEL_UNAVAILABLE' }), 'CONFIGURATION_ERROR');
});

test('Grok runtime config stamp ignores ctime-only touches on auth.json but detects real writes and deletes', async () => {
  const grokHome = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-grok-stamp-'));
  try {
    const authFile = path.join(grokHome, 'auth.json');
    const configFile = path.join(grokHome, 'config.toml');
    await fs.writeFile(authFile, '{"token":"initial"}\n', 'utf8');
    await fs.writeFile(configFile, 'model = "grok-4.7"\n', 'utf8');
    const input = {
      provider: 'grok' as const,
      executable: '/usr/local/bin/grok',
      executable_args: [],
      model: 'grok-4.7',
      native_cwd: grokHome,
      native_controls: { permission_mode: 'auto' },
      runtime: {
        web_search: 'disabled' as const,
        environment_keys: [],
        native_config: { kind: 'grok' as const, grok_home: grokHome },
      },
    };

    const statBefore = await fs.stat(authFile, { bigint: true });
    const before = await runtimeConfigurationSnapshot(input);

    // Wait past filesystem timestamp granularity, then toggle permissions (bumps ctimeNs without touching mtimeNs/size).
    await new Promise(resolve => setTimeout(resolve, 25));
    await fs.chmod(authFile, 0o444);
    await fs.chmod(authFile, 0o644);
    const statAfterChmod = await fs.stat(authFile, { bigint: true });
    assert.equal(statAfterChmod.mtimeNs, statBefore.mtimeNs);
    assert.equal(statAfterChmod.size, statBefore.size);
    assert.notEqual(statAfterChmod.ctimeNs, statBefore.ctimeNs);

    const afterChmod = await runtimeConfigurationSnapshot(input);
    assert.equal(afterChmod.stamp, before.stamp);
    assert.equal(afterChmod.inferenceInvariantStamp, before.inferenceInvariantStamp);

    // Real credential rewrite must still invalidate the stamp.
    await new Promise(resolve => setTimeout(resolve, 25));
    await fs.writeFile(authFile, '{"token":"rotated-credential"}\n', 'utf8');
    const afterWrite = await runtimeConfigurationSnapshot(input);
    assert.notEqual(afterWrite.stamp, before.stamp);
    assert.notEqual(afterWrite.inferenceInvariantStamp, before.inferenceInvariantStamp);

    // Logout / removal of auth.json must also invalidate the stamp.
    await fs.rm(authFile);
    const afterDelete = await runtimeConfigurationSnapshot(input);
    assert.notEqual(afterDelete.stamp, afterWrite.stamp);
    assert.notEqual(afterDelete.inferenceInvariantStamp, afterWrite.inferenceInvariantStamp);
  } finally {
    await fs.rm(grokHome, { recursive: true, force: true });
  }
});

test('Descending or shuffled reasoning_effort options sort ascending across Grok, all other providers, and UI helper', () => {
  // Grok descending order (matches real grok.exe configOptions output: ["xhigh","high","medium","low"])
  const grok = grokModels(
    [
      {
        id: 'reasoning_effort',
        category: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'xhigh', name: 'Extra High' },
          { value: 'high', name: 'High' },
          { value: 'medium', name: 'Medium' },
          { value: 'low', name: 'Low' },
        ],
      },
    ],
    {
      currentModelId: 'grok-4.7',
      availableModels: [{ modelId: 'grok-4.7', name: 'Grok 4.7' }],
    },
  );
  assert.deepEqual(
    grok.models[0].reasoning_efforts.map((e) => e.id),
    ['low', 'medium', 'high', 'xhigh'],
  );

  // Codex
  const codex = codexModels(
    {
      data: [
        {
          model: 'gpt-5',
          supportedReasoningEfforts: [
            { reasoningEffort: 'xhigh' },
            { reasoningEffort: 'high' },
            { reasoningEffort: 'low' },
            { reasoningEffort: 'minimal' },
            { reasoningEffort: 'medium' },
          ],
          defaultReasoningEffort: 'medium',
          isDefault: true,
        },
      ],
    },
    {},
  );
  assert.deepEqual(
    codex.models[0].reasoning_efforts.map((e) => e.id),
    ['minimal', 'low', 'medium', 'high', 'xhigh'],
  );

  // Claude
  const claude = claudeModels({
    models: [{ value: 'claude-opus', supportedEffortLevels: ['max', 'xhigh', 'low', 'high', 'medium'] }],
  });
  assert.deepEqual(
    claude.models[0].reasoning_efforts.map((e) => e.id),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );

  // DSH
  const dsh = dshModels({
    providers: {
      deepseek: {
        models: [
          {
            id: 'r1',
            reasoningEfforts: { max: 'max', high: 'high', low: 'low', medium: 'medium' },
          },
        ],
      },
    },
  });
  assert.deepEqual(
    dsh.models[0].reasoning_efforts.map((e) => e.id),
    ['low', 'medium', 'high', 'max'],
  );

  // Antigravity default model (from ACP configOptions)
  const agy = antigravityModels([
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: 'gemini-4',
      options: [{ value: 'gemini-4', name: 'Gemini 4' }],
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'xhigh', name: 'XHigh' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'low', name: 'Low' },
      ],
    },
  ]);
  assert.deepEqual(
    agy.models[0].reasoning_efforts.map((e) => e.id),
    ['low', 'medium', 'high', 'xhigh'],
  );

  // MiniMax
  const mm = minimaxModels(
    [
      {
        id: 'thinkingEffort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'max', name: 'Max' },
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
    {
      currentModelId: 'MiniMax-M2',
      availableModels: [{ modelId: 'MiniMax-M2', name: 'MiniMax M2' }],
    },
  );
  assert.deepEqual(
    mm.models[0].reasoning_efforts.map((e) => e.id),
    ['low', 'high', 'max'],
  );

  // ZCode
  const zc = buildZcodeResidentCatalog({
    settings: {
      model: {
        current: { providerId: 'zhipu', modelId: 'glm-5' },
        available: [
          {
            ref: { providerId: 'zhipu', modelId: 'glm-5' },
            label: 'GLM-5',
            reasoning: {
              defaultLevel: 'high',
              levels: ['xhigh', 'high', 'medium', 'low', 'disabled'],
            },
          },
        ],
      },
    },
  });
  assert.ok(zc);
  assert.deepEqual(
    zc!.models[0].reasoning_efforts.map((e) => e.id),
    ['disabled', 'low', 'medium', 'high', 'xhigh'],
  );

  // Workbench UI helper preserves null ("Default") first, sorts known ascending, keeps unknown relative order
  assert.deepEqual(
    sortEffortList([
      { id: 'xhigh', label: 'XHigh' },
      { id: 'custom_b', label: 'B' },
      { id: 'low', label: 'Low' },
      { id: null, label: 'Default' },
      { id: 'high', label: 'High' },
      { id: 'custom_a', label: 'A' },
      { id: 'medium', label: 'Medium' },
    ]).map((s) => s.id),
    [null, 'low', 'medium', 'high', 'xhigh', 'custom_b', 'custom_a'],
  );
});

test('Grok initial catalog probes session/new configOptions and stable CLI falls back to ACP for account & quota', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-grok-stable-'));
  const grokHome = path.join(root, 'home');
  await fs.mkdir(grokHome, { recursive: true });
  await fs.writeFile(path.join(grokHome, 'auth.json'), '{"cursor::session":"opaque"}\n', 'utf8');
  const logFile = path.join(root, 'rpc.jsonl');
  const script = path.join(root, 'fake-grok-stable.mjs');

  await fs.writeFile(
    script,
    `
import * as fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};

// Simulate public stable grok 1.0.106: no whoami, about --json lacks email/tier, usage --json fails.
if (args[0] === 'whoami') {
  process.stderr.write("error: unrecognized subcommand 'whoami'\\n");
  process.exit(2);
}
if (args[0] === 'about') {
  process.stdout.write(JSON.stringify({ cliVersion: '1.0.106', osPlatform: process.platform }) + '\\n');
  process.exit(0);
}
if (args[0] === 'usage') {
  process.stderr.write("error: unrecognized subcommand 'usage'\\n");
  process.exit(2);
}
if (args[0] === 'agent') {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const frame = JSON.parse(trimmed);
    fs.appendFileSync(logFile, JSON.stringify({ method: frame.method }) + '\\n');
    const { id, method } = frame;
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, _meta: {} } });
    } else if (method === 'authenticate') {
      if (process.env.FAKE_GROK_UNAUTH === '1') {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } });
      } else {
        send({ jsonrpc: '2.0', id, result: { _meta: { email: null, auth_mode: 'Oidc', subscription_tier: null } } });
      }
    } else if (method === '_x.ai/models/list') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          currentModelId: 'grok-4.7',
          availableModels: [{ modelId: 'grok-4.7', name: 'Grok 4.7', description: 'Flagship' }, { modelId: 'Model (preview)' }],
        },
      });
    } else if (method === 'session/new') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: 'probe-sess-1',
          configOptions: [
            {
              id: 'reasoning_effort',
              category: 'thought_level',
              currentValue: 'high',
              options: [
                { value: 'xhigh', name: 'Extra High' },
                { value: 'high', name: 'High' },
                { value: 'medium', name: 'Medium' },
                { value: 'low', name: 'Low' },
              ],
            },
          ],
        },
      });
    } else if (method === 'session/close') {
      send({ jsonrpc: '2.0', id, result: { _meta: { 'x.ai/closeOutcome': 'closed' } } });
    } else if (method === '_x.ai/account/usage') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          kind: 'planUsage',
          plan: 'Premium',
          period: 'weekly',
          usedPercent: 42,
          resetsAtMs: Date.now() + 86_400_000,
        },
      });
    }
  });
}
`,
    'utf8',
  );

  try {
    // 1. Initial catalog read must fetch session/new configOptions, sort efforts ascending, and close session.
    const catalog = await readGrokModelCatalog({
      provider: 'grok',
      node_id: 'local',
      executable: process.execPath,
      executable_args: [script],
      environment_keys: [],
      web_search: 'disabled',
      native_config: { kind: 'grok', grok_home: grokHome },
    });
    assert.equal(catalog.reason, null);
    assert.equal(catalog.current_model, 'grok-4.7');
    assert.equal(catalog.current_reasoning_effort, 'high');
    assert.deepEqual(catalog.models.map(model => model.id), ['grok-4.7']);
    assert.deepEqual(
      catalog.models[0].reasoning_efforts.map((e) => e.id),
      ['low', 'medium', 'high', 'xhigh'],
    );
    const rpcMethods = (await fs.readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).method);
    assert.ok(rpcMethods.includes('session/new'));
    assert.ok(rpcMethods.includes('session/close'));

    // 2. Account read falls back to ACP authenticate + _x.ai/account/usage when whoami/about lack fields.
    const account = await readGrokAccount({
      provider: 'grok',
      executable: process.execPath,
      executable_args: [script],
      environment_keys: [],
      nativeConfig: { kind: 'grok', grok_home: grokHome },
    });
    assert.equal(account.status, 'available');
    assert.equal(account.signed_in, true);
    assert.equal(account.plan, 'Premium');
    assert.equal(account.subscription, 'Premium');
    assert.equal(account.auth_method, 'oauth');

    // 3. Quota read falls back to ACP _x.ai/account/usage when `grok usage --json` errors.
    const quota = await readGrokQuota({
      executable: process.execPath,
      executable_args: [script],
      runtime: {
        web_search: 'disabled',
        environment_keys: [],
        native_config: { kind: 'grok', grok_home: grokHome },
      },
      timeout_ms: 15_000,
    });
    assert.equal(quota.source, 'grok_acp_usage');
    assert.equal(quota.update.quota.status, 'available');
    assert.equal(quota.update.quota.provider_label, 'Premium');
    assert.equal(quota.update.quota.windows[0]?.id, 'weekly');
    assert.equal(quota.update.quota.windows[0]?.unit === 'percent' && quota.update.quota.windows[0].used_percent, 42);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
