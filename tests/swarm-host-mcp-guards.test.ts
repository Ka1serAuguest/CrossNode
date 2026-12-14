import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  filterAgentToolNames,
  parseToolScope,
  type ToolScope,
} from '../packages/contracts/src/tool-scope.ts';
import { sandboxModeForGrant } from '../packages/p0-host/src/sandbox.ts';
import { resolveNodeCommand } from '../packages/p0-host/src/node-command.ts';
import {
  CLAUDE_SWARM_COORDINATOR_DISALLOWED_TOOLS,
  CLAUDE_SWARM_DISALLOWED_TOOLS,
  antigravitySwarmPolicyContext,
  assertCodexMultiAgentDisabled,
  clampSwarmNativeControls,
  claudeDisallowedToolsForOptions,
  cleanupEphemeralDshHome,
  codexSwarmConfigOverrides,
  prepareEphemeralDshHome,
  type SwarmRuntimeControls,
} from '../packages/agent-host/src/swarm-controls.ts';
import {
  nativeBridgePermission,
  resolveNativeControls,
  type NativeControls,
  type NativeProvider,
} from '../packages/agent-host/src/native-controls.ts';
import { claudeLaunchSpec } from '../packages/agent-host/src/claude.ts';
import { runtimeConfigurationSnapshot } from '../packages/agent-host/src/runtime-config-stamp.ts';
import {
  prepareAntigravityCrossnodeHook,
  writeAntigravitySubagentPolicy,
} from '../packages/agent-host/src/antigravity-subagents.ts';
import { dshControlsPluginSource } from '../packages/agent-host/src/dsh-session-controls.ts';

const execFileAsync = promisify(execFile);

function baseScope(extra: Partial<ToolScope> = {}): ToolScope {
  return {
    version: 1,
    permission_mode: 'full_access',
    modes: ['read', 'edit', 'execute'],
    command_execution_available: true,
    has_command_profiles: false,
    team_role: 'none',
    is_call_sidecar: false,
    has_calls: false,
    has_mcp_extensions: false,
    has_visual_origins: false,
    has_artifacts: false,
    ...extra,
  };
}

test('Depth-scoped Swarm tool filtering & legacy ToolScope backward compatibility', () => {
  // Legacy scope without swarm_role/swarm_depth omits all swarm_* tools and preserves exact deepEqual
  const legacy = baseScope();
  assert.deepEqual(parseToolScope(legacy), legacy);
  const legacyTools = filterAgentToolNames(legacy);
  assert.equal(legacyTools.some((t) => t.startsWith('swarm_')), false);

  // Coordinator (depth 0) gets all 13 swarm_* tools even when permission_mode is read_only
  const coordScope = parseToolScope(
    baseScope({ permission_mode: 'read_only', modes: ['read'], swarm_role: 'coordinator', swarm_depth: 0 }),
  );
  assert.ok(coordScope);
  const coordSwarm = filterAgentToolNames(coordScope).filter((t) => t.startsWith('swarm_'));
  const workerTools = ['swarm_status', 'swarm_post', 'swarm_read_board', 'swarm_inspect_evidence',
    'swarm_models', 'swarm_spawn', 'swarm_switch_model', 'swarm_cancel_turn', 'swarm_kill', 'swarm_schedule'];
  assert.deepEqual(coordSwarm.sort(), [...workerTools, 'swarm_overview_update', 'swarm_land_plan', 'swarm_land_execute'].sort());
  assert.ok(coordSwarm.includes('swarm_overview_update'));
  assert.ok(coordSwarm.includes('swarm_land_plan'));
  assert.ok(coordSwarm.includes('swarm_spawn'));

  // Worker depth 1 gets 10 tools (no overview/landing)
  const w1Scope = parseToolScope(baseScope({ swarm_role: 'worker', swarm_depth: 1 }));
  assert.ok(w1Scope);
  const w1Swarm = filterAgentToolNames(w1Scope).filter((t) => t.startsWith('swarm_'));
  assert.deepEqual(w1Swarm.sort(), workerTools.sort());
  assert.ok(w1Swarm.includes('swarm_spawn'));
  assert.equal(w1Swarm.includes('swarm_overview_update'), false);
  assert.equal(w1Swarm.includes('swarm_land_plan'), false);
  assert.equal(w1Swarm.includes('swarm_land_execute'), false);

  // Helper depth 2 gets ONLY 4 read/post tools (NO swarm_spawn or management tools!)
  const h2Scope = parseToolScope(baseScope({ swarm_role: 'worker', swarm_depth: 2 }));
  assert.ok(h2Scope);
  const h2Swarm = filterAgentToolNames(h2Scope).filter((t) => t.startsWith('swarm_'));
  assert.deepEqual(
    h2Swarm.sort(),
    ['swarm_inspect_evidence', 'swarm_post', 'swarm_read_board', 'swarm_status'],
  );
});

test('Host workspace_jailed forces workspace_sandbox and blocks outside-workspace cwd', async (t) => {
  assert.equal(sandboxModeForGrant('full_access', undefined, false), 'host_contained');
  assert.equal(sandboxModeForGrant('full_access', undefined, true), 'workspace_sandbox');

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-swarm-jail-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));
  const projectRoot = path.join(tmpBase, 'project');
  const outsideDir = path.join(tmpBase, 'outside');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });

  // Inside workspace works
  const ok = await resolveNodeCommand(
    { idempotency_key: 'cmd_ok_1', executable: process.execPath, args: ['-v'], cwd: projectRoot },
    projectRoot,
    true,
  );
  assert.equal(path.resolve(ok.cwd), path.resolve(projectRoot));

  // Outside workspace is rejected with SCOPE_DENIED when workspaceJailed=true
  await assert.rejects(
    () =>
      resolveNodeCommand(
        { idempotency_key: 'cmd_bad_1', executable: process.execPath, args: ['-v'], cwd: outsideDir },
        projectRoot,
        true,
      ),
    (error: { code?: string }) => error.code === 'SCOPE_DENIED',
  );
});

test('Claude Swarm hard-disable list, Worktree write tool removal, and runtime stamp isolation', async () => {
  const coordSwarm: SwarmRuntimeControls = {
    role: 'coordinator',
    depth: 0,
    unattended: false,
    worktree_jailed_writes: false,
  };
  const workerWorktreeSwarm: SwarmRuntimeControls = {
    role: 'worker',
    depth: 1,
    unattended: true,
    worktree_jailed_writes: true,
  };

  const coordDisallowed = claudeDisallowedToolsForOptions({ swarm: coordSwarm });
  for (const tool of CLAUDE_SWARM_COORDINATOR_DISALLOWED_TOOLS) {
    assert.ok(coordDisallowed.includes(tool), `Coordinator must disallow ${tool}`);
  }
  assert.equal(coordDisallowed.includes('Agent'), false, 'Coordinator retains lightweight native Agent subagent');
  assert.equal(coordDisallowed.includes('AskUserQuestion'), false);
  assert.equal(coordDisallowed.includes('Edit'), false);
  assert.equal(coordDisallowed.includes('Bash'), false);

  const workerDisallowed = claudeDisallowedToolsForOptions({ swarm: workerWorktreeSwarm });
  for (const tool of CLAUDE_SWARM_DISALLOWED_TOOLS) {
    assert.ok(workerDisallowed.includes(tool), `Worker must disallow ${tool}`);
  }
  assert.ok(workerDisallowed.includes('AskUserQuestion'));
  assert.ok(workerDisallowed.includes('Edit'));
  assert.ok(workerDisallowed.includes('Write'));
  assert.ok(workerDisallowed.includes('NotebookEdit'));
  assert.ok(workerDisallowed.includes('Bash'));

  const spec = claudeLaunchSpec({
    mcpConfig: '/tmp/mcp.json',
    nativeControls: { provider: 'claude', permission_mode: 'bypassPermissions' },
    swarm: workerWorktreeSwarm,
  });
  const flagIdx = spec.args.indexOf('--disallowedTools');
  assert.notEqual(flagIdx, -1);
  const flagValue = spec.args[flagIdx + 1] ?? '';
  assert.ok(flagValue.includes('Agent'));
  assert.ok(flagValue.includes('Workflow'));
  assert.ok(flagValue.includes('AskUserQuestion'));
  assert.ok(flagValue.includes('Edit'));
  assert.ok(flagValue.includes('Bash'));

  // Runtime configuration stamps isolate non-Swarm vs Coordinator vs Worker
  const baseStamp = await runtimeConfigurationSnapshot({
    provider: 'claude',
    executable: 'claude',
    executable_args: [],
    model: 'claude-opus-4-6',
    runtime: { web_search: 'disabled', environment_keys: [] },
  });
  const coordStamp = await runtimeConfigurationSnapshot({
    provider: 'claude',
    executable: 'claude',
    executable_args: [],
    model: 'claude-opus-4-6',
    runtime: { web_search: 'disabled', environment_keys: [], swarm: coordSwarm },
  });
  const workerStamp = await runtimeConfigurationSnapshot({
    provider: 'claude',
    executable: 'claude',
    executable_args: [],
    model: 'claude-opus-4-6',
    runtime: { web_search: 'disabled', environment_keys: [], swarm: workerWorktreeSwarm },
  });
  assert.notEqual(baseStamp.stamp, coordStamp.stamp);
  assert.notEqual(coordStamp.stamp, workerStamp.stamp);
});

test('Codex Swarm overrides force multi_agent=false and fail closed on config.toml override', () => {
  const workerOverrides = codexSwarmConfigOverrides({
    role: 'worker',
    depth: 1,
    unattended: true,
    worktree_jailed_writes: false,
  });
  assert.equal(workerOverrides['features.multi_agent'], false);
  assert.equal(workerOverrides['features.default_mode_request_user_input'], false);

  const coordOverrides = codexSwarmConfigOverrides({
    role: 'coordinator',
    depth: 0,
    unattended: false,
    worktree_jailed_writes: false,
  });
  assert.equal(coordOverrides['features.multi_agent'], undefined);
  assert.equal(coordOverrides['features.default_mode_request_user_input'], undefined);

  assert.doesNotThrow(() =>
    assertCodexMultiAgentDisabled({ config: { features: { multi_agent: false } } }),
  );
  assert.throws(
    () => assertCodexMultiAgentDisabled({ config: { features: { multi_agent: true } } }),
    (error: { code?: string }) => error.code === 'INVALID_CONFIG',
  );
  assert.throws(
    () => assertCodexMultiAgentDisabled({ config: { 'features.multi_agent': true } }),
    (error: { code?: string }) => error.code === 'INVALID_CONFIG',
  );
});

test('Antigravity Swarm PreToolUse hook blocks subagents/workflows/ask_question (worker), allows image-generator, and fails closed on corrupted policy', async (t) => {
  const runHook = async (hookPath: string, payload: Record<string, unknown>) => {
    try {
      const { stdout } = await execFileAsync(process.execPath, [hookPath], {
        input: JSON.stringify(payload),
      } as Record<string, unknown>);
      return { exitCode: 0, stdout: String(stdout) };
    } catch (error) {
      const err = error as { code?: number; stdout?: string; stderr?: string };
      return {
        exitCode: typeof err.code === 'number' ? err.code : 1,
        stdout: String(err.stdout ?? ''),
        stderr: String(err.stderr ?? ''),
      };
    }
  };

  const invokeHook = async (
    hookPath: string,
    name: string,
    args: Record<string, unknown> = {},
  ) => {
    const { spawn } = await import('node:child_process');
    return await new Promise<{ exitCode: number; decision: string | null; reason?: string }>((resolve) => {
      const child = spawn(process.execPath, [hookPath], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (chunk) => (stdout += String(chunk)));
      child.on('close', (code) => {
        let parsed: { decision?: string; reason?: string } | null = null;
        try {
          parsed = stdout.trim() ? (JSON.parse(stdout) as { decision?: string; reason?: string }) : null;
        } catch {}
        resolve({
          exitCode: code ?? 1,
          decision: parsed?.decision ?? null,
          reason: parsed?.reason,
        });
      });
      child.stdin.end(JSON.stringify({ toolCall: { name, args } }));
    });
  };
  void runHook;

  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-agy-swarm-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  // 1. Worker (unattended=true)
  const workerDir = path.join(tmpBase, 'worker');
  await fs.mkdir(workerDir, { recursive: true });
  const workerHook = await prepareAntigravityCrossnodeHook(workerDir, [], {
    swarm: { role: 'worker', depth: 1, unattended: true, worktree_jailed_writes: false },
  });

  // Corrupt subagent-policy.json to prove fail-closed in Swarm mode
  await fs.writeFile(workerHook.policyFile, '{corrupted-json!!!', 'utf8');

  const denySelf = await invokeHook(workerHook.hookScript, 'invoke_subagent', {
    TypeName: 'self',
    Role: 'Scout',
    Prompt: 'test',
  });
  assert.equal(denySelf.exitCode, 0);
  assert.equal(denySelf.decision, 'deny', 'Worker generic invoke_subagent must be denied');

  const allowImageGen = await invokeHook(workerHook.hookScript, 'invoke_subagent', {
    TypeName: 'image-generator',
    Role: 'Illustrator',
    Prompt: 'draw cat',
  });
  assert.equal(allowImageGen.exitCode, 0);
  assert.equal(allowImageGen.decision, 'allow', 'Exact image-generator exception must be permitted');

  for (const blocked of [
    'define_subagent',
    'send_message',
    'manage_subagents',
    'run_workflow',
    'schedule',
    'swarm',
    'ask_question',
  ]) {
    const res = await invokeHook(workerHook.hookScript, blocked, {});
    assert.equal(res.exitCode, 0);
    assert.equal(res.decision, 'deny', `Worker must block ${blocked}`);
  }

  // 2. Coordinator (unattended=false) keeps ask_question and lightweight TypeName="self" invoke_subagent
  // (governed by subagent-policy.json + MCP-less guard), while still blocking conflicting native orchestration tools.
  const coordDir = path.join(tmpBase, 'coordinator');
  await fs.mkdir(coordDir, { recursive: true });
  const coordHook = await prepareAntigravityCrossnodeHook(coordDir, [], {
    subagentPolicy: 'balanced',
    swarm: { role: 'coordinator', depth: 0, unattended: false, worktree_jailed_writes: false },
  });
  const coordAsk = await invokeHook(coordHook.hookScript, 'ask_question', { questions: [] });
  assert.equal(coordAsk.exitCode, 0);
  assert.equal(coordAsk.decision, 'allow', 'Coordinator must retain ask_question');

  const coordSelfSubagent = await invokeHook(coordHook.hookScript, 'invoke_subagent', { TypeName: 'self' });
  assert.equal(coordSelfSubagent.exitCode, 0);
  assert.equal(coordSelfSubagent.decision, 'allow', 'Coordinator allows TypeName="self" invoke_subagent under balanced policy');

  const coordMcpLessSubagent = await invokeHook(coordHook.hookScript, 'invoke_subagent', { TypeName: 'research' });
  assert.equal(coordMcpLessSubagent.exitCode, 0);
  assert.equal(coordMcpLessSubagent.decision, 'deny', 'Coordinator still blocks MCP-less built-in subagents');

  const reply = await invokeHook(coordHook.hookScript, 'send_message', {});
  assert.equal(reply.exitCode, 0);
  assert.equal(reply.decision, 'allow');
  for (const blocked of ['define_subagent', 'manage_subagents', 'run_workflow', 'schedule', 'swarm']) {
    const res = await invokeHook(coordHook.hookScript, blocked, {});
    assert.equal(res.exitCode, 0);
    assert.equal(res.decision, 'deny', `Coordinator must still block conflicting orchestration tool ${blocked}`);
  }

  // Live subagent policy toggle to 'off' blocks coordinator invoke_subagent (except image-generator)
  await writeAntigravitySubagentPolicy(coordDir, 'off');
  const coordOffSubagent = await invokeHook(coordHook.hookScript, 'invoke_subagent', { TypeName: 'self' });
  assert.equal(coordOffSubagent.exitCode, 0);
  assert.equal(coordOffSubagent.decision, 'deny', 'Coordinator respects live subagentPolicy=off');
  const coordOffImageGen = await invokeHook(coordHook.hookScript, 'invoke_subagent', { TypeName: 'image-generator' });
  assert.equal(coordOffImageGen.exitCode, 0);
  assert.equal(coordOffImageGen.decision, 'allow', 'Coordinator retains image-generator even under subagentPolicy=off');
});

test('DSH ephemeral_dsh_home isolates concurrent directories cleanly and dshControlsPluginSource disables subagents', async (t) => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-dsh-swarm-'));
  t.after(() => fs.rm(tmpBase, { recursive: true, force: true }));

  const home1 = path.join(tmpBase, 'dsh-worker-1');
  const home2 = path.join(tmpBase, 'dsh-worker-2');
  await prepareEphemeralDshHome(home1);
  await prepareEphemeralDshHome(home2);

  // Idempotent re-entry preserves owned directory
  await prepareEphemeralDshHome(home1);
  const marker = await fs.readFile(path.join(home1, '.crossnode-home'), 'utf8');
  assert.equal(marker, 'crossnode-dsh-controlled-home-v1\n');

  // Unowned non-empty directory is rejected fail-closed
  const foreignDir = path.join(tmpBase, 'foreign');
  await fs.mkdir(foreignDir, { recursive: true });
  await fs.writeFile(path.join(foreignDir, 'notes.txt'), 'user data', 'utf8');
  await assert.rejects(() => prepareEphemeralDshHome(foreignDir));

  // Cleanup removes owned ephemeral home cleanly
  await cleanupEphemeralDshHome(home1);
  await assert.rejects(() => fs.stat(home1));

  // Plugin source skips DSH_SUBAGENT_LIFECYCLE_UNSUPPORTED when disableSubagents=true and short-circuits unattended dialogs
  const source = dshControlsPluginSource(
    {
      server: '/mock/server.mjs',
      protocol: '/mock/protocol.mjs',
      tokenMeter: '/mock/token-meter.mjs',
      compaction: '/mock/compaction.mjs',
      nativeState: {
        plan: '/mock/plan.mjs',
        permission: '/mock/perm.mjs',
        goal: '/mock/goal.mjs',
        goalDriver: '/mock/driver.mjs',
        goalCommand: '/mock/cmd.mjs',
        goalTool: '/mock/tool.mjs',
      },
      nativePermissions: {
        sandboxPolicy: '/mock/sandbox.mjs',
        approval: '/mock/approval.mjs',
        plugins: [],
      },
      subagents: [{ id: 'native-subagent', name: '@mock/sub' }],
    },
    true,
    { disableSubagents: true, unattended: true },
  );
  assert.ok(
    source.includes("if(false && !supportedSubagents()) throw new Error('DSH_SUBAGENT_LIFECYCLE_UNSUPPORTED')"),
    'disableSubagents=true must short-circuit DSH_SUBAGENT_LIFECYCLE_UNSUPPORTED guard to false',
  );
  assert.ok(source.includes('Unattended Swarm worker'));
});

test('clampSwarmNativeControls enforces read_only across all 4 vendors and jails Codex/DSH native writes in worktrees', () => {
  const nonWorktreeSwarm: SwarmRuntimeControls = {
    role: 'worker',
    depth: 1,
    unattended: true,
    worktree_jailed_writes: false,
  };
  const worktreeSwarm: SwarmRuntimeControls = {
    role: 'worker',
    depth: 1,
    unattended: true,
    worktree_jailed_writes: true,
  };

  // 1. read_only clamps all 4 vendors to valid native read-only controls accepted by resolveNativeControls + nativeBridgePermission
  const readOnlyCases: Array<{
    provider: NativeProvider;
    input: NativeControls;
    expected: NativeControls;
  }> = [
    {
      provider: 'claude',
      input: { provider: 'claude', permission_mode: 'bypassPermissions' },
      expected: { provider: 'claude', permission_mode: 'plan' },
    },
    {
      provider: 'codex',
      input: {
        provider: 'codex',
        permission_mode: 'danger-full-access',
        sandbox_mode: 'danger-full-access',
        approval_policy: 'never',
      },
      expected: {
        provider: 'codex',
        permission_mode: 'read-only',
        sandbox_mode: 'read-only',
        approval_policy: 'never',
      },
    },
    {
      provider: 'dsh',
      input: {
        provider: 'dsh',
        permission_mode: 'danger-full-access',
        sandbox_mode: 'danger-full-access',
        approval_policy: 'never',
      },
      expected: {
        provider: 'dsh',
        permission_mode: 'read-only',
        sandbox_mode: 'read-only',
        approval_policy: 'never',
      },
    },
    {
      provider: 'antigravity',
      input: { provider: 'antigravity', permission_mode: 'full_access' },
      expected: { provider: 'antigravity', permission_mode: 'read_only' },
    },
  ];

  for (const { provider, input, expected } of readOnlyCases) {
    const clamped = clampSwarmNativeControls(provider, input, nonWorktreeSwarm, 'read_only');
    assert.deepEqual(clamped, expected);
    const resolved = resolveNativeControls(provider, clamped);
    assert.equal(nativeBridgePermission(resolved), 'read_only');
  }

  // 2. worktree_jailed_writes + workspace_full clamps Codex & DSH to read-only + never (never danger-full-access)
  const codexFull: NativeControls = {
    provider: 'codex',
    permission_mode: 'danger-full-access',
    sandbox_mode: 'danger-full-access',
    approval_policy: 'never',
  };
  const codexClamped = clampSwarmNativeControls('codex', codexFull, worktreeSwarm, 'workspace_full');
  assert.deepEqual(codexClamped, {
    provider: 'codex',
    permission_mode: 'read-only',
    sandbox_mode: 'read-only',
    approval_policy: 'never',
  });
  assert.equal(resolveNativeControls('codex', codexClamped).sandbox_mode, 'read-only');

  const dshFull: NativeControls = {
    provider: 'dsh',
    permission_mode: 'danger-full-access',
    sandbox_mode: 'danger-full-access',
    approval_policy: 'never',
  };
  const dshClamped = clampSwarmNativeControls('dsh', dshFull, worktreeSwarm, 'workspace_full');
  assert.deepEqual(dshClamped, {
    provider: 'dsh',
    permission_mode: 'read-only',
    sandbox_mode: 'read-only',
    approval_policy: 'never',
  });
  assert.equal(resolveNativeControls('dsh', dshClamped).sandbox_mode, 'read-only');

  // Claude keeps bypassPermissions while claudeDisallowedToolsForOptions blocks Edit/Write/NotebookEdit/Bash
  const claudeFull: NativeControls = { provider: 'claude', permission_mode: 'bypassPermissions' };
  const claudeClamped = clampSwarmNativeControls('claude', claudeFull, worktreeSwarm, 'workspace_full');
  assert.deepEqual(claudeClamped, claudeFull);
  const claudeDisallowed = claudeDisallowedToolsForOptions({ swarm: worktreeSwarm });
  for (const tool of ['Edit', 'Write', 'NotebookEdit', 'Bash']) {
    assert.ok(claudeDisallowed.includes(tool), `Claude worktree worker must disallow ${tool}`);
  }

  // Antigravity keeps full_access controls while policy context notes worktree MCP isolation
  const agyFull: NativeControls = { provider: 'antigravity', permission_mode: 'full_access' };
  assert.deepEqual(
    clampSwarmNativeControls('antigravity', agyFull, worktreeSwarm, 'workspace_full'),
    agyFull,
  );
  const agyPolicy = antigravitySwarmPolicyContext(worktreeSwarm);
  assert.ok(agyPolicy.includes('Crossnode MCP tools'));
  assert.ok(agyPolicy.includes('isolated worktree'));

  // Antigravity coordinator policy supports lightweight invoke_subagent triage + hands-on Swarm balance
  const agyCoordPolicy = antigravitySwarmPolicyContext(
    {
      role: 'coordinator',
      depth: 0,
      unattended: false,
      worktree_jailed_writes: false,
    },
    'aggressive',
  );
  assert.ok(agyCoordPolicy.includes('"native_subagent_policy":"aggressive"'));
  assert.ok(agyCoordPolicy.includes('Lightweight `invoke_subagent`'));
  assert.ok(agyCoordPolicy.includes('hands-on Swarm lead'));
  assert.ok(agyCoordPolicy.includes('combine orchestration and direct implementation'));
  assert.ok(agyCoordPolicy.includes('omitting `authorized_slot_id` for same-provider helper workers'));
  assert.ok(agyCoordPolicy.includes('swarm_overview_update'));
  assert.doesNotMatch(agyCoordPolicy, /\p{Script=Han}/u);

  const agyCoordOffPolicy = antigravitySwarmPolicyContext(
    {
      role: 'coordinator',
      depth: 0,
      unattended: false,
      worktree_jailed_writes: false,
    },
    'off',
  );
  assert.ok(agyCoordOffPolicy.includes('"native_subagent_policy":"off"'));
  assert.ok(agyCoordOffPolicy.includes('disabled by your current subagent policy'));
  assert.doesNotMatch(agyCoordOffPolicy, /\p{Script=Han}/u);

  // 3. Non-jailed workspace_full preserves controls unchanged
  assert.deepEqual(
    clampSwarmNativeControls('codex', codexFull, nonWorktreeSwarm, 'workspace_full'),
    codexFull,
  );
  assert.deepEqual(
    clampSwarmNativeControls('dsh', dshFull, nonWorktreeSwarm, 'workspace_full'),
    dshFull,
  );
});
