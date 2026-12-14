export type BrowserVisualMode = 'acting' | 'typing' | 'key' | 'scroll' | 'upload' | 'reading' | 'waiting' | 'thinking' | 'attention';
export type BrowserVisualTargetBox = { left: number; top: number; width: number; height: number; radius?: number };
type Point = { x: number; y: number };
export interface BrowserVisualStepInput {
  x?: number;
  y?: number;
  mode: BrowserVisualMode;
  label: string;
  agentName?: string;
  ripple?: boolean;
  press?: boolean;
  targetBox?: BrowserVisualTargetBox | null;
  scrollDir?: 'up' | 'down' | 'left' | 'right';
  keycap?: string;
  autoThinkAfterMs?: number;
  fastMode?: boolean;
  leaseMs?: number;
}

export function shouldUseFastCursor(): boolean {
  return process.env.CROSSNODE_FAST_CURSOR === '1' || process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
}

export function computeCursorGlideMs(from: Point | null, to: Point, fastMode = false): number {
  const distance = from ? Math.hypot(to.x - from.x, to.y - from.y) : 90;
  return fastMode || distance < 6 ? 0 : Math.round(Math.min(340, Math.max(150, 140 + distance * 0.22)));
}

export function actionVisual(step: {
  action: string; delta_x?: number; delta_y?: number; value?: unknown; paths?: string[]; wait_state?: string; timeout_ms?: number;
}, name?: string): BrowserVisualStepInput {
  const action = step.action;
  switch (action) {
    case 'press': {
      const key = String(step.value || 'Enter');
      return { mode: 'key', label: '按键', keycap: key === 'Enter' ? '↵ Enter' : key === 'Escape' ? 'Esc' : key, press: true };
    }
    case 'scroll': {
      const dx = step.delta_x ?? 0, dy = step.delta_y ?? 480;
      const horizontal = Math.abs(dx) > Math.abs(dy);
      return { mode: 'scroll', scrollDir: horizontal ? dx < 0 ? 'left' : 'right' : dy < 0 ? 'up' : 'down',
        label: horizontal ? '横向滚动' : dy < 0 ? '向上滚动' : '向下滚动' };
    }
    case 'type': case 'fill': case 'clear':
      return { mode: 'typing', label: action === 'clear' ? '清空输入…' : '正在输入…' };
    case 'upload': case 'drop_files':
      return { mode: 'upload', label: '正在上传 ' + (step.paths?.length ?? 0) + ' 个文件…', autoThinkAfterMs: 0 };
    case 'wait': case 'wait_for':
      return { mode: 'waiting', leaseMs: Math.max(90_000, (step.timeout_ms ?? 0) + 1000), label: step.wait_state === 'stable' ? '等待生成完成…' : '等待页面就绪…' };
    case 'drag': return { mode: 'acting', label: '拖拽中…' };
    case 'select': return { mode: 'acting', label: '选择选项…' };
    case 'check': case 'uncheck': return { mode: 'acting', label: action === 'check' ? '勾选…' : '取消勾选…', press: true };
    default: {
      const label = action === 'hover' ? '悬停' : action === 'dblclick' ? '双击' : '点击';
      return { mode: 'acting', label: name ? label + '「' + name.slice(0, 12) + '」' : label, ripple: action !== 'hover' };
    }
  }
}

// The page realm has no access to host imports or bundler helpers.
const css = `
*{box-sizing:border-box;pointer-events:none}
.cn-aura,.cn-target-box,.cn-cursor-wrap,.cn-trail-dot,.ring{position:fixed}
.cn-aura{inset:0;box-shadow:inset 0 0 22px rgba(59,130,246,.14);animation:pulse 3s ease-in-out infinite;transition:opacity 220ms}
.cn-aura:before{content:"";position:absolute;inset:0;padding:2px;background:linear-gradient(115deg,rgba(99,102,241,.72),rgba(59,130,246,.75));mask:linear-gradient(white 0 0) content-box,linear-gradient(white 0 0);mask-composite:exclude}
.cn-aura[data-tone=attention]{box-shadow:inset 0 0 22px #f59e0b33}
.cn-aura[data-tone=attention]:before{background:rgba(245,158,11,.8)}
.cn-target-box{border:2px solid rgba(59,130,246,.85);background:rgba(59,130,246,.10);opacity:0;transition:opacity .18s}
.cn-target-box[data-mode=typing]{border-color:rgba(99,102,241,.9);animation:pulse 1s infinite}
.cn-target-box[data-mode=upload]{border:2px dashed rgba(59,130,246,.9)}
.cn-cursor-wrap{left:0;top:0;filter:drop-shadow(0 3px 5px #0f172a55)}
.cn-cursor-wrap.thinking{animation:float 2.6s ease-in-out infinite}
svg{display:block;transform-origin:2px 2px}
.pill{position:absolute;display:flex;align-items:center;gap:6px;padding:5px 10px;border-radius:99px;background:rgba(15,23,42,.86);backdrop-filter:blur(10px);border:1px solid #ffffff29;color:white;font:500 12px/16px system-ui,sans-serif;white-space:nowrap;width:max-content;max-width:calc(100vw - 12px);overflow:hidden}
.label,.cn-kbd{overflow:hidden;text-overflow:ellipsis}
.cn-kbd{border:1px solid #ffffff55;border-radius:4px;padding:0 4px;background:#ffffff18}
.cn-spinner,.radar{flex:none;width:12px;height:12px;border-radius:50%;border:2px solid #93c5fd66;border-top-color:white;animation:spin .8s linear infinite}
.radar{border-color:#93c5fd;animation:pulse 1s infinite}
.live,.attention,.cn-typing-dots i{display:block;background:#38bdf8;border-radius:50%;width:7px;height:7px}
.attention,.upload{color:#93c5fd;animation:pulse 1s infinite}
.attention{background:#fbbf24}
.cn-typing-dots{display:flex;gap:2px}
.cn-typing-dots i{width:4px;height:4px;animation:bounce .8s infinite alternate}
.cn-typing-dots i:nth-child(2){animation-delay:.13s}
.cn-typing-dots i:last-child{animation-delay:.26s}
.cn-trail-dot,.ring{border-radius:50%;width:6px;height:6px;margin:-3px;background:#60a5fa;box-shadow:0 0 7px #60a5fa;animation:fade .24s forwards}
.ring{width:22px;height:22px;margin:-11px;background:transparent;border:1px solid #60a5fa;animation:ripple .48s ease-out forwards}
.outer{background:#60a5fa38;animation-name:bloom}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes pulse{50%{opacity:.56}}
@keyframes bounce{50%{transform:translateY(-3px)}}
@keyframes float{0%,100%{translate:0 -3px}50%{translate:0 3px}}
@keyframes fade{to{opacity:0}}
@keyframes ripple{to{transform:scale(2);opacity:0}}
@keyframes bloom{to{transform:scale(3);opacity:0}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;

const update = `(p => {
  const vw=innerWidth, vh=innerHeight, reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
  const x0=vw*.56, y0=vh*.44;
  let c=window.__crossnodeAgentCursor;
  if(!c?.host?.isConnected || c.dismissed){
    c?.dismiss?.();
    c?.host?.remove();
    document.querySelectorAll('[data-crossnode-agent-cursor="1"]').forEach(el=>el.remove());
    const host=document.createElement('div');
    host.dataset.crossnodeAgentCursor='1';
    host.setAttribute('aria-hidden','true');
    host.inert=true;
    host.style.cssText='all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none!important;overflow:hidden;opacity:1';
    const root=host.attachShadow({mode:'closed'});
    function add(cls,parent=root,tag='div'){
      const el=document.createElement(tag);
      el.className=cls;
      parent.append(el);
      return el;
    }
    add('',root,'style').textContent=${JSON.stringify(css)};
    const aura=add('cn-aura'), box=add('cn-target-box'), wrap=add('cn-cursor-wrap');
    function vector(tag,attrs,parent){
      const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
      for(const [key,value] of Object.entries(attrs))node.setAttribute(key,value);
      parent?.append(node);
      return node;
    }
    const svg=vector('svg',{width:26,height:30,viewBox:'0 0 26 30'});
    const gradient=vector('linearGradient',{id:'blue',x2:1,y2:1},vector('defs',{},svg));
    vector('stop',{'stop-color':'#3b82f6'},gradient);
    vector('stop',{offset:1,'stop-color':'#4f46e5'},gradient);
    vector('path',{d:'M2 2L23 16L13 17L7 26Z',fill:'url(#blue)',stroke:'white',
      'stroke-width':1.75,'stroke-linejoin':'round'},svg);
    wrap.append(svg);
    const pill=add('pill',wrap);
    document.documentElement.append(host);
    if(!reduced) host.animate([{opacity:0},{opacity:1}],220);
    c=window.__crossnodeAgentCursor={host,x:x0,y:y0,dismissed:false};
    if(p.x!=null && Math.hypot(p.x-x0,p.y-y0)<40)c.x+=x0>90?-90:90;
    const ctrl=c;
    ctrl.dismiss=(cleanup)=>{
      if(ctrl.dismissed)return;
      ctrl.dismissed=true;
      cancelAnimationFrame(ctrl.frame);
      clearTimeout(ctrl.think); clearTimeout(ctrl.fade); clearTimeout(ctrl.lease);
      removeEventListener('resize',ctrl.position);
      host.style.transition=reduced?'none':'opacity 180ms';
      host.style.opacity='0';
      setTimeout(()=>{
        host.remove();
        if(window.__crossnodeAgentCursor===ctrl){
          if(cleanup)cleanup();
          else Reflect.deleteProperty(window,'__crossnodeAgentCursor');
        }
      },reduced?0:180);
    };
    ctrl.position=()=>{
      const {x,y}=ctrl, w=innerWidth,h=innerHeight;
      wrap.style.transform='translate3d('+x+'px,'+y+'px,0)';
      const pw=pill.offsetWidth, ph=pill.offsetHeight;
      pill.style.left=Math.max(6-x,Math.min(w-x-pw-6,x>w-180?-pw-8:16))+'px';
      pill.style.top=Math.max(6-y,Math.min(h-y-ph-6,y>h-56?-ph-8:20))+'px';
    };
    addEventListener('resize',ctrl.position);
    ctrl.status=(mode,label,input)=>{
      ctrl.mode=mode;ctrl.label=label;
      aura.dataset.tone=mode==='attention'?'attention':'active';
      wrap.classList.toggle('thinking',mode==='thinking');
      pill.replaceChildren();
      const icon=add(({thinking:'cn-spinner',waiting:'cn-spinner',typing:'cn-typing-dots',reading:'radar',acting:'live',key:'cn-kbd'})[mode]||mode,pill,mode==='key'?'kbd':'span');
      if(mode==='typing')for(let i=0;i<3;i++)add('',icon,'i');
      if(mode==='scroll')icon.textContent=({up:'↑',down:'↓',left:'←',right:'→'})[input.scrollDir]||'↓';
      if(mode==='upload')icon.textContent='↑';
      if(mode==='key')icon.textContent=input.keycap||'↵ Enter';
      add('label',pill,'span').textContent=label;
      if(!reduced)pill.animate([{opacity:.65},{opacity:1}],150);
      ctrl.position();
    };
    ctrl.target=(r,mode)=>{
      box.dataset.mode=r?mode:'';
      box.style.opacity=r?'1':'0';
      if(r)Object.assign(box.style,{left:r.left+'px',top:r.top+'px',width:r.width+'px',height:r.height+'px',borderRadius:(r.radius??5)+'px'});
    };
    ctrl.effect=cls=>{
      const dot=add(cls);
      dot.style.left=ctrl.x+'px';dot.style.top=ctrl.y+'px';
      setTimeout(()=>dot.remove(),cls==='cn-trail-dot'?250:490);
    };
    ctrl.press=()=>{
      svg.animate([{transform:'scale(.84)'},{transform:'scale(1)'}],110);
      ctrl.effect('ring');ctrl.effect('ring outer');
    };
  }
  cancelAnimationFrame(c.frame);
  clearTimeout(c.think);clearTimeout(c.fade);clearTimeout(c.lease);
  c.lease=setTimeout(c.dismiss,p.leaseMs??90000);
  c.status(p.mode,p.label,p);
  const confirmingUpload=p.mode==='upload' && p.targetBox===undefined && p.autoThinkAfterMs!==0;
  if(!confirmingUpload)c.target(p.targetBox,p.mode);
  const sx=c.x,sy=c.y,dx=(p.x??sx)-sx,dy=(p.y??sy)-sy,d=Math.hypot(dx,dy);
  const glideMs=p.fastMode||reduced||d<6?0:Math.round(Math.min(340,Math.max(150,140+d*.22)));
  const bow=Math.min(32,Math.max(6,d*.08))/(d||1), start=performance.now();
  let dots=0;
  function move(now){
    const t=glideMs?Math.min(1,Math.max(0,(now-start)/glideMs)):1;
    const u=1-Math.pow(1-t,3),bend=2*u*(1-u)*bow;
    c.x=sx+dx*u-dy*bend;c.y=sy+dy*u+dx*bend;c.position();
    if(t<1){
      if(d>=40 && u>(dots+1)/5 && dots<4){c.effect('cn-trail-dot');dots++}
      c.frame=requestAnimationFrame(move);
      return;
    }
    if(!reduced && (p.press||p.ripple))c.press();
    if(p.targetBox && !['upload','typing'].includes(p.mode))c.fade=setTimeout(()=>c.target(null),700);
    const delay=p.autoThinkAfterMs??(['thinking','attention','waiting'].includes(p.mode)?0:650);
    if(delay>0)c.think=setTimeout(()=>c.status('thinking',(p.agentName||'AI')+' 思考中…',{}),delay);
  }
  move(start);
  return {ok:true,glideMs};
})`;

export function buildVisualCursorUpdateScript(input: BrowserVisualStepInput): string {
  return update + '(' + JSON.stringify(input) + ')';
}
// Accept an already resolved viewport point without a second bridge round trip.
export function buildLocatedVisualCursorScript(input: BrowserVisualStepInput): string {
  return `(point => {
    const p = ${JSON.stringify(input)};
    if (point.targetLabel && ['点击','双击','悬停'].includes(p.label)) p.label += '「' + point.targetLabel + '」';
    return ${update}({...p,x:point.x,y:point.y,targetBox:point.rect});
  })`;
}

export function buildVisualCursorThinkingScript(agentName = 'AI', label?: string, leaseMs?: number): string {
  return buildVisualCursorUpdateScript({ mode: 'thinking', label: label || (agentName || 'AI') + ' 思考中…', leaseMs });
}
export function buildVisualCursorHideForScreenshotScript(): string {
  return `(() => {const c=window.__crossnodeAgentCursor;if(c){
    c.hidden=(c.hidden||0)+1;c.host.style.display='none';c.host.style.visibility = 'hidden';
  }})()`;
}
export function buildVisualCursorRestoreAfterScreenshotScript(): string {
  return `(() => {const c=window.__crossnodeAgentCursor;if(c&&!c.dismissed){
    c.hidden=Math.max(0,(c.hidden||1)-1);
    if(!c.hidden){c.host.style.display='';c.host.style.visibility='';c.position()}
  }})()`;
}
export function buildVisualCursorDismissScript(): string {
  return `(() => {
    const c=window.__crossnodeAgentCursor;
    if(c)c.dismiss(()=>{delete window.__crossnodeAgentCursor});
  })()`;
}
