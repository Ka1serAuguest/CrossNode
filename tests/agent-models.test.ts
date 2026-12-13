import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  codexModels,
  claudeModels,
  dshModels,
  readLocalModelCatalog,
  modelCatalogSchema,
} from '../packages/agent-host/src/model-catalog.ts';
import {
  InferenceOptionsStore,
  inferenceIndependentBinding,
} from '../packages/agent-host/src/inference-options.ts';
import { hash, canonical } from '../packages/p0-host/src/hash.ts';

test('Codex catalog projects actual model efforts and custom native model without exposing credentials', () => {
  const result = codexModels(
    {
      data: [
        {
          model: 'model-a',
          displayName: 'A',
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'max' }],
          defaultReasoningEffort: 'low',
          isDefault: true,
        },
        { model: 'hidden', hidden: true },
      ],
    },
    {
      config: {
        model: 'custom-provider/model',
        model_reasoning_effort: 'high',
        secret: 'never-return',
        profiles: { work: { model: 'second', model_reasoning_effort: { apiKey: 'never-return' } } },
      },
    },
  );
  assert.deepEqual(
    result.models.map((m) => m.id),
    ['model-a', 'custom-provider/model', 'second'],
  );
  assert.deepEqual(
    result.models[0].reasoning_efforts.map((e) => e.id),
    ['low', 'max'],
  );
  assert.equal(result.models[2].default_reasoning_effort, null);
  assert.equal(result.current_model, 'custom-provider/model');
  assert.ok(!JSON.stringify(result).includes('never-return'));
  modelCatalogSchema.parse(result);
});
test('Codex Fast follows the advertised tier and effective configuration independently of effort', () => {
  const directory = { data: [
    { model: 'astra', serviceTiers: [{ id: 'priority', name: 'Fast' }], defaultServiceTier: 'priority',
      supportedReasoningEfforts: [{ reasoningEffort: 'max' }] },
    { model: 'standard', serviceTiers: [] },
    { model: 'unreported' },
  ] };
  const inherited = codexModels(directory, { config: { service_tier: null } });
  assert.deepEqual(inherited.models.map(model => model.supports_fast_mode), [true, false, undefined]);
  assert.equal(inherited.current_fast_mode, undefined, 'a model catalog default is not an active selection');
  assert.deepEqual(inherited.models[0].reasoning_efforts.map(effort => effort.id), ['max']);
  for (const [tier, active] of [['priority', true], ['fast', true], ['default', false], ['ultrafast', false]] as const) {
    assert.equal(codexModels(directory, { config: { service_tier: tier } }).current_fast_mode, active);
  }
  const disabled = codexModels(directory, { config: {
    service_tier: 'priority', features: { fast_mode: false }, model: 'custom',
  } });
  assert.equal(disabled.current_fast_mode, false);
  assert.deepEqual(disabled.models.map(model => model.supports_fast_mode), [false, false, false, false]);
  modelCatalogSchema.parse(disabled);
});

test('Claude and DSH catalogs preserve returned per-model effort choices without inventing levels', () => {
  const claude = claudeModels({
    models: [
      { value: 'model-one', displayName: 'One', supportedEffortLevels: ['medium', 'xhigh'] },
      { value: 'no-effort' },
    ],
    account: { email: 'private' },
  });
  assert.deepEqual(
    claude.models[0].reasoning_efforts.map((e) => e.id),
    ['medium', 'xhigh'],
  );
  assert.deepEqual(claude.models[1].reasoning_efforts, []);
  const dsh = dshModels([
    {
      config: {
        providers: {
          route: {
            apiKey: 'private',
            models: [
              { id: 'm', name: 'Model', reasoningEfforts: { low: 'minimal', max: 'heavy' } },
            ],
          },
        },
      },
    },
  ]);
  assert.deepEqual(
    dsh.models[0].reasoning_efforts.map((e) => e.id),
    ['low', 'max'],
  );
  assert.ok(!JSON.stringify(dsh).includes('private'));
  modelCatalogSchema.parse(claude);
  modelCatalogSchema.parse(dsh);
});

test('DSH only walks the selected provider without leaking defaults or nested routes from its siblings', () => {
  const input = {
    defaults: { provider: 'mine', model: 'chosen', reasoningEffort: 'low' },
    providers: {
      mine: { models: [{ id: 'chosen' }] },
      other: {
        provider: 'other', model: 'foreign', reasoningEffort: 'max',
        providers: { mine: { models: [{ id: 'injected' }] } },
      },
    },
  };
  const result = dshModels(input, 'mine');
  assert.equal(result.reason, null);
  assert.deepEqual(result.models.map(m => [m.id, m.is_default]), [['chosen', true]]);
  assert.equal(result.current_model_provider, 'mine');
  assert.equal(result.current_reasoning_effort, 'low');
  const foreignDefault = dshModels({ ...input, defaults: input.providers.other }, 'mine');
  assert.equal(foreignDefault.current_model, null);
  assert.equal(foreignDefault.current_reasoning_effort, null);
  assert.equal(dshModels(input, 'absent').reason, 'MODEL_CATALOG_EMPTY');
});

test('DSH budgets count selected provider data and still protect unscoped reads', () => {
  const deep = Array.from({ length: 20 }).reduce<object>(child => ({ child }), {});
  for (const large of [
    { extra: deep }, { extra: Array.from({ length: 20001 }, () => ({})) },
    { models: Array.from({ length: 257 }, (_, i) => ({ id: 'm' + i })) },
  ]) {
    const input = { providers: { other: large, mine: { models: [{ id: 'ok' }] } } };
    assert.deepEqual(dshModels(input, 'mine').models.map(m => m.id), ['ok']);
    for (const route of ['other', undefined]) {
      const result = dshModels(input, route);
      assert.equal(result.reason, 'MODEL_CATALOG_LIMIT');
      assert.deepEqual(result.models, []);
    }
  }
});

test('DSH catalog limits are explicit and never return a truncated list as complete', () => {
  const providers = Object.fromEntries(
    [0, 1, 2].map((i) => [
      'arbitrary-' + i,
      { models: Array.from({ length: 200 }, (_, j) => ({ id: 'model-' + j })) },
    ]),
  );
  const result = dshModels({ providers });
  assert.equal(result.reason, 'MODEL_CATALOG_LIMIT');
  assert.deepEqual(result.models, []);
  assert.equal(result.source, 'unavailable');
  assert.equal(
    dshModels({
      providers: { large: { models: Array.from({ length: 257 }, (_, i) => ({ id: 'm-' + i })) } },
    }).reason,
    'MODEL_CATALOG_LIMIT',
  );
});
test('Metadata reader sends only Codex initialize/config/model RPCs and Claude initialize, never a prompt', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-model-catalog-'));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('crossnode-model-catalog-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  const script = path.join(root, 'fixture.mjs'),
    log = path.join(root, 'calls.jsonl');
  await fs.writeFile(
    script,
    `import {createInterface} from 'node:readline';import * as fs from 'node:fs';const log=${JSON.stringify(log)};for await(const line of createInterface({input:process.stdin})){const m=JSON.parse(line);fs.appendFileSync(log,JSON.stringify(m)+'\\n');if(m.type==='control_request'){console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{models:[{value:'c-model',supportedEffortLevels:['high']}]}}}));continue;}if(m.id)console.log(JSON.stringify({id:m.id,result:m.method==='config/read'?{config:{model:'cx-model'}}:m.method==='model/list'?{data:[{model:'cx-model',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]}:{}}));}`,
  );
  const profile = {
    provider: 'codex' as const,
    node_id: 'local',
    executable: process.execPath,
    executable_args: [script],
    web_search: 'disabled' as const,
    environment_keys: [],
  };
  const codex = await readLocalModelCatalog(profile);
  assert.equal(codex.models[0].id, 'cx-model');
  const claude = await readLocalModelCatalog({ ...profile, provider: 'claude' });
  assert.equal(claude.models[0].id, 'c-model');
  const calls = (await fs.readFile(log, 'utf8'))
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
  assert.deepEqual(
    calls.filter((m) => m.method).map((m) => m.method),
    ['initialize', 'initialized', 'config/read', 'model/list'],
  );
  assert.equal(calls.filter((m) => m.type === 'control_request').length, 1);
  assert.ok(
    calls.every((m) => !['turn/start', 'thread/start', 'session/prompt'].includes(m.method)),
  );
  assert.equal(codex.model_called, false);
  assert.equal(claude.model_called, false);
});
test('Conversation preferences use revisions and persist separately from pinned runtime identity', () => {
  const db = new DatabaseSync(':memory:'),
    store = new InferenceOptionsStore(db);
  try {
    assert.deepEqual(store.get('session', 'one'), { revision: 0, options: {} });
    const first = store.set('session', 'one', 0, { model: 'new-model', reasoning_effort: 'max' });
    assert.equal(first.revision, 1);
    assert.throws(() => store.set('session', 'one', 0, { model: 'stale' }), /changed/);
    assert.deepEqual(store.get('team', 'one'), { revision: 0, options: {} });
    assert.deepEqual(
      store.set('session', 'one', 1, { model: null, reasoning_effort: null }).options,
      { model: null, reasoning_effort: null },
    );
    const old = {
      provider: 'codex',
      node_id: 'local',
      executable: 'codex',
      executable_args: [],
      model: 'a',
      runtime: { reasoning_effort: 'low', web_search: 'disabled' },
    };
    const next = { ...old, model: 'b', runtime: { ...old.runtime, reasoning_effort: 'max' } };
    assert.equal(
      canonical(inferenceIndependentBinding(old)),
      canonical(inferenceIndependentBinding(next)),
    );
    assert.notEqual(
      canonical(inferenceIndependentBinding(old)),
      canonical(inferenceIndependentBinding({ ...next, executable: 'other' })),
    );
    assert.notEqual(
      canonical(inferenceIndependentBinding(old)),
      canonical(
        inferenceIndependentBinding({ ...next, runtime: { ...next.runtime, web_search: 'live' } }),
      ),
    );
  } finally {
    db.close();
  }
});
