import { useEffect, useRef, useState } from 'react';
import { client, openProjectOnce, read, toApiError, type ApiError } from './lib-api.ts';
import { startupChatPreview, takeBootstrap } from './lib-bootstrap.ts';
import { conversationRoute, href, useResource, type Route } from './lib-hooks.ts';
import { toast } from './lib-store.ts';
import { t } from './lib-i18n.ts';
import type { Project } from './lib-types.ts';

export type RememberedRoute = { project_id: string; view: 'sessions' | 'team' | 'squad-run'; item: string | null };
export interface ProjectLifecycle {
  removing(id: string): void;
  removed(id: string): void;
  removalFailed(id: string, uncertain: boolean): void;
  restored(id: string): void;
}
const lastProjectKey = 'crossnode.project';
const chatViews = new Set<Route['view']>(['sessions']);
const projectItemViews = new Set<Route['view']>(['executions', 'records', 'memories', 'lab']);

export function selectProjectRoute(
  route: Route,
  projectId: string,
  workspaceTarget: { view: Route['view']; item: string | null } | null = null,
): Route {
  if (chatViews.has(route.view)) {
    return { project: projectId, view: workspaceTarget?.view ?? 'sessions', item: workspaceTarget?.item ?? null };
  }
  return {
    project: projectId,
    view: route.view,
    item: projectItemViews.has(route.view) ? null : route.item,
  };
}

export function explicitNavigation(route: Route) {
  return !!route.project || !!route.item || route.view !== 'sessions';
}
export function startupNavigation(route: Route, projects: readonly Pick<Project, 'id'>[], remembered: RememberedRoute | null,
  localProject: string | null, explicit: boolean): Route {
  if (route.project) return route; // An external link to a missing project must not silently open another one.
  const saved = remembered && projects.some(project => project.id === remembered.project_id) ? remembered : null;
  if (!explicit && saved) {
    return conversationRoute({ project: saved.project_id, view: saved.view, item: saved.item });
  }
  const project = saved?.project_id ?? projects.find(project => project.id === localProject)?.id ?? projects[0]?.id ?? null;
  return { ...route, project };
}

export function navigationAfterRemoval(route: Route, projects: readonly Pick<Project, 'id' | 'open'>[], id: string): Route {
  if (route.project !== id) return route;
  const remaining = projects.filter(project => project.id !== id);
  const project = remaining.find(project => project.open) ?? remaining[0];
  return { project: project?.id ?? null, view: project ? 'sessions' : 'projects', item: null };
}

export type ProjectRestore = { projectId: string; previewId: string | null; error?: ApiError };

/** The catalogue survives desktop origin/port changes; localStorage is only a legacy fallback. */
export function useNavigationMemory(
  route: Route, projects: Project[] | undefined, reloadProjects: () => void,
  onOpened?: (projectId: string) => void,
) {
  const preferences = useResource(
    'navigation-preferences',
    signal => read('system.preferences.get', {}, signal),
    takeBootstrap('preferences', 'navigation-memory'),
  );
  const start = useRef({ hash: location.hash, resolved: false });
  const [restore, setRestore] = useState<ProjectRestore | null>(null);
  const [ready, setReady] = useState(() =>
    !!preferences.data && !!route.project && !!projects?.some(project => project.id === route.project && project.open),
  );
  const lastQueued = useRef<string | null>(null);
  const writes = useRef(Promise.resolve());
  const blocked = useRef(new Set<string>());
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [removalTick, setRemovalTick] = useState(0);
  const latest = useRef({ route, projects });
  latest.current = { route, projects };
  const visibleProjects = projects?.filter(project => !removed.has(project.id));
  const forgetLocal = (id: string) => {
    try { if (localStorage.getItem(lastProjectKey) === id) localStorage.removeItem(lastProjectKey); } catch { /* Optional legacy fallback. */ }
  };
  const lifecycle: ProjectLifecycle = {
    removing(id) { blocked.current.add(id); setRemovalTick(tick => tick + 1); },
    removed(id) {
      blocked.current.add(id);
      setRemoved(previous => new Set(previous).add(id));
      forgetLocal(id);
      const current = latest.current;
      const next = navigationAfterRemoval(current.route, (current.projects ?? []).filter(project => !removed.has(project.id)), id);
      if (next !== current.route) location.replace(href(next));
      reloadProjects();
    },
    removalFailed(id, uncertain) {
      if (!uncertain) {
        blocked.current.delete(id);
        if (latest.current.route.project === id) lastQueued.current = null;
        setRemovalTick(tick => tick + 1);
      }
      reloadProjects();
    },
    restored(id) {
      blocked.current.delete(id);
      setRemoved(previous => { const next = new Set(previous); next.delete(id); return next; });
      lastQueued.current = null;
    },
  };

  useEffect(() => {
    if (!projects) return;
    // Once a fresh catalogue confirms absence, no local tombstone is needed.
    // Selecting the same folder later may legitimately restore the original ID.
    const absent = [...blocked.current].filter(id => !projects.some(project => project.id === id));
    for (const id of absent) { blocked.current.delete(id); forgetLocal(id); }
    const currentRoute = latest.current.route;
    if (absent.includes(currentRoute.project ?? '')) {
      location.replace(href(navigationAfterRemoval(currentRoute, projects, currentRoute.project!)));
    }
    if (absent.length) setRemoved(previous => {
      if (!absent.some(id => previous.has(id))) return previous;
      const next = new Set(previous); for (const id of absent) next.delete(id); return next;
    });
  }, [projects]);

  useEffect(() => {
    if (start.current.resolved || !projects || (!preferences.data && !preferences.error)) return;

    let localProject: string | null = null;
    try { localProject = localStorage.getItem(lastProjectKey); } catch { /* Backend preferences remain authoritative. */ }
    const remembered = preferences.data?.last_route ?? null;
    const moved = location.hash !== start.current.hash;
    const explicit = moved || explicitNavigation(route);
    const next = startupNavigation(route, projects.filter(project => !blocked.current.has(project.id)), remembered, localProject, explicit);
    const target = projects.find(project => project.id === next.project);
    start.current.resolved = true;
    lastQueued.current = JSON.stringify(remembered);
    if (!moved && href(next) !== location.hash) location.replace(href(next));
    setReady(true);

    if (explicit || !target || target.open || remembered?.project_id !== target.id) return;
    const previewId = startupChatPreview(target.id, next.item);
    setRestore({ projectId: target.id, previewId });
    void openProjectOnce(target.id, { previewId }).then(
      () => {
        if (!blocked.current.has(target.id)) onOpened?.(target.id);
        setRestore(null);
        reloadProjects();
      },
      (caught) => {
        const error = toApiError(caught);
        if (error.code === 'NOT_FOUND') {
          blocked.current.add(target.id);
          setRemoved(previous => new Set(previous).add(target.id));
          forgetLocal(target.id);
          setRestore(null);
          // A user who has already moved on keeps their new selection.
          if (location.hash === href(next)) {
            location.replace(href(navigationAfterRemoval(next, latest.current.projects ?? [], target.id)));
          }
        } else {
          setRestore({ projectId: target.id, previewId: null, error });
        }
        reloadProjects();
      },
    );
  }, [projects, preferences.data, preferences.error, route, reloadProjects, onOpened]);

  useEffect(() => {
    if (restore?.error && (route.project !== restore.projectId ||
        projects?.some(item => item.id === restore.projectId && item.open))) setRestore(null);
  }, [restore, route.project, projects]);

  useEffect(() => {
    // Never let the initial empty/default route overwrite a saved chat while reads are pending.
    if (!ready || !preferences.data || !route.project || blocked.current.has(route.project) || !projects?.some(project => project.id === route.project && project.open)) return;
    try { localStorage.setItem(lastProjectKey, route.project); } catch { /* Navigation still persists on the backend. */ }
    if (!chatViews.has(route.view)) return;
    const remembered: RememberedRoute = { project_id: route.project, view: route.view as RememberedRoute['view'], item: route.item };
    const value = JSON.stringify(remembered);
    if (lastQueued.current === value) return;
    lastQueued.current = value;
    // Serialize writes so a slow earlier navigation cannot replace a later selection.
    writes.current = writes.current.then(async () => {
      // Removal may start while an earlier preference write is still pending.
      if (blocked.current.has(remembered.project_id) || lastQueued.current !== value ||
        !latest.current.projects?.some(project => project.id === remembered.project_id && project.open)) return;
      try { await client.call('system.preferences.set', { last_route: remembered }); }
      catch (error) {
        if (lastQueued.current === value) lastQueued.current = null;
        if (['PROJECT_CLOSED', 'NOT_FOUND'].includes(toApiError(error).code)) return;
        toast(t('无法保存上次浏览位置', 'Could not save the last viewed conversation'), 'bad');
      }
    });
  }, [ready, preferences.data, projects, route.project, route.view, route.item, removalTick, removed]);

  const project = visibleProjects?.find(project => project.id === route.project) ?? null;
  return { project, projects: visibleProjects ?? [], ready, lifecycle, restore };
}
