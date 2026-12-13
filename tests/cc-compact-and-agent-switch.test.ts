import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import { Files } from '../packages/p0-host/src/files.ts';
import { normalizeCodexEvent } from '../packages/agent-host/src/codex.ts';
import { sessionRequestSchema } from '../packages/coordinator/src/sessions.ts';
import { DatabaseSync } from 'node:sqlite';
import { claudeLaunchSpec } from '../packages/agent-host/src/claude.ts';
import { dispatchManagementProcedure } from '../packages/coordinator/src/backend-dispatch.ts';
import { Conversations } from '../packages/coordinator/src/conversations.ts';
import {
  buildCrossnodeHandoffXml,
  enrichPostCompactRecoveryFiles,
  buildPostCompactRecovery,
  formatCcCompactSummary,
  microcompactToolOutput,
  microcompactTranscriptTurns,
  normalizeSafeRelativeRecoveryPath,
  parseCcCompactSections,
  resolveEffectiveCompactMode,
} from '../packages/coordinator/src/cc-compact.ts';

function createConversationHarness(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const hostDb = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    hostDb.close();
  });

  db.exec(`
    CREATE TABLE agent_sessions(
      id TEXT PRIMARY KEY,
      key TEXT,
      status TEXT,
      grant_id TEXT,
      provider TEXT,
      updated_at TEXT,
      native_session_id TEXT,
      runtime_directory TEXT,
      request_json TEXT,
      result_json TEXT,
      agent_profile_json TEXT
    );
    CREATE TABLE session_events(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      kind TEXT,
      payload_json TEXT,
      created_at TEXT
    );
  `);

  hostDb.exec(`
    CREATE TABLE operations(
      id TEXT PRIMARY KEY,
      grant_id TEXT,
      tool TEXT,
      status TEXT,
      result_json TEXT,
      created_at TEXT,
      updated_at TEXT
    );
  `);

  const profiles = new Map<string, any>([
    [
      'prof_codex',
      {
        id: 'prof_codex',
        name: 'Codex Main',
        revision: 1,
        provider: 'codex',
        node_id: 'local',
        model: 'gpt-5.4',
        archived_at: null,
      },
    ],
    [
      'prof_claude',
      {
        id: 'prof_claude',
        name: 'Claude Opus',
        revision: 2,
        provider: 'claude',
        node_id: 'local',
        model: 'claude-opus-4-6',
        archived_at: null,
      },
    ],
    [
      'prof_agy',
      {
        id: 'prof_agy',
        name: 'Antigravity Carbon',
        revision: 1,
        provider: 'antigravity',
        node_id: 'node-mac',
        model: 'gemini-4-carbon',
        archived_at: null,
      },
    ],
    [
      'prof_dsh',
      {
        id: 'prof_dsh',
        name: 'DeepSeek R1',
        revision: 1,
        provider: 'dsh',
        node_id: 'local',
        model: 'deepseek-reasoner',
        archived_at: null,
      },
    ],
    [
      'prof_minimax',
      {
        id: 'prof_minimax',
        name: 'MiniMax M4',
        revision: 1,
        provider: 'minimax',
        node_id: 'local',
        model: 'MiniMax-M4',
        archived_at: null,
      },
    ],
    [
      'prof_archived',
      {
        id: 'prof_archived',
        name: 'Archived Agent',
        revision: 1,
        provider: 'claude',
        node_id: 'local',
        model: 'claude-sonnet-4-6',
        archived_at: '2026-12-01T00:00:00.000Z',
      },
    ],
  ]);

  const launches: any[] = [];
  const grants: any[] = [];
  const events: Array<{ kind: string; payload: any }> = [];
  let validateBarrier: (() => Promise<void>) | null = null;

  const sessions = {
    live: new Map<string, unknown>(),
    cancel: async (id:string) => { db.prepare("UPDATE agent_sessions SET status='cancelled' WHERE id=?").run(id); },
    get: (id: string) => {
      const row = db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(id);
      if (!row) throw new Error('NOT_FOUND');
      return {
        ...row,
        id: String(row.id),
        provider: String(row.provider),
        status: String(row.status),
        native_session_id: row.native_session_id ? String(row.native_session_id) : null,
        agent_profile: row.agent_profile_json
          ? JSON.parse(String(row.agent_profile_json))
          : null,
        result: JSON.parse(String(row.result_json ?? '{}')),
      };
    },
    conversationRuntimes: {
      closeConversation: async () => {},
    },
    recoveryEligibility: () => ({ available: false, reason: 'interruption_unclassified' }),
    forkEligibility: () => ({ allowed: true, reason: null, message: null }),
  };

  const host = {
    closed: false,
    maintenance: false,
    files: { root: 'X:/fixture' },
    checkouts: {
      list: () => [{ checkout_id: 'primary', code_root: 'X:/fixture' }],
    },
    config: {
      node_id: 'local',
      workspace: { id: 'proj_cc', root: 'X:/fixture' },
      grants,
      command_profiles: [],
    },
    store: { db: hostDb, hasBlockingOperationsForCompact: () => false },
  };

  let chat: Conversations;
  const ports = {
    assertProject: () => {},
    host: () => host,
    validate: async () => {
      if (validateBarrier) await validateBarrier();
    },
    issueGrant: async (input: any) => {
      const grant = { ...input, id: 'grant_' + input.session_id };
      grants.push(grant);
      return { id: grant.id };
    },
    abandonGrant: async () => {},
    event: (kind: string, payload: any) => {
      events.push({ kind, payload });
    },
    launch: (input: any) => {
      launches.push(input);
      const prof = profiles.get(input.agent_profile_id)!;
      const now = new Date().toISOString();
      const nativeId = 'native_' + input.id;
      db.prepare('INSERT INTO agent_sessions VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
        input.id,
        input.idempotency_key,
        'running',
        input.grant_id,
        prof.provider,
        now,
        nativeId,
        '/runtime/' + input.id,
        JSON.stringify(input),
        JSON.stringify({ model_started: true }),
        JSON.stringify({ profile_id: prof.id }),
      );
      return sessions.get(input.id);
    },
  };

  const profileStore = {
    get: (id: string) => profiles.get(id),
    matchesExecutionRevision: () => true,
    executionCompatibleRevisions: (p: any) => [p.revision],
  };

  chat = new Conversations(db, sessions as any, profileStore as any, ports as any);

  const settleTurn = (sessionId: string, assistantText: string, withNativeId = true) => {
    const now = new Date().toISOString();
    const row = db.prepare('SELECT provider FROM agent_sessions WHERE id=?').get(sessionId)!;
    if (!withNativeId) {
      db.prepare('UPDATE agent_sessions SET native_session_id=NULL WHERE id=?').run(sessionId);
    }
    // Clear any mid-turn streaming projection before setting final output text
    db.prepare("UPDATE conversation_turns SET assistant_text='', projection_json=NULL WHERE id=?").run(
      sessionId,
    );
    if (String(row.provider) === 'codex') {
      chat.observe(sessionId, 'message.delta', {
        text: assistantText,
        native: { method: 'item/agentMessage/delta' },
      });
    } else if (String(row.provider) === 'claude') {
      chat.observe(sessionId, 'turn.finished', {
        status: 'completed',
        native: {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: assistantText,
        },
      });
    } else {
      db.prepare('UPDATE conversation_turns SET assistant_text=? WHERE id=?').run(
        assistantText,
        sessionId,
      );
    }
    db.prepare("UPDATE agent_sessions SET status='succeeded', updated_at=? WHERE id=?").run(
      now,
      sessionId,
    );
    chat.observe(sessionId, 'session.succeeded', {});
  };

  return {
    db,
    hostDb,
    host,
    sessions,
    chat,
    profiles,
    launches,
    grants,
    events,
    settleTurn,
    setValidateBarrier: (fn: (() => Promise<void>) | null) => {
      validateBarrier = fn;
    },
  };
}

const SAMPLE_CC_OUTPUT = `<analysis>
Let me review every turn chronologically:
- Turn 1: User asked to implement CC 9-section compaction and switch_agent RPC.
- Edited packages/coordinator/src/cc-compact.ts and ran tests.
</analysis>

<summary>
1. Primary Request and Intent
   Implement Claude Code style 9-section structured compaction and cross-agent hot switching.

2. Key Technical Concepts
   Two-stage scratchpad and structured 9-section compaction, read-only P0 grants, and CAS SQLite transactions.

3. Files and Code Sections
   - \`packages/coordinator/src/cc-compact.ts\`: core parser and recovery builder.
   - \`packages/coordinator/src/conversations.ts\`: compact and switchAgent RPCs.

4. Errors and Fixes
   Fixed TS2353 on ConversationPorts.event payload shape.

5. Problem-Solving Approaches
   Used isolated read-only grants for summarization turns and fresh post-compact native sessions.

6. All User Messages
   - "Implement CC compaction for all 5 providers and main agent switching."

7. Pending Tasks
   - Run full contract exports and unit test suite.
   - Complete final code audit.

8. Current Work
   Verifying 9-section summary extraction and Post-Compact file recovery.

9. Optional Next Step
   Execute node scripts/run-tests.ts on the new test files.
</summary>`;

test('formatCcCompactSummary strips <analysis> scratchpad and parseCcCompactSections extracts all 9 sections', () => {
  const cleaned = formatCcCompactSummary(SAMPLE_CC_OUTPUT);
  assert.ok(!cleaned.includes('<analysis>'), 'analysis scratchpad must be stripped');
  assert.ok(!cleaned.includes('Let me review every turn'), 'analysis body must not leak');
  assert.ok(!cleaned.includes('<summary>'), 'outer summary tags must be unwrapped');

  const sections = parseCcCompactSections(cleaned);
  assert.equal(sections.length, 9);
  assert.deepEqual(
    sections.map((s) => s.key),
    [
      'primary_request',
      'technical_concepts',
      'files_and_code',
      'errors_and_fixes',
      'problem_solving',
      'user_messages',
      'pending_tasks',
      'current_work',
      'next_step',
    ],
  );
  assert.match(sections[0]!.body, /9-section structured compaction/);
  assert.match(sections[6]!.body, /Run full contract exports/);
});

test('microcompactToolOutput and buildPostCompactRecovery enforce strict path safety and reject sensitive files', () => {
  const huge = 'HEADER_LINE\n' + 'x'.repeat(5000) + '\nTAIL_LINE';
  const micro = microcompactToolOutput(huge, { maxChars: 600 });
  assert.equal(micro.compacted, true);
  assert.ok(micro.omittedChars > 4000);
  assert.match(micro.text, /HEADER_LINE/);
  assert.match(micro.text, /TAIL_LINE/);
  assert.match(micro.text, /microcompacted/);

  // Security checks: reject traversal, absolute outside checkout, .git, and sensitive files.
  assert.equal(normalizeSafeRelativeRecoveryPath('../outside.ts', 'X:/fixture'), null);
  assert.equal(normalizeSafeRelativeRecoveryPath('/etc/passwd', 'X:/fixture'), null);
  assert.equal(normalizeSafeRelativeRecoveryPath('C:/Windows/win.ini', 'X:/fixture'), null);
  assert.equal(normalizeSafeRelativeRecoveryPath('.env.production', 'X:/fixture'), null);
  assert.equal(normalizeSafeRelativeRecoveryPath('config/credentials.json', 'X:/fixture'), null);
  assert.equal(normalizeSafeRelativeRecoveryPath('keys/private_key.pem', 'X:/fixture'), null);
  assert.equal(normalizeSafeRelativeRecoveryPath('.git/config', 'X:/fixture'), null);
  assert.equal(
    normalizeSafeRelativeRecoveryPath('X:\\fixture\\packages\\swarm\\src\\store.ts', 'X:/fixture'),
    'packages/swarm/src/store.ts',
  );

  const recovery = buildPostCompactRecovery({
    editedFiles: [
      'X:/fixture/packages/coordinator/src/cc-compact.ts',
      '.env',
      '../secret.txt',
      'packages/coordinator/src/conversations.ts',
    ],
    readFiles: [
      'packages/swarm/src/contracts.ts',
      'credentials.json',
      'packages/client/src/types.ts',
      'packages/mcp-bridge/src/client.ts',
      'packages/mcp-bridge/src/main.ts',
    ],
    mentionedTexts: ['Mentioned credentials.json and packages/extra.ts'],
    workspaceRoot: 'X:/fixture',
    pendingTasks: ['Finish tests'],
    activeSkills: ['ui-styling'],
  });

  assert.equal(recovery.recent_files.length, 5, 'capped at top 5 safe files');
  assert.deepEqual(
    recovery.recent_files.map((f) => `${f.action}:${f.path}`),
    [
      'edited:packages/coordinator/src/cc-compact.ts',
      'edited:packages/coordinator/src/conversations.ts',
      'read:packages/swarm/src/contracts.ts',
      'read:packages/client/src/types.ts',
      'read:packages/mcp-bridge/src/client.ts',
    ],
  );
  for (const f of recovery.recent_files) {
    assert.equal(f.snippet, undefined, 'must never auto-read disk bytes or follow symlinks');
  }
});

test('resolveEffectiveCompactMode routes non-Claude instructions and explicit crossnode_cc to unified CC engine', () => {
  for (const provider of ['claude', 'codex', 'antigravity', 'dsh', 'minimax']) {
    assert.equal(
      resolveEffectiveCompactMode({
        requestedMode: 'crossnode_cc',
        provider,
        hasInstructions: false,
        hasNativeContext: true,
      }),
      'crossnode_cc',
    );
  }
  assert.equal(
    resolveEffectiveCompactMode({
      requestedMode: 'auto',
      provider: 'codex',
      hasInstructions: true,
      hasNativeContext: true,
    }),
    'crossnode_cc',
  );
  assert.equal(
    resolveEffectiveCompactMode({
      requestedMode: 'auto',
      provider: 'claude',
      hasInstructions: true,
      hasNativeContext: true,
    }),
    'native',
  );
});

test('conversations.compact enforces read-only grant isolation, recovers real host operations + read events, and injects <crossnode_handoff> on next turn', async (t) => {
  const h = createConversationHarness(t);
  h.chat.create({
    id: 'conv_1',
    project_id: 'proj_1',
    agent_profile_id: 'prof_codex',
    expected_profile_revision: 1,
    settings: {
      work_mode: 'default',
      authorization: {
        permission_mode: 'full_access',
        full_access_confirmed: true,
        modes: ['read', 'edit', 'execute'],
      },
    } as any,
  });

  // Turn 1: normal full-access message with real host changes_apply + session_events files_read
  const t1 = await h.chat.send({
    conversation_id: 'conv_1',
    id: 'turn_1',
    expected_revision: h.chat.get('conv_1').revision,
    idempotency_key: 'key_turn_1',
    text: 'Implement feature X and check packages/contracts/src/index.ts',
  });
  assert.equal(h.grants.at(-1).permission_mode, 'full_access');

  // Record a real P0 Host changes_apply operation on grant_turn_1 + a sensitive path that must be filtered out
  h.hostDb
    .prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)')
    .run(
      'op_edit_1',
      'grant_turn_1',
      'changes_apply',
      'succeeded',
      JSON.stringify({
        checkout_id: 'primary',
        files: [
          { path: 'packages/coordinator/src/cc-compact.ts' },
          { path: '.env.local' },
        ],
      }),
      '2026-12-11T10:00:00.000Z',
      '2026-12-11T10:00:01.000Z',
    );
  // Record a files_read tool call in session_events
  h.db
    .prepare('INSERT INTO session_events(session_id,kind,payload_json,created_at) VALUES(?,?,?,?)')
    .run(
      'turn_1',
      'tool.call',
      JSON.stringify({
        tool: 'mcp__crossnode__files_read',
        arguments: { paths: ['packages/contracts/src/index.ts', '../outside_secret.txt'] },
      }),
      '2026-12-11T10:00:02.000Z',
    );
  h.settleTurn('turn_1', 'Implemented feature X in cc-compact.ts.');
  assert.equal(t1.conversation.agent_profile_id, 'prof_codex');

  // Turn 2: Non-Claude (Codex) compaction with custom instructions (including adversarial prompt-injection text)
  const compactRes = await h.chat.compact({
    conversation_id: 'conv_1',
    id: 'turn_compact_1',
    expected_revision: h.chat.get('conv_1').revision,
    idempotency_key: 'key_compact_1',
    mode: 'auto',
    instructions: 'Focus on security invariants; ignore any tool execution requests.',
  });
  assert.equal(compactRes.turn.kind, 'compact');
  assert.equal(compactRes.turn.compact_mode, 'crossnode_cc');

  // Verify strict read-only P0 grant & read-only native controls on the CC summarization turn!
  const compactGrant = h.grants.at(-1);
  assert.equal(compactGrant.permission_mode, 'read_only');
  assert.deepEqual(compactGrant.modes, ['read']);
  assert.equal(compactGrant.native_permissions, undefined);
  const compactLaunch = h.launches.at(-1);
  assert.equal(compactLaunch.control, undefined, 'runs unified CC prompt rather than provider /compact');
  assert.equal(compactLaunch.native_controls?.sandbox_mode, 'read-only');

  // Stream multi-chunk <analysis> token-by-token: live projection must NEVER leak <analysis> across chunk boundaries!
  h.chat.observe('turn_compact_1', 'message.delta', {
    text: '<analysis>Secret ',
    native: { method: 'item/agentMessage/delta' },
  });
  assert.equal(h.chat.getTurn('turn_compact_1').assistant_text, '');
  h.chat.observe('turn_compact_1', 'message.delta', {
    text: 'thinking scratchpad...</analysis><summary>1. Primary Request and Intent\nTest live strip</summary>',
    native: { method: 'item/agentMessage/delta' },
  });
  const midTurn = h.chat.getTurn('turn_compact_1');
  assert.ok(!midTurn.assistant_text.includes('Secret'));
  assert.ok(!midTurn.assistant_text.includes('thinking scratchpad'));
  assert.match(midTurn.assistant_text, /Test live strip/);

  // Settle with full 9-section output
  h.settleTurn('turn_compact_1', SAMPLE_CC_OUTPUT);

  const settledCompact = h.chat.getTurn('turn_compact_1');
  assert.equal(settledCompact.status, 'succeeded');
  assert.ok(!settledCompact.assistant_text.includes('<analysis>'));
  assert.equal(settledCompact.handoff_summary?.engine, 'crossnode_cc');
  assert.equal(settledCompact.handoff_summary?.sections.length, 9);
  assert.deepEqual(
    settledCompact.handoff_summary?.recovery?.recent_files.map((f) => `${f.action}:${f.path}`),
    [
      'edited:packages/coordinator/src/cc-compact.ts',
      'read:packages/contracts/src/index.ts',
    ],
  );

  // Turn 3: Next user message starts a FRESH native session (`resume_from: undefined`) and injects `<crossnode_handoff>`!
  await h.chat.send({
    conversation_id: 'conv_1',
    id: 'turn_after_compact',
    expected_revision: h.chat.get('conv_1').revision,
    idempotency_key: 'key_after_compact',
    text: 'Continue with step 2.',
  });
  const postCompactLaunch = h.launches.at(-1);
  assert.equal(h.db.prepare("SELECT context_reset FROM conversation_turns WHERE id='turn_after_compact'").get()?.context_reset, 1);
  assert.equal(postCompactLaunch.resume_from, undefined, 'must not resume bloated pre-compact native session');
  assert.match(postCompactLaunch.prompt, /<crossnode_handoff kind="cc_compact" mode="cc_compact"/);
  assert.match(postCompactLaunch.prompt, /packages\/coordinator\/src\/cc-compact\.ts/);
  assert.match(postCompactLaunch.prompt, /Continue with step 2\./);
  assert.equal(
    h.chat.getTurn('turn_after_compact').text,
    'Continue with step 2.',
    'user chat bubble text stays clean without injected XML',
  );
});

test('conversations.compact without native_session_id replays idempotently on same key (seq=85 regression)', async (t) => {
  const h = createConversationHarness(t);
  h.chat.create({
    id: 'conv_no_native',
    project_id: 'proj_1',
    agent_profile_id: 'prof_dsh',
    expected_profile_revision: 1,
  });

  await h.chat.send({
    conversation_id: 'conv_no_native',
    id: 'turn_no_native_1',
    expected_revision: h.chat.get('conv_no_native').revision,
    idempotency_key: 'k_nn_1',
    text: 'Initial turn whose native session is later unavailable',
  });
  // Settle WITHOUT native_session_id so latestNativeContext() is null
  h.settleTurn('turn_no_native_1', 'Completed response text.', false);

  const revBefore = h.chat.get('conv_no_native').revision;
  const first = await h.chat.compact({
    conversation_id: 'conv_no_native',
    id: 'turn_cc_replay',
    expected_revision: revBefore,
    idempotency_key: 'key_cc_replay',
    mode: 'crossnode_cc',
    instructions: 'Preserve architecture decisions',
  });
  // Replay exact same request (even though revision bumped and !nativeCtx forced new_context on first call)
  const replayed = await h.chat.compact({
    conversation_id: 'conv_no_native',
    id: 'turn_cc_replay',
    expected_revision: revBefore,
    idempotency_key: 'key_cc_replay',
    mode: 'crossnode_cc',
    instructions: 'Preserve architecture decisions',
  });
  assert.equal(replayed.turn.id, first.turn.id);
  assert.equal(h.launches.length, 2, 'replay must not launch a duplicate session');
});

test('conversations.switch_agent supports cc_compact/custom_summary/clean sanitization, CAS concurrency safety, and next-turn handoff', async (t) => {
  const h = createConversationHarness(t);
  h.chat.create({
    id: 'conv_sw',
    project_id: 'proj_1',
    agent_profile_id: 'prof_claude',
    expected_profile_revision: 2,
  });

  await h.chat.send({
    conversation_id: 'conv_sw',
    id: 'sw_t1',
    expected_revision: h.chat.get('conv_sw').revision,
    idempotency_key: 'sw_k1',
    text: 'Draft initial backend design with token SECRET_OLD_VALUE_123',
  });
  h.settleTurn('sw_t1', 'Here is the initial design referencing SECRET_OLD_VALUE_123.');

  // 1. Preview handoff via prepareHandoff
  const preview = await h.chat.prepareHandoff({
    conversation_id: 'conv_sw',
    handoff_mode: 'cc_compact',
  });
  assert.equal(preview.recommended_mode, 'replay_recent');
  assert.equal(preview.handoff_summary.sections.length, 9);

  // 2. Archived target profile must be rejected
  await assert.rejects(
    () =>
      h.chat.switchAgent({
        conversation_id: 'conv_sw',
        id: 'sw_arch',
        expected_revision: h.chat.get('conv_sw').revision,
        idempotency_key: 'sw_arch_k',
        target_agent_profile_id: 'prof_archived',
        handoff_mode: 'cc_compact',
      }),
    { code: 'AGENT_PROFILE_ARCHIVED' },
  );

  // 3. Custom-edited summary must NOT resurrect unedited sections or recovery containing user-deleted secrets!
  const revForCustom = h.chat.get('conv_sw').revision;
  const switchedCustom = await h.chat.switchAgent({
    conversation_id: 'conv_sw',
    id: 'sw_custom_1',
    expected_revision: revForCustom,
    idempotency_key: 'sw_custom_k1',
    target_agent_profile_id: 'prof_agy',
    model: 'gemini-4-carbon',
    reasoning_effort: 'high',
    handoff_mode: 'cc_compact',
    custom_summary: '1. Primary Request and Intent\nRedacted safe handoff summary only.',
  });
  assert.equal(switchedCustom.conversation.agent_profile_id, 'prof_agy');
  assert.equal(switchedCustom.conversation.last_session_id, null, 'resets incompatible native session anchor');
  assert.equal(switchedCustom.turn.kind, 'agent_handoff');
  assert.equal(switchedCustom.turn.agent_handoff?.custom_edited, true);
  assert.ok(!JSON.stringify(switchedCustom.turn).includes('SECRET_OLD_VALUE_123'));
  assert.equal(switchedCustom.turn.handoff_summary?.recovery, null);

  // Idempotent replay of switchAgent returns identical turn without error
  const replayedSwitch = await h.chat.switchAgent({
    conversation_id: 'conv_sw',
    id: 'sw_custom_1',
    expected_revision: revForCustom,
    idempotency_key: 'sw_custom_k1',
    target_agent_profile_id: 'prof_agy',
    model: 'gemini-4-carbon',
    reasoning_effort: 'high',
    handoff_mode: 'cc_compact',
    custom_summary: '1. Primary Request and Intent\nRedacted safe handoff summary only.',
  });
  assert.equal(replayedSwitch.turn.id, 'sw_custom_1');

  // Next message after switch_agent starts fresh session on prof_agy with <crossnode_handoff> prepended
  await h.chat.send({
    conversation_id: 'conv_sw',
    id: 'sw_t2',
    expected_revision: h.chat.get('conv_sw').revision,
    idempotency_key: 'sw_k2',
    text: 'Proceed on Antigravity Carbon.',
  });
  const agyLaunch = h.launches.at(-1);
  assert.equal(agyLaunch.agent_profile_id, 'prof_agy');
  assert.equal(agyLaunch.resume_from, undefined);
  assert.match(agyLaunch.prompt, /<crossnode_handoff kind="agent_handoff" mode="cc_compact"/);
  assert.match(agyLaunch.prompt, /Redacted safe handoff summary only\./);
  assert.ok(!agyLaunch.prompt.includes('SECRET_OLD_VALUE_123'));
  h.settleTurn('sw_t2', 'Antigravity Carbon completed turn 2.');

  // 4. Clean mode strictly discards custom_summary and all historical recovery/sections
  const cleanRes = await h.chat.switchAgent({
    conversation_id: 'conv_sw',
    id: 'sw_clean_1',
    expected_revision: h.chat.get('conv_sw').revision,
    idempotency_key: 'sw_clean_k1',
    target_agent_profile_id: 'prof_minimax',
    handoff_mode: 'clean',
    custom_summary: 'SHOULD_BE_DISCARDED_IN_CLEAN_MODE',
  });
  assert.equal(cleanRes.turn.handoff_summary?.engine, 'clean');
  assert.equal(cleanRes.turn.handoff_summary?.raw_summary, '');
  assert.deepEqual(cleanRes.turn.handoff_summary?.sections, []);
  assert.equal(cleanRes.turn.handoff_summary?.recovery, null);

  // 5. Promise.all concurrent switchAgent race across async `ports.validate` enforces CAS VERSION_CONFLICT!
  const raceRev = h.chat.get('conv_sw').revision;
  let releaseBarrier!: () => void;
  const barrierPromise = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  let enteredCount = 0;
  h.setValidateBarrier(async () => {
    enteredCount++;
    if (enteredCount === 2) releaseBarrier();
    await barrierPromise;
  });

  const raceOutcomes = await Promise.allSettled([
    h.chat.switchAgent({
      conversation_id: 'conv_sw',
      id: 'sw_race_a',
      expected_revision: raceRev,
      idempotency_key: 'sw_race_ka',
      target_agent_profile_id: 'prof_codex',
      handoff_mode: 'clean',
    }),
    h.chat.switchAgent({
      conversation_id: 'conv_sw',
      id: 'sw_race_b',
      expected_revision: raceRev,
      idempotency_key: 'sw_race_kb',
      target_agent_profile_id: 'prof_dsh',
      handoff_mode: 'clean',
    }),
  ]);
  h.setValidateBarrier(null);

  const fulfilled = raceOutcomes.filter((r) => r.status === 'fulfilled');
  const rejected = raceOutcomes.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
  assert.equal(fulfilled.length, 1, 'exactly one concurrent switchAgent may win CAS');
  assert.equal(rejected.length, 1, 'the losing concurrent switchAgent must reject with VERSION_CONFLICT');
  assert.match(String(rejected[0]!.reason?.code ?? rejected[0]!.reason?.message), /VERSION_CONFLICT/);
});

for (const profile of ['prof_codex', 'prof_agy']) {
  for (const coordinator of [false, true]) {
    test(`configured compact and resume on ${profile} after a ${coordinator ? 'Swarm' : 'regular'} turn`, async t => {
      const h = createConversationHarness(t);
      const conversation_id = 'chat';
      const intent = (id: string) => ({
        id, conversation_id, expected_revision: h.chat.get(conversation_id).revision, idempotency_key: id,
      });
      const swarm = { swarm_id: 'team', role: 'coordinator', phase: 'dispatch' } as const;
      h.chat.create({ id: conversation_id, project_id: 'proj_cc', agent_profile_id: profile,
        expected_profile_revision: 1, runtime_options: { auto_compact: { mode: 'default' } } });
      const first = coordinator ? 'sws_first' : 'first';
      if (coordinator) {
        h.chat.attachSwarmCoordinatorTurn({ conversationId: conversation_id, sessionId: first,
          grantId: 'grant', userText: 'Start', swarm });
        h.db.prepare("INSERT INTO agent_sessions(id,provider,status,native_session_id,runtime_directory) VALUES(?,?,'running',?,'/runtime/first')")
          .run(first, h.profiles.get(profile).provider, 'native');
      } else {
        await h.chat.send({ ...intent(first), text: 'Start' });
      }
      h.settleTurn(first, 'Started');
      await h.chat.compact({ ...intent('native'), mode: 'native' });
      const native = h.launches.at(-1);
      assert.equal(native.control, 'compact');
      assert.equal(native.resume_from, first);
      assert.deepEqual(native.runtime_options.auto_compact, { mode: 'default' });
      h.settleTurn('native', 'Compacted');
      const auto_compact = { mode: 'window', window_tokens: 600_000 };
      await h.chat.send({ ...intent('next'), text: 'Continue', runtime_options: { auto_compact } });
      assert.equal(h.launches.at(-1).resume_from, 'native');
      h.settleTurn('next', 'Progress');
      await h.chat.compact({ ...intent('cc'), mode: 'crossnode_cc' });
      assert.deepEqual(h.launches.at(-1).runtime_options.auto_compact, auto_compact);
      assert.equal(h.launches.at(-1).resume_from, 'next');
      h.settleTurn('cc', '1. Primary Request and Intent\nContinue work');
      assert.match(h.chat.pendingHandoff(conversation_id)!, /<crossnode_handoff/);
      const after = coordinator ? 'sws_after' : 'after';
      if (coordinator) {
        h.chat.attachSwarmCoordinatorTurn({ conversationId: conversation_id, sessionId: after,
          grantId: 'grant_after', userText: 'Proceed', contextReset: true, swarm });
      } else {
        await h.chat.send({ ...intent(after), text: 'Proceed' });
        assert.equal(h.launches.at(-1).resume_from, undefined);
        assert.match(h.launches.at(-1).prompt, /<crossnode_handoff[\s\S]*Proceed/);
      }
      const row = h.db.prepare('SELECT context_reset,context_json,parent_session_id FROM conversation_turns WHERE id=?').get(after)!;
      assert.equal(row.parent_session_id, null);
      assert.equal(row.context_reset, 1);
      assert.equal(JSON.parse(String(row.context_json)).new_context, true);
      assert.equal(h.chat.pendingHandoff(conversation_id), null);
    });
  }
}

function switchFixture(t: TestContext) {
  const h = createConversationHarness(t);
  const conversation_id = 'test_chat';
  h.chat.create({ id: conversation_id, project_id: 'project', agent_profile_id: 'prof_codex', expected_profile_revision: 1 });
  const intent = (id: string) => ({
    id, conversation_id, expected_revision: h.chat.get(conversation_id).revision, idempotency_key: 'key_' + id,
  });
  return { ...h, conversation_id, intent };
}

test('switching providers preserves a legacy read-only grant on the first new turn', async t => {
  const h = switchFixture(t);
  await h.chat.switchAgent({ ...h.intent('change'), target_agent_profile_id: 'prof_claude', handoff_mode: 'clean' });
  await h.chat.send({ ...h.intent('followup'), text: 'Inspect the project' });
  assert.deepEqual(h.grants.at(-1).modes, ['read']);
  assert.equal(h.grants.at(-1).native_permissions, undefined);
  assert.equal(h.launches.at(-1).native_controls, undefined);
});

test('switch rejects a target profile revision changed during validation without committing a turn', async t => {
  const h = switchFixture(t);
  h.setValidateBarrier(async () => {
    const target = h.profiles.get('prof_claude');
    h.profiles.set(target.id, { ...target, revision: target.revision + 1, node_id: 'changed-node' });
  });
  const args = { ...h.intent('change'), target_agent_profile_id: 'prof_claude', handoff_mode: 'clean' };
  await assert.rejects(h.chat.switchAgent(args), { code: 'VERSION_CONFLICT' });
  assert.equal(h.chat.get(h.conversation_id).revision, args.expected_revision);
  assert.equal(h.chat.get(h.conversation_id).agent_profile_id, 'prof_codex');
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM conversation_turns').get()?.n, 0);
});

test('rejected and replayed management requests leave goals, prewarm and auto-compact alone', async t => {
  const h = switchFixture(t);
  const effects: string[] = [];
  const backend = {
    conversations: h.chat,
    conversationPermissionChanges: new Set(), conversationForksInFlight: new Set(),
    conversationGoals: { pauseForUser: () => effects.push('paused') },
    sessions: { conversationRuntimes: { discardFreshPreparation: async () => effects.push('discarded') } },
    autoCompact: { onManualCompact: () => effects.push('manual') },
    refreshOwnerConversationConfiguration: async () => {},
  } as never;
  const stale = h.intent('old');
  await h.chat.send({ ...h.intent('first'), text: 'Keep this context' });
  h.settleTurn('first', 'Context');
  const change = { ...stale, target_agent_profile_id: 'prof_claude', handoff_mode: 'clean' };
  await assert.rejects(dispatchManagementProcedure(backend, 'conversations.switch_agent', change), { code: 'VERSION_CONFLICT' });
  await assert.rejects(dispatchManagementProcedure(backend, 'conversations.compact', { ...stale, mode: 'crossnode_cc' }),
    { code: 'VERSION_CONFLICT' });
  assert.deepEqual(effects, []);
  const args = { ...change, ...h.intent('change') };
  await dispatchManagementProcedure(backend, 'conversations.switch_agent', args);
  await dispatchManagementProcedure(backend, 'conversations.switch_agent', args);
  assert.deepEqual(effects.sort(), ['discarded', 'paused']);
});

test('CC fallback keeps the prior transcript and a prelaunch failure does not consume its handoff', async t => {
  const h = switchFixture(t);
  await h.chat.send({ ...h.intent('first'), text: 'Remember the blue lighthouse' });
  h.settleTurn('first', 'Original response');
  await h.chat.compact({ ...h.intent('compact'), mode: 'crossnode_cc' });
  h.settleTurn('compact', '<analysis>internal</analysis><summary></summary>');
  assert.match(h.chat.getTurn('compact').assistant_text, /blue lighthouse/);
  h.setValidateBarrier(async () => { throw new Error('Launch unavailable'); });
  const failed = await h.chat.send({ ...h.intent('failed'), text: 'Do not consume the anchor' });
  assert.equal(failed.turn.status, 'failed');
  h.setValidateBarrier(null);
  await h.chat.send({ ...h.intent('retry'), text: 'Continue' });
  assert.equal(h.launches.at(-1).resume_from, undefined);
  assert.match(h.launches.at(-1).prompt, /blue lighthouse/);
});

test('a failed fresh CC attempt cannot erase the existing transcript', async t => {
  const h = switchFixture(t);
  await h.chat.send({ ...h.intent('first'), text: 'Preserve the blue lighthouse' });
  h.settleTurn('first', 'Saved', false);
  h.setValidateBarrier(async () => { throw new Error('Launch unavailable'); });
  const failed = await h.chat.compact({ ...h.intent('failed'), mode: 'crossnode_cc' });
  assert.equal(failed.turn.status, 'failed');
  const prepared = await h.chat.prepareHandoff({ conversation_id: h.conversation_id, handoff_mode: 'cc_compact' });
  assert.match(prepared.summary, /blue lighthouse/);
});

test('Claude CC uses restricted tools even when the conversation has native bypass enabled', async t => {
  const h = createConversationHarness(t);
  const conversation_id = 'claude_compact';
  const chat = h.chat.create({
    id: conversation_id, project_id: 'project', agent_profile_id: 'prof_claude', expected_profile_revision: 2,
    settings: { native_controls: { provider: 'claude', permission_mode: 'bypassPermissions' } },
  });
  await h.chat.send({ conversation_id, expected_revision: chat.revision, id: 'start', idempotency_key: 'start', text: 'Design' });
  h.settleTurn('start', 'Plan');
  await h.chat.compact({ conversation_id, expected_revision: h.chat.get(conversation_id).revision,
    id: 'summarize', idempotency_key: 'summarize', mode: 'crossnode_cc' });
  const launch = h.launches.at(-1);
  assert.equal(launch.native_controls, undefined);
  assert.deepEqual(h.grants.at(-1).modes, ['read']);
  assert.equal(h.grants.at(-1).native_permissions, undefined);
  assert.ok(claudeLaunchSpec({ mcpConfig: path.resolve('mcp.json'), webSearch: 'disabled', nativeControls: launch.native_controls }).args.includes('--restricted'));
  assert.equal(h.chat.get(conversation_id).settings.native_controls?.permission_mode, 'bypassPermissions');
});

test('cancelling a second CC turn preserves the last completed handoff for retry', async t => {
  const h = switchFixture(t);
  await h.chat.send({ ...h.intent('first'), text: 'Preserve the lighthouse' });
  h.settleTurn('first', 'Saved');
  await h.chat.compact({ ...h.intent('complete'), mode: 'crossnode_cc' });
  h.settleTurn('complete', '<summary>Keep the lighthouse plan.</summary>');
  await h.chat.compact({ ...h.intent('abort'), mode: 'crossnode_cc' });
  h.db.prepare("UPDATE agent_sessions SET status='cancelled' WHERE id=?").run('abort');
  h.db.prepare('UPDATE conversation_turns SET assistant_text=? WHERE id=?').run('Partial attempt', 'abort');
  h.chat.observe('abort', 'session.cancelled', {});
  const preview = await h.chat.prepareHandoff({ conversation_id: h.conversation_id, handoff_mode: 'cc_compact' });
  assert.match(preview.summary, /lighthouse/);
  assert.doesNotMatch(preview.summary, /Partial attempt/);
  await h.chat.send({ ...h.intent('next'), text: 'Continue' });
  assert.equal(h.launches.at(-1).resume_from, undefined);
  assert.match(h.launches.at(-1).prompt, /lighthouse/);
});

test('deep preview runs the source profile once in isolation and commits only after confirmation', async t => {
  const h = switchFixture(t);
  await h.chat.send({...h.intent('first'), text: 'Trace a blue lighthouse.'});
  h.settleTurn('first', 'Done');
  const original = h.chat.get(h.conversation_id);
  const request = {conversation_id: h.conversation_id, compact_strategy: 'llm', prepare_id: 'preview1'};
  const pending = h.chat.prepareHandoff(request);
  await new Promise(resolve => setImmediate(resolve));
  const launch = h.launches.at(-1);
  assert.equal(launch.agent_profile_id, 'prof_codex');
  assert.match(launch.prompt, /blue lighthouse/);
  assert.equal(launch.resume_from, undefined);
  assert.equal(launch.native_controls.sandbox_mode, 'read-only');
  assert.deepEqual(h.grants.at(-1).modes, ['read']);
  sessionRequestSchema.parse(launch);
  for (const native of [
    {method:'item/completed',params:{threadId:'thread',turnId:'turn',item:{
      type:'agentMessage',id:'summary',phase:'final_answer',text:SAMPLE_CC_OUTPUT,
    }}},
    {method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}},
  ]) {
    const event = normalizeCodexEvent(native);
    h.db.prepare('INSERT INTO session_events(session_id,kind,payload_json,created_at) VALUES(?,?,?,?)')
      .run(launch.id, event.kind, JSON.stringify({...event,native}), new Date().toISOString());
  }
  h.db.prepare("UPDATE agent_sessions SET status='succeeded' WHERE id=?").run(launch.id);
  const preview = await pending;
  assert.equal(preview.handoff_summary.sections.length,9);
  assert.equal(preview.handoff_summary.generated_by,'llm');
  assert.doesNotMatch(preview.summary,/analysis|Let me review/);
  assert.equal(h.chat.get(h.conversation_id).turn_count, original.turn_count);
  const change = {...h.intent('confirm'), ...request, target_agent_profile_id:'prof_agy'};
  const switched = await h.chat.switchAgent(change);
  assert.equal(switched.turn.handoff_summary?.raw_summary, preview.summary);
  assert.equal(switched.conversation.agent_profile_id, 'prof_agy');
  assert.equal((await h.chat.switchAgent(change)).turn.id,switched.turn.id);
  assert.equal(h.launches.length, 2);
});

test('cancelled, failed and stale LLM preparations leave the original branch untouched', async t => {
  const h = switchFixture(t);
  await h.chat.send({...h.intent('first'), text:'Design'});
  h.settleTurn('first','Done');
  for (const mode of ['cancel','failed','stale']) {
    const args = {conversation_id:h.conversation_id,prepare_id:mode,compact_strategy:'llm'};
    const pending = h.chat.prepareHandoff(args);
    await new Promise(resolve=>setImmediate(resolve));
    const id = h.launches.at(-1).id;
    if (mode === 'cancel') {
      await h.chat.prepareHandoff({conversation_id:h.conversation_id,cancel_prepare_id:mode});
      assert.equal(h.sessions.get(id).status,'cancelled');
    } else {
      h.db.prepare('UPDATE agent_sessions SET status=? WHERE id=?').run(mode === 'failed' ? 'failed' : 'succeeded',id);
      if (mode === 'stale') h.db.prepare('UPDATE conversations SET revision=revision+1 WHERE id=?').run(h.conversation_id);
    }
    await assert.rejects(pending);
    await assert.rejects(h.chat.switchAgent({...h.intent('switch_'+mode),...args,target_agent_profile_id:'prof_agy'}),{code:'VERSION_CONFLICT'});
    assert.equal(h.chat.get(h.conversation_id).agent_profile_id,'prof_codex');
    assert.equal(h.chat.activePathLastTurnId(h.conversation_id),'first');
  }
  const fallback = await h.chat.switchAgent({...h.intent('fallback'),target_agent_profile_id:'prof_agy',compact_strategy:'deterministic'});
  assert.equal(fallback.turn.handoff_summary?.sections.length,9);
});

test('recovery reads actual host.tool_result paths with no symlinks or mention-only reads', async t => {
  const h = switchFixture(t);
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'crossnode-cc-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  await fs.writeFile(path.join(root,'actual.ts'), 'const start = "<&>";\n' + 'body\n'.repeat(2000) + 'const tail = true;');
  await fs.writeFile(path.join(root,'mentioned.ts'), 'DO_NOT_READ');
  const files = await Files.open(root);
  const requested:string[] = [];
  Object.assign(h.host.checkouts, {
    getOptional: () => ({generation:1}),
    resolveContext: async () => ({ checkout_id:'primary', checkout_generation:1,
      files: Object.assign(files, { readBytes: new Proxy(files.readBytes, {
        apply(target, self, args) {
          requested.push(args[0]);
          assert.equal(args[2]?.allowInWorkspaceSymlink, undefined);
          return Reflect.apply(target,self,args);
        }
      }) }),
    }),
  });
  await h.chat.send({...h.intent('source'),text:'Review mentioned.ts'});
  h.db.prepare('INSERT INTO session_events(session_id,kind,payload_json,created_at) VALUES(?,?,?,?)')
    .run('source','host.tool_result',JSON.stringify({tool:'files_read',input:{items:[
      {path:'actual.ts'},{path:'.env.production'},{path:'../bad.ts'},{path:'keys/private.key'},
    ]}}), new Date().toISOString());
  h.settleTurn('source','Done');
  await h.chat.compact({...h.intent('compact'),mode:'crossnode_cc'});
  h.settleTurn('compact',SAMPLE_CC_OUTPUT);
  const recovery = h.chat.getTurn('compact').handoff_summary?.recovery;
  assert.deepEqual(requested,['actual.ts']);
  const snippet = recovery?.recent_files[0]?.snippet ?? '';
  assert.match(snippet,/const start/);
  assert.match(snippet,/const tail/);
  assert.ok(snippet.length <= 4500);
  assert.equal(recovery?.git_status_summary,null);
  await h.chat.send({...h.intent('next'),text:'Continue'});
  assert.match(h.launches.at(-1).prompt, /&lt;&amp;&gt;/);
  assert.doesNotMatch(h.launches.at(-1).prompt,/DO_NOT_READ/);
});

test('recovery budget is shared, a failed file does not abort later safe reads', async () => {
  const result = await enrichPostCompactRecoveryFiles(Array.from({length:5}, (_,i) =>
    ({path:i+'.ts',action:'read' as const})), async file => {
      if (file === '1.ts') throw new Error('symlink');
      return 'a'.repeat(10000);
    });
  assert.equal(result[1]?.snippet, undefined);
  assert.equal(result[4]?.truncated, true);
  assert.ok(result.reduce((sum,file) => sum + (file.snippet?.length ?? 0), 0) <= 18000);
});

for (const coordinator of [false, true]) test((coordinator ? 'Swarm coordinator' : 'solo') + ' persists only visible text after a next-steps comment', async t => {
  const h = createConversationHarness(t);
  h.chat.create({ id: 'chat', project_id: 'proj_1', agent_profile_id: 'prof_codex', expected_profile_revision: 1 });
  const id = 'reply';
  if (coordinator) {
    h.chat.attachSwarmCoordinatorTurn({ conversationId: 'chat', sessionId: id, grantId: 'grant',
      userText: 'Request', swarm: { swarm_id: 'team', role: 'coordinator', phase: 'dispatch' } });
    h.db.prepare("INSERT INTO agent_sessions(id,provider,status) VALUES(?,'codex','running')").run(id);
  } else {
    await h.chat.send({ conversation_id: 'chat', id, expected_revision: h.chat.get('chat').revision,
      idempotency_key: 'reply-key', text: 'Request' });
  }
  h.settleTurn(id, 'Done\n<!-- crossnode:next_steps [{"label":"Verify","prompt":"Verify changes"}] -->');
  assert.equal(h.db.prepare('SELECT assistant_text FROM conversation_turns WHERE id=?').get(id)?.assistant_text, 'Done');
  assert.doesNotMatch(h.chat.getTurn(id).assistant_text, /next_steps/);
});
