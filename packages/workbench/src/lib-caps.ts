import { useEffect, useSyncExternalStore } from 'react';
import { read, toApiError, type ApiError, type Data } from './lib-api.ts';
import { createStore } from './lib-store.ts';

type Capabilities = Data<'system.capabilities'>;
type State = { data?: Capabilities; error?: ApiError; loading: boolean; at: number };

/** Share a successful capability read across consumers. A failed read is retryable. */
const store = createStore<State>({ loading: false, at: 0 });
let pending: Promise<void> | null = null;

export function reloadCapabilities() {
  if (pending) return pending;
  store.set({ ...store.get(), loading: true });
  pending = read('system.capabilities', {})
    .then(
      (data) => store.set({ data, loading: false, at: Date.now() }),
      (error) => store.set({ ...store.get(), error: toApiError(error), loading: false, at: Date.now() }),
    )
    .finally(() => {
      pending = null;
    });
  return pending;
}

export function useCapabilities() {
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  // Retry on entry or when connectivity/focus returns. Never drive another read
  // from a failed request's own state change. Concurrent consumers share pending.
  useEffect(() => {
    const current = store.get();
    if (!current.data || current.error) void reloadCapabilities();
  }, []);
  useEffect(() => {
    if (!state.error) return;
    const retry = () => {
      if (store.get().error) void reloadCapabilities();
    };
    window.addEventListener('online', retry);
    window.addEventListener('focus', retry);
    return () => {
      window.removeEventListener('online', retry);
      window.removeEventListener('focus', retry);
    };
  }, [state.error]);
  return state;
}

/** true = advertised, false = explicitly off, null = old backend without the flag or unread. */
export function featureFlag(state: State, name: string): boolean | null {
  const features = (state.data as { features?: Record<string, unknown> } | undefined)?.features;
  if (!features) return null;
  const value = features[name];
  return typeof value === 'boolean' ? value : null;
}

export function useFeature(name: string) {
  const state = useCapabilities();
  return { flag: featureFlag(state, name), loading: !state.data && (state.loading || !state.at), error: state.error };
}
