import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import type { Client, ClientChannel } from 'ssh2';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { Nodes } from '../packages/coordinator/src/nodes.ts';
import { AgentProfiles } from '../packages/coordinator/src/agent-profiles.ts';
import { AgentConnectionTests } from '../packages/coordinator/src/agent-connection-tests.ts';

const terminal = new Set(['succeeded', 'failed', 'unknown', 'cancelled']);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(read: () => T | Promise<T>, ready: (value: T) => boolean, timeout = 8000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (ready(value)) return value;
    await pause(15);
  } while (Date.now() < deadline);
  throw new Error('Agent connection test fixture did not reach the expected state.');
}

async function setup(
  t: TestContext,
  options: ConstructorParameters<typeof AgentConnectionTests>[3] = {},
) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-agent-connection-'));
  const fixture = await createFixture(path.join(directory, 'fixture'));
  const host = await Host.open(fixture.config);
  await host.listen();
  const db = new DatabaseSync(path.join(fixture.state, 'catalogue.sqlite'));
  const nodes = new Nodes(db);
  const profiles = new AgentProfiles(db);
  const tests = new AgentConnectionTests(
    db,
    nodes,
    path.join(fixture.state, 'agent-tests'),
    options,
  );
  const versionLog = path.join(directory, 'version-checks.txt');
  const release = path.join(directory, 'release-check.txt');
  const cli = path.join(directory, 'synthetic-cli.mjs');
  await fs.writeFile(
    cli,
    `import fs from 'node:fs';
if (process.argv.includes('--version')) {
  fs.appendFileSync(${JSON.stringify(versionLog)}, 'version\\n');
  if (fs.existsSync(${JSON.stringify(release)})) {
    console.log('Synthetic Claude 1.2.3');
  } else {
    const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);console.log('Synthetic Claude 1.2.3');}},10);
  }
} else { throw new Error('Configuration tests must not call a model'); }
`,
  );
  t.after(async () => {
    // Release a synthetic version check if a preceding assertion failed.
    await fs.writeFile(release, 'release');
    await tests.close();
    nodes.close();
    db.close();
    await host.close();
    assert.equal(await fs.realpath(directory), path.resolve(directory));
    assert.equal(path.dirname(directory), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('crossnode-agent-connection-'));
    await fs.rm(directory, { recursive: true });
  });
  const draft = {
    provider: 'claude' as const,
    node_id: 'local',
    executable: process.execPath,
    executable_args: [cli],
  };
  const checks = async () =>
    (await fs.readFile(versionLog, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  return { directory, fixture, host, db, nodes, profiles, tests, draft, checks, release };
}

for (const version of ['1.5.27', '1.6.0']) test('Antigravity CLI check annotates only newer versions: ' + version, async t => {
  const f = await setup(t);
  await fs.writeFile(f.draft.executable_args[0], `
    import { createInterface } from 'node:readline';
    if (process.argv.includes('--version')) console.log('${version}');
    else createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      const result = method === 'initialize'
        ? { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '${version}' }, agentCapabilities: {} }
        : { sessionId: 'profile-test', configOptions: [{ id: 'model', category: 'model', type: 'select',
          currentValue: 'fixture', options: [{ value: 'fixture', name: 'Fixture' }] }] };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  `);
  const profile = { ...f.draft, provider: 'antigravity' as const,
    native_config: { kind: 'antigravity' as const, gemini_dir: path.join(f.directory, '.gemini') } };
  const { id } = await f.tests.start({ id: 'agy-configuration', profile, mode: 'configuration' });
  const result = await until(() => f.tests.get(id), value => terminal.has(value.state));
  assert.equal(result.state, 'succeeded', result.reason ?? '');
  assert.equal(result.cli_check?.version, version);
  assert.equal(result.cli_check?.version_verified, version === '1.6.0' ? false : undefined);
  assert.equal(result.model_call_attempted, false);
});

test('Draft configuration tests are replay-safe and never create profiles, sessions, grants or project effects', async (t) => {
  const f = await setup(t);
  await fs.writeFile(f.release, 'release');
  const grants = JSON.stringify(f.host.config.grants);
  const input = { id: 'draft-configuration', profile: f.draft, mode: 'configuration' as const };
  const first = await f.tests.start(input);
  assert.equal(first.configuration_saved, false);
  assert.equal(first.project_access, false);
  assert.equal(first.tools_enabled, false);
  const completed = await until(
    () => f.tests.get(input.id),
    (value) => terminal.has(value.state),
  );
  assert.equal(completed.state, 'succeeded');
  assert.equal(completed.cli_check?.version, '1.2.3');
  assert.equal(completed.model_call_attempted, false);
  assert.equal(completed.model_response_verified, false);
  assert.equal(await f.checks(), 1);
  const repeated = await f.tests.start(input);
  assert.equal(repeated.id, input.id);
  assert.equal(repeated.state, 'succeeded');
  assert.equal(await f.checks(), 1);
  await assert.rejects(
    f.tests.start({ ...input, profile: { ...f.draft, model: 'different-model' } }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );
  assert.deepEqual(f.profiles.list(), []);
  assert.equal(
    f.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_sessions'").get(),
    undefined,
  );
  assert.equal(f.host.store.operationCount(), 0);
  assert.equal(JSON.stringify(f.host.config.grants), grants);
  const durable = JSON.stringify(f.db.prepare('SELECT * FROM agent_connection_tests').all());
  assert.doesNotMatch(durable, /"environment_keys"|"native_config"|"nonce"/);
});

test('Remote configuration tests display the inherited path and execution user without model invocation', async (t) => {
  const f = await setup(t);
  f.nodes.register({
    id: 'remote-test',
    name: 'Synthetic remote',
    host: 'example.test',
    port: 22,
    username: 'root',
    execution_user: 'dev',
    host_key_sha256: 'SHA256:' + 'a'.repeat(43),
    remote_root: '/home/dev/crossnode',
    remote_claude: '/home/dev/.local/bin/claude',
  });
  f.nodes.live.set('remote-test', { end() {} } as unknown as Client);
  const commands: string[] = [];
  f.nodes.exec = async (_node, command) => {
    commands.push(command);
    const channel = new PassThrough() as unknown as ClientChannel;
    Object.assign(channel, { stderr: new PassThrough() });
    setImmediate(() => {
      channel.emit('data', Buffer.from('Synthetic Claude 1.2.3 private-version-payload'));
      channel.emit('close', 0);
    });
    return channel;
  };
  const input = {
    id: 'remote-inherited',
    profile: { provider: 'claude' as const, node_id: 'remote-test' },
  };
  await f.tests.start(input);
  const result = await until(
    () => f.tests.get(input.id),
    (value) => terminal.has(value.state),
  );
  assert.equal(result.state, 'succeeded');
  assert.equal(result.resolved_executable, '/home/dev/.local/bin/claude');
  assert.equal(result.executable_source, 'node');
  assert.equal(result.execution_user, 'dev');
  assert.equal(result.cli_check?.version, '1.2.3');
  assert.equal(commands.length, 1);
  assert.match(commands[0], /runuser -u 'dev'/);
  assert.match(commands[0], /'\/home\/dev\/\.local\/bin\/claude' '--version'/);
  assert.doesNotMatch(JSON.stringify(result), /private-version-payload/);
  assert.equal(result.model_call_attempted, false);
  const { id, ...fields } = f.nodes.config('remote-test');
  f.nodes.live.delete('remote-test');
  f.nodes.update({
    ...fields,
    node_id: id,
    expected_revision: 1,
    remote_claude: '/opt/new/claude',
  });
  assert.equal(f.tests.get(input.id).stale, true);
});

test('Explicit inference confirmation, runtime busy checks and test capacity prevent unintended calls', async (t) => {
  let busy = true;
  const f = await setup(t, { busy: () => busy });
  await assert.rejects(f.tests.start({ id: 'not-confirmed', profile: f.draft, mode: 'inference' }));
  await assert.rejects(f.tests.start({ id: 'busy', profile: f.draft }), { code: 'BUSY' });
  assert.equal(await f.checks(), 0);
  busy = false;
  await f.tests.start({ id: 'one', profile: f.draft });
  await f.tests.start({ id: 'two', profile: f.draft });
  await assert.rejects(f.tests.start({ id: 'three', profile: f.draft }), { code: 'BUSY' });
  f.tests.cancel('one');
  f.tests.cancel('two');
  await fs.writeFile(f.release, 'release');
  const first = await until(
    () => f.tests.get('one'),
    (value) => terminal.has(value.state),
  );
  const second = await until(
    () => f.tests.get('two'),
    (value) => terminal.has(value.state),
  );
  assert.equal(first.state, 'cancelled');
  assert.equal(second.state, 'cancelled');
  assert.equal(first.model_call_attempted, false);
  assert.equal(second.model_call_attempted, false);
});

test('Recovered unfinished tests become unknown and never launch again for the same intent', async (t) => {
  const f = await setup(t);
  await fs.writeFile(f.release, 'release');
  const input = { id: 'restart-unknown', profile: f.draft };
  await f.tests.start(input);
  await until(
    () => f.tests.get(input.id),
    (value) => terminal.has(value.state),
  );
  assert.equal(await f.checks(), 1);
  const record = f.tests.get(input.id);
  f.db
    .prepare('UPDATE agent_connection_tests SET record_json=? WHERE id=?')
    .run(JSON.stringify({ ...record, state: 'running', mode: 'configuration' }), input.id);
  const reopened = new AgentConnectionTests(
    f.db,
    f.nodes,
    path.join(f.fixture.state, 'agent-tests'),
  );
  t.after(() => reopened.close());
  const recovered = reopened.get(input.id);
  assert.equal(recovered.state, 'unknown');
  assert.equal(recovered.reason, 'COORDINATOR_RESTARTED');
  const replay = await reopened.start(input);
  assert.equal(replay.state, 'unknown');
  assert.equal(await f.checks(), 1);
});

test(
  'A confirmed synthetic inference verifies only the nonce and exposes no raw model output or project access',
  { skip: process.platform !== 'win32', timeout: 20000 },
  async (t) => {
    const f = await setup(t);
    const profile = {
      ...f.draft,
      executable_args: [path.resolve('tests/fixtures/agent-connection-cli.mjs')],
    };
    const input = {
      id: 'synthetic-model-response',
      profile,
      mode: 'inference' as const,
      confirm_model_call: true,
    };
    await f.tests.start(input);
    const result = await until(
      () => f.tests.get(input.id),
      (value) => terminal.has(value.state),
      15000,
    );
    assert.equal(result.state, 'succeeded');
    assert.equal(result.model_call_attempted, true);
    assert.equal(result.model_response_verified, true);
    assert.equal(result.exit_code, 0);
    assert.equal(result.tool_calls, 0);
    assert.equal(result.cleanup_complete, true);
    assert.equal(result.project_access, false);
    assert.equal(result.tools_enabled, false);
    assert.equal(result.configuration_saved, false);
    assert.deepEqual(result.response_diagnostics, {
      source: 'result',
      characters: 48,
      empty: false,
      nonce_present: true,
      exact_match: true,
      match_format: 'exact',
      normal_finish: true,
      sha256: result.response_diagnostics?.sha256,
    });
    assert.match(result.response_diagnostics!.sha256!, /^sha256:[a-f0-9]{64}$/);
    const persisted = JSON.parse(String(f.tests.db.prepare(
      'SELECT record_json FROM agent_connection_tests WHERE id=?',
    ).get(input.id)!.record_json));
    assert.deepEqual(persisted.response_diagnostics, result.response_diagnostics);
    assert.doesNotMatch(
      JSON.stringify(result),
      /PRIVATE_TEST_SECRET_MUST_NOT_LEAK|CROSSNODE_CONNECTION_TEST_NONCE|response_sha256/,
    );
    assert.equal(
      await fs.access(path.join(f.fixture.state, 'agent-tests', input.id)).then(
        () => true,
        () => false,
      ),
      false,
    );
    assert.deepEqual(f.profiles.list(), []);
    assert.equal(f.host.store.operationCount(), 0);
    assert.equal((await f.tests.start(input)).state, 'succeeded');
  },
);

test(
  'Cancellation before version readiness never submits an inference call',
  { timeout: 12000 },
  async (t) => {
    const f = await setup(t);
    const input = {
      id: 'cancel-before-model',
      profile: f.draft,
      mode: 'inference' as const,
      confirm_model_call: true,
    };
    await f.tests.start(input);
    await until(f.checks, (count) => count === 1);
    assert.equal(f.tests.cancel(input.id).state, 'cancelling');
    await fs.writeFile(f.release, 'release');
    const cancelled = await until(
      () => f.tests.get(input.id),
      (value) => terminal.has(value.state),
    );
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.model_call_attempted, false);
    assert.equal(cancelled.model_response_verified, false);
  },
);

test(
  'Agent tests allow long or unlimited waits and can cancel startup without waiting for the CLI',
  { timeout: 12000 },
  async (t) => {
    const { agentTestStartSchema } =
      await import('../packages/coordinator/src/agent-connection-tests.ts');
    const f = await setup(t);
    assert.equal(
      agentTestStartSchema.parse({ id: 'defaults', profile: f.draft }).timeout_ms,
      300000,
    );
    assert.equal(
      agentTestStartSchema.parse({ id: 'long', profile: f.draft, timeout_ms: 1800000 }).timeout_ms,
      1800000,
    );
    assert.equal(
      agentTestStartSchema.parse({ id: 'unlimited', profile: f.draft, timeout_ms: null })
        .timeout_ms,
      null,
    );
    assert.throws(() =>
      agentTestStartSchema.parse({ id: 'invalid', profile: f.draft, timeout_ms: 0 }),
    );
    const input = {
      id: 'unlimited-cancel',
      profile: f.draft,
      mode: 'inference' as const,
      confirm_model_call: true,
      timeout_ms: null,
    };
    const start = await f.tests.start(input);
    assert.equal(start.timeout_ms, null);
    await until(f.checks, (count) => count === 1);
    f.tests.cancel(input.id);
    const end = await until(
      () => f.tests.get(input.id),
      (value) => terminal.has(value.state),
      3000,
    );
    assert.equal(end.state, 'cancelled');
    assert.equal(end.model_call_attempted, false);
    assert.equal((await f.tests.start(input)).state, 'cancelled');
    assert.equal(await f.checks(), 1);
  },
);

test(
  'An unlimited submitted Windows test can be cancelled, releases its files and never replays the call',
  { skip: process.platform !== 'win32', timeout: 15000 },
  async (t) => {
    const f = await setup(t),
      old = process.env.AGENT_TEST_FIXTURE_MODE;
    process.env.AGENT_TEST_FIXTURE_MODE = 'hang';
    t.after(() => {
      if (old === undefined) delete process.env.AGENT_TEST_FIXTURE_MODE;
      else process.env.AGENT_TEST_FIXTURE_MODE = old;
    });
    const input = {
      id: 'unlimited-inference',
      mode: 'inference' as const,
      confirm_model_call: true,
      timeout_ms: null,
      profile: {
        ...f.draft,
        executable_args: [path.resolve('tests/fixtures/agent-connection-cli.mjs')],
        environment_keys: ['AGENT_TEST_FIXTURE_MODE'],
      },
    };
    await f.tests.start(input);
    await until(
      () => f.tests.get(input.id),
      (r) => r.model_call_attempted === true,
    );
    f.tests.cancel(input.id);
    const result = await until(
      () => f.tests.get(input.id),
      (r) => terminal.has(r.state),
    );
    assert.equal(result.state, 'unknown');
    assert.equal(result.reason, 'TEST_CANCELLED');
    assert.equal(result.model_response_verified, false);
    assert.equal(result.cleanup_complete, true);
    assert.equal(result.timeout_ms, null);
    assert.equal((await f.tests.start(input)).updated_at, result.updated_at);
    assert.deepEqual(f.profiles.list(), []);
  },
);
