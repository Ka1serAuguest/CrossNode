import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  createMinimaxRuntime,
  readMinimaxSessionTitle,
  resolveMinimaxLaunchExecutable,
  type MinimaxRuntimeOptions,
} from '../packages/agent-host/src/minimax-runtime.ts';
import {
  minimaxCurrentScriptForPosixRelease,
  minimaxLauncherNodeForScript,
  minimaxPosixShimForRelease,
  minimaxScriptForPosixShim,
} from '../packages/agent-host/src/minimax-launcher.ts';
import { readMinimaxAccount } from '../packages/agent-host/src/minimax-account.ts';
import { loadLocalAgent } from '../packages/agent-host/src/agent-loader.ts';
import { discoverLocalAgents } from '../packages/coordinator/src/agent-discovery.ts';
import { normalizeMinimaxEvent } from '../packages/agent-host/src/minimax-events.ts';
import { runtimeFailure } from '../packages/agent-host/src/runtime-failure.ts';
import { nativeMetadataSchema } from '../packages/agent-host/src/native-metadata.ts';
import { readMinimaxPromptAnchor } from '../packages/agent-host/src/runtime-context-receipt.ts';
import { buildMinimaxResidentCatalog, readMinimaxModelCatalog } from '../packages/agent-host/src/minimax-model-catalog.ts';
import { formatDisplayModel } from '../packages/workbench/src/lib-model-display.ts';
import type { DashboardUpdate } from '../packages/contracts/src/dashboard.ts';

const fakeMcodeAcp = `
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = process.env.MCODE_LOG;
const scenario = process.env.MCODE_SCENARIO || 'normal';
const record = (entry) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n'); };
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });

record({
  boot: true,
  argv: process.argv.slice(2),
  telemetry: process.env.MCODE_DISABLE_TELEMETRY ?? null,
  dnt: process.env.DO_NOT_TRACK ?? null,
  disableTools: process.env.MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS ?? null,
  dataDir: process.env.MINIMAX_DATA_DIR ?? null,
});

let authenticated = scenario !== 'auth-retry';
let sessionId = 'mm-sess-1';
let activePromptId = null;
let turn = 0;

const sessionPayload = {
  sessionId,
  modes: {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
    ],
  },
  models: {
    currentModelId: 'minimax/MiniMax-M4',
    availableModels: [
      {
        modelId: 'minimax/MiniMax-M4',
        name: 'MiniMax M4',
        _meta: {
          'minimax-code/model': {
            providerId: 'minimax',
            modelId: 'MiniMax-M4',
            contextLimit: 400000,
            thinking: { mode: 'forced_on', effortOptions: ['default', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'default' },
          },
        },
      },
      {
        modelId: 'minimax/MiniMax-M3.1-Flash',
        name: 'MiniMax M3.1 Flash',
        _meta: {
          'minimax-code/model': {
            providerId: 'minimax',
            modelId: 'MiniMax-M3.1-Flash',
            contextLimit: 512000,
            thinking: { mode: 'forced_on', effortOptions: ['default', 'low', 'high'], defaultEffort: 'default' },
          },
        },
      },
    ],
  },
  configOptions: [
    {
      id: 'permissionMode',
      category: '_permission',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Ask' },
        { value: 'auto', name: 'Auto' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    },
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: 'minimax/MiniMax-M4',
      options: [
        { value: 'minimax/MiniMax-M4', name: 'MiniMax M4' },
        { value: 'minimax/MiniMax-M3.1-Flash', name: 'MiniMax M3.1 Flash' },
      ],
    },
    {
      id: 'thinkingEffort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    },
  ],
};

if (scenario === 'grouped') {
  delete sessionPayload.models;
  for (const row of sessionPayload.configOptions)
    row.options = [{ group: 'family', name: 'Family', options: row.options }];
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  record({ rx: f });

  if (f.method === 'initialize') {
    send({
      id: f.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true, sse: true },
          promptCapabilities: { image: true, audio: false, embeddedContext: false },
          sessionCapabilities: { list: {}, fork: {}, ...(scenario === 'fast-resume' ? { resume: {} } : {}), close: {} },
        },
        agentInfo: { name: 'minimax-code', title: 'MiniMax Code', version: '0.8.5' },
        _meta: {
          'minimax-code/profile': 'default',
          promptQueueing: { supported: true },
          sideQuestion: { supported: true },
          'minimax-code/extensions': {
            version: 1,
            methods: ['mcode/session/steer', 'mcode/session/btw'],
            notifications: [],
          },
        },
      },
    });
    return;
  }

  if (f.method === 'authenticate') {
    authenticated = true;
    send({ id: f.id, result: {} });
    return;
  }

  if (f.method === 'session/new') {
    if (!authenticated) {
      send({ id: f.id, error: { code: -32000, message: 'Authentication required: Run mcode login and try again.' } });
      return;
    }
    send({ id: f.id, result: sessionPayload });
    return;
  }

  if (f.method === 'session/resume') {
    sessionId = f.params.sessionId;
    send({ id: f.id, result: { ...sessionPayload, sessionId } });
    return;
  }
  if (f.method === 'session/load') {
    sessionId = f.params.sessionId;
    if (scenario === 'large-image-replay') {
      const base64Image = 'A'.repeat(4_600_000);
      update(sessionId, {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'image', mimeType: 'image/png', data: base64Image },
      });
    } else if (scenario === 'multi-line-burst') {
      const burst =
        JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'x'.repeat(220) } } } }) +
        '\\n' +
        JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'y'.repeat(220) } } } }) +
        '\\n' +
        JSON.stringify({ jsonrpc: '2.0', id: f.id, result: { ...sessionPayload, sessionId } }) +
        '\\n';
      process.stdout.write(burst);
      return;
    } else {
      update(sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier user turn' } });
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'earlier assistant reply' } });
    }
    send({ id: f.id, result: { ...sessionPayload, sessionId } });
    return;
  }

  if (f.method === 'session/set_config_option' || f.method === 'session/set_model' || f.method === 'session/set_mode') {
    if (scenario === 'grouped' && f.method === 'session/set_config_option')
      sessionPayload.configOptions.find(row => row.id === f.params.configId).currentValue = f.params.value;
    send({ id: f.id, result: { configOptions: sessionPayload.configOptions } });
    return;
  }

  if (f.method === 'session/close') {
    send({ id: f.id, result: {} });
    return;
  }

  if (f.method === 'mcode/session/steer') {
    send({ id: f.id, result: { turnId: 'steer-turn-1', mode: 'steer' } });
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' [steered:' + f.params.text + ']' } });
    if (activePromptId !== null) {
      const doneId = activePromptId;
      activePromptId = null;
      send({ id: doneId, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 } } });
    }
    return;
  }

  if (f.method === 'session/cancel') {
    if (activePromptId !== null) {
      const doneId = activePromptId;
      activePromptId = null;
      send({ id: doneId, result: { stopReason: 'cancelled', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } } });
    }
    return;
  }

  if (f.method === 'session/prompt') {
    turn++;
    activePromptId = f.id;
    const text = (f.params.prompt || []).filter((b) => b.type === 'text').map((b) => b.text).join('\\n');

    if (scenario === 'permission-bridge') {
      send({
        id: 'perm-bridge-1',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tc-bridge-1', name: 'mcp__crossnode__files_read', title: 'Read file', kind: 'read', status: 'pending' },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    if (scenario === 'permission-native-readonly') {
      send({
        id: 'perm-native-1',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tc-native-1', name: 'bash', title: 'Run shell', kind: 'execute', status: 'pending' },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    if (scenario === 'steer' || scenario === 'cancel') {
      update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'working...' } });
      return;
    }

    update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'reasoning step' } });
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'mcp__crossnode__files_read', title: 'Read README', kind: 'read', status: 'in_progress' });
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' });
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + text } });
    update(sessionId, { sessionUpdate: 'session_info_update', title: 'MiniMax Test Title' });
    update(sessionId, { sessionUpdate: 'usage_update', used: 240, size: 400000 });
    activePromptId = null;
    send({
      id: f.id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 180, outputTokens: 60, thoughtTokens: 20, totalTokens: 240 },
        _meta: { 'minimax-code/turn': { runId: 'acp_t1', turnId: 't1', durationMs: 42 } },
      },
    });
    return;
  }

  if (f.id === 'perm-bridge-1' || f.id === 'perm-native-1') {
    const outcome = f.result?.outcome;
    record({ permissionReply: { id: f.id, outcome } });
    const doneId = activePromptId;
    activePromptId = null;
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm:' + (outcome?.optionId ?? outcome?.outcome) } });
    send({ id: doneId, result: { stopReason: 'end_turn' } });
    return;
  }
});
`;

async function setupFixture(
  t: TestContext,
  scenario = 'normal',
  extra: Partial<MinimaxRuntimeOptions> = {},
  env: Record<string, string> = {},
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-mm-runtime-'));
  const script = path.join(dir, 'fake-mcode.mjs');
  const log = path.join(dir, 'wire.jsonl');
  await fs.writeFile(script, fakeMcodeAcp, 'utf8');

  let runtime: Awaited<ReturnType<typeof createMinimaxRuntime>> | undefined;
  t.after(async () => {
    await runtime?.close().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  const options: MinimaxRuntimeOptions = {
    executable: process.execPath,
    executableArgs: [script],
    cwd: dir,
    env: {
      ...process.env,
      MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS: '1',
      ...env,
      MCODE_SCENARIO: scenario,
      MCODE_LOG: log,
    },
    mcpServers: [
      {
        name: 'crossnode',
        command: process.execPath,
        args: ['bridge.mjs'],
        env: [{ name: 'CROSSNODE_TOKEN', value: 'redacted-test' }],
      },
    ],
    nativeConfig: { kind: 'minimax', data_dir: path.join(dir, 'mm-data') },
    ...extra,
  };

  return {
    dir,
    create: async () => (runtime = await createMinimaxRuntime(options)),
    wire: async (): Promise<Record<string, any>[]> =>
      (await fs.readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((row) => JSON.parse(row)),
  };
}

test('MiniMax reads and switches grouped model and effort values without changing permission options', async t => {
  const f = await setupFixture(t, 'grouped', {
    model: 'minimax/MiniMax-M3.1-Flash', reasoningEffort: 'high',
    nativeControls: { provider: 'minimax', permission_mode: 'full_access' },
  });
  const runtime = await f.create();
  const catalog = buildMinimaxResidentCatalog(runtime.nativeSession);
  assert.equal(catalog?.current_model, 'minimax/MiniMax-M3.1-Flash');
  assert.equal(catalog?.current_reasoning_effort, 'high');
  const signal = new AbortController().signal;
  assert.equal(await runtime.configureTurn({ model: 'family' }, signal), false);
  assert.equal(await runtime.configureTurn({ reasoningEffort: 'family' }, signal), false);
  assert.equal(await runtime.configureTurn({ model: 'minimax/MiniMax-M4', reasoningEffort: 'low' }, signal), true);
  const wire = await f.wire();
  assert.deepEqual(wire.filter(f => f.rx?.method === 'session/set_config_option')
    .map(f => [f.rx.params.configId, f.rx.params.value]), [
      ['model', 'minimax/MiniMax-M3.1-Flash'], ['thinkingEffort', 'high'],
      ['model', 'minimax/MiniMax-M4'], ['thinkingEffort', 'low'],
    ]);
  assert.ok(!wire.some(f => f.rx?.method === 'session/prompt'));
});

test('MiniMax ACP runtime streams chunks, usage, prompt anchor, resident catalog, and strips MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS', async (t) => {
  const dashboards: DashboardUpdate[] = [];
  const emitted: Record<string, any>[] = [];
  const f = await setupFixture(t, 'normal', {
    onDashboard: (u) => dashboards.push(u),
  });
  const runtime = await f.create();

  assert.equal(runtime.alive, true);
  assert.equal(runtime.sessionId, 'mm-sess-1');

  const catalog = buildMinimaxResidentCatalog(runtime.nativeSession);
  assert.ok(catalog);
  assert.equal(catalog.provider, 'minimax');
  assert.equal(catalog.models.length, 2);
  assert.ok(
    !catalog.models[0]!.reasoning_efforts.some((e) => e.id === 'default'),
    'synthetic default effort must be filtered out',
  );
  assert.equal(catalog.models[0]!.default_reasoning_effort, 'high');
  assert.ok(catalog.models[0]!.reasoning_efforts.some((e) => e.id === 'xhigh'));

  const result = await runtime.prompt({
    prompt: 'hello minimax',
    signal: new AbortController().signal,
    emit: (ev) => emitted.push(ev as Record<string, any>),
  });
  assert.equal(result.status, 'completed');

  const wire = await f.wire();
  const boot = wire.find((row) => row.boot);
  assert.ok(boot);
  const noPtcIndex = boot.argv.indexOf('--no-ptc');
  const acpIndex = boot.argv.indexOf('acp');
  assert.ok(noPtcIndex >= 0, '--no-ptc flag must be passed');
  assert.ok(acpIndex >= 0, 'acp subcommand must be passed');
  assert.ok(noPtcIndex < acpIndex, '--no-ptc must precede acp for mcode <=0.8.2 and >=0.8.5 compatibility');
  assert.equal(boot.telemetry, '1');
  assert.equal(boot.dnt, '1');
  assert.equal(boot.disableTools, null, 'MAVIS_LOCAL_RUNTIME_DISABLE_TOOLS must be stripped');

  const normalized = emitted.map((e) => normalizeMinimaxEvent(e)) as Array<Record<string, unknown>>;
  assert.ok(normalized.some((e) => e.kind === 'reasoning.delta' && e.text === 'reasoning step'));
  assert.ok(normalized.some((e) => e.kind === 'message.delta' && e.text === 'reply:hello minimax'));
  assert.ok(normalized.some((e) => e.kind === 'tool.requested' && e.tool_call_id === 'tc-1'));
  assert.ok(normalized.some((e) => e.kind === 'turn.finished' && e.status === 'completed'));

  const anchor = emitted.map((e) => readMinimaxPromptAnchor(e)).find(Boolean);
  assert.ok(anchor);
  assert.equal(anchor.native_session_id, 'mm-sess-1');

  assert.ok(dashboards.some((d) => d.provider === 'minimax'));
});

test('MiniMax ACP runtime auto-allows Crossnode MCP bridge tools and denies native tools in read_only mode', async (t) => {
  const bridgeFixture = await setupFixture(t, 'permission-bridge', {
    nativeControls: { provider: 'minimax', permission_mode: 'read_only' },
  });
  const bridgeRuntime = await bridgeFixture.create();
  await bridgeRuntime.prompt({
    prompt: 'use bridge',
    signal: new AbortController().signal,
    emit: () => {},
  });
  const bridgeWire = await bridgeFixture.wire();
  const bridgeReply = bridgeWire.find((r) => r.permissionReply?.id === 'perm-bridge-1');
  assert.equal(bridgeReply?.permissionReply?.outcome?.optionId, 'allow-once');

  const nativeFixture = await setupFixture(t, 'permission-native-readonly', {
    nativeControls: { provider: 'minimax', permission_mode: 'read_only' },
  });
  const nativeRuntime = await nativeFixture.create();
  await nativeRuntime.prompt({
    prompt: 'try native bash',
    signal: new AbortController().signal,
    emit: () => {},
  });
  const nativeWire = await nativeFixture.wire();
  const nativeReply = nativeWire.find((r) => r.permissionReply?.id === 'perm-native-1');
  assert.equal(nativeReply?.permissionReply?.outcome?.optionId, 'deny');
});

test('MiniMax ACP runtime supports mcode/session/steer interjection, /compact, configureTurn, cancel, load replay, and API-key authenticate retry', async (t) => {
  // 1. Steer interjection
  const steerFixture = await setupFixture(t, 'steer');
  const steerRuntime = await steerFixture.create();
  const steerEvents: Record<string, any>[] = [];
  const promptPromise = steerRuntime.prompt({
    prompt: 'long task',
    signal: new AbortController().signal,
    emit: (e) => steerEvents.push(e as Record<string, any>),
  });
  await new Promise((r) => setTimeout(r, 80));
  const steerResult = await steerRuntime.interject({
    id: 'req-steer-1',
    text: 'focus on tests',
    signal: new AbortController().signal,
  });
  assert.equal(steerResult.status, 'accepted');
  const promptRes = await promptPromise;
  assert.equal(promptRes.status, 'completed');
  assert.ok(
    steerEvents.some(
      (e) =>
        e.method === 'session/update' &&
        String(e.params?.update?.content?.text ?? '').includes('[steered:focus on tests]'),
    ),
  );

  // 2. Cancel
  const cancelFixture = await setupFixture(t, 'cancel');
  const cancelRuntime = await cancelFixture.create();
  const cancelPrompt = cancelRuntime.prompt({
    prompt: 'wait forever',
    signal: new AbortController().signal,
    emit: () => {},
  });
  await new Promise((r) => setTimeout(r, 80));
  const interrupt = await cancelRuntime.interruptCurrent();
  assert.equal(interrupt.status, 'stopped');
  assert.equal(interrupt.reusable, true);
  const cancelledRes = await cancelPrompt;
  assert.equal(cancelledRes.status, 'cancelled');

  // 3. Compact & configureTurn
  const compactFixture = await setupFixture(t, 'normal');
  const compactRuntime = await compactFixture.create();
  const configured = await compactRuntime.configureTurn(
    { model: 'minimax/MiniMax-M3.1-Flash', reasoningEffort: 'high' },
    new AbortController().signal,
  );
  assert.equal(configured, true);
  const compactRes = await compactRuntime.control({
    action: 'compact',
    instructions: 'keep file paths',
    signal: new AbortController().signal,
    emit: () => {},
  });
  assert.equal(compactRes.status, 'completed');
  const compactWire = await compactFixture.wire();
  const compactPromptCall = compactWire.find((r) => r.rx?.method === 'session/prompt');
  assert.equal(compactPromptCall?.rx?.params?.prompt?.[0]?.text, '/compact keep file paths');

  // 4. session/load replay tagging
  const loadEvents: Record<string, any>[] = [];
  const loadFixture = await setupFixture(t, 'normal', {
    resume: 'mm-sess-existing',
    emit: (e) => loadEvents.push(e as Record<string, any>),
  });
  await loadFixture.create();
  assert.ok(
    loadEvents.some(
      (e) => (normalizeMinimaxEvent(e) as Record<string, unknown>).native_type === 'minimax.history_replay',
    ),
    'session/load notifications must be tagged replay: true',
  );

  // 5. -32000 auth retry with MCODE_PROVIDER_API_KEY
  const authFixture = await setupFixture(t, 'auth-retry', {}, { MCODE_PROVIDER_API_KEY: 'sk-test-fixture' });
  const authRuntime = await authFixture.create();
  assert.equal(authRuntime.sessionId, 'mm-sess-1');
  const authWire = await authFixture.wire();
  assert.ok(
    authWire.some((r) => r.rx?.method === 'authenticate' && r.rx?.params?.methodId === 'minimax-code-api-key'),
  );
});

test('MiniMax session title reading reads runtime-state.sqlite, validates metadata schema, and strips minimax/ prefix for first-party display models', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-mm-title-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }).catch(() => {}));

  const sqliteDir = path.join(dir, 'v2', 'sqlite');
  await fs.mkdir(sqliteDir, { recursive: true });
  const dbPath = path.join(sqliteDir, 'runtime-state.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE local_runtime_sessions (
      session_id TEXT PRIMARY KEY,
      title TEXT,
      record_json TEXT NOT NULL
    );
  `);
  db.prepare('INSERT INTO local_runtime_sessions(session_id, title, record_json) VALUES (?, ?, ?)').run(
    'mvs_ok_1',
    '制作鹈鹕骑自行车 SVG HTML 动画',
    '{}',
  );
  db.prepare('INSERT INTO local_runtime_sessions(session_id, title, record_json) VALUES (?, ?, ?)').run(
    'mvs_json_2',
    null,
    JSON.stringify({ title: '从 record_json 读取标题' }),
  );
  db.prepare('INSERT INTO local_runtime_sessions(session_id, title, record_json) VALUES (?, ?, ?)').run(
    'mvs_leaked_3',
    '[Crossnode current-turn authorization] leaked',
    '{}',
  );
  db.close();

  const nativeConfig = { kind: 'minimax' as const, data_dir: dir };
  assert.deepEqual(await readMinimaxSessionTitle('mvs_ok_1', nativeConfig), {
    value: '制作鹈鹕骑自行车 SVG HTML 动画',
    source: 'provider',
  });
  assert.deepEqual(await readMinimaxSessionTitle('mvs_json_2', nativeConfig), {
    value: '从 record_json 读取标题',
    source: 'provider',
  });
  assert.equal(await readMinimaxSessionTitle('mvs_leaked_3', nativeConfig), undefined);
  assert.equal(await readMinimaxSessionTitle('mvs_missing', nativeConfig), undefined);

  const parsed = nativeMetadataSchema.safeParse({
    source: 'minimax_session_store',
    native_session_id: 'mvs_ok_1',
    title: { value: '制作鹈鹕骑自行车 SVG HTML 动画', source: 'provider' },
  });
  assert.equal(parsed.success, true);

  // First-party MiniMax models strip `minimax/`, while third-party provider prefixes stay intact.
  assert.equal(formatDisplayModel('minimax/MiniMax-M4', 'minimax'), 'MiniMax-M4');
  assert.equal(formatDisplayModel('minimax/MiniMax-M3.1-Flash', 'minimax'), 'MiniMax-M3.1-Flash');
  assert.equal(formatDisplayModel('minimax/M4', 'minimax'), 'MiniMax-M4');
  assert.equal(formatDisplayModel('anthropic/claude-sonnet-4-6', 'minimax'), 'anthropic/claude-sonnet-4-6');
  assert.equal(formatDisplayModel('gpt-5.4', 'codex'), 'gpt-5.4');
});

test('MiniMax uses advertised session/resume and submits once on the same session',async t=>{
  const f=await setupFixture(t,'fast-resume',{resume:'mm-history'});
  const agent=await f.create();
  assert.equal(agent.sessionId,'mm-history');
  assert.equal((await agent.prompt({prompt:'test',signal:new AbortController().signal,emit:()=>{}})).status,'completed');
  const methods=(await f.wire()).map(m=>m.rx?.method).filter(v=>['session/new','session/resume','session/load','session/prompt'].includes(v));
  assert.deepEqual(methods,['session/resume','session/prompt']);
});

test('MiniMax session/load handles >4 MiB inline image replay, compacts replay events, and enforces per-line frame limits', async (t) => {
  // 1. >4 MiB inline base64 image replay succeeds under default limit and emits compact replay stub
  const replayEvents: Record<string, any>[] = [];
  const largeFixture = await setupFixture(t, 'large-image-replay', {
    resume: 'mm-sess-image-replay',
    emit: (e) => replayEvents.push(e as Record<string, any>),
  });
  const largeRuntime = await largeFixture.create();
  assert.equal(largeRuntime.sessionId, 'mm-sess-image-replay');
  assert.equal(largeRuntime.alive, true);
  assert.ok(
    replayEvents.some(
      (e) => (normalizeMinimaxEvent(e) as Record<string, unknown>).native_type === 'minimax.history_replay',
    ),
  );
  assert.ok(
    replayEvents.every((e) => JSON.stringify(e).length < 4096),
    'replayed history notifications must not re-emit multi-megabyte inline image payloads',
  );

  // 2. Multiple lines delivered in a single stdout burst succeed when each line fits maxFrameBytes
  const burstFixture = await setupFixture(t, 'multi-line-burst', {
    resume: 'mm-sess-burst',
    maxFrameBytes: 2048,
  });
  const burstRuntime = await burstFixture.create();
  assert.equal(burstRuntime.sessionId, 'mm-sess-burst');
  assert.equal(burstRuntime.alive, true);

  // 3. A single line exceeding maxFrameBytes fails with ACP_FRAME_LIMIT and maps to explicit diagnostic
  const overflowFixture = await setupFixture(t, 'large-image-replay', {
    resume: 'mm-sess-overflow',
    maxFrameBytes: 1024,
  });
  let caught: unknown;
  try {
    await overflowFixture.create();
  } catch (error) {
    caught = error;
  }
  assert.equal((caught as { code?: string })?.code, 'ACP_FRAME_LIMIT');
  const diagnostic = runtimeFailure(caught, {
    code: 'PERSISTENT_RUNTIME_FAILED',
    provider: 'minimax',
    phase: 'restoring_session',
  });
  assert.equal(diagnostic.underlying_code, 'ACP_FRAME_LIMIT');
  assert.equal(diagnostic.reason, 'acp_frame_limit');
});

test('MiniMax launch resolution and discovery prefer bundled Node from .mcode-launcher.cmd over process.execPath', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-mm-launcher-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const runtimeDir = path.join(root, 'runtime', 'node-v22.19.0-win-x64');
  const bundledNode = path.join(runtimeDir, 'node.exe');
  const releaseDir = path.join(root, 'releases', '0.8.2');
  const pkgDir = path.join(releaseDir, 'node_modules', '@minimax-ai', 'code');
  const cliJs = path.join(pkgDir, 'cli.js');
  const mcodeCmd = path.join(root, 'mcode.cmd');
  const launcherCmd = path.join(releaseDir, '.mcode-launcher.cmd');

  await fs.mkdir(runtimeDir, { recursive: true });
  await fs.mkdir(pkgDir, { recursive: true });
  // Minimal MZ header so Windows nativeFile() validation recognizes the fixture binary.
  await fs.writeFile(bundledNode, 'MZsynthetic-bundled-node22');
  await fs.writeFile(path.join(root, 'current'), '0.8.2\n');
  await fs.writeFile(
    mcodeCmd,
    '@ECHO off\r\nCALL "%~dp0releases\\0.8.2\\.mcode-launcher.cmd" %*\r\n',
  );
  await fs.writeFile(
    launcherCmd,
    `@ECHO off\r\n"${bundledNode}" "%~dp0node_modules\\@minimax-ai\\code\\cli.js" %*\r\n`,
  );
  await fs.writeFile(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@minimax-ai/code', version: '0.8.2', bin: { mcode: 'cli.js' } }),
  );
  await fs.writeFile(cliJs, '// synthetic cli.js\n');

  // 1. Unwrapping mcode.cmd returns the bundled Node + cli.js.
  const fromCmd = await resolveMinimaxLaunchExecutable(mcodeCmd);
  assert.equal(fromCmd.executable, bundledNode);
  assert.deepEqual(fromCmd.executableArgs, [cliJs]);

  // 2. Existing/discovered profiles storing process.execPath + managed cli.js also switch to the bundled Node.
  const fromExecPath = await resolveMinimaxLaunchExecutable(process.execPath, [cliJs]);
  assert.equal(fromExecPath.executable, bundledNode);
  assert.deepEqual(fromExecPath.executableArgs, [cliJs]);

  // 3. Local discovery emits the bundled Node from .mcode-launcher.cmd rather than Crossnode's Node 24.
  const discovery = await discoverLocalAgents(
    { providers: ['minimax'], additional_directories: [releaseDir] },
    { platform: 'win32', environment: {}, home: root, include_default_directories: false },
  );
  const candidate = discovery.candidates.find((c) => c.provider === 'minimax' && c.supported);
  assert.ok(candidate, 'expected supported minimax discovery candidate');
  assert.equal(await fs.realpath(candidate.executable!), await fs.realpath(bundledNode));
  assert.equal(candidate.executable_args.length, 1);
  assert.equal(await fs.realpath(candidate.executable_args[0]!), await fs.realpath(cliJs));
});

test('MiniMax keeps a configured Node when the managed launcher no longer has its Node', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-mm-missing-node-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'node_modules', '@minimax-ai', 'code');
  const cli = path.join(pkg, 'cli.js');
  const savedNode = path.join(root, 'node.exe');
  const launcher = path.join(root, '.mcode-launcher.cmd');
  await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(cli, '// synthetic cli.js\n');
  await fs.writeFile(savedNode, 'MZsynthetic-saved-node');
  await fs.writeFile(launcher, '"%~dp0missing\\node.exe" "%~dp0node_modules\\@minimax-ai\\code\\cli.js" %*\r\n');

  assert.deepEqual(await resolveMinimaxLaunchExecutable(savedNode, [cli]), {
    executable: savedNode,
    executableArgs: [cli],
  });
  assert.deepEqual(await resolveMinimaxLaunchExecutable(launcher), {
    executable: process.execPath,
    executableArgs: [cli],
  });
});

test('MiniMax POSIX installer discovery and existing profiles use the release Node', async (t) => {
  if (process.platform === 'win32') return t.skip('requires POSIX symlinks');
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'crossnode-mm-macos-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const shim = path.join(bin, 'mcode');
  const release = path.join(root, 'releases', '0.8.3');
  const cli = path.join(release, 'lib', 'node_modules', '@minimax-ai', 'code', 'cli.js');
  const runtimeDir = path.join(root, "MiniMax's Node");
  const bundledNode = path.join(runtimeDir, 'node');
  await Promise.all([bin, path.dirname(cli), runtimeDir].map((dir) => fs.mkdir(dir, { recursive: true })));
  await fs.symlink(process.execPath, bundledNode);
  await fs.writeFile(path.join(root, 'current'), '0.8.3\n');
  await fs.writeFile(shim, [
    '#!/bin/sh',
    'release=$(tr -d "\\r\\n" < "$root/current")',
    '  exec -- "${root}/releases/${release}/.mcode-launcher" "$@"',
    '',
  ].join('\n'));
  await fs.writeFile(path.join(release, '.mcode-launcher'), [
    '#!/bin/sh',
    `node='${bundledNode.replaceAll("'", "'\\''")}'`,
    '  exec "$node" --no-warnings "${root}/lib/node_modules/@minimax-ai/code/cli.js" "$@"',
    '',
  ].join('\n'));
  await fs.writeFile(path.join(path.dirname(cli), 'package.json'), JSON.stringify({
    name: '@minimax-ai/code', version: '0.8.3', bin: { mcode: 'cli.js' }, type: 'module',
  }));
  await fs.writeFile(cli, fakeMcodeAcp);

  const discovery = await discoverLocalAgents({ providers: ['minimax'] }, {
    environment: { PATH: bin }, home: root, include_default_directories: false,
  });
  const candidate = discovery.candidates.find((entry) => entry.supported);
  assert.ok(candidate?.profile_draft);
  assert.equal(await fs.realpath(candidate.executable!), await fs.realpath(shim));
  assert.deepEqual(candidate.executable_args, []);
  assert.ok(candidate.detected_paths.includes(shim));

  const loaded = await loadLocalAgent({ profile: candidate.profile_draft, location: shim, include_catalog: false });
  assert.equal(await fs.realpath(loaded.profile.executable!), await fs.realpath(shim));
  assert.deepEqual(loaded.profile.executable_args, []);

  assert.deepEqual(await resolveMinimaxLaunchExecutable(shim), {
    executable: bundledNode,
    executableArgs: [await fs.realpath(cli)],
  });

  const previousNode = path.join(root, 'old Crossnode', 'node');
  const launch = await resolveMinimaxLaunchExecutable(previousNode, [cli]);
  assert.deepEqual(launch, { executable: bundledNode, executableArgs: [cli] });
  const nativeConfig = { kind: 'minimax' as const, data_dir: path.join(root, 'data') };
  const catalog = await readMinimaxModelCatalog({
    executable: shim, executable_args: [], native_config: nativeConfig,
  });
  assert.equal(catalog.account?.signed_in, true);
  assert.equal(catalog.models.length, 2);
  const account = await readMinimaxAccount({
    executable: shim, executableArgs: [], nativeConfig, env: {},
  });
  assert.equal(account.status, 'available');

  // Simulate an in-place MiniMax upgrade: advance `current` and delete the old release.
  const release2 = path.join(root, 'releases', '0.8.4');
  const cli2 = path.join(release2, 'lib', 'node_modules', '@minimax-ai', 'code', 'cli.js');
  const runtimeDir2 = path.join(root, 'Node 0.8.4');
  const bundledNode2 = path.join(runtimeDir2, 'node');
  await Promise.all([path.dirname(cli2), runtimeDir2].map((dir) => fs.mkdir(dir, { recursive: true })));
  await fs.symlink(process.execPath, bundledNode2);
  await fs.writeFile(path.join(release2, '.mcode-launcher'), [
    '#!/bin/sh',
    `node='${bundledNode2.replaceAll("'", "'\\''")}'`,
    '  exec "$node" --no-warnings "${root}/lib/node_modules/@minimax-ai/code/cli.js" "$@"',
    '',
  ].join('\n'));
  await fs.writeFile(path.join(path.dirname(cli2), 'package.json'), JSON.stringify({
    name: '@minimax-ai/code', version: '0.8.4', bin: { mcode: 'cli.js' }, type: 'module',
  }));
  await fs.writeFile(cli2, fakeMcodeAcp);
  await fs.writeFile(path.join(root, 'current'), '0.8.4\n');
  await fs.rm(release, { recursive: true, force: true });

  const realCli2 = await fs.realpath(cli2);
  assert.deepEqual(await resolveMinimaxLaunchExecutable(shim), {
    executable: bundledNode2,
    executableArgs: [realCli2],
  });
  assert.deepEqual(await resolveMinimaxLaunchExecutable(previousNode, [cli]), {
    executable: bundledNode2,
    executableArgs: [realCli2],
  });
  const reloaded = await loadLocalAgent({ profile: loaded.profile, include_catalog: false });
  assert.equal(await fs.realpath(reloaded.profile.executable!), await fs.realpath(shim));
  assert.deepEqual(reloaded.profile.executable_args, []);

  // A legacy saved profile pointing at the deleted versioned cli.js also recovers via loadLocalAgent.
  const legacyLoaded = await loadLocalAgent({
    profile: { ...loaded.profile, executable: previousNode, executable_args: [cli] },
    include_catalog: false,
  });
  assert.equal(await fs.realpath(legacyLoaded.profile.executable!), await fs.realpath(shim));
  assert.deepEqual(legacyLoaded.profile.executable_args, []);

  const runtime = await createMinimaxRuntime({
    executable: shim, executableArgs: [], nativeConfig, cwd: root,
  });
  try {
    assert.equal(runtime.sessionId, 'mm-sess-1');
  } finally {
    await runtime.close();
  }
});

test('MiniMax launcher resolution uses Windows paths regardless of the host platform', async () => {
  const release = String.raw`C:\Users\Agent User\mcode\releases\0.8.3`;
  const cli = path.win32.join(release, 'node_modules', '@minimax-ai', 'code', 'cli.js');
  const node = String.raw`D:\Program Files\MiniMax Node\node.exe`;
  const read = async (filename: string) => {
    assert.equal(filename, path.win32.join(release, '.mcode-launcher.cmd'));
    return `@ECHO off\r\n"${node}" "%~dp0node_modules\\@minimax-ai\\code\\cli.js" %*\r\n`;
  };
  assert.equal(await minimaxLauncherNodeForScript(cli, 'win32', read), node);
});

test('MiniMax POSIX launcher recognizes static double-quoted and unquoted Node paths', async () => {
  const cli = '/opt/mcode/releases/0.8.3/lib/node_modules/@minimax-ai/code/cli.js';
  const launch = (literal: string) =>
    minimaxLauncherNodeForScript(
      cli,
      'linux',
      async () =>
        `  node=${literal}\n  exec "$node" "$root/lib/node_modules/@minimax-ai/code/cli.js" "$@"\n`,
    );
  assert.equal(await launch('"/opt/Node Runtime/node"'), '/opt/Node Runtime/node');
  assert.equal(await launch('/opt/node'), '/opt/node');
  assert.equal(await launch('"/opt/$HOME/node"'), null);
});

test('MiniMax POSIX launcher rejects dynamic, relative, or unexpected Node invocations', async () => {
  const cli = '/opt/mcode/releases/0.8.3/lib/node_modules/@minimax-ai/code/cli.js';
  const exec = '  exec "$node" "$root/lib/node_modules/@minimax-ai/code/cli.js" "$@"\n';
  const read = (text: string) => minimaxLauncherNodeForScript(cli, 'linux', async () => text);
  assert.equal(await read(`node=$(command -v node)\n${exec}`), null);
  assert.equal(await read('node=`which node`\n' + exec), null);
  assert.equal(await read(`node=bin/node\n${exec}`), null, 'relative Node path');
  assert.equal(await read(`node='/opt/node'; rm -rf /\n${exec}`), null);
  assert.equal(await read("node='/opt/node'\n  exec /usr/bin/env node \"$@\"\n"), null, 'no pinned exec line');
  assert.equal(await read(''), null);
  // Only a release directory under `releases/` qualifies.
  assert.equal(
    await minimaxLauncherNodeForScript(
      '/opt/mcode/lib/node_modules/@minimax-ai/code/cli.js',
      'linux',
      async () => `node=/opt/node\n${exec}`,
    ),
    null,
  );
});

test('MiniMax POSIX shim parsing never trusts an unsafe current release pointer', async () => {
  const shimText =
    '#!/bin/sh\nrelease=$(tr -d "\\r\\n" < "$root/current")\nexec "$root/releases/$release/.mcode-launcher" "$@"\n';
  const parse = (current: string, shim = shimText, filename = '/home/u/.minimax-code/bin/mcode') =>
    minimaxScriptForPosixShim(filename, async (candidate) =>
      candidate.endsWith('/current') ? current : shim,
    );
  assert.equal(
    await parse('0.8.7\n'),
    '/home/u/.minimax-code/releases/0.8.7/lib/node_modules/@minimax-ai/code/cli.js',
  );
  assert.equal(await parse('../../etc'), null);
  assert.equal(await parse('0.8.7/../../x'), null);
  assert.equal(await parse(''), null);
  assert.equal(await parse('0.8.7', '#!/bin/sh\nexec /usr/local/bin/mcode "$@"\n'), null);
  assert.equal(await parse('0.8.7', shimText, '/home/u/.minimax-code/mcode'), null, 'must live in bin/');
});

test('MiniMax POSIX release script re-resolves through verified bin/mcode and current across upgrades', async () => {
  const oldCli = '/Users/dev/.minimax-code/releases/0.8.3/lib/node_modules/@minimax-ai/code/cli.js';
  const files = new Map<string, string>([
    [
      '/Users/dev/.minimax-code/bin/mcode',
      '#!/bin/sh\nrelease=$(tr -d "\\r\\n" < "$root/current")\nexec "$root/releases/$release/.mcode-launcher" "$@"\n',
    ],
    ['/Users/dev/.minimax-code/current', '0.8.4\n'],
  ]);
  assert.deepEqual(
    await minimaxPosixShimForRelease(oldCli, async (filename) => files.get(filename) ?? null),
    {
      shim: '/Users/dev/.minimax-code/bin/mcode',
      script: '/Users/dev/.minimax-code/releases/0.8.4/lib/node_modules/@minimax-ai/code/cli.js',
    },
  );
  assert.equal(
    await minimaxCurrentScriptForPosixRelease(oldCli, async (filename) => files.get(filename) ?? null),
    '/Users/dev/.minimax-code/releases/0.8.4/lib/node_modules/@minimax-ai/code/cli.js',
  );
  files.set('/Users/dev/.minimax-code/bin/mcode', '#!/bin/sh\necho untrusted\n');
  assert.equal(
    await minimaxCurrentScriptForPosixRelease(oldCli, async (filename) => files.get(filename) ?? null),
    null,
  );
});
