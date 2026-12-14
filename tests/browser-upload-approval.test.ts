import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { Backend } from '../packages/coordinator/src/backend.ts';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { createFixture } from '../scripts/fixture.ts';
import { Host } from '../packages/p0-host/src/host.ts';
import { tokenHash } from '../packages/p0-host/src/hash.ts';
import { BridgeClient } from '../packages/mcp-bridge/src/client.ts';
import { resolveUploadPaths } from '../packages/coordinator/src/browser-actions.ts';
import type { BrowserUploadPreview } from '../packages/p0-host/src/store.ts';

type Receipt = { data: { id: string; status: string; result: {
  approval_reason?: string; browser_upload?: BrowserUploadPreview;
} } };

async function setup(t: TestContext) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'upload-test-'));
  const f = await createFixture(path.join(root, 'project'));
  const grant = f.config.grants[0];
  grant.permission_mode = 'ask';
  const worker = randomUUID();
  f.config.grants.push({ ...grant, id: 'worker', session_id: 'worker-session', token_hash: tokenHash(worker),
    swarm: { role: 'worker', swarm_id: 'group', member_id: 'member', member_name: 'worker', depth: 1, unattended: true } });
  const host = await Host.open(f.config);
  t.after(async () => {
    await host.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const site = { url: 'https://example.org/form', origin: 'https://example.org', navigation_mode: 'public_web' };
  host.browserTargetInfo = () => site;
  host.browserUploadScopeKey = () => 'conversation';
  const executed: string[][] = [];
  host.scopedResourceTool = async (_grant, _tool, args, before, options) => {
    before?.();
    const paths = await resolveUploadPaths({ files: host.files, ...options }, args.paths as string[]);
    executed.push(paths);
    return { uploaded: paths.length };
  };
  const file = async (folder: string, name = 'sample.txt') => {
    const parent = path.resolve(root, folder);
    await fs.mkdir(parent, { recursive: true });
    const target = path.join(parent, name);
    await fs.writeFile(target, 'test');
    return fs.realpath(target);
  };
  const args = (paths: string[]) => ({ browser_id: 'tab', action: 'upload', paths, idempotency_key: randomUUID() });
  const upload = async (paths: string[], token = f.token) => (await host.invoke(token,
    { protocol_version: '0.1', tool: 'browser_action', arguments: args(paths) }) as Receipt).data;
  return { ...f, host, site, worker, executed, file, args, upload };
}

test('one-shot review binds canonical files and origin, deduplicates the preview and never continues on retry', async t => {
  const f = await setup(t);
  const file = await f.file('external');
  const request = { protocol_version: '0.1', tool: 'browser_action', arguments: f.args([file, file]) };
  const op = (await f.host.invoke(f.token, request) as Receipt).data;
  assert.equal(op.status, 'awaiting_approval');
  assert.equal(op.result.approval_reason, 'browser_upload');
  assert.equal(op.result.browser_upload?.target_origin, f.site.origin);
  assert.deepEqual(op.result.browser_upload?.files, [
    { path: file, name: 'sample.txt', bytes: 4, mime_type: 'text/plain', external: true },
  ]);
  assert.deepEqual(f.host.store.pendingApprovals()[0].browser_upload, op.result.browser_upload);
  assert.equal((await f.host.invoke(f.token, request) as Receipt).data.status, 'awaiting_approval');
  assert.equal(f.executed.length, 0);
  await f.host.decideApproval(op.id, true, 'once', { upload_grant_scope: 'once' });
  assert.deepEqual(f.executed, [[file, file]]);
  const next = await f.upload([file]);
  assert.equal(next.status, 'awaiting_approval');
  f.site.origin = 'https://other.example';
  await f.host.decideApproval(next.id, true, 'changed', { upload_grant_scope: 'session_origin' });
  assert.equal(f.executed.length, 1);
  assert.deepEqual(f.host.listBrowserUploadSessionGrants(), []);
});

test('session grant covers workspace, nested files and Swarm, isolates sibling folders, other conversations and origins, and revokes', async t => {
  const f = await setup(t);
  const file = await f.file('one');
  const sibling = await f.file('one-more');
  const local = await f.file(f.host.files.root);
  const op = await f.upload([file]);
  await f.host.decideApproval(op.id, true, 'session', { upload_grant_scope: 'session_origin' });
  assert.deepEqual(f.executed, [[file]]);
  assert.equal((await f.upload([await f.file('one', 'second.txt')])).status, 'succeeded');
  assert.equal((await f.upload([await f.file('one/nested')], f.worker)).status, 'succeeded');
  assert.equal((await f.upload([local])).status, 'succeeded');
  assert.equal((await f.upload([file, sibling])).status, 'awaiting_approval');
  const origin = f.site.origin;
  f.site.origin = 'https://other.example';
  assert.equal((await f.upload([file])).status, 'awaiting_approval');
  f.site.origin = origin;
  f.host.browserUploadScopeKey = () => 'another';
  assert.equal((await f.upload([file])).status, 'awaiting_approval');
  f.host.browserUploadScopeKey = () => 'conversation';
  assert.deepEqual(f.host.clearBrowserUploadSessionGrants('conversation', origin), { cleared: 1 });
  assert.equal((await f.upload([file])).status, 'awaiting_approval');
  assert.equal((await f.upload([local])).status, 'awaiting_approval');
  f.site.origin = 'http://localhost';
  assert.equal((await f.upload([local])).status, 'succeeded');
  assert.equal((await f.upload([])).status, 'succeeded');
});

test('unsafe paths, read denial and workspace jail never enqueue an approval, even in a batch', async t => {
  const f = await setup(t);
  const ok = await f.file('outside');
  const link = path.join(path.dirname(ok), 'link.txt');
  await fs.symlink(ok, link);
  const deny = { code: 'SCOPE_DENIED' };
  for (const file of [link, await f.file(f.host.config.state_dir), await f.file('outside', '.env'),
    await f.file('outside', 'key.pem'), await f.file(f.host.files.root, 'id_rsa')]) {
    await assert.rejects(f.host.invoke(f.token, { protocol_version: '0.1', tool: 'browser_batch',
      arguments: { browser_id: 'tab', idempotency_key: randomUUID(), steps: [
        { action: 'upload', paths: [ok] }, { action: 'drop_files', paths: [file] },
      ] } }), deny);
  }
  f.host.config.grants[0].workspace_jailed = true;
  await assert.rejects(f.upload([ok]), deny);
  f.host.config.grants[0].workspace_jailed = false;
  f.host.config.grants[0].modes = ['execute'];
  await assert.rejects(f.upload([ok]), deny);
  assert.deepEqual(f.host.store.pendingApprovals(), []);
});

test('MCP waits via operations_get with exactly one upload request', async t => {
  const f = await setup(t);
  const bridge = new BridgeClient({ endpoint: await f.host.listen(), token_file: f.tokenFile });
  const calls = t.mock.method(f.host, 'invoke');
  const pending = bridge.call('browser_action', f.args([await f.file('outside')])) as Promise<Receipt>;
  for (let i = 0; i < 100 && !calls.mock.calls.some(call => (call.arguments[1] as { tool: string }).tool === 'operations_get'); i++)
    await new Promise(resolve => setTimeout(resolve, 30));
  await f.host.decideApproval(f.host.store.pendingApprovals()[0].operation_id, true, 'once');
  assert.equal((await pending).data.status, 'succeeded');
  const tools = calls.mock.calls.map(call => (call.arguments[1] as { tool: string }).tool);
  assert.equal(tools.filter(tool => tool === 'browser_action').length, 1);
  assert.ok(tools.includes('operations_get'));
});

test('upload card shows the site, size, external badge and scope decisions', async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import {renderToStaticMarkup} from 'react-dom/server';
      import {BrowserUploadApprovalCard} from './packages/workbench/src/ui-external-approvals.tsx';
      export const html = renderToStaticMarkup(<BrowserUploadApprovalCard projectId="project" record={{
        operation_id:'op', browser_upload: { target_origin:'https://example.org', target_url:'https://example.org/form',
          upload_mode:'drop', files:[{name:'report.pdf',path:'docs/report.pdf',bytes:430080,mime_type:'application/pdf',external:true}] }
      }} onChanged={()=>{}}/>);
    ` }, platform: 'node', format: 'cjs', jsx: 'automatic', bundle: true, packages: 'external',
    loader: { '.css': 'empty', '.jpg': 'empty', '.webp': 'empty', '.mp4': 'empty', '.svg': 'empty', '.png': 'empty' }, write: false,
  });
  const mod = { exports: { html: '' } };
  runInNewContext(bundle.outputFiles[0].text, { module: mod, require: createRequire(import.meta.url), URL, TextEncoder, TextDecoder, Intl });
  const html = mod.exports.html;
  for (const pattern of [/example.org/, /docs/, /report.pdf/, /420 KB/, /PDF/, /项目外|External/,
    /仅允许本次|Allow once/, /本次对话允许此站点|Allow site for this conversation/, /拒绝|Deny/]) assert.match(html, pattern);
  assert.equal(html.match(/<button/g)?.length, 3);
});

test('Owner RPCs revalidate the original preview, approve a session, list, filter and clear it', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'upload-rpc-'));
  const fixture = await createFixture(path.join(dir, 'project'));
  const host = await Host.open(fixture.config);
  await host.listen();
  const backend = new Backend(host, { connectionServiceDirectory: path.join(dir, 'service') });
  t.after(async () => {
    await backend.close();
    await host.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const origin = 'https://example.org';
  host.browserTargetInfo = () => ({ url: origin, origin, navigation_mode: 'public_web' });
  host.scopedResourceTool = async () => ({ uploaded: true });
  const file = path.join(dir, 'sample.txt');
  await fs.writeFile(file, 'data');
  const op = (await host.invoke(fixture.token, { protocol_version: '0.1', tool: 'browser_action',
    arguments: { browser_id: 'tab', action: 'upload', paths: [file], idempotency_key: randomUUID() } }) as Receipt).data;
  const rpc = async (method: string, args: Record<string, unknown> = {}) => {
    const response = await backend.invoke({ api_version: '1', request_id: randomUUID(), method,
      params: { project_id: fixture.config.workspace.id, ...args } });
    return (response as { data: unknown }).data;
  };
  const pending = await rpc('approvals.list') as { browser_upload: BrowserUploadPreview }[];
  assert.deepEqual(pending[0].browser_upload, op.result.browser_upload);
  await host.revalidateApproval(op.id, host.store.localGet(op.id).request_hash);
  assert.deepEqual(host.store.approvalEnvelope(op.id)?.browser_upload, op.result.browser_upload);
  const decision = await rpc('approvals.decide', { operation_id: op.id, approved: true,
    note: 'session', upload_grant_scope: 'session_origin' }) as Receipt;
  assert.equal(decision.data.status, 'succeeded');
  const list = 'approvals.browser_upload_grants.list';
  assert.deepEqual(await rpc(list, { conversation_id: 'other' }), { grants: [] });
  const grants = host.listBrowserUploadSessionGrants();
  assert.equal(grants.length, 1);
  assert.deepEqual(await rpc(list), { grants });
  const clear = { conversation_id: grants[0].scope_key, origin, idempotency_key: randomUUID() };
  assert.deepEqual(await rpc('approvals.browser_upload_grants.clear', clear), { cleared: 1 });
  assert.deepEqual(await rpc(list), { grants: [] });
});

test('denial, unknown origins and explicit owner execution retain exact path boundaries', async t => {
  const f = await setup(t);
  const external = await f.file('outside');
  const other = await f.file('outside', 'other.txt');
  await assert.rejects(resolveUploadPaths({
    files: f.host.files, approvedUploadPaths: new Set([external]),
  }, [other]), { code: 'SCOPE_DENIED' });
  const denied = await f.upload([external]);
  await f.host.decideApproval(denied.id, false, 'deny', { upload_grant_scope: 'session_origin' });
  assert.equal(f.executed.length, 0);
  assert.deepEqual(f.host.listBrowserUploadSessionGrants(), []);
  f.host.browserTargetInfo = () => null;
  const op = await f.upload([external]);
  assert.equal(op.result.browser_upload?.target_origin, 'unknown');
  await f.host.decideApproval(op.id, true, 'once', { upload_grant_scope: 'session_origin' });
  assert.deepEqual(f.executed, [[external]]);
  assert.deepEqual(f.host.listBrowserUploadSessionGrants(), []);
  await f.host.invokeLocalOwner({ protocol_version: '0.1', tool: 'browser_action', arguments: f.args([other]) });
  assert.deepEqual(f.executed, [[external], [other]]);
  assert.deepEqual(f.host.store.pendingApprovals(), []);
});

test('an explicit browser_upload tool policy gates workspace uploads on public sites and rechecks queued grants', async t => {
  const f = await setup(t);
  const grant = f.host.config.grants[0];
  grant.permission_mode = 'auto';
  const local = await f.file(f.host.files.root);
  assert.equal((await f.upload([local])).status, 'succeeded');
  grant.approval_tools = ['browser_upload'];
  const op = await f.upload([local]);
  assert.equal(op.status, 'awaiting_approval');
  assert.equal(op.result.browser_upload?.files[0].external, false);
  await f.host.decideApproval(op.id, true, 'session', { upload_grant_scope: 'session_origin' });
  assert.equal((await f.upload([local])).status, 'succeeded');
  const execute = f.host.scopedResourceTool!;
  f.host.scopedResourceTool = async (...args) => {
    f.host.clearBrowserUploadSessionGrants();
    return execute(...args);
  };
  assert.equal((await f.upload([local])).status, 'failed');
  assert.equal(f.executed.length, 3);
});
