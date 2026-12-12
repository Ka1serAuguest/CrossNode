import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BridgeClient } from '../packages/mcp-bridge/src/client.ts';

test('BridgeClient P2 cache: reuses endpoint/token while stat matches, reacts immediately to revocation and rotation', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cn-bridge-cache-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  let acceptedToken = 'a'.repeat(40);
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    if (req.headers.authorization !== `Bearer ${acceptedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'AUTH_REQUIRED', message: 'Invalid token.' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, result: { hits } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;

  const endpointFile = path.join(dir, 'endpoint.json');
  const tokenFile = path.join(dir, 'token.txt');
  await fs.writeFile(endpointFile, JSON.stringify({ endpoint: `http://127.0.0.1:${port}/` }));
  await fs.writeFile(tokenFile, acceptedToken);

  const client = new BridgeClient({ endpoint_file: endpointFile, token_file: tokenFile });

  // 1. Repeated calls succeed using mtime+size cache.
  const first = (await client.call('workspace_info', {})) as { hits: number };
  const second = (await client.call('workspace_info', {})) as { hits: number };
  assert.equal(first.hits, 1);
  assert.equal(second.hits, 2);

  // 2. Token rotation on disk is picked up immediately on next call.
  acceptedToken = 'b'.repeat(44);
  await fs.writeFile(tokenFile, acceptedToken);
  const third = (await client.call('workspace_info', {})) as { hits: number };
  assert.equal(third.hits, 3);

  // 3. Endpoint revocation is never masked by cache.
  await fs.writeFile(endpointFile, JSON.stringify({ endpoint: `http://127.0.0.1:${port}/`, revoked: true }));
  await assert.rejects(() => client.call('workspace_info', {}), { code: 'GRANT_REVOKED' });
});
