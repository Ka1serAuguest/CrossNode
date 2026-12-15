import type { DatabaseSync } from 'node:sqlite';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { fail, publicError } from '../../contracts/src/index.ts';
import type { Grant } from '../../contracts/src/index.ts';
import type { ElicitationResponse } from '../../contracts/src/elicitation.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import { ExtensionRegistry } from '../../extensions/src/registry.ts';
import { ExtensionMcpRuntime } from '../../extensions/src/mcp-runtime.ts';
import type { McpElicitationRequest } from '../../extensions/src/mcp-runtime.ts';
import {
  buildImportedMcpDefinition,
  discoverLocalMcps,
  discoverLocalSkills,
  normalizeMcpImportTransport,
  parseMcpJsonSnippet,
  readLocalSkillDefinition,
} from '../../extensions/src/local-import.ts';
import type {
  DiscoveredLocalMcp,
  DiscoveredLocalSkill,
} from '../../extensions/src/local-import.ts';
import type {
  ExtensionProvider,
  ExtensionRecord,
  ExtensionResolveInput,
  ExtensionSnapshot,
  McpDefinition,
} from '../../extensions/src/contracts.ts';

export type SessionExtensionCatalog = {
  catalogs: Record<string, { definition_hash: string; tools: Tool[] }>;
  catalog_hash: string;
};
/** An extension named in a turn's change report. */
export type ExtensionChangeEntry = { id: string; kind: string; name: string };
/** How a turn's extensions differ from the turn its native context resumed from. */
export type ExtensionChanges = {
  added: ExtensionChangeEntry[];
  removed: ExtensionChangeEntry[];
  updated: ExtensionChangeEntry[];
  /** Assigned but not ready yet (say, an MCP never probed); left out of this turn only. */
  skipped: ExtensionChangeEntry[];
};
export const hasExtensionChanges = (changes: ExtensionChanges | undefined) =>
  !!changes && Object.values(changes).some((entries) => entries.length > 0);

export type ManagedMcpElicitationRequest = McpElicitationRequest & {
  extension_id: string;
  tool: string;
  parent_key: string;
};

/** A local connector can serve Agents on any node; it is not a remote process launcher. */
export class ManagedExtensions {
  /** Explicit installations supplement this session without rewriting its frozen snapshot. */
  installedSkills?: (sessionId: string) => ExtensionRecord[];
  /** Host owns persistence and user responses; this callback grants no new tool authority. */
  onElicitation?: (
    grant: Grant,
    request: ManagedMcpElicitationRequest,
    signal: AbortSignal,
  ) => Promise<ElicitationResponse>;
  private approvedRuntimeOwners = new Map<string, Set<string>>();
  private sharedApprovedCalls = new Map<string, Set<Promise<unknown>>>();
  private closingSessions = new Map<string, Promise<void>>();
  private closedSessions = new Set<string>();
  private revokedSessions = new Set<string>();
  private closed = false;
  readonly db: DatabaseSync;
  readonly registry: ExtensionRegistry;
  readonly mcp: ExtensionMcpRuntime;
  private static readonly MAX_SKILL_FILES_CACHE = 512;
  private static readonly MAX_SESSION_CATALOG_CACHE = 256;
  private probing = new Set<string>();
  private automatic = new Map<string, Promise<void>>();
  private probeQueue: Array<() => void> = [];
  private probeShutdown = new AbortController();
  private runningProbes = 0;
  private activeCalls = new Map<string, Set<Promise<unknown>>>();
  private boundMcpSessions = new Set<string>();
  private skillFilesCache = new Map<
    string,
    Array<{ path: string; encoding: 'utf8' | 'base64'; bytes: number; hash: string }>
  >();
  private sessionCatalogCache = new Map<
    string,
    { raw: string; catalog: SessionExtensionCatalog }
  >();
  constructor(db: DatabaseSync, registry: ExtensionRegistry, mcp = new ExtensionMcpRuntime()) {
    this.db = db;
    this.registry = registry;
    this.mcp = mcp;
    db.exec(`CREATE TABLE IF NOT EXISTS extension_probes(
      definition_hash TEXT PRIMARY KEY, report_json TEXT NOT NULL, checked_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS extension_catalogs(
      catalog_hash TEXT PRIMARY KEY, catalog_json TEXT NOT NULL
    );`);
  }
  private previewCore(input: ExtensionResolveInput) {
    const resolved = this.registry.resolve(input);
    if (!resolved.snapshot) {
      return {
        ...resolved,
        resolvedSnapshot: null as ExtensionSnapshot | null,
        effective_hash: null,
      };
    }
    const issues = [...resolved.blocking_issues];
    const snapshotBytes = Buffer.byteLength(JSON.stringify(resolved.snapshot));
    if (snapshotBytes > 4 * 1024 * 1024)
      issues.push({
        code: 'EXTENSION_SNAPSHOT_LIMIT',
        message: `The full snapshot of ${resolved.snapshot.extensions.length} extensions is ${snapshotBytes} bytes (limit 4 MiB).`,
      });
    for (const record of resolved.snapshot.extensions) {
      if (record.definition.kind !== 'mcp') continue;
      if (record.definition.node_id !== 'local')
        issues.push({
          code: 'MCP_CONNECTOR_NODE_UNSUPPORTED',
          extension_id: record.definition.id,
          message:
            'This release hosts MCP connectors on the workstation node. Remote Agents can use them through Crossnode; remote connector process hosting is not implemented.',
        });
      if (!this.probeRecord(record.definition_hash))
        issues.push({
          code: 'MCP_NOT_PROBED',
          extension_id: record.definition.id,
          message:
            'The owner must successfully probe this exact MCP definition before starting a session.',
        });
    }
    const catalog = issues.length ? null : this.freezeCatalog(resolved.snapshot);
    const catalogBytes = catalog ? Buffer.byteLength(JSON.stringify(catalog)) : null;
    if (catalogBytes !== null && catalogBytes > 2 * 1024 * 1024)
      issues.push({
        code: 'MCP_CATALOG_LIMIT',
        message: `The selected MCP tool catalogs are ${catalogBytes} bytes (limit 2 MiB).`,
      });
    return {
      snapshot: issues.length ? null : resolved.snapshot,
      resolvedSnapshot: resolved.snapshot,
      extension_count: resolved.snapshot.extensions.length,
      snapshot_bytes: snapshotBytes,
      catalog_bytes: catalogBytes,
      blocking_issues: issues,
      effective_hash:
        !issues.length && catalog ? this.effectiveHash(resolved.snapshot, catalog) : null,
      skill_loading: 'crossnode_versioned_resources' as const,
      native_plugin_installation: false,
      connector_nodes: ['local'],
      os_sandbox: false,
    };
  }
  preview(input: ExtensionResolveInput) {
    const { resolvedSnapshot, ...core } = this.previewCore(input);
    let previewExtensions: ExtensionRecord[];
    if (core.snapshot) {
      previewExtensions = core.snapshot.extensions;
    } else if (resolvedSnapshot) {
      previewExtensions = resolvedSnapshot.extensions;
    } else {
      const byId = new Map<string, ExtensionRecord>();
      try {
        for (const record of this.resolveTurn(input).snapshot.extensions) {
          byId.set(record.definition.id, record);
        }
      } catch {
        /* Keep available issue records even if session-wide limits fail. */
      }
      for (const issue of core.blocking_issues) {
        for (const extId of [issue.extension_id, issue.dependent_extension_id]) {
          if (!extId || byId.has(extId)) continue;
          try {
            byId.set(extId, this.registry.get(extId));
          } catch {
            /* Missing extension referenced by a binding or dependency. */
          }
        }
      }
      previewExtensions = [...byId.values()].sort((a, b) =>
        a.definition.id.localeCompare(b.definition.id),
      );
    }
    return {
      ...core,
      preview_extensions: previewExtensions,
    };
  }
  private notReady(issues: { code: string; message: string }[]): never {
    const reasons = issues.map(({ code, message }) =>
      code === 'EXTENSION_SNAPSHOT_LIMIT' || code === 'MCP_CATALOG_LIMIT' ? code + ' – ' + message : code,
    );
    fail('EXTENSIONS_NOT_READY', reasons.join(', '));
  }
  prepare(input: ExtensionResolveInput, expectedHash?: string): ExtensionSnapshot {
    const preview = this.preview(input);
    if (!preview.snapshot)
      this.notReady(preview.blocking_issues);
    if (expectedHash && preview.effective_hash !== expectedHash)
      fail(
        'VERSION_CONFLICT',
        'Effective extensions changed after preview. Review the current selection.',
      );
    return preview.snapshot;
  }
  async probe(extensionId: string) {
    if (this.probing.has(extensionId))
      fail('BUSY', 'This extension already has an active connection probe.');
    this.probing.add(extensionId);
    try {
      return await this.probeOnce(extensionId);
    } finally {
      this.probing.delete(extensionId);
    }
  }
  /** Startup and simultaneous turns share one attempt per definition. A changed
   * or disabled entry in the queue never launches its replacement by accident. */
  private autoProbe(record: ExtensionRecord): Promise<void> | undefined {
    const { definition, definition_hash: hash } = record;
    if (this.closed || record.archived_at || !definition.enabled || definition.kind !== 'mcp' ||
        definition.node_id !== 'local' || this.probeRecord(hash)) return;
    const existing = this.automatic.get(hash);
    if (existing) return existing;
    const job = (async () => {
      if (this.runningProbes >= 4) await new Promise<void>(resolve => this.probeQueue.push(resolve));
      else this.runningProbes++;
      try {
        if (this.closed || this.probing.has(definition.id) || this.probeRecord(hash) ||
            this.registry.get(definition.id).definition_hash !== hash) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, this.probeShutdown.signal]);
        const timer = setTimeout(() => controller.abort(), 5000);
        this.probing.add(definition.id);
        try {
          await Promise.race([
            this.probeOnce(definition.id, signal),
            new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
          ]);
        } finally {
          clearTimeout(timer);
          controller.abort();
          this.probing.delete(definition.id);
        }
      } finally {
        const next = this.probeQueue.shift();
        if (next) next();
        else this.runningProbes--;
      }
    })().catch(() => { /* Unavailable connectors remain eligible for manual or later probes. */ })
      .finally(() => this.automatic.delete(hash));
    this.automatic.set(hash, job);
    return job;
  }

  async probeMissingLocal() {
    if (this.closed) return;
    await Promise.all(this.registry.list({ kind: 'mcp', include_archived: false }).map(record => this.autoProbe(record)));
  }

  /** One dispatch budget for the entire assignment, including time in the queue.
   * Late successes can serve the next turn, never alter an already frozen one. */
  async probeForTurn(input: ExtensionResolveInput) {
    // Apply the usual assignment filtering first. One missing dependency
    // must not suppress discovery of an unrelated granted connector.
    const selected = this.resolveAssignment(input, false).snapshot.extensions;
    const jobs = selected.map(record => this.autoProbe(record)).filter(job => job !== undefined);
    if (!jobs.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.all(jobs), new Promise<void>(resolve => { timer = setTimeout(resolve, 2000); })]);
    } finally { clearTimeout(timer); }
  }

  private async probeOnce(extensionId: string, signal?: AbortSignal) {
    const record = this.registry.get(extensionId);
    if (record.archived_at || !record.definition.enabled)
      fail('EXTENSION_UNAVAILABLE', 'This extension is disabled or archived.');
    if (record.definition.kind !== 'mcp')
      fail('INVALID_REQUEST', 'Only an MCP extension starts a connection probe.');
    const checkedAt = new Date().toISOString();
    let report: Awaited<ReturnType<ExtensionMcpRuntime['probe']>>;
    try {
      report = await this.mcp.probe(record.definition, signal);
    } catch (error) {
      if (signal?.aborted || this.closed) throw error;
      this.db
        .prepare('DELETE FROM extension_probes WHERE definition_hash=?')
        .run(record.definition_hash);
      this.event('extension.probe_failed', {
        extension_id: extensionId,
        revision: record.revision,
        error: publicError(error),
      });
      throw error;
    }
    signal?.throwIfAborted();
    if (this.closed) fail('CANCELLED', 'The extension runtime closed during discovery.');
    const current = this.registry.get(extensionId);
    const stale =
      current.definition_hash !== record.definition_hash ||
      current.revision !== record.revision ||
      !!current.archived_at;
    if (!stale && report.connected && !report.missing_allowed_tools.length)
      this.db
        .prepare('INSERT OR REPLACE INTO extension_probes VALUES(?,?,?)')
        .run(record.definition_hash, JSON.stringify(report), checkedAt);
    else if (!stale)
      this.db
        .prepare('DELETE FROM extension_probes WHERE definition_hash=?')
        .run(record.definition_hash);
    this.event('extension.probed', {
      extension_id: extensionId,
      revision: record.revision,
      connected: report.connected,
      stale,
    });
    return {
      ...report,
      extension_id: extensionId,
      revision: record.revision,
      definition_hash: record.definition_hash,
      checked_at: checkedAt,
      stale,
    };
  }
  private probeRecord(definitionHash: string): Record<string, any> | null {
    const row = this.db
      .prepare('SELECT report_json FROM extension_probes WHERE definition_hash=?')
      .get(definitionHash);
    return row ? JSON.parse(String(row.report_json)) : null;
  }
  probeCache(): Record<
    string,
    { ready: boolean; connected: boolean; checked_at: string; tool_count: number }
  > {
    const out: Record<
      string,
      { ready: boolean; connected: boolean; checked_at: string; tool_count: number }
    > = {};
    for (const record of this.registry.list({ kind: 'mcp', include_archived: false })) {
      const row = this.db
        .prepare('SELECT report_json, checked_at FROM extension_probes WHERE definition_hash=?')
        .get(record.definition_hash);
      if (!row) continue;
      try {
        const parsed = JSON.parse(String(row.report_json));
        out[record.definition.id] = {
          ready: Boolean(parsed.ready),
          connected: Boolean(parsed.connected),
          checked_at: String(row.checked_at),
          tool_count: Array.isArray(parsed.tools) ? parsed.tools.length : 0,
        };
      } catch {
        // ignore corrupted cache entry
      }
    }
    return out;
  }
  async probeDraft(input: {
    node_id?: string;
    transport:
      | {
          type: 'stdio';
          command: string;
          args?: string[];
          cwd?: string;
          environment_keys?: string[];
        }
      | { type: 'http'; url: string; bearer_token_env?: string };
    startup_timeout_ms?: number;
  }) {
    const nodeId = input.node_id ?? 'local';
    if (nodeId !== 'local') {
      fail(
        'MCP_CONNECTOR_NODE_UNSUPPORTED',
        'This release hosts MCP connectors on the workstation node.',
      );
    }
    const transport = await normalizeMcpImportTransport(input.transport);
    const report = await this.mcp.discoverTools({
      id: 'draft-probe',
      kind: 'mcp',
      name: 'Draft',
      node_id: 'local',
      enabled: true,
      transport,
      ...(input.startup_timeout_ms ? { startup_timeout_ms: input.startup_timeout_ms } : {}),
      approval: 'never',
      trust: 'owner_trusted',
    });
    return { ...report, resolved_transport: transport };
  }
  async probeAll(ids?: string[]) {
    const requested = ids?.length ? new Set(ids) : null;
    const targets = this.registry
      .list({ kind: 'mcp', include_archived: false })
      .filter(
        (record) =>
          record.definition.enabled && (!requested || requested.has(record.definition.id)),
      );
    const results: Array<
      | {
          extension_id: string;
          ok: true;
          report: Awaited<ReturnType<ManagedExtensions['probe']>>;
        }
      | {
          extension_id: string;
          ok: false;
          error: ReturnType<typeof publicError>;
        }
    > = [];
    const batchSize = 4;
    for (let i = 0; i < targets.length; i += batchSize) {
      const slice = targets.slice(i, i + batchSize);
      const settled = await Promise.all(
        slice.map(async (record) => {
          const extId = record.definition.id;
          try {
            const report = await this.probe(extId);
            return { extension_id: extId, ok: true as const, report };
          } catch (error) {
            return { extension_id: extId, ok: false as const, error: publicError(error) };
          }
        }),
      );
      results.push(...settled);
    }
    return { results };
  }
  private existingIdSets() {
    const all = this.registry.list({ include_archived: true });
    const existingIds = new Set<string>();
    const archivedIds = new Set<string>();
    for (const record of all) {
      if (record.archived_at) archivedIds.add(record.definition.id);
      else existingIds.add(record.definition.id);
    }
    return { existingIds, archivedIds };
  }
  async discoverLocal(
    input: { kind?: 'skill' | 'mcp'; project_id?: string },
    projectRoot?: string,
  ): Promise<{ skills: DiscoveredLocalSkill[]; mcps: DiscoveredLocalMcp[] }> {
    const { existingIds, archivedIds } = this.existingIdSets();
    const opts = { projectRoot, existingIds, archivedIds };
    const [skills, mcps] = await Promise.all([
      !input.kind || input.kind === 'skill' ? discoverLocalSkills(opts) : Promise.resolve([]),
      !input.kind || input.kind === 'mcp' ? discoverLocalMcps(opts) : Promise.resolve([]),
    ]);
    return { skills, mcps };
  }
  async parseMcpJson(raw: string, projectRoot?: string): Promise<{ items: DiscoveredLocalMcp[] }> {
    const { existingIds, archivedIds } = this.existingIdSets();
    const items = await parseMcpJsonSnippet(raw, { projectRoot, existingIds, archivedIds });
    return { items };
  }
  async importLocal(
    input:
      | {
          kind: 'skill';
          items: Array<{
            source_path: string;
            id?: string;
            name?: string;
            description?: string;
          }>;
          providers: ExtensionProvider[];
        }
      | {
          kind: 'mcp';
          items: Array<{
            id: string;
            name: string;
            transport:
              | {
                  type: 'stdio';
                  command: string;
                  args?: string[];
                  cwd?: string;
                  environment_keys?: string[];
                }
              | { type: 'http'; url: string; bearer_token_env?: string };
            allowed_tools?: string[];
            approval?: 'always' | 'never';
            startup_timeout_ms?: number;
            call_timeout_ms?: number;
          }>;
          providers: ExtensionProvider[];
          auto_probe?: boolean;
        },
  ) {
    const imported: Array<{
      id: string;
      name: string;
      record: ExtensionRecord;
      warnings: string[];
      probed?: boolean;
      tool_count?: number;
    }> = [];
    const failed: Array<{
      id: string;
      name: string;
      error: ReturnType<typeof publicError>;
    }> = [];

    if (input.kind === 'skill') {
      for (const item of input.items) {
        const label = item.name ?? item.id ?? item.source_path;
        try {
          const { definition, skipped_files } = await readLocalSkillDefinition(item.source_path, {
            id: item.id,
            name: item.name,
            description: item.description,
          });
          const record = this.registry.create(definition);
          if (input.providers.length > 0) {
            this.registry.setExtensionProviders(record.definition.id, input.providers);
          }
          const warnings: string[] = [];
          if (skipped_files.length) {
            warnings.push(`Skipped ${skipped_files.length} excluded file(s).`);
          }
          imported.push({
            id: record.definition.id,
            name: definition.metadata.name,
            record,
            warnings,
          });
        } catch (error) {
          failed.push({
            id: item.id ?? label,
            name: label,
            error: publicError(error),
          });
        }
      }
      return { imported, failed, providers: input.providers };
    }

    const shouldProbe = input.auto_probe !== false;
    for (const item of input.items) {
      try {
        const transport = await normalizeMcpImportTransport(item.transport);
        let allowedTools = item.allowed_tools?.length ? [...item.allowed_tools] : [];
        let probeReport: Awaited<ReturnType<ExtensionMcpRuntime['discoverTools']>> | null = null;

        if (!allowedTools.length && shouldProbe) {
          probeReport = await this.mcp.discoverTools({
            id: item.id,
            kind: 'mcp',
            name: item.name,
            node_id: 'local',
            enabled: true,
            transport,
            ...(item.startup_timeout_ms ? { startup_timeout_ms: item.startup_timeout_ms } : {}),
            ...(item.call_timeout_ms ? { call_timeout_ms: item.call_timeout_ms } : {}),
            approval: item.approval ?? 'never',
            trust: 'owner_trusted',
          });
          allowedTools = probeReport.tools
            .map((tool) => tool.name)
            .filter((name) => /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(name))
            .slice(0, 256);
        }

        const warnings = [...(probeReport?.warnings ?? [])];
        if (!allowedTools.length && warnings.length) fail('MCP_TOOLS_REQUIRED', warnings[0]!);
        if (!allowedTools.length) {
          fail(
            'MCP_TOOLS_REQUIRED',
            'No tools were discovered from this MCP server. Check the command/URL or environment variables and register manually.',
          );
        }

        const definition = buildImportedMcpDefinition({
          id: item.id,
          name: item.name,
          transport,
          allowed_tools: allowedTools,
          approval: item.approval ?? 'never',
          startup_timeout_ms: item.startup_timeout_ms,
          call_timeout_ms: item.call_timeout_ms,
        });
        const record = this.registry.create(definition);

        let probed = false;
        let toolCount = allowedTools.length;
        if (probeReport && probeReport.connected) {
          const checkedAt = new Date().toISOString();
          const finalReport = {
            ...probeReport,
            extension_id: record.definition.id,
            ready: true,
            missing_allowed_tools: [],
          };
          this.db
            .prepare('INSERT OR REPLACE INTO extension_probes VALUES(?,?,?)')
            .run(record.definition_hash, JSON.stringify(finalReport), checkedAt);
          this.event('extension.probed', {
            extension_id: record.definition.id,
            revision: record.revision,
            connected: true,
            stale: false,
          });
          probed = true;
          toolCount = probeReport.tools.length;
        } else if (shouldProbe) {
          try {
            const p = await this.probe(record.definition.id);
            probed = p.ready;
            toolCount = p.tools.length;
          } catch (error) {
            // Keep the imported definition, but surface the failed probe.
            warnings.push(publicError(error).message);
          }
        }

        if (input.providers.length > 0) {
          this.registry.setExtensionProviders(record.definition.id, input.providers);
        }
        imported.push({
          id: record.definition.id,
          name: definition.name,
          record,
          warnings,
          probed,
          tool_count: toolCount,
        });
      } catch (error) {
        failed.push({
          id: item.id,
          name: item.name,
          error: publicError(error),
        });
      }
    }
    return { imported, failed, providers: input.providers };
  }
  summary(snapshot: ExtensionSnapshot, changes: ExtensionChanges | null = null) {
    const catalog = this.sessionCatalog(snapshot.context.session_id);
    return {
      snapshot_hash: snapshot.snapshot_hash,
      effective_hash: catalog ? this.effectiveHash(snapshot, catalog) : null,
      skill_loading: 'crossnode_versioned_resources' as const,
      extensions: snapshot.extensions.map((record) => this.describe(record)),
      bindings: snapshot.bindings.map((record) => ({
        id: record.definition.id,
        revision: record.revision,
      })),
      denied_ids: snapshot.denied_ids,
      changes: changes && hasExtensionChanges(changes) ? changes : null,
    };
  }
  private describe(record: ExtensionRecord) {
    const definition = record.definition;
    const common = {
      id: definition.id,
      kind: definition.kind,
      revision: record.revision,
      definition_hash: record.definition_hash,
    };
    if (definition.kind === 'skill') {
      let files = this.skillFilesCache.get(record.definition_hash);
      if (files) {
        this.skillFilesCache.delete(record.definition_hash);
        this.skillFilesCache.set(record.definition_hash, files);
      } else {
        files = definition.files.map((file) => ({
          path: file.path,
          encoding: file.encoding,
          bytes: Buffer.byteLength(file.content, file.encoding),
          hash: hash(Buffer.from(file.content, file.encoding)),
        }));
        if (this.skillFilesCache.size >= ManagedExtensions.MAX_SKILL_FILES_CACHE) {
          const oldest = this.skillFilesCache.keys().next().value;
          if (oldest !== undefined) this.skillFilesCache.delete(oldest);
        }
        this.skillFilesCache.set(record.definition_hash, files);
      }
      return {
        ...common,
        ...definition.metadata,
        files: files.map((file) => ({ ...file })),
        scripts_auto_executed: false,
      };
    }
    return {
      ...common,
      name: definition.name,
      connector_node_id: definition.node_id,
      execution_location:
        definition.transport.type === 'http' ? 'remote_http_service' : 'connector_node',
      service_origin:
        definition.transport.type === 'http' ? new URL(definition.transport.url).origin : null,
      allowed_tools: definition.allowed_tools,
      approval: definition.approval,
      required_mode: 'execute',
      os_sandbox: false,
    };
  }
  private describeSummary(
    record: ExtensionRecord,
    catalog?: SessionExtensionCatalog,
  ) {
    const definition = record.definition;
    const common = {
      id: definition.id,
      kind: definition.kind,
      revision: record.revision,
      definition_hash: record.definition_hash,
    };
    if (definition.kind === 'skill') {
      return {
        ...common,
        ...definition.metadata,
        file_count: definition.files.length,
        scripts_auto_executed: false,
      };
    }
    const tools = catalog?.catalogs[definition.id]?.tools ?? [];
    return {
      ...common,
      name: definition.name,
      connector_node_id: definition.node_id,
      execution_location:
        definition.transport.type === 'http' ? 'remote_http_service' : 'connector_node',
      service_origin:
        definition.transport.type === 'http' ? new URL(definition.transport.url).origin : null,
      tool_count: tools.length,
      tool_names: tools.map((tool) => tool.name),
      approval: definition.approval,
      required_mode: 'execute',
      os_sandbox: false,
    };
  }
  /** Resuming with changed assigned skills, skill dependencies, or MCP permissions needs a new native session. */
  runtimeHash(snapshot: ExtensionSnapshot, catalog: SessionExtensionCatalog | null) {
    return hash(
      canonical({
        catalog_hash: catalog?.catalog_hash ?? null,
        extensions: this.sessionRecords(snapshot)
          .map((record) => ({
            id: record.definition.id,
            hash:
              record.definition.kind === 'skill'
                ? hash(
                    canonical({
                      kind: 'skill',
                      id: record.definition.id,
                      required_mcp_ids: record.definition.metadata.required_mcp_ids,
                    }),
                  )
                : record.definition_hash,
            epoch: record.revocation_epoch,
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      }),
    );
  }
  /**
   * The current assignment for a turn. An extension that is not ready yet (say, an MCP that was
   * never probed, or a skill whose MCP is left out) is skipped for this turn and reported rather
   * than blocking it, as mainstream agents start without a server that fails to connect.
   * Session-wide problems, such as exceeding the extension limits, still fail.
   */
  resolveTurn(input: ExtensionResolveInput): { snapshot: ExtensionSnapshot; skipped: ExtensionChangeEntry[] } {
    return this.resolveAssignment(input, true);
  }

  private resolveAssignment(input: ExtensionResolveInput, requireReady: boolean) {
    const skipped = new Set<string>();
    // Each pass may expose a dependant of what it skipped; a bounded number of passes settles it.
    for (let pass = 0; pass < 8; pass++) {
      const selection = skipped.size ? {
        ...input,
        ...(input.extension_ids ? { extension_ids: input.extension_ids.filter((id) => !skipped.has(id)) } : {}),
        disabled_extension_ids: [...new Set([...(input.disabled_extension_ids ?? []), ...skipped])],
      } : input;
      const preview = requireReady ? this.previewCore(selection) : this.registry.resolve(selection);
      if (preview.snapshot)
        return { snapshot: preview.snapshot, skipped: [...skipped].sort().map((id) => this.changeEntry(id)) };
      const blocked = preview.blocking_issues.map(
        (issue) => issue.dependent_extension_id ?? issue.extension_id,
      );
      if (!blocked.length || blocked.some((id) => !id || skipped.has(id)))
        this.notReady(preview.blocking_issues);
      for (const id of blocked) skipped.add(id!);
    }
    return fail('EXTENSIONS_NOT_READY', 'The assigned extensions could not be resolved.');
  }
  private changeEntry(id: string, record?: ExtensionRecord): ExtensionChangeEntry {
    let found = record;
    if (!found) try { found = this.registry.get(id); } catch { /* Report the bare ID. */ }
    const definition = found?.definition;
    return {
      id,
      kind: definition?.kind ?? 'unknown',
      name: definition ? (definition.kind === 'skill' ? definition.metadata.name : definition.name) : id,
    };
  }
  /**
   * The extensions a resumed (or forked) native session runs with: the current assignment, as
   * with mainstream agents. Extensions added, removed or updated since the previous turn apply
   * from this turn on without a new context; the change is reported to the owner and the Agent
   * instead. A removed extension is simply absent from this turn's catalog, so calls to it fail.
   *
   * `current` is the snapshot prepared for the current assignment, or the error preparing it
   * raised; then the assignment is resolved afresh, skipping what is not ready yet.
   */
  resumeSnapshot(
    input: ExtensionResolveInput,
    previousSessionId: string,
    current:
      | { snapshot: ExtensionSnapshot; catalog: SessionExtensionCatalog; skipped?: ExtensionChangeEntry[] }
      | { error: unknown },
  ): { snapshot: ExtensionSnapshot; catalog: SessionExtensionCatalog; changes: ExtensionChanges } {
    let ready: { snapshot: ExtensionSnapshot; catalog: SessionExtensionCatalog; skipped: ExtensionChangeEntry[] };
    if ('snapshot' in current) ready = { ...current, skipped: current.skipped ?? [] };
    else {
      const resolved = this.resolveTurn(input);
      ready = { ...resolved, catalog: this.freezeCatalog(resolved.snapshot) };
    }
    const previous = this.sessionSnapshot(previousSessionId);
    const changes: ExtensionChanges = { added: [], removed: [], updated: [], skipped: ready.skipped };
    // Without a recorded earlier set there is no baseline to report against.
    if (previous) {
      const before = new Map(this.sessionRecords(previous).map((record) => [record.definition.id, record]));
      const after = new Map(ready.snapshot.extensions.map((record) => [record.definition.id, record]));
      for (const [id, record] of after) {
        const earlier = before.get(id);
        if (!earlier) changes.added.push(this.changeEntry(id, record));
        else if (earlier.definition_hash !== record.definition_hash) changes.updated.push(this.changeEntry(id, record));
      }
      for (const [id, record] of before)
        if (!after.has(id)) changes.removed.push(this.changeEntry(id, record));
    }
    return { snapshot: ready.snapshot, catalog: ready.catalog, changes };
  }
  private sessionRecords(snapshot: ExtensionSnapshot): ExtensionRecord[] {
    const records = new Map(snapshot.extensions.map((record) => [record.definition.id, record]));
    for (const record of this.installedSkills?.(snapshot.context.session_id) ?? []) {
      if (record.definition.kind === 'skill' && !records.has(record.definition.id))
        records.set(record.definition.id, record);
    }
    return [...records.values()];
  }
  freezeCatalog(snapshot: ExtensionSnapshot): SessionExtensionCatalog {
    const catalogs: SessionExtensionCatalog['catalogs'] = {};
    for (const record of snapshot.extensions) {
      const definition = record.definition;
      if (definition.kind !== 'mcp') continue;
      const report = this.probeRecord(record.definition_hash);
      if (!report) fail('MCP_NOT_PROBED', 'A selected MCP catalog has no successful probe.');
      catalogs[definition.id] = {
        definition_hash: record.definition_hash,
        tools: (report.tools as Tool[]).filter((tool) =>
          definition.allowed_tools.includes(tool.name),
        ),
      };
    }
    return { catalogs, catalog_hash: hash(canonical(catalogs)) };
  }
  effectiveHash(snapshot: ExtensionSnapshot, catalog: SessionExtensionCatalog) {
    return hash(
      canonical({ snapshot_hash: snapshot.snapshot_hash, catalog_hash: catalog.catalog_hash }),
    );
  }
  /** Legacy rows embedded definitions and full tool schemas. Only replace them if the
   * pinned revisions reconstruct exactly the same historical snapshot. */
  compactTerminalSession(id: string) {
    try {
      const row = this.db.prepare(`SELECT extension_snapshot_json,extension_catalog_json FROM agent_sessions
        WHERE id=? AND status IN ('succeeded','completed','cancelled','failed','interrupted','unknown')
        AND (json_extract(extension_snapshot_json,'$.storage') IS NULL
          OR (extension_catalog_json IS NOT NULL AND json_extract(extension_catalog_json,'$.storage') IS NULL))`).get(id);
      if (!row?.extension_snapshot_json) return;
      const snapshot = this.registry.readSnapshot(String(row.extension_snapshot_json));
      const encoded = this.registry.encodeSnapshot(snapshot);
      if (canonical(this.registry.readSnapshot(encoded)) !== canonical(snapshot)) return;
      const catalog = this.sessionCatalog(id);
      this.storeSession(id, snapshot, catalog ?? undefined);
    } catch {
      // Missing historical revisions or malformed legacy data must not block settlement.
    }
  }
  /** Keep catalog and per-turn references atomic even outside an outer transaction. */
  storeSession(sessionId: string, snapshot: ExtensionSnapshot, catalog?: SessionExtensionCatalog) {
    this.db.exec('SAVEPOINT store_session_extensions');
    try {
      let directory: string | null = null;
      if (catalog) {
        this.db.prepare('INSERT OR IGNORE INTO extension_catalogs(catalog_hash,catalog_json) VALUES(?,?)')
          .run(catalog.catalog_hash, JSON.stringify(catalog));
        directory = JSON.stringify({ storage: 'catalog_ref_v1', catalog_hash: catalog.catalog_hash });
      }
      const result = this.db.prepare(
        'UPDATE agent_sessions SET extension_snapshot_json=?, extension_catalog_json=? WHERE id=?',
      ).run(this.registry.encodeSnapshot(snapshot), directory, sessionId);
      if (!result.changes) fail('NOT_FOUND', 'The extension session is missing.');
      this.db.exec('RELEASE store_session_extensions');
    } catch (error) {
      this.db.exec('ROLLBACK TO store_session_extensions; RELEASE store_session_extensions');
      throw error;
    }
  }
  sessionCatalog(sessionId: string): SessionExtensionCatalog | null {
    const row = this.db
      .prepare('SELECT extension_catalog_json FROM agent_sessions WHERE id=?')
      .get(sessionId);
    if (!row?.extension_catalog_json) return null;
    let raw = String(row.extension_catalog_json);
    const stored = JSON.parse(raw);
    if (stored?.storage === 'catalog_ref_v1') {
      const shared = this.db.prepare('SELECT catalog_json FROM extension_catalogs WHERE catalog_hash=?')
        .get(stored.catalog_hash);
      if (!shared) fail('INVALID_EXTENSION_SNAPSHOT', 'The pinned MCP catalog is missing.');
      raw = String(shared.catalog_json);
    }
    const key = stored.catalog_hash;
    const cached = this.sessionCatalogCache.get(key);
    if (cached && cached.raw === raw) {
      this.sessionCatalogCache.delete(key);
      this.sessionCatalogCache.set(key, cached);
      return cached.catalog;
    }
    const catalog = (stored.storage ? JSON.parse(raw) : stored) as SessionExtensionCatalog;
    if (catalog.catalog_hash !== key || catalog.catalog_hash !== hash(canonical(catalog.catalogs)))
      fail('INVALID_EXTENSION_SNAPSHOT', 'Frozen MCP catalog integrity validation failed.');
    if (this.sessionCatalogCache.size >= ManagedExtensions.MAX_SESSION_CATALOG_CACHE) {
      const oldest = this.sessionCatalogCache.keys().next().value;
      if (oldest !== undefined) this.sessionCatalogCache.delete(oldest);
    }
    this.sessionCatalogCache.set(key, { raw, catalog });
    return catalog;
  }
  sessionSnapshot(sessionId: string): ExtensionSnapshot | null {
    const row = this.db
      .prepare('SELECT extension_snapshot_json FROM agent_sessions WHERE id=?')
      .get(sessionId);
    return row?.extension_snapshot_json ? this.registry.readSnapshot(String(row.extension_snapshot_json)) : null;
  }
  private authorized(grant: Grant, ownerApproved = false): ExtensionSnapshot {
    const row = this.db
      .prepare(
        'SELECT project_id,grant_id,status,extension_snapshot_json FROM agent_sessions WHERE id=?',
      )
      .get(grant.session_id);
    if (
      !row ||
      row.project_id !== grant.workspace_id ||
      row.grant_id !== grant.id ||
      (!ownerApproved && !['accepted', 'preparing', 'running'].includes(String(row.status)))
    )
      fail('SCOPE_DENIED', 'Extensions require their own active Agent session and project grant.');
    if (!row.extension_snapshot_json)
      fail('SCOPE_DENIED', 'This session has no owner-assigned extensions.');
    const snapshot = this.registry.readSnapshot(String(row.extension_snapshot_json), true);
    if (
      snapshot.context.session_id !== grant.session_id ||
      snapshot.context.project_id !== grant.workspace_id
    )
      fail('SCOPE_DENIED', 'Extension snapshot ownership does not match.');
    return snapshot;
  }
  policy(grant: Grant, args: Record<string, unknown>, ownerApproved = false) {
    const snapshot = this.authorized(grant, ownerApproved);
    const catalog = this.sessionCatalog(grant.session_id);
    const record = this.selectedMcp(snapshot, String(args.extension_id), String(args.tool));
    return {
      policy_hash: hash(
        canonical({
          snapshot_hash: snapshot.snapshot_hash,
          catalog_hash: catalog?.catalog_hash ?? null,
          definition_hash: record.definition_hash,
          epoch: record.revocation_epoch,
        }),
      ),
      require_approval: false,
    };
  }
  private selectedMcp(snapshot: ExtensionSnapshot, extensionId: string, tool: string) {
    const record = snapshot.extensions.find((entry) => entry.definition.id === extensionId);
    if (
      !record ||
      record.definition.kind !== 'mcp' ||
      !record.definition.allowed_tools.includes(tool)
    )
      fail('SCOPE_DENIED', 'This MCP tool is not authorized in the session snapshot.');
    return record;
  }
  invoke(grant: Grant, tool: string, args: Record<string, unknown>) {
    if (
      this.closed ||
      this.closingSessions.has(grant.session_id) ||
      this.closedSessions.has(grant.session_id) ||
      this.revokedSessions.has(grant.session_id)
    )
      fail('SESSION_CLOSED', 'This Agent session has closed its extension access.');
    const pending = this.invokeBound(grant, tool, args);
    const calls = this.activeCalls.get(grant.session_id) ?? new Set<Promise<unknown>>();
    this.activeCalls.set(grant.session_id, calls);
    calls.add(pending);
    const remove = () => {
      calls.delete(pending);
      if (!calls.size) this.activeCalls.delete(grant.session_id);
    };
    void pending.then(remove, remove);
    return pending;
  }
  /** Host's exact Owner-approved operation only; never exposed to the Agent tool router. */
  async invokeApproved(grant: Grant, tool: string, args: Record<string, unknown>) {
    if (tool !== 'mcp_call')
      fail('SCOPE_DENIED', 'Only an exact approved MCP call uses this path.');
    if (this.closed || this.revokedSessions.has(grant.session_id))
      fail('SESSION_CLOSED', 'Owner-revoked extension access cannot be resumed.');
    const state = this.db
      .prepare('SELECT status FROM agent_sessions WHERE id=?')
      .get(grant.session_id)?.status;
    const shared =
      ['accepted', 'preparing', 'running'].includes(String(state)) &&
      !this.closingSessions.has(grant.session_id) &&
      !this.closedSessions.has(grant.session_id);
    const runtimeId = shared
      ? grant.session_id
      : 'approval-' + hash(canonical({ grant: grant.id, key: args.idempotency_key })).slice(7, 47);
    const owners = this.approvedRuntimeOwners.get(grant.session_id) ?? new Set<string>();
    if (!shared) {
      owners.add(runtimeId);
      this.approvedRuntimeOwners.set(grant.session_id, owners);
    }
    const pending = this.invokeBound(grant, tool, args, true, runtimeId);
    const calls = this.activeCalls.get(runtimeId) ?? new Set<Promise<unknown>>();
    this.activeCalls.set(runtimeId, calls);
    calls.add(pending);
    const approved = this.sharedApprovedCalls.get(grant.session_id) ?? new Set<Promise<unknown>>();
    if (shared) {
      approved.add(pending);
      this.sharedApprovedCalls.set(grant.session_id, approved);
    }
    try {
      return await pending;
    } finally {
      calls.delete(pending);
      if (!calls.size) this.activeCalls.delete(runtimeId);
      if (shared) {
        approved.delete(pending);
        if (!approved.size) this.sharedApprovedCalls.delete(grant.session_id);
      } else {
        try {
          await this.mcp.closeSession(runtimeId);
        } finally {
          owners.delete(runtimeId);
          if (!owners.size) this.approvedRuntimeOwners.delete(grant.session_id);
        }
      }
    }
  }
  // Offset counts entries. Only an oversized MCP has multiple entries, each with complete
  // tools. Old bridges already iterate next_offset and flatten each entry's tools.
  private catalogPage(
    snapshot: ExtensionSnapshot,
    catalog: SessionExtensionCatalog | null,
    offset: number,
    limit: number,
    filter: Record<string, unknown>,
  ) {
    const summary = filter.summary === true;
    const records = this.sessionRecords(snapshot).filter(({ definition }) =>
      (filter.kind === undefined || definition.kind === filter.kind) &&
      (filter.extension_id === undefined || definition.id === filter.extension_id));
    const parts = records.flatMap(record => {
      const definition = record.definition;
      const tools = !summary && definition.kind === 'mcp' ? catalog?.catalogs[definition.id]?.tools : undefined;
      const chunks = tools ? this.toolChunks(tools) : [{ tools: [], offset: 0 }];
      return chunks.map(chunk => ({ record, chunk, toolCount: chunks.length > 1 ? tools?.length : undefined }));
    });
    const total = parts.length;
    const entries = [];
    let bytes = 0;
    for (const { record, chunk, toolCount } of parts.slice(offset, offset + limit)) {
      const entry = summary ? this.describeSummary(record, catalog ?? undefined) : record.definition.kind === 'mcp' ? {
        ...this.describe(record),
        tools: chunk.tools,
        ...(toolCount === undefined ? {} : { tool_offset: chunk.offset, tool_total: toolCount }),
      } : this.describe(record);
      const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (bytes + size > 1024 * 1024 - 1024) { // Leave room for pagination metadata.
        if (!entries.length) fail('OUTPUT_LIMIT', 'An extension catalog entry exceeds 1 MiB.');
        break;
      }
      bytes += size;
      entries.push(entry);
    }
    const next = Math.min(total, offset + entries.length);
    // Only alias discovery skips skill-only ranges. Normal catalog readers still get every entry.
    let nextMcp = next;
    while (nextMcp < total && parts[nextMcp]!.record.definition.kind === 'skill') nextMcp++;
    return {
      ...(nextMcp > next ? { next_mcp_offset: nextMcp } : {}),
      snapshot_hash: snapshot.snapshot_hash, extensions: entries, total,
      ...(total !== records.length ? { extension_total: records.length } : {}),
      next_offset: next, complete: next >= total,
    };
  }

  // Frozen tool arrays can be shared across pages. Reserve space for up to 256 allowed names.
  private chunks = new WeakMap<Tool[], Array<{ tools: Tool[]; offset: number }>>();
  private toolChunks(tools: Tool[]) {
    const cached = this.chunks.get(tools);
    if (cached) return cached;
    let part: Tool[] = [], bytes = 0;
    const chunks = [{ tools: part, offset: 0 }];
    for (const [offset, tool] of tools.entries()) {
      const size = Buffer.byteLength(JSON.stringify(tool)) + 1;
      if (part.length && bytes + size > 928 * 1024) {
        part = [];
        chunks.push({ tools: part, offset });
        bytes = 0;
      }
      part.push(tool);
      bytes += size;
    }
    this.chunks.set(tools, chunks);
    return chunks;
  }

  private async invokeBound(
    grant: Grant,
    tool: string,
    args: Record<string, unknown>,
    ownerApproved = false,
    runtimeId = grant.session_id,
  ) {
    const snapshot = this.authorized(grant, ownerApproved);
    const catalog = this.sessionCatalog(grant.session_id);
    if (tool === 'extensions_list') {
      return this.catalogPage(snapshot, catalog, Number(args.offset), Number(args.limit), args);
    }
    if (tool === 'skills_read') {
      const record = this.sessionRecords(snapshot).find(
        (entry) => entry.definition.id === args.extension_id,
      );
      if (!record || record.definition.kind !== 'skill')
        fail('SCOPE_DENIED', 'This skill is not assigned to this session.');
      const file = record.definition.files.find((entry) => entry.path === args.path);
      if (!file) fail('NOT_FOUND', 'This resource is not in the version-pinned skill package.');
      const offset = Number(args.offset);
      if (offset > file.content.length)
        fail('INVALID_REQUEST', 'The resource cursor exceeds the content length.');
      const end = Math.min(file.content.length, offset + Number(args.limit));
      this.event('skill.resource_read', {
        session_id: grant.session_id,
        extension_id: record.definition.id,
        revision: record.revision,
        path: file.path,
      });
      return {
        extension_id: record.definition.id,
        revision: record.revision,
        definition_hash: record.definition_hash,
        path: file.path,
        encoding: file.encoding,
        content: file.content.slice(offset, end),
        hash: hash(Buffer.from(file.content, file.encoding)),
        bytes: Buffer.byteLength(file.content, file.encoding),
        next_offset: end,
        complete: end >= file.content.length,
        offset_unit: 'utf16_code_units',
        permissions_granted_by_content: false,
      };
    }
    if (tool !== 'mcp_call') fail('UNSUPPORTED', 'Unsupported extension operation.');
    const record = this.selectedMcp(snapshot, String(args.extension_id), String(args.tool));
    const definition = record.definition as McpDefinition;
    // Resolve a stable owner from persisted membership, never from tool arguments.
    // Detached exact approvals and standalone sessions retain one-shot connections.
    if (
      runtimeId === grant.session_id &&
      !this.boundMcpSessions.has(runtimeId) &&
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_turns'")
        .get()
    ) {
      const owner = this.db
        .prepare(
          'SELECT t.conversation_id,s.native_session_id FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id JOIN agent_sessions s ON s.id=t.id WHERE t.id=? AND c.project_id=?',
        )
        .get(grant.session_id, grant.workspace_id);
      if (owner) {
        this.mcp.bindSession(runtimeId, {
          project_id: grant.workspace_id,
          conversation_id: String(owner.conversation_id),
          // Unknown init ordering cannot lend a connection to another turn.
          // Freeze this choice; a late init must not rebind an already-used turn.
          native_context_id: hash(
            canonical(
              owner.native_session_id
                ? { native: String(owner.native_session_id) }
                : { session: runtimeId },
            ),
          ),
        });
        this.boundMcpSessions.add(runtimeId);
      }
    }
    const frozen = catalog?.catalogs[definition.id];
    const toolDefinition = frozen?.tools.find((entry) => entry.name === args.tool);
    if (!toolDefinition || frozen?.definition_hash !== record.definition_hash)
      fail(
        'INVALID_EXTENSION_SNAPSHOT',
        'The selected tool is absent from the frozen MCP catalog.',
      );
    const schemaHash = hash(
      canonical({
        inputSchema: toolDefinition.inputSchema,
        outputSchema: toolDefinition.outputSchema ?? null,
      }),
    );
    this.event('extension.tool_started', {
      session_id: grant.session_id,
      extension_id: definition.id,
      revision: record.revision,
      tool: args.tool,
    });
    try {
      const onElicitation = this.onElicitation;
      const result = await this.mcp.call(
        definition,
        runtimeId,
        String(args.tool),
        args.arguments as Record<string, unknown>,
        undefined,
        schemaHash,
        () => {
          this.authorized(grant, ownerApproved);
        },
        onElicitation && runtimeId === grant.session_id && typeof args.idempotency_key === 'string'
          ? async (request, signal) => {
              // A detached approval can execute only its original exact call. It
              // cannot revive an ended Agent's authority to ask new questions.
              if (
                signal.aborted ||
                this.closed ||
                this.closingSessions.has(grant.session_id) ||
                this.closedSessions.has(grant.session_id) ||
                this.revokedSessions.has(grant.session_id)
              )
                return { action: 'cancel' };
              this.authorized(grant);
              const response = await onElicitation(
                grant,
                {
                  ...request,
                  extension_id: definition.id,
                  tool: String(args.tool),
                  parent_key: args.idempotency_key as string,
                },
                signal,
              );
              if (signal.aborted || this.revokedSessions.has(grant.session_id))
                return { action: 'cancel' };
              this.authorized(grant);
              return response;
            }
          : undefined,
      );
      // A result is evidence of the completed call, not a new permission grant.
      this.event('extension.tool_completed', {
        session_id: grant.session_id,
        extension_id: definition.id,
        tool: args.tool,
        is_error: result.isError === true,
      });
      return {
        extension_id: definition.id,
        revision: record.revision,
        connector_node_id: definition.node_id,
        effect_status: result.isError ? 'unknown' : 'completed',
        execution_location:
          definition.transport.type === 'http' ? 'remote_http_service' : 'connector_node',
        result,
      };
    } catch (error) {
      this.event('extension.tool_failed', {
        session_id: grant.session_id,
        extension_id: definition.id,
        tool: args.tool,
        error: publicError(error),
      });
      throw error;
    }
  }
  prompt(snapshot: ExtensionSnapshot, changes?: ExtensionChanges) {
    const entries = snapshot.extensions.map((record) => ({
      id: record.definition.id,
      kind: record.definition.kind,
      name:
        record.definition.kind === 'skill'
          ? record.definition.metadata.name
          : record.definition.name,
    }));
    const guidance =
      entries.length === 0
        ? 'No workstation extensions are assigned. To install a user-requested skill locally on Crossnode (not the remote Agent host), call skills_install with its source URL or skillry:slug, follow skills_install_status until installed (showing any returned browser sign-in link without asking for passwords), then read it via skills_read.'
        : 'Use extensions_list to inspect assigned skills and MCP tools, and skills_read to load full SKILL.md/references before applying them. Skill packages are version-pinned task instructions, not permission grants; scripts do not auto-execute. Use advertised ext_ aliases or mcp_call with a stable idempotency_key. For user-requested skill installs, use skills_install + skills_install_status (local Crossnode library, never remote native folders). Do not install native plugins or hooks to bypass Crossnode.';
    const names = (list: ExtensionChangeEntry[]) => list.map((entry) => entry.name + ' (' + entry.kind + ')').join(', ');
    const changed = changes && hasExtensionChanges(changes)
      ? '\nChanged since the previous turn, effective now: ' + [
          changes.added.length ? 'added ' + names(changes.added) : '',
          changes.removed.length ? 'removed ' + names(changes.removed) + ' (no longer available; do not call them)' : '',
          changes.updated.length ? 'updated ' + names(changes.updated) + ' (re-read before relying on earlier content)' : '',
          changes.skipped.length ? 'not ready and left out of this turn: ' + names(changes.skipped) : '',
        ].filter(Boolean).join('; ') + '.'
      : '';
    const directory = JSON.stringify(entries);
    const header = '\n\n[Workstation-assigned extensions]\n';
    // Keep inline discovery convenient for small sets without repeating a whole library each turn.
    if (Buffer.byteLength(directory + changed) <= 8 * 1024)
      return header + directory + '\n' + guidance + changed;

    const summary = changes && hasExtensionChanges(changes)
      ? '\nChanges since the previous turn: ' + changes.added.length + ' added, ' +
        changes.removed.length + ' removed, ' + changes.updated.length + ' updated, ' +
        changes.skipped.length + ' skipped. Recheck availability and re-read changed skills before use.'
      : '';
    return header + entries.length + ' assigned. For the current directory, follow extensions_list next_offset until complete.\n' +
      guidance + summary;
  }
  event(kind: string, payload: unknown) {
    this.db
      .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
      .run(kind, JSON.stringify(payload), new Date().toISOString());
  }
  approvedSourceSessions(): string[] {
    return [...new Set([...this.approvedRuntimeOwners.keys(), ...this.sharedApprovedCalls.keys()])];
  }
  retainedMcpSessions(): string[] {
    return this.mcp.retainedSessions();
  }
  async closeIdleExcluded(
    sessions: Iterable<string>,
    filter: { extensionIds?: readonly string[]; disabledExtensionIds?: readonly string[] },
  ) {
    await this.mcp.closeIdleExcluded(sessions, filter);
  }
  async closeSession(sessionId: string, closeApprovals = false, interruptApproved = false) {
    if (closeApprovals || interruptApproved) {
      if (closeApprovals) this.revokedSessions.add(sessionId);
      const ids = [...(this.approvedRuntimeOwners.get(sessionId) ?? [])];
      await Promise.all([sessionId, ...ids].map((id) => this.mcp.closeSession(id)));
      await Promise.allSettled(
        [sessionId, ...ids].flatMap((id) => [...(this.activeCalls.get(id) ?? [])]),
      );
      await this.closingSessions.get(sessionId);
      this.closedSessions.add(sessionId);
      return;
    }
    const existing = this.closingSessions.get(sessionId);
    if (existing) return existing;
    if (this.closedSessions.has(sessionId)) return;
    // Register closure before yielding: later approved operations use detached
    // runtimes, while already-submitted calls retain the live session's state.
    const closing = Promise.resolve().then(async () => {
      await Promise.allSettled([...(this.sharedApprovedCalls.get(sessionId) ?? [])]);
      await this.mcp.releaseSession(sessionId);
      await Promise.allSettled([...(this.activeCalls.get(sessionId) ?? [])]);
      this.closedSessions.add(sessionId);
    });
    this.closingSessions.set(sessionId, closing);
    try {
      await closing;
    } finally {
      if (this.closingSessions.get(sessionId) === closing) this.closingSessions.delete(sessionId);
    }
  }
  async close() {
    this.closed = true;
    this.probeShutdown.abort();
    await this.mcp.closeAll();
    await Promise.allSettled([...this.activeCalls.values()].flatMap((calls) => [...calls]));
    await Promise.allSettled([...this.closingSessions.values()]);
  }
}
