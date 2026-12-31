import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import {
  assistantChangedEventSchema,
  assistantEventsPath,
} from "../../server/contracts.js";

type Listener = () => unknown;
const ChangesContext = createContext<(listener: Listener) => () => void>(
  () => () => undefined,
);

/**
 * One change stream while `session` (the signed-in session's token) is set. Each `changed` event,
 * and each time the stream opens, tells every `useChanges` listener to read again. Without a
 * stream, the views' own polling still shows every change.
 */
export function Changes({
  session,
  children,
}: {
  session: string | null;
  children: ReactNode;
}) {
  const [listeners] = useState(() => new Set<Listener>());
  useEffect(() => {
    if (!session || typeof EventSource === "undefined") return;
    const source = new EventSource(assistantEventsPath);
    const notify = () => {
      for (const listener of listeners) listener();
    };
    source.addEventListener("open", notify);
    // A refused reconnect closes the stream for good, as after Sign out everywhere elsewhere:
    // one more read finds the ended session, also on a page that reads nothing on a timer.
    source.addEventListener("error", () => {
      if (source.readyState === EventSource.CLOSED) notify();
    });
    source.addEventListener("changed", (event) => {
      try {
        // Every scope means "read again": an unknown one is treated as `all`.
        assistantChangedEventSchema.parse(JSON.parse(event.data));
      } catch {
        return;
      }
      notify();
    });
    return () => source.close();
  }, [session, listeners]);
  const [subscribe] = useState(() => (listener: Listener) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  });
  return <ChangesContext value={subscribe}>{children}</ChangesContext>;
}

/** Calls `reread` on each change the stream reports; `reread` should be a background poll. */
export function useChanges(reread: Listener): void {
  const subscribe = useContext(ChangesContext);
  useEffect(() => subscribe(reread), [subscribe, reread]);
}
