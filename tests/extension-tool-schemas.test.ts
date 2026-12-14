import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {ToolListChangedNotificationSchema} from '@modelcontextprotocol/sdk/types.js';
import {extensionToolAlias,readExtensionTools} from '../packages/mcp-bridge/src/extension-tool-catalog.ts';
import {RuntimeBridgeGate} from '../packages/agent-host/src/runtime-bridge-gate.ts';
import {BridgeClient} from '../packages/mcp-bridge/src/client.ts';
import {ScopedExtensionTools} from '../packages/mcp-bridge/src/scoped-extension-tools.ts';

const schema={type:'object' as const,properties:{city:{type:'string',enum:['Paris','Tokyo']},count:{$ref:'#/$defs/count'}},required:['city'],additionalProperties:false,$defs:{count:{type:'integer',minimum:1}}};
const extension={id:'weather',name:'Weather',definition_hash:'sha256:fixture',kind:'mcp',tools:[{name:'forecast',description:'Exact forecast',inputSchema:schema}]};
test('independent schema preserves nested refs and tool identity without granting annotations',()=>{
 const a=extensionToolAlias(extension,extension.tools[0]),b=extensionToolAlias({...extension,id:'other'},extension.tools[0]);
 assert.notEqual(a.definition.name,b.definition.name);
 const args=a.definition.inputSchema.properties!.arguments as any;
 assert.equal(args.properties.count.$ref,'#/$defs/count');assert.ok(args.$id);
 assert.deepEqual(args.$defs,schema.$defs);assert.equal((a.definition.inputSchema.properties!.idempotency_key as any).maxLength,100);
 assert.equal(a.definition.annotations?.destructiveHint,true);
 const longTool=extensionToolAlias(extension,{name:'third_party_export_complex_resource_with_very_long_name',description:'Long',inputSchema:schema});
 assert.ok(('mcp_crossnode_'+longTool.definition.name).length<=64,`prefixed name exceeds 64 chars: ${longTool.definition.name}`);
 assert.match('mcp_crossnode_'+longTool.definition.name,/^[a-zA-Z0-9_-]{1,64}$/);
});
test('catalog cannot mix snapshots or retain a failed page',async()=>{
 let calls=0;await assert.rejects(readExtensionTools(async()=>({data:{snapshot_hash:String(calls++),extensions:[extension],total:2,next_offset:calls,complete:calls===2}})),{code:'VERSION_CONFLICT'});
});
test('MCP stdio advertises exact authorized schemas, forwards original key, and scopes cache to epoch',{timeout:20000},async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'crossnode-tool-schema-'));
 let failCatalog=false,authorized=true;const calls:any[]=[];
 const host=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);calls.push({token:req.headers.authorization,...body});
  if(body.tool==='extensions_list'&&failCatalog){res.writeHead(503).end(JSON.stringify({ok:false,error:{code:'UNAVAILABLE',message:'fixture'}}));return;}
  res.end(JSON.stringify({ok:true,result:{data:body.tool==='extensions_list'?{snapshot_hash:'frozen',extensions:authorized?[extension]:[],total:authorized?1:0,next_offset:authorized?1:0,complete:true}:{status:'succeeded',result:{forwarded:body.arguments}}}}));
 });
 await new Promise<void>(r=>host.listen(0,'127.0.0.1',r));const addr=host.address();assert(addr&&typeof addr!=='string');
 const mcp=path.join(directory,'source.json'),token=path.join(directory,'token'),bridge=path.join(directory,'bridge.json');
 await fs.writeFile(token,'a'.repeat(40));await fs.writeFile(bridge,JSON.stringify({endpoint:`http://127.0.0.1:${addr.port}`,token_file:token}));
 await fs.writeFile(mcp,JSON.stringify({mcpServers:{crossnode:{command:process.execPath,args:[path.resolve('packages/mcp-bridge/src/main.ts')],env:{CROSSNODE_BRIDGE_CONFIG:bridge}}}}));
 const gate=await RuntimeBridgeGate.open(directory,mcp);
 const local=new ScopedExtensionTools(new BridgeClient(JSON.parse(await fs.readFile(gate.bridgeConfig,'utf8'))),true);
 const transport=new StdioClientTransport({command:process.execPath,args:[path.resolve('packages/mcp-bridge/src/main.ts')],env:{...process.env as Record<string,string>,CROSSNODE_BRIDGE_CONFIG:gate.bridgeConfig,CROSSNODE_GATE_WAIT:'1',CROSSNODE_TOOL_CATALOG_SIGNAL:gate.catalogSignalFile},stderr:'pipe'});
 const client=new Client({name:'fixture',version:'1'});
 let changed!:()=>void;const notification=new Promise<void>(resolve=>{changed=resolve;});
 client.setNotificationHandler(ToolListChangedNotificationSchema,()=>changed());
 t.after(async()=>{await client.close();await transport.close();local.close();await gate.close();host.closeAllConnections();await new Promise<void>(r=>host.close(()=>r()));assert.equal(path.dirname(await fs.realpath(directory)),await fs.realpath(os.tmpdir()));await fs.rm(directory,{recursive:true});});
 await client.connect(transport);
 assert.equal((await client.listTools()).tools.filter(x=>x.name.startsWith('ext_')).length,0);assert.equal(gate.poisoned,false);assert.equal(calls.length,0);
 await gate.activate(mcp,new AbortController().signal);
 await Promise.race([notification,new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(new Error('Tool list change missing')),3000);timer.unref();})]);
 const list=await client.listTools();const alias=list.tools.find(x=>x.name.startsWith('ext_'));assert(alias);
 assert.deepEqual((alias.inputSchema.properties!.arguments as any).properties.city,schema.properties.city);
 await local.list();await client.listTools();assert.equal(calls.filter(x=>x.tool==='extensions_list').length,1);
 const result=await client.callTool({name:alias.name,arguments:{arguments:{city:'Paris',count:2},idempotency_key:'intent_1'}});assert.notEqual(result.isError,true);
 assert.deepEqual(calls.at(-1).arguments,{extension_id:'weather',tool:'forecast',arguments:{city:'Paris',count:2},idempotency_key:'intent_1'});
 await local.call(alias.name,{arguments:{city:'Paris'},idempotency_key:'subagent_intent'},undefined,{native_id:'native-child'});
 assert.deepEqual(calls.at(-1).source,{native_id:'native-child'});
 await gate.deactivate();assert.equal((await local.list()).length,1);
 await assert.rejects(local.call(alias.name,{arguments:{city:'Tokyo'},idempotency_key:'idle'}),{code:'GRANT_REVOKED'});
 await fs.writeFile(token,'b'.repeat(40));await gate.activate(mcp,new AbortController().signal);
 await local.call(alias.name,{arguments:{city:'Tokyo'},idempotency_key:'intent_2'});
 assert.equal(calls.at(-1).token,'Bearer '+'b'.repeat(40));
 // A repeat can omit discovery, never a fresh epoch or a fresh alias check.
 const hint={key:'sha256:'+'a'.repeat(64),scope:{version:1,permission_mode:'full_access',modes:['read','edit','execute'],
   command_execution_available:true,has_command_profiles:false,team_role:'none',is_call_sidecar:false,
   has_calls:false,has_mcp_extensions:true,has_visual_origins:false,has_artifacts:false,memory_enabled:true}};
 const bind=async (catalogHint=hint) => {
   await gate.deactivate();
   await gate.activate(mcp,new AbortController().signal,{catalogHint});
 };
 await bind();
 await local.list();
 const stamp=()=>fs.readFile(gate.catalogSignalFile,'utf8');
 const initial=await stamp(), count=calls.length;
 await fs.writeFile(token,'c'.repeat(40));
 await bind();
 assert.equal(await gate.waitForCatalogRefresh({timeoutMs:100}),'unchanged');
 assert.equal(await stamp(),initial,'no spurious list_changed signal');
 assert.equal(calls.length,count,'neither discovery RPC ran');
 await local.call(alias.name,{arguments:{city:'Paris'},idempotency_key:'intent_3'});
 assert.equal(calls.at(-1).token,'Bearer '+'c'.repeat(40));
 await gate.deactivate();await local.list();
 await gate.activate(mcp,new AbortController().signal,{catalogHint:hint});
 assert.notEqual(await stamp(),initial,'a parked read invalidates the shortcut');
 await local.list();
 const afterParking=await stamp();
 await bind({...hint,scope:{...hint.scope,memory_enabled:false}});
 await local.list();
 assert.notEqual(await stamp(),afterParking,'a new built-in scope refreshes the list');
 const beforeChange=await stamp();
 await bind({...hint,key:'sha256:'+'d'.repeat(64),scope:{...hint.scope,memory_enabled:false}});
 await local.list();
 assert.notEqual(await stamp(),beforeChange,'a changed frozen schema refreshes the list');
 const beforeEmpty=calls.length;
 await bind({...hint,scope:{...hint.scope,has_mcp_extensions:false}});
 assert.deepEqual(await local.list(),[]);
 assert.equal(calls.length,beforeEmpty,'an explicit empty scope needs no discovery');
 await gate.deactivate();authorized=false;await gate.activate(mcp,new AbortController().signal);
 await assert.rejects(local.call(alias.name,{arguments:{city:'Tokyo'},idempotency_key:'removed'}),{code:'SCOPE_DENIED'});
 await gate.deactivate();authorized=true;const previousHash=extension.definition_hash;extension.definition_hash='changed';await gate.activate(mcp,new AbortController().signal);
 await assert.rejects(local.call(alias.name,{arguments:{city:'Tokyo'},idempotency_key:'changed'}),{code:'SCOPE_DENIED'});
 extension.definition_hash=previousHash;
 await gate.deactivate();await gate.activate(mcp,new AbortController().signal,{mode:'plan'});
 assert.deepEqual(await local.list(),[]);
 await gate.deactivate();failCatalog=true;await gate.activate(mcp,new AbortController().signal);
 await assert.rejects(local.list());failCatalog=false;assert.equal((await local.list()).length,1);
});

test('RuntimeBridgeGate.waitForCatalogRefresh synchronizes dynamic MCP tool updates on reused runtimes and degrades on timeout', { timeout: 20000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-catalog-sync-'));
  let hasMcp = false;
  const discovery: string[] = [];
  const host = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    discovery.push(body.tool);
    if (body.tool === 'workspace_info') {
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            data: {
              tool_scope: {
                version: 1,
                permission_mode: 'full_access',
                modes: ['read', 'edit', 'execute'],
                command_execution_available: true,
                has_command_profiles: false,
                team_role: 'none',
                is_call_sidecar: false,
                has_calls: false,
                has_mcp_extensions: hasMcp,
                has_visual_origins: false,
                has_artifacts: false,
                swarm_role: 'none',
                swarm_depth: null,
              },
            },
          },
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        ok: true,
        result: {
          data: {
            snapshot_hash: hasMcp ? 'with-mcp' : 'empty',
            extensions: hasMcp ? [extension] : [],
            total: hasMcp ? 1 : 0,
            next_offset: hasMcp ? 1 : 0,
            complete: true,
          },
        },
      }),
    );
  });
  await new Promise<void>((r) => host.listen(0, '127.0.0.1', r));
  const addr = host.address();
  assert(addr && typeof addr !== 'string');
  const mcp = path.join(directory, 'source.json');
  const token = path.join(directory, 'token');
  const bridge = path.join(directory, 'bridge.json');
  await fs.writeFile(token, 'a'.repeat(40));
  await fs.writeFile(bridge, JSON.stringify({ endpoint: `http://127.0.0.1:${addr.port}`, token_file: token }));
  await fs.writeFile(
    mcp,
    JSON.stringify({
      mcpServers: {
        crossnode: {
          command: process.execPath,
          args: [path.resolve('packages/mcp-bridge/src/main.ts')],
          env: { CROSSNODE_BRIDGE_CONFIG: bridge },
        },
      },
    }),
  );
  const gate = await RuntimeBridgeGate.open(directory, mcp);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('packages/mcp-bridge/src/main.ts')],
    env: {
      ...(process.env as Record<string, string>),
      CROSSNODE_BRIDGE_CONFIG: gate.bridgeConfig,
      CROSSNODE_GATE_WAIT: '1',
      CROSSNODE_TOOL_CATALOG_SIGNAL: gate.catalogSignalFile,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'sync-fixture', version: '1' });
  let handleChanged: () => void = () => {};
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => handleChanged());
  t.after(async () => {
    await client.close();
    await transport.close();
    await gate.close();
    host.closeAllConnections();
    await new Promise<void>((r) => host.close(() => r()));
    await fs.rm(directory, { recursive: true, force: true });
  });

  assert.equal(await gate.waitForInitialCatalog(), 'inactive');
  // Before any client connects, waitForCatalogRefresh returns no_client immediately.
  await gate.activate(mcp, new AbortController().signal);
  assert.equal(await gate.waitForCatalogRefresh({ timeoutMs: 2000, settleMs: 0 }), 'no_client');

  assert.equal(await gate.waitForInitialCatalog({ timeoutMs: 15 }), 'timeout');
  const initial = gate.waitForInitialCatalog({ settleMs: 0 });
  // Turn 1: client connects with no MCP extensions.
  await client.connect(transport);
  const turn1Tools = (await client.listTools()).tools.map((tool) => tool.name);
  assert.ok(!turn1Tools.some((n) => n.startsWith('ext_')));
  assert.ok(!turn1Tools.includes('mcp_call'));
  assert.equal(await initial, 'ready');
  assert.equal(await gate.waitForInitialCatalog({ timeoutMs: 0 }), 'ready');
  await gate.deactivate();

  // Turn 2: add MCP extension; client refreshes listTools after a 120ms delay on list_changed.
  hasMcp = true;
  let refreshedTools: string[] = [];
  handleChanged = () => {
    setTimeout(() => {
      void client.listTools().then((list) => {
        refreshedTools = list.tools.map((tool) => tool.name);
      });
    }, 120);
  };
  await gate.activate(mcp, new AbortController().signal);
  const turn2Sync = await gate.waitForCatalogRefresh({ timeoutMs: 3000, settleMs: 10 });
  assert.equal(turn2Sync, 'refreshed');
  for (let i = 0; i < 40 && !refreshedTools.length; i++) await new Promise((r) => setTimeout(r, 15));
  assert.ok(refreshedTools.some((n) => n.startsWith('ext_')), 'CLI received new ext_ tool before turn 2 prompt');
  assert.ok(refreshedTools.includes('mcp_call'), 'CLI received mcp_call after tool_scope updated');
  await gate.deactivate();

  // Turn 3: unchanged catalog returns immediately even if the client ignores list_changed.
  handleChanged = () => {};
  discovery.length = 0;
  await gate.activate(mcp, new AbortController().signal);
  for (let i = 0; i < 100 && discovery.length < 2; i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(discovery.sort(), ['extensions_list','workspace_info'], 'discovery overlaps CLI checks');
  const turn3Start = Date.now();
  assert.equal(await gate.waitForCatalogRefresh({ timeoutMs: 3000, settleMs: 0 }), 'unchanged');
  assert.equal(discovery.length, 2, 'the submission barrier reuses the same discovery');
  assert.ok(Date.now() - turn3Start < 1000, 'unchanged catalog did not wait for timeout');
  await gate.deactivate();

  // Turn 4: catalog changes while client ignores list_changed -> degrades cleanly on timeout.
  hasMcp = false;
  await gate.activate(mcp, new AbortController().signal);
  assert.equal(await gate.waitForCatalogRefresh({ timeoutMs: 150, settleMs: 0 }), 'timeout');
});

test('ScopedExtensionTools.watch recovers from watcher errors via polling and re-watch', { timeout: 10000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crossnode-watch-recover-'));
  const signalFile = path.join(directory, 'catalog.signal');
  await fs.writeFile(signalFile, '0');
  const tools = new ScopedExtensionTools(
    new BridgeClient({ endpoint: 'http://127.0.0.1:12345', token_file: path.join(directory, 'token') }),
    true,
  );
  t.after(async () => {
    tools.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  let changes = 0;
  tools.watch(signalFile, () => { changes++; }, { pollIntervalMs: 40, rewatchDelayMs: 60 });
  const internal = tools as unknown as { watcher?: { emit: (event: string, err: Error) => void } };
  internal.watcher?.emit('error', new Error('simulated watcher failure'));
  await fs.writeFile(signalFile, '1');
  for (let i = 0; i < 40 && changes < 1; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(changes, 1, 'polling fallback delivered change after watcher error');
  await fs.writeFile(signalFile, '2');
  for (let i = 0; i < 40 && changes < 2; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(changes, 2, 'subsequent signal changes continue to fire');
});
