import { randomUUID, createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as yieldImmediate } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { CrossnodeError, fail, publicError } from '../../contracts/src/index.ts';
import { canonical } from '../../p0-host/src/hash.ts';
import type { AgentProfile } from '../../agent-host/src/profile.ts';
import { agentDiscoverySchema, discoverLocalAgents } from './agent-discovery.ts';
import type { AgentDiscoveryOptions, AgentDiscoveryReport, DiscoveryEnvironment } from './agent-discovery.ts';
import { isExcludedDiscoveryBinary } from './agent-discovery-adapters.ts';
import { discoverRemoteAgents } from './remote-agent-discovery.ts';
import { collectAgentDiscoveryFootprints } from './agent-discovery-footprints.ts';
import type { AgentDiscoveryFootprints } from './agent-discovery-footprints.ts';
import type { Nodes } from './nodes.ts';

const FRESH_CACHE_MS = 60_000;
const DISCOVERY_CACHE_VERSION = 6;

export interface AgentDiscoveryJob {
  scan_id: string;
  node_id: string;
  state: 'running' | 'completed' | 'cancelled' | 'failed';
  report: AgentDiscoveryReport | null;
  error: { code: string; message: string } | null;
  updated_at: string;
  cached: boolean;
}

type Location = NonNullable<DiscoveryEnvironment['known_locations']>[number];
interface Work {
  key: string;
  binding: string;
  node: string;
  controller: AbortController;
  subscribers: Set<string>;
  done: Promise<void>;
}
interface Options {
  projectDirectories?: () => string[];
  profiles?: () => Pick<AgentProfile, 'node_id' | 'provider' | 'executable' | 'executable_args'>[];
  local?: typeof discoverLocalAgents;
  remote?: typeof discoverRemoteAgents;
  footprints?: (signal?: AbortSignal) => Promise<AgentDiscoveryFootprints>;
}
const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const now = () => new Date().toISOString();

function mergeReports(first: AgentDiscoveryReport, next: AgentDiscoveryReport): AgentDiscoveryReport {
  const index = new Map(first.candidates.map(candidate => [candidate.installation_id, candidate]));
  for (const candidate of next.candidates) {
    const prior = index.get(candidate.installation_id);
    const preferred = prior?.supported && !candidate.supported ? prior : candidate;
    index.set(candidate.installation_id, { ...preferred,
      sources: [...new Set([...(prior?.sources ?? []), ...candidate.sources])],
      detected_paths: [...new Set([...(prior?.detected_paths ?? []), ...candidate.detected_paths])] });
  }
  const candidates = [...index.values()];
  const complete = first.scan.complete && next.scan.complete;
  return { ...next, candidates,
    providers: next.providers.map(provider => {
      const matches = candidates.filter(candidate => candidate.provider === provider.provider);
      const supported = matches.filter(candidate => candidate.supported);
      return { ...provider, found: supported.length > 0, candidate_ids: matches.map(candidate => candidate.candidate_id),
        manual_input_required: complete && supported.length === 0,
        manual_reason: supported.length ? null : complete ? provider.manual_reason : 'SCAN_INCOMPLETE',
        configuration_required: supported.some(candidate => candidate.requires_configuration.length > 0) };
    }),
    scan: { ...next.scan, complete,
      directories_checked: first.scan.directories_checked + next.scan.directories_checked,
      directories_queued: first.scan.directories_queued + next.scan.directories_queued,
      ignored_relative_directories: first.scan.ignored_relative_directories + next.scan.ignored_relative_directories,
      unreadable_directories: first.scan.unreadable_directories + next.scan.unreadable_directories,
      unreadable_files: first.scan.unreadable_files + next.scan.unreadable_files,
      metadata_errors: first.scan.metadata_errors + next.scan.metadata_errors } };
}

/** Owned background discovery. User locations and complete snapshots survive desktop restarts. */
export class AgentDiscoveryService {
  private jobs = new Map<string, AgentDiscoveryJob>();
  get activeCount() { return [...this.jobs.values()].filter(job => job.state === 'running').length; }
  listActive(): AgentDiscoveryJob[] {
    return [...this.jobs.values()].filter((job) => job.state === 'running').map((job) => ({ ...job }));
  }
  private work = new Map<string, Work>();
  private owned = new Set<Work>();
  private jobWork = new Map<string, Work>();
  private jobBindings = new Map<string, string>();
  private closing = false;
  private db: DatabaseSync;
  private nodes: Nodes;
  private options: Options;
  constructor(db: DatabaseSync, nodes: Nodes, options: Options = {}) {
    this.db = db;
    this.nodes = nodes;
    this.options = options;
    db.exec(`CREATE TABLE IF NOT EXISTS agent_discovery_roots(
      binding TEXT NOT NULL, directory TEXT NOT NULL, PRIMARY KEY(binding,directory));
      CREATE TABLE IF NOT EXISTS agent_discovery_cache(
      cache_key TEXT PRIMARY KEY, report_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_discovery_installations(
      binding TEXT NOT NULL, installation_id TEXT NOT NULL, candidate_json TEXT NOT NULL,
      last_seen_at TEXT NOT NULL, PRIMARY KEY(binding,installation_id));`);
  }

  private binding(nodeId: string) {
    if (nodeId === 'local') return digest({ nodeId, platform: process.platform, home: os.homedir() });
    const node = this.nodes.config(nodeId);
    // Credentials are never copied to discovery storage. A different server/user cannot inherit it.
    return digest({ nodeId, host: node.host.toLowerCase(), port: node.port,
      fingerprint: node.host_key_sha256, user: node.execution_user ?? node.username });
  }

  private transaction(action: () => void) {
    this.db.exec('SAVEPOINT agent_discovery_write');
    try { action(); this.db.exec('RELEASE agent_discovery_write'); }
    catch (error) {
      this.db.exec('ROLLBACK TO agent_discovery_write; RELEASE agent_discovery_write');
      throw error;
    }
  }

  start(value: AgentDiscoveryOptions = {}): AgentDiscoveryJob {
    if (this.closing) fail('BUSY', 'Agent discovery has closed.');
    const input = agentDiscoverySchema.parse(value);
    const nodeId = input.node_id ?? 'local';
    const binding = this.binding(nodeId);
    const windowsRemote = nodeId !== 'local' && this.nodes.config(nodeId).remote_platform === 'windows';
    if (nodeId !== 'local' && input.additional_directories?.some(directory => windowsRemote
      ? !(/^[A-Za-z]:[\\/]/.test(directory) && path.win32.isAbsolute(directory))
      : !path.posix.isAbsolute(directory)))
      fail('INVALID_REQUEST', 'Use an absolute directory on the selected server.');
    if (input.additional_directories?.length) this.transaction(() => {
      const remember = this.db.prepare('INSERT OR IGNORE INTO agent_discovery_roots(binding,directory) VALUES(?,?)');
      for (const directory of input.additional_directories!) remember.run(binding, directory);
    });
    const roots = this.db.prepare('SELECT directory FROM agent_discovery_roots WHERE binding=? ORDER BY directory')
      .all(binding).map(row => String(row.directory));
    const installed = this.db.prepare('SELECT candidate_json FROM agent_discovery_installations WHERE binding=?')
      .all(binding).flatMap(row => {
        try {
          const parsed = JSON.parse(String(row.candidate_json)) as AgentDiscoveryReport['candidates'][number];
          if (parsed.executable && isExcludedDiscoveryBinary(parsed.provider, parsed.executable)) return [];
          return [parsed];
        }
        catch { return []; }
      });
    const profiles = this.options.profiles?.().filter(profile => profile.node_id === nodeId) ?? [];
    const locations: Location[] = profiles.flatMap(profile => profile.executable
      ? [{ provider: profile.provider, executable: profile.executable, executable_args: profile.executable_args }]
      : []);
    for (const candidate of installed) {
      if (candidate.supported && candidate.executable) locations.push({ provider: candidate.provider,
        executable: candidate.executable, executable_args: candidate.executable_args });
    }
    let projects = nodeId === 'local' ? this.options.projectDirectories?.() ?? [] : [];
    if (nodeId !== 'local') {
      const node = this.nodes.config(nodeId);
      // Local workspace paths do not describe the server filesystem.
      projects = [node.remote_root];
      for (const provider of ['claude', 'codex', 'dsh', 'minimax', 'zcode', 'grok'] as const) {
        const executable = node[`remote_${provider}`];
        if (executable) locations.push({ provider, executable, executable_args: [] });
      }
    }
    const rememberedInstallations = installed
      .filter(candidate => candidate.supported)
      .map(candidate => candidate.installation_root)
      .filter(Boolean);
    const args = { ...input, node_id: nodeId, additional_directories: [...new Set([...roots, ...rememberedInstallations])] };
    const key = digest({ cache_version: DISCOVERY_CACHE_VERSION, binding, providers: [...(args.providers ?? ['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok'])].sort(),
      roots, search: args.search ?? 'standard', projects, profiles,
      remote_locations: nodeId === 'local' ? null : ['claude', 'codex', 'dsh', 'minimax', 'zcode', 'grok'].map(provider =>
        this.nodes.config(nodeId)[`remote_${provider}` as 'remote_claude' | 'remote_codex' | 'remote_dsh' | 'remote_minimax' | 'remote_zcode' | 'remote_grok']) });
    const saved = this.db.prepare('SELECT report_json, updated_at FROM agent_discovery_cache WHERE cache_key=?').get(key);
    let cached: AgentDiscoveryReport | null = null;
    try { if (saved) cached = JSON.parse(String(saved.report_json)); } catch {}
    const cacheAgeMs = saved ? Date.now() - Date.parse(String(saved.updated_at)) : Number.POSITIVE_INFINITY;
    // Reuse a fresh complete scan when the caller asks for cached preview (refresh === false),
    // e.g. opening "Add Agent" right after node onboarding/connect.
    if (input.refresh === false && cached?.scan.complete && Number.isFinite(cacheAgeMs) && cacheAgeMs >= 0 && cacheAgeMs < FRESH_CACHE_MS) {
      const job: AgentDiscoveryJob = { scan_id: 'discovery-' + randomUUID(), node_id: nodeId,
        state: 'completed', report: cached, error: null, updated_at: String(saved!.updated_at), cached: true };
      this.pruneJobs();
      this.jobs.set(job.scan_id, job);
      this.jobBindings.set(job.scan_id, binding);
      return { ...job };
    }
    // Cache is only an immediate preview. Each new scan revalidates installation metadata.
    const job: AgentDiscoveryJob = { scan_id: 'discovery-' + randomUUID(), node_id: nodeId,
      state: 'running', report: cached, error: null, updated_at: now(), cached: cached !== null };
    this.pruneJobs();
    this.jobs.set(job.scan_id, job);
    this.jobBindings.set(job.scan_id, binding);
    let active = this.work.get(key);
    if (active && !active.controller.signal.aborted) {
      active.subscribers.add(job.scan_id);
      this.jobWork.set(job.scan_id, active);
      const peer = [...active.subscribers].map(id => this.jobs.get(id)).find(item => item?.report && item !== job);
      if (peer) { job.report = peer.report; job.cached = peer.cached; }
      return { ...job };
    }
    active = { key, binding, node: nodeId, controller: new AbortController(), subscribers: new Set([job.scan_id]), done: Promise.resolve() };
    this.work.set(key, active);
    this.owned.add(active);
    this.jobWork.set(job.scan_id, active);
    const task = active;
    // Return the job immediately, before any disk traversal or SSH connection is attempted.
    task.done = Promise.resolve().then(async () => {
      const previous = new Map(installed.map(candidate => [candidate.installation_id, candidate]));
      const decorate = (report: AgentDiscoveryReport): AgentDiscoveryReport => ({ ...report,
        candidates: report.candidates.map(candidate => {
          const prior = previous.get(candidate.installation_id);
          return { ...candidate, previous_version: prior?.version ?? null,
            update_detected: !!(prior?.version && candidate.version && prior.version !== candidate.version) };
        }) });
      const progress = (report: AgentDiscoveryReport) => {
        if (this.closing || task.controller.signal.aborted) return;
        this.publish(task, { report: decorate(report), cached: false, updated_at: now() });
      };
      try {
        const context = { signal: task.controller.signal, onProgress: progress,
          project_directories: projects, known_locations: locations };
        let result: AgentDiscoveryReport;
        if (nodeId === 'local') {
          const footprints = this.options.footprints ?? (this.options.local ? undefined : collectAgentDiscoveryFootprints);
          // Only launch the expensive OS PowerShell/shortcut crawl eagerly when expanded search is requested
          // or when a custom footprint collector is injected; standard scans stay fast via PATH + known roots
          // and fall back to OS footprints only if nothing was found.
          const eagerFootprints = !!this.options.footprints || args.search === 'expanded';
          const hints = eagerFootprints
            ? footprints?.(task.controller.signal).catch(() => ({ directories: [], complete: false }))
            : undefined;
          result = await (this.options.local ?? discoverLocalAgents)(args, context);
          const needsFallbackFootprints =
            !eagerFootprints &&
            !!footprints &&
            !result.candidates.some(candidate => candidate.supported);
          const extra = hints
            ? await hints
            : needsFallbackFootprints
              ? await footprints(task.controller.signal).catch(() => ({ directories: [], complete: false }))
              : undefined;
          if (this.closing || task.controller.signal.aborted) return;
          const directories = extra?.directories.filter(directory => !args.additional_directories.includes(directory)) ?? [];
          if (directories.length) {
            const first = result;
            const second = await (this.options.local ?? discoverLocalAgents)({ ...args, additional_directories: directories }, {
              signal: task.controller.signal, include_default_directories: false,
              onProgress: report => progress(mergeReports(first, report)),
            });
            result = mergeReports(first, second);
          }
          if (extra && !extra.complete) result = { ...result,
            scan: { ...result.scan, complete: false, unreadable_directories: result.scan.unreadable_directories + 1 },
            providers: result.providers.map(provider => provider.found ? provider : { ...provider,
              manual_input_required: false, manual_reason: 'SCAN_INCOMPLETE' }) };
        } else result = await (this.options.remote ?? discoverRemoteAgents)(args, this.nodes, context);
        const report = decorate(result);
        if (this.closing || task.controller.signal.aborted) return;
        // A node edit during discovery invalidates results from the old endpoint/user.
        if (this.binding(nodeId) !== binding) throw new CrossnodeError('NODE_CHANGED', 'The server configuration changed. Scan again.');
        if (report.scan.complete) {
          const save = this.db.prepare('INSERT OR REPLACE INTO agent_discovery_installations(binding,installation_id,candidate_json,last_seen_at) VALUES(?,?,?,?)');
          // Full device scans retire uninstalled or newly excluded entries so they are not re-seeded forever.
          if (!args.providers) {
            this.transaction(() => {
              this.db.prepare('DELETE FROM agent_discovery_installations WHERE binding=?').run(binding);
            });
          }
          // Short transactions avoid one synchronous disk flush per candidate. Batches yield
          // between writes without limiting the number of installations users can discover.
          for (let start = 0; start < report.candidates.length; start += 100) {
            if (this.closing || task.controller.signal.aborted) return;
            this.transaction(() => {
              for (const candidate of report.candidates.slice(start, start + 100))
                save.run(binding, candidate.installation_id, JSON.stringify(candidate), now());
            });
            if (start + 100 < report.candidates.length) await yieldImmediate();
          }
          if (this.closing || task.controller.signal.aborted) return;
          this.db.prepare('INSERT OR REPLACE INTO agent_discovery_cache(cache_key,report_json,updated_at) VALUES(?,?,?)')
            .run(key, JSON.stringify(report), now());
        }
        this.publish(task, { report, cached: false, state: report.scan.phase === 'cancelled' ? 'cancelled' : 'completed', updated_at: now() });
      } catch (error) {
        if (this.closing || task.controller.signal.aborted) return;
        const safe = publicError(error);
        this.publish(task, { state: 'failed', error: { code: safe.code, message: safe.message }, updated_at: now() });
      } finally {
        task.controller.abort();
        if (this.work.get(key) === task) this.work.delete(key);
        this.owned.delete(task);
        for (const id of task.subscribers) this.jobWork.delete(id);
      }
    });
    return { ...job };
  }

  private publish(work: Work, patch: Partial<AgentDiscoveryJob>) {
    for (const id of work.subscribers) {
      const job = this.jobs.get(id);
      if (job?.state === 'running') Object.assign(job, patch);
    }
  }
  get(scanId: string): AgentDiscoveryJob {
    const job = this.jobs.get(scanId);
    if (!job) fail('NOT_FOUND', 'This Agent scan is no longer available. Start a new scan.');
    let currentBinding: string | undefined;
    try { currentBinding = this.binding(job.node_id); } catch {}
    if (currentBinding !== this.jobBindings.get(scanId)) {
      this.cancel(scanId);
      job.report = null;
      job.cached = false;
      job.state = 'failed';
      job.error = { code: 'NODE_CHANGED', message: 'The server configuration changed. Scan again.' };
    }
    return { ...job };
  }
  cancel(scanId: string): AgentDiscoveryJob {
    const job = this.jobs.get(scanId);
    if (!job) fail('NOT_FOUND', 'Agent scan not found.');
    if (job.state !== 'running') return { ...job };
    job.state = 'cancelled';
    job.updated_at = now();
    const work = this.jobWork.get(scanId);
    work?.subscribers.delete(scanId);
    this.jobWork.delete(scanId);
    if (work && !work.subscribers.size) {
      work.controller.abort();
      if (this.work.get(work.key) === work) this.work.delete(work.key);
    }
    return { ...job };
  }

  cancelNode(nodeId: string) {
    for (const [id, job] of this.jobs) if (job.node_id === nodeId && job.state === 'running') this.cancel(id);
  }

  /** Compatibility for clients which still await a single discovery response. */
  async discover(input: AgentDiscoveryOptions): Promise<AgentDiscoveryReport> {
    const job = this.start(input);
    await this.jobWork.get(job.scan_id)?.done;
    const result = this.get(job.scan_id);
    if (result.error) throw new CrossnodeError(result.error.code, result.error.message);
    if (!result.report || result.state === 'cancelled') fail('CANCELLED', 'Agent discovery was cancelled.');
    return result.report;
  }

  private pruneJobs() {
    // Expire only finished UI handles, never truncate discoveries or cancel live work.
    const before = Date.now() - 30 * 60 * 1000;
    for (const [id, job] of this.jobs) if (job.state !== 'running' && Date.parse(job.updated_at) < before) {
      this.jobs.delete(id); this.jobBindings.delete(id);
    }
  }

  close() {
    this.closing = true;
    for (const id of this.jobWork.keys()) this.cancel(id);
    for (const work of this.owned) work.controller.abort();
    // Filesystem operations themselves may be slow (e.g. a disconnected user-selected drive).
    // Aborted workers are fenced from DB/progress writes and cannot delay app shutdown.
    return Promise.resolve();
  }
}
