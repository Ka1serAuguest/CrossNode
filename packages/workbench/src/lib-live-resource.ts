import { useCallback, useEffect, useRef, useState } from "react";
import { toApiError, type ApiError } from "./lib-api.ts";
import { createSerialRefresh } from "./lib-serial-refresh.ts";

/** Reference-aware structural equality matching JSON snapshot semantics without
 * re-stringifying unchanged object/array subtrees on every streaming poll. */
export function sameSnapshot<T>(a: T | undefined, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === "number" && typeof b === "number") return a === b;
  if (a === undefined || a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameSnapshot(a[i], b[i])) return false;
    }
    return true;
  }
  if (Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  let definedA = 0;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    const valA = objA[key];
    if (valA === undefined) continue;
    definedA++;
    const valB = objB[key];
    if (valB === undefined || !sameSnapshot(valA, valB)) return false;
  }
  let definedB = 0;
  for (let i = 0; i < keysB.length; i++) {
    if (objB[keysB[i]!] !== undefined) definedB++;
  }
  return definedA === definedB;
}

/** Streaming refreshes queue behind a slow read instead of repeatedly aborting it. */
export function useLiveResource<T>(
  key: string,
  loader: (signal: AbortSignal) => Promise<T>,
  initialData?: T,
  options?: { skipInitialFetch?: boolean; enabled?: boolean },
) {
  type State = { key: string; data?: T; error?: ApiError; loading: boolean };
  const skipInitialKey = useRef<string | null>(
    initialData !== undefined && options?.skipInitialFetch ? key : null,
  );
  const [state, setState] = useState<State>(() => ({
    key,
    ...(initialData !== undefined ? { data: initialData } : {}),
    loading: initialData === undefined,
  }));
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const initialRef = useRef(initialData);
  initialRef.current = initialData;
  const refresh = useRef<ReturnType<typeof createSerialRefresh> | null>(null);
  const enabled = options?.enabled ?? true;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const seed = initialRef.current;
    const current = createSerialRefresh(async () => {
      setState((previous) => {
        if (previous.key !== key) {
          return {
            key,
            ...(seed !== undefined ? { data: seed } : {}),
            loading: seed === undefined,
          };
        }
        // Keep settled data quiet during background refreshes so identical polls do not churn renders.
        if (previous.data !== undefined && !previous.error) return previous;
        return previous.loading ? previous : { ...previous, loading: true };
      });
      try {
        const data = await loaderRef.current(controller.signal);
        if (!controller.signal.aborted) {
          setState((previous) =>
            previous.key === key &&
            !previous.loading &&
            !previous.error &&
            sameSnapshot(previous.data, data)
              ? previous
              : { key, data, loading: false },
          );
        }
      } catch (error) {
        if (!controller.signal.aborted)
          setState((previous) => ({
            key,
            data: previous.key === key ? previous.data : seed,
            error: toApiError(error),
            loading: false,
          }));
      }
    });
    refresh.current = current;
    if (skipInitialKey.current === key) {
      skipInitialKey.current = null;
    } else {
      current.request(true);
    }
    return () => {
      current.dispose();
      controller.abort();
      if (refresh.current === current) refresh.current = null;
    };
  }, [key, enabled]);
  const reload = useCallback((immediate = false) => refresh.current?.request(immediate), []);
  const current: State =
    state.key === key
      ? state
      : {
          key,
          ...(initialData !== undefined ? { data: initialData } : {}),
          loading: initialData === undefined,
        };
  return { data: current.data, error: current.error, loading: current.loading, reload };
}
