import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  AntigravitySubagentTracker,
  prepareAntigravityCrossnodeHook,
} from '../packages/agent-host/src/antigravity-subagents.ts';

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

function runHook(hookScript: string, name: string, args: Record<string, unknown> = {}) {
  const res = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ conversationId: 'conv-12345678', toolCall: { name, args } }),
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.status, 0, `hook exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim()) as { decision: string; reason?: string };
}

test('prepareAntigravityCrossnodeHook rejects relative brainRoot and allows update_steps', async t => {
  const cwd = await tempDir(t, 'cns-step1-agy-cwd-');
  await assert.rejects(
    () => prepareAntigravityCrossnodeHook(cwd, ['crossnode'], { brainRoot: 'relative/brain' }),
    (err: unknown) => (err as { code?: string })?.code === 'INVALID_CONFIG',
  );

  const { hookScript } = await prepareAntigravityCrossnodeHook(cwd, ['crossnode'], {
    subagentPolicy: 'balanced',
  });
  assert.equal(runHook(hookScript, 'update_steps', { steps: [{ title: 'Check', status: 'in_progress' }] }).decision, 'allow');

  const swarmDir = await tempDir(t, 'cns-step1-agy-swarm-');
  const swarmHook = await prepareAntigravityCrossnodeHook(swarmDir, ['crossnode'], {
    subagentPolicy: 'off',
    swarm: { role: 'worker', depth: 1, unattended: true, worktree_jailed_writes: false },
  });
  assert.equal(runHook(swarmHook.hookScript, 'update_steps', { steps: [] }).decision, 'allow');
  const schedDenied = runHook(swarmHook.hookScript, 'schedule', { Prompt: 'ping' });
  assert.equal(runHook(swarmHook.hookScript, 'update_focus', { focus: 'Check' }).decision, 'allow');
  assert.match(schedDenied.reason ?? '', /swarm_schedule/);
  assert.equal(schedDenied.decision, 'deny');
  assert.match(schedDenied.reason ?? '', /disabled in Crossnode Swarm mode/);
});

test('prepareAntigravityCrossnodeHook allows read_file only for exact brain spill output.txt (plain path and file:// URL) and blocks escapes', async t => {
  const base = await tempDir(t, 'cns-step1-agy-spill-');
  const cwd = path.join(base, 'runtime');
  const brainRoot = path.join(base, 'brain');
  const convId = '3405597a-fe73-4b73-a472-031c59392f4f';
  const stepDir = path.join(brainRoot, convId, '.system_generated', 'steps', '42');
  const spillFile = path.join(stepDir, 'output.txt');
  const nonDigitFile = path.join(brainRoot, convId, '.system_generated', 'steps', 'abc', 'output.txt');
  const nestedFile = path.join(stepDir, 'nested', 'output.txt');
  const wrongNameFile = path.join(stepDir, 'other.txt');
  const transcriptFile = path.join(brainRoot, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const secretFile = path.join(base, 'secret.txt');
  const symlinkSpill = path.join(brainRoot, convId, '.system_generated', 'steps', '99', 'output.txt');

  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(path.dirname(spillFile), { recursive: true });
  await fs.mkdir(path.dirname(nonDigitFile), { recursive: true });
  await fs.mkdir(path.dirname(nestedFile), { recursive: true });
  await fs.mkdir(path.dirname(transcriptFile), { recursive: true });
  await fs.mkdir(path.dirname(symlinkSpill), { recursive: true });

  await fs.writeFile(spillFile, 'truncated output', 'utf8');
  await fs.writeFile(nonDigitFile, 'bad step id', 'utf8');
  await fs.writeFile(nestedFile, 'nested', 'utf8');
  await fs.writeFile(wrongNameFile, 'wrong name', 'utf8');
  await fs.writeFile(transcriptFile, '{"type":"entry"}\n', 'utf8');
  await fs.writeFile(secretFile, 'TOP_SECRET', 'utf8');

  let symlinkCreated = false;
  try {
    await fs.symlink(secretFile, symlinkSpill);
    symlinkCreated = true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EPERM') throw cause;
  }

  const { hookScript } = await prepareAntigravityCrossnodeHook(cwd, ['crossnode'], { brainRoot });

  // Plain path (both Path and lowercase path) and file:// URI are auto-approved.
  assert.equal(runHook(hookScript, 'read_file', { Path: spillFile }).decision, 'auto_approve');
  assert.equal(runHook(hookScript, 'read_file', { path: spillFile }).decision, 'auto_approve');
  assert.equal(runHook(hookScript, 'read_file', { Path: pathToFileURL(spillFile).href }).decision, 'auto_approve');

  // Traversal, transcript, non-digit step ID, wrong filename, nested path, relative path, and control chars are denied.
  const traversalPath = path.join(stepDir, '..', '..', '..', '..', '..', 'secret.txt');
  assert.equal(runHook(hookScript, 'read_file', { Path: traversalPath }).decision, 'deny');
  assert.equal(runHook(hookScript, 'read_file', { Path: transcriptFile }).decision, 'deny');
  assert.equal(runHook(hookScript, 'read_file', { Path: nonDigitFile }).decision, 'deny');
  assert.equal(runHook(hookScript, 'read_file', { Path: nestedFile }).decision, 'deny');
  assert.equal(runHook(hookScript, 'read_file', { Path: wrongNameFile }).decision, 'deny');
  assert.equal(runHook(hookScript, 'read_file', { Path: 'relative/output.txt' }).decision, 'deny');
  assert.equal(runHook(hookScript, 'read_file', { Path: `${spillFile}\u0000` }).decision, 'deny');
  assert.equal(runHook(hookScript, 'read_file', { Path: secretFile }).decision, 'deny');

  if (symlinkCreated) {
    assert.equal(runHook(hookScript, 'read_file', { Path: symlinkSpill }).decision, 'deny');
    assert.equal(runHook(hookScript, 'read_file', { Path: pathToFileURL(symlinkSpill).href }).decision, 'deny');
  }
});

test('prepareAntigravityCrossnodeHook denies MCP-less subagents, non-inherit workspaces, and normalizes arg keys', async t => {
  const cwd = await tempDir(t, 'cns-step1-agy-subagents-');
  const { hookScript } = await prepareAntigravityCrossnodeHook(cwd, ['crossnode'], {
    subagentPolicy: 'balanced',
  });

  // Newly blocked MCP-less built-ins: explore & browsersubagent (in any casing / key style).
  for (const args of [
    { TypeName: 'explore' },
    { typeName: 'Explore' },
    { type_name: 'browsersubagent' },
    { TypeName: 'BrowserSubagent' },
    { TypeName: 'browser-subagent' },
    { type_name: 'research' },
  ]) {
    const denied = runHook(hookScript, 'invoke_subagent', args);
    assert.equal(denied.decision, 'deny', `Expected deny for ${JSON.stringify(args)}`);
    assert.match(denied.reason ?? '', /cannot access Crossnode MCP tools/);
  }

  // Workspace !== inherit must be denied with clear guidance.
  for (const args of [
    { TypeName: 'self', Workspace: 'branch' },
    { TypeName: 'self', Workspace: 'share' },
    { typeName: 'self', workspace: 'branch' },
    { type_name: 'self', workspace: 'share' },
    { TypeName: 'self', Workspace: 'worktree' },
  ]) {
    const denied = runHook(hookScript, 'invoke_subagent', args);
    assert.equal(denied.decision, 'deny', `Expected workspace deny for ${JSON.stringify(args)}`);
    assert.match(denied.reason ?? '', /must use Workspace="inherit"/);
  }

  // Workspace omitted or inherit is allowed under balanced policy.
  assert.equal(runHook(hookScript, 'invoke_subagent', { TypeName: 'self', Workspace: 'inherit' }).decision, 'allow');
  assert.equal(runHook(hookScript, 'invoke_subagent', { type_name: 'self', workspace: 'INHERIT' }).decision, 'allow');
  assert.equal(runHook(hookScript, 'invoke_subagent', { typeName: 'self' }).decision, 'allow');

  // image-generator variants bypass subagentPolicy='off'.
  const offDir = await tempDir(t, 'cns-step1-agy-off-');
  const offHook = await prepareAntigravityCrossnodeHook(offDir, ['crossnode'], { subagentPolicy: 'off' });
  assert.equal(runHook(offHook.hookScript, 'invoke_subagent', { TypeName: 'image-generator' }).decision, 'allow');
  assert.equal(runHook(offHook.hookScript, 'invoke_subagent', { typeName: 'image_generator' }).decision, 'allow');
  assert.equal(runHook(offHook.hookScript, 'invoke_subagent', { type_name: 'ImageGenerator' }).decision, 'allow');
  assert.equal(runHook(offHook.hookScript, 'invoke_subagent', { TypeName: 'self' }).decision, 'deny');
});

test('prepareAntigravityCrossnodeHook returns actionable Crossnode MCP redirect reasons for denied native tools', async t => {
  const cwd = await tempDir(t, 'cns-step1-agy-redirects-');
  const { hookScript } = await prepareAntigravityCrossnodeHook(cwd, ['crossnode']);

  for (const [toolName, expectedMcp] of [
    ['Edit', 'changes_apply'],
    ['MultiEdit', 'changes_apply'],
    ['multi_edit', 'changes_apply'],
    ['apply_patch', 'changes_apply'],
    ['run_command', 'commands_exec'],
    ['Bash', 'commands_exec'],
    ['read_file', 'files_read'],
  ] as const) {
    const res = runHook(hookScript, toolName, {});
    assert.equal(res.decision, 'deny', `${toolName} must be denied`);
    assert.match(res.reason ?? '', new RegExp(expectedMcp), `${toolName} redirect should mention ${expectedMcp}`);
  }

  const unknown = runHook(hookScript, 'completely_unknown_tool_xyz', {});
  assert.equal(unknown.decision, 'deny');
  assert.match(unknown.reason ?? '', /Crossnode MCP tools/);
});

test('AntigravitySubagentTracker settles hook-denied invoke_subagent cleanly as failed', async t => {
  const brainBaseDir = await tempDir(t, 'cns-step1-agy-tracker-');
  const events: Array<Record<string, unknown>> = [];
  const tracker = new AntigravitySubagentTracker({
    brainBaseDir,
    rootSessionId: 'root-session-1',
    emit: event => events.push(event),
    sendCancelChild: () => {},
    pollIntervalMs: 60_000,
    unlinkedGraceMs: 50,
  });
  t.after(() => tracker.close());

  tracker.beginTurn();

  // 1. Provisional call denied by PreToolUse hook even when ACP reports status: 'completed'.
  tracker.observeParentToolUpdate('invoke_subagent', {
    toolCallId: 'call-denied-1',
    status: 'in_progress',
    rawInput: { type_name: 'explore', role: 'Explorer', prompt: 'search repo', model: 'flash' },
  });
  assert.equal(tracker.hasUnlinkedNonImageProvisional(), true);

  tracker.observeParentToolUpdate('invoke_subagent', {
    toolCallId: 'call-denied-1',
    status: 'completed',
    rawOutput:
      'Tool call denied by pre-tool hook: Antigravity built-in "explore" subagents cannot access Crossnode MCP tools.',
  });
  assert.equal(tracker.hasUnlinkedNonImageProvisional(), false);

  const call1Events = events.filter(
    e => e.method === 'crossnode/subagent' && (e.params as Record<string, unknown>)?.native_id === 'call-denied-1',
  );
  assert.equal(call1Events.length, 2);
  const settled1 = call1Events[1]!.params as Record<string, unknown>;
  assert.equal(settled1.status, 'failed');
  assert.equal(settled1.observation_state, 'ended');
  assert.equal(settled1.observation_reason, null);
  assert.equal(settled1.model, 'flash');
  assert.equal(settled1.task, 'search repo');

  // 2. Workspace denial returned inside structured content array also settles as failed.
  tracker.observeParentToolUpdate('invoke_subagent', {
    toolCallId: 'call-denied-2',
    status: 'completed',
    rawInput: { TypeName: 'self', Workspace: 'branch', Prompt: 'isolated edit' },
    content: [
      {
        type: 'content',
        content: {
          type: 'text',
          text: 'Antigravity subagents in Crossnode must use Workspace="inherit".',
        },
      },
    ],
  });
  assert.equal(tracker.hasUnlinkedNonImageProvisional(), false);
  const call2Events = events.filter(
    e => e.method === 'crossnode/subagent' && (e.params as Record<string, unknown>)?.native_id === 'call-denied-2',
  );
  const settled2 = call2Events[call2Events.length - 1]!.params as Record<string, unknown>;
  assert.equal(settled2.status, 'failed');

  // 3. Normal launch completion (no hook denial) remains provisional/running until brain link.
  tracker.observeParentToolUpdate('invoke_subagent', {
    toolCallId: 'call-ok-3',
    status: 'completed',
    rawInput: { TypeName: 'self', Role: 'Scout', Prompt: 'inspect' },
    rawOutput: 'Subagent launched successfully.',
  });
  assert.equal(tracker.hasUnlinkedNonImageProvisional(), true);
});
