import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import path from 'node:path';
import {build} from 'esbuild';
import {testBrowser} from './helpers/browser.ts';

test('editing a legacy MCP definition removes per-call approval without changing transport or allowed tools',{timeout:30000},async t=>{
  const browser=await testBrowser(t);if(!browser)return;
  const source=path.resolve('packages/workbench/src').replaceAll('\\','/');
  const definition={id:'test-tools',kind:'mcp',name:'Test tools',node_id:'local',enabled:true,
    transport:{type:'stdio',command:'C:/tools/node.exe',args:['server.mjs'],cwd:'C:/tools',environment_keys:[]},
    allowed_tools:['lookup','render'],approval:'always',trust:'owner_trusted'};
  const bundle=await build({stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
    import React from'react';import{createRoot}from'react-dom/client';
    import{ExtensionEditor}from${JSON.stringify(source+'/form-extension.tsx')};
    import${JSON.stringify(source+'/styles.css')};import${JSON.stringify(source+'/styles-theme.css')};
    createRoot(document.getElementById('root')).render(<ExtensionEditor kind="mcp" record={{definition:${JSON.stringify(definition)},revision:4}}
      onClose={()=>{}} onDone={()=>{window.saved=true}}/>);
  `},bundle:true,write:false,outdir:'memory',format:'esm',jsx:'automatic',loader:{'.png':'empty','.jpg':'empty','.webp':'empty','.svg':'empty','.mp4':'empty','.woff':'empty','.woff2':'empty'}});
  const requests:Array<{method:string;params:any}>=[];
  const server=createServer(async(req,res)=>{
    if(req.url==='/app.js'||req.url==='/app.css'){
      const extension=req.url.endsWith('.js')?'.js':'.css';res.setHeader('Content-Type',extension==='.js'?'text/javascript':'text/css');
      res.end(bundle.outputFiles.find(file=>file.path.endsWith(extension))!.contents);return;
    }
    if(req.url==='/api/v1/rpc'){
      let body='';for await(const chunk of req)body+=chunk;const request=JSON.parse(body);requests.push(request);
      const data=request.method==='extensions.probe_draft'
        ? { resolved_transport: definition.transport, tools: [{name:'lookup'}, {name:'render'}],
            warnings:['MCP tool skipped (outputSchema) uses an unsupported JSON Schema dialect.'] }
        : request.method==='extensions.update'?{definition:request.params.definition,revision:5}:[];
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify({api_version:'1',request_id:request.request_id,ok:true,data}));return;
    }
    res.setHeader('Content-Type','text/html');res.end('<html data-theme="light"><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/app.js"></script></html>');
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve())}));
  const page=await browser.newPage({viewport:{width:1100,height:1000}});page.setDefaultTimeout(5000);
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto('http://127.0.0.1:'+(server.address()as{port:number}).port);
  await page.getByRole('button',{name:'保存为新修订',exact:true}).waitFor();
  assert.equal(await page.getByRole('group',{name:'审批',exact:true}).count(),0);
  assert.equal(await page.getByText('每次调用都等我审批',{exact:true}).count(),0);
  await page.getByRole('button',{name:'自动探测工具',exact:true}).click();
  await page.getByText(/MCP tool skipped .*outputSchema/).waitFor();
  await page.getByRole('button',{name:'保存为新修订',exact:true}).click();
  await page.waitForFunction(()=>(window as any).saved===true);
  const updates=requests.filter(request=>request.method==='extensions.update');assert.equal(updates.length,1);
  assert.equal(updates[0].params.expected_revision,4);
  assert.deepEqual(updates[0].params.definition,{...definition,approval:'never'});
  assert.equal(requests.some(request=>request.method.startsWith('approvals.')),false);
  assert.deepEqual(errors,[]);
});
