import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { ExtensionMcpRuntime } from '../packages/extensions/src/mcp-runtime.ts';
import { ManagedExtensions } from '../packages/coordinator/src/extensions.ts';
import { mcpDefinitionSchema } from '../packages/extensions/src/contracts.ts';
import { hash, canonical } from '../packages/p0-host/src/hash.ts';

const scope = { project_id: 'project-a', conversation_id: 'chat-a' };
const definition = mcpDefinitionSchema.parse({
  kind: 'mcp',
  id: 'reuse',
  name: 'Synthetic reuse',
  node_id: 'local',
  trust: 'owner_trusted',
  allowed_tools: ['identity', 'increment', 'echo', 'change_schema', 'crash', 'hang'],
  transport: {
    type: 'stdio',
    command: process.execPath,
    args: [path.resolve('tests/fixtures/extension-mcp-reuse-server.mjs')],
    cwd: process.cwd(),
  },
});
const data = (result: any) => JSON.parse(result.content[0].text);
function runtime(
  t: TestContext,
  options: ConstructorParameters<typeof ExtensionMcpRuntime>[0] = {},
) {
  const value = new ExtensionMcpRuntime(options);
  t.after(() => value.closeAll());
  return value;
}
const identity = async (r: ExtensionMcpRuntime, session: string, d = definition) =>
  data(await r.call(d, session, 'identity', {}));

test('same-conversation stdio handoff preserves the connection while permanently closing old turn access', async (t) => {
  const r = runtime(t);
  r.bindSession('first', scope);
  const first = await identity(r, 'first');
  assert.equal(data(await r.call(definition, 'first', 'increment', {})), 1);
  // Near the old per-turn cap: handoff must not accidentally make it a lifetime cap.
  const owned = await (r as any).entries.get('first:reuse').promise;
  owned.transport.totalBytes = 64 * 1024 * 1024 - 1;
  await r.releaseSession('first');
  await assert.rejects(identity(r, 'first'), { code: 'SESSION_CLOSED' });
  r.bindSession('second', scope);
  const next = await identity(r, 'second');
  assert.equal(next.pid, first.pid);
  assert.equal(next.counter, 1);
  assert.equal(next.listings, 1);
  assert.equal(data(await r.call(definition, 'second', 'increment', {})), 2);
});

test('different projects, conversations and simultaneous turns never share service state', async (t) => {
  const r = runtime(t);
  r.bindSession('first', scope);
  const first = await identity(r, 'first');
  r.bindSession('overlap', scope);
  const overlap = await identity(r, 'overlap');
  assert.notEqual(overlap.pid, first.pid);
  await r.releaseSession('first');
  for (const [session, own] of [
    ['other-chat', { ...scope, conversation_id: 'chat-b' }],
    ['other-project', { ...scope, project_id: 'project-b' }],
  ] as const) {
    r.bindSession(session, own);
    assert.notEqual((await identity(r, session)).pid, first.pid);
  }
});

test('environment credential and definition changes invalidate a parked connection', async (t) => {
  let token = 'synthetic-a';
  const r = runtime(t, { environment: () => ({ ...process.env, SYNTHETIC_TOKEN: token }) });
  const d = {
    ...definition,
    transport: { ...definition.transport, environment_keys: ['SYNTHETIC_TOKEN'] },
  } as typeof definition;
  r.bindSession('first', scope);
  const first = await identity(r, 'first', d);
  await r.releaseSession('first');
  token = 'synthetic-b';
  r.bindSession('second', scope);
  const second = await identity(r, 'second', d);
  assert.notEqual(second.pid, first.pid);
  await r.releaseSession('second');
  r.bindSession('third', scope);
  assert.notEqual((await identity(r, 'third', { ...d, name: 'changed' })).pid, second.pid);
});

test('revocation destroys idle ownership and authority is rechecked immediately before tool submission', async (t) => {
  const r = runtime(t);
  r.bindSession('first', scope);
  const first = await identity(r, 'first');
  await r.releaseSession('first');
  await r.closeSession('first');
  r.bindSession('second', scope);
  const second = await identity(r, 'second');
  assert.notEqual(second.pid, first.pid);
  await assert.rejects(
    r.call(definition, 'second', 'increment', {}, undefined, undefined, () => {
      throw Error('revoked');
    }),
    { code: 'MCP_UNAVAILABLE' },
  );
  assert.equal((await identity(r, 'second')).counter, 0);
});

test('an ambiguous disconnected mutation is never retried or transferred to a later turn', async (t) => {
  const r = runtime(t);
  r.bindSession('first', scope);
  const first = await identity(r, 'first');
  await assert.rejects(r.call(definition, 'first', 'crash', {}), { code: 'MCP_EFFECT_UNKNOWN' });
  await assert.rejects(r.call(definition, 'first', 'increment', {}), {
    code: 'MCP_EFFECT_UNKNOWN',
  });
  await r.releaseSession('first');
  r.bindSession('second', scope);
  const second = await identity(r, 'second');
  assert.notEqual(second.pid, first.pid);
  assert.equal(second.counter, 0);
});

test('ending a turn with an in-flight call closes it instead of handing its state to the next turn', async (t) => {
  const r = runtime(t);
  r.bindSession('first', scope);
  const first = await identity(r, 'first');
  const pending = r.call(definition, 'first', 'hang', {});
  const rejected = assert.rejects(pending, { code: 'MCP_EFFECT_UNKNOWN' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await r.releaseSession('first');
  await rejected;
  r.bindSession('second', scope);
  assert.notEqual((await identity(r, 'second')).pid, first.pid);
});

test('a changed executable wrapper invalidates idle reuse even when its path stays the same', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-mcp-wrapper-'));
  const wrapper = path.join(directory, 'wrapper.mjs'),
    r = new ExtensionMcpRuntime();
  t.after(async () => {
    await r.closeAll();
    const actual = await fs.realpath(directory);
    assert.equal(path.dirname(actual), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('crossnode-mcp-wrapper-'));
    await fs.rm(actual, { recursive: true });
  });
  await fs.writeFile(
    wrapper,
    `import ${JSON.stringify(pathToFileURL(path.resolve('tests/fixtures/extension-mcp-reuse-server.mjs')).href)};`,
  );
  const d = {
    ...definition,
    transport: {
      type: 'stdio' as const,
      command: process.execPath,
      args: [wrapper],
      cwd: process.cwd(),
      environment_keys: [],
    },
  };
  r.bindSession('first', scope);
  const first = await identity(r, 'first', d);
  await r.releaseSession('first');
  await fs.appendFile(wrapper, '\n// synthetic update');
  r.bindSession('second', scope);
  assert.notEqual((await identity(r, 'second', d)).pid, first.pid);
});

test('tool-list changes refresh only discovery and reject a stale owner-approved schema before execution', async (t) => {
  const r = runtime(t),
    probe = await r.probe(definition),
    echo = probe.tools.find((tool) => tool.name === 'echo')!;
  const expected = hash(canonical({ inputSchema: echo.inputSchema, outputSchema: null }));
  r.bindSession('first', scope);
  const first = await identity(r, 'first');
  await r.call(definition, 'first', 'change_schema', {});
  await r.releaseSession('first');
  r.bindSession('second', scope);
  await assert.rejects(r.call(definition, 'second', 'echo', { text: 'old' }, undefined, expected), {
    code: 'MCP_CATALOG_CHANGED',
  });
  const second = await identity(r, 'second');
  assert.equal(second.pid, first.pid);
  assert.equal(second.listings, 2);
});

test('idle leases are bounded and expire without executing tools', async (t) => {
  const r = runtime(t, { idleTimeoutMs: 30, maxIdleConnections: 1 });
  r.bindSession('first', scope);
  const first = await identity(r, 'first');
  await r.releaseSession('first');
  await new Promise((resolve) => setTimeout(resolve, 80));
  r.bindSession('second', scope);
  assert.notEqual((await identity(r, 'second')).pid, first.pid);
});

test('HTTP protocol sessions survive safe handoff and close on token rotation or explicit shutdown', async (t) => {
  let initialized = 0,
    calls = 0,
    deleted = 0;
  const auth: string[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      deleted++;
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (message.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    let result: any = {};
    if (message.method === 'initialize') {
      initialized++;
      result = {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'synthetic', version: '1' },
      };
    } else if (message.method === 'tools/list')
      result = { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] };
    else if (message.method === 'tools/call') {
      calls++;
      auth.push(req.headers.authorization!);
      result = { content: [{ type: 'text', text: 'ok' }] };
    }
    res.writeHead(200, {
      'content-type': 'application/json',
      ...(message.method === 'initialize' ? { 'mcp-session-id': 'owned-' + initialized } : {}),
    });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  let token = 'synthetic-token-a';
  const r = runtime(t, { environment: () => ({ MCP_REUSE_TOKEN: token }) });
  const d = mcpDefinitionSchema.parse({
    ...definition,
    allowed_tools: ['echo'],
    transport: {
      type: 'http',
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      bearer_token_env: 'MCP_REUSE_TOKEN',
    },
  });
  r.bindSession('first', scope);
  await r.call(d, 'first', 'echo', {});
  await r.releaseSession('first');
  r.bindSession('second', scope);
  await r.call(d, 'second', 'echo', {});
  assert.equal(initialized, 1);
  assert.equal(deleted, 0);
  await r.releaseSession('second');
  token = 'synthetic-token-b';
  r.bindSession('third', scope);
  await r.call(d, 'third', 'echo', {});
  assert.equal(initialized, 2);
  assert.equal(deleted, 1);
  assert.deepEqual(auth, [
    'Bearer synthetic-token-a',
    'Bearer synthetic-token-a',
    'Bearer synthetic-token-b',
  ]);
  await r.closeAll();
  assert.equal(deleted, 2);
  assert.equal(calls, 3);
});

test('ManagedExtensions binds persisted project/chat ownership and revalidates each new grant', async (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE agent_sessions(id TEXT, project_id TEXT, grant_id TEXT, status TEXT, extension_snapshot_json TEXT, extension_catalog_json TEXT,native_session_id TEXT);
    CREATE TABLE conversations(id TEXT, project_id TEXT); CREATE TABLE conversation_turns(id TEXT, conversation_id TEXT);
    CREATE TABLE management_events(kind TEXT,payload_json TEXT,created_at TEXT); INSERT INTO conversations VALUES('chat-a','project-a');`);
  const r = new ExtensionMcpRuntime(),
    managed = new ManagedExtensions(
      db,
      { readSnapshot: (raw: string) => JSON.parse(raw) } as any,
      r,
    );
  t.after(async () => {
    await managed.close();
    db.close();
  });
  const report = await r.probe(definition),
    definitionHash = hash(canonical(definition));
  const catalogs = JSON.parse(
    JSON.stringify({ reuse: { definition_hash: definitionHash, tools: report.tools } }),
  );
  const add = (id: string, nativeId: string | null = 'native-a') => {
    const grant = { id: 'grant-' + id, session_id: id, workspace_id: 'project-a' } as any;
    db.prepare('INSERT INTO agent_sessions VALUES(?,?,?,?,?,?,?)').run(
      id,
      'project-a',
      grant.id,
      'running',
      JSON.stringify({
        context: { session_id: id, project_id: 'project-a' },
        extensions: [{ definition, definition_hash: definitionHash, revision: 1 }],
      }),
      JSON.stringify({ catalogs, catalog_hash: hash(canonical(catalogs)) }),
      nativeId,
    );
    db.prepare('INSERT INTO conversation_turns VALUES(?,?)').run(id, 'chat-a');
    return grant;
  };
  const args = { extension_id: 'reuse', tool: 'identity', arguments: {} };
  const first = add('first'),
    firstResult = data(((await managed.invoke(first, 'mcp_call', args)) as any).result);
  db.prepare("UPDATE agent_sessions SET status='succeeded' WHERE id='first'").run();
  await managed.closeSession('first');
  await assert.rejects(async () => managed.invoke(first, 'mcp_call', args), {
    code: 'SESSION_CLOSED',
  });
  const second = add('second');
  await assert.rejects(
    async () => managed.invoke({ ...second, id: 'wrong-grant' }, 'mcp_call', args),
    { code: 'SCOPE_DENIED' },
  );
  const next = data(((await managed.invoke(second, 'mcp_call', args)) as any).result);
  assert.equal(next.pid, firstResult.pid);
  await managed.closeSession('second', true);
  const third = add('third');
  const thirdResult = data(((await managed.invoke(third, 'mcp_call', args)) as any).result);
  assert.notEqual(thirdResult.pid, firstResult.pid);
  await managed.closeSession('third');
  const forked = add('forked', 'native-b');
  const forkedResult = data(((await managed.invoke(forked, 'mcp_call', args)) as any).result);
  assert.notEqual(
    forkedResult.pid,
    thirdResult.pid,
    'a new native context cannot inherit the old MCP service state',
  );
  await managed.closeSession('forked');
  const continued = add('continued', 'native-b');
  assert.equal(
    data(((await managed.invoke(continued, 'mcp_call', args)) as any).result).pid,
    forkedResult.pid,
  );
  await managed.closeSession('continued');
  const unknown = add('unknown', null);
  const unknownResult = data(((await managed.invoke(unknown, 'mcp_call', args)) as any).result);
  db.prepare('UPDATE agent_sessions SET native_session_id=? WHERE id=?').run('native-b', 'unknown');
  assert.equal(
    data(((await managed.invoke(unknown, 'mcp_call', args)) as any).result).pid,
    unknownResult.pid,
    'late init does not rebind current turn',
  );
  await managed.closeSession('unknown');
  const afterUnknown = add('after-unknown', 'native-b');
  assert.notEqual(
    data(((await managed.invoke(afterUnknown, 'mcp_call', args)) as any).result).pid,
    unknownResult.pid,
  );
});
