import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acpSelectIncludes } from '../packages/agent-host/src/acp-config-options.ts';
import { antigravityModels } from '../packages/agent-host/src/antigravity-model-catalog.ts';
import { grokModels } from '../packages/agent-host/src/grok-model-catalog.ts';
import { minimaxModels } from '../packages/agent-host/src/minimax-model-catalog.ts';
import { modelCatalogSchema } from '../packages/agent-host/src/model-catalog.ts';

const group = (group: string, ...values: string[]) => ({
  group, name: group, options: values.map(value => ({ value, name: value.toUpperCase() })),
});

for (const [provider, project] of [
  ['antigravity', antigravityModels], ['minimax', minimaxModels], ['grok', grokModels],
] as const) test(provider + ' projects ACP select groups in source order without exposing group names as choices', () => {
  const model = { id: 'model', category: 'model', type: 'select', currentValue: 'beta',
    options: [group('first', 'alpha'), group('second', 'beta', 'gamma')] };
  const effort = { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high',
    options: [group('levels', 'high', 'low')] };
  const catalog = project([model, effort]);
  modelCatalogSchema.parse(catalog);
  assert.equal(catalog.reason, null);
  assert.equal(catalog.current_model, 'beta');
  assert.equal(catalog.current_reasoning_effort, 'high');
  assert.deepEqual(catalog.models.map(m => m.id), ['alpha', 'beta', 'gamma']);
  assert.equal(catalog.models[1].name, 'BETA');
  assert.deepEqual(catalog.models[1].reasoning_efforts.map(e => e.id), ['low', 'high']);
  assert.equal(acpSelectIncludes(model, 'second'), false);
  assert.equal(acpSelectIncludes(model, 'beta'), true);
  assert.equal(project([{ ...model, options: [group('empty'), { options: [{ value: 'unadvertised' }] }] }]).models.length, 0);
});
