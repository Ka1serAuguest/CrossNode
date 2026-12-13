import {randomUUID,createHash} from 'node:crypto';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';
import type {DatabaseSync} from 'node:sqlite';
import {fail,publicError} from '../../contracts/src/index.ts';
import type {Nodes} from './nodes.ts';
import type {LocalTerminalOptions,LocalTerminalResult,TerminalTransport} from './local-terminal.ts';
import {startRemoteTerminal} from './remote-terminal.ts';
import {terminalProcedures,terminalScopeSchema,type TerminalScope,type TerminalTarget,type TerminalNodeTarget,type TerminalRecord,type TerminalEvent} from './terminal-contracts.ts';

interface Ports {
  nodes:Nodes;
  resolveTarget(projectId:string,target:TerminalTarget):Promise<{local_root:string;targets:Array<Omit<TerminalNodeTarget,'kind'> & {kind?:'local'|'remote'}>}>|{local_root:string;targets:Array<Omit<TerminalNodeTarget,'kind'> & {kind?:'local'|'remote'}>};
  ensureConnected(nodeId:string,signal?:AbortSignal):Promise<unknown>;
  openLocal(options:LocalTerminalOptions):Promise<LocalTerminalResult>;
  openRemote?(nodeId:string,options:LocalTerminalOptions & {project_id:string}):Promise<LocalTerminalResult>;
  onExit?(record:TerminalRecord):void;
}
type Frame=Extract<TerminalEvent,{type:'output'}>;
type CreateInput=ReturnType<(typeof terminalProcedures)['terminals.create']['parse']>;
type ResolvedTarget=Awaited<ReturnType<Ports['resolveTarget']>>;
interface Attachment {id:string;ack:number;input:number;listener:(event:TerminalEvent)=>void;closed:boolean}
interface Live {record:TerminalRecord;abort:AbortController;transport?:TerminalTransport;ring:Frame[];bytes:number;decoder:StringDecoder;attachment?:Attachment;paused:boolean;closing?:Promise<void>}
const RING_BYTES=4*1024*1024,HIGH_WATER=512*1024,LOW_WATER=128*1024;
const sameScope=(a:TerminalScope,b:TerminalScope)=>a.project_id===b.project_id&&a.target.kind===b.target.kind&&a.target.id===b.target.id;
const active=(record:TerminalRecord)=>record.status==='running'||record.status==='starting';
const copy=(record:TerminalRecord):TerminalRecord=>({...record,target:{...record.target},...(record.error?{error:{...record.error}}:{})});

/** Human-owned PTYs. No input or transcript enters Agent tools or durable storage. */
export class Terminals {
  private live=new Map<string,Live>();
  private opening=new Map<string,Promise<TerminalRecord>>();
  private stopped=false;
  private db:DatabaseSync;
  private ports:Ports;
  constructor(db:DatabaseSync,ports:Ports){
    this.db=db;this.ports=ports;
    db.exec('CREATE TABLE IF NOT EXISTS user_terminals(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,target_kind TEXT NOT NULL,target_id TEXT NOT NULL,request_hash TEXT NOT NULL,record_json TEXT NOT NULL)');
    db.exec('CREATE INDEX IF NOT EXISTS user_terminals_target ON user_terminals(project_id,target_kind,target_id)');
    db.exec('CREATE TABLE IF NOT EXISTS terminal_ensure_requests(id TEXT PRIMARY KEY,request_hash TEXT NOT NULL,terminal_id TEXT NOT NULL)');
    for(const row of db.prepare("SELECT id,record_json FROM user_terminals WHERE json_extract(record_json,'$.status') IN ('running','starting')").all()){
      const record=JSON.parse(String(row.record_json)) as TerminalRecord;
      if(active(record)){record.status='disconnected';record.epoch=randomUUID();record.last_seq=0;record.updated_at=new Date().toISOString();record.error={code:'TERMINAL_RESTARTED',message:'The backend restarted; the original terminal is no longer attached.'};this.save(record);}
    }
  }
  private save(record:TerminalRecord){this.db.prepare('UPDATE user_terminals SET record_json=? WHERE id=?').run(JSON.stringify(record),record.id);}
  private stored(id:string):TerminalRecord{const record=this.live.get(id)?.record;if(record)return record;const row=this.db.prepare('SELECT record_json FROM user_terminals WHERE id=?').get(id);if(!row)fail('NOT_FOUND','Terminal not found.');return JSON.parse(String(row.record_json));}
  private async scope(value:unknown){const scope=terminalScopeSchema.parse(value);return {scope,resolved:await this.ports.resolveTarget(scope.project_id,scope.target)};}
  async targets(value:unknown):Promise<{default_node_id:'local';targets:TerminalNodeTarget[]}>{const {resolved}=await this.scope(value);return {default_node_id:'local',targets:[{node_id:'local',name:'This computer',kind:'local',connected:true},...resolved.targets.filter(node=>node.node_id!=='local').map(node=>({...node,kind:'remote' as const}))]};}
  async list(value:unknown){const {scope}=await this.scope(value);return {terminals:this.db.prepare('SELECT id,record_json FROM user_terminals WHERE project_id=? AND target_kind=? AND target_id=? ORDER BY rowid').all(scope.project_id,scope.target.kind,scope.target.id).map(row=>copy(this.live.get(String(row.id))?.record??JSON.parse(String(row.record_json))))};}
  async get(value:unknown){const input=terminalProcedures['terminals.get'].parse(value);await this.scope({project_id:input.project_id,target:input.target});const record=this.stored(input.terminal_id);if(!sameScope(record,input))fail('SCOPE_DENIED','Terminal belongs to a different conversation.');return copy(record);}
  async create(value:unknown):Promise<TerminalRecord>{
    const input=terminalProcedures['terminals.create'].parse(value);
    const {resolved}=await this.scope({project_id:input.project_id,target:input.target});
    return this.createResolved(input,resolved);
  }
  /** Resolve once, then synchronously select or publish the starting terminal.
   * No await separates this claim from createResolved's durable registration. */
  async ensure(value:unknown):Promise<TerminalRecord>{
    const input=terminalProcedures['terminals.create'].parse(value);
    const {resolved}=await this.scope({project_id:input.project_id,target:input.target});
    const {requestHash,cwd}=this.creation(input,resolved);
    const previous=this.db.prepare('SELECT request_hash,terminal_id FROM terminal_ensure_requests WHERE id=?').get(input.id);
    if(previous){
      if(previous.request_hash!==requestHash)fail('IDEMPOTENCY_CONFLICT','Terminal ensure identifier belongs to a different request.');
      const terminalId=String(previous.terminal_id);
      return this.opening.get(terminalId)??copy(this.stored(terminalId));
    }
    // A retry of an already-created ID must resolve that exact request, even
    // if another active terminal exists or the original terminal has exited.
    const exact=this.db.prepare('SELECT request_hash FROM user_terminals WHERE id=?').get(input.id);
    if(exact&&exact.request_hash!==requestHash)fail('IDEMPOTENCY_CONFLICT','Terminal identifier belongs to a different request.');
    const normalizedCwd=(value:string)=>input.node_id==='local'?path.resolve(value):value;
    const existing=exact?undefined:[...this.live.values()].find(state=>sameScope(state.record,input)&&state.record.node_id===input.node_id&&active(state.record)
      && (!input.shell||input.shell==='default'||state.record.shell===input.shell)
      && (!input.cwd||normalizedCwd(state.record.cwd)===normalizedCwd(cwd)));
    if(existing){
      this.db.prepare('INSERT INTO terminal_ensure_requests VALUES(?,?,?)').run(input.id,requestHash,existing.record.id);
      return this.opening.get(existing.record.id)??copy(existing.record);
    }
    const pending=this.createResolved(input,resolved);
    // createResolved has no await before registration. A validation failure
    // before registration leaves no alias and no lock to strand later callers.
    if(this.db.prepare('SELECT 1 FROM user_terminals WHERE id=?').get(input.id))
      this.db.prepare('INSERT INTO terminal_ensure_requests VALUES(?,?,?)').run(input.id,requestHash,input.id);
    return pending;
  }
  private creation(input:CreateInput,resolved:ResolvedTarget){
    if(this.stopped)fail('DISCONNECTED','Terminal service is closing.');
    const target=input.node_id==='local'?{node_id:'local',name:'This computer'}:resolved.targets.find(node=>node.node_id===input.node_id);
    if(!target)fail('SCOPE_DENIED','The selected machine is not part of this conversation.');
    if(input.node_id!=='local' && input.cwd && input.cwd!=='~')fail('INVALID_REQUEST','Remote terminals start in the account home; change directory in the terminal.');
    const cwd=input.node_id==='local'?input.cwd??resolved.local_root:'~';
    if(input.node_id==='local'&&!path.isAbsolute(cwd))fail('INVALID_REQUEST','Local terminal directory must be an absolute path.');
    const requestHash=createHash('sha256').update(JSON.stringify({...input,cwd})).digest('hex');
    return {target,cwd,requestHash};
  }
  private async createResolved(input:CreateInput,resolved:ResolvedTarget):Promise<TerminalRecord>{
    const {target,cwd,requestHash}=this.creation(input,resolved);
    const alias=this.db.prepare('SELECT terminal_id FROM terminal_ensure_requests WHERE id=?').get(input.id);
    if(alias&&alias.terminal_id!==input.id)fail('IDEMPOTENCY_CONFLICT','This identifier already refers to an ensured terminal.');
    const previous=this.db.prepare('SELECT request_hash FROM user_terminals WHERE id=?').get(input.id);
    if(previous){if(previous.request_hash!==requestHash)fail('IDEMPOTENCY_CONFLICT','Terminal identifier belongs to a different request.');return this.opening.get(input.id)??copy(this.stored(input.id));}
    const now=new Date().toISOString();
    const used=new Set([...this.live.values()].filter(state=>sameScope(state.record,input)&&state.record.node_id===input.node_id&&active(state.record))
      .map(state=>/^Terminal ([1-9]\d*)$/.exec(state.record.name)?.[1]).filter(Boolean).map(Number));
    let ordinal=1;while(used.has(ordinal))ordinal++;
    const record:TerminalRecord={id:input.id,project_id:input.project_id,target:input.target,node_id:input.node_id,name:`Terminal ${ordinal}`,username:target.username,
      shell:input.shell??'default',cwd,status:'starting',epoch:randomUUID(),last_seq:0,exit_code:null,created_at:now,updated_at:now};
    this.db.prepare('INSERT INTO user_terminals VALUES(?,?,?,?,?,?)').run(record.id,record.project_id,record.target.kind,record.target.id,requestHash,JSON.stringify(record));
    const state:Live={record,abort:new AbortController(),ring:[],bytes:0,decoder:new StringDecoder('utf8'),paused:false};this.live.set(record.id,state);
    const opening=(async()=>{
      try{
        const options:LocalTerminalOptions & {project_id:string}={cwd,cols:input.cols,rows:input.rows,shell:input.shell,project_id:input.project_id,signal:state.abort.signal,
          onData:data=>{if(active(record)&&!state.abort.signal.aborted)this.output(state,state.decoder.write(data));},
          onExit:result=>{const tail=state.decoder.end();if(tail)this.output(state,tail);record.exit_code=result.code;
            if(active(record)){record.status=result.code===null?'disconnected':'exited';record.updated_at=new Date().toISOString();this.save(record);this.notify(state,{type:'state',terminal:copy(record)});this.ports.onExit?.(copy(record));}this.trimExited();},
          onError:error=>{record.error=publicError(error);this.notify(state,{type:'state',terminal:copy(record)});}};
        if(input.node_id!=='local')await this.ports.ensureConnected(input.node_id,state.abort.signal);
        state.abort.signal.throwIfAborted();
        const result=input.node_id==='local'?await this.ports.openLocal(options):await (this.ports.openRemote?.(input.node_id,options)??startRemoteTerminal(this.ports.nodes,input.node_id,options));
        state.transport=result.transport;
        if(state.paused)state.transport.pause();
        if(state.abort.signal.aborted||this.stopped){await result.transport.close();state.abort.signal.throwIfAborted();fail('DISCONNECTED','Terminal service is closing.');}
        Object.assign(record,{shell:result.shell,username:result.user,cwd:result.cwd,updated_at:new Date().toISOString()});
        if(record.status==='starting')record.status='running';this.save(record);this.flow(state);this.notify(state,{type:'state',terminal:copy(record)});return copy(record);
      }catch(error){if(active(record)){record.status=state.abort.signal.aborted?'disconnected':'failed';record.error=publicError(error);record.updated_at=new Date().toISOString();this.save(record);this.notify(state,{type:'state',terminal:copy(record)});}throw error;}
    })();this.opening.set(input.id,opening);
    try{return await opening;}finally{this.opening.delete(input.id);}
  }
  private notify(state:Live,event:TerminalEvent){const listener=state.attachment;if(!listener||listener.closed)return;try{listener.listener(event);}catch{listener.closed=true;if(state.attachment===listener)state.attachment=undefined;this.flow(state);}}
  private output(state:Live,text:string){
    if(!text)return;
    // StringDecoder handles UTF-8 byte boundaries; split bounded frames without cutting UTF-16 pairs.
    for(let at=0;at<text.length;){let end=Math.min(text.length,at+16384);if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1]))end--;const data=text.slice(at,end);at=end;
      const size=Buffer.byteLength(data);state.record.last_seq+=size;const frame:Frame={type:'output',epoch:state.record.epoch,seq:state.record.last_seq,data};state.ring.push(frame);state.bytes+=size;
      while(state.bytes>RING_BYTES&&state.ring.length>1)state.bytes-=Buffer.byteLength(state.ring.shift()!.data);
      this.notify(state,frame);
    }this.flow(state);
  }
  private flow(state:Live){const pending=state.attachment&&!state.attachment.closed?state.record.last_seq-state.attachment.ack:0;
    if(!state.paused&&pending>HIGH_WATER){state.paused=true;state.transport?.pause();}
    else if(state.paused&&pending<LOW_WATER){state.paused=false;state.transport?.resume();}
  }
  private trimExited(){const retained=[...this.live.values()].filter(state=>!active(state.record)&&!state.attachment).sort((a,b)=>a.record.updated_at.localeCompare(b.record.updated_at));
    let bytes=retained.reduce((sum,state)=>sum+state.bytes,0);for(const state of retained){if(bytes<=32*1024*1024)break;bytes-=state.bytes;state.ring=[];state.bytes=0;}
  }
  async attach(value:TerminalScope & {terminal_id:string;after_seq?:number;epoch?:string},listener:(event:TerminalEvent)=>void){
    const record=await this.get({project_id:value.project_id,target:value.target,terminal_id:value.terminal_id});
    const state=this.live.get(record.id);if(!state)fail('TERMINAL_DISCONNECTED','This terminal cannot be restored after the backend restarted.');
    const after=value.after_seq??0;if(!Number.isSafeInteger(after)||after<0)fail('INVALID_REQUEST','Invalid terminal output cursor.');
    const first=state.ring[0],start=first?first.seq-Buffer.byteLength(first.data):state.record.last_seq;
    const gap=!!value.epoch&&value.epoch!==record.epoch||after<start||after>state.record.last_seq;
    const cursor=gap?start:after;
    if(state.attachment){const old=state.attachment;old.closed=true;try{old.listener({type:'detached',reason:'superseded'});}catch{}}
    const attachment:Attachment={id:randomUUID(),ack:cursor,input:0,listener,closed:false};state.attachment=attachment;this.flow(state);
    const assertAttached=()=>{if(attachment.closed||state.attachment!==attachment)fail('TERMINAL_DETACHED','This terminal view was replaced.');};
    return {attachment_id:attachment.id,epoch:record.epoch,gap,replay:state.ring.filter(frame=>frame.seq>cursor).map(frame=>({...frame})),
      write:async(input:{epoch:string;input_seq:number;data:string})=>{assertAttached();if(state.record.status!=='running'||!state.transport)fail('TERMINAL_DISCONNECTED','The terminal is not running.');
        if(input.epoch!==state.record.epoch||!Number.isSafeInteger(input.input_seq)||input.input_seq!==attachment.input+1)fail('TERMINAL_INPUT_SEQUENCE','Terminal input was duplicated or belongs to an old connection.');
        if(typeof input.data!=='string'||Buffer.byteLength(input.data)>65536)fail('INVALID_REQUEST','Terminal input frame is too large.');
        attachment.input=input.input_seq;await state.transport.write(input.data);},
      resize:async(cols:number,rows:number)=>{assertAttached();if(!Number.isInteger(cols)||!Number.isInteger(rows)||cols<2||cols>1000||rows<1||rows>1000)fail('INVALID_REQUEST','Invalid terminal size.');await state.transport?.resize(cols,rows);},
      ack:(seq:number)=>{assertAttached();if(!Number.isSafeInteger(seq)||seq<attachment.ack||seq>state.record.last_seq)fail('INVALID_REQUEST','Invalid terminal acknowledgement.');attachment.ack=seq;this.flow(state);},
      detach:()=>{if(attachment.closed)return;attachment.closed=true;if(state.attachment===attachment)state.attachment=undefined;this.flow(state);this.trimExited();},
    };
  }
  async close(value:unknown){const input=terminalProcedures['terminals.close'].parse(value);await this.get(input);await this.stop(input.terminal_id,'exited');
    // Explicitly closing a historical/disconnected record dismisses recovery as
    // well. It must not remain eligible for automatic local-terminal recovery.
    const record=this.stored(input.terminal_id);if(record.status!=='exited'){record.status='exited';record.updated_at=new Date().toISOString();this.save(record);}
    return copy(record);}
  private stop(id:string,status:'exited'|'disconnected'='disconnected',reason?:{code:string;message:string}){const state=this.live.get(id);if(!state)return Promise.resolve();return state.closing??=(async()=>{
    state.abort.abort();state.transport?.resume();if(active(state.record)){state.record.status=status;if(reason)state.record.error={...reason};state.record.updated_at=new Date().toISOString();this.save(state.record);this.notify(state,{type:'state',terminal:copy(state.record)});}
    try{await state.transport?.close();const pending=this.opening.get(id);if(pending)await pending.catch(()=>{});}
    finally{
      this.notify(state,{type:'detached',reason:'closed'});
      if(state.attachment)state.attachment.closed=true;
      state.attachment=undefined;state.ring=[];state.bytes=0;this.live.delete(id);
    }
  })();}
  isNodeBusy(nodeId:string){return [...this.live.values()].some(state=>state.record.node_id===nodeId&&active(state.record));}
  listActive(projectId?:string):TerminalRecord[]{return [...this.live.values()].filter(state=>active(state.record)&&(!projectId||state.record.project_id===projectId)).map(state=>copy(state.record));}
  async closeTarget(scope:TerminalScope){await Promise.allSettled([...this.live.values()].filter(state=>sameScope(state.record,scope)).map(state=>this.stop(state.record.id)));}
  async closeProject(projectId:string){await Promise.allSettled([...this.live.values()].filter(state=>state.record.project_id===projectId).map(state=>this.stop(state.record.id,'disconnected',{code:'TERMINAL_PROJECT_CLOSED',message:'The project was closed. Open a new terminal to continue.'})));}
  async closeNode(nodeId:string){await Promise.allSettled([...this.live.values()].filter(state=>state.record.node_id===nodeId).map(state=>this.stop(state.record.id,'disconnected',{code:'TERMINAL_NODE_DISCONNECTED',message:'The terminal machine disconnected. Reconnect it before opening a new terminal.'})));}
  async closeAll(){this.stopped=true;await Promise.allSettled([...this.live.keys()].map(id=>this.stop(id,'disconnected',{code:'TERMINAL_APP_CLOSED',message:'The application closed. Open a new terminal to continue.'})));}
}
