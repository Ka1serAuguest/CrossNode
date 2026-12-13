import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  resolveAgentExecutable,
  quotaExecutable,
} from '../packages/agent-host/src/quota-executable.ts';
import { agentProfileSchema } from '../packages/agent-host/src/profile.ts';
import type { AgentProfileRecord } from '../packages/agent-host/src/profile.ts';
import {
  previewAgentProfile,
  sameRuntimeAfterCodexUpdate,
} from '../packages/coordinator/src/agent-runtime.ts';
import { inspectNativeConfiguration, nativeAgentEnvironment, nativeContentHash } from '../packages/agent-host/src/native-config.ts';
import { AgentProfiles } from '../packages/coordinator/src/agent-profiles.ts';
import { Nodes } from '../packages/coordinator/src/nodes.ts';
import { compareRuntimeCompatibility } from '../packages/coordinator/src/runtime-compatibility.ts';
import { Sessions } from '../packages/coordinator/src/sessions.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { createFixture } from '../scripts/fixture.ts';

async function installation(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-codex-update-'));
  const beforeCleanup: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const close of beforeCleanup) await close();
    const real = await fs.realpath(directory);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('crossnode-codex-update-'));
    await fs.rm(real, { recursive: true, force: true });
  });
  const bin = path.join(directory, 'OpenAI', 'Codex', 'bin');
  const old = path.join(bin, '11111111', 'codex.exe');
  const current = path.join(bin, '22222222', 'codex.exe');
  const write = async (filename: string) => {
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, Buffer.alloc(2048));
  };
  await write(current);
  const profile: AgentProfileRecord = {
    ...agentProfileSchema.parse({
      id: 'codex-update',
      name: 'Codex update fixture',
      provider: 'codex',
      node_id: 'local',
      executable: old,
      model: 'fixture-model',
      native_config: { kind: 'codex', home: path.join(directory, 'native-home') },
    }),
    revision: 1,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    archived_at: null,
  };
  return {
    directory,
    bin,
    old,
    current,
    write,
    profile,
    beforeCleanup,
    options: { platform: 'win32' as const, localAppData: directory, searchPath: '' },
  };
}

function environment(t: TestContext, key: string, value: string) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

async function snapshots(t: TestContext) {
  const f = await installation(t);
  environment(t, 'LOCALAPPDATA', f.directory);
  await f.write(f.old);
  const previous = previewAgentProfile(f.profile, {} as Nodes);
  await fs.unlink(f.old);
  // Explicit current executable makes these binding tests portable on non-Windows hosts too.
  const current = previewAgentProfile({ ...f.profile, executable: f.current }, {} as Nodes);
  return { ...f, previous, currentSnapshot: current };
}

test('an existing managed executable stays pinned even when PATH points to a newer version', async (t) => {
  const f = await installation(t);
  await f.write(f.old);
  assert.equal(
    resolveAgentExecutable(f.profile, { ...f.options, searchPath: path.dirname(f.current) }),
    f.old,
  );
});

test('a uniquely recovered managed executable is identical for synchronous previews and quota readers', async (t) => {
  const f = await installation(t);
  assert.equal(resolveAgentExecutable(f.profile, f.options), f.current);
  assert.equal(await quotaExecutable(f.profile, f.options), f.current);
  assert.equal(f.profile.executable, f.old);
});

test('multiple managed candidates require an exact PATH candidate and never guess newest', async (t) => {
  const f = await installation(t);
  const other = path.join(f.bin, '33333333', 'codex.exe');
  await f.write(other);
  assert.equal(resolveAgentExecutable(f.profile, f.options), f.old);
  assert.equal(
    resolveAgentExecutable(f.profile, { ...f.options, searchPath: path.dirname(other) }),
    other,
  );
  assert.equal(
    resolveAgentExecutable(f.profile, {
      ...f.options,
      searchPath: path.join(f.directory, 'external'),
    }),
    f.old,
  );
});

test('arbitrary paths, other users, wrappers, remote nodes, and other providers do not recover', async (t) => {
  const f = await installation(t);
  const profiles = [
    { ...f.profile, executable: path.join(f.directory, 'custom', 'codex.exe') },
    {
      ...f.profile,
      executable: path.join(
        f.directory,
        'another-user',
        'OpenAI',
        'Codex',
        'bin',
        '11111111',
        'codex.exe',
      ),
    },
    { ...f.profile, executable: path.join(f.bin, 'latest', 'codex.exe') },
    { ...f.profile, executable_args: [path.join(f.directory, 'wrapper.mjs')] },
    { ...f.profile, node_id: 'remote-node' },
    { ...f.profile, provider: 'claude' as const },
  ];
  for (const profile of profiles)
    assert.equal(resolveAgentExecutable(profile, f.options), profile.executable);
  assert.equal(resolveAgentExecutable(f.profile, { ...f.options, platform: 'linux' }), f.old);
});

test('a bounded candidate scan cannot turn many versions into a false unique match', async (t) => {
  const f = await installation(t);
  for (let i = 0; i < 65; i++) await fs.mkdir(path.join(f.bin, i.toString(16).padStart(8, '0')));
  assert.equal(resolveAgentExecutable(f.profile, f.options), f.old);
});

test(
  'version directory junctions cannot redirect an old binding or supply a recovery candidate',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await installation(t);
    const outside = path.join(f.directory, 'outside');
    await fs.mkdir(outside);
    await fs.symlink(outside, path.dirname(f.old), 'junction');
    assert.equal(resolveAgentExecutable(f.profile, f.options), f.old);
    await fs.unlink(path.dirname(f.old));
    await fs.unlink(f.current);
    await f.write(path.join(outside, 'codex.exe'));
    await fs.symlink(outside, path.join(f.bin, '33333333'), 'junction');
    assert.equal(resolveAgentExecutable(f.profile, f.options), f.old);
  },
);

test(
  'launch preview uses the recovered executable without editing profile data',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await installation(t);
    environment(t, 'LOCALAPPDATA', f.directory);
    const before = JSON.stringify(f.profile);
    const preview = previewAgentProfile(f.profile, {} as Nodes);
    assert.equal(preview.executable, f.current);
    assert.equal(preview.runtime.native_config?.kind, 'codex');
    assert.equal(JSON.stringify(f.profile), before);
  },
);

test('resume accepts only the recovered path change and preserves persisted historical snapshots', async (t) => {
  const f = await snapshots(t);
  const persisted = JSON.parse(JSON.stringify(f.previous));
  const before = JSON.stringify(persisted);
  assert.notEqual(persisted.runtime_hash, f.currentSnapshot.runtime_hash);
  assert.equal(sameRuntimeAfterCodexUpdate(persisted, f.currentSnapshot, false, f.options), true);
  assert.equal(JSON.stringify(persisted), before);
  assert.equal(
    sameRuntimeAfterCodexUpdate(
      { ...persisted, runtime_hash: 'sha256:' + '0'.repeat(64) },
      f.currentSnapshot,
      false,
      f.options,
    ),
    false,
  );
  assert.equal(
    sameRuntimeAfterCodexUpdate(
      persisted,
      { ...f.currentSnapshot, runtime_hash: 'sha256:' + '0'.repeat(64) },
      true,
      f.options,
    ),
    false,
  );
});

test('saved local Codex CLI migration keeps the implicit default thread store and rejects other targets',
  { skip: process.platform !== 'win32' }, async t => {
    const f = await installation(t);
    environment(t, 'LOCALAPPDATA', f.directory);
    environment(t, 'USERPROFILE', f.directory);
    await f.write(f.old);
    const exe = path.join(f.directory, 'Crossnode', 'tools', 'codex-cli-0.177.1', 'codex.exe');
    await f.write(exe);
    const home = path.join(f.directory, '.codex');
    const native = { kind: 'codex' as const, home, config_sha256: 'sha256:' + 'a'.repeat(64) };
    const snap = (changes: Partial<AgentProfileRecord>) => previewAgentProfile({
      ...f.profile, native_config: undefined, ...changes,
    }, {} as Nodes);
    const before = snap({});
    const saved = { revision: 2, executable: exe, native_config: native };
    const after = snap(saved);
    const history = JSON.stringify([before, after]);
    assert.equal(compareRuntimeCompatibility(before, after).compatible, true);
    assert.equal(compareRuntimeCompatibility(before, snap({ ...saved, executable: f.old })).compatible, true);
    assert.throws(() => snap({ ...saved, native_config: { ...native, home: undefined } }),
      /Select a Codex home or native profile explicitly/);
    const named = { ...native, profile: 'work' };
    assert.equal(compareRuntimeCompatibility(snap({ native_config: { ...named, home: undefined } }),
      snap({ ...saved, native_config: named })).compatible, true);
    assert.equal(compareRuntimeCompatibility(snap({ native_config: native }), after).compatible, true);
    assert.equal(compareRuntimeCompatibility(after, before).compatible, false);
    const other = path.join(f.directory, 'other', 'Crossnode', 'tools', 'codex-cli-0.177.1', 'codex.exe');
    await f.write(other);
    for (const changed of [
      { revision: 1 }, { id: 'another' }, { executable: other },
      { executable: path.join(f.directory, 'Crossnode', 'tools', 'codex-cli-0.177.2', 'codex.exe') },
      { executable_args: ['wrapper'] }, { environment_keys: ['OTHER_KEY'] },
      { native_config: { ...native, home: path.join(home, 'other') } },
      { native_config: { ...native, profile: 'personal' } },
      { native_config: { ...native, config_sha256: undefined } },
    ]) assert.equal(compareRuntimeCompatibility(before, snap({ ...saved, ...changed })).compatible, false);
    assert.equal(compareRuntimeCompatibility(snap({ native_config: { kind: 'codex', home } }), after).compatible, false);
    assert.equal(compareRuntimeCompatibility({ ...before, runtime_hash: 'bad' }, after).compatible, false);
    assert.equal(JSON.stringify([before, after]), history);
    assert.equal(resolveAgentExecutable(f.profile), f.old);
  });

test('restart and save after native config rejection resume the existing Codex session once', async (t) => {
  const f = await installation(t);
  const fixture = await createFixture(path.join(f.directory, 'fixture'));
  const host = await Host.open(fixture.config);
  const db = new DatabaseSync(path.join(f.directory, 'catalogue.sqlite'));
  const nodes = new Nodes(db);
  const profiles = new AgentProfiles(db);
  let sessions = new Sessions(db, nodes, profiles);
  f.beforeCleanup.push(async () => {
    await sessions.close();
    nodes.close();
    await host.close();
    db.close();
  });
  const home = path.join(f.directory, 'native-home');
  await fs.mkdir(home);
  const file = path.join(home, 'config.toml');
  const original = 'model = "first"\n';
  await fs.writeFile(file, original);
  const native = {
    kind: 'codex' as const, home,
    config_sha256: nativeContentHash(JSON.stringify({
      format: 'codex-native-config-v1', base: nativeContentHash(original), profile: null, overlay: null,
    })),
  };
  const input = { id: f.profile.id, name: f.profile.name, provider: 'codex', node_id: 'local',
    executable: f.current, native_config: native };
  const previous = previewAgentProfile(profiles.create(input), nodes);
  const history = JSON.stringify(previous);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO agent_sessions(id,project_id,node_id,grant_id,provider,key,request_hash,request_json,status,native_session_id,created_at,updated_at,runtime_directory,agent_profile_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('old', host.config.workspace.id, 'local', 'old-grant',
    'codex', 'old', 'old-hash', '{}', 'succeeded', 'original-thread', now, now, path.join(f.directory, 'old-runtime'), history);
  await sessions.close();
  sessions = new Sessions(db, nodes, profiles);
  await fs.writeFile(file, original + '[mcp_servers.example]\ncommand="fixture"\n');
  await assert.rejects(nativeAgentEnvironment('codex', previous.runtime), { code: 'NATIVE_CONFIG_CHANGED' });
  const refreshed = await inspectNativeConfiguration('codex', native);
  const updated = profiles.update(input.id, 1, {
    ...input, native_config: { ...native, config_sha256: refreshed.content_hash },
  });
  const launches: string[] = [];
  t.mock.method(sessions as any, 'launch', async (args: any) => {
    launches.push(sessions.get(args.resume_from).native_session_id as string);
  });
  host.config.grants[0].session_id = 'after-save';
  const resumed = sessions.create({
    id: 'after-save', project_id: host.config.workspace.id, grant_id: host.config.grants[0].id,
    agent_profile_id: input.id, expected_profile_revision: updated.revision,
    resume_from: 'old', prompt: 'new input', idempotency_key: 'after-save',
  }, host);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(launches, ['original-thread']);
  assert.equal((await nativeAgentEnvironment('codex', resumed.agent_profile!.runtime)).CODEX_HOME, home);
  assert.equal(db.prepare('SELECT agent_profile_json FROM agent_sessions WHERE id=?').get('old')?.agent_profile_json, history);
  await fs.appendFile(file, 'args=["unreviewed"]\n');
  await assert.rejects(nativeAgentEnvironment('codex', resumed.agent_profile!.runtime), { code: 'NATIVE_CONFIG_CHANGED' });
});

test('a saved Codex config refresh can coincide with a managed CLI update', async (t) => {
  const f = await snapshots(t);
  const pinned = (revision: number, executable: string, home = path.join(f.directory, 'native-home')) =>
    previewAgentProfile({
      ...f.profile, revision, executable,
      native_config: { kind: 'codex', home, config_sha256: 'sha256:' + String(revision).repeat(64) },
    }, {} as Nodes, { resolveExecutable: false });
  const previous = pinned(1, f.old);
  const original = JSON.stringify(previous);
  assert.equal(sameRuntimeAfterCodexUpdate(previous, pinned(2, f.current), false, f.options), true);
  assert.equal(sameRuntimeAfterCodexUpdate(previous, pinned(2, f.current, f.directory), true, f.options), false);
  assert.equal(JSON.stringify(previous), original);
});

test('same-installation recovery cannot bypass account references, tool settings, wrappers or node binding', async (t) => {
  const f = await snapshots(t);
  const changes: Partial<AgentProfileRecord>[] = [
    { web_search: 'live' },
    { environment_keys: ['DIFFERENT_API_KEY'] },
    { native_config: { kind: 'codex', home: path.join(f.directory, 'other-home') } },
    {
      native_config: {
        kind: 'codex',
        home: path.join(f.directory, 'native-home'),
        profile: 'another-account',
      },
    },
    {
      native_config: {
        kind: 'codex',
        home: path.join(f.directory, 'native-home'),
        config_sha256: 'sha256:' + 'a'.repeat(64),
      },
    },
    { executable_args: [path.join(f.directory, 'wrapper.mjs')] },
    { id: 'different-profile' },
  ];
  for (const change of changes) {
    const next = previewAgentProfile(
      { ...f.profile, executable: f.current, ...change },
      {} as Nodes,
    );
    assert.equal(
      sameRuntimeAfterCodexUpdate(f.previous, next, false, f.options),
      false,
      JSON.stringify(change),
    );
    assert.equal(
      sameRuntimeAfterCodexUpdate(f.previous, next, true, f.options),
      false,
      JSON.stringify(change),
    );
  }
  assert.equal(
    sameRuntimeAfterCodexUpdate(
      f.previous,
      { ...f.currentSnapshot, node_runtime_hash: 'changed' },
      true,
      f.options,
    ),
    false,
  );
  assert.equal(
    sameRuntimeAfterCodexUpdate(
      { ...f.previous, node_id: 'remote' },
      f.currentSnapshot,
      true,
      f.options,
    ),
    false,
  );
});

test('inference changes still require the caller-authorized inference override during recovery', async (t) => {
  const f = await snapshots(t);
  const next = previewAgentProfile(
    { ...f.profile, executable: f.current, model: 'different-model', reasoning_effort: 'high' },
    {} as Nodes,
  );
  assert.equal(sameRuntimeAfterCodexUpdate(f.previous, next, false, f.options), false);
  assert.equal(
    sameRuntimeAfterCodexUpdate(JSON.parse(JSON.stringify(f.previous)), next, true, f.options),
    true,
  );
  assert.equal(
    sameRuntimeAfterCodexUpdate(f.previous, { ...next, runtime_hash: 'invalid' }, true, f.options),
    false,
  );
});

test('resume recovery refuses existing old paths and ambiguous installations', async (t) => {
  const f = await snapshots(t);
  await f.write(f.old);
  assert.equal(sameRuntimeAfterCodexUpdate(f.previous, f.currentSnapshot, false, f.options), false);
  await fs.unlink(f.old);
  await f.write(path.join(f.bin, '33333333', 'codex.exe'));
  assert.equal(sameRuntimeAfterCodexUpdate(f.previous, f.currentSnapshot, false, f.options), false);
});

test(
  'session creation resumes an updated managed runtime, records the effective path and rejects other changes',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await snapshots(t);
    const fixture = await createFixture(path.join(f.directory, 'fixture'));
    const host = await Host.open(fixture.config);
    const db = new DatabaseSync(':memory:');
    const nodes = new Nodes(db);
    const profiles = new AgentProfiles(db);
    const sessions = new Sessions(db, nodes, profiles);
    f.beforeCleanup.push(async () => {
      await sessions.close();
      nodes.close();
      await host.close();
      db.close();
    });
    const { revision, created_at, updated_at, archived_at, ...input } = f.profile;
    profiles.create(input);
    const historical = JSON.stringify(f.previous);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO agent_sessions(id,project_id,node_id,grant_id,provider,key,request_hash,request_json,status,native_session_id,created_at,updated_at,runtime_directory,agent_profile_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      'previous',
      fixture.config.workspace.id,
      'local',
      'historical-grant',
      'codex',
      'previous',
      'historical-hash',
      '{}',
      'succeeded',
      'synthetic-native',
      now,
      now,
      path.join(f.directory, 'historical-runtime'),
      historical,
    );
    const launches: Array<{ executable: string; model: string | null }> = [];
    // Exercise the actual create/resume gate and persistence; never execute the dummy EXE.
    t.mock.method(
      sessions as any,
      'launch',
      async (args: any, _host: unknown, _state: unknown, profile: any) => {
        launches.push({ executable: args.local_executable, model: profile.model });
      },
    );
    const request = (id: string, expected: number, extra = {}) => {
      host.config.grants[0].session_id = id;
      return {
        id,
        project_id: fixture.config.workspace.id,
        grant_id: host.config.grants[0].id,
        prompt: 'synthetic',
        agent_profile_id: f.profile.id,
        expected_profile_revision: expected,
        idempotency_key: id,
        resume_from: 'previous',
        ...extra,
      };
    };
    const resumed = sessions.create(request('resumed', 1), host);
    assert.equal(resumed.agent_profile?.executable, f.current);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(launches, [{ executable: f.current, model: 'fixture-model' }]);
    assert.equal(
      db.prepare('SELECT agent_profile_json FROM agent_sessions WHERE id=?').get('previous')
        ?.agent_profile_json,
      historical,
    );
    assert.equal(profiles.get(f.profile.id).executable, f.old);
    profiles.update(f.profile.id, 1, { ...input, web_search: 'live' });
    assert.throws(
      () =>
        sessions.create(
          request('changed-policy', 2, { runtime_options: { model: 'next-model' } }),
          host,
        ),
      { code: 'AGENT_PROFILE_CHANGED' },
    );
    profiles.update(f.profile.id, 2, {
      ...input,
      native_config: { kind: 'codex', home: path.join(f.directory, 'other-account') },
    });
    assert.throws(() => sessions.create(request('changed-account', 3), host), {
      code: 'AGENT_PROFILE_CHANGED',
    });
    profiles.update(f.profile.id, 3, { ...input, model: 'next-model' });
    assert.throws(() => sessions.create(request('changed-model', 4), host), {
      code: 'AGENT_PROFILE_CHANGED',
    });
    const overridden = sessions.create(
      request('authorized-model', 4, { runtime_options: { model: 'next-model' } }),
      host,
    );
    assert.equal(overridden.agent_profile?.model, 'next-model');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(launches.length, 2);
    assert.equal(
      db.prepare('SELECT agent_profile_json FROM agent_sessions WHERE id=?').get('previous')
        ?.agent_profile_json,
      historical,
    );
  },
);
