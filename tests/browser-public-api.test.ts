import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { WorkbenchServer } from '../packages/workbench/server.ts';
import { BridgeClient } from '../packages/mcp-bridge/src/client.ts';
import { PROTOCOL_VERSION, toolSchemas, type ToolName } from '../packages/contracts/src/index.ts';
import { PUBLIC_WEB_SERVICE_ID } from '../packages/contracts/src/browser-target.ts';
import { taskBrowserProcedures } from '../packages/coordinator/src/task-browser-contracts.ts';
import { SharedBrowserProxy } from '../packages/coordinator/src/browser-shared-proxy.ts';
import { seedLegacyApproval } from './helpers/legacy-approval.ts';

async function setup(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-public-browser-api-'));
  const fixture = await createFixture(path.join(directory, 'fixture'));
  const host = await Host.open(fixture.config);
  await host.listen();
  const owner = new WorkbenchServer(host, {
    connectionServiceDirectory: path.join(directory, 'no-connections'),
  });
  owner.backend.teamService.scheduler.ports.availableSlots = () => 0;
  owner.backend.teamService.scheduler.tick = async () => {};
  t.after(async () => {
    await owner.close();
    await host.close();
    const real = await fs.realpath(directory);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('crossnode-public-browser-api-'));
    await fs.rm(real, { recursive: true });
  });
  const { launch_url } = await owner.listen();
  const login = await fetch(launch_url, { redirect: 'manual' });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];
  await login.body?.cancel();
  const call = async (method: string, params: Record<string, unknown>) => {
    const response = await fetch(owner.endpoint + '/api/v1/rpc', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: owner.endpoint,
        'Content-Type': 'application/json',
        'X-Crossnode-Control': '1',
      },
      body: JSON.stringify({ api_version: '1', request_id: randomUUID(), method, params }),
    });
    const body = (await response.json()) as any;
    if (!body.ok) throw Object.assign(new Error(body.error?.message), { code: body.error?.code });
    return body.data;
  };
  const project = host.config.workspace.id;
  await call('agent_profiles.create', {
    id: 'metadata-only',
    name: 'Never launched fixture',
    provider: 'claude',
    node_id: 'local',
    executable: process.execPath,
    web_search: 'disabled',
  });
  const chat = async (id: string) => {
    await call('conversations.create', {
      id,
      project_id: project,
      agent_profile_id: 'metadata-only',
      expected_profile_revision: 1,
    });
    return { project_id: project, target: { kind: 'conversation' as const, id } };
  };
  const agent = async (
    chatId: string,
    mode: 'full_access' | 'auto' | 'ask' | 'read_only' = 'full_access',
  ) => {
    const session = randomUUID();
    const grant = await call('grants.issue', {
      project_id: project,
      session_id: session,
      permission_mode: mode,
      full_access_confirmed: mode === 'full_access',
      modes: mode === 'read_only' ? ['read'] : ['read', 'execute'],
      command_profiles: [],
      visual_origins: [],
      approval_tools: [],
    });
    const now = new Date().toISOString();
    owner.backend.db
      .prepare(
        `INSERT INTO conversation_turns
      (id,conversation_id,key,request_hash,text,status,grant_id,created_at,updated_at)
      VALUES(?,?,?,?,?,'succeeded',?,?,?)`,
      )
      .run(session, chatId, session, 'metadata-fixture', 'No model request', grant.id, now, now);
    const config = JSON.parse(await fs.readFile(grant.bridge_config_file, 'utf8'));
    const client = new BridgeClient(config);
    const raw = async (tool: ToolName, args: Record<string, unknown>) => {
      const token = (await fs.readFile(config.token_file, 'utf8')).trim();
      const response = await fetch(config.endpoint + '/v1/invoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ protocol_version: PROTOCOL_VERSION, tool, arguments: args }),
      });
      const body = (await response.json()) as any;
      if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.code });
      return body.result.data;
    };
    return {
      grant,
      raw,
      call: async (tool: ToolName, args: Record<string, unknown> = {}) =>
        ((await client.call(tool, args)) as { data: any }).data,
    };
  };
  return {
    owner,
    host,
    call,
    project,
    chat,
    agent,
    assertNoModel: () => {
      assert.equal(owner.backend.sessions.live.size, 0);
      assert.equal(owner.backend.db.prepare('SELECT COUNT(*) n FROM agent_sessions').get()!.n, 0);
    },
  };
}

/** Real Edge and public-IP checks; a fixture dialer keeps all test traffic off the Internet. */
async function publicFixture(t: TestContext) {
  const requestedHosts: string[] = [];
  const server = createServer((request, response) => {
    requestedHosts.push(request.headers.host ?? '');
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(
      '<!doctype html><meta charset="utf-8"><title>Public mode fixture</title><h1>Public page fixture</h1><p>Same instance test</p><button id="change" onclick="document.querySelector(\'p\').textContent=\'Agent changed the public page\'">Change</button>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const open = SharedBrowserProxy.open.bind(SharedBrowserProxy);
  t.mock.method(SharedBrowserProxy, 'open', async () =>
    open({
      upstream: { source: 'direct', forTarget: () => null },
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
      dial: async (address, _port, signal) => {
        assert.equal(
          address,
          '93.184.216.34',
          'the proxy must validate and pin a public address before transport',
        );
        signal.throwIfAborted();
        return new Promise<net.Socket>((resolve, reject) => {
          const socket = net.connect(port, '127.0.0.1');
          socket.once('connect', () => resolve(socket));
          socket.once('error', reject);
        });
      },
    }),
  );
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return requestedHosts;
}

test('Public browser schemas support URL-only and the old required-service compatibility shape', () => {
  assert.equal(
    toolSchemas.browser_open.parse({ url: 'https://example.com/', idempotency_key: 'new' })
      .service_id,
    undefined,
  );
  assert.equal(
    toolSchemas.browser_open.parse({
      service_id: PUBLIC_WEB_SERVICE_ID,
      url: 'https://example.com/',
      idempotency_key: 'legacy',
    }).service_id,
    PUBLIC_WEB_SERVICE_ID,
  );
  assert.equal(
    toolSchemas.browser_open.parse({ service_id: 'registered-preview', idempotency_key: 'service' })
      .service_id,
    'registered-preview',
  );
  assert.throws(() => toolSchemas.browser_open.parse({ idempotency_key: 'missing-target' }));
  assert.throws(() =>
    toolSchemas.browser_open.parse({
      service_id: PUBLIC_WEB_SERVICE_ID,
      idempotency_key: 'missing-url',
    }),
  );
  assert.doesNotThrow(() =>
    taskBrowserProcedures['task_browsers.open'].parse({
      project_id: 'p',
      target: { kind: 'conversation', id: 'c' },
      id: 'tab',
      url: 'https://example.com/',
    }),
  );
});

test(
  'Full-access Agent opens and navigates public websites without services or per-site visual grants, while Owner sees the same tabs',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async (t) => {
    const f = await setup(t),
      hosts = await publicFixture(t);
    const scope = await f.chat('public-chat');
    const agent = await f.agent(scope.target.id);
    const listed = await agent.call('browser_tabs');
    assert.equal(listed.public_web.can_open, true);
    assert.equal(listed.public_web.requires_service_registration, false);
    assert.equal(listed.public_web.legacy_service_id, PUBLIC_WEB_SERVICE_ID);
    assert.deepEqual(
      (await f.call('task_browsers.list', scope)).services,
      [],
      'a public browser does not fabricate a registered local service',
    );
    const args = { url: 'http://alpha.example.test/', idempotency_key: 'url-only' };
    const opened = await agent.call('browser_open', args);
    assert.equal(opened.status, 'succeeded');
    assert.equal(opened.result.source, 'web');
    assert.equal(opened.result.state.presentation, 'stream', 'headless fallback without desktop');
    const browserId = opened.result.browser_id;
    assert.equal((await agent.call('browser_open', args)).id, opened.id);
    assert.equal(f.owner.backend.browsers.live.size, 1);
    const snapshot = await agent.call('browser_snapshot', { browser_id: browserId });
    assert.match(snapshot.text, /Public page fixture/);
    const navigated = await agent.call('browser_navigate', {
      browser_id: browserId,
      url: 'http://beta.example.test/',
      expected_revision: snapshot.page_revision,
      idempotency_key: 'second-origin',
    });
    assert.equal(navigated.status, 'succeeded');
    assert.match(navigated.result.url, /beta\.example\.test/);
    const available = t.mock.method(f.owner.backend.browsers.embedded, 'isNativeComAvailable', async () => true);
    const legacy = await agent.call('browser_open', {
      presentation: 'stream',
      service_id: PUBLIC_WEB_SERVICE_ID,
      url: 'http://gamma.example.test/',
      idempotency_key: 'legacy-shape',
    });
    available.mock.restore();
    assert.equal(legacy.status, 'succeeded');
    assert.equal(legacy.result.state.presentation, 'stream');
    assert.equal(legacy.result.source, 'web');
    const ownerTab = await f.call('task_browsers.open', {
      ...scope,
      id: 'owner-public-tab',
      url: 'http://delta.example.test/',
    });
    assert.equal(ownerTab.active, true);
    assert.equal((await f.call('task_browsers.list', scope)).tabs.length, 3);
    assert.equal(
      (await f.call('approvals.list', { project_id: f.project })).length,
      0,
      'full access does not require one approval for every destination',
    );
    assert.deepEqual(
      f.host.config.grants.find((grant) => grant.id === agent.grant.id)!.visual_origins,
      [],
    );
    assert.ok(hosts.includes('alpha.example.test') && hosts.includes('beta.example.test'));
    const other = await f.chat('public-other'),
      foreign = await f.agent(other.target.id);
    await assert.rejects(foreign.call('browser_snapshot', { browser_id: browserId }), {
      code: 'SCOPE_DENIED',
    });
    await f.call('task_browsers.configure', {
      ...scope,
      enabled: true,
      service_ids: [],
      web_enabled: false,
    });
    assert.equal((await agent.call('browser_tabs')).public_web.can_open, false);
    assert.equal(
      (
        await agent.call('browser_open', {
          url: 'http://epsilon.example.test/',
          idempotency_key: 'disabled',
        })
      ).result.error.code,
      'SCOPE_DENIED',
    );
    await assert.rejects(agent.call('browser_snapshot', { browser_id: browserId }), {
      code: 'SCOPE_DENIED',
    });
    const ownerStillAllowed = await f.call('task_browsers.open', {
      ...scope,
      id: 'owner-after-disabled',
      url: 'http://epsilon.example.test/',
    });
    assert.equal(
      ownerStillAllowed.active,
      true,
      'Agent web preference must not remove Owner control',
    );
    f.assertNoModel();
  },
);

test(
  'Ask mode waits for its exact Owner decision and read-only mode cannot open a public tab',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async (t) => {
    const f = await setup(t);
    await publicFixture(t);
    const scope = await f.chat('approval-chat');
    const agent = await f.agent(scope.target.id, 'ask');
    const args = { url: 'http://approval.example.test/', idempotency_key: 'approved-open' };
    const grant = f.host.config.grants.find((entry) => entry.id === agent.grant.id)!;
    const waiting = await seedLegacyApproval(f.host, grant, 'browser_open', args);
    assert.equal(waiting.status, 'awaiting_approval');
    assert.equal(
      f.owner.backend.browsers.live.size,
      0,
      'approval is requested before browser startup or navigation',
    );
    await f.call('approvals.decide', {
      project_id: f.project,
      operation_id: waiting.id,
      approved: true,
      note: 'Approve the synthetic public browser test.',
    });
    const completed = await agent.raw('browser_open', args);
    assert.equal(completed.id, waiting.id);
    assert.equal(completed.status, 'succeeded');
    const directAsk = await agent.raw('browser_open', {
      url: 'http://direct-ask.example.test/',
      idempotency_key: 'direct-ask-open',
    });
    assert.equal(directAsk.status, 'succeeded');
    assert.equal((await f.call('approvals.list', { project_id: f.project })).length, 0);
    const readOnly = await f.agent(scope.target.id, 'read_only');
    assert.equal((await readOnly.call('browser_tabs')).public_web.can_open, false);
    await assert.rejects(
      readOnly.call('browser_open', {
        url: 'http://read-only.example.test/',
        idempotency_key: 'cannot-open',
      }),
      { code: 'SCOPE_DENIED' },
    );
    assert.equal(f.owner.backend.browsers.live.size, 2);
    f.assertNoModel();
  },
);

test(
  'The old-schema public target is reserved and cannot silently reinterpret a real service',
  { timeout: 30000 },
  async (t) => {
    const f = await setup(t);
    const scope = await f.chat('reserved-chat'),
      agent = await f.agent(scope.target.id);
    await assert.rejects(
      f.call('services.register', {
        project_id: f.project,
        id: PUBLIC_WEB_SERVICE_ID,
        profile_id: 'test',
        url: 'http://127.0.0.1:19001/',
        max_duration_ms: 60000,
      }),
      { code: 'INVALID_REQUEST' },
    );
    // Simulate a service registered by a version predating the reserved identifier.
    f.owner.backend.db
      .prepare('INSERT INTO services(id,project_id,profile_id,url,max_duration_ms,operation_id,created_at) VALUES(?,?,?,?,?,NULL,?)')
      .run(
        PUBLIC_WEB_SERVICE_ID,
        f.project,
        'test',
        'http://127.0.0.1:19001/',
        60000,
        new Date().toISOString(),
      );
    const conflict = await agent.call('browser_open', {
      service_id: PUBLIC_WEB_SERVICE_ID,
      url: 'https://example.com/',
      idempotency_key: 'reserved-conflict',
    });
    assert.equal(conflict.status, 'failed');
    assert.equal(conflict.result.error.code, 'VERSION_CONFLICT');
    const services = await f.call('services.list', { project_id: f.project });
    assert.equal(services.length, 1);
    assert.equal(services[0].url, 'http://127.0.0.1:19001/');
    assert.equal(f.owner.backend.browsers.live.size, 0);
    const invalidService = await agent.call('browser_open', {
      service_id: 'unknown-local-service',
      url: 'https://example.com/',
      idempotency_key: 'no-silent-web-fallback',
    });
    assert.equal(invalidService.result.error.code, 'NOT_FOUND');
    f.assertNoModel();
  },
);
