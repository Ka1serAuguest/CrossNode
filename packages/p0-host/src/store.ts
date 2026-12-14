import type { DatabaseSync } from 'node:sqlite';
import { openSqliteDatabase } from '../../platform/src/sqlite.ts';
import { randomUUID } from 'node:crypto';
import { fail } from '../../contracts/src/index.ts';
import { canonical, hash } from './hash.ts';
import { executionArguments } from '../../contracts/src/tool-presentation.ts';
import { nativeAgentSourceSchema, type NativeAgentSource } from '../../contracts/src/native-subagents.ts';
import { PUBLIC_WEB_SERVICE_ID } from '../../contracts/src/browser-target.ts';
import type { ElicitationCompletion } from '../../contracts/src/elicitation.ts';
import { BROWSER_CLEANUP_UNCONFIRMED } from '../../contracts/src/browser-recovery.ts';
import { publicBrowserTarget } from '../../coordinator/src/browser-network.ts';

/** A project-file preview is reached as file:/// or through its loopback HTTP origin. */
function projectFilePreviewTarget(value:string):URL {
  const url=new URL(value);
  if(!['http:','https:','file:'].includes(url.protocol)||url.username||url.password)throw new Error('not a preview URL');
  return url;
}

export type RevocationReason =
  | 'session_finished'
  | 'session_lost'
  | 'owner_revoked'
  | 'session_cancelled'
  | 'host_closed'
  | 'authorization_invalid'
  | 'task_cancelled'
  | 'permission_changed';
export interface ExternalWritePreviewFile {
  path: string;
  external: boolean;
  created: boolean;
  deleted: boolean;
  diff: string;
  diff_truncated: boolean;
}
export interface BrowserUploadPreviewFile {
  path: string;
  name: string;
  bytes: number;
  mime_type: string;
  external: boolean;
}

export interface BrowserUploadPreview {
  browser_id: string;
  target_url: string;
  target_origin: string;
  action: 'upload' | 'drop_files';
  upload_mode: string;
  files: BrowserUploadPreviewFile[];
}

export interface ApprovalEnvelope {
  version: 1 | 2;
  request_hash: string;
  project: { workspace_id: string; node_id: string; root: string; root_identity: string };
  checkout?: {
    id: string;
    generation: number;
    root: string;
    root_identity: string;
    subproject_prefix: string;
  };
  grant: Record<string, unknown>;
  policy: { command_profile_hash: string | null; resource_policy_hash: string | null };
  resolved_command?: { executable: string; cwd: string; prefix_args?: string[] };
  approval_reason?: 'external_write' | 'browser_upload';
  browser_upload?: BrowserUploadPreview;
  external_paths?: string[];
  preview_files?: ExternalWritePreviewFile[];
  created_at: string;
  origin: 'agent_request' | 'owner_revalidated';
}
const softRevocations = new Set<string>(['session_finished', 'session_lost', 'host_closed']);

export interface Operation {
  id: string;
  grant_id: string;
  tool: string;
  key: string;
  request_hash: string;
  status: string;
  result: unknown;
  created_at: string;
  updated_at: string;
  checkout_id?: string | null;
  checkout_generation?: number | null;
}
type Row = Record<string, unknown>;
export class Store {
  db: DatabaseSync;
  /** Coordinator-owned browser creation metadata; never an Agent-supplied hint.
   * This narrows the affected resource without settling its unknown outcome. */
  publicBrowserNavigationScope?: (browserId:string)=>boolean;
  /** Same contract for a tab bound to Crossnode's read-only project-file preview:
   * navigating it cannot change project files, so it fences only that tab. */
  projectFilePreviewScope?: (browserId:string)=>boolean;
  private readonly activityListeners = new Map<string, Set<() => void>>();
  private readonly pendingActivity = new Set<string>();
  private savepointSerial = 0;
  private hasToolReceiptsTable = false;
  private hasToolReceiptChunksTable = false;
  /** Subscribers re-read committed state; notifications never carry request content. */
  subscribeActivity(grantId: string, listener: () => void): () => void {
    let listeners = this.activityListeners.get(grantId);
    if (!listeners) this.activityListeners.set(grantId, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.activityListeners.delete(grantId);
    };
  }
  private notifyActivity(grantId: string) {
    if (!this.activityListeners.has(grantId) || this.pendingActivity.has(grantId)) return;
    this.pendingActivity.add(grantId);
    // Store transactions are synchronous. Run only after COMMIT/ROLLBACK, then
    // read current facts; a rolled-back operation must never become UI activity.
    queueMicrotask(() => {
      this.pendingActivity.delete(grantId);
      for (const listener of this.activityListeners.get(grantId) ?? []) {
        try {
          listener();
        } catch {
          /* Observers cannot change execution outcomes. */
        }
      }
    });
  }
  constructor(path: string) {
    this.db = openSqliteDatabase(path, { profile: 'ledger' });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY,grant_id TEXT NOT NULL,tool TEXT NOT NULL,
        key TEXT NOT NULL,request_hash TEXT NOT NULL,status TEXT NOT NULL,result_json TEXT,
        created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(grant_id,key));
      CREATE INDEX IF NOT EXISTS operations_user_inputs ON operations(grant_id,created_at) WHERE tool='agent_user_input';
      CREATE INDEX IF NOT EXISTS operations_unresolved ON operations(id) WHERE status IN ('unknown','partial');
      CREATE INDEX IF NOT EXISTS operations_tool_status ON operations(tool,status);
      CREATE INDEX IF NOT EXISTS operations_status ON operations(status);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,grant_id TEXT NOT NULL,
        operation_id TEXT,kind TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_grant_seq ON events(grant_id,seq);
      CREATE TABLE IF NOT EXISTS file_changes(operation_id TEXT NOT NULL,path TEXT NOT NULL,
        before_bytes BLOB,after_hash TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(operation_id,path));
      CREATE TABLE IF NOT EXISTS revoked(grant_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS reconciliations(operation_id TEXT PRIMARY KEY,inspection_hash TEXT NOT NULL,
        note TEXT NOT NULL,previous_status TEXT NOT NULL,snapshot_json TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operation_requests(operation_id TEXT PRIMARY KEY,payload_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operation_sources(operation_id TEXT PRIMARY KEY,source_json TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS operation_sources_delete AFTER DELETE ON operations
        BEGIN DELETE FROM operation_sources WHERE operation_id=OLD.id; END;
      CREATE TABLE IF NOT EXISTS approvals(operation_id TEXT PRIMARY KEY,policy_hash TEXT NOT NULL,state TEXT NOT NULL,
        decision_note TEXT,created_at TEXT NOT NULL,decided_at TEXT);
      CREATE INDEX IF NOT EXISTS approvals_state ON approvals(state);
      CREATE TABLE IF NOT EXISTS approval_intents(operation_id TEXT PRIMARY KEY,envelope_json TEXT NOT NULL,
        execution_state TEXT NOT NULL,decision_hash TEXT,claimed_at TEXT);
      CREATE TABLE IF NOT EXISTS grant_revocation_reasons(grant_id TEXT PRIMARY KEY,reason TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS elicitation_completions(operation_id TEXT PRIMARY KEY,completed_at TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS elicitation_completions_delete AFTER DELETE ON operations
        BEGIN DELETE FROM elicitation_completions WHERE operation_id=OLD.id; END;`);
    const opCols = new Set(
      this.db.prepare('PRAGMA table_info(operations)').all().map((c) => String(c.name)),
    );
    if (!opCols.has('checkout_id'))
      this.db.exec('ALTER TABLE operations ADD COLUMN checkout_id TEXT');
    if (!opCols.has('checkout_generation'))
      this.db.exec('ALTER TABLE operations ADD COLUMN checkout_generation INTEGER');
  }
  transaction<T>(work: () => T): T {
    if (!this.db.isTransaction) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw error;
      }
    }
    const savepoint = `store_tx_${++this.savepointSerial}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = work();
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      if (this.db.isTransaction)
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
      throw error;
    }
  }
  elicitationCompletion(operationId:string):ElicitationCompletion|undefined {
    const row=this.db.prepare('SELECT completed_at FROM elicitation_completions WHERE operation_id=?').get(operationId);
    return row ? {status:'completed',completed_at:String(row.completed_at)} : undefined;
  }
  /** Called only after Host validates the original accepted URL question. */
  recordElicitationCompletion(operationId:string):boolean {
    const operation=this.localGet(operationId),at=new Date().toISOString();
    const inserted=this.db.prepare('INSERT OR IGNORE INTO elicitation_completions(operation_id,completed_at) VALUES(?,?)').run(operationId,at);
    if(!inserted.changes)return false;
    this.db.prepare('UPDATE operations SET updated_at=? WHERE id=?').run(at,operationId);
    this.event(operation.grant_id,operationId,'question.elicitation_completed',{});
    return true;
  }
  bind(key: string, value: string) {
    const row = this.db.prepare('SELECT value FROM metadata WHERE key=?').get(key);
    if (row && row.value !== value)
      fail('SCOPE_DENIED', 'State database belongs to a different workspace or node.');
    this.db.prepare('INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)').run(key, value);
  }
  recover() {
    this.cancelUserInputs(undefined, 'host_restarted');
    this.repairLegacyApprovalMigration();
    this.pruneRevokedCompletedReceipts();
    const rows = this.db
      .prepare(
        "SELECT * FROM operations WHERE status IN ('accepted','running') AND NOT EXISTS(SELECT 1 FROM approval_intents i JOIN approvals a ON a.operation_id=i.operation_id WHERE i.operation_id=operations.id AND a.state='approved' AND i.execution_state='not_started' AND operations.status='accepted')",
      )
      .all();
    for (const row of rows)
      this.finish(String(row.id), 'unknown', {
        error: {
          code: 'STATE_UNKNOWN',
          message:
            'Host stopped before final result was recorded. Reconcile files/processes before any new attempt.',
        },
      });
  }
  /** Repair only the exact erroneous legacy-revocation migration, without executing an action. */
  private repairLegacyApprovalMigration() {
    this.transaction(()=>{
      const rows=this.db.prepare(`SELECT o.id,o.grant_id,o.tool,o.request_hash,o.result_json,r.payload_json
        FROM operations o JOIN approvals a ON a.operation_id=o.id
        JOIN operation_requests r ON r.operation_id=o.id
        JOIN grant_revocation_reasons g ON g.grant_id=o.grant_id
        LEFT JOIN approval_intents i ON i.operation_id=o.id
        WHERE o.status='cancelled' AND a.state='cancelled' AND a.decision_note='legacy_unknown'
          AND g.reason='legacy_unknown' AND i.decision_hash IS NULL AND i.claimed_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM file_changes f WHERE f.operation_id=o.id)`).all();
      for(const row of rows) {
        let result:Record<string,any>,request:Record<string,unknown>;
        try {
          result=JSON.parse(String(row.result_json));request=JSON.parse(String(row.payload_json));
          if(!request||typeof request!=='object'||Array.isArray(request)||
            result?.error?.code!=='APPROVAL_CANCELLED'||result.reason!=='legacy_unknown'||
            hash(canonical({tool:String(row.tool),payload:executionArguments(String(row.tool),request)}))!==row.request_hash)continue;
        }catch{continue;}
        const id=String(row.id),now=new Date().toISOString();
        this.db.prepare("UPDATE approvals SET state='pending',decision_note=NULL,decided_at=NULL WHERE operation_id=?").run(id);
        this.db.prepare("UPDATE operations SET status='awaiting_approval',result_json=?,updated_at=? WHERE id=?")
          .run(JSON.stringify({approval_required:true,revalidation_required:true}),now,id);
        this.db.prepare("UPDATE approval_intents SET execution_state='pending' WHERE operation_id=?").run(id);
        this.event('local-owner',id,'approval.legacy_migration_repaired',{reason:'legacy_unknown',requires_revalidation:true,executed:false});
      }
    });
  }
  create(
    grantId: string,
    tool: string,
    key: string,
    payload: unknown,
    identityPayload = payload,
    source?: NativeAgentSource,
    checkout?: { id: string; generation: number },
  ) {
    const requestHash = hash(canonical({ tool, payload: identityPayload }));
    return this.transaction(() => {
      const previous = this.db
        .prepare('SELECT * FROM operations WHERE grant_id=? AND key=?')
        .get(grantId, key);
      if (previous) {
        if (previous.request_hash !== requestHash)
          fail('IDEMPOTENCY_CONFLICT', 'This key already belongs to a different request.');
        return { operation: this.decode(previous), fresh: false };
      }
      const operationId = 'op_' + randomUUID();
      const now = new Date().toISOString();
      this.db
        .prepare(
          'INSERT INTO operations(id,grant_id,tool,key,request_hash,status,result_json,created_at,updated_at,checkout_id,checkout_generation) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          operationId,
          grantId,
          tool,
          key,
          requestHash,
          'accepted',
          null,
          now,
          now,
          checkout?.id ?? null,
          checkout?.generation ?? null,
        );
      this.db
        .prepare('INSERT INTO operation_requests VALUES(?,?)')
        .run(operationId, JSON.stringify(payload));
      // Provenance is immutable metadata, separate from execution identity and authority.
      if (source) this.db.prepare('INSERT INTO operation_sources VALUES(?,?)')
        .run(operationId, JSON.stringify(nativeAgentSourceSchema.parse(source)));
      this.event(grantId, operationId, 'operation.accepted', { tool });
      return { operation: this.get(operationId, grantId), fresh: true };
    });
  }
  get(id: string, grantId: string): Operation {
    const row = this.db
      .prepare('SELECT * FROM operations WHERE id=? AND grant_id=?')
      .get(id, grantId);
    if (!row) fail('NOT_FOUND', 'Operation is not available to this session.');
    return this.decode(row);
  }
  finish(id: string, status: string, result: unknown) {
    result = this.maskBrowserResult(id, result);
    this.transaction(() => {
      const row = this.db.prepare('SELECT grant_id FROM operations WHERE id=?').get(id);
      if (!row) fail('NOT_FOUND', 'Operation not found.');
      this.db
        .prepare('UPDATE operations SET status=?,result_json=?,updated_at=? WHERE id=?')
        .run(status, JSON.stringify(result), new Date().toISOString(), id);
      if (!['accepted', 'running', 'awaiting_approval'].includes(status))
        this.db
          .prepare("UPDATE approval_intents SET execution_state='settled' WHERE operation_id=?")
          .run(id);
      this.event(String(row.grant_id), id, 'operation.' + status, { status });
    });
  }
  event(grantId: string, operationId: string | null, kind: string, payload: unknown) {
    const sequence = this.db
      .prepare(
        'INSERT INTO events(grant_id,operation_id,kind,payload_json,created_at) VALUES(?,?,?,?,?)',
      )
      .run(
        grantId,
        operationId,
        kind,
        JSON.stringify(payload),
        new Date().toISOString(),
      ).lastInsertRowid;
    this.notifyActivity(grantId);
    // Owner decisions can affect an Agent-owned operation. Preserve its grant
    // scope rather than notifying every active session about an approval.
    if (grantId === 'local-owner' && operationId) {
      const owner = this.db
        .prepare('SELECT grant_id FROM operations WHERE id=?')
        .get(operationId)?.grant_id;
      if (owner && owner !== grantId) this.notifyActivity(String(owner));
    }
    return sequence;
  }
  events(grantId: string, after: number, limit: number) {
    return this.db
      .prepare('SELECT * FROM events WHERE grant_id=? AND seq>? ORDER BY seq LIMIT ?')
      .all(grantId, after, limit)
      .map((row) => ({
        sequence: row.seq,
        operation_id: row.operation_id,
        kind: row.kind,
        payload: JSON.parse(String(row.payload_json)),
        created_at: row.created_at,
      }));
  }
  changes(id: string) {
    return this.db.prepare('SELECT * FROM file_changes WHERE operation_id=? ORDER BY path').all(id);
  }
  revoked(id: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM revoked WHERE grant_id=?').get(id));
  }
  /** Compacting waits only for actively executing operations, not historical unknown outcomes. */
  hasBlockingOperationsForCompact(grantId: string) {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM operations WHERE grant_id=? AND status IN ('accepted','running') LIMIT 1")
        .get(grantId),
    );
  }
  revoke(id: string, reason: RevocationReason = 'owner_revoked') {
    this.transaction(() => {
      const previous = this.revocationReason(id);
      const effective =
        previous &&
        !softRevocations.has(previous) &&
        !(previous === 'legacy_unknown' && !softRevocations.has(reason))
          ? previous
          : reason;
      this.db.prepare('INSERT OR IGNORE INTO revoked(grant_id) VALUES(?)').run(id);
      this.db
        .prepare(
          'INSERT INTO grant_revocation_reasons VALUES(?,?,?) ON CONFLICT(grant_id) DO UPDATE SET reason=excluded.reason',
        )
        .run(id, effective, new Date().toISOString());
      this.cancelUserInputsInTransaction(id, effective);
      if (effective!=='legacy_unknown' && !softRevocations.has(effective)) {
        const pending = this.db
          .prepare(
            "SELECT a.operation_id FROM approvals a JOIN operations o ON o.id=a.operation_id LEFT JOIN approval_intents i ON i.operation_id=a.operation_id WHERE o.grant_id=? AND (a.state='pending' OR (a.state='approved' AND i.execution_state='not_started'))",
          )
          .all(id);
        for (const row of pending) {
          const operationId = String(row.operation_id),
            now = new Date().toISOString();
          this.db
            .prepare(
              "UPDATE approvals SET state='cancelled',decision_note=?,decided_at=? WHERE operation_id=?",
            )
            .run(effective, now, operationId);
          this.db
            .prepare(
              "UPDATE operations SET status='cancelled',result_json=?,updated_at=? WHERE id=?",
            )
            .run(
              JSON.stringify({
                error: {
                  code: 'APPROVAL_CANCELLED',
                  message: 'The owner or session lifecycle cancelled this pending operation.',
                },
                reason: effective,
              }),
              now,
              operationId,
            );
          this.db
            .prepare("UPDATE approval_intents SET execution_state='settled' WHERE operation_id=?")
            .run(operationId);
          this.event(id, operationId, 'approval.cancelled', { reason: effective });
        }
      }
      this.pruneRevokedCompletedReceipts(id);
    });
  }
  private tableExists(name: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
    );
  }
  /** Completed transport receipts for revoked grants can never be replayed
   * because Host.authenticate() rejects every revoked grant with GRANT_REVOKED. */
  pruneRevokedCompletedReceipts(grantId?: string): number {
    if (!this.hasToolReceiptsTable) {
      if (!this.tableExists('tool_transport_receipts')) return 0;
      this.hasToolReceiptsTable = true;
    }
    if (!this.hasToolReceiptChunksTable && this.tableExists('tool_transport_receipt_chunks')) {
      this.hasToolReceiptChunksTable = true;
    }
    if (grantId !== undefined && !this.revoked(grantId)) return 0;
    return this.transaction(() => {
      if (grantId !== undefined) {
        if (this.hasToolReceiptChunksTable) {
          this.db
            .prepare(
              `DELETE FROM tool_transport_receipt_chunks
               WHERE grant_id=?
                 AND request_id IN (
                   SELECT request_id FROM tool_transport_receipts
                   WHERE grant_id=? AND state='completed'
                 )`,
            )
            .run(grantId, grantId);
        }
        const deleted = this.db
          .prepare("DELETE FROM tool_transport_receipts WHERE grant_id=? AND state='completed'")
          .run(grantId);
        return Number(deleted.changes ?? 0);
      }
      if (this.hasToolReceiptChunksTable) {
        this.db
          .prepare(
            `DELETE FROM tool_transport_receipt_chunks
             WHERE grant_id IN (SELECT grant_id FROM revoked)
               AND EXISTS(
                 SELECT 1 FROM tool_transport_receipts r
                 WHERE r.grant_id=tool_transport_receipt_chunks.grant_id
                   AND r.request_id=tool_transport_receipt_chunks.request_id
                   AND r.state='completed'
               )`,
          )
          .run();
      }
      const deleted = this.db
        .prepare(
          "DELETE FROM tool_transport_receipts WHERE state='completed' AND grant_id IN (SELECT grant_id FROM revoked)",
        )
        .run();
      return Number(deleted.changes ?? 0);
    });
  }
  revocationReason(id: string): string | null {
    const row = this.db
      .prepare('SELECT reason FROM grant_revocation_reasons WHERE grant_id=?')
      .get(id);
    return row ? String(row.reason) : this.revoked(id) ? 'legacy_unknown' : null;
  }
  /** Native questions can only resume the live request that originally asked them. */
  cancelUserInputs(grantId: string | undefined, reason: string) {
    this.transaction(() => this.cancelUserInputsInTransaction(grantId, reason));
  }
  private cancelUserInputsInTransaction(grantId: string | undefined, reason: string) {
    const rows = this.db.prepare("SELECT id,grant_id FROM operations WHERE tool='agent_user_input' AND status IN ('accepted','running')" +
      (grantId ? ' AND grant_id=?' : '')).all(...(grantId ? [grantId] : []));
    for (const row of rows) {
      this.db.prepare("UPDATE operations SET status='cancelled',result_json=?,updated_at=? WHERE id=?")
        .run(JSON.stringify({state:'cancelled',reason}), new Date().toISOString(), row.id);
      this.event(String(row.grant_id), String(row.id), 'question.cancelled', {reason});
    }
  }
  userInputs(includeResolved = false, grantIds?: string[]) {
    if (grantIds?.length === 0) return [];
    return this.db.prepare(`SELECT o.*,r.payload_json FROM operations o
      JOIN operation_requests r ON r.operation_id=o.id WHERE o.tool='agent_user_input'
      ${includeResolved ? '' : "AND o.status IN ('accepted','running')"}
      ${grantIds ? 'AND o.grant_id IN (SELECT value FROM json_each(?))' : ''} ORDER BY o.rowid`)
      .all(...(grantIds ? [JSON.stringify(grantIds)] : []))
      .map(row => ({operation: this.decode(row), request: JSON.parse(String(row.payload_json))}));
  }
  localGet(id: string): Operation {
    const row = this.db.prepare('SELECT * FROM operations WHERE id=?').get(id);
    if (!row) fail('NOT_FOUND', 'Operation not found.');
    return this.decode(row);
  }
  lookup(grantId: string, key: string) {
    const row = this.db
      .prepare('SELECT * FROM operations WHERE grant_id=? AND key=?')
      .get(grantId, key);
    return row ? this.decode(row) : null;
  }
  localList(limit = 100) {
    return this.db
      .prepare(
        `SELECT o.*, r.note AS rec_note, r.created_at AS rec_created_at,
                r.inspection_hash AS rec_inspection_hash, r.previous_status AS rec_previous_status
         FROM operations o
         LEFT JOIN reconciliations r ON r.operation_id=o.id
         ORDER BY o.rowid DESC LIMIT ?`,
      )
      .all(limit)
      .map((row) => ({
        ...this.decode(row),
        reconciliation:
          row.rec_inspection_hash != null
            ? {
                note: String(row.rec_note),
                created_at: String(row.rec_created_at),
                inspection_hash: String(row.rec_inspection_hash),
                previous_status: String(row.rec_previous_status),
              }
            : null,
      }));
  }
  operationCount() {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM operations').get()?.n ?? 0);
  }
  page(before: number | undefined, limit: number, grantIds?: string[]) {
    if (grantIds?.length === 0) return { operations: [], next_cursor: null };
    const rows = this.db
      .prepare(
        'SELECT rowid AS cursor,* FROM operations WHERE rowid<?' +
          (grantIds ? ' AND grant_id IN (' + grantIds.map(() => '?').join(',') + ')' : '') +
          ' ORDER BY rowid DESC LIMIT ?',
      )
      .all(before ?? Number.MAX_SAFE_INTEGER, ...(grantIds ?? []), limit + 1);
    const items = rows.slice(0, limit);
    return {
      operations: items.map((row) => this.decode(row)),
      next_cursor: rows.length > limit ? Number(items[items.length - 1].cursor) : null,
    };
  }
  localEvents(after = 0, limit = 200) {
    return this.db
      .prepare('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?')
      .all(after, limit)
      .map((row) => ({
        sequence: Number(row.seq),
        grant_id: String(row.grant_id),
        operation_id: row.operation_id,
        kind: String(row.kind),
        payload: JSON.parse(String(row.payload_json)),
        created_at: String(row.created_at),
      }));
  }
  reconciliation(id: string) {
    const row = this.db
      .prepare(
        'SELECT note,created_at,inspection_hash,previous_status FROM reconciliations WHERE operation_id=?',
      )
      .get(id);
    return row
      ? {
          note: String(row.note),
          created_at: String(row.created_at),
          inspection_hash: String(row.inspection_hash),
          previous_status: String(row.previous_status),
        }
      : null;
  }
  reconciliationsByIds(ids: string[]) {
    const result = new Map<string, NonNullable<ReturnType<Store['reconciliation']>>>();
    if (!ids.length) return result;
    const rows = this.db
      .prepare(
        `SELECT operation_id,note,created_at,inspection_hash,previous_status
         FROM reconciliations WHERE operation_id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids));
    for (const row of rows) {
      result.set(String(row.operation_id), {
        note: String(row.note),
        created_at: String(row.created_at),
        inspection_hash: String(row.inspection_hash),
        previous_status: String(row.previous_status),
      });
    }
    return result;
  }
  requestApproval(operationId: string, policyHash: string, envelope?: ApprovalEnvelope) {
    this.transaction(() => {
      const op = this.localGet(operationId);
      this.db
        .prepare('INSERT INTO approvals VALUES(?,?,?,NULL,?,NULL)')
        .run(operationId, policyHash, 'pending', new Date().toISOString());
      if (envelope)
        this.db
          .prepare('INSERT INTO approval_intents VALUES(?,?,?,NULL,NULL)')
          .run(operationId, JSON.stringify(envelope), 'pending');
      this.db
        .prepare(
          "UPDATE operations SET status='awaiting_approval',result_json=?,updated_at=? WHERE id=?",
        )
        .run(
          JSON.stringify({
            approval_required: true,
            ...(envelope?.browser_upload ? { browser_upload: envelope.browser_upload } : {}),
            ...(envelope?.approval_reason ? { approval_reason: envelope.approval_reason } : {}),
            ...(envelope?.external_paths ? { external_paths: envelope.external_paths } : {}),
          }),
          new Date().toISOString(),
          operationId,
        );
      this.event(op.grant_id, operationId, 'approval.requested', { tool: op.tool });
    });
  }
  pendingApprovals() {
    return this.db
      .prepare(
        `SELECT a.*,o.tool,o.grant_id,o.status AS operation_status,o.request_hash,
          i.execution_state,i.envelope_json,r.payload_json,g.reason AS revocation_reason,v.grant_id AS revoked_id
        FROM approvals a JOIN operations o ON o.id=a.operation_id
        JOIN operation_requests r ON r.operation_id=a.operation_id
        LEFT JOIN approval_intents i ON i.operation_id=a.operation_id
        LEFT JOIN grant_revocation_reasons g ON g.grant_id=o.grant_id
        LEFT JOIN revoked v ON v.grant_id=o.grant_id
        WHERE a.state='pending' OR (a.state='approved' AND i.execution_state='not_started' AND o.status='accepted')
        ORDER BY a.created_at`,
      )
      .all()
      .map((r) => {
        const envelope: ApprovalEnvelope | null = r.envelope_json === null
          ? null : JSON.parse(String(r.envelope_json));
        const revocation = r.revocation_reason !== null ? String(r.revocation_reason)
          : r.revoked_id !== null ? 'legacy_unknown' : null;
        return {
          operation_id: String(r.operation_id),
          policy_hash: String(r.policy_hash),
          tool: String(r.tool),
          grant_id: String(r.grant_id),
          created_at: String(r.created_at),
          approval_state: String(r.state),
          operation_status: String(r.operation_status),
          execution_state: r.execution_state ? String(r.execution_state) : null,
          request: this.publicRequest(String(r.tool), {
            ...JSON.parse(String(r.payload_json)),
            ...(envelope?.resolved_command ? { resolved_executable: envelope.resolved_command.executable,
              resolved_cwd: envelope.resolved_command.cwd,
              ...(envelope.resolved_command.prefix_args?.length
                ? { resolved_prefix_args: envelope.resolved_command.prefix_args }
                : {}) } : {}),
          }),
          request_hash: String(r.request_hash),
          revalidation_required: !envelope ||
            (revocation === 'legacy_unknown' && envelope.origin !== 'owner_revalidated'),
          source_session_id:
            typeof envelope?.grant.session_id === 'string'
              ? String(envelope.grant.session_id)
              : null,
          revocation_reason: revocation,
          content_redacted: ['changes_apply', 'browser_action', 'browser_batch', 'agent_native_approval'].includes(String(r.tool)),
          approval_reason: envelope?.approval_reason ?? null,
          browser_upload: envelope?.browser_upload ?? null,
          external_paths: envelope?.external_paths ?? [],
          preview_files: envelope?.preview_files ?? [],
        };
      });
  }
  private publicRequest(tool: string, request: Record<string, unknown>): Record<string, unknown> {
    if (tool === 'agent_native_approval') {
      const {input, ...metadata} = request;
      return {...metadata,input_redacted:true};
    }
    if (tool === 'browser_action' && typeof request.value === 'string') {
      const { value, ...rest } = request;
      return { ...rest, value_redacted: true, value_length: value.length };
    }
    if (tool === 'browser_eval' && typeof request.expression === 'string') {
      const { expression, ...rest } = request;
      return { ...rest, expression_redacted: true, expression_length: expression.length };
    }
    if (tool === 'browser_batch' && Array.isArray(request.steps)) {
      return {
        ...request,
        steps: request.steps.map((step: unknown) => {
          if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
          const record = step as Record<string, unknown>;
          if (typeof record.value !== 'string') return record;
          const { value, ...rest } = record;
          return { ...rest, value_redacted: true, value_length: value.length };
        }),
      };
    }
    if (tool === 'changes_apply' && Array.isArray(request.files))
      return {
        ...request,
        files: request.files.map(({ content, replacements, ...file }) => ({
          ...file,
          content_redacted: true,
          ...(typeof content === 'string'
            ? { content_bytes: Buffer.byteLength(content), content_hash: hash(content) }
            : {
                replacement_count: Array.isArray(replacements) ? replacements.length : 0,
                replacements: Array.isArray(replacements)
                  ? replacements.map((part: { old_text: string; new_text: string }) => ({
                      old_text_bytes: Buffer.byteLength(part.old_text),
                      old_text_hash: hash(part.old_text),
                      new_text_bytes: Buffer.byteLength(part.new_text),
                      new_text_hash: hash(part.new_text),
                    }))
                  : [],
              }),
        })),
      };
    return request;
  }
  approval(id: string) {
    return this.db
      .prepare(
        'SELECT a.*,i.envelope_json,i.execution_state,i.decision_hash,i.claimed_at FROM approvals a LEFT JOIN approval_intents i ON i.operation_id=a.operation_id WHERE a.operation_id=?',
      )
      .get(id);
  }
  approvalEnvelope(id: string): ApprovalEnvelope | null {
    const row = this.db
      .prepare('SELECT envelope_json FROM approval_intents WHERE operation_id=?')
      .get(id);
    return row ? JSON.parse(String(row.envelope_json)) : null;
  }
  replaceApprovalEnvelope(id: string, policyHash: string, envelope: ApprovalEnvelope) {
    this.transaction(() => {
      const approval = this.approval(id),
        op = this.localGet(id);
      if (approval?.state !== 'pending' || op.status !== 'awaiting_approval')
        fail('VERSION_CONFLICT', 'Only pending operations can be prepared for review.');
      this.db
        .prepare(
          'INSERT INTO approval_intents VALUES(?,?,?,NULL,NULL) ON CONFLICT(operation_id) DO UPDATE SET envelope_json=excluded.envelope_json,execution_state=excluded.execution_state,decision_hash=NULL,claimed_at=NULL',
        )
        .run(id, JSON.stringify(envelope), 'pending');
      this.db
        .prepare('UPDATE approvals SET policy_hash=? WHERE operation_id=?')
        .run(policyHash, id);
      this.event('local-owner', id, 'approval.revalidated', {
        request_hash: op.request_hash,
        executed: false,
      });
    });
  }
  hasDecidedApprovals(): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM approvals WHERE state IN ('approved','denied') LIMIT 1")
        .get(),
    );
  }
  approvalOutcomes(grantId: string) {
    return this.db
      .prepare(
        'SELECT a.operation_id,a.state,a.decided_at,o.tool,o.status,o.result_json,i.envelope_json FROM approvals a JOIN operations o ON o.id=a.operation_id LEFT JOIN approval_intents i ON i.operation_id=a.operation_id WHERE o.grant_id=? ORDER BY a.created_at',
      )
      .all(grantId)
      .map((row) => ({
        operation_id: String(row.operation_id),
        tool: String(row.tool),
        approval_state: String(row.state),
        operation_status: String(row.status),
        source_session_id:
          row.envelope_json &&
          typeof JSON.parse(String(row.envelope_json)).grant.session_id === 'string'
            ? String(JSON.parse(String(row.envelope_json)).grant.session_id)
            : null,
        result: row.result_json ? JSON.parse(String(row.result_json)) : null,
        decided_at: row.decided_at ? String(row.decided_at) : null,
      }));
  }
  claimApprovedOperation(id: string): boolean {
    return this.transaction(() => {
      const approval = this.approval(id),
        operation = this.localGet(id);
      if (
        approval?.state !== 'approved' ||
        approval.execution_state !== 'not_started' ||
        operation.status !== 'accepted'
      )
        return false;
      this.db
        .prepare(
          "UPDATE approval_intents SET execution_state='claimed',claimed_at=? WHERE operation_id=?",
        )
        .run(new Date().toISOString(), id);
      this.db
        .prepare("UPDATE operations SET status='running',updated_at=? WHERE id=?")
        .run(new Date().toISOString(), id);
      this.event('local-owner', id, 'approval.execution_claimed', { automatic_replay: false });
      return true;
    });
  }
  /** Retire only a legacy approval that has demonstrably never entered
   * execution. Unknown, claimed and already-running effects are untouched. */
  failUnstartedApproval(id:string,error:{code:string;message:string}):boolean {
    return this.transaction(()=>{
      const approval=this.approval(id),operation=this.localGet(id);
      const pending=operation.status==='awaiting_approval'&&approval?.state==='pending'&&
        (!approval.execution_state||approval.execution_state==='pending');
      const approved=operation.status==='accepted'&&approval?.state==='approved'&&approval.execution_state==='not_started';
      if((!pending&&!approved)||approval?.claimed_at||this.changes(id).length)return false;
      const now=new Date().toISOString();
      this.db.prepare("UPDATE approvals SET state='cancelled',decision_note='execution_validation_failed',decided_at=? WHERE operation_id=?").run(now,id);
      this.db.prepare("UPDATE approval_intents SET execution_state='settled' WHERE operation_id=?").run(id);
      this.db.prepare("UPDATE operations SET status='failed',result_json=?,updated_at=? WHERE id=?")
        .run(JSON.stringify({executed:false,phase:'execution_revalidation',error}),now,id);
      this.event(operation.grant_id,id,'operation.failed',{status:'failed',executed:false,reason:error.code});
      return true;
    });
  }
  operationRequest(id: string) {
    const row = this.db
      .prepare('SELECT payload_json FROM operation_requests WHERE operation_id=?')
      .get(id);
    if (!row) fail('STATE_UNKNOWN', 'Original request was not recorded by this Host version.');
    return JSON.parse(String(row.payload_json)) as Record<string, unknown>;
  }
  operationSource(id: string): NativeAgentSource | null {
    const row = this.db.prepare('SELECT source_json FROM operation_sources WHERE operation_id=?').get(id);
    return row ? nativeAgentSourceSchema.parse(JSON.parse(String(row.source_json))) : null;
  }
  decideApproval(operationId: string, approved: boolean, note: string) {
    this.transaction(() => {
      const op = this.localGet(operationId),
        approval = this.approval(operationId);
      if (
        approval &&
        ((approved && approval.state === 'approved') || (!approved && approval.state === 'denied'))
      )
        return false;
      if (approval?.state === 'cancelled')
        fail(
          'GRANT_REVOKED',
          'This pending operation was cancelled by an explicit stop or revocation.',
        );
      if (!approval || approval.state !== 'pending' || op.status !== 'awaiting_approval')
        fail('VERSION_CONFLICT', 'Approval is no longer pending.');
      this.db
        .prepare('UPDATE approvals SET state=?,decision_note=?,decided_at=? WHERE operation_id=?')
        .run(approved ? 'approved' : 'denied', note, new Date().toISOString(), operationId);
      this.db
        .prepare('UPDATE operations SET status=?,result_json=?,updated_at=? WHERE id=?')
        .run(
          approved ? 'accepted' : 'denied',
          JSON.stringify({ approval: approved ? 'approved' : 'denied' }),
          new Date().toISOString(),
          operationId,
        );
      this.db
        .prepare(
          'UPDATE approval_intents SET execution_state=?,decision_hash=? WHERE operation_id=?',
        )
        .run(
          approved ? 'not_started' : 'settled',
          hash(
            canonical({ operation_id: operationId, approved, policy_hash: approval.policy_hash }),
          ),
          operationId,
        );
      this.event('local-owner', operationId, approved ? 'approval.approved' : 'approval.denied', {
        note,
      });
      return true;
    });
  }
  reconcile(id: string, inspectionHash: string, note: string, snapshot: unknown) {
    return this.transaction(() => {
      const operation = this.localGet(id);
      if (!['unknown', 'partial'].includes(operation.status))
        fail('INVALID_REQUEST', 'Only unresolved operations can be reconciled.');
      const previous = this.reconciliation(id);
      if (previous) {
        if (previous.inspection_hash !== inspectionHash || previous.note !== note)
          fail('IDEMPOTENCY_CONFLICT', 'This operation already has a reconciliation decision.');
        return previous;
      }
      this.db
        .prepare('INSERT INTO reconciliations VALUES(?,?,?,?,?,?)')
        .run(
          id,
          inspectionHash,
          note,
          operation.status,
          JSON.stringify(snapshot),
          new Date().toISOString(),
        );
      this.event('local-owner', id, 'operation.reconciled', {
        decision: 'keep_current',
        previous_status: operation.status,
        inspection_hash: inspectionHash,
      });
      return this.reconciliation(id)!;
    });
  }
  close() {
    this.activityListeners.clear();
    this.pendingActivity.clear();
    this.db.close();
  }
  private maskBrowserResult(id: string, result: unknown): unknown {
    const row = this.db
      .prepare(
        'SELECT o.tool,r.payload_json FROM operations o LEFT JOIN operation_requests r ON r.operation_id=o.id WHERE o.id=?',
      )
      .get(id);
    if (!row || !['browser_action', 'browser_batch'].includes(String(row.tool)) || !row.payload_json) return result;
    const payload = JSON.parse(String(row.payload_json));
    const secrets: string[] = [];
    if (row.tool === 'browser_action' && typeof payload.value === 'string' && payload.value.length >= 4) {
      secrets.push(payload.value);
    } else if (row.tool === 'browser_batch' && Array.isArray(payload.steps)) {
      for (const step of payload.steps) {
        if (step && typeof step === 'object' && typeof step.value === 'string' && step.value.length >= 4) {
          secrets.push(step.value);
        }
      }
    }
    if (!secrets.length) return result;
    const mask = (item: unknown): unknown => {
      if (typeof item === 'string') {
        let out = item;
        for (const secret of secrets) out = out.replaceAll(secret, '[REDACTED]');
        return out;
      }
      if (Array.isArray(item)) return item.map(mask);
      if (item && typeof item === 'object')
        return Object.fromEntries(Object.entries(item).map(([key, val]) => [key, mask(val)]));
      return item;
    };
    return mask(result);
  }
  private decode(row: Row): Operation {
    const result = row.result_json ? JSON.parse(String(row.result_json)) : null;
    return {
      id: String(row.id),
      grant_id: String(row.grant_id),
      tool: String(row.tool),
      key: String(row.key),
      request_hash: String(row.request_hash),
      status: String(row.status),
      // The row already identifies the tool. Only browser actions can contain
      // an input value that needs the additional request lookup for redaction.
      result:
        row.tool === 'browser_action' || row.tool === 'browser_batch'
          ? this.maskBrowserResult(String(row.id), result)
          : result,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      ...(row.checkout_id != null ? { checkout_id: String(row.checkout_id) } : {}),
      ...(row.checkout_generation != null ? { checkout_generation: Number(row.checkout_generation) } : {}),
    };
  }
}
