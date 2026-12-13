import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentProfileSchema } from '../packages/agent-host/src/profile.ts';
import type { AgentProfile } from '../packages/agent-host/src/profile.ts';
import { previewAgentProfile } from '../packages/coordinator/src/agent-runtime.ts';
import type { AgentRuntimeSnapshot } from '../packages/coordinator/src/agent-runtime.ts';
import type { Nodes } from '../packages/coordinator/src/nodes.ts';
import { canonical, hash } from '../packages/p0-host/src/hash.ts';
import { dshResumeSnapshotHash } from '../packages/agent-host/src/dsh-resume-compatibility.ts';
import type { DshResumeEvidence } from '../packages/agent-host/src/dsh-resume-compatibility.ts';
import {
  buildResumeCompatibility,
  compareRuntimeCompatibility,
  explicitDshProviderChange,
} from '../packages/coordinator/src/runtime-compatibility.ts';
import type { RuntimeCompatibilitySnapshot } from '../packages/coordinator/src/runtime-compatibility.ts';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const pin = (character: string) => 'sha256:' + character.repeat(64);
function snapshot(
  provider: 'claude' | 'codex' | 'dsh' | 'antigravity' = 'claude',
  overrides: Partial<AgentProfile> = {},
): RuntimeCompatibilitySnapshot {
  const profile = agentProfileSchema.parse({
    id: 'fixture-agent',
    name: 'Agent',
    node_id: 'local',
    provider,
    executable: 'C:/fixture/agent.exe',
    model: 'fixture-model',
    ...(provider === 'dsh'
      ? {
          native_config: {
            kind: 'dsh',
            home: 'C:/fixture/.dsh',
            profile: 'web',
            provider: 'route',
            provider_sha256: pin('a'),
          },
          dsh: { home: 'C:/fixture/controlled', profile: 'crossnode', provider: 'route' },
          environment_keys: ['ROUTE_API_KEY'],
          model_provider: 'route',
        }
      : {}),
    ...overrides,
  });
  return clone(
    previewAgentProfile(
      { ...profile, revision: 1, created_at: '', updated_at: '', archived_at: null },
      {} as Nodes,
    ),
  );
}
function rehash(value: AgentRuntimeSnapshot) {
  value.runtime_hash = hash(
    canonical({
      provider: value.provider,
      node_id: value.node_id,
      node_runtime_hash: value.node_runtime_hash,
      executable: value.executable,
      executable_args: value.executable_args,
      model: value.model,
      runtime: value.runtime,
    }),
  );
  return value;
}
function evidence(
  value: AgentRuntimeSnapshot,
  change: Partial<DshResumeEvidence> = {},
): DshResumeEvidence {
  return {
    version: 1,
    route: value.runtime.model_provider ?? 'route',
    model: value.model ?? 'fixture-model',
    connection_hash: pin('c'),
    model_hash: pin('d'),
    effective_environment_keys: ['ROUTE_API_KEY'],
    reasoning_effort: value.runtime.reasoning_effort ?? null,
    snapshot_hash: dshResumeSnapshotHash(value),
    source: 'current_pin',
    ...change,
  };
}

test('a saved Codex pin refresh preserves the thread store and both verified histories', () => {
  const native = { kind: 'codex' as const, home: 'C:/fixture/home', profile: 'work' };
  const previous = snapshot('codex', { native_config: { ...native, config_sha256: pin('a') } });
  const current = snapshot('codex', { native_config: { ...native, config_sha256: pin('b') } });
  assert.equal(compareRuntimeCompatibility(previous, current).compatible, false);
  current.profile_revision++;
  assert.equal(compareRuntimeCompatibility(previous, current).compatible, true);
  for (const item of [previous, current]) item.resume_compatibility = buildResumeCompatibility(item);
  const history = clone([previous, current]);
  assert.equal(compareRuntimeCompatibility(previous, current).compatible, true);
  assert.equal(compareRuntimeCompatibility(current, previous).compatible, false);
  assert.deepEqual([previous, current], history);
  for (const override of [
    { home: 'C:/other' }, { profile: 'personal' }, { config_sha256: undefined },
  ]) {
    const other = snapshot('codex', { native_config: { ...native, config_sha256: pin('c'), ...override } });
    other.profile_revision++;
    assert.equal(compareRuntimeCompatibility(previous, other, { allowInferenceChange: true }).compatible, false);
  }
  const tampered = clone(current);
  if (tampered.runtime.native_config?.kind === 'codex') tampered.runtime.native_config.config_sha256 = pin('d');
  assert.equal(compareRuntimeCompatibility(previous, tampered).reason, 'INVALID_RUNTIME_SNAPSHOT');
});

test('auto compact is validated and hashed exactly but never changes a resume binding', () => {
  for (const remote of [false, true]) {
    const base = snapshot('antigravity');
    if (remote) {
      base.node_id = 'remote';
      base.node_runtime_hash = pin('f');
      rehash(base);
    }
    let previous = base;
    const contract = buildResumeCompatibility(base);
    for (const auto_compact of [
      { mode: 'default' }, { mode: 'window', window_tokens: 400_000 },
      { mode: 'window', window_tokens: 600_000 }, { mode: 'off' },
    ] as const) {
      const next = clone(base);
      next.runtime.auto_compact = auto_compact;
      next.runtime.swarm = { role: 'coordinator', depth: 0, unattended: false, worktree_jailed_writes: false };
      rehash(next);
      next.resume_compatibility = buildResumeCompatibility(next);
      assert.deepEqual(next.resume_compatibility, contract);
      assert.notEqual(previous.runtime_hash, next.runtime_hash);
      assert.equal(compareRuntimeCompatibility(previous, next).compatible, true);
      assert.equal(compareRuntimeCompatibility(next, base).compatible, true);
      previous = next;
    }
    const corrupt = clone(previous);
    corrupt.runtime.auto_compact = { mode: 'default' };
    assert.equal(compareRuntimeCompatibility(previous, corrupt).reason, 'INVALID_RUNTIME_SNAPSHOT');
    corrupt.runtime.auto_compact = { mode: 'window', window_tokens: 1 };
    assert.throws(() => buildResumeCompatibility(rehash(corrupt)));
  }
});

test('legacy sessions without an Agent profile preserve nullish compatibility', () => {
  assert.equal(compareRuntimeCompatibility(null, undefined).compatible, true);
  assert.equal(compareRuntimeCompatibility(undefined, null).compatible, true);
  assert.equal(compareRuntimeCompatibility(undefined, undefined).compatible, true);
  assert.equal(compareRuntimeCompatibility(null, snapshot()).compatible, false);
});

test('Claude managed upgrades preserve local and remote native context across stable/version paths', () => {
  for (const [oldPath, nextPath, remote] of [
    ['C:/Users/dev/.local/share/claude/versions/2.1.308.exe','C:/Users/dev/.local/bin/claude.exe',false],
    ['/home/dev/.local/share/claude/versions/2.1.308','/home/dev/.local/bin/claude',true],
    ['/Users/dev/.local/share/claude/versions/2.1.308','/Users/dev/.local/share/claude/versions/2.1.311',false],
  ] as const) {
    const before=snapshot('claude',{executable:oldPath}), after=snapshot('claude',{executable:nextPath});
    if(remote) for(const value of [before,after]) {value.node_id='remote';value.node_runtime_hash=pin('f');rehash(value);}
    const history=JSON.stringify(before); before.resume_compatibility=buildResumeCompatibility(before);
    after.resume_compatibility=buildResumeCompatibility(after);
    assert.equal(compareRuntimeCompatibility(before,after).compatible,true);
    const {resume_compatibility:_,...original}=before;
    assert.equal(JSON.stringify(original),history,'historical launch binding is immutable');
    assert.notEqual(before.runtime_hash,after.runtime_hash,'exact historical hashes remain distinct');
  }
});

test('Claude launcher migration does not conceal changed account, node, provider, arguments or custom binaries', () => {
  const before=snapshot('claude',{executable:'/home/dev/.local/share/claude/versions/2.1.308',native_config:{kind:'claude',config_dir:'/home/dev/.claude'}});
  const after=snapshot('claude',{executable:'/home/dev/.local/bin/claude',native_config:{kind:'claude',config_dir:'/home/dev/.claude'}});
  for(const change of [
    {executable:'/home/other/.local/bin/claude'},
    {executable:'/opt/custom/claude'},
    {executable_args:['--wrapper']},
    {runtime:{...after.runtime,native_config:{kind:'claude',config_dir:'/home/dev/another-account'}}},
    {runtime:{...after.runtime,environment_keys:['DIFFERENT_TOKEN']}},
    {node_id:'remote',node_runtime_hash:pin('d')},
    {provider:'codex'},
    {model:'another-model'},
  ]) {
    const candidate=rehash({...clone(after),...change} as AgentRuntimeSnapshot);
    assert.equal(compareRuntimeCompatibility(before,candidate).compatible,false,JSON.stringify(change));
  }
  const wrappedBefore=rehash({...clone(before),executable_args:['--wrapper']});
  const wrappedAfter=rehash({...clone(after),executable_args:['--wrapper']});
  assert.equal(compareRuntimeCompatibility(wrappedBefore,wrappedAfter).compatible,false);
  const tampered={...before,executable:'/home/dev/.local/bin/claude'};
  assert.equal(compareRuntimeCompatibility(tampered,after).reason,'INVALID_RUNTIME_SNAPSHOT');
});

test('legacy persisted snapshots compare across JSON omissions and carry a separate versioned contract', () => {
  for (const provider of ['claude', 'codex', 'dsh'] as const) {
    const before = snapshot(provider);
    const after = snapshot(provider);
    after.resume_compatibility = buildResumeCompatibility(after);
    assert.equal(after.resume_compatibility.version, 1);
    assert.equal(compareRuntimeCompatibility(before, after).compatible, true);
    assert.equal(compareRuntimeCompatibility(after, clone(after)).compatible, true);
    assert.equal(before.runtime_hash, after.runtime_hash);
  }
});

test('explicit legacy defaults and object ordering do not break semantic compatibility', () => {
  const legacy = snapshot();
  delete (legacy.runtime as any).web_search;
  delete (legacy.runtime as any).environment_keys;
  rehash(legacy);
  const current = snapshot();
  current.runtime = { ...current.runtime, environment_keys: [], web_search: 'disabled' };
  assert.equal(compareRuntimeCompatibility(legacy, current).compatible, true);
  assert.equal(
    buildResumeCompatibility(legacy).binding_hash,
    buildResumeCompatibility(current).binding_hash,
  );
});

test('display information and profile revision do not invalidate an identical execution binding', () => {
  const previous = snapshot(),
    current = clone(previous);
  current.profile_revision = 99;
  (current as any).title = 'A new title';
  current.support.tools = 'adapter_implemented';
  assert.equal(compareRuntimeCompatibility(previous, current).compatible, true);
});

test('environment order is normalized, but changing references remains incompatible', () => {
  const before = snapshot('claude', { environment_keys: ['FIRST_API_KEY', 'SECOND_API_KEY'] });
  const after = snapshot('claude', { environment_keys: ['SECOND_API_KEY', 'FIRST_API_KEY'] });
  assert.equal(compareRuntimeCompatibility(before, after).compatible, true);
  const changed = snapshot('claude', { environment_keys: ['FIRST_API_KEY', 'OTHER_API_KEY'] });
  assert.deepEqual(compareRuntimeCompatibility(before, changed).changed_fields, [
    'runtime.environment_keys',
  ]);
});

test('model and reasoning changes require the existing explicit inference permission', () => {
  const before = snapshot('codex', { model: 'first', reasoning_effort: 'low' });
  const after = snapshot('codex', { model: 'second', reasoning_effort: 'high' });
  assert.equal(compareRuntimeCompatibility(before, after).compatible, false);
  assert.equal(
    compareRuntimeCompatibility(before, after, { allowInferenceChange: true }).compatible,
    true,
  );
});

test('actual provider, executable, script, policy, account, node and profile changes are never defaults', () => {
  const before = snapshot('codex', { native_config: { kind: 'codex', home: 'C:/accounts/one' } });
  const alterations = [
    snapshot('codex', {
      executable: 'D:/another/codex.exe',
      native_config: { kind: 'codex', home: 'C:/accounts/one' },
    }),
    snapshot('codex', {
      executable_args: ['C:/wrapper.js'],
      native_config: { kind: 'codex', home: 'C:/accounts/one' },
    }),
    snapshot('codex', {
      web_search: 'live',
      native_config: { kind: 'codex', home: 'C:/accounts/one' },
    }),
    snapshot('codex', { native_config: { kind: 'codex', home: 'C:/accounts/two' } }),
    snapshot('claude'),
    snapshot('codex', {
      id: 'another-profile',
      native_config: { kind: 'codex', home: 'C:/accounts/one' },
    }),
  ];
  for (const current of alterations)
    assert.equal(
      compareRuntimeCompatibility(before, current, { allowInferenceChange: true }).compatible,
      false,
    );
  const remote = clone(before);
  remote.node_id = 'remote';
  remote.node_runtime_hash = pin('b');
  rehash(remote);
  assert.equal(compareRuntimeCompatibility(before, remote).compatible, false);
  const anotherServer = clone(remote);
  anotherServer.node_runtime_hash = pin('c');
  rehash(anotherServer);
  assert.equal(compareRuntimeCompatibility(remote, anotherServer).compatible, false);
});

test('unknown runtime fields and future compatibility versions require an explicit migration', () => {
  const previous = snapshot(),
    unknownField = clone(previous);
  (unknownField.runtime as any).allow_arbitrary_tools = true;
  rehash(unknownField);
  assert.equal(
    compareRuntimeCompatibility(previous, unknownField).reason,
    'UNSUPPORTED_COMPATIBILITY_VERSION',
  );
  const future = clone(previous);
  (future as any).resume_compatibility = { version: 2, binding_hash: pin('f') };
  assert.equal(
    compareRuntimeCompatibility(previous, future).reason,
    'UNSUPPORTED_COMPATIBILITY_VERSION',
  );
  const unknownNative = snapshot('codex', {
    native_config: { kind: 'codex', home: 'C:/accounts/one' },
  });
  (unknownNative.runtime.native_config as any).new_permission = true;
  rehash(unknownNative);
  assert.equal(compareRuntimeCompatibility(unknownNative, unknownNative).compatible, false);
});

test('a stored hash cannot conceal modified runtime fields or a forged semantic contract', () => {
  const previous = snapshot(),
    changed = clone(previous);
  changed.runtime.web_search = 'live';
  assert.equal(compareRuntimeCompatibility(previous, changed).reason, 'INVALID_RUNTIME_SNAPSHOT');
  const corrupted = clone(previous);
  corrupted.resume_compatibility = { version: 1, binding_hash: pin('0') };
  assert.equal(compareRuntimeCompatibility(previous, corrupted).reason, 'INVALID_RUNTIME_SNAPSHOT');
});

test('only DSH pin or credential-catalog changes can request asynchronous semantic evidence', () => {
  const previous = snapshot('dsh');
  const current = snapshot('dsh', {
    environment_keys: ['ROUTE_API_KEY', 'UNUSED_API_KEY'],
    native_config: {
      kind: 'dsh',
      home: 'C:/fixture/.dsh',
      profile: 'web',
      provider: 'route',
      provider_sha256: pin('b'),
      catalog_sha256: pin('e'),
    },
  });
  assert.equal(
    compareRuntimeCompatibility(previous, current, { allowInferenceChange: true }).reason,
    'DSH_EVIDENCE_REQUIRED',
  );
  current.executable = 'C:/other.exe';
  rehash(current);
  assert.equal(compareRuntimeCompatibility(previous, current).reason, 'RUNTIME_CHANGED');
});

test('verified selected DSH route ignores unused catalog growth and retains the old snapshot', () => {
  const previous = snapshot('dsh');
  const current = snapshot('dsh', {
    environment_keys: ['ROUTE_API_KEY', 'UNUSED_API_KEY'],
    native_config: {
      kind: 'dsh',
      home: 'C:/fixture/.dsh',
      profile: 'web',
      provider: 'route',
      provider_sha256: pin('b'),
      catalog_sha256: pin('e'),
    },
  });
  const before = clone(previous),
    after = clone(current);
  const dshEvidence = {
    previous: evidence(previous, { source: 'legacy_pin' }),
    current: evidence(current),
  };
  assert.equal(compareRuntimeCompatibility(previous, current, { dshEvidence }).compatible, true);
  previous.resume_compatibility = buildResumeCompatibility(previous, dshEvidence.previous);
  current.resume_compatibility = buildResumeCompatibility(current, dshEvidence.current);
  assert.equal(
    previous.resume_compatibility.binding_hash,
    current.resume_compatibility.binding_hash,
  );
  assert.equal(compareRuntimeCompatibility(previous, current).compatible, true);
  delete previous.resume_compatibility;
  delete current.resume_compatibility;
  assert.deepEqual(previous, before);
  assert.deepEqual(current, after);
});

test('DSH endpoint, route, account-reference and selected-model changes remain meaningful', () => {
  const before = snapshot('dsh'),
    after = clone(before);
  const original = evidence(before);
  for (const changed of [
    { connection_hash: pin('e') },
    { model_hash: pin('e') },
    { effective_environment_keys: [] },
  ]) {
    const result = compareRuntimeCompatibility(before, after, {
      allowInferenceChange: true,
      dshEvidence: { previous: original, current: evidence(after, changed) },
    });
    assert.equal(result.compatible, false);
  }
  after.runtime.model_provider = 'other';
  rehash(after);
  assert.equal(
    compareRuntimeCompatibility(before, after, { allowInferenceChange: true }).reason,
    'DSH_EVIDENCE_REQUIRED',
  );
  assert.equal(
    compareRuntimeCompatibility(before, after, {
      allowInferenceChange: true,
      dshEvidence: { previous: original, current: evidence(after, { route: 'other' }) },
    }).compatible,
    false,
  );
});

test('DSH explicit model changes can vary model metadata only when the same connection is proven', () => {
  const before = snapshot('dsh', { model: 'one', reasoning_effort: 'low' });
  const after = snapshot('dsh', { model: 'two', reasoning_effort: 'high' });
  const dshEvidence = {
    previous: evidence(before),
    current: evidence(after, { model_hash: pin('e') }),
  };
  assert.equal(compareRuntimeCompatibility(before, after, { dshEvidence }).compatible, false);
  assert.equal(
    compareRuntimeCompatibility(before, after, { dshEvidence, allowInferenceChange: true })
      .compatible,
    true,
  );
});

test('DSH evidence cannot be replayed against another runtime, source or unselected environment reference', () => {
  const before = snapshot('dsh'),
    after = clone(before);
  for (const value of [
    evidence(after, { snapshot_hash: pin('f') }),
    evidence(after, { route: 'other' }),
    evidence(after, { model: 'other' }),
    evidence(after, { effective_environment_keys: ['NOT_SELECTED'] }),
  ])
    assert.equal(
      compareRuntimeCompatibility(before, after, {
        dshEvidence: { previous: evidence(before), current: value },
      }).reason,
      'INVALID_DSH_EVIDENCE',
    );
});

test('DSH native profile default is a migration while native homes and controlled homes remain pinned', () => {
  const before = snapshot('dsh');
  const after = clone(before);
  delete (after.runtime.native_config as any).profile;
  rehash(after);
  assert.equal(compareRuntimeCompatibility(before, after).compatible, true);
  const changed = clone(after);
  changed.runtime.dsh!.home = 'C:/another-controlled';
  rehash(changed);
  assert.equal(compareRuntimeCompatibility(before, changed).reason, 'RUNTIME_CHANGED');
  const changedNative = clone(after);
  (changedNative.runtime.native_config as any).home = 'C:/another-account';
  rehash(changedNative);
  assert.equal(compareRuntimeCompatibility(before, changedNative).reason, 'RUNTIME_CHANGED');
});

test('an implicit DSH base route and the same explicit route represent the same execution choice', () => {
  const before = snapshot('dsh');
  delete before.runtime.model_provider;
  rehash(before);
  const after = snapshot('dsh');
  assert.equal(compareRuntimeCompatibility(before, after).compatible, true);
  assert.equal(
    buildResumeCompatibility(before).binding_hash,
    buildResumeCompatibility(after).binding_hash,
  );
});

function providerMigration() {
  const environment_keys = ['ROUTE_API_KEY', 'OTHER_API_KEY'];
  const previous = snapshot('dsh', { environment_keys });
  const current = snapshot('dsh', {
    environment_keys: [...environment_keys].reverse(),
    model: 'new-model', model_provider: 'other', reasoning_effort: 'high',
    native_config: {kind:'dsh',home:'C:/fixture/.dsh',profile:'web',provider:'other',provider_sha256:pin('b')},
    dsh: {home:'C:/fixture/controlled',profile:'crossnode',provider:'other',patches:[]},
  });
  const dshEvidence = {previous:evidence(previous), current:evidence(current, {
    connection_hash:pin('e'), model_hash:pin('f'), effective_environment_keys:['OTHER_API_KEY'],
  })};
  return {previous,current,dshEvidence};
}

test('a provider migration needs the explicit selected route rather than inherited inference defaults', () => {
  const {previous,current,dshEvidence} = providerMigration();
  for (const route of [undefined, null, '', 'route', 'unrelated'])
    assert.equal(explicitDshProviderChange(previous,current,route),false);
  assert.equal(explicitDshProviderChange(previous,current,'other'),true);
  assert.equal(explicitDshProviderChange(previous,previous,'route'),false);
  assert.equal(compareRuntimeCompatibility(previous,current,{allowInferenceChange:true,dshEvidence}).compatible,false);
  assert.equal(compareRuntimeCompatibility(previous,current,{allowProviderChange:true,dshEvidence}).compatible,false);
});

test('explicit DSH route changes require asynchronous pinned evidence before preserving native context', () => {
  const {previous,current,dshEvidence} = providerMigration();
  const before=clone(previous), after=clone(current);
  const options = {allowInferenceChange:true,allowProviderChange:true};
  assert.equal(compareRuntimeCompatibility(previous,current,options).reason,'DSH_EVIDENCE_REQUIRED');
  assert.equal(compareRuntimeCompatibility(previous,current,{...options,dshEvidence}).compatible,true);
  previous.resume_compatibility=buildResumeCompatibility(previous,dshEvidence.previous);
  current.resume_compatibility=buildResumeCompatibility(current,dshEvidence.current);
  assert.equal(compareRuntimeCompatibility(previous,current,options).compatible,true);
  delete previous.resume_compatibility;delete current.resume_compatibility;
  assert.deepEqual(previous,before);assert.deepEqual(current,after);
});

test('provider migration permission does not weaken same-route endpoint and account drift checks', () => {
  const previous=snapshot('dsh'), current=clone(previous);
  const options={allowInferenceChange:true,allowProviderChange:true};
  for(const change of [{connection_hash:pin('e')},{effective_environment_keys:[]},{model_hash:pin('f')}])
    assert.equal(compareRuntimeCompatibility(previous,current,{...options,
      dshEvidence:{previous:evidence(previous),current:evidence(current,change)}}).compatible,false);
});

test('explicit route migration retains harness, project runtime, home and environment reference bindings', () => {
  const {previous,current} = providerMigration();
  const options={allowInferenceChange:true,allowProviderChange:true};
  const changed=[clone(current),clone(current),clone(current),clone(current),clone(current),clone(current)];
  changed[0].profile_id='another-profile';
  changed[1].executable='C:/another/cli.exe';
  changed[2].runtime.dsh!.home='C:/another-controlled';
  (changed[3].runtime.native_config as any).home='C:/another-account-home';
  (changed[4].runtime.native_config as any).profile='another-profile';
  changed[5].runtime.environment_keys.push('EXTRA_REFERENCE');
  for(const value of changed)
    assert.equal(compareRuntimeCompatibility(previous,rehash(value),options).reason,'RUNTIME_CHANGED');
});

test('route migration evidence must still bind the selected route, model and immutable snapshots', () => {
  const {previous,current,dshEvidence} = providerMigration();
  const options={allowInferenceChange:true,allowProviderChange:true};
  for(const changed of [{route:'not-selected'},{model:'not-selected'},{snapshot_hash:pin('0')},
    {effective_environment_keys:['UNAUTHORIZED_KEY']}])
    assert.equal(compareRuntimeCompatibility(previous,current,{...options,
      dshEvidence:{previous:dshEvidence.previous,current:{...dshEvidence.current,...changed}}}).reason,'INVALID_DSH_EVIDENCE');
});

test('Antigravity implicit app directory matches its saved default after verifying both original contracts', () => {
  const profile = (app?: string, home = 'C:/fixture/.gemini') => {
    const value = snapshot('antigravity', { native_config: {
      kind: 'antigravity', gemini_dir: home, ...(app ? { app_data_dir: app } : {}),
    } });
    value.resume_compatibility = buildResumeCompatibility(value);
    return value;
  };
  const legacy = profile(), saved = profile('crossnode');
  saved.profile_revision++;
  const original = clone(legacy);
  assert.equal(compareRuntimeCompatibility(legacy, saved).compatible, true);
  assert.equal(compareRuntimeCompatibility(saved, profile()).compatible, true);
  assert.deepEqual(legacy, original);
  assert.equal(compareRuntimeCompatibility(legacy, profile('other')).reason, 'RUNTIME_CHANGED');
  assert.equal(compareRuntimeCompatibility(legacy, profile('crossnode', 'C:/other')).reason, 'RUNTIME_CHANGED');
  const forged = { ...saved, resume_compatibility: legacy.resume_compatibility };
  assert.equal(compareRuntimeCompatibility(legacy, forged).reason, 'INVALID_RUNTIME_SNAPSHOT');
});

test('Antigravity subagent_policy is accepted in v1 runtime compatibility and treated as an inference option on resume', () => {
  const baseline = snapshot('antigravity');
  const off = snapshot('antigravity', { subagent_policy: 'off' });
  const balanced = snapshot('antigravity', { subagent_policy: 'balanced' });
  const aggressive = snapshot('antigravity', { subagent_policy: 'aggressive' });
  for (const item of [baseline, off, balanced, aggressive]) {
    item.resume_compatibility = buildResumeCompatibility(item);
    assert.equal(compareRuntimeCompatibility(item, item).compatible, true);
  }
  for (const next of [off, balanced, aggressive]) {
    assert.deepEqual(
      compareRuntimeCompatibility(baseline, next, { allowInferenceChange: true }),
      { compatible: true, reason: 'COMPATIBLE', changed_fields: [] },
    );
    assert.deepEqual(
      compareRuntimeCompatibility(off, next, { allowInferenceChange: true }),
      { compatible: true, reason: 'COMPATIBLE', changed_fields: [] },
    );
  }
  const strictDiff = compareRuntimeCompatibility(baseline, aggressive, { allowInferenceChange: false });
  assert.equal(strictDiff.compatible, false);
  assert.equal(strictDiff.reason, 'RUNTIME_CHANGED');
  assert.deepEqual(strictDiff.changed_fields, ['runtime.subagent_policy']);
});
