import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGrokRuntime } from '../packages/agent-host/src/grok-runtime.ts';

const FAKE_ACP_SCRIPT = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let activeSessionId = 'grok-sess-live-1';
let currentModelId = 'grok-4.7';
let currentEffort = 'medium';
const buildConfigOptions = () => [
  {
    id: 'model',
    category: 'model',
    currentValue: currentModelId,
    options: [
      { value: 'grok-4.7', name: 'Grok 4.7' },
      { value: 'composer-2.5', name: 'Composer 2.5' },
    ],
  },
  {
    id: 'reasoning_effort',
    category: 'thought_level',
    currentValue: currentEffort,
    options: [
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
].map(option => process.argv.includes('--fixture-groups')
  ? { ...option, options: [{ group: 'family', name: 'Family', options: option.options }] }
  : option);

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame;
  try { frame = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = frame;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true, sessionCapabilities: {resume:{}},
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
        },
        _meta: {
          envIsolation: {
            claudeMcps: process.env.GROK_CLAUDE_MCPS_ENABLED,
            cursorMcps: process.env.GROK_CURSOR_MCPS_ENABLED,
            claudeHooks: process.env.GROK_CLAUDE_HOOKS_ENABLED,
            claudeSkills: process.env.GROK_CLAUDE_SKILLS_ENABLED,
          },
          modelState: {
            _meta: { acceptsUnlistedModelIds: process.argv.includes('--fixture-custom') },
            currentModelId: 'grok-4.7',
            availableModels: [
              { modelId: 'grok-4.7', name: 'Grok 4.7' },
              { modelId: 'composer-2.5', name: 'Composer 2.5' },
            ],
          },
        },
      },
    });
    return;
  }

  if (method === 'authenticate') {
    send({ jsonrpc: '2.0', id, result: { _meta: { auth_mode: 'oauth' } } });
    return;
  }

  if (method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: activeSessionId,
        envIsolation: {
          claudeMcps: process.env.GROK_CLAUDE_MCPS_ENABLED,
          cursorMcps: process.env.GROK_CURSOR_MCPS_ENABLED,
          claudeHooks: process.env.GROK_CLAUDE_HOOKS_ENABLED,
          claudeSkills: process.env.GROK_CLAUDE_SKILLS_ENABLED,
        },
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] },
        configOptions: process.argv.includes('--fixture-no-selector') ? [] : buildConfigOptions(),
      },
    });
    return;
  }

  if (method === '_x.ai/session/fork') {
    activeSessionId = 'grok-sess-forked-2';
    send({
      jsonrpc: '2.0',
      id,
      result: {
        newSessionId: activeSessionId,
        sourceSessionId: params?.sourceSessionId,
        receivedSourceCwd: params?.sourceCwd,
        receivedNewCwd: params?.newCwd,
      },
    });
    return;
  }

  if (method === 'session/resume') {
    activeSessionId=params.sessionId;
    send({jsonrpc:'2.0',id,result:{sessionId:activeSessionId,fastResume:true,configOptions:buildConfigOptions()}});
    return;
  }
  if (method === 'session/load') {
    // Emit a replayed chunk during session/load that must be tagged/suppressed
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params?.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'REPLAYED_OLD_TEXT' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: params?.sessionId,
        loadedMeta: params?._meta,
        configOptions: buildConfigOptions(),
      },
    });
    return;
  }

  if (method === 'session/set_config_option') {
    // Strictly enforce plain string value (real Grok CLI rejects { value } objects with -32602!)
    if (typeof params?.value !== 'string') {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Invalid params: value must be string' },
      });
      return;
    }
    if (params.value === 'custom-denied') {
      send({jsonrpc:'2.0',id,error:{code:-32602,message:'model not available'}});
      return;
    }
    if (params.configId === 'model') currentModelId = params.value;
    if (params.configId === 'reasoning_effort') currentEffort = params.value;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        configOptions: buildConfigOptions(),
      },
    });
    return;
  }

  if (method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === '_x.ai/account/usage') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        kind: 'planUsage',
        plan: 'Plus',
        period: 'weekly',
        usedPercent: 12,
        resetsAtMs: Date.now() + 86400000,
      },
    });
    return;
  }

  if (method === 'session/prompt') {
    const promptText = params?.prompt?.[0]?.text ?? '';

    if (promptText.includes('TEST_ALLOW_ALWAYS_ONLY')) {
      const reqId = 9003;
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: activeSessionId,
          toolCall: {
            toolCallId: 'tc-always-only',
            title: 'crossnode__files_read',
            rawInput: { variant: 'MCPTool', tool_name: 'crossnode__files_read' },
          },
          options: [
            { optionId: 'allow_always', kind: 'allow_always', name: 'Allow always' },
          ],
        },
      });
      const onReply = (replyLine) => {
        try {
          const msg = JSON.parse(replyLine.trim());
          if (msg.id === reqId) {
            rl.off('line', onReply);
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: activeSessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: \`outcome=\${msg.result?.outcome?.outcome}\` },
                },
              },
            });
            send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
          }
        } catch {}
      };
      rl.on('line', onReply);
      return;
    }

    if (promptText.includes('TEST_CANCEL_RACE_END_TURN')) {
      setTimeout(() => {
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      }, 60);
      return;
    }

    if (promptText.startsWith('/compact')) {
      if (promptText.includes('WITH_NATIVE_COMPACT')) {
        send({
          jsonrpc: '2.0',
          method: '_x.ai/session_notification',
          params: {
            sessionId: activeSessionId,
            update: { sessionUpdate: 'auto_compact_completed', tokens_after: 500 },
          },
        });
      }
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TEST_MCP_APPROVAL')) {
      // Request permission for an MCPTool disguised as use_tool
      const reqId = 9001;
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: activeSessionId,
          toolCall: {
            toolCallId: 'tc-mcp-1',
            title: 'crossnode__files_read',
            kind: 'other',
            rawInput: {
              variant: 'MCPTool',
              tool_name: 'crossnode__files_read',
              arguments: { paths: ['README.md'] },
            },
            _meta: { 'x.ai/tool': { name: 'use_tool' } },
          },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
      // Also request permission for a forbidden native shell tool
      const reqId2 = 9002;
      send({
        jsonrpc: '2.0',
        id: reqId2,
        method: 'session/request_permission',
        params: {
          sessionId: activeSessionId,
          toolCall: {
            toolCallId: 'tc-shell-1',
            title: 'Run shell command',
            kind: 'execute',
            rawInput: { command: 'rm -rf /' },
            _meta: { 'x.ai/tool': { name: 'shell' } },
          },
          options: [
            { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
      const responses = new Map();
      const onReply = (replyLine) => {
        try {
          const msg = JSON.parse(replyLine.trim());
          if (msg.id === reqId || msg.id === reqId2) {
            responses.set(msg.id, msg.result?.outcome?.optionId ?? msg.result?.outcome?.outcome);
            if (responses.size === 2) {
              rl.off('line', onReply);
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: activeSessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: {
                      type: 'text',
                      text: \`mcp=\${responses.get(reqId)},shell=\${responses.get(reqId2)}\`,
                    },
                  },
                },
              });
              send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
            }
          }
        } catch {}
      };
      rl.on('line', onReply);
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: \`echo:\${promptText}\` },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: {
        stopReason: 'end_turn',
        _meta: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
      },
    });
    return;
  }

  send({ jsonrpc: '2.0', id, result: {} });
});
`;

async function withFakeGrokScript<T>(fn: (scriptPath: string, tempDir: string) => Promise<T>): Promise<T> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-grok-rt-test-'));
  const scriptPath = path.join(tempDir, 'fake-grok-acp.mjs');
  await fs.writeFile(scriptPath, FAKE_ACP_SCRIPT, 'utf8');
  try {
    return await fn(scriptPath, tempDir);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }
}

for (const allowCustom of [true, false]) test('Grok grouped choices and custom model capability agree across startup and live changes: ' + allowCustom, async () => {
  await withFakeGrokScript(async (scriptPath, cwd) => {
    const base = {
      executable: process.execPath, cwd,
      executableArgs: [scriptPath, '--fixture-groups', ...(allowCustom ? ['--fixture-custom'] : [])],
      nativeConfig: { kind: 'grok' as const, grok_home: path.join(cwd, 'grok-home') },
    };
    const custom = 'org/custom-1';
    if (!allowCustom) await assert.rejects(createGrokRuntime({ ...base, model: custom }), { code: 'MODEL_UNAVAILABLE' });
    const runtime = await createGrokRuntime({ ...base, model: allowCustom ? custom : 'composer-2.5', reasoningEffort: 'high' });
    try {
      const signal = new AbortController().signal;
      const current = () => (runtime.nativeSession.configOptions as Array<{ currentValue: string }>).map(row => row.currentValue);
      assert.deepEqual(current(), [allowCustom ? custom : 'composer-2.5', 'high']);
      assert.equal(await runtime.configureTurn({ model: 'grok-4.7', reasoningEffort: 'medium' }, signal), true);
      assert.equal(await runtime.configureTurn({ model: custom }, signal), allowCustom);
      assert.deepEqual(current(), [allowCustom ? custom : 'grok-4.7', 'medium']);
      assert.equal(await runtime.configureTurn({ reasoningEffort: 'family' }, signal), false);
      assert.equal(await runtime.configureTurn({ model: 'invalid model' }, signal), false);
      if (allowCustom) {
        await assert.rejects(runtime.configureTurn({ model: 'custom-denied' }, signal), { code: -32602 });
        assert.deepEqual(current(), [custom, 'medium']);
      }
      assert.equal(runtime.sessionId, 'grok-sess-live-1');
    } finally {
      await runtime.close();
    }
  });
});

test('Grok custom model capability does not invent a missing model selector', async () => {
  await withFakeGrokScript(async (scriptPath, cwd) => {
    const runtime = await createGrokRuntime({
      executable: process.execPath, cwd, executableArgs: [scriptPath, '--fixture-no-selector', '--fixture-custom'],
      nativeConfig: { kind: 'grok', grok_home: path.join(cwd, 'grok-home') },
    });
    try {
      assert.equal(await runtime.configureTurn({ model: 'custom' }, new AbortController().signal), false);
    } finally {
      await runtime.close();
    }
  });
});

test('Grok runtime executes ACP handshake, plain-string config switching, env isolation, and MCPTool permission gating', async () => {
  await withFakeGrokScript(async (scriptPath, tempDir) => {
    const events: Array<Record<string, unknown>> = [];
    const approvedTools: string[] = [];

    const runtime = await createGrokRuntime({
      executable: process.execPath,
      executableArgs: [scriptPath],
      cwd: tempDir,
      model: 'composer-2.5',
      reasoningEffort: 'high',
      mcpServers: [{ name: 'crossnode', command: process.execPath, args: [], env: [] }],
      nativeConfig: { kind: 'grok', grok_home: path.join(tempDir, 'grok-home') },
      nativeControls: { provider: 'grok', permission_mode: 'crossnode_read_only' },
      emit: (ev) => events.push(ev),
    });

    try {
      assert.equal(runtime.alive, true);
      assert.equal(runtime.sessionId, 'grok-sess-live-1');

      // Verify external config isolation flags reached the child process
      const envIso = (runtime.nativeSession as Record<string, any>).envIsolation;
      assert.equal(envIso?.claudeMcps, 'false');
      assert.equal(envIso?.cursorMcps, 'false');
      assert.equal(envIso?.claudeHooks, 'false');
      assert.equal(envIso?.claudeSkills, 'false');

      // Turn 1: in crossnode_read_only, Crossnode bridge MCPTool is allowed for RuntimeBridgeGate
      // while native shell is denied unconditionally without invoking nativeApproval.
      const turn1Events: Array<Record<string, unknown>> = [];
      const order: string[] = [];
      const res1 = await runtime.prompt({
        prompt: 'TEST_MCP_APPROVAL',
        onSubmissionStarted: () => { order.push('submitted'); },
        nativeControls: { provider: 'grok', permission_mode: 'crossnode_read_only' },
        nativeApproval: async (req) => {
          approvedTools.push(req.tool_name);
          return { behavior: 'allow' };
        },
        signal: new AbortController().signal,
        emit: (ev) => {
          if (ev.method === 'crossnode/grok' && (ev.params as any)?.event === 'turn_started') order.push('turn_started');
          turn1Events.push(ev);
        },
      });

      assert.deepEqual(order,['submitted','turn_started']);
      assert.equal(res1.status, 'completed');
      assert.equal(res1.reusable, true);
      assert.deepEqual(approvedTools, []);

      const textChunk = turn1Events.find(
        (e) =>
          e.method === 'session/update' &&
          (e.params as any)?.update?.sessionUpdate === 'agent_message_chunk',
      );
      assert.equal((textChunk?.params as any)?.update?.content?.text, 'mcp=allow_once,shell=reject_once');

      // Live model/effort reconfiguration must use plain strings
      const switched = await runtime.configureTurn(
        { model: 'grok-4.7', reasoningEffort: 'medium' },
        new AbortController().signal,
      );
      assert.equal(switched, true);

      // Turn 2: ensure session_started is emitted on reused resident runtime
      const turn2Events: Array<Record<string, unknown>> = [];
      const res2 = await runtime.prompt({
        prompt: 'TURN_TWO',
        signal: new AbortController().signal,
        emit: (ev) => turn2Events.push(ev),
      });
      assert.equal(res2.status, 'completed');
      assert.ok(
        turn2Events.some(
          (e) => e.method === 'crossnode/grok' && (e.params as any)?.event === 'session_started',
        ),
        'reused resident runtime must emit session_started for turn 2 projection',
      );
    } finally {
      await runtime.close();
    }
  });
});

test('Grok ordinary history prefers resume while forks still load the child', async ()=>{
  await withFakeGrokScript(async(scriptPath,tempDir)=>{
    const agent=await createGrokRuntime({executable:process.execPath,executableArgs:[scriptPath],cwd:tempDir,
      nativeConfig:{kind:'grok',grok_home:path.join(tempDir,'grok-home')},resume:'grok-history'});
    try {
      assert.equal(agent.sessionId,'grok-history');
      assert.equal((agent.nativeSession as any).fastResume,true);
    } finally {await agent.close()}
  });
});

test('Grok runtime enforces head-only fork boundary and suppresses replay chunks on session/load', async () => {
  await withFakeGrokScript(async (scriptPath, tempDir) => {
    // Mid-session fork (boundary undefined) must be rejected
    await assert.rejects(
      () =>
        createGrokRuntime({
          executable: process.execPath,
          executableArgs: [scriptPath],
          cwd: tempDir,
          nativeConfig: { kind: 'grok', grok_home: path.join(tempDir, 'grok-home') },
          fork: { source_native_session_id: 'grok-sess-live-1' },
        }),
      (error: any) => error?.code === 'NATIVE_FORK_UNSUPPORTED',
    );

    // Head-only fork (boundary: 'after') succeeds via _x.ai/session/fork + session/load with distinct source_cwd
    const bootEvents: Array<Record<string, unknown>> = [];
    const sourceDir = path.join(tempDir, 'source-workspace');
    const forked = await createGrokRuntime({
      executable: process.execPath,
      executableArgs: [scriptPath],
      cwd: tempDir,
      nativeConfig: { kind: 'grok', grok_home: path.join(tempDir, 'grok-home') },
      fork: { source_native_session_id: 'grok-sess-live-1', source_cwd: sourceDir, boundary: 'after' },
      emit: (ev) => bootEvents.push(ev),
    });

    try {
      assert.equal(forked.sessionId, 'grok-sess-forked-2');
      // Verify replay chunk actually arrived AND was tagged crossnode.replay = true (non-vacuous)
      const replayed = bootEvents.filter(
        (e) =>
          e.method === 'session/update' &&
          (e.params as any)?.update?.content?.text === 'REPLAYED_OLD_TEXT',
      );
      assert.equal(replayed.length, 1);
      assert.equal((replayed[0].crossnode as any)?.replay, true);
    } finally {
      await forked.close();
    }
  });
});

test('Grok runtime enforces strict allow_once, truthful cancel-vs-end_turn race, and verified /compact completion', async () => {
  await withFakeGrokScript(async (scriptPath, tempDir) => {
    const runtime = await createGrokRuntime({
      executable: process.execPath,
      executableArgs: [scriptPath],
      cwd: tempDir,
      mcpServers: [{ name: 'crossnode', command: process.execPath, args: [], env: [] }],
      nativeConfig: { kind: 'grok', grok_home: path.join(tempDir, 'grok-home') },
      nativeControls: { provider: 'grok', permission_mode: 'auto' },
    });

    try {
      // P0 #2: when only allow_always is offered, fail closed with cancelled instead of picking offered[0]
      const ev1: Array<Record<string, unknown>> = [];
      const res1 = await runtime.prompt({
        prompt: 'TEST_ALLOW_ALWAYS_ONLY',
        signal: new AbortController().signal,
        emit: (e) => ev1.push(e),
      });
      assert.equal(res1.status, 'completed');
      const chunk1 = ev1.find(
        (e) =>
          e.method === 'session/update' &&
          (e.params as any)?.update?.sessionUpdate === 'agent_message_chunk',
      );
      assert.equal((chunk1?.params as any)?.update?.content?.text, 'outcome=cancelled');

      // P1 #3: cancel racing with native end_turn must NOT forge cancelled or interrupt_receipt
      const promptPromise = runtime.prompt({
        prompt: 'TEST_CANCEL_RACE_END_TURN',
        signal: new AbortController().signal,
        emit: () => {},
      });
      await new Promise((r) => setTimeout(r, 15));
      const [promptRes, interruptRes] = await Promise.all([
        promptPromise,
        runtime.interruptCurrent(),
      ]);
      assert.equal(promptRes.status, 'completed');
      assert.equal(promptRes.interrupt_receipt, undefined);
      assert.equal(interruptRes.status, 'idle');

      // P1 #5: /compact without auto_compact_completed is unconfirmed; with auto_compact_completed is completed
      const compactOk = await runtime.control({
        action: 'compact',
        instructions: 'WITH_NATIVE_COMPACT',
        signal: new AbortController().signal,
        emit: () => {},
      });
      assert.equal(compactOk.status, 'completed');

      const compactUnconfirmed = await runtime.control({
        action: 'compact',
        instructions: 'MISSING_NATIVE_EVENT',
        signal: new AbortController().signal,
        emit: () => {},
      });
      assert.equal(compactUnconfirmed.status, 'unconfirmed');
      assert.equal(compactUnconfirmed.reusable, false);
    } finally {
      await runtime.close();
    }
  });
});

test('Grok runtime aborts startup handshake promptly on signal and formats raw JSON-RPC errors cleanly', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-grok-abort-'));
  const hangScriptPath = path.join(tempDir, 'hang-acp.mjs');
  const errScriptPath = path.join(tempDir, 'err-acp.mjs');
  try {
    // 1. Hung initialize handshake aborts promptly via options.signal
    await fs.writeFile(
      hangScriptPath,
      "import readline from 'node:readline';\nconst rl = readline.createInterface({ input: process.stdin });\nrl.on('line', () => {});\n",
      'utf8',
    );
    const ac = new AbortController();
    const startedAt = Date.now();
    const timer = setTimeout(() => ac.abort(new Error('USER_ABORTED_STARTUP')), 60);
    try {
      await assert.rejects(
        () =>
          createGrokRuntime({
            executable: process.execPath,
            executableArgs: [hangScriptPath],
            cwd: tempDir,
            signal: ac.signal,
            requestTimeoutMs: 30_000,
            nativeConfig: { kind: 'grok', grok_home: path.join(tempDir, 'grok-home') },
          }),
        /USER_ABORTED_STARTUP|aborted|CANCELLED/i,
      );
      assert.ok(Date.now() - startedAt < 5000, 'startup abort must not wait for 30s request timeout');
    } finally {
      clearTimeout(timer);
    }

    // 2. Unmatched plain JSON-RPC error object formats cleanly (never "[object Object]") + thinking_effort works
    await fs.writeFile(
      errScriptPath,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let effort = 'medium';
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame;
  try { frame = JSON.parse(trimmed); } catch { return; }
  const { id, method, params } = frame;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } });
  } else if (method === 'authenticate') {
    send({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: 'grok-err-1',
        configOptions: [
          { id: 'thinking_effort', currentValue: effort, options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
        ],
      },
    });
  } else if (method === 'session/set_config_option') {
    if (params.configId === 'thinking_effort') effort = params.value;
    send({ jsonrpc: '2.0', id, result: { configOptions: [{ id: 'thinking_effort', currentValue: effort, options: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }] } });
  } else if (method === 'session/prompt') {
    send({ jsonrpc: '2.0', id, error: { code: -32099, message: 'Backend shard overloaded' } });
  }
});
`,
      'utf8',
    );
    const events: Array<Record<string, unknown>> = [];
    const runtime = await createGrokRuntime({
      executable: process.execPath,
      executableArgs: [errScriptPath],
      cwd: tempDir,
      reasoningEffort: 'high',
      nativeConfig: { kind: 'grok', grok_home: path.join(tempDir, 'grok-home') },
      emit: (e) => events.push(e),
    });
    try {
      const switched = await runtime.configureTurn(
        { reasoningEffort: 'medium' },
        new AbortController().signal,
      );
      assert.equal(switched, true);

      await assert.rejects(() =>
        runtime.prompt({
          prompt: 'trigger raw rpc error',
          signal: new AbortController().signal,
          emit: (e) => events.push(e),
        }),
      );
      const finished = events.find(
        (e) =>
          e.method === 'crossnode/grok' &&
          (e.params as Record<string, unknown>)?.event === 'turn_finished',
      );
      const errMsg = ((finished?.params as Record<string, unknown>)?.error as Record<string, unknown>)?.message;
      assert.equal(typeof errMsg, 'string');
      assert.ok(!(errMsg as string).includes('[object Object]'));
      assert.match(errMsg as string, /Backend shard overloaded/);
    } finally {
      await runtime.close();
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});
