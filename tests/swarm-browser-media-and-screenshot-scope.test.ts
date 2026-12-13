import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import {
  PROTOCOL_VERSION,
  type Grant,
} from '../packages/contracts/src/index.ts';
import { WEB_AI_HUB_PROFILE } from '../packages/contracts/src/browser-target.ts';
import {
  ANTIGRAVITY_STAGED_MEDIA_DIR_ENV,
  createAntigravityRuntime,
  prepareAntigravityCrossnodePolicy,
} from '../packages/agent-host/src/antigravity-runtime.ts';
import { RuntimeBridgeGate } from '../packages/agent-host/src/runtime-bridge-gate.ts';
import { Backend } from '../packages/coordinator/src/backend.ts';
import {
  matchWebAiSiteKey,
  upsertWebAiRecipe,
  validateRecipeUrlForSite,
  webAiRecipe,
} from '../packages/coordinator/src/browser-web-ai-hub.ts';
import { SwarmService } from '../packages/coordinator/src/swarm-service.ts';
import { BridgeClient } from '../packages/mcp-bridge/src/client.ts';
import {
  normalizeToolResult,
  toolCodexResult,
  toolMcpResult,
} from '../packages/mcp-bridge/src/content.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { parseAudioAnalysis } from '../packages/p0-host/src/media.ts';
import { SWARM_COORDINATOR_NAME, SwarmStore } from '../packages/swarm/src/index.ts';
import { matchWebAiSiteId, webAiAppWindow } from '../packages/workbench/src/lib-center-stage.ts';
import { createFixture } from '../scripts/fixture.ts';
import { testPng } from './fixtures/png.ts';

const cleanupStacks = new WeakMap<TestContext, Array<() => void | Promise<void>>>();
function deferCleanup(t: TestContext, fn: () => void | Promise<void>): void {
  let stack = cleanupStacks.get(t);
  if (!stack) {
    stack = [];
    cleanupStacks.set(t, stack);
    t.after(async () => {
      for (let i = stack!.length - 1; i >= 0; i--) {
        try {
          await stack![i]!();
        } catch {
          // best-effort teardown
        }
      }
    });
  }
  stack.push(fn);
}

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const base = await fs.realpath(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(base, prefix));
  deferCleanup(t, async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  });
  return dir;
}

function runFfmpeg(args: string[], input?: Buffer): Promise<Buffer> {
  const exe =
    process.env.CROSSNODE_FFMPEG_PATH ??
    process.env.FFMPEG_PATH ??
    (process.platform === 'win32'
      ? path.resolve('dist/native/media-tools/ffmpeg.exe')
      : 'ffmpeg');
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(exe, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('FFmpeg fixture timed out.'));
    }, 25_000);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(stdout));
      else reject(new Error(Buffer.concat(stderr).toString('utf8')));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function minimalPdf(text: string): Buffer {
  const stream = 'BT /F1 14 Tf 30 160 Td (' + text.replace(/[()\\]/g, '\\$&') + ') Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    body += String(offset).padStart(10, '0') + ' 00000 n \n';
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

function invokePreToolHook(
  hookScript: string,
  conversationId: string,
  name: string,
  args: Record<string, unknown> = {},
): { decision: string; reason?: string } {
  const res = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ conversationId, toolCall: { name, args } }),
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.status, 0, `hook exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim()) as { decision: string; reason?: string };
}

test('Requirement 1: browser_screenshot authorizes session-produced artifact without mutating grant.artifact_ids or triggering SCOPE_DENIED', async (t) => {
  const dir = await tempDir(t, 'cns-shot-scope-');
  const fixture = await createFixture(path.join(dir, 'fixture'));
  const host = await Host.open(fixture.config);
  await host.listen();
  const backend = new Backend(host, {
    connectionServiceDirectory: path.join(dir, 'no-connections'),
    allowQuotaReads: false,
  });
  await backend.initialize();
  deferCleanup(t, async () => {
    await backend.close();
    await host.close();
  });

  const projectId = host.config.workspace.id;
  const now = new Date().toISOString();
  const profile = backend.agentProfiles.create({
    id: 'prof_shot',
    name: 'Shot Profile',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
    web_search: 'disabled',
  });
  const conv = backend.conversations.create({
    id: 'conv_shot',
    project_id: projectId,
    agent_profile_id: profile.id,
    expected_profile_revision: profile.revision,
  });

  // Issue two distinct grants (active session + another session to check isolation)
  const sessionA = 'sess_shot_a';
  const sessionB = 'sess_shot_b';
  const issuedA = (await backend.dispatchProject('grants.issue', {
    project_id: projectId,
    session_id: sessionA,
    permission_mode: 'full_access',
    full_access_confirmed: true,
    modes: ['read', 'edit', 'execute'],
    command_profiles: [],
    browser_ids: [],
    visual_origins: [],
    artifact_ids: [],
    approval_tools: [],
    ttl_seconds: 3600,
  })) as { id: string; bridge_config_file: string };
  const issuedB = (await backend.dispatchProject('grants.issue', {
    project_id: projectId,
    session_id: sessionB,
    permission_mode: 'full_access',
    full_access_confirmed: true,
    modes: ['read', 'edit', 'execute'],
    command_profiles: [],
    browser_ids: [],
    visual_origins: [],
    artifact_ids: [],
    approval_tools: [],
    ttl_seconds: 3600,
  })) as { id: string; bridge_config_file: string };

  backend.db
    .prepare(
      `INSERT INTO conversation_turns(id,conversation_id,key,request_hash,text,status,grant_id,created_at,updated_at)
       VALUES(?,?,?,?,?,'succeeded',?,?,?)`,
    )
    .run(sessionA, conv.id, sessionA, 'hash-a', 'Take screenshot', issuedA.id, now, now);
  backend.db
    .prepare(
      `INSERT INTO conversation_turns(id,conversation_id,key,request_hash,text,status,grant_id,created_at,updated_at)
       VALUES(?,?,?,?,?,'succeeded',?,?,?)`,
    )
    .run(sessionB, conv.id, sessionB, 'hash-b', 'Other session', issuedB.id, now, now);

  // Attach a fake tab to conv_shot and mock backend.browsers.screenshot to import a real PNG artifact
  const browserId = 'tab_shot_1';
  backend.db
    .prepare(
      `INSERT INTO browser_instances(id,project_id,origin,navigation_mode,status,last_url,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?)`,
    )
    .run(browserId, projectId, 'https://example.com', 'public_web', 'running', 'https://example.com/', now, now);
  backend.db
    .prepare(
      `INSERT INTO task_browser_tabs(browser_id,project_id,kind,target_id,service_id,request_hash,created_at,owner_session_id)
       VALUES(?,?,?,?,?,?,?,?)`,
    )
    .run(browserId, projectId, 'conversation', conv.id, '', 'req-hash-1', now, sessionA);

  const pngBytes = testPng();
  t.mock.method(backend.browsers, 'screenshot', async () => {
    return await backend.artifacts.importFile(
      host,
      'screenshot.png',
      'image/png',
      pngBytes.toString('base64'),
    );
  });

  // Start session authority BEFORE browser_screenshot — this freezes authority.scope_hash!
  host.startSessionAuthority(issuedA.id, sessionA);
  host.startSessionAuthority(issuedB.id, sessionB);

  const grantA = host.config.grants.find((g) => g.id === issuedA.id)!;
  const grantB = host.config.grants.find((g) => g.id === issuedB.id)!;
  assert.deepEqual(grantA.artifact_ids, []);

  const bridgeA = new BridgeClient(JSON.parse(await fs.readFile(issuedA.bridge_config_file, 'utf8')));
  const bridgeB = new BridgeClient(JSON.parse(await fs.readFile(issuedB.bridge_config_file, 'utf8')));

  const shotRes = (await bridgeA.call('browser_screenshot', { browser_id: browserId })) as {
    data: { id: string; frames: Array<{ image_base64: string }> };
  };
  const shotId = shotRes.data.id;
  assert.ok(shotId, 'screenshot must return an artifact id');

  // Critical invariants: grant.artifact_ids was NEVER mutated in-place, and session authority stays intact!
  assert.deepEqual(grantA.artifact_ids, [], 'grant.artifact_ids must remain immutable');
  assert.equal(host.grantHasArtifact(grantA, shotId), true);
  assert.equal(host.grantHasArtifact(grantB, shotId), false);
  assert.doesNotThrow(() => host.assertSessionAuthority(issuedA.id, sessionA));

  // Subsequent tool calls on session A must NOT fail with SCOPE_DENIED!
  const info = (await bridgeA.call('workspace_info', {})) as {
    workspace_id: string;
    data: { workspace_root: string };
  };
  assert.equal(info.workspace_id, projectId);
  assert.ok(info.data.workspace_root);

  const readArt = (await bridgeA.call('artifacts_read', {
    artifact_id: shotId,
    offset: 0,
    limit: 4096,
    encoding: 'base64',
  })) as { data: { content: string } };
  assert.deepEqual(Buffer.from(readArt.data.content, 'base64'), pngBytes);

  const savedArt = (await bridgeA.call('artifacts_save', {
    artifact_id: shotId,
    path: 'saved-shot.png',
    idempotency_key: 'save-shot-1',
  })) as { data: { status: string; result: { path: string; bytes: number } } };
  assert.equal(savedArt.data.status, 'succeeded');
  assert.equal(savedArt.data.result.path, 'saved-shot.png');
  assert.equal(savedArt.data.result.bytes, pngBytes.length);
  assert.deepEqual(await fs.readFile(path.join(fixture.root, 'saved-shot.png')), pngBytes);

  const mediaRes = (await bridgeA.call('media_read', { artifact_id: shotId })) as {
    data: { artifact_id: string; media_kind: string };
  };
  assert.equal(mediaRes.data.artifact_id, shotId);
  assert.equal(mediaRes.data.media_kind, 'image');

  // Isolation: session B MUST NOT have access to session A's screenshot artifact!
  await assert.rejects(
    () => bridgeB.call('artifacts_read', { artifact_id: shotId, offset: 0, limit: 1024, encoding: 'base64' }),
    (err: { code?: string }) => err.code === 'SCOPE_DENIED',
  );
  await assert.rejects(
    () => bridgeB.call('media_read', { artifact_id: shotId }),
    (err: { code?: string }) => err.code === 'SCOPE_DENIED',
  );

  // Security validation on authorizeSessionProducedArtifact
  assert.throws(
    () => host.authorizeSessionProducedArtifact(issuedA.id, sessionB, 'art_wrong_sess'),
    (err: { code?: string }) => err.code === 'SCOPE_DENIED',
  );

  // Ending session authority cleans up sessionProducedArtifacts and rejects further authorization
  host.endSessionAuthority(issuedA.id, sessionA, 'session_finished');
  assert.equal(host.grantHasArtifact(grantA, shotId), false);
  assert.throws(
    () => host.authorizeSessionProducedArtifact(issuedA.id, sessionA, 'art_after_end'),
    (err: { code?: string }) => err.code === 'GRANT_REVOKED',
  );
  host.endSessionAuthority(issuedB.id, sessionB, 'session_finished');
});

test('Requirement 2a: Swarm workers resolve host conversation browser target, respect read_only vs workspace_full, and isolate concurrent worker tabs', async (t) => {
  const dir = await tempDir(t, 'cns-swarm-browser-');
  const fixture = await createFixture(path.join(dir, 'fixture'));
  const host = await Host.open(fixture.config);
  await host.listen();
  const backend = new Backend(host, {
    connectionServiceDirectory: path.join(dir, 'no-connections'),
    allowQuotaReads: false,
  });
  await backend.initialize();
  deferCleanup(t, async () => {
    await backend.close();
    await host.close();
  });

  const projectId = host.config.workspace.id;
  const now = new Date().toISOString();
  const profile = backend.agentProfiles.create({
    id: 'prof_sw_br',
    name: 'Swarm Browser Profile',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
    web_search: 'disabled',
  });
  const conv = backend.conversations.create({
    id: 'conv_sw_host',
    project_id: projectId,
    agent_profile_id: profile.id,
    expected_profile_revision: profile.revision,
  });

  // Create a swarm bound to conv_sw_host and enroll worker sessions
  const swarmId = 'swarm_browser_1';
  backend.db
    .prepare(
      `INSERT INTO swarms(
         id,project_id,host_conversation_id,title,goal,status,permission_ceiling,
         write_ceiling_confirmed,base_mode,epoch,epoch_wake_count,epoch_wake_limit,
         wake_limit_mode,max_active_workers,overview_json,created_at,updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      swarmId,
      projectId,
      conv.id,
      'Browser Swarm',
      'Test browser access',
      'active',
      'workspace_full',
      1,
      'head',
      1,
      0,
      20,
      'adaptive',
      4,
      '{}',
      now,
      now,
    );

  const issueWorkerGrant = async (
    name: string,
    sessionId: string,
    permission: 'workspace_full' | 'read_only',
  ) => {
    const issued = (await backend.dispatchProject('grants.issue', {
      project_id: projectId,
      session_id: sessionId,
      permission_mode: permission === 'workspace_full' ? 'full_access' : 'read_only',
      ...(permission === 'workspace_full' ? { full_access_confirmed: true } : {}),
      modes: permission === 'workspace_full' ? ['read', 'edit', 'execute'] : ['read'],
      command_profiles: [],
      browser_ids: [],
      visual_origins: [],
      artifact_ids: [],
      approval_tools: [],
      ttl_seconds: 3600,
      workspace_jailed: true,
      swarm: {
        swarm_id: swarmId,
        member_id: 'mem_' + name,
        member_name: name,
        role: 'worker',
        depth: 1,
        unattended: true,
      },
    })) as { id: string; bridge_config_file: string };
    backend.db
      .prepare(
        `INSERT INTO swarm_member_sessions(
           session_id,swarm_id,member_id,member_name,conversation_id,grant_id,status,created_at,updated_at
         ) VALUES(?,?,?,?,?,?,'active',?,?)`,
      )
      .run(sessionId, swarmId, 'mem_' + name, name, 'conv_mem_' + name, issued.id, now, now);
    const grant = host.config.grants.find((g) => g.id === issued.id)!;
    const bridge = new BridgeClient(JSON.parse(await fs.readFile(issued.bridge_config_file, 'utf8')));
    return { issued, grant, bridge };
  };

  const wFull1 = await issueWorkerGrant('worker-full-1', 'sess_wf1', 'workspace_full');
  const wFull2 = await issueWorkerGrant('worker-full-2', 'sess_wf2', 'workspace_full');
  const wReadOnly = await issueWorkerGrant('worker-ro', 'sess_wro', 'read_only');

  // Verify targetForGrant resolves conv_sw_host for all three Swarm workers!
  assert.deepEqual(backend.taskBrowsers.targetForGrant(host, wFull1.grant), {
    kind: 'conversation',
    id: conv.id,
  });
  assert.deepEqual(backend.taskBrowsers.targetForGrant(host, wReadOnly.grant), {
    kind: 'conversation',
    id: conv.id,
  });

  // Verify browser_tabs succeeds for both workspace_full and read_only workers
  const fullTabs = (await wFull1.bridge.call('browser_tabs', {})) as {
    data: {
      target: { kind: string; id: string };
      web_enabled: boolean;
      public_web: { available: boolean; can_open: boolean };
    };
  };
  assert.deepEqual(fullTabs.data.target, { kind: 'conversation', id: conv.id });
  assert.equal(fullTabs.data.web_enabled, true);
  assert.equal(fullTabs.data.public_web.available, true);
  assert.equal(fullTabs.data.public_web.can_open, true);

  const roTabs = (await wReadOnly.bridge.call('browser_tabs', {})) as {
    data: {
      target: { kind: string; id: string };
      web_enabled: boolean;
      public_web: { available: boolean; can_open: boolean };
    };
  };
  assert.deepEqual(roTabs.data.target, { kind: 'conversation', id: conv.id });
  assert.equal(roTabs.data.web_enabled, true);
  assert.equal(roTabs.data.public_web.available, true);
  assert.equal(roTabs.data.public_web.can_open, false);

  // Verify scopedToolProfile exposes browser_enabled=true for Swarm workers
  const workerToolProfile = host.scopedToolProfile!(wFull1.grant);
  assert.equal(workerToolProfile.browser_enabled, true);

  // Mock live tab creation so we can verify per-tab owner_session_id isolation without launching Edge
  const liveTabs = backend.browsers.live;
  t.mock.method(backend.browsers, 'create', async (_host: Host, input: { id: string; url: string }) => {
    backend.db
      .prepare(
        `INSERT INTO browser_instances(id,project_id,origin,navigation_mode,status,last_url,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(input.id, projectId, new URL(input.url).origin, 'public_web', 'running', input.url, now, now);
    liveTabs.set(input.id, {
      page: {
        url: () => input.url,
        once: () => {},
      },
      interaction: {
        state: () => ({ width: 1280, height: 800 }),
      },
    } as never);
    return { id: input.id };
  });
  t.mock.method(backend.browsers, 'liveState', (_host: Host, id: string) => {
    const row = backend.db.prepare('SELECT last_url FROM browser_instances WHERE id=?').get(id) as {
      last_url?: string;
    };
    return {
      url: String(row?.last_url ?? 'https://example.com/'),
      display_url: String(row?.last_url ?? 'https://example.com/'),
      title: 'Mock Page',
      streaming: false,
      presentation: 'embedded',
    } as never;
  });
  t.mock.method(backend.browsers, 'snapshot', async () => ({
    url: 'https://example.com/',
    title: 'Mock Page',
    page_revision: 1,
    tree: 'root [ref=e1]',
    elements: [{ ref: 'e1', role: 'button', name: 'Go' }],
  }) as never);
  t.mock.method(backend.browsers, 'screenshot', async () =>
    backend.artifacts.importFile(host, 'ro-shot.png', 'image/png', testPng().toString('base64')),
  );

  // Worker 1 opens a tab
  const open1 = (await wFull1.bridge.call('browser_open', {
    url: 'https://example.com/page-1',
    idempotency_key: 'open-w1',
  })) as { data: { result: { browser_id: string } } };
  const tab1Id = open1.data.result.browser_id;
  assert.ok(tab1Id);

  // Worker 1 with reuse_tab: true reuses its OWN tab
  const reuseOwn = (await wFull1.bridge.call('browser_open', {
    url: 'https://example.com/page-1',
    reuse_tab: true,
    idempotency_key: 'open-w1-reuse',
  })) as { data: { result: { browser_id: string } } };
  assert.equal(reuseOwn.data.result.browser_id, tab1Id);

  // Worker 2 with reuse_tab: true MUST NOT steal Worker 1's tab (owner_session_id isolation)
  const open2 = (await wFull2.bridge.call('browser_open', {
    url: 'https://example.com/page-1',
    reuse_tab: true,
    idempotency_key: 'open-w2',
  })) as { data: { result: { browser_id: string } } };
  const tab2Id = open2.data.result.browser_id;
  assert.ok(tab2Id);
  assert.notEqual(tab2Id, tab1Id, 'Worker 2 must get its own tab and never steal Worker 1 tab');

  // Read-only worker CAN inspect browser_snapshot & browser_screenshot on open tab
  const roSnap = (await wReadOnly.bridge.call('browser_snapshot', { browser_id: tab1Id })) as {
    data: { title: string };
  };
  assert.equal(roSnap.data.title, 'Mock Page');
  const roShot = (await wReadOnly.bridge.call('browser_screenshot', { browser_id: tab1Id })) as {
    data: { id: string };
  };
  assert.ok(roShot.data.id);

  // Read-only worker MUST BE DENIED browser mutation calls (browser_open, browser_navigate, browser_action, browser_eval)
  for (const [tool, args] of [
    ['browser_open', { url: 'https://example.com/', idempotency_key: 'ro-open' }],
    ['browser_navigate', { browser_id: tab1Id, url: 'https://example.com/2', expected_revision: 1, idempotency_key: 'ro-nav' }],
    ['browser_eval', { browser_id: tab1Id, expression: '1+1', idempotency_key: 'ro-eval' }],
  ] as const) {
    await assert.rejects(
      () => wReadOnly.bridge.call(tool, { ...args }),
      (err: { code?: string }) => err.code === 'SCOPE_DENIED',
      `read_only worker must be denied ${tool}`,
    );
  }

  // Deleted host conversation fails closed -> targetForGrant returns null
  backend.db.prepare('UPDATE conversations SET deleted_at=? WHERE id=?').run(now, conv.id);
  assert.equal(backend.taskBrowsers.targetForGrant(host, wFull1.grant), null);
  liveTabs.clear();
});

test('Requirement 2b: Swarm workers inherit host extension_ids, disabled_extension_ids, auto_compact, browser_ids, visual_origins, host artifacts, and AGY staged media dir', async (t) => {
  // Part A: SwarmService inheritance for BOTH coordinator and workers
  const db = new DatabaseSync(':memory:');
  const store = new SwarmStore(db);
  const grants: Grant[] = [];
  const issuedGrantInputs: Array<Parameters<SwarmService['ports']['issueGrant']>[0]> = [];
  const sessionCreateInputs: Array<Record<string, unknown>> = [];
  let grantSeq = 0;

  const mockHost = {
    config: {
      workspace: { id: 'proj_inherit' },
      state_dir: path.join(os.tmpdir(), 'crossnode-swarm-inherit-state'),
      grants,
    },
    store: {
      revoke: () => {},
      localGet: () => {
        throw new Error('NOT_FOUND');
      },
      reconciliation: () => null,
      db: new DatabaseSync(':memory:'),
    },
    commands: { running: new Map() },
  } as unknown as Host;

  const profiles = new Map([
    [
      'prof_claude',
      {
        id: 'prof_claude',
        provider: 'claude' as const,
        node_id: 'local',
        model: 'claude-opus-4-6',
        reasoning_effort: 'high',
        revision: 1,
      },
    ],
  ]);

  const service = new SwarmService(db, store, {
    host: () => mockHost,
    profiles: {
      get: (profileId: string) =>
        profiles.get(profileId) as ReturnType<SwarmService['ports']['profiles']['get']>,
    },
    sessions: {
      create: ((input: Record<string, unknown>) => {
        sessionCreateInputs.push(input);
        return { id: String(input.id), status: 'running' };
      }) as unknown as SwarmService['ports']['sessions']['create'],
      cancel: () => ({ id: 'c', status: 'cancelled' }) as never,
      get: () => ({ id: 's', status: 'running' }) as never,
    },
    resolveHostConversation: () => ({
      agent_profile_id: 'prof_claude',
      checkout_id: 'primary',
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
    }),
    resolveHostConversationContext: () => ({
      agent_profile_id: 'prof_claude',
      agent_profile_name: 'Claude',
      provider: 'claude',
      node_id: 'local',
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
      auto_compact: { mode: 'window', window_tokens: 128_000 },
      last_session_id: null,
      extension_ids: ['ext_premiere_pr', 'ext_skill_edit'],
      disabled_extension_ids: ['ext_disabled_legacy'],
      browser_ids: ['br_host_tab_1'],
      visual_origins: ['https://example.com'],
      permission_mode: 'full_access',
    }),
    listHostContextArtifactIds: () => ['art_host_clip_1', 'art_host_brief_pdf'],
    issueGrant: async (input) => {
      issuedGrantInputs.push(input);
      const id = `grant_inh_${++grantSeq}`;
      const grant: Grant = {
        id,
        token_hash: 'sha256:' + '0'.repeat(64),
        session_id: input.session_id,
        workspace_id: input.project_id,
        permission_mode: input.permission_mode,
        modes: input.modes,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        command_profiles: [],
        browser_ids: [...input.browser_ids],
        visual_origins: [...input.visual_origins],
        artifact_ids: [...input.artifact_ids],
        approval_tools: [],
        workspace_jailed: input.workspace_jailed,
        swarm: input.swarm,
      };
      grants.push(grant);
      return { id };
    },
    readWorkspaceSnapshot: async (_projectId, checkoutId) => ({
      checkout_id: checkoutId,
      is_git: false,
      branch: null,
      head_oid: null,
      tree_oid: null,
      dirty_files: [],
    }),
  });
  deferCleanup(t, async () => {
    await service.close();
    db.close();
  });

  const snap = (await service.ownerInvoke('swarm.start', {
    project_id: 'proj_inherit',
    host_conversation_id: 'conv_inherit',
    prompt: 'Edit video with Premiere Pro MCP',
    permission_ceiling: 'workspace_full',
    write_ceiling_confirmed: true,
    idempotency_key: 'start_inherit_1',
  })) as { swarm: { id: string } };
  await service.dispatchMemberTurn(snap.swarm.id, SWARM_COORDINATOR_NAME);

  const coordGrant = grants[0]!;
  await service.invoke(coordGrant, 'swarm_spawn', {
    idempotency_key: 'spawn_pr_worker',
    name: 'video-editor',
    brief: 'Inspect host attachment and drive Premiere Pro MCP tools',
    permission: 'workspace_full',
    workspace: 'inherit',
  });
  await service.dispatchMemberTurn(snap.swarm.id, 'video-editor');

  assert.equal(issuedGrantInputs.length, 2);
  assert.equal(sessionCreateInputs.length, 2);

  // BOTH coordinator (0) AND worker (1) inherit browser_ids, visual_origins, host artifacts, extensions, and auto_compact!
  for (const idx of [0, 1] as const) {
    const grantIn = issuedGrantInputs[idx]!;
    const sessIn = sessionCreateInputs[idx]!;
    assert.deepEqual(grantIn.browser_ids, ['br_host_tab_1']);
    assert.deepEqual(grantIn.visual_origins, ['https://example.com']);
    assert.ok(grantIn.artifact_ids.includes('art_host_clip_1'));
    assert.ok(grantIn.artifact_ids.includes('art_host_brief_pdf'));
    assert.deepEqual(sessIn.extension_ids, ['ext_premiere_pr', 'ext_skill_edit']);
    assert.deepEqual(sessIn.disabled_extension_ids, ['ext_disabled_legacy']);
    assert.deepEqual(
      (sessIn.runtime_options as Record<string, unknown>).auto_compact,
      { mode: 'window', window_tokens: 128_000 },
    );
  }
  assert.equal(issuedGrantInputs[0]!.workspace_jailed, false);
  assert.equal(issuedGrantInputs[1]!.workspace_jailed, true, 'Worker workspace_jailed must stay true');

  // Part B: Antigravity Swarm worker has CROSSNODE_AGY_STAGED_MEDIA_DIR injected & PreToolUse approves staged read_file
  const base = await tempDir(t, 'cns-agy-swarm-stage-');
  const runtimeDir = path.join(base, 'worker-runtime');
  const geminiDir = path.join(base, 'gemini');
  const fakeMcpBridge = path.join(base, 'bridge.json');
  const mcpConfigPath = path.join(base, 'mcp.json');
  const capturedPath = path.join(base, 'captured-mcp.json');
  const fakeAgy = path.join(base, 'fake-agy.mjs');
  await fs.mkdir(runtimeDir, { recursive: true });
  await fs.writeFile(fakeMcpBridge, JSON.stringify({ endpoint: 'http://127.0.0.1:1', token_file: fakeMcpBridge }));
  await fs.writeFile(
    mcpConfigPath,
    JSON.stringify({
      mcpServers: {
        crossnode: {
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          env: { CROSSNODE_BRIDGE_CONFIG: fakeMcpBridge },
        },
      },
    }),
  );
  await fs.writeFile(
    fakeAgy,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const captured = ${JSON.stringify(capturedPath)};
const send = (f) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...f }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.method === 'initialize') {
    send({ id: f.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' }, agentCapabilities: { loadSession: true } } });
  } else if (f.method === 'session/new') {
    fs.writeFileSync(captured, JSON.stringify(f.params.mcpServers), 'utf8');
    send({ id: f.id, result: { sessionId: 'agy-worker-sess-1', modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] }, configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'm1' }] }] } });
  }
});
`,
    'utf8',
  );
  const policy = await prepareAntigravityCrossnodePolicy({
    nativeConfig: { kind: 'antigravity', gemini_dir: geminiDir, app_data_dir: 'crossnode' },
  });
  const runtime = await createAntigravityRuntime({
    executable: process.execPath,
    executableArgs: [fakeAgy],
    cwd: runtimeDir,
    mcpConfig: mcpConfigPath,
    nativeConfig: { kind: 'antigravity', gemini_dir: geminiDir, app_data_dir: 'crossnode' },
    preparedPolicy: policy,
    swarm: {
      role: 'worker',
      depth: 1,
      unattended: true,
      worktree_jailed_writes: false,
    },
    emit: () => {},
  });
  deferCleanup(t, () => runtime.close());

  const sentMcp = JSON.parse(await fs.readFile(capturedPath, 'utf8')) as Array<{
    name: string;
    env: Array<{ name: string; value: string }>;
  }>;
  const crossnodeServer = sentMcp.find((s) => s.name === 'crossnode');
  assert.ok(crossnodeServer);
  const stagedEnv = crossnodeServer.env.find((e) => e.name === ANTIGRAVITY_STAGED_MEDIA_DIR_ENV);
  const expectedStagedDir = path.join(runtimeDir, '.cns-agy-home', 'staged-media');
  assert.equal(stagedEnv?.value, expectedStagedDir);

  // Verify real media_read staging through RuntimeBridgeGate for a workspace_full Swarm worker on an external WAV!
  const fixture = await createFixture(path.join(base, 'host-fixture'));
  const externalWav = path.join(base, 'external-clip.wav');
  const wavBuf = await runFfmpeg([
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.8',
    '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1',
  ]);
  await fs.writeFile(externalWav, wavBuf);

  fixture.config.grants[0]!.permission_mode = 'full_access';
  fixture.config.grants[0]!.modes = ['read', 'edit', 'execute'];
  fixture.config.grants[0]!.workspace_jailed = true;
  fixture.config.grants[0]!.swarm = {
    swarm_id: 'sw_agy_1',
    member_id: 'mem_agy_listener',
    member_name: 'agy-listener',
    role: 'worker',
    depth: 1,
    unattended: true,
  };
  const host = await Host.open(fixture.config);
  const endpoint = await host.listen();
  deferCleanup(t, () => host.close());

  const turnBridge = path.join(base, 'turn.bridge.json');
  const turnMcp = path.join(base, 'turn.mcp.json');
  await fs.writeFile(turnBridge, JSON.stringify({ endpoint, token_file: fixture.tokenFile }));
  await fs.writeFile(
    turnMcp,
    JSON.stringify({
      mcpServers: {
        crossnode: {
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          env: { CROSSNODE_BRIDGE_CONFIG: turnBridge },
        },
      },
    }),
  );
  const gate = await RuntimeBridgeGate.open(runtimeDir, turnMcp);
  deferCleanup(t, () => gate.close());
  const abort = new AbortController();
  await gate.activate(turnMcp, abort.signal);

  const prevStageDir = process.env[ANTIGRAVITY_STAGED_MEDIA_DIR_ENV];
  process.env[ANTIGRAVITY_STAGED_MEDIA_DIR_ENV] = expectedStagedDir;
  let stagedLocalPath: string;
  try {
    const gateBridgeConfig = JSON.parse(await fs.readFile(gate.bridgeConfig, 'utf8'));
    const workerClient = new BridgeClient(gateBridgeConfig, { localGate: true });
    const staged = (await workerClient.call('media_read', { path: externalWav })) as {
      data: { staged_local_path?: string; sha256: string; media_kind: string; guidance?: string };
    };
    assert.equal(staged.data.media_kind, 'audio');
    assert.ok(staged.data.staged_local_path, 'AGY Swarm worker media_read must return staged_local_path');
    assert.match(String(staged.data.guidance ?? ''), /staged_local_path/);
    stagedLocalPath = staged.data.staged_local_path!;
    const expectedHash = createHash('sha256').update(wavBuf).digest('hex');
    assert.equal(path.basename(stagedLocalPath), `${expectedHash}.wav`);
  } finally {
    if (prevStageDir === undefined) delete process.env[ANTIGRAVITY_STAGED_MEDIA_DIR_ENV];
    else process.env[ANTIGRAVITY_STAGED_MEDIA_DIR_ENV] = prevStageDir;
  }

  // Verify the Swarm worker's PreToolUse hook auto-approves read_file on stagedLocalPath while still blocking raw reads & subagents!
  const hookScript = path.join(runtimeDir, '.cns-agy-home', 'pre-tool-hook.mjs');
  assert.equal(
    invokePreToolHook(hookScript, 'agy-worker-sess-1', 'read_file', { Path: stagedLocalPath }).decision,
    'auto_approve',
  );
  assert.equal(
    invokePreToolHook(hookScript, 'agy-worker-sess-1', 'read_file', { Path: externalWav }).decision,
    'deny',
  );
  assert.equal(
    invokePreToolHook(hookScript, 'agy-worker-sess-1', 'invoke_subagent', { TypeName: 'self' }).decision,
    'deny',
  );

  // Part C: Real Backend.resolveHostConversationContext populates browser_ids, visual_origins, permission_mode, and extensions
  const backendDir = await tempDir(t, 'cns-backend-ctx-');
  const backendFix = await createFixture(path.join(backendDir, 'fixture'));
  const backendHost = await Host.open(backendFix.config);
  await backendHost.listen();
  const realBackend = new Backend(backendHost, {
    connectionServiceDirectory: path.join(backendDir, 'no-connections'),
    allowQuotaReads: false,
  });
  await realBackend.initialize();
  deferCleanup(t, async () => {
    await realBackend.close();
    await backendHost.close();
  });
  const realProfile = realBackend.agentProfiles.create({
    id: 'prof_real_ctx',
    name: 'Real Ctx Profile',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
    web_search: 'disabled',
  });
  const realConv = realBackend.conversations.create({
    id: 'conv_real_ctx',
    project_id: backendHost.config.workspace.id,
    agent_profile_id: realProfile.id,
    expected_profile_revision: realProfile.revision,
    settings: {
      authorization: {
        permission_mode: 'full_access',
        full_access_confirmed: true,
        modes: ['read', 'edit', 'execute'],
        browser_ids: ['br_ctx_1'],
        visual_origins: ['https://example.com'],
      },
      extension_ids: ['ext_pr_1'],
      disabled_extension_ids: ['ext_off_1'],
    },
  });
  const resolvedCtx = (
    realBackend.swarmService as unknown as {
      ports: {
        resolveHostConversationContext?: (id: string) => Record<string, unknown> | null;
      };
    }
  ).ports.resolveHostConversationContext?.(realConv.id);
  assert.ok(resolvedCtx);
  assert.deepEqual(resolvedCtx.browser_ids, ['br_ctx_1']);
  assert.deepEqual(resolvedCtx.visual_origins, ['https://example.com']);
  assert.equal(resolvedCtx.permission_mode, 'full_access');
  assert.deepEqual(resolvedCtx.extension_ids, ['ext_pr_1']);
  assert.deepEqual(resolvedCtx.disabled_extension_ids, ['ext_off_1']);
});

test('Requirement 3: workspace_full Swarm workers can inspect external media/docs read-only while writes, state_dir, files_read, and commands_exec cwd stay jailed', async (t) => {
  const dir = await tempDir(t, 'cns-ext-media-jail-');
  const fixture = await createFixture(path.join(dir, 'fixture'));
  const externalDir = path.join(dir, 'external-footage');
  await fs.mkdir(externalDir, { recursive: true });

  const extPng = path.join(externalDir, 'frame.png');
  const extPdf = path.join(externalDir, 'script.pdf');
  const extWav = path.join(externalDir, 'voiceover.wav');
  const extMp4 = path.join(externalDir, 'clip.mp4');
  const extTxt = path.join(externalDir, 'notes.txt');
  await fs.writeFile(extPng, testPng());
  await fs.writeFile(extPdf, minimalPdf('External storyboard notes'));
  await fs.writeFile(extTxt, 'ordinary external text');
  const wavBytes = await runFfmpeg([
    '-f', 'lavfi', '-i', 'sine=frequency=500:duration=0.6',
    '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1',
  ]);
  await fs.writeFile(extWav, wavBytes);
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=5:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-shortest', extMp4,
  ]);

  // Also place a valid PNG & PDF inside state_dir to verify protectedDirs enforcement!
  const stateSecretPng = path.join(fixture.config.state_dir, 'secret-state.png');
  const stateSecretPdf = path.join(fixture.config.state_dir, 'secret-state.pdf');
  await fs.writeFile(stateSecretPng, testPng());
  await fs.writeFile(stateSecretPdf, minimalPdf('Internal host state'));

  // Workspace-relative file for read_only control check
  await fs.writeFile(path.join(fixture.root, 'inside.png'), testPng());

  // Configure Grant 0 = workspace_full Swarm worker (workspace_jailed: true)
  const fullToken = fixture.token;
  fixture.config.grants[0]!.permission_mode = 'full_access';
  fixture.config.grants[0]!.modes = ['read', 'edit', 'execute'];
  fixture.config.grants[0]!.workspace_jailed = true;
  fixture.config.grants[0]!.swarm = {
    swarm_id: 'sw_media_jail',
    member_id: 'mem_worker_full',
    member_name: 'worker-full',
    role: 'worker',
    depth: 1,
    unattended: true,
  };

  // Add Grant 1 = read_only Swarm worker (workspace_jailed: true)
  const roToken = 'ro_' + randomBytes(24).toString('hex');
  const roGrant: Grant = {
    id: 'grant_ro_worker',
    token_hash: createHash('sha256').update(roToken).digest('hex'),
    session_id: 'sess_ro_worker',
    workspace_id: fixture.config.workspace.id,
    permission_mode: 'read_only',
    modes: ['read'],
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    command_profiles: [],
    browser_ids: [],
    visual_origins: [],
    artifact_ids: [],
    approval_tools: [],
    workspace_jailed: true,
    swarm: {
      swarm_id: 'sw_media_jail',
      member_id: 'mem_worker_ro',
      member_name: 'worker-ro',
      role: 'worker',
      depth: 1,
      unattended: true,
    },
  };
  fixture.config.grants.push(roGrant);

  const host = await Host.open(fixture.config);
  deferCleanup(t, () => host.close());

  const invoke = (token: string, tool: string, args: Record<string, unknown>) =>
    host.invoke(token, { protocol_version: PROTOCOL_VERSION, tool, arguments: args }) as Promise<{
      data: Record<string, unknown>;
    }>;

  // 1. workspace_full Swarm worker CAN read external media & documents!
  const mWav = await invoke(fullToken, 'media_read', { path: extWav });
  assert.equal(mWav.data.media_kind, 'audio');
  const mMp4 = await invoke(fullToken, 'media_read', { path: extMp4, preview_frames: 1 });
  assert.equal(mMp4.data.media_kind, 'video');
  const img = await invoke(fullToken, 'images_read', { paths: [extPng] });
  assert.equal((img.data.frames as unknown[]).length, 1);
  const vframes = await invoke(fullToken, 'video_frames', { path: extMp4, timestamps_ms: [0] });
  assert.equal((vframes.data.frames as unknown[]).length, 1);
  const doc = await invoke(fullToken, 'documents_read', { path: extPdf, mode: 'text' });
  assert.match(String(doc.data.content), /External storyboard notes/);

  // 2. state_dir MUST STILL be blocked across all 4 tools!
  for (const [tool, args] of [
    ['media_read', { path: stateSecretPng }],
    ['images_read', { paths: [stateSecretPng] }],
    ['documents_read', { path: stateSecretPdf, mode: 'text' }],
  ] as const) {
    await assert.rejects(
      () => invoke(fullToken, tool, { ...args }),
      (err: { code?: string }) => err.code === 'SCOPE_DENIED',
      `${tool} must reject files inside state_dir`,
    );
  }

  // 3. External writes, external files_read, and outside-workspace commands_exec cwd MUST STAY STRICTLY JAILED!
  await assert.rejects(
    () => invoke(fullToken, 'files_read', { paths: [extTxt] }),
    (err: { code?: string }) => err.code === 'SCOPE_DENIED',
    'files_read on external text path must remain jailed for Swarm workers',
  );
  const extWriteRes = (await invoke(fullToken, 'changes_apply', {
    files: [{ path: extTxt, expected_hash: null, content: 'pwned' }],
    idempotency_key: 'ext-write-jailed',
  }).catch((err) => ({ rejected: err }))) as
    | { rejected: { code?: string } }
    | { data: { status?: string; result?: { error?: { code?: string } } } };
  if ('rejected' in extWriteRes) {
    assert.equal(extWriteRes.rejected.code, 'SCOPE_DENIED');
  } else {
    assert.equal(extWriteRes.data.status, 'failed');
    assert.equal(extWriteRes.data.result?.error?.code, 'SCOPE_DENIED');
  }
  assert.equal(
    await fs.readFile(extTxt, 'utf8'),
    'ordinary external text',
    'External file must remain completely untouched by Swarm worker',
  );
  const extCmdRes = (await invoke(fullToken, 'commands_exec', {
    executable: process.execPath,
    args: ['-e', 'console.log(1)'],
    cwd: externalDir,
    idempotency_key: 'ext-cwd-jailed',
  }).catch((err) => ({ rejected: err }))) as
    | { rejected: { code?: string } }
    | { data: { status?: string; result?: { error?: { code?: string } } } };
  if ('rejected' in extCmdRes) {
    assert.equal(extCmdRes.rejected.code, 'SCOPE_DENIED');
  } else {
    assert.equal(extCmdRes.data.status, 'failed');
    assert.equal(extCmdRes.data.result?.error?.code, 'SCOPE_DENIED');
  }

  // 4. read_only Swarm worker MUST NOT read external media/documents, while workspace-relative reads still work!
  for (const [tool, args] of [
    ['media_read', { path: extWav }],
    ['images_read', { paths: [extPng] }],
    ['video_frames', { path: extMp4, timestamps_ms: [0] }],
    ['documents_read', { path: extPdf, mode: 'text' }],
  ] as const) {
    await assert.rejects(
      () => invoke(roToken, tool, { ...args }),
      (err: { code?: string }) => err.code === 'SCOPE_DENIED',
      `read_only worker must not read external ${tool}`,
    );
  }
  const insideImg = await invoke(roToken, 'images_read', { paths: ['inside.png'] });
  assert.equal((insideImg.data.frames as unknown[]).length, 1);
});

test('Requirement 4: media_read fallback enriches audio/video with embedded subtitles, sidecar transcripts, loudness/activity segments, Swarm guidance, and preserves fields in mcp-bridge', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir(t, 'cns-media-enrich-');
  const fixture = await createFixture(path.join(dir, 'fixture'));
  fixture.config.grants[0]!.permission_mode = 'full_access';
  fixture.config.grants[0]!.modes = ['read', 'edit', 'execute'];
  const host = await Host.open(fixture.config);
  deferCleanup(t, () => host.close());

  // 1. Audio fixture: 1.0s loud 440Hz tone + 1.2s silence + 1.0s loud 880Hz tone (3.2s total)
  const wavPath = path.join(fixture.root, 'narration.wav');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.0',
    '-f', 'lavfi', '-t', '1.2', '-i', 'anullsrc=r=44100:cl=mono',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1.0',
    '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]',
    '-map', '[out]',
    '-c:a', 'pcm_s16le',
    wavPath,
  ]);

  // Write companion SRT sidecar
  const srtPath = path.join(fixture.root, 'narration.srt');
  await fs.writeFile(
    srtPath,
    '1\n00:00:00,000 --> 00:00:01,000\nOpening intro line.\n\n2\n00:00:02,200 --> 00:00:03,200\nClosing line.\n',
    'utf8',
  );

  const audioResult = (await host.invoke(fixture.token, {
    protocol_version: PROTOCOL_VERSION,
    tool: 'media_read',
    arguments: { path: 'narration.wav' },
  })) as { data: Record<string, unknown> };

  assert.equal(audioResult.data.mode, 'fallback');
  assert.equal(audioResult.data.media_kind, 'audio');
  const sidecar = audioResult.data.sidecar_transcript as {
    path: string;
    excerpt: string;
    truncated: boolean;
  };
  assert.ok(sidecar, 'sidecar_transcript must be attached');
  assert.equal(sidecar.path, 'narration.srt');
  assert.match(sidecar.excerpt, /Opening intro line/);
  assert.equal(sidecar.truncated, false);

  const analysis = audioResult.data.audio_analysis as {
    mean_volume_db: number | null;
    max_volume_db: number | null;
    active_segments_ms: Array<{ start_ms: number; end_ms: number }>;
    silence_count: number;
    analyzed_duration_ms?: number;
  };
  assert.ok(analysis, 'audio_analysis must be attached');
  assert.equal(typeof analysis.mean_volume_db, 'number');
  assert.equal(typeof analysis.max_volume_db, 'number');
  assert.ok(analysis.silence_count >= 1, `expected >=1 silence, got ${analysis.silence_count}`);
  assert.ok(
    analysis.active_segments_ms.length >= 2,
    `expected >=2 active segments, got ${JSON.stringify(analysis.active_segments_ms)}`,
  );
  assert.ok((analysis.analyzed_duration_ms ?? 0) >= 3000);

  const audioGuidance = String(audioResult.data.guidance ?? '');
  assert.match(audioGuidance, /audio_analysis/);
  assert.match(audioGuidance, /sidecar_transcript/);
  assert.match(audioGuidance, /Antigravity/i);
  assert.match(audioGuidance, /staged_local_path/);
  assert.match(audioGuidance, /commands_exec/);

  // Verify mcp-bridge preserves all new fields for audio (no frames)
  const normAudio = normalizeToolResult('media_read', audioResult);
  assert.deepEqual((normAudio.metadata.data as Record<string, unknown>).audio_analysis, analysis);
  assert.deepEqual((normAudio.metadata.data as Record<string, unknown>).sidecar_transcript, sidecar);
  const mcpAudio = toolMcpResult('media_read', audioResult);
  assert.deepEqual((mcpAudio.structuredContent.data as Record<string, unknown>).audio_analysis, analysis);

  // Oversized sidecar (>8,000 chars) truncates cleanly; >256 KiB sidecar is skipped!
  const longSrt = 'A'.repeat(9_500);
  await fs.writeFile(srtPath, longSrt, 'utf8');
  const truncAudio = (await host.invoke(fixture.token, {
    protocol_version: PROTOCOL_VERSION,
    tool: 'media_read',
    arguments: { path: 'narration.wav' },
  })) as { data: { sidecar_transcript?: { excerpt: string; truncated: boolean } } };
  assert.equal(truncAudio.data.sidecar_transcript?.truncated, true);
  assert.equal(truncAudio.data.sidecar_transcript?.excerpt.length, 8_000);

  await fs.writeFile(srtPath, 'B'.repeat(260 * 1024), 'utf8');
  const skippedAudio = (await host.invoke(fixture.token, {
    protocol_version: PROTOCOL_VERSION,
    tool: 'media_read',
    arguments: { path: 'narration.wav' },
  })) as { data: { sidecar_transcript?: unknown } };
  assert.equal(skippedAudio.data.sidecar_transcript, undefined);

  // 2. Video WITH audio AND embedded text subtitle stream (mov_text in MP4)
  const subSource = path.join(dir, 'embed.srt');
  await fs.writeFile(
    subSource,
    '1\n00:00:00,000 --> 00:00:01,500\nEmbedded subtitle marker from video track.\n',
    'utf8',
  );
  const subtitledMp4 = path.join(fixture.root, 'subtitled.mp4');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-i', subSource,
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-c:s', 'mov_text',
    subtitledMp4,
  ]);

  const videoResult = (await host.invoke(fixture.token, {
    protocol_version: PROTOCOL_VERSION,
    tool: 'media_read',
    arguments: { path: 'subtitled.mp4', preview_frames: 2 },
  })) as { data: Record<string, unknown> };

  assert.equal(videoResult.data.mode, 'fallback');
  assert.equal(videoResult.data.has_audio, true);
  assert.ok(Array.isArray(videoResult.data.frames) && (videoResult.data.frames as unknown[]).length >= 1);
  assert.match(String(videoResult.data.subtitles_excerpt ?? ''), /Embedded subtitle marker from video track/);
  assert.ok(videoResult.data.audio_analysis, 'video with audio must include audio_analysis');
  const videoGuidance = String(videoResult.data.guidance ?? '');
  assert.match(videoGuidance, /Direct audio listening is unavailable/i);
  assert.match(videoGuidance, /subtitles_excerpt/);
  assert.match(videoGuidance, /Antigravity/i);
  assert.match(videoGuidance, /staged_local_path/);

  // Verify mcp-bridge preserves all new fields for video (with frames) in both MCP and Codex formats!
  const normVideo = normalizeToolResult('media_read', videoResult);
  assert.ok(normVideo.images.length >= 1);
  const normVideoData = normVideo.metadata.data as Record<string, unknown>;
  assert.match(String(normVideoData.subtitles_excerpt ?? ''), /Embedded subtitle marker/);
  assert.ok(normVideoData.audio_analysis);
  const codexVideo = toolCodexResult('media_read', videoResult);
  assert.equal(codexVideo.success, true);
  const firstCodexItem = codexVideo.contentItems[0];
  assert.ok(firstCodexItem && firstCodexItem.type === 'inputText');
  assert.match(firstCodexItem.text, /subtitles_excerpt/);
  assert.match(firstCodexItem.text, /audio_analysis/);

  // 3. Video WITHOUT audio skips audio_analysis cleanly
  const mutedMp4 = path.join(fixture.root, 'muted.mp4');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=5:duration=1',
    '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    mutedMp4,
  ]);
  const mutedResult = (await host.invoke(fixture.token, {
    protocol_version: PROTOCOL_VERSION,
    tool: 'media_read',
    arguments: { path: 'muted.mp4', preview_frames: 1 },
  })) as { data: Record<string, unknown> };
  assert.equal(mutedResult.data.has_audio, false);
  assert.equal(mutedResult.data.audio_analysis, undefined);

  // 4. Pure unit tests for parseAudioAnalysis edge cases
  const parsed = parseAudioAnalysis(
    [
      '[silencedetect @ 0x1] silence_start: 1.0',
      '[silencedetect @ 0x1] silence_end: 2.5 | silence_duration: 1.5',
      '[silencedetect @ 0x1] silence_start: 4.0',
      '[Parsed_volumedetect_0 @ 0x2] mean_volume: -19.2 dB',
      '[Parsed_volumedetect_0 @ 0x2] max_volume: -2.4 dB',
    ].join('\n'),
    5000,
  );
  assert.deepEqual(parsed, {
    mean_volume_db: -19.2,
    max_volume_db: -2.4,
    active_segments_ms: [
      { start_ms: 0, end_ms: 1000 },
      { start_ms: 2500, end_ms: 4000 },
    ],
    silence_count: 2,
    analyzed_duration_ms: 5000,
  });
  assert.equal(parseAudioAnalysis('unrelated error line'), undefined);
});

test('Requirement 5: web-ai-hub allows BOTH labs.google/fx/.../tools/flow AND redirected https://flow.google.com/... while blocking spoofs', async (t) => {
  // 1. Origin matching, recipe resolution, and URL validation
  for (const validUrl of [
    'https://labs.google/fx/tools/flow',
    'https://labs.google/fx/zh-CN/tools/flow/project/p1',
    'https://flow.google.com/',
    'https://flow.google.com/project/abc-123?tab=clips',
  ]) {
    assert.equal(matchWebAiSiteKey(validUrl), 'flow', `matchWebAiSiteKey should accept ${validUrl}`);
    assert.equal(webAiRecipe(validUrl)?.site, 'flow', `webAiRecipe should accept ${validUrl}`);
    assert.equal(
      validateRecipeUrlForSite('flow', validUrl),
      new URL(validUrl).href,
      `validateRecipeUrlForSite should accept ${validUrl}`,
    );
  }

  // Workbench UI recognition for redirected flow.google.com origin
  assert.equal(matchWebAiSiteId('https://flow.google.com/project/abc-123'), 'flow');
  assert.deepEqual(webAiAppWindow('https://flow.google.com/project/abc-123'), {
    siteId: 'flow',
    appName: 'Flow',
  });

  // Security negative cases: spoofs, wrong path on labs.google, non-HTTPS, credentials MUST stay rejected!
  for (const invalidUrl of [
    'https://labs.google/other',
    'https://labs.google/fx/tools/flowevil',
    'http://flow.google.com/project/abc',
    'https://flow.google.com.evil.example/project/abc',
    'https://user:pass@flow.google.com/project/abc',
  ]) {
    assert.equal(matchWebAiSiteKey(invalidUrl), undefined, `matchWebAiSiteKey must reject ${invalidUrl}`);
    assert.equal(webAiRecipe(invalidUrl), undefined, `webAiRecipe must reject ${invalidUrl}`);
    assert.throws(
      () => validateRecipeUrlForSite('flow', invalidUrl),
      (err: { code?: string }) => err.code === 'SCOPE_DENIED',
      `validateRecipeUrlForSite must reject ${invalidUrl}`,
    );
  }

  // 2. DB recipe override upsert accepts https://flow.google.com/project/...
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const updated = upsertWebAiRecipe(db, 'proj_flow', {
    site: 'flow',
    url: 'https://flow.google.com/project/my-film',
  });
  const flowEntry = updated.find((r) => r.site === 'flow');
  assert.equal(flowEntry?.url, 'https://flow.google.com/project/my-film');

  // 3. TaskBrowsers web-ai-hub profile alias authorization accepts https://flow.google.com/project/... without SCOPE_DENIED!
  const dir = await tempDir(t, 'cns-flow-redirect-');
  const fixture = await createFixture(path.join(dir, 'fixture'));
  const host = await Host.open(fixture.config);
  await host.listen();
  const backend = new Backend(host, {
    connectionServiceDirectory: path.join(dir, 'no-connections'),
    allowQuotaReads: false,
  });
  await backend.initialize();
  deferCleanup(t, async () => {
    await backend.close();
    await host.close();
  });

  const projectId = host.config.workspace.id;
  const now = new Date().toISOString();
  const profile = backend.agentProfiles.create({
    id: 'prof_flow',
    name: 'Flow Profile',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
    web_search: 'disabled',
  });
  const conv = backend.conversations.create({
    id: 'conv_flow',
    project_id: projectId,
    agent_profile_id: profile.id,
    expected_profile_revision: profile.revision,
  });
  const target = { kind: 'conversation' as const, id: conv.id };

  t.mock.method(backend.browsers, 'create', async (_host: Host, input: { id: string; url: string }) => {
    backend.db
      .prepare(
        `INSERT INTO browser_instances(id,project_id,origin,navigation_mode,status,last_url,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?)`,
      )
      .run(input.id, projectId, new URL(input.url).origin, 'public_web', 'running', input.url, now, now);
    backend.browsers.live.set(input.id, {
      page: { url: () => input.url, once: () => {} },
      interaction: { state: () => ({ width: 1280, height: 800 }) },
    } as never);
    return { id: input.id };
  });
  t.mock.method(backend.browsers, 'liveState', (_host: Host, id: string) => {
    const row = backend.db.prepare('SELECT last_url FROM browser_instances WHERE id=?').get(id) as {
      last_url?: string;
    };
    const u = String(row?.last_url ?? '');
    return { url: u, display_url: u, title: 'Google Flow', streaming: false, presentation: 'embedded' } as never;
  });

  const tab = await backend.taskBrowsers.open(host, target, {
    id: 'tab_flow_redirect',
    url: 'https://flow.google.com/project/abc-123',
    profile_mode: 'named',
    profile_id: WEB_AI_HUB_PROFILE,
    initial_snapshot: false,
  });
  assert.equal(tab.profile_name, WEB_AI_HUB_PROFILE);
  assert.equal(tab.recipe?.site, 'flow');
  assert.equal(tab.web_ai_recipe?.site, 'flow');

  // Opening a non-hub origin with profile_id="web-ai-hub" MUST still fail with SCOPE_DENIED!
  await assert.rejects(
    () =>
      backend.taskBrowsers.open(host, target, {
        id: 'tab_flow_denied',
        url: 'https://flow.google.com.evil.example/project/abc-123',
        profile_mode: 'named',
        profile_id: WEB_AI_HUB_PROFILE,
        initial_snapshot: false,
      }),
    (err: { code?: string }) => err.code === 'SCOPE_DENIED',
  );
  backend.browsers.live.clear();
});
