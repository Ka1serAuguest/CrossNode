import { test } from 'node:test';
import { CrossnodeError } from '../packages/contracts/src/index.ts';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { Duplex, PassThrough } from 'node:stream';
import { agentProfileSchema } from '../packages/agent-host/src/profile.ts';
import type { AgentProfileRecord, NativeConfig } from '../packages/agent-host/src/profile.ts';
import { runtimeSettings } from '../packages/agent-host/src/runtime-settings.ts';
import {
  inspectNativeConfiguration,
  nativeAgentEnvironment,
  nativeCodexArguments,
  nativeContentHash,
  readDshProviderReference,
} from '../packages/agent-host/src/native-config.ts';
import {
  diagnoseLocalAgent,
  readCodexNativeAccount,
  redactCodexAccountStatus,
  unavailableNativeDiagnostic,
} from '../packages/agent-host/src/native-diagnostics.ts';
import { runCodex } from '../packages/agent-host/src/codex.ts';
import { prepareDshProfile, runDsh } from '../packages/agent-host/src/dsh.ts';
import {
  diagnoseAgentProfile,
  previewAgentProfile,
} from '../packages/coordinator/src/agent-runtime.ts';
import type { Nodes } from '../packages/coordinator/src/nodes.ts';
import type { BridgeClient } from '../packages/mcp-bridge/src/client.ts';
import type { ClientChannel } from 'ssh2';
import { canonical, hash } from '../packages/p0-host/src/hash.ts';

async function fixture(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-native-config-'));
  t.after(async () => {
    const resolved = await fs.realpath(directory);
    assert.equal(resolved, path.resolve(directory));
    assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('crossnode-native-config-'));
    await fs.rm(resolved, { recursive: true });
  });
  const home = path.join(directory, 'native-home');
  await fs.mkdir(home);
  const cli = path.join(directory, 'fixture-cli.mjs');
  const log = path.join(directory, 'requests.jsonl');
  await fs.writeFile(
    cli,
    `
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const send=value=>console.log(JSON.stringify(value));
const log=value=>{ if(process.env.NATIVE_FIXTURE_LOG) appendFileSync(process.env.NATIVE_FIXTURE_LOG,JSON.stringify(value)+'\\n'); };
log({argv:process.argv.slice(2),home:process.env.CODEX_HOME,config:process.env.CLAUDE_CONFIG_DIR});
if(process.argv.includes('--version')) { console.log('synthetic-agent '+(process.env.NATIVE_FIXTURE_VERSION||'0.134.0')); process.exit(0); }
if(process.argv.slice(2).join(' ')==='auth status') { process.stderr.write("error: unknown command 'auth'\\n"); process.exit(1); }
process.stderr.write('synthetic private stderr must never escape diagnostics\\n');
createInterface({input:process.stdin}).on('line',line=>{
 const message=JSON.parse(line); log({method:message.method,params:message.params});
 if(message.method==='initialize') send({id:message.id,result:{}});
 if(message.method==='account/read') {
   if(process.env.NATIVE_FIXTURE_MODE==='hang') return;
   if(process.env.NATIVE_FIXTURE_MODE==='malformed') { console.log('synthetic-secret-private-error'); return; }
   if(process.env.NATIVE_FIXTURE_MODE==='overflow') { console.log('x'.repeat(300000)); return; }
   send({id:message.id,result:{requiresOpenaiAuth:process.env.NATIVE_FIXTURE_MODE!=='external',account:process.env.NATIVE_FIXTURE_MODE==='absent'?null:{type:'chatgpt',email:'fixture-private@example.invalid',accessToken:'synthetic-secret-not-for-storage',planType:'private-plan'}}});
 }
 if(message.method==='config/read')send({id:message.id,result:{config:{mcp_servers:{foreign:{}},plugins:{foreign:{}}}}});
 if(message.method==='thread/start')send({id:message.id,result:{thread:{id:'fixture-thread'},model:'fixture-model'}});
 if(message.method==='turn/start') throw new Error('No model turn is allowed in this fixture.');
});`,
  );
  const base = agentProfileSchema.parse({
    id: 'fixture-native',
    name: 'Native fixture',
    node_id: 'local',
    provider: 'codex',
    executable: process.execPath,
    executable_args: [cli],
  });
  return { directory, home, cli, log, base };
}

function record(profile: ReturnType<typeof agentProfileSchema.parse>): AgentProfileRecord {
  return {
    ...profile,
    revision: 1,
    created_at: '2026-10-24T00:00:00.000Z',
    updated_at: '2026-10-24T00:00:00.000Z',
    archived_at: null,
  };
}

function environment(t: TestContext, values: NodeJS.ProcessEnv) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test('remote Windows profiles accept drive paths while Linux profiles still require POSIX paths', () => {
  const profile = record(agentProfileSchema.parse({ id: 'remote-profile', name: 'Remote', node_id: 'server',
    provider: 'claude', executable: 'C:/Users/Agent/claude.exe',
    native_config: { kind: 'claude', config_dir: 'C:/Users/Agent/.claude' } }));
  const config = { id: 'server', remote_platform: 'windows', remote_root: 'C:/Users/Agent/.crossnode', remote_node: 'C:/node/node.exe' };
  assert.equal(previewAgentProfile(profile, {config: () => config} as unknown as Nodes).executable, profile.executable);
  assert.throws(() => previewAgentProfile(profile, {config: () => ({...config, remote_platform: undefined})} as unknown as Nodes),
    {code: 'INVALID_CONFIG'});
  assert.throws(() => previewAgentProfile({ ...profile, executable: 'C:/Users/Agent/claude.cmd' },
    {config: () => config} as unknown as Nodes), {code: 'INVALID_CONFIG'});
});

test('native references are optional and preserve legacy profiles and effective hashes', async (t) => {
  const f = await fixture(t);
  assert.equal(Object.hasOwn(f.base, 'native_config'), false);
  const settings = runtimeSettings(f.base);
  assert.equal(Object.hasOwn(settings, 'native_config'), false);
  const preview = previewAgentProfile(record(f.base), {} as Nodes);
  const legacy = {
    provider: 'codex',
    node_id: 'local',
    node_runtime_hash: null,
    executable: process.execPath,
    executable_args: [f.cli],
    model: null,
    runtime: {
      web_search: 'disabled',
      reasoning_effort: undefined,
      max_turns: undefined,
      environment_keys: [],
      dsh: undefined,
    },
  };
  assert.equal(preview.runtime_hash, hash(canonical(legacy)));
  for (const native_config of [
    { kind: 'claude', config_dir: f.home },
    { kind: 'codex' },
    { kind: 'codex', home: 'relative' },
    { kind: 'codex', profile: '--allow-shell' },
    { kind: 'codex', home: f.home, api_key: 'must-not-store' },
    { kind: 'codex', home: f.home, config_sha256: 'wrong-hash' },
  ])
    assert.equal(agentProfileSchema.safeParse({ ...f.base, native_config }).success, false);
});

test('Codex pins base and named overlay without touching credentials or writing native files', async (t) => {
  const f = await fixture(t);
  const config = path.join(f.home, 'config.toml');
  const overlay = path.join(f.home, 'work.config.toml');
  await fs.writeFile(config, 'model_provider = "example"\n');
  await fs.writeFile(overlay, 'model = "fixture-model"\n');
  await fs.mkdir(path.join(f.home, 'auth.json')); // A read attempt would fail: it is deliberately not a file.
  const native: NativeConfig = { kind: 'codex', home: f.home, profile: 'work' };
  const report = await inspectNativeConfiguration('codex', native);
  assert.equal(report.binding_status, 'unpinned');
  assert.match(report.content_hash!, /^sha256:/);
  await assert.rejects(
    nativeAgentEnvironment('codex', runtimeSettings({ ...f.base, native_config: native })),
    { code: 'NATIVE_CONFIG_UNPINNED' },
  );
  const pinned = { ...native, config_sha256: report.content_hash! };
  const env = await nativeAgentEnvironment(
    'codex',
    runtimeSettings({ ...f.base, native_config: pinned }),
    { PATH: 'synthetic-path', CODEX_HOME: 'must-not-inherit', PRIVATE_KEY: 'must-not-inherit' },
  );
  assert.equal(env.CODEX_HOME, f.home);
  assert.equal(env.PRIVATE_KEY, undefined);
  assert.deepEqual(nativeCodexArguments(pinned), ['--profile', 'work']);
  await fs.writeFile(overlay, 'model = "changed-fixture-model"\n');
  await assert.rejects(
    nativeAgentEnvironment('codex', runtimeSettings({ ...f.base, native_config: pinned })),
    { code: 'NATIVE_CONFIG_CHANGED' },
  );
  const changed = await inspectNativeConfiguration('codex', pinned);
  assert.equal(changed.binding_status, 'changed');
  assert.notEqual(changed.content_hash, pinned.config_sha256);
  await fs.writeFile(overlay, 'model = "fixture-model"\n');
  await fs.writeFile(config, 'model_provider = "changed-endpoint"\n');
  await assert.rejects(
    nativeAgentEnvironment('codex', runtimeSettings({ ...f.base, native_config: pinned })),
    { code: 'NATIVE_CONFIG_CHANGED' },
  );
  assert.deepEqual((await fs.readdir(f.home)).sort(), [
    'auth.json',
    'config.toml',
    'work.config.toml',
  ]);
});

test('Codex accepts native bookkeeping and inference defaults but keeps launch inputs bound', async (t) => {
  const f = await fixture(t);
  const config = path.join(f.home, 'config.toml');
  const native = { kind: 'codex' as const, home: f.home };
  const before = 'model_provider = "work"\nmodel = "first"\n[model_providers.work]\nbase_url = "https://example.invalid"\n';
  await fs.writeFile(config, before);
  const pin = (await inspectNativeConfiguration('codex', native)).content_hash!;
  const pinned = { ...native, config_sha256: pin };
  const runtime = runtimeSettings({ ...f.base, native_config: pinned });
  const after = [
    '# rewritten by Codex', 'model="second"', 'model_reasoning_effort="high"',
    'service_tier="fast"', 'model_provider="work"', '[projects."D:/my.project"]',
    'trust_level="trusted"', '[tui]', 'status_line=["model-name"]', 'theme="monokai"',
    '[notice]', 'hide_rate_limit_model_nudge=true',
    '[model_providers.work]', 'base_url="https://example.invalid"',
  ].join('\r\n');
  await fs.writeFile(config, after);
  assert.equal((await nativeAgentEnvironment('codex', runtime)).CODEX_HOME, f.home);
  const report = await inspectNativeConfiguration('codex', pinned, process.env, true);
  assert.equal(report.binding_status, 'pinned');
  assert.equal(report.content_hash, pin);
  assert.equal(report.reason, null);
  for (const changed of [
    after.replace('example.invalid', 'other.invalid'),
    after.replace('[tui]', '[tui]\nresume_cwd="session"'),
    after + '\nrequires_openai_auth=true',
    'notify=["new-command"]\n' + after,
    'approval_policy="never"\n' + after,
    after + '\n[mcp_servers.tool]\ncommand="new-command"',
    after.replace('trust_level="trusted"', 'trust_level="trusted"\nextra="unknown"'),
    'new_unknown_key=true\n' + after,
    'broken="unterminated',
  ]) {
    await fs.writeFile(config, changed);
    await assert.rejects(nativeAgentEnvironment('codex', runtime), { code: 'NATIVE_CONFIG_CHANGED' });
    assert.equal((await inspectNativeConfiguration('codex', pinned)).binding_status, 'changed');
  }
});

test('Store notification upgrades preserve v1, v2 and stable pins without accepting other edits',
  { skip: process.platform !== 'win32' }, async t => {
    const f = await fixture(t);
    const originalRoot = process.env.ProgramFiles;
    const root = path.join(f.directory, 'Program Files');
    process.env.ProgramFiles = root;
    t.after(() => {
      if (originalRoot === undefined) delete process.env.ProgramFiles;
      else process.env.ProgramFiles = originalRoot;
    });
    const pkg = (v: string) => path.join(root, 'WindowsApps', 'OpenAI.Codex_' + v + '_x64__2p2nqsd0c76g0');
    const helper = (v: string) => path.join(pkg(v), 'app', 'resources', 'cua_node', 'bin',
      'node_modules', '@oai', 'sky', 'bin', 'windows', 'codex-computer-use.exe');
    const prior = '26.1209.4107.0';
    const next = '26.1209.5187.0';
    const config = path.join(f.home, 'config.toml');
    const source = { LOCALAPPDATA: f.directory };
    const native = { kind: 'codex' as const, home: f.home };
    const check = (pin?: string) => inspectNativeConfiguration('codex',
      { ...native, config_sha256: pin }, source, !!pin);
    const input = (exe: string, arg = 'notify') => 'notify=' + JSON.stringify([exe, arg]) + '\n';
    const sibling = '\n[mcp_servers.node_repl]\ncommand=' + JSON.stringify(path.join(pkg(prior), 'node_repl.exe'));
    const install = async (exe: string) => {
      await fs.mkdir(path.dirname(exe), { recursive: true });
      await fs.writeFile(exe, 'fixture');
    };
    await fs.writeFile(config, input(helper(prior)) + sibling);
    // Before the helper exists we still get the original v2 digest.
    const oldV2 = (await check()).content_hash!;
    const oldV1 = nativeContentHash(JSON.stringify({
      format: 'codex-native-config-v1', base: nativeContentHash(await fs.readFile(config)),
      profile: null, overlay: null,
    }));
    await fs.writeFile(config, input(helper(prior)));
    const withoutSibling = (await check()).content_hash!;
    await install(helper(prior));
    const stable = (await check(withoutSibling)).content_hash!;
    assert.notEqual(stable, withoutSibling);
    await fs.unlink(helper(prior));
    await install(helper(next));
    await fs.writeFile(config, input(helper(next)));
    assert.equal((await check(stable)).content_hash, stable);
    assert.equal((await check(withoutSibling)).binding_status, 'pinned');
    const hint = path.join(f.directory, 'Crossnode', 'cache', 'codex-store-versions', withoutSibling.slice(7) + '.txt');
    assert.equal(await fs.readFile(hint, 'utf8'), prior);
    await fs.writeFile(hint, '1.2.3.4');
    await assert.rejects(check(withoutSibling), { code: 'NATIVE_CONFIG_CHANGED' });
    await fs.writeFile(config, input(helper(next)) + sibling);
    for (const old of [oldV1, oldV2]) assert.equal((await check(old)).binding_status, 'pinned');
    for (const changed of [
      input(helper(next), 'other'), input(helper(next)) + 'approval_policy="never"\n',
      input(helper(next).replace('WindowsApps', 'Other')),
      input(helper(next).replace('2p2nqsd0c76g0', 'otherpublisher')),
      input(helper(next).replace('computer-use', 'different')),
      input(helper(next).replace('_x64__', '_arm64__')),
      input(helper(next).replace(next, '')), input('custom.exe'), '',
    ]) {
      await fs.writeFile(config, changed);
      await assert.rejects(check(stable), { code: 'NATIVE_CONFIG_CHANGED' });
      await fs.writeFile(config, changed + sibling);
      await assert.rejects(check(oldV2), { code: 'NATIVE_CONFIG_CHANGED' });
    }
    await fs.writeFile(config, input(helper(next)) + sibling + 'args=["changed"]\n');
    await assert.rejects(check(oldV2), { code: 'NATIVE_CONFIG_CHANGED' });
  });

test('Codex v1 pins accept only proven predecessors and issue a stable new digest on reload', async (t) => {
  const f = await fixture(t);
  const config = path.join(f.home, 'config.toml');
  const original = 'model_provider = "work"\n';
  const previous = {
    kind: 'codex' as const, home: f.home,
    config_sha256: nativeContentHash(JSON.stringify({
      format: 'codex-native-config-v1', base: nativeContentHash(original), profile: null, overlay: null,
    })),
  };
  const verify = () => inspectNativeConfiguration('codex', previous, process.env, true);
  await fs.writeFile(config, original);
  const upgraded = (await verify()).content_hash!;
  assert.notEqual(upgraded, previous.config_sha256);
  const appended = original + '\n[projects."D:/work"]\ntrust_level = "trusted"\n';
  await fs.writeFile(config, appended);
  assert.equal((await verify()).content_hash, upgraded);
  const multiple = appended + '\r\n[projects."D:/another"]\r\ntrust_level="untrusted"\r\n';
  await fs.writeFile(config, multiple);
  assert.equal((await verify()).content_hash, upgraded);
  await fs.writeFile(config, multiple + '\n[mcp_servers.new]\ncommand="changed"');
  await assert.rejects(verify(), { code: 'NATIVE_CONFIG_CHANGED' });
  await fs.writeFile(config, 'model_reasoning_effort="high"\n' + original);
  await assert.rejects(verify(), { code: 'NATIVE_CONFIG_CHANGED' });
  await fs.writeFile(config + '.bak', original);
  assert.equal((await verify()).content_hash, upgraded);
  await fs.writeFile(config, appended + '\n[mcp_servers.example]\ncommand="other"');
  await assert.rejects(verify(), { code: 'NATIVE_CONFIG_CHANGED' });
  await fs.writeFile(config + '.bak', await fs.readFile(config));
  await assert.rejects(verify(), { code: 'NATIVE_CONFIG_CHANGED' });
});

test('native directories must exist and Claude directory references do not import settings or arbitrary environment', async (t) => {
  const f = await fixture(t);
  const nonexistent = path.join(f.directory, 'missing-home');
  await assert.rejects(
    inspectNativeConfiguration('claude', { kind: 'claude', config_dir: nonexistent }),
    { code: 'NATIVE_CONFIG_UNAVAILABLE' },
  );
  await assert.rejects(fs.stat(nonexistent), { code: 'ENOENT' });
  await fs.mkdir(path.join(f.home, 'settings.json')); // Not read or copied by the adapter.
  const profile = agentProfileSchema.parse({
    ...f.base,
    provider: 'claude',
    native_config: { kind: 'claude', config_dir: f.home },
    environment_keys: ['ANTHROPIC_API_KEY'],
  });
  const env = await nativeAgentEnvironment('claude', runtimeSettings(profile), {
    ANTHROPIC_API_KEY: 'synthetic-secret',
    CLAUDE_CONFIG_DIR: 'wrong-directory',
    NODE_OPTIONS: '--eval=unsafe',
  });
  assert.equal(env.CLAUDE_CONFIG_DIR, f.home);
  assert.equal(env.ANTHROPIC_API_KEY, 'synthetic-secret');
  assert.equal(env.NODE_OPTIONS, undefined);
  const status = await inspectNativeConfiguration('claude', profile.native_config);
  assert.equal(status.reason, 'NATIVE_CONFIG_DIRECTORY_REFERENCE');
});

test('Codex native account diagnostic uses only initialize/account-read with refresh false and strips PII', async (t) => {
  const f = await fixture(t);
  const result = await readCodexNativeAccount({
    executable: process.execPath,
    executableArgs: [f.cli],
    environment: { ...process.env, NATIVE_FIXTURE_LOG: f.log },
  });
  assert.equal(result.state, 'native_account_present');
  assert.equal(result.credential_usability_verified, false);
  const requests = (await fs.readFile(f.log, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    requests.filter((row) => row.method).map((row) => row.method),
    ['initialize', 'initialized', 'account/read'],
  );
  assert.deepEqual(requests.find((row) => row.method === 'account/read').params, {
    refreshToken: false,
  });
  for (const value of ['fixture-private', 'synthetic-secret', 'private-plan', 'stderr'])
    assert.equal(JSON.stringify(result).includes(value), false);
  assert.equal(
    redactCodexAccountStatus({ account: null, requiresOpenaiAuth: true }).state,
    'native_account_absent',
  );
  assert.equal(
    redactCodexAccountStatus({ account: null, requiresOpenaiAuth: false }).state,
    'external_provider',
  );
  assert.equal(
    redactCodexAccountStatus({
      account: { type: 'apiKey', apiKey: 'secret' },
      requiresOpenaiAuth: true,
    }).mechanism,
    'api_key',
  );
  assert.equal(
    redactCodexAccountStatus({ account: { type: 'future' }, requiresOpenaiAuth: true }).state,
    'unknown',
  );
});

test(
  'Codex account diagnostic is bounded and never leaks malformed CLI output',
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    for (const mode of ['hang', 'malformed', 'overflow']) {
      const report = await readCodexNativeAccount({
        executable: process.execPath,
        executableArgs: [f.cli],
        environment: { ...process.env, NATIVE_FIXTURE_MODE: mode },
        timeoutMs: mode === 'hang' ? 100 : 3000,
      });
      assert.equal(report.state, 'unknown');
      assert.equal(JSON.stringify(report).includes('synthetic-secret'), false);
      assert.ok(
        [
          'CODEX_ACCOUNT_CHECK_TIMEOUT',
          'CODEX_ACCOUNT_CHECK_FAILED',
          'CODEX_ACCOUNT_CHECK_LIMIT',
        ].includes(report.reason!),
      );
    }
  },
);

test('local diagnostics distinguish OS identity, environment presence, version, pins and model validation', async (t) => {
  const f = await fixture(t);
  environment(t, { NATIVE_FIXTURE_LOG: f.log, NATIVE_FIXTURE_KEY: 'synthetic-private-value' });
  const profile = agentProfileSchema.parse({
    ...f.base,
    environment_keys: ['NATIVE_FIXTURE_LOG', 'NATIVE_FIXTURE_KEY'],
    native_config: { kind: 'codex', home: f.home },
  });
  const unpinned = await diagnoseLocalAgent(profile);
  assert.equal(unpinned.executable.available, true);
  assert.equal(unpinned.authentication.state, 'unknown');
  assert.equal(unpinned.authentication.reason, 'NATIVE_CONFIGURATION_NOT_PINNED');
  assert.equal(unpinned.execution.actual_user, os.userInfo().username);
  assert.equal(unpinned.execution.checked, true);
  assert.ok(unpinned.environment.every((entry) => entry.present));
  const pinned = {
    ...profile,
    native_config: {
      kind: 'codex' as const,
      home: f.home,
      config_sha256: unpinned.native_configuration.content_hash!,
    },
  };
  const report = await diagnoseAgentProfile(record(pinned), {} as Nodes);
  assert.equal(report.authentication.state, 'native_account_present');
  assert.equal(report.model_called, false);
  assert.equal(report.model_verified, false);
  assert.equal(report.remote_verified, false);
  assert.equal(JSON.stringify(report).includes('synthetic-private-value'), false);
  const missing = await diagnoseLocalAgent({
    ...profile,
    environment_keys: ['NATIVE_FIXTURE_NEVER_SET'],
  });
  assert.equal(missing.environment[0].present, false);
  assert.equal(missing.executable.reason, 'ENVIRONMENT_UNAVAILABLE');
  assert.equal(
    (await diagnoseLocalAgent({ ...f.base, provider: 'claude' })).authentication.reason,
    'AUTH_STATUS_UNSUPPORTED',
  );
});

test(
  'Codex named-profile launches retain isolation overrides and reject unsupported older semantics',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.home, 'selected.config.toml'), 'model = "fixture-model"');
    const native = { kind: 'codex' as const, home: f.home, profile: 'selected' };
    const pin = await inspectNativeConfiguration('codex', native);
    const options = {
      executable: process.execPath,
      executableArgs: [f.cli],
      cwd: f.directory,
      prompt: 'fixture only',
      nativeConfig: { ...native, config_sha256: pin.content_hash! },
      env: { ...process.env, NATIVE_FIXTURE_LOG: f.log },
      bridge: {} as BridgeClient,
      signal: AbortSignal.timeout(10000),
      emit: () => {},
      stderr: () => {},
      probeOnly: true,
    };
    await fs.writeFile(path.join(f.home, 'config.toml'), '[projects."example"]\ntrust_level="trusted"');
    assert.equal((await runCodex(options)).status, 'probe_only');
    const rows = (await fs.readFile(f.log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const launched = rows.find((row) => row.argv?.includes('app-server'));
    assert.equal(launched.home, f.home);
    assert.equal(launched.argv[launched.argv.indexOf('--profile') + 1], 'selected');
    const thread = rows.find((row) => row.method === 'thread/start');
    assert.equal(thread.params.config['features.shell_tool'], false);
    assert.equal(thread.params.config['mcp_servers.foreign.enabled'], false);
    assert.equal(thread.params.config['plugins.foreign.enabled'], false);
    assert.ok(!rows.some((row) => row.method === 'turn/start'));
    await assert.rejects(
      runCodex({ ...options, env: { ...options.env, NATIVE_FIXTURE_VERSION: '0.100.0' } }),
      { code: 'NATIVE_PROFILE_UNSUPPORTED' },
    );
  },
);

async function dshFixture(t: TestContext) {
  const f = await fixture(t);
  const providerFile = path.join(f.directory, 'provider.json');
  const document = {
    providers: {
      'selected-route': {
        apiKeyEnv: 'NATIVE_FIXTURE_KEY',
        api: 'openai-responses',
        baseURL: 'https://fixture.invalid/v1',
        models: [{ id: 'fixture-model', input: ['text', 'image'] }],
      },
    },
  };
  const raw = JSON.stringify(document);
  await fs.writeFile(providerFile, raw);
  const native = {
    kind: 'dsh' as const,
    provider_file: providerFile,
    provider: 'selected-route',
    provider_sha256: nativeContentHash(raw),
  };
  const mcpConfig = path.join(f.directory, 'mcp.json');
  await fs.writeFile(
    mcpConfig,
    JSON.stringify({
      mcpServers: {
        crossnode: {
          command: process.execPath,
          args: ['fixture.mjs'],
          env: { CROSSNODE_BRIDGE_CONFIG: path.join(f.directory, 'bridge.json') },
        },
      },
    }),
  );
  const dsh = {
    home: path.join(f.directory, 'controlled-home'),
    profile: 'crossnode',
    provider: 'selected-route',
    patches: [],
  };
  return { ...f, document, raw, native, mcpConfig, dsh };
}

test('DSH provider reference is selected, pinned, data-only and separate from its tool guard', async (t) => {
  const f = await dshFixture(t);
  const profile = agentProfileSchema.parse({
    ...f.base,
    provider: 'dsh',
    model: 'fixture-model',
    native_config: f.native,
    dsh: f.dsh,
    environment_keys: ['NATIVE_FIXTURE_KEY'],
  });
  assert.equal(profile.dsh?.provider, 'selected-route');
  assert.equal(
    agentProfileSchema.safeParse({ ...profile, native_config: undefined }).success,
    false,
  );
  const value = await readDshProviderReference(f.native);
  assert.equal(value.provider.apiKeyEnv, 'NATIVE_FIXTURE_KEY');
  const env = await nativeAgentEnvironment('dsh', runtimeSettings(profile), {
    NATIVE_FIXTURE_KEY: 'synthetic-provider-secret',
  });
  assert.equal(env.NATIVE_FIXTURE_KEY, 'synthetic-provider-secret');
  await assert.rejects(
    nativeAgentEnvironment(
      'dsh',
      { ...runtimeSettings(profile), environment_keys: [] },
      { NATIVE_FIXTURE_KEY: 'synthetic-provider-secret' },
    ),
    { code: 'ENVIRONMENT_UNAVAILABLE' },
  );
  const prepared = await prepareDshProfile({
    dsh: f.dsh,
    nativeConfig: f.native,
    cwd: f.directory,
    mcpConfig: f.mcpConfig,
  });
  try {
    const text = await fs.readFile(
      path.join(prepared.home, 'profiles', prepared.profile, 'cordis.patch.yml'),
      'utf8',
    );
    const rows = JSON.parse(text)[0].insert;
    assert.equal(
      rows.find((row: any) => row.id === 'llm-selected-provider').name,
      '@deepseek-ai/dsh-llm-pi-ai',
    );
    assert.equal(
      rows.find((row: any) => row.id === 'llm-selected-provider').config.providers['selected-route']
        .apiKeyEnv,
      'NATIVE_FIXTURE_KEY',
    );
    assert.ok(
      rows.find((row: any) => row.id === 'sdk-jsonrpc-server').inject.includes('crossnodeGuard'),
    );
    assert.ok(
      !rows.some((row: any) =>
        /terminal|tool-fs|tool-bash|tool-pwsh|subagent|tool-cordis/.test(row.name),
      ),
    );
    assert.equal(text.includes('synthetic-provider-secret'), false);
    assert.equal(await fs.readFile(f.native.provider_file, 'utf8'), f.raw);
  } finally {
    await prepared.release();
  }
});

test('DSH rejects changed references, credential files, inline secrets, headers and arbitrary plugins before creating state', async (t) => {
  const f = await dshFixture(t);
  await fs.writeFile(f.native.provider_file, f.raw + '\n');
  await assert.rejects(readDshProviderReference(f.native), { code: 'NATIVE_CONFIG_CHANGED' });
  const { provider_sha256: _pin, ...unpinned } = f.native;
  await assert.rejects(readDshProviderReference(unpinned), { code: 'NATIVE_CONFIG_UNPINNED' });
  for (const extra of [
    { apiKey: 'synthetic-secret' },
    { headers: { Authorization: 'Bearer synthetic-secret' } },
    { plugin: 'file:///unsafe.mjs' },
    { apiKeyEnv: 'NODE_OPTIONS' },
    { baseURL: 'https://user:pass@fixture.invalid/v1' },
    { baseURL: 'https://fixture.invalid/v1?token=secret' },
  ]) {
    const document = {
      providers: { 'selected-route': { ...f.document.providers['selected-route'], ...extra } },
    };
    await fs.writeFile(f.native.provider_file, JSON.stringify(document));
    await assert.rejects(
      prepareDshProfile({
        dsh: f.dsh,
        nativeConfig: unpinned,
        cwd: f.directory,
        mcpConfig: f.mcpConfig,
      }),
      { code: 'NATIVE_CONFIG_UNSUPPORTED' },
    );
    await assert.rejects(fs.stat(f.dsh.home), { code: 'ENOENT' });
  }
  const credentialFile = path.join(f.directory, 'auth.json');
  await fs.writeFile(credentialFile, f.raw);
  await assert.rejects(readDshProviderReference({ ...f.native, provider_file: credentialFile }), {
    code: 'SCOPE_DENIED',
  });
});

test(
  'DSH SDK fixture uses the selected provider while keeping the executor guard mandatory',
  { timeout: 12000 },
  async (t) => {
    const f = await dshFixture(t);
    const source = await fs.readFile(path.resolve('tests/fixtures/fake-dsh.mjs'), 'utf8');
    const cli = path.join(f.directory, 'custom-route-fixture.mjs');
    await fs.writeFile(cli, source.replaceAll("'deepseek-official'", "'selected-route'"));
    const result = await runDsh({
      executable: process.execPath,
      executableArgs: [cli],
      cwd: f.directory,
      prompt: 'fixture only',
      model: 'fixture-model',
      reasoningEffort: 'high',
      dsh: f.dsh,
      nativeConfig: f.native,
      mcpConfig: f.mcpConfig,
      environment: { ...process.env, NATIVE_FIXTURE_KEY: 'synthetic-secret' },
      signal: AbortSignal.timeout(8000),
      emit: () => {},
      stderr: () => {},
    });
    assert.equal(result.status, 'completed');
  },
);

test('remote diagnostics use the selected OS user and stdin bundle without SSH side effects or environment values', async (t) => {
  const f = await fixture(t);
  const remote = {
    id: 'remote-fixture',
    name: 'Fixture',
    host: 'fixture.invalid',
    port: 22,
    username: 'root',
    execution_user: 'agent',
    host_key_sha256: 'SHA256:' + 'A'.repeat(43),
    remote_root: '/opt/crossnode',
    remote_node: '/usr/bin/node',
    remote_claude: '/opt/claude',
    remote_codex: '/opt/codex',
  };
  const profile = agentProfileSchema.parse({
    ...f.base,
    node_id: remote.id,
    executable: '/opt/codex',
    executable_args: [],
    environment_keys: ['NATIVE_FIXTURE_KEY'],
  });
  const result = unavailableNativeDiagnostic(profile, null);
  result.execution = {
    checked: true,
    actual_user: 'agent',
    actual_uid: 1001,
    home_source: 'HOME',
    home_matches_os_account: true,
  };
  let command = '';
  let transferred = '';
  const channel = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      transferred += chunk.toString();
      callback();
    },
    final(callback) {
      callback();
      queueMicrotask(() => {
        channel.push(JSON.stringify(result));
        setImmediate(() => channel.emit('close', 0));
      });
    },
  }) as unknown as ClientChannel;
  channel.stderr = new PassThrough() as any;
  channel.close = () => channel;
  const nodes = {
    config: () => remote,
    live: new Map([[remote.id, {}]]),
    ensureConnected: async () => {},
    exec: async (_id: string, value: string) => {
      command = value;
      return channel;
    },
  } as unknown as Nodes;
  const report = await diagnoseAgentProfile(record(profile), nodes);
  assert.equal(report.remote_verified, true);
  assert.equal(report.requested_execution_user, 'agent');
  assert.equal(report.execution.actual_user, 'agent');
  assert.equal(report.execution_user_matches_request, true);
  assert.match(command, /runuser -u 'agent' -- '\/usr\/bin\/node' '--input-type=module' '-'/);
  assert.ok(transferred.includes('refreshToken: false'));
  assert.equal(command.includes('synthetic-secret'), false);
  assert.equal(report.model_called, false);
  nodes.live.clear();
  nodes.ensureConnected = async () => { throw new CrossnodeError('AUTH_REQUIRED', 'Saved SSH authentication is required.'); };
  assert.equal(
    (await diagnoseAgentProfile(record(profile), nodes)).executable.reason,
    'AUTH_REQUIRED',
  );
});

test(
  'diagnostic bundle runs from stdin on a local Node fixture, without a remote deployment file',
  { timeout: 12000 },
  async (t) => {
    const f = await fixture(t);
    const bundle = await fs.readFile(
      path.resolve('dist/remote/crossnode-agent-diagnostics.mjs'),
      'utf8',
    );
    const profile = { ...f.base, provider: 'claude' };
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-',
          '--profile-base64',
          Buffer.from(JSON.stringify(profile)).toString('base64'),
        ],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.once('error', reject);
      child.once('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(stderr))));
      child.stdin.end(bundle);
    });
    const report = JSON.parse(output);
    assert.equal(report.model_called, false);
    assert.equal(report.executable.available, true);
    assert.equal(report.authentication.reason, 'AUTH_STATUS_UNSUPPORTED');
  },
);
