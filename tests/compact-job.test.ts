import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import fsMutable from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  compactJobAcceptedFilename,
  compactJobInputFilename,
  compactJobOwnerFilename,
  compactJobStatusFilename,
  compactJobInputSchema,
  compactJobStatusMaxBytes,
  parseCompactJobInput,
  parseCompactJobOwner,
  parseCompactJobStatus,
  writeCompactJobRecord,
} from '../packages/agent-host/src/compact-job.ts';
import {
  compactReceiptFilename,
  parseCompactReceipt,
} from '../packages/agent-host/src/compact-receipt.ts';
import { runtimeShutdownFilename } from '../packages/agent-host/src/runtime-shutdown.ts';

const lease = 'a'.repeat(48),
  sessionId = 'session-detached-compact',
  nativeSessionId = 'native-resumed-compact';
const binding = { lease, sessionId, nativeSessionId };
const runner = fileURLToPath(
  new URL('../packages/agent-host/src/compact-job-runner.ts', import.meta.url),
);
const secret = 'private-error-prompt-summary-and-account-values';
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

for (const permanent of [false, true]) {
  test(`Windows compact status publication ${permanent ? 'reports permanent rename failure without losing its prior record' : 'retries a transient sharing conflict atomically'}`,
    { skip: process.platform !== 'win32' }, async t => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-compact-publish-'));
      t.after(async () => {
        const real = await fs.realpath(directory);
        assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
        assert.ok(path.basename(real).startsWith('crossnode-compact-publish-'));
        await fs.rm(real, { recursive: true });
      });
      const target = path.join(directory, compactJobStatusFilename), previous = '{"state":"previous"}\n';
      await fs.writeFile(target, previous);
      const rename = fsMutable.rename;
      let attempts = 0;
      t.mock.method(fsMutable, 'rename', async (source: string, destination: string) => {
        if (destination !== target) return rename(source, destination);
        attempts++;
        assert.equal(await fs.readFile(target, 'utf8'), previous, 'retry must not unlink or truncate the prior complete record');
        if (permanent || attempts < 3) throw Object.assign(new Error('Synthetic Windows sharing conflict'), { code: 'EPERM' });
        return rename(source, destination);
      });
      const publishing = writeCompactJobRecord(directory, compactJobStatusFilename, { state: 'completed' });
      if (permanent) {
        await assert.rejects(publishing, { code: 'EPERM' });
        assert.equal(attempts, 6);
        assert.equal(await fs.readFile(target, 'utf8'), previous);
      } else {
        await publishing;
        assert.equal(attempts, 3);
        assert.equal(JSON.parse(await fs.readFile(target, 'utf8')).state, 'completed');
      }
      assert.deepEqual(await fs.readdir(directory), [compactJobStatusFilename], 'both success and failure remove their temporary file');
    });
}

async function wait<T>(read: () => Promise<T | undefined>, description: string): Promise<T> {
  for (let n = 0; n < 800; n++) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(10);
  }
  throw new Error('Timed out waiting for ' + description);
}

async function fixture(t: TestContext, scenario = 'normal') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-compact-job-'));
  const job = path.join(root, 'job'),
    cwd = path.join(root, 'native-context');
  await fs.mkdir(job);
  await fs.mkdir(cwd);
  const log = path.join(root, 'native-calls.jsonl'),
    fake = path.join(root, 'fake-claude.mjs');
  const token = path.join(job, 'source.token'),
    bridge = path.join(job, 'source.bridge.json'),
    mcp = path.join(job, 'source.mcp.json');
  await fs.writeFile(token, 'synthetic-token'.repeat(5), { mode: 0o600 });
  await fs.writeFile(
    bridge,
    JSON.stringify({ endpoint: 'http://127.0.0.1:1', token_file: token }),
    { mode: 0o600 },
  );
  await fs.writeFile(
    mcp,
    JSON.stringify({
      mcpServers: {
        crossnode: {
          command: process.execPath,
          args: ['unused-fixture.mjs'],
          env: { CROSSNODE_BRIDGE_CONFIG: bridge },
        },
      },
    }),
    { mode: 0o600 },
  );
  await fs.writeFile(
    fake,
    `
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const scenario=${JSON.stringify(scenario)},native=${JSON.stringify(nativeSessionId)};
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
createInterface({input:process.stdin}).on('close',()=>process.exit(0)).on('line',line=>{
 const m=JSON.parse(line);
 if(m.type==='control_request'){
  if(m.request.subtype==='get_context_usage'){
   appendFileSync(${JSON.stringify(log)},JSON.stringify({control:m.request.subtype,detail:m.request.detail,window:m.request_id.startsWith('crossnode-dashboard-window-')})+'\\n');
   if(scenario==='summary-timeout')return;
   setTimeout(()=>send({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{totalTokens:12345,maxTokens:1000000,categories:[{name:${JSON.stringify(secret)}}]}}}),75);return;
  }
  send({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{commands:[{name:'compact',builtin:true}]}}});return;
 }
 if(m.type!=='user')return;
 appendFileSync(${JSON.stringify(log)},JSON.stringify({pid:process.pid,text:m.message.content[0].text,uuid:m.uuid,cwd:process.cwd(),resume:process.argv[process.argv.indexOf('--resume')+1]})+'\\n');
 send({type:'system',subtype:'init',session_id:native,model:'opus',...(scenario.startsWith('summary')?{claude_code_version:scenario==='summary-unsupported'?'2.1.200':'2.1.312'}:{})});send({...m,session_id:native});
 if(scenario==='cancel')return;
 setTimeout(()=>{
  if(!scenario.startsWith('summary'))send({type:'system',subtype:'compact_boundary',session_id:native,uuid:'boundary-one',compact_metadata:{trigger:'manual',pre_tokens:308474,post_tokens:9825}});
  send({type:'result',subtype:'success',session_id:native,uuid:'result-one',is_error:scenario==='failed',...(scenario.startsWith('summary')?{local_command:'compact'}:{}),result:${JSON.stringify(secret)}});
 },700);
});`,
  );
  const input = compactJobInputSchema.parse({
    version: 1,
    lease,
    session_id: sessionId,
    native_session_id: nativeSessionId,
    runtime_directory: job,
    native_cwd: cwd,
    executable: process.execPath,
    executable_args: [fake],
    mcp_config: mcp,
  });
  const inputFile = path.join(job, compactJobInputFilename);
  await fs.writeFile(inputFile, JSON.stringify(input), { mode: 0o600 });
  const launcherFile = path.join(root, 'launcher.mjs'),
    stdoutFile = path.join(job, 'private.stdout.log'),
    stderrFile = path.join(job, 'private.stderr.log');
  await fs.writeFile(
    launcherFile,
    `
import {spawn} from 'node:child_process';import {openSync,closeSync} from 'node:fs';
const out=openSync(${JSON.stringify(stdoutFile)},'a',0o600),err=openSync(${JSON.stringify(stderrFile)},'a',0o600);
const job=spawn(process.execPath,[${JSON.stringify(runner)},${JSON.stringify(inputFile)}],{cwd:${JSON.stringify(job)},detached:true,windowsHide:true,stdio:['ignore',out,err]});
job.unref();closeSync(out);closeSync(err);process.stdout.write(JSON.stringify({pid:job.pid})+'\\n');
process.stdin.resume();process.stdin.on('end',()=>process.exit(0));`,
  );
  const launcher = spawn(process.execPath, [launcherFile], {
    cwd: root,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let output = '';
  launcher.stdout.on('data', (bytes) => {
    output += bytes;
  });
  launcher.stderr.resume();
  const launcherClosed = new Promise<void>((resolve) => launcher.once('close', () => resolve()));
  let pid: number | undefined, callPid: number | undefined;
  const status = async () => {
    try {
      return parseCompactJobStatus(
        await fs.readFile(path.join(job, compactJobStatusFilename)),
        binding,
      );
    } catch {
      return undefined;
    }
  };
  const calls = async () => {
    try {
      return (await fs.readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const stop = async () => {
    const filename = path.join(job, runtimeShutdownFilename(lease));
    await fs.writeFile(filename + '.tmp', JSON.stringify({ version: 1, lease, action: 'close' }), {
      mode: 0o600,
    });
    await fs.rename(filename + '.tmp', filename);
  };
  t.after(async () => {
    launcher.stdin.end();
    await launcherClosed;
    if (pid && alive(pid)) {
      await stop().catch(() => {});
      for (let n = 0; n < 300 && alive(pid); n++) await delay(10);
      if (alive(pid))
        try {
          process.kill(pid);
        } catch {}
      for (let n = 0; n < 300 && alive(pid); n++) await delay(10);
    }
    if (callPid && alive(callPid))
      try {
        process.kill(callPid);
      } catch {}
    const real = await fs.realpath(root);
    assert.equal(path.dirname(real), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(real).startsWith('crossnode-compact-job-'));
    await fs.rm(real, { recursive: true, maxRetries: 4, retryDelay: 50 });
  });
  pid = await wait(async () => {
    try {
      return JSON.parse(output.trim()).pid as number;
    } catch {
      return undefined;
    }
  }, 'detached launcher PID');
  await wait(async () => {
    const rows = await calls();
    if (!rows.length) return undefined;
    callPid = rows[0].pid;
    return rows;
  }, 'one submitted compact');
  return {
    root,
    job,
    cwd,
    input,
    inputFile,
    launcher,
    launcherClosed,
    pid,
    calls,
    status,
    stop,
    stdoutFile,
    stderrFile,
  };
}

test('compact job input accepts only the owned control protocol and status binds every identity', () => {
  const input = {
    version: 1,
    lease,
    session_id: sessionId,
    native_session_id: nativeSessionId,
    runtime_directory: path.resolve('job'),
    native_cwd: path.resolve('context'),
    executable: process.execPath,
    mcp_config: path.resolve('mcp.json'),
  };
  assert.equal(parseCompactJobInput(JSON.stringify(input)).native_session_id, nativeSessionId);
  for (const extra of [{ prompt: secret }, { control: 'other' }, { provider: 'codex' }])
    assert.throws(() => parseCompactJobInput(JSON.stringify({ ...input, ...extra })));
  const running = {
    version: 1,
    lease_sha256: 'x',
    session_id: sessionId,
    native_session_id: nativeSessionId,
    state: 'running',
    phase: 'waiting_model',
    model_started: true,
    updated_at: new Date().toISOString(),
  };
  assert.throws(() => parseCompactJobStatus(JSON.stringify(running), binding));
  assert.throws(() => parseCompactJobStatus(' '.repeat(compactJobStatusMaxBytes + 1), binding));
});

test(
  'real detached compact survives observer loss, settles once and closes its CLI before terminal proof',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const before = await wait(async () => {
      const status = await f.status();
      return status?.model_started ? status : undefined;
    }, 'submission checkpoint');
    assert.equal(before?.state, 'running');
    assert.equal(before?.model_started, true);
    const owner = parseCompactJobOwner(
      await fs.readFile(path.join(f.job, compactJobOwnerFilename)),
      binding,
    );
    assert.equal(owner.pid, f.pid);
    if (process.platform === 'linux') {
      assert.match(owner.start_ticks!, /^\d+$/);
      assert.ok(owner.boot_id);
    }
    f.launcher.stdin.end();
    f.launcher.stdout.destroy();
    f.launcher.stderr.destroy();
    await f.launcherClosed;
    if (process.platform !== 'win32') process.kill(f.pid, 'SIGHUP');
    assert.equal(
      alive(f.pid),
      true,
      'losing the observing launcher does not terminate the owned compact',
    );
    const terminal = await wait(async () => {
      const status = await f.status();
      return status?.phase === 'settled' ? status : undefined;
    }, 'durable compact completion');
    assert.equal(terminal.state, 'completed');
    assert.equal(terminal.native_session_id, nativeSessionId);
    const receipt = parseCompactReceipt(
      await fs.readFile(path.join(f.job, terminal.receipt_filename!)),
      binding,
    );
    assert.equal(receipt.events.length, 2);
    assert.equal(receipt.context_usage?.used_tokens, 9825, 'explicit post_tokens survives without summary API support');
    const rows = await f.calls();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text, '/compact');
    assert.equal(rows[0].resume, nativeSessionId);
    assert.equal(rows[0].cwd, f.cwd);
    assert.equal(
      alive(rows[0].pid),
      false,
      'terminal status is published only after the native CLI exits',
    );
    const claim = await fs.readFile(path.join(f.job, compactJobAcceptedFilename), 'utf8');
    const again = spawn(process.execPath, [runner, f.inputFile], {
      cwd: f.job,
      windowsHide: true,
      stdio: 'pipe',
    });
    const code = await new Promise<number | null>((resolve) => again.once('close', resolve));
    assert.equal(code, 0);
    assert.equal((await f.calls()).length, 1, 'an accepted claim cannot run compact twice');
    assert.equal(await fs.readFile(path.join(f.job, compactJobAcceptedFilename), 'utf8'), claim);
    for (const name of [
      compactJobStatusFilename,
      compactJobOwnerFilename,
      compactJobAcceptedFilename,
      terminal.receipt_filename!,
    ]) {
      const text = await fs.readFile(path.join(f.job, name), 'utf8');
      assert.equal(text.includes(secret), false);
      assert.equal(text.includes(lease), false);
      if (process.platform !== 'win32')
        assert.equal((await fs.stat(path.join(f.job, name))).mode & 0o777, 0o600);
    }
    assert.equal(await fs.readFile(f.stdoutFile, 'utf8'), '');
    assert.equal(await fs.readFile(f.stderrFile, 'utf8'), '');
  },
);

for (const scenario of ['summary', 'summary-timeout', 'summary-unsupported']) {
  test(`a detached compact retains only passive post-compact context and preserves success: ${scenario}`, { timeout: 15000 }, async t => {
    const f = await fixture(t, scenario);
    const terminal = await wait(async () => {
      const status = await f.status();
      return status?.phase === 'settled' ? status : undefined;
    }, 'compact and bounded context read').catch(async error => {
      throw new Error(String(error) + '; status=' + JSON.stringify(await f.status()) +
        '; calls=' + JSON.stringify(await f.calls()) + '; native_alive=' + alive((await f.calls())[0]?.pid) +
        '; stderr=' + await fs.readFile(f.stderrFile, 'utf8'));
    });
    assert.equal(terminal.state, 'completed');
    const text = await fs.readFile(path.join(f.job, terminal.receipt_filename!), 'utf8');
    const receipt = parseCompactReceipt(text, binding);
    assert.equal(receipt.events.length, 1, 'local_command compact works without a boundary');
    assert.equal(text.includes(secret), false, 'summary categories and native prose stay private');
    const calls = await f.calls();
    assert.equal(calls.filter(row => row.text).length, 1, 'reading context must never submit another prompt');
    const reads = calls.filter(row => row.control === 'get_context_usage');
    const expected = scenario === 'summary-unsupported' ? 0 : 1;
    assert.equal(reads.filter(row => row.window).length, expected, 'initial passive capacity probe');
    assert.equal(reads.filter(row => !row.window).length, expected, 'one post-compact context read');
    assert.ok(reads.every(row => row.detail === 'summary'), 'never invoke the full token-count API');
    if (scenario === 'summary') {
      assert.equal(receipt.context_usage?.used_tokens, 12345);
      assert.equal(receipt.context_usage?.window_tokens, 1000000);
      assert.equal(receipt.context_usage?.quality, 'estimated');
      assert.equal(receipt.context_usage?.model, 'opus');
    } else assert.equal(receipt.context_usage, undefined, 'missing telemetry cannot become a fabricated reading');
    assert.equal(alive(calls[0].pid), false);
  });
}

test(
  'explicit lease cancellation still closes a detached compact and never creates success',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t, 'cancel');
    f.launcher.stdin.end();
    await f.launcherClosed;
    await f.stop();
    const terminal = await wait(async () => {
      const status = await f.status();
      return status?.phase === 'settled' ? status : undefined;
    }, 'explicit cancellation').catch(async (error) => {
      throw new Error(String(error) + '; last status=' + JSON.stringify(await f.status()) +
        '; native_alive=' + alive((await f.calls())[0].pid) + '; files=' + JSON.stringify(await fs.readdir(f.job)) +
        '; stderr=' + await fs.readFile(f.stderrFile, 'utf8'));
    });
    assert.equal(terminal.state, 'cancelled');
    assert.equal(terminal.receipt_filename, undefined);
    assert.equal((await f.calls()).length, 1);
    assert.equal(alive((await f.calls())[0].pid), false);
    await assert.rejects(fs.stat(path.join(f.job, compactReceiptFilename(lease, sessionId))), {
      code: 'ENOENT',
    });
  },
);

test(
  'a failed native compact records a bounded failure after cleanup, without a successful receipt',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t, 'failed');
    f.launcher.stdin.end();
    await f.launcherClosed;
    const terminal = await wait(async () => {
      const status = await f.status();
      return status?.phase === 'settled' ? status : undefined;
    }, 'failed compact settlement').catch(async (error) => {
      throw new Error(
        String(error) +
          '; last status=' +
          JSON.stringify(await f.status()) +
          '; native_alive=' + alive((await f.calls())[0].pid) + '; files=' + JSON.stringify(await fs.readdir(f.job)) +
          '; stderr=' +
          (await fs.readFile(f.stderrFile, 'utf8')),
      );
    });
    assert.equal(terminal.state, 'failed');
    assert.equal(terminal.receipt_filename, undefined);
    assert.equal(JSON.stringify(terminal).includes(secret), false);
    assert.equal(alive((await f.calls())[0].pid), false);
    assert.equal((await f.calls()).length, 1);
  },
);
