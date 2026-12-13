import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  runDsh,
  prepareDshProfile,
  normalizeDshEvent,
  releaseDshLease,
} from '../packages/agent-host/src/dsh.ts';
import { testPng, testPngFrame } from './fixtures/png.ts';

async function fixture(t: { after: (callback: () => Promise<void>) => void }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-dsh-'));
  t.after(async () => {
    assert.equal(await fs.realpath(root), path.resolve(root));
    assert.equal(path.dirname(root), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('crossnode-dsh-'));
    await fs.rm(root, { recursive: true });
  });
  const mcpConfig = path.join(root, 'mcp.json');
  await fs.writeFile(
    mcpConfig,
    JSON.stringify({
      mcpServers: {
        crossnode: {
          command: process.execPath,
          args: ['fixture-bridge.mjs'],
          env: { CROSSNODE_BRIDGE_CONFIG: path.join(root, 'bridge.json') },
        },
      },
    }),
  );
  return {
    cwd: root,
    mcpConfig,
    dsh: {
      home: path.join(root, 'dsh'),
      profile: 'crossnode',
      provider: 'deepseek-official',
      patches: [],
    },
  };
}

test('DSH controlled profile refuses existing personal homes and external patches', async (t) => {
  const options = await fixture(t);
  await fs.mkdir(options.dsh.home);
  await fs.writeFile(path.join(options.dsh.home, 'personal.json'), 'preserve');
  await assert.rejects(prepareDshProfile(options), { code: 'SCOPE_DENIED' });
  assert.equal(await fs.readFile(path.join(options.dsh.home, 'personal.json'), 'utf8'), 'preserve');
  await assert.rejects(
    prepareDshProfile({ ...options, dsh: { ...options.dsh, patches: ['extra.yml'] } }),
    { code: 'INVALID_CONFIG' },
  );
});

test('DSH retains the resident gate wait flag and rejects unrelated environment injection', async t=>{
  const options=await fixture(t);
  const mcp=JSON.parse(await fs.readFile(options.mcpConfig,'utf8'));
  mcp.mcpServers.crossnode.env.CROSSNODE_GATE_WAIT='1';
  await fs.writeFile(options.mcpConfig,JSON.stringify(mcp));
  const profile=await prepareDshProfile(options);
  try {
    const rows=JSON.parse(await fs.readFile(path.join(profile.home,'profiles',profile.profile,'cordis.patch.yml'),'utf8'))[0].insert;
    assert.equal(rows.find((row:{id:string})=>row.id==='crossnode-mcp').config.env.CROSSNODE_GATE_WAIT,'1');
  } finally {await profile.release();}
  for(const extra of [{CROSSNODE_GATE_WAIT:'0'},{CROSSNODE_GATE_WAIT:1},{CROSSNODE_GATE_WAIT:'1',NODE_OPTIONS:'--import=untrusted.mjs'}]) {
    mcp.mcpServers.crossnode.env={CROSSNODE_BRIDGE_CONFIG:path.join(options.cwd,'bridge.json'),...extra};
    await fs.writeFile(options.mcpConfig,JSON.stringify(mcp));
    await assert.rejects(prepareDshProfile(options),{code:'INVALID_CONFIG'});
  }
});

test('DSH controlled home excludes native tools and rejects concurrent runs and injected home patches', async (t) => {
  const options = await fixture(t);
  const profile = await prepareDshProfile(options);
  const rows = JSON.parse(
    await fs.readFile(
      path.join(profile.home, 'profiles', profile.profile, 'cordis.patch.yml'),
      'utf8',
    ),
  )[0].insert;
  assert.equal(rows.filter((row: { id: string }) => row.id === 'crossnode-mcp').length, 1);
  assert.ok(
    !rows.some((row: { name: string }) =>
      /terminal|tool-fs|tool-bash|tool-pwsh|subagent|tool-cordis/.test(row.name),
    ),
  );
  await assert.rejects(prepareDshProfile(options), { code: 'BUSY' });
  await profile.release();
  await fs.writeFile(path.join(profile.home, 'cordis.patch.yml'), '[]');
  await assert.rejects(prepareDshProfile(options), { code: 'SCOPE_DENIED' });
});

test(
  'DSH SDK fixture requires a durable prompt receipt and terminal event and supports exact resume',
  { timeout: 15000 },
  async (t) => {
    const options = await fixture(t);
    const events: Record<string, any>[] = [];
    const common = {
      ...options,
      executable: process.execPath,
      executableArgs: [path.resolve('tests/fixtures/fake-dsh.mjs')],
      prompt: 'Protocol fixture only',
      model: 'fixture-model',
      reasoningEffort: 'high',
      signal: AbortSignal.timeout(10000),
      emit: (event: Record<string, any>) => events.push(event),
      stderr: () => {},
    };
    const result = await runDsh({
      ...common,
      environment: { ...process.env, CROSSNODE_DSH_FIXTURE: 'success' },
    });
    assert.equal(result.status, 'completed');
    assert.ok(result.sessionId);
    assert.ok(events.some((event) => normalizeDshEvent(event).kind === 'turn.finished'));
    const resumed = await runDsh({
      ...common,
      resume: result.sessionId!,
      environment: { ...process.env, CROSSNODE_DSH_FIXTURE: 'resume' },
    });
    assert.equal(resumed.sessionId, result.sessionId);
    await assert.rejects(
      runDsh({ ...common, environment: { ...process.env, CROSSNODE_DSH_FIXTURE: 'no-receipt' } }),
      /durable prompt/,
    );
    const failed = await runDsh({
      ...common,
      environment: { ...process.env, CROSSNODE_DSH_FIXTURE: 'failed' },
    });
    assert.equal(failed.status, 'failed');
  },
);

test(
  'DSH quota failures expose a safe cause while preserving the native context for the next message',
  { timeout: 15000 },
  async (t) => {
    const options = await fixture(t);
    const events: Record<string, any>[] = [];
    const common = {
      ...options,
      executable: process.execPath,
      executableArgs: [path.resolve('tests/fixtures/fake-dsh.mjs')],
      prompt: 'Synthetic quota failure only',
      model: 'fixture-model', reasoningEffort: 'high',
      signal: AbortSignal.timeout(10000),
      emit: (event: Record<string, any>) => events.push(event), stderr: () => {},
    };
    const failed = await runDsh({...common,environment:{...process.env,CROSSNODE_DSH_FIXTURE:'rate-limit'}});
    assert.equal(failed.status, 'failed');
    assert.ok(failed.sessionId);
    const terminal = events.find(event => event.method === 'crossnode/turnFinished');
    assert.equal(terminal?.params.error.code, 'RATE_LIMIT');
    const normalized = normalizeDshEvent(terminal!);
    assert.equal(normalized.kind, 'turn.finished');
    assert.ok('error' in normalized);
    assert.equal(normalized.error?.code, 'RATE_LIMIT');
    assert.equal(JSON.stringify(terminal).includes('SECRET'), false);
    assert.equal(JSON.stringify(events).includes('SECRET_PROVIDER_BODY'), false);
    assert.equal(JSON.stringify(normalized).includes('https://'), false);
    const continued = await runDsh({...common,resume:failed.sessionId!,
      environment:{...process.env,CROSSNODE_DSH_FIXTURE:'resume'}});
    assert.equal(continued.status, 'completed');
    assert.equal(continued.sessionId, failed.sessionId);
    const untrusted = normalizeDshEvent({method:'crossnode/turnFinished',params:{status:'failed',
      error:{code:'UNKNOWN_PRIVATE_CODE',message:'SECRET_RAW_ERROR_BODY'}}});
    assert.ok('error' in untrusted);
    assert.equal(untrusted.error?.code, 'NATIVE_PROVIDER_FAILED');
    assert.equal(JSON.stringify(untrusted).includes('SECRET'), false);
  },
);

test(
  'DSH session input uses native SDK PNG blocks and strips echoed binary data from events',
  { timeout: 10000 },
  async (t) => {
    const options = await fixture(t);
    const {
      offset_ms: _offset,
      actual_offset_ms: _actual,
      ...image
    } = testPngFrame(testPng(1024 * 1024));
    const events: Record<string, any>[] = [];
    const result = await runDsh({
      ...options,
      executable: process.execPath,
      executableArgs: [path.resolve('tests/fixtures/fake-dsh.mjs')],
      prompt: 'Inspect this PNG',
      images: [image, image, image],
      model: 'fixture-model',
      reasoningEffort: 'high',
      environment: { ...process.env, CROSSNODE_DSH_FIXTURE: 'image' },
      signal: AbortSignal.timeout(5000),
      emit: (event) => events.push(event),
      stderr: () => {},
    });
    assert.equal(result.status, 'completed');
    assert.equal(JSON.stringify(events).includes(image.image_base64), false);
    assert.ok(events.some((event) => event.params?.event?.type === 'user/message'));
  },
);

test('DSH supervisor lease cleanup removes only its exact owned token after process termination', async (t) => {
  const options = await fixture(t);
  const profile = await prepareDshProfile({ ...options, leaseId: 'original-owned-lease' });
  const lock = path.join(options.dsh.home, '.crossnode-running');
  assert.equal(await releaseDshLease(options.dsh.home, 'another-lease'), false);
  assert.equal(JSON.parse(await fs.readFile(lock, 'utf8')).lease, 'original-owned-lease');
  assert.equal(await releaseDshLease(options.dsh.home, 'original-owned-lease'), true);
  const next = await prepareDshProfile({ ...options, leaseId: 'next-live-lease' });
  await profile.release();
  assert.equal(JSON.parse(await fs.readFile(lock, 'utf8')).lease, 'next-live-lease');
  assert.equal(await releaseDshLease(options.dsh.home, 'original-owned-lease'), false);
  await next.release();
  assert.equal(await releaseDshLease(options.dsh.home, 'next-live-lease'), false);
});

test(
  'DSH denies an unsafe runtime tool set before prompting and terminates the owned process on cancellation',
  { timeout: 10000 },
  async (t) => {
    const options = await fixture(t);
    const common = {
      ...options,
      executable: process.execPath,
      executableArgs: [path.resolve('tests/fixtures/fake-dsh.mjs')],
      prompt: 'Protocol fixture only',
      model: 'fixture-model',
      reasoningEffort: 'high',
      emit: () => {},
      stderr: () => {},
    };
    await assert.rejects(
      runDsh({
        ...common,
        environment: { ...process.env, CROSSNODE_DSH_FIXTURE: 'unsafe-tools' },
        signal: AbortSignal.timeout(4000),
      }),
      { code: 'SCOPE_DENIED' },
    );
    await assert.rejects(
      runDsh({
        ...common,
        environment: { ...process.env, CROSSNODE_DSH_FIXTURE: 'hang' },
        signal: AbortSignal.timeout(500),
      }),
      /cancelled/,
    );
    await assert.rejects(fs.access(path.join(options.dsh.home, '.crossnode-running')), {
      code: 'ENOENT',
    });
  },
);
