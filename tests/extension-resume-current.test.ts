import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ManagedExtensions } from '../packages/coordinator/src/extensions.ts';
import { ExtensionRegistry } from '../packages/extensions/src/registry.ts';

const skill = (id: string, content = '# ' + id) => ({
  id, kind: 'skill', metadata: { name: id, description: 'Fixture skill', version: '1' },
  files: [{ path: 'SKILL.md', encoding: 'utf8', content }],
});
const mcp = (id: string) => ({
  kind: 'mcp', id, name: 'MCP ' + id, node_id: 'local', trust: 'owner_trusted', allowed_tools: ['echo'],
  transport: { type: 'stdio', command: process.execPath, args: ['unused.mjs'], cwd: process.cwd() },
});

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE agent_sessions(id TEXT PRIMARY KEY, project_id TEXT, grant_id TEXT, status TEXT,
    extension_snapshot_json TEXT, extension_catalog_json TEXT);
    CREATE TABLE management_events(kind TEXT, payload_json TEXT, created_at TEXT);`);
  const registry = new ExtensionRegistry(db);
  const managed = new ManagedExtensions(db, registry);
  t.after(async () => { await managed.close(); db.close(); });
  const input = (session_id: string) => ({ project_id: 'project', session_id, provider: 'claude' as const, disabled_extension_ids: [] });
  const assign = (id: string) => registry.createBinding({ id: id + '-binding', scope: { type: 'project', target_id: 'project' }, allow: [id] });
  /** Records a finished turn bound to the currently assigned extensions. */
  const finishedTurn = (id: string) => {
    const { snapshot } = managed.resolveTurn(input(id));
    db.prepare('INSERT INTO agent_sessions VALUES(?,?,?,?,?,?)').run(id, 'project', 'grant-' + id, 'succeeded',
      JSON.stringify(snapshot), JSON.stringify(managed.freezeCatalog(snapshot)));
    return snapshot;
  };
  /** What the next turn gets from the current assignment. */
  const current = (id: string) => {
    const { snapshot, skipped } = managed.resolveTurn(input(id));
    return { snapshot, catalog: managed.freezeCatalog(snapshot), skipped };
  };
  const ids = (snapshot: { extensions: { definition: { id: string } }[] }) => snapshot.extensions.map(record => record.definition.id);
  const names = (entries: { id: string }[]) => entries.map(entry => entry.id);
  return { registry, managed, input, assign, finishedTurn, current, ids, names };
}

test('a skill assigned after the context started applies on the next turn and is reported as added', t => {
  const f = setup(t);
  f.finishedTurn('turn-1');
  f.registry.create(skill('sound'));
  f.assign('sound');
  const resumed = f.managed.resumeSnapshot(f.input('turn-2'), 'turn-1', f.current('turn-2'));
  assert.deepEqual(f.ids(resumed.snapshot), ['sound'], 'the resumed context gains the new skill without a new context');
  assert.deepEqual(f.names(resumed.changes.added), ['sound']);
  assert.deepEqual(resumed.changes.removed, []);
  assert.equal(resumed.snapshot.context.session_id, 'turn-2', 'the snapshot belongs to the new turn');
});

test('revoking or disabling an extension removes it from the next turn instead of ending the context', t => {
  for (const change of ['revoke', 'disable'] as const) {
    const f = setup(t);
    const alpha = f.registry.create(skill('alpha'));
    const binding = f.assign('alpha');
    f.finishedTurn('turn-1');
    if (change === 'revoke') f.registry.archiveBinding(binding.definition.id, binding.revision);
    else f.registry.update('alpha', alpha.revision, { ...skill('alpha'), enabled: false });
    const resumed = f.managed.resumeSnapshot(f.input('turn-2'), 'turn-1', f.current('turn-2'));
    assert.deepEqual(f.ids(resumed.snapshot), [], change);
    assert.deepEqual(f.names(resumed.changes.removed), ['alpha'], change);
  }
});

test('changed skill content is reported as updated; an unchanged assignment reports nothing', t => {
  const f = setup(t);
  const alpha = f.registry.create(skill('alpha'));
  f.assign('alpha');
  f.finishedTurn('turn-1');
  const same = f.current('turn-2');
  const unchanged = f.managed.resumeSnapshot(f.input('turn-2'), 'turn-1', same);
  assert.equal(unchanged.snapshot, same.snapshot);
  assert.deepEqual(unchanged.changes, { added: [], removed: [], updated: [], skipped: [] });
  f.registry.update('alpha', alpha.revision, skill('alpha', '# Revised instructions'));
  const updated = f.managed.resumeSnapshot(f.input('turn-3'), 'turn-1', f.current('turn-3'));
  assert.deepEqual(f.names(updated.changes.updated), ['alpha']);
});

test('an extension that is not ready yet is skipped for the turn instead of blocking it', t => {
  const f = setup(t);
  f.registry.create(skill('alpha'));
  f.assign('alpha');
  f.finishedTurn('turn-1');
  f.registry.create(mcp('tools'));
  f.assign('tools');
  assert.equal(f.managed.preview(f.input('turn-2')).snapshot, null, 'the unprobed MCP blocks a strict preview');
  const next = f.current('turn-2');
  assert.deepEqual(f.ids(next.snapshot), ['alpha']);
  assert.deepEqual(next.skipped, [{ id: 'tools', kind: 'mcp', name: 'MCP tools' }]);
  const resumed = f.managed.resumeSnapshot(f.input('turn-2'), 'turn-1', next);
  assert.deepEqual(f.names(resumed.changes.skipped), ['tools']);
  assert.deepEqual(resumed.changes.added, [], 'a skipped extension is not reported as added');
  // A failed strict preparation resolves afresh the same way.
  const fromError = f.managed.resumeSnapshot(f.input('turn-3'), 'turn-1', { error: new Error('not ready') });
  assert.deepEqual(f.ids(fromError.snapshot), ['alpha']);
  assert.deepEqual(f.names(fromError.changes.skipped), ['tools']);
});

test('the Agent is told what changed in the turn prompt', t => {
  const f = setup(t);
  f.registry.create(skill('alpha'));
  f.assign('alpha');
  f.finishedTurn('turn-1');
  f.registry.create(skill('sound'));
  f.assign('sound');
  const resumed = f.managed.resumeSnapshot(f.input('turn-2'), 'turn-1', f.current('turn-2'));
  const prompt = f.managed.prompt(resumed.snapshot, resumed.changes);
  assert.match(prompt, /Changed since the previous turn, effective now: added sound \(skill\)\./);
  assert.doesNotMatch(f.managed.prompt(resumed.snapshot), /Changed since/);
});

test('a skill requiring an unprobed, disabled, or missing MCP is skipped cleanly instead of blocking the turn', t => {
  const f = setup(t);
  f.registry.create(skill('alpha'));
  f.registry.create(mcp('unprobed-mcp'));
  f.registry.create(mcp('disabled-mcp'));
  f.registry.create({
    ...skill('dep-a'),
    metadata: { name: 'dep-a', description: 'Needs unprobed MCP', version: '1', required_mcp_ids: ['unprobed-mcp'] },
  });
  f.registry.create({
    ...skill('dep-b'),
    metadata: { name: 'dep-b', description: 'Also needs unprobed MCP', version: '1', required_mcp_ids: ['unprobed-mcp'] },
  });
  f.registry.create({
    ...skill('dep-disabled'),
    metadata: { name: 'dep-disabled', description: 'Needs user-disabled MCP', version: '1', required_mcp_ids: ['disabled-mcp'] },
  });
  f.registry.create({
    ...skill('dep-missing'),
    metadata: { name: 'dep-missing', description: 'Needs missing MCP', version: '1', required_mcp_ids: ['missing-mcp'] },
  });
  for (const id of ['alpha', 'unprobed-mcp', 'disabled-mcp', 'dep-a', 'dep-b', 'dep-disabled', 'dep-missing']) {
    f.assign(id);
  }
  const resolved = f.managed.resolveTurn({
    ...f.input('turn-1'),
    disabled_extension_ids: ['disabled-mcp'],
  });
  assert.deepEqual(f.ids(resolved.snapshot), ['alpha']);
  assert.deepEqual(
    f.names(resolved.skipped),
    ['dep-a', 'dep-b', 'dep-disabled', 'dep-missing', 'unprobed-mcp'],
    'all unready MCPs and dependent skills are skipped; explicitly user-disabled MCP is not falsely reported as skipped',
  );
  // Summary includes skipped changes for UI projection.
  const summary = f.managed.summary(resolved.snapshot, { added: [], removed: [], updated: [], skipped: resolved.skipped });
  assert.deepEqual(f.names(summary.changes!.skipped), ['dep-a', 'dep-b', 'dep-disabled', 'dep-missing', 'unprobed-mcp']);
  // Strict preview keeps snapshot=null while exposing healthy + issue extensions in preview_extensions for Overview.
  const preview = f.managed.preview({ ...f.input('turn-1'), disabled_extension_ids: ['disabled-mcp'] });
  assert.equal(preview.snapshot, null);
  assert.ok(preview.blocking_issues.length > 0);
  const previewIds = preview.preview_extensions.map((r) => r.definition.id);
  assert.ok(previewIds.includes('alpha'), 'healthy skill stays visible in Overview preview_extensions');
  assert.ok(previewIds.includes('dep-disabled'), 'blocked dependent skill stays visible to show bad status');
});

test('mid-session installed skills are included in the resume baseline so they are not re-reported as added', t => {
  const f = setup(t);
  f.registry.create(skill('alpha'));
  f.assign('alpha');
  f.finishedTurn('turn-1');
  const installed = f.registry.create(skill('installed-midturn'));
  f.assign('installed-midturn');
  f.managed.installedSkills = (sessionId) => (sessionId === 'turn-1' ? [installed] : []);

  const turn2 = f.managed.resumeSnapshot(f.input('turn-2'), 'turn-1', f.current('turn-2'));
  assert.deepEqual(f.ids(turn2.snapshot), ['alpha', 'installed-midturn']);
  assert.deepEqual(turn2.changes.added, [], 'already available in turn-1 via skills_install');
  assert.deepEqual(turn2.changes.removed, []);

  // Disabling the mid-session installed skill before turn-3 reports it as removed.
  f.registry.update('installed-midturn', installed.revision, { ...skill('installed-midturn'), enabled: false });
  const turn3 = f.managed.resumeSnapshot(f.input('turn-3'), 'turn-1', f.current('turn-3'));
  assert.deepEqual(f.ids(turn3.snapshot), ['alpha']);
  assert.deepEqual(f.names(turn3.changes.removed), ['installed-midturn']);
});

test('automatic local discovery joins startup and turn requests and uses only the current definition', async t => {
  const f = setup(t);
  const server = mcp('ok-use');
  server.transport.args = ['tests/fixtures/extension-mcp-server.mjs', 'normal'];
  const record = f.registry.create(server);
  f.assign('ok-use');
  f.registry.create({ ...mcp('disabled'), enabled: false });
  f.registry.create({ ...mcp('remote'), node_id: 'remote' });
  const probe = t.mock.method(f.managed.mcp, 'probe');
  await Promise.all([f.managed.probeMissingLocal(), f.managed.probeForTurn(f.input('turn-1'))]);
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(f.managed.probeCache()['ok-use']?.ready, true);
  assert.deepEqual(f.ids(f.current('turn-1').snapshot), ['ok-use']);
  assert.deepEqual(f.current('turn-1').skipped, []);
  await f.managed.probeForTurn(f.input('turn-2'));
  assert.equal(probe.mock.callCount(), 1);
  f.registry.update('ok-use', record.revision, { ...server, name: 'Updated' });
  await f.managed.probeForTurn({ ...f.input('disabled-turn'), disabled_extension_ids: ['ok-use'] });
  assert.equal(probe.mock.callCount(), 1);
  f.assign('no-longer-installed');
  await f.managed.probeForTurn(f.input('turn-3'));
  assert.equal(probe.mock.callCount(), 2);
  assert.deepEqual(f.ids(f.current('turn-3').snapshot), ['ok-use']);
});

test('a hung local MCP cannot hold turn dispatch or the background queue indefinitely', async t => {
  const f = setup(t);
  f.registry.create(mcp('hung'));
  f.assign('hung');
  let signal: AbortSignal | undefined;
  t.mock.method(f.managed.mcp, 'probe', async (_definition: unknown, input?: AbortSignal) => {
    signal = input;
    return new Promise<never>(() => {});
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const startup = f.managed.probeMissingLocal();
  const turn = f.managed.probeForTurn(f.input('blocked'));
  t.mock.timers.tick(2000);
  await turn;
  assert.deepEqual(f.names(f.current('blocked').skipped), ['hung']);
  t.mock.timers.tick(3000);
  await startup;
  assert.equal(signal?.aborted, true);
  assert.deepEqual(f.managed.probeCache(), {});
});
