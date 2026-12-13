import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { windowsSysHelperPath } from '../packages/platform/src/windows-syshelper.ts';
import { computeHostFingerprintSha256 } from '../packages/coordinator/src/client-instance.ts';

test('Windows startup keeps the registry fingerprint and uses reg only as a fallback', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const guid = 'ABCDEF01-1122-3344-5566-123456ABCDEF';
  const expected = computeHostFingerprintSha256({hostFingerprint: () => 'win32:machine-guid:' + guid.toLowerCase()});
  const calls: string[] = [];
  let output: string | undefined;
  const previous = process.env.CROSSNODE_DISABLE_SYSHELPER;
  const mock = t.mock.method(childProcess, 'execFileSync', (command: string, args: string[]) => {
    calls.push(command);
    if (command === 'reg') return 'MachineGuid    REG_SZ    ' + guid;
    assert.equal(command, windowsSysHelperPath);
    assert.deepEqual(args, ['boot-info']);
    if (output === undefined) throw new Error('timeout');
    return output;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.CROSSNODE_DISABLE_SYSHELPER;
    else process.env.CROSSNODE_DISABLE_SYSHELPER = previous;
  });
  let sample = 0;
  const verify = async (native: string | undefined, expectedCalls: string[]) => {
    calls.length = 0;
    output = native;
    const modulePath = '../packages/coordinator/src/client-instance.ts?case=' + sample++;
    const instance = await import(modulePath);
    assert.equal(instance.computeHostFingerprintSha256(), expected);
    assert.equal(instance.computeHostFingerprintSha256(), expected);
    assert.deepEqual(calls, expectedCalls, 'cache the resolved value for this process');
  };
  process.env.CROSSNODE_DISABLE_SYSHELPER = '0';
  const valid = JSON.stringify({machine: '  ' + guid + '  '});
  await verify(valid, [windowsSysHelperPath]);
  for (const invalid of [undefined, '{', '{}', '{"machine":45}', '{"machine":"bad data"}']) {
    await verify(invalid, [windowsSysHelperPath, 'reg']);
  }
  process.env.CROSSNODE_DISABLE_SYSHELPER = '1';
  await verify(valid, ['reg']);
});
