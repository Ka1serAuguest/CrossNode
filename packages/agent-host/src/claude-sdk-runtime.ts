import {EventEmitter} from 'node:events';
import {PassThrough, Writable} from 'node:stream';
import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {prewarm, type Options, type Query, type SpareProcess, type SDKUserMessage} from '@anthropic-ai/claude-agent-sdk';
import {createClaudeRuntime, type ClaudeRuntime, type ClaudeRuntimeOptions, type ClaudeRuntimeTransport} from './claude-runtime.ts';
import {claudeLaunchSpec, claudePermissionMode, claudeUsesNativeControls} from './claude.ts';
import {CLAUDE_USER_DIALOG_KINDS} from './native-user-dialog.ts';
import {claudeContextSummary, isClaudeSyntheticModel, type ClaudeContextReading} from './dashboard-claude.ts';
import {claudeDisallowedToolsForOptions} from './swarm-controls.ts';
import type {SubagentPolicy} from './profile.ts';
import {SUBAGENT_POLICY_OFF_DENY_REASON, normalizeSubagentPolicy} from './subagent-policy.ts';

export type ClaudeSdkPrewarm = typeof prewarm;
const error=(code:string,message:string)=>Object.assign(new Error(message),{code});
export interface ClaudeSdkPreclaimRefusal extends Error {
  code:'CLAUDE_SDK_PRECLAIM_REJECTED';
  prewarm_refusal:{reason:string;claimed:false;input_yielded:false};
}

/** Fresh-only public SDK backend. Its protocol adapter shares Crossnode's existing
 * turn/permission/image/recovery state machine, but the SDK alone owns native stdio. */
export async function prepareClaudeSdkRuntime(options:ClaudeRuntimeOptions,
  dependencies:{prewarm?:ClaudeSdkPrewarm}={}):Promise<ClaudeRuntime>{
  if(options.resume||options.fork||!claudeUsesNativeControls(options.nativeControls))
    throw error('CLAUDE_SDK_PREWARM_INELIGIBLE','SDK prewarm requires a fresh native Claude session.');
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'crossnode-claude-spare-'));
  await fs.chmod(directory,0o700);
  const ownedDirectory=await fs.realpath(directory),ownedParent=path.dirname(ownedDirectory);
  const removeParking=async()=>{
    const actual=await fs.realpath(directory).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return undefined;throw e;});
    if(actual===undefined)return;
    if(actual!==ownedDirectory||path.dirname(actual)!==ownedParent||!path.basename(actual).startsWith('crossnode-claude-spare-'))
      throw error('SDK_PARKING_IDENTITY_CHANGED','The SDK parking directory identity changed.');
    await fs.rm(actual,{recursive:true,force:true});
  };
  let transport:SdkTransport|undefined;
  try{
    const runtime=await createClaudeRuntime(options,async launch=>{
      const mcp=JSON.parse(await fs.readFile(options.mcpConfig,'utf8'));
      if(!mcp||typeof mcp.mcpServers!=='object'||Array.isArray(mcp.mcpServers))
        throw error('INVALID_CONFIG','Claude MCP configuration is invalid.');
      const spec=claudeLaunchSpec({...options,executionUid:process.getuid?.()});
      const append=spec.args[spec.args.indexOf('--append-system-prompt')+1];
      transport=new SdkTransport(options,removeParking);
      const settingsArgs=options.executableArgs??[];
      let settingSources:Options['settingSources']=['user','project','local'];
      for(let i=0;i<settingsArgs.length;i++){
        const arg=settingsArgs[i];
        const raw=arg==='--setting-sources'?settingsArgs[++i]:arg.startsWith('--setting-sources=')?arg.slice('--setting-sources='.length):undefined;
        if(raw!==undefined){
          const values=raw.split(',').filter(Boolean);
          if(values.some(v=>!['user','project','local'].includes(v)))throw error('INVALID_CONFIG','Unsupported Claude settings source.');
          settingSources=values as Options['settingSources'];
        }
      }
      const disallowedTools = claudeDisallowedToolsForOptions({
        webSearch: options.webSearch,
        swarm: options.swarm,
      });
      const sdkOptions:Options={
        cwd:directory,pathToClaudeCodeExecutable:launch.executable,env:launch.env,
        abortController:transport.controller,settingSources,
        permissionMode:claudePermissionMode(options.nativeControls),
        allowDangerouslySkipPermissions:spec.args.includes('--allow-dangerously-skip-permissions'),
        model:options.model,effort:options.reasoningEffort as Options['effort'],
        strictMcpConfig:true,mcpServers:mcp.mcpServers,includePartialMessages:true,
        systemPrompt:{type:'preset',preset:'claude_code',append},
        ...(options.swarm?{allowedTools:['mcp__crossnode__*']}:{}),
        ...(disallowedTools.length>0?{disallowedTools}:{}),
        ...(options.swarm?.role==='worker'?{}:{
          hooks:{
            PreToolUse:[{
              matcher:'^Agent$',
              hooks:[async()=>transport?.subagentPolicy==='off'?{
                hookSpecificOutput:{
                  hookEventName:'PreToolUse' as const,
                  permissionDecision:'deny' as const,
                  permissionDecisionReason:SUBAGENT_POLICY_OFF_DENY_REASON,
                },
              }:{}],
            }],
          },
        }),
        extraArgs:{'replay-user-messages':null, ...(launch.args.includes('--autocompact') && !options.executableArgs?.includes('--autocompact')
          ? {autocompact:launch.args[launch.args.indexOf('--autocompact')+1]} : {})},
        canUseTool:async(name,input,request)=>transport!.ask(request.requestId,{subtype:'can_use_tool',
          tool_name:name,input,tool_use_id:request.toolUseID,agent_id:request.agentID,
          decision_reason:request.decisionReason},request.signal),
        onElicitation:async(request,context)=>transport!.ask(context.requestId,{subtype:'elicitation',
          mcp_server_name:request.serverName,message:request.message,mode:request.mode,url:request.url,
          elicitation_id:request.elicitationId,requested_schema:request.requestedSchema,
          title:request.title,display_name:request.displayName,description:request.description},context.signal),
        ...((!options.swarm?.unattended && (options.nativeUserDialogSupported || options.nativeUserDialog)) ? {
          supportedDialogKinds:[...CLAUDE_USER_DIALOG_KINDS],
          onUserDialog:async(request,context)=>transport!.ask(context.requestId,{subtype:'request_user_dialog',
            dialog_kind:request.dialogKind,payload:request.payload,tool_use_id:request.toolUseID},context.signal),
        } satisfies Pick<Options,'supportedDialogKinds'|'onUserDialog'> : {}),
        stderr:data=>transport!.stderr.write(data),
        spawnClaudeCodeProcess:input=>{
          const child=spawn(input.command,[...(options.executableArgs??[]),...input.args],{
            cwd:input.cwd,env:input.env,signal:input.signal,stdio:['pipe','pipe','pipe'],windowsHide:true,shell:false});
          transport!.nativeExited=new Promise<void>(resolve=>child.once('close',(code,signal)=>{
            transport!.exitCode=code;transport!.signalCode=signal;resolve();
          }));
          return child;
        },
      };
      const abort=()=>void transport!.close();
      options.signal?.addEventListener('abort',abort,{once:true});
      transport.onFinished=()=>options.signal?.removeEventListener('abort',abort);
      try{
        options.signal?.throwIfAborted();
        transport.spare=await (dependencies.prewarm??prewarm)({options:sdkOptions,initializeTimeoutMs:60000});
        transport.spare.claimed.catch(()=>{});
        transport.spare.exited.then(()=>void transport!.close());
        options.signal?.throwIfAborted();
        return transport as unknown as ClaudeRuntimeTransport;
      }catch(e){await transport.close();throw e;}
    });
    const prompt=runtime.prompt.bind(runtime);
    runtime.prompt=async input=>{
      transport?.suppressInitialContext();
      try{return await prompt(input);}
      catch(e){
        // The shared state machine may observe SDK process closure before its
        // control refusal. Keep only the proven pre-claim fact across that race.
        await transport?.claimOutcome;
        const refusal=transport?.preclaimRefusal;
        if(refusal){transport!.preclaimRefusal=undefined;throw refusal;}
        throw e;
      }
    };
    runtime.prepareInitialContext=async()=>{
      const reading=await transport?.prepareInitialContext();
      if(reading?.window_tokens)runtime.seedContextWindow?.(reading.window_tokens,reading.model);
      return reading;
    };
    return runtime;
  }catch(e){if(transport)await transport.close();else await removeParking();throw e;}
}

class SdkTransport extends EventEmitter {
  readonly controller=new AbortController();
  readonly interruptCancelsQueued=false;
  readonly stdout=new PassThrough();
  readonly stderr=new PassThrough();
  readonly stdin:Writable;
  readonly pid=undefined;
  exitCode:number|null=null;
  signalCode:NodeJS.Signals|null=null;
  spare?:SpareProcess;
  query?:Query;
  nativeExited?:Promise<void>;
  onFinished?:()=>void;
  private closing?:Promise<void>;
  private closed=false;
  private initializeId?:string;
  private claiming?:Promise<Query>;
  claimOutcome?:Promise<void>;
  preclaimRefusal?:ClaudeSdkPreclaimRefusal;
  private inputYielded=false;
  initialSessionId?:string;
  private initialContextSuppressed=false;
  private initialContext?:Promise<(ClaudeContextReading & {native_session_id:string})|undefined>;
  private queue:{value:SDKUserMessage;submitted?:()=>void}[]=[];
  private wake?:()=>void;
  private callbacks=new Map<string,{resolve:(value:any)=>void;reject:(reason:Error)=>void;cleanup:()=>void}>();
  private options:ClaudeRuntimeOptions;
  private cleanup:()=>Promise<void>;
  subagentPolicy:SubagentPolicy;
  constructor(options:ClaudeRuntimeOptions,cleanup:()=>Promise<void>){
    super();
    this.options=options;this.cleanup=cleanup;
    this.subagentPolicy=options.swarm?.role==='worker'?'off':normalizeSubagentPolicy(options.subagentPolicy);
    this.stdin=new Writable({write:(_chunk,_encoding,done)=>done(error('NATIVE_PROTOCOL_INVALID','Use the internal SDK frame boundary.')),
      final:done=>{void this.close().then(()=>done(),done);}});
  }
  setSubagentPolicy(policy:SubagentPolicy){
    this.subagentPolicy=this.options.swarm?.role==='worker'?'off':normalizeSubagentPolicy(policy);
  }
  private frame(value:unknown){if(!this.closed)this.stdout.write(JSON.stringify(value)+'\n');}
  private response(id:string,value:unknown,failed=false){this.frame({type:'control_response',response:{
    subtype:failed?'error':'success',request_id:id,...(failed?{error:String(value)}:{response:value})}});}
  sendFrame(raw:unknown,submitted?:()=>void){
    if(this.closed||this.closing)throw error('NATIVE_INPUT_UNAVAILABLE','SDK runtime has closed.');
    const frame=raw as Record<string,any>;
    if(frame.type==='control_response'){
      const cb=this.callbacks.get(frame.response?.request_id);if(!cb)return;
      this.callbacks.delete(frame.response.request_id);cb.cleanup();
      if(frame.response.subtype==='success')cb.resolve(frame.response.response);
      else cb.reject(error('NATIVE_PERMISSION_REJECTED','Crossnode rejected the interaction.'));
      return;
    }
    if(frame.type==='user'){
      this.suppressInitialContext();
      if(!this.query)throw error('NATIVE_INPUT_UNAVAILABLE','SDK session is not claimed.');
      this.queue.push({value:frame as SDKUserMessage,submitted});this.wake?.();this.wake=undefined;return;
    }
    if(frame.type!=='control_request')throw error('NATIVE_PROTOCOL_INVALID','Unsupported SDK host frame.');
    // This acknowledgement represents completion of public prewarm(), not a
    // native session. Real metadata is supplied only after a successful claim.
    if(frame.request?.subtype==='initialize'){
      this.initializeId=frame.request_id;
      queueMicrotask(()=>this.response(frame.request_id,{commands:[],models:[]}));return;
    }
    void this.control(frame.request).then(value=>this.response(frame.request_id,value),
      reason=>this.response(frame.request_id,reason instanceof Error?reason.message:'SDK control failed.',true));
  }
  ask(id:string,request:Record<string,unknown>,signal:AbortSignal):Promise<any>{
    if(this.closed||this.closing||signal.aborted)return Promise.reject(error('CANCELLED','SDK interaction cancelled.'));
    if(this.callbacks.has(id))return Promise.reject(error('NATIVE_PROTOCOL_INVALID','Duplicate SDK callback.'));
    return new Promise((resolve,reject)=>{
      const cancel=()=>{this.callbacks.delete(id);signal.removeEventListener('abort',cancel);
        this.frame({type:'control_cancel_request',request_id:id});reject(error('CANCELLED','SDK interaction cancelled.'));};
      this.callbacks.set(id,{resolve,reject,cleanup:()=>signal.removeEventListener('abort',cancel)});
      signal.addEventListener('abort',cancel,{once:true});
      this.frame({type:'control_request',request_id:id,request});
    });
  }
  private async *input():AsyncGenerator<SDKUserMessage>{
    while(!this.closed&&!this.closing){
      const item=this.queue.shift();
      if(item){this.inputYielded=true;item.submitted?.();yield item.value;}
      else await new Promise<void>(resolve=>{this.wake=resolve;});
    }
  }
  suppressInitialContext(){this.initialContextSuppressed=true;}
  prepareInitialContext():Promise<(ClaudeContextReading & {native_session_id:string})|undefined>{
    if(this.closed||this.closing||this.initialContextSuppressed||this.inputYielded)return Promise.resolve(undefined);
    if(this.initialContext)return this.initialContext;
    // Claim and its native identity survive a missing or slow metrics reply. A
    // real first turn joins the same claim and never waits for this summary.
    const read=(async()=>{
      const q=await this.claim(claudePermissionMode(this.options.nativeControls));
      if(this.closed||this.closing||this.initialContextSuppressed||this.inputYielded||!this.initialSessionId)return;
      const value=await q.getContextUsage({detail:'summary'});
      if(this.closed||this.closing||this.initialContextSuppressed||this.inputYielded)return;
      const context=claudeContextSummary(value);
      if(!context)return;
      const model=typeof value.model==='string'&&value.model.length>0&&value.model.length<=200&&!isClaudeSyntheticModel(value.model)?value.model:undefined;
      return {...context,observed_at:new Date().toISOString(),native_session_id:this.initialSessionId,...(model?{model}:{})};
    })();
    this.initialContext=new Promise(resolve=>{
      let settled=false;
      const finish=(value?:(ClaudeContextReading & {native_session_id:string}))=>{
        if(settled)return;settled=true;clearTimeout(timer);this.controller.signal.removeEventListener('abort',cancel);resolve(value);
      };
      const cancel=()=>finish();
      const timer=setTimeout(cancel,3000);timer.unref?.();
      this.controller.signal.addEventListener('abort',cancel,{once:true});
      if(this.controller.signal.aborted)cancel();
      read.then(finish,()=>finish());
    });
    return this.initialContext;
  }
  private claim(mode:Parameters<Query['setPermissionMode']>[0]):Promise<Query>{
    if(this.claiming)return this.claiming;
    this.claiming=(async()=>{
      if(!this.spare)throw error('NATIVE_INPUT_UNAVAILABLE','SDK spare is unavailable.');
      const query=this.spare.claim({prompt:this.input(),options:{cwd:this.options.cwd,permissionMode:mode}});
      this.query=query;
      // The reader stays active independently of the observation transport. Its
      // caller persists ordinary events in the existing durable journal.
      void (async()=>{
        try{for await(const message of query)this.frame(message);}
        catch{if(!this.closed&&!this.closing)this.emit('error',error('NATIVE_RUNTIME_EXITED','SDK output stream ended unexpectedly.'));}
        finally{void this.close();}
      })();
      let accepted=false;
      try{
        const claimed=await this.spare.claimed;
        accepted=true;
        if(typeof claimed.sessionId!=='string'||claimed.sessionId.length===0||claimed.sessionId.length>200)
          throw error('NATIVE_SESSION_UNCONFIRMED','SDK claim has no native session identity.');
        this.initialSessionId=claimed.sessionId;
        const metadata=await query.initializationResult();
        if(this.closed||this.closing)throw error('NATIVE_RUNTIME_CLOSED','SDK claim closed.');
        if(this.initializeId)this.response(this.initializeId,metadata);
        return query;
      }catch(e){
        const rejected=e as Error&{claim?:unknown};
        const reason=/^(cwd_not_found|env_key_not_claimable|project_settings_not_claimable|permission_mode_not_claimable)(?::|$)/.exec(rejected.message??'')?.[1];
        if(reason&&!accepted&&!rejected.claim&&!this.inputYielded)
          this.preclaimRefusal=Object.assign(error('CLAUDE_SDK_PRECLAIM_REJECTED','The SDK spare refused this session before it was claimed.'),{
            code:'CLAUDE_SDK_PRECLAIM_REJECTED' as const,prewarm_refusal:{reason,claimed:false as const,input_yielded:false as const}});
        // No catch-and-query fallback. In particular option_not_applied and
        // missing transport receipts do not establish that a prompt never ran.
        await this.close();throw e;
      }
    })();
    this.claimOutcome=this.claiming.then(()=>{},()=>{});
    return this.claiming;
  }
  private async control(request:Record<string,any>):Promise<unknown>{
    if(request.subtype==='set_permission_mode'){
      const query=await this.claim(request.mode);await query.setPermissionMode(request.mode);return {};
    }
    const q=this.query;
    if(!q)throw error('NATIVE_RUNTIME_NOT_CLAIMED','The SDK spare has no session yet.');
    switch(request.subtype){
      case 'apply_flag_settings':await q.applyFlagSettings(request.settings);return {};
      case 'mcp_status':return {mcpServers:await q.mcpServerStatus()};
      case 'mcp_reconnect':await q.reconnectMcpServer(request.serverName);return {};
      case 'get_context_usage':return q.getContextUsage({detail:'summary'});
      case 'get_usage':return q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({skipBehaviors:request.skip_behaviors!==false});
      case 'stop_task':await q.stopTask(request.task_id);return {};
      case 'interrupt':{
        // Public SDK interrupt does not expose cancel_queued. Preserve the
        // actual receipt; the shared core refuses reuse without cancellation proof.
        return await q.interrupt();
      }
      default:throw error('SESSION_CONTROL_UNSUPPORTED','No public SDK method for this control.');
    }
  }
  kill(){void this.close();return true;}
  close():Promise<void>{
    if(this.closing)return this.closing;
    this.closing=(async()=>{
      this.wake?.();this.wake=undefined;this.queue=[];
      for(const cb of this.callbacks.values()){cb.cleanup();cb.reject(error('CANCELLED','SDK runtime closed.'));}
      this.callbacks.clear();
      // SpareProcess.close() owns the claimed Query too. Closing both would
      // enter the SDK's process cleanup twice for the same native child.
      if(this.spare)this.spare.close();else this.query?.close();
      this.controller.abort();
      await (this.nativeExited??this.spare?.exited);
      this.closed=true;this.onFinished?.();
      this.stdout.end();this.stderr.end();this.emit('close',this.exitCode,this.signalCode);
      await this.cleanup();
    })();
    return this.closing;
  }
}
