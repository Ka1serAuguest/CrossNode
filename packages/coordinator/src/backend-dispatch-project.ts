import type { Backend } from './backend.ts';
import type { procedures } from './contracts.ts';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { Host } from '../../p0-host/src/host.ts';
import { LocalControl } from '../../p0-host/src/control.ts';
import { Files, relativePath, inside } from '../../p0-host/src/files.ts';
import { tokenHash, hash, canonical } from '../../p0-host/src/hash.ts';
import {
  hostConfigSchema,
  fail,
  publicError,
  CrossnodeError,
  browserSnapshotOptionsSchema,
} from '../../contracts/src/index.ts';
import type { HostConfig } from '../../contracts/src/index.ts';
import {
  gitBranches,
  gitDiff,
  gitDiscoverWorktrees,
  gitLog,
  gitStatus,
  gitSummary,
  invalidateGitReadCaches,
} from '../../p0-host/src/git.ts';
import { PRIMARY_CHECKOUT_ID } from './checkout-status-cache.ts';
import {
  invalidateProjectIndex,
  listProjectDirectory,
  locateProjectFile,
  locateProjectFiles,
  previewProjectFile,
  projectRelativePath,
} from './file-preview-read.ts';
import { externalCapabilities, openProjectFileExternally } from './file-open-external.ts';
import { NO_FOLDER_NAME, NO_FOLDER_PROJECT_ID } from './no-folder-project.ts';
import type { AgentProfile, AgentProfileRecord } from '../../agent-host/src/profile.ts';
import {
  markRequestRejected,
  requestErrorOutcome,
  recordRequestOutcome,
} from '../../contracts/src/request-outcome.ts';

const DEFAULT_PROJECT_COMMAND_SLOTS = 6;

export async function dispatchProjectProcedure(
  backend: Backend,
  method: keyof typeof procedures,
  p: any,
  requestId?: string,
): Promise<unknown> {
  backend.updates.assertAvailable();
  if (method === 'projects.ensure_scratch') {
    // "No folder" (see no-folder-project.ts): created on first use in ~/Crossnode/No folder.
    const id = NO_FOLDER_PROJECT_ID;
    const row = backend.db.prepare('SELECT config_json FROM projects WHERE id=?').get(id);
    // A retained project keeps its original folder. Its state is bound to that folder, so a
    // deleted folder fails like any other project's.
    const root = row
      ? hostConfigSchema.parse(JSON.parse(String(row.config_json))).workspace.root
      : backend.noFolderRoot;
    if (!row) await fs.mkdir(root, { recursive: true });
    if (row && !backend.isProjectRemoved(id)) {
      const host = await backend.open(id);
      return { id, root: host.files.root, open: true };
    }
    // First use, or restoring it after removal: registering the same folder restores the
    // original identity and history.
    return dispatchProjectProcedure(backend, 'projects.register', { id, name: NO_FOLDER_NAME, root }, requestId);
  }
  if (method === 'projects.register') {
    let files: Files;
    let restoredId: string | undefined;
    try {
      if (backend.db.prepare('SELECT 1 FROM projects WHERE id=?').get(p.id) && !backend.isProjectRemoved(p.id))
        fail('VERSION_CONFLICT', 'Project ID is already registered.');
      files = await Files.open(p.root);
      for (const vaultRoot of [
        backend.nodes.credentialVault!.directory,
        path.join(backend.connectionServiceDirectory, 'ssh-credentials'),
      ])
        if (inside(files.root, vaultRoot) || inside(vaultRoot, files.root))
          fail('SCOPE_DENIED', 'A project must not expose local saved SSH authentication storage.');
      for (const row of backend.db.prepare('SELECT config_json FROM agent_profile_revisions').all()) {
        const profile = JSON.parse(String(row.config_json)) as AgentProfile;
        for (const location of await backend.agentStoragePaths(profile))
          if (inside(files.root, location) || inside(location, files.root))
            fail(
              'SCOPE_DENIED',
              'A project must not expose native Agent configuration or history, including archived references.',
            );
      }
      for (const row of backend.db.prepare('SELECT id,config_json FROM projects').all()) {
        const cfg = hostConfigSchema.parse(JSON.parse(String(row.config_json)));
        if (backend.isProjectRemoved(String(row.id))) {
          if (path.relative(cfg.workspace.root, files.root) === '') restoredId = String(row.id);
          else if (row.id === p.id) fail('VERSION_CONFLICT', 'Project ID belongs to a different retained folder.');
          continue;
        }
        if (path.relative(cfg.workspace.root, files.root) === '')
          fail('VERSION_CONFLICT', 'This folder is already registered as a project.');
      }
    } catch (error) {
      // All checks above are read-only. Opening/restoring a Host and creating
      // its state below can have effects, so their failures remain uncertain.
      markRequestRejected(error);
      throw error;
    }
    if (restoredId) {
      // Folder selection is the explicit restore action. Keep the original
      // identity, name and state instead of creating a second project history.
      await backend.openNew(restoredId);
      backend.db.prepare('DELETE FROM project_removals WHERE project_id=?').run(restoredId);
      return { id: restoredId, root: files.root, open: true };
    }
    await fs.mkdir(backend.root, { recursive: true, mode: 0o700 });
    const state = path.join(backend.root, p.id);
    await fs.mkdir(state, { mode: 0o700 });
    const config: HostConfig = {
      protocol_version: '0.1',
      node_id: 'local-' + p.id,
      workspace: { id: p.id, root: files.root },
      state_dir: state,
      port: 0,
      grants: [],
      command_profiles: [],
      command_slots: DEFAULT_PROJECT_COMMAND_SLOTS,
    };
    const host = await Host.open(config);
    try {
      await host.listen();
      backend.db
        .prepare('INSERT INTO projects VALUES(?,?,?,?)')
        .run(p.id, p.name, JSON.stringify(config), new Date().toISOString());
      backend.hosts.set(p.id, host);
      backend.bindResources(host);
    } catch (error) {
      await host.close();
      throw error;
    }
    return { id: p.id, root: files.root, open: true };
  }
  if (method === 'projects.remove') {
    backend.config(p.project_id);
    const host = backend.hosts.get(p.project_id);
    if (backend.conversations.isBusy(p.project_id))
      fail('BUSY', 'A conversation message is being prepared in this project.');
    if (host) {
      if (
        host.commands.running.size ||
        backend.services.active(p.project_id) ||
        host.busy ||
        [...backend.sessions.live.values()].some((s) => s.host === host)
      )
        fail('BUSY', 'Cancel running operations and Agent sessions before removing this project.');
      await backend.terminals.closeProject(p.project_id);
      await backend.terminalPreviews.closeProject(p.project_id);
      await backend.taskBrowsers.closeProjectFilePreviews(p.project_id);
      await host.close();
      invalidateProjectIndex(host.files.root);
      backend.services.managers.delete(p.project_id);
      backend.hosts.delete(p.project_id);
    }
    const preferences = backend.preferences.get();
    if (preferences.last_route?.project_id === p.project_id)
      backend.preferences.set(preferences.locale, null);
    backend.db.prepare('INSERT INTO project_removals VALUES(?,?) ON CONFLICT(project_id) DO NOTHING')
      .run(p.project_id, new Date().toISOString());
    backend.conversations.releaseChangeCache(p.project_id);
    backend.teamConversations.releaseChangeCache(p.project_id);
    return { removed: true, project_id: p.project_id };
  }
  if (method === 'projects.update_settings') {
    let parsed: HostConfig;
    try {
      if (backend.isProjectRemoved(p.project_id))
        fail('NOT_FOUND', 'Project was removed from the project list. Open its folder to restore it.');
      const current = backend.config(p.project_id);
      const nextConfig: HostConfig = { ...current };
      if (p.sandbox_mode !== undefined) {
        if (p.sandbox_mode === null) delete nextConfig.sandbox_mode;
        else nextConfig.sandbox_mode = p.sandbox_mode;
      }
      if (p.allow_project_env_files !== undefined) {
        nextConfig.allow_project_env_files = p.allow_project_env_files;
      }
      parsed = hostConfigSchema.parse(nextConfig);
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    const openHost = backend.hosts.get(p.project_id);
    if (openHost) {
      backend.save(openHost, parsed);
    } else {
      backend.db
        .prepare('UPDATE projects SET config_json=? WHERE id=?')
        .run(JSON.stringify(parsed), p.project_id);
    }
    return backend.project(p.project_id);
  }
  const host =
      method === 'projects.open' ? await backend.open(p.project_id) : backend.requireOpen(p.project_id),
    control = new LocalControl(host, (id) =>
      backend.services.managers.get(p.project_id)?.running.get(id)?.output(),
    );
  switch (method) {
    case 'browsers.create': {
      const service = backend.services.get(host, p.service_id);
      if (service.operation?.status !== 'running')
        fail('BUSY', 'Start the registered development service first.');
      return backend.browsers.create(host, { ...p, url: service.url });
    }
    case 'browsers.list':
      return backend.browsers.list(host, {
        include_closed: p.include_closed,
        limit: p.limit,
        before: p.before,
      });
    case 'browsers.snapshot':
      const { project_id, browser_id, ...snapshotOptions } = p;
      return backend.browsers.snapshot(host, p.browser_id, snapshotOptions);
    case 'browsers.navigate':
    case 'browsers.action': {
      const { project_id, ...args } = p;
      return host.invokeLocalOwner({
        protocol_version: '0.1',
        tool: method === 'browsers.navigate' ? 'browser_navigate' : 'browser_action',
        arguments: args,
      });
    }
    case 'browsers.screenshot':
      return backend.browsers.screenshot(host, p.browser_id);
    case 'browsers.events':
      return backend.browsers.events(host, p.browser_id, p.after);
    case 'browsers.close': {
      const result = await backend.browsers.close(host, p.browser_id);
      await backend.terminalPreviews.closeBrowser(p.project_id, p.browser_id);
      return result;
    }
    case 'services.register':
      return backend.services.register(host, p);
    case 'services.list':
      return backend.services.list(host);
    case 'services.start':
      return backend.services.start(host, p.service_id, p.idempotency_key);
    case 'services.stop':
      return backend.services.stop(host, p.service_id);
    case 'services.health':
      return backend.services.health(host, p.service_id);
    case 'workspaces.list':
      return backend.workspaces.list(p.project_id);
    case 'workspaces.create': {
      const created = await backend.workspaces.create(host, p);
      backend.checkoutStatusCache.markStale(p.project_id);
      return created;
    }
    case 'workspaces.authorize_repo':
      return backend.workspaces.authorizeRepo(host, p.scope);
    case 'workspaces.adopt': {
      const adopted = await backend.workspaces.adoptExternal(host, p);
      backend.checkoutStatusCache.markStale(p.project_id);
      return adopted;
    }
    case 'workspaces.rebind': {
      const rebound = await backend.workspaces.rebind(host, p.workspace_id);
      backend.checkoutStatusCache.markStale(p.project_id, p.workspace_id);
      return rebound;
    }
    case 'workspaces.remove': {
      backend.sessions.releaseSettledCheckoutLeases();
      for (const live of backend.sessions.live.values()) {
        const grant = live.host?.config?.grants?.find((g) => g.id === live.grant_id);
        if (
          live.host?.config?.workspace?.id === p.project_id &&
          grant?.checkout?.id === p.workspace_id
        ) {
          const err = new CrossnodeError(
            'BUSY',
            'A session is currently running in this worktree. Stop it before removing the worktree.',
          );
          markRequestRejected(err);
          throw err;
        }
      }
      const lease = backend.checkoutLeases.activeForCheckout(p.project_id, p.workspace_id);
      if (lease) {
        const err = new CrossnodeError(
          'BUSY',
          'This worktree still has an active write lease. Finish or reconcile it before removing.',
        );
        markRequestRejected(err);
        throw err;
      }
      let wsCodeRoot: string | undefined;
      try {
        wsCodeRoot = backend.workspaces.get(host, p.workspace_id).code_root;
      } catch {
        /* workspaces.remove validates workspace existence */
      }
      const removed = await backend.workspaces.remove(host, p.workspace_id, {
        force: p.force,
        delete_branch: p.delete_branch,
      });
      if (wsCodeRoot) invalidateProjectIndex(wsCodeRoot);
      backend.checkoutStatusCache.markStale(p.project_id);
      return removed;
    }
    case 'workspaces.commit': {
      backend.sessions.releaseSettledCheckoutLeases();
      for (const live of backend.sessions.live.values()) {
        const grant = live.host?.config?.grants?.find((g) => g.id === live.grant_id);
        if (
          live.host?.config?.workspace?.id === p.project_id &&
          grant?.checkout?.id === p.workspace_id
        ) {
          const err = new CrossnodeError(
            'BUSY',
            'A session is currently running in this worktree. Wait for it to finish before committing.',
          );
          markRequestRejected(err);
          throw err;
        }
      }
      const lease = backend.checkoutLeases.activeForCheckout(p.project_id, p.workspace_id);
      if (lease) {
        const err = new CrossnodeError(
          'BUSY',
          'This worktree has an active write lease. Finish or reconcile it before committing.',
        );
        markRequestRejected(err);
        throw err;
      }
      const committed = await backend.workspaces.commit(host, p.workspace_id, {
        message: p.message,
        idempotency_key: p.idempotency_key,
      });
      backend.checkoutStatusCache.markStale(p.project_id, p.workspace_id);
      return committed;
    }
    case 'workspaces.merge': {
      backend.sessions.releaseSettledCheckoutLeases();
      for (const live of backend.sessions.live.values()) {
        const grant = live.host?.config?.grants?.find((g) => g.id === live.grant_id);
        const liveCheckout = grant?.checkout?.id ?? PRIMARY_CHECKOUT_ID;
        if (
          live.host?.config?.workspace?.id === p.project_id &&
          (liveCheckout === p.workspace_id || liveCheckout === PRIMARY_CHECKOUT_ID)
        ) {
          const err = new CrossnodeError(
            'BUSY',
            'A session is currently running in the primary directory or this worktree. Wait for it to finish before merging.',
          );
          markRequestRejected(err);
          throw err;
        }
      }
      if (
        backend.checkoutLeases.activeForCheckout(p.project_id, p.workspace_id) ||
        backend.checkoutLeases.activeForCheckout(p.project_id, PRIMARY_CHECKOUT_ID)
      ) {
        const err = new CrossnodeError(
          'BUSY',
          'An active write lease is held on the primary directory or this worktree. Finish or reconcile it before merging.',
        );
        markRequestRejected(err);
        throw err;
      }
      const merged = await backend.workspaces.merge(host, p.workspace_id, {
        mode: p.mode,
        commit_message: p.commit_message,
        delete_after: p.delete_after,
        idempotency_key: p.idempotency_key,
      });
      backend.checkoutStatusCache.markStale(p.project_id);
      return merged;
    }
    case 'workspaces.policy.get':
      return backend.workspaces.policyGet(p.project_id);
    case 'workspaces.policy.set':
      return backend.workspaces.policySet(host, p);
    case 'workspaces.leases.list':
      return backend.checkoutLeases.list(p.project_id);
    case 'workspaces.leases.reconcile': {
      const result = backend.checkoutLeases.forceReleaseByOwnerReconcile(
        p.project_id,
        p.checkout_id,
        p.note,
      );
      backend.sessions.scheduler.wake();
      return result;
    }
    case 'workspaces.changes':
      return backend.workspaces.changes(host, p.workspace_id);
    case 'workspaces.compare':
      return backend.workspaces.compare(host, p.workspace_id, p.paths);
    case 'workspaces.integrate': {
      const integrated = await backend.workspaces.integrate(
        host,
        p.workspace_id,
        p.paths,
        p.inspection_hash,
        p.idempotency_key,
        { overwrite_conflicts: p.overwrite_conflicts },
      );
      backend.checkoutStatusCache.markStale(p.project_id);
      return integrated;
    }
    case 'tasks.create':
      return backend.tasks.create(p);
    case 'tasks.list':
      return backend.tasks.list(p.project_id);
    case 'tasks.handoff': {
      const { project_id, ...request } = p;
      return backend.tasks.submit(request, host);
    }
    case 'artifacts.register':
      return backend.artifacts.register(host, p.path, p.checkout_id);
    case 'artifacts.import_image':
      return backend.artifacts.importImage(host, p.label, p.image_base64);
    case 'artifacts.import_file':
      return backend.artifacts.importFile(host, p.name, p.mime_type, p.data_base64);
    case 'artifacts.list':
      return backend.artifacts.list(p.project_id);
    case 'artifacts.read':
      return backend.artifacts.read(host, p.artifact_id, p.offset, p.limit, p.encoding);
    case 'projects.open':
    case 'projects.inspect':
      return control.snapshot();
    case 'projects.rules': {
      const parts = p.path ? relativePath(p.path).split('/') : [];
      const directories = [''];
      for (let i = 0; i < parts.length - 1; i++)
        directories.push(parts.slice(0, i + 1).join('/'));
      const rules = [];
      let size = 0;
      for (const directory of directories)
        for (const name of ['AGENTS.md', 'CLAUDE.md']) {
          const filename = directory ? directory + '/' + name : name;
          try {
            const file = await host.files.read(filename);
            size += file.bytes;
            if (size > 262144) fail('OUTPUT_LIMIT', 'Project rules exceed 256 KiB.');
            rules.push({ ...file, provenance: 'workspace_file', grants_authority: false });
          } catch (error) {
            if ((error as { code?: string }).code !== 'NOT_FOUND') throw error;
          }
        }
      return { rules, ordering: 'root_to_nearest', authority: 'project_content_only' };
    }
    case 'commands.list':
      return host.config.command_profiles;
    case 'commands.register': {
      if (host.config.command_profiles.some((x) => x.id === p.profile.id))
        fail(
          'VERSION_CONFLICT',
          'Profiles are immutable. Register a new ID for a changed command.',
        );
      if (
        !path.isAbsolute(p.profile.executable) ||
        !(await fs.stat(p.profile.executable)).isFile()
      )
        fail('INVALID_CONFIG', 'Executable must be an existing absolute file.');
      const config = hostConfigSchema.parse({
        ...host.config,
        command_profiles: [...host.config.command_profiles, p.profile],
      });
      backend.save(host, config);
      return p.profile;
    }
    case 'grants.list':
      return control.snapshot().grants;
    case 'grants.get':
      return control.grantDiagnostic(p.grant_id);
    case 'grants.issue': {
      if (
        p.command_profiles.some(
          (id: string) => !host.config.command_profiles.some((profile) => profile.id === id),
        )
      )
        fail('INVALID_REQUEST', 'Unknown command profile.');
      if (
        p.browser_ids.some(
          (id: string) => !backend.browsers.list(host).some((browser) => browser.id === id),
        )
      )
        fail('SCOPE_DENIED', 'Browser scope must reference a current project-owned browser.');
      for (const artifactId of p.artifact_ids) backend.artifacts.get(artifactId, p.project_id);
      const requestedCheckoutId = p.checkout_id as string | undefined;
      const requestedLeaseEpoch = p.lease_epoch as number | undefined;
      let grantCheckout:
        | { id: string; generation: number; root_identity: string; lease_epoch?: number }
        | undefined;
      if (
        (requestedCheckoutId && requestedCheckoutId !== PRIMARY_CHECKOUT_ID) ||
        requestedLeaseEpoch !== undefined
      ) {
        const targetCheckoutId = requestedCheckoutId ?? PRIMARY_CHECKOUT_ID;
        if (targetCheckoutId === PRIMARY_CHECKOUT_ID) await host.checkouts.ensurePrimary();
        const checkoutRecord = host.checkouts.get(targetCheckoutId);
        if (checkoutRecord.status !== 'ready' && checkoutRecord.status !== 'ready_degraded') {
          fail(
            'CHECKOUT_UNAVAILABLE',
            `Checkout ${targetCheckoutId} is currently ${checkoutRecord.status}.`,
          );
        }
        grantCheckout = {
          id: checkoutRecord.checkout_id,
          generation: checkoutRecord.generation,
          root_identity: checkoutRecord.root_fs_id,
          ...(requestedLeaseEpoch !== undefined ? { lease_epoch: requestedLeaseEpoch } : {}),
        };
      }
      const grantId = 'grant_' + randomBytes(12).toString('hex'),
        token = randomBytes(32).toString('base64url');
      const grant = {
        id: grantId,
        token_hash: tokenHash(token),
        session_id: p.session_id,
        workspace_id: p.project_id,
        ...(grantCheckout ? { checkout: grantCheckout } : {}),
        permission_mode: p.permission_mode,
        native_permissions: p.native_permissions,
        modes: p.modes,
        command_profiles: p.command_profiles,
        browser_ids: p.browser_ids,
        visual_origins: p.visual_origins,
        artifact_ids: p.artifact_ids,
        approval_tools: p.approval_tools,
        ...(p.workspace_jailed !== undefined ? { workspace_jailed: p.workspace_jailed } : {}),
        ...(p.swarm !== undefined ? { swarm: p.swarm } : {}),
        expires_at: new Date(Date.now() + p.ttl_seconds * 1000).toISOString(),
      };
      const secrets = path.join(host.config.state_dir, 'capabilities');
      const tokenFile = path.join(secrets, grantId + '.token');
      const bridgeFile = path.join(secrets, grantId + '.bridge.json');
      try {
        await fs.mkdir(secrets, { recursive: true, mode: 0o700 });
        await fs.writeFile(tokenFile, token + '\n', { mode: 0o600, flag: 'wx' });
        const address = host.server?.address();
        if (!address || typeof address === 'string')
          fail('STATE_UNKNOWN', 'Project Host is not listening.');
        await fs.writeFile(
          bridgeFile,
          JSON.stringify({ endpoint: 'http://127.0.0.1:' + address.port, token_file: tokenFile }),
          { mode: 0o600, flag: 'wx' },
        );
        backend.save(
          host,
          hostConfigSchema.parse({ ...host.config, grants: [...host.config.grants, grant] }),
        );
        host.store.event('local-owner', null, 'grant.issued', {
          grant_id: grantId,
          session_id: p.session_id,
          checkout_id: grantCheckout?.id ?? PRIMARY_CHECKOUT_ID,
          modes: p.modes,
          expires_at: grant.expires_at,
        });
        return {
          id: grantId,
          session_id: p.session_id,
          checkout_id: grantCheckout?.id ?? PRIMARY_CHECKOUT_ID,
          expires_at: grant.expires_at,
          bridge_config_file: bridgeFile,
          approval_tools: grant.approval_tools,
        };
      } catch (error) {
        // Issuance can fail after private files or the catalogue were saved.
        // Revoke only this new grant and clean only its exact known files.
        if (host.config.grants.some((saved) => saved.id === grantId)) host.store.revoke(grantId);
        await Promise.all([tokenFile, bridgeFile].map((file) => fs.unlink(file).catch(() => {})));
        throw error;
      }
    }
    case 'grants.revoke': {
      const result = await control.revoke(p.grant_id);
      const grant = host.config.grants.find((entry) => entry.id === p.grant_id);
      if (grant) {
        // Explicit authority revocation supersedes an in-flight soft stop.
        // Its cancelled flag otherwise suppresses the periodic grant monitor.
        if (backend.sessions.live.has(grant.session_id)) await backend.sessions.cancel(grant.session_id);
        else await backend.extensions.closeSession(grant.session_id, true);
      }
      return result;
    }
    case 'questions.list': {
      const scopedGrants = p.conversation_id
        ? backend.db.prepare(`SELECT COALESCE(t.grant_id,s.grant_id) grant_id FROM conversation_turns t
            LEFT JOIN agent_sessions s ON s.id=t.id WHERE t.conversation_id=?`).all(p.conversation_id)
        : p.team_id ? backend.db.prepare('SELECT grant_id FROM team_jobs WHERE team_id=?').all(p.team_id) : undefined;
      return host.store.userInputs(p.include_resolved, scopedGrants?.filter(row => row.grant_id).map(row => String(row.grant_id)))
        .map(entry => backend.userInputRecord(host, p.project_id, entry.operation, entry.request))
        .filter(entry => (!p.conversation_id || entry.conversation_id === p.conversation_id) && (!p.team_id || entry.team_id === p.team_id));
    }
    case 'questions.answer': {
      try {
        const operation = host.store.localGet(p.question_id);
        backend.assertConversationGrant(p.project_id, operation.grant_id);
      } catch (error) { markRequestRejected(error); throw error; }
      return backend.userInputRecord(host, p.project_id, host.answerUserInput(p.question_id, p.answers));
    }
    case 'questions.respond': {
      try {
        const operation = host.store.localGet(p.question_id);
        backend.assertConversationGrant(p.project_id,operation.grant_id);
      } catch(error) { markRequestRejected(error); throw error; }
      return backend.userInputRecord(host,p.project_id,await host.respondElicitation(p.question_id,p.response));
    }
    case 'questions.cancel':
      return backend.userInputRecord(host, p.project_id, host.cancelUserInput(p.question_id));
    case 'subagents.list':
      return backend.subagents.list(p);
    case 'subagents.get':
      return backend.subagents.get(p);
    case 'subagents.stop': {
      const stopId = requestId
        ? 'stop-' + createHash('sha256').update(requestId).digest('hex').slice(0, 32)
        : 'stop-' + randomBytes(16).toString('hex');
      return backend.subagents.stop(p, stopId);
    }
    case 'approvals.list':
      return control.approvals().map((entry) => {
        const approval = {
          ...entry,
          session_id:
            entry.session_id ??
            (backend.db
              .prepare('SELECT id FROM agent_sessions WHERE project_id=? AND grant_id=?')
              .get(p.project_id, entry.grant_id)?.id as string | undefined) ??
            null,
        };
        return {
          ...approval,
          conversation_id: approval.session_id
            ? ((backend.db
                .prepare('SELECT conversation_id FROM conversation_turns WHERE id=?')
                .get(approval.session_id)?.conversation_id as string | undefined) ?? null)
            : null,
          ...backend.approvalTeamContext(approval.session_id, p.project_id),
          execution_node_id:
            approval.tool === 'agent_native_approval'
              ? String(
                  backend.db
                    .prepare('SELECT node_id FROM agent_sessions WHERE id=?')
                    .get(approval.session_id ?? '')?.node_id ?? 'unknown',
                )
              : approval.execution_node_id,
          agent_node_id: approval.session_id
            ? (backend.db
                .prepare('SELECT node_id FROM agent_sessions WHERE id=?')
                .get(approval.session_id)?.node_id ?? null)
            : null,
        };
      }).filter((entry) => !p.conversation_id || entry.conversation_id === p.conversation_id);
    case 'approvals.get': {
      const entry = control.approval(p.operation_id, p.reveal_content);
      const approval = {
        ...entry,
        session_id:
          entry.session_id ??
          (backend.db
            .prepare('SELECT id FROM agent_sessions WHERE project_id=? AND grant_id=?')
            .get(p.project_id, entry.grant_id)?.id as string | undefined) ??
          null,
      };
      return {
        ...approval,
        conversation_id: approval.session_id
          ? ((backend.db
              .prepare('SELECT conversation_id FROM conversation_turns WHERE id=?')
              .get(approval.session_id)?.conversation_id as string | undefined) ?? null)
          : null,
        ...backend.approvalTeamContext(approval.session_id, p.project_id),
        execution_node_id:
          approval.tool === 'agent_native_approval'
            ? String(
                backend.db
                  .prepare('SELECT node_id FROM agent_sessions WHERE id=?')
                  .get(approval.session_id ?? '')?.node_id ?? 'unknown',
              )
            : approval.execution_node_id,
      };
    }
    case 'approvals.browser_upload_grants.list':
      return { grants: host.listBrowserUploadSessionGrants(p.conversation_id) };
    case 'approvals.browser_upload_grants.clear':
      return host.clearBrowserUploadSessionGrants(p.conversation_id, p.origin);
    case 'approvals.decide': {
      if (p.approved) backend.assertConversationGrant(p.project_id, host.store.localGet(p.operation_id).grant_id);
      const result = await host.decideApproval(p.operation_id, p.approved, p.note, { upload_grant_scope: p.upload_grant_scope });
      void backend.conversations.reconcileApprovals().catch(() => {});
      return result;
    }
    case 'approvals.revalidate': {
      const operation = host.store.localGet(p.operation_id);
      backend.assertConversationGrant(p.project_id, operation.grant_id);
      const session = backend.db
        .prepare('SELECT id FROM agent_sessions WHERE project_id=? AND grant_id=?')
        .get(p.project_id, operation.grant_id);
      await host.revalidateApproval(
        p.operation_id,
        p.expected_request_hash,
        session ? String(session.id) : undefined,
      );
      const approval = control.approval(p.operation_id, true);
      return { ...approval, ...backend.approvalTeamContext(approval.session_id, p.project_id) };
    }
    case 'tools.invoke':
      return control.invoke(p.request);
    case 'operations.list':
      return host.store.localList(p.limit).map((op) => control.summary(op));
    case 'operations.get':
      return {
        ...host.store.localGet(p.operation_id),
        reconciliation: host.store.reconciliation(p.operation_id),
      };
    case 'operations.lookup': {
      const operation = host.store.lookup(p.grant_id, p.idempotency_key);
      if (operation && p.request_hash && operation.request_hash !== p.request_hash)
        fail('IDEMPOTENCY_CONFLICT', 'Original request hash differs.');
      return {
        found: operation !== null,
        operation,
        automatic_replay: false,
        reconciliation: operation ? host.store.reconciliation(operation.id) : null,
      };
    }
    case 'operations.page': {
      let grants: string[] | undefined = p.grant_id ? [p.grant_id] : undefined;
      if (p.session_id) {
        const sessionGrants = host.config.grants
          .filter((g) => g.session_id === p.session_id)
          .map((g) => g.id);
        if (p.session_id === 'local-workbench') sessionGrants.push('local-owner');
        const session = backend.db
          .prepare('SELECT project_id,grant_id FROM agent_sessions WHERE id=?')
          .get(p.session_id);
        if (session && session.project_id !== p.project_id)
          fail('SCOPE_DENIED', 'Session belongs to another project.');
        if (session) sessionGrants.push(String(session.grant_id));
        grants = [...new Set(sessionGrants)].filter((g) => !p.grant_id || g === p.grant_id);
      }
      const page = host.store.page(p.before, p.limit, grants);
      return { ...page, operations: page.operations.map((op) => control.summary(op)) };
    }
    case 'operations.inspect':
      return control.inspect(p.operation_id);
    case 'operations.reconcile': {
      const { project_id, ...request } = p;
      return control.reconcile(request);
    }
    case 'events.list':
      return { events: host.store.localEvents(p.after, p.limit) };
    case 'git.status': {
      const targetFiles = p.workspace_id
        ? await (async () => {
            const ws = backend.workspaces.get(host, p.workspace_id);
            if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
              fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
            return Files.open(ws.code_root);
          })()
        : host.files;
      return {
        ...(await gitStatus(targetFiles, undefined, { includeStats: p.include_stats })),
        checkout_id: p.workspace_id ?? PRIMARY_CHECKOUT_ID,
        execution_node: host.config.node_id,
      };
    }
    case 'git.diff': {
      const targetFiles = p.workspace_id
        ? await (async () => {
            const ws = backend.workspaces.get(host, p.workspace_id);
            if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
              fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
            return Files.open(ws.code_root);
          })()
        : host.files;
      return {
        ...(await gitDiff(targetFiles, p.path, p.staged)),
        checkout_id: p.workspace_id ?? PRIMARY_CHECKOUT_ID,
        execution_node: host.config.node_id,
      };
    }
    case 'git.summary': {
      const checkoutId = p.workspace_id ?? PRIMARY_CHECKOUT_ID;
      if (p.refresh === false) {
        const cached = backend.checkoutStatusCache.get(p.project_id, checkoutId);
        if (cached && !cached.stale) {
          return {
            state: cached.state,
            is_git_repo: cached.is_git_repo,
            repository_root_outside_workspace: cached.repository_root_outside_workspace,
            subproject_prefix: cached.subproject_prefix,
            repo_root: null,
            git_dir: null,
            git_common_dir: null,
            in_progress_operation: null,
            branch: {
              head: cached.head_ref,
              oid: cached.head_oid,
              detached: cached.detached,
              unborn: cached.unborn,
              upstream: cached.upstream,
              ahead: cached.ahead,
              behind: cached.behind,
            },
            counts: cached.counts,
            dirty: cached.dirty,
            truncated: false,
            omitted_paths: 0,
            has_custom_filters: cached.has_custom_filters,
            unavailable_reason: cached.unavailable_reason,
            observed_at: cached.observed_at,
            checkout_id: checkoutId,
            stale: false,
            cached: true,
            execution_node: host.config.node_id,
            read_only: true as const,
          };
        }
      }
      const targetFiles = p.workspace_id
        ? await (async () => {
            const ws = backend.workspaces.get(host, p.workspace_id);
            if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
              fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
            return Files.open(ws.code_root);
          })()
        : host.files;
      const summary = await gitSummary(targetFiles);
      backend.checkoutStatusCache.record(p.project_id, checkoutId, summary);
      return {
        ...summary,
        checkout_id: checkoutId,
        stale: false,
        cached: false,
        execution_node: host.config.node_id,
      };
    }
    case 'git.worktrees': {
      const discovery = await gitDiscoverWorktrees(host.files);
      const managed = backend.workspaces.list(p.project_id);
      const normalize = (target: string) =>
        process.platform === 'win32' ? path.resolve(target).toLowerCase() : path.resolve(target);
      const managedByPath = new Map(managed.map((w) => [normalize(w.root), w]));
      return {
        ...discovery,
        worktrees: discovery.worktrees.map((wt) => {
          const record = managedByPath.get(normalize(wt.path));
          return {
            ...wt,
            ownership: wt.is_primary
              ? ('primary' as const)
              : record
                ? ('managed' as const)
                : ('external' as const),
            managed_workspace_id: record?.id ?? null,
            managed_status: record?.status ?? null,
          };
        }),
        execution_node: host.config.node_id,
      };
    }
    case 'git.branches': {
      const targetFiles = p.workspace_id
        ? await (async () => {
            const ws = backend.workspaces.get(host, p.workspace_id);
            if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
              fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
            return Files.open(ws.code_root);
          })()
        : host.files;
      return {
        ...(await gitBranches(targetFiles, { limit: p.limit, cursor: p.cursor })),
        checkout_id: p.workspace_id ?? PRIMARY_CHECKOUT_ID,
        execution_node: host.config.node_id,
      };
    }
    case 'git.log': {
      const targetFiles = p.workspace_id
        ? await (async () => {
            const ws = backend.workspaces.get(host, p.workspace_id);
            if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
              fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
            return Files.open(ws.code_root);
          })()
        : host.files;
      return {
        ...(await gitLog(targetFiles, { ref: p.ref, limit: p.limit, cursor: p.cursor })),
        checkout_id: p.workspace_id ?? PRIMARY_CHECKOUT_ID,
        execution_node: host.config.node_id,
      };
    }
    case 'git.commit': {
      const checkoutId = p.workspace_id ?? PRIMARY_CHECKOUT_ID;
      backend.sessions.releaseSettledCheckoutLeases();
      for (const live of backend.sessions.live.values()) {
        const grant = live.host?.config?.grants?.find((g) => g.id === live.grant_id);
        const liveCheckout = grant?.checkout?.id ?? PRIMARY_CHECKOUT_ID;
        if (live.host?.config?.workspace?.id === p.project_id && liveCheckout === checkoutId) {
          const err = new CrossnodeError(
            'BUSY',
            'A session is currently running in this checkout. Wait for it to finish before committing.',
          );
          markRequestRejected(err);
          throw err;
        }
      }
      const lease = backend.checkoutLeases.activeForCheckout(p.project_id, checkoutId);
      if (lease) {
        const err = new CrossnodeError(
          'BUSY',
          'This checkout has an active write lease. Finish or reconcile it before committing.',
        );
        markRequestRejected(err);
        throw err;
      }
      const committed = await backend.workspaces.commitPaths(host, checkoutId, {
        message: p.message,
        paths: p.paths,
        idempotency_key: p.idempotency_key,
        conversation_id: p.conversation_id,
      });
      backend.checkoutStatusCache.markStale(p.project_id, checkoutId);
      invalidateGitReadCaches();
      host.store.event('local-owner', null, 'git.committed', {
        ...committed,
        conversation_id: p.conversation_id ?? null,
      });
      return committed;
    }
    case 'files.preview': {
      const targetFiles = p.workspace_id
        ? await (async () => {
            const ws = backend.workspaces.get(host, p.workspace_id);
            if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
              fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
            return Files.open(ws.code_root);
          })()
        : host.files;
      return { ...(await previewProjectFile(targetFiles, p.path)), root: targetFiles.root, execution_node: host.config.node_id };
    }
    case 'files.write': {
      const MAX_EDITOR_BYTES = 2 * 1024 * 1024;
      const byteLength = Buffer.byteLength(p.content, 'utf8');
      if (byteLength > MAX_EDITOR_BYTES) {
        fail('OUTPUT_LIMIT', 'Document exceeds the 2 MiB text editor limit.');
      }
      if (p.content.includes('\0')) {
        fail('PATH_UNSUPPORTED', 'Binary content cannot be saved through the text editor.');
      }
      const checkoutId = p.workspace_id ?? PRIMARY_CHECKOUT_ID;
      backend.sessions.releaseSettledCheckoutLeases();
      const lease = backend.checkoutLeases.activeForCheckout(p.project_id, checkoutId);
      if (lease) {
        const err = new CrossnodeError(
          'BUSY',
          'This checkout has an active write lease. Wait for the running agent turn to finish before saving.',
        );
        markRequestRejected(err);
        throw err;
      }
      const targetFiles = p.workspace_id
        ? await (async () => {
            const ws = backend.workspaces.get(host, p.workspace_id);
            if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
              fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
            return Files.open(ws.code_root);
          })()
        : host.files;
      const rel = projectRelativePath(targetFiles.root, p.path);
      const envelope = (await host.invokeLocalOwner(
        {
          protocol_version: '0.1',
          tool: 'changes_apply',
          arguments: {
            files: [
              {
                path: rel,
                expected_hash: p.expected_sha256,
                content: p.content,
              },
            ],
            idempotency_key: p.idempotency_key,
            response_detail: 'full',
          },
        },
        p.workspace_id ? { checkout_id: p.workspace_id } : undefined,
      )) as {
        data?: {
          id?: string;
          status?: string;
          checkout_id?: string;
          result?: {
            error?: { code?: string; message?: string };
            files?: Array<{
              path: string;
              before_hash: string | null;
              after_hash: string | null;
              diff?: string;
              additions?: number;
              deletions?: number;
            }>;
          };
        };
      };
      if (envelope.data?.status !== 'succeeded') {
        const err = envelope.data?.result?.error;
        fail(
          err?.code || 'INVALID_STATE',
          err?.message || 'Unable to write file.',
        );
      }
      invalidateProjectIndex(targetFiles.root);
      backend.checkoutStatusCache.markStale(p.project_id, checkoutId);
      invalidateGitReadCaches();
      const opId = envelope.data?.id ?? '';
      const fileEntry = envelope.data?.result?.files?.[0];
      return {
        operation_id: opId,
        path: fileEntry?.path ?? rel,
        before_sha256: fileEntry?.before_hash ?? p.expected_sha256,
        sha256: fileEntry?.after_hash ?? hash(Buffer.from(p.content, 'utf8')),
        bytes: byteLength,
        additions: fileEntry?.additions ?? 0,
        deletions: fileEntry?.deletions ?? 0,
        diff: fileEntry?.diff ?? '',
        checkout_id: envelope.data?.checkout_id ?? checkoutId,
        execution_node: host.config.node_id,
      };
    }
    case 'files.list': {
      const targetFiles = p.workspace_id
        ? await (async () => {
            const ws = backend.workspaces.get(host, p.workspace_id);
            if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
              fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
            return Files.open(ws.code_root);
          })()
        : host.files;
      return { ...(await listProjectDirectory(targetFiles, p.path)), execution_node: host.config.node_id };
    }
    case 'files.locate': {
      const targetFiles = p.workspace_id
        ? await (async () => {
            const ws = backend.workspaces.get(host, p.workspace_id);
            if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
              fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
            return Files.open(ws.code_root);
          })()
        : host.files;
      return locateProjectFile(targetFiles, p.name);
    }
    case 'files.locate_batch': {
      const targetFiles = p.workspace_id
        ? await (async () => {
            const ws = backend.workspaces.get(host, p.workspace_id);
            if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
              fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
            return Files.open(ws.code_root);
          })()
        : host.files;
      return locateProjectFiles(targetFiles, p.names, { limit: p.limit });
    }
    case 'files.external_capabilities':
      return externalCapabilities();
    case 'files.open_external': {
      const targetFiles = p.workspace_id
        ? await (async () => {
            const ws = backend.workspaces.get(host, p.workspace_id);
            if (ws.status !== 'ready' && ws.status !== 'ready_degraded')
              fail('STATE_UNKNOWN', 'Workspace creation did not finish.');
            return Files.open(ws.code_root);
          })()
        : host.files;
      return openProjectFileExternally(targetFiles, p.path, p.action, p.line);
    }
  }
  fail('NOT_FOUND', 'Unsupported procedure.');
}
