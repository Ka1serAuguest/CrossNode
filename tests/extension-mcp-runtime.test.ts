import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ExtensionMcpRuntime } from '../packages/extensions/src/mcp-runtime.ts';
import { mcpDefinitionSchema } from '../packages/extensions/src/contracts.ts';
import type { McpDefinition } from '../packages/extensions/src/contracts.ts';
import { hash, canonical } from '../packages/p0-host/src/hash.ts';

const fixture = path.resolve('tests/fixtures/extension-mcp-server.mjs');
function stdio(tools = ['echo'], mode = 'normal'): McpDefinition {
  return mcpDefinitionSchema.parse({
    kind: 'mcp',
    id: 'synthetic-mcp',
    name: 'Synthetic MCP',
    node_id: 'local',
    transport: {
      type: 'stdio',
      command: process.execPath,
      args: [fixture, mode],
      cwd: process.cwd(),
    },
    allowed_tools: tools,
    trust: 'owner_trusted',
  });
}
function text(result: Awaited<ReturnType<ExtensionMcpRuntime['call']>>) {
  const block = result.content[0];
  assert.equal(block.type, 'text');
  return (block as { type: 'text'; text: string }).text;
}

test('MCP probe discovers only owner-allowed tools and closes its owned process', async (t) => {
  const runtime = new ExtensionMcpRuntime();
  t.after(() => runtime.closeAll());
  const result = await runtime.probe(stdio(['echo', 'absent']));
  assert.equal(result.connected, true);
  assert.equal(result.ready, false);
  assert.equal(result.model_called, false);
  assert.equal(result.os_sandbox, false);
  assert.equal(result.connector_node_id, 'local');
  assert.equal(result.execution_node_id, 'local');
  assert.equal(result.execution_location, 'node_process');
  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    ['echo'],
  );
  assert.deepEqual(result.missing_allowed_tools, ['absent']);
  assert.equal(
    result.process_containment,
    process.platform === 'win32' ? 'windows-job-object' : 'posix-process-group',
  );
});

test('MCP calls enforce allowlists and input schemas, and isolate connection state per session', async (t) => {
  const runtime = new ExtensionMcpRuntime();
  t.after(() => runtime.closeAll());
  const definition = stdio(['echo', 'increment', 'identity', 'absent', 'error']);
  await assert.rejects(runtime.call(definition, 'session-a', 'secret', {}), {
    code: 'SCOPE_DENIED',
  });
  await assert.rejects(runtime.call(definition, 'session-a', 'echo', { text: 1 }), {
    code: 'INVALID_REQUEST',
  });
  await assert.rejects(runtime.call(definition, 'session-a', 'absent', {}), {
    code: 'MCP_TOOL_UNAVAILABLE',
  });
  assert.equal(
    text(await runtime.call(definition, 'session-a', 'echo', { text: 'hello' })),
    'hello',
  );
  assert.equal(text(await runtime.call(definition, 'session-a', 'increment', {})), '1');
  assert.equal(text(await runtime.call(definition, 'session-a', 'increment', {})), '2');
  assert.equal(text(await runtime.call(definition, 'session-b', 'increment', {})), '1');
  assert.notEqual(
    text(await runtime.call(definition, 'session-a', 'identity', {})),
    text(await runtime.call(definition, 'session-b', 'identity', {})),
  );
  assert.equal((await runtime.call(definition, 'session-a', 'error', {})).isError, true);
  await assert.rejects(
    runtime.call({ ...definition, name: 'Changed' }, 'session-a', 'echo', { text: 'x' }),
    { code: 'VERSION_CONFLICT' },
  );
  await runtime.closeSession('session-a');
  await assert.rejects(runtime.call(definition, 'session-a', 'echo', { text: 'x' }), {
    code: 'SESSION_CLOSED',
  });
  assert.equal(text(await runtime.call(definition, 'session-b', 'increment', {})), '2');
});

test('MCP catalogue drift is rejected before a tool call and includes output schemas', async (t) => {
  const runtime = new ExtensionMcpRuntime();
  t.after(() => runtime.closeAll());
  const definition = stdio(['increment', 'declared']);
  const catalogue = await runtime.probe(definition);
  const increment = catalogue.tools.find((tool) => tool.name === 'increment')!;
  const declared = catalogue.tools.find((tool) => tool.name === 'declared')!;
  assert.ok(declared.outputSchema);
  const incrementHash = hash(
    canonical({ inputSchema: increment.inputSchema, outputSchema: increment.outputSchema ?? null }),
  );
  const changedInput = hash(
    canonical({
      inputSchema: { ...increment.inputSchema, required: ['new-field'] },
      outputSchema: null,
    }),
  );
  await assert.rejects(
    runtime.call(definition, 'catalogue-session', 'increment', {}, undefined, changedInput),
    { code: 'MCP_CATALOG_CHANGED' },
  );
  // A pre-submission mismatch neither increments the service nor poisons the connection.
  assert.equal(
    text(
      await runtime.call(
        definition,
        'catalogue-session',
        'increment',
        {},
        undefined,
        incrementHash,
      ),
    ),
    '1',
  );
  const changedOutput = hash(canonical({ inputSchema: declared.inputSchema, outputSchema: null }));
  await assert.rejects(
    runtime.call(definition, 'catalogue-session', 'declared', {}, undefined, changedOutput),
    { code: 'MCP_CATALOG_CHANGED' },
  );
  assert.equal(
    text(
      await runtime.call(
        definition,
        'catalogue-session',
        'increment',
        {},
        undefined,
        incrementHash,
      ),
    ),
    '2',
  );
});

test('MCP selected environment values are redacted and missing references fail before calling tools', async (t) => {
  const secret = 'synthetic-mcp-secret-do-not-return';
  const runtime = new ExtensionMcpRuntime({
    environment: () => ({ ...process.env, SYNTHETIC_MCP_SECRET: secret }),
  });
  t.after(() => runtime.closeAll());
  const definition = stdio(['secret', 'crash']);
  if (definition.transport.type !== 'stdio') throw new Error('fixture type');
  definition.transport.environment_keys = ['SYNTHETIC_MCP_SECRET'];
  assert.equal(text(await runtime.call(definition, 'redaction', 'secret', {})), '[redacted]');
  await assert.rejects(runtime.call(definition, 'crash-session', 'crash', {}), (error: unknown) => {
    assert.equal((error as { code: string }).code, 'MCP_EFFECT_UNKNOWN');
    assert.equal(String(error).includes(secret), false);
    return true;
  });
  definition.transport.environment_keys = ['MISSING_SYNTHETIC_MCP_SECRET'];
  await assert.rejects(runtime.probe(definition), { code: 'ENVIRONMENT_UNAVAILABLE' });
});

test('MCP timeouts fence uncertain effects and never silently replay a tool', async (t) => {
  const runtime = new ExtensionMcpRuntime({ callTimeoutMs: 80 });
  t.after(() => runtime.closeAll());
  const definition = stdio(['hang', 'increment']);
  await assert.rejects(runtime.call(definition, 'unknown-session', 'hang', {}), {
    code: 'MCP_EFFECT_UNKNOWN',
  });
  await assert.rejects(runtime.call(definition, 'unknown-session', 'increment', {}), {
    code: 'MCP_EFFECT_UNKNOWN',
  });
  assert.equal(text(await runtime.call(definition, 'independent-session', 'increment', {})), '1');
});

test('MCP cancellation terminates the connection and concurrent calls fail BUSY', async (t) => {
  const runtime = new ExtensionMcpRuntime();
  t.after(() => runtime.closeAll());
  const definition = stdio(['identity', 'hang']);
  await runtime.call(definition, 'cancel-session', 'identity', {});
  const controller = new AbortController();
  const pending = runtime.call(definition, 'cancel-session', 'hang', {}, controller.signal);
  const rejected = assert.rejects(pending, { code: 'MCP_EFFECT_UNKNOWN' });
  await new Promise((resolve) => setTimeout(resolve, 40));
  await assert.rejects(runtime.call(definition, 'cancel-session', 'identity', {}), {
    code: 'BUSY',
  });
  controller.abort();
  await rejected;
  await assert.rejects(runtime.call(definition, 'new-session', 'identity', {}, controller.signal), {
    code: 'CANCELLED',
  });
});

test('MCP invalid output and oversized results preserve an unknown-effect fence', async (t) => {
  const runtime = new ExtensionMcpRuntime();
  t.after(() => runtime.closeAll());
  const definition = stdio(['large', 'declared']);
  await assert.rejects(runtime.call(definition, 'oversize-session', 'large', {}), {
    code: 'MCP_EFFECT_UNKNOWN',
  });
  await assert.rejects(runtime.call(definition, 'schema-session', 'declared', {}), {
    code: 'MCP_EFFECT_UNKNOWN',
  });
});

test('MCP startup bounds and malformed discovery fail without claiming tool execution', async (t) => {
  const runtime = new ExtensionMcpRuntime();
  const bounded = new ExtensionMcpRuntime({ connectTimeoutMs: 400 });
  t.after(() => runtime.closeAll());
  t.after(() => bounded.closeAll());
  await assert.rejects(bounded.probe(stdio(['echo'], 'discovery-hang')), (error: unknown) => {
    assert.notEqual((error as { code: string }).code, 'MCP_EFFECT_UNKNOWN');
    return true;
  });
  await assert.rejects(runtime.probe(stdio(['echo'], 'cycle')), { code: 'MCP_PROTOCOL_ERROR' });
  await assert.rejects(runtime.probe(stdio(['echo'], 'malformed-schema')), {
    code: 'MCP_SCHEMA_INVALID',
    message: /echo.*inputSchema/,
  });
});

test('MCP rejects remote nodes without a transport instead of using local credentials', async (t) => {
  let environmentReads = 0;
  const runtime = new ExtensionMcpRuntime({
    environment: () => {
      environmentReads++;
      return process.env;
    },
  });
  t.after(() => runtime.closeAll());
  await assert.rejects(runtime.probe({ ...stdio(), node_id: 'remote-node' }), {
    code: 'UNSUPPORTED',
  });
  assert.equal(environmentReads, 0);
  await assert.rejects(runtime.probe({ ...stdio(), enabled: false }), { code: 'SCOPE_DENIED' });
});

test('MCP closeSession owns and terminates the complete process tree', async (t) => {
  const runtime = new ExtensionMcpRuntime();
  t.after(() => runtime.closeAll());
  const definition = stdio(['child', 'identity']);
  const childPid = Number(text(await runtime.call(definition, 'tree-session', 'child', {})));
  const rootPid = Number(text(await runtime.call(definition, 'tree-session', 'identity', {})));
  assert.ok(childPid > 0 && rootPid > 0);
  process.kill(childPid, 0);
  await runtime.closeSession('tree-session');
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + 3000;
  while ((alive(childPid) || alive(rootPid)) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(alive(rootPid), false);
  assert.equal(alive(childPid), false);
});

async function httpFixture(
  t: { after(callback: () => unknown): void },
  mode: 'normal' | 'redirect' | 'unauthorized' | 'stateful' | 'slow' = 'normal',
) {
  let calls = 0;
  let terminated = 0;
  let auth: string | undefined;
  let redirected = 0;
  const sink = http.createServer((_request, response) => {
    redirected++;
    response.end();
  });
  await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
  const server = http.createServer(async (request, response) => {
    auth = request.headers.authorization;
    if (mode === 'redirect') {
      response.writeHead(307, {
        Location: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/mcp`,
      });
      response.end();
      return;
    }
    if (mode === 'unauthorized') {
      response.writeHead(401);
      response.end('synthetic sensitive rejection body');
      return;
    }
    if (request.method === 'DELETE' && mode === 'stateful') {
      assert.equal(request.headers['mcp-session-id'], 'synthetic-owned-session');
      terminated++;
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405);
      response.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (message.id === undefined) {
      response.writeHead(202);
      response.end();
      return;
    }
    let result;
    if (message.method === 'initialize')
      result = {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'synthetic-http', version: '1.0.0' },
      };
    else if (message.method === 'tools/list')
      result = {
        tools: [
          {
            name: 'echo',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
              additionalProperties: false,
            },
          },
        ],
      };
    else if (message.method === 'tools/call') {
      calls++;
      if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, 250));
      result = { content: [{ type: 'text', text: message.params.arguments.text }] };
    } else result = {};
    response.writeHead(200, {
      'content-type': 'application/json',
      ...(mode === 'stateful' && message.method === 'initialize'
        ? { 'mcp-session-id': 'synthetic-owned-session' }
        : {}),
    });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    sink.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => sink.close(() => resolve())),
    ]);
  });
  const definition = mcpDefinitionSchema.parse({
    kind: 'mcp',
    id: 'synthetic-http',
    name: 'Synthetic HTTP',
    node_id: 'local',
    transport: {
      type: 'http',
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      bearer_token_env: 'SYNTHETIC_HTTP_TOKEN',
    },
    allowed_tools: ['echo'],
    trust: 'owner_trusted',
  });
  return {
    definition,
    calls: () => calls,
    auth: () => auth,
    redirected: () => redirected,
    terminated: () => terminated,
  };
}

test('MCP definition deadlines apply to startup and calls, with explicit test overrides and long HTTP ceilings', async (t) => {
  const runtime = new ExtensionMcpRuntime();
  t.after(() => runtime.closeAll());
  const definition = {
    ...stdio(['identity', 'hang']),
    startup_timeout_ms: 10000,
    call_timeout_ms: 120,
  };
  await runtime.call(definition, 'definition-deadline', 'identity', {});
  let started = Date.now();
  await assert.rejects(runtime.call(definition, 'definition-deadline', 'hang', {}), {
    code: 'MCP_EFFECT_UNKNOWN',
  });
  assert.ok(
    Date.now() - started < 2500,
    'the definition call timeout must replace the 30s default',
  );
  started = Date.now();
  await assert.rejects(
    runtime.probe({ ...stdio(['echo'], 'discovery-hang'), startup_timeout_ms: 120 }),
    { code: 'MCP_UNAVAILABLE' },
  );
  assert.ok(
    Date.now() - started < 2500,
    'the definition startup timeout must replace the 10s default',
  );

  const f = await httpFixture(t, 'slow');
  const environment = () => ({ SYNTHETIC_HTTP_TOKEN: 'synthetic-http-token-private' });
  const override = new ExtensionMcpRuntime({ environment, callTimeoutMs: 1000 });
  t.after(() => override.closeAll());
  assert.equal(
    text(
      await override.call({ ...f.definition, call_timeout_ms: 100 }, 'override-session', 'echo', {
        text: 'waited',
      }),
    ),
    'waited',
  );

  const timeouts: number[] = [];
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    timeouts.push(ms);
    return originalTimeout(ms);
  });
  const long = new ExtensionMcpRuntime({ environment });
  t.after(() => long.closeAll());
  assert.equal(
    text(
      await long.call({ ...f.definition, call_timeout_ms: 600000 }, 'long-http-session', 'echo', {
        text: 'bounded-long-call',
      }),
    ),
    'bounded-long-call',
  );
  assert.ok(timeouts.includes(600000), 'HTTP fetch must retain the selected 10-minute ceiling');
});

test('MCP HTTP cleanup terminates only its owned protocol session', async (t) => {
  const f = await httpFixture(t, 'stateful');
  const runtime = new ExtensionMcpRuntime({
    environment: () => ({ SYNTHETIC_HTTP_TOKEN: 'synthetic-http-token-private' }),
  });
  t.after(() => runtime.closeAll());
  await runtime.probe(f.definition);
  assert.equal(f.terminated(), 1);
  await runtime.call(f.definition, 'owned-http-session', 'echo', { text: 'ok' });
  await runtime.closeSession('owned-http-session');
  assert.equal(f.terminated(), 2);
  assert.equal(f.calls(), 1);
});

test('MCP HTTP identifies connector versus actual service and uses node-local credential references', async (t) => {
  const f = await httpFixture(t);
  const token = 'synthetic-http-token-private';
  const runtime = new ExtensionMcpRuntime({ environment: () => ({ SYNTHETIC_HTTP_TOKEN: token }) });
  t.after(() => runtime.closeAll());
  const probe = await runtime.probe(f.definition);
  assert.equal(probe.connector_node_id, 'local');
  assert.equal(probe.execution_node_id, null);
  assert.equal(probe.execution_location, 'remote_http_service');
  assert.equal(probe.ready, true);
  assert.equal(JSON.stringify(probe).includes(token), false);
  assert.equal(f.calls(), 0);
  assert.equal(
    text(await runtime.call(f.definition, 'http-session', 'echo', { text: 'ok' })),
    'ok',
  );
  assert.equal(f.calls(), 1);
  assert.equal(f.auth(), 'Bearer ' + token);
});

test('MCP HTTP never follows redirects with bearer credentials', async (t) => {
  const f = await httpFixture(t, 'redirect');
  const runtime = new ExtensionMcpRuntime({
    environment: () => ({ SYNTHETIC_HTTP_TOKEN: 'synthetic-http-token-private' }),
  });
  t.after(() => runtime.closeAll());
  await assert.rejects(runtime.probe(f.definition), { code: 'MCP_UNAVAILABLE' });
  assert.equal(f.redirected(), 0);
  assert.equal(f.calls(), 0);
});

test('MCP HTTP error bodies and credential values are not surfaced', async (t) => {
  const f = await httpFixture(t, 'unauthorized');
  const runtime = new ExtensionMcpRuntime({
    environment: () => ({ SYNTHETIC_HTTP_TOKEN: 'synthetic-http-token-private' }),
  });
  t.after(() => runtime.closeAll());
  await assert.rejects(runtime.probe(f.definition), (error: unknown) => {
    assert.equal((error as { code: string }).code, 'MCP_AUTH_REQUIRED');
    assert.equal(String(error).includes('sensitive rejection'), false);
    assert.equal(String(error).includes('synthetic-http-token-private'), false);
    return true;
  });
});
