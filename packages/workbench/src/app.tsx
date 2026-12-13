import '@fontsource-variable/figtree/wght.css';
import '@fontsource-variable/figtree/wght-italic.css';
import '@fontsource-variable/source-serif-4/wght.css';
import '@fontsource-variable/source-serif-4/wght-italic.css';
import '@fontsource-variable/geist-mono/wght.css';
import '@fontsource-variable/geist-mono/wght-italic.css';
import 'temml/dist/Temml-Local.css';
import './styles.css';
import './styles-theme.css';
import './styles-extra.css';
import './styles-feedback.css';
import './styles-onboarding.css';
import './styles-connections.css';
import './styles-chat.css';
import './styles-word-wrap.css';
import './styles-history-memory.css';
import { createRoot } from 'react-dom/client';
import { initialLanguageReady } from './lib-i18n.ts';
import { useEffect, useState } from 'react';
import { App, prepareInitialChat, themeMode, lightPalette, LIGHT_PALETTE_KEY } from './view-shell.tsx';
import { AppErrorBoundary } from './ui-error-boundary.tsx';
import { parseBrowserDockRoute, browserDockTargetKey } from './lib-browser-dock.ts';
import { lazyView } from './ui-lazy-view.tsx';
const TaskBrowserWorkspace = lazyView(async () => ({ default: (await import('./ui-task-browser.tsx')).TaskBrowserWorkspace }));
import './styles-redesign.css';
import './styles-split-workspace.css';
import './styles-paper-sheet.css';
import './styles-context-breakdown.css';
import './styles-swarm-member-telemetry.css';
import './styles-swarm-member-chat.css';
import './styles-background-tasks.css';
import { AppUpdateObserver } from './ui-app-updates.tsx';
import { BetaWatermark } from './ui-beta-watermark.tsx';
import {
  TYPOGRAPHY_STORAGE_KEY,
  applyTypographyToDocument,
  readStoredTypography,
} from './lib-typography.ts';

// Set the saved theme before the first paint so the page and the desktop shell (which
// observes <html data-theme>) never start in a different mode than the stored choice.
try {
  document.documentElement.dataset.theme = themeMode(JSON.parse(localStorage.getItem('crossnode.theme') ?? '"auto"'));
} catch {
  document.documentElement.dataset.theme = 'auto';
}
try {
  document.documentElement.dataset.lightPalette = lightPalette(JSON.parse(localStorage.getItem(LIGHT_PALETTE_KEY) ?? 'null'));
} catch {
  document.documentElement.dataset.lightPalette = lightPalette(null);
}
applyTypographyToDocument(readStoredTypography());

const root = document.getElementById('root');
function EntryPoint() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const changed = () => setHash(window.location.hash);
    const syncTheme = (event: StorageEvent) => {
      if (event.key !== 'crossnode.theme') return;
      try { document.documentElement.dataset.theme = themeMode(JSON.parse(event.newValue ?? '"auto"')); } catch {}
    };
    // Browser-dock viewer windows render without <App>, so they follow the palette here too.
    const syncPalette = (event: StorageEvent) => {
      if (event.key !== LIGHT_PALETTE_KEY) return;
      try { document.documentElement.dataset.lightPalette = lightPalette(JSON.parse(event.newValue ?? 'null')); } catch {}
    };
    const syncTypography = (event: StorageEvent) => {
      if (event.key !== TYPOGRAPHY_STORAGE_KEY && event.key !== null) return;
      applyTypographyToDocument(readStoredTypography());
    };
    window.addEventListener('hashchange', changed);
    window.addEventListener('storage', syncTheme);
    window.addEventListener('storage', syncPalette);
    window.addEventListener('storage', syncTypography);
    return () => {
      window.removeEventListener('hashchange', changed);
      window.removeEventListener('storage', syncTheme);
      window.removeEventListener('storage', syncPalette);
      window.removeEventListener('storage', syncTypography);
    };
  }, []);
  const target = parseBrowserDockRoute(hash);
  return target ? <TaskBrowserWorkspace key={browserDockTargetKey(target)} projectId={target.project_id}
    target={{ kind: target.kind, id: target.id }} viewer /> : <><AppUpdateObserver /><App /><BetaWatermark /></>;
}
if (root) {
  prepareInitialChat();
  const mount = () => createRoot(root).render(<AppErrorBoundary><EntryPoint /></AppErrorBoundary>);
  if (initialLanguageReady) void initialLanguageReady.then(mount);
  else mount();
}
