import type { Backend } from './backend.ts';
import type { procedures } from './contracts.ts';
import { listBackgroundTasks, stopBackgroundTask } from './background-tasks.ts';
import { agentControlCapabilities, resolveProfileDefaultPermission } from '../../agent-host/src/native-controls.ts';
import * as fs from 'node:fs/promises';
import { tokenHash, hash, canonical } from '../../p0-host/src/hash.ts';
import {
  hostConfigSchema,
  fail,
  publicError,
  CrossnodeError,
  browserSnapshotOptionsSchema,
} from '../../contracts/src/index.ts';
import { Nodes, nodeSchema, nodeRuntimeHash } from './nodes.ts';
import { exportNodeShare, previewNodeShare, importNodeShare } from './node-share.ts';
import { readAgentModels, closeAgentModelCatalogs, observeAgentModelCatalogs,
  seedAgentModelCatalog, modelCatalogKey, catalogLookupProfile, openAgentLogin } from './agent-models.ts';
import { loadAgent } from './agent-loading.ts';
import { selectLocalFile } from './file-picker.ts';
import { listLocalFonts } from './local-fonts.ts';
import { AgentAccounts, readAgentAccount, agentAccountScope } from './agent-account.ts';
import type { Conversation, SwarmMainChatDelivery } from './conversations.ts';
import type { SwarmSendDelivery } from '../../swarm/src/index.ts';
import {
  previewAgentProfile,
  probeAgentProfile,
  prospectiveDirectory,
  diagnoseAgentProfile,
} from './agent-runtime.ts';
import type { AgentProfile, AgentProfileRecord } from '../../agent-host/src/profile.ts';
import {
  defaultServiceDirectory,
  serviceCall,
  serviceDirectory,
} from '../../connection-service/src/control.ts';
import type { ServiceMethod } from '../../connection-service/src/control.ts';
import { startService } from '../../connection-service/src/lifecycle.ts';
import { eventState } from '../../p0-host/src/event-cursor.ts';
import {
  markRequestRejected,
  requestErrorOutcome,
  recordRequestOutcome,
} from '../../contracts/src/request-outcome.ts';
import { resolveSwarmMainChatDelivery } from '../../contracts/src/swarm-delivery.ts';

type SwarmSyncedRuntimeOptions = {
  model?: string | null;
  model_provider?: string | null;
  reasoning_effort?: string | null;
};

/** Toolbar changes the Swarm coordinator must follow, including a DSH route-only switch. */
export function swarmRuntimeOptionsChanged(
  previous: SwarmSyncedRuntimeOptions,
  updated: SwarmSyncedRuntimeOptions,
): boolean {
  return (
    (updated.model ?? null) !== (previous.model ?? null) ||
    (updated.model_provider ?? null) !== (previous.model_provider ?? null) ||
    (updated.reasoning_effort ?? null) !== (previous.reasoning_effort ?? null)
  );
}

async function publishConversationSend(backend: Backend, p: any, assertCurrent?: () => void) {
  // Option A: Route normal main-chat follow-ups into an open (active / needs_attention)
  // Swarm bound to this host conversation so the user stays in one continuous chat.
  const openSwarm = backend.swarmService.findOpenSwarmForConversation(p.conversation_id);
  const hasAttachments = Array.isArray(p.attachments) && p.attachments.length > 0;
  const hasText = typeof p.text === 'string' && p.text.trim().length > 0;
  const canRouteToOpenSwarm =
    openSwarm !== null &&
    (hasText || hasAttachments) &&
    !p.new_context &&
    !p.work_location &&
    !p.native_goal &&
    !p.native_goal_id &&
    !p.native_goal_action &&
    !(p as Record<string, unknown>).control &&
    !(p as Record<string, unknown>).fork_from &&
    !(p as Record<string, unknown>).agent_profile_id;
  if (canRouteToOpenSwarm) {
    const convRow = backend.db
      .prepare('SELECT id, deleted_at, archived_at FROM conversations WHERE id=?')
      .get(p.conversation_id) as
      | { id?: unknown; deleted_at?: unknown; archived_at?: unknown }
      | undefined;
    if (!convRow) fail('NOT_FOUND', 'Conversation not found.');
    if (convRow.deleted_at) fail('CONVERSATION_DELETED', '此会话已删除。');
    if (convRow.archived_at) fail('CONVERSATION_ARCHIVED', '此会话已归档，请取消归档后继续。');
    const swarmIdempotencyKey = 'main_send_' + p.idempotency_key;
    const revision = backend.conversations.get(p.conversation_id).revision;
    if (revision !== undefined && revision !== p.expected_revision &&
        !backend.swarmStore.lookupIntent(openSwarm.id,'__owner__',swarmIdempotencyKey))
      fail('VERSION_CONFLICT','Conversation settings changed. Reload before sending.');
    const swarmResult = await backend.swarmService.ownerInvoke('swarm.send', {
      swarm_id: openSwarm.id,
      text: typeof p.text === 'string' ? p.text : '',
      attachments: hasAttachments ? p.attachments : [],
      from_main_chat: true,
      preferred_session_id: p.id,
      await_dispatch: true,
      idempotency_key: swarmIdempotencyKey,
    });
    const hasTurnRow = (candidateTurnId: string) =>
      Boolean(
        backend.db
          .prepare('SELECT 1 FROM conversation_turns WHERE id=? AND conversation_id=?')
          .get(candidateTurnId, p.conversation_id),
      );
    const hasPreferredTurn = hasTurnRow(p.id);
    const swarmDelivery = resolveSwarmMainChatDelivery({
      swarmId: openSwarm.id,
      idempotencyKey: swarmIdempotencyKey,
      preferredTurnId: p.id,
      hasPreferredTurn,
      swarmResult,
      hasTurnRow,
    });
    const turnId =
      swarmDelivery.turn_id ?? backend.conversations.activePathLastTurnId(p.conversation_id);
    if (!turnId) {
      fail('BUSY', 'Swarm coordinator could not accept the follow-up message right now.');
    }
    return {
      conversation: backend.conversations.get(p.conversation_id),
      turn: backend.conversations.getTurn(turnId),
      swarm_delivery: swarmDelivery,
    };
  }
  let lazyWorktree: { host: Awaited<ReturnType<Backend['open']>>; id: string; projectId: string } | undefined;
  if (p.work_location?.kind === 'new_worktree') {
    const alreadyRecorded = !!backend.db
      .prepare('SELECT 1 FROM conversation_turns WHERE id=? OR (conversation_id=? AND key=?)')
      .get(p.id, p.conversation_id, p.idempotency_key);
    if (!alreadyRecorded) {
      const chat = backend.conversations.assertReadyForFirstWorktreeSend(
        p.conversation_id,
        p.expected_revision,
      );
      const host = await backend.open(chat.project_id);
      assertCurrent?.();
      const worktreeId = 'wt-' + hash(p.conversation_id).slice(7, 19);
      const created = await backend.workspaces.create(host, {
        id: worktreeId,
        ref: p.work_location.base_ref ?? 'HEAD',
        ...(p.work_location.branch_name
          ? { branch: p.work_location.branch_name }
          : { create_branch: true }),
        ...(p.work_location.checkout_mode
          ? { checkout_mode: p.work_location.checkout_mode }
          : {}),
      });
      backend.conversations.bindCheckout(p.conversation_id, {
        id: created.id,
        generation: created.generation,
      });
      backend.checkoutStatusCache.markStale(chat.project_id);
      lazyWorktree = { host, id: created.id, projectId: chat.project_id };
    }
  }
  try {
    assertCurrent?.();
    return await backend.conversations.send(p, undefined, 'user', assertCurrent);
  } catch (error) {
    if (lazyWorktree) {
      const recorded = !!backend.db
        .prepare('SELECT 1 FROM conversation_turns WHERE id=? OR (conversation_id=? AND key=?)')
        .get(p.id, p.conversation_id, p.idempotency_key);
      if (!recorded) {
        backend.conversations.bindCheckout(p.conversation_id, { id: 'primary', generation: 1 });
        await backend.workspaces.rollbackCreated(lazyWorktree.host, lazyWorktree.id).catch(() => {});
        backend.checkoutStatusCache.markStale(lazyWorktree.projectId);
      }
    }
    throw error;
  }
}

/**
 * Option A: a normal owner follow-up in a conversation that hosts an open (active /
 * needs_attention) Swarm goes to that Swarm's coordinator, so the owner stays in one
 * continuous chat. A new context restarts the Coordinator's own context inside the Swarm's
 * serialized dispatch. Returns null when the message is not eligible (no open Swarm, a
 * native goal, a fork, a control turn, ...). Shared by `conversations.send`
 * and every server-side sender (queued inputs), so none of them can bypass the Swarm.
 */
export async function routeOwnerMessageToOpenSwarm(
  backend: Backend,
  p: Record<string, any>,
): Promise<{
  conversation: Conversation;
  turn: ReturnType<Backend['conversations']['getTurn']>;
  swarm_delivery: SwarmMainChatDelivery;
} | null> {
  const openSwarm = backend.swarmService.findOpenSwarmForConversation(p.conversation_id);
  const hasAttachments = Array.isArray(p.attachments) && p.attachments.length > 0;
  const hasText = typeof p.text === 'string' && p.text.trim().length > 0;
  const canRouteToOpenSwarm =
    openSwarm !== null &&
    (hasText || hasAttachments) &&
    !p.work_location &&
    !p.native_goal &&
    !p.native_goal_id &&
    !p.native_goal_action &&
    !p.control &&
    !p.fork_from &&
    !p.agent_profile_id;
  if (!canRouteToOpenSwarm) return null;
  const convRow = backend.db
    .prepare('SELECT id, deleted_at, archived_at FROM conversations WHERE id=?')
    .get(p.conversation_id) as
    | { id?: unknown; deleted_at?: unknown; archived_at?: unknown }
    | undefined;
  if (!convRow) fail('NOT_FOUND', 'Conversation not found.');
  if (convRow.deleted_at) fail('CONVERSATION_DELETED', '此会话已删除。');
  if (convRow.archived_at)
    fail('CONVERSATION_ARCHIVED', '此会话已归档，请取消归档后继续。');
  const sent = (await backend.swarmService.ownerInvoke('swarm.send', {
    swarm_id: openSwarm.id,
    text: typeof p.text === 'string' ? p.text : '',
    attachments: hasAttachments ? p.attachments : [],
    from_main_chat: true,
    preferred_session_id: p.id,
    await_dispatch: true,
    ...(p.new_context ? { new_context: true } : {}),
    idempotency_key: 'main_send_' + p.idempotency_key,
  })) as { delivery?: SwarmSendDelivery } | undefined;
  const hasPreferredTurn = Boolean(
    backend.db
      .prepare('SELECT 1 FROM conversation_turns WHERE id=? AND conversation_id=?')
      .get(p.id, p.conversation_id),
  );
  const swarmDelivery = mainChatSwarmDelivery(openSwarm.id, hasPreferredTurn, sent?.delivery);
  // Waiting on the board, the chat's latest turn is returned only as a valid anchor; the
  // explicit delivery status tells the UI to keep the new bubble instead of dropping it.
  const turnId = hasPreferredTurn
    ? p.id
    : backend.conversations.activePathLastTurnId(p.conversation_id);
  if (!turnId) fail('BUSY', swarmDelivery.message);
  return {
    conversation: backend.conversations.get(p.conversation_id),
    turn: backend.conversations.getTurn(turnId),
    swarm_delivery: swarmDelivery,
  };
}

const COORDINATOR_UNAVAILABLE_STATES = new Set([
  'failed',
  'stopped',
  'unknown',
  'waiting_for_user',
  'killing',
  'killed',
]);

/** Explicit main-chat delivery state for a message handed to the open Swarm. */
export function mainChatSwarmDelivery(
  swarmId: string,
  dispatched: boolean,
  delivery: SwarmSendDelivery | undefined,
): SwarmMainChatDelivery {
  const boardSeq = delivery?.board_seq ?? null;
  const coordinatorState = delivery?.coordinator_state ?? 'unknown';
  if (dispatched || delivery?.dispatched) {
    return { status: 'dispatched', swarm_id: swarmId, board_seq: boardSeq, coordinator_state: coordinatorState,
      message: '已交给 Swarm 主控处理。' };
  }
  const swarmStatus = delivery?.swarm_status ?? 'active';
  if (COORDINATOR_UNAVAILABLE_STATES.has(coordinatorState) || swarmStatus !== 'active') {
    return { status: 'coordinator_unavailable', swarm_id: swarmId, board_seq: boardSeq, coordinator_state: coordinatorState,
      message: coordinatorState === 'unknown'
        ? '消息已记录到 Swarm 看板，但主控状态未知（已隔离）。请先在 Swarm 面板确认主控状态，再唤醒它处理。'
        : swarmStatus !== 'active'
          ? `消息已记录到 Swarm 看板，但 Swarm 当前为「${swarmStatus}」，主控不会自动处理。请在 Swarm 面板恢复后再继续。`
          : `消息已记录到 Swarm 看板，但主控当前为「${coordinatorState}」，不会自动处理。请在 Swarm 面板唤醒或重启主控。` };
  }
  return { status: 'queued_on_board', swarm_id: swarmId, board_seq: boardSeq, coordinator_state: coordinatorState,
    message: coordinatorState === 'working'
      ? '主控正在执行本轮，消息已在 Swarm 看板排队，主控会在合适的时机读取。'
      : '消息已在 Swarm 看板排队，主控即将读取。' };
}

/**
 * Lets Conversations route server-side sends (queued inputs, background continuations,
 * usage-limit continuations) and new queued inputs through the open Swarm, exactly like
 * an owner `conversations.send`. Installed once by the backend.
 */
export function installOpenSwarmConversationRouter(backend: Backend): void {
  backend.conversations.openSwarmRouter = {
    owns: (conversationId) => backend.swarmService.findOpenSwarmForConversation(conversationId) !== null,
    isCoordinatorBusy: (conversationId) => backend.swarmService.isCoordinatorActiveForConversation(conversationId),
    send: (input) => routeOwnerMessageToOpenSwarm(backend, input),
    post: async (input) => {
      const openSwarm = backend.swarmService.findOpenSwarmForConversation(input.conversation_id);
      if (!openSwarm) fail('NOT_FOUND', 'The Swarm for this conversation is no longer open.');
      await backend.swarmService.ownerInvoke('swarm.send', {
        swarm_id: openSwarm.id,
        text: input.text,
        attachments: input.attachments,
        priority: input.priority,
        interrupt_if_unsteerable: input.interrupt_if_unsteerable,
        from_main_chat: true,
        idempotency_key: 'main_input_' + input.idempotency_key,
      });
    },
  };
}

export async function dispatchManagementProcedure(
  backend: Backend,
  method: keyof typeof procedures,
  p: any,
  requestId?: string,
  admit: (work: (assertCurrent?: () => void) => Promise<unknown>) => Promise<unknown> = work => work(),
): Promise<unknown> {
  if ((method as string) === 'system.update.status') return backend.updates.status();
  if (method === 'background_tasks.list') return listBackgroundTasks(backend, p);
  if (method === 'background_tasks.stop') return stopBackgroundTask(backend, p, requestId);
  if (method.startsWith('terminals.')) {
    backend.requireOpen(p.project_id);
    if (method === 'terminals.targets') return backend.terminals.targets(p);
    if (method === 'terminals.list') return backend.terminals.list(p);
    if (method === 'terminals.create') return backend.terminals.create(p);
    if (method === 'terminals.ensure') return backend.terminals.ensure(p);
    if (method === 'terminals.get') return backend.terminals.get(p);
    if (method === 'terminals.close') {
      const result = await backend.terminals.close(p);
      await backend.terminalPreviews.closeTerminal(p.terminal_id);
      return result;
    }
    if (method === 'terminals.preview') return backend.terminalPreviews.open(p);
  }
  if (method === 'task_browsers.open_interactive_login')
    return backend.dispatchProject(method, p, requestId);
  if (method.startsWith('task_browsers.')) {
    const host = backend.requireOpen(p.project_id);
    if (method === 'task_browsers.list') return backend.taskBrowsers.list(host, p.target);
    if (method === 'task_browsers.configure')
      return backend.taskBrowsers.configure(
        host,
        p.target,
        p.enabled,
        p.service_ids,
        p.web_enabled,
        p.som_annotate_default,
        p.app_mode,
      );
    if (method === 'task_browsers.web_ai_recipes.list')
      return backend.taskBrowsers.listWebAiRecipes(host, p.target);
    if (method === 'task_browsers.web_ai_recipes.upsert')
      return backend.taskBrowsers.upsertWebAiRecipe(host, p.target, p);
    if (method === 'task_browsers.web_ai_profile.status')
      return backend.taskBrowsers.webAiProfileStatus(host, p.target);
    if (method === 'task_browsers.web_ai_profile.reset')
      return backend.taskBrowsers.resetWebAiProfile(host, p.target);
    if (method === 'task_browsers.confirm_send')
      return backend.taskBrowsers.confirmSend(host, p.target, p.browser_id, p.confirmation_id, p.decision);
    if (method === 'task_browsers.open') return backend.taskBrowsers.open(host, p.target, p);
    if (method === 'task_browsers.open_file') return backend.taskBrowsers.openFile(host, p.target, p);
    if (method === 'task_browsers.prewarm') return backend.taskBrowsers.prewarm(host, p.target, p);
    if (method === 'task_browsers.close') {
      const result = await backend.taskBrowsers.close(host, p.target, p.browser_id);
      await backend.terminalPreviews.closeBrowser(p.project_id, p.browser_id);
      return result;
    }
    backend.taskBrowsers.tab(host, p.target, p.browser_id);
    if (method === 'task_browsers.state') return backend.browsers.liveState(host, p.browser_id);
    if (method === 'task_browsers.sync_viewport')
      return backend.browsers.syncViewport(host, p.browser_id, p, backend.taskBrowsers.appMode(host, p.target));
    if (method === 'task_browsers.attach_files')
      return backend.browsers.attachFiles(host, p.browser_id, p);
    if (method === 'task_browsers.viewport')
      return backend.browsers.configureViewport(host, p.browser_id, {
        viewer_id: p.viewer_id,
        width: p.width,
        height: p.height,
        device_scale_factor: p.device_scale_factor,
      });
    if (method === 'task_browsers.control') {
      if (p.action === 'take')
        return backend.browsers.takeControl(host, p.browser_id, p.owner_id, p.automatic);
      if (p.action === 'return')
        return backend.browsers.returnControl(host, p.browser_id, p.owner_id, p.control_epoch);
      await backend.browsers.disconnectOwner(host, p.browser_id, p.owner_id);
      return backend.browsers.liveState(host, p.browser_id);
    }
    if (method === 'task_browsers.stop') {
      return backend.browsers.stopNavigation(host, p.browser_id, p.owner_id, p.navigation_id);
    }
    if (method === 'task_browsers.pick') {
      return backend.browsers.pickElement(host, p.browser_id, p);
    }
    return backend.browsers.input(host, p.browser_id, {
      owner_id: p.owner_id,
      control_epoch: p.control_epoch,
      viewport_epoch: p.viewport_epoch,
      sequence: p.sequence,
      input: p.input,
    });
  }
  if (method === 'nodes.ensure') {
    await backend.nodes.ensureConnected(p.node_id);
    return backend.nodeConnections.connected(p.node_id);
  }
  if (method === 'nodes.pool.get') return backend.nodes.poolStatus(p.node_id);
  if (method === 'nodes.pool.configure')
    return backend.nodes.rejectLegacyPoolConfigure();
  if (method === 'nodes.pool.clear_legacy_limits')
    return backend.nodes.clearLegacyPoolLimits(p.node_id, p.expected_revision);
  if (method === 'scheduler.status') return backend.sessions.scheduler.status();
  if (method === 'scheduler.configure')
    return backend.sessions.scheduler.rejectLegacyConfigure();
  if (method === 'scheduler.limit.set')
    return backend.sessions.scheduler.setLimit(p.expected_revision, {
      max_active_tasks: p.max_active_tasks,
      clear_legacy_constraints: p.clear_legacy_constraints,
    });
  if (method === 'events.state') return backend.eventState(p);
  if (method === 'character_animations.catalogue') return backend.characterAnimations.catalogue();
  if (method === 'character_media.import') return backend.characterAnimations.importMedia(p);
  if (method === 'character_media.import_status')
    return backend.characterAnimations.importStatus(p.id);
  if (method === 'character_media.import_cancel')
    return backend.characterAnimations.cancelImport(p.id);
  if (method === 'character_media.archive')
    return backend.characterAnimations.archiveMedia(p.id, p.expected_hash);
  if (method === 'character_packs.save') return backend.characterAnimations.savePack(p);
  if (method === 'character_packs.get') return backend.characterAnimations.getPack(p.id, p.revision);
  if (method === 'character_packs.history')
    return backend.characterAnimations.history(p.id, p.limit);
  if (method === 'character_packs.archive')
    return backend.characterAnimations.archivePack(p.id, p.expected_revision);
  if (method === 'character_bindings.set') return backend.characterAnimations.setBinding(p);
  if (method === 'character_bindings.resolve')
    return backend.characterAnimations.resolve(p.agent_profile_id, p.provider);
  if (method === 'characters.import') return backend.characters.import(p);
  if (method === 'characters.get') return backend.characters.get(p.id);
  if (method === 'characters.list') return backend.characters.list(p.include_archived);
  if (method === 'characters.archive') return backend.characters.archive(p.id, p.expected_hash);
  if (method === 'verifications.get')
    return backend.verifications.get(backend.requireOpen(p.project_id), p.id);
  if (method === 'verifications.list')
    return backend.verifications.list(backend.requireOpen(p.project_id), p.team_id, p.job_id, p.limit);
  if (method === 'connection_service.pool.configure')
    return backend.nodes.rejectLegacyPoolConfigure();
  if (method === 'connection_service.start')
    return startService(backend.connectionServiceDirectory, backend.defaultConnectionService);
  if (method === 'pending.summary') return backend.pendingSummary();
  if (method.startsWith('connections.') || method.startsWith('connection_service.')) {
    const serviceMethod = method.replace('connection_service.', 'service.') as ServiceMethod;
    try {
      if (method === 'connections.register') await backend.nodeConnections.validateBridge(p.node);
      if (method === 'connections.update')
        await backend.nodeConnections.validateBridge(p.profile.node);
      if (method === 'connections.credentials.status')
        return backend.connectionAuthentication.status(p.id);
      if (method === 'connections.credentials.forget')
        return backend.connectionAuthentication.forget(p.id);
      if (method === 'connections.start' || method === 'connections.retry')
        return backend.connectionAuthentication.connect(method, p);
      return await serviceCall(
        await fs.realpath(backend.connectionServiceDirectory),
        serviceMethod,
        p,
        undefined,
        backend.shutdownAbort.signal,
      );
    } catch (error) {
      if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        if (method === 'connection_service.status')
          return { status: 'unavailable', available: false };
        fail(
          'SERVICE_UNAVAILABLE',
          'Start the local connection service before managing connections.',
        );
      }
      throw error;
    }
  }
  if (method === 'system.diagnostics') return backend.diagnostics();
  if (method === 'backups.list') return backend.backups.list();
  if (method === 'backups.restore') return backend.backups.restore(p.backup_id, p.destination);
  if (method === 'backups.create') {
    if (
      backend.conversations.isBusy() ||
      backend.sessions.live.size ||
      backend.agentTests.activeCount ||
      backend.nodeOnboarding.activeCount ||
      backend.browsers.live.size ||
      [...backend.services.managers.values()].some((m) => m.running.size)
    )
      fail('BUSY', 'Stop sessions, browsers and services before backing up state.');
    for (const row of backend.db.prepare('SELECT id FROM projects WHERE id NOT IN (SELECT project_id FROM project_removals)').all())
      await backend.open(String(row.id));
    const removed = backend.db.prepare('SELECT config_json FROM projects WHERE id IN (SELECT project_id FROM project_removals)')
      .all().map(row => hostConfigSchema.parse(JSON.parse(String(row.config_json))));
    return backend.backups.create(backend.primary, [...backend.hosts.values()], removed);
  }
  if (method === 'system.events') return backend.managementEvents(p.after, p.limit, p.latest);
  if (method === 'tasks.get') return backend.tasks.get(p.task_id);
  if (method === 'tasks.link_session') return backend.tasks.link(p.task_id, p.session_id, p.role);
  if (method === 'tasks.review')
    return backend.tasks.review(p.task_id, p.expected_revision, p.accepted, p.note);
  if (method === 'swarm.member_sessions') return backend.swarmService.memberSessions(p);
  if (method === 'swarm.member_message') return backend.swarmService.memberMessage(p);
  if (method.startsWith('swarm.')) return backend.swarmService.ownerInvoke(method, p);
  if (method === 'appearances.get') return backend.appearances.get(p.agent_profile_id);
  if (method === 'appearances.list') return backend.appearances.list();
  if (method === 'appearances.history')
    return backend.appearances.history(p.agent_profile_id, p.limit);
  if (method === 'appearances.set') return backend.appearances.set(p);
  if (method === 'system.capabilities') return backend.capabilities();
  if (method === 'system.preferences.get') return backend.preferences.get();
  if (method === 'system.preferences.set') {
    const current = backend.preferences.get();
    if (p.last_route) backend.requireOpen(p.last_route.project_id);
    const hasTypographyUpdate =
      p.reply_font_style !== undefined ||
      p.local_font_family !== undefined ||
      p.ui_font_family !== undefined ||
      p.mono_font_family !== undefined;
    const updated = backend.preferences.set(
      p.locale ?? current.locale,
      p.last_route,
      p.notify_mode,
      p.notify_approvals,
      p.memory_enabled,
      p.usage_limit_auto_continue,
      hasTypographyUpdate
        ? {
            reply_font_style: p.reply_font_style,
            local_font_family: p.local_font_family,
            ui_font_family: p.ui_font_family,
            mono_font_family: p.mono_font_family,
          }
        : undefined,
      p.swarm_auto_bootstrap,
      p.interleaved_progress_commentary,
    );
    if (
      p.usage_limit_auto_continue !== undefined &&
      p.usage_limit_auto_continue !== current.usage_limit_auto_continue
    ) {
      backend.conversations.usageLimitContinue.onPreferenceChanged();
    }
    return updated;
  }
  if (method === 'system.fonts.list') return listLocalFonts(p);
  if (method === 'skills.install') {
    if (p.scope?.type === 'project') backend.config(p.scope.target_id);
    if (p.scope?.type === 'agent') backend.agentProfiles.get(p.scope.target_id);
    return backend.skillInstalls.install(p);
  }
  if (method === 'skills.install_status') return backend.skillInstalls.status(p.install_id);
  if (method === 'skills.install_cancel') return backend.skillInstalls.cancel(p.install_id);
  if (method === 'skills.open_login') return backend.skillInstalls.openLogin(p.install_id);
  if (method === 'skills.installs') return backend.skillInstalls.list();
  if (method === 'extensions.create') {
    backend.validateExtension(p);
    return backend.extensionRegistry.create(p);
  }
  if (method === 'extensions.list') return backend.extensionRegistry.list(p);
  if (method === 'extensions.get') return backend.extensionRegistry.get(p.id);
  if (method === 'extensions.history') return backend.extensionRegistry.history(p.id, p.limit);
  if (method === 'extensions.update') {
    backend.validateExtension(p.definition);
    const updated = backend.extensionRegistry.update(p.id, p.expected_revision, p.definition);
    await backend.revokeInvalidExtensions();
    return updated;
  }
  if (method === 'extensions.archive') {
    const archived = backend.extensionRegistry.archive(p.id, p.expected_revision);
    await backend.revokeInvalidExtensions();
    return archived;
  }
  if (method === 'extensions.probe') return backend.extensions.probe(p.id);
  if (method === 'extensions.probe_draft') return backend.extensions.probeDraft(p);
  if (method === 'extensions.probe_all') return backend.extensions.probeAll(p.ids);
  if (method === 'extensions.probe_cache') return backend.extensions.probeCache();
  if (method === 'extensions.discover_local') {
    let projectRoot: string | undefined;
    if (p.project_id) {
      const cfg = backend.config(p.project_id);
      if (cfg.node_id === 'local') projectRoot = cfg.workspace.root;
    }
    return backend.extensions.discoverLocal(p, projectRoot);
  }
  if (method === 'extensions.parse_mcp_json') {
    let projectRoot: string | undefined;
    if (p.project_id) {
      const cfg = backend.config(p.project_id);
      if (cfg.node_id === 'local') projectRoot = cfg.workspace.root;
    }
    return backend.extensions.parseMcpJson(p.raw, projectRoot);
  }
  if (method === 'extensions.import_local') {
    const result = await backend.extensions.importLocal(p);
    await backend.revokeInvalidExtensions();
    return result;
  }
  if (method === 'extensions.set_providers') {
    const result = backend.extensionRegistry.setExtensionProviders(p.id, p.providers);
    await backend.revokeInvalidExtensions();
    return result;
  }
  if (method === 'extensions.preview') {
    backend.config(p.project_id);
    if (p.agent_profile_id && backend.agentProfiles.get(p.agent_profile_id).provider !== p.provider)
      fail('INVALID_REQUEST', 'The selected Agent profile and provider must agree.');
    return backend.extensions.preview(p);
  }
  if (method === 'extension_bindings.create') {
    backend.validateExtensionBinding(p);
    const created = backend.extensionRegistry.createBinding(p);
    await backend.revokeInvalidExtensions();
    return created;
  }
  if (method === 'extension_bindings.list') return backend.extensionRegistry.listBindings(p);
  if (method === 'extension_bindings.get') return backend.extensionRegistry.getBinding(p.id);
  if (method === 'extension_bindings.history')
    return backend.extensionRegistry.bindingHistory(p.id, p.limit);
  if (method === 'extension_bindings.update') {
    backend.validateExtensionBinding(p.binding);
    const updated = backend.extensionRegistry.updateBinding(p.id, p.expected_revision, p.binding);
    await backend.revokeInvalidExtensions();
    return updated;
  }
  if (method === 'extension_bindings.archive') {
    const archived = backend.extensionRegistry.archiveBinding(p.id, p.expected_revision);
    await backend.revokeInvalidExtensions();
    return archived;
  }
  if (method === 'agent_profiles.create') {
    const { animation, ...profile } = p;
    try {
      if (profile.node_id !== 'local') backend.nodes.config(profile.node_id);
      await backend.validateAgentStorage(profile);
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    const created=backend.agentProfiles.create(
      profile,
      animation
        ? (created) => {
            backend.characterAnimations.setBinding({
              scope: 'profile',
              target: created.id,
              expected_revision: 0,
              pack_id: animation.pack_id,
              pack_revision: animation.pack_revision,
            });
          }
        : undefined,
    );
    backend.accountRefresh?.notify();
    backend.codexNetwork.changed(created);
    return created;
  }
  if (method === 'agent_profiles.list') return backend.agentProfiles.list(p.include_archived);
  if (method === 'agent_profiles.discover') return backend.agentDiscovery.discover(p);
  if (method === 'agent_profiles.discovery.start') return backend.agentDiscovery.start(p);
  if (method === 'agent_profiles.discovery.get') return backend.agentDiscovery.get(p.scan_id);
  if (method === 'agent_profiles.discovery.cancel') return backend.agentDiscovery.cancel(p.scan_id);
  if (method === 'agent_profiles.models') {
    const catalog = await readAgentModels(p, backend.nodes, {
      readResident: (profile, signal) => backend.sessions.conversationRuntimes.readModelCatalog(profile, signal),
    });
    const fresh = !p.cached_only && catalog.cache?.status !== 'hit' && catalog.cache?.status !== 'stale';
    if (fresh && p.profile.provider === 'antigravity') {
      if (catalog.reason === 'AUTHENTICATION_REQUIRED') {
        backend.recordAntigravityAuthRequired(p.profile);
      } else if (!catalog.reason && catalog.account?.signed_in) {
        backend.recordAntigravityAvailable(p.profile, { subscription: catalog.account.plan ?? null });
      }
    }
    if (p.profile.provider === 'antigravity' && catalog.slash_commands !== undefined) {
      backend.invalidateCommandSupportCache('antigravity');
    }
    return catalog;
  }
  if (method === 'agent_profiles.antigravity_login') return openAgentLogin(p);
  if (method === 'agent_profiles.antigravity_login.start') {
    try {
      return await backend.startAntigravityLogin(p.profile);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      fail(typeof code === 'string' && /^[A-Z0-9_]{1,100}$/.test(code) ? code : 'LAUNCH_FAILED',
        error instanceof Error ? error.message : 'Could not start Antigravity CLI sign-in.');
    }
  }
  if (method === 'agent_profiles.antigravity_login.status') {
    if (p.id) return backend.antigravityLogins.get(p.id);
    if (p.profile) {
      return await backend.activeAntigravityLogin(p.profile);
    }
    return null;
  }
  if (method === 'agent_profiles.antigravity_login.submit') {
    try {
      return backend.antigravityLogins.submit(p.id, p.code);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      fail(typeof code === 'string' && /^[A-Z0-9_]{1,100}$/.test(code) ? code : 'LOGIN_FAILED',
        error instanceof Error ? error.message : 'Could not submit authorization code.');
    }
  }
  if (method === 'agent_profiles.antigravity_login.cancel') return backend.antigravityLogins.cancel(p.id);
  if (method === 'agent_profiles.load') {
    const loaded = await loadAgent(p, backend.nodes, backend.agentProfiles, { signal: backend.shutdownAbort.signal });
    await backend.validateAgentStorage({
      ...loaded.profile,
      id: 'agent-load',
      name: 'Agent load',
    } as AgentProfile);
    return loaded;
  }
  if (method === 'system.select_file') return selectLocalFile(p, backend.shutdownAbort.signal);
  if (method === 'agent_profiles.test.start') return backend.agentTests.start(p);
  if (method === 'agent_profiles.test.get') return backend.agentTests.get(p.id);
  if (method === 'agent_profiles.test.cancel') return backend.agentTests.cancel(p.id);
  if (method === 'agent_profiles.get') return backend.agentProfiles.get(p.id);
  if (method === 'agent_profiles.codex_network.get') return backend.codexNetwork.get(p.id);
  if (method === 'agent_profiles.codex_network.set') return backend.codexNetwork.set(p.id,p.expected_revision,p.network_revision,p.mode);
  if (method === 'agent_profiles.codex_network.check') return backend.codexNetwork.check(p.id,p.expected_revision);
  if (method === 'agent_profiles.controls') {
    const profile = backend.agentProfiles.get(p.agent_profile_id);
    const [dshSupport, agySupport] = await Promise.all([
      backend.readDshCommandSupport(profile),
      backend.readAntigravityCommandSupport(profile),
    ]);
    return agentControlCapabilities(profile.provider, dshSupport, agySupport,
      backend.agentProfiles.defaultPermission(profile.id));
  }
  if (method === 'agent_profiles.permission_default.set') {
    try {
      const profile = backend.agentProfiles.get(p.agent_profile_id);
      if (p.permission_id !== null) {
        const option = resolveProfileDefaultPermission(profile.provider, p.permission_id);
        if (!option) fail('INVALID_REQUEST', 'This permission option is not available for the selected Agent.');
        if (option.legacy_mode === 'full_access' && !p.full_access_confirmed)
          fail('INVALID_REQUEST', 'Confirm full access before making it the default for new conversations.');
      }
      const permission_id = backend.agentProfiles.setDefaultPermission(profile.id, p.permission_id);
      return { agent_profile_id: profile.id, permission_id };
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
  }
  if (method === 'agent_profiles.history') return backend.agentProfiles.history(p.id, p.limit);
  if (method === 'agent_profiles.update') {
    try {
      if (p.profile.node_id !== 'local') backend.nodes.config(p.profile.node_id);
      await backend.validateAgentStorage(p.profile);
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    const previous=backend.agentProfiles.get(p.id);
    const supportsAccount = (pr: AgentProfileRecord) =>
      ['claude','codex','antigravity','minimax','zcode','grok'].includes(pr.provider);
    const previousAccount=supportsAccount(previous)?agentAccountScope(previous,backend.nodes):null;
    const updated = backend.agentProfiles.update(p.id, p.expected_revision, p.profile);
    backend.codexNetwork.changed(updated);
    backend.catalogRefresh?.notify();
    backend.accountRefresh?.notify();
    if(supportsAccount(updated)){
      const key=agentAccountScope(updated,backend.nodes);
      if(key!==previousAccount)backend.accountChanged(key,[updated.id]);
    }
    return updated;
  }
  if (method === 'agent_profiles.archive') {
    const archived = backend.agentProfiles.archive(p.id, p.expected_revision);
    backend.codexNetwork.forget(p.id);
    return archived;
  }
  if (method === 'agent_profiles.delete') {
    const deleted = backend.agentProfiles.delete(p.id, p.expected_revision);
    backend.codexNetwork.forget(p.id);
    backend.db.prepare('DELETE FROM agent_profile_codex_network WHERE profile_id=?').run(p.id);
    backend.db.prepare('DELETE FROM agent_profile_remote_codex_network WHERE profile_id=?').run(p.id);
    backend.catalogRefresh?.notify();
    return deleted;
  }
  if (method === 'agent_profiles.preview')
    return previewAgentProfile(backend.agentProfiles.get(p.id), backend.nodes);
  if (method === 'agent_profiles.account') {
    const profile=backend.agentProfiles.get(p.id);
    if(!['claude','codex','antigravity','minimax','zcode','grok'].includes(profile.provider))
      return readAgentAccount(profile,backend.nodes,backend.shutdownAbort.signal);
    const key=agentAccountScope(profile,backend.nodes);
    if(p.refresh)return backend.refreshAccount(profile,true);
    if(profile.node_id==='local'&&await backend.reconcileAccountCredentials(profile,key))
      backend.accountRefresh?.notify();
    const provider = profile.provider==='codex'?'codex':profile.provider==='antigravity'?'antigravity':profile.provider==='minimax'?'minimax':profile.provider==='zcode'?'zcode':profile.provider==='grok'?'grok':'claude';
    const snapshot=backend.agentAccounts.snapshot(profile.id,key,provider);
    return profile.node_id!=='local'&&!backend.nodes.get(profile.node_id).connected&&snapshot.observed_at
      ? {...snapshot,stale:true,reason:'NODE_NOT_CONNECTED'}:snapshot;
  }
  if (method === 'agent_profiles.probe' || method === 'agent_profiles.diagnose') {
    const profile = backend.agentProfiles.get(p.id);
    const report = await (
      method === 'agent_profiles.probe'
        ? probeAgentProfile(profile, backend.nodes, 10000, backend.shutdownAbort.signal)
        : diagnoseAgentProfile(profile, backend.nodes, backend.shutdownAbort.signal)
    );
    const current = backend.agentProfiles.get(p.id);
    return {
      ...report,
      stale:
        current.revision !== profile.revision ||
        previewAgentProfile(current, backend.nodes).runtime_hash !== report.runtime_hash,
    };
  }
  if (method === 'nodes.list') return backend.nodeConnections.list();
  if (method === 'nodes.onboarding.host_key') return backend.nodeOnboarding.identities.inspect(p);
  if (method === 'nodes.onboarding.start') return backend.nodeOnboarding.start(p);
  if (method === 'nodes.onboarding.get') return backend.nodeOnboarding.get(p.id);
  if (method === 'nodes.onboarding.select_user') return backend.nodeOnboarding.selectUser(p);
  if (method === 'nodes.onboarding.prepare') return backend.nodeOnboarding.prepare(p);
  if (method === 'nodes.onboarding.cancel') return backend.nodeOnboarding.cancel(p.id);
  if (method === 'nodes.onboarding.finish') {
    const result = await backend.nodeOnboarding.finish(p);
    for (const host of backend.hosts.values()) backend.revokeUncertainSessions(host);
    if (result.node_id) await backend.nodeConnections.enable(result.node_id);
    if (result.node_id) backend.prewarmRuntime(result.node_id);
    if (result.node_id) backend.agentDiscovery.start({ node_id: result.node_id });
    return result;
  }
  if (method === 'nodes.telemetry.get') return backend.nodeTelemetry.get(p.node_id);
  if (method === 'nodes.telemetry.history')
    return backend.nodeTelemetry.getHistory(p.node_id, p.after, p.limit, p.epoch);
  if (method === 'nodes.register') return backend.nodes.register(p);
  if (method === 'nodes.history') return backend.nodes.history(p.node_id, p.limit);
  if (method === 'nodes.update') {
    let before: ReturnType<typeof backend.nodes.config>;
    let connectionChanged = false;
    try {
      before = backend.nodes.config(p.node_id);
      const { node_id, expected_revision, confirm_identity_change, ...next } = p;
      connectionChanged =
        canonical({ ...before, name: '' }) !==
        canonical({ ...nodeSchema.parse({ id: p.node_id, ...next }), name: '' });
      if (connectionChanged) await backend.nodeConnections.assertEditable(p.node_id);
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    const accountScopes=backend.agentProfiles.list().filter(profile=>['claude','codex','antigravity','minimax','zcode','grok'].includes(profile.provider)&&profile.node_id===p.node_id)
      .map(profile=>({profile,key:agentAccountScope(profile,backend.nodes)}));
    const node = backend.nodes.update(p);
    for(const {profile,key} of accountScopes){
      const current=agentAccountScope(profile,backend.nodes);
      if(current!==key)backend.accountChanged(current,[profile.id]);
    }
    backend.accountRefresh?.notify();
    if (connectionChanged) {
      backend.agentDiscovery.cancelNode(p.node_id);
      await backend.nodeConnections.disconnect(p.node_id, before);
    }
    backend.nodeTelemetry.invalidate(p.node_id);
    const after = backend.nodes.config(p.node_id);
    if (
      backend.nodes.credentialVault &&
      ['host', 'port', 'username', 'host_key_sha256', 'execution_user', 'private_key_file'].some(
        (key) => before[key as keyof typeof before] !== after[key as keyof typeof after],
      )
    )
      await backend.nodes.forgetCredentials(p.node_id);
    for (const host of backend.hosts.values()) backend.revokeUncertainSessions(host);
    return node;
  }
  if (method === 'nodes.connect') {
    const result = await backend.nodes.connect(p.node_id, p.credentials, undefined, {
      remember_credentials: p.remember_credentials,
      use_saved_credentials: p.use_saved_credentials,
      ...(p.confirm_pending_trust !== undefined
        ? { confirm_pending_trust: p.confirm_pending_trust }
        : {}),
    });
    const parent = await backend.nodeConnections.enable(p.node_id);
    await backend.connectionAuthentication.restore(parent?.connection_ids).catch(() => {});
    backend.agentDiscovery.start({ node_id: p.node_id });
    return {
      ...(await backend.nodeConnections.connected(p.node_id)),
      ...(result.credential_save ? { credential_save: result.credential_save } : {}),
    };
  }
  if (method === 'nodes.credentials.status') return backend.nodes.credentialStatus(p.node_id);
  if (method === 'nodes.credentials.forget') return backend.nodes.forgetCredentials(p.node_id);
  if (method === 'nodes.disconnect') {
    backend.agentDiscovery.cancelNode(p.node_id);
    // Publish explicit owned-job cancellation while the existing transport
    // is still usable; a manually disabled node must not auto-reconnect.
    await backend.sessions.conversationRuntimes.closeNode(p.node_id);
    return backend.nodeConnections.disconnect(p.node_id);
  }
  if (method === 'nodes.remove') {
    await backend.nodeConnections.assertEditable(p.node_id);
    backend.nodes.assertRemovable(p.node_id);
    backend.agentDiscovery.cancelNode(p.node_id);
    await backend.nodeConnections.disconnect(p.node_id);
    backend.nodeTelemetry.invalidate(p.node_id);
    await backend.nodes.forgetCredentials(p.node_id);
    return backend.nodes.remove(p.node_id);
  }
  if (method === 'nodes.share.export') return exportNodeShare(backend, p);
  if (method === 'nodes.share.preview') return previewNodeShare(backend, p);
  if (method === 'nodes.share.import') return importNodeShare(backend, p);
  if (method === 'dashboard.get' || method === 'dashboard.quota.refresh') {
    const snapshot = backend.dashboard.get(p);
    return backend.dashboardQuotas
      ? backend.dashboardQuotas.get(
          backend.dashboard.quotaProfile(p, snapshot),
          snapshot,
          method === 'dashboard.quota.refresh',
        )
      : snapshot;
  }
  if (method === 'dashboard.profile_quota') {
    const { profile, snapshot } = backend.dashboard.emptyProfileSnapshot(p);
    return backend.dashboardQuotas
      ? backend.dashboardQuotas.get(profile, snapshot, p.refresh)
      : snapshot;
  }
  if (method === 'dashboard.events') return backend.dashboard.events(p);
  if (method === 'dashboard.capabilities') return backend.dashboard.capabilities();
  if (method === 'usage.summary') return backend.usage.summary(p);
  if (method === 'conversations.create') {
    const existed = !!backend.db.prepare('SELECT 1 FROM conversations WHERE id=?').get(p.id);
    let resolvedCheckout: { id: string; generation: number } | undefined;
    let createdWorktree: { host: Awaited<ReturnType<Backend['open']>>; id: string } | undefined;
    if (!existed) {
      const selected = backend.db.prepare('SELECT revision FROM agent_profiles WHERE id=?').get(p.agent_profile_id);
      if (selected?.revision === p.expected_profile_revision)
        await backend.refreshOwnerDshConfiguration(p.agent_profile_id);
      // Validate project, profile revision and settings BEFORE touching Git or
      // disk, so a rejected create never leaves an orphan worktree behind.
      backend.conversations.validateCreate(p);
      if (p.work_location?.kind === 'new_worktree') {
        const host = await backend.open(p.project_id);
        const worktreeId = p.work_location.id ?? 'wt-' + hash(p.id).slice(7, 19);
        const created = await backend.workspaces.create(host, {
          id: worktreeId,
          ...(p.work_location.root ? { root: p.work_location.root } : {}),
          ref: p.work_location.base_ref ?? 'HEAD',
          ...(p.work_location.branch_name
            ? { branch: p.work_location.branch_name }
            : { create_branch: true }),
          ...(p.work_location.checkout_mode
            ? { checkout_mode: p.work_location.checkout_mode }
            : {}),
        });
        backend.checkoutStatusCache.markStale(p.project_id);
        resolvedCheckout = { id: created.id, generation: created.generation };
        createdWorktree = { host, id: created.id };
      } else if (p.work_location?.kind === 'existing_checkout') {
        const host = await backend.open(p.project_id);
        if (p.work_location.checkout_id === 'primary') {
          const primary = await host.checkouts.ensurePrimary();
          resolvedCheckout = { id: primary.checkout_id, generation: primary.generation };
        } else {
          const rec = host.checkouts.get(p.work_location.checkout_id);
          if (rec.status !== 'ready' && rec.status !== 'ready_degraded') {
            fail(
              'CHECKOUT_UNAVAILABLE',
              `Checkout ${p.work_location.checkout_id} is currently ${rec.status}.`,
            );
          }
          resolvedCheckout = { id: rec.checkout_id, generation: rec.generation };
        }
      }
    }
    let conversation: ReturnType<Backend['conversations']['create']>;
    try {
      conversation = backend.conversations.create(p, resolvedCheckout);
    } catch (error) {
      if (createdWorktree) {
        await backend.workspaces.rollbackCreated(createdWorktree.host, createdWorktree.id).catch(() => {});
        backend.checkoutStatusCache.markStale(p.project_id);
      }
      throw error;
    }
    backend.prewarmRuntime(backend.agentProfiles.get(conversation.agent_profile_id).node_id);
    // Reads/polling and idempotent create retries do not rebuild expired spares.
    if (!existed) void backend.prepareFreshClaudeConversation(conversation).catch(() => {});
    return conversation;
  }
  if (method === 'conversations.prepare') {
    const conversation = backend.conversations.get(p.conversation_id);
    if (conversation.revision !== p.expected_revision) return { status: 'stale' };
    // The request records only a selection hint. It does not wait for CLI
    // readiness and never creates a turn or a project capability.
    void backend.prepareFreshClaudeConversation(conversation, 'selected').catch(() => {});
    return { status: 'requested' };
  }
  if (method === 'conversations.interject') {
    backend.assertConversationInput(p.conversation_id);
    backend.conversationGoals.pauseForUser(p.conversation_id);
    return backend.conversations.interjections.submit(p);
  }
  if (method === 'conversations.interjections') return backend.conversations.interjections.list(p);
  if (method === 'conversations.interjection.get') return backend.conversations.interjections.get(p);
  if (method === 'conversations.interjection.cancel')
    return backend.conversations.interjections.cancel(p);
  if (method === 'conversations.interjection.resume') {
    backend.assertConversationInput(p.conversation_id);
    backend.conversationGoals.pauseForUser(p.conversation_id);
    return backend.conversations.interjections.resume(p);
  }
  if (method === 'conversations.interjection.pause') {
    return backend.conversations.interjections.pauseItem(p);
  }
  if (method === 'conversations.interjection.edit') {
    return backend.conversations.interjections.edit(p);
  }
  if (method === 'conversations.interjection.send_now') {
    backend.assertConversationInput(p.conversation_id);
    backend.conversationGoals.pauseForUser(p.conversation_id);
    return backend.conversations.interjections.sendNow(p);
  }
  if (method === 'conversations.goal.get') return backend.conversationGoals.visible(p.conversation_id);
  if (method === 'conversations.goal.set') {
    const chat = backend.conversations.get(p.conversation_id);
    await backend.readDshCommandSupport(backend.agentProfiles.get(chat.agent_profile_id));
    return backend.conversationGoals.set(p);
  }
  if (method === 'conversations.goal.update') return backend.conversationGoals.updateWithNativeControl(p);
  if (method === 'conversations.list') return backend.conversations.list(p);
  if (method === 'conversations.list_deleted') return backend.conversations.listDeleted(p);
  if (method === 'conversations.list_archived') return backend.conversations.listArchived(p);
  if (method === 'conversations.archive') {
    const conversation = backend.conversations.archive(p);
    if (p.archived) {
      backend.conversationGoals.pauseForUser(p.conversation_id, 'conversation_archived');
      void backend.sessions.conversationRuntimes.discardFreshPreparation(p.conversation_id).catch(() => {});
    }
    return conversation;
  }
  if (method === 'trash.list' || method === 'trash.count' || method === 'trash.clear') {
    backend.project(p.project_id);
    if (method === 'trash.list') return backend.trash.list(p);
    if (method === 'trash.count') return backend.trash.count(p);
    const result = await backend.trash.clear(p);
    const host = backend.hosts.get(p.project_id);
    if (host && !host.closed) host.store.event('local-owner', null, 'trash.cleared', result);
    return result;
  }
  if (method === 'conversations.get') {
    const conversation = backend.conversations.get(p.conversation_id);
    // Opening existing history prepares immutable runtime code before the next message.
    backend.prewarmRuntime(backend.agentProfiles.get(conversation.agent_profile_id).node_id);
    return conversation;
  }
  if (method === 'projections.thread_shells') {
    return backend.projections.projectThreadShells(p.project_id, {
      limit: p.limit,
      include_archived: p.include_archived,
    });
  }
  if (method === 'projections.unread_summary') {
    return backend.projections.unreadSummary();
  }
  if (method === 'conversations.unread_counts') {
    return backend.projections.unreadSummary().items;
  }
  if (method === 'conversations.mark_read') return backend.conversations.markRead(p);
  if (method === 'conversations.changes_summary') return backend.conversations.changesSummary(p);
  if (method === 'conversations.changes_detail') return backend.conversations.changesDetail(p);
  if (method === 'conversations.restore') {
    const restored = backend.conversations.restore(p);
    backend.historySearch.enqueueConversation(restored.id);
    await backend.conversationCalls.onHostRestored(restored.id);
    await backend.conversationSideQuestions.onHostRestored(restored.id);
    return restored;
  }
  if (method === 'conversations.purge') return backend.purgeConversation(p);
  if (method === 'conversations.delete') {
    if (backend.conversationForksInFlight.has(p.conversation_id))
      fail('BUSY', '正在为当前会话创建分支，请稍候。');
    const conversation = backend.conversations.delete(p);
    backend.historySearch.enqueueConversation(conversation.id);
    backend.conversationGoals.pauseForUser(p.conversation_id);
    const scope = {
      project_id: conversation.project_id,
      target: { kind: 'conversation' as const, id: conversation.id },
    };
    void Promise.all([
      backend.terminals.closeTarget(scope),
      backend.terminalPreviews.closeTarget(scope),
      backend.sessions.conversationRuntimes.closeConversation(conversation.id),
      backend.conversationCalls.onHostDeleted(conversation.id),
      backend.conversationSideQuestions.onHostDeleted(conversation.id),
    ]).catch((error) => {
      if (!backend.closing)
        try {
          backend.db
            .prepare('INSERT INTO management_events(kind,payload_json,created_at) VALUES(?,?,?)')
            .run(
              'conversation.cleanup_failed',
              JSON.stringify({ conversation_id: conversation.id, error: publicError(error) }),
              new Date().toISOString(),
            );
        } catch {}
    });
    return conversation;
  }
  if (method === 'conversations.update') {
    let previous: Conversation;
    const updatesConfig =
      p.runtime_options !== undefined ||
      p.settings !== undefined ||
      p.dsh_control_selection !== undefined ||
      p.expected_profile_revision !== undefined;
    try {
      backend.assertConversationInput(p.conversation_id);
      if (backend.conversationPermissionChanges.has(p.conversation_id))
        fail('BUSY', 'A permission change is already stopping this conversation.');
      if (backend.conversationForksInFlight.has(p.conversation_id))
        fail('BUSY', '正在为当前会话创建分支，请稍候。');
      previous = backend.conversations.get(p.conversation_id);
      if (previous.revision !== p.expected_revision)
        fail('VERSION_CONFLICT', 'Conversation settings changed. Reload before saving.');
      if (updatesConfig) backend.conversations.assertNoActiveTurnForUpdate(p.conversation_id);
    } catch (error) {
      markRequestRejected(error);
      throw error;
    }
    const refreshFreshPreparation = async (updated: Conversation) => {
      if (
        p.runtime_options !== undefined &&
        swarmRuntimeOptionsChanged(previous.runtime_options, updated.runtime_options)
      ) {
        await backend.swarmService
          .syncHostConversationRuntimeOptions(p.conversation_id, updated.runtime_options)
          .catch(() => {});
      }
      if (
        canonical(updated.runtime_options) === canonical(previous.runtime_options) &&
        canonical(updated.settings.native_controls) === canonical(previous.settings.native_controls) &&
        (updated.agent_profile?.provider!=='codex' || updated.settings.work_mode===previous.settings.work_mode)
      )
        return updated;
      // The conversation update is already durable; speculative prewarm teardown must not turn a
      // committed settings change into an uncertain failure.
      await backend.sessions.conversationRuntimes
        .discardFreshPreparation(p.conversation_id)
        .catch(() => {});
      if (
        !updated.active_session_id &&
        !updated.archived &&
        !updated.deleted &&
        !updated.forked &&
        !updated.native_fork_pending
      )
        void backend.prepareFreshClaudeConversation(updated, 'updated').catch(() => {});
      return updated;
    };
    if (
      p.settings &&
      canonical(p.settings.authorization) !== canonical(previous.settings.authorization)
    ) {
      backend.conversationPermissionChanges.add(p.conversation_id);
      try {
        try {
          backend.conversations.assertNoActiveTurnForUpdate(p.conversation_id);
        } catch (error) {
          markRequestRejected(error);
          throw error;
        }
        backend.conversationGoals.pauseForUser(p.conversation_id);
        const host = backend.requireOpen(previous.project_id);
        for (const row of backend.db
          .prepare(
            'SELECT grant_id FROM conversation_turns WHERE conversation_id=? AND grant_id IS NOT NULL',
          )
          .all(p.conversation_id)) {
          await host.revokeGrant(String(row.grant_id), 'permission_changed');
          const session = backend.db
            .prepare('SELECT id FROM agent_sessions WHERE grant_id=?')
            .get(row.grant_id);
          if (session) await backend.extensions.closeSession(String(session.id), true);
        }
        return await refreshFreshPreparation(backend.conversations.update(p));
      } finally {
        backend.conversationPermissionChanges.delete(p.conversation_id);
      }
    }
    const updated = backend.conversations.update(p);
    if (p.runtime_options !== undefined) {
      backend.autoCompact.onOptionsChanged(
        p.conversation_id,
        updated.runtime_options.auto_compact ?? null,
      );
    }
    if (
      p.settings &&
      (canonical(updated.settings.disabled_extension_ids) !==
        canonical(previous.settings.disabled_extension_ids) ||
        canonical(updated.settings.extension_ids ?? null) !==
          canonical(previous.settings.extension_ids ?? null))
    ) {
      const turnIds = backend.db
        .prepare('SELECT id FROM conversation_turns WHERE conversation_id=?')
        .all(p.conversation_id)
        .map((row) => String(row.id));
      await backend.extensions.closeIdleExcluded(turnIds, {
        extensionIds: updated.settings.extension_ids,
        disabledExtensionIds: updated.settings.disabled_extension_ids,
      });
    }
    backend.conversationGoals.pauseForUser(p.conversation_id);
    return await refreshFreshPreparation(updated);
  }
  if (method === 'conversations.metadata') return backend.conversationMetadata(p.conversation_id,false);
  if (method === 'conversations.mcp.status') return backend.nativeMcp().status(p.conversation_id);
  if (method === 'conversations.mcp.reconnect') return backend.nativeMcp().reconnect(p);
  if (method === 'conversations.mcp.reconnect.get') return backend.nativeMcp().get(p.conversation_id,p.id);
  if (method === 'conversations.mcp.reload') return backend.nativeMcp().reload(p);
  if (method === 'conversations.mcp.reload.get') return backend.nativeMcp().getReload(p.conversation_id,p.id);
  if (method === 'conversations.mcp.oauth.login') return backend.nativeMcp().loginOAuth(p);
  if (method === 'conversations.mcp.oauth.get') return backend.nativeMcp().getOAuth(p.conversation_id,p.id);
  if (method === 'conversations.messages') return backend.conversations.messages(p);
  if (method === 'conversations.prepare_handoff') {
    return backend.conversations.prepareHandoff(p);
  }
  if (method === 'conversations.switch_agent') {
    if (backend.conversationPermissionChanges.has(p.conversation_id))
      fail('BUSY', 'Wait for the permission change to finish before switching Agent.');
    if (backend.conversationForksInFlight.has(p.conversation_id))
      fail('BUSY', '正在为当前会话创建分支，请稍候。');
    return backend.conversations.switchAgent(p, () => {
      backend.conversationGoals.pauseForUser(p.conversation_id);
      void backend.sessions.conversationRuntimes.discardFreshPreparation(p.conversation_id).catch(() => {});
    });
  }
  if (method === 'conversations.compact') {
    if (backend.conversationPermissionChanges.has(p.conversation_id))
      fail('BUSY', 'Wait for the permission change to finish.');
    if (backend.conversationForksInFlight.has(p.conversation_id))
      fail('BUSY', '正在为当前会话创建分支，请稍候。');
    await backend.refreshOwnerConversationConfiguration(p);
    return backend.conversations.compact(p, () => {
      backend.conversationGoals.pauseForUser(p.conversation_id);
      backend.autoCompact.onManualCompact(p.conversation_id);
    });
  }
  if (method === 'conversations.calls.list') return backend.conversationCalls.list(p);
  if (method === 'conversations.calls.send') {
    if (backend.conversationPermissionChanges.has(p.conversation_id))
      fail('BUSY', 'Wait for the permission change to finish before calling agents.');
    return backend.conversationCalls.send(p);
  }
  if (method === 'conversations.calls.set_included') return backend.conversationCalls.setIncluded(p);
  if (method === 'conversations.calls.cancel') return backend.conversationCalls.cancel(p);
  if (method === 'conversations.calls.dismiss_seat') return backend.conversationCalls.dismissSeat(p);
  if (method === 'conversations.side_questions.list') return backend.conversationSideQuestions.list(p);
  if (method === 'conversations.side_questions.create') return backend.conversationSideQuestions.create(p);
  if (method === 'conversations.side_questions.send') return backend.conversationSideQuestions.send(p);
  if (method === 'conversations.side_questions.cancel') return backend.conversationSideQuestions.cancel(p);
  if (method === 'conversations.side_questions.delete') return backend.conversationSideQuestions.delete(p);
  if (method === 'conversations.feedback.list') return backend.conversationFeedback.list(p);
  if (method === 'conversations.feedback.set') return backend.conversationFeedback.set(p);
  if (method === 'conversations.usage_limit_continue.get')
    return backend.conversations.usageLimitContinue.getState(p.conversation_id);
  if (method === 'conversations.usage_limit_continue.cancel')
    return backend.conversations.usageLimitContinue.cancel(p.conversation_id, p.source_session_id);
  if (method === 'conversations.usage_limit_continue.resume_now') {
    backend.conversationGoals.pauseForUser(p.conversation_id);
    if (backend.conversationPermissionChanges.has(p.conversation_id))
      fail('BUSY', 'Wait for the permission change to finish before resuming.');
    if (backend.conversationForksInFlight.has(p.conversation_id))
      fail('BUSY', '正在为当前会话创建分支，请稍候。');
    return backend.conversations.usageLimitContinue.resumeNow(
      p.conversation_id,
      p.source_session_id,
      p.idempotency_key,
    );
  }
  if (method === 'conversations.send') {
    backend.conversationGoals.pauseForUser(p.conversation_id);
    if (backend.conversationPermissionChanges.has(p.conversation_id))
      fail('BUSY', 'Wait for the permission change to finish before sending.');
    if (backend.conversationForksInFlight?.has(p.conversation_id))
      fail('BUSY', '正在为当前会话创建分支，请稍候。');
    await backend.refreshOwnerConversationConfiguration(p);
    return admit(async (assertCurrent) => {
      if (backend.conversationPermissionChanges.has(p.conversation_id) || backend.conversationForksInFlight?.has(p.conversation_id))
        fail('BUSY','Conversation settings are changing. Wait for the update to complete.');
      return publishConversationSend(backend, p, assertCurrent);
    });
  }
  if (method === 'conversations.edit_preview') return backend.conversations.editPreview(p);
  if (method === 'conversations.fork') {
    if (backend.conversationPermissionChanges.has(p.conversation_id))
      fail('BUSY', 'A permission change is stopping this conversation.');
    if (backend.conversationForksInFlight.has(p.conversation_id))
      fail('BUSY', '正在为当前会话创建分支，请稍候。');
    backend.conversationForksInFlight.add(p.conversation_id);
    try {
      return await backend.conversations.forkConversation(p);
    } finally {
      backend.conversationForksInFlight.delete(p.conversation_id);
    }
  }
  if (method === 'conversations.branches') return backend.conversations.branches(p);
  if (method === 'conversations.branch.select') {
    if (backend.conversationForksInFlight.has(p.conversation_id))
      fail('BUSY', '正在为当前会话创建分支，请稍候。');
    backend.conversationGoals.pauseForUser(p.conversation_id);
    return backend.conversations.selectBranch(p);
  }
  if (method === 'conversations.rewind_preview') return backend.conversations.rewindPreview(p);
  if (method === 'conversations.rewind') {
    if (backend.conversationForksInFlight.has(p.conversation_id))
      fail('BUSY', '正在为当前会话创建分支，请稍候。');
    backend.conversationGoals.pauseForUser(p.conversation_id);
    return backend.conversations.rewind(p);
  }
  if (method === 'conversations.resend') {
    backend.conversationGoals.pauseForUser(p.conversation_id);
    if (backend.conversationPermissionChanges.has(p.conversation_id))
      fail('BUSY', 'A permission change is stopping this conversation.');
    if (backend.conversationForksInFlight.has(p.conversation_id))
      fail('BUSY', '正在为当前会话创建分支，请稍候。');
    await backend.refreshOwnerConversationConfiguration(p);
    return backend.conversations.resend(p);
  }
  if (method === 'conversations.cancel') {
    backend.conversationGoals.pauseForUser(p.conversation_id);
    const cancelled = backend.conversations.cancel(p.conversation_id, { nativeInterrupt: true });
    backend.cancelUnpublishedSends(p.conversation_id);
    return cancelled;
  }
  if (method === 'sessions.list')
    return backend.sessions.list(p.project_id, { limit: p.limit, before: p.before });
  if (method === 'sessions.get') {
    const session = backend.sessions.get(p.session_id);
    // The projection already knows when real text arrived, even beyond the first event page.
    const timing = session.conversation_id && backend.db.prepare(
      'SELECT first_response_at FROM conversation_turn_timing WHERE session_id=?',
    ).get(p.session_id);
    return timing && typeof timing.first_response_at === 'string'
      ? { ...session, first_response_at: timing.first_response_at } : session;
  }
  if (method === 'sessions.options.set')
    return backend.sessions.setOptions(p.session_id, p.expected_revision, p.options);
  if (method === 'sessions.cancel') return backend.sessions.cancel(p.session_id, 'session_cancelled', { nativeInterrupt: true });
  if (method === 'sessions.events')
    return backend.sessions.events(p.session_id, p.after, p.limit, p.latest, p.exclude_kinds);
  if (method === 'sessions.create') {
    const sourceId = p.resume_from ?? p.fork_from?.session_id ?? p.materialized_fork?.source_session_id;
    if (sourceId) {
      const chat = backend.db.prepare(`SELECT c.id FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id
        WHERE t.id=? AND c.project_id=?`).get(sourceId, p.project_id);
      if (chat) backend.assertConversationInput(String(chat.id));
      const source = backend.db.prepare('SELECT grant_id FROM agent_sessions WHERE id=? AND project_id=?')
        .get(sourceId, p.project_id);
      if (source?.grant_id) backend.assertConversationGrant(p.project_id, String(source.grant_id));
    }
    if (
      !backend.db
        .prepare('SELECT 1 FROM agent_sessions WHERE id=? OR key=?')
        .get(p.id, p.idempotency_key)
    )
      backend.assertSessionGrantProject(p.project_id, p.grant_id);
    if (
      p.agent_profile_id &&
      !backend.db
        .prepare('SELECT 1 FROM agent_sessions WHERE id=? OR key=?')
        .get(p.id, p.idempotency_key)
    )
      await backend.validateAgentStorage(backend.agentProfiles.get(p.agent_profile_id));
    // Storage validation yields to other launches. The write ownership gate
    // must also run after it, adjacent to synchronous session acceptance.
    if (
      !backend.db
        .prepare('SELECT 1 FROM agent_sessions WHERE id=? OR key=?')
        .get(p.id, p.idempotency_key)
    )
      backend.assertSessionGrantProject(p.project_id, p.grant_id);
    return backend.sessions.create(p, backend.requireOpen(p.project_id));
  }
  if (method === 'history.search') {
    if (p.project_id) backend.project(p.project_id);
    return backend.historySearch.search(p);
  }
  if (method === 'history.get') {
    if (p.project_id) backend.project(p.project_id);
    return backend.historySearch.readDocument(p);
  }
  if (method === 'memory.list') {
    if (p.project_id) backend.project(p.project_id);
    if (p.scope_kind === 'project' && p.scope_id) backend.project(p.scope_id);
    return backend.memoryStore.list(p);
  }
  if (method === 'memory.get') return backend.memoryStore.get(p);
  if (method === 'memory.revisions') return backend.memoryStore.revisions(p.entry_id, p.limit);
  if (method === 'memory.upsert') {
    if (p.scope_kind === 'project' && p.scope_id) backend.project(p.scope_id);
    if (p.scope_kind === 'profile' && p.scope_id) backend.agentProfiles.get(p.scope_id);
    return backend.memoryStore.upsert(p, {
      actor: 'owner',
      caller_key: 'owner',
      source_kind: p.source_kind ?? 'manual',
    });
  }
  if (method === 'memory.archive') {
    return backend.memoryStore.archive(p, { actor: 'owner', caller_key: 'owner' });
  }
  if (method === 'memory.restore') {
    return backend.memoryStore.restore(p, { actor: 'owner', caller_key: 'owner' });
  }
  if (method === 'memory.revert') {
    return backend.memoryStore.revert(p, { actor: 'owner', caller_key: 'owner' });
  }
  if (method === 'memory.delete') {
    return backend.memoryStore.delete(p, { actor: 'owner', caller_key: 'owner' });
  }
  if (method === 'memory.promote_swarm_decisions') {
    backend.project(p.project_id);
    return backend.memoryStore.promoteSwarmDecisions(p, {
      actor: 'owner',
      caller_key: 'owner',
    });
  }
  if (method === 'projects.get') return backend.project(p.project_id);
  if (method === 'projects.list') return backend.projectsList();
  return backend.dispatchProject(method, p, requestId);
}
