import { useCallback, useEffect, useRef, useState } from "react";

export interface ResourceState<T> {
  status: "empty" | "loading" | "fresh" | "stale" | "error";
  data: T | null;
  error: string | null;
  fetchedAt: number | null;
  pending: boolean;
}

const empty: ResourceState<never> = {
  status: "empty",
  data: null,
  error: null,
  fetchedAt: null,
  pending: false,
};

/**
 * Reads `loader` for `scope`. `refresh` reads now, cancelling a read in flight; `poll` reads in
 * the background unless one is in flight. A new scope cancels the old one's read, and a
 * cancelled or superseded read never applies its result.
 */
export function useResource<T>(
  scope: string | null,
  loader: (signal: AbortSignal) => Promise<T>,
) {
  const [snapshot, setSnapshot] = useState<{
    scope: string | null;
    state: ResourceState<T>;
  }>({ scope, state: empty });
  const inFlight = useRef<AbortController | null>(null);
  const load = useCallback(
    async (background: boolean) => {
      if (background && inFlight.current) return;
      inFlight.current?.abort();
      const abort = new AbortController();
      inFlight.current = abort;
      const apply = (next: (state: ResourceState<T>) => ResourceState<T>) =>
        setSnapshot((current) =>
          abort.signal.aborted
            ? current
            : { scope, state: next(current.state) },
        );
      if (!background)
        apply((state) => ({
          ...state,
          status: state.data ? "stale" : "loading",
          error: null,
          pending: true,
        }));
      try {
        const data = await loader(abort.signal);
        apply(() => ({
          status: "fresh",
          data,
          error: null,
          fetchedAt: Date.now(),
          pending: false,
        }));
      } catch (error) {
        const code = error instanceof Error ? error.message : "unavailable";
        apply((state) =>
          code === "unauthenticated"
            ? empty
            : {
                ...state,
                status: state.data ? "stale" : "error",
                error: code,
                pending: false,
              },
        );
      } finally {
        if (inFlight.current === abort) inFlight.current = null;
      }
    },
    [scope, loader],
  );
  useEffect(() => {
    setSnapshot({ scope, state: empty });
    if (scope) void load(false);
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [scope, load]);
  return {
    state: snapshot.scope === scope ? snapshot.state : empty,
    refresh: useCallback(() => load(false), [load]),
    poll: useCallback(() => load(true), [load]),
  };
}
