import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ExtensionMcpRuntime } from '../packages/extensions/src/mcp-runtime.ts';
import type { McpElicitationHandler } from '../packages/extensions/src/mcp-runtime.ts';
import { ManagedExtensions } from '../packages/coordinator/src/extensions.ts';
import { mcpDefinitionSchema } from '../packages/extensions/src/contracts.ts';
import { canonical, hash } from '../packages/p0-host/src/hash.ts';
import type { ElicitationResponse } from '../packages/contracts/src/elicitation.ts';
// @ts-ignore Synthetic executable fixture also exports its SDK server for HTTP tests.
import { createElicitationServer } from './fixtures/extension-mcp-elicitation-server.mjs';

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const accepted: ElicitationResponse = {
  action: 'accept',
  content: { label: 'synthetic', count: 2, enabled: false, color: 'orange', tags: ['a', 'b'] },
};
const scope = { project_id: 'project-a', conversation_id: 'chat-a', native_context_id: 'native-a' };
const tools = [
  'form',
  'url',
  'omit_mode',
  'hang',
  'cancel',
  'late',
  'identity',
  'invalid',
  'duplicate',
  'conflict',
];
function definition(mode = 'normal') {
  return mcpDefinitionSchema.parse({
    kind: 'mcp',
    id: 'elicitation',
    name: 'Owner-selected MCP',
    node_id: 'local',
    trust: 'owner_trusted',
    allowed_tools: tools,
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [path.resolve('tests/fixtures/extension-mcp-elicitation-server.mjs'), mode],
      cwd: process.cwd(),
    },
  });
}
function runtime(
  t: TestContext,
  options: ConstructorParameters<typeof ExtensionMcpRuntime>[0] = {},
) {
  const r = new ExtensionMcpRuntime(options);
  t.after(() => r.closeAll());
  return r;
}
const data = (result: any) => JSON.parse(result.content[0].text);
async function call(
  r: ExtensionMcpRuntime,
  tool: string,
  handler?: McpElicitationHandler,
  session = 'turn-a',
  signal?: AbortSignal,
) {
  return data(await r.call(definition(), session, tool, {}, signal, undefined, undefined, handler));
}

test('stdio MCP form/url elicitation preserves typed choices and uses the owner-configured identity', async (t) => {
  const r = runtime(t);
  let questions = 0;
  const formHandler: McpElicitationHandler = async ({ request_id, elicitation }, signal) => {
    questions++;
    assert.ok(typeof request_id === 'number' || typeof request_id === 'string');
    assert.equal(elicitation.server_name, 'Owner-selected MCP');
    assert.equal(elicitation.mode, 'form');
    assert.equal(signal.aborted, false);
    return accepted;
  };
  for (const name of ['form', 'omit_mode'])
    assert.deepEqual(await call(r, name, formHandler), accepted);
  for (const action of ['accept', 'decline', 'cancel'] as const) {
    assert.deepEqual(
      await call(r, 'url', async ({ elicitation }) => {
        assert.equal(elicitation.mode, 'url');
        if (elicitation.mode === 'url') {
          assert.equal(elicitation.elicitation_id, 'synthetic-elicitation');
          assert.equal(elicitation.url, 'https://example.invalid/elicitation?nonce=synthetic');
        }
        return { action };
      }),
      { action },
    );
  }
  assert.equal(questions, 2);
  const identity = await call(r, 'identity');
  assert.deepEqual(identity.capabilities.elicitation, { form: {}, url: {} });
  assert.equal(identity.calls, 6);
});

test('MCP requests without a live tool owner are cancelled during discovery, ordinary calls and idle handoff', async (t) => {
  const r = runtime(t);
  const discovered = await r.probe(definition('discovery'));
  assert.equal(discovered.ready, true);
  const noOwner = await call(r, 'form');
  assert.equal(noOwner.action, 'cancel');
  assert.equal(noOwner._meta['crossnode/reason'], 'NO_ACTIVE_AUTHORIZED_TOOL_CALL');
  let oldQuestions = 0,
    newQuestions = 0;
  r.bindSession('first', scope);
  const oldIdentity = await call(r, 'identity', undefined, 'first');
  await call(
    r,
    'late',
    async () => {
      oldQuestions++;
      return accepted;
    },
    'first',
  );
  await r.releaseSession('first');
  // The peer creates this request while the connector is parked. Poll only
  // after the late request has had time to enter the SDK message queue.
  await pause(200);
  r.bindSession('second', scope);
  const next = await call(r, 'identity', undefined, 'second');
  assert.equal(next.pid, oldIdentity.pid);
  assert.equal(next.late.action, 'cancel');
  assert.equal(oldQuestions, 0);
  assert.deepEqual(
    await call(
      r,
      'form',
      async () => {
        newQuestions++;
        return accepted;
      },
      'second',
    ),
    accepted,
  );
  assert.equal(newQuestions, 1);
  await assert.rejects(
    call(r, 'form', async () => accepted, 'first'),
    { code: 'SESSION_CLOSED' },
  );
});

test('human input pauses the active execution deadline; ordinary work still times out without replay', async (t) => {
  const r = runtime(t, { callTimeoutMs: 150 });
  const start = performance.now();
  assert.deepEqual(
    await call(r, 'form', async () => {
      await pause(450);
      return accepted;
    }),
    accepted,
  );
  assert.ok(performance.now() - start >= 450);
  await assert.rejects(
    call(r, 'hang', async () => accepted),
    { code: 'MCP_EFFECT_UNKNOWN' },
  );
  await assert.rejects(
    call(r, 'form', async () => accepted),
    { code: 'MCP_EFFECT_UNKNOWN' },
  );
});

test('duplicate same-ID MCP questions share one pending response; invalid data never reaches the service as accepted', async (t) => {
  const r = runtime(t);
  let questions = 0;
  assert.deepEqual(
    await call(r, 'duplicate', async () => {
      questions++;
      await pause(80);
      return accepted;
    }),
    accepted,
  );
  assert.equal(questions, 1);
  const conflict = await call(r, 'conflict', async () => {
    questions++;
    await pause(80);
    return accepted;
  });
  assert.equal(conflict.action, 'cancel');
  assert.equal(conflict._meta['crossnode/reason'], 'ELICITATION_REQUEST_ID_CONFLICT');
  assert.equal(questions, 2);
  const invalidAnswer = await call(r, 'form', async () => ({
    action: 'accept',
    content: { count: 'wrong' },
  }));
  assert.equal(invalidAnswer.action, 'cancel');
  assert.equal(invalidAnswer._meta['crossnode/reason'], 'INVALID_ELICITATION_RESPONSE');
  const invalidSchema = await call(r, 'invalid', async () => {
    questions++;
    return accepted;
  });
  assert.equal(invalidSchema.rejected ?? invalidSchema.action === 'cancel', true);
  assert.equal(questions, 2);
});

test('server cancellation and session shutdown abort pending questions and discard a late answer', async (t) => {
  const r = runtime(t);
  let cancelled = false;
  assert.deepEqual(
    await call(r, 'cancel', async (_request, signal) => {
      signal.addEventListener(
        'abort',
        () => {
          cancelled = true;
        },
        { once: true },
      );
      return new Promise(() => {});
    }),
    { cancelled: true },
  );
  assert.equal(cancelled, true);
  let entered!: () => void, answer!: (response: ElicitationResponse) => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let questionSignal: AbortSignal | undefined;
  const pending = call(r, 'form', async (_request, signal) => {
    questionSignal = signal;
    entered();
    return new Promise((resolve) => {
      answer = resolve;
    });
  });
  const failed = assert.rejects(pending, { code: 'MCP_EFFECT_UNKNOWN' });
  await waiting;
  await r.closeSession('turn-a');
  await failed;
  assert.equal(questionSignal?.aborted, true);
  answer(accepted);
  assert.deepEqual(await call(r, 'form', async () => ({ action: 'decline' }), 'turn-b'), {
    action: 'decline',
  });
});

test('HTTP MCP questions survive a human wait beyond the call timeout while preserving bearer scope', async (t) => {
  const fixture = createElicitationServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await fixture.server.connect(transport);
  const auth: Array<string | undefined> = [];
  const server = http.createServer(async (request, response) => {
    auth.push(request.headers.authorization);
    try {
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await fixture.server.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const r = runtime(t, {
    callTimeoutMs: 200,
    environment: () => ({ ...process.env, MCP_ELICITATION_TOKEN: 'synthetic-token' }),
  });
  const d = mcpDefinitionSchema.parse({
    ...definition(),
    transport: {
      type: 'http',
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      bearer_token_env: 'MCP_ELICITATION_TOKEN',
    },
  });
  assert.deepEqual(
    data(
      await r.call(d, 'http-turn', 'form', {}, undefined, undefined, undefined, async () => {
        await pause(450);
        return accepted;
      }),
    ),
    accepted,
  );
  assert.equal(fixture.state.calls, 1);
  assert.ok(auth.length >= 4);
  assert.ok(auth.every((value) => value === 'Bearer synthetic-token'));
});

test('ManagedExtensions pins each question to the current grant, service, tool and parent idempotency key', async (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE agent_sessions(id TEXT, project_id TEXT, grant_id TEXT, status TEXT, extension_snapshot_json TEXT, extension_catalog_json TEXT,native_session_id TEXT);
    CREATE TABLE conversations(id TEXT, project_id TEXT); CREATE TABLE conversation_turns(id TEXT, conversation_id TEXT);
    CREATE TABLE management_events(kind TEXT,payload_json TEXT,created_at TEXT); INSERT INTO conversations VALUES('chat-a','project-a');`);
  const r = new ExtensionMcpRuntime();
  const managed = new ManagedExtensions(
    db,
    { readSnapshot: (raw: string) => JSON.parse(raw) } as any,
    r,
  );
  t.after(async () => {
    await managed.close();
    db.close();
  });
  const d = definition(),
    report = await r.probe(d),
    definitionHash = hash(canonical(d));
  const catalogs = JSON.parse(
    JSON.stringify({ elicitation: { definition_hash: definitionHash, tools: report.tools } }),
  );
  const grant = { id: 'grant-a', session_id: 'turn-a', workspace_id: 'project-a' } as any;
  db.prepare('INSERT INTO agent_sessions VALUES(?,?,?,?,?,?,?)').run(
    'turn-a',
    'project-a',
    grant.id,
    'running',
    JSON.stringify({
      context: { session_id: 'turn-a', project_id: 'project-a' },
      extensions: [{ definition: d, definition_hash: definitionHash, revision: 1 }],
    }),
    JSON.stringify({ catalogs, catalog_hash: hash(canonical(catalogs)) }),
    'native-a',
  );
  db.prepare('INSERT INTO conversation_turns VALUES(?,?)').run('turn-a', 'chat-a');
  let questions = 0;
  managed.onElicitation = async (current, request, signal) => {
    questions++;
    assert.equal(current, grant);
    assert.equal(request.extension_id, 'elicitation');
    assert.equal(request.tool, 'form');
    assert.equal(request.parent_key, 'authorized-operation');
    assert.equal(request.elicitation.server_name, d.name);
    assert.equal(signal.aborted, false);
    return accepted;
  };
  const args = {
    extension_id: 'elicitation',
    tool: 'form',
    arguments: {},
    idempotency_key: 'authorized-operation',
  };
  const first = (await managed.invoke(grant, 'mcp_call', args)) as any;
  assert.deepEqual(data(first.result), accepted);
  assert.equal(questions, 1);
  db.prepare("UPDATE agent_sessions SET status='succeeded'").run();
  await managed.closeSession('turn-a');
  const detached = (await managed.invokeApproved(grant, 'mcp_call', args)) as any;
  assert.equal(data(detached.result).action, 'cancel');
  assert.equal(questions, 1);
  const events = db.prepare('SELECT payload_json FROM management_events').all();
  assert.equal(
    JSON.stringify(events).includes('synthetic'),
    false,
    'question data is not copied into management diagnostics',
  );
});
