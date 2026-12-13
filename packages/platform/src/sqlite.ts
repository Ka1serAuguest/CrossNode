import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export type SqliteProfile = 'ledger' | 'catalogue' | 'cache' | 'readonly';

export const DEFAULT_WAL_CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;
const LEGACY_COMPACTION_PAGES = 16384;
const PERIODIC_VACUUM_FREELIST_PAGES = 4096;
const PERIODIC_INCREMENTAL_VACUUM_PAGES = 1024;

export interface OpenSqliteOptions {
  profile?: SqliteProfile;
  busyTimeoutMs?: number;
  cacheSizeKiB?: number;
  foreignKeys?: boolean;
  /** Periodic PRAGMA wal_checkpoint(PASSIVE) interval for writable on-disk WAL databases.
   * Defaults to 5 minutes; set to 0 to disable. */
  walCheckpointIntervalMs?: number;
  /** Opt out of automatic format conversion. No rebuild ever runs during open. */
  skipStartupCompaction?: boolean;
}

export interface SqliteMigration {
  version: number;
  name: string;
  sql?: string;
  up?: (db: DatabaseSync) => void;
}

type Owner = {
  idle: () => boolean;
  running?: Promise<void>;
  quietAt?: string;
};
const owners = new WeakMap<DatabaseSync, Owner>();

/** Only long-lived, exclusively owned databases may upgrade their storage
 * format. Short-lived readers, restores and caches never start a rebuild.
 * The owner drains an in-flight conversion before releasing its Host lock. */
export function enableIdleCompaction(db: DatabaseSync, idle: () => boolean) {
  const owner: Owner = { idle };
  owners.set(db, owner);
  return async () => {
    owners.delete(db);
    await owner.running;
  };
}

// Legacy auto_vacuum=NONE needs one full rewrite to enable incremental reclaim.
// Start only after two quiet checkpoints. The worker uses SQLite's own atomic
// VACUUM transaction, without copying or replacing a live WAL database.
function scheduleLegacyCompaction(db: DatabaseSync, filename: string, owner: Owner) {
  const stamp = String(db.prepare('SELECT total_changes() AS n').get()?.n) + ':' +
    String(db.prepare('PRAGMA data_version').get()?.data_version);
  if (stamp !== owner.quietAt) {
    owner.quietAt = stamp;
    return;
  }
  owner.quietAt = undefined;
  owner.running = (async () => {
    const { Worker } = await import('node:worker_threads');
    if (owners.get(db) !== owner || !db.isOpen || db.isTransaction || !owner.idle()) return;
    const worker = new Worker(`
      const { workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(workerData.filename);
      try {
        db.exec('PRAGMA busy_timeout=0');
        if (db.prepare('PRAGMA auto_vacuum').get().auto_vacuum === 0 &&
            db.prepare('PRAGMA freelist_count').get().freelist_count >= workerData.threshold)
          db.exec('PRAGMA auto_vacuum=INCREMENTAL; VACUUM;');
      } finally { db.close(); }
    `, { eval: true, execArgv: [], workerData: { filename, threshold: LEGACY_COMPACTION_PAGES } });
    await new Promise<void>(resolve => {
      worker.on('error', () => { /* Retry at a later idle checkpoint. */ });
      worker.once('exit', () => resolve());
    });
  })().catch(() => { /* The original database remains usable. */ })
    .finally(() => { owner.running = undefined; });
}

function attachPeriodicWalCheckpoint(db: DatabaseSync, intervalMs: number, filename: string, upgradeLegacy: boolean): void {
  const ref = new WeakRef(db);
  let closed = false;
  const timer = setInterval(() => {
    const target = ref.deref();
    if (closed || !target || !target.isOpen) {
      clearInterval(timer);
      return;
    }
    const owner = owners.get(target);
    if (target.isTransaction || owner?.running) {
      if (owner) owner.quietAt = undefined;
      return;
    }
    try {
      if (owner && !owner.idle()) {
        owner.quietAt = undefined;
      } else {
        const mode = Number(target.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum);
        const free = Number(target.prepare('PRAGMA freelist_count').get()?.freelist_count);
        if (mode === 2 && free >= PERIODIC_VACUUM_FREELIST_PAGES) {
          target.exec(`PRAGMA incremental_vacuum(${PERIODIC_INCREMENTAL_VACUUM_PAGES});`);
        } else if (mode === 0 && upgradeLegacy && owner && free >= LEGACY_COMPACTION_PAGES) {
          scheduleLegacyCompaction(target, filename, owner);
        } else if (owner) {
          owner.quietAt = undefined;
        }
      }
    } catch {
      /* Transient busy/closed errors never interrupt foreground work. */
    }
    try {
      target.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      /* Ignore transient busy/closed errors; passive checkpoint never blocks readers or writers. */
    }
  }, intervalMs);
  timer.unref();

  const stop = () => {
    if (closed) return;
    closed = true;
    const target = ref.deref();
    if (target) owners.delete(target);
    clearInterval(timer);
  };

  const originalClose = db.close.bind(db);
  db.close = () => {
    stop();
    return originalClose();
  };

  const disposable = db as DatabaseSync & { [Symbol.dispose]?: () => void };
  if (typeof disposable[Symbol.dispose] === 'function') {
    const originalDispose = disposable[Symbol.dispose].bind(db);
    disposable[Symbol.dispose] = () => {
      stop();
      return originalDispose();
    };
  }
}

/** Centralized SQLite factory ensuring consistent WAL, busy_timeout, page cache,
 * and durability semantics across catalogue, ledger, backup, and cache databases. */
export function openSqliteDatabase(
  filename: string,
  options: OpenSqliteOptions = {},
): DatabaseSync {
  const profile = options.profile ?? 'catalogue';
  const busyTimeout = Math.max(0, Math.trunc(options.busyTimeoutMs ?? 5000));
  if (profile === 'readonly') {
    const db = new DatabaseSync(filename, { readOnly: true });
    const readonlyCacheKiB = Math.max(1024, Math.trunc(options.cacheSizeKiB ?? 16384));
    const readonlyPragmas = [`PRAGMA cache_size=-${readonlyCacheKiB};`];
    if (busyTimeout > 0) {
      readonlyPragmas.unshift(`PRAGMA busy_timeout=${busyTimeout};`);
    }
    db.exec(readonlyPragmas.join(' '));
    return db;
  }

  const db = new DatabaseSync(filename);
  const isOnDiskDatabase = !!filename.trim() && !filename.includes(':memory:');
  const upgradeLegacy = (profile === 'catalogue' || profile === 'ledger') && !options.skipStartupCompaction;
  if (upgradeLegacy && isOnDiskDatabase) {
    // Empty files can opt in before WAL or the first table is created, for free.
    try {
      if (db.prepare('PRAGMA page_count').get()?.page_count === 0)
        db.exec('PRAGMA auto_vacuum=INCREMENTAL;');
    } catch { /* Preserve normal opening and its existing busy/error semantics. */ }
  }
  const syncMode = profile === 'ledger' ? 'FULL' : 'NORMAL';
  const cacheKiB = Math.max(
    1024,
    Math.trunc(options.cacheSizeKiB ?? (profile === 'cache' ? 8192 : 65536)),
  );
  const pragmas = [
    'PRAGMA journal_mode=WAL;',
    `PRAGMA synchronous=${syncMode};`,
    `PRAGMA busy_timeout=${busyTimeout};`,
    'PRAGMA temp_store=MEMORY;',
    `PRAGMA cache_size=-${cacheKiB};`,
  ];
  if (options.foreignKeys === true) {
    pragmas.push('PRAGMA foreign_keys=ON;');
  }
  db.exec(pragmas.join(' '));

  const checkpointIntervalMs =
    options.walCheckpointIntervalMs === undefined
      ? DEFAULT_WAL_CHECKPOINT_INTERVAL_MS
      : Math.max(0, Math.trunc(options.walCheckpointIntervalMs));
  if (checkpointIntervalMs > 0 && isOnDiskDatabase) {
    attachPeriodicWalCheckpoint(db, checkpointIntervalMs, filename, upgradeLegacy);
  }
  return db;
}

export function ensureSqliteMigrationsTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations(
    namespace TEXT NOT NULL,
    version INTEGER NOT NULL,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    PRIMARY KEY(namespace, version)
  );`);
}

function migrationChecksum(migration: SqliteMigration): string {
  const body = migration.sql ?? migration.up?.toString() ?? '';
  return createHash('sha256')
    .update(`${migration.version}:${migration.name}:${body}`)
    .digest('hex');
}

/** Apply ordered, idempotent versioned schema migrations with checksum verification. */
export function applySqliteMigrations(
  db: DatabaseSync,
  namespace: string,
  migrations: readonly SqliteMigration[],
): { applied: number[]; currentVersion: number } {
  ensureSqliteMigrationsTable(db);
  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i];
    if (!Number.isInteger(item.version) || item.version < 1) {
      throw new Error(`Invalid SQLite migration version: ${item.version}`);
    }
    if (i > 0 && ordered[i - 1].version === item.version) {
      throw new Error(`Duplicate SQLite migration version ${item.version} in ${namespace}`);
    }
  }

  const existingRows = db
    .prepare('SELECT version, checksum FROM schema_migrations WHERE namespace=? ORDER BY version')
    .all(namespace) as Array<{ version: number; checksum: string }>;
  const existing = new Map(existingRows.map((row) => [Number(row.version), String(row.checksum)]));

  const applied: number[] = [];
  for (const migration of ordered) {
    const checksum = migrationChecksum(migration);
    const recorded = existing.get(migration.version);
    if (recorded !== undefined) {
      if (recorded !== checksum) {
        throw new Error(
          `SQLite migration checksum mismatch for ${namespace} v${migration.version} (${migration.name}).`,
        );
      }
      continue;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      if (migration.sql) db.exec(migration.sql);
      if (migration.up) migration.up(db);
      db.prepare(
        'INSERT INTO schema_migrations(namespace, version, name, checksum, applied_at) VALUES(?,?,?,?,?)',
      ).run(namespace, migration.version, migration.name, checksum, new Date().toISOString());
      db.exec('COMMIT');
      applied.push(migration.version);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const maxExisting = existingRows.length ? Number(existingRows[existingRows.length - 1].version) : 0;
  const maxApplied = applied.length ? applied[applied.length - 1] : 0;
  return { applied, currentVersion: Math.max(maxExisting, maxApplied) };
}
