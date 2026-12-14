import { defaultNativeControls } from '../../agent-host/src/native-controls.ts';
import type { DatabaseSync } from 'node:sqlite';
import { InferenceOptionsStore } from '../../agent-host/src/inference-options.ts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { CrossnodeError, fail, publicError } from '../../contracts/src/index.ts';
import type { Grant } from '../../contracts/src/index.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import type { Host } from '../../p0-host/src/host.ts';
import type { AgentProfiles } from './agent-profiles.ts';
import { previewAgentProfile, sameRuntimeAfterCodexUpdate } from './agent-runtime.ts';
import type { AgentRuntimeSnapshot } from './agent-runtime.ts';
import type { AgentProfileRecord } from '../../agent-host/src/profile.ts';
import type { Nodes } from './nodes.ts';
import type { Sessions } from './sessions.ts';
import type { Tasks } from './tasks.ts';
import type { ManagedExtensions } from './extensions.ts';
import type { CharacterAssets } from './character-assets.ts';
import { TeamStore } from '../../teams/src/store.ts';
import { AppearanceStore } from '../../teams/src/appearance.ts';
import { deriveMemberPresence } from '../../teams/src/presence.ts';
import { teamDefinitionSchema } from '../../teams/src/contracts.ts';
import type {
  TeamActor,
  TeamDefinition,
  TeamMember,
  TeamRecord,
  TeamScope,
  JobRecord,
  TeamMessage,
  TeamDelivery,
} from '../../teams/src/contracts.ts';
import type { NativeInterjectionResult } from '../../agent-host/src/native-interjection.ts';
import { TeamScheduler, narrowTeamScope } from './team-scheduler.ts';
import { TeamChat } from './team-chat.ts';
import { teamPermissionNarrows } from './team-permissions.ts';
import { legacyResponsibilityRole } from '../../teams/src/responsibilities.ts';
import type { TeamLaunchContext, TeamLaunchResult } from './team-scheduler.ts';

const activeSessions = new Set(['accepted', 'preparing', 'running', 'cancelling']);
const activeJobs = new Set(['starting', 'running']);
const owner: TeamActor = { type: 'owner' };
type MemberRuntime = {
  profile_id: string;
  profile_revision: number;
  name: string;
  node_id: string;
  provider: string;
  runtime_hash: string;
  runtime_snapshot?: AgentRuntimeSnapshot;
  project_binding_hash: string;
  extension_ids: string[];
  extension_definitions: Array<{ id: string; definition_hash: string; revocation_epoch: number }>;
  catalog_hash: string;
};
export interface TeamServicePorts {
  host(projectId: string): Host;
  profiles: AgentProfiles;
  nodes: Nodes;
  sessions: Sessions;
  tasks: Tasks;
  extensions: ManagedExtensions;
  characterAsset?(id?: string): ReturnType<CharacterAssets['optional']>;
  validateAgentStorage(profileId: string): Promise<void>;
  allocationContext?(team: TeamRecord, memberId?: string): unknown;
  validateAssignment?(
    team: TeamRecord,
    job: Pick<JobRecord, 'member_id' | 'kind' | 'responsibilities'>,
  ): void;
  issueGrant(
    input: TeamScope & {
      project_id: string;
      session_id: string;
      ttl_seconds: number;
      full_access_confirmed?: boolean;
    },
  ): Promise<{ id: string }>;
}

/** Owner-approved task orchestration; no Agent receives Owner API or credential access. */
export class TeamService {
  effectiveScope?: (team: TeamRecord, member: TeamMember) => TeamScope;
  permissionsView?: (team: TeamRecord) => {
    mode: 'read_only' | 'ask' | 'auto' | 'full_access' | 'legacy';
    scope: 'project' | 'execution_node';
    pending_effect: boolean;
    execution_node_id: string;
    members?: Array<{member_id:string;name?:string;provider:string;node_id?:string;modes?:string[];command_profiles?:string[];native_controls:ReturnType<typeof defaultNativeControls>|null;bridge_permission?:string;implementation?:string}>;
  };
  private permissionChanges = new Set<string>();
  private stoppingReplies = new Set<string>();
  readonly db: DatabaseSync;
  readonly store: TeamStore;
  readonly appearances: AppearanceStore;
  readonly scheduler: TeamScheduler;
  readonly ports: TeamServicePorts;
  readonly chatProjection: TeamChat;
  canAutoResumeJob?: (teamId: string, jobId: string) => boolean;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private closeTask?: Promise<void>;
  constructor(
    db: DatabaseSync,
    store: TeamStore,
    appearances: AppearanceStore,
    ports: TeamServicePorts,
  ) {
    this.db = db;
    this.store = store;
    this.appearances = appearances;
    this.ports = ports;
    this.chatProjection = new TeamChat(
      db,
      store,
      ports.host,
      (id) => ports.sessions.get(id).runtime.activity,
    );
    this.store.validateAssignment = (team, job) => this.ports.validateAssignment?.(team, job);
    this.store.resolveMemberScope = (team, member) =>
      this.effectiveScope?.(team, member) ?? member.scope;
    this.store.executionBlocker = (job) => this.executionBlocker(job);
    db.exec(`CREATE TABLE IF NOT EXISTS team_presence(
      team_id TEXT NOT NULL,member_id TEXT NOT NULL,state_hash TEXT NOT NULL,payload_json TEXT NOT NULL,
      PRIMARY KEY(team_id,member_id)
    ); CREATE TABLE IF NOT EXISTS team_native_deliveries(
      team_id TEXT NOT NULL,source_kind TEXT NOT NULL,source_id TEXT NOT NULL,member_id TEXT NOT NULL,
      session_id TEXT,payload_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      PRIMARY KEY(team_id,source_kind,source_id,member_id)
    ); CREATE TRIGGER IF NOT EXISTS team_native_deliveries_cleanup AFTER DELETE ON teams
      BEGIN DELETE FROM team_native_deliveries WHERE team_id=OLD.id; END;`);
    this.scheduler = new TeamScheduler(store, {
      teamReady: (teamId) =>
        !this.permissionChanges.has(teamId) && !this.stoppingReplies.has(teamId),
      availableSlots: () => {
        const maxQueue = ports.sessions.scheduler.policy().policy.max_queue;
        const unadmitted = Math.max(
          0,
          ports.sessions.live.size - ports.sessions.scheduler.activeCount,
        );
        return Math.max(0, maxQueue - unadmitted);
      },
      projectState: (projectId) => {
        try {
          const host = ports.host(projectId);
          return {
            open: !host.closed && !host.maintenance,
            fenced: false,
            // File hashes and the Host's actual operation locks arbitrate effects.
            // A running model or command does not own the entire project.
            write_busy: false,
          };
        } catch {
          return { open: false, fenced: false, write_busy: false };
        }
      },
      profileBusy: (profileId) => this.profileBusy(profileId),
      exclusiveRuntime: (profileId) => {
        const profile = this.ports.profiles.get(profileId);
        if (profile.provider !== 'dsh') return null;
        const home = profile.dsh?.home;
        return home
          ? JSON.stringify([profile.node_id, profile.node_id === 'local' && process.platform === 'win32' ? path.normalize(home).toLowerCase() : home])
          : profileId;
      },
      validate: async (context) => {
        await this.validateLaunch(context);
      },
      launch: (context) => this.launch(context),
      session: (sessionId) => this.observeSession(sessionId),
      cancel: (sessionId) => this.cancelSession(sessionId),
      onError: (error) => this.managementEvent('teams.scheduler_error', { error }),
    });
  }
  start() {
    this.scheduler.start();
    this.timer = setInterval(() => {
      if (this.closed) return;
      try {
        this.reconcileApprovals();
        this.publishPresence();
      } catch (error) {
        this.managementEvent('teams.presence_error', { error: publicError(error) });
      }
    }, 500);
    this.timer.unref();
  }
  private authorizedMember(team: TeamRecord, member: TeamMember): TeamMember {
    return { ...member, scope: this.effectiveScope?.(team, member) ?? member.scope };
  }
  private messageDeliveries(message: TeamMessage) {
    const rows=this.db.prepare("SELECT member_id,session_id,payload_json FROM team_native_deliveries WHERE team_id=? AND source_kind='message' AND source_id=? ORDER BY member_id")
      .all(message.team_id,message.id);
    return {...message,delivery_receipts:rows.map(row=>{
      const receipt=JSON.parse(String(row.payload_json)) as TeamDelivery;
      return {member_id:String(row.member_id),session_id:row.session_id,...receipt,
        ...(receipt.delivery==='next_turn'?{mailbox_saved:true,next_action:'The message remains in this member\'s mailbox. The supervisor can assign a task if a new response is needed.'}:{})};
    })};
  }
  /** Persist admission before calling the native channel. An uncertain receipt is never replayed. */
  private async deliverNative(teamId:string,kind:'message'|'interjection',sourceId:string,memberId:string,text:string,targetJobId?:string):Promise<TeamDelivery> {
    const saved=this.db.prepare('SELECT payload_json FROM team_native_deliveries WHERE team_id=? AND source_kind=? AND source_id=? AND member_id=?')
      .get(teamId,kind,sourceId,memberId);
    if(saved)return JSON.parse(String(saved.payload_json)) as TeamDelivery;
    const job=this.store.jobs(teamId).find(job=>job.member_id===memberId && (!targetJobId || job.id===targetJobId) && activeJobs.has(job.status) && !job.cancel_requested);
    const runtimes=this.ports.sessions.conversationRuntimes;
    const capability=job?.session_id?runtimes.interjectionCapabilityForSession(job.session_id):{supported:false,reason:'NO_ACTIVE_TURN'};
    const initial:TeamDelivery=capability.supported
      ? {status:'unknown',delivery:'current_turn',reason:'AWAITING_NATIVE_RECEIPT'}
      : {status:'rejected',delivery:'next_turn',reason:capability.reason??'UNSUPPORTED'};
    const now=new Date().toISOString();
    this.db.prepare('INSERT INTO team_native_deliveries VALUES(?,?,?,?,?,?,?,?)')
      .run(teamId,kind,sourceId,memberId,job?.session_id??null,JSON.stringify(initial),now,now);
    if(!capability.supported || !job?.session_id)return initial;
    let receipt:NativeInterjectionResult;
    try {
      receipt=await runtimes.interjectForSession(job.session_id,{id:'team-input-'+hash(JSON.stringify([teamId,kind,sourceId,memberId])).slice(7,47),text});
    } catch {
      receipt={status:'unknown',delivery:'current_turn',reason:'NATIVE_RECEIPT_UNAVAILABLE'};
    }
    this.db.prepare('UPDATE team_native_deliveries SET payload_json=?,updated_at=? WHERE team_id=? AND source_kind=? AND source_id=? AND member_id=?')
      .run(JSON.stringify(receipt),new Date().toISOString(),teamId,kind,sourceId,memberId);
    this.managementEvent('teams.message_delivery',{team_id:teamId,source_kind:kind,source_id:sourceId,member_id:memberId,session_id:job.session_id,...receipt});
    return receipt;
  }
  private async deliverMessage(message:TeamMessage) {
    const team=this.store.get(message.team_id);
    const recipients=message.to_member_id?[message.to_member_id]:team.definition.members
      .filter(member=>member.id!==message.from_member_id).map(member=>member.id);
    await Promise.all(recipients.map(memberId=>this.deliverNative(message.team_id,'message',message.id,memberId,
      'Team message:\n'+JSON.stringify({id:message.id,sequence:message.sequence,from_member_id:message.from_member_id,text:message.text}))));
    return this.messageDeliveries(message);
  }
  /** Freeze dispatch while the owner changes an execution policy. Queued work is retained. */
  async withPermissionUpdate<T>(teamId: string, change: () => Promise<T>, stopJobs?: readonly string[]): Promise<T> {
    if (this.permissionChanges.has(teamId))
      fail('BUSY', 'This team permission update is already running.');
    this.store.get(teamId);
    this.permissionChanges.add(teamId);
    try {
      if(stopJobs===undefined) {
        await this.revokeTeamRuntime(teamId, 'permission_changed');
        await this.scheduler.cancelTeam(teamId);
      } else {
        const host=this.ports.host(this.store.get(teamId).definition.project_id);
        for(const id of stopJobs) {
          const job=this.store.getJob(id);
          if(job.team_id!==teamId)fail('SCOPE_DENIED','Permission update cannot stop another team.');
          if(job.grant_id)await host.revokeGrant(job.grant_id,'permission_changed');
          if(job.session_id)await this.ports.extensions.closeSession(job.session_id,true);
          if(activeJobs.has(job.status)) {
            this.store.cancelJob(teamId,this.store.get(teamId).revision,id,owner,'permission-'+id+'-'+this.store.get(teamId).revision,'Owner narrowed the execution permission.');
            await this.scheduler.interruptJob(teamId,id);
          }
        }
      }
      if(this.store.get(teamId).status==='cancelled')fail('TEAM_CLOSED','The team was cancelled during its permission update.');
      return await change();
    } finally {
      this.permissionChanges.delete(teamId);
      this.scheduler.wake();
    }
  }
  /** A durable approval decision wakes only its original known-terminal work, once. */
  reconcileApprovals() {
    let changed = false;
    for (const team of this.store.list()) {
      if (
        this.permissionChanges.has(team.definition.id) ||
        this.stoppingReplies.has(team.definition.id) ||
        ['draft', 'cancelled', 'accepted'].includes(team.status)
      )
        continue;
      let host: Host;
      try {
        host = this.ports.host(team.definition.project_id);
      } catch {
        continue;
      }
      if (host.closed || host.maintenance) continue;
      for (const job of this.store.jobs(team.definition.id)) {
        const shutdownStop =
          job.status === 'cancelled' &&
          (job.result as { session_result?: { stop_reason?: string } } | null)?.session_result
            ?.stop_reason === 'host_closed';
        if (
          !job.grant_id ||
          (!['succeeded', 'failed'].includes(job.status) && !shutdownStop) ||
          job.cancel_requested ||
          this.store.effectiveJobId(job.id) !== job.id
        )
          continue;
        if (job.session_id && this.ports.sessions.live.has(job.session_id)) continue;
        if (this.store.dependencySatisfied(job.id)) continue;
        const receipts = host.store.approvalOutcomes(job.grant_id).filter(receipt=>receipt.tool !== 'agent_native_approval');
        if (
          !receipts.length ||
          receipts.some(
            (r) =>
              !['approved', 'denied'].includes(r.approval_state) ||
              !['succeeded', 'failed', 'denied'].includes(r.operation_status),
          )
        )
          continue;
        const revocation = host.store.revocationReason?.(job.grant_id);
        if (
          revocation &&
          !['session_finished', 'session_lost', 'host_closed'].includes(revocation) &&
          !(
            revocation === 'legacy_unknown' &&
            receipts.every(
              (r) =>
                r.approval_state === 'denied' ||
                host.store.approvalEnvelope(r.operation_id)?.origin === 'owner_revalidated',
            )
          )
        )
          continue;
        if (this.canAutoResumeJob?.(team.definition.id, job.id) === false) continue;
        const continuation = this.store.resumeApprovedJob(
          job.id,
          receipts.map((r) => ({
            operation_id: r.operation_id,
            approval_state: r.approval_state,
            operation_status: r.operation_status,
            result: r.result ? JSON.stringify(r.result).slice(0, 4000) : null,
          })),
        );
        if (continuation) changed = true;
      }
    }
    if (changed) this.scheduler.wake();
    return { continued: changed };
  }
  private projectBinding(host: Host) {
    return hash(
      canonical({
        project_id: host.config.workspace.id,
        node_id: host.config.node_id,
        root: host.files.root,
        root_identity: host.files.rootIdentity,
      }),
    );
  }
  private checkScope(host: Host, scope: TeamScope) {
    if (!scope.modes.includes('read'))
      fail('SCOPE_DENIED', 'Team members need explicit read permission for coordination.');
    for (const profileId of scope.command_profiles)
      if (!host.config.command_profiles.some((profile) => profile.id === profileId))
        fail('INVALID_REQUEST', 'A team scope references an unknown command profile.');
    for (const browserId of scope.browser_ids) {
      const row = this.db
        .prepare('SELECT project_id,status FROM browser_instances WHERE id=?')
        .get(browserId);
      if (!row || row.project_id !== host.config.workspace.id || row.status !== 'running')
        fail('SCOPE_DENIED', 'A team browser scope must belong to its project.');
    }
    for (const artifactId of scope.artifact_ids) {
      const row = this.db.prepare('SELECT project_id FROM artifacts WHERE id=?').get(artifactId);
      if (!row || row.project_id !== host.config.workspace.id)
        fail('SCOPE_DENIED', 'A team artifact scope must belong to its project.');
    }
    if (scope.checkout_id && scope.checkout_id !== 'primary') {
      const rec = host.checkouts.get(scope.checkout_id);
      if (rec.status !== 'ready' && rec.status !== 'ready_degraded') {
        fail('CHECKOUT_UNAVAILABLE', `Checkout ${scope.checkout_id} is currently ${rec.status}.`);
      }
    }
  }
  async prepareDefinition(input: unknown) {
    const definition = teamDefinitionSchema.parse(input);
    const host = this.ports.host(definition.project_id);
    const task = this.ports.tasks.get(definition.task_id);
    if (task.project_id !== definition.project_id || task.status === 'accepted')
      fail('SCOPE_DENIED', 'A team requires an unaccepted task in its selected project.');
    const snapshots: Record<string, MemberRuntime> = {};
    for (const member of definition.members) {
      const profile = this.ports.profiles.get(member.agent_profile_id);
      if (profile.provider === 'antigravity')
        fail('AGENT_PLATFORM_UNSUPPORTED', 'Antigravity team execution has not been validated.');
      if (profile.provider === 'minimax')
        fail('AGENT_PLATFORM_UNSUPPORTED', 'MiniMax team execution has not been validated.');
      if (profile.provider === 'zcode')
        fail('AGENT_PLATFORM_UNSUPPORTED', 'ZCode team execution has not been validated.');
      if (profile.provider === 'grok')
        fail('AGENT_PLATFORM_UNSUPPORTED', 'Grok team execution has not been validated.');
      if (profile.revision !== member.expected_profile_revision)
        fail('VERSION_CONFLICT', 'An Agent profile changed after team selection.');
      const preview = previewAgentProfile(profile, this.ports.nodes);
      await this.ports.validateAgentStorage(profile.id);
      this.checkScope(host, member.scope);
      const extensionInput = {
        project_id: definition.project_id,
        agent_profile_id: profile.id,
        session_id: 'team-preview-' + hash(definition.id + ':' + member.id).slice(7, 47),
        provider: profile.provider,
        extension_ids: member.extension_ids,
        disabled_extension_ids: member.disabled_extension_ids,
      };
      await this.ports.extensions.probeForTurn(extensionInput);
      const extensions = this.ports.extensions.prepare(extensionInput);
      snapshots[member.id] = {
        profile_id: profile.id,
        profile_revision: profile.revision,
        name: profile.name,
        node_id: profile.node_id,
        provider: profile.provider,
        runtime_hash: preview.runtime_hash,
        runtime_snapshot: preview,
        project_binding_hash: this.projectBinding(host),
        extension_ids: extensions.extensions.map((record) => record.definition.id),
        extension_definitions: extensions.extensions.map((record) => ({
          id: record.definition.id,
          definition_hash: record.definition_hash,
          revocation_epoch: record.revocation_epoch,
        })),
        catalog_hash: this.ports.extensions.freezeCatalog(extensions).catalog_hash,
      };
    }
    return { definition, snapshots };
  }
  messages(teamId: string, options: { after?: number; limit?: number; member_id?: string; latest?: boolean; before?: number } = {}) {
    return this.store.messages(teamId, options.after, options.limit, options.member_id, options.latest, options.before).map((message) => this.messageDeliveries(message));
  }
  async ownerInvoke(method: string, p: any): Promise<unknown> {
    let result: unknown;
    if (method === 'teams.create') {
      const prepared = await this.prepareDefinition(p);
      result = this.store.create(prepared.definition, prepared.snapshots);
    } else if (method === 'teams.update') {
      // Stable squad identities and authorization snapshots are immutable after binding.
      if (
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='squad_runs'").get() &&
        this.db
          .prepare(
            "SELECT 1 FROM squad_runs WHERE team_id=? AND json_extract(record_json,'$.binding_state')='bound'",
          )
          .get(p.team_id)
      )
        fail('SCOPE_DENIED', 'Create a new squad run to change its execution team definition.');
      const prepared = await this.prepareDefinition(p.definition);
      result = this.store.update(
        p.team_id,
        p.expected_revision,
        prepared.definition,
        prepared.snapshots,
      );
    } else if (method === 'teams.get') return this.get(p.team_id);
    else if (method === 'teams.list')
      return this.store.list(p).map((team) => this.get(team.definition.id));
    else if (method === 'teams.presence') return this.presence(p.team_id);
    else if (method === 'teams.jobs') return this.store.jobs(p.team_id);
    else if (method === 'teams.chat') return this.chat(p.team_id, p.before, p.limit);
    else if (method === 'teams.get_job') return this.store.getJob(p.job_id);
    else if (method === 'teams.events')
      return this.store.events(p.team_id, p.after, p.limit, p.latest);
    else if (method === 'teams.reviews') {
      this.store.get(p.team_id);
      return this.store.reviews(p.team_id, p.limit);
    } else if (method === 'teams.messages')
      return this.messages(p.team_id, { after: p.after, limit: p.limit, member_id: p.member_id, latest: p.latest, before: p.before });
    else if (method === 'teams.reports') return this.store.reports(p.team_id, p.job_id);
    else if (method === 'teams.interjections')
      return this.store.interjections(p.team_id, {
        member_id: p.member_id,
        job_id: p.job_id,
        include_resolved: p.include_resolved,
        limit: p.limit,
        before_id: p.before_id,
      });
    else if (method === 'teams.history') return this.store.history(p.team_id, p.limit);
    else if (method === 'teams.start') result = this.store.start(p.team_id, p.expected_revision);
    else if (method === 'teams.resume') result = this.store.resume(p.team_id, p.expected_revision);
    else if (method === 'teams.pause') {
      result = this.store.pause(p.team_id, p.expected_revision);
      if (p.interrupt_running) await this.scheduler.cancelTeam(p.team_id);
    } else if (method === 'teams.stop') {
      if (this.stoppingReplies.has(p.team_id))
        fail('BUSY', 'The current reply is already stopping.');
      this.store.stopReply(p.team_id, p.expected_revision);
      this.stoppingReplies.add(p.team_id);
      try {
        // A tool can still be waiting for owner approval after its CLI has ended.
        // Stop invalidates those intents too; a later message must create fresh work.
        await this.revokeTeamRuntime(p.team_id, 'session_cancelled');
        await this.scheduler.cancelTeam(p.team_id);
        result = this.store.get(p.team_id);
      } finally {
        this.stoppingReplies.delete(p.team_id);
      }
    } else if (method === 'teams.cancel') {
      this.store.cancel(p.team_id, p.expected_revision);
      await this.revokeTeamRuntime(p.team_id, 'task_cancelled');
      await this.scheduler.cancelTeam(p.team_id);
      result = this.store.get(p.team_id);
    } else if (method === 'teams.set_supervisor') {
      this.store.setSupervisor(p.team_id, p.expected_revision, p.member_id);
      await this.scheduler.interruptSupersededSupervisor(p.team_id);
      result = this.store.get(p.team_id);
    } else if (method === 'teams.enqueue') {
      result = this.store.enqueue(p.team_id, p.expected_revision, p.job, owner, p.idempotency_key);
    } else if (method === 'teams.send') {
      if (this.stoppingReplies.has(p.team_id))
        fail('BUSY', 'Wait for the current reply to stop before sending.');
      result = this.store.send(p.team_id, p.expected_revision, p.id, p.text, p.idempotency_key);
    } else if (method === 'teams.cancel_job') {
      result = this.store.cancelJob(
        p.team_id,
        p.expected_revision,
        p.job_id,
        owner,
        p.idempotency_key,
        p.reason,
      );
      const job = this.store.getJob(p.job_id),
        team = this.store.get(p.team_id);
      if (job.grant_id)
        await this.ports
          .host(team.definition.project_id)
          .revokeGrant(job.grant_id, 'task_cancelled');
    } else if (method === 'teams.post_message') {
      const message = this.store.postMessage(
        p.team_id,
        p.expected_revision,
        p.message,
        owner,
        p.idempotency_key,
      );
      result=await this.deliverMessage(message);
    } else if (method === 'teams.interject') {
      if (this.stoppingReplies.has(p.team_id))
        fail('BUSY', 'Wait for the current reply to stop before sending an interjection.');
      let receipt = this.store.interject(
        p.team_id,
        p.expected_revision,
        p.interjection,
        owner,
        p.idempotency_key,
        {defer_delivery:p.interjection.mode!=='interrupt'},
      );
      // The idempotency ledger preserves the original intent receipt. Delivery may
      // have progressed since then; replay must return that durable current state.
      receipt=this.store.getInterjection(receipt.id);
      if(receipt.mode!=='interrupt' && !receipt.delivery_job_id && receipt.status!=='cancelled') {
        const native=await this.deliverNative(p.team_id,'interjection',receipt.id,receipt.member_id,
          'User follow-up for your current team work (the existing authorization still applies):\n'+receipt.text,receipt.job_id??undefined);
        receipt=this.store.recordInterjectionDelivery(receipt.id,native);
        if(native.status==='rejected')receipt=this.store.ensureInterjectionResponse(receipt.id);
      }
      result = receipt;
      if (receipt.mode === 'interrupt' && receipt.job_id)
        void this.scheduler.interruptJob(p.team_id, receipt.job_id).catch((error) =>
          this.managementEvent('teams.interruption_error', {
            interjection_id: receipt.id,
            error: publicError(error),
          }),
        );
    } else if (method === 'teams.report') {
      this.validateOwnerReport(p.report.job_id, p.report.operation_ids);
      result = this.store.report(
        p.team_id,
        p.expected_revision,
        p.report,
        owner,
        p.idempotency_key,
      );
    } else if (method === 'teams.request_review')
      result = this.store.requestReview(p.team_id, p.expected_revision, owner, p.idempotency_key);
    else if (method === 'teams.review')
      result = this.store.review(p.team_id, p.expected_revision, p.accepted, p.note);
    else if (method === 'teams.reconcile_job')
      result = this.store.reconcileJob(
        p.job_id,
        p.expected_team_revision,
        p.note,
        p.acknowledge_external_effects,
        p.decision,
      );
    else fail('NOT_FOUND', 'Unknown task-team procedure.');
    this.scheduler.wake();
    const teamId =
      p.team_id ?? p.id ?? (p.job_id ? this.store.getJob(p.job_id).team_id : undefined);
    if (teamId) this.publishPresence(teamId);
    return result;
  }
  private runtime(team: TeamRecord, memberId: string): MemberRuntime {
    const value = team.profile_snapshots[memberId] as MemberRuntime | undefined;
    if (!value?.runtime_hash || !value.project_binding_hash || !Array.isArray(value.extension_ids))
      fail('TEAM_BINDING_INVALID', 'The team has no verified Agent runtime snapshot.');
    return value;
  }
  private matchesRuntime(team: TeamRecord, memberId: string, profile: AgentProfileRecord) {
    const snapshot = this.runtime(team, memberId);
    const current = previewAgentProfile(profile, this.ports.nodes);
    if (snapshot.runtime_hash === current.runtime_hash) return true;
    if (snapshot.provider !== 'codex' || snapshot.node_id !== 'local') return false;
    let previous = snapshot.runtime_snapshot;
    if (!previous) {
      // Older teams kept only a hash. Reconstruct the selected profile revision,
      // not a session's per-job model/reasoning overrides, and prove the old hash.
      const historical = this.ports.profiles.getRevision(snapshot.profile_id, snapshot.profile_revision);
      if (!historical || historical.archived_at) return false;
      previous = previewAgentProfile(historical, this.ports.nodes, { resolveExecutable: false });
      if (previous.runtime_hash !== snapshot.runtime_hash) {
        // A legacy team may have been created after an earlier automatic update.
        // Its own sessions can supply the effective executable, but no other settings.
        const paths = this.db.prepare(`
          SELECT DISTINCT json_extract(s.agent_profile_json, '$.executable') AS executable
          FROM team_jobs j JOIN agent_sessions s ON s.id=j.session_id
          WHERE j.team_id=? AND j.member_id=? AND s.agent_profile_json IS NOT NULL
        `).all(team.definition.id, memberId);
        for (const row of paths) {
          if (typeof row.executable !== 'string') continue;
          const candidate = previewAgentProfile(
            { ...historical, executable: row.executable }, this.ports.nodes, { resolveExecutable: false },
          );
          if (candidate.runtime_hash === snapshot.runtime_hash) {
            previous = candidate;
            break;
          }
        }
      }
    }
    return previous.runtime_hash === snapshot.runtime_hash &&
      sameRuntimeAfterCodexUpdate(previous, current);
  }
  private profileBusy(profileId: string) {
    const selected = this.ports.profiles.get(profileId);
    if (selected.provider !== 'dsh') return false;
    for (const sessionId of this.ports.sessions.live.keys()) {
      const session = this.ports.sessions.get(sessionId);
      if (session.agent_profile?.profile_id === profileId) return true;
      const activeHome = session.agent_profile?.runtime.dsh?.home;
      if (selected.dsh && activeHome && session.node_id === selected.node_id) {
        const normalize = (value: string) =>
          selected.node_id === 'local' && process.platform === 'win32'
            ? path.normalize(value).toLowerCase()
            : value;
        if (normalize(activeHome) === normalize(selected.dsh.home)) return true;
      }
    }
    return false;
  }
  private async validateLaunch(context: TeamLaunchContext) {
    if (this.closed || context.signal.aborted) fail('CANCELLED', 'Team dispatch was stopped.');
    const current = this.store.get(context.team.definition.id);
    if (this.permissionChanges.has(current.definition.id))
      fail('BUSY', 'Team permissions are being updated.');
    this.ports.validateAssignment?.(current, context.job);
    if (current.status !== 'running')
      fail('TEAM_NOT_RUNNING', 'The team is not dispatching new work.');
    const snapshot = this.runtime(current, context.member.id);
    const profile = this.ports.profiles.get(context.member.agent_profile_id);
    if (profile.provider === 'antigravity')
      fail('AGENT_PLATFORM_UNSUPPORTED', 'Antigravity team execution has not been validated.');
    if (profile.provider === 'minimax')
      fail('AGENT_PLATFORM_UNSUPPORTED', 'MiniMax team execution has not been validated.');
    if (profile.provider === 'zcode')
      fail('AGENT_PLATFORM_UNSUPPORTED', 'ZCode team execution has not been validated.');
    if (profile.provider === 'grok')
      fail('AGENT_PLATFORM_UNSUPPORTED', 'Grok team execution has not been validated.');
    if (!this.matchesRuntime(current, context.member.id, profile))
      fail(
        'TEAM_PROFILE_CHANGED',
        'Agent runtime changed after team authorization. Create a newly reviewed team configuration.',
      );
    await this.ports.validateAgentStorage(profile.id);
    const host = this.ports.host(current.definition.project_id);
    if (snapshot.project_binding_hash !== this.projectBinding(host))
      fail('SCOPE_DENIED', 'The team project binding changed.');
    if (host.maintenance || host.closed)
      fail('PROJECT_CLOSED', 'The team project is not available.');
    if (profile.node_id !== 'local')
      await this.ports.nodes.ensureConnected(profile.node_id, context.signal);
    this.checkScope(
      host,
      narrowTeamScope(this.authorizedMember(current, context.member), context.job),
    );
    const extensions = this.ports.extensions.prepare({
      project_id: current.definition.project_id,
      agent_profile_id: profile.id,
      provider: profile.provider,
      session_id: context.session_id,
      extension_ids: snapshot.extension_ids,
      disabled_extension_ids: context.member.disabled_extension_ids,
    });
    const refs = extensions.extensions.map((record) => ({
      id: record.definition.id,
      definition_hash: record.definition_hash,
      revocation_epoch: record.revocation_epoch,
    }));
    if (
      canonical(refs) !== canonical(snapshot.extension_definitions) ||
      this.ports.extensions.freezeCatalog(extensions).catalog_hash !== snapshot.catalog_hash
    )
      fail(
        'TEAM_EXTENSIONS_CHANGED',
        'Extension versions or tool definitions changed after team authorization.',
      );
    return this.ports.extensions.effectiveHash(
      extensions,
      this.ports.extensions.freezeCatalog(extensions),
    );
  }
  private async launch(context: TeamLaunchContext): Promise<TeamLaunchResult> {
    let grantId: string | undefined;
    let host: Host | undefined;
    try {
      const expectedExtensionsHash = await this.validateLaunch(context);
      const team = this.store.get(context.team.definition.id);
      const job = this.store.getJob(context.job.id);
      if (
        job.status !== 'starting' ||
        job.cancel_requested ||
        team.status !== 'running' ||
        (job.kind === 'supervisor' && job.created_by_supervisor_term !== team.supervisor_term)
      )
        fail('CANCELLED', 'Team authority changed before launch.');
      host = this.ports.host(team.definition.project_id);
      if (this.permissionChanges.has(team.definition.id))
        fail('BUSY', 'Team permissions are being updated.');
      const scope = narrowTeamScope(this.authorizedMember(team, context.member), job);
      const dispatchProvider = this.ports.profiles.get(context.member.agent_profile_id).provider;
      // A read-only job grant is an execution boundary, not a Claude-native mode.
      const nativeControls = scope.permission_mode && !(dispatchProvider === 'claude' && scope.permission_mode === 'read_only')
        ? defaultNativeControls(dispatchProvider,scope.permission_mode) : undefined;
      const grant = await this.ports.issueGrant({
        ...scope,
        ...(dispatchProvider === 'claude' && nativeControls && nativeControls.permission_mode !== 'crossnode_read_only'
          ? {native_permissions:{provider:'claude',mode:nativeControls.permission_mode}} : {}),
        full_access_confirmed: scope.permission_mode === 'full_access',
        project_id: team.definition.project_id,
        session_id: context.session_id,
        ttl_seconds: 3600,
      });
      grantId = grant.id;
      if (
        this.closed ||
        context.signal.aborted ||
        this.store.get(team.definition.id).status !== 'running' ||
        this.store.getJob(job.id).cancel_requested
      )
        fail('CANCELLED', 'Dispatch was stopped before model submission.');
      const latest = this.store.get(team.definition.id);
      // Grant issuance can await storage/remote work. An owner may narrow this member
      // during that wait; never submit a model with the now obsolete grant.
      const latestScope=narrowTeamScope(this.authorizedMember(latest,context.member),job);
      if(teamPermissionNarrows(scope,latestScope))
        fail('CANCELLED','Execution permission narrowed before model submission.');
      if (job.kind === 'supervisor' && latest.supervisor_term !== job.created_by_supervisor_term)
        fail('STALE_SUPERVISOR', 'The supervisor changed before model submission.');
      const profile = this.ports.profiles.get(context.member.agent_profile_id);
      if (!this.matchesRuntime(team, context.member.id, profile))
        fail('TEAM_PROFILE_CHANGED', 'Agent configuration changed during dispatch.');
      if (this.profileBusy(profile.id))
        fail('BUSY', 'Another session acquired this Agent runtime during dispatch.');
      this.ports.validateAssignment?.(latest, job);
      const session = this.ports.sessions.create(
        {
          id: context.session_id,
          project_id: team.definition.project_id,
          grant_id: grantId,
          agent_profile_id: profile.id,
          expected_profile_revision: profile.revision,
          runtime_options: (() => {
            const saved = new InferenceOptionsStore(this.store.db).get(
              'team',
              team.definition.id + '/' + context.member.id,
            );
            return saved.revision ? saved.options : context.member.runtime_options;
          })(),
          prompt: this.jobPrompt(latest, context.member, job),
          native_controls: nativeControls,
          timeout_ms: null,
          idle_warning_ms: 900000,
          idempotency_key: context.session_id,
          extension_ids: this.runtime(team, context.member.id).extension_ids,
          disabled_extension_ids: context.member.disabled_extension_ids,
          expected_extensions_hash: expectedExtensionsHash,
        },
        host,
      );
      this.ports.tasks.link(
        team.definition.task_id,
        session.id,
        legacyResponsibilityRole(job.responsibilities ?? [], context.member.role),
      );
      return { kind: 'started', session_id: session.id, grant_id: grantId };
    } catch (error) {
      // Only a missing exact session record proves that no launch was accepted.
      const row = this.db
        .prepare('SELECT 1 FROM agent_sessions WHERE id=?')
        .get(context.session_id);
      if (row) throw error;
      if (host && grantId) {
        host.store.revoke(grantId);
        // No session was accepted, so this ID has no MCP runtime to close.
        // A confirmed deferred dispatch retains its ID and must remain usable.
        for (const suffix of ['.token', '.bridge.json'])
          await fs
            .unlink(path.join(host.config.state_dir, 'capabilities', grantId + suffix))
            .catch(() => {});
      }
      const safe = publicError(error);
      if (safe.code === 'BUSY') return { kind: 'deferred', reason: safe.code };
      return { kind: 'rejected', error: safe, model_started: false };
    }
  }
  private jobPrompt(team: TeamRecord, member: TeamMember, job: JobRecord) {
    const messages = this.store.messages(team.definition.id, 0, 8, member.id, true);
    const conversation =
      job.kind === 'supervisor'
        ? this.chat(team.definition.id, undefined, 8)
            .items.filter(
              (item) => item.job_id !== job.id && item.source !== 'goal' && item.text.trim(),
            )
            .slice(-6)
            .map((item) => ({
              role: item.role,
              member_id: item.member_id,
              job_id: item.job_id,
              text: item.text.slice(-1500),
              text_truncated: item.text.length > 1500,
              state: item.state,
            }))
        : [];
    const interjections = this.store
      .interjections(team.definition.id, {
        member_id: job.kind === 'supervisor' ? undefined : member.id,
        include_resolved: false,
        limit: 20,
      })
      .slice(-8);
    const allocation = JSON.stringify(this.ports.allocationContext?.(team, member.id) ?? null);
    const reports = this.store
      .reports(team.definition.id)
      .slice(-20)
      .map((report) => ({
        member_id: report.member_id,
        job_id: report.job_id,
        submitted_by: report.submitted_by,
        summary: report.summary.slice(0, 2000),
        reported_status: report.reported_status,
        operation_ids: report.operation_ids,
        model_self_report: true,
      }));
    const prompt =
      job.prompt +
      '\n\nTask goal: ' +
      team.definition.goal +
      '\nYou are a member of an owner-approved task team. Use team_status to obtain its current revision and supervisor term. Only the current supervisor coordination round may delegate or request review.' +
      '\nBefore finishing a work job, call team_report with its result and only your own operation IDs. Crossnode executes authorized operations directly. Recover any older pending operation through its original operation ID without duplicating the request. The supervisor can work directly within this round\'s authorization or delegate independent tasks. After delegating, the scheduler requests a new summary when work settles; do not keep polling status in model turns.' +
      '\nThe owner speaks to the supervisor. Supervisor replies appear in the main conversation: give the actual outcome, file/artifact references, validation performed and any remaining blocker directly in your assistant response. Do not send the owner to a separate acceptance screen to learn the result. A completed team_report is required before dependent jobs become runnable; blocked/failed reports and pending approvals do not satisfy a dependency.' +
      '\nRead-only jobs have no command profiles. Access execute permits authorized commands (which can write files); use access write when file editing tools are needed. Read team_status for current member capabilities before assigning work. Explain the specific current action: waiting for a dependency, connection, owner information, or an execution error.' +
      '\nRead team_interjections at a tool boundary and before finishing; retrieve full text by interjection_id when text_truncated is true, and page with before_id when needed. Address applicable requests in your result and include interjection_id in team_report when reporting that request. Confirmation and supervisor acknowledgement tools are optional bookkeeping; never restart interrupted work automatically.' +
      '\nThe owner appoints the supervisor; do not elect or replace it. One member may hold multiple responsibilities. Assign concrete deliverables, dependencies, responsibilities, validation and a brief allocation_reason. Ask other members for analysis only when it helps the task; no all-member debate is required.' +
      '\nThis job responsibilities: ' +
      JSON.stringify(
        job.kind === 'supervisor'
          ? [{ kind: 'coordination', domain: 'general' }]
          : (job.responsibilities ?? []),
      ) +
      (job.supersedes_job_id ? '\nThis job replaces '+job.supersedes_job_id+'. Use team_job_evidence to inspect available prior execution receipts. Preserve already completed effects; do not repeat them merely because the earlier job failed. Attribute only this round\'s operations in your report.' : '') +
      '\nRelevant owner feedback and policies: ' +
      allocation +
      '\nSelected messages (full mailbox available through team_messages): ' +
      JSON.stringify(
        messages.slice(-8).map((message) => ({
          id: message.id,
          sequence: message.sequence,
          source: message.source,
          from_member_id: message.from_member_id,
          text: message.text.slice(0, 1000),
          text_truncated: message.text.length>1000,
          full_text_tool: {tool:'team_messages',arguments:{after:message.sequence-1,limit:1}},
        })),
      ) +
      '\nRecent owner/supervisor conversation excerpts (longer entries are truncated): ' +
      JSON.stringify(conversation) +
      '\nUnresolved user interjections relevant to this member: ' +
      JSON.stringify(
        interjections.map((entry) => ({
          id: entry.id,
          text: entry.text.slice(0, 2000),
          text_truncated: entry.text.length > 2000,
          status: entry.status,
          confirmation_note: entry.confirmation_note,
          member_id: entry.member_id,
          job_id: entry.job_id,
          mode: entry.mode,
          stop_status: entry.stop_status,
          reported_at: entry.reported_at,
          report_id: entry.report_id,
          notification_seen_at: entry.notification_seen_at,
        })),
      ) +
      '\nRecent reports: ' +
      JSON.stringify(reports.slice(-5)) +
      '\n[CROSSNODE_TEAM_CONTEXT]\n' +
      JSON.stringify({
        team_id: team.definition.id,
        member_id: member.id,
        job_id: job.id,
        kind: job.kind,
        supervisor_term: job.created_by_supervisor_term,
        task_id: team.definition.task_id,
        project_id: team.definition.project_id,
      }) +
      '\n';
    if (job.prompt.length > 50000 || prompt.length > 98000)
      fail(
        'OUTPUT_LIMIT',
        'This job plus its bounded team context exceeds the Agent input budget. Split it into smaller jobs.',
      );
    return prompt;
  }
  private observeSession(sessionId: string) {
    if (!this.db.prepare('SELECT 1 FROM agent_sessions WHERE id=?').get(sessionId)) return null;
    const session = this.ports.sessions.get(sessionId);
    const host = this.ports.host(session.project_id);
    const effects = host.store.db
      .prepare('SELECT status FROM operations WHERE grant_id=?')
      .all(session.grant_id);
    if (effects.some((operation) => ['unknown', 'partial'].includes(String(operation.status))))
      return {
        status: 'unknown',
        result: {
          model_session_status: session.status,
          error: {
            code: 'STATE_UNKNOWN',
            message: 'A job-owned project operation has an uncertain effect.',
          },
          model_completion_is_test_evidence: false,
        },
      };
    if (
      !activeSessions.has(session.status) &&
      effects.some((operation) => ['accepted', 'running'].includes(String(operation.status)))
    )
      return {
        status: 'running',
        result: { model_session_status: session.status, waiting_for_owned_tools: true },
      };
    return {
      status: session.status,
      native_session_id: session.native_session_id,
      result: session.result,
    };
  }
  private executionBlocker(job: JobRecord): string | null {
    if (!job.grant_id) return null;
    try {
      const host = this.ports.host(this.store.get(job.team_id).definition.project_id);
      if (host.closed || host.maintenance) return 'PROJECT_STATE_UNAVAILABLE';
      const effects = host.store.db
        .prepare('SELECT status FROM operations WHERE grant_id=?')
        .all(job.grant_id);
      if (effects.some((row) => ['unknown', 'partial'].includes(String(row.status))))
        return 'OPERATION_OUTCOME_UNKNOWN';
      if (effects.some((row) => row.status === 'awaiting_approval')) return 'AWAITING_APPROVAL';
      if (effects.some((row) => ['accepted', 'running'].includes(String(row.status))))
        return 'OPERATION_STILL_RUNNING';
      return null;
    } catch {
      return 'PROJECT_STATE_UNAVAILABLE';
    }
  }
  /** Tool effects can outlive their source CLI, so revoke both active and ended source runtimes. */
  private async revokeTeamRuntime(
    teamId: string,
    reason: 'session_cancelled' | 'task_cancelled' | 'permission_changed',
  ) {
    const team = this.store.get(teamId),
      host = this.ports.host(team.definition.project_id);
    const cleanups: Promise<unknown>[] = [];
    for (const job of this.store.jobs(teamId)) {
      if (!job.grant_id) continue;
      cleanups.push(host.revokeGrant(job.grant_id, reason));
      if (job.session_id) cleanups.push(this.ports.extensions.closeSession(job.session_id, true));
    }
    // Join every owned cleanup even if one fails; never silently abandon another member's process.
    const outcomes = await Promise.allSettled(cleanups);
    const failure = outcomes.find((outcome) => outcome.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
  private async cancelSession(sessionId: string) {
    if (!this.db.prepare('SELECT 1 FROM agent_sessions WHERE id=?').get(sessionId)) return;
    const session = this.ports.sessions.get(sessionId);
    let host: Host;
    try {
      host = this.ports.host(session.project_id);
    } catch {
      if (activeSessions.has(session.status))
        fail('STATE_UNKNOWN', 'The owned session host cannot confirm cancellation.');
      return;
    }
    const reason = this.closed ? 'host_closed' : 'session_cancelled';
    await host.revokeGrant(session.grant_id, reason);
    await this.ports.extensions.closeSession(
      sessionId,
      reason !== 'host_closed',
      reason === 'host_closed',
    );
    for (const operationId of [...host.commands.running.keys()]) {
      const operation = host.store.localGet(operationId);
      if (operation.grant_id === session.grant_id) await host.commands.cancel(operationId);
    }
    if (this.ports.sessions.live.has(sessionId))
      await this.ports.sessions.cancel(sessionId, reason);
    const live = this.ports.sessions.live.get(sessionId);
    if (live) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          live.done,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('Owned session termination unconfirmed')),
              10000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (
      this.ports.sessions.live.has(sessionId) ||
      activeSessions.has(this.ports.sessions.get(sessionId).status)
    )
      fail('STATE_UNKNOWN', 'The owned session has not confirmed termination.');
  }
  jobForSession(sessionId: string): JobRecord | null {
    const row = this.db.prepare('SELECT id FROM team_jobs WHERE session_id=?').get(sessionId);
    return row ? this.store.getJob(String(row.id)) : null;
  }
  private actor(grant: Grant) {
    const job = this.jobForSession(grant.session_id);
    if (!job || !activeJobs.has(job.status))
      fail('SCOPE_DENIED', 'This capability is not an active task-team member.');
    const session = this.ports.sessions.get(grant.session_id);
    const team = this.store.get(job.team_id);
    const member = team.definition.members.find((entry) => entry.id === job.member_id);
    if (
      !member ||
      team.definition.project_id !== grant.workspace_id ||
      session.project_id !== grant.workspace_id ||
      session.grant_id !== grant.id ||
      session.agent_profile?.profile_id !== member.agent_profile_id ||
      (job.grant_id && job.grant_id !== grant.id) ||
      !activeSessions.has(session.status)
    )
      fail('SCOPE_DENIED', 'Task, member, session and project authorization do not match.');
    return {
      team,
      member,
      job,
      actor: {
        type: 'agent',
        member_id: member.id,
        job_id: job.id,
        supervisor_term: job.created_by_supervisor_term,
      } as const,
    };
  }
  private supervisor(actor: ReturnType<TeamService['actor']>, term: number) {
    if (
      actor.job.kind !== 'supervisor' ||
      actor.member.id !== actor.team.definition.supervisor_member_id
    )
      fail(
        'SCOPE_DENIED',
        'Only the assigned supervisor coordination round may control team work.',
      );
    if (term !== actor.team.supervisor_term || actor.job.created_by_supervisor_term !== term)
      fail('STALE_SUPERVISOR_TERM', 'This supervisor round no longer holds authority.');
    if (actor.team.status !== 'running')
      fail('TEAM_NOT_RUNNING', 'The team is not accepting supervisor instructions.');
  }
  async invoke(grant: Grant, tool: string, args: Record<string, unknown>) {
    const actor = this.actor(grant);
    const teamId = actor.team.definition.id;
    const intent = String(args.idempotency_key);
    if (tool === 'team_status') return this.publicStatus(teamId,
      actor.member.id === actor.team.definition.supervisor_member_id && actor.job.kind === 'supervisor'
        ? undefined : actor.member.id);
    if (tool === 'team_job_evidence') {
      const job = this.store.getJob(String(args.job_id));
      if (job.team_id !== teamId) fail('SCOPE_DENIED', 'Evidence belongs to another team.');
      if (
        job.id !== actor.job.id &&
        !(job.member_id === actor.member.id && this.isWorkAncestor(actor.job.id, job.id))
      )
        this.supervisor(actor, actor.actor.supervisor_term);
      const host = this.ports.host(grant.workspace_id);
      const offset = Number(args.offset),
        limit = Number(args.limit);
      const total = job.grant_id
        ? Number(
            host.store.db
              .prepare('SELECT COUNT(*) AS count FROM operations WHERE grant_id=?')
              .get(job.grant_id)?.count ?? 0,
          )
        : 0;
      const rows = job.grant_id
        ? host.store.db
            .prepare(
              'SELECT id FROM operations WHERE grant_id=? ORDER BY created_at,id LIMIT ? OFFSET ?',
            )
            .all(job.grant_id, limit, offset)
        : [];
      const operations = rows.map((row) => {
        const operation = host.store.get(String(row.id), job.grant_id!);
        const result = operation.result as {
          exit_code?: unknown;
          timed_out?: unknown;
          cancelled?: unknown;
          profile_id?: unknown;
        } | null;
        return {
          id: operation.id,
          tool: operation.tool,
          status: operation.status,
          created_at: operation.created_at,
          updated_at: operation.updated_at,
          execution_node_id: host.config.node_id,
          exit_code:
            ['commands_start', 'commands_exec'].includes(operation.tool) &&
            typeof result?.exit_code === 'number'
              ? result.exit_code
              : null,
          command_profile_id:
            operation.tool === 'commands_start' && typeof result?.profile_id === 'string'
              ? result.profile_id
              : null,
          timed_out: result?.timed_out === true,
          cancelled: result?.cancelled === true,
          reconciled: host.store.reconciliation(operation.id) !== null,
          raw_content_omitted: true,
        };
      });
      return {
        job_id: job.id,
        session_id: job.session_id,
        operations,
        total,
        next_offset: Math.min(total, offset + rows.length),
        complete: offset + rows.length >= total,
        source: 'host_operation_records',
        model_completion_is_test_evidence: false,
        user_accepted: actor.team.status === 'accepted',
      };
    }
    if (tool === 'team_messages')
      return {
        messages: this.store.messages(
          teamId,
          Number(args.after),
          Number(args.limit),
          actor.member.id,
        ).map(message=>this.messageDeliveries(message)),
      };
    if (tool === 'team_interjections') {
      const isSupervisor =
        actor.job.kind === 'supervisor' &&
        actor.member.id === actor.team.definition.supervisor_member_id &&
        actor.job.created_by_supervisor_term === actor.team.supervisor_term;
      if (args.interjection_id) {
        const entry = this.store.getInterjection(String(args.interjection_id));
        if (entry.team_id !== teamId || (!isSupervisor && entry.member_id !== actor.member.id))
          fail('SCOPE_DENIED', 'Interjection belongs to another member or team.');
        return { interjections: [entry], next_before_id: null, full_text: true };
      }
      const entries = this.store.interjections(teamId, {
        member_id: isSupervisor ? undefined : actor.member.id,
        include_resolved: Boolean(args.include_resolved),
        limit: Number(args.limit ?? 10),
        before_id: args.before_id as string | undefined,
      });
      return {
        interjections: entries.map((entry) => ({
          ...entry,
          text: entry.text.slice(0, 2000),
          text_truncated: entry.text.length > 2000,
        })),
        next_before_id: entries.length === Number(args.limit ?? 10) ? entries[0].id : null,
        full_text_tool: 'team_interjections({interjection_id})',
      };
    }
    let result: unknown;
    if (tool === 'team_assign') {
      this.supervisor(actor, Number(args.supervisor_term));
      result = this.store.enqueue(
        teamId,
        Number(args.expected_revision),
        {
          id: args.id,
          member_id: args.member_id,
          title: args.title,
          prompt: args.prompt,
          access: args.access,
          kind: 'work',
          depends_on: args.depends_on,
          responsibilities: args.responsibilities,
          allocation_reason: args.allocation_reason,
          supersedes_job_id: args.supersedes_job_id,
        },
        actor.actor,
        intent,
      );
    } else if (tool === 'team_message') {
      const message = this.store.postMessage(
        teamId,
        actor.team.revision,
        {
          id: 'message-' + hash(grant.session_id + ':' + intent).slice(7, 47),
          to_member_id: args.to_member_id,
          job_id: actor.job.id,
          text: args.text,
        },
        actor.actor,
        intent,
      );
      result=await this.deliverMessage(message);
    } else if (tool === 'team_interjection_confirm') {
      result = this.store.confirmInterjection(
        teamId,
        actor.team.revision,
        {
          interjection_id: args.interjection_id,
          status: args.status,
          note: args.note,
        },
        actor.actor,
        intent,
      );
    } else if (tool === 'team_interjection_acknowledge') {
      result = this.store.acknowledgeInterjection(
        teamId,
        actor.team.revision,
        { interjection_id: args.interjection_id, phase: args.phase },
        actor.actor,
        intent,
      );
    } else if (tool === 'team_report') {
      this.validateReportOperations(grant, args.operation_ids as string[]);
      result = this.store.report(
        teamId,
        actor.team.revision,
        {
          id: 'report-' + hash(grant.session_id + ':' + intent).slice(7, 47),
          job_id: actor.job.id,
          interjection_id: args.interjection_id,
          summary: args.summary,
          reported_status: args.reported_status,
          operation_ids: args.operation_ids,
          risks: args.risks,
        },
        actor.actor,
        intent,
      );
    } else if (tool === 'team_request_review') {
      this.supervisor(actor, Number(args.supervisor_term));
      result = this.store.requestReview(
        teamId,
        Number(args.expected_revision),
        actor.actor,
        intent,
      );
    } else if (tool === 'team_cancel_job') {
      this.supervisor(actor, Number(args.supervisor_term));
      if (args.job_id === actor.job.id)
        fail(
          'SCOPE_DENIED',
          'Finish this supervisor turn rather than cancelling the RPC that is executing it.',
        );
      result = this.store.cancelJob(
        teamId,
        Number(args.expected_revision),
        String(args.job_id),
        actor.actor,
        intent,
        String(args.reason),
      );
    } else fail('UNSUPPORTED', 'Unknown team tool.');
    this.scheduler.wake();
    this.publishPresence(teamId);
    return result;
  }
  private validateReportOperations(grant: Grant, operationIds: string[]) {
    const host = this.ports.host(grant.workspace_id);
    const job = this.jobForSession(grant.session_id);
    for (const operationId of operationIds)
      this.validateOperationEvidence(host, job, grant.id, operationId);
  }
  private isWorkAncestor(jobId: string, originalId: string): boolean {
    const seen = new Set<string>();
    const current=this.store.getJob(jobId);
    while (!seen.has(jobId)) {
      seen.add(jobId);
      const link = this.store.approvalContinuation(jobId);
      const previousId=link?.original_job_id??this.store.getJob(jobId).supersedes_job_id;
      if (!previousId) return false;
      const previous=this.store.getJob(previousId);
      if(previous.team_id!==current.team_id || previous.member_id!==current.member_id)return false;
      if (previousId === originalId) return true;
      jobId = previousId;
    }
    return false;
  }
  private validateOperationEvidence(
    host: Host,
    job: JobRecord | null,
    grantId: string,
    operationId: string,
  ) {
    const operation = host.store.localGet(operationId);
    if (operation.grant_id === grantId) return;
    let current = job;
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      const link = this.store.approvalContinuation(current.id);
      if (!link) break;
      const original = this.store.getJob(link.original_job_id);
      const supervisorTransfer=current.kind==='supervisor' && original.kind==='supervisor' &&
        job!.member_id===this.store.get(job!.team_id).definition.supervisor_member_id;
      if (original.team_id !== job!.team_id || (original.member_id !== job!.member_id && !supervisorTransfer)) break;
      if (
        original.grant_id === operation.grant_id &&
        link.receipts.some((r) => r.operation_id === operationId)
      )
        return;
      current = original;
    }
    fail('SCOPE_DENIED', 'Operation does not belong to this round or its approved continuation.');
  }
  validateOwnerReport(jobId: string, operationIds: string[]) {
    const job = this.store.getJob(jobId);
    const team = this.store.get(job.team_id);
    if (operationIds.length && !job.grant_id)
      fail('SCOPE_DENIED', 'This job has no execution evidence grant.');
    const host = this.ports.host(team.definition.project_id);
    for (const operationId of operationIds)
      this.validateOperationEvidence(host, job, job.grant_id!, operationId);
  }
  private roster(team: TeamRecord) {
    const jobs = this.store.jobs(team.definition.id);
    const jobsByMember = new Map<string, JobRecord[]>();
    for (const job of jobs) {
      const own = jobsByMember.get(job.member_id);
      if (own) own.push(job);
      else jobsByMember.set(job.member_id, [job]);
    }
    const pendingGrants = new Set<string>();
    const unknownGrants = new Set<string>();
    let host: Host | undefined;
    try {
      host = this.ports.host(team.definition.project_id);
    } catch (error) {
      // A deliberately closed project retains its historical member state.
      // Other failures cannot establish that approvals or unknown effects vanished.
      if (!(error instanceof CrossnodeError) || error.code !== 'PROJECT_CLOSED') throw error;
    }
    if (host && !host.closed) {
      for (const approval of host.store.pendingApprovals()) pendingGrants.add(approval.grant_id);
      for (const row of host.store.db
        .prepare("SELECT DISTINCT grant_id FROM operations WHERE status IN ('unknown','partial')")
        .all())
        unknownGrants.add(String(row.grant_id));
    }
    // Several queued members can depend on the same completed work. Reuse that
    // observation only within this synchronous roster; the next poll reads anew.
    const dependencies = new Map<string, boolean>();
    const dependencySatisfied = (id: string) => {
      let result = dependencies.get(id);
      if (result === undefined) {
        result = this.store.dependencySatisfied(id);
        dependencies.set(id, result);
      }
      return result;
    };
    return team.definition.members.map((member) => {
      const own = jobsByMember.get(member.id) ?? [];
      const job =
        own.find((entry) => activeJobs.has(entry.status)) ??
        own.find((entry) => entry.status === 'queued') ??
        own.at(-1) ??
        null;
      const session =
        job?.session_id &&
        this.db.prepare('SELECT 1 FROM agent_sessions WHERE id=?').get(job.session_id)
          ? this.ports.sessions.get(job.session_id)
          : null;
      const runtime = this.runtime(team, member.id);
      const appearance = this.appearances.get(member.agent_profile_id);
      const presence = deriveMemberPresence({
        team,
        member,
        job,
        session,
        dependency_jobs: jobs,
        connection: {
          connected:
            runtime.node_id === 'local' ? true : this.ports.nodes.live.has(runtime.node_id),
        },
      });
      const blocker = job ? this.store.completionBlocker(job.id) : null;
      const technicalApprovalWait =
        job?.status === 'cancelled' &&
        !job.cancel_requested &&
        team.status !== 'cancelled' &&
        blocker === 'AWAITING_APPROVAL' &&
        (job.result as { session_result?: { stop_reason?: string } } | null)?.session_result
          ?.stop_reason === 'host_closed';
      if (
        job &&
        blocker &&
        (!['unknown', 'cancelled', 'disconnected'].includes(presence.state) ||
          (presence.state === 'cancelled' && technicalApprovalWait))
      ) {
        presence.state = presence.semantic_action =
          blocker === 'AWAITING_APPROVAL' ? 'waiting_approval' : 'blocked';
        presence.reason = blocker;
        presence.evidence.push({ source: 'job', code: blocker, reference_id: job.id });
      } else if (
        job?.status === 'queued' &&
        job.depends_on.some((id) => !dependencySatisfied(id)) &&
        !['unknown', 'disconnected', 'paused'].includes(presence.state)
      ) {
        presence.state = presence.semantic_action = 'waiting_dependency';
        presence.reason = 'dependency_work_not_reported_complete';
      }
      // A member can plan and implement in separate rounds. Its newest summary
      // must not hide an earlier concrete operation still waiting for the owner.
      const unresolved = own.find(
        (entry) =>
          (entry.status === 'unknown' && !entry.owner_reviewed) ||
          (!!entry.grant_id && unknownGrants.has(entry.grant_id)),
      );
      const awaiting = own.find((entry) => {
        const technicalStop =
          (entry.result as { session_result?: { stop_reason?: string } } | null)?.session_result
            ?.stop_reason === 'host_closed';
        return (
          !entry.cancel_requested &&
          (entry.status !== 'cancelled' || technicalStop) &&
          !!entry.grant_id &&
          pendingGrants.has(entry.grant_id)
        );
      });
      const selectedTechnicalStop =
        job?.status === 'cancelled' &&
        !job.cancel_requested &&
        (job.result as { session_result?: { stop_reason?: string } } | null)?.session_result
          ?.stop_reason === 'host_closed';
      if (
        team.status !== 'cancelled' &&
        (presence.state !== 'cancelled' || selectedTechnicalStop)
      ) {
        if (unresolved) {
          presence.state = presence.semantic_action = 'unknown';
          presence.reason = 'OPERATION_OUTCOME_UNKNOWN';
          presence.evidence.push({
            source: 'job',
            code: 'OPERATION_OUTCOME_UNKNOWN',
            reference_id: unresolved.id,
          });
        } else if (awaiting && !['unknown', 'disconnected'].includes(presence.state)) {
          presence.state = presence.semantic_action = 'waiting_approval';
          presence.reason = 'AWAITING_APPROVAL';
          presence.evidence.push({
            source: 'job',
            code: 'AWAITING_APPROVAL',
            reference_id: awaiting.id,
          });
        }
      }
      return {
        member_id: member.id,
        agent_profile_id: member.agent_profile_id,
        name: runtime.name,
        node_id: runtime.node_id,
        provider: runtime.provider,
        role: member.role,
        responsibilities: own
          .flatMap((entry) =>
            entry.kind === 'supervisor'
              ? [{ kind: 'coordination', domain: 'general' }]
              : (entry.responsibilities ?? []),
          )
          .filter(
            (entry, index, all) =>
              all.findIndex(
                (other) => other.kind === entry.kind && other.domain === entry.domain,
              ) === index,
          ),
        is_supervisor: member.id === team.definition.supervisor_member_id,
        last_activity_at: session?.runtime.last_activity_at ?? null,
        activity: session?.runtime.activity ?? null,
        appearance,
        character_asset: this.ports.characterAsset?.(appearance?.appearance.character_ref) ?? null,
        presence,
        capabilities: (() => {
          const scope = this.authorizedMember(team, member).scope;
          return {
            modes: scope.modes,
            command_profiles: scope.command_profiles,
            permission_mode: scope.permission_mode ?? 'custom',
            native_controls: scope.permission_mode && ['claude','codex','dsh'].includes(runtime.provider) && !(runtime.provider === 'claude' && scope.permission_mode === 'read_only')
              ? defaultNativeControls(runtime.provider as 'claude'|'codex'|'dsh',scope.permission_mode) : null,
            supported_job_access: [
              'read',
              ...(scope.modes.includes('execute') ? ['execute'] : []),
              ...(scope.modes.some((mode) => mode === 'edit' || mode === 'execute')
                ? ['write']
                : []),
            ],
          };
        })(),
      };
    });
  }
  get(teamId: string) {
    const team = this.store.get(teamId);
    return {
      ...team,
      roster: this.roster(team),
      permissions: this.permissionsView?.(team) ?? null,
    };
  }
  chat(teamId: string, before?: number, limit = 20) {
    return this.chatProjection.page(teamId, before, limit);
  }
  presence(teamId: string) {
    const team = this.store.get(teamId);
    return {
      team_id: teamId,
      revision: team.revision,
      observed_at: new Date().toISOString(),
      members: this.roster(team),
      animation_is_execution_evidence: false,
      flavor_is_psychological_evidence: false,
    };
  }
  private publicStatus(teamId: string, memberId?: string) {
    const team = this.store.get(teamId);
    return {
      team_id: teamId,
      task_id: team.definition.task_id,
      project_id: team.definition.project_id,
      name: team.definition.name,
      goal: team.definition.goal,
      status: team.status,
      revision: team.revision,
      supervisor: { member_id: team.definition.supervisor_member_id, term: team.supervisor_term },
      limits: team.definition.limits,
      usage: team.usage,
      budget_usage: team.budget_usage,
      review_requested: team.review_requested,
      // Existing status reads are a notification boundary for a running member.
      // Only explicit member confirmation changes the input's pending receipt.
      pending_user_interjections: this.store.interjections(teamId, {
        member_id: memberId, include_resolved: false, limit: 10,
      }).map(entry => ({ id: entry.id, member_id: entry.member_id, status: entry.status,
        text: entry.text.slice(0, 2000), text_truncated: entry.text.length > 2000,
        full_text_tool: 'team_interjections({interjection_id})' })),
      members: this.roster(team).map(
        ({ appearance: _appearance, character_asset: _asset, ...member }) => member,
      ),
      jobs: this.store.jobs(teamId).map((job) => ({
        id: job.id,
        member_id: job.member_id,
        title: job.title,
        kind: job.kind,
        access: job.access,
        effective_job_id: this.store.effectiveJobId(job.id),
        approval_continuation: (() => {
          const link = this.store.approvalContinuation(job.id);
          return link
            ? {
                original_job_id: link.original_job_id,
                operation_ids: link.receipts.map((r) => r.operation_id),
              }
            : null;
        })(),
        depends_on: job.depends_on,
        status: job.status,
        responsibilities:
          job.kind === 'supervisor'
            ? [{ kind: 'coordination', domain: 'general' }]
            : (job.responsibilities ?? []),
        allocation_reason: job.allocation_reason ?? null,
        session_id: job.session_id,
        cancel_requested: job.cancel_requested,
        created_by_supervisor_term: job.created_by_supervisor_term,
        owner_reviewed: job.owner_reviewed,
        created_at: job.created_at,
        updated_at: job.updated_at,
        model_completion_is_test_evidence: false,
      })),
      reports: this.store.reports(teamId).slice(-50),
      model_completion_is_test_evidence: false,
      user_acceptance_is_separate: true,
    };
  }
  publishPresence(teamId?: string) {
    if (this.closed) return;
    const teams = teamId
      ? [this.store.get(teamId)]
      : this.store
          .list()
          .filter((team) => ['running', 'paused', 'needs_attention'].includes(team.status));
    for (const team of teams)
      for (const member of this.roster(team)) {
        const data = {
          member_id: member.member_id,
          appearance_revision: member.appearance?.revision ?? null,
          character_asset: member.character_asset
            ? {
                id: member.character_asset.id,
                hash: member.character_asset.hash,
                available: member.character_asset.available,
              }
            : null,
          presence: member.presence,
          last_activity_at: member.last_activity_at,
          activity: member.activity,
        };
        const digest = hash(
          canonical({
            ...data,
            last_activity_at: data.last_activity_at
              ? Math.floor(Date.parse(data.last_activity_at) / 5000)
              : null,
          }),
        );
        const previous = this.db
          .prepare('SELECT state_hash FROM team_presence WHERE team_id=? AND member_id=?')
          .get(team.definition.id, member.member_id);
        if (previous?.state_hash === digest) continue;
        this.db
          .prepare('INSERT OR REPLACE INTO team_presence VALUES(?,?,?,?)')
          .run(team.definition.id, member.member_id, digest, JSON.stringify(data));
        this.db
          .prepare('INSERT INTO team_events(team_id,kind,payload_json,created_at) VALUES(?,?,?,?)')
          .run(
            team.definition.id,
            'member.presence_changed',
            JSON.stringify(data),
            new Date().toISOString(),
          );
      }
  }
  managementEvent(kind: string, payload: unknown) {
    if (this.closed) return;
    this.db
      .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
      .run(kind, JSON.stringify(payload), new Date().toISOString());
  }
  characterAssetChanged(assetId: string) {
    const profiles = new Set(
      this.appearances
        .list()
        .filter((binding) => binding.appearance.character_ref === assetId)
        .map((binding) => binding.agent_profile_id),
    );
    for (const team of this.store.list())
      if (team.definition.members.some((member) => profiles.has(member.agent_profile_id)))
        this.publishPresence(team.definition.id);
  }
  assertTaskReviewable(taskId: string) {
    if (
      this.store
        .list({ task_id: taskId })
        .some((team) => !['accepted', 'cancelled'].includes(team.status))
    )
      fail(
        'TEAM_REVIEW_REQUIRED',
        'Review or cancel the task team before accepting its parent task.',
      );
  }
  assertManualSessionAllowed(projectId: string, grantId: string) {
    const host = this.ports.host(projectId);
    const grant = host.config.grants.find((entry) => entry.id === grantId);
    if(!grant || grant.workspace_id!==projectId)fail('SCOPE_DENIED','The session grant does not belong to this project.');
  }
  async interruptTeam(teamId: string) {
    await this.scheduler.cancelTeam(teamId);
    this.publishPresence(teamId);
  }
  close(): Promise<void> {
    return (this.closeTask ??= (async () => {
      this.closed = true;
      clearInterval(this.timer);
      for (const team of this.store.list())
        if (team.status === 'running') this.store.suspendForShutdown(team.definition.id);
      await this.scheduler.close();
    })());
  }
}
