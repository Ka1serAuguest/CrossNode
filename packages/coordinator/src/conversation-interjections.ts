import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { Conversation, ConversationTurn } from './conversations.ts';
import { conversationProcedures } from './conversation-contracts.ts';
import { hash, canonical } from '../../p0-host/src/hash.ts';
import { fail, publicError } from '../../contracts/src/index.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import type { Host } from '../../p0-host/src/host.ts';
import { Artifacts } from './artifacts.ts';
import { validateSessionAttachments } from './session-attachments.ts';
import { imageLimitsForProvider } from '../../agent-host/src/image-input.ts';
import type { NativeInterjectionResult, NativeInterjectionCapability } from '../../agent-host/src/native-interjection.ts';
import type { AssistantOutput } from '../../contracts/src/assistant-output.ts';

/** Submission position is presentation evidence, not proof the model has read the input. */
export interface InterjectionDisplayAnchor {
  session_id: string; message_id: string | null; offset: number; event_sequence: number | null;
  /** Recorded predecessors survive a provider retracting or replacing its current draft. */
  previous?: Array<{message_id: string; offset: number}>;
}
export function captureInterjectionDisplayAnchor(sessionId: string, output: AssistantOutput, sequence: number | null): InterjectionDisplayAnchor | undefined {
  if (output.rebuilding) return;
  const visible = output.messages.filter(message => message.text.length > 0);
  const last = visible.at(-1);
  // A retained message ID/offset remains valid even when older history was capped.
  // A wholly empty, truncated projection cannot establish a before-output point.
  if (output.truncated && !last) return;
  return { session_id: sessionId, message_id: last?.id ?? null, offset: last?.text.length ?? 0, event_sequence: sequence,
    previous: visible.slice(0, -1).map(message => ({message_id:message.id, offset:message.text.length})) };
}

type Row = Record<string, SQLOutputValue>;
export interface ConversationInterjection {
  id: string; conversation_id: string; branch_id: string | null;
  sequence?: number;
  target_session_id: string | null; delivered_session_id: string | null;
  status: 'queued' | 'dispatching' | 'accepted' | 'rejected' | 'unknown' | 'cancelled' | 'paused';
  delivery: 'current_turn' | 'native_queue' | 'next_turn' | null;
  text: string; attachments: ConversationTurn['attachments'];
  created_at: string; updated_at: string;
  native_message_id: string | null;
  display_anchor?: InterjectionDisplayAnchor;
  error: {code: string; message: string} | null;
}
interface Ports {
  get: (id: string) => Conversation;
  host: (project: string) => Host;
  capability: (conversation: string, session: string) => NativeInterjectionCapability;
  deliver: (conversation: string, session: string, input: {id: string; text: string}) => Promise<NativeInterjectionResult>;
  send: (input: unknown, queueId: string) => Promise<{turn: ConversationTurn} | void>;
  allowed: (id: string) => boolean;
  ensureBranch: (id: string) => string;
  pathIds: (id: string) => string[];
  accepted?: (sessionId: string, id: string, nativeId: string | null) => void;
  displayAnchor?: (sessionId: string) => InterjectionDisplayAnchor | undefined;
  interrupt?: (conversationId: string, sessionId: string) => void;
  profileRevisionCompatible: (profileId: string, revision: number) => boolean;
}

/** A durable input is distinct from a model execution. Never replay uncertain native delivery. */
export class ConversationInterjections {
  onChange?: (event: {conversation_id:string;id:string;status:ConversationInterjection['status']}) => void;
  private db: DatabaseSync;
  private ports: Ports;
  private closing = false;
  private stops = new Map<string, number>();
  private work = new Map<string, Promise<void>>();
  private drains = new Map<string, Promise<void>>();
  constructor(db: DatabaseSync, ports: Ports) {
    this.db=db;this.ports=ports;
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_interjections(
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,conversation_id TEXT NOT NULL,
      branch_id TEXT,target_session_id TEXT,delivered_session_id TEXT,key TEXT NOT NULL,request_hash TEXT NOT NULL,
      text TEXT NOT NULL,attachments_json TEXT NOT NULL,snapshot_json TEXT NOT NULL,status TEXT NOT NULL,
      delivery TEXT,native_message_id TEXT,error_json TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      UNIQUE(conversation_id,key));
      CREATE INDEX IF NOT EXISTS conversation_interjections_queue ON conversation_interjections(conversation_id,status,sequence);`);
    if (!db.prepare('PRAGMA table_info(conversation_interjections)').all().some(row => row.name === 'display_anchor_json'))
      db.exec('ALTER TABLE conversation_interjections ADD COLUMN display_anchor_json TEXT');
    if (!db.prepare('PRAGMA table_info(conversation_interjections)').all().some(row => row.name === 'priority'))
      db.exec('ALTER TABLE conversation_interjections ADD COLUMN priority INTEGER NOT NULL DEFAULT 0');
    const now = new Date().toISOString();
    db.prepare("UPDATE conversation_interjections SET status='unknown',error_json=?,updated_at=? WHERE status='dispatching'")
      .run(JSON.stringify({code:'DELIVERY_UNCONFIRMED',message:'Delivery was interrupted. This input was not replayed.'}),now);
    db.prepare("UPDATE conversation_interjections SET status='paused',error_json=?,updated_at=? WHERE status='queued'")
      .run(JSON.stringify({code:'COORDINATOR_RESTARTED',message:'Queued input is paused after restart.'}),now);
  }
  private row(id: string) {
    const row = this.db.prepare('SELECT * FROM conversation_interjections WHERE id=?').get(id);
    if (!row) fail('NOT_FOUND','Input not found.');
    return row;
  }
  private view(row: Row): ConversationInterjection {
    const nullable = (value: SQLOutputValue) => typeof value === 'string' ? value : null;
    return {id:String(row.id),sequence:Number(row.sequence),conversation_id:String(row.conversation_id),branch_id:nullable(row.branch_id),
      target_session_id:nullable(row.target_session_id),delivered_session_id:nullable(row.delivered_session_id),
      status:String(row.status) as ConversationInterjection['status'],delivery:nullable(row.delivery) as ConversationInterjection['delivery'],
      text:String(row.text),attachments:JSON.parse(String(row.attachments_json)),created_at:String(row.created_at),updated_at:String(row.updated_at),
      native_message_id:nullable(row.native_message_id),error:row.error_json?JSON.parse(String(row.error_json)):null,
      ...(row.display_anchor_json ? {display_anchor:JSON.parse(String(row.display_anchor_json))} : {})};
  }
  private current(id: string) {
    if (this.closing) fail('BUSY','Coordinator is shutting down.');
    const conversation = this.ports.get(id);
    if (conversation.deleted) fail('CONVERSATION_DELETED','Conversation was deleted.');
    if (conversation.archived) fail('CONVERSATION_ARCHIVED','Unarchive the conversation before sending input.');
    const host = this.ports.host(conversation.project_id);
    if (host.closed || host.maintenance || !this.ports.allowed(id)) fail('BUSY','Conversation is unavailable.');
    return conversation;
  }
  private sameProfileRevision(conversation: Conversation, revision: number) {
    return revision === conversation.expected_profile_revision ||
      this.ports.profileRevisionCompatible(conversation.agent_profile_id, revision);
  }
  list(input: unknown) {
    const {conversation_id} = conversationProcedures['conversations.interjections'].parse(input);
    const c = this.ports.get(conversation_id);
    const paths=new Set(this.ports.pathIds(conversation_id));
    return this.db.prepare('SELECT * FROM conversation_interjections WHERE conversation_id=? ORDER BY sequence')
      .all(conversation_id).filter(row=>row.branch_id===(c.branch_id??null)||
        (row.status==='accepted'&&row.delivery!=='next_turn'&&paths.has(String(row.target_session_id))))
      .map(row=>this.view(row));
  }
  get(input: unknown) {
    const args=conversationProcedures['conversations.interjection.get'].parse(input);
    this.ports.get(args.conversation_id);
    const row=this.row(args.id);
    if(row.conversation_id!==args.conversation_id)fail('SCOPE_DENIED','Input belongs to another conversation.');
    return this.view(row);
  }
  private set(id:string,status:ConversationInterjection['status'],error:ConversationInterjection['error']=null,
    extra:{delivery?:ConversationInterjection['delivery'];session?:string;nativeId?:string}={}) {
    this.db.prepare(`UPDATE conversation_interjections SET status=?,error_json=?,updated_at=?,
      delivery=COALESCE(?,delivery),delivered_session_id=COALESCE(?,delivered_session_id),native_message_id=COALESCE(?,native_message_id) WHERE id=?`)
      .run(status,error?JSON.stringify(error):null,new Date().toISOString(),extra.delivery??null,extra.session??null,extra.nativeId??null,id);
    try {this.onChange?.({conversation_id:String(this.row(id).conversation_id),id,status});} catch { /* Delivery state is durable even if its notification fails. */ }
  }
  hasOutstanding(conversationId:string, except?:string) {
    return !!this.db.prepare("SELECT 1 FROM conversation_interjections WHERE conversation_id=? AND id<>? AND status IN ('queued','dispatching') LIMIT 1")
      .get(conversationId,except??'');
  }
  hasUncertain(conversationId:string, pathIds:string[]) {
    const paths = new Set(pathIds);
    return this.db.prepare("SELECT target_session_id,delivered_session_id FROM conversation_interjections WHERE conversation_id=? AND status='unknown'")
      .all(conversationId).some(row=>paths.has(String(row.target_session_id))||paths.has(String(row.delivered_session_id)));
  }
  private nextPriority(conversationId: string) {
    const row = this.db.prepare('SELECT COALESCE(MAX(priority), 0) AS max_priority FROM conversation_interjections WHERE conversation_id=?').get(conversationId);
    return Number(row?.max_priority ?? 0) + 1;
  }
  private canSteerActiveSession(
    c: Conversation,
    running: Row | undefined,
    attachmentsLength: number,
    snapshot: { settings: unknown; runtime_options: unknown },
  ) {
    if (!c.active_session_id || attachmentsLength > 0 || running?.status !== 'running') return false;
    const activeProfile = running.agent_profile_json ? JSON.parse(String(running.agent_profile_json)) : null;
    const activeOptions = running.inference_options_json ? JSON.parse(String(running.inference_options_json)) : {};
    const activeTurn = this.db.prepare('SELECT settings_json FROM conversation_turns WHERE id=?').get(c.active_session_id);
    const activeSettings = activeTurn?.settings_json ? JSON.parse(String(activeTurn.settings_json)) : null;
    return activeProfile?.profile_id === c.agent_profile_id &&
      this.sameProfileRevision(c, activeProfile.profile_revision) &&
      canonical(activeOptions) === canonical(snapshot.runtime_options) &&
      !!activeSettings &&
      canonical(snapshot.settings) === canonical(activeSettings) &&
      canonical(snapshot.settings) === canonical(c.settings) &&
      canonical(snapshot.runtime_options) === canonical(c.runtime_options) &&
      this.ports.capability(c.id, c.active_session_id).supported;
  }
  submit(input:unknown):ConversationInterjection {
    try {
      const args=conversationProcedures['conversations.interject'].parse(input), digest=hash(canonical(args));
      const old=this.db.prepare('SELECT * FROM conversation_interjections WHERE id=? OR (conversation_id=? AND key=?)')
        .get(args.id,args.conversation_id,args.idempotency_key);
      if(old) {
        if(old.id!==args.id||old.conversation_id!==args.conversation_id||old.request_hash!==digest)
          fail('IDEMPOTENCY_CONFLICT','This input identity is already bound to another message.');
        return this.view(old);
      }
      const c=this.current(args.conversation_id);
      if(c.revision!==args.expected_revision) fail('VERSION_CONFLICT','Conversation settings changed.');
      if(!c.agent_profile||c.agent_profile.archived_at)
        fail('AGENT_PROFILE_ARCHIVED','The conversation Agent is no longer available.');
      if(c.status==='unknown') fail('CONVERSATION_RESULT_UNKNOWN','Explicitly choose a new context before sending.');
      const count=this.db.prepare("SELECT COUNT(*) n FROM conversation_interjections WHERE conversation_id=? AND status IN ('queued','dispatching','paused')").get(c.id)!;
      if(Number(count.n)>=32)fail('BUSY','This conversation already has 32 pending inputs.');
      const artifacts=new Artifacts(this.db);
      const attachments=args.attachments.map(({artifact_id})=>({...artifacts.get(artifact_id,c.project_id),artifact_id}));
      validateSessionAttachments(attachments, imageLimitsForProvider(c.agent_profile.provider));
      const isSteer = args.mode === 'steer';
      // Steering jumps the queue but never stops the running reply on its own (native Claude Code
      // semantics: Enter never interrupts, only Esc does). Interrupting is an explicit owner choice.
      const interruptOnUnsteerable = false;
      const snapshot={settings:args.settings??c.settings,runtime_options:args.runtime_options??c.runtime_options,
        profile_id:c.agent_profile_id,profile_revision:c.agent_profile.revision,stop_generation:this.stops.get(c.id)??0,
        ...(isSteer || interruptOnUnsteerable ? { resume_authorized: true } : {})};
      const running=c.active_session_id?this.db.prepare('SELECT agent_profile_json,inference_options_json,status FROM agent_sessions WHERE id=?').get(c.active_session_id):undefined;
      // Altered settings and new attachments need a new scoped execution, never a widened running grant.
      const native=(args.mode==='auto'||isSteer) &&
        (isSteer || !this.hasOutstanding(c.id)) &&
        this.canSteerActiveSession(c, running, attachments.length, snapshot);
      const priority = isSteer || interruptOnUnsteerable ? this.nextPriority(c.id) : 0;
      const now=new Date().toISOString();
      const branch=c.branch_id??this.ports.ensureBranch(c.id);
      const displayAnchor = native ? this.ports.displayAnchor?.(c.active_session_id!) : undefined;
      this.db.prepare(`INSERT INTO conversation_interjections(id,conversation_id,branch_id,target_session_id,key,request_hash,
        text,attachments_json,snapshot_json,status,delivery,created_at,updated_at,display_anchor_json,priority) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(args.id,c.id,branch,c.active_session_id??c.last_session_id,args.idempotency_key,digest,args.text,
          JSON.stringify(attachments),JSON.stringify(snapshot),native?'dispatching':'queued',native?null:'next_turn',now,now,
          displayAnchor ? JSON.stringify(displayAnchor) : null, priority);
      if(native) {
        const task=this.deliver(args.id,c.active_session_id!,interruptOnUnsteerable);
        this.work.set(args.id,task);void task.finally(()=>this.work.delete(args.id)).catch(()=>{});
      } else {
        if (interruptOnUnsteerable && c.active_session_id && (running?.status === 'running' || c.status === 'running')) {
          this.ports.interrupt?.(c.id, c.active_session_id);
        }
        this.schedule(c.id);
      }
      return this.view(this.row(args.id));
    } catch(error) { markRequestRejected(error);throw error; }
  }
  private async deliver(id:string,sessionId:string,interruptOnRetryable=false) {
    const row=this.row(id);
    try {
      const result=await this.ports.deliver(String(row.conversation_id),sessionId,{id,text:String(row.text)});
      if(result.status==='accepted') {
        this.set(id,'accepted',null,{delivery:result.delivery,session:sessionId,nativeId:result.native_message_id});
        try { this.ports.accepted?.(sessionId,id,result.native_message_id??null); } catch { /* anchor is best-effort */ }
      }
      else if(result.status==='unknown') this.set(id,'unknown',{code:result.reason??'DELIVERY_UNCONFIRMED',message:'The Agent receipt is unconfirmed. This message was not replayed.'});
      else if(['UNSUPPORTED','UNSUPPORTED_RUNTIME_PROTOCOL','NATIVE_DELIVERY_UNVERIFIED','NO_ACTIVE_TURN','RUNTIME_NOT_READY','STEERING_UNSUPPORTED','NATIVE_STEERING_UNSUPPORTED','TURN_NOT_READY','TURN_MISMATCH','CONTROL_IN_PROGRESS','INTERJECTION_LIMIT','CONTROL_EXPIRED','CONTROL_CAPACITY'].includes(result.reason??'')) {
        const c=this.ports.get(String(row.conversation_id));
        const snapshot=JSON.parse(String(row.snapshot_json));
        const stopped=(snapshot.stop_generation??0)!==(this.stops.get(c.id)??0);
        const unavailable=c.deleted?'CONVERSATION_DELETED':c.archived?'CONVERSATION_ARCHIVED':null;
        const shouldPause=Boolean(unavailable||this.closing||stopped||c.status==='cancelled'||!this.ports.allowed(c.id));
        if (!shouldPause && interruptOnRetryable && c.active_session_id === sessionId) {
          const nextSnapshot = { ...snapshot, resume_authorized: true };
          const nextPriority = this.nextPriority(c.id);
          this.db.prepare('UPDATE conversation_interjections SET snapshot_json=?, priority=? WHERE id=?')
            .run(JSON.stringify(nextSnapshot), nextPriority, id);
          this.set(id, 'queued', null, { delivery: 'next_turn' });
          this.ports.interrupt?.(c.id, sessionId);
          this.schedule(c.id);
        } else {
          this.set(id,shouldPause?'paused':'queued',
            unavailable?{code:unavailable,message:'Queued input is paused. Restore the conversation before resuming it explicitly.'}:null,{delivery:'next_turn'});
          this.schedule(c.id);
        }
      } else this.set(id,'rejected',{code:result.reason??'INPUT_REJECTED',message:'The Agent rejected this input before delivery.'});
    } catch { this.set(id,'unknown',{code:'DELIVERY_UNCONFIRMED',message:'Delivery ended without a confirmed receipt. This input was not replayed.'}); }
  }
  schedule(id:string) {
    if(this.closing||this.drains.has(id))return;
    const work=Promise.resolve().then(()=>this.drain(id)).finally(()=>this.drains.delete(id));
    this.drains.set(id,work);void work.catch(()=>{});
  }
  async reconcile() {
    if(this.closing)return;
    for(const row of this.db.prepare("SELECT DISTINCT conversation_id FROM conversation_interjections WHERE status='queued'").all())
      this.schedule(String(row.conversation_id));
    await Promise.allSettled([...this.drains.values()]);
  }
  private async drain(conversationId:string) {
    const row=this.db.prepare("SELECT * FROM conversation_interjections WHERE conversation_id=? AND status='queued' ORDER BY priority DESC, sequence ASC LIMIT 1").get(conversationId);
    if(!row||this.closing)return;
    let c:Conversation;
    try {c=this.current(conversationId);} catch(error) {
      const code=publicError(error).code;
      this.pause(conversationId,['CONVERSATION_ARCHIVED','CONVERSATION_DELETED'].includes(code)?code:'PROJECT_UNAVAILABLE');return;
    }
    if(c.active_session_id||c.cleanup_pending)return;
    const snapshot=JSON.parse(String(row.snapshot_json));
    if(c.status==='unknown'||(!snapshot.resume_authorized&&['cancelled','failed'].includes(c.status))) {this.pause(c.id,'PREVIOUS_TURN_STOPPED');return;}
    if((snapshot.stop_generation??0)!==(this.stops.get(c.id)??0)) {this.pause(c.id,'OWNER_STOPPED');return;}
    if((c.branch_id??null)!==row.branch_id||c.agent_profile_id!==snapshot.profile_id||!this.sameProfileRevision(c,snapshot.profile_revision)||
      canonical(c.settings)!==canonical(snapshot.settings)) {this.pause(c.id,'SETTINGS_CHANGED');return;}
    const sessionId='input-turn-'+hash(String(row.id)).slice(7,39);
    this.set(String(row.id),'dispatching',null,{delivery:'next_turn',session:sessionId});
    try {
      await this.ports.send({conversation_id:c.id,id:sessionId,idempotency_key:sessionId,expected_revision:c.revision,
        text:String(row.text),attachments:JSON.parse(String(row.attachments_json)).map((a:{artifact_id:string})=>({artifact_id:a.artifact_id})),
        runtime_options:snapshot.runtime_options,settings:snapshot.settings},String(row.id));
      this.set(String(row.id),'accepted',null,{delivery:'next_turn',session:sessionId});
    } catch(error) {
      const recorded=this.db.prepare('SELECT status FROM conversation_turns WHERE id=?').get(sessionId);
      const safe=publicError(error);
      this.set(String(row.id),recorded?'accepted':'paused',recorded?null:safe,{delivery:'next_turn',session:sessionId});
    }
  }
  cancel(input:unknown) {
    try {
      const args=conversationProcedures['conversations.interjection.cancel'].parse(input);
      this.ports.get(args.conversation_id);
      const row=this.row(args.id);
      if(row.conversation_id!==args.conversation_id)fail('SCOPE_DENIED','Input belongs to another conversation.');
      if(!['queued','paused','cancelled'].includes(String(row.status)))fail('BUSY','This input may already have been delivered. Stop the active reply instead.');
      this.set(args.id,'cancelled');return this.view(this.row(args.id));
    } catch(error) {markRequestRejected(error);throw error;}
  }
  resume(input:unknown) {
    try {
      const args=conversationProcedures['conversations.interjection.resume'].parse(input);
      const c=this.current(args.conversation_id),row=this.row(args.id);
      if(row.conversation_id!==c.id||(c.branch_id??null)!==row.branch_id)fail('SCOPE_DENIED','Input belongs to another conversation version.');
      if(row.status!=='paused')fail('BUSY','Only a paused, undelivered input can be resumed.');
      if(c.status==='unknown')fail('CONVERSATION_RESULT_UNKNOWN','Resolve the unknown context before resuming input.');
      this.db.prepare('UPDATE conversation_interjections SET snapshot_json=? WHERE id=?').run(JSON.stringify({settings:c.settings,
        runtime_options:c.runtime_options,profile_id:c.agent_profile_id,profile_revision:c.expected_profile_revision,
        stop_generation:this.stops.get(c.id)??0,resume_authorized:true}),args.id);
      this.set(args.id,'queued');this.schedule(c.id);return this.view(this.row(args.id));
    } catch(error) {markRequestRejected(error);throw error;}
  }
  pauseItem(input:unknown) {
    try {
      const args=conversationProcedures['conversations.interjection.pause'].parse(input);
      const c=this.current(args.conversation_id),row=this.row(args.id);
      if(row.conversation_id!==c.id||(c.branch_id??null)!==row.branch_id)fail('SCOPE_DENIED','Input belongs to another conversation version.');
      if(row.status==='paused')return this.view(row);
      if(row.status!=='queued')fail('BUSY','This input is already being delivered or has finished.');
      const result=this.db.prepare("UPDATE conversation_interjections SET status='paused',error_json=?,updated_at=? WHERE id=? AND status='queued'")
        .run(JSON.stringify({code:'EDITING',message:'Editing queued input.'}),new Date().toISOString(),args.id);
      if(Number(result.changes)!==1)fail('BUSY','This input is already being delivered or has finished.');
      try {this.onChange?.({conversation_id:c.id,id:args.id,status:'paused'});} catch {}
      return this.view(this.row(args.id));
    } catch(error) {markRequestRejected(error);throw error;}
  }
  edit(input:unknown) {
    try {
      const args=conversationProcedures['conversations.interjection.edit'].parse(input);
      const c=this.current(args.conversation_id),row=this.row(args.id);
      if(row.conversation_id!==c.id||(c.branch_id??null)!==row.branch_id)fail('SCOPE_DENIED','Input belongs to another conversation version.');
      if(!['queued','paused'].includes(String(row.status)))fail('BUSY','This input has already been delivered and cannot be edited.');
      const currentAttachments=JSON.parse(String(row.attachments_json)) as ConversationTurn['attachments'];
      const removeSet=new Set(args.remove_attachment_ids??[]);
      const nextAttachments=removeSet.size?currentAttachments.filter(a=>!removeSet.has(a.artifact_id)):currentAttachments;
      if(!args.text && nextAttachments.length===0)fail('INVALID_INPUT','Write a message or keep an attachment.');
      const now=new Date().toISOString();
      const shouldResume=args.resume && row.status==='paused';
      if(shouldResume && c.status==='unknown')fail('CONVERSATION_RESULT_UNKNOWN','Resolve the unknown context before resuming input.');
      const nextStatus=shouldResume?'queued':String(row.status);
      const nextSnapshot=shouldResume
        ? JSON.stringify({settings:c.settings,runtime_options:c.runtime_options,profile_id:c.agent_profile_id,
            profile_revision:c.expected_profile_revision,stop_generation:this.stops.get(c.id)??0,resume_authorized:true})
        : String(row.snapshot_json);
      const nextError=shouldResume?null:(row.error_json===null?null:String(row.error_json));
      const result=this.db.prepare("UPDATE conversation_interjections SET text=?,attachments_json=?,snapshot_json=?,status=?,error_json=?,updated_at=? WHERE id=? AND status IN ('queued','paused')")
        .run(args.text,JSON.stringify(nextAttachments),nextSnapshot,nextStatus,nextError,now,args.id);
      if(Number(result.changes)!==1)fail('BUSY','This input has already been delivered and cannot be edited.');
      try {this.onChange?.({conversation_id:c.id,id:args.id,status:nextStatus as ConversationInterjection['status']});} catch {}
      if(nextStatus==='queued')this.schedule(c.id);
      return this.view(this.row(args.id));
    } catch(error) {markRequestRejected(error);throw error;}
  }
  sendNow(input:unknown) {
    try {
      const args=conversationProcedures['conversations.interjection.send_now'].parse(input);
      const c=this.current(args.conversation_id),row=this.row(args.id);
      if(row.conversation_id!==c.id||(c.branch_id??null)!==row.branch_id)fail('SCOPE_DENIED','Input belongs to another conversation version.');
      if(!['queued','paused'].includes(String(row.status)))fail('BUSY','This input is already being delivered or has finished.');
      if(c.status==='unknown')fail('CONVERSATION_RESULT_UNKNOWN','Resolve the unknown context before sending input.');
      const attachments=JSON.parse(String(row.attachments_json)) as ConversationTurn['attachments'];
      const snapshot={settings:c.settings,runtime_options:c.runtime_options,profile_id:c.agent_profile_id,
        profile_revision:c.expected_profile_revision,stop_generation:this.stops.get(c.id)??0,resume_authorized:true};
      const priority=this.nextPriority(c.id);
      const running=c.active_session_id?this.db.prepare('SELECT agent_profile_json,inference_options_json,status FROM agent_sessions WHERE id=?').get(c.active_session_id):undefined;
      const canNative=this.canSteerActiveSession(c,running,attachments.length,snapshot);
      const now=new Date().toISOString();
      if(canNative) {
        const displayAnchor=this.ports.displayAnchor?.(c.active_session_id!);
        const result=this.db.prepare(`UPDATE conversation_interjections SET status='dispatching',target_session_id=?,delivery=NULL,error_json=NULL,
          snapshot_json=?,priority=?,display_anchor_json=?,updated_at=? WHERE id=? AND status IN ('queued','paused')`)
          .run(c.active_session_id,JSON.stringify(snapshot),priority,displayAnchor?JSON.stringify(displayAnchor):null,now,args.id);
        if(Number(result.changes)!==1)fail('BUSY','This input is already being delivered or has finished.');
        try {this.onChange?.({conversation_id:c.id,id:args.id,status:'dispatching'});} catch {}
        const task=this.deliver(args.id,c.active_session_id!,false);
        this.work.set(args.id,task);void task.finally(()=>this.work.delete(args.id)).catch(()=>{});
        return this.view(this.row(args.id));
      }
      const result=this.db.prepare(`UPDATE conversation_interjections SET status='queued',delivery='next_turn',error_json=NULL,
        snapshot_json=?,priority=?,updated_at=? WHERE id=? AND status IN ('queued','paused')`)
        .run(JSON.stringify(snapshot),priority,now,args.id);
      if(Number(result.changes)!==1)fail('BUSY','This input is already being delivered or has finished.');
      try {this.onChange?.({conversation_id:c.id,id:args.id,status:'queued'});} catch {}
      // Never auto-interrupt an active turn on follow-up/send_now; queue cleanly for next turn.
      this.schedule(c.id);
      return this.view(this.row(args.id));
    } catch(error) {markRequestRejected(error);throw error;}
  }
  pause(conversationId:string,code='INPUT_PAUSED') {
    this.stops.set(conversationId,(this.stops.get(conversationId)??0)+1);
    this.db.prepare("UPDATE conversation_interjections SET status='paused',error_json=?,updated_at=? WHERE conversation_id=? AND status='queued'")
      .run(JSON.stringify({code,message:'Queued input is paused. Resume it explicitly to send.'}),new Date().toISOString(),conversationId);
  }
  stop() {
    this.closing=true;
    for(const row of this.db.prepare("SELECT DISTINCT conversation_id FROM conversation_interjections WHERE status='queued'").all())this.pause(String(row.conversation_id),'COORDINATOR_CLOSING');
  }
  async close() {this.stop();await Promise.allSettled([...this.work.values(),...this.drains.values()]);}
}
