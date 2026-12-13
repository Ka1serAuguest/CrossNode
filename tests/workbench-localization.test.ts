import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import { WorkbenchPreferences } from '../packages/coordinator/src/preferences.ts';
import { procedures } from '../packages/coordinator/src/contracts.ts';
import { setLocale, normalizeLocale, t as tr, liveMessages } from '../packages/workbench/src/lib-i18n.ts';
import { errorHint, localizeBackendErrorMessage, sessionStatus } from '../packages/workbench/src/lib-labels.ts';
import { agentLabels } from '../packages/workbench/src/lib-agent-localization.ts';
import { describeKnownSlashCommand } from '../packages/workbench/src/lib-composer-slash.ts';
import { formatTurnNavBarHeading } from '../packages/workbench/src/lib-turn-navigator.ts';
import { resolveAntigravityEffortSelection, resolveAntigravityModelSelection } from '../packages/workbench/src/lib-native-controls.ts';

test('locale preference persists across database restart and validates supported languages', async t => {
 const base=await fs.mkdtemp(path.join(os.tmpdir(),'crossnode-locale-'));const file=path.join(base,'preferences.sqlite');
 t.after(async()=>{const resolved=await fs.realpath(base);assert.ok(path.basename(resolved).startsWith('crossnode-locale-'));assert.equal(path.dirname(resolved),await fs.realpath(os.tmpdir()));await fs.rm(resolved,{recursive:true});});
 let db=new DatabaseSync(file);let prefs=new WorkbenchPreferences(db);
 assert.deepEqual(prefs.get(),{locale:'zh-CN',last_route:null,notify_mode:'background',notify_approvals:true,memory_enabled:true,usage_limit_auto_continue:true,interleaved_progress_commentary:false,swarm_auto_bootstrap:'on_user_request',reply_font_style:'serif',local_font_family:null,ui_font_family:null,mono_font_family:null});prefs.set('en');db.close();
 db=new DatabaseSync(file);prefs=new WorkbenchPreferences(db);assert.deepEqual(prefs.get(),{locale:'en',last_route:null,notify_mode:'background',notify_approvals:true,memory_enabled:true,usage_limit_auto_continue:true,interleaved_progress_commentary:false,swarm_auto_bootstrap:'on_user_request',reply_font_style:'serif',local_font_family:null,ui_font_family:null,mono_font_family:null});prefs.set('zh-TW');db.close();
 db=new DatabaseSync(file);prefs=new WorkbenchPreferences(db);assert.deepEqual(prefs.get(),{locale:'zh-TW',last_route:null,notify_mode:'background',notify_approvals:true,memory_enabled:true,usage_limit_auto_continue:true,interleaved_progress_commentary:false,swarm_auto_bootstrap:'on_user_request',reply_font_style:'serif',local_font_family:null,ui_font_family:null,mono_font_family:null});prefs.set('zh-CN');db.close();
 assert.equal(procedures['system.preferences.set'].safeParse({locale:'zh-TW'}).success,true);
 assert.equal(procedures['system.preferences.set'].safeParse({locale:'fr'}).success,false);
 assert.equal(procedures['system.preferences.set'].safeParse({locale:'en',model:'changed'}).success,false);
});

test('lazy app labels and placeholders switch both ways without translating interpolation values',async()=>{
 const items=liveMessages(()=>[{label:tr('设置','Settings')}]);
 assert.equal(Array.isArray(items),true);
 setLocale('zh-CN');assert.equal(items.map(x=>x.label).join(','),'设置');assert.equal(sessionStatus.running[0],'运行中');
 setLocale('en');assert.equal(items.map(x=>x.label).join(','),'Settings');assert.equal(sessionStatus.running[0],'Running');assert.match(errorHint.NOT_FOUND,/not found/);
 assert.equal(JSON.stringify(items),'[{"label":"Settings"}]');
 assert.deepEqual(Object.keys(items),['0']);
 assert.equal(tr('名称：{name}','Name: {name}',{name:'设置 $& <xml>'}),'Name: 设置 $& <xml>');
 await setLocale('zh-TW');
 assert.equal(items.map(x=>x.label).join(','),'設定');
 assert.equal(sessionStatus.running[0],'執行中');
 assert.equal(tr('名称：{name}','Name: {name}',{name:'设置 $& <xml>'}),'名稱：设置 $& <xml>');
 assert.equal(tr('默认权限','Default permission'),'預設權限');
 assert.equal(tr('账号与回收站','Account & Trash'),'帳號與資源回收筒');
 assert.equal(tr('剪贴板 · 只读 · 超时 · 退出登录','Clipboard · Read-only · Timeout · Sign out'),'剪貼簿 · 唯讀 · 逾時 · 登出');
 assert.equal(tr('刷新本地节点终端端口','Refresh local node terminal port'),'重新整理本機節點終端機連接埠');
 assert.equal(localizeBackendErrorMessage('UNKNOWN','未检测到本地凭证，连接超时'),'未偵測到本機憑證，連線逾時');
 const labels=agentLabels({name:'名称',custom:'测试回退'});
 assert.equal(labels.name,'名稱');
 assert.equal(labels.custom,'測試回退');
 assert.equal(describeKnownSlashCommand('compact','zh-TW'),'壓縮目前會話上下文以釋放視窗空間');
 assert.equal(formatTurnNavBarHeading([{id:'1',index:1,preview:''},{id:'2',index:2,preview:''}],'zh-TW'),'第 1 - 2 輪');
 assert.equal(normalizeLocale('zh-Hant-TW'),'zh-TW');
 assert.equal(normalizeLocale('zh-HK'),'zh-TW');
 assert.equal(resolveAntigravityModelSelection('預設',null,null).ok,true);
 assert.equal(resolveAntigravityEffortSelection('關閉',null,null).ok,true);
 setLocale('zh-CN');assert.equal(sessionStatus.running[0],'运行中');
});

test('legacy title preferences are ignored and cannot be enabled through the API', () => {
 const db=new DatabaseSync(':memory:');
 try {
  const prefs=new WorkbenchPreferences(db);
  db.prepare('INSERT INTO workbench_preferences(key,value) VALUES(?,?)').run('smart_titles','1');
  assert.equal('smart_titles' in prefs.get(),false);
  assert.equal(procedures['system.preferences.set'].safeParse({smart_titles:true}).success,false);
  const route={project_id:'project-a',view:'sessions' as const,item:'chat-a'};
  assert.deepEqual(prefs.set('en',route,'always',false),{
   locale:'en',last_route:route,notify_mode:'always',notify_approvals:false,memory_enabled:true,usage_limit_auto_continue:true,interleaved_progress_commentary:false,swarm_auto_bootstrap:'on_user_request',reply_font_style:'serif',local_font_family:null,ui_font_family:null,mono_font_family:null,
  });
  assert.equal(db.prepare('SELECT value FROM workbench_preferences WHERE key=?').get('smart_titles')?.value,'1');
 } finally { db.close(); }
});
