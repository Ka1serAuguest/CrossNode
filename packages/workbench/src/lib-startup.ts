import { useEffect, type RefObject } from 'react';
import type { Route } from './lib-hooks.ts';
import { reportStartupPhase } from './lib-native.ts';

type Phase = 'shell' | 'project' | 'latest_turn' | 'editable' | 'text_ready' | 'button_ready' |
  'follow_up_ready' | 'empty_workspace';
const seen = new Set<Phase>();
let first: Route | undefined;
let finished = false;

// Compare route identity locally only. Moving to a different conversation or
// reloading the page must not turn a later user action into a startup sample.
export function useStartupRoute(ready: boolean, route: Route, open: boolean) {
  useEffect(() => {
    if (!ready || finished) return;
    if (performance.getEntriesByType?.('navigation')[0] &&
        (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type === 'reload') {
      finished = true;
      return;
    }
    if (first && (route.project !== first.project || route.view !== first.view ||
      (first.item && first.item !== route.item))) {
      finished = true;
      return;
    }
    first = { project: route.project, view: route.view, item: route.item };
  }, [ready, route.project, route.view, route.item]);
  useStartupPhase('shell', ready);
  useStartupPhase('project', ready && open && route.view === 'sessions');
}

function record(phase: Phase) {
  if (finished || !first || seen.has(phase)) return;
  seen.add(phase);
  try {
    performance.mark('crossnode.startup.' + phase);
    reportStartupPhase(phase);
  } catch { /* Timing must not affect navigation or input. */ }
  if (phase === 'empty_workspace') finished = true;
}

/** Observe the first committed, visible frame. Never insert a test draft or submit. */
export function useStartupPhase(phase: Phase, ready: boolean, element?: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (finished || !ready || seen.has(phase)) return;
    const frame = requestAnimationFrame(() => {
      if (element && !element.current?.getClientRects().length) return;
      record(phase);
    });
    return () => cancelAnimationFrame(frame);
  }, [phase, ready, element]);
}

export function useStartupComposer(
  form: RefObject<HTMLFormElement | null>, selected: boolean, editable: boolean,
  canSubmit: boolean, hasContent: boolean, followUp: boolean,
) {
  useEffect(() => {
    if (finished || !selected || !editable || seen.has('text_ready') || seen.has('follow_up_ready')) return;
    const frame = requestAnimationFrame(() => {
      const input = form.current?.querySelector<HTMLElement>('.chat-input');
      if (!input?.getClientRects().length || input.matches(':disabled, [aria-disabled="true"], [readonly], [contenteditable="false"]')) return;
      record('editable');
      if (!canSubmit) return;
      const button = form.current?.querySelector('button.chat-send:not(.chat-stop):enabled');
      if (hasContent && !button?.getClientRects().length) return;
      if (followUp) record('follow_up_ready');
      else {
        record('text_ready');
        if (hasContent) record('button_ready');
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [form, selected, editable, canSubmit, hasContent, followUp]);
}
