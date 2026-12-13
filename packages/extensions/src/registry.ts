import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { fail, id } from '../../contracts/src/index.ts';
import { markRequestRejected } from '../../contracts/src/request-outcome.ts';
import { canonical, hash } from '../../p0-host/src/hash.ts';
import {
  ALL_EXTENSION_PROVIDERS,
  extensionDefinitionSchema,
  extensionBindingSchema,
  extensionRecordSchema,
  extensionBindingRecordSchema,
  extensionResolveSchema,
  extensionSnapshotSchema,
  extensionUpdateSchema,
  extensionBindingUpdateSchema,
  extensionArchiveSchema,
  extensionListSchema,
  extensionBindingListSchema,
} from './contracts.ts';
import type {
  ExtensionDefinition,
  ExtensionProvider,
  ExtensionRecord,
  ExtensionBinding,
  ExtensionBindingRecord,
  ExtensionResolveContext,
  ExtensionResolution,
  ExtensionSnapshot,
  ExtensionIssue,
} from './contracts.ts';

type Table = 'extensions' | 'extension_bindings';
type AnyRecord = ExtensionRecord | ExtensionBindingRecord;
type RevisionRow = Record<string, unknown>;
const revisionRef = z.object({ id, revision: z.number().int().positive() }).strict();
const storedSnapshot = extensionSnapshotSchema.extend({
  storage: z.literal('revision_refs_v1'),
  extensions: z.array(revisionRef),
  bindings: z.array(revisionRef),
});

function sameRows(previous: RevisionRow[], current: RevisionRow[]) {
  return previous.length === current.length && current.every((row, i) =>
    Object.keys(row).every(key => row[key] === previous[i]![key]));
}

function freezeTree(value: unknown) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeTree(child);
  Object.freeze(value);
}

/** Stores versioned extension definitions and scope bindings. */
export class ExtensionRegistry {
  readonly db: DatabaseSync;
  private savepoint = 0;
  constructor(db: DatabaseSync) {
    this.db = db;
    for (const table of ['extensions', 'extension_bindings'] as const) {
      db.exec(`CREATE TABLE IF NOT EXISTS ${table}(
        id TEXT PRIMARY KEY, definition_json TEXT NOT NULL, definition_hash TEXT NOT NULL,
        revision INTEGER NOT NULL, revocation_epoch INTEGER NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT
      ); CREATE TABLE IF NOT EXISTS ${table}_revisions(
        id TEXT NOT NULL, definition_json TEXT NOT NULL, definition_hash TEXT NOT NULL,
        revision INTEGER NOT NULL, revocation_epoch INTEGER NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
        PRIMARY KEY(id,revision)
      );`);
    }
  }

  create(input: unknown): ExtensionRecord {
    return this.createRecord(
      'extensions',
      extensionDefinitionSchema.parse(input),
    ) as ExtensionRecord;
  }
  get(extensionId: string): ExtensionRecord {
    return this.getRecord('extensions', extensionId) as ExtensionRecord;
  }
  list(input: unknown = {}): ExtensionRecord[] {
    const options = extensionListSchema.parse(input);
    return (this.listRecords('extensions', options.include_archived) as ExtensionRecord[]).filter(
      (record) => !options.kind || record.definition.kind === options.kind,
    );
  }
  update(extensionId: string, expectedRevision: number, input: unknown): ExtensionRecord {
    const { definition } = extensionUpdateSchema.parse({
      id: extensionId,
      expected_revision: expectedRevision,
      definition: input,
    });
    return this.updateRecord(
      'extensions',
      extensionId,
      expectedRevision,
      definition,
    ) as ExtensionRecord;
  }
  archive(extensionId: string, expectedRevision: number): ExtensionRecord {
    return this.archiveRecord('extensions', extensionId, expectedRevision) as ExtensionRecord;
  }
  history(extensionId: string, limit = 20): ExtensionRecord[] {
    return this.historyRecords('extensions', extensionId, limit) as ExtensionRecord[];
  }

  createBinding(input: unknown): ExtensionBindingRecord {
    return this.createRecord(
      'extension_bindings',
      extensionBindingSchema.parse(input),
    ) as ExtensionBindingRecord;
  }
  getBinding(bindingId: string): ExtensionBindingRecord {
    return this.getRecord('extension_bindings', bindingId) as ExtensionBindingRecord;
  }
  listBindings(input: unknown = {}): ExtensionBindingRecord[] {
    const options = extensionBindingListSchema.parse(input);
    return this.listRecords(
      'extension_bindings',
      options.include_archived,
    ) as ExtensionBindingRecord[];
  }
  updateBinding(
    bindingId: string,
    expectedRevision: number,
    input: unknown,
  ): ExtensionBindingRecord {
    const { binding } = extensionBindingUpdateSchema.parse({
      id: bindingId,
      expected_revision: expectedRevision,
      binding: input,
    });
    return this.updateRecord(
      'extension_bindings',
      bindingId,
      expectedRevision,
      binding,
    ) as ExtensionBindingRecord;
  }
  archiveBinding(bindingId: string, expectedRevision: number): ExtensionBindingRecord {
    return this.archiveRecord(
      'extension_bindings',
      bindingId,
      expectedRevision,
    ) as ExtensionBindingRecord;
  }
  bindingHistory(bindingId: string, limit = 20): ExtensionBindingRecord[] {
    return this.historyRecords('extension_bindings', bindingId, limit) as ExtensionBindingRecord[];
  }

  resolve(input: unknown): ExtensionResolution {
    const context = extensionResolveSchema.parse(input);
    const bindings = this.listBindings().filter(
      (record) => record.definition.enabled && this.applies(record.definition, context),
    );
    const allowed = new Set(bindings.flatMap((record) => record.definition.allow));
    const denied = new Set([
      ...bindings.flatMap((record) => record.definition.deny),
      ...context.disabled_extension_ids,
    ]);
    const requested =
      context.extension_ids ?? [...allowed].filter((extensionId) => !denied.has(extensionId));
    const selected = new Map<string, ExtensionRecord>();
    const issues: ExtensionIssue[] = [];
    const issueKeys = new Set<string>();
    const issue = (
      code: string,
      message: string,
      extensionId: string,
      dependentId?: string,
    ) => {
      const key = `${code}:${extensionId}:${dependentId ?? ''}`;
      if (!issueKeys.has(key)) {
        issueKeys.add(key);
        issues.push({
          code,
          message,
          extension_id: extensionId,
          ...(dependentId ? { dependent_extension_id: dependentId } : {}),
        });
      }
    };
    const lookup = this.db.prepare('SELECT * FROM extensions WHERE id=?');
    const visit = (extensionId: string, dependentId?: string) => {
      const dependency = Boolean(dependentId);
      if (selected.has(extensionId)) {
        if (dependency && selected.get(extensionId)!.definition.kind !== 'mcp')
          issue(
            'DEPENDENCY_KIND_MISMATCH',
            'A skill MCP dependency must reference an MCP extension.',
            extensionId,
            dependentId,
          );
        return;
      }
      if (denied.has(extensionId)) {
        issue(
          'EXTENSION_DENIED',
          'The extension is explicitly denied for this session.',
          extensionId,
          dependentId,
        );
        return;
      }
      if (!allowed.has(extensionId)) {
        issue(
          'EXTENSION_NOT_GRANTED',
          'The extension has not been granted by an applicable binding.',
          extensionId,
          dependentId,
        );
        return;
      }
      const row = lookup.get(extensionId);
      if (!row) {
        issue(
          'EXTENSION_NOT_FOUND',
          'An enabled binding references a missing extension.',
          extensionId,
          dependentId,
        );
        return;
      }
      const record = this.readRow('extensions', row) as ExtensionRecord;
      if (record.archived_at || !record.definition.enabled) {
        // Disabled defaults disappear from new sessions. Explicit selections and
        // required dependencies still fail, rather than silently losing a requirement.
        if (!dependency && context.extension_ids === undefined) return;
        issue(
          'EXTENSION_UNAVAILABLE',
          'The selected extension is archived or disabled.',
          extensionId,
          dependentId,
        );
        return;
      }
      if (dependency && record.definition.kind !== 'mcp') {
        issue(
          'DEPENDENCY_KIND_MISMATCH',
          'A skill MCP dependency must reference an MCP extension.',
          extensionId,
          dependentId,
        );
        return;
      }
      if (
        record.definition.kind === 'skill' &&
        !record.definition.metadata.providers.some(provider => provider === context.provider)
      ) {
        issue(
          'PROVIDER_UNSUPPORTED',
          'This skill is not compatible with the selected Agent provider.',
          extensionId,
          dependentId,
        );
        return;
      }
      selected.set(extensionId, record);
      if (record.definition.kind === 'skill')
        for (const dependencyId of record.definition.metadata.required_mcp_ids)
          visit(dependencyId, extensionId);
    };
    for (const extensionId of [...requested].sort()) visit(extensionId);
    if (issues.length) return { snapshot: null, blocking_issues: issues };
    const content = {
      schema_version: 1 as const,
      // Freeze the effective roots even when the caller selected all defaults.
      // Re-enabling an omitted default cannot add a capability to this snapshot.
      context: {
        ...context,
        extension_ids: [...requested].filter((extensionId) => selected.has(extensionId)).sort(),
      },
      extensions: [...selected.values()].sort((a, b) =>
        a.definition.id.localeCompare(b.definition.id),
      ),
      bindings: bindings.sort((a, b) => a.definition.id.localeCompare(b.definition.id)),
      denied_ids: [...denied].sort(),
    };
    return {
      snapshot: { ...content, snapshot_hash: hash(canonical(content)) },
      blocking_issues: [],
    };
  }

  /** Only the physical representation changes. The hash still covers the full v1 snapshot. */
  encodeSnapshot(snapshot: ExtensionSnapshot) {
    const ref = (record: AnyRecord) => ({ id: record.definition.id, revision: record.revision });
    return JSON.stringify({
      ...snapshot, storage: 'revision_refs_v1',
      extensions: snapshot.extensions.map(ref), bindings: snapshot.bindings.map(ref),
    });
  }

  // A single immutable working set accelerates consecutive catalog pages. Re-read all rows
  // on every use, including current definitions. Never cache a grant or a deny decision.
  private lastRead?: { raw: string; rows: RevisionRow[]; snapshot: ExtensionSnapshot };
  private pinnedRows(table: Table, refs: z.infer<typeof revisionRef>[]) {
    if (!refs.length) return [];
    const rows = this.db.prepare(`
      SELECT r.*, c.revocation_epoch AS current_epoch, c.archived_at AS current_archived,
             c.definition_hash AS current_hash,
             c.definition_json = r.definition_json AS same_definition
      FROM json_each(?) AS requested
      JOIN ${table}_revisions r ON r.id=json_extract(requested.value,'$.id')
                              AND r.revision=json_extract(requested.value,'$.revision')
      LEFT JOIN ${table} c ON c.id=r.id
      ORDER BY requested.key`).all(JSON.stringify(refs));
    if (rows.length !== refs.length)
      fail('INVALID_EXTENSION_SNAPSHOT', 'A pinned extension or binding revision is missing.');
    return rows;
  }

  readSnapshot(raw: string, forUse = false): ExtensionSnapshot {
    const value = JSON.parse(raw);
    if (value?.storage === undefined)
      return forUse ? this.validateSnapshot(value) : value;
    const { storage, extensions, bindings, ...base } = storedSnapshot.parse(value);
    const definitions = this.pinnedRows('extensions', extensions);
    const rules = this.pinnedRows('extension_bindings', bindings);
    const rows = [...definitions, ...rules];
    let snapshot: ExtensionSnapshot;
    if (this.lastRead?.raw === raw && sameRows(this.lastRead.rows, rows)) {
      snapshot = this.lastRead.snapshot;
    } else {
      snapshot = this.parseSnapshot({
        ...base,
        extensions: definitions.map(row => this.readRow('extensions', row)),
        bindings: rules.map(row => this.readRow('extension_bindings', row)),
      });
      freezeTree(snapshot);
      this.lastRead = { raw, rows, snapshot };
    }
    // History may be viewed after an archive. Only active use needs today's authority.
    if (!forUse) return snapshot;
    this.checkCurrent('extensions', snapshot.extensions, definitions);
    this.checkCurrent('extension_bindings', snapshot.bindings, rules);
    return this.validateAssignments(snapshot, true);
  }

  private checkCurrent(table: Table, records: AnyRecord[], rows: RevisionRow[]) {
    for (const [i, record] of records.entries()) {
      const row = rows[i]!;
      if (row.current_archived !== null || row.current_epoch !== record.revocation_epoch ||
          record.archived_at || !record.definition.enabled)
        fail(table === 'extensions' ? 'EXTENSION_REVOKED' : 'BINDING_REVOKED',
          'The frozen capability has been disabled, archived, or revoked.');
      // The common case already matched the exact revision bytes in SQLite.
      if (row.same_definition !== 1 || row.current_hash !== record.definition_hash)
        this.validatePinnedRecord(table, record);
    }
  }

  /** Call before every use. Re-enabling a definition never revives an older capability. */
  validateSnapshot(input: unknown): ExtensionSnapshot {
    return this.validateAssignments(this.parseSnapshot(input), false);
  }
  private parseSnapshot(input: unknown) {
    const snapshot = extensionSnapshotSchema.parse(input);
    const { snapshot_hash, ...content } = snapshot;
    if (hash(canonical(content)) !== snapshot_hash)
      fail(
        'INVALID_EXTENSION_SNAPSHOT',
        'The extension snapshot hash does not match its contents.',
      );
    return snapshot;
  }
  private validateAssignments(snapshot: ExtensionSnapshot, pinsChecked: boolean) {
    const selected = new Map(snapshot.extensions.map((record) => [record.definition.id, record]));
    if (
      selected.size !== snapshot.extensions.length ||
      new Set(snapshot.bindings.map((record) => record.definition.id)).size !==
        snapshot.bindings.length
    )
      fail('INVALID_EXTENSION_SNAPSHOT', 'Snapshot records must have unique IDs.');
    const allowed = new Set<string>();
    const denied = new Set(snapshot.context.disabled_extension_ids);
    for (const binding of snapshot.bindings) {
      if (!pinsChecked) this.validatePinnedRecord('extension_bindings', binding);
      if (!this.applies(binding.definition, snapshot.context))
        fail(
          'INVALID_EXTENSION_SNAPSHOT',
          'A binding does not apply to the frozen session context.',
        );
      for (const extensionId of binding.definition.allow) allowed.add(extensionId);
      for (const extensionId of binding.definition.deny) denied.add(extensionId);
    }
    if (canonical([...denied].sort()) !== canonical([...snapshot.denied_ids].sort()))
      fail('INVALID_EXTENSION_SNAPSHOT', 'Snapshot deny rules do not match their bindings.');
    // New denials apply to active sessions; new allows do not grant new tools to them.
    for (const binding of this.listBindings())
      if (binding.definition.enabled && this.applies(binding.definition, snapshot.context)) {
        for (const extensionId of binding.definition.deny)
          if (selected.has(extensionId))
            fail(
              'BINDING_REVOKED',
              'A current extension binding denies a frozen session capability.',
            );
      }
    for (const record of snapshot.extensions) {
      if (!pinsChecked) this.validatePinnedRecord('extensions', record);
      if (!allowed.has(record.definition.id) || denied.has(record.definition.id))
        fail('INVALID_EXTENSION_SNAPSHOT', 'The extension is not allowed by the frozen bindings.');
      if (record.definition.kind === 'skill') {
        if (!record.definition.metadata.providers.some(provider => provider === snapshot.context.provider))
          fail('INVALID_EXTENSION_SNAPSHOT', 'The skill provider does not match the session.');
        for (const dependencyId of record.definition.metadata.required_mcp_ids)
          if (selected.get(dependencyId)?.definition.kind !== 'mcp')
            fail('INVALID_EXTENSION_SNAPSHOT', 'A required MCP dependency is absent.');
      }
    }
    const expected = new Set<string>();
    const requireSelected = (extensionId: string) => {
      if (expected.has(extensionId)) return;
      const record = selected.get(extensionId);
      if (!record)
        fail('INVALID_EXTENSION_SNAPSHOT', 'A selected extension is missing from the snapshot.');
      expected.add(extensionId);
      if (record.definition.kind === 'skill')
        for (const dependencyId of record.definition.metadata.required_mcp_ids)
          requireSelected(dependencyId);
    };
    for (const extensionId of snapshot.context.extension_ids ??
      [...allowed].filter((value) => !denied.has(value)))
      requireSelected(extensionId);
    if (expected.size !== selected.size)
      fail(
        'INVALID_EXTENSION_SNAPSHOT',
        'The snapshot contains an extension outside the frozen selection.',
      );
    return snapshot;
  }

  private validatePinnedRecord(table: Table, record: AnyRecord) {
    const code = table === 'extensions' ? 'EXTENSION_REVOKED' : 'BINDING_REVOKED';
    const row = this.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(record.definition.id);
    if (!row) fail(code, 'The frozen capability definition no longer exists.');
    const current = this.readRow(table, row);
    if (
      record.archived_at ||
      !record.definition.enabled ||
      current.archived_at ||
      !current.definition.enabled ||
      current.revocation_epoch !== record.revocation_epoch
    )
      fail(
        code,
        'The frozen capability has been disabled, archived, or revoked. Start a newly authorized session.',
      );
    const historical = this.db
      .prepare(`SELECT * FROM ${table}_revisions WHERE id=? AND revision=?`)
      .get(record.definition.id, record.revision);
    if (!historical || canonical(this.readRow(table, historical)) !== canonical(record))
      fail(
        'INVALID_EXTENSION_SNAPSHOT',
        'The frozen definition does not match its immutable revision.',
      );
  }

  /**
   * Toggle which Agent providers have an extension enabled via managed provider-scoped bindings
   * (`provider-<provider>`). Respects global bindings by adding a provider deny only when needed
   * to turn an extension off for a specific provider.
   */
  setExtensionProviders(
    extensionId: string,
    providers: ExtensionProvider[],
  ): {
    extension: ExtensionRecord;
    bindings: ExtensionBindingRecord[];
    providers: ExtensionProvider[];
  } {
    const desired = new Set<ExtensionProvider>(providers);
    return this.transaction(() => {
      let ext = this.get(extensionId);
      if (ext.archived_at)
        fail('EXTENSION_ARCHIVED', 'Archived definitions cannot be edited or reused.');

      let nextDef = ext.definition;
      let needsExtUpdate = false;
      if (!nextDef.enabled && desired.size > 0) {
        nextDef = { ...nextDef, enabled: true };
        needsExtUpdate = true;
      }
      if (nextDef.kind === 'skill') {
        const mergedProviders = [...new Set([...nextDef.metadata.providers, ...desired])];
        if (mergedProviders.length !== nextDef.metadata.providers.length) {
          nextDef = {
            ...nextDef,
            metadata: { ...nextDef.metadata, providers: mergedProviders },
          };
          needsExtUpdate = true;
        }
      }
      if (needsExtUpdate) {
        ext = this.update(extensionId, ext.revision, nextDef);
      }

      const allBindings = this.listBindings({ include_archived: true });
      const activeBindings = allBindings.filter((b) => !b.archived_at);
      const updatedBindings: ExtensionBindingRecord[] = [];

      for (const provider of ALL_EXTENSION_PROVIDERS) {
        const want = desired.has(provider);
        const preferredPrefix = `provider-${provider}`;
        const existingManaged = activeBindings.find(
          (b) =>
            b.definition.scope.type === 'provider' &&
            b.definition.scope.target_id === provider &&
            (b.definition.id === preferredPrefix ||
              b.definition.id.startsWith(`${preferredPrefix}-`)),
        );
        const otherActiveForProvider = activeBindings.filter(
          (b) =>
            b.definition.enabled &&
            b.definition.id !== existingManaged?.definition.id &&
            (b.definition.scope.type === 'global' ||
              (b.definition.scope.type === 'provider' &&
                b.definition.scope.target_id === provider)),
        );
        const allowedByOther = otherActiveForProvider.some((b) =>
          b.definition.allow.includes(extensionId),
        );

        if (!existingManaged) {
          if (!want && !allowedByOther) continue;
          let candidateId = preferredPrefix;
          let suffix = 2;
          while (allBindings.some((b) => b.definition.id === candidateId)) {
            candidateId = `${preferredPrefix}-${suffix++}`;
          }
          const created = this.createBinding({
            id: candidateId,
            scope: { type: 'provider', target_id: provider },
            allow: want ? [extensionId] : [],
            deny: !want && allowedByOther ? [extensionId] : [],
            enabled: true,
          });
          updatedBindings.push(created);
          continue;
        }

        const currentAllow = existingManaged.definition.allow.filter((x) => x !== extensionId);
        const currentDeny = existingManaged.definition.deny.filter((x) => x !== extensionId);
        if (want) currentAllow.push(extensionId);
        else if (allowedByOther) currentDeny.push(extensionId);

        const nextBinding: ExtensionBinding = {
          ...existingManaged.definition,
          allow: currentAllow,
          deny: currentDeny,
          enabled: want ? true : existingManaged.definition.enabled,
        };
        const updated = this.updateBinding(
          existingManaged.definition.id,
          existingManaged.revision,
          nextBinding,
        );
        updatedBindings.push(updated);
      }

      return {
        extension: ext,
        bindings: updatedBindings,
        providers: ALL_EXTENSION_PROVIDERS.filter((p) => desired.has(p)),
      };
    });
  }

  private applies(binding: ExtensionBinding, context: ExtensionResolveContext): boolean {
    const scope = binding.scope;
    return (
      scope.type === 'global' ||
      (scope.type === 'provider' && scope.target_id === context.provider) ||
      (scope.type === 'agent' && scope.target_id === context.agent_profile_id) ||
      (scope.type === 'project' && scope.target_id === context.project_id) ||
      (scope.type === 'session' && scope.target_id === context.session_id)
    );
  }
  private createRecord(
    table: Table,
    definition: ExtensionDefinition | ExtensionBinding,
  ): AnyRecord {
    return this.transaction(() => {
      if (this.db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(definition.id))
        fail('VERSION_CONFLICT', 'This ID already exists, including archived definitions.');
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO ${table}(id,definition_json,definition_hash,revision,revocation_epoch,created_at,updated_at,archived_at) VALUES(?,?,?,1,0,?,?,NULL)`,
        )
        .run(definition.id, JSON.stringify(definition), hash(canonical(definition)), now, now);
      this.recordRevision(table, definition.id);
      return this.getRecord(table, definition.id);
    });
  }
  private getRecord(table: Table, value: string): AnyRecord {
    id.parse(value);
    const row = this.db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(value);
    if (!row) fail('NOT_FOUND', 'Extension or binding not found.');
    return this.readRow(table, row);
  }
  private listRecords(table: Table, includeArchived: boolean): AnyRecord[] {
    return this.db
      .prepare(
        `SELECT * FROM ${table}${includeArchived ? '' : ' WHERE archived_at IS NULL'} ORDER BY id`,
      )
      .all()
      .map((row) => this.readRow(table, row));
  }
  private updateRecord(
    table: Table,
    value: string,
    expectedRevision: number,
    definition: ExtensionDefinition | ExtensionBinding,
  ): AnyRecord {
    return this.transaction(() => {
      const current = this.getRecord(table, value);
      this.assertRevision(current, expectedRevision);
      if (current.archived_at)
        fail('EXTENSION_ARCHIVED', 'Archived definitions cannot be edited or reused.');
      if (
        'kind' in current.definition &&
        'kind' in definition &&
        current.definition.kind !== definition.kind
      )
        fail('INVALID_CONFIG', 'An extension cannot change kind.');
      if (canonical(current.definition) === canonical(definition)) return current;
      const revoke = this.isRevocation(current.definition, definition);
      this.db
        .prepare(
          `UPDATE ${table} SET definition_json=?,definition_hash=?,revision=revision+1,revocation_epoch=revocation_epoch+?,updated_at=? WHERE id=? AND revision=?`,
        )
        .run(
          JSON.stringify(definition),
          hash(canonical(definition)),
          Number(revoke),
          new Date().toISOString(),
          value,
          expectedRevision,
        );
      this.recordRevision(table, value);
      return this.getRecord(table, value);
    });
  }
  private isRevocation(
    previous: ExtensionDefinition | ExtensionBinding,
    next: ExtensionDefinition | ExtensionBinding,
  ): boolean {
    if (previous.enabled && !next.enabled) return true;
    if ('scope' in previous && 'scope' in next)
      return (
        canonical(previous.scope) !== canonical(next.scope) ||
        previous.allow.some((value) => !next.allow.includes(value)) ||
        next.deny.some((value) => !previous.deny.includes(value))
      );
    if ('kind' in previous && previous.kind === 'mcp' && 'kind' in next && next.kind === 'mcp')
      return (
        previous.node_id !== next.node_id ||
        canonical(previous.transport) !== canonical(next.transport) ||
        previous.allowed_tools.some((value) => !next.allowed_tools.includes(value))
      );
    return false;
  }
  private archiveRecord(table: Table, value: string, expectedRevision: number): AnyRecord {
    extensionArchiveSchema.parse({ id: value, expected_revision: expectedRevision });
    return this.transaction(() => {
      const current = this.getRecord(table, value);
      this.assertRevision(current, expectedRevision);
      if (current.archived_at) return current;
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE ${table} SET archived_at=?,updated_at=?,revision=revision+1,revocation_epoch=revocation_epoch+1 WHERE id=? AND revision=?`,
        )
        .run(now, now, value, expectedRevision);
      this.recordRevision(table, value);
      return this.getRecord(table, value);
    });
  }
  private historyRecords(table: Table, value: string, limit: number): AnyRecord[] {
    this.getRecord(table, value);
    z.number().int().min(1).max(1000).parse(limit);
    return this.db
      .prepare(`SELECT * FROM ${table}_revisions WHERE id=? ORDER BY revision DESC LIMIT ?`)
      .all(value, limit)
      .map((row) => this.readRow(table, row));
  }
  private readRow(table: Table, row: Record<string, unknown>): AnyRecord {
    const record = {
      definition: JSON.parse(String(row.definition_json)),
      definition_hash: String(row.definition_hash),
      revision: Number(row.revision),
      revocation_epoch: Number(row.revocation_epoch),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      archived_at: row.archived_at === null ? null : String(row.archived_at),
    };
    const parsed =
      table === 'extensions'
        ? extensionRecordSchema.parse(record)
        : extensionBindingRecordSchema.parse(record);
    if (
      parsed.definition.id !== String(row.id) ||
      hash(canonical(parsed.definition)) !== parsed.definition_hash
    )
      fail('INVALID_CONFIG', 'Stored extension metadata failed integrity validation.');
    return parsed;
  }
  private assertRevision(record: AnyRecord, expected: number) {
    if (record.revision !== expected)
      fail('VERSION_CONFLICT', 'The definition changed. Reload before saving.');
  }
  private recordRevision(table: Table, value: string) {
    this.db
      .prepare(
        `INSERT INTO ${table}_revisions(id,definition_json,definition_hash,revision,revocation_epoch,created_at,updated_at,archived_at) SELECT id,definition_json,definition_hash,revision,revocation_epoch,created_at,updated_at,archived_at FROM ${table} WHERE id=?`,
      )
      .run(value);
  }
  private transaction<T>(operation: () => T): T {
    const name = `extension_write_${++this.savepoint}`;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = operation();
      this.db.exec(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`);
      markRequestRejected(error);
      throw error;
    }
  }
}
