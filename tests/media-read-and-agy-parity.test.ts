import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { BrowserAxTracker } from '../packages/coordinator/src/browser-ax.ts';
import { captureSmartScreenshot } from '../packages/coordinator/src/browser-actions.ts';
import { Artifacts } from '../packages/coordinator/src/artifacts.ts';
import { ManagedExtensions } from '../packages/coordinator/src/extensions.ts';
import { SwarmService } from '../packages/coordinator/src/swarm-service.ts';
import { captureToolMediaReceipt } from '../packages/coordinator/src/tool-image-receipts.ts';
import {
  agentToolSchemas,
  PROTOCOL_VERSION,
  toolNames,
  toolSchemas,
  type Grant,
} from '../packages/contracts/src/index.ts';
import {
  ANTIGRAVITY_STAGED_MEDIA_DIR_ENV,
  createAntigravityRuntime,
  prepareAntigravityCrossnodePolicy,
} from '../packages/agent-host/src/antigravity-runtime.ts';
import {
  prepareAntigravityCrossnodeHook,
  prepareAntigravityPrewarmHook,
  writeAntigravitySubagentPolicy,
} from '../packages/agent-host/src/antigravity-subagents.ts';
import { RuntimeBridgeGate } from '../packages/agent-host/src/runtime-bridge-gate.ts';
import { ExtensionRegistry } from '../packages/extensions/src/registry.ts';
import { BridgeClient } from '../packages/mcp-bridge/src/client.ts';
import { normalizeToolResult } from '../packages/mcp-bridge/src/content.ts';
import {
  decorateToolsForClient,
} from '../packages/mcp-bridge/src/tool-diagnostics.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { SwarmStore, SWARM_COORDINATOR_NAME } from '../packages/swarm/src/index.ts';
import { conciseStep } from '../packages/workbench/src/lib-step-presentation.ts';
import { stepView } from '../packages/workbench/src/lib-step-detail.ts';
import { buildSteps, describeTool } from '../packages/workbench/src/lib-steps.ts';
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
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
    }, 20_000);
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

test('Module 1: prewarm fail-closed hook, MIGRATABLE_LEGACY_POLICIES, cross-session media_* spill isolation, and staged media auto-approve', async (t) => {
  const base = await tempDir(t, 'cns-batch1-agy-');
  const cwd = path.join(base, 'runtime');
  const geminiDir = path.join(base, 'gemini');
  const brainRoot = path.join(geminiDir, 'crossnode', 'brain');
  const stagedMediaDir = path.join(cwd, '.cns-agy-home', 'staged-media');

  await fs.mkdir(cwd, { recursive: true });
  // 1. Prewarm fail-closed hook rejects all tools before turn activation configures the hook.
  const prewarm = await prepareAntigravityPrewarmHook(cwd);
  assert.equal(invokePreToolHook(prewarm.hookScript, 'prewarm-conv', 'mcp_crossnode_files_read').decision, 'deny');
  assert.equal(invokePreToolHook(prewarm.hookScript, 'prewarm-conv', 'read_file', { Path: 'x' }).decision, 'deny');

  // 2. Policy migration: new policy + seamless upgrade of both prior Crossnode official policies.
  const policyOpts = { cwd, nativeConfig: { kind: 'antigravity' as const, gemini_dir: geminiDir, app_data_dir: 'crossnode' } };
  const preparedPolicy = await prepareAntigravityCrossnodePolicy(policyOpts);
  const currentPolicy = JSON.parse(await fs.readFile(preparedPolicy.settingsFile, 'utf8')) as {
    toolPermission: string;
    allowNonWorkspaceAccess: boolean;
    permissions: { deny: string[] };
  };
  assert.deepEqual(currentPolicy, {
    toolPermission: 'always-proceed',
    allowNonWorkspaceAccess: true,
    permissions: { deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)'] },
  });

  for (const legacy of [
    {
      toolPermission: 'strict',
      allowNonWorkspaceAccess: false,
      permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)'] },
    },
    {
      toolPermission: 'always-proceed',
      allowNonWorkspaceAccess: false,
      permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)'] },
    },
  ]) {
    await fs.writeFile(preparedPolicy.settingsFile, JSON.stringify(legacy) + '\n', 'utf8');
    await prepareAntigravityCrossnodePolicy(policyOpts);
    const migrated = JSON.parse(await fs.readFile(preparedPolicy.settingsFile, 'utf8')) as typeof currentPolicy;
    assert.deepEqual(migrated, currentPolicy);
  }

  await fs.writeFile(preparedPolicy.settingsFile, JSON.stringify({ toolPermission: 'custom-foreign' }), 'utf8');
  await assert.rejects(
    () => prepareAntigravityCrossnodePolicy(policyOpts),
    (err: unknown) => (err as { code?: string })?.code === 'ANTIGRAVITY_POLICY_CONFLICT',
  );
  // Restore clean policy for runtime test below.
  await fs.unlink(preparedPolicy.settingsFile);
  await prepareAntigravityCrossnodePolicy(policyOpts);

  // 3. Cross-session isolation on brain spill output.txt + media_* files, and staged-media allowlist.
  const rootSession = '11111111-2222-4333-8444-555555555555';
  const childSession = '66666666-7777-4888-9999-aaaaaaaaaaaa';
  const foreignSession = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';

  const rootStep = path.join(brainRoot, rootSession, '.system_generated', 'steps', '12');
  const childStep = path.join(brainRoot, childSession, '.system_generated', 'steps', '3');
  const foreignStep = path.join(brainRoot, foreignSession, '.system_generated', 'steps', '1');
  await fs.mkdir(rootStep, { recursive: true });
  await fs.mkdir(childStep, { recursive: true });
  await fs.mkdir(foreignStep, { recursive: true });
  await fs.mkdir(stagedMediaDir, { recursive: true });

  const rootSpillTxt = path.join(rootStep, 'output.txt');
  const rootMediaPng = path.join(rootStep, 'media_0.png');
  const childMediaMp4 = path.join(childStep, 'media_42.mp4');
  const foreignSpillTxt = path.join(foreignStep, 'output.txt');
  const badMediaName = path.join(rootStep, 'media_99999.png');
  const badMediaExt = path.join(rootStep, 'media_1.exe');

  await fs.writeFile(rootSpillTxt, 'root spill', 'utf8');
  await fs.writeFile(rootMediaPng, testPng());
  await fs.writeFile(childMediaMp4, 'video bytes', 'utf8');
  await fs.writeFile(foreignSpillTxt, 'foreign secret', 'utf8');
  await fs.writeFile(badMediaName, testPng());
  await fs.writeFile(badMediaExt, 'exe', 'utf8');

  const validHash = createHash('sha256').update('staged-video-payload').digest('hex');
  const stagedMp4 = path.join(stagedMediaDir, `${validHash}.mp4`);
  const stagedNested = path.join(stagedMediaDir, 'nested', `${validHash}.mp4`);
  const stagedBadName = path.join(stagedMediaDir, 'not-a-sha256.mp4');
  const stagedBadExt = path.join(stagedMediaDir, `${validHash}.exe`);
  const outsideSecret = path.join(base, 'outside.mp4');
  const stagedSymlink = path.join(stagedMediaDir, `${'a'.repeat(64)}.mp4`);

  await fs.mkdir(path.dirname(stagedNested), { recursive: true });
  await fs.writeFile(stagedMp4, 'staged-video-payload', 'utf8');
  await fs.writeFile(stagedNested, 'nested', 'utf8');
  await fs.writeFile(stagedBadName, 'bad', 'utf8');
  await fs.writeFile(stagedBadExt, 'bad', 'utf8');
  await fs.writeFile(outsideSecret, 'outside', 'utf8');

  let symlinkCreated = false;
  try {
    await fs.symlink(outsideSecret, stagedSymlink);
    symlinkCreated = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
  }

  const { hookScript } = await prepareAntigravityCrossnodeHook(cwd, ['crossnode'], {
    brainRoot,
    stagedMediaDir,
    allowedSessionIds: [rootSession],
  });

  // Root session output.txt and media_0.png are allowed; child is NOT yet in allowedSessionIds; foreign is denied!
  assert.equal(invokePreToolHook(hookScript, rootSession, 'read_file', { Path: rootSpillTxt }).decision, 'auto_approve');
  assert.equal(invokePreToolHook(hookScript, rootSession, 'read_file', { Path: rootMediaPng }).decision, 'auto_approve');
  assert.equal(invokePreToolHook(hookScript, rootSession, 'read_file', { Path: childMediaMp4 }).decision, 'deny');
  assert.equal(invokePreToolHook(hookScript, rootSession, 'read_file', { Path: foreignSpillTxt }).decision, 'deny');
  assert.equal(invokePreToolHook(hookScript, rootSession, 'read_file', { Path: badMediaName }).decision, 'deny');
  assert.equal(invokePreToolHook(hookScript, rootSession, 'read_file', { Path: badMediaExt }).decision, 'deny');

  // Hot-update subagent-policy.json when child subagent is discovered -> child media_42.mp4 becomes auto_approve, foreign stays denied!
  await writeAntigravitySubagentPolicy(cwd, undefined, { allowedSessionIds: [rootSession, childSession] });
  assert.equal(invokePreToolHook(hookScript, childSession, 'read_file', { Path: childMediaMp4 }).decision, 'auto_approve');
  assert.equal(invokePreToolHook(hookScript, childSession, 'read_file', { Path: foreignSpillTxt }).decision, 'deny');

  // Staged media checks: exact <64-hex>.<ext> direct regular file is auto_approve; nested/non-hex/bad-ext/symlink denied!
  const approvedStaged = invokePreToolHook(hookScript, rootSession, 'read_file', { Path: stagedMp4 });
  assert.equal(approvedStaged.decision, 'auto_approve');
  assert.equal(approvedStaged.reason, 'Crossnode host-authorized staged media file');
  assert.equal(
    invokePreToolHook(hookScript, rootSession, 'read_file', { Path: pathToFileURL(stagedMp4).href }).decision,
    'auto_approve',
  );
  assert.equal(invokePreToolHook(hookScript, rootSession, 'read_file', { Path: stagedNested }).decision, 'deny');
  assert.equal(invokePreToolHook(hookScript, rootSession, 'read_file', { Path: stagedBadName }).decision, 'deny');
  assert.equal(invokePreToolHook(hookScript, rootSession, 'read_file', { Path: stagedBadExt }).decision, 'deny');
  if (symlinkCreated) {
    assert.equal(invokePreToolHook(hookScript, rootSession, 'read_file', { Path: stagedSymlink }).decision, 'deny');
  }
  // Native write_file on staged media path remains strictly denied with redirect!
  const writeAttempt = invokePreToolHook(hookScript, rootSession, 'write_file', { Path: stagedMp4 });
  assert.equal(writeAttempt.decision, 'deny');
  assert.match(writeAttempt.reason ?? '', /changes_apply/);
  const ordinaryRead = invokePreToolHook(hookScript, rootSession, 'read_file', { Path: outsideSecret });
  assert.equal(ordinaryRead.decision, 'deny');
  assert.match(ordinaryRead.reason ?? '', /media_read/);

  // 4. Live runtime lifecycle: atomic allowedSessionIds sync on session/new + subagent discovery, and staged-media cleanup on close().
  const fakeAgy = path.join(base, 'fake-agy-lifecycle.mjs');
  const liveRootId = 'live-root-session';
  const liveChildId = 'live-child-session';
  await fs.writeFile(
    fakeAgy,
    `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const brainBase = ${JSON.stringify(brainRoot)};
const rootId = ${JSON.stringify(liveRootId)};
const childId = ${JSON.stringify(liveChildId)};
const send = (f) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...f }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.method === 'initialize') {
    send({ id: f.id, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' }, agentCapabilities: { loadSession: true } } });
  } else if (f.method === 'session/new') {
    send({ id: f.id, result: { sessionId: rootId, modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] }, configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'm1' }] }] } });
  } else if (f.method === 'session/prompt') {
    const subDir = path.join(brainBase, rootId, '.system_generated', 'subagents');
    const childMsgDir = path.join(brainBase, childId, '.system_generated', 'messages');
    const rootMsgDir = path.join(brainBase, rootId, '.system_generated', 'messages');
    const childLogDir = path.join(brainBase, childId, '.system_generated', 'logs');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(childMsgDir, { recursive: true });
    fs.mkdirSync(rootMsgDir, { recursive: true });
    fs.mkdirSync(childLogDir, { recursive: true });
    send({ method: 'session/update', params: { sessionId: rootId, update: { sessionUpdate: 'tool_call', toolCallId: 'call-sub-1', name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Media Helper', Prompt: 'Check' }, status: 'in_progress' } } });
    fs.writeFileSync(path.join(subDir, childId + '.json'), JSON.stringify({ conversationId: childId, subagentDescriptor: { typeName: 'self', role: 'Media Helper' }, state: 'SUBAGENT_STATE_ALIVE' }));
    fs.writeFileSync(path.join(childMsgDir, 'm1.json'), JSON.stringify({ id: 'm1', sender: rootId, timestamp: new Date().toISOString(), content: 'Check', sourceMetadata: { tool: { conversationId: rootId, toolCall: { id: 'call-sub-1', name: 'invoke_subagent' } } } }));
    fs.writeFileSync(path.join(rootMsgDir, 'r1.json'), JSON.stringify({ id: 'r1', sender: childId, timestamp: new Date().toISOString(), content: 'Done', sourceMetadata: { tool: { conversationId: childId, toolCall: { id: 'send-1', name: 'send_message' } } } }));
    fs.writeFileSync(path.join(childLogDir, 'transcript.jsonl'), JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date().toISOString(), content: 'Done' }) + '\\n');
    send({ id: f.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8',
  );

  const runtime = await createAntigravityRuntime({
    executable: process.execPath,
    executableArgs: [fakeAgy],
    cwd,
    env: { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:1' },
    nativeConfig: { kind: 'antigravity', gemini_dir: geminiDir, app_data_dir: 'crossnode' },
    subagentWaitTimeoutMs: 2_000,
  });

  const policyFile = path.join(cwd, '.cns-agy-home', 'subagent-policy.json');
  const afterActivate = JSON.parse(await fs.readFile(policyFile, 'utf8')) as { allowedSessionIds?: string[] };
  assert.deepEqual(afterActivate.allowedSessionIds, [liveRootId]);

  await runtime.prompt({ prompt: 'spawn child', signal: new AbortController().signal, emit: () => {} });
  const afterChild = JSON.parse(await fs.readFile(policyFile, 'utf8')) as { allowedSessionIds?: string[] };
  assert.deepEqual(afterChild.allowedSessionIds, [liveRootId, liveChildId]);

  assert.equal((await fs.stat(stagedMediaDir)).isDirectory(), true);
  await runtime.close();
  await assert.rejects(() => fs.stat(stagedMediaDir), { code: 'ENOENT' });
});

test('Module 2: media_read HTTP /v1/media-stream SHA-256 staging, RuntimeBridgeGate proxy, 0ms cache hit, LRU eviction, non-AGY fallback, deduplicated receipts, and 384 KB screenshot soft limit', { timeout: 60_000 }, async (t) => {
  // 1. Model schema hygiene & AGY alwaysLoad protection.
  assert.equal(toolNames.includes('media_read'), true);
  assert.equal('native_stage' in agentToolSchemas.media_read.shape, false);
  assert.equal(toolSchemas.media_read.safeParse({ path: 'a.mp4', artifact_id: 'artifact_1' }).success, false);
  assert.equal(toolSchemas.media_read.safeParse({}).success, false);
  const decorated = decorateToolsForClient(
    [{ name: 'media_read', description: 'media', inputSchema: { type: 'object' } }],
    { antigravityAlwaysLoad: true },
  );
  assert.deepEqual((decorated[0] as { _meta?: unknown })._meta, { 'antigravity/alwaysLoad': true });

  // 2. Real Host + RuntimeBridgeGate + BridgeClient streaming staging & fallback.
  const dir = await tempDir(t, 'cns-batch1-media-');
  const fixture = await createFixture(path.join(dir, 'fixture'));
  fixture.config.grants[0].modes = ['read', 'edit', 'execute'];
  fixture.config.grants[0].permission_mode = 'full_access';

  const secondToken = randomBytes(32).toString('hex');
  const secondTokenHash = createHash('sha256').update(secondToken).digest('hex');
  const secondGrant: Grant = {
    ...fixture.config.grants[0],
    id: 'grant-2',
    session_id: 'session-2',
    token_hash: secondTokenHash,
  };
  fixture.config.grants.push(secondGrant);

  const host = await Host.open(fixture.config);
  const coordDb = new DatabaseSync(':memory:');
  const artifacts = new Artifacts(coordDb);
  const recordedReceipts: Array<{ tool: string; input: unknown; projection?: unknown; result: unknown }> = [];
  host.scopedResourceTool = async (grant, tool, args, beforeAction) => {
    if (tool === 'media_read') {
      const id = String(args.artifact_id);
      if (!grant.artifact_ids?.includes(id)) {
        const err = new Error('Artifact not granted') as Error & { code: string };
        err.code = 'SCOPE_DENIED';
        throw err;
      }
      beforeAction?.();
      const { filename, info } = await artifacts.openVerifiedFile(host, id);
      return {
        filename,
        name: info.name ?? path.posix.basename(info.path),
        sha256: info.hash,
        artifact_id: info.id,
      };
    }
    throw new Error('Unexpected scopedResourceTool: ' + tool);
  };
  host.onToolReceipt = async (grant, tool, args, result, context) => {
    const projection =
      tool === 'media_read' && !(result as { error?: unknown })?.error
        ? await captureToolMediaReceipt(artifacts, host, {
            tool,
            result,
            request_id: context.request_id,
            grant_id: grant.id,
          })
        : undefined;
    recordedReceipts.push({
      tool,
      input: { ...(args.path ? { path: args.path } : {}), ...(args.artifact_id ? { artifact_id: args.artifact_id } : {}) },
      ...(projection ? { projection } : {}),
      result: { data: { status: 'succeeded' } },
    });
  };
  const endpoint = await host.listen();
  deferCleanup(t, async () => {
    await host.close();
    coordDb.close();
  });

  // Synthesize real MP4 (video + audio), WAV (audio), PDF, and PNG in workspace.
  const mp4Path = path.join(fixture.root, 'sample.mp4');
  const wavPath = path.join(fixture.root, 'sample.wav');
  const pdfPath = path.join(fixture.root, 'manual.pdf');
  const pngPath = path.join(fixture.root, 'diagram.png');

  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=1.2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1.2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    mp4Path,
  ]);
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=22050:duration=0.6',
    '-c:a', 'pcm_s16le',
    wavPath,
  ]);
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
  await fs.writeFile(pdfPath, pdfBytes);
  await fs.writeFile(pngPath, testPng());

  const mp4Bytes = await fs.readFile(mp4Path);
  const mp4ShaHex = createHash('sha256').update(mp4Bytes).digest('hex');

  // Wire turn bridge -> RuntimeBridgeGate -> outer AGY BridgeClient.
  const tokenFile = path.join(dir, 'grant-1.token');
  const turnBridgeCfg = path.join(dir, 'turn-bridge.json');
  const turnMcpCfg = path.join(dir, 'turn-mcp.json');
  await fs.writeFile(tokenFile, fixture.token, { mode: 0o600 });
  await fs.writeFile(turnBridgeCfg, JSON.stringify({ endpoint, token_file: tokenFile }), { mode: 0o600 });
  await fs.writeFile(
    turnMcpCfg,
    JSON.stringify({
      mcpServers: {
        crossnode: {
          command: process.execPath,
          args: ['bridge.mjs'],
          env: { CROSSNODE_BRIDGE_CONFIG: turnBridgeCfg },
        },
      },
    }),
    { mode: 0o600 },
  );

  const gateDir = path.join(dir, 'gate');
  const gate = await RuntimeBridgeGate.open(gateDir, turnMcpCfg);
  deferCleanup(t, () => gate.close());
  const gateAbort = new AbortController();
  await gate.activate(turnMcpCfg, gateAbort.signal, { mode: 'plan' }); // Also proves media_read works in plan mode!

  const agyClient = new BridgeClient(
    JSON.parse(await fs.readFile(gate.bridgeConfig, 'utf8')),
    { localGate: true },
  );

  const stagedDir = path.join(dir, 'staged-media');
  const prevStagedEnv = process.env[ANTIGRAVITY_STAGED_MEDIA_DIR_ENV];
  const prevMaxEnv = process.env.CROSSNODE_AGY_STAGED_MEDIA_MAX_BYTES;
  deferCleanup(t, () => {
    if (prevStagedEnv === undefined) delete process.env[ANTIGRAVITY_STAGED_MEDIA_DIR_ENV];
    else process.env[ANTIGRAVITY_STAGED_MEDIA_DIR_ENV] = prevStagedEnv;
    if (prevMaxEnv === undefined) delete process.env.CROSSNODE_AGY_STAGED_MEDIA_MAX_BYTES;
    else process.env.CROSSNODE_AGY_STAGED_MEDIA_MAX_BYTES = prevMaxEnv;
  });

  // --- AGY Staging Mode ---
  process.env[ANTIGRAVITY_STAGED_MEDIA_DIR_ENV] = stagedDir;
  const stagedRes = (await agyClient.call('media_read', { path: 'sample.mp4' })) as {
    data: Record<string, unknown>;
  };
  assert.equal('stage_ticket' in stagedRes.data, false, 'internal stage_ticket must be stripped');
  assert.equal(stagedRes.data.staged_local_path, path.join(stagedDir, `${mp4ShaHex}.mp4`));
  assert.equal(stagedRes.data.media_kind, 'video');
  assert.equal(stagedRes.data.mime_type, 'video/mp4');
  assert.equal(stagedRes.data.bytes, mp4Bytes.length);
  assert.equal(stagedRes.data.sha256, `sha256:${mp4ShaHex}`);
  assert.equal(stagedRes.data.has_video, true);
  assert.equal(stagedRes.data.has_audio, true);
  assert.equal(stagedRes.data.width, 320);
  assert.equal(stagedRes.data.height, 180);
  assert.ok(typeof stagedRes.data.duration_ms === 'number' && stagedRes.data.duration_ms >= 1000);
  assert.equal(
    stagedRes.data.guidance,
    'Call native read_file on staged_local_path to inspect the full native video/audio/document stream directly.',
  );
  assert.deepEqual(await fs.readFile(String(stagedRes.data.staged_local_path)), mp4Bytes);

  // Second call hits 0ms local cache and deduplicates Coordinator Artifact (still 1 artifact row in SQLite!).
  const cachedRes = (await agyClient.call('media_read', { path: 'sample.mp4' })) as {
    data: Record<string, unknown>;
  };
  assert.equal(cachedRes.data.staged_local_path, stagedRes.data.staged_local_path);
  const artifactCountRow = coordDb.prepare('SELECT COUNT(*) AS n FROM artifacts').get() as { n: number };
  assert.equal(artifactCountRow.n, 1, 'repeated media_read must deduplicate streaming project artifact');

  // Verify single-use & grant-bound /v1/media-stream ticket security directly against Host HTTP endpoint.
  const rawHostTicketRes = await fetch(`${endpoint}/v1/invoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${fixture.token}`,
      'X-Crossnode-Media-Stage': '1',
    },
    body: JSON.stringify({
      protocol_version: PROTOCOL_VERSION,
      tool: 'media_read',
      arguments: { path: 'manual.pdf' },
    }),
  });
  const rawTicketBody = (await rawHostTicketRes.json()) as { result: { data: { stage_ticket: string } } };
  const singleUseTicket = rawTicketBody.result.data.stage_ticket;
  assert.ok(singleUseTicket.startsWith('mst_'));

  // Wrong grant token cannot redeem ticket (and consumes/rejects it).
  const wrongGrantStream = await fetch(
    `${endpoint}/v1/media-stream?ticket=${encodeURIComponent(singleUseTicket)}`,
    { headers: { Authorization: `Bearer ${secondToken}` } },
  );
  assert.equal(wrongGrantStream.status, 403);

  // Ticket was single-use: even original grant cannot replay a consumed ticket!
  const replayStream = await fetch(
    `${endpoint}/v1/media-stream?ticket=${encodeURIComponent(singleUseTicket)}`,
    { headers: { Authorization: `Bearer ${fixture.token}` } },
  );
  assert.equal(replayStream.status, 400);

  // LRU eviction test: cap staged directory budget so staging WAV + PDF evicts oldest MP4 file!
  const wavSize = (await fs.stat(wavPath)).size;
  process.env.CROSSNODE_AGY_STAGED_MEDIA_MAX_BYTES = String(wavSize + pdfBytes.length);
  await delay(25);
  const stagedWav = (await agyClient.call('media_read', { path: 'sample.wav' })) as {
    data: Record<string, unknown>;
  };
  await delay(25);
  const stagedPdf = (await agyClient.call('media_read', { path: 'manual.pdf' })) as {
    data: Record<string, unknown>;
  };
  await assert.rejects(() => fs.stat(String(stagedRes.data.staged_local_path)), { code: 'ENOENT' });
  assert.equal((await fs.stat(String(stagedWav.data.staged_local_path))).isFile(), true);
  assert.equal((await fs.stat(String(stagedPdf.data.staged_local_path))).isFile(), true);

  // Authorized artifact_id read works, ungranted artifact_id fails SCOPE_DENIED, sensitive/state_dir external paths fail SCOPE_DENIED.
  const grantedArtifact = await artifacts.importFile(
    host,
    'clip.pdf',
    'application/pdf',
    pdfBytes.toString('base64'),
  );
  await assert.rejects(
    () => agyClient.call('media_read', { artifact_id: grantedArtifact.id }),
    { code: 'SCOPE_DENIED' },
  );
  host.config.grants[0]!.artifact_ids = [grantedArtifact.id];
  fixture.config.grants[0].artifact_ids = [grantedArtifact.id];
  const fromArtifact = (await agyClient.call('media_read', { artifact_id: grantedArtifact.id })) as {
    data: Record<string, unknown>;
  };
  assert.equal(fromArtifact.data.media_kind, 'document');
  assert.equal(fromArtifact.data.artifact_id, grantedArtifact.id);

  const protectedStateMedia = path.join(fixture.config.state_dir, 'leaked.pdf');
  await fs.writeFile(protectedStateMedia, pdfBytes);
  await assert.rejects(
    () => agyClient.call('media_read', { path: protectedStateMedia }),
    { code: 'SCOPE_DENIED' },
  );

  // --- Non-AGY Fallback Mode ---
  delete process.env[ANTIGRAVITY_STAGED_MEDIA_DIR_ENV];
  const fallbackVideo = await agyClient.call('media_read', { path: 'sample.mp4', preview_frames: 2 });
  const normalizedVideo = normalizeToolResult('media_read', fallbackVideo);
  assert.equal(normalizedVideo.isError, false);
  assert.equal(normalizedVideo.images.length, 2);
  assert.match(String((normalizedVideo.metadata.data as Record<string, unknown>).guidance), /Direct audio listening is unavailable/i);

  const fallbackAudio = await agyClient.call('media_read', { path: 'sample.wav' });
  const normalizedAudio = normalizeToolResult('media_read', fallbackAudio);
  assert.equal(normalizedAudio.images.length, 0);
  assert.equal((normalizedAudio.metadata.data as Record<string, unknown>).media_kind, 'audio');

  const fallbackPdf = await agyClient.call('media_read', { path: 'manual.pdf' });
  assert.match(String(((fallbackPdf as { data: Record<string, unknown> }).data).guidance), /documents_read/);

  const fallbackPng = await agyClient.call('media_read', { path: 'diagram.png' });
  assert.equal(normalizeToolResult('media_read', fallbackPng).images.length, 1);

  // --- Workbench Media Receipt Projection (zero base64 in event payload) ---
  const videoReceipt = recordedReceipts.find((r) => (r.input as { path?: string }).path === 'sample.mp4')!;
  assert.ok(videoReceipt?.projection);
  assert.equal(JSON.stringify(videoReceipt).includes('base64'), false);
  const agySteps = buildSteps(
    'antigravity',
    [
      {
        sequence: 1,
        kind: 'native.event',
        payload: {
          native: {
            method: 'session/update',
            params: {
              sessionId: 'agy-s1',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-media-1',
                name: 'mcp_crossnode_media_read',
                rawInput: { path: 'sample.mp4' },
                status: 'completed',
              },
            },
          },
        },
      },
      {
        sequence: 2,
        kind: 'host.tool_result',
        payload: videoReceipt,
      },
    ],
    true,
  );
  assert.equal(agySteps.length, 1);
  assert.equal(agySteps[0]!.toolName, 'media_read');
  assert.equal(agySteps[0]!.media?.media_kind, 'video');
  assert.equal(agySteps[0]!.media?.source_path, 'sample.mp4');
  assert.match(agySteps[0]!.media?.artifact.id ?? '', /^artifact_/);

  // --- Browser captureSmartScreenshot 384 KB Soft Threshold ---
  const smallPng = Buffer.alloc(200 * 1024, 1);
  const mediumPng = Buffer.alloc(500 * 1024, 2);
  const compactJpeg = Buffer.alloc(140 * 1024, 3);
  const fakeAx = {} as unknown as BrowserAxTracker;

  const makeMockPage = (pngBuf: Buffer, jpegBuf: Buffer) =>
    ({
      screenshot: async (opts: { type: 'png' | 'jpeg'; quality?: number }) =>
        opts.type === 'png' ? pngBuf : jpegBuf,
    }) as unknown as Parameters<typeof captureSmartScreenshot>[0];

  const autoSmall = await captureSmartScreenshot(makeMockPage(smallPng, compactJpeg), fakeAx, 1, { format: 'auto' }, 1024 * 1024);
  assert.equal(autoSmall.mime_type, 'image/png');
  assert.equal(autoSmall.compressed, false);

  const autoMedium = await captureSmartScreenshot(makeMockPage(mediumPng, compactJpeg), fakeAx, 1, { format: 'auto' }, 1024 * 1024);
  assert.equal(autoMedium.mime_type, 'image/jpeg');
  assert.equal(autoMedium.compressed, true);
  assert.equal(autoMedium.bytes.byteLength, compactJpeg.byteLength);

  const explicitPng = await captureSmartScreenshot(makeMockPage(mediumPng, compactJpeg), fakeAx, 1, { format: 'png' }, 1024 * 1024);
  assert.equal(explicitPng.mime_type, 'image/png');
  assert.equal(explicitPng.compressed, false);
});

test('Module 3: commands_exec script mode, extensions_list summary & filtering, 300s commands_status + completed_background_commands, and Swarm plan_summary/_swarm_notice', { timeout: 60_000 }, async (t) => {
  // 1. Schema checks for commands_exec XOR, extensions_list summary, and commands_status 300000ms.
  assert.equal(
    toolSchemas.commands_exec.safeParse({ executable: 'node', script: 'echo hi', idempotency_key: 'k1' }).success,
    false,
  );
  assert.equal(toolSchemas.commands_exec.safeParse({ idempotency_key: 'k2' }).success, false);
  assert.equal(
    toolSchemas.commands_exec.safeParse({ script: 'echo hi', shell: 'default', wait_ms: 300_000, idempotency_key: 'k3' }).success,
    true,
  );
  assert.equal(
    toolSchemas.commands_exec.safeParse({ script: 'echo hi', wait_ms: 300_001, idempotency_key: 'k3b' }).success,
    false,
  );
  assert.equal(
    toolSchemas.commands_status.safeParse({ operation_id: 'op_1', wait_ms: 300_000 }).success,
    true,
  );
  assert.equal(
    toolSchemas.commands_status.safeParse({ operation_id: 'op_1', wait_ms: 300_001 }).success,
    false,
  );

  // Workbench presentation of script-mode commands_exec.
  const shaped = describeTool('commands_exec', { script: 'git status --short', idempotency_key: 'k_ui' });
  assert.equal(shaped.target, 'git status --short');
  const dummyStep = {
    id: 's1',
    ...shaped,
    status: 'ok' as const,
    toolName: 'commands_exec',
    input: { script: 'git status --short', idempotency_key: 'k_ui' },
  };
  assert.equal(stepView(dummyStep)?.kind, 'command');
  assert.equal((stepView(dummyStep) as { script: string }).script, 'git status --short');
  assert.equal(conciseStep(dummyStep)?.object?.kind, 'code');

  // 2. Live Host execution: commands_exec script mode + wait_ms:0 background command completion piggyback.
  const dir = await tempDir(t, 'cns-batch1-neon-');
  const fixture = await createFixture(path.join(dir, 'fixture'));
  fixture.config.grants[0].modes = ['read', 'edit', 'execute'];
  fixture.config.grants[0].permission_mode = 'full_access';
  const host = await Host.open(fixture.config);
  const endpoint = await host.listen();
  deferCleanup(t, () => host.close());

  const tokenFile = path.join(dir, 'neon.token');
  await fs.writeFile(tokenFile, fixture.token, { mode: 0o600 });
  const client = new BridgeClient({ endpoint, token_file: tokenFile });

  const oneLineScript =
    process.platform === 'win32'
      ? 'Write-Output "NEON_SCRIPT_OK"'
      : 'printf "NEON_SCRIPT_OK\\n"';
  const syncExec = (await client.call('commands_exec', {
    script: oneLineScript,
    wait_ms: 10_000,
    response_detail: 'full',
    idempotency_key: 'script_sync_1',
  })) as { data: { id: string; status: string; result: { exit_code: number; stdout: string } } };
  assert.equal(syncExec.data.status, 'succeeded');
  assert.equal(syncExec.data.result.exit_code, 0);
  assert.match(syncExec.data.result.stdout, /NEON_SCRIPT_OK/);

  // Frozen approval revalidation & execution for a script-mode commands_exec operation.
  const approvalId = 'op_script_approval_1';
  const approvalArgs = { script: oneLineScript, shell: 'default', args: [], timeout_ms: null, max_output_bytes: 262144, idempotency_key: 'script_appr_1' };
  const createdApproval = host.store.create(fixture.config.grants[0].id, 'commands_exec', 'script_appr_1', approvalArgs, approvalArgs);
  host.store.requestApproval(createdApproval.operation.id, 'initial_hash', {
    version: 1,
    request_hash: createdApproval.operation.request_hash,
    project: {
      workspace_id: host.config.workspace.id,
      node_id: host.config.node_id,
      root: host.files.root,
      root_identity: host.files.rootIdentity,
    },
    grant: { ...fixture.config.grants[0], token_hash: undefined } as unknown as Grant,
    policy: { command_profile_hash: null, resource_policy_hash: null },
    created_at: new Date().toISOString(),
    origin: 'agent_request',
  });
  void approvalId;
  await host.revalidateApproval(createdApproval.operation.id, createdApproval.operation.request_hash);
  const decided = (await host.decideApproval(createdApproval.operation.id, true, 'approve script')) as {
    data: { id: string };
  };
  const waitedApproved = (await client.call('commands_status', {
    operation_id: decided.data.id,
    wait_ms: 10_000,
  })) as { data: { status: string } };
  assert.equal(waitedApproved.data.status, 'succeeded');

  // Background wait_ms: 0 completion piggyback (must skip internalDiscovery and deliver once on next tool call).
  const bgScript =
    process.platform === 'win32'
      ? 'Start-Sleep -Milliseconds 60; Write-Output "BG_DONE"'
      : 'sleep 0.06; printf "BG_DONE\\n"';
  const bgStarted = (await client.call('commands_exec', {
    script: bgScript,
    wait_ms: 0,
    idempotency_key: 'bg_script_1',
  })) as { data: { id: string; status: string } };
  assert.ok(['accepted', 'running'].includes(bgStarted.data.status));

  // Wait for background command to finish without calling commands_status.
  for (let i = 0; i < 100 && host.commands.running.has(bgStarted.data.id); i++) {
    await delay(25);
  }
  await delay(25);

  // Internal discovery call MUST NOT drain completed_background_commands.
  const discoveryRes = (await client.call('workspace_info', {}, { internalDiscovery: true })) as Record<
    string,
    unknown
  >;
  assert.equal('completed_background_commands' in discoveryRes, false);

  // Next real model tool call receives completed_background_commands and marks it delivered!
  const piggybacked = (await client.call('files_list', { path: '' })) as {
    completed_background_commands?: Array<{
      operation_id: string;
      command: string;
      status: string;
      exit_code: number | null;
      duration_ms: number;
    }>;
  };
  assert.equal(piggybacked.completed_background_commands?.length, 1);
  assert.equal(piggybacked.completed_background_commands?.[0]?.operation_id, bgStarted.data.id);
  assert.equal(piggybacked.completed_background_commands?.[0]?.status, 'succeeded');
  assert.equal(piggybacked.completed_background_commands?.[0]?.exit_code, 0);
  assert.match(piggybacked.completed_background_commands?.[0]?.command ?? '', /BG_DONE/);

  const subsequentCall = (await client.call('files_list', { path: '' })) as Record<string, unknown>;
  assert.equal('completed_background_commands' in subsequentCall, false);

  // 3. extensions_list summary:true + kind + extension_id filtering (100% backward compatible when omitted).
  const extDb = new DatabaseSync(':memory:');
  deferCleanup(t, () => extDb.close());
  extDb.exec(`
    CREATE TABLE management_events(kind TEXT, payload_json TEXT, created_at TEXT);
    CREATE TABLE agent_sessions(
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      status TEXT NOT NULL,
      extension_snapshot_json TEXT,
      extension_catalog_json TEXT
    );
  `);
  const registry = new ExtensionRegistry(extDb);
  const managed = new ManagedExtensions(extDb, registry);
  deferCleanup(t, () => managed.close());

  const skillRec = registry.create({
    id: 'skill_alpha',
    kind: 'skill',
    enabled: true,
    metadata: {
      name: 'Alpha Skill',
      description: 'Test skill package',
      version: '1.0.0',
      required_mcp_ids: [],
    },
    files: [
      { path: 'SKILL.md', content: '# Alpha', encoding: 'utf8' },
      { path: 'references/guide.md', content: 'Guide', encoding: 'utf8' },
    ],
  });
  const mcpRec = registry.create({
    id: 'mcp_beta',
    kind: 'mcp',
    name: 'Beta MCP',
    node_id: 'local',
    enabled: true,
    trust: 'owner_trusted',
    approval: 'never',
    allowed_tools: ['query_docs', 'fetch_item'],
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: ['-v'],
      cwd: dir,
      environment_keys: [],
    },
  });
  extDb.prepare('INSERT INTO extension_probes VALUES(?,?,?)').run(
    mcpRec.definition_hash,
    JSON.stringify({
      extension_id: 'mcp_beta',
      connected: true,
      ready: true,
      missing_allowed_tools: [],
      tools: [
        { name: 'query_docs', description: 'Query docs', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
        { name: 'fetch_item', description: 'Fetch item', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
      ],
    }),
    new Date().toISOString(),
  );
  registry.createBinding({
    id: 'bind_ext',
    scope: { type: 'project', target_id: 'proj_ext' },
    allow: [skillRec.definition.id, mcpRec.definition.id],
    deny: [],
    enabled: true,
  });
  const resolvedTurn = managed.resolveTurn({
    project_id: 'proj_ext',
    session_id: 'sess_ext',
    provider: 'antigravity',
  });
  const frozenCatalog = managed.freezeCatalog(resolvedTurn.snapshot);
  extDb
    .prepare('INSERT INTO agent_sessions VALUES(?,?,?,?,?,?)')
    .run(
      'sess_ext',
      'proj_ext',
      'grant_ext',
      'running',
      JSON.stringify(resolvedTurn.snapshot),
      JSON.stringify(frozenCatalog),
    );
  const extGrant: Grant = {
    id: 'grant_ext',
    token_hash: '0'.repeat(64),
    session_id: 'sess_ext',
    workspace_id: 'proj_ext',
    modes: ['read', 'execute'],
    permission_mode: 'full_access',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    command_profiles: [],
    visual_origins: [],
  };

  // Default full mode preserves full `files` and `tools` (backward compatible).
  const fullList = (await managed.invoke(
    extGrant,
    'extensions_list',
    toolSchemas.extensions_list.parse({}),
  )) as { extensions: Array<Record<string, unknown>>; total: number };
  assert.equal(fullList.total, 2);
  const fullSkill = fullList.extensions.find((e) => e.id === 'skill_alpha')!;
  const fullMcp = fullList.extensions.find((e) => e.id === 'mcp_beta')!;
  assert.ok(Array.isArray(fullSkill.files));
  assert.ok(Array.isArray(fullMcp.tools));

  // Summary mode omits `files` and `tools`/`inputSchema`, returning `file_count`, `tool_count`, `tool_names[]`.
  const summaryList = (await managed.invoke(
    extGrant,
    'extensions_list',
    toolSchemas.extensions_list.parse({ summary: true }),
  )) as { extensions: Array<Record<string, unknown>>; total: number };
  assert.equal(summaryList.total, 2);
  const sumSkill = summaryList.extensions.find((e) => e.id === 'skill_alpha')!;
  const sumMcp = summaryList.extensions.find((e) => e.id === 'mcp_beta')!;
  assert.equal('files' in sumSkill, false);
  assert.equal(sumSkill.file_count, 2);
  assert.equal('tools' in sumMcp, false);
  assert.equal(sumMcp.tool_count, 2);
  assert.deepEqual(sumMcp.tool_names, ['query_docs', 'fetch_item']);
  assert.equal('allowed_tools' in sumMcp, false, 'summary mode must not duplicate allowed_tools alongside tool_names');

  // Filter by kind and extension_id before pagination.
  const onlyMcp = (await managed.invoke(
    extGrant,
    'extensions_list',
    toolSchemas.extensions_list.parse({ summary: true, kind: 'mcp' }),
  )) as { extensions: Array<Record<string, unknown>>; total: number };
  assert.equal(onlyMcp.total, 1);
  assert.equal(onlyMcp.extensions[0]?.id, 'mcp_beta');

  const byId = (await managed.invoke(
    extGrant,
    'extensions_list',
    toolSchemas.extensions_list.parse({ summary: true, extension_id: 'skill_alpha' }),
  )) as { extensions: Array<Record<string, unknown>>; total: number };
  assert.equal(byId.total, 1);
  assert.equal(byId.extensions[0]?.id, 'skill_alpha');

  // 4. Swarm plan_summary + target_delivery_states + busy worker read-only _swarm_notice (never advancing delivered_seq).
  const swDb = new DatabaseSync(':memory:');
  swDb.exec(`
    CREATE TABLE session_events(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE agent_sessions(
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      status TEXT NOT NULL
    );
  `);
  const swStore = new SwarmStore(swDb);
  const swGrants: Grant[] = [];
  let swGrantSeq = 0;

  // Bind SwarmService to our live Host so we can test `_swarm_notice` piggybacking end-to-end!
  const swProjectId = host.config.workspace.id;
  const swService = new SwarmService(swDb, swStore, {
    host: () => host,
    profiles: {
      get: () =>
        ({
          id: 'prof_agy',
          provider: 'antigravity',
          node_id: host.config.node_id,
          model: 'gemini-3-pro',
          reasoning_effort: 'high',
          revision: 1,
        }) as ReturnType<SwarmService['ports']['profiles']['get']>,
    },
    sessions: {
      create: () => {
        throw new Error('intercepted');
      },
      cancel: () => ({ id: 'c', status: 'cancelled' }) as never,
      get: () => ({ id: 's' }) as never,
    },
    resolveHostConversation: () => ({
      agent_profile_id: 'prof_agy',
      checkout_id: 'primary',
      model: 'gemini-3-pro',
      reasoning_effort: 'high',
    }),
    issueGrant: async (input) => {
      const rawToken = randomBytes(32).toString('hex');
      const id = `grant_sw_${++swGrantSeq}`;
      const g: Grant = {
        id,
        token_hash: createHash('sha256').update(rawToken).digest('hex'),
        session_id: input.session_id,
        workspace_id: input.project_id,
        permission_mode: input.permission_mode,
        modes: input.modes,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        command_profiles: [],
        browser_ids: [],
        visual_origins: [],
        artifact_ids: [],
        approval_tools: [],
        workspace_jailed: input.workspace_jailed,
        swarm: input.swarm,
      };
      (g as Grant & { _rawToken?: string })._rawToken = rawToken;
      swGrants.push(g);
      host.config.grants.push(g);
      return { id };
    },
    dispatchTurn: async () => {
      // Keep dispatched turns pending/working while we inspect mid-turn behavior!
      return new Promise(() => {});
    },
  });
  host.scopedSwarmTool = (grant, tool, args) => swService.invoke(grant, tool, args);
  host.scopedSwarmHint = (grant) => swService.scopedSwarmHint(grant);
  deferCleanup(t, async () => {
    await swService.close();
    swDb.close();
  });

  const started = (await swService.ownerInvoke('swarm.start', {
    project_id: swProjectId,
    host_conversation_id: 'conv_sw_1',
    prompt: 'Coordinate Batch 1',
    permission_ceiling: 'read_only',
    idempotency_key: 'sw_start_1',
  })) as { swarm: { id: string } };
  const swarmId = started.swarm.id;

  // Wait until coordinator turn is dispatched and working.
  for (let i = 0; i < 50 && swStore.getMember(swarmId, SWARM_COORDINATOR_NAME).member_state !== 'working'; i++) {
    await delay(10);
  }
  const coordMember = swStore.getMember(swarmId, SWARM_COORDINATOR_NAME);
  const coordGrant = swGrants.find((g) => g.id === coordMember.active_grant_id)!;

  // Spawn worker "scout" from coordinator.
  await swService.invoke(coordGrant, 'swarm_spawn', {
    name: 'scout',
    brief: 'Inspect media files',
    permission: 'read_only',
    workspace: 'inherit',
    idempotency_key: 'spawn_scout_1',
  });
  for (let i = 0; i < 50 && swStore.getMember(swarmId, 'scout').member_state !== 'working'; i++) {
    await delay(10);
  }
  const scoutBefore = swStore.getMember(swarmId, 'scout');
  assert.equal(scoutBefore.member_state, 'working');
  const scoutGrant = swGrants.find((g) => g.id === scoutBefore.active_grant_id)! as Grant & {
    _rawToken: string;
  };

  // Materialize a plan in session_events so AssistantOutputStore projects it for scout's active session.
  swDb
    .prepare('INSERT INTO agent_sessions(id, provider, status) VALUES(?, ?, ?)')
    .run(scoutBefore.active_session_id!, 'antigravity', 'running');
  swDb
    .prepare('INSERT INTO session_events(session_id, kind, payload_json, created_at) VALUES(?, ?, ?, ?)')
    .run(
      scoutBefore.active_session_id!,
      'host.tool_result',
      JSON.stringify({
        tool: 'plan_update',
        result: {
          data: {
            plan: {
              items: [
                { key: '1', text: 'Stage video', status: 'completed' },
                { key: '2', text: 'Verify audio streams', status: 'in_progress' },
                { key: '3', text: 'Report findings', status: 'pending' },
              ],
            },
          },
        },
      }),
      new Date().toISOString(),
    );

  // Coordinator posts an urgent directive mentioning @scout while scout is busy working!
  const postRes = (await swService.invoke(coordGrant, 'swarm_post', {
    kind: 'directive',
    priority: 'urgent',
    body: 'Check audio codec immediately',
    mentions: ['scout'],
    idempotency_key: 'post_urgent_1',
  })) as {
    seq: number;
    target_delivery_states: Array<{
      target_name: string;
      member_state: string;
      runtime_state: string;
      delivered_seq: number;
      acked_seq: number;
      unread_seq_lag: number;
    }>;
  };
  assert.equal(postRes.target_delivery_states.length, 1);
  assert.equal(postRes.target_delivery_states[0]?.target_name, 'scout');
  assert.equal(postRes.target_delivery_states[0]?.member_state, 'working');
  assert.ok((postRes.target_delivery_states[0]?.unread_seq_lag ?? 0) >= 1);

  // Verify swarm_status projects plan_summary, acked_seq, unread_seq_lag, and runtime_state.
  const statusRes = (await swService.invoke(coordGrant, 'swarm_status', {})) as {
    members: Array<{
      name: string;
      runtime_state: string;
      delivered_seq: number;
      acked_seq: number;
      unread_seq_lag: number;
      plan_summary: { total: number; completed: number; current_step: string | null } | null;
    }>;
  };
  const scoutStatus = statusRes.members.find((m) => m.name === 'scout')!;
  assert.deepEqual(scoutStatus.plan_summary, {
    total: 3,
    completed: 1,
    current_step: 'Verify audio streams',
  });
  assert.equal(typeof scoutStatus.acked_seq, 'number');
  assert.ok(scoutStatus.unread_seq_lag >= 1);

  // Busy worker scout calls a normal non-swarm Host tool (`files_list`) and receives read-only `_swarm_notice` WITHOUT advancing `delivered_seq`!
  const deliveredBeforeTool = swStore.getMember(swarmId, 'scout').delivered_seq;
  const scoutToolRes = (await host.invoke(
    scoutGrant._rawToken,
    { protocol_version: PROTOCOL_VERSION, tool: 'files_list', arguments: { path: '' } },
    { request_id: randomUUID() },
  )) as {
    _swarm_notice?: { unread_count: number; has_urgent: boolean; hint: string };
  };
  assert.deepEqual(scoutToolRes._swarm_notice, {
    unread_count: 1,
    has_urgent: true,
    hint: 'New Swarm board messages pending; call swarm_read_board when safe.',
  });
  const deliveredAfterTool = swStore.getMember(swarmId, 'scout').delivered_seq;
  assert.equal(deliveredAfterTool, deliveredBeforeTool, '_swarm_notice must NEVER advance delivered_seq');
});
