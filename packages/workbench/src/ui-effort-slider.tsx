import { t as tr, useLocale } from './lib-i18n.ts';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { sortEffortList } from './lib-effort-order.ts';
import './styles-effort-slider.css';

/** One position on the effort slider. `id: null` is "Default" (follow the model / Agent). */
export type EffortStop = { id: string | null; label: string; description?: string };

const RANK = ['disabled', 'none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

/**
 * Some catalogues ship a level whose raw id reads like a flag rather than a level (GPT-6.3's
 * `persistent`). The stop keeps its id for ordering and submission; only the visible name changes.
 */
export function effortDisplayLabel(id: string | null, label: string): string {
  if (id && id.toLowerCase() === 'persistent') return tr('持续', 'Persistent');
  return label;
}
/** High and above wear the aurora foil and get rising motes. */
const isFoil = (id: string | null) => !!id && RANK.indexOf(id.toLowerCase()) >= RANK.indexOf('high');

const AURORA: Array<[number, [number, number, number]]> = [
  [0, [20, 184, 166]],
  [0.28, [6, 182, 212]],
  [0.52, [59, 130, 246]],
  [0.76, [139, 92, 246]],
  [1, [217, 70, 239]],
];
/** Colour of the aurora ramp at `f` (0…1), for the orb's dot and the landing ring. */
export function auroraAt(f: number): string {
  f = Math.max(0, Math.min(1, f));
  for (let i = 1; i < AURORA.length; i++) {
    const [p1, c1] = AURORA[i]!;
    const [p0, c0] = AURORA[i - 1]!;
    if (f <= p1) {
      const k = (f - p0) / (p1 - p0);
      return `rgb(${c0.map((c, j) => Math.round(c + (c1[j]! - c) * k)).join(',')})`;
    }
  }
  return `rgb(${AURORA[AURORA.length - 1]![1].join(',')})`;
}

const PAD = 13;
const OFFSCREEN: CSSProperties = { left: -10000, top: 0 };
const DEBOUNCE_MS = 260;

function viewportTopInset(): number {
  const bar = document.querySelector<HTMLElement>('.app-titlebar');
  if (!bar) return 8;
  const rect = bar.getBoundingClientRect();
  return rect.height > 0 && rect.bottom > 0 ? Math.ceil(rect.bottom) + 8 : 8;
}

/**
 * Slider position for a saved value. An explicit level sits on its own stop. With no explicit level
 * (following the default) it sits on the level in effect, then the model's default, then the middle.
 */
function stopIndexFor(stops: EffortStop[], id: string | null, ...fallbacks: Array<string | null | undefined>) {
  for (const want of [id, ...fallbacks]) {
    if (want === undefined || (want === null && want !== id)) continue;
    const i = stops.findIndex((stop) => stop.id === want);
    if (i >= 0) return i;
  }
  return Math.max(0, Math.floor((stops.length - 1) / 2));
}

type EngineEls = {
  root: HTMLDivElement;
  hit: HTMLDivElement;
  fill: HTMLDivElement;
  fillInner: HTMLDivElement;
  orb: HTMLDivElement;
  face: HTMLDivElement;
  dot: HTMLSpanElement;
  ripples: HTMLSpanElement;
  canvas: HTMLCanvasElement;
  labels: HTMLDivElement;
};
type EngineHooks = {
  /** The stop under the orb changed (`dragging` while the pointer holds it). */
  live(index: number, dragging: boolean): void;
  /** The user settled on a stop (release, click, key). */
  commit(index: number): void;
  level(index: number): { energy: number; foil: boolean };
};
export type EffortEngine = ReturnType<typeof createEffortEngine>;

/**
 * The slider's motion, kept outside React so it can run at frame rate:
 * - a spring carries the orb to its stop (drag, fling with velocity, click, keys);
 * - "jelly": the orb stretches along the rail while travelling and squashes briefly on
 *   arrival, while its centre dot trails behind like liquid — all horizontal, no hopping;
 * - landing: a ring leaves the orb, the level label pops and the fill/halo brighten once;
 * - fast mode: thin light streaks and glints race through the filled part of the rail.
 */
export function createEffortEngine(els: EngineEls, hooks: EngineHooks, n: number) {
  const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const s = {
    n,
    W: els.hit.offsetWidth || 304,
    index: 0,
    live: -1,
    x: 0,
    land: -1,
    landSide: 0,
    fast: false,
    alive: true,
  };
  els.root.style.setProperty('--W', s.W + 'px');
  const xs = (i: number) => PAD + (s.n > 1 ? (i / (s.n - 1)) * (s.W - 2 * PAD) : 0);
  const nearest = (x: number) =>
    Math.max(0, Math.min(s.n - 1, Math.round(((x - PAD) / Math.max(1, s.W - 2 * PAD)) * (s.n - 1))));
  const timers = new Set<number>();
  const later = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timers.delete(id);
      if (s.alive) fn();
    }, ms);
    timers.add(id);
  };

  /* ---- spring (sub-stepped semi-implicit Euler) ---- */
  const STIFF = 420;
  const DAMP = 29;
  let sx = 0;
  let sv = 0;
  let target = 0;
  let sraf = 0;
  let slast = 0;
  const springTick = (t: number) => {
    const dt = Math.min(0.034, Math.max(0.001, (t - slast) / 1000));
    slast = t;
    for (let i = 0, h = dt / 6; i < 6; i++) {
      sv += (-STIFF * (sx - target) - DAMP * sv) * h;
      sx += sv * h;
    }
    if (Math.abs(sv) < 3 && Math.abs(sx - target) < 0.15) {
      sx = target;
      sv = 0;
      sraf = 0;
      paint(sx);
      return;
    }
    paint(sx);
    sraf = requestAnimationFrame(springTick);
  };
  const spring = {
    set(v: number) {
      cancelAnimationFrame(sraf);
      sraf = 0;
      sx = v;
      sv = 0;
      paint(sx);
    },
    jump(v: number) {
      cancelAnimationFrame(sraf);
      sraf = 0;
      sx = v;
      sv = 0;
    },
    to(v: number, velocity?: number) {
      target = v;
      if (velocity !== undefined) sv = velocity;
      if (reduce) return spring.set(v);
      if (!sraf) {
        slast = performance.now();
        sraf = requestAnimationFrame(springTick);
      }
    },
    stop() {
      cancelAnimationFrame(sraf);
      sraf = 0;
      sv = 0;
    },
  };

  /* ---- jelly: body stretch + trailing dot, each on its own soft spring ---- */
  const jelly = { s: 0, sv: 0, d: 0, dv: 0, vx: 0, px: 0, pt: 0, raf: 0, still: 0 };
  const wakeJelly = () => {
    if (reduce || jelly.raf) return;
    jelly.px = s.x;
    jelly.pt = performance.now();
    jelly.still = 0;
    jelly.raf = requestAnimationFrame(jellyTick);
  };
  const jellyTick = (t: number) => {
    const dt = Math.min(0.034, Math.max(0.001, (t - jelly.pt) / 1000));
    jelly.pt = t;
    const dx = s.x - jelly.px;
    jelly.px = s.x;
    const raw = Math.abs(dx) > 80 ? 0 : dx / dt; // ignore teleports (layout / re-open)
    jelly.vx += (raw - jelly.vx) * Math.min(1, dt * 28);
    const sTarget = Math.min(0.18, Math.abs(jelly.vx) / 3000);
    const dTarget = Math.max(-3.5, Math.min(3.5, -jelly.vx / 170));
    for (let i = 0, h = dt / 6; i < 6; i++) {
      jelly.sv += (-640 * (jelly.s - sTarget) - 14 * jelly.sv) * h;
      jelly.s += jelly.sv * h;
      jelly.dv += (-380 * (jelly.d - dTarget) - 13 * jelly.dv) * h;
      jelly.d += jelly.dv * h;
    }
    const k = Math.max(-0.09, Math.min(0.2, jelly.s));
    els.face.style.transform = `scale(${(1 + k).toFixed(4)}, ${(1 - k * 0.55).toFixed(4)})`;
    const ad = Math.abs(jelly.d);
    els.dot.style.transform = `translateX(${jelly.d.toFixed(2)}px) scale(${(1 + ad * 0.05).toFixed(3)}, ${(1 - ad * 0.035).toFixed(3)})`;
    const rest =
      Math.abs(jelly.vx) < 2 &&
      Math.abs(jelly.s) < 0.002 &&
      Math.abs(jelly.sv) < 0.03 &&
      Math.abs(jelly.d) < 0.04 &&
      Math.abs(jelly.dv) < 0.3;
    jelly.still = rest && dx === 0 ? jelly.still + 1 : 0; // a few truly still frames, not one
    if (jelly.still >= 4) {
      els.face.style.transform = '';
      els.dot.style.transform = '';
      jelly.s = jelly.sv = jelly.d = jelly.dv = jelly.vx = 0;
      jelly.raf = 0;
      return;
    }
    jelly.raf = requestAnimationFrame(jellyTick);
  };

  /* ---- landing: fires when the orb first reaches (or swings through) its new stop ---- */
  const armLand = (i: number) => {
    if (reduce) return;
    const d = s.x - xs(i);
    if (Math.abs(d) < 1.2) {
      s.land = -1;
      return;
    }
    s.land = i;
    s.landSide = Math.sign(d);
  };
  const land = (i: number) => {
    const ring = document.createElement('span');
    ring.className = 'es-ripple';
    ring.addEventListener('animationend', () => ring.remove());
    els.ripples.appendChild(ring);
    try {
      els.labels
        .querySelector<HTMLElement>(`[data-i="${i}"]`)
        ?.animate([{ scale: '1' }, { scale: '1.14', offset: 0.4 }, { scale: '1' }], {
          duration: 420,
          easing: 'cubic-bezier(.3,1.5,.5,1)',
        });
      els.fillInner.animate([{ filter: 'brightness(1.18) saturate(1.25)' }, { filter: 'none' }], {
        duration: 520,
        easing: 'cubic-bezier(.2,.7,.3,1)',
      });
      els.face.animate([{ opacity: 0.95, filter: 'blur(7px)', offset: 0 }], {
        duration: 560,
        easing: 'ease-out',
        pseudoElement: '::before',
      } as KeyframeAnimationOptions);
    } catch {
      // Decorative only; older engines without individual-transform or pseudo-element animation skip it.
    }
  };

  /* ---- paint ---- */
  const paint = (x: number, dragging = false) => {
    const lo = xs(0);
    const hi = xs(s.n - 1);
    let shown = x;
    if (x > hi) {
      const d = x - hi;
      shown = hi + (d / (1 + d / 40)) * 0.45;
    }
    if (x < lo) {
      const d = lo - x;
      shown = lo - (d / (1 + d / 40)) * 0.45;
    }
    s.x = shown;
    wakeJelly();
    if (s.land >= 0) {
      const d = shown - xs(s.land);
      if (Math.abs(d) < 1.2 || Math.sign(d) !== s.landSide) {
        const at = s.land;
        s.land = -1;
        land(at);
      }
    }
    els.fill.style.width = shown + PAD + 'px';
    els.orb.style.left = shown + 'px';
    els.root.style.setProperty('--cur', auroraAt((shown - lo) / Math.max(1, hi - lo)));
    els.hit.querySelectorAll<HTMLElement>('.es-tick').forEach((tick) => {
      tick.dataset.lit = Number(tick.dataset.x) <= shown + 1 ? '1' : '0';
    });
    const i = nearest(shown);
    if (i !== s.live) {
      s.live = i;
      const level = hooks.level(i);
      els.root.style.setProperty('--glow', (0.18 + level.energy * 0.37).toFixed(2));
      els.root.style.setProperty('--halo', (0.35 + level.energy * 0.35).toFixed(2));
      els.root.style.setProperty('--motes', level.foil ? '1' : '0');
    }
    hooks.live(i, dragging);
  };

  /* ---- fast mode: streaks + glints inside the fill ---- */
  type Particle = {
    glint: boolean;
    x: number;
    y: number;
    len: number;
    v: number;
    a: number;
    w: number;
    age: number;
    ph: number;
  };
  const speed = { ps: [] as Particle[], raf: 0, t: 0, ctx: null as CanvasRenderingContext2D | null };
  const streakWant = (end: number) => Math.max(0, Math.min(18, Math.floor(end / 15)));
  const newStreak = (x?: number): Particle => {
    const len = 14 + Math.random() * 24;
    return {
      glint: false,
      x: x ?? -Math.random() * len,
      y: 2.5 + Math.random() * 9,
      len,
      v: 150 + Math.random() * 160,
      a: 0.42 + Math.random() * 0.4,
      w: Math.random() < 0.35 ? 1.7 : 1.15,
      age: 0,
      ph: 0,
    };
  };
  const newGlint = (): Particle => ({
    glint: true,
    x: -2,
    y: 3 + Math.random() * 8,
    len: 0.7 + Math.random() * 0.6,
    v: 240 + Math.random() * 150,
    a: 0.7 + Math.random() * 0.3,
    w: 0,
    age: 1,
    ph: Math.random() * 6.28,
  });
  const clearSpeed = () => {
    if (speed.ctx) speed.ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
    speed.ps.length = 0;
  };
  const speedTick = (t: number) => {
    if (!s.fast) {
      speed.raf = 0;
      later(() => {
        if (!speed.raf) clearSpeed();
      }, 520); // let the CSS fade finish first
      return;
    }
    const dt = Math.min(0.05, (t - speed.t) / 1000);
    speed.t = t;
    const dpr = window.devicePixelRatio || 1;
    const W = s.W;
    const H = 14;
    const cv = els.canvas;
    if (cv.width !== Math.round(W * dpr) || cv.height !== H * dpr || !speed.ctx) {
      cv.width = Math.round(W * dpr);
      cv.height = H * dpr;
      speed.ctx = cv.getContext('2d');
    }
    const ctx = speed.ctx;
    if (!ctx) {
      speed.raf = 0;
      return;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const end = s.x - 6; // just behind the orb's centre
    const want = streakWant(end);
    let streaks = 0;
    let glints = 0;
    for (const p of speed.ps) p.glint ? glints++ : streaks++;
    // Spawn anywhere in the first half too (fading in), so the stream stays evenly spread.
    if (streaks < want && Math.random() < dt * 45)
      speed.ps.push(newStreak(Math.random() < 0.4 ? undefined : Math.random() * end * 0.55));
    if (glints < Math.ceil(want / 3) && Math.random() < dt * 12) speed.ps.push(newGlint());
    ctx.lineCap = 'round';
    for (let i = speed.ps.length - 1; i >= 0; i--) {
      const p = speed.ps[i]!;
      p.x += p.v * dt;
      p.age += dt;
      const tail = p.len;
      if (p.x - tail > end) {
        speed.ps.splice(i, 1);
        continue;
      }
      const fade = Math.max(0, Math.min(1, (end - p.x) / 22, (p.x + tail) / 16, p.age / 0.16));
      if (p.glint) {
        p.ph += dt * 18;
        const a = p.a * fade * (0.55 + 0.45 * Math.sin(p.ph));
        ctx.shadowColor = 'rgba(255,255,255,.9)';
        ctx.shadowBlur = 4;
        ctx.fillStyle = `rgba(255,255,255,${a.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.len, 0, 6.2832);
        ctx.fill();
        continue;
      }
      const a = p.a * fade;
      ctx.shadowBlur = 0;
      const g = ctx.createLinearGradient(p.x - p.len, 0, p.x, 0);
      g.addColorStop(0, 'rgba(255,255,255,0)');
      g.addColorStop(0.75, `rgba(255,255,255,${(a * 0.55).toFixed(3)})`);
      g.addColorStop(1, `rgba(255,255,255,${a.toFixed(3)})`);
      ctx.strokeStyle = g;
      ctx.lineWidth = p.w;
      ctx.beginPath();
      ctx.moveTo(p.x - p.len, p.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      ctx.shadowColor = 'rgba(255,255,255,.85)';
      ctx.shadowBlur = 5; // glowing head
      ctx.fillStyle = `rgba(255,255,255,${a.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.w * 0.75, 0, 6.2832);
      ctx.fill();
    }
    ctx.shadowBlur = 0;
    speed.raf = requestAnimationFrame(speedTick);
  };

  /* ---- input ---- */
  const commit = (i: number, velocity?: number) => {
    i = Math.max(0, Math.min(s.n - 1, i));
    s.index = i;
    armLand(i);
    spring.to(xs(i), velocity);
    hooks.commit(i);
  };
  let drag: {
    x0: number;
    left: number;
    scale: number;
    moved: boolean;
    samples: Array<{ x: number; t: number }>;
    grab: number;
  } | null = null;
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    els.hit.setPointerCapture?.(e.pointerId);
    const r = els.hit.getBoundingClientRect();
    const scale = r.width / (els.hit.offsetWidth || r.width || 1);
    const px = (e.clientX - r.left) / scale;
    drag = {
      x0: e.clientX,
      left: r.left,
      scale,
      moved: false,
      samples: [{ x: px, t: performance.now() }],
      grab: Math.abs(px - s.x) < 18 ? s.x - px : 0,
    };
    spring.stop();
    els.hit.focus({ preventScroll: true });
  };
  const onMove = (e: PointerEvent) => {
    if (!drag) return;
    const px = (e.clientX - drag.left) / drag.scale;
    if (!drag.moved && Math.abs(e.clientX - drag.x0) < 3) return;
    if (!drag.moved) {
      drag.moved = true;
      els.root.dataset.dragging = '1';
    }
    const now = performance.now();
    drag.samples.push({ x: px, t: now });
    while (drag.samples.length > 2 && now - drag.samples[0]!.t > 90) drag.samples.shift();
    const x = px + drag.grab;
    spring.jump(x);
    paint(x, true);
  };
  const onUp = (e: PointerEvent) => {
    if (!drag) return;
    const current = drag;
    drag = null;
    els.root.dataset.dragging = '0';
    if (!current.moved) return commit(nearest((e.clientX - current.left) / current.scale));
    const a = current.samples[0]!;
    const b = current.samples[current.samples.length - 1]!;
    // A pause before release means no fling.
    const v = performance.now() - b.t > 60 ? 0 : ((b.x - a.x) / Math.max(16, b.t - a.t)) * 1000;
    commit(nearest(sx + v * 0.1), v * 0.4);
  };
  const onKey = (e: globalThis.KeyboardEvent) => {
    const steps: Record<string, number> = {
      ArrowRight: 1,
      ArrowUp: 1,
      ArrowLeft: -1,
      ArrowDown: -1,
      PageUp: 2,
      PageDown: -2,
    };
    let next: number;
    if (e.key in steps) next = s.index + steps[e.key]!;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = s.n - 1;
    else return;
    e.preventDefault();
    const c = Math.max(0, Math.min(s.n - 1, next));
    if (c === s.index) {
      // Already at the end: a small elastic nudge says so.
      spring.set(xs(c) + (next > c ? 10 : -10));
      spring.to(xs(c));
      return;
    }
    commit(c);
  };
  els.hit.addEventListener('pointerdown', onDown);
  els.hit.addEventListener('pointermove', onMove);
  els.hit.addEventListener('pointerup', onUp);
  els.hit.addEventListener('pointercancel', onUp);
  els.hit.addEventListener('keydown', onKey);

  return {
    get index() {
      return s.index;
    },
    /** Open: the orb is already at the saved stop — no run-up from the first stop, no landing effect. */
    intro(i: number) {
      s.index = i;
      s.live = -1;
      s.land = -1;
      target = xs(i);
      spring.set(xs(i));
    },
    /** Follow a value that changed elsewhere. */
    goTo(i: number) {
      s.index = i;
      armLand(i);
      spring.to(xs(i));
    },
    commit,
    setFast(on: boolean, sheen = false) {
      s.fast = on;
      els.root.dataset.fast = on ? '1' : '0';
      if (sheen && on && !reduce) {
        els.fillInner.classList.remove('is-sheen');
        void els.fillInner.offsetWidth;
        els.fillInner.classList.add('is-sheen');
      }
      if (on && !reduce && !speed.raf) {
        speed.t = performance.now();
        if (!speed.ps.length) {
          const end = s.x - 6;
          for (let k = 0; k < streakWant(end); k++) speed.ps.push(newStreak(Math.random() * end));
        }
        speed.raf = requestAnimationFrame(speedTick);
      }
    },
    destroy() {
      s.alive = false;
      cancelAnimationFrame(sraf);
      cancelAnimationFrame(jelly.raf);
      cancelAnimationFrame(speed.raf);
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
      els.hit.removeEventListener('pointerdown', onDown);
      els.hit.removeEventListener('pointermove', onMove);
      els.hit.removeEventListener('pointerup', onUp);
      els.hit.removeEventListener('pointercancel', onUp);
      els.hit.removeEventListener('keydown', onKey);
      els.face.style.transform = '';
      els.dot.style.transform = '';
    },
  };
}

export type EffortFastToggle = {
  on: boolean;
  /** An old saved selection can still be cleared if the model no longer advertises Fast. */
  canEnable?: boolean;
  label: string;
  description: string;
  onToggle: (next?: boolean) => void;
};

/**
 * Reasoning effort for the next turns: a compact chip (one signal bar per level, no text) that
 * opens a popover with a spring slider. The level name lives in the chip's tooltip/aria-label and
 * the popover, so the chip never changes width between levels. Choices are applied after a short
 * pause so sweeping across levels with the keyboard sends one change.
 */
export function EffortControl({
  stops: rawStops,
  value,
  defaultEffort,
  modelDefault,
  labelOf,
  modelName,
  placeholder,
  running,
  disabled,
  busy,
  fast,
  ultracode,
  onOpen,
  onChange,
}: {
  /** Slider positions, "Default" first. One or none means there is nothing to slide. */
  stops: EffortStop[];
  /** The explicit choice; null follows the default. */
  value: string | null;
  /** What "Default" currently resolves to, if known. */
  defaultEffort: string | null;
  /** The selected model's own default level, if known. */
  modelDefault?: string | null;
  labelOf: (id: string) => string;
  modelName: string;
  /** Shown in the popover when there are no levels to choose (loading, unsupported). */
  placeholder?: string;
  running?: boolean;
  disabled?: boolean;
  busy?: boolean;
  fast?: EffortFastToggle | null;
  ultracode?: EffortFastToggle | null;
  onOpen?: () => void;
  onChange: (effort: string | null) => void;
}) {
  useLocale();
  const stops = useMemo(() => sortEffortList(rawStops), [rawStops]);
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties>(OFFSCREEN);
  const [width, setWidth] = useState(0);
  const [index, setIndex] = useState(0);
  const [active, setActive] = useState(-1);
  const [dragLive, setDragLive] = useState<number | null>(null);
  // A level picked here but not yet confirmed by the saved conversation.
  const [selected, setSelected] = useState<{ id: string | null } | null>(null);
  const [fastOverride, setFastOverride] = useState<boolean | null>(null);
  const [ultracodeOverride, setUltracodeOverride] = useState<boolean | null>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const hit = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);
  const fillInner = useRef<HTMLDivElement>(null);
  const orb = useRef<HTMLDivElement>(null);
  const face = useRef<HTMLDivElement>(null);
  const dot = useRef<HTMLSpanElement>(null);
  const ripples = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);
  const engine = useRef<EffortEngine | null>(null);
  const pending = useRef<{ id: string | null; timer: number } | null>(null);
  const latest = useRef({ stops, value, onChange });
  latest.current = { stops, value, onChange };

  const effective = selected ? selected.id : value;
  const shown = effective ?? defaultEffort;
  const n = stops.length;
  const sliderOn = n > 1;
  const stopsKey = stops.map((stop) => stop.id ?? '').join('|');
  const text = shown ? labelOf(shown) : 'Default';
  const barIndex = shown ? stops.findIndex((stop) => stop.id === shown) : -1;
  // One bar per level the model offers, lit up to the current one (none when the level is unknown
  // or not listed). With nothing to slide, the classic three bars stand in.
  const barCount = sliderOn ? n : 3;
  const lit = sliderOn ? barIndex + 1 : shown ? 2 : 1;
  const hasFast = !!fast;
  const fastSelected = fastOverride ?? fast?.on ?? false;
  const fastOn = fast?.canEnable !== false && fastSelected;
  const ultracodeSelected = ultracodeOverride ?? ultracode?.on ?? false;
  const ultracodeOn = ultracode?.canEnable !== false && ultracodeSelected;
  // The bolt zaps only when fast mode is turned on while mounted, never on mount or page load.
  const wasFast = useRef(fastOn);
  const [boltZap, setBoltZap] = useState(false);
  useEffect(() => {
    if (fastOn && !wasFast.current) setBoltZap(true);
    wasFast.current = fastOn;
  }, [fastOn]);
  const title =
    tr('推理强度：', 'Effort: ') +
    text +
    (!effective && shown ? tr('（默认）', ' (default)') : '') +
    (ultracodeOn ? ' · Ultracode' : '') +
    (fastOn ? ' · ' + tr('快速模式', 'Fast mode') : '') +
    (running ? ' · ' + tr('回复进行中，结束后可更改', 'Reply in progress; wait to finish before changing') : '');

  const flush = () => {
    const p = pending.current;
    if (!p) return;
    window.clearTimeout(p.timer);
    pending.current = null;
    latest.current.onChange(p.id);
  };
  const queue = (id: string | null) => {
    if (pending.current) window.clearTimeout(pending.current.timer);
    if (id === latest.current.value) {
      pending.current = null;
      setSelected(null);
      return;
    }
    setSelected({ id });
    pending.current = { id, timer: window.setTimeout(flush, DEBOUNCE_MS) };
  };
  useEffect(() => () => flush(), []);

  // The saved value caught up (or a save finished either way): drop the local pick.
  useEffect(() => {
    if (!pending.current && (!busy || selected?.id === value)) setSelected(null);
  }, [value, busy, selected?.id]);
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) {
      if (!pending.current) setSelected(null);
      setFastOverride(null);
      setUltracodeOverride(null);
    }
    wasBusy.current = busy;
  }, [busy]);
  // Optimistic fast-mode pick. The save starts a microtask after the click, so `busy` is still
  // false on the first render: do not treat that as "save finished". The pick is dropped when the
  // saved value catches up, when a save ends either way (the effect above, which also rolls back
  // a failed save), or as a fallback if no save starts at all.
  useEffect(() => {
    if (fastOverride === null) return;
    if (fastOverride === fast?.on) {
      setFastOverride(null);
      return;
    }
    if (busy) return;
    const timer = window.setTimeout(() => setFastOverride(null), 1500);
    return () => window.clearTimeout(timer);
  }, [fast?.on, busy, fastOverride]);
  useEffect(() => {
    if (ultracodeOverride === null) return;
    if (ultracodeOverride === ultracode?.on) {
      setUltracodeOverride(null);
      return;
    }
    if (busy) return;
    const timer = window.setTimeout(() => setUltracodeOverride(null), 1500);
    return () => window.clearTimeout(timer);
  }, [ultracode?.on, busy, ultracodeOverride]);
  useEffect(() => {
    if (!disabled) return;
    if (pending.current) {
      window.clearTimeout(pending.current.timer);
      pending.current = null;
    }
    setSelected(null);
    setFastOverride(null);
    setUltracodeOverride(null);
    setOpen(false);
  }, [disabled]);

  const close = (restore: boolean) => {
    flush();
    setOpen(false);
    if (restore) chip.current?.focus();
  };
  const closeRef = useRef(close);
  closeRef.current = close;
  const show = () => {
    if (disabled) return;
    onOpen?.();
    setPlace(OFFSCREEN);
    setOpen(true);
  };

  // Place above the chip, right-aligned; flip below when there is no room.
  useLayoutEffect(() => {
    if (!open) return;
    const placeIt = () => {
      const rect = chip.current?.getBoundingClientRect();
      const boxEl = pop.current;
      if (!rect || !boxEl) return;
      if (rect.width === 0 && rect.height === 0) {
        closeRef.current(false);
        return;
      }
      // offsetWidth/Height ignore the entrance transform, so the right edges line up cleanly.
      const width = boxEl.offsetWidth || boxEl.getBoundingClientRect().width;
      const height = boxEl.offsetHeight || boxEl.getBoundingClientRect().height;
      const topInset = viewportTopInset();
      const aboveRoom = Math.max(0, rect.top - topInset - 8);
      const belowRoom = Math.max(0, window.innerHeight - rect.bottom - 16);
      const above = aboveRoom >= height || aboveRoom >= belowRoom;
      const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
      const maxHeight = Math.max(140, above ? aboveRoom : belowRoom);
      setPlace(
        above
          ? { left, bottom: window.innerHeight - rect.top + 8, maxHeight }
          : { left, top: rect.bottom + 8, maxHeight },
      );
    };
    placeIt();
    const watch = new ResizeObserver(placeIt);
    if (pop.current) watch.observe(pop.current);
    if (chip.current) watch.observe(chip.current);
    window.addEventListener('resize', placeIt);
    window.addEventListener('scroll', placeIt, true);
    return () => {
      watch.disconnect();
      window.removeEventListener('resize', placeIt);
      window.removeEventListener('scroll', placeIt, true);
    };
  }, [open, sliderOn, hasFast, running]);

  useLayoutEffect(() => {
    if (open && sliderOn && hit.current) setWidth(hit.current.offsetWidth);
  }, [open, sliderOn]);

  useLayoutEffect(() => {
    if (!open || !sliderOn || !width) return;
    const els = {
      root: root.current,
      hit: hit.current,
      fill: fill.current,
      fillInner: fillInner.current,
      orb: orb.current,
      face: face.current,
      dot: dot.current,
      ripples: ripples.current,
      canvas: canvas.current,
      labels: labelsRef.current,
    };
    if (Object.values(els).some((el) => !el)) return;
    const level = (i: number) => {
      const list = latest.current.stops;
      const id = list[i]?.id ?? null;
      return { energy: list.length > 1 ? i / (list.length - 1) : 0, foil: isFoil(id) };
    };
    const created = createEffortEngine(els as EngineEls, {
      live: (i, dragging) => {
        setActive(i);
        setDragLive(dragging ? i : null);
      },
      commit: (i) => {
        setIndex(i);
        setDragLive(null);
        queue(latest.current.stops[i]?.id ?? null);
      },
      level,
    }, n);
    engine.current = created;
    const start = stopIndexFor(stops, effective ?? null, defaultEffort, modelDefault);
    setIndex(start);
    created.intro(start);
    created.setFast(fastOn);
    hit.current?.focus({ preventScroll: true });
    return () => {
      created.destroy();
      if (engine.current === created) engine.current = null;
    };
    // The engine is rebuilt only when the popover opens or the set of levels changes.
  }, [open, stopsKey, width]); // eslint-disable-line react-hooks/exhaustive-deps

  // Follow a value changed elsewhere while open.
  useEffect(() => {
    if (!open || pending.current || !engine.current) return;
    const i = stopIndexFor(stops, value ?? null, defaultEffort, modelDefault);
    if (i !== engine.current.index) {
      setIndex(i);
      engine.current.goTo(i);
    }
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    engine.current?.setFast(fastOn);
  }, [fastOn]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!pop.current?.contains(target) && !chip.current?.contains(target)) close(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (open && !sliderOn) pop.current?.focus({ preventScroll: true });
  }, [open, sliderOn]);

  const xs = (i: number) => PAD + (n > 1 ? (i / (n - 1)) * (Math.max(width, 2 * PAD) - 2 * PAD) : 0);
  const readIndex = dragLive ?? index;
  const read = stops[readIndex];
  const badge = read
    ? read.id
      ? read.id === modelDefault
        ? tr('模型默认', 'Model default')
        : null
      : defaultEffort
        ? tr('当前 ', 'Now ') + labelOf(defaultEffort)
        : null
    : null;
  const description = read
    ? (read.description ??
      (read.id === null
        ? defaultEffort
          ? tr('跟随模型默认 · 换模型时自动调整', 'Follows the model default · adjusts when you switch models')
          : tr('由 Agent 自行决定', 'Let the Agent decide')
        : ''))
    : '';

  const onPopKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  };

  return (
    <>
      <button
        ref={chip}
        type="button"
        className="effort-chip"
        data-default={effective ? '0' : '1'}
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-busy={busy || undefined}
        disabled={disabled}
        onClick={() => (open ? close(true) : show())}
        onKeyDown={(event) => {
          if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !open) {
            event.preventDefault();
            show();
          }
        }}
      >
        <span className="effort-bars" aria-hidden="true">
          {Array.from({ length: barCount }, (_, k) => (
            <i
              key={k}
              style={{ height: 5 + (6 * k) / (barCount - 1) }}
              data-on={k < lit ? '' : undefined}
            />
          ))}
        </span>
        {/* The active Fast indicator shares the chevron's space as capabilities load or change. */}
        <span className="effort-chip-status" data-fast={fastOn || ultracodeOn ? '' : undefined} aria-hidden="true">
          <svg className="effort-chip-chev" width="10" height="10" viewBox="0 0 10 10">
            <path d="M2.5 3.8 5 6.3l2.5-2.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {fast && (
            <svg
              className="effort-chip-fast"
              data-on={fastOn ? '' : undefined}
              data-zap={boltZap ? '' : undefined}
              width="11"
              height="11"
              viewBox="0 0 14 14"
              onAnimationEnd={() => setBoltZap(false)}
            >
              <path className="effort-bolt-fill" d="M8 1.5 3 8h3.5L6 12.5 11 6H7.5z" />
              <path className="effort-bolt-outline" d="M8 1.5 3 8h3.5L6 12.5 11 6H7.5z" />
            </svg>
          )}
          {ultracode && !fastOn && (
            <svg
              className="effort-chip-ultra"
              data-on={ultracodeOn ? '' : undefined}
              width="11"
              height="11"
              viewBox="0 0 14 14"
            >
              <path
                d="M3.2 4.4v5.2M3.2 7h3.9c1.1 0 1.9-.7 1.9-1.8v-.8M7.1 7c1.1 0 1.9.7 1.9 1.8v.8"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <circle cx="3.2" cy="3.1" r="1.4" fill="currentColor" />
              <circle cx="3.2" cy="10.9" r="1.4" fill="currentColor" />
              <circle cx="9" cy="3.1" r="1.4" fill="currentColor" />
              <circle cx="9" cy="10.9" r="1.4" fill="currentColor" />
            </svg>
          )}
        </span>
      </button>
      {open
        ? createPortal(
            <div
              ref={pop}
              className="effort-pop"
              role="dialog"
              aria-labelledby={titleId}
              tabIndex={-1}
              style={place}
              onKeyDown={onPopKey}
              onBlur={(event) => {
                const next = event.relatedTarget as Node | null;
                if (next && !pop.current?.contains(next) && !chip.current?.contains(next)) close(false);
              }}
            >
              <div className="effort-pop-head">
                <span className="effort-pop-title" id={titleId}>
                  {tr('推理强度', 'Effort')}
                </span>
                <span className="effort-pop-model" title={modelName}>
                  <span className="es-signal" aria-hidden="true" />
                  <span className="effort-pop-model-name">{modelName}</span>
                </span>
              </div>
              {sliderOn ? (
                <div className="es" ref={root}>
                  <div className="es-labels" ref={labelsRef}>
                    {stops.map((stop, i) => (
                      <button
                        key={stop.id ?? ''}
                        type="button"
                        className="es-label"
                        data-i={i}
                        data-active={active === i ? '1' : '0'}
                        tabIndex={-1}
                        style={{ left: xs(i) }}
                        onClick={() => {
                          engine.current?.commit(i);
                          hit.current?.focus({ preventScroll: true });
                        }}
                      >
                        {effortDisplayLabel(stop.id, stop.label)}
                      </button>
                    ))}
                  </div>
                  <div
                    ref={hit}
                    className="es-hit"
                    role="slider"
                    tabIndex={0}
                    aria-label={tr('推理强度', 'Effort')}
                    aria-valuemin={0}
                    aria-valuemax={n - 1}
                    aria-valuenow={index}
                    aria-valuetext={stops[index] ? effortDisplayLabel(stops[index].id, stops[index].label) : undefined}
                  >
                    <div className="es-rail" />
                    <div className="es-fill-wrap" ref={fill}>
                      <div className="es-fill" ref={fillInner}>
                        <canvas className="es-speed" ref={canvas} aria-hidden="true" />
                      </div>
                    </div>
                    {stops.map((stop, i) =>
                      i === 0 ? null : (
                        <span key={stop.id ?? ''} className="es-tick" data-x={xs(i)} style={{ left: xs(i) }} />
                      ),
                    )}
                    <div className="es-orb" ref={orb}>
                      <span className="es-ripples" ref={ripples} />
                      <div className="es-motes" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </div>
                      <div className="es-orb-face" ref={face}>
                        <span className="es-orb-dot" ref={dot} />
                      </div>
                    </div>
                  </div>
                  <div className="es-read" aria-live="polite">
                    {read ? (
                      <div key={readIndex} className={'es-line' + (dragLive === null ? ' is-in' : '')}>
                        <div className="es-name">
                          <span className={isFoil(read.id) ? 'es-foil' : undefined}>{read.label}</span>
                          {badge ? <span className="es-badge">{badge}</span> : null}
                        </div>
                        {description ? <div className="es-desc">{description}</div> : null}
                      </div>
                    ) : null}
                  </div>
                  {running ? (
                    <div className="es-hint">
                      <span className="es-signal" aria-hidden="true" />
                      {tr('回复进行中，结束后可更改', 'Reply in progress; wait to finish before changing')}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="effort-pop-empty">{placeholder}</div>
              )}
              {fast || ultracode ? (
                <div className="effort-pop-foot">
                  {fast ? (
                    <button
                      type="button"
                      className="effort-fast"
                      role="switch"
                      aria-checked={fastSelected}
                      disabled={disabled || (fast.canEnable === false && !fastSelected)}
                      onClick={() => {
                        const next = !fastSelected;
                        setFastOverride(next);
                        engine.current?.setFast(next, true);
                        flush();
                        fast.onToggle(next);
                      }}
                    >
                      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                        <path d="M8 1.5 3 8h3.5L6 12.5 11 6H7.5z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
                      </svg>
                      <span className="effort-fast-text">
                        <span className="effort-fast-label">{fast.label}</span>
                        <span className="effort-fast-desc">{fast.description}</span>
                      </span>
                      <span className="effort-switch" aria-hidden="true" />
                    </button>
                  ) : null}
                  {ultracode ? (
                    <button
                      type="button"
                      className="effort-fast"
                      role="switch"
                      aria-checked={ultracodeSelected}
                      disabled={disabled || (ultracode.canEnable === false && !ultracodeSelected)}
                      onClick={() => {
                        const next = !ultracodeSelected;
                        setUltracodeOverride(next);
                        flush();
                        ultracode.onToggle(next);
                      }}
                    >
                      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                        <path
                          d="M3.2 4.4v5.2M3.2 7h3.9c1.1 0 1.9-.7 1.9-1.8v-.8M7.1 7c1.1 0 1.9.7 1.9 1.8v.8"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.25"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                        <circle cx="3.2" cy="3.1" r="1.35" fill="currentColor" />
                        <circle cx="3.2" cy="10.9" r="1.35" fill="currentColor" />
                        <circle cx="9" cy="3.1" r="1.35" fill="currentColor" />
                        <circle cx="9" cy="10.9" r="1.35" fill="currentColor" />
                      </svg>
                      <span className="effort-fast-text">
                        <span className="effort-fast-label">{ultracode.label}</span>
                        <span className="effort-fast-desc">{ultracode.description}</span>
                      </span>
                      <span className="effort-switch" aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
