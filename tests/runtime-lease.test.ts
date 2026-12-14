import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { acquireRuntimeLease, releaseRuntimeLease, type RuntimeBootIdentity } from '../packages/agent-host/src/runtime-lease.ts';

test('Windows retries failed boot probes, falls back for broken helpers and caches success',
  { skip: process.platform !== 'win32' }, async () => {
    const helper = `
      export const hasWindowsSysHelper = () => true;
      let attempts = 0;
      export async function sysHelperBootInfo() {
        if (++attempts === 2) return { boot: 'invalid' };
        throw Error('cold start');
      }`;
    const shell = `
      let calls = 0;
      export function execFile(command, args, options, callback) {
        calls++;
        if (calls === 1 || calls > 3) return callback(Error('unavailable'));
        callback(null, { stdout: JSON.stringify({
          machine: '0123456789abcdef', boot: '2025-01-0' + calls + 'T00:00:00Z'
        }) });
      }`;
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        const mock = specifier.endsWith('/windows-syshelper.ts') ? helper : specifier === 'node:child_process' ? shell : null;
        return mock ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mock) } : next(specifier, context);
      },
    });
    try {
      const load = (id: number) => import('../packages/agent-host/src/runtime-lease.ts?probe=' + id);
      const first = await load(1);
      assert.deepEqual(await Promise.all([first.runtimeBootIdentity(), first.runtimeBootIdentity()]), [null, null]);
      const boot = await first.runtimeBootIdentity();
      assert.equal(boot?.id, '2025-01-02T00:00:00Z');
      assert.equal(await first.runtimeBootIdentity(), boot);
      assert.equal((await (await load(2)).runtimeBootIdentity())?.id, '2025-01-03T00:00:00Z');
    } finally {
      hooks.deregister();
    }
  });

const marker = 'crossnode-dsh-controlled-home-v1\n';
const boot = (id: string, started = Date.now() - 600_000): RuntimeBootIdentity =>
  ({ source: 'linux', machine_id: '0123456789abcdef0123456789abcdef', id, started_at: new Date(started).toISOString() });

async function fixture(t: TestContext) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-runtime-lease-'));
  t.after(async () => {
    const real = await fs.realpath(home);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('crossnode-runtime-lease-'));
    await fs.rm(real, { recursive: true });
  });
  await fs.writeFile(path.join(home, '.crossnode-home'), marker);
  const lock = path.join(home, '.crossnode-running');
  const acquire = (leaseId: string, current: RuntimeBootIdentity | null = boot('current')) =>
    acquireRuntimeLease({ home, marker, leaseId, bootIdentity: async () => current, localFileSystem: async () => true });
  const release = (leaseId: string) => releaseRuntimeLease({ home, marker, leaseId });
  const record = (lease: string, previous: RuntimeBootIdentity | null) =>
    fs.writeFile(lock, JSON.stringify({ version: 1, lease, boot: previous }));
  return { home, lock, acquire, release, record };
}

test('owned runtime leases retain same-boot exclusion and exact-owner release', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.acquire('first'), { recovered: false });
  const first = JSON.parse(await fs.readFile(f.lock, 'utf8'));
  assert.equal(first.version, 1);
  assert.equal(first.lease, 'first');
  assert.equal(first.boot.id, 'current');
  await assert.rejects(f.acquire('competitor'), { code: 'BUSY', reason: 'lease_in_use' });
  assert.equal(await f.release('competitor'), false);
  assert.equal(await f.release('first'), true);
  assert.equal(await f.release('first'), false);
  await f.acquire('second');
  assert.equal(await f.release('first'), false, 'an earlier owner cannot release the next runtime');
  assert.equal(JSON.parse(await fs.readFile(f.lock, 'utf8')).lease, 'second');
  assert.equal(await f.release('second'), true);
});

test('verified previous-boot lease is recovered while preserving other owned-home files', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.home, 'session-history.jsonl'), 'historical session');
  await f.record('old', boot('previous', Date.now() - 3_600_000));
  assert.deepEqual(await f.acquire('new'), { recovered: true });
  assert.equal(JSON.parse(await fs.readFile(f.lock, 'utf8')).lease, 'new');
  assert.equal(await fs.readFile(path.join(f.home, 'session-history.jsonl'), 'utf8'), 'historical session');
  assert.equal((await fs.readdir(f.home)).filter(name => name.includes('.recovery-')).length, 0);
  assert.equal(await f.release('old'), false);
  assert.equal(await f.release('new'), true);
});

test('legacy locks clearly predating a trusted boot can be recovered and exact legacy releases remain compatible', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.lock, 'legacy-owner');
  // Inject a later boot as the fixture's trusted OS observation. This makes every
  // file timestamp a previous-boot timestamp without altering the machine clock.
  const laterBoot = boot('after-fixture-files', Date.now() + 180_000);
  assert.deepEqual(await f.acquire('new-owner', laterBoot), { recovered: true });
  assert.equal(JSON.parse(await fs.readFile(f.lock, 'utf8')).lease, 'new-owner');
  assert.equal(await f.release('new-owner'), true);
  await fs.writeFile(f.lock, 'legacy-owner');
  assert.equal(await f.release('different-owner'), false);
  assert.equal(await f.release('legacy-owner'), true);
});

test('fresh legacy locks and ambiguous boot evidence remain blocked', async t => {
  const f = await fixture(t);
  for (const [text, current] of [
    ['legacy-owner', boot('current')],
    [JSON.stringify({ version: 1, lease: 'old', boot: null }), boot('current')],
    [JSON.stringify({ version: 1, lease: 'old', boot: boot('previous', Date.now() - 3_600_000) }), null],
    [JSON.stringify({ version: 1, lease: 'old', boot: boot('previous', Date.now() - 590_000) }), boot('current')],
    [JSON.stringify({ version: 1, lease: 'old', boot: { ...boot('previous'), source: 'windows' } }), boot('current')],
    [JSON.stringify({ version: 1, lease: 'old', boot: { ...boot('previous', Date.now() - 3_600_000), machine_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } }), boot('current')],
    [JSON.stringify({ version: 1, lease: 'old', boot: { ...boot('previous', Date.now() - 3_600_000), machine_id: undefined } }), boot('current')],
    ['{"version":1,"lease":"partial"', boot('current')],
    ['x'.repeat(3000), boot('current')],
  ] as const) {
    await fs.writeFile(f.lock, text);
    await assert.rejects(f.acquire('candidate', current), { code: 'BUSY', reason: 'owner_unverified' });
    assert.equal(await fs.readFile(f.lock, 'utf8'), text);
  }
});

test('missing boot evidence permits a fresh lease but never reclaims an existing one', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.acquire('fresh', null), { recovered: false });
  assert.equal(JSON.parse(await fs.readFile(f.lock, 'utf8')).boot, null);
  await assert.rejects(f.acquire('next', null), { code: 'BUSY' });
  assert.equal(await f.release('fresh'), true);
});

test('remote and unknown filesystem evidence blocks even otherwise recoverable previous-boot locks', async t => {
  const f = await fixture(t);
  for (const text of ['legacy-owner', JSON.stringify({ version: 1, lease: 'old', boot: boot('previous', Date.now() - 3_600_000) })]) {
    await fs.writeFile(f.lock, text);
    await assert.rejects(acquireRuntimeLease({ home: f.home, marker, leaseId: 'new',
      bootIdentity: async () => boot('current', Date.now() + 180_000), localFileSystem: async () => false }),
    { code: 'BUSY', reason: 'owner_unverified' });
    assert.equal(await fs.readFile(f.lock, 'utf8'), text);
  }
});

test('concurrent reboot recovery has one winner and does not remove its successor lease', async t => {
  const f = await fixture(t);
  await f.record('old', boot('previous', Date.now() - 3_600_000));
  const attempts = await Promise.allSettled(Array.from({ length: 12 }, (_, index) => f.acquire('owner-' + index)));
  const winners = attempts.flatMap((result, index) => result.status === 'fulfilled' ? [index] : []);
  assert.equal(winners.length, 1);
  assert.deepEqual(attempts[winners[0]], { status: 'fulfilled', value: { recovered: true } });
  for (const result of attempts) if (result.status === 'rejected') assert.equal(result.reason.code, 'BUSY');
  assert.equal(JSON.parse(await fs.readFile(f.lock, 'utf8')).lease, 'owner-' + winners[0]);
  assert.equal(await f.release('old'), false);
  assert.equal(await f.release('owner-' + winners[0]), true);
});

test('a mismatched owned-home marker never authorizes lease recovery or release', async t => {
  const f = await fixture(t);
  await f.record('old', boot('previous', Date.now() - 3_600_000));
  const text = await fs.readFile(f.lock, 'utf8');
  await fs.writeFile(path.join(f.home, '.crossnode-home'), 'not owned');
  await assert.rejects(f.acquire('new'), /marker does not match/);
  assert.equal(await f.release('old'), false);
  assert.equal(await fs.readFile(f.lock, 'utf8'), text);
});

test('hardlinked lease files are not reclaimed or released through an owned-home alias', async t => {
  const f = await fixture(t);
  const outside = path.join(f.home, 'unrelated-lock');
  const text = JSON.stringify({ version: 1, lease: 'old', boot: boot('previous', Date.now() - 3_600_000) });
  await fs.writeFile(outside, text);
  await fs.link(outside, f.lock);
  await assert.rejects(f.acquire('candidate'), { code: 'BUSY' });
  assert.equal(await f.release('old'), false);
  assert.equal(await fs.readFile(outside, 'utf8'), text);
  assert.equal(await fs.readFile(f.lock, 'utf8'), text);
});

test('symlink lease files are never recovered or released', async t => {
  const f = await fixture(t);
  const outside = path.join(f.home, 'unrelated-file');
  await fs.writeFile(outside, 'preserve');
  try { await fs.symlink(outside, f.lock, 'file'); }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      t.skip('Creating file symlinks requires a Windows privilege unavailable to this test process.'); return;
    }
    throw error;
  }
  await assert.rejects(f.acquire('candidate'), { code: 'BUSY' });
  assert.equal(await f.release('preserve'), false);
  assert.equal((await fs.lstat(f.lock)).isSymbolicLink(), true);
  assert.equal(await fs.readFile(outside, 'utf8'), 'preserve');
});
