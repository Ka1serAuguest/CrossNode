import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { testBrowser } from './helpers/browser.ts';
import { procedures } from '../packages/coordinator/src/contracts.ts';
import { dispatchManagementProcedure } from '../packages/coordinator/src/backend-dispatch.ts';
import type { Backend } from '../packages/coordinator/src/backend.ts';
import { WorkbenchPreferences } from '../packages/coordinator/src/preferences.ts';

test('wrap defaults remain optional on older preferences, patches preserve all other selections', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const preferences = new WorkbenchPreferences(db);
    const backend = { preferences } as unknown as Backend;
    assert.equal(preferences.get().word_wrap, undefined);
    for (const patch of [{ file: false, tools: true }, { markdown: true }, { diff: true }, { tools: false }]) {
      const parsed = procedures['system.preferences.set'].parse({ word_wrap: patch });
      await dispatchManagementProcedure(backend, 'system.preferences.set', parsed);
    }
    assert.deepEqual(new WorkbenchPreferences(db).get().word_wrap,
      { file: false, tools: false, markdown: true, diff: true });
    assert.equal(procedures['system.preferences.set'].safeParse({word_wrap:{file:'false'}}).success, false);
    assert.equal(procedures['system.preferences.set'].safeParse({word_wrap:{}}).success, false);
  } finally { db.close(); }
});

test('word wrap fits a split pane, preserves copied source and isolates overrides across scopes and windows', async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const result = await build({
    stdin: { resolveDir: process.cwd() + '/packages/workbench/src', loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import {useState} from 'react';
      import './styles.css';
      import './styles-chat.css';
      import './styles-changes-summary.css';
      import './styles-overview.css';
      import './styles-external-approvals.css';
      import './styles-word-wrap.css';
      import './styles-file-viewer.css';
      import {CodeBlock} from './ui-markdown.tsx';
      import {FilePane} from './ui-file-viewer.tsx';
      import {StepViewBody} from './ui-step-detail.tsx';
      import {WordWrapSettings, WrapRegion} from './ui-word-wrap.tsx';
      import {client} from './lib-api.ts';
      import {MinimaxPlanHelp} from './ui-minimax-plan.tsx';
      const code = '    '+ 'w'.repeat(220);
      window.patches=[];
      client.call=async (method,params)=>{
        if(method==='files.preview')return {kind:'text',path:params.path,content:code,language:'js'};
        if(method==='system.preferences.set') window.patches.push(params.word_wrap);
        return {};
      };
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async s=>window.copied=s}});
      function App(){
        const [path,setPath]=useState('a.js');
        return <div style={{width:246}}>
          <CodeBlock code={code} lang="json" />
          <CodeBlock code={code} lang="js" />
          <div className="step-detail">
            <StepViewBody view={{kind:'read',files:[{path:'a.ts',text:code+'\\nshort\\nlast',start:1}]}}/>
            <StepViewBody view={{kind:'read',files:[{path:'b.ts',text:code}]}}/>
            <StepViewBody view={{kind:'search',groups:[{path:'matches.ts',lines:[{line:12,text:code}]}]}}/>
            <StepViewBody view={{kind:'search',groups:[],text:code}}/>
          </div>
          <WrapRegion>
            <pre className="conversation-change-diff"><span className="conversation-change-diff-line"><span className="conversation-change-line-number">1</span><code>{code}</code></span></pre>
            <pre className="git-commit-diff-pre"><span className="git-commit-diff-line"><span className="git-commit-diff-num">2</span><code>{code}</code></span></pre>
            <pre className="worktree-diff-pre"><div>{code}</div></pre>
            <div className="external-approval-diff-well"><pre className="external-approval-diff-code"><code><span className="external-approval-diff-line">{code}</span></code></pre></div>
            <input id="edit"/>
            <div className="xterm" tabIndex={0}>Terminal</div>
          </WrapRegion>
          <button id="next" onClick={()=>setPath('b.js')}>Next</button>
          <div style={{height:300}}><FilePane key={path} projectId="test" fileRef={{path}} actions={{}} onOpenWeb={()=>{}}/></div>
          <WordWrapSettings />
          <MinimaxPlanHelp />
        </div>
      }
      createRoot(document.getElementById('root')).render(<App/>);
    ` },
    target: 'es2022', format:'esm', outdir:'memory', write:false, bundle:true, jsx:'automatic',
    loader:{'.woff':'empty','.woff2':'empty','.svg':'empty','.png':'empty','.jpg':'empty','.webp':'empty','.mp4':'empty'},
  });
  const context = await browser.newContext();
  const pages = await Promise.all([context.newPage(), context.newPage()]);
  const errors: string[] = [];
  await context.route('http://127.0.0.1/**', route => {
    const url = route.request().url();
    const asset = result.outputFiles.find(file=>url.endsWith(file.path.split(/[\\/]/).at(-1)!));
    return route.fulfill(asset ? {contentType:url.endsWith('.css')?'text/css':'text/javascript',body:Buffer.from(asset.contents)}
      : {contentType:'text/html',body:'<!doctype html><link rel="stylesheet" href="/stdin.css"><div id="root"></div><script type="module" src="/stdin.js"></script>'});
  });
  for(const page of pages){
    page.on('pageerror', e=>errors.push(e.message));
    await page.goto('http://127.0.0.1/');
    assert.deepEqual(errors, []);
    await page.locator('.file-pane [aria-keyshortcuts]').waitFor();
  }
  const [page, other] = pages;
  const code = page.locator('.md-pre').first();
  const overflow = (selector:string) => page.locator(selector).evaluateAll(nodes => nodes.map(el=>el.scrollWidth > el.clientWidth + 1));
  assert.deepEqual(await overflow('.md-pre pre'), [true,true]);
  await code.locator('pre').press('Alt+z');
  assert.deepEqual(await overflow('.md-pre pre'), [false,true]);
  await code.locator('.md-pre-copy').click();
  assert.equal(await page.evaluate(()=>Reflect.get(window,'copied')), '    '+'w'.repeat(220));
  await code.locator('.wrap-toggle').click();
  assert.deepEqual(await overflow('.md-pre pre'), [true,true]);
  const results = page.locator('.step-view .wrap-toggle');
  assert.equal(await results.count(),3);
  for (const button of await results.all()) await button.click();
  assert.deepEqual(await overflow('.step-results'), [false,false,false]);
  const heights = await page.locator('.step-lines').first().locator('.step-line-row').evaluateAll(rows =>
    rows.map(el=>[el.clientHeight,parseFloat(getComputedStyle(el).lineHeight)]));
  assert.ok(heights[0]![0]! > heights[0]![1]!);
  assert.ok(Math.abs(heights[1]![0]! - heights[1]![1]!) < 1);
  await page.locator('.wrap-region .wrap-toggle').click();
  for (const selector of ['#edit','.xterm']) await page.locator(selector).press('Alt+z');
  assert.deepEqual(await overflow('.conversation-change-diff,.git-commit-diff-pre,.worktree-diff-pre,.external-approval-diff-well'),[false,false,false,false]);
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,'patches')),[]);
  await page.locator('.file-pane [aria-keyshortcuts]').click();
  await other.locator('.file-pane [aria-keyshortcuts][aria-pressed="false"]').waitFor();
  await page.locator('#next').click();
  await page.locator('.file-pane [aria-keyshortcuts][aria-pressed="false"]').waitFor();
  await page.locator('[role=switch]').first().click();
  await other.locator('.md-pre[data-wrap-enabled=true]').first().waitFor();
  assert.deepEqual(await page.evaluate(()=>Reflect.get(window,'patches')),[{file:false},{markdown:true}]);
  await page.reload();
  await page.locator('.file-pane [aria-keyshortcuts][aria-pressed="false"]').waitFor();
  assert.deepEqual(await overflow('.md-pre pre'), [false,false]);
  await page.locator('.agents-disclosure summary').click();
  await page.locator('.agents-disclosure button').first().click();
  assert.equal(await page.evaluate(()=>Reflect.get(window,'copied')), 'CROSSNODE_MINIMAX_CN_QUOTA_KEY');
  assert.deepEqual(errors, []);
  await context.close();
});
