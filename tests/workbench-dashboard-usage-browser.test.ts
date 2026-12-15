import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
const CHROMIUM_RESTRICTED = new Set([1,7,9,11,13,15,17,19,20,21,22,23,25,37,42,43,53,69,77,79,87,95,101,102,103,104,109,110,111,113,115,117,119,123,135,137,139,143,161,179,389,427,465,512,513,514,515,526,530,531,532,540,548,554,556,563,587,601,636,989,990,993,995,1719,1720,1723,2049,3659,4045,5060,5061,6000,6566,6665,6666,6667,6668,6669,6697,10080]);
const isChromiumRestrictedPort = (port: number) => port < 1024 || (port >= 6000 && port <= 6063) || CHROMIUM_RESTRICTED.has(port);
import { build } from 'esbuild';
import { chromium, type Page } from 'playwright-core';
import type { DashboardSnapshot } from '../packages/contracts/src/dashboard.ts';

const evidence = path.resolve('.scratch/dashboard-usage-20261103');
const now = Date.parse('2026-11-03T10:00:00.000Z');
const iso = (offset: number) => new Date(now + offset).toISOString();
function snapshot(): DashboardSnapshot {
  return {
    schema_version: 1, project_id: 'project', conversation_id: 'chat', team_conversation_id: null,
    session_id: 'turn', agent_profile_id: 'profile', provider: 'claude', model: 'test-model',
    context_continuity: 'native-context', revision: 1, members: [],
    context: { quality: 'reported', used_tokens: 184000, window_tokens: 1000000, used_percent: 18.4, observed_at: iso(-60000), stale: false },
    speed: { quality: 'reported', tokens_per_second: 81.8, output_tokens: 818, duration_ms: 10000, phase: 'complete', basis: 'generation', observed_at: iso(-120000), stale: false },
    quota: { status: 'available', provider_label: 'Claude', source_label: 'Claude 账号 · 测试节点', source_identity: 'source', account_identity: 'account',
      shared: false, observed_at: iso(-180000), stale: false, windows: [
        { id: 'five-hour', unit: 'percent', used_percent: 80, window_minutes: 300, resets_at: iso(3600000) },
        { id: 'weekly', unit: 'percent', used_percent: 40, window_minutes: 10080, resets_at: iso(86400000) },
      ] },
  };
}

async function fixture(
  t: TestContext,
  initial = snapshot(),
  waitForReady?: (page: Page) => Promise<void>,
  withOverview = false,
) {
  const source = path.resolve('packages/workbench/src').replaceAll('\\', '/');
  const bundle = await build({ stdin: { resolveDir: source, loader: 'tsx', contents: `
    import React,{useState}from'react';import{createRoot}from'react-dom/client';
    import{SessionDashboard}from ${JSON.stringify(source + '/ui-dashboard.tsx')};
    import{OverviewContextSection}from ${JSON.stringify(source + '/ui-overview-context.tsx')};
    import{setLocale}from ${JSON.stringify(source + '/lib-i18n.ts')};
    import ${JSON.stringify(source + '/styles.css')};import ${JSON.stringify(source + '/styles-theme.css')};
    import ${JSON.stringify(source + '/styles-chat.css')};
    localStorage.setItem('crossnode.overview.context.expanded.v1','1');
    window.snapshot=${JSON.stringify(initial)};window.calls=[];window.pending=[];window.byProfile={};window.setLocale=setLocale;
    window.IntersectionObserver=class{constructor(callback){this.callback=callback;}observe(){this.callback([{isIntersecting:true}]);}disconnect(){}unobserve(){}};
    window.fetch=async(url,init)=>{
      const request=JSON.parse(init.body);window.calls.push({...request,at:Date.now()});
      const reply=data=>new Response(JSON.stringify({api_version:'1',ok:true,request_id:request.request_id,data}),{headers:{'Content-Type':'application/json'}});
      if(request.method==='system.capabilities')return reply({features:{agent_dashboard:true,dashboard_quota_refresh:true}});
      if(request.method==='dashboard.get')return reply(window.byProfile[request.params.agent_profile_id]??window.snapshot);
      if(request.method==='dashboard.quota.consume_reset_credit'){
        window.snapshot.quota.reset_credits={available_count:0};
        window.snapshot.quota.windows.forEach(item=>item.used_percent=0);
        return reply({outcome:'reset',quota:window.snapshot.quota});
      }
      if(request.method!=='dashboard.quota.refresh')throw Error('Unexpected method '+request.method);
      return new Promise((resolve,reject)=>{
        const pending={done:false,ok:data=>{pending.done=true;resolve(reply(data));},fail:()=>{pending.done=true;reject(Error('Synthetic quota read failure'));}};
        window.pending.push(pending);init.signal?.addEventListener('abort',()=>{pending.done=true;reject(new DOMException('Aborted','AbortError'));},{once:true});
      });
    };
    window.answer=data=>window.pending.find(item=>!item.done).ok(data);
    window.fail=()=>window.pending.find(item=>!item.done).fail();
    function App(){const[props,setProps]=useState({projectId:'project',conversationId:'chat',active:false});window.configure=setProps;
      return <main><h1>Crossnode · 用量面板验收</h1><p>合成数据；不连接真实模型或账号</p>
        {${withOverview} && <aside id="fixture-overview" style={{width:316}}><OverviewContextSection host={{project:{id:props.projectId},conversationId:props.conversationId,provider:'claude',active:props.active}} projectId={props.projectId}/></aside>}
        <div id="fixture-composer"><div className="fixture-input">输入消息…</div><div className="chat-composer-bar"><span>Full access</span><div className="chat-composer-end"><SessionDashboard {...props}/></div></div></div></main>;}
    createRoot(document.getElementById('root')).render(<App/>);
  ` }, bundle: true, write: false, outdir: 'memory', format: 'esm', platform: 'browser', jsx: 'automatic' });
  const js = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.contents;
  const css = bundle.outputFiles.find(file => file.path.endsWith('.css'))!.contents;
  const server = createServer((req, res) => {
    if (req.url === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(js); }
    else if (req.url === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(css); }
    else { res.setHeader('Content-Type', 'text/html'); res.end(`<!doctype html><html data-theme="light" data-locale="zh-CN"><head><meta charset="UTF-8"><link rel="stylesheet" href="/app.css"><style>
      body{margin:0;background:var(--paper);color:var(--ink);font-family:var(--sans)}main{padding:24px}h1{font-size:20px}main>p{font-size:13px;color:var(--ink-2)}
      #fixture-composer{position:fixed;bottom:24px;right:16px;width:min(760px,calc(100vw - 32px))}.fixture-input{padding:18px;border:1px solid var(--line);border-radius:16px;color:var(--ink-2)}.chat-composer-bar{padding:6px 0}
    </style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`); }
  });
  // Windows can allocate a loopback port (e.g. 2049) that Edge refuses to navigate to.
  for (;;) {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address && typeof address !== 'string' && !isChromiumRestrictedPort(address.port)) break;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  const page = await browser.newPage({ viewport: { width: 1000, height: 760 }, timezoneId: 'Asia/Shanghai' });
  page.setDefaultTimeout(5000);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  t.after(async () => {
    await browser.close();
    await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
    assert.deepEqual(errors, [], 'browser has no unhandled component errors');
  });
  await fs.mkdir(evidence, { recursive: true });
  await page.clock.install({ time: new Date(now) });
  await page.goto('http://127.0.0.1:' + (server.address() as { port: number }).port);
  if (waitForReady) await waitForReady(page);
  else await page.waitForFunction(() => document.querySelector('.dashboard-usage-speed')?.textContent === '81.8 tok/s');
  const update = async (data: DashboardSnapshot) => {
    const before = await page.evaluate(() => (window as any).calls.filter((c: any) => c.method === 'dashboard.get').length);
    await page.evaluate(data => { (window as any).snapshot = data; }, data);
    await page.clock.runFor(2050);
    await page.waitForFunction(before => (window as any).calls.filter((c: any) => c.method === 'dashboard.get').length > before, before);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  };
  const shot = (name: string) => page.screenshot({ path: path.join(evidence, name + '.png') });
  const calls = () => page.evaluate(() => (window as any).calls as Array<{ method: string; at: number; params: Record<string, unknown> }>);
  return { page, update, shot, calls };
}
const section = (page: Page, name: string) => page.locator(`section[aria-label="${name}"]`);
async function open(page: Page) {
  if (await page.locator('.dashboard-usage-panel').count()) return;
  await page.locator('.dashboard-usage').focus();
  await page.waitForSelector('.dashboard-usage-panel');
}
async function fits(page: Page) {
  await page.waitForFunction(() => {
    const box = document.querySelector('.dashboard-popover')?.getBoundingClientRect();
    return box && box.x >= 0 && box.y >= 0 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1;
  });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'document does not overflow horizontally');
  const bounds = await page.locator('.dashboard-popover').boundingBox();
  const viewport = page.viewportSize()!;
  assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width + 1 && bounds.y + bounds.height <= viewport.height + 1, 'popover fits viewport');
  assert.equal(await page.locator('.dashboard-popover').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'popover content does not overflow horizontally');
}

test('MiniMax M4 puts weekly remaining first in the bar and shows both reset times in the panel', async t => {
  const data = snapshot();
  data.provider = 'minimax';
  data.model = 'MiniMax-M4';
  data.quota.provider_label = 'M Plan';
  const { page } = await fixture(t, data);
  const bar = page.locator('.dashboard-usage-quota');
  assert.equal(await bar.count(), 2);
  assert.match(await bar.first().textContent() ?? '', /周.*60%/);
  assert.match(await bar.last().textContent() ?? '', /5.*20%/);
  await open(page);
  const rows = page.locator('.dashboard-quota-row');
  assert.equal(await rows.first().getAttribute('data-quota-id'), 'weekly');
  assert.deepEqual(await rows.locator('.dashboard-usage-row-value').allTextContents(), ['60%', '20%']);
  assert.equal(await rows.locator('.dashboard-quota-reset[title]').count(), 2);
  await fits(page);
});

test('Fable aliases render once while paid usage remains a separate monthly spending row', { timeout: 30000 }, async t => {
  const initial=snapshot();
  const weekly={unit:'percent' as const,used_percent:9,window_minutes:10080,resets_at:iso(86400000)};
  initial.quota.windows=[
    {...weekly,id:'seven_day_overage_included',scope:'Overage'},
    {...weekly,id:'limit:weekly_scoped:e156db7845534515',scope:'Fable'},
    {...weekly,id:'another-model',scope:'Another model'},
    {id:'extra_usage',unit:'USD',used:9,remaining:91,limit:100,used_percent:9,enabled:true,calendar_period:'month'},
  ];
  const {page,update}=await fixture(t,initial);await open(page);
  const quota=section(page,'账号额度');
  assert.equal(await quota.locator('.dashboard-quota-row').count(),3);
  assert.equal(await quota.locator('[data-quota-id="seven_day_fable"]').count(),1);
  assert.match(await quota.locator('[data-quota-id="another-model"]').innerText(),/Another model/);
  const paid=quota.locator('[data-quota-id="extra_usage"]');
  assert.match(await paid.innerText(),/额外用量[\s\S]*已用 \$9\.00[\s\S]*月上限 \$100\.00/);
  assert.doesNotMatch(await paid.innerText(),/余额|剩余|每周/);
  assert.equal(await paid.locator('.dashboard-track').count(),0);
  await page.setViewportSize({width:390,height:760});await fits(page);
  await update({...initial,quota:{...initial.quota,windows:initial.quota.windows.map(window=>window.id==='extra_usage'?{...window,enabled:false}:window)}});
  assert.equal(await paid.count(),0,'disabled paid usage is hidden from the allowance section');
  assert.equal(await quota.locator('.dashboard-quota-row').count(),2);
  assert.doesNotMatch(await quota.innerText(),/额外用量|未启用/);
  assert.doesNotMatch(await page.locator('.dashboard-usage').innerText(),/付费/,'disabled paid usage never becomes the primary allowance');
  await update({...initial,quota:{...initial.quota,windows:initial.quota.windows.map(window=>window.id==='extra_usage'
    ?{id:'extra_usage',unit:'USD' as const,used:12,limit:null,enabled:true,calendar_period:'month' as const}:window)}});
  assert.equal(await paid.count(),1);
  assert.match(await paid.innerText(),/已用 \$12\.00[\s\S]*月上限未提供/);
  assert.doesNotMatch(await paid.innerText(),/\$100\.00|无限|余额|剩余/);
  await fits(page);
});

test('disabled or unconfirmed extra usage stays hidden across hover refresh with zero popover bounce', { timeout: 30000 }, async t => {
  const initial = snapshot();
  initial.quota.windows = [
    ...initial.quota.windows,
    { id: 'extra_usage', unit: 'percent', used_percent: 0 },
  ];
  const { page, shot, update, calls } = await fixture(t, initial);
  // The Host schedules a rate-limit-safe probe on popover_open and reports it through polling.
  await page.evaluate(() => { (window as any).snapshot.quota.refreshing = true; });
  await open(page);
  assert.equal((await calls()).filter(c => c.method === 'dashboard.get' && c.params.trigger === 'popover_open').length, 1);
  const quota = section(page, '账号额度');
  await page.waitForSelector('.dashboard-quota-status[data-busy="true"]');
  assert.equal(await quota.locator('[data-quota-id="extra_usage"]').count(), 0, 'unconfirmed extra usage never flashes before refresh');
  assert.equal(await quota.locator('.dashboard-quota-row').count(), 2);
  const busyBox = await page.locator('.dashboard-popover').boundingBox();
  assert.ok(busyBox);
  const barColsBefore = await page.evaluate(() => [...document.querySelectorAll('.dashboard-track')].map(el => Math.round(el.getBoundingClientRect().left)));
  assert.equal(new Set(barColsBefore).size, 1, 'quota bars align with the context bar inside SmoothHeight');

  await update({
    ...initial,
    quota: {
      ...initial.quota,
      observed_at: iso(2000),
      windows: [
        ...snapshot().quota.windows.map(w => ({ ...w, used_percent: 12 })),
        { id: 'extra_usage', unit: 'percent', enabled: false },
      ],
    },
  });
  await page.waitForFunction(() => document.querySelector('.dashboard-quota-status[data-busy="true"]') === null);
  assert.equal(await quota.locator('[data-quota-id="extra_usage"]').count(), 0, 'disabled extra usage stays hidden after refresh');
  assert.doesNotMatch(await quota.innerText(), /额外用量|未启用/);
  const settledBox = await page.locator('.dashboard-popover').boundingBox();
  assert.ok(settledBox);
  assert.equal(Math.round(settledBox.width), Math.round(busyBox.width), 'popover width does not shift across refresh');
  assert.equal(Math.round(settledBox.height), Math.round(busyBox.height), 'popover height does not bounce when refresh confirms extra usage is off');
  await fits(page);
  await shot('extra-usage-disabled-stable');
});

test('context compaction replaces the pre-compaction percentage and accepts the lower post-compaction reading', { timeout: 30000 }, async t => {
  const initial = snapshot();
  initial.context = { ...initial.context, used_tokens: 613900, used_percent: 61.39 };
  const { page, update } = await fixture(t, initial, undefined, true);
  // Context details live in the Overview sidebar; the bar ring shows the percentage only and
  // the usage popover does not repeat the breakdown.
  const contextPanel = page.locator('#fixture-overview .overview-section-context');
  const barContext = page.locator('.dashboard-usage .dashboard-context-percent');
  assert.match(await contextPanel.innerText(), /61\.4%[\s\S]*613\.9K/);
  assert.equal(await barContext.innerText(), '61.4%');
  await open(page);
  assert.equal(await section(page, '当前上下文').count(), 0);
  const absent = { ...initial, session_id: 'compact-turn',
    context: { ...initial.context, used_tokens: null, used_percent: null, window_tokens: null,
      quality: 'unavailable' as const, reason: 'compacting' as const, stale: false, observed_at: iso(1000) } };
  await update(absent);
  assert.match(await contextPanel.innerText(), /正在压缩上下文/);
  assert.equal(await barContext.innerText(), '压缩中', 'the bar drops the pre-compaction percentage too');
  assert.doesNotMatch(await contextPanel.innerText(), /613\.9K|61\.4%/);
  assert.equal(await contextPanel.locator('.overview-context-track').count(), 0);
  assert.equal(await contextPanel.locator('time').count(), 0);
  await update({ ...absent, context: { ...absent.context, reason: 'compacted' } });
  assert.match(await contextPanel.innerText(), /已压缩，等待更新用量/);
  assert.doesNotMatch(await contextPanel.innerText(), /—/, 'no placeholder dash while waiting');
  assert.match(await section(page, '账号额度').innerText(), /5 小时[\s\S]*80%/);
  assert.match(await section(page, '上次输出速度').innerText(), /81\.8 tok\/s/);
  for (const used of [24700, 0]) {
    const fresh = { ...initial, session_id: 'compact-turn', context: { ...initial.context,
      used_tokens: used, used_percent: used / 10000, observed_at: iso(5000) } };
    await update(fresh);
    assert.equal(await contextPanel.locator('.overview-context-pct').innerText(), used ? '2.5%' : '0%');
    assert.equal(await barContext.innerText(), used ? '2.5%' : '0%');
    assert.doesNotMatch(await contextPanel.innerText(), /等待更新用量|上次读数|613\.9K/);
  }
});

test('dashboard browser keeps metric provenance independent and auto-refreshes quota on hover/open without size jump', { timeout: 60000 }, async t => {
  const { page, update, shot, calls } = await fixture(t, undefined, undefined, true);
  const contextPanel = page.locator('#fixture-overview .overview-section-context');
  await open(page);
  assert.equal(await page.locator('.dashboard-usage-panel time').count(), 0, 'no provenance/age footers');
  assert.equal(await page.locator('.dashboard-usage-panel h3').count(), 0, 'no panel title');
  assert.equal(await contextPanel.getByRole('button').count(), 1);
  assert.equal(await contextPanel.getByRole('button').getAttribute('aria-expanded'), 'true');
  assert.match(await contextPanel.innerText(), /184K \/ 1M/);
  assert.doesNotMatch(await section(page, '账号额度').innerText(), /Claude 账号 · 测试节点/);
  assert.equal(await section(page, '上次输出速度').getByRole('button').count(), 0);
  const refresh = section(page, '账号额度').getByRole('button', { name: '刷新账号额度', exact: true });
  assert.equal(await refresh.count(), 1);
  assert.equal((await calls()).filter(c => c.method === 'dashboard.get' && c.params.trigger === 'popover_open').length, 1);
  assert.equal((await calls()).filter(c => c.method === 'dashboard.quota.refresh').length, 0);
  assert.deepEqual(await section(page, '账号额度').locator('.dashboard-track i').evaluateAll(els => els.map(el => (el as HTMLElement).style.width)), ['80%', '40%'], 'allowance bars encode used percentage');
  assert.match(await page.locator('.dashboard-usage').innerText(), /5h\s*80%[\s\S]*周\s*40%/);
  await shot('01-independent-light');

  // Only the explicit refresh may issue dashboard.quota.refresh. Race its reply with a newer poll.
  await refresh.click();
  await page.waitForSelector('.dashboard-quota-status[data-busy="true"]');
  const busyBox = await page.locator('.dashboard-popover').boundingBox();
  assert.ok(busyBox);
  const old = snapshot();
  const newer = { ...old, revision: 2, context: { ...old.context, used_tokens: 222000, used_percent: 22.2, observed_at: iso(1000) }, speed: { ...old.speed, tokens_per_second: 92, observed_at: iso(1000) } };
  await update(newer);
  await page.evaluate(data => (window as any).answer(data), { ...old, quota: { ...old.quota, observed_at: iso(2000), windows: old.quota.windows.map(w => ({ ...w, used_percent: 50 })) } });
  await page.waitForFunction(() => document.querySelector('.dashboard-quota-status[data-busy="true"]') === null);
  const settledBox = await page.locator('.dashboard-popover').boundingBox();
  assert.ok(settledBox);
  assert.equal(Math.round(settledBox.width), Math.round(busyBox.width), 'popover width stays fixed across refresh');
  assert.equal(Math.round(settledBox.height), Math.round(busyBox.height), 'popover height does not jump when refresh completes');
  assert.match(await contextPanel.innerText(), /22\.2%/);
  assert.match(await section(page, '上次输出速度').innerText(), /92 tok\/s/);
  assert.match(await section(page, '账号额度').innerText(), /50%/);
  assert.equal((await calls()).filter(c => c.method === 'dashboard.quota.refresh').length, 1);

  // The collector's failed-turn synthetic zero is explicitly unavailable; it must
  // not become a new 0% sample or reset the previous speed/observation timestamps.
  await update({ ...newer, session_id: 'failed-turn', context: { ...old.context, quality: 'unavailable', used_tokens: 0, used_percent: 0, reason: 'not_reported', observed_at: iso(3000) },
    speed: { ...old.speed, quality: 'unavailable', tokens_per_second: null, phase: 'idle', observed_at: iso(3000) } });
  assert.equal(await contextPanel.locator('.overview-context-pct').innerText(), '22.2%');
  assert.equal(await contextPanel.locator('.overview-context-meter').getAttribute('data-stale'), 'true');
  assert.match(await section(page, '上次输出速度').innerText(), /92 tok\/s/);
  // Closing and re-opening via hover after the 5s cooldown automatically triggers another refresh
  await page.keyboard.press('Escape');
  await page.waitForSelector('.dashboard-usage-panel', { state: 'detached' });
  await page.clock.runFor(5100);
  await page.locator('.dashboard-usage').hover();
  await page.waitForSelector('.dashboard-usage-panel');
  assert.equal((await calls()).filter(c => c.method === 'dashboard.get' && c.params.trigger === 'popover_open').length, 2);
  await refresh.click();
  await page.waitForSelector('.dashboard-quota-status[data-busy="true"]');
  await page.evaluate(() => (window as any).fail());
  await page.waitForFunction(() => document.querySelector('.dashboard-quota-status[data-busy="true"]') === null);
  assert.doesNotMatch(await section(page, '账号额度').innerText(), /额度读取失败/);
  assert.doesNotMatch(await contextPanel.innerText(), /额度读取失败/);
  assert.doesNotMatch(await section(page, '上次输出速度').innerText(), /额度读取失败/);
  await shot('02-retained-local-failure');
});

test('five-hour allowance stays before weekly allowance in the bar and popover after refresh', { timeout: 30000 }, async t => {
  const initial = snapshot();
  const weeklyFirst = { ...initial, quota: { ...initial.quota, windows: [
    { ...initial.quota.windows[1], used_percent: 90 },
    { ...initial.quota.windows[0], used_percent: 20 },
  ] } };
  const { page, update } = await fixture(t, weeklyFirst);
  await open(page);
  const bar = () => page.locator('.dashboard-usage-quota').allTextContents();
  const rows = () => section(page, '账号额度').locator('.dashboard-quota-row .dashboard-usage-row-label').allTextContents();
  assert.deepEqual((await bar()).map(text => text.trim()), ['5h 20%', '周 90%']);
  assert.deepEqual((await rows()).map(text => text.trim()), ['5 小时', '每周']);
  await update({ ...weeklyFirst, revision: 2, quota: { ...weeklyFirst.quota,
    windows: [
      { ...weeklyFirst.quota.windows[1], used_percent: 95 },
      { ...weeklyFirst.quota.windows[0], used_percent: 30 },
    ] } });
  assert.deepEqual((await bar()).map(text => text.trim()), ['5h 95%', '周 30%']);
  assert.deepEqual((await rows()).map(text => text.trim()), ['5 小时', '每周']);
});

test('dashboard browser separates exhausted allowance from query 429 and advances countdown without extra polling', { timeout: 60000 }, async t => {
  const old = snapshot();
  const exhausted = { ...old, quota: { ...old.quota, windows: old.quota.windows.map((w, i) => i ? w : { ...w, used_percent: 100, resets_at: iso(70000) }) } };
  const { page, update, shot, calls } = await fixture(t, exhausted);
  await open(page);
  assert.match(await page.locator('.dashboard-usage').innerText(), /5h\s*↻\s*2m[\s\S]*周\s*40%/);
  assert.doesNotMatch(await page.locator('.dashboard-usage').innerText(), /已用尽|后重置/, 'toolbar chip stays compact');
  assert.equal(await page.getByRole('button', { name: /5h 已用尽/ }).count(), 1, 'accessible name keeps the exhausted state');
  assert.equal(await section(page, '账号额度').locator('.dashboard-badge').innerText(), '已用尽');
  assert.equal(await section(page, '账号额度').locator('.dashboard-track i').first().evaluate(el => (el as HTMLElement).style.width), '100%');
  await shot('03-exhausted-light');

  const limitedQuery = { ...old, quota: { ...old.quota, status: 'error' as const, reason: 'rate_limited' as const, stale: true, retry_after: iso(23000), windows: old.quota.windows.map(w => ({ ...w, used_percent: 40 })) } };
  await update(limitedQuery);
  assert.match(await section(page, '账号额度').innerText(), /额度查询.*受限/);
  assert.doesNotMatch(await page.locator('.dashboard-usage').innerText(), /已用尽|已限流/);
  assert.equal(await section(page, '账号额度').locator('.dashboard-badge').count(), 0);
  assert.match(await section(page, '账号额度').innerText(), /显示.*读数/);
  assert.equal(await page.locator('.dashboard-context-percent').innerText(), '18.4%');
  assert.doesNotMatch(await page.locator('.dashboard-compact-context').getAttribute('title') ?? '', /查询受限|过期|上次读数/);
  assert.doesNotMatch(await section(page, '上次输出速度').innerText(), /查询受限/);
  await shot('04-query-429');

  await update({ ...exhausted, quota: { ...exhausted.quota, status: 'error', reason: 'rate_limited', retry_after: iso(23000), stale: true } });
  const start = (await calls()).length;
  const before = await page.locator('.dashboard-compact-reset').first().innerText();
  // Let each async fetch/React commit settle between clock advances; advancing
  // all 66 seconds at once can defer the response until after the virtual jump.
  for (let i = 0; i < 33; i++) {
    await page.clock.runFor(2000);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  }
  await page.waitForFunction(() => document.querySelector('.dashboard-usage-quota')?.textContent === '5h 0%');
  assert.equal(await page.locator('.dashboard-compact-reset').count(), 0, 'elapsed reset countdown is replaced by projected usage');
  assert.equal(await section(page, '账号额度').locator('.dashboard-badge').count(), 0, 'expired reset is not asserted to be exhausted or replenished');
  assert.equal(await section(page, '账号额度').locator('.dashboard-usage-row-value').first().innerText(), '0%');
  assert.equal(await page.evaluate(() => (window as any).snapshot.quota.windows[0].used_percent), 100,
    'the reset projection never overwrites the last reported sample');
  const after = (await calls()).slice(start);
  assert.equal(after.filter(c => c.method === 'dashboard.quota.refresh').length, 0, 'UI clock never requests account quota');
  const polls = after.filter(c => c.method === 'dashboard.get');
  assert.ok(polls.length >= 30 && polls.length <= 35, `normal two-second snapshot polling continues (${polls.length} reads)`);
  for (let i = 1; i < polls.length; i++) assert.ok(polls[i]!.at - polls[i - 1]!.at >= 1900, 'reset/retry clock does not accelerate polling');
  await shot('05-reset-pending');
  await fs.writeFile(path.join(evidence, 'countdown-rpc-evidence.json'), JSON.stringify({ before, after: await page.locator('.dashboard-usage').innerText(), calls: after }, null, 2));
});

test('dashboard browser supports unknown, balances, Codex API and team scope with narrow keyboard interaction', { timeout: 60000 }, async t => {
  const { page, update, shot } = await fixture(t);
  await open(page);
  await page.setViewportSize({ width: 320, height: 700 });
  await fits(page);
  await shot('06-narrow-320');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; (window as any).setLocale('en'); });
  await page.waitForSelector('section[aria-label="Account allowance"]');
  await fits(page);
  await shot('07-narrow-english-dark');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.dashboard-usage-panel').count(), 0);
  assert.equal(await page.locator('.dashboard-usage').evaluate(el => document.activeElement === el), true, 'Escape restores trigger focus');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.dashboard-usage-panel');
  assert.equal(await page.getByRole('button', { name: 'Hide usage', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Refresh quota', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Refresh account quota', exact: true }).click();
  await page.waitForSelector('.dashboard-quota-status[data-busy="true"]');
  await page.evaluate(data => (window as any).answer(data), snapshot());
  await page.waitForFunction(() => document.querySelector('.dashboard-quota-status[data-busy="true"]') === null);
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.evaluate(() => { document.getElementById('fixture-composer')!.style.width = '240px'; });
  await fits(page);
  assert.equal(await page.locator('#fixture-composer').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'compact surface wraps within a narrow pane on a wide window');
  await shot('08-narrow-pane-240');

  const old = snapshot();
  await page.evaluate(() => { (window as any).setLocale('zh-CN'); document.documentElement.dataset.theme = 'light'; });
  const unknown = { ...old, agent_profile_id: 'unknown-profile', quota: { ...old.quota, status: 'unavailable' as const, source_identity: 'unknown-source', account_identity: null, windows: [], observed_at: null, reason: 'not_reported' as const } };
  await update(unknown);
  assert.equal(await section(page, '账号额度').locator('.dashboard-track').count(), 0);
  assert.match(await section(page, '账号额度').innerText(), /尚未读取额度/);
  assert.doesNotMatch(await section(page, '账号额度').innerText(), /0%|已用尽/);
  await update({ ...unknown, quota: { ...unknown.quota, status: 'available', reason: undefined, observed_at: iso(2000), windows: [{ id: 'cash', unit: 'USD', remaining: 12.5 }] } });
  assert.match(await section(page, '账号额度').innerText(), /\$12\.50/);
  assert.equal(await section(page, '账号额度').locator('.dashboard-track').count(), 0, 'money without limit has no fabricated ratio');
  await shot('09-balance');
  await update({ ...old, provider: 'codex', agent_profile_id: 'api-profile', quota: { ...old.quota, status: 'unavailable', source_identity: 'api', account_identity: 'api', windows: [], reason: 'unsupported_auth', unsupported_confirmed: true } });
  assert.equal(await section(page, '账号额度').count(), 0);
  assert.equal(await page.locator('.dashboard-context-percent').innerText(), '18.4%');
  assert.match(await section(page, '上次输出速度').innerText(), /81\.8 tok\/s/);
  await shot('10-codex-api');

  const teamA = { ...old, conversation_id: null, team_conversation_id: 'team', agent_profile_id: 'A', quota: { ...old.quota, shared: true } };
  const teamB = { ...teamA, agent_profile_id: 'B', context: { ...old.context, used_percent: 7, used_tokens: 70000 }, speed: { ...old.speed, tokens_per_second: 22 }, quota: { ...old.quota, shared: true, source_identity: 'B-source', account_identity: 'B-account', windows: old.quota.windows.map(w => ({ ...w, used_percent: 90 })) } };
  await page.evaluate(({ teamA, teamB }) => {
    (window as any).byProfile = { A: teamA, B: teamB };
    (window as any).configure({ projectId: 'project', teamConversationId: 'team', members: [{ profileId: 'A', name: '成员甲' }, { profileId: 'B', name: '成员乙' }], defaultProfileId: 'A', active: false });
  }, { teamA, teamB });
  await page.waitForSelector('.dashboard-member'); await open(page);
  await page.keyboard.press('Escape');
  await page.locator('.dashboard-member').click();
  await page.getByRole('button', { name: '成员乙', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.dashboard-usage-speed')?.textContent === '22 tok/s');
  await open(page);
  assert.equal(await page.locator('.dashboard-context-percent').innerText(), '7%');
  assert.match(await section(page, '账号额度').innerText(), /90%/);
  await page.keyboard.press('Escape');
  await page.locator('.dashboard-member').click();
  await page.getByRole('button', { name: /成员甲/ }).click();
  await page.waitForFunction(() => document.querySelector('.dashboard-usage-speed')?.textContent === '81.8 tok/s');
  await open(page);
  assert.match(await section(page, '账号额度').innerText(), /80%/);
  await shot('11-team-scope');
});

test('dashboard allowance computed colors recover after reset while failed queries retain the last warning', { timeout: 60000 }, async t => {
  const old = snapshot();
  const exhausted: DashboardSnapshot = { ...old, quota: { ...old.quota, windows: [
    { id: 'five-hour', unit: 'percent', used_percent: 100, limited: true, window_minutes: 300, resets_at: iso(3600000) },
  ] } };
  const { page, update } = await fixture(t, exhausted);
  const output = path.resolve('.scratch/quota-color-20261103');
  await fs.mkdir(output, { recursive: true });
  await open(page);
  const records: Array<{ theme: string; state: string; colors: unknown }> = [];
  const inspect = async (theme: string, state: string, screenshot = false) => {
    const colors = await page.evaluate(() => {
      const compact = document.querySelector<HTMLElement>('.dashboard-usage-quota')!;
      const row = document.querySelector<HTMLElement>('section[aria-label="账号额度"] .dashboard-quota-row')!;
      const value = row.querySelector<HTMLElement>('.dashboard-usage-row-value')!;
      const track = row.querySelector<HTMLElement>('.dashboard-track')!;
      const bar = track.querySelector<HTMLElement>('i')!;
      const palette = (name: string) => {
        const probe = document.createElement('span'); probe.style.color = `var(${name})`;
        document.body.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color;
      };
      return {
        compact: { text: compact.textContent, level: compact.dataset.level, stale: compact.dataset.stale, color: getComputedStyle(compact).color },
        detail: { text: value.textContent, level: value.dataset.level, color: getComputedStyle(value).color },
        bar: { width: bar.style.width, level: track.dataset.level, stale: track.dataset.stale, color: getComputedStyle(bar).backgroundColor, opacity: getComputedStyle(bar).opacity },
        palette: { normalText: palette('--ink-2'), normalValue: palette('--ink'), full: palette('--brick'), highText: palette('--saffron-ink'), highBar: palette('--saffron') },
      };
    });
    records.push({ theme, state, colors });
    await fs.writeFile(path.join(output, 'computed-colors.json'), JSON.stringify(records, null, 2));
    if (screenshot) await page.screenshot({ path: path.join(output, `${theme}-${state}.png`) });
    return colors;
  };
  const expectNormal = (colors: Awaited<ReturnType<typeof inspect>>) => {
    assert.equal(colors.compact.level, 'normal');
    assert.equal(colors.compact.color, colors.palette.normalText, 'normal compact quota cannot inherit a prior red/yellow state');
    assert.equal(colors.detail.level, undefined);
    assert.equal(colors.detail.color, colors.palette.normalValue, 'normal used value uses neutral ink');
    assert.equal(colors.bar.level, 'normal');
    assert.equal(colors.bar.color, colors.palette.normalText, 'used track returns to neutral ink');
  };
  const expectFull = (colors: Awaited<ReturnType<typeof inspect>>) => {
    assert.equal(colors.compact.color, colors.palette.full);
    assert.equal(colors.detail.color, colors.palette.full);
    assert.equal(colors.bar.color, colors.palette.full);
  };
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await update(exhausted);
    const full = await inspect(theme, 'exhausted', true);
    expectFull(full);
    assert.equal(full.bar.width, '100%');
    assert.equal((await page.locator('.dashboard-usage-quota').first().innerText()).replace(/\s+/g, ''), '5h↻1h',
      'exhausted chip is just label + compact countdown');
    assert.equal(await page.locator('.dashboard-compact-narrow').first().isVisible(), false,
      'the 100% fallback only appears when a narrow toolbar hides the countdown');
    await page.evaluate(() => { document.body.dataset.fit = '1'; });
    assert.equal((await page.locator('.dashboard-usage-quota').first().innerText()).replace(/\s+/g, ''), '5h100%',
      'narrow toolbar never leaves a bare 5h');
    await page.evaluate(() => { delete document.body.dataset.fit; });

    // The new reading intentionally omits limited instead of explicitly sending
    // false: an old provider-limit flag must not leak into the refreshed window.
    const fresh = (used_percent: number): DashboardSnapshot => ({ ...old, quota: { ...old.quota, observed_at: iso(1000), windows: [
      { id: 'five-hour', unit: 'percent', used_percent, window_minutes: 300, resets_at: iso(3600000) },
    ] } });
    await update(fresh(0));
    const reset = await inspect(theme, 'reset-full-allowance', true);
    expectNormal(reset);
    assert.match(reset.compact.text!, /5h 0%/);
    assert.equal(reset.detail.text, '0%');
    assert.equal(reset.bar.width, '0%');
    assert.equal(reset.compact.stale, undefined);
    assert.equal(reset.bar.opacity, '1');

    await update(fresh(25));
    const quarter = await inspect(theme, 'used25', true);
    expectNormal(quarter);
    assert.equal(quarter.bar.width, '25%');
    assert.equal(quarter.detail.text, '25%');
    await update(fresh(80));
    const high = await inspect(theme, 'used80');
    assert.equal(high.compact.color, high.palette.highText);
    assert.equal(high.detail.color, high.palette.highText);
    assert.equal(high.bar.color, high.palette.highBar);
    await update(fresh(0));
    expectNormal(await inspect(theme, 'high-to-reset'));

    const deadline = await page.evaluate(() => new Date(Date.now() + 12000).toISOString());
    const ending = { ...exhausted, quota: { ...exhausted.quota, windows: exhausted.quota.windows.map(window => ({ ...window, resets_at: deadline })) } };
    await update(ending);
    await update({ ...ending, quota: { ...ending.quota, status: 'error', reason: 'rate_limited', windows: [], stale: true, retry_after: iso(3600000) } });
    const queryFailed = await inspect(theme, 'query429-retains-warning', true);
    expectFull(queryFailed);
    assert.equal(queryFailed.compact.stale, 'true');
    assert.equal(queryFailed.bar.opacity, '0.5');
    assert.match(await section(page, '账号额度').innerText(), /额度查询暂时受限.*显示.*读数/);

    await page.clock.runFor(13000);
    await page.waitForFunction(() => document.querySelector('.dashboard-usage-quota')?.textContent === '5h 0%');
    const pending = await inspect(theme, 'reset-awaiting-reading', true);
    expectNormal(pending);
    assert.equal(pending.detail.text, '0%');
    assert.equal(pending.bar.width, '0%', 'the projected reset agrees with the compact reading');
    assert.equal(pending.bar.stale, 'true');
    assert.equal(await page.evaluate(() => (window as any).snapshot.quota.windows.length), 0,
      'a failed query still has no newly reported samples');
    assert.equal(pending.compact.stale, 'true');
    assert.equal(pending.bar.opacity, '0.5');
    assert.equal(await section(page, '账号额度').locator('.dashboard-badge').count(), 0);
  }
});

test('Antigravity allowance groups the ordinary rows by model family and fits without scrolling', { timeout: 30000 }, async t => {
  const initial = snapshot();
  initial.provider = 'antigravity';
  initial.model = 'gemini-4-hydrogen';
  initial.quota = {
    ...initial.quota, provider_label: 'Gemini', source_label: 'Antigravity', windows: [
      { id: 'five_hour', scope: 'Gemini Models', label: 'Five Hour Limit Remaining', unit: 'percent', used_percent: 2, window_minutes: 300, resets_at: iso(3.4 * 3600000) },
      { id: 'claude_and_gpt_models_five_hour', scope: 'Claude and GPT models', unit: 'percent', used_percent: 0, window_minutes: 300, resets_at: iso(5 * 3600000) },
      { id: 'gemini_models_weekly', scope: 'Gemini Models', unit: 'percent', used_percent: 74, window_minutes: 10080, resets_at: iso(93 * 3600000) },
      { id: 'claude_and_gpt_models_weekly', scope: 'Claude and GPT models', unit: 'percent', used_percent: 9, window_minutes: 10080, resets_at: iso(97 * 3600000) },
    ],
  };
  const { page } = await fixture(t, initial);
  await open(page);
  await page.waitForSelector('.ag-quota-group');
  const quota = section(page, '账号额度');
  // The current model's family leads and is marked; full names are kept.
  assert.deepEqual(await quota.locator('.ag-quota-group').allTextContents(), ['Gemini Models当前模型', 'Claude and GPT models']);
  assert.equal(await quota.locator('.ag-quota-group[data-current="true"]').count(), 1);
  // Rows reuse the panel's own grid and read as used, like the context row and the compact control.
  assert.deepEqual(await quota.locator('.dashboard-quota-row .dashboard-usage-row-label').allTextContents(), ['5 小时', '每周', '5 小时', '每周']);
  assert.deepEqual(await quota.locator('.dashboard-quota-row .dashboard-usage-row-value').allTextContents(), ['2%', '74%', '0%', '9%']);
  assert.match((await quota.locator('.dashboard-quota-row').nth(1).locator('.dashboard-usage-row-label').getAttribute('title'))!, /Gemini Models · 每周额度\n按当前速度约.*耗尽/);
  const columns = await page.evaluate(() => [...document.querySelectorAll('.dashboard-track')].map(el => Math.round(el.getBoundingClientRect().left)));
  assert.equal(new Set(columns).size, 1, 'quota bars align with the context bar');
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await fits(page);
    assert.equal(
      await page.locator('.dashboard-popover').evaluate(el => el.scrollHeight <= el.clientHeight + 1),
      true,
      'popover shows the whole panel without inner scrolling',
    );
    const names = await quota.locator('.ag-quota-group').evaluateAll(els => els.every(el => el.scrollWidth <= el.clientWidth + 1));
    assert.equal(names, true, 'model names are never clipped');
    await page.locator('.dashboard-popover').screenshot({ path: path.join(evidence, `antigravity-rows-${theme}.png`) });
  }
});

test('compact quota bar shows auth/offline status instead of awaiting update when expired cache cannot refresh', { timeout: 30000 }, async (t) => {
  const expired = snapshot();
  expired.quota = {
    ...expired.quota,
    status: 'unavailable',
    reason: 'auth_required',
    stale: true,
    observed_at: iso(-2 * 86400000),
    windows: [
      { id: 'five_hour', unit: 'percent', used_percent: 46, window_minutes: 300, resets_at: iso(-3600000) },
      { id: 'seven_day', unit: 'percent', used_percent: 51, window_minutes: 10080, resets_at: iso(-1800000) },
    ],
  };
  const { page, update } = await fixture(t, expired);
  await page.waitForFunction(() => document.querySelector('.dashboard-usage-quota')?.textContent?.includes('未登录'));
  assert.equal(await page.locator('.dashboard-usage-quota').count(), 1);
  assert.equal(await page.locator('.dashboard-usage-quota').innerText(), '额度 未登录');
  await open(page);
  assert.match(await section(page, '账号额度').innerText(), /Agent 认证不可用/);
  assert.match(await section(page, '账号额度').innerText(), /5 小时[\s\S]*0%[\s\S]*(?:4时5\d分后|5时0分后)/);

  await update({ ...expired, quota: { ...expired.quota, reason: 'node_disconnected' } });
  await page.waitForFunction(() => document.querySelector('.dashboard-usage-quota')?.textContent?.includes('节点离线'));
  assert.equal(await page.locator('.dashboard-usage-quota').innerText(), '节点离线');
});

test('Claude turn completion skips redundant dashboard.quota.refresh when native rate_limit_event is already fresh', { timeout: 30000 }, async (t) => {
  const fresh = snapshot();
  fresh.quota = { ...fresh.quota, observed_at: iso(-5000), stale: false };
  const { page, calls } = await fixture(t, fresh);
  await page.evaluate(() => (window as any).configure({ projectId: 'project', conversationId: 'chat', active: true }));
  await page.clock.runFor(100);
  await page.evaluate(() => (window as any).configure({ projectId: 'project', conversationId: 'chat', active: false }));
  await page.clock.runFor(200);
  assert.equal((await calls()).filter((c) => c.method === 'dashboard.quota.refresh').length, 0);
});

test('Antigravity compact bar collapses to clean icons before first reading and expands with current family quota once readings arrive', { timeout: 45000 }, async (t) => {
  const emptyAg: DashboardSnapshot = {
    ...snapshot(),
    conversation_id: 'ag-fresh',
    session_id: null,
    provider: 'antigravity',
    model: 'gemini-4-neon',
    context: { quality: 'unavailable', used_tokens: null, window_tokens: null, used_percent: null, observed_at: null, stale: false },
    speed: { quality: 'unavailable', tokens_per_second: null, output_tokens: null, duration_ms: null, phase: 'idle', basis: 'generation', observed_at: null, stale: false },
    quota: {
      ...snapshot().quota,
      provider_label: 'Gemini',
      source_label: 'Antigravity',
      windows: [
        { id: 'five_hour', scope: 'Gemini Models', unit: 'percent', used_percent: 2, window_minutes: 300, resets_at: iso(3.4 * 3600000) },
        { id: 'gemini_weekly', scope: 'Gemini Models', unit: 'percent', used_percent: 78, window_minutes: 10080, resets_at: iso(93 * 3600000) },
        { id: 'tp_five_hour', scope: 'Claude and GPT models', unit: 'percent', used_percent: 0, window_minutes: 300, resets_at: iso(5 * 3600000) },
        { id: 'tp_weekly', scope: 'Claude and GPT models', unit: 'percent', used_percent: 9, window_minutes: 10080, resets_at: iso(97 * 3600000) },
      ],
    },
  };
  const { page, update, shot } = await fixture(t, emptyAg, async (p) => {
    await p.waitForSelector('.dashboard-usage[data-compact-empty="true"]');
  });
  const trigger = page.locator('.dashboard-usage');
  assert.equal(await trigger.getAttribute('data-provider'), 'antigravity');
  assert.equal(await trigger.getAttribute('data-compact-empty'), 'true');
  assert.equal((await trigger.innerText()).trim(), '', 'collapsed Antigravity bar hides dashes and normal quota text');
  assert.equal(await trigger.locator('.dashboard-usage-sep').count(), 0);
  assert.equal(await trigger.locator('.dashboard-ring path').count(), 0, 'empty ring renders without center dash');
  assert.equal(await trigger.locator('.dashboard-clawd-badge[data-mascot="cat"]').count(), 1);
  await shot('12-antigravity-collapsed-empty');

  // Popover still exposes full account allowance even while the bar is collapsed.
  await open(page);
  await page.waitForSelector('.ag-quota-group');
  assert.match(await section(page, '账号额度').innerText(), /Gemini Models[\s\S]*78%/);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.dashboard-usage-panel', { state: 'detached' });

  // The first context reading (even before speed is measured) expands the bar with spring
  // motion: the ring is context usage, and no trailing speed dash appears.
  const contextOnly: DashboardSnapshot = {
    ...emptyAg,
    session_id: 'turn-1',
    revision: 2,
    context: { quality: 'reported', used_tokens: 24000, window_tokens: 1000000, used_percent: 2.4, observed_at: iso(1000), stale: false },
  };
  await update(contextOnly);
  assert.equal(await trigger.getAttribute('data-compact-empty'), null);
  assert.equal(await trigger.getAttribute('data-expanding'), 'spring');
  assert.equal(await trigger.locator('.dashboard-context-ring').count(), 1);
  assert.equal(await trigger.locator('.dashboard-context-percent').innerText(), '2.4%');
  assert.deepEqual((await trigger.locator('.dashboard-usage-quota').allInnerTexts()).map((s) => s.trim()), ['5h 2%', '周 78%']);
  assert.equal((await trigger.locator('.dashboard-usage-speed').innerText()).trim(), '', 'missing speed does not render a placeholder dash');
  await shot('13-antigravity-expanded-context-only');
  // Closing the popover re-arms the two fast idle polls the following updates rely on.
  // Escape restored focus to the trigger, so open it with a click rather than focus.
  await trigger.click();
  await page.waitForSelector('.dashboard-usage-panel');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.dashboard-usage-panel', { state: 'detached' });

  // A prompt-cache reading stays in the expanded panel; the bar keeps showing context.
  const firstContext: DashboardSnapshot = {
    ...contextOnly,
    revision: 3,
    cache: {
      last_turn: { hit_rate_percent: 62, cache_read_tokens: 6200, cache_write_tokens: 1800, input_tokens: 2000, calls: 1 },
      session: { hit_rate_percent: 62, cache_read_tokens: 6200, cache_write_tokens: 1800, input_tokens: 2000, calls: 1 },
      observed_at: iso(1000),
      stale: false,
    },
  };
  await update(firstContext);
  assert.equal(await trigger.getAttribute('data-compact-empty'), null);
  assert.equal(await trigger.locator('.dashboard-context-percent').innerText(), '2.4%');
  assert.doesNotMatch(await trigger.innerText(), /62%/);

  // When speed arrives, show the full reading.
  const withSpeed: DashboardSnapshot = {
    ...firstContext,
    revision: 4,
    speed: { quality: 'reported', tokens_per_second: 128.4, output_tokens: 642, duration_ms: 5000, phase: 'complete', basis: 'generation', observed_at: iso(2000), stale: false },
  };
  await update(withSpeed);
  assert.equal((await trigger.locator('.dashboard-usage-speed').innerText()).trim(), '128.4 tok/s');
  await shot('14-antigravity-expanded-full');

  // An urgent exhausted quota stays visible even on a brand-new conversation with no readings.
  const urgentEmpty: DashboardSnapshot = {
    ...emptyAg,
    conversation_id: 'ag-fresh-urgent',
    revision: 1,
    quota: {
      ...emptyAg.quota,
      windows: emptyAg.quota.windows.map((w) => (w.id === 'five_hour' ? { ...w, used_percent: 100 } : w)),
    },
  };
  await page.evaluate((next) => {
    (window as any).snapshot = next;
    (window as any).configure({ projectId: 'project', conversationId: 'ag-fresh-urgent', provider: 'antigravity', active: false });
  }, urgentEmpty);
  await page.waitForFunction(() => document.querySelector('.dashboard-usage .dashboard-usage-quota')?.getAttribute('data-level') === 'full');
  assert.equal(await trigger.getAttribute('data-compact-empty'), null);
  assert.match(await trigger.innerText(), /5h\s*(↻\s*\d|100%)/);
  assert.doesNotMatch(await trigger.innerText(), /已用尽/);
});

test('Codex speed distinguishes estimated calls, measured turn output, and missing or retained aggregates', { timeout: 30000 }, async t => {
  const initial: DashboardSnapshot = {
    ...snapshot(), provider: 'codex', model: 'gpt-test',
    speed: { quality: 'estimated', tokens_per_second: 50, output_tokens: 273, duration_ms: 5460,
      phase: 'complete', basis: 'generation', observed_at: iso(0), stale: false },
  };
  const { page, update } = await fixture(t, initial, p => p.waitForFunction(
    () => document.querySelector('.dashboard-usage-speed')?.textContent === '50 tok/s',
  ).then(() => {}));
  await open(page);
  const speed = section(page, '上次输出速度');
  const headline = speed.locator('.dashboard-speed-main strong');
  const labels = speed.locator('.dashboard-speed-stats dt');
  const stats = speed.locator('.dashboard-speed-stats dd');
  assert.equal(await headline.innerText(), '50');
  assert.match(await headline.getAttribute('title') ?? '', /273 tok.*5\.46 s/);
  assert.deepEqual(await stats.allTextContents(), ['—', '273 tok', '—'], 'a legacy rate is not a peak or a turn average');

  const measured: DashboardSnapshot = {
    ...initial, revision: 2,
    speed: { ...initial.speed, output_tokens: 1180, duration_ms: 13000, tokens_per_second: 1180 / 13,
      samples: [{ at: 1, output_tokens: 1000, tokens_per_second: 100 }, { at: 2, output_tokens: 180, tokens_per_second: 60 }] },
  };
  await update(measured);
  assert.equal(await headline.innerText(), '60');
  assert.match(await headline.getAttribute('title') ?? '', /180 tok.*3 s/);
  assert.deepEqual(await labels.allTextContents(), ['本轮平均', '计速输出', '近期峰值']);
  assert.deepEqual(await stats.allTextContents(), ['90.8 tok/s', '1.2K tok', '100 tok/s']);
  assert.equal(await stats.nth(1).getAttribute('title'), '1,180 tok');
  assert.equal(await page.locator('.dashboard-usage-speed').textContent(), '90.8 tok/s');
  await page.evaluate(() => (window as any).configure({ projectId: 'project', conversationId: 'chat', provider: 'codex', active: true }));
  await update({ ...measured, revision: 3, session_id: 'next-turn', speed: { ...measured.speed, stale: true } });
  assert.match(await speed.locator('.dashboard-speed-title').textContent() ?? '', /上次输出速度/);
  assert.deepEqual(await labels.allTextContents(), ['上次平均', '上次计速输出', '近期峰值']);
  assert.deepEqual(await stats.allTextContents(), ['90.8 tok/s', '1.2K tok', '100 tok/s']);

  await update({ ...measured, revision: 4, session_id: 'next-turn', speed: {
    ...measured.speed, phase: 'streaming', output_tokens: 240, duration_ms: 3000, tokens_per_second: 80,
    samples: [...measured.speed.samples!, { at: 3, output_tokens: 240, tokens_per_second: 80 }],
  } });
  assert.deepEqual(await labels.allTextContents(), ['本轮平均', '计速输出', '近期峰值']);
  assert.deepEqual(await stats.allTextContents(), ['80 tok/s', '240 tok', '100 tok/s']);
});

test('Antigravity speed stats show recent rolling average while Claude retains turn average', { timeout: 30000 }, async (t) => {
  const ag: DashboardSnapshot = {
    ...snapshot(),
    provider: 'antigravity',
    model: 'gemini-4-neon',
    speed: {
      quality: 'estimated',
      tokens_per_second: 180.6,
      output_tokens: 132400,
      duration_ms: 733111,
      phase: 'complete',
      basis: 'generation',
      observed_at: iso(-1000),
      stale: false,
      samples: [
        { tokens_per_second: 100, output_tokens: 10000, at: 1 },
        { tokens_per_second: 120, output_tokens: 12000, at: 2 },
        { tokens_per_second: 180.6, output_tokens: 132400, at: 3 },
      ],
    },
  };
  const { page, update } = await fixture(t, ag, async (p) => {
    await p.waitForFunction(() => document.querySelector('.dashboard-usage-speed')?.textContent === '180.6 tok/s');
  });
  await open(page);
  const stats = section(page, '上次输出速度').locator('.dashboard-speed-stats');
  assert.deepEqual(await stats.locator('dt').allTextContents(), ['近期平均', '输出', '峰值']);
  assert.deepEqual(
    (await stats.locator('dd').allTextContents()).map((s) => s.trim()),
    ['133.5 tok/s', '132.4K tok', '180.6 tok/s'],
  );

  // While streaming the next Antigravity turn, live estimated speed refreshes values and explains calibration.
  await page.evaluate((next) => {
    (window as any).snapshot = next;
    (window as any).configure({ projectId: 'project', conversationId: 'chat', provider: 'antigravity', active: true });
  }, {
    ...ag,
    revision: 2,
    speed: {
      quality: 'estimated',
      tokens_per_second: 162.4,
      output_tokens: 3400,
      duration_ms: 20936,
      phase: 'streaming',
      basis: 'generation',
      observed_at: iso(0),
      stale: false,
      samples: [
        { tokens_per_second: 100, output_tokens: 10000, at: 1 },
        { tokens_per_second: 120, output_tokens: 12000, at: 2 },
        { tokens_per_second: 180.6, output_tokens: 132400, at: 3 },
        { tokens_per_second: 210.2, output_tokens: 3400, at: 4 },
      ],
    },
  });
  await page.waitForFunction(() => document.querySelector('.dashboard-usage-speed')?.textContent === '210.2 tok/s');
  assert.doesNotMatch(await section(page, '上次输出速度').innerText(), /上次读数|实时估算/);

  // Before the first live sample of a streaming turn arrives, recent average stays populated from history samples.
  await update({
    ...ag,
    revision: 3,
    speed: {
      ...ag.speed,
      quality: 'unavailable',
      tokens_per_second: null,
      output_tokens: null,
      duration_ms: null,
      phase: 'streaming',
    },
  });
  assert.equal((await stats.locator('dd').first().innerText()).trim(), '133.5 tok/s');

  // Claude keeps per-turn weighted average (distinct from per-call latest/mean).
  await page.evaluate((next) => {
    (window as any).snapshot = next;
    (window as any).configure({ projectId: 'project', conversationId: 'chat', provider: 'claude', active: false });
  }, {
    ...snapshot(),
    revision: 4,
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    speed: {
      quality: 'reported',
      tokens_per_second: 200,
      output_tokens: 600,
      duration_ms: 3000,
      phase: 'complete',
      basis: 'generation',
      observed_at: iso(0),
      stale: false,
      samples: [
        { tokens_per_second: 100, output_tokens: 100, at: 1 },
        { tokens_per_second: 250, output_tokens: 500, at: 2 },
      ],
    },
  });
  await page.waitForFunction(() => document.querySelector('.dashboard-speed-stats dt')?.textContent === '本轮平均');
  assert.deepEqual(await stats.locator('dt').allTextContents(), ['本轮平均', '输出', '峰值']);
  assert.equal((await stats.locator('dd').first().innerText()).trim(), '200 tok/s');
  // The status bar weights recent calls by tokens (600 tok over 1 s + 2 s), not the latest call's 250.
  assert.equal((await page.locator('.dashboard-usage-speed').innerText()).trim(), '200 tok/s');
  assert.match(await page.locator('.dashboard-speed-value').last().innerText(), /250/, 'the popover still leads with the latest call');
});

test('Codex banked reset requires confirmation and displays the refreshed quota', async t => {
  const data = snapshot();
  data.provider = 'codex';
  data.quota.provider_label = 'Codex';
  data.quota.reset_credits = { available_count: 1, credits: [{ id: 'credit', title: 'Full reset' }] };
  const { page, calls } = await fixture(t, data);
  await open(page);
  const row = page.locator('.dashboard-reset-credit');
  assert.match(await row.innerText(), /×1 · Full reset/);
  await row.getByText('应用重置卡').click();
  assert.match(await row.innerText(), /5h 80%.*40%/);
  await row.getByText('取消', { exact: true }).click();
  const resets = async () => (await calls()).filter(call => call.method === 'dashboard.quota.consume_reset_credit');
  assert.equal((await resets()).length, 0);
  await row.getByText('应用重置卡').click();
  await row.getByText('确认', { exact: true }).click();
  await row.getByText('已成功重置 Codex 额度').waitFor();
  assert.equal((await resets()).length, 1);
  assert.equal((await resets())[0].params.credit_id, 'credit');
  assert.equal(await row.locator('button').count(), 0);
});
