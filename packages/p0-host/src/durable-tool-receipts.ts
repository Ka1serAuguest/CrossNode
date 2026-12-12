import type { DatabaseSync } from 'node:sqlite';
import { fail, publicError } from '../../contracts/src/index.ts';
import { canonical, hash } from './hash.ts';
import { createHash } from 'node:crypto';
import { TOOL_RESULT_CHUNK_BYTES } from '../../contracts/src/tool-result-transport.ts';
import type { ToolReceiptManifest } from '../../contracts/src/tool-result-transport.ts';

// Explicit, closed allowlist: new tools and every mutation keep FULL SQLite claims.
const transientReads = new Set([
  'files_read', 'files_search', 'files_list', 'files_stat', 'git_status', 'git_diff', 'rules_read',
  'workspace_info', 'extensions_list', 'skills_read', 'history_search', 'history_read', 'memory_list',
  'memory_read', 'operations_get', 'operations_lookup', 'events_list', 'commands_status', 'commands_output',
  'browser_tabs', 'browser_snapshot', 'browser_screenshot', 'images_read', 'video_frames', 'documents_read',
  'artifacts_read', 'plan_update',
]);
const maxReadBytes = 64 * 1024 * 1024;
interface ReadReceipt {
  requestHash: string;
  bytes?: Buffer;
  manifest?: ToolReceiptManifest;
  touched: number;
}

export interface ToolTransportResponse {
  status: number;
  body: { ok: true; result: unknown } | { ok: false; error: ReturnType<typeof publicError> };
}

/** An HTTP acknowledgement can be lost after an unkeyed tool already ran. The
 * transport identity therefore wraps the complete invocation, under its original
 * grant, rather than generating a second tool intent on reconnect. */
export class DurableToolReceipts {
  private db: DatabaseSync;
  private running = new Map<string, Promise<ToolTransportResponse>>();
  private savepointSerial = 0;
  private reads = new Map<string, ReadReceipt>();
  private readBytes = 0;

  private cachedRead(key: string, requestHash: string) {
    const cached = this.reads.get(key);
    if (!cached) return;
    if (cached.requestHash !== requestHash)
      fail('IDEMPOTENCY_CONFLICT', 'This transport identity already belongs to another tool request or scope.');
    cached.touched = Date.now();
    return cached;
  }

  // Never evict in-flight reads. Under pressure, spill to the original durable path
  // so active chunk transfers and their retry identities remain intact.
  private canCacheRead() {
    if (this.reads.size < 512 && this.readBytes < maxReadBytes) return true;
    const cutoff = Date.now() - 120_000;
    for (const [key, entry] of this.reads) {
      if (entry.bytes && entry.touched < cutoff) {
        this.readBytes -= entry.bytes.length;
        this.reads.delete(key);
      }
    }
    return this.reads.size < 512 && this.readBytes < maxReadBytes;
  }

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS tool_transport_receipts(
      grant_id TEXT NOT NULL, request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      state TEXT NOT NULL, response_json TEXT, response_size INTEGER, response_sha256 TEXT,
      storage_kind TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(grant_id,request_id));
      CREATE TABLE IF NOT EXISTS tool_transport_receipt_chunks(
      grant_id TEXT NOT NULL, request_id TEXT NOT NULL, offset INTEGER NOT NULL,
      chunk_blob BLOB NOT NULL, chunk_sha256 TEXT NOT NULL,
      PRIMARY KEY(grant_id,request_id,offset));`);
    const columns = new Set(
      db.prepare('PRAGMA table_info(tool_transport_receipts)').all().map((col) => String(col.name)),
    );
    if (!columns.has('response_size'))
      db.exec('ALTER TABLE tool_transport_receipts ADD COLUMN response_size INTEGER');
    if (!columns.has('response_sha256'))
      db.exec('ALTER TABLE tool_transport_receipts ADD COLUMN response_sha256 TEXT');
    if (!columns.has('storage_kind'))
      db.exec('ALTER TABLE tool_transport_receipts ADD COLUMN storage_kind TEXT');
  }

  private withTransaction<T>(work: () => T): T {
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
    const savepoint = `dtr_tx_${++this.savepointSerial}`;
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

  private metadata(grantId: string, scopeHash: string, requestId: string, input: unknown): {
    manifest: ToolReceiptManifest;
    storageKind: 'chunked' | 'inline' | 'legacy';
    legacyBytes?: Buffer;
  } {
    if (!/^[a-f0-9-]{36}$/.test(requestId))
      fail('INVALID_REQUEST', 'A valid tool transport request identity is required.');
    const cached = this.cachedRead(grantId + '/' + requestId, hash(canonical({ scope: scopeHash, input })));
    if (cached) {
      if (!cached.manifest || !cached.bytes)
        fail('TOOL_RESULT_UNCONFIRMED', 'The original tool result is not yet confirmed.');
      return { manifest: cached.manifest, storageKind: 'inline', legacyBytes: cached.bytes };
    }
    const previous = this.db
      .prepare(
        'SELECT request_hash,state,response_size,response_sha256,storage_kind FROM tool_transport_receipts WHERE grant_id=? AND request_id=?',
      )
      .get(grantId, requestId);
    // A chunk read never creates a claim, executes a tool, or waits on a new one.
    if (!previous) fail('NOT_FOUND', 'The original tool receipt was not found.');
    if (previous.request_hash !== hash(canonical({ scope: scopeHash, input })))
      fail('IDEMPOTENCY_CONFLICT', 'This transport identity already belongs to another tool request or scope.');
    if (previous.state !== 'completed')
      fail('TOOL_RESULT_UNCONFIRMED', 'The original tool result is not yet confirmed.');
    if (
      typeof previous.response_sha256 === 'string' &&
      previous.response_size !== null &&
      previous.response_size !== undefined
    ) {
      const storageKind = previous.storage_kind === 'chunked' ? 'chunked' : 'inline';
      return {
        manifest: {
          version: 1,
          request_id: requestId,
          receipt_sha256: previous.response_sha256,
          total_bytes: Number(previous.response_size),
          chunk_bytes: TOOL_RESULT_CHUNK_BYTES,
        },
        storageKind,
      };
    }
    // Legacy rows stored only response_json before persisted metadata/chunks existed.
    const body = this.db
      .prepare('SELECT response_json FROM tool_transport_receipts WHERE grant_id=? AND request_id=?')
      .get(grantId, requestId);
    const bytes = Buffer.from(String(body?.response_json ?? ''), 'utf8');
    return {
      manifest: {
        version: 1,
        request_id: requestId,
        receipt_sha256: createHash('sha256').update(bytes).digest('hex'),
        total_bytes: bytes.length,
        chunk_bytes: TOOL_RESULT_CHUNK_BYTES,
      },
      storageKind: 'legacy',
      legacyBytes: bytes,
    };
  }

  describe(grantId: string, scopeHash: string, requestId: string, input: unknown) {
    return this.metadata(grantId, scopeHash, requestId, input).manifest;
  }

  readChunk(grantId: string, scopeHash: string, requestId: string, input: unknown,
    offset: number, receiptSha256: string) {
    const { manifest, storageKind, legacyBytes } = this.metadata(grantId, scopeHash, requestId, input);
    if (receiptSha256 !== manifest.receipt_sha256)
      fail('RECEIPT_MISMATCH', 'The original tool receipt hash does not match.');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= manifest.total_bytes || offset % TOOL_RESULT_CHUNK_BYTES !== 0)
      fail('INVALID_REQUEST', 'The receipt offset is not a valid chunk boundary.');
    if (storageKind === 'chunked') {
      const row = this.db
        .prepare(
          'SELECT chunk_blob,chunk_sha256 FROM tool_transport_receipt_chunks WHERE grant_id=? AND request_id=? AND offset=?',
        )
        .get(grantId, requestId, offset);
      if (!row || !(row.chunk_blob instanceof Uint8Array))
        fail('NOT_FOUND', 'The original tool receipt chunk was not found.');
      const raw = row.chunk_blob;
      const chunk = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      return { manifest, bytes: chunk, offset, chunk_sha256: String(row.chunk_sha256) };
    }
    let bytes: Buffer;
    if (legacyBytes) {
      bytes = legacyBytes;
    } else {
      const body = this.db
        .prepare('SELECT response_json FROM tool_transport_receipts WHERE grant_id=? AND request_id=?')
        .get(grantId, requestId);
      bytes = Buffer.from(String(body?.response_json ?? ''), 'utf8');
    }
    const chunk = bytes.subarray(offset, Math.min(offset + TOOL_RESULT_CHUNK_BYTES, bytes.length));
    const chunkSha256 =
      offset === 0 && chunk.length === manifest.total_bytes
        ? manifest.receipt_sha256
        : createHash('sha256').update(chunk).digest('hex');
    return { manifest, bytes: chunk, offset, chunk_sha256: chunkSha256 };
  }

  private readCompletedResponse(grantId: string, requestId: string, storageKind: unknown, responseJson: unknown): ToolTransportResponse {
    if (storageKind === 'chunked') {
      const rows = this.db
        .prepare('SELECT chunk_blob FROM tool_transport_receipt_chunks WHERE grant_id=? AND request_id=? ORDER BY offset')
        .all(grantId, requestId);
      const buffers = rows.map((row) => {
        const raw = row.chunk_blob as Uint8Array;
        return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      });
      return JSON.parse(Buffer.concat(buffers).toString('utf8'));
    }
    return JSON.parse(String(responseJson));
  }

  async invoke(grantId: string, scopeHash: string, requestId: string, input: unknown,
    execute: () => Promise<unknown>): Promise<ToolTransportResponse> {
    if (!/^[a-f0-9-]{36}$/.test(requestId))
      fail('INVALID_REQUEST', 'A valid tool transport request identity is required.');
    const requestHash = hash(canonical({ scope: scopeHash, input }));
    const key = grantId + '/' + requestId;
    const cached = this.cachedRead(key, requestHash);
    if (cached) {
      if (cached.bytes) return JSON.parse(cached.bytes.toString('utf8'));
      const live = this.running.get(key);
      if (live) return live;
      fail('TOOL_RESULT_UNCONFIRMED', 'The original tool result is not yet confirmed.');
    }
    const previous = this.db.prepare('SELECT request_hash,state,response_json,storage_kind FROM tool_transport_receipts WHERE grant_id=? AND request_id=?')
      .get(grantId, requestId);
    if (previous) {
      if (previous.request_hash !== requestHash)
        fail('IDEMPOTENCY_CONFLICT', 'This transport identity already belongs to another tool request or scope.');
      if (previous.state === 'completed')
        return this.readCompletedResponse(grantId, requestId, previous.storage_kind, previous.response_json);
      const live = this.running.get(key);
      if (live) return live;
      fail('TOOL_RESULT_UNCONFIRMED', 'The original tool request was accepted before the Host restarted. Reconcile its original operation; it has not been replayed.');
    }
    const tool = (input as { tool?: unknown } | null)?.tool;
    const transient = typeof tool === 'string' && transientReads.has(tool) && this.canCacheRead();
    if (transient) this.reads.set(key, { requestHash, touched: Date.now() });
    const now = new Date().toISOString();
    // FULL-synchronous SQLite claim is committed before execution. A crash
    // between the effect and receipt intentionally remains unconfirmed.
    const claim = () => this.db.prepare("INSERT INTO tool_transport_receipts(grant_id,request_id,request_hash,state,created_at,updated_at) VALUES(?,?,?,'running',?,?)")
      .run(grantId, requestId, requestHash, now, now);
    if (!transient) claim();
    const pending = Promise.resolve().then(async () => {
      let response: ToolTransportResponse;
      try { response = { status: 200, body: { ok: true, result: await execute() } }; }
      catch (error) {
        const safe = publicError(error);
        response = { status: safe.code === 'AUTH_REQUIRED' ? 401 :
          safe.code === 'SCOPE_DENIED' || safe.code.startsWith('GRANT_') ? 403 : 400,
          body: { ok: false, error: safe } };
      }
      const serialized = JSON.stringify(response);
      const bytes = Buffer.from(serialized, 'utf8');
      const responseSha256 = createHash('sha256').update(bytes).digest('hex');
      if (transient) {
        if (this.readBytes + bytes.length <= maxReadBytes) {
          this.readBytes += bytes.length;
          this.reads.set(key, { requestHash, bytes, touched: Date.now(), manifest: {
            version: 1, request_id: requestId, receipt_sha256: responseSha256,
            total_bytes: bytes.length, chunk_bytes: TOOL_RESULT_CHUNK_BYTES,
          } });
          return response;
        }
        this.reads.delete(key);
        claim();
      }
      const completedAt = new Date().toISOString();
      if (bytes.length <= TOOL_RESULT_CHUNK_BYTES) {
        this.db
          .prepare(
            "UPDATE tool_transport_receipts SET state='completed',response_json=?,response_size=?,response_sha256=?,storage_kind='inline',updated_at=? WHERE grant_id=? AND request_id=? AND request_hash=? AND state='running'",
          )
          .run(serialized, bytes.length, responseSha256, completedAt, grantId, requestId, requestHash);
      } else {
        this.withTransaction(() => {
          const updated = this.db
            .prepare(
              "UPDATE tool_transport_receipts SET state='completed',response_json=NULL,response_size=?,response_sha256=?,storage_kind='chunked',updated_at=? WHERE grant_id=? AND request_id=? AND request_hash=? AND state='running'",
            )
            .run(bytes.length, responseSha256, completedAt, grantId, requestId, requestHash);
          if (Number(updated.changes) === 1) {
            const insertChunk = this.db.prepare(
              'INSERT OR REPLACE INTO tool_transport_receipt_chunks(grant_id,request_id,offset,chunk_blob,chunk_sha256) VALUES(?,?,?,?,?)',
            );
            for (let offset = 0; offset < bytes.length; offset += TOOL_RESULT_CHUNK_BYTES) {
              const chunk = bytes.subarray(offset, Math.min(offset + TOOL_RESULT_CHUNK_BYTES, bytes.length));
              const chunkSha = createHash('sha256').update(chunk).digest('hex');
              insertChunk.run(grantId, requestId, offset, chunk, chunkSha);
            }
          }
        });
      }
      return response;
    });
    this.running.set(key, pending);
    try { return await pending; }
    finally {
      this.running.delete(key);
      if (transient && !this.reads.get(key)?.bytes) this.reads.delete(key);
    }
  }
}
