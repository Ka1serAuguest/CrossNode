import {test} from 'node:test';
import assert from 'node:assert/strict';
import {claudeModesPatch, nativePermissionPatch, selectedNativePermission, type NativeControlCapabilities} from '../packages/workbench/src/lib-native-controls.ts';

const functions:NativeControlCapabilities['functions']={
  plan:{supported:true,implementation:'native'},
  goal:{supported:true,implementation:'crossnode'},
  compact:{supported:true,implementation:'native'},
};
const claude:NativeControlCapabilities={provider:'claude',functions,permissions:[
  {id:'manual',label:'Manual',description:'',available:true,legacy_mode:'ask',controls:{provider:'claude',permission_mode:'default'}},
  {id:'plan',label:'Plan',description:'',available:true,legacy_mode:'read_only',controls:{provider:'claude',permission_mode:'plan'}},
  {id:'bypass',label:'Bypass permissions',description:'',available:true,legacy_mode:'full_access',controls:{provider:'claude',permission_mode:'bypassPermissions'}},
]};

test('Claude plan overlay selects Plan while keeping the saved execution permission for exit',()=>{
  const saved={provider:'claude' as const,permission_mode:'bypassPermissions'};
  assert.equal(selectedNativePermission(claude,saved,'plan')?.id,'plan');
  assert.equal(selectedNativePermission(claude,saved,'default')?.id,'bypass');
  assert.equal(saved.permission_mode,'bypassPermissions');
});

test('native permissions never infer a default for unknown capabilities or another agent',()=>{
  assert.equal(selectedNativePermission(undefined,{permission_mode:'default'}),undefined);
  assert.equal(selectedNativePermission(claude,undefined),undefined);
  assert.equal(selectedNativePermission(claude,{permission_mode:'future-mode'}),undefined);
  assert.equal(selectedNativePermission(claude,{provider:'dsh',permission_mode:'default'}),undefined);
});

test('Codex approval and sandbox dimensions both determine the displayed selection',()=>{
  const codex:NativeControlCapabilities={provider:'codex',functions,permissions:[
    {id:'ask',label:'Ask',description:'',available:true,legacy_mode:'ask',controls:{provider:'codex',sandbox_mode:'workspace-write',approval_policy:'untrusted'}},
    {id:'request',label:'On request',description:'',available:true,legacy_mode:'auto',controls:{provider:'codex',sandbox_mode:'workspace-write',approval_policy:'on-request'}},
  ]};
  assert.equal(selectedNativePermission(codex,{provider:'codex',sandbox_mode:'workspace-write',approval_policy:'on-request'})?.id,'request');
  assert.equal(selectedNativePermission(codex,{provider:'codex',sandbox_mode:'danger-full-access',approval_policy:'on-request'}),undefined);
});

test('unavailable configured mode stays visible as selected without pretending it is supported',()=>{
  const unavailable={...claude,permissions:claude.permissions.map(option=>({...option,available:false}))};
  assert.equal(selectedNativePermission(unavailable,{provider:'claude',permission_mode:'default'})?.available,false);
});

test('selecting Plan through permissions preserves the same execution permission as slash Plan',()=>{
  const previous={native_controls:{provider:'claude' as const,permission_mode:'bypassPermissions'},authorization:{permission_mode:'full_access' as const,full_access_confirmed:true}};
  const patch=nativePermissionPatch(claude.permissions[1],previous);
  assert.deepEqual(patch,{...previous,work_mode:'plan'});
  const manual=nativePermissionPatch(claude.permissions[0],patch);
  assert.equal(manual.work_mode,'default');
  assert.equal(manual.native_controls.permission_mode,'default');
  assert.equal(manual.authorization.permission_mode,'ask');
  assert.equal(manual.authorization.full_access_confirmed,false);
});

test('Claude session modes stay preserved across permission switches and mode patches',()=>{
  const withModes = claudeModesPatch(
    {provider:'claude',permission_mode:'bypassPermissions'},
    {fast_mode:true,output_style:'Concise',advisor_model:'opus'},
  );
  assert.equal(selectedNativePermission(claude,withModes,'default')?.id,'bypass');
  const switched = nativePermissionPatch(claude.permissions[0],{
    native_controls:withModes,
    authorization:{permission_mode:'full_access',full_access_confirmed:true},
  });
  assert.equal(switched.native_controls.permission_mode,'default');
  assert.equal(switched.native_controls.fast_mode,true);
  assert.equal(switched.native_controls.output_style,'Concise');
  assert.equal(switched.native_controls.advisor_model,'opus');
  const cleared = claudeModesPatch(switched.native_controls,{fast_mode:null,advisor_model:'off'});
  assert.equal('fast_mode' in cleared,false);
  assert.equal(cleared.output_style,'Concise');
  assert.equal(cleared.advisor_model,'off');
});

test('persistent effort aliases preserve catalog selection and ordering', async () => {
  const { resolveAntigravityEffortSelection } = await import('../packages/workbench/src/lib-native-controls.ts');
  const { effortOrderRank } = await import('../packages/workbench/src/lib-effort-order.ts');
  for (const argument of ['持续', '持久', 'persistent']) {
    assert.deepEqual(resolveAntigravityEffortSelection(argument, null, null),
      { ok: true, effort: 'persistent', display: 'persistent' });
  }
  assert.equal(effortOrderRank('persistent'), 10);
});
