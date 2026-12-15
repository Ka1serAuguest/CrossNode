import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { conversationSettingsSchema } from '../packages/coordinator/src/conversation-contracts.ts';
import { sessionRequestSchema } from '../packages/coordinator/src/sessions.ts';
import { ExtensionRegistry } from '../packages/extensions/src/registry.ts';
import { ManagedExtensions } from '../packages/coordinator/src/extensions.ts';
import { readExtensionTools } from '../packages/mcp-bridge/src/extension-tool-catalog.ts';
import type { Grant } from '../packages/contracts/src/index.ts';

const context = { project_id: 'p', session_id: 'turn', provider: 'codex' as const };
const grant = { session_id: 'turn', workspace_id: 'p', id: 'grant' } as Grant;

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const registry = new ExtensionRegistry(db);
  const managed = new ManagedExtensions(db, registry);
  db.exec(`CREATE TABLE agent_sessions(id TEXT PRIMARY KEY, project_id TEXT, grant_id TEXT,
    status TEXT, extension_snapshot_json TEXT, extension_catalog_json TEXT);
    CREATE TABLE management_events(kind TEXT, payload_json TEXT, created_at TEXT);`);
  t.after(async () => { await managed.close(); db.close(); });
  function save(id = 'turn') {
    const snapshot = managed.prepare({ ...context, session_id: id });
    db.prepare("INSERT INTO agent_sessions VALUES(?, 'p', 'grant', 'running', NULL, NULL)").run(id);
    managed.storeSession(id, snapshot, managed.freezeCatalog(snapshot));
    return snapshot;
  }
  function addMcp(size = 0, count = 1, id = 'service') {
    const tools = Array.from({ length: count }, (_, i) => ({
      name: 'echo' + i, inputSchema: { type: 'object', properties: {
        s: { type: 'string', description: 'x'.repeat(size) },
      } },
    }));
    const record = registry.create({
      id, kind: 'mcp', name: 'service', node_id: 'local', trust: 'owner_trusted',
      allowed_tools: tools.map(tool => tool.name),
      transport: { type: 'stdio', command: process.execPath, cwd: process.cwd() },
    });
    db.prepare('INSERT INTO extension_probes VALUES(?,?,?)').run(
      record.definition_hash, JSON.stringify({ tools, ready: true }), new Date().toISOString(),
    );
    registry.createBinding({ id: 'allow-service', scope: { type: 'global' }, allow: [id] });
    return tools;
  }
  return { db, registry, managed, save, addMcp };
}

function skill(id: string, content = '# Minimal', dependencies: string[] = []) {
  return {
    id, kind: 'skill', metadata: { name: id, description: id, version: '1', required_mcp_ids: dependencies },
    files: [{ path: 'SKILL.md', encoding: 'utf8', content }],
  };
}

test('shared MCP dependencies resolve once past 256 and remain discoverable after skill-only pages', async t => {
  const { registry, managed, addMcp, save } = setup(t);
  addMcp(0, 1, 'z-service');
  const ids = Array.from({ length: 257 }, (_, i) => 'skill-' + i);
  for (const id of ids) registry.create(skill(id, '# Small', ['z-service']));
  registry.createBinding({ id: 'skills', scope: { type: 'global' }, allow: ids });
  for (const count of [32, 33, 64, 255, 256, 257]) {
    const input = { ...context, extension_ids: ids.slice(0, count) };
    const preview = managed.preview(input);
    assert.equal(preview.snapshot?.extensions.length, count + 1);
    assert.equal(managed.resolveTurn(input).snapshot.extensions.length, count + 1);
    assert.equal(managed.prepare(input, preview.effective_hash!).snapshot_hash, preview.snapshot?.snapshot_hash);
  }
  const snap = save();
  assert.deepEqual(managed.sessionSnapshot('turn'), snap);
  const offsets: unknown[] = [];
  const aliases = await readExtensionTools(async args => {
    offsets.push(args.offset);
    return { data: await managed.invoke(grant, 'extensions_list', args) };
  });
  assert.deepEqual(offsets, [0, 257]);
  assert.deepEqual(aliases.map(entry => entry.tool), ['echo0']);
});

for (const count of [500, 1000, 2000]) test(count + ' skills survive selection, pagination, resume and live revocation', async t => {
  const { registry, managed, save } = setup(t);
  const ids = Array.from({ length: count }, (_, i) => 'skill-' + String(i).padStart(4, '0'));
  const last = ids.at(-1)!;
  for (const id of ids) registry.create(skill(id));
  registry.createBinding({ id: 'all', scope: { type: 'global' }, allow: ids });
  const disabled = ids.map(id => 'other-' + id);
  const selection = { extension_ids: ids, disabled_extension_ids: disabled };
  const settings = conversationSettingsSchema.parse(selection);
  assert.deepEqual(settings.extension_ids, ids);
  const input = sessionRequestSchema.parse({
    ...selection, id: 'turn', project_id: 'p', node_id: 'local', grant_id: 'grant',
    provider: 'codex', prompt: 'test', idempotency_key: 'k', timeout_ms: null,
  });
  assert.deepEqual(input.disabled_extension_ids, disabled);
  const start = performance.now();
  const preview = managed.preview({ ...context, ...selection });
  assert.deepEqual(preview.blocking_issues, []);
  assert.equal(preview.snapshot?.extensions.length, count);
  assert.deepEqual(preview.snapshot?.denied_ids, disabled);
  assert.throws(() => registry.resolve({ ...context, extension_ids: [...ids, last] }), /unique/);
  const snap = save();
  const stored = performance.now();
  assert.equal(managed.sessionSnapshot('turn')?.snapshot_hash, snap.snapshot_hash);
  const next = { ...context, session_id: 'next' };
  const resumed = managed.resumeSnapshot(next, 'turn', { error: new Error('resolve current assignment') });
  assert.equal(resumed.snapshot.extensions.length, count);
  assert.deepEqual(resumed.changes, { added: [], updated: [], removed: [], skipped: [] });
  const prompt = managed.prompt(snap);
  assert.match(prompt, /extensions_list.*next_offset/);
  assert.ok(!prompt.includes(last));
  const changed = managed.prompt(snap, {
    ...resumed.changes, updated: ids.map(id => ({ id, kind: 'skill', name: id })),
  });
  assert.ok(changed.includes(count + ' updated'));
  assert.ok(!changed.includes(last));
  const readStart = performance.now();
  const seen: string[] = [];
  for (let offset = 0; ;) {
    const data = await managed.invoke(grant, 'extensions_list', { offset, limit: 20 });
    if (!data || !('extensions' in data)) throw new Error('missing page');
    for (const entry of data.extensions) seen.push(entry.id);
    if (data.complete) break;
    assert.ok(data.next_offset > offset);
    offset = data.next_offset;
  }
  assert.deepEqual(seen, ids);
  t.diagnostic('preview + save ' + Math.round(stored - start) + ' ms, restore + resume ' +
    Math.round(readStart - stored) + ' ms, all pages ' + Math.round(performance.now() - readStart) + ' ms');
  let calls = 0;
  const aliases = await readExtensionTools(async args => {
    calls++;
    return { data: await managed.invoke(grant, 'extensions_list', args) };
  });
  assert.deepEqual(aliases, []);
  assert.equal(calls, 1);
  await assert.rejects(managed.invoke({ ...grant, id: 'wrong' }, 'extensions_list',
    { offset: 0, limit: 20 }), { code: 'SCOPE_DENIED' });
  const read = () => managed.invoke(grant, 'skills_read', { extension_id: last, path: 'SKILL.md', offset: 0, limit: 256 });
  assert.partialDeepStrictEqual(await read(), { extension_id: last, content: '# Minimal' });
  registry.createBinding({ id: 'deny', scope: { type: 'global' }, deny: [...disabled, last] });
  await assert.rejects(read(), { code: 'BINDING_REVOKED' });
  assert.equal(managed.sessionSnapshot('turn')?.extensions.length, count);
});

test('separately installed skills can each have their own binding, including after snapshot restore', t => {
  const { registry, managed, save } = setup(t);
  for (let i = 0; i < 1001; i++) {
    const id = 'item-' + i;
    registry.create(skill(id));
    registry.createBinding({ id: 'grant-' + i, scope: { type: 'global' }, allow: [id] });
  }
  const snap = save();
  assert.equal(snap.bindings.length, 1001);
  assert.equal(managed.sessionSnapshot('turn')?.extensions.length, 1001);
  const raw = registry.encodeSnapshot(snap);
  assert.equal(registry.readSnapshot(raw, true).bindings.length, 1001);
  registry.archiveBinding('grant-1000', 1);
  assert.throws(() => registry.readSnapshot(raw, true), { code: 'BINDING_REVOKED' });
});

test('single MCP larger than one page is split by tool, including mixed skill pages', async t => {
  const { registry, managed, addMcp, save } = setup(t);
  const tools = addMcp(5500, 200);
  registry.create(skill('a'));
  registry.createBinding({ id: 'skills', scope: { type: 'global' }, allow: ['a'] });
  save();
  let pages = 0;
  const aliases = await readExtensionTools(async args => {
    const data = await managed.invoke(grant, 'extensions_list', args);
    assert.ok(Buffer.byteLength(JSON.stringify(data)) < 1024 * 1024);
    pages++;
    return { data };
  });
  assert.equal(pages, 2);
  assert.deepEqual(aliases.map(entry => entry.tool), tools.map(tool => tool.name));
});

test('logical snapshot and catalog byte budgets still apply', t => {
  const { registry, managed, addMcp } = setup(t);
  addMcp(12000, 200);
  assert.equal(managed.preview(context).blocking_issues[0]?.code, 'MCP_CATALOG_LIMIT');
  const ids = Array.from({ length: 20 }, (_, i) => 'skill-' + i);
  for (const id of ids) registry.create(skill(id, 'x'.repeat(220000)));
  registry.createBinding({ id: 'skills', scope: { type: 'global' }, allow: ids });
  assert.throws(() => managed.resolveTurn(context), /EXTENSION_SNAPSHOT_LIMIT.*4 MiB/);
});

test('references reuse immutable revisions and catalogs, preserve old JSON, and recheck denial', t => {
  const { db, registry, managed, addMcp, save } = setup(t);
  addMcp();
  registry.create(skill('a', 'original body'));
  registry.createBinding({ id: 'skills', scope: { type: 'global' }, allow: ['a'] });
  const snap = save();
  assert.match(managed.prompt(snap), /"id":"a"/);
  const second = save('other');
  assert.notEqual(second.snapshot_hash, snap.snapshot_hash);
  const raw = String(db.prepare("SELECT extension_snapshot_json AS raw FROM agent_sessions WHERE id='turn'").get()!.raw);
  assert.doesNotMatch(raw, /original body/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM extension_catalogs').get()!.n, 1);
  const catalog = managed.sessionCatalog('turn');
  db.prepare("UPDATE agent_sessions SET extension_snapshot_json=?, extension_catalog_json=? WHERE id='other'")
    .run(JSON.stringify(second), JSON.stringify(catalog));
  registry.update('a', 1, skill('a', 'new body'));
  assert.deepEqual(registry.readSnapshot(raw, true), snap);
  assert.deepEqual(managed.sessionSnapshot('other'), second);
  assert.deepEqual(managed.sessionCatalog('other'), catalog);
  registry.createBinding({ id: 'deny', scope: { type: 'global' }, deny: ['a'] });
  assert.throws(() => registry.readSnapshot(raw, true), { code: 'BINDING_REVOKED' });
  registry.archive('a', 2);
  assert.deepEqual(managed.sessionSnapshot('turn'), snap);
  assert.throws(() => registry.readSnapshot(raw, true), { code: 'EXTENSION_REVOKED' });
  db.exec("DELETE FROM extensions_revisions WHERE id='a' AND revision=1; DELETE FROM extension_catalogs;");
  assert.throws(() => managed.sessionSnapshot('turn'), { code: 'INVALID_EXTENSION_SNAPSHOT' });
  assert.throws(() => managed.sessionCatalog('turn'), { code: 'INVALID_EXTENSION_SNAPSHOT' });
});

test('terminal legacy rows share pinned definitions without changing inspection or resume', t => {
  const { managed, registry, db, addMcp, save } = setup(t);
  addMcp(4096);
  const snapshot = save();
  const catalog = managed.sessionCatalog('turn');
  db.prepare('UPDATE agent_sessions SET extension_snapshot_json=?, extension_catalog_json=?')
    .run(JSON.stringify(snapshot), JSON.stringify(catalog));
  const row = () => db.prepare('SELECT extension_snapshot_json, extension_catalog_json FROM agent_sessions').get()!;
  managed.compactTerminalSession('turn');
  assert.equal(row().extension_catalog_json, JSON.stringify(catalog));
  db.exec("UPDATE agent_sessions SET status='succeeded'");
  managed.compactTerminalSession('turn');
  assert.ok(String(row().extension_catalog_json).length < JSON.stringify(catalog).length);
  assert.deepEqual(registry.readSnapshot(String(row().extension_snapshot_json)), snapshot);
  assert.deepEqual(managed.sessionSnapshot('turn'), snapshot);
  assert.deepEqual(managed.sessionCatalog('turn'), catalog);
  const resumed = managed.resumeSnapshot({ ...context, session_id: 'next' }, 'turn', { error: new Error('resolve') });
  assert.deepEqual(resumed.snapshot.extensions, snapshot.extensions);
  assert.deepEqual(resumed.changes, { added: [], updated: [], removed: [], skipped: [] });
});
