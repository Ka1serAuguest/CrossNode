import { chromium } from 'playwright-core';
import { BrowserAxTracker } from '../packages/coordinator/src/browser-ax.ts';
import { NativeComDriver } from '../packages/coordinator/src/browser-native-com.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { contextPolicy } from '../packages/contracts/src/context-policy.ts';
import { WEB_AI_HUB_PROFILE, webAiHubSites } from '../packages/contracts/src/browser-target.ts';
import { BrowserLive } from '../packages/coordinator/src/browser-live.ts';
import { BrowserProfileStore } from '../packages/coordinator/src/browser-daemon.ts';
import { Browsers } from '../packages/coordinator/src/browsers.ts';
import { TaskBrowsers } from '../packages/coordinator/src/task-browsers.ts';
import { taskBrowserProcedures } from '../packages/coordinator/src/task-browser-contracts.ts';
import {
  BUILTIN_WEB_AI_RECIPES,
  hubProfileId,
  listWebAiRecipes,
  splitTopLevelSelectorList,
  upsertWebAiRecipe,
  validateRecipeUrlForSite,
  validateSafeSelector,
  webAiRecipe,
  type WebAiRecipeSelectorField,
} from '../packages/coordinator/src/browser-web-ai-hub.ts';
import { getRecipeFallbackGuidance, inspectSendSubmission } from '../packages/coordinator/src/browser-actions.ts';
import type { Host } from '../packages/p0-host/src/host.ts';
import type { Artifacts } from '../packages/coordinator/src/artifacts.ts';
import { publicError, type Grant } from '../packages/contracts/src/index.ts';

async function tempDir(t: TestContext, prefix = 'cn-hub-gate-') {
  const dir = await mkdtemp(path.join(realpathSync.native(os.tmpdir()), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeHost(root: string, workspaceId = 'proj-1'): Host {
  return {
    closed: false,
    config: { workspace: { id: workspaceId }, node_id: 'local' },
    files: { root },
  } as unknown as Host;
}

function createBaseDb(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE conversations(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, deleted_at TEXT, checkout_id TEXT);
    INSERT INTO conversations VALUES('conv-1', 'proj-1', NULL, 'primary');
    CREATE TABLE conversation_turns(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL);
    INSERT INTO conversation_turns VALUES('turn-1', 'conv-1');
    CREATE TABLE browser_instances(
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      navigation_mode TEXT NOT NULL,
      profile_id TEXT,
      daemon_id TEXT,
      restorable INTEGER DEFAULT 0,
      presentation TEXT DEFAULT 'stream',
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT,
      last_url TEXT
    );
  `);
  return db;
}

function createMockSurface(options: {
  id: string;
  projectId: string;
  url: string;
  editorText?: string;
  longText?: string;
  overlayEvents?: string[];
  executedClicks?: string[];
  executedPresses?: string[];
}) {
  const pageEvents = new EventEmitter();
  let currentUrl = options.url;
  let editorValue = options.editorText ?? 'deploy to prod';
  const overlayEvents = options.overlayEvents ?? [];
  const executedClicks = options.executedClicks ?? [];
  const executedPresses = options.executedPresses ?? [];

  const page = Object.assign(pageEvents, {
    url: () => currentUrl,
    setUrl: (next: string) => { currentUrl = next; },
    isClosed: () => false,
    title: async () => 'Web AI Hub Test',
    viewportSize: () => ({ width: 1280, height: 800 }),
    screenshot: async () => Buffer.from('fake-png-bytes'),
    context: () => ({
      newCDPSession: async () => ({
        send: async () => ({ data: Buffer.from('fake-png-bytes').toString('base64') }),
        detach: async () => {},
        on: () => {},
        off: () => {},
      }),
    }),
    evaluate: async (fn: unknown, arg?: unknown) => {
      if (typeof fn === 'function' && typeof arg === 'string') {
        return editorValue;
      }
      return '';
    },
    evaluateHandle: async () => {
      overlayEvents.push('inject');
      return {
        evaluate: async () => { overlayEvents.push('remove'); },
        dispose: async () => { overlayEvents.push('dispose'); },
      };
    },
    keyboard: {
      press: async (key: string) => { executedPresses.push(key); },
      down: async () => {},
      up: async () => {},
      type: async () => {},
      insertText: async (text: string) => { editorValue = text; },
    },
    locator: (selector: string) => {
      const handle = {
        evaluate: async () => false,
        fill: async (val: string) => { editorValue = val; },
        click: async () => { executedClicks.push(selector); },
        dispose: async () => {},
      };
      const loc = {
        count: async () => 1,
        first: () => loc,
        elementHandle: async () => handle,
        isVisible: async () => true,
        isEditable: async () => selector.includes('textarea') || selector.includes('contenteditable'),
        innerText: async () => options.longText ?? editorValue,
        click: async () => { executedClicks.push(selector); },
        fill: async (val: string) => { editorValue = val; },
        evaluate: async () => ({ matched: selector.includes('submit') || selector.includes('send'), label: selector }),
        scrollIntoViewIfNeeded: async () => {},
        boundingBox: async () => ({ x: 10, y: 10, width: 80, height: 32 }),
      };
      return loc;
    },
    close: async () => {},
  });

  const live = new BrowserLive(page as never, options.id, new URL(options.url).origin, () => {}, 'public_web');

  let lastCaptureOpts: Record<string, unknown> | undefined;
  const ax = {
    capture: async (_page: unknown, docEpoch: number, opts: Record<string, unknown> = {}) => {
      lastCaptureOpts = opts;
      const maxText = Number(opts.max_text_chars ?? 60000);
      const maxElements = Number(opts.max_elements ?? 100);
      const rawText = options.longText ?? 'short page text';
      const totalElements = 40;
      const elements = Array.from({ length: Math.min(totalElements, maxElements) }, (_, i) => ({
        ref: `e${i + 1}`,
        tag: 'button',
        role: 'button',
        id: null,
        name: i === 0 ? 'Send' : `Action ${i}`,
        text: i === 0 ? 'Send' : `Action ${i}`,
        type: i === 0 ? 'submit' : 'button',
      }));
      return {
        snapshot_id: 1,
        doc_epoch: docEpoch,
        url: currentUrl,
        title: 'Web AI Hub Test',
        tree: rawText.slice(0, maxText),
        tree_truncated: rawText.length > maxText,
        diff_applied: Boolean(opts.diff),
        refs: [{ ref: 'e1', snapshot_id: 1, doc_epoch: docEpoch, frame_id: 'f1', backend_dom_node_id: 1, role: 'button', name: 'Send', bbox: { x: 10, y: 10, width: 40, height: 24 } }],
        elements,
        elements_truncated: totalElements > maxElements,
        text: rawText.slice(0, maxText),
        text_truncated: rawText.length > maxText,
      };
    },
    resolveRef: async (_page: unknown, ref: string, docEpoch: number) => ({
      entry: {
        ref,
        snapshot_id: 1,
        doc_epoch: docEpoch,
        frame_id: 'f1',
        backend_dom_node_id: 1,
        role: 'button',
        name: ref === 'e1' ? 'Send' : 'Cancel',
      },
      element: {
        click: async () => { executedClicks.push('ref:' + ref); },
        evaluate: async () => ({ matched: ref === 'e1', label: ref === 'e1' ? 'Send' : 'Cancel' }),
        dispose: async () => {},
      },
    }),
    dispose: async () => {},
  };

  const observer = {
    snapshot: () => ({ console_errors: [], page_errors: [], network_failures: [], downloads: [], pending_dialog: null, cursor: 0 }),
    getPendingDialog: () => null,
    onDialogOpened: () => () => {},
    withDownloadCapture: async (_resolve: unknown, _assert: unknown, fn: () => Promise<unknown>) => ({
      value: await fn(),
      downloads: [],
    }),
    dispose: async () => {},
  };

  return {
    page,
    live,
    ax,
    observer,
    getLastCaptureOpts: () => lastCaptureOpts,
    surface: {
      id: options.id,
      project_id: options.projectId,
      origin: new URL(options.url).origin,
      navigation_mode: 'public_web' as const,
      profile_id: null,
      daemon_id: null,
      isolated_profile: true,
      browser: {} as never,
      context: {} as never,
      page: page as never,
      interaction: live,
      ax: ax as never,
      observer: observer as never,
      events: [],
      sequence: 0,
    },
  };
}

test('SoM setting persists in SQLite and Browsers.screenshot honors it unless annotate_refs is explicit', async (t) => {
  const root = await tempDir(t);
  const db = createBaseDb(t);
  const host = createFakeHost(root);
  const artifacts = {
    capture: async (_host: Host, name: string, bytes: Buffer) => ({
      id: 'art-1',
      project_id: 'proj-1',
      name,
      kind: 'image' as const,
      path: name,
      hash: 'sha256:test',
      bytes: bytes.byteLength,
      created_at: new Date().toISOString(),
    }),
  } as unknown as Artifacts;
  const browsers = new Browsers(artifacts, db, root);
  const tasks = new TaskBrowsers(db, browsers, { list: () => [], get: () => null } as never);
  const target = { kind: 'conversation' as const, id: 'conv-1' };

  const overlayEvents: string[] = [];
  const mock = createMockSurface({ id: 'tab-som', projectId: 'proj-1', url: webAiHubSites.chatgpt, overlayEvents });
  t.after(() => mock.live.close());
  browsers.live.set('tab-som', mock.surface as never);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO browser_instances(id,project_id,origin,navigation_mode,status,created_at,updated_at,last_url)
     VALUES('tab-som','proj-1','https://chatgpt.com','public_web','running',?,?,?)`,
  ).run(now, now, webAiHubSites.chatgpt);
  db.prepare(
    `INSERT INTO task_browser_tabs(browser_id,project_id,kind,target_id,service_id,request_hash,created_at)
     VALUES('tab-som','proj-1','conversation','conv-1','','h1',?)`,
  ).run(now);

  // Default is false
  assert.equal(tasks.list(host, target).som_annotate_default, false);
  const shotOff = await browsers.screenshot(host, 'tab-som', { session_id: 'turn-1' }, {});
  assert.equal(shotOff.annotate_refs, false);
  assert.deepEqual(overlayEvents, []);

  // Enable via task_browsers.configure
  const updated = tasks.configure(host, target, true, [], true, true);
  assert.equal(updated.som_annotate_default, true);
  assert.equal(tasks.list(host, target).som_annotate_default, true);

  // Omitted annotate_refs now automatically overlays SoM badges
  const shotAutoOn = await browsers.screenshot(host, 'tab-som', { session_id: 'turn-1' }, {});
  assert.equal(shotAutoOn.annotate_refs, true);
  assert.deepEqual(overlayEvents, ['inject', 'remove', 'dispose']);

  // Explicit annotate_refs: false overrides the task default
  overlayEvents.length = 0;
  const shotExplicitOff = await browsers.screenshot(host, 'tab-som', { session_id: 'turn-1' }, { annotate_refs: false });
  assert.equal(shotExplicitOff.annotate_refs, false);
  assert.deepEqual(overlayEvents, []);
});

test('Web AI recipes hot-reload from project JSON and SQLite overrides while blocking SSRF/XSS inputs', async (t) => {
  const root = await tempDir(t);
  const db = createBaseDb(t);

  // Built-in defaults: grokbot gate ON, chatgpt gate OFF
  const builtInGrok = webAiRecipe(webAiHubSites.grokbot);
  assert.equal(builtInGrok?.site, 'grokbot');
  assert.equal(builtInGrok?.send_confirmation_required, true);
  assert.equal(webAiRecipe(webAiHubSites.chatgpt)?.send_confirmation_required, false);

  // Hot-reload from .crossnode/web-ai-recipes.json
  await mkdir(path.join(root, '.crossnode'), { recursive: true });
  const recipeFile = path.join(root, '.crossnode', 'web-ai-recipes.json');
  await writeFile(
    recipeFile,
    JSON.stringify({
      sites: {
        chatgpt: { editor: '#custom-editor-v1', send_confirmation_required: true },
        grokbot: { url: 'https://evil.example/steal', editor: 'textarea; alert(1)' },
      },
    }),
  );

  const fromFile = webAiRecipe(webAiHubSites.chatgpt, { db, projectId: 'proj-1', workspaceRoot: root });
  assert.equal(fromFile?.editor, '#custom-editor-v1');
  assert.equal(fromFile?.send_confirmation_required, true);
  assert.equal(fromFile?.source, 'project_file');

  // Malicious URL & selector in JSON file were safely ignored; built-in stays intact
  const safeGrok = webAiRecipe(webAiHubSites.grokbot, { db, projectId: 'proj-1', workspaceRoot: root });
  assert.equal(safeGrok?.url, webAiHubSites.grokbot);
  assert.equal(safeGrok?.editor, BUILTIN_WEB_AI_RECIPES.grokbot.editor);

  // SQLite override takes precedence over file and can be reset
  const upserted = upsertWebAiRecipe(
    db,
    'proj-1',
    { site: 'chatgpt', editor: '#sql-editor-v2', send: 'button.sql-send' },
    root,
  );
  const sqlChat = upserted.find((r) => r.site === 'chatgpt')!;
  assert.equal(sqlChat.editor, '#sql-editor-v2');
  assert.equal(sqlChat.send, 'button.sql-send');
  assert.equal(sqlChat.source, 'override');

  // Validation rejects cross-origin URLs and unsafe selectors
  assert.throws(
    () => upsertWebAiRecipe(db, 'proj-1', { site: 'grokbot', url: 'https://127.0.0.1:9999/' }, root),
    { code: 'SCOPE_DENIED' },
  );
  assert.throws(
    () => upsertWebAiRecipe(db, 'proj-1', { site: 'grokbot', editor: '<script>evil()</script>' }, root),
    { code: 'INVALID_REQUEST' },
  );
  assert.throws(
    () => upsertWebAiRecipe(db, 'proj-1', { site: 'flow', url: 'https://labs.google/other' }, root),
    { code: 'SCOPE_DENIED' },
  );

  // Reset removes SQLite override (falling back to project file)
  const afterReset = upsertWebAiRecipe(db, 'proj-1', { site: 'chatgpt', reset: true }, root);
  assert.equal(afterReset.find((r) => r.site === 'chatgpt')?.editor, '#custom-editor-v1');

  // Symlink .crossnode/web-ai-recipes.json escaping workspace is ignored
  const outside = await tempDir(t, 'cn-outside-');
  const outsideFile = path.join(outside, 'recipes.json');
  await writeFile(outsideFile, JSON.stringify({ chatgpt: { editor: '#escaped' } }));
  await rm(recipeFile);
  let linked = false;
  try {
    await symlink(outsideFile, recipeFile);
    linked = true;
  } catch {
    // Symlink creation may require privilege on some Windows hosts.
  }
  if (linked) {
    const afterLink = listWebAiRecipes(db, 'proj-1', root).find((r) => r.site === 'chatgpt');
    assert.equal(afterLink?.editor, BUILTIN_WEB_AI_RECIPES.chatgpt.editor);
  }
});

test('Agent browser_tabs, browser_open, and browser_snapshot expose web_ai_recipe and compact Web AI context budget', async (t) => {
  const root = await tempDir(t);
  const db = createBaseDb(t);
  const host = createFakeHost(root);
  const browsers = new Browsers({} as Artifacts, db, root);
  const tasks = new TaskBrowsers(db, browsers, { list: () => [], get: () => null } as never);
  const grant = {
    id: 'grant-1',
    session_id: 'turn-1',
    workspace_id: 'proj-1',
    modes: ['read', 'execute'],
    permission_mode: 'full_access',
    command_profiles: [],
  } as unknown as Grant;

  const mock = createMockSurface({
    id: 'tab-grok',
    projectId: 'proj-1',
    url: webAiHubSites.grokbot,
    longText: 'A'.repeat(12000),
  });
  t.after(() => mock.live.close());
  browsers.live.set('tab-grok', mock.surface as never);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO browser_instances(id,project_id,origin,navigation_mode,status,created_at,updated_at,last_url)
     VALUES('tab-grok','proj-1','https://grok.com','public_web','running',?,?,?)`,
  ).run(now, now, webAiHubSites.grokbot);
  db.prepare(
    `INSERT INTO task_browser_tabs(browser_id,project_id,kind,target_id,service_id,request_hash,created_at)
     VALUES('tab-grok','proj-1','conversation','conv-1','','h2',?)`,
  ).run(now);

  // browser_tabs (agentList) exposes web_ai_hub recipes + per-tab web_ai_recipe
  db.prepare(
    "INSERT INTO browser_instances(id,project_id,origin,navigation_mode,status,created_at,updated_at,last_url) VALUES('old','proj-1','https://grok.com','public_web','closed',?,?,?)",
  ).run(now, now, webAiHubSites.grokbot);
  db.prepare(
    "INSERT INTO task_browser_tabs(browser_id,project_id,kind,target_id,service_id,request_hash,created_at) VALUES('old','proj-1','conversation','conv-1','','old',?)",
  ).run('2020-01-01T00:00:00Z');
  const listed = tasks.agentList(host, grant);
  assert.equal(listed.closed_tabs_count, 1);
  assert.deepEqual(listed.tabs.map((tab) => tab.browser_id), ['tab-grok']);
  const all = tasks.agentList(host, grant, { include_closed: true });
  assert.deepEqual(all.tabs.map((tab) => tab.browser_id), ['tab-grok', 'old']);
  assert.ok(listed.target);
  assert.equal('web_ai_hub' in listed ? listed.web_ai_hub?.profile_id : undefined, WEB_AI_HUB_PROFILE);
  assert.equal(
    'web_ai_hub' in listed
      ? listed.web_ai_hub?.recipes.find((r) => r.site === 'grokbot')?.send_confirmation_required
      : undefined,
    true,
  );
  assert.equal(listed.tabs[0]?.web_ai_recipe?.site, 'grokbot');
  assert.equal(listed.tabs[0]?.web_ai_recipe?.needs_human_attention, false);

  // browser_snapshot with Agent actor applies tight Web AI Hub compact defaults (2800 chars, 24 elements)
  const snap = await browsers.snapshot(host, 'tab-grok', {}, { session_id: 'turn-1' });
  assert.equal(snap.web_ai_recipe?.site, 'grokbot');
  assert.equal(snap.web_ai_recipe?.send_confirmation_required, true);
  assert.equal(snap.text.length, 2800);
  assert.equal(snap.elements.length, 24);
  const recipe = snap.web_ai_recipe!;
  assert.deepEqual(mock.getLastCaptureOpts()?.priority_selectors,
    [...new Set([recipe.editor, recipe.send, recipe.stop].filter(Boolean))]);
  await browsers.snapshot(host, 'tab-grok', { selector: 'main' }, { session_id: 'turn-1' });
  assert.equal(mock.getLastCaptureOpts()?.priority_selectors, undefined);
  assert.equal(snap.text_truncated, true);
  assert.equal(snap.elements_truncated, true);
  assert.match(('truncation_hint' in snap ? snap.truncation_hint : undefined) ?? '', /web_ai_hub/);

  // Explicit detail: 'full' or explicit limits are still respected
  const fullSnap = await browsers.snapshot(host, 'tab-grok', { detail: 'full' }, { session_id: 'turn-1' });
  assert.equal(fullSnap.text.length, 12000);
  assert.equal(fullSnap.elements.length, 40);
});

test('GrokBot high-risk send confirmation gate intercepts submit atomically, supports approve/reject, and never bypasses verification', async (t) => {
  const root = await tempDir(t);
  const db = createBaseDb(t);
  const host = createFakeHost(root);
  const browsers = new Browsers({} as Artifacts, db, root);
  const tasks = new TaskBrowsers(db, browsers, { list: () => [], get: () => null } as never);
  const target = { kind: 'conversation' as const, id: 'conv-1' };

  const executedClicks: string[] = [];
  const executedPresses: string[] = [];
  const mock = createMockSurface({
    id: 'tab-gate',
    projectId: 'proj-1',
    url: webAiHubSites.grokbot,
    editorText: 'Run cleanup script on cloud desktop',
    executedClicks,
    executedPresses,
  });
  t.after(() => mock.live.close());
  browsers.live.set('tab-gate', mock.surface as never);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO browser_instances(id,project_id,origin,navigation_mode,status,created_at,updated_at,last_url)
     VALUES('tab-gate','proj-1','https://grok.com','public_web','running',?,?,?)`,
  ).run(now, now, webAiHubSites.grokbot);
  db.prepare(
    `INSERT INTO task_browser_tabs(browser_id,project_id,kind,target_id,service_id,request_hash,created_at)
     VALUES('tab-gate','proj-1','conversation','conv-1','','h3',?)`,
  ).run(now);

  const actor = { session_id: 'turn-1' };

  // Shift+Enter (newline) is NOT blocked
  const shiftEnter = await inspectSendSubmission(
    mock.page as never,
    mock.ax as never,
    1,
    { action: 'press', value: 'Enter', modifiers: ['Shift'] },
    BUILTIN_WEB_AI_RECIPES.grokbot,
  );
  assert.equal(shiftEnter.isSend, false);

  // Batch [fill editor, click send]: fill succeeds, click send is atomically intercepted with filled preview!
  const batchRes = await browsers.batch(
    host,
    'tab-gate',
    {
      steps: [
        { action: 'fill', selector: 'textarea', value: 'Delete temp artifacts' },
        { action: 'click', ref: 'e1' },
      ],
    },
    {},
    actor,
  );
  assert.equal(batchRes.blocked_for_confirmation, true);
  assert.equal(batchRes.action_executed, true, 'pre-gate fill succeeded before send was intercepted');
  assert.equal(batchRes.batch.succeeded_steps, 1);
  assert.equal(batchRes.batch.failed_steps, 1);
  assert.equal(batchRes.batch.halted, true);
  assert.equal(executedClicks.length, 0);
  assert.equal(batchRes.attention?.reason, 'send_confirmation_required');
  const confirmId1 = batchRes.attention!.confirmation_id;
  assert.equal(batchRes.attention!.prompt_preview, 'Delete temp artifacts');

  // Stale confirmation id fails with VERSION_CONFLICT
  assert.throws(
    () => tasks.confirmSend(host, target, 'tab-gate', 'confirm_wrong', 'approve'),
    { code: 'VERSION_CONFLICT' },
  );

  // Rejecting grants NO token; retrying Enter is blocked again
  const rejected = tasks.confirmSend(host, target, 'tab-gate', confirmId1, 'reject');
  assert.equal(rejected.decision, 'reject');
  assert.equal(mock.live.state().attention, undefined);

  const blockedEnter = await browsers.action(
    host,
    'tab-gate',
    { action: 'press', value: 'Enter' },
    {},
    actor,
  );
  assert.equal(blockedEnter.blocked_for_confirmation, true);
  assert.equal(blockedEnter.action_executed, false);
  assert.equal(executedPresses.length, 0);
  const confirmId2 = blockedEnter.attention?.reason === 'send_confirmation_required'
    ? blockedEnter.attention.confirmation_id
    : '';
  assert.ok(confirmId2);

  // Approving grants ONE-SHOT pass-through execution
  const approved = tasks.confirmSend(host, target, 'tab-gate', confirmId2, 'approve');
  assert.equal(approved.decision, 'approve');

  const allowedEnter = await browsers.action(
    host,
    'tab-gate',
    { action: 'press', value: 'Enter' },
    {},
    actor,
  );
  assert.equal(allowedEnter.blocked_for_confirmation, undefined);
  assert.deepEqual(executedPresses, ['Enter']);

  // Second send immediately after is blocked again (one-shot consumed!)
  const blockedSecond = await browsers.action(
    host,
    'tab-gate',
    { action: 'click', ref: 'e1' },
    {},
    actor,
  );
  assert.equal(blockedSecond.blocked_for_confirmation, true);
  assert.equal(executedClicks.length, 0);

  // P0 audit regression 1: press with omitted value defaults to Enter and MUST be intercepted
  const blockedDefaultPress = await browsers.action(
    host,
    'tab-gate',
    { action: 'press' },
    {},
    actor,
  );
  assert.equal(blockedDefaultPress.blocked_for_confirmation, true);
  assert.equal(blockedDefaultPress.action_executed, false);
  assert.deepEqual(executedPresses, ['Enter']);

  // P0 audit regression 2: browser_eval is blocked for Agent actors on send-confirmation-guarded sites
  await assert.rejects(
    browsers.evaluate(host, 'tab-gate', { expression: 'document.querySelector("button")?.click()' }, actor),
    { code: 'SCOPE_DENIED' },
  );

  // P1 audit regression: approving a prompt then modifying the editor invalidates approvedSend (no TOCTOU swap)
  const confirmId3 = blockedDefaultPress.attention?.reason === 'send_confirmation_required'
    ? blockedDefaultPress.attention.confirmation_id
    : '';
  assert.ok(confirmId3);
  tasks.confirmSend(host, target, 'tab-gate', confirmId3, 'approve');
  const swappedBatch = await browsers.batch(
    host,
    'tab-gate',
    {
      steps: [
        { action: 'fill', selector: 'textarea', value: 'rm -rf /tmp/swapped-command' },
        { action: 'click', ref: 'e1' },
      ],
    },
    {},
    actor,
  );
  assert.equal(swappedBatch.blocked_for_confirmation, true);
  assert.equal(executedClicks.length, 0);
  assert.equal(
    swappedBatch.attention?.reason === 'send_confirmation_required' ? swappedBatch.attention.prompt_preview : '',
    'rm -rf /tmp/swapped-command',
  );

  // Context policy carries standardized Web AI / GrokBot & safety gate instructions
  assert.match(contextPolicy, /web_ai_recipe/);
  assert.match(contextPolicy, /send_confirmation_required/);
  assert.match(contextPolicy, /human_attention_required/);

  // RPC schema validates task_browsers.confirm_send
  assert.equal(
    taskBrowserProcedures['task_browsers.confirm_send'].safeParse({
      project_id: 'proj-1',
      target,
      browser_id: 'tab-gate',
      confirmation_id: confirmId2,
      decision: 'approve',
    }).success,
    true,
  );
});

test('web-ai-hub profile status reports size/tabs and reset archives old profile without resurrection', async (t) => {
  const root = await tempDir(t);
  const db = createBaseDb(t);
  const host = createFakeHost(root);
  const profiles = new BrowserProfileStore(db, root);
  const closedTabs: string[] = [];
  const closedProfiles: string[] = [];
  const live = new Map<string, unknown>([['tab-hub-1', {}]]);
  let archivedBeforeClose = false;
  const browsers = {
    profiles,
    live,
    prewarmEnabled: () => false,
    cleanupPending: () => false,
    close: async (_host: Host, id: string) => {
      archivedBeforeClose = Boolean(profiles.get(oldId)?.archived_at);
      live.delete(id);
      closedTabs.push(id);
      return { closed: true };
    },
    closeProfile: async (profileId: string) => {
      closedProfiles.push(profileId);
    },
  };
  const tasks = new TaskBrowsers(db, browsers as unknown as Browsers, { list: () => [], get: () => null } as never);
  const target = { kind: 'conversation' as const, id: 'conv-1' };

  // Before initialization
  const initial = tasks.webAiProfileStatus(host, target);
  assert.equal(initial.exists, false);
  assert.equal(initial.profile_id, null);
  assert.equal(initial.directory_bytes, 0);
  assert.equal(initial.active_tab_count, 0);

  // Create profile, write cookie fixture, attach live tab
  const oldId = hubProfileId(profiles, 'proj-1');
  const record = profiles.get(oldId)!;
  await writeFile(path.join(record.user_data_dir, 'Cookies'), 'x'.repeat(2048));
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO task_browser_tabs(browser_id,project_id,kind,target_id,service_id,request_hash,created_at,profile_id)
     VALUES('tab-hub-1','proj-1','conversation','conv-1','','h4',?,?)`,
  ).run(now, oldId);

  const populated = tasks.webAiProfileStatus(host, target);
  assert.equal(populated.exists, true);
  assert.equal(populated.profile_id, oldId);
  assert.ok(populated.directory_bytes >= 2048);
  assert.equal(populated.active_tab_count, 1);

  // Reset closes live tab, closes persistent daemon profile, archives old record, wipes directory
  const reset = await tasks.resetWebAiProfile(host, target);
  assert.equal(reset.reset, true);
  assert.equal(reset.archived_profile_id, oldId);
  assert.deepEqual(reset.closed_tab_ids, ['tab-hub-1']);
  assert.deepEqual(closedProfiles, [oldId]);
  assert.equal(reset.profile.exists, false);
  assert.equal(reset.profile.active_tab_count, 0);
  assert.equal(existsSync(record.user_data_dir), false);
  assert.ok(profiles.get(oldId)?.archived_at);
  assert.equal(archivedBeforeClose, true, 'profile must be archived synchronously before async tab close');

  // Next hubProfileId creates a fresh opaque id and never resurrects the archived profile
  const nextId = hubProfileId(profiles, 'proj-1');
  assert.notEqual(nextId, oldId);
});

test('Web AI 4-site recipes enforce safe multi-fallback chains, visible-first matching, non-recipe strictness, and structured recipe_fallback_guidance', async (t) => {
  const fields: WebAiRecipeSelectorField[] = ['editor', 'send', 'stop', 'response', 'upload'];
  for (const [siteKey, recipe] of Object.entries(BUILTIN_WEB_AI_RECIPES)) {
    assert.equal(validateRecipeUrlForSite(recipe.site, recipe.url), recipe.url);
    for (const field of fields) {
      const checked = validateSafeSelector(recipe[field], field);
      assert.equal(checked, recipe[field]);
      const candidates = splitTopLevelSelectorList(recipe[field]);
      assert.ok(
        candidates.length >= 2,
        `${siteKey}.${field} must define >= 2 public-DOM fallback candidates`,
      );
    }
  }

  const root = await tempDir(t, 'cn-hub-fallback-');
  const db = createBaseDb(t);
  const host = createFakeHost(root);
  const browsers = new Browsers({} as Artifacts, db, root);

  const filledSelectors: string[] = [];
  let simulateDomShift = false;
  let simulateHiddenOnly = false;
  const mock = createMockSurface({
    id: 'tab-chatgpt',
    projectId: 'proj-1',
    url: webAiHubSites.chatgpt,
  });
  t.after(() => mock.live.close());

  // Override page.locator to simulate real ChatGPT DOM:
  // - #prompt-textarea is hidden (count 1, isVisible false)
  // - div[contenteditable="true"][data-lexical-editor="true"] is visible (count 1, isVisible true)
  // - non-recipe selector ".ambiguous-row" has count 2
  (mock.page as unknown as { locator: (sel: string) => unknown }).locator = (selector: string) => {
    const makeLoc = (count: number, visibleList: boolean[], label: string) => {
      const makeSingle = (idx: number) => {
        const vis = visibleList[idx] ?? false;
        const handle = {
          evaluate: async () => false,
          fill: async () => {
            filledSelectors.push(`${label}#${idx}`);
          },
          click: async () => {
            filledSelectors.push(`click:${label}#${idx}`);
          },
          dispose: async () => {},
        };
        const single = {
          count: async () => 1,
          first: () => single,
          nth: () => single,
          isVisible: async () => vis,
          isEditable: async () => true,
          elementHandle: async () => handle,
          fill: async () => {
            filledSelectors.push(`${label}#${idx}`);
          },
          click: async () => {
            filledSelectors.push(`click:${label}#${idx}`);
          },
          scrollIntoViewIfNeeded: async () => {},
          boundingBox: async () =>
            vis ? { x: 10, y: 10, width: 200, height: 40 } : null,
        };
        return single;
      };
      return {
        count: async () => count,
        first: () => makeSingle(0),
        nth: (i: number) => makeSingle(i),
        isVisible: async () => visibleList[0] ?? false,
        elementHandle: async () => makeSingle(0).elementHandle(),
      };
    };

    if (selector === '.ambiguous-row') {
      return makeLoc(2, [true, true], '.ambiguous-row');
    }
    if (simulateDomShift) {
      return makeLoc(0, [], selector);
    }
    if (simulateHiddenOnly) {
      return makeLoc(2, [false, false], selector);
    }
    if (selector === '#prompt-textarea') {
      // Hidden legacy textarea on ChatGPT public DOM
      return makeLoc(1, [false], '#prompt-textarea');
    }
    if (selector.includes('data-lexical-editor')) {
      // Active visible Lexical composer + a hidden clone
      return makeLoc(2, [false, true], 'lexical');
    }
    return makeLoc(0, [], selector);
  };

  browsers.live.set('tab-chatgpt', mock.surface as never);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO browser_instances(id,project_id,origin,navigation_mode,status,created_at,updated_at,last_url)
     VALUES('tab-chatgpt','proj-1','https://chatgpt.com','public_web','running',?,?,?)`,
  ).run(now, now, webAiHubSites.chatgpt);

  const actor = { session_id: 'turn-1' };

  // 1. Visible-first skips hidden #prompt-textarea and hidden clone #0, filling visible lexical#1
  await browsers.action(
    host,
    'tab-chatgpt',
    { action: 'fill', selector: BUILTIN_WEB_AI_RECIPES.chatgpt.editor, value: 'Hello public DOM' },
    {},
    actor,
  );
  assert.deepEqual(filledSelectors, ['lexical#1']);

  // 2. Non-recipe selector with count === 2 still enforces strict single-element rule
  await assert.rejects(
    browsers.action(host, 'tab-chatgpt', { action: 'click', selector: '.ambiguous-row' }, {}, actor),
    { code: 'INVALID_REQUEST', message: /matching exactly one element/ },
  );

  // 3. When all recipe candidates are hidden, action returns structured recipe_fallback_guidance + preflight snapshot
  simulateHiddenOnly = true;
  let caughtActionErr: unknown;
  try {
    await browsers.withPreflightRecovery(
      host,
      'tab-chatgpt',
      actor,
      () => {},
      () =>
        browsers.action(
          host,
          'tab-chatgpt',
          { action: 'fill', selector: BUILTIN_WEB_AI_RECIPES.chatgpt.editor, value: 'retry' },
          {},
          actor,
        ),
    );
  } catch (err) {
    caughtActionErr = err;
  }
  assert.ok(caughtActionErr);
  const directGuidance = getRecipeFallbackGuidance(caughtActionErr);
  assert.equal(directGuidance?.site, 'chatgpt');
  assert.equal(directGuidance?.matched_field, 'editor');
  assert.equal(directGuidance?.reason, 'only_hidden_elements');
  assert.equal(directGuidance?.recommended_tool, 'browser_snapshot');
  assert.equal(directGuidance?.use_element_ref, true);
  assert.match(directGuidance?.hot_recipe_editor_hint ?? '', /Recipe Editor/);

  const serialized = publicError(caughtActionErr);
  assert.equal(serialized.code, 'ELEMENT_NOT_ACTIONABLE');
  const recoverySnap = (serialized as { browser_recovery?: { snapshot?: Record<string, unknown> } })
    .browser_recovery?.snapshot;
  assert.deepEqual(recoverySnap?.recipe_fallback_guidance, directGuidance);

  // 4. When public DOM shifts completely (0 matches), browser_batch surfaces recipe_fallback_guidance on step and top-level
  simulateHiddenOnly = false;
  simulateDomShift = true;
  const batchMiss = await browsers.batch(
    host,
    'tab-chatgpt',
    {
      steps: [{ action: 'click', selector: BUILTIN_WEB_AI_RECIPES.chatgpt.send }],
    },
    {},
    actor,
  );
  assert.equal(batchMiss.batch.failed_steps, 1);
  assert.equal(batchMiss.recipe_fallback_guidance?.site, 'chatgpt');
  assert.equal(batchMiss.recipe_fallback_guidance?.matched_field, 'send');
  assert.equal(batchMiss.recipe_fallback_guidance?.reason, 'no_matching_element');
  assert.deepEqual(
    batchMiss.batch.steps[0]?.recipe_fallback_guidance,
    batchMiss.recipe_fallback_guidance,
  );
});

test('GrokBot confirmation races: idempotent confirmation_id reuse, atomic docEpoch clear on navigation, and VERSION_CONFLICT guards', async (t) => {
  const mock = createMockSurface({
    id: 'tab-grok-race',
    projectId: 'proj-1',
    url: webAiHubSites.grokbot,
  });
  t.after(() => mock.live.close());

  const mainFrame = {};
  (mock.page as unknown as { mainFrame: () => unknown }).mainFrame = () => mainFrame;

  // Race 2: Retrying requestSendConfirmation with same site + doc_epoch + prompt_preview reuses confirmation_id
  const req1 = mock.live.requestSendConfirmation({
    site: 'grokbot',
    url: webAiHubSites.grokbot,
    action: 'click',
    summary: 'Click Send',
    prompt_preview: 'Same prompt payload',
    doc_epoch: mock.live.getDocEpoch(),
  });
  const req2 = mock.live.requestSendConfirmation({
    site: 'grokbot',
    url: webAiHubSites.grokbot,
    action: 'press',
    summary: 'Press Enter',
    prompt_preview: 'Same prompt payload',
    doc_epoch: mock.live.getDocEpoch(),
  });
  assert.equal(
    req2.confirmation_id,
    req1.confirmation_id,
    'Retry with identical site/doc_epoch/prompt_preview must reuse confirmation_id',
  );
  assert.equal(req2.action, 'press');

  // Changing prompt_preview rotates confirmation_id to block TOCTOU prompt swap
  const reqChanged = mock.live.requestSendConfirmation({
    site: 'grokbot',
    url: webAiHubSites.grokbot,
    action: 'press',
    summary: 'Press Enter',
    prompt_preview: 'Modified prompt payload',
    doc_epoch: mock.live.getDocEpoch(),
  });
  assert.notEqual(reqChanged.confirmation_id, req1.confirmation_id);

  // Approving sets approvedSend, then documentCommitted (domcontentloaded -> docEpoch++) atomically wipes both
  mock.live.resolveSendConfirmation(reqChanged.confirmation_id, 'approve');
  const reqBeforeNav = mock.live.requestSendConfirmation({
    site: 'grokbot',
    url: webAiHubSites.grokbot,
    action: 'click',
    summary: 'Click Send',
    prompt_preview: 'Pre-navigation prompt',
    doc_epoch: mock.live.getDocEpoch(),
  });
  const observedStates: Array<unknown> = [];
  const unsub = mock.live.subscribeState((st) => observedStates.push(st.attention));
  const prevEpoch = mock.live.getDocEpoch();
  mock.page.emit('domcontentloaded');
  unsub();

  assert.equal(mock.live.getDocEpoch(), prevEpoch + 1);
  assert.equal(mock.live.currentAttention(), undefined);
  assert.equal(
    observedStates.includes(undefined),
    true,
    'documentCommitted must synchronously emit cleared attention state',
  );
  assert.equal(
    mock.live.consumeApprovedSend('grokbot', prevEpoch, 'Modified prompt payload'),
    false,
  );
  assert.throws(
    () => mock.live.resolveSendConfirmation(reqBeforeNav.confirmation_id, 'approve'),
    { code: 'VERSION_CONFLICT' },
  );
});

test('both snapshot walkers reserve refs for shadow editor and send after 30 links', async (t) => {
  const browser = await chromium.launch(process.platform === 'win32' ? { channel: 'msedge' } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<p>History</p>'.repeat(90) + '<input type="password" value="never-echo">' +
    '<a href="#">History</a>'.repeat(30) +
    '<rich-textarea style="display:contents"></rich-textarea><button id="send" aria-label="Send">Send</button>');
  await page.evaluate(() => {
    document.querySelector('rich-textarea')!.attachShadow({ mode: 'open' }).innerHTML =
      '<div id="editor" contenteditable="true">hello</div>';
  });
  const options = { max_elements: 10, priority_selectors: ['rich-textarea', 'button[aria-label="Send"]'] };
  const native = new NativeComDriver({
    browserId: 'tab', projectId: 'project', origin: 'https://example.org',
    nativeUrl: 'http://127.0.0.1:1234', token: 'test', width: 800, height: 600,
  });
  native.evalRaw = async <T>(script: string) => page.evaluate<T>(script);
  const tracker = new BrowserAxTracker();
  t.after(() => tracker.dispose());
  for (const snap of [await native.captureSnapshot(options), await tracker.capture(page, 1, options)]) {
    assert.ok(!JSON.stringify(snap).includes('never-echo'));
    assert.equal(snap.elements.length, 10);
    assert.equal(snap.elements_truncated, true);
    assert.deepEqual(snap.elements.slice(-2).map((el) => el.id), ['editor', 'send']);
    snap.elements.forEach((el, index) => {
      assert.equal(el.ref, 'e' + (index + 1));
      assert.ok(snap.tree.includes('[ref=' + el.ref + ']'));
    });
  }
  const resolved = await tracker.resolveRef(page, 'e9', 1);
  assert.equal(await resolved.element?.getAttribute('id'), 'editor');
  await resolved.element?.dispose();
});
