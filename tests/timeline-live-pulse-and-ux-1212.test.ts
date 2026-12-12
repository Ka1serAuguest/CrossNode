import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { testBrowser } from './helpers/browser.ts';

/**
 * D1: the MiniMax streaming UX that broke in the field.
 *  - the thinking fold is a real button from the first chunk and stays open across 10 rapid
 *    live updates (its state is owned by the timeline, not by a component that remounts),
 *  - a tool arriving mid-stream keeps the block and the opened thought open instead of
 *    snapping them shut (the canonical v0.3.1 "thought joins its operations" shape),
 *  - commentary emitted after a structural event starts a new paragraph,
 *  - an active turn shows a live pulse (running tools + latest thought) instead of dead air.
 */
test('MiniMax live thinking stays clickable and open across rapid updates, with paragraph breaks and a live pulse', { timeout: 180000 }, async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const source = path.resolve('packages/workbench/src').replaceAll('\\', '/');
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
        import React, { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { TurnTimeline } from ${JSON.stringify(source + '/ui-turn-timeline.tsx')};
        import { ChatMessage } from ${JSON.stringify(source + '/ui-conversation.tsx')};
        import {
          appendLiveStreamDelta,
          markLiveStreamBoundary,
          useLiveStreamText,
        } from ${JSON.stringify(source + '/lib-live-stream.ts')};
        import ${JSON.stringify(source + '/styles.css')};
        import ${JSON.stringify(source + '/styles-theme.css')};
        import ${JSON.stringify(source + '/styles-chat.css')};
        import ${JSON.stringify(source + '/styles-redesign.css')};
        import ${JSON.stringify(source + '/styles-conversation-motion.css')};
        import ${JSON.stringify(source + '/styles-step-detail.css')};

        window.sessionEvents = [];
        window.__live = { appendLiveStreamDelta, markLiveStreamBoundary };
        window.fetch = async (_url, init = {}) => {
          const req = JSON.parse(init.body);
          if (req.method === 'sessions.events') {
            const after = req.params.after ?? 0;
            const batch = window.sessionEvents.filter(event => event.sequence > after);
            return new Response(JSON.stringify({ ok: true, api_version: '1', request_id: req.request_id, data: batch }),
              { headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({ ok: true, api_version: '1', request_id: req.request_id, data: {} }),
            { headers: { 'Content-Type': 'application/json' } });
        };

        function LiveProbe({ id, sessionId, base }) {
          const text = useLiveStreamText(sessionId, 'm-' + id, base, true);
          return <pre id={id}>{text}</pre>;
        }

        function Harness() {
          const [rev, setRev] = useState(0);
          const push = (event) => {
            window.sessionEvents = [...window.sessionEvents, { sequence: window.sessionEvents.length + 1, ...event }];
            setRev(value => value + 1);
          };
          window.pushThought = (n) => push({
            kind: 'native.event',
            payload: { native: { method: 'session/update', params: { sessionId: 'mm-1', update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: (n === 1 ? '' : ' ') + 'beat ' + n + '.' },
            } } } },
          });
          window.pushTool = () => push({
            kind: 'native.event',
            payload: { native: { method: 'session/update', params: { sessionId: 'mm-1', update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-1',
              name: 'Read',
              title: 'Read README.md',
              status: 'in_progress',
              rawInput: { path: 'README.md' },
            } } } },
          });
          const output = { version: 1, messages: [], final_message_id: null, status: 'streaming', truncated: false };
          return (
            <div className="chat-page" style={{ padding: 24, maxWidth: 760 }} data-rev={rev}>
              <LiveProbe id="live-a" sessionId="sess-a" base="First beat." />
              <LiveProbe id="live-b" sessionId="sess-b" base="Alpha." />
              <LiveProbe id="live-c" sessionId="sess-c" base="Gamma." />
              <TurnTimeline
                element={<ChatMessage role="agent" who="MiniMax" hideHeader text="" assistantOutput={output} streaming pending />}
                parts={[{ kind: 'reply', text: '', output }]}
                projectId="proj-1"
                execution={{ provider: 'minimax', sessionId: 'sess-mm', live: true }}
                renderInput={() => null}
                onQuestionChanged={() => {}}
              />
            </div>
          );
        }
        createRoot(document.getElementById('root')).render(<Harness />);
      `,
    },
    bundle: true,
    write: false,
    outdir: 'memory',
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    loader: { '.png': 'empty', '.jpg': 'empty', '.webp': 'empty', '.mp4': 'empty', '.svg': 'empty', '.woff': 'empty', '.woff2': 'empty' },
  });
  const js = bundle.outputFiles.find(file => file.path.endsWith('.js'))?.contents ?? bundle.outputFiles[0].contents;
  const css = bundle.outputFiles.find(file => file.path.endsWith('.css'))?.contents ?? '';
  const server = createServer((req, res) => {
    if (req.url === '/app.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(js);
    } else if (req.url === '/app.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(css);
    } else {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><html data-locale="zh-CN"><head><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));

  const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + (server.address() as { port: number }).port);

  // 1. Commentary after a structural event starts a new paragraph; an existing break is never doubled.
  await page.evaluate(() => {
    const live = (window as any).__live;
    live.appendLiveStreamDelta('sess-a', ' Still first.');
    live.markLiveStreamBoundary('sess-a');
    live.appendLiveStreamDelta('sess-a', 'Second beat.');
    live.appendLiveStreamDelta('sess-b', ' tail');
    live.markLiveStreamBoundary('sess-b');
    live.appendLiveStreamDelta('sess-b', '\n\nBeta.');
    live.appendLiveStreamDelta('sess-c', ' tail\n\n');
    live.markLiveStreamBoundary('sess-c');
    live.appendLiveStreamDelta('sess-c', 'Delta.');
  });
  await page.waitForFunction(() => (document.getElementById('live-a')?.textContent ?? '').includes('Second beat.'));
  assert.equal(await page.locator('#live-a').textContent(), 'First beat. Still first.\n\nSecond beat.', 'a beat after a tool call starts a new paragraph');
  assert.equal(await page.locator('#live-b').textContent(), 'Alpha. tail\n\nBeta.', 'a chunk that already opens a paragraph is not broken twice');
  assert.equal(await page.locator('#live-c').textContent(), 'Gamma. tail\n\nDelta.', 'an existing blank line is not doubled');

  // 2. The fold is a real button from the very first chunk, and one click opens it.
  await page.evaluate(() => (window as any).pushThought(1));
  await page.locator('.timeline-thinking[data-active="1"]').waitFor();
  await page.locator('.timeline-thinking-toggle').click();
  assert.equal(await page.locator('.timeline-thinking').getAttribute('data-open'), '1', 'the fold opens on the first click');

  // 3. Nine more rapid live updates: the reader's open fold survives every one of them.
  for (let n = 2; n <= 10; n++) {
    await page.evaluate((index: number) => (window as any).pushThought(index), n);
    await page.waitForFunction(
      (index: number) => (document.querySelector('.timeline-thinking-body')?.textContent ?? '').includes('beat ' + index + '.'),
      n,
    );
    assert.equal(
      await page.locator('.timeline-thinking').getAttribute('data-open'),
      '1',
      'the fold stays open across live update ' + n,
    );
  }
  assert.equal(await page.locator('.timeline-thinking-toggle').getAttribute('aria-expanded'), 'true');

  // 4. A tool joins the block: canonical shape, and nothing the reader opened snaps shut.
  await page.evaluate(() => (window as any).pushTool());
  await page.locator('.turn-steps').waitFor();
  assert.equal(await page.locator('.timeline-thinking').count(), 0, 'the thought joins its operations in one work block');
  assert.equal(await page.locator('.turn-steps').getAttribute('data-open'), '1', 'the block stays open for the reader');
  assert.equal(
    await page.locator('.step[data-kind="thinking"] .step-detail').count(),
    1,
    'the opened thought keeps its full text inside the block',
  );

  // 5. An active turn shows what is running instead of dead air.
  await page.locator('.timeline-live-pulse').waitFor();
  assert.ok(await page.locator('.timeline-live-pill').count() >= 1, 'running tools show as live pills');
  assert.equal(await page.locator('.timeline-live-thought').count(), 1, 'the latest thought stays visible in the pulse');

  assert.deepEqual(errors, []);
});
