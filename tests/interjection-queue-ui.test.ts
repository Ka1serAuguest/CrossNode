import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import {
  alternateDeliveryMode,
  createComposerKeys,
  shouldEditLastQueued,
} from '../packages/workbench/src/lib-composer-keys.ts';
import { getLocale, setLocale } from '../packages/workbench/src/lib-i18n.ts';

/** Deterministic clock so IME post-composition settle windows are exact. */
function manualClock(start = 0) {
  let value = start;
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms;
    },
  };
}

const readSource = (relative: string) => fs.readFileSync(path.resolve(relative), 'utf8');

const composerSource = readSource('packages/workbench/src/ui-conversation.tsx');
const queueSource = readSource('packages/workbench/src/ui-conversation-interjections.tsx');
const queueStyles = readSource('packages/workbench/src/styles-conversation-interjections.css');
const detailSource = readSource('packages/workbench/src/sessions/ConversationDetail.tsx');

/** Load `ui-conversation-interjections.tsx` in Node by stubbing CSS/media and sharing live React + i18n. */
let cachedInterjectionsMod: Promise<any> | null = null;
function loadInterjectionsModule() {
  if (cachedInterjectionsMod) return cachedInterjectionsMod;
  cachedInterjectionsMod = (async () => {
    const reactUrl = import.meta.resolve('react');
    const reactDomUrl = import.meta.resolve('react-dom');
    const jsxRuntimeUrl = import.meta.resolve('react/jsx-runtime');
    const i18nUrl = pathToFileURL(path.resolve('packages/workbench/src/lib-i18n.ts')).href;
    const result = await build({
      entryPoints: [path.resolve('packages/workbench/src/ui-conversation-interjections.tsx')],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      plugins: [
        {
          name: 'test-stubs',
          setup(b) {
            b.onResolve({ filter: /^react$/ }, () => ({ path: reactUrl, external: true }));
            b.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomUrl, external: true }));
            b.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: jsxRuntimeUrl, external: true }));
            b.onResolve({ filter: /lib-i18n\.ts$/ }, () => ({ path: i18nUrl, external: true }));
            b.onResolve({ filter: /\.(css|mp4|jpg|jpeg|webp|png|svg)$/ }, (args) => ({
              path: args.path,
              namespace: 'stub-asset',
            }));
            b.onLoad({ filter: /.*/, namespace: 'stub-asset' }, () => ({
              contents: 'export default "";',
              loader: 'js',
            }));
            b.onResolve({ filter: /ui-avatar\.tsx$/ }, (args) => ({
              path: args.path,
              namespace: 'stub-avatar',
            }));
            b.onLoad({ filter: /.*/, namespace: 'stub-avatar' }, () => ({
              contents: 'export function Pebble() { return null; }',
              loader: 'js',
            }));
            b.onResolve({ filter: /ui-conversation\.tsx$/ }, (args) => ({
              path: args.path,
              namespace: 'stub-chat-message',
            }));
            b.onLoad({ filter: /.*/, namespace: 'stub-chat-message' }, () => ({
              contents: `import { jsx } from 'react/jsx-runtime';
export function ChatMessage({ text, attachments }) {
  return jsx('div', { 'data-mock-chat-message': '1', children: [text, attachments] });
}`,
              loader: 'js',
            }));
            b.onResolve({ filter: /ui-chat-attachments\.tsx$/ }, (args) => ({
              path: args.path,
              namespace: 'stub-attachments',
            }));
            b.onLoad({ filter: /.*/, namespace: 'stub-attachments' }, () => ({
              contents: `import { jsx } from 'react/jsx-runtime';
export function MessageAttachments({ attachments }) {
  return jsx('div', { 'data-mock-attachments': String(attachments?.length ?? 0) });
}`,
              loader: 'js',
            }));
          },
        },
      ],
    });
    const code = result.outputFiles[0].text;
    const dataUrl = 'data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64');
    return import(dataUrl);
  })();
  return cachedInterjectionsMod;
}

const makeInterjection = (overrides: Record<string, unknown> = {}) => ({
  id: 'ij-1',
  sequence: 1,
  conversation_id: 'conv-1',
  branch_id: 'branch-1',
  target_session_id: 'sess-1',
  delivered_session_id: null,
  status: 'queued',
  delivery: 'next_turn',
  text: 'Please also check the tests',
  attachments: [],
  created_at: '2026-12-10T10:00:00.000Z',
  updated_at: '2026-12-10T10:00:00.000Z',
  native_message_id: null,
  error: null,
  ...overrides,
});

test('composer keys: Enter sends once and repeat is ignored', () => {
  const keys = createComposerKeys(manualClock().now);
  assert.equal(keys.keyDown({ key: 'Enter' }), 'send');
  assert.equal(keys.keyDown({ key: 'Enter', repeat: true }), 'ignore');
  assert.equal(keys.keyDown({ key: 'a' }), 'native');
  assert.equal(keys.keyDown({ key: 'Escape' }), 'native');
});

test('composer keys: Shift+Enter stays native even with altEnter and arrowUp enabled', () => {
  const keys = createComposerKeys(manualClock().now, { altEnter: true, arrowUp: true });
  assert.equal(keys.keyDown({ key: 'Enter', shiftKey: true }), 'native');
  assert.equal(keys.keyDown({ key: 'Enter', shiftKey: true, altKey: true }), 'native');
  assert.equal(keys.keyDown({ key: 'Enter', shiftKey: true, repeat: true }), 'native');
});

test('composer keys: Alt+Enter triggers alt-send only when opted in and ignores repeat', () => {
  const off = createComposerKeys(manualClock().now);
  assert.equal(off.keyDown({ key: 'Enter', altKey: true }), 'native');

  const on = createComposerKeys(manualClock().now, { altEnter: true });
  assert.equal(on.keyDown({ key: 'Enter', altKey: true }), 'alt-send');
  assert.equal(on.keyDown({ key: 'Enter', altKey: true, repeat: true }), 'ignore');
});

test('composer keys: unmodified ArrowUp triggers edit-last only when opted in', () => {
  const off = createComposerKeys(manualClock().now, { altEnter: true });
  assert.equal(off.keyDown({ key: 'ArrowUp' }), 'native');

  const on = createComposerKeys(manualClock().now, { arrowUp: true });
  assert.equal(on.keyDown({ key: 'ArrowUp' }), 'edit-last');
  assert.equal(on.keyDown({ key: 'ArrowUp', shiftKey: true }), 'native');
  assert.equal(on.keyDown({ key: 'ArrowUp', altKey: true }), 'native');
  assert.equal(on.keyDown({ key: 'ArrowUp', ctrlKey: true }), 'native');
  assert.equal(on.keyDown({ key: 'ArrowUp', metaKey: true }), 'native');
  assert.equal(on.keyDown({ key: 'ArrowUp', repeat: true }), 'native');
});

test('composer keys: IME composition guards Enter, Alt+Enter, and ArrowUp', () => {
  const time = manualClock();
  const keys = createComposerKeys(time.now, { altEnter: true, arrowUp: true });

  keys.compositionStart();
  assert.equal(keys.keyDown({ key: 'Enter' }), 'native');
  assert.equal(keys.keyDown({ key: 'Enter', altKey: true }), 'native');
  assert.equal(keys.keyDown({ key: 'ArrowUp' }), 'native');
  keys.compositionEnd();

  // Post-composition settle window blocks accidental confirm Enter / Alt+Enter.
  assert.equal(keys.keyDown({ key: 'Enter' }), 'ignore');
  assert.equal(keys.keyDown({ key: 'Enter', altKey: true }), 'ignore');
  assert.equal(keys.keyDown({ key: 'Enter', isComposing: true }), 'native');
  assert.equal(keys.keyDown({ key: 'Enter', keyCode: 229 }), 'native');
  assert.equal(keys.keyDown({ key: 'ArrowUp', isComposing: true }), 'native');
  assert.equal(keys.keyDown({ key: 'ArrowUp', keyCode: 229 }), 'native');

  // KeyUp clears the settle guard immediately so the next Enter sends.
  keys.keyUp({ key: 'Enter' });
  assert.equal(keys.keyDown({ key: 'Enter' }), 'send');
  assert.equal(keys.keyDown({ key: 'Enter', altKey: true }), 'alt-send');

  // After a fresh compositionEnd, waiting 80ms also releases the guard.
  keys.compositionStart();
  keys.compositionEnd();
  assert.equal(keys.keyDown({ key: 'Enter' }), 'ignore');
  time.advance(80);
  assert.equal(keys.keyDown({ key: 'Enter' }), 'send');

  // Reset drops a stuck composition cleanly.
  keys.compositionStart();
  assert.equal(keys.keyDown({ key: 'Enter' }), 'native');
  keys.reset();
  assert.equal(keys.keyDown({ key: 'Enter' }), 'send');
});

test('composer key helpers alternate delivery modes and gate ArrowUp edit on empty composer', () => {
  assert.equal(alternateDeliveryMode('queue'), 'steer');
  assert.equal(alternateDeliveryMode('auto'), 'steer');
  assert.equal(alternateDeliveryMode('steer'), 'queue');

  assert.equal(shouldEditLastQueued({ action: 'edit-last', isEmpty: true, hasHandler: true }), true);
  assert.equal(shouldEditLastQueued({ action: 'edit-last', isEmpty: false, hasHandler: true }), false);
  assert.equal(shouldEditLastQueued({ action: 'edit-last', isEmpty: true, hasHandler: false }), false);
  assert.equal(shouldEditLastQueued({ action: 'send', isEmpty: true, hasHandler: true }), false);
});

test('interjection helpers distinguish edit-paused (EDITING) labels in Chinese and English', async () => {
  const mod = await loadInterjectionsModule();
  const prevLocale = getLocale();
  try {
    const editingItem = makeInterjection({
      status: 'paused',
      error: { code: 'EDITING', message: 'Editing queued input.' },
    });
    const pausedItem = makeInterjection({
      status: 'paused',
      error: { code: 'COORDINATOR_RESTARTED', message: 'Queued input is paused after restart.' },
    });
    const queuedItem = makeInterjection({ status: 'queued' });
    const deliveredCurrent = makeInterjection({ status: 'accepted', delivery: 'current_turn' });
    const deliveredNext = makeInterjection({ status: 'accepted', delivery: 'next_turn' });

    assert.equal(mod.isEditPausedInterjection(editingItem), true);
    assert.equal(mod.isEditPausedInterjection(pausedItem), false);
    assert.equal(mod.isEditPausedInterjection(queuedItem), false);

    assert.equal(mod.interjectionErrorText(editingItem), '');
    assert.equal(mod.interjectionErrorText(pausedItem), 'Queued input is paused after restart.');

    setLocale('zh-CN');
    assert.equal(mod.interjectionLabel(editingItem), '正在编辑');
    assert.equal(mod.interjectionLabel(pausedItem), '已暂停');
    assert.equal(mod.interjectionLabel(queuedItem), '等待当前回复结束');
    assert.equal(mod.interjectionLabel(deliveredCurrent), '已送入当前回合');
    assert.equal(mod.interjectionLabel(deliveredNext), '已开始下一回合');

    setLocale('en');
    assert.equal(mod.interjectionLabel(editingItem), 'Editing');
    assert.equal(mod.interjectionLabel(pausedItem), 'Paused');
    assert.equal(mod.interjectionLabel(queuedItem), 'Waiting for current reply');
    assert.equal(mod.interjectionLabel(deliveredCurrent), 'Delivered to current turn');
    assert.equal(mod.interjectionLabel(deliveredNext), 'Next turn started');

    assert.equal(mod.isInterjectionEditable(queuedItem), true);
    assert.equal(mod.isInterjectionEditable(pausedItem), true);
    assert.equal(mod.isInterjectionEditable(makeInterjection({ status: 'dispatching' })), false);
    assert.equal(mod.isInterjectionEditable(deliveredCurrent), false);

    assert.equal(
      mod.findLastEditableInterjection([
        makeInterjection({ id: 'ij-1', status: 'queued' }),
        makeInterjection({ id: 'ij-2', status: 'paused' }),
        makeInterjection({ id: 'ij-3', status: 'dispatching' }),
      ])?.id,
      'ij-2',
    );
    assert.equal(
      mod.findLastEditableInterjection([
        makeInterjection({ id: 'ij-3', status: 'dispatching' }),
      ]),
      undefined,
    );
  } finally {
    setLocale(prevLocale);
  }
});

test('InterjectionQueue renders send-now, pause/resume, edit, cancel, unknown check, and editing state', async () => {
  const mod = await loadInterjectionsModule();
  const prevLocale = getLocale();
  try {
    setLocale('en');
    const html = renderToStaticMarkup(
      createElement(mod.ConversationInterjections, {
        compact: true,
        projectId: 'proj-1',
        items: [
          makeInterjection({ id: 'ij-q', status: 'queued', text: 'Queued item' }),
          makeInterjection({
            id: 'ij-edit',
            status: 'paused',
            text: 'Being edited',
            error: { code: 'EDITING', message: 'Editing queued input.' },
          }),
          makeInterjection({
            id: 'ij-u',
            status: 'unknown',
            text: 'Unconfirmed item',
          }),
          makeInterjection({
            id: 'ij-acc',
            status: 'accepted',
            delivery: 'next_turn',
            delivered_session_id: 'sess-9',
            text: 'Delivered next turn',
          }),
        ],
        onCancel: () => {},
        onResume: () => {},
        onReload: () => {},
        onPause: async () => 'ok',
        onEdit: async () => 'ok',
        onSendNow: () => {},
      }),
    );

    assert.ok(html.includes('interjection-queue'));
    assert.ok(html.includes('data-status="queued"'));
    assert.ok(html.includes('data-editing="1"'));
    assert.ok(html.includes('Editing'));
    assert.ok(!html.includes('Editing queued input.'));
    assert.ok(html.includes('interjection-queue-icon-steer'));
    assert.ok(html.includes('Pause this queued message'));
    assert.ok(html.includes('Edit this queued message'));
    assert.ok(html.includes('Cancel this queued message'));
    assert.ok(html.includes('Continue sending'));
    assert.ok(html.includes('Check status'));
    assert.ok(html.includes('Execution records'));
  } finally {
    setLocale(prevLocale);
  }
});

test('ChatComposer and ConversationDetail wire deliveryMode, ArrowUp edit, and preserve Swarm/backend safeguards', () => {
  // ChatComposer opt-in keys, optional deliveryMode, and split circular send + steer actions
  assert.ok(composerSource.includes(`createComposerKeys(undefined, { altEnter: true, arrowUp: true })`));
  assert.ok(composerSource.includes(`deliveryMode?: DeliveryMode`));
  assert.ok(composerSource.includes(`activeSendBehavior?: DeliveryMode`));
  assert.ok(composerSource.includes(`onEditLastQueued?: () => void`));
  assert.match(composerSource, /action === ['"]native['"] \|\| \(action === ['"]alt-send['"] && !alternateMode\)/);
  assert.ok(composerSource.includes(`className="chat-send-split"`));
  assert.ok(composerSource.includes(`icon={activeSendBehavior === 'steer' ? 'send' : 'bolt'}`));
  assert.ok(composerSource.includes(`void submit(primaryMode)`));
  assert.ok(composerSource.includes(`void submit(alternateMode)`));

  // InterjectionQueue source exports and editor UI
  assert.ok(queueSource.includes(`export type QueuedActionOutcome`));
  assert.ok(queueSource.includes(`export type QueuedEditInput`));
  assert.ok(queueSource.includes(`QueuedEditor`));
  assert.ok(queueSource.includes(`interjection-queue-editor`));

  // ConversationDetail wires pause, edit, resume, send_now (interrupt_if_unsteerable: true),
  // plain steer with interrupt_if_unsteerable: false, and keeps Swarm delivery logic intact.
  assert.ok(detailSource.includes(`'conversations.interjection.pause'`));
  assert.ok(detailSource.includes(`'conversations.interjection.edit'`));
  assert.ok(detailSource.includes(`'conversations.interjection.resume'`));
  assert.ok(detailSource.includes(`'conversations.interjection.send_now'`));
  assert.ok(!detailSource.includes(`interrupt_if_unsteerable: true`));
  assert.ok(detailSource.includes(`interrupt_if_unsteerable: false`));
  assert.ok(detailSource.includes(`activeSendBehavior="queue"`));
  assert.ok(detailSource.includes(`onEditLastQueued={!editing && lastEditableQueued ? editLastQueued : undefined}`));
  assert.ok(detailSource.includes(`PendingSwarmSend`));
  assert.ok(detailSource.includes(`classifySwarmSnapshotDelivery`));

  // CSS guards animations behind prefers-reduced-motion and shows quick buttons on touch/narrow screens.
  assert.ok(queueStyles.includes(`prefers-reduced-motion: no-preference`));
  assert.ok(queueStyles.includes(`prefers-reduced-motion: reduce`));
  assert.ok(queueStyles.includes(`@media (hover: none), (max-width: 720px)`));
  assert.ok(queueStyles.includes(`.chat-send-split`));
});
