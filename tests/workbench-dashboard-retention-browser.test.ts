import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

test('dashboard retains readings through turns, visibility, failed refresh and remount; only Codex unsupported quota is hidden', { timeout: 60000 }, async t => {
  const source = path.resolve(process.env.CROSSNODE_DASHBOARD_SOURCE_ROOT ?? 'packages/workbench/src').replaceAll('\\', '/');
  const bundle = await build({ stdin: { resolveDir: source, loader: 'tsx', contents: `
    import React,{useState}from'react';import{createRoot}from'react-dom/client';
    import{SessionDashboard}from ${JSON.stringify(source + '/ui-dashboard.tsx')};
    import{OverviewContextSection}from ${JSON.stringify(source + '/ui-overview-context.tsx')};
    localStorage.setItem('crossnode.overview.context.expanded.v1','1');
    window.pending=[];window.calls=[];
    let hidden=false;Object.defineProperty(document,'hidden',{get:()=>hidden,configurable:true});
    window.setHidden=value=>{hidden=value;document.dispatchEvent(new Event('visibilitychange'));};
    const observers=new Set();window.IntersectionObserver=class{
      constructor(callback){this.callback=callback;}observe(){observers.add(this);this.callback([{isIntersecting:true}]);}
      disconnect(){observers.delete(this);}unobserve(){}
    };
    window.setOnScreen=value=>{for(const observer of observers)observer.callback([{isIntersecting:value}]);};
    window.fetch=async(url,init)=>{
      const request=JSON.parse(init.body);window.calls.push(request);
      const reply=data=>new Response(JSON.stringify({api_version:'1',ok:true,request_id:request.request_id,data}),{headers:{'Content-Type':'application/json'}});
      if(request.method==='system.capabilities')return reply({features:{agent_dashboard:true,dashboard_quota_refresh:true}});
      return new Promise((resolve,reject)=>{
        const pending={method:request.method,params:request.params,done:false,ok:data=>{pending.done=true;resolve(reply(data));},fail:()=>{pending.done=true;reject(Error('Synthetic read failure'));}};
        window.pending.push(pending);
        init.signal?.addEventListener('abort',()=>{pending.done=true;reject(new DOMException('Aborted','AbortError'));},{once:true});
      });
    };
    window.reply=(method,data)=>{const request=window.pending.find(item=>!item.done&&item.method===method);if(!request)throw Error('No pending '+method);request.ok(data);};
    window.fail=method=>{const request=window.pending.find(item=>!item.done&&item.method===method);if(!request)throw Error('No pending '+method);request.fail();};
    function App(){const[shown,setShown]=useState(true),[chat,setChat]=useState('chat'),[active,setActive]=useState(false);window.show=setShown;window.scope=setChat;window.setActive=setActive;
      // Context lives in the Overview sidebar, which outlives the status bar's remounts.
      return <><aside id="overview"><OverviewContextSection host={{project:{id:'project'},conversationId:chat,provider:'dsh',active}} projectId="project"/></aside>
        {shown?<SessionDashboard projectId="project" conversationId={chat} active={active}/>:null}</>;}
    createRoot(document.getElementById('root')).render(<App/>);
  ` }, bundle: true, write: false, outdir: 'memory', format: 'esm', platform: 'browser', jsx: 'automatic' });
  const js = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.contents;
  const css = bundle.outputFiles.find(file => file.path.endsWith('.css'))!.contents;
  const server = createServer((req, res) => {
    if (req.url === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(js); }
    else if (req.url === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(css); }
    else { res.setHeader('Content-Type', 'text/html'); res.end('<html><head><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>'); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }); });
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage(); page.setDefaultTimeout(5000);
  const errors: string[] = []; page.on('pageerror', error => { errors.push(error.message); t.diagnostic(error.message); });
  const observed_at = '2026-11-01T00:00:00Z';
  const snapshot = { schema_version: 1, project_id: 'project', conversation_id: 'chat', team_conversation_id: null,
    session_id: 'turn', agent_profile_id: 'dsh-profile', provider: 'dsh', model: 'model', context_continuity: 'native', revision: 1, members: [],
    context: { quality: 'reported', used_tokens: 18400, window_tokens: 1000000, used_percent: 1.84, observed_at, stale: false },
    speed: { quality: 'reported', tokens_per_second: 81.8, output_tokens: 818, duration_ms: 10000, phase: 'complete', basis: 'generation', observed_at, stale: false },
    quota: { status: 'available', provider_label: 'OpenCode Go', windows: [
      { id: 'day', unit: 'percent', used_percent: 20, calendar_period: 'day' },
      { id: 'week', unit: 'percent', used_percent: 40, window_minutes: 10080 }],
      source_identity: 'dsh-source', account_identity: 'account', shared: false, observed_at, stale: false },
  };
  const pending = (method = 'dashboard.get') => page.waitForFunction(method => (window as any).pending.some((item: any) => !item.done && item.method === method), method);
  const reply = (data: unknown, method = 'dashboard.get') => page.evaluate(({ data, method }) => (window as any).reply(method, data), { data, method });
  const compactQuota = async () => (await page.locator('.dashboard-usage-quota').allInnerTexts()).join(' · ');
  const quotaPanel = page.locator('section[aria-label="账号额度"]');
  const contextPanel = page.locator('#overview .overview-section-context');
  // Compact windows are ordered by period, not by lowest remaining percentage.
  // Check both named allowances rather than assuming the first is the weekly one.
  const waitForBaseQuota = async () => {
    await page.waitForFunction(() => {
      const values = [...document.querySelectorAll('.dashboard-usage-quota')]
        .map(element => element.textContent ?? '');
      return values.length === 2 && values.some(value => /日.*20%/.test(value))
        && values.some(value => /周.*40%/.test(value));
    });
    const values = await page.locator('.dashboard-usage-quota').allInnerTexts();
    assert.equal(values.length, 2);
    assert.equal(values.filter(value => /日.*20%/.test(value)).length, 1);
    assert.equal(values.filter(value => /周.*40%/.test(value)).length, 1);
    t.diagnostic('Recovered quota windows: ' + JSON.stringify(values));
  };

  const retains = async () => {
    assert.equal(await page.locator('.dashboard-usage-speed').innerText(), '81.8 tok/s');
    assert.match(await contextPanel.locator('.overview-context-pct').innerText(), /1\.8/);
    assert.equal(await contextPanel.locator('.overview-context-note').count(), 0);
    assert.match(await compactQuota(), /40%/);
    assert.match(await compactQuota(), /20%/);
  };
  await page.goto('http://127.0.0.1:' + (server.address() as { port: number }).port);
  await pending(); await reply(snapshot);
  await page.waitForFunction(() => document.querySelector('.dashboard-usage-speed')?.textContent === '81.8 tok/s');
  await retains();

  await page.evaluate(() => (window as any).setHidden(true));
  await retains();
  await page.evaluate(() => (window as any).setHidden(false));
  await pending(); await retains();
  await page.evaluate(() => (window as any).fail('dashboard.get'));
  await page.waitForFunction(() => (window as any).pending.every((item: any) => item.done));
  await retains();

  await page.evaluate(() => (window as any).setOnScreen(false));
  await retains();
  await page.evaluate(() => (window as any).setOnScreen(true));
  await pending(); await retains();
  await reply({ ...snapshot, model: null, context_continuity: null,
    context: { ...snapshot.context, quality: 'unavailable', used_tokens: null, window_tokens: null, used_percent: null, reason: 'compacting' },
    speed: { ...snapshot.speed, quality: 'unavailable', tokens_per_second: null, phase: 'idle' },
    quota: { ...snapshot.quota, status: 'unavailable', windows: [{ id: 'day', unit: 'percent', used_percent: null }], reason: 'read_failed' } });
  await contextPanel.getByText('正在压缩上下文').waitFor();
  assert.equal(await page.locator('.dashboard-usage-speed').innerText(), '81.8 tok/s');
  assert.match(await compactQuota(), /40%/);
  assert.match(await compactQuota(), /20%/);
  await page.locator('.dashboard-usage').click();
  assert.equal(await page.locator('section[aria-label="当前上下文"]').count(), 0, 'context is not repeated in the usage popover');
  assert.doesNotMatch(await contextPanel.innerText(), /18\.4K|1\.8%/);
  const rateLimited = { ...snapshot, quota: { ...snapshot.quota, status: 'error', reason: 'rate_limited',
    retry_after: new Date(Date.now() + 120000).toISOString(), stale: true } };
  await pending(); await reply(rateLimited);
  await page.waitForFunction(() => document.querySelector('section[aria-label="账号额度"]')?.textContent?.includes('额度查询暂时受限'));
  assert.doesNotMatch(await compactQuota(), /已用尽|已限流/);
  assert.equal(await page.getByRole('button', { name: '刷新账号额度', exact: true }).isEnabled(), true,
    'an upstream retry deadline does not disable an explicit manual refresh');
  await page.getByRole('button', { name: '刷新账号额度', exact: true }).click();
  await pending('dashboard.quota.refresh');
  const refreshing = page.getByRole('button', { name: '刷新账号额度', exact: true });
  assert.equal(await refreshing.getAttribute('aria-busy'), 'true');
  assert.equal(await refreshing.isEnabled(), false,
    'the pending request disables repeated refresh interaction');
  await retains();
  await reply(rateLimited, 'dashboard.quota.refresh');
  await page.waitForFunction(() => document.querySelector('[aria-label="刷新账号额度"]')?.hasAttribute('disabled') === false);
  assert.equal(await page.getByRole('button', { name: '刷新账号额度', exact: true }).isEnabled(), true,
    'even a rate-limited response restores the refresh button immediately');
  await page.getByRole('button', { name: '刷新账号额度', exact: true }).click();
  await pending('dashboard.quota.refresh');
  await page.evaluate(() => (window as any).fail('dashboard.quota.refresh'));
  await page.waitForFunction(() => document.querySelector('[aria-label="刷新账号额度"]')?.hasAttribute('disabled') === false);
  await retains();
  await page.getByRole('button', { name: '刷新账号额度', exact: true }).click();
  await pending('dashboard.quota.refresh');
  await reply({ ...snapshot, quota: { ...snapshot.quota, windows: [{ id: 'day', unit: 'percent', used_percent: 30, calendar_period: 'day' }] } }, 'dashboard.quota.refresh');
  await page.waitForFunction(() => document.body.innerText.includes('30%'));
  assert.ok((await page.locator('.dashboard-usage-panel').innerText()).includes('40%'));
  assert.match(await quotaPanel.innerText(), /显示.*读数/);

  await page.getByRole('button', { name: '刷新账号额度', exact: true }).click();
  await pending('dashboard.quota.refresh');
  await reply({ ...snapshot, quota: { ...snapshot.quota, windows: snapshot.quota.windows.map(window => ({ ...window, used_percent: 100 })) } }, 'dashboard.quota.refresh');
  await page.waitForFunction(() => document.querySelector('.dashboard-usage-quota')?.getAttribute('data-level') === 'full');
  assert.equal(await quotaPanel.locator('.dashboard-usage-row-value').filter({ hasText: '100%' }).count(), 2);
  // A provider switch observed by polling must survive an older manual reply.
  await page.getByRole('button', { name: '刷新账号额度', exact: true }).click();
  await pending('dashboard.quota.refresh');
  await pending();
  const otherProvider = { ...snapshot, provider: 'claude', agent_profile_id: 'claude-profile',
    speed: { ...snapshot.speed, tokens_per_second: 90 },
    quota: { ...snapshot.quota, provider_label: 'Claude', source_identity: 'claude-source', account_identity: 'claude-account',
      windows: snapshot.quota.windows.map(window => ({ ...window, used_percent: 50 })) } };
  await reply(otherProvider);
  await page.waitForFunction(() => document.querySelector('.dashboard-usage-speed')?.textContent === '90 tok/s');
  await reply(snapshot, 'dashboard.quota.refresh');
  await page.waitForFunction(() => document.querySelector('[aria-label="刷新账号额度"]')?.hasAttribute('disabled') === false);
  assert.match(await compactQuota(), /50%/);
  await page.evaluate(() => (window as any).show(false));
  await page.waitForFunction(() => !document.querySelector('.session-dashboard'));
  await page.evaluate(() => (window as any).show(true));
  await pending();
  assert.equal(await page.locator('.dashboard-usage-speed').innerText(), '90 tok/s');
  assert.match(await compactQuota(), /50%/);
  assert.equal(await page.locator('.dashboard-usage-speed').getAttribute('data-stale'), 'true');

  await page.evaluate(() => (window as any).scope('another-chat'));
  await page.waitForFunction(() => (window as any).pending.some((item: any) => !item.done && item.params.conversation_id === 'another-chat'));
  assert.equal(await page.locator('.dashboard-usage-speed').getAttribute('data-empty'), 'true');
  assert.equal(await page.locator('.dashboard-usage-speed').innerText(), '');
  assert.equal(await page.locator('.dashboard-usage-quota').count(), 0);

  // A successful reading in another scope used to evict the first conversation's
  // only retained slot. Returning must show that conversation's own sample immediately.
  await reply({ ...snapshot, conversation_id: 'another-chat', agent_profile_id: 'another-dsh-profile',
    speed: { ...snapshot.speed, tokens_per_second: 22 },
    quota: { ...snapshot.quota, source_identity: 'another-dsh-source', account_identity: 'another-account',
      windows: snapshot.quota.windows.map(window => ({ ...window, used_percent: 90 })) } });
  await page.waitForFunction(() => document.querySelector('.dashboard-usage-quota')?.textContent?.includes('90%'));
  await page.evaluate(() => (window as any).scope('chat'));
  await pending();
  assert.equal(await page.locator('.dashboard-usage-speed').innerText(), '90 tok/s');
  assert.match(await compactQuota(), /50%/);
  await page.evaluate(() => (window as any).fail('dashboard.get'));
  assert.match(await compactQuota(), /50%/, 'failed refresh preserves the restored scope');
  await page.evaluate(() => (window as any).scope('another-chat'));
  await pending();
  assert.equal(await page.locator('.dashboard-usage-speed').innerText(), '22 tok/s');
  assert.match(await compactQuota(), /90%/, 'readings never cross profiles');

  // A provider's first empty reading keeps the quota control discoverable. A new
  // turn may temporarily omit the account/source markers without changing them.
  for (const provider of ['claude', 'dsh']) {
    const chat = provider + '-chat';
    await page.evaluate(chat => { (window as any).scope(chat); (window as any).setActive(false); }, chat);
    await pending();
    const available = { ...snapshot, conversation_id: chat, provider, agent_profile_id: provider + '-profile',
      quota: { ...snapshot.quota, source_identity: provider + '-source', account_identity: provider + '-account' } };
    const unavailable = { ...available, quota: { ...available.quota, status: 'unavailable', windows: [],
      source_identity: null, account_identity: null, reason: 'not_reported', refreshing: false } };
    await reply(unavailable);
    await page.waitForFunction(() => document.querySelector('.dashboard-usage-quota')?.textContent?.includes('额度'));
    assert.match(await compactQuota(), /额度\s*—/);
    await pending(); await reply(available);
    await waitForBaseQuota();
    await page.evaluate(() => (window as any).setActive(true));
    await pending();
    assert.match(await compactQuota(), /40%/, provider + ' retains quota while starting');
    await reply({ ...unavailable, session_id: 'next-turn' });
    await page.waitForFunction(() => document.querySelector('.dashboard-usage-quota')?.getAttribute('data-stale') === 'true');
    assert.match(await compactQuota(), /40%/, provider + ' retains quota without new account metadata');
    await page.locator('.dashboard-usage').click();
    assert.equal(await quotaPanel.locator('.dashboard-quota-row').count(), 2);
    assert.match(await quotaPanel.innerText(), /显示.*读数/);
    await pending(); await reply({ ...available, session_id: 'next-turn',
      quota: { ...available.quota, windows: available.quota.windows.map(window => ({ ...window, used_percent: 100 })) } });
    await page.waitForFunction(() => document.querySelector('.dashboard-usage-quota')?.getAttribute('data-level') === 'full');
    assert.equal(await quotaPanel.locator('.dashboard-usage-row-value').filter({ hasText: '100%' }).count(), 2);
    assert.deepEqual(await page.locator('.dashboard-usage-quota').evaluateAll(elements => elements.map(element => element.getAttribute('data-stale'))), [null, null], provider + ' accepts fresh zero for both windows');
  }

  await page.evaluate(() => { (window as any).scope('codex-chat'); (window as any).setActive(false); });
  await pending();
  const codex = { ...snapshot, conversation_id: 'codex-chat', provider: 'codex', agent_profile_id: 'codex-profile',
    quota: { ...snapshot.quota, provider_label: 'Codex', source_identity: 'codex-source', account_identity: 'codex-account' } };
  await reply(codex);
  await waitForBaseQuota();
  await page.evaluate(() => (window as any).setActive(true));
  await pending(); await reply({ ...codex, session_id: 'codex-next-turn',
    quota: { ...codex.quota, status: 'error', windows: [], reason: 'read_failed', source_identity: null, account_identity: null } });
  await page.waitForFunction(() => document.querySelector('.dashboard-usage-quota')?.getAttribute('data-stale') === 'true');
  assert.match(await compactQuota(), /40%/, 'Codex transient failures retain subscription readings');
  await page.locator('.dashboard-usage').click();
  for (const reason of ['unsupported_auth', 'unsupported_provider']) {
    if (reason === 'unsupported_provider') {
      await pending(); await reply(codex);
      await waitForBaseQuota();
    }
    await pending(); await reply({ ...codex, quota: { ...codex.quota, status: 'unavailable', windows: [], reason } });
    await page.waitForFunction(() => document.querySelector('.dashboard-usage-quota')?.getAttribute('data-stale') === 'true');
    assert.match(await compactQuota(), /40%/, 'unconfirmed unsupported retains old quota');
    await pending(); await reply({ ...codex, quota: { ...codex.quota, status: 'unavailable', windows: [], reason, unsupported_confirmed: true } });
    await page.waitForFunction(() => !document.querySelector('.dashboard-usage-quota'));
    assert.equal(await quotaPanel.count(), 0, reason + ' hides only the unsupported quota section');
    assert.equal(await page.locator('.dashboard-usage-speed').innerText(), '81.8 tok/s');
    assert.match(await contextPanel.locator('.overview-context-pct').innerText(), /1\.8/);
    assert.equal(await page.locator('.dashboard-usage-panel').count(), 1);
  }
  assert.deepEqual(errors, []);
});
