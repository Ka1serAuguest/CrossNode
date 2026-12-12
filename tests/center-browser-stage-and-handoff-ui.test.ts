import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_SPLIT_TABS,
  WEB_AI_HUB_PROFILE,
  WEB_AI_SITES,
  defaultCenterStagePreference,
  extractSendConfirmation,
  formatProfileBytes,
  isBuiltInWebAiSite,
  isWebAiHubTab,
  matchWebAiSiteId,
  matchesWebAiSite,
  normalizeCustomWebAiSite,
  parseCenterStagePreference,
  resolveSplitTabs,
  splitTabsWithFocus,
  toggleSplitTab,
  urlHost,
  webAiHubOpenParams,
  webAiSiteStatus,
} from '../packages/workbench/src/lib-center-stage.ts';

/** D3: Center Stage browser, SoM persistence, Web AI Hub shortcuts and the GrokBot send gate. */

const panelSource = readFileSync(new URL('../packages/workbench/src/ui-center-stage.tsx', import.meta.url), 'utf8');
const schema = JSON.stringify(
  JSON.parse(readFileSync(new URL('../packages/contracts/generated/management-api.schema.json', import.meta.url), 'utf8')),
);

test('the four built-in Web AI shortcuts resolve their hosts and pin the logged-in hub profile', () => {
  assert.deepEqual(WEB_AI_SITES.map(site => site.id), ['grok', 'chatgpt', 'gemini', 'flow']);
  for (const site of WEB_AI_SITES) {
    assert.equal(isBuiltInWebAiSite(site), true);
    assert.deepEqual(webAiHubOpenParams(site), { profile_mode: 'named', profile_id: WEB_AI_HUB_PROFILE });
    assert.equal(matchWebAiSiteId(site.url), site.id, site.id + ' resolves from its own URL');
  }
  assert.equal(urlHost('https://www.grok.com/chat'), 'grok.com');
  assert.equal(urlHost('not a url'), '');
  assert.equal(matchWebAiSiteId('https://chatgpt.com/c/abc'), 'chatgpt');
  assert.equal(matchWebAiSiteId('https://example.com'), null);
  const custom = normalizeCustomWebAiSite({ label: 'Docs', url: 'docs.example.com' });
  assert.ok(custom);
  assert.equal(custom.id, 'custom:docs.example.com');
  assert.equal(isBuiltInWebAiSite(custom), false);
  assert.equal(webAiHubOpenParams(custom), null, 'a custom site never borrows the logged-in hub profile');
  assert.equal(normalizeCustomWebAiSite({ url: 'javascript:alert(1)' }), null);
  assert.equal(normalizeCustomWebAiSite({ url: 'localhost' }), null);
});

test('only tabs on the persistent hub profile can be reused', () => {
  assert.equal(isWebAiHubTab({ profile_name: WEB_AI_HUB_PROFILE, persistent: true }, new Set()), true);
  assert.equal(isWebAiHubTab({ profile_name: WEB_AI_HUB_PROFILE, persistent: false }, new Set()), false);
  assert.equal(isWebAiHubTab({ profile_name: 'other', persistent: true }, new Set()), false);
  assert.equal(isWebAiHubTab({ profile_id: 'p-1' }, new Set(['p-1'])), true, 'older builds only report the id');
  assert.equal(isWebAiHubTab({ profile_id: 'p-2' }, new Set(['p-1'])), false);
});

test('a site is live only while a real tab is open, and attention always wins', () => {
  const site = WEB_AI_SITES[0]!;
  assert.equal(webAiSiteStatus(site, { tabs: [] }), 'idle');
  assert.equal(webAiSiteStatus(site, { tabs: [{ browser_id: 'b1', url: site.url, status: 'open' }] }), 'live');
  assert.equal(
    webAiSiteStatus(site, { tabs: [{ browser_id: 'b1', url: site.url, status: 'open', human_attention_required: true }] }),
    'attention',
  );
  assert.equal(webAiSiteStatus(site, { tabs: [], pendingUrls: [site.url] }), 'opening');
});

test('split monitoring keeps live tabs, the focused page and the grid limit', () => {
  assert.equal(MAX_SPLIT_TABS, 4);
  assert.deepEqual(resolveSplitTabs(['a', 'gone'], ['a', 'b', 'c']), ['a']);
  assert.deepEqual(resolveSplitTabs([], ['a', 'b', 'c']), ['a', 'b'], 'an empty grid falls back to the first two');
  assert.deepEqual(resolveSplitTabs(['a'], ['a', 'b', 'c'], 1), ['a']);
  assert.deepEqual(splitTabsWithFocus(['a', 'b', 'c', 'd', 'e'], 'e'), ['a', 'b', 'c', 'e'], 'the page in view never drops out');
  assert.deepEqual(toggleSplitTab(['a'], 'b', ['a', 'b']), ['a', 'b']);
  assert.deepEqual(toggleSplitTab(['a', 'b'], 'a', ['a', 'b']), ['b']);
});

test('the SoM preference round-trips and defaults to on', () => {
  const fallback = defaultCenterStagePreference();
  assert.equal(fallback.som, true);
  assert.deepEqual(parseCenterStagePreference(null), fallback);
  assert.deepEqual(parseCenterStagePreference('not json'), fallback);
  const saved = parseCenterStagePreference(JSON.stringify({ mode: 'browser', layout: 'split', som: false }));
  assert.equal(saved.som, false);
  assert.equal(saved.layout, 'split');
});

test('the GrokBot send gate only opens for a real confirmation id', () => {
  assert.equal(extractSendConfirmation(null), null);
  assert.equal(extractSendConfirmation({ reason: 'login_required' }), null);
  assert.equal(extractSendConfirmation({ reason: 'send_confirmation_required' }), null, 'no id, no gate');
  const gate = extractSendConfirmation({
    reason: 'send_confirmation_required',
    confirmation_id: ' c-1 ',
    site: 'grokbot',
    action: 'send',
    summary: 'Send prompt',
    prompt_preview: 'hello',
    requested_at: '2026-12-12T00:00:00.000Z',
  });
  assert.deepEqual(gate, {
    confirmationId: 'c-1',
    site: 'grokbot',
    action: 'send',
    summary: 'Send prompt',
    promptPreview: 'hello',
    requestedAt: '2026-12-12T00:00:00.000Z',
  });
});

test('profile sizes read as human units', () => {
  assert.equal(formatProfileBytes(0), '0 B');
  assert.equal(formatProfileBytes(512), '512 B');
  assert.equal(formatProfileBytes(2048), '2.0 KB');
  assert.equal(formatProfileBytes(5 * 1024 * 1024), '5.0 MB');
});

test('the panel only calls task_browsers procedures the backend actually registers', () => {
  const methods = [...new Set([...panelSource.matchAll(/'(task_browsers\.[a-z_.]+)'/g)].map(match => match[1]!))];
  assert.ok(methods.length >= 6, 'the panel talks to the task browser API');
  for (const method of methods) {
    assert.ok(schema.includes('"' + method + '"'), method + ' is not a registered procedure');
  }
  for (const required of [
    'task_browsers.configure',
    'task_browsers.web_ai_recipes.list',
    'task_browsers.web_ai_recipes.upsert',
    'task_browsers.web_ai_profile.status',
    'task_browsers.web_ai_profile.reset',
    'task_browsers.confirm_send',
  ]) {
    assert.ok(methods.includes(required), required + ' is wired');
  }
  assert.match(panelSource, /som_annotate_default/, 'the SoM toggle persists to the backend default');
  assert.match(panelSource, /decision/, 'the send gate approves or rejects explicitly');
});
