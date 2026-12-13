import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { antigravityAccount, antigravityModels, applyAntigravityAvailableModels, readAntigravityModelCatalog } from '../packages/agent-host/src/antigravity-model-catalog.ts';
import { readAntigravityAccount } from '../packages/agent-host/src/antigravity-account.ts';
import { modelCatalogSchema, readLocalModelCatalog, type CatalogProfile } from '../packages/agent-host/src/model-catalog.ts';

const option = (id: string, category: string, current: string, values: Array<[string, string]>) =>
  ({ id, category, type: 'select', currentValue: current, options: values.map(([value, name]) => ({ value, name })) });
// Shape observed from Antigravity ACP 1.4.12 session/new.
const observed = [
  option('model', 'model', 'gemini-4-carbon', [['gemini-4-carbon', 'Gemini 4 Carbon'], ['gemini-4-argon', 'Gemini 4 Argon'],
    ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'], ['gemini-3.8-flash', 'Gemini 3.8 Flash']]),
  option('thought_level', 'thought_level', 'medium', [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]),
];

test('ACP configOptions project to selectable models with thought levels', () => {
  const catalog = antigravityModels(observed);
  assert.equal(modelCatalogSchema.safeParse(catalog).success, true);
  assert.deepEqual(catalog.models.map(m => m.id), ['gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-3.8-flash']);
  assert.equal(catalog.models[0].name, 'Gemini 4 Carbon');
  assert.equal(catalog.current_model, 'gemini-4-carbon');
  assert.equal(catalog.current_reasoning_effort, 'medium');
  assert.deepEqual(catalog.models[1].reasoning_efforts.map(e => e.id), ['low', 'medium', 'high']);
  assert.deepEqual(catalog.models.map(m => m.is_default), [true, false, false, false]);
  assert.equal(catalog.model_called, false);
});

test('ACP configOptions without a model selector are not guessed', () => {
  assert.equal(antigravityModels(undefined).reason, 'MODEL_CATALOG_INVALID');
  assert.equal(antigravityModels([observed[1]]).reason, 'MODEL_CATALOG_INVALID');
  assert.equal(antigravityModels([option('model', 'model', 'x', [])]).reason, 'MODEL_CATALOG_EMPTY');
  const noEffort = antigravityModels([observed[0]]);
  assert.deepEqual(noEffort.models[0].reasoning_efforts, []);
  assert.equal(noEffort.current_reasoning_effort, null);
});

// Shape observed from Antigravity ACP 1.5.9 session/new `models.availableModels`.
const available = ['gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low', 'gemini-4-argon-medium',
  'gemini-4-argon-high', 'gemini-4-argon-low', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-low', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gpt-oss-120b-medium']
  .map(modelId => ({ modelId, name: modelId.endsWith('xhigh') ? 'Gemini 4 Hydrogen (XHigh)' : modelId }));

test('availableModels give each ACP model its own thought levels', () => {
  const catalog = antigravityModels([
    option('model', 'model', 'gemini-4-carbon', [['gemini-4-carbon', 'Gemini 4 Carbon'], ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
      ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'], ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
      ['gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)'], ['unlisted', 'Unlisted']]),
    observed[1],
  ]);
  const resolved = applyAntigravityAvailableModels(catalog, available);
  const levels = (id: string) => catalog.models.find(m => m.id === id)?.reasoning_efforts;
  assert.deepEqual(levels('gemini-4-hydrogen')?.map(e => e.id), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(levels('gemini-4-hydrogen')?.find(e => e.id === 'xhigh')?.name, 'XHigh');
  assert.equal(levels('gemini-4-hydrogen')?.find(e => e.id === 'high')?.name, 'High');
  assert.deepEqual(levels('gemini-pro-orchestrator'), [], 'the -argon sibling is a model, not a level');
  assert.deepEqual(levels('gemini-pro-orchestrator-argon'), []);
  assert.deepEqual(levels('gpt-oss-120b-medium'), []);
  assert.deepEqual(levels('gemini-4-carbon')?.map(e => e.id), ['low', 'medium', 'high'], 'current model keeps configOptions');
  assert.deepEqual(levels('unlisted')?.map(e => e.id), ['low', 'medium', 'high'], 'unknown models keep the fallback');
  assert.equal(resolved.has('unlisted'), false);
  assert.equal(modelCatalogSchema.safeParse(catalog).success, true);
});

test('a successful session/new reports sign-in and only the tier name', () => {
  assert.deepEqual(antigravityAccount({ _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-lite-tier', upgradeUri: 'https://x' } } } }),
    { signed_in: true, plan: 'Google AI Ultra' });
  assert.deepEqual(antigravityAccount({}), { signed_in: true });
  assert.deepEqual(antigravityAccount({ _meta: { antigravity: { tier: { name: 'bad\nname' } } } }), { signed_in: true });
});

const fake = `import fs from 'node:fs';import{createInterface}from'node:readline';
const scenario=process.env.AGY_SCENARIO;const send=f=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...f})+'\\n');
const configOptions=${JSON.stringify(observed)};
const rl=createInterface({input:process.stdin});
rl.on('close',()=>{if(scenario==='degraded-buffered'){const a=process.argv,g=a[a.indexOf('--gemini-dir')+1],n=a[a.indexOf('--app-data-dir')+1],d=g+'/'+n+'/log';fs.mkdirSync(d,{recursive:true});
fs.writeFileSync(d+'/acp-server-20261122_235721-'+process.pid+'.log','E1122 23:57:21.628 202 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\\n');}});
rl.on('line',line=>{const f=JSON.parse(line);fs.appendFileSync(process.env.AGY_LOG,JSON.stringify({method:f.method,args:process.argv.slice(2)})+'\\n');
if(f.method==='initialize'){send({id:f.id,result:{protocolVersion:scenario==='bad-protocol'?2:1,agentInfo:{name:scenario==='wrong-agent'?'Other':'Antigravity ACP Server',version:scenario==='future'?'1.6.0':scenario==='build'?'1.6.0+build.42':scenario==='rc'?'2.0.0-rc.1':scenario==='old'?'1.3.2':'1.4.12'},agentCapabilities:{loadSession:true,sessionCapabilities:{close:{}}}}});return;}
if(f.method==='session/new'){if(scenario==='hang'||scenario==='hang-unreachable')return;
if(scenario==='degraded'||scenario==='degraded-buffered'){if(scenario==='degraded'){const a=process.argv,g=a[a.indexOf('--gemini-dir')+1],n=a[a.indexOf('--app-data-dir')+1],d=g+'/'+n+'/log';fs.mkdirSync(d,{recursive:true});
fs.writeFileSync(d+'/acp-server-20261117_000000-'+process.pid+'.log','E1117 server.go:743] failed to get model config: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": proxyconnect tcp: dial tcp 127.0.0.1:9: connectex: No connection could be made\\n');}
send({id:f.id,result:{sessionId:'catalog-probe',configOptions:[{id:'mode',category:'mode',type:'select',currentValue:'default',options:[{value:'default',name:'Default'}]}]}});return;}
if(scenario==='hang-netlog'||scenario==='hang-authlog'){const a=process.argv,g=a[a.indexOf('--gemini-dir')+1],n=a[a.indexOf('--app-data-dir')+1],d=g+'/'+n+'/log';fs.mkdirSync(d,{recursive:true});
fs.writeFileSync(d+'/acp-server-20261116_000000-'+process.pid+'.log',scenario==='hang-netlog'?'E1116 errorreport.go:307] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": dial tcp 172.217.117.4:443: i/o timeout\\n':'W1116 cache.go:157] refresh failed: oauth2: "invalid_grant" "Token has been expired or revoked."\\n');return;}if(scenario==='auth'){send({id:f.id,error:{code:-32000,message:'Authentication required'}});return;}
send({id:f.id,result:{sessionId:'catalog-probe',configOptions,...(['future','build','rc'].includes(scenario)?{_meta:{antigravity:{tier:{name:'Fixture',id:'fixture-tier'}}}}:{})}});return;}
if(f.method==='session/set_config_option'){if(scenario==='no-set'){send({id:f.id,error:{code:-32601,message:'unsupported'}});return;}
const m=f.params.value,levels=m==='gemini-4-hydrogen'?['low','medium','high','xhigh']:m==='gemini-3.8-flash'?[]:['low','medium','high'];
const next=[{...configOptions[0],currentValue:m},...(levels.length?[{...configOptions[1],currentValue:levels.includes('high')&&m==='gemini-4-hydrogen'?'high':'medium',options:levels.map(value=>({value,name:value.toUpperCase()}))}]:[])];
if(scenario==='notify'){send({method:'session/update',params:{sessionId:'catalog-probe',update:{sessionUpdate:'config_option_update',configOptions:next}}});send({id:f.id,result:{}});return;}
send({id:f.id,result:{configOptions:next}});return;}
if(f.method==='session/close'){send({id:f.id,result:{}});return;}
send({id:f.id,error:{code:-32601,message:'unexpected'}});});`;

async function fixture(t: TestContext, scenario: string) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-agy-catalog-'));
  const script = path.join(directory, 'cli.mjs'), log = path.join(directory, 'wire.jsonl');
  await fs.writeFile(script, fake);
  const previous = { scenario: process.env.AGY_SCENARIO, log: process.env.AGY_LOG };
  process.env.AGY_SCENARIO = scenario; process.env.AGY_LOG = log;
  t.after(async () => {
    if (previous.scenario === undefined) delete process.env.AGY_SCENARIO; else process.env.AGY_SCENARIO = previous.scenario;
    if (previous.log === undefined) delete process.env.AGY_LOG; else process.env.AGY_LOG = previous.log;
    await fs.rm(directory, { recursive: true, force: true });
  });
  const profile = { provider: 'antigravity', node_id: 'local', executable: process.execPath, executable_args: [script],
    web_search: 'disabled', environment_keys: ['AGY_SCENARIO', 'AGY_LOG'],
    native_config: { kind: 'antigravity', gemini_dir: path.join(directory, '.gemini') } } as unknown as CatalogProfile;
  const wire = async () => (await fs.readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(row => JSON.parse(row));
  return { profile, wire };
}

test('Antigravity catalog reads a prompt-free ACP context and closes it', async t => {
  const f = await fixture(t, 'normal');
  const catalog = await readLocalModelCatalog(f.profile, 5000);
  assert.equal(catalog.reason, null);
  assert.equal(modelCatalogSchema.safeParse(catalog).success, true);
  assert.equal(catalog.models.length, 4);
  const efforts = Object.fromEntries(catalog.models.map(m => [m.id, m.reasoning_efforts.map(e => e.id)]));
  assert.deepEqual(efforts, {
    'gemini-4-carbon': ['low', 'medium', 'high'],
    'gemini-4-argon': ['low', 'medium', 'high'],
    'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
    'gemini-3.8-flash': [],
  });
  assert.equal(catalog.models.find(m => m.id === 'gemini-4-hydrogen')?.default_reasoning_effort, 'high');
  assert.equal(catalog.models.find(m => m.id === 'gemini-3.8-flash')?.default_reasoning_effort, null);
  assert.equal(catalog.current_reasoning_effort, 'medium');
  assert.deepEqual(catalog.account, { signed_in: true });
  const wire = await f.wire();
  assert.deepEqual(wire.map(row => row.method), ['initialize', 'session/new',
    'session/set_config_option', 'session/set_config_option', 'session/set_config_option', 'session/close']);
  assert.ok(!wire.some(row => row.method === 'session/prompt'));
  assert.deepEqual(wire[0].args.slice(0, 1), ['acp']);
  assert.ok(wire[0].args.includes('--include-default-customizations=false'));
});

test('Antigravity catalog reads per-model thought levels from config_option_update notifications', async t => {
  const f = await fixture(t, 'notify');
  const catalog = await readAntigravityModelCatalog(f.profile, 5000, undefined, { probe: async () => true });
  assert.equal(catalog.reason, null);
  assert.deepEqual(catalog.models.find(m => m.id === 'gemini-4-hydrogen')?.reasoning_efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(catalog.models.find(m => m.id === 'gemini-3.8-flash')?.reasoning_efforts, []);
});

test('Antigravity catalog keeps the session-wide thought levels when model switching is unsupported', async t => {
  const f = await fixture(t, 'no-set');
  const catalog = await readAntigravityModelCatalog(f.profile, 5000, undefined, { probe: async () => true });
  assert.equal(catalog.reason, null);
  assert.ok(catalog.models.every(m => m.reasoning_efforts.map(e => e.id).join() === 'low,medium,high'));
});

for (const scenario of ['future', 'build', 'rc']) test('Antigravity newer CLI returns models and account without prompting: ' + scenario, async t => {
  const f = await fixture(t, scenario);
  const catalog = await readAntigravityModelCatalog(f.profile, 5000, undefined, reachable);
  assert.equal(catalog.reason, null);
  assert.deepEqual(catalog.models.map(model => model.id), observed[0].options.map(option => option.value));
  const account = await readAntigravityAccount(f.profile, undefined, reachable);
  assert.equal(account.status, 'available');
  assert.equal(account.subscription, 'Fixture');
  assert.equal(account.tier_id, 'fixture-tier');
  assert.ok(!(await f.wire()).some(row => row.method === 'session/prompt'));
});

const rejected = [['old', 'ANTIGRAVITY_VERSION_TOO_OLD'], ['bad-protocol', 'ACP_PROTOCOL_UNSUPPORTED'],
  ['wrong-agent', 'ANTIGRAVITY_AGENT_MISMATCH']] as const;
for (const [scenario, reason] of rejected)
  test('Antigravity account reports ' + reason, async t => {
    const f = await fixture(t, scenario);
    const account = await readAntigravityAccount(f.profile, undefined, reachable);
    assert.equal(account.status, 'unavailable');
    assert.equal(account.reason, reason);
    assert.deepEqual((await f.wire()).map(row => row.method), ['initialize']);
  });

for (const [scenario, reason] of [['auth', 'AUTHENTICATION_REQUIRED'], ...rejected] as const)
  test('Antigravity catalog reports ' + reason, async t => {
    const f = await fixture(t, scenario);
    const catalog = await readAntigravityModelCatalog(f.profile, 5000);
    assert.equal(catalog.reason, reason);
    assert.deepEqual(catalog.models, []);
  });

// Tests never touch the real network: the reachability probe is injected.
const reachable = { probe: async () => true };
const unreachable = { probe: async () => false };

test('Antigravity catalog times out when the native sign-in path never answers', async t => {
  const f = await fixture(t, 'hang');
  const started = Date.now();
  const catalog = await readAntigravityModelCatalog(f.profile, 400, undefined, reachable);
  assert.equal(catalog.reason, 'MODEL_CATALOG_TIMEOUT');
  assert.ok(Date.now() - started < 4000);
});

test('Antigravity catalog reports NETWORK_UNREACHABLE early when Google cannot be reached', async t => {
  const f = await fixture(t, 'hang-unreachable');
  const started = Date.now();
  const catalog = await readAntigravityModelCatalog(f.profile, 10000, undefined, unreachable);
  assert.equal(catalog.reason, 'NETWORK_UNREACHABLE');
  assert.ok(Date.now() - started < 5000, 'the probe ends the wait before the timeout');
  assert.deepEqual((await f.wire()).map(row => row.method), ['initialize', 'session/new']);
});

test('Antigravity catalog still succeeds when the probe fails but agy answers first', async t => {
  const f = await fixture(t, 'normal');
  const catalog = await readAntigravityModelCatalog(f.profile, 5000, undefined,
    { probe: () => new Promise(resolve => setTimeout(() => resolve(false), 1500)) });
  assert.equal(catalog.reason, null);
  assert.equal(catalog.models.length, 4);
});

for (const [scenario, reason] of [['hang-netlog', 'NETWORK_UNREACHABLE'], ['hang-authlog', 'AUTHENTICATION_REQUIRED']] as const)
  test('Antigravity catalog explains a timeout from the ACP server log as ' + reason, async t => {
    const f = await fixture(t, scenario);
    const catalog = await readAntigravityModelCatalog(f.profile, 600, undefined, reachable);
    assert.equal(catalog.reason, reason);
  });

test('A degraded session without models is explained from the agy log (unreachable proxy)', async t => {
  const f = await fixture(t, 'degraded');
  const started = Date.now();
  const catalog = await readAntigravityModelCatalog(f.profile, 5000, undefined, reachable);
  assert.equal(catalog.reason, 'NETWORK_UNREACHABLE');
  assert.ok(Date.now() - started < 4000);
});

test('A degraded session whose agy log flushes only on exit still reports NETWORK_UNREACHABLE', async t => {
  const f = await fixture(t, 'degraded-buffered');
  const started = Date.now();
  const catalog = await readAntigravityModelCatalog(f.profile, 5000, undefined, reachable);
  assert.equal(catalog.reason, 'NETWORK_UNREACHABLE');
  assert.ok(Date.now() - started < 4000);
});

test('Antigravity catalog honours cancellation', async t => {
  const f = await fixture(t, 'hang');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const catalog = await readAntigravityModelCatalog(f.profile, 5000, controller.signal, reachable);
  assert.equal(catalog.reason, 'CANCELLED');
});
