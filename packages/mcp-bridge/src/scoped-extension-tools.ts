import fs from 'node:fs/promises';
import {readFileSync,watch,type FSWatcher} from 'node:fs';
import path from 'node:path';
import type {Tool} from '@modelcontextprotocol/sdk/types.js';
import {BridgeClient} from './client.ts';
import {readToolHttpResponse} from './response-body.ts';
import {readExtensionTools,type ExtensionToolAlias} from './extension-tool-catalog.ts';
import {CrossnodeError,fail} from '../../contracts/src/index.ts';
import {filterAgentToolNames,parseToolScope} from '../../contracts/src/tool-scope.ts';
import type {NativeAgentSource} from '../../contracts/src/native-subagents.ts';

export interface DiscoveredToolCatalog {
  tools: Tool[];
  allowedBuiltinTools?: string[];
  active?: boolean;
  unscopedBuiltinTools?: boolean;
}

export type AuthorizedBuiltinScope =
  | { status: 'scoped'; names: ReadonlySet<string> }
  | { status: 'unscoped' }
  | { status: 'unknown' };

/** Catalog state is local to this MCP connection and its owned gate epoch. */
export class ScopedExtensionTools {
  private generation:number|undefined;
  private aliases=new Map<string,ExtensionToolAlias>();
  private advertised=new Set<string>();
  private authorizedScope:AuthorizedBuiltinScope={status:'unknown'};
  private authorizedRevision:number|undefined;
  private legacyOneShotWorkspaceReady=false;
  private watcher?:FSWatcher;
  private pollTimer?:ReturnType<typeof setInterval>;
  private rewatchTimer?:ReturnType<typeof setTimeout>;
  private watchFile?:string;
  private onChanged?:()=>void;
  private lastSignalValue='';
  private watchClosed=false;
  private polling=false;
  private pollQueued=false;
  private rewatchDelayMs=500;
  private revision=0;
  private client:BridgeClient;
  private localGate:boolean;
  private tokenCache:{path:string;mtimeMs:number;ctimeMs:number;size:number;token:string;checkedAtMs:number}|null=null;
  private endpointCache:{origin:string;checkedAtMs:number}|null=null;
  private readonly tokenTtlMs:number;
  constructor(client:BridgeClient,localGate:boolean,options:{tokenTtlMs?:number}={}){
    this.client=client;
    this.localGate=localGate;
    this.tokenTtlMs=options.tokenTtlMs??100;
  }
  invalidateTransportCache(){
    this.tokenCache=null;
    this.endpointCache=null;
    this.client.invalidateCache();
  }
  private async readScopedToken(forceDisk=false):Promise<{token:string;fromCache:boolean}>{
    const tokenPath=this.client.config.token_file;
    const now=Date.now();
    if(!forceDisk&&this.tokenCache&&this.tokenCache.path===tokenPath&&now-this.tokenCache.checkedAtMs<this.tokenTtlMs){
      return {token:this.tokenCache.token,fromCache:true};
    }
    try{
      const info=await fs.lstat(tokenPath);
      if(!info.isFile()||info.isSymbolicLink()){
        this.tokenCache=null;
        fail('AUTH_REQUIRED','Capability file must be a regular non-symlink file.');
      }
      if(
        !forceDisk&&
        this.tokenCache&&
        this.tokenCache.path===tokenPath&&
        this.tokenCache.mtimeMs===info.mtimeMs&&
        this.tokenCache.ctimeMs===info.ctimeMs&&
        this.tokenCache.size===info.size
      ){
        this.tokenCache.checkedAtMs=now;
        return {token:this.tokenCache.token,fromCache:true};
      }
      const token=(await fs.readFile(tokenPath,'utf8')).trim();
      if(token.length<32){
        this.tokenCache=null;
        fail('AUTH_REQUIRED','Capability file is missing or invalid.');
      }
      this.tokenCache={
        path:tokenPath,
        mtimeMs:info.mtimeMs,
        ctimeMs:info.ctimeMs,
        size:info.size,
        token,
        checkedAtMs:now,
      };
      return {token,fromCache:false};
    }catch(error){
      this.tokenCache=null;
      throw error;
    }
  }
  private async resolveScopedEndpoint(forceRefresh=false):Promise<string>{
    const now=Date.now();
    if(!forceRefresh&&this.endpointCache&&now-this.endpointCache.checkedAtMs<this.tokenTtlMs){
      return this.endpointCache.origin;
    }
    const origin=await this.client.endpoint();
    this.endpointCache={origin,checkedAtMs:now};
    return origin;
  }
  watch(signalFile:string|undefined,changed:()=>void,options:{pollIntervalMs?:number;rewatchDelayMs?:number}={}){
    if(!this.localGate||!signalFile)return;
    this.stopWatch();
    this.watchClosed=false;
    this.watchFile=signalFile;
    this.onChanged=changed;
    this.rewatchDelayMs=options.rewatchDelayMs??500;
    try{this.lastSignalValue=readFileSync(signalFile,'utf8').trim();}catch{this.lastSignalValue='';}
    this.attachWatcher();
    const pollIntervalMs=options.pollIntervalMs??250;
    if(pollIntervalMs>0){
      this.pollTimer=setInterval(()=>{void this.pollSignal();},pollIntervalMs);
      this.pollTimer.unref();
    }
  }
  private attachWatcher(){
    if(this.watchClosed||!this.watchFile||this.watcher)return;
    const signalFile=this.watchFile;
    const base=path.basename(signalFile);
    try{
      this.watcher=watch(path.dirname(signalFile),(_event,name)=>{
        if(name!==null&&name.toString()!==base)return;
        void this.pollSignal();
      });
      this.watcher.unref?.();
    }catch{
      this.scheduleRewatch();
      return;
    }
    this.watcher.on('error',()=>{
      this.watcher?.close();
      this.watcher=undefined;
      this.scheduleRewatch();
      void this.pollSignal();
    });
  }
  private scheduleRewatch(){
    if(this.watchClosed||!this.watchFile||this.rewatchTimer)return;
    this.rewatchTimer=setTimeout(()=>{
      this.rewatchTimer=undefined;
      this.attachWatcher();
    },this.rewatchDelayMs);
    this.rewatchTimer.unref();
  }
  private async pollSignal(){
    if(this.watchClosed||!this.watchFile)return;
    if(this.polling){this.pollQueued=true;return;}
    this.polling=true;
    try{
      do{
        this.pollQueued=false;
        let value='';
        try{value=(await fs.readFile(this.watchFile,'utf8')).trim();}catch{continue;}
        if(!value||value===this.lastSignalValue)continue;
        this.lastSignalValue=value;
        this.revision++;this.generation=undefined;this.aliases.clear();this.advertised.clear();
        this.authorizedScope={status:'unknown'};this.authorizedRevision=undefined;
        this.invalidateTransportCache();
        this.onChanged?.();
      }while(this.pollQueued&&!this.watchClosed);
    }finally{
      this.polling=false;
    }
  }
  private stopWatch(){
    this.watcher?.close();
    this.watcher=undefined;
    if(this.pollTimer){clearInterval(this.pollTimer);this.pollTimer=undefined;}
    if(this.rewatchTimer){clearTimeout(this.rewatchTimer);this.rewatchTimer=undefined;}
  }
  close(){this.watchClosed=true;this.stopWatch();this.invalidateTransportCache();}
  private async request(
    route:string,
    body:unknown,
    signal?:AbortSignal,
    discovery=false,
  ):Promise<Record<string,unknown>&{
    generation?:number;
    tools?:Tool[];
    active?:boolean;
    unscoped_builtin_tools?:boolean;
    allowed_builtin_tools?:unknown;
    tool_names?:unknown;
    name?:string;
  }>{
    let tokenRead=await this.readScopedToken(false);
    let token=tokenRead.token;
    let retriedCachedAuth=false;
    const payload=JSON.stringify(body);
    try{
      while(true){
        const origin=await this.resolveScopedEndpoint(retriedCachedAuth);
        const {response,bytes}=await readToolHttpResponse(origin+route,{
          body:payload,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},signal,
          ...(discovery?{idleTimeoutMs:15000,maxResponseBytes:4*1024*1024}:{})});
        type ScopedToolHttpResponse={
          ok?:unknown;
          result?:Record<string,unknown>;
          error?:{code?:string;message?:string};
        };
        let value:ScopedToolHttpResponse|null=null;
        try{
          value=JSON.parse(bytes.toString('utf8')) as ScopedToolHttpResponse|null;
        }catch{
          value=null;
        }
        if((response.status===401||response.status===403)&&tokenRead.fromCache&&!retriedCachedAuth){
          this.invalidateTransportCache();
          const refreshed=await this.readScopedToken(true).catch(()=>null);
          if(refreshed&&refreshed.token!==token){
            retriedCachedAuth=true;
            tokenRead=refreshed;
            token=refreshed.token;
            continue;
          }
        }
        if(!response.ok||value?.ok!==true){
          if(response.status===401||response.status===403||value?.error?.code==='GRANT_REVOKED'||value?.error?.code==='AUTH_REQUIRED'){
            this.invalidateTransportCache();
          }
          throw new CrossnodeError(value?.error?.code??'INVALID_RESPONSE',value?.error?.message??'Tool catalog response was not confirmed.');
        }
        return (value.result ?? {}) as Record<string,unknown>;
      }
    }catch(error){
      if(!(error instanceof CrossnodeError))this.invalidateTransportCache();
      if(error instanceof CrossnodeError)throw error;
      if(signal?.aborted)throw new CrossnodeError('CANCELLED','Tool request cancelled.');
      throw new CrossnodeError('TRANSPORT_UNKNOWN','The original tool response is unconfirmed. Preserve the idempotency key; do not invent another intent.');
    }
  }
  async discover(signal?:AbortSignal,retry=true):Promise<DiscoveredToolCatalog>{
    const revision=this.revision;
    if(this.localGate){
      const result=await this.request('/v1/tool-catalog',{},signal,true);
      if(!Number.isSafeInteger(result?.generation)||!Array.isArray(result.tools))fail('INVALID_RESPONSE','Invalid scoped tool catalog.');
      if(revision!==this.revision){
        if(retry)return this.discover(signal,false);
        fail('GRANT_REVOKED','Tool scope changed during discovery; refresh the tool list.');
      }
      this.generation=result.generation;this.advertised=new Set(result.tools.map((tool:Tool)=>tool.name));
      const active=result.active===true;
      const unscopedBuiltinTools=result.unscoped_builtin_tools===true;
      const hasValidAllowed=Array.isArray(result.allowed_builtin_tools)&&
        result.allowed_builtin_tools.every((name:unknown)=>typeof name==='string');
      const allowedBuiltinTools=hasValidAllowed
        ? (result.allowed_builtin_tools as string[])
        : undefined;
      // Never accept parked (active !== true) or missing/invalid scope as current authorization.
      if(active&&allowedBuiltinTools!==undefined){
        this.authorizedScope={status:'scoped',names:new Set(allowedBuiltinTools)};
        this.authorizedRevision=revision;
      }else if(active&&unscopedBuiltinTools){
        this.authorizedScope={status:'unscoped'};
        this.authorizedRevision=revision;
      }else{
        this.authorizedScope={status:'unknown'};
        this.authorizedRevision=undefined;
      }
      return {tools:result.tools,allowedBuiltinTools,active,unscopedBuiltinTools};
    }
    // Older one-shot bridges have one immutable capability for their lifetime.
    // Resolve workspace_info and extension discovery independently so an
    // unavailable extensions_list still preserves the proven builtin scope,
    // while missing/invalid tool_scope stays 'unknown' (never elevated to unscoped).
    const [aliasesResult, workspaceResult]=await Promise.allSettled([
      readExtensionTools(args=>this.client.call('extensions_list',args,{signal,internalDiscovery:true})),
      this.client.call('workspace_info',{},{signal,internalDiscovery:true}),
    ]);
    if(workspaceResult.status!=='fulfilled'){
      throw workspaceResult.reason;
    }
    this.legacyOneShotWorkspaceReady=true;
    const workspaceData=(workspaceResult.value as {data?:{tool_scope?:unknown}} | null)?.data;
    const parsedScope=parseToolScope(workspaceData?.tool_scope);
    const allowedBuiltinTools=parsedScope?filterAgentToolNames(parsedScope):undefined;
    if(allowedBuiltinTools!==undefined){
      this.authorizedScope={status:'scoped',names:new Set(allowedBuiltinTools)};
      this.authorizedRevision=revision;
    }else{
      this.authorizedScope={status:'unknown'};
      this.authorizedRevision=undefined;
    }
    if(aliasesResult.status!=='fulfilled'){
      throw aliasesResult.reason;
    }
    const aliases=aliasesResult.value;
    this.aliases=new Map(aliases.map(item=>[item.definition.name,item]));
    this.advertised=new Set(this.aliases.keys());
    return {tools:aliases.map(item=>item.definition),allowedBuiltinTools,active:true};
  }
  isLocalGate():boolean{return this.localGate;}
  isLegacyOneShotWorkspaceReady():boolean{return !this.localGate&&this.legacyOneShotWorkspaceReady;}
  currentAuthorizedScope():AuthorizedBuiltinScope{
    if(this.authorizedRevision!==this.revision)return {status:'unknown'};
    return this.authorizedScope;
  }
  advertisedExtensionNames():string[]{
    if(this.authorizedRevision!==this.revision)return [];
    return [...this.advertised];
  }
  /** Synchronously prove the active turn's authorized scope against the local gate
   * via the side-effect-free `/v1/tool-scope` route (never confirms MCP tools/list
   * refresh or mutates advertised catalog state). */
  async verifyActiveScope(signal?:AbortSignal):Promise<{scope:AuthorizedBuiltinScope;extensionNames:string[]}>{
    if(!this.localGate){
      return {scope:this.currentAuthorizedScope(),extensionNames:this.advertisedExtensionNames()};
    }
    try{
      const result=await this.request('/v1/tool-scope',{},signal,true);
      if(!Number.isSafeInteger(result?.generation)||result.active!==true){
        return {scope:{status:'unknown'},extensionNames:[]};
      }
      const extensionNames=Array.isArray(result.tool_names)
        ? result.tool_names.filter((name:unknown):name is string=>typeof name==='string')
        : [];
      if(Array.isArray(result.allowed_builtin_tools)&&
         result.allowed_builtin_tools.every((name:unknown)=>typeof name==='string')){
        return {
          scope:{status:'scoped',names:new Set(result.allowed_builtin_tools as string[])},
          extensionNames,
        };
      }
      if(result.unscoped_builtin_tools===true){
        return {scope:{status:'unscoped'},extensionNames};
      }
      return {scope:{status:'unknown'},extensionNames:[]};
    }catch{
      return {scope:{status:'unknown'},extensionNames:[]};
    }
  }
  async list(signal?:AbortSignal,retry=true):Promise<Tool[]>{
    return (await this.discover(signal,retry)).tools;
  }
  async call(name:string,input:Record<string,unknown>,signal?:AbortSignal,source?:NativeAgentSource){
    if(this.localGate){
      // A cached definition is not a capability. Validate its exact alias with
      // the current gate epoch without transferring every tool's schema.
      // Never retry the invocation or alter its intent key.
      const current=await this.request('/v1/tool-alias',{name},signal,true);
      if(current?.active!==true)fail('GRANT_REVOKED','No active turn owns this tool.');
      if(!Number.isSafeInteger(current.generation)||current.name!==name)fail('INVALID_RESPONSE','Invalid scoped tool validation.');
      return this.request('/v1/extension-tool',{name,arguments:input,generation:current.generation,...(source?{source}:{})},signal);
    }
    if(!this.advertised.has(name))fail('SCOPE_DENIED','This tool was not advertised in the current scope; refresh the tool list.');
    const item=this.aliases.get(name)!;
    if(Object.keys(input).some(key=>!['arguments','idempotency_key'].includes(key)))fail('INVALID_INPUT','Expected arguments and idempotency_key.');
    return this.client.call('mcp_call',{extension_id:item.extension_id,tool:item.tool,arguments:input.arguments,
      idempotency_key:input.idempotency_key},{signal,...(source?{source}:{})});
  }
}
