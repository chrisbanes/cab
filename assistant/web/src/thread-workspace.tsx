import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Session } from "../../server/contracts.js";
import type { AssistantClient } from "./assistant-api.js";
import { Button } from "./components.js";
import { ThreadList } from "./thread-list.js";
import { ThreadView } from "./thread-view.js";
import "./assistant.css";

/** Narrow screens show the list or one thread, never both. */
const narrowQuery = "(max-width: 676px)";
const collapsedKey = "cab.assistant.threadList.collapsed.v1";
const readingKey = (threadId: string) => `cab.assistant.reading.v1:${threadId}`;

function useNarrow() {
  return useSyncExternalStore(
    (changed) => {
      const media = window.matchMedia(narrowQuery);
      media.addEventListener("change", changed);
      return () => media.removeEventListener("change", changed);
    },
    () => window.matchMedia(narrowQuery).matches,
  );
}

/** Storage that may refuse: a refusal loses only the remembered place. */
function stored(storage: () => Storage, key: string): string | null {
  try {
    return storage().getItem(key);
  } catch {
    return null;
  }
}
function store(storage: () => Storage, key: string, value: string) {
  try {
    storage().setItem(key, value);
  } catch {
    // The place is a convenience; the page works without it.
  }
}

/**
 * Threads: the thread list beside the selected thread, which the address names. The list can
 * be collapsed, and stays so across reloads. Narrow screens show the list at `/threads` and
 * only the thread at `/threads/{id}`, whose Back link returns to the list where it was left,
 * on the row it came from. Each thread's reading position is kept for the tab's session.
 */
export function ThreadWorkspace({
  client,
  session,
  threadId,
  search,
  visit,
  title,
  onTitle,
}: {
  client: AssistantClient;
  session: Session;
  threadId: string | null;
  search: string;
  visit: number;
  title: string | null;
  onTitle: (title: string | null) => void;
}) {
  const narrow = useNarrow();
  const [collapsedChoice, setCollapsedChoice] = useState(
    () => stored(() => localStorage, collapsedKey) === "true",
  );
  const collapsed = collapsedChoice && !narrow;
  const listId = useId();
  const reading = useRef<HTMLElement>(null);
  const scroller = useCallback(
    () => (narrow ? document.scrollingElement : reading.current),
    [narrow],
  );

  // The row a narrow list was left from, and where it was scrolled.
  const returnTo = useRef<{ threadId: string; top: number } | null>(null);
  useLayoutEffect(() => {
    const from = returnTo.current;
    if (threadId || !from) return;
    returnTo.current = null;
    if (!narrow) return;
    window.scrollTo(0, from.top);
    document
      .querySelector<HTMLElement>(`a[data-thread-row="${from.threadId}"]`)
      ?.focus({ preventScroll: true });
  }, [threadId, narrow]);

  // A thread's position is saved only once it was restored, so the scroll a switch causes is
  // never recorded as the next thread's. A resize keeps it restored.
  const restored = useRef<string | null>(null);
  useEffect(() => {
    if (threadId !== restored.current) restored.current = null;
  }, [threadId]);
  useEffect(() => {
    if (!threadId) return;
    const target = narrow ? window : reading.current;
    const save = () => {
      if (restored.current !== threadId) return;
      store(
        () => sessionStorage,
        readingKey(threadId),
        String(Math.round(scroller()?.scrollTop ?? 0)),
      );
    };
    target?.addEventListener("scroll", save, { passive: true });
    return () => target?.removeEventListener("scroll", save);
  }, [threadId, narrow, scroller]);
  // A narrow screen hides the list a thread was opened from, so focus moves to the thread,
  // unless a linked decision or task takes it.
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (!threadId || !narrow) return;
    const linked = new URLSearchParams(search);
    if (linked.has("decision") || linked.has("task")) return;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !active.checkVisibility())
      heading.current?.focus({ preventScroll: true });
  }, [threadId, narrow, search]);
  const shown = useCallback(() => {
    if (!threadId) return;
    const linked = new URLSearchParams(search);
    // A linked decision or task places the thread itself.
    const element = scroller();
    if (element && !linked.has("decision") && !linked.has("task"))
      element.scrollTop = Number(
        stored(() => sessionStorage, readingKey(threadId)) ?? 0,
      );
    restored.current = threadId;
  }, [threadId, search, scroller]);

  return (
    <main
      className="page thread-workspace"
      data-selected={threadId ? "" : undefined}
      data-collapsed={collapsed ? "" : undefined}
    >
      <aside id={listId} className="thread-workspace-list" hidden={collapsed}>
        {!collapsed && (
          <ThreadList
            client={client}
            session={session}
            selected={threadId}
            visit={visit}
            heading={threadId ? "h2" : "h1"}
            onOpen={(opened) => {
              returnTo.current = { threadId: opened, top: window.scrollY };
            }}
          />
        )}
      </aside>
      <section ref={reading} className="thread-workspace-reading">
        <div className="thread-workspace-bar">
          {!narrow && (
            <Button
              type="button"
              variant="secondary"
              aria-expanded={!collapsed}
              aria-controls={listId}
              aria-label={
                collapsed ? "Show thread list" : "Collapse thread list"
              }
              title={collapsed ? "Show thread list" : "Collapse thread list"}
              onClick={() => {
                setCollapsedChoice(!collapsed);
                store(() => localStorage, collapsedKey, String(!collapsed));
              }}
            >
              {collapsed ? (
                <PanelLeftOpen aria-hidden="true" />
              ) : (
                <PanelLeftClose aria-hidden="true" />
              )}
            </Button>
          )}
          {narrow && threadId && (
            <a className="body" href="/threads">
              Back to threads
            </a>
          )}
        </div>
        {(threadId || collapsed) && (
          <h1 ref={heading} className="page-heading" tabIndex={-1}>
            {threadId ? (title ?? "Thread") : "Threads"}
          </h1>
        )}
        {threadId ? (
          <ThreadView
            key={`${threadId}${search}`}
            client={client}
            session={session}
            threadId={threadId}
            decision={new URLSearchParams(search).get("decision")}
            task={new URLSearchParams(search).get("task")}
            visit={visit}
            onTitle={onTitle}
            onShown={shown}
          />
        ) : (
          <p className="body muted">Choose a thread to read it here.</p>
        )}
      </section>
    </main>
  );
}
