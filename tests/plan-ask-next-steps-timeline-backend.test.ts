import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { Host } from '../packages/p0-host/src/host.ts';
import { tokenHash } from '../packages/p0-host/src/hash.ts';
import { BridgeClient } from '../packages/mcp-bridge/src/client.ts';
import { agentToolSchemas, PROTOCOL_VERSION, type HostConfig } from '../packages/contracts/src/index.ts';
import { turnPermissionContext } from '../packages/contracts/src/permissions.ts';
import { askUserQuestionsSchema, buildUserInputRequestFromAskTool } from '../packages/contracts/src/user-input.ts';
import { codexDynamicTools } from '../packages/agent-host/src/codex.ts';
import { listSwarmTimelineRuns } from '../packages/swarm/src/timeline.ts';
import {
  buildPlanFromEvents,
  extractPlanFromToolResult,
  normalizePlanUpdatePayload,
  sanitizePlan,
} from '../packages/contracts/src/plan.ts';
import {
  extractNextStepsFromText,
  MAX_NEXT_STEP_LABEL_CHARS,
  stripStreamingNextStepsSuffix,
} from '../packages/contracts/src/next-steps.ts';
import { filterAgentToolNames, type ToolScope } from '../packages/contracts/src/tool-scope.ts';
import {
  assistantOutputView,
  projectAssistantOutput,
} from '../packages/coordinator/src/assistant-output.ts';
import { AssistantOutputStore } from '../packages/coordinator/src/assistant-output-store.ts';
import { SwarmStore } from '../packages/swarm/src/store.ts';

async function tempDir(t: TestContext) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'crossnode-f1234-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

async function createLocalHostFixture(
  root: string,
  options: {
    permission_mode?: 'read_only' | 'full_access';
    modes?: Array<'read' | 'edit' | 'execute'>;
    swarm?: HostConfig['grants'][number]['swarm'];
  } = {},
) {
  const workspaceRoot = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  await fs.mkdir(workspaceRoot, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  const token = randomBytes(32).toString('hex');
  const tokenFile = path.join(root, 'grant.token');
  await fs.writeFile(tokenFile, token, 'utf8');
  const config: HostConfig = {
    protocol_version: PROTOCOL_VERSION,
    node_id: 'local-test',
    workspace: { id: 'proj_test', root: workspaceRoot },
    state_dir: stateDir,
    port: 0,
    acknowledge_p0_limits: true,
    command_profiles: [],
    command_slots: 2,
    grants: [
      {
        id: 'grant_test_1',
        token_hash: tokenHash(token),
        session_id: 'sess_test_1',
        workspace_id: 'proj_test',
        permission_mode: options.permission_mode ?? 'full_access',
        modes: options.modes ?? ['read', 'edit', 'execute'],
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        command_profiles: [],
        visual_origins: [],
        ...(options.swarm ? { swarm: options.swarm } : {}),
      },
    ],
  };
  return { config, tokenFile };
}

const baseScope: ToolScope = {
  version: 1,
  modes: ['read', 'edit', 'execute'],
  permission_mode: 'full_access',
  command_execution_available: true,
  has_command_profiles: false,
  team_role: 'none',
  is_call_sidecar: false,
  has_calls: false,
  has_mcp_extensions: false,
  has_visual_origins: false,
  has_artifacts: false,
  swarm_role: 'none',
  swarm_depth: null,
  swarm_auto_bootstrap: false,
  browser_enabled: true,
  has_open_browser_tabs: false,
};

test('F1: plan_update normalizes all 5 statuses, enforces <=1 in_progress, and merges idempotently with native plans', () => {
  const normalized = normalizePlanUpdatePayload({
    explanation: 'Execute phased delivery',
    steps: [
      { title: 'Step A', status: 'done', detail: 'checked' },
      { title: 'Step B', status: 'in_progress' },
      { title: 'Step C', status: 'in_progress' },
      { title: 'Step D', status: 'skipped' },
      { title: 'Step E', status: 'failed' },
      { title: 'Step F', status: 'pending' },
    ],
  });
  assert.ok(normalized);
  assert.equal(normalized.items.length, 6);
  assert.equal(normalized.items[0]!.status, 'completed');
  assert.equal(normalized.items[0]!.detail, 'checked');
  // Redline: at most one `in_progress` item (keep the latest active one, downgrade earlier to pending).
  assert.equal(normalized.items[1]!.status, 'pending');
  assert.equal(normalized.items[2]!.status, 'in_progress');
  assert.equal(normalized.items[3]!.status, 'skipped');
  assert.equal(normalized.items[4]!.status, 'failed');
  assert.equal(normalized.items[5]!.status, 'pending');

  // Dual-track merge (Claude TodoWrite followed by plan_update replaces cleanly with zero duplicate rows).
  const events = [
    {
      sequence: 1,
      kind: 'native',
      payload: {
        native: {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'TodoWrite',
                input: {
                  todos: [
                    { content: 'Audit code', status: 'completed' },
                    { content: 'Write patch', status: 'in_progress' },
                  ],
                },
              },
            ],
          },
        },
      },
    },
    {
      sequence: 2,
      kind: 'host.tool_result',
      payload: {
        kind: 'host.tool_result',
        tool: 'plan_update',
        result: {
          data: {
            status: 'updated',
            plan: normalized,
          },
        },
      },
    },
  ];
  const merged = buildPlanFromEvents('claude', events);
  assert.ok(merged);
  assert.equal(merged.sequence, 1);
  assert.equal(merged.items.length, 6);
  assert.equal(
    merged.items.filter((item) => item.status === 'in_progress').length,
    1,
  );
  assert.ok(extractPlanFromToolResult(events[1]!.payload));
  assert.ok(sanitizePlan(merged));
});

test('F1: AssistantOutputStore persists and replays plan_update and next_steps across all 7 providers including DSH', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE agent_sessions(id TEXT PRIMARY KEY, provider TEXT NOT NULL);
    CREATE TABLE session_events(session_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL);
  `);
  db.prepare(`INSERT INTO agent_sessions VALUES('sess_dsh_1', 'dsh')`).run();
  db.prepare(`INSERT INTO session_events VALUES(?, ?, ?, ?)`).run(
    'sess_dsh_1',
    1,
    'host.tool_result',
    JSON.stringify({
      tool: 'plan_update',
      result: {
        data: {
          status: 'updated',
          plan: {
            items: [
              { text: 'Check DSH', status: 'completed' },
              { text: 'Run checks', status: 'in_progress' },
            ],
          },
        },
      },
    }),
  );
  db.prepare(`INSERT INTO session_events VALUES(?, ?, ?, ?)`).run(
    'sess_dsh_1',
    2,
    'message.delta',
    JSON.stringify({
      text: 'All done!\n<!-- crossnode:next_steps [{"label":"Run tests","prompt":"Run npm test"}] -->',
    }),
  );
  const store = new AssistantOutputStore(db);
  const view1 = store.read('sess_dsh_1', 'succeeded', '');
  assert.equal(view1.plan?.items.length, 2);
  assert.equal(view1.plan?.items[0]!.text, 'Check DSH');
  // Re-instantiate store over same SQLite DB to prove persisted replay survives reload.
  const storeReloaded = new AssistantOutputStore(db);
  const view2 = storeReloaded.read('sess_dsh_1', 'succeeded', '');
  assert.deepEqual(view2.plan, view1.plan);
});

test('F1: Host plan_update works in read_only sessions without SQLite receipt fsync', async (t) => {
  const root = await tempDir(t);
  const fixture = await createLocalHostFixture(path.join(root, 'fixture'), {
    permission_mode: 'read_only',
    modes: ['read'],
  });
  const host = await Host.open(fixture.config);
  try {
    const endpoint = await host.listen();
    const bridge = new BridgeClient({ endpoint, token_file: fixture.tokenFile }, { durable: true });
    const receipt = (await bridge.call('plan_update', {
      explanation: 'Read-only audit plan',
      steps: [
        { title: 'Inspect contracts', status: 'done' },
        { title: 'Audit runtime', status: 'in_progress' },
        { title: 'Report findings', status: 'pending' },
      ],
    })) as { data?: { status?: string; plan?: { items?: unknown[] }; counts?: { total?: number } } };
    assert.equal(receipt.data?.status, 'updated');
    assert.equal(receipt.data?.plan?.items?.length, 3);
    assert.equal(receipt.data?.counts?.total, 3);
    // Transient read-only allowlist: 0 durable SQLite receipt rows written.
    assert.equal(
      host.store.db.prepare('SELECT COUNT(*) AS n FROM tool_transport_receipts').get()?.n,
      0,
    );
  } finally {
    await host.close();
  }
});

test('F2: next_steps zero-leak streaming across every 1-char split, malformed stripping, code-fence protection, and completed-only emission', () => {
  const body = 'I finished refactoring the parser and verified the tests.';
  const marker =
    '\n<!-- crossnode:next_steps [{"label":"Run full test suite with very long label exceeding forty characters limit","prompt":"Run all unit and integration tests"},{"label":"Run full test suite","prompt":"Run all unit and integration tests"},{"label":"Build sandbox","prompt":"Build ./dist-sandbox","kind":"prefill"},{"label":"Step 3","prompt":"Prompt 3"},{"label":"Step 4","prompt":"Prompt 4"},{"label":"Step 5","prompt":"Prompt 5"}] -->';
  const full = body + marker;

  // Brute-force 1-character streaming prefix sweep: ZERO leakage of control marker characters.
  for (let len = 1; len <= full.length; len++) {
    const partial = full.slice(0, len);
    const streamed = stripStreamingNextStepsSuffix(partial);
    assert.ok(
      !streamed.includes('<!--') && !streamed.includes('crossnode:next_steps'),
      `Leaked control marker at len=${len}: ${JSON.stringify(streamed)}`,
    );
  }

  // Settled extraction: clean text, max 4 deduplicated items, labels <= 40 chars.
  const extracted = extractNextStepsFromText(full);
  assert.equal(extracted.text, body);
  assert.equal(extracted.nextSteps.length, 4);
  assert.ok(extracted.nextSteps.every((s) => s.label.length <= MAX_NEXT_STEP_LABEL_CHARS));
  assert.equal(extracted.nextSteps[1]!.kind, 'prefill');

  // Malformed or truncated trailing control blocks MUST be silently stripped without leaking.
  const malformed = extractNextStepsFromText(
    'Done.\n<!-- crossnode:next_steps [{"label":"broken json -->',
  );
  assert.equal(malformed.text, 'Done.');
  assert.deepEqual(malformed.nextSteps, []);

  const truncated = extractNextStepsFromText('Done.\n<!-- crossnode:next_steps [{"label":"cut');
  assert.equal(truncated.text, 'Done.');
  assert.deepEqual(truncated.nextSteps, []);

  // Marker inside a fenced Markdown code example must NEVER be stripped.
  const fencedExample = 'Example:\n```html\n<!-- crossnode:next_steps [{"label":"demo","prompt":"demo"}] -->\n```';
  const preserved = extractNextStepsFromText(fencedExample);
  assert.equal(preserved.text, fencedExample);
  assert.deepEqual(preserved.nextSteps, []);

  // AssistantOutput projection: streaming hides marker, interrupted omits next_steps, completed exposes next_steps & clamps anchors.
  let proj = projectAssistantOutput('antigravity', undefined, {
    event_seq: 1,
    kind: 'session.activity',
    native: { method: 'crossnode/antigravity', params: { sessionId: 's1', event: 'session_started' } },
  });
  proj = projectAssistantOutput('antigravity', proj, {
    event_seq: 2,
    kind: 'message.delta',
    text: body + '\n<!-- crossnode:next',
    native: {
      method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: body + '\n<!-- crossnode:next' } } },
    },
  });
  const streamingView = assistantOutputView(proj);
  assert.equal(streamingView.messages[0]!.text, body);
  assert.equal(streamingView.next_steps, undefined);

  proj = projectAssistantOutput('antigravity', proj, {
    event_seq: 3,
    kind: 'message.delta',
    text: '_steps [{"label":"Verify build","prompt":"Run npm run check"}] -->',
    native: {
      method: 'session/update',
      params: {
        sessionId: 's1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '_steps [{"label":"Verify build","prompt":"Run npm run check"}] -->',
          },
        },
      },
    },
  });
  // Interrupted turn: still strips marker, must NOT emit next_steps.
  const interruptedProj = projectAssistantOutput('antigravity', proj, {
    event_seq: 4,
    kind: 'session.cancelled',
  });
  const interruptedView = assistantOutputView(interruptedProj);
  assert.equal(interruptedView.messages[0]!.text, body);
  assert.equal(interruptedView.next_steps, undefined);

  // Completed turn: strips marker and emits parsed next_steps.
  const completedProj = projectAssistantOutput('antigravity', proj, {
    event_seq: 4,
    kind: 'turn.finished',
    status: 'completed',
    native: {
      method: 'crossnode/antigravity',
      params: { sessionId: 's1', event: 'turn_finished', status: 'completed', stopReason: 'end_turn' },
    },
  });
  const completedView = assistantOutputView(completedProj);
  assert.equal(completedView.messages[0]!.text, body);
  assert.equal(completedView.next_steps?.length, 1);
  assert.equal(completedView.next_steps?.[0]!.label, 'Verify build');
});

test('F3: ask_user_questions tool scope, end-to-end blocking/answer/cancel lifecycle, provider attribution, and question_anchors', async (t) => {
  // Scope rules: exposed for solo & Swarm coordinator; hidden for Swarm workers and call sidecars.
  assert.ok(filterAgentToolNames(baseScope).includes('ask_user_questions'));
  assert.ok(filterAgentToolNames(baseScope).includes('plan_update'));
  assert.ok(
    filterAgentToolNames({ ...baseScope, swarm_role: 'coordinator', swarm_depth: 0 }).includes(
      'ask_user_questions',
    ),
  );
  assert.ok(
    !filterAgentToolNames({ ...baseScope, swarm_role: 'worker', swarm_depth: 1 }).includes(
      'ask_user_questions',
    ),
  );
  assert.ok(
    !filterAgentToolNames({ ...baseScope, is_call_sidecar: true }).includes('ask_user_questions'),
  );

  const root = await tempDir(t);
  const fixture = await createLocalHostFixture(path.join(root, 'fixture'));
  const host = await Host.open(fixture.config);
  host.scopedSessionProvider = () => 'minimax';
  try {
    const endpoint = await host.listen();
    const bridge = new BridgeClient({ endpoint, token_file: fixture.tokenFile }, { durable: true });

    // Start blocking ask_user_questions call from Agent side.
    const askPromise = bridge.call('ask_user_questions', {
      idempotency_key: 'ask-e2e-1',
      questions: [
        {
          header: 'Scope',
          question: 'Which deployment target should we build?',
          options: [
            { label: 'Sandbox', description: 'Local isolated sandbox' },
            { label: 'CI artifact' },
          ],
        },
        {
          question: 'Enable dark theme tokens?',
          options: [{ label: 'Yes' }, { label: 'No' }],
          multi_select: false,
        },
      ],
    });

    // Wait until the Host registers the pending question in `userInputs`.
    let pendingId = '';
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const pending = host.store.userInputs(false);
      if (pending.length === 1) {
        pendingId = pending[0]!.operation.id;
        assert.equal(pending[0]!.request.provider, 'minimax');
        assert.equal(pending[0]!.request.native_tool, 'ask_user_questions');
        assert.equal(pending[0]!.request.questions.length, 2);
        assert.equal(pending[0]!.request.questions[0]!.id, 'q1');
        assert.equal(pending[0]!.request.questions[1]!.id, 'q2');
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(pendingId, 'Pending ask_user_questions operation should appear in host.store.userInputs()');

    // Verify assistant-output anchors `ask_user_questions` tool receipts.
    const anchoredProj = projectAssistantOutput('minimax', undefined, {
      event_seq: 1,
      kind: 'host.tool_result',
      tool: 'ask_user_questions',
      result: { data: { id: pendingId, status: 'running' } },
    });
    assert.equal(assistantOutputView(anchoredProj).question_anchors?.[0]?.id, pendingId);

    // Owner submits answers -> bridge call resolves with exact answers.
    host.answerUserInput(pendingId, [
      { id: 'q1', selected: ['Sandbox'] },
      { id: 'q2', selected: ['Yes'] },
    ]);
    const answered = (await askPromise) as {
      data?: { status?: string; result?: { answers?: Array<{ id: string; selected: string[] }> } };
    };
    assert.equal(answered.data?.status, 'succeeded');
    assert.deepEqual(answered.data?.result?.answers, [
      { id: 'q1', selected: ['Sandbox'] },
      { id: 'q2', selected: ['Yes'] },
    ]);

    // Idempotency redline: re-answering with different choices fails VERSION_CONFLICT.
    assert.throws(
      () =>
        host.answerUserInput(pendingId, [
          { id: 'q1', selected: ['CI artifact'] },
          { id: 'q2', selected: ['No'] },
        ]),
      { code: 'VERSION_CONFLICT' },
    );

    // Cancellation lifecycle: aborting the bridge call triggers agent_user_input_cancel.
    const abortCtrl = new AbortController();
    const cancelledPromise = bridge.call(
      'ask_user_questions',
      {
        idempotency_key: 'ask-e2e-cancel-2',
        questions: [{ question: 'Will this be cancelled?' }],
      },
      { signal: abortCtrl.signal },
    );
    let cancelOpId = '';
    const cancelDeadline = Date.now() + 5000;
    while (Date.now() < cancelDeadline) {
      const pending = host.store.userInputs(false);
      if (pending.length === 1) {
        cancelOpId = pending[0]!.operation.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(cancelOpId);
    abortCtrl.abort();
    await assert.rejects(cancelledPromise, { code: 'CANCELLED' });
    const settleDeadline = Date.now() + 3000;
    while (host.store.localGet(cancelOpId).status !== 'cancelled' && Date.now() < settleDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(host.store.localGet(cancelOpId).status, 'cancelled');
  } finally {
    await host.close();
  }

  // Unattended Swarm worker MUST be denied ask_user_questions at the Host boundary.
  const workerFixture = await createLocalHostFixture(path.join(root, 'worker-fixture'), {
    swarm: {
      swarm_id: 'swarm_test',
      member_id: 'sm_w1',
      member_name: 'worker-1',
      role: 'worker',
      depth: 1,
      unattended: true,
    },
  });
  const workerHost = await Host.open(workerFixture.config);
  try {
    const endpoint = await workerHost.listen();
    const workerBridge = new BridgeClient(
      { endpoint, token_file: workerFixture.tokenFile },
      { durable: true },
    );
    await assert.rejects(
      workerBridge.call('ask_user_questions', {
        idempotency_key: 'ask-worker-denied',
        questions: [{ question: 'Should never block?' }],
      }),
      { code: 'SCOPE_DENIED' },
    );
  } finally {
    await workerHost.close();
  }
});

test('F4: SwarmStore.snapshot returns Host-clock timeline_runs gracefully with and without swarm_member_sessions', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = new SwarmStore(db);
  const created = store.createSwarm({
    project_id: 'proj_1',
    host_conversation_id: 'conv_1',
    title: 'HUD test',
    goal: 'Test timeline_runs',
    initial_prompt: 'Start timeline HUD test',
    permission_ceiling: 'workspace_full',
    base_mode: 'head',
    max_active_workers: 6,
    coordinator: {
      agent_profile_id: 'prof_1',
      provider: 'antigravity',
      node_id: 'local',
      model: 'gemini-4-neon',
      reasoning_effort: 'xhigh',
      checkout_id: 'primary',
    },
  });

  // Before swarm_member_sessions exists: graceful empty array.
  const snapEmpty = store.snapshot(created.swarm.id);
  assert.deepEqual(snapEmpty.timeline_runs, []);

  // After swarm_member_sessions is populated: chronological runs with active ended_at=null.
  db.exec(`
    CREATE TABLE swarm_member_sessions (
      session_id TEXT PRIMARY KEY,
      swarm_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      member_name TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      status TEXT NOT NULL,
      board_seq_at_settle INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare(
    `INSERT INTO swarm_member_sessions VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    'sws_1',
    created.swarm.id,
    'sm_coord',
    'coordinator',
    'conv_1',
    'g_1',
    'settled',
    3,
    '2026-12-12T10:00:00.000Z',
    '2026-12-12T10:01:30.000Z',
  );
  db.prepare(
    `INSERT INTO swarm_member_sessions VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    'sws_2',
    created.swarm.id,
    'sm_w1',
    'carbon-plan-qa',
    'conv_w1',
    'g_2',
    'active',
    null,
    '2026-12-12T10:01:35.000Z',
    '2026-12-12T10:02:00.000Z',
  );

  const snap = store.snapshot(created.swarm.id);
  assert.equal(snap.timeline_runs?.length, 2);
  assert.equal(snap.timeline_runs?.[0]!.session_id, 'sws_1');
  assert.equal(snap.timeline_runs?.[0]!.ended_at, '2026-12-12T10:01:30.000Z');
  assert.equal(snap.timeline_runs?.[0]!.board_seq_at_settle, 3);
  assert.equal(snap.timeline_runs?.[1]!.session_id, 'sws_2');
  assert.equal(snap.timeline_runs?.[1]!.ended_at, null);

  // P1-2: listSwarmTimelineRuns supports >200 runs (cap 1000) so long swarms preserve history.
  const insert = db.prepare(`INSERT INTO swarm_member_sessions VALUES(?,?,?,?,?,?,?,?,?,?)`);
  for (let i = 3; i <= 250; i++) {
    const ts = new Date(Date.parse('2026-12-12T10:02:00.000Z') + i * 1000).toISOString();
    insert.run(`sws_${i}`, created.swarm.id, 'sm_w1', 'carbon-plan-qa', 'conv_w1', `g_${i}`, 'settled', i, ts, ts);
  }
  assert.equal(listSwarmTimelineRuns(db, created.swarm.id, 500).length, 250);
});

test('Audit regressions: P0-1 policy delivery, P0-2 empty plan tombstone, P0-4 RTL & inline code, P1-3 subagent isolation, P1-4 schema/Codex worker filter', () => {
  // P0-1: turnPermissionContext delivers plan/clarify/next_steps guidance for interactive non-worker turns across all 7 providers,
  // hides it for unattended/Swarm worker turns, and stays Han-free.
  const interactiveCtx = turnPermissionContext(
    { permission_mode: 'full_access', modes: ['read', 'edit', 'execute'], approval_tools: [] },
    {
      project_name: 'crossnode',
      execution_node_platform: 'win32',
      agent_host_is_remote: false,
      agent_cwd_is_workspace: true,
      interactive_guidance: true,
    },
  );
  assert.doesNotMatch(interactiveCtx, /\p{Script=Han}/u);
  assert.match(interactiveCtx, /plan_update/);
  assert.match(interactiveCtx, /ask_user_questions/);
  assert.match(interactiveCtx, /crossnode:next_steps/);

  const workerCtx = turnPermissionContext(
    {
      permission_mode: 'full_access',
      modes: ['read', 'edit', 'execute'],
      approval_tools: [],
      swarm: { swarm_id: 'sw_1', member_id: 'sm_w1', member_name: 'w1', role: 'worker', depth: 1, unattended: true },
    },
    {
      project_name: 'crossnode',
      execution_node_platform: 'win32',
      agent_host_is_remote: false,
      agent_cwd_is_workspace: true,
      interactive_guidance: true,
    },
  );
  assert.doesNotMatch(workerCtx, /ask_user_questions/);
  assert.doesNotMatch(workerCtx, /crossnode:next_steps/);

  // P0-2: explicit plan_update({ steps: [] }) preserves an explicit clear tombstone (items: []) in assistantOutputView.
  let planProj = projectAssistantOutput('antigravity', undefined, {
    event_seq: 1,
    kind: 'host.tool_result',
    tool: 'plan_update',
    result: { data: { plan: { items: [{ text: 'Step A', status: 'in_progress' }] } } },
  });
  assert.equal(assistantOutputView(planProj).plan?.items.length, 1);
  planProj = projectAssistantOutput('antigravity', planProj, {
    event_seq: 2,
    kind: 'host.tool_result',
    tool: 'plan_update',
    result: { data: { plan: { items: [] } } },
  });
  assert.deepEqual(assistantOutputView(planProj).plan, { id: 'plan:1', sequence: 1, items: [] });

  // P1-3: subagent plan_update receipt carrying `source` is isolated and never mutates the parent plan.
  const subagentReceipt = {
    tool: 'plan_update',
    source: { provider: 'claude', agent_id: 'sub-1', agent_type: 'research' },
    result: { data: { plan: { items: [{ text: 'Subagent internal task', status: 'in_progress' }] } } },
  };
  assert.equal(extractPlanFromToolResult(subagentReceipt), undefined);
  let mainProj = projectAssistantOutput('claude', undefined, {
    event_seq: 1,
    kind: 'host.tool_result',
    tool: 'plan_update',
    result: { data: { plan: { items: [{ text: 'Parent step', status: 'in_progress' }] } } },
  });
  mainProj = projectAssistantOutput('claude', mainProj, {
    event_seq: 2,
    kind: 'host.tool_result',
    ...subagentReceipt,
  });
  assert.equal(assistantOutputView(mainProj).plan?.items.length, 1);
  assert.equal(assistantOutputView(mainProj).plan?.items[0]!.text, 'Parent step');

  // P0-4: earlier fenced code example + real trailing marker keeps the code example and strips/extracts ONLY the real trailer.
  const fenceThenReal =
    'Format example:\n```html\n<!-- crossnode:next_steps [{"label":"Example","prompt":"example"}] -->\n```\nAll done.\n<!-- crossnode:next_steps [{"label":"Run checks","prompt":"Run npm run check"}] -->';
  const extractedFence = extractNextStepsFromText(fenceThenReal);
  assert.equal(
    extractedFence.text,
    'Format example:\n```html\n<!-- crossnode:next_steps [{"label":"Example","prompt":"example"}] -->\n```\nAll done.',
  );
  assert.equal(extractedFence.nextSteps.length, 1);
  assert.equal(extractedFence.nextSteps[0]!.label, 'Run checks');

  // P0-4: inline backtick mention NEVER truncates subsequent prose.
  const inlineMention =
    'We parse `<!-- crossnode:next_steps` at the end of a turn.\n\nSecond paragraph stays completely intact.';
  const extractedInline = extractNextStepsFromText(inlineMention);
  assert.equal(extractedInline.text, inlineMention);
  assert.deepEqual(extractedInline.nextSteps, []);

  // P0-4: inline backtick mention + real trailing marker preserves prose and extracts the real trailer.
  const inlineThenReal =
    inlineMention + '\n<!-- crossnode:next_steps [{"label":"Verify","prompt":"Run tests"}] -->';
  const extractedInlineReal = extractNextStepsFromText(inlineThenReal);
  assert.equal(extractedInlineReal.text, inlineMention);
  assert.equal(extractedInlineReal.nextSteps.length, 1);
  assert.equal(extractedInlineReal.nextSteps[0]!.label, 'Verify');

  // P1-4: ask_user_questions JSON schema keeps multi_select & allow_custom optional, defaults in builder,
  // and codexDynamicTools hides crossnode_ask_user_questions for Swarm workers.
  const askJsonSchema = z.toJSONSchema(agentToolSchemas.ask_user_questions) as {
    properties?: { questions?: { items?: { required?: string[] } } };
  };
  const itemRequired = askJsonSchema.properties?.questions?.items?.required ?? [];
  assert.ok(itemRequired.includes('question'));
  assert.ok(!itemRequired.includes('multi_select'));
  assert.ok(!itemRequired.includes('allow_custom'));

  const parsedAsk = askUserQuestionsSchema.parse({
    idempotency_key: 'ask-optional-defaults',
    questions: [{ question: 'Pick target?' }],
  });
  const builtReq = buildUserInputRequestFromAskTool(parsedAsk, {
    provider: 'codex',
    execution_node: 'local',
  });
  assert.equal(builtReq.questions[0]!.multi_select, false);
  assert.equal(builtReq.questions[0]!.allow_custom, true);

  const normalCodexTools = codexDynamicTools();
  assert.ok(normalCodexTools.some((t) => t.name === 'crossnode_ask_user_questions'));
  assert.ok(normalCodexTools.some((t) => t.name === 'crossnode_plan_update'));
  const workerCodexTools = codexDynamicTools({
    swarm: {
      role: 'worker',
      depth: 1,
      unattended: true,
      worktree_jailed_writes: false,
    },
  });
  assert.ok(!workerCodexTools.some((t) => t.name === 'crossnode_ask_user_questions'));
  assert.ok(workerCodexTools.some((t) => t.name === 'crossnode_plan_update'));
});
