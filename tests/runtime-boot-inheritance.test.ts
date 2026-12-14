import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { hasWindowsSysHelper } from '../packages/platform/src/windows-syshelper.ts';

const execute = promisify(execFile);
const moduleUrl = new URL('../packages/agent-host/src/runtime-lease.ts', import.meta.url).href;

// Separate worker processes make the module cache and its inherited OS observation
// real. The fixed OS query is replaced, so these tests never inspect machine IDs.
async function worker(mode: string) {
  const source = `
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import cp from 'node:child_process';
import {promisify} from 'node:util';
import {syncBuiltinESMExports} from 'node:module';
const mode=${JSON.stringify(mode)};
const current={source:'windows',machine_id:'0123456789abcdef0123456789abcdef',id:'2026-10-01T00:00:00.000Z',started_at:'2026-10-01T00:00:00.000Z'};
const remote={...current,machine_id:'abcdef0123456789abcdef0123456789',id:'2026-09-01T00:00:00.000Z',started_at:'2026-09-01T00:00:00.000Z'};
let queries=0;
const probes=[];
const home=await fs.mkdtemp(path.join(os.tmpdir(),'crossnode-boot-inheritance-'));
const marker='crossnode-dsh-controlled-home-v1\\n';
await fs.writeFile(path.join(home,'.crossnode-home'),marker);
const lock=path.join(home,'.crossnode-running');
const query=()=>{};
query[promisify.custom]=async(command)=>{queries++;probes.push(path.basename(command));if(mode==='recovery-unavailable')throw Error('OS observation unavailable');return {stdout:JSON.stringify({boot:current.id,machine:current.machine_id,drives:[{DeviceID:path.parse(home).root.slice(0,2),DriveType:mode==='recovery-network'?4:3}]})};};
cp.execFile=query;syncBuiltinESMExports();
const {inheritRuntimeBootIdentity,runtimeBootIdentity,acquireRuntimeLease,releaseRuntimeLease}=await import(${JSON.stringify(moduleUrl)});
try {
  const inherited=mode==='missing'?undefined:mode==='invalid'?{...current,source:'linux'}:mode==='remote'?remote:current;
  const accepted=inheritRuntimeBootIdentity(inherited,mode!=='remote');
  const observed=await runtimeBootIdentity();
  const previous=mode==='same-boot'?current:{...current,id:'previous-boot',started_at:'2026-09-01T00:00:00.000Z'};
  if(mode.startsWith('recovery')||mode==='same-boot')await fs.writeFile(lock,JSON.stringify({version:1,lease:'old',boot:previous}));
  let result,error;
  try {result=await acquireRuntimeLease({home,marker,leaseId:'new'});} catch(e) {error=e.code;}
  const saved=JSON.parse(await fs.readFile(lock,'utf8'));
  const oldRelease=await releaseRuntimeLease({home,marker,leaseId:'old'});
  const newRelease=await releaseRuntimeLease({home,marker,leaseId:'new'});
  console.log(JSON.stringify({accepted,observedIsLocal:observed?.machine_id===current.machine_id,queries,probes,result,error,lease:saved.lease,oldRelease,newRelease}));
} finally {
  const actual=await fs.realpath(home);
  if(path.dirname(actual)!==await fs.realpath(os.tmpdir())||!path.basename(actual).startsWith('crossnode-boot-inheritance-'))throw Error('Unexpected test path');
  await fs.rm(actual,{recursive:true});
}
`;
  const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', source], { windowsHide: true });
  return JSON.parse(stdout.trim());
}

test('a local worker reuses parent boot evidence without a second OS query for fresh leases', {skip:process.platform!=='win32'}, async () => {
  const value = await worker('fresh');
  assert.equal(value.accepted, true);
  assert.equal(value.queries, 0);
  assert.deepEqual(value.result, {recovered:false});
  assert.equal(value.oldRelease, false);
  assert.equal(value.newRelease, true);
});

for (const mode of ['remote','missing','invalid'])
  test(`${mode} parent boot evidence never replaces execution-node observation`, {skip:process.platform!=='win32'}, async () => {
    const value=await worker(mode);
    assert.equal(value.accepted,false);
    assert.equal(value.observedIsLocal,true);
    assert.equal(value.queries,1);
    assert.deepEqual(value.result,{recovered:false});
  });

test('inherited boot identity still checks local drive evidence before old-lease recovery', {skip:process.platform!=='win32'}, async () => {
  const value=await worker('recovery-local');
  assert.equal(value.queries,1);
  assert.deepEqual(value.result,{recovered:true});
  assert.equal(value.lease,'new');
  assert.equal(value.oldRelease,false);
  assert.equal(value.newRelease,true);
});

for (const mode of ['recovery-network','recovery-unavailable','same-boot'])
  test(`${mode} lease stays blocked after inheriting parent boot evidence`, {skip:process.platform!=='win32'}, async () => {
    const value=await worker(mode);
    assert.equal(value.error,'BUSY');
    assert.equal(value.lease,'old');
    const expected = hasWindowsSysHelper() ? ['crossnode-syshelper.exe'] : ['powershell.exe'];
    if (mode === 'recovery-unavailable' && hasWindowsSysHelper()) expected.push('powershell.exe');
    assert.deepEqual(value.probes, mode === 'same-boot' ? [] : expected);
  });
