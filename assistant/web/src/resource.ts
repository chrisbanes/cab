import { useCallback, useEffect, useRef, useState } from "react";

export interface ResourceState<T> {
  status: "empty" | "loading" | "fresh" | "stale" | "error";
  data: T | null;
  error: string | null;
  fetchedAt: number | null;
  pending: boolean;
}

/** How long a read may take before it fails, so one that hangs never stops the polls after it. */
const readLimitMs = 10_000;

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
 * cancelled or superseded read never applies its result. A read that outlasts `readLimitMs`
 * fails as unavailable, whether or not the loader honours its signal.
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
      // A timeout aborts the loader too, but unlike a cancel its failure is applied.
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const apply = (next: (state: ResourceState<T>) => ResourceState<T>) =>
        setSnapshot((current) =>
          abort.signal.aborted && !timedOut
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
        const limit = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = !abort.signal.aborted;
            // Before the abort, so this failure wins the race over the loader's own.
            reject(new Error("unavailable"));
            abort.abort();
          }, readLimitMs);
        });
        const data = await Promise.race([loader(abort.signal), limit]);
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
        clearTimeout(timer);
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
