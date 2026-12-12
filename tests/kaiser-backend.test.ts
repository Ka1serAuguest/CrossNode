import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { agentToolSchemas } from '../packages/contracts/src/index.ts';
import { NextStepsStream } from '../packages/contracts/src/next-steps.ts';
import { readMinimaxQuota } from '../packages/agent-host/src/quota-minimax.ts';
import { PublicBrowserProxy, publicBrowserTarget, windowsBrowserUpstream } from '../packages/coordinator/src/browser-network.ts';

test('MiniMax bridge repairs only empty nullable hash and array placeholders', () => {
  const file = { path: 'new.md', content: 'hello', expected_hash: '' };
  const change = (expected_hash: string) => agentToolSchemas.changes_apply.parse({
    files: [{ ...file, expected_hash }], idempotency_key: 'new-file',
  });
  assert.equal(change('').files[0]!.expected_hash, null);
  assert.throws(() => change('bad'));
  const post = agentToolSchemas.swarm_post.parse({ idempotency_key: 'post', kind: 'result',
    body: 'Done', evidence_op_ids: '', artifact_ids: '', mentions: '' });
  assert.deepEqual(post.evidence_op_ids, []);
  assert.deepEqual(post.mentions, []);
});

test('MiniMax plan reads remaining counts and percentages without model calls or secret output', async () => {
  const key = randomUUID();
  const env = { MINIMAX_API_KEY: key };
  const requests: string[] = [];
  const result = await readMinimaxQuota({ env, fetch: async (url, init) => {
    requests.push(String(url));
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    if (requests.length === 1) return new Response(null, { status: 404 });
    return Response.json({ data: { model_remains: [{ model_name: 'MiniMax-M4',
      current_interval_total_count: 100, current_interval_usage_count: 25,
      current_weekly_remaining_percent: 80 }] } });
  } });
  assert.equal(requests.length, 2);
  assert.deepEqual(result.update.quota.windows.map(w => w.used_percent), [75, 20]);
  assert.equal(result.model_called, false);
  assert.ok(!JSON.stringify(result).includes(key));
  assert.equal((await readMinimaxQuota({ env, fetch: async () => { throw Error(key); } })).update.quota.status, 'unavailable');
});

test('MiniMax local OAuth honors logged-out state and reads the regional quota route', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'quota-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'auth', 'prod', 'cn', 'mcode-public');
  await mkdir(root, { recursive: true });
  const env = { MINIMAX_DATA_DIR: dir };
  let calls = 0;
  const fetch: typeof globalThis.fetch = async url => {
    calls++;
    assert.equal(new URL(String(url)).pathname, '/backend/account/token_plan/remains_percent');
    return Response.json({ model_remains: [{ model_name: 'MiniMax', current_interval_used_percent: '18%', current_interval_total_percent: '100%', current_weekly_used_percent: '32.5%' }] });
  };
  assert.equal((await readMinimaxQuota({ env, fetch })).update.quota.reason, 'auth_required');
  await writeFile(path.join(root, 'auth.json'), JSON.stringify({ schemaVersion: 1, records: { current: { accessToken: randomUUID() } } }));
  assert.deepEqual((await readMinimaxQuota({ env, fetch })).update.quota.windows.map(w => w.used_percent), [18, 32.5]);
  await writeFile(path.join(root, 'auth-state.json'), JSON.stringify({ status: 'anonymous' }));
  assert.equal((await readMinimaxQuota({ env, fetch })).update.quota.reason, 'auth_required');
  assert.equal(calls, 1);
});

const registry = 'AutoDetect REG_DWORD 0x1\nProxyEnable REG_DWORD 0x1\nProxyOverride REG_SZ <local>;*.bypass.test\nProxyServer REG_SZ ';
test('Windows static routing takes precedence over AutoDetect but respects PAC and bypass', async t => {
  const upstream = windowsBrowserUpstream(registry + 'proxy.test');
  assert.equal(upstream.source, 'windows_static');
  assert.equal(upstream.forTarget(new URL('https://site.test'))?.host, 'proxy.test');
  assert.equal(upstream.forTarget(new URL('https://x.bypass.test')), null);
  assert.equal(upstream.forTarget(new URL('https://printer')), null);
  assert.throws(() => windowsBrowserUpstream(registry + 'proxy.test\nAutoConfigURL REG_SZ https://config.test'), { code: 'BROWSER_PROXY_UNSUPPORTED' });
  const proxy = await PublicBrowserProxy.open({ upstream, resolver: async () => [{ address: '198.18.0.1', family: 4 }] });
  t.after(() => proxy.close());
  await assert.rejects(proxy.resolve('x.bypass.test'), { code: 'BROWSER_PROXY_DNS_UNSUPPORTED' });
  for (const name of ['localhost', 'x.localhost', 'x.local', 'metadata.internal', '127.0.0.1', '10.0.0.1',
    '169.254.169.254', '100.64.0.1', '[::1]', '198.19.0.1', '0x7f000001']) {
    assert.throws(() => publicBrowserTarget('https://' + name), { code: 'SCOPE_DENIED' });
  }
});

for (const scheme of ['http', 'socks5']) test(scheme + ' upstream receives public hostnames without local DNS', async t => {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address() as net.AddressInfo;
  const upstream = windowsBrowserUpstream(registry + scheme + '://' + address.address + ':' + address.port);
  let dns = 0;
  const proxy = await PublicBrowserProxy.open({ upstream, resolver: async () => { dns++; throw Error('polluted'); } });
  t.after(async () => { await proxy.close(); listener.close(); });
  const accepted = once(listener, 'connection');
  const connected = (proxy as unknown as { connectTarget(target: URL): Promise<net.Socket> }).connectTarget(new URL('https://site.test'));
  const [socket] = await accepted as [net.Socket];
  t.after(() => { socket.destroy(); });
  if (scheme === 'socks5') {
    await once(socket, 'data');
    socket.write(Buffer.from([5, 0]));
    const [request] = await once(socket, 'data');
    assert.equal(request[3], 3);
    assert.equal(request.subarray(5, 5 + request[4]).toString(), 'site.test');
    socket.write(Buffer.from([5,0,0,1,0,0,0,0,0,0]));
  } else {
    const [request] = await once(socket, 'data');
    assert.match(request.toString(), /^CONNECT site\.test:443 /);
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
  }
  (await connected).destroy();
  assert.equal(dns, 0);
});

test('split next steps never reach visible or mirrored message deltas', () => {
  const marker = '<!-- crossnode:next_steps [{"label":"Review","prompt":"Review changes"}] -->';
  for (let i = 1; i < marker.length; i++) {
    const stream = new NextStepsStream();
    const frames = ['Done' + marker.slice(0, i), marker.slice(i)].map(text =>
      stream.project('turn', 'message.delta', { text, native: { delta: text } }) as { text: string; next_steps?: unknown[] });
    assert.equal(frames.map(frame => frame.text).join(''), 'Done');
    assert.equal(frames[1]?.next_steps?.length, 1);
    assert.ok(!JSON.stringify(frames).includes('crossnode:'));
  }
});
