import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { backup, type DatabaseSync } from 'node:sqlite';
import { openSqliteDatabase } from '../../platform/src/sqlite.ts';
import { CrossnodeError } from '../../contracts/src/index.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import { inside } from '../../p0-host/src/files.ts';
import { acquireHostLock, type HostLock } from '../../p0-host/src/lock.ts';

export const UPDATE_SCHEMA_VERSION = 1;
const markerName = 'update-schema.json';
export type UpdateBlocker = { code: string; count: number; message: string };
export type UpdateTarget = { version: string; schema_version: number };
type ProjectDatabase = { id: string; state_dir: string; database?: DatabaseSync;
  binding?: { node_id: string; workspace_root: string } };
export type UpdatePrepareResult = { ready: false; blockers: UpdateBlocker[] } | { ready: true; checkpoint_id: string; expires_at: number };

function reject(code: string, message: string): never {
  const error = new CrossnodeError(code, message); markRequestRejected(error); throw error;
}
async function realDirectory(directory: string) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(path.resolve(directory), await fs.realpath(directory)) !== '')
    reject('UPDATE_STATE_UNSAFE', 'Update state must be a real local directory.');
}
async function regular(file: string) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    reject('UPDATE_STATE_UNSAFE', 'Update state contains a linked or special file.');
  return stat;
}
/** Call before constructing a Host/Backend: legacy unmarked state is schema 1. Never writes. */
export async function assertUpdateSchemaCompatible(stateDirectory: string, supported = UPDATE_SCHEMA_VERSION) {
  if (!Number.isSafeInteger(supported) || supported < 1) reject('UPDATE_SCHEMA_UNSUPPORTED', 'Unsupported application data schema.');
  await realDirectory(stateDirectory);
  const filename = path.join(stateDirectory, markerName);
  const exists = await fs.lstat(filename).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
  if (!exists) return { schema_version: 1, legacy: true };
  const stat = await regular(filename);
  if (stat.size > 4096) reject('UPDATE_SCHEMA_UNSUPPORTED', 'State version marker is invalid.');
  let marker: any;
  try { marker = JSON.parse(await fs.readFile(filename, 'utf8')); } catch { reject('UPDATE_SCHEMA_UNSUPPORTED', 'State version marker is invalid.'); }
  if (marker.format !== 1 || !Number.isSafeInteger(marker.schema_version) || marker.schema_version < 1 || marker.schema_version > supported)
    reject('UPDATE_SCHEMA_UNSUPPORTED', 'This version cannot open the newer workbench data.');
  return { schema_version: marker.schema_version as number, legacy: false };
}

/** Private native-install coordination. No updater mutation is exposed through Owner RPC. */
export class UpdateCoordinator {
  private phase: 'idle' | 'checking' | 'prepared' = 'idle';
  private generation = 0;
  private checkpoint?: string;
  private target?: UpdateTarget;
  private lastBlockers: UpdateBlocker[] = [];
  private pending?: Promise<UpdatePrepareResult>;
  private expiry?: ReturnType<typeof setTimeout>;
  private expiresAt?: number;
  private cancelling?: Promise<ReturnType<UpdateCoordinator['status']>>;
  private projectLocks = new Map<string, HostLock>();
  private closed = false;
  readonly ports: {
    stateDirectory: string; catalogue: DatabaseSync;
    projects(): ProjectDatabase[];
    blockers(): UpdateBlocker[];
    externalBlockers?(): Promise<UpdateBlocker[]>;
    releaseExternal?(): Promise<void>;
  };
  constructor(ports: UpdateCoordinator['ports']) { this.ports = ports; }
  get gated() { return this.phase !== 'idle'; }
  status() {
    return { phase: this.phase, target_version: this.target?.version ?? null,
      checkpoint_id: this.checkpoint ?? null, expires_at: this.expiresAt ?? null,
      blockers: [...this.lastBlockers], schema_version: UPDATE_SCHEMA_VERSION };
  }
  assertAvailable() {
    if (this.gated) reject('UPDATE_IN_PROGRESS', 'Crossnode is preparing an update. This request was not started; keep the draft and retry after restart.');
  }
  prepare(target: UpdateTarget): Promise<UpdatePrepareResult> {
    if (process.env.CROSSNODE_SANDBOX === '1') {
      reject('UPDATE_DISABLED_IN_SANDBOX', 'Automatic updates are disabled in sandbox mode.');
    }
    if (process.env.CROSSNODE_DISABLE_AUTO_UPDATE === '1') {
      reject('UPDATE_DISABLED_CUSTOM_BUILD', 'Automatic updates are disabled for custom fork builds.');
    }
    if (this.closed) reject('UPDATE_HOST_CLOSING', 'Desktop Host is closing.');
    if (this.cancelling) reject('UPDATE_IN_PROGRESS', 'Previous update preparation is still being released.');
    if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,79}$/.test(target.version) || target.schema_version !== UPDATE_SCHEMA_VERSION)
      reject('UPDATE_SCHEMA_UNSUPPORTED', 'This installer supports only data schema 1.');
    if (this.pending || this.gated) {
      if (this.target?.version !== target.version || this.target.schema_version !== target.schema_version)
        reject('UPDATE_IN_PROGRESS', 'Another update is being prepared.');
      if (!this.pending && this.phase !== 'prepared')
        reject('UPDATE_IN_PROGRESS', 'Previous update preparation has not finished releasing its resources.');
      if (this.phase === 'prepared' && (this.expiresAt ?? 0) <= Date.now())
        reject('UPDATE_PREPARATION_EXPIRED', 'Update preparation expired. Cancel and prepare the update again.');
      return this.pending ?? Promise.resolve({ ready: true, checkpoint_id: this.checkpoint!, expires_at: this.expiresAt! });
    }
    // Claim before the first await. Busy attempts immediately release the claim.
    this.phase = 'checking'; this.target = { ...target }; this.lastBlockers = [];
    const generation = ++this.generation;
    let immediate: UpdateBlocker[];
    try { immediate = this.ports.blockers(); } catch (error) { this.phase = 'idle'; throw error; }
    if (immediate.length) { this.lastBlockers = immediate; this.phase = 'idle'; return Promise.resolve({ ready: false, blockers: immediate }); }
    const pending = this.prepareOwned(target, generation);
    this.pending = pending;
    void pending.finally(() => { if (this.pending === pending) this.pending = undefined; }).catch(() => {});
    return pending;
  }
  cancel(): Promise<ReturnType<UpdateCoordinator['status']>> {
    if (this.cancelling) return this.cancelling;
    ++this.generation; clearTimeout(this.expiry); this.expiresAt = undefined;
    // Even an idle cancellation owns the gate until release has finished. This
    // prevents a new prepare from being accidentally cleared by an older cancel.
    this.phase = 'checking';
    const pending = (async () => {
      await this.pending?.catch(() => {});
      await this.releaseResources();
      this.phase = 'idle'; this.checkpoint = undefined; this.target = undefined;
      return this.status();
    })();
    this.cancelling = pending;
    void pending.finally(() => { if (this.cancelling === pending) this.cancelling = undefined; }).catch(() => {});
    return pending;
  }
  async close() { this.closed = true; await this.cancel(); }
  private async releaseResources() {
    for (const [key, lock] of this.projectLocks) {
      await lock.close(); this.projectLocks.delete(key);
    }
    await this.ports.releaseExternal?.();
  }
  private async prepareOwned(target: UpdateTarget, generation: number): Promise<UpdatePrepareResult> {
    const current = () => { if (generation !== this.generation) reject('UPDATE_CANCELLED', 'Update preparation was cancelled.'); };
    try {
      const external = await this.ports.externalBlockers?.() ?? [];
      current();
      const blockers = [...this.ports.blockers(), ...external];
      if (blockers.length) { this.lastBlockers = blockers; await this.releaseResources(); if (!this.cancelling) this.phase = 'idle'; return { ready: false, blockers }; }
      await assertUpdateSchemaCompatible(this.ports.stateDirectory);
      const id = 'update_' + randomUUID();
      const parent = path.join(this.ports.stateDirectory, 'update-checkpoints');
      await fs.mkdir(parent, { recursive: true, mode: 0o700 }); await realDirectory(parent);
      const directory = path.join(parent, id);
      await fs.mkdir(directory, { mode: 0o700 });
      const files: Array<{ file: string; sha256: string; bytes: number }> = [];
      const copy = async (db: DatabaseSync, name: string) => {
        current(); await backup(db, path.join(directory, name));
        const bytes = await fs.readFile(path.join(directory, name));
        files.push({ file: name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
      };
      await copy(this.ports.catalogue, 'catalogue.sqlite');
      const projectBindings = [];
      const projects = this.ports.projects();
      const identities = new Set<string>();
      for (const project of projects) {
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(project.id) || !path.isAbsolute(project.state_dir) ||
            (!inside(this.ports.stateDirectory, project.state_dir) && !project.binding) || identities.has(project.id))
          reject('UPDATE_STATE_UNSAFE', 'A project database has no verified workbench binding.');
        identities.add(project.id);
        await realDirectory(project.state_dir);
        const filename = path.join(project.state_dir, 'operations.sqlite'); await regular(filename);
        if (!project.database && !this.projectLocks.has(project.state_dir)) {
          try {
            const lock = await acquireHostLock(project.state_dir); this.projectLocks.set(project.state_dir, lock);
            void lock.lost?.then(() => this.cancel()).catch(() => {});
          } catch (error) {
            if ((error as { code?: string }).code !== 'BUSY') throw error;
            const blockers = [{ code: 'PROJECT_STATE_IN_USE', count: 1, message: '另一个 Host 正在使用保留项目，请停止后重试。' }];
            this.lastBlockers = blockers; await this.releaseResources(); if (!this.cancelling) this.phase = 'idle';
            return { ready: false, blockers };
          }
        }
        const owned = project.database ? undefined : openSqliteDatabase(filename, { profile: 'readonly' });
        try {
          const database = project.database ?? owned!;
          if (project.binding) {
            if (!path.isAbsolute(project.binding.workspace_root))
              reject('UPDATE_STATE_UNSAFE', 'Project catalogue workspace path is invalid.');
            if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata'").get())
              reject('UPDATE_STATE_UNSAFE', 'Project database ownership metadata is missing.');
            for (const [key, expected] of Object.entries({ schema: '1', workspace: project.id,
              node: project.binding.node_id, path: path.resolve(project.binding.workspace_root) }))
              if (database.prepare('SELECT value FROM metadata WHERE key=?').get(key)?.value !== expected)
                reject('UPDATE_STATE_UNSAFE', 'Project database ownership metadata does not match its catalogue.');
            // Historical workspace files may have moved or been deleted. The
            // checkpoint reads only the registered, locked state database; it
            // does not reopen the project or replace its original root identity.
          }
          if (database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operations'").get() &&
              database.prepare("SELECT 1 FROM operations WHERE status IN ('accepted','running','awaiting_approval') LIMIT 1").get()) {
            const blockers = [{ code: 'OPERATIONS_PENDING', count: 1, message: '保留项目中仍有未结束的执行或审批。' }];
            this.lastBlockers = blockers; await this.releaseResources(); if (!this.cancelling) this.phase = 'idle'; return { ready: false, blockers };
          }
          await copy(database, 'project-' + project.id + '.sqlite');
        }
        finally { owned?.close(); }
        // Catalogue config_json remains authoritative. Never serialize escaping
        // relative paths into a future restore manifest for adopted projects.
        projectBindings.push({ id: project.id, database_file: 'project-' + project.id + '.sqlite', state_binding: 'catalogue' });
      }
      current();
      const late = this.ports.blockers();
      if (late.length) { this.lastBlockers = late; await this.releaseResources(); if (!this.cancelling) this.phase = 'idle'; return { ready: false, blockers: late }; }
      await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ format: 1, id,
        target_version: target.version, schema_version: target.schema_version, created_at: new Date().toISOString(),
        phase: 'prepared', automatic_restore: false, contains_project_files: false,
        credentials: 'kept-in-original-vault', projects: projectBindings, files }), { flag: 'wx', mode: 0o600 });
      const temporary = path.join(this.ports.stateDirectory, markerName + '.' + id + '.tmp');
      await fs.writeFile(temporary, JSON.stringify({ format: 1, schema_version: UPDATE_SCHEMA_VERSION }), { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, path.join(this.ports.stateDirectory, markerName));
      current();
      this.checkpoint = id; this.phase = 'prepared';
      this.expiresAt = Date.now() + 120000;
      this.expiry = setTimeout(() => { void this.cancel().catch(() => {}); }, 120000); this.expiry.unref();
      return { ready: true, checkpoint_id: id, expires_at: this.expiresAt };
    } catch (error) { await this.releaseResources(); if (!this.cancelling) this.phase = 'idle'; this.checkpoint = undefined; this.expiresAt = undefined; throw error; }
  }
}
