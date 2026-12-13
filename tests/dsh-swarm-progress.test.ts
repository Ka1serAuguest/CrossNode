import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { dshGuardSource, normalizeDshEvent } from '../packages/agent-host/src/dsh.ts';
import { evaluateSwarmWatchdogTick, type SwarmWatchdogTickInput } from '../packages/swarm/src/watchdog.ts';
import { sanitizeSwarmMemberError } from '../packages/swarm/src/member-error.ts';

function warning(elapsed: number, running = 0) {
  const tick = evaluateSwarmWatchdogTick({
    swarm: { id: 'test', status: 'active', overview: { workstreams: [] } },
    members: [{
      member: { name: 'worker', member_state: 'working', runtime_state: 'active', active_session_id: 's' },
      running_commands_count: running, last_activity_ms: 1000,
    }],
    watchdog_state: null, last_board_activity_ms: 1000, now_ms: 1000 + elapsed,
  } as unknown as SwarmWatchdogTickInput);
  return tick.actions.find(a => a.kind === 'report_silent_hang')?.severity;
}

test('DSH initial and reused stream activity comes only from non-empty deltas and stops with the stream', () => {
  let now = 0;
  let last = 0;
  let count = 0;
  let listener!: (input: unknown) => void;
  const context = {
    performance: { now: () => now },
    setImmediate() {},
    process: { stdout: { write(raw: string) {
      assert.ok(!raw.includes('PRIVATE'));
      const event = JSON.parse(raw);
      assert.notEqual(event.params?.frame?.type, 'chunk', 'empty or private chunks must not be forwarded');
      if (event.method !== 'crossnode/activity') return;
      assert.deepEqual(Object.keys(event.params).sort(), ['phase','sessionId']);
      last = now;
      count++;
    } } },
    ctx: {
      get: () => ({ guard() {}, schemas() {} }),
      provide() {},
      on(name: string, fn: typeof listener) { if (name === 'agent/assistant-stream') listener = fn; },
    },
  };
  vm.runInNewContext(dshGuardSource.replaceAll('export ', '') + '\napply(ctx)', context);
  for (const attemptId of ['s:1','s:2']) {
    const send = (type: string, chunk?: unknown) =>
      listener({ agent: { session: { id: 's' } }, frame: { attemptId, type, chunk } });
    send('start');
    const before = count;
    for (let second = 1; second <= 420; second++) {
      now += 1000;
      send('chunk', second <= 120
        ? { type: 'reasoning-delta', text: 'PRIVATE' }
        : { type: 'tool-call-delta', argumentsDelta: 'PRIVATE' });
      if (second % 15 === 0) assert.equal(warning(now - last), undefined);
    }
    assert.ok(count - before >= 27 && count - before <= 30);
    const settled = last;
    for (let i = 0; i < 24; i++) {
      now += 15000;
      send('chunk', { type: 'tool-call-delta', argumentsDelta: '' });
      send('chunk', { type: 'reasoning-delta', text: '' });
      send('chunk', { type: 'text-delta', text: '' });
    }
    assert.equal(last, settled);
    assert.equal(warning(179999), undefined);
    assert.equal(warning(180000), 'soft');
    assert.equal(warning(360000), 'hard');
    send('end');
  }
  assert.equal(warning(360000, 1), undefined);
  assert.equal(warning(720000, 1), 'soft');
  assert.equal(warning(1440000, 1), 'hard');
});

test('only safe DSH terminal subcodes survive normalization and member projection', () => {
  const normalize = (error: unknown) => {
    const event = normalizeDshEvent({
    method: 'crossnode/turnFinished', params: { status: 'failed', error },
    });
    assert.ok('error' in event);
    return event.error;
  };
  for (const code of ['TRANSPORT', 'MALFORMED_RESPONSE', 'PRIVATE']) {
    const error = normalize(normalize({ code, message: 'PRIVATE' }));
    const summary = sanitizeSwarmMemberError(error);
    assert.equal(summary?.code, 'NATIVE_PROVIDER_FAILED');
    assert.equal(summary?.subcode, code === 'PRIVATE' ? undefined : code);
    assert.ok(!JSON.stringify(summary).includes('PRIVATE'));
  }
  assert.equal(normalize({ code: 'RATE_LIMIT' })?.code, 'RATE_LIMIT');
});
