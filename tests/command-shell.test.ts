import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { commandShell, resolveRequestedShell } from '../packages/p0-host/src/command-shell.ts';
import { commandEnvironment, decodeCommandOutput } from '../packages/p0-host/src/commands.ts';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import type { ToolName } from '../packages/contracts/src/index.ts';

test('command shell prefers standard PowerShell 7, then absolute PATH, with case-insensitive environment', async () => {
  const env = { ProgramFiles: 'D:\\Apps', Path: '.;relative;"D:\\Tools";E:\\Tools', SystemRoot: 'D:\\Windows' };
  const visited: string[] = [];
  const standard = await commandShell({ platform: 'win32', env, hasFile: async file => { visited.push(file); return true; } });
  assert.equal(standard.executable, 'D:\\Apps\\PowerShell\\7\\pwsh.exe');
  assert.equal(standard.kind, 'pwsh'); assert.equal(visited.length, 1);
  visited.length = 0;
  const onPath = await commandShell({ platform: 'win32', env, hasFile: async file => { visited.push(file); return file === 'D:\\Tools\\pwsh.exe'; } });
  assert.equal(onPath.executable, 'D:\\Tools\\pwsh.exe');
  assert.deepEqual(visited, ['D:\\Apps\\PowerShell\\7\\pwsh.exe', 'D:\\Tools\\pwsh.exe']);
  const fallback = await commandShell({ platform: 'win32', env, hasFile: async () => false });
  assert.equal(fallback.kind, 'powershell');
  assert.equal(fallback.executable, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(fallback.args_prefix, ['-NoProfile', '-NonInteractive', '-Command']);
  assert.deepEqual(await commandShell({ platform: 'linux', hasFile: async () => { throw new Error('No Windows lookup'); } }),
    { executable: '/bin/sh', args_prefix: ['-lc'], kind: 'sh' });
});

test('Host advertises installed shell and direct native commands preserve stderr success and real exit failure', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-command-shell-'));
  const fixture = await createFixture(path.join(directory, 'fixture'));
  fixture.config.grants[0].permission_mode = 'full_access';
  const host = await Host.open(fixture.config);
  t.after(async () => {
    await host.close();
    const real = await fs.realpath(directory);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('crossnode-command-shell-'));
    await fs.rm(real, { recursive: true });
  });
  const call = async (tool: ToolName, args: Record<string, unknown> = {}) =>
    (await host.invoke(fixture.token, { protocol_version: '0.1', tool, arguments: args }) as {data:any}).data;
  const info = await call('workspace_info');
  assert.deepEqual(info.node_command.default_shell, await commandShell());
  assert.ok(info.node_command.available_shells.some((shell: { executable: string }) =>
    shell.executable === info.node_command.default_shell.executable));
  assert.match(info.node_command.native_command_guidance, /directly/);
  for (const exit of [0, 7]) {
    const started = await call('commands_exec', { executable: process.execPath,
      args: ['-e', `process.stderr.write('normal progress\\n');process.exit(${exit})`], idempotency_key: 'native-' + exit });
    const done = await call('commands_status', { operation_id: started.id, wait_ms: 5000 });
    assert.equal(done.status, exit ? 'failed' : 'succeeded');
    assert.equal(done.result.exit_code, exit);
    assert.match((await call('commands_output', { operation_id: started.id })).stderr, /normal progress/);
  }
});

test('explicit Windows PowerShell remains usable with native exit capture before filtering',
  { skip: process.platform !== 'win32' }, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-shell-recipe-'));
    t.after(async () => {
      const real = await fs.realpath(directory);
      assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
      assert.ok(path.basename(real).startsWith('crossnode-shell-recipe-'));
      await fs.rm(real, { recursive: true });
    });
    const file = path.join(directory, 'native.cjs');
    await fs.writeFile(file, "process.stderr.write('normal progress\\n');process.exit(Number(process.argv[2]));");
    const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
    const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    for (const nativeExit of [0, 7]) {
      const command = `$output = & ${quote(process.execPath)} ${quote(file)} ${nativeExit} 2>&1; $nativeExit = $LASTEXITCODE; if ($nativeExit -ne 0) { exit $nativeExit }; $output | Select-String 'progress'; if (-not $?) { exit 1 }; exit 0`;
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true });
      assert.equal(result.status, nativeExit, result.stderr);
    }
    const cmdletFailure = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
      `& ${quote(process.execPath)} ${quote(file)} 0; $nativeExit = $LASTEXITCODE; if ($nativeExit -ne 0) { exit $nativeExit }; Write-Error 'actual failure'; if (-not $?) { exit 1 }; exit 0`],
      { encoding: 'utf8', windowsHide: true });
    assert.equal(cmdletFailure.status, 1, 'later PowerShell failures must not be replaced with native success');
  });

test('commandEnvironment forwards safe OS home/program variables while excluding secrets', (t) => {
  const keys = ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'CROSSNODE_TEST_SECRET'] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  process.env.USERPROFILE = 'C:\\Users\\fixture';
  process.env.APPDATA = 'C:\\Users\\fixture\\AppData\\Roaming';
  process.env.LOCALAPPDATA = 'C:\\Users\\fixture\\AppData\\Local';
  process.env.HOME = 'C:\\Users\\fixture';
  process.env.CROSSNODE_TEST_SECRET = 'must-not-leak';
  const env = commandEnvironment();
  assert.equal(env.USERPROFILE, 'C:\\Users\\fixture');
  assert.equal(env.APPDATA, 'C:\\Users\\fixture\\AppData\\Roaming');
  assert.equal(env.LOCALAPPDATA, 'C:\\Users\\fixture\\AppData\\Local');
  assert.equal(env.HOME, 'C:\\Users\\fixture');
  assert.equal(Object.hasOwn(env, 'CROSSNODE_TEST_SECRET'), false);
});

test('decodeCommandOutput preserves live/final UTF-8 and decodes Windows GB18030 diagnostics', () => {
  const utf8 = Buffer.from('输出中文成功', 'utf8');
  assert.equal(decodeCommandOutput(utf8, false, 'win32'), '输出中文成功');
  // Split inside the final 3-byte UTF-8 character during live streaming.
  assert.equal(decodeCommandOutput(utf8.subarray(0, utf8.length - 1), true, 'win32'), '输出中文成');
  // CP936 / GB18030 bytes for "找不到路径".
  const gbk = Buffer.from([0xd5, 0xd2, 0xb2, 0xbb, 0xb5, 0xbd, 0xc2, 0xb7, 0xbe, 0xb6]);
  assert.equal(decodeCommandOutput(gbk, false, 'win32'), '找不到路径');
  assert.doesNotMatch(decodeCommandOutput(gbk, false, 'win32'), /\uFFFD/);
});

test('commands_exec with wait_ms returns terminal status in one call without hashing wait_ms', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-command-wait-'));
  const fixture = await createFixture(path.join(directory, 'fixture'));
  fixture.config.grants[0].permission_mode = 'full_access';
  const host = await Host.open(fixture.config);
  t.after(async () => {
    await host.close();
    const real = await fs.realpath(directory);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('crossnode-command-wait-'));
    await fs.rm(real, { recursive: true });
  });
  const call = async (tool: ToolName, args: Record<string, unknown> = {}) =>
    (await host.invoke(fixture.token, { protocol_version: '0.1', tool, arguments: args }) as { data: any }).data;
  const done = await call('commands_exec', {
    executable: process.execPath,
    args: ['-e', 'process.stdout.write("fast-ok");process.exit(0)'],
    wait_ms: 5000,
    idempotency_key: 'inline-wait-ok',
  });
  assert.equal(done.status, 'succeeded');
  assert.equal(done.result.exit_code, 0);
  assert.equal(Object.hasOwn(host.store.operationRequest(done.id), 'wait_ms'), false);
  const replay = await call('commands_exec', {
    executable: process.execPath,
    args: ['-e', 'process.stdout.write("fast-ok");process.exit(0)'],
    wait_ms: 0,
    idempotency_key: 'inline-wait-ok',
  });
  assert.equal(replay.id, done.id);
  const failed = await call('commands_exec', {
    executable: process.execPath,
    args: ['-e', 'process.stderr.write("boom\\n");process.exit(3)'],
    wait_ms: 5000,
    idempotency_key: 'inline-wait-fail',
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.result.exit_code, 3);
});

test('stdio MCP client exposes files_search options and commands_exec wait_ms end-to-end', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-mcp-wait-'));
  const fixture = await createFixture(path.join(directory, 'fixture'));
  fixture.config.grants[0].permission_mode = 'full_access';
  await fs.writeFile(path.join(fixture.root, 'other.txt'), 'MixedCaseToken\n', 'utf8');
  await fs.mkdir(path.join(fixture.root, 'nested'), { recursive: true });
  await fs.writeFile(path.join(fixture.root, 'nested', 'target.ts'), 'export const MixedCaseToken = 1;\n', 'utf8');
  const host = await Host.open(fixture.config);
  const endpoint = await host.listen();
  await fs.writeFile(path.join(fixture.state, 'ready.json'), JSON.stringify({ endpoint }));
  const client = new Client({ name: 'crossnode-command-shell-test', version: '0.0.1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../packages/mcp-bridge/src/main.ts', import.meta.url))],
    env: {
      ...(commandEnvironment() as Record<string, string>),
      CROSSNODE_BRIDGE_CONFIG: fixture.bridgeFile,
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', () => {});
  t.after(async () => {
    await client.close();
    await host.close();
    const real = await fs.realpath(directory);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('crossnode-mcp-wait-'));
    await fs.rm(real, { recursive: true });
  });
  await client.connect(transport);
  const tools = await client.listTools();
  const searchTool = tools.tools.find((tool) => tool.name === 'files_search');
  const execTool = tools.tools.find((tool) => tool.name === 'commands_exec');
  assert.ok(searchTool && execTool);
  const searchProps = (searchTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
  const execProps = (execTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
  assert.ok(Object.hasOwn(searchProps, 'path') && Object.hasOwn(searchProps, 'case_sensitive'));
  assert.ok(Object.hasOwn(execProps, 'wait_ms'));

  const searchRes = await client.callTool({
    name: 'files_search',
    arguments: { query: 'mixedcasetoken', path: 'nested', case_sensitive: false },
  });
  assert.equal(searchRes.isError, false);
  const searchData = (searchRes.structuredContent as any).data;
  assert.deepEqual(searchData.matches.map((m: { path: string }) => m.path), ['nested/target.ts']);

  const execRes = await client.callTool({
    name: 'commands_exec',
    arguments: {
      executable: process.execPath,
      args: ['-e', 'process.stdout.write("mcp-wait-ok");process.exit(0)'],
      wait_ms: 5000,
      idempotency_key: 'mcp-inline-wait',
    },
  });
  assert.equal(execRes.isError, false);
  const execData = (execRes.structuredContent as any).data;
  assert.equal(execData.status, 'succeeded');
  assert.equal(execData.result.exit_code, 0);
});

test('Windows cmd.exe executes quoted scripts via crossnode-executor without CRT quote corruption', { skip: process.platform !== 'win32' }, async (t) => {
  const { windowsExecution } = await import('../packages/p0-host/src/windows-executor.ts');
  const shell = await resolveRequestedShell('cmd');
  let stdout = '';
  let stderr = '';
  const exec = windowsExecution(
    shell.executable,
    [...shell.args_prefix, 'echo "hello cmd world" && echo ok-line-2'],
    process.cwd(),
    process.env,
    (stream, data) => {
      if (stream === 'stdout') stdout += data.toString('utf8');
      else stderr += data.toString('utf8');
    },
  );
  await new Promise<void>((resolve) => exec.child.once('close', () => resolve()));
  assert.equal(exec.error, null, stderr);
  assert.equal(exec.exitCode, 0, stderr);
  assert.match(stdout, /"hello cmd world"/);
  assert.match(stdout, /ok-line-2/);
  void t;
});
