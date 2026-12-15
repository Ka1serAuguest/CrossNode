import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { agentToolSchemas, toolNames, type ToolName } from '../packages/contracts/src/index.ts';
import { filterAgentToolNames, parseToolScope, requestsSwarm, type ToolScope } from '../packages/contracts/src/tool-scope.ts';
import { DurableToolReceipts } from '../packages/p0-host/src/durable-tool-receipts.ts';
import { RuntimeBridgeGate } from '../packages/agent-host/src/runtime-bridge-gate.ts';
import { BridgeClient } from '../packages/mcp-bridge/src/client.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { createFixture } from '../scripts/fixture.ts';

const solo: ToolScope = {
  version: 1, modes: ['read', 'edit', 'execute'], permission_mode: 'full_access',
  command_execution_available: true, has_command_profiles: false, team_role: 'none',
  is_call_sidecar: false, has_calls: false, has_mcp_extensions: false, has_visual_origins: false,
  has_artifacts: false, swarm_role: 'none', swarm_depth: null, swarm_auto_bootstrap: false,
  browser_enabled: true, has_open_browser_tabs: false,
};

async function directory(t: TestContext) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'crossnode-perf-'));
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });
  return root;
}

test('solo catalogs collapse inactive tools and preserve lazy Swarm and browser entry points', t => {
  const measure = (tools: readonly ToolName[]) => ({
    count: tools.length,
    bytes: tools.reduce((sum, name) => sum + JSON.stringify({ name, inputSchema:
      toJsonSchemaCompat(agentToolSchemas[name], { strictUnions: true, pipeStrategy: 'input' }) }).length, 0),
  });
  const full = toolNames.filter(name => !name.startsWith('agent_'));
  const before = filterAgentToolNames({ ...solo, swarm_auto_bootstrap: true, has_open_browser_tabs: undefined });
  const collapsed = filterAgentToolNames(parseToolScope(solo)!);
  const disabled = filterAgentToolNames({ ...solo, browser_enabled: false });
  const active = filterAgentToolNames({ ...solo, has_open_browser_tabs: true });
  const browsers = (names: ToolName[]) => names.filter(n => n.startsWith('browser_'));
  // When browser_enabled is true, all audited CrossNode browser_* tools stay visible (matching upstream main)
  assert.deepEqual(browsers(collapsed), browsers(before));
  assert.deepEqual(browsers(disabled), []);
  assert.deepEqual(browsers(active), browsers(before));
  assert.equal(before.filter(n => n.startsWith('swarm_')).length, 3);
  assert.ok(!collapsed.some(n => n.startsWith('swarm_')));
  assert.ok(measure(collapsed).bytes < measure(full).bytes);
  assert.ok(measure(disabled).bytes < measure(full).bytes / 2);
  assert.equal(requestsSwarm('修复一下 @ChatGPT 和 @Claude 一起审计'), true);
  assert.equal(requestsSwarm('请多模型协作'), true);
  assert.equal(requestsSwarm('不要启动 Swarm'), false);
  assert.equal(requestsSwarm('read abc@example.com for context'), false);
  t.diagnostic(JSON.stringify({ full: measure(full), soloBefore: measure(before), soloAfter: measure(collapsed), disabled: measure(disabled) }));
});

test('read receipt shares execution and validates scope, request hash, chunks and mutation claims', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const receipts = new DurableToolReceipts(db);
  let executions = 0;
  const input = { tool: 'files_read', arguments: { paths: ['a'] } };
  const id = randomUUID();
  const work = async () => { executions++; return 'a'.repeat(2_000_000); };
  const results = await Promise.all(Array.from({ length: 16 }, () => receipts.invoke('g', 'scope', id, input, work)));
  assert.equal(executions, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tool_transport_receipts').get()?.n, 0);
  await assert.rejects(receipts.invoke('g', 'scope2', id, input, work), {code:'IDEMPOTENCY_CONFLICT'});
  await assert.rejects(receipts.invoke('g', 'scope', id, { tool: 'commands_exec' }, work), {code:'IDEMPOTENCY_CONFLICT'});
  const manifest = receipts.describe('g', 'scope', id, input);
  const chunks = [];
  for (let offset = 0; offset < manifest.total_bytes; offset += manifest.chunk_bytes)
    chunks.push(receipts.readChunk('g', 'scope', id, input, offset, manifest.receipt_sha256).bytes);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), results[0]);
  assert.throws(() => receipts.readChunk('g','scope',id,input,0,'wrong'), {code:'RECEIPT_MISMATCH'});
  await receipts.invoke('g', 'scope', randomUUID(), {tool: 'changes_apply'}, async () => 'ok');
  assert.equal(db.prepare('SELECT state FROM tool_transport_receipts').get()?.state, 'completed');
});

test('Host with durable transport handles 16 concurrent read calls', async t => {
  const root = await directory(t);
  const fixture = await createFixture(path.join(root, 'fixture'));
  const host = await Host.open(fixture.config);
  try {
    const endpoint = await host.listen();
    const bridge = new BridgeClient({endpoint, token_file: fixture.tokenFile}, {durable: true});
    await bridge.call('workspace_info', {});
    const reads = [
      () => bridge.call('files_list', { path: '.', limit: 20, offset: 0 }),
      () => bridge.call('files_stat', { paths: ['arithmetic.mjs'], include_hash: true }),
      () => bridge.call('files_search', { path: '.', query: 'sum', case_sensitive: false, limit: 20 }),
      () => bridge.call('workspace_info', {}),
    ];
    const start = performance.now();
    const data = await Promise.all(Array.from({length: 16}, (_, i) => reads[i % 4]!()));
    t.diagnostic('concurrentRead16DurableMs=' + (performance.now() - start).toFixed(2));
    assert.equal(data.length, 16);
    assert.equal(host.store.db.prepare('SELECT COUNT(*) AS n FROM tool_transport_receipts').get()?.n, 0);
    let snapshot = 'v1';
    host.scopedToolProfile = () => ({ browser_enabled: true, has_open_browser_tabs: false });
    host.extensionSnapshotHash = () => snapshot;
    const key = () => host.catalogVersionHash(fixture.config.grants[0]!.id, 'default', false);
    const original = key();
    assert.ok(original);
    snapshot = 'v2';
    assert.notEqual(original, key());
    snapshot = 'v1';
    host.scopedToolProfile = () => ({ browser_enabled: true, has_open_browser_tabs: true });
    assert.notEqual(original, key());
  } finally { await host.close(); }
});

test('resident catalog is warm across epochs, clears stale scope on refresh, and respects version/mode changes', async t => {
  const root = await directory(t);
  let calls = 0, browserEnabled = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const {tool} = JSON.parse(Buffer.concat(chunks).toString());
    calls++;
    if (tool === 'browser_open') browserEnabled = true;
    await new Promise(resolve => setTimeout(resolve, 10));
    const data = tool === 'extensions_list' ?
      {snapshot_hash:'v1', extensions:[], total:0, next_offset:0, complete:true} :
      { tool_scope: {...solo, browser_enabled: browserEnabled} };
    res.end(JSON.stringify({ok:true, result:{data}}));
  });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const token = path.join(root,'turn.token'), config = path.join(root,'turn.bridge.json'), mcp = path.join(root,'turn.mcp.json');
  await fs.writeFile(token,'x'.repeat(48));
  await fs.writeFile(config,JSON.stringify({endpoint:'http://127.0.0.1:' + address.port, token_file:token}));
  await fs.writeFile(mcp,JSON.stringify({mcpServers:{crossnode:{command:process.execPath,args:[],env:{CROSSNODE_BRIDGE_CONFIG:config}}}}));
  const gate = await RuntimeBridgeGate.open(root,mcp);
  try {
    const gateConfig = JSON.parse(await fs.readFile(gate.bridgeConfig, 'utf8'));
    const auth = 'Bearer ' + (await fs.readFile(gateConfig.token_file, 'utf8')).trim();
    const list = async () => {
      const response = await fetch(gateConfig.endpoint + '/v1/tool-catalog', {method:'POST',headers:{Authorization:auth}});
      assert.equal(response.status, 200);
      return (await response.json() as {result:{allowed_builtin_tools:string[]}}).result.allowed_builtin_tools;
    };
    const activate = (catalogVersionHash = 'v1', mode: 'default'|'plan' = 'default', scopeHint?: ToolScope) =>
      gate.activate(mcp,new AbortController().signal,{
        catalogVersionHash,
        mode,
        ...(scopeHint ? { catalogHint: { key: 'sha256:' + 'a'.repeat(64), scope: scopeHint } } : {}),
      });
    const start = performance.now();
    for (let i = 0; i < 10; i++) {
      await activate();
      assert.ok(!(await list()).includes('browser_action'));
      await gate.deactivate();
    }
    t.diagnostic('gateWarm10TurnsMs=' + (performance.now() - start).toFixed(2) + ' RPC=' + calls);
    assert.equal(calls,2);
    // Activate with a pre-seeded scope and verify refreshToolCatalog clears epoch.scope so fresh workspace_info is fetched
    const bridge = await activate('v1-seeded', 'default', { ...solo, browser_enabled: false });
    assert.ok(!(await list()).includes('browser_action'));
    const signal = await fs.readFile(gate.catalogSignalFile,'utf8');
    await bridge.call('browser_open',{url:'https://example.org',idempotency_key:'open'});
    assert.notEqual(await fs.readFile(gate.catalogSignalFile,'utf8'),signal);
    const refreshedTools = await list();
    assert.ok(refreshedTools.includes('browser_action'));
    assert.ok(refreshedTools.includes('browser_snapshot'));
    await gate.deactivate();
    await activate('v2');
    assert.ok((await list()).includes('browser_action'));
    await gate.deactivate();
    await activate('v2','plan');
    assert.ok(!(await list()).includes('browser_action'));
  } finally {
    await gate.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
