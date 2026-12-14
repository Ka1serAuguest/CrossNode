import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { testBrowser } from './helpers/browser.ts';

/**
 * F1 + F2 redlines, rendered with the real workbench CSS:
 *  - a plan with no items (or no plan at all) takes 0px,
 *  - an active plan never strikes its text through and keeps at most one in-progress row,
 *  - next-step suggestions with nothing to show take 0px,
 *  - a raw `<!-- crossnode:next_steps ... -->` marker never reaches the DOM, streaming or settled,
 *  - a double click on a suggestion sends once.
 */
test('Plan panel and Next Steps are zero-footprint, marker-free and double-click safe', { timeout: 90000 }, async t => {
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
        import { conversationPlanLive } from ${JSON.stringify(source + '/lib-swarm-core.ts')};
        import { PlanCard } from ${JSON.stringify(source + '/ui-plan.tsx')};
        import { NextStepsBar } from ${JSON.stringify(source + '/ui-next-steps.tsx')};
        import { TurnTimeline } from ${JSON.stringify(source + '/ui-turn-timeline.tsx')};
        import { ChatMessage } from ${JSON.stringify(source + '/ui-conversation.tsx')};
        import ${JSON.stringify(source + '/styles.css')};
        import ${JSON.stringify(source + '/styles-theme.css')};
        import ${JSON.stringify(source + '/styles-chat.css')};
        import ${JSON.stringify(source + '/styles-redesign.css')};
        import ${JSON.stringify(source + '/styles-conversation-motion.css')};
        import ${JSON.stringify(source + '/styles-plan.css')};
        import ${JSON.stringify(source + '/styles-next-steps.css')};

        const emptyPlan = { id: 'plan-empty', sequence: 1, items: [] };
        const activePlan = {
          id: 'plan-1',
          sequence: 2,
          items: [
            { key: 'a', text: 'Read the contract', status: 'completed' },
            { key: 'b', text: 'Wire the panel', status: 'in_progress', activeText: 'Wiring the panel' },
            { key: 'c', text: 'Verify in a browser', status: 'pending' },
            { key: 'd', text: 'Drop the old box', status: 'skipped' },
          ],
        };
        const swarm = { id: 'running-swarm', status: 'active' };
        const working = conversationPlanLive(false, swarm, { swarm, members: [{ member_state: 'working' }] });
        const suggestions = [
          { id: 's1', label: 'Run the tests', prompt: 'Run the workbench tests', kind: 'send' },
          { id: 's2', label: 'Draft a commit', prompt: 'Draft a commit message', kind: 'prefill' },
        ];
        const RAW = 'Answer body.\\n\\n<!-- crossnode:next_steps ' + JSON.stringify(suggestions) + ' -->';

        window.sessionEvents = [];
        window.sendCalls = [];
        window.fetch = async (_url, init = {}) => {
          const req = JSON.parse(init.body);
          if (req.method === 'sessions.events') {
            return new Response(JSON.stringify({ ok: true, api_version: '1', request_id: req.request_id, data: [] }),
              { headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({ ok: true, api_version: '1', request_id: req.request_id, data: {} }),
            { headers: { 'Content-Type': 'application/json' } });
        };

        function Harness() {
          const streamingOutput = {
            version: 1,
            messages: [{ id: 'm1', text: RAW, channel: 'answer', status: 'streaming', basis: 'protocol', event_sequence: 1 }],
            final_message_id: null,
            status: 'streaming',
            truncated: false,
          };
          const settledOutput = {
            version: 1,
            messages: [{ id: 'm1', text: RAW, channel: 'answer', status: 'complete', basis: 'protocol', event_sequence: 1 }],
            final_message_id: 'm1',
            status: 'completed',
            truncated: false,
          };
          return (
            <div className="chat-page" style={{ padding: 24, maxWidth: 760 }}>
              <div id="plan-empty"><PlanCard plan={emptyPlan} live /></div>
              <div id="plan-null"><PlanCard plan={null} live={false} /></div>
              <div id="plan-active"><PlanCard plan={activePlan} live /></div>
              <div id="plan-overview"><PlanCard plan={activePlan} live variant="overview" /></div>
              <div id="swarm-overview"><PlanCard plan={activePlan} live={working} variant="overview" /></div>
              <div id="plan-overview-empty"><PlanCard plan={emptyPlan} live variant="overview" /></div>
              <div id="next-empty">
                <NextStepsBar turnId="t1" suggestions={[]} onSend={() => {}} onPrefill={() => {}} />
              </div>
              <div id="next-active">
                <NextStepsBar
                  turnId="t1"
                  suggestions={suggestions}
                  onSend={async (prompt) => {
                    window.sendCalls.push(prompt);
                    await new Promise((resolve) => setTimeout(resolve, 40));
                    return true;
                  }}
                  onPrefill={() => {}}
                />
              </div>
              <div id="timeline-streaming">
                <TurnTimeline
                  element={<ChatMessage role="agent" who="MiniMax" hideHeader text="" assistantOutput={streamingOutput} streaming pending />}
                  parts={[{ kind: 'reply', text: '', output: streamingOutput }]}
                  projectId="proj-1"
                  execution={{ provider: 'minimax', sessionId: 'sess-leak-stream', live: true }}
                  renderInput={() => null}
                  onQuestionChanged={() => {}}
                />
              </div>
              <div id="timeline-settled">
                <TurnTimeline
                  element={<ChatMessage role="agent" who="MiniMax" hideHeader text="" assistantOutput={settledOutput} />}
                  parts={[{ kind: 'reply', text: '', output: settledOutput }]}
                  projectId="proj-1"
                  execution={{ provider: 'minimax', sessionId: 'sess-leak-settled', live: false }}
                  renderInput={() => null}
                  onQuestionChanged={() => {}}
                />
              </div>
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

  // F1 — zero intrusion: no items, no box at all.
  assert.equal(await page.locator('#plan-empty').innerHTML(), '', 'a plan with no items renders nothing');
  assert.equal(await page.locator('#plan-null').innerHTML(), '', 'a missing plan renders nothing');
  assert.equal((await page.locator('#plan-empty').boundingBox())?.height ?? 0, 0, 'an empty plan takes 0px');

  // F1 — an active plan keeps one running row, shows skipped rows, and never strikes text through.
  await page.locator('#plan-active .turn-plan').waitFor();
  assert.equal(await page.locator('#plan-active .turn-plan-item').count(), 4);
  assert.equal(await page.locator('#plan-active .turn-plan-item[data-status="in_progress"]').count(), 1, 'at most one row runs');
  assert.equal(await page.locator('#plan-active .turn-plan-item[data-status="skipped"]').count(), 1, 'a skipped row is its own state');
  const struck = await page.locator('#plan-active .turn-plan, #plan-active .turn-plan *').evaluateAll(elements =>
    elements.filter(element => getComputedStyle(element).textDecorationLine.includes('line-through')).length);
  assert.equal(struck, 0, 'plan text is never struck through');

  // Overview variant: the right-sidebar list, with no collapsible head, and still 0px without items.
  await page.locator('#plan-overview .turn-plan').waitFor();
  assert.equal(await page.locator('#plan-overview .turn-plan-item').count(), 4);
  assert.equal(await page.locator('#plan-overview .turn-plan-head').count(), 0, 'the overview variant has no collapsible head');
  assert.equal(await page.locator('#plan-overview-empty').innerHTML(), '', 'no steps renders nothing in the overview either');
  assert.equal((await page.locator('#plan-overview-empty').boundingBox())?.height ?? 0, 0, 'and it takes 0px');

  const swarmPlan = page.locator('#swarm-overview');
  assert.equal(await swarmPlan.locator('.turn-plan-item[data-status="in_progress"]').count(), 1);
  assert.equal(await swarmPlan.locator('.turn-plan-item[data-status="interrupted"]').count(), 0);
  assert.doesNotMatch(await swarmPlan.innerText(), /已停止|Stopped/);

  // F2 — zero forced: nothing to suggest, nothing rendered.
  assert.equal(await page.locator('#next-empty').innerHTML(), '', 'no suggestions renders nothing');
  assert.equal((await page.locator('#next-empty').boundingBox())?.height ?? 0, 0, 'an empty suggestion bar takes 0px');

  // F2 — chips render and the lock turns a double click into one send.
  await page.locator('#next-active .chat-next-step-send').first().waitFor();
  assert.equal(await page.locator('#next-active .chat-next-step-pill').count(), 2);
  await page.locator('#next-active .chat-next-step-send').first().dblclick();
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => (window as any).sendCalls.length), 1, 'a double click sends once');

  // F2 — zero leak, streaming and settled.
  await page.locator('#timeline-streaming .timeline-message').waitFor();
  await page.locator('#timeline-settled .timeline-message').waitFor();
  const streaming = await page.locator('#timeline-streaming').innerText();
  const settled = await page.locator('#timeline-settled').innerText();
  assert.match(streaming, /Answer body\./);
  assert.match(settled, /Answer body\./);
  const html = await page.content();
  assert.ok(!html.includes('crossnode:next_steps'), 'the raw control marker never reaches the DOM');
  assert.ok(!html.includes('<!--'), 'no HTML comment survives rendering');

  assert.deepEqual(errors, []);
});

test('the right-sidebar Overview shows a plan only while it has steps, next to the auto-compact threshold', () => {
  const overview = readFileSync(new URL('../packages/workbench/src/ui-overview-pane.tsx', import.meta.url), 'utf8');
  assert.match(overview, /host\?\.plan && host\.plan\.items\.length > 0/, 'no steps, no section at all');
  assert.match(overview, /<PlanCard plan=\{host\.plan\} live=\{host\.planLive \?\? Boolean\(host\.active\)\} variant="overview" \/>/);
  assert.match(overview, /overview-autocompact/, 'the threshold control sits with the Context section');
  assert.match(overview, /AUTO_COMPACT_MIN_TOKENS = 16_000/, 'bounds mirror the coordinator schema');
  assert.match(overview, /AUTO_COMPACT_MAX_TOKENS = 2_000_000/);
  assert.match(overview, /auto_compact/, 'the control persists runtime_options.auto_compact');

  const detail = readFileSync(new URL('../packages/workbench/src/sessions/ConversationDetail.tsx', import.meta.url), 'utf8');
  assert.match(detail, /const planLive = conversationPlanLive\(/);
  assert.match(detail, /plan: overviewPlan/, 'the chat feeds the live plan into the sidebar');
  assert.match(detail, /autoCompact: overviewAutoCompact/);
  assert.match(detail, /auto_compact: next/, 'the saver writes the same runtime option as /auto_compact');
});
