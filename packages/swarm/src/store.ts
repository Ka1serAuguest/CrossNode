import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { z } from 'zod';
import { fail, id } from '../../contracts/src/index.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import { applySqliteMigrations } from '../../platform/src/sqlite.ts';
import { SwarmScheduleStore } from './schedules.ts';
import { listSwarmTimelineRuns, timelineLinks } from './timeline.ts';
import {
  SWARM_COORDINATOR_NAME,
  SWARM_MAX_BODY_CHARS,
  SWARM_NON_WAKING_KINDS,
  authorizedSlotInputSchema,
  swarmAttestedEvidenceSchema,
  swarmBaseModeSchema,
  swarmBoardKindSchema,
  swarmBoardPostInputSchema,
  swarmBoardReadQuerySchema,
  swarmCreateInputSchema,
  swarmCreateLandingInputSchema,
  swarmDeliveryReceiptSchema,
  swarmKillInputSchema,
  swarmLandingStatusSchema,
  swarmMemberDepthSchema,
  swarmMemberNameSchema,
  swarmMemberOriginSchema,
  swarmMemberRoleSchema,
  swarmMemberStatePatchSchema,
  swarmMemberStateSchema,
  swarmMessagePrioritySchema,
  swarmOverviewSchema,
  swarmOverviewUpdateSchema,
  swarmPendingModelSwitchSchema,
  swarmPermissionRank,
  swarmPermissionSchema,
  swarmProviderSchema,
  swarmRuntimeStateSchema,
  swarmSpawnInputSchema,
  swarmStatusSchema,
  swarmUpdateLandingPatchSchema,
  swarmWakeLimitModeSchema,
  swarmWorkspaceModeSchema,
} from './contracts.ts';
import type {
  AuthorizedSlotInput,
  SwarmAuthorizedSlotRecord,
  SwarmBoardMessage,
  SwarmBoardPostInput,
  SwarmBoardReadQuery,
  SwarmBudgetSummary,
  SwarmCreateInput,
  SwarmCreateLandingInput,
  SwarmDeliveryReceipt,
  SwarmDeliveryStatus,
  SwarmKillInput,
  SwarmLandingRecord,
  SwarmLoopEdge,
  SwarmMemberActivitySummary,
  SwarmMemberDepth,
  SwarmMemberRecord,
  SwarmMemberStatePatch,
  SwarmOscillationRecord,
  SwarmOverviewUpdateInput,
  SwarmPendingModelSwitch,
  SwarmRecord,
  SwarmSnapshot,
  SwarmSpawnInput,
  SwarmStatus,
  SwarmUpdateLandingPatch,
  SwarmWakeLimitMode,
  SwarmWatchdogState,
  SwarmWorktreeAction,
} from './contracts.ts';

type SqlRow = Record<string, SQLOutputValue>;

const CLOSED_SWARM_STATUSES = new Set<SwarmStatus>(['completed', 'cancelled', 'shutdown']);
export const SPAWN_BRIEF_TRUNCATION_MARKER = '\n[... shared brief truncated to fit the assigned slice ...]';
const WAKEABLE_STATES = new Set(['spawning', 'waiting', 'stopped', 'failed']);
const TERMINAL_WORKSTREAM_STATUSES = new Set<string>(['verified', 'completed', 'landed', 'cancelled']);

function excerptText(raw: string | null | undefined, maxChars = 200): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars);
}

export function adaptiveEpochWakeLimit(activeWorkers: number): number {
  const count = Math.max(0, Math.floor(activeWorkers));
  return Math.max(30, Math.min(100, 24 + 6 * count));
}

export function canManageSwarmMember(
  actorName: string,
  target: Pick<SwarmMemberRecord, 'spawned_by'>,
): boolean {
  return actorName === SWARM_COORDINATOR_NAME || target.spawned_by === actorName;
}

export function computeSwarmBudgetSummary(
  swarm: Pick<SwarmRecord, 'epoch' | 'epoch_wake_count' | 'epoch_wake_limit'> & {
    wake_limit_mode?: SwarmWakeLimitMode;
  },
): SwarmBudgetSummary {
  const mode: SwarmWakeLimitMode = swarm.wake_limit_mode ?? 'adaptive';
  const unlimited = mode === 'unlimited';
  const limit = Math.max(1, swarm.epoch_wake_limit);
  const count = Math.max(0, swarm.epoch_wake_count);
  const remaining = unlimited ? Math.max(1, limit) : Math.max(0, limit - count);
  const ratio = unlimited ? 0 : count / limit;
  return {
    epoch: swarm.epoch,
    wake_count: count,
    wake_limit: limit,
    wake_limit_mode: mode,
    unlimited,
    remaining,
    utilization_ratio: ratio,
    warning_80pct: unlimited ? false : ratio >= 0.8 && count < limit,
    exhausted: unlimited ? false : count >= limit,
  };
}

function stableRequestHash(payload: unknown): string {
  const normalized = JSON.parse(JSON.stringify(payload)) as unknown;
  return hash(canonical(normalized));
}

function asString(value: SQLOutputValue | undefined): string {
  return String(value ?? '');
}

function asNullableString(value: SQLOutputValue | undefined): string | null {
  return value === null || value === undefined ? null : String(value);
}

function asNumber(value: SQLOutputValue | undefined): number {
  return Number(value ?? 0);
}

function asNullableNumber(value: SQLOutputValue | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function asBoolean(value: SQLOutputValue | undefined): boolean {
  return Number(value ?? 0) !== 0;
}

function parseJsonObject(raw: SQLOutputValue | undefined): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  const parsed = JSON.parse(String(raw)) as unknown;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return null;
}

export interface SwarmStoreOptions {
  now?: () => string;
  generateId?: (prefix: string) => string;
}

export interface SwarmCreateResult {
  swarm: SwarmRecord;
  coordinator: SwarmMemberRecord;
  authorized_slots: SwarmAuthorizedSlotRecord[];
  initial_message: SwarmBoardMessage;
  replayed: boolean;
}

export interface SwarmSpawnMemberResolution {
  member_id?: string;
  conversation_id?: string;
  checkout_id?: string;
  physical_checkout_key?: string | null;
  ephemeral_dsh_home?: string | null;
  native_session_id?: string | null;
}

export interface SwarmSpawnRuntimeContext {
  resolveMember?: (spec: {
    swarm: SwarmRecord;
    caller: SwarmMemberRecord;
    name: string;
    index: number;
    total: number;
    provider: SwarmMemberRecord['provider'];
    workspace: SwarmMemberRecord['workspace_mode'];
    target_checkout_id?: string;
  }) => SwarmSpawnMemberResolution;
}

export interface SwarmSpawnResult {
  members: SwarmMemberRecord[];
  brief_messages: SwarmBoardMessage[];
  epoch_wake_limit: number;
  replayed: boolean;
}

export interface SwarmKillResult {
  member: SwarmMemberRecord;
  worktree_action: SwarmWorktreeAction;
  orphaned_children: string[];
  replayed: boolean;
}

export interface SwarmAppendMessageOptions {
  suppressTargets?: ReadonlyMap<string, { status: SwarmDeliveryStatus; reason: string }>;
  unblockWaitingForUser?: boolean;
}

export interface SwarmRecordDispatchedTurnWakeOptions {
  isUserOrigin?: boolean;
  force?: boolean;
}

export interface SwarmAppendMessageResult {
  message: SwarmBoardMessage;
  receipts: SwarmDeliveryReceipt[];
  replayed: boolean;
}

export interface SwarmReadBoardResult {
  messages: SwarmBoardMessage[];
  board_head_seq: number;
  has_more: boolean;
}

export interface SwarmLoopEdgePatch {
  text_only_streak: number;
  total_pair_hops: number;
  paused: boolean;
  pause_reason: string | null;
}

export interface SwarmOscillationInput {
  turn_seq?: number;
  tree_hash?: string | null;
  fail_cmd_signature?: string | null;
  had_external_evidence: boolean;
}

export interface SwarmCreateLandingResult {
  landing: SwarmLandingRecord;
  replayed: boolean;
}

/** Durable SQLite domain store for Crossnode Swarm. Never spawns processes or issues grants. */
export class SwarmStore {
  readonly db: DatabaseSync;
  readonly schedules: SwarmScheduleStore;
  private readonly options: SwarmStoreOptions;
  private savepoint = 0;

  constructor(db: DatabaseSync, options: SwarmStoreOptions = {}) {
    this.db = db;
    this.options = options;
    db.exec(`PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS swarms (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        host_conversation_id TEXT NOT NULL,
        title TEXT,
        goal TEXT,
        status TEXT NOT NULL,
        attention_reason TEXT,
        permission_ceiling TEXT NOT NULL,
        write_ceiling_confirmed INTEGER NOT NULL DEFAULT 0,
        base_oid TEXT,
        base_mode TEXT NOT NULL DEFAULT 'head',
        epoch INTEGER NOT NULL DEFAULT 1,
        epoch_wake_count INTEGER NOT NULL DEFAULT 0,
        epoch_wake_limit INTEGER NOT NULL,
        wake_limit_mode TEXT NOT NULL DEFAULT 'adaptive',
        bootstrap_grant_id TEXT,
        max_active_workers INTEGER NOT NULL DEFAULT 6,
        overview_json TEXT NOT NULL,
        board_head_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS swarms_project_idx ON swarms(project_id, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS swarms_one_active_per_conversation
        ON swarms(host_conversation_id)
        WHERE status IN ('active', 'paused', 'needs_attention');

      CREATE TABLE IF NOT EXISTS swarm_members (
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        member_id TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        depth INTEGER NOT NULL,
        spawned_by TEXT,
        origin TEXT NOT NULL,
        agent_profile_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        node_id TEXT NOT NULL,
        model TEXT,
        model_provider TEXT,
        reasoning_effort TEXT,
        pending_model_switch_json TEXT,
        permission TEXT NOT NULL,
        workspace_mode TEXT NOT NULL,
        checkout_id TEXT NOT NULL,
        physical_checkout_key TEXT,
        ephemeral_dsh_home TEXT,
        member_epoch INTEGER NOT NULL DEFAULT 1,
        conversation_id TEXT NOT NULL,
        native_session_id TEXT,
        active_session_id TEXT,
        active_grant_id TEXT,
        member_state TEXT NOT NULL,
        runtime_state TEXT NOT NULL,
        delivered_seq INTEGER NOT NULL DEFAULT 0,
        acked_seq INTEGER NOT NULL DEFAULT 0,
        pending_wake_seq INTEGER NOT NULL DEFAULT 0,
        wake_counted_seq INTEGER NOT NULL DEFAULT 0,
        verified_tree_oid TEXT,
        last_error_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (swarm_id, name)
      );
      CREATE INDEX IF NOT EXISTS swarm_members_state_idx ON swarm_members(swarm_id, member_state);
      CREATE INDEX IF NOT EXISTS swarm_members_parent_idx ON swarm_members(swarm_id, spawned_by);

      CREATE TABLE IF NOT EXISTS swarm_board_messages (
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL UNIQUE,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        sender_name TEXT,
        sender_provider TEXT,
        sender_depth INTEGER,
        kind TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'normal',
        mentions_json TEXT NOT NULL,
        reply_to_seq INTEGER,
        body TEXT NOT NULL,
        artifact_ids_json TEXT NOT NULL DEFAULT '[]',
        attested_evidence_json TEXT,
        delivery_receipts_json TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (swarm_id, seq),
        UNIQUE (swarm_id, sender_name, idempotency_key)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS swarm_board_messages_system_idem
        ON swarm_board_messages(swarm_id, idempotency_key)
        WHERE sender_name IS NULL;
      CREATE INDEX IF NOT EXISTS swarm_board_messages_epoch_idx
        ON swarm_board_messages(swarm_id, epoch, seq);

      CREATE TABLE IF NOT EXISTS swarm_loop_edges (
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        epoch INTEGER NOT NULL,
        pair_key TEXT NOT NULL,
        text_only_streak INTEGER NOT NULL DEFAULT 0,
        total_pair_hops INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (swarm_id, epoch, pair_key)
      );

      CREATE TABLE IF NOT EXISTS swarm_oscillation_history (
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        member_name TEXT NOT NULL,
        turn_seq INTEGER NOT NULL,
        tree_hash TEXT,
        fail_cmd_signature TEXT,
        had_external_evidence INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (swarm_id, member_name, turn_seq)
      );

      CREATE TABLE IF NOT EXISTS swarm_landings (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        idempotency_key TEXT NOT NULL,
        member_names_json TEXT NOT NULL,
        staging_checkout_id TEXT,
        staging_tree_oid TEXT,
        verified_tree_oid TEXT,
        status TEXT NOT NULL,
        conflict_files_json TEXT,
        landed_commit_oid TEXT,
        error_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (swarm_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS swarm_watchdog_state (
        swarm_id TEXT PRIMARY KEY REFERENCES swarms(id) ON DELETE CASCADE,
        last_stall_fingerprint TEXT,
        last_nudge_at TEXT,
        unresolved_stall INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS swarm_authorized_slots (
        slot_id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        epoch INTEGER NOT NULL,
        agent_profile_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        node_id TEXT NOT NULL,
        model TEXT,
        model_provider TEXT,
        reasoning_effort TEXT,
        max_instances INTEGER NOT NULL DEFAULT 1,
        spawned_count INTEGER NOT NULL DEFAULT 0,
        display_label TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS swarm_authorized_slots_swarm
        ON swarm_authorized_slots(swarm_id, epoch);

      CREATE TABLE IF NOT EXISTS swarm_worker_slots (
        member_id TEXT PRIMARY KEY REFERENCES swarm_members(member_id) ON DELETE CASCADE,
        slot_id TEXT NOT NULL REFERENCES swarm_authorized_slots(slot_id) ON DELETE CASCADE,
        refunded INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS swarm_intents (
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        caller_name TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        operation TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (swarm_id, caller_name, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS swarm_start_intents (
        project_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, idempotency_key)
      );`);
    this.migrateSwarmsConversationUniqueness();
    this.migrateSwarmMembersWakeCountedSeq();
    this.migrateSwarmMembersPendingModelSwitch();
    this.migrateSwarmModelProvider();
    // Legacy spent and retired slots share the same representation. Keep both closed
    // until reauthorized rather than accidentally restoring superseded authority.
    applySqliteMigrations(this.db, 'swarm', [{
      version: 1,
      name: 'preserve_inactive_authorized_slots',
      sql: `UPDATE swarm_authorized_slots SET max_instances = 0
            WHERE max_instances > 0 AND spawned_count >= max_instances`,
    }]);
    this.migrateSwarmsBudgetAndBootstrap();
    this.schedules = new SwarmScheduleStore(this.db);
  }

  private migrateSwarmsBudgetAndBootstrap(): void {
    const columns = this.db
      .prepare(`PRAGMA table_info(swarms)`)
      .all()
      .map((row) => asString(row.name));
    if (!columns.includes('wake_limit_mode')) {
      this.db.exec(`ALTER TABLE swarms ADD COLUMN wake_limit_mode TEXT NOT NULL DEFAULT 'adaptive';`);
    }
    if (!columns.includes('bootstrap_grant_id')) {
      this.db.exec(`ALTER TABLE swarms ADD COLUMN bootstrap_grant_id TEXT;`);
    }
  }

  private migrateSwarmMembersPendingModelSwitch(): void {
    const columns = this.db
      .prepare(`PRAGMA table_info(swarm_members)`)
      .all()
      .map((row) => asString(row.name));
    if (!columns.includes('pending_model_switch_json')) {
      this.db.exec(`ALTER TABLE swarm_members ADD COLUMN pending_model_switch_json TEXT;`);
    }
  }

  private migrateSwarmModelProvider(): void {
    const memberColumns = this.db
      .prepare(`PRAGMA table_info(swarm_members)`)
      .all()
      .map((row) => asString(row.name));
    if (!memberColumns.includes('model_provider')) {
      this.db.exec(`ALTER TABLE swarm_members ADD COLUMN model_provider TEXT;`);
    }
    const slotColumns = this.db
      .prepare(`PRAGMA table_info(swarm_authorized_slots)`)
      .all()
      .map((row) => asString(row.name));
    if (!slotColumns.includes('model_provider')) {
      this.db.exec(`ALTER TABLE swarm_authorized_slots ADD COLUMN model_provider TEXT;`);
    }
  }

  private migrateSwarmMembersWakeCountedSeq(): void {
    const columns = this.db
      .prepare(`PRAGMA table_info(swarm_members)`)
      .all()
      .map((row) => asString(row.name));
    if (!columns.includes('wake_counted_seq')) {
      this.db.exec(
        `ALTER TABLE swarm_members ADD COLUMN wake_counted_seq INTEGER NOT NULL DEFAULT 0;`,
      );
    }
  }

  private migrateSwarmsConversationUniqueness(): void {
    const row = this.db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'swarms'`)
      .get();
    const createSql = row ? asNullableString(row.sql) : null;
    if (!createSql || !/host_conversation_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(createSql)) {
      return;
    }

    this.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE swarms_v2 (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          host_conversation_id TEXT NOT NULL,
          title TEXT,
          goal TEXT,
          status TEXT NOT NULL,
          attention_reason TEXT,
          permission_ceiling TEXT NOT NULL,
          write_ceiling_confirmed INTEGER NOT NULL DEFAULT 0,
          base_oid TEXT,
          base_mode TEXT NOT NULL DEFAULT 'head',
          epoch INTEGER NOT NULL DEFAULT 1,
          epoch_wake_count INTEGER NOT NULL DEFAULT 0,
          epoch_wake_limit INTEGER NOT NULL,
          max_active_workers INTEGER NOT NULL DEFAULT 6,
          overview_json TEXT NOT NULL,
          board_head_seq INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO swarms_v2 (
          id, project_id, host_conversation_id, title, goal, status, attention_reason,
          permission_ceiling, write_ceiling_confirmed, base_oid, base_mode,
          epoch, epoch_wake_count, epoch_wake_limit, max_active_workers,
          overview_json, board_head_seq, created_at, updated_at
        )
        SELECT
          id, project_id, host_conversation_id, title, goal, status, attention_reason,
          permission_ceiling, write_ceiling_confirmed, base_oid, base_mode,
          epoch, epoch_wake_count, epoch_wake_limit, max_active_workers,
          overview_json, board_head_seq, created_at, updated_at
        FROM swarms;
        DROP TABLE swarms;
        ALTER TABLE swarms_v2 RENAME TO swarms;
        CREATE INDEX IF NOT EXISTS swarms_project_idx ON swarms(project_id, created_at);
        CREATE UNIQUE INDEX IF NOT EXISTS swarms_one_active_per_conversation
          ON swarms(host_conversation_id)
          WHERE status IN ('active', 'paused', 'needs_attention');
        COMMIT;`);
    } catch (error) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback errors if the transaction is already inactive.
      }
      throw error;
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  private now(): string {
    return this.options.now?.() ?? new Date().toISOString();
  }

  private nowMs(): number {
    const parsed = Date.parse(this.now());
    return Number.isFinite(parsed) ? parsed : Date.now();
  }

  private nextId(prefix: string): string {
    if (this.options.generateId) return this.options.generateId(prefix);
    return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  }

  transaction<T>(work: () => T): T {
    return this.runInSavepoint('store', work);
  }

  runInSavepoint<T>(name: string, work: () => T): T {
    const safePrefix = name.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 40) || 'sp';
    const savepoint = `swarm_${safePrefix}_${++this.savepoint}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = work();
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      throw error;
    }
  }

  lookupIntent(
    swarmId: string,
    callerName: string,
    idempotencyKey: string,
  ): { request_hash: string; result_json: string } | null {
    id.parse(swarmId);
    return this.findIntentInTx(swarmId, callerName, idempotencyKey);
  }

  recordIntent(
    swarmId: string,
    callerName: string,
    idempotencyKey: string,
    operation: string,
    requestHash: string,
    result: unknown,
  ): void {
    id.parse(swarmId);
    this.recordIntentInTx(
      swarmId,
      callerName,
      idempotencyKey,
      operation,
      requestHash,
      result,
      this.now(),
    );
  }

  canManage(actorName: string, target: SwarmMemberRecord): boolean {
    return canManageSwarmMember(actorName, target);
  }

  createSwarm(input: SwarmCreateInput): SwarmCreateResult {
    const normalizedCoordinator =
      input.coordinator &&
      typeof input.coordinator.native_session_id === 'string' &&
      input.coordinator.native_session_id.trim().length === 0
        ? { ...input.coordinator, native_session_id: null }
        : input.coordinator;
    const parsed = swarmCreateInputSchema.parse(
      normalizedCoordinator === input.coordinator
        ? input
        : { ...input, coordinator: normalizedCoordinator },
    );
    const writeCeilingConfirmed =
      parsed.write_ceiling_confirmed ?? (parsed.permission_ceiling === 'workspace_full');

    const attachmentIds = parsed.attachments.map((a) => a.artifact_id);
    const requestHash = stableRequestHash({
      project_id: parsed.project_id,
      host_conversation_id: parsed.host_conversation_id,
      title: parsed.title ?? null,
      goal: parsed.goal ?? null,
      initial_prompt: parsed.initial_prompt ?? null,
      attachment_ids: attachmentIds,
      permission_ceiling: parsed.permission_ceiling,
      write_ceiling_confirmed: writeCeilingConfirmed,
      base_mode: parsed.base_mode,
      max_active_workers: parsed.max_active_workers,
      authorized_slots: parsed.authorized_slots,
    });

    return this.transaction(() => {
      if (parsed.idempotency_key) {
        const existingIntent = this.db
          .prepare(
            `SELECT request_hash, swarm_id FROM swarm_start_intents
             WHERE project_id = ? AND idempotency_key = ?`,
          )
          .get(parsed.project_id, parsed.idempotency_key);
        if (existingIntent) {
          if (asString(existingIntent.request_hash) !== requestHash) {
            fail(
              'IDEMPOTENCY_CONFLICT',
              `Idempotency key "${parsed.idempotency_key}" was already used for a different swarm.start request.`,
            );
          }
          const existingSwarmId = asString(existingIntent.swarm_id);
          const initialMessageRow = this.db
            .prepare(
              `SELECT * FROM swarm_board_messages
               WHERE swarm_id = ?
               ORDER BY seq ASC
               LIMIT 1`,
            )
            .get(existingSwarmId);
          if (!initialMessageRow) {
            fail('NOT_FOUND', `Initial board message for swarm "${existingSwarmId}" not found.`);
          }
          return {
            swarm: this.getSwarm(existingSwarmId),
            coordinator: this.getMember(existingSwarmId, SWARM_COORDINATOR_NAME),
            authorized_slots: this.listAuthorizedSlots(existingSwarmId, 1),
            initial_message: this.mapBoardMessageRow(initialMessageRow),
            replayed: true,
          };
        }
      }

      const swarmId = parsed.swarm_id ?? this.nextId('swarm');
      if (this.db.prepare('SELECT 1 FROM swarms WHERE id = ?').get(swarmId)) {
        fail('VERSION_CONFLICT', `Swarm "${swarmId}" already exists.`);
      }
      if (
        this.db
          .prepare(
            `SELECT 1 FROM swarms
             WHERE host_conversation_id = ?
               AND status IN ('active', 'paused', 'needs_attention')`,
          )
          .get(parsed.host_conversation_id)
      ) {
        fail(
          'VERSION_CONFLICT',
          `Conversation "${parsed.host_conversation_id}" already has an active swarm.`,
        );
      }

      const now = this.now();
      const wakeLimitMode: SwarmWakeLimitMode = parsed.wake_limit_mode ?? 'adaptive';
      const initialWakeLimit = parsed.epoch_wake_limit ?? adaptiveEpochWakeLimit(0);
      const initialBody = parsed.initial_prompt || 'Please inspect the attached files.';
      const title = parsed.title ?? (parsed.initial_prompt ? null : 'Attached files');
      const goal =
        parsed.goal ??
        (parsed.initial_prompt ? parsed.initial_prompt.slice(0, 4000) : 'Inspect attached files');
      const overview = swarmOverviewSchema.parse({
        goal,
        workstreams: [],
        decisions: [],
      });

      this.db
        .prepare(
          `INSERT INTO swarms (
            id, project_id, host_conversation_id, title, goal, status, attention_reason,
            permission_ceiling, write_ceiling_confirmed, base_oid, base_mode,
            epoch, epoch_wake_count, epoch_wake_limit, wake_limit_mode, bootstrap_grant_id,
            max_active_workers, overview_json, board_head_seq, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          swarmId,
          parsed.project_id,
          parsed.host_conversation_id,
          title,
          goal,
          'active',
          null,
          parsed.permission_ceiling,
          writeCeilingConfirmed ? 1 : 0,
          parsed.base_oid ?? null,
          parsed.base_mode,
          1,
          0,
          initialWakeLimit,
          wakeLimitMode,
          null,
          parsed.max_active_workers,
          JSON.stringify(overview),
          0,
          now,
          now,
        );

      const coordinatorMemberId = parsed.coordinator.member_id ?? this.nextId('smem');
      this.db
        .prepare(
          `INSERT INTO swarm_members (
            swarm_id, name, member_id, role, depth, spawned_by, origin,
            agent_profile_id, provider, node_id, model, model_provider, reasoning_effort,
            permission, workspace_mode, checkout_id, physical_checkout_key,
            ephemeral_dsh_home, member_epoch, conversation_id, native_session_id,
            active_session_id, active_grant_id, member_state, runtime_state,
            delivered_seq, acked_seq, pending_wake_seq, verified_tree_oid,
            last_error_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          swarmId,
          SWARM_COORDINATOR_NAME,
          coordinatorMemberId,
          'coordinator',
          0,
          null,
          'host_conversation',
          parsed.coordinator.agent_profile_id,
          parsed.coordinator.provider,
          parsed.coordinator.node_id,
          parsed.coordinator.model ?? null,
          parsed.coordinator.model_provider ?? null,
          parsed.coordinator.reasoning_effort ?? null,
          parsed.permission_ceiling,
          'inherit',
          parsed.coordinator.checkout_id,
          parsed.coordinator.physical_checkout_key ?? null,
          parsed.coordinator.ephemeral_dsh_home ?? null,
          1,
          parsed.host_conversation_id,
          parsed.coordinator.native_session_id ?? null,
          null,
          null,
          'spawning',
          'cold',
          0,
          0,
          0,
          null,
          null,
          now,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO swarm_watchdog_state (
            swarm_id, last_stall_fingerprint, last_nudge_at, unresolved_stall
          ) VALUES (?, NULL, NULL, 0)`,
        )
        .run(swarmId);

      const authorizedSlots = this.insertAuthorizedSlotsInTx(
        swarmId,
        1,
        parsed.authorized_slots,
        now,
      );

      const initialPost = this.appendBoardMessageInTx(swarmId, null, {
        idempotency_key: parsed.idempotency_key ?? 'swarm_init',
        kind: 'directive',
        body: initialBody,
        mentions: [SWARM_COORDINATOR_NAME],
        priority: 'normal',
        artifact_ids: attachmentIds,
        evidence_op_ids: [],
      });
      // Initial prompt is user-origin; mark seq accounted so dispatch won't charge epoch_wake_count.
      this.markMemberWakeCountedInTx(swarmId, SWARM_COORDINATOR_NAME, initialPost.message.seq);

      if (parsed.idempotency_key) {
        this.db
          .prepare(
            `INSERT INTO swarm_start_intents (
              project_id, idempotency_key, request_hash, swarm_id, created_at
            ) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(parsed.project_id, parsed.idempotency_key, requestHash, swarmId, now);
      }

      return {
        swarm: this.getSwarm(swarmId),
        coordinator: this.getMember(swarmId, SWARM_COORDINATOR_NAME),
        authorized_slots: authorizedSlots,
        initial_message: initialPost.message,
        replayed: false,
      };
    });
  }

  addAuthorizedSlots(
    swarmId: string,
    epoch: number,
    slots: AuthorizedSlotInput[],
  ): SwarmAuthorizedSlotRecord[] {
    id.parse(swarmId);
    const parsedEpoch = z.number().int().min(1).parse(epoch);
    const parsedSlots = z.array(authorizedSlotInputSchema).max(16).parse(slots);

    return this.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      this.assertSwarmMutable(swarm);
      const now = this.now();
      const inserted = this.insertAuthorizedSlotsInTx(swarmId, parsedEpoch, parsedSlots, now, {
        dedupeAndSupersede: true,
      });
      if (inserted.length > 0) {
        this.db.prepare('UPDATE swarms SET updated_at = ? WHERE id = ?').run(now, swarmId);
      }
      return inserted;
    });
  }

  getSwarm(swarmId: string): SwarmRecord {
    id.parse(swarmId);
    const row = this.db.prepare('SELECT * FROM swarms WHERE id = ?').get(swarmId);
    if (!row) fail('NOT_FOUND', `Swarm "${swarmId}" not found.`);
    return this.mapSwarmRow(row);
  }

  updateSwarmBaseOid(swarmId: string, baseOid: string | null): SwarmRecord {
    id.parse(swarmId);
    const parsedBaseOid =
      baseOid === null ? null : z.string().trim().min(1).max(128).parse(baseOid);
    return this.transaction(() => {
      this.getSwarm(swarmId);
      const now = this.now();
      this.db
        .prepare('UPDATE swarms SET base_oid = ?, updated_at = ? WHERE id = ?')
        .run(parsedBaseOid, now, swarmId);
      return this.getSwarm(swarmId);
    });
  }

  getSwarmByConversation(hostConversationId: string): SwarmRecord | null {
    id.parse(hostConversationId);
    const row = this.db
      .prepare(
        `SELECT * FROM swarms
         WHERE host_conversation_id = ?
         ORDER BY CASE WHEN status IN ('active', 'paused', 'needs_attention') THEN 0 ELSE 1 END ASC,
                  created_at DESC,
                  id DESC
         LIMIT 1`,
      )
      .get(hostConversationId);
    return row ? this.mapSwarmRow(row) : null;
  }

  listSwarms(
    projectId?: string,
    options?: { include_closed?: boolean; host_conversation_id?: string },
  ): SwarmRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];

    if (projectId !== undefined) {
      id.parse(projectId);
      clauses.push('project_id = ?');
      params.push(projectId);
    }
    if (options?.host_conversation_id !== undefined) {
      id.parse(options.host_conversation_id);
      clauses.push('host_conversation_id = ?');
      params.push(options.host_conversation_id);
    }
    if (options?.include_closed === false) {
      clauses.push(`status IN ('active', 'paused', 'needs_attention')`);
    }

    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM swarms${where} ORDER BY created_at DESC, id DESC`)
      .all(...params)
      .map((row) => this.mapSwarmRow(row));
  }

  getMember(swarmId: string, name: string): SwarmMemberRecord {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(name);
    const row = this.db
      .prepare('SELECT * FROM swarm_members WHERE swarm_id = ? AND name = ?')
      .get(swarmId, name);
    if (!row) fail('NOT_FOUND', `Member "${name}" not found in swarm "${swarmId}".`);
    return this.mapMemberRow(row);
  }

  getMemberById(memberId: string): SwarmMemberRecord {
    id.parse(memberId);
    const row = this.db.prepare('SELECT * FROM swarm_members WHERE member_id = ?').get(memberId);
    if (!row) fail('NOT_FOUND', `Swarm member "${memberId}" not found.`);
    return this.mapMemberRow(row);
  }

  listMembers(swarmId: string): SwarmMemberRecord[] {
    id.parse(swarmId);
    this.getSwarm(swarmId);
    return this.db
      .prepare(
        'SELECT * FROM swarm_members WHERE swarm_id = ? ORDER BY depth ASC, created_at ASC, name ASC',
      )
      .all(swarmId)
      .map((row) => this.mapMemberRow(row));
  }

  countEnrolledWorkers(swarmId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM swarm_members
         WHERE swarm_id = ? AND role = 'worker' AND member_state NOT IN ('killed', 'failed', 'stopped')`,
      )
      .get(swarmId);
    return asNumber(row?.cnt);
  }

  listAuthorizedSlots(swarmId: string, epoch?: number): SwarmAuthorizedSlotRecord[] {
    id.parse(swarmId);
    this.getSwarm(swarmId);
    if (epoch !== undefined) {
      const parsedEpoch = z.number().int().min(1).parse(epoch);
      return this.db
        .prepare(
          'SELECT * FROM swarm_authorized_slots WHERE swarm_id = ? AND epoch = ? ORDER BY created_at ASC, slot_id ASC',
        )
        .all(swarmId, parsedEpoch)
        .map((row) => this.mapAuthorizedSlotRow(row));
    }
    return this.db
      .prepare(
        'SELECT * FROM swarm_authorized_slots WHERE swarm_id = ? ORDER BY epoch ASC, created_at ASC, slot_id ASC',
      )
      .all(swarmId)
      .map((row) => this.mapAuthorizedSlotRow(row));
  }

  getAuthorizedSlot(swarmId: string, slotId: string): SwarmAuthorizedSlotRecord {
    id.parse(swarmId);
    id.parse(slotId);
    const row = this.db
      .prepare('SELECT * FROM swarm_authorized_slots WHERE swarm_id = ? AND slot_id = ?')
      .get(swarmId, slotId);
    if (!row) {
      fail('NOT_FOUND', `Authorized slot "${slotId}" not found in swarm "${swarmId}".`);
    }
    return this.mapAuthorizedSlotRow(row);
  }

  setWorkerRefund(member: SwarmMemberRecord, refund: boolean) {
    if (member.role !== 'worker') return;
    this.runInSavepoint('worker_slot', () => {
      const slot = this.db.prepare(
        'UPDATE swarm_worker_slots SET refunded=? WHERE member_id=? AND refunded<>? RETURNING slot_id',
      ).get(Number(refund), member.member_id, Number(refund));
      if (!slot) return;
      const result = this.db.prepare(
        'UPDATE swarm_authorized_slots SET spawned_count=spawned_count+? WHERE slot_id=? AND swarm_id=? AND ' +
          (refund ? 'spawned_count>0' : 'spawned_count<max_instances AND epoch=?'),
      ).run(refund ? -1 : 1, slot.slot_id, member.swarm_id, ...(refund ? [] : [this.getSwarm(member.swarm_id).epoch]));
      if (!result.changes) fail('AUTHORIZED_SLOT_EXHAUSTED', 'Worker slot is no longer available.');
    });
  }

  snapshot(swarmId: string, options: { recent_messages_limit?: number } = {}): SwarmSnapshot {
    const swarm = this.getSwarm(swarmId);
    const limit = z.number().int().min(0).max(200).parse(options.recent_messages_limit ?? 50);
    const members = this.listMembers(swarmId);
    const authorizedSlots = this.listAuthorizedSlots(swarmId);
    const activeLoopEdges = this.listLoopEdges(swarmId, swarm.epoch);
    const recentRows =
      limit === 0
        ? []
        : this.db
            .prepare(
              `SELECT * FROM (
                SELECT * FROM swarm_board_messages WHERE swarm_id = ? ORDER BY seq DESC LIMIT ?
              ) ORDER BY seq ASC`,
            )
            .all(swarmId, limit);
    const recentMessages = recentRows.map((row) => this.mapBoardMessageRow(row));
    const landings = this.listLandings(swarmId);
    const schedules = this.schedules.list(swarmId, { include_inactive: true });
    const watchdog = this.getWatchdogState(swarmId);

    const briefRows = this.db
      .prepare(
        `SELECT mentions_json, body FROM swarm_board_messages
         WHERE swarm_id = ? AND kind = 'brief'
         ORDER BY seq ASC`,
      )
      .all(swarmId);
    const earliestBriefByMember = new Map<string, string>();
    for (const row of briefRows) {
      const mentions = z.array(z.string()).parse(JSON.parse(asString(row.mentions_json)));
      const body = asString(row.body);
      for (const target of mentions) {
        if (!earliestBriefByMember.has(target)) {
          earliestBriefByMember.set(target, body);
        }
      }
    }

    let coordinatorBrief: string | null = excerptText(swarm.goal, 200);
    if (!coordinatorBrief) {
      const explicitCoordinatorBrief = earliestBriefByMember.get(SWARM_COORDINATOR_NAME);
      if (explicitCoordinatorBrief) {
        coordinatorBrief = excerptText(explicitCoordinatorBrief, 200);
      } else {
        const firstMsg = this.db
          .prepare(
            `SELECT body FROM swarm_board_messages
             WHERE swarm_id = ?
             ORDER BY seq ASC
             LIMIT 1`,
          )
          .get(swarmId);
        coordinatorBrief = excerptText(firstMsg ? asNullableString(firstMsg.body) : null, 200);
      }
    }

    const memberSummaries: Record<string, SwarmMemberActivitySummary> = {};
    for (const member of members) {
      const activeWorkstream =
        swarm.overview.workstreams.find(
          (ws) =>
            !TERMINAL_WORKSTREAM_STATUSES.has(ws.status) &&
            (ws.owner === member.name ||
              (member.workspace_mode === 'worktree' && ws.checkout_id === member.checkout_id)),
        ) ?? null;

      memberSummaries[member.name] = {
        brief_excerpt:
          member.role === 'coordinator'
            ? coordinatorBrief
            : excerptText(earliestBriefByMember.get(member.name), 200),
        active_workstream_id: activeWorkstream?.id ?? null,
        active_workstream_title: activeWorkstream?.title ?? null,
        last_activity_at: member.updated_at,
      };
    }

    const runs = listSwarmTimelineRuns(this.db, swarmId, 500);
    return {
      swarm,
      members,
      member_summaries: memberSummaries,
      authorized_slots: authorizedSlots,
      active_loop_edges: activeLoopEdges,
      recent_messages: recentMessages,
      timeline_runs: runs,
      timeline_links: timelineLinks(runs, recentMessages, members),
      landings,
      schedules,
      watchdog,
      budget: computeSwarmBudgetSummary(swarm),
    };
  }

  spawnMembers(
    swarmId: string,
    callerName: string,
    input: SwarmSpawnInput,
    runtimeContext?: SwarmSpawnRuntimeContext,
  ): SwarmSpawnResult {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(callerName);
    const parsed = swarmSpawnInputSchema.parse(input);
    const requestHash = stableRequestHash({
      operation: 'spawn',
      swarm_id: swarmId,
      caller_name: callerName,
      input: parsed,
    });

    return this.transaction(() => {
      const existingIntent = this.findIntentInTx(swarmId, callerName, parsed.idempotency_key);
      if (existingIntent) {
        if (existingIntent.request_hash !== requestHash) {
          fail(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key "${parsed.idempotency_key}" was already used for a different request.`,
          );
        }
        const cached = JSON.parse(existingIntent.result_json) as Omit<SwarmSpawnResult, 'replayed'>;
        return { ...cached, replayed: true };
      }

      const swarm = this.getSwarm(swarmId);
      this.assertSwarmMutable(swarm);
      const caller = this.getMember(swarmId, callerName);

      if (caller.member_state === 'killed' || caller.member_state === 'killing') {
        fail('SCOPE_DENIED', `Killed member "${callerName}" cannot spawn new members.`);
      }
      if (caller.member_state === 'unknown') {
        fail('UNKNOWN_MEMBER_FENCED', `Fenced unknown member "${callerName}" cannot spawn.`);
      }
      if (caller.depth > 1) {
        fail('SCOPE_DENIED', 'Depth-2 helpers are forbidden from spawning sub-members.');
      }
      const childDepth = (caller.depth + 1) as SwarmMemberDepth;

      if (parsed.n !== undefined && parsed.tasks !== undefined) {
        fail('INVALID_REQUEST', 'Provide either "n" or "tasks", not both.');
      }

      if (
        swarmPermissionRank(parsed.permission) > swarmPermissionRank(caller.permission) ||
        swarmPermissionRank(parsed.permission) > swarmPermissionRank(swarm.permission_ceiling)
      ) {
        fail(
          'SCOPE_DENIED',
          `Requested permission "${parsed.permission}" exceeds caller ("${caller.permission}") or swarm ceiling ("${swarm.permission_ceiling}").`,
        );
      }

      if (parsed.permission === 'read_only' && parsed.workspace === 'worktree') {
        fail('INVALID_REQUEST', 'read_only members cannot allocate an independent worktree.');
      }

      let targetCheckoutMember: SwarmMemberRecord | null = null;
      if (parsed.workspace === 'target_checkout') {
        if (!parsed.target_checkout_id) {
          fail(
            'INVALID_REQUEST',
            'workspace="target_checkout" requires target_checkout_id to be specified.',
          );
        }
        const checkoutRow = this.db
          .prepare(
            `SELECT * FROM swarm_members
             WHERE swarm_id = ? AND checkout_id = ? AND workspace_mode != 'target_checkout'
             LIMIT 1`,
          )
          .get(swarmId, parsed.target_checkout_id);
        if (checkoutRow) {
          targetCheckoutMember = this.mapMemberRow(checkoutRow);
        } else {
          const activeLandingRow = this.db
            .prepare(
              `SELECT * FROM swarm_landings
               WHERE swarm_id = ?
                 AND staging_checkout_id = ?
                 AND status IN ('staging', 'conflict', 'verifying', 'held_for_user')
               ORDER BY updated_at DESC, rowid DESC
               LIMIT 1`,
            )
            .get(swarmId, parsed.target_checkout_id);
          if (!activeLandingRow) {
            fail(
              'INVALID_REQUEST',
              `target_checkout_id "${parsed.target_checkout_id}" does not belong to any member or active landing staging checkout in swarm "${swarmId}".`,
            );
          }
        }
      }

      if (parsed.context_mode === 'fork' && parsed.fork_from !== undefined) {
        this.getMember(swarmId, parsed.fork_from);
      }

      const specs = this.expandSpawnSpecs(parsed);
      for (const spec of specs) {
        if (spec.name === SWARM_COORDINATOR_NAME) {
          fail('SCOPE_DENIED', 'Member name "coordinator" is reserved.');
        }
        const validated = swarmMemberNameSchema.safeParse(spec.name);
        if (!validated.success) {
          fail(
            'INVALID_REQUEST',
            `Generated member name "${spec.name}" violates swarm member naming rules.`,
          );
        }
        if (
          this.db
            .prepare('SELECT 1 FROM swarm_members WHERE swarm_id = ? AND name = ?')
            .get(swarmId, spec.name)
        ) {
          fail('VERSION_CONFLICT', `Member "${spec.name}" already exists in swarm "${swarmId}".`);
        }
      }

      let agentProfileId = caller.agent_profile_id;
      let provider = caller.provider;
      let nodeId = caller.node_id;
      let model = parsed.model !== undefined ? parsed.model : caller.model;
      let modelProvider = caller.model_provider ?? null;
      let reasoningEffort =
        parsed.reasoning_effort !== undefined ? parsed.reasoning_effort : caller.reasoning_effort;
      let origin: SwarmMemberRecord['origin'] = 'autonomous_spawn';

      if (parsed.authorized_slot_id !== undefined) {
        if (caller.depth !== 0) {
          fail(
            'SCOPE_DENIED',
            'Only the Coordinator (depth=0) may spawn members using an authorized_slot_id.',
          );
        }
        const slot = this.getAuthorizedSlot(swarmId, parsed.authorized_slot_id);
        if (slot.max_instances <= 0) {
          fail('SCOPE_DENIED', `Authorized slot "${slot.slot_id}" is retired.`);
        }
        if (parsed.model !== undefined && parsed.model !== slot.model) {
          fail(
            'SCOPE_DENIED',
            `Initial model for authorized slot "${slot.slot_id}" is locked to "${slot.model ?? 'default'}".`,
          );
        }
        if (
          parsed.reasoning_effort !== undefined &&
          parsed.reasoning_effort !== slot.reasoning_effort
        ) {
          fail(
            'SCOPE_DENIED',
            `Initial reasoning_effort for authorized slot "${slot.slot_id}" is locked to "${slot.reasoning_effort ?? 'default'}".`,
          );
        }

        this.db
          .prepare(
            `UPDATE swarm_authorized_slots SET spawned_count = spawned_count + ? WHERE slot_id = ?`,
          )
          .run(specs.length, slot.slot_id);

        agentProfileId = slot.agent_profile_id;
        provider = slot.provider;
        nodeId = slot.node_id;
        model = slot.model;
        modelProvider = slot.model_provider ?? null;
        reasoningEffort = slot.reasoning_effort;
        origin = 'user_specified';
      }

      const now = this.now();
      const createdMembers: SwarmMemberRecord[] = [];
      const briefMessages: SwarmBoardMessage[] = [];
      let spawnedWakeCount = 0;

      for (let index = 0; index < specs.length; index += 1) {
        const spec = specs[index]!;
        const resolved = runtimeContext?.resolveMember?.({
          swarm,
          caller,
          name: spec.name,
          index,
          total: specs.length,
          provider,
          workspace: parsed.workspace,
          target_checkout_id: parsed.target_checkout_id,
        });

        const memberId = resolved?.member_id ?? this.nextId('smem');
        const conversationId = resolved?.conversation_id ?? this.nextId('sconv');
        let checkoutId: string;
        let physicalCheckoutKey: string | null;

        if (parsed.workspace === 'target_checkout') {
          checkoutId = resolved?.checkout_id ?? parsed.target_checkout_id!;
          physicalCheckoutKey =
            resolved?.physical_checkout_key !== undefined
              ? resolved.physical_checkout_key
              : (targetCheckoutMember?.physical_checkout_key ?? null);
        } else if (parsed.workspace === 'inherit') {
          checkoutId = resolved?.checkout_id ?? caller.checkout_id;
          physicalCheckoutKey =
            resolved?.physical_checkout_key !== undefined
              ? resolved.physical_checkout_key
              : caller.physical_checkout_key;
        } else {
          checkoutId = resolved?.checkout_id ?? this.nextId('wt');
          physicalCheckoutKey = resolved?.physical_checkout_key ?? null;
        }

        const ephemeralDshHome = resolved?.ephemeral_dsh_home ?? null;
        const nativeSessionId = resolved?.native_session_id ?? null;

        this.db
          .prepare(
            `INSERT INTO swarm_members (
              swarm_id, name, member_id, role, depth, spawned_by, origin,
              agent_profile_id, provider, node_id, model, model_provider, reasoning_effort,
              permission, workspace_mode, checkout_id, physical_checkout_key,
              ephemeral_dsh_home, member_epoch, conversation_id, native_session_id,
              active_session_id, active_grant_id, member_state, runtime_state,
              delivered_seq, acked_seq, pending_wake_seq, verified_tree_oid,
              last_error_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            swarmId,
            spec.name,
            memberId,
            'worker',
            childDepth,
            callerName,
            origin,
            agentProfileId,
            provider,
            nodeId,
            model,
            modelProvider,
            reasoningEffort,
            parsed.permission,
            parsed.workspace,
            checkoutId,
            physicalCheckoutKey,
            ephemeralDshHome,
            1,
            conversationId,
            nativeSessionId,
            null,
            null,
            'spawning',
            'cold',
            0,
            0,
            0,
            null,
            null,
            now,
            now,
          );

        if (parsed.authorized_slot_id)
          this.db.prepare('INSERT INTO swarm_worker_slots(member_id,slot_id) VALUES(?,?)')
            .run(memberId, parsed.authorized_slot_id);
        const briefIdemKey = this.makeSpawnBriefIdempotencyKey(parsed.idempotency_key, index);
        const briefArtifactIds = [...new Set(parsed.artifact_ids ?? [])];
        const postResult = this.appendBoardMessageInTx(swarmId, callerName, {
          idempotency_key: briefIdemKey,
          kind: 'brief',
          body: spec.brief,
          mentions: [spec.name],
          priority: 'normal',
          artifact_ids: briefArtifactIds,
          evidence_op_ids: [],
        });

        const queuedBriefReceipt = postResult.receipts.find(
          (receipt) =>
            receipt.target_name === spec.name &&
            receipt.status === 'queued' &&
            receipt.wake_seq !== undefined,
        );
        if (queuedBriefReceipt?.wake_seq !== undefined) {
          spawnedWakeCount += 1;
          this.markMemberWakeCountedInTx(swarmId, spec.name, queuedBriefReceipt.wake_seq);
        }

        briefMessages.push(postResult.message);
        createdMembers.push(this.getMember(swarmId, spec.name));
      }

      const enrolledWorkers = this.countEnrolledWorkers(swarmId);
      const recalculatedLimit = swarm.wake_limit_mode !== 'adaptive' ? swarm.epoch_wake_limit : Math.max(
        swarm.epoch_wake_limit,
        adaptiveEpochWakeLimit(enrolledWorkers),
      );
      this.db
        .prepare(
          `UPDATE swarms
           SET epoch_wake_limit = ?,
               epoch_wake_count = epoch_wake_count + ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(recalculatedLimit, spawnedWakeCount, now, swarmId);

      const resultPayload = {
        members: createdMembers,
        brief_messages: briefMessages,
        epoch_wake_limit: recalculatedLimit,
      };
      this.recordIntentInTx(
        swarmId,
        callerName,
        parsed.idempotency_key,
        'spawn',
        requestHash,
        resultPayload,
        now,
      );

      return { ...resultPayload, replayed: false };
    });
  }

  updateMemberState(
    swarmId: string,
    name: string,
    patch: SwarmMemberStatePatch,
  ): SwarmMemberRecord {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(name);
    const parsed = swarmMemberStatePatchSchema.parse(patch);

    return this.transaction(() => {
      this.getSwarm(swarmId);
      const member = this.getMember(swarmId, name);

      if (parsed.member_state === 'waiting_for_user' && member.depth !== 0) {
        fail(
          'SCOPE_DENIED',
          'Only the Coordinator (depth=0) is allowed to enter waiting_for_user state.',
        );
      }

      const sets: string[] = [];
      const values: SQLOutputValue[] = [];
      const assign = (column: string, value: SQLOutputValue) => {
        sets.push(`${column} = ?`);
        values.push(value);
      };

      if (parsed.member_state !== undefined) assign('member_state', parsed.member_state);
      if (parsed.runtime_state !== undefined) assign('runtime_state', parsed.runtime_state);
      if (parsed.agent_profile_id !== undefined) {
        assign('agent_profile_id', parsed.agent_profile_id);
      }
      if (parsed.provider !== undefined) assign('provider', parsed.provider);
      if (parsed.node_id !== undefined) assign('node_id', parsed.node_id);
      if (parsed.model !== undefined) assign('model', parsed.model);
      if (parsed.model_provider !== undefined) assign('model_provider', parsed.model_provider);
      if (parsed.reasoning_effort !== undefined) {
        assign('reasoning_effort', parsed.reasoning_effort);
      }
      if (parsed.pending_model_switch !== undefined) {
        assign(
          'pending_model_switch_json',
          parsed.pending_model_switch === null ? null : JSON.stringify(parsed.pending_model_switch),
        );
      }
      if (parsed.checkout_id !== undefined) assign('checkout_id', parsed.checkout_id);
      if (parsed.physical_checkout_key !== undefined) {
        assign('physical_checkout_key', parsed.physical_checkout_key);
      }
      if (parsed.ephemeral_dsh_home !== undefined) {
        assign('ephemeral_dsh_home', parsed.ephemeral_dsh_home);
      }
      if (parsed.member_epoch !== undefined) assign('member_epoch', parsed.member_epoch);
      if (parsed.native_session_id !== undefined) {
        assign('native_session_id', parsed.native_session_id);
      }
      if (parsed.active_session_id !== undefined) {
        assign('active_session_id', parsed.active_session_id);
      }
      if (parsed.active_grant_id !== undefined) assign('active_grant_id', parsed.active_grant_id);
      if (parsed.delivered_seq !== undefined) assign('delivered_seq', parsed.delivered_seq);
      if (parsed.acked_seq !== undefined) assign('acked_seq', parsed.acked_seq);
      if (parsed.pending_wake_seq !== undefined) {
        assign('pending_wake_seq', parsed.pending_wake_seq);
      }
      if (parsed.verified_tree_oid !== undefined) {
        assign('verified_tree_oid', parsed.verified_tree_oid);
      }
      if (parsed.last_error !== undefined) {
        assign('last_error_json', parsed.last_error === null ? null : JSON.stringify(parsed.last_error));
      }

      if (sets.length === 0) return member;

      const now = this.now();
      assign('updated_at', now);
      values.push(swarmId, name);
      this.db
        .prepare(`UPDATE swarm_members SET ${sets.join(', ')} WHERE swarm_id = ? AND name = ?`)
        .run(...values);
      return this.getMember(swarmId, name);
    });
  }

  setMemberVerifiedTreeOid(
    swarmId: string,
    memberName: string,
    treeOid: string | null,
  ): SwarmMemberRecord {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(memberName);
    const parsedTreeOid =
      treeOid === null ? null : z.string().trim().min(1).max(128).parse(treeOid);
    return this.transaction(() => {
      this.getSwarm(swarmId);
      this.getMember(swarmId, memberName);
      const now = this.now();
      this.db
        .prepare(
          `UPDATE swarm_members
           SET verified_tree_oid = ?, updated_at = ?
           WHERE swarm_id = ? AND name = ?`,
        )
        .run(parsedTreeOid, now, swarmId, memberName);
      return this.getMember(swarmId, memberName);
    });
  }

  killMember(
    swarmId: string,
    callerName: string | null,
    targetName: string,
    input: SwarmKillInput,
  ): SwarmKillResult {
    id.parse(swarmId);
    if (callerName !== null) swarmMemberNameSchema.parse(callerName);
    swarmMemberNameSchema.parse(targetName);
    const parsed = swarmKillInputSchema.parse(input);
    const intentCaller = callerName ?? '__owner__';
    const requestHash = stableRequestHash({
      operation: 'kill',
      swarm_id: swarmId,
      caller_name: intentCaller,
      target_name: targetName,
      worktree_action: parsed.worktree_action,
    });

    return this.transaction(() => {
      const existingIntent = this.findIntentInTx(swarmId, intentCaller, parsed.idempotency_key);
      if (existingIntent) {
        if (existingIntent.request_hash !== requestHash) {
          fail(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key "${parsed.idempotency_key}" was already used for a different request.`,
          );
        }
        const cached = JSON.parse(existingIntent.result_json) as Omit<SwarmKillResult, 'replayed'>;
        return { ...cached, replayed: true };
      }

      this.getSwarm(swarmId);
      if (callerName !== null) {
        const caller = this.getMember(swarmId, callerName);
        if (caller.member_state === 'killed' || caller.member_state === 'killing') {
          fail('SCOPE_DENIED', `Killed member "${callerName}" cannot kill other members.`);
        }
        if (caller.member_state === 'unknown') {
          fail(
            'UNKNOWN_MEMBER_FENCED',
            `Fenced unknown member "${callerName}" cannot manage members.`,
          );
        }
      }

      const target = this.getMember(swarmId, targetName);
      if (target.name === SWARM_COORDINATOR_NAME || target.role === 'coordinator') {
        fail('SCOPE_DENIED', 'The Coordinator cannot be killed; use swarm shutdown instead.');
      }
      if (callerName !== null && !this.canManage(callerName, target)) {
        fail(
          'SCOPE_DENIED',
          `Member "${callerName}" is not permitted to kill "${targetName}".`,
        );
      }
      if (target.member_state === 'unknown') {
        fail(
          'UNKNOWN_MEMBER_FENCED',
          `Member "${targetName}" is in unknown state and fenced; reconcile before killing.`,
        );
      }
      if (
        target.workspace_mode === 'worktree' &&
        parsed.has_unlanded_changes &&
        parsed.worktree_action === 'require_landed'
      ) {
        fail(
          'UNLANDED_WORKTREE_CHANGES',
          `Member "${targetName}" has unlanded changes in worktree "${target.checkout_id}". Land them first or pass worktree_action="keep_branch" or "force_discard".`,
        );
      }

      const now = this.now();
      // Non-cascading: ONLY transition targetName to killed; never touch rows spawned_by targetName.
      this.db
        .prepare(
          `UPDATE swarm_members
           SET member_state = 'killed',
               runtime_state = 'cold',
               active_session_id = NULL,
               active_grant_id = NULL,
               updated_at = ?
           WHERE swarm_id = ? AND name = ?`,
        )
        .run(now, swarmId, targetName);
      this.schedules.deactivate(swarmId, 'member_killed', Date.parse(now) || this.nowMs(), targetName);

      const orphanedChildren = this.db
        .prepare(
          `SELECT name FROM swarm_members
           WHERE swarm_id = ? AND spawned_by = ? AND member_state != 'killed'
           ORDER BY name ASC`,
        )
        .all(swarmId, targetName)
        .map((row) => asString(row.name));

      const updatedTarget = this.getMember(swarmId, targetName);
      const payload = {
        member: updatedTarget,
        worktree_action: parsed.worktree_action,
        orphaned_children: orphanedChildren,
      };
      this.recordIntentInTx(
        swarmId,
        intentCaller,
        parsed.idempotency_key,
        'kill',
        requestHash,
        payload,
        now,
      );

      return { ...payload, replayed: false };
    });
  }

  findBoardMessageByIdempotency(
    swarmId: string,
    senderName: string | null,
    idempotencyKey: string,
  ): SwarmBoardMessage | null {
    id.parse(swarmId);
    if (senderName !== null) swarmMemberNameSchema.parse(senderName);
    id.parse(idempotencyKey);
    const row = this.db
      .prepare(
        `SELECT * FROM swarm_board_messages
         WHERE swarm_id = ?
           AND ((? IS NULL AND sender_name IS NULL) OR sender_name = ?)
           AND idempotency_key = ?`,
      )
      .get(swarmId, senderName, senderName, idempotencyKey);
    return row ? this.mapBoardMessageRow(row) : null;
  }

  appendBoardMessage(
    swarmId: string,
    senderName: string | null,
    input: SwarmBoardPostInput,
    options?: SwarmAppendMessageOptions,
  ): SwarmAppendMessageResult {
    id.parse(swarmId);
    if (senderName !== null) swarmMemberNameSchema.parse(senderName);
    if (typeof input.body === 'string' && input.body.length > SWARM_MAX_BODY_CHARS) {
      fail(
        'INVALID_REQUEST',
        `Board message body exceeds maximum length of ${SWARM_MAX_BODY_CHARS} characters.`,
      );
    }
    const parsed = swarmBoardPostInputSchema.parse(input);

    return this.transaction(() =>
      this.appendBoardMessageInTx(swarmId, senderName, parsed, options),
    );
  }

  readBoardMessages(swarmId: string, query: SwarmBoardReadQuery = {}): SwarmReadBoardResult {
    id.parse(swarmId);
    const parsed = swarmBoardReadQuerySchema.parse(query);
    if (parsed.mentions_me && !parsed.viewer_name) {
      fail('INVALID_REQUEST', 'viewer_name is required when mentions_me=true.');
    }

    const swarm = this.getSwarm(swarmId);
    const clauses: string[] = ['swarm_id = ?'];
    const params: SQLOutputValue[] = [swarmId];

    if (parsed.from_seq !== undefined) {
      clauses.push('seq >= ?');
      params.push(parsed.from_seq);
    }
    if (parsed.after_seq !== undefined) {
      clauses.push('seq > ?');
      params.push(parsed.after_seq);
    }
    if (parsed.to_seq !== undefined) {
      clauses.push('seq <= ?');
      params.push(parsed.to_seq);
    }
    if (parsed.sender !== undefined) {
      clauses.push('sender_name = ?');
      params.push(parsed.sender);
    }

    const allCandidateRows = this.db
      .prepare(`SELECT * FROM swarm_board_messages WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`)
      .all(...params);

    let messages = allCandidateRows.map((row) => this.mapBoardMessageRow(row));
    if (parsed.mentions_me && parsed.viewer_name) {
      const viewer = parsed.viewer_name;
      messages = messages.filter(
        (msg) =>
          msg.sender_name !== viewer &&
          (msg.mentions.includes(viewer) || msg.mentions.includes('all')),
      );
    }

    const hasMore = messages.length > parsed.limit;
    const sliced = hasMore ? messages.slice(0, parsed.limit) : messages;

    return {
      messages: sliced,
      board_head_seq: swarm.board_head_seq,
      has_more: hasMore,
    };
  }

  advanceDeliveredSeq(swarmId: string, memberName: string, seq: number): SwarmMemberRecord {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(memberName);
    const parsedSeq = z.number().int().min(0).parse(seq);

    return this.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      const member = this.getMember(swarmId, memberName);
      const clamped = Math.min(parsedSeq, swarm.board_head_seq);
      const nextDelivered = Math.max(member.delivered_seq, clamped);
      if (nextDelivered === member.delivered_seq) return member;
      this.db
        .prepare(
          'UPDATE swarm_members SET delivered_seq = ?, updated_at = ? WHERE swarm_id = ? AND name = ?',
        )
        .run(nextDelivered, this.now(), swarmId, memberName);
      return this.getMember(swarmId, memberName);
    });
  }

  advanceAckedSeq(swarmId: string, memberName: string, seq: number): SwarmMemberRecord {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(memberName);
    const parsedSeq = z.number().int().min(0).parse(seq);

    return this.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      const member = this.getMember(swarmId, memberName);
      const clamped = Math.min(parsedSeq, swarm.board_head_seq);
      const nextAcked = Math.max(member.acked_seq, clamped);
      if (nextAcked === member.acked_seq) return member;
      this.db
        .prepare(
          'UPDATE swarm_members SET acked_seq = ?, updated_at = ? WHERE swarm_id = ? AND name = ?',
        )
        .run(nextAcked, this.now(), swarmId, memberName);
      return this.getMember(swarmId, memberName);
    });
  }

  updateOverview(
    swarmId: string,
    callerName: string,
    patch: SwarmOverviewUpdateInput,
  ): SwarmRecord {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(callerName);
    const parsed = swarmOverviewUpdateSchema.parse(patch);
    const requestHash = stableRequestHash({
      operation: 'overview_update',
      swarm_id: swarmId,
      caller_name: callerName,
      patch: parsed,
    });

    return this.transaction(() => {
      const existingIntent = this.findIntentInTx(swarmId, callerName, parsed.idempotency_key);
      if (existingIntent) {
        if (existingIntent.request_hash !== requestHash) {
          fail(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key "${parsed.idempotency_key}" was already used for a different overview update.`,
          );
        }
        return this.getSwarm(swarmId);
      }

      const swarm = this.getSwarm(swarmId);
      this.assertSwarmMutable(swarm);
      const caller = this.getMember(swarmId, callerName);
      if (caller.depth !== 0) {
        fail('SCOPE_DENIED', 'Only the Coordinator (depth=0) may update the swarm overview.');
      }

      const nextOverview = swarmOverviewSchema.parse({
        goal: parsed.goal !== undefined ? parsed.goal : swarm.overview.goal,
        workstreams:
          parsed.workstreams !== undefined ? parsed.workstreams : swarm.overview.workstreams,
        decisions: parsed.decisions !== undefined ? parsed.decisions : swarm.overview.decisions,
      });
      const nextTitle = parsed.title !== undefined ? parsed.title : swarm.title;
      const nextGoal = parsed.goal !== undefined ? parsed.goal : swarm.goal;
      const now = this.now();

      this.db
        .prepare(
          `UPDATE swarms
           SET title = ?, goal = ?, overview_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nextTitle, nextGoal, JSON.stringify(nextOverview), now, swarmId);

      const updated = this.getSwarm(swarmId);
      this.recordIntentInTx(
        swarmId,
        callerName,
        parsed.idempotency_key,
        'overview_update',
        requestHash,
        { overview: nextOverview, title: nextTitle },
        now,
      );
      return updated;
    });
  }

  openNewEpoch(swarmId: string, extraBudget?: number): SwarmRecord {
    id.parse(swarmId);
    const parsedExtra =
      extraBudget !== undefined ? z.number().int().min(0).max(500).parse(extraBudget) : 0;

    return this.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      this.assertSwarmMutable(swarm);
      const enrolledWorkers = this.countEnrolledWorkers(swarmId);
      const nextLimit = (swarm.wake_limit_mode === 'adaptive' ? adaptiveEpochWakeLimit(enrolledWorkers) : swarm.epoch_wake_limit) + parsedExtra;
      const nextEpoch = swarm.epoch + 1;
      const nextStatus: SwarmStatus =
        swarm.status === 'needs_attention' &&
        swarm.attention_reason === 'EPOCH_WAKE_BUDGET_EXHAUSTED'
          ? 'active'
          : swarm.status;
      const nextAttention =
        swarm.status === 'needs_attention' &&
        swarm.attention_reason === 'EPOCH_WAKE_BUDGET_EXHAUSTED'
          ? null
          : swarm.attention_reason;

      const now = this.now();
      this.db
        .prepare(
          `UPDATE swarms
           SET epoch = ?,
               epoch_wake_count = 0,
               epoch_wake_limit = ?,
               status = ?,
               attention_reason = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(nextEpoch, nextLimit, nextStatus, nextAttention, now, swarmId);

      // Opening a new epoch represents an explicit owner action; unblock @coordinator from
      // waiting_for_user standby so the new directive or pending wakes can dispatch cleanly.
      if (nextStatus === 'active') {
        this.db
          .prepare(
            `UPDATE swarm_members
             SET member_state = 'queued',
                 updated_at = ?
             WHERE swarm_id = ? AND name = ? AND member_state = 'waiting_for_user'`,
          )
          .run(now, swarmId, SWARM_COORDINATOR_NAME);
      }

      // Clear stale watchdog stall state from the prior epoch.
      this.db
        .prepare(
          `UPDATE swarm_watchdog_state
           SET last_stall_fingerprint = NULL,
               last_nudge_at = NULL,
               unresolved_stall = 0
           WHERE swarm_id = ?`,
        )
        .run(swarmId);

      return this.getSwarm(swarmId);
    });
  }

  refillBudget(swarmId: string, extraWakes: number): SwarmRecord {
    id.parse(swarmId);
    const parsedExtra = z.number().int().min(1).max(500).parse(extraWakes);

    return this.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      this.assertSwarmMutable(swarm);
      const nextLimit = swarm.epoch_wake_limit + parsedExtra;
      const shouldClearAttention =
        swarm.status === 'needs_attention' &&
        swarm.attention_reason === 'EPOCH_WAKE_BUDGET_EXHAUSTED' &&
        swarm.epoch_wake_count < nextLimit;

      this.db
        .prepare(
          `UPDATE swarms
           SET epoch_wake_limit = ?,
               status = ?,
               attention_reason = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextLimit,
          shouldClearAttention ? 'active' : swarm.status,
          shouldClearAttention ? null : swarm.attention_reason,
          this.now(),
          swarmId,
        );

      return this.getSwarm(swarmId);
    });
  }

  setBudgetMode(
    swarmId: string,
    mode: SwarmWakeLimitMode,
    fixedLimit?: number,
  ): SwarmRecord {
    id.parse(swarmId);
    const parsedMode = swarmWakeLimitModeSchema.parse(mode);
    const parsedFixed =
      fixedLimit !== undefined ? z.number().int().min(1).max(10000).parse(fixedLimit) : undefined;

    return this.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      this.assertSwarmMutable(swarm);
      const activeWorkers = this.countEnrolledWorkers(swarmId);
      const nextLimit =
        parsedMode === 'fixed'
          ? (parsedFixed ?? swarm.epoch_wake_limit)
          : parsedMode === 'adaptive'
            ? Math.max(swarm.epoch_wake_limit, adaptiveEpochWakeLimit(activeWorkers))
            : swarm.epoch_wake_limit;
      const shouldClearAttention =
        swarm.status === 'needs_attention' &&
        swarm.attention_reason === 'EPOCH_WAKE_BUDGET_EXHAUSTED' &&
        (parsedMode === 'unlimited' || swarm.epoch_wake_count < nextLimit);

      this.db
        .prepare(
          `UPDATE swarms
           SET wake_limit_mode = ?,
               epoch_wake_limit = ?,
               status = ?,
               attention_reason = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          parsedMode,
          nextLimit,
          shouldClearAttention ? 'active' : swarm.status,
          shouldClearAttention ? null : swarm.attention_reason,
          this.now(),
          swarmId,
        );
      return this.getSwarm(swarmId);
    });
  }

  setBootstrapGrantId(swarmId: string, grantId: string | null): SwarmRecord {
    id.parse(swarmId);
    if (grantId !== null) id.parse(grantId);
    return this.transaction(() => {
      this.getSwarm(swarmId);
      this.db
        .prepare('UPDATE swarms SET bootstrap_grant_id = ?, updated_at = ? WHERE id = ?')
        .run(grantId, this.now(), swarmId);
      return this.getSwarm(swarmId);
    });
  }

  findSwarmByBootstrapGrantId(grantId: string): SwarmRecord | null {
    id.parse(grantId);
    const row = this.db
      .prepare('SELECT * FROM swarms WHERE bootstrap_grant_id = ? LIMIT 1')
      .get(grantId);
    return row ? this.mapSwarmRow(row as SqlRow) : null;
  }

  findActiveSwarmForConversation(hostConversationId: string): SwarmRecord | null {
    id.parse(hostConversationId);
    const row = this.db
      .prepare(
        `SELECT * FROM swarms
         WHERE host_conversation_id = ?
           AND status IN ('active', 'paused', 'needs_attention')
         LIMIT 1`,
      )
      .get(hostConversationId);
    return row ? this.mapSwarmRow(row as SqlRow) : null;
  }

  incrementEpochWakeCount(swarmId: string, delta = 1): SwarmRecord {
    id.parse(swarmId);
    const parsedDelta = z.number().int().min(0).parse(delta);
    if (parsedDelta === 0) return this.getSwarm(swarmId);

    return this.transaction(() => {
      this.getSwarm(swarmId);
      this.db
        .prepare(
          'UPDATE swarms SET epoch_wake_count = epoch_wake_count + ?, updated_at = ? WHERE id = ?',
        )
        .run(parsedDelta, this.now(), swarmId);
      return this.getSwarm(swarmId);
    });
  }

  /**
   * Mark a member's wake up through `wakeSeq` as already accounted for in the current epoch
   * (either counted at queue/spawn time or exempt as user/system-origin) so subsequent turn
   * dispatch never double-counts it.
   */
  markMemberWakeCounted(swarmId: string, memberName: string, wakeSeq: number): void {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(memberName);
    const parsedSeq = z.number().int().min(0).parse(wakeSeq);
    this.transaction(() => {
      this.getMember(swarmId, memberName);
      this.markMemberWakeCountedInTx(swarmId, memberName, parsedSeq);
    });
  }

  /**
   * Account for an actually dispatched turn wake (such as a coalesced `deferred_working` follow-up
   * turn) without double-counting wakes already charged by `spawnMembers` or `SwarmBoardRouter`,
   * and without charging user-origin turns (`options.isUserOrigin === true`).
   */
  recordDispatchedTurnWake(
    swarmId: string,
    memberName: string,
    options?: SwarmRecordDispatchedTurnWakeOptions,
  ): SwarmRecord {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(memberName);

    return this.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      const row = this.db
        .prepare(
          `SELECT pending_wake_seq, wake_counted_seq
           FROM swarm_members
           WHERE swarm_id = ? AND name = ?`,
        )
        .get(swarmId, memberName);
      if (!row) {
        fail('NOT_FOUND', `Member "${memberName}" not found in swarm "${swarmId}".`);
      }
      const pendingWakeSeq = asNumber(row.pending_wake_seq);
      const wakeCountedSeq = asNumber(row.wake_counted_seq);

      if (options?.isUserOrigin === true) {
        if (pendingWakeSeq > wakeCountedSeq) {
          this.markMemberWakeCountedInTx(swarmId, memberName, pendingWakeSeq);
        }
        return swarm;
      }

      if (options?.force === true || pendingWakeSeq > wakeCountedSeq) {
        if (pendingWakeSeq > wakeCountedSeq) {
          this.markMemberWakeCountedInTx(swarmId, memberName, pendingWakeSeq);
        }
        this.db
          .prepare(
            'UPDATE swarms SET epoch_wake_count = epoch_wake_count + 1, updated_at = ? WHERE id = ?',
          )
          .run(this.now(), swarmId);
        return this.getSwarm(swarmId);
      }

      return swarm;
    });
  }

  setSwarmAttention(swarmId: string, reason: string): SwarmRecord {
    id.parse(swarmId);
    const parsedReason = z.string().trim().min(1).max(500).parse(reason);

    return this.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      this.assertSwarmMutable(swarm);
      this.db
        .prepare(
          `UPDATE swarms
           SET status = 'needs_attention', attention_reason = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(parsedReason, this.now(), swarmId);
      this.schedules.pauseSwarm(swarmId, this.nowMs());
      return this.getSwarm(swarmId);
    });
  }

  pauseSwarm(swarmId: string, reason?: string): SwarmRecord {
    id.parse(swarmId);
    const parsedReason =
      reason !== undefined ? z.string().trim().min(1).max(1000).parse(reason) : null;

    return this.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      this.assertSwarmMutable(swarm);
      this.db
        .prepare(
          `UPDATE swarms
           SET status = 'paused', attention_reason = COALESCE(?, attention_reason), updated_at = ?
           WHERE id = ?`,
        )
        .run(parsedReason, this.now(), swarmId);
      this.schedules.pauseSwarm(swarmId, this.nowMs());
      return this.getSwarm(swarmId);
    });
  }

  resumeSwarm(
    swarmId: string,
    options: { open_new_epoch?: boolean; extra_budget?: number } = {},
  ): SwarmRecord {
    id.parse(swarmId);
    return this.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      this.assertSwarmMutable(swarm);
      this.db
        .prepare(
          `UPDATE swarms
           SET status = 'active', attention_reason = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(this.now(), swarmId);
      this.schedules.resumeSwarm(swarmId, this.nowMs());
      if (options.open_new_epoch) {
        return this.openNewEpoch(swarmId, options.extra_budget);
      }
      if (options.extra_budget !== undefined && options.extra_budget > 0) {
        return this.refillBudget(swarmId, options.extra_budget);
      }
      return this.getSwarm(swarmId);
    });
  }

  shutdownSwarm(
    swarmId: string,
    options: { reason?: string; status?: 'shutdown' | 'cancelled' | 'completed' } = {},
  ): SwarmRecord {
    id.parse(swarmId);
    const finalStatus = options.status ?? 'shutdown';
    const parsedReason =
      options.reason !== undefined ? z.string().trim().min(1).max(1000).parse(options.reason) : null;

    return this.transaction(() => {
      const swarm = this.getSwarm(swarmId);
      const now = this.now();
      this.db
        .prepare(
          `UPDATE swarms
           SET status = ?, attention_reason = COALESCE(?, attention_reason), updated_at = ?
           WHERE id = ?`,
        )
        .run(finalStatus, parsedReason, now, swarm.id);

      this.db
        .prepare(
          `UPDATE swarm_members
           SET member_state = CASE
                 WHEN member_state IN ('killed', 'unknown') THEN member_state
                 ELSE 'stopped'
               END,
               runtime_state = 'cold',
               active_session_id = NULL,
               active_grant_id = NULL,
               updated_at = ?
           WHERE swarm_id = ?`,
        )
        .run(now, swarm.id);
      this.schedules.deactivate(swarm.id, 'swarm_closed', Date.parse(now) || this.nowMs());

      return this.getSwarm(swarm.id);
    });
  }

  reconcileUnknownMember(
    swarmId: string,
    memberName: string,
    resolution: 'stopped' | 'failed' | 'killed',
    note?: string,
  ): SwarmMemberRecord {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(memberName);
    const parsedNote =
      note !== undefined ? z.string().trim().max(2000).parse(note) : undefined;

    return this.transaction(() => {
      this.getSwarm(swarmId);
      const member = this.getMember(swarmId, memberName);
      if (member.member_state !== 'unknown') {
        fail(
          'CONFLICT',
          `Member "${memberName}" is in state "${member.member_state}", not "unknown".`,
        );
      }
      if (resolution === 'killed' && member.role === 'coordinator') {
        fail('SCOPE_DENIED', 'The Coordinator cannot be killed during unknown reconciliation.');
      }
      const nextError =
        parsedNote !== undefined && parsedNote.length > 0
          ? { ...(member.last_error ?? {}), reconciliation_note: parsedNote }
          : member.last_error;

      this.db
        .prepare(
          `UPDATE swarm_members
           SET member_state = ?,
               runtime_state = 'cold',
               active_session_id = NULL,
               active_grant_id = NULL,
               last_error_json = ?,
               updated_at = ?
           WHERE swarm_id = ? AND name = ?`,
        )
        .run(
          resolution,
          nextError === null ? null : JSON.stringify(nextError),
          this.now(),
          swarmId,
          memberName,
        );
      return this.getMember(swarmId, memberName);
    });
  }

  getLoopEdge(swarmId: string, epoch: number, pairKey: string): SwarmLoopEdge | null {
    id.parse(swarmId);
    const parsedEpoch = z.number().int().min(1).parse(epoch);
    const row = this.db
      .prepare('SELECT * FROM swarm_loop_edges WHERE swarm_id = ? AND epoch = ? AND pair_key = ?')
      .get(swarmId, parsedEpoch, pairKey);
    return row ? this.mapLoopEdgeRow(row) : null;
  }

  listLoopEdges(swarmId: string, epoch?: number): SwarmLoopEdge[] {
    id.parse(swarmId);
    if (epoch !== undefined) {
      const parsedEpoch = z.number().int().min(1).parse(epoch);
      return this.db
        .prepare(
          'SELECT * FROM swarm_loop_edges WHERE swarm_id = ? AND epoch = ? ORDER BY pair_key ASC',
        )
        .all(swarmId, parsedEpoch)
        .map((row) => this.mapLoopEdgeRow(row));
    }
    return this.db
      .prepare('SELECT * FROM swarm_loop_edges WHERE swarm_id = ? ORDER BY epoch ASC, pair_key ASC')
      .all(swarmId)
      .map((row) => this.mapLoopEdgeRow(row));
  }

  upsertLoopEdge(
    swarmId: string,
    epoch: number,
    pairKey: string,
    patch: SwarmLoopEdgePatch,
  ): SwarmLoopEdge {
    id.parse(swarmId);
    const parsedEpoch = z.number().int().min(1).parse(epoch);
    const parsedKey = z.string().trim().min(1).max(160).parse(pairKey);

    return this.transaction(() => {
      this.getSwarm(swarmId);
      const now = this.now();
      this.db
        .prepare(
          `INSERT INTO swarm_loop_edges (
            swarm_id, epoch, pair_key, text_only_streak, total_pair_hops, paused, pause_reason, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(swarm_id, epoch, pair_key) DO UPDATE SET
            text_only_streak = excluded.text_only_streak,
            total_pair_hops = excluded.total_pair_hops,
            paused = excluded.paused,
            pause_reason = excluded.pause_reason,
            updated_at = excluded.updated_at`,
        )
        .run(
          swarmId,
          parsedEpoch,
          parsedKey,
          Math.max(0, Math.floor(patch.text_only_streak)),
          Math.max(0, Math.floor(patch.total_pair_hops)),
          patch.paused ? 1 : 0,
          patch.pause_reason,
          now,
        );
      return this.getLoopEdge(swarmId, parsedEpoch, parsedKey)!;
    });
  }

  resetLoopEdge(swarmId: string, epoch: number, pairKey: string): SwarmLoopEdge | null {
    id.parse(swarmId);
    const parsedEpoch = z.number().int().min(1).parse(epoch);
    const parsedKey = z.string().trim().min(1).max(160).parse(pairKey);

    return this.transaction(() => {
      const existing = this.getLoopEdge(swarmId, parsedEpoch, parsedKey);
      if (!existing) return null;
      return this.upsertLoopEdge(swarmId, parsedEpoch, parsedKey, {
        text_only_streak: 0,
        total_pair_hops: 0,
        paused: false,
        pause_reason: null,
      });
    });
  }

  recordTurnOscillation(
    swarmId: string,
    memberName: string,
    record: SwarmOscillationInput,
  ): SwarmOscillationRecord {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(memberName);

    return this.transaction(() => {
      this.getMember(swarmId, memberName);
      const turnSeq =
        record.turn_seq !== undefined
          ? z.number().int().min(1).parse(record.turn_seq)
          : asNumber(
              this.db
                .prepare(
                  `SELECT COALESCE(MAX(turn_seq), 0) AS max_seq
                   FROM swarm_oscillation_history
                   WHERE swarm_id = ? AND member_name = ?`,
                )
                .get(swarmId, memberName)?.max_seq,
            ) + 1;

      const now = this.now();
      this.db
        .prepare(
          `INSERT INTO swarm_oscillation_history (
            swarm_id, member_name, turn_seq, tree_hash, fail_cmd_signature, had_external_evidence, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          swarmId,
          memberName,
          turnSeq,
          record.tree_hash ?? null,
          record.fail_cmd_signature ?? null,
          record.had_external_evidence ? 1 : 0,
          now,
        );

      const row = this.db
        .prepare(
          `SELECT * FROM swarm_oscillation_history
           WHERE swarm_id = ? AND member_name = ? AND turn_seq = ?`,
        )
        .get(swarmId, memberName, turnSeq)!;
      return this.mapOscillationRow(row);
    });
  }

  recentOscillations(
    swarmId: string,
    memberName: string,
    limit = 10,
  ): SwarmOscillationRecord[] {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(memberName);
    const parsedLimit = z.number().int().min(1).max(200).parse(limit);
    return this.db
      .prepare(
        `SELECT * FROM swarm_oscillation_history
         WHERE swarm_id = ? AND member_name = ?
         ORDER BY turn_seq DESC
         LIMIT ?`,
      )
      .all(swarmId, memberName, parsedLimit)
      .map((row) => this.mapOscillationRow(row));
  }

  getWatchdogState(swarmId: string): SwarmWatchdogState | null {
    id.parse(swarmId);
    const row = this.db
      .prepare('SELECT * FROM swarm_watchdog_state WHERE swarm_id = ?')
      .get(swarmId);
    if (!row) return null;
    return {
      swarm_id: asString(row.swarm_id),
      last_stall_fingerprint: asNullableString(row.last_stall_fingerprint),
      last_nudge_at: asNullableString(row.last_nudge_at),
      unresolved_stall: asBoolean(row.unresolved_stall),
    };
  }

  upsertWatchdogState(
    swarmId: string,
    patch: {
      last_stall_fingerprint: string | null;
      last_nudge_at: string | null;
      unresolved_stall: boolean;
    },
  ): SwarmWatchdogState {
    id.parse(swarmId);
    return this.transaction(() => {
      this.getSwarm(swarmId);
      this.db
        .prepare(
          `INSERT INTO swarm_watchdog_state (
            swarm_id, last_stall_fingerprint, last_nudge_at, unresolved_stall
          ) VALUES (?, ?, ?, ?)
          ON CONFLICT(swarm_id) DO UPDATE SET
            last_stall_fingerprint = excluded.last_stall_fingerprint,
            last_nudge_at = excluded.last_nudge_at,
            unresolved_stall = excluded.unresolved_stall`,
        )
        .run(
          swarmId,
          patch.last_stall_fingerprint,
          patch.last_nudge_at,
          patch.unresolved_stall ? 1 : 0,
        );
      return this.getWatchdogState(swarmId)!;
    });
  }

  createLanding(swarmId: string, input: SwarmCreateLandingInput): SwarmCreateLandingResult {
    id.parse(swarmId);
    const parsed = swarmCreateLandingInputSchema.parse(input);
    const intentCaller = '__landing__';
    const intentKey = `land_execute:${parsed.idempotency_key}`;

    return this.transaction(() => {
      this.getSwarm(swarmId);

      const existingRow = this.db
        .prepare('SELECT * FROM swarm_landings WHERE swarm_id = ? AND idempotency_key = ?')
        .get(swarmId, parsed.idempotency_key);
      const existingIntent = this.findIntentInTx(swarmId, intentCaller, intentKey);

      if (existingRow) {
        if (existingIntent && existingIntent.request_hash !== parsed.request_hash) {
          fail(
            'IDEMPOTENCY_CONFLICT',
            `Landing idempotency key "${parsed.idempotency_key}" was already used for a different request.`,
          );
        }
        return { landing: this.mapLandingRow(existingRow), replayed: true };
      }

      if (existingIntent && existingIntent.request_hash !== parsed.request_hash) {
        fail(
          'IDEMPOTENCY_CONFLICT',
          `Landing idempotency key "${parsed.idempotency_key}" was already used for a different request.`,
        );
      }

      const landingId = this.nextId('land');
      const now = this.now();
      const status = parsed.status ?? 'planning';
      const stagingCheckoutId = parsed.staging_checkout_id ?? null;
      const stagingTreeOid = parsed.staging_tree_oid ?? null;
      const verifiedTreeOid = parsed.verified_tree_oid ?? null;
      const conflictFilesJson =
        parsed.conflict_files === undefined || parsed.conflict_files === null
          ? null
          : JSON.stringify(parsed.conflict_files);
      const landedCommitOid = parsed.landed_commit_oid ?? null;
      const errorJson =
        parsed.error === undefined || parsed.error === null ? null : JSON.stringify(parsed.error);

      this.db
        .prepare(
          `INSERT INTO swarm_landings (
            id, swarm_id, idempotency_key, member_names_json,
            staging_checkout_id, staging_tree_oid, verified_tree_oid,
            status, conflict_files_json, landed_commit_oid, error_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          landingId,
          swarmId,
          parsed.idempotency_key,
          JSON.stringify(parsed.member_names),
          stagingCheckoutId,
          stagingTreeOid,
          verifiedTreeOid,
          status,
          conflictFilesJson,
          landedCommitOid,
          errorJson,
          now,
          now,
        );

      const landing = this.getLanding(swarmId, landingId)!;
      if (!existingIntent) {
        this.recordIntentInTx(
          swarmId,
          intentCaller,
          intentKey,
          'landing',
          parsed.request_hash,
          { landing_id: landing.id },
          now,
        );
      }

      return { landing, replayed: false };
    });
  }

  getLanding(swarmId: string, landingId: string): SwarmLandingRecord | null {
    id.parse(swarmId);
    id.parse(landingId);
    const row = this.db
      .prepare('SELECT * FROM swarm_landings WHERE swarm_id = ? AND id = ?')
      .get(swarmId, landingId);
    return row ? this.mapLandingRow(row) : null;
  }

  getLandingByIdempotency(swarmId: string, idempotencyKey: string): SwarmLandingRecord | null {
    id.parse(swarmId);
    id.parse(idempotencyKey);
    const row = this.db
      .prepare('SELECT * FROM swarm_landings WHERE swarm_id = ? AND idempotency_key = ?')
      .get(swarmId, idempotencyKey);
    return row ? this.mapLandingRow(row) : null;
  }

  updateLanding(
    swarmId: string,
    landingId: string,
    patch: SwarmUpdateLandingPatch,
  ): SwarmLandingRecord {
    id.parse(swarmId);
    id.parse(landingId);
    const parsed = swarmUpdateLandingPatchSchema.parse(patch);

    return this.transaction(() => {
      const existing = this.getLanding(swarmId, landingId);
      if (!existing) {
        fail('NOT_FOUND', `Landing "${landingId}" not found in swarm "${swarmId}".`);
      }

      const sets: string[] = [];
      const values: SQLOutputValue[] = [];
      const assign = (column: string, value: SQLOutputValue) => {
        sets.push(`${column} = ?`);
        values.push(value);
      };

      if (parsed.staging_checkout_id !== undefined) {
        assign('staging_checkout_id', parsed.staging_checkout_id);
      }
      if (parsed.staging_tree_oid !== undefined) {
        assign('staging_tree_oid', parsed.staging_tree_oid);
      }
      if (parsed.verified_tree_oid !== undefined) {
        assign('verified_tree_oid', parsed.verified_tree_oid);
      }
      if (parsed.status !== undefined) {
        assign('status', parsed.status);
      }
      if (parsed.conflict_files !== undefined) {
        assign(
          'conflict_files_json',
          parsed.conflict_files === null ? null : JSON.stringify(parsed.conflict_files),
        );
      }
      if (parsed.landed_commit_oid !== undefined) {
        assign('landed_commit_oid', parsed.landed_commit_oid);
      }
      if (parsed.error !== undefined) {
        assign('error_json', parsed.error === null ? null : JSON.stringify(parsed.error));
      }

      if (sets.length === 0) return existing;

      const now = this.now();
      assign('updated_at', now);
      values.push(swarmId, landingId);
      this.db
        .prepare(`UPDATE swarm_landings SET ${sets.join(', ')} WHERE swarm_id = ? AND id = ?`)
        .run(...values);
      return this.getLanding(swarmId, landingId)!;
    });
  }

  findActiveStagingLanding(swarmId: string): SwarmLandingRecord | null {
    id.parse(swarmId);
    const row = this.db
      .prepare(
        `SELECT * FROM swarm_landings
         WHERE swarm_id = ?
           AND staging_checkout_id IS NOT NULL
           AND status IN ('staging', 'conflict', 'verifying', 'held_for_user')
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(swarmId);
    return row ? this.mapLandingRow(row) : null;
  }

  latestLandedForMember(swarmId: string, memberName: string): SwarmLandingRecord | null {
    id.parse(swarmId);
    swarmMemberNameSchema.parse(memberName);
    const rows = this.db
      .prepare(
        `SELECT * FROM swarm_landings
         WHERE swarm_id = ? AND status = 'landed'
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(swarmId);
    for (const row of rows) {
      const landing = this.mapLandingRow(row);
      if (landing.member_names.includes(memberName)) {
        return landing;
      }
    }
    return null;
  }

  listLandings(swarmId: string): SwarmLandingRecord[] {
    id.parse(swarmId);
    return this.db
      .prepare('SELECT * FROM swarm_landings WHERE swarm_id = ? ORDER BY created_at DESC, id DESC')
      .all(swarmId)
      .map((row) => this.mapLandingRow(row));
  }

  private assertSwarmMutable(swarm: SwarmRecord): void {
    if (CLOSED_SWARM_STATUSES.has(swarm.status)) {
      fail('SWARM_CLOSED', `Swarm "${swarm.id}" is already ${swarm.status}.`);
    }
  }

  private insertAuthorizedSlotsInTx(
    swarmId: string,
    epoch: number,
    slots: ReturnType<typeof authorizedSlotInputSchema.parse>[],
    now: string,
    options?: { dedupeAndSupersede?: boolean },
  ): SwarmAuthorizedSlotRecord[] {
    const activeSlots = options?.dedupeAndSupersede
      ? this.listAuthorizedSlots(swarmId).filter((slot) => slot.max_instances > 0)
      : [];
    const batch: SwarmAuthorizedSlotRecord[] = [];
    for (const slot of slots) {
      const exactMatch = !slot.slot_id && options?.dedupeAndSupersede
        ? activeSlots.findLast(
            (existing) =>
              existing.agent_profile_id === slot.agent_profile_id &&
              existing.provider === slot.provider &&
              existing.node_id === slot.node_id &&
              existing.model === (slot.model ?? null) &&
              (existing.model_provider ?? null) === (slot.model_provider ?? null) &&
              existing.reasoning_effort === (slot.reasoning_effort ?? null),
          )
        : undefined;
      if (exactMatch) {
        this.db
          .prepare('UPDATE swarm_authorized_slots SET epoch = ?, display_label = ? WHERE slot_id = ?')
          .run(epoch, slot.display_label, exactMatch.slot_id);
        batch.push(this.getAuthorizedSlot(swarmId, exactMatch.slot_id));
        continue;
      }

      const slotId = slot.slot_id ?? this.nextId('slot');
      if (this.db.prepare('SELECT 1 FROM swarm_authorized_slots WHERE slot_id = ?').get(slotId)) {
        fail('VERSION_CONFLICT', `Authorized slot "${slotId}" already exists.`);
      }
      this.db
        .prepare(
          `INSERT INTO swarm_authorized_slots (
            slot_id, swarm_id, epoch, agent_profile_id, provider, node_id,
            model, model_provider, reasoning_effort, max_instances, spawned_count, display_label, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          slotId,
          swarmId,
          epoch,
          slot.agent_profile_id,
          slot.provider,
          slot.node_id,
          slot.model ?? null,
          slot.model_provider ?? null,
          slot.reasoning_effort ?? null,
          slot.max_instances,
          slot.display_label,
          now,
        );
      const inserted = this.getAuthorizedSlot(swarmId, slotId);
      activeSlots.push(inserted);
      batch.push(inserted);
    }
    if (options?.dedupeAndSupersede) {
      // Evaluate the whole batch so a model explicitly reauthorized later in it is kept.
      const updatedProfiles = new Set(batch.map((slot) => slot.agent_profile_id));
      for (const existing of activeSlots) {
        if (!updatedProfiles.has(existing.agent_profile_id)) continue;
        const retained = batch.some((slot) =>
          slot.agent_profile_id === existing.agent_profile_id &&
          slot.model === existing.model &&
          (slot.model_provider ?? null) === (existing.model_provider ?? null) &&
          slot.reasoning_effort === existing.reasoning_effort,
        );
        if (!retained) {
          this.db.prepare('UPDATE swarm_authorized_slots SET max_instances = 0 WHERE slot_id = ?')
            .run(existing.slot_id);
        }
      }
    }
    return batch;
  }

  private expandSpawnSpecs(
    parsed: ReturnType<typeof swarmSpawnInputSchema.parse>,
  ): Array<{ name: string; brief: string }> {
    if (parsed.tasks && parsed.tasks.length > 0) {
      return parsed.tasks.map((task, idx) => {
        const suffix = `\n\nAssigned slice (${idx + 1}/${parsed.tasks!.length}):\n${task}`;
        // The per-member slice is the most important part of the brief: never cut it.
        // When the combined text exceeds the body limit, shorten the shared brief instead.
        const sharedBudget = SWARM_MAX_BODY_CHARS - suffix.length;
        const shared =
          parsed.brief.length <= sharedBudget
            ? parsed.brief
            : parsed.brief.slice(0, Math.max(0, sharedBudget - SPAWN_BRIEF_TRUNCATION_MARKER.length)) +
              SPAWN_BRIEF_TRUNCATION_MARKER;
        return {
          name: `${parsed.name}-${idx + 1}`,
          brief: `${shared}${suffix}`,
        };
      });
    }
    if (parsed.n !== undefined && parsed.n > 1) {
      return Array.from({ length: parsed.n }, (_, idx) => ({
        name: `${parsed.name}-${idx + 1}`,
        brief: parsed.brief,
      }));
    }
    return [{ name: parsed.name, brief: parsed.brief }];
  }

  private makeSpawnBriefIdempotencyKey(baseKey: string, index: number): string {
    const suffix = `__brief_${index + 1}`;
    if (baseKey.length + suffix.length <= 100) {
      return `${baseKey}${suffix}`;
    }
    const digest = hash(`${baseKey}:${index}`).slice(7, 23);
    const prefixMax = 100 - suffix.length - digest.length - 1;
    return `${baseKey.slice(0, prefixMax)}_${digest}${suffix}`;
  }

  private appendBoardMessageInTx(
    swarmId: string,
    senderName: string | null,
    parsed: ReturnType<typeof swarmBoardPostInputSchema.parse>,
    options?: SwarmAppendMessageOptions,
  ): SwarmAppendMessageResult {
    const requestHash = stableRequestHash({
      swarm_id: swarmId,
      sender_name: senderName,
      kind: parsed.kind,
      priority: parsed.priority,
      mentions: parsed.mentions,
      reply_to_seq: parsed.reply_to_seq ?? null,
      body: parsed.body,
      artifact_ids: parsed.artifact_ids,
      evidence_op_ids: parsed.evidence_op_ids,
    });

    const existing = this.findBoardMessageByIdempotency(swarmId, senderName, parsed.idempotency_key);
    if (existing) {
      if (existing.request_hash !== requestHash) {
        fail(
          'IDEMPOTENCY_CONFLICT',
          `Idempotency key "${parsed.idempotency_key}" already belongs to a different board message.`,
        );
      }
      return {
        message: existing,
        receipts: existing.delivery_receipts ?? [],
        replayed: true,
      };
    }

    const swarm = this.getSwarm(swarmId);
    this.assertSwarmMutable(swarm);

    let sender: SwarmMemberRecord | null = null;
    if (senderName !== null) {
      sender = this.getMember(swarmId, senderName);
      if (sender.member_state === 'killed' || sender.member_state === 'killing') {
        fail('SCOPE_DENIED', `Killed member "${senderName}" cannot post to the board.`);
      }
      if (sender.member_state === 'unknown') {
        fail('UNKNOWN_MEMBER_FENCED', `Fenced unknown member "${senderName}" cannot post.`);
      }
    }

    const isPrivileged = senderName === null || (sender !== null && sender.depth === 0);
    const uniqueRequestedMentions = [...new Set(parsed.mentions)];

    if (uniqueRequestedMentions.includes('all') && !isPrivileged) {
      fail('SCOPE_DENIED', 'Only the Coordinator (depth=0) or Host system may mention "all".');
    }
    if (parsed.priority === 'urgent' && !isPrivileged) {
      fail(
        'SCOPE_DENIED',
        'Only the Coordinator (depth=0) or Host system may send priority="urgent" messages.',
      );
    }

    if (parsed.reply_to_seq !== undefined && parsed.reply_to_seq !== null) {
      if (parsed.reply_to_seq > swarm.board_head_seq) {
        fail(
          'INVALID_REQUEST',
          `reply_to_seq (${parsed.reply_to_seq}) does not reference an existing board message.`,
        );
      }
    }

    const nextSeq = swarm.board_head_seq + 1;
    const now = this.now();
    const receipts: SwarmDeliveryReceipt[] = [];
    let storedMentions: string[] = [];

    if (SWARM_NON_WAKING_KINDS.has(parsed.kind)) {
      storedMentions = [];
      for (const target of uniqueRequestedMentions) {
        if (target === senderName) continue;
        receipts.push({
          target_name: target,
          status: 'skipped_non_waking',
          reason: `Board kind "${parsed.kind}" is non-waking; mentions were stripped.`,
        });
      }
    } else {
      const nonSelfMentions = uniqueRequestedMentions.filter((target) => target !== senderName);
      storedMentions = nonSelfMentions;

      const membersByName = new Map<string, SwarmMemberRecord>();
      for (const member of this.listMembers(swarmId)) {
        membersByName.set(member.name, member);
      }

      const resolvedTargetNames: string[] = [];
      const seenTargets = new Set<string>();
      const pushTarget = (name: string) => {
        if (name === senderName || seenTargets.has(name)) return;
        seenTargets.add(name);
        resolvedTargetNames.push(name);
      };

      for (const target of nonSelfMentions) {
        if (target === 'all') {
          for (const member of membersByName.values()) {
            if (member.name === senderName) continue;
            if (member.member_state === 'killed' || member.member_state === 'killing') continue;
            pushTarget(member.name);
          }
        } else {
          pushTarget(target);
        }
      }

      for (const targetName of resolvedTargetNames) {
        const target = membersByName.get(targetName);
        if (!target) {
          receipts.push({
            target_name: targetName,
            status: 'skipped_not_found',
            reason: `Member "${targetName}" does not exist in swarm "${swarmId}".`,
          });
          continue;
        }
        if (target.member_state === 'unknown') {
          receipts.push({
            target_name: targetName,
            status: 'skipped_unknown_fenced',
            reason: 'Target member is fenced in unknown state.',
          });
          continue;
        }
        if (target.member_state === 'killed' || target.member_state === 'killing') {
          receipts.push({
            target_name: targetName,
            status: 'skipped_killed',
            reason: 'Target member has been killed.',
          });
          continue;
        }

        const suppressed = options?.suppressTargets?.get(targetName);
        if (suppressed) {
          receipts.push({
            target_name: targetName,
            status: suppressed.status,
            reason: suppressed.reason,
          });
          continue;
        }

        if (target.member_state === 'working') {
          this.db
            .prepare(
              `UPDATE swarm_members
               SET pending_wake_seq = MAX(pending_wake_seq, ?), updated_at = ?
               WHERE swarm_id = ? AND name = ?`,
            )
            .run(nextSeq, now, swarmId, targetName);
          receipts.push({
            target_name: targetName,
            status: 'deferred_working',
            wake_seq: nextSeq,
          });
          continue;
        }

        if (target.member_state === 'queued') {
          this.db
            .prepare(
              `UPDATE swarm_members
               SET pending_wake_seq = MAX(pending_wake_seq, ?), updated_at = ?
               WHERE swarm_id = ? AND name = ?`,
            )
            .run(nextSeq, now, swarmId, targetName);
          receipts.push({
            target_name: targetName,
            status: 'queued',
            wake_seq: nextSeq,
          });
          continue;
        }

        if (target.member_state === 'waiting_for_user') {
          const shouldUnblock =
            swarm.status === 'active' &&
            (options?.unblockWaitingForUser === true ||
              (senderName === null && parsed.kind === 'directive'));
          if (shouldUnblock) {
            this.db
              .prepare(
                `UPDATE swarm_members
                 SET member_state = 'queued',
                     pending_wake_seq = MAX(pending_wake_seq, ?),
                     updated_at = ?
                 WHERE swarm_id = ? AND name = ?`,
              )
              .run(nextSeq, now, swarmId, targetName);
            receipts.push({
              target_name: targetName,
              status: 'queued',
              wake_seq: nextSeq,
            });
          } else {
            this.db
              .prepare(
                `UPDATE swarm_members
                 SET pending_wake_seq = MAX(pending_wake_seq, ?), updated_at = ?
                 WHERE swarm_id = ? AND name = ?`,
              )
              .run(nextSeq, now, swarmId, targetName);
            receipts.push({
              target_name: targetName,
              status: 'queued',
              wake_seq: nextSeq,
              reason: 'Coordinator is waiting_for_user; queued for delivery once unblocked.',
            });
          }
          continue;
        }

        if (WAKEABLE_STATES.has(target.member_state)) {
          const nextState = swarm.status === 'active' ? 'queued' : target.member_state;
          this.db
            .prepare(
              `UPDATE swarm_members
               SET member_state = ?,
                   pending_wake_seq = MAX(pending_wake_seq, ?),
                   updated_at = ?
               WHERE swarm_id = ? AND name = ?`,
            )
            .run(nextState, nextSeq, now, swarmId, targetName);
          receipts.push({
            target_name: targetName,
            status: 'queued',
            wake_seq: nextSeq,
          });
        }
      }
    }

    const messageId = this.nextId('smsg');
    this.db
      .prepare('UPDATE swarms SET board_head_seq = ?, updated_at = ? WHERE id = ?')
      .run(nextSeq, now, swarmId);

    this.db
      .prepare(
        `INSERT INTO swarm_board_messages (
          swarm_id, seq, id, idempotency_key, request_hash, epoch,
          sender_name, sender_provider, sender_depth, kind, priority,
          mentions_json, reply_to_seq, body, artifact_ids_json,
          attested_evidence_json, delivery_receipts_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        swarmId,
        nextSeq,
        messageId,
        parsed.idempotency_key,
        requestHash,
        swarm.epoch,
        senderName,
        sender?.provider ?? null,
        sender?.depth ?? null,
        parsed.kind,
        parsed.priority,
        JSON.stringify(storedMentions),
        parsed.reply_to_seq ?? null,
        parsed.body,
        JSON.stringify(parsed.artifact_ids),
        parsed.attested_evidence ? JSON.stringify(parsed.attested_evidence) : null,
        JSON.stringify(receipts),
        now,
      );

    if (senderName !== null || parsed.kind === 'directive') {
      this.schedules.onMessage(swarmId, senderName, now);
    }
    const row = this.db
      .prepare('SELECT * FROM swarm_board_messages WHERE swarm_id = ? AND seq = ?')
      .get(swarmId, nextSeq)!;
    return {
      message: this.mapBoardMessageRow(row),
      receipts,
      replayed: false,
    };
  }

  private markMemberWakeCountedInTx(swarmId: string, memberName: string, wakeSeq: number): void {
    this.db
      .prepare(
        `UPDATE swarm_members
         SET wake_counted_seq = MAX(wake_counted_seq, ?)
         WHERE swarm_id = ? AND name = ?`,
      )
      .run(Math.max(0, Math.floor(wakeSeq)), swarmId, memberName);
  }

  private findIntentInTx(
    swarmId: string,
    callerName: string,
    idempotencyKey: string,
  ): { request_hash: string; result_json: string } | null {
    const row = this.db
      .prepare(
        `SELECT request_hash, result_json FROM swarm_intents
         WHERE swarm_id = ? AND caller_name = ? AND idempotency_key = ?`,
      )
      .get(swarmId, callerName, idempotencyKey);
    if (!row) return null;
    return {
      request_hash: asString(row.request_hash),
      result_json: asString(row.result_json),
    };
  }

  private recordIntentInTx(
    swarmId: string,
    callerName: string,
    idempotencyKey: string,
    operation: string,
    requestHash: string,
    result: unknown,
    now: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO swarm_intents (
          swarm_id, caller_name, idempotency_key, operation, request_hash, result_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        swarmId,
        callerName,
        idempotencyKey,
        operation,
        requestHash,
        JSON.stringify(result),
        now,
      );
  }

  private mapSwarmRow(row: SqlRow): SwarmRecord {
    return {
      id: asString(row.id),
      project_id: asString(row.project_id),
      host_conversation_id: asString(row.host_conversation_id),
      title: asNullableString(row.title),
      goal: asNullableString(row.goal),
      status: swarmStatusSchema.parse(asString(row.status)),
      attention_reason: asNullableString(row.attention_reason),
      permission_ceiling: swarmPermissionSchema.parse(asString(row.permission_ceiling)),
      write_ceiling_confirmed: asBoolean(row.write_ceiling_confirmed),
      base_oid: asNullableString(row.base_oid),
      base_mode: swarmBaseModeSchema.parse(asString(row.base_mode)),
      epoch: asNumber(row.epoch),
      epoch_wake_count: asNumber(row.epoch_wake_count),
      epoch_wake_limit: asNumber(row.epoch_wake_limit),
      wake_limit_mode:
        row.wake_limit_mode !== undefined && row.wake_limit_mode !== null
          ? swarmWakeLimitModeSchema.parse(asString(row.wake_limit_mode))
          : 'adaptive',
      bootstrap_grant_id: asNullableString(row.bootstrap_grant_id),
      max_active_workers: asNumber(row.max_active_workers),
      overview: swarmOverviewSchema.parse(JSON.parse(asString(row.overview_json))),
      board_head_seq: asNumber(row.board_head_seq),
      created_at: asString(row.created_at),
      updated_at: asString(row.updated_at),
    };
  }

  private mapMemberRow(row: SqlRow): SwarmMemberRecord {
    return {
      swarm_id: asString(row.swarm_id),
      name: asString(row.name),
      member_id: asString(row.member_id),
      role: swarmMemberRoleSchema.parse(asString(row.role)),
      depth: swarmMemberDepthSchema.parse(asNumber(row.depth)),
      spawned_by: asNullableString(row.spawned_by),
      origin: swarmMemberOriginSchema.parse(asString(row.origin)),
      agent_profile_id: asString(row.agent_profile_id),
      provider: swarmProviderSchema.parse(asString(row.provider)),
      node_id: asString(row.node_id),
      model: asNullableString(row.model),
      model_provider: asNullableString(row.model_provider),
      reasoning_effort: asNullableString(row.reasoning_effort),
      pending_model_switch: (() => {
        const raw = asNullableString(row.pending_model_switch_json);
        if (!raw) return null;
        try {
          return swarmPendingModelSwitchSchema.parse(JSON.parse(raw));
        } catch {
          return null;
        }
      })(),
      permission: swarmPermissionSchema.parse(asString(row.permission)),
      workspace_mode: swarmWorkspaceModeSchema.parse(asString(row.workspace_mode)),
      checkout_id: asString(row.checkout_id),
      physical_checkout_key: asNullableString(row.physical_checkout_key),
      ephemeral_dsh_home: asNullableString(row.ephemeral_dsh_home),
      member_epoch: asNumber(row.member_epoch),
      conversation_id: asString(row.conversation_id),
      native_session_id: asNullableString(row.native_session_id),
      active_session_id: asNullableString(row.active_session_id),
      active_grant_id: asNullableString(row.active_grant_id),
      member_state: swarmMemberStateSchema.parse(asString(row.member_state)),
      runtime_state: swarmRuntimeStateSchema.parse(asString(row.runtime_state)),
      delivered_seq: asNumber(row.delivered_seq),
      acked_seq: asNumber(row.acked_seq),
      pending_wake_seq: asNumber(row.pending_wake_seq),
      verified_tree_oid: asNullableString(row.verified_tree_oid),
      last_error: parseJsonObject(row.last_error_json),
      created_at: asString(row.created_at),
      updated_at: asString(row.updated_at),
    };
  }

  private mapBoardMessageRow(row: SqlRow): SwarmBoardMessage {
    const senderProviderRaw = asNullableString(row.sender_provider);
    const senderDepthRaw = asNullableNumber(row.sender_depth);
    const attestedRaw = asNullableString(row.attested_evidence_json);
    const receiptsRaw = asNullableString(row.delivery_receipts_json);

    return {
      swarm_id: asString(row.swarm_id),
      seq: asNumber(row.seq),
      id: asString(row.id),
      idempotency_key: asString(row.idempotency_key),
      request_hash: asString(row.request_hash),
      epoch: asNumber(row.epoch),
      sender_name: asNullableString(row.sender_name),
      sender_provider: senderProviderRaw ? swarmProviderSchema.parse(senderProviderRaw) : null,
      sender_depth: senderDepthRaw !== null ? swarmMemberDepthSchema.parse(senderDepthRaw) : null,
      kind: swarmBoardKindSchema.parse(asString(row.kind)),
      priority: swarmMessagePrioritySchema.parse(asString(row.priority)),
      mentions: z.array(z.string()).parse(JSON.parse(asString(row.mentions_json))),
      reply_to_seq: asNullableNumber(row.reply_to_seq),
      body: asString(row.body),
      artifact_ids: z.array(z.string()).parse(JSON.parse(asString(row.artifact_ids_json))),
      attested_evidence: attestedRaw
        ? swarmAttestedEvidenceSchema.parse(JSON.parse(attestedRaw))
        : null,
      delivery_receipts: receiptsRaw
        ? z.array(swarmDeliveryReceiptSchema).parse(JSON.parse(receiptsRaw))
        : null,
      created_at: asString(row.created_at),
    };
  }

  private mapLoopEdgeRow(row: SqlRow): SwarmLoopEdge {
    return {
      swarm_id: asString(row.swarm_id),
      epoch: asNumber(row.epoch),
      pair_key: asString(row.pair_key),
      text_only_streak: asNumber(row.text_only_streak),
      total_pair_hops: asNumber(row.total_pair_hops),
      paused: asBoolean(row.paused),
      pause_reason: asNullableString(row.pause_reason),
      updated_at: asString(row.updated_at),
    };
  }

  private mapOscillationRow(row: SqlRow): SwarmOscillationRecord {
    return {
      swarm_id: asString(row.swarm_id),
      member_name: asString(row.member_name),
      turn_seq: asNumber(row.turn_seq),
      tree_hash: asNullableString(row.tree_hash),
      fail_cmd_signature: asNullableString(row.fail_cmd_signature),
      had_external_evidence: asBoolean(row.had_external_evidence),
      created_at: asString(row.created_at),
    };
  }

  private mapLandingRow(row: SqlRow): SwarmLandingRecord {
    const conflictsRaw = asNullableString(row.conflict_files_json);
    return {
      id: asString(row.id),
      swarm_id: asString(row.swarm_id),
      idempotency_key: asString(row.idempotency_key),
      member_names: z.array(z.string()).parse(JSON.parse(asString(row.member_names_json))),
      staging_checkout_id: asNullableString(row.staging_checkout_id),
      staging_tree_oid: asNullableString(row.staging_tree_oid),
      verified_tree_oid: asNullableString(row.verified_tree_oid),
      status: swarmLandingStatusSchema.parse(asString(row.status)),
      conflict_files: conflictsRaw ? z.array(z.string()).parse(JSON.parse(conflictsRaw)) : null,
      landed_commit_oid: asNullableString(row.landed_commit_oid),
      error: parseJsonObject(row.error_json),
      created_at: asString(row.created_at),
      updated_at: asString(row.updated_at),
    };
  }

  listSwarmArtifactIds(swarmId: string): string[] {
    id.parse(swarmId);
    const rows = this.db
      .prepare(
        `SELECT artifact_ids_json FROM swarm_board_messages
         WHERE swarm_id = ?
         ORDER BY seq ASC`,
      )
      .all(swarmId) as SqlRow[];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const row of rows) {
      const raw = asNullableString(row.artifact_ids_json);
      if (!raw || raw === '[]') continue;
      let parsedIds: unknown;
      try {
        parsedIds = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!Array.isArray(parsedIds)) continue;
      for (const item of parsedIds) {
        if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
          seen.add(item);
          result.push(item);
        }
      }
    }
    return result;
  }

  private mapAuthorizedSlotRow(row: SqlRow): SwarmAuthorizedSlotRecord {
    return {
      slot_id: asString(row.slot_id),
      swarm_id: asString(row.swarm_id),
      epoch: asNumber(row.epoch),
      agent_profile_id: asString(row.agent_profile_id),
      provider: swarmProviderSchema.parse(asString(row.provider)),
      node_id: asString(row.node_id),
      model: asNullableString(row.model),
      model_provider: asNullableString(row.model_provider),
      reasoning_effort: asNullableString(row.reasoning_effort),
      max_instances: asNumber(row.max_instances),
      spawned_count: asNumber(row.spawned_count),
      display_label: asString(row.display_label),
      created_at: asString(row.created_at),
    };
  }
}
