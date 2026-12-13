import { randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fail, publicError } from '../../contracts/src/index.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import { ExtensionRegistry } from '../../extensions/src/registry.ts';
import { SkillDownloadClient, type SkillDownloadReady } from '../../extensions/src/skill-download.ts';
import {
  skillDefinitionSchema,
  type ExtensionProvider,
  type ExtensionRecord,
} from '../../extensions/src/contracts.ts';

export type SkillInstallScope =
  | { type: 'global' }
  | { type: 'provider'; target_id: ExtensionProvider }
  | { type: 'project' | 'agent'; target_id: string };
export type SkillInstallJob = {
  id: string; source: string; scope: SkillInstallScope | null; providers?: ExtensionProvider[];
  state: 'downloading' | 'authentication_required' | 'installed' | 'failed' | 'cancelled';
  created_at: string; updated_at: string; warnings: string[];
  extension_id?: string; name?: string; file_count?: number;
  error?: { code: string; message: string };
  auth?: { verification_url: string; user_code?: string; expires_at: string };
  applies_to: 'current_session_and_future_sessions' | 'new_sessions' | 'library_only';
};
export type SkillInstallContext = {
  session_id: string; project_id: string; provider: ExtensionProvider;
  agent_profile_id?: string; disabled_extension_ids?: string[]; assertAuthorized?: () => void;
};
type DownloadClient = Pick<SkillDownloadClient, 'download' | 'connectSkillry' | 'pollSkillry'>;
const active = (job: SkillInstallJob) => ['downloading', 'authentication_required'].includes(job.state);

/** Downloads and registers packages on the coordinator, independent of the Agent's OS. */
export class SkillInstalls {
  private jobs = new Map<string, SkillInstallJob>();
  private guards = new Map<string, () => void>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private pending = new Set<Promise<void>>();
  private closed = false;
  readonly db: DatabaseSync;
  readonly registry: ExtensionRegistry;
  readonly client: DownloadClient;
  constructor(db: DatabaseSync, registry: ExtensionRegistry, client: DownloadClient = new SkillDownloadClient()) {
    this.db = db;
    this.registry = registry;
    this.client = client;
    db.exec(`CREATE TABLE IF NOT EXISTS skill_installs(
      id TEXT PRIMARY KEY, session_id TEXT, job_json TEXT NOT NULL,
      context_json TEXT, record_json TEXT
    );`);
    for (const row of db.prepare('SELECT job_json FROM skill_installs').all()) {
      const job = JSON.parse(String(row.job_json)) as SkillInstallJob;
      if (active(job)) {
        job.state = 'cancelled';
        job.error = { code: 'INSTALL_INTERRUPTED', message: 'Crossnode restarted before installation completed. Start the installation again.' };
        this.save(job);
      }
    }
  }
  install(
    input: { source: string; scope?: SkillInstallScope; providers?: ExtensionProvider[] },
    context?: SkillInstallContext,
  ): SkillInstallJob {
    if (this.closed) fail('CANCELLED', 'Skill installer is closed.');
    context?.assertAuthorized?.();
    if (context && (input.scope?.type !== 'project' || input.scope.target_id !== context.project_id))
      fail('SCOPE_DENIED', 'Agent skill installations must target their own project.');
    if ([...this.jobs.values()].filter(active).length >= 8) fail('BUSY', 'Eight skill installations are already in progress.');
    const now = new Date().toISOString();
    const providers = input.providers?.length ? [...new Set(input.providers)] : undefined;
    const job: SkillInstallJob = { id: randomUUID(), source: input.source.trim(), scope: input.scope ?? null,
      ...(providers ? { providers } : {}),
      state: 'downloading', created_at: now, updated_at: now, warnings: [],
      applies_to: context ? 'current_session_and_future_sessions' : (input.scope || providers?.length) ? 'new_sessions' : 'library_only' };
    const { assertAuthorized, ...savedContext } = context ?? {};
    this.db.prepare('INSERT INTO skill_installs(id,session_id,job_json,context_json) VALUES(?,?,?,?)')
      .run(job.id, context?.session_id ?? null, JSON.stringify(job), context ? JSON.stringify(savedContext) : null);
    this.jobs.set(job.id, job);
    if (assertAuthorized) this.guards.set(job.id, assertAuthorized);
    // The receipt is returned immediately. Login never blocks the management RPC queue.
    this.schedule(job.id, 0);
    return structuredClone(job);
  }
  status(id: string, sessionId?: string): SkillInstallJob {
    const row = this.db.prepare('SELECT session_id,job_json FROM skill_installs WHERE id=?').get(id);
    if (!row || sessionId !== undefined && row.session_id !== sessionId)
      fail('NOT_FOUND', 'This skill installation is not available to this session.');
    return structuredClone(this.jobs.get(id) ?? JSON.parse(String(row.job_json)));
  }
  list(): SkillInstallJob[] {
    return this.db.prepare('SELECT id FROM skill_installs ORDER BY rowid DESC LIMIT 100').all()
      .map(row => this.status(String(row.id)));
  }
  listActive(): SkillInstallJob[] {
    return [...this.jobs.values()].filter(active).map((job) => structuredClone(job));
  }
  cancel(id: string, sessionId?: string): SkillInstallJob {
    const job = this.status(id, sessionId);
    if (active(job)) { job.state = 'cancelled'; delete job.auth; this.save(job); }
    this.clearTimer(id);
    this.guards.delete(id);
    return job;
  }
  async openLogin(id: string, open: (url: string) => Promise<void> = openLocalBrowser) {
    const job = this.status(id);
    if (job.state !== 'authentication_required' || !job.auth || Date.parse(job.auth.expires_at) <= Date.now())
      fail('SKILL_LOGIN_UNAVAILABLE', 'This installation has no active browser sign-in.');
    const url = new URL(job.auth.verification_url);
    if (url.origin !== 'https://skillry.dev' || url.username || url.password)
      fail('SKILL_LOGIN_UNAVAILABLE', 'The sign-in address does not belong to Skillry.');
    await open(url.href);
    return { opened: true as const };
  }
  /** Extra packages explicitly installed by this session; original snapshots stay immutable. */
  sessionRecords(sessionId: string, readingContext?: Omit<SkillInstallContext, 'assertAuthorized'>): ExtensionRecord[] {
    const records: ExtensionRecord[] = [];
    for (const row of this.db.prepare('SELECT context_json,record_json FROM skill_installs WHERE session_id=? AND record_json IS NOT NULL').all(sessionId)) {
      const context = readingContext ?? JSON.parse(String(row.context_json)) as SkillInstallContext;
      const record = JSON.parse(String(row.record_json)) as ExtensionRecord;
      const resolved = this.registry.resolve({ project_id: context.project_id, session_id: context.session_id,
        provider: context.provider, agent_profile_id: context.agent_profile_id,
        extension_ids: [record.definition.id], disabled_extension_ids: context.disabled_extension_ids ?? [] });
      const current = resolved.snapshot?.extensions.find(entry => entry.definition.id === record.definition.id);
      if (current?.definition_hash === record.definition_hash && current.revocation_epoch === record.revocation_epoch)
        records.push(record);
    }
    return records.filter((record, i) => records.findIndex(other => other.definition.id === record.definition.id) === i);
  }
  private save(job: SkillInstallJob) {
    job.updated_at = new Date().toISOString();
    this.jobs.set(job.id, job);
    // Login links/codes are transient UI state, never durable account credentials.
    const { auth: _auth, ...persisted } = job;
    this.db.prepare('UPDATE skill_installs SET job_json=? WHERE id=?').run(JSON.stringify(persisted), job.id);
  }
  private clearTimer(id: string) {
    clearTimeout(this.timers.get(id)); this.timers.delete(id);
  }
  private schedule(id: string, delay: number) {
    this.clearTimer(id);
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      const work = this.advance(id).finally(() => this.pending.delete(work));
      this.pending.add(work);
    }, delay);
    timer.unref(); this.timers.set(id, timer);
  }
  private check(id: string): SkillInstallJob | null {
    if (this.closed) return null;
    const job = this.jobs.get(id);
    if (!job || !active(job)) return null;
    this.guards.get(id)?.();
    return job;
  }
  private async advance(id: string) {
    try {
      let job = this.check(id);
      if (!job) return;
      if (job.state === 'authentication_required') {
        const auth = await this.client.pollSkillry();
        job = this.check(id); if (!job) return;
        if (auth.status === 'pending') {
          job.auth = auth; this.save(job); this.schedule(id, auth.poll_after_seconds * 1000); return;
        }
        if (auth.status !== 'connected') fail('SKILL_LOGIN_' + auth.status.toUpperCase(), 'Skillry login was not completed. Start installation again to sign in.');
        job.state = 'downloading'; delete job.auth; this.save(job);
      }
      const result = await this.client.download(job.source);
      job = this.check(id); if (!job) return;
      if (result.status === 'authentication_required') {
        const auth = await this.client.connectSkillry();
        job = this.check(id); if (!job) return;
        if (auth.status === 'connected') { this.schedule(id, 0); return; }
        if (auth.status !== 'pending') fail('SKILL_LOGIN_FAILED', 'Could not start Skillry browser sign-in.');
        job.state = 'authentication_required'; job.auth = auth; this.save(job);
        this.schedule(id, auth.poll_after_seconds * 1000); return;
      }
      this.commit(job, result);
    } catch (error) {
      const job = this.jobs.get(id);
      if (!this.closed && job && active(job)) {
        job.state = 'failed'; job.error = publicError(error); delete job.auth; this.save(job);
      }
    } finally {
      const job = this.jobs.get(id);
      if (!job || !active(job)) this.guards.delete(id);
    }
  }
  private commit(job: SkillInstallJob, downloaded: SkillDownloadReady) {
    if (!this.check(job.id)) return;
    const definition = skillDefinitionSchema.parse(downloaded.definition);
    const row = this.db.prepare('SELECT context_json FROM skill_installs WHERE id=?').get(job.id)!;
    const context: SkillInstallContext | null = row.context_json ? JSON.parse(String(row.context_json)) : null;
    this.db.exec('SAVEPOINT skill_install_commit');
    try {
      let record = this.registry.list({ include_archived: true }).find(entry => entry.definition.id === definition.id);
      if (record) {
        if (record.archived_at || record.definition_hash !== hash(canonical(definition)))
          fail('SKILL_ALREADY_EXISTS', 'A different or archived skill already uses this ID. Review it in Extensions before updating.');
      } else record = this.registry.create(definition);
      if (job.scope) {
        const bindingId = 'skill-install-' + createHash('sha256').update(canonical({ scope: job.scope, id: definition.id })).digest('hex').slice(0, 32);
        const binding = this.registry.listBindings({ include_archived: true }).find(entry => entry.definition.id === bindingId);
        if (!binding) this.registry.createBinding({ id: bindingId, scope: job.scope, allow: [definition.id] });
        else if (binding.archived_at || !binding.definition.enabled || !binding.definition.allow.includes(definition.id))
          fail('EXTENSION_DENIED', 'The previous installation assignment was disabled. Review its assignment rule before installing again.');
      }
      if (job.providers?.length) {
        this.registry.setExtensionProviders(definition.id, job.providers);
      }
      if (context) {
        const resolved = this.registry.resolve({ project_id: context.project_id, session_id: context.session_id,
          provider: context.provider, agent_profile_id: context.agent_profile_id,
          extension_ids: [definition.id], disabled_extension_ids: context.disabled_extension_ids ?? [] });
        if (!resolved.snapshot) fail('EXTENSIONS_NOT_READY', resolved.blocking_issues.map(issue => issue.message).join(' '));
      }
      this.db.prepare('UPDATE skill_installs SET record_json=? WHERE id=?').run(JSON.stringify(record), job.id);
      const installed: SkillInstallJob = { ...job, state: 'installed', extension_id: definition.id,
        name: definition.metadata.name, file_count: definition.files.length, warnings: downloaded.warnings };
      delete installed.auth;
      this.save(installed);
      this.db.exec('RELEASE skill_install_commit');
    } catch (error) {
      this.db.exec('ROLLBACK TO skill_install_commit; RELEASE skill_install_commit');
      this.jobs.set(job.id, job);
      throw error;
    }
  }
  async close() {
    for (const job of this.jobs.values()) if (active(job)) this.cancel(job.id);
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear(); this.guards.clear();
    await Promise.allSettled([...this.pending]);
  }
}

/** Called only by an explicit owner click; no shell parses the URL. */
async function openLocalBrowser(url: string): Promise<void> {
  const command = process.platform === 'win32'
    ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe')
    : process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore' });
    child.once('error', () => reject(new Error('Could not open the local browser. Copy the sign-in link into your browser.')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
